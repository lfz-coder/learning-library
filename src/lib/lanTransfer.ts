import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { Directory, Filesystem } from '@capacitor/filesystem'
import { exportLocalPayload, getLocalBackend, type OfflineDictionaryStatus, type ZipImportSummary } from './backend'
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

export interface LanPingInfo {
  ok: boolean
  host: string
  sourceCount: number
  hasDictionary: boolean
  dictionaryBytes: number
  latestApk: LanApkMeta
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

/** Pull a source ZIP from desktop LAN server, import into local SQLite+FS+FTS5, and always clean temp cache. */
export async function pullSourceFromLanDesktop(
  baseUrl: string,
  pairCode: string,
  sourceId: string,
  sourceName: string,
  onProgress?: (progress: LanTransferProgress) => void,
): Promise<ZipImportSummary> {
  const cleanBase = normalizeLanBaseUrl(baseUrl)
  const cleanCode = normalizePairCode(pairCode)
  const url = `${cleanBase}/lan/sources/${encodeURIComponent(sourceId)}/zip`
  const taskId = `pull-${Date.now()}`
  const safeFile = `${sourceId.replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now()}.zip`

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
      const router = await getLocalBackend()
      const summary = await router.importZip(raw, `${sourceName || sourceId}.zip`, true)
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
  const res = await fetch(url, { headers: { 'X-Pair-Code': cleanCode } })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(err?.error || `下载资料包失败 (HTTP ${res.status})`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  const router = await getLocalBackend()
  return router.importZip(bytes, `${sourceName || sourceId}.zip`, true)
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
