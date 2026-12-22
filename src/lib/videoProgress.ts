/**
 * Persistent playback progress storage for reader videos.
 * Keyed by sourceId + pageId + normalized video src.
 */

const STORAGE_KEY = 'learning-library:video-progress'
const MAX_ENTRIES = 200

export interface SavedVideoProgress {
  time: number
  duration: number
  updatedAt: number
}

function readAll(): Record<string, SavedVideoProgress> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, SavedVideoProgress>) : {}
  } catch {
    return {}
  }
}

function writeAll(map: Record<string, SavedVideoProgress>): void {
  try {
    const entries = Object.entries(map)
    if (entries.length === 0) {
      localStorage.removeItem(STORAGE_KEY)
      return
    }
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      const trimmed = Object.fromEntries(entries.slice(0, MAX_ENTRIES))
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed))
      return
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // Ignore storage quota or private mode errors
  }
}

export function videoProgressKey(
  sourceId: string | null | undefined,
  pageId: string | null | undefined,
  src: string,
): string {
  const cleanSrc = (src || '').trim().split('#')[0]
  return `${sourceId || '_'}::${pageId || '_'}::${cleanSrc}`
}

export function loadVideoProgress(key: string): SavedVideoProgress | null {
  const all = readAll()
  const item = all[key]
  if (!item || typeof item.time !== 'number' || !Number.isFinite(item.time) || item.time <= 0) {
    return null
  }
  return item
}

export function saveVideoProgress(key: string, time: number, duration: number): void {
  if (!key || !Number.isFinite(time) || !Number.isFinite(duration) || duration <= 0) return
  if (time < 1 || duration - time < 1.5) {
    clearVideoProgress(key)
    return
  }
  const all = readAll()
  all[key] = {
    time: Math.round(time * 10) / 10,
    duration: Math.round(duration * 10) / 10,
    updatedAt: Date.now(),
  }
  writeAll(all)
}

export function clearVideoProgress(key: string): void {
  if (!key) return
  const all = readAll()
  if (key in all) {
    delete all[key]
    writeAll(all)
  }
}

export function clearVideoProgressBySource(sourceId: string): number {
  if (!sourceId) return 0
  const prefix = `${sourceId}::`
  const all = readAll()
  let removed = 0
  for (const key of Object.keys(all)) {
    if (key.startsWith(prefix)) {
      delete all[key]
      removed++
    }
  }
  if (removed > 0) writeAll(all)
  return removed
}

export function clearVideoProgressByPage(sourceId: string, pageId: string): number {
  if (!sourceId || !pageId) return 0
  const prefix = `${sourceId}::${pageId}::`
  const all = readAll()
  let removed = 0
  for (const key of Object.keys(all)) {
    if (key.startsWith(prefix)) {
      delete all[key]
      removed++
    }
  }
  if (removed > 0) writeAll(all)
  return removed
}

export function formatVideoTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const mins = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`
}
