"""Parse, localize and validate article resources across concurrent chapters."""
from __future__ import annotations

import hashlib
import mimetypes
import re
import threading
from contextlib import closing
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, urlparse

from bs4 import Tag

from .net_guard import UnsafeUrlError, validate_url
from .page_content import PageResponseError
from .snapshot_files import identifier, matches_checksum, publish

MAX_ARTICLE_IMAGES = 120
MAX_SINGLE_IMAGE_BYTES = 15 * 1024 * 1024

_LAZY_IMAGE_ATTRS = ("data-src", "data-original", "data-actualsrc", "data-lazy-src", "data-url")
_PLACEHOLDER_SRC_RE = re.compile(
    r"^(?:data:image/(?:gif|svg\+xml);|about:blank$|javascript:|#)|(?:placeholder|spacer|blank|transparent|loading)\.(?:gif|png|svg)(?:$|[?#])",
    re.IGNORECASE,
)
_WX_FMT_EXTS = {
    "png": ".png",
    "jpeg": ".jpg",
    "jpg": ".jpg",
    "gif": ".gif",
    "webp": ".webp",
    "svg": ".svg",
    "bmp": ".bmp",
    "avif": ".avif",
}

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


def _is_placeholder_src(value: str | None) -> bool:
    cleaned = (value or "").strip()
    if not cleaned:
        return True
    return bool(_PLACEHOLDER_SRC_RE.search(cleaned))


def _promote_lazy_image_attrs(node: Tag) -> None:
    """Promote common lazy-loading attributes onto src/srcset when src is absent or placeholder."""
    if node.name not in ("img", "source"):
        return
    attrs = node.attrs
    cur_src = str(attrs.get("src") or "").strip()
    if _is_placeholder_src(cur_src):
        for attr in _LAZY_IMAGE_ATTRS:
            val = attrs.get(attr)
            if isinstance(val, str) and val.strip() and not _is_placeholder_src(val):
                attrs["src"] = val.strip()
                break
    for attr in _LAZY_IMAGE_ATTRS:
        attrs.pop(attr, None)
    raw_data_srcset = attrs.get("data-srcset")
    if isinstance(raw_data_srcset, str) and raw_data_srcset.strip():
        cur_srcset = str(attrs.get("srcset") or "").strip()
        srcset_is_placeholder = (
            not cur_srcset
            or all(_is_placeholder_src(u) for u, _ in srcset_candidates(cur_srcset))
        )
        if srcset_is_placeholder:
            attrs["srcset"] = raw_data_srcset.strip()
    attrs.pop("data-srcset", None)
    attrs.pop("loading", None)


promote_lazy_image_attrs = _promote_lazy_image_attrs
is_placeholder_src = _is_placeholder_src


def _safe_referer(base_url: str) -> str:
    parsed = urlparse(base_url or "")
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return ""
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path or '/'}"


def asset_attributes(soup):
    """Yield each resource attribute once, retaining responsive image descriptors."""
    for node in soup.descendants:
        if not isinstance(node, Tag):
            continue
        _promote_lazy_image_attrs(node)
        attrs = node.attrs
        if attrs.get("src"):
            yield node, "src", [(attrs["src"], "")]
        if node.name == "video" and attrs.get("poster"):
            yield node, "poster", [(attrs["poster"], "")]
        if node.name == "image":
            if attrs.get("href"):
                yield node, "href", [(attrs["href"], "")]
            if attrs.get("xlink:href"):
                yield node, "xlink:href", [(attrs["xlink:href"], "")]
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
        self._oversized: set[str] = set()

    def _allowed(self, url: str, page_host: str, *, is_image: bool = False) -> bool:
        parsed = urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return False
        host = parsed.netloc.lower()
        permitted = (
            host == page_host
            or host in self.adapter.asset_hosts
            or (is_image and bool(getattr(self.adapter, "allow_cross_origin_images", True)))
        )
        if not permitted:
            return False
        try:
            validate_url(url)
        except UnsafeUrlError as exc:
            self.store.add_diagnostic(
                self.task_id,
                "warning",
                "asset_ssrf_blocked",
                str(exc),
                {"url": url[:240]},
            )
            return False
        return True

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
        # Skip elements deliberately left remote because of image count/size limits.
        return list(dict.fromkeys(
            value for node, _, candidates in asset_attributes(root)
            if not node.get("data-asset-retained")
            for value, _ in candidates
            if value.startswith(("../assets/", "https://", "http://", "//"))
        ))

    def restore(self, references: list[str], url: str) -> bool:
        page_host = urlparse(url).netloc.lower()
        paths = {}
        for value in references:
            if not value.startswith("../assets/"):
                if self._allowed(value, page_host, is_image=True):
                    return False  # A newly supported CDN requires rewriting the article.
                continue
            relative = value[3:]
            if relative in self._verified:
                continue
            saved = self._index.get(relative)
            if not saved:
                return False
            original = saved["original_url"]
            if self._path(original) != relative or not self._allowed(original, page_host, is_image=True):
                return False
            paths[original] = relative
        self._ensure(paths, referer=_safe_referer(url))
        return all(path in self._verified for path in paths.values())

    @staticmethod
    def _path(url: str) -> str:
        parsed = urlparse(url)
        suffix = Path(parsed.path).suffix.lower()
        if not suffix or len(suffix) > 8:
            qs = parse_qs(parsed.query)
            fmt = (qs.get("wx_fmt") or qs.get("format") or [""])[0].strip().lower()
            suffix = _WX_FMT_EXTS.get(fmt, "")
        if not suffix:
            suffix = ".bin"
        return f"assets/{identifier(url)}{suffix}"

    def _save(self, url: str, data: bytes) -> dict:
        self.fetcher.check_cancelled()
        relative = self._path(url)
        publish(self.folder / relative, data)
        return {"id": identifier(url), "original_url": url, "local_path": relative,
                "content_type": mimetypes.guess_type(relative)[0], "size": len(data),
                "checksum": hashlib.sha256(data).hexdigest()}

    def _download(self, paths: dict[str, str], *, referer: str | None = None) -> None:
        missing = [url for url, path in paths.items() if not self._valid(path)]
        if not missing:
            return
        records = []
        try:
            try:
                stream = self.fetcher.resources(missing, referer=referer, max_bytes=MAX_SINGLE_IMAGE_BYTES)
            except TypeError:
                # Backward compatibility with custom test doubles implementing resources(urls) only.
                stream = self.fetcher.resources(missing)
            with closing(stream) as results:
                for url, result in results:
                    if isinstance(result, Exception):
                        if "资源体积超过上限" in str(result):
                            with self._changed:
                                self._oversized.add(url)
                        if isinstance(result, PageResponseError) and result.missing:
                            # Only remember definitive misses during this run.
                            # A later retry must check for a repaired resource.
                            with self._changed:
                                self._missing.add(url)
                        self.store.add_diagnostic(self.task_id, "warning", "asset_unavailable",
                                                  str(result), {"url": url})
                    else:
                        if len(result) > MAX_SINGLE_IMAGE_BYTES:
                            with self._changed:
                                self._oversized.add(url)
                            self.store.add_diagnostic(
                                self.task_id,
                                "warning",
                                "asset_too_large",
                                f"图片体积超过 {MAX_SINGLE_IMAGE_BYTES // (1024 * 1024)}MB 上限，已跳过",
                                {"url": url[:240], "size": len(result)},
                            )
                            continue
                        records.append(self._save(url, result))
        finally:
            # Retain completed downloads even if cancellation interrupts the page.
            self.store.save_assets(self.task_id, self.source_id, records)
            self._verified.update(record["local_path"] for record in records)

    def _ensure(self, paths: dict[str, str], *, referer: str | None = None) -> None:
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
                self._download(batch, referer=referer)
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
        capped_urls: set[str] = set()
        truncated = False
        for node, attr, candidates in attributes:
            is_image = (
                node.name == "img"
                or (node.name == "source" and node.find_parent("picture") is not None)
                or (node.name == "video" and attr == "poster")
            )
            for value, _ in candidates:
                url = self.adapter.normalize(value, base)
                resolved[value] = url or value
                if url and url not in paths and self._allowed(url, page_host, is_image=is_image):
                    if len(paths) >= MAX_ARTICLE_IMAGES:
                        truncated = True
                        capped_urls.add(url)
                        continue
                    paths[url] = self._path(url)

        if truncated:
            self.store.add_diagnostic(
                self.task_id,
                "warning",
                "article_images_capped",
                f"单篇文章图片超过 {MAX_ARTICLE_IMAGES} 张上限，超出部分保留原链",
                {"base": base[:240], "limit": MAX_ARTICLE_IMAGES},
            )

        self._ensure(paths, referer=_safe_referer(base))
        with self._changed:
            retained_limit_urls = capped_urls | set(self._oversized)

        def local_path(value):
            url = resolved[value]
            relative = paths.get(url)
            return "../" + relative if relative in self._verified else url

        for node, attr, candidates in attributes:
            if any(resolved.get(value) in retained_limit_urls for value, _ in candidates):
                node["data-asset-retained"] = "limit"

        rewrite_attributes(attributes, local_path)
        return list(dict.fromkeys(
            local_path(value)
            for value, url in resolved.items()
            if url not in retained_limit_urls
            and url.startswith(("https://", "http://", "//", "../assets/"))
        ))
