"""Newest-first task summaries and bounded change tracking for polling clients."""
from __future__ import annotations

import uuid
from collections import deque
from itertools import islice

from .models import ImportProgress


class ImportHistory:
    """All reads and writes run under the owning queue's lock."""

    def __init__(self):
        self._tasks: dict[str, dict] = {}
        self._epoch = uuid.uuid4().hex
        self._revision = 0
        # Only remember IDs. Repeated progress reports need just one current summary.
        self._changes: deque[str] = deque(maxlen=512)

    def __len__(self):
        return len(self._tasks)

    def get(self, task_id: str) -> dict | None:
        return self._tasks.get(task_id)

    def __getitem__(self, task_id: str) -> dict:
        return self._tasks[task_id]

    def remember(self, task: ImportProgress) -> None:
        self._tasks.pop(task.task_id, None)
        self._tasks[task.task_id] = task.summary()
        self._changed(task.task_id)

    def delete(self, task_id: str) -> None:
        del self._tasks[task_id]
        self._changed(task_id)

    def discard(self, task_id: str) -> None:
        if task_id in self._tasks:
            del self._tasks[task_id]
            self._changed(task_id)

    def _changed(self, task_id: str):
        self._revision += 1
        self._changes.append(task_id)

    def _since(self, etag: str) -> int | None:
        prefix = f'"{self._epoch}-'
        if not etag.startswith(prefix) or not etag.endswith('"'):
            return None
        revision = etag[len(prefix):-1]
        if not revision.isdecimal() or len(revision) > 20:
            return None
        count = self._revision - int(revision)
        if 0 < count <= len(self._changes):
            return count

    def snapshot(self, etag: str | None, *, delta: bool) -> tuple[str, list[dict] | dict | None]:
        current = f'"{self._epoch}-{self._revision}"'
        if etag == current:
            return current, None
        if delta and etag:
            count = self._since(etag)
            if count is not None:
                changed = dict.fromkeys(islice(reversed(self._changes), count))
                return current, {
                    "updated": [self._tasks[key] for key in changed if key in self._tasks],
                    "removed": [key for key in changed if key not in self._tasks],
                }
        return current, list(reversed(self._tasks.values()))
