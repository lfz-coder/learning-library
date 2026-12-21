import json
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from server import import_server
from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.mcp_server import McpRuntime, handle_mcp_jsonrpc
from server.models import SourceConfig
from server.search_index import SearchIndex
from server.task_store import NoteConflict, TaskStore


class Mainline2BackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.root.mkdir(parents=True, exist_ok=True)
        self.db_path = Path(self.tmp.name) / "tasks.sqlite"
        self.store = TaskStore(self.db_path)
        self.chapters = Chapters(self.store, self.root)
        self.search = SearchIndex(self.store, self.chapters, self.root)
        self.store.search_index = self.search
        self.imports = ImportQueue(self.store, self.root, workers=1, manual_login=True)

        # Create a source with imported manifest pages (including numbered 1 / 1.1 / 1.2 / 2)
        self.source_id = "ml-book"
        self.store.save_source(SourceConfig(self.source_id, "机器学习精讲", "", kind="book"))
        src_dir = self.root / self.source_id
        src_dir.mkdir(parents=True, exist_ok=True)
        (src_dir / "ch1.html").write_text("<p>第一章导入正文内容</p>", encoding="utf-8")
        (src_dir / "ch1_1.html").write_text("<p>1.1 节导入正文内容</p>", encoding="utf-8")
        (src_dir / "ch1_2.html").write_text("<p>1.2 节导入正文内容</p>", encoding="utf-8")
        (src_dir / "ch2.html").write_text("<p>第二章导入正文内容</p>", encoding="utf-8")
        (src_dir / "manifest.json").write_text(
            json.dumps(
                {
                    "pages": [
                        {"id": "p-1", "title": "1 预备知识", "order": 1, "localPath": "ch1.html", "parentId": None},
                        {"id": "p-1-1", "title": "1.1 数据操作", "order": 2, "localPath": "ch1_1.html", "parentId": None},
                        {"id": "p-1-2", "title": "1.2 线性代数", "order": 3, "localPath": "ch1_2.html", "parentId": None},
                        {"id": "p-2", "title": "2 线性回归", "order": 4, "localPath": "ch2.html", "parentId": None},
                    ]
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        self.search.rebuild_all()

        self.patches = [
            mock.patch.object(import_server, "ROOT", self.root),
            mock.patch.object(import_server, "STORE", self.store),
            mock.patch.object(import_server, "CHAPTERS", self.chapters),
            mock.patch.object(import_server, "IMPORTS", self.imports),
            mock.patch.object(import_server, "SEARCH", self.search),
        ]
        for p in self.patches:
            p.start()

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.httpd.server_port
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=3)
        for p in reversed(self.patches):
            p.stop()
        self.tmp.cleanup()

    def request_json(self, method: str, path: str, body=None):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = Request(f"http://127.0.0.1:{self.port}{path}", data=data, headers=headers, method=method)
        try:
            with urlopen(req) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else None)
        except HTTPError as err:
            raw = err.read()
            return err.code, (json.loads(raw) if raw else None)

    def test_note_reanchor_conflict_returns_409_and_preserves_both_notes(self):
        anchor_a = {"start": 0, "exact": "段落甲", "prefix": "", "suffix": "后缀甲"}
        anchor_b = {"start": 10, "exact": "段落乙", "prefix": "前缀乙", "suffix": ""}

        st_a, note_a = self.request_json(
            "POST",
            "/api/notes",
            {
                "note": {
                    "id": "note-a",
                    "source_id": self.source_id,
                    "page_id": "p-1",
                    "page_title": "1 预备知识",
                    "quote": "段落甲",
                    "content": "批注A内容",
                    "anchor": anchor_a,
                }
            },
        )
        self.assertEqual(st_a, 201)

        st_b, note_b = self.request_json(
            "POST",
            "/api/notes",
            {
                "note": {
                    "id": "note-b",
                    "source_id": self.source_id,
                    "page_id": "p-1",
                    "page_title": "1 预备知识",
                    "quote": "段落乙",
                    "content": "批注B内容",
                    "anchor": anchor_b,
                }
            },
        )
        self.assertEqual(st_b, 201)

        # Updating note-a to collide with note-b's anchor must return 409 and NOT overwrite note-b
        st_conflict, err_body = self.request_json(
            "PUT",
            "/api/notes/note-a",
            {"anchor": anchor_b, "quote": "段落乙"},
        )
        self.assertEqual(st_conflict, 409)
        self.assertIn("已存在其他批注", err_body["error"])

        # Verify both notes remain intact
        got_a = self.store.get_note("note-a")
        got_b = self.store.get_note("note-b")
        self.assertEqual(got_a["content"], "批注A内容")
        self.assertEqual(got_a["anchor"], anchor_a)
        self.assertEqual(got_b["content"], "批注B内容")
        self.assertEqual(got_b["anchor"], anchor_b)

        # MCP update_annotation also surfaces conflict cleanly without clobbering note-b
        rt = McpRuntime(self.store, self.chapters, self.imports, self.root, search=self.search)
        rpc_status, rpc_resp = handle_mcp_jsonrpc(
            rt,
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {
                    "name": "update_annotation",
                    "arguments": {"annotation_id": "note-a", "anchor": anchor_b, "quote": "段落乙"},
                },
            },
        )
        self.assertEqual(rpc_status, 200)
        self.assertTrue(rpc_resp["result"]["isError"])
        self.assertEqual(self.store.get_note("note-b")["content"], "批注B内容")

        # Updating note-a to a non-colliding anchor succeeds and refreshes FTS5 index
        anchor_c = {"start": 20, "exact": "全新重绑选区", "prefix": "前", "suffix": "后"}
        st_ok, updated = self.request_json(
            "PUT",
            "/api/notes/note-a",
            {"anchor": anchor_c, "quote": "全新重绑选区"},
        )
        self.assertEqual(st_ok, 200)
        self.assertEqual(updated["anchor"], anchor_c)
        self.assertEqual(updated["quote"], "全新重绑选区")
        hits = self.search.search("全新重绑选区", types="note", source_id=self.source_id)
        self.assertEqual(hits["total"], 1)
        self.assertEqual(hits["items"][0]["itemId"], "note-a")

    def test_reorder_first_middle_end_cross_parent_and_lossless_imported_body(self):
        # 1. Move p-2 to FIRST position among top-level chapters
        status, res = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-2", "parentId": None, "siblingIds": ["p-2", "p-1"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(res["id"], "p-2")

        listed = self.chapters.list(self.source_id)["pages"]
        p2 = next(p for p in listed if p["id"] == "p-2")
        p1 = next(p for p in listed if p["id"] == "p-1")
        self.assertLess(p2["order"], p1["order"])
        # Imported chapter body must stay NULL -> edited=False
        self.assertFalse(p2.get("edited", False))
        self.assertFalse(p1.get("edited", False))
        with self.assertRaises(LookupError):
            self.chapters.body(self.source_id, "p-2")

        # 2. Drag numbered chapter 1.1 to top-level explicitly -> explicitParent must be True
        status2, _ = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-1-1", "parentId": None, "siblingIds": ["p-2", "p-1-1", "p-1"]},
        )
        self.assertEqual(status2, 200)
        listed2 = self.chapters.list(self.source_id)["pages"]
        p11 = next(p for p in listed2 if p["id"] == "p-1-1")
        self.assertIsNone(p11["parentId"])
        self.assertTrue(p11.get("explicitParent"))
        self.assertFalse(p11.get("edited", False))

        # 3. Move p-1-2 inside p-2 and verify search_docs.parent_id sync for chapter + note + page_note
        self.store.save_note(
            {
                "id": "note-p12",
                "source_id": self.source_id,
                "page_id": "p-1-2",
                "page_title": "1.2 线性代数",
                "quote": "线性代数",
                "content": "重点",
            }
        )
        self.chapters.reading_state(self.source_id, "p-1-2", {"note": "线性代数学习笔记"})
        status3, _ = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-1-2", "parentId": "p-2", "siblingIds": ["p-1-2"]},
        )
        self.assertEqual(status3, 200)
        with self.store.db() as conn:
            doc_parents = {
                row["doc_type"]: row["parent_id"]
                for row in conn.execute(
                    "SELECT doc_type, parent_id FROM search_docs WHERE source_id=? AND page_id=?",
                    (self.source_id, "p-1-2"),
                ).fetchall()
            }
        self.assertEqual(doc_parents.get("chapter"), "p-2")
        self.assertEqual(doc_parents.get("note"), "p-2")
        self.assertEqual(doc_parents.get("page_note"), "p-2")

        # 4. Cycle rejection: cannot move p-2 into its own child p-1-2 or into itself
        st_self, _ = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-2", "parentId": "p-2", "siblingIds": ["p-2"]},
        )
        self.assertEqual(st_self, 400)
        st_cycle, _ = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-2", "parentId": "p-1-2", "siblingIds": ["p-2"]},
        )
        self.assertEqual(st_cycle, 400)
        # Sibling ancestor cycle rejection: siblingIds containing root ancestor p-2 under its child p-1-2 must return 400
        st_sib_cycle, _ = self.request_json(
            "PUT",
            f"/api/library/{self.source_id}/chapters/reorder",
            {"pageId": "p-1-1", "parentId": "p-1-2", "siblingIds": ["p-2", "p-1-1"]},
        )
        self.assertEqual(st_sib_cycle, 400)
        p2_after = next(p for p in self.chapters.list(self.source_id)["pages"] if p["id"] == "p-2")
        self.assertIsNone(p2_after["parentId"])

        # 5. Backup & restore preserves explicit_parent
        st_bak, backup = self.request_json("GET", "/api/backup")
        self.assertEqual(st_bak, 200)
        edit_11 = next(ch for ch in backup["chapterEdits"] if ch["id"] == "p-1-1")
        self.assertEqual(edit_11["explicit_parent"], 1)

        with self.store.db() as conn:
            conn.execute("UPDATE chapter_edits SET explicit_parent=0 WHERE id='p-1-1'")
        st_restore, _ = self.request_json("POST", "/api/backup/restore", backup)
        self.assertEqual(st_restore, 200)
        restored_11 = next(p for p in self.chapters.list(self.source_id)["pages"] if p["id"] == "p-1-1")
        self.assertTrue(restored_11.get("explicitParent"))


if __name__ == "__main__":
    unittest.main()
