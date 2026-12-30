import type { ContentPage } from '../types/library';
import {api} from './request'
import { backendFetch, isLocalBackend, readLocalContentText, resolveContentUrl } from './backend'
import { getDesktopAuthHeaders, resolveDesktopUrl } from './desktopBridge'
import DOMPurify from 'dompurify'

/** Encode each segment of a raw (unencoded) relative filesystem path directly without speculative decoding. */
function encodeRawRelativePath(relPath: string): string {
  return relPath
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map(seg => encodeURIComponent(seg))
    .join('/')
}
type StoredPage = Partial<ContentPage> & {
  source_id?: string
  parent_id?: string | null
  local_path?: string
  original_url?: string
  page_type?: ContentPage['pageType']
}

export async function fetchStaticManifest(sourceId = 'd2l-zh'): Promise<ContentPage[]> {
  let snapshotFolder = sourceId
  const manifestUrl = (folder: string) => resolveDesktopUrl(`/content/${encodeURIComponent(folder)}/manifest.json`)
  let response = await fetch(manifestUrl(sourceId))
  if (sourceId === 'd2l-zh' && (response.status === 404 ||
      (response.ok && response.headers.get('content-type')?.includes('text/html')))) {
    snapshotFolder = 'd2l'
    response = await fetch(manifestUrl(snapshotFolder))
  }
  if (!response.ok) throw new Error(`资料源目录请求失败（${response.status}）`)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('这个资料源还没有完成导入，请先点击“开始在线导入”')
  }

  const invalid = '资料源目录格式无效，请重新导入'
  const manifest = await response.json().catch(() => { throw new Error(invalid) })
  if (!Array.isArray(manifest?.pages)) throw new Error(invalid)
  const pages: ContentPage[] = []
  for (const page of manifest.pages as StoredPage[]) {
    if (!page?.id || !page.title) continue
    pages.push({
      id: page.id, snapshotFolder,
      title: page.title,
      order: page.order ?? pages.length,
      slug: page.slug ?? '',
      sourceId: page.sourceId ?? page.source_id ?? sourceId,
      parentId: page.parentId ?? page.parent_id ?? null,
      localPath: page.localPath ?? page.local_path,
      originalUrl: page.originalUrl ?? page.original_url ?? '',
      pageType: page.pageType ?? page.page_type ?? 'article',
    })
  }
  return pages.sort((a, b) => a.order - b.order)
}

export function isAppShellFallback(html: string): boolean {
  if (!html) return false
  if (html.includes('<script type="module" src="/@vite/client">')) return true
  if (html.includes('data-koma-app-shell') || html.includes('name="koma-app-shell"')) return true
  if (/<div\s+id=["']app["'][^>]*>\s*<\/div>/i.test(html)) {
    if (
      /<script[^>]+src=["']\/src\/main\.ts["']/i.test(html) ||
      /<title>\s*阅格\b/i.test(html)
    ) {
      return true
    }
  }
  return false
}

export async function fetchSnapshot(folder: string, path: string, signal?: AbortSignal, originalUrl?: string): Promise<string> {
  if (isLocalBackend()) {
    const html = await readLocalContentText(`${folder}/${path}`)
    if (html === null) throw new Error('本地页面快照缺失')
    return sanitizeSnapshot(html, folder, originalUrl)
  }
  const base = `/content/${encodeURIComponent(folder)}/`
  const response = await fetch(resolveDesktopUrl(base + encodeRawRelativePath(path)), {signal})
  if (!response.ok) throw new Error(`页面快照请求失败（${response.status}）`)
  const html = await response.text()
  if (isAppShellFallback(html)) {
    throw new Error('本地页面快照缺失')
  }
  return sanitizeSnapshot(html, folder, originalUrl)
}

export const RICH_SANITIZE_OPTIONS = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true, mathMl: true },
  FORBID_TAGS: ['form', 'style', 'iframe', 'object', 'embed', 'base', 'link', 'meta'],
  ADD_TAGS: ['video', 'audio', 'source', 'figure', 'figcaption', 'details', 'summary', 'mark', 'u', 's'],
  ADD_ATTR: [
    'controls',
    'muted',
    'preload',
    'src',
    'type',
    'poster',
    'playsinline',
    'colspan',
    'rowspan',
    'colwidth',
    'style',
    'target',
    'rel',
    'open',
    'checked',
    'disabled',
  ],
  ALLOW_DATA_ATTR: true,
}

export function sanitizeSnapshot(html:string, folder:string, originalUrl?:string) {
  const base = '/content/' + encodeURIComponent(folder) + '/'
  const fragment = DOMPurify.sanitize(html, {
    ...RICH_SANITIZE_OPTIONS,
    RETURN_DOM_FRAGMENT: true,
  })
  const container = document.createElement('div')
  if (fragment) container.append(fragment)
  const localAsset = (value: string) => {
    const trimmed = (value || '').trim()
    const relMatch = /^(?:\.\.\/)?(assets\/.+)$/.exec(trimmed)
    if (relMatch) {
      // Raw relative path inside the source directory: encode each segment verbatim
      // so filenames containing literal `%20`, `%23`, or `%2B` round-trip losslessly.
      return resolveContentUrl(base + encodeRawRelativePath(relMatch[1]))
    }
    if (trimmed.startsWith('/content/')) {
      return resolveContentUrl(trimmed)
    }
    return trimmed
  }
  for(const el of container.querySelectorAll('[src],[poster],[srcset]')) {
    for(const attr of ['src','poster']){
      const value=el.getAttribute(attr)
      if(value) el.setAttribute(attr,localAsset(value))
    }
    const srcset=el.getAttribute('srcset')
    if(srcset) el.setAttribute('srcset',srcset.replace(/(^|,\s*)((?:\.\.\/)?assets\/[^\s,]+)/g,(_,sep,rel)=>sep+localAsset(rel)))
  }
  for (const svgImg of container.querySelectorAll('image')) {
    for (const attr of ['xlink:href', 'href']) {
      const value = svgImg.getAttribute(attr)
      if (value) svgImg.setAttribute(attr, localAsset(value))
    }
  }
  for (const fig of container.querySelectorAll('figure.rich-drawio')) {
    const rawSrc = fig.getAttribute('data-drawio-raw-src') || fig.getAttribute('data-drawio-src')
    if (rawSrc) {
      fig.setAttribute('data-drawio-raw-src', rawSrc)
      fig.setAttribute('data-drawio-src', localAsset(rawSrc))
    }
    const rawSvg = fig.getAttribute('data-drawio-raw-svg') || fig.getAttribute('data-drawio-svg')
    if (rawSvg) {
      fig.setAttribute('data-drawio-raw-svg', rawSvg)
      fig.setAttribute('data-drawio-svg', localAsset(rawSvg))
    }
    const rawPageSvgs = fig.getAttribute('data-drawio-raw-page-svgs') || fig.getAttribute('data-drawio-page-svgs')
    if (rawPageSvgs) {
      fig.setAttribute('data-drawio-raw-page-svgs', rawPageSvgs)
      const resolvedList = rawPageSvgs
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
        .map(item => localAsset(item))
      fig.setAttribute('data-drawio-page-svgs', resolvedList.join(','))
    }
  }
  if (originalUrl) {
    for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      try { link.href = new URL(link.getAttribute('href')!, originalUrl).href }
      catch { link.removeAttribute('href') }
    }
  }
  return container.innerHTML
}

export function chapterUrl(sourceId:string, pageId?:string) {
  const base = '/api/library/' + encodeURIComponent(sourceId) + '/chapters'
  return pageId ? base + '/' + encodeURIComponent(pageId) : base
}
export function originalHtmlUrl(sourceId: string, pageId: string): string {
  // Never append LEARNING_INTERNAL_TOKEN to an untrusted iframe URL; fetch via X-Learning-Token header instead.
  return resolveDesktopUrl(chapterUrl(sourceId, pageId) + '/original-html')
}

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g
const SCRIPT_TAG_RE = /<script\b/i
const INLINE_EVENT_ATTR_RE = /<[a-z][a-z0-9:-]*\b[^>]*?(?:[\s/])on[a-z]+\s*=/i
const META_REFRESH_OR_CSP_TAG_RE = /^<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*(?:refresh|content-security-policy)\s*"|'\s*(?:refresh|content-security-policy)\s*'|(?:refresh|content-security-policy)\b)[^>]*>$/i

/**
 * Scan raw HTML skipping comments (``<!-- ... -->``) and raw-text elements so we never
 * match fake ``<head>`` / ``<html>`` / ``<meta>`` tokens hidden inside HTML comments.
 */
function injectCspNonDom(rawHtml: string, metaTag: string): { html: string; hasScripts: boolean } {
  const input = rawHtml || ''
  const noComments = input.replace(HTML_COMMENT_RE, '')
  const hasScripts = SCRIPT_TAG_RE.test(noComments) || INLINE_EVENT_ATTR_RE.test(noComments)

  // Tokenize top-level HTML outside comments and raw-text containers so meta removal and
  // head/html/doctype injection only ever touch real markup.
  const tokens: Array<{ text: string; kind: 'comment' | 'rawtext' | 'tag' | 'text' }> = []
  const n = input.length
  let i = 0
  while (i < n) {
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4)
      const closeIdx = end >= 0 ? end + 3 : n
      tokens.push({ text: input.slice(i, closeIdx), kind: 'comment' })
      i = closeIdx
      continue
    }
    if (input[i] === '<') {
      const closeGt = input.indexOf('>', i + 1)
      if (closeGt < 0) {
        tokens.push({ text: input.slice(i), kind: 'text' })
        break
      }
      const tagStr = input.slice(i, closeGt + 1)
      const rawOpen = /^<(script|style|textarea|title)\b/i.exec(tagStr)
      if (rawOpen && !tagStr.endsWith('/>')) {
        const tagName = rawOpen[1].toLowerCase()
        const closeRe = new RegExp(`</${tagName}\\s*>`, 'i')
        const rest = input.slice(closeGt + 1)
        const closeMatch = closeRe.exec(rest)
        if (closeMatch) {
          const endIdx = closeGt + 1 + closeMatch.index + closeMatch[0].length
          tokens.push({ text: input.slice(i, endIdx), kind: 'rawtext' })
          i = endIdx
          continue
        }
      }
      tokens.push({ text: tagStr, kind: 'tag' })
      i = closeGt + 1
      continue
    }
    const nextLt = input.indexOf('<', i)
    const endIdx = nextLt >= 0 ? nextLt : n
    tokens.push({ text: input.slice(i, endIdx), kind: 'text' })
    i = endIdx
  }

  // Strip real <meta http-equiv="refresh"> and <meta http-equiv="Content-Security-Policy"> tags
  const cleaned = tokens.filter(tok => !(tok.kind === 'tag' && META_REFRESH_OR_CSP_TAG_RE.test(tok.text)))

  // Prefer injecting immediately inside the first real <head>, else right after real <html>,
  // else right after real <!DOCTYPE ...>, else at the very start of the document.
  const headIdx = cleaned.findIndex(tok => tok.kind === 'tag' && /^<head\b/i.test(tok.text))
  if (headIdx >= 0) {
    cleaned.splice(headIdx + 1, 0, { text: `\n${metaTag}`, kind: 'tag' })
    return { html: cleaned.map(t => t.text).join(''), hasScripts }
  }
  const htmlIdx = cleaned.findIndex(tok => tok.kind === 'tag' && /^<html\b/i.test(tok.text))
  if (htmlIdx >= 0) {
    cleaned.splice(htmlIdx + 1, 0, { text: `\n<head>${metaTag}</head>`, kind: 'tag' })
    return { html: cleaned.map(t => t.text).join(''), hasScripts }
  }
  const doctypeIdx = cleaned.findIndex(tok => tok.kind === 'tag' && /^<!doctype\b/i.test(tok.text))
  if (doctypeIdx >= 0) {
    cleaned.splice(doctypeIdx + 1, 0, { text: `\n${metaTag}`, kind: 'tag' })
    return { html: cleaned.map(t => t.text).join(''), hasScripts }
  }
  return { html: `${metaTag}\n${cleaned.map(t => t.text).join('')}`, hasScripts }
}

export function prepareSandboxedOriginalHtml(
  rawHtml: string,
  allowScripts = false,
): { html: string; hasScripts: boolean } {
  const cspContent = [
    "default-src 'none'",
    "style-src 'unsafe-inline' data:",
    "img-src data: blob:",
    "font-src data:",
    "media-src data: blob:",
    allowScripts ? "script-src 'unsafe-inline'" : "script-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ')

  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(rawHtml || '', 'text/html')
      let hasScripts = Boolean(doc.querySelector('script'))
      if (!hasScripts) {
        for (const el of Array.from(doc.querySelectorAll('*'))) {
          for (const attr of Array.from(el.attributes)) {
            if (/^on[a-z]+$/i.test(attr.name)) {
              hasScripts = true
              break
            }
          }
          if (hasScripts) break
        }
      }
      for (const meta of Array.from(doc.querySelectorAll('meta[http-equiv]'))) {
        const equiv = (meta.getAttribute('http-equiv') || '').trim().toLowerCase()
        if (equiv === 'refresh' || equiv === 'content-security-policy') {
          meta.remove()
        }
      }
      const cspMeta = doc.createElement('meta')
      cspMeta.setAttribute('http-equiv', 'Content-Security-Policy')
      cspMeta.setAttribute('content', cspContent)
      let head = doc.head
      if (!head) {
        head = doc.createElement('head')
        doc.documentElement.prepend(head)
      }
      head.prepend(cspMeta)
      const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>\n` : '<!DOCTYPE html>\n'
      return { html: doctype + doc.documentElement.outerHTML, hasScripts }
    } catch {
      // Fall through to comment-aware non-DOM injector
    }
  }

  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${cspContent}" />`
  return injectCspNonDom(rawHtml || '', metaTag)
}

export async function fetchOriginalHtml(
  sourceId: string,
  pageId: string,
  signal?: AbortSignal,
): Promise<string> {
  const relPath = chapterUrl(sourceId, pageId) + '/original-html'
  const response = await backendFetch(relPath, {
    method: 'GET',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) {
    throw new Error(`原版 HTML 加载失败（${response.status}）`)
  }
  return await response.text()
}
export async function fetchCatalog(sourceId:string) {
  if (isLocalBackend()) {
    return await api<{pages:ContentPage[];trash:ContentPage[]}>(chapterUrl(sourceId))
  }
  try {
    return await api<{pages:ContentPage[];trash:ContentPage[]}>(chapterUrl(sourceId))
  } catch (error) {
    // Only fall back to the static book when the local API itself is unavailable.
    const pingHeaders = getDesktopAuthHeaders('/api/sources')
    const ping = await fetch(resolveDesktopUrl('/api/sources'), {
      headers: Object.keys(pingHeaders).length ? pingHeaders : undefined,
    }).catch(()=>null)
    if(ping?.ok && ping.headers.get('content-type')?.includes('application/json')) throw error
    return {pages:await fetchStaticManifest(sourceId),trash:[]}
  }
}
export async function editedSnapshot(page:ContentPage, signal:AbortSignal) {
  const result = await api<{body:string}>(chapterUrl(page.sourceId,page.id),'GET',undefined,signal)
  return sanitizeSnapshot(result.body,page.snapshotFolder ?? page.sourceId,page.originalUrl)
}
