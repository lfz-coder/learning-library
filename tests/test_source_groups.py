import http.client
import json
import sqlite3
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from server import import_server
from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.models import SourceConfig
from server.task_store import TaskStore


class SourceGroupsStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = Path(self.tmp.name) / "tasks.sqlite"
        self.store = TaskStore(self.db_path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_legacy_database_migration_preserves_sources(self):
        legacy_path = Path(self.tmp.name) / "legacy.sqlite"
        conn = sqlite3.connect(legacy_path)
        conn.executescript(
            """
            CREATE TABLE sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
            CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """
        )
        legacy_source = {
            "id": "legacy-book",
            "name": "旧版资料",
            "homepage": "https://example.com/legacy",
            "description": "升级前已有资料",
            "kind": "book",
        }
        conn.execute(
            "INSERT INTO sources(id, payload, created_at, updated_at) VALUES(?,?,?,?)",
            ("legacy-book", json.dumps(legacy_source, ensure_ascii=False), "2025-01-01T00:00:00Z", "2025-01-01T00:00:00Z"),
        )
        conn.execute("INSERT INTO app_meta(key, value) VALUES('seeded_default_source', '1')")
        conn.commit()
        conn.close()

        migrated = TaskStore(legacy_path)
        sources = migrated.list_sources()
        self.assertEqual(len(sources), 1)
        self.assertEqual(sources[0]["id"], "legacy-book")
        self.assertEqual(sources[0]["name"], "旧版资料")
        self.assertIsNone(sources[0]["groupId"])
        self.assertFalse(sources[0]["pinned"])
        self.assertEqual(migrated.list_source_groups(), [])

    def test_group_crud_and_validation(self):
        g1 = self.store.create_source_group("  深度学习  ")
        self.assertEqual(g1["name"], "深度学习")
        self.assertEqual(g1["sortOrder"], 0)
        g2 = self.store.create_source_group("系统工程")
        self.assertEqual(g2["sortOrder"], 1)

        listed = self.store.list_source_groups()
        self.assertEqual([g["name"] for g in listed], ["深度学习", "系统工程"])

        with self.assertRaises(ValueError):
            self.store.create_source_group("   ")
        with self.assertRaises(ValueError):
            self.store.create_source_group("深度学习")
        with self.assertRaises(ValueError):
            self.store.create_source_group("a" * 41)

        renamed = self.store.update_source_group(g1["id"], name="AI 基础")
        self.assertEqual(renamed["name"], "AI 基础")
        with self.assertRaises(ValueError):
            self.store.update_source_group(g1["id"], name="系统工程")
        with self.assertRaises(LookupError):
            self.store.update_source_group("group-missing", name="其他")

    def test_delete_group_keeps_sources_and_returns_them_to_ungrouped(self):
        self.store.save_source(SourceConfig("book-a", "书 A", "https://example.com/a", kind="book"))
        self.store.save_source(SourceConfig("book-b", "书 B", "https://example.com/b", kind="book"))
        shelf = self.store.create_source_group("核心书架")

        self.store.set_source_group("book-a", shelf["id"])
        self.store.set_source_group("book-b", shelf["id"])
        self.store.set_source_pinned("book-a", True)

        result = self.store.delete_source_group(shelf["id"])
        self.assertEqual(result, {"id": shelf["id"], "ungroupedCount": 2})
        self.assertEqual(self.store.list_source_groups(), [])

        book_a = self.store.get_source("book-a")
        book_b = self.store.get_source("book-b")
        self.assertIsNotNone(book_a)
        self.assertIsNotNone(book_b)
        self.assertIsNone(book_a["groupId"])
        self.assertIsNone(book_b["groupId"])
        # Pinning is independent of shelf membership and stays intact.
        self.assertTrue(book_a["pinned"])
        self.assertFalse(book_b["pinned"])

    def test_pin_and_group_assignment_survive_source_edit(self):
        self.store.save_source(SourceConfig("book-1", "原书名", "https://example.com/1", kind="book"))
        shelf = self.store.create_source_group("算法")

        pinned = self.store.set_source_pinned("book-1", True)
        self.assertTrue(pinned["pinned"])
        self.assertTrue(pinned.get("pinnedAt"))

        moved = self.store.set_source_group("book-1", shelf["id"])
        self.assertEqual(moved["groupId"], shelf["id"])
        self.assertTrue(moved["pinned"])

        # Editing source metadata via save_source must not erase group_id or pinned.
        self.store.save_source(SourceConfig("book-1", "新书名", "https://example.com/1", description="简介", kind="book"))
        reloaded = self.store.get_source("book-1")
        self.assertEqual(reloaded["name"], "新书名")
        self.assertEqual(reloaded["groupId"], shelf["id"])
        self.assertTrue(reloaded["pinned"])

        # Remove from group and unpin
        ungrouped = self.store.set_source_group("book-1", None)
        self.assertIsNone(ungrouped["groupId"])
        unpinned = self.store.set_source_pinned("book-1", False)
        self.assertFalse(unpinned["pinned"])
        self.assertNotIn("pinnedAt", unpinned)

    def test_pin_and_group_validation_errors(self):
        with self.assertRaises(LookupError):
            self.store.set_source_pinned("missing", True)
        with self.assertRaises(ValueError):
            self.store.set_source_pinned("d2l-zh", "yes")
        with self.assertRaises(LookupError):
            self.store.set_source_group("d2l-zh", "group-missing")
        self.store.set_archived("d2l-zh", True)
        with self.assertRaises(LookupError):
            self.store.set_source_pinned("d2l-zh", True)
        with self.assertRaises(LookupError):
            self.store.set_source_group("d2l-zh", None)


class SourceGroupsApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.content_dir = root / "content"
        self.content_dir.mkdir()
        self.store = TaskStore(root / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.content_dir)
        self.imports = ImportQueue(self.store, self.content_dir, workers=1, manual_login=False)
        self.patches = [
            patch.object(import_server, "STORE", self.store),
            patch.object(import_server, "CHAPTERS", self.chapters),
            patch.object(import_server, "IMPORTS", self.imports),
            patch.object(import_server, "ROOT", self.content_dir),
        ]
        for p in self.patches:
            p.start()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def request_json(self, method: str, path: str, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {}
        payload = None
        if body is not None:
            payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read().decode("utf-8")
        conn.close()
        return resp.status, json.loads(raw) if raw else None

    def test_full_http_lifecycle_and_backup_roundtrip(self):
        status, groups = self.request_json("GET", "/api/source-groups")
        self.assertEqual(status, 200)
        self.assertEqual(groups, [])

        # Create shelf
        status, shelf = self.request_json("POST", "/api/source-groups", {"name": "数学基础"})
        self.assertEqual(status, 201)
        shelf_id = shelf["id"]

        # Rename shelf
        status, renamed = self.request_json("PUT", f"/api/source-groups/{shelf_id}", {"name": "机器学习"})
        self.assertEqual(status, 200)
        self.assertEqual(renamed["name"], "机器学习")

        # Assign d2l-zh to shelf & pin it
        status, grouped = self.request_json("PUT", "/api/sources/d2l-zh/group", {"groupId": shelf_id})
        self.assertEqual(status, 200)
        self.assertEqual(grouped["groupId"], shelf_id)

        status, pinned = self.request_json("PUT", "/api/sources/d2l-zh/pin", {"pinned": True})
        self.assertEqual(status, 200)
        self.assertTrue(pinned["pinned"])
        self.assertEqual(pinned["groupId"], shelf_id)

        # GET /api/sources returns groupId and pinned
        status, sources = self.request_json("GET", "/api/sources")
        self.assertEqual(status, 200)
        d2l = next(s for s in sources if s["id"] == "d2l-zh")
        self.assertEqual(d2l["groupId"], shelf_id)
        self.assertTrue(d2l["pinned"])

        # Backup includes sourceGroups + source groupId & pinned
        status, backup = self.request_json("GET", "/api/backup")
        self.assertEqual(status, 200)
        self.assertEqual(len(backup["sourceGroups"]), 1)
        self.assertEqual(backup["sourceGroups"][0]["id"], shelf_id)
        self.assertEqual(backup["sources"][0]["groupId"], shelf_id)
        self.assertTrue(backup["sources"][0]["pinned"])

        # Delete shelf -> d2l-zh stays, groupId becomes None
        status, deleted = self.request_json("DELETE", f"/api/source-groups/{shelf_id}")
        self.assertEqual(status, 200)
        self.assertEqual(deleted["ungroupedCount"], 1)
        status, sources_after = self.request_json("GET", "/api/sources")
        self.assertEqual(status, 200)
        d2l_after = next(s for s in sources_after if s["id"] == "d2l-zh")
        self.assertIsNone(d2l_after["groupId"])
        self.assertTrue(d2l_after["pinned"])

        # Restore backup -> shelf and groupId restored
        status, restored = self.request_json("POST", "/api/backup/restore", backup)
        self.assertEqual(status, 200)
        self.assertEqual(restored["restored"]["groups"], 1)
        status, groups_restored = self.request_json("GET", "/api/source-groups")
        self.assertEqual(len(groups_restored), 1)
        self.assertEqual(groups_restored[0]["name"], "机器学习")
        status, sources_restored = self.request_json("GET", "/api/sources")
        self.assertEqual(sources_restored[0]["groupId"], shelf_id)
        self.assertTrue(sources_restored[0]["pinned"])

    def test_post_source_invalid_group_does_not_create_orphan(self):
        status, err = self.request_json(
            "POST",
            "/api/sources",
            {
                "source": {
                    "id": "orphan-check",
                    "name": "Orphan Check",
                    "homepage": "",
                    "kind": "book",
                    "groupId": "group-does-not-exist",
                }
            },
        )
        self.assertEqual(status, 404)
        self.assertIn("不存在", err.get("error", ""))
        self.assertIsNone(self.store.get_source("orphan-check"))

    def test_http_hardening_media_pages_and_diagnostics_put(self):
        import base64

        # POST /api/media rejects HTML upload with 415
        html_b64 = base64.b64encode(b"<script>alert(1)</script>").decode("ascii")
        status, _ = self.request_json(
            "POST",
            "/api/media",
            {"data": f"data:text/html;base64,{html_b64}", "contentType": "text/html"},
        )
        self.assertEqual(status, 415)

        # Malformed /api/pages/versions returns 404 instead of 500
        status, _ = self.request_json("GET", "/api/pages/versions")
        self.assertEqual(status, 404)

        # PUT /api/diagnostics does not clear diagnostics
        self.store.add_diagnostic("t-keep", "warning", "sample", "keep me")
        status, _ = self.request_json("PUT", "/api/diagnostics", {})
        self.assertEqual(status, 404)
        self.assertEqual(len(self.store.list_diagnostics()), 1)

        # Backup restore with dict anchor matches TaskStore._encode_anchor canonical order
        anchor = {"start": 10, "exact": "hello", "prefix": "pre ", "suffix": " post"}
        status, restored = self.request_json(
            "POST",
            "/api/backup/restore",
            {
                "notes": [
                    {
                        "id": "note-anchor-1",
                        "source_id": "d2l-zh",
                        "page_id": "p-1",
                        "page_title": "Intro",
                        "quote": "hello",
                        "content": "memo",
                        "anchor": anchor,
                    }
                ]
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(restored["restored"]["notes"], 1)
        # Re-saving same anchor via save_note should deduplicate cleanly instead of colliding
        saved = self.store.save_note(
            {
                "id": "note-anchor-2",
                "source_id": "d2l-zh",
                "page_id": "p-1",
                "page_title": "Intro",
                "quote": "hello",
                "content": "memo updated",
                "anchor": anchor,
            }
        )
        self.assertEqual(saved["id"], "note-anchor-1")


if __name__ == "__main__":
    unittest.main()
