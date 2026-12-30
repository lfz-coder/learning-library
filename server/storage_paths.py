from __future__ import annotations

import base64
import errno
import os
import re
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable

from .portable import (
    PORTABLE_EXPORTS_TOKEN,
    StorageLayout,
    file_manager_label,
    get_os_standard_data_dir,
    read_local_prefs,
    sanitize_cross_platform_filename,
    storage_mode_label,
    write_local_prefs,
)
from .task_store import TaskStore

META_DEFAULT_EXPORT_DIR = "default_export_dir"
MAX_SAVE_EXPORT_BYTES = 20 * 1024 * 1024  # 20 MB for text/JSON/TSV/MD saves
_CHUNK_SIZE = 256 * 1024
_EXPORT_WRITE_LOCK = threading.Lock()

_HARDLINK_FALLBACK_ERRNOS = frozenset(
    code
    for name in ("ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV", "EINVAL", "ENOSYS", "EACCES")
    if (code := getattr(errno, name, None)) is not None
)
_WINDOWS_HARDLINK_FALLBACK_WINERRORS = frozenset({1, 5, 50})  # INVALID_FUNCTION, ACCESS_DENIED, NOT_SUPPORTED

# Top-level system paths that must never be used as export destinations (POSIX + Linux + macOS).
_BLOCKED_SYSTEM_PREFIXES = (
    "/System",
    "/usr",
    "/bin",
    "/sbin",
    "/etc",
    "/private/etc",
    "/dev",
    "/proc",
    "/sys",
    "/boot",
    "/root",
    "/lib",
    "/lib64",
    "/run",
    "/snap",
    "/Library",
    "/Applications",
)

# Windows top-level system directories (matched case-insensitively on any drive).
_BLOCKED_WINDOWS_ROOT_DIRS = frozenset({
    "windows",
    "program files",
    "program files (x86)",
    "programdata",
    "system volume information",
    "$recycle.bin",
    "recovery",
    "perflogs",
    "boot",
})

# /var and /private/var are blocked except for standard temp directories
# (/var/folders, /private/var/folders, /var/tmp, /private/var/tmp) so macOS
# tempfile.TemporaryDirectory() works cleanly in tests and scripts.
_ALLOWED_VAR_PREFIXES = (
    "/var/folders",
    "/private/var/folders",
    "/var/tmp",
    "/private/var/tmp",
)

# Sensitive user credential / system profile directories under $HOME.
_BLOCKED_HOME_RELATIVES = (
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    ".npm",
    ".pypirc",
    ".netrc",
    ".config/gcloud",
    ".config/gh",
    ".local/share/keyrings",
    "Library/Keychains",
    "Library/Cookies",
    "Library/Safari",
    "Library/Mail",
    "Library/Messages",
    "Library/Application Support",
    "AppData/Local/Microsoft",
    "AppData/Roaming/Microsoft",
    "AppData/Local/Google/Chrome",
    "AppData/Local/Microsoft/Edge",
)

_WIN_DRIVE_PATH_RE = re.compile(r"^([A-Za-z]):[\\/](.*)$")


def _is_under(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def is_blocked_windows_path(raw_path: str) -> str | None:
    """Check Windows-style paths (e.g. C:\\Windows) on any OS."""
    normalized = str(raw_path or "").strip()
    m = _WIN_DRIVE_PATH_RE.match(normalized)
    if not m:
        # Bare drive root like "C:" or "C:\"
        if re.match(r"^[A-Za-z]:[\\/]?$", normalized):
            return "不能将磁盘根目录设为默认导出路径"
        return None
    drive = m.group(1).upper()
    rest = m.group(2).replace("\\", "/").strip("/")
    if not rest:
        return f"不能将磁盘根目录（{drive}:\\）设为默认导出路径"
    parts = [p for p in rest.split("/") if p]
    first = parts[0].lower()
    if first in _BLOCKED_WINDOWS_ROOT_DIRS:
        return f"不允许将 Windows 系统受保护目录（{drive}:\\{parts[0]}）设为默认导出路径"
    lower_rest = "/".join(p.lower() for p in parts)
    for rel in _BLOCKED_HOME_RELATIVES:
        rel_l = rel.lower()
        if f"/{rel_l}" in f"/{lower_rest}" or lower_rest.startswith(rel_l):
            return f"不允许将凭据或敏感配置目录（{rel}）设为默认导出路径"
    return None


_CLOUD_PROVIDER_RULES: tuple[tuple[str, str, tuple[str, ...]], ...] = (
    ("icloud", "iCloud Drive", ("mobile documents", "icloud")),
    ("onedrive", "OneDrive", ("onedrive",)),
    ("nutstore", "坚果云", ("nutstore", "坚果云")),
    ("dropbox", "Dropbox", ("dropbox",)),
    ("gdrive", "Google Drive", ("google drive", "googledrive")),
    ("baidunetdisk", "百度网盘", ("baidunetdisk",)),
    ("syncthing", "Syncthing", ("syncthing",)),
    ("nextcloud", "Nextcloud", ("nextcloud", "owncloud")),
)


def detect_cloud_sync_provider(path: Path | str | None) -> dict[str, str] | None:
    """Identify whether a backup directory resides inside a known cloud sync folder or external volume."""
    if not path:
        return None
    raw_str = str(path)
    try:
        p = Path(raw_str).expanduser()
        resolved = p.resolve() if p.exists() else p
    except OSError:
        resolved = Path(raw_str)
    lower_parts = [part.lower() for part in resolved.parts]
    joined = "/".join(lower_parts)
    for provider_id, label, markers in _CLOUD_PROVIDER_RULES:
        for marker in markers:
            if marker in joined:
                return {"id": provider_id, "label": label}
    if sys.platform == "darwin" and len(lower_parts) >= 2 and lower_parts[0] == "/" and lower_parts[1] == "volumes":
        vol_name = resolved.parts[2] if len(resolved.parts) >= 3 else "外置磁盘"
        return {"id": "external", "label": f"外置存储 · {vol_name}"}
    if sys.platform.startswith("linux"):
        if len(lower_parts) >= 2 and lower_parts[0] == "/" and lower_parts[1] in ("media", "mnt"):
            return {"id": "external", "label": "外置/挂载存储"}
    return None


def _is_blocked_path(resolved: Path, *, allow_app_backup_root: Path | None = None) -> str | None:
    """Return a human-readable reason if `resolved` is a restricted system/credential path."""
    if allow_app_backup_root is not None:
        try:
            if _is_under(resolved, allow_app_backup_root.resolve()):
                return None
        except OSError:
            pass

    win_reason = is_blocked_windows_path(str(resolved))
    if win_reason:
        return win_reason

    if resolved == Path("/") or (resolved.parent == resolved and str(resolved).endswith((":\\", ":/", "/"))):
        return "不能将系统根目录设为默认导出路径"

    for prefix in _BLOCKED_SYSTEM_PREFIXES:
        root = Path(prefix)
        if _is_under(resolved, root):
            return f"不允许将系统受保护目录（{prefix}）设为默认导出路径"

    for var_root_str in ("/var", "/private/var"):
        var_root = Path(var_root_str)
        if _is_under(resolved, var_root):
            if not any(_is_under(resolved, Path(allowed)) for allowed in _ALLOWED_VAR_PREFIXES):
                return f"不允许将系统目录（{var_root_str}）设为默认导出路径"

    home = Path.home().resolve()
    for rel in _BLOCKED_HOME_RELATIVES:
        blocked = (home / rel).resolve()
        if _is_under(resolved, blocked):
            return f"不允许将凭据或敏感配置目录（~/{rel}）设为默认导出路径"

    return None


def validate_backup_directory(
    raw_path: str,
    layout: StorageLayout | None = None,
    *,
    data_dir: Path | None = None,
    db_dir: Path | None = None,
    content_dir: Path | None = None,
    create_if_missing: bool = False,
) -> Path:
    """Validate and optionally create a safe, writable auto-backup directory.

    Enforces:
    1. System/credential path blocklist (while permitting the app's own standard `backups/` folder).
    2. Anti-recursion / anti-containment against active `data_root`, `db_dir`, and `content_dir`
       (neither equal to, inside of, nor an ancestor of any active library directory).
    3. Writability probe.
    """
    expanded = _validate_raw_path_text(raw_path)
    if expanded.exists() and not expanded.is_dir():
        raise ValueError("目标路径已存在且不是文件夹")

    app_backup_root = (get_os_standard_data_dir().parent / "backups").resolve()
    ancestor = _nearest_existing_ancestor(expanded)
    if ancestor.exists() and not ancestor.is_dir():
        raise ValueError("目标路径的父级不是有效文件夹")

    ancestor_real = ancestor.resolve()
    try:
        rel_tail = expanded.relative_to(ancestor)
        projected_real = (ancestor_real / rel_tail).resolve()
    except ValueError:
        projected_real = expanded.resolve()

    projected_in_app_backup = False
    try:
        projected_in_app_backup = _is_under(projected_real, app_backup_root)
    except OSError:
        projected_in_app_backup = False

    candidates = [projected_real]
    if not expanded.exists() and not projected_in_app_backup:
        candidates.append(ancestor_real)
    for candidate in candidates:
        blocked_reason = _is_blocked_path(candidate, allow_app_backup_root=app_backup_root)
        if blocked_reason:
            raise ValueError(blocked_reason.replace("默认导出路径", "自动备份目录"))

    # Anti-recursion & anti-ancestor check BEFORE mkdir so we never create folders inside active data dirs
    forbidden_roots: list[tuple[str, Path]] = []
    if layout is not None:
        forbidden_roots.extend([
            ("活跃数据目录", layout.data_root),
            ("数据库目录", layout.db_dir),
            ("离线内容目录", layout.content_dir),
        ])
    if data_dir is not None:
        forbidden_roots.append(("活跃数据目录", data_dir))
    if db_dir is not None:
        forbidden_roots.append(("数据库目录", db_dir))
    if content_dir is not None:
        forbidden_roots.append(("离线内容目录", content_dir))

    def _check_containment(target_real: Path) -> None:
        for label, f_root in forbidden_roots:
            try:
                f_real = f_root.expanduser().resolve()
            except OSError:
                continue
            if target_real == f_real or _is_under(target_real, f_real):
                raise ValueError(f"不能将自动备份目录设在{label}内部或相同位置，请选择独立目录")
            if _is_under(f_real, target_real):
                raise ValueError(f"不能将资料库上级目录设为备份目录（包含{label}），请选择独立子目录")

    _check_containment(projected_real)

    if not expanded.exists():
        if not create_if_missing:
            raise ValueError("目标目录不存在，请先创建目录或允许自动创建")
        if not os.access(ancestor_real, os.W_OK | os.X_OK):
            raise ValueError("上级目录没有写入权限，无法自动创建目标目录")
        try:
            expanded.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ValueError(f"创建目标目录失败：{exc}") from exc

    real_target = expanded.resolve()
    if not real_target.is_dir():
        raise ValueError("目标路径不是有效文件夹")

    blocked_reason = _is_blocked_path(real_target, allow_app_backup_root=app_backup_root)
    if blocked_reason:
        raise ValueError(blocked_reason.replace("默认导出路径", "自动备份目录"))

    _check_containment(real_target)
    _probe_writable(real_target)
    return real_target


def compute_dir_size_bytes(directory: Path) -> int:
    """Safely compute total bytes of regular files inside `directory` without following symlinks."""
    if not directory.exists() or not directory.is_dir():
        return 0
    total = 0
    stack: list[Path] = [directory]
    while stack:
        current = stack.pop()
        try:
            with os.scandir(current) as entries:
                for entry in entries:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total += entry.stat(follow_symlinks=False).st_size
                    except OSError:
                        continue
        except OSError:
            continue
    return total


def _validate_raw_path_text(raw: str) -> Path:
    if "\x00" in raw or any(ord(ch) < 32 for ch in raw):
        raise ValueError("路径包含非法控制字符")
    trimmed = raw.strip()
    if not trimmed:
        raise ValueError("路径不能为空")
    raw_path = Path(trimmed)
    if ".." in raw_path.parts:
        raise ValueError("路径不允许包含相对上级跳转（..）")
    expanded = raw_path.expanduser()
    if not expanded.is_absolute():
        raise ValueError("请输入绝对路径，或以 ~ 开头的用户目录路径")
    return expanded


def _nearest_existing_ancestor(path: Path) -> Path:
    cur = path
    while not cur.exists():
        parent = cur.parent
        if parent == cur:
            break
        cur = parent
    return cur


def _probe_writable(directory: Path) -> None:
    if not os.access(directory, os.W_OK | os.X_OK):
        raise ValueError("目标目录没有写入权限，请检查系统权限设置")
    tmp_path: Path | None = None
    try:
        fd, name = tempfile.mkstemp(prefix=".ll-write-check-", suffix=".tmp", dir=str(directory))
        tmp_path = Path(name)
        os.close(fd)
    except OSError as exc:
        raise ValueError(f"目标目录无法写入：{exc}") from exc
    finally:
        if tmp_path is not None:
            tmp_path.unlink(missing_ok=True)


def validate_export_directory(raw_path: str, *, create_if_missing: bool = False) -> Path:
    """Validate and optionally create a safe, writable export directory."""
    expanded = _validate_raw_path_text(raw_path)

    if expanded.exists() and not expanded.is_dir():
        raise ValueError("目标路径已存在且不是文件夹")

    # Check both the lexical resolved path and the nearest existing ancestor's realpath
    # before creating anything so symlink escapes cannot bypass restrictions.
    ancestor = _nearest_existing_ancestor(expanded)
    if ancestor.exists() and not ancestor.is_dir():
        raise ValueError("目标路径的父级不是有效文件夹")

    ancestor_real = ancestor.resolve()
    try:
        rel_tail = expanded.relative_to(ancestor)
        projected_real = (ancestor_real / rel_tail).resolve()
    except ValueError:
        projected_real = expanded.resolve()

    for candidate in (projected_real, ancestor_real if not expanded.exists() else projected_real):
        blocked_reason = _is_blocked_path(candidate)
        if blocked_reason:
            raise ValueError(blocked_reason)

    if not expanded.exists():
        if not create_if_missing:
            raise ValueError("目标目录不存在，请先创建目录或允许自动创建")
        # Ensure ancestor is writable before attempting mkdir
        if not os.access(ancestor_real, os.W_OK | os.X_OK):
            raise ValueError("上级目录没有写入权限，无法自动创建目标目录")
        try:
            expanded.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise ValueError(f"创建目标目录失败：{exc}") from exc

    real_target = expanded.resolve()
    if not real_target.is_dir():
        raise ValueError("目标路径不是有效文件夹")

    blocked_reason = _is_blocked_path(real_target)
    if blocked_reason:
        raise ValueError(blocked_reason)

    _probe_writable(real_target)
    return real_target


def _resolve_portable_exports_dir(store: TaskStore, data_dir: Path | None = None) -> Path:
    base = data_dir or getattr(store, "data_root", None) or store.path.resolve().parent
    return (Path(base) / "exports").resolve()


def get_default_export_dir_raw(store: TaskStore) -> str:
    """Return raw configured export dir (may be `portable://exports` or a machine-local path)."""
    prefs_path = getattr(store, "local_prefs_path", None)
    if prefs_path is not None:
        prefs = read_local_prefs(prefs_path)
        local_val = str(prefs.get("defaultExportDir") or "").strip()
        if local_val:
            return local_val
    return (store.get_meta(META_DEFAULT_EXPORT_DIR) or "").strip()


def get_default_export_dir(store: TaskStore, *, data_dir: Path | None = None) -> str:
    raw = get_default_export_dir_raw(store)
    if raw == PORTABLE_EXPORTS_TOKEN:
        return str(_resolve_portable_exports_dir(store, data_dir=data_dir))
    return raw


def set_default_export_dir(
    store: TaskStore,
    raw_path: str | None,
    *,
    create_if_missing: bool = False,
    data_dir: Path | None = None,
) -> str:
    """Set or clear the persisted default export directory.

    - `portable://exports` is stored in shared `app_meta` so it moves with the portable `data/` folder.
    - Machine-local absolute paths are stored in `local-prefs.json` (when configured) so they never
      pollute the shared database across machines.
    """
    prefs_path = getattr(store, "local_prefs_path", None)
    if raw_path is None:
        if prefs_path is not None:
            write_local_prefs({"defaultExportDir": ""}, prefs_path)
        store.set_meta(META_DEFAULT_EXPORT_DIR, "")
        return ""
    if not isinstance(raw_path, str):
        raise ValueError("导出路径必须为字符串")
    trimmed = raw_path.strip()
    if not trimmed:
        if prefs_path is not None:
            write_local_prefs({"defaultExportDir": ""}, prefs_path)
        store.set_meta(META_DEFAULT_EXPORT_DIR, "")
        return ""
    if trimmed == PORTABLE_EXPORTS_TOKEN:
        target = _resolve_portable_exports_dir(store, data_dir=data_dir)
        validate_export_directory(str(target), create_if_missing=True)
        if prefs_path is not None:
            write_local_prefs({"defaultExportDir": ""}, prefs_path)
        store.set_meta(META_DEFAULT_EXPORT_DIR, PORTABLE_EXPORTS_TOKEN)
        return PORTABLE_EXPORTS_TOKEN

    win_blocked = is_blocked_windows_path(trimmed)
    if win_blocked:
        raise ValueError(win_blocked)

    validated = validate_export_directory(trimmed, create_if_missing=create_if_missing)
    resolved_str = str(validated)
    if prefs_path is not None:
        write_local_prefs({"defaultExportDir": resolved_str}, prefs_path)
        # Keep shared DB clean of machine-specific absolute paths.
        store.set_meta(META_DEFAULT_EXPORT_DIR, "")
    else:
        store.set_meta(META_DEFAULT_EXPORT_DIR, resolved_str)
    return resolved_str


def get_storage_paths_info(
    store: TaskStore,
    data_dir: Path,
    content_dir: Path,
    *,
    layout: StorageLayout | None = None,
) -> dict[str, Any]:
    """Return read-only data/content directory info and default export path config."""
    resolved_data = data_dir.resolve()
    resolved_content = content_dir.resolve()
    data_from_env = bool(
        os.environ.get("LEARNING_DATA_DIR", "").strip()
        or os.environ.get("LEARNING_HOME", "").strip()
    )
    content_from_env = bool(
        os.environ.get("LEARNING_CONTENT_DIR", "").strip()
        or os.environ.get("LEARNING_HOME", "").strip()
    )

    raw_export_dir = get_default_export_dir_raw(store)
    is_portable_export = raw_export_dir == PORTABLE_EXPORTS_TOKEN
    default_export_dir = get_default_export_dir(store, data_dir=resolved_data)
    export_valid = True
    export_error = ""
    if default_export_dir:
        try:
            target = Path(default_export_dir).expanduser().resolve()
            if is_portable_export and not target.exists():
                target.mkdir(parents=True, exist_ok=True)
            blocked = _is_blocked_path(target)
            if blocked:
                export_valid = False
                export_error = blocked
            elif not target.exists() or not target.is_dir():
                export_valid = False
                export_error = "当前配置的导出目录不存在"
            elif not os.access(target, os.W_OK | os.X_OK):
                export_valid = False
                export_error = "当前配置的导出目录不可写"
        except OSError as exc:
            export_valid = False
            export_error = str(exc)

    home = Path.home()
    suggested = [
        str(home / "Documents" / "learning-library-exports"),
        str(home / "Downloads" / "learning-library"),
    ]
    can_open = sys.platform == "darwin" or sys.platform == "win32" or sys.platform.startswith("linux")
    storage_mode = layout.mode if layout is not None else (getattr(store, "storage_mode", "") or "legacy_dev")
    portable_exports_dir = str((layout.exports_dir if layout is not None else (resolved_data / "exports")).resolve())
    uploads_dir = (layout.uploads_dir if layout is not None else (resolved_data / "uploads")).resolve()
    portable_exports_available = bool(
        layout.unified if layout is not None else storage_mode in ("portable", "standard", "explicit")
    )

    return {
        "dataDir": {
            "path": str(resolved_data),
            "source": "env" if data_from_env else "default",
            "envVar": "LEARNING_HOME" if os.environ.get("LEARNING_HOME", "").strip() else "LEARNING_DATA_DIR",
            "sizeBytes": compute_dir_size_bytes(resolved_data),
            "exists": resolved_data.exists(),
        },
        "contentDir": {
            "path": str(resolved_content),
            "source": "env" if content_from_env else "default",
            "envVar": "LEARNING_HOME" if os.environ.get("LEARNING_HOME", "").strip() else "LEARNING_CONTENT_DIR",
            "sizeBytes": compute_dir_size_bytes(resolved_content),
            "exists": resolved_content.exists(),
        },
        "uploadsDir": {
            "path": str(uploads_dir),
            "sizeBytes": compute_dir_size_bytes(uploads_dir),
            "exists": uploads_dir.exists(),
        },
        "defaultExportDir": default_export_dir,
        "defaultExportDirRaw": raw_export_dir,
        "defaultExportDirValid": export_valid,
        "defaultExportDirError": export_error,
        "exportMode": "directory" if default_export_dir else "browser",
        "platform": sys.platform,
        "canOpenInFinder": can_open,
        "canOpenInFileManager": can_open,
        "fileManagerLabel": file_manager_label(),
        "storageMode": storage_mode,
        "storageModeLabel": storage_mode_label(storage_mode),
        "singleFileSafeMode": bool(getattr(store, "single_file_safe_mode", False)),
        "singleFileSafeReason": str(getattr(store, "safe_mode_reason", "")),
        "journalMode": str(getattr(store, "journal_mode", "WAL")),
        "portableExportsAvailable": portable_exports_available,
        "portableExportsDir": portable_exports_dir,
        "suggestedExportDirs": suggested,
    }


def sanitize_export_filename(filename: str, default_name: str = "export") -> str:
    """Sanitize a filename by removing path separators, illegal chars, control chars, and Windows reserved names."""
    return sanitize_cross_platform_filename(filename, default_name=default_name)


def _split_name_and_ext(safe_filename: str) -> tuple[str, str]:
    p = Path(safe_filename)
    if p.suffix:
        return p.stem, p.suffix
    return safe_filename, ""


def allocate_unique_export_path(export_dir: Path, filename: str) -> Path:
    """Return a non-colliding file path inside `export_dir` (foo.md -> foo (1).md -> foo (2).md)."""
    safe_name = sanitize_export_filename(filename)
    stem, ext = _split_name_and_ext(safe_name)
    candidate = export_dir / f"{stem}{ext}"
    if not candidate.exists():
        return candidate
    for idx in range(1, 10000):
        candidate = export_dir / f"{stem} ({idx}){ext}"
        if not candidate.exists():
            return candidate
    raise RuntimeError("导出目录中同名文件过多，请先整理目录")


def save_to_default_export_dir(
    store: TaskStore,
    filename: str,
    *,
    data: bytes | None = None,
    src_path: Path | None = None,
) -> dict[str, Any]:
    """Safely save bytes or stream a source file into the configured default export directory."""
    if (data is None) == (src_path is None):
        raise ValueError("必须且只能提供 data 或 src_path 之一")

    raw_configured = get_default_export_dir_raw(store)
    configured = get_default_export_dir(store)
    if not configured:
        raise ValueError("尚未配置默认导出路径")

    export_dir = validate_export_directory(
        configured,
        create_if_missing=(raw_configured == PORTABLE_EXPORTS_TOKEN),
    )

    with _EXPORT_WRITE_LOCK:
        target = allocate_unique_export_path(export_dir, filename)
        tmp_path: Path | None = None
        try:
            fd, tmp_name = tempfile.mkstemp(prefix=".ll-export-", suffix=".tmp", dir=str(export_dir))
            tmp_path = Path(tmp_name)
            with os.fdopen(fd, "wb") as dst:
                if data is not None:
                    dst.write(data)
                else:
                    assert src_path is not None
                    with src_path.open("rb") as src:
                        while True:
                            chunk = src.read(_CHUNK_SIZE)
                            if not chunk:
                                break
                            dst.write(chunk)
                dst.flush()
                from .file_commit import flush, sync_dir
                flush(dst.fileno())
            expected = len(data) if data is not None else src_path.stat().st_size
            if tmp_path.stat().st_size != expected:
                raise IOError("导出文件不完整")
            # Atomic no-clobber publication via hard link; safely fall back to atomic replace
            # under _EXPORT_WRITE_LOCK on filesystems without hard-link support (exFAT/FAT32).
            try:
                os.link(tmp_path, target)
                tmp_path.unlink()
            except FileExistsError:
                target = allocate_unique_export_path(export_dir, filename)
                try:
                    os.link(tmp_path, target)
                    tmp_path.unlink()
                except OSError as retry_exc:
                    if (
                        retry_exc.errno in _HARDLINK_FALLBACK_ERRNOS
                        or getattr(retry_exc, "winerror", None) in _WINDOWS_HARDLINK_FALLBACK_WINERRORS
                    ):
                        if target.exists():
                            target = allocate_unique_export_path(export_dir, filename)
                        os.replace(tmp_path, target)
                    else:
                        raise
            except OSError as exc:
                if (
                    exc.errno in _HARDLINK_FALLBACK_ERRNOS
                    or getattr(exc, "winerror", None) in _WINDOWS_HARDLINK_FALLBACK_WINERRORS
                ):
                    if target.exists():
                        target = allocate_unique_export_path(export_dir, filename)
                    os.replace(tmp_path, target)
                else:
                    raise
            sync_dir(export_dir)
            tmp_path = None
        finally:
            if tmp_path is not None:
                tmp_path.unlink(missing_ok=True)

    return {
        "savedPath": str(target),
        "filename": target.name,
        "sizeBytes": target.stat().st_size,
        "exportDir": str(export_dir),
    }


def decode_save_export_payload(payload: dict[str, Any]) -> tuple[str, bytes]:
    """Parse and validate a POST /api/storage/save-export JSON payload."""
    filename = payload.get("filename")
    if not isinstance(filename, str) or not filename.strip():
        raise ValueError("请提供导出文件名")
    content = payload.get("content")
    if not isinstance(content, str):
        raise ValueError("请提供导出文件内容")
    encoding = str(payload.get("encoding") or "utf-8").strip().lower()
    if encoding == "base64":
        try:
            raw_bytes = base64.b64decode(content, validate=True)
        except Exception as exc:
            raise ValueError("base64 内容格式无效") from exc
    elif encoding in ("utf-8", "utf8", "text"):
        raw_bytes = content.encode("utf-8")
    else:
        raise ValueError(f"不支持的编码方式：{encoding}")
    if len(raw_bytes) > MAX_SAVE_EXPORT_BYTES:
        raise ValueError(f"导出内容超过 {MAX_SAVE_EXPORT_BYTES // (1024 * 1024)}MB 限制")
    return filename, raw_bytes


def _default_system_opener(path: Path, reveal: bool) -> None:
    if sys.platform == "darwin":
        cmd = ["open", "-R", str(path)] if reveal else ["open", str(path)]
    elif sys.platform.startswith("linux"):
        cmd = ["xdg-open", str(path.parent if reveal else path)]
    elif os.name == "nt":
        cmd = ["explorer", f"/select,{path}"] if reveal else ["explorer", str(path)]
    else:
        raise RuntimeError(f"当前系统（{sys.platform}）暂不支持打开本地文件夹")
    subprocess.Popen(
        cmd,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )


def open_allowed_path(
    store: TaskStore,
    data_dir: Path,
    content_dir: Path,
    target: str,
    file_path: str | None = None,
    *,
    backup_dir: Path | None = None,
    media_mirror_dir: Path | None = None,
    opener: Callable[[Path, bool], None] | None = None,
) -> dict[str, Any]:
    """Open or reveal a strictly whitelisted path in the system file manager (Finder on macOS)."""
    kind = str(target or "").strip()
    reveal = False

    if kind == "dataDir":
        resolved = data_dir.resolve()
        if not resolved.exists():
            raise FileNotFoundError("数据目录不存在")
    elif kind == "contentDir":
        resolved = content_dir.resolve()
        if not resolved.exists():
            raise FileNotFoundError("离线内容目录不存在")
    elif kind == "backupDir":
        if backup_dir is None:
            raise ValueError("尚未配置自动备份目录")
        resolved = backup_dir.expanduser().resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise FileNotFoundError("自动备份目录不存在")
    elif kind == "mediaMirrorDir":
        if media_mirror_dir is None:
            raise ValueError("尚未配置冷媒体镜像目录")
        resolved = media_mirror_dir.expanduser().resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise FileNotFoundError("冷媒体镜像目录不存在，请先执行一次同步")
    elif kind == "exportDir":
        configured = get_default_export_dir(store)
        if not configured:
            raise ValueError("尚未配置默认导出路径")
        resolved = Path(configured).expanduser().resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise FileNotFoundError("默认导出目录不存在")
    elif kind == "exportedFile":
        configured = get_default_export_dir(store)
        if not configured:
            raise ValueError("尚未配置默认导出路径")
        if not isinstance(file_path, str) or not file_path.strip():
            raise ValueError("请提供要定位的导出文件路径")
        expanded = _validate_raw_path_text(file_path)
        export_root = Path(configured).expanduser().resolve()
        resolved = expanded.resolve()
        if resolved == export_root or not _is_under(resolved, export_root):
            raise PermissionError("仅允许定位当前默认导出目录内的文件")
        if not resolved.exists():
            raise FileNotFoundError("目标导出文件不存在或已被移动")
        reveal = resolved.is_file()
    else:
        raise ValueError("不支持的打开目标")

    run_open = opener or _default_system_opener
    run_open(resolved, reveal)
    return {
        "opened": True,
        "path": str(resolved),
        "revealed": reveal,
    }
