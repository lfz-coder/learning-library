import type { ViewportAnchor } from './viewportAnchor'

const STORAGE_KEY = 'learning-library:reading-positions'
const MAX_ENTRIES = 300

export interface ReadingPosition extends ViewportAnchor {
  updatedAt: number
}

function positionKey(sourceId: string, pageId: string): string {
  return `${sourceId}/${pageId}`
}

function readAll(): Record<string, ReadingPosition> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    return raw as Record<string, ReadingPosition>
  } catch {
    return {}
  }
}

function writeAll(map: Record<string, ReadingPosition>): void {
  try {
    const entries = Object.entries(map)
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
      const trimmed = Object.fromEntries(entries.slice(0, MAX_ENTRIES))
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed))
      return
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* Ignore quota/private-mode errors */
  }
}

export function getReadingPosition(sourceId: string, pageId: string): ReadingPosition | null {
  if (!sourceId || !pageId) return null
  const all = readAll()
  const item = all[positionKey(sourceId, pageId)]
  if (!item || typeof item.scrollRatio !== 'number' || !Number.isFinite(item.scrollRatio)) {
    return null
  }
  return item
}

export function saveReadingPosition(sourceId: string, pageId: string, anchor: ViewportAnchor): void {
  if (!sourceId || !pageId) return
  const all = readAll()
  all[positionKey(sourceId, pageId)] = {
    ...anchor,
    scrollRatio: Math.max(0, Math.min(1, anchor.scrollRatio)),
    updatedAt: Date.now(),
  }
  writeAll(all)
}

export function clearReadingPosition(sourceId: string, pageId: string): void {
  if (!sourceId || !pageId) return
  const all = readAll()
  const key = positionKey(sourceId, pageId)
  if (!(key in all)) return
  delete all[key]
  writeAll(all)
}
