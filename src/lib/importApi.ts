import {api} from './request'
import { backendFetch } from './backend'
import type {ImportMetrics,ImportTask,SourceConfig,VideoProbeResult} from '../types/library'
const taskUrl = (id:string) => '/api/import/' + encodeURIComponent(id)
export const startImport = (source:SourceConfig) => api<ImportTask>('/api/import','POST',{source})
export const cancelImport = (id:string) => api<ImportTask>(taskUrl(id),'DELETE')
export const retryImport = (id:string) => api<ImportTask>(taskUrl(id)+'/retry','PUT')
export const confirmImportLogin = (id:string) => api<ImportTask>(taskUrl(id)+'/confirm-login','POST')
export const skipImportPage = (id:string) => api<ImportTask>(taskUrl(id)+'/skip-page','POST')
export const fallbackImportQuality = (id:string) => api<ImportTask>(taskUrl(id)+'/fallback-quality','POST')
export const probeVideoQualities = (url:string, proxy = '', signal?: AbortSignal, browserProfile = '') =>
  api<VideoProbeResult>('/api/import/probe-video', 'POST', { url, proxy, ...(browserProfile ? { browserProfile } : {}) }, signal)
interface ImportDelta {
  updated: ImportTask[]
  removed: string[]
}

export async function listImports(etag?: string) {
  const response = await backendFetch('/api/import', {
    cache: 'no-store',
    headers: etag ? { 'If-None-Match': etag, 'X-Import-Delta': '1' } : {},
    signal: AbortSignal.timeout(10_000),
  })
  if (response.status === 304) return
  if (!response.ok) throw new Error('读取导入任务失败')
  const tasks = (await response.json()) as ImportTask[] | ImportDelta
  if (!Array.isArray(tasks) && !(etag && Array.isArray(tasks?.updated) && Array.isArray(tasks?.removed))) {
    throw new Error('导入任务格式无效')
  }
  return { tasks, etag: response.headers.get('ETag') ?? undefined }
}
export const fetchMetrics = (signal = AbortSignal.timeout(10_000)) =>
  api<ImportMetrics>('/api/metrics', 'GET', undefined, signal)
export const fetchDiagnostics = (id?: string, signal = AbortSignal.timeout(10_000)) => api<Array<Record<string, unknown>>>(
  '/api/diagnostics' + (id ? '?taskId=' + encodeURIComponent(id) : ''), 'GET', undefined, signal,
)
export const clearImportHistory = () =>
  api<{ cleared: number; removedIds: string[]; remaining: number }>('/api/import/history', 'DELETE')
export const clearDiagnostics = (id?: string) =>
  api<{ cleared: number }>('/api/diagnostics' + (id ? '?taskId=' + encodeURIComponent(id) : ''), 'DELETE')
