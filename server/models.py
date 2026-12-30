from __future__ import annotations

from dataclasses import asdict, dataclass, field
from math import isfinite
from pathlib import Path
from typing import Any, Mapping
import re
from urllib.parse import urlsplit


ACTIVE_IMPORT_STATUSES = frozenset({"queued", "running", "waiting_login", "cancelling"})
# Sources created from an uploaded document have no homepage to crawl.
FILE_SOURCE_KIND = "file"
UPLOAD_SOURCE_ORIGIN = "upload"
VALID_SOURCE_ORIGINS = frozenset({"", UPLOAD_SOURCE_ORIGIN})
CANONICAL_SOURCE_KINDS = (
    "book",
    "course",
    "paper",
    "docs",
    "article",
    "video",
    "audio",
    "notes",
    "website",
)
_CANONICAL_KIND_SET = frozenset(CANONICAL_SOURCE_KINDS)


def is_upload_source(source: SourceConfig | Mapping[str, Any] | None) -> bool:
    """Return True if the source originated from a local file/package upload (including legacy kind='file')."""
    if source is None:
        return False
    if isinstance(source, SourceConfig):
        origin = source.sourceOrigin
        kind = source.kind
    elif isinstance(source, Mapping):
        origin = str(source.get("sourceOrigin") or "").strip()
        kind = str(source.get("kind") or "").strip()
    else:
        return False
    return origin == UPLOAD_SOURCE_ORIGIN or kind.lower() == FILE_SOURCE_KIND


def resolve_preserved_source_origin(existing: Mapping[str, Any] | None, incoming: Any = "") -> str:
    """Preserve or auto-promote sourceOrigin='upload' when editing existing upload/legacy-file sources."""
    if existing is not None and is_upload_source(existing):
        return UPLOAD_SOURCE_ORIGIN
    raw = str(incoming or "").strip()
    return UPLOAD_SOURCE_ORIGIN if raw == UPLOAD_SOURCE_ORIGIN else ""


def infer_kind_for_filename(filename: str) -> str:
    """Pick a semantic default source kind from an uploaded filename's extension."""
    ext = Path(str(filename or "").strip()).suffix.lower().lstrip(".")
    if ext in ("epub", "pdf"):
        return "book"
    if ext in ("mp4", "webm", "mov", "mkv", "m4v", "avi", "ogv"):
        return "video"
    if ext in ("mp3", "wav", "m4a", "aac", "ogg", "flac", "opus"):
        return "audio"
    return "docs"


def normalize_imported_kind(raw_kind: Any, default: str = "notes") -> str:
    """Normalize an imported/frontmatter kind, ignoring empty or legacy 'file' values."""
    text = str(raw_kind or "").strip()
    if not text:
        return default
    lower = text.lower()
    if lower == FILE_SOURCE_KIND:
        return default
    if lower == "web":
        return "website"
    if lower in _CANONICAL_KIND_SET:
        return lower
    return text


@dataclass(frozen=True)
class SourceConfig:
    id: str
    name: str
    homepage: str
    description: str = ""
    kind: str = "website"
    sourceOrigin: str = ""
    crawlPattern: str = "**"
    enabled: bool = True
    adapter: str = "auto"
    pageConcurrency: int = 4
    rateLimit: float = 0.0
    proxy: str = ""
    timeout: int = 20
    retries: int = 2
    importMode: str = "auto"
    browserProfile: str = ""
    videoQuality: str = ""
    selectedEpisodes: tuple[str, ...] = ()
    selectedStreamUrl: str = ""
    selectedFormatId: str = ""

    def __post_init__(self) -> None:
        if not isinstance(self.id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", self.id):
            raise ValueError("资料源 ID 必须是单个有效目录名")

        if not isinstance(self.name, str) or not self.name.strip():
            raise ValueError("请输入资料源名称")
        if not isinstance(self.homepage, str):
            raise ValueError("在线地址应为文本")
        if self.homepage:
            address = urlsplit(self.homepage)
            if address.scheme not in ("http", "https") or not address.hostname or address.port == 0:
                raise ValueError("在线地址应以 http:// 或 https:// 开头")
        if self.importMode not in ("auto", "direct", "browser"):
            raise ValueError("导入方式必须是 auto、direct 或 browser")
        if not isinstance(self.adapter, str):
            raise ValueError("适配器名称应为文本")
        if self.sourceOrigin is not None and not isinstance(self.sourceOrigin, str):
            raise ValueError("sourceOrigin 应为文本")
        norm_origin = str(self.sourceOrigin or "").strip()
        if norm_origin not in VALID_SOURCE_ORIGINS:
            raise ValueError("sourceOrigin 无效")
        object.__setattr__(self, "sourceOrigin", norm_origin)
        # Apply the same limits to the first run, saved settings and recovered jobs.
        try:
            for key, lower, upper in (("pageConcurrency", 1, 16), ("timeout", 3, 300), ("retries", 0, 10)):
                value = int(getattr(self, key))
                object.__setattr__(self, key, max(lower, min(upper, value)))
            interval = float(self.rateLimit)
            if not isfinite(interval):
                raise ValueError
            object.__setattr__(self, "rateLimit", max(0.0, min(60.0, interval)))
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError("请检查并发数、请求间隔、超时和失败重试次数") from exc
        for key in ("browserProfile", "proxy", "crawlPattern", "videoQuality", "selectedStreamUrl", "selectedFormatId"):
            object.__setattr__(self, key, str(getattr(self, key) or "").strip())
        if self.proxy:
            from .net_guard import validate_proxy_url
            object.__setattr__(self, "proxy", validate_proxy_url(self.proxy))
        raw_eps = self.selectedEpisodes
        if raw_eps is None:
            norm_eps: tuple[str, ...] = ()
        elif isinstance(raw_eps, (list, tuple)):
            seen_ep: set[str] = set()
            ordered_eps: list[str] = []
            for item in raw_eps:
                token = str(item).strip()
                if token and token not in seen_ep:
                    seen_ep.add(token)
                    ordered_eps.append(token)
            norm_eps = tuple(ordered_eps)
        else:
            raise ValueError("selectedEpisodes 应为分集列表")
        object.__setattr__(self, "selectedEpisodes", norm_eps)

    @classmethod
    def from_dict(cls, raw: dict) -> SourceConfig:
        if not isinstance(raw, dict):
            raise ValueError("无效的资料源配置")
        return cls(**{key: raw[key] for key in cls.__dataclass_fields__ if key in raw})

    def starts_in_browser(self, *, resume_browser: bool = False) -> bool:
        return self.importMode == "browser" or (self.importMode == "auto" and resume_browser)

    def as_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["selectedEpisodes"] = list(self.selectedEpisodes)
        return data


@dataclass
class ImportProgress:
    task_id: str
    source_id: str = ""
    status: str = "queued"
    progress: int = 0
    message: str = "准备导入"
    error: str | None = None
    source: dict[str, Any] = field(default_factory=dict)
    attempt: int = 0
    created_at: str | None = None
    started_at: str | None = None
    finished_at: str | None = None
    updated_at: str | None = None
    # A retry after an interactive challenge should open the same session
    # immediately, even when the source normally starts with plain HTTP.
    resume_browser: bool = False
    # Optional UI hint for waiting_login actions (e.g. "video_quality_login", "video_vip_downgrade").
    action_hint: str | None = None
    # True when this file-import task is replacing an existing source in place (protects crash recovery).
    is_replace: bool = False

    def summary(self) -> dict[str, Any]:
        """Progress for readers. Private retry settings belong in the stored record."""
        payload: dict[str, Any] = {
            "id": self.task_id, "sourceId": self.source_id, "status": self.status,
            "progress": self.progress, "message": self.message, "error": self.error,
            "attempt": self.attempt, "startedAt": self.started_at, "finishedAt": self.finished_at,
            "createdAt": self.created_at, "updatedAt": self.updated_at,
        }
        if self.action_hint:
            payload["actionHint"] = self.action_hint
        if self.is_replace:
            payload["isReplace"] = True
        return payload

    def as_dict(self) -> dict[str, Any]:
        return {**self.summary(), "source": self.source.copy(), "resume_browser": self.resume_browser,
                "action_hint": self.action_hint, "is_replace": self.is_replace}
