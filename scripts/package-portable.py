#!/usr/bin/env python3
"""Cross-platform portable desktop archive packager for learning-library.

Assembles a ready-to-run portable folder and compresses it into a platform archive:
  - Windows (win-x64):      learning-library-v<ver>-win-x64-portable[-full].zip
  - macOS   (macos-arm64):  learning-library-v<ver>-macos-arm64-portable[-full].zip
  - macOS   (macos-x64):    learning-library-v<ver>-macos-x64-portable[-full].zip
  - Linux   (linux-x64):    learning-library-v<ver>-linux-x64-portable[-full].tar.gz

Archive layout:
  <bundle-root>/
    <Desktop App>          (.exe / .app / .AppImage)
    runtime/               (Python Sidecar + ffmpeg + pandoc [+ Chromium when --full])
    portable.flag          (enables portable mode next to executable / .app)
    data/
      .portable-manifest.json
      db/
      content/
        _media/
      dict/
      exports/
    README-PORTABLE.txt

Usage:
  python3 scripts/package-portable.py
  python3 scripts/package-portable.py --platform macos-arm64 --app "src-tauri/target/release/bundle/macos/阅格 Koma.app" --runtime dist-sidecar/runtime
  python3 scripts/package-portable.py --platform win-x64 --app path/to/app.exe --runtime dist-sidecar/runtime --full
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import stat
import sys
import tarfile
import tempfile
import uuid
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

PROJECT_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_RUNTIME_DIR = PROJECT_ROOT / "dist-sidecar" / "runtime"
DEFAULT_OUTPUT_DIR = PROJECT_ROOT / "dist-portable"
SUPPORTED_PLATFORMS = ("win-x64", "macos-arm64", "macos-x64", "linux-x64")

REQUIRED_DATA_SUBDIRS = (
    "db",
    "content",
    "content/_media",
    "dict",
    "exports",
)


@dataclass(frozen=True)
class PackageResult:
    platform: str
    version: str
    full: bool
    bundle_name: str
    archive_path: Path
    archive_format: str
    size_bytes: int
    sha256: str
    entry_count: int


def detect_host_platform() -> str:
    sys_name = platform.system().lower()
    machine = platform.machine().lower()
    if sys_name == "darwin":
        return "macos-arm64" if machine in ("arm64", "aarch64") else "macos-x64"
    if sys_name == "windows":
        return "win-x64"
    return "linux-x64"


def read_package_version(project_root: Path = PROJECT_ROOT) -> str:
    pkg_path = project_root / "package.json"
    data = json.loads(pkg_path.read_text(encoding="utf-8"))
    version = str(data.get("version") or "").strip().lstrip("vV")
    if not version:
        raise ValueError(f"Missing version in {pkg_path}")
    return version


def archive_format_for_platform(target_platform: str) -> str:
    if target_platform == "linux-x64":
        return "tar.gz"
    return "zip"


def build_bundle_name(version: str, target_platform: str, full: bool = False) -> str:
    clean_ver = version.strip().lstrip("vV")
    suffix = "portable-full" if full else "portable"
    return f"learning-library-v{clean_ver}-{target_platform}-{suffix}"


def auto_discover_app_artifact(
    target_platform: str,
    project_root: Path = PROJECT_ROOT,
) -> Path | None:
    release_dir = project_root / "src-tauri" / "target" / "release"
    bundle_dir = release_dir / "bundle"
    if target_platform.startswith("macos-"):
        macos_dir = bundle_dir / "macos"
        if macos_dir.is_dir():
            apps = sorted(macos_dir.glob("*.app"))
            if apps:
                return apps[0]
    elif target_platform == "win-x64":
        for pattern in ("*.exe",):
            exes = [
                p for p in sorted(release_dir.glob(pattern))
                if p.is_file() and not p.name.endswith("-setup.exe")
            ]
            if exes:
                return exes[0]
    elif target_platform == "linux-x64":
        appimage_dir = bundle_dir / "appimage"
        if appimage_dir.is_dir():
            imgs = sorted(appimage_dir.glob("*.AppImage"))
            if imgs:
                return imgs[0]
        bin_path = release_dir / "learning-library-desktop"
        if bin_path.is_file():
            return bin_path
    return None


def validate_runtime_dir(runtime_dir: Path, full: bool = False) -> None:
    if not runtime_dir.is_dir():
        raise FileNotFoundError(f"Sidecar runtime directory not found: {runtime_dir}")
    entrypoint = runtime_dir / "start_server.py"
    if not entrypoint.is_file():
        raise ValueError(f"Sidecar runtime missing start_server.py: {entrypoint}")
    python_candidates = (
        runtime_dir / "python" / "bin" / "python3",
        runtime_dir / "python" / "bin" / "python",
        runtime_dir / "python" / "python.exe",
    )
    if not any(p.is_file() or p.is_symlink() for p in python_candidates):
        raise ValueError(f"Sidecar runtime missing Python executable under {runtime_dir / 'python'}")
    if full:
        browsers_dir = runtime_dir / "playwright-browsers"
        if not browsers_dir.is_dir() or not any(browsers_dir.iterdir()):
            raise ValueError(
                f"--full requires bundled Playwright Chromium under {browsers_dir}. "
                "Build sidecar with `python3 scripts/build-sidecar.py --full` first."
            )


def create_empty_data_structure(data_dir: Path, version: str) -> None:
    data_dir.mkdir(parents=True, exist_ok=True)
    for rel in REQUIRED_DATA_SUBDIRS:
        (data_dir / rel).mkdir(parents=True, exist_ok=True)
    manifest = {
        "layoutVersion": 1,
        "libraryId": str(uuid.uuid4()),
        "minAppVersion": version,
        "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
    }
    (data_dir / ".portable-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def write_portable_readme(target_dir: Path, version: str, target_platform: str, full: bool) -> None:
    flavor = "Full 离线便携版（内置 Chromium）" if full else "标准便携版"
    text = f"""阅格 Koma v{version} — {flavor} ({target_platform})
============================================================

1. 便携运行
   - 本目录包含 portable.flag，启动后会自动使用同级 data/ 目录保存全部资料、
     数据库（data/db/tasks.sqlite）、离线快照与媒体（data/content/）及词典（data/dict/）。
   - 可直接将整个文件夹（或仅 data/ 目录）拷贝到 U 盘、移动硬盘或另一台电脑继续使用。

2. 无损覆盖升级
   - 下载新版便携包后，请先在应用内点击「安全准备迁移」并完全退出旧版。
   - 保留你原有的 data/ 目录，用新版程序文件、runtime/ 与 portable.flag 覆盖旧版即可；
     切勿删除或覆盖你已有的 data/ 目录！

3. macOS 首次打开提示（未签名构建）
   - 若系统提示「无法验证开发者」，请右键点击「阅格 Koma.app」选择「打开」，
     或在终端运行：xattr -cr "阅格 Koma.app"
"""
    (target_dir / "README-PORTABLE.txt").write_text(text, encoding="utf-8")


def _copy_tree_preserve_symlinks(src: Path, dst: Path) -> None:
    if src.is_symlink():
        os.symlink(os.readlink(src), dst)
        return
    if src.is_dir():
        shutil.copytree(src, dst, symlinks=True, ignore_dangling_symlinks=True)
    else:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def _write_zip_preserving_symlinks(staging_parent: Path, bundle_dir: Path, archive_path: Path) -> int:
    count = 0
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for root, dirs, files in os.walk(bundle_dir, topdown=True, followlinks=False):
            root_path = Path(root)
            rel_root = root_path.relative_to(staging_parent).as_posix()

            # Preserve empty directories and directory symlinks
            if not dirs and not files:
                zinfo = zipfile.ZipInfo(rel_root + "/")
                zinfo.external_attr = (stat.S_IFDIR | 0o755) << 16
                zf.writestr(zinfo, b"")
                count += 1

            # Handle symlinked subdirectories without descending into them
            real_dirs: list[str] = []
            for d in sorted(dirs):
                d_path = root_path / d
                if d_path.is_symlink():
                    link_target = os.readlink(d_path)
                    rel_link = d_path.relative_to(staging_parent).as_posix()
                    zinfo = zipfile.ZipInfo(rel_link)
                    zinfo.create_system = 3  # Unix
                    zinfo.external_attr = (stat.S_IFLNK | 0o777) << 16
                    zf.writestr(zinfo, link_target.encode("utf-8"))
                    count += 1
                else:
                    real_dirs.append(d)
            dirs[:] = real_dirs

            for f in sorted(files):
                f_path = root_path / f
                rel_file = f_path.relative_to(staging_parent).as_posix()
                if f_path.is_symlink():
                    link_target = os.readlink(f_path)
                    zinfo = zipfile.ZipInfo(rel_file)
                    zinfo.create_system = 3
                    zinfo.external_attr = (stat.S_IFLNK | 0o777) << 16
                    zf.writestr(zinfo, link_target.encode("utf-8"))
                    count += 1
                else:
                    st = f_path.lstat()
                    zinfo = zipfile.ZipInfo.from_file(f_path, arcname=rel_file)
                    zinfo.create_system = 3
                    zinfo.external_attr = (stat.S_IMODE(st.st_mode) | stat.S_IFREG) << 16
                    with f_path.open("rb") as fp:
                        zf.writestr(zinfo, fp.read(), compress_type=zipfile.ZIP_DEFLATED)
                    count += 1
    return count


def _write_tar_gz(staging_parent: Path, bundle_dir: Path, archive_path: Path) -> int:
    count = 0
    archive_path.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive_path, "w:gz", compresslevel=6) as tf:
        for root, dirs, files in os.walk(bundle_dir, topdown=True, followlinks=False):
            root_path = Path(root)
            rel_root = root_path.relative_to(staging_parent).as_posix()
            tf.add(root_path, arcname=rel_root, recursive=False)
            count += 1

            real_dirs: list[str] = []
            for d in sorted(dirs):
                d_path = root_path / d
                if d_path.is_symlink():
                    tf.add(d_path, arcname=d_path.relative_to(staging_parent).as_posix(), recursive=False)
                    count += 1
                else:
                    real_dirs.append(d)
            dirs[:] = real_dirs

            for f in sorted(files):
                f_path = root_path / f
                tf.add(f_path, arcname=f_path.relative_to(staging_parent).as_posix(), recursive=False)
                count += 1
    return count


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_portable_archive(
    archive_path: Path,
    bundle_name: str,
    app_name: str,
    full: bool = False,
) -> dict[str, Any]:
    if not archive_path.is_file():
        raise FileNotFoundError(f"Archive not found: {archive_path}")

    entries: set[str] = set()
    if archive_path.name.endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as zf:
            entries = {name.rstrip("/") for name in zf.namelist()}
    elif archive_path.name.endswith(".tar.gz"):
        with tarfile.open(archive_path, "r:gz") as tf:
            entries = {m.name.rstrip("/") for m in tf.getmembers()}
    else:
        raise ValueError(f"Unsupported archive format: {archive_path}")

    prefix = bundle_name.rstrip("/")
    required = [
        f"{prefix}/portable.flag",
        f"{prefix}/runtime/start_server.py",
        f"{prefix}/data/.portable-manifest.json",
        f"{prefix}/data/db",
        f"{prefix}/data/content/_media",
        f"{prefix}/data/dict",
        f"{prefix}/data/exports",
        f"{prefix}/README-PORTABLE.txt",
    ]
    missing = [r for r in required if r not in entries]

    has_app = any(
        e == f"{prefix}/{app_name}" or e.startswith(f"{prefix}/{app_name}/")
        for e in entries
    )
    if not has_app:
        missing.append(f"{prefix}/{app_name}")

    has_python = any(
        e in (
            f"{prefix}/runtime/python/bin/python3",
            f"{prefix}/runtime/python/bin/python",
            f"{prefix}/runtime/python/python.exe",
        )
        for e in entries
    )
    if not has_python:
        missing.append(f"{prefix}/runtime/python/<executable>")

    if full:
        has_browsers = any(e.startswith(f"{prefix}/runtime/playwright-browsers/") for e in entries)
        if not has_browsers:
            missing.append(f"{prefix}/runtime/playwright-browsers/*")

    if missing:
        raise AssertionError(f"Portable archive verification failed; missing: {missing}")

    return {
        "ok": True,
        "archive": str(archive_path),
        "entryCount": len(entries),
        "checkedRequired": len(required) + 2 + (1 if full else 0),
    }


def package_portable(
    *,
    app_path: Path,
    runtime_dir: Path,
    target_platform: str,
    version: str,
    output_dir: Path = DEFAULT_OUTPUT_DIR,
    full: bool = False,
    verify: bool = True,
    keep_staging: bool = False,
) -> PackageResult:
    if target_platform not in SUPPORTED_PLATFORMS:
        raise ValueError(f"Unsupported platform '{target_platform}'. Choose from {SUPPORTED_PLATFORMS}")
    if not app_path.exists():
        raise FileNotFoundError(f"Desktop app artifact not found: {app_path}")
    validate_runtime_dir(runtime_dir, full=full)

    bundle_name = build_bundle_name(version, target_platform, full=full)
    fmt = archive_format_for_platform(target_platform)
    archive_path = output_dir / f"{bundle_name}.{fmt}"
    output_dir.mkdir(parents=True, exist_ok=True)

    staging_root = Path(tempfile.mkdtemp(prefix="ll-portable-stage-"))
    try:
        bundle_dir = staging_root / bundle_name
        bundle_dir.mkdir(parents=True, exist_ok=True)

        # 1. Desktop app artifact (.exe / .app / .AppImage)
        dst_app = bundle_dir / app_path.name
        _copy_tree_preserve_symlinks(app_path, dst_app)

        # 2. Sidecar runtime/
        dst_runtime = bundle_dir / "runtime"
        _copy_tree_preserve_symlinks(runtime_dir, dst_runtime)

        # 3. portable.flag
        (bundle_dir / "portable.flag").write_text(
            f"portable=1\nversion={version}\nplatform={target_platform}\nflavor={'full' if full else 'standard'}\n",
            encoding="utf-8",
        )

        # 4. Standard empty data/ structure
        create_empty_data_structure(bundle_dir / "data", version)

        # 5. Portable README
        write_portable_readme(bundle_dir, version, target_platform, full)

        if fmt == "zip":
            entry_count = _write_zip_preserving_symlinks(staging_root, bundle_dir, archive_path)
        else:
            entry_count = _write_tar_gz(staging_root, bundle_dir, archive_path)

        if verify:
            verify_portable_archive(archive_path, bundle_name, app_path.name, full=full)

        digest = sha256_file(archive_path)
        return PackageResult(
            platform=target_platform,
            version=version,
            full=full,
            bundle_name=bundle_name,
            archive_path=archive_path,
            archive_format=fmt,
            size_bytes=archive_path.stat().st_size,
            sha256=digest,
            entry_count=entry_count,
        )
    finally:
        if not keep_staging:
            shutil.rmtree(staging_root, ignore_errors=True)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Package learning-library cross-platform portable bundle.")
    parser.add_argument(
        "--platform",
        default=detect_host_platform(),
        choices=SUPPORTED_PLATFORMS,
        help="Target platform (default: auto-detected host platform).",
    )
    parser.add_argument(
        "--app",
        type=Path,
        default=None,
        help="Path to desktop artifact (.exe / .app / .AppImage). Auto-discovered if omitted.",
    )
    parser.add_argument(
        "--runtime",
        type=Path,
        default=DEFAULT_RUNTIME_DIR,
        help="Path to sidecar runtime/ directory (default: dist-sidecar/runtime).",
    )
    parser.add_argument(
        "--output-dir",
        type=Path,
        default=DEFAULT_OUTPUT_DIR,
        help="Output directory for portable archive (default: dist-portable).",
    )
    parser.add_argument(
        "--version",
        default=None,
        help="Version string (defaults to package.json version).",
    )
    parser.add_argument(
        "--full",
        action="store_true",
        help="Package as Full offline portable bundle (requires bundled Chromium in runtime/playwright-browsers).",
    )
    parser.add_argument(
        "--no-verify",
        action="store_true",
        help="Skip post-packaging archive structure verification.",
    )
    parser.add_argument(
        "--keep-staging",
        action="store_true",
        help="Keep temporary staging directory after packaging.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    version = args.version or read_package_version()
    app_path = args.app or auto_discover_app_artifact(args.platform)
    if app_path is None:
        print(
            f"[package-portable] Error: Could not auto-discover desktop artifact for {args.platform}. "
            "Pass --app <path> explicitly.",
            file=sys.stderr,
        )
        return 1

    res = package_portable(
        app_path=app_path,
        runtime_dir=args.runtime,
        target_platform=args.platform,
        version=version,
        output_dir=args.output_dir,
        full=args.full,
        verify=not args.no_verify,
        keep_staging=args.keep_staging,
    )
    print(
        json.dumps(
            {
                "ok": True,
                "platform": res.platform,
                "version": res.version,
                "full": res.full,
                "bundleName": res.bundle_name,
                "archivePath": str(res.archive_path),
                "format": res.archive_format,
                "sizeBytes": res.size_bytes,
                "sha256": res.sha256,
                "entryCount": res.entry_count,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
