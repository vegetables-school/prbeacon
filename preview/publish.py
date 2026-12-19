"""Publish a staged static preview ZIP. Bind to loopback behind the CI-only Caddy host."""

import argparse
import errno
import fcntl
import hashlib
import http.client
import json
import os
import re
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from bisect import bisect_right
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from preview import jobs
from preview.catalog import (
    finish_publication, get_preview, get_unverified_since, pending_publications, set_unverified_since, stage_publication,
)
from preview.oidc import AuthorizationError, GitHubOIDC, JWKS_URL, REPOSITORY_NAME, Repository, load_repositories, repository_allowed
from preview.rate_limits import QuotaExceeded, RateLimits, preview_page
from preview.protocol import ARTIFACT_HEADER, BUILD_HEADER, DIGEST_HEADER, PR, REPOSITORY_ID, SHA, UPLOAD, InvalidAlias, Publication
from preview.storage import (
    ARCHIVE_LIMIT, DAY, EXTRACTED_LIMIT, has_capacity, manage_preview, read_record, reap_releases, reap_staging,
    remember_preview_host,
    repository_lock, reserve_disk, utc_string, write_record,
)

MAX_ARCHIVE = ARCHIVE_LIMIT
MAX_EXTRACTED = EXTRACTED_LIMIT
MAX_ENTRIES = 5000
ARCHIVE_PATH = re.compile(rf"/incoming/({REPOSITORY_ID})/({PR})/({SHA})/({UPLOAD})\.zip")
PUBLISH_PATH = re.compile(rf"/publish/({REPOSITORY_ID})")
REPOSITORY_HOST_BINDING = ".repository-hostname.json"
HOST_BINDING = ".hostname.json"
REPOSITORY_GRACE = 3 * DAY
MAINTENANCE_INTERVAL = 2
HOST_LABEL = re.compile(r"[a-z0-9][a-z0-9-]{0,61}[a-z0-9]")
PR_LOOKUP_BATCH = 20


class PublicationError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


class GitHubRateLimited(PublicationError):
    def __init__(self, retry_at):
        super().__init__(HTTPStatus.SERVICE_UNAVAILABLE, "GitHub API rate limited")
        self.retry_at = retry_at


class CleanupLookups:
    def __init__(self):
        self.retry_at = 0

    def __call__(self, path):
        if time.time() < self.retry_at:
            raise GitHubRateLimited(self.retry_at)
        try:
            return github_json(path)
        except GitHubRateLimited as error:
            self.retry_at = error.retry_at
            raise


def extract(archive, destination):
    with zipfile.ZipFile(archive) as bundle:
        members = bundle.infolist()
        if len(members) > MAX_ENTRIES or sum(item.file_size for item in members) > MAX_EXTRACTED:
            raise ValueError("Archive exceeds the extracted size or file count limit")
        names = set()
        total = 0
        for item in members:
            name = item.orig_filename.rstrip("/") if item.is_dir() else item.orig_filename
            parts = name.split("/")
            if (
                not name or len(name.encode()) > 1024 or name in names
                or any(not part or part.startswith(".") or len(part.encode()) > 255 for part in parts)
                or "\\" in name or any(ord(char) < 32 for char in name)
            ):
                raise ValueError("Unsafe or duplicate archive path")
            names.add(name)
            kind = stat.S_IFMT(item.external_attr >> 16)
            if kind not in (0, stat.S_IFDIR if item.is_dir() else stat.S_IFREG):
                raise ValueError("Only regular files and directories are accepted")
            target = destination.joinpath(*parts)
            if item.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(item) as reader, target.open("xb") as writer:
                while chunk := reader.read(1024 * 1024):
                    total += len(chunk)
                    if total > MAX_EXTRACTED:
                        raise ValueError("Archive exceeds the extracted size limit")
                    writer.write(chunk)
        entry = destination / "index.html"
        if not entry.is_file() or entry.stat().st_size == 0:
            raise ValueError("Missing index.html")


def github_json(path):
    api = os.environ.get("PREVIEW_GITHUB_API", "https://api.github.com")
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "static-preview-publisher"}
    request = urllib.request.Request(f"{api}{path}", headers=headers)
    if token := os.environ.get("PREVIEW_GITHUB_READ_TOKEN"):
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        limit = error.headers.get("x-ratelimit-remaining") == "0"
        retry = error.headers.get("retry-after", "")
        if error.code == 429 or (error.code == 403 and (limit or retry)):
            now = time.time()
            reset = error.headers.get("x-ratelimit-reset", "") if limit else ""
            retry_at = max(now + (int(retry) if retry.isdecimal() else 60), int(reset) if reset.isdecimal() else 0)
            raise GitHubRateLimited(retry_at) from error
        raise PublicationError(HTTPStatus.BAD_GATEWAY, "Unable to verify the pull request on GitHub") from error
    except (OSError, ValueError) as error:
        raise PublicationError(HTTPStatus.BAD_GATEWAY, "Unable to verify the pull request on GitHub") from error


def verify_head(repository, pr, sha):
    current = github_json(f"/repos/{repository.name}/pulls/{pr}")
    try:
        repo = current["base"]["repo"]
        eligible = (
            repo["private"] is False
            and str(repo["id"]) == repository.repository_id
            and repo["full_name"].casefold() == repository.name.casefold()
            and str(repo["owner"]["id"]) == repository.owner_id
            and repo["default_branch"] == repository.branch
            and str(current["number"]) == pr
        )
        open_head = current["state"] == "open" and current["head"]["sha"] == sha
    except (KeyError, TypeError, AttributeError) as error:
        raise PublicationError(HTTPStatus.BAD_GATEWAY, "GitHub returned invalid pull request metadata") from error
    if not eligible:
        raise PublicationError(HTTPStatus.FORBIDDEN, "Public repository or default workflow branch check failed")
    if not open_head:
        raise PublicationError(HTTPStatus.CONFLICT, "The commit is no longer the head of an open PR")
    return current


def verify_artifact(repository, publication, pull):
    if not publication.build:
        raise PublicationError(HTTPStatus.FORBIDDEN, "GitHub build and artifact identity are required")
    base = f"/repos/{repository.name}/actions/runs/{publication.build}"
    run = github_json(base)
    artifacts = github_json(base + "/artifacts?name=preview-site&per_page=2")
    try:
        head = pull["head"]
        eligible = (
            str(run["id"]) == publication.build
            and str(run["repository"]["id"]) == repository.repository_id
            and run["event"] == "pull_request" and run["status"] == "completed" and run["conclusion"] == "success"
            and run["path"].partition("@")[0] in (".github/workflows/build-preview.yml", ".github/workflows/demo-build.yml")
            and run["head_sha"] == publication.sha and run["head_branch"] == head["ref"]
            and run["head_repository"]["id"] == head["repo"]["id"]
        )
        associations = run["pull_requests"]
        if not associations:
            owner = run["head_repository"]["owner"]["login"]
            params = urllib.parse.urlencode({"state": "open", "head": f"{owner}:{head['ref']}", "per_page": 100})
            pulls = github_json(f"/repos/{repository.name}/pulls?{params}")
            if not isinstance(pulls, list) or len(pulls) >= 100:
                raise ValueError("Unable to uniquely associate the build with a pull request")
            associations = [row for row in pulls if row["head"]["sha"] == publication.sha
                            and row["head"]["repo"]["id"] == head["repo"]["id"]]
        eligible = eligible and len(associations) == 1 and str(associations[0]["number"]) == publication.pr
        matches = artifacts["artifacts"]
        unique = type(artifacts["total_count"]) is int and artifacts["total_count"] == 1 and len(matches) == 1
        if unique:
            entry = matches[0]
            # The API response authenticates the exact ZIP bytes for this GitHub artifact ID.
            unique = (str(entry["id"]) == publication.artifact and entry["name"] == "preview-site"
                      and entry["expired"] is False and entry["digest"] == "sha256:" + publication.digest
                      and type(entry["size_in_bytes"]) is int and 0 < entry["size_in_bytes"] <= MAX_ARCHIVE)
    except (KeyError, TypeError, AttributeError, ValueError) as error:
        raise PublicationError(HTTPStatus.BAD_GATEWAY, "Unable to verify GitHub artifact metadata") from error
    if not eligible or not unique:
        raise PublicationError(HTTPStatus.FORBIDDEN, "Artifact is not the unique preview-site ZIP from the allowed build")


def verify_reopen(repository_id, pr, sha, allowed_repositories):
    repo = github_json(f"/repositories/{repository_id}")
    try:
        name, owner, branch = repo["full_name"], str(repo["owner"]["id"]), repo["default_branch"]
        eligible = (str(repo["id"]) == repository_id and repo["private"] is False
                    and repository_allowed(allowed_repositories, repository_id, name, owner)
                    and isinstance(branch, str) and branch)
    except (KeyError, TypeError) as error:
        raise ValueError("无法读取 GitHub 仓库信息，请稍后重试。") from error
    if not eligible:
        raise ValueError("该仓库已不符合公开预览的发布规则。")
    try:
        verify_head(Repository(name, repository_id, owner, branch), pr, sha)
    except PublicationError as error:
        if error.status == HTTPStatus.CONFLICT:
            raise ValueError("PR 已关闭或提交 SHA 已变更，请在 PR 开放后重新发布。") from error
        if error.status == HTTPStatus.FORBIDDEN:
            raise ValueError("该仓库已不符合公开预览的发布规则。") from error
        raise
    return name


def consume_grant(incoming, repository_id, method, publication):
    grants = incoming / ".authorizations" / publication.upload
    fingerprint = publication.fingerprint(repository_id)
    if method == "POST":
        try:
            approved = (grants / "put").read_text(encoding="ascii")
        except FileNotFoundError:
            approved = None
        if approved != fingerprint:
            raise PublicationError(HTTPStatus.CONFLICT, "Upload must be authorized before publication")

    grants.mkdir(parents=True, exist_ok=True)
    try:
        with (grants / method.lower()).open("x", encoding="ascii") as receipt:
            receipt.write(fingerprint)
    except FileExistsError as error:
        raise PublicationError(HTTPStatus.CONFLICT, "Authorization already used; rerun the workflow") from error


def bound_hostname(pr_root, repository, publication):
    binding = read_record(pr_root, HOST_BINDING)
    if binding:
        if publication.alias is not None and publication.alias != binding.get("alias"):
            raise PublicationError(HTTPStatus.CONFLICT, "This PR already has a preview address")
        label = binding.get("label")
        if not isinstance(label, str) or not HOST_LABEL.fullmatch(label):
            raise OSError("Invalid stored preview hostname")
        return label
    if (pr_root / "current").is_symlink() or get_preview(pr_root).get("release"):
        if publication.alias is not None:
            raise PublicationError(HTTPStatus.CONFLICT, "This PR already has a preview address")
        return f"pr-{publication.pr}-r{repository.repository_id}"
    return None


def check_alias(pr_root, publication):
    alias = publication.alias
    if alias is not None and any(
        read_record(other, HOST_BINDING).get("alias") == alias
        for other in pr_root.parent.iterdir()
        if other != pr_root and re.fullmatch(PR, other.name) and other.is_dir() and not other.is_symlink()
    ):
        raise PublicationError(HTTPStatus.CONFLICT, "Preview alias is already in use by another PR in this repository")

def bind_hostname(pr_root, repository, publication):
    alias = publication.alias
    prefix = alias or f"pr-{publication.pr}"
    slug = re.sub(r"[^a-z0-9]+", "-", repository.name.lower()).strip("-")
    suffix = f"--r{repository.repository_id}"
    available = 63 - len(prefix) - 2 - len(suffix)
    full = f"{prefix}--{slug}"
    fallback = f"{prefix}--{slug[:available].rstrip('-')}{suffix}"
    hosts = pr_root.parent.parent / ".hosts"
    hosts.mkdir(exist_ok=True)
    target = f"../{repository.repository_id}/{publication.pr}"
    for label in (full, fallback) if len(full) <= 63 else (fallback,):
        route = hosts / label
        created = False
        try:
            route.symlink_to(target, target_is_directory=True)
            created = True
        except FileExistsError:
            if not route.is_symlink() or os.readlink(route) != target:
                continue
        try:
            write_record(pr_root, {"label": label, "alias": alias}, HOST_BINDING)
        except OSError:
            if created:
                route.unlink()
            raise
        return label
    raise PublicationError(HTTPStatus.CONFLICT, "Preview hostname is already in use")


class DomainConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__("localhost", timeout=155)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


class WaitingForCertificate(Exception):
    pass


def provision_host(repository_id, repository_name, pr, address):
    path = os.environ.get("PREVIEW_DOMAIN_SOCKET")
    root = os.environ.get("PREVIEW_REPOSITORY_ROOT")
    try:
        enabled = Path(path).with_name("enabled").read_text(encoding="ascii") if path else None
    except FileNotFoundError:
        enabled = None
    if not enabled or enabled != root:
        if os.environ.get("PREVIEW_WORKER_DOMAINS") == "1":
            raise PublicationError(HTTPStatus.SERVICE_UNAVAILABLE, "Workers domain service is not ready")
        return None
    conn = DomainConnection(path)
    try:
        conn.request("POST", f"/{repository_id}/{repository_name}", headers={
            "X-Prbeacon-Pr": pr, "X-Prbeacon-Address": address,
        })
        response = conn.getresponse()
        name = response.read(256).decode("ascii")
        namespace, dot, domain = name.partition(".")
        if response.status not in (200, 202) or not dot or not HOST_LABEL.fullmatch(namespace) or domain != root:
            raise OSError("Repository domain has not been provisioned")
    except (OSError, http.client.HTTPException, UnicodeError) as error:
        raise PublicationError(HTTPStatus.SERVICE_UNAVAILABLE,
                               "Repository DNS or TLS is not ready. Check PRBeacon and rerun the workflow.") from error
    finally:
        conn.close()

    if response.status == 202:
        raise WaitingForCertificate(f"{address}.{name}")
    return f"{address}.{name}"


def repository_hostname(pr_root, repository, publication):
    alias = read_record(pr_root, HOST_BINDING).get("alias", publication.alias)
    host = provision_host(repository.repository_id, repository.name, publication.pr, alias or f"pr-{publication.pr}")
    if not host:
        return None
    return reserve_host(pr_root, host)


def reserve_host(pr_root, host):
    hosts = pr_root.parent.parent / ".hosts"
    hosts.mkdir(exist_ok=True)
    route = hosts / host
    target = f"../{pr_root.parent.name}/{pr_root.name}"
    try:
        route.symlink_to(target, target_is_directory=True)
    except FileExistsError:
        if not route.is_symlink() or os.readlink(route) != target:
            raise PublicationError(HTTPStatus.CONFLICT, "Repository preview hostname is already in use")
    write_record(pr_root, {"host": host}, REPOSITORY_HOST_BINDING)
    return host


def check_pending_attempt(path, sha, upload):
    with jobs.database(path.parent.parent) as db:
        row = db.execute("SELECT record FROM deployment_jobs WHERE target=? AND phase!='ready'",
                         (f"{path.parent.name}/{path.name}",)).fetchone()
    if row:
        pending = json.loads(row[0])["release"].split("-")
        if pending[0] == sha and tuple(map(int, upload.split("-"))) < tuple(map(int, pending[1:3])):
            raise PublicationError(HTTPStatus.CONFLICT, "A newer deployment is already pending")


def existing_address(path, repository, publication, hostname):
    try:
        host = repository_hostname(path, repository, publication)
    except WaitingForCertificate as pending:
        host = reserve_host(path, str(pending))
        return jobs.enqueue(path, host, {"release": jobs.pointer(path)})
    jobs.cancel(path)
    return host or hostname


def publish(incoming, releases, repository, publication, *, base_domain=None):
    pr, sha, upload, digest = publication.pr, publication.sha, publication.upload, publication.digest
    archive = incoming / pr / sha / f"{upload}.zip"
    pr_root = releases / pr
    pr_root.mkdir(parents=True, exist_ok=True)
    release_name = f"{sha}-{upload}-{digest}"

    with (pr_root / ".publish.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        finish_publication(pr_root)
        verify_head(repository, pr, sha)
        check_pending_attempt(pr_root, sha, upload)
        hostname = bound_hostname(pr_root, repository, publication)
        current_pointer = pr_root / "current"
        if current_pointer.is_symlink():
            current_name = os.readlink(current_pointer)
            if current_name == release_name:
                archive.unlink(missing_ok=True)
                return existing_address(pr_root, repository, publication, hostname)
            if current_name.startswith(f"{sha}-"):
                previous = tuple(map(int, current_name.split("-")[1:3]))
                if tuple(map(int, upload.split("-"))) <= previous:
                    raise PublicationError(HTTPStatus.CONFLICT, "This attempt has already been superseded")
        if not archive.is_file():
            raise PublicationError(HTTPStatus.NOT_FOUND, "Staged archive not found")
        with tempfile.TemporaryDirectory(dir=pr_root, prefix=".publish-") as scratch:
            pending = Path(scratch)
            checksum = hashlib.sha256()
            with archive.open("rb") as reader, (pending / "artifact.zip").open("xb") as writer:
                total = 0
                while chunk := reader.read(1024 * 1024):
                    total += len(chunk)
                    if total > MAX_ARCHIVE:
                        raise PublicationError(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "Archive exceeds the upload limit")
                    checksum.update(chunk)
                    writer.write(chunk)
            if checksum.hexdigest() != digest:
                raise PublicationError(HTTPStatus.UNPROCESSABLE_ENTITY, "Archive checksum mismatch")
            if current_pointer.is_symlink() and current_name.endswith(f"-{digest}") and current_name.startswith(f"{sha}-"):
                verify_head(repository, pr, sha)
                archive.unlink(missing_ok=True)
                return existing_address(pr_root, repository, publication, hostname)
            site = pending / "site"
            site.mkdir()
            try:
                extract(pending / "artifact.zip", site)
            except (ValueError, OSError, RuntimeError, zipfile.BadZipFile) as error:
                raise PublicationError(HTTPStatus.UNPROCESSABLE_ENTITY, str(error)) from error

            # A new commit may arrive while this version is being extracted.
            pull_request = verify_head(repository, pr, sha)
            if hostname is None:
                check_alias(pr_root, publication)
            previous_record = get_preview(pr_root)
            deletion = None
            if previous_record.get("deletedAt"):
                remember_preview_host(pr_root, previous_record, base_domain)
                key = hashlib.sha256(f"{previous_record['release']}:{previous_record['deletedAt']}".encode()).hexdigest()
                deletion = (key, previous_record)
            waiting = False
            try:
                full_host = repository_hostname(pr_root, repository, publication)
            except WaitingForCertificate as pending_host:
                full_host = reserve_host(pr_root, str(pending_host))
                waiting = True
            if full_host and not waiting:
                pull_request = verify_head(repository, pr, sha)
            if hostname is None:
                hostname = bind_hostname(pr_root, repository, publication)
            release = pr_root / release_name
            if not release.exists():
                site.rename(release)
            preview_host = full_host or (f"{hostname}.{base_domain}" if base_domain else None)
            author = (pull_request.get("user") or {}).get("login") if isinstance(pull_request, dict) else None
            record = {
                "release": release_name, "repository": repository.name,
                "actor": repository.actor, "author": author,
                "runId": upload.split("-")[0], "sha": sha, "previewHost": preview_host,
            }
            if waiting:
                result = jobs.enqueue(pr_root, full_host, {**record, "_deletion": deletion})
            else:
                promote_pr(pr_root, record, deletion)
                jobs.cancel(pr_root)
                result = full_host or hostname
            archive.unlink(missing_ok=True)
            return result


def promote_pr(path, record, deletion):
    stage_publication(path, {**record, "deployedAt": utc_string(time.time())}, deletion)
    jobs.activate(path, record["release"])
    finish_publication(path)


def edge_ready(host, owner):
    socket_path = os.environ.get("PREVIEW_DOMAIN_SOCKET")
    if not socket_path:
        return False
    conn = DomainConnection(socket_path)
    conn.timeout = 7
    try:
        conn.request("HEAD", "/ready", headers={"X-Prbeacon-Host": host, "X-Prbeacon-Owner": owner})
        return conn.getresponse().status == 204
    except (OSError, http.client.HTTPException):
        return False
    finally:
        conn.close()


def resume(path, record, repositories):
    if path.parent.name == "manual":
        from preview.manual import promote
        return promote(path, record)
    try:
        name = verify_reopen(path.parent.name, path.name, record["sha"], load_repositories(repositories))
    except PublicationError as error:
        raise OSError("GitHub verification unavailable") from error
    if name.casefold() != record["repository"].casefold():
        raise ValueError("仓库名称已变更。")
    deletion = record.pop("_deletion")
    promote_pr(path, record, deletion)


def scheduled_publications(args, maintenance):
    def promote(path, record):
        if maintenance.exists():
            raise OSError("Maintenance")
        resume(path, record, args.repositories)

    while True:
        try:
            if not maintenance.exists():
                jobs.process(args.incoming, args.releases, edge_ready, promote)
        except (sqlite3.Error, OSError, ValueError) as error:
            print(f"Deployment check failed: {error}", file=sys.stderr)
        time.sleep(5)


def repository_cleanup_status(repository_id, allowed_repositories, lookup):
    """Return a verified name or definitive loss of eligibility."""
    if repository_id not in allowed_repositories:
        return None, "repository-not-allowed"
    repo = lookup(f"/repositories/{repository_id}")
    if str(repo["id"]) != repository_id or type(repo["private"]) is not bool:
        raise ValueError("Unexpected GitHub repository metadata")
    if repo["private"]:
        return None, "repository-private"
    owner = str(repo["owner"]["id"])
    name = repo["full_name"]
    if not re.fullmatch(REPOSITORY_ID, owner) or not re.fullmatch(REPOSITORY_NAME, name):
        raise ValueError("Unexpected GitHub repository metadata")
    return (name, None) if repository_allowed(allowed_repositories, repository_id, name, owner) else (None, "repository-not-allowed")


def active_release(pr):
    try:
        return os.readlink(pr / "current")
    except (FileNotFoundError, NotADirectoryError):
        return None


def published_releases(repo):
    return {pr.name: release for pr in repo.iterdir()
            if re.fullmatch(PR, pr.name) and not pr.is_symlink() and pr.is_dir()
            and (release := active_release(pr)) is not None}


def verified_closed_at(result, repository_id):
    if str(result["base"]["repo"]["id"]) != repository_id:
        return None
    if result["state"] == "closed":
        return datetime.fromisoformat(result["closed_at"].replace("Z", "+00:00")).timestamp()
    return 0 if result["state"] == "open" else None


def github_closed_at(lookup, repository, repository_id, pr):
    try:
        return verified_closed_at(lookup(f"/repos/{repository}/pulls/{pr}"), repository_id)
    except GitHubRateLimited:
        raise
    except (PublicationError, KeyError, ValueError, TypeError, AttributeError):
        return None


def github_closed_dates(lookup, repository, repository_id, active, fallback_cursors=None):
    closed = {}
    if len(active) > PR_LOOKUP_BATCH:
        for page in range(1, 21):
            try:
                results = lookup(f"/repos/{repository}/pulls?state=all&sort=updated&direction=desc&per_page=100&page={page}")
            except GitHubRateLimited:
                return closed
            except PublicationError:
                break
            if not isinstance(results, list):
                break
            for pull in results:
                pr = str(pull.get("number")) if isinstance(pull, dict) else ""
                if pr in active:
                    try:
                        date = verified_closed_at(pull, repository_id)
                    except (KeyError, ValueError, TypeError, AttributeError):
                        continue
                    if date is not None:
                        closed[pr] = date
            if len(results) < 100 or len(closed) == len(active):
                break

    if fallback_cursors is None:
        fallback_cursors = {}
    missing = sorted(active.keys() - closed.keys())
    if not missing:
        fallback_cursors.pop(repository_id, None)
        return closed
    start = bisect_right(missing, fallback_cursors.get(repository_id, ""))
    for pr in (missing[start:] + missing[:start])[:PR_LOOKUP_BATCH]:
        try:
            closed[pr] = github_closed_at(lookup, repository, repository_id, pr)
        except GitHubRateLimited:
            break
        fallback_cursors[repository_id] = pr
    return closed


def cleanup(incoming_root, releases_root, allowed_repositories, lookup=None, fallback_cursors=None):
    now = time.time()
    lookup = lookup or CleanupLookups()
    ids = {item.name for root in (incoming_root, releases_root) for item in root.iterdir()
           if re.fullmatch(REPOSITORY_ID, item.name) and item.is_dir() and not item.is_symlink()}
    for repository_id in sorted(ids):
        incoming = incoming_root / repository_id
        releases = releases_root / repository_id
        try:
            with repository_lock(incoming):
                reap_staging(incoming, now)
                if not releases.is_dir() or releases.is_symlink():
                    continue
                # Apply known deadlines even if GitHub is unavailable.
                reap_releases(releases, now, lambda _: None, base_domain=os.environ.get("PREVIEW_BASE_DOMAIN"))
                before = published_releases(releases)
            if not before:
                continue

            unavailable = False
            try:
                name, reason = repository_cleanup_status(repository_id, allowed_repositories, lookup)
            except GitHubRateLimited:
                # A rate limit is not evidence of a repository losing eligibility.
                continue
            except (PublicationError, KeyError, TypeError, ValueError):
                name, reason, unavailable = None, None, True
            closed = github_closed_dates(lookup, name, repository_id, before, fallback_cursors) if name else {}

            with repository_lock(incoming):
                if unavailable:
                    since = get_unverified_since(releases)
                    if since is None or not 0 < since <= now:
                        set_unverified_since(releases, now)
                    elif now - since >= REPOSITORY_GRACE:
                        reason = "repository-unverified"
                elif get_unverified_since(releases) is not None:
                    set_unverified_since(releases, None)
                after = published_releases(releases)
                if before != after:
                    reason = None
                reap_releases(releases, now, lambda pr: closed.get(pr) if before.get(pr) == after.get(pr) else None,
                              repository_unpublished_reason=reason, base_domain=os.environ.get("PREVIEW_BASE_DOMAIN"))
        except (OSError, sqlite3.Error) as error:
            print(f"Preview cleanup failed for repository {repository_id}: {error}", file=sys.stderr)


def scheduled_cleanup(incoming, releases, repositories, maintenance):
    lookup = CleanupLookups()
    fallback_cursors = {}
    while True:
        if maintenance.exists():
            time.sleep(MAINTENANCE_INTERVAL)
            continue
        try:
            cleanup(incoming, releases, load_repositories(repositories), lookup, fallback_cursors)
            from preview.manual import cleanup as cleanup_manual
            cleanup_manual(incoming, releases)
        except (OSError, ValueError, sqlite3.Error) as error:
            print(f"Preview cleanup failed: {error}", file=sys.stderr)
        backoff = lookup.retry_at - time.time()
        time.sleep(min(DAY, max(60, backoff)) if backoff > 0 else DAY)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("incoming", type=Path)
    parser.add_argument("releases", type=Path)
    parser.add_argument("repositories", type=Path)
    parser.add_argument("--bind", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8091)
    parser.add_argument("--manage", nargs=4, metavar=("ACTION", "REPOSITORY_ID", "PR", "EXPECTED_RELEASE"))
    parser.add_argument("--manage-json", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    policy = Path(os.environ.get("PREVIEW_RATE_POLICY", "/run/preview-policy/limits.json"))
    maintenance = policy.with_name("update-maintenance")
    if args.manage:
        if maintenance.exists():
            if args.manage_json:
                print(json.dumps({"error": "正在更新，暂时无法修改预览。"}, ensure_ascii=False))
                return
            parser.exit(1, "Preview update is in progress\n")
        try:
            def check_reopen(repo, pr, sha):
                name = verify_reopen(repo, pr, sha, load_repositories(args.repositories))
                directory = args.releases / repo / pr
                host = read_record(directory, REPOSITORY_HOST_BINDING).get("host")
                if host and os.environ.get("PREVIEW_WORKER_DOMAINS") == "1":
                    address = read_record(directory, HOST_BINDING).get("alias") or f"pr-{pr}"
                    try:
                        restored = provision_host(repo, name, pr, address)
                    except WaitingForCertificate:
                        raise ValueError("域名证书尚未就绪，请稍后再开启。")
                    if restored != host:
                        raise ValueError("原预览域名无法恢复。")
                return name

            manage_preview(args.incoming, args.releases, *args.manage, base_domain=os.environ.get("PREVIEW_BASE_DOMAIN"),
                           verify_reopen=check_reopen)
        except (ValueError, OSError, PublicationError, sqlite3.Error) as error:
            if args.manage_json:
                message = str(error) if isinstance(error, ValueError) else (
                    "无法确认 GitHub PR 状态，请稍后重试。" if isinstance(error, PublicationError) else "无法更新预览，请稍后重试。"
                )
                print(json.dumps({"error": message}, ensure_ascii=False))
                return
            parser.exit(1, f"{error}\n")
        if args.manage_json:
            print(json.dumps({"ok": True}))
        return

    base_domain = os.environ["PREVIEW_BASE_DOMAIN"]
    releases = args.releases.resolve()
    for repository_id, pr in pending_publications(releases):
        with repository_lock(args.incoming / repository_id):
            finish_publication(releases / repository_id / pr)
    quotas = RateLimits(args.incoming, policy)
    oidc = GitHubOIDC(
        f"https://{os.environ['PREVIEW_UPLOAD_DOMAIN']}", load_repositories(args.repositories),
        os.environ.get("PREVIEW_OIDC_JWKS_URL", JWKS_URL),
    )

    visit_slots = threading.BoundedSemaphore(4)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/deployment-status":
                job = self.headers.get("X-Prbeacon-Job", "")
                result = jobs.status(args.releases, job) if re.fullmatch("[a-f0-9]{32}", job) else None
                if result:
                    self.reply(200, "Deployment status", **result)
                else:
                    self.reply(404, "Unknown or superseded deployment")
                return
            if self.path == "/healthz":
                self.reply(HTTPStatus.OK, "Ready")
                return
            if self.path.split("?", 1)[0] == "/preview-limit":
                if not visit_slots.acquire(blocking=False):
                    self.reply(503, "Preview traffic is busy", retry_after=2)
                    return
                try:
                    target = preview_page(releases, self.headers.get("X-Preview-Directory", ""),
                                          self.headers.get("X-Forwarded-Uri", ""))
                    if target:
                        with quotas.visit(target, self.headers.get("X-Preview-Client", "")):
                            pass
                except QuotaExceeded as error:
                    self.reply(429, "Preview rate limit exceeded", retry_after=error.retry_after)
                    return
                except (ValueError, OSError, sqlite3.Error):
                    self.reply(503, "Preview rate limit unavailable")
                    return
                finally:
                    visit_slots.release()
                self.reply(200, "Ready")
                return
            status, message = HTTPStatus.OK, "Authorized"
            if maintenance.exists():
                self.reply(503, "Preview update is in progress", retry_after=MAINTENANCE_INTERVAL)
                return
            try:
                if self.path != "/authorize" or self.headers.get("X-Forwarded-Method") != "PUT":
                    raise PublicationError(HTTPStatus.NOT_FOUND, "Unknown endpoint")
                path = ARCHIVE_PATH.fullmatch(self.headers.get("X-Forwarded-Uri", ""))
                if not path:
                    raise PublicationError(HTTPStatus.BAD_REQUEST, "Invalid upload path")
                repository_id, pr, sha, upload = path.groups()
                publication = Publication(pr, sha, upload, self.headers.get(DIGEST_HEADER),
                                          build=self.headers.get(BUILD_HEADER), artifact=self.headers.get(ARTIFACT_HEADER))
                repository = oidc.authorize(self.headers.get("Authorization"), repository_id, "PUT", publication)
                verify_artifact(repository, publication, verify_head(repository, pr, sha))
                incoming = args.incoming / repository_id
                with repository_lock(incoming):
                    if not has_capacity(incoming, args.releases / repository_id, MAX_ARCHIVE):
                        raise PublicationError(HTTPStatus.INSUFFICIENT_STORAGE, "Repository storage quota exceeded")
                    if (incoming / ".authorizations" / upload / "put").exists():
                        raise PublicationError(HTTPStatus.CONFLICT, "Authorization already used; rerun the workflow")
                    with reserve_disk(args.incoming, args.releases, MAX_ARCHIVE), quotas.upload(repository.owner_id):
                        consume_grant(incoming, repository_id, "PUT", publication)
            except QuotaExceeded as error:
                self.reply(429, "GitHub owner upload quota exceeded", retry_after=error.retry_after)
                return
            except (PublicationError, AuthorizationError) as error:
                status, message = error.status, str(error)
            except ValueError:
                status, message = HTTPStatus.BAD_REQUEST, "Invalid publication metadata"
            except (OSError, sqlite3.Error) as error:
                if getattr(error, "errno", None) == errno.ENOSPC:
                    self.log_error("Upload storage reservation failed: %s", error)
                    self.reply(HTTPStatus.INSUFFICIENT_STORAGE, "Preview disk budget exceeded")
                    return
                self.log_error("Upload authorization failed: %s", error)
                status, message = HTTPStatus.INTERNAL_SERVER_ERROR, "Upload authorization failed"
            self.reply(status, message)

        def do_POST(self):
            if maintenance.exists():
                self.reply(503, "Preview update is in progress", retry_after=MAINTENANCE_INTERVAL)
                return
            status, message = HTTPStatus.OK, "Published"
            result = {}
            try:
                path = PUBLISH_PATH.fullmatch(self.path)
                if not path:
                    raise PublicationError(HTTPStatus.NOT_FOUND, "Unknown endpoint")
                repository_id = path[1]
                size = int(self.headers.get("Content-Length", 0))
                if not 0 < size <= 2048:
                    raise PublicationError(HTTPStatus.BAD_REQUEST, "Invalid request length")
                payload = json.loads(self.rfile.read(size))
                if not isinstance(payload, dict) or set(payload) - {"alias"} != {"pr", "sha", "upload", "digest", "build", "artifact"}:
                    raise ValueError("Invalid publication metadata")
                publication = Publication(**payload)
                repository = oidc.authorize(self.headers.get("Authorization"), repository_id, "POST", publication)
                incoming = args.incoming / repository_id
                releases = args.releases / repository_id
                with repository_lock(incoming):
                    consume_grant(incoming, repository_id, "POST", publication)
                    archive = incoming / publication.pr / publication.sha / f"{publication.upload}.zip"
                    if archive.is_file() and not has_capacity(incoming, releases, MAX_ARCHIVE + MAX_EXTRACTED):
                        raise PublicationError(HTTPStatus.INSUFFICIENT_STORAGE, "Repository storage quota exceeded")
                    processing = incoming / ".authorizations" / publication.upload / "processing"
                    if archive.is_file():
                        with reserve_disk(args.incoming, args.releases, MAX_ARCHIVE + MAX_EXTRACTED, processing):
                            label = publish(incoming, releases, repository, publication, base_domain=base_domain)
                    else:
                        label = publish(incoming, releases, repository, publication, base_domain=base_domain)
                    (incoming / ".authorizations" / publication.upload / "done").touch()
                if isinstance(label, dict):
                    self.reply(202, "Waiting for HTTPS. Publication will continue automatically.", retry_after=30, **label)
                    return
                result["url"] = "https://" + (label if "." in label else f"{label}.{base_domain}")
            except (PublicationError, AuthorizationError) as error:
                status, message = error.status, str(error)
            except InvalidAlias as error:
                status, message = HTTPStatus.BAD_REQUEST, str(error)
            except ValueError:
                status, message = HTTPStatus.BAD_REQUEST, "Invalid publication metadata"
            except (OSError, sqlite3.Error) as error:
                if getattr(error, "errno", None) == errno.ENOSPC:
                    self.log_error("Publication storage reservation failed: %s", error)
                    self.reply(HTTPStatus.INSUFFICIENT_STORAGE, "Preview disk budget exceeded")
                    return
                self.log_error("Publication failed: %s", error)
                status, message = HTTPStatus.INTERNAL_SERVER_ERROR, "Publication failed"
            self.reply(status, message, **result)

        def log_request(self, code="-", size="-"):
            if self.path.split("?", 1)[0] != "/preview-limit":
                super().log_request(code, size)

        def reply(self, status, message, *, retry_after=None, **result):
            data = json.dumps({"message": message, **result}).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            if self.path == "/deployment-status":
                self.send_header("Cache-Control", "private, no-store")
            if retry_after is not None:
                self.send_header("Retry-After", str(retry_after))
                self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

    server = ThreadingHTTPServer((args.bind, args.port), Handler)
    threading.Thread(target=scheduled_cleanup, args=(args.incoming, args.releases, args.repositories, maintenance), daemon=True).start()
    threading.Thread(target=scheduled_publications, args=(args, maintenance), daemon=True).start()
    server.serve_forever()


if __name__ == "__main__":
    main()
