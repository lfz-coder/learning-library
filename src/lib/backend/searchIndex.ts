import type { SearchDocType } from '../searchApi'
import type { SubtitleCue } from '../subtitles'
import { extractSearchableText, tokenizeForFts } from './fts'
import type { FileStore, SqlExecutor } from './types'

/**
 * Single place that writes the on-device FTS5 index. `search_docs` holds the raw
 * text and metadata; `search_fts` (rowid-linked) holds the CJK-tokenized copy.
 */

export interface SearchDocInput {
  docKey: string
  docType: SearchDocType
  sourceId: string
  pageId: string
  itemId: string | null
  rawTitle: string
  rawBody: string
  meta: Record<string, unknown>
  now: string
}

export async function upsertSearchDoc(db: SqlExecutor, params: SearchDocInput): Promise<void> {
  const tokTitle = tokenizeForFts(params.rawTitle)
  const tokBody = tokenizeForFts(params.rawBody)
  const meta = JSON.stringify(params.meta)
  const existing = await db.query<{ rowid_id: number }>('SELECT rowid_id FROM search_docs WHERE doc_key = ?', [params.docKey])
  if (existing.length) {
    const rowid = Number(existing[0].rowid_id)
    await db.run('DELETE FROM search_fts WHERE rowid = ?', [rowid])
    await db.run(
      `UPDATE search_docs SET doc_type=?, source_id=?, page_id=?, item_id=?, title=?, body=?, raw_title=?, raw_body=?, meta_json=?, updated_at=?
       WHERE rowid_id=?`,
      [params.docType, params.sourceId, params.pageId, params.itemId, tokTitle, tokBody, params.rawTitle, params.rawBody, meta, params.now, rowid],
    )
    await db.run('INSERT INTO search_fts(rowid, title, body) VALUES (?, ?, ?)', [rowid, tokTitle, tokBody])
    return
  }
  await db.run(
    `INSERT INTO search_docs(doc_key, doc_type, source_id, page_id, item_id, title, body, raw_title, raw_body, meta_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [params.docKey, params.docType, params.sourceId, params.pageId, params.itemId, tokTitle, tokBody, params.rawTitle, params.rawBody, meta, params.now],
  )
  // Always re-read the rowid: plugin-reported lastId is not reliable inside batched transactions.
  const rows = await db.query<{ rowid_id: number }>('SELECT rowid_id FROM search_docs WHERE doc_key = ?', [params.docKey])
  const rowid = Number(rows[0]?.rowid_id)
  if (rowid) {
    await db.run('INSERT INTO search_fts(rowid, title, body) VALUES (?, ?, ?)', [rowid, tokTitle, tokBody])
  }
}

export async function deleteSearchDoc(db: SqlExecutor, docKey: string): Promise<void> {
  const rows = await db.query<{ rowid_id: number }>('SELECT rowid_id FROM search_docs WHERE doc_key = ?', [docKey])
  for (const r of rows) await db.run('DELETE FROM search_fts WHERE rowid = ?', [Number(r.rowid_id)])
  await db.run('DELETE FROM search_docs WHERE doc_key = ?', [docKey])
}

export async function deleteSearchDocsBySource(db: SqlExecutor, sourceId: string, docType?: SearchDocType): Promise<void> {
  const where = docType ? 'source_id = ? AND doc_type = ?' : 'source_id = ?'
  const args = docType ? [sourceId, docType] : [sourceId]
  const rows = await db.query<{ rowid_id: number }>(`SELECT rowid_id FROM search_docs WHERE ${where}`, args)
  for (const r of rows) await db.run('DELETE FROM search_fts WHERE rowid = ?', [Number(r.rowid_id)])
  await db.run(`DELETE FROM search_docs WHERE ${where}`, args)
}

function parseCues(raw: unknown): SubtitleCue[] {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const value = JSON.parse(raw)
    return Array.isArray(value) ? (value as SubtitleCue[]) : []
  } catch {
    return []
  }
}

/** Index chapter body text plus all subtitle cue text attached to the chapter. */
export async function indexChapter(
  db: SqlExecutor,
  params: { sourceId: string; pageId: string; title: string; html: string; pageType?: string; edited?: boolean; now: string },
): Promise<void> {
  const plain = extractSearchableText(params.html)
  const subRows = await db.query<{ cues_json: string }>(
    'SELECT cues_json FROM chapter_subtitles WHERE source_id = ? AND page_id = ?',
    [params.sourceId, params.pageId],
  )
  const subTexts: string[] = []
  for (const row of subRows) for (const cue of parseCues(row.cues_json)) subTexts.push(cue.text)
  await upsertSearchDoc(db, {
    docKey: `chapter:${params.sourceId}:${params.pageId}`,
    docType: 'chapter',
    sourceId: params.sourceId,
    pageId: params.pageId,
    itemId: null,
    rawTitle: params.title,
    rawBody: subTexts.length ? `${plain}\n${subTexts.join(' ')}` : plain,
    meta: { pageType: params.pageType || 'article', edited: Boolean(params.edited) },
    now: params.now,
  })
}

/** Resolve the HTML the reader shows for a chapter: personal edit first, then the imported snapshot. */
export async function loadChapterHtml(db: SqlExecutor, fs: FileStore, sourceId: string, pageId: string): Promise<string> {
  const edits = await db.query<{ body: string | null }>('SELECT body FROM chapter_edits WHERE source_id = ? AND id = ?', [sourceId, pageId])
  if (edits[0]?.body !== null && edits[0]?.body !== undefined) return edits[0].body
  const pages = await db.query<{ local_path: string }>('SELECT local_path FROM imported_pages WHERE source_id = ? AND id = ?', [sourceId, pageId])
  const localPath = pages[0]?.local_path
  if (!localPath) return ''
  return (await fs.readText(`${sourceId}/${localPath}`)) ?? ''
}

/** Rebuild every search document belonging to one source (chapters, annotations, chapter notes). */
export async function reindexSource(db: SqlExecutor, fs: FileStore, sourceId: string, now: string): Promise<number> {
  await deleteSearchDocsBySource(db, sourceId)
  const pages = await db.query<{ id: string; title: string; page_type: string }>(
    `SELECT p.id AS id, COALESCE(e.title, p.title) AS title, p.page_type AS page_type
       FROM imported_pages p LEFT JOIN chapter_edits e ON e.source_id = p.source_id AND e.id = p.id
      WHERE p.source_id = ? AND COALESCE(e.deleted, 0) = 0
     UNION
     SELECT e.id AS id, e.title AS title, 'article' AS page_type
       FROM chapter_edits e
      WHERE e.source_id = ? AND e.deleted = 0
        AND NOT EXISTS (SELECT 1 FROM imported_pages p WHERE p.source_id = e.source_id AND p.id = e.id)`,
    [sourceId, sourceId],
  )
  const titles = new Map<string, string>()
  for (const page of pages) {
    titles.set(page.id, page.title)
    const html = await loadChapterHtml(db, fs, sourceId, page.id)
    await indexChapter(db, { sourceId, pageId: page.id, title: page.title, html, pageType: page.page_type, now })
  }
  const states = await db.query<{ page_id: string; note: string }>(
    "SELECT page_id, note FROM reading_states WHERE source_id = ? AND TRIM(note) != ''",
    [sourceId],
  )
  for (const state of states) {
    await upsertSearchDoc(db, {
      docKey: `page_note:${sourceId}:${state.page_id}`,
      docType: 'page_note',
      sourceId,
      pageId: state.page_id,
      itemId: null,
      rawTitle: titles.get(state.page_id) || '',
      rawBody: state.note,
      meta: {},
      now,
    })
  }
  const notes = await db.query<Record<string, unknown>>('SELECT * FROM notes WHERE source_id = ?', [sourceId])
  for (const note of notes) {
    const id = String(note.id)
    const quote = String(note.quote || '')
    const content = String(note.content || '')
    let tags: string[] = []
    try {
      const parsed = JSON.parse(String(note.tags_json || '[]'))
      if (Array.isArray(parsed)) tags = parsed.map(String)
    } catch {
      tags = []
    }
    await upsertSearchDoc(db, {
      docKey: `note:${id}`,
      docType: 'note',
      sourceId,
      pageId: String(note.page_id),
      itemId: id,
      rawTitle: String(note.page_title || ''),
      rawBody: `${quote}\n${content}`.trim(),
      meta: {
        noteId: id,
        color: note.color,
        style: note.style,
        tags,
        cloze: Boolean(note.cloze),
        quote,
        hasContent: Boolean(content.trim()),
      },
      now,
    })
  }
  return pages.length
}
