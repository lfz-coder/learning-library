"""Comprehensive isolated regression tests for PC -> App LAN full sync & single-source meta/streaming."""
from __future__ import annotations

import hashlib
import io
import json
import os
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from urllib.parse import quote

from server.auto_backup import verify_and_extract_snapshot
from server.chapters import Chapters
from server.lan_transfer import LanTransferManager
from server.models import SourceConfig
from server.task_store import TaskStore


class LanFullSyncTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "content"
        self.data = self.base / "data"
        self.project = self.base / "project"
        self.root.mkdir(parents=True)
        self.data.mkdir(parents=True)
        self.project.mkdir(parents=True)

        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)

        # Sensitive secret in app_meta must NEVER leak into /lan/hot-snapshot
        self.store.set_meta("mcp_token", "SUPER-SECRET-MCP-TOKEN-DO-NOT-EXPORT")

        # 1. Source group + pinned source + archived source
        grp = self.store.create_source_group("架构精修")
        self.group_id = grp["id"]

        self.store.save_source(SourceConfig("pixcake", "精修架构稳定版", "", description="架构文档", kind="notes"))
        self.store.set_source_group("pixcake", self.group_id)
        self.store.set_source_pinned("pixcake", True)

        self.store.save_source(SourceConfig("d2l-zh", "动手学深度学习", "", description="D2L", kind="book"))
        self.store.save_source(SourceConfig("archived-book", "已归档书籍", "", kind="book"))
        self.store.set_archived("archived-book", True)

        # Seed chapter_edits + chapter_edit_history + chapter_orders + reading_states(plan_json) + notes(anchor/style/tags/cloze)
        created = self.chapters.change("pixcake", None, "create", {"title": "第 0 篇 架构总览", "body": "<p>核心架构说明与流程图</p>"})
        self.pix_page_id = created.get("id") or self.chapters.list("pixcake")["pages"][0]["id"]
        self.chapters.change("pixcake", self.pix_page_id, "update", {"title": "第 0 篇 架构总览（更新）", "body": "<p>核心架构说明与 draw.io 流程图</p>"})
        with self.store.lock, self.store.db() as conn:
            conn.execute("INSERT OR REPLACE INTO chapter_orders(source_id, descending) VALUES('pixcake', 1)")

        plan = [
            {
                "id": "plan-1",
                "title": "通读精修主链路",
                "done": True,
                "priority": "core",
                "note": "重点关注显存调度",
                "completedAt": "2026-12-29T10:30:00Z",
            }
        ]
        self.chapters.reading_state(
            "pixcake",
            self.pix_page_id,
            {
                "note": "个人精读笔记",
                "progress": 80,
                "bookmarked": True,
                "review_flag": True,
                "plan": plan,
            },
        )
        anchor = {"prefix": "核心", "exact": "架构说明", "suffix": "与 draw.io", "start": 2, "end": 6}
        self.note = self.store.save_note({
            "id": "note-pix-1",
            "source_id": "pixcake",
            "page_id": self.pix_page_id,
            "page_title": "第 0 篇 架构总览（更新）",
            "quote": "架构说明",
            "content": "这里是带精确锚点的波浪线批注",
            "anchor": anchor,
            "color": "rose",
            "style": "wavy",
            "tags": ["便利贴", "精修架构"],
            "cloze": True,
        })

        # Seed vocabulary + review_schedules (with source_id)
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                """INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at)
                   VALUES('voc-1', 'resilience', 'resilience', '/rɪˈzɪliəns/', '[]', '[]', 'pixcake', ?, '第 0 篇', 'system resilience', '弹性', 2, 0, '2026-12-29T00:00:00Z', '2026-12-29T00:00:00Z')""",
                (self.pix_page_id,),
            )
            conn.execute(
                """INSERT INTO review_schedules(item_type, item_id, source_id, interval_days, ease_factor, reps, lapses, due_at, last_reviewed_at, last_rating, updated_at)
                   VALUES('cloze', ?, 'pixcake', 4.0, 2.5, 2, 0, '2026-12-31T00:00:00Z', '2026-12-29T00:00:00Z', 'good', '2026-12-29T00:00:00Z')""",
                (self.note["id"],),
            )

        # Seed pixcake/assets + compliant source/*.html + disallowed source files + versions/
        pix_dir = self.root / "pixcake"
        (pix_dir / "assets").mkdir(parents=True)
        (pix_dir / "assets" / "arch.drawio").write_text("<mxfile/>", encoding="utf-8")
        (pix_dir / "assets" / "page-1.svg").write_text("<svg/>", encoding="utf-8")
        (pix_dir / "source").mkdir(parents=True)
        (pix_dir / "source" / "original.html").write_text("<html><body>Original Rich HTML</body></html>", encoding="utf-8")
        (pix_dir / "source" / "legacy.htm").write_text("<html><body>Legacy HTM</body></html>", encoding="utf-8")
        (pix_dir / "source" / "evil.js").write_text("alert(1)", encoding="utf-8")
        (pix_dir / "source" / "bad.xhtml").write_text("<html/>", encoding="utf-8")
        (pix_dir / "source" / "bad.xml").write_text("<xml/>", encoding="utf-8")
        (pix_dir / "source" / "nested").mkdir(parents=True)
        (pix_dir / "source" / "nested" / "sub.html").write_text("<p>nested</p>", encoding="utf-8")
        (pix_dir / "versions" / "v1").mkdir(parents=True)
        (pix_dir / "versions" / "v1" / "old.html").write_text("<p>old</p>", encoding="utf-8")

        # Seed historical folder `d2l` for `sourceId = "d2l-zh"` (no `d2l-zh/` directory on disk!)
        d2l_dir = self.root / "d2l"
        (d2l_dir / "pages").mkdir(parents=True)
        (d2l_dir / "assets").mkdir(parents=True)
        (d2l_dir / "pages" / "ch1.html").write_text("<article><h1>动手学深度学习第一章</h1><p>线性回归推导</p></article>", encoding="utf-8")
        (d2l_dir / "assets" / "fig1.png").write_bytes(b"\x89PNG\r\n\x1a\nD2L-FIG-1")
        (d2l_dir / "manifest.json").write_text(
            json.dumps({"sourceId": "d2l-zh", "pages": [{"id": "ch1", "title": "第一章", "localPath": "pages/ch1.html"}]}),
            encoding="utf-8",
        )

        # Seed _media/
        media_dir = self.root / "_media"
        media_dir.mkdir(parents=True)
        (media_dir / "shared.png").write_bytes(b"\x89PNG\r\n\x1a\nSHARED")

        self.manager = LanTransferManager(
            self.store,
            self.chapters,
            self.root,
            self.data,
            project_root=self.project,
        )
        st = self.manager.enable(port=0)
        self.base_url = f"http://127.0.0.1:{st['port']}"
        self.pair_code = st["pairCode"]
        self.headers = {"X-Pair-Code": self.pair_code}

    def tearDown(self) -> None:
        self.manager.disable()
        self.tmp.cleanup()

    def _req(
        self,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        method: str = "GET",
    ) -> tuple[int, dict[str, str], bytes]:
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            headers=headers if headers is not None else self.headers,
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.status, dict(resp.headers.items()), resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, dict(exc.headers.items()), exc.read()

    def test_ping_exposes_sync_capabilities(self) -> None:
        code, _, body = self._req("/lan/ping")
        self.assertEqual(code, 200)
        data = json.loads(body.decode("utf-8"))
        self.assertTrue(data["ok"])
        self.assertTrue(data["supportsHotSnapshot"])
        self.assertTrue(data["supportsMediaManifestPagination"])
        self.assertTrue(data["supportsSingleSourceMeta"])
        self.assertTrue(data["capabilities"]["supportsHotSnapshot"])

    def test_hot_snapshot_auth_integrity_14_tables_and_redaction(self) -> None:
        # Unauthenticated rejected
        code, _, _ = self._req("/lan/hot-snapshot", headers={})
        self.assertEqual(code, 401)
        wrong = "000000" if self.pair_code != "000000" else "999999"
        code, _, _ = self._req("/lan/hot-snapshot", headers={"X-Pair-Code": wrong})
        self.assertEqual(code, 401)

        # Authenticated succeeds and returns valid v3 .koma-snap.zip
        code, hdrs, raw = self._req("/lan/hot-snapshot")
        self.assertEqual(code, 200)
        self.assertIn(".koma-snap.zip", hdrs.get("Content-Disposition", ""))
        self.assertNotIn(b"SUPER-SECRET-MCP-TOKEN-DO-NOT-EXPORT", raw)

        snap_file = self.base / "downloaded.koma-snap.zip"
        snap_file.write_bytes(raw)
        manifest, payload = verify_and_extract_snapshot(snap_file)
        self.assertEqual(manifest["backupFormatVersion"], 3)
        self.assertEqual(payload["formatVersion"], 3)
        self.assertNotIn("SUPER-SECRET-MCP-TOKEN-DO-NOT-EXPORT", json.dumps(payload))

        # Verify all 14 business table keys are present
        expected_keys = {
            "sourceGroups", "sources", "archivedSources", "chapterEdits",
            "chapterEditHistory", "chapterOrders", "readingStates", "notes",
            "importedPages", "importedAssets", "media", "vocabulary",
            "reviewSchedules", "chapterSubtitles",
        }
        self.assertTrue(expected_keys.issubset(set(payload.keys())))
        self.assertEqual(len(payload["sourceGroups"]), 1)
        self.assertEqual(len(payload["archivedSources"]), 1)
        self.assertGreaterEqual(len(payload["chapterEditHistory"]), 1)
        self.assertEqual(len(payload["chapterOrders"]), 1)
        self.assertEqual(len(payload["vocabulary"]), 1)
        self.assertEqual(len(payload["reviewSchedules"]), 1)
        self.assertEqual(payload["reviewSchedules"][0]["source_id"], "pixcake")

        # Verify lossless note attributes and reading plan
        note_row = payload["notes"][0]
        self.assertEqual(note_row["color"], "rose")
        self.assertEqual(note_row["style"], "wavy")
        self.assertEqual(note_row["cloze"], 1)
        self.assertIn("架构说明", str(note_row["anchor"]))
        self.assertIn("精修架构", str(note_row["tags"]))
        state_row = payload["readingStates"][0]
        self.assertEqual(state_row["bookmarked"], 1)
        self.assertEqual(state_row["review_flag"], 1)
        self.assertIn("通读精修主链路", state_row["plan_json"])

    def test_single_source_meta_endpoint_auth_and_lossless_payload(self) -> None:
        code, _, _ = self._req("/lan/sources/pixcake/meta", headers={})
        self.assertEqual(code, 401)

        code, _, _ = self._req("/lan/sources/nonexistent-id/meta")
        self.assertEqual(code, 404)

        code, _, body = self._req("/lan/sources/pixcake/meta")
        self.assertEqual(code, 200)
        meta = json.loads(body.decode("utf-8"))
        self.assertEqual(meta["sourceId"], "pixcake")
        self.assertEqual(meta["source"]["pinned"], True)
        self.assertEqual(meta["sourceGroup"]["name"], "架构精修")
        self.assertEqual(meta["chapterOrder"]["descending"], 1)
        self.assertGreaterEqual(len(meta["chapterEditHistory"]), 1)
        self.assertEqual(len(meta["notes"]), 1)
        self.assertEqual(meta["notes"][0]["color"], "rose")
        self.assertEqual(meta["notes"][0]["style"], "wavy")
        self.assertEqual(len(meta["readingStates"]), 1)
        self.assertIn("通读精修主链路", meta["readingStates"][0]["plan_json"])

    def test_media_manifest_pagination_d2l_mapping_and_source_html_whitelist(self) -> None:
        # Full manifest
        code, _, body = self._req("/lan/media-manifest")
        self.assertEqual(code, 200)
        full = json.loads(body.decode("utf-8"))
        all_paths = [f["relPath"] for f in full["files"]]

        # d2l-zh logical path mapping (physical folder is `d2l/`)
        self.assertIn("d2l-zh/pages/ch1.html", all_paths)
        self.assertIn("d2l-zh/assets/fig1.png", all_paths)
        self.assertIn("d2l-zh/manifest.json", all_paths)
        # Compliant single-layer source/*.html & .htm included
        self.assertIn("pixcake/source/original.html", all_paths)
        self.assertIn("pixcake/source/legacy.htm", all_paths)
        self.assertIn("pixcake/assets/arch.drawio", all_paths)
        self.assertIn("_media/shared.png", all_paths)
        # Disallowed source files and versions/ strictly excluded
        for bad in (
            "pixcake/source/evil.js",
            "pixcake/source/bad.xhtml",
            "pixcake/source/bad.xml",
            "pixcake/source/nested/sub.html",
            "pixcake/versions/v1/old.html",
        ):
            self.assertNotIn(bad, all_paths)

        # Pagination: collect all pages with limit=2 and verify exact match with full manifest
        collected: list[str] = []
        offset = 0
        while True:
            code, _, pbody = self._req(f"/lan/media-manifest?offset={offset}&limit=2")
            self.assertEqual(code, 200)
            page = json.loads(pbody.decode("utf-8"))
            self.assertEqual(page["totalFiles"], full["totalFiles"])
            self.assertEqual(page["totalBytes"], full["totalBytes"])
            collected.extend(f["relPath"] for f in page["files"])
            if not page["hasMore"]:
                break
            offset += len(page["files"])
        self.assertEqual(collected, all_paths)

        # Invalid pagination parameters rejected
        code, _, _ = self._req("/lan/media-manifest?offset=-1&limit=2")
        self.assertEqual(code, 400)
        code, _, _ = self._req("/lan/media-manifest?offset=0&limit=0")
        self.assertEqual(code, 400)

        # Filter by sourceId=d2l-zh
        code, _, dbody = self._req("/lan/media-manifest?sourceId=d2l-zh")
        self.assertEqual(code, 200)
        d_paths = [f["relPath"] for f in json.loads(dbody.decode("utf-8"))["files"]]
        self.assertEqual(d_paths, ["d2l-zh/assets/fig1.png", "d2l-zh/manifest.json", "d2l-zh/pages/ch1.html"])

        # /lan/media-file serves logical d2l-zh/... from physical d2l/...
        code, _, fbytes = self._req(f"/lan/media-file?path={quote('d2l-zh/assets/fig1.png')}")
        self.assertEqual(code, 200)
        self.assertEqual(fbytes, b"\x89PNG\r\n\x1a\nD2L-FIG-1")

        # /lan/media-file allows compliant source/*.html and blocks non-HTML / nested source files
        code, _, hbytes = self._req(f"/lan/media-file?path={quote('pixcake/source/original.html')}")
        self.assertEqual(code, 200)
        self.assertIn(b"Original Rich HTML", hbytes)

        for forbidden in (
            "pixcake/source/evil.js",
            "pixcake/source/bad.xhtml",
            "pixcake/source/bad.xml",
            "pixcake/source/nested/sub.html",
            "pixcake/versions/v1/old.html",
        ):
            code, _, _ = self._req(f"/lan/media-file?path={quote(forbidden)}")
            self.assertEqual(code, 403, f"expected 403 for {forbidden}")

    def test_single_source_zip_streams_from_disk_with_source_meta_and_safe_source_html(self) -> None:
        code, _, raw = self._req("/lan/sources/pixcake/zip")
        self.assertEqual(code, 200)
        with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("source_meta.json", names)
            self.assertIn("source/original.html", names)
            self.assertIn("source/legacy.htm", names)
            self.assertNotIn("source/evil.js", names)
            self.assertNotIn("source/bad.xhtml", names)
            self.assertNotIn("source/nested/sub.html", names)

            meta = json.loads(zf.read("source_meta.json").decode("utf-8"))
            self.assertEqual(meta["sourceId"], "pixcake")
            self.assertEqual(meta["notes"][0]["color"], "rose")
            self.assertEqual(meta["notes"][0]["style"], "wavy")
            self.assertIn("通读精修主链路", meta["readingStates"][0]["plan_json"])

    def test_c1_manifest_only_source_meta_and_m4_include_history_toggle(self) -> None:
        # C-1: d2l-zh has 0 rows in imported_pages; /meta MUST mirror manifest.json pages
        code, _, body = self._req("/lan/sources/d2l-zh/meta")
        self.assertEqual(code, 200)
        meta = json.loads(body.decode("utf-8"))
        self.assertEqual(meta["sourceId"], "d2l-zh")
        self.assertEqual(len(meta["importedPages"]), 1)
        self.assertEqual(meta["importedPages"][0]["id"], "ch1")
        self.assertEqual(meta["importedPages"][0]["title"], "第一章")
        self.assertEqual(meta["importedPages"][0]["local_path"], "pages/ch1.html")

        # M-4: ?includeHistory=0 omits chapterEditHistory to keep payload small
        code, _, body_no_hist = self._req("/lan/sources/pixcake/meta?includeHistory=0")
        self.assertEqual(code, 200)
        meta_no_hist = json.loads(body_no_hist.decode("utf-8"))
        self.assertEqual(meta_no_hist["chapterEditHistory"], [])

    def test_l4_dotfile_symlink_double_encoding_and_head_auth(self) -> None:
        # L-4: dotfile under source/ must be excluded from manifest, media-file, and zip
        (self.root / "pixcake" / "source" / ".hidden.html").write_text("<p>hidden</p>", encoding="utf-8")
        # Symlink under assets/ must be excluded and rejected
        outside = self.base / "outside-secret.txt"
        outside.write_text("TOP-SECRET", encoding="utf-8")
        symlink_path = self.root / "pixcake" / "assets" / "escape.txt"
        symlink_path.symlink_to(outside)

        self.manager.invalidate_manifest_cache()
        code, _, body = self._req("/lan/media-manifest?sourceId=pixcake")
        self.assertEqual(code, 200)
        paths = [f["relPath"] for f in json.loads(body.decode("utf-8"))["files"]]
        self.assertNotIn("pixcake/source/.hidden.html", paths)
        self.assertNotIn("pixcake/assets/escape.txt", paths)

        # Direct /lan/media-file access must return 403
        for forbidden in (
            "pixcake/source/.hidden.html",
            "pixcake/assets/escape.txt",
            "%2e%2e/data/tasks.sqlite",
            "pixcake/%252e%252e/outside-secret.txt",
        ):
            code, _, _ = self._req(f"/lan/media-file?path={quote(forbidden, safe='%')}")
            self.assertEqual(code, 403, f"expected 403 for {forbidden}")

        # Single-source ZIP must also exclude source/.hidden.html
        code, _, raw = self._req("/lan/sources/pixcake/zip")
        self.assertEqual(code, 200)
        with zipfile.ZipFile(io.BytesIO(raw), "r") as zf:
            self.assertNotIn("source/.hidden.html", set(zf.namelist()))

        # HEAD /lan/media-file requires auth and returns 200 with Content-Length when valid
        code, _, _ = self._req(f"/lan/media-file?path={quote('d2l-zh/assets/fig1.png')}", headers={}, method="HEAD")
        self.assertEqual(code, 401)
        code, hdrs, hbody = self._req(f"/lan/media-file?path={quote('d2l-zh/assets/fig1.png')}", method="HEAD")
        self.assertEqual(code, 200)
        self.assertEqual(hbody, b"")
        self.assertEqual(int(hdrs.get("Content-Length", "0")), len(b"\x89PNG\r\n\x1a\nD2L-FIG-1"))

    def test_m5_and_l5_custom_source_folder_in_backup_zip_and_lan_sources(self) -> None:
        from server.backup import create_backup_zip

        # Create a source with custom `folder` field
        with self.store.lock, self.store.db() as conn:
            payload = {
                "id": "custom-book",
                "name": "自定义目录书",
                "homepage": "",
                "description": "",
                "kind": "book",
                "folder": "custom_dir_v1",
                "enabled": True,
                "createdAt": "2026-12-30T00:00:00Z",
                "updatedAt": "2026-12-30T00:00:00Z",
            }
            conn.execute(
                "INSERT INTO sources(id, payload, archived, created_at, updated_at) VALUES(?, ?, 0, ?, ?)",
                ("custom-book", json.dumps(payload), payload["createdAt"], payload["updatedAt"]),
            )
        custom_dir = self.root / "custom_dir_v1"
        (custom_dir / "pages").mkdir(parents=True)
        (custom_dir / "pages" / "p1.html").write_text("<p>custom folder content</p>", encoding="utf-8")
        (custom_dir / "manifest.json").write_text(
            json.dumps({"sourceId": "custom-book", "pages": [{"id": "p1", "title": "P1", "localPath": "pages/p1.html"}]}),
            encoding="utf-8",
        )

        # L-5: /lan/sources uses _resolve_folder_for_source_id
        code, _, body = self._req("/lan/sources")
        self.assertEqual(code, 200)
        sources_list = json.loads(body.decode("utf-8"))["sources"]
        custom_item = next(s for s in sources_list if s["id"] == "custom-book")
        self.assertGreater(custom_item["estimatedBytes"], 0)
        self.assertTrue(custom_item["imported"])

        # M-5: create_backup_zip includes content/custom_dir_v1/...
        zip_path, _fname, _stats = create_backup_zip(self.store, self.root)
        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                names = set(zf.namelist())
                self.assertIn("content/custom_dir_v1/pages/p1.html", names)
                self.assertIn("content/custom_dir_v1/manifest.json", names)
        finally:
            zip_path.unlink(missing_ok=True)

    def test_m1_stream_file_disconnect_and_m6_rate_limiting(self) -> None:
        import socket

        # M-1: Abrupt client disconnect during /lan/hot-snapshot does not crash or leak temp files
        port = self.manager.status()["port"]
        sock = socket.create_connection(("127.0.0.1", port), timeout=5)
        req_raw = (
            f"GET /lan/hot-snapshot HTTP/1.1\r\n"
            f"Host: 127.0.0.1:{port}\r\n"
            f"X-Pair-Code: {self.pair_code}\r\n"
            f"Connection: close\r\n\r\n"
        ).encode("ascii")
        sock.sendall(req_raw)
        sock.recv(16)
        sock.close()
        # Server remains healthy immediately after abrupt disconnect
        code, _, _ = self._req("/lan/ping")
        self.assertEqual(code, 200)

        # M-6: 10 consecutive bad pair codes trigger 429 rate-limit lockout
        wrong = "000000" if self.pair_code != "000000" else "999999"
        for i in range(9):
            code, _, _ = self._req("/lan/ping", headers={"X-Pair-Code": wrong})
            self.assertEqual(code, 401, f"attempt {i + 1} should be 401")
        code, _, body = self._req("/lan/ping", headers={"X-Pair-Code": wrong})
        self.assertEqual(code, 429)
        self.assertIn("次数过多", body.decode("utf-8"))
        # Even the right code is blocked while locked out
        code, _, _ = self._req("/lan/ping")
        self.assertEqual(code, 429)
        # Refreshing code clears lockout
        st = self.manager.refresh_code()
        self.pair_code = st["pairCode"]
        self.headers = {"X-Pair-Code": self.pair_code}
        code, _, _ = self._req("/lan/ping")
        self.assertEqual(code, 200)


if __name__ == "__main__":
    unittest.main()
