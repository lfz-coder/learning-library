"""Library and source management routes."""
from urllib.parse import unquote, urlsplit

from .chapters import ChapterConflict
from .exporter import invalidate_source_frameworks_cache
from .import_queue import ImportConflict
from .models import SourceConfig


def _chapter_request(method, tail, data, store, chapters):
    source_id = tail[0]
    if not store.get_source(source_id) or store.is_archived(source_id):
        raise LookupError("资料源不存在或已移入回收站")
    if len(tail) == 4 and tail[3] == "state" and method in ("GET", "PUT"):
        return 200, chapters.reading_state(source_id, tail[2], data)
    if len(tail) == 2:
        if method == "GET":
            return 200, chapters.list(source_id)
        if method == "POST":
            res = chapters.change(source_id, None, "create", data)
            invalidate_source_frameworks_cache(source_id)
            return 201, res
    if len(tail) == 3:
        if method == "GET":
            return 200, chapters.body(source_id, tail[2])
        if method in ("PUT", "DELETE"):
            action = "update" if method == "PUT" else "delete"
            res = chapters.change(source_id, tail[2], action, data)
            invalidate_source_frameworks_cache(source_id)
            return 200, res
    if len(tail) == 4 and tail[3] == "restore" and method == "PUT":
        res = chapters.change(source_id, tail[2], "restore", {})
        invalidate_source_frameworks_cache(source_id)
        return 200, res


def _source_request(method, tail, handler, store, imports):
    if method == "GET" and tail == ["trash"]:
        return 200, store.list_sources(archived=True)
    if method == "PUT" and len(tail) == 2 and tail[1] == "restore":
        with imports.lock:
            store.set_archived(tail[0], False)
            invalidate_source_frameworks_cache(tail[0])
            return 200, store.get_source(tail[0])
    if method == "DELETE" and len(tail) == 1:
        imports.archive_source(tail[0])
        invalidate_source_frameworks_cache(tail[0])
        return 200, {"id": tail[0]}
    if (method == "POST" and not tail) or (method == "PUT" and len(tail) == 1):
        source = SourceConfig.from_dict(handler.read_json()["source"])
        if tail and tail[0] != source.id:
            raise LookupError("资料源不存在")
        imports.save_source(source, edit=bool(tail))
        invalidate_source_frameworks_cache(source.id)
        return (200 if tail else 201), source.as_dict()


def manage(handler, method, store, chapters, imports):
    """Never hold the import lock while waiting for a client to send or receive a body."""
    parts = [unquote(p) for p in urlsplit(handler.path).path.strip("/").split("/")]
    domain, tail = parts[:2], parts[2:]
    try:
        if domain == ["api", "library"] and len(tail) >= 2 and tail[1] == "chapters":
            data = handler.read_json() if method in ("POST", "PUT", "DELETE") else None
            with store.lock:
                response = _chapter_request(method, tail, data, store, chapters)
        elif domain == ["api", "sources"]:
            response = _source_request(method, tail, handler, store, imports)
        else:
            return False
    except (ChapterConflict, ImportConflict) as exc:
        response = 409, {"error": str(exc)}
    except (KeyError, TypeError, ValueError) as exc:
        response = 400, {"error": str(exc)}
    except LookupError as exc:
        response = 404, {"error": str(exc)}
    if response is None:
        return False
    handler.send_json(*response)
    return True
