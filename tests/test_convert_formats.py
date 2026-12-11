"""Capability matrix: Filee `formats`/`engines` parsing, filtering, caching and fallback."""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from server import convert_formats

# Emits the real `formats` / `engines` JSON shapes and records every spawn.
FAKE_CLI = '''#!__PYTHON__
import json
import os
import sys

args = sys.argv[1:]
log = os.environ.get("FAKE_CLI_LOG")
if log:
    with open(log, "a", encoding="utf-8") as handle:
        handle.write(" ".join(args) + "\\n")

CALIBRE = os.environ.get("FAKE_CALIBRE", "notinstalled")
DETAIL = {
    "docx": {
        "id": "docx", "name": "DOCX", "category": "document", "extensions": ["docx"],
        "writable": True,
        "targets": ["png", "pdf", "docx", "hwpx", "txt", "md", "html", "epub", "svg", "doc"],
        "withEngines": ["svg", "doc", "epub"],
        "needsEngines": {"svg": ["libreoffice"], "doc": ["libreoffice"], "epub": ["calibre"]},
    },
    "md": {
        "id": "md", "name": "Markdown", "category": "text", "extensions": ["md", "markdown"],
        "writable": True,
        "targets": ["pdf", "docx", "hwpx", "txt", "html"],
        "withEngines": [], "needsEngines": {},
    },
    "html": {
        "id": "html", "name": "HTML", "category": "text", "extensions": ["html", "htm"],
        "writable": True,
        "targets": ["pdf", "docx", "hwpx", "txt", "md"],
        "withEngines": [], "needsEngines": {},
    },
}

if args[:1] == ["formats"]:
    if len(args) > 1 and not args[1].startswith("-"):
        if args[1] not in DETAIL:
            print(json.dumps({"error": "unknown format", "errorKey": "cli.unknown"}))
            sys.exit(2)
        print(json.dumps(DETAIL[args[1]]))
    else:
        print(json.dumps({"formats": [
            {"id": key, "name": value["name"], "category": value["category"],
             "extensions": value["extensions"], "writable": True}
            for key, value in DETAIL.items()]}))
    sys.exit(0)

if args[:1] == ["engines"]:
    print(json.dumps({"platform": "test", "engines": [
        {"id": "libreoffice", "status": "notinstalled", "version": "26.2.6"},
        {"id": "pandoc", "status": "notinstalled"},
        {"id": "calibre", "status": CALIBRE},
    ]}))
    sys.exit(0)

print(json.dumps({"error": "bad args", "errorKey": "cli.args"}))
sys.exit(2)
'''


class ConvertFormatsTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.cli = self.base / "fake-filee"
        self.log = self.base / "cli.log"
        self.write_cli()
        env = patch.dict(os.environ, {"FILEE_CLI": str(self.cli), "FAKE_CLI_LOG": str(self.log)})
        env.start()
        self.addCleanup(env.stop)
        convert_formats.reset_cache()
        self.addCleanup(convert_formats.reset_cache)

    def write_cli(self) -> None:
        self.cli.write_text(FAKE_CLI.replace("__PYTHON__", sys.executable))
        self.cli.chmod(0o755)

    def spawns(self) -> list[str]:
        return self.log.read_text(encoding="utf-8").splitlines() if self.log.exists() else []

    def test_formats_endpoint_lists_every_accepted_extension(self):
        payload = convert_formats.formats_payload()
        self.assertEqual(payload, {
            "enabled": True,
            "sources": ["docx", "pdf", "epub", "hwpx", "md", "markdown", "html", "htm"],
            "ingestTargets": ["html", "md"],
            "downloadTargets": ["pdf", "docx", "epub", "hwpx", "txt", "html", "md"],
        })

    def test_targets_are_intersected_with_the_supported_set_and_split_by_mode(self):
        payload = convert_formats.capabilities("docx")
        self.assertEqual(payload["ext"], "docx")
        self.assertEqual(payload["format"], "docx")
        self.assertEqual(payload["name"], "DOCX")
        self.assertTrue(payload["enabled"])
        self.assertEqual(payload["source"], "filee")
        self.assertEqual(payload["targets"], [
            {"id": "html", "label": "HTML", "mode": "ingest"},
            {"id": "md", "label": "MD", "mode": "ingest"},
            {"id": "pdf", "label": "PDF", "mode": "download"},
            {"id": "docx", "label": "DOCX", "mode": "download"},
            {"id": "hwpx", "label": "HWPX", "mode": "download"},
            {"id": "txt", "label": "TXT", "mode": "download"},
        ])
        # png/svg/doc are outside the supported set; epub needs an engine.
        self.assertNotIn("png", [item["id"] for item in payload["targets"]])
        self.assertNotIn("svg", [item["id"] for item in payload["targets"]])
        self.assertNotIn("doc", [item["id"] for item in payload["targets"]])
        self.assertNotIn("epub", [item["id"] for item in payload["targets"]])

    def test_engines_are_reported_and_filter_targets_that_need_a_missing_engine(self):
        payload = convert_formats.capabilities("docx")
        self.assertEqual(payload["engines"], {"libreoffice": False, "pandoc": False, "calibre": False})
        with patch.dict(os.environ, {"FAKE_CALIBRE": "installed"}):
            convert_formats.reset_cache()
            installed = convert_formats.capabilities("docx")
        self.assertEqual(installed["engines"]["calibre"], True)
        self.assertIn("epub", [item["id"] for item in installed["targets"]])

    def test_markdown_and_html_extensions_resolve_through_the_catalog(self):
        self.assertEqual(convert_formats.capabilities("markdown")["format"], "md")
        self.assertEqual(convert_formats.capabilities("htm")["format"], "html")
        # md -> md and html -> html never reach Filee, but ingest still accepts them.
        self.assertIn("md", convert_formats.ingest_targets_for("md"))
        self.assertIn("html", convert_formats.ingest_targets_for("html"))
        # The bypass targets must not be offered as download conversions.
        self.assertNotIn("md", convert_formats.conversion_targets_for("md"))
        self.assertNotIn("html", convert_formats.conversion_targets_for("html"))

    def test_unknown_extension_never_raises(self):
        payload = convert_formats.capabilities("txt")
        self.assertEqual(payload, {"ext": "txt", "enabled": True, "targets": []})
        self.assertEqual(convert_formats.capabilities(None), {"ext": "", "enabled": True, "targets": []})

    def test_second_lookup_does_not_spawn_the_cli_again(self):
        convert_formats.capabilities("docx")
        before = len(self.spawns())
        self.assertGreater(before, 0)
        convert_formats.capabilities("docx")
        self.assertEqual(len(self.spawns()), before)
        convert_formats.capabilities("md")
        self.assertEqual(len(self.spawns()), before + 1)  # only the new md detail call
        convert_formats.reset_cache()
        convert_formats.capabilities("docx")
        self.assertGreater(len(self.spawns()), before + 1)

    def test_the_matrix_is_always_available(self):
        convert_formats.reset_cache()
        self.assertTrue(convert_formats.formats_payload()["enabled"])
        self.assertTrue(convert_formats.capabilities("docx")["enabled"])

    def test_missing_cli_falls_back_to_the_static_table(self):
        with patch.dict(os.environ, {"FILEE_CLI": str(self.base / "nope")}):
            convert_formats.reset_cache()
            payload = convert_formats.capabilities("docx")
        self.assertEqual(payload["source"], "fallback")
        self.assertEqual(payload["engines"], {})
        self.assertEqual([item["id"] for item in payload["targets"]],
                         ["html", "md", "pdf", "docx", "epub", "hwpx", "txt"])

    def test_a_broken_cli_answer_falls_back_instead_of_raising(self):
        self.cli.write_text("#!/bin/sh\nexit 2\n")
        self.cli.chmod(0o755)
        convert_formats.reset_cache()
        payload = convert_formats.capabilities("docx")
        self.assertEqual(payload["source"], "fallback")
        self.assertTrue(payload["targets"])

    def test_a_failed_lookup_is_cached_briefly(self):
        calls: list[list[str]] = []

        def failing(args):
            calls.append(args)
            raise convert_formats.FormatLookupError("boom")

        with patch.object(convert_formats, "_run_cli", failing):
            convert_formats.reset_cache()
            self.assertEqual(convert_formats.capabilities("docx")["source"], "fallback")
            before = len(calls)
            self.assertGreater(before, 0)
            self.assertEqual(convert_formats.capabilities("docx")["source"], "fallback")
            self.assertEqual(len(calls), before)


if __name__ == "__main__":
    unittest.main()
