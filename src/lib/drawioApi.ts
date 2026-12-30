import { unsafeDiagramCss } from './diagramCss'
import DOMPurify from 'dompurify'
import { backendFetch, resolveContentUrl } from './backend'
import { resolveDesktopUrl } from './desktopBridge'

export interface SavedDiagramResult {
  diagramId: string
  title: string
  drawioUrl: string
  svgUrl: string
  xmlSha256: string
  svgSha256: string
  pages: number
  pageNames: string[]
  pageIds: string[]
  pageSvgs: string[]
  needsClientRender: boolean
  size: number
}

export interface SaveDiagramPayload {
  xml: string
  svg?: string
  pageSvgs?: string[]
  title?: string
  diagramId?: string
  pageNames?: string[]
  pageIds?: string[]
}

export interface DrawioFigureMeta {
  diagramId: string
  title: string
  src: string
  svg: string
  pages?: number
  pageSvgs?: string[]
  pageNames?: string[]
  pageIds?: string[]
  needsRender?: boolean
}

export async function saveDiagramPair(
  sourceId: string,
  payload: SaveDiagramPayload,
): Promise<SavedDiagramResult> {
  const sid = (sourceId || 'd2l-zh').trim()
  const resp = await backendFetch(`/api/sources/${encodeURIComponent(sid)}/diagrams`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  })
  const data = (await resp.json().catch(() => ({}))) as Partial<SavedDiagramResult> & { error?: string }
  if (!resp.ok) {
    throw new Error(data?.error || `保存架构图失败（${resp.status}）`)
  }
  if (!data.drawioUrl || !data.svgUrl) {
    throw new Error('保存架构图成功但返回数据不完整')
  }
  return {
    diagramId: String(data.diagramId || ''),
    title: String(data.title || payload.title || 'draw.io 架构图'),
    drawioUrl: String(data.drawioUrl),
    svgUrl: String(data.svgUrl),
    xmlSha256: String(data.xmlSha256 || ''),
    svgSha256: String(data.svgSha256 || ''),
    pages: Number(data.pages || 1),
    pageNames: Array.isArray(data.pageNames) ? data.pageNames.map(String) : ['Page-1'],
    pageIds: Array.isArray(data.pageIds) ? data.pageIds.map(String) : ['page-1'],
    pageSvgs: Array.isArray(data.pageSvgs) ? data.pageSvgs.map(String) : [String(data.svgUrl)],
    needsClientRender: Boolean(data.needsClientRender),
    size: Number(data.size || 0),
  }
}

export async function fetchDrawioText(url: string, signal?: AbortSignal): Promise<string> {
  const trimmed = (url || '').trim()
  if (!trimmed) throw new Error('图表资源地址为空')
  const resolved = trimmed.startsWith('/content/')
    ? resolveContentUrl(trimmed)
    : trimmed.startsWith('/')
      ? resolveDesktopUrl(trimmed)
      : trimmed
  const asset = new URL(resolved, location.href)
  const content = new URL('.', new URL(resolveContentUrl('/content/index.html'), location.href))
  if (asset.protocol !== content.protocol || asset.host !== content.host ||
      !asset.pathname.startsWith(content.pathname)) {
    throw new Error('仅支持本地知识库图表资源')
  }
  const resp = await fetch(resolved, { signal, redirect: 'error' })
  if (!resp.ok) {
    throw new Error(`加载图表资源失败（${resp.status}）`)
  }
  return await resp.text()
}

export function isSafeDrawioLink(raw: string): boolean {
  const val = (raw || '').trim()
  if (!val) return false
  const compact = val.replace(/[\x00-\x20]+/g, '').toLowerCase()
  if (compact.startsWith('data:page/id,')) return true
  if (compact.startsWith('#')) return true
  if (compact.startsWith('http://') || compact.startsWith('https://') || compact.startsWith('koma://')) return true
  if (
    compact.startsWith('javascript:') ||
    compact.startsWith('vbscript:') ||
    compact.startsWith('data:') ||
    compact.startsWith('file:') ||
    compact.startsWith('blob:') ||
    compact.startsWith('about:')
  ) {
    return false
  }
  return !/^[a-z][a-z0-9+.-]*:/i.test(compact)
}

/**
 * Sanitize an exported draw.io SVG for safe inline DOM insertion while preserving
 * <foreignObject> HTML typography (CJK labels, bold/italic, MathJax).
 */
export function sanitizeInlineDrawioSvg(rawSvg: string): SVGSVGElement | null {
  if (!rawSvg || !rawSvg.trim()) return null
  // ElementTree prefixes XHTML elements. HTML parsing otherwise treats
  // xhtml:div as an unknown tag and discards draw.io's label layout.
  const normalized = rawSvg.replace(/<(\/?)xhtml:/gi, '<$1')
  const cleanHtml = DOMPurify.sanitize(normalized, {
    USE_PROFILES: { svg: true, svgFilters: true, html: true },
    HTML_INTEGRATION_POINTS: { foreignobject: true },
    ADD_TAGS: ['foreignObject', 'switch', 'mjx-container', 'mjx-assistive-mml'],
    ADD_ATTR: [
      'xmlns',
      'xmlns:xlink',
      'xlink:href',
      'href',
      'viewBox',
      'preserveAspectRatio',
      'requiredFeatures',
      'pointer-events',
      'dominant-baseline',
      'text-anchor',
      'marker-start',
      'marker-end',
      'marker-mid',
      'clip-path',
      'mask',
      'filter',
      'style',
      'class',
      'target',
    ],
    FORBID_TAGS: [
      'script',
      'style',
      'img',
      'picture',
      'source',
      'iframe',
      'object',
      'embed',
      'applet',
      'base',
      'meta',
      'link',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'audio',
      'video',
      'animate',
      'set',
      'animateMotion',
      'animateTransform',
    ],
    FORBID_ATTR: ['onload', 'onerror', 'onclick', 'onmouseover', 'onfocus', 'content'],
    ALLOW_UNKNOWN_PROTOCOLS: true,
    ALLOWED_URI_REGEXP:
      /^(?:(?:https?|koma):|#|data:page\/id,|data:image\/(?:png|jpeg|jpg|gif|webp);base64,|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
  })

  const parser = new DOMParser()
  const doc = parser.parseFromString(cleanHtml, 'text/html')
  const svg = doc.querySelector('svg')
  if (!svg) return null

  // Post-pass: verify all links, images, and inline styles against remote fetches / dangerous schemes
  const safeDataImgRe = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i

  const walk = [svg, ...Array.from(svg.querySelectorAll('*'))]
  for (const el of walk) {
    const tag = el.tagName.toLowerCase()
    for (const attr of Array.from(el.attributes)) {
      const name = attr.localName.toLowerCase()
      const value = attr.value.trim()
      if (name.startsWith('on') || ['src','srcset','poster','ping','background'].includes(name)) {
        el.removeAttributeNode(attr)
      } else if (name === 'href' || name === 'xlink:href') {
        const safe = tag === 'a' ? isSafeDrawioLink(value)
          : tag === 'image' ? safeDataImgRe.test(value) : value.startsWith('#')
        if (!safe) el.removeAttributeNode(attr)
      } else if (unsafeDiagramCss(value)) {
        el.removeAttributeNode(attr)
      } else if (name === 'style' && /color-scheme\s*:/i.test(value)) {
        const stripped = value
          .replace(/(?:^|;)\s*color-scheme\s*:[^;]*/gi, '')
          .replace(/^[\s;]+/, '')
          .trim()
        if (stripped) el.setAttribute('style', stripped)
        else el.removeAttribute('style')
      }
    }
  }

  return document.importNode(svg, true) as SVGSVGElement
}

export function hasAdaptiveDrawioLightDark(svg: SVGSVGElement): boolean {
  const attrs = ['style', 'fill', 'stroke', 'color', 'stop-color']
  const hasLightDark = (el: Element): boolean => {
    for (const name of attrs) {
      const val = el.getAttribute(name)
      if (val && /light-dark\s*\(/i.test(val)) return true
    }
    return false
  }
  if (hasLightDark(svg)) return true
  for (const el of Array.from(svg.querySelectorAll('[style], [fill], [stroke], [color], [stop-color]'))) {
    if (hasLightDark(el)) return true
  }
  return false
}

export function ensureSvgViewBoxAndSize(svg: SVGSVGElement): { width: number; height: number } {
  let vbW = 0
  let vbH = 0
  const vbAttr = svg.getAttribute('viewBox')
  if (vbAttr) {
    const parts = vbAttr
      .trim()
      .split(/[\s,]+/)
      .map(Number)
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
      vbW = parts[2]
      vbH = parts[3]
    }
  }

  const parseLen = (raw: string | null): number => {
    if (!raw) return 0
    const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)/)
    if (!m) return 0
    const n = Number(m[1])
    return Number.isFinite(n) && n > 0 ? n : 0
  }

  const attrW = parseLen(svg.getAttribute('width'))
  const attrH = parseLen(svg.getAttribute('height'))

  const width = vbW || attrW || 640
  const height = vbH || attrH || 360

  if (!vbW || !vbH) {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`)
  }
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet')
  return { width, height }
}

export function parseDrawioPagesFromXml(xml: string): { pageIds: string[]; pageNames: string[] } {
  const pageIds: string[] = []
  const pageNames: string[] = []
  try {
    const parser = new DOMParser()
    const doc = parser.parseFromString(xml, 'application/xml')
    const diagrams = Array.from(doc.querySelectorAll('mxfile > diagram'))
    diagrams.forEach((diag, idx) => {
      pageIds.push((diag.getAttribute('id') || '').trim() || `page-${idx + 1}`)
      pageNames.push((diag.getAttribute('name') || '').trim() || `Page-${idx + 1}`)
    })
  } catch {
    // ignore
  }
  if (!pageIds.length) {
    pageIds.push('page-1')
    pageNames.push('Page-1')
  }
  return { pageIds, pageNames }
}

function escapeAttr(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function escapeHtml(val: string): string {
  return val
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

export function buildDrawioMarkdownSnippet(result: SavedDiagramResult): string {
  const parts: string[] = []
  if (result.diagramId) parts.push(`id="${result.diagramId}"`)
  const safeTitle = (result.title || 'draw.io 架构图').replace(/"/g, "'")
  parts.push(`title="${safeTitle}"`)
  if (result.drawioUrl) parts.push(`src="${result.drawioUrl}"`)
  if (result.svgUrl) parts.push(`svg="${result.svgUrl}"`)
  if (result.pages > 1) parts.push(`pages="${result.pages}"`)
  if (result.pageSvgs.length) parts.push(`pageSvgs="${result.pageSvgs.join(',')}"`)
  if (result.pageNames.length) parts.push(`pageNames="${result.pageNames.map(n => n.replace(/"/g, "'")).join('|')}"`)
  if (result.pageIds.length) parts.push(`pageIds="${result.pageIds.map(n => n.replace(/"/g, "'")).join('|')}"`)
  if (result.needsClientRender) parts.push('needsRender="1"')
  const fallbackImg = result.svgUrl ? `![${safeTitle}](${result.svgUrl})` : ''
  return `:::drawio{${parts.join(' ')}}\n${fallbackImg}\n:::`
}

export function buildDrawioFigureHtml(meta: DrawioFigureMeta): string {
  const title = (meta.title || 'draw.io 架构图').trim()
  const pages = Math.max(1, meta.pages ?? meta.pageSvgs?.length ?? 1)
  const pageSvgs = (meta.pageSvgs && meta.pageSvgs.length ? meta.pageSvgs : [meta.svg]).join(',')
  const pageNames = (meta.pageNames && meta.pageNames.length ? meta.pageNames : ['Page-1']).join('|')
  const pageIds = (meta.pageIds && meta.pageIds.length ? meta.pageIds : ['page-1']).join('|')
  const attrs = [
    `class="rich-drawio"`,
    `data-drawio-id="${escapeAttr(meta.diagramId)}"`,
    `data-drawio-title="${escapeAttr(title)}"`,
    `data-drawio-src="${escapeAttr(meta.src)}"`,
    `data-drawio-svg="${escapeAttr(meta.svg)}"`,
    `data-drawio-pages="${pages}"`,
    `data-drawio-page-svgs="${escapeAttr(pageSvgs)}"`,
    `data-drawio-page-names="${escapeAttr(pageNames)}"`,
    `data-drawio-page-ids="${escapeAttr(pageIds)}"`,
  ]
  if (meta.needsRender) {
    attrs.push(`data-drawio-needs-render="1"`)
  }
  return (
    `<figure ${attrs.join(' ')}>` +
    `<div class="rich-drawio-canvas">` +
    `<img src="${escapeAttr(meta.svg)}" alt="${escapeAttr(title)}" loading="lazy" />` +
    `</div>` +
    `<figcaption class="rich-drawio-caption">${escapeHtml(title)}</figcaption>` +
    `</figure>`
  )
}
