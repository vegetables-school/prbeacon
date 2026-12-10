"""Live quotas for public navigation and authenticated uploads."""

import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote, urlsplit

from preview.protocol import PR, REPOSITORY_ID
from preview.storage import DAY, release_pattern

DEFAULTS = json.loads(Path(__file__).with_name("limits.json").read_text())["rateLimits"]


class QuotaExceeded(Exception):
    def __init__(self, retry_after):
        self.retry_after = retry_after


class RateLimits:
    def __init__(self, incoming, policy, clock=time.time):
        storage = incoming / ".rate-limits"
        storage.mkdir(mode=0o700, exist_ok=True)
        self.policy = policy
        self.clock = clock
        self.lock = threading.Lock()
        self.db = sqlite3.connect(storage / "counters.sqlite3", check_same_thread=False)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS buckets (
                scope TEXT, subject TEXT, reset INTEGER, count INTEGER,
                PRIMARY KEY (scope, subject, reset)
            );
            CREATE INDEX IF NOT EXISTS buckets_reset ON buckets(reset);
            CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY, secret BLOB NOT NULL);
        """)
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO identity VALUES (1, ?)", (secrets.token_bytes(32),))
        self.secret, = self.db.execute("SELECT secret FROM identity WHERE id = 1").fetchone()
        self.next_cleanup = 0

    def settings(self):
        try:
            values = json.loads(self.policy.read_text())
        except (FileNotFoundError, ValueError):
            return DEFAULTS
        if not isinstance(values, dict):
            return DEFAULTS
        return {
            key: value if type(value := values.get(key)) is int and 0 <= value <= 1_000_000 else default
            for key, default in DEFAULTS.items()
        }

    def ip_key(self, value):
        address = ipaddress.ip_address(value)
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        return hmac.new(self.secret, address.packed, hashlib.sha256).hexdigest()

    @contextmanager
    def charge(self, *requests):
        settings = self.settings()
        buckets = [(scope, subject, period, settings[scope]) for scope, subject, period in requests if settings[scope]]
        if not buckets:
            yield
            return
        # The publisher is single-process, with concurrent request threads.
        with self.lock, self.db:
            now = int(self.clock())
            if now >= self.next_cleanup:
                self.db.execute("DELETE FROM buckets WHERE reset <= ?", (now,))
                self.next_cleanup = now + 300
            retry = 0
            charges = []
            for scope, subject, period, ceiling in buckets:
                reset = (now // period + 1) * period
                key = (scope, subject, reset)
                existing = self.db.execute("SELECT count FROM buckets WHERE scope=? AND subject=? AND reset=?", key).fetchone()
                if existing and existing[0] >= ceiling:
                    retry = max(retry, reset - now)
                charges.append(key)
            if retry:
                raise QuotaExceeded(retry)
            yield
            self.db.executemany("""
                INSERT INTO buckets VALUES (?, ?, ?, 1)
                ON CONFLICT (scope, subject, reset) DO UPDATE SET count = count + 1
            """, charges)

    def visit(self, target, ip):
        return self.charge(("previewPerIpDay", target + ":" + self.ip_key(ip), DAY),
                           ("previewPerPrHour", target, 3600))

    def upload(self, owner):
        return self.charge(("uploadsPerOwnerDay", owner, DAY))


def preview_page(releases, root, uri):
    """Identify a served HTML page by its release, including alternate hosts."""
    try:
        directory = Path(root).resolve(strict=True)
        repository, pr, release = directory.relative_to(releases).parts
        if not (re.fullmatch(REPOSITORY_ID, repository) and re.fullmatch(PR, pr)
                and release_pattern.fullmatch(release)):
            return None
        path = unquote(urlsplit(uri).path)
        if path.endswith("/"):
            path += "index.html"
        if not path.lower().endswith((".html", ".htm")):
            return None
        page = (directory / path.lstrip("/")).resolve(strict=True)
        if page.is_relative_to(directory) and page.is_file():
            return f"{repository}/{pr}"
    except (OSError, ValueError, RuntimeError):
        return None
    return None
