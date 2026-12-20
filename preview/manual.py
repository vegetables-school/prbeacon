"""Administrator-only static sites. Invoked over Compose stdin, never exposed over HTTP."""
import argparse
import errno
import hashlib
import http.client
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
import time
import uuid
import zipfile
from contextlib import closing
from pathlib import Path

from preview import jobs
from preview.rate_limits import RateLimits, QuotaExceeded
from preview.catalog import connect
from preview.publish import DomainConnection, extract
from preview.storage import (ARCHIVE_LIMIT, EXTRACTED_LIMIT, RELEASE_AGE, REPOSITORY_QUOTA, has_capacity,
                             repository_lock, reserve_disk, tree_bytes, utc_string)

LABEL = r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?"
SLUG = re.compile(rf"{LABEL}(?:[.]{LABEL})?")
VERSION = re.compile(r"[a-f0-9]{32}-[a-f0-9]{64}")


def database(root):
    db = connect(root)
    db.executescript("""
        CREATE TABLE IF NOT EXISTS manual_sites (slug TEXT PRIMARY KEY, record TEXT NOT NULL, pending TEXT);
        CREATE TABLE IF NOT EXISTS manual_deletions (
          id INTEGER PRIMARY KEY, slug TEXT NOT NULL, record TEXT NOT NULL
        );
    """)
    return db


def checked_slug(slug):
    if not isinstance(slug, str) or not SLUG.fullmatch(slug):
        raise ValueError("二级域名和地址标识各需为 1–32 位小写字母、数字或连字符，首尾为字母或数字。")
    if slug in {"admin", "login", "upload", "api", "www", "preview", "prbeacon-origin", "prbeacon-edge-check"}:
        raise ValueError("此地址由系统保留。")
    return slug


def site_path(root, slug):
    return root / "manual" / checked_slug(slug)


def record_at(db, root, slug):
    row = db.execute("SELECT record,pending FROM manual_sites WHERE slug=?", (slug,)).fetchone()
    if not row:
        return None
    record = json.loads(row[0])
    if row[1]:
        pending = json.loads(row[1])
        pointer = site_path(root, slug) / "current"
        if pointer.is_symlink() and os.readlink(pointer) == pending["release"]:
            record = pending
        with db:
            if not record.get("release"):
                db.execute("DELETE FROM manual_sites WHERE slug=?", (slug,))
                return None
            db.execute("UPDATE manual_sites SET record=?,pending=NULL WHERE slug=?", (json.dumps(record), slug))
    return record


def save(db, slug, record, *, pending=None):
    db.execute("INSERT INTO manual_sites VALUES (?,?,?) ON CONFLICT(slug) DO UPDATE SET record=excluded.record,pending=excluded.pending",
               (slug, json.dumps(record), json.dumps(pending) if pending else None))


def present(root, record):
    current = site_path(root, record["slug"]) / "current"
    online = current.is_symlink() and os.readlink(current) == record.get("release")
    return {**record, "source": "admin-manual", "status": "deleted" if record.get("deletedAt") else "online" if online else "offline",
            "bytes": tree_bytes(site_path(root, record["slug"])), "quotaBytes": REPOSITORY_QUOTA,
            "url": "https://" + record["host"] + "/"}


def list_sites(root, deleted=False):
    with repository_lock(root / "manual"), closing(database(root)) as db:
        if deleted:
            return [{"deletionId": row[1], **json.loads(row[0]), "source": "admin-manual", "status": "deleted", "bytes": 0,
                     "url": "https://" + json.loads(row[0])["host"] + "/"}
                    for row in db.execute("SELECT record,id FROM manual_deletions ORDER BY id DESC LIMIT 1000")]
        records = [record_at(db, root, row[0]) for row in db.execute("SELECT slug FROM manual_sites ORDER BY slug").fetchall()]
        return [present(root, record) for record in records if record and record.get("release") and not record.get("deletedAt")]


def domain_name(value):
    if not isinstance(value, str) or len(value) > 220 or not re.fullmatch(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}", value):
        raise ValueError("请先配置有效的预览域名及其通配 DNS 和证书。")
    return value


def ensure_manual_domain(ticket, *, recycle=False):
    socket = os.environ.get("PREVIEW_DOMAIN_SOCKET")
    if not socket or not re.fullmatch(r"[a-f0-9-]{36}", ticket):
        raise ValueError("域名配置服务不可用。")
    with closing(DomainConnection(socket)) as conn:
        try:
            conn.request("POST", "/manual/" + ticket, headers={"X-Prbeacon-Recycle": "1"} if recycle else {})
            status = conn.getresponse().status
            if status == 202:
                return False
            if status != 204:
                raise ValueError("域名绑定失败，请检查 Workers 配置。")
            return True
        except http.client.HTTPException as error:
            raise ValueError("无法确认域名绑定结果。") from error


def promote(path, record):
    root, slug = path.parent.parent, path.name
    route = root / ".hosts" / record["host"]
    target = f"../manual/{slug}"
    with closing(database(root)) as db:
        previous = record_at(db, root, slug)
        if not os.path.lexists(route):
            route.symlink_to(target, target_is_directory=True)
        elif not route.is_symlink() or os.readlink(route) != target:
            raise ValueError("预览地址已被占用。")
        record.update(deployedAt=utc_string(time.time()), expiresAt=utc_string(time.time() + RELEASE_AGE))
        with db:
            save(db, slug, previous or {"slug": slug}, pending=record)
        jobs.activate(path, record["release"])
        return present(root, record_at(db, root, slug))


def deploy(incoming, root, slug, actor, stream, expected, *, create=False, domain=None, expected_bytes=None, ticket=None):
    checked_slug(slug)
    domain_name(domain)
    if not isinstance(actor, str) or not 1 <= len(actor) <= 254 or any(ord(c) < 32 for c in actor):
        raise ValueError("管理员身份无效。")
    area = incoming / "manual"
    path = site_path(root, slug)
    area.mkdir(parents=True, exist_ok=True)
    root.mkdir(parents=True, exist_ok=True)
    with repository_lock(root / "manual"), closing(database(root)) as db:
        previous = record_at(db, root, slug)
        recycle = bool(create and previous and previous.get("deletedAt"))
        if recycle:
            # Keep the tombstone until promotion. History lives in manual_deletions.
            if previous["host"] != ".".join([*reversed(slug.split(".")), domain]):
                raise ValueError("原站点根域名已变更，请使用新的地址标识。")
            previous = None
        if (create and previous is not None) or (not create and (previous is None or previous.get("deletedAt"))):
            raise ValueError("站点名已被占用，或站点不存在。请刷新列表。")
        if (previous or {}).get("release", "") != expected:
            raise ValueError("站点部署已变更，请刷新后重试。")
        if "." not in slug and not ticket:
            raise ValueError("单层地址需要启用 Workers。")
        requested = ".".join([*reversed(slug.split(".")), domain])
        if len(requested) > 253:
            raise ValueError("完整预览域名过长，请缩短地址标识或二级域名。")
        host = (previous or {}).get("host", requested)
        if previous and host != requested:
            raise ValueError("预览根域名已变更，请先恢复原域名或使用新的站点名。")
        hosts = root / ".hosts"
        hosts.mkdir(exist_ok=True)
        route = hosts / host
        target = f"../manual/{slug}"
        if os.path.lexists(route) and (not route.is_symlink() or os.readlink(route) != target):
            raise ValueError("此预览地址已被其他部署占用。")
        path.mkdir(parents=True, exist_ok=True)
        (area / slug).mkdir(exist_ok=True)
        if not has_capacity(area / slug, path, ARCHIVE_LIMIT + EXTRACTED_LIMIT):
            raise OSError(errno.ENOSPC, "站点存储配额不足。")
        receipt = area / ".authorizations" / uuid.uuid4().hex
        receipt.mkdir(parents=True)
        try:
            with reserve_disk(incoming, root, ARCHIVE_LIMIT + EXTRACTED_LIMIT, receipt / "processing"), \
                    tempfile.TemporaryDirectory(dir=area, prefix=".upload-") as scratch, \
                    tempfile.TemporaryDirectory(dir=path, prefix=".upload-") as staging:
                scratch = Path(scratch)
                archive = scratch / "artifact.zip"
                checksum = hashlib.sha256()
                size = 0
                with archive.open("xb") as output:
                    while chunk := stream.read(1024 * 1024):
                        size += len(chunk)
                        if size > ARCHIVE_LIMIT:
                            raise ValueError("ZIP 超过 100 MiB。")
                        checksum.update(chunk)
                        output.write(chunk)
                if expected_bytes is not None and size != expected_bytes:
                    raise ValueError("ZIP 上传不完整，请重新上传。")
                if not size:
                    raise ValueError("ZIP 不能为空。")
                # Compose mounts incoming and published separately. Extract on
                # the destination filesystem so publication remains an atomic
                # rename even when both mounts originate on the same host disk.
                site = Path(staging) / "site"
                site.mkdir()
                extract(archive, site)
                ready = not ticket or ensure_manual_domain(ticket, recycle=recycle)
                digest = checksum.hexdigest()
                if ready and previous and previous.get("digest") == digest and (path / "current").is_symlink():
                    jobs.cancel(path)
                    return present(root, previous)
                release = uuid.uuid4().hex + "-" + digest
                record = {"slug": slug, "actor": actor, "source": "admin-manual",
                          "release": release, "digest": digest, "host": host}
                site.rename(path / release)
                if not ready:
                    return jobs.enqueue(path, host, record)
                result = promote(path, record)
                jobs.cancel(path)
                return result
        finally:
            shutil.rmtree(receipt)


def manage(incoming, root, slug, operation, expected, actor, *, now=None):
    checked_slug(slug)
    if operation not in ("unpublish", "reopen", "delete"):
        raise ValueError("无效的站点操作。")
    with repository_lock(root / "manual"), closing(database(root)) as db:
        record = record_at(db, root, slug)
        if not record or record.get("deletedAt") or record.get("release") != expected:
            raise ValueError("站点部署已变更或已删除，请刷新后重试。")
        path = site_path(root, slug)
        current = path / "current"
        changed = time.time() if now is None else now
        jobs.cancel(path)
        record["lastOperator"] = actor
        if operation == "reopen":
            from preview.catalog import timestamp
            if (timestamp(record.get("expiresAt")) or 0) <= changed:
                raise ValueError("站点产物已到期，请重新上传。")
            version = path / record["release"]
            if not VERSION.fullmatch(record["release"]) or version.is_symlink() or not (version / "index.html").is_file():
                raise ValueError("站点产物不可用，请重新上传。")
            if current.is_symlink():
                raise ValueError("站点已经上线。")
            current.symlink_to(record["release"], target_is_directory=True)
            record["reopenedAt"] = utc_string(changed)
            record.pop("unpublishedAt", None)
        else:
            current.unlink(missing_ok=True)
            record["unpublishedAt"] = utc_string(changed)
            if operation == "delete":
                for entry in path.iterdir():
                    if VERSION.fullmatch(entry.name) and entry.is_dir() and not entry.is_symlink():
                        shutil.rmtree(entry)
                record["deletedAt"] = utc_string(changed)
        with db:
            save(db, slug, record)
            if operation == "delete":
                db.execute("INSERT INTO manual_deletions(slug,record) VALUES (?,?)", (slug, json.dumps(record)))
        return present(root, record)


def cleanup(incoming, root, now=None):
    from preview.catalog import timestamp
    now = time.time() if now is None else now
    for record in list_sites(root):
        if (timestamp(record.get("expiresAt")) or 0) <= now:
            try:
                manage(incoming, root, record["slug"], "delete", record["release"], "automatic-expiry", now=now)
            except ValueError:
                pass  # A concurrent upload superseded the expired version.
    with repository_lock(root / "manual"):
        area = incoming / "manual"
        area.mkdir(parents=True, exist_ok=True)
        for entry in area.iterdir():
            if entry.name.startswith(".upload-") and entry.is_dir() and not entry.is_symlink() and now - entry.stat().st_mtime > 86400:
                shutil.rmtree(entry)
        grants = area / ".authorizations"
        for receipt in grants.iterdir() if grants.is_dir() else []:
            if re.fullmatch(r"[a-f0-9]{32}", receipt.name) and receipt.is_dir() and not receipt.is_symlink() and now - receipt.stat().st_mtime > 86400:
                shutil.rmtree(receipt)
        for site in (root / "manual").iterdir() if (root / "manual").is_dir() else []:
            if not site.is_dir() or site.is_symlink() or not SLUG.fullmatch(site.name):
                continue
            pointer = site / "current"
            current = os.readlink(pointer) if pointer.is_symlink() else None
            for entry in site.iterdir():
                if entry.name.startswith(".upload-") and entry.is_dir() and not entry.is_symlink() and now - entry.stat().st_mtime > 86400:
                    shutil.rmtree(entry)
                    continue
                if VERSION.fullmatch(entry.name) and entry.name != current and entry.is_dir() and not entry.is_symlink() and now - entry.stat().st_mtime >= RELEASE_AGE:
                    shutil.rmtree(entry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("incoming", type=Path)
    parser.add_argument("root", type=Path)
    parser.add_argument("operation", choices=("retry", "list", "deleted", "deploy", "unpublish", "reopen", "delete"))
    parser.add_argument("--slug", default="")
    parser.add_argument("--domain", default="")
    parser.add_argument("--domain-ticket")
    parser.add_argument("--actor", default="")
    parser.add_argument("--expected", default="")
    parser.add_argument("--create", action="store_true")
    parser.add_argument("--length", type=int, default=0)
    args = parser.parse_args()
    try:
        if Path(os.environ.get("PREVIEW_RATE_POLICY", "/run/preview-policy/limits.json")).with_name("update-maintenance").exists():
            raise ValueError("正在更新服务，请稍后重试。")
        if args.operation == "retry":
            result = jobs.retry(args.root, args.slug)
        elif args.operation in ("list", "deleted"):
            result = list_sites(args.root, args.operation == "deleted")
        elif args.operation == "deploy":
            if not 0 < args.length <= ARCHIVE_LIMIT:
                raise ValueError("ZIP 大小必须在 1 字节至 100 MiB 之间。")
            area = args.incoming / "manual"
            area.mkdir(parents=True, exist_ok=True)
            limiter = RateLimits(area, Path(os.environ.get("PREVIEW_RATE_POLICY", "/run/preview-policy/limits.json")))
            try:
                with limiter.upload("admin-manual"):
                    result = deploy(args.incoming, args.root, args.slug, args.actor, sys.stdin.buffer,
                                    args.expected, create=args.create, domain=args.domain, expected_bytes=args.length, ticket=args.domain_ticket)
            finally:
                limiter.db.close()
                limiter.visits.close()
        else:
            result = manage(args.incoming, args.root, args.slug, args.operation, args.expected, args.actor)
        print(json.dumps({"ok": True, "result": result}, ensure_ascii=False))
    except QuotaExceeded as error:
        print(json.dumps({"ok": False, "status": 429, "message": "管理员手动上传已达到每日上限。", "retryAfter": error.retry_after}, ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error, RuntimeError, zipfile.BadZipFile) as error:
        print(json.dumps({"ok": False, "message": str(error) if isinstance(error, ValueError) else "站点操作失败，请检查配额和服务状态。"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
