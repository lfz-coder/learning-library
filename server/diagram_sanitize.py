"""Security validation and sanitization for draw.io XML (.drawio) and exported SVG."""
from __future__ import annotations

import base64
import binascii
import html
import zlib
from urllib.parse import unquote
import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Any

MAX_DRAWIO_XML_BYTES = 10 * 1024 * 1024
MAX_DRAWIO_SVG_BYTES = 10 * 1024 * 1024

_DOCTYPE_OR_ENTITY_RE = re.compile(r"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)

_DANGEROUS_HTML_TAG_BLOCK_RE = re.compile(
    r"<\s*(script|iframe|object|embed|applet|style|form|base|meta|link)\b[^>]*>.*?<\s*/\s*\1\s*>",
    re.IGNORECASE | re.DOTALL,
)
_DANGEROUS_HTML_TAG_SINGLE_RE = re.compile(
    r"<\s*/?\s*(script|iframe|object|embed|applet|style|form|base|meta|link)\b[^>]*/?>",
    re.IGNORECASE | re.DOTALL,
)
_HTML_EVENT_ATTR_RE = re.compile(
    r"""\s+on[a-zA-Z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)""",
    re.IGNORECASE,
)
_HTML_DANGEROUS_SCHEME_RE = re.compile(
    r"""(href|xlink:href|src|action|formaction)\s*=\s*(["']?)\s*(?:javascript|vbscript|data\s*:\s*text/html|data\s*:\s*image/svg\+xml)\s*:""",
    re.IGNORECASE,
)
_CSS_DANGEROUS_RE = re.compile(
    r"(?:expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding\s*:|@import\b)",
    re.IGNORECASE,
)
SVG_NS = "http://www.w3.org/2000/svg"
XLINK_NS = "http://www.w3.org/1999/xlink"
XHTML_NS = "http://www.w3.org/1999/xhtml"

ET.register_namespace("", SVG_NS)
ET.register_namespace("xlink", XLINK_NS)
ET.register_namespace("xhtml", XHTML_NS)

_ALLOWED_SVG_TAGS = {
    "svg",
    "g",
    "defs",
    "symbol",
    "use",
    "title",
    "desc",
    "metadata",
    "rect",
    "circle",
    "ellipse",
    "line",
    "polyline",
    "polygon",
    "path",
    "text",
    "tspan",
    "textpath",
    "switch",
    "foreignobject",
    "a",
    "image",
    "clippath",
    "mask",
    "pattern",
    "lineargradient",
    "radialgradient",
    "stop",
    "marker",
    "filter",
    "fegaussianblur",
    "feoffset",
    "femerge",
    "femergenode",
    "feblend",
    "fecolormatrix",
    "fecomponenttransfer",
    "fefuncr",
    "fefuncg",
    "fefuncb",
    "fefunca",
    "fecomposite",
    "feflood",
    "fedropshadow",
}

_ALLOWED_FOREIGN_HTML_TAGS = {
    "div",
    "span",
    "p",
    "b",
    "strong",
    "i",
    "em",
    "u",
    "s",
    "strike",
    "del",
    "ins",
    "br",
    "hr",
    "font",
    "ul",
    "ol",
    "li",
    "sub",
    "sup",
    "code",
    "pre",
    "blockquote",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "a",
    "small",
    "big",
    "center",
    # MathJax SVG / assistive MathML subset
    "mjx-container",
    "mjx-assistive-mml",
    "math",
    "mrow",
    "mi",
    "mo",
    "mn",
    "msup",
    "msub",
    "mfrac",
    "msqrt",
    "mtext",
    "mspace",
    "mtable",
    "mtr",
    "mtd",
}

_FORBIDDEN_SVG_TAGS = {
    "script",
    "iframe",
    "object",
    "embed",
    "applet",
    "base",
    "meta",
    "link",
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "audio",
    "video",
    "animate",
    "set",
    "animatemotion",
    "animatetransform",
    "handler",
    "listener",
}

_SAFE_DATA_IMAGE_RE = re.compile(
    r"^data:image/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$",
    re.IGNORECASE,
)


class DiagramValidationError(ValueError):
    """Raised when draw.io XML or SVG fails security or format validation."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class SanitizedDrawioXml:
    xml: str
    pages: int
    page_names: list[str]
    page_ids: list[str]
    node_count: int


def _local_name(tag: str) -> str:
    if "}" in tag:
        return tag.rsplit("}", 1)[1]
    return tag


def is_safe_diagram_link(raw: str) -> bool:
    """Allow safe draw.io links: data:page/id,..., #anchor, koma://..., http(s)://..., relative chapter links."""
    val = (raw or "").strip()
    if not val:
        return False
    # Remove ASCII control chars / whitespace tricks when checking scheme
    compact = re.sub(r"[\x00-\x20]+", "", val).lower()
    if compact.startswith("data:page/id,"):
        return True
    if compact.startswith("#"):
        return True
    if compact.startswith(("http://", "https://", "koma://")):
        return True
    if compact.startswith(("javascript:", "vbscript:", "data:", "file:", "blob:", "about:")):
        return False
    # Relative link without a scheme (e.g. chapter-2.html#sec-1 or ./foo.html)
    scheme_match = re.match(r"^([a-zA-Z][a-zA-Z0-9+.-]*):", compact)
    if scheme_match:
        return False
    return True


def _sanitize_html_fragment(fragment: str) -> str:
    if not fragment:
        return fragment
    cleaned = _DANGEROUS_HTML_TAG_BLOCK_RE.sub("", fragment)
    cleaned = _DANGEROUS_HTML_TAG_SINGLE_RE.sub("", cleaned)
    cleaned = _HTML_EVENT_ATTR_RE.sub("", cleaned)
    cleaned = _HTML_DANGEROUS_SCHEME_RE.sub(r"\1=\2#", cleaned)
    return cleaned


def _sanitize_css_text(css_text: str) -> str:
    if not css_text or "\\" in css_text or "/*" in css_text or re.search(r"image-set\s*\(", css_text, re.I):
        return ""
    cleaned = re.sub(r"""url\s*\(\s*["']?#[\w.:-]+["']?\s*\)""", "", css_text, flags=re.I)
    if re.search(r"url\s*\(", cleaned, re.I):
        return ""
    cleaned = css_text
    if _CSS_DANGEROUS_RE.search(cleaned):
        cleaned = _CSS_DANGEROUS_RE.sub("/*blocked*/", cleaned)
    return cleaned


def sanitize_drawio_xml(raw_xml: str) -> SanitizedDrawioXml:
    """Validate and sanitize a .drawio XML document (mxfile or mxGraphModel)."""
    if not isinstance(raw_xml, str) or not raw_xml.strip():
        raise DiagramValidationError("draw.io XML 内容不能为空", status=400)
    raw_bytes = raw_xml.encode("utf-8")
    if len(raw_bytes) > MAX_DRAWIO_XML_BYTES:
        raise DiagramValidationError(
            f"draw.io 文件超过 {MAX_DRAWIO_XML_BYTES // (1024 * 1024)}MB 上限",
            status=413,
        )
    if _DOCTYPE_OR_ENTITY_RE.search(raw_xml):
        raise DiagramValidationError("拒绝包含 DOCTYPE 或 ENTITY 声明的不安全 XML", status=400)

    try:
        root = ET.fromstring(raw_xml.strip())
    except ET.ParseError as exc:
        raise DiagramValidationError(f"draw.io XML 格式无效: {exc}", status=400) from exc

    root_name = _local_name(root.tag)
    if root_name not in ("mxfile", "mxGraphModel"):
        raise DiagramValidationError(
            f"draw.io XML 根节点必须是 <mxfile> 或 <mxGraphModel>，当前为 <{root_name}>",
            status=400,
        )

    page_names: list[str] = []
    page_ids: list[str] = []
    node_count = 0

    if root_name == "mxfile":
        diagrams = [el for el in root if _local_name(el.tag) == "diagram"]
        # Native draw.io files can carry URL-encoded raw DEFLATE pages.
        # Validate the expanded models under one shared allocation budget.
        remaining = MAX_DRAWIO_XML_BYTES
        for diagram in diagrams:
            text = (diagram.text or "").strip()
            if not text:
                continue
            try:
                if text.startswith("<"):
                    model = text
                else:
                    data = base64.b64decode("".join(text.split()), validate=True)
                    inflater = zlib.decompressobj(-15)
                    expanded = inflater.decompress(data, remaining * 3 + 1)
                    if not inflater.eof or inflater.unused_data or len(expanded) > remaining * 3:
                        raise ValueError("invalid compressed page")
                    model = unquote(expanded.decode("utf-8"), errors="strict")
                remaining -= len(model.encode("utf-8"))
                if remaining < 0 or _DOCTYPE_OR_ENTITY_RE.search(model):
                    raise ValueError("invalid expanded page")
                graph = ET.fromstring(model)
                if _local_name(graph.tag) != "mxGraphModel" or len(diagram):
                    raise ValueError("invalid model")
                diagram.text = None
                diagram.append(graph)
                root.set("compressed", "false")
            except (ValueError, binascii.Error, ET.ParseError, zlib.error) as exc:
                raise DiagramValidationError("draw.io 压缩图页无效或超出大小限制") from exc
        if not diagrams:
            page_names = ["Page-1"]
            page_ids = ["page-1"]
        else:
            for idx, diag in enumerate(diagrams, start=1):
                name = (diag.get("name") or "").strip() or f"Page-{idx}"
                pid = (diag.get("id") or "").strip() or f"page-{idx}"
                page_names.append(name)
                page_ids.append(pid)
    else:
        page_names = ["Page-1"]
        page_ids = ["page-1"]

    # Walk all elements to sanitize links, rich-text values, tooltips, and strip forbidden tags
    def _clean_elem(el: ET.Element) -> None:
        nonlocal node_count
        lname = _local_name(el.tag)
        if lname == "mxCell" and el.get("vertex") == "1":
            node_count += 1

        # Remove forbidden nested tags if any were injected
        for child in list(el):
            child_lname = _local_name(child.tag).lower()
            # Note: draw.io uses <object> as a legitimate metadata wrapper (alias of UserObject)
            if child_lname in ("script", "iframe", "embed"):
                el.remove(child)
                continue
            _clean_elem(child)

        # Clean attributes
        for attr_key in list(el.attrib.keys()):
            attr_local = _local_name(attr_key).lower()
            attr_val = el.attrib.get(attr_key, "")
            if attr_local.startswith("on"):
                del el.attrib[attr_key]
                continue
            if attr_local in ("link", "href"):
                if not is_safe_diagram_link(attr_val):
                    del el.attrib[attr_key]
                continue
            if attr_local in ("value", "label", "tooltip"):
                cleaned_val = _sanitize_html_fragment(attr_val)
                if cleaned_val != attr_val:
                    el.attrib[attr_key] = cleaned_val

    try:
        _clean_elem(root)
    except RecursionError as exc:
        raise DiagramValidationError("图表嵌套过深") from exc

    serialized = ET.tostring(root, encoding="unicode")
    if len(serialized.encode("utf-8")) > MAX_DRAWIO_XML_BYTES:
        raise DiagramValidationError("展开后的图表超过大小限制", status=413)
    return SanitizedDrawioXml(
        xml=serialized,
        pages=max(1, len(page_names)),
        page_names=page_names,
        page_ids=page_ids,
        node_count=node_count,
    )


def sanitize_drawio_svg(raw_svg: str) -> str:
    """Whitelist-sanitize an exported draw.io SVG while preserving <foreignObject> rich text (e.g. CJK labels)."""
    if not isinstance(raw_svg, str) or not raw_svg.strip():
        raise DiagramValidationError("SVG 内容不能为空", status=400)
    raw_bytes = raw_svg.encode("utf-8")
    if len(raw_bytes) > MAX_DRAWIO_SVG_BYTES:
        raise DiagramValidationError(
            f"SVG 文件超过 {MAX_DRAWIO_SVG_BYTES // (1024 * 1024)}MB 上限",
            status=413,
        )
    if _DOCTYPE_OR_ENTITY_RE.search(raw_svg):
        raise DiagramValidationError("拒绝包含 DOCTYPE 或 ENTITY 声明的不安全 SVG", status=400)

    cleaned_input = raw_svg.strip()
    # Strip optional XML declaration before parsing
    if cleaned_input.startswith("<?xml"):
        end_decl = cleaned_input.find("?>")
        if end_decl != -1:
            cleaned_input = cleaned_input[end_decl + 2 :].strip()

    try:
        root = ET.fromstring(cleaned_input)
    except ET.ParseError as exc:
        raise DiagramValidationError(f"SVG XML 格式无效: {exc}", status=400) from exc

    if _local_name(root.tag).lower() != "svg":
        raise DiagramValidationError("SVG 根节点必须是 <svg>", status=400)

    # Remove draw.io embedded XML blob on root <svg content="..."> to keep SVG lightweight and clean
    if "content" in root.attrib:
        del root.attrib["content"]

    def _sanitize_node(el: ET.Element, in_foreign: bool) -> None:
        lname = _local_name(el.tag).lower()
        is_foreign_here = in_foreign or lname == "foreignobject"

        # Clean attributes
        for attr_key in list(el.attrib.keys()):
            attr_local = _local_name(attr_key).lower()
            attr_val = el.attrib.get(attr_key, "")

            if attr_local.startswith("on"):
                del el.attrib[attr_key]
                continue

            if attr_local in ("src", "srcset", "action", "formaction"):
                del el.attrib[attr_key]
                continue

            if attr_local == "style":
                cleaned_style = _sanitize_css_text(attr_val)
                if cleaned_style:
                    el.attrib[attr_key] = cleaned_style
                else:
                    del el.attrib[attr_key]
                continue

            if attr_local == "href":
                if lname == "a":
                    if not is_safe_diagram_link(attr_val):
                        del el.attrib[attr_key]
                elif lname == "image":
                    if not _SAFE_DATA_IMAGE_RE.match(attr_val.strip()):
                        del el.attrib[attr_key]
                elif lname == "use":
                    if not attr_val.strip().startswith("#"):
                        del el.attrib[attr_key]
                else:
                    if not attr_val.strip().startswith("#"):
                        del el.attrib[attr_key]
                continue

            if attr_local in ("fill", "stroke", "filter", "clip-path", "mask", "cursor", "marker", "marker-start", "marker-mid", "marker-end"):
                if not _sanitize_css_text(attr_val):
                    del el.attrib[attr_key]

        # Recurse and prune disallowed children
        for child in list(el):
            child_lname = _local_name(child.tag).lower()
            if child_lname in _FORBIDDEN_SVG_TAGS:
                el.remove(child)
                continue
            allowed = (
                child_lname in _ALLOWED_FOREIGN_HTML_TAGS or child_lname in _ALLOWED_SVG_TAGS
                if is_foreign_here
                else child_lname in _ALLOWED_SVG_TAGS
            )
            if not allowed:
                el.remove(child)
                continue
            _sanitize_node(child, is_foreign_here)

    try:
        _sanitize_node(root, False)
    except RecursionError as exc:
        raise DiagramValidationError("SVG 嵌套过深") from exc
    return ET.tostring(root, encoding="unicode")


def build_placeholder_svg(title: str = "架构图", pages: int = 1, node_count: int = 0) -> str:
    """Generate a lightweight vector placeholder SVG when MCP saves .drawio without pre-rendered SVG."""
    safe_title = html.escape((title or "draw.io 架构图").strip()[:80])
    meta_parts = [f"{max(1, pages)} 页"]
    if node_count > 0:
        meta_parts.append(f"{node_count} 个节点")
    meta_parts.append("等待客户端高清渲染")
    safe_meta = html.escape(" · ".join(meta_parts))
    return (
        f'<svg xmlns="{SVG_NS}" viewBox="0 0 640 220" width="640" height="220">'
        '<rect x="1" y="1" width="638" height="218" rx="14" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="6 4"/>'
        '<rect x="28" y="28" width="44" height="44" rx="10" fill="#e2e8f0"/>'
        '<path d="M40 42h20v16H40zM44 46v8h12v-8z" fill="#475569"/>'
        f'<text x="88" y="48" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="16" font-weight="600" fill="#0f172a">{safe_title}</text>'
        f'<text x="88" y="70" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="12" fill="#64748b">{safe_meta}</text>'
        '<rect x="28" y="100" width="584" height="90" rx="10" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>'
        '<text x="320" y="150" text-anchor="middle" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="13" fill="#64748b">正在准备离线高清矢量预览，点击「编辑图表」可立即打开编辑器</text>'
        "</svg>"
    )
