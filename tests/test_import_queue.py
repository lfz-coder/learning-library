import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest.mock import Mock, patch

from server.browser_session import BrowserSessionError
from server.crawler import Crawler
from server.import_history import ImportHistory
from server.import_queue import ImportConflict, ImportQueue
from server.management import manage
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore


class ImportQueueTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.source = SourceConfig("book", "Book", "https://example.org/")
        self.queue = ImportQueue(self.store, self.root)

    def test_simultaneous_starts_cancel_preview_and_share_a_single_job(self):
        with self.queue.preview(self.source.id) as preview:
            with ThreadPoolExecutor(max_workers=8) as pool:
                replies = list(pool.map(self.queue.start, [self.source] * 8))
            self.assertTrue(preview.is_set())
            self.assertEqual(len({reply["id"] for reply in replies}), 1)
            self.assertEqual(self.queue.metrics(), {"queueDepth": 1, "tasks": 1})
        with self.assertRaises(ImportConflict), self.queue.preview(self.source.id):
            self.fail("An active import cannot share its preview")

    def test_archive_cancels_every_outstanding_preview(self):
        self.store.save_source(self.source)
        with self.queue.preview("book") as previous, self.queue.preview("book") as current:
            self.assertTrue(previous.is_set())
            self.assertFalse(current.is_set())
            self.queue.archive_source("book")
            self.assertTrue(current.is_set())
        self.assertTrue(self.store.is_archived("book"))
        self.assertNotIn("book", self.queue._previews)

    def test_polling_changes_coalesce_progress_and_deletions_in_newest_first_order(self):
        first = self.queue.start(self.source)
        old = self.queue.start(replace(self.source, id="old"))
        cursor, original = self.queue.snapshot()
        self.queue.cancel(old["id"])
        self.queue.delete(old["id"])
        self.queue.cancel(first["id"])
        retried = self.queue.retry(first["id"])
        third = self.queue.start(replace(self.source, id="third"))
        latest, changes = self.queue.snapshot(cursor, delta=True)
        self.assertEqual(changes, {"updated": [third, retried], "removed": [old["id"]]})
        self.assertEqual(self.queue.snapshot(cursor)[1], [third, retried])
        self.assertEqual(self.queue.snapshot(latest, delta=True), (latest, None))
        self.assertEqual(original, [old, first])
        restarted = ImportQueue(self.store, self.root)
        restarted.recover()
        self.assertEqual(restarted.snapshot(latest, delta=True), restarted.snapshot())

    def test_expired_or_invalid_polling_cursor_returns_a_complete_snapshot(self):
        history = ImportHistory()
        cursor, _ = history.snapshot(None, delta=True)
        task = ImportProgress("test", "book", source={"proxy": "private"})
        for i in range(550):
            task.message = str(i)
            history.remember(task)
        for etag in (cursor, "*", "invalid", None):
            self.assertEqual(history.snapshot(etag, delta=True)[1], [task.summary()])

    def test_slow_management_clients_do_not_block_cancellation_or_progress(self):
        task_id = self.queue.start(self.source)["id"]
        handler = Mock(path="/api/sources/book")
        reading, sending = threading.Event(), threading.Event()
        release_read, release_send = threading.Event(), threading.Event()

        def read_body():
            reading.set()
            release_read.wait(4)
            return {"source": self.source.as_dict()}

        def send_body(*_):
            sending.set()
            release_send.wait(4)

        handler.read_json.side_effect = read_body
        handler.send_json.side_effect = send_body
        with ThreadPoolExecutor(max_workers=2) as pool:
            future = pool.submit(manage, handler, "PUT", self.store, None, self.queue)
            try:
                self.assertTrue(reading.wait(2))
                cancelled = pool.submit(self.queue.cancel, task_id).result(timeout=1)
                self.assertEqual(cancelled["status"], "cancelled")
                release_read.set()
                self.assertTrue(sending.wait(2))
                self.assertFalse(pool.submit(self.queue.active, "book").result(timeout=1))
                release_send.set()
                self.assertTrue(future.result(timeout=2))
            finally:
                release_read.set()
                release_send.set()

    def test_cancel_queued_then_retry_isolated_from_original_work_item(self):
        first = self.queue.start(self.source)
        task_id = first["id"]
        claimed = self.queue._work.take()
        etag, snapshot = self.queue.snapshot()
        self.assertEqual(self.queue.snapshot(etag), (etag, None))
        self.assertEqual(self.queue.cancel(task_id)["status"], "cancelled")
        self.assertEqual(snapshot[0]["status"], "queued")
        self.assertEqual(self.queue.metrics()["queueDepth"], 0)
        retried = self.queue.retry(task_id)
        self.assertEqual(retried["attempt"], 1)
        self.assertNotEqual(self.queue.snapshot(etag)[0], etag)
        with patch("server.import_queue.Crawler") as crawler:
            self.queue._run(claimed)
            self.queue._work.finish(claimed)
            self.assertTrue(self.queue.active(self.source.id))
            crawler.assert_not_called()
            self.queue.run_next()
            crawler.return_value.run.assert_called_once()
        self.assertEqual(self.queue.get(task_id)["status"], "succeeded")
        etag, _ = self.queue.snapshot()
        self.queue.delete(task_id)
        self.assertEqual(self.queue.snapshot(etag)[1], [])

    def test_restart_recovers_waiting_login_once_and_finishes_pending_cancel(self):
        for key, status in (("cancel", "cancelling"), ("older", "running"), ("latest", "waiting_login")):
            self.store.save(ImportProgress(key, self.source.id, status=status, source=self.source.as_dict()))
        self.store.save(ImportProgress("bad", "unknown", status="waiting_login"))
        self.queue.recover()
        self.assertEqual(self.queue.get("latest")["status"], "queued")
        self.assertEqual(self.queue.get("latest")["attempt"], 1)
        self.assertEqual(self.queue.get("older")["status"], "needs_reimport")
        self.assertEqual(self.queue.get("cancel")["status"], "cancelled")
        self.assertEqual(self.queue.get("bad")["status"], "needs_reimport")
        self.assertEqual(self.queue.metrics()["queueDepth"], 1)

    def test_login_frees_one_slot_and_shared_profile_waits_without_blocking_other_sources(self):
        queue = ImportQueue(self.store, self.root, workers=1)
        profile = self.root / "browser-profiles/shared"
        first = queue.start(replace(self.source, browserProfile=str(profile)))
        second = queue.start(replace(self.source, id="second", browserProfile=str(profile.parent / "x/../shared")))
        third = queue.start(replace(self.source, id="other", importMode="direct"))
        started, pause, waiting, release = (threading.Event() for _ in range(4))
        order = []

        def crawl(crawler, adapter):
            order.append(crawler.source.id)
            if crawler.source.id == "book":
                started.set()
                pause.wait(3)
                crawler._set_status("waiting_login", "请登录")
                waiting.set()
                release.wait(3)

        with patch.object(Crawler, "run", crawl), ThreadPoolExecutor(max_workers=2) as pool:
            blocked = pool.submit(queue.run_next)
            try:
                self.assertTrue(started.wait(2))
                other = pool.submit(queue.run_next)
                self.assertFalse(other.done())
                pause.set()
                self.assertTrue(waiting.wait(2))
                other.result(timeout=2)
                self.assertEqual(queue.get(first["id"])["status"], "waiting_login")
                self.assertEqual(queue.get(second["id"])["status"], "queued")
                self.assertEqual(queue.get(third["id"])["status"], "succeeded")
                queue.cancel(first["id"])
            finally:
                release.set()
                pause.set()
            blocked.result(timeout=2)
            queue.run_next()
        self.assertEqual(order, ["book", "other", "second"])
        self.assertEqual(queue.get(first["id"])["status"], "cancelled")
        self.assertEqual(queue.get(second["id"])["status"], "succeeded")

    def test_dependency_failure_and_changed_settings_leave_retryable_task_intact(self):
        task = self.queue.start(self.source)
        self.queue.cancel(task["id"])
        browser = replace(self.source, importMode="browser")
        self.store.save_source(browser)
        with patch("server.import_queue.BrowserSession.dependency_error", return_value="缺少 Chromium"):
            with self.assertRaisesRegex(BrowserSessionError, "Chromium"):
                self.queue.retry(task["id"])
        self.store.save_source(replace(self.source, homepage="https://example.org/other"))
        with self.assertRaises(ImportConflict):
            self.queue.retry(task["id"])
        self.assertEqual(self.queue.get(task["id"])["status"], "cancelled")
        self.assertFalse(self.queue.active(self.source.id))

    def test_browser_preflight_does_not_lock_queue_and_rechecks_archived_source(self):
        other = self.queue.start(self.source)
        browser = replace(self.source, id="browser", importMode="browser")
        self.store.save_source(browser)
        started, release = threading.Event(), threading.Event()

        def preflight():
            started.set()
            release.wait(4)

        with patch("server.import_queue.BrowserSession.dependency_error", side_effect=preflight), \
                ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(self.queue.start, browser)
            try:
                self.assertTrue(started.wait(2))
                cancelled = pool.submit(self.queue.cancel, other["id"]).result(timeout=1)
                self.assertEqual(cancelled["status"], "cancelled")
                self.queue.archive_source(browser.id)
            finally:
                release.set()
            with self.assertRaises(ImportConflict):
                pending.result(timeout=1)
        self.assertFalse(self.queue.active(browser.id))
