"""Lightweight 3-grade SM-2 review scheduling and vocabulary book service."""
from __future__ import annotations

import json
import sqlite3
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from .chapters import Chapters
from .dictionary import DictionaryService, clean_query
from .task_store import TaskStore, _parse_iso, utc_now

VALID_ITEM_TYPES = frozenset({"cloze", "chapter", "vocab"})
VALID_RATINGS = frozenset({"again", "hard", "good"})
DEFAULT_EASE_FACTOR = 2.5


def compute_next_schedule(
    current: dict[str, Any] | None,
    rating: str,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Compute next lightweight SM-2 schedule for 3-grade rating: again / hard / good."""
    if not isinstance(rating, str) or rating not in VALID_RATINGS:
        raise ValueError("评分仅支持 again、hard 或 good")

    current_dt = now or datetime.now(timezone.utc)
    if current_dt.tzinfo is None:
        current_dt = current_dt.replace(tzinfo=timezone.utc)
    now_iso = current_dt.isoformat()

    reps = int((current or {}).get("reps") or 0)
    lapses = int((current or {}).get("lapses") or 0)
    interval_days = float((current or {}).get("interval_days", (current or {}).get("intervalDays", 0.0)) or 0.0)
    ease_factor = float((current or {}).get("ease_factor", (current or {}).get("easeFactor", DEFAULT_EASE_FACTOR)) or DEFAULT_EASE_FACTOR)

    if rating == "again":
        next_reps = 0
        next_lapses = lapses + 1
        next_ef = max(1.3, round(ease_factor - 0.20, 2))
        next_interval = 0.0
        due_dt = current_dt + timedelta(minutes=10)
    elif rating == "hard":
        next_ef = max(1.3, round(ease_factor - 0.15, 2))
        next_lapses = lapses
        if reps == 0:
            next_interval = 1.0
            next_reps = 1
        else:
            next_interval = max(1.0, round(interval_days * 1.2, 1))
            next_reps = reps + 1
        due_dt = current_dt + timedelta(days=next_interval)
    else:  # good
        next_ef = min(2.8, round(ease_factor + 0.05, 2))
        next_lapses = lapses
        if reps == 0:
            next_interval = 1.0
        elif reps == 1:
            next_interval = 3.0
        else:
            next_interval = max(1.0, round(interval_days * next_ef, 1))
        next_reps = reps + 1
        due_dt = current_dt + timedelta(days=next_interval)

    return {
        "intervalDays": next_interval,
        "easeFactor": next_ef,
        "reps": next_reps,
        "lapses": next_lapses,
        "dueAt": due_dt.isoformat(),
        "lastReviewedAt": now_iso,
        "lastRating": rating,
        "updatedAt": now_iso,
    }


def _schedule_dict(row: sqlite3.Row | None, fallback_due: str) -> dict[str, Any]:
    if row is None:
        return {
            "intervalDays": 0.0,
            "easeFactor": DEFAULT_EASE_FACTOR,
            "reps": 0,
            "lapses": 0,
            "dueAt": fallback_due,
            "lastReviewedAt": None,
            "lastRating": None,
        }
    return {
        "intervalDays": float(row["interval_days"] or 0.0),
        "easeFactor": float(row["ease_factor"] or DEFAULT_EASE_FACTOR),
        "reps": int(row["reps"] or 0),
        "lapses": int(row["lapses"] or 0),
        "dueAt": str(row["due_at"] or fallback_due),
        "lastReviewedAt": row["last_reviewed_at"],
        "lastRating": row["last_rating"],
    }


def _normalize_meanings(value: Any) -> list[dict[str, str]]:
    if value is None:
        return []
    raw = value
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            raw = json.loads(stripped)
        except ValueError:
            return [{"pos": "", "text": stripped}]
    if not isinstance(raw, list):
        raise ValueError("meanings 应为释义列表")
    cleaned: list[dict[str, str]] = []
    for item in raw:
        if isinstance(item, str):
            text = item.strip()
            if text:
                cleaned.append({"pos": "", "text": text})
        elif isinstance(item, dict):
            text = str(item.get("text") or "").strip()
            pos = str(item.get("pos") or "").strip()[:24]
            if text:
                cleaned.append({"pos": pos, "text": text})
    return cleaned


def _normalize_tags(value: Any) -> list[str]:
    if value is None:
        return []
    raw = value
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return []
        try:
            raw = json.loads(stripped)
        except ValueError:
            raw = [part.strip() for part in stripped.split(",") if part.strip()]
    if not isinstance(raw, list):
        raise ValueError("tags 应为字符串列表")
    out: list[str] = []
    seen: set[str] = set()
    for item in raw:
        tag = str(item or "").strip()[:32]
        if tag and tag not in seen:
            seen.add(tag)
            out.append(tag)
    return out


def _normalize_word(raw_word: Any) -> tuple[str, str]:
    if not isinstance(raw_word, str):
        raise ValueError("请输入有效的英文单词或短语")
    cleaned = clean_query(raw_word)
    if not cleaned:
        raise ValueError("请输入有效的英文单词或短语")
    if len(cleaned) > 120:
        cleaned = cleaned[:120].strip()
    return cleaned, cleaned.lower()


def _parse_chapter_item_id(item_id: str) -> tuple[str, str]:
    if ":" not in item_id:
        raise ValueError("章节复习项 ID 格式应为 '<sourceId>:<pageId>'")
    source_id, _, page_id = item_id.partition(":")
    if not source_id or not page_id:
        raise ValueError("章节复习项 ID 格式无效")
    return source_id, page_id


class ReviewService:
    """Unified SRS scheduling over cloze notes, review chapters, and vocabulary book."""

    def __init__(
        self,
        store: TaskStore,
        chapters: Chapters,
        dictionary: DictionaryService | None = None,
    ) -> None:
        self.store = store
        self.chapters = chapters
        self.dictionary = dictionary

    def _active_source_catalogs(
        self,
        conn: sqlite3.Connection,
        source_id: str | None = None,
    ) -> tuple[dict[str, str], dict[str, dict[str, dict[str, Any]]]]:
        if source_id:
            rows = conn.execute(
                "SELECT id, payload FROM sources WHERE id=? AND archived=0",
                (source_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT id, payload FROM sources WHERE archived=0 ORDER BY created_at"
            ).fetchall()
        source_names: dict[str, str] = {}
        catalogs: dict[str, dict[str, dict[str, Any]]] = {}
        for row in rows:
            sid = str(row["id"])
            try:
                payload = json.loads(row["payload"])
            except ValueError:
                payload = {}
            source_names[sid] = str(payload.get("name") or sid)
            pages = self.chapters.catalog(sid, conn)
            catalogs[sid] = {pid: p for pid, p in pages.items() if not p.get("deleted")}
        return source_names, catalogs

    def _vocab_row_to_dict(
        self,
        row: sqlite3.Row,
        *,
        source_names: dict[str, str],
        catalogs: dict[str, dict[str, dict[str, Any]]],
        schedule_row: sqlite3.Row | None = None,
        now_dt: datetime | None = None,
    ) -> dict[str, Any]:
        sid = row["source_id"] or None
        pid = row["page_id"] or None
        source_name = source_names.get(sid, "") if sid else ""
        visible_page = catalogs.get(sid, {}).get(pid) if (sid and pid) else None
        can_jump = bool(sid and pid and visible_page is not None)
        page_title = str((visible_page or {}).get("title") or row["page_title"] or "")

        try:
            meanings = _normalize_meanings(row["meanings_json"])
        except ValueError:
            meanings = []
        try:
            tags = _normalize_tags(row["tags_json"])
        except ValueError:
            tags = []

        fallback_due = str(row["created_at"] or utc_now())
        sched = _schedule_dict(schedule_row, fallback_due)
        mastered = bool(row["mastered"])
        check_dt = now_dt or datetime.now(timezone.utc)
        due_dt = _parse_iso(sched["dueAt"])
        is_due = (not mastered) and (schedule_row is None or due_dt is None or due_dt <= check_dt)

        return {
            "id": str(row["id"]),
            "word": str(row["word"]),
            "wordLower": str(row["word_lower"]),
            "phonetic": str(row["phonetic"] or ""),
            "meanings": meanings,
            "tags": tags,
            "lemma": row["lemma"],
            "lemmaHint": row["lemma_hint"],
            "sourceId": sid,
            "sourceName": source_name,
            "pageId": pid,
            "pageTitle": page_title,
            "contextSnippet": str(row["context_snippet"] or ""),
            "note": str(row["note"] or ""),
            "lookupCount": int(row["lookup_count"] or 1),
            "mastered": mastered,
            "canJump": can_jump,
            "isDue": is_due,
            "dueAt": sched["dueAt"],
            "schedule": sched,
            "createdAt": str(row["created_at"]),
            "updatedAt": str(row["updated_at"]),
        }

    # ------------------------------------------------------------------
    # Review queue, summary, submit & reset
    # ------------------------------------------------------------------

    def list_queue(
        self,
        *,
        source_id: str | None = None,
        types: Iterable[str] | str | None = None,
        due_only: bool = True,
        limit: int = 50,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        if types is None:
            selected_types = set(VALID_ITEM_TYPES)
        elif isinstance(types, str):
            raw = [t.strip() for t in types.split(",") if t.strip()]
            selected_types = set(raw) if raw else set(VALID_ITEM_TYPES)
        else:
            raw = [str(t).strip() for t in types if str(t).strip()]
            selected_types = set(raw) if raw else set(VALID_ITEM_TYPES)
        invalid = selected_types - VALID_ITEM_TYPES
        if invalid:
            raise ValueError(f"不支持的复习类型：{', '.join(sorted(invalid))}")

        clean_source = (source_id or "").strip() or None
        limit = max(1, min(500, int(limit or 50)))
        current_dt = now or datetime.now(timezone.utc)
        if current_dt.tzinfo is None:
            current_dt = current_dt.replace(tzinfo=timezone.utc)
        now_iso = current_dt.isoformat()

        with self.store.db() as conn:
            source_names, catalogs = self._active_source_catalogs(conn, clean_source)
            sched_map: dict[tuple[str, str], sqlite3.Row] = {
                (str(r["item_type"]), str(r["item_id"])): r
                for r in conn.execute("SELECT * FROM review_schedules").fetchall()
            }

            all_items: list[dict[str, Any]] = []
            summary = {
                "dueTotal": 0,
                "dueCloze": 0,
                "dueChapter": 0,
                "dueVocab": 0,
                "totalCloze": 0,
                "totalChapter": 0,
                "totalVocab": 0,
            }

            # 1. Cloze annotations (notes where cloze=1)
            if clean_source:
                note_rows = conn.execute(
                    "SELECT * FROM notes WHERE source_id=? AND cloze=1 ORDER BY updated_at DESC",
                    (clean_source,),
                ).fetchall()
            else:
                note_rows = conn.execute(
                    "SELECT * FROM notes WHERE cloze=1 ORDER BY updated_at DESC"
                ).fetchall()

            for nrow in note_rows:
                parsed = self.store._note_row(nrow)
                sid = str(parsed["source_id"])
                pid = str(parsed["page_id"])
                if sid not in catalogs or pid not in catalogs[sid]:
                    continue
                page = catalogs[sid][pid]
                item_id = str(parsed["id"])
                sched_row = sched_map.get(("cloze", item_id))
                fallback_due = str(parsed.get("created_at") or now_iso)
                sched = _schedule_dict(sched_row, fallback_due)
                due_dt = _parse_iso(sched["dueAt"])
                is_due = sched_row is None or due_dt is None or due_dt <= current_dt

                summary["totalCloze"] += 1
                if is_due:
                    summary["dueCloze"] += 1
                    summary["dueTotal"] += 1

                if "cloze" in selected_types and (not due_only or is_due):
                    all_items.append({
                        "itemType": "cloze",
                        "itemId": item_id,
                        "sourceId": sid,
                        "sourceName": source_names.get(sid, sid),
                        "pageId": pid,
                        "pageTitle": str(page.get("title") or parsed.get("page_title") or ""),
                        "canJump": True,
                        "isDue": is_due,
                        "dueAt": sched["dueAt"],
                        "schedule": sched,
                        "quote": parsed.get("quote", ""),
                        "content": parsed.get("content", ""),
                        "anchor": parsed.get("anchor"),
                        "color": parsed.get("color", "amber"),
                        "style": parsed.get("style", "highlight"),
                        "tags": parsed.get("tags", []),
                        "updatedAt": str(parsed.get("updated_at") or ""),
                    })

            # 2. Review chapters (reading_states where review_flag=1)
            if clean_source:
                state_rows = conn.execute(
                    "SELECT source_id, page_id, note, progress, bookmarked, review_flag "
                    "FROM reading_states WHERE source_id=? AND review_flag=1",
                    (clean_source,),
                ).fetchall()
            else:
                state_rows = conn.execute(
                    "SELECT source_id, page_id, note, progress, bookmarked, review_flag "
                    "FROM reading_states WHERE review_flag=1"
                ).fetchall()

            for srow in state_rows:
                sid = str(srow["source_id"])
                pid = str(srow["page_id"])
                if sid not in catalogs or pid not in catalogs[sid]:
                    continue
                page = catalogs[sid][pid]
                item_id = f"{sid}:{pid}"
                sched_row = sched_map.get(("chapter", item_id))
                sched = _schedule_dict(sched_row, now_iso)
                due_dt = _parse_iso(sched["dueAt"])
                is_due = sched_row is None or due_dt is None or due_dt <= current_dt

                summary["totalChapter"] += 1
                if is_due:
                    summary["dueChapter"] += 1
                    summary["dueTotal"] += 1

                if "chapter" in selected_types and (not due_only or is_due):
                    note_text = str(srow["note"] or "").strip()
                    all_items.append({
                        "itemType": "chapter",
                        "itemId": item_id,
                        "sourceId": sid,
                        "sourceName": source_names.get(sid, sid),
                        "pageId": pid,
                        "pageTitle": str(page.get("title") or ""),
                        "canJump": True,
                        "isDue": is_due,
                        "dueAt": sched["dueAt"],
                        "schedule": sched,
                        "note": note_text,
                        "notePreview": note_text[:280],
                        "progress": int(srow["progress"] or 0),
                        "bookmarked": bool(srow["bookmarked"]),
                        "updatedAt": str((sched_row["updated_at"] if sched_row else "") or now_iso),
                    })

            # 3. Active vocabulary (vocabulary where mastered=0)
            if clean_source:
                vocab_rows = conn.execute(
                    "SELECT * FROM vocabulary WHERE mastered=0 AND source_id=? ORDER BY updated_at DESC",
                    (clean_source,),
                ).fetchall()
            else:
                vocab_rows = conn.execute(
                    "SELECT * FROM vocabulary WHERE mastered=0 ORDER BY updated_at DESC"
                ).fetchall()

            # For vocab provenance when clean_source is None, source_names/catalogs already have all active sources
            for vrow in vocab_rows:
                vid = str(vrow["id"])
                sched_row = sched_map.get(("vocab", vid))
                vdict = self._vocab_row_to_dict(
                    vrow,
                    source_names=source_names,
                    catalogs=catalogs,
                    schedule_row=sched_row,
                    now_dt=current_dt,
                )
                is_due = bool(vdict["isDue"])
                summary["totalVocab"] += 1
                if is_due:
                    summary["dueVocab"] += 1
                    summary["dueTotal"] += 1

                if "vocab" in selected_types and (not due_only or is_due):
                    all_items.append({
                        "itemType": "vocab",
                        "itemId": vid,
                        "sourceId": vdict["sourceId"],
                        "sourceName": vdict["sourceName"],
                        "pageId": vdict["pageId"],
                        "pageTitle": vdict["pageTitle"],
                        "canJump": vdict["canJump"],
                        "isDue": is_due,
                        "dueAt": vdict["dueAt"],
                        "schedule": vdict["schedule"],
                        "word": vdict["word"],
                        "phonetic": vdict["phonetic"],
                        "meanings": vdict["meanings"],
                        "tags": vdict["tags"],
                        "lemma": vdict["lemma"],
                        "lemmaHint": vdict["lemmaHint"],
                        "contextSnippet": vdict["contextSnippet"],
                        "note": vdict["note"],
                        "lookupCount": vdict["lookupCount"],
                        "updatedAt": vdict["updatedAt"],
                    })

        # Sort: due items first, earliest dueAt first, then newest updatedAt
        all_items.sort(
            key=lambda item: (
                0 if item["isDue"] else 1,
                str(item.get("dueAt") or ""),
                str(item.get("itemId") or ""),
            )
        )
        sliced = all_items[:limit]
        return {
            "summary": summary,
            "count": len(sliced),
            "totalMatched": len(all_items),
            "items": sliced,
        }

    def get_summary(self, *, source_id: str | None = None, now: datetime | None = None) -> dict[str, int]:
        return self.list_queue(source_id=source_id, due_only=True, limit=1, now=now)["summary"]

    def _validate_review_target(
        self,
        conn: sqlite3.Connection,
        item_type: str,
        item_id: str,
    ) -> str:
        """Verify target item exists and is reviewable; return its source_id (or '')."""
        if item_type not in VALID_ITEM_TYPES:
            raise ValueError("item_type 仅支持 cloze、chapter 或 vocab")
        if not isinstance(item_id, str) or not item_id.strip():
            raise ValueError("item_id 不能为空")

        if item_type == "cloze":
            row = conn.execute(
                "SELECT source_id, page_id, cloze FROM notes WHERE id=?",
                (item_id,),
            ).fetchone()
            if not row or not row["cloze"]:
                raise LookupError("对应的挖空标注不存在或已取消挖空")
            sid, pid = str(row["source_id"]), str(row["page_id"])
            src = conn.execute("SELECT archived FROM sources WHERE id=?", (sid,)).fetchone()
            if not src or src["archived"]:
                raise LookupError("资料源不存在或已归档")
            ce = conn.execute(
                "SELECT deleted FROM chapter_edits WHERE source_id=? AND id=?",
                (sid, pid),
            ).fetchone()
            if ce and ce["deleted"]:
                raise LookupError("对应章节已删除")
            return sid

        if item_type == "chapter":
            sid, pid = _parse_chapter_item_id(item_id)
            row = conn.execute(
                "SELECT review_flag FROM reading_states WHERE source_id=? AND page_id=?",
                (sid, pid),
            ).fetchone()
            if not row or not row["review_flag"]:
                raise LookupError("该章节未标记为待复习")
            src = conn.execute("SELECT archived FROM sources WHERE id=?", (sid,)).fetchone()
            if not src or src["archived"]:
                raise LookupError("资料源不存在或已归档")
            ce = conn.execute(
                "SELECT deleted FROM chapter_edits WHERE source_id=? AND id=?",
                (sid, pid),
            ).fetchone()
            if ce and ce["deleted"]:
                raise LookupError("对应章节已删除")
            return sid

        # vocab
        row = conn.execute(
            "SELECT source_id, mastered FROM vocabulary WHERE id=?",
            (item_id,),
        ).fetchone()
        if not row:
            raise LookupError("生词不存在")
        if row["mastered"]:
            raise ValueError("该生词已标为掌握，请先恢复学习后再复习")
        return str(row["source_id"] or "")

    def submit_review(
        self,
        item_type: str,
        item_id: str,
        rating: str,
        *,
        now: datetime | None = None,
    ) -> dict[str, Any]:
        if rating not in VALID_RATINGS:
            raise ValueError("评分仅支持 again、hard 或 good")
        with self.store.lock, self.store.db() as conn:
            source_id = self._validate_review_target(conn, item_type, item_id)
            existing = conn.execute(
                "SELECT * FROM review_schedules WHERE item_type=? AND item_id=?",
                (item_type, item_id),
            ).fetchone()
            current_dict = dict(existing) if existing else None
            nxt = compute_next_schedule(current_dict, rating, now=now)
            conn.execute(
                """INSERT INTO review_schedules(
                       item_type, item_id, source_id, interval_days, ease_factor,
                       reps, lapses, due_at, last_reviewed_at, last_rating, updated_at
                   ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
                   ON CONFLICT(item_type, item_id) DO UPDATE SET
                       source_id=excluded.source_id,
                       interval_days=excluded.interval_days,
                       ease_factor=excluded.ease_factor,
                       reps=excluded.reps,
                       lapses=excluded.lapses,
                       due_at=excluded.due_at,
                       last_reviewed_at=excluded.last_reviewed_at,
                       last_rating=excluded.last_rating,
                       updated_at=excluded.updated_at""",
                (
                    item_type,
                    item_id,
                    source_id,
                    nxt["intervalDays"],
                    nxt["easeFactor"],
                    nxt["reps"],
                    nxt["lapses"],
                    nxt["dueAt"],
                    nxt["lastReviewedAt"],
                    nxt["lastRating"],
                    nxt["updatedAt"],
                ),
            )
        return {
            "itemType": item_type,
            "itemId": item_id,
            "rating": rating,
            "schedule": {
                "intervalDays": nxt["intervalDays"],
                "easeFactor": nxt["easeFactor"],
                "reps": nxt["reps"],
                "lapses": nxt["lapses"],
                "dueAt": nxt["dueAt"],
                "lastReviewedAt": nxt["lastReviewedAt"],
                "lastRating": nxt["lastRating"],
            },
        }

    def reset_review(self, item_type: str, item_id: str) -> dict[str, Any]:
        if item_type not in VALID_ITEM_TYPES:
            raise ValueError("item_type 仅支持 cloze、chapter 或 vocab")
        if not isinstance(item_id, str) or not item_id.strip():
            raise ValueError("item_id 不能为空")
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "DELETE FROM review_schedules WHERE item_type=? AND item_id=?",
                (item_type, item_id.strip()),
            )
        return {"reset": True, "itemType": item_type, "itemId": item_id.strip()}

    # ------------------------------------------------------------------
    # Vocabulary Book CRUD
    # ------------------------------------------------------------------

    def lookup_status(self, raw_word: str) -> dict[str, Any]:
        try:
            _, word_lower = _normalize_word(raw_word)
        except ValueError:
            return {"saved": False, "item": None}
        with self.store.db() as conn:
            row = conn.execute(
                "SELECT * FROM vocabulary WHERE word_lower=?",
                (word_lower,),
            ).fetchone()
            if not row:
                return {"saved": False, "item": None}
            source_names, catalogs = self._active_source_catalogs(conn)
            sched_row = conn.execute(
                "SELECT * FROM review_schedules WHERE item_type='vocab' AND item_id=?",
                (row["id"],),
            ).fetchone()
            return {
                "saved": True,
                "item": self._vocab_row_to_dict(
                    row,
                    source_names=source_names,
                    catalogs=catalogs,
                    schedule_row=sched_row,
                ),
            }

    def list_vocabulary(
        self,
        *,
        query: str | None = None,
        source_id: str | None = None,
        mastered: bool | None = None,
        limit: int = 200,
    ) -> dict[str, Any]:
        clean_query_str = (query or "").strip().lower()
        clean_source = (source_id or "").strip() or None
        limit = max(1, min(1000, int(limit or 200)))

        with self.store.db() as conn:
            source_names, catalogs = self._active_source_catalogs(conn)
            sched_map: dict[str, sqlite3.Row] = {
                str(r["item_id"]): r
                for r in conn.execute("SELECT * FROM review_schedules WHERE item_type='vocab'").fetchall()
            }
            rows = conn.execute(
                "SELECT * FROM vocabulary ORDER BY mastered ASC, updated_at DESC"
            ).fetchall()

        total = len(rows)
        mastered_count = sum(1 for r in rows if r["mastered"])
        learning_count = total - mastered_count

        now_dt = datetime.now(timezone.utc)
        items: list[dict[str, Any]] = []
        for row in rows:
            if clean_source and (row["source_id"] or None) != clean_source:
                continue
            if mastered is not None and bool(row["mastered"]) != mastered:
                continue
            vdict = self._vocab_row_to_dict(
                row,
                source_names=source_names,
                catalogs=catalogs,
                schedule_row=sched_map.get(str(row["id"])),
                now_dt=now_dt,
            )
            if clean_query_str:
                meanings_text = " ".join(f"{m['pos']} {m['text']}" for m in vdict["meanings"])
                hay = (
                    f"{vdict['word']} {vdict['phonetic']} {meanings_text} "
                    f"{vdict['contextSnippet']} {vdict['note']} {vdict['pageTitle']} {vdict['sourceName']}"
                ).lower()
                if clean_query_str not in hay:
                    continue
            items.append(vdict)

        sliced = items[:limit]
        return {
            "count": len(sliced),
            "total": total,
            "matched": len(items),
            "masteredCount": mastered_count,
            "learningCount": learning_count,
            "items": sliced,
        }

    def save_vocabulary(
        self,
        word: Any,
        *,
        phonetic: str | None = None,
        meanings: Any = None,
        tags: Any = None,
        lemma: str | None = None,
        lemma_hint: str | None = None,
        source_id: str | None = None,
        page_id: str | None = None,
        page_title: str | None = None,
        context_snippet: str | None = None,
        note: str | None = None,
        mastered: bool | None = None,
    ) -> dict[str, Any]:
        display_word, word_lower = _normalize_word(word)
        parsed_meanings = _normalize_meanings(meanings) if meanings is not None else []
        parsed_tags = _normalize_tags(tags) if tags is not None else []
        clean_phonetic = (phonetic or "").strip() if isinstance(phonetic, str) else ""
        clean_lemma = (lemma or "").strip() or None if isinstance(lemma, str) else None
        clean_lemma_hint = (lemma_hint or "").strip() or None if isinstance(lemma_hint, str) else None

        # Auto-enrich from offline ECDICT when meanings/phonetic are missing
        if self.dictionary is not None and (not parsed_meanings or not clean_phonetic):
            try:
                looked = self.dictionary.lookup(display_word)
                if looked.get("found"):
                    if not clean_phonetic and isinstance(looked.get("phonetic"), str):
                        clean_phonetic = str(looked["phonetic"]).strip()
                    if not parsed_meanings and isinstance(looked.get("meanings"), list):
                        parsed_meanings = _normalize_meanings(looked["meanings"])
                    if not parsed_tags and isinstance(looked.get("tags"), list):
                        parsed_tags = _normalize_tags(looked["tags"])
                    if clean_lemma is None and looked.get("lemma"):
                        clean_lemma = str(looked["lemma"])
                    if clean_lemma_hint is None and looked.get("lemmaHint"):
                        clean_lemma_hint = str(looked["lemmaHint"])
            except Exception:
                pass

        clean_source = (source_id or "").strip() or None if isinstance(source_id, str) else None
        clean_page = (page_id or "").strip() or None if isinstance(page_id, str) else None
        clean_page_title = (page_title or "").strip()[:200] if isinstance(page_title, str) else ""
        clean_context = (context_snippet or "").strip()[:320] if isinstance(context_snippet, str) else ""
        clean_note = (note or "").strip()[:1000] if isinstance(note, str) else ""
        now = utc_now()

        with self.store.lock, self.store.db() as conn:
            existing = conn.execute(
                "SELECT * FROM vocabulary WHERE word_lower=?",
                (word_lower,),
            ).fetchone()
            if existing:
                vid = str(existing["id"])
                next_phonetic = clean_phonetic or str(existing["phonetic"] or "")
                next_meanings = (
                    json.dumps(parsed_meanings, ensure_ascii=False)
                    if parsed_meanings
                    else str(existing["meanings_json"] or "[]")
                )
                next_tags = (
                    json.dumps(parsed_tags, ensure_ascii=False)
                    if parsed_tags
                    else str(existing["tags_json"] or "[]")
                )
                next_lemma = clean_lemma if clean_lemma is not None else existing["lemma"]
                next_lemma_hint = clean_lemma_hint if clean_lemma_hint is not None else existing["lemma_hint"]
                next_source = clean_source if clean_source is not None else existing["source_id"]
                next_page = clean_page if clean_page is not None else existing["page_id"]
                next_page_title = clean_page_title or str(existing["page_title"] or "")
                next_context = clean_context or str(existing["context_snippet"] or "")
                next_note = clean_note if note is not None else str(existing["note"] or "")
                next_mastered = int(bool(mastered)) if mastered is not None else int(existing["mastered"] or 0)
                next_lookup_count = int(existing["lookup_count"] or 1) + 1
                conn.execute(
                    """UPDATE vocabulary
                       SET word=?, phonetic=?, meanings_json=?, tags_json=?, lemma=?, lemma_hint=?,
                           source_id=?, page_id=?, page_title=?, context_snippet=?, note=?,
                           lookup_count=?, mastered=?, updated_at=?
                       WHERE id=?""",
                    (
                        display_word,
                        next_phonetic,
                        next_meanings,
                        next_tags,
                        next_lemma,
                        next_lemma_hint,
                        next_source,
                        next_page,
                        next_page_title,
                        next_context,
                        next_note,
                        next_lookup_count,
                        next_mastered,
                        now,
                        vid,
                    ),
                )
                if next_mastered:
                    conn.execute(
                        "DELETE FROM review_schedules WHERE item_type='vocab' AND item_id=?",
                        (vid,),
                    )
                created = False
            else:
                vid = f"vocab-{uuid.uuid4().hex[:12]}"
                conn.execute(
                    """INSERT INTO vocabulary(
                           id, word_lower, word, phonetic, meanings_json, tags_json,
                           lemma, lemma_hint, source_id, page_id, page_title,
                           context_snippet, note, lookup_count, mastered, created_at, updated_at
                       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        vid,
                        word_lower,
                        display_word,
                        clean_phonetic,
                        json.dumps(parsed_meanings, ensure_ascii=False),
                        json.dumps(parsed_tags, ensure_ascii=False),
                        clean_lemma,
                        clean_lemma_hint,
                        clean_source,
                        clean_page,
                        clean_page_title,
                        clean_context,
                        clean_note,
                        1,
                        int(bool(mastered)) if mastered is not None else 0,
                        now,
                        now,
                    ),
                )
                created = True

            saved_row = conn.execute("SELECT * FROM vocabulary WHERE id=?", (vid,)).fetchone()
            source_names, catalogs = self._active_source_catalogs(conn)
            sched_row = conn.execute(
                "SELECT * FROM review_schedules WHERE item_type='vocab' AND item_id=?",
                (vid,),
            ).fetchone()
            item = self._vocab_row_to_dict(
                saved_row,
                source_names=source_names,
                catalogs=catalogs,
                schedule_row=sched_row,
            )
        return {"created": created, "item": item}

    def update_vocabulary(self, vocab_id: str, changes: dict[str, Any]) -> dict[str, Any]:
        if not isinstance(changes, dict) or not changes:
            raise ValueError("请提供要更新的生词字段")
        allowed = {"mastered", "note", "context_snippet", "contextSnippet", "phonetic", "meanings", "tags"}
        if changes.keys() - allowed:
            raise ValueError("包含不支持的生词更新字段")

        now = utc_now()
        with self.store.lock, self.store.db() as conn:
            row = conn.execute("SELECT * FROM vocabulary WHERE id=?", (vocab_id,)).fetchone()
            if not row:
                raise LookupError("生词不存在")

            next_mastered = int(row["mastered"] or 0)
            if "mastered" in changes:
                if not isinstance(changes["mastered"], (bool, int)):
                    raise ValueError("mastered 应为布尔值")
                next_mastered = int(bool(changes["mastered"]))

            next_note = str(row["note"] or "")
            if "note" in changes:
                if not isinstance(changes["note"], str):
                    raise ValueError("note 应为文本")
                next_note = changes["note"].strip()[:1000]

            next_context = str(row["context_snippet"] or "")
            if "context_snippet" in changes or "contextSnippet" in changes:
                raw_ctx = changes.get("context_snippet", changes.get("contextSnippet"))
                if raw_ctx is not None and not isinstance(raw_ctx, str):
                    raise ValueError("contextSnippet 应为文本")
                next_context = (raw_ctx or "").strip()[:320]

            next_phonetic = str(row["phonetic"] or "")
            if "phonetic" in changes:
                if changes["phonetic"] is not None and not isinstance(changes["phonetic"], str):
                    raise ValueError("phonetic 应为文本")
                next_phonetic = (changes["phonetic"] or "").strip()[:120]

            next_meanings = str(row["meanings_json"] or "[]")
            if "meanings" in changes:
                next_meanings = json.dumps(_normalize_meanings(changes["meanings"]), ensure_ascii=False)

            next_tags = str(row["tags_json"] or "[]")
            if "tags" in changes:
                next_tags = json.dumps(_normalize_tags(changes["tags"]), ensure_ascii=False)

            conn.execute(
                """UPDATE vocabulary
                   SET mastered=?, note=?, context_snippet=?, phonetic=?, meanings_json=?, tags_json=?, updated_at=?
                   WHERE id=?""",
                (next_mastered, next_note, next_context, next_phonetic, next_meanings, next_tags, now, vocab_id),
            )
            if next_mastered:
                conn.execute(
                    "DELETE FROM review_schedules WHERE item_type='vocab' AND item_id=?",
                    (vocab_id,),
                )
            updated_row = conn.execute("SELECT * FROM vocabulary WHERE id=?", (vocab_id,)).fetchone()
            source_names, catalogs = self._active_source_catalogs(conn)
            sched_row = conn.execute(
                "SELECT * FROM review_schedules WHERE item_type='vocab' AND item_id=?",
                (vocab_id,),
            ).fetchone()
            item = self._vocab_row_to_dict(
                updated_row,
                source_names=source_names,
                catalogs=catalogs,
                schedule_row=sched_row,
            )
        return {"item": item}

    def delete_vocabulary(self, *, vocab_id: str | None = None, word: str | None = None) -> dict[str, Any]:
        if not vocab_id and not word:
            raise ValueError("请提供 vocab_id 或 word")
        with self.store.lock, self.store.db() as conn:
            row = None
            if vocab_id:
                row = conn.execute("SELECT id, word FROM vocabulary WHERE id=?", (vocab_id.strip(),)).fetchone()
            if row is None and word:
                _, wlow = _normalize_word(word)
                row = conn.execute("SELECT id, word FROM vocabulary WHERE word_lower=?", (wlow,)).fetchone()
            if not row:
                raise LookupError("生词不存在")
            target_id = str(row["id"])
            target_word = str(row["word"])
            conn.execute("DELETE FROM review_schedules WHERE item_type='vocab' AND item_id=?", (target_id,))
            conn.execute("DELETE FROM vocabulary WHERE id=?", (target_id,))
        return {"deleted": True, "id": target_id, "word": target_word}
