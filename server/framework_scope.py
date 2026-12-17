"""Server-side framework/variant tab detection and lossless scoping.

This mirrors the browser frameworkScope semantics without relying on localStorage.
"""
from __future__ import annotations

from dataclasses import dataclass
from bs4 import BeautifulSoup, Tag


class FrameworkSelectionRequired(ValueError):
    """Raised when a multi-variant document is exported without an explicit scope."""

    code = "framework_selection_required"

    def __init__(self, frameworks: list[str] | None = None):
        self.frameworks = frameworks or []
        super().__init__(self.code)


@dataclass(frozen=True)
class FrameworkDetection:
    frameworks: list[str]
    multi: bool

    # Also behaves like the small JSON-shaped result used by API callers.
    def __getitem__(self, key: str):
        if key == "frameworks":
            return self.frameworks
        if key == "multi":
            return self.multi
        raise KeyError(key)

    def get(self, key: str, default=None):
        try:
            return self[key]
        except KeyError:
            return default


def _tabs(tabset: Tag) -> list[tuple[Tag, Tag, str]]:
    tablist = tabset.find(attrs={"role": "tablist"})
    if not tablist:
        return []
    result = []
    for link in tablist.find_all(attrs={"role": "tab"}):
        control = link.get("aria-controls")
        if not control:
            continue
        # aria-controls is an IDREFS attribute. Prefer the complete value so
        # IDs containing spaces or punctuation continue to work, then support
        # the normal space-separated form without treating unrelated panels as
        # part of this tabset.
        candidates = [str(control).strip()]
        candidates.extend(token for token in str(control).split() if token not in candidates)
        panel = next((tabset.find(id=candidate) for candidate in candidates if candidate), None)
        if not panel or not isinstance(panel, Tag):
            continue
        name = link.get_text(" ", strip=True) or control
        result.append((link, panel, name))
    return result


def detect_frameworks(html: str) -> FrameworkDetection:
    if not html or not html.strip():
        return FrameworkDetection([], False)
    soup = BeautifulSoup(html, "html.parser")
    tabsets = [_tabs(el) for el in soup.select(".panel-tabset")]
    tabsets = [tabs for tabs in tabsets if len(tabs) >= 2]
    if not tabsets:
        return FrameworkDetection([], False)
    counts: dict[str, int] = {}
    order: list[str] = []
    for tabs in tabsets:
        for _, _, name in tabs:
            if name not in counts:
                order.append(name)
            counts[name] = counts.get(name, 0) + 1
    recurring = [name for name in order if counts[name] >= 2]
    frameworks = recurring if len(recurring) >= 2 else ( [name for _, _, name in tabsets[0]] if len(tabsets) == 1 else [] )
    return FrameworkDetection(frameworks, len(frameworks) >= 2)


def _normalize(framework: str | None, variant: str | None) -> str | None:
    value = framework if framework is not None else variant
    if value is None:
        return None
    value = str(value).strip()
    if not value:
        return None
    return value


def extract_framework_view(html: str, framework: str | None = None, variant: str | None = None) -> str:
    """Return semantic HTML containing only one detected variant.

    ``all`` intentionally leaves the source intact. A document without a detected
    multi-tab family is also returned unchanged for backwards compatibility.
    """
    detection = detect_frameworks(html)
    selected = _normalize(framework, variant)
    if not detection.multi:
        return html
    if selected is None:
        raise FrameworkSelectionRequired(detection.frameworks)
    if selected.lower() in {"all", "*"}:
        return html
    if selected not in detection.frameworks:
        raise ValueError("framework_selection_required")

    soup = BeautifulSoup(html, "html.parser")
    family = set(detection.frameworks)
    for tabset in list(soup.select(".panel-tabset")):
        tabs = _tabs(tabset)
        names = {name for _, _, name in tabs}
        # Only rewrite a tabset that represents the detected family. A
        # neighboring tabset can legitimately reuse one framework label; it
        # must not be removed just because it shares a single tab name.
        if not tabs or not family.issubset(names):
            continue
        match = next((panel for _, panel, name in tabs if name == selected), None)
        if match is None:
            tabset.decompose()
            continue
        # Replace the tabset with the selected panel's contents. This keeps
        # surrounding headings, images, formulas, and unrelated tabsets intact.
        replacement = BeautifulSoup("<div></div>", "html.parser").div
        replacement.extend(list(match.contents))
        tabset.replace_with(replacement)
    return str(soup)


def framework_options(html: str) -> list[str]:
    return detect_frameworks(html).frameworks

# Public aliases matching the browser module's naming.
detect_chapter_frameworks = detect_frameworks
extractFrameworkView = extract_framework_view
