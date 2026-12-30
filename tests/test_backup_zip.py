"""Tests for Mainline 3 Module 2: Streaming ZIP backup & hardened restore."""
from __future__ import annotations

import json
import stat
import tempfile
import unittest
import zipfile
from pathlib import Path

from server.backup import build_backup_payload, create_backup_zip, restore_backup_json, restore_backup_zip
from server.chapters import Chapters
from server.mcp_auth import ensure_mcp_config
from server.models import SourceConfig
from server.search_index import SearchIndex
from server.task_store import TaskStore


class BackupZipTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root1 = self.base / "content1"
        self.data1 = self.base / "data1"
        self.root1.mkdir(parents=True)
        self.store1 = TaskStore(self.data1 / "tasks.sqlite")
        self.chapters1 = Chapters(self.store1, self.root1)
        self.search1 = SearchIndex(self.store1, self.chapters1, self.root1)
        self.store1.search_index = self.search1
        ensure_mcp_config(self.store1)

        # Seed rich library data
        grp = self.store1.create_source_group("深度学习")
        self.store1.save_source(SourceConfig("book-a", "测试书籍A", "", kind="book"))
        self.store1.set_source_group("book-a", grp["id"])
        self.store1.set_source_pinned("book-a", True)

        ch = self.chapters1.change("book-a", None, "create", {"title": "第一章", "body": "<p>初始正文</p>"})
        self.pid = ch["id"]
        self.chapters1.change("book-a", self.pid, "update", {"title": "第一章修订", "body": "<p>修订正文含图片 <img src='/content/book-a/assets/fig1.png'/></p>"})
        self.chapters1.reading_state("book-a", self.pid, {"note": "我的页级笔记", "progress": 60, "bookmarked": True})
        self.store1.save_note({
            "id": "note-1",
            "source_id": "book-a",
            "page_id": self.pid,
            "page_title": "第一章修订",
            "quote": "修订正文",
            "content": "便利贴内容",
            "color": "sage",
        })

        # Create content files: manifest, html, asset, _media, and versions/ (which must be excluded!)
        (self.root1 / "book-a" / "assets").mkdir(parents=True)
        (self.root1 / "book-a" / "assets" / "fig1.png").write_bytes(b"\x89PNG\r\n\x1a\nFAKEPNGDATA")
        (self.root1 / "book-a" / "pages").mkdir(parents=True)
        (self.root1 / "book-a" / "pages" / "p1.html").write_text("<p>离线快照HTML</p>", encoding="utf-8")
        (self.root1 / "book-a" / "versions" / "p1").mkdir(parents=True)
        (self.root1 / "book-a" / "versions" / "p1" / "v1.html").write_text("<p>不应备份的爬虫历史</p>", encoding="utf-8")
        (self.root1 / "_media").mkdir(parents=True)
        (self.root1 / "_media" / "media-abc.png").write_bytes(b"\x89PNG\r\n\x1a\nMEDIAIMG")
        self.store1.save_media({
            "id": "media-abc",
            "filename": "note.png",
            "content_type": "image/png",
            "local_path": "_media/media-abc.png",
            "size": 16,
            "checksum": "abc",
            "created_at": "2026-01-01T00:00:00Z",
        })

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_zip_roundtrip_excludes_sensitive_data_and_versions(self) -> None:
        with self.store1.db() as conn:
            conn.execute("INSERT INTO chapter_orders VALUES (?,?)", ("book-a", 1))
        zip_path, filename, meta = create_backup_zip(self.store1, self.root1)
        try:
            self.assertTrue(filename.endswith(".zip"))
            self.assertEqual(meta["contentFiles"], 3)  # fig1.png, p1.html, media-abc.png (versions excluded)
            with zipfile.ZipFile(zip_path, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("backup.json", names)
                self.assertIn("backup_meta.json", names)
                self.assertIn("content/book-a/assets/fig1.png", names)
                self.assertIn("content/book-a/pages/p1.html", names)
                self.assertIn("content/_media/media-abc.png", names)
                self.assertFalse(any("/versions/" in n for n in names))
                # PNG should be stored uncompressed
                self.assertEqual(zf.getinfo("content/book-a/assets/fig1.png").compress_type, zipfile.ZIP_STORED)
                self.assertEqual(zf.getinfo("backup.json").compress_type, zipfile.ZIP_DEFLATED)
                # mcp_token must NEVER appear in backup.json
                raw_json = zf.read("backup.json").decode("utf-8")
                self.assertNotIn(ensure_mcp_config(self.store1)["token"], raw_json)
                self.assertNotIn("search_docs", raw_json)

            # Restore into a brand-new clean target store with its own mcp_token
            root2 = self.base / "content2"
            data2 = self.base / "data2"
            store2 = TaskStore(data2 / "tasks.sqlite")
            chapters2 = Chapters(store2, root2)
            search2 = SearchIndex(store2, chapters2, root2)
            store2.search_index = search2
            local_token_before = ensure_mcp_config(store2)["token"]

            res = restore_backup_zip(store2, root2, zip_path)
            search2.rebuild_all()

            self.assertEqual(res["restoredFiles"], 3)
            self.assertEqual(ensure_mcp_config(store2)["token"], local_token_before)
            with store2.db() as conn:
                self.assertEqual(conn.execute("SELECT descending FROM chapter_orders WHERE source_id='book-a'").fetchone()[0], 1)
            self.assertIsNotNone(store2.get_source("book-a"))
            self.assertIn("修订正文含图片", chapters2.body("book-a", self.pid)["body"])
            self.assertEqual(len(chapters2.list_history("book-a", self.pid)["items"]), 1)
            self.assertTrue((root2 / "book-a" / "assets" / "fig1.png").is_file())
            self.assertTrue((root2 / "_media" / "media-abc.png").is_file())
            # FTS5 rebuilt cleanly
            hits = search2.search("修订正文含图片")["items"]
            self.assertTrue(any(h["pageId"] == self.pid for h in hits))
        finally:
            zip_path.unlink(missing_ok=True)

    def test_json_backward_compatibility_and_pre_overwrite_history(self) -> None:
        payload = build_backup_payload(self.store1)
        # Simulate older JSON backup without chapterEditHistory
        legacy_payload = {k: v for k, v in payload.items() if k in ("sourceGroups", "sources", "chapterEdits", "readingStates", "notes")}
        # Modify local chapter body first, then restore legacy backup -> old local body must be saved to history!
        self.chapters1.change("book-a", self.pid, "update", {"title": "本地新改写", "body": "<p>本地最新草稿</p>"})
        counts = restore_backup_json(self.store1, legacy_payload)
        self.assertGreaterEqual(counts["chapters"], 1)
        hist = self.chapters1.list_history("book-a", self.pid)["items"]
        self.assertEqual(hist[0]["origin"], "restore_backup")

    def test_security_rejects_zip_slip_symlink_and_decompression_bomb(self) -> None:
        # 1. ZIP Slip
        slip_zip = self.base / "slip.zip"
        with zipfile.ZipFile(slip_zip, "w") as zf:
            zf.writestr("backup.json", json.dumps({"sources": []}))
            zf.writestr("content/../../evil.txt", "pwned")
        with self.assertRaisesRegex(ValueError, "穿越"):
            restore_backup_zip(self.store1, self.root1, slip_zip)

        # 2. Symlink entry
        sym_zip = self.base / "symlink.zip"
        with zipfile.ZipFile(sym_zip, "w") as zf:
            zf.writestr("backup.json", json.dumps({"sources": []}))
            info = zipfile.ZipInfo("content/book-a/assets/link.png")
            info.external_attr = (stat.S_IFLNK | 0o777) << 16
            zf.writestr(info, "/etc/passwd")
        with self.assertRaisesRegex(ValueError, "符号链接"):
            restore_backup_zip(self.store1, self.root1, sym_zip)

        # 3. Decompression bomb (real byte cap)
        bomb_zip = self.base / "bomb.zip"
        with zipfile.ZipFile(bomb_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("backup.json", json.dumps({"sources": []}))
            zf.writestr("content/book-a/assets/big.txt", "A" * 50_000)
        with self.assertRaisesRegex(ValueError, "上限"):
            restore_backup_zip(self.store1, self.root1, bomb_zip, max_uncompressed_bytes=4096)
        self.assertFalse((self.root1 / "book-a" / "assets" / "big.txt").exists())

    def test_backup_restore_http_returns_409_during_active_import(self) -> None:
        import http.client
        import threading
        from http.server import ThreadingHTTPServer
        from unittest import mock

        from server import import_server
        from server.models import ImportProgress

        active_task = ImportProgress(
            task_id="task-active-1",
            source_id="book-a",
            status="running",
            message="抓取中",
        )
        self.store1.save(active_task)

        with mock.patch.object(import_server, "STORE", self.store1), \
             mock.patch.object(import_server, "ROOT", self.root1), \
             mock.patch.object(import_server, "CHAPTERS", self.chapters1):
            srv = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
            port = srv.server_address[1]
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                payload = json.dumps({"sources": []}).encode("utf-8")
                conn.request(
                    "POST",
                    "/api/backup/restore",
                    body=payload,
                    headers={"Content-Type": "application/json", "Content-Length": str(len(payload))},
                )
                resp = conn.getresponse()
                body = json.loads(resp.read().decode("utf-8"))
                conn.close()
                self.assertEqual(resp.status, 409)
                self.assertIn("正在进行的导入任务", body["error"])
            finally:
                srv.shutdown()
                srv.server_close()

    def test_single_source_markdown_zip_roundtrips_and_normalizes_source_kind(self) -> None:
        from server.backup import import_single_source_zip
        from server.exporter import export_source_zip
        from server.models import SourceConfig

        # 1. Export docs source -> import into fresh store preserves kind='docs' and sourceOrigin='upload'
        root2 = self.base / "content2"
        root2.mkdir(parents=True)
        store2 = TaskStore(self.base / "data2" / "tasks.sqlite")
        self.store1.save_source(SourceConfig("docs-roundtrip", "架构手册", "", kind="docs"))
        self.chapters1.change("docs-roundtrip", None, "create", {"title": "总览", "body": "<p>内容</p>"})
        _, raw_zip = export_source_zip(self.store1, self.chapters1, "docs-roundtrip")
        zip_path = self.base / "docs-roundtrip.zip"
        zip_path.write_bytes(raw_zip)

        summary = import_single_source_zip(store2, root2, zip_path, filename="docs-roundtrip.zip")
        imported = store2.get_source(summary["sourceId"])
        self.assertEqual(imported["kind"], "docs")
        self.assertEqual(imported.get("sourceOrigin"), "upload")

        # 2. Frontmatter normalization: "  PAPER " -> "paper", "file" -> "notes"
        paper_zip = self.base / "paper-norm.zip"
        with zipfile.ZipFile(paper_zip, "w") as zf:
            zf.writestr("README.md", "# 论文包\n\n## 目录\n\n- [一](01.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "  PAPER "\n---\n\n正文\n')
        s_paper = import_single_source_zip(store2, root2, paper_zip, filename="paper-norm.zip")
        self.assertEqual(store2.get_source(s_paper["sourceId"])["kind"], "paper")

        file_kind_zip = self.base / "file-kind.zip"
        with zipfile.ZipFile(file_kind_zip, "w") as zf:
            zf.writestr("README.md", "# 文件包\n\n## 目录\n\n- [一](01.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "file"\n---\n\n正文\n')
        s_file = import_single_source_zip(store2, root2, file_kind_zip, filename="file-kind.zip")
        self.assertEqual(store2.get_source(s_file["sourceId"])["kind"], "notes")

        # Chapter 1 "file" must not shadow Chapter 2 valid "paper"
        mixed_zip = self.base / "mixed-kind.zip"
        with zipfile.ZipFile(mixed_zip, "w") as zf:
            zf.writestr("README.md", "# 混合包\n\n## 目录\n\n- [一](01.md)\n- [二](02.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "file"\n---\n\n正文1\n')
            zf.writestr("02.md", '---\ntitle: "二"\nsource_kind: "paper"\n---\n\n正文2\n')
        s_mixed = import_single_source_zip(store2, root2, mixed_zip, filename="mixed-kind.zip")
        self.assertEqual(store2.get_source(s_mixed["sourceId"])["kind"], "paper")

        # 3. Replacing an existing course source preserves its kind='course'
        store2.save_source(SourceConfig("existing-course", "课程源", "", kind="course", sourceOrigin="upload"))
        s_rep = import_single_source_zip(
            store2,
            root2,
            file_kind_zip,
            filename="file-kind.zip",
            replace_source_id="existing-course",
        )
        self.assertEqual(s_rep["sourceId"], "existing-course")
        self.assertEqual(store2.get_source("existing-course")["kind"], "course")
        self.assertEqual(store2.get_source("existing-course").get("sourceOrigin"), "upload")


if __name__ == "__main__":
    unittest.main()
