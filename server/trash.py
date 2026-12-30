"""Trash lifecycle helpers: disk sizing, empty-trash, and 30-day automatic cleanup."""
from __future__ import annotations

import logging
import os
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .import_queue import ImportConflict

logger = logging.getLogger(__name__)

TRASH_RETENTION_DAYS = max(1, int(os.environ.get("LEARNING_TRASH_RETENTION_DAYS", "30")))
_SAFE_ID_FORBIDDEN_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WIN_RESERVED_ID_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)


def get_retention_days() -> int:
    raw = os.environ.get("LEARNING_TRASH_RETENTION_DAYS")
    if raw is None:
        return TRASH_RETENTION_DAYS
    try:
        return max(1, int(raw))
    except ValueError:
        return TRASH_RETENTION_DAYS


def validate_safe_id(value: str, label: str = "ID") -> str:
    if (
        not isinstance(value, str)
        or not value
        or value in (".", "..", "_media")
        or _SAFE_ID_FORBIDDEN_RE.search(value)
        or not value.rstrip(" .")
        or len(value.encode("utf-8")) > 200
    ):
        raise ValueError(f"无效的{label}")
    base = value.rstrip(" .").split(".", 1)[0].upper()
    if base in _WIN_RESERVED_ID_NAMES:
        raise ValueError(f"无效的{label}")
    return value


def dir_size(path: Path) -> int:
    if not path.is_dir():
        return 0
    total = 0
    for root, _dirs, files in os.walk(path, followlinks=False):
        for name in files:
            try:
                st = os.lstat(os.path.join(root, name))
                if not os.path.islink(os.path.join(root, name)):
                    total += st.st_size
            except OSError:
                continue
    return total


def managed_profile_dir(data_dir: Path, source_id: str) -> Path | None:
    try:
        validate_safe_id(source_id, "资料源 ID")
    except ValueError:
        return None
    profiles_root = (data_dir / "browser-profiles").resolve()
    candidate = (profiles_root / source_id).resolve()
    if candidate.parent != profiles_root:
        return None
    return candidate


def source_content_dir(root: Path, source_id: str) -> Path | None:
    try:
        validate_safe_id(source_id, "资料源 ID")
    except ValueError:
        return None
    root_resolved = root.resolve()
    candidate = (root_resolved / source_id).resolve()
    if candidate.parent != root_resolved:
        return None
    return candidate


def source_disk_bytes(root: Path, data_dir: Path, source_id: str) -> int:
    total = 0
    content_dir = source_content_dir(root, source_id)
    if content_dir and content_dir.is_dir():
        total += dir_size(content_dir)
    profile_dir = managed_profile_dir(data_dir, source_id)
    if profile_dir and profile_dir.is_dir():
        total += dir_size(profile_dir)
    return total


def list_source_trash(store, root: Path, data_dir: Path) -> list[dict[str, Any]]:
    days = get_retention_days()
    items = []
    for source in store.list_sources(archived=True):
        items.append({
            **source,
            "diskBytes": source_disk_bytes(root, data_dir, source["id"]),
            "retentionDays": days,
        })
    return items


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def empty_trash(store, chapters, imports, *, source_id: str | None = None) -> dict[str, Any]:
    """Purge all archived sources plus deleted chapters of the specified active source."""
    purged_sources = 0
    purged_chapters = 0
    freed_bytes = 0
    skipped: list[dict[str, str]] = []

    archived = store.list_sources(archived=True)
    for src in archived:
        sid = src["id"]
        try:
            res = imports.purge_source(sid)
            purged_sources += 1
            freed_bytes += int(res.get("freedBytes") or 0)
        except (ImportConflict, LookupError, ValueError, OSError) as exc:
            skipped.append({"type": "source", "id": sid, "reason": str(exc)})

    if source_id and store.get_source(source_id) and not store.is_archived(source_id):
        with store.db() as conn:
            chapter_ids = [
                row[0]
                for row in conn.execute(
                    "SELECT id FROM chapter_edits WHERE source_id=? AND deleted=1",
                    (source_id,),
                ).fetchall()
            ]
        for pid in chapter_ids:
            try:
                res = chapters.purge(source_id, pid)
                purged_chapters += 1
                freed_bytes += int(res.get("freedBytes") or 0)
            except (LookupError, ValueError, OSError) as exc:
                skipped.append({"type": "chapter", "id": pid, "reason": str(exc)})

    return {
        "purgedSources": purged_sources,
        "purgedChapters": purged_chapters,
        "freedBytes": freed_bytes,
        "skipped": skipped,
    }


def purge_expired_trash(
    store,
    chapters,
    imports,
    *,
    retention_days: int | None = None,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Automatically purge archived sources and deleted chapters older than retention_days."""
    days = get_retention_days() if retention_days is None else max(1, int(retention_days))
    current = now or datetime.now(timezone.utc)
    cutoff = current - timedelta(days=days)

    purged_sources = 0
    purged_chapters = 0
    freed_bytes = 0
    skipped: list[dict[str, str]] = []

    with store.db() as conn:
        archived_rows = conn.execute(
            "SELECT id, archived_at FROM sources WHERE archived=1 AND archived_at IS NOT NULL"
        ).fetchall()
        deleted_chapter_rows = conn.execute(
            """SELECT c.source_id, c.id, c.deleted_at
               FROM chapter_edits c
               JOIN sources s ON s.id = c.source_id
               WHERE s.archived = 0 AND c.deleted = 1 AND c.deleted_at IS NOT NULL"""
        ).fetchall()

    for row in archived_rows:
        ts = _parse_iso(row["archived_at"])
        if ts is None or ts > cutoff:
            continue
        sid = row["id"]
        try:
            res = imports.purge_source(sid)
            purged_sources += 1
            freed_bytes += int(res.get("freedBytes") or 0)
        except (ImportConflict, LookupError, ValueError, OSError) as exc:
            skipped.append({"type": "source", "id": sid, "reason": str(exc)})

    for row in deleted_chapter_rows:
        ts = _parse_iso(row["deleted_at"])
        if ts is None or ts > cutoff:
            continue
        sid, pid = row["source_id"], row["id"]
        try:
            res = chapters.purge(sid, pid)
            purged_chapters += 1
            freed_bytes += int(res.get("freedBytes") or 0)
        except (LookupError, ValueError, OSError) as exc:
            skipped.append({"type": "chapter", "id": f"{sid}/{pid}", "reason": str(exc)})

    if purged_sources or purged_chapters:
        store.add_diagnostic(
            None,
            "info",
            "trash_auto_purge",
            f"自动清理过期回收站：{purged_sources} 个资料源、{purged_chapters} 篇章节",
            {
                "purgedSources": purged_sources,
                "purgedChapters": purged_chapters,
                "freedBytes": freed_bytes,
                "retentionDays": days,
            },
        )

    return {
        "purgedSources": purged_sources,
        "purgedChapters": purged_chapters,
        "freedBytes": freed_bytes,
        "skipped": skipped,
    }


class TrashCleaner:
    """Coordinates startup, periodic background, and lazy throttled trash cleanup."""

    def __init__(self, store, chapters, imports):
        self.store = store
        self.chapters = chapters
        self.imports = imports
        self._lock = threading.Lock()
        self._last_run = 0.0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def run_once(self, *, force: bool = True, min_interval: float = 3600.0) -> dict[str, Any] | None:
        now_mono = time.monotonic()
        if not force and self._last_run and (now_mono - self._last_run) < min_interval:
            return None
        if not self._lock.acquire(blocking=force):
            return None
        try:
            now_mono = time.monotonic()
            if not force and self._last_run and (now_mono - self._last_run) < min_interval:
                return None
            result = purge_expired_trash(self.store, self.chapters, self.imports)
            if hasattr(self.imports, "prune_expired"):
                self.imports.prune_expired()
            self._last_run = time.monotonic()
            return result
        except Exception:
            logger.exception("Automatic trash cleanup failed")
            return None
        finally:
            self._lock.release()

    def start_background(self, interval_seconds: float = 6 * 3600.0) -> threading.Thread:
        if self._thread and self._thread.is_alive():
            return self._thread

        def _loop():
            while not self._stop.wait(interval_seconds):
                self.run_once(force=True)

        self._thread = threading.Thread(target=_loop, daemon=True, name="trash-auto-cleaner")
        self._thread.start()
        return self._thread

    def stop(self) -> None:
        self._stop.set()
