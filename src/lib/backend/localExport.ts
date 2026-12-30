import { zipSync, strToU8, type Zippable } from 'fflate'
import { loadChapterHtml } from './searchIndex'
import type { FileStore, SqlExecutor } from './types'
import type { ContentPage, SelectionNote, SourceConfig } from '../../types/library'

/** Bound in-memory ZIP export size on Android WebView to avoid OOM crashes on huge video sources. */
export const MAX_LOCAL_ZIP_EXPORT_BYTES = 180 * 1024 * 1024

const PRECOMPRESSED_EXT_RE = /\.(?:mp4|webm|m4v|mov|mkv|mp3|m4a|ogg|aac|jpg|jpeg|png|webp|gif|zip|gz|br|pdf)$/i

function sanitizeExportAssetRel(rel: string): string | null {
  const cleaned = rel.split('#')[0].split('?')[0].replace(/\\/g, '/').replace(/^\/+/, '').trim()
  if (!cleaned || !cleaned.startsWith('assets/')) return null
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.some(p => p === '..' || p === '.')) return null
  return parts.join('/')
}

export interface LocalExportPayload {
  filename: string
  mime: string
  text?: string
  bytes?: Uint8Array
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function sanitizeFilename(name: string, fallback: string): string {
  const cleaned = (name || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  return cleaned || fallback
}

function decodeHtmlEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
}

function extractPersonalMarkdownSource(html: string): string | null {
  const openTagRe = /<div\b([^>]*\bclass\s*=\s*(?:"[^"]*\bpersonal-markdown\b[^"]*"|'[^']*\bpersonal-markdown\b[^']*')[^>]*)>/i
  const match = openTagRe.exec(html)
  if (!match) return null
  const attrs = match[1]
  const dm = /\bdata-markdown\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs)
  if (!dm) return null
  const raw = dm[1] ?? dm[2] ?? ''
  return decodeHtmlEntities(raw).replace(/\r\n?/g, '\n').trim()
}

/** Lightweight HTML-to-Markdown conversion that preserves native personal-markdown, headings, code blocks, lists, media, and links. */
export function htmlToSimpleMarkdown(html: string): string {
  if (!html) return ''
  const nativeMarkdown = extractPersonalMarkdownSource(html)
  if (nativeMarkdown !== null) {
    return nativeMarkdown
  }
  let out = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[\s\S]*?<\/style>/gi, '')

  // Preserve <figure class="rich-drawio"> blocks as :::drawio{...}::: directives for lossless round-trip
  const drawioBlocks: string[] = []
  out = out.replace(/<figure\b([^>]*\bclass\s*=\s*["'][^"']*\brich-drawio\b[^"']*["'][^>]*)>([\s\S]*?)<\/figure>/gi, (_m, figAttrs: string, innerHtml: string) => {
    const readAttr = (name: string) => {
      const m = figAttrs.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
      return decodeHtmlEntities((m?.[1] ?? m?.[2] ?? '').trim())
    }
    const dId = readAttr('data-drawio-id')
    const capMatch = innerHtml.match(/<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i)
    const dTitle = (readAttr('data-drawio-title') || (capMatch ? decodeHtmlEntities(capMatch[1].replace(/<[^>]+>/g, '').trim()) : '') || '架构图').replace(/"/g, "'")
    const dSrc = readAttr('data-drawio-raw-src') || readAttr('data-drawio-src')
    const imgSrc = innerHtml.match(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || ''
    const dSvg = readAttr('data-drawio-raw-svg') || readAttr('data-drawio-svg') || decodeHtmlEntities(imgSrc)
    const dPages = readAttr('data-drawio-pages') || '1'
    const dPageSvgs = readAttr('data-drawio-raw-page-svgs') || readAttr('data-drawio-page-svgs')
    const dPageNames = readAttr('data-drawio-page-names').replace(/"/g, "'")
    const dPageIds = readAttr('data-drawio-page-ids').replace(/"/g, "'")
    const dNeedsRender = readAttr('data-drawio-needs-render') === '1'

    if (!dSrc && !dSvg) return ''
    const parts: string[] = []
    if (dId) parts.push(`id="${dId}"`)
    parts.push(`title="${dTitle}"`)
    if (dSrc) parts.push(`src="${dSrc}"`)
    if (dSvg) parts.push(`svg="${dSvg}"`)
    if (dPages && dPages !== '1') parts.push(`pages="${dPages}"`)
    if (dPageSvgs) parts.push(`pageSvgs="${dPageSvgs}"`)
    if (dPageNames) parts.push(`pageNames="${dPageNames}"`)
    if (dPageIds) parts.push(`pageIds="${dPageIds}"`)
    if (dNeedsRender) parts.push('needsRender="1"')
    const fallbackImg = dSvg ? `![${dTitle}](${dSvg})` : ''
    const idx = drawioBlocks.length
    drawioBlocks.push(`:::drawio{${parts.join(' ')}}\n${fallbackImg}\n:::`)
    return `\n\n__LL_EXP_DRAWIO_${idx}__\n\n`
  })

  // Preserve <video> / <audio> blocks verbatim so ZIP re-import retains media & subtitles
  const mediaBlocks: string[] = []
  out = out.replace(/<(video|audio)\b[\s\S]*?<\/\1>/gi, m => {
    const idx = mediaBlocks.length
    mediaBlocks.push(m)
    return `\n\n__LL_EXP_MEDIA_${idx}__\n\n`
  })

  // Fenced code blocks
  out = out.replace(/<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi, (_m, attrs, code) => {
    const langMatch = String(attrs || '').match(/language-([a-zA-Z0-9_+-]+)/)
    const lang = langMatch?.[1] || ''
    return `\n\n\`\`\`${lang}\n${decodeHtmlEntities(code.replace(/<[^>]+>/g, ''))}\n\`\`\`\n\n`
  })

  // Headings
  for (let level = 1; level <= 6; level++) {
    const re = new RegExp(`<h${level}\\b[^>]*>([\\s\\S]*?)<\\/h${level}>`, 'gi')
    out = out.replace(re, (_m, inner) => `\n\n${'#'.repeat(level)} ${decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').trim())}\n\n`)
  }

  // Images
  out = out.replace(/<img\b([^>]*)\/?>/gi, (_m, attrs) => {
    const src = String(attrs).match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1] || ''
    const alt = String(attrs).match(/\balt\s*=\s*["']([^"']*)["']/i)?.[1] || ''
    return src ? `![${decodeHtmlEntities(alt)}](${src})` : ''
  })

  // Links
  out = out.replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, text) => {
    const label = decodeHtmlEntities(text.replace(/<[^>]+>/g, '').trim())
    return label ? `[${label}](${href})` : href
  })

  // Inline formatting
  out = out
    .replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, '**$1**')
    .replace(/<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi, '*$1*')
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<br\s*\/?>/gi, '\n')

  // Lists & blockquotes & paragraphs
  out = out
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').trim())}`)
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner) => {
      const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '').trim())
      return '\n\n' + text.split('\n').map(l => `> ${l}`).join('\n') + '\n\n'
    })
    .replace(/<\/(?:p|div|section|article|tr|ul|ol)>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')

  out = decodeHtmlEntities(out).replace(/\n{3,}/g, '\n\n').trim()

  for (let i = 0; i < drawioBlocks.length; i++) {
    out = out.replace(`__LL_EXP_DRAWIO_${i}__`, () => drawioBlocks[i])
  }
  for (let i = 0; i < mediaBlocks.length; i++) {
    out = out.replace(`__LL_EXP_MEDIA_${i}__`, () => mediaBlocks[i])
  }
  return out
}

function appendNotesSection(md: string, pageNote: string, notes: SelectionNote[]): string {
  const sections: string[] = []
  if (pageNote.trim()) {
    sections.push(`## 我的学习笔记\n\n${pageNote.trim()}`)
  }
  if (notes.length) {
    const blocks = notes.map((n, idx) => {
      const lines: string[] = [`### 便利贴 ${idx + 1}`]
      if (n.quote.trim()) {
        lines.push(n.quote.trim().split('\n').map(l => `> ${l}`).join('\n'))
      }
      if (n.content.trim()) {
        lines.push('', n.content.trim())
      }
      return lines.join('\n')
    })
    sections.push(`## 原文便利贴\n\n${blocks.join('\n\n')}`)
  }
  if (!sections.length) return md
  return `${md}\n\n---\n\n${sections.join('\n\n')}`
}

async function loadActiveSource(db: SqlExecutor, sourceId: string): Promise<SourceConfig> {
  const rows = await db.query<{ payload: string }>('SELECT payload FROM sources WHERE id = ?', [sourceId])
  const parsed = safeJsonParse<SourceConfig | null>(rows[0]?.payload, null)
  if (!parsed) throw new Error('资料源不存在')
  return parsed
}

async function loadChapterList(db: SqlExecutor, sourceId: string): Promise<ContentPage[]> {
  const imported = await db.query<{
    id: string
    parent_id: string | null
    title: string
    slug: string
    page_type: string
    original_url: string
    local_path: string
    catalog_order: number
  }>(
    'SELECT id, parent_id, title, slug, page_type, original_url, local_path, catalog_order FROM imported_pages WHERE source_id = ? ORDER BY catalog_order ASC, id ASC',
    [sourceId],
  )
  const map = new Map<string, ContentPage & { deleted?: boolean }>()
  for (let i = 0; i < imported.length; i++) {
    const r = imported[i]
    map.set(r.id, {
      id: r.id,
      sourceId,
      snapshotFolder: sourceId,
      parentId: r.parent_id ?? null,
      title: r.title,
      slug: r.slug || '',
      order: Number(r.catalog_order ?? i),
      pageType: r.page_type === 'group' ? 'group' : 'article',
      originalUrl: r.original_url || '',
      localPath: r.local_path || undefined,
    })
  }
  const edits = await db.query<{
    id: string
    title: string
    parent_id: string | null
    deleted: number
    sort_order: number | null
  }>('SELECT id, title, parent_id, deleted, sort_order FROM chapter_edits WHERE source_id = ?', [sourceId])
  for (const e of edits) {
    const existing = map.get(e.id)
    map.set(e.id, {
      id: e.id,
      sourceId,
      snapshotFolder: sourceId,
      parentId: e.parent_id ?? null,
      title: e.title,
      slug: existing?.slug || '',
      order: e.sort_order !== null && e.sort_order !== undefined ? Number(e.sort_order) : (existing?.order ?? map.size),
      pageType: existing?.pageType ?? 'article',
      originalUrl: existing?.originalUrl || '',
      localPath: existing?.localPath,
      deleted: Boolean(e.deleted),
    })
  }
  return Array.from(map.values())
    .filter(p => !p.deleted)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
}

async function loadChapterNotesAndState(db: SqlExecutor, sourceId: string, pageId: string) {
  const stateRows = await db.query<{ note: string }>(
    'SELECT note FROM reading_states WHERE source_id = ? AND page_id = ?',
    [sourceId, pageId],
  )
  const noteRows = await db.query<Record<string, unknown>>(
    'SELECT * FROM notes WHERE source_id = ? AND page_id = ? ORDER BY created_at ASC',
    [sourceId, pageId],
  )
  const notes: SelectionNote[] = noteRows.map(r => ({
    id: String(r.id),
    sourceId: String(r.source_id),
    pageId: String(r.page_id),
    pageTitle: String(r.page_title || ''),
    quote: String(r.quote || ''),
    content: String(r.content || ''),
    color: (r.color as SelectionNote['color']) || 'amber',
    style: (r.style as SelectionNote['style']) || 'highlight',
    tags: safeJsonParse<string[]>(r.tags_json, []),
    cloze: Boolean(r.cloze),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
    synced: true,
  }))
  return { pageNote: stateRows[0]?.note || '', notes }
}

export async function exportLocalChapterMarkdown(
  db: SqlExecutor,
  fs: FileStore,
  sourceId: string,
  pageId: string,
): Promise<LocalExportPayload> {
  const pages = await loadChapterList(db, sourceId)
  const page = pages.find(p => p.id === pageId)
  if (!page) throw new Error('章节不存在')
  const html = await loadChapterHtml(db, fs, sourceId, pageId)
  const { pageNote, notes } = await loadChapterNotesAndState(db, sourceId, pageId)
  const bodyMd = htmlToSimpleMarkdown(html)
  const frontmatter = `---\ntitle: "${page.title.replace(/"/g, '\\"')}"\nsource_id: "${sourceId}"\npage_id: "${pageId}"\n---\n\n`
  const fullMd = frontmatter + appendNotesSection(bodyMd, pageNote, notes) + '\n'
  return {
    filename: `${sanitizeFilename(page.title, 'chapter')}.md`,
    mime: 'text/markdown;charset=utf-8',
    text: fullMd,
  }
}

export async function exportLocalSourceMarkdown(
  db: SqlExecutor,
  fs: FileStore,
  sourceId: string,
): Promise<LocalExportPayload> {
  const source = await loadActiveSource(db, sourceId)
  const pages = await loadChapterList(db, sourceId)
  const chunks: string[] = [`# ${source.name}\n`]
  if (source.description) chunks.push(`> ${source.description}\n`)
  for (const page of pages) {
    const html = await loadChapterHtml(db, fs, sourceId, page.id)
    const { pageNote, notes } = await loadChapterNotesAndState(db, sourceId, page.id)
    const bodyMd = htmlToSimpleMarkdown(html)
    chunks.push(`\n---\n\n## ${page.title}\n\n${appendNotesSection(bodyMd, pageNote, notes)}`)
  }
  return {
    filename: `${sanitizeFilename(source.name, sourceId)}.md`,
    mime: 'text/markdown;charset=utf-8',
    text: chunks.join('\n') + '\n',
  }
}

export async function exportLocalSourceZip(
  db: SqlExecutor,
  fs: FileStore,
  sourceId: string,
): Promise<LocalExportPayload> {
  const source = await loadActiveSource(db, sourceId)
  const pages = await loadChapterList(db, sourceId)
  const zipFiles: Zippable = {}
  const tocLines: string[] = []
  const assetRefs = new Set<string>()
  const contentPrefix = `/content/${encodeURIComponent(sourceId)}/`
  const rawPrefix = `/content/${sourceId}/`

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]
    const html = await loadChapterHtml(db, fs, sourceId, page.id)
    const { pageNote, notes } = await loadChapterNotesAndState(db, sourceId, page.id)
    let bodyMd = htmlToSimpleMarkdown(html)

    // Collect local asset references and rewrite to relative ../assets/...
    const rewriteAssetUrl = (url: string): string => {
      let rel = ''
      if (url.startsWith(contentPrefix)) rel = url.slice(contentPrefix.length)
      else if (url.startsWith(rawPrefix)) rel = url.slice(rawPrefix.length)
      const safeRel = rel ? sanitizeExportAssetRel(rel) : null
      if (safeRel) {
        assetRefs.add(safeRel)
        return `../${safeRel}`
      }
      return url
    }

    bodyMd = bodyMd.replace(/(!\[[^\]]*\]\()([^)\s]+)(\))/g, (_m, pre, url, suf) => `${pre}${rewriteAssetUrl(url)}${suf}`)
    bodyMd = bodyMd.replace(/(<(?:img|video|audio|source|track)\b[^>]*?\b(?:src|poster)\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, url, suf) => {
      return `${pre}${rewriteAssetUrl(url)}${suf}`
    })
    // Rewrite :::drawio{...} directives (src, svg, pageSvgs) and any HTML data-drawio-* attributes
    bodyMd = bodyMd.replace(/(:::drawio\{)([^}]*)(\})/g, (_m, pre: string, attrs: string, suf: string) => {
      const nextAttrs = attrs
        .replace(/(\b(?:src|svg)\s*=\s*["'])([^"']+)(["'])/gi, (_am, ap, u, asuf) => `${ap}${rewriteAssetUrl(u)}${asuf}`)
        .replace(/(\bpageSvgs\s*=\s*["'])([^"']+)(["'])/gi, (_am, ap, list: string, asuf) => {
          const rewritten = list.split(',').map(s => rewriteAssetUrl(s.trim())).join(',')
          return `${ap}${rewritten}${asuf}`
        })
      return `${pre}${nextAttrs}${suf}`
    })
    bodyMd = bodyMd.replace(/(\bdata-drawio-(?:raw-)?(?:src|svg)\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, url, suf) => {
      return `${pre}${rewriteAssetUrl(url)}${suf}`
    })
    bodyMd = bodyMd.replace(/(\bdata-drawio-(?:raw-)?page-svgs\s*=\s*["'])([^"']+)(["'])/gi, (_m, pre, list: string, suf) => {
      const rewritten = list.split(',').map(s => rewriteAssetUrl(s.trim())).join(',')
      return `${pre}${rewritten}${suf}`
    })

    const num = String(i + 1).padStart(3, '0')
    const chFile = `chapters/${num}-${sanitizeFilename(page.title, page.id)}.md`
    const rawKind = String(source.kind || '').replace(/[\r\n]+/g, ' ').trim()
    const kindLine =
      rawKind && rawKind.toLowerCase() !== 'file'
        ? `source_kind: "${rawKind.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"\n`
        : ''
    const frontmatter = `---\ntitle: "${page.title.replace(/"/g, '\\"')}"\nsource_id: "${sourceId}"\npage_id: "${page.id}"\n${kindLine}---\n\n`
    const fullMd = frontmatter + appendNotesSection(bodyMd, pageNote, notes) + '\n'
    zipFiles[chFile] = strToU8(fullMd)
    tocLines.push(`- [${page.title}](${encodeURI(chFile)})`)
  }

  let totalAssetBytes = 0
  for (const rel of assetRefs) {
    const fullRel = `${sourceId}/${rel}`
    if (typeof fs.statSize === 'function') {
      const sz = await fs.statSize(fullRel)
      if (sz !== null && totalAssetBytes + sz > MAX_LOCAL_ZIP_EXPORT_BYTES) {
        throw new Error('该资料源包含的媒体资源超过 180 MB，手机端无法在内存中打包为完整 ZIP。建议导出 Markdown 笔记或按单章导出。')
      }
    }
    const bytes = await fs.readBytes(fullRel)
    if (!bytes) throw new Error('无法读取媒体文件 ' + fullRel)
    {
      totalAssetBytes += bytes.byteLength
      if (totalAssetBytes > MAX_LOCAL_ZIP_EXPORT_BYTES) {
        throw new Error('该资料源包含的媒体资源超过 180 MB，手机端无法在内存中打包为完整 ZIP。建议导出 Markdown 笔记或按单章导出。')
      }
      // Store already-compressed video/image formats uncompressed (level 0) to save CPU & RAM.
      zipFiles[rel] = PRECOMPRESSED_EXT_RE.test(rel) ? [bytes, { level: 0 }] : bytes
    }
  }

  const readme = [
    `# ${source.name}`,
    '',
    source.description || '',
    '',
    '## 目录',
    '',
    ...tocLines,
    '',
  ].join('\n')
  zipFiles['README.md'] = strToU8(readme)

  const archive = zipSync(zipFiles, { level: 6 })
  return {
    filename: `${sanitizeFilename(source.name, sourceId)}.zip`,
    mime: 'application/zip',
    bytes: archive,
  }
}

export async function exportLocalBackup(
  db: SqlExecutor,
  format: 'json' | 'zip',
  fs: FileStore,
): Promise<LocalExportPayload> {
  const sourceRows = await db.query<{
    id: string
    payload: string
    archived: number
    archived_at: string | null
    group_id: string | null
    pinned: number
    pinned_at: string | null
  }>('SELECT id, payload, archived, archived_at, group_id, pinned, pinned_at FROM sources ORDER BY created_at ASC')
  const sources: Array<SourceConfig & { archivedAt?: string }> = []
  for (const r of sourceRows) {
    const base = safeJsonParse<SourceConfig | null>(r.payload, null)
    if (!base) throw new Error('资料源元数据损坏，无法完成备份 ' + r.id)
    sources.push({
      ...base,
      groupId: r.group_id ?? null,
      pinned: Boolean(r.pinned),
      pinnedAt: r.pinned_at ?? null,
      ...(r.archived && r.archived_at ? { archivedAt: r.archived_at } : {}),
    })
  }
  const groupRows = await db.query<{
    id: string
    name: string
    sort_order: number
    created_at: string
    updated_at: string
  }>('SELECT id, name, sort_order, created_at, updated_at FROM source_groups ORDER BY sort_order ASC, created_at ASC')
  const sourceGroups = groupRows.map(g => ({
    id: g.id,
    name: g.name,
    sortOrder: Number(g.sort_order || 0),
    createdAt: g.created_at,
    updatedAt: g.updated_at,
  }))
  const importedPages = await db.query('SELECT * FROM imported_pages')
  const chapterEdits = await db.query('SELECT * FROM chapter_edits')
  const chapterEditHistory = await db.query(
    'SELECT source_id, page_id, title, body, origin, revision, char_count, created_at FROM chapter_edit_history ORDER BY id ASC',
  ).catch(() => [])
  const media = await db.query('SELECT * FROM media').catch(() => [])
  const readingStates = await db.query('SELECT * FROM reading_states')
  const notes = await db.query('SELECT * FROM notes')
  const vocabulary = await db.query('SELECT * FROM vocabulary')
  const reviewSchedules = await db.query('SELECT * FROM review_schedules')

  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    platform: 'android-local',
    sources,
    sourceGroups,
    chapterSubtitles: await db.query('SELECT * FROM chapter_subtitles'),
    importedPages,
    chapterEdits,
    chapterEditHistory,
    media,
    chapterOrders: await db.query("SELECT substr(key,15) AS source_id, CAST(value AS INTEGER) AS descending FROM app_meta WHERE key GLOB 'chapter-order:*'"),
    readingStates,
    notes,
    vocabulary,
    reviewSchedules,
  }
  const jsonText = JSON.stringify(payload, null, 2)
  const dateTag = new Date().toISOString().slice(0, 10)
  if (format === 'zip') {
    if (!fs.listFiles) throw new Error('当前存储无法列出备份文件')
    const metadata = strToU8(jsonText)
    const files: Zippable = { 'backup.json': metadata }
    const roots = new Set(['_media', ...sources.map(s => s.id)])
    let total = metadata.length
    for (const rel of await fs.listFiles()) {
      if (!roots.has(rel.split('/')[0])) continue
      const size = await fs.statSize?.(rel)
      if (total + (size ?? 0) > MAX_LOCAL_ZIP_EXPORT_BYTES) throw new Error('完整备份超过 180 MB，请分资料源导出')
      const bytes = await fs.readBytes(rel)
      if (!bytes || (size != null && bytes.length !== size)) throw new Error('读取备份文件失败，请重试')
      total += bytes.length
      if (total > MAX_LOCAL_ZIP_EXPORT_BYTES) throw new Error('完整备份超过 180 MB，请分资料源导出')
      files['content/' + rel] = PRECOMPRESSED_EXT_RE.test(rel) ? [bytes, { level: 0 }] : bytes
    }
    files['backup_meta.json'] = strToU8(JSON.stringify({
      contentFiles: Object.keys(files).length - 1,
      contentBytes: total - metadata.length,
    }))
    const archive = zipSync(files, { level: 6 })
    return {
      filename: `learning-library-backup-${dateTag}.zip`,
      mime: 'application/zip',
      bytes: archive,
    }
  }
  return {
    filename: `learning-library-backup-${dateTag}.json`,
    mime: 'application/json;charset=utf-8',
    text: jsonText,
  }
}
