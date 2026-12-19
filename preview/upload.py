"""Send a completed static preview to the Caddy upload host without a local session."""

import hashlib
import http.client
import json
import os
import re
import tempfile
import time
import urllib.parse
import urllib.request
from dataclasses import asdict
from pathlib import Path

from preview.protocol import ARTIFACT_HEADER, BUILD_HEADER, DIGEST_HEADER, PR, REPOSITORY_ID, Publication

MAX_ARCHIVE = 100 * 1024**2


def github_request(path):
    return urllib.request.Request(
        f"{os.environ['GITHUB_API_URL']}/repos/{os.environ['GITHUB_REPOSITORY']}{path}",
        headers={"Accept": "application/vnd.github+json"},
    )


def api(path):
    request = github_request(path)
    request.add_unredirected_header("Authorization", f"Bearer {os.environ['GH_TOKEN']}")
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def download_artifact(build, archive):
    result = api(f"/actions/runs/{build}/artifacts?name=preview-site&per_page=2")
    if result["total_count"] != 1 or len(result["artifacts"]) != 1:
        raise ValueError("Expected one preview-site artifact")
    artifact, = result["artifacts"]
    identity, expected = str(artifact["id"]), artifact["size_in_bytes"]
    if (not re.fullmatch(REPOSITORY_ID, identity) or artifact["name"] != "preview-site"
            or artifact["expired"] is not False or type(expected) is not int or not 0 < expected <= MAX_ARCHIVE):
        raise ValueError("GitHub returned invalid artifact metadata")
    request = github_request(f"/actions/artifacts/{identity}/zip")
    request.add_unredirected_header("Authorization", f"Bearer {os.environ['GH_TOKEN']}")
    checksum = hashlib.sha256()
    size = 0
    with urllib.request.urlopen(request, timeout=20) as response:
        if urllib.parse.urlsplit(response.geturl()).scheme != urllib.parse.urlsplit(request.full_url).scheme:
            raise ValueError("GitHub artifact download changed scheme")
        while chunk := response.read(1024 * 1024):
            size += len(chunk)
            if size > expected:
                raise ValueError("Artifact exceeds the expected size")
            checksum.update(chunk)
            archive.write(chunk)
    digest = checksum.hexdigest()
    if size != expected or artifact["digest"] != f"sha256:{digest}":
        raise ValueError("GitHub artifact digest or size mismatch")
    return identity, size, digest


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
        headers.update({DIGEST_HEADER: publication.digest, BUILD_HEADER: publication.build,
                        ARTIFACT_HEADER: publication.artifact})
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


def main():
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
    build = str(run["id"])
    if not re.fullmatch(REPOSITORY_ID, build):
        raise ValueError("GitHub returned an invalid build ID")
    alias = os.environ.get("PREVIEW_ALIAS") or None
    with tempfile.TemporaryFile() as archive:
        artifact, size, digest = download_artifact(build, archive)
        archive.seek(0)
        publication = Publication(str(pr), sha, attempt, digest, alias, build, artifact)
        upload(endpoint, "PUT", repository_id, publication, f"/incoming/{repository_id}/{pr}/{sha}/{attempt}.zip",
               archive, size, "application/zip")
        manifest = json.dumps({key: value for key, value in asdict(publication).items() if value is not None}).encode()
        result = upload(endpoint, "POST", repository_id, publication, f"/publish/{repository_id}",
                        manifest, len(manifest), "application/json")
    state = json.loads(result)
    if state.get("phase") == "waiting":
        job = state.get("job", "")
        if not re.fullmatch("[a-f0-9]{32}", job):
            raise ValueError("Invalid deployment ID")
        for attempt in range(62):
            print("Waiting for HTTPS verification. Publication will continue automatically.", flush=True)
            time.sleep(30)
            conn = http.client.HTTPSConnection(endpoint.hostname, endpoint.port, timeout=10)
            try:
                conn.request("GET", "/deployment-status", headers={"X-Prbeacon-Job": job})
                response = conn.getresponse()
                if response.status >= 500:
                    continue
                if response.status != 200:
                    raise ValueError("Unknown or superseded deployment")
                state = json.loads(response.read(2048))
            except (OSError, http.client.HTTPException):
                continue
            finally:
                conn.close()
            if state.get("phase") != "waiting":
                break
        if state.get("phase") != "ready":
            raise ValueError("Preview not ready. Check deployment in PRBeacon and retry without uploading.")
    url = state["url"]
    if not isinstance(url, str) or not re.fullmatch(r"https://[a-z0-9.-]+(?::[0-9]{1,5})?/?", url):
        raise ValueError("Publisher returned an invalid preview URL")
    with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
        print(f"url={url}", file=output)
        print(f"sha={sha}", file=output)
        print(f"pr={pr}", file=output)


if __name__ == "__main__":
    main()
