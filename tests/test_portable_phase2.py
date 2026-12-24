"""Phase 2 tests: Filee removal, pure-Python/pandoc conversion, runtime binary resolution,
multi-platform browser discovery, portable dictionary paths, and Sidecar builder plan.
"""
from __future__ import annotations

import base64
import importlib.util
import io
import json
import os
import sqlite3
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from server import runtime_tools
from server.browser_session import BrowserSession
from server.dictionary import DictionaryService
from server.doc_converter import DocumentConverter

_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)


def _make_exec(path: Path, content: str = "#!/bin/sh\nexit 0\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


class RuntimeToolsResolutionTests(unittest.TestCase):
    def test_resolve_ffmpeg_and_pandoc_priority_env_over_runtime_bin(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rt = root / "runtime"
            rt_ffmpeg = _make_exec(rt / "bin" / "ffmpeg")
            rt_pandoc = _make_exec(rt / "bin" / "pandoc")
            env_ffmpeg = _make_exec(root / "override" / "ffmpeg")
            env_pandoc = _make_exec(root / "override" / "pandoc")

            # runtime/bin wins when no explicit env override is set
            env_rt = {"LEARNING_RUNTIME_DIR": str(rt), "PATH": ""}
            self.assertEqual(runtime_tools.resolve_ffmpeg(env=env_rt, platform_name="darwin"), rt_ffmpeg.resolve())
            self.assertEqual(runtime_tools.resolve_pandoc(env=env_rt, platform_name="darwin"), rt_pandoc.resolve())

            # Explicit LEARNING_FFMPEG_PATH / LEARNING_PANDOC_PATH overrides runtime/bin
            env_override = {
                "LEARNING_RUNTIME_DIR": str(rt),
                "LEARNING_FFMPEG_PATH": str(env_ffmpeg),
                "LEARNING_PANDOC_PATH": str(env_pandoc),
                "PATH": "",
            }
            self.assertEqual(runtime_tools.resolve_ffmpeg(env=env_override, platform_name="darwin"), env_ffmpeg.resolve())
            self.assertEqual(runtime_tools.resolve_pandoc(env=env_override, platform_name="darwin"), env_pandoc.resolve())

    def test_resolve_yt_dlp_prefers_hot_update_cache_over_bundled_runtime(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rt = root / "runtime"
            cache_dir = root / "local-cache"
            bundled = _make_exec(rt / "bin" / "yt-dlp")
            hot = _make_exec(cache_dir / "runtime" / "yt-dlp" / "yt-dlp")

            env_only_rt = {
                "LEARNING_RUNTIME_DIR": str(rt),
                "LEARNING_CACHE_DIR": str(root / "empty-cache"),
                "PATH": "",
            }
            self.assertEqual(
                runtime_tools.resolve_yt_dlp(env=env_only_rt, platform_name="darwin", allow_python_module=False),
                [str(bundled.resolve())],
            )

            env_hot = {
                "LEARNING_RUNTIME_DIR": str(rt),
                "LEARNING_CACHE_DIR": str(cache_dir),
                "PATH": "",
            }
            self.assertEqual(
                runtime_tools.resolve_yt_dlp(env=env_hot, platform_name="darwin", allow_python_module=False),
                [str(hot.resolve())],
            )

    def test_resolve_yt_dlp_prefers_python_module_over_bundled_script_shebang(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rt = root / "runtime"
            # Simulate a bundled pip console script with a broken hardcoded build-host shebang
            _make_exec(
                rt / "python" / "bin" / "yt-dlp",
                "#!/nonexistent/build-machine/runtime/python/bin/python3\nimport sys\nfrom yt_dlp import main\n",
            )
            fake_py = root / "runtime" / "python" / "bin" / "python3"
            _make_exec(fake_py)
            env_rt = {
                "LEARNING_RUNTIME_DIR": str(rt),
                "LEARNING_CACHE_DIR": str(root / "empty-cache"),
                "PATH": "",
            }
            with patch("importlib.util.find_spec", return_value=object()):
                cmd = runtime_tools.resolve_yt_dlp(
                    env=env_rt,
                    platform_name="darwin",
                    executable=fake_py,
                    allow_python_module=True,
                )
            self.assertEqual(cmd, [str(fake_py), "-m", "yt_dlp"])

    def test_resolve_bundled_chromium_supports_full_package_and_env_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            rt = root / "runtime"
            (rt / "bin").mkdir(parents=True)
            mac_chrome = _make_exec(
                rt / "chromium" / "chromium-1200" / "chrome-mac-arm64"
                / "Google Chrome for Testing.app" / "Contents" / "MacOS" / "Google Chrome for Testing"
            )
            env_rt = {"LEARNING_RUNTIME_DIR": str(rt), "LEARNING_CACHE_DIR": str(root / "c")}
            self.assertEqual(
                runtime_tools.resolve_bundled_chromium(env=env_rt, platform_name="darwin"),
                mac_chrome.resolve(),
            )

            explicit = _make_exec(root / "custom-chromium")
            env_explicit = {**env_rt, "LEARNING_CHROMIUM_PATH": str(explicit)}
            self.assertEqual(
                runtime_tools.resolve_bundled_chromium(env=env_explicit, platform_name="darwin"),
                explicit.resolve(),
            )


class MultiPlatformBrowserDetectionTests(unittest.TestCase):
    def test_windows_edge_and_chrome_detection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pf86 = root / "pf86"
            pf = root / "pf"
            edge = pf86 / "Microsoft" / "Edge" / "Application" / "msedge.exe"
            edge.parent.mkdir(parents=True)
            edge.write_bytes(b"MZ")

            env_edge_only = {
                "PROGRAMFILES(X86)": str(pf86),
                "PROGRAMFILES": str(pf),
                "LOCALAPPDATA": str(root / "local"),
            }
            found = BrowserSession._find_system_browser(platform_name="win32", env=env_edge_only)
            self.assertIsNotNone(found)
            self.assertEqual(found[0], edge)
            self.assertEqual(found[1], "msedge")

            chrome = pf / "Google" / "Chrome" / "Application" / "chrome.exe"
            chrome.parent.mkdir(parents=True)
            chrome.write_bytes(b"MZ")
            found_chrome = BrowserSession._find_system_browser(platform_name="win32", env=env_edge_only)
            self.assertIsNotNone(found_chrome)
            self.assertEqual(found_chrome[1], "chrome")

    def test_linux_browser_detection_via_path(self):
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            edge = _make_exec(bin_dir / "microsoft-edge")
            found = BrowserSession._find_system_browser(
                platform_name="linux",
                env={"PATH": str(bin_dir)},
            )
            self.assertIsNotNone(found)
            self.assertEqual(found[0], edge)
            self.assertEqual(found[1], "msedge")

    def test_browser_status_reports_install_hint_when_no_browser_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            status = BrowserSession.browser_status(
                platform_name="linux",
                env={
                    "PATH": "",
                    "LEARNING_CACHE_DIR": tmp,
                    "LEARNING_RUNTIME_DIR": str(Path(tmp) / "no-rt"),
                },
            )
            self.assertFalse(status["available"])
            self.assertEqual(status["source"], "none")
            self.assertIn("installHint", status)
            self.assertTrue(status["cacheDir"].endswith("browsers"))


class CrossPlatformDocumentConversionTests(unittest.TestCase):
    def test_docx_epub_pdf_ingest_and_multi_format_export_without_pandoc(self):
        from docx import Document
        from ebooklib import epub
        import pymupdf

        converter = DocumentConverter()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)

            # 1. Real DOCX -> HTML & MD
            docx_path = base / "sample.docx"
            doc = Document()
            doc.add_heading("Phase 2 DOCX", level=1)
            doc.add_paragraph("Pure Python DOCX conversion works cleanly.")
            doc.save(str(docx_path))

            res_html = converter.convert(docx_path, "html")
            self.assertIn("Phase 2 DOCX", res_html.html.decode("utf-8"))
            res_md = converter.convert(docx_path, "md")
            self.assertIn("Pure Python DOCX conversion", res_md.html.decode("utf-8"))

            # 2. Real EPUB -> HTML & MD
            epub_path = base / "sample.epub"
            book = epub.EpubBook()
            book.set_identifier("phase2-epub")
            book.set_title("Phase 2 EPUB")
            book.set_language("zh")
            chap = epub.EpubHtml(title="Ch1", file_name="c1.xhtml", lang="zh")
            chap.content = "<html><body><h1>EPUB Title</h1><p>EPUB body content.</p></body></html>"
            book.add_item(chap)
            book.toc = (chap,)
            book.add_item(epub.EpubNcx())
            book.add_item(epub.EpubNav())
            book.spine = ["nav", chap]
            epub.write_epub(str(epub_path), book, {})

            epub_html = converter.convert(epub_path, "html")
            self.assertIn("EPUB Title", epub_html.html.decode("utf-8"))

            # 3. Real PDF -> MD & HTML
            pdf_path = base / "sample.pdf"
            pdf = pymupdf.open()
            page = pdf.new_page(width=595, height=842)
            page.insert_text((72, 72), "Phase 2 PDF Title", fontsize=18)
            page.insert_text(
                (72, 110),
                "Hello portable PDF. This paragraph provides enough body text for PyMuPDF layout\n"
                "extraction to recognize normal prose content cleanly across platforms without\n"
                "requiring any external macOS-only binary tools.",
                fontsize=12,
            )
            pdf.save(str(pdf_path))
            pdf.close()

            pdf_md = converter.convert(pdf_path, "md")
            self.assertIn("Phase 2 PDF Title", pdf_md.html.decode("utf-8"))

            # 4. Multi-format export with pandoc disabled (pure Python fallback)
            md_src = base / "export.md"
            (base / "img.png").write_bytes(_TINY_PNG)
            md_src.write_text("# 导出测试\n\n正文段落。\n\n![图](img.png)\n", encoding="utf-8")

            with patch("server.doc_converter.resolve_pandoc", return_value=None):
                for fmt, magic in (("docx", b"PK"), ("epub", b"PK"), ("html", b"<!DOCTYPE html>"), ("txt", b""), ("pdf", b"%PDF-")):
                    outdir = base / f"out-{fmt}"
                    outputs = converter.convert_to_files(md_src, fmt, outdir)
                    self.assertEqual(len(outputs), 1)
                    raw = outputs[0].read_bytes()
                    self.assertGreater(len(raw), 10)
                    if magic:
                        self.assertTrue(raw.startswith(magic), f"{fmt} failed magic check")

    def test_pandoc_is_preferred_for_export_when_present(self):
        converter = DocumentConverter()
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            md_src = base / "note.md"
            md_src.write_text("# Pandoc Test\n\nBody.\n", encoding="utf-8")
            fake_pandoc = _make_exec(
                base / "pandoc",
                f"#!{sys.executable}\n"
                "import sys\nfrom pathlib import Path\n"
                "args = sys.argv[1:]\n"
                "out = Path(args[args.index('-o') + 1])\n"
                "out.write_bytes(b'PANDOC-OUTPUT')\n",
            )
            with patch.dict(os.environ, {"LEARNING_PANDOC_PATH": str(fake_pandoc)}):
                outputs = converter.convert_to_files(md_src, "docx", base / "out")
            self.assertEqual(outputs[0].read_bytes(), b"PANDOC-OUTPUT")


class PortableDictionaryPathTests(unittest.TestCase):
    def test_dictionary_prefers_portable_dict_dir_and_reports_clear_missing_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp) / "data"
            (data_dir / "dict").mkdir(parents=True)
            with patch.dict(os.environ, {"LEARNING_ECDICT_DB": ""}):
                svc = DictionaryService(data_dir)
                status = svc.status()
                self.assertFalse(status["available"])
                self.assertEqual(status["expectedPath"], str(data_dir / "dict" / "ecdict.db"))
                self.assertIn("setupHint", status)

                # Create minimal valid ecdict sqlite under portable data/dict/ecdict.db
                portable_db = data_dir / "dict" / "ecdict.db"
                conn = sqlite3.connect(str(portable_db))
                conn.execute(
                    "CREATE TABLE stardict(word TEXT, phonetic TEXT, definition TEXT, translation TEXT, "
                    "pos TEXT, collins INT, oxford INT, tag TEXT, bnc INT, frq INT, exchange TEXT)"
                )
                conn.execute(
                    "INSERT INTO stardict VALUES('portable','pɔːtəbl','easy to carry','adj. 便携的','',3,1,'cet4',0,0,'')"
                )
                conn.commit()
                conn.close()

                ok_status = svc.status()
                self.assertTrue(ok_status["available"])
                self.assertEqual(ok_status["dbPath"], str(portable_db))
                self.assertEqual(ok_status["entries"], 1)
                found = svc.lookup("portable")
                self.assertTrue(found["found"])
                self.assertEqual(found["meanings"][0]["text"], "便携的")


class SidecarBuilderScriptTests(unittest.TestCase):
    def test_build_sidecar_dry_run_supports_all_platforms_and_full_flag(self):
        script_path = Path(__file__).resolve().parents[1] / "scripts" / "build-sidecar.py"
        spec = importlib.util.spec_from_file_location("build_sidecar", script_path)
        self.assertIsNotNone(spec)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["build_sidecar"] = mod
        spec.loader.exec_module(mod)  # type: ignore[union-attr]

        for plat in ("macos-arm64", "macos-x64", "win-x64", "linux-x64"):
            with self.subTest(platform=plat):
                plan = mod.build_sidecar(
                    target_platform=plat,
                    output_dir=Path("/tmp/fake-sidecar"),
                    cache_dir=Path("/tmp/fake-cache"),
                    requirements_file=mod.DEFAULT_LOCKFILE,
                    full=(plat == "macos-arm64"),
                    dry_run=True,
                )
                self.assertEqual(plan["platform"], plat)
                self.assertIn("python-build-standalone", plan["urls"]["python"])
                self.assertIn("ffmpeg", plan["urls"]["ffmpeg"])
                self.assertIn("pandoc", plan["urls"]["pandoc"])
                self.assertEqual(plan["full"], plat == "macos-arm64")

    def test_build_sidecar_rewrites_and_asserts_zero_hardcoded_shebangs(self):
        script_path = Path(__file__).resolve().parents[1] / "scripts" / "build-sidecar.py"
        spec = importlib.util.spec_from_file_location("build_sidecar", script_path)
        self.assertIsNotNone(spec)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["build_sidecar"] = mod
        spec.loader.exec_module(mod)  # type: ignore[union-attr]

        with tempfile.TemporaryDirectory() as tmp:
            rt = Path(tmp) / "runtime"
            py_bin = rt / "python" / "bin"
            py_bin.mkdir(parents=True)
            yt_script = _make_exec(
                py_bin / "yt-dlp",
                "#!/Users/build-host/learning-library/dist-sidecar/runtime/python/bin/python3\n"
                "import sys\nfrom yt_dlp import main\n",
            )
            pw_script = _make_exec(
                py_bin / "playwright",
                f"#!{rt}/python/bin/python3.12\nimport sys\n",
            )
            ok_sh = _make_exec(py_bin / "pip", "#!/bin/sh\n'''exec' \"$(dirname -- \"$0\")/python3.12\" \"$0\" \"$@\"\n' '''\n")

            offenders = mod.find_hardcoded_shebangs(rt)
            self.assertEqual({p for p, _ in offenders}, {"python/bin/yt-dlp", "python/bin/playwright"})
            with self.assertRaises(RuntimeError):
                mod.assert_no_hardcoded_shebangs(rt)

            rewritten = mod.rewrite_portable_shebangs(rt)
            self.assertEqual(set(rewritten), {"python/bin/yt-dlp", "python/bin/playwright"})
            self.assertTrue(yt_script.read_bytes().startswith(b"#!/bin/sh\n'''exec' "))
            self.assertTrue(pw_script.read_bytes().startswith(b"#!/bin/sh\n'''exec' "))
            self.assertIn(b"from yt_dlp import main", yt_script.read_bytes())
            # Already-portable script is untouched
            self.assertTrue(ok_sh.read_bytes().startswith(b"#!/bin/sh\n"))
            # Verification now passes with zero hardcoded shebangs
            mod.assert_no_hardcoded_shebangs(rt)


if __name__ == "__main__":
    unittest.main()
