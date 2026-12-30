"""Standard MCP JSON-RPC 2.0 / Streamable HTTP server for learning-library."""
from __future__ import annotations

import base64
import html as html_lib
import json
import re
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable
from urllib.parse import unquote, urlsplit

from bs4 import BeautifulSoup

from .asset_upload import AssetUploadError, save_diagram_pair, save_source_asset
from .chapters import ChapterConflict, Chapters
from .diagram_sanitize import DiagramValidationError, sanitize_drawio_xml
from .exporter import (
    export_chapter_markdown,
    export_source_markdown,
    html_to_markdown,
    invalidate_source_frameworks_cache,
)
from .file_import import markdown_wrapper
from .framework_scope import FrameworkSelectionRequired
from .import_queue import ImportConflict, ImportQueue
from .models import SourceConfig
from .review_service import ReviewService
from .search_index import SearchIndex
from .task_store import NoteConflict, TaskStore, utc_now
from .trash import list_source_trash

SERVER_INFO = {
    "name": "learning-library",
    "version": "1.0.0",
}
SUPPORTED_PROTOCOL_VERSIONS = ("2025-03-26", "2024-11-05")
DEFAULT_PROTOCOL_VERSION = "2025-03-26"

_CALLOUT_ALIASES: dict[str, str] = {
    "theorem": "theorem",
    "lemma": "theorem",
    "proposition": "theorem",
    "corollary": "theorem",
    "definition": "theorem",
    "proof": "proof",
    "tip": "tip",
    "hint": "tip",
    "example": "tip",
    "note": "note",
    "info": "note",
    "important": "note",
    "abstract": "note",
    "warning": "warning",
    "caution": "warning",
    "danger": "warning",
    "attention": "warning",
}

AUTHORING_GUIDE_MARKDOWN = """# Learning Library 写作与排版规范

通过 MCP 写入章节时，默认使用 `format: "markdown"`。系统会自动保存 Markdown 原文并渲染为阅读模式与 Tiptap 富文本编辑器均可无缝识别的语义结构。

## 1. Mermaid 图表（自动渲染高清主题适配 SVG）

使用标准 ```mermaid 代码块即可，支持流程图、时序图、类图、状态图等：

### 流程图（Flowchart）
```mermaid
flowchart LR
  A[原始文档] --> B[切分章节]
  B --> C{包含公式/图表?}
  C -- 是 --> D[KaTeX + Mermaid 渲染]
  C -- 否 --> E[标准语义排版]
  D --> F[入库并生成目录]
  E --> F
```

### 时序图（Sequence Diagram）
```mermaid
sequenceDiagram
  participant AI as AI 客户端
  participant MCP as MCP Server
  participant DB as SQLite 知识库
  AI->>MCP: batch_create_chapters
  MCP->>DB: 写入多级章节树
  DB-->>MCP: 返回 pageId 映射
  MCP-->>AI: 创建完成
```

### 类图（Class Diagram）
```mermaid
classDiagram
  class Source {
    +string id
    +string name
    +listChapters()
  }
  class Chapter {
    +string id
    +string title
    +string parentId
  }
  Source "1" --> "*" Chapter
```

### 状态图（State Diagram）
```mermaid
stateDiagram-v2
  [*] --> Draft
  Draft --> Reviewing: 提交复核
  Reviewing --> Mastered: 标记掌握
  Reviewing --> Draft: 需要复习
```

## 1.5 draw.io 交互式架构图（与 Mermaid 分工）

- **Mermaid 适用场景**：简单线性流程图、时序图、状态机、类图（纯文本轻量、秒渲染）。
- **draw.io 适用场景**：复杂系统架构图、多页分层图、网络拓扑、需要节点点击下钻，或用户后续会在阅格内置离线 draw.io 编辑器中手动精调布局与样式的图表。

### 方式 A：调用 `save_diagram` 工具（推荐，支持幂等更新与章节挂载）
- 传入 `source_id`、`xml`（标准 `<mxfile>` 或 `<mxGraphModel>`）、`title`，可选传 `diagram_id`（稳定 ID，重复调用可原地更新）、`svg`（不传时服务端自动生成轻量占位 SVG 并标记 `data-drawio-needs-render="1"`，阅格前端打开章节后自动静默补全高清矢量 SVG）、`page_id` 与 `insert_mode`（`replace` | `append`）。
- 用户在阅格中手动精调图表后，AI 可通过 `list_chapter_diagrams` 与 `get_diagram` 读回最新 `.drawio` XML 源码继续迭代。

### 方式 B：在 Markdown 中直接写 ` ```drawio ` 围栏块（自动清洗并落盘）
````markdown
```drawio
<mxfile host="koma" version="1.1.0">
  <diagram id="p-overview" name="系统总览">
    <mxGraphModel>
      <root>
        <mxCell id="0"/>
        <mxCell id="1" parent="0"/>
        <UserObject id="n1" label="API 网关" link="koma://chapter/chapter-gateway">
          <mxCell style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">
            <mxGeometry x="40" y="40" width="140" height="60" as="geometry"/>
          </mxCell>
        </UserObject>
      </root>
    </mxGraphModel>
  </diagram>
</mxfile>
```
````

### 节点点击下钻链接写法（写在 `<UserObject link="...">` 中）
- **跨章节下钻**：`koma://chapter/<pageId>` 或 `koma://chapter/<pageId>#<anchor>`
- **多页图表内切换**：`data:page/id,<diagramPageId>`
- **当前章节锚点跳转**：`#<anchor>`

## 2. KaTeX 数学公式

- 行内公式：`$E = mc^2$` 或 `\\(\\nabla \\cdot \\mathbf{E} = \\frac{\\rho}{\\varepsilon_0}\\)`
- 块级公式：
```markdown
$$
\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\left(\\frac{QK^\\top}{\\sqrt{d_k}}\\right)V
$$
```

## 3. 五类提示框（Callout）

使用 GitHub / Obsidian 风格引用语法，支持 `theorem`、`proof`、`tip`、`note`、`warning` 五类样式：

```markdown
> [!theorem] 勾股定理
> 在直角三角形中，两条直角边长度的平方和等于斜边长度的平方：$a^2 + b^2 = c^2$。

> [!proof]
> 构造边长为 $a+b$ 的正方形，对比面积拆分即可得证。

> [!tip]
> 在阅读模式点击右上角可开启双语/批注视图，按颜色归类重点。

> [!note]
> 该参数在批归一化训练与推理阶段行为不同。

> [!warning]
> 避免在未归一化输入上使用过大学习率，否则容易梯度爆炸。
```

## 4. 折叠块（Details）

用于隐藏推导细节、习题答案或长代码输出：

```markdown
<details>
<summary>展开查看完整推导过程</summary>

1. 先对损失函数求偏导 $\\frac{\\partial L}{\\partial W}$
2. 应用链式法则展开中间梯度

</details>
```

## 5. 表格与代码高亮

使用标准 GFM 管道表格与带语言标记的围栏代码块（`python`、`typescript`、`bash`、`sql`、`json` 等）：

```markdown
| 指标 | 公式 | 适用场景 |
| --- | :---: | --- |
| MSE | $\\frac{1}{n}\\sum(y_i-\\hat{y}_i)^2$ | 回归任务 |
| Cross-Entropy | $-\\sum y_i \\log \\hat{y}_i$ | 分类任务 |
```

## 6. 图片与媒体资源

先调用 `upload_asset_base64` 将图片/SVG 存入资料源的 `assets/` 目录，再使用返回的 `/content/<sourceId>/assets/...` URL 插入 Markdown：

```markdown
![架构示意图](/content/my-book/assets/<sha256>.png)
```

## 7. 跨章节锚点与显式 ID（标题 `{#id}` 与图片 `{#id}`）

支持为标题或图片显式指定锚点 ID（允许字母、数字、中文、`_`、`.`、`:`、`-`），供页内跳转或跨章节精准定位：

```markdown
#### 设置 {#settings}

![系统架构图](/content/my-book/assets/<sha256>.png){#fig-arch}

- 页内跳转：[跳转到设置](#settings)、[查看架构图](#fig-arch)
- 跨章节跳转：[第 3 章设置](chapter-3.html#settings)、[图 1 架构图](chapter-3.html#fig-arch)
```

## 8. 批量构建整本知识库与书架整理推荐流程

1. 可选先调用 `create_source_group` 创建书架分组（或通过 `list_source_groups` 获取已有 `groupId`）
2. `create_source` 创建资料源（如 `id: "llm-notes"`, `kind: "notes"`，支持 `book / course / paper / docs / article / video / audio / notes / website`，可选直接传 `group_id` 归入书架、`pinned: true` 置顶常读；后续也可用 `set_source_group` / `set_source_pinned` 调整）
3. `batch_create_chapters` 一次性提交树状或带 `key` / `parent_key` 的有序章节列表
4. `update_reading_state` 写入章节导读笔记、加权学习计划（核心×3 / 重要×2 / 了解×1）、书签与待复习标记
5. `create_annotation` 添加关键概念高亮、标签或挖空复习卡片
"""


def _esc_html(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&#39;")
    )


def _safe_url(raw: str) -> str:
    cleaned = html_lib.unescape(raw).strip()
    lowered = re.sub(r"[\s\x00-\x1f]+", "", cleaned).lower()
    if lowered.startswith(("javascript:", "vbscript:", "data:text/html")):
        return "#"
    return raw


def _esc_attr(text: str) -> str:
    return _esc_html(text).replace("\n", "&#10;").replace("\r", "&#13;")


def build_drawio_figure_html(
    *,
    diagram_id: str,
    title: str,
    src: str,
    svg: str,
    pages: int = 1,
    page_svgs: list[str] | None = None,
    page_names: list[str] | None = None,
    page_ids: list[str] | None = None,
    needs_render: bool = False,
) -> str:
    clean_title = (title or "draw.io 架构图").strip() or "draw.io 架构图"
    safe_src = _safe_url(src)
    safe_svg = _safe_url(svg)
    resolved_page_svgs = [_safe_url(u) for u in (page_svgs or []) if (u or "").strip()] or ([safe_svg] if safe_svg else [])
    declared = int(pages or 1)
    resolved_pages = max(1, declared if declared <= 1000 else 1, len(resolved_page_svgs))
    resolved_page_names = [
        (n or "").strip() or f"Page-{i + 1}"
        for i, n in enumerate((page_names or [])[:resolved_pages])
    ]
    while len(resolved_page_names) < resolved_pages:
        resolved_page_names.append(f"Page-{len(resolved_page_names) + 1}")
    resolved_page_ids = [
        (pid or "").strip() or f"page-{i + 1}"
        for i, pid in enumerate((page_ids or [])[:resolved_pages])
    ]
    while len(resolved_page_ids) < resolved_pages:
        resolved_page_ids.append(f"page-{len(resolved_page_ids) + 1}")

    attrs = [
        'class="rich-drawio"',
        f'data-drawio-id="{_esc_attr(diagram_id)}"',
        f'data-drawio-title="{_esc_attr(clean_title)}"',
        f'data-drawio-src="{_esc_attr(safe_src)}"',
        f'data-drawio-svg="{_esc_attr(safe_svg)}"',
        f'data-drawio-pages="{resolved_pages}"',
        f'data-drawio-page-svgs="{_esc_attr(",".join(resolved_page_svgs))}"',
        f'data-drawio-page-names="{_esc_attr("|".join(resolved_page_names))}"',
        f'data-drawio-page-ids="{_esc_attr("|".join(resolved_page_ids))}"',
    ]
    if needs_render:
        attrs.append('data-drawio-needs-render="1"')

    return (
        f'<figure {" ".join(attrs)}>'
        f'<div class="rich-drawio-canvas">'
        f'<img src="{_esc_attr(safe_svg)}" alt="{_esc_attr(clean_title)}" loading="lazy" />'
        f"</div>"
        f'<figcaption class="rich-drawio-caption">{_esc_html(clean_title)}</figcaption>'
        f"</figure>"
    )


def build_drawio_markdown_snippet(saved: dict[str, Any]) -> str:
    d_id = str(saved.get("diagramId") or "").strip()
    d_title = str(saved.get("title") or "draw.io 架构图").strip().replace('"', "'")
    d_src = str(saved.get("drawioUrl") or "").strip()
    d_svg = str(saved.get("svgUrl") or "").strip()
    d_pages = max(1, int(saved.get("pages") or 1))
    d_page_svgs = [str(u).strip() for u in (saved.get("pageSvgs") or []) if str(u).strip()]
    d_page_names = [str(n).strip().replace('"', "'") for n in (saved.get("pageNames") or []) if str(n).strip()]
    d_page_ids = [str(pid).strip().replace('"', "'") for pid in (saved.get("pageIds") or []) if str(pid).strip()]
    needs_render = bool(saved.get("needsClientRender"))

    parts: list[str] = []
    if d_id:
        parts.append(f'id="{d_id}"')
    parts.append(f'title="{d_title}"')
    if d_src:
        parts.append(f'src="{d_src}"')
    if d_svg:
        parts.append(f'svg="{d_svg}"')
    if d_pages > 1:
        parts.append(f'pages="{d_pages}"')
    if d_page_svgs:
        parts.append(f'pageSvgs="{",".join(d_page_svgs)}"')
    if d_page_names:
        parts.append(f'pageNames="{"|".join(d_page_names)}"')
    if d_page_ids:
        parts.append(f'pageIds="{"|".join(d_page_ids)}"')
    if needs_render:
        parts.append('needsRender="1"')

    attr_str = " ".join(parts)
    fallback_img = f"![{d_title}]({d_svg})" if d_svg else ""
    return f":::drawio{{{attr_str}}}\n{fallback_img}\n:::"


_DRAWIO_ATTR_RE = re.compile(r'([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|\'([^\']*)\'|([^\s}]+))')


def _parse_drawio_directive_attrs(raw_attrs: str) -> dict[str, str]:
    attrs: dict[str, str] = {}
    for m in _DRAWIO_ATTR_RE.finditer(raw_attrs or ""):
        key = m.group(1)
        val = m.group(2) if m.group(2) is not None else (m.group(3) if m.group(3) is not None else (m.group(4) or ""))
        attrs[key] = html_lib.unescape(val)
    return attrs


def _render_drawio_directive(raw_attrs: str, inner_lines: list[str]) -> str:
    attrs = _parse_drawio_directive_attrs(raw_attrs)
    fallback_title = ""
    fallback_svg = ""
    for line in inner_lines:
        m = re.search(r"!\[([^\]]*)\]\(([^)\s]+)\)", line)
        if m:
            fallback_title = m.group(1).strip()
            fallback_svg = m.group(2).strip()
            break

    d_id = (attrs.get("id") or attrs.get("diagramId") or "drawio-1").strip()
    d_title = (attrs.get("title") or fallback_title or "draw.io 架构图").strip()
    d_src = (attrs.get("src") or "").strip()
    d_svg = (attrs.get("svg") or fallback_svg or "").strip()
    page_svgs = [s.strip() for s in (attrs.get("pageSvgs") or "").split(",") if s.strip()]
    page_names = [s.strip() for s in (attrs.get("pageNames") or "").split("|") if s.strip()]
    page_ids = [s.strip() for s in (attrs.get("pageIds") or "").split("|") if s.strip()]
    try:
        pages = max(1, int(attrs.get("pages") or len(page_svgs) or 1))
    except ValueError:
        pages = max(1, len(page_svgs) or 1)
    needs_render = (attrs.get("needsRender") or "").strip().lower() in ("1", "true", "yes")

    return build_drawio_figure_html(
        diagram_id=d_id,
        title=d_title,
        src=d_src,
        svg=d_svg,
        pages=pages,
        page_svgs=page_svgs or ([d_svg] if d_svg else []),
        page_names=page_names or None,
        page_ids=page_ids or None,
        needs_render=needs_render,
    )


def _materialize_drawio_fences(source: str, rt: McpRuntime, source_id: str) -> str:
    """Persist any ```drawio fenced XML blocks via save_diagram_pair and rewrite them to :::drawio directives."""
    if not source or "drawio" not in source.lower():
        return source
    normalized = source.replace("\r\n", "\n").replace("\r", "\n")
    raw_lines = normalized.split("\n")
    open_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*([a-zA-Z0-9_+-]*)(?:[ \t]+(.*))?$")
    close_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*$")

    out_lines: list[str] = []
    li = 0
    while li < len(raw_lines):
        m = open_fence_re.match(raw_lines[li])
        if m:
            lang = (m.group(2) or "").strip().lower()
            meta_tail = (m.group(3) or "").strip()
            if lang == "drawio":
                body_lines: list[str] = []
                li += 1
                while li < len(raw_lines) and not close_fence_re.match(raw_lines[li]):
                    body_lines.append(raw_lines[li])
                    li += 1
                if li < len(raw_lines) and close_fence_re.match(raw_lines[li]):
                    li += 1
                raw_xml = "\n".join(body_lines).strip()
                fence_attrs = _parse_drawio_directive_attrs(meta_tail)
                title_hint = fence_attrs.get("title") or (meta_tail if meta_tail and "=" not in meta_tail else "") or "draw.io 架构图"
                diagram_id_hint = fence_attrs.get("id") or fence_attrs.get("diagramId") or None
                saved = save_diagram_pair(
                    rt.store,
                    rt.root,
                    source_id,
                    xml=raw_xml,
                    title=title_hint,
                    diagram_id=diagram_id_hint,
                )
                out_lines.append(build_drawio_markdown_snippet(saved))
                continue
        out_lines.append(raw_lines[li])
        li += 1
    return "\n".join(out_lines)


def _normalize_callout_type(raw: str) -> str | None:
    key = (raw or "").strip().lower()
    return _CALLOUT_ALIASES.get(key)


def render_markdown_to_html(source: str) -> str:
    """Server-side Markdown renderer aligned with src/lib/markdown.ts.

    Produces semantic HTML including .rich-mermaid, .rich-callout, and
    <details class="rich-details"> while preserving KaTeX delimiters verbatim.
    """
    normalized = (source or "").replace("\r\n", "\n").replace("\r", "\n")
    if not normalized.strip():
        return ""

    code_blocks: list[str] = []
    raw_lines = normalized.split("\n")
    processed_lines: list[str] = []
    open_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*([a-zA-Z0-9_+-]*)[ \t]*$")
    close_fence_re = re.compile(r"^[ \t]*(```|~~~)[ \t]*$")
    drawio_single_re = re.compile(r"^[ \t]*:::drawio\{([^}]*)\}:::[ \t]*$")
    drawio_open_re = re.compile(r"^[ \t]*:::drawio\{([^}]*)\}[ \t]*$")
    drawio_close_re = re.compile(r"^[ \t]*:::[ \t]*$")

    li = 0
    while li < len(raw_lines):
        single_drawio = drawio_single_re.match(raw_lines[li])
        if single_drawio:
            idx = len(code_blocks)
            code_blocks.append(_render_drawio_directive(single_drawio.group(1), []))
            processed_lines.append(f"\uE000CODE{idx}\uE001")
            li += 1
            continue

        open_drawio = drawio_open_re.match(raw_lines[li])
        if open_drawio:
            attr_str = open_drawio.group(1)
            inner_lines: list[str] = []
            li += 1
            while li < len(raw_lines) and not drawio_close_re.match(raw_lines[li]):
                inner_lines.append(raw_lines[li])
                li += 1
            if li < len(raw_lines) and drawio_close_re.match(raw_lines[li]):
                li += 1
            idx = len(code_blocks)
            code_blocks.append(_render_drawio_directive(attr_str, inner_lines))
            processed_lines.append(f"\uE000CODE{idx}\uE001")
            continue

        open_match = open_fence_re.match(raw_lines[li])
        if open_match:
            lang = (open_match.group(2) or "").strip().lower()
            body_lines: list[str] = []
            li += 1
            while li < len(raw_lines) and not close_fence_re.match(raw_lines[li]):
                body_lines.append(raw_lines[li])
                li += 1
            if li < len(raw_lines) and close_fence_re.match(raw_lines[li]):
                li += 1
            raw_code = "\n".join(body_lines)
            idx = len(code_blocks)
            if lang == "mermaid":
                code_blocks.append(
                    f'<div class="rich-mermaid" data-mermaid="{_esc_attr(raw_code.strip())}">'
                    f'<pre class="rich-mermaid-source"><code class="language-mermaid">{_esc_html(raw_code)}</code></pre>'
                    f"</div>"
                )
            else:
                cls = f' class="language-{_esc_attr(lang)}"' if lang else ""
                data_lang = f' data-lang="{_esc_attr(lang)}"' if lang else ""
                code_blocks.append(
                    f'<div class="code-copy-outer-scaffold"{data_lang}>'
                    f'<button type="button" class="code-copy-button" aria-label="复制代码"></button>'
                    f"<pre{data_lang}><code{cls}>{_esc_html(raw_code)}</code></pre></div>"
                )
            processed_lines.append(f"\uE000CODE{idx}\uE001")
        else:
            processed_lines.append(raw_lines[li])
            li += 1

    with_code = "\n".join(processed_lines)

    # Protect inline code spans before math extraction.
    inline_codes: list[str] = []

    def _stash_icode(match: re.Match[str]) -> str:
        val = match.group(1) if match.group(1) is not None else match.group(2)
        idx = len(inline_codes)
        inline_codes.append(f"<code>{_esc_html(val or '')}</code>")
        return f"\uE000ICODE{idx}\uE001"

    segments = re.split(r"(\uE000CODE\d+\uE001)", with_code)
    with_icodes = "".join(
        seg if re.fullmatch(r"\uE000CODE\d+\uE001", seg) else re.sub(r"``([^`\n]+?)``|`([^`\n]+)`", _stash_icode, seg)
        for seg in segments
    )

    math_tokens: list[str] = []

    def _stash_math(raw: str) -> str:
        idx = len(math_tokens)
        math_tokens.append(raw)
        return f"\uE000MATH{idx}\uE001"

    def _protect_math(text: str) -> str:
        out = re.sub(r"\$\$[\s\S]+?\$\$", lambda m: _stash_math(m.group(0)), text)
        out = re.sub(r"\\\[[\s\S]+?\\\]", lambda m: _stash_math(m.group(0)), out)
        out = re.sub(
            r"\\\([\s\S]+?\\\)",
            lambda m: _stash_math(f"$${m.group(0)[2:-2]}$$" if "\n" in m.group(0) else m.group(0)),
            out,
        )
        out = re.sub(r"(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$", lambda m: _stash_math(m.group(0)), out)
        return out

    protected = "".join(
        seg if re.fullmatch(r"\uE000(?:CODE|ICODE)\d+\uE001", seg) else _protect_math(seg)
        for seg in re.split(r"(\uE000(?:CODE|ICODE)\d+\uE001)", with_icodes)
    )

    def format_inline(raw: str) -> str:
        text = _esc_html(raw)
        text = re.sub(
            r"!\[([^\]]*)\]\(([^)\s]+)\)(?:\{#([\w.:-]+)\})?",
            lambda m: f'<img src="{_safe_url(m.group(2))}" alt="{m.group(1)}"' + (f' id="{m.group(3)}"' if m.group(3) else "") + " />",
            text,
        )
        text = re.sub(
            r"\[([^\]]+)\]\(([^)\s]+)\)",
            lambda m: f'<a href="{_safe_url(m.group(2))}" target="_blank" rel="noopener">{m.group(1)}</a>',
            text,
        )
        text = re.sub(r"\*\*([^*\n]+)\*\*", r"<strong>\1</strong>", text)
        text = re.sub(r"(^|\s)__([^_\n]+)__(?=\s|$|[.,!?;:。，！？；：])", r"\1<strong>\2</strong>", text)
        text = re.sub(r"\*([^*\n]+)\*", r"<em>\1</em>", text)
        text = re.sub(r"(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:。，！？；：])", r"\1<em>\2</em>", text)
        text = re.sub(r"~~([^~\n]+)~~", r"<del>\1</del>", text)
        text = re.sub(r"&lt;(sup|sub)&gt;([^<>\n]{1,40})&lt;/\1&gt;", r"<\1>\2</\1>", text)
        text = re.sub(r"&lt;br\s*/?&gt;", "<br />", text, flags=re.IGNORECASE)
        text = re.sub(r"\uE000ICODE(\d+)\uE001", lambda m: inline_codes[int(m.group(1))], text)
        text = re.sub(r"\uE000MATH(\d+)\uE001", lambda m: _esc_html(math_tokens[int(m.group(1))]), text)
        return text

    def render_blocks(block_lines: list[str]) -> str:
        blocks: list[str] = []
        i = 0
        n = len(block_lines)
        while i < n:
            line = block_lines[i]
            if not line.strip():
                i += 1
                continue

            code_match = re.fullmatch(r"\uE000CODE(\d+)\uE001", line.strip())
            if code_match:
                blocks.append(code_blocks[int(code_match.group(1))])
                i += 1
                continue

            # <details> ... </details>
            details_open = re.match(r"^\s*<details(\b[^>]*)?>\s*$", line, re.IGNORECASE)
            if details_open:
                attrs = details_open.group(1) or ""
                is_open = bool(re.search(r"\bopen\b", attrs, re.IGNORECASE))
                i += 1
                summary_text = "展开详情"
                inner_lines: list[str] = []
                depth = 1
                while i < n:
                    cur = block_lines[i]
                    if re.match(r"^\s*<details\b[^>]*>\s*$", cur, re.IGNORECASE):
                        depth += 1
                        inner_lines.append(cur)
                        i += 1
                        continue
                    if re.match(r"^\s*</details>\s*$", cur, re.IGNORECASE):
                        depth -= 1
                        i += 1
                        if depth == 0:
                            break
                        inner_lines.append(cur)
                        continue
                    if depth == 1 and not inner_lines:
                        sum_match = re.match(r"^\s*<summary\b[^>]*>(.*?)</summary>\s*$", cur, re.IGNORECASE)
                        if sum_match:
                            summary_text = sum_match.group(1).strip() or "展开详情"
                            i += 1
                            continue
                    inner_lines.append(cur)
                    i += 1
                inner_html = render_blocks(inner_lines) or "<p></p>"
                open_attr = ' open="open"' if is_open else ""
                blocks.append(
                    f'<details class="rich-details"{open_attr}>'
                    f'<summary class="rich-details-summary">{format_inline(summary_text)}</summary>'
                    f'<div class="rich-details-body">{inner_html}</div>'
                    f"</details>"
                )
                continue

            if re.match(r"^\s*(?:---|\*\*\*|___)\s*$", line):
                blocks.append("<hr />")
                i += 1
                continue

            heading = re.match(r"^(#{1,4})\s+(.+)$", line)
            if heading:
                level = min(4, max(2, 2 if len(heading.group(1)) == 1 else len(heading.group(1))))
                title = heading.group(2).strip()
                anchor = re.search(r"\s+\{#([\w.:-]+)\}$", title)
                attr = f' id="{anchor.group(1)}"' if anchor else ""
                if anchor:
                    title = title[:anchor.start()]
                blocks.append(f"<h{level}{attr}>{format_inline(title)}</h{level}>")
                i += 1
                continue

            # GFM Pipe Table
            if (
                "|" in line
                and i + 1 < n
                and re.match(r"^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$", block_lines[i + 1])
            ):
                def _split_cells(row: str) -> list[str]:
                    cleaned = row.strip().removeprefix("|").removesuffix("|")
                    return [c.replace("\\|", "|").strip() for c in re.split(r"(?<!\\)\|", cleaned)]

                headers = _split_cells(line)
                aligns = []
                for sep in _split_cells(block_lines[i + 1]):
                    left = sep.startswith(":")
                    right = sep.endswith(":")
                    if left and right:
                        aligns.append(' style="text-align:center"')
                    elif right:
                        aligns.append(' style="text-align:right"')
                    else:
                        aligns.append("")
                i += 2
                body_rows: list[list[str]] = []
                while i < n and block_lines[i].strip() and "|" in block_lines[i]:
                    body_rows.append(_split_cells(block_lines[i]))
                    i += 1
                thead = "<thead><tr>" + "".join(
                    f"<th{aligns[idx] if idx < len(aligns) else ''}>{format_inline(h)}</th>"
                    for idx, h in enumerate(headers)
                ) + "</tr></thead>"
                tbody = ""
                if body_rows:
                    tbody = "<tbody>" + "".join(
                        "<tr>" + "".join(
                            f"<td{aligns[idx] if idx < len(aligns) else ''}>{format_inline(r[idx] if idx < len(r) else '')}</td>"
                            for idx in range(len(headers))
                        ) + "</tr>"
                        for r in body_rows
                    ) + "</tbody>"
                blocks.append(f"<table>{thead}{tbody}</table>")
                continue

            # Blockquote or GitHub/Obsidian Callout (> [!type] Optional Title)
            if re.match(r"^\s*>\s?", line):
                quote_lines: list[str] = []
                while i < n and re.match(r"^\s*>\s?", block_lines[i]):
                    quote_lines.append(re.sub(r"^\s*>\s?", "", block_lines[i]))
                    i += 1
                callout_match = re.match(r"^\s*\[!([a-zA-Z]+)\]\s*(.*)$", quote_lines[0]) if quote_lines else None
                callout_type = _normalize_callout_type(callout_match.group(1)) if callout_match else None
                if callout_match and callout_type:
                    title_tail = callout_match.group(2).strip()
                    inner_quote_lines = quote_lines[1:]
                    parts_html: list[str] = []
                    if title_tail:
                        parts_html.append(f"<p><strong>{format_inline(title_tail)}</strong></p>")
                    body_html = render_blocks(inner_quote_lines)
                    if body_html:
                        parts_html.append(body_html)
                    if not parts_html:
                        parts_html.append("<p></p>")
                    blocks.append(f'<div class="rich-callout" data-callout="{callout_type}">{"".join(parts_html)}</div>')
                else:
                    blocks.append(f"<blockquote><p>{'<br />'.join(format_inline(q) for q in quote_lines)}</p></blockquote>")
                continue

            # Lists
            ul_match = re.match(r"^([ \t]*)[-*+]\s+(.*)$", line)
            ol_match = re.match(r"^([ \t]*)(\d+)\.\s+(.*)$", line)
            if ul_match or ol_match:
                ordered = bool(ol_match)
                items: list[str] = []
                start_num = int(ol_match.group(2)) if ol_match else 1
                while i < n:
                    cur = block_lines[i]
                    m = re.match(r"^([ \t]*)(\d+)\.\s+(.*)$", cur) if ordered else re.match(r"^([ \t]*)[-*+]\s+(.*)$", cur)
                    if not m:
                        break
                    text_part = m.group(3) if ordered else m.group(2)
                    items.append(f"<li>{format_inline(text_part)}</li>")
                    i += 1
                if ordered:
                    start_attr = f' start="{start_num}"' if start_num > 1 else ""
                    blocks.append(f"<ol{start_attr}>{''.join(items)}</ol>")
                else:
                    blocks.append(f"<ul>{''.join(items)}</ul>")
                continue

            # Paragraph
            para: list[str] = []
            while (
                i < n
                and block_lines[i].strip()
                and not re.fullmatch(r"\uE000CODE\d+\uE001", block_lines[i].strip())
                and not re.match(r"^\s*<details(\b[^>]*)?>\s*$", block_lines[i], re.IGNORECASE)
                and not re.match(r"^(#{1,4})\s+.+$", block_lines[i])
                and not re.match(r"^\s*>\s?", block_lines[i])
                and not re.match(r"^\s*[-*+]\s+", block_lines[i])
                and not re.match(r"^\s*\d+\.\s+", block_lines[i])
                and not re.match(r"^\s*(?:---|\*\*\*|___)\s*$", block_lines[i])
            ):
                para.append(format_inline(block_lines[i]))
                i += 1
            if not para and i < n:
                para.append(format_inline(block_lines[i]))
                i += 1
            blocks.append(f"<p>{'<br />'.join(para)}</p>")
        return "\n".join(blocks)

    return render_blocks(protected.split("\n"))


def encode_chapter_body(
    content: str | None,
    fmt: str = "markdown",
    *,
    rt: McpRuntime | None = None,
    source_id: str | None = None,
) -> str:
    if content is not None and not isinstance(content, str):
        raise ValueError("content 必须是字符串")
    fmt_clean = (fmt or "markdown").strip().lower()
    if fmt_clean not in ("markdown", "html"):
        raise ValueError("format 参数仅支持 'markdown' 或 'html'")
    if fmt_clean == "html":
        return content or ""
    md_source = content or ""
    if rt is not None and source_id:
        md_source = _materialize_drawio_fences(md_source, rt, source_id)
    rendered = render_markdown_to_html(md_source)
    return markdown_wrapper(md_source, rendered)


def _extract_chapter_raw_html(chapters: Chapters, source_id: str, page: dict[str, Any]) -> str:
    if page.get("edited"):
        try:
            return chapters.body(source_id, page["id"]).get("body", "")
        except LookupError:
            pass
    local_path = page.get("localPath")
    folder = page.get("snapshotFolder") or source_id
    if local_path:
        candidate = (chapters.root / folder / local_path).resolve()
        root_resolved = chapters.root.resolve()
        if candidate.is_relative_to(root_resolved) and candidate.is_file():
            try:
                return candidate.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                return ""
    return ""


def _extract_markdown_and_format(raw_html: str) -> tuple[str, str]:
    if not raw_html or not raw_html.strip():
        return "", "markdown"
    soup = BeautifulSoup(raw_html, "html.parser")
    top_tags = [c for c in soup.contents if getattr(c, "name", None)]
    if len(top_tags) == 1:
        first = top_tags[0]
        classes = set(first.get("class") or [])
        if "personal-markdown" in classes and first.has_attr("data-markdown"):
            return str(first.get("data-markdown") or ""), "markdown"
    return html_to_markdown(raw_html), "html"


def _strip_text(raw_html: str) -> str:
    if not raw_html:
        return ""
    md, fmt = _extract_markdown_and_format(raw_html)
    if fmt == "markdown":
        return md
    return BeautifulSoup(raw_html, "html.parser").get_text(" ", strip=True)


def _slugify_source_id(url: str, fallback: str = "web-source") -> str:
    parsed = urlsplit(url)
    host = (parsed.hostname or fallback).lower()
    slug = re.sub(r"[^a-z0-9]+", "-", host).strip("-")
    if not slug or not slug[0].isalnum():
        slug = fallback
    return slug[:48]


@dataclass(frozen=True)
class ToolSpec:
    name: str
    category: str
    description: str
    input_schema: dict[str, Any]
    handler: Callable[["McpRuntime", dict[str, Any]], Any]

    def mcp_descriptor(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "inputSchema": self.input_schema,
        }

    def ui_descriptor(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "category": self.category,
            "description": self.description,
            "inputSchema": self.input_schema,
        }


@dataclass
class McpRuntime:
    store: TaskStore
    chapters: Chapters
    imports: ImportQueue
    root: Path
    search: SearchIndex | None = None
    dictionary: Any = None
    review: ReviewService | None = None


# ---------------------------------------------------------------------------
# Tool handlers
# ---------------------------------------------------------------------------

def _enrich_source_group(
    store: TaskStore,
    source: dict[str, Any],
    group_map: dict[str, str] | None = None,
) -> dict[str, Any]:
    item = dict(source)
    gid = item.get("groupId") or None
    item["groupId"] = gid
    item["pinned"] = bool(item.get("pinned", False))
    if gid is None:
        item["groupName"] = None
    elif group_map is not None:
        item["groupName"] = group_map.get(gid)
    else:
        grp = store.get_source_group(gid)
        item["groupName"] = grp["name"] if grp else None
    return item


def _validate_optional_group_and_pin(
    store: TaskStore,
    args: dict[str, Any],
) -> tuple[bool, str | None, bool, bool | None]:
    has_group = "group_id" in args
    target_group: str | None = None
    if has_group:
        raw_group = args["group_id"]
        if raw_group is not None and not isinstance(raw_group, str):
            raise ValueError("书架 ID 应为文本或空")
        target_group = (raw_group or "").strip() or None
        if target_group is not None and not store.get_source_group(target_group):
            raise LookupError("目标书架不存在")

    has_pinned = "pinned" in args and args["pinned"] is not None
    pinned_val: bool | None = None
    if has_pinned:
        if not isinstance(args["pinned"], bool):
            raise ValueError("pinned 参数应为布尔值")
        pinned_val = args["pinned"]

    return has_group, target_group, has_pinned, pinned_val


def _tool_list_sources(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    include_archived = bool(args.get("include_archived", False))
    raw_group_filter = args.get("group_id")
    if raw_group_filter is not None and not isinstance(raw_group_filter, str):
        raise ValueError("group_id 应为字符串")
    group_filter = (raw_group_filter or "").strip() or None
    pinned_only = args.get("pinned_only", False)
    if pinned_only is None:
        pinned_only = False
    if not isinstance(pinned_only, bool):
        raise ValueError("pinned_only 参数应为布尔值")

    group_map = {g["id"]: g["name"] for g in rt.store.list_source_groups()}
    raw_active = rt.store.list_sources(archived=False)
    active: list[dict[str, Any]] = []
    for raw_item in raw_active:
        item = _enrich_source_group(rt.store, raw_item, group_map)
        if group_filter == "ungrouped":
            if item["groupId"] is not None:
                continue
        elif group_filter is not None:
            if item["groupId"] != group_filter:
                continue
        if pinned_only and not item["pinned"]:
            continue
        item["chapterCount"] = len(rt.chapters.list(item["id"])["pages"])
        active.append(item)

    result: dict[str, Any] = {"sources": active}
    if include_archived:
        archived = [_enrich_source_group(rt.store, s, group_map) for s in rt.store.list_sources(archived=True)]
        result["archivedSources"] = archived
    return result


def _tool_create_source(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    payload = {
        "id": args["id"],
        "name": args["name"],
        "homepage": args.get("homepage", ""),
        "description": args.get("description", ""),
        "kind": args.get("kind", "book"),
        "adapter": args.get("adapter", "auto"),
        "importMode": args.get("import_mode", "auto"),
    }
    source = SourceConfig.from_dict(payload)
    if rt.store.get_source(source.id):
        raise ValueError(f"资料源 '{source.id}' 已存在")
    has_group, target_group, has_pinned, pinned_val = _validate_optional_group_and_pin(rt.store, args)
    rt.imports.save_source(source, edit=False)
    if has_group and target_group is not None:
        rt.store.set_source_group(source.id, target_group)
    if has_pinned and pinned_val is True:
        rt.store.set_source_pinned(source.id, True)
    invalidate_source_frameworks_cache(source.id)
    saved = rt.store.get_source(source.id) or source.as_dict()
    return {"source": _enrich_source_group(rt.store, saved)}


def _tool_update_source(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    existing = rt.store.get_source(source_id)
    if not existing:
        raise LookupError("资料源不存在")
    has_group, target_group, has_pinned, pinned_val = _validate_optional_group_and_pin(rt.store, args)
    if (has_group or has_pinned) and rt.store.is_archived(source_id):
        raise LookupError("资料源不存在或已移入回收站")
    merged = dict(existing)
    for arg_key, cfg_key in (
        ("name", "name"),
        ("homepage", "homepage"),
        ("description", "description"),
        ("kind", "kind"),
        ("enabled", "enabled"),
        ("adapter", "adapter"),
        ("import_mode", "importMode"),
    ):
        if arg_key in args and args[arg_key] is not None:
            merged[cfg_key] = args[arg_key]
    from .models import resolve_preserved_source_origin
    merged["sourceOrigin"] = resolve_preserved_source_origin(existing, existing.get("sourceOrigin"))
    source = SourceConfig.from_dict(merged)
    rt.imports.save_source(source, edit=True)
    if has_group:
        rt.store.set_source_group(source_id, target_group)
    if has_pinned and pinned_val is not None:
        rt.store.set_source_pinned(source_id, pinned_val)
    invalidate_source_frameworks_cache(source.id)
    saved = rt.store.get_source(source.id) or source.as_dict()
    return {"source": _enrich_source_group(rt.store, saved)}


def _tool_list_source_groups(rt: McpRuntime, _args: dict[str, Any]) -> dict[str, Any]:
    groups = rt.store.list_source_groups()
    active_sources = rt.store.list_sources(archived=False)
    counts: dict[str, int] = {}
    ungrouped_count = 0
    pinned_count = 0
    for src in active_sources:
        gid = src.get("groupId")
        if gid:
            counts[gid] = counts.get(gid, 0) + 1
        else:
            ungrouped_count += 1
        if src.get("pinned"):
            pinned_count += 1
    enriched = [{**g, "sourceCount": counts.get(g["id"], 0)} for g in groups]
    return {
        "groups": enriched,
        "groupCount": len(enriched),
        "totalSources": len(active_sources),
        "ungroupedCount": ungrouped_count,
        "pinnedCount": pinned_count,
    }


def _tool_create_source_group(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    group = rt.store.create_source_group(args["name"])
    return {"group": {**group, "sourceCount": 0}}


def _tool_update_source_group(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    group_id = args["group_id"]
    name = args.get("name")
    sort_order = args.get("sort_order")
    if name is None and sort_order is None:
        raise ValueError("请至少提供 name 或 sort_order 中的一项")
    group = rt.store.update_source_group(group_id, name=name, sort_order=sort_order)
    active_sources = rt.store.list_sources(archived=False)
    source_count = sum(1 for s in active_sources if s.get("groupId") == group["id"])
    return {"group": {**group, "sourceCount": source_count}}


def _tool_delete_source_group(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    group_id = args["group_id"]
    res = rt.store.delete_source_group(group_id)
    return {"deleted": True, **res}


def _tool_set_source_group(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    group_id = args.get("group_id")
    updated = rt.store.set_source_group(source_id, group_id)
    return {"source": _enrich_source_group(rt.store, updated)}


def _tool_set_source_pinned(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    pinned = args["pinned"]
    updated = rt.store.set_source_pinned(source_id, pinned)
    return {"source": _enrich_source_group(rt.store, updated)}


def _tool_archive_source(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    rt.imports.archive_source(source_id)
    invalidate_source_frameworks_cache(source_id)
    return {"archived": True, "sourceId": source_id}


def _tool_restore_source(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    with rt.imports.lock:
        rt.store.set_archived(source_id, False)
        invalidate_source_frameworks_cache(source_id)
        restored = rt.store.get_source(source_id)
        return {"restored": True, "source": _enrich_source_group(rt.store, restored) if restored else None}


def _tool_list_trash(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    archived_sources = list_source_trash(rt.store, rt.root, rt.store.path.parent)
    deleted_chapters: list[dict[str, Any]] = []
    source_id = args.get("source_id")
    if source_id:
        if not rt.store.get_source(source_id):
            raise LookupError("资料源不存在")
        deleted_chapters = rt.chapters.list(source_id)["trash"]
    return {
        "archivedSources": archived_sources,
        "deletedChapters": deleted_chapters,
    }


def _tool_purge_source(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    return rt.imports.purge_source(source_id)


def _require_active_source(rt: McpRuntime, source_id: str) -> dict[str, Any]:
    source = rt.store.get_source(source_id)
    if not source or rt.store.is_archived(source_id):
        raise LookupError("资料源不存在或已移入回收站")
    return source


def _tool_list_chapters(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    _require_active_source(rt, source_id)
    data = rt.chapters.list(source_id)
    res: dict[str, Any] = {
        "sourceId": source_id,
        "pages": data["pages"],
        "count": len(data["pages"]),
    }
    if args.get("include_trash"):
        res["trash"] = data["trash"]
    return res


def _tool_get_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    catalog = rt.chapters.list(source_id)["pages"]
    page = next((p for p in catalog if p["id"] == page_id), None)
    if not page:
        raise LookupError("章节不存在")
    raw_html = _extract_chapter_raw_html(rt.chapters, source_id, page)
    markdown, fmt = _extract_markdown_and_format(raw_html)
    result: dict[str, Any] = {
        "id": page["id"],
        "sourceId": source_id,
        "title": page["title"],
        "parentId": page.get("parentId"),
        "order": page.get("order"),
        "revision": page.get("revision", 0),
        "edited": bool(page.get("edited")),
        "format": fmt,
        "markdown": markdown,
    }
    if args.get("include_html"):
        result["html"] = raw_html
    return result


def _get_search_index(rt: McpRuntime) -> SearchIndex:
    idx = rt.search or getattr(rt.store, "search_index", None)
    if idx is None:
        idx = SearchIndex(rt.store, rt.chapters, rt.root)
        rt.store.search_index = idx
        rt.search = idx
    if not idx.is_ready() and not idx.status().get("building"):
        idx.ensure_ready_sync()
    return idx


def _tool_search_library(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    query = str(args.get("query") or "").strip()
    if not query:
        raise ValueError("query 不能为空")
    source_filter = args.get("source_id")
    if source_filter:
        _require_active_source(rt, source_filter)
    group_filter = args.get("group_id")
    if group_filter is not None and not isinstance(group_filter, str):
        raise ValueError("group_id 应为文本")
    limit = max(1, min(100, int(args.get("limit") or 20)))

    raw_types = args.get("types")
    if raw_types is None:
        types: list[str] | str = ["chapter"]
    elif isinstance(raw_types, (list, str)):
        types = raw_types
    else:
        raise ValueError("types 应为字符串列表")

    cloze_only = bool(args.get("cloze_only", False))
    tag = args.get("tag")
    if tag is not None and not isinstance(tag, str):
        raise ValueError("tag 应为文本")
    color = args.get("color")
    if color is not None and not isinstance(color, str):
        raise ValueError("color 应为文本")

    idx = _get_search_index(rt)
    res = idx.search(
        query,
        types=types,
        source_id=source_filter or None,
        group_id=group_filter or None,
        cloze_only=cloze_only,
        tag=tag or None,
        color=color or None,
        limit=limit,
    )

    matches: list[dict[str, Any]] = []
    for item in res["items"]:
        entry: dict[str, Any] = {
            "sourceId": item["sourceId"],
            "sourceName": item["sourceName"],
            "pageId": item["pageId"],
            "title": item["title"],
            "parentId": item["parentId"],
            "matchedIn": item["matchedIn"],
            "snippet": item["snippet"],
            "docType": item["docType"],
            "score": item["score"],
        }
        if item["docType"] == "note":
            meta = item.get("meta") or {}
            entry["noteId"] = meta.get("noteId") or item.get("itemId")
            entry["tags"] = meta.get("tags") or []
            entry["color"] = meta.get("color") or "amber"
            entry["cloze"] = bool(meta.get("cloze"))
        matches.append(entry)
    return {"query": query, "count": len(matches), "matches": matches}


def _tool_create_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    _require_active_source(rt, source_id)
    title = args["title"]
    content = args.get("content", "")
    fmt = args.get("format", "markdown")
    body = encode_chapter_body(content, fmt, rt=rt, source_id=source_id)
    payload: dict[str, Any] = {
        "title": title,
        "body": body,
    }
    if "parent_id" in args and args["parent_id"] is not None:
        payload["parentId"] = args["parent_id"]
    if "after_id" in args and args["after_id"] is not None:
        payload["afterId"] = args["after_id"]
    res = rt.chapters.change(source_id, None, "create", payload)
    invalidate_source_frameworks_cache(source_id)
    return {
        "id": res["id"],
        "sourceId": source_id,
        "title": title.strip() if isinstance(title, str) else title,
        "parentId": payload.get("parentId"),
        "format": (fmt or "markdown").lower(),
    }


def _tool_batch_create_chapters(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    _require_active_source(rt, source_id)
    items = args.get("chapters")
    if not isinstance(items, list) or not items:
        raise ValueError("chapters 必须是非空数组")
    default_format = args.get("default_format", "markdown")
    if (default_format or "markdown").strip().lower() not in ("markdown", "html"):
        raise ValueError("default_format 仅支持 'markdown' 或 'html'")

    # Pre-validate the entire batch before creating any chapters so malformed
    # later entries never leave a half-created tree behind.
    seen_keys: set[str] = set()
    existing_page_ids = {p["id"] for p in rt.chapters.list(source_id)["pages"]}

    def _validate_one(item: Any) -> None:
        if not isinstance(item, dict):
            raise ValueError("chapters 每一项必须是对象")
        title = item.get("title")
        if not isinstance(title, str) or not title.strip():
            raise ValueError("章节标题不能为空")
        content_val = item.get("content")
        if content_val is not None and not isinstance(content_val, str):
            raise ValueError("content 必须是字符串")
        fmt = (item.get("format") or default_format or "markdown").strip().lower()
        if fmt not in ("markdown", "html"):
            raise ValueError("format 参数仅支持 'markdown' 或 'html'")
        if "parent_key" in item and item["parent_key"] is not None and str(item["parent_key"]).strip():
            pkey = str(item["parent_key"]).strip()
            if pkey not in seen_keys:
                raise ValueError(f"parent_key '{pkey}' 尚未创建，请按父节点先于子节点的顺序排列")
        elif "parent_id" in item and item["parent_id"] is not None:
            pid = item["parent_id"]
            if not isinstance(pid, str) or pid not in existing_page_ids:
                raise ValueError("上级目录不存在")
        key = item.get("key")
        if key is not None and str(key).strip():
            seen_keys.add(str(key).strip())
        children = item.get("children")
        if children is not None and not isinstance(children, list):
            raise ValueError("children 必须是数组")
        if isinstance(children, list):
            for child in children:
                _validate_one(child)

    for root_item in items:
        _validate_one(root_item)

    id_map: dict[str, str] = {}
    created: list[dict[str, Any]] = []

    def _create_one(item: dict[str, Any], inherited_parent: str | None) -> None:
        title = item["title"]
        fmt = item.get("format") or default_format
        body = encode_chapter_body(item.get("content") or "", fmt, rt=rt, source_id=source_id)

        parent_id = inherited_parent
        if "parent_key" in item and item["parent_key"] is not None and str(item["parent_key"]).strip():
            pkey = str(item["parent_key"]).strip()
            parent_id = id_map[pkey]
        elif "parent_id" in item and item["parent_id"] is not None:
            parent_id = item["parent_id"]

        payload: dict[str, Any] = {"title": title, "body": body}
        if parent_id is not None:
            payload["parentId"] = parent_id
        res = rt.chapters.change(source_id, None, "create", payload)
        new_id = res["id"]
        key = item.get("key")
        if key is not None and str(key).strip():
            id_map[str(key).strip()] = new_id
        created.append({
            "key": str(key).strip() if key is not None and str(key).strip() else None,
            "id": new_id,
            "title": title.strip(),
            "parentId": parent_id,
        })
        children = item.get("children")
        if isinstance(children, list):
            for child in children:
                _create_one(child, new_id)

    try:
        for root_item in items:
            _create_one(root_item, None)
    finally:
        if created:
            invalidate_source_frameworks_cache(source_id)
    return {
        "sourceId": source_id,
        "createdCount": len(created),
        "idMap": id_map,
        "chapters": created,
    }


def _tool_update_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    payload: dict[str, Any] = {}
    if "title" in args and args["title"] is not None:
        payload["title"] = args["title"]
    if "content" in args and args["content"] is not None:
        payload["body"] = encode_chapter_body(args["content"], args.get("format", "markdown"), rt=rt, source_id=source_id)
    if "parent_id" in args:
        payload["parentId"] = args["parent_id"]
    if "after_id" in args and args["after_id"] is not None:
        payload["afterId"] = args["after_id"]
    if not payload:
        raise ValueError("请至少提供一个要更新的字段（title/content/parent_id/after_id）")
    res = rt.chapters.change(source_id, page_id, "update", payload, origin="mcp")
    invalidate_source_frameworks_cache(source_id)
    return {"id": res["id"], "sourceId": source_id, "updated": True}


def _tool_append_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    addition = args.get("content")
    if not isinstance(addition, str) or not addition:
        raise ValueError("content 必须是非空字符串")
    raw_sep = args.get("separator")
    separator = "\n\n" if raw_sep is None else str(raw_sep)
    fmt = (args.get("format") or "markdown").strip().lower()
    _require_active_source(rt, source_id)
    catalog = rt.chapters.list(source_id)["pages"]
    page = next((p for p in catalog if p["id"] == page_id), None)
    if not page:
        raise LookupError("章节不存在")

    raw_html = _extract_chapter_raw_html(rt.chapters, source_id, page)
    existing_md, existing_fmt = _extract_markdown_and_format(raw_html)
    if fmt == "markdown":
        combined_md = f"{existing_md}{separator}{addition}" if existing_md.strip() else addition
        new_body = encode_chapter_body(combined_md, "markdown", rt=rt, source_id=source_id)
    elif fmt == "html":
        base_html = raw_html if existing_fmt == "html" else render_markdown_to_html(existing_md)
        new_body = f"{base_html}\n{addition}" if base_html.strip() else addition
    else:
        raise ValueError("format 参数仅支持 'markdown' 或 'html'")

    res = rt.chapters.change(source_id, page_id, "update", {"body": new_body}, origin="mcp")
    invalidate_source_frameworks_cache(source_id)
    return {"id": res["id"], "sourceId": source_id, "appended": True, "format": fmt}


def _tool_delete_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    res = rt.chapters.change(source_id, page_id, "delete", {})
    invalidate_source_frameworks_cache(source_id)
    return {"id": res["id"], "sourceId": source_id, "deleted": True}


def _tool_restore_chapter(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    res = rt.chapters.change(source_id, page_id, "restore", {})
    invalidate_source_frameworks_cache(source_id)
    return {"id": res["id"], "sourceId": source_id, "restored": True}


def _tool_reorder_chapters(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    parent_id = args.get("parent_id")
    sibling_ids = args.get("sibling_ids")
    if not isinstance(sibling_ids, list) or not all(isinstance(s, str) for s in sibling_ids):
        raise ValueError("sibling_ids 必须是章节 ID 字符串数组")
    res = rt.chapters.reorder(source_id, page_id, parent_id, sibling_ids)
    invalidate_source_frameworks_cache(source_id)
    return {"sourceId": source_id, **res}


def _tool_list_chapter_history(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    data = rt.chapters.list_history(source_id, page_id)
    return {
        "sourceId": source_id,
        "pageId": page_id,
        "count": len(data["items"]),
        "items": data["items"],
    }


def _tool_restore_chapter_history(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    raw_hid = args.get("history_id")
    if type(raw_hid) is not int or raw_hid <= 0:
        raise ValueError("history_id 必须是正整数")
    raw_rev = args.get("revision")
    if raw_rev is not None and type(raw_rev) is not int:
        raise ValueError("revision 必须是整数")
    res = rt.chapters.restore_history(source_id, page_id, raw_hid, expected_revision=raw_rev)
    return {"restored": True, **res}


def _tool_get_reading_state(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    _require_active_source(rt, source_id)
    page_id = args.get("page_id")
    if page_id:
        return rt.chapters.reading_state(source_id, page_id)
    return rt.chapters.list_reading_states(source_id)


def _tool_update_reading_state(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    changes = {
        k: args[k]
        for k in ("note", "progress", "bookmarked", "review_flag", "plan")
        if k in args and args[k] is not None
    }
    if not changes:
        raise ValueError("请至少提供 note、progress、bookmarked、review_flag 或 plan 中的一项")
    return rt.chapters.reading_state(source_id, page_id, changes)


def _get_review_service(rt: McpRuntime) -> ReviewService:
    if rt.review is not None:
        return rt.review
    svc = ReviewService(rt.store, rt.chapters, rt.dictionary)
    rt.review = svc
    return svc


def _tool_list_annotations(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    raw_source = args.get("source_id")
    if raw_source is not None and not isinstance(raw_source, str):
        raise ValueError("source_id 应为文本")
    source_id = (raw_source or "").strip() or None
    if source_id:
        _require_active_source(rt, source_id)
    page_id = args.get("page_id") or None
    color = args.get("color") or None
    tag = args.get("tag") or None
    query = args.get("query") or None
    cloze_only = bool(args.get("cloze_only", False))
    notes = rt.store.list_notes_filtered(
        source_id=source_id,
        page_id=page_id,
        color=color,
        tag=tag,
        query=query,
        cloze_only=cloze_only,
    )
    return {"sourceId": source_id, "count": len(notes), "annotations": notes}


def _tool_create_annotation(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args["page_id"]
    _require_active_source(rt, source_id)
    with rt.imports.lock:
        rt.chapters.require_visible(source_id, page_id)
        page_title = args.get("page_title")
        if not page_title:
            pages = rt.chapters.list(source_id)["pages"]
            matched = next((p for p in pages if p["id"] == page_id), None)
            page_title = matched["title"] if matched else ""
        note_payload = {
            "id": args.get("id") or f"note-{uuid.uuid4()}",
            "source_id": source_id,
            "page_id": page_id,
            "page_title": page_title,
            "quote": args.get("quote", ""),
            "content": args.get("content", ""),
            "color": args.get("color", "amber"),
            "style": args.get("style", "highlight"),
            "tags": args.get("tags", []),
            "cloze": args.get("cloze", False),
            "anchor": args.get("anchor"),
        }
        saved = rt.store.save_note(note_payload)
    return {"annotation": saved}


def _tool_update_annotation(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    annotation_id = args["annotation_id"]
    existing = rt.store.get_note(annotation_id)
    if not existing:
        raise LookupError("标注不存在")
    changes = {
        k: args[k]
        for k in ("quote", "content", "color", "style", "tags", "cloze", "page_title", "anchor")
        if k in args
    }
    if not changes:
        raise ValueError("请至少提供一个要更新的标注字段")
    with rt.imports.lock:
        rt.chapters.require_visible(existing["source_id"], existing["page_id"])
        saved = rt.store.update_note(annotation_id, changes)
    return {"annotation": saved}


def _tool_delete_annotation(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    annotation_id = args["annotation_id"]
    rt.store.delete_note(annotation_id)
    return {"deleted": True, "id": annotation_id}


def _tool_batch_create_annotations(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    _require_active_source(rt, source_id)
    items = args.get("items")
    if not isinstance(items, list) or not items:
        raise ValueError("items 必须是非空数组")
    on_conflict = str(args.get("on_conflict") or "skip").strip().lower()
    if on_conflict not in ("skip", "merge", "error"):
        raise ValueError("on_conflict 仅支持 skip、merge 或 error")

    pages = rt.chapters.list(source_id)["pages"]
    page_titles = {p["id"]: p["title"] for p in pages}

    results: list[dict[str, Any]] = []
    created_count = 0
    merged_count = 0
    skipped_count = 0
    error_count = 0

    with rt.imports.lock:
        for idx, item in enumerate(items):
            if not isinstance(item, dict):
                if on_conflict == "error":
                    raise ValueError(f"第 {idx} 项标注必须是对象")
                error_count += 1
                results.append({"index": idx, "status": "error", "error": "标注项必须是对象"})
                continue
            page_id = str(item.get("page_id") or "").strip()
            quote = item.get("quote")
            if not page_id or not isinstance(quote, str) or not quote.strip():
                msg = "每条标注必须包含非空 page_id 与 quote"
                if on_conflict == "error":
                    raise ValueError(f"第 {idx} 项：{msg}")
                error_count += 1
                results.append({"index": idx, "status": "error", "error": msg})
                continue
            try:
                rt.chapters.require_visible(source_id, page_id)
                page_title = item.get("page_title") or page_titles.get(page_id, "")
                note_id = item.get("id") or f"note-{uuid.uuid4()}"
                note_payload = {
                    "id": note_id,
                    "source_id": source_id,
                    "page_id": page_id,
                    "page_title": page_title,
                    "quote": quote,
                    "content": item.get("content", ""),
                    "color": item.get("color", "amber"),
                    "style": item.get("style", "highlight"),
                    "tags": item.get("tags", []),
                    "cloze": item.get("cloze", False),
                    "anchor": item.get("anchor"),
                }
                saved = rt.store.save_note(note_payload, allow_anchor_merge=(on_conflict == "merge"))
                status = "merged" if (on_conflict == "merge" and saved["id"] != note_id) else "created"
                if status == "merged":
                    merged_count += 1
                else:
                    created_count += 1
                results.append({"index": idx, "status": status, "annotation": saved})
            except NoteConflict as exc:
                if on_conflict == "skip":
                    skipped_count += 1
                    results.append({"index": idx, "status": "skipped", "error": str(exc)})
                elif on_conflict == "error":
                    raise
                else:
                    error_count += 1
                    results.append({"index": idx, "status": "error", "error": str(exc)})
            except (ValueError, LookupError, ChapterConflict) as exc:
                if on_conflict == "error":
                    raise
                error_count += 1
                results.append({"index": idx, "status": "error", "error": str(exc)})

    return {
        "sourceId": source_id,
        "createdCount": created_count,
        "mergedCount": merged_count,
        "skippedCount": skipped_count,
        "errorCount": error_count,
        "results": results,
    }


def _tool_list_review_queue(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    raw_source = args.get("source_id")
    if raw_source is not None and not isinstance(raw_source, str):
        raise ValueError("source_id 应为文本")
    source_id = (raw_source or "").strip() or None
    if source_id:
        _require_active_source(rt, source_id)
    types = args.get("types")
    due_only = bool(args.get("due_only", True))
    limit = max(1, min(500, int(args.get("limit") or 50)))
    return _get_review_service(rt).list_queue(
        source_id=source_id,
        types=types,
        due_only=due_only,
        limit=limit,
    )


def _tool_submit_review_result(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    return _get_review_service(rt).submit_review(
        args["item_type"],
        args["item_id"],
        args["rating"],
    )


def _tool_list_vocabulary(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    query = args.get("query") or None
    source_id = args.get("source_id") or None
    mastered = args.get("mastered")
    if mastered is not None and not isinstance(mastered, bool):
        raise ValueError("mastered 参数应为布尔值")
    limit = max(1, min(500, int(args.get("limit") or 100)))
    return _get_review_service(rt).list_vocabulary(
        query=query,
        source_id=source_id,
        mastered=mastered,
        limit=limit,
    )


def _tool_save_vocabulary(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    return _get_review_service(rt).save_vocabulary(
        args["word"],
        phonetic=args.get("phonetic"),
        meanings=args.get("meanings"),
        tags=args.get("tags"),
        lemma=args.get("lemma"),
        lemma_hint=args.get("lemma_hint"),
        source_id=args.get("source_id"),
        page_id=args.get("page_id"),
        page_title=args.get("page_title"),
        context_snippet=args.get("context_snippet"),
        note=args.get("note"),
        mastered=args.get("mastered"),
    )


def _tool_delete_vocabulary(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    return _get_review_service(rt).delete_vocabulary(
        vocab_id=args.get("vocab_id"),
        word=args.get("word"),
    )


def _tool_upload_asset_base64(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    filename = str(args.get("filename") or "")
    raw = str(args.get("data_base64") or "").strip()
    if not raw:
        raise ValueError("data_base64 不能为空")
    header = ""
    encoded = raw
    if encoded.startswith("data:"):
        header, _, encoded = encoded.partition(",")
    content_type = str(args.get("content_type") or (header[5:].split(";", 1)[0] if header.startswith("data:") else ""))
    cleaned_b64 = re.sub(r"\s+", "", encoded)
    if not cleaned_b64:
        raise ValueError("data_base64 不能为空")
    try:
        binary = base64.b64decode(cleaned_b64, validate=True)
    except Exception as exc:
        raise ValueError("data_base64 不是有效的 Base64 数据") from exc
    return save_source_asset(
        rt.store,
        rt.root,
        source_id,
        filename=filename,
        content_type=content_type,
        data=binary,
    )


def _tool_probe_video_qualities(_rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    from .video_import import probe_video

    url = str(args.get("url") or "").strip()
    if not url:
        raise ValueError("url 不能为空")
    proxy = str(args.get("proxy") or "").strip()
    return probe_video(url, proxy=proxy)


def _tool_import_url(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    url = str(args.get("url") or "").strip()
    if not url:
        raise ValueError("url 不能为空")
    raw_selected = args.get("selected_episodes")
    if raw_selected is None:
        raw_selected = args.get("episode_indices")
    selected_episodes: list[str] | None = None
    if raw_selected is not None:
        if not isinstance(raw_selected, list):
            raise ValueError("selected_episodes / episode_indices 应为数组")
        selected_episodes = [str(item).strip() for item in raw_selected if str(item).strip()]
    source_id = str(args.get("source_id") or "").strip() or _slugify_source_id(url)
    existing = rt.store.get_source(source_id)
    if existing:
        cfg_dict = dict(existing)
        cfg_dict["homepage"] = url
        if args.get("name"):
            cfg_dict["name"] = args["name"]
        if "description" in args and args["description"] is not None:
            cfg_dict["description"] = args["description"]
        if args.get("import_mode"):
            cfg_dict["importMode"] = args["import_mode"]
        if args.get("crawl_pattern"):
            cfg_dict["crawlPattern"] = args["crawl_pattern"]
        if args.get("video_quality") is not None:
            cfg_dict["videoQuality"] = str(args["video_quality"])
        if selected_episodes is not None:
            cfg_dict["selectedEpisodes"] = selected_episodes
    else:
        cfg_dict = {
            "id": source_id,
            "name": args.get("name") or urlsplit(url).hostname or source_id,
            "homepage": url,
            "description": args.get("description", ""),
            "kind": args.get("kind", "website"),
            "importMode": args.get("import_mode", "auto"),
            "crawlPattern": args.get("crawl_pattern", "**"),
            "videoQuality": str(args.get("video_quality") or ""),
            "selectedEpisodes": selected_episodes or [],
        }
    source = SourceConfig.from_dict(cfg_dict)
    invalidate_source_frameworks_cache(source.id)
    task = rt.imports.start(source)
    return {"task": task, "sourceId": source.id}


def _tool_list_import_tasks(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    _, tasks = rt.imports.snapshot()
    items = list(tasks) if isinstance(tasks, list) else []
    source_id = args.get("source_id")
    status = args.get("status")
    if source_id:
        items = [t for t in items if t.get("sourceId") == source_id]
    if status:
        items = [t for t in items if t.get("status") == status]
    limit = max(1, min(200, int(args.get("limit") or 50)))
    items = items[:limit]
    return {"count": len(items), "tasks": items}


def _tool_export_source_markdown(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = args["source_id"]
    page_id = args.get("page_id")
    framework = args.get("framework")
    variant = args.get("variant")
    if page_id:
        filename, md_text = export_chapter_markdown(rt.store, rt.chapters, source_id, page_id, framework, variant)
    else:
        filename, md_text = export_source_markdown(rt.store, rt.chapters, source_id, framework, variant)
    return {
        "sourceId": source_id,
        "pageId": page_id,
        "filename": filename,
        "markdown": md_text,
    }


def _extract_chapter_diagrams(raw_html: str) -> list[dict[str, Any]]:
    if not raw_html or not raw_html.strip():
        return []
    soup = BeautifulSoup(raw_html, "html.parser")
    items: list[dict[str, Any]] = []
    for idx, fig in enumerate(soup.select("figure.rich-drawio")):
        d_id = str(fig.get("data-drawio-id") or f"drawio-{idx + 1}").strip()
        d_title = str(fig.get("data-drawio-title") or "").strip()
        if not d_title:
            cap = fig.find("figcaption")
            d_title = cap.get_text().strip() if cap else "draw.io 架构图"
        d_src = str(fig.get("data-drawio-raw-src") or fig.get("data-drawio-src") or "").strip()
        d_svg = str(fig.get("data-drawio-raw-svg") or fig.get("data-drawio-svg") or "").strip()
        if not d_svg:
            img = fig.find("img")
            d_svg = str(img.get("src") or "").strip() if img else ""
        page_svgs = [s.strip() for s in str(fig.get("data-drawio-raw-page-svgs") or fig.get("data-drawio-page-svgs") or "").split(",") if s.strip()]
        if not page_svgs and d_svg:
            page_svgs = [d_svg]
        page_names = [s.strip() for s in str(fig.get("data-drawio-page-names") or "").split("|") if s.strip()]
        page_ids = [s.strip() for s in str(fig.get("data-drawio-page-ids") or "").split("|") if s.strip()]
        try:
            pages = max(1, int(str(fig.get("data-drawio-pages") or len(page_svgs) or 1).strip()))
        except ValueError:
            pages = max(1, len(page_svgs))
        needs_render = str(fig.get("data-drawio-needs-render") or "").strip() == "1"
        items.append(
            {
                "diagramId": d_id,
                "title": d_title,
                "drawioUrl": d_src,
                "svgUrl": d_svg,
                "pages": pages,
                "pageSvgs": page_svgs,
                "pageNames": page_names or [f"Page-{i + 1}" for i in range(pages)],
                "pageIds": page_ids or [f"page-{i + 1}" for i in range(pages)],
                "needsClientRender": needs_render,
            }
        )
    return items


def _resolve_drawio_asset_path(root: Path, source_id: str, drawio_url: str) -> Path:
    raw = (drawio_url or "").strip()
    if not raw:
        raise ValueError("drawio_url 不能为空")
    parsed_path = unquote(urlsplit(raw).path).strip()
    # Accept /content/<source_id>/assets/<file>.drawio or assets/<file>.drawio
    prefix = f"/content/{source_id}/assets/"
    if parsed_path.startswith(prefix):
        rel_name = parsed_path[len(prefix) :]
    elif parsed_path.startswith("assets/"):
        rel_name = parsed_path[len("assets/") :]
    elif parsed_path.startswith("../assets/"):
        rel_name = parsed_path[len("../assets/") :]
    else:
        raise ValueError("drawio_url 必须指向当前资料源 assets/ 目录下的 .drawio 文件")
    if not rel_name or "/" in rel_name or "\\" in rel_name or ".." in rel_name or not rel_name.lower().endswith(".drawio"):
        raise ValueError("无效的 .drawio 文件路径")
    assets_dir = (root.resolve() / source_id / "assets").resolve()
    target = (assets_dir / rel_name).resolve()
    if not target.is_relative_to(assets_dir) or not target.is_file():
        raise LookupError("图表源文件不存在")
    return target


def _upsert_diagram_in_markdown(existing_md: str, diagram_id: str, snippet: str, insert_mode: str) -> str:
    if insert_mode == "replace" and diagram_id:
        pattern = re.compile(
            r"^[ \t]*:::drawio\{[^}]*?\bid\s*=\s*(?:\"" + re.escape(diagram_id) + r"\"|'" + re.escape(diagram_id) + r"'|" + re.escape(diagram_id) + r")[^}]*\}(?::::|[ \t]*\n[\s\S]*?\n[ \t]*:::)[ \t]*$",
            re.MULTILINE,
        )
        replaced, count = pattern.subn(lambda _m: snippet, existing_md, count=1)
        if count > 0:
            return replaced
    return f"{existing_md.rstrip()}\n\n{snippet}" if existing_md.strip() else snippet


def _upsert_diagram_in_html(existing_html: str, diagram_id: str, figure_html: str, insert_mode: str) -> str:
    soup = BeautifulSoup(existing_html or "", "html.parser")
    new_node = BeautifulSoup(figure_html, "html.parser").find("figure")
    if new_node is None:
        return f"{existing_html}\n{figure_html}" if existing_html.strip() else figure_html
    if insert_mode == "replace" and diagram_id:
        for fig in soup.select("figure.rich-drawio"):
            if str(fig.get("data-drawio-id") or "").strip() == diagram_id:
                fig.replace_with(new_node)
                return str(soup)
    # Append to <main> if present, else root
    container = soup.find("main") or soup
    container.append(new_node)
    return str(soup)


def _tool_save_diagram(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = str(args.get("source_id") or "").strip()
    _require_active_source(rt, source_id)
    xml = args.get("xml")
    if not isinstance(xml, str) or not xml.strip():
        raise ValueError("xml 必须是非空字符串")
    title = str(args.get("title") or "").strip() or "draw.io 架构图"
    diagram_id = str(args.get("diagram_id") or "").strip() or None
    svg = args.get("svg")
    if svg is not None and not isinstance(svg, str):
        raise ValueError("svg 必须是字符串")
    page_svgs = args.get("page_svgs")
    if page_svgs is not None:
        if not isinstance(page_svgs, list) or not all(isinstance(s, str) for s in page_svgs):
            raise ValueError("page_svgs 必须是字符串数组")
    page_id = str(args.get("page_id") or "").strip() or None
    insert_mode = str(args.get("insert_mode") or "replace").strip().lower()
    if insert_mode not in ("replace", "append"):
        raise ValueError("insert_mode 仅支持 'replace' 或 'append'")

    saved = save_diagram_pair(
        rt.store,
        rt.root,
        source_id,
        xml=xml,
        svg=svg,
        page_svgs=page_svgs,
        title=title,
        diagram_id=diagram_id,
    )
    md_snippet = build_drawio_markdown_snippet(saved)
    fig_html = build_drawio_figure_html(
        diagram_id=saved["diagramId"],
        title=saved["title"],
        src=saved["drawioUrl"],
        svg=saved["svgUrl"],
        pages=saved["pages"],
        page_svgs=saved["pageSvgs"],
        page_names=saved["pageNames"],
        page_ids=saved["pageIds"],
        needs_render=saved["needsClientRender"],
    )

    page_updated = False
    if page_id:
        catalog = rt.chapters.list(source_id)["pages"]
        page = next((p for p in catalog if p["id"] == page_id), None)
        if not page:
            raise LookupError("章节不存在")
        raw_html = _extract_chapter_raw_html(rt.chapters, source_id, page)
        existing_md, existing_fmt = _extract_markdown_and_format(raw_html)
        if existing_fmt == "markdown":
            next_md = _upsert_diagram_in_markdown(existing_md, saved["diagramId"], md_snippet, insert_mode)
            new_body = encode_chapter_body(next_md, "markdown")
        else:
            new_body = _upsert_diagram_in_html(raw_html, saved["diagramId"], fig_html, insert_mode)
        rt.chapters.change(source_id, page_id, "update", {"body": new_body, "revision": page.get("revision", 0)}, origin="mcp")
        invalidate_source_frameworks_cache(source_id)
        page_updated = True

    return {
        **saved,
        "markdownSnippet": md_snippet,
        "pageId": page_id,
        "pageUpdated": page_updated,
    }


def _tool_get_diagram(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = str(args.get("source_id") or "").strip()
    _require_active_source(rt, source_id)
    drawio_url = str(args.get("drawio_url") or "").strip()
    page_id = str(args.get("page_id") or "").strip()
    diagram_id = str(args.get("diagram_id") or "").strip()

    meta: dict[str, Any] | None = None
    if not drawio_url:
        if not page_id:
            raise ValueError("请提供 drawio_url，或提供 page_id（及可选 diagram_id）")
        catalog = rt.chapters.list(source_id)["pages"]
        page = next((p for p in catalog if p["id"] == page_id), None)
        if not page:
            raise LookupError("章节不存在")
        diagrams = _extract_chapter_diagrams(_extract_chapter_raw_html(rt.chapters, source_id, page))
        if not diagrams:
            raise LookupError("该章节中未找到 draw.io 图表")
        if diagram_id:
            meta = next((d for d in diagrams if d["diagramId"] == diagram_id), None)
            if not meta:
                raise LookupError(f"未在章节中找到 diagram_id='{diagram_id}' 的图表")
        else:
            meta = diagrams[0]
        drawio_url = meta["drawioUrl"]

    target_path = _resolve_drawio_asset_path(rt.root, source_id, drawio_url)
    xml_text = target_path.read_text(encoding="utf-8")
    parsed = sanitize_drawio_xml(xml_text)
    return {
        "diagramId": (meta or {}).get("diagramId") or diagram_id or target_path.stem[:12],
        "title": (meta or {}).get("title") or "draw.io 架构图",
        "drawioUrl": drawio_url,
        "svgUrl": (meta or {}).get("svgUrl") or "",
        "pages": parsed.pages,
        "pageNames": parsed.page_names,
        "pageIds": parsed.page_ids,
        "nodeCount": parsed.node_count,
        "xml": xml_text,
    }


def _tool_list_chapter_diagrams(rt: McpRuntime, args: dict[str, Any]) -> dict[str, Any]:
    source_id = str(args.get("source_id") or "").strip()
    page_id = str(args.get("page_id") or "").strip()
    _require_active_source(rt, source_id)
    if not page_id:
        raise ValueError("page_id 不能为空")
    catalog = rt.chapters.list(source_id)["pages"]
    page = next((p for p in catalog if p["id"] == page_id), None)
    if not page:
        raise LookupError("章节不存在")
    raw_html = _extract_chapter_raw_html(rt.chapters, source_id, page)
    diagrams = _extract_chapter_diagrams(raw_html)
    return {
        "sourceId": source_id,
        "pageId": page_id,
        "count": len(diagrams),
        "diagrams": diagrams,
    }


def _tool_get_authoring_guide(_rt: McpRuntime, _args: dict[str, Any]) -> dict[str, Any]:
    return {
        "guide": AUTHORING_GUIDE_MARKDOWN,
        "supportedFeatures": {
            "mermaid": ["flowchart", "sequenceDiagram", "classDiagram", "stateDiagram-v2", "erDiagram", "mindmap"],
            "drawio": {
                "tools": ["save_diagram", "get_diagram", "list_chapter_diagrams"],
                "fencedBlock": "```drawio\\n<mxfile>...</mxfile>\\n```",
                "directive": ":::drawio{id=... title=... src=... svg=...}:::",
                "drilldownLinks": ["koma://chapter/<pageId>", "data:page/id,<diagramPageId>", "#<anchor>"],
            },
            "katex": ["inline ($...$, \\(...\\))", "display ($$...$$, \\[...\\])"],
            "callouts": ["theorem", "proof", "tip", "note", "warning"],
            "details": "<details><summary>...</summary>...</details>",
            "tables": "GFM pipe tables",
            "assets": "upload_asset_base64 -> /content/<sourceId>/assets/<sha256>.<ext>",
            "anchors": "heading {#id} and image ![alt](url){#id} for in-page and cross-chapter links",
        },
    }


# ---------------------------------------------------------------------------
# Tool Registry (single source of truth for MCP tools/list & /api/mcp/config)
# ---------------------------------------------------------------------------

TOOL_SPECS: tuple[ToolSpec, ...] = (
    # 1. Sources & Shelf Groups
    ToolSpec(
        name="list_sources",
        category="sources",
        description="列出当前知识库中的所有资料源（含书架分组 groupId/groupName 与置顶状态 pinned，支持按书架分组、未分组或仅置顶筛选，可选包含已归档资料源）。",
        input_schema={
            "type": "object",
            "properties": {
                "include_archived": {"type": "boolean", "description": "是否同时返回已归档资料源，默认 false"},
                "group_id": {"type": "string", "description": "可选：按书架分组 ID 筛选；传 'ungrouped' 仅返回未分组资料源"},
                "pinned_only": {"type": "boolean", "description": "可选：为 true 时仅返回置顶常读资料源，默认 false"},
            },
        },
        handler=_tool_list_sources,
    ),
    ToolSpec(
        name="create_source",
        category="sources",
        description="创建一个新的知识库/资料源（可选直接归入指定书架分组或设为置顶常读）。",
        input_schema={
            "type": "object",
            "required": ["id", "name"],
            "properties": {
                "id": {"type": "string", "description": "唯一目录标识，如 'pytorch-notes'（字母数字下划线短横线）"},
                "name": {"type": "string", "description": "资料源名称"},
                "homepage": {"type": "string", "description": "可选在线地址（http/https），纯本地知识库可留空"},
                "description": {"type": "string", "description": "资料源简介"},
                "kind": {"type": "string", "description": "内容类型，推荐值：book / course / paper / docs / article / video / audio / notes / website，默认 book"},
                "group_id": {"type": ["string", "null"], "description": "可选：归入的书架分组 ID（留空或不传表示未分组）"},
                "pinned": {"type": "boolean", "description": "可选：是否设为置顶常读，默认 false"},
            },
        },
        handler=_tool_create_source,
    ),
    ToolSpec(
        name="update_source",
        category="sources",
        description="更新已有资料源的名称、简介、在线地址、启用状态、所属书架分组或置顶状态。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "name": {"type": "string"},
                "homepage": {"type": "string"},
                "description": {"type": "string"},
                "kind": {"type": "string", "description": "内容类型，推荐值：book / course / paper / docs / article / video / audio / notes / website"},
                "enabled": {"type": "boolean"},
                "group_id": {"type": ["string", "null"], "description": "可选：更新所属书架分组 ID；传 null 或空字符串移回未分组，不传则保持原值"},
                "pinned": {"type": "boolean", "description": "可选：更新置顶常读状态；不传则保持原值"},
            },
        },
        handler=_tool_update_source,
    ),
    ToolSpec(
        name="list_source_groups",
        category="sources",
        description="列出所有自定义书架分组及每组资料数量，同时返回未分组与置顶常读统计。",
        input_schema={"type": "object", "properties": {}},
        handler=_tool_list_source_groups,
    ),
    ToolSpec(
        name="create_source_group",
        category="sources",
        description="新建一个自定义书架分组（单层分组，名称不可重复，最多 40 字）。",
        input_schema={
            "type": "object",
            "required": ["name"],
            "properties": {
                "name": {"type": "string", "description": "书架名称（1-40 字，不可与已有书架重名）"},
            },
        },
        handler=_tool_create_source_group,
    ),
    ToolSpec(
        name="update_source_group",
        category="sources",
        description="重命名指定书架分组（可选同时更新排序序号 sort_order）。",
        input_schema={
            "type": "object",
            "required": ["group_id"],
            "properties": {
                "group_id": {"type": "string", "description": "书架分组 ID"},
                "name": {"type": "string", "description": "新的书架名称（1-40 字）"},
                "sort_order": {"type": "integer", "description": "可选：新的排序序号"},
            },
        },
        handler=_tool_update_source_group,
    ),
    ToolSpec(
        name="delete_source_group",
        category="sources",
        description="删除指定书架分组（安全解散分组不删书，原组内资料自动归回未分组并保留置顶状态）。",
        input_schema={
            "type": "object",
            "required": ["group_id"],
            "properties": {
                "group_id": {"type": "string", "description": "要删除的书架分组 ID"},
            },
        },
        handler=_tool_delete_source_group,
    ),
    ToolSpec(
        name="set_source_group",
        category="sources",
        description="将指定资料源移入书架分组，或传空（null / 空字符串）将其移出书架归回未分组。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "group_id": {"type": ["string", "null"], "description": "目标书架分组 ID；传 null、空字符串或省略表示移回未分组"},
            },
        },
        handler=_tool_set_source_group,
    ),
    ToolSpec(
        name="set_source_pinned",
        category="sources",
        description="置顶或取消置顶指定资料源（与书架分组正交独立）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "pinned"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "pinned": {"type": "boolean", "description": "true 为置顶常读，false 为取消置顶"},
            },
        },
        handler=_tool_set_source_pinned,
    ),
    ToolSpec(
        name="archive_source",
        category="sources",
        description="将指定资料源移入回收站（软删除，可恢复）。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {"source_id": {"type": "string"}},
        },
        handler=_tool_archive_source,
    ),
    ToolSpec(
        name="restore_source",
        category="sources",
        description="从回收站恢复已归档的资料源。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {"source_id": {"type": "string"}},
        },
        handler=_tool_restore_source,
    ),
    ToolSpec(
        name="list_trash",
        category="sources",
        description="查看回收站中的已归档资料源，以及可选查看某个资料源下已软删除的章节。",
        input_schema={
            "type": "object",
            "properties": {
                "source_id": {"type": "string", "description": "可选：同时列出该资料源下的已删除章节"},
            },
        },
        handler=_tool_list_trash,
    ),
    ToolSpec(
        name="purge_source",
        category="sources",
        description="彻底删除已在回收站中的资料源及其磁盘文件与数据库记录（不可撤销）。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {"source_id": {"type": "string"}},
        },
        handler=_tool_purge_source,
    ),
    # 2. Chapters
    ToolSpec(
        name="list_chapters",
        category="chapters",
        description="获取指定资料源的完整章节目录树。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string"},
                "include_trash": {"type": "boolean", "description": "是否包含已软删除章节"},
            },
        },
        handler=_tool_list_chapters,
    ),
    ToolSpec(
        name="get_chapter",
        category="chapters",
        description="读取指定章节的标题、元数据与 Markdown 正文（可选返回原始 HTML）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "include_html": {"type": "boolean"},
            },
        },
        handler=_tool_get_chapter,
    ),
    ToolSpec(
        name="search_library",
        category="chapters",
        description="基于 FTS5 的跨资料源或单资料源全文检索引擎（支持中英文混合、符号词如 C++、BM25 相关性排序），可同时检索章节正文、划词标注/挖空与章节学习笔记。",
        input_schema={
            "type": "object",
            "required": ["query"],
            "properties": {
                "query": {"type": "string", "description": "检索关键词（支持多词、中文短语、英文前缀与 C++/PyTorch 等符号词）"},
                "types": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["chapter", "note", "page_note"]},
                    "description": "可选：检索对象类型列表（默认仅 ['chapter']，支持 chapter / note / page_note）",
                },
                "source_id": {"type": "string", "description": "可选：限定在某个资料源内检索"},
                "group_id": {"type": "string", "description": "可选：限定在某个书架分组内检索（传 'ungrouped' 表示未分组资料源）"},
                "cloze_only": {"type": "boolean", "description": "可选：仅返回挖空自测标注（仅对 note 类型生效）"},
                "tag": {"type": "string", "description": "可选：按标注标签筛选（仅对 note 类型生效）"},
                "color": {"type": "string", "enum": ["amber", "sage", "sky", "rose"], "description": "可选：按标注颜色筛选（仅对 note 类型生效）"},
                "limit": {"type": "integer", "description": "返回最大条数（1-100，默认 20）"},
            },
        },
        handler=_tool_search_library,
    ),
    ToolSpec(
        name="create_chapter",
        category="chapters",
        description="在资料源中新建章节，支持 Markdown（含 Mermaid 流程图、KaTeX 公式、Callout 提示框、折叠块、表格）或 HTML，并支持 parent_id 树状挂载。",
        input_schema={
            "type": "object",
            "required": ["source_id", "title"],
            "properties": {
                "source_id": {"type": "string"},
                "title": {"type": "string"},
                "content": {"type": "string", "description": "章节正文（Markdown 或 HTML）"},
                "format": {"type": "string", "enum": ["markdown", "html"], "description": "默认 markdown"},
                "parent_id": {"type": "string", "description": "可选上级章节 ID"},
                "after_id": {"type": "string", "description": "可选插入到指定同级章节之后"},
            },
        },
        handler=_tool_create_chapter,
    ),
    ToolSpec(
        name="batch_create_chapters",
        category="chapters",
        description="一次批量创建多级章节目录树（支持嵌套 children 或扁平 key + parent_key 引用），返回新建的 key -> pageId 映射。",
        input_schema={
            "type": "object",
            "required": ["source_id", "chapters"],
            "properties": {
                "source_id": {"type": "string"},
                "default_format": {"type": "string", "enum": ["markdown", "html"]},
                "chapters": {
                    "type": "array",
                    "description": "章节列表，每项支持 key, parent_key, parent_id, title, content, format, children",
                    "items": {"type": "object"},
                },
            },
        },
        handler=_tool_batch_create_chapters,
    ),
    ToolSpec(
        name="update_chapter",
        category="chapters",
        description="更新已有章节的标题、正文内容或目录层级。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "title": {"type": "string"},
                "content": {"type": "string"},
                "format": {"type": "string", "enum": ["markdown", "html"]},
                "parent_id": {"type": ["string", "null"]},
                "after_id": {"type": "string"},
            },
        },
        handler=_tool_update_chapter,
    ),
    ToolSpec(
        name="append_chapter",
        category="chapters",
        description="向已有章节末尾追加 Markdown 或 HTML 内容。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id", "content"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "content": {"type": "string"},
                "format": {"type": "string", "enum": ["markdown", "html"]},
                "separator": {"type": "string", "description": "拼接分隔符，默认 '\\n\\n'"},
            },
        },
        handler=_tool_append_chapter,
    ),
    ToolSpec(
        name="delete_chapter",
        category="chapters",
        description="将指定章节软删除移入章节回收站。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
            },
        },
        handler=_tool_delete_chapter,
    ),
    ToolSpec(
        name="restore_chapter",
        category="chapters",
        description="从回收站恢复已软删除的章节。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
            },
        },
        handler=_tool_restore_chapter,
    ),
    ToolSpec(
        name="reorder_chapters",
        category="chapters",
        description="调整章节目录层级与同级排序（单事务重平衡 sort_order 并同步更新父级索引）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id", "sibling_ids"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "page_id": {"type": "string", "description": "要移动/重排的章节 ID"},
                "parent_id": {
                    "type": ["string", "null"],
                    "description": "可选：目标上级章节 ID；传 null 或不传表示移至顶层",
                },
                "sibling_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "目标父级下的最终有序章节 ID 列表",
                },
            },
        },
        handler=_tool_reorder_chapters,
    ),
    ToolSpec(
        name="list_chapter_history",
        category="chapters",
        description="查询指定章节的全部编辑历史快照列表（按时间倒序，含 id、title、origin、revision、charCount、createdAt）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "page_id": {"type": "string", "description": "章节 ID"},
            },
        },
        handler=_tool_list_chapter_history,
    ),
    ToolSpec(
        name="restore_chapter_history",
        category="chapters",
        description="将指定章节回滚到某条历史快照（回滚前自动留存当前版本快照并同步刷新 FTS5 全文索引）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id", "history_id"],
            "properties": {
                "source_id": {"type": "string", "description": "资料源 ID"},
                "page_id": {"type": "string", "description": "章节 ID"},
                "history_id": {"type": "integer", "description": "目标历史快照 ID（来自 list_chapter_history）"},
                "revision": {"type": "integer", "description": "可选：当前章节版本号乐观锁"},
            },
        },
        handler=_tool_restore_chapter_history,
    ),
    # 3. Reading state & annotations
    ToolSpec(
        name="get_reading_state",
        category="annotations",
        description="获取单章或整本资料源的阅读进度、加权学习计划（plan / planSummary）、章节笔记、书签与待复习状态。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string", "description": "省略则返回该资料源全部章节状态"},
            },
        },
        handler=_tool_get_reading_state,
    ),
    ToolSpec(
        name="update_reading_state",
        category="annotations",
        description="更新章节学习进度（0-100）、加权学习计划（plan：核心×3 / 重要×2 / 了解×1，非空时自动按权重重算 progress；传空数组 [] 清空计划恢复手动进度）、章节笔记、书签（bookmarked）与待复习标记（review_flag）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "note": {"type": "string"},
                "progress": {"type": "integer", "minimum": 0, "maximum": 100},
                "bookmarked": {"type": "boolean"},
                "review_flag": {"type": "boolean"},
                "plan": {
                    "type": "array",
                    "description": "可选：章节加权学习计划列表（上限 50 项）。传入非空列表时自动按核心(3)/重要(2)/了解(1)权重重算 progress；传 [] 可清空计划。每项支持可选文字心得 note、图片/链接证据 evidence 与完成时间 completedAt。",
                    "items": {
                        "type": "object",
                        "required": ["title"],
                        "properties": {
                            "id": {"type": "string", "description": "可选：计划项 ID，省略时自动生成"},
                            "title": {"type": "string", "description": "学习目标标题"},
                            "priority": {
                                "type": "string",
                                "enum": ["core", "important", "optional"],
                                "description": "权重等级：core(核心×3)、important(重要×2，默认)、optional(了解×1)",
                            },
                            "done": {"type": "boolean", "description": "是否已完成，默认 false"},
                            "note": {"type": "string", "description": "可选：学习心得/结论记录（上限 2000 字符）"},
                            "evidence": {
                                "type": "array",
                                "description": "可选：学习证据列表（每项上限 12 条，支持站内图片与 http/https 参考链接）",
                                "items": {
                                    "type": "object",
                                    "required": ["kind", "url"],
                                    "properties": {
                                        "id": {"type": "string", "description": "可选：证据 ID，省略时自动生成"},
                                        "kind": {
                                            "type": "string",
                                            "enum": ["image", "link"],
                                            "description": "证据类型：image（仅允许 /content/_media/... 或 /content/<sourceId>/assets/...）或 link（仅允许 http:// 或 https://）",
                                        },
                                        "url": {"type": "string", "description": "站内图片路径或 http/https 链接地址"},
                                        "caption": {"type": "string", "description": "可选：图片说明或链接标题（上限 200 字符）"},
                                        "createdAt": {"type": "string", "description": "可选：ISO 创建时间戳"},
                                    },
                                },
                            },
                            "completedAt": {
                                "type": ["string", "null"],
                                "description": "可选：完成时间戳（ISO）；done 为 false 时自动清空为 null",
                            },
                        },
                    },
                },
            },
        },
        handler=_tool_update_reading_state,
    ),
    ToolSpec(
        name="list_annotations",
        category="annotations",
        description="列出单章、整本资料源或跨全库的高亮/下划线/便利贴/挖空标注，支持按颜色、标签、关键词与仅挖空筛选。",
        input_schema={
            "type": "object",
            "properties": {
                "source_id": {"type": "string", "description": "可选：限定在某个资料源内；省略则跨全部活跃资料源查询"},
                "page_id": {"type": "string"},
                "color": {"type": "string", "enum": ["amber", "sage", "sky", "rose"]},
                "tag": {"type": "string"},
                "query": {"type": "string"},
                "cloze_only": {"type": "boolean", "description": "可选：为 true 时仅返回挖空复习卡，默认 false"},
            },
        },
        handler=_tool_list_annotations,
    ),
    ToolSpec(
        name="create_annotation",
        category="annotations",
        description="在指定章节创建标注（支持高亮/下划线/波浪线、四色主题、便利贴笔记、标签与挖空模式）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id", "quote"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "quote": {"type": "string", "description": "标注引用的原文片段"},
                "content": {"type": "string", "description": "便利贴批注内容"},
                "color": {"type": "string", "enum": ["amber", "sage", "sky", "rose"]},
                "style": {"type": "string", "enum": ["highlight", "underline", "wavy"]},
                "tags": {"type": "array", "items": {"type": "string"}},
                "cloze": {"type": "boolean", "description": "是否设为挖空复习卡"},
                "page_title": {"type": "string"},
                "anchor": {"type": "object"},
            },
        },
        handler=_tool_create_annotation,
    ),
    ToolSpec(
        name="update_annotation",
        category="annotations",
        description="更新已有标注的批注内容、颜色、样式、标签、挖空状态、章节标题或选区锚点。",
        input_schema={
            "type": "object",
            "required": ["annotation_id"],
            "properties": {
                "annotation_id": {"type": "string"},
                "quote": {"type": "string"},
                "content": {"type": "string"},
                "color": {"type": "string", "enum": ["amber", "sage", "sky", "rose"]},
                "style": {"type": "string", "enum": ["highlight", "underline", "wavy"]},
                "tags": {"type": "array", "items": {"type": "string"}},
                "cloze": {"type": "boolean"},
                "page_title": {"type": "string", "description": "可选：更新所属章节标题"},
                "anchor": {"type": ["object", "null"], "description": "可选：更新选区锚点信息"},
            },
        },
        handler=_tool_update_annotation,
    ),
    ToolSpec(
        name="delete_annotation",
        category="annotations",
        description="删除指定 ID 的标注。",
        input_schema={
            "type": "object",
            "required": ["annotation_id"],
            "properties": {"annotation_id": {"type": "string"}},
        },
        handler=_tool_delete_annotation,
    ),
    # 4. Review SRS & Vocabulary
    ToolSpec(
        name="list_review_queue",
        category="review",
        description="读取今日到期或全部待复习队列（涵盖挖空卡 cloze、待复习章节 chapter 与学习中生词 vocab），附带汇总统计与完整内容上下文，便于 AI 辅助复习与出题。",
        input_schema={
            "type": "object",
            "properties": {
                "source_id": {"type": "string", "description": "可选：限定在某个资料源内"},
                "types": {
                    "type": "array",
                    "items": {"type": "string", "enum": ["cloze", "chapter", "vocab"]},
                    "description": "可选：筛选复习对象类型，默认包含全部三类",
                },
                "due_only": {"type": "boolean", "description": "是否仅返回今日到期项，默认 true"},
                "limit": {"type": "integer", "description": "返回最大条数（1-500，默认 50）"},
            },
        },
        handler=_tool_list_review_queue,
    ),
    ToolSpec(
        name="submit_review_result",
        category="review",
        description="提交单条复习评分（again 忘掉 / hard 模糊 / good 记得），按轻量 SM-2 规则推进下次复习时间。",
        input_schema={
            "type": "object",
            "required": ["item_type", "item_id", "rating"],
            "properties": {
                "item_type": {"type": "string", "enum": ["cloze", "chapter", "vocab"]},
                "item_id": {"type": "string", "description": "cloze 为标注 ID，chapter 为 '<sourceId>:<pageId>'，vocab 为生词 ID"},
                "rating": {"type": "string", "enum": ["again", "hard", "good"]},
            },
        },
        handler=_tool_submit_review_result,
    ),
    ToolSpec(
        name="batch_create_annotations",
        category="review",
        description="在指定资料源下批量创建多条标注或挖空复习卡，支持冲突策略（skip/merge/error）并返回逐条结果。",
        input_schema={
            "type": "object",
            "required": ["source_id", "items"],
            "properties": {
                "source_id": {"type": "string"},
                "on_conflict": {"type": "string", "enum": ["skip", "merge", "error"], "description": "默认 skip"},
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["page_id", "quote"],
                        "properties": {
                            "page_id": {"type": "string"},
                            "quote": {"type": "string"},
                            "content": {"type": "string"},
                            "color": {"type": "string", "enum": ["amber", "sage", "sky", "rose"]},
                            "style": {"type": "string", "enum": ["highlight", "underline", "wavy"]},
                            "tags": {"type": "array", "items": {"type": "string"}},
                            "cloze": {"type": "boolean"},
                            "page_title": {"type": "string"},
                            "anchor": {"type": "object"},
                        },
                    },
                },
            },
        },
        handler=_tool_batch_create_annotations,
    ),
    ToolSpec(
        name="list_vocabulary",
        category="review",
        description="查询个人生词本（支持按关键词、来源资料源、是否已掌握筛选，返回音标、释义、出处与 SRS 调度状态）。",
        input_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "可选：搜索单词、释义、例句或笔记"},
                "source_id": {"type": "string", "description": "可选：按出处资料源筛选"},
                "mastered": {"type": "boolean", "description": "可选：true 仅看已掌握，false 仅看学习中"},
                "limit": {"type": "integer", "description": "返回最大条数（1-500，默认 100）"},
            },
        },
        handler=_tool_list_vocabulary,
    ),
    ToolSpec(
        name="save_vocabulary",
        category="review",
        description="向生词本加入或更新英文生词（按小写自动去重并累加查询次数；仅传 word 时会自动查离线词典补全音标与中文释义）。",
        input_schema={
            "type": "object",
            "required": ["word"],
            "properties": {
                "word": {"type": "string", "description": "英文单词或短语"},
                "phonetic": {"type": "string"},
                "meanings": {"type": "array", "items": {"type": "object"}},
                "tags": {"type": "array", "items": {"type": "string"}},
                "lemma": {"type": "string", "description": "可选：词元原型（如 running -> run）"},
                "lemma_hint": {"type": "string", "description": "可选：词形变化提示"},
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
                "page_title": {"type": "string"},
                "context_snippet": {"type": "string"},
                "note": {"type": "string"},
                "mastered": {"type": "boolean"},
            },
        },
        handler=_tool_save_vocabulary,
    ),
    ToolSpec(
        name="delete_vocabulary",
        category="review",
        description="从生词本永久删除指定生词（支持传 vocab_id 或 word，并同步清理其复习调度）。",
        input_schema={
            "type": "object",
            "properties": {
                "vocab_id": {"type": "string"},
                "word": {"type": "string"},
            },
        },
        handler=_tool_delete_vocabulary,
    ),
    # 5. Media, import, export & guide
    ToolSpec(
        name="upload_asset_base64",
        category="media_io",
        description="上传 Base64 编码的图片/SVG/音视频到资料源 assets/ 目录，返回可直接写入 Markdown 的 /content/<sourceId>/assets/... URL。",
        input_schema={
            "type": "object",
            "required": ["source_id", "filename", "data_base64"],
            "properties": {
                "source_id": {"type": "string"},
                "filename": {"type": "string", "description": "文件名，含扩展名，如 diagram.svg / chart.png"},
                "data_base64": {"type": "string", "description": "纯 Base64 或 data URL"},
                "content_type": {"type": "string", "description": "可选 MIME 类型"},
            },
        },
        handler=_tool_upload_asset_base64,
    ),
    ToolSpec(
        name="save_diagram",
        category="media_io",
        description="保存或幂等更新 draw.io 交互式架构图（自动安全清洗 XML/SVG 并落盘 .drawio + .svg 双文件），可选直接替换或追加到指定章节。",
        input_schema={
            "type": "object",
            "required": ["source_id", "xml"],
            "properties": {
                "source_id": {"type": "string"},
                "xml": {"type": "string", "description": "draw.io 标准 <mxfile> 或 <mxGraphModel> XML 字符串"},
                "title": {"type": "string", "description": "图表标题"},
                "diagram_id": {"type": "string", "description": "可选稳定图表 ID，用于幂等替换已有图表"},
                "svg": {"type": "string", "description": "可选预渲染 SVG；缺省时服务端自动生成轻量占位 SVG 并由客户端静默补全高清矢量图"},
                "page_svgs": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "可选多页预渲染 SVG 列表",
                },
                "page_id": {"type": "string", "description": "可选目标章节 ID，提供后自动挂载或更新到该章节"},
                "insert_mode": {
                    "type": "string",
                    "enum": ["replace", "append"],
                    "description": "挂载模式：replace（默认，按 diagram_id 原地替换，未找到则追加）或 append（直接追加）",
                },
            },
        },
        handler=_tool_save_diagram,
    ),
    ToolSpec(
        name="get_diagram",
        category="media_io",
        description="读回指定 draw.io 图表的最新 .drawio XML 源码与页数/节点元信息（便于在用户手动微调后继续迭代）。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string"},
                "drawio_url": {"type": "string", "description": "可选：图表 /content/<sourceId>/assets/<sha256>.drawio 地址"},
                "page_id": {"type": "string", "description": "可选：从指定章节查找图表"},
                "diagram_id": {"type": "string", "description": "可选：配合 page_id 精确定位图表 ID"},
            },
        },
        handler=_tool_get_diagram,
    ),
    ToolSpec(
        name="list_chapter_diagrams",
        category="media_io",
        description="列出指定章节中嵌入的全部 draw.io 图表元信息（diagramId、title、drawioUrl、svgUrl、pages）。",
        input_schema={
            "type": "object",
            "required": ["source_id", "page_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string"},
            },
        },
        handler=_tool_list_chapter_diagrams,
    ),
    ToolSpec(
        name="probe_video_qualities",
        category="media_io",
        description="探测 B 站或 HTML5 视频链接的元数据、可用清晰度列表与登录/大会员权限要求。",
        input_schema={
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "description": "B 站视频链接或包含 HTML5 视频的网页地址"},
                "proxy": {"type": "string", "description": "可选代理地址"},
            },
        },
        handler=_tool_probe_video_qualities,
    ),
    ToolSpec(
        name="import_url",
        category="media_io",
        description="提交一个在线网页/文档站点/视频抓取任务到导入队列。",
        input_schema={
            "type": "object",
            "required": ["url"],
            "properties": {
                "url": {"type": "string", "description": "http:// 或 https:// 起始地址"},
                "source_id": {"type": "string"},
                "name": {"type": "string"},
                "description": {"type": "string"},
                "kind": {"type": "string", "description": "内容类型，推荐值：book / course / paper / docs / article / video / audio / notes / website，默认 website"},
                "import_mode": {"type": "string", "enum": ["auto", "direct", "browser"]},
                "crawl_pattern": {"type": "string"},
                "video_quality": {"type": "string", "description": "可选：视频画质偏好（如 80/1080P、64/720P、32/480P 或 auto）"},
                "selected_episodes": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "可选：B 站多 P / 合集要导入的分集 ID 列表（来自 probe_video_qualities 的 episodes[].id）",
                },
                "episode_indices": {
                    "type": "array",
                    "items": {"type": "integer"},
                    "description": "可选：B 站多 P / 合集要导入的分集序号列表（从 1 开始，如 [1, 2, 3]）",
                },
            },
        },
        handler=_tool_import_url,
    ),
    ToolSpec(
        name="list_import_tasks",
        category="media_io",
        description="查看导入队列与历史任务状态。",
        input_schema={
            "type": "object",
            "properties": {
                "source_id": {"type": "string"},
                "status": {"type": "string"},
                "limit": {"type": "integer"},
            },
        },
        handler=_tool_list_import_tasks,
    ),
    ToolSpec(
        name="export_source_markdown",
        category="media_io",
        description="导出整本资料源或指定单章的完整 Markdown（包含章节笔记与公式）。",
        input_schema={
            "type": "object",
            "required": ["source_id"],
            "properties": {
                "source_id": {"type": "string"},
                "page_id": {"type": "string", "description": "可选：仅导出该章节"},
                "framework": {"type": "string"},
                "variant": {"type": "string"},
            },
        },
        handler=_tool_export_source_markdown,
    ),
    ToolSpec(
        name="get_authoring_guide",
        category="media_io",
        description="获取当前版本支持的 Mermaid 图表、KaTeX 公式、五类 Callout 提示框、折叠块、表格、跨章节锚点与资源嵌入完整写作规范与示例。",
        input_schema={"type": "object", "properties": {}},
        handler=_tool_get_authoring_guide,
    ),
)

TOOL_MAP: dict[str, ToolSpec] = {spec.name: spec for spec in TOOL_SPECS}

RESOURCES_LIST: list[dict[str, Any]] = [
    {
        "uri": "learning-library://guide/authoring",
        "name": "Learning Library Authoring Guide",
        "description": "Mermaid 图表、KaTeX 公式、5 类 Callout 提示框、折叠块与批量建库写作规范",
        "mimeType": "text/markdown",
    },
    {
        "uri": "learning-library://sources",
        "name": "Active Knowledge Sources",
        "description": "当前知识库中全部活跃资料源的实时 JSON 目录",
        "mimeType": "application/json",
    },
]

PROMPTS_LIST: list[dict[str, Any]] = [
    {
        "name": "create_knowledge_base",
        "description": "引导 AI 创建结构化多级知识库（含 Mermaid 流程图、KaTeX 公式与 Callout 提示框）",
        "arguments": [
            {"name": "topic", "description": "知识库主题", "required": True},
            {"name": "source_id", "description": "目标资料源 ID", "required": False},
        ],
    },
    {
        "name": "summarize_chapter_notes",
        "description": "阅读章节并生成章节笔记、重点高亮标注与挖空复习卡",
        "arguments": [
            {"name": "source_id", "description": "资料源 ID", "required": True},
            {"name": "page_id", "description": "章节 ID", "required": True},
        ],
    },
]


def list_tool_descriptors_for_ui() -> list[dict[str, Any]]:
    """Dynamic tool catalog for GET /api/mcp/config so frontend stays in sync."""
    return [spec.ui_descriptor() for spec in TOOL_SPECS]


def _jsonrpc_result(req_id: Any, result: Any) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": req_id, "result": result}


def _jsonrpc_error(req_id: Any, code: int, message: str, data: Any = None) -> dict[str, Any]:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": req_id, "error": err}


def _handle_single_rpc(rt: McpRuntime, payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, dict):
        return _jsonrpc_error(None, -32600, "Invalid Request")
    if payload.get("jsonrpc") != "2.0" or not isinstance(payload.get("method"), str):
        return _jsonrpc_error(payload.get("id"), -32600, "Invalid Request")

    method = payload["method"]
    params = payload.get("params") if isinstance(payload.get("params"), dict) else {}
    has_id = "id" in payload
    req_id = payload.get("id")

    # Notifications (no id) require no JSON-RPC response body.
    if method == "notifications/initialized" or (method.startswith("notifications/") and not has_id):
        return None if not has_id else _jsonrpc_result(req_id, {})

    if method == "initialize":
        requested = str(params.get("protocolVersion") or "")
        version = requested if requested in SUPPORTED_PROTOCOL_VERSIONS else DEFAULT_PROTOCOL_VERSION
        return _jsonrpc_result(
            req_id,
            {
                "protocolVersion": version,
                "capabilities": {
                    "tools": {"listChanged": False},
                    "resources": {"subscribe": False, "listChanged": False},
                    "prompts": {"listChanged": False},
                },
                "serverInfo": SERVER_INFO,
                "instructions": "调用 get_authoring_guide 或读取 learning-library://guide/authoring 以获取 Mermaid、KaTeX、Callout 提示框与折叠块写作规范。",
            },
        )

    if method == "ping":
        return _jsonrpc_result(req_id, {})

    if method == "tools/list":
        return _jsonrpc_result(req_id, {"tools": [spec.mcp_descriptor() for spec in TOOL_SPECS]})

    if method == "tools/call":
        tool_name = params.get("name")
        arguments = params.get("arguments")
        if not isinstance(tool_name, str) or tool_name not in TOOL_MAP:
            return _jsonrpc_error(req_id, -32602, f"Unknown tool: {tool_name}")
        if arguments is None:
            arguments = {}
        if not isinstance(arguments, dict):
            return _jsonrpc_error(req_id, -32602, "Tool arguments must be an object")
        spec = TOOL_MAP[tool_name]
        try:
            data = spec.handler(rt, arguments)
            return _jsonrpc_result(
                req_id,
                {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(data, ensure_ascii=False, indent=2),
                        }
                    ],
                    "structuredContent": data,
                    "isError": False,
                },
            )
        except (
            KeyError,
            TypeError,
            ValueError,
            LookupError,
            ChapterConflict,
            NoteConflict,
            ImportConflict,
            AssetUploadError,
            DiagramValidationError,
            FrameworkSelectionRequired,
        ) as exc:
            err_payload: dict[str, Any] = {"error": str(exc)}
            if isinstance(exc, FrameworkSelectionRequired):
                err_payload["frameworks"] = exc.frameworks
            return _jsonrpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": json.dumps(err_payload, ensure_ascii=False)}],
                    "structuredContent": err_payload,
                    "isError": True,
                },
            )
        except Exception as exc:
            err_payload = {"error": f"Tool execution failed: {exc}"}
            return _jsonrpc_result(
                req_id,
                {
                    "content": [{"type": "text", "text": json.dumps(err_payload, ensure_ascii=False)}],
                    "structuredContent": err_payload,
                    "isError": True,
                },
            )

    if method == "resources/list":
        return _jsonrpc_result(req_id, {"resources": RESOURCES_LIST})

    if method == "resources/read":
        uri = str(params.get("uri") or "").strip()
        if uri == "learning-library://guide/authoring":
            return _jsonrpc_result(
                req_id,
                {
                    "contents": [
                        {
                            "uri": uri,
                            "mimeType": "text/markdown",
                            "text": AUTHORING_GUIDE_MARKDOWN,
                        }
                    ]
                },
            )
        if uri == "learning-library://sources":
            sources_data = _tool_list_sources(rt, {})
            return _jsonrpc_result(
                req_id,
                {
                    "contents": [
                        {
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": json.dumps(sources_data, ensure_ascii=False, indent=2),
                        }
                    ]
                },
            )
        return _jsonrpc_error(req_id, -32602, f"Unknown resource URI: {uri}")

    if method == "prompts/list":
        return _jsonrpc_result(req_id, {"prompts": PROMPTS_LIST})

    if method == "prompts/get":
        name = str(params.get("name") or "").strip()
        pargs = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if name == "create_knowledge_base":
            topic = pargs.get("topic") or "目标主题"
            sid = pargs.get("source_id") or "custom-kb"
            text = (
                f"请围绕主题「{topic}」在 learning-library 中构建一套结构化知识库（source_id={sid}）。\n"
                "1. 先调用 get_authoring_guide 确认 Mermaid、KaTeX、Callout 提示框与折叠块写法；\n"
                "2. 调用 create_source 创建资料源；\n"
                "3. 调用 batch_create_chapters 一次生成多级目录与章节，每个核心章节包含原理流程图（mermaid）、核心公式与 > [!theorem] / > [!tip] 提示框；\n"
                "4. 为重点章节调用 update_reading_state(note=..., plan=...) 写入阅读导读笔记与加权学习计划（core 核心×3 / important 重要×2 / optional 了解×1），并用 batch_create_annotations 批量创建关键概念高亮与挖空复习卡。"
            )
            return _jsonrpc_result(
                req_id,
                {
                    "description": "创建结构化多级知识库",
                    "messages": [{"role": "user", "content": {"type": "text", "text": text}}],
                },
            )
        if name == "summarize_chapter_notes":
            sid = pargs.get("source_id") or "<source_id>"
            pid = pargs.get("page_id") or "<page_id>"
            text = (
                f"请调用 get_chapter(source_id='{sid}', page_id='{pid}') 阅读章节全文，然后：\n"
                "1. 使用 update_reading_state(note=..., plan=...) 写入结构化章节总结笔记与分优先级加权学习计划（核心/重要/了解），并视情况设置 bookmarked / review_flag；\n"
                "2. 使用 batch_create_annotations（或 create_annotation）批量为核心定义和易错点添加高亮、标签与挖空卡片。"
            )
            return _jsonrpc_result(
                req_id,
                {
                    "description": "章节总结与标注生成",
                    "messages": [{"role": "user", "content": {"type": "text", "text": text}}],
                },
            )
        return _jsonrpc_error(req_id, -32602, f"Unknown prompt: {name}")

    return _jsonrpc_error(req_id, -32601, f"Method not found: {method}")


def handle_mcp_jsonrpc(rt: McpRuntime, payload: Any) -> tuple[int, Any]:
    """Process a single or batched MCP JSON-RPC 2.0 request.

    Returns (http_status, response_body_or_None).
    """
    if isinstance(payload, list):
        if not payload:
            return 400, _jsonrpc_error(None, -32600, "Invalid Request")
        responses = []
        for item in payload:
            resp = _handle_single_rpc(rt, item)
            if resp is not None:
                responses.append(resp)
        if not responses:
            return 202, None
        return 200, responses

    resp = _handle_single_rpc(rt, payload)
    if resp is None:
        return 202, None
    return 200, resp
