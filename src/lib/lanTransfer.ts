import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import {
  exportLocalPayload,
  getLocalBackend,
  type FileStore,
  type OfflineDictionaryStatus,
  type SingleSourceMetaPayload,
  type ZipImportOptions,
  type ZipImportSummary,
} from './backend'
import type { LocalBackendRouter } from './backend/localRouter'
import { getDesktopAuthHeaders, resolveDesktopUrl } from './desktopBridge'
import {
  cancelOfflineDictionaryDownloadNative,
  downloadAndInstallOfflineDictionaryNative,
} from './backend/offlineDictionary'

export interface LanApkMeta {
  available: boolean
  filename?: string
  sizeBytes?: number
  versionName?: string
  versionCode?: number
  sha256?: string
  updatedAt?: number
  source?: 'custom' | 'cache' | 'data' | 'dev-build' | ''
}

export interface DesktopLanStatus {
  enabled: boolean
  pairCode: string
  port: number
  lanIp: string
  urls: string[]
  primaryUrl: string
  expiresAt: number
  ttlSeconds: number
  hasDictionary: boolean
  dictionaryBytes: number
  latestApk: LanApkMeta
  configuredApkPath?: string
  apkCacheDir?: string
}

export interface LanCapabilities {
  supportsHotSnapshot?: boolean
  supportsMediaManifestPagination?: boolean
  supportsSingleSourceMeta?: boolean
}

export interface LanPingInfo {
  ok: boolean
  host: string
  sourceCount: number
  hasDictionary: boolean
  dictionaryBytes: number
  latestApk: LanApkMeta
  capabilities?: LanCapabilities
  supportsHotSnapshot?: boolean
  supportsMediaManifestPagination?: boolean
  supportsSingleSourceMeta?: boolean
}

export interface LanDesktopSource {
  id: string
  name: string
  description: string
  kind: string
  pageCount: number
  estimatedBytes: number
  imported: boolean
}

export interface LanPushSummary {
  ok: boolean
  sourceId: string
  sourceName: string
  duplicate?: boolean
  pagesImported: number
  assetsImported: number
}

export interface LanTransferProgress {
  taskId: string
  phase: 'downloading' | 'uploading' | 'importing' | 'done'
  loadedBytes: number
  totalBytes: number
  percent: number
}

export interface LanMediaManifestItem {
  relPath: string
  size: number
  sha256: string
  contentType: string
}

export interface LanMediaManifestResponse {
  sourceId: string | null
  totalFiles: number
  totalBytes: number
  offset?: number
  limit?: number | null
  hasMore?: boolean
  files: LanMediaManifestItem[]
}

export interface LanFullSyncProgress {
  stage: 'hot-snapshot' | 'media-scan' | 'media-sync' | 'reindex' | 'done'
  label: string
  percent: number
  media?: LanMediaDeltaProgress
}

export interface LanFullSyncResult {
  mode: 'merge' | 'replace'
  snapshotId: string
  preRestoreSnapshotId?: string
  restored: Record<string, unknown>
  media: LanMediaDeltaSyncResult
  reindexedSources: string[]
  cancelled: boolean
}

export interface PullSingleSourceOptions {
  estimatedBytes?: number
  supportsSingleSourceMeta?: boolean
  conflictMode?: 'update' | 'copy'
  signal?: AbortSignal
  router?: LocalBackendRouter
}

export const LARGE_SINGLE_SOURCE_BYTES = 50 * 1024 * 1024 // 50 MB threshold for zero-OOM streaming path
const MEDIA_MANIFEST_PAGE_LIMIT = 2000

export interface LanMediaDeltaScanResult {
  sourceId: string | null
  totalFiles: number
  totalBytes: number
  missingFiles: LanMediaManifestItem[]
  missingBytes: number
  skippedFiles: number
  skippedBytes: number
}

export interface LanMediaDeltaProgress {
  completedFiles: number
  totalFiles: number
  downloadedFiles: number
  skippedFiles: number
  downloadedBytes: number
  totalBytes: number
  currentFile: string
  percent: number
}

export interface LanMediaDeltaSyncResult {
  totalFiles: number
  downloadedFiles: number
  downloadedBytes: number
  skippedFiles: number
  skippedBytes: number
  failedFiles: Array<{ relPath: string; error: string }>
  cancelled: boolean
}

interface LanTransferPluginInterface {
  requestJson(options: {
    url: string
    method?: string
    headers?: Record<string, string>
    timeoutMs?: number
  }): Promise<{ status: number; ok: boolean; body: string }>
  downloadToCache(options: {
    url: string
    headers?: Record<string, string>
    filename?: string
    taskId?: string
    timeoutMs?: number
  }): Promise<{ relPath: string; bytes: number }>
  uploadCacheFile(options: {
    url: string
    relPath: string
    headers?: Record<string, string>
    taskId?: string
    timeoutMs?: number
  }): Promise<{ status: number; ok: boolean; body: string }>
  commitCacheFileToLibrary(options: {
    cacheRelPath: string
    targetRelPath: string
    expectedSize?: number
    expectedSha256?: string
  }): Promise<{ bytes: number; sha256: string }>
  deleteCacheFile(options: { relPath: string }): Promise<{ deleted: boolean }>
  cleanupCache(): Promise<{ cleaned: boolean }>
  cancelTransfer(options: { taskId: string }): Promise<{ cancelled: boolean }>
  addListener(
    eventName: 'lanTransferProgress',
    listenerFunc: (event: LanTransferProgress) => void,
  ): Promise<PluginListenerHandle>
}

const LanTransferNative = registerPlugin<LanTransferPluginInterface>('LanTransfer')

const SAVED_URL_KEY = 'learning-library:lan-transfer:url'

function isNativeAndroid(): boolean {
  return typeof window !== 'undefined' && Capacitor.isNativePlatform()
}

export function normalizeLanBaseUrl(raw: string): string {
  const trimmed = (raw || '').trim()
  if (!trimmed) {
    throw new Error('请输入电脑局域网连接地址（例如 http://192.168.1.10:8788）')
  }
  const hasExplicitScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  const withScheme = hasExplicitScheme ? trimmed : `http://${trimmed}`
  let parsed: URL
  try {
    parsed = new URL(withScheme)
  } catch {
    throw new Error('局域网地址格式无效，请检查 IP 与端口')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 局域网地址')
  }
  if (!parsed.hostname) {
    throw new Error('局域网地址缺少主机名或 IP')
  }
  return `${parsed.protocol}//${parsed.host}`
}

export function normalizePairCode(raw: string): string {
  const digits = (raw || '').replace(/\s+/g, '').trim()
  if (!/^\d{6}$/.test(digits)) {
    throw new Error('请输入电脑端显示的 6 位数字配对码')
  }
  return digits
}

export function loadSavedLanUrl(): string {
  if (typeof localStorage === 'undefined') return ''
  try {
    return localStorage.getItem(SAVED_URL_KEY) || ''
  } catch {
    return ''
  }
}

export function saveLanUrl(url: string): void {
  if (typeof localStorage === 'undefined') return
  try {
    const clean = url.trim()
    if (clean) localStorage.setItem(SAVED_URL_KEY, clean)
    else localStorage.removeItem(SAVED_URL_KEY)
  } catch {
    // Ignore storage quota / private mode errors
  }
}

export function clearSavedLanUrl(): void {
  saveLanUrl('')
}

// ==================== Desktop Management API (127.0.0.1:8787) ====================

async function desktopLanRequest<T>(path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<T> {
  const headers: Record<string, string> = {
    ...getDesktopAuthHeaders(path),
    ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
  }
  const res = await fetch(resolveDesktopUrl(path), {
    method,
    headers: Object.keys(headers).length ? headers : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const payload = await res.json().catch(() => null)
  if (!res.ok || !payload) {
    throw new Error(payload?.error || `局域网快传接口请求失败 (${res.status})`)
  }
  return payload as T
}

export function getDesktopLanStatus(): Promise<DesktopLanStatus> {
  return desktopLanRequest<DesktopLanStatus>('/api/lan-transfer/status', 'GET')
}

export function enableDesktopLanTransfer(ttlSeconds?: number): Promise<DesktopLanStatus> {
  return desktopLanRequest<DesktopLanStatus>(
    '/api/lan-transfer/enable',
    'POST',
    ttlSeconds ? { ttlSeconds } : {},
  )
}

export function disableDesktopLanTransfer(): Promise<DesktopLanStatus> {
  return desktopLanRequest<DesktopLanStatus>('/api/lan-transfer/disable', 'POST', {})
}

export function refreshDesktopLanCode(): Promise<DesktopLanStatus> {
  return desktopLanRequest<DesktopLanStatus>('/api/lan-transfer/refresh-code', 'POST', {})
}

export function setDesktopLanApkPath(apkPath: string): Promise<DesktopLanStatus> {
  return desktopLanRequest<DesktopLanStatus>('/api/lan-transfer/apk', 'POST', { path: apkPath })
}

// ==================== Mobile LAN Client ====================

async function lanJsonRequest<T>(
  baseUrl: string,
  path: string,
  pairCode: string,
  timeoutMs = 10000,
): Promise<T> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const fullUrl = `${cleanBase}${path}`
  const headers = { 'X-Pair-Code': cleanCode }

  if (isNativeAndroid()) {
    const res = await LanTransferNative.requestJson({
      url: fullUrl,
      method: 'GET',
      headers,
      timeoutMs,
    })
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = res.body ? (JSON.parse(res.body) as Record<string, unknown>) : null
    } catch {
      parsed = null
    }
    if (!res.ok || !parsed) {
      throw new Error(String(parsed?.error || `电脑端拒绝请求 (HTTP ${res.status})`))
    }
    return parsed as T
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(fullUrl, { method: 'GET', headers, signal: controller.signal })
    const parsed = await res.json().catch(() => null)
    if (!res.ok || !parsed) {
      throw new Error(parsed?.error || `电脑端拒绝请求 (HTTP ${res.status})`)
    }
    return parsed as T
  } finally {
    clearTimeout(timer)
  }
}

export function pingLanDesktop(baseUrl: string, pairCode: string): Promise<LanPingInfo> {
  return lanJsonRequest<LanPingInfo>(baseUrl, '/lan/ping', pairCode, 8000)
}

export async function listLanDesktopSources(baseUrl: string, pairCode: string): Promise<LanDesktopSource[]> {
  const payload = await lanJsonRequest<{ sources?: LanDesktopSource[] }>(baseUrl, '/lan/sources', pairCode, 12000)
  return Array.isArray(payload.sources) ? payload.sources : []
}

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i)
  }
  return bytes
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)))
  }
  return btoa(chunks.join(''))
}

async function writeCacheBytesChunked(relPath: string, data: Uint8Array): Promise<void> {
  const CHUNK = 3 * 1024 * 1024
  await Filesystem.writeFile({
    path: relPath,
    data: uint8ToBase64(data.subarray(0, CHUNK)),
    directory: Directory.Cache,
    recursive: true,
  })
  for (let offset = CHUNK; offset < data.length; offset += CHUNK) {
    await Filesystem.appendFile({
      path: relPath,
      data: uint8ToBase64(data.subarray(offset, offset + CHUNK)),
      directory: Directory.Cache,
    })
  }
}

export async function fetchLanSingleSourceMeta(
  baseUrl: string,
  pairCode: string,
  sourceId: string,
  options?: { includeHistory?: boolean },
): Promise<SingleSourceMetaPayload> {
  const qs = options?.includeHistory === false ? '?includeHistory=0' : ''
  return lanJsonRequest<SingleSourceMetaPayload>(
    baseUrl,
    `/lan/sources/${encodeURIComponent(sourceId)}/meta${qs}`,
    pairCode,
    30000,
  )
}

export async function fetchLanHotSnapshotBytes(
  baseUrl: string,
  pairCode: string,
  options?: {
    signal?: AbortSignal
    onProgress?: (progress: LanTransferProgress) => void
  },
): Promise<Uint8Array> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const url = `${cleanBase}/lan/hot-snapshot`
  const taskId = `hot-snap-${Date.now()}`

  if (options?.signal?.aborted) {
    throw new DOMException('已取消同步', 'AbortError')
  }

  if (isNativeAndroid()) {
    let listener: PluginListenerHandle | null = null
    let cacheRelPath = ''
    const onAbort = () => {
      void LanTransferNative.cancelTransfer({ taskId }).catch(() => {})
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (options?.onProgress) {
        listener = await LanTransferNative.addListener('lanTransferProgress', ev => {
          if (ev.taskId === taskId) options.onProgress?.(ev)
        })
      }
      const downloaded = await LanTransferNative.downloadToCache({
        url,
        headers: { 'X-Pair-Code': cleanCode },
        filename: `lan-hot-snap-${Date.now()}.koma-snap.zip`,
        taskId,
        timeoutMs: 60000,
      })
      cacheRelPath = downloaded.relPath
      if (options?.signal?.aborted) {
        throw new DOMException('已取消同步', 'AbortError')
      }
      const fileData = await Filesystem.readFile({
        path: cacheRelPath,
        directory: Directory.Cache,
      })
      return typeof fileData.data === 'string'
        ? base64ToUint8(fileData.data)
        : new Uint8Array(await fileData.data.arrayBuffer())
    } finally {
      options?.signal?.removeEventListener('abort', onAbort)
      if (listener) {
        await listener.remove().catch(() => {})
      }
      if (cacheRelPath) {
        await LanTransferNative.deleteCacheFile({ relPath: cacheRelPath }).catch(() => {})
      }
    }
  }

  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-Pair-Code': cleanCode },
    signal: options?.signal,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(err?.error || `拉取电脑热快照失败 (HTTP ${res.status})`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

/**
 * One-click full LAN sync:
 * 1. Pull hot snapshot (~1.7 MB, 14 DB tables) and restore via localAutoBackup (creates pre-restore safety snapshot).
 * 2. Scan and stream-sync missing cold disk files (pages/*.html, assets/*, .drawio, SVG, video, source/*.html, _media/*).
 * 3. Rebuild FTS5 search index for all active/synced sources so disk-based sources are immediately searchable.
 */
export async function runFullLanSync(
  baseUrl: string,
  pairCode: string,
  options?: {
    mode?: 'merge' | 'replace'
    signal?: AbortSignal
    router?: LocalBackendRouter
    verifySha256?: boolean
    onProgress?: (progress: LanFullSyncProgress) => void
  },
): Promise<LanFullSyncResult> {
  const mode: 'merge' | 'replace' = options?.mode === 'replace' ? 'replace' : 'merge'
  const signal = options?.signal
  const router = options?.router ?? (await getLocalBackend())

  options?.onProgress?.({
    stage: 'hot-snapshot',
    label: '1/3 正在拉取电脑热数据快照…',
    percent: 5,
  })
  const snapBytes = await fetchLanHotSnapshotBytes(baseUrl, pairCode, {
    signal,
    onProgress: ev => {
      options?.onProgress?.({
        stage: 'hot-snapshot',
        label: `1/3 正在拉取热数据快照 ${ev.percent}%…`,
        percent: Math.min(20, 5 + Math.round(ev.percent * 0.15)),
      })
    },
  })

  if (signal?.aborted) {
    throw new DOMException('已取消同步', 'AbortError')
  }

  options?.onProgress?.({
    stage: 'hot-snapshot',
    label: mode === 'replace' ? '1/3 正在备份手机数据并应用覆盖同步…' : '1/3 正在备份手机数据并合并 14 张业务表…',
    percent: 22,
  })
  const restoreRes = await router.importHotSnapshot(snapBytes, mode, { skipReindex: true })

  if (signal?.aborted) {
    return {
      mode,
      snapshotId: String(restoreRes.snapshotId || ''),
      preRestoreSnapshotId: restoreRes.preRestoreSnapshotId ? String(restoreRes.preRestoreSnapshotId) : undefined,
      restored: (restoreRes.restored as Record<string, unknown>) || {},
      media: {
        totalFiles: 0,
        downloadedFiles: 0,
        downloadedBytes: 0,
        skippedFiles: 0,
        skippedBytes: 0,
        failedFiles: [],
        cancelled: true,
      },
      reindexedSources: [],
      cancelled: true,
    }
  }

  options?.onProgress?.({
    stage: 'media-scan',
    label: '2/3 正在扫描缺失的正文与媒体文件…',
    percent: 28,
  })
  const scan = await scanLanMissingMedia(baseUrl, pairCode, {
    fileStore: router.fs,
    verifySha256: options?.verifySha256,
  })

  let mediaResult: LanMediaDeltaSyncResult
  const syncedSourceIds = new Set<string>()
  if (scan.missingFiles.length === 0) {
    mediaResult = {
      totalFiles: scan.totalFiles,
      downloadedFiles: 0,
      downloadedBytes: 0,
      skippedFiles: scan.skippedFiles,
      skippedBytes: scan.skippedBytes,
      failedFiles: [],
      cancelled: false,
    }
  } else {
    mediaResult = await syncMissingLanMedia(baseUrl, pairCode, {
      files: scan.missingFiles,
      fileStore: router.fs,
      signal,
      verifySha256: options?.verifySha256,
      onProgress: ev => {
        if (ev.currentFile && !ev.currentFile.startsWith('_media/')) {
          const top = ev.currentFile.split('/')[0]
          if (top) syncedSourceIds.add(top)
        }
        const pct = 30 + Math.round(ev.percent * 0.62)
        const name = ev.currentFile.split('/').pop() || ev.currentFile
        options?.onProgress?.({
          stage: 'media-sync',
          label: `2/3 流式补全正文与媒体 ${ev.completedFiles}/${ev.totalFiles}（${ev.percent}%）· ${name}`,
          percent: Math.min(92, pct),
          media: ev,
        })
      },
    })
    mediaResult.totalFiles = scan.totalFiles
    mediaResult.skippedFiles += scan.skippedFiles
    mediaResult.skippedBytes += scan.skippedBytes
  }

  // Step 3: Rebuild FTS5 full-text search index once after media sync.
  // If user cancelled mid-sync, skip full 34-source rebuild (only reindex partially synced sources if any).
  let reindexedSources: string[] = []
  if (mediaResult.cancelled) {
    const partialTargets = [...syncedSourceIds]
    if (partialTargets.length > 0 && mediaResult.downloadedFiles > 0) {
      reindexedSources = await router.reindexSources(partialTargets)
    }
  } else {
    options?.onProgress?.({
      stage: 'reindex',
      label: '3/3 正在重建全文检索索引…',
      percent: 95,
    })
    reindexedSources = await router.reindexSources()
  }

  options?.onProgress?.({
    stage: 'done',
    label: '完整同步完成',
    percent: 100,
  })

  return {
    mode,
    snapshotId: String(restoreRes.snapshotId || ''),
    preRestoreSnapshotId: restoreRes.preRestoreSnapshotId ? String(restoreRes.preRestoreSnapshotId) : undefined,
    restored: (restoreRes.restored as Record<string, unknown>) || {},
    media: mediaResult,
    reindexedSources,
    cancelled: mediaResult.cancelled,
  }
}

/**
 * Pull a single source from desktop LAN server into local SQLite+FS+FTS5.
 * - Uses zero-OOM streaming channel (`GET /lan/sources/<id>/meta` + `syncMissingLanMedia(sourceId)` + `reindexSources`)
 *   whenever the desktop supports `/meta` (or for >=50 MB large sources) and `conflictMode !== 'copy'`.
 * - Falls back to `/lan/sources/<id>/zip` for older desktops or explicit copy mode, and always cleans temp cache.
 */
export async function pullSourceFromLanDesktop(
  baseUrl: string,
  pairCode: string,
  sourceId: string,
  sourceName: string,
  onProgress?: (progress: LanTransferProgress) => void,
  options?: PullSingleSourceOptions,
): Promise<ZipImportSummary> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const conflictMode = options?.conflictMode === 'copy' ? 'copy' : 'update'
  const router = options?.router ?? (await getLocalBackend())
  const taskId = `pull-${Date.now()}`

  const preferStreamingMeta =
    conflictMode !== 'copy' &&
    (Boolean(options?.supportsSingleSourceMeta) || (options?.estimatedBytes ?? 0) >= LARGE_SINGLE_SOURCE_BYTES)

  if (preferStreamingMeta) {
    try {
      onProgress?.({
        taskId,
        phase: 'downloading',
        loadedBytes: 0,
        totalBytes: options?.estimatedBytes ?? 0,
        percent: 5,
      })
      let meta: SingleSourceMetaPayload
      try {
        meta = await fetchLanSingleSourceMeta(cleanBase, cleanCode, sourceId)
      } catch (metaErr) {
        const metaMsg = metaErr instanceof Error ? metaErr.message : String(metaErr || '')
        if (/响应体超过限制|exceeded|too large/i.test(metaMsg)) {
          meta = await fetchLanSingleSourceMeta(cleanBase, cleanCode, sourceId, { includeHistory: false })
        } else {
          throw metaErr
        }
      }
      const summary = await router.importSingleSourceMeta(meta, { skipReindex: true })
      onProgress?.({
        taskId,
        phase: 'downloading',
        loadedBytes: 0,
        totalBytes: options?.estimatedBytes ?? 0,
        percent: 15,
      })
      const mediaRes = await syncMissingLanMedia(cleanBase, cleanCode, {
        sourceId,
        fileStore: router.fs,
        signal: options?.signal,
        onProgress: ev => {
          const pct = 15 + Math.round(ev.percent * 0.78)
          onProgress?.({
            taskId,
            phase: 'downloading',
            loadedBytes: ev.downloadedBytes,
            totalBytes: ev.totalBytes,
            percent: Math.min(93, pct),
          })
        },
      })
      if (mediaRes.cancelled) {
        throw new DOMException('已取消拉取', 'AbortError')
      }
      if (mediaRes.failedFiles.length > 0) {
        const first = mediaRes.failedFiles[0]
        throw new Error(`部分媒体文件同步失败（${mediaRes.failedFiles.length} 个）：${first.relPath} - ${first.error}`)
      }
      onProgress?.({
        taskId,
        phase: 'importing',
        loadedBytes: mediaRes.downloadedBytes,
        totalBytes: mediaRes.downloadedBytes,
        percent: 96,
      })
      await router.reindexSources([summary.sourceId])
      onProgress?.({
        taskId,
        phase: 'done',
        loadedBytes: mediaRes.downloadedBytes,
        totalBytes: mediaRes.downloadedBytes,
        percent: 100,
      })
      return {
        ...summary,
        assetsImported: mediaRes.downloadedFiles + mediaRes.skippedFiles,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err || '')
      const isNotFound = /\(HTTP 404\)|Not found/i.test(msg)
      // Only fall back to legacy /zip when desktop doesn't support /meta yet (404)
      if (!isNotFound || (options?.estimatedBytes ?? 0) >= LARGE_SINGLE_SOURCE_BYTES) {
        throw err
      }
    }
  }

  const url = `${cleanBase}/lan/sources/${encodeURIComponent(sourceId)}/zip`
  const safeFile = `${sourceId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}.zip`
  const importOpts: ZipImportOptions = { lan: true, conflictMode }

  if (isNativeAndroid()) {
    let listener: PluginListenerHandle | null = null
    let cacheRelPath = ''
    try {
      if (onProgress) {
        listener = await LanTransferNative.addListener('lanTransferProgress', ev => {
          if (ev.taskId === taskId) onProgress(ev)
        })
      }
      const downloaded = await LanTransferNative.downloadToCache({
        url,
        headers: { 'X-Pair-Code': cleanCode },
        filename: safeFile,
        taskId,
        timeoutMs: 120000,
      })
      cacheRelPath = downloaded.relPath
      onProgress?.({
        taskId,
        phase: 'importing',
        loadedBytes: downloaded.bytes,
        totalBytes: downloaded.bytes,
        percent: 95,
      })
      const fileData = await Filesystem.readFile({
        path: cacheRelPath,
        directory: Directory.Cache,
      })
      const raw = typeof fileData.data === 'string' ? base64ToUint8(fileData.data) : new Uint8Array(await fileData.data.arrayBuffer())
      const summary = await router.importZip(raw, `${sourceName || sourceId}.zip`, importOpts)
      onProgress?.({
        taskId,
        phase: 'done',
        loadedBytes: downloaded.bytes,
        totalBytes: downloaded.bytes,
        percent: 100,
      })
      return summary
    } finally {
      if (listener) {
        await listener.remove().catch(() => {})
      }
      if (cacheRelPath) {
        await LanTransferNative.deleteCacheFile({ relPath: cacheRelPath }).catch(() => {})
      }
    }
  }

  // Non-native fallback (Node/browser local-mode tests)
  const res = await fetch(url, { headers: { 'X-Pair-Code': cleanCode }, signal: options?.signal })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(err?.error || `下载资料包失败 (HTTP ${res.status})`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  return router.importZip(bytes, `${sourceName || sourceId}.zip`, importOpts)
}

/** Package a local mobile source as offline ZIP, stream-upload to desktop LAN server, and always clean temp cache. */
export async function pushSourceToLanDesktop(
  baseUrl: string,
  pairCode: string,
  sourceId: string,
  onProgress?: (progress: LanTransferProgress) => void,
): Promise<LanPushSummary> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const taskId = `push-${Date.now()}`

  const exported = await exportLocalPayload(`/api/sources/${encodeURIComponent(sourceId)}/export?format=zip`)
  if (!exported.bytes || exported.bytes.byteLength === 0) {
    throw new Error('导出本地资料包为空，无法上传')
  }

  const uploadUrl = `${cleanBase}/lan/import-zip`
  const encodedName = encodeURIComponent(exported.filename || `${sourceId}.zip`)

  if (isNativeAndroid()) {
    const relPath = `lan_tmp/push-${Date.now()}.zip`
    let listener: PluginListenerHandle | null = null
    try {
      await writeCacheBytesChunked(relPath, exported.bytes)
      if (onProgress) {
        listener = await LanTransferNative.addListener('lanTransferProgress', ev => {
          if (ev.taskId === taskId) onProgress(ev)
        })
      }
      const res = await LanTransferNative.uploadCacheFile({
        url: uploadUrl,
        relPath,
        headers: {
          'X-Pair-Code': cleanCode,
          'X-Filename': encodedName,
        },
        taskId,
        timeoutMs: 120000,
      })
      const parsed = res.body ? JSON.parse(res.body) : null
      if (!res.ok || !parsed) {
        throw new Error(parsed?.error || `上传到电脑失败 (HTTP ${res.status})`)
      }
      return parsed as LanPushSummary
    } finally {
      if (listener) {
        await listener.remove().catch(() => {})
      }
      await LanTransferNative.deleteCacheFile({ relPath }).catch(() => {})
    }
  }

  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'X-Pair-Code': cleanCode,
      'X-Filename': encodedName,
    },
    body: new Uint8Array(exported.bytes),
  })
  const parsed = await res.json().catch(() => null)
  if (!res.ok || !parsed) {
    throw new Error(parsed?.error || `上传到电脑失败 (HTTP ${res.status})`)
  }
  return parsed as LanPushSummary
}

/** Stream ecdict.db from desktop LAN server directly into Android OfflineDictionaryPlugin (zero JS heap). */
export async function syncDictionaryFromLanDesktop(
  baseUrl: string,
  pairCode: string,
  onProgress?: (progress: { loadedBytes: number; totalBytes: number; percent: number }) => void,
): Promise<OfflineDictionaryStatus> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  return downloadAndInstallOfflineDictionaryNative(
    `${cleanBase}/lan/dictionary/ecdict.db`,
    { 'X-Pair-Code': cleanCode },
    onProgress,
  )
}

export async function cancelLanDictionarySync(): Promise<void> {
  await cancelOfflineDictionaryDownloadNative()
}

export async function cleanupLanTransferCache(): Promise<void> {
  if (!isNativeAndroid()) return
  await LanTransferNative.cleanupCache().catch(() => {})
}

// ==================== LAN Large Media Delta Sync (Android <-> PC) ====================

const MAX_JS_SHA256_BYTES = 32 * 1024 * 1024 // Avoid loading huge >32 MB blobs into JS heap when verifying SHA-256
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

class LanMediaHttpError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = 'LanMediaHttpError'
    this.status = status
  }
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string | null> {
  const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : undefined
  if (!subtle) return null
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const digest = await subtle.digest('SHA-256', copy.buffer)
  const out = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < out.length; i++) {
    hex += out[i].toString(16).padStart(2, '0')
  }
  return hex
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (err instanceof Error) {
    return err.name === 'AbortError' || /已取消/.test(err.message)
  }
  return false
}

function isNonRetryableMediaError(err: unknown): boolean {
  if (err instanceof LanMediaHttpError) {
    return err.status === 401 || err.status === 403 || err.status === 404 || err.status === 400
  }
  if (err instanceof Error && /\(HTTP (400|401|403|404)\)/.test(err.message)) {
    return true
  }
  return false
}

function isAuthExpiredError(err: unknown): boolean {
  if (err instanceof LanMediaHttpError) return err.status === 401
  if (err instanceof Error && /\(HTTP 401\)/.test(err.message)) return true
  return false
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消媒体补全', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('已取消媒体补全', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const SAFE_MEDIA_SOURCE_ID_RE = /^[A-Za-z0-9._-]+$/

/**
 * Strictly validate a LAN media `relPath` before any local disk read/write.
 * Returns `null` if valid, or a human-readable rejection reason if invalid.
 */
export function validateLanMediaRelPath(relPath: string, expectedSourceId?: string): string | null {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return '媒体路径为空'
  }
  if (relPath !== relPath.trim()) {
    return '媒体路径包含首尾空白字符'
  }
  if (
    relPath.includes('\\') ||
    relPath.startsWith('/') ||
    relPath.endsWith('/') ||
    relPath.includes('//') ||
    /^[A-Za-z]:/.test(relPath)
  ) {
    return '检测到非法媒体路径'
  }
  for (let i = 0; i < relPath.length; i++) {
    if (relPath.charCodeAt(i) < 32) {
      return '媒体路径包含控制字符'
    }
  }
  const parts = relPath.split('/')
  if (parts.length < 2 || parts.some(p => !p || p === '.' || p === '..')) {
    return '检测到路径穿越或无效媒体路径'
  }
  const leaf = parts[parts.length - 1]
  const leafLower = leaf.toLowerCase()
  if (
    leafLower === '.ds_store' ||
    leafLower === 'thumbs.db' ||
    leafLower.endsWith('.tmp') ||
    leafLower.endsWith('.part')
  ) {
    return '不允许同步系统或临时文件'
  }
  const top = parts[0]
  if (expectedSourceId) {
    if (top !== expectedSourceId) {
      return `媒体路径跨源越界（期望 ${expectedSourceId}，实际 ${top}）`
    }
  }
  if (top !== '_media') {
    if (top.startsWith('.') || !SAFE_MEDIA_SOURCE_ID_RE.test(top)) {
      return '非法的资料源目录名'
    }
    if (parts[1].toLowerCase() === 'versions') {
      return '不允许同步历史版本归档目录'
    }
    if (parts[1].toLowerCase() === 'source') {
      if (parts.length !== 3 || parts[2].startsWith('.') || !/\.(?:html|htm)$/i.test(parts[2])) {
        return '不允许同步非合规 source 文件'
      }
    }
  }
  return null
}

export async function fetchLanMediaManifest(
  baseUrl: string,
  pairCode: string,
  sourceId?: string,
  pageLimit = MEDIA_MANIFEST_PAGE_LIMIT,
): Promise<LanMediaManifestResponse> {
  const baseParams = new URLSearchParams()
  if (sourceId) baseParams.set('sourceId', sourceId)
  baseParams.set('offset', '0')
  baseParams.set('limit', String(pageLimit))

  const first = await lanJsonRequest<LanMediaManifestResponse>(
    baseUrl,
    `/lan/media-manifest?${baseParams.toString()}`,
    pairCode,
    45000,
  )
  const deduped = new Map<string, LanMediaManifestItem>()
  const firstFiles = Array.isArray(first?.files) ? first.files : []
  for (const item of firstFiles) {
    if (item && typeof item.relPath === 'string' && !deduped.has(item.relPath)) {
      deduped.set(item.relPath, item)
    }
  }
  let hasMore = Boolean(first?.hasMore)
  let nextOffset = firstFiles.length

  // Guard against misbehaving servers with a hard safety page limit
  let guard = 0
  while (hasMore && guard < 200) {
    guard++
    const params = new URLSearchParams()
    if (sourceId) params.set('sourceId', sourceId)
    params.set('offset', String(nextOffset))
    params.set('limit', String(pageLimit))
    const page = await lanJsonRequest<LanMediaManifestResponse>(
      baseUrl,
      `/lan/media-manifest?${params.toString()}`,
      pairCode,
      45000,
    )
    const pageFiles = Array.isArray(page?.files) ? page.files : []
    if (!pageFiles.length) break
    for (const item of pageFiles) {
      if (item && typeof item.relPath === 'string' && !deduped.has(item.relPath)) {
        deduped.set(item.relPath, item)
      }
    }
    nextOffset += pageFiles.length
    hasMore = Boolean(page?.hasMore)
  }

  const allFiles = Array.from(deduped.values())
  const totalBytes = typeof first?.totalBytes === 'number'
    ? first.totalBytes
    : allFiles.reduce((acc, item) => acc + (Number(item.size) || 0), 0)
  return {
    sourceId: first?.sourceId ?? (sourceId || null),
    totalFiles: allFiles.length,
    totalBytes,
    offset: 0,
    limit: null,
    hasMore: false,
    files: allFiles,
  }
}

async function resolveTargetFileStore(override?: FileStore): Promise<FileStore> {
  if (override) return override
  const router = await getLocalBackend()
  return router.fs
}

async function localFileMatches(
  fileStore: FileStore,
  item: LanMediaManifestItem,
  verifySha256 = false,
): Promise<boolean> {
  const expectedSize = Number(item.size) || 0
  if (typeof fileStore.statSize === 'function') {
    const localSize = await fileStore.statSize(item.relPath)
    if (localSize === null || localSize !== expectedSize) return false
    if (!verifySha256) return true
  } else {
    const exists = await fileStore.exists(item.relPath)
    if (!exists) return false
    const existing = await fileStore.readBytes(item.relPath)
    if (existing === null || existing.byteLength !== expectedSize) return false
    if (!verifySha256) return true
    if (item.sha256 && SHA256_HEX_RE.test(item.sha256) && existing.byteLength <= MAX_JS_SHA256_BYTES) {
      const actual = await computeSha256Hex(existing)
      if (actual && actual.toLowerCase() !== item.sha256.toLowerCase()) return false
    }
    return true
  }

  // Optional deep SHA-256 verification for detecting same-size corrupted local files
  if (verifySha256 && item.sha256 && SHA256_HEX_RE.test(item.sha256) && expectedSize <= MAX_JS_SHA256_BYTES) {
    const existing = await fileStore.readBytes(item.relPath)
    if (existing === null || existing.byteLength !== expectedSize) return false
    const actual = await computeSha256Hex(existing)
    if (actual && actual.toLowerCase() !== item.sha256.toLowerCase()) return false
  }
  return true
}

/**
 * Scan desktop media manifest and diff against local CapacitorFileStore.statSize(relPath)
 * (or optional SHA-256 deep check when `verifySha256` is true).
 * Returns missing/mismatched files and already-present skipped stats.
 */
export async function scanLanMissingMedia(
  baseUrl: string,
  pairCode: string,
  options?: {
    sourceId?: string
    fileStore?: FileStore
    verifySha256?: boolean
  },
): Promise<LanMediaDeltaScanResult> {
  const manifest = await fetchLanMediaManifest(baseUrl, pairCode, options?.sourceId)
  const fileStore = await resolveTargetFileStore(options?.fileStore)
  const verifySha256 = Boolean(options?.verifySha256)

  const missingFiles: LanMediaManifestItem[] = []
  let missingBytes = 0
  let skippedFiles = 0
  let skippedBytes = 0

  for (const item of manifest.files) {
    if (validateLanMediaRelPath(item.relPath, options?.sourceId) !== null) {
      continue
    }
    const size = Number(item.size) || 0
    const matched = await localFileMatches(fileStore, item, verifySha256)
    if (matched) {
      skippedFiles += 1
      skippedBytes += size
    } else {
      missingFiles.push(item)
      missingBytes += size
    }
  }

  return {
    sourceId: manifest.sourceId,
    totalFiles: manifest.files.length,
    totalBytes: manifest.totalBytes,
    missingFiles,
    missingBytes,
    skippedFiles,
    skippedBytes,
  }
}

async function downloadAndWriteSingleMediaFileOnce(
  cleanBase: string,
  cleanCode: string,
  item: LanMediaManifestItem,
  fileStore: FileStore,
  signal?: AbortSignal,
  onFileBytes?: (loadedBytes: number) => void,
  expectedSourceId?: string,
): Promise<void> {
  const pathErr = validateLanMediaRelPath(item.relPath, expectedSourceId)
  if (pathErr) {
    throw new LanMediaHttpError(pathErr, 403)
  }
  const url = `${cleanBase}/lan/media-file?path=${encodeURIComponent(item.relPath)}`
  if (signal?.aborted) {
    throw new DOMException('已取消媒体补全', 'AbortError')
  }

  if (isNativeAndroid()) {
    const taskId = `media-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    const safeFile = item.relPath.split('/').pop()?.replace(/[^a-zA-Z0-9._-]/g, '_') || 'media.bin'
    let cacheRelPath = ''
    let listener: PluginListenerHandle | null = null
    const onAbort = () => {
      void LanTransferNative.cancelTransfer({ taskId }).catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (onFileBytes) {
        listener = await LanTransferNative.addListener('lanTransferProgress', ev => {
          if (ev.taskId === taskId && typeof ev.loadedBytes === 'number') {
            onFileBytes(ev.loadedBytes)
          }
        })
      }
      const downloaded = await LanTransferNative.downloadToCache({
        url,
        headers: { 'X-Pair-Code': cleanCode },
        filename: safeFile,
        taskId,
        timeoutMs: 120000,
      })
      cacheRelPath = downloaded.relPath
      if (signal?.aborted) {
        throw new DOMException('已取消媒体补全', 'AbortError')
      }
      if (typeof item.size === 'number' && item.size >= 0 && downloaded.bytes !== item.size) {
        throw new Error(`媒体文件大小不匹配（期望 ${item.size}，实收 ${downloaded.bytes}）`)
      }

      // Preferred path: zero WebView heap native streaming verification + atomic publish into filesDir/content/
      try {
        await LanTransferNative.commitCacheFileToLibrary({
          cacheRelPath,
          targetRelPath: item.relPath,
          expectedSize: typeof item.size === 'number' ? item.size : undefined,
          expectedSha256: item.sha256 && SHA256_HEX_RE.test(item.sha256) ? item.sha256 : undefined,
        })
        cacheRelPath = '' // Already deleted on native commit
        return
      } catch (commitErr) {
        const msg = commitErr instanceof Error ? commitErr.message : String(commitErr || '')
        const code = (commitErr as { code?: string } | null)?.code
        const isUnimplemented =
          code === 'UNIMPLEMENTED' || /not implemented|UNIMPLEMENTED/i.test(msg)
        if (!isUnimplemented) {
          throw commitErr
        }
      }

      // Legacy APK fallback (only if running an older APK without commitCacheFileToLibrary)
      const { uri } = await Filesystem.getUri({
        directory: Directory.Cache,
        path: cacheRelPath,
      })
      const webUrl = Capacitor.convertFileSrc(uri)
      const localRes = await fetch(webUrl, { signal })
      if (!localRes.ok) {
        throw new Error(`读取临时媒体缓存失败 (HTTP ${localRes.status})`)
      }
      const blob = await localRes.blob()
      if (typeof fileStore.writeBlob === 'function') {
        await fileStore.writeBlob(item.relPath, blob)
      } else {
        await fileStore.writeBytes(item.relPath, new Uint8Array(await blob.arrayBuffer()))
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (listener) {
        await listener.remove().catch(() => {})
      }
      if (cacheRelPath) {
        await LanTransferNative.deleteCacheFile({ relPath: cacheRelPath }).catch(() => {})
      }
    }
    return
  }

  // Non-native (Web / Node tests): stream response as Blob directly into fileStore.writeBlob
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-Pair-Code': cleanCode },
    signal,
  })
  if (!res.ok) {
    const errPayload = await res.json().catch(() => null)
    throw new LanMediaHttpError(
      errPayload?.error || `下载媒体失败 (HTTP ${res.status})`,
      res.status,
    )
  }
  const blob = await res.blob()
  if (signal?.aborted) {
    throw new DOMException('已取消媒体补全', 'AbortError')
  }
  if (typeof item.size === 'number' && item.size >= 0 && blob.size !== item.size) {
    throw new Error(`媒体文件大小不匹配（期望 ${item.size}，实收 ${blob.size}）`)
  }
  if (item.sha256 && SHA256_HEX_RE.test(item.sha256) && blob.size <= MAX_JS_SHA256_BYTES) {
    const rawBytes = new Uint8Array(await blob.arrayBuffer())
    const actualSha = await computeSha256Hex(rawBytes)
    if (actualSha && actualSha.toLowerCase() !== item.sha256.toLowerCase()) {
      throw new Error('媒体文件 SHA-256 校验失败，可能传输损坏')
    }
    if (typeof fileStore.writeBlob === 'function') {
      await fileStore.writeBlob(item.relPath, new Blob([rawBytes], { type: blob.type }))
    } else {
      await fileStore.writeBytes(item.relPath, rawBytes)
    }
    return
  }
  if (typeof fileStore.writeBlob === 'function') {
    await fileStore.writeBlob(item.relPath, blob)
  } else {
    await fileStore.writeBytes(item.relPath, new Uint8Array(await blob.arrayBuffer()))
  }
}

async function downloadAndWriteSingleMediaFile(
  cleanBase: string,
  cleanCode: string,
  item: LanMediaManifestItem,
  fileStore: FileStore,
  signal?: AbortSignal,
  options?: {
    maxRetries?: number
    retryBaseDelayMs?: number
    onFileBytes?: (loadedBytes: number) => void
    expectedSourceId?: string
  },
): Promise<void> {
  const maxRetries = Math.max(0, Math.min(4, options?.maxRetries ?? 2))
  const retryBaseDelayMs = Math.max(0, options?.retryBaseDelayMs ?? 400)
  let lastErr: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await downloadAndWriteSingleMediaFileOnce(
        cleanBase,
        cleanCode,
        item,
        fileStore,
        signal,
        options?.onFileBytes,
        options?.expectedSourceId,
      )
      return
    } catch (err) {
      lastErr = err
      if (isAbortError(err, signal) || isNonRetryableMediaError(err) || attempt >= maxRetries) {
        throw err
      }
      options?.onFileBytes?.(0)
      await sleepAbortable(retryBaseDelayMs * (attempt + 1), signal)
    }
  }
  throw lastErr
}

/**
 * Incrementally download missing media files from PC LAN server and write natively (zero WebView heap)
 * or via `fileStore.writeBlob`. Supports AbortSignal cancellation, transient retries, SHA-256 verification,
 * and automatic resume skipping.
 */
export async function syncMissingLanMedia(
  baseUrl: string,
  pairCode: string,
  options?: {
    sourceId?: string
    files?: LanMediaManifestItem[]
    fileStore?: FileStore
    signal?: AbortSignal
    verifySha256?: boolean
    maxRetries?: number
    retryBaseDelayMs?: number
    onProgress?: (progress: LanMediaDeltaProgress) => void
  },
): Promise<LanMediaDeltaSyncResult> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const fileStore = await resolveTargetFileStore(options?.fileStore)
  const signal = options?.signal
  const verifySha256 = Boolean(options?.verifySha256)

  let targetFiles: LanMediaManifestItem[]
  let preSkippedFiles = 0
  let preSkippedBytes = 0

  if (options?.files) {
    targetFiles = options.files
  } else {
    const scan = await scanLanMissingMedia(cleanBase, cleanCode, {
      sourceId: options?.sourceId,
      fileStore,
      verifySha256,
    })
    targetFiles = scan.missingFiles
    preSkippedFiles = scan.skippedFiles
    preSkippedBytes = scan.skippedBytes
  }

  const totalFiles = targetFiles.length
  const totalBytes = targetFiles.reduce((acc, f) => acc + (Number(f.size) || 0), 0)
  let completedFiles = 0
  let downloadedFiles = 0
  let downloadedBytes = 0
  let skippedFiles = preSkippedFiles
  let skippedBytes = preSkippedBytes
  const failedFiles: Array<{ relPath: string; error: string }> = []
  let cancelled = false

  const emitProgress = (currentFile: string, inFlightBytes = 0) => {
    const effectiveBytes = Math.min(totalBytes, downloadedBytes + Math.max(0, inFlightBytes))
    let percent = 100
    if (totalBytes > 0) {
      percent = Math.min(100, Math.round((effectiveBytes / totalBytes) * 100))
    } else if (totalFiles > 0) {
      percent = Math.min(100, Math.round((completedFiles / totalFiles) * 100))
    }
    options?.onProgress?.({
      completedFiles,
      totalFiles,
      downloadedFiles,
      skippedFiles,
      downloadedBytes: effectiveBytes,
      totalBytes,
      currentFile,
      percent,
    })
  }

  for (const item of targetFiles) {
    if (signal?.aborted) {
      cancelled = true
      break
    }

    const pathErr = validateLanMediaRelPath(item.relPath, options?.sourceId)
    if (pathErr) {
      failedFiles.push({ relPath: item.relPath, error: pathErr })
      completedFiles += 1
      emitProgress(item.relPath)
      continue
    }

    const size = Number(item.size) || 0
    // Re-check right before download so interrupted sessions seamlessly skip already-present files.
    const alreadyThere = await localFileMatches(fileStore, item, verifySha256)
    if (alreadyThere) {
      skippedFiles += 1
      skippedBytes += size
      completedFiles += 1
      emitProgress(item.relPath)
      continue
    }

    emitProgress(item.relPath, 0)
    try {
      await downloadAndWriteSingleMediaFile(cleanBase, cleanCode, item, fileStore, signal, {
        maxRetries: options?.maxRetries,
        retryBaseDelayMs: options?.retryBaseDelayMs,
        onFileBytes: loaded => emitProgress(item.relPath, Math.min(size, loaded)),
        expectedSourceId: options?.sourceId,
      })
      downloadedFiles += 1
      downloadedBytes += size
      completedFiles += 1
      emitProgress(item.relPath)
    } catch (err) {
      if (isAbortError(err, signal)) {
        cancelled = true
        break
      }
      if (isAuthExpiredError(err)) {
        failedFiles.push({
          relPath: item.relPath,
          error: '配对码已失效或电脑端快传已关闭，请重新连接',
        })
        completedFiles += 1
        emitProgress(item.relPath)
        break
      }
      failedFiles.push({
        relPath: item.relPath,
        error: err instanceof Error ? err.message : '下载失败',
      })
      completedFiles += 1
      emitProgress(item.relPath)
    }
  }

  return {
    totalFiles: totalFiles + preSkippedFiles,
    downloadedFiles,
    downloadedBytes,
    skippedFiles,
    skippedBytes,
    failedFiles,
    cancelled,
  }
}
