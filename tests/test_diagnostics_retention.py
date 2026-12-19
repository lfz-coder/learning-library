import json
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, urlopen

from server import import_server
from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.models import ImportProgress, SourceConfig
from server.task_store import DIAGNOSTICS_RETENTION_DAYS, TaskStore, utc_now


def _iso_days_ago(days: float, *, now: datetime | None = None) -> str:
    base = now or datetime.now(timezone.utc)
    return (base - timedelta(days=days)).isoformat()


class DiagnosticsAndHistoryRetentionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.data_dir = self.base / "data"
        self.content_root = self.base / "content"
        self.content_root.mkdir(parents=True, exist_ok=True)
        self.store = TaskStore(self.data_dir / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.content_root)
        self.imports = ImportQueue(self.store, self.content_root, workers=1)

    def tearDown(self):
        self.tmp.cleanup()

    def _seed_learning_data(self, source_id: str = "book-1", task_id: str = "task-old-done") -> None:
        src = SourceConfig(source_id, "测试教材", "https://example.org/book")
        self.store.save_source(src)
        self.store.save_page(
            task_id,
            source_id,
            {
                "id": "ch-1",
                "title": "第一章",
                "slug": "ch-1",
                "page_type": "article",
                "original_url": "https://example.org/book/ch-1",
                "local_path": "pages/ch-1.html",
                "checksum": "chk-1",
            },
        )
        self.store.save_asset(
            task_id,
            source_id,
            {
                "id": "asset-1",
                "original_url": "https://example.org/book/fig.png",
                "local_path": "assets/fig.png",
                "size": 128,
                "checksum": "ac-1",
            },
        )
        self.chapters.change(source_id, None, "create", {"title": "自定义笔记章", "body": "正文内容"})
        self.chapters.reading_state(source_id, "ch-1", {"progress": 80, "note": "页笔记"})
        self.store.save_note(
            {
                "id": "note-1",
                "source_id": source_id,
                "page_id": "ch-1",
                "page_title": "第一章",
                "quote": "摘录",
                "content": "批注",
                "created_at": utc_now(),
                "updated_at": utc_now(),
            }
        )

    def _assert_learning_data_intact(self, source_id: str = "book-1") -> None:
        self.assertIsNotNone(self.store.get_source(source_id))
        self.assertTrue(self.store.source_page_completed(source_id, "ch-1"))
        self.assertEqual(len(self.store.list_versions(source_id, "ch-1")), 1)
        self.assertIn("assets/fig.png", self.store.asset_index(source_id))
        self.assertEqual(len(self.store.list_notes(source_id, "ch-1")), 1)
        states = self.chapters.list_reading_states(source_id)["states"]
        self.assertEqual(len(states), 1)
        self.assertEqual(states[0]["note"], "页笔记")
        with self.store.db() as conn:
            edit_count = conn.execute(
                "SELECT count(*) FROM chapter_edits WHERE source_id=?", (source_id,)
            ).fetchone()[0]
        self.assertEqual(edit_count, 1)

    def _insert_task_at(
        self,
        task_id: str,
        *,
        source_id: str = "book-1",
        status: str = "succeeded",
        age_days: float = 0.0,
    ) -> ImportProgress:
        ts = _iso_days_ago(age_days)
        task = ImportProgress(
            task_id=task_id,
            source_id=source_id,
            status=status,
            progress=100 if status == "succeeded" else 30,
            message=status,
            created_at=ts,
            updated_at=ts,
            finished_at=ts if status not in {"queued", "running", "waiting_login", "cancelling"} else None,
        )
        payload = json.dumps(task.as_dict(), ensure_ascii=False)
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO import_tasks(id,payload,source_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
                (task.task_id, payload, task.source_id, task.status, ts, ts),
            )
        return task

    def _insert_diagnostic_at(
        self,
        task_id: str | None,
        level: str,
        code: str,
        message: str,
        *,
        age_days: float = 0.0,
    ) -> None:
        ts = _iso_days_ago(age_days)
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "INSERT INTO diagnostics(task_id,level,code,message,context,created_at) VALUES(?,?,?,?,?,?)",
                (task_id, level, code, message, "{}", ts),
            )

    def test_auto_expire_diagnostics_older_than_7_days_and_update_counts(self):
        self.assertEqual(DIAGNOSTICS_RETENTION_DAYS, 7)
        self._seed_learning_data()

        self._insert_diagnostic_at("t-old", "error", "import_failed", "old error", age_days=8.5)
        self._insert_diagnostic_at("t-old", "warning", "fetch_retry", "old warn", age_days=7.1)
        self._insert_diagnostic_at("t-fresh", "warning", "fetch_retry", "fresh warn", age_days=6.5)
        self._insert_diagnostic_at("t-fresh", "info", "browser_fallback", "fresh info", age_days=1.0)

        counts = self.store.content_counts()
        self.assertEqual(counts["errors"], 0)
        self.assertEqual(counts["warnings"], 1)

        remaining = self.store.list_diagnostics()
        self.assertEqual([d["message"] for d in remaining], ["fresh info", "fresh warn"])
        self._assert_learning_data_intact()

    def test_auto_expire_finished_tasks_protects_active_tasks_and_learning_data(self):
        self._seed_learning_data()

        # Expired finished tasks (> 7 days)
        self._insert_task_at("old-succeeded", status="succeeded", age_days=9.0)
        self._insert_task_at("old-failed", status="failed", age_days=8.0)
        self._insert_task_at("old-cancelled", status="cancelled", age_days=7.2)
        self._insert_task_at("old-reimport", status="needs_reimport", age_days=10.0)

        # Recent finished task (<= 7 days)
        self._insert_task_at("fresh-succeeded", status="succeeded", age_days=3.0)

        # Active tasks even if older than 7 days MUST be protected
        self._insert_task_at("old-queued", source_id="s-queued", status="queued", age_days=9.0)
        self._insert_task_at("old-running", source_id="s-running", status="running", age_days=9.0)
        self._insert_task_at("old-waiting", source_id="s-waiting", status="waiting_login", age_days=9.0)

        # Remember all into ImportHistory to verify in-memory sync
        for task in self.store.recover():
            self.imports._history.remember(task)

        result = self.imports.prune_expired()
        self.assertEqual(result["prunedTasks"], 4)

        _, snapshot = self.imports.snapshot()
        remaining_ids = {t["id"] for t in snapshot}
        self.assertEqual(remaining_ids, {"fresh-succeeded", "old-queued", "old-running", "old-waiting"})
        self.assertEqual(self.imports.metrics()["tasks"], 4)
        self._assert_learning_data_intact()

    def test_manual_clear_finished_tasks_preserves_active_and_learning_data(self):
        self._seed_learning_data()

        self._insert_task_at("done-1", status="succeeded", age_days=1.0)
        self._insert_task_at("fail-1", status="failed", age_days=1.0)
        self._insert_task_at("cancel-1", status="cancelled", age_days=1.0)
        self._insert_task_at("active-q", source_id="sq", status="queued", age_days=0.1)
        self._insert_task_at("active-r", source_id="sr", status="running", age_days=0.1)
        self._insert_diagnostic_at("done-1", "info", "browser_fallback", "keep diag independent", age_days=1.0)

        for task in self.store.recover():
            self.imports._history.remember(task)

        cleared = self.imports.clear_finished_history()
        self.assertEqual(cleared["cleared"], 3)
        self.assertEqual(set(cleared["removedIds"]), {"done-1", "fail-1", "cancel-1"})
        self.assertEqual(cleared["remaining"], 2)

        _, snapshot = self.imports.snapshot()
        self.assertEqual({t["id"] for t in snapshot}, {"active-q", "active-r"})
        self.assertEqual(self.imports.metrics()["tasks"], 2)
        # Diagnostics remain independent until cleared separately
        self.assertEqual(len(self.store.list_diagnostics()), 1)
        self._assert_learning_data_intact()

    def test_manual_clear_diagnostics_and_http_endpoints(self):
        self._seed_learning_data()
        self._insert_task_at("old-done", status="succeeded", age_days=10.0)
        self._insert_task_at("fresh-done", status="succeeded", age_days=1.0)
        self._insert_task_at("active-run", source_id="sr", status="running", age_days=0.1)
        self._insert_diagnostic_at("old-done", "error", "import_failed", "expired err", age_days=9.0)
        self._insert_diagnostic_at("fresh-done", "warning", "fetch_retry", "recent warn", age_days=1.0)
        self._insert_diagnostic_at("fresh-done", "error", "page_failed", "recent err", age_days=1.0)

        for task in self.store.recover():
            self.imports._history.remember(task)

        originals = (
            import_server.STORE,
            import_server.CHAPTERS,
            import_server.IMPORTS,
            import_server.ROOT,
            import_server.DATA,
        )
        import_server.STORE = self.store
        import_server.CHAPTERS = self.chapters
        import_server.IMPORTS = self.imports
        import_server.ROOT = self.content_root
        import_server.DATA = self.data_dir

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{httpd.server_port}"

        def request_json(method: str, path: str):
            req = Request(base_url + path, method=method)
            with urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))

        try:
            # 1. GET /api/metrics prunes expired records automatically
            status, metrics = request_json("GET", "/api/metrics")
            self.assertEqual(status, 200)
            self.assertEqual(metrics["errors"], 1)
            self.assertEqual(metrics["warnings"], 1)
            self.assertEqual(metrics["tasks"], 2)  # fresh-done + active-run
            self.assertEqual(metrics["retentionDays"], 7)

            # 2. GET /api/diagnostics only returns non-expired records
            status, diags = request_json("GET", "/api/diagnostics")
            self.assertEqual(status, 200)
            self.assertEqual(len(diags), 2)

            # 3. DELETE /api/diagnostics clears all diagnostics and resets metrics errors/warnings
            status, cleared_diag = request_json("DELETE", "/api/diagnostics")
            self.assertEqual(status, 200)
            self.assertEqual(cleared_diag["cleared"], 2)

            status, metrics = request_json("GET", "/api/metrics")
            self.assertEqual(status, 200)
            self.assertEqual(metrics["errors"], 0)
            self.assertEqual(metrics["warnings"], 0)

            status, diags = request_json("GET", "/api/diagnostics")
            self.assertEqual(status, 200)
            self.assertEqual(diags, [])

            # 4. DELETE /api/import/history clears finished tasks, keeps active-run
            status, cleared_tasks = request_json("DELETE", "/api/import/history")
            self.assertEqual(status, 200)
            self.assertEqual(cleared_tasks["cleared"], 1)
            self.assertEqual(cleared_tasks["removedIds"], ["fresh-done"])
            self.assertEqual(cleared_tasks["remaining"], 1)

            status, tasks = request_json("GET", "/api/import")
            self.assertEqual(status, 200)
            self.assertEqual([t["id"] for t in tasks], ["active-run"])

            status, metrics = request_json("GET", "/api/metrics")
            self.assertEqual(status, 200)
            self.assertEqual(metrics["tasks"], 1)

            self._assert_learning_data_intact()
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2)
            (
                import_server.STORE,
                import_server.CHAPTERS,
                import_server.IMPORTS,
                import_server.ROOT,
                import_server.DATA,
            ) = originals


if __name__ == "__main__":
    unittest.main()
