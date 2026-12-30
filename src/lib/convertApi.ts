import type { ImportTask } from '../types/library'
import { backendFetch, importLocalChapterFile, isLocalBackend, type BackendResponse } from './backend'
import { downloadExport, type ExportDownloadOptions } from './exportDownload'
import type { ExportOutcome } from './storagePaths'
import type { ConvertCapabilities, ConvertFormatInfo } from './convertFormats'

export type ConvertJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'

export interface ConvertJobResult {
  filename: string
  size: number
  contentType: string
  downloadUrl: string
}

export interface ConvertJob {
  id: string
  kind: 'files' | 'export'
  status: ConvertJobStatus
  progress: number
  message?: string
  error?: string
  target?: string
  count?: number
  result?: ConvertJobResult
}

export interface ExportConvertInput {
  sourceId: string
  pageId: string | null
  format: string
  framework?: string
  variant?: string
  /** Request source-preserving rendering (currently supported for PDF). */
  visual?: boolean
}

const UPLOAD_TIMEOUT = 120_000
const POLL_TIMEOUT = 10_000

async function readJson<T>(response: BackendResponse, fallback: string): Promise<T> {
  const result = (await response.json().catch(() => null)) as { error?: string } | null
  if (!response.ok || result === null) {
    throw new Error(result?.error || `${fallback}（HTTP ${response.status}）`)
  }
  return result as T
}

/** Capabilities payload, or the per-extension payload when `ext` is given. */
export function fetchFormats(): Promise<ConvertCapabilities>
export function fetchFormats(ext: string): Promise<ConvertFormatInfo>
export async function fetchFormats(ext?: string): Promise<ConvertCapabilities | ConvertFormatInfo> {
  const query = ext ? '?ext=' + encodeURIComponent(ext) : ''
  const response = await backendFetch('/api/convert/formats' + query, {
    cache: 'no-store',
    signal: AbortSignal.timeout(POLL_TIMEOUT),
  })
  return readJson<ConvertCapabilities | ConvertFormatInfo>(response, '读取转换能力失败')
}

/** Same base64 precedent as `noteStorage.uploadMedia`; large bodies skip `api()`. */
export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

async function postJson<T>(url: string, body: unknown, fallback: string): Promise<T> {
  const response = await backendFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT),
  })
  return readJson<T>(response, fallback)
}

/** Strip the trailing file extension for cleaner default source display names. */
export function stripFileExtension(filename: string): string {
  const trimmed = (filename || '').trim()
  if (!trimmed) return ''
  const stripped = trimmed.replace(/\.[^./\\]+$/, '').trim()
  return stripped || trimmed
}

/** One request per file; the returned task is the normal import task shape.
 * When `options.replaceSourceId` is provided, replaces an existing file source in place.
 */
export async function uploadForIngest(
  file: File,
  target: 'html' | 'md',
  options?: { replaceSourceId?: string },
): Promise<ImportTask> {
  const data = await fileToDataUrl(file)
  const replaceSourceId = options?.replaceSourceId?.trim() || undefined
  const body: Record<string, unknown> = {
    filename: file.name,
    data,
    target,
    ...(replaceSourceId ? { replaceSourceId } : { name: stripFileExtension(file.name) }),
  }
  return postJson<ImportTask>(
    '/api/import/file',
    body,
    replaceSourceId ? '重新上传并替换文件失败' : '上传文件失败',
  )
}

export async function startFileConvert(files: File[], target: string): Promise<ConvertJob> {
  if (typeof FormData !== 'undefined') {
    const form = new FormData()
    form.append('target', target)
    for (const file of files) {
      form.append('files', file, file.name)
    }
    const response = await backendFetch('/api/convert/file', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT),
    })
    return readJson<ConvertJob>(response, '提交转换失败')
  }
  const payload = await Promise.all(
    files.map(async file => ({ filename: file.name, data: await fileToDataUrl(file) })),
  )
  return postJson<ConvertJob>('/api/convert/file', { target, files: payload }, '提交转换失败')
}

export async function getConvertJob(id: string, signal = AbortSignal.timeout(POLL_TIMEOUT)): Promise<ConvertJob> {
  const response = await backendFetch('/api/convert/' + encodeURIComponent(id), { cache: 'no-store', signal })
  return readJson<ConvertJob>(response, '读取转换进度失败')
}

export const convertDownloadUrl = (id: string) => '/api/convert/' + encodeURIComponent(id) + '/download'

export function downloadConvertJob(
  id: string,
  fallbackFilename: string,
  options?: ExportDownloadOptions,
): Promise<ExportOutcome> {
  return downloadExport(convertDownloadUrl(id), fallbackFilename, options)
}

export async function cancelConvertJob(id: string): Promise<void> {
  await backendFetch('/api/convert/' + encodeURIComponent(id), {
    method: 'DELETE',
    signal: AbortSignal.timeout(POLL_TIMEOUT),
  }).catch(() => undefined)
}

export function startExportConvert(input: ExportConvertInput): Promise<ConvertJob> {
  return postJson<ConvertJob>('/api/export/convert', input, '提交导出失败')
}

export interface ImportedChapterResult {
  pageId: string
  id: string
  sourceId: string
  title: string
  parentId: string | null
  format: 'md' | 'html'
  assetCount: number
  warnings?: string[]
}

/** Import one local document directly as a new chapter inside an existing source. */
export async function importChapterFile(
  sourceId: string,
  file: File,
  options?: { parentId?: string | null; afterId?: string | null; title?: string },
): Promise<ImportedChapterResult> {
  if (isLocalBackend()) {
    const res = await importLocalChapterFile(sourceId, file, {
      parentId: options?.parentId,
      title: options?.title,
    })
    return {
      pageId: res.pageId,
      id: res.id,
      sourceId: res.sourceId,
      title: res.title,
      parentId: res.parentId,
      format: res.format,
      assetCount: res.assetCount,
    }
  }
  const data = await fileToDataUrl(file)
  return postJson<ImportedChapterResult>(
    `/api/sources/${encodeURIComponent(sourceId)}/chapters/import-file`,
    {
      filename: file.name,
      data,
      ...(options?.title ? { title: options.title } : {}),
      ...(options?.parentId !== undefined ? { parentId: options.parentId } : {}),
      ...(options?.afterId !== undefined ? { afterId: options.afterId } : {}),
    },
    '导入本地文档失败',
  )
}

export async function fetchFrameworks(sourceId: string): Promise<string[]> {
  const response = await backendFetch('/api/sources/' + encodeURIComponent(sourceId) + '/frameworks', {
    cache: 'no-store', signal: AbortSignal.timeout(30_000),
  })
  const payload = await readJson<{ frameworks?: string[] }>(response, '读取导出范围失败')
  return Array.isArray(payload.frameworks) ? payload.frameworks : []
}
