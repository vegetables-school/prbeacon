import fcntl
import hashlib
import json
import os
import stat
import tempfile
import unittest
import zipfile
from contextlib import closing
from http import HTTPStatus
from pathlib import Path
from unittest.mock import patch

from preview import catalog, publish, storage, upload
from preview.oidc import Repository, load_repositories
from preview.protocol import InvalidAlias, Publication


class PublisherTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.incoming = self.root / "incoming"
        self.releases = self.root / "published" / "101"
        self.sha = "a" * 40
        self.repository = "demo/cherry-markdown"

    def package(self, attempt, filename="index.html", mode=stat.S_IFREG):
        archive = self.incoming / "42" / self.sha / f"{attempt}.zip"
        archive.parent.mkdir(parents=True, exist_ok=True)
        entry = zipfile.ZipInfo(filename)
        entry.create_system = 3
        entry.external_attr = (mode | 0o644) << 16
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr(entry, "<h1>Static preview</h1>")
        return {"pr": "42", "sha": self.sha, "upload": attempt,
                "digest": hashlib.sha256(archive.read_bytes()).hexdigest()}

    def promote(self, payload, **options):
        return publish.publish(self.incoming, self.releases, Repository(self.repository, "101", "52", "main"),
                               Publication(**payload), **options)

    @patch.object(publish, "verify_head", return_value={})
    @patch.object(publish, "DomainConnection")
    def test_workers_provisioning_uses_original_address(self, connection, _):
        path = self.root / "provision.sock"
        with patch.dict(os.environ, PREVIEW_DOMAIN_SOCKET=str(path), PREVIEW_REPOSITORY_ROOT="example.test",
                        PREVIEW_WORKER_DOMAINS="1"):
            payload = self.package("10-1")
            with self.assertRaises(publish.PublicationError):
                self.promote(payload)
            path.with_name("enabled").write_text("example.test")
            response = connection.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b"demo-cherry-markdown.example.test"
            host = self.promote(dict(payload, alias="docs"))
            self.assertEqual(host, "docs.demo-cherry-markdown.example.test")
            self.assertEqual(self.promote(self.package("11-1")), host)
            connection.return_value.request.assert_called_with(
                "POST", "/101/demo/cherry-markdown", headers={"X-Prbeacon-Pr": "42", "X-Prbeacon-Address": "docs"})
            response.status = 503
            with self.assertRaises(publish.PublicationError):
                self.promote(self.package("12-1"))

    @patch.object(publish, "verify_head", return_value={})
    def test_waiting_pr_rechecks_eligibility_and_attempt_order(self, _):
        from preview import jobs
        root = self.releases.parent
        host = "pr-42.demo.example.test"
        with patch.object(publish, "provision_host", side_effect=publish.WaitingForCertificate(host)):
            job = self.promote(self.package("20-1"))["job"]
            with self.assertRaises(publish.PublicationError):
                self.promote(self.package("19-1"))
        repos = self.root / "repos.json"
        repos.write_text("[]")
        with jobs.database(root) as db:
            due = db.execute("SELECT due FROM deployment_jobs").fetchone()[0]
        with patch.object(publish, "verify_reopen", side_effect=ValueError("已撤销")) as check:
            jobs.process(self.incoming.parent, root, lambda *_: True,
                         lambda path, record: publish.resume(path, record, repos), due)
            check.assert_called_once_with("101", "42", self.sha, {})
        self.assertEqual(jobs.status(root, job)["phase"], "failed")
        self.assertFalse((self.releases / "42/current").exists())

    def test_preview_alias_hostname_constraints(self):
        payload = self.package("10-1")
        for alias in ("a", "dark--mode", "a" * 16):
            with self.subTest(alias=alias):
                self.assertEqual(Publication(**payload, alias=alias).alias, alias)
        for alias in ("", "a" * 17, "Dark", "dark_mode", "dark.mode", "-dark", "dark-", "中文", "pr-42"):
            with self.subTest(alias=alias), self.assertRaises(InvalidAlias):
                Publication(**payload, alias=alias)

    def test_normalized_repository_names_use_distinct_hosts(self):
        publication = Publication(**self.package("10-1"), alias="dark-mode")
        self.releases.joinpath("42").mkdir(parents=True)
        first = publish.bind_hostname(self.releases / "42", Repository("demo/site.app", "101", "52", "main"), publication)
        second_root = self.releases.parent / "102" / "42"
        second_root.mkdir(parents=True)
        second = publish.bind_hostname(second_root, Repository("demo/site-app", "102", "52", "main"), publication)
        third_root = self.releases.parent / "103" / "42"
        third_root.mkdir(parents=True)
        third = publish.bind_hostname(third_root, Repository("demo/" + "a" * 100, "103", "52", "main"), publication)
        self.assertEqual(first, "dark-mode--demo-site-app")
        self.assertEqual(second, "dark-mode--demo-site-app--r102")
        self.assertTrue(third.endswith("--r103"))
        self.assertEqual(len(third), 63)

    @patch.object(publish, "verify_head")
    def test_publish_replay_and_reject_invalid_archive(self, _):
        current = self.releases / "42" / "current"
        payload = self.package("10-2")
        self.promote(payload)
        published = os.readlink(current)
        self.assertIn("Static preview", (current / "index.html").read_text())
        self.promote(payload)
        for attempt, name, kind, status in (
            ("10-1", "index.html", stat.S_IFREG, HTTPStatus.CONFLICT),
            ("10-3", "../outside.html", stat.S_IFREG, HTTPStatus.UNPROCESSABLE_ENTITY),
            ("10-4", "index.html", stat.S_IFLNK, HTTPStatus.UNPROCESSABLE_ENTITY),
        ):
            with self.subTest(name=name, attempt=attempt), self.assertRaises(publish.PublicationError) as error:
                self.promote(self.package(attempt, name, kind))
            self.assertEqual(error.exception.status, status)
        self.assertEqual(os.readlink(current), published)
        self.assertFalse((self.root / "outside.html").exists())

    @patch.object(publish, "verify_head")
    def test_stale_head_before_promotion_leaves_live_site(self, verify):
        initial = self.package("11-1")
        self.promote(initial)
        current = self.releases / "42" / "current"
        published = os.readlink(current)
        verify.side_effect = [None, publish.PublicationError(HTTPStatus.CONFLICT, "stale")]
        with self.assertRaises(publish.PublicationError):
            self.promote(self.package("12-1"))
        self.assertEqual(os.readlink(current), published)

    @patch.object(publish, "verify_head", return_value={"user": {"login": "author"}})
    def test_republication_preserves_deleted_deployment_and_original_host(self, _):
        pr = self.releases / "42"
        label = self.promote(self.package("10-1"), base_domain="preview.old.test")
        first_release = os.readlink(pr / "current")
        storage.manage_preview(self.root / "staging", self.releases.parent, "delete", "101", "42",
                               first_release, base_domain="preview.changed.test")
        deleted = catalog.get_preview(pr)
        self.assertFalse((pr / first_release).exists())
        self.assertEqual(deleted["previewHost"], f"{label}.preview.old.test")
        with self.assertRaisesRegex(ValueError, "已删除"):
            storage.manage_preview(self.root / "staging", self.releases.parent, "delete", "101", "42", first_release)
        self.assertEqual(catalog.get_preview(pr), deleted)

        self.promote(self.package("11-1"), base_domain="preview.changed.test")
        self.assertNotIn("deletedAt", catalog.get_preview(pr))
        self.assertTrue((pr / "current" / "index.html").is_file())
        with closing(catalog.connect(self.releases.parent)) as database:
            history = database.execute("SELECT record FROM preview_records WHERE deleted_at IS NOT NULL").fetchall()
        self.assertEqual([json.loads(row[0]) for row in history], [deleted])
        self.assertFalse((pr / ".preview.json").exists())

    def test_repository_allowlist_rejects_legacy_and_duplicate_identities(self):
        config = self.root / "repositories.json"
        entry = {"name": self.repository, "repository_id": 101, "owner_id": 52}
        config.write_text(json.dumps([entry]))
        self.assertEqual(load_repositories(config), {"101": (self.repository, "52")})
        for entries in ([{"login": "demo", "owner_id": 52}], [entry, {**entry, "repository_id": 102}],
                        [entry, {**entry, "name": "demo/another"}]):
            config.write_text(json.dumps(entries))
            with self.assertRaises(ValueError):
                load_repositories(config)

    def test_verify_reopen_checks_owner_visibility_and_current_head(self):
        repo = {"id": 101, "full_name": self.repository, "owner": {"id": 52}, "private": False, "default_branch": "main"}
        current = {"number": 42, "base": {"repo": repo}, "head": {"sha": self.sha}, "state": "open"}
        with patch.object(publish, "github_json", side_effect=[repo, current]):
            self.assertEqual(publish.verify_reopen("101", "42", self.sha, {"101": (self.repository, "52")}), self.repository)
        for head in [{**current, "state": "closed"}, {**current, "head": {"sha": "c" * 40}}]:
            with patch.object(publish, "github_json", side_effect=[repo, head]), self.assertRaisesRegex(ValueError, "SHA"):
                publish.verify_reopen("101", "42", self.sha, {"101": (self.repository, "52")})
        for record, owners in [(repo, {"101": (self.repository, "53")}), ({**repo, "private": True}, {"101": (self.repository, "52")})]:
            with patch.object(publish, "github_json", return_value=record), self.assertRaisesRegex(ValueError, "发布规则"):
                publish.verify_reopen("101", "42", self.sha, owners)


class StorageTests(unittest.TestCase):
    def test_global_reservation_counts_other_repositories_and_preserves_disk_floor(self):
        incoming, releases = self.create_cleanup_roots()
        receipt = incoming / "101" / ".authorizations" / "1-1"
        receipt.mkdir(parents=True)
        free = storage.DISK_RESERVE + storage.ARCHIVE_LIMIT
        with patch.object(storage.shutil, "disk_usage") as usage:
            usage.return_value.free = free
            with storage.reserve_disk(incoming, releases, storage.ARCHIVE_LIMIT):
                (receipt / "put").touch()
            with self.assertRaisesRegex(OSError, "Global preview storage budget"):
                with storage.reserve_disk(incoming, releases, storage.ARCHIVE_LIMIT):
                    self.fail("another repository took the already reserved space")
            (receipt / "done").touch()
            with storage.reserve_disk(incoming, releases, storage.ARCHIVE_LIMIT):
                pass

    def test_quota_counts_staging_releases_and_pending_uploads(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            incoming = root / "incoming"
            releases = root / "released"
            grant = incoming / ".authorizations" / "10-1"
            grant.mkdir(parents=True)
            releases.mkdir()
            (incoming / "staged.zip").write_bytes(b"x" * 20)
            (releases / "index.html").write_bytes(b"x" * 30)
            (grant / "put").touch()
            with patch.object(storage, "REPOSITORY_QUOTA", 100), patch.object(storage, "ARCHIVE_LIMIT", 40):
                self.assertTrue(storage.has_capacity(incoming, releases, 10))
                self.assertFalse(storage.has_capacity(incoming, releases, 11))
                (grant / "done").touch()
                self.assertTrue(storage.has_capacity(incoming, releases, 50))

    def test_expiry_removes_old_current_and_history_at_thirty_days(self):
        now = 100 * storage.DAY
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "101"
            def release(pr, run, days):
                path = root / pr / f"{'a' * 40}-{run}-1-{'b' * 64}"
                path.mkdir(parents=True)
                (path / "index.html").write_text("preview")
                os.utime(path, (now - days * storage.DAY,) * 2)
                return path

            open_current = release("1", 1, 30)
            old_history = release("1", 2, 30)
            recent_history = release("1", 3, 29)
            closed_current = release("2", 1, 10)
            recent_close = release("3", 1, 9)
            for path in (open_current, closed_current, recent_close):
                (path.parent / "current").symlink_to(path.name)
            closed = {"2": now - 7 * storage.DAY, "3": now - 6 * storage.DAY}
            storage.reap_releases(root, now, closed.get)
            self.assertFalse((open_current.parent / "current").is_symlink())
            self.assertFalse(open_current.exists())
            self.assertIn("deletedAt", catalog.get_preview(open_current.parent))
            self.assertTrue((recent_close.parent / "current").exists())
            self.assertFalse((closed_current.parent / "current").is_symlink())
            self.assertTrue(closed_current.exists())
            self.assertFalse(old_history.exists())
            self.assertTrue(recent_history.exists())

    def test_cleanup_uses_saved_close_deadline_without_querying_github(self):
        now = 100 * storage.DAY
        _, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now)
        repository = pr.parent
        storage.reap_releases(repository, now + storage.DAY, lambda _: now)
        record = catalog.get_preview(pr)
        self.assertEqual(record["prClosedAt"], storage.utc_string(now))
        self.assertEqual(record["expiresAt"], storage.utc_string(now + 7 * storage.DAY))
        storage.reap_releases(repository, now + 6 * storage.DAY, lambda _: None)
        self.assertTrue((pr / "current").is_symlink())

        def unexpected_lookup(_):
            self.fail("A stored close deadline must not depend on a GitHub lookup")

        storage.reap_releases(repository, now + 7 * storage.DAY, unexpected_lookup)
        self.assertFalse((pr / "current").is_symlink())
        self.assertTrue((pr / record["release"] / "index.html").exists())
        storage.reap_releases(repository, now + 30 * storage.DAY, unexpected_lookup)
        self.assertFalse((pr / record["release"]).exists())
        self.assertIn("deletedAt", catalog.get_preview(pr))

    def test_cleanup_does_not_hold_repository_lock_during_github_checks(self):
        now = 100 * storage.DAY
        incoming, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now)
        repo = {"id": 101, "private": False, "owner": {"id": 52}, "full_name": "demo/eligible"}

        def lookup(path):
            with (incoming / "101" / ".storage.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if path.startswith("/repositories/"):
                return repo
            return {"state": "open", "base": {"repo": {"id": 101}}}

        def rate_limited(_):
            raise publish.GitHubRateLimited(now + 60)

        with patch.object(publish.time, "time", return_value=now):
            publish.cleanup(incoming, root, {"101": ("demo/eligible", "52")}, lookup)
            publish.cleanup(incoming, root, {"101": ("demo/eligible", "52")}, rate_limited)
        self.assertTrue((pr / "current").is_symlink())
        self.assertIsNone(catalog.get_unverified_since(pr.parent))

    def test_cleanup_batches_github_queries_for_larger_repositories(self):
        active = {str(pr): "release" for pr in range(1, 252)}
        pages = [[{"number": pr, "state": "open", "base": {"repo": {"id": 101}}}
                  for pr in range(start, min(start + 100, 252))] for start in (1, 101, 201)]
        with patch.object(publish, "github_json", side_effect=pages) as lookup:
            dates = publish.github_closed_dates(lookup, "demo/eligible", "101", active)
        self.assertEqual(len(dates), 251)
        self.assertEqual(lookup.call_count, 3)

    def test_cleanup_finds_closed_prs_outside_git_hubs_recent_pages(self):
        active = {str(pr): "release" for pr in range(1, 22)}
        base = {"repo": {"id": 101}}
        cursors = {}
        individual = []

        def lookup(path):
            if "?" in path:
                page = int(path.rsplit("=", 1)[1])
                return [{"number": number, "state": "open", "base": base}
                        for number in range(100 * page, 100 * (page + 1))]
            pr = path.rsplit("/", 1)[1]
            individual.append(pr)
            return {"state": "closed", "closed_at": "2026-12-01T00:00:00Z", "base": base}

        first = publish.github_closed_dates(lookup, "demo/eligible", "101", active, cursors)
        self.assertEqual(len(first), 20)
        remaining = (active.keys() - first.keys()).pop()
        individual.clear()
        next_batch = publish.github_closed_dates(lookup, "demo/eligible", "101", active, cursors)
        self.assertEqual(individual[0], remaining)
        self.assertGreater(next_batch[remaining], 0)

    def test_expiry_prefers_successful_publication_time_over_directory_time(self):
        now = 100 * storage.DAY
        _, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now - 31 * storage.DAY)
        release = os.readlink(pr / "current")
        catalog.save_preview(pr, {"release": release, "deployedAt": storage.utc_string(now)})
        storage.reap_releases(pr.parent, now + 29 * storage.DAY, lambda _: 0)
        self.assertTrue((pr / "current").is_symlink())
        storage.reap_releases(pr.parent, now + 30 * storage.DAY, lambda _: 0)
        self.assertFalse((pr / "current").is_symlink())
        self.assertFalse((pr / release).exists())

    def test_cleanup_clears_close_deadline_when_pr_reopens_during_grace(self):
        now = 100 * storage.DAY
        _, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now)
        storage.reap_releases(pr.parent, now + storage.DAY, lambda _: now)
        storage.reap_releases(pr.parent, now + 6 * storage.DAY, lambda _: 0)
        storage.reap_releases(pr.parent, now + 7 * storage.DAY, lambda _: None)
        self.assertTrue((pr / "current").is_symlink())
        self.assertNotIn("prClosedAt", catalog.get_preview(pr))
        self.assertNotIn("expiresAt", catalog.get_preview(pr))

    def test_manage_preview_preserves_scope_and_rejects_stale_version(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            published, incoming = root / "public", root / "incoming"
            pr = published / "101" / "1"
            active = pr / f"{'a' * 40}-10-1-{'b' * 64}"
            old = pr / f"{'a' * 40}-9-1-{'c' * 64}"
            active.mkdir(parents=True)
            old.mkdir()
            peer = published / "102" / "1"
            peer.mkdir(parents=True)
            marker = peer / "unrelated.txt"
            marker.touch()
            (pr / "current").symlink_to(active.name)
            with self.assertRaisesRegex(ValueError, "Preview changed"):
                storage.manage_preview(incoming, published, "delete", "101", "1", old.name)
            storage.manage_preview(incoming, published, "unpublish", "101", "1", active.name)
            self.assertTrue(active.exists())
            self.assertTrue(old.exists())
            self.assertFalse((pr / "current").is_symlink())
            self.assertIn("unpublishedAt", catalog.get_preview(pr))
            storage.manage_preview(incoming, published, "delete", "101", "1", active.name)
            self.assertFalse(active.exists())
            self.assertFalse(old.exists())
            self.assertTrue(marker.exists())
            self.assertIn("deletedAt", catalog.get_preview(pr))

    def test_cleanup_unpublishes_only_repositories_that_lose_eligibility(self):
        now = 100 * storage.DAY
        incoming, root = self.create_cleanup_roots()
        repositories = {
            "101": {"id": 101, "private": True},
            "102": {"id": 102, "private": False, "owner": {"id": 52}, "full_name": "demo/unlisted"},
            "103": {"id": 103, "private": False, "owner": {"id": 52}, "full_name": "demo/eligible"},
        }
        for repo_id in repositories:
            self.create_active_preview(root, repo_id, now)

        def lookup(path):
            if path == "/repos/demo/eligible/pulls/42":
                return {"state": "open", "base": {"repo": {"id": 103}}}
            return repositories[path.rsplit("/", 1)[1]]

        with patch.object(publish.time, "time", return_value=now), patch.object(publish, "github_json", side_effect=lookup):
            publish.cleanup(incoming, root, {"101": ("demo/private", "52"), "103": ("demo/eligible", "52")})

        for repo_id, reason in [("101", "repository-private"), ("102", "repository-not-allowed")]:
            pr = root / repo_id / "42"
            self.assertFalse((pr / "current").is_symlink())
            record = catalog.get_preview(pr)
            self.assertEqual(record["unpublishedReason"], reason)
            self.assertTrue((pr / record["release"] / "index.html").exists())
        self.assertTrue((root / "103" / "42" / "current" / "index.html").exists())

    def test_catalog_imports_legacy_state_once_and_recovers_interrupted_publication(self):
        now = 100 * storage.DAY
        _, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now)
        deployed = os.readlink(pr / "current")
        record = {"release": deployed, "deployedAt": storage.utc_string(now), "prClosedAt": storage.utc_string(now),
                  "expiresAt": storage.utc_string(now + 7 * storage.DAY)}
        storage.write_record(pr, record)
        history = pr / ".deletions"
        history.mkdir()
        old = {**record, "release": f"{'b' * 40}-9-1-{'c' * 64}", "deletedAt": storage.utc_string(now)}
        storage.write_record(history, old, f"{'f' * 64}.json")
        storage.write_record(pr.parent, {"unverifiedSince": now}, ".repository-eligibility.json")
        legacy_pr = pr.parent / "43"
        legacy_pr.mkdir()
        (legacy_pr / deployed).mkdir()
        (legacy_pr / "current").symlink_to(deployed)

        self.assertEqual(catalog.get_preview(pr), record)
        self.assertEqual(catalog.get_preview(legacy_pr)["release"], deployed)
        self.assertEqual(catalog.get_unverified_since(pr.parent), now)
        storage.write_record(pr, {"release": deployed})
        self.assertEqual(catalog.get_preview(pr), record)

        candidate = {"release": f"{'c' * 40}-11-1-{'d' * 64}", "deployedAt": storage.utc_string(now + 1)}
        catalog.stage_publication(pr, candidate, None)
        self.assertEqual(catalog.get_preview(pr), record)
        catalog.finish_publication(pr)
        self.assertEqual(catalog.get_preview(pr), record)
        self.assertEqual(catalog.pending_publications(root), [])

        catalog.stage_publication(pr, candidate, None)
        (pr / candidate["release"]).mkdir()
        (pr / "next").symlink_to(candidate["release"])
        os.replace(pr / "next", pr / "current")
        self.assertEqual(catalog.pending_publications(root), [("101", "42")])
        catalog.finish_publication(pr)
        self.assertEqual(catalog.get_preview(pr), candidate)
        with closing(catalog.connect(root)) as database:
            row = database.execute("SELECT record FROM preview_records WHERE entry=?", ("f" * 64,)).fetchone()
        self.assertEqual(json.loads(row[0]), old)

    def test_cleanup_grace_survives_restarts_and_resets_after_github_recovers(self):
        now = 100 * storage.DAY
        incoming, root = self.create_cleanup_roots()
        pr = self.create_active_preview(root, "101", now)
        repository = {"id": 101, "private": False, "owner": {"id": 52}, "full_name": "demo/eligible"}
        outage = publish.PublicationError(HTTPStatus.BAD_GATEWAY, "GitHub unavailable")
        with patch.object(publish, "github_json") as lookup:
            def sweep(at):
                with patch.object(publish.time, "time", return_value=at):
                    publish.cleanup(incoming, root, {"101": ("demo/eligible", "52")})

            lookup.side_effect = outage
            sweep(now)
            sweep(now + publish.REPOSITORY_GRACE - 1)
            self.assertTrue((pr / "current").is_symlink())
            lookup.side_effect = [repository, {"state": "open", "base": {"repo": {"id": 101}}}]
            sweep(now + publish.REPOSITORY_GRACE)
            self.assertIsNone(catalog.get_unverified_since(pr.parent))
            lookup.side_effect = outage
            next_outage = now + 4 * storage.DAY
            sweep(next_outage)
            self.assertTrue((pr / "current").is_symlink())
            sweep(next_outage + publish.REPOSITORY_GRACE)
            self.assertFalse((pr / "current").is_symlink())
            self.assertEqual(catalog.get_preview(pr)["unpublishedReason"], "repository-unverified")
            lookup.side_effect = None
            lookup.return_value = repository
            sweep(next_outage + publish.REPOSITORY_GRACE + storage.DAY)
            self.assertFalse((pr / "current").is_symlink())

    def create_cleanup_roots(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        incoming, releases = Path(temp.name) / "incoming", Path(temp.name) / "releases"
        incoming.mkdir()
        releases.mkdir()
        return incoming, releases

    def create_active_preview(self, root, repo_id, now):
        pr = root / repo_id / "42"
        release = pr / f"{'a' * 40}-10-1-{'b' * 64}"
        release.mkdir(parents=True)
        (release / "index.html").write_text("preview")
        os.utime(release, (now, now))
        (pr / "current").symlink_to(release.name)
        return pr

    def test_reopen_restores_only_the_verified_retained_release(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            incoming, published = root / "incoming", root / "published"
            pr = published / "101" / "1"
            sha = "a" * 40
            release = pr / f"{sha}-10-1-{'b' * 64}"
            release.mkdir(parents=True)
            (release / "index.html").write_text("preview")
            (pr / "current").symlink_to(release.name)
            storage.manage_preview(incoming, published, "unpublish", "101", "1", release.name)
            before = catalog.get_preview(pr)
            age = release.stat().st_mtime_ns
            with (
                patch.object(publish, "verify_reopen", side_effect=ValueError("changed SHA")) as verify,
                self.assertRaisesRegex(ValueError, "changed SHA"),
            ):
                storage.manage_preview(incoming, published, "reopen", "101", "1", release.name, verify_reopen=verify)
            self.assertEqual(catalog.get_preview(pr), before)
            self.assertFalse((pr / "current").is_symlink())
            with patch.object(publish, "verify_reopen", return_value="demo/cherry-markdown") as verify:
                storage.manage_preview(incoming, published, "reopen", "101", "1", release.name, verify_reopen=verify)
                verify.assert_called_once_with("101", "1", sha)
                self.assertEqual(os.readlink(pr / "current"), release.name)
                self.assertEqual(release.stat().st_mtime_ns, age)
                record = catalog.get_preview(pr)
                self.assertEqual(record["deployedAt"], before["deployedAt"])
                self.assertIn("reopenedAt", record)
                self.assertNotIn("unpublishedAt", record)
                storage.manage_preview(incoming, published, "delete", "101", "1", release.name)
                with self.assertRaisesRegex(ValueError, "原产物"):
                    storage.manage_preview(incoming, published, "reopen", "101", "1", release.name, verify_reopen=verify)
                verify.assert_called_once()

    def test_expires_staging_and_grants_together(self):
        now = 100 * storage.DAY
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            directory = root / "1" / ("a" * 40)
            directory.mkdir(parents=True)
            fresh = directory / "10-1.zip"
            stale = directory / "11-1.zip"
            fresh.touch()
            stale.touch()
            old = now - storage.DAY
            os.utime(fresh, (now, now))
            os.utime(stale, (old, old))
            grant = root / ".authorizations" / "11-1"
            grant.mkdir(parents=True)
            (grant / "put").touch()
            os.utime(grant, (old, old))
            storage.reap_staging(root, now)
            self.assertTrue(fresh.exists())
            self.assertFalse(stale.exists())
            self.assertFalse(grant.exists())


class PullRequestTests(unittest.TestCase):
    def run_details(self):
        return {"event": "pull_request", "conclusion": "success", "head_sha": "abc",
                "head_repository": {"id": 1, "owner": {"login": "example-contributor"}},
                "head_branch": "topic", "pull_requests": []}

    @patch.object(upload, "api")
    def test_resolve_fork_without_artifact_metadata(self, request):
        head = {"sha": "abc", "repo": {"id": 1}, "ref": "topic"}
        request.side_effect = [[{"number": 42, "head": head}], {"state": "open", "head": head}]
        self.assertEqual(upload.identify_pull_request(self.run_details()), 42)
        self.assertIn("head=example-contributor%3Atopic", request.call_args_list[0].args[0])

    @patch.object(upload, "api", return_value=[{"number": 1, "head": {"sha": "abc"}},
                                              {"number": 2, "head": {"sha": "abc"}}])
    def test_reject_ambiguous_pr(self, _):
        with self.assertRaisesRegex(ValueError, "exactly one PR"):
            upload.identify_pull_request(self.run_details())
