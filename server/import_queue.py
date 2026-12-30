"""Coordinate imports, progress snapshots and previews for one library."""
from __future__ import annotations

import logging
import shutil
import shutil
import threading
import uuid
from contextlib import contextmanager
from dataclasses import replace
from datetime import datetime
from pathlib import Path

from .adapters import adapter_for
from .browser_session import BrowserSession
from .crawler import Crawler
from .fetching import browser_profile
from .import_control import BrowserSessionError
from .import_history import ImportHistory
from .import_scheduler import ImportJob, ImportScheduler
from .models import (
    ACTIVE_IMPORT_STATUSES,
    ImportProgress,
    SourceConfig,
    is_upload_source,
    resolve_preserved_source_origin,
)
from .snapshots import published_attempt
from .task_store import TaskStore, utc_now


class ImportConflict(RuntimeError):
    pass


class ImportQueue:
    def __init__(self, store: TaskStore, root: Path, *, workers: int = 2, manual_login: bool = False, on_mutation=None):
        self.store = store
        self.root = root
        self.manual_login = manual_login
        self.on_mutation = on_mutation
        self.lock = threading.RLock()
        self._work = ImportScheduler(self.lock, workers)
        self._active: dict[str, ImportJob] = {}
        self._external_active: set[str] = set()
        self._previews: dict[str, set[threading.Event]] = {}
        self._history = ImportHistory()
        self._workers: list[threading.Thread] = []

    def recover(self) -> None:
        """Run after binding the server port, before starting workers."""
        with self.lock:
            self.prune_expired()
            recovered = self.store.recover()
            for task in reversed(recovered):
                self._history.remember(task)
            for task in recovered:
                if task.status in ACTIVE_IMPORT_STATUSES:
                    self._recover(task)

    def _protected_task_ids(self) -> set[str]:
        return {job.task.task_id for job in self._active.values()}

    def prune_expired(
        self,
        *,
        retention_days: int | None = None,
        now: datetime | None = None,
    ) -> dict[str, int]:
        """Auto-expire finished import tasks and diagnostics older than retention_days."""
        with self.lock:
            protected = self._protected_task_ids()
            expired_tasks = self.store.prune_expired_tasks(
                retention_days=retention_days,
                now=now,
                protected_ids=protected,
            )
            for task_id in expired_tasks:
                self._history.discard(task_id)
            expired_diagnostics = self.store.prune_expired_diagnostics(
                retention_days=retention_days,
                now=now,
            )
            return {
                "prunedTasks": len(expired_tasks),
                "prunedDiagnostics": expired_diagnostics,
            }

    def clear_finished_history(self) -> dict[str, object]:
        """Manually clear finished import task history while preserving active tasks."""
        with self.lock:
            protected = self._protected_task_ids()
            removed_ids = self.store.clear_finished_tasks(protected_ids=protected)
            for task_id in removed_ids:
                self._history.discard(task_id)
            return {
                "cleared": len(removed_ids),
                "removedIds": removed_ids,
                "remaining": len(self._history),
            }

    def _remember(self, task: ImportProgress) -> None:
        self._history.remember(task)
        if task.status == "waiting_login":
            self._work.paused()

    def _save(self, task: ImportProgress) -> None:
        self.store.save(task)
        self._remember(task)

    def snapshot(self, etag: str | None = None, *, delta=False) -> tuple[str, list[dict] | dict | None]:
        with self.lock:
            self.prune_expired()
            return self._history.snapshot(etag, delta=delta)

    def get(self, task_id: str) -> dict:
        with self.lock:
            task = self._history.get(task_id)
            if task is None:
                raise LookupError("任务不存在")
            return task

    def track(self, task: ImportProgress) -> dict:
        """Persist and expose a task owned by another importer (file conversion)."""
        with self.lock:
            self._save(task)
            snapshot = self._history[task.task_id]
        if task.status == "succeeded" and self.on_mutation is not None:
            try:
                self.on_mutation("import_succeeded")
            except Exception:
                pass
        return snapshot

    def metrics(self) -> dict:
        with self.lock:
            self.prune_expired()
            queued = sum(job.task.status == "queued" for job in self._active.values())
            return {"queueDepth": queued, "tasks": len(self._history)}

    def acquire_source(self, source_id: str) -> None:
        with self.lock:
            if source_id in self._active or source_id in self._external_active:
                raise ImportConflict("该资料源正在导入或替换中，请等待完成后再试")
            self._external_active.add(source_id)

    def release_source(self, source_id: str) -> None:
        with self.lock:
            self._external_active.discard(source_id)

    def active(self, source_id: str) -> bool:
        with self.lock:
            return source_id in self._active or source_id in self._external_active

    def _cancel_previews(self, source_id: str) -> None:
        for event in self._previews.get(source_id, ()):
            event.set()

    def archive_source(self, source_id: str) -> None:
        with self.lock:
            if self.active(source_id):
                raise ImportConflict("请先取消或等待当前导入完成")
            self.store.set_archived(source_id, True)
            self._cancel_previews(source_id)

    def purge_source(self, source_id: str) -> dict:
        from .exporter import invalidate_source_frameworks_cache
        from .trash import dir_size, managed_profile_dir, source_content_dir, validate_safe_id

        validate_safe_id(source_id, "资料源 ID")
        content_dir = source_content_dir(self.root, source_id)
        if content_dir is None:
            raise ValueError("无效的资料源 ID")
        profile_dir = managed_profile_dir(self.store.path.parent, source_id)

        with self.lock:
            if self.active(source_id):
                raise ImportConflict("该资料源正在导入，无法彻底删除")
            self._cancel_previews(source_id)
            task_ids = self.store.purge_source_records(source_id)
            for task_id in task_ids:
                self._history.discard(task_id)

        freed_bytes = 0
        if content_dir.is_dir():
            freed_bytes += dir_size(content_dir)
            shutil.rmtree(content_dir, ignore_errors=True)
        if profile_dir is not None and profile_dir.is_dir():
            freed_bytes += dir_size(profile_dir)
            shutil.rmtree(profile_dir, ignore_errors=True)
        invalidate_source_frameworks_cache(source_id)
        return {"id": source_id, "freedBytes": freed_bytes}

    def save_source(self, source: SourceConfig, *, edit: bool) -> None:
        with self.lock:
            stored = self.store.get_source(source.id)
            if edit and not stored:
                raise LookupError("资料源不存在")
            if self.store.is_archived(source.id):
                raise ImportConflict("请先恢复已删除的资料源")
            active = self._active.get(source.id)
            if active:
                running = active.source
                edited = replace(
                    running,
                    name=source.name,
                    kind=source.kind,
                    description=source.description,
                    enabled=source.enabled,
                    sourceOrigin=resolve_preserved_source_origin(running.as_dict()),
                )
                if source != edited:
                    raise ImportConflict("导入过程中仅可修改资料源名称、类型和简介，请在任务结束后调整抓取设置")
            self.store.save_source(source)
            self._cancel_previews(source.id)

    @contextmanager
    def preview(self, source_id: str, event: threading.Event | None = None):
        with self.lock:
            if self.active(source_id):
                raise ImportConflict("正在导入，请在导入任务中查看进度")
            event = event or threading.Event()
            pending = self._previews.setdefault(source_id, set())
            self._cancel_previews(source_id)
            pending.add(event)
        try:
            yield event
        finally:
            with self.lock:
                pending.discard(event)
                if not pending:
                    del self._previews[source_id]

    def _recover(self, task: ImportProgress) -> None:
        if task.status == "cancelling":
            task.status, task.message = "cancelled", "已取消"
        elif isinstance(task.source, dict) and is_upload_source(task.source):
            # An upload is staged on disk, not archived, so a restart cannot resume it.
            task.status, task.message = "failed", "服务重启，请重新上传文件"
            task.error = "服务重启后无法继续文件转换"
            # Never remove an existing source (even with 0 chapters) when an in-place replacement was interrupted.
            if not task.is_replace:
                try:
                    removed = self.store.delete_empty_file_source(task.source_id, root=self.root)
                    if removed:
                        folder = self.root / task.source_id
                        if folder.exists() and not (folder / "manifest.json").is_file():
                            shutil.rmtree(folder, ignore_errors=True)
                except Exception:
                    pass
        else:
            try:
                source = SourceConfig.from_dict(task.source)
                if source.id != task.source_id or not source.homepage:
                    raise ValueError("任务历史记录不完整")
                if self.store.is_archived(source.id) or source.id in self._active:
                    raise ValueError("资料源已归档或已有更新的导入任务")
                if published_attempt(self.root / source.id, task):
                    # Publication succeeded; only the terminal SQLite update was interrupted.
                    task.status, task.progress, task.message = "succeeded", 100, "导入完成"
                    task.error, task.finished_at = None, utc_now()
                    self._save(task)
                    self.store._notify_search("rebuild_source", source.id)
                    return
                task.attempt += 1
                task.progress = min(task.progress, 99)
                if task.status == "waiting_login":
                    task.resume_browser = True
                self._enqueue(source, task, "服务重启后恢复队列")
                return
            except (TypeError, ValueError, OSError, BrowserSessionError) as exc:
                task.status, task.message, task.error = "needs_reimport", "需要重新导入", str(exc)
        task.finished_at = utc_now()
        self._save(task)

    def _enqueue(self, source: SourceConfig, task: ImportProgress, message: str) -> dict:
        profile = None if source.importMode == "direct" else browser_profile(source, self.store.path.parent)
        job = ImportJob(source, task, profile)
        task.status, task.message = "queued", message
        task.started_at = task.finished_at = task.error = None
        task.source = source.as_dict()
        self._save(task)
        self._active[source.id] = job
        self._cancel_previews(source.id)
        self._work.put(job)
        return self._history[task.task_id]

    def _source(self, source: SourceConfig) -> SourceConfig:
        if self.store.is_archived(source.id):
            raise ImportConflict("资料源已移入回收站，请先恢复资料源")
        stored = self.store.get_source(source.id)
        if stored:
            source = SourceConfig.from_dict(stored)
        if not source.homepage:
            raise ValueError("请设置在线地址后再导入")
        return source

    def start(self, source: SourceConfig, task_id: str | None = None) -> dict:
        if task_id is not None and (not isinstance(task_id, str) or not task_id.strip()):
            raise ValueError("任务 ID 必须是非空字符串")
        return self._submit(task_id or f"task-{uuid.uuid4()}", source)

    def retry(self, task_id: str) -> dict:
        return self._submit(task_id, None)

    def _retry_task(self, task_id: str) -> tuple[SourceConfig, ImportProgress]:
        task = self.store.get(task_id)
        if task is None:
            raise LookupError("任务不存在")
        if self.active(task.source_id):
            raise ImportConflict("此资料源已有导入任务")
        if isinstance(task.source, dict) and is_upload_source(task.source):
            raise ImportConflict("文件导入任务请重新上传文件")
        if task.status not in {"needs_reimport", "failed", "cancelled"}:
            raise ImportConflict("只有失败或已取消的任务可以重试")
        original = SourceConfig.from_dict(task.source)
        source = self._source(original)
        if source.id != task.source_id or (source.homepage, source.adapter, source.crawlPattern) != (
            original.homepage, original.adapter, original.crawlPattern
        ):
            raise ImportConflict("资料源地址或解析规则已改变，请开始新的导入")
        if (source.importMode, source.browserProfile, source.proxy) != (
            original.importMode, original.browserProfile, original.proxy
        ):
            task.resume_browser = False
        task.progress = 0
        task.attempt += 1
        return source, task

    def _submit(self, task_id: str, new_source: SourceConfig | None) -> dict:
        checked_browser = False
        while True:
            with self.lock:
                if new_source is None:
                    source, task = self._retry_task(task_id)
                    message = "等待重新导入"
                else:
                    existing = self._history.get(task_id)
                    if existing:
                        if existing["sourceId"] != new_source.id:
                            raise ImportConflict("任务 ID 已由其他资料源使用")
                        return existing
                    if new_source.id in self._active:
                        return self._history[self._active[new_source.id].task.task_id]
                    if new_source.id in self._external_active:
                        raise ImportConflict("此资料源正在进行本地文件导入或替换")
                    source = self._source(new_source)
                    task = ImportProgress(task_id, source.id)
                    message = "等待导入队列"
                if checked_browser or not source.starts_in_browser(resume_browser=task.resume_browser):
                    if new_source is not None and not self.store.get_source(source.id):
                        self.store.save_source(source)
                    return self._enqueue(source, task, message)

            # Playwright may start a driver. Keep cancellation and progress available
            # and recheck the source and task after reacquiring the queue lock.
            error = BrowserSession.dependency_error()
            if error:
                raise BrowserSessionError(error)
            checked_browser = True

    def cancel(self, task_id: str) -> dict:
        with self.lock:
            snapshot = self.get(task_id)
            active = self._active.get(snapshot["sourceId"])
            if not active or active.task.task_id != task_id:
                return snapshot
            task, event = active.task, active.cancel
            if event.is_set() or task.progress >= 100:
                return snapshot
            queued = task.status == "queued"
            if queued:
                task.status, task.message, task.finished_at = "cancelled", "已取消", utc_now()
            else:
                task.status, task.message = "cancelling", "正在取消导入并关闭浏览器"
            self._save(task)
            event.set()
            if queued:
                self._work.discard(task_id)
                del self._active[task.source_id]
            return self._history[task_id]

    def confirm_login(self, task_id: str) -> dict:
        with self.lock:
            snapshot = self.get(task_id)
            active = self._active.get(snapshot["sourceId"])
            if not active or active.task.task_id != task_id:
                return snapshot
            if active.task.status == "waiting_login":
                active.task.message = "正在确认登录状态并重新检查原文…"
                self._save(active.task)
                active.confirm.set()
            return self._history[task_id]

    def skip_page(self, task_id: str) -> dict:
        with self.lock:
            snapshot = self.get(task_id)
            active = self._active.get(snapshot["sourceId"])
            if not active or active.task.task_id != task_id:
                return snapshot
            if active.task.status == "waiting_login":
                active.task.message = "正在跳过当前受限页面并继续后续章节…"
                self._save(active.task)
                active.skip.set()
            return self._history[task_id]

    def fallback_quality(self, task_id: str) -> dict:
        with self.lock:
            snapshot = self.get(task_id)
            active = self._active.get(snapshot["sourceId"])
            if not active or active.task.task_id != task_id:
                return snapshot
            if active.task.status == "waiting_login":
                active.task.message = "正在切换为当前最高可用画质继续导入…"
                active.task.action_hint = None
                self._save(active.task)
                active.skip.set()
            return self._history[task_id]

    def delete(self, task_id: str) -> dict:
        with self.lock:
            if self.get(task_id)["status"] in ACTIVE_IMPORT_STATUSES:
                raise ImportConflict("任务结束后可以删除记录")
            self.store.delete_history(task_id)
            self._history.delete(task_id)
            return {"id": task_id}

    def _run(self, job: ImportJob) -> None:
        source, task, event = job.source, job.task, job.cancel
        with self.lock:
            if event.is_set():
                return  # A queued job may already have been cancelled and retried.
            task.status, task.message, task.started_at = "running", "正在抓取资料源", utc_now()
            self._save(task)
        failure = None
        try:
            crawler = Crawler(source, self.root, task, event, self.store,
                              progress_lock=self.lock, on_progress=self._remember,
                              confirm_event=job.confirm if self.manual_login else None,
                              skip_event=job.skip)
            crawler.run(adapter_for(source.homepage, source.crawlPattern, source.adapter))
        except Exception as exc:
            failure = str(exc) or type(exc).__name__
        succeeded = False
        with self.lock:
            if event.is_set():
                task.status, task.message = "cancelled", "已取消"
            elif failure is not None:
                task.status, task.message, task.error = "needs_reimport", "导入失败，需要重新导入", failure
                self.store.add_diagnostic(task.task_id, "error", "import_failed", failure, {"sourceId": source.id})
            else:
                task.status, task.progress, task.message = "succeeded", 100, "导入完成"
                succeeded = True
            task.finished_at = utc_now()
            task.action_hint = None
            self._save(task)
            del self._active[source.id]
        if succeeded:
            self.store._notify_search("rebuild_source", source.id)
            if self.on_mutation is not None:
                try:
                    self.on_mutation("import_succeeded")
                except Exception:
                    pass

    def run_next(self) -> None:
        job = self._work.take()
        task = job.task
        try:
            self._run(job)
        except Exception as exc:
            logging.exception("Failed to update import task %s", task.task_id)
            with self.lock:
                if self._active.get(job.source.id) is job:
                    del self._active[job.source.id]
                    task.status, task.message = "needs_reimport", "保存导入任务失败，请重试"
                    task.error, task.finished_at = str(exc), utc_now()
                    try:
                        self._save(task)
                    except Exception:
                        self._remember(task)
                        logging.exception("Could not persist failed task %s", task.task_id)
        finally:
            self._work.finish(job)

    def worker(self) -> None:
        while True:
            self.run_next()

    def start_workers(self) -> None:
        for number in range(self._work.workers + 1):
            thread = threading.Thread(target=self.worker, name=f"import-worker-{number + 1}", daemon=True)
            self._workers.append(thread)
            thread.start()

    def shutdown(self, timeout: float = 8.0) -> None:
        """Cancel active imports/previews, wait briefly for cleanup, then force-close lingering browsers."""
        import time

        with self.lock:
            for events in self._previews.values():
                for ev in events:
                    ev.set()
            active_jobs = list(self._active.values())
            for job in active_jobs:
                job.cancel.set()

        deadline = time.monotonic() + max(0.0, timeout)
        while time.monotonic() < deadline:
            with self.lock:
                if not self._active:
                    break
            time.sleep(0.1)

        BrowserSession.close_all_active()
