import { ensureStoragePathsLoaded, getCachedStoragePaths } from '../composables/useStoragePaths'
import { exportLocalPayload, isLocalBackend } from './backend'
import { shareExportedFile } from './backend/nativeShare'
import { getDesktopAuthHeaders, resolveDesktopUrl } from './desktopBridge'
import {
  saveTextToDefaultExportDir,
  type ExportOutcome,
  type SavedExportResult,
} from './storagePaths'

export interface ExportDownloadOptions {
  /** Force browser download even when a default export directory is configured. */
  forceBrowser?: boolean
}

function appendSaveToDefault(url: string): string {
  const sep = url.includes('?') ? '&' : '?'
  return `${url}${sep}saveTo=default`
}

async function shouldSaveToDefaultDir(options?: ExportDownloadOptions): Promise<boolean> {
  if (options?.forceBrowser) return false
  const info = getCachedStoragePaths() ?? (await ensureStoragePathsLoaded(false))
  return !!info && info.exportMode === 'directory' && !!info.defaultExportDir && info.defaultExportDirValid
}

export async function downloadExport(
  url: string,
  fallbackFilename: string,
  options?: ExportDownloadOptions,
): Promise<ExportOutcome> {
  if (isLocalBackend()) {
    const payload = await exportLocalPayload(url)
    const shared = await shareExportedFile({
      filename: payload.filename || fallbackFilename,
      mime: payload.mime,
      text: payload.text,
      bytes: payload.bytes,
    })
    return { mode: shared.mode, filename: shared.filename }
  }

  if (await shouldSaveToDefaultDir(options)) {
    const targetUrl = appendSaveToDefault(url)
    const desktopHeaders = getDesktopAuthHeaders(targetUrl)
    const res = await fetch(resolveDesktopUrl(targetUrl), {
      headers: Object.keys(desktopHeaders).length ? desktopHeaders : undefined,
    })
    const payload = (await res.json().catch(() => null)) as (SavedExportResult & { error?: string }) | null
    if (!res.ok || !payload) {
      throw new Error(payload?.error || `导出失败（HTTP ${res.status}）`)
    }
    return {
      mode: 'directory',
      filename: payload.filename || fallbackFilename,
      savedPath: payload.savedPath,
      exportDir: payload.exportDir,
      sizeBytes: payload.sizeBytes,
    }
  }

  const desktopHeaders = getDesktopAuthHeaders(url)
  const res = await fetch(resolveDesktopUrl(url), {
    headers: Object.keys(desktopHeaders).length ? desktopHeaders : undefined,
  })
  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(err?.error || `导出失败（HTTP ${res.status}）`)
  }
  const blob = await res.blob()
  let filename = fallbackFilename
  const cd = res.headers.get('content-disposition') || ''
  const utf8Match = cd.match(/filename\*=UTF-8''([^;\s]+)/i)
  const plainMatch = cd.match(/filename="([^"]+)"/i)
  if (utf8Match?.[1]) {
    try {
      filename = decodeURIComponent(utf8Match[1])
    } catch {
      filename = fallbackFilename
    }
  } else if (plainMatch?.[1]) {
    filename = plainMatch[1]
  }
  const objectUrl = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = objectUrl
  a.download = filename
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1500)
  return { mode: 'browser', filename }
}

export async function saveOrDownloadText(
  filename: string,
  content: string,
  mime: string,
  options?: ExportDownloadOptions,
): Promise<ExportOutcome> {
  if (isLocalBackend()) {
    const shared = await shareExportedFile({ filename, mime, text: content })
    return { mode: shared.mode, filename: shared.filename }
  }
  if (await shouldSaveToDefaultDir(options)) {
    const saved = await saveTextToDefaultExportDir(filename, content)
    return {
      mode: 'directory',
      filename: saved.filename,
      savedPath: saved.savedPath,
      exportDir: saved.exportDir,
      sizeBytes: saved.sizeBytes,
    }
  }
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { mode: 'browser', filename }
}

export function exportChapterUrl(sourceId: string, pageId: string, framework?: string): string {
  const scope = framework ? `&framework=${encodeURIComponent(framework)}` : ''
  return `/api/sources/${encodeURIComponent(sourceId)}/chapters/${encodeURIComponent(pageId)}/export?format=md${scope}`
}

export function exportSourceUrl(sourceId: string, format: 'zip' | 'md' = 'zip', framework?: string): string {
  const scope = framework ? `&framework=${encodeURIComponent(framework)}` : ''
  return `/api/sources/${encodeURIComponent(sourceId)}/export?format=${format}${scope}`
}
