"""Unified portable data layout, 5-level directory resolution, locking, and cross-platform helpers."""
from __future__ import annotations

import json
import os
import platform as platform_mod
import re
import socket
import sys
import tempfile
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

APP_BUNDLE_ID = "com.lfzcoder.learninglibrary"
APP_DIR_NAME_WIN = "LearningLibrary"
APP_DIR_NAME_LINUX = "learning-library"
PORTABLE_LAYOUT_VERSION = 1
PORTABLE_MIN_APP_VERSION = "1.0.0"
PORTABLE_EXPORTS_TOKEN = "portable://exports"

LOCK_HEARTBEAT_SECONDS = 15.0
LOCK_STALE_SECONDS = 60.0

_WINDOWS_RESERVED_NAMES = frozenset({
    "con", "prn", "aux", "nul",
    *(f"com{i}" for i in range(1, 10)),
    *(f"lpt{i}" for i in range(1, 10)),
})

_ILLEGAL_WIN_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WHITESPACE_RE = re.compile(r"\s+")

_CLOUD_SYNC_PATH_MARKERS = (
    "onedrive",
    "icloud",
    "mobile documents",
    "dropbox",
    "nutstore",
    "坚果云",
    "google drive",
    "googledrive",
    "baidunetdisk",
    "syncthing",
    "nextcloud",
    "owncloud",
)


def _utc_now() -> str:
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


def is_windows_reserved_name(name: str) -> bool:
    """Return True if filename stem (before first dot) is a Windows reserved device name."""
    cleaned = name.strip().rstrip(" .")
    if not cleaned:
        return False
    base = cleaned.split(".", 1)[0].lower()
    return base in _WINDOWS_RESERVED_NAMES


def sanitize_cross_platform_filename(filename: str, default_name: str = "export") -> str:
    """Sanitize a filename so it is safe on Windows, macOS, and Linux."""
    raw = str(filename or "").replace("\\", "/")
    base = raw.rsplit("/", 1)[-1]
    cleaned = _ILLEGAL_WIN_CHARS_RE.sub("_", base)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip().strip(".")
    if not cleaned:
        return default_name
    p = Path(cleaned)
    stem = p.stem.strip().strip(".")
    suffix = p.suffix.rstrip(" .")
    if not stem:
        stem = default_name
    if is_windows_reserved_name(stem):
        stem = f"_{stem}"
    if len(stem) > 160:
        stem = stem[:160].rstrip(" ._-") or default_name
    if len(suffix) > 24:
        suffix = suffix[:24].rstrip(" .")
    return f"{stem}{suffix}"


def short_version_hash(checksum: str) -> str:
    """Shorten a 64-char SHA-256 hex digest to 16 chars for Windows path-length headroom."""
    return str(checksum or "").strip()[:16]


def resolve_version_file(folder: Path, page_id: str, checksum: str) -> Path:
    """Prefer new 16-char version filename, falling back to legacy 64-char file if present."""
    short_path = folder / f"versions/{page_id}/{short_version_hash(checksum)}.html"
    if short_path.is_file():
        return short_path
    legacy_path = folder / f"versions/{page_id}/{checksum}.html"
    if legacy_path.is_file():
        return legacy_path
    return short_path


def sqlite_readonly_uri(path: Path) -> str:
    """Build a cross-platform SQLite read-only file URI (works with Windows drive letters & spaces)."""
    return f"{path.resolve().as_uri()}?mode=ro"


def get_os_standard_data_dir(
    *,
    platform_name: str | None = None,
    home_dir: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    plat = platform_name or sys.platform
    home = home_dir or Path.home()
    env_map = env if env is not None else os.environ
    if plat == "darwin":
        return home / "Library" / "Application Support" / APP_BUNDLE_ID / "data"
    if plat == "win32" or plat == "nt":
        local_app = (env_map.get("LOCALAPPDATA") or "").strip()
        base = Path(local_app) if local_app else (home / "AppData" / "Local")
        return base / APP_DIR_NAME_WIN / "data"
    xdg_data = (env_map.get("XDG_DATA_HOME") or "").strip()
    base = Path(xdg_data) if xdg_data else (home / ".local" / "share")
    return base / APP_DIR_NAME_LINUX / "data"


def get_os_standard_config_dir(
    *,
    platform_name: str | None = None,
    home_dir: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    plat = platform_name or sys.platform
    home = home_dir or Path.home()
    env_map = env if env is not None else os.environ
    if plat == "darwin":
        return home / "Library" / "Application Support" / APP_BUNDLE_ID
    if plat == "win32" or plat == "nt":
        local_app = (env_map.get("LOCALAPPDATA") or "").strip()
        base = Path(local_app) if local_app else (home / "AppData" / "Local")
        return base / APP_DIR_NAME_WIN
    xdg_cfg = (env_map.get("XDG_CONFIG_HOME") or "").strip()
    base = Path(xdg_cfg) if xdg_cfg else (home / ".config")
    return base / APP_DIR_NAME_LINUX


def get_local_cache_dir(
    *,
    platform_name: str | None = None,
    home_dir: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> Path:
    env_map = env if env is not None else os.environ
    explicit = (env_map.get("LEARNING_CACHE_DIR") or "").strip()
    if explicit:
        return Path(explicit).expanduser()
    plat = platform_name or sys.platform
    home = home_dir or Path.home()
    if plat == "darwin":
        return home / "Library" / "Caches" / APP_BUNDLE_ID
    if plat == "win32" or plat == "nt":
        local_app = (env_map.get("LOCALAPPDATA") or "").strip()
        base = Path(local_app) if local_app else (home / "AppData" / "Local")
        return base / APP_DIR_NAME_WIN / "cache"
    xdg_cache = (env_map.get("XDG_CACHE_HOME") or "").strip()
    base = Path(xdg_cache) if xdg_cache else (home / ".cache")
    return base / APP_DIR_NAME_LINUX


def _detect_portable_base(executable_dir: Path | None, *, platform_name: str, home_dir: Path) -> Path | None:
    """Resolve the candidate directory next to the executable (or .app parent on macOS)."""
    if executable_dir is None:
        return None
    resolved = executable_dir.expanduser().resolve()
    if platform_name == "darwin":
        # If running inside Foo.app/Contents/..., look at the directory containing Foo.app.
        for candidate in (resolved, *resolved.parents):
            if candidate.suffix == ".app":
                parent = candidate.parent.resolve()
                # Never treat /Applications or ~/Applications as a portable folder.
                ignored = {Path("/Applications").resolve(), (home_dir / "Applications").resolve()}
                if parent in ignored:
                    return None
                return parent
        ignored = {Path("/Applications").resolve(), (home_dir / "Applications").resolve()}
        if resolved in ignored:
            return None
    return resolved


def _read_bootstrap_custom_dir(bootstrap_path: Path) -> Path | None:
    if not bootstrap_path.is_file():
        return None
    try:
        raw = json.loads(bootstrap_path.read_text(encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return None
    if not isinstance(raw, dict):
        return None
    custom = raw.get("customDataDir")
    if not isinstance(custom, str) or not custom.strip():
        return None
    return Path(custom.strip()).expanduser()


@dataclass(frozen=True)
class StorageLayout:
    mode: str          # "portable" | "standard" | "legacy_dev" | "explicit"
    source: str        # "arg" | "env_home" | "env_legacy" | "portable_dir" | "bootstrap" | "os_standard" | "legacy_dev"
    unified: bool      # True for single-root data/{db,content,dict,exports}; False for legacy split
    data_root: Path    # Unified data/ root (or legacy server/data)
    db_dir: Path       # data/db (or legacy server/data)
    db_path: Path      # tasks.sqlite path
    content_dir: Path  # data/content (or legacy public/content)
    dict_dir: Path     # data/dict (or legacy server/data)
    exports_dir: Path  # data/exports (default portable exports folder)
    cache_dir: Path    # OS local cache dir (non-portable machine-local state)

    @property
    def manifest_path(self) -> Path:
        return self.data_root / ".portable-manifest.json"

    @property
    def lock_path(self) -> Path:
        return self.data_root / ".lock"

    @property
    def browser_profiles_dir(self) -> Path:
        return self.cache_dir / "browser-profiles"

    @property
    def dict_audio_cache_dir(self) -> Path:
        return self.cache_dir / "dict-audio-cache"

    @property
    def uploads_dir(self) -> Path:
        return self.cache_dir / "uploads"

    @property
    def local_prefs_path(self) -> Path:
        return self.cache_dir / "local-prefs.json"

    @property
    def logs_dir(self) -> Path:
        return self.cache_dir / "logs"

    def ensure_dirs(self) -> None:
        self.data_root.mkdir(parents=True, exist_ok=True)
        self.db_dir.mkdir(parents=True, exist_ok=True)
        self.content_dir.mkdir(parents=True, exist_ok=True)
        if self.unified:
            self.dict_dir.mkdir(parents=True, exist_ok=True)
            self.exports_dir.mkdir(parents=True, exist_ok=True)


def _unified_layout(
    data_root: Path,
    *,
    mode: str,
    source: str,
    cache_dir: Path,
) -> StorageLayout:
    root = data_root.expanduser()
    return StorageLayout(
        mode=mode,
        source=source,
        unified=True,
        data_root=root,
        db_dir=root / "db",
        db_path=root / "db" / "tasks.sqlite",
        content_dir=root / "content",
        dict_dir=root / "dict",
        exports_dir=root / "exports",
        cache_dir=cache_dir,
    )


def resolve_storage_layout(
    *,
    cli_data_dir: str | Path | None = None,
    env: Mapping[str, str] | None = None,
    executable_dir: Path | None = None,
    project_root: Path | None = None,
    platform_name: str | None = None,
    home_dir: Path | None = None,
    bootstrap_path: Path | None = None,
    prefer_os_standard: bool | None = None,
) -> StorageLayout:
    """Resolve storage layout using the deterministic 5-level priority chain:

    1. Explicit CLI --data-dir or LEARNING_HOME (or legacy LEARNING_DATA_DIR / LEARNING_CONTENT_DIR).
    2. Adjacent portable `data/` folder or `portable.flag` (excluding macOS /Applications).
    3. OS config `bootstrap.json` (`customDataDir`).
    4. OS standard application data directory (always used when packaged or already initialized).
    5. Source checkout legacy dev fallback (`server/data` + `public/content`).
    """
    env_map = env if env is not None else os.environ
    plat = platform_name or sys.platform
    home = home_dir or Path.home()
    proj = project_root or Path(__file__).resolve().parents[1]
    cache_dir = get_local_cache_dir(platform_name=plat, home_dir=home, env=env_map)

    # Level 1a: Explicit CLI --data-dir
    if cli_data_dir is not None and str(cli_data_dir).strip():
        return _unified_layout(Path(str(cli_data_dir).strip()), mode="explicit", source="arg", cache_dir=cache_dir)

    # Level 1b: Explicit LEARNING_HOME (unified single-root)
    env_home = (env_map.get("LEARNING_HOME") or "").strip()
    if env_home:
        return _unified_layout(Path(env_home), mode="explicit", source="env_home", cache_dir=cache_dir)

    # Level 1c: Legacy explicit LEARNING_DATA_DIR / LEARNING_CONTENT_DIR (100% backward compatible)
    env_data = (env_map.get("LEARNING_DATA_DIR") or "").strip()
    env_content = (env_map.get("LEARNING_CONTENT_DIR") or "").strip()
    if env_data or env_content:
        data_dir = Path(env_data).expanduser() if env_data else (proj / "server" / "data")
        content_dir = Path(env_content).expanduser() if env_content else (proj / "public" / "content")
        return StorageLayout(
            mode="legacy_dev",
            source="env_legacy",
            unified=False,
            data_root=data_dir,
            db_dir=data_dir,
            db_path=data_dir / "tasks.sqlite",
            content_dir=content_dir,
            dict_dir=data_dir,
            exports_dir=data_dir / "exports",
            cache_dir=cache_dir,
        )

    # Level 2: Portable auto-detection next to executable / .app
    app_dir_env = (env_map.get("LEARNING_APP_DIR") or "").strip()
    cand_exec_dir = executable_dir
    if cand_exec_dir is None and app_dir_env:
        cand_exec_dir = Path(app_dir_env)
    elif cand_exec_dir is None and getattr(sys, "frozen", False):
        cand_exec_dir = Path(sys.executable).resolve().parent

    portable_base = _detect_portable_base(cand_exec_dir, platform_name=plat, home_dir=home)
    if portable_base is not None:
        if (portable_base / "data").is_dir() or (portable_base / "portable.flag").is_file():
            return _unified_layout(
                portable_base / "data",
                mode="portable",
                source="portable_dir",
                cache_dir=cache_dir,
            )

    # Level 3: bootstrap.json customDataDir
    cfg_bootstrap = bootstrap_path or (
        get_os_standard_config_dir(platform_name=plat, home_dir=home, env=env_map) / "bootstrap.json"
    )
    custom_dir = _read_bootstrap_custom_dir(cfg_bootstrap)
    if custom_dir is not None:
        is_portable = (
            (custom_dir / ".portable-manifest.json").is_file()
            or (custom_dir.parent / "portable.flag").is_file()
        )
        return _unified_layout(
            custom_dir,
            mode="portable" if is_portable else "standard",
            source="bootstrap",
            cache_dir=cache_dir,
        )

    # Level 4: OS standard application data directory
    os_std_data = get_os_standard_data_dir(platform_name=plat, home_dir=home, env=env_map)
    packaged = bool(
        prefer_os_standard
        if prefer_os_standard is not None
        else (
            getattr(sys, "frozen", False)
            or (env_map.get("LEARNING_PACKAGED") or "").strip().lower() in ("1", "true", "yes")
        )
    )
    os_std_initialized = (
        (os_std_data / "db" / "tasks.sqlite").is_file()
        or (os_std_data / ".portable-manifest.json").is_file()
    )
    legacy_dev_exists = (proj / "server" / "data").is_dir() or (proj / "public" / "content").is_dir()
    if packaged or os_std_initialized or not legacy_dev_exists:
        return _unified_layout(os_std_data, mode="standard", source="os_standard", cache_dir=cache_dir)

    # Level 5: Existing source-tree dev fallback (100% backward compatible for local dev)
    data_dir = proj / "server" / "data"
    content_dir = proj / "public" / "content"
    return StorageLayout(
        mode="legacy_dev",
        source="legacy_dev",
        unified=False,
        data_root=data_dir,
        db_dir=data_dir,
        db_path=data_dir / "tasks.sqlite",
        content_dir=content_dir,
        dict_dir=data_dir,
        exports_dir=data_dir / "exports",
        cache_dir=cache_dir,
    )


def ensure_portable_manifest(data_root: Path, library_id: str | None = None) -> dict[str, Any]:
    """Read or create `data/.portable-manifest.json`."""
    manifest_path = data_root / ".portable-manifest.json"
    existing: dict[str, Any] = {}
    if manifest_path.is_file():
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                existing = raw
        except (OSError, ValueError):
            existing = {}

    resolved_lib_id = str(library_id or existing.get("libraryId") or uuid.uuid4())
    payload = {
        "layoutVersion": int(existing.get("layoutVersion") or PORTABLE_LAYOUT_VERSION),
        "libraryId": resolved_lib_id,
        "minAppVersion": str(existing.get("minAppVersion") or PORTABLE_MIN_APP_VERSION),
    }
    if existing != payload or not manifest_path.is_file():
        data_root.mkdir(parents=True, exist_ok=True)
        _atomic_write_json(manifest_path, payload)
    return payload


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".ll-json-", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)


def read_local_prefs(prefs_path: Path | None = None) -> dict[str, Any]:
    path = prefs_path or (get_local_cache_dir() / "local-prefs.json")
    if not path.is_file():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        return raw if isinstance(raw, dict) else {}
    except (OSError, ValueError):
        return {}


def write_local_prefs(updates: dict[str, Any], prefs_path: Path | None = None) -> dict[str, Any]:
    path = prefs_path or (get_local_cache_dir() / "local-prefs.json")
    current = read_local_prefs(path)
    merged = {**current, **updates}
    _atomic_write_json(path, merged)
    return merged


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if os.name == "nt":
        try:
            import ctypes
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            handle = ctypes.windll.kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
            if not handle:
                return False
            ctypes.windll.kernel32.CloseHandle(handle)
            return True
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


class DataDirLockConflict(RuntimeError):
    """Raised when another active instance holds `data/.lock`."""

    def __init__(self, lock_info: dict[str, Any], message: str | None = None):
        self.lock_info = lock_info
        host = lock_info.get("host") or "未知主机"
        os_name = lock_info.get("os") or "未知系统"
        pid = lock_info.get("pid") or "?"
        super().__init__(
            message
            or f"资料目录正被另一个实例使用（主机：{host}，系统：{os_name}，PID：{pid}）。"
               "为防止数据库损坏，请先关闭另一台设备或实例后再打开。"
        )


class DataDirLock:
    """Cross-machine / multi-instance heartbeat lock stored at `data/.lock`."""

    def __init__(
        self,
        data_root: Path,
        *,
        stale_seconds: float = LOCK_STALE_SECONDS,
        heartbeat_seconds: float = LOCK_HEARTBEAT_SECONDS,
        hostname: str | None = None,
    ) -> None:
        self.data_root = Path(data_root)
        self.lock_path = self.data_root / ".lock"
        self.stale_seconds = float(stale_seconds)
        self.heartbeat_seconds = float(heartbeat_seconds)
        self.hostname = hostname or socket.gethostname()
        self.instance_id = uuid.uuid4().hex
        self._held = False
        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._guard = threading.Lock()

    def _build_payload(self, started_at: str | None = None) -> dict[str, Any]:
        now = _utc_now()
        return {
            "instanceId": self.instance_id,
            "host": self.hostname,
            "os": platform_mod.system(),
            "pid": os.getpid(),
            "startedAt": started_at or now,
            "heartbeatAt": now,
        }

    def read_existing(self) -> dict[str, Any] | None:
        if not self.lock_path.is_file():
            return None
        try:
            raw = json.loads(self.lock_path.read_text(encoding="utf-8"))
            return raw if isinstance(raw, dict) else None
        except (OSError, ValueError):
            return None

    def is_live_conflict(self, info: dict[str, Any] | None, *, now: datetime | None = None) -> bool:
        if not info:
            return False
        if info.get("instanceId") == self.instance_id:
            return False
        current = now or datetime.now(timezone.utc)
        hb = _parse_iso(info.get("heartbeatAt")) or _parse_iso(info.get("startedAt"))
        if hb is None:
            return False
        age = (current - hb).total_seconds()
        if age >= self.stale_seconds:
            return False
        # Same host: verify PID is actually alive.
        if info.get("host") == self.hostname:
            pid = info.get("pid")
            if isinstance(pid, int) and not _is_pid_alive(pid):
                return False
        return True

    def acquire(self, *, force: bool = False) -> dict[str, Any]:
        self.data_root.mkdir(parents=True, exist_ok=True)
        payload = self._build_payload()
        encoded = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")

        with self._guard:
            try:
                fd = os.open(str(self.lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(encoded)
                    handle.flush()
                    os.fsync(handle.fileno())
                self._held = True
                self._started_at = payload["startedAt"]
                return payload
            except FileExistsError:
                existing = self.read_existing()
                if not force and self.is_live_conflict(existing):
                    raise DataDirLockConflict(existing or {})
                _atomic_write_json(self.lock_path, payload)
                self._held = True
                self._started_at = payload["startedAt"]
                return payload

    def refresh_heartbeat(self) -> bool:
        with self._guard:
            if not self._held:
                return False
            existing = self.read_existing()
            if existing and existing.get("instanceId") != self.instance_id:
                self._held = False
                return False
            payload = self._build_payload(started_at=getattr(self, "_started_at", None))
            try:
                _atomic_write_json(self.lock_path, payload)
                return True
            except OSError:
                return False

    def start_heartbeat(self) -> None:
        with self._guard:
            if not self._held or (self._thread is not None and self._thread.is_alive()):
                return
            self._stop_event.clear()

            def _loop() -> None:
                while not self._stop_event.wait(self.heartbeat_seconds):
                    if not self.refresh_heartbeat():
                        break

            self._thread = threading.Thread(target=_loop, name="data-dir-lock-heartbeat", daemon=True)
            self._thread.start()

    def release(self) -> bool:
        self._stop_event.set()
        thread = self._thread
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2.0)
        with self._guard:
            if not self._held:
                return False
            self._held = False
            existing = self.read_existing()
            if existing is None or existing.get("instanceId") == self.instance_id:
                try:
                    self.lock_path.unlink(missing_ok=True)
                    return True
                except OSError:
                    return False
            return False

    def status(self) -> dict[str, Any]:
        return {
            "held": self._held,
            "lockPath": str(self.lock_path),
            "instanceId": self.instance_id,
            "exists": self.lock_path.is_file(),
        }


def detect_single_file_safe_mode(
    db_path: Path,
    *,
    mode: str = "",
    platform_name: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[bool, str]:
    """Detect whether SQLite should use single-file DELETE journal mode instead of WAL.

    Returns `(enabled, reason)` where reason is one of:
    - `"env_override"`
    - `"portable"`
    - `"cloud_sync"`
    - `"removable_media"`
    - `""` (standard WAL mode)
    """
    env_map = env if env is not None else os.environ
    override = (env_map.get("LEARNING_SQLITE_JOURNAL_MODE") or "").strip().upper()
    if override == "DELETE":
        return True, "env_override"
    if override == "WAL":
        return False, ""

    if mode == "portable":
        return True, "portable"

    resolved_str = str(db_path.expanduser().resolve()) if db_path.exists() else str(db_path)
    lower_parts = [p.lower() for p in Path(resolved_str).parts]

    for part in lower_parts:
        for marker in _CLOUD_SYNC_PATH_MARKERS:
            if marker in part:
                return True, "cloud_sync"

    plat = platform_name or sys.platform
    if plat == "darwin":
        if len(lower_parts) >= 2 and lower_parts[0] == "/" and lower_parts[1] == "volumes":
            return True, "removable_media"
    elif plat.startswith("linux"):
        if len(lower_parts) >= 2 and lower_parts[0] == "/" and lower_parts[1] in ("media", "mnt"):
            return True, "removable_media"
        if len(lower_parts) >= 3 and lower_parts[0] == "/" and lower_parts[1] == "run" and lower_parts[2] == "media":
            return True, "removable_media"
    elif plat in ("win32", "nt"):
        drive = os.path.splitdrive(resolved_str)[0]
        if drive and os.name == "nt":
            try:
                import ctypes
                drive_type = ctypes.windll.kernel32.GetDriveTypeW(f"{drive}\\")
                # 2 = DRIVE_REMOVABLE, 4 = DRIVE_REMOTE
                if drive_type in (2, 4):
                    return True, "removable_media"
            except Exception:
                pass

    return False, ""


def storage_mode_label(mode: str) -> str:
    return {
        "portable": "便携模式",
        "standard": "标准安装模式",
        "legacy_dev": "开发目录模式",
        "explicit": "自定义目录模式",
    }.get(mode, "标准模式")


def file_manager_label(platform_name: str | None = None) -> str:
    plat = platform_name or sys.platform
    if plat == "darwin":
        return "Finder"
    if plat in ("win32", "nt"):
        return "资源管理器"
    return "文件管理器"
