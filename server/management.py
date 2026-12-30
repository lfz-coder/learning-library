"""Library and source management routes."""
from urllib.parse import unquote, urlsplit

from .chapters import ChapterConflict
from .exporter import invalidate_source_frameworks_cache
from .import_queue import ImportConflict
from .models import SourceConfig
from .trash import empty_trash, list_source_trash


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
    if len(tail) == 3 and tail[2] == "reorder" and method == "PUT":
        res = chapters.reorder(
            source_id,
            data.get("pageId"),
            data.get("parentId"),
            data.get("siblingIds"),
        )
        invalidate_source_frameworks_cache(source_id)
        return 200, res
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
    if len(tail) == 4 and tail[3] == "purge" and method == "DELETE":
        return 200, chapters.purge(source_id, tail[2])
    if len(tail) == 4 and tail[3] == "history" and method == "GET":
        return 200, chapters.list_history(source_id, tail[2])
    if len(tail) == 4 and tail[3] == "history" and method == "DELETE":
        return 200, chapters.clear_history(source_id, tail[2])
    if len(tail) == 5 and tail[3] == "history" and method == "GET":
        try:
            history_id = int(tail[4])
        except ValueError as exc:
            raise ValueError("无效的历史版本 ID") from exc
        return 200, chapters.get_history_entry(source_id, tail[2], history_id)
    if len(tail) == 5 and tail[3] == "history" and method == "DELETE":
        try:
            history_id = int(tail[4])
        except ValueError as exc:
            raise ValueError("无效的历史版本 ID") from exc
        return 200, chapters.delete_history_entry(source_id, tail[2], history_id)
    if len(tail) == 6 and tail[3] == "history" and tail[5] == "restore" and method == "POST":
        try:
            history_id = int(tail[4])
        except ValueError as exc:
            raise ValueError("无效的历史版本 ID") from exc
        expected_rev = None
        if isinstance(data, dict) and "revision" in data and data["revision"] is not None:
            if isinstance(data["revision"], bool) or not isinstance(data["revision"], int):
                raise ValueError("revision 应为整数")
            expected_rev = data["revision"]
        return 200, chapters.restore_history(source_id, tail[2], history_id, expected_revision=expected_rev)


def _has_local_copy(root, source_id: str) -> bool:
    if (root / source_id / "manifest.json").is_file():
        return True
    return source_id == "d2l-zh" and (root / "d2l" / "manifest.json").is_file()


def _source_group_request(method, tail, handler, store):
    if method == "GET" and not tail:
        return 200, store.list_source_groups()
    if method == "POST" and not tail:
        data = handler.read_json()
        return 201, store.create_source_group(data.get("name"))
    if method == "PUT" and len(tail) == 1:
        data = handler.read_json()
        if "name" not in data and "sortOrder" not in data:
            raise ValueError("请提供要修改的书架名称或排序")
        return 200, store.update_source_group(
            tail[0],
            name=data.get("name") if "name" in data else None,
            sort_order=data.get("sortOrder") if "sortOrder" in data else None,
        )
    if method == "DELETE" and len(tail) == 1:
        return 200, store.delete_source_group(tail[0])


def _source_request(method, tail, handler, store, imports, trash_cleaner=None):
    if method == "GET" and tail == ["trash"]:
        if trash_cleaner is not None:
            trash_cleaner.run_once(force=False, min_interval=3600.0)
        return 200, list_source_trash(store, imports.root, store.path.parent)
    if method == "PUT" and len(tail) == 2 and tail[1] == "pin":
        data = handler.read_json()
        if "pinned" not in data:
            raise ValueError("请提供 pinned 参数")
        updated = store.set_source_pinned(tail[0], data["pinned"])
        return 200, {**updated, "imported": _has_local_copy(imports.root, tail[0])}
    if method == "PUT" and len(tail) == 2 and tail[1] == "group":
        data = handler.read_json()
        if "groupId" not in data:
            raise ValueError("请提供 groupId 参数")
        updated = store.set_source_group(tail[0], data["groupId"])
        return 200, {**updated, "imported": _has_local_copy(imports.root, tail[0])}
    if method == "DELETE" and len(tail) == 2 and tail[1] == "purge":
        return 200, imports.purge_source(tail[0])
    if method == "PUT" and len(tail) == 2 and tail[1] == "restore":
        with imports.lock:
            store.set_archived(tail[0], False)
            invalidate_source_frameworks_cache(tail[0])
            restored = store.get_source(tail[0])
            return 200, {**restored, "imported": _has_local_copy(imports.root, tail[0])} if restored else None
    if method == "DELETE" and len(tail) == 1:
        imports.archive_source(tail[0])
        invalidate_source_frameworks_cache(tail[0])
        return 200, {"id": tail[0]}
    if (method == "POST" and not tail) or (method == "PUT" and len(tail) == 1):
        raw_source = handler.read_json()["source"]
        if isinstance(raw_source, dict):
            from .models import resolve_preserved_source_origin
            raw_source = dict(raw_source)
            if tail:
                existing_source = store.get_source(tail[0])
                raw_source["sourceOrigin"] = resolve_preserved_source_origin(existing_source)
            else:
                raw_source["sourceOrigin"] = ""
        source = SourceConfig.from_dict(raw_source)
        if tail and tail[0] != source.id:
            raise LookupError("资料源不存在")
        target_group_id: str | None = None
        should_pin = False
        if not tail and isinstance(raw_source, dict):
            if "groupId" in raw_source and raw_source.get("groupId") is not None:
                raw_gid = raw_source.get("groupId")
                if not isinstance(raw_gid, str):
                    raise ValueError("书架 ID 应为文本或空")
                target_group_id = raw_gid.strip() or None
                if target_group_id is not None and not store.get_source_group(target_group_id):
                    raise LookupError("目标书架不存在")
            if "pinned" in raw_source and raw_source.get("pinned") is not None:
                if not isinstance(raw_source.get("pinned"), bool):
                    raise ValueError("pinned 参数应为布尔值")
                should_pin = raw_source.get("pinned") is True
        imports.save_source(source, edit=bool(tail))
        if not tail:
            if target_group_id is not None:
                store.set_source_group(source.id, target_group_id)
            if should_pin:
                store.set_source_pinned(source.id, True)
        invalidate_source_frameworks_cache(source.id)
        saved = store.get_source(source.id) or source.as_dict()
        return (200 if tail else 201), {**saved, "imported": _has_local_copy(imports.root, source.id)}


def _trash_request(method, tail, handler, store, chapters, imports):
    if (method == "DELETE" and not tail) or (method == "POST" and tail == ["empty"]):
        data = handler.read_json()
        source_id = data.get("sourceId")
        if source_id is not None and not isinstance(source_id, str):
            raise ValueError("资料源 ID 应为文本")
        return 200, empty_trash(store, chapters, imports, source_id=(source_id or "").strip() or None)


def manage(handler, method, store, chapters, imports, trash_cleaner=None, on_mutation=None):
    """Never hold the import lock while waiting for a client to send or receive a body."""
    parts = [unquote(p) for p in urlsplit(handler.path).path.strip("/").split("/")]
    domain, tail = parts[:2], parts[2:]
    try:
        if domain == ["api", "library"] and len(tail) >= 2 and tail[1] == "chapters":
            data = handler.read_json() if method in ("POST", "PUT", "DELETE") else None
            with store.lock:
                response = _chapter_request(method, tail, data, store, chapters)
        elif domain == ["api", "sources"]:
            response = _source_request(method, tail, handler, store, imports, trash_cleaner=trash_cleaner)
        elif domain == ["api", "source-groups"]:
            response = _source_group_request(method, tail, handler, store)
        elif domain == ["api", "trash"]:
            response = _trash_request(method, tail, handler, store, chapters, imports)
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
    status_code, payload = response
    if on_mutation is not None and method in ("POST", "PUT", "DELETE") and 200 <= status_code < 300:
        mutation_reason: str | None = f"{method} /{'/'.join(domain)}"
        if domain == ["api", "library"] and len(tail) >= 4 and tail[1] == "chapters" and tail[3] == "history" and method == "DELETE":
            if len(tail) == 5:
                mutation_reason = "delete_chapter_history"
            elif len(tail) == 4:
                deleted_count = int(payload.get("deletedCount") or 0) if isinstance(payload, dict) else 0
                mutation_reason = "clear_chapter_history" if deleted_count > 0 else None
        if mutation_reason:
            try:
                on_mutation(mutation_reason)
            except Exception:
                pass
    handler.send_json(*response)
    return True
