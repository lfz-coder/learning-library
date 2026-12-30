"""Unit tests for M4 LAN secure transfer sub-server (server/lan_transfer.py)."""
from __future__ import annotations

import io
import json
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

from server.chapters import Chapters
from server.lan_transfer import LanTransferManager
from server.models import SourceConfig
from server.task_store import TaskStore


class LanTransferTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.root = self.base / "content"
        self.data = self.base / "data"
        self.project = self.base / "project"
        self.root.mkdir(parents=True)
        self.data.mkdir(parents=True)
        self.project.mkdir(parents=True)

        self.store = TaskStore(self.data / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.root)

        # Seed one sample source with one page + one asset
        src = SourceConfig(
            id="demo-course",
            name="演示课程",
            description="用于测试局域网快传的示例资料",
            homepage="https://example.com/demo",
            kind="website",
        )
        self.store.save_source(src)
        src_dir = self.root / "demo-course"
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "assets").mkdir(parents=True)
        (src_dir / "assets" / "pic.png").write_bytes(b"\x89PNG\r\n\x1a\nfake-png-data")
        page_html = '<h1>第一章</h1><p>局域网快传测试正文</p><img src="../assets/pic.png" alt="pic" />'
        (src_dir / "pages" / "p1.html").write_text(page_html, encoding="utf-8")
        manifest = {
            "sourceId": "demo-course",
            "sourceUrl": "https://example.com/demo",
            "pages": [
                {
                    "id": "p1",
                    "source_id": "demo-course",
                    "parent_id": None,
                    "title": "第一章：导论",
                    "slug": "intro",
                    "order": 0,
                    "page_type": "article",
                    "original_url": "https://example.com/demo/p1",
                    "local_path": "pages/p1.html",
                    "checksum": "abc",
                }
            ],
        }
        (src_dir / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

        self.manager = LanTransferManager(
            self.store,
            self.chapters,
            self.root,
            self.data,
            project_root=self.project,
        )

    def tearDown(self) -> None:
        self.manager.disable()
        self.tmp.cleanup()

    def _req(
        self,
        url: str,
        method: str = "GET",
        headers: dict[str, str] | None = None,
        data: bytes | None = None,
    ) -> tuple[int, bytes]:
        req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, resp.read()
        except urllib.error.HTTPError as err:
            return err.code, err.read()

    def test_reenable_after_expiry_rotates_code_without_status_poll(self) -> None:
        from unittest.mock import patch
        with patch("server.lan_transfer.detect_lan_ipv4_addresses", return_value=[]), \
             patch.object(self.manager, "_generate_code", side_effect=["101010", "202020"]):
            first = self.manager.enable(port=0)
            self.manager._expires_at = 1
            second = self.manager.enable(port=0)
            self.assertNotEqual(first["pairCode"], second["pairCode"])
            self.assertFalse(self.manager.verify_pair_code(first["pairCode"]))

    def test_default_off_enable_auth_refresh_and_disable(self) -> None:
        st0 = self.manager.status()
        self.assertFalse(st0["enabled"])
        self.assertEqual(st0["pairCode"], "")
        self.assertEqual(st0["port"], 0)

        st1 = self.manager.enable(port=0)
        self.assertTrue(st1["enabled"])
        self.assertRegex(st1["pairCode"], r"^\d{6}$")
        self.assertGreater(st1["port"], 0)
        base = f"http://127.0.0.1:{st1['port']}"

        # Missing or wrong pair code -> 401
        code, _ = self._req(f"{base}/lan/ping")
        self.assertEqual(code, 401)
        code, _ = self._req(f"{base}/lan/ping", headers={"X-Pair-Code": "000000" if st1["pairCode"] != "000000" else "999999"})
        self.assertEqual(code, 401)

        # Valid pair code -> 200
        code, body = self._req(f"{base}/lan/ping", headers={"X-Pair-Code": st1["pairCode"]})
        self.assertEqual(code, 200)
        payload = json.loads(body.decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertGreaterEqual(payload["sourceCount"], 1)
        self.assertFalse(payload["hasDictionary"])

        # Refresh pair code -> old code rejected, new code works
        st2 = self.manager.refresh_code()
        self.assertNotEqual(st2["pairCode"], st1["pairCode"])
        code, _ = self._req(f"{base}/lan/ping", headers={"X-Pair-Code": st1["pairCode"]})
        self.assertEqual(code, 401)
        code, _ = self._req(f"{base}/lan/ping", headers={"X-Pair-Code": st2["pairCode"]})
        self.assertEqual(code, 200)

        # Disable -> port immediately closed and refuses connections
        st3 = self.manager.disable()
        self.assertFalse(st3["enabled"])
        self.assertEqual(st3["port"], 0)
        with self.assertRaises((urllib.error.URLError, ConnectionRefusedError, OSError)):
            urllib.request.urlopen(f"{base}/lan/ping", timeout=2)

    def test_sources_list_and_zip_export(self) -> None:
        st = self.manager.enable(port=0)
        base = f"http://127.0.0.1:{st['port']}"
        headers = {"X-Pair-Code": st["pairCode"]}

        code, body = self._req(f"{base}/lan/sources", headers=headers)
        self.assertEqual(code, 200)
        sources = json.loads(body.decode("utf-8"))["sources"]
        demo = next((s for s in sources if s["id"] == "demo-course"), None)
        self.assertIsNotNone(demo)
        self.assertEqual(demo["pageCount"], 1)

        code, zip_bytes = self._req(f"{base}/lan/sources/demo-course/zip", headers=headers)
        self.assertEqual(code, 200)
        with zipfile.ZipFile(io.BytesIO(zip_bytes), "r") as zf:
            names = zf.namelist()
            self.assertIn("README.md", names)
            self.assertTrue(any(n.endswith(".md") and n != "README.md" for n in names))
            self.assertTrue(any(n.startswith("assets/") for n in names))

    def test_import_zip_and_zip_slip_rejection(self) -> None:
        st = self.manager.enable(port=0)
        base = f"http://127.0.0.1:{st['port']}"
        headers = {"X-Pair-Code": st["pairCode"], "Content-Type": "application/zip", "X-Filename": "mobile-notes.zip"}

        # 1. Zip Slip payload must be rejected with 400
        evil_buf = io.BytesIO()
        with zipfile.ZipFile(evil_buf, "w") as zf:
            zf.writestr("../escape.txt", "pwned")
            zf.writestr("01-note.md", "# Hello")
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=evil_buf.getvalue())
        self.assertEqual(code, 400)
        self.assertIn("Zip Slip", body.decode("utf-8"))

        # 2. Valid offline package ZIP imports cleanly without clobbering existing source
        good_buf = io.BytesIO()
        with zipfile.ZipFile(good_buf, "w") as zf:
            zf.writestr(
                "README.md",
                "# 手机同步笔记\n\n测试描述\n\n## 目录\n\n- [第一节](01-sec.md)\n",
            )
            zf.writestr(
                "01-sec.md",
                "---\ntitle: \"第一节\"\n---\n\n# 第一节\n\n这是来自手机的离线内容。\n\n![img](assets/a.png)\n",
            )
            zf.writestr("assets/a.png", b"\x89PNG\r\n\x1a\nmobile-img")
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=good_buf.getvalue())
        self.assertEqual(code, 200)
        summary = json.loads(body.decode("utf-8"))
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["pagesImported"], 1)
        self.assertEqual(summary["assetsImported"], 1)
        new_id = summary["sourceId"]
        self.assertIsNotNone(self.store.get_source(new_id))
        self.assertTrue((self.root / new_id / "manifest.json").is_file())
        self.assertTrue((self.root / new_id / "assets" / "a.png").is_file())

        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=good_buf.getvalue())
        self.assertEqual(code, 200)
        self.assertTrue(json.loads(body)["duplicate"])
        self.assertEqual(json.loads(body)["sourceId"], new_id)
        with self.store.db() as conn:
            conn.execute("DELETE FROM sources WHERE id=?", (new_id,))
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=good_buf.getvalue())
        self.assertEqual(code, 400)
        self.assertIn("已删除", json.loads(body)["error"])

    def test_dictionary_and_apk_endpoints(self) -> None:
        # Prepare fake ecdict.db and fake app-release.apk + output-metadata.json
        dict_file = self.data / "ecdict.db"
        dict_file.write_bytes(b"SQLite format 3\x00" + b"x" * 5000)

        apk_dir = self.project / "android" / "app" / "build" / "outputs" / "apk" / "release"
        apk_dir.mkdir(parents=True)
        apk_file = apk_dir / "app-release.apk"
        apk_file.write_bytes(b"PK\x03\x04" + b"A" * 2048)
        (apk_dir / "output-metadata.json").write_text(
            json.dumps({"elements": [{"versionCode": 4, "versionName": "0.4.0", "outputFile": "app-release.apk"}]}),
            encoding="utf-8",
        )

        st = self.manager.enable(port=0)
        base = f"http://127.0.0.1:{st['port']}"
        headers = {"X-Pair-Code": st["pairCode"]}

        code, body = self._req(f"{base}/lan/dictionary/ecdict.db", headers=headers)
        self.assertEqual(code, 200)
        self.assertEqual(len(body), dict_file.stat().st_size)

        code, body = self._req(f"{base}/lan/apk/latest", headers=headers)
        self.assertEqual(code, 200)
        meta = json.loads(body.decode("utf-8"))
        self.assertTrue(meta["available"])
        self.assertEqual(meta["versionName"], "0.4.0")
        self.assertEqual(meta["versionCode"], 4)
        self.assertEqual(len(meta["sha256"]), 64)

        code, apk_bytes = self._req(f"{base}/lan/apk/download", headers=headers)
        self.assertEqual(code, 200)
        self.assertEqual(len(apk_bytes), apk_file.stat().st_size)

    def test_lan_import_preserves_source_kind_and_list_sources_fallback_is_website(self) -> None:
        from server.models import SourceConfig

        self.store.save_source(SourceConfig("empty-kind-src", "无类型源", "https://example.com/", kind=""))
        listed = self.manager.list_sources_payload()
        empty_item = next(item for item in listed if item["id"] == "empty-kind-src")
        self.assertEqual(empty_item["kind"], "website")

        st = self.manager.enable(port=0)
        base = f"http://127.0.0.1:{st['port']}"
        headers = {"X-Pair-Code": st["pairCode"]}

        art_buf = io.BytesIO()
        with zipfile.ZipFile(art_buf, "w") as zf:
            zf.writestr("README.md", "# 手机文章专栏\n\n## 目录\n\n- [一](01.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "  ARTICLE "\n---\n\n内容\n')
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=art_buf.getvalue())
        self.assertEqual(code, 200)
        art_src = self.store.get_source(json.loads(body.decode("utf-8"))["sourceId"])
        self.assertEqual(art_src["kind"], "article")
        self.assertEqual(art_src.get("sourceOrigin"), "upload")

        file_buf = io.BytesIO()
        with zipfile.ZipFile(file_buf, "w") as zf:
            zf.writestr("README.md", "# 旧文件快传\n\n## 目录\n\n- [一](01.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "file"\n---\n\n内容\n')
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=file_buf.getvalue())
        self.assertEqual(code, 200)
        file_src = self.store.get_source(json.loads(body.decode("utf-8"))["sourceId"])
        self.assertEqual(file_src["kind"], "notes")
        self.assertEqual(file_src.get("sourceOrigin"), "upload")

        mixed_buf = io.BytesIO()
        with zipfile.ZipFile(mixed_buf, "w") as zf:
            zf.writestr("README.md", "# 混合快传\n\n## 目录\n\n- [一](01.md)\n- [二](02.md)\n")
            zf.writestr("01.md", '---\ntitle: "一"\nsource_kind: "file"\n---\n\n内容1\n')
            zf.writestr("02.md", '---\ntitle: "二"\nsource_kind: "paper"\n---\n\n内容2\n')
        code, body = self._req(f"{base}/lan/import-zip", method="POST", headers=headers, data=mixed_buf.getvalue())
        self.assertEqual(code, 200)
        mixed_src = self.store.get_source(json.loads(body.decode("utf-8"))["sourceId"])
        self.assertEqual(mixed_src["kind"], "paper")
        self.assertEqual(mixed_src.get("sourceOrigin"), "upload")


if __name__ == "__main__":
    unittest.main()
