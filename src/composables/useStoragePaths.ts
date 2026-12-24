import { computed, ref } from 'vue'
import {
  fetchStoragePaths,
  openStoragePath,
  updateDefaultExportPath,
  type ExportOutcome,
  type OpenPathTarget,
  type StoragePathsInfo,
} from '../lib/storagePaths'
import { useToast } from './useToast'

const storageInfo = ref<StoragePathsInfo | null>(null)
const loading = ref(false)
const saving = ref(false)
const loadError = ref('')
let inFlightLoad: Promise<StoragePathsInfo | null> | null = null

export function getCachedStoragePaths(): StoragePathsInfo | null {
  return storageInfo.value
}

export async function ensureStoragePathsLoaded(force = false): Promise<StoragePathsInfo | null> {
  if (!force && storageInfo.value) return storageInfo.value
  if (inFlightLoad) return inFlightLoad
  loading.value = true
  loadError.value = ''
  inFlightLoad = fetchStoragePaths()
    .then(info => {
      storageInfo.value = info
      return info
    })
    .catch(err => {
      loadError.value = err instanceof Error ? err.message : '读取存储路径失败'
      return storageInfo.value
    })
    .finally(() => {
      loading.value = false
      inFlightLoad = null
    })
  return inFlightLoad
}

export function useStoragePaths() {
  const { showToast } = useToast()

  const defaultExportDir = computed(() => storageInfo.value?.defaultExportDir ?? '')
  const defaultExportDirValid = computed(() => storageInfo.value?.defaultExportDirValid ?? true)
  const exportMode = computed<'directory' | 'browser'>(() =>
    storageInfo.value?.exportMode === 'directory' && storageInfo.value?.defaultExportDirValid !== false
      ? 'directory'
      : 'browser',
  )
  const canOpenInFileManager = computed(
    () => storageInfo.value?.canOpenInFileManager ?? storageInfo.value?.canOpenInFinder ?? true,
  )
  const canOpenInFinder = canOpenInFileManager
  const fileManagerLabel = computed(() => {
    if (storageInfo.value?.fileManagerLabel) return storageInfo.value.fileManagerLabel
    const plat = storageInfo.value?.platform || ''
    if (plat === 'darwin') return 'Finder'
    if (plat === 'win32') return '资源管理器'
    return '文件管理器'
  })

  async function refresh(force = true): Promise<StoragePathsInfo | null> {
    return ensureStoragePathsLoaded(force)
  }

  async function saveExportPath(path: string, createIfMissing = true): Promise<StoragePathsInfo> {
    saving.value = true
    try {
      const updated = await updateDefaultExportPath(path, createIfMissing)
      storageInfo.value = updated
      return updated
    } finally {
      saving.value = false
    }
  }

  async function clearExportPath(): Promise<StoragePathsInfo> {
    return saveExportPath('', false)
  }

  async function openInFinder(target: OpenPathTarget, filePath?: string): Promise<boolean> {
    try {
      await openStoragePath(target, filePath)
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : '打开本地路径失败', 'error')
      return false
    }
  }

  function showExportSuccessToast(outcome: ExportOutcome, customMessage?: string): void {
    if (outcome.mode === 'directory' && outcome.savedPath) {
      const message = customMessage
        ? `${customMessage}（已保存到默认目录）`
        : `已保存到导出目录：${outcome.filename}`
      const savedPath = outcome.savedPath
      showToast(message, 'success', {
        label: canOpenInFileManager.value ? `在 ${fileManagerLabel.value} 中定位` : '打开所在位置',
        onClick: () => {
          void openInFinder('exportedFile', savedPath)
        },
      })
      return
    }
    if (outcome.mode === 'share') {
      showToast(customMessage || `已调起系统分享：${outcome.filename}`, 'success')
      return
    }
    showToast(customMessage || `已导出 ${outcome.filename}`, 'success')
  }

  return {
    storageInfo,
    loading,
    saving,
    loadError,
    defaultExportDir,
    defaultExportDirValid,
    exportMode,
    canOpenInFinder,
    canOpenInFileManager,
    fileManagerLabel,
    refresh,
    saveExportPath,
    clearExportPath,
    openInFinder,
    showExportSuccessToast,
  }
}
