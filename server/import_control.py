"""Cancellation shared by the HTTP and browser transports."""
import asyncio


class ImportInterrupted(RuntimeError):
    """Stop the entire import, including any outstanding asset work."""


class BrowserSessionError(ImportInterrupted):
    """A closed browser, missing dependency or login timeout needs user action."""


class PageSkipped(Exception):
    """User chose to skip a restricted page and continue importing the remaining catalog."""


async def cancellable(operation, check_cancelled):
    """Keep cancellation on the event loop that owns the network operation."""
    task = asyncio.create_task(operation)
    try:
        while not task.done():
            check_cancelled()
            await asyncio.wait({task}, timeout=0.1)
        check_cancelled()
        return task.result()
    finally:
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)
