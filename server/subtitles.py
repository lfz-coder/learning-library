"""Subtitle parsing (SRT / WebVTT / Bilibili JSON), WebVTT normalization, and HTML <track> helpers."""
from __future__ import annotations

import html as html_lib
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from bs4 import BeautifulSoup

_TIME_RE = re.compile(
    r"(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?"
)
_ARROW_RE = re.compile(r"\s*-->\s*")
_TAG_RE = re.compile(r"<[^>]+>")
_ASS_OVERRIDE_RE = re.compile(r"\{\\[^}]*\}")
_WS_INLINE_RE = re.compile(r"[ \t]+")
_REL_ASSET_RE = re.compile(r"(?:\.\./|\./|/)?(assets/[^\s\"'<>()#?]+)")


def parse_timestamp(raw: str) -> float | None:
    """Parse ``HH:MM:SS.mmm`` / ``HH:MM:SS,mmm`` / ``MM:SS.mmm`` into seconds."""
    match = _TIME_RE.search((raw or "").strip())
    if not match:
        return None
    hours_s, mins_s, secs_s, ms_s = match.groups()
    hours = int(hours_s) if hours_s is not None else 0
    mins = int(mins_s)
    secs = int(secs_s)
    ms = int((ms_s or "0").ljust(3, "0")[:3])
    return round(hours * 3600 + mins * 60 + secs + ms / 1000.0, 3)


def format_vtt_timestamp(seconds: float) -> str:
    """Format seconds as ``HH:MM:SS.mmm`` for WebVTT."""
    safe = max(0.0, float(seconds))
    total_ms = int(round(safe * 1000))
    ms = total_ms % 1000
    total_s = total_ms // 1000
    secs = total_s % 60
    total_m = total_s // 60
    mins = total_m % 60
    hours = total_m // 60
    return f"{hours:02d}:{mins:02d}:{secs:02d}.{ms:03d}"


def format_display_timestamp(seconds: float) -> str:
    """Format seconds as ``MM:SS`` or ``HH:MM:SS`` for UI badges."""
    total = max(0, int(seconds))
    hours, rem = divmod(total, 3600)
    mins, secs = divmod(rem, 60)
    if hours > 0:
        return f"{hours:02d}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _clean_cue_text(raw: str) -> str:
    text = _ASS_OVERRIDE_RE.sub("", raw or "")
    text = _TAG_RE.sub("", text)
    text = html_lib.unescape(text)
    lines = [_WS_INLINE_RE.sub(" ", line).strip() for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n")]
    cleaned = "\n".join(line for line in lines if line)
    return cleaned.strip()


def _normalize_cues(raw_cues: list[dict[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for item in raw_cues:
        try:
            start = max(0.0, float(item["start"]))
            end = max(start, float(item["end"]))
        except (KeyError, TypeError, ValueError):
            continue
        text = _clean_cue_text(str(item.get("text") or ""))
        if not text:
            continue
        if end <= start:
            end = round(start + 2.0, 3)
        normalized.append({
            "start": round(start, 3),
            "end": round(end, 3),
            "text": text,
        })
    normalized.sort(key=lambda c: (c["start"], c["end"]))
    return normalized


def parse_srt(text: str) -> list[dict[str, Any]]:
    """Parse SubRip (.srt) text into normalized cue dicts ``[{start, end, text}]``."""
    if not text:
        return []
    body = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n{2,}", body.strip())
    cues: list[dict[str, Any]] = []
    for block in blocks:
        lines = [line.strip() for line in block.split("\n") if line.strip()]
        if not lines:
            continue
        time_idx = -1
        for i, line in enumerate(lines[:2]):
            if "-->" in line:
                time_idx = i
                break
        if time_idx < 0:
            continue
        parts = _ARROW_RE.split(lines[time_idx], maxsplit=1)
        if len(parts) != 2:
            continue
        start = parse_timestamp(parts[0])
        end = parse_timestamp(parts[1])
        if start is None or end is None:
            continue
        cue_text = "\n".join(lines[time_idx + 1 :])
        cues.append({"start": start, "end": end, "text": cue_text})
    return _normalize_cues(cues)


def parse_vtt(text: str) -> list[dict[str, Any]]:
    """Parse WebVTT (.vtt) text into normalized cue dicts ``[{start, end, text}]``."""
    if not text:
        return []
    body = text.lstrip("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    blocks = re.split(r"\n{2,}", body.strip())
    cues: list[dict[str, Any]] = []
    for block in blocks:
        lines = [line.rstrip() for line in block.split("\n") if line.strip()]
        if not lines:
            continue
        head = lines[0].strip().upper()
        if head.startswith(("WEBVTT", "NOTE", "STYLE", "REGION")):
            continue
        time_idx = -1
        for i, line in enumerate(lines[:2]):
            if "-->" in line:
                time_idx = i
                break
        if time_idx < 0:
            continue
        parts = _ARROW_RE.split(lines[time_idx], maxsplit=1)
        if len(parts) != 2:
            continue
        start = parse_timestamp(parts[0])
        # Strip WebVTT cue settings after end timestamp (e.g. "align:start position:0%")
        end_token = parts[1].strip().split()[0] if parts[1].strip() else ""
        end = parse_timestamp(end_token)
        if start is None or end is None:
            continue
        cue_text = "\n".join(lines[time_idx + 1 :])
        cues.append({"start": start, "end": end, "text": cue_text})
    return _normalize_cues(cues)


def parse_bilibili_subtitle_json(data: Any) -> list[dict[str, Any]]:
    """Parse Bilibili JSON subtitle payload into normalized cue dicts."""
    if isinstance(data, (str, bytes)):
        if isinstance(data, bytes):
            data = data.decode("utf-8", "replace")
        data = json.loads(data)
    items: list[Any]
    if isinstance(data, dict):
        items = list(data.get("body") or data.get("events") or [])
    elif isinstance(data, list):
        items = data
    else:
        return []
    cues: list[dict[str, Any]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        start = entry.get("from", entry.get("start"))
        end = entry.get("to", entry.get("end"))
        content = entry.get("content", entry.get("text"))
        if start is None or content is None:
            continue
        try:
            start_f = float(start)
            end_f = float(end) if end is not None else start_f + 2.0
        except (TypeError, ValueError):
            continue
        cues.append({"start": start_f, "end": end_f, "text": str(content)})
    return _normalize_cues(cues)


def parse_subtitle_content(content: str | bytes, filename: str = "") -> list[dict[str, Any]]:
    """Auto-detect format (Bilibili JSON / WebVTT / SRT) and parse cues."""
    if isinstance(content, bytes):
        for enc in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
            try:
                text = content.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        else:
            text = content.decode("utf-8", "replace")
    else:
        text = str(content or "")

    stripped = text.lstrip("\ufeff").strip()
    if not stripped:
        return []

    ext = Path(filename).suffix.lower() if filename else ""
    if ext == ".json" or stripped.startswith(("{", "[")):
        try:
            cues = parse_bilibili_subtitle_json(stripped)
            if cues:
                return cues
        except ValueError:
            pass

    if ext == ".vtt" or stripped.upper().startswith("WEBVTT"):
        cues = parse_vtt(stripped)
        if cues:
            return cues

    cues = parse_srt(stripped)
    if cues:
        return cues
    return parse_vtt(stripped)


def cues_to_vtt(cues: list[dict[str, Any]]) -> str:
    """Serialize normalized cues to standard WebVTT text."""
    lines = ["WEBVTT", ""]
    for cue in cues:
        start = format_vtt_timestamp(float(cue["start"]))
        end = format_vtt_timestamp(float(cue["end"]))
        text = str(cue.get("text") or "").strip()
        if not text:
            continue
        lines.append(f"{start} --> {end}")
        lines.append(text)
        lines.append("")
    return "\n".join(lines)


def _normalize_asset_rel(raw_src: str) -> str | None:
    if not raw_src:
        return None
    cleaned = unquote(raw_src).split("?", 1)[0].split("#", 1)[0].strip()
    match = _REL_ASSET_RE.search(cleaned)
    if not match:
        return None
    rel = match.group(1).lstrip("/")
    return rel if rel.startswith("assets/") else None


def extract_track_refs_from_html(raw_html: str) -> list[dict[str, str]]:
    """Extract subtitle/caption ``<track>`` definitions from chapter HTML."""
    if not raw_html or "<track" not in raw_html.lower():
        return []
    soup = BeautifulSoup(raw_html, "html.parser")
    tracks: list[dict[str, str]] = []
    for tag in soup.select("video track[src]"):
        kind = str(tag.get("kind") or "subtitles").strip().lower()
        if kind not in ("subtitles", "captions", ""):
            continue
        src = str(tag.get("src") or "").strip()
        if not src:
            continue
        rel = _normalize_asset_rel(src) or ""
        tracks.append({
            "src": src,
            "relPath": rel,
            "srclang": str(tag.get("srclang") or "zh").strip() or "zh",
            "label": str(tag.get("label") or "字幕").strip() or "字幕",
            "default": "true" if tag.has_attr("default") else "false",
        })
    return tracks


def load_chapter_subtitle_cues(root: Path, folder: str, raw_html: str) -> list[dict[str, Any]]:
    """Load and merge subtitle cues referenced by ``<track>`` elements in chapter HTML."""
    tracks = extract_track_refs_from_html(raw_html)
    if not tracks:
        return []
    source_dir = (root / folder).resolve()
    # Prefer default track first; load first readable track to avoid duplicating bilingual cues unless needed.
    tracks_sorted = sorted(tracks, key=lambda t: (0 if t.get("default") == "true" else 1))
    all_cues: list[dict[str, Any]] = []
    seen_rels: set[str] = set()
    for track in tracks_sorted:
        rel = track.get("relPath") or ""
        if not rel or rel in seen_rels:
            continue
        seen_rels.add(rel)
        target = (source_dir / rel).resolve()
        if not target.is_relative_to(source_dir) or not target.is_file():
            continue
        try:
            content = target.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        cues = parse_subtitle_content(content, target.name)
        if cues:
            all_cues.extend(cues)
    all_cues.sort(key=lambda c: (c["start"], c["end"]))
    return all_cues


def inject_subtitle_track(
    raw_html: str,
    track_src: str,
    *,
    srclang: str = "zh",
    label: str = "字幕",
    replace_existing: bool = True,
) -> tuple[str, list[str]]:
    """Attach a WebVTT ``<track>`` element to the first ``<video>`` in ``raw_html``.

    Returns ``(updated_html, replaced_asset_rels)``.
    """
    soup = BeautifulSoup(raw_html or "", "html.parser")
    video = soup.find("video")
    if video is None:
        raise ValueError("当前章节不包含视频，无法挂载字幕")

    removed_rels: list[str] = []
    if replace_existing:
        for existing in list(video.find_all("track")):
            rel = _normalize_asset_rel(str(existing.get("src") or ""))
            if rel:
                removed_rels.append(rel)
            existing.decompose()
    else:
        for existing in video.find_all("track"):
            if "default" in existing.attrs:
                del existing.attrs["default"]

    track_tag = soup.new_tag(
        "track",
        attrs={
            "kind": "subtitles",
            "src": track_src,
            "srclang": (srclang or "zh").strip() or "zh",
            "label": (label or "字幕").strip() or "字幕",
            "default": "",
        },
    )
    video.append(track_tag)
    return str(soup), removed_rels


def remove_subtitle_tracks(raw_html: str) -> tuple[str, list[str]]:
    """Remove all subtitle/caption ``<track>`` elements from ``<video>`` tags.

    Returns ``(updated_html, removed_asset_rels)``.
    """
    soup = BeautifulSoup(raw_html or "", "html.parser")
    removed_rels: list[str] = []
    for track in list(soup.select("video track")):
        kind = str(track.get("kind") or "subtitles").strip().lower()
        if kind not in ("subtitles", "captions", ""):
            continue
        rel = _normalize_asset_rel(str(track.get("src") or ""))
        if rel:
            removed_rels.append(rel)
        track.decompose()
    return str(soup), removed_rels
