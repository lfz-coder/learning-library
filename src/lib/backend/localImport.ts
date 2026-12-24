import { unzipSync, strFromU8 } from 'fflate'
import { renderMarkdownToHtml } from '../markdown'
import { parseVttClient } from '../subtitles'
import { sanitizeImportedHtml } from './htmlSanitize'
import { saveLocalDiagramPair, type LocalSavedDiagramResult } from './diagramSanitize'
import { indexChapter, reindexSource } from './searchIndex'
import { importOfflinePackageZip } from './zipImport'
import type { FileStore, SqlExecutor } from './types'
import type { WebScraperBridge } from './webScraper'
import type { SourceConfig } from '../../types/library'

export type LocalImportFormat = 'zip' | 'md' | 'txt' | 'epub' | 'docx' | 'pdf' | 'video' | 'drawio'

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
  pageType?: 'article' | 'group'
}

export const SUPPORTED_LOCAL_IMPORT_EXTENSIONS = [
  '.zip',
  '.md',
  '.markdown',
  '.txt',
  '.epub',
  '.docx',
  '.pdf',
  '.drawio',
  '.mp4',
  '.webm',
  '.m4v',
] as const

export const SUPPORTED_LOCAL_IMPORT_ACCEPT = SUPPORTED_LOCAL_IMPORT_EXTENSIONS.join(',')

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
  if (lower.endsWith('.epub')) return 'epub'
  if (lower.endsWith('.docx')) return 'docx'
  if (lower.endsWith('.pdf')) return 'pdf'
  if (lower.endsWith('.drawio')) return 'drawio'
  if (lower.endsWith('.mp4') || lower.endsWith('.webm') || lower.endsWith('.m4v')) return 'video'
  return null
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

function decodeUtf8Text(bytes: Uint8Array): string {
  let text = new TextDecoder('utf-8', { fatal: false }).decode(bytes)
  if (text.startsWith('\uFEFF')) text = text.slice(1)
  return text.replace(/\r\n?/g, '\n')
}

function stripFrontmatter(md: string): { title?: string; body: string } {
  if (!md.startsWith('---\n')) return { body: md }
  const endIdx = md.indexOf('\n---\n', 4)
  if (endIdx < 0) return { body: md }
  const header = md.slice(4, endIdx)
  let title: string | undefined
  for (const line of header.split('\n')) {
    const m = line.match(/^title\s*:\s*(.+)$/i)
    if (m) {
      title = m[1].trim().replace(/^["']|["']$/g, '')
      break
    }
  }
  return { title, body: md.slice(endIdx + 5).replace(/^\n+/, '') }
}

// ==================== 1. Markdown & Plain Text ====================

export function parseMarkdownDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
): { title: string; chapters: ParsedChapter[] } {
  const raw = decodeUtf8Text(bytes)
  const { title: fmTitle, body } = stripFrontmatter(raw)
  const fallbackTitle = stripExtension(filename)

  // Check if there are multiple top-level H1 sections (outside fenced code blocks)
  const lines = body.split('\n')
  const sections: Array<{ title: string; lines: string[] }> = []
  let current: { title: string; lines: string[] } | null = null
  let inFence = false
  let firstH1 = ''

  for (const line of lines) {
    if (/^[ \t]*(```|~~~)/.test(line)) {
      inFence = !inFence
    }
    if (!inFence) {
      const h1 = line.match(/^#\s+(.+?)\s*#*$/)
      if (h1) {
        const headingText = h1[1].trim()
        if (!firstH1) firstH1 = headingText
        if (splitIntoChapters) {
          if (current && (current.lines.some(l => l.trim()) || current.title)) {
            sections.push(current)
          }
          current = { title: headingText, lines: [line] }
          continue
        }
      }
    }
    if (!current) {
      current = { title: fmTitle || fallbackTitle, lines: [] }
    }
    current.lines.push(line)
  }
  if (current && current.lines.some(l => l.trim())) {
    sections.push(current)
  }

  const docTitle = fmTitle || firstH1 || fallbackTitle
  if (!splitIntoChapters || sections.length <= 1) {
    const html = safeRenderMarkdown(body) || '<p></p>'
    return {
      title: docTitle,
      chapters: [{ id: makeShortId('md'), parentId: null, title: docTitle, html }],
    }
  }

  const chapters: ParsedChapter[] = sections.map((sec, idx) => ({
    id: `md-${idx + 1}-${shortHash(sec.title + idx)}`,
    parentId: null,
    title: sec.title || `${docTitle} (${idx + 1})`,
    html: safeRenderMarkdown(sec.lines.join('\n')),
  }))
  return { title: docTitle, chapters }
}

const TXT_HEADING_RE =
  /^(?:第[一二三四五六七八九十百千万零两\d]+[章节回卷篇部](?:[：:\s].*)?|Chapter\s+\d+(?:[：:\s.-].*)?|Section\s+\d+(?:[：:\s.-].*)?|\d+(?:\.\d+){0,2}[\s、.．]+.{2,48})$/i

export function parsePlainTextDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
): { title: string; chapters: ParsedChapter[] } {
  const raw = decodeUtf8Text(bytes).trim()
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

    // Rewrite image & media src / xlink:href and extract to local assets
    const replacements: Array<{ rawUrl: string; resolvedUrl: string }> = []
    const mediaAttrRe = /\b(?:src|poster|xlink:href)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi
    let mm: RegExpExecArray | null
    while ((mm = mediaAttrRe.exec(rawBody)) !== null) {
      const rawUrl = mm[1] ?? mm[2] ?? ''
      if (!rawUrl || /^(?:https?:|data:|mailto:|#|\/content\/)/i.test(rawUrl)) continue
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

export async function parsePdfDocument(
  bytes: Uint8Array,
  filename: string,
  splitIntoChapters: boolean,
): Promise<{ title: string; chapters: ParsedChapter[] }> {
  const pdfjs = await loadPdfJs()
  const isNode = typeof window === 'undefined'
  const loadingTask = pdfjs.getDocument({
    data: bytes,
    useSystemFonts: true,
    isEvalSupported: false,
    ...(isNode ? { disableWorker: true } : {}),
  } as Parameters<typeof pdfjs.getDocument>[0])

  const pdf = await loadingTask.promise
  try {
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
    const pageHtmls: string[] = []
    for (let p = 1; p <= totalPages; p++) {
      const page = await pdf.getPage(p)
      try {
        const textContent = await page.getTextContent()
        pageHtmls.push(buildPageHtmlFromTextItems(textContent.items as PdfTextItemLike[], p))
      } finally {
        page.cleanup()
      }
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
        if (chapters.length) return { title: docTitle, chapters }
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
      return { title: docTitle, chapters }
    }

    return {
      title: docTitle,
      chapters: [
        {
          id: makeShortId('pdf'),
          parentId: null,
          title: docTitle,
          html: `<h1>${escapeHtml(docTitle)}</h1>\n${pageHtmls.join('\n')}`,
        },
      ],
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

    let posterAttr = ''
    let assetsImported = 1
    if (typeof scraper?.extractVideoPoster === 'function') {
      const posterRel = `assets/poster-${vidHash}.jpg`
      const posterFullRel = `${sourceId}/${posterRel}`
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
          const publicPosterUrl = `/content/${encodeURIComponent(sourceId)}/${posterRel}`
          posterAttr = ` poster="${escapeAttr(publicPosterUrl)}"`
        }
      } catch {
        // Best-effort poster extraction
      }
    }

    const html = [
      `<h1>${escapeHtml(title)}</h1>`,
      `<video controls muted playsinline preload="metadata" src="${escapeAttr(publicUrl)}"${posterAttr}><source src="${escapeAttr(publicUrl)}" type="${escapeAttr(mime)}" /></video>`,
    ].join('\n')
    return {
      title,
      description: '从手机本地视频导入',
      chapters: [{ id: makeShortId('vid'), parentId: null, title, html }],
      assetsImported,
    }
  }

  const bytes = await inputToUint8Array(input)
  if (format === 'drawio') {
    const title = stripExtension(filename)
    const xmlText = decodeUtf8Text(bytes)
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
    const rawMd = decodeUtf8Text(bytes)
    const materialized = await materializeDrawioFencesInMarkdown(rawMd, fs, sourceId, onExternalAssetWritten)
    const nextBytes = materialized.assetsImported > 0 ? new TextEncoder().encode(materialized.md) : bytes
    const res = parseMarkdownDocument(nextBytes, filename, splitIntoChapters)
    return { ...res, description: '从本地 Markdown 文件导入', assetsImported: materialized.assetsImported }
  }
  if (format === 'txt') {
    const res = parsePlainTextDocument(bytes, filename, splitIntoChapters)
    return { ...res, description: '从本地纯文本文件导入', assetsImported: 0 }
  }
  if (format === 'epub') {
    return parseEpubDocument(bytes, filename, sourceId, writeAsset)
  }
  if (format === 'docx') {
    const res = await parseDocxDocument(bytes, filename, sourceId, splitIntoChapters, writeAsset)
    return { ...res, description: '从本地 DOCX 文档导入' }
  }
  const res = await parsePdfDocument(bytes, filename, splitIntoChapters)
  return { ...res, description: '从本地 PDF 文档导入', assetsImported: 0 }
}

/**
 * Import any supported local file (.zip, .md, .txt, .epub, .docx, .pdf, .mp4/.webm/.m4v)
 * as a new standalone source on Android, with full rollback if any step fails.
 */
export async function importLocalFileAsSource(
  input: BinaryInput,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  scraper?: WebScraperBridge,
): Promise<LocalImportSummary> {
  const format = detectLocalImportFormat(filename)
  if (!format) {
    throw new Error(`暂不支持该文件格式：${filename}。支持 ZIP / MD / TXT / EPUB / DOCX / PDF / DRAWIO / MP4 / WEBM / M4V`)
  }
  if (format === 'zip') {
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
  const sourceId = `local-${slugifyId(baseStem, format)}-${shortHash(`${filename}:${now}`)}`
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
    )
    if (!parsed.chapters.length) {
      throw new Error('未能从文件中提取到有效内容')
    }

    // Write chapter HTML files before DB transaction
    const chapterLocalPaths: string[] = []
    for (let i = 0; i < parsed.chapters.length; i++) {
      const ch = parsed.chapters[i]
      const relHtml = `pages/${ch.id}.html`
      const fullHtmlPath = `${sourceId}/${relHtml}`
      await fs.writeText(fullHtmlPath, ch.html)
      writtenRelPaths.push(fullHtmlPath)
      chapterLocalPaths.push(relHtml)
    }

    const sourceConfig: SourceConfig = {
      id: sourceId,
      name: parsed.title || baseStem,
      homepage: '',
      description: parsed.description,
      kind: format === 'epub' || format === 'pdf' ? 'book' : 'file',
      crawlPattern: '',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }

    await db.transaction(async (tx = db) => {
      await tx.run(
        `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
         VALUES (?, ?, 0, NULL, NULL, 0, NULL, ?, ?)`,
        [sourceId, JSON.stringify(sourceConfig), now, now],
      )
      for (let i = 0; i < parsed.chapters.length; i++) {
        const ch = parsed.chapters[i]
        await tx.run(
          `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
          [sourceId, ch.id, ch.parentId, ch.title, slugifyId(ch.title, ch.id), ch.pageType || 'article', chapterLocalPaths[i], i, now],
        )
      }
      await reindexSource(tx, fs, sourceId, now)
    })

    return {
      format,
      sourceId,
      sourceName: sourceConfig.name,
      pagesImported: parsed.chapters.length,
      assetsImported: parsed.assetsImported,
      firstPageId: parsed.chapters[0]?.id ?? null,
    }
  } catch (err) {
    await rollbackWrittenFiles(fs, writtenRelPaths)
    // Also clean empty source directory if any
    try {
      await fs.deletePath(sourceId)
    } catch { /* ignore */ }
    throw err
  }
}

/**
 * Import a local document or video directly as chapter(s) inside an existing source,
 * with atomic file rollback on failure.
 */
export async function importLocalFileIntoSource(
  sourceId: string,
  input: BinaryInput,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  options?: { parentId?: string | null; title?: string },
): Promise<LocalChapterImportResult> {
  const format = detectLocalImportFormat(filename)
  if (!format || format === 'zip') {
    throw new Error('章节导入支持 MD / TXT / EPUB / DOCX / PDF / DRAWIO / MP4 / WEBM / M4V（ZIP 知识包请从侧栏「导入文件」入口导入）')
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
      undefined,
      (fullRel) => writtenRelPaths.push(fullRel),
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
    }

    await db.transaction(async (tx = db) => {
      for (let i = 0; i < parsed.chapters.length; i++) {
        const ch = parsed.chapters[i]
        await tx.run(
          `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
           VALUES (?, ?, ?, ?, ?, 'article', '', ?, ?, ?)`,
          [sourceId, ch.id, ch.parentId, ch.title, slugifyId(ch.title, ch.id), chapterLocalPaths[i], baseOrder + i, now],
        )
        await indexChapter(tx, {
          sourceId,
          pageId: ch.id,
          title: ch.title,
          html: ch.html,
          now,
        })
      }
    })

    const first = parsed.chapters[0]
    return {
      pageId: first.id,
      id: first.id,
      sourceId,
      title: first.title,
      parentId: first.parentId,
      format: 'html',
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
