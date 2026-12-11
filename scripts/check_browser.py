"""Smoke-test Chromium, article extraction and persistence without network access."""
import sys
import threading
from pathlib import Path
from tempfile import TemporaryDirectory


def main():
    try:
        from server.adapters import GenericHtmlAdapter
        from server.browser_session import BrowserSession
        from server.fetching import PageFetcher
        from server.models import SourceConfig
        from server.page_content import PageDocument
        from server.snapshots import PageSnapshots
        from server.task_store import TaskStore
    except ImportError as exc:
        sys.exit(f"导入服务缺少依赖（{exc.name}），请运行 python3 -m pip install -r server/requirements.txt")

    error = BrowserSession.dependency_error()
    if error:
        sys.exit(error)
    source = SourceConfig("check", "浏览器自检", "https://check.invalid/", importMode="browser", timeout=10)
    with TemporaryDirectory() as folder:
        root = Path(folder)
        store = TaskStore(root / "data/tasks.sqlite")
        adapter = GenericHtmlAdapter()
        with PageFetcher(source, store.path.parent, threading.Event(), lambda *_: None, preview=True) as fetcher:
            html = fetcher.browser.fetch_html(
                "data:text/html,<article><h1>Check</h1><p>browser-ready</p></article>", selector="article",
                article_only=True,
            )
            doc = PageDocument(html, source.homepage)
            page, = adapter.discover_document(doc, None)
            content = root / "content/check"
            snapshots = PageSnapshots(content, "check", store, fetcher, adapter)
            record = snapshots.record(0, page.url, page)
            snapshots.save_article(record, adapter.extract_document(doc), page.url)
            saved = store.completed_record("check", record["id"])
            if not saved or b"browser-ready" not in (content / saved["local_path"]).read_bytes():
                sys.exit("测试章节未能正确保存")
    print("导入服务依赖、Chromium 启动、正文提取与章节保存检查通过")


if __name__ == "__main__":
    try:
        main()
    except RuntimeError as exc:
        sys.exit(str(exc))
