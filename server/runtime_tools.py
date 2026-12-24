"""Cross-platform runtime binary & component resolution for Sidecar / portable deployments.

Resolution priority for bundled tools (ffmpeg, pandoc, yt-dlp, chromium):
1. Explicit environment variable override (e.g. LEARNING_FFMPEG_PATH, LEARNING_PANDOC_PATH,
   LEARNING_YT_DLP_PATH, LEARNING_CHROMIUM_PATH).
2. Local hot-update cache directory (for updatable components like yt-dlp or on-demand Chromium).
3. Bundled Sidecar ``runtime/bin/`` (or ``runtime/chromium/``) directory next to the app/executable.
4. System ``PATH`` (or installed Python module for yt-dlp).
"""
from __future__ import annotations

import importlib.util
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence

from .portable import get_local_cache_dir

PROJECT_ROOT = Path(__file__).resolve().parents[1]


def _is_executable_file(path: Path) -> bool:
    try:
        if not path.is_file():
            return False
        if os.name == "nt":
            return True
        return os.access(path, os.X_OK)
    except OSError:
        return False


def _candidate_names(name: str, *, platform_name: str | None = None) -> tuple[str, ...]:
    plat = platform_name or sys.platform
    if plat in ("win32", "nt"):
        if name.lower().endswith((".exe", ".bat", ".cmd", ".pyz")):
            return (name,)
        return (f"{name}.exe", f"{name}.cmd", f"{name}.bat", name)
    return (name,)


def runtime_root(
    *,
    env: Mapping[str, str] | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
) -> Path | None:
    """Locate the Sidecar ``runtime/`` directory if present."""
    env_map = env if env is not None else os.environ
    explicit = (env_map.get("LEARNING_RUNTIME_DIR") or "").strip()
    if explicit:
        p = Path(explicit).expanduser()
        if p.is_dir():
            return p.resolve()

    candidates: list[Path] = []
    app_dir = (env_map.get("LEARNING_APP_DIR") or "").strip()
    if app_dir:
        app_path = Path(app_dir).expanduser()
        candidates.extend([
            app_path / "runtime",
            app_path / "Contents" / "Resources" / "runtime",
        ])

    exe_path = Path(executable) if executable is not None else Path(sys.executable)
    try:
        exe_resolved = exe_path.resolve()
    except OSError:
        exe_resolved = exe_path
    for parent in (exe_resolved.parent, *exe_resolved.parents[:5]):
        if parent.name == "runtime":
            candidates.append(parent)
        candidates.append(parent / "runtime")
        if parent.suffix == ".app":
            candidates.append(parent / "Contents" / "Resources" / "runtime")

    proj = project_root or PROJECT_ROOT
    candidates.append(proj / "runtime")

    seen: set[Path] = set()
    for cand in candidates:
        try:
            resolved = cand.resolve()
        except OSError:
            continue
        if resolved in seen:
            continue
        seen.add(resolved)
        if resolved.is_dir() and (
            (resolved / "bin").is_dir()
            or (resolved / "python").is_dir()
            or (resolved / "sidecar-manifest.json").is_file()
        ):
            return resolved
    return None


def runtime_bin_dirs(
    *,
    env: Mapping[str, str] | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
) -> list[Path]:
    """Return existing binary directories inside the bundled Sidecar runtime."""
    root = runtime_root(env=env, executable=executable, project_root=project_root)
    if root is None:
        return []
    dirs: list[Path] = []
    for rel in ("bin", "python/bin", "python/Scripts", "venv/bin", "venv/Scripts"):
        cand = root / rel
        if cand.is_dir():
            dirs.append(cand)
    return dirs


def resolve_binary(
    name: str,
    *,
    env_var: str | None = None,
    extra_dirs: Sequence[Path] = (),
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
    allow_system_path: bool = True,
) -> Path | None:
    """Resolve an external binary via env override -> extra_dirs -> runtime/bin -> system PATH."""
    env_map = env if env is not None else os.environ
    plat = platform_name or sys.platform
    names = _candidate_names(name, platform_name=plat)

    if env_var:
        override = (env_map.get(env_var) or "").strip()
        if override:
            p = Path(override).expanduser()
            if _is_executable_file(p):
                return p.resolve()
            if p.is_dir():
                for cand_name in names:
                    cand = p / cand_name
                    if _is_executable_file(cand):
                        return cand.resolve()
            # Explicit override set to an invalid path: do not silently fall through
            # to a different binary if the caller explicitly configured this env var.
            return None

    search_dirs: list[Path] = []
    for d in extra_dirs:
        if d is not None:
            search_dirs.append(Path(d))
    search_dirs.extend(runtime_bin_dirs(env=env_map, executable=executable, project_root=project_root))

    for directory in search_dirs:
        if not directory.is_dir():
            continue
        for cand_name in names:
            cand = directory / cand_name
            if _is_executable_file(cand):
                return cand.resolve()

    if allow_system_path:
        path_val = env_map.get("PATH") if env is not None else None
        for cand_name in names:
            found = shutil.which(cand_name, path=path_val)
            if found:
                p = Path(found)
                if _is_executable_file(p):
                    return p
    return None


def resolve_ffmpeg(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
) -> Path | None:
    return resolve_binary(
        "ffmpeg",
        env_var="LEARNING_FFMPEG_PATH",
        env=env,
        platform_name=platform_name,
        executable=executable,
        project_root=project_root,
    )


def resolve_pandoc(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
) -> Path | None:
    return resolve_binary(
        "pandoc",
        env_var="LEARNING_PANDOC_PATH",
        env=env,
        platform_name=platform_name,
        executable=executable,
        project_root=project_root,
    )


def yt_dlp_hot_update_dir(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
) -> Path:
    cache_dir = get_local_cache_dir(platform_name=platform_name, env=env)
    return cache_dir / "runtime" / "yt-dlp"


def resolve_yt_dlp(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
    allow_python_module: bool = True,
) -> list[str] | None:
    """Resolve yt-dlp command with hot-update cache & in-process module precedence.

    Priority:
    1. ``LEARNING_YT_DLP_PATH`` env var (executable or ``.pyz``/zipapp).
    2. Local cache hot-update directory (``<cache>/runtime/yt-dlp/``): executable, ``yt-dlp.pyz``,
       or ``yt_dlp/`` package directory (run via ``python -m yt_dlp`` or direct path).
    3. Installed Python module ``yt_dlp`` via current interpreter (``[sys.executable, "-m", "yt_dlp"]``)
       — avoids hardcoded pip console-script shebangs across macOS/Windows/Linux.
    4. Bundled ``runtime/bin/yt-dlp[.exe]``.
    5. System ``PATH`` ``yt-dlp``.
    """
    env_map = env if env is not None else os.environ
    plat = platform_name or sys.platform
    py_exe = str(executable or sys.executable)

    override = (env_map.get("LEARNING_YT_DLP_PATH") or "").strip()
    if override:
        p = Path(override).expanduser()
        if p.is_file():
            if p.suffix.lower() in (".pyz", ".zip"):
                return [py_exe, str(p.resolve())]
            if _is_executable_file(p):
                return [str(p.resolve())]
        return None

    hot_dir = yt_dlp_hot_update_dir(env=env_map, platform_name=plat)
    if hot_dir.is_dir():
        for cand_name in _candidate_names("yt-dlp", platform_name=plat):
            cand = hot_dir / cand_name
            if _is_executable_file(cand):
                return [str(cand.resolve())]
        for zip_name in ("yt-dlp.pyz", "yt-dlp.zip"):
            cand = hot_dir / zip_name
            if cand.is_file():
                return [py_exe, str(cand.resolve())]
        pkg_main = hot_dir / "yt_dlp" / "__main__.py"
        if pkg_main.is_file():
            return [py_exe, str((hot_dir / "yt_dlp").resolve())]

    if allow_python_module and importlib.util.find_spec("yt_dlp") is not None:
        return [py_exe, "-m", "yt_dlp"]

    bundled = resolve_binary(
        "yt-dlp",
        extra_dirs=(),
        env=env_map,
        platform_name=plat,
        executable=executable,
        project_root=project_root,
        allow_system_path=False,
    )
    if bundled is not None:
        return [str(bundled)]

    sys_bin = resolve_binary(
        "yt-dlp",
        env=env_map,
        platform_name=plat,
        executable=executable,
        project_root=project_root,
        allow_system_path=True,
    )
    if sys_bin is not None:
        return [str(sys_bin)]

    return None


def _scan_chromium_dir(base: Path, *, platform_name: str) -> Path | None:
    if not base.is_dir():
        return None
    # Direct known relative paths inside Playwright browser bundles or custom dirs
    rel_candidates: list[str] = []
    if platform_name == "darwin":
        rel_candidates = [
            "Chromium.app/Contents/MacOS/Chromium",
            "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
            "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
            "chrome",
            "chromium",
        ]
    elif platform_name in ("win32", "nt"):
        rel_candidates = [
            "chrome-win/chrome.exe",
            "chrome-win64/chrome.exe",
            "chrome.exe",
            "chromium.exe",
        ]
    else:
        rel_candidates = [
            "chrome-linux/chrome",
            "chrome-linux64/chrome",
            "chrome",
            "chromium",
        ]

    for rel in rel_candidates:
        cand = base / rel
        if _is_executable_file(cand):
            return cand.resolve()

    # Scan Playwright versioned subdirectories like chromium-1148/...
    try:
        children = sorted(
            (p for p in base.iterdir() if p.is_dir() and p.name.startswith("chromium")),
            reverse=True,
        )
    except OSError:
        children = []
    for child in children:
        for rel in rel_candidates:
            cand = child / rel
            if _is_executable_file(cand):
                return cand.resolve()
    return None


def local_chromium_cache_dir(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
) -> Path:
    env_map = env if env is not None else os.environ
    pw_env = (env_map.get("PLAYWRIGHT_BROWSERS_PATH") or "").strip()
    if pw_env and pw_env != "0":
        return Path(pw_env).expanduser()
    return get_local_cache_dir(platform_name=platform_name, env=env_map) / "browsers"


def resolve_bundled_chromium(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
    executable: Path | None = None,
    project_root: Path | None = None,
) -> Path | None:
    """Resolve explicit LEARNING_CHROMIUM_PATH, Full-package bundled Chromium, or cached Chromium."""
    env_map = env if env is not None else os.environ
    plat = platform_name or sys.platform

    override = (env_map.get("LEARNING_CHROMIUM_PATH") or "").strip()
    if override:
        p = Path(override).expanduser()
        if _is_executable_file(p):
            return p.resolve()
        if p.is_dir():
            found = _scan_chromium_dir(p, platform_name=plat)
            if found is not None:
                return found
        return None

    rt = runtime_root(env=env_map, executable=executable, project_root=project_root)
    if rt is not None:
        for sub in ("chromium", "browsers"):
            found = _scan_chromium_dir(rt / sub, platform_name=plat)
            if found is not None:
                return found

    cache_browsers = local_chromium_cache_dir(env=env_map, platform_name=plat)
    if cache_browsers.is_dir():
        found = _scan_chromium_dir(cache_browsers, platform_name=plat)
        if found is not None:
            return found

    return None


def runtime_tools_summary(
    *,
    env: Mapping[str, str] | None = None,
    platform_name: str | None = None,
) -> dict[str, Any]:
    rt = runtime_root(env=env)
    ffmpeg = resolve_ffmpeg(env=env, platform_name=platform_name)
    pandoc = resolve_pandoc(env=env, platform_name=platform_name)
    yt_dlp = resolve_yt_dlp(env=env, platform_name=platform_name)
    chromium = resolve_bundled_chromium(env=env, platform_name=platform_name)
    return {
        "runtimeDir": str(rt) if rt else None,
        "ffmpeg": {"available": ffmpeg is not None, "path": str(ffmpeg) if ffmpeg else None},
        "pandoc": {"available": pandoc is not None, "path": str(pandoc) if pandoc else None},
        "ytDlp": {"available": yt_dlp is not None, "command": yt_dlp},
        "bundledChromium": {"available": chromium is not None, "path": str(chromium) if chromium else None},
    }
