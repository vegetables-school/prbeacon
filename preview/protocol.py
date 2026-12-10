"""Shared request format for the preview uploader and publisher."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass

REPOSITORY_ID = r"[1-9][0-9]{0,19}"
RUN_ID = r"[1-9][0-9]{0,19}"
RUN_ATTEMPT = r"[1-9][0-9]{0,8}"
UPLOAD = f"{RUN_ID}-{RUN_ATTEMPT}"
PR = r"[1-9][0-9]{0,9}"
SHA = r"[a-f0-9]{40}"
DIGEST = r"[a-f0-9]{64}"
DIGEST_HEADER = "X-Preview-Digest"
ALIAS = r"[a-z0-9](?:[a-z0-9-]{0,14}[a-z0-9])?"


class InvalidAlias(ValueError):
    pass


@dataclass(frozen=True)
class Publication:
    pr: str
    sha: str
    upload: str
    digest: str
    alias: str | None = None

    def __post_init__(self):
        for pattern, value in zip((PR, SHA, UPLOAD, DIGEST), (self.pr, self.sha, self.upload, self.digest)):
            if not isinstance(value, str) or not re.fullmatch(pattern, value):
                raise ValueError("Invalid publication metadata")
        if self.alias is not None and (
            not isinstance(self.alias, str) or not re.fullmatch(ALIAS, self.alias)
            or re.fullmatch(r"pr-[0-9]+", self.alias)
        ):
            raise InvalidAlias("Preview alias must be 1–16 lowercase letters, digits or hyphens, "
                               "start and end with a letter or digit, and not use pr-<number>")

    def fingerprint(self, repository_id):
        fields = (repository_id, self.pr, self.sha, self.upload, self.digest)
        return hashlib.sha256("/".join(fields).encode("ascii")).hexdigest()

    def audience(self, origin, method, repository_id):
        fingerprint = self.fingerprint(repository_id)
        if method.upper() == "POST" and self.alias is not None:
            fingerprint = hashlib.sha256(f"{fingerprint}/{self.alias}".encode("ascii")).hexdigest()
        return f"{origin}/preview/v1/{method.lower()}/{fingerprint}"
