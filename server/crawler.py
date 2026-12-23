from __future__ import annotations

import threading
from pathlib import Path
from urllib.parse import urldefrag, urljoin

from .adapters import D2LAdapter, DiscoveredPage, SiteAdapter, detect_layout
from .fetching import PageFetcher
from .import_control import ImportInterrupted, PageSkipped
from .models import ImportProgress, SourceConfig
from .page_content import PageAccessError, PageDocument
from .page_paths import matches_path
from .snapshots import PageSnapshots, identifier
from .task_store import TaskStore


class Crawler:
    def __init__(self, source: SourceConfig, output_root: Path, progress: ImportProgress, cancel_event,
                 store: TaskStore, *, progress_lock=None, on_progress=None,
                 confirm_event=None, skip_event=None):
        self.source = source
        self.output_root = output_root
        self.folder = output_root / source.id
        self.progress = progress
        self.cancel_event = cancel_event
        self.store = store
        self.progress_lock = progress_lock or threading.RLock()
        self.on_progress = on_progress
        self._confirm_event = confirm_event
        self._skip_event = skip_event
        self.fetcher = PageFetcher(source, store.path.parent, cancel_event, self._set_status,
                                   on_retry=self._retry, on_fallback=self._fallback,
                                   on_stealth=self._stealth,
                                   resume_browser=progress.resume_browser,
                                   confirm_event=confirm_event, skip_event=skip_event)

    def policy_for(self, url: str):
        return self.fetcher.policy_for(url)

    def _retry(self, url: str, attempt: int, exc: Exception):
        self.store.add_diagnostic(self.progress.task_id, "warning", "fetch_retry", str(exc),
                                  {"url": url, "attempt": attempt})

    def _stealth(self, url: str, message: str):
        self.store.add_diagnostic(self.progress.task_id, "info", "stealth_fetch", message, {"url": url})

    def _fallback(self, exc: PageAccessError):
        self.store.add_diagnostic(self.progress.task_id, "info", "browser_fallback", str(exc))

    def _set_status(self, status: str, message: str, percent: int | None = None) -> None:
        with self.progress_lock:
            self.fetcher.check_cancelled()
            self.progress.status = status
            self.progress.message = message
            if status == "waiting_login":
                self.progress.resume_browser = True
            if percent is not None:
                self.progress.progress = percent
            self.store.save(self.progress)
            if self.on_progress:
                self.on_progress(self.progress)

    identifier = staticmethod(identifier)

    def run(self, adapter: SiteAdapter) -> dict:
        from .media_inspect import (
            GenericMediaImporter,
            has_yt_dlp,
            is_generic_direct_media_url,
            is_public_platform_media_url,
        )
        from .video_import import BilibiliVideoImporter, is_bilibili_video_url

        if is_bilibili_video_url(self.source.homepage):
            importer = BilibiliVideoImporter(
                self.source,
                self.output_root,
                self.progress,
                self.cancel_event,
                self.store,
                progress_lock=self.progress_lock,
                on_progress=self.on_progress,
                confirm_event=self._confirm_event,
                skip_event=self._skip_event,
            )
            return importer.run()
        if (
            is_generic_direct_media_url(self.source.homepage)
            or (is_public_platform_media_url(self.source.homepage) and has_yt_dlp())
            or self.source.adapter == "media"
            or bool((self.source.videoQuality or "").strip())
            or bool(self.source.selectedFormatId)
            or bool((getattr(self.source, "selectedStreamUrl", "") or "").strip())
        ):
            importer = GenericMediaImporter(
                self.source,
                self.output_root,
                self.progress,
                self.cancel_event,
                self.store,
                progress_lock=self.progress_lock,
                on_progress=self.on_progress,
            )
            return importer.run()
        with self.fetcher:
            catalog = self.fetcher.with_fallback(lambda: self._discover(adapter))
            return self._import_pages(*catalog)

    def _discover(self, adapter: SiteAdapter):
        home = self.source.homepage
        root = self.fetcher.page(adapter, home, catalog=True)
        adapter = detect_layout(adapter, root, self.source.adapter)

        def fetch_catalog(url):
            return self.fetcher.page(adapter, url, catalog=True).html

        discovered = adapter.discover_document(root, fetch_catalog)
        if not discovered and self.fetcher.can_fallback:
            if root.soup.select_one("script, #app, #root, [aria-busy=true]"):
                raise PageAccessError("目录需要浏览器渲染")
        pattern = self.source.crawlPattern
        if pattern.lower() in ("mkdocs", "material") or (
            isinstance(adapter, D2LAdapter) and pattern == "chapter_*/(index|*.html)"
        ):
            pattern = "**"
        unique = {}
        for item in discovered:
            clean, _ = urldefrag(item.url)
            if pattern and pattern != "**" and not matches_path(clean, pattern):
                continue
            if adapter.allows_page(home, clean):
                unique.setdefault(clean, item)
        if not unique:
            raise ValueError("目录中没有可导入的页面，请检查资料源、路径规则和适配器")
        return adapter, root, unique

    def _process_page(self, adapter: SiteAdapter, root: PageDocument | None, snapshots: PageSnapshots,
                      record: dict) -> None:
        self.fetcher.check_cancelled()
        if snapshots.reuse(record):
            return
        url = record["original_url"]
        document = root if root and url == urldefrag(root.url)[0] else self.fetcher.page(adapter, url)
        soup = adapter.extract_document(document)
        if document.url != url:
            for link in soup.select("a[href]"):
                if not link["href"].startswith("#"):
                    link["href"] = urljoin(document.url, link["href"])
        snapshots.save_article(record, soup, document.url)

    def _import_pages(self, adapter: SiteAdapter, root: PageDocument, unique: dict[str, DiscoveredPage]) -> dict:
        snapshots = PageSnapshots(self.folder, self.progress.task_id, self.store, self.fetcher, adapter)
        total = len(unique)
        records = []
        skipped = 0
        failures = 0
        first_error = ""
        previous_percent = min(self.progress.progress, 99)
        _SKIPPED = object()

        def process(entry, document):
            index, (url, item) = entry
            record = snapshots.record(index, url, item)
            try:
                self._process_page(adapter, document, snapshots, record)
                return record
            except PageSkipped:
                self.store.add_diagnostic(self.progress.task_id, "info", "page_skipped",
                                          f"已跳过受限页面：{url}", {"url": url})
                return _SKIPPED
            except ImportInterrupted:
                raise
            except Exception as exc:
                self.fetcher.check_cancelled()
                if isinstance(exc, PageAccessError) and self.fetcher.can_fallback:
                    raise
                message = str(exc) or type(exc).__name__
                snapshots.failed(record, message)
                return message

        for completed, result in enumerate(self.fetcher.page_results(process, enumerate(unique.items()), root), 1):
            if result is _SKIPPED:
                skipped += 1
            elif isinstance(result, str):
                failures += 1
                first_error = first_error or result
            else:
                records.append(result)
            handled = len(records) + skipped
            percent = max(previous_percent, min(99, handled * 100 // total))
            if percent != self.progress.progress or completed == total or result is _SKIPPED:
                suffix = f"（已跳过 {skipped} 篇受限页面）" if skipped else ""
                self._set_status("running", f"已导入 {len(records)}/{total} 个页面{suffix}", percent)
        self.fetcher.check_cancelled()
        if failures:
            raise RuntimeError(f"{failures}/{total} 个页面导入失败。{first_error}")
        if not records and skipped:
            raise RuntimeError(f"已跳过全部 {skipped} 个受限页面，没有可保存的内容")
        manifest = snapshots.manifest(records, self.progress.attempt)
        with snapshots.stage_manifest(manifest) as commit:
            with self.progress_lock:
                self.fetcher.check_cancelled()
                commit()
                self.progress.progress = 100
        snapshots.update_legacy_paths(records)
        return manifest
