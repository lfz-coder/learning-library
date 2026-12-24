import json
import tempfile
import unittest
from pathlib import Path

from server.chapters import Chapters
from server.task_store import TaskStore


class ChapterTests(unittest.TestCase):
    def test_import_refresh_preserves_personal_edits_and_deleted_pages(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            source=root/'book'
            source.mkdir()
            manifest=source/'manifest.json'
            originals=[{"id":"a","title":"第一章"},{"id":"b","title":"第二章","parent_id":"a"}]
            manifest.write_text(json.dumps({"pages":originals}))
            store=TaskStore(root/'library.db')
            chapters=Chapters(store,root)
            chapters.change("book","b","update",{"title":"我的章节","body":"自己编辑的内容"})
            chapters.change("book","a","delete",{})
            manifest.write_text(json.dumps({"pages":[*originals,{"id":"c","title":"新增原文"}]}))
            reopened=Chapters(TaskStore(root/'library.db'),root)
            pages=reopened.list("book")
            self.assertEqual([p["title"] for p in pages["pages"]],["我的章节","新增原文"])
            self.assertIsNone(pages["pages"][0]["parentId"])
            self.assertEqual(pages["trash"][0]["id"],"a")
            self.assertEqual(reopened.body("book","b")["body"],"自己编辑的内容")
            reopened.change("book","a","restore",{})
            self.assertEqual(reopened.list("book")["pages"][1]["parentId"],"a")
            with self.assertRaises(ValueError):
                reopened.change("book","a","update",{"parentId":"b"})

    def test_insert_before_stable_id_keeps_original_siblings(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'book').mkdir()
            (root / 'book/manifest.json').write_text(json.dumps({
                'pages': [{'id': 'a', 'title': 'A'}, {'id': 'b', 'title': 'B'}]
            }))
            chapters = Chapters(TaskStore(root / 'library.db'), root)
            created = chapters.change('book', None, 'create', {'title': 'C', 'beforeId': 'b'})
            self.assertEqual([p['id'] for p in chapters.list('book')['pages']], ['a', created['id'], 'b'])

    def test_chapter_order_http_handles_query_string_and_validation(self):
        import io
        from unittest import mock
        import server.import_server as srv

        with tempfile.TemporaryDirectory() as tmp:
            from server.models import SourceConfig
            store = TaskStore(Path(tmp) / 'library.db')
            store.save_source(SourceConfig.from_dict({'id': 'book-q', 'name': '测试书', 'kind': 'book', 'homepage': '', 'enabled': True}))

            def call(method: str, path: str, body: dict | None = None):
                responses: list[tuple[int, dict]] = []
                h = srv.Handler.__new__(srv.Handler)
                h.path = path
                raw = json.dumps(body).encode('utf-8') if body is not None else b''
                h.headers = {'content-length': str(len(raw))}
                h.rfile = io.BytesIO(raw)
                h.send_json = lambda code, payload: responses.append((code, payload))
                if method == 'GET':
                    h.do_GET()
                else:
                    h.do_PUT()
                return responses[0]

            with mock.patch.object(srv, 'STORE', store):
                self.assertEqual(call('GET', '/api/chapter-order/book-q?t=1'), (200, {'descending': False}))
                self.assertEqual(call('PUT', '/api/chapter-order/book-q/?t=2', {'descending': True}), (200, {'descending': True}))
                self.assertEqual(call('GET', '/api/chapter-order/book-q?cache=0'), (200, {'descending': True}))
                self.assertEqual(call('PUT', '/api/chapter-order/book-q', {'descending': 'true'})[0], 400)
                self.assertEqual(call('GET', '/api/chapter-order/missing?t=1')[0], 404)
