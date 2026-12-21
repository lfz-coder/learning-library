"""Tests for Mainline 3 Module 1: Chapter edit history snapshots & undoable rollback."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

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


if __name__ == "__main__":
    unittest.main()
