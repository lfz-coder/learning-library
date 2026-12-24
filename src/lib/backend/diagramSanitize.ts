import { Inflate } from 'fflate'
import { DOMParser, XMLSerializer, type Element as XmlElement } from '@xmldom/xmldom'
import { unsafeDiagramCss } from '../diagramCss'
import type { FileStore } from './types'

export const MAX_DRAWIO_XML_BYTES = 10 * 1024 * 1024
export const MAX_DRAWIO_SVG_BYTES = 10 * 1024 * 1024

const DOCTYPE_OR_ENTITY_RE = /<!\s*(?:DOCTYPE|ENTITY)\b/i
const DANGEROUS_HTML_TAG_BLOCK_RE =
  /<\s*(script|iframe|embed|applet|form|base|meta|link)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi
const DANGEROUS_HTML_TAG_SINGLE_RE =
  /<\s*\/?\s*(script|iframe|embed|applet|form|base|meta|link)\b[^>]*\/?>/gi

const SVG_TAGS = new Set('a circle clippath defs desc ellipse feblend fecolormatrix fecomponenttransfer fecomposite fedropshadow feflood fefunca fefuncb fefuncg fefuncr fegaussianblur femerge femergenode feoffset filter foreignobject g image line lineargradient marker mask metadata path pattern polygon polyline radialgradient rect stop svg switch symbol text textpath title tspan use'.split(' '))
const HTML_TAGS = new Set('a b big blockquote br center code del div em font h1 h2 h3 h4 h5 h6 hr i ins li math mfrac mi mjx-assistive-mml mjx-container mn mo mrow mspace msqrt msub msup mtable mtd mtext mtr ol p pre s small span strike strong sub sup table tbody td tfoot th thead tr u ul'.split(' '))

const EVENT_ATTR_RE = /\s+on[a-zA-Z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i

export class LocalDiagramValidationError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'LocalDiagramValidationError'
    this.status = status
  }
}

export interface SanitizedLocalDrawioXml {
  xml: string
  pages: number
  pageNames: string[]
  pageIds: string[]
  nodeCount: number
}

export interface LocalSaveDiagramPayload {
  xml: string
  svg?: string
  pageSvgs?: string[]
  title?: string
  diagramId?: string
  pageNames?: string[]
  pageIds?: string[]
}

export interface LocalSavedDiagramResult {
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

function escapeXmlText(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function parseRoot(raw: string, kind: string): XmlElement {
  try {
    const doc = new DOMParser({onError() { throw new Error('invalid XML') }}).parseFromString(raw, 'application/xml')
    if (!doc.documentElement) throw new Error('missing root')
    return doc.documentElement
  } catch {
    throw new LocalDiagramValidationError(kind + ' XML 格式无效', 400)
  }
}

function cleanTree(root: XmlElement, svg: boolean) {
  function visit(el: XmlElement, depth: number, foreign: boolean) {
    if (depth > 128) throw new LocalDiagramValidationError('图表嵌套过深')
    const tag = (el.localName || el.nodeName).toLowerCase()
    for (const attr of Array.from(el.attributes)) {
      const name = (attr.localName || attr.nodeName).toLowerCase()
      const value = attr.value.trim()
      if (name.startsWith('on') || ['src','srcset','action','formaction'].includes(name) || (svg && name === 'content')) {
        el.removeAttributeNode(attr)
      } else if (name === 'href' || name === 'link') {
        const safe = !svg || tag === 'a' ? isSafeLocalDiagramLink(value)
          : tag === 'image' ? SAFE_DATA_IMAGE_RE.test(value) : value.startsWith('#')
        if (!safe) el.removeAttributeNode(attr)
      } else if (svg && ['style','fill','stroke','filter','mask','clip-path','cursor','marker','marker-start','marker-mid','marker-end'].includes(name)) {
        if (unsafeDiagramCss(value)) el.removeAttributeNode(attr)
      } else if (!svg && ['value','label','tooltip'].includes(name)) {
        el.setAttribute(attr.name, sanitizeHtmlAttr(attr.value))
      }
    }
    const inForeign = foreign || tag === 'foreignobject'
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === 7) el.removeChild(child)
      if (child.nodeType !== 1) continue
      const element = child as XmlElement
      const name = (element.localName || element.nodeName).toLowerCase()
      const allowed = svg ? SVG_TAGS.has(name) || (inForeign && HTML_TAGS.has(name))
        : !['script','iframe','embed','style','applet','form','base','meta','link'].includes(name)
      if (allowed) visit(element, depth + 1, inForeign)
      else el.removeChild(child)
    }
  }
  visit(root, 0, false)
  return new XMLSerializer().serializeToString(root)
}

export function isSafeLocalDiagramLink(raw: string): boolean {
  const val = (raw || '').trim()
  if (!val) return false
  const compact = val.replace(/[\x00-\x20]+/g, '').toLowerCase()
  if (compact.startsWith('data:page/id,')) return true
  if (compact.startsWith('#')) return true
  if (compact.startsWith('http://') || compact.startsWith('https://') || compact.startsWith('koma://')) {
    return true
  }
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

function sanitizeHtmlAttr(decoded: string): string {
  return decoded
    .replace(DANGEROUS_HTML_TAG_BLOCK_RE, '')
    .replace(DANGEROUS_HTML_TAG_SINGLE_RE, '')
    .replace(EVENT_ATTR_RE, '')
    .replace(
      /(href|xlink:href|src|action|formaction)\s*=\s*(["']?)\s*(?:javascript|vbscript|data\s*:\s*text\/html|data\s*:\s*image\/svg\+xml)\s*:/gi,
      '$1=$2#',
    )
}

export function sanitizeLocalDrawioXml(rawXml: string): SanitizedLocalDrawioXml {
  if (typeof rawXml !== 'string' || !rawXml.trim()) {
    throw new LocalDiagramValidationError('draw.io XML 内容不能为空', 400)
  }
  const encoder = new TextEncoder()
  if (encoder.encode(rawXml).byteLength > MAX_DRAWIO_XML_BYTES) {
    throw new LocalDiagramValidationError(
      `draw.io 文件超过 ${MAX_DRAWIO_XML_BYTES / (1024 * 1024)}MB 上限`,
      413,
    )
  }
  if (DOCTYPE_OR_ENTITY_RE.test(rawXml)) {
    throw new LocalDiagramValidationError('拒绝包含 DOCTYPE 或 ENTITY 声明的不安全 XML', 400)
  }
  const root = parseRoot(rawXml.trim(), 'draw.io')
  if (!['mxfile', 'mxGraphModel'].includes(root.localName || '')) {
    throw new LocalDiagramValidationError('draw.io XML 根节点必须是 <mxfile> 或 <mxGraphModel>', 400)
  }
  const diagrams = Array.from(root.getElementsByTagName('diagram')).filter(d => d.parentNode === root)
  let remaining = MAX_DRAWIO_XML_BYTES
  for (const diagram of diagrams) {
    const text = Array.from(diagram.childNodes).filter(n => n.nodeType === 3 || n.nodeType === 4)
      .map(n => n.nodeValue).join('').trim()
    if (!text) continue
    try {
      let model = text
      if (!text.startsWith('<')) {
        const data = Uint8Array.from(atob(text), c => c.charCodeAt(0))
        let expanded = ''
        const decoder = new TextDecoder('utf-8', {fatal:true})
        const inflater = new Inflate((chunk, final) => {
          expanded += decoder.decode(chunk, {stream: !final})
          if (expanded.length > remaining * 3) throw new Error('page too large')
        })
        for (let i = 0; i < data.length; i += 4096) {
          inflater.push(data.subarray(i, i + 4096), i + 4096 >= data.length)
        }
        model = decodeURIComponent(expanded)
      }
      remaining -= encoder.encode(model).length
      if (remaining < 0 || DOCTYPE_OR_ENTITY_RE.test(model)) throw new Error('invalid page')
      const graph = parseRoot(model, 'draw.io')
      if (graph.localName !== 'mxGraphModel' || Array.from(diagram.childNodes).some(n => n.nodeType === 1)) {
        throw new Error('invalid model')
      }
      diagram.textContent = ''
      diagram.appendChild(root.ownerDocument!.importNode(graph, true))
      root.setAttribute('compressed', 'false')
    } catch {
      throw new LocalDiagramValidationError('draw.io 压缩图页无效或超出大小限制')
    }
  }
  const cleaned = cleanTree(root, false)
  if (encoder.encode(cleaned).length > MAX_DRAWIO_XML_BYTES) {
    throw new LocalDiagramValidationError('展开后的图表超过大小限制', 413)
  }
  const pageNames = diagrams.map((d,i) => d.getAttribute('name')?.trim() || 'Page-' + (i+1))
  const pageIds = diagrams.map((d,i) => d.getAttribute('id')?.trim() || 'page-' + (i+1))
  if (!pageNames.length) {
    pageIds.push('page-1')
    pageNames.push('Page-1')
  }
  const nodeCount = Array.from(root.getElementsByTagName('mxCell')).filter(c => c.getAttribute('vertex') === '1').length

  return {
    xml: cleaned,
    pages: Math.max(1, pageNames.length),
    pageNames,
    pageIds,
    nodeCount,
  }
}

export function sanitizeLocalDrawioSvg(rawSvg: string): string {
  if (typeof rawSvg !== 'string' || !rawSvg.trim()) {
    throw new LocalDiagramValidationError('SVG 内容不能为空', 400)
  }
  const encoder = new TextEncoder()
  if (encoder.encode(rawSvg).byteLength > MAX_DRAWIO_SVG_BYTES) {
    throw new LocalDiagramValidationError(
      `SVG 文件超过 ${MAX_DRAWIO_SVG_BYTES / (1024 * 1024)}MB 上限`,
      413,
    )
  }
  if (DOCTYPE_OR_ENTITY_RE.test(rawSvg)) {
    throw new LocalDiagramValidationError('拒绝包含 DOCTYPE 或 ENTITY 声明的不安全 SVG', 400)
  }
  const root = parseRoot(rawSvg.trim(), 'SVG')
  if (root.localName !== 'svg') throw new LocalDiagramValidationError('SVG 根节点必须是 <svg>', 400)
  return cleanTree(root, true)
}

export function buildLocalPlaceholderSvg(title = '架构图', pages = 1, nodeCount = 0): string {
  const safeTitle = escapeXmlText((title || 'draw.io 架构图').trim().slice(0, 80))
  const metaParts = [`${Math.max(1, pages)} 页`]
  if (nodeCount > 0) metaParts.push(`${nodeCount} 个节点`)
  metaParts.push('等待客户端高清渲染')
  const safeMeta = escapeXmlText(metaParts.join(' · '))
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 220" width="640" height="220">' +
    '<rect x="1" y="1" width="638" height="218" rx="14" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.5" stroke-dasharray="6 4"/>' +
    '<rect x="28" y="28" width="44" height="44" rx="10" fill="#e2e8f0"/>' +
    '<path d="M40 42h20v16H40zM44 46v8h12v-8z" fill="#475569"/>' +
    `<text x="88" y="48" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="16" font-weight="600" fill="#0f172a">${safeTitle}</text>` +
    `<text x="88" y="70" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="12" fill="#64748b">${safeMeta}</text>` +
    '<rect x="28" y="100" width="584" height="90" rx="10" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>' +
    '<text x="320" y="150" text-anchor="middle" font-family="Inter, PingFang SC, Microsoft YaHei, sans-serif" font-size="13" fill="#64748b">正在准备离线高清矢量预览，点击「编辑图表」可立即打开编辑器</text>' +
    '</svg>'
  )
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

export async function saveLocalDiagramPair(
  fs: FileStore,
  sourceId: string,
  payload: LocalSaveDiagramPayload,
  onAssetWritten?: (fullRelPath: string) => void,
): Promise<LocalSavedDiagramResult> {
  const cleanSourceId = (sourceId || '').trim()
  if (!cleanSourceId || cleanSourceId.includes('/') || cleanSourceId.includes('\\') || cleanSourceId.includes('..')) {
    throw new LocalDiagramValidationError('资料源 ID 无效', 400)
  }

  const sanitizedXml = sanitizeLocalDrawioXml(payload.xml)
  const cleanTitle = (payload.title || '').trim().slice(0, 120) || 'draw.io 架构图'
  const rawPageSvgs = (payload.pageSvgs || []).filter(s => typeof s === 'string' && s.trim())
  const sanitizedPageSvgs = rawPageSvgs.map(s => sanitizeLocalDrawioSvg(s))

  let primarySvg: string
  let needsClientRender = false
  if (typeof payload.svg === 'string' && payload.svg.trim()) {
    primarySvg = sanitizeLocalDrawioSvg(payload.svg)
  } else if (sanitizedPageSvgs.length) {
    primarySvg = sanitizedPageSvgs[0]
  } else {
    primarySvg = buildLocalPlaceholderSvg(cleanTitle, sanitizedXml.pages, sanitizedXml.nodeCount)
    needsClientRender = true
  }
  if (!sanitizedPageSvgs.length) {
    sanitizedPageSvgs.push(primarySvg)
  }

  const encoder = new TextEncoder()
  const urlPrefix = `/content/${encodeURIComponent(cleanSourceId)}/assets`

  const publishText = async (text: string, ext: string): Promise<{ url: string; sha256: string; size: number }> => {
    const bytes = encoder.encode(text)
    const sha256 = await sha256Hex(bytes)
    const relPath = `${cleanSourceId}/assets/${sha256}${ext}`
    // Rollback owns only files created by this import.
    const existing = await fs.readBytes(relPath)
    if (!existing || (await sha256Hex(existing)) !== sha256) {
      await fs.writeBytes(relPath, bytes)
      if (!existing) onAssetWritten?.(relPath)
    }
    return { url: `${urlPrefix}/${sha256}${ext}`, sha256, size: bytes.byteLength }
  }

  const drawioFile = await publishText(sanitizedXml.xml, '.drawio')
  const svgFile = await publishText(primarySvg, '.svg')

  const pageSvgUrls: string[] = []
  for (let i = 0; i < sanitizedPageSvgs.length; i++) {
    if (i === 0 && sanitizedPageSvgs[i] === primarySvg) {
      pageSvgUrls.push(svgFile.url)
    } else {
      const pFile = await publishText(sanitizedPageSvgs[i], '.svg')
      pageSvgUrls.push(pFile.url)
    }
  }

  const resolvedPageNames =
    Array.isArray(payload.pageNames) && payload.pageNames.length
      ? payload.pageNames.map((n, i) => String(n || '').trim() || `Page-${i + 1}`)
      : sanitizedXml.pageNames
  const resolvedPageIds =
    Array.isArray(payload.pageIds) && payload.pageIds.length
      ? payload.pageIds.map((pid, i) => String(pid || '').trim() || `page-${i + 1}`)
      : sanitizedXml.pageIds
  const cleanDiagramId = (payload.diagramId || '').trim() || `drawio-${drawioFile.sha256.slice(0, 12)}`

  return {
    diagramId: cleanDiagramId,
    title: cleanTitle,
    drawioUrl: drawioFile.url,
    svgUrl: svgFile.url,
    xmlSha256: drawioFile.sha256,
    svgSha256: svgFile.sha256,
    pages: Math.max(sanitizedXml.pages, pageSvgUrls.length),
    pageNames: resolvedPageNames,
    pageIds: resolvedPageIds,
    pageSvgs: pageSvgUrls,
    needsClientRender,
    size: drawioFile.size + svgFile.size,
  }
}
