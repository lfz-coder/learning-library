"""Unified URL media inspection, browser network sniffing, remote media hosting, and generic media import."""
from __future__ import annotations

import hashlib
import html as html_lib
import importlib.util
import ipaddress
import json
import mimetypes
import os
import re
import signal
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from bs4 import BeautifulSoup

from .asset_upload import ASSET_RULES, MIME_TO_EXT, AssetUploadError, save_source_asset
from .browser_session import BrowserSession
from .direct_session import _tls_context
from .import_control import ImportInterrupted
from .models import ImportProgress, SourceConfig
from .net_guard import UnsafeUrlError, validate_proxy_url, validate_url
from .runtime_tools import resolve_bundled_chromium, resolve_yt_dlp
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
    check_disk_space_for_download,
    ffmpeg_executable,
    format_size,
    get_max_media_download_bytes,
    has_ffmpeg,
    is_bilibili_video_url,
    is_direct_video_url,
    probe_bilibili_video,
)

DIRECT_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif"})
DIRECT_AUDIO_EXTS = frozenset({".mp3", ".wav", ".ogg", ".m4a", ".aac", ".flac"})
DIRECT_VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".ogv", ".m4v"})
HLS_EXTS = frozenset({".m3u8"})
DASH_EXTS = frozenset({".mpd"})

_M3U8_URL_RE = re.compile(r"""https?://[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?""", re.IGNORECASE)
_MPD_URL_RE = re.compile(r"""https?://[^\s"'<>\\]+\.mpd(?:\?[^\s"'<>\\]*)?""", re.IGNORECASE)
_DIRECT_MEDIA_URL_RE = re.compile(
    r"""https?://[^\s"'<>\\]+\.(?:mp4|webm|mov|m4v|mp3|m4a|wav|ogg)(?=[?#"'<>\s\\]|$)""",
    re.IGNORECASE,
)
_AD_OR_TRACKER_URL_RE = re.compile(
    r"(?:/ads?/|/advert|/preroll|/midroll|/postroll|/promo|/teaser|/sponsor|doubleclick|googlesyndication|adservice|tracker|beacon|[?&](?:ad|ads|ad_id|preroll)=)",
    re.IGNORECASE,
)
_DASH_ENCRYPTED_RE = re.compile(
    r"<(?:[a-zA-Z0-9_-]+:)?ContentProtection\b|cenc:default_KID|"
    r"urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed|"
    r"urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95|"
    r"urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2",
    re.IGNORECASE,
)
_IGNORED_IFRAME_RE = re.compile(
    r"(?:googlesyndication|doubleclick|google-analytics|googletagmanager|adservice|adsense|"
    r"challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile|disqus\.com|facebook\.com/plugins|platform\.twitter\.com)",
    re.IGNORECASE,
)
_PLAYER_IFRAME_HINT_RE = re.compile(
    r"(?:player|video|embed|vod|stream|play|dplayer|artplayer|jwplayer|vimeo|youtube|youtu\.be|bilibili|dailymotion)",
    re.IGNORECASE,
)
_PLAYER_SCRIPT_HINT_RE = re.compile(
    r"(?:video\.js|video-js|dplayer|artplayer|plyr(?:\.min)?\.js|jwplayer|hls(?:\.min)?\.js|dash\.all|flv(?:\.min)?\.js|xgplayer|ckplayer|shaka-player)",
    re.IGNORECASE,
)
_HLS_ENCRYPTED_KEY_RE = re.compile(r"#EXT-X-(?:SESSION-)?KEY:[^\r\n]*METHOD=(?!NONE\b)[A-Z0-9-]+", re.IGNORECASE)
_MAX_IFRAME_DEPTH = 2
_MAX_IFRAME_FETCHES = 6

PROTECTED_MEDIA_REASON = "该视频受站点保护，暂无法离线保存；将按网页导入并保留原视频外链卡片"

PUBLIC_PLATFORM_LABELS: dict[str, str] = {
    "youtube": "YouTube",
    "soundcloud": "SoundCloud",
    "bandcamp": "Bandcamp",
    "peertube": "PeerTube",
    "mediaccc": "media.ccc.de",
}


def detect_public_platform(url: str) -> str | None:
    """Identify public platforms shared with Android NewPipeExtractor."""
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None
    host = parsed.hostname.strip().lower().strip("[]")
    path = (parsed.path or "").lower()
    if host in ("youtu.be", "youtube.com", "youtube-nocookie.com") or host.endswith((".youtube.com", ".youtube-nocookie.com")):
        return "youtube"
    if host == "soundcloud.com" or host.endswith(".soundcloud.com"):
        return "soundcloud"
    if host == "bandcamp.com" or host.endswith(".bandcamp.com"):
        return "bandcamp"
    if host == "media.ccc.de":
        return "mediaccc"
    if path.startswith(("/videos/watch/", "/w/")):
        return "peertube"
    return None


def is_public_platform_media_url(url: str) -> bool:
    return detect_public_platform(url) is not None


def _is_loopback_host(host: str) -> bool:
    h = (host or "").strip().lower().strip("[]")
    if h in ("localhost", "127.0.0.1", "::1"):
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _is_safe_iframe_url(target_url: str, *, allow_loopback: bool = False) -> bool:
    cleaned = (target_url or "").strip()
    if _IGNORED_IFRAME_RE.search(cleaned):
        return False
    try:
        validate_url(cleaned, allow_private=allow_loopback)
        return True
    except UnsafeUrlError:
        return False


def _parse_int_dim(raw: Any) -> int:
    m = re.match(r"^\s*(\d+)", str(raw or ""))
    return int(m.group(1)) if m else 0


def _detect_page_media_signals(soup: BeautifulSoup, html_text: str, base_url: str) -> tuple[bool, list[dict[str, str]]]:
    """Detect whether a page has player iframes or public player scripts even when plain_len >= 300."""
    iframes: list[dict[str, str]] = []
    seen: set[str] = set()
    has_signal = bool(_PLAYER_SCRIPT_HINT_RE.search(html_text or ""))

    for iframe in soup.select("iframe"):
        raw_src = str(iframe.get("src") or iframe.get("data-src") or "").strip()
        if not raw_src or raw_src.startswith(("about:", "javascript:", "data:")):
            continue
        abs_url = urllib.parse.urljoin(base_url, raw_src)
        if abs_url in seen or _IGNORED_IFRAME_RE.search(abs_url):
            continue
        style = str(iframe.get("style") or "").lower()
        if "display:none" in style.replace(" ", "") or "visibility:hidden" in style.replace(" ", ""):
            continue
        width = _parse_int_dim(iframe.get("width"))
        height = _parse_int_dim(iframe.get("height"))
        allow_fs = (
            iframe.has_attr("allowfullscreen")
            or "fullscreen" in str(iframe.get("allow") or "").lower()
        )
        parent = iframe.parent
        parent_ctx = ""
        if parent is not None:
            parent_ctx = " ".join([
                str(parent.get("id") or ""),
                " ".join(parent.get("class") or ()),
            ])
        iframe_ctx = " ".join([
            abs_url,
            str(iframe.get("id") or ""),
            " ".join(iframe.get("class") or ()),
            str(iframe.get("title") or ""),
            parent_ctx,
        ])
        is_player_like = (
            allow_fs
            or (width >= 300 and height >= 150)
            or bool(_PLAYER_IFRAME_HINT_RE.search(iframe_ctx))
        )
        seen.add(abs_url)
        iframes.append({
            "url": abs_url,
            "title": str(iframe.get("title") or "").strip(),
            "isPlayer": "1" if is_player_like else "",
        })
        if is_player_like:
            has_signal = True

    return has_signal, iframes


def _preflight_media_candidate(
    cand: dict[str, Any],
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 8.0,
    strict_ssrf: bool = False,
) -> tuple[bool, str]:
    """Lightweight HEAD / Range: bytes=0-1 reachability check.
    Returns (reachable, protected_reason). Never bypasses DRM or 403 protection.
    """
    cand_url = str(cand.get("url") or "").strip()
    if not cand_url:
        return False, PROTECTED_MEDIA_REASON
    try:
        validate_url(cand_url)
    except UnsafeUrlError as exc:
        if strict_ssrf:
            raise
        return False, str(exc)
    stream_type = str(cand.get("streamType") or "direct")
    if stream_type in ("bilibili", "ytdlp"):
        return True, ""

    referer = str(cand.get("referer") or "").strip()
    extra_headers = dict(cand.get("headers") or {})
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    opener = _build_opener(clean_proxy)

    def _build_req_headers(extra: dict[str, str] | None = None) -> dict[str, str]:
        h = {"User-Agent": extra_headers.get("User-Agent") or extra_headers.get("user-agent") or USER_AGENT}
        if referer:
            h["Referer"] = referer
        for k, v in extra_headers.items():
            if k.lower() not in ("host", "content-length") and v:
                h[k] = v
        if cookies:
            h["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items() if k)
        if extra:
            h.update(extra)
        return h

    if stream_type == "hls":
        try:
            req = urllib.request.Request(cand_url, headers=_build_req_headers(), method="GET")
            with opener.open(req, timeout=timeout) as resp:
                ct = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                snippet = resp.read(65536).decode("utf-8", "replace")
                if not snippet.lstrip("\ufeff \r\n\t").startswith("#EXTM3U"):
                    return False, PROTECTED_MEDIA_REASON
                if _HLS_ENCRYPTED_KEY_RE.search(snippet):
                    return False, "该视频流已加密（受站点保护），暂无法离线保存"
                return True, ""
        except UnsafeUrlError as exc:
            if strict_ssrf:
                raise
            return False, str(exc)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 451):
                return False, PROTECTED_MEDIA_REASON
            return False, f"视频流暂不可访问（HTTP {exc.code}）"
        except Exception:
            return False, "视频流连接超时或不可访问"

    if stream_type == "dash":
        try:
            req = urllib.request.Request(cand_url, headers=_build_req_headers(), method="GET")
            with opener.open(req, timeout=timeout) as resp:
                ct = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                snippet = resp.read(131072).decode("utf-8", "replace")
                if not re.search(r"<(?:[\w.-]+:)?MPD\b", snippet):
                    return False, PROTECTED_MEDIA_REASON
                if _DASH_ENCRYPTED_RE.search(snippet):
                    return False, "该视频流已加密（受站点保护），暂无法离线保存"
                return True, ""
        except UnsafeUrlError as exc:
            if strict_ssrf:
                raise
            return False, str(exc)
        except urllib.error.HTTPError as exc:
            if exc.code in (401, 403, 451):
                return False, PROTECTED_MEDIA_REASON
            return False, f"视频流暂不可访问（HTTP {exc.code}）"
        except Exception:
            return False, "视频流连接超时或不可访问"

    last_code = 0
    for method in ("HEAD", "GET"):
        try:
            req_headers = _build_req_headers({"Range": "bytes=0-1"} if method == "GET" else None)
            req = urllib.request.Request(cand_url, headers=req_headers, method=method)
            with opener.open(req, timeout=timeout) as resp:
                ct = (resp.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
                if ct in ("text/html", "application/xhtml+xml", "application/xml", "text/xml"):
                    return False, PROTECTED_MEDIA_REASON
                if ct and not cand.get("mime"):
                    cand["mime"] = ct
                return True, ""
        except UnsafeUrlError as exc:
            if strict_ssrf:
                raise
            return False, str(exc)
        except urllib.error.HTTPError as exc:
            last_code = exc.code
            if method == "HEAD" and exc.code in (403, 405, 501):
                continue
            if exc.code in (401, 403, 451):
                return False, PROTECTED_MEDIA_REASON
            return False, f"视频流暂不可访问（HTTP {exc.code}）"
        except Exception:
            if method == "HEAD":
                continue
            return False, "视频流连接超时或不可访问"

    if last_code in (401, 403, 451):
        return False, PROTECTED_MEDIA_REASON
    return False, PROTECTED_MEDIA_REASON


def _yt_dlp_command() -> list[str] | None:
    return resolve_yt_dlp()


_YT_DLP_STATUS_CACHE: dict[str, Any] | None = None
_YT_DLP_STATUS_LOCK = threading.Lock()


def has_yt_dlp() -> bool:
    return _yt_dlp_command() is not None


def get_yt_dlp_status(*, refresh: bool = False) -> dict[str, Any]:
    """Read-only probe of local yt-dlp availability and version. Never downloads executables."""
    global _YT_DLP_STATUS_CACHE
    with _YT_DLP_STATUS_LOCK:
        if _YT_DLP_STATUS_CACHE is not None and not refresh:
            return dict(_YT_DLP_STATUS_CACHE)
    base_cmd = _yt_dlp_command()
    if not base_cmd:
        status = {"available": False, "version": ""}
    else:
        version = ""
        try:
            proc = subprocess.run([*base_cmd, "--version"], capture_output=True, text=True, timeout=5)
            if proc.returncode == 0:
                version = (proc.stdout or "").strip().splitlines()[0].strip() if (proc.stdout or "").strip() else ""
        except Exception:
            version = ""
        status = {"available": True, "version": version}
    with _YT_DLP_STATUS_LOCK:
        _YT_DLP_STATUS_CACHE = dict(status)
    return dict(status)


def _probe_with_yt_dlp(
    url: str,
    *,
    proxy: str = "",
    timeout: float = 20.0,
) -> dict[str, Any] | None:
    """Optional PC-only read-only metadata probe via yt-dlp when installed. Never bypasses DRM."""
    validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    base_cmd = _yt_dlp_command()
    if not base_cmd:
        return None
    cmd = [*base_cmd, "--ignore-config", "--dump-single-json", "--no-playlist", "--no-warnings", "--skip-download"]
    if clean_proxy:
        cmd.extend(["--proxy", clean_proxy])
    cmd.append(url)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except Exception:
        return None
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        return None
    try:
        info = json.loads(proc.stdout)
    except Exception:
        return None
    if not isinstance(info, dict):
        return None
    if info.get("has_drm"):
        return {
            "url": url,
            "finalUrl": str(info.get("webpage_url") or url),
            "kind": "article",
            "title": str(info.get("title") or url),
            "platform": "web",
            "mime": "text/html",
            "candidates": [],
            "videoProbe": None,
            "canHostLocally": False,
            "protectedMedia": True,
            "embedUrl": url,
            "reason": PROTECTED_MEDIA_REASON,
        }

    formats = [f for f in (info.get("formats") or []) if isinstance(f, dict) and not f.get("has_drm")]
    by_height: dict[int, dict[str, Any]] = {}
    for fmt in formats:
        vcodec = str(fmt.get("vcodec") or "none")
        # Generic HTML5 entries may carry video_ext but no codec metadata.
        if not fmt.get("vcodec") and fmt.get("video_ext") in ("mp4", "webm", "mov"):
            vcodec = "unknown"
        if vcodec == "none":
            continue
        height = int(fmt.get("height") or 0)
        width = int(fmt.get("width") or 0)
        ext = str(fmt.get("ext") or "mp4").lower()
        has_audio = fmt.get("acodec") != "none"
        tbr = float(fmt.get("tbr") or 0)
        score = (1 if has_audio else 0, 1 if ext == "mp4" else 0, tbr)
        prev = by_height.get(height)
        if prev is None or score > prev["_score"]:
            by_height[height] = {
                "format_id": str(fmt.get("format_id") or ""),
                "height": height,
                "width": width,
                "fps": fmt.get("fps"),
                "ext": ext,
                "vcodec": vcodec,
                "has_audio": has_audio,
                "filesize": fmt.get("filesize") or fmt.get("filesize_approx"),
                "url": str(fmt.get("url") or url),
                "_score": score,
            }

    if not by_height and info.get("url") and str(info.get("vcodec") or "none") != "none":
        by_height[int(info.get("height") or 0)] = {
            "format_id": str(info.get("format_id") or "best"),
            "height": int(info.get("height") or 0),
            "width": int(info.get("width") or 0),
            "fps": info.get("fps"),
            "ext": str(info.get("ext") or "mp4").lower(),
            "vcodec": str(info.get("vcodec") or "mp4"),
            "has_audio": True,
            "filesize": info.get("filesize") or info.get("filesize_approx"),
            "url": str(info.get("url") or url),
            "_score": (1, 1, 0.0),
        }

    detected_plat = detect_public_platform(str(info.get("webpage_url") or url))
    plat_key = detected_plat or "ytdlp"
    plat_label = PUBLIC_PLATFORM_LABELS.get(detected_plat or "", "yt-dlp")

    # Audio-only public platforms (e.g., SoundCloud, Bandcamp) or audio-only entries
    if not by_height:
        audio_fmts: list[dict[str, Any]] = []
        for fmt in formats:
            acodec = str(fmt.get("acodec") or "none")
            vcodec = str(fmt.get("vcodec") or "none")
            if vcodec != "none" or acodec == "none":
                continue
            ext = str(fmt.get("ext") or "m4a").lower()
            dot_ext = f".{ext.lstrip('.')}"
            abr = int(round(float(fmt.get("abr") or fmt.get("tbr") or 0)))
            pref = 3 if ext in ("m4a", "mp4") else 2 if ext == "mp3" else 1 if ext in ("ogg", "opus", "webm") else 0
            rule = ASSET_RULES.get(dot_ext)
            audio_fmts.append({
                "format_id": str(fmt.get("format_id") or "bestaudio"),
                "ext": dot_ext,
                "mime": rule[1] if rule else "audio/mp4",
                "abr": abr,
                "score": (pref, abr),
            })
        if not audio_fmts and info.get("url"):
            ext = str(info.get("ext") or "mp3").lower()
            dot_ext = f".{ext.lstrip('.')}"
            if dot_ext in DIRECT_AUDIO_EXTS or detected_plat in ("soundcloud", "bandcamp"):
                rule = ASSET_RULES.get(dot_ext)
                audio_fmts.append({
                    "format_id": str(info.get("format_id") or "bestaudio"),
                    "ext": dot_ext if dot_ext in DIRECT_AUDIO_EXTS else ".mp3",
                    "mime": rule[1] if rule else "audio/mpeg",
                    "abr": int(round(float(info.get("abr") or info.get("tbr") or 0))),
                    "score": (2, 0),
                })
        if not audio_fmts:
            return None
        audio_fmts.sort(key=lambda x: x["score"], reverse=True)
        audio_cands: list[dict[str, Any]] = []
        seen_fmt_ids: set[str] = set()
        for idx, af in enumerate(audio_fmts, 1):
            fid = af["format_id"]
            if fid in seen_fmt_ids:
                continue
            seen_fmt_ids.add(fid)
            ext_tag = af["ext"].lstrip(".").upper()
            label = f"{ext_tag} 音频 ({af['abr']} kbps)" if af["abr"] > 0 else f"{ext_tag} 音频"
            audio_cands.append({
                "kind": "audio",
                "url": url,
                "mime": af["mime"],
                "ext": af["ext"],
                "label": label,
                "streamType": "ytdlp",
                "formatId": fid,
                "qn": af["abr"] or idx,
                "referer": str(info.get("webpage_url") or url),
                "sourceHint": plat_label,
            })
            if len(audio_cands) >= 4:
                break
        title = str(info.get("title") or url).strip()
        return {
            "url": url,
            "finalUrl": str(info.get("webpage_url") or url),
            "kind": "audio",
            "title": title,
            "platform": plat_key,
            "mime": audio_cands[0]["mime"],
            "candidates": audio_cands,
            "videoProbe": None,
            "canHostLocally": True,
            "reason": f"通过 {plat_label} 识别到 {len(audio_cands)} 条公开音频流",
        }

    has_audio_track = any(f.get("vcodec") == "none" and f.get("acodec") not in (None, "none") for f in formats)
    can_merge = has_ffmpeg() and has_audio_track
    sorted_fmts = sorted(by_height.values(), key=lambda x: x["height"], reverse=True)
    if has_audio_track and not can_merge:
        sorted_fmts = [f for f in sorted_fmts if f["has_audio"]]
        if not sorted_fmts:
            return None
    qualities: list[dict[str, Any]] = []
    candidates: list[dict[str, Any]] = []
    for idx, fmt in enumerate(sorted_fmts, 1):
        h = fmt["height"]
        label = f"{h}P ({fmt['ext'].upper()})" if h > 0 else f"默认画质 ({fmt['ext'].upper()})"
        short = f"{h}P" if h > 0 else fmt["ext"].upper()[:8]
        est_bytes = int(fmt["filesize"]) if fmt.get("filesize") else None
        qn = h if h > 0 else idx
        fmt_sel = f"{fmt['format_id']}+bestaudio" if (fmt["format_id"] and not fmt["has_audio"] and can_merge) else (fmt["format_id"] or "best")
        qualities.append({
            "qn": qn,
            "label": label,
            "shortLabel": short,
            "width": fmt["width"],
            "height": h,
            "fps": int(fmt["fps"]) if fmt.get("fps") else None,
            "codec": str(fmt["vcodec"]).split(".", 1)[0][:10].upper(),
            "estimatedBytes": est_bytes,
            "estimatedSizeText": format_size(est_bytes) if est_bytes else "",
            "access": "available",
            "accessLabel": _ACCESS_LABELS["available"],
            "hasAudio": bool(fmt["has_audio"] or can_merge),
            "recommended": idx == 1,
            "src": url,
            "formatId": fmt_sel,
            "streamType": "ytdlp",
        })
        candidates.append({
            "kind": "video",
            "url": url,
            "mime": "video/mp4",
            "ext": ".mp4",
            "label": label,
            "streamType": "ytdlp",
            "formatId": fmt_sel,
            "qn": qn,
            "referer": str(info.get("webpage_url") or url),
        })

    duration = int(info.get("duration") or 0)
    dur_text = f"{duration // 60}:{duration % 60:02d}" if duration > 0 else ""
    title = str(info.get("title") or url).strip()
    poster = str(info.get("thumbnail") or "").strip()
    rec_qn = qualities[0]["qn"]
    probe = {
        "supported": True,
        "platform": plat_key,
        "url": url,
        "title": title,
        "description": str(info.get("description") or "")[:300],
        "author": str(info.get("uploader") or info.get("channel") or ""),
        "duration": duration,
        "durationText": dur_text,
        "poster": poster,
        "loggedIn": False,
        "isVip": False,
        "username": "",
        "ffmpegAvailable": has_ffmpeg(),
        "maxAvailableQn": rec_qn,
        "maxLoginUnlockableQn": rec_qn,
        "recommendedQn": rec_qn,
        "qualities": qualities,
    }
    return {
        "url": url,
        "finalUrl": str(info.get("webpage_url") or url),
        "kind": "video",
        "title": title,
        "platform": plat_key,
        "mime": "video/mp4",
        "candidates": candidates,
        "videoProbe": probe,
        "canHostLocally": True,
        "reason": f"通过 {plat_label} 识别到 {len(qualities)} 个可用清晰度",
    }


def _safe_dir_file_sizes(output_dir: Path) -> list[int]:
    """Snapshot regular file sizes inside ``output_dir`` safely across concurrent renames/deletes."""
    sizes: list[int] = []
    try:
        entries = list(output_dir.iterdir())
    except OSError:
        return sizes
    for entry in entries:
        try:
            st = entry.stat()
            if stat.S_ISREG(st.st_mode):
                sizes.append(st.st_size)
        except OSError:
            continue
    return sizes


def _run_media_command(
    cmd: list[str],
    *,
    timeout: int,
    cancel_event: threading.Event | None,
    output_dir: Path | None = None,
    max_bytes: int | None = None,
    size_mode: str = "sum",
    disk_check_interval: float = 2.0,
) -> subprocess.CompletedProcess:
    if cancel_event is None and max_bytes is None:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    if cancel_event is not None and cancel_event.is_set():
        raise ImportInterrupted("导入已取消")
    # A large import may take longer than the idle timeout while still making progress.
    deadline = time.monotonic() + timeout
    last_disk_check = time.monotonic()
    last_size = 0
    with subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True,
                          start_new_session=os.name == "posix") as proc:
        try:
            while cancel_event is None or not cancel_event.is_set():
                if output_dir is not None:
                    sizes = _safe_dir_file_sizes(output_dir)
                    if max_bytes is not None:
                        # yt-dlp muxing briefly keeps source tracks + final output in the same directory;
                        # use max(file_sizes) in "max" mode so a legal 1.3 GiB mux does not trip a 2 GiB cap.
                        cur_size = max(sizes, default=0) if size_mode == "max" else sum(sizes)
                        if cur_size > max_bytes:
                            limit_label = format_size(max_bytes) or f"{max_bytes} B"
                            raise AssetUploadError(f"媒体文件超过单文件体积上限（{limit_label}），已中止下载", status=413)
                    now_mono = time.monotonic()
                    if now_mono - last_disk_check >= disk_check_interval:
                        last_disk_check = now_mono
                        try:
                            check_disk_space_for_download(output_dir)
                        except ValueError as exc:
                            raise AssetUploadError(str(exc), status=507) from exc
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    size = sum(_safe_dir_file_sizes(output_dir)) if output_dir else 0
                    if size <= last_size:
                        raise subprocess.TimeoutExpired(cmd, timeout)
                    last_size = size
                    deadline = time.monotonic() + timeout
                    remaining = timeout
                try:
                    _, stderr = proc.communicate(timeout=min(remaining, 0.25))
                    return subprocess.CompletedProcess(cmd, proc.returncode, stderr=stderr)
                except subprocess.TimeoutExpired:
                    continue
            raise ImportInterrupted("导入已取消")
        finally:
            if proc.poll() is None:
                if os.name == "posix":
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    proc.kill()


def _download_with_yt_dlp(
    url: str,
    dest: Path,
    *,
    format_id: str = "",
    audio_only: bool = False,
    proxy: str = "",
    timeout: int = 300,
    cancel_event: threading.Event | None = None,
    max_bytes: int | None = None,
) -> None:
    base_cmd = _yt_dlp_command()
    if not base_cmd:
        raise AssetUploadError("本地未安装 yt-dlp，无法使用通用引擎下载", status=422)
    size_limit = get_max_media_download_bytes() if max_bytes is None else max(1, int(max_bytes))
    check_disk_space_for_download(dest.parent)
    with tempfile.TemporaryDirectory(prefix="ll-ytdlp-") as dl_tmp:
        dl_tmp_path = Path(dl_tmp)
        check_disk_space_for_download(dl_tmp_path)
        out_tmpl = str(dl_tmp_path / "media.%(ext)s")
        cmd = [*base_cmd, "--ignore-config", "--no-playlist", "--no-warnings", "--no-part", "-o", out_tmpl]
        if format_id:
            cmd.extend(["-f", format_id])
        elif audio_only:
            cmd.extend(["-f", "bestaudio/best"])
        ffmpeg_bin = ffmpeg_executable()
        if ffmpeg_bin:
            cmd.extend(["--ffmpeg-location", str(Path(ffmpeg_bin).parent)])
        if not audio_only and ffmpeg_bin:
            cmd.extend(["--merge-output-format", "mp4", "--remux-video", "mp4"])
        if proxy:
            cmd.extend(["--proxy", proxy])
        cmd.append(url)
        proc = _run_media_command(
            cmd,
            timeout=timeout,
            cancel_event=cancel_event,
            output_dir=dl_tmp_path,
            max_bytes=size_limit,
            size_mode="max",
        )
        if proc.returncode != 0:
            raise AssetUploadError(f"yt-dlp 下载失败：{(proc.stderr or '').strip()[:240]}", status=502)
        files = sorted(
            (p for p in Path(dl_tmp).glob("media.*") if p.stem == "media" and p.is_file() and p.stat().st_size > 0),
            key=lambda p: p.stat().st_size,
            reverse=True,
        )
        if not files:
            raise AssetUploadError("yt-dlp 未产出有效的媒体文件", status=502)
        if len(files) != 1 or files[0].suffix.lower() != dest.suffix.lower():
            raise AssetUploadError("yt-dlp 输出格式与所选媒体不一致，请检查 ffmpeg", status=502)
        if files[0].stat().st_size > size_limit:
            limit_label = format_size(size_limit) or f"{size_limit} B"
            raise AssetUploadError(f"媒体文件超过单文件体积上限（{limit_label}）", status=413)
        shutil.copy2(files[0], dest)


def _pick_best_subtitle_file(sub_dir: Path) -> tuple[Path, str, str] | None:
    """Pick the highest-priority public subtitle file (.vtt / .srt) preferring zh > en."""
    candidates = [
        p for p in sub_dir.iterdir()
        if p.is_file() and p.suffix.lower() in (".vtt", ".srt") and p.stat().st_size > 0
    ]
    if not candidates:
        return None

    def _lang_rank(path: Path) -> tuple[int, int, str]:
        name_low = path.name.lower()
        # Extract language token from patterns like sub.zh-Hans.vtt or sub.en.srt
        parts = path.stem.split(".")
        lang_tok = parts[-1].lower() if len(parts) > 1 else ""
        if lang_tok in ("zh-hans", "zh_hans"):
            rank = 0
        elif lang_tok in ("zh-cn", "zh_cn"):
            rank = 1
        elif lang_tok == "zh" or lang_tok.startswith("zh-"):
            rank = 2
        elif lang_tok == "en" or lang_tok.startswith("en-"):
            rank = 3
        elif "zh" in name_low:
            rank = 2
        elif ".en." in name_low:
            rank = 3
        else:
            rank = 4
        ext_rank = 0 if path.suffix.lower() == ".vtt" else 1
        return (rank, ext_rank, path.name)

    best = sorted(candidates, key=_lang_rank)[0]
    parts = best.stem.split(".")
    raw_lang = parts[-1] if len(parts) > 1 else "zh"
    low_lang = raw_lang.lower()
    if low_lang.startswith("zh"):
        srclang = raw_lang
        label = "中文字幕"
    elif low_lang.startswith("en"):
        srclang = raw_lang
        label = "英文字幕"
    else:
        srclang = raw_lang[:12] or "und"
        label = f"字幕 ({srclang})"
    return best, srclang, label


def _fetch_yt_dlp_subtitles(
    url: str,
    *,
    proxy: str = "",
    timeout: int = 30,
) -> tuple[bytes, str, str, str] | None:
    """Best-effort download of public manual/readable subtitles via yt-dlp (.vtt/.srt).
    Returns (raw_bytes, filename, srclang, label) or None. Never raises on failure.
    """
    base_cmd = _yt_dlp_command()
    if not base_cmd:
        return None
    try:
        with tempfile.TemporaryDirectory(prefix="ll-ytdlp-sub-") as sub_tmp:
            sub_dir = Path(sub_tmp)
            out_tmpl = str(sub_dir / "sub.%(ext)s")
            cmd = [
                *base_cmd,
                "--ignore-config",
                "--skip-download",
                "--no-playlist",
                "--no-warnings",
                "--write-subs",
                "--sub-langs",
                "zh-Hans,zh-CN,zh,zh-Hant,zh-TW,zh-HK,en.*",
                "--sub-format",
                "vtt/srt/best",
                "-o",
                out_tmpl,
            ]
            if proxy:
                cmd.extend(["--proxy", proxy])
            cmd.append(url)
            subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
            picked = _pick_best_subtitle_file(sub_dir)
            if not picked:
                return None
            sub_path, srclang, label = picked
            return sub_path.read_bytes(), sub_path.name, srclang, label
    except Exception:
        return None


def is_dash_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        return False
    return Path(parsed.path).suffix.lower() in DASH_EXTS


def _normalize_candidate_url(url: str) -> str:
    parsed = urllib.parse.urlsplit((url or "").strip())
    return urllib.parse.urlunsplit((
        parsed.scheme.lower(),
        parsed.netloc.lower(),
        parsed.path,
        parsed.query,
        "",
    ))


def rank_media_candidates(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deduplicate and sort media candidates by credibility (non-ad > source tier > format)."""
    source_tier_scores = {
        "direct_url": 95,
        "html5_tag": 90,
        "og_meta": 84,
        "audio_link": 80,
        "iframe": 76,
        "sniffed": 72,
        "regex": 64,
    }
    source_hint_labels = {
        "direct_url": "直链",
        "html5_tag": "页面媒体",
        "og_meta": "页面元数据",
        "audio_link": "音频链接",
        "iframe": "内嵌播放器",
        "sniffed": "动态嗅探",
        "regex": "脚本解析",
    }
    deduped: dict[str, dict[str, Any]] = {}
    order_idx = 0
    for raw in candidates:
        u = str(raw.get("url") or "").strip()
        if not u:
            continue
        norm = _normalize_candidate_url(u)
        item = dict(raw)
        is_ad = bool(_AD_OR_TRACKER_URL_RE.search(u))
        origin = str(item.get("_origin") or "html5_tag")
        score = source_tier_scores.get(origin, 70)
        st = str(item.get("streamType") or "direct")
        if st in ("direct", "hls", "dash"):
            score += 4
        if is_ad:
            score -= 55
        if not item.get("sourceHint"):
            item["sourceHint"] = "疑似片段" if is_ad else source_hint_labels.get(origin, "页面媒体")
        item["confidence"] = max(5, min(100, score))
        item["_rank"] = (0 if is_ad else 1, item["confidence"], -order_idx)
        order_idx += 1
        prev = deduped.get(norm)
        if prev is None or item["_rank"] > prev["_rank"]:
            deduped[norm] = item

    ranked = sorted(deduped.values(), key=lambda x: x["_rank"], reverse=True)
    for item in ranked:
        item.pop("_rank", None)
        item.pop("_origin", None)
    return ranked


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
        or is_dash_url(url)
    )


def _guess_kind_from_mime(mime: str) -> tuple[str | None, str]:
    m = (mime or "").split(";", 1)[0].strip().lower()
    if m.startswith("image/"):
        return "image", "direct"
    if m.startswith("audio/"):
        return "audio", "direct"
    if m in ("application/vnd.apple.mpegurl", "application/x-mpegurl"):
        return "video", "hls"
    if m == "application/dash+xml":
        return "video", "dash"
    if m.startswith("video/"):
        return "video", "direct"
    return None, "direct"


def _url_filename(url: str, fallback: str = "媒体文件") -> str:
    parsed = urllib.parse.urlsplit(url)
    name = urllib.parse.unquote(Path(parsed.path).name or "").strip()
    return name or fallback


def _head_or_peek_mime(url: str, *, proxy: str = "", timeout: float = 10.0) -> tuple[str, str]:
    """Return (content_type, final_url) via HEAD, falling back to Range GET."""
    validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    opener = _build_opener(clean_proxy)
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
        except UnsafeUrlError:
            raise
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


def _build_sniff_launch_candidates(*, proxy: str = "") -> list[dict[str, Any]]:
    """Build ordered Playwright launch kwargs reusing bundled Chromium or system Chrome/Edge."""
    base: dict[str, Any] = {
        "headless": True,
        "args": ["--mute-audio", "--autoplay-policy=no-user-gesture-required"],
    }
    if proxy:
        base["proxy"] = {"server": proxy}

    candidates: list[dict[str, Any]] = []
    bundled = resolve_bundled_chromium()
    if bundled is not None and bundled.is_file():
        candidates.append({**base, "executable_path": str(bundled)})

    system_browser = BrowserSession._find_system_browser()
    if system_browser is not None:
        exe_path, channel = system_browser
        if exe_path.is_file():
            candidates.append({**base, "executable_path": str(exe_path)})
        if channel:
            candidates.append({**base, "channel": channel})

    candidates.append(dict(base))
    return candidates


def _launch_sniff_browser(playwright_obj: Any, *, proxy: str = ""):
    last_exc: Exception | None = None
    for launch_kwargs in _build_sniff_launch_candidates(proxy=proxy):
        try:
            return playwright_obj.chromium.launch(**launch_kwargs)
        except Exception as exc:
            last_exc = exc
            continue
    if last_exc is not None:
        raise last_exc
    return playwright_obj.chromium.launch(headless=True)


def _sniff_media_with_playwright(
    url: str,
    *,
    proxy: str = "",
    timeout_ms: int = 15000,
) -> tuple[str, str, list[dict[str, Any]]]:
    """Tier-3 dynamic browser network sniffing using Playwright when available.
    Strictly muted (--mute-audio); traverses subframes; captures Referer/UA; never bypasses CAPTCHA/DRM.
    Enforces SSRF validation across all navigations, redirects, and subresources via context.route.
    """
    validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    try:
        from playwright.sync_api import sync_playwright  # type: ignore
    except Exception:
        return "", url, []

    sniffed: list[dict[str, Any]] = []
    seen: set[str] = set()
    title = ""
    final_url = url
    blocked_main: dict[str, UnsafeUrlError | None] = {"err": None}

    def _record(
        cand_url: str,
        mime: str = "",
        label: str = "",
        referer: str = "",
        req_headers: dict[str, str] | None = None,
    ) -> None:
        clean = (cand_url or "").strip()
        if not clean or clean.startswith(("blob:", "data:")) or clean in seen:
            return
        kind, stream_type = _guess_kind_from_mime(mime)
        if not kind:
            if is_hls_url(clean):
                kind, stream_type = "video", "hls"
            elif is_dash_url(clean):
                kind, stream_type = "video", "dash"
            elif is_direct_video_url(clean):
                kind, stream_type = "video", "direct"
            elif is_direct_audio_url(clean):
                kind, stream_type = "audio", "direct"
        if not kind or kind == "image":
            return
        seen.add(clean)
        ext = Path(urllib.parse.urlsplit(clean).path).suffix.lower() or (
            ".m3u8" if stream_type == "hls" else ".mpd" if stream_type == "dash" else ".mp4" if kind == "video" else ".mp3"
        )
        headers_clean: dict[str, str] = {}
        if req_headers:
            for k, v in req_headers.items():
                kl = k.lower()
                if kl in ("user-agent", "origin", "accept") and v:
                    headers_clean[k] = v
        item: dict[str, Any] = {
            "kind": kind,
            "url": clean,
            "mime": mime or "",
            "ext": ext,
            "label": label or f"嗅探{'HLS 流' if stream_type == 'hls' else ('视频' if kind == 'video' else '音频')} ({ext.lstrip('.').upper()})",
            "streamType": stream_type,
            "referer": referer or url,
        }
        if headers_clean:
            item["headers"] = headers_clean
        sniffed.append(item)

    def _collect_frame_dom(frame) -> None:
        try:
            f_url = frame.url or ""
            if not f_url or f_url.startswith("about:") or _IGNORED_IFRAME_RE.search(f_url):
                return
            dom_media = frame.evaluate(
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
                _record(u, "audio/mpeg" if tag == "audio" else "video/mp4", referer=f_url)
        except Exception:
            pass

    def _try_muted_play(frame) -> None:
        try:
            f_url = frame.url or ""
            if not f_url or f_url.startswith("about:") or _IGNORED_IFRAME_RE.search(f_url):
                return
            frame.evaluate(
                """() => {
                    for (const v of document.querySelectorAll('video, audio')) {
                        try { v.muted = true; v.volume = 0; v.play && v.play().catch(() => {}); } catch (_) {}
                    }
                    const selectors = [
                        '.vjs-big-play-button',
                        '.dplayer-play-icon',
                        '.art-icon-play',
                        '.plyr__control--overlaid',
                        '.jw-display-icon-container',
                        'button[aria-label*="play" i]',
                    ];
                    for (const sel of selectors) {
                        const btn = document.querySelector(sel);
                        if (btn && typeof btn.click === 'function') {
                            try { btn.click(); break; } catch (_) {}
                        }
                    }
                }"""
            )
        except Exception:
            pass

    try:
        with sync_playwright() as p:
            browser = _launch_sniff_browser(p, proxy=clean_proxy)
            try:
                context = browser.new_context(user_agent=USER_AGENT)
                page = context.new_page()

                def _ssrf_route(route) -> None:
                    req_url = route.request.url
                    if req_url.startswith(("data:", "blob:", "about:", "chrome:", "chrome-error:")):
                        route.continue_()
                        return
                    try:
                        validate_url(req_url)
                    except UnsafeUrlError as exc:
                        if route.request.is_navigation_request() and route.request.frame == page.main_frame:
                            blocked_main["err"] = exc
                        route.abort("blockedbyclient")
                        return
                    route.continue_()

                context.route("**/*", _ssrf_route)

                def on_response(resp) -> None:
                    try:
                        r_url = resp.url
                        ct = (resp.headers or {}).get("content-type", "")
                        req_h = resp.request.headers or {}
                        ref = req_h.get("referer") or req_h.get("Referer") or url
                        _record(r_url, ct, referer=ref, req_headers=req_h)
                    except Exception:
                        pass

                page.on("response", on_response)
                page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
                if blocked_main["err"] is not None:
                    raise blocked_main["err"]
                try:
                    page.wait_for_timeout(2000)
                except Exception:
                    pass
                title = page.title() or ""
                final_url = page.url or url
                if final_url.startswith(("http://", "https://")):
                    validate_url(final_url)
                for frame in page.frames:
                    _collect_frame_dom(frame)
                if not sniffed:
                    for frame in page.frames:
                        _try_muted_play(frame)
                    try:
                        page.wait_for_timeout(2000)
                    except Exception:
                        pass
                    for frame in page.frames:
                        _collect_frame_dom(frame)
            finally:
                browser.close()
    except UnsafeUrlError:
        raise
    except Exception:
        if blocked_main["err"] is not None:
            raise blocked_main["err"]
        return title, final_url, sniffed

    return title, final_url, sniffed


def inspect_media_url(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 15.0,
    allow_browser_sniff: bool = True,
    allow_ytdlp: bool = True,
) -> dict[str, Any]:
    """Unified multi-tier URL media inspection:
    0. Enhanced site adapter (Bilibili)
    1. Direct media URL / HEAD Content-Type (image / audio / video / HLS .m3u8)
    2. Static HTML extraction + limited-depth (<=2) iframe recursion with SSRF guard
    3. Dynamic Playwright network sniffing (triggered by sparse text OR page media signals)
    4. Optional yt-dlp read-only metadata fallback (when installed on PC, respecting DRM)
    All discovered streams undergo lightweight reachability preflight before canHostLocally=True.
    """
    cleaned = (url or "").strip()
    parsed = urllib.parse.urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("请输入有效的 http:// 或 https:// 网址")
    validate_url(cleaned)
    proxy = validate_proxy_url(proxy) if proxy else ""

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

    if ext in DIRECT_VIDEO_EXTS or ext in HLS_EXTS or ext in DASH_EXTS:
        stream_type = "hls" if ext in HLS_EXTS else ("dash" if ext in DASH_EXTS else "direct")
        name = _url_filename(cleaned, "在线视频")
        mime = (
            "application/vnd.apple.mpegurl" if stream_type == "hls"
            else ("application/dash+xml" if stream_type == "dash" else (mimetypes.guess_type(name)[0] or "video/mp4"))
        )
        cand = {
            "kind": "video",
            "url": cleaned,
            "mime": mime,
            "ext": ext,
            "label": f"{'HLS 流媒体' if stream_type == 'hls' else 'DASH 流媒体' if stream_type == 'dash' else '直链视频'} ({ext.lstrip('.').upper()})",
            "streamType": stream_type,
            "sourceHint": "直链",
            "confidence": 98,
        }
        if stream_type in ("hls", "dash"):
            reachable, reason = _preflight_media_candidate(cand, proxy=proxy, timeout=min(timeout, 8.0), strict_ssrf=True)
            if not reachable:
                return {
                    "url": cleaned, "finalUrl": cand["url"], "title": name, "kind": "article",
                    "platform": "web", "mime": cand["mime"], "candidates": [], "videoProbe": None,
                    "canHostLocally": False, "protectedMedia": True, "embedUrl": cleaned, "reason": reason,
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
            "reason": f"已识别为{'HLS 视频流（.m3u8）' if stream_type == 'hls' else 'DASH 视频流（.mpd）' if stream_type == 'dash' else '视频直链'}",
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
        if stream_type in ("hls", "dash"):
            reachable, reason = _preflight_media_candidate(cand, proxy=proxy, timeout=min(timeout, 8.0), strict_ssrf=True)
            if not reachable:
                return {
                    "url": cleaned, "finalUrl": cand["url"], "title": name, "kind": "article",
                    "platform": "web", "mime": cand["mime"], "candidates": [], "videoProbe": None,
                    "canHostLocally": False, "protectedMedia": True, "embedUrl": cleaned, "reason": reason,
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
            "canHostLocally": stream_type == "direct" or has_ffmpeg(),
            "reason": f"通过 Content-Type ({ct}) 识别为{'图片' if detected_kind == 'image' else '音频' if detected_kind == 'audio' else '视频'}",
        }

    # Tier 2: Static HTML extraction + limited-depth iframe recursion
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
    except UnsafeUrlError:
        raise
    except Exception:
        raw_bytes = b""

    html_text = raw_bytes.decode("utf-8", "replace") if raw_bytes else ""
    title = cleaned
    poster = ""
    video_cands: list[dict[str, Any]] = []
    audio_cands: list[dict[str, Any]] = []
    seen_cands: set[str] = set()
    plain_len = 0
    has_media_signals = False
    player_iframes: list[dict[str, str]] = []
    allow_loopback_iframes = _is_loopback_host(urllib.parse.urlsplit(final_url).hostname or "")
    visited_pages: set[str] = {final_url}
    iframe_fetches = 0

    def _add_cand(
        kind: str,
        raw_u: str,
        base_u: str,
        mime: str = "",
        label: str = "",
        origin: str = "html5_tag",
    ) -> None:
        if not raw_u or raw_u.startswith(("blob:", "data:", "javascript:")):
            return
        abs_u = urllib.parse.urljoin(base_u, raw_u.strip())
        norm_u = _normalize_candidate_url(abs_u)
        if norm_u in seen_cands:
            return
        seen_cands.add(norm_u)
        st = "hls" if is_hls_url(abs_u) else ("dash" if is_dash_url(abs_u) else "direct")
        c_ext = Path(urllib.parse.urlsplit(abs_u).path).suffix.lower() or (
            ".m3u8" if st == "hls" else ".mpd" if st == "dash" else ".mp4" if kind == "video" else ".mp3"
        )
        item = {
            "kind": kind,
            "url": abs_u,
            "mime": mime or "",
            "ext": c_ext,
            "label": label or f"页面{'视频' if kind == 'video' else '音频'} ({c_ext.lstrip('.').upper()})",
            "streamType": st,
            "referer": base_u,
            "_origin": origin,
        }
        if kind == "video":
            video_cands.append(item)
        elif kind == "audio":
            audio_cands.append(item)

    def _extract_html_media(doc_html: str, doc_url: str, depth: int) -> None:
        nonlocal title, poster, plain_len, has_media_signals, iframe_fetches
        if not doc_html:
            return
        tag_origin = "iframe" if depth > 0 else "html5_tag"
        soup = BeautifulSoup(doc_html, "html.parser")
        if depth == 0:
            og_title = soup.select_one('meta[property="og:title"]')
            h1 = soup.select_one("h1")
            title = (
                (h1.get_text(" ", strip=True) if h1 else "")
                or (str(og_title.get("content") or "").strip() if og_title else "")
                or (soup.title.get_text(" ", strip=True) if soup.title else "")
                or cleaned
            )
            body_el = soup.body
            plain_len = len(body_el.get_text(" ", strip=True)) if body_el else 0

        for v in soup.select("video"):
            if not poster and v.get("poster"):
                poster = urllib.parse.urljoin(doc_url, str(v["poster"]))
            if v.get("src"):
                _add_cand("video", str(v["src"]), doc_url, origin=tag_origin)
            for s in v.select("source[src]"):
                _add_cand("video", str(s["src"]), doc_url, str(s.get("type") or ""), origin=tag_origin)
        for a in soup.select("audio"):
            a_title = str(a.get("title") or a.get("aria-label") or "").strip()
            if a.get("src"):
                _add_cand("audio", str(a["src"]), doc_url, label=a_title, origin=tag_origin)
            for s in a.select("source[src]"):
                _add_cand("audio", str(s["src"]), doc_url, str(s.get("type") or ""), label=a_title, origin=tag_origin)
        # Recognize podcast / public audio links (<a href="...mp3|m4a|ogg|wav"> and <link type="audio/...">)
        for link_el in soup.select("a[href]"):
            href = str(link_el.get("href") or "").strip()
            if href and is_direct_audio_url(urllib.parse.urljoin(doc_url, href)):
                link_label = link_el.get_text(" ", strip=True)[:48]
                _add_cand("audio", href, doc_url, label=link_label, origin="audio_link")
        for link_el in soup.select('link[href][type^="audio/"]'):
            href = str(link_el.get("href") or "").strip()
            if href:
                _add_cand("audio", href, doc_url, str(link_el.get("type") or ""), str(link_el.get("title") or "").strip(), origin="audio_link")
        for meta_sel, m_kind in (
            ('meta[property="og:video"]', "video"),
            ('meta[property="og:video:secure_url"]', "video"),
            ('meta[property="og:video:url"]', "video"),
            ('meta[property="og:audio"]', "audio"),
            ('meta[property="og:audio:secure_url"]', "audio"),
        ):
            for tag in soup.select(meta_sel):
                content = str(tag.get("content") or "").strip()
                if content and (is_direct_video_url(content) or is_hls_url(content) or is_dash_url(content) or is_direct_audio_url(content)):
                    _add_cand(m_kind, content, doc_url, origin="og_meta")
        for m in _M3U8_URL_RE.findall(doc_html):
            _add_cand("video", m, doc_url, "application/vnd.apple.mpegurl", "页面 HLS 流 (M3U8)", origin="regex")
        for m in _MPD_URL_RE.findall(doc_html):
            _add_cand("video", m, doc_url, "application/dash+xml", "页面 DASH 流 (MPD)", origin="regex")
        if depth > 0:
            for m in _DIRECT_MEDIA_URL_RE.findall(doc_html):
                if is_direct_video_url(m):
                    _add_cand("video", m, doc_url, origin="iframe")
                elif is_direct_audio_url(m):
                    _add_cand("audio", m, doc_url, origin="iframe")

        sig, iframes = _detect_page_media_signals(soup, doc_html, doc_url)
        if sig:
            has_media_signals = True
        if depth == 0:
            player_iframes.extend(i for i in iframes if i.get("isPlayer"))

        if depth < _MAX_IFRAME_DEPTH:
            ordered = sorted(iframes, key=lambda x: 0 if x.get("isPlayer") else 1)
            for info in ordered:
                if iframe_fetches >= _MAX_IFRAME_FETCHES:
                    break
                iframe_url = info["url"]
                if iframe_url in visited_pages:
                    continue
                if not _is_safe_iframe_url(iframe_url, allow_loopback=allow_loopback_iframes):
                    continue
                visited_pages.add(iframe_url)
                iframe_fetches += 1
                try:
                    sub_bytes, _ = _http_get_bytes(
                        iframe_url,
                        cookies=cookies,
                        referer=doc_url,
                        proxy=proxy,
                        timeout=min(timeout, 8.0),
                        max_bytes=2 * 1024 * 1024,
                        allowed_content_types=("text/html", "application/xhtml+xml", "text/plain"),
                    )
                except Exception:
                    continue
                if sub_bytes:
                    _extract_html_media(sub_bytes.decode("utf-8", "replace"), iframe_url, depth + 1)

    if html_text:
        _extract_html_media(html_text, final_url, 0)

    protected_reason = ""
    any_protected = False

    def _filter_reachable(cands: list[dict[str, Any]]) -> list[dict[str, Any]]:
        nonlocal protected_reason, any_protected
        reachable: list[dict[str, Any]] = []
        for c in cands:
            ok, reason = _preflight_media_candidate(c, cookies=cookies, proxy=proxy, timeout=min(timeout, 8.0))
            if ok:
                reachable.append(c)
            else:
                any_protected = True
                if not protected_reason and reason:
                    protected_reason = reason
        return reachable

    reachable_videos = rank_media_candidates(_filter_reachable(video_cands)) if video_cands else []
    reachable_audios = rank_media_candidates(_filter_reachable(audio_cands)) if audio_cands else []
    if reachable_videos or reachable_audios:
        all_reachable = rank_media_candidates([*reachable_videos, *reachable_audios])
        primary = all_reachable[0]
        primary_kind = primary["kind"]
        plat = primary["streamType"] if primary["streamType"] in ("hls", "dash") else "html5"
        video_only = [c for c in all_reachable if c["kind"] == "video"]
        return {
            "url": cleaned,
            "finalUrl": final_url,
            "kind": primary_kind,
            "title": title,
            "platform": plat,
            "mime": primary.get("mime") or ("video/mp4" if primary_kind == "video" else "audio/mpeg"),
            "candidates": all_reachable,
            "videoProbe": _build_simple_video_probe(final_url, title, video_only, poster=poster, platform=plat) if primary_kind == "video" else None,
            "canHostLocally": True if (plat not in ("hls", "dash") or has_ffmpeg()) else False,
            "reason": (
                f"已在页面中探测到 {len(all_reachable)} 条可用媒体流"
                if len(all_reachable) > 1
                else f"已在页面中探测到 1 个可用{'视频' if primary_kind == 'video' else '音频'}源"
            ),
        }

    # Tier 3: Playwright dynamic network sniffing (sparse text OR page media signals)
    if allow_browser_sniff and (plain_len < 300 or has_media_signals):
        sn_title, sn_final, sniffed = _sniff_media_with_playwright(final_url, proxy=proxy)
        if sn_title and title == cleaned:
            title = sn_title
        if sniffed:
            for item in sniffed:
                item.setdefault("_origin", "sniffed")
            reachable_sniffed = rank_media_candidates(_filter_reachable(sniffed))
            if reachable_sniffed:
                first_kind = reachable_sniffed[0]["kind"]
                plat = reachable_sniffed[0]["streamType"] if reachable_sniffed[0]["streamType"] in ("hls", "dash") else "html5"
                return {
                    "url": cleaned,
                    "finalUrl": sn_final or final_url,
                    "kind": first_kind,
                    "title": title,
                    "platform": plat,
                    "mime": reachable_sniffed[0].get("mime") or ("video/mp4" if first_kind == "video" else "audio/mpeg"),
                    "candidates": reachable_sniffed,
                    "videoProbe": _build_simple_video_probe(sn_final or final_url, title, [c for c in reachable_sniffed if c["kind"] == "video"], platform=plat)
                    if first_kind == "video" else None,
                    "canHostLocally": True if (plat not in ("hls", "dash") or has_ffmpeg()) else False,
                    "reason": f"通过无头浏览器网络嗅探发现 {len(reachable_sniffed)} 个可用媒体流",
                }

    # Tier 4: Optional yt-dlp universal fallback (PC only, gracefully skipped when unavailable)
    if allow_ytdlp and (is_public_platform_media_url(final_url) or has_media_signals or any_protected or plain_len < 300) and has_yt_dlp():
        ytdlp_res = _probe_with_yt_dlp(final_url, proxy=proxy, timeout=min(timeout, 20.0))
        if ytdlp_res is not None:
            return ytdlp_res

    if any_protected or player_iframes:
        embed_url = player_iframes[0]["url"] if player_iframes else final_url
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
            "protectedMedia": True,
            "embedUrl": embed_url,
            "reason": protected_reason or PROTECTED_MEDIA_REASON,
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


def _sanitize_ffmpeg_header_value(value: str) -> str:
    """Strip CR/LF/NUL characters so untrusted UA/Referer values cannot inject HTTP headers into ffmpeg."""
    return re.sub(r"[\r\n\x00]+", " ", str(value or "")).strip()


def _validate_manifest_resource_url(base_url: str, raw_uri: str) -> str:
    cleaned = (raw_uri or "").strip()
    if not cleaned:
        return ""
    resolved = urllib.parse.urljoin(base_url, cleaned)
    try:
        validate_url(resolved)
    except UnsafeUrlError as exc:
        raise AssetUploadError(str(exc), status=400) from exc
    return resolved


def _validate_hls_manifest_urls(current_url: str, manifest: str) -> list[str]:
    """Validate every HLS playlist/segment/map/key URI and return sub-playlist URLs to recurse."""
    sub_playlists: list[str] = []
    lines = manifest.splitlines()
    expect_variant_uri = False
    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue
        if line.startswith("#"):
            upper = line.upper()
            if upper.startswith("#EXT-X-STREAM-INF:"):
                expect_variant_uri = True
                continue
            if upper.startswith(("#EXT-X-MEDIA:", "#EXT-X-I-FRAME-STREAM-INF:")):
                for uri in re.findall(r'URI="([^"]+)"', line):
                    resolved = _validate_manifest_resource_url(current_url, uri)
                    if resolved:
                        sub_playlists.append(resolved)
                continue
            if upper.startswith(("#EXT-X-MAP:", "#EXT-X-KEY:", "#EXT-X-SESSION-KEY:")):
                for uri in re.findall(r'URI="([^"]+)"', line):
                    _validate_manifest_resource_url(current_url, uri)
                continue
            # Validate any other tag bearing URI="..."
            if 'URI="' in line:
                for uri in re.findall(r'URI="([^"]+)"', line):
                    _validate_manifest_resource_url(current_url, uri)
            continue
        resolved = _validate_manifest_resource_url(current_url, line)
        if expect_variant_uri:
            expect_variant_uri = False
            if resolved:
                sub_playlists.append(resolved)
    return sub_playlists


def _validate_dash_manifest_urls(current_url: str, manifest: str) -> None:
    """Validate all DASH <BaseURL> entries and explicit segment/media URLs against SSRF."""
    base_urls: list[str] = []
    for match in re.finditer(r"<(?:[\w.-]+:)?BaseURL\b[^>]*>([^<]+)</(?:[\w.-]+:)?BaseURL>", manifest, re.IGNORECASE):
        raw_base = html_lib.unescape(match.group(1)).strip()
        if raw_base:
            resolved = _validate_manifest_resource_url(current_url, raw_base)
            if resolved:
                base_urls.append(resolved)
    effective_base = base_urls[0] if base_urls else current_url
    for match in re.finditer(
        r"""\b(?:media|initialization|sourceURL|xlink:href)\s*=\s*["']([^"']+)["']""",
        manifest,
        re.IGNORECASE,
    ):
        raw_ref = html_lib.unescape(match.group(1)).strip()
        if not raw_ref:
            continue
        # Only skip DASH template placeholders when relative to an already-validated base;
        # still check any explicit scheme or host embedded in the attribute.
        parsed_ref = urllib.parse.urlsplit(raw_ref)
        if parsed_ref.scheme or raw_ref.startswith("//"):
            _validate_manifest_resource_url(effective_base, raw_ref)


def _download_manifest_to_mp4(
    url: str,
    dest: Path,
    *,
    stream_type: str,
    referer: str = "",
    extra_headers: dict[str, str] | None = None,
    proxy: str = "",
    timeout: int = 300,
    cancel_event: threading.Event | None = None,
    max_bytes: int | None = None,
) -> None:
    label = stream_type.upper()
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    size_limit = get_max_media_download_bytes() if max_bytes is None else max(1, int(max_bytes))
    check_disk_space_for_download(dest.parent)
    if not has_ffmpeg():
        raise AssetUploadError(f"本地未检测到 ffmpeg，无法离线封装 {label} 视频流", status=422)
    ffmpeg_bin = ffmpeg_executable() or "ffmpeg"
    # Check the complete manifest, including HLS variants, renditions, segments, keys, maps, and DASH BaseURLs.
    pending = [url]
    checked: set[str] = set()
    while pending:
        if cancel_event is not None and cancel_event.is_set():
            raise ImportInterrupted("导入已取消")
        current = pending.pop()
        if current in checked:
            continue
        if len(checked) >= 32 or urllib.parse.urlsplit(current).scheme not in ("http", "https"):
            raise AssetUploadError("媒体清单层级或地址不受支持", status=422)
        try:
            validate_url(current)
        except UnsafeUrlError as exc:
            raise AssetUploadError(str(exc), status=400) from exc
        checked.add(current)
        try:
            raw, _ = _http_get_bytes(current, referer=referer, extra_headers=extra_headers,
                                     proxy=clean_proxy, timeout=15.0, max_bytes=4 * 1024 * 1024)
        except UnsafeUrlError as exc:
            raise AssetUploadError(str(exc), status=400) from exc
        except Exception as exc:
            raise AssetUploadError(f"无法检查 {label} 清单", status=502) from exc
        manifest = raw.decode("utf-8-sig", "replace").strip()
        if stream_type == "dash":
            valid = re.search(r"<(?:[\w.-]+:)?MPD\b", manifest)
            encrypted = _DASH_ENCRYPTED_RE.search(manifest)
            if valid and not encrypted:
                _validate_dash_manifest_urls(current, manifest)
        else:
            valid = manifest.startswith("#EXTM3U")
            encrypted = _HLS_ENCRYPTED_KEY_RE.search(manifest)
            if valid and not encrypted:
                pending.extend(_validate_hls_manifest_urls(current, manifest))
        if encrypted:
            raise AssetUploadError("该视频流已加密（受站点保护），暂无法离线保存", status=403)
        if not valid:
            raise AssetUploadError(f"无效的 {label} 清单", status=422)
    cmd = [ffmpeg_bin, "-nostdin", "-y", "-xerror", "-loglevel", "error",
           "-protocol_whitelist", "http,https,tcp,tls"]
    hdr_lines: list[str] = []
    ua = _sanitize_ffmpeg_header_value(
        (extra_headers or {}).get("User-Agent") or (extra_headers or {}).get("user-agent") or USER_AGENT
    )
    if ua:
        hdr_lines.append(f"User-Agent: {ua}")
    clean_referer = _sanitize_ffmpeg_header_value(referer)
    if clean_referer:
        hdr_lines.append(f"Referer: {clean_referer}")
    if hdr_lines:
        cmd.extend(["-headers", "\r\n".join(hdr_lines) + "\r\n"])
    if clean_proxy:
        cmd.extend(["-http_proxy", clean_proxy])
    cmd.extend(["-i", url, "-c", "copy", str(dest)])
    try:
        proc = _run_media_command(
            cmd,
            timeout=timeout,
            cancel_event=cancel_event,
            output_dir=dest.parent,
            max_bytes=size_limit,
        )
        if proc.returncode != 0 or not dest.exists() or dest.stat().st_size <= 0:
            raise AssetUploadError(f"{label} 视频封装失败：{(proc.stderr or '').strip()[:240]}", status=502)
        if dest.stat().st_size > size_limit:
            limit_label = format_size(size_limit) or f"{size_limit} B"
            raise AssetUploadError(f"媒体文件超过单文件体积上限（{limit_label}）", status=413)
    except BaseException:
        dest.unlink(missing_ok=True)
        raise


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
    validate_url(cleaned)
    proxy = validate_proxy_url(proxy) if proxy else ""
    info = inspect_media_url(cleaned, proxy=proxy, timeout=min(timeout, 15.0), allow_browser_sniff=allow_browser_sniff)
    kind = info.get("kind")
    candidates = info.get("candidates") or []
    if kind not in ("image", "audio", "video") or not candidates:
        if info.get("protectedMedia"):
            raise AssetUploadError(str(info.get("reason") or PROTECTED_MEDIA_REASON), status=403)
        raise AssetUploadError("该链接未识别出可托管的图片、音频或视频流", status=422)

    chosen = candidates[0]
    media_url = str(chosen.get("url") or cleaned)
    stream_type = str(chosen.get("streamType") or "direct")
    eff_referer = referer or str(chosen.get("referer") or info.get("finalUrl") or cleaned)
    cand_headers = dict(chosen.get("headers") or {})
    title = str(info.get("title") or _url_filename(media_url, "media"))

    if stream_type == "bilibili":
        raise AssetUploadError("B 站多轨视频请通过「新建资料源」导入以支持清晰度与分集选择", status=422)

    with tempfile.TemporaryDirectory(prefix="ll-fetch-media-") as tmpdir:
        tmp_path = Path(tmpdir)
        if stream_type == "ytdlp":
            audio_only = kind == "audio"
            ext = str(chosen.get("ext") or (".m4a" if audio_only else ".mp4"))
            out_file = tmp_path / f"ytdlp{ext}"
            _download_with_yt_dlp(
                media_url,
                out_file,
                format_id=str(chosen.get("formatId") or ""),
                audio_only=audio_only,
                proxy=proxy,
                max_bytes=100 * 1024 * 1024,
            )
            if out_file.stat().st_size > 100 * 1024 * 1024:
                raise AssetUploadError("媒体文件超过 100MB 上限", status=413)
            data = out_file.read_bytes()
            filename = f"{Path(title).stem or ('audio' if audio_only else 'video')}{ext}"
            mime = str(chosen.get("mime") or ("audio/mp4" if audio_only else "video/mp4"))
        elif stream_type in ("hls", "dash"):
            out_file = tmp_path / "stream.mp4"
            _download_manifest_to_mp4(
                media_url,
                out_file,
                stream_type=stream_type,
                referer=eff_referer,
                extra_headers=cand_headers,
                proxy=proxy,
                max_bytes=100 * 1024 * 1024,
            )
            if out_file.stat().st_size > 100 * 1024 * 1024:
                raise AssetUploadError("媒体文件超过 100MB 上限", status=413)
            data = out_file.read_bytes()
            filename = f"{Path(title).stem or 'video'}.mp4"
            mime = "video/mp4"
        else:
            ext = str(chosen.get("ext") or Path(urllib.parse.urlsplit(media_url).path).suffix.lower() or "")
            max_bytes = 20 * 1024 * 1024 if kind == "image" else 100 * 1024 * 1024
            data, resp_ct = _http_get_bytes(
                media_url,
                referer=eff_referer,
                extra_headers=cand_headers,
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
            publish(target, data)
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
            if info.get("protectedMedia") and is_public_platform_media_url(url):
                from .adapters import _build_video_link_card
                title = self.source.name or info.get("title") or url
                card = _build_video_link_card(BeautifulSoup("", "html.parser"), url, title, url)
                self._save_chapter(url, title, str(card))
                return {"pages": 1, "assets": 0, "title": title, "kind": "article", "subtitleAttached": False}
            if info.get("protectedMedia"):
                raise ValueError(str(info.get("reason") or PROTECTED_MEDIA_REASON))
            raise ValueError("未在该链接中检测到可下载的视频、音频或图片")

        chosen = candidates[0]
        wanted_stream = (getattr(self.source, "selectedStreamUrl", "") or "").strip()
        wanted_qn = (self.source.videoQuality or "").strip()
        if self.source.selectedFormatId:
            chosen = next((cand for cand in candidates if cand.get("formatId") == self.source.selectedFormatId), None)
            if not chosen:
                raise ValueError("所选媒体格式已失效，请重新识别并选择")
        elif wanted_stream:
            norm_wanted = _normalize_candidate_url(wanted_stream)
            for cand in candidates:
                if _normalize_candidate_url(str(cand.get("url") or "")) == norm_wanted:
                    chosen = cand
                    break
            else:
                raise ValueError("所选媒体流已失效，请重新识别并选择")
        elif wanted_qn:
            for cand in candidates:
                if str(cand.get("qn") or "") == wanted_qn:
                    chosen = cand
                    break
            else:
                if any(c.get("streamType") == "ytdlp" for c in candidates):
                    raise ValueError("所选清晰度已失效，请重新识别并选择")
        kind = str(chosen.get("kind") or kind)
        media_url = str(chosen.get("url") or url)
        stream_type = str(chosen.get("streamType") or "direct")
        referer = str(chosen.get("referer") or info.get("finalUrl") or url)
        cand_headers = dict(chosen.get("headers") or {})
        title = self.source.name.strip() or str(info.get("title") or _url_filename(media_url, "媒体资源"))

        self._check_cancelled()
        self._set_status("running", f"正在下载{'视频' if kind == 'video' else '音频' if kind == 'audio' else '图片'}到本地…", 35)

        ext = str(chosen.get("ext") or Path(urllib.parse.urlsplit(media_url).path).suffix.lower() or "")
        if stream_type in ("hls", "dash") or (stream_type == "ytdlp" and kind == "video") or not ext:
            ext = ".mp4" if kind == "video" else ".mp3" if kind == "audio" else ".png"

        assets_dir = self.folder / "assets"
        assets_dir.mkdir(parents=True, exist_ok=True)
        identity = media_url + ("#" + chosen["formatId"] if chosen.get("formatId") else "")
        digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:12]
        asset_name = f"media-{digest}{ext}"
        asset_rel = f"assets/{asset_name}"
        asset_path = assets_dir / asset_name

        max_media_bytes = get_max_media_download_bytes()
        check_disk_space_for_download(assets_dir)
        with tempfile.TemporaryDirectory(prefix="ll-media-import-") as tmpdir:
            tmp_file = Path(tmpdir) / asset_name
            if stream_type == "ytdlp":
                _download_with_yt_dlp(
                    media_url,
                    tmp_file,
                    cancel_event=self.cancel_event,
                    format_id=str(chosen.get("formatId") or ""),
                    audio_only=(kind == "audio"),
                    proxy=self.source.proxy,
                    max_bytes=max_media_bytes,
                )
            elif stream_type in ("hls", "dash"):
                _download_manifest_to_mp4(
                    media_url,
                    tmp_file,
                    cancel_event=self.cancel_event,
                    stream_type=stream_type,
                    referer=referer,
                    extra_headers=cand_headers,
                    proxy=self.source.proxy,
                    max_bytes=max_media_bytes,
                )
            else:
                _stream_download(
                    media_url,
                    tmp_file,
                    cookies=None,
                    referer=referer,
                    proxy=self.source.proxy,
                    cancel_event=self.cancel_event,
                    timeout=float(self.source.timeout or 25),
                    extra_headers=cand_headers,
                    max_bytes=max_media_bytes,
                )
            self._check_cancelled()
            if not tmp_file.is_file() or not tmp_file.stat().st_size:
                raise AssetUploadError("下载媒体为空", status=502)
            publish_file(asset_path, tmp_file, self._check_cancelled)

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

        page_id = self._save_chapter(url, title, chapter_html)
        # Best-effort public subtitle auto-fetch & attachment for yt-dlp video imports
        subtitle_attached = False
        if stream_type == "ytdlp" and kind == "video":
            try:
                sub_data = _fetch_yt_dlp_subtitles(media_url, proxy=self.source.proxy)
                if sub_data is not None:
                    sub_bytes, sub_name, sub_lang, sub_label = sub_data
                    from .chapters import Chapters
                    Chapters(self.store, self.output_root).set_chapter_subtitles(
                        self.source.id,
                        page_id,
                        content=sub_bytes,
                        filename=sub_name,
                        label=sub_label,
                        srclang=sub_lang,
                    )
                    subtitle_attached = True
            except Exception:
                subtitle_attached = False

        self._set_status("running", "媒体导入完成", 95)
        return {"pages": 1, "assets": 1, "title": title, "kind": kind, "subtitleAttached": subtitle_attached}

    def _save_chapter(self, url: str, title: str, chapter_html: str) -> str:
        self._check_cancelled()
        page_id = identifier(url)
        local_path = f"pages/{page_id}.html"
        encoded = chapter_html.encode("utf-8")
        checksum = hashlib.sha256(encoded).hexdigest()
        from .portable import short_version_hash

        version_path = f"versions/{page_id}/{short_version_hash(checksum)}.html"
        publish(self.folder / version_path, encoded)
        publish(self.folder / local_path, encoded)

        from datetime import datetime, timezone

        now_iso = datetime.now(timezone.utc).isoformat()
        record = {
            "id": page_id,
            "source_id": self.source.id,
            "parent_id": None,
            "title": title,
            "slug": page_id,
            "order": 1,
            "page_type": "article",
            "original_url": url,
            "local_path": local_path,
            "checksum": checksum,
        }
        manifest = {
            "sourceId": self.source.id,
            "sourceUrl": self.source.homepage,
            "importTaskId": self.progress.task_id,
            "importAttempt": self.progress.attempt,
            "importedAt": now_iso,
            "source": self.source.as_dict(),
            "generatedAt": now_iso,
            "pages": [record],
        }
        publish(self.folder / "manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        self.store.save_page(
            self.progress.task_id,
            self.source.id,
            record,
            version_path=version_path,
        )
        return page_id
