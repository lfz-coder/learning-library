import { recoverFiles } from './fileCommit'
import { App as CapacitorApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import { CapacitorFileStore, decodeContentUrlToRelPath, encodeContentRelPath } from './capacitorFs'
import { CapacitorSqliteExecutor, serializeSql } from './capacitorSqlite'
import { LocalBackendRouter } from './localRouter'
import { runMigrations } from './migrations'
import { cleanupExportCache } from './nativeShare'
import type { LocalExportPayload } from './localExport'
import type { LocalChapterImportResult, LocalImportSummary } from './localImport'
import type { OfflineDictionaryStatus } from './offlineDictionary'
import {
  getDesktopAuthHeaders,
  initDesktopBridge,
  resolveDesktopUrl,
} from '../desktopBridge'
import type { BackendMode, BackendResponse } from './types'
import type { ZipImportSummary } from './zipImport'

export { UnsupportedFeatureError } from './types'
export {
  SUPPORTED_LOCAL_IMPORT_ACCEPT,
  SUPPORTED_LOCAL_IMPORT_EXTENSIONS,
  SUPPORTED_LOCAL_REUPLOAD_ACCEPT,
  SUPPORTED_LOCAL_REUPLOAD_EXTENSIONS,
} from './localImport'
export type { BackendMode, BackendResponse, FileStore, SqlExecutor } from './types'
export type { SingleSourceMetaPayload, ZipImportOptions, ZipImportSummary } from './zipImport'
export type { LocalChapterImportResult, LocalImportFormat, LocalImportSummary } from './localImport'
export type { LocalExportPayload } from './localExport'
export type { OfflineDictionaryStatus } from './offlineDictionary'

let localRouterPromise: Promise<LocalBackendRouter> | null = null
let localFsInstance: CapacitorFileStore | null = null

export function getBackendMode(): BackendMode {
  if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
    return 'local'
  }
  const envMode = (import.meta as unknown as { env?: Record<string, string> }).env?.VITE_BACKEND_MODE
  if (envMode === 'local') return 'local'
  return 'http'
}

export function isLocalBackend(): boolean {
  return getBackendMode() === 'local'
}

export async function getLocalBackend(): Promise<LocalBackendRouter> {
  if (!localRouterPromise) {
    localRouterPromise = (async () => {
      const connection = new CapacitorSqliteExecutor()
      await connection.open()
      const db = serializeSql(connection)
      await runMigrations(db)
      const fs = new CapacitorFileStore()
      await fs.init()
      await db.execute('CREATE TABLE IF NOT EXISTS pending_files(id TEXT PRIMARY KEY, path TEXT UNIQUE, size INTEGER, checksum TEXT)')
      await fs.sweepIncoming(new Set((await db.query<{ id: string }>('SELECT id FROM pending_files')).map(r => r.id)))
      await recoverFiles(db, fs.publisher)
      localFsInstance = fs
      // Serialize whole requests, including read-modify-write operations on page state.
      let tail = Promise.resolve()
      return new Proxy(new LocalBackendRouter(db, fs), {
        get(target, key) {
          const method = Reflect.get(target, key)
          if (typeof method !== 'function') return method
          return (...args: unknown[]) => {
            const next = tail.then(() => {
              if (fs.blocked) throw new Error('资料恢复未完成，请检查磁盘空间后重启应用')
              return method.apply(target, args)
            })
            tail = next.then(() => {}, () => {})
            return next
          }
        },
      })
    })()
    // A transient failure (e.g. storage busy on first launch) must not poison every later call.
    localRouterPromise.catch(() => {
      localRouterPromise = null
    })
  }
  return localRouterPromise
}

let lifecycleBound = false

export async function initBackend(): Promise<void> {
  if (isLocalBackend()) {
    const router = await getLocalBackend()
    router.autoBackup.start()
    if (!lifecycleBound) {
      lifecycleBound = true
      if (typeof window !== 'undefined' && Capacitor.isNativePlatform()) {
        void CapacitorApp.addListener('appStateChange', ({ isActive }) => {
          if (!isActive) {
            void router.autoBackup.flushIfDirty('background')
          }
        }).catch(() => {})
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') {
            void router.autoBackup.flushIfDirty('background')
          }
        })
      }
    }
    void cleanupExportCache(5 * 60 * 1000)
    return
  }
  await initDesktopBridge()
}

export function resolveContentUrl(urlOrRelPath: string): string {
  const rawRel = decodeContentUrlToRelPath(urlOrRelPath)
  if (!isLocalBackend()) {
    return resolveDesktopUrl(`/content/${encodeContentRelPath(rawRel)}`)
  }
  if (localFsInstance) {
    return localFsInstance.toPublicUrl(rawRel)
  }
  return `/content/${encodeContentRelPath(rawRel)}`
}

export async function readLocalContentText(relPath: string): Promise<string | null> {
  const router = await getLocalBackend()
  return router.readContentText(relPath)
}

export async function importOfflineZipFile(file: File): Promise<ZipImportSummary> {
  const router = await getLocalBackend()
  const buf = await file.arrayBuffer()
  return router.importZip(new Uint8Array(buf), file.name || 'offline-package.zip')
}

export async function importLocalFile(
  file: File,
  options?: { replaceSourceId?: string },
): Promise<LocalImportSummary> {
  const router = await getLocalBackend()
  return router.importLocalFile(file, file.name || 'document', options)
}

export async function importLocalChapterFile(
  sourceId: string,
  file: File,
  options?: { parentId?: string | null; title?: string },
): Promise<LocalChapterImportResult> {
  const router = await getLocalBackend()
  return router.importLocalChapter(sourceId, file, file.name || 'document', options)
}

export async function importHotSnapshotFile(
  file: File,
  mode: 'replace' | 'merge' = 'merge',
): Promise<Record<string, unknown>> {
  const router = await getLocalBackend()
  const buf = await file.arrayBuffer()
  return router.importHotSnapshot(new Uint8Array(buf), mode)
}

export async function exportLocalPayload(url: string): Promise<LocalExportPayload> {
  const router = await getLocalBackend()
  return router.exportPayload(url)
}

export async function getOfflineDictionaryStatus(): Promise<OfflineDictionaryStatus> {
  const router = await getLocalBackend()
  return router.dictionaryStatus()
}

export async function pickAndInstallOfflineDictionary(): Promise<OfflineDictionaryStatus> {
  const router = await getLocalBackend()
  return router.pickAndInstallDictionary()
}

export async function installOfflineDictionaryFile(file: File): Promise<OfflineDictionaryStatus> {
  const router = await getLocalBackend()
  const buf = await file.arrayBuffer()
  return router.installDictionaryBytes(new Uint8Array(buf), file.name || 'ecdict.db')
}

export async function removeOfflineDictionary(): Promise<{ removed: boolean; freedBytes: number }> {
  const router = await getLocalBackend()
  return router.removeDictionary()
}

export async function backendApi<T>(
  path: string,
  method = 'GET',
  data?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  if (!isLocalBackend()) {
    const desktopHeaders = getDesktopAuthHeaders(path)
    const headers: Record<string, string> = {
      ...desktopHeaders,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    }
    const response = await fetch(resolveDesktopUrl(path), {
      method,
      signal,
      headers: Object.keys(headers).length ? headers : undefined,
      body: data === undefined ? undefined : JSON.stringify(data),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || result === null) {
      const err = new Error(result?.error || '本地服务请求失败（' + response.status + '）') as Error & { status?: number }
      err.status = response.status
      throw err
    }
    return result as T
  }
  const router = await getLocalBackend()
  return (await router.handle(path, method, data)) as T
}

export async function backendFetch(
  input: string,
  init?: RequestInit,
): Promise<BackendResponse> {
  if (!isLocalBackend()) {
    const desktopHeaders = getDesktopAuthHeaders(input)
    if (Object.keys(desktopHeaders).length > 0) {
      const merged = new Headers(init?.headers)
      for (const [k, v] of Object.entries(desktopHeaders)) {
        if (!merged.has(k)) merged.set(k, v)
      }
      return fetch(resolveDesktopUrl(input), { ...init, headers: merged })
    }
    return fetch(resolveDesktopUrl(input), init)
  }
  const method = (init?.method || 'GET').toUpperCase()
  let parsedBody: unknown = undefined
  if (typeof FormData !== 'undefined' && init?.body instanceof FormData) {
    const entry = init.body.get('file') || init.body.get('asset')
    if (entry instanceof Blob) {
      const buf = await entry.arrayBuffer()
      parsedBody = {
        filename: entry instanceof File ? entry.name : 'asset',
        contentType: entry.type || '',
        bytes: new Uint8Array(buf),
      }
    }
  } else if (typeof init?.body === 'string' && init.body.trim()) {
    try {
      parsedBody = JSON.parse(init.body)
    } catch {
      parsedBody = init.body
    }
  }
  try {
    const router = await getLocalBackend()
    const result = await router.handle(input, method, parsedBody)
    if (typeof result === 'string') {
      return {
        ok: true,
        status: 200,
        async json<T = unknown>() {
          return JSON.parse(result) as T
        },
        async text() {
          return result
        },
        headers: {
          get(name: string) {
            return name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null
          },
        },
      }
    }
    const serialized = JSON.stringify(result)
    return {
      ok: true,
      status: 200,
      async json<T = unknown>() {
        return result as T
      },
      async text() {
        return serialized
      },
      headers: {
        get(name: string) {
          return name.toLowerCase() === 'content-type' ? 'application/json' : null
        },
      },
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : '本地数据操作失败'
    const errPayload = { error: message }
    return {
      ok: false,
      status: 400,
      async json<T = unknown>() {
        return errPayload as T
      },
      async text() {
        return JSON.stringify(errPayload)
      },
      headers: {
        get(name: string) {
          return name.toLowerCase() === 'content-type' ? 'application/json' : null
        },
      },
    }
  }
}
