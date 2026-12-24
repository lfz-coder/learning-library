#!/usr/bin/env python3
"""Cross-platform standalone Python Sidecar builder for learning-library.

Assembles a self-contained directory deployment (NO PyInstaller --onefile) using
Astral's ``python-build-standalone`` Python 3.12 runtime, locked Python dependencies,
static ``ffmpeg`` and ``pandoc`` binaries, backend ``server/`` sources, and launcher
entrypoints. Optionally bundles Playwright Chromium when ``--full`` is passed.

Usage examples:
  python3 scripts/build-sidecar.py
  python3 scripts/build-sidecar.py --full
  python3 scripts/build-sidecar.py --platform win-x64 --dry-run
  python3 scripts/build-sidecar.py --output dist-sidecar/runtime --skip-pandoc
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import os
import platform
import re
import shutil
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = PROJECT_ROOT / "dist-sidecar" / "runtime"
DEFAULT_CACHE_DIR = PROJECT_ROOT / "dist-sidecar" / ".cache"
DEFAULT_LOCKFILE = PROJECT_ROOT / "server" / "requirements.lock"
DEFAULT_REQUIREMENTS = PROJECT_ROOT / "server" / "requirements.txt"

PBS_RELEASE_TAG = "20261215"
PBS_PYTHON_VERSION = "3.12.16"
FFMPEG_STATIC_TAG = "b6.1.1"
PANDOC_VERSION = "3.15"

SUPPORTED_PLATFORMS = ("macos-arm64", "macos-x64", "win-x64", "linux-x64")


@dataclass(frozen=True)
class PlatformSpec:
    id: str
    is_windows: bool
    pbs_triple: str
    ffmpeg_asset: str
    pandoc_asset: str
    python_relpath: str
    pip_relpath: str

    @property
    def pbs_url(self) -> str:
        filename = f"cpython-{PBS_PYTHON_VERSION}+{PBS_RELEASE_TAG}-{self.pbs_triple}-install_only_stripped.tar.gz"
        return (
            f"https://github.com/astral-sh/python-build-standalone/releases/download/"
            f"{PBS_RELEASE_TAG}/{filename}"
        )

    @property
    def ffmpeg_url(self) -> str:
        return (
            f"https://github.com/eugeneware/ffmpeg-static/releases/download/"
            f"{FFMPEG_STATIC_TAG}/{self.ffmpeg_asset}"
        )

    @property
    def pandoc_url(self) -> str:
        return (
            f"https://github.com/jgm/pandoc/releases/download/"
            f"{PANDOC_VERSION}/{self.pandoc_asset}"
        )


PLATFORM_SPECS: dict[str, PlatformSpec] = {
    "macos-arm64": PlatformSpec(
        id="macos-arm64",
        is_windows=False,
        pbs_triple="aarch64-apple-darwin",
        ffmpeg_asset="ffmpeg-darwin-arm64.gz",
        pandoc_asset=f"pandoc-{PANDOC_VERSION}-arm64-macOS.zip",
        python_relpath="python/bin/python3",
        pip_relpath="python/bin/pip3",
    ),
    "macos-x64": PlatformSpec(
        id="macos-x64",
        is_windows=False,
        pbs_triple="x86_64-apple-darwin",
        ffmpeg_asset="ffmpeg-darwin-x64.gz",
        pandoc_asset=f"pandoc-{PANDOC_VERSION}-x86_64-macOS.zip",
        python_relpath="python/bin/python3",
        pip_relpath="python/bin/pip3",
    ),
    "win-x64": PlatformSpec(
        id="win-x64",
        is_windows=True,
        pbs_triple="x86_64-pc-windows-msvc",
        ffmpeg_asset="ffmpeg-win32-x64.gz",
        pandoc_asset=f"pandoc-{PANDOC_VERSION}-windows-x86_64.zip",
        python_relpath="python/python.exe",
        pip_relpath="python/Scripts/pip.exe",
    ),
    "linux-x64": PlatformSpec(
        id="linux-x64",
        is_windows=False,
        pbs_triple="x86_64-unknown-linux-gnu",
        ffmpeg_asset="ffmpeg-linux-x64.gz",
        pandoc_asset=f"pandoc-{PANDOC_VERSION}-linux-amd64.tar.gz",
        python_relpath="python/bin/python3",
        pip_relpath="python/bin/pip3",
    ),
}


def detect_host_platform() -> str:
    sys_name = sys.platform
    machine = platform.machine().lower()
    if sys_name == "darwin":
        return "macos-arm64" if machine in ("arm64", "aarch64") else "macos-x64"
    if sys_name in ("win32", "nt"):
        return "win-x64"
    return "linux-x64"


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        return ssl.create_default_context()


def _download_file(url: str, dest: Path, *, label: str) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_file() and dest.stat().st_size > 0:
        print(f"[cache] {label}: {dest.name} ({dest.stat().st_size / (1024 * 1024):.1f} MB)")
        return dest
    print(f"[download] {label}: {url}")
    req = urllib.request.Request(url, headers={"User-Agent": "learning-library-sidecar-builder/1.0"})
    tmp = dest.with_suffix(dest.suffix + ".part")
    try:
        with urllib.request.urlopen(req, timeout=180, context=_ssl_context()) as resp:
            with tmp.open("wb") as out:
                shutil.copyfileobj(resp, out, length=1024 * 256)
        tmp.replace(dest)
    finally:
        if tmp.exists():
            tmp.unlink(missing_ok=True)
    print(f"[downloaded] {label}: {dest.stat().st_size / (1024 * 1024):.1f} MB")
    return dest


def _chmod_exec(path: Path) -> None:
    if os.name != "nt" and path.is_file():
        mode = path.stat().st_mode
        path.chmod(mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 256), b""):
            h.update(chunk)
    return h.hexdigest()


def _dir_size_bytes(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    for p in path.rglob("*"):
        if p.is_file() and not p.is_symlink():
            try:
                total += p.stat().st_size
            except OSError:
                pass
    return total


def _extract_python_standalone(archive: Path, runtime_dir: Path) -> None:
    print(f"[extract] Python standalone -> {runtime_dir / 'python'}")
    with tarfile.open(archive, "r:gz") as tf:
        tf.extractall(path=runtime_dir, filter="data")
    if not (runtime_dir / "python").is_dir():
        raise RuntimeError(f"Expected 'python/' directory after extracting {archive}")


def _install_dependencies(
    python_exe: Path,
    requirements_path: Path,
    *,
    fallback_requirements: Path | None = None,
) -> None:
    env = {
        "PATH": os.environ.get("PATH", ""),
        "HOME": os.environ.get("HOME", ""),
        "TMPDIR": os.environ.get("TMPDIR", tempfile.gettempdir()),
        "PYTHONNOUSERSITE": "1",
        "PIP_DISABLE_PIP_VERSION_CHECK": "1",
    }
    if os.name == "nt":
        for k in ("SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA"):
            if k in os.environ:
                env[k] = os.environ[k]

    def _run_pip(req_file: Path) -> subprocess.CompletedProcess:
        cmd = [
            str(python_exe),
            "-I",
            "-m",
            "pip",
            "install",
            "--no-cache-dir",
            "--no-warn-script-location",
            "-r",
            str(req_file),
        ]
        print(f"[pip] Installing {req_file.name} into standalone Python...")
        return subprocess.run(cmd, env=env, check=False)

    proc = _run_pip(requirements_path)
    if proc.returncode != 0 and fallback_requirements and fallback_requirements != requirements_path:
        print(f"[pip] Lockfile install exited {proc.returncode}; retrying with {fallback_requirements.name}...")
        proc = _run_pip(fallback_requirements)
    if proc.returncode != 0:
        raise RuntimeError(f"pip install failed with exit code {proc.returncode}")


def _install_ffmpeg(spec: PlatformSpec, cache_dir: Path, bin_dir: Path, *, local_path: Path | None = None) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    target = bin_dir / ("ffmpeg.exe" if spec.is_windows else "ffmpeg")
    if local_path is not None:
        shutil.copy2(local_path, target)
        _chmod_exec(target)
        return target
    gz_path = _download_file(spec.ffmpeg_url, cache_dir / spec.ffmpeg_asset, label="ffmpeg-static")
    print(f"[extract] ffmpeg -> {target}")
    with gzip.open(gz_path, "rb") as src, target.open("wb") as dst:
        shutil.copyfileobj(src, dst, length=1024 * 256)
    _chmod_exec(target)
    return target


def _install_pandoc(spec: PlatformSpec, cache_dir: Path, bin_dir: Path, *, local_path: Path | None = None) -> Path:
    bin_dir.mkdir(parents=True, exist_ok=True)
    exe_name = "pandoc.exe" if spec.is_windows else "pandoc"
    target = bin_dir / exe_name
    if local_path is not None:
        shutil.copy2(local_path, target)
        _chmod_exec(target)
        return target
    archive = _download_file(spec.pandoc_url, cache_dir / spec.pandoc_asset, label="pandoc")
    print(f"[extract] pandoc -> {target}")
    with tempfile.TemporaryDirectory(prefix="ll-pandoc-") as tmp:
        tmp_dir = Path(tmp)
        if archive.name.endswith(".zip"):
            with zipfile.ZipFile(archive, "r") as zf:
                zf.extractall(tmp_dir)
        else:
            with tarfile.open(archive, "r:gz") as tf:
                tf.extractall(tmp_dir, filter="data")
        found = next((p for p in tmp_dir.rglob(exe_name) if p.is_file()), None)
        if found is None:
            raise RuntimeError(f"Could not find {exe_name} inside {archive.name}")
        shutil.copy2(found, target)
    _chmod_exec(target)
    return target


def _copy_server_sources(runtime_dir: Path) -> Path:
    app_server = runtime_dir / "app" / "server"
    if app_server.exists():
        shutil.rmtree(app_server)
    app_server.parent.mkdir(parents=True, exist_ok=True)

    def _ignore(_src: str, names: list[str]) -> set[str]:
        ignored = {"__pycache__", "data", "graphify-out", ".DS_Store", ".pytest_cache"}
        return {n for n in names if n in ignored or n.endswith((".pyc", ".pyo", ".sqlite", ".db"))}

    shutil.copytree(PROJECT_ROOT / "server", app_server, ignore=_ignore)
    return app_server


def _write_entrypoints(spec: PlatformSpec, runtime_dir: Path) -> dict[str, str]:
    start_py = runtime_dir / "start_server.py"
    start_py.write_text(
        '''#!/usr/bin/env python3
"""Isolated Sidecar launcher for learning-library backend."""
from __future__ import annotations

import os
import sys
from pathlib import Path
import runpy

RUNTIME_DIR = Path(__file__).resolve().parent
APP_DIR = RUNTIME_DIR / "app"
BIN_DIR = RUNTIME_DIR / "bin"

# Ensure complete isolation from host PYTHONPATH and prefer bundled server package.
sys.path[:] = [p for p in sys.path if p]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

os.environ.setdefault("LEARNING_RUNTIME_DIR", str(RUNTIME_DIR))
os.environ.setdefault("LEARNING_PACKAGED", "1")
os.environ.setdefault("PYTHONNOUSERSITE", "1")

if BIN_DIR.is_dir():
    current_path = os.environ.get("PATH", "")
    parts = current_path.split(os.pathsep) if current_path else []
    if str(BIN_DIR) not in parts:
        os.environ["PATH"] = str(BIN_DIR) + (os.pathsep + current_path if current_path else "")

if __name__ == "__main__":
    runpy.run_module("server.import_server", run_name="__main__")
''',
        encoding="utf-8",
    )
    _chmod_exec(start_py)

    bin_dir = runtime_dir / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)
    sh_launcher = bin_dir / "learning-library-server"
    sh_launcher.write_text(
        '#!/usr/bin/env sh\n'
        'set -eu\n'
        'SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\n'
        'RUNTIME_DIR="$(dirname -- "$SCRIPT_DIR")"\n'
        'unset PYTHONPATH PYTHONHOME\n'
        'export PYTHONNOUSERSITE=1\n'
        'export LEARNING_RUNTIME_DIR="$RUNTIME_DIR"\n'
        'export LEARNING_PACKAGED=1\n'
        'export PATH="$SCRIPT_DIR:${PATH:-}"\n'
        'exec "$RUNTIME_DIR/python/bin/python3" -I "$RUNTIME_DIR/start_server.py" "$@"\n',
        encoding="utf-8",
    )
    _chmod_exec(sh_launcher)

    cmd_launcher = bin_dir / "learning-library-server.cmd"
    cmd_launcher.write_text(
        "@echo off\r\n"
        "setlocal\r\n"
        "set SCRIPT_DIR=%~dp0\r\n"
        "for %%I in (\"%SCRIPT_DIR%..\") do set RUNTIME_DIR=%%~fI\r\n"
        "set PYTHONPATH=\r\n"
        "set PYTHONHOME=\r\n"
        "set PYTHONNOUSERSITE=1\r\n"
        "set LEARNING_RUNTIME_DIR=%RUNTIME_DIR%\r\n"
        "set LEARNING_PACKAGED=1\r\n"
        "set PATH=%SCRIPT_DIR%;%PATH%\r\n"
        "\"%RUNTIME_DIR%\\python\\python.exe\" -I \"%RUNTIME_DIR%\\start_server.py\" %*\r\n",
        encoding="utf-8",
    )

    return {
        "pythonEntrypoint": "start_server.py",
        "unixLauncher": "bin/learning-library-server",
        "windowsLauncher": "bin/learning-library-server.cmd",
        "primaryLauncher": "bin/learning-library-server.cmd" if spec.is_windows else "bin/learning-library-server",
    }


def _bundle_chromium(python_exe: Path, runtime_dir: Path) -> Path:
    chromium_dir = runtime_dir / "chromium"
    chromium_dir.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONHOME", None)
    env["PYTHONNOUSERSITE"] = "1"
    env["PLAYWRIGHT_BROWSERS_PATH"] = str(chromium_dir)
    print(f"[playwright] Installing Chromium into {chromium_dir}...")
    proc = subprocess.run(
        [str(python_exe), "-I", "-m", "playwright", "install", "chromium"],
        env=env,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"playwright install chromium failed with exit code {proc.returncode}")
    return chromium_dir


PORTABLE_PYTHON_SHEBANG = (
    b"#!/bin/sh\n"
    b"'''exec' \"$(CDPATH= cd -- \"$(dirname -- \"$0\")\" && pwd)/python3\" \"$0\" \"$@\"\n"
    b"' '''\n"
)

_ABS_PYTHON_SHEBANG_RE = re.compile(r"^#!\s*(?!/usr/bin/env\b)/[^\r\n]*python", re.IGNORECASE)


def rewrite_portable_shebangs(runtime_dir: Path) -> list[str]:
    """Rewrite pip-generated absolute-path Python shebangs in ``runtime/python/bin`` to portable sh polyglots."""
    py_bin = runtime_dir / "python" / "bin"
    if not py_bin.is_dir():
        return []
    rewritten: list[str] = []
    for entry in sorted(py_bin.iterdir()):
        if entry.is_symlink() or not entry.is_file():
            continue
        try:
            raw = entry.read_bytes()
        except OSError:
            continue
        if not raw.startswith(b"#!"):
            continue
        first_line, sep, rest = raw.partition(b"\n")
        if not sep:
            continue
        first_text = first_line.decode("utf-8", errors="ignore").rstrip("\r")
        if _ABS_PYTHON_SHEBANG_RE.match(first_text):
            entry.write_bytes(PORTABLE_PYTHON_SHEBANG + rest)
            _chmod_exec(entry)
            rewritten.append(entry.relative_to(runtime_dir).as_posix())
    if rewritten:
        print(f"[shebang] Rewrote {len(rewritten)} script(s) to portable shebang: {', '.join(rewritten)}")
    return rewritten


def find_hardcoded_shebangs(
    runtime_dir: Path,
    *,
    forbidden_prefixes: Sequence[str] = (),
) -> list[tuple[str, str]]:
    """Scan ``runtime/python/bin`` and ``runtime/bin`` for any hardcoded build-host absolute shebangs."""
    resolved_rt = str(runtime_dir.resolve())
    resolved_proj = str(PROJECT_ROOT.resolve())
    prefixes = [
        p for p in (str(runtime_dir), resolved_rt, str(PROJECT_ROOT), resolved_proj, *forbidden_prefixes)
        if p
    ]
    offenders: list[tuple[str, str]] = []
    for rel_dir in ("python/bin", "bin"):
        target_dir = runtime_dir / rel_dir
        if not target_dir.is_dir():
            continue
        for entry in sorted(target_dir.iterdir()):
            if entry.is_symlink() or not entry.is_file():
                continue
            try:
                with entry.open("rb") as fh:
                    first_line = fh.readline(512)
            except OSError:
                continue
            if not first_line.startswith(b"#!"):
                continue
            line_text = first_line.decode("utf-8", errors="ignore").strip()
            has_prefix = any(prefix in line_text for prefix in prefixes)
            if has_prefix or _ABS_PYTHON_SHEBANG_RE.match(line_text):
                offenders.append((entry.relative_to(runtime_dir).as_posix(), line_text))
    return offenders


def assert_no_hardcoded_shebangs(
    runtime_dir: Path,
    *,
    forbidden_prefixes: Sequence[str] = (),
) -> None:
    """Fail the build if any script in the Sidecar runtime still contains a build-machine shebang."""
    offenders = find_hardcoded_shebangs(runtime_dir, forbidden_prefixes=forbidden_prefixes)
    if offenders:
        details = "; ".join(f"{path} -> {shebang}" for path, shebang in offenders)
        raise RuntimeError(f"Found hardcoded absolute shebang(s) in Sidecar runtime: {details}")


def _prune_runtime_bloat(runtime_dir: Path) -> None:
    """Trim __pycache__ and test suites from standalone site-packages to reduce Sidecar size."""
    py_dir = runtime_dir / "python"
    if not py_dir.is_dir():
        return
    for cache_dir in list(py_dir.rglob("__pycache__")):
        if cache_dir.is_dir():
            shutil.rmtree(cache_dir, ignore_errors=True)
    for test_dir in list(py_dir.glob("lib/python3.12/test")):
        if test_dir.is_dir():
            shutil.rmtree(test_dir, ignore_errors=True)


def build_sidecar(
    *,
    target_platform: str,
    output_dir: Path,
    cache_dir: Path,
    requirements_file: Path,
    full: bool = False,
    skip_ffmpeg: bool = False,
    skip_pandoc: bool = False,
    python_archive: Path | None = None,
    ffmpeg_path: Path | None = None,
    pandoc_path: Path | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    if target_platform not in PLATFORM_SPECS:
        raise ValueError(f"Unsupported platform '{target_platform}'. Choose from: {', '.join(SUPPORTED_PLATFORMS)}")
    spec = PLATFORM_SPECS[target_platform]
    host_platform = detect_host_platform()

    plan: dict[str, Any] = {
        "platform": spec.id,
        "hostPlatform": host_platform,
        "pythonVersion": PBS_PYTHON_VERSION,
        "pbsRelease": PBS_RELEASE_TAG,
        "outputDir": str(output_dir),
        "full": full,
        "urls": {
            "python": str(python_archive) if python_archive else spec.pbs_url,
            "ffmpeg": None if skip_ffmpeg else (str(ffmpeg_path) if ffmpeg_path else spec.ffmpeg_url),
            "pandoc": None if skip_pandoc else (str(pandoc_path) if pandoc_path else spec.pandoc_url),
        },
        "requirements": str(requirements_file),
    }
    if dry_run:
        print(json.dumps(plan, ensure_ascii=False, indent=2))
        return plan

    if target_platform != host_platform:
        raise RuntimeError(
            f"Cannot execute pip install for '{target_platform}' on host '{host_platform}'. "
            "Run build-sidecar.py on a native runner for that platform (or use --dry-run to inspect the build plan)."
        )

    started = time.monotonic()
    if output_dir.exists():
        shutil.rmtree(output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)
    bin_dir = output_dir / "bin"
    bin_dir.mkdir(parents=True, exist_ok=True)

    # 1. Standalone Python 3.12
    py_tar = python_archive or _download_file(
        spec.pbs_url,
        cache_dir / Path(spec.pbs_url).name,
        label=f"python-build-standalone ({spec.id})",
    )
    _extract_python_standalone(py_tar, output_dir)
    python_exe = output_dir / spec.python_relpath
    if not python_exe.is_file():
        raise RuntimeError(f"Standalone Python executable not found at {python_exe}")

    # 2. Locked Python dependencies
    _install_dependencies(
        python_exe,
        requirements_file,
        fallback_requirements=DEFAULT_REQUIREMENTS if requirements_file == DEFAULT_LOCKFILE else None,
    )
    rewrite_portable_shebangs(output_dir)

    # 3. Static ffmpeg & pandoc
    bundled_tools: dict[str, Any] = {}
    if not skip_ffmpeg:
        ff = _install_ffmpeg(spec, cache_dir, bin_dir, local_path=ffmpeg_path)
        bundled_tools["ffmpeg"] = {
            "path": ff.relative_to(output_dir).as_posix(),
            "sizeBytes": ff.stat().st_size,
            "sha256": _sha256_file(ff),
        }
    if not skip_pandoc:
        pd = _install_pandoc(spec, cache_dir, bin_dir, local_path=pandoc_path)
        bundled_tools["pandoc"] = {
            "path": pd.relative_to(output_dir).as_posix(),
            "sizeBytes": pd.stat().st_size,
            "sha256": _sha256_file(pd),
        }

    # 4. Copy backend sources & write isolated launchers
    _copy_server_sources(output_dir)
    entrypoints = _write_entrypoints(spec, output_dir)

    # 5. Optional --full Chromium bundle
    if full:
        chromium_dir = _bundle_chromium(python_exe, output_dir)
        bundled_tools["chromium"] = {
            "path": chromium_dir.relative_to(output_dir).as_posix(),
            "sizeBytes": _dir_size_bytes(chromium_dir),
        }

    # 6. Trim bytecode caches & verify zero hardcoded build-host shebangs
    _prune_runtime_bloat(output_dir)
    assert_no_hardcoded_shebangs(output_dir)

    total_bytes = _dir_size_bytes(output_dir)
    python_bytes = _dir_size_bytes(output_dir / "python")
    bin_bytes = _dir_size_bytes(output_dir / "bin")
    app_bytes = _dir_size_bytes(output_dir / "app")

    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "platform": spec.id,
        "pythonVersion": PBS_PYTHON_VERSION,
        "pbsRelease": PBS_RELEASE_TAG,
        "full": full,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "buildDurationSeconds": round(time.monotonic() - started, 2),
        "entrypoints": entrypoints,
        "tools": bundled_tools,
        "sizes": {
            "totalBytes": total_bytes,
            "totalMB": round(total_bytes / (1024 * 1024), 2),
            "pythonMB": round(python_bytes / (1024 * 1024), 2),
            "binMB": round(bin_bytes / (1024 * 1024), 2),
            "appMB": round(app_bytes / (1024 * 1024), 2),
        },
    }
    (output_dir / "sidecar-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(
        f"[done] Sidecar ready at {output_dir} "
        f"(total={manifest['sizes']['totalMB']} MB, python={manifest['sizes']['pythonMB']} MB, "
        f"bin={manifest['sizes']['binMB']} MB, app={manifest['sizes']['appMB']} MB)"
    )
    return manifest


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build standalone Python Sidecar runtime for learning-library.")
    parser.add_argument(
        "--platform",
        default=detect_host_platform(),
        choices=SUPPORTED_PLATFORMS,
        help="Target platform (default: auto-detected host platform).",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=DEFAULT_OUTPUT,
        help=f"Output runtime directory (default: {DEFAULT_OUTPUT}).",
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=DEFAULT_CACHE_DIR,
        help=f"Download cache directory (default: {DEFAULT_CACHE_DIR}).",
    )
    parser.add_argument(
        "--requirements",
        type=Path,
        default=DEFAULT_LOCKFILE if DEFAULT_LOCKFILE.is_file() else DEFAULT_REQUIREMENTS,
        help="Requirements / lock file to install into standalone Python.",
    )
    parser.add_argument("--full", action="store_true", help="Bundle Playwright Chromium into runtime/chromium/.")
    parser.add_argument("--skip-ffmpeg", action="store_true", help="Skip downloading/bundling static ffmpeg.")
    parser.add_argument("--skip-pandoc", action="store_true", help="Skip downloading/bundling static pandoc.")
    parser.add_argument("--python-archive", type=Path, default=None, help="Use a pre-downloaded python-build-standalone tar.gz.")
    parser.add_argument("--ffmpeg-path", type=Path, default=None, help="Copy local ffmpeg binary instead of downloading.")
    parser.add_argument("--pandoc-path", type=Path, default=None, help="Copy local pandoc binary instead of downloading.")
    parser.add_argument("--dry-run", action="store_true", help="Print resolved build plan JSON without downloading or building.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    build_sidecar(
        target_platform=args.platform,
        output_dir=args.output.resolve(),
        cache_dir=args.cache_dir.resolve(),
        requirements_file=args.requirements.resolve(),
        full=args.full,
        skip_ffmpeg=args.skip_ffmpeg,
        skip_pandoc=args.skip_pandoc,
        python_archive=args.python_archive.resolve() if args.python_archive else None,
        ffmpeg_path=args.ffmpeg_path.resolve() if args.ffmpeg_path else None,
        pandoc_path=args.pandoc_path.resolve() if args.pandoc_path else None,
        dry_run=args.dry_run,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
