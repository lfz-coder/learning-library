"""Export individual chapters (.md) and full sources (.zip / combined .md) with notes and local assets."""
from __future__ import annotations

import base64
import html as html_lib
import io
import json
import mimetypes
import os
import posixpath
import re
import tempfile
import threading
import time
import zipfile
from pathlib import Path
from typing import Callable
from urllib.parse import unquote

from bs4 import BeautifulSoup, Comment, Declaration, Doctype, NavigableString, ProcessingInstruction, Tag

from .framework_scope import FrameworkSelectionRequired, detect_frameworks, extract_framework_view
from .chapters import Chapters
from .task_store import TaskStore

MEDIA_ROOT = Path(__file__).resolve().parent.parent / "data" / "media"


def sanitize_filename(name: str, fallback: str = "untitled") -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n\t]+', "-", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .-_")
    return (cleaned[:80] or fallback)


def _strip_math_delimiters(tex: str) -> str:
    """Remove one outer TeX delimiter pair without touching LaTeX content."""
    value = tex.strip()
    pairs = (("\\[", "\\]"), ("\\(", "\\)"), ("$$", "$$"), ("$", "$"))
    for left, right in pairs:
        if value.startswith(left) and value.endswith(right) and len(value) >= len(left) + len(right):
            return value[len(left):-len(right)].strip()
    return value


def _normalize_math_text(text: str) -> str:
    """Convert explicit TeX delimiters in text, while leaving ordinary dollars alone."""
    # These delimiters are unambiguous; notably, this does not guess that $100 is math.
    text = re.sub(r"\\\[(.*?)\\\]", lambda m: "$$\n" + m.group(1).strip() + "\n$$", text, flags=re.S)
    text = re.sub(r"\\\((.*?)\\\)", lambda m: "$" + m.group(1).strip() + "$", text, flags=re.S)
    return text


def _math_markdown(tex: str, display: bool) -> str:
    body = _strip_math_delimiters(tex)
    if not body:
        return ""
    return f"$$\n{body}\n$$" if display else f"${body}$"


def _extract_tex(tag: Tag) -> str | None:
    data_tex = tag.get("data-tex")
    if isinstance(data_tex, str) and data_tex.strip():
        return data_tex.strip()
    ann = tag.find("annotation")
    if ann and ann.get_text(strip=True):
        return ann.get_text(strip=True)
    return None


_MD_IMAGE = re.compile(r"(?P<prefix>!\[[^\]]*\]\(\s*)(?P<dest><[^>]*>|[^\s)]+)"
                       r"(?P<suffix>(?:\s+\"[^\"]*\")?\s*\))")
_MD_HTML_SRC = re.compile(r"(?P<prefix><img[^>]*?\ssrc\s*=\s*[\"'])(?P<dest>[^\"']+)(?P<suffix>[\"'])")


def _rewrite_markdown_assets(markdown: str, asset_rewriter: Callable[[str], str] | None) -> str:
    """A Markdown chapter keeps its own image URLs, so they need the same staging pass."""
    if not asset_rewriter:
        return markdown

    def swap(match: re.Match[str]) -> str:
        dest = match.group("dest")
        wrapped = dest.startswith("<") and dest.endswith(">")
        localized = asset_rewriter(dest[1:-1] if wrapped else dest)
        return f'{match.group("prefix")}{f"<{localized}>" if wrapped else localized}{match.group("suffix")}'

    def rewrite_drawio_block(match: re.Match[str]) -> str:
        pre, attrs, suf = match.group(1), match.group(2), match.group(3)
        attrs = re.sub(
            r"""(\b(?:src|svg)\s*=\s*["'])([^"']+)(["'])""",
            lambda m: f"{m.group(1)}{asset_rewriter(m.group(2))}{m.group(3)}",
            attrs,
            flags=re.IGNORECASE,
        )
        attrs = re.sub(
            r"""(\bpageSvgs\s*=\s*["'])([^"']+)(["'])""",
            lambda m: f"{m.group(1)}{','.join(asset_rewriter(u.strip()) for u in m.group(2).split(',') if u.strip())}{m.group(3)}",
            attrs,
            flags=re.IGNORECASE,
        )
        return f"{pre}{attrs}{suf}"

    out = _MD_HTML_SRC.sub(swap, _MD_IMAGE.sub(swap, markdown))
    out = re.sub(r"(:::drawio\{)([^}]*)(\})", rewrite_drawio_block, out)
    return out


def html_to_markdown(
    raw_html: str,
    asset_rewriter: Callable[[str], str] | None = None,
    media_rewriter: Callable[[str], str] | None = None,
) -> str:
    """Convert chapter HTML to Markdown.

    ``media_rewriter`` opts in to preserving ``<video>``/``<audio>`` blocks as raw
    HTML (used only by the offline ZIP package). Single-file Markdown and
    PDF/DOCX conversion leave it unset, so large media is never base64-inlined
    and a missing media file never aborts those exports.
    """
    if not raw_html or not raw_html.strip():
        return ""
    soup = BeautifulSoup(raw_html, "html.parser")
    top_tags = [c for c in soup.contents if isinstance(c, Tag)]
    if len(top_tags) == 1:
        first = top_tags[0]
        classes = set(first.get("class") or [])
        if "personal-markdown" in classes and first.has_attr("data-markdown"):
            md = first.get("data-markdown")
            if isinstance(md, str):
                return _rewrite_markdown_assets(md.strip(), asset_rewriter)
        if "personal-text" in classes:
            return first.get_text().strip()

    # Strip document metadata, non-content nodes, and raw comments/doctypes so full HTML
    # documents (<!DOCTYPE html><html><head><body>...) convert cleanly without flattening.
    for non_text in list(soup.find_all(string=lambda s: isinstance(s, (Doctype, Comment, Declaration, ProcessingInstruction)))):
        non_text.extract()
    for removable in list(soup.find_all(["head", "style", "noscript", "template", "meta", "link", "base", "title"])):
        removable.decompose()
    for script in list(soup.find_all("script")):
        if "math/tex" not in str(script.get("type", "")).lower():
            script.decompose()

    root_container: Tag = soup.body if soup.body is not None else (soup.html if soup.html is not None else soup)

    def rewrite_url(url: str) -> str:
        url = (url or "").strip()
        if not url or not asset_rewriter:
            return url
        return asset_rewriter(url)

    def inline_children(parent: Tag, depth: int = 0) -> str:
        return "".join(render_inline(child, depth + 1) for child in parent.contents)

    def media_url(url: str) -> str:
        url = (url or "").strip()
        if not url or not media_rewriter:
            return url
        return media_rewriter(url)

    def render_media(node: Tag) -> str:
        """Serialize <video>/<audio> with localized src/poster/source/track (ZIP export only)."""
        tag = node.name.lower()
        esc = lambda value: html_lib.escape(value, quote=True)
        attrs = ["controls"]
        if tag == "video":
            attrs.append("playsinline")
        if node.has_attr("muted"):
            attrs.append("muted")
        src = media_url(str(node.get("src") or ""))
        if src:
            attrs.append(f'src="{esc(src)}"')
        if tag == "video":
            poster = media_url(str(node.get("poster") or ""))
            if poster:
                attrs.append(f'poster="{esc(poster)}"')
        for data_attr in ("data-quality-label", "data-has-audio"):
            value = str(node.get(data_attr) or "").strip()
            if value:
                attrs.append(f'{data_attr}="{esc(value)}"')
        inner: list[str] = []
        for src_el in node.find_all("source"):
            s_url = media_url(str(src_el.get("src") or ""))
            if not s_url:
                continue
            s_type = str(src_el.get("type") or "").strip()
            type_attr = f' type="{esc(s_type)}"' if s_type else ""
            inner.append(f'<source src="{esc(s_url)}"{type_attr} />')
        for trk_el in node.find_all("track"):
            t_url = media_url(str(trk_el.get("src") or ""))
            if not t_url:
                continue
            kind = esc(str(trk_el.get("kind") or "subtitles").strip())
            lang = esc(str(trk_el.get("srclang") or "zh").strip())
            label = esc(str(trk_el.get("label") or "字幕").strip())
            default = " default" if trk_el.has_attr("default") else ""
            inner.append(f'<track kind="{kind}" src="{esc(t_url)}" srclang="{lang}" label="{label}"{default} />')
        if not src and not inner:
            return ""
        body = "\n" + "\n".join(inner) + "\n" if inner else ""
        return f"<{tag} {' '.join(attrs)}>{body}</{tag}>"

    def render_inline(node, depth: int = 0) -> str:
        if isinstance(node, (Doctype, Comment, Declaration, ProcessingInstruction)):
            return ""
        if isinstance(node, NavigableString):
            return _normalize_math_text(re.sub(r"\s+", " ", str(node)))
        if not isinstance(node, Tag):
            return ""
        if depth > 96:
            return _normalize_math_text(re.sub(r"\s+", " ", node.get_text()))
        tag = node.name.lower()
        classes = set(node.get("class") or [])
        if tag in ("head", "meta", "link", "base", "title", "noscript", "template"):
            return ""
        if tag == "svg":
            title_el = node.find("title")
            label = (
                (title_el.get_text(" ", strip=True) if title_el else "")
                or str(node.get("aria-label") or "").strip()
            )
            return f"[{label}]" if label else ""
        if tag in ("script", "style"):
            script_type = str(node.get("type", "")).lower()
            if tag == "script" and "math/tex" in script_type:
                tex = _strip_math_delimiters(node.get_text())
                if "display" in script_type:
                    return f"\n\n$$\n{tex}\n$$\n\n"
                return f"${tex}$"
            return ""
        if tag == "button" and "code-copy-button" in classes:
            return ""
        if "katex-display" in classes or ("math" in classes and "display" in classes):
            tex = _extract_tex(node) or node.get_text().strip()
            return "\n\n" + _math_markdown(tex, True) + "\n\n" if tex.strip() else ""
        if "katex" in classes or "math" in classes or tag == "math":
            tex = _extract_tex(node) or node.get_text().strip()
            if not tex:
                return ""
            return _math_markdown(tex, False)
        if tag == "br":
            return "\n"
        if tag == "code":
            text = node.get_text()
            longest_run = max((len(m.group(0)) for m in re.finditer(r"`+", text)), default=0)
            if longest_run == 0:
                return f"`{text}`"
            fence = "`" * (longest_run + 1)
            return f"{fence} {text} {fence}"
        if tag in ("strong", "b"):
            inner = inline_children(node, depth).strip()
            return f"**{inner}**" if inner else ""
        if tag in ("em", "i"):
            inner = inline_children(node, depth).strip()
            return f"*{inner}*" if inner else ""
        if tag in ("del", "s"):
            inner = inline_children(node, depth).strip()
            return f"~~{inner}~~" if inner else ""
        if tag == "a":
            href = (node.get("href") or "").strip()
            text = inline_children(node, depth).strip() or href
            return f"[{text}]({href})" if href else text
        if tag in ("video", "audio") and media_rewriter:
            rendered_media = render_media(node)
            return f"\n\n{rendered_media}\n\n" if rendered_media else ""
        if tag == "img":
            src = rewrite_url(str(node.get("src") or ""))
            alt = str(node.get("alt") or "").strip()
            return f"![{alt}]({src})" if src else ""
        return inline_children(node, depth)

    def render_list(list_el: Tag, ordered: bool, indent: int = 0) -> str:
        lines: list[str] = []
        idx = 1
        pad = "  " * indent
        for child in list_el.children:
            if not isinstance(child, Tag):
                continue
            cname = child.name.lower()
            # Defensive compatibility: handle direct child <ul>/<ol> siblings without dropping items.
            if cname in ("ul", "ol"):
                sub = render_list(child, cname == "ol", indent + 1)
                if sub:
                    lines.append(sub)
                continue
            if cname != "li":
                continue
            marker = f"{idx}. " if ordered else "- "
            if ordered:
                idx += 1
            nested: list[str] = []
            parts: list[str] = []
            for n in child.contents:
                if isinstance(n, Tag) and n.name.lower() in ("ul", "ol"):
                    nested.append(render_list(n, n.name.lower() == "ol", indent + 1))
                elif isinstance(n, Tag) and n.name.lower() == "p":
                    txt = inline_children(n).strip()
                    if txt:
                        parts.append(txt)
                else:
                    parts.append(render_inline(n))
            line = re.sub(r"[ \t]+", " ", "".join(parts)).strip()
            lines.append(f"{pad}{marker}{line}")
            for sub in nested:
                if sub:
                    lines.append(sub)
        return "\n".join(lines)

    _CELL_BLOCK_TAGS = frozenset({"p", "div", "li", "ul", "ol", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "table"})

    def render_table(table: Tag) -> str:
        def format_cell(cell: Tag) -> str:
            has_block_kids = any(
                isinstance(c, Tag) and c.name.lower() in _CELL_BLOCK_TAGS
                for c in cell.contents
            )
            if has_block_kids:
                parts: list[str] = []
                inline_acc: list[str] = []

                def flush_acc() -> None:
                    joined = "".join(inline_acc).strip()
                    if joined:
                        parts.append(joined)
                    inline_acc.clear()

                for child in cell.contents:
                    if isinstance(child, Tag) and child.name.lower() in _CELL_BLOCK_TAGS:
                        flush_acc()
                        cname = child.name.lower()
                        if cname == "table":
                            nested_txt = re.sub(r"\s+", " ", child.get_text(" ", strip=True))
                            if nested_txt:
                                parts.append(nested_txt)
                        elif cname in ("ul", "ol"):
                            list_txt = render_list(child, cname == "ol", 0).strip()
                            if list_txt:
                                parts.append(list_txt)
                        else:
                            part_txt = inline_children(child).strip()
                            if part_txt:
                                parts.append(part_txt)
                    else:
                        inline_acc.append(render_inline(child))
                flush_acc()
                text = "\n".join(parts)
            else:
                text = inline_children(cell).strip()
            text = re.sub(r"[ \t]*\n[ \t]*", "<br>", text)
            text = re.sub(r"[ \t]+", " ", text)
            return text.replace("|", "\\|")

        # Collect ONLY direct rows belonging to this table (exclude rows inside nested <table>s).
        direct_trs: list[Tag] = []
        for child in table.children:
            if not isinstance(child, Tag):
                continue
            cname = child.name.lower()
            if cname == "tr":
                direct_trs.append(child)
            elif cname in ("thead", "tbody", "tfoot"):
                for sub in child.children:
                    if isinstance(sub, Tag) and sub.name.lower() == "tr":
                        direct_trs.append(sub)

        rows = []
        for tr in direct_trs:
            cells = [
                format_cell(cell)
                for cell in tr.find_all(["th", "td"], recursive=False)
            ]
            if cells:
                rows.append(cells)
        if not rows:
            return ""
        cols = max(len(r) for r in rows)
        pad_row = lambda r: "| " + " | ".join(r[i] if i < len(r) else "" for i in range(cols)) + " |"
        head = pad_row(rows[0])
        sep = "| " + " | ".join("---" for _ in range(cols)) + " |"
        body = [pad_row(r) for r in rows[1:]]
        return "\n".join([head, sep, *body])

    _CONTAINER_TAGS = frozenset({"html", "body", "div", "section", "article", "main", "header", "footer", "aside"})

    def _is_plain_container(node: Tag) -> bool:
        tag = node.name.lower()
        if tag not in _CONTAINER_TAGS:
            return False
        classes = set(node.get("class") or [])
        if (
            "katex-display" in classes
            or ("math" in classes and "display" in classes)
            or "rich-mermaid" in classes
            or ("mermaid" in classes and tag == "div")
            or "rich-drawio" in classes
            or "rich-callout" in classes
            or ("callout" in classes and node.has_attr("data-callout"))
            or "code-copy-outer-scaffold" in classes
        ):
            return False
        return True

    def render_block(node, depth: int = 0) -> str:
        if isinstance(node, (Doctype, Comment, Declaration, ProcessingInstruction)):
            return ""
        if isinstance(node, NavigableString):
            return str(node).strip()
        if not isinstance(node, Tag):
            return ""
        if depth > 80:
            return _normalize_math_text(re.sub(r"\s+", " ", node.get_text(" ", strip=True)))
        tag = node.name.lower()
        classes = set(node.get("class") or [])
        script_type = str(node.get("type", "")).lower()
        if tag == "script" and "math/tex" in script_type:
            tex = _strip_math_delimiters(node.get_text())
            if not tex:
                return ""
            return _math_markdown(tex, "display" in script_type)
        if tag in ("script", "style", "nav", "head", "meta", "link", "base", "title", "noscript", "template"):
            return ""
        if tag == "svg":
            title_el = node.find("title")
            label = (
                (title_el.get_text(" ", strip=True) if title_el else "")
                or str(node.get("aria-label") or "").strip()
            )
            return f"*{label}*" if label else ""
        if tag == "button" and "code-copy-button" in classes:
            return ""
        if "katex-display" in classes or ("math" in classes and "display" in classes):
            tex = _extract_tex(node) or node.get_text().strip()
            return _math_markdown(tex, True) if tex.strip() else ""
        if re.fullmatch(r"h[1-6]", tag):
            level = min(4, max(1, int(tag[1])))
            text = inline_children(node).strip()
            return f"{'#' * level} {text}" if text else ""
        if tag == "hr":
            return "---"
        if "rich-mermaid" in classes or ("mermaid" in classes and tag in ("div", "pre")):
            data_src = str(node.get("data-mermaid") or "").strip()
            code_el = node.find("code")
            if data_src:
                src = data_src
            elif code_el is not None:
                src = code_el.get_text().strip()
            elif node.find("svg") is not None:
                # Pre-rendered SVG Mermaid without raw source text: skip instead of emitting SVG CSS/labels.
                return ""
            else:
                src = node.get_text().strip()
            return f"```mermaid\n{src}\n```" if src else ""
        if "rich-drawio" in classes:
            d_id = str(node.get("data-drawio-id") or "").strip()
            d_title = str(node.get("data-drawio-title") or "").strip()
            if not d_title:
                cap = node.find("figcaption")
                d_title = cap.get_text().strip() if cap else "架构图"
            d_src = rewrite_url(str(node.get("data-drawio-raw-src") or node.get("data-drawio-src") or "").strip())
            d_svg = str(node.get("data-drawio-raw-svg") or node.get("data-drawio-svg") or "").strip()
            if not d_svg:
                img_el = node.find("img")
                d_svg = str(img_el.get("src") or "").strip() if img_el else ""
            d_svg = rewrite_url(d_svg)
            d_pages = str(node.get("data-drawio-pages") or "1").strip() or "1"
            raw_page_svgs = str(node.get("data-drawio-raw-page-svgs") or node.get("data-drawio-page-svgs") or "").strip()
            d_page_svgs = ",".join(rewrite_url(u.strip()) for u in raw_page_svgs.split(",") if u.strip()) if raw_page_svgs else ""
            d_page_names = str(node.get("data-drawio-page-names") or "").strip()
            d_page_ids = str(node.get("data-drawio-page-ids") or "").strip()
            d_needs_render = str(node.get("data-drawio-needs-render") or "").strip() == "1"
            attrs_parts = []
            if d_id:
                attrs_parts.append(f'id="{d_id}"')
            attrs_parts.append(f'title="{d_title.replace(chr(34), chr(39))}"')
            if d_src:
                attrs_parts.append(f'src="{d_src}"')
            if d_svg:
                attrs_parts.append(f'svg="{d_svg}"')
            if d_pages and d_pages != "1":
                attrs_parts.append(f'pages="{d_pages}"')
            if d_page_svgs:
                attrs_parts.append(f'pageSvgs="{d_page_svgs}"')
            if d_page_names:
                attrs_parts.append(f'pageNames="{d_page_names.replace(chr(34), chr(39))}"')
            if d_page_ids:
                attrs_parts.append(f'pageIds="{d_page_ids.replace(chr(34), chr(39))}"')
            if d_needs_render:
                attrs_parts.append('needsRender="1"')
            attr_str = " ".join(attrs_parts)
            fallback_img = f"![{d_title}]({d_svg})" if d_svg else ""
            return f":::drawio{{{attr_str}}}\n{fallback_img}\n:::" if (d_src or d_svg) else ""
        if "rich-callout" in classes or ("callout" in classes and node.has_attr("data-callout")):
            kind = str(node.get("data-callout") or "note").strip().lower() or "note"
            inner = render_blocks(node, depth + 1)
            quoted = (
                "\n".join(f"> {line}" if line.strip() else ">" for line in inner.splitlines())
                if inner
                else ">"
            )
            return f"> [!{kind}]\n{quoted}"
        if tag == "details":
            summary_el = next(
                (c for c in node.contents if isinstance(c, Tag) and c.name.lower() == "summary"),
                None,
            )
            summary_text = inline_children(summary_el).strip() if summary_el else "展开详情"
            body_el = next(
                (
                    c
                    for c in node.contents
                    if isinstance(c, Tag) and "rich-details-body" in (c.get("class") or [])
                ),
                None,
            )
            if body_el is not None:
                body_md = render_blocks(body_el, depth + 1)
            else:
                parts = []
                for child in node.contents:
                    if child is summary_el:
                        continue
                    rendered_child = render_block(child, depth + 1)
                    if rendered_child and rendered_child.strip():
                        parts.append(rendered_child.strip())
                body_md = "\n\n".join(parts)
            open_attr = " open" if node.has_attr("open") else ""
            return f"<details{open_attr}>\n<summary>{summary_text}</summary>\n\n{body_md}\n\n</details>"
        if tag == "pre" or "code-copy-outer-scaffold" in classes:
            pre = node if tag == "pre" else node.find("pre")
            if not pre:
                return ""
            code_el = pre.find("code")
            ignored = {
                "sourcecode", "code-with-copy", "hljs", "numbersource",
                "cell-code", "highlight", "codehilite", "code-copy-outer-scaffold",
            }
            lang = ""
            for el in (code_el, pre, node):
                if not el:
                    continue
                dl = str(el.get("data-lang") or "").strip()
                if dl:
                    lang = dl.lower()
                    break
                cls_list = el.get("class") or []
                for cls in cls_list:
                    m = re.match(r"^(?:language|lang)-([a-z0-9_+-]+)$", cls, re.I)
                    if m:
                        lang = m.group(1).lower()
                        break
                if lang:
                    break
                for cls in cls_list:
                    low = cls.lower()
                    if low not in ignored and re.fullmatch(r"[a-z][a-z0-9_+-]{0,15}", low):
                        lang = low
                        break
                if lang:
                    break
            text = (code_el.get_text() if code_el else pre.get_text()).rstrip("\n")
            longest_run = max((len(m.group(0)) for m in re.finditer(r"`+", text)), default=0)
            fence = "`" * max(3, longest_run + 1)
            return f"{fence}{lang}\n{text}\n{fence}"
        if tag == "blockquote":
            inner = render_blocks(node, depth + 1)
            if not inner:
                return ""
            return "\n".join(f"> {line}" if line.strip() else ">" for line in inner.splitlines())
        if tag == "ul":
            return render_list(node, False)
        if tag == "ol":
            return render_list(node, True)
        if tag == "table":
            return render_table(node)
        if tag in ("video", "audio") and media_rewriter:
            return render_media(node)
        if tag == "figure":
            parts = []
            if media_rewriter:
                for media in node.find_all(["video", "audio"]):
                    rendered_media = render_media(media)
                    if rendered_media:
                        parts.append(rendered_media)
            for img in node.find_all("img"):
                md_img = render_inline(img)
                if md_img:
                    parts.append(md_img)
            cap = node.find("figcaption")
            if cap:
                cap_txt = inline_children(cap).strip()
                if cap_txt:
                    parts.append(f"*{cap_txt}*")
            return "\n\n".join(parts)
        if tag == "p":
            return inline_children(node).strip()
        if tag in _CONTAINER_TAGS:
            return render_blocks(node, depth + 1)
        return inline_children(node).strip()

    inline_tags = {"a", "span", "strong", "b", "em", "i", "code", "del", "s", "img", "br", "sub", "sup", "math"}

    def render_blocks(container: Tag, depth: int = 0) -> str:
        """Iteratively flatten arbitrary nesting depths of generic containers without Python stack overflow."""
        blocks: list[str] = []
        inline_buf: list[str] = []

        def flush_inline():
            joined = "".join(inline_buf).strip()
            if joined:
                blocks.append(joined)
            inline_buf.clear()

        stack = [iter(container.contents)]
        while stack:
            child = next(stack[-1], None)
            if child is None:
                flush_inline()
                stack.pop()
                continue
            if isinstance(child, (Doctype, Comment, Declaration, ProcessingInstruction)):
                continue
            is_inline = isinstance(child, NavigableString) or (
                isinstance(child, Tag)
                and child.name.lower() in inline_tags
                and "katex-display" not in (child.get("class") or [])
                and not ({"math", "display"} <= set(child.get("class") or []))
            )
            if is_inline:
                inline_buf.append(render_inline(child))
            elif isinstance(child, Tag) and _is_plain_container(child):
                flush_inline()
                stack.append(iter(child.contents))
            else:
                flush_inline()
                b = render_block(child, depth)
                if b and b.strip():
                    blocks.append(b.strip())
        flush_inline()
        return "\n\n".join(blocks)

    out = render_blocks(root_container)
    return re.sub(r"\n{3,}", "\n\n", out).strip()


def _load_page_html(store: TaskStore, chapters: Chapters, source_id: str, page: dict) -> str:
    with store.db() as conn:
        row = conn.execute(
            "SELECT body FROM chapter_edits WHERE source_id=? AND id=?", (source_id, page["id"])
        ).fetchone()
        if row and row["body"] is not None:
            return row["body"]
    local_path = page.get("localPath")
    folder = page.get("snapshotFolder") or source_id
    if local_path:
        path = chapters.root / folder / local_path
        if path.is_file():
            return path.read_text(encoding="utf-8", errors="replace")
    return ""


_PLAN_PRIORITY_LABELS: dict[str, str] = {
    "core": "核心",
    "important": "重要",
    "optional": "了解",
}


def _safe_notes_rewriter(asset_rewriter: Callable[[str], str] | None) -> Callable[[str], str] | None:
    if not asset_rewriter:
        return None

    def _rewrite(url: str) -> str:
        try:
            return asset_rewriter(url)
        except ValueError:
            return url

    return _rewrite


def _format_notes_section(
    state: dict,
    sticky_notes: list[dict],
    asset_rewriter: Callable[[str], str] | None = None,
) -> str:
    sections: list[str] = []
    plan_items = state.get("plan") if isinstance(state.get("plan"), list) else []
    if plan_items:
        plan_lines: list[str] = []
        for item in plan_items:
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or "").strip()
            if not title:
                continue
            done = bool(item.get("done"))
            checkbox = "x" if done else " "
            priority_label = _PLAN_PRIORITY_LABELS.get(str(item.get("priority") or "important"), "重要")
            completed_at = str(item.get("completedAt") or "").strip()
            completed_suffix = (
                f" _(完成于 {completed_at[:16].replace('T', ' ')})_"
                if (done and completed_at)
                else ""
            )
            plan_lines.append(f"- [{checkbox}] [{priority_label}] {title}{completed_suffix}")
            item_note = str(item.get("note") or "").strip()
            if item_note:
                indented_note = "\n".join(
                    f"  > {line}" if line.strip() else "  >"
                    for line in item_note.splitlines()
                )
                plan_lines.append(indented_note)
            evidences = item.get("evidence") if isinstance(item.get("evidence"), list) else []
            for ev in evidences:
                if not isinstance(ev, dict):
                    continue
                kind = str(ev.get("kind") or "").strip().lower()
                url = str(ev.get("url") or "").strip()
                caption = str(ev.get("caption") or "").strip()
                if not url:
                    continue
                if kind == "image":
                    alt = caption or "学习证据"
                    plan_lines.append(f"  ![{alt}]({url})")
                elif kind == "link":
                    label = caption or url
                    plan_lines.append(f"  - 参考链接：[{label}]({url})")
        if plan_lines:
            sections.append("## 学习计划\n\n" + "\n".join(plan_lines))
    page_note = (state.get("note") or "").strip()
    if page_note:
        sections.append(f"## 我的学习笔记\n\n{page_note}")
    if sticky_notes:
        items = []
        for idx, n in enumerate(sticky_notes, 1):
            quote = (n.get("quote") or "").strip().replace("\n", "\n> ")
            content = (n.get("content") or "").strip()
            block = f"### 便利贴 {idx}\n\n"
            if quote:
                block += f"> {quote}\n\n"
            block += content
            items.append(block.strip())
        sections.append("## 原文便利贴\n\n" + "\n\n".join(items))
    if not sections:
        return ""
    rendered = "\n\n---\n\n" + "\n\n".join(sections)
    safe_rewriter = _safe_notes_rewriter(asset_rewriter)
    return _rewrite_markdown_assets(rendered, safe_rewriter) if safe_rewriter else rendered


def _build_frontmatter(
    title: str,
    source_name: str,
    progress: int = 0,
    ids: dict[str, str] | None = None,
) -> str:
    safe_title = title.replace('"', '\\"')
    safe_source = source_name.replace('"', '\\"')
    exported = time.strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        "---",
        f'title: "{safe_title}"',
        f'source: "{safe_source}"',
        f'exported_at: "{exported}"',
    ]
    # Stable ids let the Android app update an existing source on re-import
    # instead of duplicating it or orphaning the reader's notes.
    for key, value in (ids or {}).items():
        if value:
            cleaned = re.sub(r"[\r\n]+", " ", str(value)).strip()
            safe_value = cleaned.replace("\\", "\\\\").replace('"', '\\"')
            lines.append(f'{key}: "{safe_value}"')
    if progress:
        lines.append(f"progress: {progress}%")
    lines.append("---")
    return "\n".join(lines)


_SOURCE_FRAMEWORKS_CACHE: dict[tuple[str, str], tuple[tuple, list[str]]] = {}
_SOURCE_FRAMEWORKS_LOCK = threading.RLock()


def invalidate_source_frameworks_cache(source_id: str | None = None) -> None:
    """Clear cached framework lists for one source or all sources."""
    with _SOURCE_FRAMEWORKS_LOCK:
        if source_id is None:
            _SOURCE_FRAMEWORKS_CACHE.clear()
            return
        for key in [k for k in _SOURCE_FRAMEWORKS_CACHE if k[1] == source_id]:
            _SOURCE_FRAMEWORKS_CACHE.pop(key, None)


def _source_frameworks_fingerprint(store: TaskStore, chapters: Chapters, source_id: str) -> tuple:
    folder = source_id
    manifest = chapters.root / folder / "manifest.json"
    if source_id == "d2l-zh" and not manifest.is_file():
        folder = "d2l"
        manifest = chapters.root / folder / "manifest.json"
    manifest_sig: tuple[str, int, int] | None = None
    if manifest.is_file():
        st = manifest.stat()
        manifest_sig = (folder, st.st_mtime_ns, st.st_size)
    with store.db() as conn:
        edits_row = conn.execute(
            """SELECT COUNT(*), COALESCE(MAX(revision), 0), COALESCE(SUM(revision), 0),
                      COALESCE(SUM(deleted), 0), COALESCE(SUM(LENGTH(body)), 0)
               FROM chapter_edits WHERE source_id=?""",
            (source_id,),
        ).fetchone()
        edits_sig = tuple(edits_row) if edits_row else (0, 0, 0, 0, 0)
        imported_sig = None
        if manifest_sig is None:
            imp_row = conn.execute(
                """SELECT COUNT(*), COALESCE(MAX(rowid), 0)
                   FROM imported_pages WHERE source_id=? AND status IN ('succeeded','completed')""",
                (source_id,),
            ).fetchone()
            imported_sig = tuple(imp_row) if imp_row else (0, 0)
    return (manifest_sig, edits_sig, imported_sig)


def source_frameworks(store: TaskStore, chapters: Chapters, source_id: str) -> list[str]:
    """Return detected variant labels across a source, preserving first-seen order."""
    cache_key = (str(chapters.root.resolve()), source_id)
    fingerprint = _source_frameworks_fingerprint(store, chapters, source_id)
    with _SOURCE_FRAMEWORKS_LOCK:
        cached = _SOURCE_FRAMEWORKS_CACHE.get(cache_key)
        if cached is not None and cached[0] == fingerprint:
            return list(cached[1])

    pages = chapters.list(source_id)["pages"]
    with store.db() as conn:
        edited_bodies = {
            row["id"]: row["body"]
            for row in conn.execute(
                "SELECT id, body FROM chapter_edits WHERE source_id=? AND body IS NOT NULL",
                (source_id,),
            )
        }
    found: list[str] = []
    for page in pages:
        body = edited_bodies.get(page["id"])
        if body is None:
            local_path = page.get("localPath")
            folder = page.get("snapshotFolder") or source_id
            if local_path:
                path = chapters.root / folder / local_path
                body = path.read_text(encoding="utf-8", errors="replace") if path.is_file() else ""
            else:
                body = ""
        detection = detect_frameworks(body)
        for name in detection.frameworks:
            if name not in found:
                found.append(name)

    with _SOURCE_FRAMEWORKS_LOCK:
        _SOURCE_FRAMEWORKS_CACHE[cache_key] = (fingerprint, list(found))
    return found


def export_chapter_markdown(store: TaskStore, chapters: Chapters, source_id: str, page_id: str, framework: str | None = None, variant: str | None = None) -> tuple[str, str]:
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")
    listing = chapters.list(source_id)["pages"]
    page = next((p for p in listing if p["id"] == page_id), None)
    if not page:
        raise KeyError("章节不存在")

    raw_html = _load_page_html(store, chapters, source_id, page)
    raw_html = extract_framework_view(raw_html, framework, variant)
    stage = _AssetStage(chapters, source_id, inline=True)
    rewriter = stage.rewriter(page)
    body_md = html_to_markdown(raw_html, asset_rewriter=rewriter)
    state = (chapters.reading_state(source_id, page_id) or {}).get("state") or {}
    sticky_notes = store.list_notes(source_id, page_id)

    title = page.get("title") or "未命名章节"
    frontmatter = _build_frontmatter(title, source.get("name") or source_id, int(state.get("progress") or 0))
    heading = "" if re.match(r"^#\s+", body_md) else f"# {title}\n\n"
    notes_md = _format_notes_section(state, sticky_notes, asset_rewriter=rewriter)
    full_md = f"{frontmatter}\n\n{heading}{body_md}{notes_md}\n"
    filename = f"{sanitize_filename(title, 'chapter')}.md"
    return filename, full_md


def resolve_local_asset(chapters: Chapters, source_id: str, page: dict, url: str) -> Path | None:
    """Map a page-relative or /content/ URL onto a file inside the library."""
    clean = unquote(url.split("?", 1)[0].split("#", 1)[0])
    if clean.startswith("/content/"):
        rel = clean.removeprefix("/content/").lstrip("/")
        cand = (chapters.root / rel).resolve()
        if cand.is_file() and str(cand).startswith(str(chapters.root.resolve())):
            return cand
    if clean.startswith("/media/"):
        rel = clean.removeprefix("/media/").lstrip("/")
        cand = (MEDIA_ROOT / rel).resolve()
        if cand.is_file() and str(cand).startswith(str(MEDIA_ROOT.resolve())):
            return cand
    if not re.match(r"^(?:https?:|data:|mailto:|#)", clean):
        folder = page.get("snapshotFolder") or source_id
        local_path = page.get("localPath") or ""
        base_dir = (chapters.root / folder / local_path).parent if local_path else (chapters.root / folder)
        # Older uploads wrote ``assets/…`` without the page-relative ``../``.
        for base in (base_dir, chapters.root / folder):
            cand = (base / clean).resolve()
            if cand.is_file() and str(cand).startswith(str(chapters.root.resolve())):
                return cand
    return None


def register_asset(src_path: Path, bundled: dict[Path, str], counts: dict[str, int]) -> str:
    """Give one local file a stable ``assets/<name>`` slot, deduplicating repeats."""
    if src_path in bundled:
        return bundled[src_path]
    stem = sanitize_filename(src_path.stem, "asset")
    ext = src_path.suffix.lower() or ".bin"
    key = f"{stem}{ext}".lower()
    count = counts.get(key, 0)
    counts[key] = count + 1
    final_name = f"{stem}{ext}" if count == 0 else f"{stem}-{count + 1}{ext}"
    zip_path = f"assets/{final_name}"
    bundled[src_path] = zip_path
    return zip_path


def _order_tree(pages: list[dict]) -> list[tuple[dict, int, list[dict]]]:
    by_parent: dict[str | None, list[dict]] = {}
    valid_ids = {p["id"] for p in pages}
    for p in pages:
        pid = p.get("parentId") if p.get("parentId") in valid_ids else None
        by_parent.setdefault(pid, []).append(p)
    for group in by_parent.values():
        group.sort(key=lambda item: (float(item.get("order", 0)), item["id"]))

    ordered: list[tuple[dict, int, list[dict]]] = []
    visited: set[str] = set()

    def walk(parent_id: str | None, depth: int):
        for p in by_parent.get(parent_id, []):
            if p["id"] in visited:
                continue
            visited.add(p["id"])
            children = by_parent.get(p["id"], [])
            ordered.append((p, depth, children))
            walk(p["id"], depth + 1)

    walk(None, 0)
    for p in pages:
        if p["id"] not in visited:
            ordered.append((p, 0, []))
    return ordered


def export_source_markdown(store: TaskStore, chapters: Chapters, source_id: str, framework: str | None = None, variant: str | None = None) -> tuple[str, str]:
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")
    source_name = source.get("name") or source_id
    pages = chapters.list(source_id)["pages"]
    ordered = _order_tree(pages)

    stage = _AssetStage(chapters, source_id, inline=True)
    toc_lines = []
    chapter_blocks = []
    for idx, (page, depth, _children) in enumerate(ordered, 1):
        title = page.get("title") or f"章节 {idx}"
        toc_lines.append(f"{'  ' * depth}- {title}")
        raw_html = _load_page_html(store, chapters, source_id, page)
        raw_html = extract_framework_view(raw_html, framework, variant)
        # Inline local images so the default single-file download is self-contained.
        rewriter = stage.rewriter(page)
        body_md = html_to_markdown(raw_html, asset_rewriter=rewriter)
        state = (chapters.reading_state(source_id, page["id"]) or {}).get("state") or {}
        sticky_notes = store.list_notes(source_id, page["id"])
        notes_md = _format_notes_section(state, sticky_notes, asset_rewriter=rewriter)
        h_level = "#" * min(4, depth + 2)
        chapter_blocks.append(f"{h_level} {title}\n\n{body_md}{notes_md}")

    frontmatter = _build_frontmatter(source_name, source_name)
    desc = (source.get("description") or "").strip()
    intro = f"# {source_name}\n\n" + (f"{desc}\n\n" if desc else "")
    toc = "## 目录\n\n" + "\n".join(toc_lines) + "\n\n---\n\n" if toc_lines else ""
    full_md = frontmatter + "\n\n" + intro + toc + "\n\n---\n\n".join(chapter_blocks) + "\n"
    filename = f"{sanitize_filename(source_name, source_id)}.md"
    return filename, full_md


_ALLOWED_SOURCE_HTML_EXTS = frozenset({".html", ".htm"})


def _resolve_source_content_folder(chapters: Chapters, source_id: str, source: dict | None = None) -> str:
    root = chapters.root
    if (root / source_id).is_dir():
        return source_id
    if isinstance(source, dict):
        hint = str(source.get("folder") or "").strip()
        if hint and "/" not in hint and "\\" not in hint and hint not in (".", "..") and (root / hint).is_dir():
            return hint
    if source_id == "d2l-zh" and (root / "d2l").is_dir():
        return "d2l"
    return source_id


def build_single_source_meta(
    store: TaskStore,
    chapters: Chapters,
    source_id: str,
    *,
    include_history: bool = True,
) -> dict:
    """Build a lossless, lightweight JSON metadata bundle for one source (excluding large media binaries)."""
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")

    with store.lock, store.db() as conn:
        src_row = conn.execute(
            "SELECT payload, archived, archived_at, group_id, pinned, pinned_at FROM sources WHERE id=?",
            (source_id,),
        ).fetchone()
        if not src_row:
            raise KeyError("资料源不存在")
        source_payload = store._source_row(src_row, include_archived_at=bool(src_row["archived"]))
        group_id = src_row["group_id"]
        source_group = None
        if group_id:
            grp_row = conn.execute(
                "SELECT id, name, sort_order, created_at, updated_at FROM source_groups WHERE id=?",
                (group_id,),
            ).fetchone()
            if grp_row:
                source_group = store._group_row(grp_row)

        imported_pages = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM imported_pages WHERE source_id=?",
                (source_id,),
            ).fetchall()
        ]
        imported_assets = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM imported_assets WHERE source_id=?",
                (source_id,),
            ).fetchall()
        ]
        chapter_edits = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM chapter_edits WHERE source_id=?",
                (source_id,),
            ).fetchall()
        ]
        chapter_edit_history: list[dict] = []
        if include_history:
            chapter_edit_history = [
                dict(r)
                for r in conn.execute(
                    "SELECT source_id, page_id, title, body, origin, revision, char_count, created_at "
                    "FROM chapter_edit_history WHERE source_id=? ORDER BY id ASC",
                    (source_id,),
                ).fetchall()
            ]
        order_row = conn.execute(
            "SELECT source_id, descending FROM chapter_orders WHERE source_id=?",
            (source_id,),
        ).fetchone()
        chapter_order = dict(order_row) if order_row else None
        reading_states = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM reading_states WHERE source_id=?",
                (source_id,),
            ).fetchall()
        ]
        notes = [
            dict(r)
            for r in conn.execute(
                "SELECT * FROM notes WHERE source_id=?",
                (source_id,),
            ).fetchall()
        ]
        chapter_subtitles: list[dict] = []
        has_sub_table = conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='chapter_subtitles'"
        ).fetchone()
        if has_sub_table:
            chapter_subtitles = [
                dict(r)
                for r in conn.execute(
                    "SELECT * FROM chapter_subtitles WHERE source_id=?",
                    (source_id,),
                ).fetchall()
            ]

    # Mirror manifest.json pages when imported_pages is empty or missing manifest entries
    # (e.g., crawled/pre-packaged sources like d2l-zh whose catalog lives in manifest.json).
    content_folder = _resolve_source_content_folder(chapters, source_id, source_payload)
    manifest_path = chapters.root / content_folder / "manifest.json"
    if manifest_path.is_file():
        try:
            manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
            raw_manifest_pages = manifest_data.get("pages") if isinstance(manifest_data, dict) else None
            if isinstance(raw_manifest_pages, list) and raw_manifest_pages:
                existing_ids = {str(p.get("id") or "") for p in imported_pages if isinstance(p, dict)}
                now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
                for idx, item in enumerate(raw_manifest_pages):
                    if not isinstance(item, dict):
                        continue
                    pid = str(item.get("id") or "").strip()
                    if not pid or pid in existing_ids:
                        continue
                    existing_ids.add(pid)
                    imported_pages.append({
                        "source_id": source_id,
                        "id": pid,
                        "parent_id": item.get("parent_id", item.get("parentId")),
                        "title": str(item.get("title") or "未命名章节"),
                        "slug": str(item.get("slug") or ""),
                        "page_type": str(item.get("page_type", item.get("pageType", "article")) or "article"),
                        "original_url": str(item.get("original_url", item.get("originalUrl", "")) or ""),
                        "local_path": str(item.get("local_path", item.get("localPath", "")) or ""),
                        "catalog_order": item.get("order", item.get("catalog_order", idx)),
                        "status": "succeeded",
                        "updated_at": str(item.get("updated_at", item.get("updatedAt", now_iso)) or now_iso),
                    })
        except Exception:
            pass

    return {
        "formatVersion": 1,
        "sourceId": source_id,
        "exportedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "source": source_payload,
        "sourceGroup": source_group,
        "importedPages": imported_pages,
        "importedAssets": imported_assets,
        "chapterEdits": chapter_edits,
        "chapterEditHistory": chapter_edit_history,
        "chapterOrder": chapter_order,
        "readingStates": reading_states,
        "notes": notes,
        "chapterSubtitles": chapter_subtitles,
    }


def export_source_zip_to_path(
    store: TaskStore,
    chapters: Chapters,
    source_id: str,
    dest_path: Path,
    *,
    include_source_meta: bool = True,
) -> str:
    """Stream-write a single-source offline package ZIP directly to `dest_path` (no BytesIO spike)."""
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")
    source_name = source.get("name") or source_id
    pages = chapters.list(source_id)["pages"]
    valid_ids = {p["id"] for p in pages}

    by_parent: dict[str | None, list[dict]] = {}
    for p in pages:
        pid = p.get("parentId") if p.get("parentId") in valid_ids else None
        by_parent.setdefault(pid, []).append(p)
    for group in by_parent.values():
        group.sort(key=lambda item: (float(item.get("order", 0)), item["id"]))

    # Map each page to a clean, deterministic relative path inside the ZIP
    page_paths: dict[str, str] = {}
    ordered_entries: list[tuple[dict, int, str]] = []
    visited: set[str] = set()

    def assign_paths(parent_id: str | None, dir_prefix: str, depth: int):
        siblings = by_parent.get(parent_id, [])
        width = max(2, len(str(len(siblings))))
        used_names: set[str] = set()
        for idx, p in enumerate(siblings, 1):
            if p["id"] in visited:
                continue
            visited.add(p["id"])
            base = f"{idx:0{width}d}-{sanitize_filename(p.get('title') or p['id'], f'ch-{idx}')}"
            candidate = base
            suffix = 2
            while candidate.lower() in used_names:
                candidate = f"{base}-{suffix}"
                suffix += 1
            used_names.add(candidate.lower())

            children = [c for c in by_parent.get(p["id"], []) if c["id"] not in visited]
            if children:
                folder_rel = posixpath.join(dir_prefix, candidate) if dir_prefix else candidate
                md_rel = posixpath.join(folder_rel, "README.md")
                page_paths[p["id"]] = md_rel
                ordered_entries.append((p, depth, md_rel))
                assign_paths(p["id"], folder_rel, depth + 1)
            else:
                md_rel = posixpath.join(dir_prefix, f"{candidate}.md") if dir_prefix else f"{candidate}.md"
                page_paths[p["id"]] = md_rel
                ordered_entries.append((p, depth, md_rel))

    assign_paths(None, "", 0)

    # Track bundled local assets so each file is written once into assets/
    bundled_assets: dict[Path, str] = {}
    asset_name_counts: dict[str, int] = {}

    notes_digest: list[str] = []
    toc_lines: list[str] = []
    source_meta = build_single_source_meta(store, chapters, source_id) if include_source_meta else None

    with zipfile.ZipFile(dest_path, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for page, depth, md_rel in ordered_entries:
            title = page.get("title") or "未命名章节"
            toc_lines.append(f"{'  ' * depth}- [{title}]({md_rel})")
            rel_dir = posixpath.dirname(md_rel)

            def make_rewriter(p=page, cur_dir=rel_dir):
                def _rewrite(url: str) -> str:
                    asset_file = resolve_local_asset(chapters, source_id, p, url)
                    if not asset_file:
                        return url
                    asset_zip_path = register_asset(asset_file, bundled_assets, asset_name_counts)
                    return posixpath.relpath(asset_zip_path, cur_dir or ".")

                return _rewrite

            raw_html = _load_page_html(store, chapters, source_id, page)
            page_rewriter = make_rewriter()
            body_md = html_to_markdown(raw_html, asset_rewriter=page_rewriter, media_rewriter=page_rewriter)
            state = (chapters.reading_state(source_id, page["id"]) or {}).get("state") or {}
            sticky_notes = store.list_notes(source_id, page["id"])
            notes_md = _format_notes_section(state, sticky_notes, asset_rewriter=page_rewriter)

            if (state.get("note") or "").strip() or sticky_notes or (state.get("plan") or []):
                digest_notes_md = _format_notes_section(
                    state,
                    sticky_notes,
                    asset_rewriter=make_rewriter(p=page, cur_dir=""),
                )
                notes_digest.append(
                    f"## [{title}]({md_rel})\n{digest_notes_md.removeprefix(chr(10) + chr(10) + '---')}"
                )

            raw_source_kind = str(source.get("kind") or "").strip()
            frontmatter_ids: dict[str, str] = {"source_id": source_id, "page_id": page["id"]}
            if raw_source_kind and raw_source_kind.lower() != "file":
                frontmatter_ids["source_kind"] = raw_source_kind
            frontmatter = _build_frontmatter(
                title,
                source_name,
                int(state.get("progress") or 0),
                ids=frontmatter_ids,
            )
            heading = "" if re.match(r"^#\s+", body_md) else f"# {title}\n\n"
            content = f"{frontmatter}\n\n{heading}{body_md}{notes_md}\n"
            zf.writestr(md_rel, content.encode("utf-8"))

        for src_path, zip_path in bundled_assets.items():
            zf.write(src_path, arcname=zip_path)

        # Complex imports carry the original source alongside semantic Markdown.
        # Only pack compliant single-layer regular .html/.htm files (no symlinks or non-HTML).
        content_folder = _resolve_source_content_folder(chapters, source_id, source)
        layout_source = chapters.root / content_folder / "source"
        if layout_source.is_dir() and not layout_source.is_symlink():
            seen_source_names: set[str] = set()
            for original in sorted(layout_source.iterdir()):
                if original.is_symlink() or not original.is_file():
                    continue
                if original.name.startswith(".") or original.suffix.lower() not in _ALLOWED_SOURCE_HTML_EXTS:
                    continue
                lower_name = original.name.lower()
                if lower_name in seen_source_names:
                    continue
                seen_source_names.add(lower_name)
                zf.write(original, arcname=f"source/{original.name}")

        if source_meta is not None:
            zf.writestr(
                "source_meta.json",
                json.dumps(source_meta, ensure_ascii=False).encode("utf-8"),
            )

        exported_at = time.strftime("%Y-%m-%d %H:%M:%S")
        desc = (source.get("description") or "").strip()
        readme_parts = [
            f"# {source_name}",
            desc if desc else "",
            f"> 导出时间：{exported_at} · 共 {len(ordered_entries)} 篇章节 · 兼容 Obsidian / Typora / VS Code / GitHub",
            "## 目录\n\n" + ("\n".join(toc_lines) if toc_lines else "_暂无章节_"),
        ]
        if notes_digest:
            readme_parts.append("📝 全部个人学习笔记与便利贴汇总见 [NOTES.md](NOTES.md)")
        zf.writestr("README.md", ("\n\n".join(p for p in readme_parts if p) + "\n").encode("utf-8"))

        if notes_digest:
            zf.writestr(
                "NOTES.md",
                (f"# {source_name} — 学习笔记与便利贴汇总\n\n" + "\n\n---\n\n".join(notes_digest) + "\n").encode("utf-8"),
            )

    return f"{sanitize_filename(source_name, source_id)}.zip"


def export_source_zip(
    store: TaskStore,
    chapters: Chapters,
    source_id: str,
    *,
    include_source_meta: bool = True,
) -> tuple[str, bytes]:
    fd, tmp_name = tempfile.mkstemp(prefix="ll-export-", suffix=".zip")
    os.close(fd)
    tmp_path = Path(tmp_name)
    try:
        filename = export_source_zip_to_path(
            store,
            chapters,
            source_id,
            tmp_path,
            include_source_meta=include_source_meta,
        )
        return filename, tmp_path.read_bytes()
    finally:
        tmp_path.unlink(missing_ok=True)


class _AssetStage:
    """Collect the local files a materialized Markdown file links to."""

    def __init__(self, chapters: Chapters, source_id: str, inline: bool = False):
        self.chapters = chapters
        self.source_id = source_id
        self.inline = inline
        self._bundled: dict[Path, str] = {}
        self._counts: dict[str, int] = {}
        self.assets: dict[str, bytes] = {}

    def rewriter(self, page: dict) -> Callable[[str], str]:
        def _rewrite(url: str) -> str:
            # External and already embedded images must remain untouched.
            if re.match(r"^(?:https?://|//|data:|mailto:|#)", url.strip(), re.I):
                return url
            asset_file = resolve_local_asset(self.chapters, self.source_id, page, url)
            if not asset_file:
                raise ValueError(f"file_asset_missing: {url}")
            if self.inline:
                mime = mimetypes.guess_type(asset_file.name)[0] or "application/octet-stream"
                encoded = base64.b64encode(asset_file.read_bytes()).decode("ascii")
                return f"data:{mime};base64,{encoded}"
            relative = register_asset(asset_file, self._bundled, self._counts)
            if relative not in self.assets:
                self.assets[relative] = asset_file.read_bytes()
            return relative

        return _rewrite


def materialize_chapter(store: TaskStore, chapters: Chapters, source_id: str, page_id: str, framework: str | None = None, variant: str | None = None
                        ) -> tuple[str, str, dict[str, bytes]]:
    """Stage one chapter as ``<stem>.md`` plus the assets it links to.

    The Markdown is byte-identical to :func:`export_chapter_markdown` except that
    image links point at the relative paths returned in the asset mapping.
    """
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")
    listing = chapters.list(source_id)["pages"]
    page = next((p for p in listing if p["id"] == page_id), None)
    if not page:
        raise KeyError("章节不存在")

    stage = _AssetStage(chapters, source_id)
    rewriter = stage.rewriter(page)
    raw_html = _load_page_html(store, chapters, source_id, page)
    raw_html = extract_framework_view(raw_html, framework, variant)
    body_md = html_to_markdown(raw_html, asset_rewriter=rewriter)
    state = (chapters.reading_state(source_id, page_id) or {}).get("state") or {}
    sticky_notes = store.list_notes(source_id, page_id)

    title = page.get("title") or "未命名章节"
    frontmatter = _build_frontmatter(title, source.get("name") or source_id, int(state.get("progress") or 0))
    heading = "" if re.match(r"^#\s+", body_md) else f"# {title}\n\n"
    notes_md = _format_notes_section(state, sticky_notes, asset_rewriter=rewriter)
    full_md = f"{frontmatter}\n\n{heading}{body_md}{notes_md}\n"
    return sanitize_filename(title, "chapter"), full_md, stage.assets


def materialize_source(store: TaskStore, chapters: Chapters, source_id: str, framework: str | None = None, variant: str | None = None
                       ) -> tuple[str, str, dict[str, bytes]]:
    """Stage a whole source as one ``<stem>.md`` plus the assets it links to."""
    source = store.get_source(source_id)
    if not source:
        raise KeyError("资料源不存在")
    source_name = source.get("name") or source_id
    pages = chapters.list(source_id)["pages"]
    ordered = _order_tree(pages)
    stage = _AssetStage(chapters, source_id)

    toc_lines = []
    chapter_blocks = []
    for idx, (page, depth, _children) in enumerate(ordered, 1):
        title = page.get("title") or f"章节 {idx}"
        toc_lines.append(f"{'  ' * depth}- {title}")
        raw_html = _load_page_html(store, chapters, source_id, page)
        raw_html = extract_framework_view(raw_html, framework, variant)
        rewriter = stage.rewriter(page)
        body_md = html_to_markdown(raw_html, asset_rewriter=rewriter)
        state = (chapters.reading_state(source_id, page["id"]) or {}).get("state") or {}
        sticky_notes = store.list_notes(source_id, page["id"])
        notes_md = _format_notes_section(state, sticky_notes, asset_rewriter=rewriter)
        h_level = "#" * min(4, depth + 2)
        chapter_blocks.append(f"{h_level} {title}\n\n{body_md}{notes_md}")

    frontmatter = _build_frontmatter(source_name, source_name)
    desc = (source.get("description") or "").strip()
    intro = f"# {source_name}\n\n" + (f"{desc}\n\n" if desc else "")
    toc = "## 目录\n\n" + "\n".join(toc_lines) + "\n\n---\n\n" if toc_lines else ""
    full_md = frontmatter + "\n\n" + intro + toc + "\n\n---\n\n".join(chapter_blocks) + "\n"
    return sanitize_filename(source_name, source_id), full_md, stage.assets
