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
  defaultExportDirRaw?: string
  defaultExportDirValid: boolean
  defaultExportDirError: string
  exportMode: 'directory' | 'browser'
  platform: string
  canOpenInFinder: boolean
  canOpenInFileManager?: boolean
  fileManagerLabel?: string
  storageMode?: 'portable' | 'standard' | 'legacy_dev' | 'explicit'
  storageModeLabel?: string
  singleFileSafeMode?: boolean
  singleFileSafeReason?: string
  journalMode?: string
  readOnly?: boolean
  portableExportsAvailable?: boolean
  portableExportsDir?: string
  suggestedExportDirs: string[]
}

export interface StorageIntegritySummary {
  sqliteOk: boolean
  checkedFiles: number
  hashedFiles: number
  missingCount: number
  corruptedCount: number
  portabilityIssueCount: number
  orphanCount: number
  orphanBytes: number
}

export interface StorageIntegrityCheckResult {
  ok: boolean
  mode: 'quick' | 'deep'
  checkedAt: string
  durationMs: number
  sqlite: {
    ok: boolean
    messages: string[]
    journalMode: string
  }
  missingFiles: Array<{ sourceId: string; path: string; kind: string }>
  corruptedFiles: Array<{ sourceId: string; path: string; kind: string; expected: string; actual: string }>
  portabilityIssues: Array<{ kind: string; path: string; detail: string; length?: number }>
  orphanMedia: {
    scannedFiles: number
    orphanCount: number
    orphanBytes: number
  }
  summary: StorageIntegritySummary
}

export interface PrepareMigrationResult {
  ok: boolean
  mode: 'migrate' | 'shutdown'
  activeImports: number
  safeToCopy: boolean
  lockReleased: boolean
  message: string
  checkpoint?: {
    ok: boolean
    journalMode: string
    busy: number
    log: number
    checkpointed: number
  }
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
  return readJsonOrThrow<{ opened: boolean; path: string; revealed: boolean }>(res, '打开本地目录失败')
}

export async function runStorageIntegrityCheck(
  mode: 'quick' | 'deep' = 'quick',
): Promise<StorageIntegrityCheckResult> {
  const res = await backendFetch(`/api/storage/integrity-check?mode=${encodeURIComponent(mode)}`, {
    cache: 'no-store',
  })
  return readJsonOrThrow<StorageIntegrityCheckResult>(res, '资料完整性校验失败')
}

export async function prepareSystemMigration(): Promise<PrepareMigrationResult> {
  const res = await backendFetch('/api/system/prepare-shutdown', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'migrate' }),
  })
  return readJsonOrThrow<PrepareMigrationResult>(res, '安全准备迁移失败')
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
