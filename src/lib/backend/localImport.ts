import { unzipSync, strFromU8 } from 'fflate'
import { renderMarkdownToHtml } from '../markdown'
import { parseVttClient } from '../subtitles'
import { sanitizeImportedHtml } from './htmlSanitize'
import { saveLocalDiagramPair, type LocalSavedDiagramResult } from './diagramSanitize'
import { indexChapter, reindexSource } from './searchIndex'
import { importOfflinePackageZip } from './zipImport'
import { inferKindForFormat, isUploadSource } from '../sourceKinds'
import type { FileStore, SqlExecutor } from './types'
import type { WebScraperBridge } from './webScraper'
import type { SourceConfig } from '../../types/library'

export type LocalImportFormat = 'zip' | 'md' | 'txt' | 'html' | 'epub' | 'docx' | 'pdf' | 'video' | 'drawio'

export interface LocalImportSummary {
  format: LocalImportFormat
  sourceId: string
  sourceName: string
  pagesImported: number
  assetsImported: number
  firstPageId: string | null
  notesImported?: number
  subtitlesIndexed?: number
}

export interface LocalChapterImportResult {
  pageId: string
  id: string
  sourceId: string
  title: string
  parentId: string | null
  format: 'html' | 'md'
  assetCount: number
  pagesImported: number
}

interface ParsedChapter {
  id: string
  parentId: string | null
  title: string
  html: string
  markdown?: string
  originalHtml?: string
  pageType?: 'article' | 'group'
}

export const SUPPORTED_LOCAL_IMPORT_EXTENSIONS = [
  '.zip',
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.epub',
  '.docx',
  '.pdf',
  '.drawio',
  '.mp4',
  '.webm',
  '.m4v',
] as const

export const SUPPORTED_LOCAL_IMPORT_ACCEPT = SUPPORTED_LOCAL_IMPORT_EXTENSIONS.join(',')

export const SUPPORTED_LOCAL_REUPLOAD_EXTENSIONS = [
  '.md',
  '.markdown',
  '.txt',
  '.html',
  '.htm',
  '.epub',
  '.docx',
  '.pdf',
  '.drawio',
  '.mp4',
  '.webm',
  '.m4v',
] as const

export const SUPPORTED_LOCAL_REUPLOAD_ACCEPT = SUPPORTED_LOCAL_REUPLOAD_EXTENSIONS.join(',')

export interface PendingVideoPoster {
  sourceId: string
  chapterIndex: number
  pageId: string
  videoRelPath: string
  posterRelPath: string
  publicPosterUrl: string
}

export const MAX_LOCAL_DOC_BYTES = 256 * 1024 * 1024 // 256 MB for docs
export const MAX_LOCAL_VIDEO_BYTES = 1024 * 1024 * 1024 // 1 GB for videos (streamed in chunks)
const MAX_EPUB_UNZIP_BYTES = 384 * 1024 * 1024 // Zip-bomb guard for EPUB archives
const MAX_PDF_PAGES = 1500
const PDF_CHUNK_PAGES = 20

function safeDecodeURIComponent(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function safeUnzipEpub(bytes: Uint8Array): Record<string, Uint8Array> {
  let totalUncompressed = 0
  let exceeded = false
  const entries = unzipSync(bytes, {
    filter(file) {
      totalUncompressed += file.originalSize || 0
      if (totalUncompressed > MAX_EPUB_UNZIP_BYTES) {
        exceeded = true
        return false
      }
      return true
    },
  })
  if (exceeded) {
    throw new Error('EPUB 解压后体积超过安全上限，请检查文件是否异常')
  }
  return entries
}

function utcNow(): string {
  return new Date().toISOString()
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('\n', '&#10;').replaceAll('\r', '&#13;')
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function makeShortId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 10)}`
  }
  return `${prefix}-${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`
}

function slugifyId(text: string, fallback: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
  return cleaned || fallback
}

function stripExtension(filename: string): string {
  return filename.replace(/\.[^.]+$/, '').trim() || '未命名资料'
}

export function detectLocalImportFormat(filename: string): LocalImportFormat | null {
  const lower = (filename || '').trim().toLowerCase()
  if (lower.endsWith('.zip')) return 'zip'
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md'
  if (lower.endsWith('.txt')) return 'txt'
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html'
  if (lower.endsWith('.epub')) return 'epub'
  if (lower.endsWith('.docx')) return 'docx'
  if (lower.endsWith('.pdf')) return 'pdf'
  if (lower.endsWith('.drawio')) return 'drawio'
  if (lower.endsWith('.mp4') || lower.endsWith('.webm') || lower.endsWith('.m4v')) return 'video'
  return null
}

const RICH_HTML_HINT_RE =
  /<svg\b|<style\b|<canvas\b|<foreignObject\b|class\s*=\s*["'][^"']*\bmermaid\b|\b(?:echarts|Plotly|Highcharts|d3\.select)\b/i
const RICH_HTML_CHART_CTOR_RE = /\bnew\s+Chart\s*\(/
const META_REFRESH_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"\s*refresh\s*"|'\s*refresh\s*'|refresh\b)[^>]*>/gi
const CHARSET_META_SUB_RE = /(<meta[^>]+charset\s*=\s*["']?\s*)([A-Za-z0-9._-]+)/i

export function detectRichHtmlHint(htmlText: string): boolean {
  if (!htmlText) return false
  return RICH_HTML_HINT_RE.test(htmlText) || RICH_HTML_CHART_CTOR_RE.test(htmlText)
}

export function stripMetaRefresh(htmlText: string): string {
  if (!htmlText) return htmlText
  return htmlText.replace(META_REFRESH_RE, '')
}

export function normalizeHtmlCharsetForUtf8(htmlText: string): string {
  if (!htmlText) return htmlText
  return htmlText.replace(CHARSET_META_SUB_RE, '$1utf-8')
}

export function wrapPersonalMarkdown(source: string, rendered: string): string {
  return `<div class="personal-markdown" data-markdown="${escapeAttr(source)}">${rendered}</div>`
}

function sanitizeZipPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim()
  if (!cleaned || cleaned.endsWith('/')) return null
  const parts = cleaned.split('/').filter(Boolean)
  if (!parts.length || parts.some(p => p === '..' || p === '.')) return null
  return parts.join('/')
}

function resolvePosixPath(baseDir: string, rel: string): string {
  const cleanRel = rel.split('#')[0].split('?')[0]
  const joined = baseDir ? `${baseDir}/${cleanRel}` : cleanRel
  const stack: string[] = []
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return stack.join('/')
}

function fallbackMarkdownToHtml(md: string): string {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let para: string[] = []
  let inList = false

  const flushPara = () => {
    if (!para.length) return
    out.push(`<p>${escapeHtml(para.join(' ')).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`)
    para = []
  }
  const closeList = () => {
    if (!inList) return
    out.push('</ul>')
    inList = false
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      flushPara()
      closeList()
      continue
    }
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (hMatch) {
      flushPara()
      closeList()
      const level = hMatch[1].length
      out.push(`<h${level}>${escapeHtml(hMatch[2].trim())}</h${level}>`)
      continue
    }
    const liMatch = trimmed.match(/^[-*+]\s+(.+)$/)
    if (liMatch) {
      flushPara()
      if (!inList) {
        out.push('<ul>')
        inList = true
      }
      out.push(`<li>${escapeHtml(liMatch[1].trim())}</li>`)
      continue
    }
    closeList()
    para.push(trimmed)
  }
  flushPara()
  closeList()
  return out.join('\n')
}

function buildLocalDrawioFigureHtml(saved: LocalSavedDiagramResult): string {
  const title = (saved.title || 'draw.io 架构图').trim()
  const pages = Math.max(1, saved.pages || saved.pageSvgs.length || 1)
  const pageSvgs = (saved.pageSvgs.length ? saved.pageSvgs : [saved.svgUrl]).join(',')
  const pageNames = (saved.pageNames.length ? saved.pageNames : ['Page-1']).join('|')
  const pageIds = (saved.pageIds.length ? saved.pageIds : ['page-1']).join('|')
  const attrs = [
    `class="rich-drawio"`,
    `data-drawio-id="${escapeAttr(saved.diagramId)}"`,
    `data-drawio-title="${escapeAttr(title)}"`,
    `data-drawio-src="${escapeAttr(saved.drawioUrl)}"`,
    `data-drawio-svg="${escapeAttr(saved.svgUrl)}"`,
    `data-drawio-pages="${pages}"`,
    `data-drawio-page-svgs="${escapeAttr(pageSvgs)}"`,
    `data-drawio-page-names="${escapeAttr(pageNames)}"`,
    `data-drawio-page-ids="${escapeAttr(pageIds)}"`,
  ]
  if (saved.needsClientRender) attrs.push(`data-drawio-needs-render="1"`)
  return (
    `<figure ${attrs.join(' ')}>` +
    `<div class="rich-drawio-canvas"><img src="${escapeAttr(saved.svgUrl)}" alt="${escapeAttr(title)}" loading="lazy" /></div>` +
    `<figcaption class="rich-drawio-caption">${escapeHtml(title)}</figcaption>` +
    `</figure>`
  )
}

function buildLocalDrawioDirective(saved: LocalSavedDiagramResult): string {
  const safeTitle = (saved.title || 'draw.io 架构图').trim().replace(/"/g, "'")
  const parts: string[] = []
  if (saved.diagramId) parts.push(`id="${saved.diagramId}"`)
  parts.push(`title="${safeTitle}"`)
  if (saved.drawioUrl) parts.push(`src="${saved.drawioUrl}"`)
  if (saved.svgUrl) parts.push(`svg="${saved.svgUrl}"`)
  if (saved.pages > 1) parts.push(`pages="${saved.pages}"`)
  if (saved.pageSvgs.length) parts.push(`pageSvgs="${saved.pageSvgs.join(',')}"`)
  if (saved.pageNames.length) parts.push(`pageNames="${saved.pageNames.map(n => n.replace(/"/g, "'")).join('|')}"`)
  if (saved.pageIds.length) parts.push(`pageIds="${saved.pageIds.map(n => n.replace(/"/g, "'")).join('|')}"`)
  if (saved.needsClientRender) parts.push(`needsRender="1"`)
  const fallbackImg = saved.svgUrl ? `![${safeTitle}](${saved.svgUrl})` : ''
  return `:::drawio{${parts.join(' ')}}\n${fallbackImg}\n:::`
}

async function materializeDrawioFencesInMarkdown(
  rawMd: string,
  fs: FileStore,
  sourceId: string,
  onAssetWritten?: (fullRelPath: string) => void,
): Promise<{ md: string; assetsImported: number }> {
  if (!rawMd || !rawMd.toLowerCase().includes('drawio')) {
    return { md: rawMd, assetsImported: 0 }
  }
  const lines = rawMd.replace(/\r\n?/g, '\n').split('\n')
  const openFenceRe = /^[ \t]*(```|~~~)[ \t]*drawio(?:[ \t]+(.*))?$/i
  const closeFenceRe = /^[ \t]*(```|~~~)[ \t]*$/
  const out: string[] = []
  let assetsImported = 0
  let i = 0
  while (i < lines.length) {
    const m = lines[i].match(openFenceRe)
    if (m) {
      const metaTail = (m[2] || '').trim()
      const bodyLines: string[] = []
      i++
      while (i < lines.length && !closeFenceRe.test(lines[i])) {
        bodyLines.push(lines[i])
        i++
      }
      if (i < lines.length && closeFenceRe.test(lines[i])) i++
      const titleMatch = metaTail.match(/\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
      const idMatch = metaTail.match(/\b(?:id|diagramId)\s*=\s*(?:"([^"]*)"|'([^']*)')/i)
      const titleHint = (titleMatch?.[1] ?? titleMatch?.[2] ?? (metaTail && !metaTail.includes('=') ? metaTail : '')).trim() || 'draw.io 架构图'
      const diagramIdHint = (idMatch?.[1] ?? idMatch?.[2] ?? '').trim() || undefined
      const saved = await saveLocalDiagramPair(
        fs,
        sourceId,
        { xml: bodyLines.join('\n').trim(), title: titleHint, diagramId: diagramIdHint },
        onAssetWritten,
      )
      assetsImported += 2
      out.push(buildLocalDrawioDirective(saved))
      continue
    }
    out.push(lines[i])
    i++
  }
  return { md: out.join('\n'), assetsImported }
}

function renderFallbackDrawioDirectives(md: string): string {
  return md.replace(
    /^[ \t]*:::drawio\{([^}]*)\}(?::::|[ \t]*\n([\s\S]*?)\n[ \t]*:::)[ \t]*$/gm,
    (_m, rawAttrs: string) => {
      const attrs: Record<string, string> = {}
      const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g
      let am: RegExpExecArray | null
      while ((am = attrRe.exec(rawAttrs || '')) !== null) {
        attrs[am[1]] = am[2] ?? am[3] ?? am[4] ?? ''
      }
      const dId = (attrs.id || 'drawio-1').trim()
      const dTitle = (attrs.title || 'draw.io 架构图').trim()
      const dSrc = (attrs.src || '').trim()
      const dSvg = (attrs.svg || '').trim()
      const pageSvgs = (attrs.pageSvgs || '').split(',').map(s => s.trim()).filter(Boolean)
      const pageNames = (attrs.pageNames || '').split('|').map(s => s.trim()).filter(Boolean)
      const pageIds = (attrs.pageIds || '').split('|').map(s => s.trim()).filter(Boolean)
      const pages = Math.max(1, Number(attrs.pages || pageSvgs.length || 1) || 1)
      const needsRender = /^(?:1|true|yes)$/i.test((attrs.needsRender || '').trim())
      return buildLocalDrawioFigureHtml({
        diagramId: dId,
        title: dTitle,
        drawioUrl: dSrc,
        svgUrl: dSvg,
        xmlSha256: '',
        svgSha256: '',
        pages,
        pageSvgs: pageSvgs.length ? pageSvgs : dSvg ? [dSvg] : [],
        pageNames: pageNames.length ? pageNames : ['Page-1'],
        pageIds: pageIds.length ? pageIds : ['page-1'],
        needsClientRender: needsRender,
        size: 0,
      })
    },
  )
}

function safeRenderMarkdown(md: string): string {
  if (typeof document !== 'undefined') return renderMarkdownToHtml(md)
  const drawioBlocks: string[] = []
  const withPlaceholders = renderFallbackDrawioDirectives(md).replace(
    /<figure class="rich-drawio"[\s\S]*?<\/figure>/g,
    match => {
      const idx = drawioBlocks.length
      drawioBlocks.push(match)
      return `\n\n__LL_DRAWIO_BLOCK_${idx}__\n\n`
    },
  )
  let html = fallbackMarkdownToHtml(withPlaceholders)
  for (let i = 0; i < drawioBlocks.length; i++) {
    const block = drawioBlocks[i]
    html = html.replace(`<p>__LL_DRAWIO_BLOCK_${i}__</p>`, () => block)
    html = html.replace(`__LL_DRAWIO_BLOCK_${i}__`, () => block)
  }
  return html
}

function decodeUtf32(bytes: Uint8Array, littleEndian: boolean): string {
  const usable = bytes.byteLength - (bytes.byteLength % 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, usable)
  const chunks: string[] = []
  let buf = ''
  for (let i = 0; i < usable; i += 4) {
    const cp = view.getUint32(i, littleEndian)
    const ch = cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
      ? String.fromCodePoint(cp)
      : '\ufffd'
    buf += ch
    if (buf.length >= 4096) {
      chunks.push(buf)
      buf = ''
    }
  }
  if (buf) chunks.push(buf)
  return chunks.join('')
}

function countNativeLevel1Pairs(bytes: Uint8Array, encoding: 'gb18030' | 'big5'): number {
  let common = 0
  let i = 0
  const len = bytes.byteLength
  while (i < len) {
    const b0 = bytes[i]
    if (b0 < 0x80) {
      i += 1
      continue
    }
    if (i + 1 >= len) break
    const b1 = bytes[i + 1]
    if (encoding === 'gb18030') {
      if (b1 >= 0x30 && b1 <= 0x39 && i + 3 < len) {
        i += 4
        continue
      }
      if (b0 >= 0xb0 && b0 <= 0xd7 && b1 >= 0xa1 && b1 <= 0xfe) {
        common += 1
      }
      i += 2
    } else {
      if (b0 >= 0xa4 && b0 <= 0xc6 && ((b1 >= 0x40 && b1 <= 0x7e) || (b1 >= 0xa1 && b1 <= 0xfe))) {
        common += 1
      }
      i += 2
    }
  }
  return common
}

function scoreCjkDecodedText(encoding: 'gb18030' | 'big5', text: string, rawBytes: Uint8Array): number {
  let kana = 0
  let noiseSyms = 0
  let cjkExtA = 0
  let cjk = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3100 && code <= 0x312f)) {
      kana++
    } else if (
      (code >= 0xe000 && code <= 0xf8ff) ||
      (code >= 0xff61 && code <= 0xff9f) ||
      (code >= 0x2500 && code <= 0x257f) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      noiseSyms++
    } else if (code >= 0x3400 && code <= 0x4dbf) {
      cjkExtA++
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      cjk++
    }
  }
  const commonLevel1 = countNativeLevel1Pairs(rawBytes, encoding)
  const noise = kana * 30 + noiseSyms * 20 + cjkExtA * 8
  return noise - commonLevel1 * 5 - cjk
}

export function decodeTextBytes(bytes: Uint8Array): string {
  if (!bytes || !bytes.byteLength) return ''
  // Check 4-byte UTF-32 BOMs BEFORE 2-byte UTF-16 BOMs (FF FE 00 00 starts with FF FE).
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) {
    return decodeUtf32(bytes.subarray(4), true).replace(/\r\n?/g, '\n')
  }
  if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff) {
    return decodeUtf32(bytes.subarray(4), false).replace(/\r\n?/g, '\n')
  }
  // Check explicit UTF-8 / UTF-16 BOM
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3)).replace(/\r\n?/g, '\n')
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(2)).replace(/\r\n?/g, '\n')
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be', { fatal: false }).decode(bytes.subarray(2)).replace(/\r\n?/g, '\n')
  }
  // 1. Strict UTF-8 first
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return decoded.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  } catch {
    // Non-UTF-8: disambiguate GB18030 vs Big5
  }
  // 2. Try both GB18030 and Big5 strictly and score them so Big5 is not shadowed by GB18030
  const candidates: Array<{ label: 'gb18030' | 'big5'; text: string; score: number }> = []
  for (const label of ['gb18030', 'big5'] as const) {
    try {
      const decoded = new TextDecoder(label, { fatal: true }).decode(bytes)
      candidates.push({
        label,
        text: decoded,
        score: scoreCjkDecodedText(label, decoded, bytes),
      })
    } catch {
      // Unsupported or invalid byte sequence for this encoding
    }
  }
  if (candidates.length === 1) {
    return candidates[0].text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  }
  if (candidates.length > 1) {
    candidates.sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score
      return a.label === 'gb18030' ? -1 : 1
    })
    return candidates[0].text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  }
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
}

/**
 * Decode document bytes with automatic multi-encoding detection
 * (UTF-8 / BOM / UTF-16 / UTF-32 / GB18030 / Big5).
 */
function decodeDocumentText(bytes: Uint8Array): string {
  return decodeTextBytes(bytes)
}

export function stripFrontmatter(md: string): { title?: string; body: string } {
  const normalized = (md || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) return { body: normalized }
  const tail = normalized.slice(4)
  const closeMatch = /\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(tail)
  if (!closeMatch) return { body: normalized }
  const header = tail.slice(0, closeMatch.index)
  let title: string | undefined
  let hasYamlKv = false
  for (const rawLine of header.split('\n')) {
    const stripped = rawLine.trim()
    if (!stripped || stripped.startsWith('#') || stripped.startsWith('- ')) continue
    if (rawLine.startsWith(' ') || rawLine.startsWith('\t')) continue
    const kv = /^([A-Za-z_][A-Za-z0-9_.-]*)\s*:\s*(.*)$/.exec(stripped)
    if (!kv) {
      // Not valid YAML frontmatter (e.g. a horizontal rule separating normal prose).
      return { body: normalized }
    }
    hasYamlKv = true
    const key = kv[1].trim().toLowerCase()
    let val = kv[2].trim()
    if (
      val.length >= 2 &&
      ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))
    ) {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\'/g, "'")
    }
    if (key === 'title' && title === undefined) {
      title = val
    }
  }
  if (!hasYamlKv) return { body: normalized }
  const body = tail.slice(closeMatch.index + closeMatch[0].length).replace(/^\n+/, '')
  return { title, body }
}

function updateMarkdownFenceState(
  line: string,
  fenceChar: '`' | '~' | null,
  fenceLen: number,
): { fenceChar: '`' | '~' | null; fenceLen: number; toggled: boolean } {
  if (fenceChar === null) {
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (m) {
      const delim = m[1]
      const info = m[2]
      const ch = delim[0] as '`' | '~'
      if (ch === '`' && info.includes('`')) {
        return { fenceChar: null, fenceLen: 0, toggled: false }
      }
      if (ch === '~' && new RegExp(`~{${delim.length},}[ \\t]*$`).test(info)) {
        return { fenceChar: null, fenceLen: 0, toggled: false }
      }
      return { fenceChar: ch, fenceLen: delim.length, toggled: true }
    }
    return { fenceChar: null, fenceLen: 0, toggled: false }
  }
  const closeRe = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
  if (closeRe.test(line)) {
    return { fenceChar: null, fenceLen: 0, toggled: true }
  }
  return { fenceChar, fenceLen, toggled: false }
}

// ==================== 1. Markdown & Plain Text ====================

export function parseMarkdownDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
): { title: string; chapters: ParsedChapter[] } {
  const raw = decodeDocumentText(bytes)
  const { title: fmTitle, body } = stripFrontmatter(raw)
  const fallbackTitle = stripExtension(filename)

  // Check if there are multiple top-level H1 sections (outside CommonMark fenced & 4-space indented code blocks)
  const lines = body.split('\n')
  const sections: Array<{ title: string; lines: string[]; startsWithH1: boolean }> = []
  let current: { title: string; lines: string[]; startsWithH1: boolean } | null = null
  let fenceChar: '`' | '~' | null = null
  let fenceLen = 0
  let firstH1 = ''

  for (const line of lines) {
    const nextFence = updateMarkdownFenceState(line, fenceChar, fenceLen)
    fenceChar = nextFence.fenceChar
    fenceLen = nextFence.fenceLen
    if (fenceChar === null && !nextFence.toggled) {
      const h1 = /^ {0,3}#\s+(.+?)(?:\s+#+)?[ \t]*$/.exec(line)
      if (h1) {
        const headingText = h1[1].trim()
        if (!firstH1) firstH1 = headingText
        if (splitIntoChapters) {
          if (current && (current.lines.some(l => l.trim()) || current.startsWithH1)) {
            sections.push(current)
          }
          current = { title: headingText, lines: [line], startsWithH1: true }
          continue
        }
      }
    }
    if (!current) {
      current = { title: fmTitle || fallbackTitle, lines: [], startsWithH1: false }
    }
    current.lines.push(line)
  }
  if (current && (current.lines.some(l => l.trim()) || current.startsWithH1)) {
    sections.push(current)
  }

  const docTitle = fmTitle || firstH1 || fallbackTitle
  if (!splitIntoChapters || sections.length <= 1) {
    const html = safeRenderMarkdown(body) || '<p></p>'
    return {
      title: docTitle,
      chapters: [{ id: makeShortId('md'), parentId: null, title: docTitle, html, markdown: body }],
    }
  }

  const chapters: ParsedChapter[] = sections.map((sec, idx) => {
    // Strip the redundant leading H1 line when splitting into chapters so ReaderPane's
    // top <h1>{{ page.title }}</h1> does not show duplicate chapter headings.
    let contentLines = sec.lines
    if (sec.startsWithH1 && contentLines.length > 1) {
      const rest = contentLines.slice(1)
      if (rest.some(l => l.trim())) {
        let firstNonBlank = 0
        while (firstNonBlank < rest.length && !rest[firstNonBlank].trim()) firstNonBlank++
        contentLines = rest.slice(firstNonBlank)
      }
    }
    const secMd = contentLines.join('\n')
    return {
      id: `md-${idx + 1}-${shortHash(sec.title + idx)}`,
      parentId: null,
      title: sec.title || `${docTitle} (${idx + 1})`,
      html: safeRenderMarkdown(secMd) || '<p></p>',
      markdown: secMd,
    }
  })
  return { title: docTitle, chapters }
}

export function parseHtmlDocument(
  bytes: Uint8Array,
  filename: string,
): { title: string; chapters: ParsedChapter[] } {
  const decoded = decodeTextBytes(bytes)
  const fallbackTitle = stripExtension(filename)
  const { title: extractedTitle, bodyHtml } = extractBodyInnerHtml(decoded)
  const docTitle = extractedTitle || fallbackTitle
  let sanitized = sanitizeImportedHtml(bodyHtml).trim()
  if (!sanitized) {
    sanitized =
      '<p class="rich-html-placeholder">该 HTML 页面主要包含自定义样式或交互脚本，请切换到「原版视图」查看完整效果。</p>'
  }
  return {
    title: docTitle,
    chapters: [
      {
        id: makeShortId('html'),
        parentId: null,
        title: docTitle,
        html: sanitized,
        originalHtml: decoded,
      },
    ],
  }
}

const TXT_HEADING_RE =
  /^(?:第[一二三四五六七八九十百千万零两\d]+[章节回卷篇部](?:[：:\s].*)?|Chapter\s+\d+(?:[：:\s.-].*)?|Section\s+\d+(?:[：:\s.-].*)?|\d+(?:\.\d+){0,2}[\s、.．]+.{2,48})$/i

export function parsePlainTextDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
): { title: string; chapters: ParsedChapter[] } {
  const raw = decodeDocumentText(bytes).trim()
  const docTitle = stripExtension(filename)
  if (!raw) {
    return {
      title: docTitle,
      chapters: [{ id: makeShortId('txt'), parentId: null, title: docTitle, html: '<p>（空文本文档）</p>' }],
    }
  }

  const blocks = raw.split(/\n{2,}/).map(b => b.trim()).filter(Boolean)

  if (splitIntoChapters) {
    const sections: Array<{ title: string; blocks: string[] }> = []
    let current: { title: string; blocks: string[] } | null = null
    for (const block of blocks) {
      const firstLine = block.split('\n')[0].trim()
      if (firstLine.length <= 64 && TXT_HEADING_RE.test(firstLine) && !block.includes('\n')) {
        if (current && current.blocks.length) sections.push(current)
        current = { title: firstLine, blocks: [] }
      } else {
        if (!current) current = { title: docTitle, blocks: [] }
        current.blocks.push(block)
      }
    }
    if (current && (current.blocks.length || sections.length === 0)) {
      sections.push(current)
    }

    if (sections.length >= 2) {
      const chapters: ParsedChapter[] = sections.map((sec, idx) => {
        const bodyHtml = [
          `<h1>${escapeHtml(sec.title)}</h1>`,
          ...sec.blocks.map(b => `<p>${escapeHtml(b).replace(/\n/g, '<br />')}</p>`),
        ].join('\n')
        return {
          id: `txt-${idx + 1}-${shortHash(sec.title + idx)}`,
          parentId: null,
          title: sec.title,
          html: bodyHtml,
        }
      })
      return { title: docTitle, chapters }
    }
  }

  const htmlParts: string[] = [`<h1>${escapeHtml(docTitle)}</h1>`]
  for (const block of blocks) {
    if (!block.includes('\n') && block.length <= 64 && TXT_HEADING_RE.test(block)) {
      htmlParts.push(`<h2>${escapeHtml(block)}</h2>`)
    } else {
      htmlParts.push(`<p>${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
    }
  }
  return {
    title: docTitle,
    chapters: [{ id: makeShortId('txt'), parentId: null, title: docTitle, html: htmlParts.join('\n') }],
  }
}

// ==================== 2. EPUB Parser ====================

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&')
}

function getXmlAttr(attrs: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
  const m = attrs.match(re)
  return decodeXmlEntities(m?.[1] ?? m?.[2] ?? '')
}

function stripTags(html: string): string {
  return decodeXmlEntities(html.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
}

function parseNcxTitles(ncxXml: string, ncxDir: string): Map<string, string> {
  const map = new Map<string, string>()
  const navPointRe = /<navPoint\b[^>]*>([\s\S]*?)<\/navPoint>/gi
  let m: RegExpExecArray | null
  while ((m = navPointRe.exec(ncxXml)) !== null) {
    const inner = m[1]
    const labelMatch = inner.match(/<navLabel\b[^>]*>[\s\S]*?<text\b[^>]*>([\s\S]*?)<\/text>[\s\S]*?<\/navLabel>/i)
    const contentMatch = inner.match(/<content\b([^>]*)\/?>/i)
    if (!labelMatch || !contentMatch) continue
    const label = stripTags(labelMatch[1])
    const src = getXmlAttr(contentMatch[1], 'src')
    if (label && src) {
      const resolved = resolvePosixPath(ncxDir, safeDecodeURIComponent(src))
      if (!map.has(resolved)) map.set(resolved, label)
    }
  }
  return map
}

function parseNavXhtmlTitles(navHtml: string, navDir: string): Map<string, string> {
  const map = new Map<string, string>()
  const aRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
  let m: RegExpExecArray | null
  while ((m = aRe.exec(navHtml)) !== null) {
    const href = getXmlAttr(m[1], 'href')
    const label = stripTags(m[2])
    if (href && label) {
      const resolved = resolvePosixPath(navDir, safeDecodeURIComponent(href))
      if (!map.has(resolved)) map.set(resolved, label)
    }
  }
  return map
}

function extractBodyInnerHtml(xhtml: string): { title: string; bodyHtml: string } {
  const titleMatch = xhtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const headingMatch = xhtml.match(/<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/i)
  const bodyMatch = xhtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)
  let bodyHtml = bodyMatch ? bodyMatch[1] : xhtml
  bodyHtml = bodyHtml
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')
    .replace(/<link\b[^>]*\/?>/gi, '')
    .trim()
  const title = stripTags(headingMatch?.[1] || titleMatch?.[1] || '')
  return { title, bodyHtml }
}

function safeAssetFilename(rawPath: string, prefix: string): string {
  const base = rawPath.split('/').pop() || 'asset'
  const dot = base.lastIndexOf('.')
  const ext = dot > 0 ? base.slice(dot).toLowerCase().replace(/[^a-z0-9.]/g, '') : ''
  const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'file'
  return `${prefix}-${shortHash(rawPath)}-${stem}${ext}`
}

export async function parseEpubDocument(
  bytes: Uint8Array,
  filename: string,
  sourceId: string,
  writeAsset: (relPath: string, data: Uint8Array) => Promise<void>,
): Promise<{ title: string; description: string; chapters: ParsedChapter[]; assetsImported: number }> {
  let entries: Record<string, Uint8Array>
  try {
    entries = safeUnzipEpub(bytes)
  } catch (err) {
    if (err instanceof Error && err.message.includes('安全上限')) throw err
    throw new Error('无法解压 EPUB 文件，请确认文件完整未损坏')
  }
  const files = new Map<string, Uint8Array>()
  for (const [k, v] of Object.entries(entries)) {
    const safe = sanitizeZipPath(k)
    if (safe) files.set(safe, v)
  }

  // Locate OPF via META-INF/container.xml
  let opfPath = ''
  const containerBytes = files.get('META-INF/container.xml')
  if (containerBytes) {
    const containerXml = strFromU8(containerBytes)
    const rootMatch = containerXml.match(/<rootfile\b([^>]*)\/?>/i)
    if (rootMatch) {
      opfPath = sanitizeZipPath(getXmlAttr(rootMatch[1], 'full-path')) || ''
    }
  }
  if (!opfPath) {
    opfPath = Array.from(files.keys()).find(k => k.toLowerCase().endsWith('.opf')) || ''
  }
  if (!opfPath || !files.has(opfPath)) {
    throw new Error('EPUB 缺少 OPF 目录清单文件')
  }

  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : ''
  const opfXml = strFromU8(files.get(opfPath)!)

  const titleMatch = opfXml.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i)
  const descMatch = opfXml.match(/<dc:description\b[^>]*>([\s\S]*?)<\/dc:description>/i)
  const creatorMatch = opfXml.match(/<dc:creator\b[^>]*>([\s\S]*?)<\/dc:creator>/i)
  const bookTitle = stripTags(titleMatch?.[1] || '') || stripExtension(filename)
  const bookDesc = stripTags(descMatch?.[1] || '') || (creatorMatch ? `作者：${stripTags(creatorMatch[1])}` : '')

  // Parse manifest
  const manifest = new Map<string, { href: string; mediaType: string; properties: string }>()
  const itemRe = /<item\b([^>]*)\/?>/gi
  let itemMatch: RegExpExecArray | null
  let ncxPath = ''
  let navPath = ''
  while ((itemMatch = itemRe.exec(opfXml)) !== null) {
    const attrs = itemMatch[1]
    const id = getXmlAttr(attrs, 'id')
    const href = getXmlAttr(attrs, 'href')
    const mediaType = getXmlAttr(attrs, 'media-type').toLowerCase()
    const properties = getXmlAttr(attrs, 'properties').toLowerCase()
    if (!id || !href) continue
    const resolved = resolvePosixPath(opfDir, safeDecodeURIComponent(href))
    manifest.set(id, { href: resolved, mediaType, properties })
    if (mediaType === 'application/x-dtbncx+xml' || resolved.toLowerCase().endsWith('.ncx')) {
      ncxPath = resolved
    }
    if (properties.split(/\s+/).includes('nav')) {
      navPath = resolved
    }
  }

  // Parse TOC titles from NAV or NCX
  const tocTitles = new Map<string, string>()
  if (navPath && files.has(navPath)) {
    const navDir = navPath.includes('/') ? navPath.slice(0, navPath.lastIndexOf('/')) : ''
    for (const [k, v] of parseNavXhtmlTitles(strFromU8(files.get(navPath)!), navDir)) {
      tocTitles.set(k, v)
    }
  }
  if (ncxPath && files.has(ncxPath)) {
    const ncxDir = ncxPath.includes('/') ? ncxPath.slice(0, ncxPath.lastIndexOf('/')) : ''
    for (const [k, v] of parseNcxTitles(strFromU8(files.get(ncxPath)!), ncxDir)) {
      if (!tocTitles.has(k)) tocTitles.set(k, v)
    }
  }

  // Parse spine order
  const spineIds: string[] = []
  const itemrefRe = /<itemref\b([^>]*)\/?>/gi
  let refMatch: RegExpExecArray | null
  while ((refMatch = itemrefRe.exec(opfXml)) !== null) {
    const idref = getXmlAttr(refMatch[1], 'idref')
    if (idref) spineIds.push(idref)
  }

  const writtenAssets = new Map<string, string>() // epubPath -> publicUrl
  let assetsImported = 0

  const ensureEmbeddedAsset = async (epubRelPath: string): Promise<string | null> => {
    const cached = writtenAssets.get(epubRelPath)
    if (cached) return cached
    const data = files.get(epubRelPath)
    if (!data) return null
    const assetRel = `assets/${safeAssetFilename(epubRelPath, 'epub')}`
    await writeAsset(assetRel, data)
    assetsImported++
    const publicUrl = `/content/${encodeURIComponent(sourceId)}/${assetRel}`
    writtenAssets.set(epubRelPath, publicUrl)
    return publicUrl
  }

  const chapters: ParsedChapter[] = []
  let idx = 0
  for (const idref of spineIds) {
    const item = manifest.get(idref)
    if (!item) continue
    if (item.properties.split(/\s+/).includes('nav') && spineIds.length > 1) continue
    const xhtmlBytes = files.get(item.href)
    if (!xhtmlBytes) continue
    const xhtmlDir = item.href.includes('/') ? item.href.slice(0, item.href.lastIndexOf('/')) : ''
    const { title: extractedTitle, bodyHtml: rawBody } = extractBodyInnerHtml(strFromU8(xhtmlBytes))

    // Rewrite image & media src / poster / xlink:href and SVG2 <image href="..."> (P2-5)
    const replacements: Array<{ rawUrl: string; resolvedUrl: string }> = []
    const mediaAttrRe = /\b(?:src|poster|xlink:href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi
    const svgImageHrefRe = /<image\b[^>]*?\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi
    const collectRawUrls = (re: RegExp) => {
      let mm: RegExpExecArray | null
      while ((mm = re.exec(rawBody)) !== null) {
        const rawUrl = mm[1] ?? mm[2] ?? ''
        if (!rawUrl || /^(?:https?:|data:|mailto:|#|\/content\/)/i.test(rawUrl)) continue
        candidates.push(rawUrl)
      }
    }
    const candidates: string[] = []
    collectRawUrls(mediaAttrRe)
    collectRawUrls(svgImageHrefRe)
    const seenUrls = new Set<string>()
    for (const rawUrl of candidates) {
      if (seenUrls.has(rawUrl)) continue
      seenUrls.add(rawUrl)
      let decoded = rawUrl
      try {
        decoded = decodeURIComponent(rawUrl)
      } catch { /* keep raw */ }
      const resolved = resolvePosixPath(xhtmlDir, decoded)
      const pubUrl = await ensureEmbeddedAsset(resolved)
      if (pubUrl) {
        replacements.push({ rawUrl, resolvedUrl: pubUrl })
      }
    }

    let bodyHtml = rawBody
    for (const { rawUrl, resolvedUrl } of replacements) {
      bodyHtml = bodyHtml.replaceAll(`"${rawUrl}"`, `"${resolvedUrl}"`)
      bodyHtml = bodyHtml.replaceAll(`'${rawUrl}'`, `'${resolvedUrl}'`)
    }
    bodyHtml = sanitizeImportedHtml(bodyHtml)

    const plainCheck = stripTags(bodyHtml)
    if (!plainCheck && !/<(?:img|svg|video|audio)\b/i.test(bodyHtml)) continue

    idx++
    const chapterTitle = tocTitles.get(item.href) || extractedTitle || `第 ${idx} 章`
    chapters.push({
      id: `epub-${idx}-${shortHash(item.href)}`,
      parentId: null,
      title: chapterTitle,
      html: bodyHtml,
    })
  }

  if (!chapters.length) {
    throw new Error('EPUB 中未找到可阅读的正文章节')
  }

  return { title: bookTitle, description: bookDesc, chapters, assetsImported }
}

// ==================== 3. DOCX Parser (mammoth) ====================

function mimeToExt(mime: string): string {
  const low = (mime || '').toLowerCase()
  if (low.includes('png')) return '.png'
  if (low.includes('jpeg') || low.includes('jpg')) return '.jpg'
  if (low.includes('webp')) return '.webp'
  if (low.includes('gif')) return '.gif'
  if (low.includes('svg')) return '.svg'
  if (low.includes('bmp')) return '.bmp'
  return '.bin'
}

export async function parseDocxDocument(
  bytes: Uint8Array,
  filename: string,
  sourceId: string,
  splitIntoChapters: boolean,
  writeAsset: (relPath: string, data: Uint8Array) => Promise<void>,
): Promise<{ title: string; chapters: ParsedChapter[]; assetsImported: number }> {
  const mammothMod = await import('mammoth')
  const mammoth = (mammothMod.default ?? mammothMod) as typeof import('mammoth')
  const docTitle = stripExtension(filename)
  let assetsImported = 0
  let imgSeq = 0

  const convertImage = mammoth.images.imgElement(async image => {
    imgSeq++
    const ext = mimeToExt(image.contentType || 'image/png')
    const relPath = `assets/docx-img-${imgSeq}-${shortHash(`${filename}:${imgSeq}`)}${ext}`
    const b64 = await image.read('base64')
    const bin = atob(b64)
    const imgBytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) imgBytes[i] = bin.charCodeAt(i)
    await writeAsset(relPath, imgBytes)
    assetsImported++
    return { src: `/content/${encodeURIComponent(sourceId)}/${relPath}` }
  })

  // Copy slice to a clean ArrayBuffer (avoid SharedArrayBuffer or offset views)
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  const nodeBufCtor = (globalThis as unknown as { Buffer?: { from(ab: ArrayBuffer, byteOffset: number, len: number): unknown } }).Buffer
  const isNode = typeof window === 'undefined' && typeof nodeBufCtor?.from === 'function'
  const input = isNode
    ? ({ buffer: nodeBufCtor!.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength) } as Parameters<typeof mammoth.convertToHtml>[0])
    : { arrayBuffer }

  let html: string
  try {
    const result = await mammoth.convertToHtml(input, { convertImage })
    html = sanitizeImportedHtml((result.value || '').trim())
  } catch (err) {
    throw new Error(`解析 DOCX 文档失败：${err instanceof Error ? err.message : '文件格式不支持或已损坏'}`)
  }

  if (!html) {
    html = '<p>（DOCX 文档正文为空）</p>'
  }

  // Split by <h1> into chapters when importing as a new source and there are >= 2 H1 headings
  if (splitIntoChapters) {
    const h1Parts = html.split(/(?=<h1\b[^>]*>)/i).map(s => s.trim()).filter(Boolean)
    const h1Sections = h1Parts.filter(p => /^<h1\b/i.test(p))
    if (h1Sections.length >= 2) {
      const chapters: ParsedChapter[] = h1Parts.map((part, idx) => {
        const m = part.match(/^<h1\b[^>]*>([\s\S]*?)<\/h1>/i)
        const chTitle = m ? stripTags(m[1]) : `${docTitle}（前言）`
        return {
          id: `docx-${idx + 1}-${shortHash(chTitle + idx)}`,
          parentId: null,
          title: chTitle || `第 ${idx + 1} 节`,
          html: part,
        }
      })
      return { title: docTitle, chapters, assetsImported }
    }
  }

  return {
    title: docTitle,
    chapters: [{ id: makeShortId('docx'), parentId: null, title: docTitle, html }],
    assetsImported,
  }
}

// ==================== 4. PDF Parser (pdfjs-dist) ====================

let pdfWorkerConfigured = false

function ensurePromiseWithResolvers() {
  const P = Promise as unknown as {
    withResolvers?: <T>() => { promise: Promise<T>; resolve: (v: T) => void; reject: (e?: unknown) => void }
  }
  if (typeof P.withResolvers !== 'function') {
    P.withResolvers = function <T>() {
      let resolve!: (v: T) => void
      let reject!: (e?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }
  }
}

async function loadPdfJs() {
  ensurePromiseWithResolvers()
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  if (!pdfWorkerConfigured && typeof window !== 'undefined') {
    try {
      const workerUrl = new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url).href
      // Android 14 stock WebView (Chrome 113) lacks Promise.withResolvers inside workers;
      // wrap the local worker URL with a tiny polyfill bootstrap so PDF parsing works offline.
      const polyfillBootstrap =
        `if(typeof Promise.withResolvers!=='function'){Promise.withResolvers=function(){let r,j;const p=new Promise((a,b)=>{r=a;j=b});return{promise:p,resolve:r,reject:j}};}import(${JSON.stringify(workerUrl)});`
      pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(
        new Blob([polyfillBootstrap], { type: 'text/javascript' }),
      )
    } catch {
      // Fallback: pdfjs legacy build can still run if worker URL fails
    }
    pdfWorkerConfigured = true
  }
  return pdfjs
}

interface PdfTextItemLike {
  str?: string
  hasEOL?: boolean
  transform?: number[]
  height?: number
}

function buildPageHtmlFromTextItems(items: PdfTextItemLike[], pageNum: number): string {
  const lines: Array<{ text: string; fontSize: number }> = []
  let currentLine = ''
  let currentSize = 0
  let lastY: number | null = null

  const flushLine = () => {
    const cleaned = currentLine.replace(/\s+/g, ' ').trim()
    if (cleaned) {
      lines.push({ text: cleaned, fontSize: currentSize || 12 })
    }
    currentLine = ''
    currentSize = 0
  }

  for (const item of items) {
    const str = item.str ?? ''
    const y = Array.isArray(item.transform) ? item.transform[5] : null
    const size = Array.isArray(item.transform)
      ? Math.hypot(item.transform[0] || 0, item.transform[1] || 0) || item.height || 12
      : (item.height || 12)

    if (lastY !== null && y !== null && Math.abs(y - lastY) > Math.max(4, size * 0.45)) {
      flushLine()
    }
    if (str) {
      if (currentLine && !currentLine.endsWith(' ') && !str.startsWith(' ')) {
        // Keep CJK contiguous while spacing Latin words
        const prevCh = currentLine[currentLine.length - 1]
        const nextCh = str[0]
        const needSpace = /[A-Za-z0-9.,;:!?)]/.test(prevCh) && /[A-Za-z0-9(]/.test(nextCh)
        currentLine += needSpace ? ` ${str}` : str
      } else {
        currentLine += str
      }
      currentSize = Math.max(currentSize, size)
    }
    if (item.hasEOL) {
      flushLine()
      lastY = null
    } else if (y !== null) {
      lastY = y
    }
  }
  flushLine()

  if (!lines.length) {
    return `<section class="pdf-page" data-page="${pageNum}"><p class="pdf-page-empty">（第 ${pageNum} 页未检测到可提取文本）</p></section>`
  }

  // Estimate body font size (median) to promote noticeably larger short lines to headings
  const sortedSizes = lines.map(l => l.fontSize).sort((a, b) => a - b)
  const medianSize = sortedSizes[Math.floor(sortedSizes.length / 2)] || 12

  const parts: string[] = [`<section class="pdf-page" data-page="${pageNum}">`]
  let paraBuf: string[] = []
  const flushPara = () => {
    if (!paraBuf.length) return
    parts.push(`<p>${escapeHtml(paraBuf.join(' '))}</p>`)
    paraBuf = []
  }

  for (const line of lines) {
    const isHeading = line.fontSize >= medianSize * 1.28 && line.text.length <= 80
    if (isHeading) {
      flushPara()
      parts.push(`<h3>${escapeHtml(line.text)}</h3>`)
    } else {
      paraBuf.push(line.text)
      if (/[。！？.!?]$/.test(line.text) && paraBuf.join(' ').length > 160) {
        flushPara()
      }
    }
  }
  flushPara()
  parts.push('</section>')
  return parts.join('\n')
}

const MAX_SCANNED_PDF_PAGES = 50
const MIN_SCANNED_PAGE_TEXT_CHARS = 12

export interface ParsePdfOptions {
  /** Optional asset writer returning relative HTML src (e.g. `../assets/pdf-page-0001.png`). */
  saveScannedPagePng?: (filename: string, pngBytes: Uint8Array) => Promise<string>
  /** Optional custom page-to-PNG renderer (used in tests or headless environments). */
  renderPageToPng?: (page: unknown, pageNum: number) => Promise<Uint8Array | null>
  /** Cap for scanned page rasterization to bound mobile memory/storage. */
  maxScannedPages?: number
}

function isPdfPasswordError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { name?: unknown; code?: unknown; message?: unknown }
  const name = String(rec.name || '')
  const msg = String(rec.message || '')
  return (
    name === 'PasswordException' ||
    /password|encrypted|need.*pass/i.test(msg)
  )
}

async function renderPdfPageViaCanvas(page: unknown): Promise<Uint8Array | null> {
  if (typeof document === 'undefined') return null
  const pdfPage = page as {
    getViewport?: (opts: { scale: number }) => { width: number; height: number }
    render?: (opts: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }) => { promise: Promise<void> }
  }
  if (typeof pdfPage?.getViewport !== 'function' || typeof pdfPage?.render !== 'function') {
    return null
  }
  const baseViewport = pdfPage.getViewport({ scale: 1 })
  const maxWidth = 1400
  const scale = baseViewport.width > 0 ? Math.min(1.5, maxWidth / baseViewport.width) : 1.25
  const viewport = pdfPage.getViewport({ scale: Math.max(0.5, scale) })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(viewport.width))
  canvas.height = Math.max(1, Math.round(viewport.height))
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  try {
    await pdfPage.render({ canvasContext: ctx, viewport }).promise
    if (typeof canvas.toBlob === 'function') {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (blob) {
        return new Uint8Array(await blob.arrayBuffer())
      }
    }
    const dataUrl = canvas.toDataURL('image/png')
    const base64 = dataUrl.split(',', 2)[1]
    if (!base64) return null
    const bin = atob(base64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
  } catch {
    return null
  } finally {
    canvas.width = 0
    canvas.height = 0
  }
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    bin += String.fromCharCode(...slice)
  }
  return btoa(bin)
}

function countNonWhitespaceChars(items: PdfTextItemLike[]): number {
  let total = 0
  for (const item of items) {
    if (item?.str) {
      total += item.str.replace(/\s+/g, '').length
    }
  }
  return total
}

export async function parsePdfDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
  options?: ParsePdfOptions,
): Promise<{ title: string; chapters: ParsedChapter[]; assetsImported: number }> {
  const pdfjs = await loadPdfJs()
  const isNode = typeof window === 'undefined'
  const loadingTask = pdfjs.getDocument({
    data: bytes,
    useSystemFonts: true,
    isEvalSupported: false,
    ...(isNode ? { disableWorker: true } : {}),
  } as Parameters<typeof pdfjs.getDocument>[0])

  try {
    let pdf: Awaited<typeof loadingTask.promise>
    try {
      pdf = await loadingTask.promise
    } catch (err) {
      if (isPdfPasswordError(err)) {
        throw new Error('该 PDF 已加密受密码保护，请先解除密码后再导入')
      }
      throw err
    }
    const totalPages = Math.min(pdf.numPages, MAX_PDF_PAGES)
    let docTitle = stripExtension(filename)
    try {
      const meta = await pdf.getMetadata()
      const info = meta?.info as Record<string, unknown> | undefined
      if (typeof info?.Title === 'string' && info.Title.trim()) {
        docTitle = info.Title.trim()
      }
    } catch { /* ignore metadata errors */ }

    // Try extracting top-level outline (bookmarks) -> page numbers
    const outlineEntries: Array<{ title: string; pageNum: number }> = []
    if (splitIntoChapters) {
      try {
        const outline = await pdf.getOutline()
        if (Array.isArray(outline) && outline.length >= 2) {
          for (const item of outline) {
            if (!item?.title) continue
            let dest = item.dest
            if (typeof dest === 'string') {
              dest = await pdf.getDestination(dest)
            }
            if (Array.isArray(dest) && dest[0]) {
              const pageIdx = await pdf.getPageIndex(dest[0])
              if (Number.isInteger(pageIdx) && pageIdx >= 0 && pageIdx < totalPages) {
                outlineEntries.push({ title: item.title.trim(), pageNum: pageIdx + 1 })
              }
            }
          }
        }
      } catch { /* ignore outline errors */ }
    }

    // Extract pages sequentially and release each page immediately to cap memory usage
    const maxScanned = options?.maxScannedPages ?? MAX_SCANNED_PDF_PAGES
    let scannedRendered = 0
    let scannedOmitted = 0
    let assetsImported = 0
    const pageHtmls: string[] = []
    for (let p = 1; p <= totalPages; p++) {
      const page = await pdf.getPage(p)
      try {
        const textContent = await page.getTextContent()
        const items = textContent.items as PdfTextItemLike[]
        const charCount = countNonWhitespaceChars(items)
        if (charCount < MIN_SCANNED_PAGE_TEXT_CHARS) {
          if (scannedRendered < maxScanned) {
            const pngBytes = options?.renderPageToPng
              ? await options.renderPageToPng(page, p)
              : await renderPdfPageViaCanvas(page)
            if (pngBytes && pngBytes.byteLength > 0) {
              scannedRendered++
              const assetName = `pdf-page-${String(p).padStart(4, '0')}.png`
              let imgSrc: string
              if (options?.saveScannedPagePng) {
                imgSrc = await options.saveScannedPagePng(assetName, pngBytes)
                assetsImported++
              } else {
                imgSrc = `data:image/png;base64,${uint8ToBase64(pngBytes)}`
              }
              pageHtmls.push(
                `<section class="pdf-page pdf-page-scanned" data-page="${p}"><figure class="pdf-scanned-figure"><img src="${escapeAttr(imgSrc)}" alt="第 ${p} 页" loading="lazy" /></figure></section>`,
              )
              continue
            }
          } else {
            scannedOmitted++
          }
        }
        pageHtmls.push(buildPageHtmlFromTextItems(items, p))
      } finally {
        page.cleanup()
      }
    }

    const truncationNotice = scannedOmitted > 0
      ? `<blockquote class="pdf-scan-truncated"><p>扫描件页数截断提示：该 PDF 含超过 ${maxScanned} 页低文本密度扫描页，已渲染前 ${maxScanned} 页图像，其余 ${scannedOmitted} 页未渲染。</p></blockquote>`
      : ''

    const appendNoticeToLastChapter = (chapters: ParsedChapter[]): ParsedChapter[] => {
      if (truncationNotice && chapters.length > 0) {
        const last = chapters[chapters.length - 1]
        last.html = `${last.html}\n${truncationNotice}`
      }
      return chapters
    }

    // Build chapters from outline ranges if valid
    if (splitIntoChapters && outlineEntries.length >= 2) {
      const deduped: Array<{ title: string; pageNum: number }> = []
      outlineEntries.sort((a, b) => a.pageNum - b.pageNum)
      for (const e of outlineEntries) {
        if (!deduped.length || deduped[deduped.length - 1].pageNum !== e.pageNum) {
          deduped.push(e)
        }
      }
      if (deduped.length >= 2) {
        const chapters: ParsedChapter[] = []
        if (deduped[0].pageNum > 1) {
          chapters.push({
            id: `pdf-pre-${shortHash(docTitle)}`,
            parentId: null,
            title: `${docTitle}（前言）`,
            html: pageHtmls.slice(0, deduped[0].pageNum - 1).join('\n'),
          })
        }
        for (let i = 0; i < deduped.length; i++) {
          const start = deduped[i].pageNum
          const end = i + 1 < deduped.length ? deduped[i + 1].pageNum - 1 : totalPages
          if (start > end) continue
          chapters.push({
            id: `pdf-${i + 1}-${shortHash(deduped[i].title + start)}`,
            parentId: null,
            title: deduped[i].title,
            html: `<h1>${escapeHtml(deduped[i].title)}</h1>\n${pageHtmls.slice(start - 1, end).join('\n')}`,
          })
        }
        if (chapters.length) return { title: docTitle, chapters: appendNoticeToLastChapter(chapters), assetsImported }
      }
    }

    // Chunk large PDFs into manageable chapters (~20 pages each)
    if (splitIntoChapters && totalPages > PDF_CHUNK_PAGES) {
      const chapters: ParsedChapter[] = []
      for (let start = 1; start <= totalPages; start += PDF_CHUNK_PAGES) {
        const end = Math.min(totalPages, start + PDF_CHUNK_PAGES - 1)
        const chTitle = `${docTitle}（第 ${start}-${end} 页）`
        chapters.push({
          id: `pdf-p${start}-${end}-${shortHash(docTitle)}`,
          parentId: null,
          title: chTitle,
          html: `<h1>${escapeHtml(chTitle)}</h1>\n${pageHtmls.slice(start - 1, end).join('\n')}`,
        })
      }
      return { title: docTitle, chapters: appendNoticeToLastChapter(chapters), assetsImported }
    }

    return {
      title: docTitle,
      chapters: appendNoticeToLastChapter([
        {
          id: makeShortId('pdf'),
          parentId: null,
          title: docTitle,
          html: `<h1>${escapeHtml(docTitle)}</h1>\n${pageHtmls.join('\n')}`,
        },
      ]),
      assetsImported,
    }
  } finally {
    await loadingTask.destroy()
  }
}

// ==================== 5. Local Video & Subtitles ====================

function videoMimeFromFilename(filename: string): { ext: string; mime: string } {
  const low = filename.toLowerCase()
  if (low.endsWith('.webm')) return { ext: '.webm', mime: 'video/webm' }
  if (low.endsWith('.m4v')) return { ext: '.m4v', mime: 'video/mp4' }
  return { ext: '.mp4', mime: 'video/mp4' }
}

/** Normalize SRT or VTT subtitle text into clean WebVTT format. */
export function normalizeSubtitleToVtt(rawText: string): string {
  const cleaned = (rawText || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim()
  if (!cleaned) return 'WEBVTT\n\n'
  if (/^WEBVTT(?:\s|$)/i.test(cleaned)) {
    return cleaned + '\n'
  }
  // Convert SRT timestamp commas to WebVTT dots: 00:00:01,500 --> 00:00:03,000
  const converted = cleaned.replace(
    /(\d{1,2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{1,2}:\d{2}:\d{2}),(\d{3})/g,
    '$1.$2 --> $3.$4',
  )
  return `WEBVTT\n\n${converted}\n`
}

/** Inject or replace <track> inside the first <video> element in chapter HTML. */
export function injectTrackIntoVideoHtml(
  html: string,
  track: { src: string; srclang: string; label: string },
): string {
  if (!/<video\b/i.test(html)) return html
  const withoutOldTracks = html.replace(/<track\b[^>]*>/gi, '')
  const trackTag = `<track kind="subtitles" src="${escapeAttr(track.src)}" srclang="${escapeAttr(track.srclang)}" label="${escapeAttr(track.label)}" default />`
  return withoutOldTracks.replace(/<\/video>/i, `${trackTag}</video>`)
}

/** Remove all <track> tags from chapter HTML. */
export function removeTracksFromVideoHtml(html: string): string {
  if (!/<track\b/i.test(html)) return html
  return html.replace(/<track\b[^>]*>/gi, '')
}

// ==================== Orchestrators with Atomic Rollback ====================

async function rollbackWrittenFiles(fs: FileStore, writtenRelPaths: string[]): Promise<void> {
  for (let i = writtenRelPaths.length - 1; i >= 0; i--) {
    try {
      await fs.deletePath(writtenRelPaths[i])
    } catch { /* best-effort rollback */ }
  }
}

export type BinaryInput = Uint8Array | Blob

function inputByteLength(input: BinaryInput): number {
  return input instanceof Uint8Array ? input.byteLength : input.size
}

async function inputToUint8Array(input: BinaryInput): Promise<Uint8Array> {
  if (input instanceof Uint8Array) return input
  return new Uint8Array(await input.arrayBuffer())
}

async function parseFileToChapters(
  format: Exclude<LocalImportFormat, 'zip'>,
  input: BinaryInput,
  filename: string,
  sourceId: string,
  splitIntoChapters: boolean,
  writeAsset: (relPath: string, data: Uint8Array) => Promise<void>,
  writeAssetInput: (relPath: string, data: BinaryInput) => Promise<void>,
  fs: FileStore,
  scraper?: WebScraperBridge,
  onExternalAssetWritten?: (fullRelPath: string) => void,
  deferVideoPosters?: PendingVideoPoster[],
): Promise<{ title: string; description: string; chapters: ParsedChapter[]; assetsImported: number }> {
  const byteLength = inputByteLength(input)
  const maxBytes = format === 'video' ? MAX_LOCAL_VIDEO_BYTES : MAX_LOCAL_DOC_BYTES
  if (byteLength > maxBytes) {
    const limitLabel = format === 'video' ? '1 GB' : '256 MB'
    throw new Error(`文件超过 ${limitLabel} 限制，无法在手机本地直接解析导入`)
  }

  if (format === 'video') {
    const { ext, mime } = videoMimeFromFilename(filename)
    const title = stripExtension(filename)
    const vidHash = shortHash(`${filename}:${Date.now()}:${byteLength}`)
    const assetRel = `assets/vid-${vidHash}${ext}`
    await writeAssetInput(assetRel, input)
    const publicUrl = `/content/${encodeURIComponent(sourceId)}/${assetRel}`
    const chId = makeShortId('vid')

    let posterAttr = ''
    let assetsImported = 1
    if (typeof scraper?.extractVideoPoster === 'function') {
      const posterRel = `assets/poster-${vidHash}.jpg`
      const posterFullRel = `${sourceId}/${posterRel}`
      const publicPosterUrl = `/content/${encodeURIComponent(sourceId)}/${posterRel}`
      if (deferVideoPosters) {
        // Under stageImport, the video binary is only moved into content/<sourceId>/assets/
        // after transaction commit; defer native poster extraction until after publish.
        deferVideoPosters.push({
          sourceId,
          chapterIndex: 0,
          pageId: chId,
          videoRelPath: `${sourceId}/${assetRel}`,
          posterRelPath: posterFullRel,
          publicPosterUrl,
        })
      } else {
        try {
          const extracted = await scraper.extractVideoPoster({
            videoRelPath: `${sourceId}/${assetRel}`,
            posterRelPath: posterFullRel,
            timeUs: 1_000_000,
            maxWidth: 960,
          })
          if (extracted?.ok && extracted.bytes > 0) {
            onExternalAssetWritten?.(posterFullRel)
            assetsImported++
            posterAttr = ` poster="${escapeAttr(publicPosterUrl)}"`
          }
        } catch {
          // Best-effort poster extraction
        }
      }
    }

    const html = [
      `<h1>${escapeHtml(title)}</h1>`,
      `<video controls muted playsinline preload="metadata" src="${escapeAttr(publicUrl)}"${posterAttr}><source src="${escapeAttr(publicUrl)}" type="${escapeAttr(mime)}" /></video>`,
    ].join('\n')
    return {
      title,
      description: '从手机本地视频导入',
      chapters: [{ id: chId, parentId: null, title, html }],
      assetsImported,
    }
  }

  const bytes = await inputToUint8Array(input)
  if (format === 'drawio') {
    const title = stripExtension(filename)
    const xmlText = decodeDocumentText(bytes)
    const saved = await saveLocalDiagramPair(fs, sourceId, { xml: xmlText, title }, onExternalAssetWritten)
    const figHtml = buildLocalDrawioFigureHtml(saved)
    const html = `<h1>${escapeHtml(title)}</h1>\n${figHtml}`
    return {
      title,
      description: '从本地 draw.io 架构图导入',
      chapters: [{ id: makeShortId('drawio'), parentId: null, title, html }],
      assetsImported: 2,
    }
  }
  if (format === 'md') {
    const rawMd = decodeDocumentText(bytes)
    const materialized = await materializeDrawioFencesInMarkdown(rawMd, fs, sourceId, onExternalAssetWritten)
    const nextBytes = materialized.assetsImported > 0 ? new TextEncoder().encode(materialized.md) : bytes
    const res = parseMarkdownDocument(nextBytes, filename, splitIntoChapters)
    return { ...res, description: '从本地 Markdown 文件导入', assetsImported: materialized.assetsImported }
  }
  if (format === 'txt') {
    const res = parsePlainTextDocument(bytes, filename, splitIntoChapters)
    return { ...res, description: '从本地纯文本文件导入', assetsImported: 0 }
  }
  if (format === 'html') {
    const res = parseHtmlDocument(bytes, filename)
    return { ...res, description: '从本地 HTML 文件导入', assetsImported: 0 }
  }
  if (format === 'epub') {
    return parseEpubDocument(bytes, filename, sourceId, writeAsset)
  }
  if (format === 'docx') {
    const res = await parseDocxDocument(bytes, filename, sourceId, splitIntoChapters, writeAsset)
    return { ...res, description: '从本地 DOCX 文档导入' }
  }
  const res = await parsePdfDocument(bytes, filename, splitIntoChapters, {
    saveScannedPagePng: async (assetName, pngBytes) => {
      const assetRel = `assets/${shortHash(`${filename}:${assetName}:${pngBytes.byteLength}`)}-${assetName}`
      await writeAsset(assetRel, pngBytes)
      return `../${assetRel}`
    },
  })
  return { ...res, description: '从本地 PDF 文档导入', assetsImported: res.assetsImported }
}

function injectPosterIntoVideoHtml(html: string, publicPosterUrl: string): string {
  const posterAttr = ` poster="${escapeAttr(publicPosterUrl)}"`
  return html.replace(/<video\b([^>]*)>/i, (full, attrs: string) => {
    if (/\bposter\s*=/i.test(attrs)) return full
    return `<video${attrs}${posterAttr}>`
  })
}

/**
 * Post-commit video poster extraction for `stageImport` (and direct imports):
 * runs AFTER the video binary has been published into `content/<sourceId>/assets/`,
 * then updates the chapter snapshot HTML and any `chapter_edits` row with `<video poster="...">`.
 */
export async function applyDeferredVideoPosters(
  db: SqlExecutor,
  fs: FileStore,
  scraper: WebScraperBridge | undefined,
  posters: PendingVideoPoster[],
): Promise<number> {
  if (!posters.length || typeof scraper?.extractVideoPoster !== 'function') return 0
  let extractedCount = 0
  for (const job of posters) {
    try {
      const extracted = await scraper.extractVideoPoster({
        videoRelPath: job.videoRelPath,
        posterRelPath: job.posterRelPath,
        timeUs: 1_000_000,
        maxWidth: 960,
      })
      if (!extracted?.ok || !(extracted.bytes > 0)) continue
      extractedCount++
      const pagePath = `${job.sourceId}/pages/${job.pageId}.html`
      const currentHtml = await fs.readText(pagePath)
      if (currentHtml) {
        const updatedHtml = injectPosterIntoVideoHtml(currentHtml, job.publicPosterUrl)
        if (updatedHtml !== currentHtml) {
          await fs.writeText(pagePath, updatedHtml)
        }
      }
      const editRows = await db.query<{ body: string | null }>(
        'SELECT body FROM chapter_edits WHERE source_id = ? AND id = ?',
        [job.sourceId, job.pageId],
      )
      if (editRows.length && typeof editRows[0].body === 'string' && editRows[0].body) {
        const updatedBody = injectPosterIntoVideoHtml(editRows[0].body, job.publicPosterUrl)
        if (updatedBody !== editRows[0].body) {
          await db.run(
            'UPDATE chapter_edits SET body = ?, revision = revision + 1 WHERE source_id = ? AND id = ?',
            [updatedBody, job.sourceId, job.pageId],
          )
        }
      }
    } catch {
      // Best-effort poster extraction must never break an already-committed video import.
    }
  }
  return extractedCount
}

function normalizeChapterTitleForMatch(title: string): string {
  return (title || '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function matchReplacedPageIds(
  oldPages: Array<{ id: string; title: string }>,
  newTitles: string[],
): Array<string | null> {
  if (!oldPages.length || !newTitles.length) return newTitles.map(() => null)
  if (oldPages.length === 1 && newTitles.length === 1) return [oldPages[0].id]
  const result: Array<string | null> = newTitles.map(() => null)
  const used = new Set<number>()
  // Pass 1: exact normalized title match
  for (let ni = 0; ni < newTitles.length; ni++) {
    const nt = normalizeChapterTitleForMatch(newTitles[ni])
    if (!nt) continue
    for (let oi = 0; oi < oldPages.length; oi++) {
      if (used.has(oi)) continue
      if (normalizeChapterTitleForMatch(oldPages[oi].title) === nt) {
        result[ni] = oldPages[oi].id
        used.add(oi)
        break
      }
    }
  }
  // Pass 2: positional fallback
  for (let ni = 0; ni < newTitles.length; ni++) {
    if (result[ni] !== null) continue
    if (ni < oldPages.length && !used.has(ni)) {
      result[ni] = oldPages[ni].id
      used.add(ni)
    }
  }
  // Pass 3: pair any remaining slots with earliest unused old IDs
  const leftover = oldPages.filter((_, oi) => !used.has(oi)).map(p => p.id)
  let li = 0
  for (let ni = 0; ni < newTitles.length && li < leftover.length; ni++) {
    if (result[ni] === null) {
      result[ni] = leftover[li++]
    }
  }
  return result
}

async function snapshotFileBeforeOverwrite(
  fs: FileStore,
  relPath: string,
  backups: Map<string, Uint8Array>,
): Promise<void> {
  if (backups.has(relPath)) return
  if (!(await fs.exists(relPath))) return
  const raw = await fs.readBytes(relPath)
  if (raw !== null) {
    backups.set(relPath, raw)
    return
  }
  const text = await fs.readText(relPath)
  if (text !== null) {
    backups.set(relPath, new TextEncoder().encode(text))
  }
}

async function rollbackWrittenFilesSafely(
  fs: FileStore,
  writtenRelPaths: string[],
  overwrittenBackups: Map<string, Uint8Array>,
): Promise<void> {
  const seen = new Set<string>()
  for (let i = writtenRelPaths.length - 1; i >= 0; i--) {
    const rel = writtenRelPaths[i]
    if (seen.has(rel)) continue
    seen.add(rel)
    const oldBytes = overwrittenBackups.get(rel)
    if (oldBytes !== undefined) {
      await fs.writeBytes(rel, oldBytes).catch(() => {})
    } else {
      await fs.deletePath(rel).catch(() => {})
    }
  }
}

/**
 * Import any supported local file (.zip, .md, .txt, .html/.htm, .epub, .docx, .pdf, .drawio, .mp4/.webm/.m4v)
 * as a new standalone source on Android, or replace an existing active local (no-homepage) source in place
 * via `replaceSourceId`, with full non-destructive rollback if any step fails.
 */
export async function importLocalFileAsSource(
  input: BinaryInput,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  scraper?: WebScraperBridge,
  options?: { replaceSourceId?: string; deferVideoPosters?: PendingVideoPoster[] },
): Promise<LocalImportSummary> {
  const format = detectLocalImportFormat(filename)
  if (!format) {
    throw new Error(`暂不支持该文件格式：${filename}。支持 ZIP / MD / TXT / HTML / EPUB / DOCX / PDF / DRAWIO / MP4 / WEBM / M4V`)
  }
  const replaceId = (options?.replaceSourceId || '').trim() || undefined
  let existingReplace: SourceConfig | null = null
  if (replaceId) {
    const rows = await db.query<{ payload: string; archived: number }>(
      'SELECT payload, archived FROM sources WHERE id = ?',
      [replaceId],
    )
    if (!rows.length || Number(rows[0].archived) !== 0) {
      throw new Error('要替换的资料源不存在或已移入回收站')
    }
    try {
      existingReplace = JSON.parse(rows[0].payload) as SourceConfig
    } catch {
      existingReplace = null
    }
    // Only allow in-place file replacement on upload-origin sources (including legacy file & pre-upgrade Android EPUB/PDF).
    if (!existingReplace || !isUploadSource(existingReplace, { localMode: true })) {
      throw new Error('仅本地文件导入的资料源支持重新上传替换')
    }
  }
  if (format === 'zip') {
    if (replaceId) {
      throw new Error('暂不支持使用 ZIP 直接原地替换，请上传具体文档文件')
    }
    const bytes = await inputToUint8Array(input)
    const zipRes = await importOfflinePackageZip(bytes, filename, db, fs)
    return {
      format: 'zip',
      sourceId: zipRes.sourceId,
      sourceName: zipRes.sourceName,
      pagesImported: zipRes.pagesImported,
      assetsImported: zipRes.assetsImported,
      firstPageId: null,
      notesImported: zipRes.notesImported,
      subtitlesIndexed: zipRes.subtitlesIndexed,
    }
  }

  const now = utcNow()
  const baseStem = stripExtension(filename)
  const sourceId = replaceId ?? `local-${slugifyId(baseStem, format)}-${shortHash(`${filename}:${now}`)}`
  const writtenRelPaths: string[] = []
  const overwrittenBackups = new Map<string, Uint8Array>()

  // Snapshot pre-existing chapter state before replacing so 1-to-1 and multi-chapter replacements preserve page_id links.
  let oldPages: Array<{ id: string; title: string; local_path: string }> = []
  if (replaceId) {
    oldPages = await db.query<{ id: string; title: string; local_path: string }>(
      'SELECT id, title, local_path FROM imported_pages WHERE source_id = ? ORDER BY catalog_order ASC, id ASC',
      [sourceId],
    )
  }

  const writeAsset = async (relPath: string, data: Uint8Array) => {
    const full = `${sourceId}/${relPath}`
    if (replaceId) await snapshotFileBeforeOverwrite(fs, full, overwrittenBackups)
    await fs.writeBytes(full, data)
    writtenRelPaths.push(full)
  }

  const writeAssetInput = async (relPath: string, data: BinaryInput) => {
    const full = `${sourceId}/${relPath}`
    if (replaceId) await snapshotFileBeforeOverwrite(fs, full, overwrittenBackups)
    if (!(data instanceof Uint8Array) && typeof fs.writeBlob === 'function') {
      await fs.writeBlob(full, data)
    } else {
      await fs.writeBytes(full, await inputToUint8Array(data))
    }
    writtenRelPaths.push(full)
  }

  const localPosters: PendingVideoPoster[] = []
  try {
    const parsed = await parseFileToChapters(
      format,
      input,
      filename,
      sourceId,
      true,
      writeAsset,
      writeAssetInput,
      fs,
      scraper,
      (fullRel) => writtenRelPaths.push(fullRel),
      options?.deferVideoPosters ? localPosters : undefined,
    )
    if (!parsed.chapters.length) {
      throw new Error('未能从文件中提取到有效内容')
    }

    // Preserve page_ids on 1-to-1 and multi-chapter replacements so existing notes & reading progress stay linked.
    if (replaceId && oldPages.length > 0) {
      const matched = matchReplacedPageIds(
        oldPages,
        parsed.chapters.map(c => c.title),
      )
      const usedIds = new Set<string>()
      for (let i = 0; i < parsed.chapters.length; i++) {
        const mapped = matched[i]
        if (mapped && !usedIds.has(mapped)) {
          parsed.chapters[i].id = mapped
          usedIds.add(mapped)
        } else {
          usedIds.add(parsed.chapters[i].id)
        }
      }
    }

    // Update deferred poster pageIds after final chapter IDs are decided
    for (const poster of localPosters) {
      const ch = parsed.chapters[poster.chapterIndex]
      if (ch) poster.pageId = ch.id
    }

    // Write chapter HTML files (and original HTML for sandbox view) before DB transaction,
    // snapshotting any existing file bytes first so failed replacements restore originals cleanly.
    const chapterLocalPaths: string[] = []
    const newPagePaths = new Set<string>()
    const newSourcePaths = new Set<string>()
    for (let i = 0; i < parsed.chapters.length; i++) {
      const ch = parsed.chapters[i]
      const relHtml = `pages/${ch.id}.html`
      const fullHtmlPath = `${sourceId}/${relHtml}`
      if (replaceId) await snapshotFileBeforeOverwrite(fs, fullHtmlPath, overwrittenBackups)
      await fs.writeText(fullHtmlPath, ch.html)
      writtenRelPaths.push(fullHtmlPath)
      chapterLocalPaths.push(relHtml)
      newPagePaths.add(relHtml)
      if (ch.originalHtml !== undefined) {
        const origRel = `source/${ch.id}.html`
        const fullOrigPath = `${sourceId}/${origRel}`
        if (replaceId) await snapshotFileBeforeOverwrite(fs, fullOrigPath, overwrittenBackups)
        await fs.writeText(fullOrigPath, ch.originalHtml)
        writtenRelPaths.push(fullOrigPath)
        newSourcePaths.add(origRel)
      }
    }

    const sourceConfig: SourceConfig = existingReplace
      ? {
          ...existingReplace,
          sourceOrigin: 'upload',
          description: parsed.description,
          updatedAt: now,
        }
      : {
          id: sourceId,
          name: parsed.title || baseStem,
          homepage: '',
          description: parsed.description,
          kind: inferKindForFormat(format),
          sourceOrigin: 'upload',
          crawlPattern: '',
          enabled: true,
          createdAt: now,
          updatedAt: now,
        }

    const newPageIds = new Set(parsed.chapters.map(c => c.id))
    const mdPageIds = new Set(parsed.chapters.filter(c => c.markdown !== undefined).map(c => c.id))

    await db.transaction(async (tx = db) => {
      if (replaceId) {
        // Update payload only, preserving group_id, pinned, pinned_at, created_at, notes & reading_states.
        await tx.run(
          `UPDATE sources SET payload = ?, updated_at = ? WHERE id = ?`,
          [JSON.stringify(sourceConfig), now, sourceId],
        )
        await tx.run('DELETE FROM imported_pages WHERE source_id = ?', [sourceId])
        for (const old of oldPages) {
          if (!newPageIds.has(old.id) || !mdPageIds.has(old.id)) {
            await tx.run('DELETE FROM chapter_edits WHERE source_id = ? AND id = ?', [sourceId, old.id])
          }
        }
      } else {
        await tx.run(
          `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
           VALUES (?, ?, 0, NULL, NULL, 0, NULL, ?, ?)`,
          [sourceId, JSON.stringify(sourceConfig), now, now],
        )
      }
      for (let i = 0; i < parsed.chapters.length; i++) {
        const ch = parsed.chapters[i]
        await tx.run(
          `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
          [sourceId, ch.id, ch.parentId, ch.title, slugifyId(ch.title, ch.id), ch.pageType || 'article', chapterLocalPaths[i], i, now],
        )
        if (ch.markdown !== undefined) {
          const wrapped = wrapPersonalMarkdown(ch.markdown, ch.html)
          await tx.run(
            `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
             VALUES (?, ?, ?, ?, ?, 0, NULL, 1, ?, 0)
             ON CONFLICT(source_id, id) DO UPDATE SET
               title = excluded.title,
               parent_id = excluded.parent_id,
               body = excluded.body,
               deleted = 0,
               deleted_at = NULL,
               revision = chapter_edits.revision + 1,
               sort_order = excluded.sort_order`,
            [sourceId, ch.id, ch.title, ch.parentId, wrapped, i],
          )
        }
      }
      await reindexSource(tx, fs, sourceId, now)
    })

    if (options?.deferVideoPosters && localPosters.length) {
      options.deferVideoPosters.push(...localPosters)
    }

    // Best-effort cleanup of stale old chapter/source files after successful replacement
    if (replaceId) {
      for (const old of oldPages) {
        if (old.local_path && !newPagePaths.has(old.local_path)) {
          await fs.deletePath(`${sourceId}/${old.local_path}`).catch(() => {})
        }
        const oldSourceHtml = `source/${old.id}.html`
        if (!newSourcePaths.has(oldSourceHtml)) {
          await fs.deletePath(`${sourceId}/${oldSourceHtml}`).catch(() => {})
        }
        const oldSourceHtm = `source/${old.id}.htm`
        if (!newSourcePaths.has(oldSourceHtm)) {
          await fs.deletePath(`${sourceId}/${oldSourceHtm}`).catch(() => {})
        }
      }
    }

    return {
      format,
      sourceId,
      sourceName: sourceConfig.name,
      pagesImported: parsed.chapters.length,
      assetsImported: parsed.assetsImported,
      firstPageId: parsed.chapters[0]?.id ?? null,
    }
  } catch (err) {
    await rollbackWrittenFilesSafely(fs, writtenRelPaths, overwrittenBackups)
    // Never delete the existing source directory when an in-place replacement fails!
    if (!replaceId) {
      try {
        await fs.deletePath(sourceId)
      } catch { /* ignore */ }
    }
    throw err
  }
}

/**
 * Import a local document or video directly as chapter(s) inside an existing source,
 * with source existence/archive validation and atomic file rollback on failure.
 */
export async function importLocalFileIntoSource(
  sourceId: string,
  input: BinaryInput,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  options?: { parentId?: string | null; title?: string; deferVideoPosters?: PendingVideoPoster[] },
  scraper?: WebScraperBridge,
): Promise<LocalChapterImportResult> {
  const sourceRows = await db.query<{ id: string }>(
    'SELECT id FROM sources WHERE id = ? AND archived = 0',
    [sourceId],
  )
  if (!sourceRows.length) {
    throw new Error('资料源不存在或已移入回收站')
  }

  const format = detectLocalImportFormat(filename)
  if (!format || format === 'zip') {
    throw new Error('章节导入支持 MD / TXT / HTML / EPUB / DOCX / PDF / DRAWIO / MP4 / WEBM / M4V（ZIP 知识包请从侧栏「导入文件」入口导入）')
  }

  const now = utcNow()
  const writtenRelPaths: string[] = []
  const writeAsset = async (relPath: string, data: Uint8Array) => {
    const full = `${sourceId}/${relPath}`
    await fs.writeBytes(full, data)
    writtenRelPaths.push(full)
  }
  const writeAssetInput = async (relPath: string, data: BinaryInput) => {
    const full = `${sourceId}/${relPath}`
    if (!(data instanceof Uint8Array) && typeof fs.writeBlob === 'function') {
      await fs.writeBlob(full, data)
    } else {
      await fs.writeBytes(full, await inputToUint8Array(data))
    }
    writtenRelPaths.push(full)
  }

  const localPosters: PendingVideoPoster[] = []
  try {
    const splitMulti = format === 'epub'
    const parsed = await parseFileToChapters(
      format,
      input,
      filename,
      sourceId,
      splitMulti,
      writeAsset,
      writeAssetInput,
      fs,
      scraper,
      (fullRel) => writtenRelPaths.push(fullRel),
      options?.deferVideoPosters ? localPosters : undefined,
    )
    if (!parsed.chapters.length) {
      throw new Error('未能从文件中提取到有效内容')
    }

    // Determine next catalog_order
    const maxOrderRows = await db.query<{ max_ord: number | null }>(
      'SELECT MAX(catalog_order) AS max_ord FROM imported_pages WHERE source_id = ?',
      [sourceId],
    )
    const editOrderRows = await db.query<{ max_ord: number | null }>(
      'SELECT MAX(sort_order) AS max_ord FROM chapter_edits WHERE source_id = ?',
      [sourceId],
    )
    const baseOrder = Math.max(
      Number(maxOrderRows[0]?.max_ord ?? -1),
      Number(editOrderRows[0]?.max_ord ?? -1),
    ) + 1

    const parentId = options?.parentId ?? null
    const chapterLocalPaths: string[] = []
    for (let i = 0; i < parsed.chapters.length; i++) {
      const ch = parsed.chapters[i]
      if (i === 0 && options?.title?.trim()) {
        ch.title = options.title.trim()
      }
      const uniqueId = `${ch.id}-${shortHash(`${now}:${i}`)}`
      ch.id = uniqueId
      ch.parentId = parentId
      const relHtml = `pages/${uniqueId}.html`
      const fullHtmlPath = `${sourceId}/${relHtml}`
      await fs.writeText(fullHtmlPath, ch.html)
      writtenRelPaths.push(fullHtmlPath)
      chapterLocalPaths.push(relHtml)
      if (ch.originalHtml !== undefined) {
        const fullOrigPath = `${sourceId}/source/${uniqueId}.html`
        await fs.writeText(fullOrigPath, ch.originalHtml)
        writtenRelPaths.push(fullOrigPath)
      }
    }

    for (const poster of localPosters) {
      const ch = parsed.chapters[poster.chapterIndex]
      if (ch) poster.pageId = ch.id
    }

    await db.transaction(async (tx = db) => {
      for (let i = 0; i < parsed.chapters.length; i++) {
        const ch = parsed.chapters[i]
        await tx.run(
          `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, ?, ?, ?, 'article', '', ?, ?, ?)`,
          [sourceId, ch.id, ch.parentId, ch.title, slugifyId(ch.title, ch.id), chapterLocalPaths[i], baseOrder + i, now],
        )
        if (ch.markdown !== undefined) {
          const wrapped = wrapPersonalMarkdown(ch.markdown, ch.html)
          await tx.run(
            `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
             VALUES (?, ?, ?, ?, ?, 0, NULL, 1, ?, 0)
             ON CONFLICT(source_id, id) DO UPDATE SET
               title = excluded.title,
               parent_id = excluded.parent_id,
               body = excluded.body,
               deleted = 0,
               deleted_at = NULL,
               revision = chapter_edits.revision + 1,
               sort_order = excluded.sort_order`,
            [sourceId, ch.id, ch.title, ch.parentId, wrapped, baseOrder + i],
          )
        }
        await indexChapter(tx, {
          sourceId,
          pageId: ch.id,
          title: ch.title,
          html: ch.html,
          now,
        })
      }
    })

    if (options?.deferVideoPosters && localPosters.length) {
      options.deferVideoPosters.push(...localPosters)
    }

    const first = parsed.chapters[0]
    return {
      pageId: first.id,
      id: first.id,
      sourceId,
      title: first.title,
      parentId: first.parentId,
      format: first.markdown !== undefined ? 'md' : 'html',
      assetCount: parsed.assetsImported,
      pagesImported: parsed.chapters.length,
    }
  } catch (err) {
    await rollbackWrittenFiles(fs, writtenRelPaths)
    throw err
  }
}

export function validateSubtitleCues(rawText: string) {
  const vtt = normalizeSubtitleToVtt(rawText)
  const cues = parseVttClient(vtt)
  if (!cues.length) {
    throw new Error('未在字幕文件中解析到有效时间轴（支持标准 .srt 与 .vtt 格式）')
  }
  return { vtt, cues }
}
