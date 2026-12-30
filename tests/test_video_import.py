"""Unit tests for video quality probing, login-gated decisions, and muted browser launch."""
from __future__ import annotations

import inspect
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

from server.browser_session import BrowserSession
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore
from server.video_import import (
    BilibiliVideoImporter,
    classify_bilibili_qualities,
    evaluate_quality_decision,
    is_bilibili_video_url,
    parse_bilibili_url,
    parse_quality_preference,
)


def _sample_playurl(playable_qns: list[int], *, durl_qn: int | None = None) -> dict:
    videos = []
    for qn in playable_qns:
        w, h = {120: (3840, 2160), 112: (1920, 1080), 80: (1920, 1080), 64: (1280, 720), 32: (854, 480), 16: (640, 360)}[qn]
        videos.append({
            "id": qn,
            "width": w,
            "height": h,
            "frameRate": "30",
            "codecs": "avc1.640028",
            "bandwidth": qn * 25000,
            "baseUrl": f"https://mock.bili/video-{qn}.m4s",
        })
    data: dict = {
        "accept_quality": [120, 112, 80, 64, 32, 16],
        "accept_description": ["4K 超清", "1080P+ 高码率", "1080P 高清", "720P 高清", "480P 清晰", "360P 流畅"],
        "dash": {
            "video": videos,
            "audio": [{"id": 30280, "bandwidth": 128000, "baseUrl": "https://mock.bili/audio.m4s"}],
        },
    }
    if durl_qn is not None:
        data["quality"] = durl_qn
        data["durl"] = [{"url": f"https://mock.bili/prog-{durl_qn}.mp4", "size": 5_000_000}]
    return data


class VideoQualityClassificationTests(unittest.TestCase):
    def test_parse_bilibili_url_variants(self) -> None:
        self.assertEqual(parse_bilibili_url("https://www.bilibili.com/video/BV1Ha4y1v7Kp/"), ("BV1Ha4y1v7Kp", None, 1))
        self.assertEqual(parse_bilibili_url("https://www.bilibili.com/video/BV1Ha4y1v7Kp?p=3"), ("BV1Ha4y1v7Kp", None, 3))
        self.assertEqual(parse_bilibili_url("https://www.bilibili.com/video/av170001/"), (None, 170001, 1))
        self.assertFalse(is_bilibili_video_url("https://example.com/video/BV1Ha4y1v7Kp"))
        self.assertEqual(parse_quality_preference("1080P"), 80)
        self.assertEqual(parse_quality_preference("64"), 64)
        self.assertIsNone(parse_quality_preference("auto"))

    def test_anonymous_classification_and_smart_recommendation(self) -> None:
        classified = classify_bilibili_qualities(
            _sample_playurl([32, 16], durl_qn=32),
            duration_sec=180,
            logged_in=False,
            is_vip=False,
            ffmpeg_available=False,
        )
        by_qn = {q["qn"]: q for q in classified["qualities"]}
        self.assertEqual(by_qn[32]["access"], "available")
        self.assertEqual(by_qn[16]["access"], "available")
        self.assertEqual(by_qn[64]["access"], "login_required")
        self.assertEqual(by_qn[80]["access"], "login_required")
        self.assertEqual(by_qn[112]["access"], "vip_required")
        self.assertEqual(by_qn[120]["access"], "vip_required")
        self.assertEqual(classified["maxAvailableQn"], 32)
        self.assertEqual(classified["recommendedQn"], 32)
        self.assertTrue(by_qn[32]["recommended"])
        self.assertTrue(by_qn[32]["hasAudio"])

    def test_logged_in_non_vip_classification_recommends_1080p(self) -> None:
        classified = classify_bilibili_qualities(
            _sample_playurl([80, 64, 32, 16]),
            duration_sec=180,
            logged_in=True,
            is_vip=False,
            ffmpeg_available=True,
        )
        by_qn = {q["qn"]: q for q in classified["qualities"]}
        self.assertEqual(by_qn[80]["access"], "available")
        self.assertEqual(by_qn[64]["access"], "available")
        self.assertEqual(by_qn[112]["access"], "vip_required")
        self.assertEqual(classified["recommendedQn"], 80)
        self.assertTrue(by_qn[80]["recommended"])

    def test_quality_decisions_for_login_and_vip_downgrade(self) -> None:
        anon_probe = {
            "loggedIn": False,
            "isVip": False,
            **classify_bilibili_qualities(_sample_playurl([32, 16]), duration_sec=120, logged_in=False, is_vip=False),
        }
        d_avail = evaluate_quality_decision(anon_probe, 32)
        self.assertEqual(d_avail["action"], "download")
        self.assertEqual(d_avail["targetQn"], 32)

        d_login = evaluate_quality_decision(anon_probe, 80)
        self.assertEqual(d_login["action"], "need_login")
        self.assertEqual(d_login["actionHint"], "video_quality_login")
        self.assertEqual(d_login["fallbackQn"], 32)
        self.assertIn("480P", d_login["message"])
        self.assertIn("1080P", d_login["message"])

        logged_probe = {
            "loggedIn": True,
            "isVip": False,
            **classify_bilibili_qualities(_sample_playurl([80, 64, 32, 16]), duration_sec=120, logged_in=True, is_vip=False),
        }
        d_vip = evaluate_quality_decision(logged_probe, 112)
        self.assertEqual(d_vip["action"], "need_vip_or_downgrade")
        self.assertEqual(d_vip["actionHint"], "video_vip_downgrade")
        self.assertEqual(d_vip["fallbackQn"], 80)
        self.assertIn("大会员", d_vip["message"])


class _FakeMutedBrowser:
    def __init__(self, cookie_steps: list[list[dict]]):
        self._steps = list(cookie_steps)
        self.opened_urls: list[str] = []
        self.closed = False

    def open_url(self, url: str) -> None:
        self.opened_urls.append(url)

    def get_cookies(self, _urls: list[str]) -> list[dict]:
        if len(self._steps) > 1:
            return self._steps.pop(0)
        return self._steps[0]

    def close(self) -> None:
        self.closed = True


class VideoImporterStateMachineTests(unittest.TestCase):
    def test_browser_session_always_passes_mute_audio_flag(self) -> None:
        src = inspect.getsource(BrowserSession._start)
        self.assertIn("--mute-audio", src)
        self.assertIn("--autoplay-policy=document-user-activation-required", src)

    def test_login_gated_1080p_waits_for_confirm_then_downloads_1080p(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            source = SourceConfig(
                id="bili-login-test",
                name="B站测试",
                homepage="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                videoQuality="80",
            )
            store.save_source(source)
            task = ImportProgress("task-bili-1", source.id)
            cancel = threading.Event()
            confirm = threading.Event()
            skip = threading.Event()
            statuses: list[tuple[str, str | None]] = []

            def on_progress(p: ImportProgress) -> None:
                statuses.append((p.status, p.action_hint))
                if p.status == "waiting_login":
                    # Simulate user finishing login and clicking "我已登录，继续导入"
                    confirm.set()

            fake_browser = _FakeMutedBrowser([[], [{"name": "SESSDATA", "value": "mock-token"}]])

            def fake_probe(url: str, *, cookies=None, proxy="", timeout=15.0):
                logged = bool(cookies and cookies.get("SESSDATA"))
                playurl = _sample_playurl([80, 64, 32, 16] if logged else [32, 16], durl_qn=80 if logged else 32)
                return {
                    "supported": True,
                    "platform": "bilibili",
                    "url": url,
                    "bvid": "BV1Ha4y1v7Kp",
                    "aid": 1,
                    "cid": 1001,
                    "page": 1,
                    "title": "Coffee Run Test",
                    "description": "Test desc",
                    "author": "Blender",
                    "duration": 180,
                    "durationText": "03:00",
                    "poster": "",
                    "loggedIn": logged,
                    "isVip": False,
                    "username": "tester" if logged else "",
                    **classify_bilibili_qualities(playurl, duration_sec=180, logged_in=logged, is_vip=False),
                }

            def fake_playurl(_bvid, _aid, _cid, *, qn=127, fnval=4048, cookies=None, referer="", proxy="", timeout=15.0):
                return _sample_playurl([80, 64, 32, 16], durl_qn=80 if fnval == 1 else None)

            def fake_stream(url, dest: Path, **_kwargs):
                dest.write_bytes(b"\x00\x00\x00\x18ftypmp42testvideo")
                return dest.stat().st_size

            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=fake_stream),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store,
                    progress_lock=threading.RLock(),
                    on_progress=on_progress,
                    confirm_event=confirm,
                    skip_event=skip,
                    browser_factory=lambda interactive=True: fake_browser,
                )
                manifest = importer.run()

            self.assertTrue(fake_browser.closed)
            self.assertIn("https://passport.bilibili.com/login", fake_browser.opened_urls)
            self.assertIn(("waiting_login", "video_quality_login"), statuses)
            self.assertEqual(len(manifest["pages"]), 1)
            page_html = (root / source.id / manifest["pages"][0]["local_path"]).read_text(encoding="utf-8")
            self.assertIn("<video", page_html)
            self.assertIn("1080P 高清", page_html)
            self.assertNotIn("autoplay", page_html.lower())

    def test_vip_quality_offers_downgrade_and_proceeds_on_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            source = SourceConfig(
                id="bili-vip-downgrade",
                name="B站大会员降级测试",
                homepage="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                videoQuality="112",
            )
            store.save_source(source)
            task = ImportProgress("task-bili-2", source.id)
            cancel = threading.Event()
            confirm = threading.Event()
            skip = threading.Event()
            statuses: list[tuple[str, str | None]] = []

            def on_progress(p: ImportProgress) -> None:
                statuses.append((p.status, p.action_hint))
                if p.status == "waiting_login" and p.action_hint == "video_vip_downgrade":
                    # User clicks "使用当前最高画质继续"
                    skip.set()

            fake_browser = _FakeMutedBrowser([[{"name": "SESSDATA", "value": "regular-user"}]])

            def fake_probe(url: str, *, cookies=None, proxy="", timeout=15.0):
                logged = bool(cookies and cookies.get("SESSDATA"))
                playurl = _sample_playurl([80, 64, 32, 16] if logged else [32, 16], durl_qn=80 if logged else 32)
                return {
                    "supported": True,
                    "platform": "bilibili",
                    "url": url,
                    "bvid": "BV1Ha4y1v7Kp",
                    "aid": 1,
                    "cid": 1001,
                    "page": 1,
                    "title": "Coffee Run VIP Test",
                    "description": "",
                    "author": "Blender",
                    "duration": 180,
                    "durationText": "03:00",
                    "poster": "",
                    "loggedIn": logged,
                    "isVip": False,
                    "username": "regular" if logged else "",
                    **classify_bilibili_qualities(playurl, duration_sec=180, logged_in=logged, is_vip=False),
                }

            def fake_playurl(_bvid, _aid, _cid, *, qn=127, fnval=4048, cookies=None, referer="", proxy="", timeout=15.0):
                return _sample_playurl([80, 64, 32, 16], durl_qn=80 if fnval == 1 else None)

            def fake_stream(url, dest: Path, **_kwargs):
                dest.write_bytes(b"\x00\x00\x00\x18ftypmp42downgraded")
                return dest.stat().st_size

            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=fake_stream),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store,
                    progress_lock=threading.RLock(),
                    on_progress=on_progress,
                    confirm_event=confirm,
                    skip_event=skip,
                    browser_factory=lambda interactive=True: fake_browser,
                )
                manifest = importer.run()

            self.assertIn(("waiting_login", "video_vip_downgrade"), statuses)
            self.assertEqual(len(manifest["pages"]), 1)
            page_html = (root / source.id / manifest["pages"][0]["local_path"]).read_text(encoding="utf-8")
            self.assertIn("1080P 高清", page_html)

    def test_mux_video_audio_cancels_subprocess_and_raises_interrupted(self) -> None:
        from server.import_control import ImportInterrupted
        from server.video_import import _mux_video_audio

        class _FakeProc:
            def __init__(self):
                self.terminated = False
                self.killed = False
                self.returncode = None

            def poll(self):
                return self.returncode

            def terminate(self):
                self.terminated = True
                self.returncode = -15

            def kill(self):
                self.killed = True
                self.returncode = -9

            def wait(self, timeout=None):
                return self.returncode

        fake_proc = _FakeProc()
        cancel = threading.Event()
        cancel.set()
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp)
            with (
                mock.patch("server.video_import.shutil.which", return_value="/usr/bin/ffmpeg"),
                mock.patch("server.video_import.subprocess.Popen", return_value=fake_proc),
            ):
                with self.assertRaises(ImportInterrupted):
                    _mux_video_audio(p / "v.m4s", p / "a.m4s", p / "out.mp4", cancel_event=cancel)
        self.assertTrue(fake_proc.terminated)

    def test_http_get_bytes_enforces_max_bytes_and_content_type(self) -> None:
        from server.video_import import _http_get_bytes

        class _FakeResp:
            def __init__(self, headers: dict[str, str], payload: bytes):
                self.headers = headers
                self._payload = payload
                self._offset = 0

            def __enter__(self):
                return self

            def __exit__(self, *_a):
                return False

            def read(self, size: int = -1) -> bytes:
                if self._offset >= len(self._payload):
                    return b""
                chunk = self._payload[self._offset:self._offset + (size if size > 0 else len(self._payload))]
                self._offset += len(chunk)
                return chunk

        class _FakeOpener:
            def __init__(self, resp):
                self._resp = resp

            def open(self, _req, timeout=20.0):
                return self._resp

        # Non-HTML binary content type short-circuits with empty bytes
        bin_resp = _FakeResp({"Content-Type": "application/octet-stream"}, b"0" * 1024)
        with mock.patch("server.video_import._build_opener", return_value=_FakeOpener(bin_resp)):
            data, ct = _http_get_bytes("https://example.com/file", allowed_content_types=("text/html",))
            self.assertEqual(data, b"")
            self.assertIn("octet-stream", ct)

        # Oversized body raises ValueError
        big_resp = _FakeResp({"Content-Type": "text/html"}, b"a" * 2048)
        with mock.patch("server.video_import._build_opener", return_value=_FakeOpener(big_resp)):
            with self.assertRaises(ValueError):
                _http_get_bytes("https://example.com/big", max_bytes=1024, allowed_content_types=("text/html",))

    def test_waiting_login_detects_manual_browser_close_immediately(self) -> None:
        from server.import_control import BrowserSessionError

        class _ClosedBrowser(_FakeMutedBrowser):
            def is_closed(self) -> bool:
                return True

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            store = TaskStore(Path(tmp) / "tasks.sqlite")
            source = SourceConfig(
                id="bili-closed-win",
                name="关闭窗口测试",
                homepage="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                videoQuality="80",
            )
            store.save_source(source)
            task = ImportProgress("task-bili-closed", source.id)
            fake_browser = _ClosedBrowser([[]])
            importer = BilibiliVideoImporter(
                source, root, task, threading.Event(), store,
                progress_lock=threading.RLock(),
                confirm_event=threading.Event(),
                skip_event=threading.Event(),
                browser_factory=lambda interactive=True: fake_browser,
            )
            with self.assertRaises(BrowserSessionError):
                importer._wait_for_login_decision(
                    fake_browser,
                    "https://passport.bilibili.com/login",
                    {"message": "请登录", "actionHint": "video_quality_login"},
                )

    def test_failed_commit_rolls_back_created_video_asset_and_normalized_refs(self) -> None:
        import json
        from server.import_control import ImportInterrupted

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            source = SourceConfig(
                id="bili-rollback",
                name="回滚测试",
                homepage="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                videoQuality="32",
            )
            store.save_source(source)
            task = ImportProgress("task-bili-rb", source.id)
            cancel = threading.Event()

            def fake_probe(url: str, *, cookies=None, proxy="", timeout=15.0):
                playurl = _sample_playurl([32, 16], durl_qn=32)
                return {
                    "supported": True, "platform": "bilibili", "url": url,
                    "bvid": "BV1Ha4y1v7Kp", "aid": 1, "cid": 1001, "page": 1,
                    "title": "Rollback Video", "description": "", "author": "Blender",
                    "duration": 60, "durationText": "01:00", "poster": "",
                    "loggedIn": False, "isVip": False, "username": "",
                    **classify_bilibili_qualities(playurl, duration_sec=60, logged_in=False, is_vip=False),
                }

            def fake_playurl(_bvid, _aid, _cid, *, qn=127, fnval=4048, **_kw):
                return _sample_playurl([32, 16], durl_qn=32 if fnval == 1 else None)

            def fake_stream(_url, dest: Path, **_kw):
                dest.write_bytes(b"\x00\x00\x00\x18ftypmp42rollbacktest")
                return dest.stat().st_size

            # 1) Simulate failure after _download_media before manifest commit -> asset rolled back
            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=fake_stream),
                mock.patch("server.snapshots.PageSnapshots.save", side_effect=ImportInterrupted("导入已取消")),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store, progress_lock=threading.RLock()
                )
                with self.assertRaises(ImportInterrupted):
                    importer.run()

            assets_dir = root / source.id / "assets"
            self.assertEqual(list(assets_dir.glob("*.mp4")) if assets_dir.exists() else [], [])
            self.assertEqual(store.asset_index(source.id), {})

            # 2) Normal run stores normalized "assets/..." (no "../") in imported_pages.asset_refs
            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=fake_stream),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store, progress_lock=threading.RLock()
                )
                importer.run()

            with store.db() as conn:
                row = conn.execute(
                    "SELECT asset_refs FROM imported_pages WHERE source_id=?", (source.id,)
                ).fetchone()
            refs = json.loads(row["asset_refs"])
            self.assertTrue(refs and all(r.startswith("assets/") for r in refs))


class MultiEpisodeAndSubtitleTests(unittest.TestCase):
    def test_extract_bilibili_multi_part_and_collection(self) -> None:
        from server.video_import import extract_bilibili_episodes

        # Multi-P
        multi_view = {
            "bvid": "BV1MultiPart1",
            "aid": 999,
            "title": "PyTorch 完整教程",
            "pages": [
                {"page": 1, "cid": 101, "part": "环境搭建", "duration": 120},
                {"page": 2, "cid": 102, "part": "张量基础", "duration": 245},
                {"page": 3, "cid": 103, "part": "自动微分", "duration": 310},
            ],
        }
        mp = extract_bilibili_episodes(multi_view, current_bvid="BV1MultiPart1", current_page=2)
        self.assertTrue(mp["isMultiPart"])
        self.assertFalse(mp["isCollection"])
        self.assertEqual(mp["collectionTitle"], "PyTorch 完整教程")
        self.assertEqual(len(mp["episodes"]), 3)
        self.assertEqual(mp["episodes"][1]["id"], "BV1MultiPart1:p2")
        self.assertTrue(mp["episodes"][1]["isCurrent"])
        self.assertEqual(mp["episodes"][1]["durationText"], "04:05")

        # Collection (ugc_season)
        coll_view = {
            "bvid": "BV1Ep2222222",
            "aid": 2002,
            "title": "第二集",
            "pages": [{"page": 1, "cid": 202, "part": "P1", "duration": 180}],
            "ugc_season": {
                "title": "深度学习合集",
                "sections": [
                    {
                        "title": "正片",
                        "episodes": [
                            {"bvid": "BV1Ep1111111", "aid": 2001, "cid": 201, "title": "第一集 导论", "arc": {"duration": 90}},
                            {"bvid": "BV1Ep2222222", "aid": 2002, "cid": 202, "title": "第二集 梯度下降", "arc": {"duration": 180}},
                        ],
                    }
                ],
            },
        }
        coll = extract_bilibili_episodes(coll_view, current_bvid="BV1Ep2222222", current_page=1)
        self.assertFalse(coll["isMultiPart"])
        self.assertTrue(coll["isCollection"])
        self.assertEqual(coll["collectionTitle"], "深度学习合集")
        self.assertEqual(len(coll["episodes"]), 2)
        self.assertTrue(coll["episodes"][1]["isCurrent"])
        self.assertEqual(coll["episodes"][0]["url"], "https://www.bilibili.com/video/BV1Ep1111111/")

        # Single video backward compatibility
        single_view = {
            "bvid": "BV1Single0000",
            "aid": 3001,
            "title": "单集视频",
            "pages": [{"page": 1, "cid": 301, "part": "P1", "duration": 60}],
        }
        single = extract_bilibili_episodes(single_view, current_bvid="BV1Single0000", current_page=1)
        self.assertFalse(single["isMultiPart"])
        self.assertFalse(single["isCollection"])
        self.assertEqual(single["episodes"], [])

    def test_batch_multi_episode_import_and_cancel_rollback(self) -> None:
        import json
        from server.import_control import ImportInterrupted

        episodes = [
            {
                "id": "BV1MultiPart1:p1", "index": 1, "title": "环境搭建", "duration": 60,
                "durationText": "01:00", "bvid": "BV1MultiPart1", "aid": 999, "cid": 101, "page": 1,
                "url": "https://www.bilibili.com/video/BV1MultiPart1/?p=1", "isCurrent": True,
            },
            {
                "id": "BV1MultiPart1:p2", "index": 2, "title": "张量基础", "duration": 90,
                "durationText": "01:30", "bvid": "BV1MultiPart1", "aid": 999, "cid": 102, "page": 2,
                "url": "https://www.bilibili.com/video/BV1MultiPart1/?p=2", "isCurrent": False,
            },
            {
                "id": "BV1MultiPart1:p3", "index": 3, "title": "自动微分", "duration": 120,
                "durationText": "02:00", "bvid": "BV1MultiPart1", "aid": 999, "cid": 103, "page": 3,
                "url": "https://www.bilibili.com/video/BV1MultiPart1/?p=3", "isCurrent": False,
            },
        ]

        def fake_probe(url: str, *, cookies=None, proxy="", timeout=15.0):
            playurl = _sample_playurl([32, 16], durl_qn=32)
            return {
                "supported": True, "platform": "bilibili", "url": url,
                "bvid": "BV1MultiPart1", "aid": 999, "cid": 101, "page": 1,
                "title": "PyTorch 完整教程", "description": "合集简介", "author": "老师",
                "duration": 60, "durationText": "01:00", "poster": "",
                "loggedIn": False, "isVip": False, "username": "",
                "isMultiPart": True, "isCollection": False, "collectionTitle": "PyTorch 完整教程",
                "episodes": episodes,
                **classify_bilibili_qualities(playurl, duration_sec=60, logged_in=False, is_vip=False),
            }

        def fake_playurl(_bvid, _aid, _cid, *, qn=127, fnval=4048, **_kw):
            return _sample_playurl([32, 16], durl_qn=32 if fnval == 1 else None)

        def fake_subs(_bvid, _aid, cid, **_kw):
            return [{
                "url": f"https://mock.bili/sub-{cid}.json",
                "srclang": "zh",
                "label": "中文字幕",
                "vtt": f"WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n第 {cid} 集字幕内容\n",
                "cues": [{"start": 1.0, "end": 4.0, "text": f"第 {cid} 集字幕内容"}],
            }]

        # 1) Full batch import of 2 selected episodes (P1 & P3) with auto subtitles
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            source = SourceConfig(
                id="bili-batch-ok",
                name="批量导入测试",
                homepage="https://www.bilibili.com/video/BV1MultiPart1/",
                videoQuality="32",
                selectedEpisodes=("BV1MultiPart1:p1", "BV1MultiPart1:p3"),
            )
            store.save_source(source)
            task = ImportProgress("task-batch-1", source.id)
            cancel = threading.Event()
            messages: list[str] = []

            def fake_stream(_url, dest: Path, **_kw):
                dest.write_bytes(b"\x00\x00\x00\x18ftypmp42batchvideo")
                return dest.stat().st_size

            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=fake_stream),
                mock.patch("server.video_import._fetch_bilibili_subtitles", side_effect=fake_subs),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store,
                    progress_lock=threading.RLock(),
                    on_progress=lambda p: messages.append(p.message),
                )
                manifest = importer.run()

            self.assertEqual(len(manifest["pages"]), 2)
            self.assertIn("P1 环境搭建", manifest["pages"][0]["title"])
            self.assertIn("P3 自动微分", manifest["pages"][1]["title"])
            self.assertTrue(any("正在导入第 1/2 集" in m for m in messages))
            self.assertTrue(any("正在导入第 2/2 集" in m for m in messages))
            html0 = (root / source.id / manifest["pages"][0]["local_path"]).read_text(encoding="utf-8")
            self.assertIn("<track", html0)
            self.assertIn(".vtt", html0)
            with store.db() as conn:
                rows = conn.execute("SELECT asset_refs FROM imported_pages WHERE source_id=?", (source.id,)).fetchall()
            self.assertEqual(len(rows), 2)
            for row in rows:
                refs = json.loads(row["asset_refs"])
                self.assertTrue(any(r.startswith("assets/") and r.endswith(".mp4") for r in refs))
                self.assertTrue(any(r.startswith("assets/") and r.endswith(".vtt") for r in refs))

        # 2) Mid-batch cancellation on episode 2 rolls back ALL created videos, subtitles, and snapshots
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            source = SourceConfig(
                id="bili-batch-cancel",
                name="批量取消回滚测试",
                homepage="https://www.bilibili.com/video/BV1MultiPart1/",
                videoQuality="32",
                selectedEpisodes=("BV1MultiPart1:p1", "BV1MultiPart1:p2"),
            )
            store.save_source(source)
            task = ImportProgress("task-batch-2", source.id)
            cancel = threading.Event()
            call_count = {"n": 0}

            def cancel_on_second(_url, dest: Path, **_kw):
                call_count["n"] += 1
                if call_count["n"] >= 2:
                    cancel.set()
                    raise ImportInterrupted("导入已取消")
                dest.write_bytes(b"\x00\x00\x00\x18ftypmp42ep1")
                return dest.stat().st_size

            with (
                mock.patch("server.video_import.probe_bilibili_video", side_effect=fake_probe),
                mock.patch("server.video_import._fetch_bilibili_playurl", side_effect=fake_playurl),
                mock.patch("server.video_import._stream_download", side_effect=cancel_on_second),
                mock.patch("server.video_import._fetch_bilibili_subtitles", side_effect=fake_subs),
            ):
                importer = BilibiliVideoImporter(
                    source, root, task, cancel, store,
                    progress_lock=threading.RLock(),
                )
                with self.assertRaises(ImportInterrupted):
                    importer.run()

            assets_dir = root / source.id / "assets"
            self.assertEqual(list(assets_dir.glob("*")) if assets_dir.exists() else [], [])
            self.assertFalse((root / source.id / "manifest.json").exists())
            self.assertEqual(store.asset_index(source.id), {})

    def test_subtitle_parsers_upload_clear_and_fts5_timestamp_search(self) -> None:
        from server.chapters import Chapters
        from server.search_index import SearchIndex
        from server.subtitles import cues_to_vtt, parse_bilibili_subtitle_json, parse_srt, parse_vtt

        srt_sample = (
            "1\n"
            "00:00:02,500 --> 00:00:05,000\n"
            "欢迎学习反向传播算法\n\n"
            "2\n"
            "00:01:24,200 --> 00:01:28,800\n"
            "这里的关键是梯度消失与残差连接\n"
        )
        srt_cues = parse_srt(srt_sample)
        self.assertEqual(len(srt_cues), 2)
        self.assertAlmostEqual(srt_cues[1]["start"], 84.2, places=2)
        self.assertIn("残差连接", srt_cues[1]["text"])

        vtt_text = cues_to_vtt(srt_cues)
        self.assertTrue(vtt_text.startswith("WEBVTT"))
        vtt_cues = parse_vtt(vtt_text)
        self.assertEqual(len(vtt_cues), 2)
        self.assertAlmostEqual(vtt_cues[0]["start"], 2.5, places=2)

        bili_json = {
            "body": [
                {"from": 10.5, "to": 14.0, "content": "注意力机制计算公式"},
                {"from": 15.0, "to": 18.5, "content": "Scaled Dot-Product Attention"},
            ]
        }
        json_cues = parse_bilibili_subtitle_json(bili_json)
        self.assertEqual(len(json_cues), 2)
        self.assertEqual(json_cues[0]["text"], "注意力机制计算公式")

        # End-to-end backend: manual subtitle upload -> FTS5 search hit with videoTimestamp -> clear -> gone
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "content"
            db = Path(tmp) / "tasks.sqlite"
            store = TaskStore(db)
            chapters = Chapters(store, root)
            search = SearchIndex(store, chapters, root)
            store.search_index = search

            src = SourceConfig(id="sub-demo", name="字幕测试课", homepage="https://www.bilibili.com/video/BV1TestSub123/")
            store.save_source(src)

            # Create a snapshot-backed video chapter
            src_dir = root / src.id
            (src_dir / "pages").mkdir(parents=True, exist_ok=True)
            (src_dir / "assets").mkdir(parents=True, exist_ok=True)
            (src_dir / "pages" / "ep1.html").write_text(
                '<h1>视频章节一</h1><video controls="" src="../assets/demo.mp4"></video>',
                encoding="utf-8",
            )
            (src_dir / "manifest.json").write_text(
                '{"sourceId":"sub-demo","pages":[{"id":"ep1","title":"视频章节一","localPath":"pages/ep1.html","order":0,"pageType":"article"}]}',
                encoding="utf-8",
            )
            search.rebuild_all()

            # 1. Upload SRT subtitle
            res = chapters.set_chapter_subtitles(src.id, "ep1", content=srt_sample, filename="lesson1.srt")
            self.assertEqual(res["cueCount"], 2)
            vtt_rel = res["track"]["relPath"]
            self.assertTrue(vtt_rel.startswith("assets/") and vtt_rel.endswith(".vtt"))
            self.assertTrue((src_dir / vtt_rel).is_file())

            # 2. Search subtitle keyword -> returns videoTimestamp + videoTimestampText
            hit_resp = search.search("残差连接")
            self.assertEqual(hit_resp["total"], 1)
            hit = hit_resp["items"][0]
            self.assertEqual(hit["sourceId"], src.id)
            self.assertEqual(hit["pageId"], "ep1")
            self.assertAlmostEqual(hit["videoTimestamp"], 84.2, places=1)
            self.assertEqual(hit["videoTimestampText"], "01:24")
            self.assertNotIn("subtitleCues", hit["meta"])

            # 3. Clear subtitles -> .vtt deleted & search no longer matches
            cleared = chapters.clear_chapter_subtitles(src.id, "ep1")
            self.assertTrue(cleared["removed"])
            self.assertIn(vtt_rel, cleared["cleanedAssets"])
            self.assertFalse((src_dir / vtt_rel).exists())
            after_clear = search.search("残差连接")
            self.assertEqual(after_clear["total"], 0)


class ContentRangeHostingTests(unittest.TestCase):
    def test_content_static_range_head_and_traversal_guard(self) -> None:
        import http.client
        from http.server import ThreadingHTTPServer
        from server import import_server

        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            root = tmp_path / "content"
            sample_dir = root / "demo" / "assets"
            sample_dir.mkdir(parents=True, exist_ok=True)
            payload = bytes(i % 251 for i in range(2048))
            sample_file = sample_dir / "sample.mp4"
            sample_file.write_bytes(payload)

            outside_secret = tmp_path / "secret.txt"
            outside_secret.write_text("top-secret", encoding="utf-8")
            escape_link = sample_dir / "escape.txt"
            escape_link.symlink_to(outside_secret)

            server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            with mock.patch.object(import_server, "ROOT", root):
                thread.start()
                try:
                    # HEAD request
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("HEAD", "/content/demo/assets/sample.mp4")
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.getheader("Accept-Ranges"), "bytes")
                    self.assertEqual(resp.getheader("Content-Type"), "video/mp4")
                    self.assertEqual(resp.getheader("Content-Length"), "2048")
                    self.assertEqual(body, b"")
                    conn.close()

                    # Explicit byte range 0-1023
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("GET", "/content/demo/assets/sample.mp4", headers={"Range": "bytes=0-1023"})
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 206)
                    self.assertEqual(resp.getheader("Accept-Ranges"), "bytes")
                    self.assertEqual(resp.getheader("Content-Range"), "bytes 0-1023/2048")
                    self.assertEqual(resp.getheader("Content-Length"), "1024")
                    self.assertEqual(body, payload[:1024])
                    conn.close()

                    # Open-ended byte range 1500-
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("GET", "/content/demo/assets/sample.mp4", headers={"Range": "bytes=1500-"})
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 206)
                    self.assertEqual(resp.getheader("Content-Range"), "bytes 1500-2047/2048")
                    self.assertEqual(body, payload[1500:])
                    conn.close()

                    # Suffix byte range -100
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("GET", "/content/demo/assets/sample.mp4", headers={"Range": "bytes=-100"})
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 206)
                    self.assertEqual(resp.getheader("Content-Range"), "bytes 1948-2047/2048")
                    self.assertEqual(body, payload[-100:])
                    conn.close()

                    # Unsatisfiable byte range -> 416
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("GET", "/content/demo/assets/sample.mp4", headers={"Range": "bytes=9999-10000"})
                    resp = conn.getresponse()
                    resp.read()
                    self.assertEqual(resp.status, 416)
                    self.assertEqual(resp.getheader("Content-Range"), "bytes */2048")
                    conn.close()

                    # Path traversal & symlink escape -> 404
                    for bad_path in (
                        "/content/../secret.txt",
                        "/content/demo/%2e%2e/%2e%2e/secret.txt",
                        "/content/demo/assets/escape.txt",
                    ):
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                        conn.request("GET", bad_path)
                        resp = conn.getresponse()
                        resp.read()
                        self.assertEqual(resp.status, 404, f"expected 404 for {bad_path}")
                        conn.close()
                finally:
                    server.shutdown()
                    server.server_close()


class ProbeCookieReuseTests(unittest.TestCase):
    def test_load_saved_bilibili_cookies_from_sqlite_and_cache(self) -> None:
        import sqlite3
        import time
        from server.video_import import (
            _CHROMIUM_EPOCH_OFFSET,
            _save_bilibili_cookies_cache,
            load_saved_bilibili_cookies,
        )

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            prof_dir = data_dir / "browser-profiles" / "bili-profile-1"
            db_path = prof_dir / "Default" / "Cookies"
            db_path.parent.mkdir(parents=True, exist_ok=True)

            future_utc = int((time.time() + 3600 + _CHROMIUM_EPOCH_OFFSET) * 1_000_000)
            past_utc = int((time.time() - 3600 + _CHROMIUM_EPOCH_OFFSET) * 1_000_000)
            conn = sqlite3.connect(db_path)
            conn.execute("CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, expires_utc INTEGER)")
            conn.execute("INSERT INTO cookies VALUES ('.bilibili.com', 'SESSDATA', 'sqlite-sess-123', ?)", (future_utc,))
            conn.execute("INSERT INTO cookies VALUES ('.bilibili.com', 'bili_jct', 'expired-jct', ?)", (past_utc,))
            conn.execute("INSERT INTO cookies VALUES ('.example.com', 'SESSDATA', 'wrong-host', ?)", (future_utc,))
            conn.commit()
            conn.close()

            loaded = load_saved_bilibili_cookies(data_dir)
            self.assertEqual(loaded.get("SESSDATA"), "sqlite-sess-123")
            self.assertNotIn("bili_jct", loaded)

            # Saving cache takes precedence and skips expired entries
            _save_bilibili_cookies_cache(
                prof_dir,
                data_dir,
                {"SESSDATA": "cached-sess-999", "bili_jct": "cached-jct"},
                cookie_items=[
                    {"name": "SESSDATA", "expires": time.time() + 7200},
                    {"name": "bili_jct", "expires": time.time() - 60},
                ],
            )
            cached = load_saved_bilibili_cookies(data_dir)
            self.assertEqual(cached.get("SESSDATA"), "cached-sess-999")
            self.assertNotIn("bili_jct", cached)

    def test_probe_video_endpoint_reuses_saved_bilibili_cookies(self) -> None:
        import http.client
        import json
        from http.server import ThreadingHTTPServer
        from server import import_server
        from server.video_import import _save_bilibili_cookies_cache

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            _save_bilibili_cookies_cache(None, data_dir, {"SESSDATA": "reused-sess-token"})
            captured: dict = {}

            def fake_probe(url: str, *, cookies=None, proxy="", timeout=15.0):
                captured["url"] = url
                captured["cookies"] = cookies
                return {"supported": True, "platform": "bilibili", "loggedIn": bool((cookies or {}).get("SESSDATA")), "qualities": []}

            server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            with mock.patch.object(import_server, "DATA", data_dir), \
                 mock.patch("server.video_import.probe_video", side_effect=fake_probe):
                thread.start()
                try:
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    body = json.dumps({"url": "https://www.bilibili.com/video/BV1Ha4y1v7Kp/"}).encode("utf-8")
                    conn.request("POST", "/api/import/probe-video", body=body, headers={"Content-Type": "application/json"})
                    resp = conn.getresponse()
                    data = json.loads(resp.read().decode("utf-8"))
                    self.assertEqual(resp.status, 200)
                    self.assertTrue(data["loggedIn"])
                    self.assertEqual(captured["cookies"], {"SESSDATA": "reused-sess-token"})
                    conn.close()
                finally:
                    server.shutdown()
                    server.server_close()


class StreamDownloadRetryAndEpisodeValidationTests(unittest.TestCase):
    def test_stream_download_resumes_after_transient_drop(self) -> None:
        from server.video_import import _stream_download

        full_data = b"0123456789" * 100  # 1000 bytes
        calls: list[dict] = []

        class FakeResp:
            def __init__(self, status: int, headers: dict[str, str], chunks: list[bytes], fail_after: bool = False):
                self.status = status
                self.headers = headers
                self._chunks = list(chunks)
                self._fail_after = fail_after

            def read(self, _size: int = -1) -> bytes:
                if self._chunks:
                    return self._chunks.pop(0)
                if self._fail_after:
                    raise TimeoutError("simulated read timeout")
                return b""

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        class FakeOpener:
            def open(self, req, timeout=15.0):
                range_hdr = req.headers.get("Range")
                calls.append({"range": range_hdr, "timeout": timeout})
                if len(calls) == 1:
                    # First attempt sends 400 bytes then times out
                    return FakeResp(200, {"Content-Length": str(len(full_data))}, [full_data[:400]], fail_after=True)
                # Second attempt resumes from byte 400 via Range 206
                self.assert_range = range_hdr
                return FakeResp(
                    206,
                    {
                        "Content-Length": str(len(full_data) - 400),
                        "Content-Range": f"bytes 400-{len(full_data) - 1}/{len(full_data)}",
                    },
                    [full_data[400:]],
                )

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "video.mp4"
            cancel = threading.Event()
            with (
                mock.patch("server.video_import.validate_url", return_value=("https://mock.bili/video.m4s", ["93.184.216.34"])),
                mock.patch("server.video_import._build_opener", return_value=FakeOpener()),
            ):
                written = _stream_download(
                    "https://mock.bili/video.m4s",
                    dest,
                    cookies=None,
                    referer="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                    proxy="",
                    timeout=20.0,
                    cancel_event=cancel,
                    retries=2,
                    retry_backoff=0.05,
                )
            self.assertEqual(written, len(full_data))
            self.assertEqual(dest.read_bytes(), full_data)
            self.assertEqual(len(calls), 2)
            self.assertIsNone(calls[0]["range"])
            self.assertEqual(calls[1]["range"], "bytes=400-")
            self.assertGreaterEqual(calls[0]["timeout"], 15.0)

    def test_stream_download_respects_cancel_during_retry_backoff(self) -> None:
        from server.import_control import ImportInterrupted
        from server.video_import import _stream_download

        cancel = threading.Event()

        class FailingOpener:
            def open(self, _req, timeout=15.0):
                # Trigger cancel shortly after first failure
                threading.Timer(0.05, cancel.set).start()
                raise TimeoutError("transient network drop")

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "video.mp4"
            with (
                mock.patch("server.video_import.validate_url", return_value=("https://mock.bili/video.m4s", ["93.184.216.34"])),
                mock.patch("server.video_import._build_opener", return_value=FailingOpener()),
            ):
                with self.assertRaises(ImportInterrupted):
                    _stream_download(
                        "https://mock.bili/video.m4s",
                        dest,
                        cookies=None,
                        referer="https://www.bilibili.com/video/BV1Ha4y1v7Kp/",
                        proxy="",
                        timeout=20.0,
                        cancel_event=cancel,
                        retries=3,
                        retry_backoff=5.0,
                    )

    def test_multi_episode_empty_selection_rejected_in_importer_and_api(self) -> None:
        import http.client
        import json
        from http.server import ThreadingHTTPServer
        from server import import_server

        with tempfile.TemporaryDirectory() as tmp:
            store = TaskStore(Path(tmp) / "tasks.sqlite")
            src = SourceConfig(id="bili-mp", name="多P测试", homepage="https://www.bilibili.com/video/BV1MultiPart1/")
            progress = ImportProgress(task_id="task-empty-ep", source_id=src.id)
            importer = BilibiliVideoImporter(
                src,
                Path(tmp) / "content" / src.id,
                store,
                progress,
                threading.Event(),
                progress_lock=threading.Lock(),
                selected_episodes=[],
            )
            multi_probe = {
                "episodes": [
                    {"id": "BV1MultiPart1:p1", "index": 1, "page": 1, "title": "P1"},
                    {"id": "BV1MultiPart1:p2", "index": 2, "page": 2, "title": "P2"},
                ]
            }
            with self.assertRaisesRegex(ValueError, "请至少选择一集"):
                importer._select_episodes(multi_probe)

            # Unmatched tokens on multi-episode video also rejected instead of silent fallback
            importer_bad = BilibiliVideoImporter(
                src,
                Path(tmp) / "content" / src.id,
                store,
                progress,
                threading.Event(),
                progress_lock=threading.Lock(),
                selected_episodes=["non-existent-id"],
            )
            with self.assertRaisesRegex(ValueError, "请至少选择一集"):
                importer_bad._select_episodes(multi_probe)

            # HTTP POST /api/import with explicit empty selectedEpisodes -> 400
            server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                payload = json.dumps({
                    "source": src.as_dict(),
                    "selectedEpisodes": [],
                }).encode("utf-8")
                conn.request("POST", "/api/import", body=payload, headers={"Content-Type": "application/json"})
                resp = conn.getresponse()
                err = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(resp.status, 400)
                self.assertIn("请至少选择一集", err.get("error", ""))
                conn.close()
            finally:
                server.shutdown()
                server.server_close()


if __name__ == "__main__":
    unittest.main()
