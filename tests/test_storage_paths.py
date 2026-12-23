"""Unit & HTTP tests for storage paths info, default export dir config, Finder open whitelist, and safe export saving."""
from __future__ import annotations

import http.client
import json
import os
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest import mock

from server import import_server
from server.chapters import Chapters
from server.models import SourceConfig
from server.storage_paths import (
    get_storage_paths_info,
    open_allowed_path,
    sanitize_export_filename,
    save_to_default_export_dir,
    set_default_export_dir,
)
from server.task_store import TaskStore


class StoragePathsUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.data_dir = self.base / "data"
        self.content_dir = self.base / "content"
        self.export_dir = self.base / "exports"
        self.data_dir.mkdir(parents=True)
        self.content_dir.mkdir(parents=True)
        self.export_dir.mkdir(parents=True)
        self.store = TaskStore(self.data_dir / "tasks.sqlite")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_storage_paths_info_and_sizes(self) -> None:
        (self.content_dir / "sample.bin").write_bytes(b"a" * 4096)
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LEARNING_DATA_DIR", None)
            os.environ.pop("LEARNING_CONTENT_DIR", None)
            info = get_storage_paths_info(self.store, self.data_dir, self.content_dir)

        self.assertEqual(info["dataDir"]["path"], str(self.data_dir.resolve()))
        self.assertEqual(info["dataDir"]["source"], "default")
        self.assertGreater(info["dataDir"]["sizeBytes"], 0)
        self.assertEqual(info["contentDir"]["path"], str(self.content_dir.resolve()))
        self.assertEqual(info["contentDir"]["source"], "default")
        self.assertGreaterEqual(info["contentDir"]["sizeBytes"], 4096)
        self.assertEqual(info["defaultExportDir"], "")
        self.assertEqual(info["exportMode"], "browser")

        with mock.patch.dict(
            os.environ,
            {
                "LEARNING_DATA_DIR": str(self.data_dir),
                "LEARNING_CONTENT_DIR": str(self.content_dir),
            },
        ):
            env_info = get_storage_paths_info(self.store, self.data_dir, self.content_dir)
        self.assertEqual(env_info["dataDir"]["source"], "env")
        self.assertEqual(env_info["contentDir"]["source"], "env")

    def test_set_and_clear_default_export_dir(self) -> None:
        missing = self.base / "new-exports" / "nested"
        with self.assertRaises(ValueError):
            set_default_export_dir(self.store, str(missing), create_if_missing=False)
        self.assertFalse(missing.exists())

        saved = set_default_export_dir(self.store, str(missing), create_if_missing=True)
        self.assertEqual(saved, str(missing.resolve()))
        self.assertTrue(missing.is_dir())
        # Ensure write-check left no temp files behind
        self.assertEqual(list(missing.iterdir()), [])

        info = get_storage_paths_info(self.store, self.data_dir, self.content_dir)
        self.assertEqual(info["exportMode"], "directory")
        self.assertEqual(info["defaultExportDir"], str(missing.resolve()))
        self.assertTrue(info["defaultExportDirValid"])

        cleared = set_default_export_dir(self.store, "")
        self.assertEqual(cleared, "")
        info_after = get_storage_paths_info(self.store, self.data_dir, self.content_dir)
        self.assertEqual(info_after["exportMode"], "browser")
        self.assertEqual(info_after["defaultExportDir"], "")

    def test_security_rejects_sensitive_traversal_file_and_symlink_escape(self) -> None:
        # 1. Sensitive system and credential directories
        for bad in ("/", "/etc", "/private/etc", "/System", "/usr", "~/.ssh", "~/.gnupg", "~/.aws"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    set_default_export_dir(self.store, bad, create_if_missing=False)

        # 2. Path traversal with ..
        traversal = f"{self.export_dir}/../../etc"
        with self.assertRaises(ValueError):
            set_default_export_dir(self.store, traversal, create_if_missing=False)

        # 3. Existing regular file
        regular_file = self.base / "plain.txt"
        regular_file.write_text("hello", encoding="utf-8")
        with self.assertRaises(ValueError):
            set_default_export_dir(self.store, str(regular_file), create_if_missing=True)

        # 4. Symlink escaping into /etc
        escape_link = self.base / "etc-link"
        escape_link.symlink_to("/etc")
        with self.assertRaises(ValueError):
            set_default_export_dir(self.store, str(escape_link), create_if_missing=False)

        # 5. Relative path
        with self.assertRaises(ValueError):
            set_default_export_dir(self.store, "relative/exports", create_if_missing=True)

    def test_sanitize_and_anti_overwrite_and_streaming_save(self) -> None:
        self.assertEqual(sanitize_export_filename("../../evil/foo:bar*?.md"), "foo_bar__.md")
        self.assertEqual(sanitize_export_filename("   ...  "), "export")

        set_default_export_dir(self.store, str(self.export_dir))

        r1 = save_to_default_export_dir(self.store, "notes.md", data=b"# First")
        r2 = save_to_default_export_dir(self.store, "notes.md", data=b"# Second")
        r3 = save_to_default_export_dir(self.store, "notes.md", data=b"# Third")
        self.assertEqual(r1["filename"], "notes.md")
        self.assertEqual(r2["filename"], "notes (1).md")
        self.assertEqual(r3["filename"], "notes (2).md")
        self.assertEqual(Path(r1["savedPath"]).read_bytes(), b"# First")
        self.assertEqual(Path(r2["savedPath"]).read_bytes(), b"# Second")
        self.assertEqual(Path(r3["savedPath"]).read_bytes(), b"# Third")

        # Streaming copy from a large file (> 1 MB)
        big_src = self.base / "big.bin"
        big_payload = b"0123456789abcdef" * (80 * 1024)  # 1.28 MB
        big_src.write_bytes(big_payload)
        r_big = save_to_default_export_dir(self.store, "archive.zip", src_path=big_src)
        self.assertEqual(r_big["sizeBytes"], len(big_payload))
        self.assertEqual(Path(r_big["savedPath"]).read_bytes(), big_payload)

        # Failure during save must not leave any .tmp file behind
        missing_src = self.base / "does-not-exist.bin"
        with self.assertRaises(FileNotFoundError):
            save_to_default_export_dir(self.store, "broken.zip", src_path=missing_src)
        tmp_leftovers = [p for p in self.export_dir.iterdir() if p.name.endswith(".tmp")]
        self.assertEqual(tmp_leftovers, [])

    def test_external_publish_failure_preserves_existing_file(self):
        set_default_export_dir(self.store, str(self.export_dir))
        old = self.export_dir / "doc.md"
        old.write_bytes(b"keep")
        with mock.patch("server.storage_paths.os.link", side_effect=OSError("detached")):
            with self.assertRaises(OSError):
                save_to_default_export_dir(self.store, "doc.md", data=b"new")
        self.assertEqual(list(self.export_dir.iterdir()), [old])
        self.assertEqual(old.read_bytes(), b"keep")

    def test_open_allowed_path_whitelist_and_boundaries(self) -> None:
        calls: list[tuple[Path, bool]] = []

        def fake_opener(path: Path, reveal: bool) -> None:
            calls.append((path, reveal))

        set_default_export_dir(self.store, str(self.export_dir))
        saved = save_to_default_export_dir(self.store, "doc.md", data=b"hello")

        open_allowed_path(self.store, self.data_dir, self.content_dir, "dataDir", opener=fake_opener)
        open_allowed_path(self.store, self.data_dir, self.content_dir, "contentDir", opener=fake_opener)
        open_allowed_path(self.store, self.data_dir, self.content_dir, "exportDir", opener=fake_opener)
        open_allowed_path(
            self.store,
            self.data_dir,
            self.content_dir,
            "exportedFile",
            saved["savedPath"],
            opener=fake_opener,
        )

        self.assertEqual(
            calls,
            [
                (self.data_dir.resolve(), False),
                (self.content_dir.resolve(), False),
                (self.export_dir.resolve(), False),
                (Path(saved["savedPath"]).resolve(), True),
            ],
        )

        # Out-of-bounds file outside export_dir must be rejected
        outside_file = self.base / "outside.txt"
        outside_file.write_text("secret", encoding="utf-8")
        with self.assertRaises(PermissionError):
            open_allowed_path(
                self.store,
                self.data_dir,
                self.content_dir,
                "exportedFile",
                str(outside_file),
                opener=fake_opener,
            )

        # Symlink inside export_dir pointing outside must be rejected
        escape_file_link = self.export_dir / "escape.txt"
        escape_file_link.symlink_to(outside_file)
        with self.assertRaises(PermissionError):
            open_allowed_path(
                self.store,
                self.data_dir,
                self.content_dir,
                "exportedFile",
                str(escape_file_link),
                opener=fake_opener,
            )

        # Unsupported target rejected
        with self.assertRaises(ValueError):
            open_allowed_path(self.store, self.data_dir, self.content_dir, "arbitrary", opener=fake_opener)


class StoragePathsHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.data_dir = self.base / "data"
        self.content_dir = self.base / "content"
        self.export_dir = self.base / "exports"
        self.data_dir.mkdir(parents=True)
        self.content_dir.mkdir(parents=True)
        self.export_dir.mkdir(parents=True)

        self.store = TaskStore(self.data_dir / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.content_dir)
        self.store.save_source(SourceConfig("book-exp", "导出测试书", "", kind="book"))
        self.chapter = self.chapters.change(
            "book-exp",
            None,
            "create",
            {"title": "第一章", "body": "# 第一章\n\n测试导出内容。"},
        )

        self._orig_data = import_server.DATA
        self._orig_root = import_server.ROOT
        self._orig_store = import_server.STORE
        self._orig_chapters = import_server.CHAPTERS
        import_server.DATA = self.data_dir
        import_server.ROOT = self.content_dir
        import_server.STORE = self.store
        import_server.CHAPTERS = self.chapters

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        import_server.DATA = self._orig_data
        import_server.ROOT = self._orig_root
        import_server.STORE = self._orig_store
        import_server.CHAPTERS = self._orig_chapters
        self.tmp.cleanup()

    def _request(self, method: str, path: str, body: dict | None = None) -> tuple[int, dict]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        headers = {}
        payload = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
        conn.request(method, path, body=payload, headers=headers)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, json.loads(raw.decode("utf-8")) if raw else {}

    def test_http_endpoints_and_save_to_default_exports(self) -> None:
        # 1. GET /api/storage/paths
        status, info = self._request("GET", "/api/storage/paths")
        self.assertEqual(status, 200)
        self.assertEqual(info["exportMode"], "browser")
        self.assertEqual(info["dataDir"]["path"], str(self.data_dir.resolve()))

        # 2. PUT /api/storage/export-path rejects /etc
        status, err = self._request("PUT", "/api/storage/export-path", {"path": "/etc"})
        self.assertEqual(status, 400)
        self.assertIn("error", err)

        # 3. PUT /api/storage/export-path sets valid temp dir
        status, updated = self._request(
            "PUT",
            "/api/storage/export-path",
            {"path": str(self.export_dir), "createIfMissing": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(updated["exportMode"], "directory")
        self.assertEqual(updated["defaultExportDir"], str(self.export_dir.resolve()))

        # 4. POST /api/storage/save-export (notes/vocab)
        status, saved_note = self._request(
            "POST",
            "/api/storage/save-export",
            {"filename": "学习笔记.md", "content": "# 笔记\n\n内容"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(Path(saved_note["savedPath"]).is_file())
        self.assertIn("内容", Path(saved_note["savedPath"]).read_text(encoding="utf-8"))

        # 5. GET chapter markdown export with ?saveTo=default
        page_id = self.chapter["id"]
        status, saved_ch = self._request(
            "GET",
            f"/api/sources/book-exp/chapters/{page_id}/export?format=md&saveTo=default",
        )
        self.assertEqual(status, 200)
        self.assertTrue(Path(saved_ch["savedPath"]).is_file())
        self.assertIn("测试导出内容", Path(saved_ch["savedPath"]).read_text(encoding="utf-8"))

        # 6. GET source ZIP export with ?saveTo=default
        status, saved_zip = self._request(
            "GET",
            "/api/sources/book-exp/export?format=zip&saveTo=default",
        )
        self.assertEqual(status, 200)
        self.assertTrue(Path(saved_zip["savedPath"]).is_file())
        self.assertGreater(saved_zip["sizeBytes"], 0)

        # 7. GET backup JSON & ZIP with ?saveTo=default
        status, saved_bak_json = self._request("GET", "/api/backup?format=json&saveTo=default")
        self.assertEqual(status, 200)
        self.assertTrue(Path(saved_bak_json["savedPath"]).is_file())

        status, saved_bak_zip = self._request("GET", "/api/backup?format=zip&saveTo=default")
        self.assertEqual(status, 200)
        self.assertTrue(Path(saved_bak_zip["savedPath"]).is_file())

        # 8. POST /api/storage/open-path rejects out-of-bounds file
        outside = self.base / "other.md"
        outside.write_text("nope", encoding="utf-8")
        status, err = self._request(
            "POST",
            "/api/storage/open-path",
            {"target": "exportedFile", "path": str(outside)},
        )
        self.assertEqual(status, 403)
        self.assertIn("error", err)

        # 9. Reset to browser mode via PUT ""
        status, reset = self._request("PUT", "/api/storage/export-path", {"path": ""})
        self.assertEqual(status, 200)
        self.assertEqual(reset["exportMode"], "browser")
        self.assertEqual(reset["defaultExportDir"], "")


if __name__ == "__main__":
    unittest.main()
