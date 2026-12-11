"""Admit imports in order, skipping occupied profiles and paused logins."""
from __future__ import annotations

import threading
from dataclasses import dataclass, field
from pathlib import Path

from .models import ImportProgress, SourceConfig


@dataclass(eq=False)
class ImportJob:
    source: SourceConfig
    task: ImportProgress
    profile: Path | None
    cancel: threading.Event = field(default_factory=threading.Event)
    confirm: threading.Event = field(default_factory=threading.Event)
    skip: threading.Event = field(default_factory=threading.Event)


class ImportScheduler:
    def __init__(self, lock: threading.RLock, workers: int):
        # The queue uses the same lock to update the progress read by _claim.
        self._changed = threading.Condition(lock)
        self.workers = max(1, min(8, workers))
        self._pending: dict[str, ImportJob] = {}
        self._running: set[ImportJob] = set()

    def put(self, job: ImportJob) -> None:
        with self._changed:
            self._pending[job.task.task_id] = job
            self._changed.notify()

    def discard(self, task_id: str) -> None:
        with self._changed:
            self._pending.pop(task_id, None)

    def paused(self) -> None:
        with self._changed:
            self._changed.notify()

    def _claim(self) -> ImportJob | None:
        if not self._pending:
            return None
        # A single reserve thread can make progress while a user signs in.
        # Even if multiple jobs pause, the process has at most workers + 1 jobs.
        busy = sum(job.task.status != "waiting_login" for job in self._running)
        if busy >= self.workers or len(self._running) >= self.workers + 1:
            return None
        occupied = {job.profile for job in self._running if job.profile is not None}
        for task_id, job in self._pending.items():
            if job.profile not in occupied:
                del self._pending[task_id]
                self._running.add(job)
                return job
        return None

    def take(self) -> ImportJob:
        with self._changed:
            return self._changed.wait_for(self._claim)

    def finish(self, job: ImportJob) -> None:
        with self._changed:
            self._running.remove(job)
            self._changed.notify_all()
