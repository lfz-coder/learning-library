import { ref } from 'vue'
import {
  cancelMediaMirror,
  getAutoBackupStatus,
  getMediaMirrorStatus,
  importAndRestoreSnapshotFile,
  listAutoBackupSnapshots,
  restoreAutoBackupSnapshot,
  runAutoBackupNow,
  runMediaMirrorNow,
  updateAutoBackupConfig,
  type AutoBackupStatus,
  type MediaMirrorStatus,
  type RestoreMode,
  type RestoreSnapshotResult,
  type RunSnapshotResult,
  type SnapshotItem,
} from '../lib/autoBackup'

const statusState = ref<AutoBackupStatus | null>(null)
const mediaMirrorState = ref<MediaMirrorStatus | null>(null)
const snapshotsState = ref<SnapshotItem[]>([])
const loadingStatus = ref(false)
const loadingMediaMirror = ref(false)
const loadingSnapshots = ref(false)
const savingConfig = ref(false)
const runningNow = ref(false)
const restoring = ref(false)
const errorText = ref('')

export function useAutoBackup() {
  async function refreshStatus(silent = false): Promise<AutoBackupStatus | null> {
    if (!silent) loadingStatus.value = true
    try {
      const next = await getAutoBackupStatus()
      statusState.value = next
      errorText.value = ''
      return next
    } catch (err) {
      errorText.value = err instanceof Error ? err.message : '读取自动备份状态失败'
      return null
    } finally {
      if (!silent) loadingStatus.value = false
    }
  }

  async function refreshSnapshots(): Promise<SnapshotItem[]> {
    loadingSnapshots.value = true
    try {
      const items = await listAutoBackupSnapshots()
      snapshotsState.value = items
      errorText.value = ''
      return items
    } catch (err) {
      errorText.value = err instanceof Error ? err.message : '读取快照列表失败'
      return []
    } finally {
      loadingSnapshots.value = false
    }
  }

  async function setEnabled(enabled: boolean): Promise<AutoBackupStatus> {
    savingConfig.value = true
    try {
      const next = await updateAutoBackupConfig({ enabled })
      statusState.value = next
      errorText.value = ''
      return next
    } finally {
      savingConfig.value = false
    }
  }

  async function setBackupDir(backupDir: string, createIfMissing = true): Promise<AutoBackupStatus> {
    savingConfig.value = true
    try {
      const next = await updateAutoBackupConfig({ backupDir, createIfMissing })
      statusState.value = next
      errorText.value = ''
      return next
    } finally {
      savingConfig.value = false
    }
  }

  async function runNow(): Promise<RunSnapshotResult> {
    runningNow.value = true
    try {
      const res = await runAutoBackupNow()
      if (res.status) {
        statusState.value = res.status
      } else {
        await refreshStatus(true)
      }
      await refreshSnapshots()
      errorText.value = ''
      return res
    } finally {
      runningNow.value = false
    }
  }

  async function restoreSnapshot(
    snapshotId: string,
    mode: RestoreMode = 'replace',
  ): Promise<RestoreSnapshotResult> {
    restoring.value = true
    try {
      const res = await restoreAutoBackupSnapshot(snapshotId, mode)
      await Promise.all([refreshStatus(true), refreshSnapshots()])
      return res
    } finally {
      restoring.value = false
    }
  }

  async function importRestoreFile(
    file: File,
    mode: RestoreMode = 'merge',
  ): Promise<RestoreSnapshotResult> {
    restoring.value = true
    try {
      const res = await importAndRestoreSnapshotFile(file, mode)
      await Promise.all([refreshStatus(true), refreshSnapshots()])
      return res
    } finally {
      restoring.value = false
    }
  }

  async function refreshMediaMirrorStatus(silent = false): Promise<MediaMirrorStatus | null> {
    if (!silent) loadingMediaMirror.value = true
    try {
      const next = await getMediaMirrorStatus()
      mediaMirrorState.value = next
      return next
    } catch {
      return null
    } finally {
      if (!silent) loadingMediaMirror.value = false
    }
  }

  async function setMediaMirrorEnabled(enabled: boolean): Promise<AutoBackupStatus> {
    savingConfig.value = true
    try {
      const next = await updateAutoBackupConfig({ mediaMirrorEnabled: enabled })
      statusState.value = next
      await refreshMediaMirrorStatus(true)
      errorText.value = ''
      return next
    } finally {
      savingConfig.value = false
    }
  }

  async function runMediaMirror(options?: { strict?: boolean; trigger?: string }): Promise<MediaMirrorStatus> {
    const res = await runMediaMirrorNow(options)
    mediaMirrorState.value = res
    return res
  }

  async function cancelMediaMirrorSync(): Promise<MediaMirrorStatus> {
    const res = await cancelMediaMirror()
    mediaMirrorState.value = res
    return res
  }

  return {
    status: statusState,
    mediaMirror: mediaMirrorState,
    snapshots: snapshotsState,
    loadingStatus,
    loadingMediaMirror,
    loadingSnapshots,
    savingConfig,
    runningNow,
    restoring,
    errorText,
    refreshStatus,
    refreshMediaMirrorStatus,
    refreshSnapshots,
    setEnabled,
    setBackupDir,
    setMediaMirrorEnabled,
    runNow,
    runMediaMirror,
    cancelMediaMirrorSync,
    restoreSnapshot,
    importRestoreFile,
  }
}
