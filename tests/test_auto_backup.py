"""Tests for Phase 1 PC hot-data auto-backup, GFS retention, anti-recursion, and Time Machine restore."""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import import_server
from server.auto_backup import (
    SNAPSHOT_EXT,
    AutoBackupError,
    AutoBackupManager,
    read_snapshot_manifest,
    verify_and_extract_snapshot,
)
from server.chapters import Chapters
from server.mcp_auth import ensure_mcp_config
from server.models import SourceConfig
from server.portable import StorageLayout
from server.search_index import SearchIndex
from server.storage_paths import detect_cloud_sync_provider, validate_backup_directory
from server.task_store import TaskStore


class AutoBackupUnitTests(unittest.TestCase):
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
        self.chapters = Chapters(self.store, self.content_dir)
        self.search = SearchIndex(self.store, self.chapters, self.content_dir)
        self.store.search_index = self.search
        ensure_mcp_config(self.store)

        # Seed realistic hot library data
        grp = self.store.create_source_group("机器学习")
        self.store.save_source(SourceConfig("book-ml", "机器学习实战", "", kind="book", description="核心笔记"))
        self.store.set_source_group("book-ml", grp["id"])
        self.store.set_source_pinned("book-ml", True)
        ch = self.chapters.change("book-ml", None, "create", {"title": "第一章 梯度下降", "body": "<p>反向传播算法核心推导</p>"})
        self.page_id = ch["id"]
        self.chapters.reading_state("book-ml", self.page_id, {"note": "重点复习链式法则", "progress": 75, "bookmarked": True})
        self.store.save_note({
            "id": "note-alpha",
            "source_id": "book-ml",
            "page_id": self.page_id,
            "page_title": "第一章 梯度下降",
            "quote": "反向传播算法",
            "content": "这是原始便利贴内容",
            "color": "sage",
            "tags": ["核心", "算法"],
            "cloze": True,
        })
        self.search.rebuild_all()

        self.mgr = AutoBackupManager(
            self.store,
            self.layout,
            search_index=self.search,
            local_prefs_path=self.layout.local_prefs_path,
            default_backup_dir=self.backup_dir,
            debounce_seconds=0.15,
            max_wait_seconds=0.4,
            startup_delay_seconds=10.0,
        )

    def tearDown(self) -> None:
        self.mgr.stop()
        self.tmp.cleanup()

    def test_snapshot_format_sha256_and_sensitive_exclusion(self) -> None:
        res = self.mgr.create_snapshot(trigger="manual", tier="manual", force=True)
        self.assertFalse(res["skipped"])
        snap_path = self.backup_dir / res["filename"]
        self.assertTrue(snap_path.is_file())
        self.assertTrue(res["filename"].endswith(SNAPSHOT_EXT))

        manifest, payload = verify_and_extract_snapshot(snap_path)
        self.assertEqual(manifest["schemaVersion"], 1)
        self.assertEqual(manifest["backupFormatVersion"], 3)
        self.assertGreaterEqual(manifest["counts"]["sources"], 1)
        self.assertEqual(manifest["counts"]["sources"], len(self.store.list_sources()))
        self.assertEqual(manifest["counts"]["chapters"], 1)
        self.assertEqual(manifest["counts"]["notes"], 1)
        self.assertEqual(manifest["counts"]["readingStates"], 1)
        self.assertEqual(len(manifest["payload"]["sha256"]), 64)

        # Sensitive local secrets and FTS5 tables must never appear in backup.json
        raw_text = json.dumps(payload, ensure_ascii=False)
        self.assertNotIn(ensure_mcp_config(self.store)["token"], raw_text)
        self.assertNotIn("search_docs", raw_text)

        # Tampering with backup.json must be rejected by SHA-256 verification
        tampered = self.base / "tampered.koma-snap.zip"
        with zipfile.ZipFile(snap_path, "r") as src_zf, zipfile.ZipFile(tampered, "w", compression=zipfile.ZIP_DEFLATED) as dst_zf:
            dst_zf.writestr("manifest.json", src_zf.read("manifest.json"))
            dst_zf.writestr("backup.json", b'{"sources": []}')
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            verify_and_extract_snapshot(tampered)

    def test_deduplication_skips_unchanged_realtime_snapshot(self) -> None:
        first = self.mgr.create_snapshot(trigger="debounce", tier="realtime", force=False)
        self.assertFalse(first["skipped"])
        second = self.mgr.create_snapshot(trigger="debounce", tier="realtime", force=False)
        self.assertTrue(second["skipped"])
        self.assertEqual(second["reason"], "unchanged")
        self.assertEqual(len(self.mgr.list_snapshots()), 1)

    def test_debounce_max_wait_and_shutdown_flush(self) -> None:
        self.mgr.start()
        # Rapid mutations collapse into a single debounced snapshot
        for i in range(5):
            self.store.save_note({
                "id": f"note-burst-{i}",
                "source_id": "book-ml",
                "page_id": self.page_id,
                "page_title": "第一章 梯度下降",
                "quote": f"burst-{i}",
                "content": f"content-{i}",
                "color": "amber",
            })
            self.mgr.mark_dirty("note_create")
            time.sleep(0.02)

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline and len(self.mgr.list_snapshots()) < 1:
            time.sleep(0.05)
        self.assertEqual(len(self.mgr.list_snapshots()), 1)

        # Shutdown flush writes pending dirty data immediately
        self.store.save_note({
            "id": "note-shutdown",
            "source_id": "book-ml",
            "page_id": self.page_id,
            "page_title": "第一章 梯度下降",
            "quote": "shutdown-quote",
            "content": "saved-on-exit",
            "color": "sky",
        })
        self.mgr.mark_dirty("note_create")
        flushed = self.mgr.flush_if_dirty(reason="shutdown")
        self.assertIsNotNone(flushed)
        self.assertFalse(flushed["skipped"])
        self.assertEqual(len(self.mgr.list_snapshots()), 2)

    def test_gfs_retention_and_stale_tmp_cleanup(self) -> None:
        self.backup_dir.mkdir(parents=True, exist_ok=True)
        now = datetime(2026, 12, 27, 12, 0, 0, tzinfo=timezone.utc)

        def _write_fake_snap(idx: int, dt: datetime, tier: str = "realtime") -> Path:
            ts_tag = dt.strftime("%Y%m%d-%H%M%S")
            sid = f"{ts_tag}-{tier[:2]}-{idx:04x}"
            p = self.backup_dir / f"koma-snap-{sid}{SNAPSHOT_EXT}"
            payload_bytes = json.dumps({"formatVersion": 3, "sources": [], "notes": [{"id": f"n-{idx}"}]}).encode("utf-8")
            manifest = {
                "schemaVersion": 1,
                "backupFormatVersion": 3,
                "snapshotId": sid,
                "createdAt": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "tier": tier,
                "trigger": "debounce",
                "device": {"platform": "pc-darwin", "hostname": "test", "appVersion": "1.0.0", "libraryId": "lib-1"},
                "counts": {"sources": 0, "archivedSources": 0, "chapters": 0, "notes": 1, "readingStates": 0, "vocabulary": 0, "reviewSchedules": 0},
                "payload": {"file": "backup.json", "rawBytes": len(payload_bytes), "sha256": hashlib.sha256(payload_bytes).hexdigest()},
            }
            with zipfile.ZipFile(p, "w", compression=zipfile.ZIP_DEFLATED) as zf:
                zf.writestr("backup.json", payload_bytes)
                zf.writestr("manifest.json", json.dumps(manifest).encode("utf-8"))
            return p

        # Create 35 days of regular snapshots (2 per day on recent days) + 5 pre-restore snapshots
        idx = 0
        for day_offset in range(35):
            dt1 = now - timedelta(days=day_offset, hours=1)
            _write_fake_snap(idx, dt1, "realtime")
            idx += 1
            if day_offset < 5:
                dt2 = now - timedelta(days=day_offset, hours=4)
                _write_fake_snap(idx, dt2, "realtime")
                idx += 1
        for k in range(5):
            _write_fake_snap(idx, now - timedelta(minutes=k * 5), "pre-restore")
            idx += 1

        # Add one stale .tmp (older than 10 min) and one fresh .tmp
        stale_tmp = self.backup_dir / ".koma-snap-stale.tmp"
        stale_tmp.write_bytes(b"partial")
        old_mtime = time.time() - 900
        os.utime(stale_tmp, (old_mtime, old_mtime))

        fresh_tmp = self.backup_dir / ".koma-snap-fresh.tmp"
        fresh_tmp.write_bytes(b"active")

        prune_res = self.mgr.prune_snapshots(backup_dir=self.backup_dir)
        self.assertEqual(prune_res["deletedTemps"], 1)
        self.assertFalse(stale_tmp.exists())
        self.assertTrue(fresh_tmp.exists())

        kept = self.mgr.list_snapshots()
        kept_pre = [s for s in kept if s["tier"] == "pre-restore"]
        kept_reg = [s for s in kept if s["tier"] != "pre-restore"]
        self.assertEqual(len(kept_pre), 3)
        # 10 realtime + distinct daily/weekly union should be well-bounded (<= 21) and >= 10
        self.assertGreaterEqual(len(kept_reg), 10)
        self.assertLessEqual(len(kept_reg), 21)

    def test_anti_recursion_validation_and_cloud_detection(self) -> None:
        # Must reject active data_root, db_dir, content_dir, their subdirectories, and their ancestor!
        for bad in (
            self.data_root,
            self.db_dir,
            self.content_dir,
            self.content_dir / "nested-backup",
            self.base,  # ancestor of data_root!
        ):
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad}"):
                validate_backup_directory(str(bad), self.layout, create_if_missing=True)

        # Independent sibling directory is allowed
        good = self.base / "independent-backups"
        validated = validate_backup_directory(str(good), self.layout, create_if_missing=True)
        self.assertEqual(validated, good.resolve())

        # Cloud provider detection
        self.assertEqual(
            detect_cloud_sync_provider("/Users/demo/Library/Mobile Documents/com~apple~CloudDocs/KomaBackups")["id"],
            "icloud",
        )
        self.assertEqual(detect_cloud_sync_provider("/Users/demo/OneDrive/Koma")["id"], "onedrive")
        self.assertEqual(detect_cloud_sync_provider("/Users/demo/坚果云/Koma")["id"], "nutstore")

    def test_disk_space_circuit_breaker(self) -> None:
        tiny_mgr = AutoBackupManager(
            self.store,
            self.layout,
            local_prefs_path=self.layout.local_prefs_path,
            default_backup_dir=self.backup_dir,
            min_free_disk_bytes=10**18,  # impossibly high threshold
        )
        with self.assertRaisesRegex(AutoBackupError, "磁盘空间不足"):
            tiny_mgr.create_snapshot(trigger="manual", tier="manual", force=True)

    def test_time_machine_replace_and_merge_restore_with_pre_restore_and_fts5(self) -> None:
        token_before = ensure_mcp_config(self.store)["token"]
        snap1 = self.mgr.create_snapshot(trigger="manual", tier="manual", force=True)
        snap1_id = snap1["snapshotId"]

        # Mutate & delete data after snapshot 1
        self.store.delete_note("note-alpha")
        self.chapters.change("book-ml", self.page_id, "update", {"title": "被误改的标题", "body": "<p>错误内容</p>"})
        self.store.save_source(SourceConfig("book-extra", "新增临时书籍", "", kind="book"))
        self.search.rebuild_all()
        self.assertEqual(len(self.store.list_source_notes("book-ml")), 0)

        # Time Machine replace restore: restores exact snapshot 1 state, creates pre-restore, rebuilds FTS5
        res = self.mgr.restore_snapshot(snap1_id, mode="replace", rebuild_search_sync=True)
        self.assertTrue(res["ok"])
        self.assertTrue(res["preRestoreSnapshotId"])
        # mcp_token must remain untouched
        self.assertEqual(ensure_mcp_config(self.store)["token"], token_before)
        # Original note & chapter restored, temporary book-extra removed in replace mode
        notes = self.store.list_source_notes("book-ml")
        self.assertEqual(len(notes), 1)
        self.assertEqual(notes[0]["content"], "这是原始便利贴内容")
        self.assertIn("反向传播算法核心推导", self.chapters.body("book-ml", self.page_id)["body"])
        self.assertIsNone(self.store.get_source("book-extra"))
        # FTS5 search immediately finds the restored content
        hits = self.search.search("原始便利贴内容")["items"]
        self.assertTrue(any(h["itemId"] == "note-alpha" for h in hits))

        # Now test merge mode from the pre-restore snapshot: brings back book-extra while keeping note-alpha
        pre_id = res["preRestoreSnapshotId"]
        merge_res = self.mgr.restore_snapshot(pre_id, mode="merge", rebuild_search_sync=True)
        self.assertTrue(merge_res["ok"])
        self.assertIsNotNone(self.store.get_source("book-extra"))
        # note-alpha still exists because merge does not delete local records
        self.assertEqual(len(self.store.list_source_notes("book-ml")), 1)


class AutoBackupHttpTests(unittest.TestCase):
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
        )
        store = TaskStore(
            self.data_dir / "tasks.sqlite",
            content_root=self.content_dir,
            local_prefs_path=self.cache_dir / "local-prefs.json",
        )
        chapters = Chapters(store, self.content_dir)
        search = SearchIndex(store, chapters, self.content_dir)
        store.search_index = search
        store.save_source(SourceConfig("src-http", "HTTP测试书", "", kind="book"))
        ch = chapters.change("src-http", None, "create", {"title": "第一节", "body": "<p>HTTP正文</p>"})
        self.page_id = ch["id"]

        auto_backup = AutoBackupManager(
            store,
            None,
            search_index=search,
            local_prefs_path=self.cache_dir / "local-prefs.json",
            default_backup_dir=self.backup_dir,
            debounce_seconds=60.0,
        )
        import_server.STORE = store
        import_server.ROOT = self.content_dir
        import_server.DATA = self.data_dir
        import_server.CHAPTERS = chapters
        import_server.SEARCH = search
        import_server.AUTO_BACKUP = auto_backup

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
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

    def _req(self, method: str, path: str, body: dict | bytes | None = None, content_type: str = "application/json"):
        url = f"http://127.0.0.1:{self.port}{path}"
        raw = None
        headers = {}
        if isinstance(body, dict):
            raw = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        elif isinstance(body, bytes):
            raw = body
            headers["Content-Type"] = content_type
        req = urllib.request.Request(url, data=raw, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read()

    def test_all_seven_auto_backup_http_endpoints(self) -> None:
        # 1. GET /api/auto-backup/status
        st, raw = self._req("GET", "/api/auto-backup/status")
        self.assertEqual(st, 200)
        status = json.loads(raw)
        self.assertTrue(status["enabled"])
        self.assertEqual(status["health"], "ok")

        # 2. PUT /api/auto-backup/config (toggle + custom dir validation)
        custom_dir = self.base / "custom-snaps"
        st, raw = self._req("PUT", "/api/auto-backup/config", {"backupDir": str(custom_dir), "createIfMissing": True})
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(raw)["backupDir"], str(custom_dir.resolve()))

        # Anti-recursion via HTTP returns 400
        st, _ = self._req("PUT", "/api/auto-backup/config", {"backupDir": str(self.data_dir)})
        self.assertEqual(st, 400)

        # 3. POST /api/auto-backup/run
        st, raw = self._req("POST", "/api/auto-backup/run", {})
        self.assertEqual(st, 200)
        run_res = json.loads(raw)
        snap_id = run_res["snapshotId"]
        self.assertTrue(snap_id)

        # 4. GET /api/auto-backup/snapshots
        st, raw = self._req("GET", "/api/auto-backup/snapshots")
        self.assertEqual(st, 200)
        items = json.loads(raw)["items"]
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["snapshotId"], snap_id)

        # 5. GET /api/auto-backup/snapshots/:id/download
        st, snap_bytes = self._req("GET", f"/api/auto-backup/snapshots/{snap_id}/download")
        self.assertEqual(st, 200)
        self.assertGreater(len(snap_bytes), 100)

        # Mutate via POST /api/notes -> automatically marks AUTO_BACKUP dirty!
        st, _ = self._req("POST", "/api/notes", {
            "note": {
                "id": "n-http-1",
                "source_id": "src-http",
                "page_id": self.page_id,
                "page_title": "第一节",
                "quote": "HTTP",
                "content": "新建便利贴",
            }
        })
        self.assertEqual(st, 201)
        st, raw = self._req("GET", "/api/auto-backup/status")
        self.assertTrue(json.loads(raw)["dirty"])

        # 6. POST /api/auto-backup/restore (replace -> rolls back the newly added note)
        st, raw = self._req("POST", "/api/auto-backup/restore", {"snapshotId": snap_id, "mode": "replace"})
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(raw)["preRestoreSnapshotId"])
        self.assertEqual(len(import_server.STORE.list_source_notes("src-http")), 0)

        # 7. POST /api/auto-backup/import-restore (upload downloaded .koma-snap.zip)
        st, raw = self._req("POST", "/api/auto-backup/import-restore?mode=merge", snap_bytes, content_type="application/zip")
        self.assertEqual(st, 200)
        self.assertTrue(json.loads(raw)["ok"])

    def test_merge_restore_invalidates_fts5_and_rebuilds_search(self) -> None:
        # 1. Create a note, take a snapshot, then delete the note and rebuild FTS5 to mark index ready
        self._req("POST", "/api/notes", {
            "note": {
                "id": "n-merge-fts",
                "source_id": "src-http",
                "page_id": self.page_id,
                "page_title": "第一节",
                "quote": "合并索引",
                "content": "合并恢复后必须可检索的独特词条XYZ987",
            }
        })
        st, raw = self._req("POST", "/api/auto-backup/run", {})
        self.assertEqual(st, 200)
        snap_id = json.loads(raw)["snapshotId"]

        self._req("DELETE", "/api/notes/n-merge-fts")
        import_server.SEARCH.rebuild_all()
        self.assertTrue(import_server.SEARCH.is_ready())
        hits_before = import_server.SEARCH.search("独特词条XYZ987")["items"]
        self.assertFalse(any(h["itemId"] == "n-merge-fts" for h in hits_before))

        # 2. Restore via merge mode -> must invalidate search_index_version & trigger background rebuild
        st, raw = self._req("POST", "/api/auto-backup/restore", {"snapshotId": snap_id, "mode": "merge"})
        self.assertEqual(st, 200)

        # Wait for background FTS5 rebuild to finish
        deadline = time.time() + 10.0
        found = False
        while time.time() < deadline:
            hits = import_server.SEARCH.search("独特词条XYZ987")["items"]
            if any(h["itemId"] == "n-merge-fts" for h in hits):
                found = True
                break
            time.sleep(0.05)
        self.assertTrue(found, "merge restore did not rebuild FTS5 index for restored notes")

    def test_switch_backup_dir_resets_sha_cache_and_status(self) -> None:
        dir_a = self.base / "dir-a"
        dir_b = self.base / "dir-b"

        st, _ = self._req("PUT", "/api/auto-backup/config", {"backupDir": str(dir_a), "createIfMissing": True})
        self.assertEqual(st, 200)
        res_a = import_server.AUTO_BACKUP.create_snapshot(trigger="debounce", tier="realtime", force=False)
        self.assertFalse(res_a["skipped"])

        # Switch to a fresh empty directory B
        st, raw = self._req("PUT", "/api/auto-backup/config", {"backupDir": str(dir_b), "createIfMissing": True})
        self.assertEqual(st, 200)
        status_b = json.loads(raw)
        self.assertEqual(status_b["snapshotCount"], 0)
        self.assertIsNone(status_b["lastSnapshotAt"])
        self.assertIsNone(status_b["lastSnapshotId"])
        self.assertEqual(status_b["lastSnapshotBytes"], 0)

        # Automatic (non-forced) snapshot in new directory B must NOT be skipped as unchanged
        res_b = import_server.AUTO_BACKUP.create_snapshot(trigger="debounce", tier="realtime", force=False)
        self.assertFalse(res_b["skipped"])
        self.assertEqual(len(import_server.AUTO_BACKUP.list_snapshots()), 1)

    def test_run_endpoint_rejects_pre_restore_tier_spoofing(self) -> None:
        st, raw = self._req("POST", "/api/auto-backup/run", {"tier": "pre-restore", "trigger": "manual"})
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(raw)["manifest"]["tier"], "manual")


if __name__ == "__main__":
    unittest.main()
