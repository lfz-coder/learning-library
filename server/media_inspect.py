"""Unified URL media inspection, browser network sniffing, remote media hosting, and generic media import."""
from __future__ import annotations

import hashlib
import html as html_lib
import mimetypes
import re
import shutil
import subprocess
import tempfile
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from bs4 import BeautifulSoup

from .asset_upload import ASSET_RULES, MIME_TO_EXT, AssetUploadError, save_source_asset
from .direct_session import _tls_context
from .import_control import ImportInterrupted
from .models import ImportProgress, SourceConfig
from .snapshot_files import identifier, publish, publish_file
from .snapshots import PageSnapshots
from .task_store import TaskStore
from .video_import import (
    USER_AGENT,
    _ACCESS_LABELS,
    _build_opener,
    _extract_video_poster_ffmpeg,
    _http_get_bytes,
    _stream_download,
    format_size,
    has_ffmpeg,
    is_bilibili_video_url,
    is_direct_video_url,
    probe_bilibili_video,
)

DIRECT_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif"})
DIRECT_AUDIO_EXTS = frozenset({".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"})
DIRECT_VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".ogv", ".m4v"})
HLS_EXTS = frozenset({".m3u8"})

_M3U8_URL_RE = re.compile(r"""https?://[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?""", re.IGNORECASE)
_DIRECT_MEDIA_URL_RE = re.compile(
    r"""https?://[^\s"'<>\\]+\.(?:mp4|webm|mov|m4v|mp3|m4a|wav|ogg)(?:\?[^\s"'<>\\]*)?""",
    re.IGNORECASE,
)


def is_direct_image_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        return False
    return Path(parsed.path).suffix.lower() in DIRECT_IMAGE_EXTS


def is_direct_audio_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        return False
    return Path(parsed.path).suffix.lower() in DIRECT_AUDIO_EXTS


def is_hls_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        return False
    return Path(parsed.path).suffix.lower() in HLS_EXTS


def is_generic_direct_media_url(url: str) -> bool:
    return (
        is_direct_video_url(url)
        or is_direct_audio_url(url)
        or is_direct_image_url(url)
        or is_hls_url(url)
    )


def _guess_kind_from_mime(mime: str) -> tuple[str | None, str]:
    m = (mime or "").split(";", 1)[0].strip().lower()
    if m.startswith("image/"):
        return "image", "direct"
    if m.startswith("audio/"):
        return "audio", "direct"
    if m in ("application/vnd.apple.mpegurl", "application/x-mpegurl"):
        return "video", "hls"
    if m.startswith("video/"):
        return "video", "direct"
    return None, "direct"


def _url_filename(url: str, fallback: str = "媒体文件") -> str:
    parsed = urllib.parse.urlsplit(url)
    name = urllib.parse.unquote(Path(parsed.path).name or "").strip()
    return name or fallback


def _head_or_peek_mime(url: str, *, proxy: str = "", timeout: float = 10.0) -> tuple[str, str]:
    """Return (content_type, final_url) via HEAD, falling back to Range GET."""
    opener = _build_opener(proxy)
    headers = {"User-Agent": USER_AGENT}
    for method in ("HEAD", "GET"):
        try:
            req_headers = dict(headers)
            if method == "GET":
                req_headers["Range"] = "bytes=0-1023"
            req = urllib.request.Request(url, headers=req_headers, method=method)
            with opener.open(req, timeout=timeout) as resp:
                ct = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                return ct, resp.geturl() or url
        except urllib.error.HTTPError as exc:
            if method == "HEAD" and exc.code in (403, 405, 501):
                continue
            return "", url
        except Exception:
            if method == "HEAD":
                continue
            return "", url
    return "", url


def _build_simple_video_probe(
    url: str,
    title: str,
    candidates: list[dict[str, Any]],
    *,
    poster: str = "",
    platform: str = "html5",
) -> dict[str, Any]:
    qualities = []
    for idx, cand in enumerate(candidates, 1):
        ext = (cand.get("ext") or "MP4").upper().lstrip(".")
        qualities.append({
            "qn": idx,
            "label": cand.get("label") or (f"视频流 #{idx} ({ext})" if len(candidates) > 1 else f"原始视频 ({ext})"),
            "shortLabel": ext[:8] or "VIDEO",
            "width": 0,
            "height": 0,
            "fps": None,
            "codec": ext[:8] or "VIDEO",
            "estimatedBytes": None,
            "estimatedSizeText": "",
            "access": "available",
            "accessLabel": _ACCESS_LABELS["available"],
            "hasAudio": True,
            "recommended": idx == 1,
            "src": cand["url"],
            "streamType": cand.get("streamType") or "direct",
        })
    return {
        "supported": bool(qualities),
        "platform": platform,
        "url": url,
        "title": title,
        "description": "",
        "author": "",
        "duration": 0,
        "durationText": "",
        "poster": poster,
        "loggedIn": False,
        "isVip": False,
        "username": "",
        "ffmpegAvailable": has_ffmpeg(),
        "maxAvailableQn": 1 if qualities else 0,
        "maxLoginUnlockableQn": 1 if qualities else 0,
        "recommendedQn": 1 if qualities else 0,
        "qualities": qualities,
    }


def _sniff_media_with_playwright(
    url: str,
    *,
    proxy: str = "",
    timeout_ms: int = 15000,
) -> tuple[str, str, list[dict[str, Any]]]:
    """Tier-3 dynamic browser network sniffing using Playwright when available."""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except Exception:
        return "", url, []

    sniffed: list[dict[str, Any]] = []
    seen: set[str] = set()
    title = ""
    final_url = url

    def _record(cand_url: str, mime: str = "", label: str = "") -> None:
        clean = (cand_url or "").strip()
        if not clean or clean.startswith(("blob:", "data:")) or clean in seen:
            return
        kind, stream_type = _guess_kind_from_mime(mime)
        if not kind:
            if is_hls_url(clean):
                kind, stream_type = "video", "hls"
            elif is_direct_video_url(clean):
                kind, stream_type = "video", "direct"
            elif is_direct_audio_url(clean):
                kind, stream_type = "audio", "direct"
        if not kind or kind == "image":
            return
        seen.add(clean)
        ext = Path(urllib.parse.urlsplit(clean).path).suffix.lower() or (".m3u8" if stream_type == "hls" else ".mp4" if kind == "video" else ".mp3")
        sniffed.append({
            "kind": kind,
            "url": clean,
            "mime": mime or "",
            "ext": ext,
            "label": label or f"嗅探{'HLS 流' if stream_type == 'hls' else ('视频' if kind == 'video' else '音频')} ({ext.lstrip('.').upper()})",
            "streamType": stream_type,
            "referer": url,
        })

    try:
        with sync_playwright() as p:
            launch_kwargs: dict[str, Any] = {
                "headless": True,
                "args": ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
            }
            if proxy:
                launch_kwargs["proxy"] = {"server": proxy}
            browser = p.chromium.launch(**launch_kwargs)
            try:
                context = browser.new_context(user_agent=USER_AGENT)
                page = context.new_page()

                def on_response(resp) -> None:
                    try:
                        r_url = resp.url
                        ct = (resp.headers or {}).get("content-type", "")
                        _record(r_url, ct)
                    except Exception:
                        pass

                page.on("response", on_response)
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                try:
                    page.wait_for_timeout(1800)
                except Exception:
                    pass
                title = page.title() or ""
                final_url = page.url or url
                dom_media = page.evaluate(
                    """() => {
                        const out = [];
                        for (const v of document.querySelectorAll('video, audio')) {
                            const tag = v.tagName.toLowerCase();
                            const srcs = [];
                            if (v.currentSrc) srcs.push(v.currentSrc);
                            if (v.src) srcs.push(v.src);
                            for (const s of v.querySelectorAll('source[src]')) {
                                if (s.src) srcs.push(s.src);
                            }
                            for (const u of srcs) out.push({ tag, url: u });
                        }
                        return out;
                    }"""
                )
                for item in dom_media or []:
                    u = str(item.get("url") or "")
                    tag = str(item.get("tag") or "video")
                    _record(u, "audio/mpeg" if tag == "audio" else "video/mp4")
            finally:
                browser.close()
    except Exception:
        return title, final_url, sniffed

    return title, final_url, sniffed


def inspect_media_url(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 15.0,
    allow_browser_sniff: bool = True,
) -> dict[str, Any]:
    """Unified 3-tier URL media inspection:
    0. Enhanced site adapter (Bilibili)
    1. Direct media URL / HEAD Content-Type (image / audio / video / HLS .m3u8)
    2. Static HTML extraction (<video>/<audio>/<source>/og:video/og:audio/.m3u8)
    3. Dynamic Playwright network sniffing (optional fallback for SPA media pages)
    """
    cleaned = (url or "").strip()
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("请输入有效的 http:// 或 https:// 网址")

    # Tier 0: Bilibili enhanced adapter
    if is_bilibili_video_url(cleaned):
        probe = probe_bilibili_video(cleaned, cookies=cookies, proxy=proxy, timeout=timeout)
        candidates = [
            {
                "kind": "video",
                "url": cleaned,
                "mime": "video/mp4",
                "ext": ".mp4",
                "label": q.get("label") or "B 站视频",
                "streamType": "bilibili",
                "referer": "https://www.bilibili.com/",
            }
            for q in (probe.get("qualities") or [])[:1]
        ]
        return {
            "url": cleaned,
            "finalUrl": cleaned,
            "kind": "video",
            "title": probe.get("title") or cleaned,
            "platform": "bilibili",
            "mime": "video/mp4",
            "candidates": candidates,
            "videoProbe": probe,
            "canHostLocally": True,
            "reason": "已识别为 B 站视频（支持清晰度选择、分集与字幕）",
        }

    # Tier 1a: Direct extension match
    ext = Path(parsed.path).suffix.lower()
    if ext in DIRECT_IMAGE_EXTS:
        name = _url_filename(cleaned, "图片")
        mime = mimetypes.guess_type(name)[0] or "image/png"
        return {
            "url": cleaned,
            "finalUrl": cleaned,
            "kind": "image",
            "title": name,
            "platform": "direct",
            "mime": mime,
            "candidates": [{
                "kind": "image",
                "url": cleaned,
                "mime": mime,
                "ext": ext,
                "label": f"直链图片 ({ext.lstrip('.').upper()})",
                "streamType": "direct",
            }],
            "videoProbe": None,
            "canHostLocally": True,
            "reason": f"已识别为图片直链（{ext.lstrip('.').upper()}）",
        }

    if ext in DIRECT_AUDIO_EXTS:
        name = _url_filename(cleaned, "音频")
        mime = mimetypes.guess_type(name)[0] or "audio/mpeg"
        return {
            "url": cleaned,
            "finalUrl": cleaned,
            "kind": "audio",
            "title": name,
            "platform": "direct",
            "mime": mime,
            "candidates": [{
                "kind": "audio",
                "url": cleaned,
                "mime": mime,
                "ext": ext,
                "label": f"直链音频 ({ext.lstrip('.').upper()})",
                "streamType": "direct",
            }],
            "videoProbe": None,
            "canHostLocally": True,
            "reason": f"已识别为音频直链（{ext.lstrip('.').upper()}）",
        }

    if ext in DIRECT_VIDEO_EXTS or ext in HLS_EXTS:
        stream_type = "hls" if ext in HLS_EXTS else "direct"
        name = _url_filename(cleaned, "在线视频")
        mime = "application/vnd.apple.mpegurl" if stream_type == "hls" else (mimetypes.guess_type(name)[0] or "video/mp4")
        cand = {
            "kind": "video",
            "url": cleaned,
            "mime": mime,
            "ext": ext,
            "label": f"{'HLS 流媒体' if stream_type == 'hls' else '直链视频'} ({ext.lstrip('.').upper()})",
            "streamType": stream_type,
        }
        return {
            "url": cleaned,
            "finalUrl": cleaned,
            "kind": "video",
            "title": name,
            "platform": stream_type,
            "mime": mime,
            "candidates": [cand],
            "videoProbe": _build_simple_video_probe(cleaned, name, [cand], platform=stream_type),
            "canHostLocally": True if (stream_type == "direct" or has_ffmpeg()) else False,
            "reason": f"已识别为{'HLS 视频流（.m3u8）' if stream_type == 'hls' else '视频直链'}",
        }

    # Tier 1b: HEAD / Range GET Content-Type detection (for extensionless CDN URLs)
    ct, final_url = _head_or_peek_mime(cleaned, proxy=proxy, timeout=min(timeout, 10.0))
    detected_kind, stream_type = _guess_kind_from_mime(ct)
    if detected_kind:
        resolved_ext = MIME_TO_EXT.get(ct) or (".m3u8" if stream_type == "hls" else (".png" if detected_kind == "image" else ".mp3" if detected_kind == "audio" else ".mp4"))
        name = _url_filename(final_url, "媒体文件")
        cand = {
            "kind": detected_kind,
            "url": final_url,
            "mime": ct,
            "ext": resolved_ext,
            "label": f"直链{'图片' if detected_kind == 'image' else '音频' if detected_kind == 'audio' else '视频'} ({resolved_ext.lstrip('.').upper()})",
            "streamType": stream_type,
        }
        return {
            "url": cleaned,
            "finalUrl": final_url,
            "kind": detected_kind,
            "title": name,
            "platform": stream_type,
            "mime": ct,
            "candidates": [cand],
            "videoProbe": _build_simple_video_probe(final_url, name, [cand], platform=stream_type) if detected_kind == "video" else None,
            "canHostLocally": True,
            "reason": f"通过 Content-Type ({ct}) 识别为{'图片' if detected_kind == 'image' else '音频' if detected_kind == 'audio' else '视频'}",
        }

    # Tier 2: Static HTML extraction
    raw_bytes = b""
    page_ct = ""
    try:
        raw_bytes, page_ct = _http_get_bytes(
            final_url,
            cookies=cookies,
            proxy=proxy,
            timeout=timeout,
            max_bytes=5 * 1024 * 1024,
            allowed_content_types=("text/html", "application/xhtml+xml", "text/plain"),
        )
    except Exception:
        raw_bytes = b""

    html_text = raw_bytes.decode("utf-8", "replace") if raw_bytes else ""
    title = cleaned
    poster = ""
    video_cands: list[dict[str, Any]] = []
    audio_cands: list[dict[str, Any]] = []
    seen_cands: set[str] = set()
    plain_len = 0

    def _add_cand(kind: str, raw_u: str, mime: str = "", label: str = "") -> None:
        if not raw_u or raw_u.startswith(("blob:", "data:", "javascript:")):
            return
        abs_u = urllib.parse.urljoin(final_url, raw_u.strip())
        if abs_u in seen_cands:
            return
        seen_cands.add(abs_u)
        st = "hls" if is_hls_url(abs_u) else "direct"
        c_ext = Path(urllib.parse.urlsplit(abs_u).path).suffix.lower() or (".m3u8" if st == "hls" else ".mp4" if kind == "video" else ".mp3")
        item = {
            "kind": kind,
            "url": abs_u,
            "mime": mime or "",
            "ext": c_ext,
            "label": label or f"页面{'视频' if kind == 'video' else '音频'} ({c_ext.lstrip('.').upper()})",
            "streamType": st,
            "referer": final_url,
        }
        if kind == "video":
            video_cands.append(item)
        elif kind == "audio":
            audio_cands.append(item)

    if html_text:
        soup = BeautifulSoup(html_text, "html.parser")
        og_title = soup.select_one('meta[property="og:title"]')
        h1 = soup.select_one("h1")
        title = (
            (h1.get_text(" ", strip=True) if h1 else "")
            or (str(og_title.get("content") or "").strip() if og_title else "")
            or (soup.title.get_text(" ", strip=True) if soup.title else "")
            or cleaned
        )
        for v in soup.select("video"):
            if not poster and v.get("poster"):
                poster = urllib.parse.urljoin(final_url, str(v["poster"]))
            if v.get("src"):
                _add_cand("video", str(v["src"]))
            for s in v.select("source[src]"):
                _add_cand("video", str(s["src"]), str(s.get("type") or ""))
        for a in soup.select("audio"):
            if a.get("src"):
                _add_cand("audio", str(a["src"]))
            for s in a.select("source[src]"):
                _add_cand("audio", str(s["src"]), str(s.get("type") or ""))
        for meta_sel, m_kind in (
            ('meta[property="og:video"]', "video"),
            ('meta[property="og:video:secure_url"]', "video"),
            ('meta[property="og:video:url"]', "video"),
            ('meta[property="og:audio"]', "audio"),
            ('meta[property="og:audio:secure_url"]', "audio"),
        ):
            for tag in soup.select(meta_sel):
                content = str(tag.get("content") or "").strip()
                if content and (is_direct_video_url(content) or is_hls_url(content) or is_direct_audio_url(content)):
                    _add_cand(m_kind, content)
        for m in _M3U8_URL_RE.findall(html_text):
            _add_cand("video", m, "application/vnd.apple.mpegurl", "页面 HLS 流 (M3U8)")
        body_el = soup.body
        plain_len = len(body_el.get_text(" ", strip=True)) if body_el else 0

    if video_cands:
        plat = "hls" if video_cands[0]["streamType"] == "hls" else "html5"
        return {
            "url": cleaned,
            "finalUrl": final_url,
            "kind": "video",
            "title": title,
            "platform": plat,
            "mime": video_cands[0].get("mime") or "video/mp4",
            "candidates": video_cands,
            "videoProbe": _build_simple_video_probe(final_url, title, video_cands, poster=poster, platform=plat),
            "canHostLocally": True,
            "reason": f"已在页面中探测到 {len(video_cands)} 个视频源",
        }

    if audio_cands:
        return {
            "url": cleaned,
            "finalUrl": final_url,
            "kind": "audio",
            "title": title,
            "platform": "html5",
            "mime": audio_cands[0].get("mime") or "audio/mpeg",
            "candidates": audio_cands,
            "videoProbe": None,
            "canHostLocally": True,
            "reason": f"已在页面中探测到 {len(audio_cands)} 个音频源",
        }

    # Tier 3: Playwright dynamic network sniffing (only when static HTML had little text / SPA shell)
    if allow_browser_sniff and plain_len < 300:
        sn_title, sn_final, sniffed = _sniff_media_with_playwright(final_url, proxy=proxy)
        if sn_title and title == cleaned:
            title = sn_title
        if sniffed:
            first_kind = sniffed[0]["kind"]
            plat = "hls" if sniffed[0]["streamType"] == "hls" else "html5"
            return {
                "url": cleaned,
                "finalUrl": sn_final or final_url,
                "kind": first_kind,
                "title": title,
                "platform": plat,
                "mime": sniffed[0].get("mime") or ("video/mp4" if first_kind == "video" else "audio/mpeg"),
                "candidates": sniffed,
                "videoProbe": _build_simple_video_probe(sn_final or final_url, title, [c for c in sniffed if c["kind"] == "video"], platform=plat)
                if first_kind == "video" else None,
                "canHostLocally": True,
                "reason": f"通过无头浏览器网络嗅探发现 {len(sniffed)} 个媒体流",
            }

    return {
        "url": cleaned,
        "finalUrl": final_url,
        "kind": "article",
        "title": title,
        "platform": "web",
        "mime": page_ct.split(";", 1)[0].strip().lower() or "text/html",
        "candidates": [],
        "videoProbe": None,
        "canHostLocally": False,
        "reason": "已识别为普通网页文章（将按网页正文方式导入）",
    }


def _download_hls_to_mp4(url: str, dest: Path, *, referer: str = "", proxy: str = "", timeout: int = 300) -> None:
    if not has_ffmpeg():
        raise AssetUploadError("本地未检测到 ffmpeg，无法离线封装 HLS (.m3u8) 视频流", status=422)
    cmd = ["ffmpeg", "-y", "-loglevel", "error"]
    if referer:
        cmd.extend(["-headers", f"Referer: {referer}\r\nUser-Agent: {USER_AGENT}\r\n"])
    if proxy:
        cmd.extend(["-http_proxy", proxy])
    cmd.extend(["-i", url, "-c", "copy", "-bsf:a", "aac_adtstoasc", str(dest)])
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0 or not dest.exists() or dest.stat().st_size <= 0:
        raise AssetUploadError(f"HLS 视频封装失败：{(proc.stderr or '').strip()[:240]}", status=502)


def fetch_remote_media(
    url: str,
    *,
    store=None,
    root: Path | None = None,
    source_id: str | None = None,
    media_dir: Path | None = None,
    referer: str = "",
    proxy: str = "",
    timeout: float = 30.0,
    allow_browser_sniff: bool = True,
) -> dict[str, Any]:
    """Inspect a URL, download the resolved image/audio/video locally, and return local hosted metadata."""
    cleaned = (url or "").strip()
    info = inspect_media_url(cleaned, proxy=proxy, timeout=min(timeout, 15.0), allow_browser_sniff=allow_browser_sniff)
    kind = info.get("kind")
    candidates = info.get("candidates") or []
    if kind not in ("image", "audio", "video") or not candidates:
        raise AssetUploadError("该链接未识别出可托管的图片、音频或视频流", status=422)

    chosen = candidates[0]
    media_url = str(chosen.get("url") or cleaned)
    stream_type = str(chosen.get("streamType") or "direct")
    eff_referer = referer or str(chosen.get("referer") or info.get("finalUrl") or cleaned)
    title = str(info.get("title") or _url_filename(media_url, "media"))

    if stream_type == "bilibili":
        raise AssetUploadError("B 站多轨视频请通过「新建资料源」导入以支持清晰度与分集选择", status=422)

    with tempfile.TemporaryDirectory(prefix="ll-fetch-media-") as tmpdir:
        tmp_path = Path(tmpdir)
        if stream_type == "hls":
            out_file = tmp_path / "stream.mp4"
            _download_hls_to_mp4(media_url, out_file, referer=eff_referer, proxy=proxy)
            data = out_file.read_bytes()
            filename = f"{Path(title).stem or 'video'}.mp4"
            mime = "video/mp4"
        else:
            ext = str(chosen.get("ext") or Path(urllib.parse.urlsplit(media_url).path).suffix.lower() or "")
            max_bytes = 20 * 1024 * 1024 if kind == "image" else 100 * 1024 * 1024
            data, resp_ct = _http_get_bytes(
                media_url,
                referer=eff_referer,
                proxy=proxy,
                timeout=timeout,
                max_bytes=max_bytes,
            )
            mime = (resp_ct or chosen.get("mime") or "").split(";", 1)[0].strip().lower()
            if not ext and mime in MIME_TO_EXT:
                ext = MIME_TO_EXT[mime]
            if not ext:
                ext = ".png" if kind == "image" else ".mp3" if kind == "audio" else ".mp4"
            if ext == ".jpeg":
                ext = ".jpg"
            if ext == ".ogv":
                ext = ".ogg"
            if ext == ".m4v":
                ext = ".mp4"
            if ext not in ASSET_RULES:
                ext = MIME_TO_EXT.get(mime, ".png" if kind == "image" else ".mp3" if kind == "audio" else ".mp4")
            filename = _url_filename(media_url, f"media{ext}")
            if not Path(filename).suffix:
                filename = f"{filename}{ext}"

    if source_id and store is not None and root is not None:
        saved = save_source_asset(
            store,
            root,
            source_id,
            filename=filename,
            content_type=mime,
            data=data,
        )
        saved["originalUrl"] = cleaned
        saved["title"] = title
        return saved

    if media_dir is not None:
        ext = Path(filename).suffix.lower()
        if ext not in ASSET_RULES:
            ext = MIME_TO_EXT.get(mime, ".png" if kind == "image" else ".mp3" if kind == "audio" else ".mp4")
        resolved_kind, canonical_mime, max_bytes = ASSET_RULES[ext]
        if len(data) > max_bytes:
            raise AssetUploadError(f"媒体文件超过 {max_bytes // (1024 * 1024)}MB 上限", status=413)
        checksum = hashlib.sha256(data).hexdigest()
        media_dir.mkdir(parents=True, exist_ok=True)
        target = media_dir / f"{checksum[:16]}{ext}"
        if not target.exists():
            target.write_bytes(data)
        result: dict[str, Any] = {
            "url": f"/content/_media/{target.name}",
            "name": filename,
            "mime": canonical_mime,
            "kind": resolved_kind,
            "size": len(data),
            "sha256": checksum,
            "originalUrl": cleaned,
            "title": title,
        }
        if resolved_kind == "video":
            poster_target = media_dir / f"{checksum[:16]}-poster.jpg"
            if not poster_target.exists():
                _extract_video_poster_ffmpeg(target, poster_target)
            if poster_target.is_file() and poster_target.stat().st_size > 0:
                result["posterUrl"] = f"/content/_media/{poster_target.name}"
        return result

    raise ValueError("必须提供 source_id 或 media_dir")


class GenericMediaImporter:
    """Offline importer for direct video/audio/image URLs, HLS streams, and HTML5 media pages."""

    def __init__(
        self,
        source: SourceConfig,
        output_root: Path,
        progress: ImportProgress,
        cancel_event: threading.Event,
        store: TaskStore,
        *,
        progress_lock: threading.RLock,
        on_progress: Callable[[ImportProgress], None] | None = None,
    ):
        self.source = source
        self.output_root = output_root
        self.folder = output_root / source.id
        self.progress = progress
        self.cancel_event = cancel_event
        self.store = store
        self.progress_lock = progress_lock
        self.on_progress = on_progress

    def _check_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise ImportInterrupted("导入已取消")

    def _set_status(self, status: str, message: str, percent: int | None = None) -> None:
        with self.progress_lock:
            self._check_cancelled()
            self.progress.status = status
            self.progress.message = message
            if percent is not None:
                self.progress.progress = max(0, min(100, percent))
            self.store.save(self.progress)
            if self.on_progress:
                self.on_progress(self.progress)

    def run(self) -> dict:
        self._set_status("running", "正在识别媒体链接…", 10)
        url = self.source.homepage.strip()
        info = inspect_media_url(
            url,
            proxy=self.source.proxy,
            timeout=float(self.source.timeout or 25),
            allow_browser_sniff=(self.source.importMode != "direct"),
        )
        kind = info.get("kind")
        candidates = info.get("candidates") or []
        if kind not in ("image", "audio", "video") or not candidates:
            raise ValueError("未在该链接中检测到可下载的视频、音频或图片")

        chosen = candidates[0]
        media_url = str(chosen.get("url") or url)
        stream_type = str(chosen.get("streamType") or "direct")
        referer = str(chosen.get("referer") or info.get("finalUrl") or url)
        title = self.source.name.strip() or str(info.get("title") or _url_filename(media_url, "媒体资源"))

        self._check_cancelled()
        self._set_status("running", f"正在下载{'视频' if kind == 'video' else '音频' if kind == 'audio' else '图片'}到本地…", 35)

        ext = str(chosen.get("ext") or Path(urllib.parse.urlsplit(media_url).path).suffix.lower() or "")
        if stream_type == "hls" or not ext:
            ext = ".mp4" if kind == "video" else ".mp3" if kind == "audio" else ".png"

        assets_dir = self.folder / "assets"
        assets_dir.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(media_url.encode("utf-8")).hexdigest()[:12]
        asset_name = f"media-{digest}{ext}"
        asset_rel = f"assets/{asset_name}"
        asset_path = assets_dir / asset_name

        with tempfile.TemporaryDirectory(prefix="ll-media-import-") as tmpdir:
            tmp_file = Path(tmpdir) / asset_name
            if stream_type == "hls":
                _download_hls_to_mp4(media_url, tmp_file, referer=referer, proxy=self.source.proxy)
            else:
                _stream_download(
                    media_url,
                    tmp_file,
                    cookies=None,
                    referer=referer,
                    proxy=self.source.proxy,
                    cancel_event=self.cancel_event,
                    timeout=float(self.source.timeout or 25),
                )
            self._check_cancelled()
            publish_file(asset_path, tmp_file)

        size_bytes = asset_path.stat().st_size
        public_url = f"/content/{urllib.parse.quote(self.source.id, safe='')}/{asset_rel}"
        safe_title = html_lib.escape(title)
        safe_src = html_lib.escape(public_url, quote=True)
        safe_origin = html_lib.escape(url, quote=True)

        if kind == "video":
            poster_attr = ""
            poster_public_url = ""
            remote_poster = str((info.get("videoProbe") or {}).get("poster") or "").strip()
            if remote_poster and remote_poster.startswith(("http://", "https://")):
                try:
                    p_data, p_ct = _http_get_bytes(
                        remote_poster,
                        referer=referer,
                        proxy=self.source.proxy,
                        timeout=min(float(self.source.timeout or 25), 15.0),
                        max_bytes=10 * 1024 * 1024,
                        allowed_content_types=("image/",),
                    )
                    if p_data:
                        p_ext = (
                            mimetypes.guess_extension(p_ct.split(";")[0].strip())
                            or Path(urllib.parse.urlsplit(remote_poster).path).suffix
                            or ".jpg"
                        )
                        if p_ext == ".jpe":
                            p_ext = ".jpg"
                        poster_rel = f"assets/poster-{digest}{p_ext}"
                        publish(self.folder / poster_rel, p_data)
                        poster_public_url = f"/content/{urllib.parse.quote(self.source.id, safe='')}/{poster_rel}"
                except Exception:
                    poster_public_url = ""
            if not poster_public_url:
                poster_rel = f"assets/poster-{digest}.jpg"
                poster_path = self.folder / poster_rel
                if _extract_video_poster_ffmpeg(asset_path, poster_path):
                    poster_public_url = f"/content/{urllib.parse.quote(self.source.id, safe='')}/{poster_rel}"
            if poster_public_url:
                poster_attr = f' poster="{html_lib.escape(poster_public_url, quote=True)}"'
            media_tag = f'<video controls muted playsinline preload="metadata" src="{safe_src}"{poster_attr}><source src="{safe_src}" /></video>'
        elif kind == "audio":
            media_tag = f'<audio controls preload="metadata" src="{safe_src}"></audio>'
        else:
            media_tag = f'<figure><img src="{safe_src}" alt="{safe_title}" /><figcaption>{safe_title}</figcaption></figure>'

        chapter_html = "\n".join([
            "<main>",
            f"<h1>{safe_title}</h1>",
            media_tag,
            f'<p class="import-meta">大小：{html_lib.escape(format_size(size_bytes))} · 来源：<a href="{safe_origin}">{html_lib.escape(url)}</a></p>',
            "</main>",
        ])

        page_id = identifier(url)
        local_path = f"pages/{page_id}.html"
        publish(self.folder / local_path, chapter_html.encode("utf-8"))

        import json
        from datetime import datetime, timezone

        now_iso = datetime.now(timezone.utc).isoformat()
        record = {
            "id": page_id,
            "parentId": None,
            "sourceId": self.source.id,
            "title": title,
            "slug": page_id,
            "type": "article",
            "originalUrl": url,
            "localPath": local_path,
            "order": 1,
        }
        manifest = {
            "source": self.source.as_dict(),
            "generatedAt": now_iso,
            "pages": [record],
        }
        publish(self.folder / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        self.store.save_page(
            self.progress.task_id,
            self.source.id,
            {
                "id": page_id,
                "parent_id": None,
                "title": title,
                "slug": page_id,
                "page_type": "article",
                "original_url": url,
                "local_path": local_path,
                "order": 1,
            },
        )
        self._set_status("running", "媒体导入完成", 95)
        return {"pages": 1, "assets": 1, "title": title, "kind": kind}
