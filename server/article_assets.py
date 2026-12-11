"""Parse, localize and validate article resources across concurrent chapters."""
from __future__ import annotations

import hashlib
import mimetypes
import re
import threading
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlparse

from bs4 import Tag

from .page_content import PageResponseError
from .snapshot_files import identifier, matches_checksum, publish

if TYPE_CHECKING:
    from .adapters import SiteAdapter
    from .fetching import PageFetcher
    from .task_store import TaskStore


_URL_TOKEN = re.compile(r"[^\s,][^\s]*")


def srcset_candidates(value):
    # A URL token can contain commas (notably data: URLs). Descriptors end at
    # the next separator; a trailing comma on a URL denotes an empty descriptor.
    index = 0
    while index < len(value):
        url = _URL_TOKEN.match(value, index)
        if not url:
            index += 1
            continue
        token = url.group()
        index += len(token)
        if token.endswith(","):
            yield token.rstrip(","), ""
            continue
        end = value.find(",",index)
        if end < 0:
            end = len(value)
        yield token, value[index:end].strip()
        index = end + 1


def asset_attributes(soup):
    """Yield each resource attribute once, retaining responsive image descriptors."""
    for node in soup.descendants:
        if not isinstance(node, Tag):
            continue
        attrs = node.attrs
        if attrs.get("src"):
            yield node, "src", [(attrs["src"], "")]
        if node.name == "video" and attrs.get("poster"):
            yield node, "poster", [(attrs["poster"], "")]
        if node.name == "link" and attrs.get("href"):
            yield node, "href", [(attrs["href"], "")]
        if attrs.get("srcset"):
            yield node, "srcset", list(srcset_candidates(attrs["srcset"]))


def rewrite_attributes(attributes, resolve):
    for node, attr, candidates in attributes:
        node[attr] = ", ".join(f"{resolve(url)} {descriptor}".rstrip() for url, descriptor in candidates)


def rewrite_assets(soup, resolve):
    rewrite_attributes(asset_attributes(soup), resolve)


class ArticleAssets:
    """Deduplicate within a run and verify old resources before reusing them."""

    def __init__(self, folder: Path, task_id: str, store: TaskStore, fetcher: PageFetcher, adapter: SiteAdapter):
        self.folder = folder
        self.task_id = task_id
        self.store = store
        self.fetcher = fetcher
        self.adapter = adapter
        self.source_id = fetcher.source.id
        self._index = store.asset_index(self.source_id)
        self._verified: set[str] = set()
        self._changed = threading.Condition()
        self._in_flight: set[str] = set()
        self._missing: set[str] = set()

    def _allowed(self, url: str, page_host: str) -> bool:
        host = urlparse(url).netloc.lower()
        return host == page_host or host in self.adapter.asset_hosts

    def _valid(self, relative: str) -> bool:
        if relative in self._verified:
            return True
        saved = self._index.get(relative)
        path = self.folder / relative
        if not saved or not saved["size"]:
            return False
        try:
            if path.stat().st_size != saved["size"]:
                return False
        except FileNotFoundError:
            return False
        if not matches_checksum(path, saved["checksum"], self.fetcher.check_cancelled):
            return False
        self._verified.add(relative)
        return True

    @staticmethod
    def references(root: Tag) -> list[str]:
        # Store only resource references, never inline image data. Old snapshots
        # use this same scan once, after their checksum has been verified.
        return list(dict.fromkeys(
            value for _, _, candidates in asset_attributes(root) for value, _ in candidates
            if value.startswith(("../assets/", "https://", "http://", "//"))
        ))

    def restore(self, references: list[str], url: str) -> bool:
        page_host = urlparse(url).netloc.lower()
        paths = {}
        for value in references:
            if not value.startswith("../assets/"):
                if self._allowed(value, page_host):
                    return False  # A newly supported CDN requires rewriting the article.
                continue
            relative = value[3:]
            if relative in self._verified:
                continue
            saved = self._index.get(relative)
            if not saved:
                return False
            original = saved["original_url"]
            if self._path(original) != relative or not self._allowed(original, page_host):
                return False
            paths[original] = relative
        self._ensure(paths)
        return all(path in self._verified for path in paths.values())

    @staticmethod
    def _path(url: str) -> str:
        suffix = Path(urlparse(url).path).suffix or ".bin"
        return f"assets/{identifier(url)}{suffix}"

    def _save(self, url: str, data: bytes) -> dict:
        self.fetcher.check_cancelled()
        relative = self._path(url)
        publish(self.folder / relative, data)
        return {"id": identifier(url), "original_url": url, "local_path": relative,
                "content_type": mimetypes.guess_type(relative)[0], "size": len(data),
                "checksum": hashlib.sha256(data).hexdigest()}

    def _download(self, paths: dict[str, str]) -> None:
        missing = [url for url, path in paths.items() if not self._valid(path)]
        if not missing:
            return
        records = []
        try:
            with closing(self.fetcher.resources(missing)) as results:
                for url, result in results:
                    if isinstance(result, Exception):
                        if isinstance(result, PageResponseError) and result.missing:
                            # Only remember definitive misses during this run.
                            # A later retry must check for a repaired resource.
                            with self._changed:
                                self._missing.add(url)
                        self.store.add_diagnostic(self.task_id, "warning", "asset_unavailable",
                                                  str(result), {"url": url})
                    else:
                        records.append(self._save(url, result))
        finally:
            # Retain completed downloads even if cancellation interrupts the page.
            self.store.save_assets(self.task_id, self.source_id, records)
            self._verified.update(record["local_path"] for record in records)

    def _ensure(self, paths: dict[str, str]) -> None:
        # Claim all free URLs together. Other chapters can work on their own
        # images while we commit one batch, then verify any shared results.
        pending = paths.copy()
        while pending:
            self.fetcher.check_cancelled()
            with self._changed:
                for url in self._missing.intersection(pending):
                    del pending[url]
                if not pending:
                    return
                batch = {url: path for url, path in pending.items() if url not in self._in_flight}
                if not batch:
                    self._changed.wait(timeout=0.1)
                    continue
                self._in_flight.update(batch)
            try:
                self._download(batch)
            finally:
                with self._changed:
                    self._in_flight.difference_update(batch)
                    self._changed.notify_all()
            for url in batch:
                del pending[url]

    def localize(self, root: Tag, base: str) -> list[str]:
        attributes = list(asset_attributes(root))
        page_host = urlparse(base).netloc.lower()
        resolved = {}
        paths = {}
        for _, _, candidates in attributes:
            for value, _ in candidates:
                url = self.adapter.normalize(value, base)
                resolved[value] = url or value
                if url and self._allowed(url, page_host):
                    paths[url] = self._path(url)

        self._ensure(paths)

        def local_path(value):
            url = resolved[value]
            relative = paths.get(url)
            return "../" + relative if relative in self._verified else url

        rewrite_attributes(attributes, local_path)
        return list(dict.fromkeys(local_path(value) for value, url in resolved.items()
                                  if url.startswith(("https://", "http://", "//", "../assets/"))))
