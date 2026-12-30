import json
import os
import tempfile
import threading
import time
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from server.adapters import GenericHtmlAdapter
from server.chapters import Chapters
from server.crawler import Crawler
from server.fetching import PageFetcher
from server.import_queue import ImportConflict, ImportQueue
from server.models import ImportProgress, SourceConfig
from server.task_store import TaskStore


class Pages(SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith("/blocked/"):
            self.server.reached.wait(timeout=4)
            self.server.release.wait(timeout=10)
            return
        if self.path == "/cookie":
            self.send_response(200)
            self.send_header("Set-Cookie", "course=allowed; Path=/; HttpOnly")
            self.end_headers()
            self.wfile.write(b'<main><a href="/member">Member</a></main>')
            return
        if self.path == "/member":
            if "course=allowed" not in self.headers.get("Cookie", ""):
                return self.send_error(403)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'<article><p>Session chapter</p></article>')
            return
        super().do_GET()

    def log_message(self, *args):
        pass


class ImportFlowTests(unittest.TestCase):
    def setUp(self):
        env_patch = patch.dict(os.environ, {"LEARNING_ALLOW_PRIVATE_FETCH": "1"})
        env_patch.start()
        self.addCleanup(env_patch.stop)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.site = root / "site"
        self.site.mkdir()
        self.output = root / "content"
        self.store = TaskStore(root / "db.sqlite")
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), partial(Pages, directory=self.site))
        self.addCleanup(self.http.server_close)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()
        self.addCleanup(self.http.shutdown)
        self.source = SourceConfig("book", "Book", f"http://127.0.0.1:{self.http.server_port}/", retries=0)
        self.index = self.site / "index.html"
        self.index.write_text('<a href="a.html">A</a>')
        (self.site / "a.html").write_text("<main>first</main>")

    def crawl(self, task):
        progress = ImportProgress(task, source_id="book")
        return Crawler(self.source, self.output, progress, threading.Event(), self.store).run(GenericHtmlAdapter())

    def test_direct_workers_share_the_catalog_cookie(self):
        self.source = replace(self.source, homepage=self.source.homepage + "cookie", importMode="direct")
        page = self.crawl("cookie")["pages"][0]
        self.assertIn("Session chapter", (self.output / "book" / page["local_path"]).read_text())

    def test_concurrent_chapters_commit_resource_batches_and_share_one_download(self):
        self.index.write_text('<a href="a.html">A</a><a href="b.html">B</a>')
        for name in ("a", "b"):
            (self.site / f"{name}.html").write_text(
                f'<article><img src="shared.png"><img src="{name}.png"><img src="{name}-2.png"></article>'
            )
        workers = threading.Barrier(2)
        hits = Counter()

        def resources(fetcher, urls):
            workers.wait(3)
            for url in urls:
                hits[url] += 1
                yield url, url.encode()

        with patch.object(PageFetcher, "resources", resources), \
                patch.object(self.store, "save_assets", wraps=self.store.save_assets) as save:
            pages = self.crawl("images")["pages"]
        self.assertEqual(len(pages), 2)
        self.assertEqual(save.call_count, 2)
        self.assertEqual(len(hits), 5)
        self.assertEqual(hits[self.source.homepage + "shared.png"], 1)
        self.assertEqual(self.store.content_counts()["assets"], 5)
        for page in self.store.completed_pages("images", "book").values():
            self.assertEqual(len(page["asset_refs"]), 3)
            self.assertTrue(all(ref.startswith("../assets/") for ref in page["asset_refs"]))

    def test_retry_repairs_damaged_assets_without_refetching_or_reparsing_the_chapter(self):
        (self.site / "a.html").write_text('<article><img src="figure.png"><p>text</p></article>')
        (self.site / "figure.png").write_bytes(b"image")
        page = self.crawl("repair")["pages"][0]
        (self.site / "a.html").unlink()
        asset, = (self.output / "book/assets").iterdir()
        asset.write_bytes(b"wrong")
        with patch("server.snapshots.BeautifulSoup", side_effect=AssertionError("unexpected parse")):
            self.assertEqual(self.crawl("repair")["pages"][0], page)
        self.assertEqual(asset.read_bytes(), b"image")

    def test_legacy_references_are_backfilled_only_after_verifying_the_snapshot(self):
        (self.site / "a.html").write_text('<article><img src="figure.png"><p>text</p></article>')
        (self.site / "figure.png").write_bytes(b"image")
        page = self.crawl("legacy")["pages"][0]
        with self.store.db() as conn:
            conn.execute("UPDATE imported_pages SET asset_refs = NULL")
        self.crawl("legacy")
        refs = self.store.completed_pages("legacy", "book")[page["id"]]["asset_refs"]
        self.assertEqual(len(refs), 1)
        self.assertTrue(refs[0].startswith("../assets/"))
        with self.store.db() as conn:
            conn.execute("UPDATE imported_pages SET asset_refs = 'bad-json'")
        (self.output / "book" / page["local_path"]).write_text("<main>corrupt</main>")
        (self.site / "a.html").write_text("<article>replacement</article>")
        updated = self.crawl("legacy")["pages"][0]
        self.assertNotEqual(updated["checksum"], page["checksum"])
        self.assertIn("replacement", (self.output / "book" / updated["local_path"]).read_text())

    def test_partial_catalog_uses_discovery_order_even_when_later_articles_finish_first(self):
        self.index.write_text('<a href="a.html">A</a><a href="b.html">B</a><a href="missing.html">C</a>')
        (self.site / "b.html").write_text("<main>second</main>")
        saved_b = threading.Event()
        original = self.store.save_page

        def save_page(task_id, source_id, page, *args, **kwargs):
            if page["title"] == "A":
                self.assertTrue(saved_b.wait(3))
            original(task_id, source_id, page, *args, **kwargs)
            if page["title"] == "B":
                saved_b.set()

        with patch.object(self.store, "save_page", side_effect=save_page):
            with self.assertRaisesRegex(RuntimeError, "1/3"):
                self.crawl("partial")
        chapters = Chapters(self.store, self.output)
        self.assertEqual([p["title"] for p in chapters.list("book")["pages"]], ["A", "B"])
        self.index.write_text('<a href="b.html">B</a><a href="a.html">A</a><a href="missing.html">C</a>')
        with self.assertRaisesRegex(RuntimeError, "1/3"):
            self.crawl("partial")
        self.assertEqual([p["title"] for p in chapters.list("book")["pages"]], ["B", "A"])

    def test_cancel_interrupts_parallel_http_reads_and_releases_the_worker(self):
        self.index.write_text('<a href="/blocked/a">A</a><a href="/blocked/b">B</a>')
        self.http.reached = threading.Barrier(3)
        self.http.release = threading.Event()
        queue = ImportQueue(self.store, self.output)
        task_id = queue.start(replace(self.source, timeout=20))["id"]
        with ThreadPoolExecutor(max_workers=1) as pool:
            work = pool.submit(queue.run_next)
            try:
                self.http.reached.wait(timeout=5)
                start = time.monotonic()
                self.assertEqual(queue.cancel(task_id)["status"], "cancelling")
                work.result(timeout=2)
                self.assertLess(time.monotonic() - start, 2)
            finally:
                self.http.release.set()
        self.assertEqual(queue.get(task_id)["status"], "cancelled")
        self.assertFalse(queue.active("book"))
        self.assertFalse((self.output / "book/manifest.json").exists())
        self.assertEqual(self.store.list_diagnostics(), [])

    def test_retry_reuses_completed_page_and_preserves_published_catalog(self):
        first = self.crawl("original")
        original_file = self.output / "book" / first["pages"][0]["local_path"]
        (self.site / "a.html").write_text("<main>updated</main>")
        self.index.write_text(self.index.read_text() + '<a href="b.html">B</a>')
        with self.assertRaisesRegex(RuntimeError, "1/2"):
            self.crawl("retry")
        manifest = self.output / "book/manifest.json"
        self.assertEqual(json.loads(manifest.read_text()), first)
        self.assertEqual(original_file.read_text(), "<main>first</main>")
        (self.site / "a.html").unlink()
        (self.site / "b.html").write_text("<main>second</main>")
        retried = self.crawl("retry")["pages"]
        self.assertEqual(len(retried), 2)
        self.assertEqual((self.output / "book" / retried[0]["local_path"]).read_text(), "<main>updated</main>")

    def test_new_import_archives_old_and_new_content(self):
        page = self.crawl("first")["pages"][0]
        (self.site / "a.html").write_text("<main>changed</main>")
        self.crawl("second")
        versions = self.store.list_versions("book", page["id"])
        snapshots = [(self.output / "book" / v["local_path"]).read_text() for v in versions]
        self.assertEqual(snapshots, ["<main>changed</main>", "<main>first</main>"])

    def test_restart_after_publication_finishes_that_attempt_without_contacting_site(self):
        queue = ImportQueue(self.store, self.output)
        task_id = queue.start(self.source)["id"]
        queue.run_next()
        published = self.store.get(task_id)
        self.assertEqual(published.status, "succeeded")
        with self.assertRaises(ImportConflict):
            queue.retry(task_id)

        # Simulate a process killed between the manifest rename and the final task update.
        published.status, published.progress = "running", 99
        published.finished_at = None
        self.store.save(published)
        restarted = ImportQueue(self.store, self.output)
        restarted.recover()
        result = restarted.get(task_id)
        self.assertEqual((result["status"], result["progress"], result["attempt"]), ("succeeded", 100, 0))
        self.assertEqual(restarted.metrics()["queueDepth"], 0)

        # An earlier attempt's manifest must not finish a different attempt.
        published.attempt = 1
        self.store.save(published)
        restarted = ImportQueue(self.store, self.output)
        restarted.recover()
        self.assertEqual(restarted.get(task_id)["status"], "queued")
        self.assertEqual(restarted.get(task_id)["attempt"], 2)

    def test_retry_uses_current_catalog_and_rechecks_snapshots_after_rule_changes(self):
        original = self.crawl("retry")["pages"][0]
        self.index.write_text('<a href="a.html">Renamed</a>')
        (self.site / "a.html").write_text("<main>complete version</main>")
        refreshed = self.crawl("retry")["pages"][0]
        self.assertEqual(refreshed["title"], "Renamed")
        self.assertEqual(refreshed["checksum"], original["checksum"])
        self.assertEqual(self.store.completed_record("retry", original["id"])["title"], "Renamed")
        adapter = GenericHtmlAdapter()
        adapter.snapshot_version = 1
        task = ImportProgress("retry", source_id="book")
        page = Crawler(self.source, self.output, task, threading.Event(), self.store).run(adapter)["pages"][0]
        self.assertNotEqual(page["checksum"], original["checksum"])
        self.assertIn(page["id"], self.store.completed_pages("retry", "book", snapshot_version=1))
        self.assertIn("complete version", (self.output / "book" / page["local_path"]).read_text())

    def test_adapter_can_localize_previously_external_images_from_its_cdn(self):
        cdn_root = self.site.parent / "cdn"
        cdn_root.mkdir()
        (cdn_root / "figure.svg").write_text("<svg/>")
        (cdn_root / "robots.txt").write_text("User-agent: *\nDisallow: /private/")
        cdn = ThreadingHTTPServer(("127.0.0.1", 0), partial(Pages, directory=cdn_root))
        self.addCleanup(cdn.server_close)
        threading.Thread(target=cdn.serve_forever, daemon=True).start()
        self.addCleanup(cdn.shutdown)
        host = f"127.0.0.1:{cdn.server_port}"
        (self.site / "a.html").write_text(f'<main><img src="http://{host}/figure.svg"></main>')
        restricted = GenericHtmlAdapter()
        restricted.allow_cross_origin_images = False
        old = Crawler(self.source, self.output, ImportProgress("cdn-restricted", source_id="book"), threading.Event(), self.store).run(restricted)["pages"][0]
        target = self.output / "book" / old["local_path"]
        self.assertIn(host, target.read_text())
        adapter = GenericHtmlAdapter()
        adapter.asset_hosts = frozenset({host})
        crawler = Crawler(self.source, self.output, ImportProgress("cdn"), threading.Event(), self.store)
        crawler.run(adapter)
        self.assertIn("../assets/", target.read_text())
        self.assertNotIn(host, target.read_text())
        self.assertFalse(crawler.policy_for(f"http://{host}/").can_fetch("*", f"http://{host}/private/test"))

    def test_empty_discovery_keeps_catalog(self):
        catalog = self.crawl("original")
        self.index.write_text("<main>no links</main>")
        with self.assertRaisesRegex(ValueError, "目录"):
            self.crawl("empty")
        self.assertEqual(json.loads((self.output / "book/manifest.json").read_text()), catalog)

    def test_responsive_images_and_path_filter(self):
        from bs4 import BeautifulSoup
        self.source = replace(self.source, crawlPattern="a.html")
        self.index.write_text('<a href="a.html">A</a><a href="b.html">B</a>')
        (self.site / "a.html").write_text('<article><picture><source srcset="big.png 2x"><img data-src="small.png"></picture></article>')
        for name in ("big.png","small.png"):
            (self.site / name).write_bytes(name.encode())
        manifest=self.crawl("images")
        self.assertEqual(len(manifest["pages"]),1)
        path=self.output/"book"/manifest["pages"][0]["local_path"]
        body=BeautifulSoup(path.read_text(),"html.parser")
        self.assertEqual((path.parent/body.img["src"]).read_bytes(),b"small.png")
        srcset,descriptor=body.source["srcset"].split()
        self.assertEqual(descriptor,"2x")
        self.assertEqual((path.parent/srcset).read_bytes(),b"big.png")
