import { api } from './request'
import { getDesktopAuthHeaders, resolveDesktopUrl } from './desktopBridge'

export interface SubtitleTrackItem {
  src: string
  srclang: string
  label: string
  default?: boolean
  relPath?: string
}

export interface SubtitleCue {
  start: number
  end: number
  text: string
}

export interface SubtitleUploadResponse {
  track: SubtitleTrackItem
  cues: SubtitleCue[]
  cueCount: number
}

export interface SubtitleClearResponse {
  removed: boolean
  removedTracks: string[]
  cleanedAssets: string[]
}

const TIME_RE = /(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?/

function parseTimestamp(raw: string): number | null {
  const m = raw.trim().match(TIME_RE)
  if (!m) return null
  const hours = m[1] ? Number(m[1]) : 0
  const mins = Number(m[2])
  const secs = Number(m[3])
  const ms = Number((m[4] || '0').padEnd(3, '0').slice(0, 3))
  if (![hours, mins, secs, ms].every(Number.isFinite)) return null
  return Math.round((hours * 3600 + mins * 60 + secs + ms / 1000) * 1000) / 1000
}

export function parseVttClient(rawText: string): SubtitleCue[] {
  if (!rawText) return []
  const cleaned = rawText.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const blocks = cleaned.trim().split(/\n{2,}/)
  const cues: SubtitleCue[] = []

  for (const block of blocks) {
    const lines = block
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    if (!lines.length) continue
    const head = lines[0].toUpperCase()
    if (head.startsWith('WEBVTT') || head.startsWith('NOTE') || head.startsWith('STYLE') || head.startsWith('REGION')) {
      continue
    }
    const timeIdx = lines.slice(0, 2).findIndex(l => l.includes('-->'))
    if (timeIdx < 0) continue
    const parts = lines[timeIdx].split(/\s*-->\s*/)
    if (parts.length < 2) continue
    const start = parseTimestamp(parts[0])
    const endToken = parts[1].trim().split(/\s+/)[0] || ''
    const end = parseTimestamp(endToken)
    if (start === null || end === null) continue
    const text = lines
      .slice(timeIdx + 1)
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim()
    if (!text) continue
    cues.push({ start, end: end > start ? end : start + 2, text })
  }

  cues.sort((a, b) => a.start - b.start || a.end - b.end)
  return cues
}

export function findActiveCueIndex(cues: SubtitleCue[], time: number): number {
  if (!cues.length || !Number.isFinite(time)) return -1
  let lo = 0
  let hi = cues.length - 1
  let candidate = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (cues[mid].start <= time + 0.05) {
      candidate = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (candidate < 0) return -1
  // Walk back slightly if overlapping cues exist
  for (let i = candidate; i >= Math.max(0, candidate - 3); i--) {
    if (time >= cues[i].start - 0.05 && time <= cues[i].end + 0.08) {
      return i
    }
  }
  return -1
}

export async function fetchSubtitleTrackCues(src: string, signal?: AbortSignal): Promise<SubtitleCue[]> {
  const desktopHeaders = getDesktopAuthHeaders(src)
  const res = await fetch(resolveDesktopUrl(src), {
    cache: 'no-store',
    signal,
    headers: Object.keys(desktopHeaders).length ? desktopHeaders : undefined,
  })
  if (!res.ok) {
    throw new Error(`加载字幕失败 (${res.status})`)
  }
  const text = await res.text()
  return parseVttClient(text)
}

export function uploadChapterSubtitle(
  sourceId: string,
  pageId: string,
  payload: { filename: string; content: string; label?: string; srclang?: string },
) {
  return api<SubtitleUploadResponse>(
    `/api/sources/${encodeURIComponent(sourceId)}/chapters/${encodeURIComponent(pageId)}/subtitles`,
    'POST',
    payload,
  )
}

export function deleteChapterSubtitle(sourceId: string, pageId: string) {
  return api<SubtitleClearResponse>(
    `/api/sources/${encodeURIComponent(sourceId)}/chapters/${encodeURIComponent(pageId)}/subtitles`,
    'DELETE',
  )
}
