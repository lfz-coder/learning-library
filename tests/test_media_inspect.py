"""Tests for unified URL media inspection, remote media hosting, and GenericMediaImporter."""
from __future__ import annotations

import http.server
import socketserver
import tempfile
import threading
import unittest
from pathlib import Path

from server.media_inspect import GenericMediaImporter, fetch_remote_media, inspect_media_url
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore

PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\nIDATx\x9cc\x00\x01"
    b"\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82"
)
FAKE_MP4 = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64
FAKE_MP3 = b"ID3\x03\x00\x00\x00\x00\x00\x10" + b"\x00" * 64


class _FixtureHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def _send(self, code: int, ct: str, body: bytes):
        self.send_response(code)
        self.send_header("Content-Type", ct)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        if self.path == "/pic.png":
            return self._send(200, "image/png", PNG_1X1)
        if self.path == "/clip.mp4":
            return self._send(200, "video/mp4", FAKE_MP4)
        if self.path == "/voice.mp3":
            return self._send(200, "audio/mpeg", FAKE_MP3)
        if self.path == "/cdn-image":
            return self._send(200, "image/png", PNG_1X1)
        if self.path == "/video-page":
            html = (
                "<!doctype html><html><head><title>演示视频页</title></head>"
                "<body><h1>HTML5 演示</h1><video controls><source src='/clip.mp4' type='video/mp4'></video></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/article-page":
            html = (
                "<!doctype html><html><head><title>普通文章</title></head>"
                "<body><article><h1>普通技术文章</h1><p>" + ("这是一段足够长的技术正文内容。" * 25) + "</p></article></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/iframe-l1":
            html = (
                "<!doctype html><html><head><title>嵌套播放页</title></head>"
                "<body><article><h1>双层嵌套视频页</h1><p>" + ("这是一段超过三百字的正文内容用于验证媒体特征信号。" * 20) + "</p>"
                "<iframe src='/iframe-l2' width='640' height='360' allowfullscreen title='第一层播放器'></iframe>"
                "</article></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/iframe-l2":
            html = (
                "<!doctype html><html><head><title>内层播放器</title></head>"
                "<body><iframe src='/iframe-l3' allowfullscreen></iframe><iframe src='/iframe-l1'></iframe></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/iframe-l3":
            html = (
                "<!doctype html><html><body><video controls><source src='/clip.mp4' type='video/mp4'></video></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/long-player-page":
            html = (
                "<!doctype html><html><head><title>长文内嵌播放器</title></head>"
                "<body><article><h1>长文内嵌播放器</h1><p>" + ("这是一段很长的页面介绍和推荐列表文本。" * 30) + "</p>"
                "<div class='video-player'><iframe src='/protected-embed' width='640' height='360' allowfullscreen title='受保护播放器'></iframe></div>"
                "</article></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/protected-embed":
            html = (
                "<!doctype html><html><body><video src='/forbidden.mp4'></video></body></html>"
            ).encode("utf-8")
            return self._send(200, "text/html; charset=utf-8", html)
        if self.path == "/forbidden.mp4":
            return self._send(403, "application/xml", b"<Error>AccessDenied</Error>")
        if self.path == "/encrypted.m3u8":
            pl = (
                "#EXTM3U\n"
                "#EXT-X-VERSION:3\n"
                "#EXT-X-KEY:METHOD=AES-128,URI=\"https://example.com/key\"\n"
                "#EXTINF:6.0,\n"
                "seg0.ts\n"
            ).encode("utf-8")
            return self._send(200, "application/vnd.apple.mpegurl", pl)
        return self._send(404, "text/plain", b"not found")


class MediaInspectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = socketserver.TCPServer(("127.0.0.1", 0), _FixtureHandler)
        cls.port = cls.httpd.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def test_inspect_direct_and_html5_and_article(self):
        img = inspect_media_url(f"{self.base}/pic.png", allow_browser_sniff=False)
        self.assertEqual(img["kind"], "image")
        self.assertTrue(img["canHostLocally"])

        aud = inspect_media_url(f"{self.base}/voice.mp3", allow_browser_sniff=False)
        self.assertEqual(aud["kind"], "audio")

        vid = inspect_media_url(f"{self.base}/clip.mp4", allow_browser_sniff=False)
        self.assertEqual(vid["kind"], "video")
        self.assertTrue(vid["videoProbe"]["supported"])

        cdn_img = inspect_media_url(f"{self.base}/cdn-image", allow_browser_sniff=False)
        self.assertEqual(cdn_img["kind"], "image")

        page_vid = inspect_media_url(f"{self.base}/video-page", allow_browser_sniff=False)
        self.assertEqual(page_vid["kind"], "video")
        self.assertEqual(page_vid["candidates"][0]["url"], f"{self.base}/clip.mp4")

        art = inspect_media_url(f"{self.base}/article-page", allow_browser_sniff=False)
        self.assertEqual(art["kind"], "article")

    def test_fetch_remote_media_and_generic_importer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            data_dir = Path(tmp) / "data"
            root.mkdir(parents=True)
            data_dir.mkdir(parents=True)
            store = TaskStore(data_dir / "tasks.sqlite")
            src = SourceConfig(id="media-test", name="媒体测试", homepage=f"{self.base}/clip.mp4", kind="website")
            store.save_source(src)

            # Source-level fetch-url (HTML5 video page -> resolves and downloads clip.mp4 locally)
            hosted = fetch_remote_media(
                f"{self.base}/video-page",
                store=store,
                root=root,
                source_id=src.id,
                allow_browser_sniff=False,
            )
            self.assertEqual(hosted["kind"], "video")
            self.assertTrue(hosted["url"].startswith(f"/content/{src.id}/assets/"))
            rel = hosted["url"].removeprefix("/content/")
            self.assertTrue((root / rel).exists())

            # Note-level fetch-url (direct image)
            note_img = fetch_remote_media(
                f"{self.base}/pic.png",
                media_dir=root / "_media",
                allow_browser_sniff=False,
            )
            self.assertEqual(note_img["kind"], "image")
            self.assertTrue(note_img["url"].startswith("/content/_media/"))
            self.assertTrue((root / note_img["url"].removeprefix("/content/")).exists())

            # GenericMediaImporter end-to-end
            progress = ImportProgress(task_id="t-media-1", source_id=src.id, status="running", message="start")
            store.save(progress)
            importer = GenericMediaImporter(
                src,
                root,
                progress,
                threading.Event(),
                store,
                progress_lock=threading.RLock(),
            )
            result = importer.run()
            self.assertEqual(result["pages"], 1)
            self.assertEqual(result["kind"], "video")
            manifest = (root / src.id / "manifest.json").read_text("utf-8")
            self.assertIn("媒体测试", manifest)
            pages_dir = list((root / src.id / "pages").glob("*.html"))
            self.assertEqual(len(pages_dir), 1)
            self.assertIn("<video", pages_dir[0].read_text("utf-8"))

    def test_video_poster_extraction_and_asset_upload_poster_url(self) -> None:
        from unittest import mock
        from server.asset_upload import save_source_asset
        from server.video_import import _extract_video_poster_ffmpeg

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = TaskStore(root / "library.db")
            src = SourceConfig(id="poster-demo", name="封面测试", homepage="https://example.com/v.mp4", kind="website")
            store.save_source(src)
            video_file = root / "sample.mp4"
            video_file.write_bytes(b"\x00\x00\x00\x18ftypmp42")
            poster_file = root / "poster.jpg"

            def fake_run(cmd, **_kwargs):
                out_path = Path(cmd[-1])
                out_path.write_bytes(b"\xff\xd8\xff\xe0FAKEJPEG")
                return mock.Mock(returncode=0, stdout=b"", stderr=b"")

            with mock.patch("server.video_import.shutil.which", return_value="/usr/bin/ffmpeg"), \
                 mock.patch("server.video_import.subprocess.run", side_effect=fake_run):
                self.assertTrue(_extract_video_poster_ffmpeg(video_file, poster_file))
                self.assertTrue(poster_file.is_file())

                saved = save_source_asset(
                    store,
                    root,
                    src.id,
                    filename="demo.mp4",
                    content_type="video/mp4",
                    data=b"\x00\x00\x00\x18ftypmp42demo",
                )
                self.assertEqual(saved["kind"], "video")
                self.assertTrue(saved.get("posterUrl", "").endswith("-poster.jpg"))
                poster_rel = saved["posterUrl"].split(f"/content/{src.id}/", 1)[1]
                self.assertTrue((root / src.id / poster_rel).is_file())

    def test_two_level_iframe_recursion_and_cycle_guard(self) -> None:
        res = inspect_media_url(f"{self.base}/iframe-l1", allow_browser_sniff=False, allow_ytdlp=False)
        self.assertEqual(res["kind"], "video")
        self.assertTrue(res["canHostLocally"])
        self.assertEqual(res["candidates"][0]["url"], f"{self.base}/clip.mp4")
        self.assertEqual(res["candidates"][0]["referer"], f"{self.base}/iframe-l3")

    def test_long_page_with_iframe_triggers_sniff_and_403_degrades_with_card(self) -> None:
        from unittest import mock
        from bs4 import BeautifulSoup
        from server.adapters import GenericHtmlAdapter

        # 1. >300 char page with player iframe triggers sniff even though plain_len > 300
        sniff_called = {"count": 0}

        def fake_sniff(url, **_kwargs):
            sniff_called["count"] += 1
            return "嗅探标题", url, [
                {
                    "kind": "video",
                    "url": f"{self.base}/clip.mp4",
                    "mime": "video/mp4",
                    "ext": ".mp4",
                    "label": "嗅探视频 (MP4)",
                    "streamType": "direct",
                    "referer": f"{self.base}/protected-embed",
                    "headers": {"User-Agent": "CustomUA/1.0"},
                }
            ]

        with mock.patch("server.media_inspect._sniff_media_with_playwright", side_effect=fake_sniff):
            res = inspect_media_url(f"{self.base}/long-player-page", allow_browser_sniff=True, allow_ytdlp=False)
        self.assertEqual(sniff_called["count"], 1)
        self.assertEqual(res["kind"], "video")
        self.assertEqual(res["candidates"][0]["referer"], f"{self.base}/protected-embed")
        self.assertEqual(res["candidates"][0]["headers"]["User-Agent"], "CustomUA/1.0")

        # 2. When only 403 protected stream exists, degrades gracefully with protectedMedia=True
        res_403 = inspect_media_url(f"{self.base}/long-player-page", allow_browser_sniff=False, allow_ytdlp=False)
        self.assertEqual(res_403["kind"], "article")
        self.assertFalse(res_403["canHostLocally"])
        self.assertTrue(res_403.get("protectedMedia"))
        self.assertIn("受站点保护", res_403["reason"])

        # 3. Article degradation converts player iframe to minimalist Koma video link card
        adapter = GenericHtmlAdapter()
        article_html = (
            f"<html><body><article><h1>长文视频</h1><p>{'正文内容' * 20}</p>"
            f"<iframe src='https://player.example.com/embed/1' title='示例原视频'></iframe></article></body></html>"
        ).encode("utf-8")
        extracted = adapter.extract(article_html, "https://site.example.com/post/1")
        soup = BeautifulSoup(extracted, "html.parser")
        self.assertIsNone(soup.select_one("iframe"))
        card = soup.select_one(".koma-video-link-card[data-video-card='true']")
        self.assertIsNotNone(card)
        links = card.select("a[href]")
        self.assertEqual(links[0]["href"], "https://player.example.com/embed/1")
        self.assertEqual(links[1]["href"], "https://site.example.com/post/1")

    def test_ytdlp_fallback_and_graceful_skip_when_absent(self) -> None:
        import json
        from unittest import mock

        fake_json = json.dumps({
            "title": "外部站点视频",
            "webpage_url": f"{self.base}/long-player-page",
            "uploader": "创作者",
            "duration": 125,
            "thumbnail": f"{self.base}/pic.png",
            "formats": [
                {"format_id": "22", "ext": "mp4", "width": 1280, "height": 720, "vcodec": "avc1", "acodec": "mp4a", "filesize": 5_000_000},
                {"format_id": "18", "ext": "mp4", "width": 640, "height": 360, "vcodec": "avc1", "acodec": "mp4a", "filesize": 2_000_000},
            ],
        })
        with mock.patch("server.media_inspect._yt_dlp_command", return_value=["yt-dlp"]), \
             mock.patch("server.media_inspect.subprocess.run", return_value=mock.Mock(returncode=0, stdout=fake_json, stderr="")):
            res = inspect_media_url(f"{self.base}/long-player-page", allow_browser_sniff=False, allow_ytdlp=True)
        self.assertEqual(res["kind"], "video")
        self.assertEqual(res["platform"], "ytdlp")
        self.assertTrue(res["canHostLocally"])
        self.assertEqual(len(res["videoProbe"]["qualities"]), 2)
        self.assertEqual(res["videoProbe"]["qualities"][0]["shortLabel"], "720P")

        # When yt-dlp is NOT installed, gracefully degrades without raising
        with mock.patch("server.media_inspect._yt_dlp_command", return_value=None):
            res_no_ytdlp = inspect_media_url(f"{self.base}/long-player-page", allow_browser_sniff=False, allow_ytdlp=True)
        self.assertEqual(res_no_ytdlp["kind"], "article")
        self.assertTrue(res_no_ytdlp.get("protectedMedia"))


if __name__ == "__main__":
    unittest.main()
