from __future__ import annotations

import base64
import os
import re
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any, Callable

from .task_store import TaskStore

META_DEFAULT_EXPORT_DIR = "default_export_dir"
MAX_SAVE_EXPORT_BYTES = 20 * 1024 * 1024  # 20 MB for text/JSON/TSV/MD saves
_CHUNK_SIZE = 256 * 1024
_EXPORT_WRITE_LOCK = threading.Lock()

_ILLEGAL_FILENAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f]')
_WHITESPACE_RE = re.compile(r"\s+")

# Top-level system paths that must never be used as export destinations.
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
    "/Library",
    "/Applications",
)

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
    "Library/Keychains",
    "Library/Cookies",
    "Library/Safari",
    "Library/Mail",
    "Library/Messages",
    "Library/Application Support",
)


def _is_under(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _is_blocked_path(resolved: Path) -> str | None:
    """Return a human-readable reason if `resolved` is a restricted system/credential path."""
    if resolved == Path("/"):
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


def get_default_export_dir(store: TaskStore) -> str:
    return (store.get_meta(META_DEFAULT_EXPORT_DIR) or "").strip()


def set_default_export_dir(
    store: TaskStore,
    raw_path: str | None,
    *,
    create_if_missing: bool = False,
) -> str:
    """Set or clear the persisted default export directory."""
    if raw_path is None:
        store.set_meta(META_DEFAULT_EXPORT_DIR, "")
        return ""
    if not isinstance(raw_path, str):
        raise ValueError("导出路径必须为字符串")
    if not raw_path.strip():
        store.set_meta(META_DEFAULT_EXPORT_DIR, "")
        return ""
    validated = validate_export_directory(raw_path, create_if_missing=create_if_missing)
    resolved_str = str(validated)
    store.set_meta(META_DEFAULT_EXPORT_DIR, resolved_str)
    return resolved_str


def get_storage_paths_info(
    store: TaskStore,
    data_dir: Path,
    content_dir: Path,
) -> dict[str, Any]:
    """Return read-only data/content directory info and default export path config."""
    resolved_data = data_dir.resolve()
    resolved_content = content_dir.resolve()
    data_from_env = bool(os.environ.get("LEARNING_DATA_DIR", "").strip())
    content_from_env = bool(os.environ.get("LEARNING_CONTENT_DIR", "").strip())

    default_export_dir = get_default_export_dir(store)
    export_valid = True
    export_error = ""
    if default_export_dir:
        try:
            target = Path(default_export_dir).expanduser().resolve()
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

    return {
        "dataDir": {
            "path": str(resolved_data),
            "source": "env" if data_from_env else "default",
            "envVar": "LEARNING_DATA_DIR",
            "sizeBytes": compute_dir_size_bytes(resolved_data),
            "exists": resolved_data.exists(),
        },
        "contentDir": {
            "path": str(resolved_content),
            "source": "env" if content_from_env else "default",
            "envVar": "LEARNING_CONTENT_DIR",
            "sizeBytes": compute_dir_size_bytes(resolved_content),
            "exists": resolved_content.exists(),
        },
        "defaultExportDir": default_export_dir,
        "defaultExportDirValid": export_valid,
        "defaultExportDirError": export_error,
        "exportMode": "directory" if default_export_dir else "browser",
        "platform": sys.platform,
        "canOpenInFinder": sys.platform == "darwin",
        "suggestedExportDirs": suggested,
    }


def sanitize_export_filename(filename: str, default_name: str = "export") -> str:
    """Sanitize a filename by removing path separators, illegal chars, and control chars."""
    raw = str(filename or "").replace("\\", "/")
    base = raw.rsplit("/", 1)[-1]
    cleaned = _ILLEGAL_FILENAME_CHARS_RE.sub("_", base)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip().strip(".")
    if not cleaned:
        return default_name
    p = Path(cleaned)
    stem = p.stem.strip().strip(".")
    suffix = p.suffix
    if not stem:
        stem = default_name
    if len(stem) > 160:
        stem = stem[:160].rstrip(" ._-") or default_name
    if len(suffix) > 24:
        suffix = suffix[:24]
    return f"{stem}{suffix}"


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

    configured = get_default_export_dir(store)
    if not configured:
        raise ValueError("尚未配置默认导出路径")

    export_dir = validate_export_directory(configured, create_if_missing=False)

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
            # Atomic no-clobber publication even if another application won the name.
            os.link(tmp_path, target)
            tmp_path.unlink()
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
