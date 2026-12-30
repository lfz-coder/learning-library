from __future__ import annotations

import json
import logging
import os
import re
import sqlite3
import threading
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator
from urllib.parse import unquote, urlsplit

from .content_schema import initialize_content_tables
from .models import ACTIVE_IMPORT_STATUSES, ImportProgress, SourceConfig

logger = logging.getLogger(__name__)


DIAGNOSTICS_RETENTION_DAYS = 7
IMPORT_HISTORY_RETENTION_DAYS = 7


def get_history_retention_days() -> int:
    raw = os.environ.get("LEARNING_HISTORY_RETENTION_DAYS") or os.environ.get("LEARNING_DIAGNOSTICS_RETENTION_DAYS")
    if raw is None:
        return DIAGNOSTICS_RETENTION_DAYS
    try:
        return max(1, int(raw))
    except ValueError:
        return DIAGNOSTICS_RETENTION_DAYS


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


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


def _chunked(items: list[Any], size: int = 400) -> Iterator[list[Any]]:
    for idx in range(0, len(items), size):
        yield items[idx:idx + size]


class NoteConflict(ValueError):
    pass


VALID_NOTE_COLORS = frozenset({"amber", "sage", "sky", "rose"})
VALID_NOTE_STYLES = frozenset({"highlight", "underline", "wavy"})

PRIORITY_WEIGHTS: dict[str, int] = {
    "core": 3,
    "important": 2,
    "optional": 1,
}
MAX_PLAN_ITEMS = 50
MAX_PLAN_NOTE_CHARS = 2000
MAX_PLAN_EVIDENCE = 12
_PLAN_IMAGE_PATH_RE = re.compile(
    r"^/content/(?:_media/[^\s\"'<>#?\\]+|[^/\s\"'<>#?\\][^/\s\"'<>#?\\]*/assets/[^\s\"'<>#?\\]+)$"
)


def _normalize_plan_note(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    normalized = raw.replace("\r\n", "\n").replace("\r", "\n")
    lines = normalized.split("\n")
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)[:MAX_PLAN_NOTE_CHARS]


def _normalize_evidence_url(kind: str, raw_url: Any) -> str | None:
    if not isinstance(raw_url, str):
        return None
    url = raw_url.strip()
    if not url or any(ord(ch) < 32 for ch in url):
        return None
    if kind == "image":
        if not _PLAN_IMAGE_PATH_RE.match(url):
            return None
        decoded = url
        for _ in range(3):
            next_decoded = unquote(decoded)
            if next_decoded == decoded:
                break
            decoded = next_decoded
        if any(ord(ch) < 32 for ch in decoded) or "\\" in decoded:
            return None
        if ".." in decoded.split("/"):
            return None
        if not _PLAN_IMAGE_PATH_RE.match(decoded):
            return None
        return url[:1000]
    if kind == "link":
        parsed = urlsplit(url)
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            return None
        return url[:2000]
    return None


def _normalize_plan_evidence(raw: Any) -> list[dict[str, Any]]:
    if not isinstance(raw, list):
        return []
    cleaned: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for entry in raw:
        if len(cleaned) >= MAX_PLAN_EVIDENCE:
            break
        if not isinstance(entry, dict):
            continue
        raw_kind = entry.get("kind")
        if not isinstance(raw_kind, str):
            continue
        kind = raw_kind.strip().lower()
        if kind not in ("image", "link"):
            continue
        safe_url = _normalize_evidence_url(kind, entry.get("url"))
        if not safe_url:
            continue
        raw_id = entry.get("id")
        ev_id = raw_id.strip()[:80] if isinstance(raw_id, str) and raw_id.strip() else ""
        if not ev_id or ev_id in seen_ids:
            ev_id = f"ev-{uuid.uuid4().hex[:12]}"
            while ev_id in seen_ids:
                ev_id = f"ev-{uuid.uuid4().hex[:12]}"
        seen_ids.add(ev_id)
        raw_caption = entry.get("caption")
        caption = raw_caption.strip()[:200] if isinstance(raw_caption, str) else ""
        raw_created = entry.get("createdAt")
        created_at = (
            raw_created.strip()[:64]
            if isinstance(raw_created, str) and raw_created.strip()
            else utc_now()
        )
        cleaned.append({
            "id": ev_id,
            "kind": kind,
            "url": safe_url,
            "caption": caption,
            "createdAt": created_at,
        })
    return cleaned


def normalize_plan_items(raw: Any) -> list[dict[str, Any]]:
    """Validate and normalize weighted learning plan items (including optional note, evidence, completedAt)."""
    if raw is None:
        return []
    data = raw
    if isinstance(data, str):
        stripped = data.strip()
        if not stripped:
            return []
        try:
            data = json.loads(stripped)
        except ValueError as exc:
            raise ValueError("学习计划格式无效") from exc
    if not isinstance(data, list):
        raise ValueError("学习计划应为列表")
    cleaned: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in data:
        if len(cleaned) >= MAX_PLAN_ITEMS:
            break
        if not isinstance(item, dict):
            continue
        raw_title = item.get("title")
        if not isinstance(raw_title, str):
            continue
        title = raw_title.strip()
        if not title:
            continue
        raw_priority = item.get("priority")
        priority = (
            raw_priority.strip().lower()
            if isinstance(raw_priority, str) and raw_priority.strip().lower() in PRIORITY_WEIGHTS
            else "important"
        )
        raw_id = item.get("id")
        item_id = raw_id.strip()[:80] if isinstance(raw_id, str) and raw_id.strip() else ""
        if not item_id or item_id in seen_ids:
            item_id = f"plan-{uuid.uuid4().hex[:12]}"
            while item_id in seen_ids:
                item_id = f"plan-{uuid.uuid4().hex[:12]}"
        seen_ids.add(item_id)
        done = bool(item.get("done", False))
        raw_completed_at = item.get("completedAt")
        completed_at: str | None = (
            raw_completed_at.strip()[:64]
            if done and isinstance(raw_completed_at, str) and raw_completed_at.strip()
            else None
        )
        cleaned.append({
            "id": item_id,
            "title": title[:200],
            "priority": priority,
            "done": done,
            "note": _normalize_plan_note(item.get("note")),
            "evidence": _normalize_plan_evidence(item.get("evidence")),
            "completedAt": completed_at,
        })
    return cleaned


def compute_plan_progress(items: list[dict[str, Any]]) -> tuple[int, dict[str, Any]]:
    """Compute weighted progress percentage (0-100) and breakdown summary."""
    by_priority: dict[str, dict[str, int]] = {
        "core": {"total": 0, "done": 0},
        "important": {"total": 0, "done": 0},
        "optional": {"total": 0, "done": 0},
    }
    total = 0
    done = 0
    total_weight = 0
    done_weight = 0
    with_evidence_count = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        raw_p = item.get("priority")
        priority = raw_p if isinstance(raw_p, str) and raw_p in PRIORITY_WEIGHTS else "important"
        weight = PRIORITY_WEIGHTS[priority]
        is_done = bool(item.get("done", False))
        total += 1
        total_weight += weight
        by_priority[priority]["total"] += 1
        if is_done:
            done += 1
            done_weight += weight
            by_priority[priority]["done"] += 1
        has_note = isinstance(item.get("note"), str) and bool(item["note"].strip())
        has_ev = isinstance(item.get("evidence"), list) and len(item["evidence"]) > 0
        if has_note or has_ev:
            with_evidence_count += 1
    progress = round(done_weight / total_weight * 100) if total_weight > 0 else 0
    summary = {
        "total": total,
        "done": done,
        "totalWeight": total_weight,
        "doneWeight": done_weight,
        "withEvidenceCount": with_evidence_count,
        "byPriority": by_priority,
    }
    return progress, summary


def normalize_note_color(value: Any, default: str = "amber") -> str:
    if value is None or value == "":
        return default
    if not isinstance(value, str) or value not in VALID_NOTE_COLORS:
        raise ValueError("无效的标注颜色")
    return value


def normalize_note_style(value: Any, default: str = "highlight") -> str:
    if value is None or value == "":
        return default
    if not isinstance(value, str) or value not in VALID_NOTE_STYLES:
        raise ValueError("无效的标注样式")
    return value


def normalize_note_tags(value: Any) -> list[str]:
    if value is None:
        return []
    raw = value
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            raw = json.loads(stripped)
        except ValueError as exc:
            raise ValueError("标签格式无效") from exc
    if not isinstance(raw, list):
        raise ValueError("标签必须是字符串列表")
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            raise ValueError("标签必须是字符串")
        tag = item.strip()
        if not tag or tag in seen:
            continue
        seen.add(tag)
        cleaned.append(tag[:40])
    return cleaned


class TaskStore:
    """SQLite repository for sources, tasks, imported pages/assets and notes."""

    def __init__(
        self,
        path: Path,
        *,
        data_root: Path | None = None,
        content_root: Path | None = None,
        storage_mode: str = "",
        local_prefs_path: Path | None = None,
    ):
        self.path = Path(path)
        self.data_root = Path(data_root) if data_root is not None else None
        self.content_root = Path(content_root) if content_root is not None else None
        self.storage_mode = storage_mode
        self.local_prefs_path = Path(local_prefs_path) if local_prefs_path is not None else None
        self.lock = threading.RLock()
        self._batch = threading.local()
        self._blocked = False
        self._library_id_cache: str | None = None
        self.search_index: Any = None
        self.path.parent.mkdir(parents=True, exist_ok=True)
        from .portable import detect_single_file_safe_mode
        self.single_file_safe_mode, self.safe_mode_reason = detect_single_file_safe_mode(
            self.path,
            mode=storage_mode,
        )
        self.journal_mode = "DELETE" if self.single_file_safe_mode else "WAL"
        from .file_commit import recover
        try:
            recover(self)
        except Exception as exc:
            raise RuntimeError(f"无法恢复资料，请保留资料和暂存，释放其他文件占用的空间后重新启动。{exc}") from exc
        with self.db() as conn:
            conn.execute(f"PRAGMA journal_mode={self.journal_mode}")
            if self.single_file_safe_mode:
                conn.execute("PRAGMA synchronous=FULL")
            conn.executescript(
                """
                BEGIN IMMEDIATE;
                CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS import_tasks (id TEXT PRIMARY KEY, payload TEXT NOT NULL, source_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, filename TEXT NOT NULL, content_type TEXT NOT NULL, local_path TEXT NOT NULL, size INTEGER NOT NULL, checksum TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, page_id TEXT NOT NULL, page_title TEXT NOT NULL, quote TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_notes_page ON notes(source_id, page_id);
                CREATE TABLE IF NOT EXISTS diagnostics (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, level TEXT NOT NULL, code TEXT NOT NULL, message TEXT NOT NULL, context TEXT, created_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS idx_diagnostics_task ON diagnostics(task_id, created_at);
                """
            )
            source_cols = {r[1] for r in conn.execute("PRAGMA table_info(sources)")}
            if "archived" not in source_cols:
                conn.execute("ALTER TABLE sources ADD COLUMN archived INTEGER NOT NULL DEFAULT 0")
            if "archived_at" not in source_cols:
                conn.execute("ALTER TABLE sources ADD COLUMN archived_at TEXT")
            if "group_id" not in source_cols:
                conn.execute("ALTER TABLE sources ADD COLUMN group_id TEXT")
            if "pinned" not in source_cols:
                conn.execute("ALTER TABLE sources ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
            if "pinned_at" not in source_cols:
                conn.execute("ALTER TABLE sources ADD COLUMN pinned_at TEXT")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS source_groups(
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            group_cols = {r[1] for r in conn.execute("PRAGMA table_info(source_groups)")}
            if "sort_order" not in group_cols:
                conn.execute("ALTER TABLE source_groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0")
            if "updated_at" not in group_cols:
                conn.execute("ALTER TABLE source_groups ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_sources_group ON sources(group_id)")
            conn.execute("""CREATE TABLE IF NOT EXISTS app_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)""")
            conn.execute("""CREATE TABLE IF NOT EXISTS chapter_edits(
                source_id TEXT NOT NULL,id TEXT NOT NULL,title TEXT NOT NULL,parent_id TEXT,body TEXT,
                deleted INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(source_id,id))""")
            now = utc_now()
            # Backfill legacy archived sources with current timestamp so they get a full grace period.
            conn.execute("UPDATE sources SET archived_at=? WHERE archived=1 AND archived_at IS NULL", (now,))
            seeded = conn.execute("SELECT value FROM app_meta WHERE key='seeded_default_source'").fetchone()
            if not seeded:
                default = SourceConfig("d2l-zh", "动手学深度学习", "https://zh.d2l.ai/",
                                       description="李沐等人的开源深度学习教材，保留官方章节结构。", kind="book")
                conn.execute("INSERT OR IGNORE INTO sources(id,payload,created_at,updated_at) VALUES(?,?,?,?)",
                             (default.id, json.dumps(default.as_dict(), ensure_ascii=False), now, now))
                conn.execute("INSERT OR REPLACE INTO app_meta(key,value) VALUES('seeded_default_source','1')")
            edit_cols = {r[1] for r in conn.execute("PRAGMA table_info(chapter_edits)")}
            if "revision" not in edit_cols:
                conn.execute("ALTER TABLE chapter_edits ADD COLUMN revision INTEGER NOT NULL DEFAULT 1")
            if "sort_order" not in edit_cols:
                conn.execute("ALTER TABLE chapter_edits ADD COLUMN sort_order REAL")
            if "deleted_at" not in edit_cols:
                conn.execute("ALTER TABLE chapter_edits ADD COLUMN deleted_at TEXT")
            if "explicit_parent" not in edit_cols:
                conn.execute("ALTER TABLE chapter_edits ADD COLUMN explicit_parent INTEGER NOT NULL DEFAULT 0")
            # Backfill legacy soft-deleted chapters with current timestamp for a full grace period.
            conn.execute("UPDATE chapter_edits SET deleted_at=? WHERE deleted=1 AND deleted_at IS NULL", (now,))
            conn.execute("""CREATE TABLE IF NOT EXISTS chapter_edit_history(
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                source_id TEXT NOT NULL,
                page_id TEXT NOT NULL,
                title TEXT NOT NULL,
                body TEXT NOT NULL,
                origin TEXT NOT NULL DEFAULT 'manual',
                revision INTEGER NOT NULL DEFAULT 1,
                char_count INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL)""")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_chapter_history_lookup ON chapter_edit_history(source_id, page_id, id DESC)")
            conn.execute("""CREATE TABLE IF NOT EXISTS chapter_orders(
                source_id TEXT PRIMARY KEY, descending INTEGER NOT NULL DEFAULT 0)""")
            conn.execute("""CREATE TABLE IF NOT EXISTS reading_states(
                source_id TEXT NOT NULL,page_id TEXT NOT NULL,note TEXT NOT NULL DEFAULT '',
                progress INTEGER NOT NULL DEFAULT 0,bookmarked INTEGER NOT NULL DEFAULT 0,
                review_flag INTEGER NOT NULL DEFAULT 0,plan_json TEXT NOT NULL DEFAULT '[]',
                PRIMARY KEY(source_id,page_id))""")
            state_columns = {row[1] for row in conn.execute("PRAGMA table_info(reading_states)")}
            if "bookmarked" not in state_columns:
                conn.execute("ALTER TABLE reading_states ADD COLUMN bookmarked INTEGER NOT NULL DEFAULT 0")
            if "review_flag" not in state_columns:
                conn.execute("ALTER TABLE reading_states ADD COLUMN review_flag INTEGER NOT NULL DEFAULT 0")
            if "plan_json" not in state_columns:
                conn.execute("ALTER TABLE reading_states ADD COLUMN plan_json TEXT NOT NULL DEFAULT '[]'")
            note_columns = {row[1] for row in conn.execute("PRAGMA table_info(notes)")}
            if "anchor" not in note_columns:
                conn.execute("ALTER TABLE notes ADD COLUMN anchor TEXT")
            if "color" not in note_columns:
                conn.execute("ALTER TABLE notes ADD COLUMN color TEXT NOT NULL DEFAULT 'amber'")
            if "style" not in note_columns:
                conn.execute("ALTER TABLE notes ADD COLUMN style TEXT NOT NULL DEFAULT 'highlight'")
            if "tags" not in note_columns:
                conn.execute("ALTER TABLE notes ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'")
            if "cloze" not in note_columns:
                conn.execute("ALTER TABLE notes ADD COLUMN cloze INTEGER NOT NULL DEFAULT 0")
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_note_selection ON notes(source_id,page_id,anchor) WHERE anchor IS NOT NULL")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS review_schedules(
                    item_type TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    source_id TEXT NOT NULL DEFAULT '',
                    interval_days REAL NOT NULL DEFAULT 0,
                    ease_factor REAL NOT NULL DEFAULT 2.5,
                    reps INTEGER NOT NULL DEFAULT 0,
                    lapses INTEGER NOT NULL DEFAULT 0,
                    due_at TEXT NOT NULL,
                    last_reviewed_at TEXT,
                    last_rating TEXT,
                    updated_at TEXT NOT NULL,
                    PRIMARY KEY(item_type, item_id)
                )"""
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_review_due ON review_schedules(due_at)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_review_source ON review_schedules(source_id, item_type)")
            conn.execute(
                """CREATE TABLE IF NOT EXISTS vocabulary(
                    id TEXT PRIMARY KEY,
                    word_lower TEXT UNIQUE NOT NULL,
                    word TEXT NOT NULL,
                    phonetic TEXT NOT NULL DEFAULT '',
                    meanings_json TEXT NOT NULL DEFAULT '[]',
                    tags_json TEXT NOT NULL DEFAULT '[]',
                    lemma TEXT,
                    lemma_hint TEXT,
                    source_id TEXT,
                    page_id TEXT,
                    page_title TEXT NOT NULL DEFAULT '',
                    context_snippet TEXT NOT NULL DEFAULT '',
                    note TEXT NOT NULL DEFAULT '',
                    lookup_count INTEGER NOT NULL DEFAULT 1,
                    mastered INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                )"""
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_vocab_source ON vocabulary(source_id)")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_vocab_mastered ON vocabulary(mastered, updated_at DESC)")
            initialize_content_tables(conn)
            conn.execute("UPDATE media SET local_path = '_media/' || substr(local_path, 7) WHERE local_path LIKE 'media/%'")
            columns = {row[1] for row in conn.execute("PRAGMA table_info(import_tasks)")}
            for name, sql in {
                "source_id": "ALTER TABLE import_tasks ADD COLUMN source_id TEXT NOT NULL DEFAULT ''",
                "status": "ALTER TABLE import_tasks ADD COLUMN status TEXT NOT NULL DEFAULT 'queued'",
                "created_at": "ALTER TABLE import_tasks ADD COLUMN created_at TEXT NOT NULL DEFAULT ''",
                "updated_at": "ALTER TABLE import_tasks ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''",
            }.items():
                if name not in columns:
                    conn.execute(sql)
            conn.execute("CREATE INDEX IF NOT EXISTS idx_import_tasks_status ON import_tasks(status)")

    @contextmanager
    def db(self) -> Iterator[sqlite3.Connection]:
        if self._blocked:
            raise RuntimeError("资料恢复未完成，请检查磁盘并重启")
        if getattr(self._batch, "conn", None) is not None:
            yield self._batch.conn
            return
        # SQLite's transaction context alone leaves the file open until GC.
        with closing(sqlite3.connect(self.path, timeout=30)) as conn, conn:
            conn.execute("PRAGMA busy_timeout=30000")
            conn.execute("PRAGMA fullfsync=ON")
            conn.execute("PRAGMA synchronous=FULL" if self.single_file_safe_mode else "PRAGMA synchronous=EXTRA")
            conn.row_factory = sqlite3.Row
            yield conn

    def get_library_id(self) -> str:
        if self._library_id_cache:
            return self._library_id_cache
        with self.lock, self.db() as conn:
            row = conn.execute("SELECT value FROM app_meta WHERE key='library_id'").fetchone()
            if row and row["value"]:
                self._library_id_cache = str(row["value"])
                return self._library_id_cache
            lib_id = str(uuid.uuid4())
            conn.execute("INSERT OR IGNORE INTO app_meta(key, value) VALUES('library_id', ?)", (lib_id,))
            row = conn.execute("SELECT value FROM app_meta WHERE key='library_id'").fetchone()
            self._library_id_cache = str(row["value"]) if row and row["value"] else lib_id
            return self._library_id_cache

    def checkpoint(self, mode: str = "TRUNCATE") -> dict[str, Any]:
        """Flush WAL frames into the main database file so the DB can be safely copied/ejected."""
        safe_mode = mode.upper() if mode.upper() in ("PASSIVE", "FULL", "RESTART", "TRUNCATE") else "TRUNCATE"
        with self.lock:
            if self._blocked:
                return {"ok": False, "journalMode": self.journal_mode, "busy": 1, "log": 0, "checkpointed": 0}
            with closing(sqlite3.connect(self.path, timeout=30)) as conn:
                conn.execute("PRAGMA busy_timeout=30000")
                row = conn.execute(f"PRAGMA wal_checkpoint({safe_mode})").fetchone()
                current_jm = str(conn.execute("PRAGMA journal_mode").fetchone()[0]).upper()
            busy, log_frames, checkpointed = (int(row[0]), int(row[1]), int(row[2])) if row else (0, 0, 0)
            return {
                "ok": busy == 0,
                "journalMode": current_jm,
                "busy": busy,
                "log": log_frames,
                "checkpointed": checkpointed,
            }

    def _notify_search(self, method: str, *args: Any, **kwargs: Any) -> None:
        idx = self.search_index
        if idx is None:
            return
        try:
            getattr(idx, method)(*args, **kwargs)
        except Exception:
            logger.warning("Search index sync %s failed", method, exc_info=True)

    def save_source(self, source: SourceConfig) -> None:
        now = utc_now()
        with self.lock, self.db() as conn:
            conn.execute("INSERT INTO sources(id,payload,created_at,updated_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at", (source.id, json.dumps(source.as_dict(), ensure_ascii=False), now, now))
        self._notify_search("sync_source_metadata", source.id)

    @staticmethod
    def _source_row(row: sqlite3.Row, *, include_archived_at: bool = False) -> dict[str, Any]:
        item = json.loads(row["payload"])
        item["groupId"] = row["group_id"] or None
        item["pinned"] = bool(row["pinned"])
        if row["pinned"] and row["pinned_at"]:
            item["pinnedAt"] = row["pinned_at"]
        else:
            item.pop("pinnedAt", None)
        if include_archived_at and row["archived_at"]:
            item["archivedAt"] = row["archived_at"]
        return item

    def list_sources(self, archived=False) -> list[dict[str, Any]]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT payload, archived_at, group_id, pinned, pinned_at FROM sources WHERE archived=? ORDER BY created_at",
                (int(archived),),
            ).fetchall()
        return [self._source_row(row, include_archived_at=bool(archived)) for row in rows]

    def get_source(self, source_id: str) -> dict[str, Any] | None:
        with self.db() as conn:
            row = conn.execute(
                "SELECT payload, archived, archived_at, group_id, pinned, pinned_at FROM sources WHERE id=?",
                (source_id,),
            ).fetchone()
        if not row:
            return None
        return self._source_row(row, include_archived_at=bool(row["archived"]))

    @staticmethod
    def _group_row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"],
            "name": row["name"],
            "sortOrder": int(row["sort_order"] or 0),
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"] or row["created_at"],
        }

    @staticmethod
    def _normalize_group_name(name: Any) -> str:
        if not isinstance(name, str):
            raise ValueError("书架名称应为文本")
        cleaned = name.strip()
        if not cleaned:
            raise ValueError("请输入书架名称")
        if len(cleaned) > 40:
            raise ValueError("书架名称不能超过 40 个字符")
        return cleaned

    def list_source_groups(self) -> list[dict[str, Any]]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups ORDER BY sort_order ASC, created_at ASC"
            ).fetchall()
        return [self._group_row(row) for row in rows]

    def get_source_group(self, group_id: str) -> dict[str, Any] | None:
        with self.db() as conn:
            row = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups WHERE id=?",
                (group_id,),
            ).fetchone()
        return self._group_row(row) if row else None

    def create_source_group(self, name: Any) -> dict[str, Any]:
        cleaned = self._normalize_group_name(name)
        now = utc_now()
        with self.lock, self.db() as conn:
            dup = conn.execute(
                "SELECT 1 FROM source_groups WHERE lower(name)=lower(?)",
                (cleaned,),
            ).fetchone()
            if dup:
                raise ValueError("已存在同名书架")
            max_order = conn.execute("SELECT COALESCE(MAX(sort_order), -1) FROM source_groups").fetchone()[0]
            group_id = f"group-{uuid.uuid4().hex[:12]}"
            conn.execute(
                "INSERT INTO source_groups(id, name, sort_order, created_at, updated_at) VALUES(?,?,?,?,?)",
                (group_id, cleaned, int(max_order) + 1, now, now),
            )
            row = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups WHERE id=?",
                (group_id,),
            ).fetchone()
        return self._group_row(row)

    def update_source_group(
        self,
        group_id: str,
        *,
        name: Any = None,
        sort_order: Any = None,
    ) -> dict[str, Any]:
        now = utc_now()
        with self.lock, self.db() as conn:
            existing = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups WHERE id=?",
                (group_id,),
            ).fetchone()
            if not existing:
                raise LookupError("书架不存在")
            next_name = existing["name"]
            if name is not None:
                next_name = self._normalize_group_name(name)
                dup = conn.execute(
                    "SELECT 1 FROM source_groups WHERE lower(name)=lower(?) AND id<>?",
                    (next_name, group_id),
                ).fetchone()
                if dup:
                    raise ValueError("已存在同名书架")
            next_order = int(existing["sort_order"] or 0)
            if sort_order is not None:
                if isinstance(sort_order, bool) or not isinstance(sort_order, int):
                    raise ValueError("排序值应为整数")
                next_order = sort_order
            conn.execute(
                "UPDATE source_groups SET name=?, sort_order=?, updated_at=? WHERE id=?",
                (next_name, next_order, now, group_id),
            )
            row = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups WHERE id=?",
                (group_id,),
            ).fetchone()
        return self._group_row(row)

    def delete_source_group(self, group_id: str) -> dict[str, Any]:
        """Delete a shelf group and move all its sources back to ungrouped (never deletes sources)."""
        now = utc_now()
        with self.lock, self.db() as conn:
            existing = conn.execute("SELECT id FROM source_groups WHERE id=?", (group_id,)).fetchone()
            if not existing:
                raise LookupError("书架不存在")
            cur = conn.execute(
                "UPDATE sources SET group_id=NULL, updated_at=? WHERE group_id=?",
                (now, group_id),
            )
            ungrouped_count = int(cur.rowcount or 0)
            conn.execute("DELETE FROM source_groups WHERE id=?", (group_id,))
        self._notify_search("clear_group", group_id)
        return {"id": group_id, "ungroupedCount": ungrouped_count}

    def set_source_pinned(self, source_id: str, pinned: Any) -> dict[str, Any]:
        if not isinstance(pinned, bool):
            raise ValueError("pinned 参数应为布尔值")
        now = utc_now()
        pinned_at = now if pinned else None
        with self.lock, self.db() as conn:
            row = conn.execute("SELECT archived FROM sources WHERE id=?", (source_id,)).fetchone()
            if not row or row["archived"]:
                raise LookupError("资料源不存在或已移入回收站")
            conn.execute(
                "UPDATE sources SET pinned=?, pinned_at=?, updated_at=? WHERE id=?",
                (int(pinned), pinned_at, now, source_id),
            )
            updated = conn.execute(
                "SELECT payload, archived, archived_at, group_id, pinned, pinned_at FROM sources WHERE id=?",
                (source_id,),
            ).fetchone()
        return self._source_row(updated)

    def set_source_group(self, source_id: str, group_id: Any) -> dict[str, Any]:
        if group_id is not None and not isinstance(group_id, str):
            raise ValueError("书架 ID 应为文本或空")
        target_group = (group_id or "").strip() or None
        now = utc_now()
        with self.lock, self.db() as conn:
            row = conn.execute("SELECT archived FROM sources WHERE id=?", (source_id,)).fetchone()
            if not row or row["archived"]:
                raise LookupError("资料源不存在或已移入回收站")
            if target_group is not None:
                exists = conn.execute("SELECT 1 FROM source_groups WHERE id=?", (target_group,)).fetchone()
                if not exists:
                    raise LookupError("目标书架不存在")
            conn.execute(
                "UPDATE sources SET group_id=?, updated_at=? WHERE id=?",
                (target_group, now, source_id),
            )
            updated = conn.execute(
                "SELECT payload, archived, archived_at, group_id, pinned, pinned_at FROM sources WHERE id=?",
                (source_id,),
            ).fetchone()
        self._notify_search("sync_source_metadata", source_id)
        return self._source_row(updated)

    def set_archived(self, source_id: str, archived: bool) -> None:
        now = utc_now()
        archived_at = now if archived else None
        with self.lock, self.db() as conn:
            result = conn.execute(
                "UPDATE sources SET archived=?, archived_at=?, updated_at=? WHERE id=? AND archived<>?",
                (int(archived), archived_at, now, source_id, int(archived)),
            )
            if not result.rowcount:
                raise LookupError("资料源不存在或状态已改变")
        if archived:
            self._notify_search("delete_source", source_id)
        else:
            self._notify_search("rebuild_source", source_id)

    def purge_source_records(self, source_id: str) -> list[str]:
        """Atomically delete all database records belonging to an archived source."""
        with self.lock, self.db() as conn:
            row = conn.execute("SELECT archived FROM sources WHERE id=?", (source_id,)).fetchone()
            if not row:
                raise LookupError("资料源不存在")
            if not row["archived"]:
                raise ValueError("请先将资料源移入回收站后再彻底删除")
            task_ids = [r[0] for r in conn.execute("SELECT id FROM import_tasks WHERE source_id=?", (source_id,)).fetchall()]
            for batch in _chunked(task_ids):
                placeholders = ",".join("?" * len(batch))
                conn.execute(f"DELETE FROM diagnostics WHERE task_id IN ({placeholders})", batch)
            conn.execute("DELETE FROM import_tasks WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM chapter_edits WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM chapter_edit_history WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM review_schedules WHERE source_id=? AND item_type IN ('cloze','chapter')", (source_id,))
            conn.execute("UPDATE vocabulary SET source_id=NULL, page_id=NULL WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM notes WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM chapter_orders WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM reading_states WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM imported_pages WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM page_versions WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM imported_assets WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM sources WHERE id=?", (source_id,))
        self._notify_search("delete_source", source_id)
        return task_ids

    def delete_empty_file_source(self, source_id: str, *, root: Path | None = None) -> bool:
        """Roll back a newly created file source that failed before publishing manifest.json.

        Keeps import_tasks and diagnostics rows so the failure remains inspectable in task history.
        Allows cleaning unpublished imported_pages rows when no manifest.json exists and chapter_edits == 0.
        Returns True if the empty/unpublished source row was removed.
        """
        content_root = root if root is not None else self.content_root
        manifest_exists = bool(content_root and (content_root / source_id / "manifest.json").is_file())
        with self.lock, self.db() as conn:
            row = conn.execute("SELECT payload FROM sources WHERE id=?", (source_id,)).fetchone()
            if not row:
                return False
            try:
                payload = json.loads(row["payload"] or "{}")
            except (TypeError, ValueError):
                return False
            from .models import is_upload_source
            if not is_upload_source(payload):
                return False
            page_count = conn.execute(
                "SELECT COUNT(*) FROM imported_pages WHERE source_id=?", (source_id,)
            ).fetchone()[0]
            edit_count = conn.execute(
                "SELECT COUNT(*) FROM chapter_edits WHERE source_id=?", (source_id,)
            ).fetchone()[0]
            if edit_count > 0:
                return False
            if page_count > 0 and (manifest_exists or content_root is None):
                return False
            conn.execute("DELETE FROM imported_pages WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM page_versions WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM imported_assets WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM chapter_orders WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM reading_states WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM notes WHERE source_id=?", (source_id,))
            conn.execute("DELETE FROM sources WHERE id=?", (source_id,))
        self._notify_search("delete_source", source_id)
        return True

    def is_archived(self, source_id):
        with self.db() as conn:
            row = conn.execute("SELECT archived FROM sources WHERE id=?", (source_id,)).fetchone()
            return bool(row and row[0])

    def delete_history(self, task_id):
        with self.lock, self.db() as conn:
            conn.execute("DELETE FROM diagnostics WHERE task_id=?", (task_id,))
            conn.execute("DELETE FROM import_tasks WHERE id=?", (task_id,))

    def save(self, task: ImportProgress) -> None:
        now = utc_now()
        task.updated_at = now
        task.created_at = task.created_at or now
        payload = json.dumps(task.as_dict(), ensure_ascii=False)
        with self.lock, self.db() as conn:
            conn.execute("INSERT INTO import_tasks(id,payload,source_id,status,created_at,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,source_id=excluded.source_id,status=excluded.status,updated_at=excluded.updated_at", (task.task_id, payload, task.source_id, task.status, task.created_at, now))

    @staticmethod
    def _task(payload: str) -> ImportProgress:
        data = json.loads(payload)
        data["task_id"] = data.pop("id", data.get("task_id", ""))
        data["source_id"] = data.pop("sourceId", data.get("source_id", ""))
        data["started_at"] = data.pop("startedAt", data.get("started_at"))
        data["finished_at"] = data.pop("finishedAt", data.get("finished_at"))
        data["created_at"] = data.pop("createdAt", data.get("created_at"))
        data["updated_at"] = data.pop("updatedAt", data.get("updated_at"))
        return ImportProgress(**{key: value for key, value in data.items() if key in ImportProgress.__dataclass_fields__})

    def get(self, task_id: str) -> ImportProgress | None:
        with self.db() as conn:
            row = conn.execute("SELECT payload FROM import_tasks WHERE id=?", (task_id,)).fetchone()
        return self._task(row[0]) if row else None

    def recover(self) -> list[ImportProgress]:
        with self.db() as conn:
            rows = conn.execute("SELECT payload FROM import_tasks ORDER BY updated_at DESC").fetchall()
        return [self._task(row[0]) for row in rows]

    def save_page(self, task_id: str, source_id: str, page: dict[str, Any], status: str = "succeeded",
                  error: str | None = None, version_path: str | None = None, *, snapshot_version: int = 0,
                  asset_refs: list[str] | None = None) -> None:
        refs = json.dumps(asset_refs, ensure_ascii=False) if asset_refs is not None else None
        with self.lock, self.db() as conn:
            old = conn.execute("SELECT version, checksum FROM imported_pages WHERE source_id=? AND id=?", (source_id, page["id"])).fetchone()
            version = int(old[0]) if old else 0
            if old and old[1] != page.get("checksum"):
                version += 1
            elif not old:
                version = 1
            conn.execute(
                """INSERT INTO imported_pages(id,task_id,source_id,parent_id,title,slug,page_type,original_url,
                       local_path,checksum,status,error,version,updated_at,snapshot_version,catalog_order,asset_refs)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,id) DO UPDATE SET
                       task_id=excluded.task_id,page_type=excluded.page_type,parent_id=excluded.parent_id,
                       title=excluded.title,slug=excluded.slug,original_url=excluded.original_url,
                       local_path=excluded.local_path,checksum=excluded.checksum,status=excluded.status,
                       error=excluded.error,version=excluded.version,updated_at=excluded.updated_at,
                       snapshot_version=excluded.snapshot_version,catalog_order=excluded.catalog_order,
                       asset_refs=excluded.asset_refs""",
                (page["id"], task_id, source_id, page.get("parent_id"), page.get("title", ""), page.get("slug", ""),
                 page.get("page_type", "article"), page["original_url"], page["local_path"], page.get("checksum"),
                 status, error, version, utc_now(), snapshot_version, page.get("order"), refs),
            )
            if status == "succeeded" and page.get("checksum"):
                conn.execute("INSERT OR IGNORE INTO page_versions(id,page_id,source_id,version,checksum,local_path,captured_at,change_type) VALUES(?,?,?,?,?,?,?,?)", (f"{page['id']}:{version}", page["id"], source_id, version, page["checksum"], version_path or page["local_path"], utc_now(), "created" if version == 1 else "updated"))

    def list_versions(self, source_id: str, page_id: str) -> list[dict[str, Any]]:
        with self.db() as conn:
            return [dict(row) for row in conn.execute("SELECT * FROM page_versions WHERE source_id=? AND page_id=? ORDER BY version DESC", (source_id, page_id)).fetchall()]

    def add_diagnostic(self, task_id: str | None, level: str, code: str, message: str, context: dict[str, Any] | None = None) -> None:
        with self.lock, self.db() as conn:
            conn.execute("INSERT INTO diagnostics(task_id,level,code,message,context,created_at) VALUES(?,?,?,?,?,?)", (task_id, level, code, message, json.dumps(context or {}, ensure_ascii=False), utc_now()))

    def prune_expired_diagnostics(
        self,
        *,
        retention_days: int | None = None,
        now: datetime | None = None,
    ) -> int:
        days = get_history_retention_days() if retention_days is None else max(1, int(retention_days))
        current = now or datetime.now(timezone.utc)
        cutoff = current - timedelta(days=days)
        with self.lock, self.db() as conn:
            rows = conn.execute("SELECT id, created_at FROM diagnostics").fetchall()
            expired_ids = [
                row["id"]
                for row in rows
                if (ts := _parse_iso(row["created_at"])) is not None and ts < cutoff
            ]
            for batch in _chunked(expired_ids):
                placeholders = ",".join("?" * len(batch))
                conn.execute(f"DELETE FROM diagnostics WHERE id IN ({placeholders})", batch)
            return len(expired_ids)

    def prune_expired_tasks(
        self,
        *,
        retention_days: int | None = None,
        now: datetime | None = None,
        protected_ids: set[str] | frozenset[str] = frozenset(),
    ) -> list[str]:
        """Delete finished import tasks older than retention_days. Active tasks and learning data are never touched."""
        days = get_history_retention_days() if retention_days is None else max(1, int(retention_days))
        current = now or datetime.now(timezone.utc)
        cutoff = current - timedelta(days=days)
        with self.lock, self.db() as conn:
            rows = conn.execute("SELECT id, status, payload, updated_at, created_at FROM import_tasks").fetchall()
            expired_ids: list[str] = []
            for row in rows:
                task_id = row["id"]
                if task_id in protected_ids or row["status"] in ACTIVE_IMPORT_STATUSES:
                    continue
                payload_ts = None
                try:
                    data = json.loads(row["payload"]) if row["payload"] else {}
                    if isinstance(data, dict):
                        payload_ts = data.get("finishedAt") or data.get("finished_at") or data.get("updatedAt") or data.get("updated_at") or data.get("createdAt") or data.get("created_at")
                except ValueError:
                    payload_ts = None
                ts = _parse_iso(payload_ts) or _parse_iso(row["updated_at"]) or _parse_iso(row["created_at"])
                if ts is not None and ts < cutoff:
                    expired_ids.append(task_id)
            for batch in _chunked(expired_ids):
                placeholders = ",".join("?" * len(batch))
                conn.execute(f"DELETE FROM import_tasks WHERE id IN ({placeholders})", batch)
            return expired_ids

    def clear_diagnostics(self, task_id: str | None = None) -> int:
        with self.lock, self.db() as conn:
            if task_id:
                cur = conn.execute("DELETE FROM diagnostics WHERE task_id=?", (task_id,))
            else:
                cur = conn.execute("DELETE FROM diagnostics")
            return int(cur.rowcount or 0)

    def clear_finished_tasks(
        self,
        *,
        protected_ids: set[str] | frozenset[str] = frozenset(),
    ) -> list[str]:
        """Delete all finished import task records while preserving queued/running/active tasks and all learning data."""
        with self.lock, self.db() as conn:
            rows = conn.execute("SELECT id, status FROM import_tasks").fetchall()
            removable = [
                row["id"]
                for row in rows
                if row["id"] not in protected_ids and row["status"] not in ACTIVE_IMPORT_STATUSES
            ]
            for batch in _chunked(removable):
                placeholders = ",".join("?" * len(batch))
                conn.execute(f"DELETE FROM import_tasks WHERE id IN ({placeholders})", batch)
            return removable

    def content_counts(self) -> dict[str, int]:
        self.prune_expired_diagnostics()
        with self.db() as conn:
            row = conn.execute("""SELECT
                (SELECT count(*) FROM imported_pages WHERE status='succeeded') AS pages,
                (SELECT count(*) FROM imported_assets) AS assets,
                (SELECT count(*) FROM diagnostics WHERE level='error') AS errors,
                (SELECT count(*) FROM diagnostics WHERE level IN ('warning', 'warn')) AS warnings""").fetchone()
            return dict(row)

    def list_diagnostics(self, task_id: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        self.prune_expired_diagnostics()
        with self.db() as conn:
            query = "SELECT * FROM diagnostics WHERE task_id=? ORDER BY id DESC LIMIT ?" if task_id else "SELECT * FROM diagnostics ORDER BY id DESC LIMIT ?"
            rows = conn.execute(query, (task_id, limit) if task_id else (limit,)).fetchall()
        return [dict(row) for row in rows]

    def completed_record(self, task_id: str, page_id: str) -> dict[str, Any] | None:
        with self.db() as conn:
            row = conn.execute(
                "SELECT id, source_id, parent_id, title, slug, page_type, original_url, local_path, checksum "
                "FROM imported_pages WHERE id=? AND task_id=? AND status='succeeded'", (page_id, task_id)
            ).fetchone()
            return dict(row) if row else None

    def completed_pages(self, task_id: str, source_id: str, *, snapshot_version: int | None = None) -> dict[str, dict[str, Any]]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT id, source_id, parent_id, title, slug, page_type, original_url, local_path, checksum, "
                "catalog_order AS [order], asset_refs "
                "FROM imported_pages WHERE source_id=? AND task_id=? AND status='succeeded' "
                "AND (? IS NULL OR snapshot_version=?)",
                (source_id, task_id, snapshot_version, snapshot_version),
            )
            result = {}
            for row in rows:
                page = dict(row)
                try:
                    refs = json.loads(page["asset_refs"]) if page["asset_refs"] else None
                except ValueError:
                    refs = None
                page["asset_refs"] = refs if isinstance(refs, list) and all(isinstance(x, str) for x in refs) else None
                result[page["id"]] = page
            return result

    def page_completed(self, task_id: str, page_id: str) -> bool:
        with self.db() as conn:
            row = conn.execute("SELECT status FROM imported_pages WHERE id=? AND task_id=?", (page_id, task_id)).fetchone()
        return bool(row and row[0] == "succeeded")

    def source_page_completed(self, source_id: str, page_id: str) -> bool:
        with self.db() as conn:
            row = conn.execute("SELECT status FROM imported_pages WHERE id=? AND source_id=?", (page_id, source_id)).fetchone()
        return bool(row and row[0] == "succeeded")

    def asset_index(self, source_id: str) -> dict[str, sqlite3.Row]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT local_path, original_url, size, checksum FROM imported_assets WHERE source_id=?",
                (source_id,),
            )
            return {row["local_path"]: row for row in rows}

    def save_asset(self, task_id: str, source_id: str, asset: dict[str, Any]) -> None:
        self.save_assets(task_id, source_id, [asset])

    def delete_assets_by_paths(self, source_id: str, local_paths: list[str]) -> int:
        paths = [p for p in local_paths if isinstance(p, str) and p]
        if not paths:
            return 0
        placeholders = ",".join("?" for _ in paths)
        with self.lock, self.db() as conn:
            cur = conn.execute(
                f"DELETE FROM imported_assets WHERE source_id=? AND local_path IN ({placeholders})",
                (source_id, *paths),
            )
            return cur.rowcount

    def save_assets(self, task_id: str, source_id: str, assets: list[dict[str, Any]]) -> None:
        if not assets:
            return
        now = utc_now()
        with self.lock, self.db() as conn:
            conn.executemany(
                """INSERT INTO imported_assets(id,task_id,source_id,original_url,local_path,content_type,size,checksum,updated_at)
                   VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,id) DO UPDATE SET
                   task_id=excluded.task_id,local_path=excluded.local_path,content_type=excluded.content_type,
                   size=excluded.size,checksum=excluded.checksum,updated_at=excluded.updated_at""",
                ((asset["id"], task_id, source_id, asset["original_url"], asset["local_path"],
                  asset.get("content_type"), asset["size"], asset["checksum"], now) for asset in assets),
            )

    def save_media(self, media: dict[str, Any]) -> None:
        with self.lock, self.db() as conn:
            conn.execute("INSERT OR REPLACE INTO media(id,filename,content_type,local_path,size,checksum,created_at) VALUES(?,?,?,?,?,?,?)", tuple(media[key] for key in ("id", "filename", "content_type", "local_path", "size", "checksum", "created_at")))

    @staticmethod
    def _note_row(row: sqlite3.Row) -> dict[str, Any]:
        item = dict(row)
        item["anchor"] = json.loads(item["anchor"]) if item.get("anchor") else None
        color = item.get("color")
        item["color"] = color if color in VALID_NOTE_COLORS else "amber"
        style = item.get("style")
        item["style"] = style if style in VALID_NOTE_STYLES else "highlight"
        raw_tags = item.get("tags")
        try:
            item["tags"] = normalize_note_tags(raw_tags)
        except ValueError:
            item["tags"] = []
        item["cloze"] = bool(item.get("cloze") or 0)
        return item

    def list_notes(self, source_id: str, page_id: str) -> list[dict[str, Any]]:
        with self.db() as conn:
            rows = conn.execute(
                "SELECT * FROM notes WHERE source_id=? AND page_id=? ORDER BY updated_at DESC",
                (source_id, page_id),
            ).fetchall()
            return [self._note_row(row) for row in rows]

    def list_source_notes(
        self,
        source_id: str,
        *,
        color: str | None = None,
        tag: str | None = None,
        query: str | None = None,
        cloze_only: bool = False,
    ) -> list[dict[str, Any]]:
        return self.list_notes_filtered(
            source_id=source_id,
            color=color,
            tag=tag,
            query=query,
            cloze_only=cloze_only,
        )

    def list_notes_filtered(
        self,
        *,
        source_id: str | None = None,
        page_id: str | None = None,
        color: str | None = None,
        tag: str | None = None,
        query: str | None = None,
        cloze_only: bool = False,
    ) -> list[dict[str, Any]]:
        if color:
            color = normalize_note_color(color)
        with self.db() as conn:
            if source_id:
                if page_id:
                    rows = conn.execute(
                        "SELECT * FROM notes WHERE source_id=? AND page_id=? ORDER BY updated_at DESC",
                        (source_id, page_id),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        "SELECT * FROM notes WHERE source_id=? ORDER BY updated_at DESC",
                        (source_id,),
                    ).fetchall()
            else:
                if page_id:
                    rows = conn.execute(
                        """SELECT n.*
                           FROM notes n
                           JOIN sources s ON s.id = n.source_id
                           WHERE s.archived = 0
                             AND n.page_id = ?
                             AND NOT EXISTS (
                               SELECT 1 FROM chapter_edits ce
                               WHERE ce.source_id = n.source_id AND ce.id = n.page_id AND ce.deleted = 1
                             )
                           ORDER BY n.updated_at DESC""",
                        (page_id,),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """SELECT n.*
                           FROM notes n
                           JOIN sources s ON s.id = n.source_id
                           WHERE s.archived = 0
                             AND NOT EXISTS (
                               SELECT 1 FROM chapter_edits ce
                               WHERE ce.source_id = n.source_id AND ce.id = n.page_id AND ce.deleted = 1
                             )
                           ORDER BY n.updated_at DESC"""
                    ).fetchall()
        notes = [self._note_row(row) for row in rows]
        if cloze_only:
            notes = [n for n in notes if n["cloze"]]
        if color:
            notes = [n for n in notes if n["color"] == color]
        if tag:
            needle_tag = tag.strip()
            if needle_tag:
                notes = [n for n in notes if needle_tag in n["tags"]]
        if query:
            needle = query.strip().lower()
            if needle:
                notes = [
                    n for n in notes
                    if needle in (
                        f"{n.get('page_title', '')} {n.get('quote', '')} {n.get('content', '')} {' '.join(n.get('tags', []))}"
                    ).lower()
                ]
        return notes

    def get_note(self, note_id: str) -> dict[str, Any] | None:
        with self.db() as conn:
            row = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
            return self._note_row(row) if row else None

    @staticmethod
    def _encode_anchor(anchor: Any) -> str | None:
        if anchor is None:
            return None
        if not isinstance(anchor, dict):
            raise ValueError("选区格式无效")
        exact, start = anchor.get("exact"), anchor.get("start")
        if (
            not isinstance(exact, str)
            or not exact
            or type(start) is not int
            or start < 0
            or not all(isinstance(anchor.get(k), str) for k in ("prefix", "suffix"))
        ):
            raise ValueError("选区位置无效")
        return json.dumps({k: anchor[k] for k in ("start", "exact", "prefix", "suffix")}, ensure_ascii=False)

    def save_note(self, note: dict[str, Any], *, allow_anchor_merge: bool = True) -> dict[str, Any]:
        anchor = note.get("anchor")
        encoded = self._encode_anchor(anchor)
        content = note.get("content", "")
        if content is None:
            content = ""
        if not isinstance(content, str):
            raise ValueError("笔记内容应为文本")
        quote = note.get("quote", "")
        if not isinstance(quote, str):
            raise ValueError("选区原文应为文本")
        with self.lock, self.db() as conn:
            saved = conn.execute(
                "SELECT source_id,page_id,updated_at,color,style,tags,cloze FROM notes WHERE id=?",
                (note["id"],),
            ).fetchone()
            if saved and (saved["source_id"], saved["page_id"]) != (note["source_id"], note["page_id"]):
                raise NoteConflict("该笔记属于其他章节")
            expected = note.get("previousUpdate")
            if expected is not None and (not saved or saved["updated_at"] != expected):
                raise NoteConflict("便利贴已在其他窗口更新或删除，请复制草稿并刷新。")
            existing = None
            if encoded:
                existing = conn.execute(
                    "SELECT id,created_at,color,style,tags,cloze FROM notes WHERE source_id=? AND page_id=? AND anchor=?",
                    (note["source_id"], note["page_id"], encoded),
                ).fetchone()
                if existing and existing["id"] != note["id"]:
                    if not allow_anchor_merge:
                        raise NoteConflict("目标选区已存在其他批注，请调整划选范围或先处理已有批注。")
                    note = {**note, "id": existing["id"], "created_at": existing["created_at"]}
                elif existing:
                    note = {**note, "id": existing["id"], "created_at": existing["created_at"]}
            prev = existing or saved
            color = normalize_note_color(
                note.get("color") if "color" in note else (prev["color"] if prev else "amber")
            )
            style = normalize_note_style(
                note.get("style") if "style" in note else (prev["style"] if prev else "highlight")
            )
            tags = normalize_note_tags(
                note.get("tags") if "tags" in note else (prev["tags"] if prev else [])
            )
            cloze_raw = note.get("cloze") if "cloze" in note else (prev["cloze"] if prev else 0)
            if not isinstance(cloze_raw, (bool, int)):
                raise ValueError("cloze 参数应为布尔值")
            cloze = int(bool(cloze_raw))
            tags_json = json.dumps(tags, ensure_ascii=False)
            now = utc_now()
            created_at = note.get("created_at") or now
            updated_at = note.get("updated_at") or now
            conn.execute(
                """INSERT INTO notes(id,source_id,page_id,page_title,quote,content,created_at,updated_at,anchor,color,style,tags,cloze)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(id) DO UPDATE SET
                     page_title=excluded.page_title,
                     quote=excluded.quote,
                     content=excluded.content,
                     updated_at=excluded.updated_at,
                     anchor=COALESCE(excluded.anchor,notes.anchor),
                     color=excluded.color,
                     style=excluded.style,
                     tags=excluded.tags,
                     cloze=excluded.cloze""",
                (
                    note["id"],
                    note["source_id"],
                    note["page_id"],
                    note.get("page_title") or "",
                    quote,
                    content,
                    created_at,
                    updated_at,
                    encoded,
                    color,
                    style,
                    tags_json,
                    cloze,
                ),
            )
            if not cloze:
                conn.execute(
                    "DELETE FROM review_schedules WHERE item_type='cloze' AND item_id=?",
                    (note["id"],),
                )
            row = conn.execute("SELECT * FROM notes WHERE id=?", (note["id"],)).fetchone()
            saved_note = self._note_row(row)
        self._notify_search("sync_note", saved_note["id"])
        return saved_note

    def update_note(self, note_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        with self.lock:
            with self.db() as conn:
                row = conn.execute("SELECT * FROM notes WHERE id=?", (note_id,)).fetchone()
                if not row:
                    raise LookupError("标注不存在")
                expected = changes.get("previousUpdate")
                if expected is not None and row["updated_at"] != expected:
                    raise NoteConflict("便利贴已在其他窗口更新或删除，请复制草稿并刷新。")
                current = self._note_row(row)
                merged = {
                    **current,
                    "id": note_id,
                    "source_id": current["source_id"],
                    "page_id": current["page_id"],
                    "page_title": changes["page_title"] if "page_title" in changes else current["page_title"],
                    "quote": changes["quote"] if "quote" in changes else current["quote"],
                    "content": changes["content"] if "content" in changes else current["content"],
                    "color": changes["color"] if "color" in changes else current["color"],
                    "style": changes["style"] if "style" in changes else current["style"],
                    "tags": changes["tags"] if "tags" in changes else current["tags"],
                    "cloze": changes["cloze"] if "cloze" in changes else current["cloze"],
                    "anchor": changes["anchor"] if "anchor" in changes else current["anchor"],
                    "created_at": current["created_at"],
                    "updated_at": changes.get("updated_at") or utc_now(),
                }
            return self.save_note(merged, allow_anchor_merge=False)

    def delete_note(self, note_id: str) -> None:
        with self.lock, self.db() as conn:
            conn.execute("DELETE FROM review_schedules WHERE item_type='cloze' AND item_id=?", (note_id,))
            conn.execute("DELETE FROM notes WHERE id=?", (note_id,))
        self._notify_search("delete_note", note_id)

    def get_meta(self, key: str, default: str | None = None) -> str | None:
        with self.db() as conn:
            row = conn.execute("SELECT value FROM app_meta WHERE key=?", (key,)).fetchone()
        return row["value"] if row else default

    def get_meta_many(self, keys: tuple[str, ...] | list[str]) -> dict[str, str]:
        if not keys:
            return {}
        placeholders = ",".join("?" * len(keys))
        with self.db() as conn:
            rows = conn.execute(
                f"SELECT key, value FROM app_meta WHERE key IN ({placeholders})",
                tuple(keys),
            ).fetchall()
        return {row["key"]: row["value"] for row in rows}

    def set_meta(self, key: str, value: str) -> None:
        with self.lock, self.db() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO app_meta(key, value) VALUES(?, ?)",
                (key, str(value)),
            )

    def set_meta_many(self, pairs: dict[str, str]) -> None:
        if not pairs:
            return
        with self.lock, self.db() as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO app_meta(key, value) VALUES(?, ?)",
                [(k, str(v)) for k, v in pairs.items()],
            )
