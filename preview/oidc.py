"""Authorize the publication workflow of a public repository on the GitHub repository allowlist."""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from http import HTTPStatus
from threading import Lock

import jwt

from preview.protocol import REPOSITORY_ID, RUN_ATTEMPT, RUN_ID

ISSUER = "https://token.actions.githubusercontent.com"
JWKS_URL = f"{ISSUER}/.well-known/jwks"
REPOSITORY_NAME = r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}"
PUBLISH_WORKFLOW = "publish-preview.yml"


@dataclass(frozen=True)
class Repository:
    name: str
    repository_id: str
    owner_id: str
    branch: str
    actor: str | None = None


class AuthorizationError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def load_repositories(path):
    entries = json.loads(path.read_text())
    if not isinstance(entries, list) or not 1 <= len(entries) <= 50:
        raise ValueError("Expected 1–50 allowed GitHub repositories")
    repositories = {}
    names = set()
    for entry in entries:
        if (not isinstance(entry, dict) or set(entry) != {"name", "repository_id", "owner_id"}
                or not isinstance(entry["name"], str) or not re.fullmatch(REPOSITORY_NAME, entry["name"])
                or any(type(entry[key]) is not int or not re.fullmatch(REPOSITORY_ID, str(entry[key]))
                       for key in ("repository_id", "owner_id"))):
            raise ValueError("Invalid allowed GitHub repository")
        repository_id, owner_id, name = str(entry["repository_id"]), str(entry["owner_id"]), entry["name"].casefold()
        if repository_id in repositories or name in names:
            raise ValueError("Each GitHub repository may appear only once")
        repositories[repository_id] = (name, owner_id)
        names.add(name)
    return repositories


def repository_allowed(repositories, repository_id, name, owner_id):
    return isinstance(name, str) and repositories.get(repository_id) == (name.casefold(), owner_id)


class GitHubOIDC:
    def __init__(self, origin, repositories, jwks_url=JWKS_URL):
        self.origin = origin
        self.repositories = repositories
        self.keys = jwt.PyJWKClient(jwks_url, lifespan=60, timeout=5)
        self.key_lock = Lock()

    def authorize(self, authorization, requested_repository_id, method, publication):
        match = re.fullmatch(r"Bearer ([A-Za-z0-9_.-]{1,8192})", authorization or "")
        if not match:
            raise AuthorizationError(HTTPStatus.UNAUTHORIZED, "GitHub Actions OIDC token required")
        token = match[1]
        try:
            header = jwt.get_unverified_header(token)
            kid = header.get("kid")
            if header.get("alg") != "RS256" or not isinstance(kid, str) or not kid:
                raise jwt.InvalidTokenError()
            # Do not refresh the signing keys for each untrusted, unknown key ID.
            with self.key_lock:
                key = next((key for key in self.keys.get_signing_keys() if key.key_id == kid), None)
            if key is None:
                raise jwt.InvalidTokenError()
            claims = jwt.decode(
                token, key, algorithms=["RS256"], issuer=ISSUER,
                audience=publication.audience(self.origin, method, requested_repository_id),
                options={
                    "require": ["exp", "iat", "nbf", "iss", "aud"],
                    "strict_aud": True,
                    "enforce_minimum_key_length": True,
                },
            )
        except jwt.PyJWKClientConnectionError as error:
            raise AuthorizationError(HTTPStatus.SERVICE_UNAVAILABLE, "GitHub signing keys unavailable") from error
        except (jwt.PyJWTError, ValueError, TypeError, OverflowError) as error:
            raise AuthorizationError(HTTPStatus.UNAUTHORIZED, "Invalid GitHub Actions OIDC token") from error

        repository_id = str(claims.get("repository_id"))
        owner_id = str(claims.get("repository_owner_id"))
        repository = claims.get("repository")
        ref = claims.get("ref")
        run_id, attempt = claims.get("run_id"), claims.get("run_attempt")
        if (
            not repository_allowed(self.repositories, repository_id, repository, owner_id)
            or claims.get("repository_visibility") != "public"
            or not re.fullmatch(REPOSITORY_ID, repository_id)
            or repository_id != requested_repository_id
            or not isinstance(repository, str)
            or not re.fullmatch(REPOSITORY_NAME, repository)
            or not isinstance(ref, str)
            or not ref.startswith("refs/heads/")
            or claims.get("workflow_ref") != f"{repository}/.github/workflows/{PUBLISH_WORKFLOW}@{ref}"
            or claims.get("event_name") != "workflow_run"
            or not re.fullmatch(RUN_ID, str(run_id))
            or not re.fullmatch(RUN_ATTEMPT, str(attempt))
        ):
            raise AuthorizationError(HTTPStatus.FORBIDDEN, "Workflow is not allowed to publish this repository")
        if publication.upload != f"{run_id}-{attempt}":
            raise AuthorizationError(HTTPStatus.FORBIDDEN, "Upload does not belong to this workflow run")
        actor = claims.get("actor")
        if not isinstance(actor, str) or not re.fullmatch(r"[A-Za-z0-9-]{1,39}(?:\[bot\])?", actor):
            actor = None
        return Repository(repository, repository_id, owner_id, ref.removeprefix("refs/heads/"), actor)
