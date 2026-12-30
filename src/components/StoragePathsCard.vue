<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { SourceConfig } from '../types/library'
import {
  getOfflineDictionaryStatus,
  isLocalBackend,
  pickAndInstallOfflineDictionary,
  removeOfflineDictionary,
  type OfflineDictionaryStatus,
} from '../lib/backend'
import {
  disableDesktopLanTransfer,
  enableDesktopLanTransfer,
  getDesktopLanStatus,
  refreshDesktopLanCode,
  setDesktopLanApkPath,
  type DesktopLanStatus,
} from '../lib/lanTransfer'
import { clearDictionaryLookupCache } from '../lib/dictionary'
import { useConfirm } from '../composables/useConfirm'
import { useStoragePaths } from '../composables/useStoragePaths'
import { useToast } from '../composables/useToast'
import {
  isDesktopReadOnly,
  isTauriDesktop,
  pickDesktopFile,
  pickDesktopFolder,
} from '../lib/desktopBridge'
import {
  prepareSystemMigration,
  runStorageIntegrityCheck,
  type StorageIntegrityCheckResult,
} from '../lib/storagePaths'
import { playUiSound } from '../lib/uiSound'
import AppIcon from './AppIcon.vue'
import AppUpdateCard from './AppUpdateCard.vue'
import AutoBackupCard from './AutoBackupCard.vue'
import LanTransferCard from './LanTransferCard.vue'

const props = withDefaults(
  defineProps<{
    sources?: SourceConfig[]
    section?: 'all' | 'sync' | 'storage'
  }>(),
  {
    section: 'all',
  },
)

const showStorageBlock = computed(() => !localMode || props.section === 'all' || props.section === 'storage')
const showSyncBlock = computed(() => !localMode || props.section === 'all' || props.section === 'sync')
const totalLocalBytes = computed(() => {
  const a = storageInfo.value?.dataDir.sizeBytes ?? 0
  const b = storageInfo.value?.contentDir.sizeBytes ?? 0
  return a + b
})

const emit = defineEmits<{
  restored: []
}>()

const {
  storageInfo,
  loading,
  saving,
  loadError,
  canOpenInFileManager,
  fileManagerLabel,
  refresh,
  saveExportPath,
  clearExportPath,
  openInFinder,
} = useStoragePaths()
const { confirm } = useConfirm()
const { showToast } = useToast()

const localMode = isLocalBackend()
const dictStatus = ref<OfflineDictionaryStatus | null>(null)
const dictBusy = ref(false)
const dictFeedback = ref('')
const dictFeedbackTone = ref<'success' | 'error' | ''>('')

async function refreshDictStatus() {
  if (!localMode) return
  try {
    dictStatus.value = await getOfflineDictionaryStatus()
  } catch {
    dictStatus.value = { available: false, entries: 0, sizeBytes: 0, fileName: '' }
  }
}

async function handleImportDictionary() {
  if (dictBusy.value) return
  dictBusy.value = true
  dictFeedback.value = ''
  dictFeedbackTone.value = ''
  try {
    const status = await pickAndInstallOfflineDictionary()
    dictStatus.value = status
    clearDictionaryLookupCache()
    dictFeedbackTone.value = 'success'
    dictFeedback.value = `已挂载离线词典：${status.entries.toLocaleString()} 条词条（${formatBytes(status.sizeBytes)}）`
    showToast('离线词典挂载成功，划词查词已可离线使用', 'success')
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导入离线词典失败'
    if (!/取消/.test(msg)) {
      dictFeedbackTone.value = 'error'
      dictFeedback.value = msg
      showToast(msg, 'error')
    }
  } finally {
    dictBusy.value = false
  }
}

async function handleRemoveDictionary() {
  if (dictBusy.value || !dictStatus.value?.available) return
  const sizeLabel = formatBytes(dictStatus.value.sizeBytes)
  const ok = await confirm({
    title: '移除离线词典',
    message: `确定移除手机本地的离线词典副本（预计释放 ${sizeLabel} 空间）？移除后不影响已有生词本与复习记录，随时可重新导入。`,
    confirmText: '移除词典',
    danger: true,
  })
  if (!ok) return
  dictBusy.value = true
  dictFeedback.value = ''
  dictFeedbackTone.value = ''
  try {
    const res = await removeOfflineDictionary()
    dictStatus.value = { available: false, entries: 0, sizeBytes: 0, fileName: '' }
    clearDictionaryLookupCache()
    const freed = formatBytes(res.freedBytes)
    dictFeedbackTone.value = 'success'
    dictFeedback.value = freed ? `已移除离线词典，释放 ${freed} 空间` : '已移除离线词典'
    showToast(dictFeedback.value, 'info')
  } catch (err) {
    dictFeedbackTone.value = 'error'
    dictFeedback.value = err instanceof Error ? err.message : '移除离线词典失败'
    showToast(dictFeedback.value, 'error')
  } finally {
    dictBusy.value = false
  }
}

const exportInput = ref('')
const createIfMissing = ref(true)
const feedbackText = ref('')
const feedbackTone = ref<'success' | 'error' | ''>('')
const copiedKey = ref<'dataDir' | 'contentDir' | 'lanUrl' | 'lanCode' | ''>('')
let copiedTimer: number | undefined

// Storage integrity check & safe migration prep state (desktop)
const integrityBusy = ref(false)
const integrityResult = ref<StorageIntegrityCheckResult | null>(null)
const integrityError = ref('')
const migrateBusy = ref(false)
const migrateFeedback = ref('')
const migrateTone = ref<'success' | 'error' | ''>('')

const storageModeText = computed(() => storageInfo.value?.storageModeLabel || '开发目录模式')
const isSingleFileSafe = computed(() => Boolean(storageInfo.value?.singleFileSafeMode))
const isReadOnlyMode = computed(() => Boolean(storageInfo.value?.readOnly || isDesktopReadOnly()))
const isDesktopShell = computed(() => isTauriDesktop())
const pickingFolder = ref(false)

async function handlePickExportFolder() {
  if (pickingFolder.value || saving.value || isReadOnlyMode.value) return
  pickingFolder.value = true
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    const chosen = await pickDesktopFolder(exportInput.value || storageInfo.value?.defaultExportDir || '')
    if (chosen) {
      exportInput.value = chosen
      feedbackTone.value = 'success'
      feedbackText.value = `已选择文件夹：${chosen}，点击「保存路径」生效`
    }
  } catch (err) {
    feedbackTone.value = 'error'
    feedbackText.value = err instanceof Error ? err.message : '选择文件夹失败'
  } finally {
    pickingFolder.value = false
  }
}

const integritySummaryText = computed(() => {
  const res = integrityResult.value
  if (!res) return ''
  const s = res.summary
  const modeTag = res.mode === 'deep' ? '深度校验' : '快速校验'
  if (res.ok) {
    const orphanHint = s.orphanCount > 0
      ? ` · ${s.orphanCount} 个未引用孤儿媒体（${formatBytes(s.orphanBytes)}）`
      : ' · 无孤儿媒体'
    return `${modeTag}通过（${res.durationMs}ms）：SQLite 正常 · 已核对 ${s.checkedFiles} 项资料${orphanHint}`
  }
  const parts: string[] = []
  if (!s.sqliteOk) parts.push('SQLite 异常')
  if (s.missingCount > 0) parts.push(`缺失 ${s.missingCount} 个文件`)
  if (s.corruptedCount > 0) parts.push(`损坏 ${s.corruptedCount} 个文件`)
  if (s.portabilityIssueCount > 0) parts.push(`${s.portabilityIssueCount} 项跨平台文件名/路径风险`)
  if (s.orphanCount > 0) parts.push(`${s.orphanCount} 个孤儿媒体`)
  return `${modeTag}发现异常（${res.durationMs}ms）：${parts.join(' · ')}`
})

async function handleIntegrityCheck(mode: 'quick' | 'deep' = 'quick') {
  if (integrityBusy.value) return
  integrityBusy.value = true
  integrityError.value = ''
  try {
    const res = await runStorageIntegrityCheck(mode)
    integrityResult.value = res
    if (res.ok) {
      showToast(mode === 'deep' ? '深度完整性校验通过' : '资料完整性校验通过', 'success')
    } else {
      showToast('完整性校验发现异常，请查看下方详情', 'error')
    }
  } catch (err) {
    integrityError.value = err instanceof Error ? err.message : '完整性校验失败'
    showToast(integrityError.value, 'error')
  } finally {
    integrityBusy.value = false
  }
}

async function handlePrepareMigration() {
  if (migrateBusy.value) return
  migrateBusy.value = true
  migrateFeedback.value = ''
  migrateTone.value = ''
  try {
    const res = await prepareSystemMigration()
    migrateTone.value = res.safeToCopy ? 'success' : 'error'
    migrateFeedback.value = res.message || '已完成数据库安全落盘，现在可以安全拷贝数据目录'
    showToast('已安全落盘，可随时拷贝或迁移数据目录', 'success')
  } catch (err) {
    migrateTone.value = 'error'
    migrateFeedback.value = err instanceof Error ? err.message : '安全准备迁移失败'
    showToast(migrateFeedback.value, 'error')
  } finally {
    migrateBusy.value = false
  }
}

// Desktop LAN Transfer state (OFF by default)
const desktopLan = ref<DesktopLanStatus | null>(null)
const desktopLanBusy = ref(false)
const desktopLanError = ref('')
const desktopApkPathInput = ref('')
const pickingApkFile = ref(false)

// Mobile LAN connection state shared with AppUpdateCard
const mobileLanConn = ref<{ connected: boolean; baseUrl: string; pairCode: string }>({
  connected: false,
  baseUrl: '',
  pairCode: '',
})

async function refreshDesktopLanStatus() {
  if (localMode) return
  try {
    desktopLan.value = await getDesktopLanStatus()
    desktopApkPathInput.value = desktopLan.value?.configuredApkPath || ''
    desktopLanError.value = ''
  } catch {
    desktopLan.value = null
  }
}

async function handlePickDesktopApkFile() {
  if (pickingApkFile.value || desktopLanBusy.value) return
  pickingApkFile.value = true
  desktopLanError.value = ''
  try {
    const selected = await pickDesktopFile({
      title: '选择用于局域网推送的 Android APK 安装包',
      filterName: 'Android APK',
      extensions: ['apk'],
    })
    if (selected) {
      desktopApkPathInput.value = selected
      await handleSaveDesktopApkPath()
    }
  } catch (err) {
    desktopLanError.value = err instanceof Error ? err.message : '选择 APK 文件失败'
  } finally {
    pickingApkFile.value = false
  }
}

async function handleSaveDesktopApkPath() {
  if (desktopLanBusy.value) return
  desktopLanBusy.value = true
  desktopLanError.value = ''
  try {
    const next = await setDesktopLanApkPath(desktopApkPathInput.value.trim())
    desktopLan.value = next
    desktopApkPathInput.value = next.configuredApkPath || ''
    showToast(
      next.configuredApkPath ? '已指定局域网推送 APK 安装包' : '已清除自定义 APK 路径（回退自动扫描）',
      'success',
    )
  } catch (err) {
    desktopLanError.value = err instanceof Error ? err.message : '保存 APK 路径失败'
    showToast(desktopLanError.value, 'error')
  } finally {
    desktopLanBusy.value = false
  }
}

async function handleClearDesktopApkPath() {
  desktopApkPathInput.value = ''
  await handleSaveDesktopApkPath()
}

async function handleEnableDesktopLan() {
  if (desktopLanBusy.value) return
  desktopLanBusy.value = true
  desktopLanError.value = ''
  try {
    desktopLan.value = await enableDesktopLanTransfer()
    playUiSound('toggleOn')
    showToast('手机局域网快传已开启', 'success')
  } catch (err) {
    desktopLanError.value = err instanceof Error ? err.message : '开启局域网快传失败'
    showToast(desktopLanError.value, 'error')
  } finally {
    desktopLanBusy.value = false
  }
}

async function handleDisableDesktopLan() {
  if (desktopLanBusy.value) return
  desktopLanBusy.value = true
  desktopLanError.value = ''
  try {
    desktopLan.value = await disableDesktopLanTransfer()
    playUiSound('toggleOff')
    showToast('手机局域网快传已关闭，端口已立即释放', 'info')
  } catch (err) {
    desktopLanError.value = err instanceof Error ? err.message : '关闭局域网快传失败'
  } finally {
    desktopLanBusy.value = false
  }
}

async function handleRefreshDesktopLanCode() {
  if (desktopLanBusy.value) return
  desktopLanBusy.value = true
  desktopLanError.value = ''
  try {
    desktopLan.value = await refreshDesktopLanCode()
    showToast('已刷新 6 位配对码', 'info')
  } catch (err) {
    desktopLanError.value = err instanceof Error ? err.message : '刷新配对码失败'
  } finally {
    desktopLanBusy.value = false
  }
}

function formatPairCodeDisplay(code?: string): string {
  if (!code || code.length !== 6) return code || '------'
  return `${code.slice(0, 3)} ${code.slice(3)}`
}

const isDirectoryMode = computed(() => storageInfo.value?.exportMode === 'directory')
const hasConfiguredExportDir = computed(() => Boolean(storageInfo.value?.defaultExportDir))

watch(
  () => storageInfo.value?.defaultExportDir,
  val => {
    if (typeof val === 'string') {
      exportInput.value = val
    }
  },
  { immediate: true },
)

onMounted(() => {
  void refresh(true)
  void refreshDictStatus()
  void refreshDesktopLanStatus()
})

onBeforeUnmount(() => {
  if (copiedTimer !== undefined) {
    window.clearTimeout(copiedTimer)
    copiedTimer = undefined
  }
})

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '—'
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function sourceLabel(source?: 'default' | 'env', envVar?: string): string {
  if (source === 'env') return envVar ? `环境变量 ${envVar}` : '环境变量'
  return '默认路径'
}

async function copyPath(key: 'dataDir' | 'contentDir' | 'lanUrl' | 'lanCode', text?: string) {
  if (!text) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    copiedKey.value = key
    if (copiedTimer) window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => {
      copiedKey.value = ''
    }, 1800)
  } catch {
    showToast('复制路径失败，请手动选中复制', 'error')
  }
}

function applySuggestion(path: string) {
  exportInput.value = path
  feedbackText.value = ''
  feedbackTone.value = ''
}

async function handleSave() {
  if (saving.value) return
  feedbackText.value = ''
  feedbackTone.value = ''
  const trimmed = exportInput.value.trim()
  if (!trimmed) {
    await handleResetToBrowser()
    return
  }
  try {
    const updated = await saveExportPath(trimmed, createIfMissing.value)
    exportInput.value = updated.defaultExportDir
    feedbackTone.value = 'success'
    feedbackText.value = `已保存默认导出路径：${updated.defaultExportDir}`
    showToast('已更新默认导出路径', 'success')
  } catch (err) {
    feedbackTone.value = 'error'
    feedbackText.value = err instanceof Error ? err.message : '保存默认导出路径失败'
  }
}

async function handleResetToBrowser() {
  if (saving.value) return
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    await clearExportPath()
    exportInput.value = ''
    feedbackTone.value = 'success'
    feedbackText.value = '已恢复为浏览器默认下载模式'
    showToast('已恢复默认（浏览器下载）', 'success')
  } catch (err) {
    feedbackTone.value = 'error'
    feedbackText.value = err instanceof Error ? err.message : '恢复默认失败'
  }
}
</script>

<template>
  <section class="trash-section storage-paths-section" aria-label="存储与路径">
    <div v-if="!localMode" class="storage-paths-head">
      <h3>存储与路径</h3>
      <button
        type="button"
        class="btn-sm"
        :disabled="loading"
        @click="refresh(true)"
      >
        <AppIcon name="refresh" :size="13" />
        <span>{{ loading ? '刷新中…' : '刷新占用' }}</span>
      </button>
    </div>

    <p v-if="loadError && !storageInfo" role="alert" class="task-error">{{ loadError }}</p>

    <!-- 0. Auto-Backup & Time Machine (Primary protection card) -->
    <AutoBackupCard v-if="showStorageBlock" @restored="emit('restored')" />

    <!-- 1A. Mobile Compact Storage Summary + Collapsible Paths -->
    <div v-if="localMode && showStorageBlock" class="storage-card storage-compact-card">
      <div class="storage-card-header">
        <span class="storage-card-title">本地存储</span>
        <div class="storage-compact-meta">
          <span class="storage-size">{{ formatBytes(totalLocalBytes) }}</span>
          <button
            type="button"
            class="btn-sm"
            :disabled="loading"
            @click="refresh(true)"
          >
            <AppIcon name="refresh" :size="12" />
            <span>{{ loading ? '刷新中' : '刷新' }}</span>
          </button>
        </div>
      </div>

      <details class="storage-paths-details">
        <summary>查看路径</summary>
        <div class="storage-path-list" style="margin-top: 8px">
          <div class="storage-path-row" data-storage-row="dataDir">
            <div class="storage-path-main">
              <div class="storage-path-label-line">
                <AppIcon name="database" :size="13" />
                <strong>数据库</strong>
                <span class="storage-size">{{ formatBytes(storageInfo?.dataDir.sizeBytes) }}</span>
              </div>
              <code class="storage-path-code" :title="storageInfo?.dataDir.path || ''">
                {{ storageInfo?.dataDir.path || '读取中…' }}
              </code>
            </div>
            <button
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.dataDir.path"
              @click="copyPath('dataDir', storageInfo?.dataDir.path)"
            >
              <AppIcon :name="copiedKey === 'dataDir' ? 'check' : 'copy'" :size="12" />
              <span>{{ copiedKey === 'dataDir' ? '已复制' : '复制' }}</span>
            </button>
          </div>
          <div class="storage-path-row" data-storage-row="contentDir">
            <div class="storage-path-main">
              <div class="storage-path-label-line">
                <AppIcon name="folder" :size="13" />
                <strong>离线内容</strong>
                <span class="storage-size">{{ formatBytes(storageInfo?.contentDir.sizeBytes) }}</span>
              </div>
              <code class="storage-path-code" :title="storageInfo?.contentDir.path || ''">
                {{ storageInfo?.contentDir.path || '读取中…' }}
              </code>
            </div>
            <button
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.contentDir.path"
              @click="copyPath('contentDir', storageInfo?.contentDir.path)"
            >
              <AppIcon :name="copiedKey === 'contentDir' ? 'check' : 'copy'" :size="12" />
              <span>{{ copiedKey === 'contentDir' ? '已复制' : '复制' }}</span>
            </button>
          </div>
        </div>
      </details>
    </div>

    <!-- 1B. Desktop Read-only Data & Content Directories -->
    <div v-if="!localMode" class="storage-card">
      <div class="storage-card-header">
        <span class="storage-card-title">数据文件路径（只读）</span>
        <div class="storage-compact-meta">
          <span
            class="storage-mode-pill"
            :data-mode="storageInfo?.storageMode === 'portable' ? 'directory' : 'browser'"
            data-testid="storage-mode-pill"
          >
            {{ storageModeText }}
          </span>
          <span
            v-if="isSingleFileSafe"
            class="storage-mode-pill"
            data-mode="directory"
            data-testid="storage-safe-mode-pill"
            title="当前位于便携/移动/同步目录，已自动启用单文件安全日志模式"
          >
            单文件安全模式
          </span>
          <span
            v-if="isReadOnlyMode"
            class="storage-mode-pill"
            data-mode="browser"
            data-testid="storage-readonly-pill"
            title="当前处于只读浏览模式，已禁用写入操作"
          >
            只读浏览
          </span>
        </div>
      </div>

      <div class="storage-path-list">
        <div class="storage-path-row" data-storage-row="dataDir">
          <div class="storage-path-main">
            <div class="storage-path-label-line">
              <AppIcon name="database" :size="14" />
              <strong>数据库与配置目录</strong>
              <span class="storage-badge" :data-source="storageInfo?.dataDir.source || 'default'">
                {{ sourceLabel(storageInfo?.dataDir.source, storageInfo?.dataDir.envVar) }}
              </span>
              <span class="storage-size">{{ formatBytes(storageInfo?.dataDir.sizeBytes) }}</span>
            </div>
            <code class="storage-path-code" :title="storageInfo?.dataDir.path || ''">
              {{ storageInfo?.dataDir.path || '读取中…' }}
            </code>
          </div>
          <div class="storage-path-actions">
            <button
              type="button"
              class="btn-sm storage-copy-btn"
              :disabled="!storageInfo?.dataDir.path"
              @click="copyPath('dataDir', storageInfo?.dataDir.path)"
            >
              <AppIcon :name="copiedKey === 'dataDir' ? 'check' : 'copy'" :size="13" />
              <span>{{ copiedKey === 'dataDir' ? '已复制' : '复制路径' }}</span>
            </button>
            <button
              v-if="canOpenInFileManager"
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.dataDir.exists"
              @click="openInFinder('dataDir')"
            >
              <AppIcon name="folder" :size="13" />
              <span>在 {{ fileManagerLabel }} 中打开</span>
            </button>
          </div>
        </div>

        <div class="storage-path-row" data-storage-row="contentDir">
          <div class="storage-path-main">
            <div class="storage-path-label-line">
              <AppIcon name="folder" :size="14" />
              <strong>离线内容与视频目录</strong>
              <span class="storage-badge" :data-source="storageInfo?.contentDir.source || 'default'">
                {{ sourceLabel(storageInfo?.contentDir.source, storageInfo?.contentDir.envVar) }}
              </span>
              <span class="storage-size">{{ formatBytes(storageInfo?.contentDir.sizeBytes) }}</span>
            </div>
            <code class="storage-path-code" :title="storageInfo?.contentDir.path || ''">
              {{ storageInfo?.contentDir.path || '读取中…' }}
            </code>
          </div>
          <div class="storage-path-actions">
            <button
              type="button"
              class="btn-sm storage-copy-btn"
              :disabled="!storageInfo?.contentDir.path"
              @click="copyPath('contentDir', storageInfo?.contentDir.path)"
            >
              <AppIcon :name="copiedKey === 'contentDir' ? 'check' : 'copy'" :size="13" />
              <span>{{ copiedKey === 'contentDir' ? '已复制' : '复制路径' }}</span>
            </button>
            <button
              v-if="canOpenInFileManager"
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.contentDir.exists"
              @click="openInFinder('contentDir')"
            >
              <AppIcon name="folder" :size="13" />
              <span>在 {{ fileManagerLabel }} 中打开</span>
            </button>
          </div>
        </div>
      </div>

      <div class="storage-export-footer" style="margin-top: 10px">
        <div class="storage-export-secondary-actions">
          <button
            type="button"
            class="btn-sm"
            :disabled="integrityBusy"
            data-testid="storage-integrity-btn"
            @click="handleIntegrityCheck('quick')"
          >
            <AppIcon name="check" :size="13" />
            <span>{{ integrityBusy ? '校验中…' : '校验资料完整性' }}</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="integrityBusy"
            data-testid="storage-integrity-deep-btn"
            @click="handleIntegrityCheck('deep')"
          >
            <span>深度哈希校验</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="migrateBusy"
            data-testid="storage-prepare-migrate-btn"
            @click="handlePrepareMigration"
          >
            <AppIcon name="database" :size="13" />
            <span>{{ migrateBusy ? '准备中…' : '安全准备迁移' }}</span>
          </button>
        </div>

        <p
          v-if="integrityError || integritySummaryText"
          class="storage-feedback"
          :data-tone="integrityError || (integrityResult && !integrityResult.ok) ? 'error' : 'success'"
          role="status"
          aria-live="polite"
          data-testid="storage-integrity-feedback"
        >
          {{ integrityError || integritySummaryText }}
        </p>
        <p
          v-if="migrateFeedback"
          class="storage-feedback"
          :data-tone="migrateTone || 'idle'"
          role="status"
          aria-live="polite"
          data-testid="storage-migrate-feedback"
        >
          {{ migrateFeedback }}
        </p>
      </div>
    </div>

    <!-- 2A. Android Mobile On-Demand Offline Dictionary, LAN Transfer & App Update -->
    <template v-if="localMode">
      <div v-if="showStorageBlock" class="storage-card" data-testid="offline-dictionary-card">
        <div class="storage-card-header">
          <span class="storage-card-title">离线英文词典</span>
          <span class="storage-mode-pill" :data-mode="dictStatus?.available ? 'directory' : 'browser'">
            {{ dictStatus?.available ? `${dictStatus.entries.toLocaleString()} 词` : '未挂载' }}
          </span>
        </div>
        <div class="storage-export-footer">
          <div class="storage-export-secondary-actions">
            <button
              type="button"
              class="btn-primary btn-sm"
              :disabled="dictBusy"
              @click="handleImportDictionary"
            >
              <AppIcon name="upload" :size="13" />
              <span>{{ dictBusy ? '处理中…' : (dictStatus?.available ? '更换词典' : '导入词典') }}</span>
            </button>
            <button
              v-if="dictStatus?.available"
              type="button"
              class="btn-sm"
              :disabled="dictBusy"
              @click="handleRemoveDictionary"
            >
              <AppIcon name="trash" :size="13" />
              <span>移除（{{ formatBytes(dictStatus.sizeBytes) }}）</span>
            </button>
          </div>
          <p
            v-if="dictFeedback"
            class="storage-feedback"
            :data-tone="dictFeedbackTone || 'idle'"
            role="status"
            aria-live="polite"
          >
            {{ dictFeedback }}
          </p>
        </div>
      </div>

      <template v-if="showSyncBlock">
        <LanTransferCard
          :sources="sources"
          @synced="emit('restored')"
          @dictionary-updated="refreshDictStatus"
          @connection-change="mobileLanConn = $event"
        />

        <AppUpdateCard
          :lan-connected="mobileLanConn.connected"
          :lan-base-url="mobileLanConn.baseUrl"
          :lan-pair-code="mobileLanConn.pairCode"
        />
      </template>
    </template>

    <!-- 2B. Desktop Configurable Default Export Directory & On-Demand LAN Transfer -->
    <template v-else>
    <div class="storage-card">
      <div class="storage-card-header">
        <span class="storage-card-title">默认导出路径</span>
        <span
          class="storage-mode-pill"
          :data-mode="isDirectoryMode ? 'directory' : 'browser'"
        >
          {{ isDirectoryMode ? '保存到本地目录' : '浏览器默认下载' }}
        </span>
      </div>

      <div class="storage-export-form">
        <input
          v-model="exportInput"
          type="text"
          class="storage-export-input"
          aria-label="默认导出路径"
          placeholder="留空则使用浏览器下载，例如 ~/Documents/learning-library-exports"
          :disabled="saving || isReadOnlyMode"
          @keydown.enter.prevent="handleSave"
        />
        <button
          v-if="isDesktopShell"
          type="button"
          class="btn-sm"
          :disabled="saving || pickingFolder || isReadOnlyMode"
          data-testid="storage-pick-folder-btn"
          @click="handlePickExportFolder"
        >
          <AppIcon name="folder" :size="13" />
          <span>{{ pickingFolder ? '选择中…' : '选择文件夹' }}</span>
        </button>
        <button
          type="button"
          class="btn-primary btn-sm"
          :disabled="saving || isReadOnlyMode"
          @click="handleSave"
        >
          {{ saving ? '保存中…' : '保存路径' }}
        </button>
      </div>

      <div class="storage-export-options">
        <label class="storage-checkbox">
          <input v-model="createIfMissing" type="checkbox" :disabled="saving" />
          <span>目录不存在时自动创建</span>
        </label>

        <div v-if="storageInfo?.portableExportsAvailable || storageInfo?.suggestedExportDirs?.length" class="storage-suggestions">
          <span class="storage-suggestions-label">常用位置：</span>
          <button
            v-if="storageInfo?.portableExportsAvailable"
            type="button"
            class="storage-suggestion-pill"
            :title="storageInfo.portableExportsDir || 'portable://exports'"
            :disabled="saving"
            @click="applySuggestion('portable://exports')"
          >
            便携目录 exports/
          </button>
          <button
            v-for="suggestion in storageInfo?.suggestedExportDirs || []"
            :key="suggestion"
            type="button"
            class="storage-suggestion-pill"
            :title="suggestion"
            :disabled="saving"
            @click="applySuggestion(suggestion)"
          >
            {{ suggestion.replace(/^\/Users\/[^/]+/, '~') }}
          </button>
        </div>
      </div>

      <div class="storage-export-footer">
        <div class="storage-export-secondary-actions">
          <button
            v-if="canOpenInFileManager"
            type="button"
            class="btn-sm"
            :disabled="!hasConfiguredExportDir || storageInfo?.defaultExportDirValid === false || saving"
            @click="openInFinder('exportDir')"
          >
            <AppIcon name="folder" :size="13" />
            <span>在 {{ fileManagerLabel }} 中打开</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="!hasConfiguredExportDir || saving"
            @click="handleResetToBrowser"
          >
            <AppIcon name="rotate-ccw" :size="13" />
            <span>恢复默认（浏览器下载）</span>
          </button>
        </div>

        <p
          class="storage-feedback"
          :data-tone="feedbackTone || (storageInfo?.defaultExportDir && !storageInfo.defaultExportDirValid ? 'error' : 'idle')"
          role="status"
          aria-live="polite"
        >
          <template v-if="feedbackText">
            {{ feedbackText }}
          </template>
          <template v-else-if="storageInfo?.defaultExportDir && !storageInfo.defaultExportDirValid">
            {{ storageInfo.defaultExportDirError || '当前配置的导出目录不可用，请重新设置' }}
          </template>
        </p>
      </div>
    </div>

    <!-- Desktop On-Demand LAN Secure Transfer Card (OFF by default) -->
    <div class="storage-card" data-testid="desktop-lan-transfer-card">
      <div class="storage-card-header">
        <span class="storage-card-title">手机局域网快传</span>
        <span
          class="storage-mode-pill"
          :data-mode="desktopLan?.enabled ? 'directory' : 'browser'"
          data-testid="desktop-lan-status-pill"
        >
          {{ desktopLan?.enabled ? `已开启 · 端口 ${desktopLan.port}` : '已关闭' }}
        </span>
      </div>

      <div v-if="desktopLan?.enabled" class="lan-desktop-active">
        <div class="lan-desktop-credential">
          <div class="lan-credential-block">
            <span class="lan-credential-label">局域网连接地址</span>
            <div class="lan-credential-row">
              <code class="storage-path-code" data-testid="desktop-lan-url">{{ desktopLan.primaryUrl }}</code>
              <button
                type="button"
                class="btn-sm"
                @click="copyPath('lanUrl', desktopLan.primaryUrl)"
              >
                <AppIcon :name="copiedKey === 'lanUrl' ? 'check' : 'copy'" :size="13" />
                <span>{{ copiedKey === 'lanUrl' ? '已复制' : '复制地址' }}</span>
              </button>
            </div>
          </div>

          <div class="lan-credential-block">
            <span class="lan-credential-label">6 位配对码</span>
            <div class="lan-credential-row">
              <strong class="lan-pair-code-big" data-testid="desktop-lan-code">
                {{ formatPairCodeDisplay(desktopLan.pairCode) }}
              </strong>
              <button
                type="button"
                class="btn-sm"
                @click="copyPath('lanCode', desktopLan.pairCode)"
              >
                <AppIcon :name="copiedKey === 'lanCode' ? 'check' : 'copy'" :size="13" />
                <span>{{ copiedKey === 'lanCode' ? '已复制' : '复制配对码' }}</span>
              </button>
            </div>
          </div>
        </div>

        <p class="storage-readonly-note">
          {{ desktopLan.hasDictionary ? `可同步离线词典（${formatBytes(desktopLan.dictionaryBytes)}）` : '未检测到离线词典 ecdict.db' }}
          <template v-if="desktopLan.latestApk?.available">
            · 已就绪本地安装包 v{{ desktopLan.latestApk.versionName }} ({{ desktopLan.latestApk.versionCode }})
          </template>
        </p>

        <div class="storage-export-secondary-actions">
          <button
            type="button"
            class="btn-sm"
            :disabled="desktopLanBusy"
            @click="handleRefreshDesktopLanCode"
          >
            <AppIcon name="refresh" :size="13" />
            <span>刷新配对码</span>
          </button>
          <button
            type="button"
            class="btn-danger btn-sm"
            :disabled="desktopLanBusy"
            data-testid="desktop-lan-disable-btn"
            @click="handleDisableDesktopLan"
          >
            <span>立即关闭</span>
          </button>
        </div>
      </div>

      <div v-else class="storage-export-secondary-actions">
        <button
          type="button"
          class="btn-primary btn-sm"
          :disabled="desktopLanBusy"
          data-testid="desktop-lan-enable-btn"
          @click="handleEnableDesktopLan"
        >
          <span>{{ desktopLanBusy ? '正在开启…' : '开启手机局域网快传' }}</span>
        </button>
      </div>

      <!-- Standalone Desktop Android APK Distribution Path -->
      <div class="lan-subpanel" data-testid="desktop-lan-apk-panel">
        <div class="lan-subpanel-head">
          <strong>局域网推送 Android APK</strong>
          <span class="storage-size">
            {{
              desktopLan?.latestApk?.available
                ? `v${desktopLan.latestApk.versionName} (${formatBytes(desktopLan.latestApk.sizeBytes)})`
                : '未就绪'
            }}
          </span>
        </div>
        <div class="storage-export-form">
          <input
            v-model="desktopApkPathInput"
            type="text"
            class="storage-export-input"
            aria-label="本地 Android APK 路径"
            placeholder="可选：指定本地 .apk 文件路径，或将 APK 放入本机缓存目录 apk/"
            :disabled="desktopLanBusy"
            data-testid="desktop-lan-apk-input"
            @keydown.enter.prevent="handleSaveDesktopApkPath"
          />
          <button
            v-if="isDesktopShell"
            type="button"
            class="btn-sm"
            :disabled="desktopLanBusy || pickingApkFile"
            data-testid="desktop-lan-pick-apk-btn"
            @click="handlePickDesktopApkFile"
          >
            <span>{{ pickingApkFile ? '选择中…' : '选择 APK' }}</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="desktopLanBusy"
            data-testid="desktop-lan-save-apk-btn"
            @click="handleSaveDesktopApkPath"
          >
            <span>保存</span>
          </button>
          <button
            v-if="desktopLan?.configuredApkPath"
            type="button"
            class="btn-ghost btn-sm"
            :disabled="desktopLanBusy"
            @click="handleClearDesktopApkPath"
          >
            <span>清除</span>
          </button>
        </div>
        <p v-if="desktopLan?.apkCacheDir" class="storage-readonly-note">
          默认缓存目录：<code>{{ desktopLan.apkCacheDir }}</code>
        </p>
      </div>

      <p v-if="desktopLanError" class="storage-feedback" data-tone="error" role="alert">
        {{ desktopLanError }}
      </p>
    </div>

    <AppUpdateCard
      :desktop-mode="true"
      :storage-mode="storageInfo?.storageMode"
    />
    </template>
  </section>
</template>
