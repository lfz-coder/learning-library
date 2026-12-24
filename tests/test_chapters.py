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
