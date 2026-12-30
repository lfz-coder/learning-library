import {
  backendApi,
  backendFetch,
  exportLocalPayload,
  importHotSnapshotFile,
  isLocalBackend,
} from './backend'
import { shareExportedFile } from './backend/nativeShare'
import { resolveDesktopUrl } from './desktopBridge'

export type AutoBackupHealth = 'ok' | 'pending' | 'warning' | 'error' | 'disabled'
export type SnapshotTier = 'realtime' | 'daily' | 'weekly' | 'pre-restore' | 'manual'
export type RestoreMode = 'replace' | 'merge'

export interface CloudProviderInfo {
  id: string
  label: string
}

export interface SnapshotCounts {
  sources: number
  archivedSources: number
  chapters: number
  notes: number
  readingStates: number
  vocabulary: number
  reviewSchedules: number
}

export interface SnapshotItem {
  schemaVersion: number
  backupFormatVersion: number
  snapshotId: string
  createdAt: string
  tier: SnapshotTier
  trigger: string
  device: {
    platform: string
    hostname: string
    appVersion: string
    libraryId: string
  }
  counts: SnapshotCounts
  payload: {
    file: string
    rawBytes: number
    sha256: string
  }
  filename?: string
  sizeBytes?: number
}

export interface AutoBackupStatus {
  enabled: boolean
  readOnly: boolean
  health: AutoBackupHealth
  backupDir: string
  defaultBackupDir: string
  isCustomDir: boolean
  backupDirValid: boolean
  backupDirError: string
  cloudProvider: CloudProviderInfo | null
  mediaMirrorEnabled?: boolean
  mediaMirrorDir?: string
  dirty: boolean
  dirtyReason: string
  running: boolean
  lastSnapshotAt: string | null
  lastSnapshotId: string | null
  lastSnapshotBytes: number
  lastSnapshotDurationMs: number
  lastCheckedAt: string | null
  lastError: string
  snapshotCount: number
  totalBytes: number
  latestCounts: SnapshotCounts | null
  quotas: {
    realtime: number
    daily: number
    weekly: number
    preRestore: number
    manual: number
  }
  platform: string
}

export interface MediaMirrorStatus {
  enabled: boolean
  readOnly: boolean
  running: boolean
  cancelling: boolean
  cancelled: boolean
  strictMode: boolean
  mirrorDir: string
  customMirrorDir: string
  isCustomDir: boolean
  cloudProvider: CloudProviderInfo | null
  totalFiles: number
  processedFiles: number
  copiedFiles: number
  skippedFiles: number
  copiedBytes: number
  totalBytes: number
  percent: number
  lastSyncAt: string | null
  lastSyncDurationMs: number
  lastTrigger: string
  lastError: string
  started?: boolean
  alreadyRunning?: boolean
}

export interface RunSnapshotResult {
  skipped: boolean
  reason?: string
  snapshotId?: string
  filename?: string
  sizeBytes?: number
  durationMs?: number
  manifest?: SnapshotItem
  status?: AutoBackupStatus
}

export interface RestoreSnapshotResult {
  ok: boolean
  mode: RestoreMode
  snapshotId: string
  preRestoreSnapshotId?: string
  restored: Record<string, number>
  searchRebuilding?: boolean
}

export async function getAutoBackupStatus(): Promise<AutoBackupStatus> {
  return backendApi<AutoBackupStatus>('/api/auto-backup/status')
}

export async function updateAutoBackupConfig(patch: {
  enabled?: boolean
  backupDir?: string
  createIfMissing?: boolean
  mediaMirrorEnabled?: boolean
  mediaMirrorDir?: string
}): Promise<AutoBackupStatus> {
  return backendApi<AutoBackupStatus>('/api/auto-backup/config', 'PUT', patch)
}

export async function getMediaMirrorStatus(): Promise<MediaMirrorStatus> {
  return backendApi<MediaMirrorStatus>('/api/auto-backup/media-mirror/status')
}

export async function runMediaMirrorNow(options?: {
  strict?: boolean
  blocking?: boolean
  trigger?: string
}): Promise<MediaMirrorStatus> {
  return backendApi<MediaMirrorStatus>('/api/auto-backup/media-mirror/run', 'POST', {
    strict: Boolean(options?.strict),
    blocking: Boolean(options?.blocking),
    trigger: options?.trigger || 'manual',
  })
}

export async function cancelMediaMirror(): Promise<MediaMirrorStatus> {
  return backendApi<MediaMirrorStatus>('/api/auto-backup/media-mirror/cancel', 'POST', {})
}

export async function openMediaMirrorDirectory(): Promise<{ opened: boolean; path: string }> {
  return backendApi<{ opened: boolean; path: string }>('/api/storage/open-path', 'POST', {
    target: 'mediaMirrorDir',
  })
}

export async function runAutoBackupNow(): Promise<RunSnapshotResult> {
  return backendApi<RunSnapshotResult>('/api/auto-backup/run', 'POST', {
    trigger: 'manual',
    tier: 'manual',
  })
}

export async function listAutoBackupSnapshots(): Promise<SnapshotItem[]> {
  const res = await backendApi<{ items: SnapshotItem[] }>('/api/auto-backup/snapshots')
  return Array.isArray(res?.items) ? res.items : []
}

export async function restoreAutoBackupSnapshot(
  snapshotId: string,
  mode: RestoreMode = 'replace',
): Promise<RestoreSnapshotResult> {
  return backendApi<RestoreSnapshotResult>('/api/auto-backup/restore', 'POST', {
    snapshotId,
    mode,
  })
}

export async function importAndRestoreSnapshotFile(
  file: File,
  mode: RestoreMode = 'merge',
): Promise<RestoreSnapshotResult> {
  if (isLocalBackend()) {
    return (await importHotSnapshotFile(file, mode)) as unknown as RestoreSnapshotResult
  }
  const url = `/api/auto-backup/import-restore?mode=${encodeURIComponent(mode)}`
  const res = await backendFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/zip' },
    body: file,
  })
  const payload = await res.json<RestoreSnapshotResult & { error?: string }>().catch(() => null)
  if (!res.ok || !payload) {
    throw new Error(payload?.error || `导入快照失败（${res.status}）`)
  }
  return payload
}

export async function exportSnapshotFile(snapshot: SnapshotItem): Promise<{ mode: 'share' | 'browser'; filename: string }> {
  const url = `/api/auto-backup/snapshots/${encodeURIComponent(snapshot.snapshotId)}/download`
  if (isLocalBackend()) {
    const payload = await exportLocalPayload(url)
    return shareExportedFile(payload)
  }
  const filename = snapshot.filename || `koma-snap-${snapshot.snapshotId}.koma-snap.zip`
  const resolved = resolveDesktopUrl(url)
  const link = document.createElement('a')
  link.href = resolved
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  return { mode: 'browser', filename }
}

export async function openAutoBackupDirectory(): Promise<{ opened: boolean; path: string }> {
  return backendApi<{ opened: boolean; path: string }>('/api/storage/open-path', 'POST', {
    target: 'backupDir',
  })
}

export function formatSnapshotBytes(bytes?: number): string {
  if (!bytes || bytes <= 0 || Number.isNaN(bytes)) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '尚未生成'
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 15) return '刚刚'
  if (diffSec < 60) return `${diffSec} 秒前`
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr} 小时前`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay} 天前`
  return new Date(ts).toLocaleDateString()
}

export function formatExactTimestamp(iso?: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

export function tierLabel(tier?: string): string {
  switch (tier) {
    case 'realtime':
      return '准实时'
    case 'daily':
      return '每日'
    case 'weekly':
      return '每周'
    case 'pre-restore':
      return '恢复前自动保护'
    case 'manual':
      return '手动'
    default:
      return tier || '快照'
  }
}

export function devicePlatformLabel(platform?: string): string {
  if (!platform) return '本机'
  const lower = platform.toLowerCase()
  if (lower.includes('android')) return 'Android'
  if (lower.includes('darwin') || lower.includes('mac')) return 'macOS'
  if (lower.includes('win')) return 'Windows'
  if (lower.includes('linux')) return 'Linux'
  return platform
}
