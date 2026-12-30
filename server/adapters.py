from __future__ import annotations

import re
import importlib.util
import os
from pathlib import Path
from dataclasses import dataclass
from urllib.parse import urldefrag, urljoin, urlparse

from bs4 import Tag

from .access_rules import is_session_action
from .article_assets import is_placeholder_src, promote_lazy_image_attrs
from .page_content import (
    PageAccessError, PageDocument, first_article_node, has_body, is_visible, validate_article,
)


@dataclass(frozen=True)
class DiscoveredPage:
    title: str
    url: str
    parent_url: str | None
    page_type: str
    order: int = 0


_SECTION_RE = re.compile(r"^(\d+(?:\.\d+)*)(?=\s|$|[.、:：\-])")
_LAYOUT_CLASSES = frozenset({"navbar", "sidebar", "toc", "headerlink"})


def _section_number(title: str) -> str | None:
    m = _SECTION_RE.match(title.strip())
    return m.group(1) if m else None


def _dir_index(url: str) -> tuple[str, bool] | None:
    path = urlparse(url).path.strip("/")
    slash = path.rfind("/")
    if slash <= 0:
        return None
    directory, filename = path[:slash], path[slash + 1 :]
    return directory, filename in ("index.html", "index.htm")


def infer_nested_parents(pages: list[DiscoveredPage]) -> list[DiscoveredPage]:
    """Infer chapter -> section parent_url links among flat siblings sharing a parent_url."""
    groups: dict[str | None, list[DiscoveredPage]] = {}
    for page in pages:
        groups.setdefault(page.parent_url, []).append(page)

    inferred_parent: dict[str, str | None] = {p.url: p.parent_url for p in pages}
    for parent_url, siblings in groups.items():
        if len(siblings) < 2:
            continue
        by_section: dict[str, str] = {}
        by_dir_index: dict[str, str] = {}
        for p in siblings:
            sec = _section_number(p.title)
            if sec and sec not in by_section:
                by_section[sec] = p.url
            info = _dir_index(p.url)
            if info and info[1] and info[0] not in by_dir_index:
                by_dir_index[info[0]] = p.url
        for p in siblings:
            target_parent: str | None = None
            sec = _section_number(p.title)
            if sec and "." in sec:
                parts = sec.split(".")
                while len(parts) > 1:
                    parts.pop()
                    candidate = by_section.get(".".join(parts))
                    if candidate and candidate != p.url:
                        target_parent = candidate
                        break
            if not target_parent:
                info = _dir_index(p.url)
                if info and not info[1]:
                    candidate = by_dir_index.get(info[0])
                    if candidate and candidate != p.url:
                        target_parent = candidate
            if target_parent:
                inferred_parent[p.url] = target_parent

    has_children = {parent for parent in inferred_parent.values() if parent}
    return [
        DiscoveredPage(
            title=p.title,
            url=p.url,
            parent_url=inferred_parent[p.url],
            page_type="group" if (p.page_type == "group" or p.url in has_children) else "article",
            order=p.order,
        )
        for p in pages
    ]


_IGNORED_IFRAME_HOST_RE = re.compile(
    r"(?:googlesyndication|doubleclick|google-analytics|googletagmanager|adservice|adsense|"
    r"challenges\.cloudflare\.com|recaptcha|hcaptcha|turnstile|disqus\.com|facebook\.com/plugins|platform\.twitter\.com)",
    re.IGNORECASE,
)


def _is_ignored_iframe_url(url: str) -> bool:
    return bool(_IGNORED_IFRAME_HOST_RE.search(url or ""))


def _build_video_link_card(soup, iframe_url: str, title: str = "", page_url: str = "") -> Tag:
    parsed = urlparse(iframe_url)
    host = parsed.netloc or ""
    page_parsed = urlparse(page_url) if page_url else None
    page_host = page_parsed.netloc if page_parsed and page_parsed.scheme in {"http", "https"} else ""
    display_title = (title or "").strip() or (f"来自 {host} 的嵌入视频" if host else "原视频外链")

    card = soup.new_tag(
        "div",
        attrs={
            "class": ["koma-video-link-card"],
            "data-video-card": "true",
            "role": "region",
            "aria-label": "原视频外链",
        },
    )
    body = soup.new_tag("div", attrs={"class": ["koma-video-link-card__body"]})
    badge = soup.new_tag("span", attrs={"class": ["koma-video-link-card__badge"]})
    badge.string = "原视频外链"
    body.append(badge)

    strong = soup.new_tag("strong", attrs={"class": ["koma-video-link-card__title"]})
    strong.string = display_title
    body.append(strong)

    if host or page_host:
        meta = soup.new_tag("span", attrs={"class": ["koma-video-link-card__host"]})
        meta.string = page_host or host
        body.append(meta)

    actions = soup.new_tag("div", attrs={"class": ["koma-video-link-card__actions"]})
    primary = soup.new_tag(
        "a",
        attrs={
            "class": ["koma-video-link-card__action"],
            "href": iframe_url,
            "target": "_blank",
            "rel": "noopener noreferrer",
        },
    )
    primary.string = "打开原视频 ↗"
    actions.append(primary)

    if page_url and page_parsed and page_parsed.scheme in {"http", "https"} and page_url != iframe_url:
        origin = soup.new_tag(
            "a",
            attrs={
                "class": ["koma-video-link-card__origin"],
                "href": page_url,
                "target": "_blank",
                "rel": "noopener noreferrer",
            },
        )
        origin.string = "原页观看"
        actions.append(origin)

    card.append(body)
    card.append(actions)
    return card


class SiteAdapter:
    """Adapter contract. Complex sites can provide their own discovery/extraction rules."""

    name = "generic"
    asset_hosts: frozenset[str] = frozenset()
    allow_cross_origin_images: bool = True
    # Telemetry requests can outlive the article. Only exclude known non-content origins.
    background_hosts: frozenset[str] = frozenset()
    snapshot_version = 0
    # Opt in only when the ready selector contains everything needed for extraction.
    capture_article_only = False

    def discover(self, html: bytes, url: str) -> list[DiscoveredPage]:
        return self._discover(PageDocument(html, url))

    def discover_all(self, html: bytes, url: str, fetch) -> list[DiscoveredPage]:
        if type(self).discover is not SiteAdapter.discover:
            return self.discover(html, url)
        return self._discover_all(PageDocument(html, url), fetch)

    def discover_document(self, document: PageDocument, fetch) -> list[DiscoveredPage]:
        # Preserve the bytes-based API for custom adapters.
        if type(self).discover is not SiteAdapter.discover or type(self).discover_all is not SiteAdapter.discover_all:
            return self.discover_all(document.html, document.url, fetch)
        return self._discover_all(document, fetch)

    def _discover_all(self, document: PageDocument, fetch) -> list[DiscoveredPage]:
        return self._discover(document)

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        raise NotImplementedError

    def allows_page(self, homepage: str, url: str) -> bool:
        target = urlparse(url)
        return target.scheme in {"http", "https"} and target.netloc.lower() == urlparse(homepage).netloc.lower()

    def allows_redirect(self, requested: str, final: str) -> bool:
        return self.allows_page(requested, final)

    def ready_selector(self, url: str) -> str | None:
        return None

    def extract(self, html: bytes, url: str) -> str:
        return str(self.article_node(PageDocument(html, url)))

    def extract_document(self, document: PageDocument) -> Tag:
        # External adapters may implement only the original bytes -> HTML contract.
        if type(self).extract is not SiteAdapter.extract:
            return validate_article(self.extract(document.html, document.url), document.url)
        return validate_article(self.article_node(document), document.url)

    def article_node(self, document: PageDocument) -> Tag:
        return self._prepare_article(document.soup, document.root, page_url=document.url)

    @staticmethod
    def clean_article(soup, root, page_url: str = ""):
        return str(SiteAdapter._prepare_article(soup, root, page_url=page_url))

    @staticmethod
    def _prepare_article(soup, root, page_url: str = ""):
        # Visit tags once, children first. A parent can then be removed safely
        # even when a nested script, image or toolbar was already processed.
        has_tabs = False
        for node in reversed(root.find_all(True)):
            classes = node.get("class", ())
            if (node.name in {"style", "noscript", "form"} or not _LAYOUT_CLASSES.isdisjoint(classes)
                    or (node.name == "nav" and node.get("role") != "tablist")
                    or (node.name == "input" and node.get("type", "").lower() == "password")):
                node.decompose()
            elif node.name == "iframe":
                raw_src = (node.get("src") or node.get("data-src") or "").strip()
                href = urljoin(page_url, raw_src) if (page_url and raw_src) else raw_src
                if urlparse(href).scheme in {"http", "https"} and not _is_ignored_iframe_url(href):
                    card = _build_video_link_card(
                        soup,
                        href,
                        title=str(node.get("title") or "").strip(),
                        page_url=page_url,
                    )
                    node.replace_with(card)
                else:
                    node.decompose()
            elif node.name == "script":
                kind = node.get("type", "").lower().replace(" ", "")
                if kind.split(";")[0] == "math/tex":
                    formula = soup.new_tag("span")
                    formula["class"] = ["math", "display" if "mode=display" in kind else "inline"]
                    formula.string = node.string or node.get_text()
                    node.replace_with(formula)
                else:
                    node.decompose()
            elif node.name in {"img", "source"}:
                promote_lazy_image_attrs(node)
            elif "tabbed-set" in classes:
                has_tabs = True
        if has_tabs:
            SiteAdapter.normalize_tabsets(soup, root)
        return root

    @staticmethod
    def normalize_tabsets(soup, root):
        """Normalize MkDocs/PyMdown .tabbed-set into accessible .panel-tabset markup."""
        for idx, tabbed in enumerate(root.select(".tabbed-set"), start=1):
            labels = tabbed.select(":scope > .tabbed-labels > label")
            blocks = tabbed.select(":scope > .tabbed-content > .tabbed-block")
            if not labels or len(labels) != len(blocks):
                continue
            wrapper = soup.new_tag("div", attrs={"class": ["panel-tabset"]})
            nav = soup.new_tag("ul", attrs={"class": ["nav", "nav-tabs"], "role": "tablist"})
            content = soup.new_tag("div", attrs={"class": ["tab-content"]})
            for t_idx, (label, block) in enumerate(zip(labels, blocks), start=1):
                pane_id = f"norm-tab-{idx}-{t_idx}"
                li = soup.new_tag("li", attrs={"class": ["nav-item"], "role": "presentation"})
                link = soup.new_tag(
                    "a",
                    attrs={
                        "class": ["nav-link"] + (["active"] if t_idx == 1 else []),
                        "role": "tab",
                        "aria-controls": pane_id,
                        "aria-selected": "true" if t_idx == 1 else "false",
                        "href": f"#{pane_id}",
                    },
                )
                link.string = label.get_text(" ", strip=True)
                li.append(link)
                nav.append(li)
                pane = soup.new_tag("div", attrs={"id": pane_id, "class": ["tab-pane"], "role": "tabpanel"})
                if t_idx != 1:
                    pane["hidden"] = ""
                for child in list(block.contents):
                    pane.append(child.extract())
                content.append(pane)
            wrapper.append(nav)
            wrapper.append(content)
            tabbed.replace_with(wrapper)

    def normalize(self, href: str, base: str) -> str | None:
        target, _ = urldefrag(urljoin(base, href.strip()))
        parsed = urlparse(target)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            return None
        return target

    def catalog_target(self, anchor: Tag, base: str) -> str | None:
        href = anchor.get("href", "").strip()
        if not href or href.startswith("#") or not is_visible(anchor):
            return None
        target = self.normalize(href, base)
        if target and not is_session_action(target):
            return target


class GenericHtmlAdapter(SiteAdapter):
    name = "generic-html"
    page_extensions = (".html", ".htm", ".xhtml", "/")

    @property
    def capture_article_only(self) -> bool:
        # Subclasses and external plugins can depend on surrounding markup.
        return type(self) is GenericHtmlAdapter

    def _catalog_links(self, anchors, base):
        # Each link belongs to its closest list item. Index those owners once,
        # even when the parent's link follows a long list of children.
        owners = {}
        links = []
        for order, anchor in enumerate(anchors):
            target = self.catalog_target(anchor, base)
            if not target:
                continue
            item = anchor.find_parent("li")
            if item is not None:
                owners.setdefault(id(item), target)
            links.append((order, anchor, target, item))

        for order, anchor, target, item in links:
            parent = None
            if item is not None:
                parent = next((owners[id(p)] for p in item.parents if id(p) in owners), None)
            kind = "group" if item and item.find("ul") else "article"
            yield order, anchor, target, parent if parent != target else None, kind

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        soup, url = document.soup, document.url
        result: list[DiscoveredPage] = []
        seen: set[str] = set()
        anchors = soup.find_all("a", href=True)
        for order, anchor, target, parent, kind in self._catalog_links(anchors, url):
            title = anchor.get_text(" ", strip=True) or anchor.get("aria-label", "").strip()
            if not title or target in seen or urlparse(target).netloc != urlparse(url).netloc:
                continue
            path = urlparse(target).path
            if Path(path).suffix and not path.lower().endswith(self.page_extensions):
                continue
            seen.add(target)
            result.append(DiscoveredPage(title, target, parent, kind, order))
        if url not in seen:
            article = document.root
            heading = article.select_one("h1") or soup.select_one("h1")
            standalone = not result and (article.name == "article" or article.find_parent("article")
                                         or article.get("itemprop") == "articleBody")
            if (heading and article.select_one("p,pre,table,figure,img,video")) or (standalone and has_body(article)):
                title = heading or soup.title
                label = title.get_text(" ", strip=True) if title else ""
                result.insert(0, DiscoveredPage(label or url, url, None, "article", -1))
        return result


class CsdnAdapter(SiteAdapter):
    name = "csdn"
    capture_article_only = True
    # Older snapshots discarded the permission banner before validating completeness.
    snapshot_version = 1
    background_hosts = frozenset({
        "i.clarity.ms", "statistic.csdn.net", "eva2.csdn.net", "mp-activity.csdn.net",
        "kunpeng.csdn.net", "zhannei-dm.csdn.net",
    })
    asset_hosts = frozenset({"i-blog.csdnimg.cn", "img-blog.csdnimg.cn", "img-blog.csdn.net", "csdnimg.cn",
                             "latex.csdn.net", "g.csdnimg.cn"})
    _category = re.compile(r"/category_(\d+)(?:_(\d+))?\.html$")
    _article = re.compile(r"/article/details/(\d+)/?$")
    _body_selectors = ("#content_views", "#article_content", "article")
    _buttons = frozenset({"hljs-button", "code-run-btn"})
    _code_tools = frozenset({"opt-box", "hide-preCode-box"})

    @staticmethod
    def is_blog(url: str) -> bool:
        target = urlparse(url)
        return target.scheme in {"http", "https"} and bool(
            re.fullmatch(r"(?:[a-z0-9-]+\.)?blog\.csdn\.net", target.netloc, re.I)
        )

    @classmethod
    def supports(cls, url: str) -> bool:
        path = urlparse(url).path
        return cls.is_blog(url) and bool(cls._category.search(path) or cls._article.search(path))

    def allows_page(self, homepage: str, url: str) -> bool:
        return self.is_blog(homepage) and self.supports(url)

    def allows_redirect(self, requested: str, final: str) -> bool:
        # Author aliases and tracking parameters may change, the article or column may not.
        for pattern in (self._article, self._category):
            original = pattern.search(urlparse(requested).path)
            if original:
                target = pattern.search(urlparse(final).path)
                if not target or original[1] != target[1]:
                    return False
                return pattern is self._article or (original[2] or "1") == (target[2] or "1")
        return False

    def ready_selector(self, url: str) -> str:
        if self._category.search(urlparse(url).path):
            return ".column_article_list:has(a[href])"
        return ", ".join(self._body_selectors)

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        soup, url = document.soup, document.url
        if self._article.search(urlparse(url).path):
            heading = soup.select_one("#articleContentId, h1, .title-article") or soup.title
            return [DiscoveredPage(heading.get_text(" ", strip=True) if heading else url, url, None, "article")]
        pages = []
        for anchor in soup.select(".column_article_list a[href]"):
            target = self.catalog_target(anchor, url)
            if not target or not self.is_blog(target) or not self._article.search(urlparse(target).path):
                continue
            heading = anchor.select_one("h2, .title, .column_article_title") or anchor
            title = heading.get_text(" ", strip=True)
            if title:
                pages.append(DiscoveredPage(title, target.split("?")[0], None, "article", len(pages)))
        if not pages:
            raise PageAccessError("未找到 CSDN 专栏文章列表，请检查页面是否加载完成")
        return pages

    def _discover_all(self, document: PageDocument, fetch) -> list[DiscoveredPage]:
        html, url = document.html, document.url
        pages = self._discover(document)
        category = self._category.search(urlparse(url).path)
        if not category:
            return pages
        # The pagination widget contains data-page buttons, not navigable links.
        markup = html.decode("utf-8", "ignore")
        total_match = re.search(r"\bvar\s+listTotal\s*=\s*(\d+)", markup)
        if not total_match:
            return pages
        total = int(total_match[1])
        size_match = re.search(r"\bvar\s+pageSize\s*=\s*(\d+)", markup)
        size = int(size_match[1]) if size_match else len(pages)
        if not size or total > size * 1000:
            raise ValueError("CSDN 专栏分页信息无效")
        current = int(category[2] or 1)
        base = url.split("?")[0].split("#")[0].rsplit("/category_", 1)[0] + "/category_" + category[1]
        alias = re.search(r"""\bvar\s+baseUrl\s*=\s*['"]([^'"]+)['"]""", markup)
        if alias and self.is_blog(alias[1]) and urlparse(alias[1]).path.endswith("/category_" + category[1]):
            base = alias[1]
        indexed = {}
        for number in range(1, (total + size - 1) // size + 1):
            page_url = base + (f"_{number}" if number > 1 else "") + ".html"
            items = pages if number == current else self.discover(fetch(page_url), page_url)
            for item in items:
                article_id = self._article.search(urlparse(item.url).path)[1]
                indexed.setdefault(article_id, item)
        if len(indexed) < total:
            raise PageAccessError(f"CSDN 专栏目录不完整，已读取 {len(indexed)}/{total} 篇")
        return list(indexed.values()) or pages

    def article_node(self, document: PageDocument) -> Tag:
        soup, url = document.soup, document.url
        if self._category.search(urlparse(url).path):
            root = first_article_node(soup, ".column_article_list")
        else:
            root = first_article_node(soup, *self._body_selectors)
        if root is None:
            raise PageAccessError(f"CSDN 页面正文为空：{url}")
        for node in reversed(root.find_all(True)):
            classes = node.get("class", ())
            if (not self._buttons.isdisjoint(classes) or (node.name == "img" and "link-link-icon" in classes)
                    or (not self._code_tools.isdisjoint(classes) and node.find_parent("pre"))):
                node.decompose()
            elif node.name == "img" and "mathcode" in classes and node.get("alt", "").strip():
                formula = soup.new_tag("span", attrs={"class": "math inline"})
                formula.string = node["alt"]
                node.replace_with(formula)
            elif node.name == "code" and node.parent.name == "pre":
                lines = node.find_all(class_="hljs-ln-code")
                if lines:
                    node.string = "\n".join(line.get_text() for line in lines)
        return self._prepare_article(soup, root)


class D2LAdapter(GenericHtmlAdapter):
    name = "d2l"
    asset_hosts = frozenset({"user-images.githubusercontent.com"})

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        soup, url = document.soup, document.url
        sidebar = soup.select_one("#quarto-sidebar")
        if sidebar:
            pages = []
            anchors = sidebar.select("a.sidebar-link[href]")
            for _, anchor, target, parent, kind in self._catalog_links(anchors, url):
                title = anchor.get_text(" ", strip=True)
                if title == "index.html":
                    title = "动手学深度学习"
                pages.append(DiscoveredPage(title, target, parent, kind, len(pages)))
            if pages:
                return infer_nested_parents(pages)
        result: list[DiscoveredPage] = []
        seen: set[str] = set()
        selectors = [".sidebar a[href]", ".toc a[href]", "nav a[href]", "a[href]"]
        for selector in selectors:
            for order, anchor in enumerate(soup.select(selector)):
                target = self.catalog_target(anchor, url)
                title = anchor.get_text(" ", strip=True)
                path = urlparse(target or "").path
                if not target or not title or target in seen or "chapter_" not in path or not re.search(r"(?:index|[^/]+)\.html$", path):
                    continue
                seen.add(target)
                parts = path.strip("/").split("/")
                parent = urljoin(target, "index.html") if parts and parts[-1] != "index.html" else None
                result.append(DiscoveredPage(title, target, parent, "group" if parts[-1] == "index.html" else "article", order))
            if result:
                break
        return result


class MkDocsAdapter(GenericHtmlAdapter):
    """Handles MkDocs and Material sites where the navigation is encoded in nested lists."""

    name = "mkdocs"

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        soup, url = document.soup, document.url
        result: list[DiscoveredPage] = []
        seen: set[str] = set()
        anchors = soup.select("nav.md-nav a[href], .md-sidebar a[href], nav a[href]")
        for order, anchor, target, parent, kind in self._catalog_links(anchors, url):
            title = anchor.get_text(" ", strip=True)
            if not title or target in seen:
                continue
            seen.add(target)
            result.append(DiscoveredPage(title, target, parent, kind, order))
        return result

    def article_node(self, document: PageDocument) -> Tag:
        soup = document.soup
        root = first_article_node(soup, ".md-content__inner", "article") or document.root
        return self._prepare_article(soup, root)


class WeChatAdapter(SiteAdapter):
    """Dedicated adapter for WeChat Official Account articles (mp.weixin.qq.com)."""

    name = "wechat"
    capture_article_only = False
    allow_cross_origin_images = True
    asset_hosts = frozenset({"mmbiz.qpic.cn", "mmbiz.qlogo.cn", "res.wx.qq.com", "wx.qlogo.cn"})
    background_hosts = frozenset({"mp.weixin.qq.com"})

    _NOISE_SELECTORS = (
        "#js_pc_qr_code",
        ".qr_code_pc",
        ".qr_code_pc_outer",
        "#js_toobar3",
        ".rich_media_tool",
        "#js_tags",
        "#content_bottom_area",
        ".reward_area",
        ".like_area",
        ".related_article",
        "#js_article_bottom_bar",
        ".wx_follow_context",
        "mpprofile",
        "mp-common-profile",
        ".mp_profile_iframe_wrp",
        "#js_preview_reward_author",
        ".original_area_primary",
        ".weui-dialog",
        ".js_share_source",
    )
    _TRAILING_NOISE_RE = re.compile(
        r"(?:长按(?:识别)?二维码|扫码关注|微信扫一扫|往期推荐|往期回顾|往期精彩|阅读原文|点个?在看|点赞在看|关注公众号|欢迎关注|点击上方蓝字)",
        re.IGNORECASE,
    )

    @classmethod
    def supports(cls, url: str) -> bool:
        parsed = urlparse(url or "")
        return parsed.scheme in {"http", "https"} and (parsed.hostname or "").lower() == "mp.weixin.qq.com"

    def allows_page(self, homepage: str, url: str) -> bool:
        return self.supports(homepage) and self.supports(url)

    def ready_selector(self, url: str) -> str:
        return "#js_content, .rich_media_content, #js_image_desc, .share_notice"

    @staticmethod
    def _extract_title(document: PageDocument) -> str:
        soup = document.soup
        node = soup.select_one("#activity-name, .rich_media_title")
        if node:
            text = node.get_text(" ", strip=True)
            if text:
                return text
        og = soup.select_one('meta[property="og:title"]')
        if og and str(og.get("content") or "").strip():
            return str(og["content"]).strip()
        heading = soup.select_one("h1")
        if heading and heading.get_text(" ", strip=True):
            return heading.get_text(" ", strip=True)
        if soup.title and soup.title.get_text(" ", strip=True):
            return soup.title.get_text(" ", strip=True)
        return document.url

    def _discover(self, document: PageDocument) -> list[DiscoveredPage]:
        title = self._extract_title(document)
        return [DiscoveredPage(title, document.url, None, "article", 0)]

    def article_node(self, document: PageDocument) -> Tag:
        soup = document.soup
        root = soup.select_one("#js_content, .rich_media_content")
        if root is None or (not root.get_text(" ", strip=True) and not root.find("img")):
            # Support WeChat image-post / "小绿书" articles (#js_image_desc / .share_notice / swiper images)
            desc = soup.select_one("#js_image_desc, .share_notice")
            swiper_imgs = soup.select(
                ".swiper_item_img img, .wx_img_swiper img, #img_list img, .share_media_swiper img, #page-content img[data-src]"
            )
            if desc is not None or swiper_imgs:
                container = soup.new_tag("div", attrs={"id": "js_content", "class": ["rich_media_content"]})
                if desc is not None:
                    container.append(desc.extract())
                seen_img_urls: set[str] = set()
                for img in swiper_imgs:
                    src = ""
                    for attr in ("data-src", "data-original", "data-actualsrc", "src"):
                        val = str(img.get(attr) or "").strip()
                        if val and not is_placeholder_src(val):
                            src = ("https:" + val) if val.startswith("//") else val
                            break
                    if src and src not in seen_img_urls:
                        seen_img_urls.add(src)
                        p = soup.new_tag("p")
                        new_img = soup.new_tag("img", src=src)
                        if img.get("alt"):
                            new_img["alt"] = img["alt"]
                        p.append(new_img)
                        container.append(p)
                root = container
        if root is None:
            raise PageAccessError(f"微信公众号正文未找到（#js_content）：{document.url}")

        # WeChat hides #js_content with inline visibility/opacity before JS runs.
        if root.has_attr("style"):
            cleaned_style = re.sub(
                r"(?:^|;)\s*(?:visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0+)?)(?=\s*(?:;|$))",
                "",
                str(root.get("style") or ""),
                flags=re.IGNORECASE,
            ).strip("; ")
            if cleaned_style:
                root["style"] = cleaned_style
            else:
                root.attrs.pop("style", None)

        title = self._extract_title(document)
        author_node = soup.select_one("#js_name, .rich_media_meta_nickname")
        author = author_node.get_text(" ", strip=True) if author_node else ""

        # Remove explicit QR code, reward, toolbar, and recommendation noise widgets.
        for sel in self._NOISE_SELECTORS:
            for noise in root.select(sel):
                noise.decompose()

        # Trim trailing QR-code / follow / recommendation promo blocks at the tail of the article.
        direct_children = [c for c in list(root.contents) if isinstance(c, Tag)]
        for child in reversed(direct_children[-6:]):
            text = child.get_text(" ", strip=True)
            if not text and not child.find("img"):
                child.decompose()
                continue
            if len(text) <= 180 and self._TRAILING_NOISE_RE.search(text):
                child.decompose()
                continue
            # Stop trimming once we hit substantive article body content.
            if len(text) > 80:
                break

        # Convert WeChat lazy-loaded images (data-src / data-original / data-actualsrc) to src.
        for img in root.find_all("img"):
            chosen = ""
            for attr in ("data-src", "data-original", "data-actualsrc", "src"):
                val = str(img.get(attr) or "").strip()
                if val and not is_placeholder_src(val):
                    chosen = val
                    break
            if chosen:
                if chosen.startswith("//"):
                    chosen = "https:" + chosen
                img["src"] = chosen
            for lazy in ("data-src", "data-original", "data-actualsrc"):
                img.attrs.pop(lazy, None)

        # Prepend title & official account metadata when not already present in #js_content.
        insert_pos = 0
        if title and title != document.url and not root.find("h1"):
            h1 = soup.new_tag("h1")
            h1.string = title
            root.insert(insert_pos, h1)
            insert_pos += 1
        if author:
            meta_p = soup.new_tag("p", attrs={"class": ["wechat-article-author"]})
            meta_p.string = f"公众号：{author}"
            root.insert(insert_pos, meta_p)

        return self._prepare_article(soup, root, page_url=document.url)


def detect_layout(adapter: SiteAdapter, document: PageDocument, preferred: str) -> SiteAdapter:
    if preferred == "auto" and type(adapter) is GenericHtmlAdapter:
        if document.soup.select_one("nav.md-nav, .md-sidebar"):
            return MkDocsAdapter()
    return adapter


def adapter_for(homepage: str, pattern: str = "", preferred: str = "auto") -> SiteAdapter:
    host = urlparse(homepage).netloc.lower()
    if preferred == "mkdocs":
        return MkDocsAdapter()
    if preferred == "d2l":
        return D2LAdapter()
    # Crawler dispatches media before HTML discovery. Preview still needs a page adapter.
    if preferred in ("generic", "generic-html", "media"):
        return GenericHtmlAdapter()
    if preferred == "wechat" or (preferred in ("", "auto") and WeChatAdapter.supports(homepage)):
        return WeChatAdapter()
    if preferred == "csdn" or (preferred in ("", "auto") and CsdnAdapter.supports(homepage)):
        return CsdnAdapter()
    plugin_dir = os.getenv("LEARNING_ADAPTER_DIR", "")
    if preferred not in {"", "auto"} and plugin_dir:
        plugin_path = os.path.join(plugin_dir, f"{preferred}.py")
        if (re.fullmatch(r"[A-Za-z0-9_-]+", preferred) and Path(plugin_path).resolve().parent == Path(plugin_dir).resolve()
                and os.path.isfile(plugin_path)):
            spec = importlib.util.spec_from_file_location(f"learning_adapter_{preferred}", plugin_path)
            module = importlib.util.module_from_spec(spec)
            assert spec and spec.loader
            spec.loader.exec_module(module)
            factory = getattr(module, "create_adapter", None)
            if factory:
                adapter = factory()
                if isinstance(adapter, SiteAdapter):
                    return adapter
    if preferred not in ("","auto"):
        raise ValueError(f"无法加载适配器 {preferred}")
    if host == "d2l.ai" or host.endswith(".d2l.ai"):
        return D2LAdapter()
    if "mkdocs" in pattern.lower() or "material" in pattern.lower():
        return MkDocsAdapter()
    return GenericHtmlAdapter()
