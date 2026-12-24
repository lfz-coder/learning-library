"""Unit tests for draw.io XML/SVG sanitization, dual-file storage, GC, deep integrity check, and export."""
from __future__ import annotations

import hashlib
import tempfile
import unittest
from pathlib import Path

from server.asset_upload import save_diagram_pair
from server.diagram_sanitize import (
    DiagramValidationError,
    sanitize_drawio_svg,
    sanitize_drawio_xml,
)
from server.exporter import html_to_markdown
from server.integrity_check import run_storage_integrity_check
from server.media_gc import scan_orphan_media
from server.models import SourceConfig
from server.task_store import TaskStore


SAMPLE_TWO_PAGE_XML = """
<mxfile host="koma" version="1.1.0">
  <diagram id="p-overview" name="系统总览">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <UserObject label="网关层 &lt;b&gt;API&lt;/b&gt;" link="data:page/id,p-detail" id="n1">
          <mxCell vertex="1" parent="1"/>
        </UserObject>
        <UserObject label="安全锚点" link="#section-2" id="n2">
          <mxCell vertex="1" parent="1"/>
        </UserObject>
        <UserObject label="跨章跳转" link="koma://chapter/ch-2" id="n3">
          <mxCell vertex="1" parent="1"/>
        </UserObject>
      </root>
    </mxGraphModel>
  </diagram>
  <diagram id="p-detail" name="详细链路">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <mxCell id="n4" value="存储引擎" vertex="1" parent="1"/>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
""".strip()

SAMPLE_CJK_SVG = """
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 200" width="400" height="200" content="&lt;mxfile/&gt;">
  <defs>
    <style>.node { fill: #fff; background: url(https://evil.example/bg.png); }</style>
  </defs>
  <script>alert('xss')</script>
  <iframe src="https://evil.example"/>
  <g onclick="alert(1)">
    <rect x="10" y="10" width="180" height="80" rx="8" fill="#ffffff" stroke="#334155"/>
    <switch>
      <foreignObject pointer-events="none" width="100%" height="100%" requiredFeatures="http://www.w3.org/TR/SVG11/feature#Extensibility">
        <div xmlns="http://www.w3.org/1999/xhtml" style="font-size: 14px; color: #0f172a;" onclick="evil()">
          <span><b>中文架构节点</b>：核心调度器</span>
          <script>alert('nested')</script>
        </div>
      </foreignObject>
      <text x="100" y="55" text-anchor="middle">中文架构节点</text>
    </switch>
    <a xlink:href="data:page/id,p-detail"><rect x="210" y="10" width="80" height="40"/></a>
    <a href="javascript:alert(1)"><rect x="300" y="10" width="80" height="40"/></a>
    <image href="https://evil.example/track.png" width="10" height="10"/>
  </g>
</svg>
""".strip()

SAMPLE_PAGE2_SVG = """
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 160" width="320" height="160">
  <rect x="4" y="4" width="312" height="152" rx="8" fill="#f8fafc" stroke="#64748b"/>
  <foreignObject width="300" height="140">
    <div xmlns="http://www.w3.org/1999/xhtml"><span>第二页：存储与索引层</span></div>
  </foreignObject>
</svg>
""".strip()


class TestDrawioSanitizeAndStorage(unittest.TestCase):
    def test_xml_rejects_xxe_doctype_and_invalid_root(self) -> None:
        xxe = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><mxfile>&xxe;</mxfile>'
        with self.assertRaises(DiagramValidationError):
            sanitize_drawio_xml(xxe)

        with self.assertRaises(DiagramValidationError):
            sanitize_drawio_xml("<html><body>not drawio</body></html>")

    def test_xml_sanitizes_xss_and_preserves_safe_links(self) -> None:
        dirty = """
        <mxfile>
          <diagram id="p1" name="安全测试">
            <mxGraphModel>
              <root>
                <mxCell id="0"/>
                <mxCell id="1" parent="0"/>
                <UserObject id="u1" label="&lt;b&gt;正常标题&lt;/b&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;" link="javascript:alert(1)">
                  <mxCell vertex="1" parent="1"/>
                </UserObject>
                <UserObject id="u2" label="页内下钻" link="data:page/id,p2">
                  <mxCell vertex="1" parent="1"/>
                </UserObject>
                <UserObject id="u3" label="章节下钻" link="koma://chapter/sec-3">
                  <mxCell vertex="1" parent="1"/>
                </UserObject>
              </root>
            </mxGraphModel>
          </diagram>
        </mxfile>
        """
        res = sanitize_drawio_xml(dirty)
        self.assertEqual(res.pages, 1)
        self.assertEqual(res.page_names, ["安全测试"])
        self.assertNotIn("javascript:", res.xml.lower())
        self.assertNotIn("<script", res.xml.lower())
        self.assertNotIn("onerror=", res.xml.lower())
        self.assertIn("data:page/id,p2", res.xml)
        self.assertIn("koma://chapter/sec-3", res.xml)
        self.assertIn("正常标题", res.xml)

    def test_svg_blocks_xss_and_remote_assets_while_preserving_cjk_foreignobject(self) -> None:
        cleaned = sanitize_drawio_svg(SAMPLE_CJK_SVG)
        self.assertNotIn("<script", cleaned.lower())
        self.assertNotIn("<iframe", cleaned.lower())
        self.assertNotIn("onclick=", cleaned.lower())
        self.assertNotIn("javascript:", cleaned.lower())
        self.assertNotIn("https://evil.example", cleaned)
        self.assertNotIn('content="', cleaned)
        # Crucial: <foreignObject> and CJK typography must survive intact!
        self.assertIn("foreignObject", cleaned)
        self.assertIn("中文架构节点", cleaned)
        self.assertIn("核心调度器", cleaned)
        self.assertIn("data:page/id,p-detail", cleaned)

        with self.assertRaises(DiagramValidationError):
            sanitize_drawio_svg('<!DOCTYPE svg [<!ENTITY e "x">]><svg xmlns="http://www.w3.org/2000/svg"/>')

    def test_compressed_page_is_checked_before_storage(self) -> None:
        import base64
        import zlib
        from urllib.parse import quote
        model = '<mxGraphModel><root><mxCell vertex="1" link="javascript:bad" value="中文节点"/></root></mxGraphModel>'
        compressed = zlib.compress(quote(model).encode())[2:-4]
        page = base64.b64encode(compressed).decode()
        result = sanitize_drawio_xml(f"<mxfile><diagram>{page}</diagram></mxfile>")
        self.assertIn("中文节点", result.xml)
        self.assertNotIn("javascript", result.xml)
        self.assertEqual(result.node_count, 1)
        with self.assertRaises(DiagramValidationError):
            sanitize_drawio_xml("<mxfile><diagram>malformed</diagram></mxfile>")

    def test_svg_isolates_reader_styles_and_preserves_local_paint(self) -> None:
        svg = sanitize_drawio_svg('<svg xmlns="http://www.w3.org/2000/svg"><style>body{display:none}</style>'
                                  '<rect fill="url(#grad)" stroke="url(/remote)" style="background:url(../external)"/></svg>')
        self.assertNotIn("body", svg)
        self.assertNotIn("remote", svg)
        self.assertNotIn("external", svg)
        self.assertIn("url(#grad)", svg)

    def test_save_diagram_pair_gc_and_deep_integrity_check(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "tasks.db"
            content_root = tmp_path / "content"
            content_root.mkdir(parents=True)
            store = TaskStore(db_path)
            store.save_source(
                SourceConfig(
                    id="arch-book",
                    name="架构笔记",
                    homepage="",
                )
            )

            saved = save_diagram_pair(
                store,
                content_root,
                "arch-book",
                xml=SAMPLE_TWO_PAGE_XML,
                page_svgs=[SAMPLE_CJK_SVG, SAMPLE_PAGE2_SVG],
                title="核心架构图",
            )
            self.assertEqual(saved["pages"], 2)
            self.assertEqual(len(saved["pageSvgs"]), 2)
            self.assertFalse(saved["needsClientRender"])
            self.assertTrue(saved["drawioUrl"].endswith(".drawio"))
            self.assertTrue(saved["svgUrl"].endswith(".svg"))

            # Placeholder fallback when SVG is omitted (Scheme 1)
            placeholder_saved = save_diagram_pair(
                store,
                content_root,
                "arch-book",
                xml=SAMPLE_TWO_PAGE_XML,
                title="无预渲染图",
            )
            self.assertTrue(placeholder_saved["needsClientRender"])

            # Optional server-side render hook
            hook_saved = save_diagram_pair(
                store,
                content_root,
                "arch-book",
                xml=SAMPLE_TWO_PAGE_XML,
                title="Hook 渲染图",
                render_svg_hook=lambda _xml: SAMPLE_PAGE2_SVG,
            )
            self.assertFalse(hook_saved["needsClientRender"])

            # Embed the 2-page diagram in a chapter edit
            fig_html = (
                f'<figure class="rich-drawio" data-drawio-id="{saved["diagramId"]}" '
                f'data-drawio-title="核心架构图" '
                f'data-drawio-src="{saved["drawioUrl"]}" '
                f'data-drawio-svg="{saved["svgUrl"]}" '
                f'data-drawio-pages="2" '
                f'data-drawio-page-svgs="{",".join(saved["pageSvgs"])}" '
                f'data-drawio-page-names="系统总览|详细链路">'
                f'<div class="rich-drawio-canvas"><img src="{saved["svgUrl"]}" alt="核心架构图"/></div>'
                f'<figcaption class="rich-drawio-caption">核心架构图</figcaption></figure>'
            )
            with store.db() as conn:
                conn.execute(
                    """INSERT INTO chapter_edits
                       (source_id, id, title, body, parent_id, deleted)
                       VALUES (?, ?, ?, ?, NULL, 0)""",
                    ("arch-book", "ch-1", "架构设计", fig_html),
                )

            # Export HTML -> Markdown round-trip
            md = html_to_markdown(fig_html)
            self.assertIn(":::drawio{", md)
            self.assertIn(saved["drawioUrl"], md)
            self.assertIn(saved["svgUrl"], md)

            # GC must protect all 3 referenced files (.drawio + p0.svg + p1.svg)
            gc = scan_orphan_media(store, content_root, grace_seconds=0)
            orphan_rels = {f["relPath"] for g in gc["groups"] for f in g["files"]}
            referenced_drawio_rel = f"arch-book/assets/{saved['xmlSha256']}.drawio"
            referenced_svg0_rel = f"arch-book/assets/{saved['svgSha256']}.svg"
            p1_name = Path(saved["pageSvgs"][1]).name
            referenced_svg1_rel = f"arch-book/assets/{p1_name}"
            self.assertNotIn(referenced_drawio_rel, orphan_rels)
            self.assertNotIn(referenced_svg0_rel, orphan_rels)
            self.assertNotIn(referenced_svg1_rel, orphan_rels)
            # Unreferenced placeholder SVG should be detected as orphan
            placeholder_rel = f"arch-book/assets/{placeholder_saved['svgSha256']}.svg"
            self.assertIn(placeholder_rel, orphan_rels)

            # Deep integrity check passes when files match their 64-char SHA-256 filenames
            report_ok = run_storage_integrity_check(store, content_root, mode="deep")
            self.assertTrue(report_ok["ok"], report_ok)
            self.assertGreaterEqual(report_ok["summary"]["hashedFiles"], 3)

            # Tamper with the .drawio file on disk -> deep integrity check MUST catch corruption!
            drawio_disk = content_root / referenced_drawio_rel
            drawio_disk.write_text("<mxfile>tampered</mxfile>", encoding="utf-8")
            report_bad = run_storage_integrity_check(store, content_root, mode="deep")
            self.assertFalse(report_bad["ok"])
            self.assertGreaterEqual(report_bad["summary"]["corruptedCount"], 1)


class TestDrawioPhaseBMcpAndImport(unittest.TestCase):
    def _make_runtime(self, tmp_path: Path):
        from server.chapters import Chapters
        from server.import_queue import ImportQueue
        from server.mcp_server import McpRuntime

        db_path = tmp_path / "tasks.db"
        content_root = tmp_path / "content"
        content_root.mkdir(parents=True)
        store = TaskStore(db_path)
        store.save_source(SourceConfig(id="koma-arch", name="阅格架构", homepage=""))
        chapters = Chapters(store, content_root)
        imports = ImportQueue(store, content_root)
        return McpRuntime(store=store, chapters=chapters, imports=imports, root=content_root), store, chapters, content_root

    def _rpc(self, rt, tool_name: str, arguments: dict) -> dict:
        from server.mcp_server import handle_mcp_jsonrpc

        status, resp = handle_mcp_jsonrpc(
            rt,
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": tool_name, "arguments": arguments},
            },
        )
        self.assertEqual(status, 200)
        return resp["result"]

    def test_mcp_save_get_list_diagram_idempotent_and_authoring_guide(self) -> None:
        from server.mcp_server import AUTHORING_GUIDE_MARKDOWN

        self.assertIn("save_diagram", AUTHORING_GUIDE_MARKDOWN)
        self.assertIn("```drawio", AUTHORING_GUIDE_MARKDOWN)
        self.assertIn("koma://chapter/", AUTHORING_GUIDE_MARKDOWN)

        with tempfile.TemporaryDirectory() as tmp:
            rt, _store, _chapters, content_root = self._make_runtime(Path(tmp))

            # Create an initial chapter
            ch_res = self._rpc(
                rt,
                "create_chapter",
                {"source_id": "koma-arch", "title": "系统架构", "content": "# 系统架构\n\n正文字段。"},
            )
            self.assertFalse(ch_res["isError"])
            page_id = ch_res["structuredContent"]["id"]

            # 1. save_diagram without SVG -> Scheme 1 placeholder + needsClientRender=True + mount to chapter
            saved1 = self._rpc(
                rt,
                "save_diagram",
                {
                    "source_id": "koma-arch",
                    "xml": SAMPLE_TWO_PAGE_XML,
                    "title": "总览架构图 v1",
                    "diagram_id": "fig-main",
                    "page_id": page_id,
                    "insert_mode": "replace",
                },
            )
            self.assertFalse(saved1["isError"], saved1)
            sc1 = saved1["structuredContent"]
            self.assertEqual(sc1["diagramId"], "fig-main")
            self.assertTrue(sc1["needsClientRender"])
            self.assertTrue(sc1["pageUpdated"])
            self.assertEqual(sc1["pages"], 2)
            self.assertIn('needsRender="1"', sc1["markdownSnippet"])

            # Verify list_chapter_diagrams returns 1 diagram with needsClientRender=True
            listed1 = self._rpc(rt, "list_chapter_diagrams", {"source_id": "koma-arch", "page_id": page_id})
            self.assertFalse(listed1["isError"])
            self.assertEqual(listed1["structuredContent"]["count"], 1)
            self.assertTrue(listed1["structuredContent"]["diagrams"][0]["needsClientRender"])

            # Verify get_diagram reads back the .drawio XML & metadata
            got1 = self._rpc(rt, "get_diagram", {"source_id": "koma-arch", "page_id": page_id, "diagram_id": "fig-main"})
            self.assertFalse(got1["isError"])
            self.assertEqual(got1["structuredContent"]["pages"], 2)
            self.assertIn("系统总览", got1["structuredContent"]["xml"])

            # 2. Idempotent replace with real SVG -> still 1 diagram in chapter, needsClientRender=False
            saved2 = self._rpc(
                rt,
                "save_diagram",
                {
                    "source_id": "koma-arch",
                    "xml": SAMPLE_TWO_PAGE_XML,
                    "svg": SAMPLE_CJK_SVG,
                    "page_svgs": [SAMPLE_CJK_SVG, SAMPLE_PAGE2_SVG],
                    "title": "总览架构图 v2",
                    "diagram_id": "fig-main",
                    "page_id": page_id,
                    "insert_mode": "replace",
                },
            )
            self.assertFalse(saved2["isError"], saved2)
            sc2 = saved2["structuredContent"]
            self.assertFalse(sc2["needsClientRender"])

            listed2 = self._rpc(rt, "list_chapter_diagrams", {"source_id": "koma-arch", "page_id": page_id})
            self.assertEqual(listed2["structuredContent"]["count"], 1)
            self.assertEqual(listed2["structuredContent"]["diagrams"][0]["title"], "总览架构图 v2")
            self.assertFalse(listed2["structuredContent"]["diagrams"][0]["needsClientRender"])

            # 3. Append a second diagram
            saved3 = self._rpc(
                rt,
                "save_diagram",
                {
                    "source_id": "koma-arch",
                    "xml": SAMPLE_TWO_PAGE_XML,
                    "title": "补充拓扑图",
                    "diagram_id": "fig-sub",
                    "page_id": page_id,
                    "insert_mode": "append",
                },
            )
            self.assertFalse(saved3["isError"])
            listed3 = self._rpc(rt, "list_chapter_diagrams", {"source_id": "koma-arch", "page_id": page_id})
            self.assertEqual(listed3["structuredContent"]["count"], 2)

            # 4. XXE XML rejected by save_diagram
            xxe_res = self._rpc(
                rt,
                "save_diagram",
                {
                    "source_id": "koma-arch",
                    "xml": '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><mxfile>&xxe;</mxfile>',
                    "title": "evil",
                },
            )
            self.assertTrue(xxe_res["isError"])
            self.assertIn("DOCTYPE", xxe_res["structuredContent"]["error"])

            # Verify SVG on disk preserved CJK foreignObject and stripped <script>
            svg_file = content_root / "koma-arch" / "assets" / f"{sc2['svgSha256']}.svg"
            svg_disk = svg_file.read_text(encoding="utf-8")
            self.assertIn("foreignObject", svg_disk)
            self.assertIn("中文架构节点", svg_disk)
            self.assertNotIn("<script", svg_disk.lower())

    def test_markdown_drawio_fence_auto_persist_and_standalone_drawio_file_import(self) -> None:
        import base64
        from server.file_import import FileImportService

        with tempfile.TemporaryDirectory() as tmp:
            rt, store, chapters, content_root = self._make_runtime(Path(tmp))

            # 1. MCP create_chapter with ```drawio fence auto-persists .drawio + placeholder .svg
            md_with_fence = f"""# 自动落盘测试

```drawio title="自动落盘架构图" id="fig-auto"
{SAMPLE_TWO_PAGE_XML}
```

后续段落。
"""
            res = self._rpc(
                rt,
                "create_chapter",
                {"source_id": "koma-arch", "title": "自动落盘章节", "content": md_with_fence},
            )
            self.assertFalse(res["isError"], res)
            page_id = res["structuredContent"]["id"]
            body_html = chapters.body("koma-arch", page_id)["body"]
            self.assertIn('class="rich-drawio"', body_html)
            self.assertIn('data-drawio-id="fig-auto"', body_html)
            self.assertIn('data-drawio-needs-render="1"', body_html)
            self.assertIn(".drawio", body_html)
            self.assertIn(".svg", body_html)

            # 2. Standalone .drawio file import into chapter via FileImportService.import_chapter
            fis = FileImportService(store, content_root, rt.imports)
            b64_xml = base64.b64encode(SAMPLE_TWO_PAGE_XML.encode("utf-8")).decode("ascii")
            imported = fis.import_chapter(
                "koma-arch",
                {"filename": "network-topology.drawio", "data": b64_xml},
                chapters,
            )
            self.assertEqual(imported["title"], "network-topology")
            self.assertEqual(imported["assetCount"], 2)
            imp_body = chapters.body("koma-arch", imported["pageId"])["body"]
            self.assertIn('class="rich-drawio"', imp_body)
            self.assertIn('data-drawio-needs-render="1"', imp_body)
            self.assertIn('data-drawio-pages="2"', imp_body)


if __name__ == "__main__":
    unittest.main()
