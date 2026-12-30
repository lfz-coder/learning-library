<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isLocalBackend } from '../lib/backend'
import {
  formatRelativeTime,
  formatSnapshotBytes,
  openAutoBackupDirectory,
  openMediaMirrorDirectory,
} from '../lib/autoBackup'
import { isDesktopReadOnly, isTauriDesktop, pickDesktopFolder } from '../lib/desktopBridge'
import { useAutoBackup } from '../composables/useAutoBackup'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'
import KomaSwitch from './KomaSwitch.vue'
import TimeMachineDialog from './TimeMachineDialog.vue'

const emit = defineEmits<{
  restored: []
}>()

const {
  status,
  mediaMirror,
  savingConfig,
  runningNow,
  refreshStatus,
  refreshMediaMirrorStatus,
  setEnabled,
  setBackupDir,
  setMediaMirrorEnabled,
  runNow,
  runMediaMirror,
  cancelMediaMirrorSync,
} = useAutoBackup()
const { showToast } = useToast()

const localMode = isLocalBackend()
const isDesktopShell = computed(() => isTauriDesktop())
const isReadOnly = computed(() => Boolean(status.value?.readOnly || isDesktopReadOnly()))

const timeMachineOpen = ref(false)
const editingDir = ref(false)
const dirInput = ref('')
const dirError = ref('')
const pickingDir = ref(false)
const mirrorExpanded = ref(false)
const mirrorBusy = ref(false)
let pollTimer: number | undefined
let mirrorPollTimer: number | undefined

function stopMirrorFastPoll() {
  if (mirrorPollTimer !== undefined) {
    window.clearInterval(mirrorPollTimer)
    mirrorPollTimer = undefined
  }
}

function startMirrorFastPoll() {
  if (localMode || mirrorPollTimer !== undefined) return
  mirrorPollTimer = window.setInterval(() => {
    void refreshMediaMirrorStatus(true).then(next => {
      if (!next?.running) {
        stopMirrorFastPoll()
      }
    })
  }, 1000)
}

watch(
  () => mediaMirror.value?.running,
  running => {
    if (running) {
      mirrorExpanded.value = true
      startMirrorFastPoll()
    } else {
      stopMirrorFastPoll()
    }
  },
)

onMounted(() => {
  void refreshStatus(false)
  if (!localMode) {
    void refreshMediaMirrorStatus(true)
  }
  pollTimer = window.setInterval(() => {
    void refreshStatus(true)
    if (!localMode && !mediaMirror.value?.running) {
      void refreshMediaMirrorStatus(true)
    }
  }, 15_000)
})

onBeforeUnmount(() => {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer)
    pollTimer = undefined
  }
  stopMirrorFastPoll()
})

const healthDotTone = computed<'ok' | 'pending' | 'error' | 'disabled'>(() => {
  const h = status.value?.health
  if (h === 'ok') return 'ok'
  if (h === 'pending' || h === 'warning') return 'pending'
  if (h === 'error') return 'error'
  return 'disabled'
})

const statusSummary = computed(() => {
  const s = status.value
  if (!s) return '正在读取自动备份状态…'
  if (s.readOnly) return '只读浏览模式，已暂停自动快照'
  if (!s.enabled) return '自动备份已关闭'
  if (s.health === 'error') return s.lastError ? `上次快照失败：${s.lastError}` : '备份目录不可用'
  if (s.running) return '正在后台生成热快照…'
  if (s.dirty) return '等待落盘…（静默 60 秒后自动快照）'
  if (s.lastSnapshotAt) {
    const sz = formatSnapshotBytes(s.lastSnapshotBytes)
    return `已保护 · ${formatRelativeTime(s.lastSnapshotAt)}自动快照（${sz}）`
  }
  return '已开启 · 等待首次自动快照'
})

async function handleToggle(next: boolean) {
  if (savingConfig.value || isReadOnly.value) return
  try {
    await setEnabled(next)
    showToast(next ? '已开启准实时自动备份' : '已暂停自动备份', 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '切换自动备份开关失败', 'error')
  }
}

async function handleChangeDir() {
  if (savingConfig.value || pickingDir.value || isReadOnly.value) return
  dirError.value = ''
  if (isDesktopShell.value) {
    pickingDir.value = true
    try {
      const picked = await pickDesktopFolder(status.value?.backupDir || '', '选择自动备份目录')
      if (picked) {
        await setBackupDir(picked, true)
        showToast('已更新自动备份目录', 'success')
      }
    } catch (err) {
      dirError.value = err instanceof Error ? err.message : '更新备份目录失败'
      showToast(dirError.value, 'error')
    } finally {
      pickingDir.value = false
    }
    return
  }
  dirInput.value = status.value?.backupDir || ''
  editingDir.value = !editingDir.value
}

async function handleSaveDir() {
  if (savingConfig.value) return
  dirError.value = ''
  try {
    await setBackupDir(dirInput.value.trim(), true)
    editingDir.value = false
    showToast('已更新自动备份目录', 'success')
  } catch (err) {
    dirError.value = err instanceof Error ? err.message : '保存备份目录失败'
  }
}

async function handleResetDefaultDir() {
  if (savingConfig.value) return
  dirError.value = ''
  try {
    await setBackupDir('', true)
    editingDir.value = false
    showToast('已恢复默认独立备份目录', 'info')
  } catch (err) {
    dirError.value = err instanceof Error ? err.message : '恢复默认目录失败'
  }
}

async function handleOpenDir() {
  try {
    await openAutoBackupDirectory()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开备份目录失败', 'error')
  }
}

async function handleRunNow() {
  if (runningNow.value || isReadOnly.value) return
  try {
    const res = await runNow()
    showToast(`已生成热快照（${formatSnapshotBytes(res.sizeBytes)}）`, 'success')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '立即备份失败', 'error')
  }
}

const mirrorSummary = computed(() => {
  const m = mediaMirror.value
  if (!m) return '未开启'
  if (m.running) {
    if (m.cancelling) return '正在取消同步…'
    if (m.totalFiles > 0) {
      return `同步中 ${m.processedFiles}/${m.totalFiles}（${m.percent}%）`
    }
    return '正在扫描媒体目录…'
  }
  if (m.lastError) return `同步失败：${m.lastError}`
  if (m.cancelled) {
    return `已中断（已同步 ${m.copiedFiles} / 跳过 ${m.skippedFiles}），下次自动续传`
  }
  if (m.lastSyncAt) {
    const delta = m.copiedFiles > 0
      ? `新增 ${m.copiedFiles} 项（${formatSnapshotBytes(m.copiedBytes)}）`
      : `0 变更（跳过 ${m.skippedFiles} 项）`
    return `${formatRelativeTime(m.lastSyncAt)} · ${delta}`
  }
  return m.enabled ? '已开启 · 导入或上传媒体后自动增量同步' : '默认关闭 · 按需增量镜像冷媒体'
})

async function handleToggleMirror(next: boolean) {
  if (savingConfig.value || isReadOnly.value) return
  try {
    await setMediaMirrorEnabled(next)
    if (next) mirrorExpanded.value = true
    showToast(next ? '已开启冷媒体增量镜像' : '已关闭冷媒体增量镜像', 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '更新冷媒体镜像开关失败', 'error')
  }
}

async function handleRunMirror() {
  if (mirrorBusy.value || isReadOnly.value) return
  mirrorBusy.value = true
  try {
    mirrorExpanded.value = true
    const res = await runMediaMirror({ trigger: 'manual' })
    if (res.running || res.started) {
      startMirrorFastPoll()
    }
    showToast(res.alreadyRunning ? '冷媒体同步正在进行中' : '已启动冷媒体增量同步', 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '启动冷媒体同步失败', 'error')
  } finally {
    mirrorBusy.value = false
  }
}

async function handleCancelMirror() {
  if (mirrorBusy.value || isReadOnly.value) return
  mirrorBusy.value = true
  try {
    await cancelMediaMirrorSync()
    showToast('正在停止冷媒体同步…', 'info')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '取消冷媒体同步失败', 'error')
  } finally {
    mirrorBusy.value = false
  }
}

async function handleOpenMirrorDir() {
  try {
    await openMediaMirrorDirectory()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '打开镜像目录失败', 'error')
  }
}
</script>

<template>
  <div class="storage-card auto-backup-card" data-testid="auto-backup-card">
    <!-- Row 1: 1 status dot + 1 toggle switch -->
    <div class="ab-top-row">
      <div class="ab-status-group">
        <span
          class="ab-dot"
          :data-tone="healthDotTone"
          data-testid="auto-backup-health-dot"
          aria-hidden="true"
        />
        <div class="ab-status-copy">
          <div class="ab-title-line">
            <span class="storage-card-title">准实时自动备份</span>
            <span
              v-if="status?.cloudProvider"
              class="ab-cloud-badge"
              data-testid="auto-backup-cloud-badge"
            >
              已连接云盘 · {{ status.cloudProvider.label }}
            </span>
          </div>
          <p class="ab-status-text" data-testid="auto-backup-status-text">{{ statusSummary }}</p>
        </div>
      </div>

      <KomaSwitch
        :model-value="Boolean(status?.enabled)"
        aria-label="开启准实时自动备份"
        :disabled="savingConfig || isReadOnly"
        data-testid="auto-backup-switch"
        @update:model-value="handleToggle"
      />
    </div>

    <!-- Row 2: 1 directory row (PC) or local vault summary (Android) -->
    <div v-if="!localMode" class="ab-dir-row">
      <div class="ab-dir-main">
        <AppIcon name="folder" :size="13" />
        <code class="ab-dir-code" :title="status?.backupDir || ''" data-testid="auto-backup-dir-text">
          {{ status?.backupDir || '读取中…' }}
        </code>
      </div>
      <div class="ab-dir-actions">
        <button
          type="button"
          class="btn-sm"
          :disabled="savingConfig || pickingDir || isReadOnly"
          data-testid="auto-backup-change-dir-btn"
          @click="handleChangeDir"
        >
          <span>{{ editingDir ? '收起' : '更改目录' }}</span>
        </button>
        <button
          type="button"
          class="btn-sm"
          :disabled="!status?.backupDir"
          @click="handleOpenDir"
        >
          <span>打开目录</span>
        </button>
      </div>
    </div>

    <!-- Inline directory editor for Web dev mode -->
    <div v-if="!localMode && editingDir" class="ab-dir-editor">
      <input
        v-model="dirInput"
        type="text"
        class="ab-dir-input"
        placeholder="输入独立的绝对路径（支持 iCloud / OneDrive / 外置硬盘）"
        data-testid="auto-backup-dir-input"
        @keydown.enter.prevent="handleSaveDir"
      />
      <div class="ab-dir-editor-actions">
        <button
          type="button"
          class="btn-sm btn-primary"
          :disabled="savingConfig"
          data-testid="auto-backup-dir-save-btn"
          @click="handleSaveDir"
        >
          保存并验证
        </button>
        <button
          v-if="status?.isCustomDir"
          type="button"
          class="btn-sm"
          :disabled="savingConfig"
          @click="handleResetDefaultDir"
        >
          恢复默认
        </button>
      </div>
      <p v-if="dirError" class="ab-dir-error" role="alert">{{ dirError }}</p>
    </div>

    <div v-if="localMode" class="ab-dir-row">
      <div class="ab-dir-main">
        <AppIcon name="database" :size="13" />
        <span class="ab-vault-text">
          本地安全保险箱（已存 {{ status?.snapshotCount ?? 0 }} 份 · 约 {{ formatSnapshotBytes(status?.totalBytes) }}）
        </span>
      </div>
      <button
        type="button"
        class="btn-sm"
        :disabled="runningNow"
        data-testid="auto-backup-run-now-btn"
        @click="handleRunNow"
      >
        <span>{{ runningNow ? '备份中…' : '立即备份' }}</span>
      </button>
    </div>

    <!-- Row 3: 1 Time Machine entry + quick snapshot count -->
    <div class="ab-footer-row">
      <span class="ab-quota-hint">
        已保存 {{ status?.snapshotCount ?? 0 }} 份热快照（{{ formatSnapshotBytes(status?.totalBytes) }}）
      </span>
      <div class="ab-footer-actions">
        <button
          v-if="!localMode"
          type="button"
          class="btn-sm"
          :disabled="runningNow || isReadOnly"
          data-testid="auto-backup-run-now-btn"
          @click="handleRunNow"
        >
          <AppIcon name="refresh" :size="12" />
          <span>{{ runningNow ? '快照中…' : '立即快照' }}</span>
        </button>
        <button
          type="button"
          class="btn-sm btn-primary"
          data-testid="open-time-machine-btn"
          @click="timeMachineOpen = true"
        >
          <AppIcon name="rotate-ccw" :size="12" />
          <span>时光机恢复</span>
        </button>
      </div>
    </div>

    <!-- Row 4: Compact Cold Media Incremental Mirror (PC) or LAN delta hint (Android) -->
    <div v-if="!localMode" class="ab-mirror-block" data-testid="media-mirror-panel">
      <div class="ab-mirror-head">
        <button
          type="button"
          class="ab-mirror-toggle-head"
          :aria-expanded="mirrorExpanded || Boolean(mediaMirror?.running)"
          data-testid="media-mirror-expand-btn"
          @click="mirrorExpanded = !mirrorExpanded"
        >
          <span class="ab-mirror-title">冷媒体增量镜像</span>
          <span class="ab-mirror-summary" data-testid="media-mirror-summary">{{ mirrorSummary }}</span>
        </button>
        <div class="ab-mirror-head-actions">
          <button
            v-if="mediaMirror?.running"
            type="button"
            class="btn-sm"
            :disabled="mirrorBusy || mediaMirror.cancelling || isReadOnly"
            data-testid="media-mirror-cancel-btn"
            @click="handleCancelMirror"
          >
            {{ mediaMirror.cancelling ? '取消中…' : '取消' }}
          </button>
          <button
            v-else
            type="button"
            class="btn-sm"
            :disabled="mirrorBusy || isReadOnly"
            data-testid="media-mirror-run-btn"
            @click="handleRunMirror"
          >
            立即同步
          </button>
          <KomaSwitch
            :model-value="Boolean(mediaMirror?.enabled)"
            aria-label="开启冷媒体增量镜像"
            :disabled="savingConfig || isReadOnly"
            data-testid="media-mirror-switch"
            @update:model-value="handleToggleMirror"
          />
        </div>
      </div>

      <div v-if="mediaMirror?.running" class="ab-mirror-progress" data-testid="media-mirror-progress">
        <div class="progress-track">
          <div
            class="progress-bar-inner animated"
            :style="{ width: Math.max(4, mediaMirror.percent || 0) + '%' }"
          />
        </div>
        <div class="ab-mirror-progress-meta">
          <span>
            已拷 {{ mediaMirror.copiedFiles }} · 跳过 {{ mediaMirror.skippedFiles }} / {{ mediaMirror.totalFiles }}
          </span>
          <span>{{ formatSnapshotBytes(mediaMirror.copiedBytes) }}</span>
        </div>
      </div>

      <div v-if="mirrorExpanded && !mediaMirror?.running" class="ab-mirror-detail">
        <code class="ab-dir-code" :title="mediaMirror?.mirrorDir || ''">
          {{ mediaMirror?.mirrorDir || '' }}
        </code>
        <button
          v-if="mediaMirror?.lastSyncAt"
          type="button"
          class="btn-sm"
          @click="handleOpenMirrorDir"
        >
          打开镜像
        </button>
      </div>
    </div>

    <p v-else class="ab-mobile-media-hint" data-testid="mobile-media-delta-hint">
      大体积图片与音视频请在「局域网快传」中一键增量补全
    </p>

    <TimeMachineDialog
      v-model:open="timeMachineOpen"
      @restored="emit('restored')"
    />
  </div>
</template>

<style scoped>
.auto-backup-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.ab-top-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.ab-status-group {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
}

.ab-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  margin-top: 5px;
  flex-shrink: 0;
  background: var(--text-muted, #9ca3af);
  box-shadow: 0 0 0 3px rgba(156, 163, 175, 0.16);
}

.ab-dot[data-tone='ok'] {
  background: #10b981;
  box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18);
}

.ab-dot[data-tone='pending'] {
  background: #f59e0b;
  box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18);
}

.ab-dot[data-tone='error'] {
  background: #ef4444;
  box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.18);
}

.ab-status-copy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.ab-title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.ab-cloud-badge {
  font-size: 0.7rem;
  font-weight: 600;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(16, 185, 129, 0.13);
  color: #047857;
}

.ab-status-text {
  margin: 0;
  font-size: 0.78rem;
  color: var(--text-muted);
  line-height: 1.4;
}

.ab-dir-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-md, 8px);
  background: var(--surface-2, rgba(0, 0, 0, 0.03));
  border: 1px solid var(--border, rgba(0, 0, 0, 0.07));
}

.ab-dir-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  color: var(--text-muted);
}

.ab-dir-code {
  font-size: 0.74rem;
  color: var(--text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ab-vault-text {
  font-size: 0.78rem;
  color: var(--text);
}

.ab-dir-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.ab-dir-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.ab-dir-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 10px;
  font-size: 0.8rem;
  border-radius: 7px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.14));
  background: var(--surface, #fff);
  color: var(--text);
}

.ab-dir-editor-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ab-dir-error {
  margin: 0;
  font-size: 0.76rem;
  color: #dc2626;
}

.ab-footer-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}

.ab-quota-hint {
  font-size: 0.75rem;
  color: var(--text-muted);
}

.ab-footer-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.ab-mirror-block {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding-top: 8px;
  border-top: 1px solid var(--line, var(--border, rgba(0, 0, 0, 0.08)));
}

.ab-mirror-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.ab-mirror-toggle-head {
  appearance: none;
  border: none;
  background: transparent;
  padding: 0;
  margin: 0;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
  color: inherit;
}

.ab-mirror-title {
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--text);
}

.ab-mirror-summary {
  font-size: 0.74rem;
  color: var(--muted, var(--text-muted));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ab-mirror-head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.ab-mirror-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ab-mirror-progress-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 0.72rem;
  color: var(--muted, var(--text-muted));
}

.ab-mirror-detail {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 8px;
  border-radius: var(--radius-control, 8px);
  background: color-mix(in srgb, var(--surface, transparent) 72%, transparent);
  border: 1px solid var(--line, var(--border, rgba(0, 0, 0, 0.08)));
}

.ab-mobile-media-hint {
  margin: 0;
  padding-top: 6px;
  border-top: 1px solid var(--line, var(--border, rgba(0, 0, 0, 0.08)));
  font-size: 0.74rem;
  color: var(--muted, var(--text-muted));
}
</style>
