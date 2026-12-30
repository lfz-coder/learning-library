import base64
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path

from server import import_server
from server.chapters import Chapters
from server.import_queue import ImportQueue
from server.mcp_server import TOOL_SPECS, render_markdown_to_html
from server.task_store import TaskStore
from server.trash import TrashCleaner


class MarkdownAnchorTests(unittest.TestCase):
    def test_heading_and_image_ids(self):
        html = render_markdown_to_html("#### 设置 {#settings}\n\n![截图](/image.png){#图-2}")
        self.assertIn('<h4 id="settings">设置</h4>', html)
        self.assertIn('<img src="/image.png" alt="截图" id="图-2" />', html)
        self.assertNotIn("{#", html)

    def test_br_whitelist_in_tables_and_paragraphs(self):
        md = (
            "第一行<br>第二行<br/>第三行<BR />第四行\n\n"
            "| 方案 | 说明 |\n"
            "| --- | --- |\n"
            "| A | 第一点<br>第二点<br/>第三点<BR />第四点 |\n"
            "| 代码 | `<br>` 和 `<br />` 保持字面量 |\n"
            "| 公式 | $a <br> b$ 保持字面量 |\n"
            "| 安全 | <br onclick=1> 和 <br class=\"x\"> 保持转义 |"
        )
        html = render_markdown_to_html(md)
        self.assertIn("<p>第一行<br />第二行<br />第三行<br />第四行</p>", html)
        self.assertIn("<td>第一点<br />第二点<br />第三点<br />第四点</td>", html)
        self.assertIn("<code>&lt;br&gt;</code>", html)
        self.assertIn("<code>&lt;br /&gt;</code>", html)
        self.assertIn("$a &lt;br&gt; b$", html)
        self.assertIn("&lt;br onclick=1&gt;", html)
        self.assertIn("&lt;br class=&quot;x&quot;&gt;", html)
        self.assertNotIn("onclick=1>", html)


class McpServerTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.content_root = self.root / "content"
        self.content_root.mkdir(parents=True)
        self.store = TaskStore(self.root / "tasks.sqlite")
        self.chapters = Chapters(self.store, self.content_root)
        self.imports = ImportQueue(self.store, self.content_root, workers=1, manual_login=False)
        self.trash = TrashCleaner(self.store, self.chapters, self.imports)

        self._orig_store = import_server.STORE
        self._orig_root = import_server.ROOT
        self._orig_chapters = import_server.CHAPTERS
        self._orig_imports = import_server.IMPORTS
        self._orig_trash = import_server.TRASH_CLEANER

        import_server.STORE = self.store
        import_server.ROOT = self.content_root
        import_server.CHAPTERS = self.chapters
        import_server.IMPORTS = self.imports
        import_server.TRASH_CLEANER = self.trash

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), import_server.Handler)
        self.port = self.server.server_port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        import_server.STORE = self._orig_store
        import_server.ROOT = self._orig_root
        import_server.CHAPTERS = self._orig_chapters
        import_server.IMPORTS = self._orig_imports
        import_server.TRASH_CLEANER = self._orig_trash
        self._tmp.cleanup()

    def _request(self, method: str, path: str, body=None, headers: dict[str, str] | None = None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        hdrs = dict(headers or {})
        raw_body = None
        if body is not None:
            raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs.setdefault("Content-Type", "application/json")
            hdrs["Content-Length"] = str(len(raw_body))
        try:
            conn.request(method, path, body=raw_body, headers=hdrs)
            resp = conn.getresponse()
            raw = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            parsed = json.loads(raw.decode("utf-8")) if raw else None
            return resp.status, parsed, resp_headers
        finally:
            conn.close()

    def _get_token(self) -> str:
        status, cfg, _ = self._request("GET", "/api/mcp/config")
        self.assertEqual(status, 200)
        return cfg["token"]

    def _mcp_rpc(self, token: str | None, method: str, params: dict | None = None, req_id=1, header_mode="bearer"):
        payload = {"jsonrpc": "2.0", "method": method}
        if req_id is not None:
            payload["id"] = req_id
        if params is not None:
            payload["params"] = params
        headers: dict[str, str] = {}
        if token is not None:
            if header_mode == "api_key":
                headers["X-API-Key"] = token
            else:
                headers["Authorization"] = f"Bearer {token}"
        return self._request("POST", "/mcp", body=payload, headers=headers)

    def _call_tool(self, token: str, name: str, arguments: dict | None = None):
        status, resp, _ = self._mcp_rpc(
            token,
            "tools/call",
            {"name": name, "arguments": arguments or {}},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("error", resp)
        result = resp["result"]
        self.assertFalse(result.get("isError"), f"Tool {name} failed: {result}")
        return result["structuredContent"]

    def test_auth_disable_and_token_rotation(self):
        status, cfg, _ = self._request("GET", "/api/mcp/config")
        self.assertEqual(status, 200)
        self.assertTrue(cfg["enabled"])
        self.assertTrue(cfg["token"].startswith("ll_mcp_"))
        self.assertEqual(cfg["callCount"], 0)
        self.assertEqual(len(cfg["tools"]), len(TOOL_SPECS))
        self.assertEqual(cfg["stdioCommand"], "python3 -m server.mcp_stdio")
        self.assertTrue(cfg["endpointUrl"].endswith("/mcp"))
        token1 = cfg["token"]

        # Missing key -> 401 with WWW-Authenticate: Bearer
        st, body, hdrs = self._mcp_rpc(None, "ping")
        self.assertEqual(st, 401)
        self.assertEqual(body["error"], "Invalid or missing MCP API key")
        self.assertEqual(hdrs.get("www-authenticate"), "Bearer")

        # Wrong key -> 401
        st, body, _ = self._mcp_rpc("ll_mcp_wrong_token", "ping")
        self.assertEqual(st, 401)

        # Valid key via Bearer & X-API-Key -> 200
        st, body, _ = self._mcp_rpc(token1, "ping")
        self.assertEqual(st, 200)
        self.assertEqual(body["result"], {})

        st, body, _ = self._mcp_rpc(token1, "ping", header_mode="api_key")
        self.assertEqual(st, 200)

        # CORS preflight and GET /mcp 405
        st, _, hdrs = self._request("OPTIONS", "/mcp")
        self.assertEqual(st, 204)
        self.assertEqual(hdrs.get("access-control-allow-origin"), "*")

        st, body, hdrs = self._request("GET", "/mcp", headers={"Authorization": f"Bearer {token1}"})
        self.assertEqual(st, 405)
        self.assertIn("POST", hdrs.get("allow", ""))
        self.assertEqual(body["server"]["name"], "learning-library")

        # Disable MCP -> 403
        st, cfg2, _ = self._request("PUT", "/api/mcp/config", body={"enabled": False})
        self.assertEqual(st, 200)
        self.assertFalse(cfg2["enabled"])

        st, body, _ = self._mcp_rpc(token1, "ping")
        self.assertEqual(st, 403)
        self.assertEqual(body["error"], "MCP service is disabled")

        # Re-enable and rotate token
        st, _, _ = self._request("PUT", "/api/mcp/config", body={"enabled": True})
        self.assertEqual(st, 200)

        st, cfg3, _ = self._request("POST", "/api/mcp/token/rotate", body={})
        self.assertEqual(st, 200)
        token2 = cfg3["token"]
        self.assertTrue(token2.startswith("ll_mcp_"))
        self.assertNotEqual(token1, token2)
        self.assertGreaterEqual(cfg3["callCount"], 2)
        self.assertIsNotNone(cfg3["lastUsedAt"])

        # Old token immediately 401, new token 200
        st, _, _ = self._mcp_rpc(token1, "ping")
        self.assertEqual(st, 401)

        st, body, _ = self._mcp_rpc(token2, "ping")
        self.assertEqual(st, 200)
        self.assertEqual(body["result"], {})

    def test_mcp_protocol_methods(self):
        token = self._get_token()

        # initialize with 2025-03-26 and 2024-11-05
        for ver in ("2025-03-26", "2024-11-05"):
            st, body, _ = self._mcp_rpc(token, "initialize", {"protocolVersion": ver})
            self.assertEqual(st, 200)
            self.assertEqual(body["result"]["protocolVersion"], ver)
            self.assertEqual(body["result"]["serverInfo"]["name"], "learning-library")

        # notifications/initialized without id -> 202
        st, body, _ = self._mcp_rpc(token, "notifications/initialized", req_id=None)
        self.assertEqual(st, 202)
        self.assertIsNone(body)

        # tools/list
        st, body, _ = self._mcp_rpc(token, "tools/list")
        self.assertEqual(st, 200)
        tool_names = {t["name"] for t in body["result"]["tools"]}
        self.assertEqual(len(tool_names), len(TOOL_SPECS))
        self.assertIn("batch_create_chapters", tool_names)
        self.assertIn("get_authoring_guide", tool_names)

        # resources/list & resources/read
        st, body, _ = self._mcp_rpc(token, "resources/list")
        self.assertEqual(st, 200)
        uris = {r["uri"] for r in body["result"]["resources"]}
        self.assertIn("learning-library://guide/authoring", uris)
        self.assertIn("learning-library://sources", uris)

        st, body, _ = self._mcp_rpc(token, "resources/read", {"uri": "learning-library://guide/authoring"})
        self.assertEqual(st, 200)
        guide_text = body["result"]["contents"][0]["text"]
        self.assertIn("```mermaid", guide_text)
        self.assertIn("[!theorem]", guide_text)

        st, body, _ = self._mcp_rpc(token, "resources/read", {"uri": "learning-library://sources"})
        self.assertEqual(st, 200)
        parsed_sources = json.loads(body["result"]["contents"][0]["text"])
        self.assertIn("sources", parsed_sources)

        # prompts/list & prompts/get
        st, body, _ = self._mcp_rpc(token, "prompts/list")
        self.assertEqual(st, 200)
        self.assertTrue(len(body["result"]["prompts"]) >= 2)

        st, body, _ = self._mcp_rpc(
            token,
            "prompts/get",
            {"name": "create_knowledge_base", "arguments": {"topic": "Transformer 原理", "source_id": "tf-kb"}},
        )
        self.assertEqual(st, 200)
        self.assertIn("Transformer 原理", body["result"]["messages"][0]["content"]["text"])

    def test_end_to_end_ai_knowledge_base_lifecycle(self):
        token = self._get_token()

        # 1. Create & update source
        created_src = self._call_tool(
            token,
            "create_source",
            {"id": "ai-kb-demo", "name": "AI 生成知识库", "description": "MCP 端到端测试", "kind": "book"},
        )
        self.assertEqual(created_src["source"]["id"], "ai-kb-demo")

        updated_src = self._call_tool(
            token,
            "update_source",
            {"source_id": "ai-kb-demo", "description": "更新后的简介"},
        )
        self.assertEqual(updated_src["source"]["description"], "更新后的简介")

        # 2. Batch create nested chapters with Mermaid, KaTeX, Callouts, and Details
        md_intro = """# 注意力机制总览

核心公式为：

$$
\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V
$$

```mermaid
flowchart LR
  Q[Query] --> Dot[点积缩放]
  K[Key] --> Dot
  Dot --> Softmax --> Weighted[加权求和]
  V[Value] --> Weighted
```

> [!theorem] 缩放因子定理
> 当 $d_k$ 较大时，除以 $\\sqrt{d_k}$ 可保持点积方差稳定。

> [!tip]
> 可以在编辑器中直接切换 Markdown 与富文本模式查看 SVG 流程图。

<details>
<summary>展开查看推导细节</summary>

假设 $q_i, k_i \\sim \\mathcal{N}(0, 1)$ 独立同分布，则 $\\mathrm{Var}(q \\cdot k) = d_k$。

</details>
"""
        batch = self._call_tool(
            token,
            "batch_create_chapters",
            {
                "source_id": "ai-kb-demo",
                "chapters": [
                    {
                        "key": "ch1",
                        "title": "第一章：注意力机制",
                        "content": md_intro,
                        "children": [
                            {
                                "key": "ch1_1",
                                "title": "1.1 多头注意力",
                                "content": "多头注意力允许模型在不同子空间并行捕获特征。",
                            }
                        ],
                    },
                    {
                        "key": "ch1_2",
                        "parent_key": "ch1",
                        "title": "1.2 位置编码",
                        "content": "RoPE 旋转位置编码通过复数旋转注入相对位置信息。",
                    },
                ],
            },
        )
        self.assertEqual(batch["createdCount"], 3)
        ch1_id = batch["idMap"]["ch1"]
        ch1_1_id = batch["idMap"]["ch1_1"]
        ch1_2_id = batch["idMap"]["ch1_2"]

        # Verify hierarchy & rendered semantic HTML
        ch1_detail = self._call_tool(
            token,
            "get_chapter",
            {"source_id": "ai-kb-demo", "page_id": ch1_id, "include_html": True},
        )
        self.assertEqual(ch1_detail["format"], "markdown")
        self.assertIn("flowchart LR", ch1_detail["markdown"])
        self.assertIn('class="rich-mermaid"', ch1_detail["html"])
        self.assertIn('data-mermaid="flowchart LR', ch1_detail["html"])
        self.assertIn('class="rich-callout" data-callout="theorem"', ch1_detail["html"])
        self.assertIn('class="rich-callout" data-callout="tip"', ch1_detail["html"])
        self.assertIn('<details class="rich-details">', ch1_detail["html"])

        chapters_list = self._call_tool(token, "list_chapters", {"source_id": "ai-kb-demo"})
        self.assertEqual(chapters_list["count"], 3)
        parent_map = {p["id"]: p["parentId"] for p in chapters_list["pages"]}
        self.assertIsNone(parent_map[ch1_id])
        self.assertEqual(parent_map[ch1_1_id], ch1_id)
        self.assertEqual(parent_map[ch1_2_id], ch1_id)

        # Append content & verify
        self._call_tool(
            token,
            "append_chapter",
            {"source_id": "ai-kb-demo", "page_id": ch1_2_id, "content": "> [!warning]\n> 注意外推长度限制。"},
        )
        ch1_2_detail = self._call_tool(
            token,
            "get_chapter",
            {"source_id": "ai-kb-demo", "page_id": ch1_2_id, "include_html": True},
        )
        self.assertIn("注意外推长度限制", ch1_2_detail["markdown"])
        self.assertIn('data-callout="warning"', ch1_2_detail["html"])

        # 3. Search library (backward-compatible default + upgraded FTS5 types/filters)
        search_res = self._call_tool(token, "search_library", {"query": "RoPE", "source_id": "ai-kb-demo"})
        self.assertEqual(search_res["count"], 1)
        self.assertEqual(search_res["matches"][0]["pageId"], ch1_2_id)
        self.assertEqual(search_res["matches"][0]["docType"], "chapter")
        self.assertIn("score", search_res["matches"][0])

        # 4. Reading state (note + progress + bookmarked + review_flag)
        state_res = self._call_tool(
            token,
            "update_reading_state",
            {
                "source_id": "ai-kb-demo",
                "page_id": ch1_id,
                "note": "重点掌握缩放因子与 softmax 梯度关系",
                "progress": 85,
                "bookmarked": True,
                "review_flag": True,
            },
        )
        self.assertTrue(state_res["state"]["bookmarked"])
        self.assertTrue(state_res["state"]["review_flag"])
        self.assertEqual(state_res["state"]["progress"], 85)

        got_state = self._call_tool(token, "get_reading_state", {"source_id": "ai-kb-demo", "page_id": ch1_id})
        self.assertEqual(got_state["state"]["note"], "重点掌握缩放因子与 softmax 梯度关系")

        # 5. Annotations (multi-color + tags + cloze)
        ann1 = self._call_tool(
            token,
            "create_annotation",
            {
                "source_id": "ai-kb-demo",
                "page_id": ch1_id,
                "quote": "除以 $\\sqrt{d_k}$ 可保持点积方差稳定",
                "content": "核心考点",
                "color": "rose",
                "style": "underline",
                "tags": ["核心", "公式"],
                "cloze": True,
            },
        )["annotation"]
        self.assertEqual(ann1["color"], "rose")
        self.assertEqual(ann1["style"], "underline")
        self.assertTrue(ann1["cloze"])
        self.assertEqual(ann1["tags"], ["核心", "公式"])

        listed_anns = self._call_tool(
            token,
            "list_annotations",
            {"source_id": "ai-kb-demo", "color": "rose", "tag": "核心"},
        )
        self.assertEqual(listed_anns["count"], 1)

        updated_ann = self._call_tool(
            token,
            "update_annotation",
            {"annotation_id": ann1["id"], "color": "sky", "content": "已掌握"},
        )["annotation"]
        self.assertEqual(updated_ann["color"], "sky")
        self.assertEqual(updated_ann["content"], "已掌握")

        # 5b. Upgraded search_library across chapter / note / page_note with filters
        note_search = self._call_tool(
            token,
            "search_library",
            {
                "query": "已掌握",
                "types": ["note"],
                "cloze_only": True,
                "tag": "核心",
                "color": "sky",
            },
        )
        self.assertEqual(note_search["count"], 1)
        self.assertEqual(note_search["matches"][0]["docType"], "note")
        self.assertEqual(note_search["matches"][0]["noteId"], ann1["id"])
        self.assertTrue(note_search["matches"][0]["cloze"])
        self.assertEqual(note_search["matches"][0]["color"], "sky")

        page_note_search = self._call_tool(
            token,
            "search_library",
            {"query": "缩放因子", "types": ["page_note"], "group_id": "ungrouped"},
        )
        self.assertEqual(page_note_search["count"], 1)
        self.assertEqual(page_note_search["matches"][0]["docType"], "page_note")
        self.assertEqual(page_note_search["matches"][0]["pageId"], ch1_id)

        # 6. Upload asset via base64
        svg_bytes = b'<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><circle cx="8" cy="8" r="6"/></svg>'
        asset = self._call_tool(
            token,
            "upload_asset_base64",
            {
                "source_id": "ai-kb-demo",
                "filename": "arch.svg",
                "data_base64": base64.b64encode(svg_bytes).decode("ascii"),
                "content_type": "image/svg+xml",
            },
        )
        self.assertTrue(asset["url"].startswith("/content/ai-kb-demo/assets/"))
        self.assertTrue(asset["url"].endswith(".svg"))

        # 7. Export markdown
        exported = self._call_tool(token, "export_source_markdown", {"source_id": "ai-kb-demo"})
        self.assertIn("第一章：注意力机制", exported["markdown"])
        self.assertIn("flowchart LR", exported["markdown"])
        self.assertIn("RoPE 旋转位置编码", exported["markdown"])

        # 8. Delete & restore chapter, then archive & purge source
        self._call_tool(token, "delete_chapter", {"source_id": "ai-kb-demo", "page_id": ch1_1_id})
        trash_info = self._call_tool(token, "list_trash", {"source_id": "ai-kb-demo"})
        self.assertEqual(len(trash_info["deletedChapters"]), 1)

        self._call_tool(token, "restore_chapter", {"source_id": "ai-kb-demo", "page_id": ch1_1_id})
        self._call_tool(token, "delete_annotation", {"annotation_id": ann1["id"]})

        self._call_tool(token, "archive_source", {"source_id": "ai-kb-demo"})
        self._call_tool(token, "restore_source", {"source_id": "ai-kb-demo"})
        self._call_tool(token, "archive_source", {"source_id": "ai-kb-demo"})
        purged = self._call_tool(token, "purge_source", {"source_id": "ai-kb-demo"})
        self.assertEqual(purged["id"], "ai-kb-demo")
        self.assertIsNone(self.store.get_source("ai-kb-demo"))

    def test_mcp_stdio_bridge(self):
        token = self._get_token()
        env = {
            **os.environ,
            "LEARNING_LIBRARY_MCP_TOKEN": token,
            "LEARNING_LIBRARY_URL": f"http://127.0.0.1:{self.port}/mcp",
        }
        stdin_payload = "\n".join([
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}}),
            json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "ping"}),
        ]) + "\n"

        proc = subprocess.run(
            [sys.executable, "-m", "server.mcp_stdio"],
            input=stdin_payload,
            text=True,
            capture_output=True,
            env=env,
            timeout=15,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = [json.loads(line) for line in proc.stdout.strip().splitlines() if line.strip()]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["id"], 1)
        self.assertEqual(lines[0]["result"]["serverInfo"]["name"], "learning-library")
        self.assertEqual(lines[1]["id"], 2)
        self.assertEqual(lines[1]["result"], {})

    def test_mcp_stdio_bridge_from_external_cwd_with_pythonpath(self):
        status, cfg, _ = self._request("GET", "/api/mcp/config")
        self.assertEqual(status, 200)
        project_dir = cfg.get("projectDir")
        self.assertIsInstance(project_dir, str)
        self.assertTrue(Path(project_dir, "server", "mcp_stdio.py").is_file())

        env = {
            **os.environ,
            "PYTHONPATH": project_dir,
            "LEARNING_LIBRARY_MCP_TOKEN": cfg["token"],
            "LEARNING_LIBRARY_URL": f"http://127.0.0.1:{self.port}/mcp",
        }
        stdin_payload = json.dumps({"jsonrpc": "2.0", "id": 7, "method": "ping"}) + "\n"
        with tempfile.TemporaryDirectory() as external_dir:
            proc = subprocess.run(
                [sys.executable, "-m", "server.mcp_stdio"],
                cwd=external_dir,
                input=stdin_payload,
                text=True,
                capture_output=True,
                env=env,
                timeout=15,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        resp = json.loads(proc.stdout.strip())
        self.assertEqual(resp["id"], 7)
        self.assertEqual(resp["result"], {})

    def test_rich_html_roundtrip_and_edge_cases(self):
        from server.mcp_auth import extract_api_key

        # Case-insensitive header extraction on plain dicts
        self.assertEqual(extract_api_key({"X-Api-Key": "ll_mcp_abc"}), "ll_mcp_abc")
        self.assertEqual(extract_api_key({"AUTHORIZATION": "bearer ll_mcp_xyz"}), "ll_mcp_xyz")

        token = self._get_token()
        self._call_tool(token, "create_source", {"id": "edge-kb", "name": "边界测试库"})

        # 1. Tiptap-style raw HTML chapter with Mermaid, Callout, Details, and KaTeX
        rich_html = (
            '<div class="rich-mermaid" data-mermaid="flowchart TD\nA-->B">'
            '<pre class="rich-mermaid-source"><code class="language-mermaid">flowchart TD\nA-->B</code></pre>'
            "</div>"
            '<div class="rich-callout" data-callout="theorem">'
            "<p><strong>核心定理</strong></p><p>公式 <span class=\"math inline\" data-tex=\"a^2+b^2=c^2\">a^2+b^2=c^2</span></p>"
            "</div>"
            '<details class="rich-details" open="open">'
            '<summary class="rich-details-summary">展开证明</summary>'
            '<div class="rich-details-body"><p>证明正文</p></div>'
            "</details>"
        )
        ch = self._call_tool(
            token,
            "create_chapter",
            {"source_id": "edge-kb", "title": "富文本章节", "content": rich_html, "format": "html"},
        )
        # get_chapter preserves Mermaid, Callout, Details, and Math
        fetched = self._call_tool(token, "get_chapter", {"source_id": "edge-kb", "page_id": ch["id"]})
        self.assertIn("```mermaid\nflowchart TD\nA-->B\n```", fetched["markdown"])
        self.assertIn("> [!theorem]", fetched["markdown"])
        self.assertIn("核心定理", fetched["markdown"])
        self.assertIn("<details open>\n<summary>展开证明</summary>", fetched["markdown"])
        self.assertIn("证明正文", fetched["markdown"])
        self.assertIn("$a^2+b^2=c^2$", fetched["markdown"])

        # append_chapter with separator=None does not inject literal "None" and preserves all rich blocks
        self._call_tool(
            token,
            "append_chapter",
            {"source_id": "edge-kb", "page_id": ch["id"], "content": "追加段落", "separator": None},
        )
        after_append = self._call_tool(token, "get_chapter", {"source_id": "edge-kb", "page_id": ch["id"]})
        self.assertNotIn("None追加段落", after_append["markdown"])
        self.assertIn("```mermaid", after_append["markdown"])
        self.assertIn("> [!theorem]", after_append["markdown"])
        self.assertIn("<details open>", after_append["markdown"])
        self.assertIn("追加段落", after_append["markdown"])

        # 2. Invalid base64 is rejected cleanly (not silently stripped into garbage)
        st, rpc_err, _ = self._mcp_rpc(
            token,
            "tools/call",
            {
                "name": "upload_asset_base64",
                "arguments": {
                    "source_id": "edge-kb",
                    "filename": "bad.png",
                    "data_base64": "!!!not-valid-base64!!!",
                },
            },
            req_id=91,
        )
        self.assertEqual(st, 200)
        self.assertTrue(rpc_err["result"]["isError"])

        # 3. batch_create_chapters pre-validates tree so malformed later item creates 0 chapters
        before_count = self._call_tool(token, "list_chapters", {"source_id": "edge-kb"})["count"]
        st, batch_err, _ = self._mcp_rpc(
            token,
            "tools/call",
            {
                "name": "batch_create_chapters",
                "arguments": {
                    "source_id": "edge-kb",
                    "chapters": [
                        {"key": "ok-1", "title": "正常章节", "content": "ok"},
                        {"key": "bad-2", "parent_key": "missing-parent", "title": "坏章节", "content": "bad"},
                    ],
                },
            },
            req_id=92,
        )
        self.assertEqual(st, 200)
        self.assertTrue(batch_err["result"]["isError"])
        after_count = self._call_tool(token, "list_chapters", {"source_id": "edge-kb"})["count"]
        self.assertEqual(before_count, after_count)

        # 4. purge_source rejects active (non-archived) source
        st, purge_err, _ = self._mcp_rpc(
            token,
            "tools/call",
            {"name": "purge_source", "arguments": {"source_id": "edge-kb"}},
            req_id=93,
        )
        self.assertEqual(st, 200)
        self.assertTrue(purge_err["result"]["isError"])

    def test_shelf_groups_and_pinning_mcp_tools(self):
        token = self._get_token()

        # Verify tools/list exposes all 6 new shelf/pinning tools
        st, listed_tools, _ = self._mcp_rpc(token, "tools/list", req_id=101)
        self.assertEqual(st, 200)
        tool_names = {t["name"] for t in listed_tools["result"]["tools"]}
        for expected_tool in (
            "list_source_groups",
            "create_source_group",
            "update_source_group",
            "delete_source_group",
            "set_source_group",
            "set_source_pinned",
        ):
            self.assertIn(expected_tool, tool_names)

        # Verify authoring guide includes anchor ID syntax & shelf workflow
        guide = self._call_tool(token, "get_authoring_guide")
        self.assertIn("{#settings}", guide["guide"])
        self.assertIn("{#fig-arch}", guide["guide"])
        self.assertIn("create_source_group", guide["guide"])
        self.assertIn("anchors", guide["supportedFeatures"])

        # Initial groups summary (default seeded d2l-zh is ungrouped & unpinned)
        init_groups = self._call_tool(token, "list_source_groups")
        self.assertEqual(init_groups["groupCount"], 0)
        self.assertEqual(init_groups["groups"], [])
        self.assertEqual(init_groups["totalSources"], 1)
        self.assertEqual(init_groups["ungroupedCount"], 1)
        self.assertEqual(init_groups["pinnedCount"], 0)

        # Create two shelf groups
        g_ai = self._call_tool(token, "create_source_group", {"name": "人工智能"})["group"]
        g_sys = self._call_tool(token, "create_source_group", {"name": "系统工程"})["group"]
        self.assertEqual(g_ai["name"], "人工智能")
        self.assertEqual(g_ai["sourceCount"], 0)

        # Rename shelf group
        g_ai_renamed = self._call_tool(
            token,
            "update_source_group",
            {"group_id": g_ai["id"], "name": "深度学习"},
        )["group"]
        self.assertEqual(g_ai_renamed["name"], "深度学习")

        # create_source with invalid group_id fails cleanly without creating orphan source
        st, bad_create, _ = self._mcp_rpc(
            token,
            "tools/call",
            {
                "name": "create_source",
                "arguments": {"id": "orphan-book", "name": "孤儿书", "group_id": "group-missing"},
            },
            req_id=102,
        )
        self.assertEqual(st, 200)
        self.assertTrue(bad_create["result"]["isError"])
        self.assertIsNone(self.store.get_source("orphan-book"))

        # create_source with group_id + pinned
        s1 = self._call_tool(
            token,
            "create_source",
            {"id": "llm-book", "name": "大模型手册", "group_id": g_ai["id"], "pinned": True},
        )["source"]
        self.assertEqual(s1["groupId"], g_ai["id"])
        self.assertEqual(s1["groupName"], "深度学习")
        self.assertTrue(s1["pinned"])

        # create_source without group_id/pinned keeps backward-compatible defaults
        s2 = self._call_tool(
            token,
            "create_source",
            {"id": "rust-book", "name": "Rust 实战"},
        )["source"]
        self.assertIsNone(s2["groupId"])
        self.assertIsNone(s2["groupName"])
        self.assertFalse(s2["pinned"])

        # set_source_group and set_source_pinned
        moved = self._call_tool(
            token,
            "set_source_group",
            {"source_id": "rust-book", "group_id": g_sys["id"]},
        )["source"]
        self.assertEqual(moved["groupId"], g_sys["id"])
        self.assertEqual(moved["groupName"], "系统工程")

        pinned_d2l = self._call_tool(
            token,
            "set_source_pinned",
            {"source_id": "d2l-zh", "pinned": True},
        )["source"]
        self.assertTrue(pinned_d2l["pinned"])
        self.assertIsNone(pinned_d2l["groupId"])

        # update_source omitting group_id/pinned preserves them
        upd_desc = self._call_tool(
            token,
            "update_source",
            {"source_id": "llm-book", "description": "新版简介"},
        )["source"]
        self.assertEqual(upd_desc["description"], "新版简介")
        self.assertEqual(upd_desc["groupId"], g_ai["id"])
        self.assertEqual(upd_desc["groupName"], "深度学习")
        self.assertTrue(upd_desc["pinned"])

        # list_sources returns groupId/groupName/pinned and supports filters
        all_sources = self._call_tool(token, "list_sources")["sources"]
        by_id = {s["id"]: s for s in all_sources}
        self.assertEqual(by_id["llm-book"]["groupName"], "深度学习")
        self.assertTrue(by_id["llm-book"]["pinned"])
        self.assertEqual(by_id["rust-book"]["groupName"], "系统工程")
        self.assertFalse(by_id["rust-book"]["pinned"])
        self.assertIsNone(by_id["d2l-zh"]["groupId"])
        self.assertIsNone(by_id["d2l-zh"]["groupName"])
        self.assertTrue(by_id["d2l-zh"]["pinned"])

        only_ai = self._call_tool(token, "list_sources", {"group_id": g_ai["id"]})["sources"]
        self.assertEqual([s["id"] for s in only_ai], ["llm-book"])

        only_ungrouped = self._call_tool(token, "list_sources", {"group_id": "ungrouped"})["sources"]
        self.assertEqual([s["id"] for s in only_ungrouped], ["d2l-zh"])

        only_pinned = self._call_tool(token, "list_sources", {"pinned_only": True})["sources"]
        self.assertEqual({s["id"] for s in only_pinned}, {"d2l-zh", "llm-book"})

        ai_and_pinned = self._call_tool(
            token,
            "list_sources",
            {"group_id": g_ai["id"], "pinned_only": True},
        )["sources"]
        self.assertEqual([s["id"] for s in ai_and_pinned], ["llm-book"])

        sys_and_pinned = self._call_tool(
            token,
            "list_sources",
            {"group_id": g_sys["id"], "pinned_only": True},
        )["sources"]
        self.assertEqual(sys_and_pinned, [])

        # list_source_groups stats match
        groups_summary = self._call_tool(token, "list_source_groups")
        self.assertEqual(groups_summary["groupCount"], 2)
        self.assertEqual(groups_summary["totalSources"], 3)
        self.assertEqual(groups_summary["ungroupedCount"], 1)
        self.assertEqual(groups_summary["pinnedCount"], 2)
        group_counts = {g["id"]: g["sourceCount"] for g in groups_summary["groups"]}
        self.assertEqual(group_counts, {g_ai["id"]: 1, g_sys["id"]: 1})

        # update_source can also move group and toggle pinned
        upd_move = self._call_tool(
            token,
            "update_source",
            {"source_id": "rust-book", "group_id": g_ai["id"], "pinned": True},
        )["source"]
        self.assertEqual(upd_move["groupId"], g_ai["id"])
        self.assertEqual(upd_move["groupName"], "深度学习")
        self.assertTrue(upd_move["pinned"])

        # set_source_group with empty string returns source to ungrouped
        unmoved = self._call_tool(
            token,
            "set_source_group",
            {"source_id": "rust-book", "group_id": ""},
        )["source"]
        self.assertIsNone(unmoved["groupId"])
        self.assertIsNone(unmoved["groupName"])

        # delete_source_group safely disbands group without deleting books and preserves pinned
        deleted_grp = self._call_tool(token, "delete_source_group", {"group_id": g_ai["id"]})
        self.assertTrue(deleted_grp["deleted"])
        self.assertEqual(deleted_grp["id"], g_ai["id"])
        self.assertEqual(deleted_grp["ungroupedCount"], 1)

        after_del = {s["id"]: s for s in self._call_tool(token, "list_sources")["sources"]}
        self.assertIn("llm-book", after_del)
        self.assertIsNone(after_del["llm-book"]["groupId"])
        self.assertIsNone(after_del["llm-book"]["groupName"])
        self.assertTrue(after_del["llm-book"]["pinned"])

        # Unpin via set_source_pinned
        unpinned = self._call_tool(
            token,
            "set_source_pinned",
            {"source_id": "llm-book", "pinned": False},
        )["source"]
        self.assertFalse(unpinned["pinned"])

    def test_mcp_edge_cases_and_sanitization(self):
        token = self._get_token()
        grp = self._call_tool(token, "create_source_group", {"name": "归档测试书架"})["group"]
        self._call_tool(
            token,
            "create_source",
            {"id": "edge-src", "name": "Edge Source", "group_id": grp["id"]},
        )
        # Archive and restore -> restore_source should include groupName
        self._call_tool(token, "archive_source", {"source_id": "edge-src"})
        restored = self._call_tool(token, "restore_source", {"source_id": "edge-src"})
        self.assertTrue(restored["restored"])
        self.assertEqual(restored["source"]["groupName"], "归档测试书架")

        # batch_create_chapters with invalid parent_id fails atomically with 0 chapters created
        status, bad_batch_rpc, _ = self._mcp_rpc(
            token,
            "tools/call",
            {
                "name": "batch_create_chapters",
                "arguments": {
                    "source_id": "edge-src",
                    "chapters": [
                        {"title": "Valid First", "content": "ok"},
                        {"title": "Bad Child", "parent_id": "nonexistent-parent", "content": "nope"},
                    ],
                },
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(bad_batch_rpc["result"]["isError"])
        self.assertIn("上级目录不存在", bad_batch_rpc["result"]["structuredContent"]["error"])
        self.assertEqual(self._call_tool(token, "list_chapters", {"source_id": "edge-src"})["count"], 0)

        # batch_create_chapters trims whitespace on parent_key
        ok_batch = self._call_tool(
            token,
            "batch_create_chapters",
            {
                "source_id": "edge-src",
                "chapters": [
                    {"key": "root", "title": "Root", "content": "[bad](javascript:alert(1))"},
                    {"key": "child", "parent_key": " root ", "title": "Child", "content": "child body"},
                ],
            },
        )
        self.assertEqual(ok_batch["createdCount"], 2)
        root_ch = self._call_tool(
            token,
            "get_chapter",
            {"source_id": "edge-src", "page_id": ok_batch["idMap"]["root"], "include_html": True},
        )
        self.assertIn('<a href="#"', root_ch["html"])
        self.assertNotIn('href="javascript:', root_ch["html"])

        # create_annotation rejects string "false" for cloze
        status, bad_ann_rpc, _ = self._mcp_rpc(
            token,
            "tools/call",
            {
                "name": "create_annotation",
                "arguments": {
                    "source_id": "edge-src",
                    "page_id": ok_batch["idMap"]["root"],
                    "quote": "Root",
                    "cloze": "false",
                },
            },
        )
        self.assertEqual(status, 200)
        self.assertTrue(bad_ann_rpc["result"]["isError"])
        self.assertIn("cloze", bad_ann_rpc["result"]["structuredContent"]["error"])

    def test_review_srs_and_vocabulary_mcp_tools(self):
        token = self._get_token()

        # Verify all 6 new review/vocab tools are registered
        st, listed, _ = self._mcp_rpc(token, "tools/list", req_id=201)
        self.assertEqual(st, 200)
        tool_names = {t["name"] for t in listed["result"]["tools"]}
        for expected in (
            "list_review_queue",
            "submit_review_result",
            "batch_create_annotations",
            "list_vocabulary",
            "save_vocabulary",
            "delete_vocabulary",
        ):
            self.assertIn(expected, tool_names)

        # Create 2 sources and chapters
        self._call_tool(token, "create_source", {"id": "rev-book-a", "name": "复习测试书 A"})
        self._call_tool(token, "create_source", {"id": "rev-book-b", "name": "复习测试书 B"})
        ch_a = self._call_tool(token, "create_chapter", {"source_id": "rev-book-a", "title": "第一章", "content": "正文A"})["id"]
        ch_b = self._call_tool(token, "create_chapter", {"source_id": "rev-book-b", "title": "第二章", "content": "正文B"})["id"]

        # batch_create_annotations with cloze + normal note + conflict skip
        anchor = {"start": 0, "exact": "核心结论", "prefix": "前置", "suffix": "后置"}
        batch = self._call_tool(
            token,
            "batch_create_annotations",
            {
                "source_id": "rev-book-a",
                "on_conflict": "skip",
                "items": [
                    {"page_id": ch_a, "quote": "核心结论", "content": "重点", "cloze": True, "anchor": anchor},
                    {"page_id": ch_a, "quote": "核心结论", "content": "重复选区", "cloze": True, "anchor": anchor},
                    {"page_id": ch_a, "quote": "普通高亮", "content": "", "cloze": False},
                ],
            },
        )
        self.assertEqual(batch["createdCount"], 2)
        self.assertEqual(batch["skippedCount"], 1)
        cloze_id = batch["results"][0]["annotation"]["id"]

        # list_annotations without source_id (cross-source) + cloze_only
        self._call_tool(
            token,
            "create_annotation",
            {"source_id": "rev-book-b", "page_id": ch_b, "quote": "跨书挖空", "cloze": True},
        )
        all_clozes = self._call_tool(token, "list_annotations", {"cloze_only": True})
        self.assertIsNone(all_clozes["sourceId"])
        self.assertEqual(all_clozes["count"], 2)

        # Mark chapter B for review + save vocabulary
        self._call_tool(token, "update_reading_state", {"source_id": "rev-book-b", "page_id": ch_b, "review_flag": True, "note": "本章需复盘"})
        v_saved = self._call_tool(
            token,
            "save_vocabulary",
            {
                "word": "generalization",
                "phonetic": "ˌdʒenrələˈzeɪʃn",
                "meanings": [{"pos": "n.", "text": "泛化；概括"}],
                "source_id": "rev-book-a",
                "page_id": ch_a,
                "context_snippet": "Regularization improves generalization.",
            },
        )
        self.assertTrue(v_saved["created"])
        vocab_id = v_saved["item"]["id"]

        # list_vocabulary
        v_list = self._call_tool(token, "list_vocabulary", {"query": "general"})
        self.assertEqual(v_list["count"], 1)
        self.assertEqual(v_list["items"][0]["id"], vocab_id)

        # list_review_queue -> 2 clozes + 1 chapter + 1 vocab = 4 due
        queue = self._call_tool(token, "list_review_queue", {"due_only": True})
        self.assertEqual(queue["summary"]["dueTotal"], 4)
        self.assertEqual(queue["summary"]["dueCloze"], 2)
        self.assertEqual(queue["summary"]["dueChapter"], 1)
        self.assertEqual(queue["summary"]["dueVocab"], 1)

        # submit_review_result -> advances schedule so dueTotal drops to 3
        sub = self._call_tool(
            token,
            "submit_review_result",
            {"item_type": "cloze", "item_id": cloze_id, "rating": "good"},
        )
        self.assertEqual(sub["schedule"]["reps"], 1)
        self.assertEqual(sub["schedule"]["intervalDays"], 1.0)
        queue2 = self._call_tool(token, "list_review_queue", {"due_only": True})
        self.assertEqual(queue2["summary"]["dueTotal"], 3)

        # delete_vocabulary by word
        v_del = self._call_tool(token, "delete_vocabulary", {"word": "generalization"})
        self.assertTrue(v_del["deleted"])
        self.assertEqual(self._call_tool(token, "list_vocabulary")["total"], 0)

    def test_mcp_reorder_and_chapter_history_tools_and_schema_updates(self):
        token = self._get_token()

        # Verify total tool count (46) and schema updates
        st, listed, _ = self._mcp_rpc(token, "tools/list", req_id=301)
        self.assertEqual(st, 200)
        tools_by_name = {t["name"]: t for t in listed["result"]["tools"]}
        self.assertEqual(len(tools_by_name), 46)
        for new_tool in ("reorder_chapters", "list_chapter_history", "restore_chapter_history", "probe_video_qualities", "save_diagram", "get_diagram", "list_chapter_diagrams"):
            self.assertIn(new_tool, tools_by_name)
        import_props = tools_by_name["import_url"]["inputSchema"]["properties"]
        self.assertIn("video_quality", import_props)
        vocab_props = tools_by_name["save_vocabulary"]["inputSchema"]["properties"]
        self.assertIn("lemma", vocab_props)
        self.assertIn("lemma_hint", vocab_props)
        ann_props = tools_by_name["update_annotation"]["inputSchema"]["properties"]
        self.assertIn("page_title", ann_props)
        self.assertIn("anchor", ann_props)

        # Verify prompts mention plan and batch_create_annotations
        for prompt_name, pargs in (
            ("create_knowledge_base", {"topic": "深度学习"}),
            ("summarize_chapter_notes", {"source_id": "s1", "page_id": "p1"}),
        ):
            st, p_res, _ = self._mcp_rpc(token, "prompts/get", {"name": prompt_name, "arguments": pargs}, req_id=302)
            self.assertEqual(st, 200)
            prompt_text = p_res["result"]["messages"][0]["content"]["text"]
            self.assertIn("plan=", prompt_text)
            self.assertIn("batch_create_annotations", prompt_text)

        # Create source & 3 chapters
        self._call_tool(token, "create_source", {"id": "hist-book", "name": "重排与历史测试"})
        ch1 = self._call_tool(token, "create_chapter", {"source_id": "hist-book", "title": "第一章", "content": "初版内容alpha"})["id"]
        ch2 = self._call_tool(token, "create_chapter", {"source_id": "hist-book", "title": "第二章", "content": "第二章正文"})["id"]
        ch3 = self._call_tool(token, "create_chapter", {"source_id": "hist-book", "title": "第三章", "content": "第三章正文"})["id"]

        # 1. reorder_chapters: reverse order [ch3, ch2, ch1] at root, then nest ch2 under ch3
        reordered = self._call_tool(
            token,
            "reorder_chapters",
            {"source_id": "hist-book", "page_id": ch3, "parent_id": None, "sibling_ids": [ch3, ch2, ch1]},
        )
        self.assertEqual(reordered["siblingIds"], [ch3, ch2, ch1])
        pages_after = self._call_tool(token, "list_chapters", {"source_id": "hist-book"})["pages"]
        self.assertEqual([p["id"] for p in pages_after], [ch3, ch2, ch1])

        nested = self._call_tool(
            token,
            "reorder_chapters",
            {"source_id": "hist-book", "page_id": ch2, "parent_id": ch3, "sibling_ids": [ch2]},
        )
        self.assertEqual(nested["parentId"], ch3)
        ch2_info = next(p for p in self._call_tool(token, "list_chapters", {"source_id": "hist-book"})["pages"] if p["id"] == ch2)
        self.assertEqual(ch2_info["parentId"], ch3)

        # 2. update_chapter + list_chapter_history + restore_chapter_history
        self._call_tool(token, "update_chapter", {"source_id": "hist-book", "page_id": ch1, "title": "第一章（修订）", "content": "修订内容beta"})
        hist = self._call_tool(token, "list_chapter_history", {"source_id": "hist-book", "page_id": ch1})
        self.assertEqual(hist["count"], 1)
        first_hid = hist["items"][0]["id"]
        self.assertEqual(hist["items"][0]["title"], "第一章")

        restored = self._call_tool(
            token,
            "restore_chapter_history",
            {"source_id": "hist-book", "page_id": ch1, "history_id": first_hid},
        )
        self.assertTrue(restored["restored"])
        self.assertEqual(restored["title"], "第一章")
        ch1_after = self._call_tool(token, "get_chapter", {"source_id": "hist-book", "page_id": ch1})
        self.assertEqual(ch1_after["title"], "第一章")
        self.assertIn("初版内容alpha", ch1_after["markdown"])

        # Rollback itself recorded a new history snapshot and synced FTS5
        hist_after = self._call_tool(token, "list_chapter_history", {"source_id": "hist-book", "page_id": ch1})
        self.assertEqual(hist_after["count"], 2)
        self.assertEqual(hist_after["items"][0]["origin"], "restore_history")
        search_res = self._call_tool(token, "search_library", {"query": "初版内容alpha", "source_id": "hist-book"})
        self.assertEqual(search_res["count"], 1)

    def test_source_kinds_and_upload_origin_preservation_via_mcp(self):
        from server.models import SourceConfig

        token = self._get_token()

        # Schema documents all 9 canonical source kinds
        st, body, _ = self._mcp_rpc(token, "tools/list")
        self.assertEqual(st, 200)
        tools_by_name = {t["name"]: t for t in body["result"]["tools"]}
        for tool_name in ("create_source", "update_source", "import_url"):
            kind_desc = tools_by_name[tool_name]["inputSchema"]["properties"]["kind"].get("description", "")
            for k in ("book", "course", "paper", "docs", "article", "video", "audio", "notes", "website"):
                self.assertIn(k, kind_desc, f"{tool_name} kind description missing {k}: {kind_desc}")

        # Creating sources with new kinds succeeds
        paper = self._call_tool(token, "create_source", {"id": "mcp-paper", "name": "论文测试", "kind": "paper"})
        self.assertEqual(paper["source"]["kind"], "paper")
        self.assertEqual(paper["source"].get("sourceOrigin", ""), "")

        notes = self._call_tool(token, "create_source", {"id": "mcp-notes", "name": "笔记测试", "kind": "notes"})
        self.assertEqual(notes["source"]["kind"], "notes")

        # Updating a legacy kind='file' source promotes sourceOrigin='upload'
        self.store.save_source(SourceConfig("mcp-legacy-file", "旧上传文档", "", kind="file"))
        updated = self._call_tool(token, "update_source", {"source_id": "mcp-legacy-file", "kind": "paper"})
        self.assertEqual(updated["source"]["kind"], "paper")
        self.assertEqual(updated["source"].get("sourceOrigin"), "upload")


if __name__ == "__main__":
    unittest.main()
