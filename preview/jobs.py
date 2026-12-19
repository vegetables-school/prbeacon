"""Durable certificate waits. Only validated, extracted releases enter this queue."""
import json
import os
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager

from preview.catalog import connect
from preview.storage import DAY, repository_lock

WAIT = 1800
INTERVAL = 30


@contextmanager
def database(root):
    with closing(connect(root)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("""CREATE TABLE IF NOT EXISTS deployment_jobs (
            target TEXT PRIMARY KEY, job TEXT UNIQUE, host TEXT, phase TEXT,
            created INTEGER, deadline INTEGER, due INTEGER, record TEXT, previous TEXT, message TEXT
        )""")
        yield db


def pointer(path):
    current = path / "current"
    return os.readlink(current) if current.is_symlink() else None


def activate(path, release):
    link = path / (".current-" + uuid.uuid4().hex)
    link.symlink_to(release, target_is_directory=True)
    os.replace(link, path / "current")


def cancel(path):
    with database(path.parent.parent) as db:
        db.execute("DELETE FROM deployment_jobs WHERE target=?", (f"{path.parent.name}/{path.name}",))


def enqueue(path, host, record):
    now = int(time.time())
    job = uuid.uuid4().hex
    target = f"{path.parent.name}/{path.name}"
    with database(path.parent.parent) as db:
        db.execute("INSERT OR REPLACE INTO deployment_jobs VALUES (?,?,?,'waiting',?,?,?,?,?,?)",
                   (target, job, host, now, now + WAIT, now + INTERVAL, json.dumps(record), pointer(path), ""))
    return {"job": job, "phase": "waiting", "host": host}


def status(root, job):
    with database(root) as db:
        row = db.execute("SELECT * FROM deployment_jobs WHERE job=? AND target NOT LIKE 'manual/%'", (job,)).fetchone()
    if not row:
        return None
    result = {"phase": row["phase"]}
    if row["phase"] == "ready":
        if pointer(root / row["target"]) != json.loads(row["record"])["release"]:
            return None
        result["url"] = "https://" + row["host"]
    return result


def retry(root, job):
    now = int(time.time())
    with database(root) as db:
        if not db.execute("""UPDATE deployment_jobs SET phase='waiting', deadline=?, due=?, message=''
                             WHERE job=? AND phase='failed' AND created>?""",
                          (now + WAIT, now, job, now - DAY)).rowcount:
            raise ValueError("部署状态已变更或已超过 24 小时，请刷新列表。")
    return {"phase": "waiting"}


def process(incoming, root, probe, promote, now=None):
    now = int(time.time()) if now is None else now
    with database(root) as db:
        db.execute("DELETE FROM deployment_jobs WHERE created<=?", (now - DAY,))
        rows = db.execute("""SELECT * FROM deployment_jobs WHERE phase='waiting' AND due<=?
                             ORDER BY due LIMIT 20""", (now,)).fetchall()
    for row in rows:
        job, target = row["job"], row["target"]
        repo = target.split('/')[0]
        path = root / target
        record = json.loads(row["record"])
        phase, message = "waiting", ""
        ready = probe(row["host"], target)
        # Never hold the storage lock during edge probes. Recheck ownership after network I/O.
        with repository_lock(root / "manual" if repo == "manual" else incoming / repo):
            with database(root) as db:
                if not db.execute("SELECT 1 FROM deployment_jobs WHERE job=? AND phase='waiting'", (job,)).fetchone():
                    continue
            try:
                current = pointer(path)
                if current == record["release"]:
                    # A duplicate upload can still be waiting for its existing hostname.
                    if ready:
                        phase = "ready"
                elif current != row["previous"]:
                    raise ValueError("当前版本已变更。")
                elif ready:
                    release = path / record["release"]
                    if release.is_symlink() or not (release / "index.html").is_file():
                        raise ValueError("产物已清理。")
                    promote(path, record)
                    phase = "ready"
            except ValueError as error:
                phase, message = "failed", str(error)
            except (OSError, sqlite3.Error):
                message = "无法完成发布，请检查服务状态。"
            if phase == "waiting" and now >= row["deadline"]:
                phase, message = "failed", message or "证书或回源验证超时，请检查域名配置后重试。"
            with database(root) as db:
                db.execute("UPDATE deployment_jobs SET phase=?,message=?,due=? WHERE job=?",
                           (phase, message, now + INTERVAL, job))
