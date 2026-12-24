import tempfile
import unittest
from pathlib import Path

from server.chapters import Chapters
from server.lan_transfer import LanTransferManager
from server.task_store import TaskStore


class TestPortablePhase4LanApk(unittest.TestCase):
    def test_standalone_apk_discovery_custom_cache_data_priority(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data_dir = root / "data"
            content_dir = data_dir / "content"
            cache_dir = root / "cache"
            prefs_path = cache_dir / "local-prefs.json"
            data_dir.mkdir(parents=True)
            content_dir.mkdir(parents=True)
            cache_dir.mkdir(parents=True)

            store = TaskStore(data_dir / "tasks.sqlite")
            chapters = Chapters(content_dir, store)
            # Point project_root to an empty temp dir with NO android/ source tree
            empty_proj = root / "standalone-app"
            empty_proj.mkdir()

            mgr = LanTransferManager(
                store,
                chapters,
                content_dir,
                data_dir,
                project_root=empty_proj,
                cache_dir=cache_dir,
                local_prefs_path=prefs_path,
            )

            # 1. No APK anywhere -> unavailable
            st = mgr.status()
            self.assertFalse(st["latestApk"]["available"])
            self.assertEqual(st["configuredApkPath"], "")
            self.assertTrue(st["apkCacheDir"].endswith("apk"))

            # 2. Place APK in data/apk/ -> discovered as "data"
            (data_dir / "apk").mkdir()
            data_apk = data_dir / "apk" / "learning-library-v0.9.3-android.apk"
            data_apk.write_bytes(b"PK\x03\x04DATAAPK")
            st = mgr.status()
            self.assertTrue(st["latestApk"]["available"])
            self.assertEqual(st["latestApk"]["source"], "data")
            self.assertEqual(st["latestApk"]["versionName"], "0.9.3")

            # 3. Place APK in local cache dir cache/apk/ -> higher priority than data/apk/
            (cache_dir / "apk").mkdir()
            cache_apk = cache_dir / "apk" / "learning-library-v0.9.4-android.apk"
            cache_apk.write_bytes(b"PK\x03\x04CACHEAPK")
            st = mgr.status()
            self.assertEqual(st["latestApk"]["source"], "cache")
            self.assertEqual(st["latestApk"]["versionName"], "0.9.4")

            # 4. Explicitly configure a custom APK path -> highest priority & persisted to local-prefs.json
            custom_apk = root / "downloads" / "learning-library-v1.0.0-android.apk"
            custom_apk.parent.mkdir()
            custom_apk.write_bytes(b"PK\x03\x04CUSTOMAPK")
            st = mgr.set_apk_path(str(custom_apk))
            self.assertEqual(st["latestApk"]["source"], "custom")
            self.assertEqual(st["latestApk"]["versionName"], "1.0.0")
            self.assertEqual(st["configuredApkPath"], str(custom_apk.resolve()))

            # 5. Reload new manager with same local-prefs.json -> remembers custom APK
            mgr2 = LanTransferManager(
                store,
                chapters,
                content_dir,
                data_dir,
                project_root=empty_proj,
                cache_dir=cache_dir,
                local_prefs_path=prefs_path,
            )
            self.assertEqual(mgr2.status()["latestApk"]["source"], "custom")
            self.assertEqual(mgr2.status()["latestApk"]["versionName"], "1.0.0")

            # 6. Invalid extension or missing file rejected
            with self.assertRaises(ValueError):
                mgr2.set_apk_path(str(root / "not-there.apk"))
            bad_file = root / "readme.txt"
            bad_file.write_text("hi", encoding="utf-8")
            with self.assertRaises(ValueError):
                mgr2.set_apk_path(str(bad_file))

            # 7. Clear custom APK -> falls back to cache
            st_cleared = mgr2.set_apk_path("")
            self.assertEqual(st_cleared["configuredApkPath"], "")
            self.assertEqual(st_cleared["latestApk"]["source"], "cache")


if __name__ == "__main__":
    unittest.main()
