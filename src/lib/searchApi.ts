import { backendFetch } from './backend'

export type SearchDocType = 'chapter' | 'note' | 'page_note'

export interface SearchHitMeta {
  edited?: boolean
  pageType?: string
  noteId?: string
  color?: string
  style?: string
  tags?: string[]
  cloze?: boolean
  hasContent?: boolean
  quote?: string
  [key: string]: unknown
}

export interface SearchHit {
  docType: SearchDocType
  sourceId: string
  sourceName: string
  groupId: string | null
  pageId: string
  parentId: string | null
  itemId: string | null
  title: string
  snippet: string
  highlights: Array<[number, number]>
  score: number
  matchedIn: 'title' | 'body' | 'title+body'
  videoTimestamp?: number | null
  videoTimestampText?: string | null
  meta: SearchHitMeta
}

export interface SearchCounts {
  all: number
  chapter: number
  note: number
  page_note: number
}

export interface SearchResponse {
  query: string
  total: number
  indexing: boolean
  counts: SearchCounts
  items: SearchHit[]
}

export interface SearchStatus {
  ready: boolean
  building: boolean
  docCount: number
  indexedAt: string | null
}

export interface SearchParams {
  q: string
  types?: SearchDocType[]
  sourceId?: string
  groupId?: string
  clozeOnly?: boolean
  tag?: string
  color?: string
  limit?: number
}

export async function searchLibrary(params: SearchParams, signal?: AbortSignal): Promise<SearchResponse> {
  const qs = new URLSearchParams()
  qs.set('q', params.q)
  if (params.types && params.types.length) {
    qs.set('types', params.types.join(','))
  }
  if (params.sourceId) qs.set('sourceId', params.sourceId)
  if (params.groupId) qs.set('groupId', params.groupId)
  if (params.clozeOnly) qs.set('clozeOnly', '1')
  if (params.tag) qs.set('tag', params.tag)
  if (params.color) qs.set('color', params.color)
  if (params.limit) qs.set('limit', String(params.limit))

  const res = await backendFetch(`/api/search?${qs.toString()}`, { signal })
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(body?.error || `检索失败 (${res.status})`)
  }
  return (await res.json()) as SearchResponse
}

export async function getSearchStatus(signal?: AbortSignal): Promise<SearchStatus> {
  const res = await backendFetch('/api/search/status', { signal })
  if (!res.ok) {
    throw new Error(`获取索引状态失败 (${res.status})`)
  }
  return (await res.json()) as SearchStatus
}
