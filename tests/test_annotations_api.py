import json
import sqlite3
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
from server.models import SourceConfig
from server.task_store import TaskStore


class AnnotationBackendTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "content"
        self.root.mkdir(parents=True, exist_ok=True)
        self.db_path = Path(self.tmp.name) / "tasks.sqlite"
        self.store = TaskStore(self.db_path)
        self.chapters = Chapters(self.store, self.root)
        self.imports = ImportQueue(self.store, self.root, workers=1, manual_login=True)
        self.store.save_source(SourceConfig("book-1", "测试书籍", "", kind="book"))
        self.ch1 = self.chapters.change("book-1", None, "create", {"title": "第一章", "body": "正文一"})["id"]
        self.ch2 = self.chapters.change("book-1", None, "create", {"title": "第二章", "body": "正文二"})["id"]

        self.patches = [
            mock.patch.object(import_server, "ROOT", self.root),
            mock.patch.object(import_server, "STORE", self.store),
            mock.patch.object(import_server, "CHAPTERS", self.chapters),
            mock.patch.object(import_server, "IMPORTS", self.imports),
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

    def test_legacy_schema_migration_sets_defaults_idempotently(self):
        legacy_path = Path(self.tmp.name) / "legacy.sqlite"
        conn = sqlite3.connect(legacy_path)
        conn.executescript(
            """
            CREATE TABLE notes (
                id TEXT PRIMARY KEY,
                source_id TEXT NOT NULL,
                page_id TEXT NOT NULL,
                page_title TEXT NOT NULL,
                quote TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE reading_states (
                source_id TEXT NOT NULL,
                page_id TEXT NOT NULL,
                note TEXT NOT NULL DEFAULT '',
                progress INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY(source_id, page_id)
            );
            INSERT INTO notes VALUES ('legacy-1', 'book-1', 'p1', '旧章', '旧引用', '旧内容', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            INSERT INTO reading_states VALUES ('book-1', 'p1', '旧笔记', 40);
            """
        )
        conn.commit()
        conn.close()

        # Re-opening twice verifies idempotency
        store = TaskStore(legacy_path)
        store = TaskStore(legacy_path)
        notes = store.list_notes("book-1", "p1")
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["color"], "amber")
        self.assertEqual(notes[0]["style"], "highlight")
        self.assertEqual(notes[0]["tags"], [])
        self.assertIs(notes[0]["cloze"], False)

        with store.db() as c:
            row = c.execute("SELECT bookmarked, review_flag FROM reading_states WHERE source_id='book-1' AND page_id='p1'").fetchone()
            self.assertEqual((row["bookmarked"], row["review_flag"]), (0, 0))

    def test_notes_crud_pure_highlight_and_source_query(self):
        # Create pure highlight (empty content) on chapter 1
        status, created1 = self.request_json(
            "POST",
            "/api/notes",
            {
                "note": {
                    "id": "n-1",
                    "source_id": "book-1",
                    "page_id": self.ch1,
                    "page_title": "第一章",
                    "quote": "梯度下降",
                    "content": "",
                    "color": "sky",
                    "style": "wavy",
                    "tags": ["公式", "重点", "公式"],
                    "cloze": True,
                    "anchor": {"start": 0, "exact": "梯度下降", "prefix": "", "suffix": ""},
                }
            },
        )
        self.assertEqual(status, 201)
        self.assertEqual(created1["content"], "")
        self.assertEqual(created1["color"], "sky")
        self.assertEqual(created1["style"], "wavy")
        self.assertEqual(created1["tags"], ["公式", "重点"])
        self.assertIs(created1["cloze"], True)

        # Create sticky note on chapter 2
        status, created2 = self.request_json(
            "POST",
            "/api/notes",
            {
                "note": {
                    "id": "n-2",
                    "source_id": "book-1",
                    "page_id": self.ch2,
                    "page_title": "第二章",
                    "quote": "反向传播",
                    "content": "链式法则推导",
                    "color": "rose",
                    "style": "underline",
                    "tags": ["易错"],
                }
            },
        )
        self.assertEqual(status, 201)

        # PUT update color/style/tags/cloze
        status, updated = self.request_json(
            "PUT",
            "/api/notes/n-1",
            {"color": "sage", "style": "underline", "tags": ["重点", "待推导"], "cloze": False},
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["color"], "sage")
        self.assertEqual(updated["style"], "underline")
        self.assertEqual(updated["tags"], ["重点", "待推导"])
        self.assertIs(updated["cloze"], False)

        # Invalid color rejected
        status, _ = self.request_json("PUT", "/api/notes/n-1", {"color": "neon"})
        self.assertEqual(status, 400)

        # Cross-chapter query: all notes in source
        status, all_notes = self.request_json("GET", "/api/sources/book-1/notes")
        self.assertEqual(status, 200)
        self.assertEqual({n["id"] for n in all_notes}, {"n-1", "n-2"})

        # Filtered cross-chapter queries
        status, rose_notes = self.request_json("GET", "/api/sources/book-1/notes?color=rose")
        self.assertEqual(status, 200)
        self.assertEqual([n["id"] for n in rose_notes], ["n-2"])

        status, tag_notes = self.request_json("GET", "/api/sources/book-1/notes?tag=%E5%BE%85%E6%8E%A8%E5%AF%BC")
        self.assertEqual(status, 200)
        self.assertEqual([n["id"] for n in tag_notes], ["n-1"])

        # DELETE note
        status, _ = self.request_json("DELETE", "/api/notes/n-2")
        self.assertEqual(status, 204)
        status, remaining = self.request_json("GET", "/api/sources/book-1/notes")
        self.assertEqual([n["id"] for n in remaining], ["n-1"])

    def test_reading_state_flags_and_backup_restore_compatibility(self):
        # Set reading state with bookmarked & review_flag
        status, state_res = self.request_json(
            "PUT",
            f"/api/library/book-1/chapters/{self.ch1}/state",
            {"note": "> 引用内容", "progress": 50, "bookmarked": True, "review_flag": True},
        )
        self.assertEqual(status, 200)
        empty_plan_summary = {
            "total": 0,
            "done": 0,
            "totalWeight": 0,
            "doneWeight": 0,
            "withEvidenceCount": 0,
            "byPriority": {
                "core": {"total": 0, "done": 0},
                "important": {"total": 0, "done": 0},
                "optional": {"total": 0, "done": 0},
            },
        }
        self.assertEqual(
            state_res["state"],
            {
                "note": "> 引用内容",
                "progress": 50,
                "bookmarked": True,
                "review_flag": True,
                "plan": [],
                "planSummary": empty_plan_summary,
            },
        )

        # Create rich note
        status, _ = self.request_json(
            "POST",
            "/api/notes",
            {
                "note": {
                    "id": "n-bk",
                    "source_id": "book-1",
                    "page_id": self.ch1,
                    "page_title": "第一章",
                    "quote": "核心公式",
                    "content": "",
                    "color": "sky",
                    "style": "wavy",
                    "tags": ["公式", "面试高频"],
                    "cloze": True,
                }
            },
        )
        self.assertEqual(status, 201)

        # Export backup
        status, backup = self.request_json("GET", "/api/backup")
        self.assertEqual(status, 200)

        # Clear tables and restore from new backup
        with self.store.db() as conn:
            conn.execute("DELETE FROM notes")
            conn.execute("DELETE FROM reading_states")

        status, restored = self.request_json("POST", "/api/backup/restore", backup)
        self.assertEqual(status, 200)
        self.assertGreaterEqual(restored["restored"]["notes"], 1)

        notes = self.store.list_notes("book-1", self.ch1)
        self.assertEqual(notes[0]["color"], "sky")
        self.assertEqual(notes[0]["style"], "wavy")
        self.assertEqual(notes[0]["tags"], ["公式", "面试高频"])
        self.assertIs(notes[0]["cloze"], True)

        state = self.chapters.reading_state("book-1", self.ch1)["state"]
        self.assertIs(state["bookmarked"], True)
        self.assertIs(state["review_flag"], True)

        # Restore legacy backup without new fields
        legacy_backup = {
            "readingStates": [{"source_id": "book-1", "page_id": self.ch2, "note": "旧学习笔记", "progress": 25}],
            "notes": [
                {
                    "id": "n-legacy-bk",
                    "source_id": "book-1",
                    "page_id": self.ch2,
                    "page_title": "第二章",
                    "quote": "旧引用",
                    "content": "旧内容",
                }
            ],
        }
        status, _ = self.request_json("POST", "/api/backup/restore", legacy_backup)
        self.assertEqual(status, 200)
        legacy_notes = self.store.list_notes("book-1", self.ch2)
        self.assertEqual(legacy_notes[0]["color"], "amber")
        self.assertEqual(legacy_notes[0]["style"], "highlight")
        self.assertEqual(legacy_notes[0]["tags"], [])
        self.assertIs(legacy_notes[0]["cloze"], False)
        legacy_state = self.chapters.reading_state("book-1", self.ch2)["state"]
        self.assertEqual(
            legacy_state,
            {
                "note": "旧学习笔记",
                "progress": 25,
                "bookmarked": False,
                "review_flag": False,
                "plan": [],
                "planSummary": empty_plan_summary,
            },
        )

    def test_list_source_reading_states_endpoint(self):
        # Initially empty
        status, empty_res = self.request_json("GET", "/api/sources/book-1/states")
        self.assertEqual(status, 200)
        self.assertEqual(empty_res, {"states": []})

        # Bookmark chapter 1 and flag chapter 2 for review
        status, _ = self.request_json(
            "PUT",
            f"/api/library/book-1/chapters/{self.ch1}/state",
            {"bookmarked": True},
        )
        self.assertEqual(status, 200)
        status, _ = self.request_json(
            "PUT",
            f"/api/library/book-1/chapters/{self.ch2}/state",
            {"review_flag": True, "progress": 60},
        )
        self.assertEqual(status, 200)

        status, res = self.request_json("GET", "/api/sources/book-1/states")
        self.assertEqual(status, 200)
        by_page = {item["pageId"]: item for item in res["states"]}
        empty_plan_summary = {
            "total": 0,
            "done": 0,
            "totalWeight": 0,
            "doneWeight": 0,
            "withEvidenceCount": 0,
            "byPriority": {
                "core": {"total": 0, "done": 0},
                "important": {"total": 0, "done": 0},
                "optional": {"total": 0, "done": 0},
            },
        }
        self.assertEqual(
            by_page[self.ch1],
            {
                "pageId": self.ch1,
                "note": "",
                "progress": 0,
                "bookmarked": True,
                "review_flag": False,
                "plan": [],
                "planSummary": empty_plan_summary,
            },
        )
        self.assertEqual(
            by_page[self.ch2],
            {
                "pageId": self.ch2,
                "note": "",
                "progress": 60,
                "bookmarked": False,
                "review_flag": True,
                "plan": [],
                "planSummary": empty_plan_summary,
            },
        )

        # Unknown source returns 404
        status, _ = self.request_json("GET", "/api/sources/nonexistent/states")
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()
