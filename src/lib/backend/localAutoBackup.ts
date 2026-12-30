import { Capacitor } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate'
import type { LocalExportPayload } from './localExport'
import { deleteSearchDocsBySource, reindexSource } from './searchIndex'
import type { FileStore, SqlExecutor } from './types'

export const SNAPSHOT_SCHEMA_VERSION = 1
export const BACKUP_FORMAT_VERSION = 3
export const SNAPSHOT_EXT = '.koma-snap.zip'
export const AUTO_BACKUP_DIR = 'auto-backups'

export const QUOTA_REALTIME = 10
export const QUOTA_DAILY = 7
export const QUOTA_WEEKLY = 4
export const QUOTA_PRE_RESTORE = 3
export const QUOTA_MANUAL = 5

const STALE_TMP_MS = 10 * 60 * 1000
const STARTUP_STALE_MS = 24 * 60 * 60 * 1000
const META_KEY_ENABLED = 'auto_backup_enabled'
const META_KEY_LAST_AT = 'last_backup_at'
const META_KEY_LIBRARY_ID = 'library_id'

export type SnapshotTier = 'realtime' | 'daily' | 'weekly' | 'pre-restore' | 'manual'
export type SnapshotTrigger =
  | 'debounce'
  | 'max-wait'
  | 'startup'
  | 'shutdown'
  | 'background'
  | 'pre-restore'
  | 'manual'

export interface SnapshotManifest {
  schemaVersion: number
  backupFormatVersion: number
  snapshotId: string
  createdAt: string
  tier: SnapshotTier
  trigger: SnapshotTrigger
  device: {
    platform: string
    hostname: string
    appVersion: string
    libraryId: string
  }
  counts: {
    sources: number
    archivedSources: number
    chapters: number
    notes: number
    readingStates: number
    vocabulary: number
    reviewSchedules: number
  }
  payload: {
    file: string
    rawBytes: number
    sha256: string
  }
  filename?: string
  sizeBytes?: number
}

export interface SnapshotStorageFile {
  name: string
  size: number
  mtimeMs: number
}

export interface SnapshotStorage {
  list(): Promise<SnapshotStorageFile[]>
  readBytes(name: string): Promise<Uint8Array | null>
  writeAtomic(finalName: string, tmpName: string, data: Uint8Array): Promise<void>
  deleteFile(name: string): Promise<void>
}

const TIER_SHORT: Record<SnapshotTier, string> = {
  realtime: 'rt',
  daily: 'daily',
  weekly: 'weekly',
  'pre-restore': 'pre',
  manual: 'manual',
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(''))
}

function base64ToUint8(b64: string): Uint8Array {
  const cleaned = b64.includes(',') ? b64.slice(b64.indexOf(',') + 1) : b64
  const binary = atob(cleaned)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('当前运行环境缺少 WebCrypto SHA-256 支持')
  }
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await subtle.digest('SHA-256', copy.buffer)
  const arr = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0')
  }
  return hex
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function utcNowIso(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function randomHex4(): string {
  if (globalThis.crypto?.getRandomValues) {
    const buf = new Uint8Array(2)
    globalThis.crypto.getRandomValues(buf)
    return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('')
  }
  return Math.floor(Math.random() * 0xffff).toString(16).padStart(4, '0')
}

function formatUtcCompact(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  )
}

function localDayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function localIsoWeekKey(date: Date): string {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const dayNum = d.getDay() || 7
  d.setDate(d.getDate() + 4 - dayNum)
  const yearStart = new Date(d.getFullYear(), 0, 1)
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7)
  return `${d.getFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

/** Capacitor Filesystem storage backed by Directory.Data/auto-backups/. */
export class CapacitorSnapshotStorage implements SnapshotStorage {
  private readonly dirPath: string

  constructor(dirPath = AUTO_BACKUP_DIR) {
    this.dirPath = dirPath
  }

  private async ensureDir(): Promise<void> {
    try {
      await Filesystem.mkdir({
        path: this.dirPath,
        directory: Directory.Data,
        recursive: true,
      })
    } catch {
      // Directory already exists
    }
  }

  async list(): Promise<SnapshotStorageFile[]> {
    try {
      const res = await Filesystem.readdir({
        path: this.dirPath,
        directory: Directory.Data,
      })
      return res.files
        .filter(f => f.type === 'file' || !f.type)
        .map(f => ({
          name: f.name,
          size: Number(f.size || 0),
          mtimeMs: Number(f.mtime || 0),
        }))
    } catch {
      return []
    }
  }

  async readBytes(name: string): Promise<Uint8Array | null> {
    try {
      const res = await Filesystem.readFile({
        path: `${this.dirPath}/${name}`,
        directory: Directory.Data,
      })
      if (typeof res.data === 'string') {
        return base64ToUint8(res.data)
      }
      if (res.data instanceof Blob) {
        return new Uint8Array(await res.data.arrayBuffer())
      }
      return null
    } catch {
      return null
    }
  }

  async writeAtomic(finalName: string, tmpName: string, data: Uint8Array): Promise<void> {
    await this.ensureDir()
    const tmpPath = `${this.dirPath}/${tmpName}`
    const finalPath = `${this.dirPath}/${finalName}`
    const CHUNK = 3 * 1024 * 1024
    try {
      await Filesystem.writeFile({
        path: tmpPath,
        data: uint8ToBase64(data.subarray(0, CHUNK)),
        directory: Directory.Data,
        recursive: true,
      })
      for (let offset = CHUNK; offset < data.length; offset += CHUNK) {
        await Filesystem.appendFile({
          path: tmpPath,
          data: uint8ToBase64(data.subarray(offset, offset + CHUNK)),
          directory: Directory.Data,
        })
      }
      const stat = await Filesystem.stat({
        path: tmpPath,
        directory: Directory.Data,
      })
      if (Number(stat.size) !== data.byteLength) {
        throw new Error('快照文件写入不完整，已中止')
      }
      await Filesystem.rename({
        from: tmpPath,
        to: finalPath,
        directory: Directory.Data,
        toDirectory: Directory.Data,
      })
    } catch (err) {
      await Filesystem.deleteFile({ path: tmpPath, directory: Directory.Data }).catch(() => {})
      throw err
    }
  }

  async deleteFile(name: string): Promise<void> {
    await Filesystem.deleteFile({
      path: `${this.dirPath}/${name}`,
      directory: Directory.Data,
    }).catch(() => {})
  }
}

/** In-memory SnapshotStorage used in Node unit tests and non-native fallback. */
export class MemorySnapshotStorage implements SnapshotStorage {
  readonly files = new Map<string, { data: Uint8Array; mtimeMs: number }>()

  async list(): Promise<SnapshotStorageFile[]> {
    return Array.from(this.files.entries()).map(([name, entry]) => ({
      name,
      size: entry.data.byteLength,
      mtimeMs: entry.mtimeMs,
    }))
  }

  async readBytes(name: string): Promise<Uint8Array | null> {
    return this.files.get(name)?.data ?? null
  }

  async writeAtomic(finalName: string, _tmpName: string, data: Uint8Array): Promise<void> {
    this.files.set(finalName, { data: new Uint8Array(data), mtimeMs: Date.now() })
  }

  async deleteFile(name: string): Promise<void> {
    this.files.delete(name)
  }
}

export function createDefaultSnapshotStorage(): SnapshotStorage {
  if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
    return new CapacitorSnapshotStorage()
  }
  return new MemorySnapshotStorage()
}

export async function verifyAndExtractHotSnapshot(
  zipBytes: Uint8Array,
): Promise<{ manifest: SnapshotManifest; payload: Record<string, unknown> }> {
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(zipBytes)
  } catch {
    throw new Error('快照 ZIP 文件已损坏或格式无效')
  }
  const manifestBytes = entries['manifest.json']
  const backupBytes = entries['backup.json']
  if (!manifestBytes || !backupBytes) {
    throw new Error('无效的热快照包：缺少 manifest.json 或 backup.json')
  }

  let manifest: SnapshotManifest
  try {
    manifest = JSON.parse(strFromU8(manifestBytes)) as SnapshotManifest
  } catch {
    throw new Error('快照 manifest.json 格式无效')
  }
  if (!manifest || typeof manifest !== 'object' || !manifest.snapshotId) {
    throw new Error('快照 manifest.json 缺少 snapshotId')
  }
  if (Number(manifest.schemaVersion || 0) > SNAPSHOT_SCHEMA_VERSION) {
    throw new Error(`快照版本（v${manifest.schemaVersion}）高于当前应用支持版本，请先升级应用`)
  }
  const expectedSha = String(manifest.payload?.sha256 || '').trim().toLowerCase()
  if (expectedSha.length !== 64) {
    throw new Error('快照 manifest.json 缺少有效的 SHA-256 校验值')
  }
  const actualSha = (await sha256Hex(backupBytes)).toLowerCase()
  if (actualSha !== expectedSha) {
    throw new Error('快照 SHA-256 校验失败，文件可能已损坏或被篡改')
  }

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(strFromU8(backupBytes)) as Record<string, unknown>
  } catch {
    throw new Error('快照 backup.json 格式无效')
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('快照 backup.json 格式无效')
  }
  return { manifest, payload }
}

export interface LocalAutoBackupOptions {
  debounceMs?: number
  maxWaitMs?: number
  startupDelayMs?: number
  storage?: SnapshotStorage
  hasActiveImports?: () => boolean
}

export class LocalAutoBackupManager {
  private readonly db: SqlExecutor
  private readonly fs: FileStore
  private readonly storage: SnapshotStorage
  private readonly debounceMs: number
  private readonly maxWaitMs: number
  private readonly startupDelayMs: number
  private readonly hasActiveImports: () => boolean

  private enabledCache: boolean | null = null
  private dirty = false
  private dirtyReason = ''
  private firstDirtyAt: number | null = null
  private running = false
  private lastError = ''
  private lastCheckedAt: string | null = null
  private lastSnapshotAt: string | null = null
  private lastSnapshotId: string | null = null
  private lastSnapshotBytes = 0
  private lastSnapshotDurationMs = 0
  private lastSha256: string | null = null

  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  private startupTimer: ReturnType<typeof setTimeout> | null = null
  private opChain: Promise<unknown> = Promise.resolve()

  constructor(db: SqlExecutor, fs: FileStore, options?: LocalAutoBackupOptions) {
    this.db = db
    this.fs = fs
    this.storage = options?.storage ?? createDefaultSnapshotStorage()
    this.debounceMs = Math.max(50, options?.debounceMs ?? 60_000)
    this.maxWaitMs = Math.max(this.debounceMs, options?.maxWaitMs ?? 300_000)
    this.startupDelayMs = Math.max(0, options?.startupDelayMs ?? 15_000)
    this.hasActiveImports = options?.hasActiveImports ?? (() => false)
  }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn)
    this.opChain = next.then(() => {}, () => {})
    return next
  }

  private async getMeta(key: string): Promise<string | null> {
    const rows = await this.db.query<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', [key])
    return rows[0]?.value ?? null
  }

  private async setMeta(key: string, value: string): Promise<void> {
    await this.db.run('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)', [key, value])
  }

  private async getOrCreateLibraryId(): Promise<string> {
    const existing = await this.getMeta(META_KEY_LIBRARY_ID)
    if (existing) return existing
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `lib-${Date.now().toString(36)}-${randomHex4()}`
    await this.setMeta(META_KEY_LIBRARY_ID, id)
    return id
  }

  async isEnabled(): Promise<boolean> {
    if (this.enabledCache !== null) return this.enabledCache
    const raw = await this.getMeta(META_KEY_ENABLED)
    this.enabledCache = raw === null ? true : raw !== '0' && raw !== 'false'
    return this.enabledCache
  }

  async updateConfig(patch: { enabled?: boolean }): Promise<Record<string, unknown>> {
    if (typeof patch.enabled === 'boolean') {
      this.enabledCache = patch.enabled
      await this.setMeta(META_KEY_ENABLED, patch.enabled ? '1' : '0')
      if (!patch.enabled) {
        this.clearTimers()
      }
    }
    return this.status()
  }

  // ---- Build standardized formatVersion 3 payload (100% compatible with PC) ----

  async buildStandardPayload(): Promise<Record<string, unknown>> {
    const groupRows = await this.db.query<{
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

    const sourceRows = await this.db.query<{
      id: string
      payload: string
      archived: number
      archived_at: string | null
      group_id: string | null
      pinned: number
      pinned_at: string | null
    }>('SELECT id, payload, archived, archived_at, group_id, pinned, pinned_at FROM sources ORDER BY created_at ASC')

    const sources: Record<string, unknown>[] = []
    const archivedSources: Record<string, unknown>[] = []
    for (const r of sourceRows) {
      const base = safeJsonParse<Record<string, unknown> | null>(r.payload, null)
      if (!base) continue
      const item: Record<string, unknown> = {
        ...base,
        groupId: r.group_id ?? null,
        pinned: Boolean(r.pinned),
        pinnedAt: r.pinned_at ?? null,
      }
      if (r.archived) {
        item.archivedAt = r.archived_at ?? utcNowIso()
        archivedSources.push(item)
      } else {
        sources.push(item)
      }
    }

    const chapterEdits = await this.db.query('SELECT * FROM chapter_edits')
    let chapterEditHistory: Array<Record<string, unknown>> = []
    try {
      chapterEditHistory = await this.db.query<Record<string, unknown>>(
        'SELECT source_id, page_id, title, body, origin, revision, char_count, created_at FROM chapter_edit_history ORDER BY id ASC',
      )
    } catch {
      chapterEditHistory = []
    }
    const chapterOrders = await this.db.query<{ source_id: string; descending: number }>(
      "SELECT substr(key, 15) AS source_id, CAST(value AS INTEGER) AS descending FROM app_meta WHERE key GLOB 'chapter-order:*'",
    )
    const readingStates = await this.db.query('SELECT * FROM reading_states')
    const rawNotes = await this.db.query<Record<string, unknown>>('SELECT * FROM notes')
    const notes = rawNotes.map(n => ({
      id: n.id,
      source_id: n.source_id,
      page_id: n.page_id,
      page_title: n.page_title ?? '',
      quote: n.quote ?? '',
      content: n.content ?? '',
      anchor: n.anchor_json ?? null,
      color: n.color ?? 'amber',
      style: n.style ?? 'highlight',
      tags: safeJsonParse<string[]>(n.tags_json, []),
      cloze: Number(n.cloze ? 1 : 0),
      created_at: n.created_at ?? '',
      updated_at: n.updated_at ?? '',
    }))
    const importedPages = await this.db.query('SELECT * FROM imported_pages')
    let media: Array<Record<string, unknown>> = []
    try {
      media = await this.db.query<Record<string, unknown>>('SELECT * FROM media ORDER BY created_at ASC')
    } catch {
      media = []
    }
    const vocabulary = await this.db.query('SELECT * FROM vocabulary ORDER BY created_at ASC')
    const reviewSchedules = await this.db.query('SELECT * FROM review_schedules ORDER BY item_type, item_id')
    const chapterSubtitles = await this.db.query('SELECT * FROM chapter_subtitles')

    return {
      formatVersion: BACKUP_FORMAT_VERSION,
      exportedAt: utcNowIso(),
      sourceGroups,
      sources,
      archivedSources,
      chapterEdits,
      chapterEditHistory,
      chapterOrders,
      readingStates,
      notes,
      importedPages,
      importedAssets: [],
      media,
      vocabulary,
      reviewSchedules,
      chapterSubtitles,
    }
  }

  private computeCounts(payload: Record<string, unknown>): SnapshotManifest['counts'] {
    const chapterEdits = (payload.chapterEdits as Array<Record<string, unknown>>) || []
    const importedPages = (payload.importedPages as Array<Record<string, unknown>>) || []
    const deleted = new Set<string>()
    const keys = new Set<string>()
    for (const p of importedPages) {
      if (p.source_id && p.id) keys.add(`${p.source_id}:${p.id}`)
    }
    for (const ch of chapterEdits) {
      if (ch.source_id && ch.id) {
        const k = `${ch.source_id}:${ch.id}`
        keys.add(k)
        if (ch.deleted) deleted.add(k)
      }
    }
    let activeChapters = 0
    for (const k of keys) {
      if (!deleted.has(k)) activeChapters++
    }
    return {
      sources: ((payload.sources as unknown[]) || []).length,
      archivedSources: ((payload.archivedSources as unknown[]) || []).length,
      chapters: activeChapters,
      notes: ((payload.notes as unknown[]) || []).length,
      readingStates: ((payload.readingStates as unknown[]) || []).length,
      vocabulary: ((payload.vocabulary as unknown[]) || []).length,
      reviewSchedules: ((payload.reviewSchedules as unknown[]) || []).length,
    }
  }

  // ---- Snapshot Creation ----

  async createSnapshot(options?: {
    trigger?: SnapshotTrigger
    tier?: SnapshotTier
    force?: boolean
  }): Promise<Record<string, unknown>> {
    return this.enqueueOp(() => this.createSnapshotLocked(options))
  }

  private async createSnapshotLocked(options?: {
    trigger?: SnapshotTrigger
    tier?: SnapshotTier
    force?: boolean
  }): Promise<Record<string, unknown>> {
    const trigger: SnapshotTrigger = options?.trigger ?? 'manual'
    const tier: SnapshotTier =
      options?.tier ?? (trigger === 'manual' ? 'manual' : trigger === 'pre-restore' ? 'pre-restore' : 'realtime')
    const force = Boolean(options?.force)

    const t0 = Date.now()
    const dirtyStampAtStart = this.firstDirtyAt
    this.running = true
    try {
      const payload = await this.buildStandardPayload()
      const payloadBytes = strToU8(JSON.stringify(payload))
      const sha256 = await sha256Hex(payloadBytes)
      const now = new Date()
      const nowIso = utcNowIso()

      if (!force && tier !== 'pre-restore' && tier !== 'manual') {
        const prevSha = await this.getLatestSha256()
        if (prevSha && prevSha === sha256) {
          this.lastCheckedAt = nowIso
          this.lastError = ''
          return { skipped: true, reason: 'unchanged', sha256, checkedAt: nowIso }
        }
      }

      const snapshotId = `${formatUtcCompact(now)}-${TIER_SHORT[tier]}-${randomHex4()}`
      const filename = `koma-snap-${snapshotId}${SNAPSHOT_EXT}`
      const tmpName = `.tmp-${snapshotId}.zip`
      const libraryId = await this.getOrCreateLibraryId()

      const manifest: SnapshotManifest = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        backupFormatVersion: BACKUP_FORMAT_VERSION,
        snapshotId,
        createdAt: nowIso,
        tier,
        trigger,
        device: {
          platform: Capacitor.isNativePlatform() ? `android-${Capacitor.getPlatform()}` : 'android-local',
          hostname: 'Android',
          appVersion: '1.0.0',
          libraryId,
        },
        counts: this.computeCounts(payload),
        payload: {
          file: 'backup.json',
          rawBytes: payloadBytes.byteLength,
          sha256,
        },
      }

      const manifestBytes = strToU8(JSON.stringify(manifest, null, 2))
      const files: Zippable = {
        'backup.json': payloadBytes,
        'manifest.json': manifestBytes,
      }
      const zipBytes = zipSync(files, { level: 6 })
      await this.storage.writeAtomic(filename, tmpName, zipBytes)

      await this.pruneSnapshots().catch(() => {})
      await this.setMeta(META_KEY_LAST_AT, nowIso).catch(() => {})

      const durationMs = Date.now() - t0
      this.lastCheckedAt = nowIso
      this.lastSnapshotAt = nowIso
      this.lastSnapshotId = snapshotId
      this.lastSnapshotBytes = zipBytes.byteLength
      this.lastSnapshotDurationMs = durationMs
      this.lastSha256 = sha256
      this.lastError = ''
      if (tier !== 'pre-restore' && this.firstDirtyAt === dirtyStampAtStart) {
        this.dirty = false
        this.dirtyReason = ''
        this.firstDirtyAt = null
        this.clearTimers()
      }

      return {
        skipped: false,
        snapshotId,
        filename,
        sizeBytes: zipBytes.byteLength,
        durationMs,
        manifest,
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      throw err
    } finally {
      this.running = false
    }
  }

  // ---- Listing & GFS Pruning ----

  private async scanSnapshots(): Promise<Array<{ name: string; sizeBytes: number; mtimeMs: number; manifest: SnapshotManifest }>> {
    const files = await this.storage.list()
    const out: Array<{ name: string; sizeBytes: number; mtimeMs: number; manifest: SnapshotManifest }> = []
    for (const f of files) {
      if (!f.name.endsWith(SNAPSHOT_EXT)) continue
      const bytes = await this.storage.readBytes(f.name)
      if (!bytes) continue
      try {
        const entries = unzipSync(bytes, { filter: file => file.name === 'manifest.json' })
        const mBytes = entries['manifest.json']
        if (!mBytes) continue
        const manifest = JSON.parse(strFromU8(mBytes)) as SnapshotManifest
        if (!manifest?.snapshotId) continue
        out.push({
          name: f.name,
          sizeBytes: bytes.byteLength,
          mtimeMs: f.mtimeMs,
          manifest,
        })
      } catch {
        // Ignore corrupted archives
      }
    }
    out.sort((a, b) => {
      const ta = Date.parse(a.manifest.createdAt) || a.mtimeMs
      const tb = Date.parse(b.manifest.createdAt) || b.mtimeMs
      if (tb !== ta) return tb - ta
      return b.name.localeCompare(a.name)
    })
    return out
  }

  private async getLatestSha256(): Promise<string | null> {
    if (this.lastSha256) return this.lastSha256
    const snaps = await this.scanSnapshots()
    return snaps[0]?.manifest?.payload?.sha256?.toLowerCase() ?? null
  }

  async listSnapshots(): Promise<SnapshotManifest[]> {
    const snaps = await this.scanSnapshots()
    return snaps.map(s => ({
      ...s.manifest,
      filename: s.name,
      sizeBytes: s.sizeBytes,
    }))
  }

  async pruneSnapshots(nowMs = Date.now()): Promise<{ deletedSnapshots: number; deletedTemps: number; keptSnapshots: number }> {
    const allFiles = await this.storage.list()
    let deletedTemps = 0
    for (const f of allFiles) {
      if ((f.name.endsWith('.tmp') || f.name.endsWith('.part') || f.name.startsWith('.tmp-')) && nowMs - f.mtimeMs >= STALE_TMP_MS) {
        await this.storage.deleteFile(f.name)
        deletedTemps++
      }
    }

    const snaps = await this.scanSnapshots()
    const keep = new Set<string>()

    const preRestore = snaps.filter(s => s.manifest.tier === 'pre-restore')
    const regular = snaps.filter(s => s.manifest.tier !== 'pre-restore')

    for (const s of preRestore.slice(0, QUOTA_PRE_RESTORE)) keep.add(s.name)
    for (const s of regular.slice(0, QUOTA_REALTIME)) keep.add(s.name)
    for (const s of regular.filter(s => s.manifest.tier === 'manual').slice(0, QUOTA_MANUAL)) keep.add(s.name)

    const seenDays = new Set<string>()
    for (const s of regular) {
      const dt = new Date(Date.parse(s.manifest.createdAt) || s.mtimeMs)
      const day = localDayKey(dt)
      if (!seenDays.has(day)) {
        seenDays.add(day)
        keep.add(s.name)
        if (seenDays.size >= QUOTA_DAILY) break
      }
    }

    const seenWeeks = new Set<string>()
    for (const s of regular) {
      const dt = new Date(Date.parse(s.manifest.createdAt) || s.mtimeMs)
      const week = localIsoWeekKey(dt)
      if (!seenWeeks.has(week)) {
        seenWeeks.add(week)
        keep.add(s.name)
        if (seenWeeks.size >= QUOTA_WEEKLY) break
      }
    }

    let deletedSnapshots = 0
    for (const s of snaps) {
      if (!keep.has(s.name)) {
        await this.storage.deleteFile(s.name)
        deletedSnapshots++
      }
    }
    return { deletedSnapshots, deletedTemps, keptSnapshots: keep.size }
  }

  async readSnapshotExport(snapshotId: string): Promise<LocalExportPayload> {
    const snaps = await this.scanSnapshots()
    const found = snaps.find(s => s.manifest.snapshotId === snapshotId)
    if (!found) throw new Error('指定的快照不存在或已被清理')
    const bytes = await this.storage.readBytes(found.name)
    if (!bytes) throw new Error('读取快照文件失败')
    return {
      filename: found.name,
      mime: 'application/zip',
      bytes,
    }
  }

  // ---- Atomic Restore ----

  async createPreRestoreSnapshot(trigger: SnapshotTrigger = 'pre-restore'): Promise<string> {
    return this.enqueueOp(async () => {
      const snap = await this.createSnapshotLocked({
        trigger,
        tier: 'pre-restore',
        force: true,
      })
      return String(snap.snapshotId || '')
    })
  }

  private async applyRestoreBytes(
    zipBytes: Uint8Array,
    mode: 'replace' | 'merge',
    options?: { skipReindex?: boolean },
  ): Promise<Record<string, unknown>> {
    if (mode !== 'replace' && mode !== 'merge') {
      throw new Error('不支持的恢复模式，请使用 replace 或 merge')
    }

    return this.enqueueOp(async () => {
      if (this.hasActiveImports()) {
        throw new Error('当前有正在进行的导入任务，请等待完成或取消后再恢复快照')
      }

      const { manifest, payload } = await verifyAndExtractHotSnapshot(zipBytes)

      // Mandatory pre-restore safety snapshot before touching DB (serialized in same op)
      let preSnapId: string | undefined
      try {
        const preSnap = await this.createSnapshotLocked({
          trigger: 'pre-restore',
          tier: 'pre-restore',
          force: true,
        })
        preSnapId = String(preSnap.snapshotId || '')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`无法生成恢复前保护快照，已中止恢复以保护当前数据：${msg}`)
      }

      const now = utcNowIso()
      const restoredCounts = {
        groups: 0,
        sources: 0,
        chapters: 0,
        states: 0,
        notes: 0,
        importedPages: 0,
        media: 0,
        vocabulary: 0,
        reviewSchedules: 0,
      }

      await this.db.transaction(async (tx = this.db) => {
        if (mode === 'replace') {
          await tx.run('DELETE FROM review_schedules')
          await tx.run('DELETE FROM vocabulary')
          await tx.run('DELETE FROM chapter_subtitles')
          await tx.run('DELETE FROM media').catch(() => {})
          await tx.run('DELETE FROM notes')
          await tx.run('DELETE FROM reading_states')
          await tx.run('DELETE FROM chapter_edits')
          await tx.run('DELETE FROM chapter_edit_history').catch(() => {})
          await tx.run('DELETE FROM imported_pages')
          await tx.run('DELETE FROM sources')
          await tx.run('DELETE FROM source_groups')
          await tx.run("DELETE FROM app_meta WHERE key GLOB 'chapter-order:*'")
          await tx.run('DELETE FROM search_fts')
          await tx.run('DELETE FROM search_docs')
        }

        // 1. Source groups
        for (const grp of (payload.sourceGroups as Array<Record<string, unknown>>) || []) {
          if (!grp || !grp.id || typeof grp.name !== 'string' || !grp.name.trim()) continue
          await tx.run(
            `INSERT INTO source_groups(id, name, sort_order, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort_order = excluded.sort_order, updated_at = excluded.updated_at`,
            [
              String(grp.id),
              grp.name.trim().slice(0, 40),
              Number(grp.sortOrder ?? grp.sort_order ?? 0),
              String(grp.createdAt ?? grp.created_at ?? now),
              String(grp.updatedAt ?? grp.updated_at ?? now),
            ],
          )
          restoredCounts.groups++
        }

        const validGroups = new Set(
          (await tx.query<{ id: string }>('SELECT id FROM source_groups')).map(r => r.id),
        )

        // 2. Sources & Archived Sources
        const sourceBuckets: Array<[number, unknown]> = [
          [0, payload.sources],
          [1, payload.archivedSources],
        ]
        for (const [archivedFlag, bucket] of sourceBuckets) {
          for (const src of (bucket as Array<Record<string, unknown>>) || []) {
            if (!src || !src.id || !src.name) continue
            const isArchived = Boolean(archivedFlag) || Boolean(src.archivedAt || src.archived_at)
            const rawGroupId = src.groupId !== undefined ? src.groupId : src.group_id
            const groupId = typeof rawGroupId === 'string' && validGroups.has(rawGroupId) ? rawGroupId : null
            const pinned = src.pinned ? 1 : 0
            const pinnedAt = pinned ? String(src.pinnedAt ?? src.pinned_at ?? now) : null
            const archivedAt = isArchived ? String(src.archivedAt ?? src.archived_at ?? now) : null
            const clean: Record<string, unknown> = {}
            for (const [k, v] of Object.entries(src)) {
              if (
                k === 'imported' || k === 'archivedAt' || k === 'archived_at' ||
                k === 'diskBytes' || k === 'retentionDays' ||
                k === 'groupId' || k === 'group_id' ||
                k === 'pinned' || k === 'pinnedAt' || k === 'pinned_at'
              ) {
                continue
              }
              clean[k] = v
            }
            await tx.run(
              `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                 payload = excluded.payload,
                 archived = excluded.archived,
                 archived_at = excluded.archived_at,
                 group_id = excluded.group_id,
                 pinned = excluded.pinned,
                 pinned_at = excluded.pinned_at,
                 updated_at = excluded.updated_at`,
              [
                String(src.id),
                JSON.stringify(clean),
                isArchived ? 1 : 0,
                archivedAt,
                groupId,
                pinned,
                pinnedAt,
                String(clean.createdAt ?? now),
                String(clean.updatedAt ?? now),
              ],
            )
            restoredCounts.sources++
          }
        }

        // 3. Imported pages
        for (const pg of (payload.importedPages as Array<Record<string, unknown>>) || []) {
          if (!pg || !pg.source_id || !pg.id) continue
          await tx.run(
            `INSERT INTO imported_pages(source_id, id, parent_id, title, slug, page_type, original_url, local_path, catalog_order, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_id, id) DO UPDATE SET
               parent_id = excluded.parent_id,
               title = excluded.title,
               slug = excluded.slug,
               page_type = excluded.page_type,
               original_url = excluded.original_url,
               local_path = excluded.local_path,
               catalog_order = excluded.catalog_order,
               updated_at = excluded.updated_at`,
            [
              String(pg.source_id),
              String(pg.id),
              pg.parent_id ?? null,
              String(pg.title ?? ''),
              String(pg.slug ?? ''),
              String(pg.page_type ?? 'article'),
              String(pg.original_url ?? ''),
              String(pg.local_path ?? ''),
              Number(pg.catalog_order ?? 0),
              String(pg.updated_at ?? now),
            ],
          )
          restoredCounts.importedPages++
        }

        // 4. Chapter edits
        for (const ch of (payload.chapterEdits as Array<Record<string, unknown>>) || []) {
          if (!ch || !ch.source_id || !ch.id) continue
          const deletedFlag = ch.deleted ? 1 : 0
          const deletedAt = deletedFlag ? String(ch.deleted_at ?? ch.deletedAt ?? now) : null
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
              String(ch.source_id),
              String(ch.id),
              String(ch.title ?? '未命名章节'),
              ch.parent_id ?? null,
              ch.body ?? null,
              deletedFlag,
              deletedAt,
              Number(ch.revision ?? 1),
              ch.sort_order ?? null,
              ch.explicit_parent || ch.explicitParent ? 1 : 0,
            ],
          )
          restoredCounts.chapters++
        }

        // 4b. Chapter edit history
        for (const h of (payload.chapterEditHistory as Array<Record<string, unknown>>) || []) {
          if (!h || !h.source_id || !h.page_id) continue
          const hSourceId = String(h.source_id)
          const hPageId = String(h.page_id)
          const hTitle = String(h.title ?? '未命名章节')
          const hBody = typeof h.body === 'string' ? h.body : ''
          const hOrigin = String(h.origin ?? 'manual')
          const hRev = Number(h.revision ?? 1)
          const hCharCount = Number(h.char_count ?? h.charCount ?? hBody.length)
          const hCreatedAt = String(h.created_at ?? h.createdAt ?? now)
          const dup = await tx
            .query<{ id: number }>(
              'SELECT id FROM chapter_edit_history WHERE source_id = ? AND page_id = ? AND revision = ? AND created_at = ? LIMIT 1',
              [hSourceId, hPageId, hRev, hCreatedAt],
            )
            .catch(() => [] as Array<{ id: number }>)
          if (dup.length) continue
          await tx
            .run(
              `INSERT INTO chapter_edit_history(source_id, page_id, title, body, origin, revision, char_count, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [hSourceId, hPageId, hTitle, hBody, hOrigin, hRev, hCharCount, hCreatedAt],
            )
            .catch(() => {})
        }

        // 5. Chapter orders -> app_meta('chapter-order:*')
        for (const ord of (payload.chapterOrders as Array<Record<string, unknown>>) || []) {
          if (!ord || !ord.source_id) continue
          const desc = ord.descending ? '1' : '0'
          await tx.run('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)', [
            `chapter-order:${String(ord.source_id)}`,
            desc,
          ])
        }

        // 6. Reading states
        for (const st of (payload.readingStates as Array<Record<string, unknown>>) || []) {
          if (!st || !st.source_id || !st.page_id) continue
          const rawPlan = st.plan_json !== undefined ? st.plan_json : st.plan
          const planJson =
            typeof rawPlan === 'string'
              ? rawPlan
              : Array.isArray(rawPlan)
                ? JSON.stringify(rawPlan)
                : '[]'
          await tx.run(
            `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_id, page_id) DO UPDATE SET
               note = excluded.note,
               progress = excluded.progress,
               bookmarked = excluded.bookmarked,
               review_flag = excluded.review_flag,
               plan_json = excluded.plan_json,
               updated_at = excluded.updated_at`,
            [
              String(st.source_id),
              String(st.page_id),
              String(st.note ?? ''),
              Number(st.progress ?? 0),
              st.bookmarked ? 1 : 0,
              st.review_flag ? 1 : 0,
              planJson,
              String(st.updated_at ?? now),
            ],
          )
          restoredCounts.states++
        }

        // 7. Notes (normalize PC anchor/tags <-> Android anchor_json/tags_json)
        for (const note of (payload.notes as Array<Record<string, unknown>>) || []) {
          if (!note || !note.id || !note.source_id || !note.page_id) continue
          const rawAnchor = note.anchor !== undefined ? note.anchor : note.anchor_json
          const anchorJson =
            rawAnchor === null || rawAnchor === undefined
              ? null
              : typeof rawAnchor === 'string'
                ? rawAnchor
                : JSON.stringify(rawAnchor)
          const rawTags = note.tags !== undefined ? note.tags : note.tags_json
          const tagsJson =
            typeof rawTags === 'string'
              ? rawTags
              : Array.isArray(rawTags)
                ? JSON.stringify(rawTags)
                : '[]'
          await tx.run(
            `INSERT OR REPLACE INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              String(note.id),
              String(note.source_id),
              String(note.page_id),
              String(note.page_title ?? ''),
              String(note.quote ?? ''),
              String(note.content ?? ''),
              anchorJson,
              String(note.color ?? 'amber'),
              String(note.style ?? 'highlight'),
              tagsJson,
              note.cloze ? 1 : 0,
              String(note.created_at ?? now),
              String(note.updated_at ?? now),
            ],
          )
          restoredCounts.notes++
        }

        // 8. Vocabulary
        const vocabRemap = new Map<string, string>()
        for (const v of (payload.vocabulary as Array<Record<string, unknown>>) || []) {
          if (!v) continue
          const word = String(v.word ?? '').trim()
          const wordLower = String(v.word_lower ?? v.wordLower ?? word).trim().toLowerCase()
          if (!wordLower) continue
          const rawId = String(v.id ?? `voc-${randomHex4()}`)
          const rawMeanings = v.meanings_json !== undefined ? v.meanings_json : v.meanings
          const meaningsJson = typeof rawMeanings === 'string' ? rawMeanings : JSON.stringify(rawMeanings ?? [])
          const rawTags = v.tags_json !== undefined ? v.tags_json : v.tags
          const tagsJson = typeof rawTags === 'string' ? rawTags : JSON.stringify(rawTags ?? [])
          const existing = await tx.query<{ id: string; lookup_count: number }>(
            'SELECT id, lookup_count FROM vocabulary WHERE word_lower = ?',
            [wordLower],
          )
          if (existing.length) {
            const targetId = existing[0].id
            if (rawId !== targetId) vocabRemap.set(rawId, targetId)
            const mergedLookups = Math.max(Number(existing[0].lookup_count || 1), Number(v.lookup_count ?? v.lookupCount ?? 1))
            await tx.run(
              `UPDATE vocabulary SET word = ?, phonetic = ?, meanings_json = ?, tags_json = ?, lemma = ?, lemma_hint = ?,
                 source_id = ?, page_id = ?, page_title = ?, context_snippet = ?, note = ?, lookup_count = ?, mastered = ?, updated_at = ?
               WHERE id = ?`,
              [
                word || wordLower,
                String(v.phonetic ?? ''),
                meaningsJson,
                tagsJson,
                v.lemma ?? null,
                v.lemma_hint ?? v.lemmaHint ?? null,
                v.source_id ?? v.sourceId ?? null,
                v.page_id ?? v.pageId ?? null,
                String(v.page_title ?? v.pageTitle ?? ''),
                String(v.context_snippet ?? v.contextSnippet ?? ''),
                String(v.note ?? ''),
                mergedLookups,
                v.mastered ? 1 : 0,
                String(v.updated_at ?? v.updatedAt ?? now),
                targetId,
              ],
            )
          } else {
            let targetId = rawId
            const idClash = await tx.query<{ id: string }>('SELECT id FROM vocabulary WHERE id = ?', [targetId])
            if (idClash.length) {
              targetId = `voc-${Date.now().toString(36)}-${randomHex4()}${randomHex4()}`
              vocabRemap.set(rawId, targetId)
            }
            await tx.run(
              `INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, lemma, lemma_hint,
                 source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                targetId,
                word || wordLower,
                wordLower,
                String(v.phonetic ?? ''),
                meaningsJson,
                tagsJson,
                v.lemma ?? null,
                v.lemma_hint ?? v.lemmaHint ?? null,
                v.source_id ?? v.sourceId ?? null,
                v.page_id ?? v.pageId ?? null,
                String(v.page_title ?? v.pageTitle ?? ''),
                String(v.context_snippet ?? v.contextSnippet ?? ''),
                String(v.note ?? ''),
                Math.max(1, Number(v.lookup_count ?? v.lookupCount ?? 1)),
                v.mastered ? 1 : 0,
                String(v.created_at ?? v.createdAt ?? now),
                String(v.updated_at ?? v.updatedAt ?? now),
              ],
            )
          }
          restoredCounts.vocabulary++
        }

        // 9. Review schedules
        for (const rs of (payload.reviewSchedules as Array<Record<string, unknown>>) || []) {
          if (!rs) continue
          const itemType = String(rs.item_type ?? rs.itemType ?? '').trim()
          let itemId = String(rs.item_id ?? rs.itemId ?? '').trim()
          if (!itemId || !['cloze', 'chapter', 'vocab'].includes(itemType)) continue
          if (itemType === 'vocab' && vocabRemap.has(itemId)) {
            itemId = vocabRemap.get(itemId)!
          }
          let rawSourceId = String(rs.source_id ?? rs.sourceId ?? '').trim()
          if (!rawSourceId) {
            if (itemType === 'chapter' && itemId.includes(':')) {
              rawSourceId = itemId.slice(0, itemId.indexOf(':'))
            } else if (itemType === 'cloze') {
              const nrow = await tx.query<{ source_id: string }>('SELECT source_id FROM notes WHERE id = ? LIMIT 1', [itemId])
              rawSourceId = nrow[0]?.source_id || ''
            } else if (itemType === 'vocab') {
              const vrow = await tx.query<{ source_id: string | null }>('SELECT source_id FROM vocabulary WHERE id = ? LIMIT 1', [itemId])
              rawSourceId = vrow[0]?.source_id || ''
            }
          }
          await tx.run(
            `INSERT INTO review_schedules(item_type, item_id, source_id, interval_days, ease_factor, reps, lapses, due_at, last_reviewed_at, last_rating, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(item_type, item_id) DO UPDATE SET
               source_id = CASE WHEN excluded.source_id != '' THEN excluded.source_id ELSE review_schedules.source_id END,
               interval_days = excluded.interval_days,
               ease_factor = excluded.ease_factor,
               reps = excluded.reps,
               lapses = excluded.lapses,
               due_at = excluded.due_at,
               last_reviewed_at = excluded.last_reviewed_at,
               last_rating = excluded.last_rating,
               updated_at = excluded.updated_at`,
            [
              itemType,
              itemId,
              rawSourceId,
              Number(rs.interval_days ?? rs.intervalDays ?? 0),
              Number(rs.ease_factor ?? rs.easeFactor ?? 2.5),
              Number(rs.reps ?? 0),
              Number(rs.lapses ?? 0),
              String(rs.due_at ?? rs.dueAt ?? now),
              rs.last_reviewed_at ?? rs.lastReviewedAt ?? null,
              rs.last_rating ?? rs.lastRating ?? null,
              String(rs.updated_at ?? rs.updatedAt ?? now),
            ],
          )
          restoredCounts.reviewSchedules++
        }

        // 10. Chapter subtitles
        for (const sub of (payload.chapterSubtitles as Array<Record<string, unknown>>) || []) {
          if (!sub || !sub.source_id || !sub.page_id || !sub.rel_path) continue
          await tx.run(
            `INSERT OR REPLACE INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              String(sub.source_id),
              String(sub.page_id),
              String(sub.rel_path),
              String(sub.label ?? '字幕'),
              String(sub.srclang ?? 'zh'),
              typeof sub.cues_json === 'string' ? sub.cues_json : JSON.stringify(sub.cues_json ?? []),
              String(sub.updated_at ?? now),
            ],
          )
        }

        // 11. Media metadata
        for (const m of (payload.media as Array<Record<string, unknown>>) || []) {
          if (!m || !m.id || !m.local_path) continue
          await tx
            .run(
              `INSERT OR REPLACE INTO media(id, filename, content_type, local_path, size, checksum, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`,
              [
                String(m.id),
                String(m.filename ?? ''),
                String(m.content_type ?? m.contentType ?? 'application/octet-stream'),
                String(m.local_path ?? m.localPath ?? ''),
                Number(m.size ?? 0),
                String(m.checksum ?? ''),
                String(m.created_at ?? m.createdAt ?? now),
              ],
            )
            .catch(() => {})
          restoredCounts.media++
        }
      })

      // Rebuild FTS5 index for all active sources (unless caller defers reindex until media sync completes)
      if (!options?.skipReindex) {
        const activeSources = await this.db.query<{ id: string }>('SELECT id FROM sources WHERE archived = 0')
        for (const s of activeSources) {
          await reindexSource(this.db, this.fs, s.id, now)
        }
      }
      if (mode === 'merge') {
        const archivedSources = await this.db.query<{ id: string }>('SELECT id FROM sources WHERE archived = 1')
        for (const s of archivedSources) {
          await deleteSearchDocsBySource(this.db, s.id)
        }
      }

      this.dirty = false
      this.dirtyReason = ''
      this.firstDirtyAt = null
      this.lastSha256 = null
      this.clearTimers()

      return {
        ok: true,
        mode,
        snapshotId: manifest.snapshotId,
        preRestoreSnapshotId: preSnapId,
        restored: restoredCounts,
        searchRebuilding: Boolean(options?.skipReindex),
      }
    })
  }

  async restoreSnapshot(snapshotId: string, mode: 'replace' | 'merge' = 'replace'): Promise<Record<string, unknown>> {
    const snaps = await this.scanSnapshots()
    const found = snaps.find(s => s.manifest.snapshotId === snapshotId)
    if (!found) throw new Error('指定的快照不存在或已被清理')
    const bytes = await this.storage.readBytes(found.name)
    if (!bytes) throw new Error('无法读取快照文件')
    return this.applyRestoreBytes(bytes, mode)
  }

  async importAndRestoreBytes(
    zipBytes: Uint8Array,
    mode: 'replace' | 'merge' = 'merge',
    options?: { skipReindex?: boolean },
  ): Promise<Record<string, unknown>> {
    return this.applyRestoreBytes(zipBytes, mode, options)
  }

  // ---- Status ----

  async status(): Promise<Record<string, unknown>> {
    const enabled = await this.isEnabled()
    const snaps = await this.scanSnapshots()
    const totalBytes = snaps.reduce((sum, s) => sum + s.sizeBytes, 0)
    const latest = snaps[0] ?? null

    let health: 'ok' | 'pending' | 'error' | 'disabled' = 'ok'
    if (!enabled) health = 'disabled'
    else if (this.lastError) health = 'error'
    else if (this.dirty || this.running) health = 'pending'

    return {
      enabled,
      readOnly: false,
      health,
      backupDir: `应用本地安全保险箱/${AUTO_BACKUP_DIR}`,
      defaultBackupDir: `应用本地安全保险箱/${AUTO_BACKUP_DIR}`,
      isCustomDir: false,
      backupDirValid: true,
      backupDirError: '',
      cloudProvider: null,
      dirty: this.dirty,
      dirtyReason: this.dirtyReason,
      running: this.running,
      lastSnapshotAt: this.lastSnapshotAt || latest?.manifest.createdAt || null,
      lastSnapshotId: this.lastSnapshotId || latest?.manifest.snapshotId || null,
      lastSnapshotBytes: this.lastSnapshotBytes || latest?.sizeBytes || 0,
      lastSnapshotDurationMs: this.lastSnapshotDurationMs,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      snapshotCount: snaps.length,
      totalBytes,
      latestCounts: latest?.manifest.counts ?? null,
      quotas: {
        realtime: QUOTA_REALTIME,
        daily: QUOTA_DAILY,
        weekly: QUOTA_WEEKLY,
        preRestore: QUOTA_PRE_RESTORE,
        manual: QUOTA_MANUAL,
      },
      platform: Capacitor.isNativePlatform() ? 'android-capacitor' : 'android-local',
    }
  }

  // ---- Debounced Scheduler ----

  private clearTimers(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
  }

  markDirty(reason = 'mutation'): void {
    if (this.enabledCache === false) return
    if (!this.dirty) {
      this.firstDirtyAt = Date.now()
      this.maxWaitTimer = setTimeout(() => {
        void this.flushIfDirty('max-wait')
      }, this.maxWaitMs)
      ;(this.maxWaitTimer as unknown as { unref?: () => void })?.unref?.()
    }
    this.dirty = true
    this.dirtyReason = reason
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
    }
    this.debounceTimer = setTimeout(() => {
      void this.flushIfDirty('debounce')
    }, this.debounceMs)
    ;(this.debounceTimer as unknown as { unref?: () => void })?.unref?.()
  }

  async flushIfDirty(reason: SnapshotTrigger = 'background'): Promise<Record<string, unknown> | null> {
    this.clearTimers()
    if (!this.dirty) return null
    const enabled = await this.isEnabled()
    if (!enabled) return null
    this.dirty = false
    this.dirtyReason = ''
    this.firstDirtyAt = null
    try {
      return await this.createSnapshot({ trigger: reason, tier: 'realtime', force: false })
    } catch {
      if (!this.dirty) {
        this.dirty = true
        this.dirtyReason = reason
        this.firstDirtyAt = Date.now()
      }
      return null
    }
  }

  start(): void {
    if (this.startupTimer !== null) return
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null
      void (async () => {
        try {
          if (!(await this.isEnabled())) return
          const snaps = await this.scanSnapshots()
          if (!snaps.length) {
            await this.createSnapshot({ trigger: 'startup', tier: 'realtime', force: false })
            return
          }
          const latestTs = Date.parse(snaps[0].manifest.createdAt) || snaps[0].mtimeMs
          if (Date.now() - latestTs >= STARTUP_STALE_MS) {
            await this.createSnapshot({ trigger: 'startup', tier: 'realtime', force: false })
          }
        } catch {
          // Non-fatal startup check
        }
      })()
    }, this.startupDelayMs)
  }

  stop(): void {
    this.clearTimers()
    if (this.startupTimer !== null) {
      clearTimeout(this.startupTimer)
      this.startupTimer = null
    }
  }
}
