import type { NoteColor, NoteStyle, SelectionAnchor, SelectionNote } from '../types/library'
import { normalizeColor, normalizeStyle, normalizeTags } from './noteMeta'
import { saveOrDownloadText } from './exportDownload'
import { backendFetch } from './backend'
import type { ExportOutcome } from './storagePaths'

const KEY = 'learning-library:selection-notes'

type NoteRow = Partial<SelectionNote> & {
  source_id?: string
  page_id?: string
  page_title?: string
  created_at?: string
  updated_at?: string
  tags?: string[] | string
  cloze?: boolean | number
}

export function readNotes(rows: NoteRow[]): SelectionNote[] {
  const result: SelectionNote[] = []
  for (const row of rows) {
    const sourceId = row?.sourceId ?? row?.source_id
    const pageId = row?.pageId ?? row?.page_id
    if (!row?.id || !sourceId || !pageId) continue
    result.push({
      synced: row.synced,
      anchor: row.anchor ?? undefined,
      id: row.id,
      sourceId,
      pageId,
      pageTitle: row.pageTitle ?? row.page_title ?? '',
      quote: row.quote ?? '',
      content: row.content ?? '',
      color: normalizeColor(row.color),
      style: normalizeStyle(row.style),
      tags: normalizeTags(row.tags),
      cloze: Boolean(row.cloze),
      createdAt: row.createdAt ?? row.created_at ?? '',
      updatedAt: row.updatedAt ?? row.updated_at ?? '',
    })
  }
  return result
}

export function loadSelectionNotes(): SelectionNote[] {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || '[]')
    return Array.isArray(value) ? readNotes(value) : []
  } catch {
    return []
  }
}

export function saveSelectionNotes(notes: SelectionNote[]): void {
  localStorage.setItem(KEY, JSON.stringify(notes))
}

export async function syncNote(note: SelectionNote, previousUpdate?: string): Promise<SelectionNote> {
  const response = await backendFetch('/api/notes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      note: {
        id: note.id,
        source_id: note.sourceId,
        page_id: note.pageId,
        page_title: note.pageTitle,
        previousUpdate,
        quote: note.quote,
        anchor: note.anchor,
        content: note.content,
        color: note.color,
        style: note.style,
        tags: note.tags,
        cloze: Boolean(note.cloze),
        created_at: note.createdAt,
        updated_at: note.updatedAt,
      },
    }),
  })
  if (!response.ok) {
    const feedback = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(feedback?.error || '笔记保存失败，请重试')
  }
  const saved = readNotes([(await response.json()) as NoteRow])[0]
  if (!saved) throw new Error('服务未返回保存的笔记')
  return { ...saved, synced: true }
}

export async function updateSyncedNote(
  id: string,
  patch: Partial<{
    content: string
    quote: string
    anchor: SelectionAnchor
    color: NoteColor
    style: NoteStyle
    tags: string[]
    cloze: boolean
    previousUpdate: string
  }>,
): Promise<SelectionNote> {
  const response = await backendFetch(`/api/notes/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!response.ok) {
    const feedback = (await response.json().catch(() => null)) as { error?: string } | null
    throw new Error(feedback?.error || '标注更新失败，请重试')
  }
  const saved = readNotes([(await response.json()) as NoteRow])[0]
  if (!saved) throw new Error('服务未返回更新的标注')
  return { ...saved, synced: true }
}

export async function fetchSourceNotes(sourceId: string): Promise<SelectionNote[]> {
  const response = await backendFetch(`/api/sources/${encodeURIComponent(sourceId)}/notes`)
  if (!response.ok) return []
  return readNotes((await response.json()) as NoteRow[]).map(n => ({ ...n, synced: true }))
}

export async function removeSyncedNote(id: string): Promise<void> {
  const response = await backendFetch(`/api/notes/${encodeURIComponent(id)}`, { method: 'DELETE' })
  if (!response.ok) throw new Error('笔记删除失败，请重试')
}

export async function uploadMedia(file: Blob, filename = 'pasted-image'): Promise<string | null> {
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(String(reader.result))
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file)
    })
    const response = await backendFetch('/api/media', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: dataUrl, filename, contentType: file.type }),
    })
    if (!response.ok) return null
    const result = (await response.json()) as { url?: string }
    return result.url || null
  } catch {
    return null
  }
}

export async function downloadNotes(
  notes: SelectionNote[],
  pageTitle?: string,
): Promise<ExportOutcome> {
  const markdown = notes
    .map(note => {
      const metaParts: string[] = []
      if (note.tags.length) metaParts.push(`标签：${note.tags.map(t => `#${t}`).join(' ')}`)
      if (note.cloze) metaParts.push('[挖空]')
      const metaLine = metaParts.length ? `\n\n${metaParts.join(' ')}` : ''
      const body = note.content.trim() ? `\n\n${note.content}` : ''
      return `## ${note.pageTitle}\n\n> ${note.quote.replaceAll('\n', '\n> ')}${metaLine}${body}\n\n---`
    })
    .join('\n\n')
  return saveOrDownloadText(
    `${pageTitle || '学习笔记'}.md`,
    `# 学习笔记\n\n${markdown}`,
    'text/markdown;charset=utf-8',
  )
}
