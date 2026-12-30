"""Hot-data near-realtime auto-backup, GFS retention, and Time Machine atomic restore (PC)."""
from __future__ import annotations

import hashlib
import json
import logging
import os
import platform
import secrets
import shutil
import socket
import sqlite3
import sys
import tempfile
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .backup import (
    BACKUP_FORMAT_VERSION,
    MAX_BACKUP_JSON_BYTES,
    RECOGNIZED_BACKUP_KEYS,
    build_backup_payload,
    restore_backup_json,
)
from .exporter import invalidate_source_frameworks_cache
from .file_commit import flush as flush_fd, sync_dir
from .models import ACTIVE_IMPORT_STATUSES
from .portable import (
    StorageLayout,
    get_os_standard_data_dir,
    read_local_prefs,
    sqlite_readonly_uri,
    write_local_prefs,
)
from .storage_paths import detect_cloud_sync_provider, validate_backup_directory
from .task_store import TaskStore

SNAPSHOT_SCHEMA_VERSION = 1
SNAPSHOT_EXT = ".koma-snap.zip"
MIN_FREE_DISK_BYTES = 50 * 1024 * 1024  # 50 MB circuit breaker
STALE_TMP_SECONDS = 600.0  # 10 minutes
MAX_SNAPSHOT_UPLOAD_BYTES = 256 * 1024 * 1024  # 256 MB safety cap for imported hot snapshot

DEFAULT_DEBOUNCE_SECONDS = 60.0
DEFAULT_MAX_WAIT_SECONDS = 300.0
DEFAULT_STARTUP_DELAY_SECONDS = 15.0
STARTUP_STALE_SECONDS = 24 * 3600.0
ERROR_BACKOFF_SECONDS = (60.0, 300.0, 900.0)

TIER_SHORT = {
    "realtime": "rt",
    "daily": "daily",
    "weekly": "weekly",
    "pre-restore": "pre",
    "manual": "manual",
}

QUOTA_REALTIME = 10
QUOTA_DAILY = 7
QUOTA_WEEKLY = 4
QUOTA_PRE_RESTORE = 3
QUOTA_MANUAL = 5

PREF_KEY_ENABLED = "autoBackupEnabled"
PREF_KEY_DIR = "autoBackupDir"
PREF_KEY_MEDIA_MIRROR_ENABLED = "mediaMirrorEnabled"
PREF_KEY_MEDIA_MIRROR_DIR = "mediaMirrorDir"


class AutoBackupConflict(RuntimeError):
    """Raised when an operation conflicts with active imports or another restore."""


class AutoBackupError(RuntimeError):
    """Raised when a backup or restore operation fails."""


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso_utc(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _app_version() -> str:
    try:
        pkg = Path(__file__).resolve().parents[1] / "package.json"
        if pkg.is_file():
            data = json.loads(pkg.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("version"), str):
                return data["version"]
    except (OSError, ValueError):
        pass
    return "1.0.0"


def _compute_payload_counts(payload: dict[str, Any]) -> dict[str, int]:
    chapter_edits = payload.get("chapterEdits") or []
    imported_pages = payload.get("importedPages") or []
    deleted_keys = {
        (str(ch.get("source_id")), str(ch.get("id")))
        for ch in chapter_edits
        if isinstance(ch, dict) and ch.get("deleted")
    }
    chapter_keys = {
        (str(p.get("source_id")), str(p.get("id")))
        for p in imported_pages
        if isinstance(p, dict) and p.get("source_id") and p.get("id")
    }
    chapter_keys.update(
        (str(ch.get("source_id")), str(ch.get("id")))
        for ch in chapter_edits
        if isinstance(ch, dict) and ch.get("source_id") and ch.get("id")
    )
    active_chapters = len(chapter_keys - deleted_keys)
    return {
        "sources": len(payload.get("sources") or []),
        "archivedSources": len(payload.get("archivedSources") or []),
        "chapters": active_chapters,
        "notes": len(payload.get("notes") or []),
        "readingStates": len(payload.get("readingStates") or []),
        "vocabulary": len(payload.get("vocabulary") or []),
        "reviewSchedules": len(payload.get("reviewSchedules") or []),
    }


def default_backup_dir_for_layout(layout: StorageLayout | None) -> Path:
    """Compute the default physically isolated backup directory for the active storage layout."""
    if layout is not None and layout.mode == "portable":
        return (layout.data_root.parent / "backups").resolve()
    return (get_os_standard_data_dir().parent / "backups").resolve()


def read_snapshot_manifest(zip_path: Path) -> dict[str, Any]:
    """Quickly read and validate only `manifest.json` from a `.koma-snap.zip` archive."""
    try:
        with zipfile.ZipFile(zip_path, mode="r") as zf:
            if "manifest.json" not in zf.namelist():
                raise ValueError("快照缺少 manifest.json")
            info = zf.getinfo("manifest.json")
            if info.file_size > 1024 * 1024:
                raise ValueError("manifest.json 体积异常")
            raw = zf.read(info)
    except zipfile.BadZipFile as exc:
        raise ValueError("快照 ZIP 文件已损坏") from exc
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
        raise ValueError("快照 manifest.json 格式无效") from exc
    if not isinstance(manifest, dict) or not manifest.get("snapshotId"):
        raise ValueError("快照 manifest.json 缺少必要字段")
    return manifest


def verify_and_extract_snapshot(zip_path: Path) -> tuple[dict[str, Any], dict[str, Any]]:
    """Strictly validate a `.koma-snap.zip` (ZIP integrity, manifest, SHA-256) and return (manifest, payload)."""
    try:
        zf_ctx = zipfile.ZipFile(zip_path, mode="r")
    except zipfile.BadZipFile as exc:
        raise ValueError("快照 ZIP 文件已损坏或格式无效") from exc

    with zf_ctx as zf:
        if zf.testzip() is not None:
            raise ValueError("快照 ZIP CRC 校验失败，文件可能已损坏")
        names = set(zf.namelist())
        if "manifest.json" not in names or "backup.json" not in names:
            raise ValueError("无效的热快照包：缺少 manifest.json 或 backup.json")

        manifest_info = zf.getinfo("manifest.json")
        if manifest_info.file_size > 1024 * 1024:
            raise ValueError("快照 manifest.json 体积异常")
        try:
            manifest = json.loads(zf.read(manifest_info).decode("utf-8"))
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
            raise ValueError("快照 manifest.json 格式无效") from exc
        if not isinstance(manifest, dict) or not manifest.get("snapshotId"):
            raise ValueError("快照 manifest.json 缺少 snapshotId")
        schema_ver = int(manifest.get("schemaVersion") or 0)
        if schema_ver > SNAPSHOT_SCHEMA_VERSION:
            raise ValueError(f"快照版本（v{schema_ver}）高于当前应用支持版本，请先升级应用")

        payload_meta = manifest.get("payload")
        expected_sha = str(payload_meta.get("sha256") or "").strip().lower() if isinstance(payload_meta, dict) else ""
        if len(expected_sha) != 64:
            raise ValueError("快照 manifest.json 缺少有效的 SHA-256 校验值")

        backup_info = zf.getinfo("backup.json")
        chunks: list[bytes] = []
        total = 0
        hasher = hashlib.sha256()
        with zf.open(backup_info, "r") as handle:
            while True:
                chunk = handle.read(256 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > MAX_BACKUP_JSON_BYTES:
                    raise ValueError("快照 backup.json 超过安全大小上限")
                hasher.update(chunk)
                chunks.append(chunk)

        actual_sha = hasher.hexdigest().lower()
        if actual_sha != expected_sha:
            raise ValueError("快照 SHA-256 校验失败，文件可能被篡改或写入不完整")

        try:
            payload = json.loads(b"".join(chunks).decode("utf-8"))
        except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
            raise ValueError("快照 backup.json 格式无效") from exc
        if not isinstance(payload, dict) or not any(k in payload for k in RECOGNIZED_BACKUP_KEYS):
            raise ValueError("快照 backup.json 不包含有效的资料库数据")

        return manifest, payload


def build_hot_snapshot_temp_zip(
    store: TaskStore,
    *,
    trigger: str = "lan-sync",
    tier: str = "manual",
) -> tuple[Path, str, dict[str, Any]]:
    """Build a standalone `.koma-snap.zip` in a temp file using a non-blocking read-only SQLite snapshot.

    Caller MUST unlink the returned `Path` in a `finally:` block.
    Never writes to the real backup directory or mutates the database.
    """
    single_file_safe = bool(getattr(store, "single_file_safe_mode", False))
    db_path = store.path
    if not single_file_safe and db_path.is_file():
        conn = sqlite3.connect(
            sqlite_readonly_uri(db_path),
            uri=True,
            timeout=15.0,
            isolation_level=None,
        )
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("BEGIN DEFERRED")
            payload = build_backup_payload(store, conn=conn, include_subtitles=True)
            conn.execute("COMMIT")
        except Exception:
            try:
                conn.execute("ROLLBACK")
            except Exception:
                pass
            raise
        finally:
            conn.close()
    else:
        payload = build_backup_payload(store, include_subtitles=True)

    payload_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    sha256 = hashlib.sha256(payload_bytes).hexdigest()
    now_iso = _utc_now_iso()
    ts_tag = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    rand4 = secrets.token_hex(2)
    tier_short = TIER_SHORT.get(tier, "manual")
    snapshot_id = f"{ts_tag}-{tier_short}-{rand4}"
    filename = f"koma-snap-{snapshot_id}{SNAPSHOT_EXT}"

    manifest = {
        "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
        "backupFormatVersion": BACKUP_FORMAT_VERSION,
        "snapshotId": snapshot_id,
        "createdAt": now_iso,
        "tier": tier if tier in TIER_SHORT else "manual",
        "trigger": trigger,
        "device": {
            "platform": f"pc-{sys.platform}",
            "hostname": socket.gethostname(),
            "appVersion": _app_version(),
            "libraryId": store.get_library_id(),
        },
        "counts": _compute_payload_counts(payload),
        "payload": {
            "file": "backup.json",
            "rawBytes": len(payload_bytes),
            "sha256": sha256,
        },
    }
    manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

    fd, tmp_name = tempfile.mkstemp(prefix="lan-hot-snap-", suffix=SNAPSHOT_EXT)
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
            zf.writestr("backup.json", payload_bytes, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
            zf.writestr("manifest.json", manifest_bytes, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
        with zipfile.ZipFile(tmp_path, mode="r") as check_zf:
            if check_zf.testzip() is not None:
                raise AutoBackupError("快照压缩包 CRC 校验失败")
    except Exception:
        tmp_path.unlink(missing_ok=True)
        raise

    return tmp_path, filename, manifest


class AutoBackupManager:
    """Manages PC hot-data snapshots, debounced background scheduling, GFS retention, and atomic restore."""

    def __init__(
        self,
        store: TaskStore,
        layout: StorageLayout | None = None,
        *,
        search_index: Any = None,
        local_prefs_path: Path | None = None,
        default_backup_dir: Path | None = None,
        debounce_seconds: float = DEFAULT_DEBOUNCE_SECONDS,
        max_wait_seconds: float = DEFAULT_MAX_WAIT_SECONDS,
        startup_delay_seconds: float = DEFAULT_STARTUP_DELAY_SECONDS,
        min_free_disk_bytes: int = MIN_FREE_DISK_BYTES,
        read_only: bool = False,
    ) -> None:
        self.store = store
        self.layout = layout
        self.search_index = search_index
        self._prefs_path = local_prefs_path or getattr(store, "local_prefs_path", None) or (
            layout.local_prefs_path if layout is not None else None
        )
        self._default_backup_dir = (
            default_backup_dir.expanduser().resolve()
            if default_backup_dir is not None
            else default_backup_dir_for_layout(layout)
        )
        self.debounce_seconds = max(0.05, float(debounce_seconds))
        self.max_wait_seconds = max(self.debounce_seconds, float(max_wait_seconds))
        self.startup_delay_seconds = max(0.0, float(startup_delay_seconds))
        self.min_free_disk_bytes = int(min_free_disk_bytes)
        self.read_only = bool(read_only)

        self._cond = threading.Condition()
        self._op_lock = threading.RLock()
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None

        self._dirty = False
        self._dirty_reason = ""
        self._first_dirty_at: float | None = None
        self._last_dirty_at: float | None = None
        self._running = False
        self._consecutive_errors = 0
        self._next_retry_at: float | None = None
        self._last_error = ""
        self._last_checked_at: str | None = None
        self._last_snapshot_at: str | None = None
        self._last_snapshot_id: str | None = None
        self._last_snapshot_bytes: int = 0
        self._last_snapshot_duration_ms: int = 0
        self._last_sha256: str | None = None
        self._startup_checked = False
        self._started_at: float | None = None

    # ---- Configuration ----

    def _read_prefs(self) -> dict[str, Any]:
        return read_local_prefs(self._prefs_path)

    def _write_prefs(self, updates: dict[str, Any]) -> dict[str, Any]:
        return write_local_prefs(updates, self._prefs_path)

    def is_enabled(self) -> bool:
        if self.read_only:
            return False
        prefs = self._read_prefs()
        val = prefs.get(PREF_KEY_ENABLED)
        return True if val is None else bool(val)

    def get_configured_backup_dir(self) -> str:
        prefs = self._read_prefs()
        return str(prefs.get(PREF_KEY_DIR) or "").strip()

    def resolve_backup_dir(self) -> Path:
        custom = self.get_configured_backup_dir()
        if custom:
            return Path(custom).expanduser()
        return self._default_backup_dir

    def update_config(
        self,
        *,
        enabled: bool | None = None,
        backup_dir: str | None = None,
        create_if_missing: bool = True,
        media_mirror_enabled: bool | None = None,
        media_mirror_dir: str | None = None,
    ) -> dict[str, Any]:
        if self.read_only:
            raise PermissionError("只读模式下无法修改自动备份配置")
        updates: dict[str, Any] = {}
        if enabled is not None:
            if not isinstance(enabled, bool):
                raise ValueError("enabled 必须为布尔值")
            updates[PREF_KEY_ENABLED] = enabled
        if backup_dir is not None:
            if not isinstance(backup_dir, str):
                raise ValueError("backupDir 必须为字符串")
            trimmed = backup_dir.strip()
            if not trimmed:
                updates[PREF_KEY_DIR] = ""
            else:
                validated = validate_backup_directory(
                    trimmed,
                    self.layout,
                    data_dir=self.store.path.parent,
                    db_dir=self.store.path.parent,
                    content_dir=getattr(self.store, "content_root", None),
                    create_if_missing=create_if_missing,
                )
                updates[PREF_KEY_DIR] = str(validated)
        if media_mirror_enabled is not None:
            if not isinstance(media_mirror_enabled, bool):
                raise ValueError("mediaMirrorEnabled 必须为布尔值")
            updates[PREF_KEY_MEDIA_MIRROR_ENABLED] = media_mirror_enabled
        if media_mirror_dir is not None:
            if not isinstance(media_mirror_dir, str):
                raise ValueError("mediaMirrorDir 必须为字符串")
            trimmed_mirror = media_mirror_dir.strip()
            if not trimmed_mirror:
                updates[PREF_KEY_MEDIA_MIRROR_DIR] = ""
            else:
                validated_mirror = validate_backup_directory(
                    trimmed_mirror,
                    self.layout,
                    data_dir=self.store.path.parent,
                    db_dir=self.store.path.parent,
                    content_dir=getattr(self.store, "content_root", None),
                    create_if_missing=create_if_missing,
                )
                updates[PREF_KEY_MEDIA_MIRROR_DIR] = str(validated_mirror)
        if updates:
            dir_changed = PREF_KEY_DIR in updates
            self._write_prefs(updates)
            with self._cond:
                self._consecutive_errors = 0
                self._next_retry_at = None
                self._last_error = ""
                if dir_changed:
                    self._last_sha256 = None
                    self._last_snapshot_at = None
                    self._last_snapshot_id = None
                    self._last_snapshot_bytes = 0
                    self._last_snapshot_duration_ms = 0
                    self._startup_checked = False
                self._cond.notify_all()
        return self.status()

    # ---- Snapshot Creation ----

    def _read_payload_nonblocking(self) -> dict[str, Any]:
        single_file_safe = bool(getattr(self.store, "single_file_safe_mode", False))
        db_path = self.store.path
        if not single_file_safe and db_path.is_file():
            conn = sqlite3.connect(
                sqlite_readonly_uri(db_path),
                uri=True,
                timeout=15.0,
                isolation_level=None,
            )
            conn.row_factory = sqlite3.Row
            try:
                conn.execute("BEGIN DEFERRED")
                payload = build_backup_payload(self.store, conn=conn, include_subtitles=True)
                conn.execute("COMMIT")
                return payload
            except Exception:
                try:
                    conn.execute("ROLLBACK")
                except Exception:
                    pass
                raise
            finally:
                conn.close()
        return build_backup_payload(self.store, include_subtitles=True)

    def _ensure_backup_dir_ready(self) -> Path:
        target = self.resolve_backup_dir()
        is_custom = bool(self.get_configured_backup_dir())
        if not target.exists():
            if is_custom:
                # Re-validate custom dir without silently recreating unmounted external drives
                if not target.parent.exists():
                    raise AutoBackupError("自定义备份目录不可用（外置盘或云盘目录未挂载）")
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.mkdir(parents=True, exist_ok=True)
        if not target.is_dir():
            raise AutoBackupError("备份路径不是有效目录")
        if not os.access(target, os.W_OK | os.X_OK):
            raise AutoBackupError("备份目录没有写入权限")
        free_bytes = shutil.disk_usage(target).free
        if free_bytes < self.min_free_disk_bytes:
            mb = self.min_free_disk_bytes // (1024 * 1024)
            raise AutoBackupError(f"磁盘空间不足（可用空间不足 {mb} MB），已暂停自动快照")
        return target.resolve()

    def _latest_snapshot_sha256(self, backup_dir: Path) -> str | None:
        if (
            self._last_sha256
            and self._last_snapshot_id
            and (backup_dir / f"koma-snap-{self._last_snapshot_id}{SNAPSHOT_EXT}").is_file()
        ):
            return self._last_sha256
        snaps = self._scan_snapshots(backup_dir)
        if not snaps:
            return None
        latest_manifest = snaps[0]["manifest"]
        payload_info = latest_manifest.get("payload")
        if isinstance(payload_info, dict) and isinstance(payload_info.get("sha256"), str):
            return payload_info["sha256"].strip().lower()
        return None

    def create_snapshot(
        self,
        *,
        trigger: str = "manual",
        tier: str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """Create an atomic `.koma-snap.zip` hot snapshot and prune old snapshots via GFS."""
        if self.read_only:
            raise PermissionError("只读模式下无法创建快照")
        resolved_tier = tier or ("manual" if trigger == "manual" else ("pre-restore" if trigger == "pre-restore" else "realtime"))
        if resolved_tier not in TIER_SHORT:
            resolved_tier = "realtime"

        with self._op_lock:
            t0 = time.monotonic()
            with self._cond:
                self._running = True
                dirty_stamp_at_start = self._last_dirty_at
            try:
                backup_dir = self._ensure_backup_dir_ready()
                payload = self._read_payload_nonblocking()
                payload_bytes = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                sha256 = hashlib.sha256(payload_bytes).hexdigest()
                now_iso = _utc_now_iso()

                if not force and resolved_tier not in ("pre-restore", "manual"):
                    prev_sha = self._latest_snapshot_sha256(backup_dir)
                    if prev_sha and prev_sha == sha256:
                        with self._cond:
                            self._last_checked_at = now_iso
                            self._last_error = ""
                            self._consecutive_errors = 0
                            self._next_retry_at = None
                        return {
                            "skipped": True,
                            "reason": "unchanged",
                            "sha256": sha256,
                            "checkedAt": now_iso,
                        }

                ts_tag = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
                rand4 = secrets.token_hex(2)
                tier_short = TIER_SHORT[resolved_tier]
                snapshot_id = f"{ts_tag}-{tier_short}-{rand4}"
                filename = f"koma-snap-{snapshot_id}{SNAPSHOT_EXT}"
                final_path = backup_dir / filename
                tmp_path = backup_dir / f".koma-snap-{snapshot_id}.tmp"

                manifest = {
                    "schemaVersion": SNAPSHOT_SCHEMA_VERSION,
                    "backupFormatVersion": BACKUP_FORMAT_VERSION,
                    "snapshotId": snapshot_id,
                    "createdAt": now_iso,
                    "tier": resolved_tier,
                    "trigger": trigger,
                    "device": {
                        "platform": f"pc-{sys.platform}",
                        "hostname": socket.gethostname(),
                        "appVersion": _app_version(),
                        "libraryId": self.store.get_library_id(),
                    },
                    "counts": _compute_payload_counts(payload),
                    "payload": {
                        "file": "backup.json",
                        "rawBytes": len(payload_bytes),
                        "sha256": sha256,
                    },
                }
                manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

                try:
                    with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
                        zf.writestr("backup.json", payload_bytes, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
                        zf.writestr("manifest.json", manifest_bytes, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)
                    # Verify archive integrity before atomic publish
                    with zipfile.ZipFile(tmp_path, mode="r") as check_zf:
                        if check_zf.testzip() is not None:
                            raise AutoBackupError("快照压缩包 CRC 校验失败")
                    # fsync file and atomically rename
                    with tmp_path.open("r+b") as fh:
                        fh.flush()
                        flush_fd(fh.fileno())
                    os.replace(tmp_path, final_path)
                    sync_dir(backup_dir)
                except Exception:
                    tmp_path.unlink(missing_ok=True)
                    raise

                size_bytes = final_path.stat().st_size
                duration_ms = int((time.monotonic() - t0) * 1000)

                try:
                    self.prune_snapshots(backup_dir=backup_dir)
                except Exception:
                    logging.exception("Auto-backup GFS prune failed")

                try:
                    self.store.set_meta("last_backup_at", now_iso)
                except Exception:
                    pass

                with self._cond:
                    self._last_checked_at = now_iso
                    self._last_snapshot_at = now_iso
                    self._last_snapshot_id = snapshot_id
                    self._last_snapshot_bytes = size_bytes
                    self._last_snapshot_duration_ms = duration_ms
                    self._last_sha256 = sha256
                    self._last_error = ""
                    self._consecutive_errors = 0
                    self._next_retry_at = None
                    if resolved_tier != "pre-restore" and self._last_dirty_at == dirty_stamp_at_start:
                        self._dirty = False
                        self._dirty_reason = ""
                        self._first_dirty_at = None
                        self._last_dirty_at = None

                return {
                    "skipped": False,
                    "snapshotId": snapshot_id,
                    "filename": filename,
                    "sizeBytes": size_bytes,
                    "durationMs": duration_ms,
                    "manifest": manifest,
                }
            except Exception as exc:
                with self._cond:
                    self._last_error = str(exc) or type(exc).__name__
                    self._consecutive_errors += 1
                    idx = min(self._consecutive_errors - 1, len(ERROR_BACKOFF_SECONDS) - 1)
                    self._next_retry_at = time.monotonic() + ERROR_BACKOFF_SECONDS[idx]
                raise
            finally:
                with self._cond:
                    self._running = False
                    self._cond.notify_all()

    # ---- Scanning & GFS Retention ----

    def _scan_snapshots(self, backup_dir: Path | None = None) -> list[dict[str, Any]]:
        target = backup_dir or self.resolve_backup_dir()
        if not target.is_dir():
            return []
        entries: list[dict[str, Any]] = []
        try:
            for item in target.iterdir():
                if not item.is_file() or not item.name.endswith(SNAPSHOT_EXT):
                    continue
                try:
                    manifest = read_snapshot_manifest(item)
                    st = item.stat()
                    entries.append({
                        "path": item,
                        "filename": item.name,
                        "sizeBytes": st.st_size,
                        "mtime": st.st_mtime,
                        "manifest": manifest,
                    })
                except Exception:
                    # Skip corrupted/unreadable files without crashing list or deleting user files.
                    continue
        except OSError:
            return []

        def _sort_key(entry: dict[str, Any]) -> tuple[float, str]:
            dt = _parse_iso_utc(entry["manifest"].get("createdAt"))
            ts = dt.timestamp() if dt is not None else entry["mtime"]
            return (ts, entry["filename"])

        entries.sort(key=_sort_key, reverse=True)
        return entries

    def prune_snapshots(
        self,
        *,
        backup_dir: Path | None = None,
        now_ts: float | None = None,
    ) -> dict[str, int]:
        """Apply GFS retention policy and clean stale `.tmp` / `.part` files."""
        target = backup_dir or self.resolve_backup_dir()
        if not target.is_dir():
            return {"deletedSnapshots": 0, "deletedTemps": 0, "keptSnapshots": 0}

        now = time.time() if now_ts is None else float(now_ts)
        deleted_temps = 0
        try:
            for item in target.iterdir():
                if not item.is_file():
                    continue
                if item.name.endswith((".tmp", ".part")):
                    try:
                        age = now - item.stat().st_mtime
                        if age >= STALE_TMP_SECONDS:
                            item.unlink(missing_ok=True)
                            deleted_temps += 1
                    except OSError:
                        pass
        except OSError:
            pass

        snaps = self._scan_snapshots(target)
        keep_paths: set[Path] = set()

        pre_restore_snaps = [s for s in snaps if s["manifest"].get("tier") == "pre-restore"]
        regular_snaps = [s for s in snaps if s["manifest"].get("tier") != "pre-restore"]

        # 1. pre-restore independent quota (latest 3)
        for s in pre_restore_snaps[:QUOTA_PRE_RESTORE]:
            keep_paths.add(s["path"])

        # 2. realtime quota (latest 10 regular snapshots)
        for s in regular_snaps[:QUOTA_REALTIME]:
            keep_paths.add(s["path"])

        # 3. manual quota (latest 5 manual snapshots)
        manual_snaps = [s for s in regular_snaps if s["manifest"].get("tier") == "manual"]
        for s in manual_snaps[:QUOTA_MANUAL]:
            keep_paths.add(s["path"])

        # 4. daily quota (latest 1 per local calendar day for 7 distinct days)
        seen_days: set[str] = set()
        for s in regular_snaps:
            dt = _parse_iso_utc(s["manifest"].get("createdAt"))
            if dt is None:
                dt = datetime.fromtimestamp(s["mtime"], tz=timezone.utc)
            local_dt = dt.astimezone()
            day_key = local_dt.strftime("%Y-%m-%d")
            if day_key not in seen_days:
                seen_days.add(day_key)
                keep_paths.add(s["path"])
                if len(seen_days) >= QUOTA_DAILY:
                    break

        # 5. weekly quota (latest 1 per ISO week for 4 distinct weeks)
        seen_weeks: set[tuple[int, int]] = set()
        for s in regular_snaps:
            dt = _parse_iso_utc(s["manifest"].get("createdAt"))
            if dt is None:
                dt = datetime.fromtimestamp(s["mtime"], tz=timezone.utc)
            local_dt = dt.astimezone()
            iso_year, iso_week, _ = local_dt.isocalendar()
            week_key = (iso_year, iso_week)
            if week_key not in seen_weeks:
                seen_weeks.add(week_key)
                keep_paths.add(s["path"])
                if len(seen_weeks) >= QUOTA_WEEKLY:
                    break

        deleted_snaps = 0
        for s in snaps:
            if s["path"] not in keep_paths:
                try:
                    s["path"].unlink(missing_ok=True)
                    deleted_snaps += 1
                except OSError:
                    pass

        return {
            "deletedSnapshots": deleted_snaps,
            "deletedTemps": deleted_temps,
            "keptSnapshots": len(keep_paths),
        }

    def list_snapshots(self) -> list[dict[str, Any]]:
        """List all snapshots in the backup directory, newest first (reads manifest.json only)."""
        snaps = self._scan_snapshots()
        return [
            {
                **s["manifest"],
                "filename": s["filename"],
                "sizeBytes": s["sizeBytes"],
            }
            for s in snaps
        ]

    def resolve_snapshot_path(self, snapshot_id: str) -> Path:
        cleaned = str(snapshot_id or "").strip()
        if not cleaned or "/" in cleaned or "\\" in cleaned or ".." in cleaned:
            raise ValueError("无效的快照 ID")
        for s in self._scan_snapshots():
            if str(s["manifest"].get("snapshotId")) == cleaned:
                return s["path"]
        raise LookupError("指定的快照不存在或已被清理")

    # ---- Restore ----

    def _assert_no_active_imports(self) -> None:
        active = [t for t in self.store.recover() if t.status in ACTIVE_IMPORT_STATUSES]
        if active:
            raise AutoBackupConflict("当前有正在进行的导入任务，请等待完成或取消后再恢复快照")

    def _apply_restore(
        self,
        zip_path: Path,
        *,
        mode: str = "replace",
        rebuild_search_sync: bool = False,
    ) -> dict[str, Any]:
        if self.read_only:
            raise PermissionError("只读模式下无法恢复快照")
        if mode not in ("replace", "merge"):
            raise ValueError("不支持的恢复模式，请使用 replace 或 merge")

        with self._op_lock:
            self._assert_no_active_imports()
            manifest, payload = verify_and_extract_snapshot(zip_path)

            # Mandatory pre-restore safety snapshot — abort restore if it fails!
            try:
                pre_snap = self.create_snapshot(trigger="pre-restore", tier="pre-restore", force=True)
            except Exception as exc:
                raise AutoBackupError(f"无法生成恢复前保护快照，已中止恢复以保护当前数据：{exc}") from exc

            counts = restore_backup_json(self.store, payload, mode=mode)
            invalidate_source_frameworks_cache()

            active_search = self.search_index or getattr(self.store, "search_index", None)
            search_rebuilding = False
            if active_search is not None:
                if rebuild_search_sync:
                    active_search.rebuild_all()
                else:
                    active_search.ensure_ready_background()
                    search_rebuilding = True

            # Reset dirty state since we just restored to a clean snapshot state
            with self._cond:
                self._dirty = False
                self._dirty_reason = ""
                self._first_dirty_at = None
                self._last_dirty_at = None
                self._last_sha256 = None

            return {
                "ok": True,
                "mode": mode,
                "snapshotId": manifest.get("snapshotId"),
                "preRestoreSnapshotId": pre_snap.get("snapshotId"),
                "restored": counts,
                "searchRebuilding": search_rebuilding,
            }

    def restore_snapshot(
        self,
        snapshot_id: str,
        *,
        mode: str = "replace",
        rebuild_search_sync: bool = False,
    ) -> dict[str, Any]:
        snap_path = self.resolve_snapshot_path(snapshot_id)
        return self._apply_restore(snap_path, mode=mode, rebuild_search_sync=rebuild_search_sync)

    def import_and_restore_zip(
        self,
        zip_path: Path,
        *,
        mode: str = "merge",
        rebuild_search_sync: bool = False,
    ) -> dict[str, Any]:
        return self._apply_restore(zip_path, mode=mode, rebuild_search_sync=rebuild_search_sync)

    # ---- Status ----

    def status(self) -> dict[str, Any]:
        enabled = self.is_enabled()
        custom_dir = self.get_configured_backup_dir()
        resolved_dir = self.resolve_backup_dir()
        cloud_provider = detect_cloud_sync_provider(resolved_dir)

        dir_valid = True
        dir_error = ""
        if resolved_dir.exists():
            if not resolved_dir.is_dir():
                dir_valid = False
                dir_error = "备份路径不是有效文件夹"
            elif not os.access(resolved_dir, os.W_OK | os.X_OK):
                dir_valid = False
                dir_error = "备份目录没有写入权限"
        elif custom_dir and not resolved_dir.parent.exists():
            dir_valid = False
            dir_error = "备份目录不可用（外置盘或同步目录未挂载）"

        snaps = self._scan_snapshots(resolved_dir) if dir_valid and resolved_dir.is_dir() else []
        total_bytes = sum(int(s["sizeBytes"]) for s in snaps)
        latest = snaps[0] if snaps else None

        with self._cond:
            dirty = self._dirty
            dirty_reason = self._dirty_reason
            running = self._running
            last_error = self._last_error
            last_checked_at = self._last_checked_at
            latest_id = latest["manifest"].get("snapshotId") if latest else None
            last_snap_at = latest["manifest"].get("createdAt") if latest else None
            last_snap_id = latest_id
            last_snap_bytes = int(latest["sizeBytes"]) if latest else 0
            last_snap_duration_ms = (
                self._last_snapshot_duration_ms
                if latest_id and latest_id == self._last_snapshot_id
                else 0
            )

        if self.read_only or not enabled:
            health = "disabled"
        elif not dir_valid or last_error:
            health = "error"
        elif dirty or running:
            health = "pending"
        else:
            health = "ok"

        prefs = self._read_prefs()
        media_mirror_enabled = False if self.read_only else bool(prefs.get(PREF_KEY_MEDIA_MIRROR_ENABLED) or False)
        custom_mirror_dir = str(prefs.get(PREF_KEY_MEDIA_MIRROR_DIR) or "").strip()
        resolved_mirror_dir = Path(custom_mirror_dir).expanduser() if custom_mirror_dir else (resolved_dir / "content-mirror")

        return {
            "enabled": enabled,
            "readOnly": self.read_only,
            "health": health,
            "backupDir": str(resolved_dir),
            "defaultBackupDir": str(self._default_backup_dir),
            "isCustomDir": bool(custom_dir),
            "backupDirValid": dir_valid,
            "backupDirError": dir_error,
            "cloudProvider": cloud_provider,
            "mediaMirrorEnabled": media_mirror_enabled,
            "mediaMirrorDir": str(resolved_mirror_dir),
            "dirty": dirty,
            "dirtyReason": dirty_reason,
            "running": running,
            "lastSnapshotAt": last_snap_at,
            "lastSnapshotId": last_snap_id,
            "lastSnapshotBytes": last_snap_bytes,
            "lastSnapshotDurationMs": last_snap_duration_ms,
            "lastCheckedAt": last_checked_at,
            "lastError": last_error or dir_error,
            "snapshotCount": len(snaps),
            "totalBytes": total_bytes,
            "latestCounts": latest["manifest"].get("counts") if latest else None,
            "quotas": {
                "realtime": QUOTA_REALTIME,
                "daily": QUOTA_DAILY,
                "weekly": QUOTA_WEEKLY,
                "preRestore": QUOTA_PRE_RESTORE,
                "manual": QUOTA_MANUAL,
            },
            "platform": f"pc-{sys.platform}",
        }

    # ---- Debounced Scheduler & Lifecycle ----

    def mark_dirty(self, reason: str = "mutation") -> None:
        if self.read_only:
            return
        now = time.monotonic()
        with self._cond:
            if not self._dirty:
                self._first_dirty_at = now
            self._dirty = True
            self._dirty_reason = reason
            self._last_dirty_at = now
            self._cond.notify_all()

    def start(self) -> None:
        if self.read_only:
            return
        with self._cond:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                return
            self._stop_event.clear()
            self._started_at = time.monotonic()
            self._worker_thread = threading.Thread(
                target=self._worker_loop,
                name="auto-backup-worker",
                daemon=True,
            )
            self._worker_thread.start()

    def stop(self, timeout: float = 3.0) -> None:
        self._stop_event.set()
        with self._cond:
            self._cond.notify_all()
        thread = self._worker_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=timeout)

    def flush_if_dirty(self, *, reason: str = "shutdown", timeout: float = 4.0) -> dict[str, Any] | None:
        """Synchronously flush pending dirty data (used on graceful shutdown)."""
        if self.read_only or not self.is_enabled():
            return None
        with self._cond:
            if not self._dirty:
                return None
            self._dirty = False
            self._dirty_reason = ""
            self._first_dirty_at = None
            self._last_dirty_at = None
        try:
            return self.create_snapshot(trigger=reason, tier="realtime", force=False)
        except Exception:
            with self._cond:
                if not self._dirty:
                    now_t = time.monotonic()
                    self._dirty = True
                    self._dirty_reason = reason
                    self._first_dirty_at = now_t
                    self._last_dirty_at = now_t
            logging.exception("Auto-backup flush_if_dirty(%s) failed", reason)
            return None

    def _should_run_startup_snapshot(self) -> bool:
        snaps = self._scan_snapshots()
        if not snaps:
            return True
        latest_dt = _parse_iso_utc(snaps[0]["manifest"].get("createdAt"))
        if latest_dt is None:
            return False
        age = (datetime.now(timezone.utc) - latest_dt).total_seconds()
        return age >= STARTUP_STALE_SECONDS

    def _worker_loop(self) -> None:
        while not self._stop_event.is_set():
            trigger_to_run: str | None = None
            with self._cond:
                while not self._stop_event.is_set():
                    now = time.monotonic()
                    enabled = self.is_enabled()

                    if not enabled:
                        self._cond.wait(timeout=5.0)
                        continue

                    # Respect error backoff
                    if self._next_retry_at is not None and now < self._next_retry_at:
                        wait_s = min(5.0, self._next_retry_at - now)
                        self._cond.wait(timeout=max(0.05, wait_s))
                        continue

                    # 1. Dirty debounce / max-wait check
                    if self._dirty and self._last_dirty_at is not None and self._first_dirty_at is not None:
                        debounce_due = self._last_dirty_at + self.debounce_seconds
                        max_wait_due = self._first_dirty_at + self.max_wait_seconds
                        due = min(debounce_due, max_wait_due)
                        if now >= due:
                            trigger_to_run = "max-wait" if (max_wait_due <= debounce_due and now >= max_wait_due) else "debounce"
                            self._dirty = False
                            self._dirty_reason = ""
                            self._first_dirty_at = None
                            self._last_dirty_at = None
                            break
                        self._cond.wait(timeout=max(0.05, due - now))
                        continue

                    # 2. Startup fallback check (after startup_delay_seconds)
                    if not self._startup_checked and self._started_at is not None:
                        startup_due = self._started_at + self.startup_delay_seconds
                        if now >= startup_due:
                            self._startup_checked = True
                            trigger_to_run = "startup"
                            break
                        self._cond.wait(timeout=max(0.05, startup_due - now))
                        continue

                    self._cond.wait(timeout=5.0)

            if self._stop_event.is_set() or not trigger_to_run:
                continue

            if trigger_to_run == "startup":
                try:
                    if self._should_run_startup_snapshot():
                        self.create_snapshot(trigger="startup", tier="realtime", force=False)
                except Exception:
                    logging.exception("Startup auto-backup failed")
                continue

            try:
                self.create_snapshot(trigger=trigger_to_run, tier="realtime", force=False)
            except Exception:
                # Re-mark dirty so it retries after backoff (e.g. when external drive reconnects)
                with self._cond:
                    if not self._dirty:
                        self._dirty = True
                        self._dirty_reason = "retry"
                        self._first_dirty_at = time.monotonic()
                        self._last_dirty_at = time.monotonic()
                logging.exception("Debounced auto-backup (%s) failed", trigger_to_run)
