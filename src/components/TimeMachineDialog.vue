<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isLocalBackend } from '../lib/backend'
import {
  devicePlatformLabel,
  exportSnapshotFile,
  formatExactTimestamp,
  formatRelativeTime,
  formatSnapshotBytes,
  tierLabel,
  type RestoreMode,
  type SnapshotItem,
} from '../lib/autoBackup'
import { useAutoBackup } from '../composables/useAutoBackup'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'
import KomaBottomDrawer from './KomaBottomDrawer.vue'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  'update:open': [value: boolean]
  close: []
  restored: []
}>()

const {
  snapshots,
  loadingSnapshots,
  runningNow,
  restoring,
  refreshSnapshots,
  runNow,
  restoreSnapshot,
  importRestoreFile,
} = useAutoBackup()
const { confirm } = useConfirm()
const { showToast } = useToast()

const localMode = isLocalBackend()
const selectedMode = ref<RestoreMode>('replace')
const userTouchedMode = ref(false)
const fileInputRef = ref<HTMLInputElement>()
const desktopDialogRef = ref<HTMLDialogElement>()
const exportingId = ref('')
const isMobileViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)

function selectRestoreMode(mode: RestoreMode) {
  selectedMode.value = mode
  userTouchedMode.value = true
}

function onResize() {
  if (typeof window !== 'undefined') {
    isMobileViewport.value = window.innerWidth <= 768
  }
}

onMounted(() => {
  window.addEventListener('resize', onResize)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onResize)
})

const isDrawerMode = computed(() => localMode || isMobileViewport.value)

watch(
  [() => props.open, isDrawerMode],
  async ([isOpen, drawerMode], [wasOpen]) => {
    if (isOpen) {
      if (!wasOpen) {
        userTouchedMode.value = false
        void refreshSnapshots()
      }
      await nextTick()
      const dlg = desktopDialogRef.value
      if (dlg && !dlg.open && !drawerMode) {
        dlg.showModal()
      }
    } else {
      const dlg = desktopDialogRef.value
      if (dlg && dlg.open) {
        dlg.close()
      }
    }
  },
  { immediate: true },
)

function close() {
  const dlg = desktopDialogRef.value
  if (dlg && dlg.open) {
    dlg.close()
  }
  emit('update:open', false)
  emit('close')
}

function onNativeDialogClick(event: MouseEvent) {
  if (event.target === desktopDialogRef.value) {
    close()
  }
}

function formatCountsSummary(snap: SnapshotItem): string {
  const c = snap.counts
  const parts: string[] = [
    `${c.sources} 资料源`,
    `${c.chapters} 章节`,
    `${c.notes} 便利贴`,
  ]
  if (c.vocabulary > 0) parts.push(`${c.vocabulary} 生词`)
  parts.push(formatSnapshotBytes(snap.sizeBytes))
  return parts.join(' · ')
}

async function handleRunNow() {
  if (runningNow.value) return
  try {
    const res = await runNow()
    const sz = formatSnapshotBytes(res.sizeBytes)
    showToast(`已生成最新热快照（${sz}）`, 'success')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '生成快照失败', 'error')
  }
}

async function handleRestore(snap: SnapshotItem) {
  if (restoring.value) return
  const mode = selectedMode.value
  const modeDesc =
    mode === 'replace'
      ? '时光机回滚（精确还原到该时间点状态，本地冷媒体文件不受影响）'
      : '跨端合并（按 ID 合并写入，保留本机独有资料源）'
  const ok = await confirm({
    title: '确认从快照恢复',
    message: `即将把资料库恢复至「${formatExactTimestamp(snap.createdAt)}」（${tierLabel(snap.tier)}）。\n\n恢复模式：${modeDesc}\n\n安全保障：恢复前系统会自动留存一份「恢复前自动保护（pre-restore）」快照，如恢复后发现不满意可随时一键撤回。确定继续吗？`,
    confirmText: '确认恢复',
  })
  if (!ok) return
  try {
    const res = await restoreSnapshot(snap.snapshotId, mode)
    const r = res.restored || {}
    showToast(
      `已恢复 ${r.sources ?? 0} 个资料源、${r.notes ?? 0} 条便利贴；恢复前保护快照已自动留存，随时可撤回`,
      'success',
    )
    emit('restored')
    close()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '恢复快照失败', 'error')
  }
}

async function handleExport(snap: SnapshotItem) {
  if (exportingId.value) return
  exportingId.value = snap.snapshotId
  try {
    const res = await exportSnapshotFile(snap)
    showToast(
      res.mode === 'share' ? `已调起系统分享：${res.filename}` : `已开始下载：${res.filename}`,
      'success',
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导出快照失败'
    if (!/取消/.test(msg)) {
      showToast(msg, 'error')
    }
  } finally {
    exportingId.value = ''
  }
}

function triggerImportPick() {
  fileInputRef.value?.click()
}

async function onImportFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return

  // Cross-device snapshot import defaults to merge mode unless user explicitly chose a mode
  const importMode: RestoreMode = userTouchedMode.value ? selectedMode.value : 'merge'
  const ok = await confirm({
    title: '从外部热快照导入恢复',
    message: `即将导入「${file.name}」（${formatSnapshotBytes(file.size)}）。\n\n将先校验 SHA-256 完整性并自动留存「恢复前自动保护」快照，然后以「${importMode === 'merge' ? '跨端合并' : '时光机回滚'}」模式恢复数据。确定继续吗？`,
    confirmText: '校验并恢复',
  })
  if (!ok) return
  try {
    const res = await importRestoreFile(file, importMode)
    const r = res.restored || {}
    showToast(
      `外部快照恢复成功：${r.sources ?? 0} 个资料源、${r.notes ?? 0} 条便利贴（已自动留存恢复前保护快照）`,
      'success',
    )
    emit('restored')
    close()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导入恢复失败', 'error')
  }
}
</script>

<template>
  <input
    ref="fileInputRef"
    type="file"
    accept=".zip,.koma-snap.zip,application/zip"
    style="display: none"
    data-testid="time-machine-import-input"
    @change="onImportFilePicked"
  />

  <!-- Mobile / Local Drawer -->
  <KomaBottomDrawer
    v-if="isDrawerMode"
    :open="open"
    title="时光机恢复"
    aria-label="时光机恢复"
    content-class="tm-drawer"
    @update:open="val => { if (!val) close() }"
  >
    <div class="tm-container" data-testid="time-machine-dialog">
      <div class="tm-header">
        <div>
          <h3 class="tm-title">时光机恢复</h3>
          <p class="tm-subtitle">恢复前强制生成 pre-restore 保护快照，随时可撤回</p>
        </div>
        <button type="button" class="btn-ghost btn-sm" aria-label="关闭时光机" @click="close">
          <AppIcon name="close" :size="15" />
        </button>
      </div>

      <div class="tm-toolbar">
        <div class="tm-mode-seg" role="radiogroup" aria-label="恢复模式">
          <button
            type="button"
            class="tm-mode-btn"
            :class="{ active: selectedMode === 'replace' }"
            data-testid="tm-mode-replace"
            @click="selectRestoreMode('replace')"
          >
            时光机回滚
          </button>
          <button
            type="button"
            class="tm-mode-btn"
            :class="{ active: selectedMode === 'merge' }"
            data-testid="tm-mode-merge"
            @click="selectRestoreMode('merge')"
          >
            跨端合并
          </button>
        </div>
        <div class="tm-toolbar-actions">
          <button
            type="button"
            class="btn-sm"
            :disabled="runningNow || restoring"
            data-testid="tm-run-now-btn"
            @click="handleRunNow"
          >
            <AppIcon name="refresh" :size="13" />
            <span>{{ runningNow ? '备份中…' : '立即快照' }}</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="restoring"
            data-testid="tm-import-btn"
            @click="triggerImportPick"
          >
            <AppIcon name="upload" :size="13" />
            <span>导入快照</span>
          </button>
        </div>
      </div>

      <div class="tm-list">
        <p v-if="loadingSnapshots && !snapshots.length" class="tm-empty">正在读取快照时间线…</p>
        <p v-else-if="!snapshots.length" class="tm-empty">暂无历史快照，点击「立即快照」生成首份保护记录。</p>
        <div
          v-for="snap in snapshots"
          :key="snap.snapshotId"
          class="tm-item"
          data-testid="tm-snapshot-item"
          :data-snapshot-id="snap.snapshotId"
          :data-tier="snap.tier"
        >
          <div class="tm-item-main">
            <div class="tm-item-top">
              <span class="tm-item-time">{{ formatRelativeTime(snap.createdAt) }}</span>
              <span class="tm-item-exact">{{ formatExactTimestamp(snap.createdAt) }}</span>
              <span class="tm-tier-badge" :data-tier="snap.tier">{{ tierLabel(snap.tier) }}</span>
              <span class="tm-device-badge">{{ devicePlatformLabel(snap.device?.platform) }}</span>
            </div>
            <div class="tm-item-meta">{{ formatCountsSummary(snap) }}</div>
          </div>
          <div class="tm-item-actions">
            <button
              type="button"
              class="btn-sm btn-primary"
              :disabled="restoring"
              data-testid="tm-restore-btn"
              @click="handleRestore(snap)"
            >
              <AppIcon name="rotate-ccw" :size="12" />
              <span>{{ restoring ? '恢复中…' : '恢复到此版本' }}</span>
            </button>
            <button
              type="button"
              class="btn-sm"
              :disabled="exportingId === snap.snapshotId"
              data-testid="tm-export-btn"
              @click="handleExport(snap)"
            >
              <AppIcon name="download" :size="12" />
              <span>导出</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </KomaBottomDrawer>

  <!-- Desktop Native Top-Layer Modal Dialog (stacks cleanly above LibraryManagerDialog) -->
  <dialog
    v-else
    ref="desktopDialogRef"
    class="tm-native-dialog"
    aria-label="时光机恢复"
    data-testid="time-machine-dialog"
    @cancel.prevent="close"
    @click="onNativeDialogClick"
  >
    <div v-if="open" class="tm-modal">
        <div class="tm-header">
          <div>
            <h3 class="tm-title">时光机恢复</h3>
            <p class="tm-subtitle">
              所有热快照内置 SHA-256 校验，恢复前强制自动留存 <code>pre-restore</code> 保护快照，随时可撤回
            </p>
          </div>
          <button type="button" class="btn-ghost btn-sm" aria-label="关闭时光机" @click="close">
            <AppIcon name="close" :size="16" />
          </button>
        </div>

        <div class="tm-toolbar">
          <div class="tm-mode-seg" role="radiogroup" aria-label="恢复模式">
            <button
              type="button"
              class="tm-mode-btn"
              :class="{ active: selectedMode === 'replace' }"
              data-testid="tm-mode-replace"
              title="精确回滚业务数据到所选快照时间点（不删本地冷媒体文件）"
              @click="selectRestoreMode('replace')"
            >
              时光机回滚（精确还原）
            </button>
            <button
              type="button"
              class="tm-mode-btn"
              :class="{ active: selectedMode === 'merge' }"
              data-testid="tm-mode-merge"
              title="按 ID 合并写入，保留本机独有的其他资料源"
              @click="selectRestoreMode('merge')"
            >
              跨端合并（保留独有）
            </button>
          </div>
          <div class="tm-toolbar-actions">
            <button
              type="button"
              class="btn-sm"
              :disabled="runningNow || restoring"
              data-testid="tm-run-now-btn"
              @click="handleRunNow"
            >
              <AppIcon name="refresh" :size="13" />
              <span>{{ runningNow ? '备份中…' : '立即快照' }}</span>
            </button>
            <button
              type="button"
              class="btn-sm"
              :disabled="restoring"
              data-testid="tm-import-btn"
              @click="triggerImportPick"
            >
              <AppIcon name="upload" :size="13" />
              <span>从文件导入快照</span>
            </button>
          </div>
        </div>

        <div class="tm-list">
          <p v-if="loadingSnapshots && !snapshots.length" class="tm-empty">正在读取快照时间线…</p>
          <p v-else-if="!snapshots.length" class="tm-empty">暂无历史快照，点击「立即快照」生成首份保护记录。</p>
          <div
            v-for="snap in snapshots"
            :key="snap.snapshotId"
            class="tm-item"
            data-testid="tm-snapshot-item"
            :data-snapshot-id="snap.snapshotId"
            :data-tier="snap.tier"
          >
            <div class="tm-item-main">
              <div class="tm-item-top">
                <span class="tm-item-time">{{ formatRelativeTime(snap.createdAt) }}</span>
                <span class="tm-item-exact">{{ formatExactTimestamp(snap.createdAt) }}</span>
                <span class="tm-tier-badge" :data-tier="snap.tier">{{ tierLabel(snap.tier) }}</span>
                <span class="tm-device-badge">{{ devicePlatformLabel(snap.device?.platform) }}</span>
              </div>
              <div class="tm-item-meta">{{ formatCountsSummary(snap) }}</div>
            </div>
            <div class="tm-item-actions">
              <button
                type="button"
                class="btn-sm btn-primary"
                :disabled="restoring"
                data-testid="tm-restore-btn"
                @click="handleRestore(snap)"
              >
                <AppIcon name="rotate-ccw" :size="12" />
                <span>{{ restoring ? '恢复中…' : '恢复到此版本' }}</span>
              </button>
              <button
                type="button"
                class="btn-sm"
                :disabled="exportingId === snap.snapshotId"
                data-testid="tm-export-btn"
                @click="handleExport(snap)"
              >
                <AppIcon name="download" :size="12" />
                <span>导出</span>
              </button>
            </div>
          </div>
        </div>
      </div>
  </dialog>
</template>

<style scoped>
.tm-native-dialog {
  border: none;
  padding: 0;
  margin: auto;
  background: transparent;
  max-width: min(720px, calc(100vw - 32px));
  max-height: min(84vh, 700px);
  width: min(700px, calc(100vw - 32px));
  overflow: visible;
}

.tm-native-dialog::backdrop {
  background: rgba(15, 20, 28, 0.44);
  backdrop-filter: blur(4px);
}

.tm-modal {
  width: 100%;
  max-height: min(82vh, 680px);
  background: var(--surface, #fff);
  color: var(--text, #1f2937);
  border: 1px solid var(--border, rgba(0, 0, 0, 0.1));
  border-radius: var(--radius-lg, 14px);
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.22);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 18px 20px;
  gap: 14px;
  box-sizing: border-box;
}

.tm-container {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 8px 16px 20px;
  max-height: 82vh;
  overflow: hidden;
}

.tm-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.tm-title {
  margin: 0;
  font-size: 1rem;
  font-weight: 650;
  color: var(--text);
}

.tm-subtitle {
  margin: 4px 0 0;
  font-size: 0.78rem;
  color: var(--text-muted);
  line-height: 1.45;
}

.tm-subtitle code {
  font-size: 0.74rem;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-2, rgba(0, 0, 0, 0.05));
}

.tm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border, rgba(0, 0, 0, 0.08));
}

.tm-mode-seg {
  display: inline-flex;
  background: var(--surface-2, rgba(0, 0, 0, 0.045));
  border-radius: 8px;
  padding: 2px;
  gap: 2px;
}

.tm-mode-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 0.78rem;
  font-weight: 500;
  padding: 5px 10px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.tm-mode-btn.active {
  background: var(--surface, #fff);
  color: var(--text);
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}

.tm-toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tm-list {
  flex: 1;
  min-height: 140px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-right: 2px;
}

.tm-empty {
  text-align: center;
  padding: 36px 12px;
  color: var(--text-muted);
  font-size: 0.85rem;
  margin: 0;
}

.tm-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid var(--border, rgba(0, 0, 0, 0.08));
  background: var(--surface-2, rgba(0, 0, 0, 0.02));
}

.tm-item-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tm-item-top {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.tm-item-time {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text);
}

.tm-item-exact {
  font-size: 0.75rem;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.tm-tier-badge {
  font-size: 0.7rem;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft, rgba(59, 130, 246, 0.12));
  color: var(--accent, #2563eb);
}

.tm-tier-badge[data-tier='pre-restore'] {
  background: rgba(217, 119, 6, 0.14);
  color: #b45309;
}

.tm-tier-badge[data-tier='daily'],
.tm-tier-badge[data-tier='weekly'] {
  background: rgba(16, 185, 129, 0.14);
  color: #047857;
}

.tm-device-badge {
  font-size: 0.7rem;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border, rgba(0, 0, 0, 0.1));
  color: var(--text-muted);
}

.tm-item-meta {
  font-size: 0.76rem;
  color: var(--text-muted);
}

.tm-item-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

@media (max-width: 640px) {
  .tm-item {
    flex-direction: column;
    align-items: stretch;
  }
  .tm-item-actions {
    justify-content: flex-end;
  }
}
</style>
