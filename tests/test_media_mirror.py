"""Unit & HTTP tests for Phase 2 PC cold-media incremental mirror (`server/media_mirror.py`)."""
from __future__ import annotations

import base64
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import import_server
from server.auto_backup import AutoBackupManager
from server.chapters import Chapters
from server.media_mirror import MIRROR_INDEX_FILENAME, MediaMirrorSyncer
from server.models import SourceConfig
from server.portable import StorageLayout
from server.search_index import SearchIndex
from server.task_store import TaskStore


class MediaMirrorUnitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.data_root = self.base / "lib_data"
        self.db_dir = self.data_root / "db"
        self.content_dir = self.data_root / "content"
        self.cache_dir = self.base / "cache"
        self.backup_dir = self.base / "backups"
        self.db_dir.mkdir(parents=True)
        self.content_dir.mkdir(parents=True)
        self.cache_dir.mkdir(parents=True)

        self.layout = StorageLayout(
            mode="standard",
            source="explicit",
            unified=True,
            data_root=self.data_root,
            db_dir=self.db_dir,
            db_path=self.db_dir / "tasks.sqlite",
            content_dir=self.content_dir,
            dict_dir=self.data_root / "dict",
            exports_dir=self.data_root / "exports",
            cache_dir=self.cache_dir,
        )
        self.store = TaskStore(
            self.layout.db_path,
            data_root=self.data_root,
            content_root=self.content_dir,
            storage_mode="standard",
            local_prefs_path=self.layout.local_prefs_path,
        )
        self.store.save_source(SourceConfig("course-a", "课程A", "", kind="website"))

        # Seed valid _media and source files
        (self.content_dir / "_media").mkdir(parents=True)
        (self.content_dir / "_media" / "cover.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"A" * 4096)

        src_dir = self.content_dir / "course-a"
        (src_dir / "assets").mkdir(parents=True)
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "versions" / "v1").mkdir(parents=True)
        (src_dir / "assets" / "diagram.png").write_bytes(b"PNG-DATA-" * 512)
        (src_dir / "pages" / "p1.html").write_text("<h1>Hello</h1>", encoding="utf-8")
        (src_dir / "manifest.json").write_text('{"pages":[]}', encoding="utf-8")

        # Excluded artifacts
        (src_dir / "versions" / "v1" / "old.html").write_text("old snapshot", encoding="utf-8")
        (src_dir / ".DS_Store").write_bytes(b"mac-ds-store")
        (src_dir / "assets" / "Thumbs.db").write_bytes(b"win-thumbs")
        (src_dir / "assets" / "partial.tmp").write_bytes(b"temp-bytes")

        # Unregistered stray directory should not be mirrored
        (self.content_dir / "stray-folder").mkdir(parents=True)
        (self.content_dir / "stray-folder" / "ignored.bin").write_bytes(b"stray")

        # Symlink file and symlink dir should be excluded
        outside_file = self.base / "outside-secret.txt"
        outside_file.write_text("top-secret", encoding="utf-8")
        os.symlink(outside_file, src_dir / "assets" / "evil-link.txt")
        outside_dir = self.base / "outside-dir"
        outside_dir.mkdir()
        (outside_dir / "nested.txt").write_text("nested-secret", encoding="utf-8")
        os.symlink(outside_dir, src_dir / "linked-dir")

        self.syncer = MediaMirrorSyncer(
            self.store,
            self.content_dir,
            layout=self.layout,
            local_prefs_path=self.layout.local_prefs_path,
            default_backup_dir=self.backup_dir,
            min_free_disk_bytes=1024,
        )

    def tearDown(self) -> None:
        self.syncer.stop()
        self.tmp.cleanup()

    def _snapshot_content_tree(self) -> dict[str, tuple[int, int]]:
        snap: dict[str, tuple[int, int]] = {}
        for root, _dirs, files in os.walk(self.content_dir, followlinks=False):
            for name in files:
                p = Path(root) / name
                st = p.lstat()
                snap[p.relative_to(self.content_dir).as_posix()] = (st.st_size, st.st_mtime_ns)
        return snap

    def test_first_sync_incremental_skip_delta_add_modify_and_exclusions(self) -> None:
        before_tree = self._snapshot_content_tree()

        # 1. First sync copies all 4 valid files and excludes versions/, symlinks, .DS_Store, Thumbs.db, *.tmp, stray-folder
        res1 = self.syncer.run_sync(trigger="manual")
        mirror_dir = self.syncer.resolve_mirror_dir()
        self.assertEqual(res1["totalFiles"], 4)
        self.assertEqual(res1["copiedFiles"], 4)
        self.assertEqual(res1["skippedFiles"], 0)
        self.assertFalse(res1["cancelled"])
        self.assertTrue((mirror_dir / MIRROR_INDEX_FILENAME).is_file())
        self.assertTrue((mirror_dir / "_media" / "cover.png").is_file())
        self.assertTrue((mirror_dir / "course-a" / "assets" / "diagram.png").is_file())
        self.assertTrue((mirror_dir / "course-a" / "pages" / "p1.html").is_file())
        self.assertTrue((mirror_dir / "course-a" / "manifest.json").is_file())

        # Excluded files must NEVER appear in mirror
        self.assertFalse((mirror_dir / "course-a" / "versions").exists())
        self.assertFalse((mirror_dir / "course-a" / ".DS_Store").exists())
        self.assertFalse((mirror_dir / "course-a" / "assets" / "Thumbs.db").exists())
        self.assertFalse((mirror_dir / "course-a" / "assets" / "partial.tmp").exists())
        self.assertFalse((mirror_dir / "course-a" / "assets" / "evil-link.txt").exists())
        self.assertFalse((mirror_dir / "course-a" / "linked-dir").exists())
        self.assertFalse((mirror_dir / "stray-folder").exists())

        # 2. Second run with no changes -> 0 files copied, < 1s
        t0 = time.monotonic()
        res2 = self.syncer.run_sync(trigger="manual")
        elapsed = time.monotonic() - t0
        self.assertEqual(res2["copiedFiles"], 0)
        self.assertEqual(res2["skippedFiles"], 4)
        self.assertEqual(res2["copiedBytes"], 0)
        self.assertLess(elapsed, 1.0)

        # 3. Add 1 new PDF -> only that 1 file is copied
        pdf_path = self.content_dir / "course-a" / "assets" / "slides.pdf"
        pdf_bytes = b"%PDF-1.7\n" + b"X" * 8192
        pdf_path.write_bytes(pdf_bytes)
        res3 = self.syncer.run_sync(trigger="manual")
        self.assertEqual(res3["totalFiles"], 5)
        self.assertEqual(res3["copiedFiles"], 1)
        self.assertEqual(res3["skippedFiles"], 4)
        self.assertEqual((mirror_dir / "course-a" / "assets" / "slides.pdf").read_bytes(), pdf_bytes)

        # 4. Modify 1 existing file -> only that 1 file is re-copied
        new_html = "<h1>Updated chapter</h1><p>delta</p>"
        p1_path = self.content_dir / "course-a" / "pages" / "p1.html"
        p1_path.write_text(new_html, encoding="utf-8")
        # Bump mtime explicitly in case filesystem mtime granularity is coarse
        st = p1_path.stat()
        os.utime(p1_path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
        res4 = self.syncer.run_sync(trigger="manual")
        self.assertEqual(res4["copiedFiles"], 1)
        self.assertEqual(res4["skippedFiles"], 4)
        self.assertEqual((mirror_dir / "course-a" / "pages" / "p1.html").read_text(encoding="utf-8"), new_html)

        # 5. Append-only protection: deleting a source file must NOT delete its mirrored copy
        pdf_path.unlink()
        res5 = self.syncer.run_sync(trigger="manual")
        self.assertEqual(res5["totalFiles"], 4)
        self.assertTrue((mirror_dir / "course-a" / "assets" / "slides.pdf").is_file())

        # 6. Original untouched files in content_dir still have exact same size & mtime
        for rel in ("_media/cover.png", "course-a/assets/diagram.png", "course-a/manifest.json"):
            p = self.content_dir / rel
            st_now = p.lstat()
            self.assertEqual((st_now.st_size, st_now.st_mtime_ns), before_tree[rel])

    def test_strict_sha256_skips_mtime_only_touch_and_detects_same_size_edit(self) -> None:
        self.syncer.run_sync(strict_sha256=True, trigger="manual")
        target_src = self.content_dir / "course-a" / "assets" / "diagram.png"
        st0 = target_src.stat()

        # Touch mtime without changing content -> strict SHA-256 must skip copying!
        os.utime(target_src, ns=(st0.st_atime_ns, st0.st_mtime_ns + 5_000_000_000))
        res_touch = self.syncer.run_sync(strict_sha256=True, trigger="manual")
        self.assertEqual(res_touch["copiedFiles"], 0)
        self.assertEqual(res_touch["skippedFiles"], 4)

        # Overwrite with different bytes of the exact same size and bump mtime -> must re-copy!
        replacement = b"Z" * st0.st_size
        target_src.write_bytes(replacement)
        st1 = target_src.stat()
        os.utime(target_src, ns=(st1.st_atime_ns, st1.st_mtime_ns + 10_000_000_000))
        res_edit = self.syncer.run_sync(strict_sha256=True, trigger="manual")
        self.assertEqual(res_edit["copiedFiles"], 1)
        self.assertEqual(
            (self.syncer.resolve_mirror_dir() / "course-a" / "assets" / "diagram.png").read_bytes(),
            replacement,
        )

    def test_cancel_mid_sync_and_resume_skips_completed_files(self) -> None:
        # Seed several larger files and cancel after the first file finishes copying
        assets_dir = self.content_dir / "course-a" / "assets"
        for i in range(6):
            (assets_dir / f"clip-{i}.bin").write_bytes(bytes([65 + i]) * (128 * 1024))

        orig_copy = self.syncer._copy_file_atomic
        copied_calls = 0

        def _interrupting_copy(src_path, dest_path, src_st, *, compute_sha256=False):
            nonlocal copied_calls
            res = orig_copy(src_path, dest_path, src_st, compute_sha256=compute_sha256)
            copied_calls += 1
            if copied_calls == 2:
                self.syncer.cancel()
            return res

        self.syncer._copy_file_atomic = _interrupting_copy  # type: ignore[method-assign]
        res_cancel = self.syncer.run_sync(trigger="manual")
        self.assertTrue(res_cancel["cancelled"])
        self.assertEqual(res_cancel["copiedFiles"], 2)
        self.assertGreater(res_cancel["totalFiles"], 2)

        # No stray .koma-mirror-*.tmp files left behind
        mirror_dir = self.syncer.resolve_mirror_dir()
        leftovers = list(mirror_dir.rglob(".koma-mirror-*.tmp"))
        self.assertEqual(leftovers, [])

        # Resume with normal copy: the 2 already-copied files must be skipped!
        self.syncer._copy_file_atomic = orig_copy  # type: ignore[method-assign]
        res_resume = self.syncer.run_sync(trigger="manual")
        self.assertFalse(res_resume["cancelled"])
        self.assertEqual(res_resume["skippedFiles"], 2)
        self.assertEqual(res_resume["copiedFiles"], res_resume["totalFiles"] - 2)

    def test_target_symlink_escape_and_containment_blocked(self) -> None:
        # 1. Pre-existing symlink directory inside mirror_dir must NEVER allow writes outside mirror_dir
        mirror_dir = self.syncer.resolve_mirror_dir()
        mirror_dir.mkdir(parents=True, exist_ok=True)
        outside_escape = self.base / "outside-escape"
        outside_escape.mkdir()
        os.symlink(outside_escape, mirror_dir / "course-a")

        res = self.syncer.run_sync(trigger="manual")
        # _media/cover.png still mirrors safely, while course-a/* is skipped and never escapes
        self.assertTrue((mirror_dir / "_media" / "cover.png").is_file())
        self.assertEqual(list(outside_escape.rglob("*")), [])
        self.assertEqual(res["copiedFiles"], 1)

        # 2. Tampered mediaMirrorDir pointing to data_root, db_dir, content_dir, child, parent, or symlink must raise MediaMirrorError
        from server.media_mirror import MediaMirrorError, PREF_KEY_MEDIA_MIRROR_DIR
        from server.portable import write_local_prefs

        symlink_to_content = self.base / "symlink-to-content"
        os.symlink(self.content_dir, symlink_to_content)
        for bad_target in (
            self.data_root,
            self.db_dir,
            self.content_dir,
            self.content_dir / "nested",
            self.base,
            symlink_to_content,
            symlink_to_content / "sub",
        ):
            write_local_prefs({PREF_KEY_MEDIA_MIRROR_DIR: str(bad_target)}, self.layout.local_prefs_path)
            with self.assertRaises(MediaMirrorError, msg=f"Should reject mirror target {bad_target}"):
                self.syncer.run_sync(trigger="manual")
        write_local_prefs({PREF_KEY_MEDIA_MIRROR_DIR: ""}, self.layout.local_prefs_path)

    def test_strict_sha256_repairs_corrupted_mirror_file_and_hydrates_last_sync(self) -> None:
        self.syncer.run_sync(strict_sha256=True, trigger="manual")
        mirror_dir = self.syncer.resolve_mirror_dir()
        mirrored_diag = mirror_dir / "course-a" / "assets" / "diagram.png"
        orig_bytes = (self.content_dir / "course-a" / "assets" / "diagram.png").read_bytes()
        orig_st = mirrored_diag.stat()

        # Corrupt the mirrored copy while preserving exact size & mtime
        mirrored_diag.write_bytes(b"X" * len(orig_bytes))
        os.utime(mirrored_diag, ns=(orig_st.st_atime_ns, orig_st.st_mtime_ns))

        res_repair = self.syncer.run_sync(strict_sha256=True, trigger="manual")
        self.assertEqual(res_repair["copiedFiles"], 1)
        self.assertEqual(mirrored_diag.read_bytes(), orig_bytes)

        # Fresh instance hydrates lastSyncAt from persisted .mirror-index.json
        fresh = MediaMirrorSyncer(
            self.store,
            self.content_dir,
            layout=self.layout,
            local_prefs_path=self.layout.local_prefs_path,
            default_backup_dir=self.backup_dir,
            min_free_disk_bytes=1024,
        )
        self.assertIsNotNone(fresh.status()["lastSyncAt"])

    def test_coalesced_async_resync_mirrors_files_added_during_active_sync(self) -> None:
        self.syncer.update_config(enabled=True)
        entered = threading.Event()
        release = threading.Event()
        orig_copy = self.syncer._copy_file_atomic
        first_call = True

        def _slow_first_copy(src_path, dest_path, src_st, *, compute_sha256=False):
            nonlocal first_call
            if first_call:
                first_call = False
                entered.set()
                release.wait(timeout=5.0)
            return orig_copy(src_path, dest_path, src_st, compute_sha256=compute_sha256)

        self.syncer._copy_file_atomic = _slow_first_copy  # type: ignore[method-assign]
        start_res = self.syncer.start_async(trigger="manual")
        self.assertTrue(start_res["started"])
        self.assertTrue(start_res["running"])
        self.assertTrue(entered.wait(timeout=3.0))

        # Add a new file while the first pass is mid-copy and trigger an async coalesced sync
        late_file = self.content_dir / "course-a" / "assets" / "late-upload.png"
        late_file.write_bytes(b"\x89PNG\r\n\x1a\nlate-bytes")
        self.assertFalse(self.syncer.trigger_async("media_upload"))  # Coalesced while running

        release.set()
        mirrored_late = self.syncer.resolve_mirror_dir() / "course-a" / "assets" / "late-upload.png"
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline and (self.syncer.status()["running"] or not mirrored_late.is_file()):
            time.sleep(0.05)

        self.assertTrue(mirrored_late.is_file(), "Coalesced resync failed to mirror file added mid-sync")
        self.assertEqual(mirrored_late.read_bytes(), b"\x89PNG\r\n\x1a\nlate-bytes")


class MediaMirrorHttpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name).resolve()
        self.data_dir = self.base / "data"
        self.content_dir = self.base / "content"
        self.cache_dir = self.base / "cache"
        self.backup_dir = self.base / "backups"
        self.data_dir.mkdir(parents=True)
        self.content_dir.mkdir(parents=True)
        self.cache_dir.mkdir(parents=True)

        self._orig = (
            import_server.STORE,
            import_server.ROOT,
            import_server.DATA,
            import_server.CHAPTERS,
            import_server.SEARCH,
            import_server.AUTO_BACKUP,
            import_server.MEDIA_MIRROR,
        )
        prefs_path = self.cache_dir / "local-prefs.json"
        store = TaskStore(
            self.data_dir / "tasks.sqlite",
            content_root=self.content_dir,
            local_prefs_path=prefs_path,
        )
        chapters = Chapters(store, self.content_dir)
        search = SearchIndex(store, chapters, self.content_dir)
        store.search_index = search
        store.save_source(SourceConfig("src-m", "媒体测试书", "", kind="book"))
        (self.content_dir / "src-m" / "assets").mkdir(parents=True)
        (self.content_dir / "src-m" / "assets" / "hero.png").write_bytes(b"\x89PNG\r\n\x1a\nhero-bytes")

        auto_backup = AutoBackupManager(
            store,
            None,
            search_index=search,
            local_prefs_path=prefs_path,
            default_backup_dir=self.backup_dir,
            debounce_seconds=60.0,
        )
        media_mirror = MediaMirrorSyncer(
            store,
            self.content_dir,
            local_prefs_path=prefs_path,
            backup_dir_provider=auto_backup.resolve_backup_dir,
            min_free_disk_bytes=1024,
        )
        import_server.STORE = store
        import_server.ROOT = self.content_dir
        import_server.DATA = self.data_dir
        import_server.CHAPTERS = chapters
        import_server.SEARCH = search
        import_server.AUTO_BACKUP = auto_backup
        import_server.MEDIA_MIRROR = media_mirror

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        import_server.MEDIA_MIRROR.stop()
        self.server.shutdown()
        self.server.server_close()
        (
            import_server.STORE,
            import_server.ROOT,
            import_server.DATA,
            import_server.CHAPTERS,
            import_server.SEARCH,
            import_server.AUTO_BACKUP,
            import_server.MEDIA_MIRROR,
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

    def test_http_endpoints_config_auto_trigger_and_readonly_403(self) -> None:
        # 1. Default status: mediaMirrorEnabled is False
        st, status = self._req("GET", "/api/auto-backup/media-mirror/status")
        self.assertEqual(st, 200)
        self.assertFalse(status["enabled"])
        self.assertFalse(status["running"])

        # 2. Anti-recursion check on mediaMirrorDir
        st, _ = self._req("PUT", "/api/auto-backup/config", {"mediaMirrorDir": str(self.content_dir)})
        self.assertEqual(st, 400)

        # 3. Enable media mirror and set valid custom mirror dir
        custom_mirror = self.base / "custom-mirror"
        st, cfg = self._req(
            "PUT",
            "/api/auto-backup/config",
            {"mediaMirrorEnabled": True, "mediaMirrorDir": str(custom_mirror)},
        )
        self.assertEqual(st, 200)
        self.assertTrue(cfg["mediaMirrorEnabled"])
        self.assertEqual(cfg["mediaMirrorDir"], str(custom_mirror.resolve()))

        # 4. Run sync via HTTP (blocking=True for deterministic test)
        st, run_res = self._req("POST", "/api/auto-backup/media-mirror/run", {"blocking": True})
        self.assertEqual(st, 200)
        self.assertEqual(run_res["copiedFiles"], 1)
        self.assertTrue((custom_mirror / "src-m" / "assets" / "hero.png").is_file())

        # 5. Upload media via POST /api/media -> automatically triggers lightweight async incremental mirror!
        img_b64 = base64.b64encode(b"\x89PNG\r\n\x1a\nuploaded-via-api").decode("ascii")
        st, uploaded = self._req(
            "POST",
            "/api/media",
            {"filename": "note-pic.png", "contentType": "image/png", "data": img_b64},
        )
        self.assertEqual(st, 201)
        rel_media = uploaded["url"].removeprefix("/content/")
        deadline = time.monotonic() + 5.0
        mirrored_media = custom_mirror / rel_media
        while time.monotonic() < deadline and not mirrored_media.is_file():
            time.sleep(0.05)
        self.assertTrue(mirrored_media.is_file(), "Media upload did not trigger incremental mirror")

        # 6. Cancel endpoint works when idle
        st, cancel_res = self._req("POST", "/api/auto-backup/media-mirror/cancel", {})
        self.assertEqual(st, 200)
        self.assertFalse(cancel_res["running"])

        # 7. Read-only mode blocks /run, /cancel, and /config with HTTP 403
        orig_ro = os.environ.get("LEARNING_READ_ONLY")
        os.environ["LEARNING_READ_ONLY"] = "1"
        try:
            st_run, _ = self._req("POST", "/api/auto-backup/media-mirror/run", {})
            st_cancel, _ = self._req("POST", "/api/auto-backup/media-mirror/cancel", {})
            st_cfg, _ = self._req("PUT", "/api/auto-backup/config", {"mediaMirrorEnabled": False})
            st_get, ro_status = self._req("GET", "/api/auto-backup/media-mirror/status")
            self.assertEqual(st_run, 403)
            self.assertEqual(st_cancel, 403)
            self.assertEqual(st_cfg, 403)
            self.assertEqual(st_get, 200)
            self.assertTrue(ro_status["readOnly"])
            self.assertFalse(ro_status["enabled"])
        finally:
            if orig_ro is None:
                os.environ.pop("LEARNING_READ_ONLY", None)
            else:
                os.environ["LEARNING_READ_ONLY"] = orig_ro


if __name__ == "__main__":
    unittest.main()
