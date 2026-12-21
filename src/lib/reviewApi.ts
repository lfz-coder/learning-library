import type {
  ReviewItemType,
  ReviewQueueItem,
  ReviewRating,
  ReviewSchedule,
  ReviewSummary,
  VocabItem,
  VocabMeaning,
} from '../types/library'
import { api } from './request'

export interface ReviewQueueResponse {
  summary: ReviewSummary
  count: number
  totalMatched: number
  items: ReviewQueueItem[]
}

export interface VocabularyListResponse {
  count: number
  total: number
  matched: number
  masteredCount: number
  learningCount: number
  items: VocabItem[]
}

export interface SaveVocabularyPayload {
  word: string
  phonetic?: string
  meanings?: VocabMeaning[]
  tags?: string[]
  lemma?: string | null
  lemmaHint?: string | null
  sourceId?: string | null
  pageId?: string | null
  pageTitle?: string
  contextSnippet?: string
  note?: string
  mastered?: boolean
}

export function fetchReviewSummary(sourceId?: string): Promise<ReviewSummary> {
  const params = new URLSearchParams()
  if (sourceId) params.set('sourceId', sourceId)
  const qs = params.toString()
  return api<ReviewSummary>(`/api/review/summary${qs ? `?${qs}` : ''}`)
}

export function fetchReviewQueue(options: {
  sourceId?: string
  types?: ReviewItemType[]
  dueOnly?: boolean
  limit?: number
} = {}): Promise<ReviewQueueResponse> {
  const params = new URLSearchParams()
  if (options.sourceId) params.set('sourceId', options.sourceId)
  if (options.types?.length) params.set('types', options.types.join(','))
  if (options.dueOnly !== undefined) params.set('dueOnly', options.dueOnly ? '1' : '0')
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  const qs = params.toString()
  return api<ReviewQueueResponse>(`/api/review/queue${qs ? `?${qs}` : ''}`)
}

export function submitReviewResult(
  itemType: ReviewItemType,
  itemId: string,
  rating: ReviewRating,
): Promise<{ itemType: ReviewItemType; itemId: string; rating: ReviewRating; schedule: ReviewSchedule }> {
  return api('/api/review/submit', 'POST', { itemType, itemId, rating })
}

export function resetReviewSchedule(
  itemType: ReviewItemType,
  itemId: string,
): Promise<{ reset: boolean; itemType: ReviewItemType; itemId: string }> {
  return api('/api/review/reset', 'POST', { itemType, itemId })
}

export function fetchVocabulary(options: {
  query?: string
  sourceId?: string
  mastered?: boolean
  limit?: number
} = {}): Promise<VocabularyListResponse> {
  const params = new URLSearchParams()
  if (options.query?.trim()) params.set('q', options.query.trim())
  if (options.sourceId) params.set('sourceId', options.sourceId)
  if (options.mastered !== undefined) params.set('mastered', options.mastered ? 'true' : 'false')
  if (options.limit !== undefined) params.set('limit', String(options.limit))
  const qs = params.toString()
  return api<VocabularyListResponse>(`/api/vocabulary${qs ? `?${qs}` : ''}`)
}

export async function fetchVocabularyStatus(
  word: string,
  signal?: AbortSignal,
): Promise<{ saved: boolean; item: VocabItem | null }> {
  const res = await fetch(`/api/vocabulary/status?word=${encodeURIComponent(word)}`, { signal })
  if (!res.ok) return { saved: false, item: null }
  return (await res.json()) as { saved: boolean; item: VocabItem | null }
}

export function saveVocabulary(
  payload: SaveVocabularyPayload,
): Promise<{ created: boolean; item: VocabItem }> {
  return api('/api/vocabulary', 'POST', payload)
}

export function updateVocabulary(
  vocabId: string,
  patch: Partial<{ mastered: boolean; note: string; contextSnippet: string }>,
): Promise<{ item: VocabItem }> {
  return api(`/api/vocabulary/${encodeURIComponent(vocabId)}`, 'PUT', patch)
}

export function deleteVocabulary(
  vocabId: string,
): Promise<{ deleted: boolean; id: string; word: string }> {
  return api(`/api/vocabulary/${encodeURIComponent(vocabId)}`, 'DELETE')
}

function triggerTextDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function formatMeaningsInline(meanings: VocabMeaning[]): string {
  return meanings.map(m => (m.pos ? `${m.pos} ${m.text}` : m.text)).join('；')
}

export function exportVocabularyMarkdown(items: VocabItem[]): void {
  const dateTag = new Date().toISOString().slice(0, 10)
  const lines: string[] = [
    `# 个人生词本（${dateTag}）`,
    '',
    `共 ${items.length} 个词条。`,
    '',
  ]
  for (const item of items) {
    const phonetic = item.phonetic ? ` \`/${item.phonetic}/\`` : ''
    const status = item.mastered ? '（已掌握）' : ''
    lines.push(`## ${item.word}${phonetic}${status}`)
    if (item.meanings.length) {
      lines.push(`- 释义：${formatMeaningsInline(item.meanings)}`)
    }
    if (item.contextSnippet) {
      lines.push(`- 语境：> ${item.contextSnippet.replace(/\s+/g, ' ').trim()}`)
    }
    if (item.sourceName || item.pageTitle) {
      const origin = [item.sourceName, item.pageTitle].filter(Boolean).join(' · ')
      lines.push(`- 出处：${origin}`)
    }
    if (item.note) {
      lines.push(`- 笔记：${item.note}`)
    }
    lines.push('')
  }
  triggerTextDownload(`vocabulary-${dateTag}.md`, lines.join('\n'), 'text/markdown; charset=utf-8')
}

function sanitizeTsvCell(text: string): string {
  return (text || '').replace(/[\t\r\n]+/g, ' ').trim()
}

export function exportVocabularyTsv(items: VocabItem[]): void {
  const dateTag = new Date().toISOString().slice(0, 10)
  const rows = items.map(item => {
    const phonetic = item.phonetic ? `/${item.phonetic}/` : ''
    const meanings = formatMeaningsInline(item.meanings)
    const context = item.contextSnippet || [item.sourceName, item.pageTitle].filter(Boolean).join(' · ')
    return [
      sanitizeTsvCell(item.word),
      sanitizeTsvCell(phonetic),
      sanitizeTsvCell(meanings),
      sanitizeTsvCell(context),
    ].join('\t')
  })
  triggerTextDownload(
    `vocabulary-anki-${dateTag}.tsv`,
    rows.join('\n') + (rows.length ? '\n' : ''),
    'text/tab-separated-values; charset=utf-8',
  )
}
