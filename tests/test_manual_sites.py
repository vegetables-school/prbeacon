import io
import json
import os
import stat
import tempfile
import time
import unittest
import threading
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from contextlib import closing
import zipfile
from pathlib import Path
from unittest.mock import patch

from preview import jobs, manual, storage
from preview.catalog import connect
from preview.rate_limits import preview_page, RateLimits, QuotaExceeded


def archive(files=None):
    output = io.BytesIO()
    with zipfile.ZipFile(output, 'w') as bundle:
        for name, body in (files or {'index.html': '<h1>Manual site</h1>', 'assets/app.js': 'console.log(1)'}).items():
            bundle.writestr(name, body)
    return output.getvalue()


class ManualSitesTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        self.incoming = self.root / 'incoming'
        self.published = self.root / 'published'
        self.incoming.mkdir()
        self.published.mkdir()

    def deploy(self, slug='team.demo', payload=None, expected='', create=True):
        payload = archive() if payload is None else payload
        return manual.deploy(self.incoming, self.published, slug, 'admin@example.test', io.BytesIO(payload),
                             expected, create=create, domain='preview.example.test', expected_bytes=len(payload))

    def waiting(self, slug, text, expected=""):
        data = archive({"index.html": text})
        with patch.object(manual, "ensure_manual_domain", return_value=False):
            return manual.deploy(self.incoming, self.published, slug, "admin@example.test", io.BytesIO(data),
                                 expected, create=not expected, domain="example.test", ticket="a" * 36)

    def test_single_label_wait_retry_and_update(self):
        slug = "tdesign-playground"
        job = self.waiting(slug, "first")
        self.assertEqual(job["host"], "tdesign-playground.example.test")
        self.assertFalse(manual.list_sites(self.published))
        self.assertIsNone(jobs.status(self.published, job["job"]))
        with jobs.database(self.published) as db:
            deadline = db.execute("SELECT deadline FROM deployment_jobs").fetchone()[0]
        jobs.process(self.incoming, self.published, lambda *_: False, manual.promote, deadline)
        jobs.retry(self.published, job["job"])
        jobs.process(self.incoming, self.published, lambda *_: True, manual.promote, deadline + 1)
        site, = manual.list_sites(self.published)
        index = self.published / ".hosts" / job["host"] / "current" / "index.html"
        self.assertEqual(index.read_text(), "first")
        self.waiting(slug, "second", site["release"])
        self.assertEqual(index.read_text(), "first")
        jobs.process(self.incoming, self.published, lambda *_: True, manual.promote, deadline)
        self.assertEqual(index.read_text(), "second")
        self.assertEqual(manual.list_sites(self.published)[0]["url"], site["url"])
        with self.assertRaises(ValueError):
            self.waiting("upload", "reserved")

    def test_newer_job_and_admin_close_override_waiting(self):
        first = self.waiting("web", "old")
        self.waiting("web", "new")
        with self.assertRaises(ValueError):
            jobs.retry(self.published, first["job"])
        jobs.process(self.incoming, self.published, lambda *_: True, manual.promote, time.time() + 60)
        site, = manual.list_sites(self.published)
        self.assertEqual((self.published / "manual/web/current/index.html").read_text(), "new")
        self.waiting("web", "third", site["release"])
        manual.manage(self.incoming, self.published, "web", "unpublish", site["release"], "admin")
        jobs.process(self.incoming, self.published, lambda *_: True, manual.promote, time.time() + 60)
        self.assertFalse((self.published / "manual/web/current").is_symlink())

    def test_workers_bind_after_validation_and_before_promotion(self):
        first = self.deploy()
        ticket = 'a' * 36

        def update(data):
            return manual.deploy(self.incoming, self.published, 'team.demo', 'admin@example.test',
                                 io.BytesIO(data), first['release'], domain='preview.example.test', ticket=ticket)

        with patch.object(manual, 'ensure_manual_domain', side_effect=ValueError('TLS pending')) as bind:
            with self.assertRaises(zipfile.BadZipFile):
                update(b'invalid zip')
            bind.assert_not_called()
            with self.assertRaisesRegex(ValueError, 'TLS pending'):
                update(archive({'index.html': 'update'}))
            bind.assert_called_once_with(ticket, recycle=False)
        self.assertEqual(manual.list_sites(self.published)[0]['release'], first['release'])
        with patch.object(manual, 'ensure_manual_domain') as bind:
            new = update(archive({'index.html': 'update'}))
            bind.assert_called_once_with(ticket, recycle=False)
        self.assertEqual(first['url'], new['url'])

    def test_fixed_address_update_and_oidc_namespace_isolation(self):
        oidc = self.published / '123' / '4'
        oidc.mkdir(parents=True)
        sentinel = oidc / 'sentinel'
        sentinel.write_text('CI deployment')
        first = self.deploy()
        second = self.deploy(payload=archive({'index.html': 'new'}), expected=first['release'], create=False)
        self.assertEqual(first['url'], 'https://demo.team.preview.example.test/')
        self.assertEqual(first['url'], second['url'])
        self.assertNotEqual(first['release'], second['release'])
        self.assertEqual(second['source'], 'admin-manual')
        self.assertEqual(second['actor'], 'admin@example.test')
        self.assertEqual(sentinel.read_text(), 'CI deployment')
        self.assertEqual((self.published / '.hosts' / 'demo.team.preview.example.test').resolve(), self.published / 'manual' / 'team.demo')
        self.assertEqual(manual.list_sites(self.published)[0]['release'], second['release'])
        with closing(connect(self.published)) as db:
            self.assertEqual(db.execute('SELECT count(*) FROM preview_records').fetchone()[0], 0)

    def test_duplicate_and_stale_writes_cannot_replace_site(self):
        first = self.deploy()
        for kwargs in ({}, {'expected': '', 'create': False}, {'expected': 'bad', 'create': False}):
            with self.assertRaises(ValueError):
                self.deploy(**kwargs)
        self.assertEqual(manual.list_sites(self.published)[0]['release'], first['release'])
        for slug in ('../123', 'Admin', 'a/b', 'a.b.c', 'a' * 33, '-demo', 'demo-'):
            with self.assertRaises(ValueError):
                self.deploy(slug)

    def test_same_address_in_two_groups_has_independent_storage_and_limits(self):
        first = self.deploy('team.demo')
        other = self.deploy('other.demo', archive({'index.html': 'independent'}))
        self.assertNotEqual(first['host'], other['host'])
        self.assertNotEqual(first['slug'], other['slug'])
        manual.manage(self.incoming, self.published, first['slug'], 'delete', first['release'], 'admin@example.test')
        remaining = manual.list_sites(self.published)
        self.assertEqual([item['slug'] for item in remaining], ['other.demo'])
        self.assertEqual((self.published / '.hosts' / other['host'] / 'current' / 'index.html').read_text(), 'independent')

    def test_unsafe_and_broken_archives_preserve_current(self):
        first = self.deploy()
        for payload in (b'not zip', archive({'../outside': 'bad', 'index.html': 'bad'}),
                        archive({'/absolute': 'bad', 'index.html': 'bad'}),
                        archive({'.preview.json': '{}', 'index.html': 'bad'}),
                        archive({'assets/app.js': 'missing index'})):
            with self.subTest(payload=payload[:12]), self.assertRaises((ValueError, zipfile.BadZipFile)):
                self.deploy(payload=payload, expected=first['release'], create=False)
        self.assertEqual(manual.list_sites(self.published)[0]['release'], first['release'])
        self.assertFalse((self.root / 'outside').exists())
        self.assertFalse(list((self.incoming / 'manual').glob('.upload-*')))
        self.assertFalse(list((self.incoming / 'manual' / '.authorizations').iterdir()))

    def test_symlink_duplicate_and_zip_bomb_rejected(self):
        for mode in (stat.S_IFLNK, stat.S_IFIFO):
            output = io.BytesIO()
            with zipfile.ZipFile(output, 'w') as bundle:
                info = zipfile.ZipInfo('index.html')
                info.create_system = 3
                info.external_attr = (mode | 0o777) << 16
                bundle.writestr(info, '/etc/passwd')
            with self.assertRaises(ValueError):
                self.deploy(payload=output.getvalue())
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w') as bundle:
            bundle.writestr('index.html', 'first')
            bundle.writestr('index.html', 'duplicate')
        with self.assertRaises(ValueError):
            self.deploy(payload=output.getvalue())
        with patch('preview.publish.MAX_EXTRACTED', 2), self.assertRaises(ValueError):
            self.deploy()
        self.assertEqual(manual.list_sites(self.published), [])

    def test_stream_length_and_upload_limit_checked_before_publication(self):
        payload = archive()
        with self.assertRaisesRegex(ValueError, '不完整'):
            manual.deploy(self.incoming, self.published, 'team.demo', 'admin@example.test', io.BytesIO(payload), '',
                          create=True, domain='preview.example.test', expected_bytes=len(payload) + 1)
        with patch.object(manual, 'ARCHIVE_LIMIT', 2), self.assertRaisesRegex(ValueError, '100 MiB'):
            self.deploy()
        self.assertEqual(manual.list_sites(self.published), [])

    def test_reuses_site_and_global_storage_budgets(self):
        with patch.object(storage, 'REPOSITORY_QUOTA', 1), self.assertRaises(OSError):
            self.deploy()
        with patch.object(storage, 'GLOBAL_QUOTA', 1), self.assertRaises(OSError):
            self.deploy()
        self.assertEqual(manual.list_sites(self.published), [])

    def test_close_reopen_delete_history_and_reuse(self):
        first = self.deploy()
        offline = manual.manage(self.incoming, self.published, 'team.demo', 'unpublish', first['release'], 'admin@example.test')
        self.assertEqual(offline['status'], 'offline')
        online = manual.manage(self.incoming, self.published, 'team.demo', 'reopen', first['release'], 'admin@example.test')
        self.assertEqual(online['status'], 'online')
        self.assertEqual(online['url'], first['url'])
        self.assertEqual(online['expiresAt'], first['expiresAt'])
        deleted = manual.manage(self.incoming, self.published, 'team.demo', 'delete', first['release'], 'admin@example.test')
        self.assertEqual(deleted['bytes'], 0)
        self.assertEqual(manual.list_sites(self.published), [])
        self.assertEqual(manual.list_sites(self.published, True)[0]['digest'], first['digest'])
        self.assertIn('deletedAt', deleted)
        second = self.deploy()
        self.assertEqual(first['host'], second['host'])
        self.assertNotEqual(first['release'], second['release'])
        with self.assertRaises(ValueError):
            manual.manage(self.incoming, self.published, 'team.demo', 'delete', first['release'], 'admin@example.test')
        manual.manage(self.incoming, self.published, 'team.demo', 'delete', second['release'], 'admin@example.test')
        history = manual.list_sites(self.published, True)
        self.assertEqual([x['release'] for x in history], [second['release'], first['release']])
        self.assertNotEqual(history[0]['deletionId'], history[1]['deletionId'])
        with self.assertRaises(ValueError):
            manual.manage(self.incoming, self.published, 'team.demo', 'reopen', first['release'], 'admin@example.test')

    def test_expiry_uses_deployment_time_and_does_not_query_github(self):
        first = self.deploy()
        from preview.catalog import timestamp
        expiry = timestamp(first['expiresAt'])
        with self.assertRaisesRegex(ValueError, '到期'):
            manual.manage(self.incoming, self.published, 'team.demo', 'reopen', first['release'], 'admin@example.test', now=expiry + 1)
        manual.cleanup(self.incoming, self.published, now=expiry + 1)
        self.assertEqual(manual.list_sites(self.published), [])
        self.assertEqual(manual.list_sites(self.published, True)[0]['lastOperator'], 'automatic-expiry')

    def test_shared_page_limits_and_static_resource_exclusion(self):
        first = self.deploy()
        current = self.published / 'manual' / 'team.demo' / 'current'
        self.assertEqual(preview_page(self.published, str(current), '/'), 'manual/team.demo')
        self.assertIsNone(preview_page(self.published, str(current), '/assets/app.js'))
        policy = self.root / 'policy.json'
        policy.write_text(json.dumps({'previewPerIpDay': 1}))
        limiter = RateLimits(self.incoming, policy)
        with limiter.visit('manual/team.demo', '127.0.0.1'):
            pass
        with self.assertRaises(QuotaExceeded):
            with limiter.visit('manual/team.demo', '127.0.0.1'):
                pass
        with limiter.visit('manual/other', '127.0.0.1'):
            pass
        limiter.db.close()
        limiter.visits.close()

    def test_interrupted_pointer_switch_recovers_without_hiding_or_replacing_old_site(self):
        with patch('preview.manual.os.replace', side_effect=OSError('simulated interruption')), self.assertRaises(OSError):
            self.deploy()
        self.assertEqual(manual.list_sites(self.published), [])
        first = self.deploy()
        with patch('preview.manual.os.replace', side_effect=OSError('simulated interruption')), self.assertRaises(OSError):
            self.deploy(payload=archive({'index.html': 'changed'}), expected=first['release'], create=False)
        self.assertEqual(manual.list_sites(self.published)[0]['release'], first['release'])

    def test_listing_cannot_recover_a_publication_that_is_still_committing(self):
        first = self.deploy()
        ready, finish = threading.Event(), threading.Event()
        original = os.replace
        def pause(source, target):
            ready.set()
            if not finish.wait(5):
                raise RuntimeError('test synchronization timeout')
            return original(source, target)
        with ThreadPoolExecutor(max_workers=2) as pool, patch('preview.manual.os.replace', side_effect=pause):
            updated = pool.submit(self.deploy, payload=archive({'index.html': 'concurrent update'}),
                                  expected=first['release'], create=False)
            self.assertTrue(ready.wait(3))
            listing = pool.submit(manual.list_sites, self.published)
            try:
                with self.assertRaises(TimeoutError):
                    listing.result(timeout=0.05)
            finally:
                finish.set()
            self.assertEqual(listing.result()[0]['release'], updated.result()['release'])

    def test_route_conflict_and_scripts_never_execute(self):
        hosts = self.published / '.hosts'
        hosts.mkdir()
        (hosts / 'demo.team.preview.example.test').symlink_to('../123/4')
        with self.assertRaises(ValueError):
            self.deploy()
        self.assertEqual(os.readlink(hosts / 'demo.team.preview.example.test'), '../123/4')
        first = self.deploy('team.scripts', archive({'index.html': 'static', 'run.sh': 'touch /tmp/prbeacon-should-never-execute'}))
        script = self.published / 'manual' / 'team.scripts' / first['release'] / 'run.sh'
        self.assertFalse(os.access(script, os.X_OK))
        self.assertEqual(script.read_text(), 'touch /tmp/prbeacon-should-never-execute')


if __name__ == '__main__':
    unittest.main()
