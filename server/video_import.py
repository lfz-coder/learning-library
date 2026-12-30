"""Video quality probing, login-gated quality decisions, and offline import."""
from __future__ import annotations

import hashlib
import html as html_lib
import http.client
import json
import mimetypes
import os
import re
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Callable

from bs4 import BeautifulSoup

from .browser_session import BrowserSession
from .direct_session import _tls_context
from .fetching import browser_profile
from .import_control import BrowserSessionError, ImportInterrupted
from .models import ImportProgress, SourceConfig
from .net_guard import UnsafeUrlError, build_safe_opener, validate_proxy_url, validate_url
from .runtime_tools import resolve_ffmpeg
from .snapshot_files import identifier, publish, publish_file
from .snapshots import PageSnapshots
from .subtitles import cues_to_vtt, parse_bilibili_subtitle_json
from .task_store import TaskStore

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)

_BILI_VIDEO_RE = re.compile(
    r"(?:^|/)(?:video/)?(BV[0-9A-Za-z]{10}|av(\d+))(?:/|$|\?)",
    re.IGNORECASE,
)
_DIRECT_VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".ogg", ".ogv", ".m4v"})

DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024  # 2 GiB default per-file cap
DEFAULT_MIN_FREE_DISK_BYTES = 256 * 1024 * 1024  # 256 MiB free-space headroom


def get_max_media_download_bytes() -> int:
    raw = os.environ.get("LEARNING_MEDIA_MAX_BYTES") or os.environ.get("LEARNING_MAX_MEDIA_DOWNLOAD_BYTES")
    if raw is None or not str(raw).strip():
        return DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES
    try:
        return max(1024, int(str(raw).strip()))
    except ValueError:
        return DEFAULT_MAX_MEDIA_DOWNLOAD_BYTES


def get_min_free_disk_bytes() -> int:
    raw = os.environ.get("LEARNING_MEDIA_MIN_FREE_BYTES")
    if raw is None or not str(raw).strip():
        return DEFAULT_MIN_FREE_DISK_BYTES
    try:
        return max(0, int(str(raw).strip()))
    except ValueError:
        return DEFAULT_MIN_FREE_DISK_BYTES


def check_disk_space_for_download(
    dest_dir: Path,
    expected_bytes: int = 0,
    *,
    min_free_bytes: int | None = None,
) -> int:
    """Verify sufficient free disk space before or during a media download."""
    probe = Path(dest_dir)
    while not probe.exists() and probe.parent != probe:
        probe = probe.parent
    usage = shutil.disk_usage(probe)
    headroom = get_min_free_disk_bytes() if min_free_bytes is None else max(0, int(min_free_bytes))
    required = max(0, int(expected_bytes)) + headroom
    if usage.free < required:
        avail_label = format_size(usage.free) or f"{usage.free} B"
        req_label = format_size(required) or f"{required} B"
        raise ValueError(f"磁盘剩余空间不足（当前可用 {avail_label}，至少需要 {req_label}），已中止媒体下载")
    return int(usage.free)

# qn -> (label, short_label, default_width, default_height, requirement_tier)
# requirement_tier: "anonymous" | "login" | "vip"
BILIBILI_QUALITIES: dict[int, tuple[str, str, int, int, str]] = {
    127: ("8K 超高清", "8K", 7680, 4320, "vip"),
    126: ("杜比视界", "杜比视界", 3840, 2160, "vip"),
    125: ("HDR 真彩色", "HDR", 3840, 2160, "vip"),
    120: ("4K 超清", "4K", 3840, 2160, "vip"),
    116: ("1080P60 高帧率", "1080P60", 1920, 1080, "vip"),
    112: ("1080P+ 高码率", "1080P+", 1920, 1080, "vip"),
    80: ("1080P 高清", "1080P", 1920, 1080, "login"),
    74: ("720P60 高帧率", "720P60", 1280, 720, "vip"),
    64: ("720P 高清", "720P", 1280, 720, "login"),
    32: ("480P 清晰", "480P", 854, 480, "anonymous"),
    16: ("360P 流畅", "360P", 640, 360, "anonymous"),
}

_ESTIMATED_BITRATE_KBPS: dict[int, int] = {
    127: 25000,
    126: 16000,
    125: 14000,
    120: 12000,
    116: 6500,
    112: 5500,
    80: 3200,
    74: 2600,
    64: 1800,
    32: 900,
    16: 450,
}

_ACCESS_LABELS = {
    "available": "可直接获取",
    "login_required": "需登录解锁",
    "vip_required": "需大会员",
}

_QUALITY_ALIASES: dict[str, int] = {
    "8k": 127,
    "4k": 120,
    "1080p60": 116,
    "1080p+": 112,
    "1080p": 80,
    "720p60": 74,
    "720p": 64,
    "480p": 32,
    "360p": 16,
}


def ffmpeg_executable() -> str | None:
    resolved = resolve_ffmpeg()
    if resolved is not None:
        return str(resolved)
    return shutil.which("ffmpeg")


def has_ffmpeg() -> bool:
    return ffmpeg_executable() is not None


def _extract_video_poster_ffmpeg(
    video_path: Path,
    dest_jpg: Path,
    *,
    max_width: int = 960,
    timeout: float = 20.0,
) -> bool:
    """Extract a representative JPEG poster frame from a local video via ffmpeg.

    Tries 1s first (to avoid pure-black fade-in frames) and falls back to 0s for short clips.
    Returns True if a non-empty JPEG was written to ``dest_jpg``.
    """
    ffmpeg = ffmpeg_executable()
    if not ffmpeg or not video_path.is_file():
        return False

    dest_jpg.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="ll-poster-") as tmpdir:
        tmp_jpg = Path(tmpdir) / "poster.jpg"
        for seek_sec in ("1", "0"):
            if tmp_jpg.exists():
                try:
                    tmp_jpg.unlink()
                except OSError:
                    pass
            cmd = [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-ss",
                seek_sec,
                "-i",
                str(video_path),
                "-frames:v",
                "1",
                "-vf",
                f"scale='min({max(64, int(max_width))},iw)':-2",
                "-q:v",
                "4",
                str(tmp_jpg),
            ]
            try:
                proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
                if proc.returncode == 0 and tmp_jpg.is_file() and tmp_jpg.stat().st_size > 0:
                    publish_file(dest_jpg, tmp_jpg)
                    return True
            except (OSError, subprocess.SubprocessError):
                return False
    return False


def format_size(size_bytes: int | None) -> str:
    if not size_bytes or size_bytes <= 0:
        return ""
    if size_bytes >= 1024 * 1024 * 1024:
        return f"约 {size_bytes / (1024 ** 3):.2f} GB"
    if size_bytes >= 1024 * 1024:
        return f"约 {size_bytes / (1024 ** 2):.1f} MB"
    return f"约 {max(1, size_bytes // 1024)} KB"


def format_duration(seconds: int | float | None) -> str:
    if not seconds or seconds <= 0:
        return ""
    total = int(round(seconds))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    if hours:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def parse_quality_preference(value: str | int | None) -> int | None:
    if value is None:
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    text = str(value).strip()
    if not text or text.lower() in {"auto", "default", "best"}:
        return None
    if text.isdigit():
        num = int(text)
        return num if num > 0 else None
    return _QUALITY_ALIASES.get(text.lower())


def parse_bilibili_url(url: str) -> tuple[str | None, int | None, int]:
    """Return ``(bvid, aid, page_num)`` for a Bilibili video URL, or ``(None, None, 1)``."""
    parsed = urllib.parse.urlsplit(url.strip())
    host = (parsed.hostname or "").lower()
    if not (host == "bilibili.com" or host.endswith(".bilibili.com")):
        return None, None, 1
    match = _BILI_VIDEO_RE.search(parsed.path)
    if not match:
        return None, None, 1
    token = match.group(1)
    query = dict(urllib.parse.parse_qsl(parsed.query))
    try:
        page_num = max(1, int(query.get("p") or 1))
    except ValueError:
        page_num = 1
    if token.lower().startswith("bv"):
        return "BV" + token[2:], None, page_num
    return None, int(match.group(2)), page_num


def is_bilibili_video_url(url: str) -> bool:
    bvid, aid, _ = parse_bilibili_url(url)
    return bool(bvid or aid)


def is_direct_video_url(url: str) -> bool:
    parsed = urllib.parse.urlsplit(url.strip())
    if parsed.scheme not in ("http", "https"):
        return False
    return Path(parsed.path).suffix.lower() in _DIRECT_VIDEO_EXTS


def _build_opener(proxy: str = "") -> urllib.request.OpenerDirector:
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    return build_safe_opener(clean_proxy, context=_tls_context())


def _cookie_header(cookies: dict[str, str] | None) -> str:
    if not cookies:
        return ""
    return "; ".join(f"{k}={v}" for k, v in cookies.items() if k and v)


def _http_get_json(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    referer: str = "https://www.bilibili.com/",
    proxy: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    clean_url, _ = validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    headers = {
        "User-Agent": USER_AGENT,
        "Referer": referer,
        "Accept": "application/json, text/plain, */*",
    }
    cookie_str = _cookie_header(cookies)
    if cookie_str:
        headers["Cookie"] = cookie_str
    req = urllib.request.Request(clean_url, headers=headers)
    opener = _build_opener(clean_proxy)
    with opener.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8", "replace")
    return json.loads(raw)


def _http_get_bytes(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    referer: str = "",
    proxy: str = "",
    timeout: float = 20.0,
    max_bytes: int = 8 * 1024 * 1024,
    allowed_content_types: tuple[str, ...] | None = None,
    extra_headers: dict[str, str] | None = None,
) -> tuple[bytes, str]:
    clean_url, _ = validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    headers = {"User-Agent": USER_AGENT}
    if referer:
        headers["Referer"] = referer
    if extra_headers:
        for k, v in extra_headers.items():
            if k and v:
                headers[k] = v
    cookie_str = _cookie_header(cookies)
    if cookie_str:
        headers["Cookie"] = cookie_str
    req = urllib.request.Request(clean_url, headers=headers)
    opener = _build_opener(clean_proxy)
    with opener.open(req, timeout=timeout) as resp:
        content_type = resp.headers.get("Content-Type", "")
        mime = content_type.split(";", 1)[0].strip().lower()
        if allowed_content_types is not None and mime and not any(mime.startswith(p) for p in allowed_content_types):
            return b"", content_type
        content_length = resp.headers.get("Content-Length")
        if content_length and content_length.isdigit() and int(content_length) > max_bytes:
            raise ValueError(f"响应体过大（超过 {format_size(max_bytes)} 限制）")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = resp.read(64 * 1024)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError(f"响应体过大（超过 {format_size(max_bytes)} 限制）")
            chunks.append(chunk)
        return b"".join(chunks), content_type


def check_bilibili_auth(
    cookies: dict[str, str] | None,
    *,
    proxy: str = "",
    timeout: float = 10.0,
) -> tuple[bool, bool, str]:
    """Return ``(logged_in, is_vip, username)`` from Bilibili nav API."""
    if not cookies or not cookies.get("SESSDATA"):
        return False, False, ""
    try:
        payload = _http_get_json(
            "https://api.bilibili.com/x/web-interface/nav",
            cookies=cookies,
            proxy=proxy,
            timeout=timeout,
        )
        data = payload.get("data") or {}
        logged_in = bool(data.get("isLogin"))
        vip_status = int(data.get("vipStatus") or 0)
        uname = str(data.get("uname") or "")
        return logged_in, bool(logged_in and vip_status == 1), uname
    except Exception:
        # If SESSDATA exists but nav check fails transiently, fall back to cookie presence.
        return True, False, ""


def _pick_best_dash_stream(streams: list[dict[str, Any]], qn: int) -> dict[str, Any] | None:
    candidates = [s for s in streams if int(s.get("id") or 0) == qn]
    if not candidates:
        return None
    # Prefer H.264 (avc1) for universal HTML5 playback compatibility, then HEVC, then AV1.
    def score(item: dict[str, Any]) -> tuple[int, int]:
        codecs = str(item.get("codecs") or "").lower()
        codec_rank = 3 if codecs.startswith("avc") else (2 if codecs.startswith(("hev", "hvc")) else 1)
        return (codec_rank, int(item.get("bandwidth") or 0))

    return max(candidates, key=score)


def _codec_short_name(codecs: str) -> str:
    lower = (codecs or "").lower()
    if lower.startswith("avc"):
        return "H.264"
    if lower.startswith(("hev", "hvc")):
        return "HEVC"
    if lower.startswith("av01"):
        return "AV1"
    return codecs.split(".")[0].upper() if codecs else ""


def classify_bilibili_qualities(
    playurl_data: dict[str, Any],
    *,
    duration_sec: int = 0,
    logged_in: bool = False,
    is_vip: bool = False,
    durl_data: dict[str, Any] | None = None,
    ffmpeg_available: bool | None = None,
) -> dict[str, Any]:
    """Pure classifier turning Bilibili playurl data into structured quality options."""
    if ffmpeg_available is None:
        ffmpeg_available = has_ffmpeg()

    accept_quality = [int(q) for q in (playurl_data.get("accept_quality") or []) if int(q) > 0]
    accept_desc_list = list(playurl_data.get("accept_description") or [])
    desc_by_qn = {
        accept_quality[i]: str(accept_desc_list[i])
        for i in range(min(len(accept_quality), len(accept_desc_list)))
    }

    dash = playurl_data.get("dash") or {}
    dash_videos = list(dash.get("video") or [])
    dash_audios = list(dash.get("audio") or [])
    best_audio_bw = max((int(a.get("bandwidth") or 0) for a in dash_audios), default=0)

    durl_qn = int((durl_data or playurl_data).get("quality") or 0)
    durl_list = list((durl_data or playurl_data).get("durl") or [])
    durl_size = int(durl_list[0].get("size") or 0) if durl_list else 0

    playable_qns: set[int] = {int(v.get("id") or 0) for v in dash_videos if int(v.get("id") or 0) > 0}
    if durl_list and durl_qn > 0:
        playable_qns.add(durl_qn)

    all_qns = sorted(set(accept_quality) | playable_qns, reverse=True)
    if not all_qns:
        all_qns = [32, 16]

    options: list[dict[str, Any]] = []
    for qn in all_qns:
        meta = BILIBILI_QUALITIES.get(qn, (desc_by_qn.get(qn, f"{qn}P"), f"Q{qn}", 0, 0, "vip"))
        default_label, short_label, default_w, default_h, tier = meta
        label = desc_by_qn.get(qn) or default_label
        stream = _pick_best_dash_stream(dash_videos, qn)
        width = int(stream.get("width") or 0) if stream else default_w
        height = int(stream.get("height") or 0) if stream else default_h
        fps_raw = str(stream.get("frameRate") or stream.get("frame_rate") or "") if stream else ""
        fps: float | None = None
        if fps_raw:
            try:
                if "/" in fps_raw:
                    num, den = fps_raw.split("/", 1)
                    fps = round(float(num) / max(1.0, float(den)), 1)
                else:
                    fps = round(float(fps_raw), 1)
            except ValueError:
                fps = None
        codec = _codec_short_name(str(stream.get("codecs") or "")) if stream else ""

        if durl_list and durl_qn == qn and durl_size > 0:
            est_bytes: int | None = durl_size
        elif stream and duration_sec > 0 and int(stream.get("bandwidth") or 0) > 0:
            total_bw = int(stream.get("bandwidth") or 0) + (best_audio_bw if ffmpeg_available else 0)
            est_bytes = int(total_bw * duration_sec / 8)
        elif duration_sec > 0 and qn in _ESTIMATED_BITRATE_KBPS:
            est_bytes = int(_ESTIMATED_BITRATE_KBPS[qn] * 1000 * duration_sec / 8)
        else:
            est_bytes = None

        # Determine access tier
        if qn in playable_qns or tier == "anonymous":
            access = "available"
        elif tier == "login" and logged_in:
            access = "available"
        elif tier == "vip" and logged_in and is_vip:
            access = "available"
        elif tier == "login":
            access = "login_required"
        else:
            access = "vip_required"

        has_audio = bool(
            (durl_list and durl_qn == qn)
            or (dash_audios and ffmpeg_available)
            or (not dash_videos and durl_list)
        )

        options.append({
            "qn": qn,
            "label": label,
            "shortLabel": short_label,
            "width": width,
            "height": height,
            "fps": fps,
            "codec": codec,
            "estimatedBytes": est_bytes,
            "estimatedSizeText": format_size(est_bytes),
            "access": access,
            "accessLabel": _ACCESS_LABELS[access],
            "hasAudio": has_audio,
            "recommended": False,
        })

    available_qns = [opt["qn"] for opt in options if opt["access"] == "available"]
    max_available_qn = max(available_qns) if available_qns else (options[-1]["qn"] if options else 32)

    # Recommend 1080P (80) if directly available, else highest directly available quality.
    recommended_qn = 80 if 80 in available_qns else max_available_qn
    for opt in options:
        opt["recommended"] = opt["qn"] == recommended_qn

    login_unlockable = [opt["qn"] for opt in options if opt["access"] == "login_required"]
    max_login_qn = max(login_unlockable) if login_unlockable else max_available_qn

    return {
        "qualities": options,
        "maxAvailableQn": max_available_qn,
        "maxLoginUnlockableQn": max_login_qn,
        "recommendedQn": recommended_qn,
    }


def evaluate_quality_decision(
    probe: dict[str, Any],
    requested_qn: int | None,
) -> dict[str, Any]:
    """Decide whether to download immediately, prompt login, or offer VIP downgrade."""
    qualities: list[dict[str, Any]] = list(probe.get("qualities") or [])
    if not qualities:
        return {"action": "download", "targetQn": None, "reason": "no_quality_list", "message": ""}

    by_qn = {int(q["qn"]): q for q in qualities}
    recommended_qn = int(probe.get("recommendedQn") or qualities[0]["qn"])
    max_avail_qn = int(probe.get("maxAvailableQn") or recommended_qn)
    max_avail_opt = by_qn.get(max_avail_qn) or qualities[-1]
    logged_in = bool(probe.get("loggedIn"))
    is_vip = bool(probe.get("isVip"))

    if requested_qn is None:
        target = by_qn.get(recommended_qn) or max_avail_opt
        return {
            "action": "download",
            "targetQn": int(target["qn"]),
            "reason": "recommended",
            "message": f"将使用推荐画质「{target['label']}」下载",
        }

    chosen = by_qn.get(requested_qn)
    if chosen is None:
        # Requested qn does not exist for this video; pick closest available not exceeding requested, else max available.
        avail = [q for q in qualities if q["access"] == "available"]
        lower = [q for q in avail if int(q["qn"]) <= requested_qn]
        fallback = lower[0] if lower else max_avail_opt
        return {
            "action": "download",
            "targetQn": int(fallback["qn"]),
            "reason": "closest_available",
            "message": f"该视频无指定画质，已自动选择「{fallback['label']}」",
        }

    if chosen["access"] == "available":
        return {
            "action": "download",
            "targetQn": int(chosen["qn"]),
            "reason": "available",
            "message": f"将下载所选画质「{chosen['label']}」",
        }

    if chosen["access"] == "login_required":
        return {
            "action": "need_login",
            "targetQn": int(chosen["qn"]),
            "fallbackQn": int(max_avail_opt["qn"]),
            "reason": "login_required",
            "actionHint": "video_quality_login",
            "message": (
                f"当前未登录仅可直接获取「{max_avail_opt['label']}」，"
                f"您选择的「{chosen['label']}」需要登录 B 站账号解锁。"
                "请在弹出的静音 Chrome 窗口中完成登录，完成后点击「我已登录，继续导入」"
                f"（或点击「使用当前最高画质继续」直接抓取 {max_avail_opt['shortLabel']}）。"
            ),
        }

    # vip_required
    if not logged_in:
        return {
            "action": "need_login",
            "targetQn": int(chosen["qn"]),
            "fallbackQn": int(max_avail_opt["qn"]),
            "reason": "vip_login_required",
            "actionHint": "video_quality_login",
            "message": (
                f"当前未登录仅可直接获取「{max_avail_opt['label']}」，"
                f"您选择的「{chosen['label']}」需要登录大会员账号解锁。"
                "请在弹出的静音 Chrome 窗口中完成登录，完成后点击「我已登录，继续导入」"
                f"（或点击「使用当前最高画质继续」直接抓取 {max_avail_opt['shortLabel']}）。"
            ),
        }

    # Logged in, but still vip_required (not VIP)
    return {
        "action": "need_vip_or_downgrade",
        "targetQn": int(chosen["qn"]),
        "fallbackQn": int(max_avail_opt["qn"]),
        "reason": "vip_required",
        "actionHint": "video_vip_downgrade",
        "message": (
            f"已检测到 B 站登录态，但当前账号权限不支持「{chosen['label']}」（需大会员）；"
            f"当前最高可用画质为「{max_avail_opt['label']}」。"
            "您可以切换大会员账号后点击「我已登录，继续导入」，"
            f"或点击「使用当前最高画质继续」一键降级下载 {max_avail_opt['shortLabel']}。"
        ),
    }


def _fetch_bilibili_view(
    bvid: str | None,
    aid: int | None,
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    param = f"bvid={urllib.parse.quote(bvid)}" if bvid else f"aid={aid}"
    payload = _http_get_json(
        f"https://api.bilibili.com/x/web-interface/view?{param}",
        cookies=cookies,
        proxy=proxy,
        timeout=timeout,
    )
    if int(payload.get("code") or 0) != 0 or not isinstance(payload.get("data"), dict):
        raise ValueError(payload.get("message") or "无法获取 B 站视频信息")
    return payload["data"]


def _fetch_bilibili_playurl(
    bvid: str | None,
    aid: int | None,
    cid: int,
    *,
    qn: int = 127,
    fnval: int = 4048,
    cookies: dict[str, str] | None = None,
    referer: str = "https://www.bilibili.com/",
    proxy: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    params: dict[str, Any] = {
        "cid": cid,
        "qn": qn,
        "fnval": fnval,
        "fnver": 0,
        "fourk": 1,
        "platform": "html5" if fnval == 1 and not (cookies and cookies.get("SESSDATA")) else "pc",
    }
    if bvid:
        params["bvid"] = bvid
    elif aid:
        params["avid"] = aid
    query = urllib.parse.urlencode(params)
    payload = _http_get_json(
        f"https://api.bilibili.com/x/player/playurl?{query}",
        cookies=cookies,
        referer=referer,
        proxy=proxy,
        timeout=timeout,
    )
    if int(payload.get("code") or 0) != 0 or not isinstance(payload.get("data"), dict):
        raise ValueError(payload.get("message") or "无法获取 B 站播放流信息")
    return payload["data"]


def extract_bilibili_episodes(
    view: dict[str, Any],
    *,
    current_bvid: str = "",
    current_page: int = 1,
) -> dict[str, Any]:
    """Extract multi-part (分 P) or collection (合集) episodes from Bilibili view data."""
    resolved_bvid = str(view.get("bvid") or current_bvid or "").strip()
    aid = view.get("aid")
    pages = list(view.get("pages") or [])
    base_title = str(view.get("title") or resolved_bvid or "B站视频").strip()

    # 1. Multi-part video (分 P)
    if len(pages) > 1:
        episodes: list[dict[str, Any]] = []
        for idx, part in enumerate(pages, 1):
            p_num = int(part.get("page") or idx)
            p_cid = int(part.get("cid") or 0)
            p_dur = int(part.get("duration") or 0)
            p_title = str(part.get("part") or "").strip() or f"P{p_num}"
            ep_url = (
                f"https://www.bilibili.com/video/{resolved_bvid}/?p={p_num}"
                if resolved_bvid
                else f"https://www.bilibili.com/video/av{aid}/?p={p_num}"
            )
            episodes.append({
                "id": f"{resolved_bvid or f'av{aid}'}:p{p_num}",
                "index": idx,
                "title": p_title,
                "duration": p_dur,
                "durationText": format_duration(p_dur),
                "bvid": resolved_bvid,
                "aid": aid,
                "cid": p_cid,
                "page": p_num,
                "url": ep_url,
                "isCurrent": p_num == current_page,
            })
        return {
            "isMultiPart": True,
            "isCollection": False,
            "collectionTitle": base_title,
            "episodes": episodes,
        }

    # 2. Collection / Season (合集 ugc_season)
    ugc_season = view.get("ugc_season")
    if isinstance(ugc_season, dict):
        sections = list(ugc_season.get("sections") or [])
        episodes = []
        seen_ids: set[str] = set()
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            sec_title = str(sec.get("title") or "").strip()
            for ep in list(sec.get("episodes") or []):
                if not isinstance(ep, dict):
                    continue
                ep_bvid = str(ep.get("bvid") or "").strip()
                ep_aid = ep.get("aid")
                ep_page_info = ep.get("page") if isinstance(ep.get("page"), dict) else {}
                ep_arc = ep.get("arc") if isinstance(ep.get("arc"), dict) else {}
                ep_page_num = int(ep_page_info.get("page") or 1)
                ep_cid = int(ep.get("cid") or ep_page_info.get("cid") or 0)
                ep_dur = int(ep_arc.get("duration") or ep_page_info.get("duration") or 0)
                ep_title = str(ep.get("title") or ep_arc.get("title") or "").strip() or f"第 {len(episodes) + 1} 集"
                ep_id = f"{ep_bvid or f'av{ep_aid}'}:p{ep_page_num}"
                if ep_id in seen_ids:
                    continue
                seen_ids.add(ep_id)
                if ep_bvid:
                    ep_url = f"https://www.bilibili.com/video/{ep_bvid}/" + (f"?p={ep_page_num}" if ep_page_num > 1 else "")
                elif ep_aid:
                    ep_url = f"https://www.bilibili.com/video/av{ep_aid}/" + (f"?p={ep_page_num}" if ep_page_num > 1 else "")
                else:
                    continue
                ep_poster = str(ep_arc.get("pic") or "")
                if ep_poster.startswith("http://"):
                    ep_poster = "https://" + ep_poster[len("http://"):]
                episodes.append({
                    "id": ep_id,
                    "index": len(episodes) + 1,
                    "title": ep_title,
                    "duration": ep_dur,
                    "durationText": format_duration(ep_dur),
                    "bvid": ep_bvid,
                    "aid": ep_aid,
                    "cid": ep_cid,
                    "page": ep_page_num,
                    "url": ep_url,
                    "sectionTitle": sec_title,
                    "poster": ep_poster,
                    "isCurrent": (bool(resolved_bvid) and ep_bvid == resolved_bvid and ep_page_num == current_page),
                })
        if len(episodes) > 1:
            return {
                "isMultiPart": False,
                "isCollection": True,
                "collectionTitle": str(ugc_season.get("title") or base_title).strip(),
                "episodes": episodes,
            }

    return {
        "isMultiPart": False,
        "isCollection": False,
        "collectionTitle": "",
        "episodes": [],
    }


def _fetch_bilibili_subtitles(
    bvid: str | None,
    aid: int | None,
    cid: int,
    *,
    cookies: dict[str, str] | None = None,
    referer: str = "https://www.bilibili.com/",
    proxy: str = "",
    timeout: float = 12.0,
) -> list[dict[str, Any]]:
    """Fetch available Bilibili CC/AI subtitle tracks (best-effort; returns [] on any error)."""
    if not cid:
        return []
    params: dict[str, Any] = {"cid": cid}
    if bvid:
        params["bvid"] = bvid
    elif aid:
        params["aid"] = aid
    query = urllib.parse.urlencode(params)

    payload: dict[str, Any] | None = None
    for endpoint in (
        f"https://api.bilibili.com/x/player/wbi/v2?{query}",
        f"https://api.bilibili.com/x/player/v2?{query}",
    ):
        try:
            resp = _http_get_json(endpoint, cookies=cookies, referer=referer, proxy=proxy, timeout=timeout)
            if int(resp.get("code") or 0) == 0 and isinstance(resp.get("data"), dict):
                payload = resp["data"]
                break
        except Exception:
            continue

    if not payload:
        return []
    sub_block = payload.get("subtitle")
    raw_subs = list((sub_block or {}).get("subtitles") or []) if isinstance(sub_block, dict) else []
    if not raw_subs:
        return []

    def _lang_priority(item: dict[str, Any]) -> tuple[int, str]:
        lan = str(item.get("lan") or "").lower()
        if lan in ("zh-cn", "zh-hans", "zh"):
            return (0, lan)
        if lan.startswith("ai-zh"):
            return (1, lan)
        if lan.startswith("zh"):
            return (2, lan)
        if lan in ("en-us", "en"):
            return (3, lan)
        if lan.startswith("ai-en"):
            return (4, lan)
        return (5, lan)

    raw_subs.sort(key=_lang_priority)
    tracks: list[dict[str, Any]] = []
    for item in raw_subs[:2]:
        sub_url = str(item.get("subtitle_url") or "").strip()
        if not sub_url:
            continue
        if sub_url.startswith("//"):
            sub_url = "https:" + sub_url
        elif sub_url.startswith("http://"):
            sub_url = "https://" + sub_url[len("http://"):]
        try:
            sub_json = _http_get_json(sub_url, cookies=cookies, referer=referer, proxy=proxy, timeout=timeout)
            cues = parse_bilibili_subtitle_json(sub_json)
        except Exception:
            continue
        if not cues:
            continue
        lan = str(item.get("lan") or "zh").strip() or "zh"
        srclang = "zh" if "zh" in lan.lower() else ("en" if "en" in lan.lower() else lan.split("-")[0])
        label = str(item.get("lan_doc") or lan).strip() or "字幕"
        tracks.append({
            "url": sub_url,
            "srclang": srclang,
            "label": label,
            "vtt": cues_to_vtt(cues),
            "cues": cues,
        })
    return tracks


def probe_bilibili_video(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    bvid, aid, page_num = parse_bilibili_url(url)
    if not bvid and not aid:
        raise ValueError("不是有效的 B 站视频链接")
    view = _fetch_bilibili_view(bvid, aid, cookies=cookies, proxy=proxy, timeout=timeout)
    resolved_bvid = str(view.get("bvid") or bvid or "")
    pages = list(view.get("pages") or [])
    part = pages[page_num - 1] if 1 <= page_num <= len(pages) else (pages[0] if pages else {})
    cid = int(part.get("cid") or view.get("cid") or 0)
    if not cid:
        raise ValueError("无法识别 B 站视频分 P 信息")
    duration = int(part.get("duration") or view.get("duration") or 0)
    referer = f"https://www.bilibili.com/video/{resolved_bvid}/" if resolved_bvid else url

    logged_in, is_vip, uname = check_bilibili_auth(cookies, proxy=proxy, timeout=min(timeout, 10.0))

    dash_data = _fetch_bilibili_playurl(
        resolved_bvid or None, aid, cid, qn=127, fnval=4048,
        cookies=cookies, referer=referer, proxy=proxy, timeout=timeout,
    )
    durl_data: dict[str, Any] | None = None
    try:
        durl_data = _fetch_bilibili_playurl(
            resolved_bvid or None, aid, cid, qn=80 if logged_in else 32, fnval=1,
            cookies=cookies, referer=referer, proxy=proxy, timeout=timeout,
        )
    except Exception:
        durl_data = None

    classified = classify_bilibili_qualities(
        dash_data,
        duration_sec=duration,
        logged_in=logged_in,
        is_vip=is_vip,
        durl_data=durl_data,
    )

    title = str(view.get("title") or resolved_bvid or "B站视频").strip()
    if len(pages) > 1 and part.get("part"):
        title = f"{title} - P{page_num} {part['part']}"
    poster = str(view.get("pic") or "")
    if poster.startswith("http://"):
        poster = "https://" + poster[len("http://"):]

    episode_info = extract_bilibili_episodes(view, current_bvid=resolved_bvid, current_page=page_num)

    return {
        "supported": True,
        "platform": "bilibili",
        "url": referer,
        "bvid": resolved_bvid,
        "aid": view.get("aid") or aid,
        "cid": cid,
        "page": page_num,
        "title": title,
        "description": str(view.get("desc") or "").strip(),
        "author": str((view.get("owner") or {}).get("name") or ""),
        "duration": duration,
        "durationText": format_duration(duration),
        "poster": poster,
        "loggedIn": logged_in,
        "isVip": is_vip,
        "username": uname,
        "ffmpegAvailable": has_ffmpeg(),
        **episode_info,
        **classified,
    }


def _is_http_url(candidate: str) -> bool:
    parsed = urllib.parse.urlsplit((candidate or "").strip())
    return parsed.scheme.lower() in ("http", "https") and bool(parsed.hostname)


def probe_html5_video(url: str, *, proxy: str = "", timeout: float = 15.0) -> dict[str, Any]:
    clean_url, _ = validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    url = clean_url
    proxy = clean_proxy
    if is_direct_video_url(url):
        name = Path(urllib.parse.urlsplit(url).path).name or "在线视频"
        ext = Path(name).suffix.lstrip(".").upper() or "MP4"
        return {
            "supported": True,
            "platform": "html5",
            "url": url,
            "title": name,
            "description": "",
            "author": "",
            "duration": 0,
            "durationText": "",
            "poster": "",
            "loggedIn": False,
            "isVip": False,
            "username": "",
            "ffmpegAvailable": has_ffmpeg(),
            "maxAvailableQn": 1,
            "maxLoginUnlockableQn": 1,
            "recommendedQn": 1,
            "qualities": [{
                "qn": 1,
                "label": f"原始视频 ({ext})",
                "shortLabel": ext,
                "width": 0,
                "height": 0,
                "fps": None,
                "codec": ext,
                "estimatedBytes": None,
                "estimatedSizeText": "",
                "access": "available",
                "accessLabel": _ACCESS_LABELS["available"],
                "hasAudio": True,
                "recommended": True,
                "src": url,
            }],
        }

    raw, content_type = _http_get_bytes(
        url,
        proxy=proxy,
        timeout=timeout,
        max_bytes=6 * 1024 * 1024,
        allowed_content_types=("text/html", "application/xhtml+xml", "text/plain"),
    )
    if not raw or ("html" not in content_type.lower() and b"<video" not in raw.lower()):
        return {"supported": False, "platform": "unknown", "url": url, "qualities": []}
    soup = BeautifulSoup(raw.decode("utf-8", "replace"), "html.parser")
    videos = soup.select("video")
    if not videos:
        return {"supported": False, "platform": "unknown", "url": url, "qualities": []}

    title_tag = soup.select_one("h1") or soup.title
    title = title_tag.get_text(" ", strip=True) if title_tag else url
    qualities: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    poster = ""

    for idx, video in enumerate(videos, 1):
        if not poster and video.get("poster"):
            cand_poster = urllib.parse.urljoin(url, str(video["poster"]).strip())
            if _is_http_url(cand_poster):
                poster = cand_poster
        sources: list[tuple[str, str]] = []
        if video.get("src"):
            sources.append((urllib.parse.urljoin(url, str(video["src"]).strip()), ""))
        for src_tag in video.select("source[src]"):
            sources.append((urllib.parse.urljoin(url, str(src_tag["src"]).strip()), str(src_tag.get("type") or "")))
        for src_url, mime in sources:
            if not src_url or not _is_http_url(src_url) or src_url in seen_urls:
                continue
            seen_urls.add(src_url)
            ext = Path(urllib.parse.urlsplit(src_url).path).suffix.lstrip(".").upper() or mime.split("/")[-1].upper() or "VIDEO"
            qn = len(qualities) + 1
            width = int(video.get("width") or 0) if str(video.get("width") or "").isdigit() else 0
            height = int(video.get("height") or 0) if str(video.get("height") or "").isdigit() else 0
            qualities.append({
                "qn": qn,
                "label": f"页面视频 #{idx} ({ext})" if len(videos) > 1 else f"页面视频 ({ext})",
                "shortLabel": ext,
                "width": width,
                "height": height,
                "fps": None,
                "codec": ext,
                "estimatedBytes": None,
                "estimatedSizeText": "",
                "access": "available",
                "accessLabel": _ACCESS_LABELS["available"],
                "hasAudio": True,
                "recommended": qn == 1,
                "src": src_url,
            })

    if not qualities:
        return {"supported": False, "platform": "unknown", "url": url, "qualities": []}

    return {
        "supported": True,
        "platform": "html5",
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
        "maxAvailableQn": 1,
        "maxLoginUnlockableQn": 1,
        "recommendedQn": 1,
        "qualities": qualities,
    }


def probe_video(
    url: str,
    *,
    cookies: dict[str, str] | None = None,
    proxy: str = "",
    timeout: float = 15.0,
) -> dict[str, Any]:
    cleaned = (url or "").strip()
    if not cleaned:
        raise ValueError("请提供有效的视频链接")
    cleaned, _ = validate_url(cleaned)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    if is_bilibili_video_url(cleaned):
        return probe_bilibili_video(cleaned, cookies=cookies, proxy=clean_proxy, timeout=timeout)
    return probe_html5_video(cleaned, proxy=clean_proxy, timeout=timeout)


def _cookies_list_to_dict(cookie_items: list[dict[str, Any]]) -> dict[str, str]:
    result: dict[str, str] = {}
    for item in cookie_items or []:
        name = str(item.get("name") or "").strip()
        value = str(item.get("value") or "")
        if name:
            result[name] = value
    return result


_CHROMIUM_EPOCH_OFFSET = 11644473600
_BILI_COOKIE_CACHE_FILE = ".bilibili-cookies.json"


def _read_cookie_cache_file(cache_path: Path, now: float) -> dict[str, str]:
    if not cache_path.is_file():
        return {}
    try:
        raw = json.loads(cache_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return {}
    if not isinstance(raw, dict):
        return {}
    cookies_obj = raw.get("cookies") if isinstance(raw.get("cookies"), dict) else raw
    expires_map = raw.get("expires") if isinstance(raw.get("expires"), dict) else {}
    out: dict[str, str] = {}
    for k, v in cookies_obj.items():
        name = str(k or "").strip()
        val = str(v or "")
        if not name or not val:
            continue
        exp = expires_map.get(name)
        if isinstance(exp, (int, float)) and exp > 0 and exp <= now:
            continue
        out[name] = val
    return out


def _read_chromium_bilibili_cookies(db_path: Path, now: float) -> dict[str, str]:
    if not db_path.is_file():
        return {}
    conn: sqlite3.Connection | None = None
    try:
        from .portable import sqlite_readonly_uri
        conn = sqlite3.connect(sqlite_readonly_uri(db_path), uri=True, timeout=0.5)
        rows = conn.execute(
            "SELECT name, value, expires_utc FROM cookies "
            "WHERE host_key = 'bilibili.com' OR host_key = '.bilibili.com' OR host_key LIKE '%.bilibili.com'"
        ).fetchall()
    except sqlite3.Error:
        return {}
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass
    out: dict[str, str] = {}
    for name, value, expires_utc in rows:
        key = str(name or "").strip()
        val = str(value or "")
        if not key or not val:
            continue
        if isinstance(expires_utc, (int, float)) and expires_utc > 0:
            unix_exp = (expires_utc / 1_000_000.0) - _CHROMIUM_EPOCH_OFFSET
            if unix_exp <= now:
                continue
        out[key] = val
    return out


def _save_bilibili_cookies_cache(
    profile_dir: Path | None,
    data_dir: Path,
    cookies: dict[str, str],
    *,
    cookie_items: list[dict[str, Any]] | None = None,
) -> None:
    if not cookies or not cookies.get("SESSDATA"):
        return
    expires_map: dict[str, float] = {}
    for item in cookie_items or []:
        name = str(item.get("name") or "").strip()
        exp = item.get("expires")
        if name and isinstance(exp, (int, float)) and exp > 0:
            expires_map[name] = float(exp)
    payload = json.dumps(
        {"updatedAt": time.time(), "cookies": cookies, "expires": expires_map},
        ensure_ascii=False,
    )
    targets: list[Path] = [data_dir / "browser-profiles" / _BILI_COOKIE_CACHE_FILE]
    if profile_dir is not None:
        targets.insert(0, profile_dir / _BILI_COOKIE_CACHE_FILE)
    for target in targets:
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_suffix(".tmp")
            fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, payload.encode("utf-8"))
            finally:
                os.close(fd)
            os.replace(tmp, target)
            try:
                os.chmod(target, 0o600)
            except OSError:
                pass
        except OSError:
            pass


def load_saved_bilibili_cookies(data_dir: Path, *, browser_profile: str = "") -> dict[str, str]:
    """Read-only lookup of existing Bilibili login cookies from persistent browser profiles.

    Never launches a browser or opens any window. Prefers cookies containing SESSDATA.
    """
    now = time.time()
    profiles_root = data_dir / "browser-profiles"
    candidate_dirs: list[Path] = []
    if browser_profile:
        try:
            explicit = Path(browser_profile).expanduser().resolve()
            if explicit.is_dir():
                candidate_dirs.append(explicit)
        except OSError:
            pass
    if profiles_root.is_dir():
        subdirs = [p for p in profiles_root.iterdir() if p.is_dir()]
        subdirs.sort(key=lambda p: p.stat().st_mtime if p.exists() else 0.0, reverse=True)
        for p in subdirs:
            if p not in candidate_dirs:
                candidate_dirs.append(p)

    fallback_cookies: dict[str, str] = {}

    # 1) Check explicit profile and per-profile caches + Chromium SQLite cookie stores
    for pdir in candidate_dirs:
        cached = _read_cookie_cache_file(pdir / _BILI_COOKIE_CACHE_FILE, now)
        if cached.get("SESSDATA"):
            return cached
        if cached and not fallback_cookies:
            fallback_cookies = cached
        for db_rel in (Path("Default") / "Cookies", Path("Cookies")):
            db_cookies = _read_chromium_bilibili_cookies(pdir / db_rel, now)
            if db_cookies.get("SESSDATA"):
                return db_cookies
            if db_cookies and not fallback_cookies:
                fallback_cookies = db_cookies

    # 2) Check shared browser-profiles cookie cache
    shared = _read_cookie_cache_file(profiles_root / _BILI_COOKIE_CACHE_FILE, now)
    if shared.get("SESSDATA"):
        return shared
    if shared and not fallback_cookies:
        fallback_cookies = shared

    return fallback_cookies


def _parse_content_range_total(header_value: str | None) -> int:
    if not header_value:
        return 0
    _, sep, total_str = header_value.partition("/")
    if not sep:
        return 0
    total_str = total_str.strip()
    return int(total_str) if total_str.isdigit() else 0


def _stream_download(
    url: str,
    dest: Path,
    *,
    cookies: dict[str, str] | None,
    referer: str,
    proxy: str,
    timeout: float,
    cancel_event: threading.Event,
    on_progress: Callable[[int, int], None] | None = None,
    retries: int = 3,
    retry_backoff: float = 0.8,
    extra_headers: dict[str, str] | None = None,
    max_bytes: int | None = None,
    min_free_bytes: int | None = None,
) -> int:
    url, _ = validate_url(url)
    clean_proxy = validate_proxy_url(proxy) if proxy else ""
    size_limit = get_max_media_download_bytes() if max_bytes is None else max(1, int(max_bytes))
    check_disk_space_for_download(dest.parent, 0, min_free_bytes=min_free_bytes)

    base_headers = {"User-Agent": USER_AGENT, "Referer": referer}
    if extra_headers:
        for k, v in extra_headers.items():
            if k and v:
                base_headers[k] = v
    cookie_str = _cookie_header(cookies)
    if cookie_str:
        base_headers["Cookie"] = cookie_str
    opener = _build_opener(clean_proxy)
    read_timeout = min(max(float(timeout), 15.0), 60.0)
    max_retries = max(0, int(retries))

    written = 0
    expected_total = 0
    last_disk_check = 0
    disk_check_interval = 16 * 1024 * 1024

    for attempt in range(max_retries + 1):
        if cancel_event.is_set():
            raise ImportInterrupted("导入已取消")
        headers = dict(base_headers)
        if written > 0:
            headers["Range"] = f"bytes={written}-"
        req = urllib.request.Request(url, headers=headers)
        try:
            with opener.open(req, timeout=read_timeout) as resp:
                status = getattr(resp, "status", 200)
                if status == 206:
                    content_range = resp.headers.get("Content-Range", "")
                    if not content_range.startswith(f"bytes {written}-"):
                        raise OSError("断点续传偏移不匹配")
                    mode = "ab" if written else "wb"
                    cr_total = _parse_content_range_total(content_range)
                    if not cr_total or (expected_total and cr_total != expected_total):
                        raise OSError("分段下载总长度不匹配")
                    expected_total = cr_total
                else:
                    mode = "wb"
                    written = 0
                    raw_cl = (resp.headers.get("Content-Length") or "").strip()
                    cl = int(raw_cl) if raw_cl.isdigit() else 0
                    expected_total = cl if cl > 0 else 0

                if expected_total > size_limit:
                    limit_label = format_size(size_limit) or f"{size_limit} B"
                    raise ValueError(f"媒体文件超过单文件体积上限（{limit_label}），已中止下载")
                check_disk_space_for_download(
                    dest.parent,
                    max(0, expected_total - written),
                    min_free_bytes=min_free_bytes,
                )

                with open(dest, mode) as fh:
                    while True:
                        if cancel_event.is_set():
                            raise ImportInterrupted("导入已取消")
                        chunk = resp.read(256 * 1024)
                        if not chunk:
                            break
                        if written + len(chunk) > size_limit:
                            fh.close()
                            dest.unlink(missing_ok=True)
                            limit_label = format_size(size_limit) or f"{size_limit} B"
                            raise ValueError(f"媒体文件超过单文件体积上限（{limit_label}），已中止下载")
                        fh.write(chunk)
                        written += len(chunk)
                        if written - last_disk_check >= disk_check_interval:
                            last_disk_check = written
                            try:
                                check_disk_space_for_download(dest.parent, 0, min_free_bytes=min_free_bytes)
                            except ValueError:
                                fh.close()
                                dest.unlink(missing_ok=True)
                                raise
                        if on_progress:
                            on_progress(written, expected_total)

            if written == 0 or (expected_total and written > expected_total):
                raise ValueError("下载流为空或长度不匹配")
            if expected_total > 0 and written < expected_total:
                raise http.client.IncompleteRead(b"", expected_total - written)
            return written
        except (ImportInterrupted, ValueError):
            dest.unlink(missing_ok=True)
            raise
        except urllib.error.HTTPError as exc:
            if exc.code == 416 and written > 0 and expected_total > 0 and written == expected_total:
                return written
            retryable = exc.code in {408, 429} or exc.code >= 500
            if not retryable or attempt >= max_retries:
                dest.unlink(missing_ok=True)
                raise
        except (TimeoutError, socket.timeout, ConnectionError, urllib.error.URLError, http.client.HTTPException, OSError):
            if attempt >= max_retries:
                dest.unlink(missing_ok=True)
                raise

        delay = max(0.05, float(retry_backoff)) * (attempt + 1)
        if cancel_event.wait(delay):
            dest.unlink(missing_ok=True)
            raise ImportInterrupted("导入已取消")

    return written


def _mux_video_audio(
    video_path: Path,
    audio_path: Path,
    output_path: Path,
    *,
    cancel_event: threading.Event | None = None,
    timeout: float = 300.0,
) -> bool:
    ffmpeg = ffmpeg_executable()
    if not ffmpeg:
        return False
    proc = subprocess.Popen(
        [
            ffmpeg, "-y",
            "-i", str(video_path),
            "-i", str(audio_path),
            "-c:v", "copy",
            "-c:a", "copy",
            "-movflags", "+faststart",
            str(output_path),
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + max(1.0, timeout)

    def _stop_proc() -> None:
        if proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                proc.wait(timeout=2)
            except Exception:
                pass

    try:
        while proc.poll() is None:
            if cancel_event is not None and cancel_event.is_set():
                _stop_proc()
                raise ImportInterrupted("导入已取消")
            if time.monotonic() >= deadline:
                _stop_proc()
                return False
            if cancel_event is not None:
                cancel_event.wait(0.2)
            else:
                time.sleep(0.2)
        return proc.returncode == 0 and output_path.is_file() and output_path.stat().st_size > 0
    except BaseException:
        _stop_proc()
        raise


class BilibiliVideoImporter:
    """Downloads a Bilibili video offline with CSDN-aligned login guidance for high quality."""

    LOGIN_URL = "https://passport.bilibili.com/login"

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
        confirm_event: threading.Event | None = None,
        skip_event: threading.Event | None = None,
        browser_factory=None,
        selected_episodes: list[str] | tuple[str, ...] | None = None,
    ):
        self.source = source
        self.output_root = output_root
        self.folder = output_root / source.id
        self.progress = progress
        self.cancel_event = cancel_event
        self.store = store
        self.progress_lock = progress_lock
        self.on_progress = on_progress
        self.confirm_event = confirm_event
        self.skip_event = skip_event
        self._browser_factory = browser_factory
        raw_selected = selected_episodes if selected_episodes is not None else source.selectedEpisodes
        self.selected_episodes: tuple[str, ...] = tuple(str(x).strip() for x in (raw_selected or ()) if str(x).strip())
        self._episodes_explicitly_empty: bool = (
            selected_episodes is not None and len(self.selected_episodes) == 0
        )

    def _check_cancelled(self) -> None:
        if self.cancel_event.is_set():
            raise ImportInterrupted("导入已取消")

    def _set_status(
        self,
        status: str,
        message: str,
        percent: int | None = None,
        *,
        action_hint: str | None = None,
    ) -> None:
        with self.progress_lock:
            self._check_cancelled()
            self.progress.status = status
            self.progress.message = message
            self.progress.action_hint = action_hint
            if status == "waiting_login":
                self.progress.resume_browser = True
            if percent is not None:
                self.progress.progress = max(0, min(100, percent))
            self.store.save(self.progress)
            if self.on_progress:
                self.on_progress(self.progress)

    def _open_browser(self, *, interactive: bool) -> BrowserSession:
        if self._browser_factory is not None:
            return self._browser_factory(interactive=interactive)
        profile = browser_profile(self.source, self.store.path.parent)
        return BrowserSession(
            str(profile),
            self.source.timeout,
            self.cancel_event,
            lambda st, msg: self._set_status(st, msg),
            proxy=self.source.proxy,
            interactive=interactive,
            confirm_event=self.confirm_event,
            skip_event=self.skip_event,
        )

    def _wait_for_login_decision(
        self,
        browser: BrowserSession,
        target_url: str,
        decision: dict[str, Any],
    ) -> str:
        """Wait for user to confirm login ('confirm') or downgrade ('fallback')."""
        browser.open_url(target_url)
        self._set_status(
            "waiting_login",
            decision["message"],
            percent=10,
            action_hint=decision.get("actionHint") or "video_quality_login",
        )
        deadline = time.monotonic() + BrowserSession.LOGIN_TIMEOUT
        while True:
            self._check_cancelled()
            if getattr(browser, "is_closed", None) and browser.is_closed():
                raise BrowserSessionError("导入浏览器已关闭，请重试导入")
            if self.skip_event is not None and self.skip_event.is_set():
                self.skip_event.clear()
                return "fallback"
            if self.confirm_event is not None and self.confirm_event.is_set():
                self.confirm_event.clear()
                return "confirm"
            if time.monotonic() >= deadline:
                raise BrowserSessionError("等待 B 站登录确认超时，请重试导入或选择免登录画质")
            self.cancel_event.wait(0.25)

    def _resolve_probe_and_quality(self) -> tuple[dict[str, Any], int, dict[str, str]]:
        requested_qn = parse_quality_preference(self.source.videoQuality)
        cookies: dict[str, str] = load_saved_bilibili_cookies(
            self.store.path.parent,
            browser_profile=self.source.browserProfile,
        )
        browser: BrowserSession | None = None
        try:
            self._set_status("running", "正在探测 B 站视频清晰度与权限…", 5)
            probe = probe_bilibili_video(
                self.source.homepage,
                cookies=cookies or None,
                proxy=self.source.proxy,
                timeout=self.source.timeout,
            )
            decision = evaluate_quality_decision(probe, requested_qn)
            if decision["action"] == "download":
                return probe, int(decision["targetQn"]), cookies

            if self.source.importMode == "direct":
                # Direct mode cannot open an interactive browser; gracefully downgrade with diagnostic.
                fallback_qn = int(decision.get("fallbackQn") or probe["maxAvailableQn"])
                self.store.add_diagnostic(
                    self.progress.task_id,
                    "warning",
                    "video_quality_downgraded",
                    f"直接请求模式无法登录，已降级为当前最高可用画质 (qn={fallback_qn})",
                    {"requestedQn": requested_qn, "fallbackQn": fallback_qn},
                )
                return probe, fallback_qn, cookies

            # Open persistent muted browser to reuse existing login cookies first.
            browser = self._open_browser(interactive=True)
            cookie_items = browser.get_cookies(["https://www.bilibili.com", "https://api.bilibili.com"])
            cookies = _cookies_list_to_dict(cookie_items)
            if cookies.get("SESSDATA"):
                _save_bilibili_cookies_cache(
                    getattr(browser, "profile", None),
                    self.store.path.parent,
                    cookies,
                    cookie_items=cookie_items,
                )
                self._set_status("running", "已读取已保存的 B 站登录会话，正在复检清晰度…", 8)
                probe = probe_bilibili_video(
                    self.source.homepage,
                    cookies=cookies,
                    proxy=self.source.proxy,
                    timeout=self.source.timeout,
                )
                decision = evaluate_quality_decision(probe, requested_qn)
                if decision["action"] == "download":
                    return probe, int(decision["targetQn"]), cookies

            # Interactive login / VIP downgrade loop (CSDN-aligned manual confirmation)
            while decision["action"] in {"need_login", "need_vip_or_downgrade"}:
                login_target = self.LOGIN_URL if not probe.get("loggedIn") else self.source.homepage
                choice = self._wait_for_login_decision(browser, login_target, decision)
                if choice == "fallback":
                    fallback_qn = int(decision.get("fallbackQn") or probe["maxAvailableQn"])
                    self._set_status("running", f"已切换为当前最高可用画质，准备下载…", 12)
                    return probe, fallback_qn, cookies

                self._set_status("running", "正在复检 B 站登录态与可用清晰度…", 12)
                cookie_items = browser.get_cookies(["https://www.bilibili.com", "https://api.bilibili.com"])
                cookies = _cookies_list_to_dict(cookie_items)
                if cookies.get("SESSDATA"):
                    _save_bilibili_cookies_cache(
                        getattr(browser, "profile", None),
                        self.store.path.parent,
                        cookies,
                        cookie_items=cookie_items,
                    )
                probe = probe_bilibili_video(
                    self.source.homepage,
                    cookies=cookies,
                    proxy=self.source.proxy,
                    timeout=self.source.timeout,
                )
                decision = evaluate_quality_decision(probe, requested_qn)

            return probe, int(decision["targetQn"]), cookies
        finally:
            if browser is not None:
                browser.close()

    def _download_media(
        self,
        probe: dict[str, Any],
        target_qn: int,
        cookies: dict[str, str],
        *,
        progress_range: tuple[int, int] = (15, 92),
        episode_prefix: str = "",
    ) -> tuple[Path, dict[str, Any], bool, bool]:
        bvid = probe.get("bvid") or None
        aid = probe.get("aid") or None
        cid = int(probe["cid"])
        referer = str(probe.get("url") or self.source.homepage)
        p_start, p_end = progress_range
        p_span = max(1, p_end - p_start)

        self._set_status("running", f"{episode_prefix}正在获取视频流地址…", p_start)
        dash_data = _fetch_bilibili_playurl(
            bvid, aid, cid, qn=target_qn, fnval=4048,
            cookies=cookies, referer=referer, proxy=self.source.proxy, timeout=self.source.timeout,
        )
        durl_data: dict[str, Any] | None = None
        try:
            durl_data = _fetch_bilibili_playurl(
                bvid, aid, cid, qn=target_qn, fnval=1,
                cookies=cookies, referer=referer, proxy=self.source.proxy, timeout=self.source.timeout,
            )
        except Exception:
            durl_data = None

        dash = dash_data.get("dash") or {}
        dash_videos = list(dash.get("video") or [])
        dash_audios = list(dash.get("audio") or [])
        durl_list = list((durl_data or {}).get("durl") or [])
        durl_qn = int((durl_data or {}).get("quality") or 0)

        chosen_meta = next((q for q in probe.get("qualities") or [] if int(q["qn"]) == target_qn), None) or {}
        label = str(chosen_meta.get("label") or f"QN {target_qn}")

        # Prefer progressive durl MP4 if it matches target_qn (or if ffmpeg is absent and durl matches/exceeds).
        use_durl = bool(durl_list and (durl_qn == target_qn or (not dash_videos)))
        tmp_dir = Path(tempfile.mkdtemp(prefix="ll-video-"))
        try:
            size_limit = get_max_media_download_bytes()
            check_disk_space_for_download(tmp_dir)
            check_disk_space_for_download(self.folder)

            def report_progress(done: int, total: int) -> None:
                if total > 0:
                    pct = p_start + int(min(1.0, done / total) * (p_span * 0.85))
                    self._set_status(
                        "running",
                        f"{episode_prefix}正在离线下载「{label}」({format_size(done)} / {format_size(total)})…",
                        pct,
                    )

            out_file = tmp_dir / "final.mp4"
            has_audio = False

            if use_durl:
                stream_url = str(durl_list[0].get("url") or "")
                self._set_status("running", f"{episode_prefix}正在下载完整音视频「{label}」…", p_start + 1)
                _stream_download(
                    stream_url, out_file, cookies=cookies, referer=referer,
                    proxy=self.source.proxy, timeout=self.source.timeout,
                    cancel_event=self.cancel_event, on_progress=report_progress,
                    retries=max(2, int(self.source.retries)),
                    max_bytes=size_limit,
                )
                has_audio = True
            else:
                v_stream = _pick_best_dash_stream(dash_videos, target_qn)
                if v_stream is None and dash_videos:
                    # Pick highest available DASH stream if exact qn wasn't returned.
                    v_stream = max(dash_videos, key=lambda s: int(s.get("id") or 0))
                if v_stream is None:
                    raise RuntimeError("未能获取到可下载的视频流，请稍后重试")

                video_url = str(v_stream.get("baseUrl") or v_stream.get("base_url") or "")
                video_tmp = tmp_dir / "video.m4s"
                self._set_status("running", f"{episode_prefix}正在离线下载视频轨「{label}」…", p_start + 1)
                video_bytes = _stream_download(
                    video_url, video_tmp, cookies=cookies, referer=referer,
                    proxy=self.source.proxy, timeout=self.source.timeout,
                    cancel_event=self.cancel_event, on_progress=report_progress,
                    retries=max(2, int(self.source.retries)),
                    max_bytes=size_limit,
                )

                if dash_audios and has_ffmpeg():
                    remaining_bytes = size_limit - video_bytes
                    if remaining_bytes <= 0:
                        limit_label = format_size(size_limit) or f"{size_limit} B"
                        raise ValueError(f"音视频合流体积超过单文件上限（{limit_label}），已中止下载")
                    a_stream = max(dash_audios, key=lambda a: int(a.get("bandwidth") or 0))
                    audio_url = str(a_stream.get("baseUrl") or a_stream.get("base_url") or "")
                    audio_tmp = tmp_dir / "audio.m4s"
                    self._set_status("running", f"{episode_prefix}正在下载音频轨并封装为本地 MP4…", p_start + int(p_span * 0.9))
                    audio_bytes = _stream_download(
                        audio_url, audio_tmp, cookies=cookies, referer=referer,
                        proxy=self.source.proxy, timeout=self.source.timeout,
                        cancel_event=self.cancel_event,
                        retries=max(2, int(self.source.retries)),
                        max_bytes=remaining_bytes,
                    )
                    combined_bytes = video_bytes + audio_bytes
                    check_disk_space_for_download(tmp_dir, combined_bytes)
                    check_disk_space_for_download(self.folder, combined_bytes)
                    if _mux_video_audio(video_tmp, audio_tmp, out_file, cancel_event=self.cancel_event):
                        has_audio = True
                    else:
                        shutil.copy2(video_tmp, out_file)
                        has_audio = False
                else:
                    check_disk_space_for_download(self.folder, video_bytes)
                    shutil.copy2(video_tmp, out_file)
                    has_audio = False

            if out_file.is_file() and out_file.stat().st_size > size_limit:
                limit_label = format_size(size_limit) or f"{size_limit} B"
                raise ValueError(f"媒体文件超过单文件体积上限（{limit_label}），已中止保存")
            check_disk_space_for_download(self.folder, out_file.stat().st_size if out_file.is_file() else 0)

            asset_key = f"{referer}#cid={cid}&qn={target_qn}"
            asset_rel = f"assets/{identifier(asset_key)}.mp4"
            dest_path = self.folder / asset_rel
            existed_before = dest_path.is_file()
            size, checksum = publish_file(dest_path, out_file, self._check_cancelled)
            self.store.save_assets(
                self.progress.task_id,
                self.source.id,
                [{
                    "id": identifier(asset_key),
                    "original_url": referer,
                    "local_path": asset_rel,
                    "content_type": "video/mp4",
                    "size": size,
                    "checksum": checksum,
                }],
            )
            return Path(asset_rel), chosen_meta, has_audio, not existed_before
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def _download_poster(self, poster_url: str, referer: str) -> tuple[str, str, bool]:
        if not poster_url:
            return "", "", False
        try:
            data, content_type = _http_get_bytes(
                poster_url,
                referer=referer,
                proxy=self.source.proxy,
                timeout=min(self.source.timeout, 15.0),
                max_bytes=10 * 1024 * 1024,
                allowed_content_types=("image/",),
            )
            if not data:
                return "", "", False
            ext = mimetypes.guess_extension(content_type.split(";")[0].strip()) or Path(urllib.parse.urlsplit(poster_url).path).suffix or ".jpg"
            if ext == ".jpe":
                ext = ".jpg"
            rel = f"assets/{identifier(poster_url)}{ext}"
            dest_path = self.folder / rel
            existed_before = dest_path.is_file()
            publish(dest_path, data)
            self.store.save_assets(
                self.progress.task_id,
                self.source.id,
                [{
                    "id": identifier(poster_url),
                    "original_url": poster_url,
                    "local_path": rel,
                    "content_type": content_type.split(";")[0].strip() or "image/jpeg",
                    "size": len(data),
                    "checksum": hashlib.sha256(data).hexdigest(),
                }],
            )
            return "../" + rel, rel, not existed_before
        except Exception:
            return "", "", False

    def _extract_local_poster(self, asset_rel: Path) -> tuple[str, str, bool]:
        video_path = self.folder / asset_rel
        if not video_path.is_file():
            return "", "", False
        poster_rel = f"assets/{asset_rel.stem}-poster.jpg"
        dest_path = self.folder / poster_rel
        existed_before = dest_path.is_file()
        if not existed_before and not _extract_video_poster_ffmpeg(video_path, dest_path):
            return "", "", False
        if not dest_path.is_file() or dest_path.stat().st_size == 0:
            return "", "", False
        data = dest_path.read_bytes()
        self.store.save_assets(
            self.progress.task_id,
            self.source.id,
            [{
                "id": identifier(poster_rel),
                "original_url": f"poster://{asset_rel.as_posix()}",
                "local_path": poster_rel,
                "content_type": "image/jpeg",
                "size": len(data),
                "checksum": hashlib.sha256(data).hexdigest(),
            }],
        )
        return "../" + poster_rel, poster_rel, not existed_before

    def _download_subtitles(
        self,
        ep_probe: dict[str, Any],
        cookies: dict[str, str],
    ) -> tuple[list[dict[str, str]], list[str]]:
        """Auto-fetch Bilibili CC/AI subtitles and persist normalized .vtt files under assets/."""
        bvid = ep_probe.get("bvid") or None
        aid = ep_probe.get("aid") or None
        cid = int(ep_probe.get("cid") or 0)
        referer = str(ep_probe.get("url") or self.source.homepage)
        raw_tracks = _fetch_bilibili_subtitles(
            bvid, aid, cid, cookies=cookies, referer=referer,
            proxy=self.source.proxy, timeout=min(self.source.timeout, 12.0),
        )
        saved_tracks: list[dict[str, str]] = []
        created_rels: list[str] = []
        for idx, track in enumerate(raw_tracks):
            vtt_bytes = str(track["vtt"]).encode("utf-8")
            checksum = hashlib.sha256(vtt_bytes).hexdigest()
            asset_key = f"{referer}#cid={cid}&sub={track['srclang']}&{checksum[:12]}"
            rel = f"assets/{identifier(asset_key)}.vtt"
            dest_path = self.folder / rel
            existed_before = dest_path.is_file()
            publish(dest_path, vtt_bytes)
            self.store.save_assets(
                self.progress.task_id,
                self.source.id,
                [{
                    "id": identifier(asset_key),
                    "original_url": track["url"],
                    "local_path": rel,
                    "content_type": "text/vtt",
                    "size": len(vtt_bytes),
                    "checksum": checksum,
                }],
            )
            if not existed_before:
                created_rels.append(rel)
            saved_tracks.append({
                "src": f"../{rel}",
                "relPath": rel,
                "srclang": str(track["srclang"]),
                "label": str(track["label"]),
                "default": "true" if idx == 0 else "false",
            })
        return saved_tracks, created_rels

    def _select_episodes(self, probe: dict[str, Any]) -> list[dict[str, Any]]:
        """Resolve which episodes to import, preserving user selection order."""
        episodes = list(probe.get("episodes") or [])
        if self._episodes_explicitly_empty and len(episodes) > 1:
            raise ValueError("请至少选择一集")
        if not episodes or not self.selected_episodes:
            return []
        by_id = {str(ep.get("id") or ""): ep for ep in episodes}
        by_index = {str(ep.get("index") or ""): ep for ep in episodes}
        by_page = {f"p{ep.get('page')}": ep for ep in episodes if ep.get("page")}
        by_url = {str(ep.get("url") or ""): ep for ep in episodes}

        picked: list[dict[str, Any]] = []
        seen_ids: set[str] = set()
        for raw in self.selected_episodes:
            token = raw.strip()
            ep = (
                by_id.get(token)
                or by_index.get(token)
                or by_page.get(token.lower())
                or by_url.get(token)
            )
            if ep is None:
                continue
            ep_id = str(ep.get("id") or ep.get("url") or ep.get("index"))
            if ep_id not in seen_ids:
                seen_ids.add(ep_id)
                picked.append(ep)
        if not picked and len(episodes) > 1:
            raise ValueError("未匹配到任何有效分集，请至少选择一集")
        return picked

    def _rollback_created_assets(
        self,
        created_assets: list[str],
        created_snapshot_files: list[Path] | None = None,
    ) -> None:
        for snap_path in created_snapshot_files or []:
            try:
                snap_path.unlink(missing_ok=True)
            except OSError:
                pass
        if not created_assets:
            return
        to_remove: list[str] = []
        versions_dir = self.folder / "versions"
        for rel in created_assets:
            referenced = False
            if versions_dir.is_dir():
                for html_file in versions_dir.rglob("*.html"):
                    try:
                        if rel in html_file.read_text(encoding="utf-8", errors="ignore"):
                            referenced = True
                            break
                    except OSError:
                        pass
            if not referenced:
                to_remove.append(rel)
                try:
                    (self.folder / rel).unlink(missing_ok=True)
                except OSError:
                    pass
        if to_remove:
            try:
                self.store.delete_assets_by_paths(self.source.id, to_remove)
            except Exception:
                pass

    def _build_video_html(
        self,
        *,
        title: str,
        asset_rel: Path,
        chosen_meta: dict[str, Any],
        has_audio: bool,
        poster_src: str,
        duration_text: str,
        description: str,
        author: str,
        source_url: str,
        subtitle_tracks: list[dict[str, str]],
    ) -> str:
        width = int(chosen_meta.get("width") or 0)
        height = int(chosen_meta.get("height") or 0)
        res_text = f"{width} × {height}" if width and height else ""
        quality_label = str(chosen_meta.get("label") or "")
        audio_text = "完整音视频轨" if has_audio else "本地纯视频轨 · 无音频"
        meta_parts = [p for p in [quality_label, res_text, audio_text, duration_text] if p]

        video_attrs = [
            'controls=""',
            'playsinline=""',
            'preload="metadata"',
            f'src="../{asset_rel.as_posix()}"',
            f'data-has-audio="{"true" if has_audio else "false"}"',
        ]
        if not has_audio:
            video_attrs.append('muted=""')
        if poster_src:
            video_attrs.append(f'poster="{html_lib.escape(poster_src, quote=True)}"')
        if quality_label:
            video_attrs.append(f'data-quality-label="{html_lib.escape(quality_label, quote=True)}"')

        track_tags: list[str] = []
        for track in subtitle_tracks:
            default_attr = ' default=""' if track.get("default") == "true" else ""
            track_tags.append(
                f'<track kind="subtitles" src="{html_lib.escape(track["src"], quote=True)}" '
                f'srclang="{html_lib.escape(track["srclang"], quote=True)}" '
                f'label="{html_lib.escape(track["label"], quote=True)}"{default_attr} />'
            )

        desc_html = f"<p>{html_lib.escape(description)}</p>" if description else ""
        author_line = f"UP 主：{html_lib.escape(author)} · " if author else ""
        source_link = html_lib.escape(source_url, quote=True)

        return (
            f"<h1>{html_lib.escape(title)}</h1>"
            f'<figure class="ll-video-figure">'
            f"<video {' '.join(video_attrs)}>{''.join(track_tags)}</video>"
            f"<figcaption>{html_lib.escape(' · '.join(meta_parts))}</figcaption>"
            f"</figure>"
            f"{desc_html}"
            f'<p>{author_line}原始链接：<a href="{source_link}" target="_blank" rel="noopener noreferrer">{source_link}</a></p>'
        )

    def run(self) -> dict[str, Any]:
        created_assets: list[str] = []
        created_snapshot_files: list[Path] = []
        committed = False
        try:
            probe, target_qn, cookies = self._resolve_probe_and_quality()
            selected_eps = self._select_episodes(probe)

            # Build normalized episode targets (single video or multi-episode batch)
            targets: list[dict[str, Any]] = []
            if selected_eps:
                for ep in selected_eps:
                    ep_title = str(ep.get("title") or f"第 {ep.get('index', 1)} 集").strip()
                    if probe.get("isMultiPart") and ep.get("page"):
                        ep_title = f"P{ep['page']} {ep_title}" if not ep_title.startswith(f"P{ep['page']}") else ep_title
                    targets.append({
                        "bvid": ep.get("bvid") or probe.get("bvid"),
                        "aid": ep.get("aid") or probe.get("aid"),
                        "cid": int(ep.get("cid") or 0),
                        "page": int(ep.get("page") or 1),
                        "url": str(ep.get("url") or probe.get("url") or self.source.homepage),
                        "title": ep_title,
                        "duration": int(ep.get("duration") or 0),
                        "durationText": str(ep.get("durationText") or format_duration(ep.get("duration") or 0)),
                        "poster": str(ep.get("poster") or probe.get("poster") or ""),
                        "description": str(probe.get("description") or ""),
                        "author": str(probe.get("author") or ""),
                        "qualities": probe.get("qualities") or [],
                    })
            else:
                targets.append({
                    "bvid": probe.get("bvid"),
                    "aid": probe.get("aid"),
                    "cid": int(probe.get("cid") or 0),
                    "page": int(probe.get("page") or 1),
                    "url": str(probe.get("url") or self.source.homepage),
                    "title": str(probe.get("title") or self.source.name or "B站视频"),
                    "duration": int(probe.get("duration") or 0),
                    "durationText": str(probe.get("durationText") or ""),
                    "poster": str(probe.get("poster") or ""),
                    "description": str(probe.get("description") or ""),
                    "author": str(probe.get("author") or ""),
                    "qualities": probe.get("qualities") or [],
                })

            from .adapters import GenericHtmlAdapter, DiscoveredPage
            from .fetching import PageFetcher

            total_eps = len(targets)
            records: list[dict[str, Any]] = []
            poster_cache: dict[str, tuple[str, str]] = {}

            with PageFetcher(self.source, self.store.path.parent, self.cancel_event, lambda *_: None) as fetcher:
                snapshots = PageSnapshots(self.folder, self.progress.task_id, self.store, fetcher, GenericHtmlAdapter())

                for idx, ep_target in enumerate(targets):
                    self._check_cancelled()
                    ep_num = idx + 1
                    ep_title = str(ep_target["title"])
                    ep_prefix = f"正在导入第 {ep_num}/{total_eps} 集：{ep_title} · " if total_eps > 1 else ""
                    slice_start = 15 + int((idx / total_eps) * 80)
                    slice_end = 15 + int(((idx + 1) / total_eps) * 80)

                    # Resolve cid lazily if missing on a collection episode
                    if not ep_target["cid"] and (ep_target.get("bvid") or ep_target.get("aid")):
                        ep_view = _fetch_bilibili_view(
                            ep_target.get("bvid"),
                            ep_target.get("aid"),
                            cookies=cookies,
                            proxy=self.source.proxy,
                            timeout=self.source.timeout,
                        )
                        ep_pages = list(ep_view.get("pages") or [])
                        ep_p = int(ep_target.get("page") or 1)
                        ep_part = ep_pages[ep_p - 1] if 1 <= ep_p <= len(ep_pages) else (ep_pages[0] if ep_pages else {})
                        ep_target["cid"] = int(ep_part.get("cid") or ep_view.get("cid") or 0)
                        if not ep_target["description"]:
                            ep_target["description"] = str(ep_view.get("desc") or "").strip()

                    if total_eps > 1:
                        self._set_status("running", f"正在导入第 {ep_num}/{total_eps} 集：{ep_title}", slice_start)

                    asset_rel, chosen_meta, has_audio, video_created = self._download_media(
                        ep_target,
                        target_qn,
                        cookies,
                        progress_range=(slice_start, max(slice_start + 1, slice_end - 2)),
                        episode_prefix=ep_prefix,
                    )
                    if video_created:
                        created_assets.append(asset_rel.as_posix())

                    poster_url = str(ep_target.get("poster") or "")
                    if poster_url and poster_url in poster_cache:
                        poster_src, poster_rel = poster_cache[poster_url]
                    else:
                        poster_src, poster_rel, poster_created = self._download_poster(poster_url, ep_target["url"])
                        if poster_created and poster_rel:
                            created_assets.append(poster_rel)
                        if poster_url and poster_rel:
                            poster_cache[poster_url] = (poster_src, poster_rel)

                    if not poster_src:
                        poster_src, poster_rel, poster_created = self._extract_local_poster(asset_rel)
                        if poster_created and poster_rel:
                            created_assets.append(poster_rel)

                    subtitle_tracks, sub_created = self._download_subtitles(ep_target, cookies)
                    if sub_created:
                        created_assets.extend(sub_created)

                    body_html = self._build_video_html(
                        title=ep_title,
                        asset_rel=asset_rel,
                        chosen_meta=chosen_meta,
                        has_audio=has_audio,
                        poster_src=poster_src,
                        duration_text=str(ep_target.get("durationText") or ""),
                        description=str(ep_target.get("description") or ""),
                        author=str(ep_target.get("author") or ""),
                        source_url=str(ep_target["url"]),
                        subtitle_tracks=subtitle_tracks,
                    )

                    item = DiscoveredPage(
                        title=ep_title,
                        url=str(ep_target["url"]),
                        parent_url=None,
                        page_type="article",
                        order=idx,
                    )
                    record = snapshots.record(idx, item.url, item)
                    encoded_body = body_html.encode("utf-8")
                    body_checksum = hashlib.sha256(encoded_body).hexdigest()
                    from .portable import short_version_hash
                    archive_file = self.folder / f"versions/{record['id']}/{short_version_hash(body_checksum)}.html"
                    archive_existed = archive_file.is_file()
                    snap_file_before = self.folder / record["local_path"]
                    snap_existed = snap_file_before.is_file()
                    local_refs = [asset_rel.as_posix()]
                    if poster_rel:
                        local_refs.append(poster_rel)
                    for track in subtitle_tracks:
                        if track.get("relPath"):
                            local_refs.append(track["relPath"])
                    snapshots.save(record, encoded_body, asset_refs=local_refs)
                    snap_file_after = self.folder / record["local_path"]
                    if not snap_existed or snap_file_after != snap_file_before:
                        created_snapshot_files.append(snap_file_after)
                    if not archive_existed:
                        created_snapshot_files.append(archive_file)
                    records.append(record)

                self._set_status("running", f"正在生成本地视频章节（共 {total_eps} 集）…", 96)
                manifest = snapshots.manifest(records, self.progress.attempt)
                with snapshots.stage_manifest(manifest) as commit:
                    with self.progress_lock:
                        self._check_cancelled()
                        commit()
                        committed = True
                        self.progress.progress = 100
                        self.progress.action_hint = None
                snapshots.update_legacy_paths(records)
                return manifest
        except BaseException:
            if not committed:
                self._rollback_created_assets(created_assets, created_snapshot_files)
            raise
