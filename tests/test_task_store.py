import tempfile
import unittest
from pathlib import Path

from server.models import ImportProgress, SourceConfig
from server.task_store import NoteConflict, TaskStore


class TaskStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = TaskStore(Path(self.tmp.name) / "test.sqlite")

    def tearDown(self):
        self.tmp.cleanup()

    def test_task_round_trip_uses_api_fields(self):
        task = ImportProgress("task-1", source_id="source-1", source={"id": "source-1"})
        self.store.save(task)
        loaded = self.store.get("task-1")
        self.assertEqual(loaded.source_id, "source-1")
        self.assertEqual(loaded.as_dict()["sourceId"], "source-1")

    def test_page_versions_increment_on_checksum_change(self):
        page = {"id": "page-1", "title": "A", "slug": "a", "page_type": "article", "original_url": "https://x/a", "local_path": "pages/a.html", "checksum": "one"}
        self.store.save_page("task-1", "source-1", page)
        self.store.save_page("task-2", "source-1", {**page, "checksum": "two"})
        versions = self.store.list_versions("source-1", "page-1")
        self.assertEqual([item["version"] for item in versions], [2, 1])

    def test_same_page_url_is_independent_across_sources(self):
        page = {"id": "shared", "original_url": "https://example.org/chapter", "local_path": "pages/shared.html"}
        for source in ("first", "second"):
            self.store.save_page(source, source, {**page, "checksum": source})
        for source in ("first", "second"):
            self.assertTrue(self.store.page_completed(source,"shared"))
            self.assertEqual([v["checksum"] for v in self.store.list_versions(source,"shared")], [source])

    def test_repeated_anchor_updates_same_note(self):
        anchor = {"start":0,"prefix":"","exact":"内容","suffix":"。"}
        note = {"id":"one","source_id":"book","page_id":"page","page_title":"标题",
                "quote":"内容","content":"a","created_at":"1","updated_at":"1","anchor":anchor}
        self.store.save_note(note)
        result = self.store.save_note({**note, "id":"two", "content":"b","created_at":"2"})
        self.assertEqual((result["id"],result["created_at"]),("one","1"))
        records = self.store.list_notes("book","page")
        self.assertEqual([(n["content"],n["anchor"]) for n in records],[("b",anchor)])

    def test_empty_library_remains_empty_after_restart(self):
        self.store.set_archived("d2l-zh",True)
        reopened = TaskStore(self.store.path)
        self.assertEqual(reopened.list_sources(),[])
        self.assertEqual(reopened.list_sources(archived=True)[0]["id"],"d2l-zh")
        reopened.set_archived("d2l-zh",False)
        self.assertEqual(len(reopened.list_sources()),1)

    def test_stale_note_editor_cannot_recreate_deleted_note(self):
        note = dict(id="1",source_id="book",page_id="page",page_title="章节",quote="文字",
                    content="笔记",created_at="1",updated_at="1")
        self.store.save_note(note)
        self.store.delete_note("1")
        with self.assertRaises(NoteConflict):
            self.store.save_note({**note, "previousUpdate":"1", "updated_at":"2"})
        self.assertEqual(self.store.list_notes("book","page"),[])

    def test_source_persistence_and_diagnostic(self):
        self.store.save_source(SourceConfig("source-1", "A", "https://example.com"))
        self.assertEqual(self.store.get_source("source-1")["name"], "A")
        self.store.add_diagnostic("task-1", "error", "test", "failed")
        self.assertEqual(self.store.list_diagnostics("task-1")[0]["code"], "test")


if __name__ == "__main__":
    unittest.main()
