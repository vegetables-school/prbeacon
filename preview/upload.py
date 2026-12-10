"""Send a completed static preview to the Caddy upload host without a local session."""

import hashlib
import http.client
import json
import os
import re
import sys
import tempfile
import urllib.parse
import urllib.request
import zipfile
from dataclasses import asdict
from pathlib import Path

from preview.protocol import DIGEST_HEADER, PR, REPOSITORY_ID, Publication

MAX_ARCHIVE = 100 * 1024**2
MAX_EXTRACTED = 300 * 1024**2
MAX_ENTRIES = 5000


def api(path):
    request = urllib.request.Request(
        f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}{path}",
        headers={"Authorization": f"Bearer {os.environ['GH_TOKEN']}", "Accept": "application/vnd.github+json"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def identify_pull_request(run):
    if run["event"] != "pull_request" or run["conclusion"] != "success":
        raise ValueError("Expected a successful pull request build")
    sha = run["head_sha"]
    head_repo = run["head_repository"]
    candidates = run.get("pull_requests") or []
    if not candidates:
        # GitHub can omit associations for fork workflows. Resolve the unique open PR via its head.
        label = f"{head_repo['owner']['login']}:{run['head_branch']}"
        query = urllib.parse.urlencode({"state": "open", "head": label, "per_page": 100})
        candidates = [item for item in api(f"/pulls?{query}") if item["head"]["sha"] == sha]
    numbers = {item["number"] for item in candidates}
    if len(numbers) != 1:
        raise ValueError("GitHub did not associate this build with exactly one PR")
    pr, = numbers
    if not isinstance(pr, int) or not re.fullmatch(PR, str(pr)):
        raise ValueError("GitHub returned an invalid PR number")
    current = api(f"/pulls/{pr}")
    head = current["head"]
    if current["state"] != "open" or head["sha"] != sha:
        raise ValueError("This build is no longer the current commit of an open PR")
    if head["repo"]["id"] != head_repo["id"] or head["ref"] != run["head_branch"]:
        raise ValueError("PR head does not match the GitHub workflow run")
    return pr


def oidc_token(audience):
    url, credential = (os.environ.get(key) for key in (
        "ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
    ))
    if not url or not credential:
        raise ValueError("The publish job requires id-token: write")
    endpoint = urllib.parse.urlsplit(url)
    query = urllib.parse.parse_qsl(endpoint.query, keep_blank_values=True)
    query.append(("audience", audience))
    request = urllib.request.Request(
        endpoint._replace(query=urllib.parse.urlencode(query)).geturl(),
        headers={"Authorization": f"Bearer {credential}", "Accept": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)["value"]


def upload(endpoint, method, repository_id, publication, path, body, size, content_type):
    token = oidc_token(publication.audience(f"https://{endpoint.netloc}", method, repository_id))
    headers = {"Authorization": f"Bearer {token}", "Content-Length": str(size), "Content-Type": content_type}
    if method == "PUT":
        headers[DIGEST_HEADER] = publication.digest
    conn = http.client.HTTPSConnection(endpoint.hostname, endpoint.port, timeout=180)
    try:
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        result = response.read(2048)
        if not 200 <= response.status < 300:
            raise ValueError(f"{method} returned HTTP {response.status}: {result.decode(errors='replace')!r}")
        return result
    finally:
        conn.close()


def main(source):
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text())
    run = event["workflow_run"]
    pr = identify_pull_request(run)
    sha = run["head_sha"]
    attempt = f"{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    endpoint = urllib.parse.urlsplit(os.environ["PREVIEW_UPLOAD_URL"])
    if endpoint.scheme != "https" or not endpoint.hostname or endpoint.username or endpoint.password or (
        endpoint.path not in ("", "/") or endpoint.query or endpoint.fragment
    ):
        raise ValueError("PREVIEW_UPLOAD_URL must be an HTTPS origin")
    repository_id = os.environ["GITHUB_REPOSITORY_ID"]
    if not re.fullmatch(REPOSITORY_ID, repository_id):
        raise ValueError("GitHub returned an invalid repository ID")
    if not (source / "index.html").is_file():
        raise ValueError("The artifact must have index.html at its root")
    alias = os.environ.get("PREVIEW_ALIAS") or None
    with tempfile.TemporaryDirectory() as temp:
        archive = Path(temp) / "playground.zip"
        count = 0
        total = 0
        with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
            for path in source.rglob("*"):
                count += 1
                if count > MAX_ENTRIES:
                    raise ValueError("Artifact exceeds the file count limit")
                if path.is_symlink() or (not path.is_file() and not path.is_dir()):
                    raise ValueError("Only regular files and directories may be uploaded")
                if path.is_file():
                    total += path.stat().st_size
                    if total > MAX_EXTRACTED:
                        raise ValueError("Artifact exceeds the extracted size limit")
                    bundle.write(path, path.relative_to(source))
                    if bundle.fp.tell() > MAX_ARCHIVE:
                        raise ValueError("Artifact exceeds the upload size limit")
        size = archive.stat().st_size
        if size > MAX_ARCHIVE:
            raise ValueError("Artifact exceeds the upload size limit")
        digest = hashlib.sha256()
        with archive.open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
            stream.seek(0)
            publication = Publication(str(pr), sha, attempt, digest.hexdigest(), alias)
            upload(endpoint, "PUT", repository_id, publication, f"/incoming/{repository_id}/{pr}/{sha}/{attempt}.zip",
                   stream, size, "application/zip")
        manifest = json.dumps({key: value for key, value in asdict(publication).items() if value is not None}).encode()
        result = upload(endpoint, "POST", repository_id, publication, f"/publish/{repository_id}",
                        manifest, len(manifest), "application/json")
    url = json.loads(result)["url"]
    if not isinstance(url, str) or not re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]{1,5})?/?", url):
        raise ValueError("Publisher returned an invalid preview URL")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        print(f"url={url}", file=output)
        print(f"sha={sha}", file=output)
        print(f"pr={pr}", file=output)


if __name__ == "__main__":
    main(Path(sys.argv[1]))
