"""Unidirectional incremental cold-media mirror syncer for PC (`public/content` -> `<backup_dir>/content-mirror/`).

Safety invariants:
- Strictly unidirectional `source -> mirror`: NEVER creates, modifies, touches, or deletes
  any file or directory inside `content_dir`.
- Append-only mirror by default: never deletes files on the mirror side automatically.
- Streaming 256 KB chunked copy with atomic `.tmp -> fsync -> os.replace` publication.
- Supports responsive cancellation mid-file and seamless resume skipping already-synced files.
- Excludes top-level `versions/` crawler archives, `.DS_Store`, `Thumbs.db`, `*.tmp`, `*.part`, and all symlinks.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import secrets
import shutil
import stat as stat_mod
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .auto_backup import default_backup_dir_for_layout
from .backup import _select_source_folders
from .file_commit import flush as flush_fd, sync_dir
from .portable import StorageLayout, read_local_prefs, write_local_prefs
from .storage_paths import detect_cloud_sync_provider, validate_backup_directory
from .task_store import TaskStore

MIRROR_INDEX_FILENAME = ".mirror-index.json"
MIRROR_INDEX_SCHEMA_VERSION = 1
DEFAULT_CHUNK_SIZE = 256 * 1024  # 256 KB
DEFAULT_MIN_FREE_DISK_BYTES = 50 * 1024 * 1024  # 50 MB circuit breaker
INDEX_FLUSH_INTERVAL = 25

PREF_KEY_MEDIA_MIRROR_ENABLED = "mediaMirrorEnabled"
PREF_KEY_MEDIA_MIRROR_DIR = "mediaMirrorDir"

_EXCLUDED_FILENAMES_LOWER = frozenset({".ds_store", "thumbs.db", MIRROR_INDEX_FILENAME.lower()})
_EXCLUDED_SUFFIXES = (".tmp", ".part")
_STALE_TMP_SECONDS = 600.0


class MediaMirrorError(RuntimeError):
    """Raised when cold media mirroring cannot proceed."""


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _is_excluded_filename(name: str) -> bool:
    if not name:
        return True
    lower = name.lower()
    if lower in _EXCLUDED_FILENAMES_LOWER:
        return True
    if lower.endswith(_EXCLUDED_SUFFIXES):
        return True
    if lower.startswith(".koma-mirror-"):
        return True
    return False


class MediaMirrorSyncer:
    """Incremental one-way syncer mirroring cold media from `content_dir` to external backup storage."""

    def __init__(
        self,
        store: TaskStore,
        content_dir: Path,
        *,
        layout: StorageLayout | None = None,
        local_prefs_path: Path | None = None,
        backup_dir_provider: Callable[[], Path] | None = None,
        default_backup_dir: Path | None = None,
        chunk_size: int = DEFAULT_CHUNK_SIZE,
        min_free_disk_bytes: int = DEFAULT_MIN_FREE_DISK_BYTES,
        read_only: bool = False,
    ) -> None:
        self.store = store
        self.content_dir = content_dir.expanduser().resolve()
        self.layout = layout
        self._prefs_path = local_prefs_path or getattr(store, "local_prefs_path", None) or (
            layout.local_prefs_path if layout is not None else None
        )
        self._backup_dir_provider = backup_dir_provider
        self._default_backup_dir = (
            default_backup_dir.expanduser().resolve()
            if default_backup_dir is not None
            else default_backup_dir_for_layout(layout)
        )
        self.chunk_size = max(16 * 1024, int(chunk_size))
        self.min_free_disk_bytes = max(0, int(min_free_disk_bytes))
        self.read_only = bool(read_only)

        self._state_lock = threading.RLock()
        self._cancel_event = threading.Event()
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None
        self._resync_requested = False

        self._running = False
        self._cancelling = False
        self._cancelled = False
        self._strict_mode = False
        self._total_files = 0
        self._processed_files = 0
        self._copied_files = 0
        self._skipped_files = 0
        self._copied_bytes = 0
        self._total_bytes = 0
        self._last_sync_at: str | None = None
        self._last_sync_duration_ms = 0
        self._last_trigger = ""
        self._last_error = ""
        self._index_mtime_cache: tuple[str, int, str | None] | None = None

    # ---- Configuration ----

    def _read_prefs(self) -> dict[str, Any]:
        return read_local_prefs(self._prefs_path)

    def _write_prefs(self, updates: dict[str, Any]) -> dict[str, Any]:
        return write_local_prefs(updates, self._prefs_path)

    def is_enabled(self) -> bool:
        if self.read_only:
            return False
        prefs = self._read_prefs()
        val = prefs.get(PREF_KEY_MEDIA_MIRROR_ENABLED)
        return bool(val) if val is not None else False

    def get_configured_mirror_dir(self) -> str:
        prefs = self._read_prefs()
        return str(prefs.get(PREF_KEY_MEDIA_MIRROR_DIR) or "").strip()

    def _resolve_base_backup_dir(self) -> Path:
        if self._backup_dir_provider is not None:
            try:
                return self._backup_dir_provider().expanduser()
            except Exception:
                pass
        return self._default_backup_dir

    def resolve_mirror_dir(self) -> Path:
        custom = self.get_configured_mirror_dir()
        if custom:
            return Path(custom).expanduser()
        return self._resolve_base_backup_dir() / "content-mirror"

    def update_config(
        self,
        *,
        enabled: bool | None = None,
        mirror_dir: str | None = None,
        create_if_missing: bool = True,
    ) -> dict[str, Any]:
        if self.read_only:
            raise PermissionError("只读模式下无法修改冷媒体镜像配置")
        updates: dict[str, Any] = {}
        if enabled is not None:
            if not isinstance(enabled, bool):
                raise ValueError("mediaMirrorEnabled 必须为布尔值")
            updates[PREF_KEY_MEDIA_MIRROR_ENABLED] = enabled
        if mirror_dir is not None:
            if not isinstance(mirror_dir, str):
                raise ValueError("mediaMirrorDir 必须为字符串")
            trimmed = mirror_dir.strip()
            if not trimmed:
                updates[PREF_KEY_MEDIA_MIRROR_DIR] = ""
            else:
                validated = validate_backup_directory(
                    trimmed,
                    self.layout,
                    data_dir=self.store.path.parent,
                    db_dir=self.store.path.parent,
                    content_dir=self.content_dir,
                    create_if_missing=create_if_missing,
                )
                updates[PREF_KEY_MEDIA_MIRROR_DIR] = str(validated)
        if updates:
            self._write_prefs(updates)
            with self._state_lock:
                self._last_error = ""
        return self.status()

    # ---- Scanning & Index ----

    def _list_all_source_ids(self) -> list[str]:
        try:
            with self.store.lock, self.store.db() as conn:
                rows = conn.execute("SELECT id FROM sources ORDER BY created_at").fetchall()
                return [str(r["id"]) for r in rows if r["id"]]
        except Exception:
            active = [str(s["id"]) for s in self.store.list_sources(archived=False) if s.get("id")]
            archived = [str(s["id"]) for s in self.store.list_sources(archived=True) if s.get("id")]
            return active + archived

    def scan_source_files(self) -> list[tuple[str, Path, os.stat_result]]:
        """Scan `_media/` and valid source folders in `content_dir` without modifying anything."""
        root_resolved = self.content_dir.resolve()
        if not root_resolved.is_dir():
            return []

        results: list[tuple[str, Path, os.stat_result]] = []
        seen_rel: set[str] = set()

        def _collect_dir(base_dir: Path, *, exclude_top_versions: bool) -> None:
            if self._cancel_event.is_set() or base_dir.is_symlink() or not base_dir.is_dir():
                return
            try:
                base_resolved = base_dir.resolve()
            except OSError:
                return
            if base_resolved != root_resolved and not base_resolved.is_relative_to(root_resolved):
                return

            for walk_root, dirs, files in os.walk(base_dir, followlinks=False):
                if self._cancel_event.is_set():
                    dirs[:] = []
                    return
                walk_path = Path(walk_root)
                try:
                    rel_dir = walk_path.relative_to(base_dir)
                except ValueError:
                    dirs[:] = []
                    continue

                # Prune symlinks and top-level versions/ directory (case-insensitive for macOS/Windows)
                kept_dirs: list[str] = []
                for d in sorted(dirs):
                    if exclude_top_versions and not rel_dir.parts and d.lower() == "versions":
                        continue
                    cand_dir = walk_path / d
                    if cand_dir.is_symlink():
                        continue
                    kept_dirs.append(d)
                dirs[:] = kept_dirs

                for name in sorted(files):
                    if self._cancel_event.is_set():
                        return
                    if _is_excluded_filename(name):
                        continue
                    fp = walk_path / name
                    try:
                        st = fp.lstat()
                    except OSError:
                        continue
                    if stat_mod.S_ISLNK(st.st_mode) or not stat_mod.S_ISREG(st.st_mode):
                        continue
                    rel_posix = fp.relative_to(root_resolved).as_posix()
                    if rel_posix in seen_rel:
                        continue
                    seen_rel.add(rel_posix)
                    results.append((rel_posix, fp, st))

        # 1. _media/
        media_dir = root_resolved / "_media"
        if media_dir.is_dir() and not media_dir.is_symlink():
            _collect_dir(media_dir, exclude_top_versions=False)

        # 2. Valid source folders (reuse server.backup._select_source_folders)
        source_folders = _select_source_folders(root_resolved, self._list_all_source_ids())
        for folder in source_folders:
            if self._cancel_event.is_set():
                break
            folder_dir = root_resolved / folder
            if folder_dir.is_symlink() or not folder_dir.is_dir():
                continue
            _collect_dir(folder_dir, exclude_top_versions=True)

        results.sort(key=lambda item: item[0])
        return results

    def _load_index(self, mirror_dir: Path) -> dict[str, dict[str, Any]]:
        index_path = mirror_dir / MIRROR_INDEX_FILENAME
        if not index_path.is_file() or index_path.is_symlink():
            return {}
        try:
            raw = json.loads(index_path.read_text(encoding="utf-8"))
            files = raw.get("files") if isinstance(raw, dict) else None
            if not isinstance(files, dict):
                return {}
            cleaned: dict[str, dict[str, Any]] = {}
            for k, v in files.items():
                if isinstance(k, str) and isinstance(v, dict):
                    cleaned[k] = {
                        "size": int(v.get("size") or 0),
                        "mtime_ns": int(v.get("mtime_ns") or 0),
                        "sha256": str(v.get("sha256") or "") or None,
                    }
            return cleaned
        except (OSError, ValueError, TypeError):
            return {}

    def _save_index_atomic(self, mirror_dir: Path, files_index: dict[str, dict[str, Any]]) -> None:
        index_path = mirror_dir / MIRROR_INDEX_FILENAME
        if index_path.is_symlink():
            raise MediaMirrorError("镜像索引路径不能为符号链接")
        tmp_path = mirror_dir / f".koma-mirror-idx-{secrets.token_hex(4)}.tmp"
        payload = {
            "schemaVersion": MIRROR_INDEX_SCHEMA_VERSION,
            "updatedAt": _utc_now_iso(),
            "files": files_index,
        }
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        try:
            with tmp_path.open("wb") as fh:
                fh.write(raw)
                fh.flush()
                flush_fd(fh.fileno())
            os.replace(tmp_path, index_path)
            sync_dir(mirror_dir)
        except Exception:
            tmp_path.unlink(missing_ok=True)
            raise

    def _forbidden_roots(self) -> list[tuple[str, Path]]:
        roots: list[tuple[str, Path]] = [("离线内容目录", self.content_dir)]
        if self.layout is not None:
            roots.extend([
                ("活跃数据目录", self.layout.data_root),
                ("数据库目录", self.layout.db_dir),
                ("离线内容目录", self.layout.content_dir),
            ])
        try:
            roots.append(("数据库目录", self.store.path.parent))
        except Exception:
            pass
        return roots

    def _check_mirror_containment(self, candidate: Path) -> None:
        for label, f_root in self._forbidden_roots():
            try:
                f_res = f_root.expanduser().resolve()
            except OSError:
                continue
            if candidate == f_res or candidate.is_relative_to(f_res) or f_res.is_relative_to(candidate):
                raise MediaMirrorError(f"镜像目标目录不能与{label}重叠或相互包含")

    def _cleanup_stale_index_tmps(self, mirror_dir: Path) -> None:
        now = time.time()
        try:
            for item in mirror_dir.iterdir():
                if not item.is_file() or item.is_symlink():
                    continue
                if item.name.startswith(".koma-mirror-idx-") and item.name.endswith(".tmp"):
                    try:
                        if now - item.stat().st_mtime >= _STALE_TMP_SECONDS:
                            item.unlink(missing_ok=True)
                    except OSError:
                        pass
        except OSError:
            pass

    def _check_free_disk_space(self, mirror_dir: Path) -> None:
        if self.min_free_disk_bytes > 0:
            free_bytes = shutil.disk_usage(mirror_dir).free
            if free_bytes < self.min_free_disk_bytes:
                mb = max(1, self.min_free_disk_bytes // (1024 * 1024)) if self.min_free_disk_bytes >= 1024 * 1024 else 0
                label = f"{mb} MB" if mb > 0 else f"{self.min_free_disk_bytes} B"
                raise MediaMirrorError(f"目标磁盘可用空间不足 {label}，已暂停冷媒体同步")

    def _ensure_mirror_dir_ready(self) -> Path:
        target = self.resolve_mirror_dir().expanduser()
        # Resolve nearest existing ancestor first so symlinks cannot escape into active dirs before mkdir
        anc = target
        while not anc.exists():
            if anc.parent == anc:
                break
            anc = anc.parent
        try:
            anc_res = anc.resolve()
            rel_tail = target.relative_to(anc)
            target_proj = (anc_res / rel_tail).resolve()
        except (OSError, ValueError):
            target_proj = target
        self._check_mirror_containment(target_proj)

        if not target.exists():
            is_custom = bool(self.get_configured_mirror_dir())
            if is_custom and not target.parent.exists():
                raise MediaMirrorError("自定义冷媒体镜像目录不可用（外置盘或同步目录未挂载）")
            try:
                target.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                raise MediaMirrorError(f"无法创建冷媒体镜像目录：{exc}") from exc
        if not target.is_dir():
            raise MediaMirrorError("冷媒体镜像路径不是有效目录")
        resolved_target = target.resolve()
        self._check_mirror_containment(resolved_target)
        if not os.access(resolved_target, os.W_OK | os.X_OK):
            raise MediaMirrorError("冷媒体镜像目录没有写入权限")
        self._check_free_disk_space(resolved_target)
        self._cleanup_stale_index_tmps(resolved_target)
        return resolved_target

    def _validate_dest_path(self, mirror_dir: Path, rel_path: str) -> Path | None:
        """Validate `dest_path` inside `mirror_dir`, rejecting symlinked ancestors or targets."""
        parts = [p for p in rel_path.split("/") if p]
        if not parts or any(p in (".", "..") for p in parts):
            return None
        cur = mirror_dir
        for part in parts[:-1]:
            cur = cur / part
            if cur.is_symlink():
                return None
            if cur.exists():
                if not cur.is_dir():
                    return None
                try:
                    cur_res = cur.resolve()
                except OSError:
                    return None
                if cur_res != mirror_dir and not cur_res.is_relative_to(mirror_dir):
                    return None
        dest = cur / parts[-1]
        if dest.is_symlink():
            return None
        if dest.exists() and dest.is_dir():
            return None
        return dest

    def _sha256_file(self, path: Path) -> str | None:
        hasher = hashlib.sha256()
        with path.open("rb") as fh:
            while True:
                if self._cancel_event.is_set():
                    return None
                chunk = fh.read(self.chunk_size)
                if not chunk:
                    break
                hasher.update(chunk)
        return hasher.hexdigest()

    def _copy_file_atomic(
        self,
        src_path: Path,
        dest_path: Path,
        src_st: os.stat_result,
        *,
        compute_sha256: bool = False,
    ) -> tuple[bool, str | None]:
        """Stream-copy `src_path` -> `dest_path` atomically in 256KB chunks; returns (completed, sha256)."""
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = dest_path.parent / f".koma-mirror-{secrets.token_hex(4)}.tmp"
        hasher = hashlib.sha256() if compute_sha256 else None
        written = 0
        try:
            with src_path.open("rb") as src_f, tmp_path.open("wb") as dst_f:
                while True:
                    if self._cancel_event.is_set():
                        with self._state_lock:
                            self._copied_bytes = max(0, self._copied_bytes - written)
                        return False, None
                    chunk = src_f.read(self.chunk_size)
                    if not chunk:
                        break
                    dst_f.write(chunk)
                    if hasher is not None:
                        hasher.update(chunk)
                    n = len(chunk)
                    written += n
                    with self._state_lock:
                        self._copied_bytes += n
                dst_f.flush()
                flush_fd(dst_f.fileno())
            if self._cancel_event.is_set():
                with self._state_lock:
                    self._copied_bytes = max(0, self._copied_bytes - written)
                tmp_path.unlink(missing_ok=True)
                return False, None
            try:
                os.utime(tmp_path, ns=(src_st.st_atime_ns, src_st.st_mtime_ns))
            except OSError:
                pass
            os.replace(tmp_path, dest_path)
            return True, (hasher.hexdigest() if hasher is not None else None)
        except Exception:
            if written > 0:
                with self._state_lock:
                    self._copied_bytes = max(0, self._copied_bytes - written)
            tmp_path.unlink(missing_ok=True)
            raise
        finally:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)

    # ---- Execution ----

    def _prepare_run_locked(self, *, strict_sha256: bool, trigger: str) -> None:
        """Reset run counters and claim `_running = True` while holding `_state_lock`."""
        self._running = True
        self._cancelling = False
        self._cancelled = False
        self._strict_mode = bool(strict_sha256)
        self._total_files = 0
        self._processed_files = 0
        self._copied_files = 0
        self._skipped_files = 0
        self._copied_bytes = 0
        self._total_bytes = 0
        self._last_trigger = trigger
        self._last_error = ""
        self._cancel_event.clear()

    def _execute_claimed_sync(self, *, strict_sha256: bool) -> bool:
        """Execute one sync pass assuming caller has already claimed `_running = True`.

        Returns True if a coalesced follow-up sync was requested while this pass ran.
        """
        t0 = time.monotonic()
        mirror_dir: Path | None = None
        files_index: dict[str, dict[str, Any]] = {}
        index_dirty = False
        copies_since_flush = 0

        try:
            mirror_dir = self._ensure_mirror_dir_ready()
            files_index = self._load_index(mirror_dir)
            source_files = self.scan_source_files()
            if self._cancel_event.is_set():
                with self._state_lock:
                    self._cancelled = True
                source_files = []

            total_bytes = sum(int(st.st_size) for _, _, st in source_files)
            with self._state_lock:
                self._total_files = len(source_files)
                self._total_bytes = total_bytes

            for rel_path, src_path, src_st in source_files:
                if self._cancel_event.is_set():
                    with self._state_lock:
                        self._cancelled = True
                    break

                dest_path = self._validate_dest_path(mirror_dir, rel_path)
                if dest_path is None:
                    with self._state_lock:
                        self._skipped_files += 1
                        self._processed_files += 1
                    continue

                src_size = int(src_st.st_size)
                src_mtime_ns = int(src_st.st_mtime_ns)
                idx_entry = files_index.get(rel_path)

                dest_exists = False
                dest_st: os.stat_result | None = None
                if dest_path.exists() and not dest_path.is_symlink() and dest_path.is_file():
                    try:
                        dest_st = dest_path.stat()
                        dest_exists = True
                    except OSError:
                        dest_exists = False

                should_skip = False
                existing_sha: str | None = idx_entry.get("sha256") if idx_entry else None

                if dest_exists and dest_st is not None and int(dest_st.st_size) == src_size:
                    idx_fast_match = (
                        idx_entry is not None
                        and int(idx_entry.get("size") or -1) == src_size
                        and int(idx_entry.get("mtime_ns") or -1) == src_mtime_ns
                    )
                    dest_mtime_match = int(dest_st.st_mtime_ns) == src_mtime_ns

                    if not strict_sha256:
                        if idx_fast_match or dest_mtime_match:
                            should_skip = True
                            if not idx_fast_match:
                                files_index[rel_path] = {
                                    "size": src_size,
                                    "mtime_ns": src_mtime_ns,
                                    "sha256": existing_sha,
                                }
                                index_dirty = True
                    else:
                        try:
                            src_sha = self._sha256_file(src_path)
                        except FileNotFoundError:
                            with self._state_lock:
                                self._skipped_files += 1
                                self._processed_files += 1
                            continue
                        if src_sha is None:
                            with self._state_lock:
                                self._cancelled = True
                            break
                        dst_sha = self._sha256_file(dest_path)
                        if dst_sha is None:
                            with self._state_lock:
                                self._cancelled = True
                            break
                        if src_sha == dst_sha:
                            should_skip = True
                            if not idx_fast_match or existing_sha != src_sha:
                                files_index[rel_path] = {
                                    "size": src_size,
                                    "mtime_ns": src_mtime_ns,
                                    "sha256": src_sha,
                                }
                                index_dirty = True
                            if not dest_mtime_match:
                                try:
                                    os.utime(dest_path, ns=(src_st.st_atime_ns, src_st.st_mtime_ns))
                                except OSError:
                                    pass

                if should_skip:
                    with self._state_lock:
                        self._skipped_files += 1
                        self._processed_files += 1
                    continue

                # Re-check disk space circuit breaker before copying each file
                self._check_free_disk_space(mirror_dir)

                # Copy source -> mirror atomically (skip cleanly if source vanished mid-sync)
                try:
                    completed, copied_sha = self._copy_file_atomic(
                        src_path,
                        dest_path,
                        src_st,
                        compute_sha256=strict_sha256,
                    )
                except FileNotFoundError:
                    if not src_path.exists():
                        with self._state_lock:
                            self._skipped_files += 1
                            self._processed_files += 1
                        continue
                    raise

                if not completed:
                    with self._state_lock:
                        self._cancelled = True
                    break

                files_index[rel_path] = {
                    "size": src_size,
                    "mtime_ns": src_mtime_ns,
                    "sha256": copied_sha,
                }
                index_dirty = True
                copies_since_flush += 1
                with self._state_lock:
                    self._copied_files += 1
                    self._processed_files += 1

                if copies_since_flush >= INDEX_FLUSH_INTERVAL:
                    self._save_index_atomic(mirror_dir, files_index)
                    index_dirty = False
                    copies_since_flush = 0

            duration_ms = int((time.monotonic() - t0) * 1000)
            with self._state_lock:
                self._last_sync_duration_ms = duration_ms
                if not self._cancelled:
                    self._last_sync_at = _utc_now_iso()
        except Exception as exc:
            with self._state_lock:
                self._last_error = str(exc) or type(exc).__name__
                self._last_sync_duration_ms = int((time.monotonic() - t0) * 1000)
            raise
        finally:
            if mirror_dir is not None and index_dirty:
                try:
                    self._save_index_atomic(mirror_dir, files_index)
                except Exception:
                    logging.exception("Failed to flush .mirror-index.json")

        with self._state_lock:
            should_resync = (
                self._resync_requested
                and not self._cancelled
                and not self._stop_event.is_set()
                and not self._last_error
                and self.is_enabled()
            )
            self._resync_requested = False
            return should_resync

    def run_sync(self, *, strict_sha256: bool = False, trigger: str = "manual") -> dict[str, Any]:
        """Synchronously perform one incremental mirror pass (single-flight, cancellable)."""
        if self.read_only:
            raise PermissionError("只读模式下无法执行冷媒体增量镜像")

        with self._state_lock:
            if self._running:
                return {**self.status(), "alreadyRunning": True}
            self._prepare_run_locked(strict_sha256=strict_sha256, trigger=trigger)

        should_resync = False
        try:
            should_resync = self._execute_claimed_sync(strict_sha256=strict_sha256)
        finally:
            with self._state_lock:
                self._running = False
                self._cancelling = False

        if should_resync:
            self.trigger_async("coalesced")

        return {**self.status(), "alreadyRunning": False}

    def start_async(
        self,
        *,
        strict_sha256: bool = False,
        trigger: str = "manual",
        require_enabled: bool = False,
    ) -> dict[str, Any]:
        """Start an asynchronous single-flight mirror pass on a daemon thread."""
        if self.read_only:
            raise PermissionError("只读模式下无法执行冷媒体增量镜像")
        if require_enabled and not self.is_enabled():
            return {**self.status(), "started": False, "alreadyRunning": False}

        with self._state_lock:
            if self._running or (self._worker_thread is not None and self._worker_thread.is_alive()):
                if require_enabled:
                    self._resync_requested = True
                return {**self.status(), "started": False, "alreadyRunning": True}

            self._stop_event.clear()
            self._prepare_run_locked(strict_sha256=strict_sha256, trigger=trigger)

            def _runner() -> None:
                cur_strict = bool(strict_sha256)
                cur_trigger = trigger
                try:
                    while True:
                        should_resync = self._execute_claimed_sync(strict_sha256=cur_strict)
                        if not should_resync:
                            break
                        with self._state_lock:
                            if self._stop_event.is_set() or not self.is_enabled():
                                break
                            cur_strict = False
                            cur_trigger = "coalesced"
                            self._prepare_run_locked(strict_sha256=cur_strict, trigger=cur_trigger)
                except Exception:
                    logging.exception("Background media mirror sync (%s) failed", cur_trigger)
                finally:
                    with self._state_lock:
                        self._running = False
                        self._cancelling = False
                        if self._worker_thread is threading.current_thread():
                            self._worker_thread = None

            t = threading.Thread(
                target=_runner,
                name="media-mirror-worker",
                daemon=True,
            )
            self._worker_thread = t
            t.start()
            snap = self.status()
        return {**snap, "started": True, "alreadyRunning": False}

    def trigger_async(self, reason: str = "auto") -> bool:
        """Fire-and-forget lightweight incremental sync when `mediaMirrorEnabled=True`."""
        if self.read_only or self._stop_event.is_set() or not self.is_enabled():
            return False
        try:
            res = self.start_async(strict_sha256=False, trigger=reason, require_enabled=True)
            return bool(res.get("started"))
        except Exception:
            logging.exception("Media mirror trigger_async(%s) failed", reason)
            return False

    def cancel(self) -> dict[str, Any]:
        """Request cancellation of the currently running mirror pass."""
        if self.read_only:
            raise PermissionError("只读模式下无法操作冷媒体增量镜像")
        with self._state_lock:
            self._resync_requested = False
            if self._running:
                self._cancelling = True
                self._cancel_event.set()
            return self.status()

    def stop(self, timeout: float = 2.0) -> None:
        self._stop_event.set()
        self._cancel_event.set()
        with self._state_lock:
            self._resync_requested = False
            thread = self._worker_thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=timeout)

    def _read_persisted_last_sync_at(self, mirror_dir: Path) -> str | None:
        index_path = mirror_dir / MIRROR_INDEX_FILENAME
        try:
            if index_path.is_symlink() or not index_path.is_file():
                return None
            st = index_path.lstat()
            cache_key = str(index_path)
            cached = self._index_mtime_cache
            if cached is not None and cached[0] == cache_key and cached[1] == st.st_mtime_ns:
                return cached[2]
            # Read only the beginning of the file or parse updatedAt safely
            with index_path.open("r", encoding="utf-8", errors="ignore") as fh:
                head = fh.read(512)
            updated_at: str | None = None
            idx = head.find('"updatedAt"')
            if idx >= 0:
                rest = head[idx + len('"updatedAt"'):]
                colon = rest.find(":")
                if colon >= 0:
                    q1 = rest.find('"', colon + 1)
                    q2 = rest.find('"', q1 + 1) if q1 >= 0 else -1
                    if q1 >= 0 and q2 > q1:
                        updated_at = rest[q1 + 1:q2].strip() or None
            self._index_mtime_cache = (cache_key, st.st_mtime_ns, updated_at)
            return updated_at
        except OSError:
            return None

    def status(self) -> dict[str, Any]:
        enabled = self.is_enabled()
        custom_dir = self.get_configured_mirror_dir()
        resolved_dir = self.resolve_mirror_dir()
        cloud_provider = detect_cloud_sync_provider(resolved_dir)
        with self._state_lock:
            last_sync_at = self._last_sync_at
            total_files = self._total_files
            processed_files = self._processed_files
            running = self._running
            if last_sync_at is None and not running:
                last_sync_at = self._read_persisted_last_sync_at(resolved_dir)
            percent = (
                int(min(100, round((processed_files / total_files) * 100)))
                if total_files > 0
                else (0 if running else 100 if last_sync_at else 0)
            )
            return {
                "enabled": enabled,
                "readOnly": self.read_only,
                "running": running,
                "cancelling": self._cancelling,
                "cancelled": self._cancelled,
                "strictMode": self._strict_mode,
                "mirrorDir": str(resolved_dir),
                "customMirrorDir": custom_dir,
                "isCustomDir": bool(custom_dir),
                "cloudProvider": cloud_provider,
                "totalFiles": total_files,
                "processedFiles": processed_files,
                "copiedFiles": self._copied_files,
                "skippedFiles": self._skipped_files,
                "copiedBytes": self._copied_bytes,
                "totalBytes": self._total_bytes,
                "percent": percent,
                "lastSyncAt": last_sync_at,
                "lastSyncDurationMs": self._last_sync_duration_ms,
                "lastTrigger": self._last_trigger,
                "lastError": self._last_error,
            }
