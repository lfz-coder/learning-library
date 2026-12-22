import { unzipSync, strFromU8 } from 'fflate'
import { renderMarkdownToHtml } from '../markdown'
import { parseVttClient } from '../subtitles'
import { extractSearchableText, tokenizeForFts } from './fts'
import type { FileStore, SqlExecutor } from './types'
import type { ContentPage, NoteColor, NoteStyle, SourceConfig } from '../../types/library'

export interface ZipImportSummary {
  format: 'offline-package' | 'backup-zip'
  sourceId: string
  sourceName: string
  pagesImported: number
  assetsImported: number
  notesImported: number
  subtitlesIndexed: number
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
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\"/g, '"')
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
  return out
}

function splitExportedNotesSection(bodyMd: string): {
  contentMd: string
  pageNote: string
  stickyNotes: Array<{ quote: string; content: string }>
} {
  const markerRe = /\n---\n\n(?=##\s+(?:学习计划|我的学习笔记|原文便利贴))/
  const match = markerRe.exec(bodyMd)
  if (!match) {
    return { contentMd: bodyMd, pageNote: '', stickyNotes: [] }
  }
  const contentMd = bodyMd.slice(0, match.index).trim()
  const notesBlock = bodyMd.slice(match.index + match[0].length)

  let pageNote = ''
  const stickyNotes: Array<{ quote: string; content: string }> = []

  const sections = notesBlock.split(/\n(?=##\s+)/)
  for (const sec of sections) {
    if (sec.startsWith('## 我的学习笔记')) {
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

  return { contentMd, pageNote, stickyNotes }
}

/**
 * Convert chapter Markdown (from desktop ZIP export) into HTML while preserving
 * raw HTML <video> / <audio> / <source> / <track> blocks verbatim.
 */
function fallbackMarkdownToHtml(md: string): string {
  return md
    .split(/\n{2,}/)
    .map(block => {
      const trimmed = block.trim()
      if (!trimmed) return ''
      if (trimmed.startsWith('__LL_MEDIA_BLOCK_')) return `<p>${trimmed}</p>`
      const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
      if (hMatch) return `<h${hMatch[1].length}>${hMatch[2]}</h${hMatch[1].length}>`
      return `<p>${trimmed.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2" />')}</p>`
    })
    .filter(Boolean)
    .join('\n')
}

function markdownWithMediaToHtml(md: string): string {
  const mediaBlocks: string[] = []
  const placeholderMd = md.replace(/<(video|audio)\b[\s\S]*?<\/\1>/gi, match => {
    const idx = mediaBlocks.length
    mediaBlocks.push(match)
    return `\n\n__LL_MEDIA_BLOCK_${idx}__\n\n`
  })
  let html = typeof document !== 'undefined' ? renderMarkdownToHtml(placeholderMd) : fallbackMarkdownToHtml(placeholderMd)
  for (let i = 0; i < mediaBlocks.length; i++) {
    html = html.replace(`<p>__LL_MEDIA_BLOCK_${i}__</p>`, mediaBlocks[i])
    html = html.replace(`__LL_MEDIA_BLOCK_${i}__`, mediaBlocks[i])
  }
  return html
}

function extractTrackPathsFromHtml(html: string): Array<{ relPath: string; label: string; srclang: string }> {
  const tracks: Array<{ relPath: string; label: string; srclang: string }> = []
  const trackRe = /<track\b([^>]*)>/gi
  let m: RegExpExecArray | null
  while ((m = trackRe.exec(html)) !== null) {
    const attrs = m[1]
    const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i)
    if (!srcMatch) continue
    const rawSrc = srcMatch[1]
    const assetsIdx = rawSrc.indexOf('assets/')
    if (assetsIdx < 0) continue
    const relPath = rawSrc.slice(assetsIdx)
    const labelMatch = attrs.match(/\blabel\s*=\s*["']([^"']+)["']/i)
    const langMatch = attrs.match(/\bsrclang\s*=\s*["']([^"']+)["']/i)
    tracks.push({
      relPath,
      label: labelMatch?.[1] || '字幕',
      srclang: langMatch?.[1] || 'zh',
    })
  }
  return tracks
}

async function upsertSearchDoc(
  db: SqlExecutor,
  params: {
    docKey: string
    docType: 'chapter' | 'note' | 'page_note'
    sourceId: string
    pageId: string
    itemId: string | null
    rawTitle: string
    rawBody: string
    meta: Record<string, unknown>
    now: string
  },
): Promise<void> {
  const tokTitle = tokenizeForFts(params.rawTitle)
  const tokBody = tokenizeForFts(params.rawBody)
  const existing = await db.query<{ rowid_id: number }>(
    'SELECT rowid_id FROM search_docs WHERE doc_key = ?',
    [params.docKey],
  )
  if (existing.length) {
    const rowid = Number(existing[0].rowid_id)
    await db.run('DELETE FROM search_fts WHERE rowid = ?', [rowid])
    await db.run(
      `UPDATE search_docs
       SET doc_type=?, source_id=?, page_id=?, item_id=?, title=?, body=?, raw_title=?, raw_body=?, meta_json=?, updated_at=?
       WHERE rowid_id=?`,
      [
        params.docType,
        params.sourceId,
        params.pageId,
        params.itemId,
        tokTitle,
        tokBody,
        params.rawTitle,
        params.rawBody,
        JSON.stringify(params.meta),
        params.now,
        rowid,
      ],
    )
    await db.run('INSERT INTO search_fts(rowid, title, body) VALUES (?, ?, ?)', [rowid, tokTitle, tokBody])
  } else {
    const res = await db.run(
      `INSERT INTO search_docs(doc_key, doc_type, source_id, page_id, item_id, title, body, raw_title, raw_body, meta_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        params.docKey,
        params.docType,
        params.sourceId,
        params.pageId,
        params.itemId,
        tokTitle,
        tokBody,
        params.rawTitle,
        params.rawBody,
        JSON.stringify(params.meta),
        params.now,
      ],
    )
    const rowid = res.lastId ?? Number((await db.query<{ rowid_id: number }>('SELECT rowid_id FROM search_docs WHERE doc_key = ?', [params.docKey]))[0]?.rowid_id)
    if (rowid) {
      await db.run('INSERT INTO search_fts(rowid, title, body) VALUES (?, ?, ?)', [rowid, tokTitle, tokBody])
    }
  }
}

export async function importOfflinePackageZip(
  zipBytes: Uint8Array,
  filename: string,
  db: SqlExecutor,
  fs: FileStore,
): Promise<ZipImportSummary> {
  const entries = unzipSync(zipBytes)
  const cleanEntries = new Map<string, Uint8Array>()
  for (const [rawKey, data] of Object.entries(entries)) {
    const safe = sanitizeZipPath(rawKey)
    if (safe) cleanEntries.set(safe, data)
  }

  if (cleanEntries.has('backup.json')) {
    return importBackupZip(cleanEntries, db, fs)
  }

  const now = new Date().toISOString()
  const baseName = filename.replace(/\.zip$/i, '').trim() || '离线知识包'
  const readmeRaw = cleanEntries.get('README.md')
  const readmeText = readmeRaw ? strFromU8(readmeRaw) : ''
  const readmeInfo = readmeText ? parseReadmeMetadata(readmeText) : { title: '', description: '', toc: [] }

  const sourceName = readmeInfo.title || baseName
  const sourceId = `pkg-${slugifyId(sourceName, 'source')}-${shortHash(`${sourceName}:${cleanEntries.size}`).slice(0, 6)}`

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

  if (!tocEntries.length) {
    throw new Error('压缩包中未找到可导入的章节内容（请使用桌面版导出的离线知识包 ZIP）')
  }

  // Extract assets first
  let assetsImported = 0
  const vttTexts = new Map<string, string>()
  for (const [relPath, bytes] of cleanEntries.entries()) {
    if (!relPath.startsWith('assets/')) continue
    await fs.writeBytes(`${sourceId}/${relPath}`, bytes)
    assetsImported++
    if (relPath.toLowerCase().endsWith('.vtt')) {
      vttTexts.set(relPath, strFromU8(bytes))
    }
  }

  // Prepare chapters & hierarchy
  const parentStack: Array<{ depth: number; id: string }> = []
  const pages: ContentPage[] = []
  const pageHtmlMap = new Map<string, string>()
  const pageNotesToSave: Array<{ pageId: string; progress: number; note: string }> = []
  const stickyNotesToSave: Array<{ pageId: string; pageTitle: string; quote: string; content: string }> = []

  for (let i = 0; i < tocEntries.length; i++) {
    const item = tocEntries[i]
    const rawMd = strFromU8(cleanEntries.get(item.relPath)!)
    const { meta, body } = parseFrontmatter(rawMd)
    const title = meta.title || item.title
    const progress = Number.parseInt(String(meta.progress || '0').replace('%', ''), 10) || 0

    while (parentStack.length && parentStack[parentStack.length - 1].depth >= item.depth) {
      parentStack.pop()
    }
    const parentId = parentStack.length ? parentStack[parentStack.length - 1].id : null
    const pageId = `p-${shortHash(`${sourceId}:${item.relPath}`).slice(0, 10)}`
    parentStack.push({ depth: item.depth, id: pageId })

    const rewrittenMd = rewriteAssetUrlsInMarkdown(body, item.relPath, sourceId)
    const { contentMd, pageNote, stickyNotes } = splitExportedNotesSection(rewrittenMd)
    const strippedHeadingMd = contentMd.replace(/^#\s+[^\n]+\n+/, '')
    const html = markdownWithMediaToHtml(strippedHeadingMd || contentMd)

    const localPath = `pages/${pageId}.html`
    await fs.writeText(`${sourceId}/${localPath}`, html)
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

    if (progress > 0 || pageNote) {
      pageNotesToSave.push({ pageId, progress: Math.max(0, Math.min(100, progress)), note: pageNote })
    }
    for (const sn of stickyNotes) {
      stickyNotesToSave.push({ pageId, pageTitle: title, quote: sn.quote, content: sn.content })
    }
  }

  // Write manifest.json for compatibility
  await fs.writeText(
    `${sourceId}/manifest.json`,
    JSON.stringify({ sourceId, sourceUrl: '', importedAt: now, pages }, null, 2),
  )

  const sourceConfig: SourceConfig = {
    id: sourceId,
    name: sourceName,
    homepage: '',
    description: readmeInfo.description || `从离线知识包导入（${pages.length} 篇章节）`,
    kind: 'file',
    crawlPattern: '',
    enabled: true,
    imported: true,
    createdAt: now,
    updatedAt: now,
  }

  let notesImported = 0
  let subtitlesIndexed = 0

  await db.transaction(async () => {
    await db.run(
      `INSERT OR REPLACE INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
       VALUES (?, ?, 0, NULL, NULL, 0, NULL, ?, ?)`,
      [sourceId, JSON.stringify(sourceConfig), now, now],
    )
    await db.run('DELETE FROM imported_pages WHERE source_id = ?', [sourceId])
    await db.run('DELETE FROM chapter_subtitles WHERE source_id = ?', [sourceId])

    for (const page of pages) {
      await db.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          sourceId,
          page.id,
          page.parentId,
          page.title,
          page.slug,
          page.pageType,
          page.originalUrl,
          page.localPath || '',
          page.order,
          now,
        ],
      )

      const html = pageHtmlMap.get(page.id) || ''
      const plainText = extractSearchableText(html)
      const trackRefs = extractTrackPathsFromHtml(html)
      const subtitleTexts: string[] = []
      for (const tr of trackRefs) {
        const vtt = vttTexts.get(tr.relPath)
        if (!vtt) continue
        const cues = parseVttClient(vtt)
        await db.run(
          `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [sourceId, page.id, tr.relPath, tr.label, tr.srclang, JSON.stringify(cues), now],
        )
        subtitlesIndexed += cues.length
        for (const c of cues) subtitleTexts.push(c.text)
      }

      const fullSearchBody = subtitleTexts.length ? `${plainText}\n${subtitleTexts.join(' ')}` : plainText
      await upsertSearchDoc(db, {
        docKey: `chapter:${sourceId}:${page.id}`,
        docType: 'chapter',
        sourceId,
        pageId: page.id,
        itemId: null,
        rawTitle: page.title,
        rawBody: fullSearchBody,
        meta: { pageType: page.pageType, edited: false },
        now,
      })
    }

    for (const st of pageNotesToSave) {
      await db.run(
        `INSERT OR REPLACE INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
         VALUES (?, ?, ?, ?, 0, 0, '[]', ?)`,
        [sourceId, st.pageId, st.note, st.progress, now],
      )
      if (st.note) {
        const page = pages.find(p => p.id === st.pageId)
        await upsertSearchDoc(db, {
          docKey: `page_note:${sourceId}:${st.pageId}`,
          docType: 'page_note',
          sourceId,
          pageId: st.pageId,
          itemId: null,
          rawTitle: page?.title || '',
          rawBody: st.note,
          meta: {},
          now,
        })
      }
    }

    for (let idx = 0; idx < stickyNotesToSave.length; idx++) {
      const sn = stickyNotesToSave[idx]
      const noteId = `note-${shortHash(`${sourceId}:${sn.pageId}:${idx}:${sn.quote}`)}`
      const color: NoteColor = 'amber'
      const style: NoteStyle = 'highlight'
      await db.run(
        `INSERT OR REPLACE INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, '[]', 0, ?, ?)`,
        [noteId, sourceId, sn.pageId, sn.pageTitle, sn.quote, sn.content, color, style, now, now],
      )
      notesImported++
      await upsertSearchDoc(db, {
        docKey: `note:${noteId}`,
        docType: 'note',
        sourceId,
        pageId: sn.pageId,
        itemId: noteId,
        rawTitle: sn.pageTitle,
        rawBody: `${sn.quote}\n${sn.content}`.trim(),
        meta: { noteId, color, style, tags: [], cloze: false, quote: sn.quote, hasContent: Boolean(sn.content) },
        now,
      })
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

async function importBackupZip(
  cleanEntries: Map<string, Uint8Array>,
  db: SqlExecutor,
  fs: FileStore,
): Promise<ZipImportSummary> {
  const now = new Date().toISOString()
  const rawJson = strFromU8(cleanEntries.get('backup.json')!)
  const payload = JSON.parse(rawJson) as {
    sources?: SourceConfig[]
    importedPages?: Array<Record<string, unknown>>
    notes?: Array<Record<string, unknown>>
    readingStates?: Array<Record<string, unknown>>
    vocabulary?: Array<Record<string, unknown>>
    reviewSchedules?: Array<Record<string, unknown>>
  }

  let assetsImported = 0
  for (const [relPath, bytes] of cleanEntries.entries()) {
    if (!relPath.startsWith('content/')) continue
    await fs.writeBytes(relPath.slice('content/'.length), bytes)
    assetsImported++
  }

  const sources = Array.isArray(payload.sources) ? payload.sources : []
  const importedPages = Array.isArray(payload.importedPages) ? payload.importedPages : []
  const notes = Array.isArray(payload.notes) ? payload.notes : []
  const readingStates = Array.isArray(payload.readingStates) ? payload.readingStates : []

  await db.transaction(async () => {
    for (const s of sources) {
      await db.run(
        `INSERT OR REPLACE INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
         VALUES (?, ?, 0, NULL, ?, ?, ?, ?, ?)`,
        [s.id, JSON.stringify(s), s.groupId ?? null, s.pinned ? 1 : 0, s.pinnedAt ?? null, s.createdAt || now, s.updatedAt || now],
      )
    }
    for (const p of importedPages) {
      const sid = String(p.source_id || '')
      const pid = String(p.id || '')
      if (!sid || !pid) continue
      await db.run(
        `INSERT OR REPLACE INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, pid, p.parent_id ?? null, String(p.title || ''), String(p.slug || ''), String(p.page_type || 'article'), String(p.original_url || ''), String(p.local_path || ''), Number(p.catalog_order ?? 0), now],
      )
    }
    for (const st of readingStates) {
      const sid = String(st.source_id || '')
      const pid = String(st.page_id || '')
      if (!sid || !pid) continue
      await db.run(
        `INSERT OR REPLACE INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [sid, pid, String(st.note || ''), Number(st.progress || 0), st.bookmarked ? 1 : 0, st.review_flag ? 1 : 0, String(st.plan_json || '[]'), now],
      )
    }
    for (const n of notes) {
      const id = String(n.id || '')
      const sid = String(n.source_id || '')
      const pid = String(n.page_id || '')
      if (!id || !sid || !pid) continue
      await db.run(
        `INSERT OR REPLACE INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, sid, pid, String(n.page_title || ''), String(n.quote || ''), String(n.content || ''), n.anchor_json ? String(n.anchor_json) : null, String(n.color || 'amber'), String(n.style || 'highlight'), String(n.tags_json || '[]'), n.cloze ? 1 : 0, String(n.created_at || now), String(n.updated_at || now)],
      )
    }
  })

  const firstSource = sources[0]
  return {
    format: 'backup-zip',
    sourceId: firstSource?.id || '',
    sourceName: firstSource?.name || '备份知识库',
    pagesImported: importedPages.length,
    assetsImported,
    notesImported: notes.length,
    subtitlesIndexed: 0,
  }
}
