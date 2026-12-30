"""Content and access checks shared by HTTP, rendered pages and article adapters."""
from __future__ import annotations

import re
from dataclasses import dataclass
from functools import cached_property
from itertools import chain, islice

from bs4 import BeautifulSoup, CData, NavigableString, Tag
from bs4.dammit import EncodingDetector

from .access_rules import (
    GATE_HINT_PATTERN, INVISIBLE_PATTERN, LOADING_PATTERN, READ_GATE, READ_GATE_PATTERN,
    is_auth_dialog, is_auth_wall, is_denial_page, is_session_action as is_session_action, visible_text,
)


_GATE_HINT = re.compile(GATE_HINT_PATTERN, re.I)
_CHINESE_GATE_MARKERS = tuple(word.encode() for word in ("登", "订阅", "开通", "成为会员"))
_LOADING = re.compile(LOADING_PATTERN, re.I)


# Prefer the actual article to its surrounding layout, in the same order in Chromium.
ARTICLE_SELECTORS = (
    "#content_views", "#article_content", "#js_content", ".md-content__inner",
    '[itemprop="articleBody"]', ".article-content", ".article-body", ".post-content",
    ".entry-content", ".post-body", ".markdown-body", ".theme-doc-markdown", ".vp-doc",
    ".docs-content", ".doc-content", ".post__content", ".article__body", ".rich_media_content",
    ".rst-content [role=main]", ".document .body", ".prose",
    "article", "main", "[role=main]", "#quarto-content", "#content", ".content",
)
_PRIORITY = {selector: rank for rank, selector in enumerate(ARTICLE_SELECTORS)}
_ID_RANK = {s[1:]: rank for s, rank in _PRIORITY.items() if s.startswith("#")}
_CLASS_RANK = {s[1:]: rank for s, rank in _PRIORITY.items() if s.startswith(".") and " " not in s}
MEDIA_SELECTOR = 'img[src]:not([src=""]), img[data-src], picture source, video, audio, math, .math, svg:not([aria-hidden=true])'
VERIFICATION_CONTROLS = (
    'input[name*="captcha" i], iframe[src*="captcha" i], iframe[src*="challenges.cloudflare.com" i], '
    '.captcha, #captcha, [role=dialog] [class*="captcha" i], #challenge-form, '
    '.geetest_panel, #nc_1_wrapper, .h-captcha, .g-recaptcha, .cf-turnstile'
)
AUTH_CONTROLS = 'input[type=password]:not([disabled]), input[autocomplete=one-time-code], ' + VERIFICATION_CONTROLS
_CONTROL_MARKERS = (b"password", b"one-time-code", b"captcha", b"challenges.cloudflare.com",
                    b"challenge-form", b"geetest_panel", b"nc_1_wrapper", b"cf-turnstile")
# A full-text gate may be a sibling of the article, outside the captured DOM.
FULL_TEXT_GATE = (
    '.simple-vip-paywall, .hide-article-box .vip-mask, .paywall, .subscription-wall, '
    '[data-testid="paywall"], [data-paywall="true"]'
)
BUSY_SELECTOR = '[aria-busy=true], [role=progressbar][aria-label*="加载"], .skeleton, .loading-placeholder'
MODAL_SELECTOR = 'dialog[open], [role=dialog], [aria-modal=true]'
APP_SELECTOR = '#app, #root, #__next, #__nuxt'
_SIDE_TAGS = ("aside", "footer", "nav")
_SIDE_ROLES = ("complementary", "contentinfo", "toolbar")
_SIDE_CLASSES = frozenset({"comments", "sidebar", "navbar", "toc"})
_IGNORED_TAGS = {*_SIDE_TAGS, "script", "style", "template", "noscript", "title"}
_EXAMPLE_TAGS = _IGNORED_TAGS | {"pre", "code", "kbd", "samp", "blockquote"}
_LAYOUT_TAGS = _IGNORED_TAGS | {"header", "form", "button"}
SIDE_WIDGETS = ", ".join([*_SIDE_TAGS, "#comments", *(f"[role={r}]" for r in _SIDE_ROLES),
                          *(f".{name}" for name in sorted(_SIDE_CLASSES))])
AUTH_EXAMPLES = SIDE_WIDGETS + ", " + ", ".join(sorted(_EXAMPLE_TAGS.difference(_SIDE_TAGS)))
BODY_EXCLUSIONS = SIDE_WIDGETS + ", " + ", ".join(sorted(_LAYOUT_TAGS.difference(_SIDE_TAGS)))
_HIDDEN_STYLE = re.compile(r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))\b", re.I)

# The rendered probe and the HTTP parser share selectors and compatible patterns.
BROWSER_RULES = {
    "selectors": ARTICLE_SELECTORS, "controls": AUTH_CONTROLS, "media": MEDIA_SELECTOR,
    "loading": LOADING_PATTERN, "busy": BUSY_SELECTOR, "modal": MODAL_SELECTOR,
    "side": SIDE_WIDGETS, "app": APP_SELECTOR, "examples": AUTH_EXAMPLES,
    "gate": READ_GATE_PATTERN, "gateHint": GATE_HINT_PATTERN, "gateSelector": FULL_TEXT_GATE,
    "exclusions": BODY_EXCLUSIONS, "verification": VERIFICATION_CONTROLS, "invisible": INVISIBLE_PATTERN,
}


class PageAccessError(RuntimeError):
    """A response needs browser rendering, verification or a valid article."""


class AccessDeniedError(PageAccessError):
    """A site returned a rejection document instead of readable content."""

    def __init__(self, url: str):
        super().__init__(f"网站拒绝了本次访问，请稍后重试：{url}")


class EmptyContentError(PageAccessError):
    def __init__(self, url: str):
        super().__init__(f"页面正文为空或尚未加载：{url}")


class PageResponseError(PageAccessError):
    def __init__(self, status: int, url: str):
        super().__init__(f"页面返回 HTTP {status}：{url}")
        self.status = status

    @property
    def missing(self) -> bool:
        return self.status in (404, 410)


def validate_resource(data: bytes, content_type: str, url: str) -> bytes:
    if content_type.partition(";")[0].strip().lower() in ("text/html", "application/xhtml+xml"):
        raise PageAccessError(f"资源返回了网页：{url}")
    if not data:
        raise PageAccessError(f"资源内容为空：{url}")
    return data


@dataclass
class PageDocument:
    html: bytes
    url: str
    charset: str | None = None
    article_only: bool = False

    @cached_property
    def soup(self) -> BeautifulSoup:
        # Statistical detection can misread short Chinese UTF-8 placeholders.
        # Honour the response and document declarations before guessing.
        encoding = self.charset or EncodingDetector.find_declared_encoding(self.html, is_html=True)
        if self.html.startswith(b"\xef\xbb\xbf"):
            encoding = "utf-8"
        return BeautifulSoup(self.html, "html.parser", from_encoding=encoding or "utf-8")

    @cached_property
    def root(self) -> Tag:
        if self.article_only:
            # Chromium already selected this node in the original document.
            # Ancestor-dependent selectors may no longer match after slicing.
            first = self.soup.find(True)
            if first is not None and first.name != "html":
                return first
        return article_root(self.soup)


def _hidden(node: Tag) -> bool:
    attrs = node.attrs
    if (
        "hidden" in attrs
        or attrs.get("aria-hidden") == "true"
        or node.name in {"template", "noscript"}
        or (node.name == "dialog" and "open" not in attrs)
    ):
        return True
    style = attrs.get("style")
    if not style:
        return False
    # WeChat SSR leaves #js_content with visibility:hidden before client JS runs,
    # even though the full article body is already present in the HTTP HTML.
    if attrs.get("id") == "js_content" or "rich_media_content" in (attrs.get("class") or ()):
        return bool(re.search(r"(?:^|;)\s*display\s*:\s*none\b", str(style), re.I))
    return bool(_HIDDEN_STYLE.search(str(style)))


def is_visible(node: Tag) -> bool:
    return not any(map(_hidden, chain((node,), node.parents)))


def first_visible(root: Tag, selector: str) -> Tag | None:
    return next((node for node in root.css.iselect(selector) if is_visible(node)), None)


def _article_nodes(root: Tag, selector: str):
    return (node for node in root.css.iselect(selector)
            if is_visible(node) and not node.css.closest(SIDE_WIDGETS))


def first_article_node(root: Tag, *selectors: str) -> Tag | None:
    candidates = (node for selector in selectors for node in _article_nodes(root, selector))
    return _populated_candidate(candidates)


def _populated_candidate(candidates) -> Tag | None:
    """A populated sibling can replace an empty template, its outer layout cannot."""
    first = None
    layout = set()
    for node in candidates:
        if id(node) in layout:
            continue
        if first is None:
            first = node
        if has_body(node):
            return node
        layout.update(id(parent) for parent in node.parents)
    return first


def _article_rank(node: Tag) -> int:
    attrs = node.attrs
    rank = _PRIORITY.get(node.name, len(_PRIORITY))
    if "id" in attrs:
        rank = min(rank, _ID_RANK.get(attrs["id"], rank))
    for name in attrs.get("class", ()):
        if name in _CLASS_RANK:
            rank = min(rank, _CLASS_RANK[name])
        elif name == "body" and node.find_parent(class_="document"):
            rank = min(rank, _PRIORITY[".document .body"])
    if attrs.get("itemprop") == "articleBody":
        rank = min(rank, _PRIORITY['[itemprop="articleBody"]'])
    if attrs.get("role") == "main":
        selector = ".rst-content [role=main]" if node.find_parent(class_="rst-content") else "[role=main]"
        rank = min(rank, _PRIORITY[selector])
    return rank


def article_root(soup: BeautifulSoup) -> Tag:
    # Score once per element. An empty template can precede a populated sibling
    # of lower priority. Its surrounding layout is never a substitute for it.
    candidates = []
    for node in soup.descendants:
        if isinstance(node, Tag):
            rank = _article_rank(node)
            if rank < len(_PRIORITY) and is_visible(node) and not node.css.closest(SIDE_WIDGETS):
                if rank == 0 and has_body(node):
                    return node
                candidates.append((rank, node))
    if not candidates:
        return soup.body or soup
    candidates.sort(key=lambda item: item[0])
    if len(candidates) == 1:
        return candidates[0][1]
    return _populated_candidate(node for _, node in candidates)


def _visible_nodes(root: Tag, excluded, *, skip_heading=False):
    """Prune hidden widgets and examples once, even for deeply highlighted code."""
    stack = [iter(root.contents)]
    while stack:
        node = next(stack[-1], None)
        if node is None:
            stack.pop()
        elif isinstance(node, Tag):
            attrs = node.attrs
            if (node.name in excluded or attrs.get("id") == "comments" or attrs.get("role") in _SIDE_ROLES
                    or not _SIDE_CLASSES.isdisjoint(attrs.get("class", ())) or _hidden(node)):
                continue
            if skip_heading and node.name == "h1":
                skip_heading = False
                continue
            yield node
            if node.contents:
                stack.append(iter(node.contents))
        elif type(node) in (NavigableString, CData):
            yield node


def _visible_strings(root: Tag, excluded, *, skip_heading=False):
    for node in _visible_nodes(root, excluded, skip_heading=skip_heading):
        if isinstance(node, NavigableString):
            yield node


def _body_strings(root: Tag, *, for_access=False):
    if not is_visible(root) or root.css.closest(AUTH_EXAMPLES if for_access else BODY_EXCLUSIONS):
        return
    fragments = _visible_strings(root, _EXAMPLE_TAGS if for_access else _LAYOUT_TAGS, skip_heading=True)
    if for_access:
        fragments = islice(fragments, 256)
    for fragment in fragments:
        if text := visible_text(fragment):
            yield text


def _loading(text: str) -> bool:
    return bool(_LOADING.fullmatch("".join(text.split())))


def has_body(root: Tag) -> bool:
    # A loading label may be split across several inline elements. Only a
    # short prefix is needed to rule out a placeholder on a long page.
    prefix = ""
    for part in _body_strings(root):
        prefix += part[:64]
        if len(prefix) >= 64:
            return True
    if prefix and not _loading(prefix):
        return True
    return any(is_visible(node) and not node.css.closest(BODY_EXCLUSIONS + ", h1")
               for node in root.css.iselect(MEDIA_SELECTOR))


def _access_sample(root: Tag) -> str:
    # Bound the scan even when the page contains thousands of highlighted spans.
    sample = []
    size = 0
    for fragment in _body_strings(root, for_access=True):
        sample.append(fragment[:400 - size])
        size += len(fragment) + 1
        if size >= 400:
            break
    if not sample:
        heading = first_visible(root, "h1")
        if heading:
            return heading.get_text(" ", strip=True)[:400]
    return " ".join(sample)


def _has_read_gate(soup: BeautifulSoup, markup: bytes) -> bool:
    # A long teaser can put the sign-in action far beyond the opening sample,
    # sometimes in a sibling of the article. Check just the matching text nodes.
    if any(marker in markup for marker in (b"paywall", b"vip-mask", b"subscription-wall")):
        if any(is_visible(node) and not node.css.closest(AUTH_EXAMPLES) for node in soup.css.iselect(FULL_TEXT_GATE)):
            return True
    if (not any(marker in markup for marker in (b"&#", b"sign", b"log", b"subscr"))
            and soup.original_encoding in ("utf-8", "ascii")
            and not any(word in markup for word in _CHINESE_GATE_MARKERS)):
        return False
    # Use decoded DOM text here. Entities, non-UTF-8 pages and inline tags can
    # all prevent a literal byte search from finding an actual login prompt.
    for text in _visible_strings(soup, _EXAMPLE_TAGS):
        label = visible_text(text)
        if not _GATE_HINT.search(label):
            continue
        node = text.parent
        if READ_GATE.search(label):
            return True
        # A read gate can be a plain container with e.g. <span>登录</span>后阅读全文.
        # Keep the search local so an unrelated login link never scans a whole article.
        for container in (node, node.parent):
            if (not container or container.name in {"body", "html", "[document]"}
                    or container.string is text):
                continue
            # The candidate's ancestors are already visible. Prune hidden
            # descendants once instead of querying CSS ancestors for each word.
            fragments = islice(_visible_strings(container, _EXAMPLE_TAGS), 12)
            label = " ".join(visible_text(piece) for piece in fragments if piece.strip())
            if READ_GATE.search(label):
                return True
    return False


def _has_auth_control(soup: BeautifulSoup, root: Tag, substantial: bool) -> bool:
    # A script or code listing can mention "password" thousands of times.
    # Prune examples before matching the shared browser selectors.
    for node in _visible_nodes(soup, _EXAMPLE_TAGS):
        if not isinstance(node, Tag):
            continue
        if node.name not in ("input", "iframe") and not ("id" in node.attrs or "class" in node.attrs):
            continue
        if not node.css.match(AUTH_CONTROLS):
            continue
        if (not substantial or node.css.match(VERIFICATION_CONTROLS)
                or node is root or any(parent is root for parent in node.parents)):
            return True
    return False


def requires_browser(document: PageDocument) -> bool:
    soup, root = document.soup, document.root
    substantial = next(_article_nodes(root, "p, pre, table, figure"), None) is not None
    # Search only pages that carry a relevant marker. A full CSS scan for every
    # signal is expensive on syntax-highlighted pages with thousands of spans.
    markup = document.html.lower()
    if any(token in markup for token in _CONTROL_MARKERS) and _has_auth_control(soup, root, substantial):
        return True
    if b"dialog" in markup or b"aria-modal" in markup:
        for modal in soup.css.iselect(MODAL_SELECTOR):
            if not is_visible(modal):
                continue
            dialog = modal.get_text(" ", strip=True)
            if first_visible(modal, AUTH_CONTROLS) or is_auth_dialog(dialog):
                return True
    title_tag = soup.find("title") if b"<title" in markup else None
    title = title_tag.get_text(" ", strip=True) if title_tag else ""
    text = _access_sample(root)
    heading = first_visible(root, "h1") if b"<h1" in markup else None
    has_form = b"<form" in markup and next(_article_nodes(root, "form"), None) is not None
    heading_text = heading.get_text(" ", strip=True) if heading else ""
    if is_denial_page(title, heading_text, text, substantial) or is_auth_wall(
        document.url, title, text, False, substantial, heading=heading_text, has_form=has_form,
    ):
        return True
    if _has_read_gate(soup, markup):
        return True
    if any(token in markup for token in (b"aria-busy", b"progressbar", b"skeleton", b"loading-placeholder")):
        if (root.css.match(BUSY_SELECTOR) or first_visible(root, BUSY_SELECTOR)
                or root.find_parent(attrs={"aria-busy": "true"})
                or first_visible(soup, "main[aria-busy=true], article[aria-busy=true], [role=main][aria-busy=true]")):
            return True
    if _loading(text):
        return True
    if not substantial or not text:
        scope = root if root.css.closest(APP_SELECTOR) else first_visible(root, APP_SELECTOR)
        if scope is not None and not has_body(scope) and not first_visible(scope, 'a[href]'):
            return True
    return False


def looks_like_access_challenge(payload: bytes, url: str = "") -> bool:
    return requires_browser(PageDocument(payload, url))


def validate_article(content: str | Tag, url: str) -> Tag:
    root = BeautifulSoup(content, "html.parser") if isinstance(content, str) else content
    if not has_body(root):
        raise EmptyContentError(url)
    return root
