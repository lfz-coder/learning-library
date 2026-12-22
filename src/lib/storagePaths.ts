import { backendFetch, type BackendResponse } from './backend'

export interface StorageDirInfo {
  path: string
  source: 'default' | 'env'
  envVar: string
  sizeBytes: number
  exists: boolean
}

export interface StoragePathsInfo {
  dataDir: StorageDirInfo
  contentDir: StorageDirInfo
  defaultExportDir: string
  defaultExportDirValid: boolean
  defaultExportDirError: string
  exportMode: 'directory' | 'browser'
  platform: string
  canOpenInFinder: boolean
  suggestedExportDirs: string[]
}

export interface SavedExportResult {
  savedPath: string
  filename: string
  sizeBytes: number
  exportDir: string
}

export interface ExportOutcome {
  filename: string
  mode: 'directory' | 'browser' | 'share'
  savedPath?: string
  exportDir?: string
  sizeBytes?: number
}

export type OpenPathTarget = 'dataDir' | 'contentDir' | 'exportDir' | 'exportedFile'

async function readJsonOrThrow<T>(res: BackendResponse, fallback: string): Promise<T> {
  const payload = (await res.json().catch(() => null)) as { error?: string } | null
  if (!res.ok || payload === null) {
    throw new Error(payload?.error || `${fallback}（HTTP ${res.status}）`)
  }
  return payload as T
}

export async function fetchStoragePaths(): Promise<StoragePathsInfo> {
  const res = await backendFetch('/api/storage/paths', { cache: 'no-store' })
  return readJsonOrThrow<StoragePathsInfo>(res, '读取存储与路径信息失败')
}

export async function updateDefaultExportPath(
  path: string,
  createIfMissing = true,
): Promise<StoragePathsInfo> {
  const res = await backendFetch('/api/storage/export-path', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, createIfMissing }),
  })
  return readJsonOrThrow<StoragePathsInfo>(res, '保存默认导出路径失败')
}

export async function openStoragePath(
  target: OpenPathTarget,
  filePath?: string,
): Promise<{ opened: boolean; path: string; revealed: boolean }> {
  const res = await backendFetch('/api/storage/open-path', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(filePath ? { target, path: filePath } : { target }),
  })
  return readJsonOrThrow<{ opened: boolean; path: string; revealed: boolean }>(res, '在 Finder 中打开失败')
}

export async function saveTextToDefaultExportDir(
  filename: string,
  content: string,
): Promise<SavedExportResult> {
  const res = await backendFetch('/api/storage/save-export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ filename, content, encoding: 'utf-8' }),
  })
  return readJsonOrThrow<SavedExportResult>(res, '保存到默认导出目录失败')
}
