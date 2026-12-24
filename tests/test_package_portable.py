import importlib.util
import os
import sys
import tempfile
import unittest
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = PROJECT_ROOT / "scripts" / "package-portable.py"


def _load_packager():
    spec = importlib.util.spec_from_file_location("package_portable", SCRIPT_PATH)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules["package_portable"] = mod
    spec.loader.exec_module(mod)
    return mod


packager = _load_packager()


def _create_fake_runtime(base: Path, *, with_chromium: bool = False, windows: bool = False) -> Path:
    rt = base / "runtime"
    (rt / "server").mkdir(parents=True, exist_ok=True)
    (rt / "start_server.py").write_text("print('ok')\n", encoding="utf-8")
    if windows:
        (rt / "python").mkdir(parents=True, exist_ok=True)
        (rt / "python" / "python.exe").write_bytes(b"MZ")
    else:
        (rt / "python" / "bin").mkdir(parents=True, exist_ok=True)
        py = rt / "python" / "bin" / "python3"
        py.write_text("#!/bin/sh\n", encoding="utf-8")
        py.chmod(0o755)
        os.symlink("python3", rt / "python" / "bin" / "python")
    if with_chromium:
        (rt / "playwright-browsers" / "chromium-1234").mkdir(parents=True, exist_ok=True)
        (rt / "playwright-browsers" / "chromium-1234" / "chrome").write_bytes(b"bin")
    return rt


class TestPackagePortable(unittest.TestCase):
    def test_macos_zip_assembly_and_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            app = root / "阅格 Koma.app"
            (app / "Contents" / "MacOS").mkdir(parents=True)
            exe = app / "Contents" / "MacOS" / "app"
            exe.write_bytes(b"#!/bin/sh\n")
            exe.chmod(0o755)
            runtime = _create_fake_runtime(root)
            out_dir = root / "out"

            res = packager.package_portable(
                app_path=app,
                runtime_dir=runtime,
                target_platform="macos-arm64",
                version="0.9.3",
                output_dir=out_dir,
                full=False,
                verify=True,
            )
            self.assertEqual(res.archive_format, "zip")
            self.assertEqual(res.archive_path.name, "learning-library-v0.9.3-macos-arm64-portable.zip")
            self.assertTrue(res.archive_path.is_file())
            self.assertEqual(len(res.sha256), 64)

    def test_windows_zip_full_assembly_and_missing_chromium_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            exe = root / "阅格 Koma.exe"
            exe.write_bytes(b"MZ")
            rt_std = _create_fake_runtime(root / "std", windows=True, with_chromium=False)
            with self.assertRaises(ValueError):
                packager.package_portable(
                    app_path=exe,
                    runtime_dir=rt_std,
                    target_platform="win-x64",
                    version="0.9.3",
                    output_dir=root / "out",
                    full=True,
                )

            rt_full = _create_fake_runtime(root / "full", windows=True, with_chromium=True)
            res = packager.package_portable(
                app_path=exe,
                runtime_dir=rt_full,
                target_platform="win-x64",
                version="0.9.3",
                output_dir=root / "out",
                full=True,
                verify=True,
            )
            self.assertEqual(res.archive_path.name, "learning-library-v0.9.3-win-x64-portable-full.zip")

    def test_linux_tar_gz_assembly_and_verification(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            appimg = root / "阅格 Koma.AppImage"
            appimg.write_bytes(b"\x7fELF")
            appimg.chmod(0o755)
            runtime = _create_fake_runtime(root)
            res = packager.package_portable(
                app_path=appimg,
                runtime_dir=runtime,
                target_platform="linux-x64",
                version="0.9.3",
                output_dir=root / "out",
                full=False,
                verify=True,
            )
            self.assertEqual(res.archive_format, "tar.gz")
            self.assertEqual(res.archive_path.name, "learning-library-v0.9.3-linux-x64-portable.tar.gz")
            self.assertTrue(res.archive_path.is_file())


if __name__ == "__main__":
    unittest.main()
