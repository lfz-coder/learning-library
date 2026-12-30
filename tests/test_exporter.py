import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from unittest import mock

from server.chapters import Chapters
from server.exporter import (export_chapter_markdown, export_source_markdown, export_source_zip,
                              html_to_markdown, invalidate_source_frameworks_cache,
                              resolve_local_asset, source_frameworks)
from server.models import SourceConfig
from server.task_store import TaskStore


class ExporterTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.content = self.root / "content"
        self.chapters = Chapters(self.store, self.content)

        self.store.save_source(SourceConfig(
            id="ml-book",
            name="机器学习笔记",
            kind="book",
            homepage="",
            description="离线知识库测试",
        ))
        src_dir = self.content / "ml-book"
        (src_dir / "pages").mkdir(parents=True)
        (src_dir / "assets").mkdir(parents=True)
        (src_dir / "assets" / "curve.png").write_bytes(b"\x89PNG\r\n\x1a\nfake")
        (src_dir / "pages" / "ch1.html").write_text(
            '<h1>第一章 导论</h1><p>误差上界 <span class="math inline" data-tex="\\sigma/\\sqrt{n}">\\(\\sigma/\\sqrt{n}\\)</span></p>'
            '<pre><code class="language-python">import torch\nx = torch.ones(2)\n</code></pre>'
            '<figure><img src="/content/ml-book/assets/curve.png" alt="损失曲线" /><figcaption>训练曲线</figcaption></figure>',
            encoding="utf-8",
        )
        (src_dir / "pages" / "ch1_1.html").write_text(
            '<h2>1.1 梯度下降</h2><p>核心更新规则。</p>',
            encoding="utf-8",
        )
        (src_dir / "manifest.json").write_text(
            json.dumps({
                "pages": [
                    {"id": "ch1", "title": "第一章 导论", "order": 0, "parentId": None, "localPath": "pages/ch1.html"},
                    {"id": "ch1_1", "title": "1.1 梯度下降", "order": 1, "parentId": "ch1", "localPath": "pages/ch1_1.html"},
                ]
            }, ensure_ascii=False),
            encoding="utf-8",
        )
        self.chapters.reading_state("ml-book", "ch1", {"note": "重点理解 $\\sqrt{n}$ 的收敛阶", "progress": 80})
        self.store.save_note({
            "id": "n1",
            "source_id": "ml-book",
            "page_id": "ch1",
            "page_title": "第一章 导论",
            "quote": "误差上界",
            "content": "来自 Hoeffding 不等式",
            "anchor": {"start": 0, "exact": "误差上界", "prefix": "", "suffix": ""},
            "created_at": "2026-12-07T00:00:00Z",
            "updated_at": "2026-12-07T00:00:00Z",
        })

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_html_math_delimiters_and_embedded_math_sources(self) -> None:
        self.assertEqual(html_to_markdown(r"<p>inline \(x+1\)</p>"), "inline $x+1$")
        self.assertEqual(html_to_markdown(r"<p>display \[x^2\]</p>"), "display $$\nx^2\n$$")
        self.assertEqual(html_to_markdown("<p>$$x^2$$</p>"), "$$x^2$$")
        self.assertEqual(html_to_markdown(r'<span class="katex" data-tex="\frac{1}{2}"></span>'), r"$\frac{1}{2}$")
        self.assertEqual(html_to_markdown(r'<math><annotation encoding="application/x-tex">\mathbb{R}</annotation></math>'), r"$\mathbb{R}$")
        self.assertEqual(html_to_markdown(r'<script type="math/tex">\alpha</script>'), r"$\alpha$")
        self.assertEqual(html_to_markdown(r'<script type="math/tex; mode=display">\tag{1} x=1</script>'), "$$\n" + r"\tag{1} x=1" + "\n$$")

    def test_math_is_not_converted_in_code_or_plain_text(self) -> None:
        source = r'<p>$100 and \$100 and C:\tmp</p><pre><code>\(x\) $100</code></pre>'
        expected = r"$100 and \$100 and C:\tmp" + "\n\n```\n" + r"\(x\) $100" + "\n```"
        self.assertEqual(html_to_markdown(source), expected)

    def test_html_table_br_preserved_and_roundtrip(self) -> None:
        from server.mcp_server import render_markdown_to_html

        md_src = "| 列1 | 列2 |\n| --- | --- |\n| 第一行<br>第二行 | A \\| B<br>C |"
        html = render_markdown_to_html(md_src)
        self.assertIn("<td>第一行<br />第二行</td>", html)
        self.assertIn("<td>A | B<br />C</td>", html)
        md_out = html_to_markdown(html)
        self.assertEqual(md_out, "| 列1 | 列2 |\n| --- | --- |\n| 第一行<br>第二行 | A \\| B<br>C |")

    def test_export_chapter_markdown(self) -> None:
        filename, md = export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")
        self.assertTrue(filename.endswith(".md"))
        self.assertIn("progress: 80%", md)
        self.assertIn("$\\sigma/\\sqrt{n}$", md)
        self.assertIn("```python\nimport torch", md)
        self.assertIn("## 我的学习笔记", md)
        self.assertIn("## 原文便利贴", md)
        self.assertIn("Hoeffding 不等式", md)

    def test_export_source_zip_preserves_hierarchy_assets_and_notes(self) -> None:
        filename, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        self.assertEqual(filename, "机器学习笔记.zip")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("README.md", names)
            self.assertIn("NOTES.md", names)
            self.assertIn("assets/curve.png", names)
            self.assertIn("01-第一章 导论/README.md", names)
            self.assertIn("01-第一章 导论/01-1.1 梯度下降.md", names)
            ch1_md = zf.read("01-第一章 导论/README.md").decode("utf-8")
            self.assertIn("![损失曲线](../assets/curve.png)", ch1_md)
            self.assertIn("$\\sigma/\\sqrt{n}$", ch1_md)

    def test_export_source_combined_markdown(self) -> None:
        filename, md = export_source_markdown(self.store, self.chapters, "ml-book")
        self.assertEqual(filename, "机器学习笔记.md")
        self.assertIn("## 目录", md)
        self.assertIn("第一章 导论", md)
        self.assertIn("1.1 梯度下降", md)

    def test_single_file_markdown_inlines_local_images_and_preserves_remote(self) -> None:
        filename, md = export_source_markdown(self.store, self.chapters, "ml-book")
        self.assertTrue(filename.endswith(".md"))
        self.assertIn("data:image/png;base64," + __import__("base64").b64encode(b"\x89PNG\r\n\x1a\nfake").decode(), md)
        self.assertNotIn("/content/ml-book/", md)
        self.assertNotIn("../assets/", md)
        page = self.content / "ml-book" / "pages" / "ch1.html"
        page.write_text('<p><img src="https://example.com/remote.svg"></p>', encoding="utf-8")
        _, chapter_md = export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")
        self.assertIn("https://example.com/remote.svg", chapter_md)

    def test_single_file_markdown_reports_missing_local_image(self) -> None:
        page = self.content / "ml-book" / "pages" / "ch1.html"
        page.write_text('<p><img src="../assets/missing.svg"></p>', encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "file_asset_missing: ../assets/missing.svg"):
            export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")

    def test_markdown_chapter_images_are_bundled_and_relinked(self) -> None:
        body = ('<div class="personal-markdown" data-markdown="# 第一章 导论&#10;&#10;'
                '![损失曲线](/content/ml-book/assets/curve.png)">'
                '<h1>第一章 导论</h1><p><img src="/content/ml-book/assets/curve.png" alt="损失曲线"></p></div>')
        with self.store.lock, self.store.db() as conn:
            conn.execute(
                "INSERT INTO chapter_edits(source_id,id,title,parent_id,body,deleted,revision,sort_order)"
                " VALUES(?,?,?,?,?,0,1,NULL)",
                ("ml-book", "ch1", "第一章 导论", None, body),
            )
        _, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            self.assertIn("assets/curve.png", zf.namelist())
            ch1_md = zf.read("01-第一章 导论/README.md").decode("utf-8")
        self.assertIn("![损失曲线](../assets/curve.png)", ch1_md)

    def test_source_relative_asset_urls_still_resolve(self) -> None:
        page = {"localPath": "pages/ch1.html", "snapshotFolder": "ml-book"}
        self.assertIsNotNone(resolve_local_asset(self.chapters, "ml-book", page, "assets/curve.png"))
        self.assertIsNotNone(resolve_local_asset(self.chapters, "ml-book", page, "../assets/curve.png"))
        self.assertIsNone(resolve_local_asset(self.chapters, "ml-book", page, "assets/missing.png"))

    def test_source_frameworks_caches_and_invalidates_on_edit(self) -> None:
        invalidate_source_frameworks_cache("ml-book")
        with mock.patch("server.exporter.detect_frameworks", wraps=__import__("server.framework_scope", fromlist=["detect_frameworks"]).detect_frameworks) as spy:
            self.assertEqual(source_frameworks(self.store, self.chapters, "ml-book"), [])
            first_calls = spy.call_count
            self.assertGreaterEqual(first_calls, 2)
            # Second call hits cache without re-scanning pages
            self.assertEqual(source_frameworks(self.store, self.chapters, "ml-book"), [])
            self.assertEqual(spy.call_count, first_calls)

        # Editing a chapter to include multi-framework tabs automatically invalidates the cache
        tabbed = (
            '<div class="panel-tabset"><div role="tablist">'
            '<button role="tab" aria-controls="pt">PyTorch</button>'
            '<button role="tab" aria-controls="tf">TensorFlow</button>'
            '</div><div id="pt"><p>a</p></div><div id="tf"><p>b</p></div></div>'
        )
        self.chapters.change("ml-book", "ch1", "update", {"title": "第一章 导论", "body": tabbed})
        self.assertEqual(source_frameworks(self.store, self.chapters, "ml-book"), ["PyTorch", "TensorFlow"])
        invalidate_source_frameworks_cache("ml-book")

    def test_export_includes_learning_plan_and_bundles_media_images(self) -> None:
        from server.exporter import materialize_chapter

        media_dir = self.content / "_media"
        media_dir.mkdir(parents=True, exist_ok=True)
        plan_png = b"\x89PNG\r\n\x1a\nplan-evidence-bytes"
        note_png = b"\x89PNG\r\n\x1a\nnote-image-bytes"
        (media_dir / "plan-shot.png").write_bytes(plan_png)
        (media_dir / "note-shot.png").write_bytes(note_png)

        self.chapters.reading_state(
            "ml-book",
            "ch1",
            {
                "note": "章节总览\n\n![笔记截图](/content/_media/note-shot.png)",
                "plan": [
                    {
                        "id": "p-core",
                        "title": "推导反向传播",
                        "priority": "core",
                        "done": True,
                        "completedAt": "2026-12-20T10:30:00+00:00",
                        "note": "链式法则已手推完成",
                        "evidence": [
                            {"kind": "image", "url": "/content/_media/plan-shot.png", "caption": "手推草稿"},
                            {"kind": "link", "url": "https://pytorch.org/docs/", "caption": "PyTorch 文档"},
                        ],
                    },
                    {
                        "id": "p-opt",
                        "title": "扩展阅读附录",
                        "priority": "optional",
                        "done": False,
                    },
                ],
            },
        )
        self.store.save_note(
            {
                "id": "sticky-media",
                "source_id": "ml-book",
                "page_id": "ch1",
                "page_title": "第一章 导论",
                "quote": "导论原文",
                "content": "配图：![便利贴图](/content/_media/note-shot.png)",
            }
        )

        # 1. Single chapter Markdown inlines _media images and includes plan
        _, ch_md = export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")
        self.assertIn("## 学习计划", ch_md)
        self.assertIn("- [x] [核心] 推导反向传播 _(完成于 2026-12-20 10:30)_", ch_md)
        self.assertIn("  > 链式法则已手推完成", ch_md)
        self.assertIn("  - 参考链接：[PyTorch 文档](https://pytorch.org/docs/)", ch_md)
        self.assertIn("- [ ] [了解] 扩展阅读附录", ch_md)
        self.assertIn("data:image/png;base64," + __import__("base64").b64encode(plan_png).decode(), ch_md)
        self.assertIn("data:image/png;base64," + __import__("base64").b64encode(note_png).decode(), ch_md)
        self.assertNotIn("/content/_media/", ch_md)

        # 2. Source ZIP bundles _media images and rewrites both chapter .md and root NOTES.md
        _, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("assets/plan-shot.png", names)
            self.assertIn("assets/note-shot.png", names)
            zip_ch1 = zf.read("01-第一章 导论/README.md").decode("utf-8")
            zip_notes = zf.read("NOTES.md").decode("utf-8")
        self.assertIn("![手推草稿](../assets/plan-shot.png)", zip_ch1)
        self.assertIn("![笔记截图](../assets/note-shot.png)", zip_ch1)
        self.assertIn("## 学习计划", zip_notes)
        self.assertIn("![手推草稿](assets/plan-shot.png)", zip_notes)
        self.assertIn("![笔记截图](assets/note-shot.png)", zip_notes)

        # 3. materialize_chapter stages _media assets for PDF/DOCX/EPUB conversion
        _, mat_md, mat_assets = materialize_chapter(self.store, self.chapters, "ml-book", "ch1")
        self.assertIn("assets/plan-shot.png", mat_assets)
        self.assertIn("assets/note-shot.png", mat_assets)
        self.assertIn("![手推草稿](assets/plan-shot.png)", mat_md)

    def test_export_source_zip_preserves_video_and_subtitles(self) -> None:
        assets_dir = self.content / "ml-book" / "assets"
        (assets_dir / "lesson.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42")
        (assets_dir / "lesson.vtt").write_text("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n你好视频\n", encoding="utf-8")
        (self.content / "ml-book" / "pages" / "ch1.html").write_text(
            '<article><p>视频演示</p>'
            '<video controls muted playsinline>'
            '<source src="../assets/lesson.mp4" type="video/mp4" />'
            '<track kind="subtitles" src="../assets/lesson.vtt" srclang="zh" label="中文字幕" default />'
            '</video></article>',
            encoding="utf-8",
        )
        _, raw_zip = export_source_zip(self.store, self.chapters, "ml-book")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("assets/lesson.mp4", names)
            self.assertIn("assets/lesson.vtt", names)
            md = zf.read("01-第一章 导论/README.md").decode("utf-8")
        self.assertIn("<video ", md)
        self.assertIn("../assets/lesson.mp4", md)
        self.assertIn("../assets/lesson.vtt", md)
        self.assertIn('source_id: "ml-book"', md)
        self.assertIn('page_id: "ch1"', md)

    def test_single_file_markdown_never_inlines_or_fails_on_video(self) -> None:
        # A missing video file used to be harmless for single-file exports; it must stay that way,
        # and an existing one must never be base64-inlined into the Markdown.
        (self.content / "ml-book" / "assets" / "present.mp4").write_bytes(b"\x00" * 4096)
        (self.content / "ml-book" / "pages" / "ch1.html").write_text(
            '<article><p>正文 <video controls src="../assets/present.mp4"></video></p>'
            '<video controls><source src="../assets/missing.mp4" type="video/mp4" /></video></article>',
            encoding="utf-8",
        )
        _, md = export_chapter_markdown(self.store, self.chapters, "ml-book", "ch1")
        self.assertIn("正文", md)
        self.assertNotIn("data:video", md)
        self.assertNotIn("<video", md)

    def test_media_rewriter_escapes_attributes_and_handles_inline_video(self) -> None:
        html = '<p>看 <video controls src="a.mp4"><track src="a.vtt" label=\'x"&lt;y\' /></video></p>'
        md = html_to_markdown(html, media_rewriter=lambda url: "assets/" + url)
        self.assertIn('<video controls playsinline src="assets/a.mp4">', md)
        self.assertIn('label="x&quot;&lt;y"', md)
        self.assertNotIn('label="x"<y"', md)

    def test_export_source_zip_emits_source_kind_except_legacy_file(self) -> None:
        from server.models import SourceConfig

        self.store.save_source(SourceConfig("paper-src", "论文样例", "", kind="paper"))
        self.chapters.change("paper-src", None, "create", {"title": "摘要", "body": "<p>正文</p>"})
        _, raw_zip = export_source_zip(self.store, self.chapters, "paper-src")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            md = zf.read("01-摘要.md").decode("utf-8")
        self.assertIn('source_kind: "paper"', md)

        self.store.save_source(SourceConfig("legacy-file-src", "旧文件", "", kind="file"))
        self.chapters.change("legacy-file-src", None, "create", {"title": "内容", "body": "<p>正文</p>"})
        _, raw_file_zip = export_source_zip(self.store, self.chapters, "legacy-file-src")
        with zipfile.ZipFile(io.BytesIO(raw_file_zip), "r") as zf:
            md_file = zf.read("01-内容.md").decode("utf-8")
        self.assertNotIn("source_kind:", md_file)

    def test_export_source_zip_sanitizes_newlines_and_escapes_backslashes_in_source_kind(self) -> None:
        from server.lan_transfer import _parse_frontmatter
        from server.models import SourceConfig

        tricky_kind = 'lab\\notes "v1"\nsource_id: hijacked'
        self.store.save_source(SourceConfig("tricky-src", "特殊类型", "", kind=tricky_kind))
        self.chapters.change("tricky-src", None, "create", {"title": "章一", "body": "<p>正文</p>"})
        _, raw_zip = export_source_zip(self.store, self.chapters, "tricky-src")
        with zipfile.ZipFile(io.BytesIO(raw_zip), "r") as zf:
            md = zf.read("01-章一.md").decode("utf-8")
        meta, _ = _parse_frontmatter(md)
        self.assertEqual(meta["source_id"], "tricky-src")
        self.assertEqual(meta["source_kind"], 'lab\\notes "v1" source_id: hijacked')


if __name__ == "__main__":
    unittest.main()
