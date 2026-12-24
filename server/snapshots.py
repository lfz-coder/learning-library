"""Validate, version and publish snapshots for one import."""
from __future__ import annotations

import hashlib
import json
import time
from pathlib import Path
from urllib.parse import urlparse

from bs4 import BeautifulSoup, Tag

from .adapters import DiscoveredPage, SiteAdapter
from .article_assets import ArticleAssets
from .fetching import PageFetcher
from .models import ImportProgress
from .snapshot_files import identifier, matches_checksum, publish, stage
from .task_store import TaskStore


def published_attempt(folder: Path, task: ImportProgress) -> bool:
    """A manifest from this exact attempt proves the atomic rename completed."""
    try:
        manifest = json.loads((folder / "manifest.json").read_bytes())
    except (FileNotFoundError, ValueError):
        return False
    return (isinstance(manifest, dict) and manifest.get("sourceId") == task.source_id
            and manifest.get("importTaskId") == task.task_id and manifest.get("importAttempt") == task.attempt)


class PageSnapshots:
    """Own retry validation, immutable page versions and publication for one import."""

    def __init__(self, folder: Path, task_id: str, store: TaskStore, fetcher: PageFetcher, adapter: SiteAdapter):
        self.folder = folder
        self.task_id = task_id
        self.store = store
        self.source = fetcher.source
        self._check_cancelled = fetcher.check_cancelled
        self.version = adapter.snapshot_version
        self.assets = ArticleAssets(folder, task_id, store, fetcher, adapter)
        self.completed = store.completed_pages(task_id, self.source.id, snapshot_version=self.version)
        self.manifest_path = folder / "manifest.json"
        self.published = {}
        if self.manifest_path.is_file():
            previous = json.loads(self.manifest_path.read_text(encoding="utf-8"))
            self.published = {p["id"]: p.get("local_path", p.get("localPath")) for p in previous["pages"]}

    def record(self, index: int, url: str, item: DiscoveredPage) -> dict:
        page_id = identifier(url)
        return {
            "id": page_id, "source_id": self.source.id, "title": item.title,
            "parent_id": identifier(item.parent_url) if item.parent_url else None,
            "slug": urlparse(url).path.strip("/"), "order": index, "page_type": item.page_type,
            "original_url": url, "local_path": f"pages/{page_id}.html",
        }

    def reuse(self, record: dict) -> bool:
        saved = self.completed.get(record["id"])
        if not saved or saved["original_url"] != record["original_url"]:
            return False
        path = self.folder / saved["local_path"]
        refs = saved["asset_refs"]
        if refs is None:
            # Older databases have no resource index. Parse a verified page
            # once, then persist the references for subsequent retries.
            try:
                snapshot = path.read_bytes()
            except FileNotFoundError:
                return False
            if hashlib.sha256(snapshot).hexdigest() != saved["checksum"]:
                return False
            refs = self.assets.references(BeautifulSoup(snapshot, "html.parser"))
        elif not matches_checksum(path, saved["checksum"], self._check_cancelled):
            return False
        if not self.assets.restore(refs, saved["original_url"]):
            return False
        # The catalog may have been renamed or reorganized between attempts.
        record.update(local_path=saved["local_path"], checksum=saved["checksum"])
        if saved["asset_refs"] is None or any(saved[key] != record[key] for key in ("title", "parent_id", "page_type", "order")):
            self._save_record(record, refs)
        return True

    def _save_record(self, record: dict, asset_refs: list[str] | None) -> None:
        from .portable import resolve_version_file, short_version_hash
        resolved = resolve_version_file(self.folder, record["id"], record["checksum"])
        try:
            path = resolved.relative_to(self.folder).as_posix()
        except ValueError:
            path = f"versions/{record['id']}/{short_version_hash(record['checksum'])}.html"
        self.store.save_page(self.task_id, self.source.id, record, version_path=path, snapshot_version=self.version,
                             asset_refs=asset_refs)

    def save_article(self, record: dict, article: Tag, url: str) -> None:
        refs = self.assets.localize(article, url)
        self._check_cancelled()
        self.save(record, str(article).encode(), asset_refs=refs)

    def save(self, record: dict, encoded: bytes, *, asset_refs: list[str] | None = None) -> None:
        self._check_cancelled()
        from .portable import resolve_version_file, short_version_hash
        page_id = record["id"]
        checksum = hashlib.sha256(encoded).hexdigest()
        short_hash = short_version_hash(checksum)
        archive = resolve_version_file(self.folder, page_id, checksum)
        if not archive.is_file():
            publish(archive, encoded)
        target = self.folder / record["local_path"]
        if not matches_checksum(target, checksum, self._check_cancelled):
            # Do not replace a published snapshot until the whole import succeeds.
            if self.published.get(page_id) == record["local_path"]:
                record["local_path"] = f"pages/{page_id}-{short_hash}.html"
                target = self.folder / record["local_path"]
            publish(target, encoded)
        record["checksum"] = checksum
        self._save_record(record, asset_refs)

    def failed(self, record: dict, error: str) -> None:
        self.store.add_diagnostic(self.task_id, "error", "page_failed", error, {"url": record["original_url"]})
        if record["id"] not in self.published:
            self.store.save_page(self.task_id, self.source.id, record, "failed", error)

    def manifest(self, records: list[dict], attempt: int) -> dict:
        return {"sourceId": self.source.id, "sourceUrl": self.source.homepage,
                "importTaskId": self.task_id, "importAttempt": attempt,
                "importedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "pages": sorted(records, key=lambda item: item["order"])}

    def stage_manifest(self, manifest: dict):
        # Only the final rename needs the same lock as cancellation.
        return stage(self.manifest_path, json.dumps(manifest, ensure_ascii=False, indent=2).encode())

    def update_legacy_paths(self, records: list[dict]) -> None:
        # Readers and exports opened before publication may still use the stable URL.
        for record in records:
            stable_path = f"pages/{record['id']}.html"
            if record["local_path"] != stable_path and self.published.get(record["id"]) == stable_path:
                try:
                    publish(self.folder / stable_path, (self.folder / record["local_path"]).read_bytes())
                except OSError as exc:
                    self.store.add_diagnostic(self.task_id, "warning", "legacy_snapshot", str(exc))
