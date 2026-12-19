"""End-to-end smoke with real Caddy and Dufs and a loopback GitHub fixture."""

import hashlib
import http.client
import io
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import asdict, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from socketserver import UnixStreamServer
from urllib.parse import parse_qs, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
from jwt.algorithms import RSAAlgorithm

from preview.catalog import get_preview
from preview.oidc import ISSUER, PUBLISH_WORKFLOW, Repository
from preview.protocol import ARTIFACT_HEADER, BUILD_HEADER, DIGEST_HEADER, Publication

ROOT = Path(__file__).resolve().parents[1]
SHA = "a" * 40
RUN_ID = "78"


def free_port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


@unittest.skipUnless(os.getenv("CADDY_BIN") and os.getenv("DUFS_BIN"), "Set CADDY_BIN and DUFS_BIN to run")
class PreviewIsolation(unittest.TestCase):

    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.temp = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.incoming, self.published = self.temp / "incoming", self.temp / "published"
        self.incoming.mkdir()
        self.published.mkdir()
        self.port = free_port()
        self.host = "localhost"
        self.domain = f"{self.host}:{self.port}"
        self.origin = f"https://{self.domain}"
        catalog = self.temp / "repositories.json"
        self.projects = {
            "cherry": Repository("example-org/cherry-markdown", "101", "77", "dev"),
            "design": Repository("example-org/tdesign", "102", "77", "main"),
        }
        catalog.write_text(json.dumps([
            {"name": repo.name, "repository_id": int(repo.repository_id), "owner_id": int(repo.owner_id)}
            for repo in self.projects.values()
        ]))
        self.repository_overrides = {}
        self.artifacts = {}
        self.duplicates = False
        self.head_sha = SHA
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        jwk = RSAAlgorithm.to_jwk(self.key.public_key(), as_dict=True)
        jwk.update(kid="fixture", alg="RS256", use="sig")
        self.fixture_url = self.start_github(jwk)

        cert, key = self.temp / "cert.pem", self.temp / "key.pem"
        subprocess.run(
            ["openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
             "-subj", "/CN=localhost", "-addext",
             "subjectAltName=DNS:localhost,DNS:*.preview.site.test",
             "-keyout", str(key), "-out", str(cert)],
            check=True, capture_output=True,
        )
        extra_certs = self.temp / "certificates"
        extra_certs.mkdir()
        extra_cert, extra_key = self.temp / "repository.pem", self.temp / "repository-key.pem"
        subprocess.run(
            ["openssl", "req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
             "-subj", "/CN=Repository preview", "-addext",
             "subjectAltName=DNS:*.example-org-cherry-markdown.site.test,DNS:*.example-org-tdesign.site.test,DNS:*.manual.site.test,DNS:prbeacon-origin.site.test",
             "-keyout", str(extra_key), "-out", str(extra_cert)],
            check=True, capture_output=True,
        )
        (extra_certs / "repository.pem").write_bytes(extra_cert.read_bytes() + extra_key.read_bytes())
        self.ssl_context = ssl.create_default_context(cafile=str(cert))
        self.ssl_context.load_verify_locations(cafile=str(extra_cert))
        self.client_env = {
            "SSL_CERT_FILE": str(cert), "GITHUB_API_URL": self.fixture_url,
            "PREVIEW_UPLOAD_URL": self.origin,
            "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "fixture-runner", "GH_TOKEN": "fixture-read",
        }
        dufs, publisher = free_port(), free_port()
        self.health_port = free_port()
        self.dufs_port = dufs
        self.start("dufs", [os.environ["DUFS_BIN"], str(self.incoming), "--bind", "127.0.0.1",
                            "--port", str(dufs), "--allow-upload"], dufs)
        self.publisher_port = publisher
        self.publisher_command = [sys.executable, "-B", "-m", "preview.publish", str(self.incoming),
                                  str(self.published), str(catalog), "--port", str(publisher)]
        self.rate_policy = self.temp / "rate-policy.json"
        self.publisher_env = {
            "PREVIEW_RATE_POLICY": str(self.rate_policy),
            "PREVIEW_UPLOAD_DOMAIN": self.domain,
            "PREVIEW_BASE_DOMAIN": f"preview.site.test:{self.port}",
            "PREVIEW_GITHUB_API": self.fixture_url,
            "PREVIEW_GITHUB_READ_TOKEN": "",
            "PREVIEW_OIDC_JWKS_URL": f"{self.fixture_url}/jwks",
        }
        self.provision_socket = self.temp / "provision.sock"
        self.publisher_env.update(PREVIEW_DOMAIN_SOCKET=str(self.provision_socket), PREVIEW_REPOSITORY_ROOT="site.test")
        self.publisher = self.start_publisher()
        self.caddy_env = {
            "PREVIEW_HTTPS_PORT": str(self.port), "PREVIEW_HEALTH_PORT": str(self.health_port), "PREVIEW_BIND": "127.0.0.1",
            "XDG_CONFIG_HOME": str(self.temp / "caddy-config"), "XDG_DATA_HOME": str(self.temp / "caddy-data"),
            "PREVIEW_BASE_DOMAIN": "preview.site.test", "PREVIEW_UPLOAD_DOMAIN": self.host,
            "PREVIEW_REPOSITORY_ROOT": "site.test", "PREVIEW_REPOSITORY_ROOT_PATTERN": "site[.]test",
            "PREVIEW_REPOSITORY_TLS": f"load {extra_certs}",
            "PREVIEW_TLS_CERT": str(cert), "PREVIEW_TLS_KEY": str(key),
            "PREVIEW_DUFS": f"127.0.0.1:{dufs}", "PREVIEW_PUBLISHER": f"127.0.0.1:{publisher}",
            "PREVIEW_RELEASE_ROOT": str(self.published),
            "PREVIEW_VISITS_LOG": str(self.temp / "preview-visits.json"),
        }
        self.caddy = self.start_caddy(self.caddy_env)

    def start_caddy(self, env):
        return self.start("caddy", [os.environ["CADDY_BIN"], "run", "--adapter", "caddyfile",
                                   "--config", str(ROOT / "Caddyfile")], self.port, env)

    def start_publisher(self):
        return self.start("publisher", self.publisher_command, self.publisher_port, self.publisher_env)

    def start(self, name, command, port, env=None):
        log = self.temp / f"{name}.log"
        with log.open("wb") as stream:
            process = subprocess.Popen(command, cwd=ROOT, env={**os.environ, **(env or {})},
                                       stdout=stream, stderr=subprocess.STDOUT)
        self.stack.callback(self.stop, process)
        for _ in range(50):
            if process.poll() is not None:
                break
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                    return process
            except OSError:
                time.sleep(0.1)
        self.fail(f"{name} failed to start:\n{log.read_text()}")

    @staticmethod
    def stop(process):
        if process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    def token(self, slug, **overrides):
        now = int(time.time())
        project = self.projects[slug]
        claims = {
            "iss": ISSUER, "aud": self.origin, "iat": now - 1, "nbf": now - 1, "exp": now + 120,
            "repository": project.name, "repository_id": project.repository_id,
            "repository_owner_id": project.owner_id, "repository_visibility": "public",
            "workflow_ref": f"{project.name}/.github/workflows/{PUBLISH_WORKFLOW}@refs/heads/{project.branch}",
            "ref": f"refs/heads/{project.branch}",
            "event_name": "workflow_run", "run_id": RUN_ID, "run_attempt": "1", "actor": "fixture-actor",
        }
        return jwt.encode({**claims, **overrides}, self.key, "RS256", headers={"kid": "fixture"})

    def start_github(self, jwk):
        test = self

        class Fixture(BaseHTTPRequestHandler):
            def do_GET(self):
                url = urlsplit(self.path)
                paths = {f"/repos/{project.name}/pulls/{pr}": (project, pr)
                         for project in test.projects.values() for pr in (1, 2)}
                status, data = 200, {}
                repositories = {f"/repositories/{project.repository_id}": project for project in test.projects.values()}
                if url.path == "/jwks":
                    data = {"keys": [jwk]}
                elif url.path in paths or url.path in repositories:
                    repository, pr = paths[url.path] if url.path in paths else (repositories[url.path], None)
                    repo = {"private": False, "id": int(repository.repository_id), "full_name": repository.name,
                            "owner": {"id": int(repository.owner_id)}, "default_branch": repository.branch,
                            **test.repository_overrides}
                    data = {"number": pr, "state": "open", "head": {"sha": test.head_sha, "ref": "topic", "repo": {"id": 7}},
                            "base": {"repo": repo}, "user": {"login": "fixture-pr-author"}} if pr else repo
                elif (match := re.fullmatch(r"/repos/([^/]+/[^/]+)/actions/runs/([0-9]+)(/artifacts)?", url.path)):
                    repository, build, listing = match.groups()
                    entry = test.artifacts.get((repository, build))
                    project = next((item for item in test.projects.values() if item.name == repository), None)
                    if not entry or not project:
                        status = 404
                    elif listing:
                        items = [entry["metadata"]]
                        if test.duplicates:
                            items.append({**entry["metadata"], "id": 999999})
                        data = {"total_count": len(items), "artifacts": items}
                    else:
                        data = {"id": int(build), "repository": {"id": int(project.repository_id)},
                                "event": "pull_request", "status": "completed", "conclusion": "success",
                                "path": ".github/workflows/build-preview.yml", "head_sha": test.head_sha,
                                "head_branch": "topic", "head_repository": {"id": 7},
                                "pull_requests": [{"number": int(entry["pr"])}]}
                elif (match := re.fullmatch(r"/repos/([^/]+/[^/]+)/actions/artifacts/([0-9]+)/zip", url.path)):
                    repo, artifact = match.groups()
                    archive = next((row["bytes"] for (name, _), row in test.artifacts.items()
                                    if repo == name and str(row["metadata"]["id"]) == artifact), None)
                    if archive is not None:
                        self.send_response(200)
                        self.send_header("Content-Length", str(len(archive)))
                        self.end_headers()
                        self.wfile.write(archive)
                        return
                    status = 404
                elif url.path.startswith("/oidc/") and self.headers.get("Authorization") == "Bearer fixture-runner":
                    query = parse_qs(url.query)
                    audience, = query.get("audience", [""])
                    if query.get("runner") != ["fixture"] or not audience.startswith(test.origin + "/preview/v2/"):
                        status = 400
                    else:
                        data = {"value": test.token(url.path.split("/")[-1], aud=audience)}
                else:
                    status = 404
                body = json.dumps(data).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *_):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        self.stack.callback(server.server_close)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.stack.callback(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}"

    def preview_host(self, slug, prefix="pr-1"):
        return f"{prefix}--{self.projects[slug].name.replace('/', '-')}.preview.site.test"

    def action(self, slug, source=None, alias=None):
        if source is None:
            source = self.temp / slug
            source.mkdir()
            (source / "index.html").write_text(f"<h1>{slug} PR #1</h1>")
            (source / "asset.js").write_text(f"console.log('{slug}')")
        repo = self.projects[slug]
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as archive:
            for file in source.rglob("*"):
                if file.is_file():
                    archive.write(file, file.relative_to(source))
        body = buffer.getvalue()
        build = str(100 + len(self.artifacts))
        self.register_artifact(repo.name, build, str(int(build) + 1000), "1", hashlib.sha256(body).hexdigest(), body)
        event = self.temp / f"{slug}.json"
        event.write_text(json.dumps({"workflow_run": {
            "id": int(build), "event": "pull_request", "conclusion": "success", "head_sha": SHA, "head_branch": "topic",
            "head_repository": {"id": 7}, "pull_requests": [{"number": 1}],
        }}))
        output = self.temp / f"{slug}.out"
        client = (
            "import os, runpy, ssl, sys; "
            "ssl._create_default_https_context = lambda: ssl.create_default_context(cafile=os.environ['SSL_CERT_FILE']); "
            "sys.argv = sys.argv[1:]; runpy.run_module('preview.upload', run_name='__main__', alter_sys=True)"
        )
        env = {**os.environ, **self.client_env, "GITHUB_REPOSITORY_ID": str(repo.repository_id),
               "GITHUB_REPOSITORY": repo.name, "GITHUB_EVENT_PATH": str(event), "GITHUB_OUTPUT": str(output),
               "GITHUB_RUN_ID": RUN_ID, "GITHUB_RUN_ATTEMPT": "1", "PREVIEW_ALIAS": alias or "",
               "ACTIONS_ID_TOKEN_REQUEST_URL": f"{self.fixture_url}/oidc/{slug}?runner=fixture"}
        if entry := os.getenv("PREVIEW_ACTION_ENTRY"):
            cmd = ["node", entry]
            env.update({"NODE_EXTRA_CA_CERTS": self.client_env["SSL_CERT_FILE"], "INPUT_DIRECTORY": str(source),
                        "INPUT_UPLOAD-URL": self.origin, "INPUT_GITHUB-TOKEN": env["GH_TOKEN"], "INPUT_ALIAS": alias or ""})
        else:
            cmd = [sys.executable, "-B", "-c", client, "preview.upload"]
        proc = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr + (self.temp / "caddy.log").read_text())
        url = f"https://{self.preview_host(slug, alias or 'pr-1')}:{self.port}"
        self.assertIn(f"url={url}", output.read_text().splitlines())
        record = get_preview(self.published / repo.repository_id / "1")
        self.assertEqual(record["repository"], repo.name)
        self.assertEqual(record["actor"], "fixture-actor")
        self.assertEqual(record["author"], "fixture-pr-author")
        self.assertEqual(record["runId"], RUN_ID)

    def request(self, method, path, token=None, extra=None, hostname=None, body=b"{}", response_headers=None):
        conn = http.client.HTTPSConnection(hostname or self.host, self.port, context=self.ssl_context, timeout=10)
        conn._create_connection = lambda _, *args: socket.create_connection(("127.0.0.1", self.port), *args)
        headers = {"Authorization": f"Bearer {token}"} if token else {}
        try:
            conn.request(method, path, body if method != "GET" else None, {**headers, **(extra or {})})
            response = conn.getresponse()
            if response_headers is not None:
                response_headers.update((name.lower(), value) for name, value in response.getheaders())
            return response.status, response.read().decode()
        finally:
            conn.close()

    def register_artifact(self, name, build, artifact, pr, digest, body=b""):
        self.artifacts[(name, build)] = {
            "pr": pr, "bytes": body, "metadata": {"id": int(artifact), "name": "preview-site", "expired": False,
                                                  "size_in_bytes": max(1, len(body)), "digest": "sha256:" + digest},
        }

    def provenance(self, publication):
        return publication if publication.build else replace(publication, build="500" + publication.pr, artifact="600" + publication.pr)

    def grant(self, slug, method, publication, target_id=None, **claims):
        target_id = target_id or self.projects[slug].repository_id
        publication = self.provenance(publication)
        name = self.projects[slug].name
        if (name, publication.build) not in self.artifacts:
            self.register_artifact(name, publication.build, publication.artifact, publication.pr, publication.digest)
        audience = publication.audience(self.origin, method, str(target_id))
        return self.token(slug, **{"aud": audience, **claims})

    def put(self, repository_id, publication, token, body=b"", **headers):
        publication = self.provenance(publication)
        path = f"/incoming/{repository_id}/{publication.pr}/{publication.sha}/{publication.upload}.zip"
        return self.request("PUT", path, token, {DIGEST_HEADER: publication.digest, BUILD_HEADER: publication.build,
                                ARTIFACT_HEADER: publication.artifact, **headers}, body=body)[0]

    def post(self, repository_id, publication, token):
        return self.request("POST", f"/publish/{repository_id}", token,
                            body=json.dumps(asdict(self.provenance(publication))).encode())[0]

    def test_caddy_bounds_simultaneous_writes_without_blocking_health(self):
        ready = threading.Semaphore(0)
        release = threading.Event()

        class Upstream(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()

            def write(self):
                self.rfile.read(int(self.headers["Content-Length"]))
                ready.release()
                if not release.wait(10):
                    self.send_error(500)
                    return
                self.send_response(200)
                self.end_headers()

            do_POST = do_PUT = write

        env = self.caddy_env.copy()
        for service in ("PREVIEW_DUFS", "PREVIEW_PUBLISHER"):
            upstream = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
            self.stack.callback(upstream.server_close)
            threading.Thread(target=upstream.serve_forever, daemon=True).start()
            self.stack.callback(upstream.shutdown)
            env[service] = f"127.0.0.1:{upstream.server_port}"
        self.stop(self.caddy)
        self.start_caddy(env)

        for method, path in (("PUT", f"/incoming/101/1/{SHA}/78-1.zip"), ("POST", "/publish/101")):
            with self.subTest(method=method), ThreadPoolExecutor(max_workers=4) as executor:
                release.clear()
                active = [executor.submit(self.request, method, path) for _ in range(4)]
                try:
                    for _ in active:
                        self.assertTrue(ready.acquire(timeout=5))
                    headers = {}
                    self.assertEqual(self.request(method, path, response_headers=headers)[0], 503)
                    self.assertEqual(headers["retry-after"], "5")
                    with urllib.request.urlopen(f"http://127.0.0.1:{self.health_port}/healthz", timeout=2) as health:
                        self.assertEqual(health.status, 200)
                finally:
                    release.set()
                self.assertEqual([request.result()[0] for request in active], [200] * 4)
                self.assertEqual(self.request(method, path)[0], 200)
                self.assertTrue(ready.acquire(timeout=1))

    def test_empty_repository_allowlist_starts_without_allowing_any_oidc_publication(self):
        (self.temp / "repositories.json").write_text("[]")
        self.stop(self.publisher)
        self.publisher = self.start_publisher()
        publication, body = self.publication()
        grant = self.grant("cherry", "PUT", publication)
        self.assertEqual(self.put("101", publication, grant, body), 403)
        from preview.manual import deploy
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("index.html", "Manual-only server")
        site = deploy(self.incoming, self.published, "manual.standalone", "admin@example.test",
                      io.BytesIO(archive.getvalue()), "", create=True, domain="site.test")
        self.assertEqual(site["source"], "admin-manual")
        self.assertEqual(self.request("HEAD", "/", hostname="standalone.manual.site.test", body=b"")[0], 200)

    def test_manual_site_uses_real_https_page_limits_and_cannot_bypass_public_oidc(self):
        from preview.manual import deploy, manage
        body = io.BytesIO()
        with zipfile.ZipFile(body, "w") as archive:
            archive.writestr("index.html", "<h1>Administrator site</h1>")
            archive.writestr("asset.js", "console.log('manual')")
        site = deploy(self.incoming, self.published, "manual.demo", "admin@example.test", io.BytesIO(body.getvalue()),
                      "", create=True, domain="site.test")
        host = "demo.manual.site.test"
        self.rate_policy.write_text(json.dumps({"previewPerIpDay": 1}))
        self.assertEqual(self.request("GET", "/", hostname=host)[0], 200)
        headers = {}
        self.assertEqual(self.request("GET", "/", hostname=host, response_headers=headers)[0], 429)
        self.assertGreater(int(headers["retry-after"]), 0)
        self.assertEqual(self.request("GET", "/asset.js", hostname=host)[0], 200)
        self.assertEqual(self.request("HEAD", "/", hostname=host, body=b"")[0], 200)
        self.assertEqual(self.request("POST", "/api/manual-sites/deploy", body=body.getvalue())[0], 404)
        self.assertEqual(self.request("POST", "/publish/manual", body=b"{}")[0], 404)
        self.assertEqual(self.request("PUT", "/incoming/manual/demo/file.zip", body=body.getvalue())[0], 404)
        self.action("cherry")
        self.assertEqual(self.request("GET", "/", hostname=self.preview_host("cherry"))[0], 200)
        manage(self.incoming, self.published, "manual.demo", "unpublish", site["release"], "admin@example.test")
        self.assertEqual(self.request("HEAD", "/", hostname=host, body=b"")[0], 404)
        manage(self.incoming, self.published, "manual.demo", "reopen", site["release"], "admin@example.test")
        self.assertEqual(self.request("HEAD", "/", hostname=host, body=b"")[0], 200)
        manage(self.incoming, self.published, "manual.demo", "delete", site["release"], "admin@example.test")
        self.assertEqual(self.request("HEAD", "/", hostname=host, body=b"")[0], 404)

    def test_preview_quota_rejects_html_without_limiting_ci_or_assets(self):
        self.rate_policy.write_text(json.dumps({"previewPerIpDay": 1, "uploadsPerOwnerDay": 2}))
        self.action("cherry")
        host = self.preview_host("cherry")
        get = lambda path, **opts: self.request("GET", path, hostname=host, **opts)
        self.assertEqual(get("/missing.html")[0], 404)
        self.assertEqual(get("/?first=1")[0], 200)
        headers = {}
        self.assertEqual(get("/index.html", extra={"CF-Connecting-IP": "203.0.113.10",
                         "X-Forwarded-For": "203.0.113.11", "X-Preview-Client": "203.0.113.12",
                         "X-Forwarded-Uri": "/asset.js", "X-Preview-Directory": "/forged"},
                         response_headers=headers)[0], 429)
        self.assertGreater(int(headers["retry-after"]), 0)
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(get("/asset.js")[0], 200)
        self.assertEqual(self.request("HEAD", "/", hostname=host, body=b"")[0], 200)

        # The second repository uses the same owner, OIDC upload source and CI attempt.
        self.action("design")
        self.assertEqual(self.request("GET", "/", hostname=self.preview_host("design"))[0], 200)
        publication, body = self.publication()
        publication = replace(publication, pr="2", upload=f"{RUN_ID}-2")
        grant = self.grant("cherry", "PUT", publication, run_attempt="2")
        self.assertEqual(self.put("101", publication, grant, body), 429)
        self.assertFalse((self.incoming / "101" / ".authorizations" / publication.upload / "put").exists())

        # Save a new policy without restarting either runtime process.
        self.rate_policy.write_text(json.dumps({"previewPerIpDay": 2, "uploadsPerOwnerDay": 3}))
        self.assertEqual(get("/")[0], 200)
        self.assertEqual(get("/")[0], 429)
        self.assertIn(self.put("101", publication, grant, body), (200, 201))

    def test_worker_origin_checks_secret_and_preserves_preview_ip_bucket(self):
        from preview.manual import deploy
        data = io.BytesIO()
        with zipfile.ZipFile(data, 'w') as archive:
            archive.writestr('index.html', 'worker origin')
        deploy(self.incoming, self.published, 'manual.demo', 'admin@example.test', io.BytesIO(data.getvalue()),
               '', create=True, domain='site.test')
        self.rate_policy.write_text(json.dumps({"previewPerIpDay": 1}))
        self.stop(self.caddy)
        secret = "a" * 64
        self.start_caddy({**self.caddy_env, "PRBEACON_WORKER_SECRET": secret,
                          "PREVIEW_CADDY_TRUSTED_PROXIES": "trusted_proxies static 127.0.0.1/32"})
        origin = "prbeacon-origin.site.test"
        headers = {"X-Prbeacon-Host": "demo.manual.site.test", "CF-Connecting-IP": "192.0.2.1"}
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers)[0], 404)
        headers["X-Prbeacon-Key"] = secret
        result = {}
        self.assertEqual(self.request("HEAD", "/.well-known/prbeacon-edge", hostname=origin,
                                      extra=headers, response_headers=result, body=b"")[0], 204)
        self.assertEqual(result["x-prbeacon-host"], "demo.manual.site.test")
        self.assertEqual(result["x-prbeacon-client-ip"], "192.0.2.1")
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers), (200, "worker origin"))
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers)[0], 429)
        headers["CF-Connecting-IP"] = "192.0.2.2"
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers)[0], 200)
        self.assertEqual(self.request("POST", "/publish/101", hostname=origin, extra=headers)[0], 404)
        from unittest.mock import patch
        with patch("preview.manual.ensure_manual_domain", return_value=True):
            deploy(self.incoming, self.published, "tdesign-playground", "admin@example.test",
                   io.BytesIO(data.getvalue()), "", create=True, domain="site.test", ticket="test")
        headers["X-Prbeacon-Host"] = "tdesign-playground.site.test"
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers), (200, "worker origin"))
        self.assertEqual(self.request("GET", "/", hostname=origin, extra=headers)[0], 429)

    def test_trusted_proxy_separates_viewers_for_the_preview_quota(self):
        self.rate_policy.write_text(json.dumps({"previewPerIpDay": 3}))
        self.action("cherry")
        self.stop(self.caddy)
        self.start_caddy({**self.caddy_env, "PREVIEW_CADDY_TRUSTED_PROXIES": "trusted_proxies static 127.0.0.1/32"})
        host = self.preview_host("cherry")
        get = lambda ip: self.request("GET", "/", hostname=host, extra={"CF-Connecting-IP": ip})[0]
        for _ in range(3):
            self.assertEqual(get("203.0.113.9"), 200)
        self.assertEqual(get("203.0.113.9"), 429)
        self.assertEqual(get("203.0.113.10"), 200)
        # Other forwarding headers cannot override Cloudflare's verified address.
        self.assertEqual(self.request("GET", "/", hostname=host, extra={
            "CF-Connecting-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.88",
            "X-Real-IP": "203.0.113.89", "X-Preview-Client": "203.0.113.90"})[0], 429)
        self.assertEqual(self.request("GET", "/asset.js", hostname=host,
                                     extra={"CF-Connecting-IP": "203.0.113.9"})[0], 200)
        self.action("design")

    def test_full_repository_rejects_upload_without_affecting_peer(self):
        cherry_id = self.projects["cherry"].repository_id
        full = self.published / cherry_id / "sparse-quota-fixture"
        full.parent.mkdir()
        with full.open("wb") as stream:
            stream.truncate(5 * 1024**3)
        publication = Publication("1", SHA, f"{RUN_ID}-1", "a" * 64)
        token = self.grant("cherry", "PUT", publication, cherry_id)
        self.assertEqual(self.put(cherry_id, publication, token), 507)
        self.assertFalse((self.incoming / cherry_id / "1").exists())
        self.action("design")

    def test_close_and_reopen_at_original_https_url(self):
        demo = Path(os.environ["PREVIEW_TEST_ARTIFACT"]) if os.environ.get("PREVIEW_TEST_ARTIFACT") else None
        self.action("cherry", demo)
        hostname = self.preview_host("cherry")
        original = self.request("GET", "/", hostname=hostname)
        self.assertEqual(original[0], 200)
        if demo:
            self.assertEqual(original[1], (demo / "index.html").read_text())
        pr = self.published / "101" / "1"
        release = os.readlink(pr / "current")

        def manage(operation):
            result = subprocess.run([*self.publisher_command, "--manage-json", "--manage", operation, "101", "1", release],
                                    env={**os.environ, **self.publisher_env}, cwd=ROOT, capture_output=True,
                                    text=True, check=True, timeout=15)
            return json.loads(result.stdout)

        self.assertEqual(manage("unpublish"), {"ok": True})
        self.assertEqual(self.request("GET", "/", hostname=hostname)[0], 404)
        self.assertTrue((pr / release / "index.html").is_file())
        self.assertEqual(manage("reopen"), {"ok": True})
        self.assertEqual(self.request("GET", "/", hostname=hostname), original)
        self.assertEqual(manage("unpublish"), {"ok": True})
        self.head_sha = "b" * 40
        self.assertIn("SHA", manage("reopen")["error"])
        self.assertEqual(self.request("GET", "/", hostname=hostname)[0], 404)

    def test_page_log_omits_request_headers_and_query(self):
        self.action("cherry")
        hostname = self.preview_host("cherry")
        status, _ = self.request("GET", "/?private=fixture-query", hostname=hostname,
                                 extra={"Accept": "text/html", "Cookie": "fixture-cookie"}, body=b"")
        self.assertEqual(status, 200)
        status, _ = self.request("GET", "/asset.js", hostname=hostname,
                                 extra={"Accept": "*/*"}, body=b"")
        self.assertEqual(status, 200)
        log = self.temp / "preview-visits.json"
        for _ in range(30):
            if log.exists() and log.stat().st_size:
                break
            time.sleep(0.05)
        text = log.read_text()
        records = [json.loads(line) for line in text.splitlines()]
        self.assertEqual(len(records), 1, records)
        recorded, = records
        self.assertEqual(recorded["visit_host"].split(":")[0], hostname)
        self.assertEqual(recorded["visit_page"], "/")
        self.assertTrue(recorded["visit_type"].startswith("text/html"))
        self.assertNotIn("fixture-query", text)
        self.assertNotIn("fixture-cookie", text)
        self.assertNotIn('"request"', text)
        self.assertNotIn('"resp_headers"', text)

    def test_project_isolation(self):
        checks = ((self.health_port, "/healthz"), (self.publisher_port, "/healthz"), (self.dufs_port, "/"))
        for port, path in checks:
            with self.subTest(health=port), urllib.request.urlopen(f"http://127.0.0.1:{port}{path}") as ready:
                self.assertEqual(ready.status, 200)
        self.assertEqual(self.request("GET", "/healthz")[0], 404)
        cherry, design = self.projects
        self.projects["unlisted"] = Repository("example-org/other-repository", "103", "77", "main")
        for slug in (cherry, design):
            self.action(slug)

        publication = Publication("1", SHA, f"{RUN_ID}-1", "a" * 64)
        for own, other in ((cherry, design), (design, cherry)):
            with self.subTest(repository=own, target=other):
                own_id, other_id = self.projects[own].repository_id, self.projects[other].repository_id
                put_token = self.grant(own, "PUT", publication, other_id)
                fake_headers = {"X-Forwarded-Method": "PUT",
                                "X-Forwarded-Uri": f"/incoming/{own_id}/1/{SHA}/{RUN_ID}-1.zip"}
                self.assertEqual(self.put(other_id, publication, put_token, **fake_headers), 403)
                self.assertEqual(self.post(other_id, publication, self.grant(own, "POST", publication, other_id)), 403)
                self.assertFalse((self.incoming / str(other_id) / "1" / SHA / f"{RUN_ID}-1.zip").exists())

                host = self.preview_host(own)
                self.assertEqual(self.request("GET", "/", hostname=host), (200, f"<h1>{own} PR #1</h1>"))
                self.assertEqual(self.request("GET", "/asset.js", hostname=host), (200, f"console.log('{own}')"))
                self.assertEqual(self.request("GET", "/oauth2/start", hostname=host)[0], 404)
                self.assertEqual(self.request("GET", "/", hostname=host, extra={"Service-Worker": "script"})[0], 403)

        cherry_id, design_id = self.projects[cherry].repository_id, self.projects[design].repository_id
        self.assertEqual(self.put("103", publication, self.grant("unlisted", "PUT", publication)), 403)
        self.assertEqual(self.post("103", publication, self.grant("unlisted", "POST", publication)), 403)
        self.assertFalse((self.incoming / "103").exists())
        signed = self.grant(cherry, "PUT", publication)
        self.assertEqual(self.put(cherry_id, publication, None), 401)
        self.assertEqual(self.request("GET", "/authorize")[0], 404)
        for override in ({"aud": "other"}, {"iss": "other"}, {"exp": 1}):
            self.assertEqual(self.put(cherry_id, publication, self.grant(cherry, "PUT", publication, **override)), 401)
        parts = signed.split(".")
        parts[2] = ("a" if parts[2].startswith("b") else "b") + parts[2][1:]
        self.assertEqual(self.put(cherry_id, publication, ".".join(parts)), 401)
        for override in ({"repository_id": "999"}, {"workflow_ref": "other"}, {"ref": "refs/heads/topic"},
                         {"event_name": "pull_request"}, {"run_attempt": "9"},
                         {"repository_visibility": "private"}, {"repository_owner_id": "999"}):
            self.assertEqual(self.put(cherry_id, publication, self.grant(cherry, "PUT", publication, **override)), 403)
        self.assertEqual(self.put(design_id, publication, self.grant(
            cherry, "PUT", publication, design_id, repository_id=str(design_id),
        )), 403)
        for host in ("pr-1.preview.site.test", "pr-1-r999.preview.site.test", "pr-1-r101.extra.preview.site.test", "pr-1-r101.other.test"):
            status, _ = self.request("GET", "/", extra={"Host": host})
            self.assertEqual(status, 404)

    def publication(self):
        bundle = io.BytesIO()
        with zipfile.ZipFile(bundle, "w") as archive:
            archive.writestr(zipfile.ZipInfo("index.html", (2020, 1, 1, 0, 0, 0)),
                             "<h1>Authorized artifact</h1>")
        body = bundle.getvalue()
        return Publication("1", SHA, f"{RUN_ID}-1", hashlib.sha256(body).hexdigest()), body

    def test_grant_cannot_change_scope_or_be_replayed(self):
        slug = next(iter(self.projects))
        repository_id = self.projects[slug].repository_id
        publication, body = self.publication()
        upload_token = self.grant(slug, "PUT", publication)
        publish_token = self.grant(slug, "POST", publication)
        for changed in (replace(publication, pr="2"), replace(publication, sha="b" * 40),
                        replace(publication, digest="b" * 64), replace(publication, upload=f"{RUN_ID}-2")):
            with self.subTest(changed=changed):
                self.assertEqual(self.put(repository_id, changed, upload_token, body), 401)
                self.assertEqual(self.post(repository_id, changed, publish_token), 401)
        self.assertEqual(self.post(repository_id, publication, upload_token), 401)
        self.assertEqual(self.put(repository_id, publication, publish_token, body), 401)
        self.assertEqual(self.post(repository_id, publication, publish_token), 409)
        with ThreadPoolExecutor(max_workers=2) as workers:
            uploads = [workers.submit(self.put, repository_id, publication, upload_token, body) for _ in range(2)]
            first, second = sorted(future.result() for future in uploads)
        self.assertIn(first, (200, 201))
        self.assertEqual(second, 409)
        self.assertEqual(self.post(repository_id, publication, publish_token), 200)
        self.stop(self.publisher)
        self.start_publisher()
        self.assertEqual(self.post(repository_id, publication, publish_token), 409)
        self.assertEqual(self.put(repository_id, publication, upload_token, body), 409)
        self.assertEqual((self.published / repository_id / "1/current/index.html").read_text(), "<h1>Authorized artifact</h1>")

    def test_custom_hostname_is_bound_to_the_first_pr_and_authorized_publication(self):
        alias = "abcdefghijklmnop"
        self.action("cherry", alias=alias)
        self.action("design", alias=alias)
        self.assertEqual(self.request("GET", "/", hostname="pr-1-r101.preview.site.test")[0], 404)
        self.assertEqual(self.request("GET", "/", hostname=self.preview_host("cherry", alias))[0], 200)

        def publish_again(pr, attempt, value, authorize_alias=None):
            publication, body = self.publication()
            publication = replace(publication, pr=pr, upload=f"{RUN_ID}-{attempt}", alias=value)
            signed = replace(publication, alias=authorize_alias) if authorize_alias else publication
            claims = {"run_attempt": str(attempt)}
            self.assertIn(self.put("101", publication, self.grant("cherry", "PUT", publication, **claims), body),
                          (200, 201))
            return self.request("POST", "/publish/101", self.grant("cherry", "POST", signed, **claims),
                                body=json.dumps(asdict(self.provenance(publication))).encode())

        for pr, attempt, name in (("2", 2, alias), ("1", 3, "changed")):
            status, _ = publish_again(pr, attempt, name)
            self.assertEqual(status, 409)
        status, _ = publish_again("2", 4, "dark-mode", authorize_alias="another")
        self.assertEqual(status, 401)
        status, result = publish_again("1", 5, None)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(result)["url"], f"https://{self.preview_host('cherry', alias)}:{self.port}")
        self.assertEqual(self.request("GET", "/", hostname=self.preview_host("cherry", alias)),
                         (200, "<h1>Authorized artifact</h1>"))

    def test_deferred_deployment_resumes_after_publisher_restart(self):
        from preview import jobs
        probe = threading.Event()

        class Provisioner(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.send_response(202)
                self.end_headers()
                self.wfile.write(b"example-org-cherry-markdown.site.test")

            def do_HEAD(self):
                if self.path == "/ready" and self.headers.get("X-Prbeacon-Owner") == "101/1":
                    probe.set()
                self.send_response(204)
                self.end_headers()

        server = self.stack.enter_context(UnixStreamServer(str(self.provision_socket), Provisioner))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.stack.callback(server.shutdown)
        self.provision_socket.with_name("enabled").write_text("site.test")
        publication, body = self.publication()
        self.assertIn(self.put("101", publication, self.grant("cherry", "PUT", publication), body), (200, 201))
        status, result = self.request("POST", "/publish/101", self.grant("cherry", "POST", publication),
                                      body=json.dumps(asdict(self.provenance(publication))).encode())
        self.assertEqual(status, 202, result)
        job = json.loads(result)["job"]
        def poll(key):
            return self.request("GET", "/deployment-status", extra={"X-Prbeacon-Job": key})
        self.assertEqual(poll("0" * 32)[0], 404)
        self.assertEqual(json.loads(poll(job)[1])["phase"], "waiting")
        self.assertFalse((self.published / "101/1/current").exists())
        self.stop(self.publisher)
        with jobs.database(self.published) as db:
            db.execute("UPDATE deployment_jobs SET due=0")
        self.publisher = self.start_publisher()
        self.assertTrue(probe.wait(6))
        for _ in range(40):
            state = json.loads(poll(job)[1])
            if state["phase"] == "ready":
                break
            time.sleep(0.1)
        self.assertEqual(state, {"message": "Deployment status", "phase": "ready", "url": "https://pr-1.example-org-cherry-markdown.site.test"})
        self.assertEqual(self.request("GET", "/", hostname=urlsplit(state["url"]).hostname)[0], 200)

    def test_repository_domain_keeps_the_original_link_and_isolates_repositories(self):
        self.action("cherry", alias="docs")
        calls = []

        class Provisioner(BaseHTTPRequestHandler):
            def setup(self):
                self.connection = self.request
                self.rfile = self.connection.makefile("rb")
                self.wfile = self.connection.makefile("wb")

            def do_POST(self):
                calls.append(self.path)
                _, _, owner, repo = self.path.split("/")
                self.send_response(200)
                self.end_headers()
                self.wfile.write(f"{owner}-{repo}.site.test".encode())

            def log_message(self, *_args):
                pass

        server = self.stack.enter_context(UnixStreamServer(str(self.provision_socket), Provisioner))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.stack.callback(server.shutdown)
        self.provision_socket.with_name("enabled").write_text("site.test")

        def publish_to(slug, attempt):
            repository = self.projects[slug]
            publication, body = self.publication()
            publication = replace(publication, upload=f"{RUN_ID}-{attempt}")
            claims = {"run_attempt": str(attempt)}
            self.assertIn(self.put(repository.repository_id, publication, self.grant(slug, "PUT", publication, **claims), body),
                          (200, 201))
            status, result = self.request("POST", f"/publish/{repository.repository_id}",
                                          self.grant(slug, "POST", publication, **claims),
                                          body=json.dumps(asdict(self.provenance(publication))).encode())
            self.assertEqual(status, 200, result)
            return urlsplit(json.loads(result)["url"]).hostname

        host = publish_to("cherry", 2)
        self.assertEqual(host, "docs.example-org-cherry-markdown.site.test")
        self.assertEqual(publish_to("cherry", 3), host)
        peer = publish_to("design", 2)
        self.assertEqual(peer, "pr-1.example-org-tdesign.site.test")
        for address in (host, peer, self.preview_host("cherry", "docs")):
            self.assertEqual(self.request("GET", "/", hostname=address)[0], 200)
        self.assertEqual(self.request("GET", "/", hostname="docs.example-org-tdesign.site.test")[0], 404)
        self.assertEqual(calls, ["/101/example-org/cherry-markdown"] * 2 + ["/102/example-org/tdesign"])

    def test_legacy_publication_keeps_its_numeric_hostname_after_rerun(self):
        publication, body = self.publication()
        root = self.published / "101" / "1"
        old = root / f"{SHA}-77-1-{'f' * 64}"
        old.mkdir(parents=True)
        (old / "index.html").write_text("historical")
        (root / "current").symlink_to(old.name)
        hostname = "pr-1-r101.preview.site.test"
        self.assertEqual(self.request("GET", "/", hostname=hostname), (200, "historical"))
        self.assertIn(self.put("101", publication, self.grant("cherry", "PUT", publication), body), (200, 201))
        status, result = self.request("POST", "/publish/101", self.grant("cherry", "POST", publication),
                                      body=json.dumps(asdict(self.provenance(publication))).encode())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(result)["url"], f"https://{hostname}:{self.port}")
        self.assertEqual(self.request("GET", "/", hostname=hostname), (200, "<h1>Authorized artifact</h1>"))
        self.assertEqual(self.request("GET", "/", hostname=self.preview_host("cherry"))[0], 404)

    def test_only_unique_github_artifact_is_authorized(self):
        publication, body = self.publication()
        publication = self.provenance(publication)
        repo = self.projects["cherry"]
        token = self.grant("cherry", "PUT", publication)
        self.duplicates = True
        self.assertEqual(self.put(repo.repository_id, publication, token, body), 403)
        self.duplicates = False
        wrong_id = replace(publication, artifact="999")
        self.assertEqual(self.put(repo.repository_id, wrong_id, self.grant("cherry", "PUT", wrong_id), body), 403)
        wrong_digest = replace(publication, digest="f" * 64)
        self.assertEqual(self.put(repo.repository_id, wrong_digest, self.grant("cherry", "PUT", wrong_digest), body), 403)
        self.assertIn(self.put(repo.repository_id, publication, token, body), (200, 201))
        self.assertEqual(self.post(repo.repository_id, publication, self.grant("cherry", "POST", publication)), 200)
        rerun = replace(publication, upload=f"{RUN_ID}-2")
        self.assertIn(self.put(repo.repository_id, rerun, self.grant("cherry", "PUT", rerun, run_attempt="2"), body), (200, 201))
        self.assertEqual(self.post(repo.repository_id, rerun, self.grant("cherry", "POST", rerun, run_attempt="2")), 200)
        path = self.published / repo.repository_id / publication.pr
        self.assertEqual(len([entry for entry in path.iterdir() if entry.is_dir() and not entry.is_symlink()
                             and not entry.name.startswith(".")]), 1)

    def test_artifact_bytes_must_match_bound_checksum(self):
        slug = next(iter(self.projects))
        repository_id = self.projects[slug].repository_id
        publication, body = self.publication()
        self.assertIn(self.put(repository_id, publication, self.grant(slug, "PUT", publication), body + b"changed"),
                      (200, 201))
        self.assertEqual(self.post(repository_id, publication, self.grant(slug, "POST", publication)), 422)
        self.assertFalse((self.published / repository_id / "1/current").exists())


    def test_recheck_public_visibility_owner_and_default_branch(self):
        slug = "cherry"
        repository = self.projects[slug]
        publication, body = self.publication()
        put = self.grant(slug, "PUT", publication)
        for metadata in ({"private": True}, {"owner": {"id": 999}}, {"id": 102},
                         {"full_name": "example-org/renamed"}, {"default_branch": "main"}):
            with self.subTest(metadata=metadata):
                self.repository_overrides = metadata
                self.assertEqual(self.put(repository.repository_id, publication, put, body), 403)

        self.repository_overrides = {}
        self.assertIn(self.put(repository.repository_id, publication, put, body), (200, 201))
        self.repository_overrides = {"private": True}
        self.assertEqual(self.post(repository.repository_id, publication, self.grant(slug, "POST", publication)), 403)
        self.assertEqual(self.request("GET", "/", hostname="pr-1-r101.preview.site.test")[0], 404)
