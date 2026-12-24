"""Phase 1 tests: portable layout, 5-level discovery, lock, cross-platform portability, integrity check, shutdown."""
from __future__ import annotations

import errno
import hashlib
import http.client
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import zipfile
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path, PureWindowsPath
from unittest import mock

from server import import_server
from server.backup import create_backup_zip, restore_backup_zip
from server.chapters import Chapters
from server.dictionary import DictionaryService
from server.fetching import browser_profile
from server.file_commit import file_commit, recover, stage_prefix
from server.integrity_check import run_storage_integrity_check
from server.models import SourceConfig
from server.portable import (
    DataDirLock,
    DataDirLockConflict,
    PORTABLE_EXPORTS_TOKEN,
    detect_single_file_safe_mode,
    ensure_portable_manifest,
    read_local_prefs,
    resolve_storage_layout,
    resolve_version_file,
    sanitize_cross_platform_filename,
    short_version_hash,
    sqlite_readonly_uri,
)
from server.storage_paths import (
    get_default_export_dir,
    get_storage_paths_info,
    is_blocked_windows_path,
    sanitize_export_filename,
    save_to_default_export_dir,
    set_default_export_dir,
)
from server.task_store import TaskStore


class PortableLayoutAndLockTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_five_level_directory_resolution(self) -> None:
        proj = self.base / "repo"
        (proj / "server" / "data").mkdir(parents=True)
        (proj / "public" / "content").mkdir(parents=True)
        home = self.base / "home"
        home.mkdir()
        app_dir = self.base / "portable-app"
        app_dir.mkdir()
        bootstrap = self.base / "cfg" / "bootstrap.json"
        bootstrap.parent.mkdir(parents=True)

        # Level 5: legacy dev fallback (when not packaged and OS std not initialized)
        l5 = resolve_storage_layout(
            env={},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="darwin",
            home_dir=home,
            bootstrap_path=bootstrap,
            prefer_os_standard=False,
        )
        self.assertEqual(l5.mode, "legacy_dev")
        self.assertEqual(l5.source, "legacy_dev")
        self.assertFalse(l5.unified)
        self.assertEqual(l5.data_root, proj / "server" / "data")
        self.assertEqual(l5.content_dir, proj / "public" / "content")

        # Level 4: OS standard directory (packaged mode)
        l4 = resolve_storage_layout(
            env={},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="win32",
            home_dir=home,
            bootstrap_path=bootstrap,
            prefer_os_standard=True,
        )
        self.assertEqual(l4.mode, "standard")
        self.assertEqual(l4.source, "os_standard")
        self.assertTrue(l4.unified)
        self.assertEqual(l4.db_path, l4.data_root / "db" / "tasks.sqlite")
        self.assertEqual(l4.content_dir, l4.data_root / "content")
        self.assertEqual(l4.dict_dir, l4.data_root / "dict")

        # Level 3: bootstrap.json customDataDir
        ext_drive = self.base / "usb-drive" / "my-data"
        bootstrap.write_text(json.dumps({"customDataDir": str(ext_drive)}), encoding="utf-8")
        l3 = resolve_storage_layout(
            env={},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="linux",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l3.source, "bootstrap")
        self.assertEqual(l3.data_root, ext_drive)
        self.assertTrue(l3.unified)

        # Level 2: portable.flag next to executable overrides bootstrap.json
        (app_dir / "portable.flag").write_text("", encoding="utf-8")
        l2 = resolve_storage_layout(
            env={},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="win32",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l2.mode, "portable")
        self.assertEqual(l2.source, "portable_dir")
        self.assertEqual(l2.data_root.resolve(), (app_dir / "data").resolve())

        # Level 2 macOS .app inside /Applications must ignore portable detection
        mac_app_in_apps = Path("/Applications/LearningLibrary.app/Contents/MacOS")
        l2_mac_ignored = resolve_storage_layout(
            env={},
            executable_dir=mac_app_in_apps,
            project_root=proj,
            platform_name="darwin",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l2_mac_ignored.source, "bootstrap")

        # Level 1b: LEARNING_HOME overrides portable.flag
        explicit_home = self.base / "explicit-home"
        l1_home = resolve_storage_layout(
            env={"LEARNING_HOME": str(explicit_home)},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="darwin",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l1_home.mode, "explicit")
        self.assertEqual(l1_home.source, "env_home")
        self.assertEqual(l1_home.data_root, explicit_home)

        # Level 1c: Legacy LEARNING_DATA_DIR + LEARNING_CONTENT_DIR
        l1_legacy = resolve_storage_layout(
            env={
                "LEARNING_DATA_DIR": str(self.base / "ld"),
                "LEARNING_CONTENT_DIR": str(self.base / "lc"),
            },
            executable_dir=app_dir,
            project_root=proj,
            platform_name="darwin",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l1_legacy.mode, "legacy_dev")
        self.assertEqual(l1_legacy.source, "env_legacy")
        self.assertFalse(l1_legacy.unified)

        # Level 1a: CLI --data-dir beats everything
        cli_dir = self.base / "cli-data"
        l1_cli = resolve_storage_layout(
            cli_data_dir=cli_dir,
            env={"LEARNING_HOME": str(explicit_home)},
            executable_dir=app_dir,
            project_root=proj,
            platform_name="darwin",
            home_dir=home,
            bootstrap_path=bootstrap,
        )
        self.assertEqual(l1_cli.source, "arg")
        self.assertEqual(l1_cli.data_root, cli_dir)

    def test_portable_manifest_and_lock_conflict_and_takeover(self) -> None:
        data_root = self.base / "portable-data"
        manifest = ensure_portable_manifest(data_root)
        self.assertEqual(manifest["layoutVersion"], 1)
        self.assertTrue(manifest["libraryId"])
        # Idempotent re-read keeps same libraryId
        manifest2 = ensure_portable_manifest(data_root)
        self.assertEqual(manifest["libraryId"], manifest2["libraryId"])

        # Lock acquire & live conflict detection
        lock1 = DataDirLock(data_root, hostname="mac-a")
        lock1.acquire()
        self.assertTrue((data_root / ".lock").is_file())

        # Another host sees live conflict
        lock2 = DataDirLock(data_root, hostname="win-b")
        with self.assertRaises(DataDirLockConflict):
            lock2.acquire()

        # Same host with live current PID sees live conflict
        lock3 = DataDirLock(data_root, hostname="mac-a")
        with self.assertRaises(DataDirLockConflict):
            lock3.acquire()

        # Force acquire succeeds
        lock2.acquire(force=True)
        self.assertEqual(lock2.read_existing()["host"], "win-b")
        lock2.release()
        self.assertFalse((data_root / ".lock").exists())

        # Stale lock (> 60s old) is automatically taken over
        stale_ts = (datetime.now(timezone.utc) - timedelta(seconds=120)).isoformat()
        (data_root / ".lock").write_text(
            json.dumps({
                "instanceId": "old-inst",
                "host": "remote-pc",
                "os": "Windows",
                "pid": 999999,
                "startedAt": stale_ts,
                "heartbeatAt": stale_ts,
            }),
            encoding="utf-8",
        )
        lock4 = DataDirLock(data_root, hostname="mac-a")
        lock4.acquire()
        self.assertEqual(lock4.read_existing()["instanceId"], lock4.instance_id)
        lock4.release()

        # Dead PID on same host with fresh heartbeat is also taken over
        fresh_ts = datetime.now(timezone.utc).isoformat()
        (data_root / ".lock").write_text(
            json.dumps({
                "instanceId": "dead-local",
                "host": "mac-a",
                "os": "Darwin",
                "pid": 99999999,
                "startedAt": fresh_ts,
                "heartbeatAt": fresh_ts,
            }),
            encoding="utf-8",
        )
        lock5 = DataDirLock(data_root, hostname="mac-a")
        lock5.acquire()
        self.assertEqual(lock5.read_existing()["instanceId"], lock5.instance_id)
        lock5.release()


class DataLayerPortabilityTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_file_commit_relative_paths_and_cross_machine_move_recovery(self) -> None:
        # Simulate portable unified layout: data/db/tasks.sqlite + data/content/...
        data_a = self.base / "machine_a" / "data"
        db_a = data_a / "db" / "tasks.sqlite"
        content_a = data_a / "content"
        content_a.mkdir(parents=True)
        store_a = TaskStore(db_a, data_root=data_a, content_root=content_a, storage_mode="portable")
        prefix_a = stage_prefix(store_a)

        src_file = self.base / "payload.html"
        src_file.write_bytes(b"<h1>portable recovery</h1>")

        # Simulate crash right after DB commit before publish completes
        with mock.patch("server.file_commit.publish", side_effect=OSError("simulated power loss")):
            with self.assertRaises(RuntimeError):
                with file_commit(store_a, content_a, [(src_file, "src1/pages/p1.html")]):
                    pass

        # Verify pending_files stored relative POSIX paths (no machine_a absolute path!)
        with sqlite3.connect(db_a) as conn:
            row = conn.execute("SELECT stage, target FROM pending_files").fetchone()
        self.assertIsNotNone(row)
        self.assertNotIn("machine_a", row[0])
        self.assertNotIn("machine_a", row[1])
        self.assertEqual(row[1], "content/src1/pages/p1.html")

        # Now copy entire data/ folder to a completely different path (simulating USB -> new PC)
        data_b = self.base / "machine_b_usb" / "data"
        shutil.copytree(data_a, data_b)
        db_b = data_b / "db" / "tasks.sqlite"
        content_b = data_b / "content"

        store_b = TaskStore(db_b, data_root=data_b, content_root=content_b, storage_mode="portable")
        self.assertEqual(stage_prefix(store_b), prefix_a)  # stable library_id UUID!
        recovered_file = content_b / "src1" / "pages" / "p1.html"
        self.assertTrue(recovered_file.is_file())
        self.assertEqual(recovered_file.read_bytes(), b"<h1>portable recovery</h1>")

    def test_file_commit_legacy_absolute_path_recovery(self) -> None:
        data = self.base / "legacy"
        data.mkdir()
        db_path = data / "tasks.sqlite"
        store = TaskStore(db_path)
        stage_dir = data / (stage_prefix(store) + "legacy01")
        stage_dir.mkdir()
        stage_file = stage_dir / "0"
        stage_file.write_bytes(b"legacy-data")
        target_file = data / "restored.txt"
        checksum = hashlib.sha256(b"legacy-data").hexdigest()
        with store.db() as conn:
            conn.execute(
                "INSERT INTO pending_files VALUES(?,?,?)",
                (str(stage_file.resolve()), str(target_file.resolve()), checksum),
            )
        recover(store)
        self.assertTrue(target_file.is_file())
        self.assertEqual(target_file.read_bytes(), b"legacy-data")

    def test_exfat_os_link_fallback_and_windows_protection_and_local_prefs(self) -> None:
        data_root = self.base / "portable" / "data"
        cache_dir = self.base / "cache"
        prefs_path = cache_dir / "local-prefs.json"
        store = TaskStore(
            data_root / "db" / "tasks.sqlite",
            data_root=data_root,
            content_root=data_root / "content",
            storage_mode="portable",
            local_prefs_path=prefs_path,
        )

        # 1. portable://exports stored in shared DB, resolves to data/exports
        raw_saved = set_default_export_dir(store, PORTABLE_EXPORTS_TOKEN)
        self.assertEqual(raw_saved, PORTABLE_EXPORTS_TOKEN)
        self.assertEqual(store.get_meta("default_export_dir"), PORTABLE_EXPORTS_TOKEN)
        self.assertEqual(get_default_export_dir(store), str((data_root / "exports").resolve()))

        # 2. Machine-local absolute path goes to local-prefs.json, NOT shared DB
        local_exp = self.base / "my-local-exports"
        local_exp.mkdir()
        set_default_export_dir(store, str(local_exp))
        self.assertEqual(store.get_meta("default_export_dir"), "")
        self.assertEqual(read_local_prefs(prefs_path).get("defaultExportDir"), str(local_exp.resolve()))

        # 3. exFAT/FAT32 os.link ENOTSUP fallback succeeds without clobbering existing file
        existing = local_exp / "notes.md"
        existing.write_bytes(b"original")
        with mock.patch("server.storage_paths.os.link", side_effect=OSError(errno.ENOTSUP, "Operation not supported")):
            res = save_to_default_export_dir(store, "notes.md", data=b"from-exfat")
        self.assertEqual(res["filename"], "notes (1).md")
        self.assertEqual(existing.read_bytes(), b"original")
        self.assertEqual(Path(res["savedPath"]).read_bytes(), b"from-exfat")

        # 4. Windows & Linux system path protection
        for bad_win in (
            r"C:\Windows",
            r"C:\Windows\System32",
            r"C:\Program Files\MyApp",
            r"C:\Program Files (x86)\Foo",
            r"C:\ProgramData\Secret",
            r"C:\\",
            r"C:\Users\Alice\AppData\Local\Microsoft\Credentials",
        ):
            with self.subTest(bad_win=bad_win):
                self.assertIsNotNone(is_blocked_windows_path(bad_win))
                with self.assertRaises(ValueError):
                    set_default_export_dir(store, bad_win)

        # 5. Windows reserved names & illegal filename sanitization
        self.assertEqual(sanitize_cross_platform_filename("CON.txt"), "_CON.txt")
        self.assertEqual(sanitize_cross_platform_filename("nul"), "_nul")
        self.assertEqual(sanitize_export_filename("COM1.md"), "_COM1.md")
        self.assertEqual(sanitize_export_filename("LPT9.zip"), "_LPT9.zip")
        self.assertEqual(sanitize_export_filename("hello . "), "hello")

        # 6. Storage paths info exposes cross-platform flags
        info = get_storage_paths_info(store, data_root, data_root / "content")
        self.assertTrue(info["canOpenInFileManager"])
        self.assertTrue(info["canOpenInFinder"])
        self.assertEqual(info["storageMode"], "portable")
        self.assertTrue(info["singleFileSafeMode"])
        self.assertEqual(info["journalMode"], "DELETE")

    def test_sqlite_readonly_uri_and_dictionary_portable_path(self) -> None:
        # Path with spaces and special chars
        weird_dir = self.base / "dir with spaces #1"
        weird_dir.mkdir()
        dict_dir = weird_dir / "dict"
        dict_dir.mkdir()
        db_file = dict_dir / "ecdict.db"
        with sqlite3.connect(db_file) as conn:
            conn.execute(
                "CREATE TABLE stardict(word TEXT, phonetic TEXT, definition TEXT, translation TEXT, "
                "pos TEXT, collins INT, oxford INT, tag TEXT, bnc INT, frq INT, exchange TEXT)"
            )
            conn.execute(
                "INSERT INTO stardict VALUES('portable','pɔːtəbl','easy to carry','便携的','a',1,1,'cet4',100,100,'')"
            )

        uri = sqlite_readonly_uri(db_file)
        self.assertTrue(uri.startswith("file:///"))
        self.assertTrue(uri.endswith("?mode=ro"))
        self.assertIn("%23", uri)  # '#' properly percent-encoded

        # Simulated Windows path URI format
        win_uri = f"{PureWindowsPath(r'C:\Users\Test #1\data\dict\ecdict.db').as_uri()}?mode=ro"
        self.assertEqual(win_uri, "file:///C:/Users/Test%20%231/data/dict/ecdict.db?mode=ro")

        svc = DictionaryService(weird_dir)
        self.assertEqual(svc.db_path, db_file)
        st = svc.status()
        self.assertTrue(st["available"])
        self.assertEqual(st["entries"], 1)

    def test_safe_journal_mode_detection_and_wal_checkpoint(self) -> None:
        self.assertEqual(detect_single_file_safe_mode(Path("/tmp/a/tasks.sqlite"), mode="portable"), (True, "portable"))
        self.assertEqual(
            detect_single_file_safe_mode(Path("/Users/u/OneDrive/ll/tasks.sqlite"), platform_name="darwin"),
            (True, "cloud_sync"),
        )
        self.assertEqual(
            detect_single_file_safe_mode(Path("/Volumes/USB_DISK/data/db/tasks.sqlite"), platform_name="darwin"),
            (True, "removable_media"),
        )
        self.assertEqual(
            detect_single_file_safe_mode(Path("/media/user/usb/tasks.sqlite"), platform_name="linux"),
            (True, "removable_media"),
        )

        # Normal WAL store checkpoint
        wal_store = TaskStore(self.base / "wal" / "tasks.sqlite")
        self.assertEqual(wal_store.journal_mode, "WAL")
        wal_store.set_meta("k", "v")
        cp = wal_store.checkpoint("TRUNCATE")
        self.assertTrue(cp["ok"])

        # Portable DELETE store
        del_store = TaskStore(self.base / "port" / "tasks.sqlite", storage_mode="portable")
        self.assertEqual(del_store.journal_mode, "DELETE")
        self.assertTrue(del_store.single_file_safe_mode)

    def test_browser_profile_cache_migration_and_legacy_fallback(self) -> None:
        data_dir = self.base / "data"
        cache_dir = self.base / "local-cache"
        data_dir.mkdir()
        src = SourceConfig("s1", "S1", "https://example.com")

        # Default uses local cache dir when LEARNING_CACHE_DIR is set
        with mock.patch.dict(os.environ, {"LEARNING_CACHE_DIR": str(cache_dir)}):
            prof = browser_profile(src, data_dir)
        self.assertEqual(prof, (cache_dir / "browser-profiles" / "s1").resolve())

        # Legacy existing profile under data_dir is preserved smoothly
        legacy = data_dir / "browser-profiles" / "s1"
        legacy.mkdir(parents=True)
        with mock.patch.dict(os.environ, {"LEARNING_CACHE_DIR": str(cache_dir)}):
            prof_legacy = browser_profile(src, data_dir)
        self.assertEqual(prof_legacy, legacy.resolve())

    def test_short_version_hash_and_legacy_64_char_compat(self) -> None:
        folder = self.base / "src"
        checksum = hashlib.sha256(b"hello").hexdigest()
        self.assertEqual(len(short_version_hash(checksum)), 16)

        # New path uses 16-char hash
        resolved_new = resolve_version_file(folder, "p1", checksum)
        self.assertEqual(resolved_new, folder / f"versions/p1/{checksum[:16]}.html")

        # Legacy 64-char file is still found if 16-char does not exist
        legacy_file = folder / f"versions/p1/{checksum}.html"
        legacy_file.parent.mkdir(parents=True)
        legacy_file.write_text("old", encoding="utf-8")
        self.assertEqual(resolve_version_file(folder, "p1", checksum), legacy_file)


class IntegrityCheckShutdownAndBackupTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.data_dir = self.base / "data"
        self.content_dir = self.data_dir / "content"
        self.data_dir.mkdir(parents=True)
        self.content_dir.mkdir(parents=True)
        self.store = TaskStore(
            self.data_dir / "db" / "tasks.sqlite",
            data_root=self.data_dir,
            content_root=self.content_dir,
            storage_mode="portable",
        )
        self.chapters = Chapters(self.store, self.content_dir)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_integrity_check_quick_and_deep_detects_missing_corrupted_and_portability(self) -> None:
        src = SourceConfig("s-int", "完整性测试", "https://example.com", kind="book")
        self.store.save_source(src)
        page_path = self.content_dir / "s-int" / "pages" / "p1.html"
        page_path.parent.mkdir(parents=True)
        content_bytes = b"<p>ok</p>"
        page_path.write_bytes(content_bytes)
        good_sha = hashlib.sha256(content_bytes).hexdigest()

        with self.store.db() as conn:
            conn.execute(
                "INSERT INTO imported_pages(id,task_id,source_id,parent_id,title,slug,page_type,original_url,"
                "local_path,checksum,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                ("p1", "t1", "s-int", None, "P1", "p1", "article", "https://example.com/p1",
                 "pages/p1.html", good_sha, "ok", "2026-01-01T00:00:00Z"),
            )

        # Clean state passes both quick and deep
        r_ok = run_storage_integrity_check(self.store, self.content_dir, mode="deep")
        self.assertTrue(r_ok["ok"])
        self.assertEqual(r_ok["summary"]["missingCount"], 0)
        self.assertEqual(r_ok["summary"]["corruptedCount"], 0)
        self.assertEqual(r_ok["summary"]["hashedFiles"], 1)

        # Corrupt file -> quick passes, deep catches SHA-256 mismatch
        page_path.write_bytes(b"<p>corrupted!</p>")
        r_quick = run_storage_integrity_check(self.store, self.content_dir, mode="quick")
        self.assertEqual(r_quick["summary"]["corruptedCount"], 0)
        r_deep = run_storage_integrity_check(self.store, self.content_dir, mode="deep")
        self.assertFalse(r_deep["ok"])
        self.assertEqual(r_deep["summary"]["corruptedCount"], 1)

        # Delete file -> missingCount = 1
        page_path.unlink()
        r_missing = run_storage_integrity_check(self.store, self.content_dir, mode="quick")
        self.assertFalse(r_missing["ok"])
        self.assertEqual(r_missing["summary"]["missingCount"], 1)

        # Portability issues: Windows reserved name & > 180 char relative path
        reserved_file = self.content_dir / "s-int" / "CON.txt"
        reserved_file.write_text("bad", encoding="utf-8")
        long_dir = self.content_dir / "s-int" / ("a" * 100) / ("b" * 100)
        long_dir.mkdir(parents=True)
        (long_dir / "file.txt").write_text("long", encoding="utf-8")
        r_port = run_storage_integrity_check(self.store, self.content_dir, mode="quick")
        kinds = {item["kind"] for item in r_port["portabilityIssues"]}
        self.assertIn("windows_reserved_name", kinds)
        self.assertIn("path_too_long", kinds)

    def test_http_integrity_check_and_prepare_shutdown_with_token(self) -> None:
        orig_data = import_server.DATA
        orig_root = import_server.ROOT
        orig_store = import_server.STORE
        orig_chapters = import_server.CHAPTERS
        orig_lock = import_server.DATA_LOCK
        lock = DataDirLock(self.data_dir)
        lock.acquire()

        import_server.DATA = self.data_dir
        import_server.ROOT = self.content_dir
        import_server.STORE = self.store
        import_server.CHAPTERS = self.chapters
        import_server.DATA_LOCK = lock
        httpd = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            def req(method: str, path: str, body: dict | None = None, headers: dict | None = None):
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
                hdrs = dict(headers or {})
                raw = None
                if body is not None:
                    raw = json.dumps(body).encode("utf-8")
                    hdrs["Content-Type"] = "application/json"
                    hdrs["Content-Length"] = str(len(raw))
                conn.request(method, path, body=raw, headers=hdrs)
                resp = conn.getresponse()
                data = json.loads(resp.read().decode("utf-8"))
                conn.close()
                return resp.status, data

            # 1. GET /api/health
            st, health = req("GET", "/api/health")
            self.assertEqual(st, 200)
            self.assertTrue(health["ok"])

            # 2. GET /api/storage/integrity-check
            st, check = req("GET", "/api/storage/integrity-check?mode=quick")
            self.assertEqual(st, 200)
            self.assertTrue(check["ok"])
            self.assertIn("orphanMedia", check)

            # 3. POST /api/system/prepare-shutdown with internal token enforcement
            with mock.patch.dict(os.environ, {"LEARNING_INTERNAL_TOKEN": "secret-tok-123"}):
                st_unauth, _ = req("POST", "/api/system/prepare-shutdown", {"mode": "migrate"})
                self.assertEqual(st_unauth, 401)

                st_mig, mig = req(
                    "POST",
                    "/api/system/prepare-shutdown",
                    {"mode": "migrate"},
                    headers={"X-Learning-Token": "secret-tok-123"},
                )
                self.assertEqual(st_mig, 200)
                self.assertTrue(mig["safeToCopy"])
                self.assertFalse(mig["lockReleased"])  # migrate keeps lock held

                st_shut, shut = req(
                    "POST",
                    "/api/system/prepare-shutdown",
                    {"mode": "shutdown"},
                    headers={"Authorization": "Bearer secret-tok-123"},
                )
                self.assertEqual(st_shut, 200)
                self.assertTrue(shut["lockReleased"])
                self.assertFalse((self.data_dir / ".lock").exists())
        finally:
            httpd.shutdown()
            httpd.server_close()
            lock.release()
            import_server.DATA = orig_data
            import_server.ROOT = orig_root
            import_server.STORE = orig_store
            import_server.CHAPTERS = orig_chapters
            import_server.DATA_LOCK = orig_lock

    def test_dynamic_port_zero_subprocess_boot_and_clean_shutdown(self) -> None:
        portable_home = self.base / "subproc-home"
        ready_file = self.base / "ready.json"
        env = {
            **os.environ,
            "LEARNING_HOME": str(portable_home),
            "LEARNING_CACHE_DIR": str(self.base / "subproc-cache"),
            "LEARNING_PORT": "0",
            "LEARNING_READY_FILE": str(ready_file),
            "LEARNING_INTERNAL_TOKEN": "boot-tok",
        }
        env.pop("LEARNING_DATA_DIR", None)
        env.pop("LEARNING_CONTENT_DIR", None)

        proc = subprocess.Popen(
            [sys.executable, "-m", "server.import_server"],
            cwd=str(Path(__file__).resolve().parents[1]),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        try:
            deadline = time.monotonic() + 15.0
            while not ready_file.is_file() and time.monotonic() < deadline:
                if proc.poll() is not None:
                    out, err = proc.communicate(timeout=2)
                    self.fail(f"Server exited early: {err.decode('utf-8', 'replace')}")
                time.sleep(0.1)
            self.assertTrue(ready_file.is_file(), "Server did not write ready file in time")
            info = json.loads(ready_file.read_text(encoding="utf-8"))
            port = int(info["port"])
            self.assertGreater(port, 0)
            self.assertTrue((portable_home / ".portable-manifest.json").is_file())
            self.assertTrue((portable_home / ".lock").is_file())

            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            conn.request("GET", "/api/health")
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            conn.close()

            # Trigger graceful shutdown via prepare-shutdown then terminate
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
            body = json.dumps({"mode": "shutdown"}).encode("utf-8")
            conn.request(
                "POST",
                "/api/system/prepare-shutdown",
                body=body,
                headers={
                    "Content-Type": "application/json",
                    "Content-Length": str(len(body)),
                    "X-Learning-Token": "boot-tok",
                },
            )
            resp = conn.getresponse()
            self.assertEqual(resp.status, 200)
            conn.close()
            self.assertFalse((portable_home / ".lock").exists())
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=8)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=4)
            if proc.stdout:
                proc.stdout.close()
            if proc.stderr:
                proc.stderr.close()

    def test_pc_android_backup_zip_contract_roundtrip(self) -> None:
        """Verify portable unified layout produces formatVersion=2 ZIP with POSIX relative paths."""
        src = SourceConfig("bk-src", "互导测试书", "https://example.com", kind="book")
        self.store.save_source(src)
        ch = self.chapters.change("bk-src", None, "create", {"title": "第一章", "body": "# Hello\n\n跨端互导测试"})
        self.store.save_note({
            "id": "n-1",
            "source_id": "bk-src",
            "page_id": ch["id"],
            "page_title": "第一章",
            "quote": "跨端",
            "content": "笔记内容",
            "color": "amber",
            "style": "highlight",
            "tags": ["portable"],
        })

        zip_path, _filename, _meta = create_backup_zip(self.store, self.content_dir)
        try:
            with zipfile.ZipFile(zip_path, "r") as zf:
                names = zf.namelist()
                self.assertIn("backup.json", names)
                self.assertIn("backup_meta.json", names)
                for name in names:
                    self.assertNotIn("\\", name)
                    self.assertFalse(name.startswith("/"))
                payload = json.loads(zf.read("backup.json").decode("utf-8"))
                self.assertEqual(payload["formatVersion"], 2)

            # Restore into a fresh portable store
            target_root = self.base / "restored" / "data"
            target_store = TaskStore(
                target_root / "db" / "tasks.sqlite",
                data_root=target_root,
                content_root=target_root / "content",
                storage_mode="portable",
            )
            restore_backup_zip(target_store, target_root / "content", zip_path)
            restored_sources = target_store.list_sources()
            self.assertTrue(any(s["id"] == "bk-src" for s in restored_sources))
            restored_notes = target_store.list_source_notes("bk-src")
            self.assertEqual(len(restored_notes), 1)
            self.assertEqual(restored_notes[0]["content"], "笔记内容")
        finally:
            zip_path.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
