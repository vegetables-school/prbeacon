"""SQLite catalog for deployment records, deletion history and eligibility checks."""

import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from preview.protocol import PR, REPOSITORY_ID, SHA, UPLOAD, DIGEST

DATABASE = Path(".preview-catalog") / "metadata.sqlite"
RELEASE = re.compile(rf"{SHA}-{UPLOAD}-{DIGEST}")
HISTORY_FILE = re.compile(r"[a-f0-9]{64}\.json")
SCHEMA = (
    """CREATE TABLE preview_records (
         repository_id TEXT NOT NULL, pr TEXT NOT NULL, entry TEXT NOT NULL,
         deployed_at REAL, deleted_at REAL, expires_at REAL, record TEXT NOT NULL,
         PRIMARY KEY (repository_id, pr, entry)
       ) WITHOUT ROWID""",
    """CREATE INDEX preview_publications ON preview_records
       (deployed_at DESC, repository_id, pr) WHERE entry = '' AND deleted_at IS NULL""",
    """CREATE INDEX preview_deletions ON preview_records
       (deleted_at DESC, repository_id, pr, entry) WHERE deleted_at IS NOT NULL""",
    """CREATE INDEX preview_expiry ON preview_records
       (expires_at) WHERE entry = '' AND expires_at IS NOT NULL AND deleted_at IS NULL""",
    """CREATE TABLE repository_checks (
         repository_id TEXT PRIMARY KEY, unverified_since REAL NOT NULL
       ) WITHOUT ROWID""",
)


def timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value[:-1] + "+00:00" if value.endswith("Z") else value)
        return parsed.timestamp() if parsed.tzinfo is not None else None
    except (ValueError, OverflowError):
        return None


def legacy_record(path):
    if path.is_symlink():
        return {}
    try:
        value = json.loads(path.read_text())
        return value if isinstance(value, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def directories(root, pattern):
    return (entry for entry in root.iterdir()
            if re.fullmatch(pattern, entry.name) and not entry.is_symlink() and entry.is_dir())


def put(database, pr, record, entry=""):
    if not RELEASE.fullmatch(str(record.get("release", ""))):
        raise ValueError("Invalid preview release in catalog")
    database.execute("""
        INSERT INTO preview_records VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pr, entry) DO UPDATE SET
          deployed_at=excluded.deployed_at, deleted_at=excluded.deleted_at,
          expires_at=excluded.expires_at, record=excluded.record
        """, (pr.parent.name, pr.name, entry, timestamp(record.get("deployedAt")), timestamp(record.get("deletedAt")),
              timestamp(record.get("expiresAt")), json.dumps(record, ensure_ascii=False)))


def import_legacy(database, root):
    for repo in directories(root, REPOSITORY_ID):
        since = legacy_record(repo / ".repository-eligibility.json").get("unverifiedSince")
        if type(since) in (int, float) and since > 0:
            database.execute("INSERT INTO repository_checks VALUES (?, ?)", (repo.name, since))
        for pr in directories(repo, PR):
            record = legacy_record(pr / ".preview.json")
            pointer = pr / "current"
            if pointer.is_symlink():
                release = os.readlink(pointer)
                if RELEASE.fullmatch(release) and release != record.get("release"):
                    path = pr / release
                    if not path.is_symlink() and path.is_dir():
                        deployed = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc).isoformat()
                        record = {"release": release, "deployedAt": deployed}
            if RELEASE.fullmatch(str(record.get("release", ""))):
                put(database, pr, record)
            history = pr / ".deletions"
            if history.is_symlink() or not history.is_dir():
                continue
            for file in history.iterdir():
                if HISTORY_FILE.fullmatch(file.name) and file.is_file():
                    entry = legacy_record(file)
                    if RELEASE.fullmatch(str(entry.get("release", ""))) and timestamp(entry.get("deletedAt")) is not None:
                        put(database, pr, entry, file.stem)


def connect(root):
    path = root / DATABASE
    path.parent.mkdir(mode=0o750, exist_ok=True)
    database = sqlite3.connect(path, timeout=10)
    try:
        version = database.execute("PRAGMA user_version").fetchone()[0]
        if version == 0:
            with database:
                database.execute("BEGIN IMMEDIATE")
                if database.execute("PRAGMA user_version").fetchone()[0] == 0:
                    for statement in SCHEMA:
                        database.execute(statement)
                    import_legacy(database, root)
                    database.execute("PRAGMA user_version = 1")
            version = database.execute("PRAGMA user_version").fetchone()[0]
        if version != 1:
            raise RuntimeError("Unsupported preview catalog schema")
        return database
    except BaseException:
        database.close()
        raise


def get_preview(pr):
    with closing(connect(pr.parent.parent)) as database:
        row = database.execute("SELECT record FROM preview_records WHERE repository_id=? AND pr=? AND entry=''",
                               (pr.parent.name, pr.name)).fetchone()
    return json.loads(row[0]) if row else {}


def save_preview(pr, record):
    with closing(connect(pr.parent.parent)) as database, database:
        put(database, pr, record)


def stage_publication(pr, record, archive):
    with closing(connect(pr.parent.parent)) as database, database:
        put(database, pr, {**record, "_archive": archive}, "pending")


def finish_publication(pr):
    with closing(connect(pr.parent.parent)) as database, database:
        key = (pr.parent.name, pr.name)
        row = database.execute(
            "SELECT record FROM preview_records WHERE repository_id=? AND pr=? AND entry='pending'", key
        ).fetchone()
        if not row:
            return
        record = json.loads(row[0])
        archive = record.pop("_archive")
        pointer = pr / "current"
        if pointer.is_symlink() and os.readlink(pointer) == record["release"]:
            if archive:
                entry, deleted = archive
                put(database, pr, deleted, entry)
            put(database, pr, record)
        database.execute("DELETE FROM preview_records WHERE repository_id=? AND pr=? AND entry='pending'", key)


def pending_publications(root):
    with closing(connect(root)) as database:
        return database.execute("SELECT repository_id, pr FROM preview_records WHERE entry='pending'").fetchall()


def get_unverified_since(repo):
    with closing(connect(repo.parent)) as database:
        row = database.execute("SELECT unverified_since FROM repository_checks WHERE repository_id=?",
                               (repo.name,)).fetchone()
    return row[0] if row else None


def set_unverified_since(repo, since):
    with closing(connect(repo.parent)) as database, database:
        if since is None:
            database.execute("DELETE FROM repository_checks WHERE repository_id=?", (repo.name,))
        else:
            database.execute("INSERT OR REPLACE INTO repository_checks VALUES (?, ?)", (repo.name, since))
