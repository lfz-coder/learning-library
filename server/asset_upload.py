"""Local media asset upload & validation for chapter rich-text editing."""
from __future__ import annotations

import base64
import hashlib
import json
from email.parser import BytesParser
from email.policy import default as email_default_policy
from pathlib import Path
from urllib.parse import quote

IMAGE_MAX_BYTES = 20 * 1024 * 1024
MEDIA_MAX_BYTES = 100 * 1024 * 1024
MAX_MULTIPART_BYTES = MEDIA_MAX_BYTES + 4 * 1024 * 1024
MAX_JSON_ASSET_BYTES = int(MEDIA_MAX_BYTES * 4 / 3) + 2 * 1024 * 1024

# ext -> (kind, canonical_mime, max_bytes)
ASSET_RULES: dict[str, tuple[str, str, int]] = {
    ".png": ("image", "image/png", IMAGE_MAX_BYTES),
    ".jpg": ("image", "image/jpeg", IMAGE_MAX_BYTES),
    ".jpeg": ("image", "image/jpeg", IMAGE_MAX_BYTES),
    ".gif": ("image", "image/gif", IMAGE_MAX_BYTES),
    ".webp": ("image", "image/webp", IMAGE_MAX_BYTES),
    ".svg": ("image", "image/svg+xml", IMAGE_MAX_BYTES),
    ".mp4": ("video", "video/mp4", MEDIA_MAX_BYTES),
    ".webm": ("video", "video/webm", MEDIA_MAX_BYTES),
    ".mov": ("video", "video/quicktime", MEDIA_MAX_BYTES),
    ".mp3": ("audio", "audio/mpeg", MEDIA_MAX_BYTES),
    ".wav": ("audio", "audio/wav", MEDIA_MAX_BYTES),
    ".ogg": ("audio", "audio/ogg", MEDIA_MAX_BYTES),
    ".m4a": ("audio", "audio/mp4", MEDIA_MAX_BYTES),
}

MIME_TO_EXT: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/ogg": ".ogg",
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
}

KIND_LABELS = {
    "image": "图片",
    "video": "视频",
    "audio": "音频",
}


class AssetUploadError(ValueError):
    """Invalid upload request or unsupported media type."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


def _clean_filename(filename: str, fallback_ext: str) -> str:
    base = Path(filename or "").name.strip()
    if not base or base in (".", ".."):
        return f"asset{fallback_ext}"
    return base


def _normalize_mime(content_type: str | None) -> str:
    return (content_type or "").split(";", 1)[0].strip().lower()


def parse_multipart_upload(content_type: str, body: bytes) -> tuple[str, str, bytes]:
    if not body:
        raise AssetUploadError("上传文件不能为空", status=400)
    header_block = f"Content-Type: {content_type}\r\nMIME-Version: 1.0\r\n\r\n".encode("latin-1", errors="ignore")
    msg = BytesParser(policy=email_default_policy).parsebytes(header_block + body)
    if not msg.is_multipart():
        raise AssetUploadError("multipart/form-data 格式无效", status=400)
    chosen = None
    for part in msg.iter_parts():
        disposition = part.get_content_disposition()
        if disposition != "form-data":
            continue
        name = part.get_param("name", header="content-disposition")
        filename = part.get_filename()
        if filename is not None or name in ("file", "asset"):
            chosen = part
            break
    if chosen is None:
        raise AssetUploadError("未找到上传文件字段（file）", status=400)
    raw_bytes = chosen.get_payload(decode=True)
    if raw_bytes is None:
        raw_bytes = b""
    filename = chosen.get_filename() or ""
    mime = _normalize_mime(chosen.get_content_type())
    return filename, mime, raw_bytes


def parse_json_upload(body: bytes) -> tuple[str, str, bytes]:
    try:
        data = json.loads(body or b"{}")
    except (ValueError, json.JSONDecodeError) as exc:
        raise AssetUploadError("请求体必须是有效 JSON", status=400) from exc
    if not isinstance(data, dict):
        raise AssetUploadError("请求体必须是 JSON 对象", status=400)
    raw = data.get("data")
    if not isinstance(raw, str) or not raw.strip():
        raise AssetUploadError("上传文件不能为空", status=400)
    header = ""
    encoded = raw.strip()
    if encoded.startswith("data:"):
        header, _, encoded = encoded.partition(",")
    mime = _normalize_mime(data.get("contentType") or (header[5:] if header.startswith("data:") else ""))
    try:
        binary = base64.b64decode(encoded, validate=False)
    except Exception as exc:
        raise AssetUploadError("Base64 文件内容无效", status=400) from exc
    filename = str(data.get("filename") or data.get("name") or "")
    return filename, mime, binary


def save_source_asset(
    store,
    root: Path,
    source_id: str,
    *,
    filename: str,
    content_type: str,
    data: bytes,
) -> dict:
    clean_source_id = (source_id or "").strip()
    if (
        not clean_source_id
        or "/" in clean_source_id
        or "\\" in clean_source_id
        or ".." in clean_source_id
        or not store.get_source(clean_source_id)
        or store.is_archived(clean_source_id)
    ):
        raise LookupError("资料源不存在或已移入回收站")

    if not data:
        raise AssetUploadError("上传文件不能为空", status=400)

    mime = _normalize_mime(content_type)
    ext = Path(filename or "").suffix.lower()
    if not ext and mime in MIME_TO_EXT:
        ext = MIME_TO_EXT[mime]

    rule = ASSET_RULES.get(ext)
    if rule is None:
        raise AssetUploadError(
            "不支持的文件类型。支持图片（png/jpg/jpeg/gif/webp/svg）、视频（mp4/webm/mov）、音频（mp3/wav/ogg/m4a）",
            status=415,
        )

    kind, canonical_mime, max_bytes = rule

    # Guard against obvious MIME spoofing (e.g. text/html uploaded with .png extension)
    if mime and mime not in ("application/octet-stream", "binary/octet-stream"):
        major = mime.split("/", 1)[0]
        if major not in (kind,) and not (kind == "audio" and mime in ("video/mp4", "video/ogg")):
            raise AssetUploadError(f"文件 MIME 类型（{mime}）与扩展名（{ext}）不匹配", status=415)

    if len(data) > max_bytes:
        limit_mb = max_bytes // (1024 * 1024)
        raise AssetUploadError(f"{KIND_LABELS[kind]}文件超过 {limit_mb}MB 上限", status=413)

    checksum = hashlib.sha256(data).hexdigest()
    root_resolved = root.resolve()
    assets_dir = (root_resolved / clean_source_id / "assets").resolve()
    if not assets_dir.is_relative_to(root_resolved):
        raise LookupError("资料源路径无效")

    assets_dir.mkdir(parents=True, exist_ok=True)
    target = assets_dir / f"{checksum}{ext}"
    from .snapshot_files import publish, matches_checksum
    if not matches_checksum(target, checksum, lambda: None):
        publish(target, data)

    result: dict[str, Any] = {
        "url": f"/content/{quote(clean_source_id, safe='')}/assets/{checksum}{ext}",
        "name": _clean_filename(filename, ext),
        "mime": canonical_mime,
        "kind": kind,
        "size": len(data),
        "sha256": checksum,
    }
    if kind == "video":
        from .video_import import _extract_video_poster_ffmpeg

        poster_target = assets_dir / f"{checksum}-poster.jpg"
        if not poster_target.exists():
            _extract_video_poster_ffmpeg(target, poster_target)
        if poster_target.is_file() and poster_target.stat().st_size > 0:
            result["posterUrl"] = f"/content/{quote(clean_source_id, safe='')}/assets/{checksum}-poster.jpg"

    return result
