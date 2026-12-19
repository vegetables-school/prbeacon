"""Opt-in Linux acceptance against the production Compose services.

Run: PRBEACON_COMPOSE_TEST=1 python3 -m unittest tests.test_compose_manual -v
The GitHub identity/artifact source is a signed local fixture, not GitHub Actions.
"""
import io
import json
import os
import subprocess
import time
import unittest
import zipfile
from unittest.mock import patch

from tests import test_oidc_smoke as smoke


class ComposeManual(smoke.PreviewIsolation):
    __unittest_skip__ = not bool(os.getenv("PRBEACON_COMPOSE_TEST"))
    __unittest_skip_why__ = "Set PRBEACON_COMPOSE_TEST=1 on a disposable Linux Docker host"

    def start_github(self, jwk):
        # Only this disposable fixture listens on the VM network. Production
        # services keep their normal Compose network isolation.
        server = smoke.ThreadingHTTPServer
        with patch.object(smoke, "ThreadingHTTPServer", lambda address, handler:
                          server(("0.0.0.0", address[1]), handler)):
            origin = super().start_github(jwk)
        gateway = subprocess.check_output(["docker", "network", "inspect", "bridge", "--format",
                                           "{{(index .IPAM.Config 0).Gateway}}"], text=True).strip()
        return origin.replace("127.0.0.1", gateway)

    def start(self, name, command, port, env=None):
        raise AssertionError("Native service fallback is forbidden in Compose acceptance")

    def start_publisher(self):
        return None

    def setUp(self):
        # Defer native Dufs start; start_caddy launches all three real containers.
        with patch.dict(os.environ, {"DUFS_BIN": "unused", "CADDY_BIN": "unused"}), \
                patch.object(self, "start", return_value=None):
            super().setUp()

    def compose(self, *args, body=None):
        return subprocess.run(self.compose_command + list(args), input=body, capture_output=True,
                              check=True, timeout=180).stdout

    def start_caddy(self, env):
        state = self.temp / "state"
        state.mkdir()
        (state / "public").symlink_to(self.published)
        (state / "public-incoming").symlink_to(self.incoming)
        for directory in ("visits", "repository-tls", "domain-provisioning", "rate-policy"):
            (state / directory).mkdir()
        (self.temp / "tls").mkdir()
        for source, target in (("cert.pem", "fullchain.pem"), ("key.pem", "privkey.pem")):
            (self.temp / "tls" / target).write_bytes((self.temp / source).read_bytes())
        (state / "repository-tls" / "repository.pem").write_bytes(
            (self.temp / "certificates" / "repository.pem").read_bytes())
        self.rate_policy = state / "rate-policy" / "limits.json"
        override = self.temp / "compose.test.json"
        override.write_text(json.dumps({"services": {"publisher": {"environment": {
            "PREVIEW_GITHUB_API": self.fixture_url,
            "PREVIEW_OIDC_JWKS_URL": self.fixture_url + "/jwks",
            "PREVIEW_UPLOAD_DOMAIN": self.domain,
            "PREVIEW_BASE_DOMAIN": f"preview.site.test:{self.port}",
        }}}}))
        config = self.temp / ".env"
        config.write_text(f"PREVIEW_UPLOAD_DOMAIN=localhost\nPREVIEW_BASE_DOMAIN=preview.site.test\n"
                          f"PREVIEW_REPOSITORY_ROOT=site.test\nPREVIEW_REPOSITORY_ROOT_PATTERN=site[.]test\n"
                          f"PREVIEW_UID={os.getuid()}\nPREVIEW_GID={os.getgid()}\n"
                          f"PREVIEW_CODE_DIR={smoke.ROOT}\nPREVIEW_CONFIG_DIR={self.temp}\n"
                          f"PREVIEW_HTTPS_PUBLISH=127.0.0.1:{self.port}:8443\n")
        self.compose_command = ["docker", "compose", "--project-directory", str(self.temp), "-p",
                                "manual-" + self.temp.name.lower().replace("_", ""),
                                "--env-file", str(config), "-f", str(smoke.ROOT / "compose.yaml"), "-f", str(override)]
        self.stack.callback(lambda: self.compose("down", "--remove-orphans", "--rmi", "local"))
        self.compose("up", "--build", "-d")
        for _ in range(120):
            try:
                if self.request("HEAD", "/", body=b"")[0] == 404:
                    return None
            except OSError:
                pass
            time.sleep(0.25)
        self.fail(self.compose("logs", "--tail", "40").decode())

    def manual(self, operation, *args, body=b""):
        result = json.loads(self.compose("exec", "-T", "-e", "PREVIEW_BASE_DOMAIN=preview.site.test",
                                        "publisher", "python3", "-m", "preview.manual",
                                        "/srv/preview/incoming", "/srv/preview/published", operation,
                                        *args, body=body))
        return result

    def test_compose_manual_and_oidc(self):
        def archive(version, unsafe=False):
            stream = io.BytesIO()
            with zipfile.ZipFile(stream, "w") as bundle:
                bundle.writestr("../outside" if unsafe else "index.html", version)
                bundle.writestr("app.js", "console.log('static')")
                bundle.writestr("payload.sh", "touch /tmp/must-not-run")
            return stream.getvalue()

        def deploy(body, *args):
            return self.manual("deploy", "--slug", "manual.compose", "--domain", "site.test",
                               "--actor", "admin@example.test", "--length", str(len(body)), *args, body=body)

        first = deploy(archive("version one"), "--create")
        if not first["ok"]:
            diagnostic = subprocess.run(self.compose_command + ["exec", "-T", "publisher", "python3", "-c",
                "import sys; from pathlib import Path; from preview.manual import deploy; "
                "deploy(Path('/srv/preview/incoming'),Path('/srv/preview/published'),'diagnostic','Diagnostic',"
                "'admin@example.test',sys.stdin.buffer,'',create=True,domain='site.test')"],
                input=archive("diagnostic"), capture_output=True, timeout=30)
            self.fail(str(first) + diagnostic.stderr.decode())
        self.assertTrue(first["ok"], first)
        record = first["result"]
        host = "compose.manual.site.test"
        self.assertEqual(self.request("GET", "/", hostname=host), (200, "version one"))
        self.assertEqual(self.request("GET", "/app.js", hostname=host)[0], 200)
        self.assertFalse(deploy(archive("duplicate"), "--create")["ok"])
        self.assertFalse(deploy(archive("escape", True), "--expected", record["release"])["ok"])
        self.assertEqual(self.request("GET", "/", hostname=host)[1], "version one")
        updated = deploy(archive("version two"), "--expected", record["release"])
        self.assertTrue(updated["ok"], updated)
        self.assertEqual(updated["result"]["url"], record["url"])
        self.assertEqual(self.request("GET", "/", hostname=host)[1], "version two")
        self.compose("exec", "-T", "publisher", "sh", "-ec",
                     "test ! -e /tmp/must-not-run; test ! -e /srv/preview/outside; test ! -e /run/docker.sock")
        # Existing uploader: signed OIDC, GitHub artifact provenance, Dufs upload,
        # publication, two repositories, then cross-repository rejection.
        (self.temp / "caddy.log").touch()
        try:
            self.action("cherry")
            self.action("design")
        except AssertionError as error:
            diagnostic = self.compose("exec", "-T", "publisher", "python3", "-c",
                "from pathlib import Path; import shutil; from preview.storage import tree_bytes; "
                "i=Path('/srv/preview/incoming'); r=Path('/srv/preview/published'); "
                "print(shutil.disk_usage(i),tree_bytes(i),tree_bytes(r)); "
                "print([(str(p),[(x.name,x.stat().st_size) for x in p.iterdir()]) for p in i.glob('*/.authorizations/*')])")
            self.fail(str(error) + diagnostic.decode() + self.compose("logs", "--tail", "30", "publisher").decode())
        publication, body = self.publication()
        grant = self.grant("cherry", "PUT", publication, target_id="102")
        self.assertEqual(self.put("102", publication, grant, body), 403)
        for slug in ("cherry", "design"):
            self.assertEqual(self.request("GET", "/", hostname=self.preview_host(slug))[0], 200)
        self.assertEqual(self.request("POST", "/api/manual-sites/deploy", body=b"zip")[0], 404)
        self.assertEqual(self.manual("list")["result"][0]["actor"], "admin@example.test")


def load_tests(loader, tests, pattern):
    return unittest.TestSuite([ComposeManual("test_compose_manual_and_oidc")])
