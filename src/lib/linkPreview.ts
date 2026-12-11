import type { ContentPage } from '../types/library'
import { editedSnapshot, fetchSnapshot } from './catalog'

export interface LinkPreviewData {
  kind: 'equation' | 'figure' | 'section'
  sourceTitle?: string
  html: string
}

const snapshotCache = new Map<string, string>()

function cleanClone(el: Element): HTMLElement {
  const clone = el.cloneNode(true) as HTMLElement
  clone.querySelectorAll('.code-copy-button, .tab-sync-btn, .passage-marker, .headerlink').forEach(n => n.remove())
  clone.removeAttribute('id')
  return clone
}

function extractFromTarget(target: Element): LinkPreviewData {
  // 1. Equation reference (e.g., #eq-xxx, .math.display, .katex-display, or span/div wrapping display math)
  const isEqId = /^(?:eq|eqn|equation)[-_]/i.test(target.id)
  if (
    isEqId ||
    target.matches('.math.display, .katex-display, .quarto-float-eq') ||
    (target.querySelector('.katex-display, .math.display') && (target.textContent?.length ?? 0) < 260)
  ) {
    return { kind: 'equation', html: cleanClone(target).outerHTML }
  }

  // 2. Figure / image reference (e.g., #fig-xxx, <figure>, or container with figure/img)
  const isFigId = /^(?:fig|figure|img)[-_]/i.test(target.id)
  const figure = target.matches('figure') ? target : target.querySelector('figure')
  if (figure && (isFigId || target.matches('figure, .quarto-float-fig, .cell-output-display'))) {
    return { kind: 'figure', html: cleanClone(figure).outerHTML }
  }
  if (target.matches('img, svg')) {
    return { kind: 'figure', html: cleanClone(target).outerHTML }
  }

  // 3. Heading: grab heading + up to 3 following sibling content blocks until next heading
  if (target.matches('h1, h2, h3, h4, h5')) {
    const parts: string[] = [cleanClone(target).outerHTML]
    let sibling = target.nextElementSibling
    let count = 0
    while (sibling && count < 3 && !sibling.matches('h1, h2, h3, h4, h5, section')) {
      parts.push(cleanClone(sibling).outerHTML)
      count++
      sibling = sibling.nextElementSibling
    }
    return { kind: 'section', html: parts.join('\n') }
  }

  // 4. Section / article container: grab its heading + first 2-3 content blocks
  if (target.matches('section, article, main')) {
    const parts: string[] = []
    for (const child of Array.from(target.children)) {
      if (child.matches('section') && parts.length > 0) break
      parts.push(cleanClone(child).outerHTML)
      if (parts.length >= 3) break
    }
    return { kind: 'section', html: parts.join('\n') || cleanClone(target).outerHTML }
  }

  // 5. Generic element (footnote, paragraph, table, list item, callout)
  return { kind: 'section', html: cleanClone(target).outerHTML }
}

function extractArticleOpening(root: HTMLElement): LinkPreviewData | null {
  const scope = root.querySelector<HTMLElement>('main, article') ?? root
  const parts: string[] = []
  for (const child of Array.from(scope.children)) {
    if (child.matches('nav, header, .framework-bar')) continue
    if (child.matches('section') && parts.length === 0) {
      return extractFromTarget(child)
    }
    parts.push(cleanClone(child).outerHTML)
    if (parts.length >= 3) break
  }
  if (!parts.length) return null
  return { kind: 'section', html: parts.join('\n') }
}

async function loadPageHtml(page: ContentPage): Promise<string | null> {
  const cacheKey = `${page.sourceId}/${page.id}:${page.revision ?? 0}`
  if (snapshotCache.has(cacheKey)) return snapshotCache.get(cacheKey)!
  try {
    const controller = new AbortController()
    const html = page.edited
      ? await editedSnapshot(page, controller.signal)
      : page.localPath
        ? await fetchSnapshot(page.snapshotFolder ?? page.sourceId, page.localPath, controller.signal, page.originalUrl)
        : ''
    if (!html) return null
    if (snapshotCache.size > 40) {
      const oldest = snapshotCache.keys().next().value
      if (oldest) snapshotCache.delete(oldest)
    }
    snapshotCache.set(cacheKey, html)
    return html
  } catch {
    return null
  }
}

function decodeFragment(hash: string): string {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

export async function resolveLinkPreview(
  anchor: HTMLAnchorElement,
  currentRoot: HTMLElement,
  pages: ContentPage[],
  currentPage: ContentPage | null,
): Promise<LinkPreviewData | null> {
  const rawHref = anchor.getAttribute('href')?.trim()
  if (!rawHref || rawHref.startsWith('javascript:') || rawHref.startsWith('mailto:')) return null

  let url: URL
  try {
    url = new URL(anchor.href)
  } catch {
    return null
  }

  const fragmentId = decodeFragment(url.hash)
  const cleanUrl = new URL(url)
  cleanUrl.hash = ''

  // Case 1: Same-page anchor (#id or URL matching current page)
  const isSamePage =
    rawHref.startsWith('#') ||
    (currentPage?.originalUrl && cleanUrl.href === currentPage.originalUrl) ||
    (url.origin === window.location.origin && url.pathname === window.location.pathname && !!fragmentId)

  if (isSamePage && fragmentId) {
    const target = currentRoot.querySelector('#' + CSS.escape(fragmentId))
    if (target) return extractFromTarget(target)
  }

  // Case 2: Cross-chapter internal link within the current library source
  const targetPage = pages.find(p => p.originalUrl && p.originalUrl === cleanUrl.href)
  if (!targetPage) return null

  if (currentPage && targetPage.id === currentPage.id) {
    if (fragmentId) {
      const target = currentRoot.querySelector('#' + CSS.escape(fragmentId))
      if (target) return extractFromTarget(target)
    }
    return extractArticleOpening(currentRoot)
  }

  const html = await loadPageHtml(targetPage)
  if (!html) return null

  const sandbox = document.createElement('div')
  sandbox.innerHTML = html
  if (fragmentId) {
    const target = sandbox.querySelector('#' + CSS.escape(fragmentId))
    if (target) {
      const preview = extractFromTarget(target)
      return { ...preview, sourceTitle: targetPage.title }
    }
  }
  const opening = extractArticleOpening(sandbox)
  return opening ? { ...opening, sourceTitle: targetPage.title } : null
}
