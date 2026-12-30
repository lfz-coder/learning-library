"""Tests for Mainline 3 Module 1: Chapter edit history snapshots & undoable rollback."""
from __future__ import annotations

import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from server.auto_backup import AutoBackupManager
from server.chapters import ChapterConflict, Chapters
from server.mcp_server import McpRuntime, _tool_append_chapter, _tool_update_chapter
from server.models import SourceConfig
from server.search_index import SearchIndex
from server.task_store import TaskStore


class ChapterHistoryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.data = Path(self.tmp.name) / "data"
        self.root.mkdir(parents=True, exist_ok=True)
        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)
        self.search = SearchIndex(self.store, self.chapters, self.root)
        self.store.search_index = self.search
        self.store.save_source(SourceConfig("book-1", "测试教材", "", kind="book"))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_manual_and_mcp_edits_record_history_without_noise(self) -> None:
        created = self.chapters.change("book-1", None, "create", {"title": "第一章", "body": "<p>初版内容</p>"})
        pid = created["id"]
        # Initial create does not create spurious history
        self.assertEqual(len(self.chapters.list_history("book-1", pid)["items"]), 0)

        # No-op save (same title and body) should NOT write history
        self.chapters.change("book-1", pid, "update", {"title": "第一章", "body": "<p>初版内容</p>"})
        self.assertEqual(len(self.chapters.list_history("book-1", pid)["items"]), 0)

        # Reorder should NOT write history
        self.chapters.reorder("book-1", pid, None, [pid])
        self.assertEqual(len(self.chapters.list_history("book-1", pid)["items"]), 0)

        # Real manual edit records previous version
        self.chapters.change("book-1", pid, "update", {"title": "第一章 V2", "body": "<p>第二版内容</p>"}, origin="manual")
        hist = self.chapters.list_history("book-1", pid)["items"]
        self.assertEqual(len(hist), 1)
        self.assertEqual(hist[0]["origin"], "manual")
        self.assertEqual(hist[0]["title"], "第一章")

        # MCP update & append record origin='mcp'
        rt = McpRuntime(self.store, self.chapters, None, self.root, search=self.search)
        _tool_update_chapter(rt, {"source_id": "book-1", "page_id": pid, "content": "MCP 改写内容", "format": "markdown"})
        _tool_append_chapter(rt, {"source_id": "book-1", "page_id": pid, "content": "追加段落", "format": "markdown"})

        hist = self.chapters.list_history("book-1", pid)["items"]
        self.assertEqual(len(hist), 3)
        self.assertEqual(hist[0]["origin"], "mcp")
        self.assertEqual(hist[1]["origin"], "mcp")
        self.assertEqual(hist[2]["origin"], "manual")

        # Catalog exposes historyCount in one query
        pages = self.chapters.list("book-1")["pages"]
        target = next(p for p in pages if p["id"] == pid)
        self.assertEqual(target["historyCount"], 3)

    def test_first_edit_of_imported_chapter_saves_import_baseline(self) -> None:
        src_dir = self.root / "book-1"
        (src_dir / "pages").mkdir(parents=True, exist_ok=True)
        (src_dir / "pages" / "intro.html").write_text("<p>原始导入正文</p>", encoding="utf-8")
        (src_dir / "manifest.json").write_text(
            json.dumps({"pages": [{"id": "intro", "title": "导言", "local_path": "pages/intro.html"}]}, ensure_ascii=False),
            encoding="utf-8",
        )

        # First edit of imported chapter
        self.chapters.change("book-1", "intro", "update", {"title": "导言（已编辑）", "body": "<p>编辑后正文</p>"})
        hist = self.chapters.list_history("book-1", "intro")["items"]
        self.assertEqual(len(hist), 1)
        self.assertEqual(hist[0]["origin"], "import_baseline")
        self.assertEqual(hist[0]["revision"], 0)
        entry = self.chapters.get_history_entry("book-1", "intro", hist[0]["id"])
        self.assertEqual(entry["body"], "<p>原始导入正文</p>")

    def test_restore_history_is_undoable_checks_revision_and_syncs_fts(self) -> None:
        created = self.chapters.change("book-1", None, "create", {"title": "梯度下降", "body": "<p>唯一关键词Alpha</p>"})
        pid = created["id"]
        self.chapters.change("book-1", pid, "update", {"title": "梯度下降 V2", "body": "<p>唯一关键词Beta</p>"})
        hist = self.chapters.list_history("book-1", pid)["items"]
        v1_id = hist[0]["id"]

        # Optimistic lock mismatch raises ChapterConflict
        with self.assertRaises(ChapterConflict):
            self.chapters.restore_history("book-1", pid, v1_id, expected_revision=999)

        # Restore v1 (automatically snapshots current v2 as origin='restore_history')
        res = self.chapters.restore_history("book-1", pid, v1_id, expected_revision=2)
        self.assertEqual(res["title"], "梯度下降")
        self.assertEqual(res["revision"], 3)
        self.assertIn("唯一关键词Alpha", self.chapters.body("book-1", pid)["body"])

        # FTS5 synced to restored content
        hits_alpha = self.search.search("唯一关键词Alpha")["items"]
        hits_beta = self.search.search("唯一关键词Beta")["items"]
        self.assertTrue(any(h["pageId"] == pid for h in hits_alpha))
        self.assertFalse(any(h["pageId"] == pid for h in hits_beta))

        # Undo the rollback itself!
        hist_after = self.chapters.list_history("book-1", pid)["items"]
        self.assertEqual(hist_after[0]["origin"], "restore_history")
        self.chapters.restore_history("book-1", pid, hist_after[0]["id"], expected_revision=3)
        self.assertIn("唯一关键词Beta", self.chapters.body("book-1", pid)["body"])

    def test_history_prunes_to_limit_20_and_purges_on_chapter_delete(self) -> None:
        created = self.chapters.change("book-1", None, "create", {"title": "长史", "body": "<p>v0</p>"})
        pid = created["id"]
        for i in range(1, 26):
            self.chapters.change("book-1", pid, "update", {"title": f"长史 {i}", "body": f"<p>v{i}</p>"})
        hist = self.chapters.list_history("book-1", pid)["items"]
        self.assertEqual(len(hist), Chapters.HISTORY_LIMIT)

        # Soft delete + purge removes history
        self.chapters.change("book-1", pid, "delete", {})
        self.chapters.purge("book-1", pid)
        self.assertEqual(len(self.chapters.list_history("book-1", pid)["items"]), 0)

    def test_delete_single_history_and_clear_all_preserve_current_body_and_isolate_chapters(self) -> None:
        self.store.save_source(SourceConfig("book-2", "另一本书", "", kind="book"))
        ch_a = self.chapters.change("book-1", None, "create", {"title": "章A", "body": "<p>A0</p>"})["id"]
        ch_b = self.chapters.change("book-1", None, "create", {"title": "章B", "body": "<p>B0</p>"})["id"]
        ch_other_src = self.chapters.change("book-2", None, "create", {"title": "他书章", "body": "<p>O0</p>"})["id"]

        self.chapters.change("book-1", ch_a, "update", {"title": "章A v2", "body": "<p>A1</p>"})
        self.chapters.change("book-1", ch_a, "update", {"title": "章A v3", "body": "<p>A2</p>"})
        self.chapters.change("book-1", ch_b, "update", {"title": "章B v2", "body": "<p>B1</p>"})
        self.chapters.change("book-2", ch_other_src, "update", {"title": "他书章 v2", "body": "<p>O1</p>"})

        hist_a = self.chapters.list_history("book-1", ch_a)["items"]
        hist_b = self.chapters.list_history("book-1", ch_b)["items"]
        hist_o = self.chapters.list_history("book-2", ch_other_src)["items"]
        self.assertEqual(len(hist_a), 2)
        self.assertEqual(len(hist_b), 1)
        self.assertEqual(len(hist_o), 1)

        # Cross-chapter and cross-source deletion must be rejected
        with self.assertRaises(LookupError):
            self.chapters.delete_history_entry("book-1", ch_b, hist_a[0]["id"])
        with self.assertRaises(LookupError):
            self.chapters.delete_history_entry("book-2", ch_a, hist_a[0]["id"])
        with self.assertRaises(LookupError):
            self.chapters.delete_history_entry("book-1", ch_a, 999999)
        self.assertEqual(len(self.chapters.list_history("book-1", ch_a)["items"]), 2)

        # Record current body and revision before deletion
        before_page = next(p for p in self.chapters.list("book-1")["pages"] if p["id"] == ch_a)
        before_rev = before_page["revision"]
        before_body = self.chapters.body("book-1", ch_a)["body"]

        # Delete one snapshot from ch_a
        del_res = self.chapters.delete_history_entry("book-1", ch_a, hist_a[0]["id"])
        self.assertEqual(del_res, {"ok": True, "deletedId": hist_a[0]["id"], "historyCount": 1})

        # Current body & revision are untouched
        after_page = next(p for p in self.chapters.list("book-1")["pages"] if p["id"] == ch_a)
        self.assertEqual(after_page["revision"], before_rev)
        self.assertEqual(after_page["historyCount"], 1)
        self.assertEqual(self.chapters.body("book-1", ch_a)["body"], before_body)

        # Clear remaining history for ch_a
        clear_res = self.chapters.clear_history("book-1", ch_a)
        self.assertEqual(clear_res, {"ok": True, "deletedCount": 1, "historyCount": 0})
        self.assertEqual(self.chapters.list_history("book-1", ch_a)["items"], [])

        # Clearing already-empty chapter is idempotent with deletedCount=0
        clear_again = self.chapters.clear_history("book-1", ch_a)
        self.assertEqual(clear_again, {"ok": True, "deletedCount": 0, "historyCount": 0})

        # Current body & revision STILL untouched; other chapters' history intact
        after_clear_page = next(p for p in self.chapters.list("book-1")["pages"] if p["id"] == ch_a)
        self.assertEqual(after_clear_page["revision"], before_rev)
        self.assertEqual(after_clear_page["historyCount"], 0)
        self.assertEqual(self.chapters.body("book-1", ch_a)["body"], before_body)
        self.assertEqual(len(self.chapters.list_history("book-1", ch_b)["items"]), 1)
        self.assertEqual(len(self.chapters.list_history("book-2", ch_other_src)["items"]), 1)


class ChapterHistoryHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        from server import import_server

        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.content_dir = self.base / "content"
        self.data_dir = self.base / "data"
        self.cache_dir = self.base / "cache"
        self.backup_dir = self.base / "backups"
        for d in (self.content_dir, self.data_dir, self.cache_dir, self.backup_dir):
            d.mkdir(parents=True, exist_ok=True)

        self._orig = (
            import_server.STORE,
            import_server.ROOT,
            import_server.DATA,
            import_server.CHAPTERS,
            import_server.SEARCH,
            import_server.AUTO_BACKUP,
        )
        prefs_path = self.cache_dir / "local-prefs.json"
        self.store = TaskStore(
            self.data_dir / "tasks.sqlite",
            content_root=self.content_dir,
            local_prefs_path=prefs_path,
        )
        self.chapters = Chapters(self.store, self.content_dir)
        self.search = SearchIndex(self.store, self.chapters, self.content_dir)
        self.store.search_index = self.search
        self.store.save_source(SourceConfig("book-http", "HTTP测试书", "", kind="book"))

        self.auto_backup = AutoBackupManager(
            self.store,
            None,
            search_index=self.search,
            local_prefs_path=prefs_path,
            default_backup_dir=self.backup_dir,
            debounce_seconds=60.0,
        )
        self.dirty_reasons: list[str] = []
        orig_mark_dirty = self.auto_backup.mark_dirty

        def _spy_mark_dirty(reason: str = "mutation") -> None:
            self.dirty_reasons.append(reason)
            orig_mark_dirty(reason)

        self.auto_backup.mark_dirty = _spy_mark_dirty  # type: ignore[method-assign]

        import_server.STORE = self.store
        import_server.ROOT = self.content_dir
        import_server.DATA = self.data_dir
        import_server.CHAPTERS = self.chapters
        import_server.SEARCH = self.search
        import_server.AUTO_BACKUP = self.auto_backup

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        from server import import_server

        self.server.shutdown()
        self.server.server_close()
        (
            import_server.STORE,
            import_server.ROOT,
            import_server.DATA,
            import_server.CHAPTERS,
            import_server.SEARCH,
            import_server.AUTO_BACKUP,
        ) = self._orig
        self.tmp.cleanup()

    def _req(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        url = f"http://127.0.0.1:{self.port}{path}"
        raw = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        req = urllib.request.Request(url, data=raw, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_http_delete_single_clear_all_readonly_403_and_backup_dirty(self) -> None:
        pid_a = self.chapters.change("book-http", None, "create", {"title": "章1", "body": "<p>v0</p>"})["id"]
        pid_b = self.chapters.change("book-http", None, "create", {"title": "章2", "body": "<p>b0</p>"})["id"]
        self.chapters.change("book-http", pid_a, "update", {"title": "章1 v1", "body": "<p>v1</p>"})
        self.chapters.change("book-http", pid_a, "update", {"title": "章1 v2", "body": "<p>v2</p>"})
        self.chapters.change("book-http", pid_a, "update", {"title": "章1 v3", "body": "<p>v3</p>"})
        self.chapters.change("book-http", pid_b, "update", {"title": "章2 v1", "body": "<p>b1</p>"})

        hist_a = self.chapters.list_history("book-http", pid_a)["items"]
        self.assertEqual(len(hist_a), 3)
        self.dirty_reasons.clear()

        # 1. Read-only mode blocks both DELETE single and DELETE all with HTTP 403
        orig_ro = os.environ.get("LEARNING_READ_ONLY")
        os.environ["LEARNING_READ_ONLY"] = "1"
        try:
            st_single, _ = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history/{hist_a[0]['id']}")
            st_clear, _ = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history")
            self.assertEqual(st_single, 403)
            self.assertEqual(st_clear, 403)
            self.assertEqual(len(self.chapters.list_history("book-http", pid_a)["items"]), 3)
            self.assertEqual(self.dirty_reasons, [])
        finally:
            if orig_ro is None:
                os.environ.pop("LEARNING_READ_ONLY", None)
            else:
                os.environ["LEARNING_READ_ONLY"] = orig_ro

        # 2. Cross-chapter delete -> 404, does not mark dirty
        st_cross, _ = self._req("DELETE", f"/api/library/book-http/chapters/{pid_b}/history/{hist_a[0]['id']}")
        self.assertEqual(st_cross, 404)
        self.assertEqual(self.dirty_reasons, [])

        # 3. Invalid ID -> 400; missing ID -> 404
        st_bad, _ = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history/not-a-number")
        self.assertEqual(st_bad, 400)
        st_missing, _ = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history/999999")
        self.assertEqual(st_missing, 404)
        self.assertEqual(self.dirty_reasons, [])

        # 4. Valid single delete -> 200, triggers delete_chapter_history, leaves body & revision unchanged
        rev_before = next(p for p in self.chapters.list("book-http")["pages"] if p["id"] == pid_a)["revision"]
        st_del, payload_del = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history/{hist_a[0]['id']}")
        self.assertEqual(st_del, 200)
        self.assertEqual(payload_del, {"ok": True, "deletedId": hist_a[0]["id"], "historyCount": 2})
        self.assertEqual(self.dirty_reasons, ["delete_chapter_history"])
        self.assertEqual(self.chapters.body("book-http", pid_a)["body"], "<p>v3</p>")
        self.assertEqual(
            next(p for p in self.chapters.list("book-http")["pages"] if p["id"] == pid_a)["revision"],
            rev_before,
        )

        # 5. Clear all remaining 2 snapshots -> 200, triggers clear_chapter_history
        self.dirty_reasons.clear()
        st_clr, payload_clr = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history")
        self.assertEqual(st_clr, 200)
        self.assertEqual(payload_clr, {"ok": True, "deletedCount": 2, "historyCount": 0})
        self.assertEqual(self.dirty_reasons, ["clear_chapter_history"])
        self.assertEqual(self.chapters.body("book-http", pid_a)["body"], "<p>v3</p>")
        self.assertEqual(
            next(p for p in self.chapters.list("book-http")["pages"] if p["id"] == pid_a)["revision"],
            rev_before,
        )
        # Other chapter's history untouched
        self.assertEqual(len(self.chapters.list_history("book-http", pid_b)["items"]), 1)

        # 6. Clearing again when already empty -> deletedCount=0, MUST NOT mark dirty
        self.dirty_reasons.clear()
        st_clr2, payload_clr2 = self._req("DELETE", f"/api/library/book-http/chapters/{pid_a}/history")
        self.assertEqual(st_clr2, 200)
        self.assertEqual(payload_clr2, {"ok": True, "deletedCount": 0, "historyCount": 0})
        self.assertEqual(self.dirty_reasons, [])


if __name__ == "__main__":
    unittest.main()
