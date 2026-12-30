import { stageImport } from './fileCommit'
import { unzipSync, strFromU8 } from 'fflate'
import { renderMarkdownToHtml } from '../markdown'
import { parseVttClient } from '../subtitles'
import { sanitizeMediaBlockHtml } from './htmlSanitize'
import { reindexSource } from './searchIndex'
import { normalizeSourceKind } from '../sourceKinds'
import type { FileStore, SqlExecutor } from './types'
import type { ContentPage, LearningPlanItem, NoteColor, NoteStyle, SourceConfig } from '../../types/library'

export interface ZipImportSummary {
  duplicate?: boolean
  format: 'offline-package' | 'backup-zip' | 'single-source-meta'
  sourceId: string
  sourceName: string
  pagesImported: number
  assetsImported: number
  notesImported: number
  subtitlesIndexed: number
}

export interface ZipImportOptions {
  lan?: boolean
  conflictMode?: 'update' | 'copy'
}

export interface SingleSourceMetaPayload {
  formatVersion?: number
  sourceId: string
  exportedAt?: string
  source: SourceConfig & {
    archived?: boolean | number
    archivedAt?: string | null
    groupId?: string | null
    pinned?: boolean | number
    pinnedAt?: string | null
    folder?: string
  }
  sourceGroup?: Record<string, unknown> | null
  importedPages?: Array<Record<string, unknown>>
  importedAssets?: Array<Record<string, unknown>>
  chapterEdits?: Array<Record<string, unknown>>
  chapterEditHistory?: Array<Record<string, unknown>>
  chapterOrder?: { source_id?: string; descending?: number | boolean } | null
  readingStates?: Array<Record<string, unknown>>
  notes?: Array<Record<string, unknown>>
  chapterSubtitles?: Array<Record<string, unknown>>
  estimatedBytes?: number
}

const ALLOWED_SOURCE_HTML_RE = /\.(?:html|htm)$/i

function isCompliantSingleLayerSourceHtml(relPath: string): boolean {
  if (!relPath.startsWith('source/')) return false
  const parts = relPath.split('/')
  if (parts.length !== 2) return false
  const name = parts[1]
  if (!name || name === '.' || name === '..' || name.startsWith('.')) return false
  return ALLOWED_SOURCE_HTML_RE.test(name)
}

interface ParsedTocEntry {
  title: string
  relPath: string
  depth: number
}

function sanitizeZipPath(raw: string): string | null {
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').trim()
  if (!cleaned || cleaned.endsWith('/')) return null
  const parts = cleaned.split('/').filter(Boolean)
  if (!parts.length || parts.some(p => p === '..' || p === '.')) return null
  return parts.join('/')
}

function slugifyId(text: string, fallback: string): string {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return cleaned || fallback
}

function shortHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function parseFrontmatter(md: string): { meta: Record<string, string>; body: string } {
  const normalized = md.replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized }
  }
  const endIdx = normalized.indexOf('\n---\n', 4)
  if (endIdx < 0) {
    return { meta: {}, body: normalized }
  }
  const header = normalized.slice(4, endIdx)
  const meta: Record<string, string> = {}
  for (const line of header.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim()
    let val = line.slice(colon + 1).trim()
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1).replace(/\\(["\\])/g, '$1')
    } else if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
      val = val.slice(1, -1)
    }
    meta[key] = val
  }
  return { meta, body: normalized.slice(endIdx + 5).replace(/^\n+/, '') }
}

function parseReadmeMetadata(readmeMd: string): {
  title: string
  description: string
  toc: ParsedTocEntry[]
} {
  const lines = readmeMd.replace(/\r\n?/g, '\n').split('\n')
  let title = ''
  const descLines: string[] = []
  const toc: ParsedTocEntry[] = []
  let inToc = false
  let pastTitle = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!title && /^#\s+/.test(trimmed)) {
      title = trimmed.replace(/^#\s+/, '').trim()
      pastTitle = true
      continue
    }
    if (/^##\s+目录\s*$/.test(trimmed)) {
      inToc = true
      continue
    }
    if (inToc) {
      if (/^##\s+/.test(trimmed)) {
        inToc = false
        continue
      }
      const match = line.match(/^(\s*)-\s+\[([^\]]+)\]\(([^)]+)\)/)
      if (match) {
        const indent = match[1].length
        const depth = Math.floor(indent / 2)
        const itemTitle = match[2].trim()
        const relPath = sanitizeZipPath(decodeURIComponent(match[3].trim()))
        if (relPath) {
          toc.push({ title: itemTitle, relPath, depth })
        }
      }
      continue
    }
    if (pastTitle && trimmed && !trimmed.startsWith('>') && !trimmed.startsWith('📝')) {
      descLines.push(trimmed)
    }
  }

  return { title, description: descLines.join(' ').trim(), toc }
}

function resolvePosixPath(baseDir: string, rel: string): string {
  const joined = baseDir ? `${baseDir}/${rel}` : rel
  const stack: string[] = []
  for (const part of joined.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return stack.join('/')
}

function rewriteAssetUrlsInMarkdown(md: string, mdRelPath: string, sourceId: string): string {
  const dir = mdRelPath.includes('/') ? mdRelPath.slice(0, mdRelPath.lastIndexOf('/')) : ''
  const rewrite = (rawUrl: string): string => {
    const trimmed = rawUrl.trim()
    if (!trimmed || /^(?:https?:|data:|mailto:|#|\/content\/)/i.test(trimmed)) return rawUrl
    const resolved = resolvePosixPath(dir, trimmed)
    if (resolved.startsWith('assets/')) {
      return `/content/${encodeURIComponent(sourceId)}/${resolved}`
    }
    return rawUrl
  }

  let out = md.replace(/(!\[[^\]]*\]\(\s*)(<[^>]*>|[^\s)]+)((?:\s+"[^"]*")?\s*\))/g, (_m, pre, dest, suf) => {
    const wrapped = dest.startsWith('<') && dest.endsWith('>')
    const inner = wrapped ? dest.slice(1, -1) : dest
    const next = rewrite(inner)
    return `${pre}${wrapped ? `<${next}>` : next}${suf}`
  })
  out = out.replace(/(<(?:img|video|audio|source|track)\b[^>]*?\b(?:src|poster)\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, url, suf) => {
    return `${pre}${rewrite(url)}${suf}`
  })
  // Rewrite :::drawio{...} directives (src, svg, pageSvgs) and HTML data-drawio-* attributes
  out = out.replace(/(:::drawio\{)([^}]*)(\})/g, (_m, pre: string, attrs: string, suf: string) => {
    const nextAttrs = attrs
      .replace(/(\b(?:src|svg)\s*=\s*["'])([^"']+)(["'])/gi, (_am, ap, u, asuf) => `${ap}${rewrite(u)}${asuf}`)
      .replace(/(\bpageSvgs\s*=\s*["'])([^"']+)(["'])/gi, (_am, ap, list: string, asuf) => {
        const rewritten = list.split(',').map(s => rewrite(s.trim())).join(',')
        return `${ap}${rewritten}${asuf}`
      })
    return `${pre}${nextAttrs}${suf}`
  })
  out = out.replace(/(\bdata-drawio-(?:raw-)?(?:src|svg)\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, url, suf) => {
    return `${pre}${rewrite(url)}${suf}`
  })
  out = out.replace(/(\bdata-drawio-(?:raw-)?page-svgs\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, list: string, suf) => {
    const rewritten = list.split(',').map(s => rewrite(s.trim())).join(',')
    return `${pre}${rewritten}${suf}`
  })
  return out
}

const PLAN_PRIORITY_BY_LABEL: Record<string, 'core' | 'important' | 'optional'> = {
  '核心': 'core',
  '重要': 'important',
  '了解': 'optional',
}

function parseExportedPlanSection(sec: string): LearningPlanItem[] {
  const rest = sec.replace(/^## 学习计划\s*\n+/, '')
  const lines = rest.split('\n')
  const items: LearningPlanItem[] = []
  let current: LearningPlanItem | null = null
  const noteLines: string[] = []

  const flushCurrent = () => {
    if (!current) return
    if (noteLines.length) {
      current.note = noteLines.join('\n').trim()
      noteLines.length = 0
    }
    items.push(current)
    current = null
  }

  for (const rawLine of lines) {
    const itemMatch = rawLine.match(/^-\s+\[([ xX])\]\s+(?:\[([^\]]+)\]\s+)?(.+?)\s*$/)
    if (itemMatch) {
      flushCurrent()
      const done = itemMatch[1].toLowerCase() === 'x'
      const rawPriority = (itemMatch[2] || '').trim()
      const priority = PLAN_PRIORITY_BY_LABEL[rawPriority] ?? 'important'
      let title = itemMatch[3].trim()
      let completedAt: string | undefined
      const doneMatch = title.match(/\s*_\(完成于\s+([^)]+)\)\s*_$/)
      if (doneMatch) {
        completedAt = doneMatch[1].trim().replace(' ', 'T')
        title = title.slice(0, doneMatch.index).trim()
      }
      current = {
        id: `plan-${shortHash(`${items.length}:${title}`)}`,
        title,
        done,
        priority,
        ...(completedAt ? { completedAt } : {}),
      }
      continue
    }
    if (!current) continue
    const quoteMatch = rawLine.match(/^\s+>\s?(.*)$/)
    if (quoteMatch) {
      noteLines.push(quoteMatch[1])
      continue
    }
    const imgMatch = rawLine.match(/^\s+!\[([^\]]*)\]\((.+)\)\s*$/)
    if (imgMatch) {
      current.evidence = current.evidence || []
      current.evidence.push({
        id: `ev-${shortHash(`${current.id}:img:${current.evidence.length}:${imgMatch[2]}`)}`,
        kind: 'image',
        url: imgMatch[2].trim(),
        caption: imgMatch[1].trim() || undefined,
      })
      continue
    }
    const linkMatch = rawLine.match(/^\s+-\s+参考链接：\[([^\]]*)\]\((.+)\)\s*$/)
    if (linkMatch) {
      current.evidence = current.evidence || []
      current.evidence.push({
        id: `ev-${shortHash(`${current.id}:link:${current.evidence.length}:${linkMatch[2]}`)}`,
        kind: 'link',
        url: linkMatch[2].trim(),
        caption: linkMatch[1].trim() || undefined,
      })
    }
  }
  flushCurrent()
  return items
}

function splitExportedNotesSection(bodyMd: string): {
  contentMd: string
  pageNote: string
  stickyNotes: Array<{ quote: string; content: string }>
  planItems: LearningPlanItem[]
} {
  const markerRe = /\n---\n\n(?=##\s+(?:学习计划|我的学习笔记|原文便利贴))/g
  let lastMatch: RegExpExecArray | null = null
  let m: RegExpExecArray | null
  while ((m = markerRe.exec(bodyMd)) !== null) {
    lastMatch = m
  }
  if (!lastMatch) {
    return { contentMd: bodyMd, pageNote: '', stickyNotes: [], planItems: [] }
  }
  const contentMd = bodyMd.slice(0, lastMatch.index).trim()
  const notesBlock = bodyMd.slice(lastMatch.index + lastMatch[0].length)

  let pageNote = ''
  const stickyNotes: Array<{ quote: string; content: string }> = []
  let planItems: LearningPlanItem[] = []

  const sections = notesBlock.split(/\n(?=##\s+)/)
  for (const sec of sections) {
    if (sec.startsWith('## 学习计划')) {
      planItems = parseExportedPlanSection(sec)
    } else if (sec.startsWith('## 我的学习笔记')) {
      pageNote = sec.replace(/^## 我的学习笔记\s*\n+/, '').trim()
    } else if (sec.startsWith('## 原文便利贴')) {
      const rest = sec.replace(/^## 原文便利贴\s*\n+/, '')
      const blocks = rest.split(/\n(?=###\s+便利贴\s+\d+)/)
      for (const blk of blocks) {
        const cleaned = blk.replace(/^###\s+便利贴\s+\d+\s*\n+/, '').trim()
        if (!cleaned) continue
        const lines = cleaned.split('\n')
        const quoteLines: string[] = []
        let idx = 0
        while (idx < lines.length && lines[idx].trimStart().startsWith('>')) {
          quoteLines.push(lines[idx].replace(/^\s*>\s?/, ''))
          idx++
        }
        const noteText = lines.slice(idx).join('\n').trim()
        const quote = quoteLines.join('\n').trim()
        if (quote || noteText) {
          stickyNotes.push({ quote, content: noteText })
        }
      }
    }
  }

  return { contentMd, pageNote, stickyNotes, planItems }
}

/**
 * Convert chapter Markdown (from desktop ZIP export) into HTML while preserving
 * raw HTML <video> / <audio> / <source> / <track> blocks verbatim.
 */
function fallbackRenderDrawioDirective(rawAttrs: string): string {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rawAttrs || '')) !== null) {
    attrs[m[1]] = decodeAttr(m[2] ?? m[3] ?? m[4] ?? '')
  }
  const esc = (s: string) =>
    s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
  const dId = (attrs.id || 'drawio-1').trim()
  const dTitle = (attrs.title || 'draw.io 架构图').trim()
  const dSrc = (attrs.src || '').trim()
  const dSvg = (attrs.svg || '').trim()
  const pageSvgs = (attrs.pageSvgs || '').split(',').map(s => s.trim()).filter(Boolean)
  const pageNames = (attrs.pageNames || '').split('|').map(s => s.trim()).filter(Boolean)
  const pageIds = (attrs.pageIds || '').split('|').map(s => s.trim()).filter(Boolean)
  const pages = Math.max(1, Number(attrs.pages || pageSvgs.length || 1) || 1)
  const figAttrs = [
    `class="rich-drawio"`,
    `data-drawio-id="${esc(dId)}"`,
    `data-drawio-title="${esc(dTitle)}"`,
    `data-drawio-src="${esc(dSrc)}"`,
    `data-drawio-svg="${esc(dSvg)}"`,
    `data-drawio-pages="${pages}"`,
    `data-drawio-page-svgs="${esc((pageSvgs.length ? pageSvgs : dSvg ? [dSvg] : []).join(','))}"`,
    `data-drawio-page-names="${esc((pageNames.length ? pageNames : ['Page-1']).join('|'))}"`,
    `data-drawio-page-ids="${esc((pageIds.length ? pageIds : ['page-1']).join('|'))}"`,
  ]
  if (/^(?:1|true|yes)$/i.test((attrs.needsRender || '').trim())) {
    figAttrs.push(`data-drawio-needs-render="1"`)
  }
  return (
    `<figure ${figAttrs.join(' ')}>` +
    `<div class="rich-drawio-canvas"><img src="${esc(dSvg)}" alt="${esc(dTitle)}" loading="lazy" /></div>` +
    `<figcaption class="rich-drawio-caption">${esc(dTitle)}</figcaption>` +
    `</figure>`
  )
}

function fallbackMarkdownToHtml(md: string): string {
  // Only used by Node unit tests (no DOM for DOMPurify); the app always uses renderMarkdownToHtml.
  const drawioBlocks: string[] = []
  const withDrawio = md.replace(
    /^[ \t]*:::drawio\{([^}]*)\}(?::::|[ \t]*\n[\s\S]*?\n[ \t]*:::)[ \t]*$/gm,
    (_m, attrs: string) => {
      const idx = drawioBlocks.length
      drawioBlocks.push(fallbackRenderDrawioDirective(attrs))
      return `\n\n__LL_DRAWIO_BLOCK_${idx}__\n\n`
    },
  )
  let html = withDrawio
    .split(/\n{2,}/)
    .map(block => {
      const trimmed = block.trim()
      if (!trimmed) return ''
      if (trimmed.startsWith('__LL_MEDIA_BLOCK_') || trimmed.startsWith('__LL_DRAWIO_BLOCK_')) return `<p>${trimmed}</p>`
      const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
      if (hMatch) return `<h${hMatch[1].length}>${hMatch[2]}</h${hMatch[1].length}>`
      return `<p>${trimmed.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2" />')}</p>`
    })
    .filter(Boolean)
    .join('\n')
  for (let i = 0; i < drawioBlocks.length; i++) {
    const block = drawioBlocks[i]
    html = html.replace(`<p>__LL_DRAWIO_BLOCK_${i}__</p>`, () => block)
    html = html.replace(`__LL_DRAWIO_BLOCK_${i}__`, () => block)
  }
  return html
}

function markdownWithMediaToHtml(md: string): string {
  const mediaBlocks: string[] = []
  const placeholderMd = md.replace(/<(video|audio)\b[\s\S]*?<\/\1>/gi, match => {
    const safeBlock = sanitizeMediaBlockHtml(match)
    if (!safeBlock) return ''
    const idx = mediaBlocks.length
    mediaBlocks.push(safeBlock)
    return `\n\n__LL_MEDIA_BLOCK_${idx}__\n\n`
  })
  let html = typeof document !== 'undefined' ? renderMarkdownToHtml(placeholderMd) : fallbackMarkdownToHtml(placeholderMd)
  for (let i = 0; i < mediaBlocks.length; i++) {
    // Function replacements: media HTML may legitimately contain "$" sequences.
    const block = mediaBlocks[i]
    html = html.replace(`<p>__LL_MEDIA_BLOCK_${i}__</p>`, () => block)
    html = html.replace(`__LL_MEDIA_BLOCK_${i}__`, () => block)
  }
  return html
}

function decodeAttr(value: string): string {
  return value
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function extractTrackPathsFromHtml(html: string): Array<{ relPath: string; label: string; srclang: string }> {
  const tracks: Array<{ relPath: string; label: string; srclang: string }> = []
  const trackRe = /<track\b([^>]*)>/gi
  let m: RegExpExecArray | null
  while ((m = trackRe.exec(html)) !== null) {
    const attrs = m[1]
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i)
    if (!srcMatch) continue
    const rawSrc = decodeAttr(srcMatch[1])
    const assetsIdx = rawSrc.indexOf('assets/')
    if (assetsIdx < 0) continue
    const labelMatch = attrs.match(/\blabel\s*=\s*["']([^"']+)["']/i)
    const langMatch = attrs.match(/\bsrclang\s*=\s*["']([^"']+)["']/i)
    tracks.push({
      relPath: rawSrc.slice(assetsIdx),
      label: labelMatch ? decodeAttr(labelMatch[1]) : '字幕',
      srclang: langMatch ? decodeAttr(langMatch[1]) : 'zh',
    })
  }
  return tracks
}

/** Desktop ids are reused when present so re-imports update in place; anything else is hashed. */
function safeId(raw: string | undefined): string | null {
  const value = (raw || '').trim()
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value) ? value : null
}

/** Phones handle the whole archive in memory (fflate), so reject packages that would exhaust it. */
export const MAX_IMPORT_ZIP_BYTES = 512 * 1024 * 1024
const MAX_UNZIP_TOTAL_BYTES = 768 * 1024 * 1024

// fflate inflates entries without checking their central-directory CRC.
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

function verifyEntries(bytes: Uint8Array, names: string[], entries: Record<string, Uint8Array>) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length)
  const u32 = (offset: number) => view.getUint32(offset, true)
  const u16 = (offset: number) => view.getUint16(offset, true)
  let end = bytes.length - 22
  while (end >= 0 && u32(end) !== 0x06054b50) end--
  let offset = u32(end + 16)
  if (end >= 20 && u32(end - 20) === 0x07064b50) {
    offset = Number(view.getBigUint64(Number(view.getBigUint64(end - 12, true)) + 48, true))
  }
  for (const name of names) {
    const data = entries[name]
    if (u32(offset) !== 0x02014b50 || data.length !== u32(offset + 24)) throw new Error('文件长度不符')
    let crc = -1
    for (let i = 0; i < data.length; i++) crc = crcTable[(crc ^ data[i]) & 255] ^ (crc >>> 8)
    if ((~crc >>> 0) !== u32(offset + 16)) throw new Error('文件校验失败')
    offset += 46 + u16(offset + 28) + u16(offset + 30) + u16(offset + 32)
  }
}

// Ignore generated export timestamps, never user prose or asset bytes.
async function packageIdentity(entries: Map<string, Uint8Array>) {
  async function hash(bytes: Uint8Array) {
    const value = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
    return Array.from(new Uint8Array(value), b => b.toString(16).padStart(2, '0')).join('')
  }
  const parts = []
  for (const name of [...entries.keys()].sort()) {
    let bytes = entries.get(name)!
    if (name === 'source_meta.json') {
      try {
        const parsed = JSON.parse(strFromU8(bytes)) as Record<string, unknown>
        delete parsed.exportedAt
        bytes = new TextEncoder().encode(JSON.stringify(parsed))
      } catch {
        // hash raw bytes
      }
    } else if (name.endsWith('.md')) {
      const raw = strFromU8(bytes)
      const stable = name === 'README.md'
        ? raw.replace(/^> 导出时间：\d{4}-\d\d-\d\d \d\d:\d\d:\d\d · 共 /m, '> 共 ')
        : raw.replace(/^---\n[\s\S]*?\n---\n/, header => header.replace(/^exported_at: "[^"\n]*"$/m, ''))
      if (stable !== raw) bytes = new TextEncoder().encode(stable)
    }
    parts.push([name, await hash(bytes)])
  }
  return hash(new TextEncoder().encode(JSON.stringify(parts)))
}

export async function importOfflinePackageZip(
  zipBytes: Uint8Array,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  lanOrOptions: boolean | ZipImportOptions = false,
): Promise<ZipImportSummary> {
  const lan = typeof lanOrOptions === 'boolean' ? lanOrOptions : Boolean(lanOrOptions?.lan)
  const conflictMode: 'update' | 'copy' =
    typeof lanOrOptions === 'object' && lanOrOptions?.conflictMode === 'copy' ? 'copy' : 'update'
  if (zipBytes.byteLength > MAX_IMPORT_ZIP_BYTES) {
    throw new Error('知识包超过 512 MB，手机内存可能不足。请在电脑端开启「局域网快传」并使用「一键完整同步」无上限流式同步。')
  }
  let entries: Record<string, Uint8Array>
  let totalUncompressed = 0
  let bombExceeded = false
  const names: string[] = []
  try {
    entries = unzipSync(zipBytes, {
      filter(file) {
        names.push(file.name)
        totalUncompressed += file.originalSize || 0
        if (totalUncompressed > MAX_UNZIP_TOTAL_BYTES) {
          bombExceeded = true
          return false
        }
        return true
      },
    })
    if (!bombExceeded) verifyEntries(zipBytes, names, entries)
  } catch {
    throw new Error('无法解压该文件，请确认它是桌面版导出的离线知识包 ZIP')
  }
  if (bombExceeded) {
    throw new Error('压缩包解压后体积超过手机安全上限，已中止导入。请在桌面端拆分后分别导入。')
  }
  if (new Set(names.filter(name => !name.endsWith('/'))).size !== names.filter(name => !name.endsWith('/')).length) {
    throw new Error('压缩包包含重复文件')
  }
  const cleanEntries = new Map<string, Uint8Array>()
  for (const [rawKey, data] of Object.entries(entries)) {
    const safe = sanitizeZipPath(rawKey)
    if (safe && cleanEntries.has(safe)) throw new Error('压缩包包含重复路径')
    if (safe) cleanEntries.set(safe, data)
  }

  let receipt: string | undefined
  if (lan) {
    if (cleanEntries.has('backup.json')) throw new Error('快传不允许覆盖恢复整库')
    receipt = await packageIdentity(cleanEntries)
    await db.execute('CREATE TABLE IF NOT EXISTS lan_receipts(hash TEXT PRIMARY KEY, source TEXT, summary TEXT)')
    const [prior] = await db.query<{ source: string; summary: string }>('SELECT source,summary FROM lan_receipts WHERE hash=?', [receipt])
    if (prior) {
      if (!(await db.query('SELECT id FROM sources WHERE id=?', [prior.source])).length) {
        throw new Error('本地已删除该同步副本，未自动恢复。请手动导入或发送新版本')
      }
      return { ...JSON.parse(prior.summary), duplicate: true }
    }
  }
  if (fs.publisher) {
    return stageImport(db, fs, fs.publisher, (batch, files) => cleanEntries.has('backup.json')
      ? importBackupZip(cleanEntries, batch, files)
      : importChapters(cleanEntries, filename, batch, files, receipt, conflictMode))
  }

  // SQLite cannot roll back media and HTML. Journal each destination before
  // the first write, including partial writes that throw before returning.
  const originals = new Map<string, { restore(): Promise<void>; discard(): Promise<void> }>()
  async function remember(path: string) {
    if (originals.has(path)) return
    if (!(await fs.exists(path))) {
      originals.set(path, { restore: () => fs.deletePath(path), discard: async () => {} })
    } else if (fs.snapshotFile) {
      originals.set(path, await fs.snapshotFile(path))
    } else {
      const bytes = await fs.readBytes(path)
      if (!bytes) throw new Error('无法备份现有文件，已中止导入')
      originals.set(path, { restore: () => fs.writeBytes(path, bytes), discard: async () => {} })
    }
  }
  const files: FileStore = Object.create(fs)
  files.writeText = async (path, text) => { await remember(path); await fs.writeText(path, text) }
  files.writeBytes = async (path, bytes) => { await remember(path); await fs.writeBytes(path, bytes) }
  let result: ZipImportSummary
  try {
    result = cleanEntries.has('backup.json')
      ? await importBackupZip(cleanEntries, db, files)
      : await importChapters(cleanEntries, filename, db, files, receipt, conflictMode)
  } catch (err) {
    const failures = []
    for (const original of [...originals.values()].reverse()) {
      try { await original.restore() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw new AggregateError([err, ...failures], '导入失败，部分文件未能恢复')
    throw err
  }
  for (const original of originals.values()) await original.discard().catch(() => {})
  return result
}

async function importChapters(
  cleanEntries: Map<string, Uint8Array>,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
  receipt?: string,
  conflictMode: 'update' | 'copy' = 'update',
): Promise<ZipImportSummary> {
  const now = new Date().toISOString()
  const baseName = filename.replace(/\.zip$/i, '').trim() || '离线知识包'
  const readmeRaw = cleanEntries.get('README.md')
  const readmeText = readmeRaw ? strFromU8(readmeRaw) : ''
  const readmeInfo = readmeText ? parseReadmeMetadata(readmeText) : { title: '', description: '', toc: [] }

  // Parse optional lossless source_meta.json embedded by desktop exporter
  let sourceMeta: SingleSourceMetaPayload | null = null
  const rawMetaBytes = cleanEntries.get('source_meta.json')
  if (rawMetaBytes) {
    try {
      const parsed = JSON.parse(strFromU8(rawMetaBytes)) as SingleSourceMetaPayload
      if (parsed && typeof parsed === 'object' && safeId(parsed.sourceId) && parsed.source && typeof parsed.source === 'object') {
        sourceMeta = parsed
      }
    } catch {
      sourceMeta = null
    }
  }

  let sourceName = (sourceMeta?.source?.name || readmeInfo.title || baseName).trim() || baseName

  // Build ordered list of chapter markdown files
  let tocEntries = readmeInfo.toc.filter(item => cleanEntries.has(item.relPath))
  if (!tocEntries.length) {
    const mdPaths = Array.from(cleanEntries.keys())
      .filter(k => k.toLowerCase().endsWith('.md') && k !== 'README.md' && k !== 'NOTES.md')
      .sort()
    tocEntries = mdPaths.map(relPath => ({
      title: relPath.replace(/\.md$/i, '').split('/').pop() || '章节',
      relPath,
      depth: Math.max(0, relPath.split('/').length - 1),
    }))
  }
  if (!tocEntries.length && !sourceMeta) {
    throw new Error('压缩包中未找到可导入的章节内容（请使用桌面版导出的离线知识包 ZIP）')
  }

  const parsedChapters = tocEntries.map(item => {
    const { meta, body } = parseFrontmatter(strFromU8(cleanEntries.get(item.relPath)!))
    return { item, meta, body }
  })
  // Prefer the desktop source id (from source_meta.json or chapter frontmatter) so
  // re-importing an updated package updates the same source instead of duplicating it.
  let sourceId =
    safeId(sourceMeta?.sourceId) ??
    safeId(parsedChapters.find(ch => ch.meta.source_id)?.meta.source_id) ??
    `pkg-${slugifyId(sourceName, 'source')}-${shortHash(sourceName).slice(0, 6)}`

  let isCopyMode = false
  if (
    receipt &&
    conflictMode === 'copy' &&
    (
      (await db.query('SELECT id FROM sources WHERE id=?', [sourceId])).length ||
      await fs.exists(sourceId) ||
      (await db.query('SELECT source FROM lan_receipts WHERE source=?', [sourceId])).length
    )
  ) {
    sourceId = 'lan-' + crypto.randomUUID()
    sourceName += '（快传副本，已保留本地更改）'
    isCopyMode = true
  }

  let assetsImported = 0
  const vttTexts = new Map<string, string>()
  const seenSourceHtmlLower = new Set<string>()
  for (const [relPath, bytes] of cleanEntries.entries()) {
    if (relPath.startsWith('assets/')) {
      const fullAsset = `${sourceId}/${relPath}`
      await fs.writeBytes(fullAsset, bytes)
      assetsImported++
      if (relPath.toLowerCase().endsWith('.vtt')) vttTexts.set(relPath, strFromU8(bytes))
      continue
    }
    if (isCompliantSingleLayerSourceHtml(relPath)) {
      const lowerKey = relPath.toLowerCase()
      if (seenSourceHtmlLower.has(lowerKey)) continue
      seenSourceHtmlLower.add(lowerKey)
      await fs.writeBytes(`${sourceId}/${relPath}`, bytes)
      assetsImported++
    }
  }

  const parentStack: Array<{ depth: number; id: string }> = []
  const pages: ContentPage[] = []
  const pageHtmlMap = new Map<string, string>()
  const pageNotesToSave: Array<{ pageId: string; progress: number; note: string; plan: LearningPlanItem[] }> = []
  const stickyNotesToSave: Array<{ pageId: string; pageTitle: string; quote: string; content: string }> = []
  const usedIds = new Set<string>()

  for (let i = 0; i < parsedChapters.length; i++) {
    const { item, meta, body } = parsedChapters[i]
    const title = meta.title || item.title
    const progress = Number.parseInt(String(meta.progress || '0').replace('%', ''), 10) || 0

    while (parentStack.length && parentStack[parentStack.length - 1].depth >= item.depth) parentStack.pop()
    const parentId = parentStack.length ? parentStack[parentStack.length - 1].id : null
    let pageId = safeId(meta.page_id) ?? `p-${shortHash(`${sourceId}:${item.relPath}`).slice(0, 10)}`
    if (usedIds.has(pageId)) pageId = `${pageId}-${i}`
    usedIds.add(pageId)
    parentStack.push({ depth: item.depth, id: pageId })

    const rewrittenMd = rewriteAssetUrlsInMarkdown(body, item.relPath, sourceId)
    const { contentMd, pageNote, stickyNotes, planItems } = splitExportedNotesSection(rewrittenMd)
    const strippedHeadingMd = contentMd.replace(/^#\s+[^\n]+\n+/, '')
    const html = markdownWithMediaToHtml(strippedHeadingMd || contentMd)

    const localPath = `pages/${pageId}.html`
    const fullHtmlPath = `${sourceId}/${localPath}`
    await fs.writeText(fullHtmlPath, html)
    pageHtmlMap.set(pageId, html)

    pages.push({
      id: pageId,
      sourceId,
      snapshotFolder: sourceId,
      parentId,
      title,
      slug: item.relPath.replace(/\.md$/i, ''),
      order: i,
      pageType: 'article',
      originalUrl: '',
      localPath,
    })

    if (progress > 0 || pageNote || planItems.length > 0) {
      pageNotesToSave.push({
        pageId,
        progress: Math.max(0, Math.min(100, progress)),
        note: pageNote,
        plan: planItems,
      })
    }
    for (const sn of stickyNotes) {
      stickyNotesToSave.push({ pageId, pageTitle: title, quote: sn.quote, content: sn.content })
    }
  }

  const manifestPath = `${sourceId}/manifest.json`
  await fs.writeText(manifestPath, JSON.stringify({ sourceId, sourceUrl: '', importedAt: now, pages }, null, 2))

  let existingKind = ''
  if (!isCopyMode) {
    const existingRows = await db.query<{ payload: string }>('SELECT payload FROM sources WHERE id = ?', [sourceId])
    if (existingRows.length) {
      try {
        const prev = JSON.parse(existingRows[0].payload) as Partial<SourceConfig>
        const k = String(prev.kind || '').trim()
        if (k && k.toLowerCase() !== 'file') existingKind = k
      } catch {
        // ignore malformed payload
      }
    }
  }
  const metaKind = String(sourceMeta?.source?.kind || '').trim()
  const rawIncomingKind =
    (metaKind && metaKind.toLowerCase() !== 'file' ? metaKind : '') ||
    String(
      parsedChapters.find(ch => {
        const k = String(ch.meta.source_kind || '').trim()
        return k.length > 0 && k.toLowerCase() !== 'file'
      })?.meta.source_kind || '',
    ).trim()
  const normalizedIncomingKind = rawIncomingKind ? normalizeSourceKind(rawIncomingKind) : ''
  const resolvedKind = existingKind || normalizedIncomingKind || 'notes'

  const sourceConfig: SourceConfig = {
    ...(sourceMeta?.source ? {
      homepage: str(sourceMeta.source.homepage),
      crawlPattern: str(sourceMeta.source.crawlPattern),
      sourceOrigin: sourceMeta.source.sourceOrigin || 'upload',
      enabled: sourceMeta.source.enabled !== false,
    } : {
      homepage: '',
      crawlPattern: '',
      sourceOrigin: 'upload' as const,
      enabled: true,
    }),
    id: sourceId,
    name: sourceName,
    description: sourceMeta?.source?.description || readmeInfo.description || `从离线知识包导入（${pages.length} 篇章节）`,
    kind: resolvedKind,
    imported: true,
    createdAt: sourceMeta?.source?.createdAt || now,
    updatedAt: now,
  }

  let notesImported = 0
  let subtitlesIndexed = 0

  await db.transaction(async (tx = db) => {
    let resolvedGroupId: string | null = null
    if (!isCopyMode && sourceMeta?.sourceGroup && safeId(str(sourceMeta.sourceGroup.id))) {
      const grp = sourceMeta.sourceGroup
      const gid = str(grp.id)
      await tx.run(
        `INSERT INTO source_groups(id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
        [
          gid,
          str(grp.name, '未命名分组'),
          Number(grp.sortOrder ?? grp.sort_order ?? 0),
          str(grp.createdAt ?? grp.created_at, now),
          str(grp.updatedAt ?? grp.updated_at, now),
        ],
      )
      resolvedGroupId = gid
    }

    const pinnedFlag = !isCopyMode && sourceMeta?.source?.pinned ? 1 : 0
    const pinnedAt = pinnedFlag ? str(sourceMeta?.source?.pinnedAt, now) : null

    // Keep the phone's own shelf state (group, pin, original created_at) when not specified by sourceMeta.
    await tx.run(
      `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
       VALUES (?, ?, 0, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         archived = 0,
         archived_at = NULL,
         group_id = COALESCE(excluded.group_id, sources.group_id),
         pinned = CASE WHEN excluded.pinned = 1 THEN 1 ELSE sources.pinned END,
         pinned_at = COALESCE(excluded.pinned_at, sources.pinned_at),
         updated_at = excluded.updated_at`,
      [sourceId, JSON.stringify(sourceConfig), resolvedGroupId, pinnedFlag, pinnedAt, sourceConfig.createdAt || now, now],
    )
    await tx.run('DELETE FROM imported_pages WHERE source_id = ?', [sourceId])
    await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ?', [sourceId])

    for (const page of pages) {
      await tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sourceId, page.id, page.parentId, page.title, page.slug, page.pageType, page.originalUrl, page.localPath || '', page.order, now],
      )
      const html = pageHtmlMap.get(page.id) || ''
      for (const tr of extractTrackPathsFromHtml(html)) {
        const vtt = vttTexts.get(tr.relPath)
        if (!vtt) continue
        const cues = parseVttClient(vtt)
        await tx.run(
          `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [sourceId, page.id, tr.relPath, tr.label, tr.srclang, JSON.stringify(cues), now],
        )
        subtitlesIndexed += cues.length
      }
    }

    if (sourceMeta) {
      // Lossless restore from structured source_meta.json
      if (sourceMeta.chapterOrder && typeof sourceMeta.chapterOrder.descending !== 'undefined') {
        await tx.run(
          'INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)',
          [`chapter-order:${sourceId}`, sourceMeta.chapterOrder.descending ? '1' : '0'],
        )
      }

      for (const e of Array.isArray(sourceMeta.chapterEdits) ? sourceMeta.chapterEdits : []) {
        const pid = str(e.id)
        if (!pid) continue
        const incomingBody = (e.body ?? null) as string | null
        const existingEdit = await tx
          .query<{ title: string; body: string | null; revision: number }>(
            'SELECT title, body, revision FROM chapter_edits WHERE source_id = ? AND id = ? LIMIT 1',
            [sourceId, pid],
          )
          .catch(() => [] as Array<{ title: string; body: string | null; revision: number }>)
        if (
          existingEdit.length &&
          existingEdit[0].body !== null &&
          existingEdit[0].body !== incomingBody
        ) {
          const prevBody = existingEdit[0].body
          await tx
            .run(
              `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                sourceId,
                pid,
                existingEdit[0].title || '未命名章节',
                prevBody,
                'lan_pull',
                Number(existingEdit[0].revision || 1),
                prevBody.length,
                now,
              ],
            )
            .catch(() => {})
        }
        await tx.run(
          `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_id, id) DO UPDATE SET
             title = excluded.title,
             parent_id = excluded.parent_id,
             body = excluded.body,
             deleted = excluded.deleted,
             deleted_at = excluded.deleted_at,
             revision = MAX(chapter_edits.revision, excluded.revision),
             sort_order = COALESCE(excluded.sort_order, chapter_edits.sort_order),
             explicit_parent = MAX(chapter_edits.explicit_parent, excluded.explicit_parent)`,
          [
            sourceId,
            pid,
            str(e.title, '未命名章节'),
            (e.parent_id ?? null) as string | null,
            incomingBody,
            e.deleted ? 1 : 0,
            (e.deleted_at ?? e.deletedAt ?? null) as string | null,
            Number(e.revision ?? 1),
            (e.sort_order ?? null) as number | null,
            e.explicit_parent || e.explicitParent ? 1 : 0,
          ],
        )
      }

      for (const h of Array.isArray(sourceMeta.chapterEditHistory) ? sourceMeta.chapterEditHistory : []) {
        const pid = str(h.page_id ?? h.pageId)
        if (!pid) continue
        const hBody = typeof h.body === 'string' ? h.body : ''
        const hTitle = str(h.title, '未命名章节')
        const hOrigin = str(h.origin, 'manual')
        const hRev = Number(h.revision ?? 1)
        const hCharCount = Number(h.char_count ?? h.charCount ?? hBody.length)
        const hCreated = str(h.created_at ?? h.createdAt, now)
        const dup = await tx
          .query<{ id: number }>(
            `SELECT id FROM chapter_edit_history
             WHERE source_id = ? AND page_id = ? AND created_at = ? AND origin = ? AND revision = ? LIMIT 1`,
            [sourceId, pid, hCreated, hOrigin, hRev],
          )
          .catch(() => [] as Array<{ id: number }>)
        if (dup.length) continue
        await tx
          .run(
            `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [sourceId, pid, hTitle, hBody, hOrigin, hRev, hCharCount, hCreated],
          )
          .catch(() => {})
      }

      for (const st of Array.isArray(sourceMeta.readingStates) ? sourceMeta.readingStates : []) {
        const pid = str(st.page_id ?? st.pageId)
        if (!pid) continue
        const rawPlan = st.plan_json !== undefined ? st.plan_json : st.plan
        const planJson = jsonText(rawPlan, '[]')
        await tx.run(
          `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(source_id, page_id) DO UPDATE SET
             note = CASE WHEN excluded.note != '' THEN excluded.note ELSE reading_states.note END,
             progress = MAX(reading_states.progress, excluded.progress),
             bookmarked = MAX(reading_states.bookmarked, excluded.bookmarked),
             review_flag = MAX(reading_states.review_flag, excluded.review_flag),
             plan_json = CASE WHEN excluded.plan_json != '[]' THEN excluded.plan_json ELSE reading_states.plan_json END,
             updated_at = excluded.updated_at`,
          [
            sourceId,
            pid,
            str(st.note),
            Number(st.progress ?? 0),
            st.bookmarked ? 1 : 0,
            st.review_flag ? 1 : 0,
            planJson,
            str(st.updated_at ?? st.updatedAt, now),
          ],
        )
      }

      for (const n of Array.isArray(sourceMeta.notes) ? sourceMeta.notes : []) {
        const rawId = str(n.id)
        const pid = str(n.page_id ?? n.pageId)
        if (!rawId || !pid) continue
        let noteId = isCopyMode ? `note-${shortHash(`${sourceId}:${rawId}`)}` : rawId
        const owner = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [noteId])
        if (owner.length && owner[0].source_id !== sourceId) {
          noteId = `note-${shortHash(`${sourceId}:${rawId}`)}`
          const owner2 = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [noteId])
          if (owner2.length && owner2[0].source_id !== sourceId) continue
        }
        const anchor = n.anchor !== undefined ? n.anchor : n.anchor_json
        const anchorJson = anchor !== null && anchor !== undefined && anchor !== '' ? jsonText(anchor, '') : null
        const tagsJson = jsonText(n.tags !== undefined ? n.tags : n.tags_json, '[]')
        const res = await tx.run(
          `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             page_id = excluded.page_id,
             page_title = excluded.page_title,
             quote = excluded.quote,
             content = excluded.content,
             anchor_json = excluded.anchor_json,
             color = excluded.color,
             style = excluded.style,
             tags_json = excluded.tags_json,
             cloze = excluded.cloze,
             updated_at = excluded.updated_at
           WHERE notes.source_id = excluded.source_id`,
          [
            noteId,
            sourceId,
            pid,
            str(n.page_title ?? n.pageTitle),
            str(n.quote),
            str(n.content),
            anchorJson,
            str(n.color, 'amber'),
            str(n.style, 'highlight'),
            tagsJson,
            n.cloze ? 1 : 0,
            str(n.created_at ?? n.createdAt, now),
            str(n.updated_at ?? n.updatedAt, now),
          ],
        )
        notesImported += res.changes > 0 ? 1 : 0
      }
    } else {
      // Legacy ZIP without source_meta.json: preserve parsed learning plan & notes.
      for (const st of pageNotesToSave) {
        const planJson = st.plan.length ? JSON.stringify(st.plan) : '[]'
        await tx.run(
          `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
           VALUES (?, ?, ?, ?, 0, 0, ?, ?)
           ON CONFLICT(source_id, page_id) DO UPDATE SET
             plan_json = CASE WHEN reading_states.plan_json = '[]' AND excluded.plan_json != '[]' THEN excluded.plan_json ELSE reading_states.plan_json END`,
          [sourceId, st.pageId, st.note, st.progress, planJson, now],
        )
      }

      for (let idx = 0; idx < stickyNotesToSave.length; idx++) {
        const sn = stickyNotesToSave[idx]
        const noteId = `note-${shortHash(`${sourceId}:${sn.pageId}:${idx}:${sn.quote}`)}`
        const color: NoteColor = 'amber'
        const style: NoteStyle = 'highlight'
        const res = await tx.run(
          `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, '[]', 0, ?, ?)
           ON CONFLICT(id) DO NOTHING`,
          [noteId, sourceId, sn.pageId, sn.pageTitle, sn.quote, sn.content, color, style, now, now],
        )
        notesImported += res.changes > 0 ? 1 : 0
      }
    }

    // Rebuild the source's index from what is actually stored, so removed chapters drop out
    // and the phone's newer notes (kept above) are what search finds.
    await reindexSource(tx, fs, sourceId, now)
    if (receipt) {
      const summary = { format: 'offline-package', sourceId, sourceName, pagesImported: pages.length, assetsImported, notesImported, subtitlesIndexed }
      await tx.run(
        'INSERT INTO lan_receipts VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET source=excluded.source, summary=excluded.summary',
        [receipt, sourceId, JSON.stringify(summary)],
      )
    }
  })

  return {
    format: 'offline-package',
    sourceId,
    sourceName,
    pagesImported: pages.length,
    assetsImported,
    notesImported,
    subtitlesIndexed,
  }
}

/**
 * Mirror `<sourceId>/manifest.json` pages into `imported_pages` when a manifest-backed source
 * (e.g. crawled books like `d2l-zh`) has empty or incomplete `imported_pages` rows in SQLite.
 * Returns the number of newly mirrored pages.
 */
export async function syncManifestToImportedPages(
  db: SqlExecutor,
  fs: FileStore,
  sourceId: string,
  now = new Date().toISOString(),
): Promise<number> {
  const sid = safeId(sourceId)
  if (!sid) return 0
  const raw = await fs.readText(`${sid}/manifest.json`)
  if (!raw) return 0
  let pages: BackupRow[]
  try {
    const manifest = JSON.parse(raw) as { pages?: BackupRow[] }
    if (!Array.isArray(manifest?.pages) || !manifest.pages.length) return 0
    pages = manifest.pages
  } catch {
    return 0
  }

  const existingRows = await db
    .query<{ id: string }>('SELECT id FROM imported_pages WHERE source_id = ?', [sid])
    .catch(() => [] as Array<{ id: string }>)
  const existingIds = new Set(existingRows.map(r => r.id))

  let inserted = 0
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]
    if (!p || typeof p !== 'object') continue
    const pid = str(p.id).trim()
    if (!pid || existingIds.has(pid)) continue
    existingIds.add(pid)
    await db.run(
      `INSERT OR IGNORE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sid,
        pid,
        (p.parent_id ?? p.parentId ?? null) as string | null,
        str(p.title, '未命名章节'),
        str(p.slug),
        str(p.page_type ?? p.pageType, 'article'),
        str(p.original_url ?? p.originalUrl),
        str(p.local_path ?? p.localPath),
        Number(p.order ?? p.catalog_order ?? i),
        str(p.updated_at ?? p.updatedAt, now),
      ],
    )
    inserted++
  }
  return inserted
}

/**
 * Import a single source's lossless metadata bundle (from `GET /lan/sources/<id>/meta`) directly into SQLite
 * without loading any ZIP or base64 media into WebView JS heap.
 * Caller should follow up with `syncMissingLanMedia(sourceId)` + `reindexSources([sourceId])`.
 */
export async function importSingleSourceMeta(
  meta: SingleSourceMetaPayload,
  db: SqlExecutor,
  fs: FileStore,
  options?: { skipReindex?: boolean },
): Promise<ZipImportSummary> {
  if (!meta || typeof meta !== 'object' || !meta.source || typeof meta.source !== 'object') {
    throw new Error('无效的单源元数据包')
  }
  const sourceId = safeId(meta.sourceId || meta.source.id)
  if (!sourceId) {
    throw new Error('无效的资料源 ID')
  }
  const now = new Date().toISOString()
  const rawSrc = meta.source
  const sourceName = str(rawSrc.name, sourceId)
  const cleanSource: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rawSrc)) {
    if (
      k === 'imported' || k === 'archivedAt' || k === 'archived_at' ||
      k === 'diskBytes' || k === 'retentionDays' ||
      k === 'groupId' || k === 'group_id' ||
      k === 'pinned' || k === 'pinnedAt' || k === 'pinned_at'
    ) {
      continue
    }
    cleanSource[k] = v
  }
  cleanSource.id = sourceId
  cleanSource.name = sourceName
  if (!cleanSource.kind || String(cleanSource.kind).toLowerCase() === 'file') {
    cleanSource.kind = 'notes'
  }

  let pagesImported = 0
  let notesImported = 0
  let subtitlesIndexed = 0

  await db.transaction(async (tx = db) => {
    let resolvedGroupId: string | null = null
    if (meta.sourceGroup && safeId(str(meta.sourceGroup.id))) {
      const grp = meta.sourceGroup
      const gid = str(grp.id)
      await tx.run(
        `INSERT INTO source_groups(id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
        [
          gid,
          str(grp.name, '未命名分组'),
          Number(grp.sortOrder ?? grp.sort_order ?? 0),
          str(grp.createdAt ?? grp.created_at, now),
          str(grp.updatedAt ?? grp.updated_at, now),
        ],
      )
      resolvedGroupId = gid
    }

    const pinned = rawSrc.pinned ? 1 : 0
    const pinnedAt = pinned ? str(rawSrc.pinnedAt, now) : null
    const archived = rawSrc.archived || Boolean(rawSrc.archivedAt) ? 1 : 0
    const archivedAt = archived ? str(rawSrc.archivedAt, now) : null

    await tx.run(
      `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         archived = excluded.archived,
         archived_at = excluded.archived_at,
         group_id = COALESCE(excluded.group_id, sources.group_id),
         pinned = MAX(sources.pinned, excluded.pinned),
         pinned_at = CASE WHEN sources.pinned = 1 AND excluded.pinned = 0 THEN sources.pinned_at ELSE COALESCE(excluded.pinned_at, sources.pinned_at) END,
         updated_at = excluded.updated_at`,
      [
        sourceId,
        JSON.stringify(cleanSource),
        archived,
        archivedAt,
        resolvedGroupId,
        pinned,
        pinnedAt,
        str(rawSrc.createdAt, now),
        str(rawSrc.updatedAt, now),
      ],
    )

    await tx.run('DELETE FROM imported_pages WHERE source_id = ?', [sourceId])
    const pageKeys = new Set<string>()
    for (let i = 0; i < (Array.isArray(meta.importedPages) ? meta.importedPages.length : 0); i++) {
      const p = meta.importedPages![i]
      const pid = str(p.id)
      if (!pid) continue
      if (p.status && !['succeeded', 'completed'].includes(str(p.status))) continue
      await tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sourceId,
          pid,
          (p.parent_id ?? p.parentId ?? null) as string | null,
          str(p.title, '未命名章节'),
          str(p.slug),
          str(p.page_type ?? p.pageType, 'article'),
          str(p.original_url ?? p.originalUrl),
          str(p.local_path ?? p.localPath),
          Number(p.order ?? p.catalog_order ?? i),
          str(p.updated_at ?? p.updatedAt, now),
        ],
      )
      pageKeys.add(pid)
    }

    for (const e of Array.isArray(meta.chapterEdits) ? meta.chapterEdits : []) {
      const pid = str(e.id)
      if (!pid) continue
      if (e.deleted) pageKeys.delete(pid)
      else pageKeys.add(pid)
      const incomingBody = (e.body ?? null) as string | null
      const existingEdit = await tx
        .query<{ title: string; body: string | null; revision: number }>(
          'SELECT title, body, revision FROM chapter_edits WHERE source_id = ? AND id = ? LIMIT 1',
          [sourceId, pid],
        )
        .catch(() => [] as Array<{ title: string; body: string | null; revision: number }>)
      if (
        existingEdit.length &&
        existingEdit[0].body !== null &&
        existingEdit[0].body !== incomingBody
      ) {
        const prevBody = existingEdit[0].body
        await tx
          .run(
            `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              sourceId,
              pid,
              existingEdit[0].title || '未命名章节',
              prevBody,
              'lan_pull',
              Number(existingEdit[0].revision || 1),
              prevBody.length,
              now,
            ],
          )
          .catch(() => {})
      }
      await tx.run(
        `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, id) DO UPDATE SET
           title = excluded.title,
           parent_id = excluded.parent_id,
           body = excluded.body,
           deleted = excluded.deleted,
           deleted_at = excluded.deleted_at,
           revision = MAX(chapter_edits.revision, excluded.revision),
           sort_order = COALESCE(excluded.sort_order, chapter_edits.sort_order),
           explicit_parent = MAX(chapter_edits.explicit_parent, excluded.explicit_parent)`,
        [
          sourceId,
          pid,
          str(e.title, '未命名章节'),
          (e.parent_id ?? null) as string | null,
          incomingBody,
          e.deleted ? 1 : 0,
          (e.deleted_at ?? e.deletedAt ?? null) as string | null,
          Number(e.revision ?? 1),
          (e.sort_order ?? null) as number | null,
          e.explicit_parent || e.explicitParent ? 1 : 0,
        ],
      )
    }
    pagesImported = pageKeys.size

    for (const h of Array.isArray(meta.chapterEditHistory) ? meta.chapterEditHistory : []) {
      const pid = str(h.page_id ?? h.pageId)
      if (!pid) continue
      const hBody = typeof h.body === 'string' ? h.body : ''
      const hTitle = str(h.title, '未命名章节')
      const hOrigin = str(h.origin, 'manual')
      const hRev = Number(h.revision ?? 1)
      const hCharCount = Number(h.char_count ?? h.charCount ?? hBody.length)
      const hCreated = str(h.created_at ?? h.createdAt, now)
      const dup = await tx
        .query<{ id: number }>(
          `SELECT id FROM chapter_edit_history
           WHERE source_id = ? AND page_id = ? AND created_at = ? AND origin = ? AND revision = ? LIMIT 1`,
          [sourceId, pid, hCreated, hOrigin, hRev],
        )
        .catch(() => [] as Array<{ id: number }>)
      if (dup.length) continue
      await tx
        .run(
          `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [sourceId, pid, hTitle, hBody, hOrigin, hRev, hCharCount, hCreated],
        )
        .catch(() => {})
    }

    if (meta.chapterOrder && typeof meta.chapterOrder.descending !== 'undefined') {
      await tx.run(
        'INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)',
        [`chapter-order:${sourceId}`, meta.chapterOrder.descending ? '1' : '0'],
      )
    }

    for (const st of Array.isArray(meta.readingStates) ? meta.readingStates : []) {
      const pid = str(st.page_id ?? st.pageId)
      if (!pid) continue
      const rawPlan = st.plan_json !== undefined ? st.plan_json : st.plan
      await tx.run(
        `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, page_id) DO UPDATE SET
           note = CASE WHEN excluded.note != '' THEN excluded.note ELSE reading_states.note END,
           progress = MAX(reading_states.progress, excluded.progress),
           bookmarked = MAX(reading_states.bookmarked, excluded.bookmarked),
           review_flag = MAX(reading_states.review_flag, excluded.review_flag),
           plan_json = CASE WHEN excluded.plan_json != '[]' THEN excluded.plan_json ELSE reading_states.plan_json END,
           updated_at = MAX(reading_states.updated_at, excluded.updated_at)`,
        [
          sourceId,
          pid,
          str(st.note),
          Number(st.progress ?? 0),
          st.bookmarked ? 1 : 0,
          st.review_flag ? 1 : 0,
          jsonText(rawPlan, '[]'),
          str(st.updated_at ?? st.updatedAt, now),
        ],
      )
    }

    for (const n of Array.isArray(meta.notes) ? meta.notes : []) {
      const rawId = str(n.id)
      const pid = str(n.page_id ?? n.pageId)
      if (!rawId || !pid) continue
      let nid = rawId
      const owner = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [nid])
      if (owner.length && owner[0].source_id !== sourceId) {
        nid = `note-${shortHash(`${sourceId}:${rawId}`)}`
        const owner2 = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [nid])
        if (owner2.length && owner2[0].source_id !== sourceId) continue
      }
      const anchor = n.anchor !== undefined ? n.anchor : n.anchor_json
      const anchorJson = anchor !== null && anchor !== undefined && anchor !== '' ? jsonText(anchor, '') : null
      const tagsJson = jsonText(n.tags !== undefined ? n.tags : n.tags_json, '[]')
      await tx.run(
        `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           page_id = excluded.page_id,
           page_title = excluded.page_title,
           quote = excluded.quote,
           content = excluded.content,
           anchor_json = excluded.anchor_json,
           color = excluded.color,
           style = excluded.style,
           tags_json = excluded.tags_json,
           cloze = excluded.cloze,
           updated_at = excluded.updated_at
         WHERE notes.source_id = excluded.source_id`,
        [
          nid,
          sourceId,
          pid,
          str(n.page_title ?? n.pageTitle),
          str(n.quote),
          str(n.content),
          anchorJson,
          str(n.color, 'amber'),
          str(n.style, 'highlight'),
          tagsJson,
          n.cloze ? 1 : 0,
          str(n.created_at ?? n.createdAt, now),
          str(n.updated_at ?? n.updatedAt, now),
        ],
      )
      notesImported++
    }

    await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ?', [sourceId])
    for (const sub of Array.isArray(meta.chapterSubtitles) ? meta.chapterSubtitles : []) {
      const pid = str(sub.page_id ?? sub.pageId)
      const rel = sanitizeZipPath(str(sub.rel_path ?? sub.relPath))
      if (!pid || !rel) continue
      const cuesJson = jsonText(sub.cues_json ?? sub.cues, '[]')
      await tx.run(
        `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sourceId, pid, rel, str(sub.label, '字幕'), str(sub.srclang, 'zh'), cuesJson, str(sub.updated_at ?? sub.updatedAt, now)],
      )
      subtitlesIndexed++
    }

    if (!options?.skipReindex) {
      await syncManifestToImportedPages(tx, fs, sourceId, now)
      await reindexSource(tx, fs, sourceId, now)
    }
  })

  return {
    format: 'single-source-meta',
    sourceId,
    sourceName,
    pagesImported,
    assetsImported: 0,
    notesImported,
    subtitlesIndexed,
  }
}

type BackupRow = Record<string, unknown>

function str(value: unknown, fallback = ''): string {
  return value === null || value === undefined ? fallback : String(value)
}

/** Desktop columns hold JSON as text (`tags`, `anchor`); older dumps may carry parsed values. */
function jsonText(value: unknown, fallback: string): string {
  if (value === null || value === undefined || value === '') return fallback
  return typeof value === 'string' ? value : JSON.stringify(value)
}

async function importBackupZip(
  cleanEntries: Map<string, Uint8Array>,
  db: SqlExecutor,
  fs: FileStore,
): Promise<ZipImportSummary> {
  const now = new Date().toISOString()
  let payload: {
    sources?: Array<SourceConfig & { archivedAt?: string }>
    sourceGroups?: BackupRow[]
    chapterSubtitles?: BackupRow[]
    importedPages?: BackupRow[]
    chapterEdits?: BackupRow[]
    chapterEditHistory?: BackupRow[]
    media?: BackupRow[]
    notes?: BackupRow[]
    chapterOrders?: BackupRow[]
    readingStates?: BackupRow[]
    vocabulary?: BackupRow[]
    reviewSchedules?: BackupRow[]
  }
  try {
    payload = JSON.parse(strFromU8(cleanEntries.get('backup.json')!))
  } catch {
    throw new Error('备份包中的 backup.json 格式无效')
  }
  const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : [])
  if (!payload || !['sources', 'notes', 'readingStates', 'archivedSources', 'chapterEdits', 'chapterEditHistory', 'media', 'vocabulary', 'sourceGroups'].some(k => Array.isArray(Reflect.get(payload, k)))) {
    throw new Error('备份文件格式无效')
  }
  for (const key of ['sources', 'archivedSources', 'notes', 'chapterOrders', 'readingStates', 'chapterEdits', 'chapterEditHistory', 'media', 'sourceGroups',
    'importedPages', 'chapterSubtitles', 'vocabulary', 'reviewSchedules']) {
    if (key in payload && !Array.isArray(Reflect.get(payload, key))) throw new Error('备份数据表格式无效')
  }
  const inventory = cleanEntries.get('backup_meta.json')
  if (inventory) {
    const meta = JSON.parse(strFromU8(inventory))
    const content = [...cleanEntries].filter(([path]) => path.startsWith('content/'))
    if ((meta.contentFiles != null && meta.contentFiles !== content.length) ||
        (meta.contentBytes != null && meta.contentBytes !== content.reduce((sum, [, bytes]) => sum + bytes.length, 0))) {
      throw new Error('备份文件数量或大小不符')
    }
  }
  const archived = (payload as { archivedSources?: SourceConfig[] }).archivedSources ?? []
  const rawSources = list([...(payload.sources ?? []), ...archived.map(s => ({ ...s, archived: true }))] as Array<SourceConfig & { archivedAt?: string; archived?: boolean | number; payload?: string }>)
  const sources: Array<SourceConfig & { archivedAt?: string; archived?: boolean | number }> = []
  for (const item of rawSources) {
    let resolved: (SourceConfig & { archivedAt?: string; archived?: boolean | number }) | null = item
    if (item && typeof item.payload === 'string') {
      try {
        const parsed = JSON.parse(item.payload) as SourceConfig
        resolved = {
          ...parsed,
          groupId: (item as unknown as { group_id?: string | null }).group_id ?? parsed.groupId ?? null,
          pinned: Boolean((item as unknown as { pinned?: number }).pinned ?? parsed.pinned),
          pinnedAt: (item as unknown as { pinned_at?: string | null }).pinned_at ?? parsed.pinnedAt ?? null,
          archived: Boolean(item.archived),
          archivedAt: (item as unknown as { archived_at?: string | null }).archived_at ?? item.archivedAt ?? undefined,
        }
      } catch {
        resolved = null
      }
    }
    if (!resolved || !safeId(resolved.id)) throw new Error('备份中的资料源无效')
    sources.push(resolved)
  }
  const sourceIds = new Set(sources.map(s => s.id))
  if (sourceIds.size !== sources.length) throw new Error('备份中的资料源重复')

  // Map historical/custom disk folder names (e.g., `d2l` -> `d2l-zh` or `source.folder`) onto target sourceId
  const folderToSourceId = new Map<string, string>()
  for (const s of sources) {
    folderToSourceId.set(s.id, s.id)
    const rawFolder = str((s as unknown as { folder?: string }).folder).trim()
    if (rawFolder && safeId(rawFolder) && !sourceIds.has(rawFolder)) {
      folderToSourceId.set(rawFolder, s.id)
    }
    if (s.id === 'd2l-zh' && !sourceIds.has('d2l')) {
      folderToSourceId.set('d2l', 'd2l-zh')
    }
  }

  let assetsImported = 0
  for (const [relPath, bytes] of cleanEntries.entries()) {
    if (!relPath.startsWith('content/')) continue
    const path = relPath.slice('content/'.length)
    const slashIdx = path.indexOf('/')
    if (slashIdx <= 0) continue
    const top = path.slice(0, slashIdx)
    const rest = path.slice(slashIdx + 1)
    if (!rest) continue
    if (top === '_media') {
      await fs.writeBytes(path, bytes)
      assetsImported++
      continue
    }
    const targetSourceId = folderToSourceId.get(top)
    if (!targetSourceId) continue
    await fs.writeBytes(`${targetSourceId}/${rest}`, bytes)
    assetsImported++
  }

  // Sources published from a manifest (e.g. crawled books) have no imported_pages rows on the
  // desktop; the manifest is the catalog there, so mirror it into imported_pages here.
  const manifestPages = new Map<string, BackupRow[]>()
  for (const s of sources) {
    const raw = await fs.readText(`${s.id}/manifest.json`)
    if (!raw) continue
    try {
      const manifest = JSON.parse(raw) as { pages?: BackupRow[] }
      if (Array.isArray(manifest.pages) && manifest.pages.length) manifestPages.set(s.id, manifest.pages)
    } catch {
      // A broken manifest falls back to the imported_pages rows from backup.json.
    }
  }

  const restoredPages = new Set<string>()
  let notesImported = 0

  await db.transaction(async (tx = db) => {
    for (const g of list(payload.sourceGroups)) {
      if (!safeId(str(g.id))) continue
      await tx.run(
        `INSERT OR REPLACE INTO source_groups(id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
        [str(g.id), str(g.name, '未命名分组'), Number(g.sortOrder ?? g.sort_order ?? 0), str(g.createdAt ?? g.created_at, now), str(g.updatedAt ?? g.updated_at, now)],
      )
    }
    for (const s of sources) {
      const archivedFlag = s.archived || Boolean(s.archivedAt) ? 1 : 0
      await tx.run(
        `INSERT OR REPLACE INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [s.id, JSON.stringify(s), archivedFlag, archivedFlag ? (s.archivedAt ?? now) : null, s.groupId ?? null, s.pinned ? 1 : 0, s.pinnedAt ?? null, s.createdAt || now, s.updatedAt || now],
      )
      await tx.run('DELETE FROM imported_pages WHERE source_id = ?', [s.id])
    }

    const insertPage = (sid: string, p: BackupRow, order: number) =>
      tx.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sid,
          str(p.id),
          (p.parent_id ?? p.parentId ?? null) as string | null,
          str(p.title, '未命名章节'),
          str(p.slug),
          str(p.page_type ?? p.pageType, 'article'),
          str(p.original_url ?? p.originalUrl),
          str(p.local_path ?? p.localPath),
          Number(p.order ?? p.catalog_order ?? order),
          now,
        ],
      )

    for (const [sid, mPages] of manifestPages) {
      for (let i = 0; i < mPages.length; i++) {
        if (!str(mPages[i].id)) continue
        await insertPage(sid, mPages[i], i)
        restoredPages.add(JSON.stringify([sid, str(mPages[i].id)]))
      }
    }
    for (const p of list(payload.importedPages)) {
      const sid = str(p.source_id)
      if (!sourceIds.has(sid) || manifestPages.has(sid) || !str(p.id)) continue
      if (p.status && !['succeeded', 'completed'].includes(str(p.status))) continue
      await insertPage(sid, p, restoredPages.size)
      restoredPages.add(JSON.stringify([sid, str(p.id)]))
    }

    for (const e of list(payload.chapterEdits)) {
      const sid = str(e.source_id)
      if (!sourceIds.has(sid) || !str(e.id)) continue
      const key = JSON.stringify([sid, str(e.id)])
      if (e.deleted) restoredPages.delete(key)
      else restoredPages.add(key)
      await tx.run(
        `INSERT OR REPLACE INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, str(e.id), str(e.title, '未命名章节'), (e.parent_id ?? null) as string | null, (e.body ?? null) as string | null,
          e.deleted ? 1 : 0, (e.deleted_at ?? null) as string | null, Number(e.revision ?? 1), (e.sort_order ?? null) as number | null, e.explicit_parent ? 1 : 0],
      )
    }

    for (const h of list(payload.chapterEditHistory)) {
      const sid = str(h.source_id ?? h.sourceId)
      const pid = str(h.page_id ?? h.pageId)
      if (!sourceIds.has(sid) || !pid) continue
      const hBody = typeof h.body === 'string' ? h.body : ''
      const hTitle = str(h.title, '未命名章节')
      const hOrigin = str(h.origin, 'manual')
      const hRev = Number(h.revision ?? 0)
      const hCharCount = Number(h.char_count ?? h.charCount ?? hBody.length)
      const hCreated = str(h.created_at ?? h.createdAt, now)
      const dup = await tx.query<{ id: number }>(
        `SELECT id FROM chapter_edit_history
         WHERE source_id = ? AND page_id = ? AND created_at = ? AND origin = ? AND revision = ? LIMIT 1`,
        [sid, pid, hCreated, hOrigin, hRev],
      )
      if (dup.length) continue
      await tx.run(
        `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, pid, hTitle, hBody, hOrigin, hRev, hCharCount, hCreated],
      )
    }

    for (const m of list(payload.media)) {
      const mid = str(m.id)
      const localPath = sanitizeZipPath(str(m.local_path ?? m.localPath))
      if (!mid || !localPath) continue
      await tx.run(
        `INSERT OR REPLACE INTO media(id, filename, content_type, local_path, size, checksum, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          mid,
          str(m.filename, localPath.split('/').pop() || mid),
          str(m.content_type ?? m.contentType, 'application/octet-stream'),
          localPath,
          Number(m.size ?? 0),
          str(m.checksum),
          str(m.created_at ?? m.createdAt, now),
        ],
      )
    }

    for (const pref of list(payload.chapterOrders)) {
      const sid = str(pref.source_id)
      const rawDesc = pref.descending
      if (sourceIds.has(sid) && (rawDesc === 0 || rawDesc === 1 || typeof rawDesc === 'boolean')) {
        await tx.run('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)', ['chapter-order:' + sid, rawDesc ? '1' : '0'])
      }
    }
    for (const st of list(payload.readingStates)) {
      const sid = str(st.source_id)
      if (!sourceIds.has(sid) || !str(st.page_id)) continue
      await tx.run(
        `INSERT OR REPLACE INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, str(st.page_id), str(st.note), Number(st.progress || 0), st.bookmarked ? 1 : 0, st.review_flag ? 1 : 0, jsonText(st.plan_json, '[]'), now],
      )
    }

    for (const row of list(payload.chapterSubtitles)) {
      const sid = str(row.source_id)
      const rel = sanitizeZipPath(str(row.rel_path))
      if (!sourceIds.has(sid) || !str(row.page_id) || !rel) continue
      await tx.run(
        'INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [sid, str(row.page_id), rel, str(row.label, '字幕'), str(row.srclang, 'zh'), jsonText(row.cues_json, '[]'), now],
      )
    }
    for (const n of list(payload.notes)) {
      const sid = str(n.source_id)
      if (!sourceIds.has(sid) || !str(n.id) || !str(n.page_id)) continue
      const anchor = n.anchor ?? n.anchor_json
      await tx.run(
        `INSERT OR REPLACE INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [str(n.id), sid, str(n.page_id), str(n.page_title), str(n.quote), str(n.content),
          anchor ? jsonText(anchor, '') : null, str(n.color, 'amber'), str(n.style, 'highlight'),
          jsonText(n.tags ?? n.tags_json, '[]'), n.cloze ? 1 : 0, str(n.created_at, now), str(n.updated_at, now)],
      )
      notesImported++
    }

    for (const v of list(payload.vocabulary)) {
      if (!str(v.id) || !str(v.word)) continue
      await tx.run(
        `INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, lemma, lemma_hint, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(word_lower) DO UPDATE SET
           phonetic = excluded.phonetic, meanings_json = excluded.meanings_json, tags_json = excluded.tags_json,
           note = excluded.note, context_snippet = excluded.context_snippet, mastered = excluded.mastered, updated_at = excluded.updated_at`,
        [str(v.id), str(v.word), str(v.word_lower, str(v.word).toLowerCase()), str(v.phonetic), jsonText(v.meanings_json, '[]'),
          jsonText(v.tags_json, '[]'), (v.lemma ?? null) as string | null, (v.lemma_hint ?? null) as string | null,
          (v.source_id ?? null) as string | null, (v.page_id ?? null) as string | null, str(v.page_title), str(v.context_snippet),
          str(v.note), Number(v.lookup_count ?? 1), v.mastered ? 1 : 0, str(v.created_at, now), str(v.updated_at, now)],
      )
    }

    for (const r of list(payload.reviewSchedules)) {
      const itemType = str(r.item_type ?? r.itemType)
      const itemId = str(r.item_id ?? r.itemId)
      if (!itemType || !itemId) continue
      let rsSourceId = str(r.source_id ?? r.sourceId).trim()
      if (!rsSourceId) {
        if (itemType === 'chapter' && itemId.includes(':')) {
          rsSourceId = itemId.slice(0, itemId.indexOf(':'))
        } else if (itemType === 'cloze') {
          const nrow = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [itemId])
          rsSourceId = nrow[0]?.source_id || ''
        } else if (itemType === 'vocab') {
          const vrow = await tx.query<{ source_id: string | null }>('SELECT source_id FROM vocabulary WHERE id = ? LIMIT 1', [itemId])
          rsSourceId = vrow[0]?.source_id || ''
        }
      }
      await tx.run(
        `INSERT OR REPLACE INTO review_schedules(item_type, item_id, source_id, interval_days, ease_factor, reps, lapses, due_at, last_reviewed_at, last_rating, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [itemType, itemId, rsSourceId, Number(r.interval_days ?? 0), Number(r.ease_factor ?? 2.5), Number(r.reps ?? 0),
          Number(r.lapses ?? 0), str(r.due_at, now), (r.last_reviewed_at ?? null) as string | null, (r.last_rating ?? null) as string | null, str(r.updated_at, now)],
      )
    }

    for (const s of sources) await reindexSource(tx, fs, s.id, now)
  })

  const firstSource = sources[0]
  return {
    format: 'backup-zip',
    sourceId: firstSource?.id || '',
    sourceName: sources.length > 1 ? `${firstSource.name} 等 ${sources.length} 个资料源` : firstSource?.name || '备份知识库',
    pagesImported: restoredPages.size,
    assetsImported,
    notesImported,
    subtitlesIndexed: 0,
  }
}
