"""Repository storage accounting and expiry for the public preview service."""

import errno
import fcntl
import json
import os
import re
import shutil
import sqlite3
import tempfile
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

from preview.catalog import finish_publication, get_preview, save_preview, timestamp
from preview.protocol import DIGEST, PR, REPOSITORY_ID, SHA, UPLOAD

limits = json.loads(Path(__file__).with_name("limits.json").read_text())
REPOSITORY_QUOTA = limits["repositoryQuotaBytes"]
GLOBAL_QUOTA = limits["globalPreviewQuotaBytes"]
DISK_RESERVE = limits["diskReserveBytes"]
ARCHIVE_LIMIT = 100 * 1024**2
EXTRACTED_LIMIT = 300 * 1024**2
DAY = 24 * 60 * 60
RELEASE_AGE = 30 * DAY
CLOSED_PR_AGE = 7 * DAY
STAGING_AGE = DAY
release_pattern = re.compile(rf"{SHA}-{UPLOAD}-{DIGEST}")


def read_record(pr, filename=".preview.json"):
    try:
        data = json.loads((pr / filename).read_text())
        return data if isinstance(data, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def write_record(pr, record, filename=".preview.json"):
    with tempfile.NamedTemporaryFile(mode="w", dir=pr, prefix=".record-", delete=False) as output:
        staged = output.name
        try:
            os.fchmod(output.fileno(), 0o644)
            json.dump(record, output, ensure_ascii=False)
            output.flush()
            os.replace(staged, pr / filename)
        finally:
            if os.path.exists(staged):
                os.unlink(staged)


def utc_string(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat()


def remember_preview_host(pr, record, base_domain):
    if not record.get("previewHost"):
        host = read_record(pr, ".repository-hostname.json").get("host")
        if not host and base_domain:
            label = read_record(pr, ".hostname.json").get("label") or f"pr-{pr.name}-r{pr.parent.name}"
            host = f"{label}.{base_domain}"
        if host:
            record["previewHost"] = host


def manage_preview(incoming_root, releases_root, operation, repository_id, number, expected, *,
                   verify_reopen=None, base_domain=None):
    if (operation not in ("unpublish", "delete", "reopen") or not re.fullmatch(REPOSITORY_ID, repository_id)
            or not re.fullmatch(PR, number) or not release_pattern.fullmatch(expected)):
        raise ValueError("Invalid preview operation")
    incoming = incoming_root / repository_id
    pr = releases_root / repository_id / number
    with repository_lock(incoming):
        if pr.parent.is_symlink() or pr.is_symlink() or not pr.is_dir():
            raise ValueError("Preview does not exist.")
        finish_publication(pr)
        current = pr / "current"
        record = get_preview(pr)
        active = os.readlink(current) if current.is_symlink() else None
        if (active or record.get("release")) != expected:
            raise ValueError("Preview changed. Refresh before managing it.")
        from preview import jobs
        jobs.cancel(pr)
        changed_at = utc_string(datetime.now(timezone.utc).timestamp())
        release = pr / expected
        if operation == "reopen":
            if active or current.exists():
                raise ValueError("此预览已上线，请刷新列表。")
            entry = release / "index.html"
            if (record.get("deletedAt") or release.is_symlink() or not release.is_dir()
                    or entry.is_symlink() or not entry.is_file() or not entry.stat().st_size):
                raise ValueError("原产物已删除或清理，请重新发布预览。")
            if verify_reopen is None:
                raise ValueError("无法校验 GitHub PR，请重新发布预览。")
            record["repository"] = verify_reopen(repository_id, number, expected.split("-")[0])
            record.pop("unpublishedAt", None)
            record.pop("unpublishedReason", None)
            record.pop("expiresAt", None)
            record.pop("prClosedAt", None)
            record["reopenedAt"] = changed_at
            current.symlink_to(expected)
            try:
                save_preview(pr, record)
            except (OSError, sqlite3.Error):
                current.unlink()
                raise
            return
        if record.get("release") != expected:
            record = {"release": expected, "deployedAt": utc_string(release.stat().st_mtime)}
        record["unpublishedAt"] = changed_at
        if current.is_symlink():
            current.unlink()
        if operation == "delete":
            if record.get("deletedAt"):
                raise ValueError("此预览已删除，请刷新列表。")
            record["deletedAt"] = changed_at
            remember_preview_host(pr, record, base_domain)
            for entry in pr.iterdir():
                if release_pattern.fullmatch(entry.name) and entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
        save_preview(pr, record)


@contextmanager
def repository_lock(incoming):
    incoming.mkdir(parents=True, exist_ok=True)
    with (incoming / ".storage.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def tree_bytes(directory):
    total = 0
    for root, _directories, files in os.walk(directory):
        for name in files:
            path = os.path.join(root, name)
            try:
                if not os.path.islink(path):
                    total += os.stat(path).st_size
            except FileNotFoundError:
                continue
    return total


def has_capacity(incoming, releases, additional):
    grants = incoming / ".authorizations"
    # Dufs receives bodies outside the publisher process. Reserve the full
    # upload limit until the publisher has removed the archive.
    reserved = sum(
        ARCHIVE_LIMIT for grant in grants.iterdir()
        if (grant / "put").is_file() and not (grant / "done").is_file()
    ) if grants.is_dir() else 0
    return (tree_bytes(incoming) + tree_bytes(releases) + reserved + additional <= REPOSITORY_QUOTA
            and shutil.disk_usage(incoming).free >= reserved + additional)


@contextmanager
def reserve_disk(incoming_root, releases_root, additional, processing=None):
    """Account for pending writes across all repositories on the same preview volume."""
    if incoming_root.stat().st_dev != releases_root.stat().st_dev:
        raise OSError(errno.ENOSPC, "Preview staging and releases must share the budgeted filesystem")
    with (incoming_root / ".disk.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        reserved = 0
        for receipt in incoming_root.glob("*/.authorizations/*"):
            if (receipt / "put").is_file() and not (receipt / "done").is_file():
                reserved += ARCHIVE_LIMIT
            if (receipt / "processing").is_file():
                reserved += ARCHIVE_LIMIT + EXTRACTED_LIMIT
        if (shutil.disk_usage(incoming_root).free < reserved + additional + DISK_RESERVE
                or tree_bytes(incoming_root) + tree_bytes(releases_root) + reserved + additional > GLOBAL_QUOTA):
            raise OSError(errno.ENOSPC, "Global preview storage budget exceeded")
        if processing is None:
            # The caller creates its receipt before another upload can reserve disk.
            yield
            return
        processing.touch()
        fcntl.flock(lock, fcntl.LOCK_UN)
    try:
        yield
    finally:
        processing.unlink(missing_ok=True)


def reap_staging(incoming, now):
    for pr in incoming.iterdir():
        if not re.fullmatch(PR, pr.name) or not pr.is_dir() or pr.is_symlink():
            continue
        for revision in pr.iterdir():
            if not re.fullmatch(SHA, revision.name) or not revision.is_dir() or revision.is_symlink():
                continue
            for archive in revision.glob("*.zip"):
                if re.fullmatch(UPLOAD, archive.stem) and archive.is_file() and archive.stat().st_mtime <= now - STAGING_AGE:
                    archive.unlink()

    grants = incoming / ".authorizations"
    if grants.is_dir():
        for grant in grants.iterdir():
            if re.fullmatch(UPLOAD, grant.name) and grant.is_dir() and not grant.is_symlink():
                if grant.stat().st_mtime <= now - STAGING_AGE:
                    shutil.rmtree(grant)


def reap_releases(releases, now, closed_at, *, repository_unpublished_reason=None, base_domain=None):
    if not releases.is_dir():
        return
    for pr in releases.iterdir():
        if not re.fullmatch(PR, pr.name) or not pr.is_dir() or pr.is_symlink():
            continue
        finish_publication(pr)
        current = pr / "current"
        current_name = os.readlink(current) if current.is_symlink() else None
        record = get_preview(pr)
        for release in pr.iterdir():
            if not release_pattern.fullmatch(release.name) or release.is_symlink() or not release.is_dir():
                continue
            deployed = release.stat().st_mtime
            if release.name == record.get("release"):
                recorded = timestamp(record.get("deployedAt"))
                if recorded is not None:
                    deployed = recorded
            if deployed > now - RELEASE_AGE:
                continue
            if release.name == current_name or release.name == record.get("release"):
                if release.name == current_name:
                    current.unlink()
                    current_name = None
                if record.get("release") != release.name:
                    record = {"release": release.name, "deployedAt": utc_string(deployed)}
                record.setdefault("unpublishedAt", utc_string(now))
                record.setdefault("deletedAt", utc_string(now))
                remember_preview_host(pr, record, base_domain)
                save_preview(pr, record)
            shutil.rmtree(release)

        if current_name is None or not release_pattern.fullmatch(current_name):
            continue
        active = pr / current_name
        if active.is_symlink() or not active.is_dir():
            continue
        if record.get("release") != current_name:
            record = {"release": current_name, "deployedAt": utc_string(active.stat().st_mtime)}
        previous = record.copy()
        expires = timestamp(record.get("expiresAt"))
        due = expires is not None and expires <= now
        if not due and not repository_unpublished_reason:
            closed = closed_at(pr.name)
            if closed == 0:
                record.pop("prClosedAt", None)
                record.pop("expiresAt", None)
            elif closed is not None:
                record["prClosedAt"] = utc_string(closed)
                record["expiresAt"] = utc_string(closed + CLOSED_PR_AGE)
                due = closed + CLOSED_PR_AGE <= now
        if due or repository_unpublished_reason:
            record["unpublishedAt"] = utc_string(now)
            if repository_unpublished_reason:
                record["unpublishedReason"] = repository_unpublished_reason
            current.unlink()
        if record != previous:
            save_preview(pr, record)
