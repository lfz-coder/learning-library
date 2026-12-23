<script setup lang="ts">
import { isLocalBackend } from '../lib/backend'
import { computed, ref } from 'vue'
import type { ContentPage, ImportMetrics, ImportTask, OrphanMediaScanResult, SourceConfig, SourceGroup, SourceInput } from '../types/library'
import { canRetryImport, isActiveImport, statusLabels } from '../lib/importStatus'
import { cleanOrphanMedia as cleanOrphanMediaApi, scanOrphanMedia as scanOrphanMediaApi } from '../lib/sourceStorage'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import { useMagneticIndicator } from '../composables/useMagneticIndicator'
import SourceManager from './SourceManager.vue'
import AdminPanel from './AdminPanel.vue'
import McpSettingsPanel from './McpSettingsPanel.vue'
import StoragePathsCard from './StoragePathsCard.vue'
import AppIcon from './AppIcon.vue'

export type ManagerTab = 'sources' | 'tasks' | 'trash' | 'diagnostics' | 'mcp'

const props = defineProps<{
  sources: SourceConfig[]
  groups?: SourceGroup[]
  sourceTrash: SourceConfig[]
  chapterTrash: ContentPage[]
  tasks: ImportTask[]
  metrics: Partial<ImportMetrics>
  diagnostics: Array<Record<string, unknown>>
  activeId: string
  isBusy: (sourceId: string) => boolean
  error: string
  saveSource: (input: SourceInput, source?: SourceConfig) => Promise<void>
  createGroup?: (name: string) => Promise<SourceGroup>
  renameGroup?: (id: string, name: string) => Promise<SourceGroup>
  deleteGroup?: (id: string) => Promise<{ id: string; ungroupedCount: number }>
  togglePinSource?: (id: string, pinned: boolean) => Promise<SourceConfig>
  moveSourceToGroup?: (id: string, groupId: string | null) => Promise<SourceConfig>
  convertSources?: string[]
  uploadFiles?: (files: File[], target: 'html' | 'md' | ((file: File) => 'html' | 'md')) => Promise<ImportTask[]>
  clearingTasks?: boolean
  clearingDiagnostics?: boolean
}>()

const emit = defineEmits<{
  select: [id: string]
  'remove-source': [id: string]
  'restore-source': [id: string]
  'purge-source': [id: string]
  'restore-chapter': [id: string]
  'purge-chapter': [id: string]
  'empty-trash': []
  'import-source': [sourceId: string]
  'cancel-import': [sourceId: string]
  'retry-task': [taskId: string]
  'confirm-login': [taskId: string]
  'skip-page': [taskId: string]
  'fallback-quality': [taskId: string]
  'remove-task': [taskId: string]
  'clear-tasks': []
  'clear-diagnostics': []
  restored: []
  uploaded: [sourceId: string]
  'diagnostics-visible': [visible: boolean]
}>()

const { confirm } = useConfirm()
const { showToast } = useToast()
const dialog = ref<HTMLDialogElement>()
const tab = ref<ManagerTab>('sources')
const mobileMoreTab = ref<'sync' | 'storage'>('sync')
const onlyActiveTasks = ref(false)
const dialogOpen = ref(false)
const tabListRef = ref<HTMLElement>()
const moreSegRef = ref<HTMLElement>()
const dialogBodyRef = ref<HTMLElement>()
const { sheetDragStyle, onHandlePointerDown, onBodyPointerDown, resetSnap } = useBottomSheetDrag({
  onClose: () => close(),
  scrollEl: dialogBodyRef,
})
useMagneticIndicator(tabListRef, { watchSource: () => [tab.value, dialogOpen.value] })
useMagneticIndicator(moreSegRef, { watchSource: () => [mobileMoreTab.value, tab.value, dialogOpen.value] })

// Orphan media scanner & safe cleanup (inside Trash tab, preserving 5-tab 0px height)
const orphanScan = ref<OrphanMediaScanResult | null>(null)
const scanningOrphans = ref(false)
const cleaningOrphans = ref(false)
const orphanError = ref('')

async function runOrphanScan() {
  if (scanningOrphans.value) return
  scanningOrphans.value = true
  orphanError.value = ''
  try {
    orphanScan.value = await scanOrphanMediaApi()
  } catch (e) {
    orphanError.value = e instanceof Error ? e.message : '扫描孤立媒体失败'
  } finally {
    scanningOrphans.value = false
  }
}

async function confirmCleanOrphans() {
  const result = orphanScan.value
  if (!result || !result.orphanCount || cleaningOrphans.value) return
  const relPaths = result.groups.flatMap(g => g.files.map(f => f.relPath))
  const sizeLabel = formatBytes(result.orphanBytes) || `${result.orphanBytes} B`
  const ok = await confirm({
    title: '清理孤立媒体文件',
    message: `确定永久清理 ${result.orphanCount} 个未被引用的本地媒体文件（预计释放约 ${sizeLabel}）？清理前系统会再次复核引用，回收站章节、历史版本、内置示例及近 10 分钟新上传文件均受保护。`,
    confirmText: '确认清理',
    danger: true,
  })
  if (!ok) return
  cleaningOrphans.value = true
  orphanError.value = ''
  try {
    const res = await cleanOrphanMediaApi(relPaths)
    const freed = formatBytes(res.freedBytes)
    showToast(
      res.deletedCount > 0
        ? `已清理 ${res.deletedCount} 个孤立媒体${freed ? `，释放 ${freed}` : ''}`
        : '没有需要清理的孤立媒体文件',
      'success',
    )
    await runOrphanScan()
  } catch (e) {
    orphanError.value = e instanceof Error ? e.message : '清理孤立媒体失败'
    showToast(orphanError.value, 'error')
  } finally {
    cleaningOrphans.value = false
  }
}

function formatShortTime(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const sourceNameMap = computed(() => new Map([...props.sourceTrash, ...props.sources].map(s => [s.id, s.name])))
const hasActiveTasks = computed(() => props.tasks.some(isActiveImport))
const visibleTasks = computed(() =>
  onlyActiveTasks.value ? props.tasks.filter(t => t.sourceId === props.activeId) : props.tasks,
)
const totalTrash = computed(() => props.sourceTrash.length + props.chapterTrash.length)
const retentionDays = computed(() => props.sourceTrash[0]?.retentionDays || 30)
const totalTrashBytes = computed(() => props.sourceTrash.reduce((sum, s) => sum + (s.diskBytes || 0), 0))

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function remainingDays(timestamp?: string): number {
  const days = retentionDays.value
  if (!timestamp) return days
  const ms = Date.parse(timestamp)
  if (Number.isNaN(ms)) return days
  const expiresAt = ms + days * 86_400_000
  return Math.max(0, Math.ceil((expiresAt - Date.now()) / 86_400_000))
}

function countdownText(timestamp?: string): string {
  const days = remainingDays(timestamp)
  if (localMode) {
    return days <= 0 ? '即将清理' : `剩 ${days} 天`
  }
  return days <= 0 ? '即将自动清理' : `剩余 ${days} 天自动清理`
}

async function confirmPurgeSource(source: SourceConfig) {
  const sizeLabel = formatBytes(source.diskBytes)
  const sizeHint = sizeLabel ? `（预计释放约 ${sizeLabel} 磁盘空间）` : ''
  const ok = await confirm({
    title: '彻底删除资料源',
    message: `确定永久删除「${source.name}」${sizeHint}？将同时清除数据库记录、离线快照、图片与笔记，操作不可撤销。`,
    confirmText: '彻底删除',
    danger: true,
  })
  if (ok) emit('purge-source', source.id)
}

async function confirmPurgeChapter(page: ContentPage) {
  const ok = await confirm({
    title: '彻底删除章节',
    message: `确定永久删除章节「${page.title}」？该章节的正文、快照、阅读记录与便利贴将被清除且无法恢复。`,
    confirmText: '彻底删除',
    danger: true,
  })
  if (ok) emit('purge-chapter', page.id)
}

async function confirmEmptyTrash() {
  if (!totalTrash.value) return
  const parts: string[] = []
  if (props.sourceTrash.length) parts.push(`${props.sourceTrash.length} 个资料源`)
  if (props.chapterTrash.length) parts.push(`${props.chapterTrash.length} 篇章节`)
  const sizeLabel = formatBytes(totalTrashBytes.value)
  const sizeHint = sizeLabel ? `，预计释放约 ${sizeLabel} 空间` : ''
  const ok = await confirm({
    title: '清空回收站',
    message: `将永久删除 ${parts.join('和 ')}${sizeHint}，所有关联的离线快照、图片与笔记均不可恢复。`,
    confirmText: '清空回收站',
    danger: true,
  })
  if (ok) emit('empty-trash')
}

const localMode = isLocalBackend()
const TAB_ORDER: ManagerTab[] = localMode ? ['sources', 'tasks', 'trash'] : ['sources', 'tasks', 'trash', 'diagnostics', 'mcp']

function selectTab(next: ManagerTab) {
  if (!TAB_ORDER.includes(next)) next = 'sources'
  tab.value = next
  emit('diagnostics-visible', next === 'diagnostics')
  dialogBodyRef.value?.scrollTo({ top: 0, behavior: 'auto' })
}

function onTabKeydown(event: KeyboardEvent) {
  const idx = TAB_ORDER.indexOf(tab.value)
  if (idx < 0) return
  let nextIdx = -1
  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
  else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
  else if (event.key === 'Home') nextIdx = 0
  else if (event.key === 'End') nextIdx = TAB_ORDER.length - 1
  if (nextIdx < 0) return
  event.preventDefault()
  selectTab(TAB_ORDER[nextIdx])
  const buttons = tabListRef.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  buttons?.[nextIdx]?.focus()
}

function startImportAndTrack(sourceId: string) {
  emit('import-source', sourceId)
  selectTab('tasks')
}

function retryAndTrack(taskId: string) {
  emit('retry-task', taskId)
  selectTab('tasks')
}

function uploadAndTrack(sourceId: string) {
  emit('uploaded', sourceId)
  selectTab('tasks')
}

function open(initialTab: ManagerTab = 'sources') {
  selectTab(initialTab)
  resetSnap()
  dialogOpen.value = true
  if (dialog.value && !dialog.value.open) dialog.value.showModal()
}

function close() {
  dialogOpen.value = false
  dialog.value?.close()
}

function onDialogClose() {
  dialogOpen.value = false
  emit('diagnostics-visible', false)
}

async function forgetTask(task: ImportTask) {
  const ok = await confirm({
    title: '删除导入记录',
    message: '删除这条导入记录及其诊断日志？已导入的章节会保留。',
    confirmText: '删除记录',
    danger: true,
  })
  if (ok) emit('remove-task', task.id)
}

defineExpose({ open, close, isOpen: dialogOpen })
</script>
<template>
  <dialog
    ref="dialog"
    class="library-dialog"
    aria-label="资料管理"
    @close="onDialogClose"
    @click="($event.target === dialog) && close()"
  >
    <div class="dialog-shell" :style="sheetDragStyle">
      <div class="mobile-sheet-grabber-wrap" @pointerdown="onHandlePointerDown">
        <span class="mobile-sheet-grabber" aria-hidden="true" />
      </div>
      <header class="dialog-header" @pointerdown="onHandlePointerDown">
        <h2>资料管理</h2>
        <button type="button" class="btn-ghost" @click="close">
          <span>返回阅读</span>
          <AppIcon name="close" :size="15" />
        </button>
      </header>

      <div ref="tabListRef" class="dialog-tabs" role="tablist" aria-label="管理分类" @keydown="onTabKeydown">
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'sources' }"
          :aria-selected="tab === 'sources'"
          :tabindex="tab === 'sources' ? 0 : -1"
          @click="selectTab('sources')"
        >
          <span class="dialog-tab-label">{{ localMode ? '资料' : '资料源' }}</span>
          <span class="dialog-tab-badge">{{ sources.length }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'tasks' }"
          :aria-selected="tab === 'tasks'"
          :tabindex="tab === 'tasks' ? 0 : -1"
          @click="selectTab('tasks')"
        >
          <span class="dialog-tab-label">{{ localMode ? '任务' : '导入任务' }}</span>
          <span class="dialog-tab-badge">{{ tasks.length }}</span>
          <span v-if="hasActiveTasks" class="live-dot" aria-hidden="true" />
        </button>
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'trash' }"
          :aria-selected="tab === 'trash'"
          :tabindex="tab === 'trash' ? 0 : -1"
          @click="selectTab('trash')"
        >
          <span class="dialog-tab-label">{{ localMode ? '更多' : '回收站' }}</span>
          <span v-if="totalTrash" class="dialog-tab-badge">{{ totalTrash }}</span>
        </button>
        <button
          v-if="!localMode"
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'diagnostics' }"
          :aria-selected="tab === 'diagnostics'"
          :tabindex="tab === 'diagnostics' ? 0 : -1"
          @click="selectTab('diagnostics')"
        >
          <span class="dialog-tab-label">运行诊断</span>
        </button>
        <button
          v-if="!localMode"
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'mcp' }"
          :aria-selected="tab === 'mcp'"
          :tabindex="tab === 'mcp' ? 0 : -1"
          @click="selectTab('mcp')"
        >
          <span class="dialog-tab-label">MCP 服务</span>
        </button>
      </div>

      <div
        ref="dialogBodyRef"
        class="dialog-body"
        :class="{ 'is-diagnostics': tab === 'diagnostics', 'is-sources': tab === 'sources' }"
        @pointerdown="onBodyPointerDown"
      >
        <p v-if="error" role="alert">{{ error }}</p>

        <!-- Tab 1: Sources -->
        <SourceManager
          v-if="tab === 'sources'"
          :sources="sources"
          :groups="groups"
          :tasks="tasks"
          :active-id="activeId"
          :is-busy="isBusy"
          :save-source="saveSource"
          :create-group="createGroup"
          :rename-group="renameGroup"
          :delete-group="deleteGroup"
          :toggle-pin-source="togglePinSource"
          :move-source-to-group="moveSourceToGroup"
          :convert-sources="convertSources"
          :upload-files="uploadFiles"
          @select="emit('select', $event)"
          @remove="emit('remove-source', $event)"
          @import="startImportAndTrack($event)"
          @retry="retryAndTrack($event)"
          @cancel="emit('cancel-import', $event)"
          @restored="emit('restored')"
          @uploaded="uploadAndTrack($event)"
        />

        <!-- Tab 2: Import Tasks -->
        <section v-else-if="tab === 'tasks'" class="task-list-panel task-list">
          <div class="source-toolbar">
            <label class="source-toggle">
              <input v-model="onlyActiveTasks" type="checkbox" />
              <span>仅显示当前资料源</span>
            </label>
          </div>
          <p v-if="!visibleTasks.length" class="companion-empty">暂无导入任务记录。</p>
          <div v-for="task in visibleTasks" :key="task.id" class="task-card task">
            <div class="task-card-top">
              <div class="manage-actions">
                <span v-if="isActiveImport(task)" class="spinner" aria-hidden="true" />
                <strong>{{ sourceNameMap.get(task.sourceId) || task.sourceId }}</strong>
                <span class="status-pill" :data-status="task.status">{{ statusLabels[task.status] }}</span>
              </div>
              <div class="manage-actions">
                <b>{{ task.progress }}%</b>
                <template v-if="task.status === 'waiting_login'">
                  <button type="button" class="btn-primary btn-sm" @click="emit('confirm-login', task.id)">我已登录，继续</button>
                  <button
                    v-if="task.actionHint === 'video_quality_login' || task.actionHint === 'video_vip_downgrade'"
                    type="button"
                    class="btn-sm"
                    @click="emit('fallback-quality', task.id)"
                  >使用当前最高画质继续</button>
                  <button v-else type="button" class="btn-sm" @click="emit('skip-page', task.id)">跳过此篇</button>
                </template>
                <button
                  v-if="isActiveImport(task)"
                  type="button"
                  class="btn-sm"
                  :disabled="task.status === 'cancelling'"
                  @click="emit('cancel-import', task.sourceId)"
                >
                  取消导入
                </button>
                <button
                  v-if="canRetryImport(task)"
                  type="button"
                  class="btn-sm"
                  :disabled="isBusy(task.sourceId)"
                  @click="emit('retry-task', task.id)"
                >
                  重试
                </button>
                <button
                  v-if="!isActiveImport(task)"
                  type="button"
                  class="btn-ghost btn-sm"
                  @click="forgetTask(task)"
                >
                  删除记录
                </button>
              </div>
            </div>
            <div class="progress-track">
              <div
                class="progress-bar-inner"
                :class="{ animated: isActiveImport(task) }"
                :style="{ width: Math.min(100, Math.max(isActiveImport(task) ? 6 : 0, task.progress)) + '%' }"
              />
            </div>
            <small role="status" style="color: var(--muted)">{{ task.message }}</small>
            <small v-if="task.error" class="task-error" role="alert">{{ task.error }}</small>
          </div>
        </section>

        <!-- Tab 3: Trash & Storage Paths (mobile splits cleanly into Sync/Update vs Storage/Trash) -->
        <section v-else-if="tab === 'trash'" class="task-list-panel">
          <div
            v-if="localMode"
            ref="moreSegRef"
            class="segmented mobile-more-segmented"
            role="tablist"
            aria-label="更多功能切换"
          >
            <button
              type="button"
              role="tab"
              :class="{ active: mobileMoreTab === 'sync' }"
              :aria-selected="mobileMoreTab === 'sync'"
              @click="mobileMoreTab = 'sync'"
            >
              快传与更新
            </button>
            <button
              type="button"
              role="tab"
              :class="{ active: mobileMoreTab === 'storage' }"
              :aria-selected="mobileMoreTab === 'storage'"
              @click="mobileMoreTab = 'storage'"
            >
              存储与清理
              <span v-if="totalTrash" class="dialog-tab-badge">{{ totalTrash }}</span>
            </button>
          </div>

          <StoragePathsCard
            :sources="sources"
            :section="localMode ? mobileMoreTab : 'all'"
            @restored="emit('restored')"
          />

          <template v-if="!localMode || mobileMoreTab === 'storage'">
          <div class="trash-toolbar">
            <div class="trash-summary">
              <template v-if="totalTrash">
                <span>共 {{ totalTrash }} 项</span>
                <template v-if="totalTrashBytes > 0">
                  <span class="trash-dot" aria-hidden="true">·</span>
                  <span>约 {{ formatBytes(totalTrashBytes) }}</span>
                </template>
                <span class="trash-dot" aria-hidden="true">·</span>
                <span>超过 {{ retentionDays }} 天自动清理</span>
              </template>
              <template v-else>
                <span>回收站为空</span>
                <span class="trash-dot" aria-hidden="true">·</span>
                <span>超过 {{ retentionDays }} 天自动清理</span>
              </template>
            </div>
            <button
              v-if="totalTrash"
              type="button"
              class="btn-danger btn-sm trash-empty-btn"
              @click="confirmEmptyTrash"
            >
              <AppIcon name="trash" :size="13" />
              <span>清空回收站</span>
            </button>
          </div>

          <div class="trash-section">
            <h3>资料源回收站（{{ sourceTrash.length }}）</h3>
            <p v-if="!sourceTrash.length" class="trash-empty-hint">暂无已删除的资料源。</p>
            <div v-for="s in sourceTrash" :key="s.id" class="trash-row">
              <div class="trash-row-info">
                <strong>{{ s.name }}</strong>
                <div v-if="s.description" class="trash-row-desc">{{ s.description }}</div>
                <div class="trash-row-meta">
                  <span v-if="s.diskBytes" class="trash-meta-pill">{{ formatBytes(s.diskBytes) }}</span>
                  <span
                    class="trash-countdown"
                    :class="{ 'is-urgent': remainingDays(s.archivedAt) <= 3 }"
                  >
                    {{ countdownText(s.archivedAt) }}
                  </span>
                </div>
              </div>
              <div class="trash-row-actions">
                <button type="button" class="btn-sm" aria-label="恢复资料源" @click="emit('restore-source', s.id)">
                  <AppIcon name="rotate-ccw" :size="13" />
                  <span>恢复</span>
                </button>
                <button type="button" class="btn-danger btn-sm" @click="confirmPurgeSource(s)">
                  <AppIcon name="trash" :size="13" />
                  <span>彻底删除</span>
                </button>
              </div>
            </div>
          </div>

          <div class="trash-section">
            <h3>章节回收站（{{ chapterTrash.length }}）</h3>
            <p v-if="!chapterTrash.length" class="trash-empty-hint">当前资料源暂无已删除章节。</p>
            <div v-for="p in chapterTrash" :key="p.id" class="trash-row">
              <div class="trash-row-info">
                <strong>{{ p.title }}</strong>
                <div class="trash-row-meta">
                  <span
                    class="trash-countdown"
                    :class="{ 'is-urgent': remainingDays(p.deletedAt) <= 3 }"
                  >
                    {{ countdownText(p.deletedAt) }}
                  </span>
                </div>
              </div>
              <div class="trash-row-actions">
                <button type="button" class="btn-sm" aria-label="恢复章节" @click="emit('restore-chapter', p.id)">
                  <AppIcon name="rotate-ccw" :size="13" />
                  <span>恢复</span>
                </button>
                <button type="button" class="btn-danger btn-sm" @click="confirmPurgeChapter(p)">
                  <AppIcon name="trash" :size="13" />
                  <span>彻底删除</span>
                </button>
              </div>
            </div>
          </div>

          <div class="trash-section orphan-media-section">
            <div class="orphan-media-head">
              <div>
                <h3>孤立媒体清理</h3>
                <p class="orphan-media-subtitle">
                  扫描未引用的本地图片与媒体
                </p>
              </div>
              <div class="trash-row-actions">
                <button
                  type="button"
                  class="btn-sm"
                  :disabled="scanningOrphans || cleaningOrphans"
                  @click="runOrphanScan"
                >
                  <AppIcon name="search" :size="13" />
                  <span>{{ scanningOrphans ? '扫描中…' : orphanScan ? '重新扫描' : (localMode ? '扫描媒体' : '扫描孤立媒体') }}</span>
                </button>
                <button
                  v-if="orphanScan && orphanScan.orphanCount > 0"
                  type="button"
                  class="btn-danger btn-sm"
                  :disabled="cleaningOrphans || scanningOrphans"
                  @click="confirmCleanOrphans"
                >
                  <AppIcon name="trash" :size="13" />
                  <span>{{ cleaningOrphans ? '清理中…' : `清理 (${orphanScan.orphanCount})` }}</span>
                </button>
              </div>
            </div>

            <p v-if="orphanError" role="alert" class="task-error">{{ orphanError }}</p>

            <div v-else-if="orphanScan" class="orphan-media-result">
              <div class="orphan-media-summary">
                <span>已扫描 {{ orphanScan.scannedFiles.toLocaleString() }} 个媒体文件</span>
                <span class="trash-dot" aria-hidden="true">·</span>
                <strong v-if="orphanScan.orphanCount > 0">
                  发现 {{ orphanScan.orphanCount }} 个孤立文件（可释放 {{ formatBytes(orphanScan.orphanBytes) || `${orphanScan.orphanBytes} B` }}）
                </strong>
                <span v-else>未发现孤立媒体文件，空间整洁</span>
                <template v-if="orphanScan.protected.recentFiles > 0">
                  <span class="trash-dot" aria-hidden="true">·</span>
                  <span>已保护 {{ orphanScan.protected.recentFiles }} 个近期上传</span>
                </template>
              </div>

              <div v-if="orphanScan.groups.length" class="orphan-media-groups">
                <details
                  v-for="group in orphanScan.groups"
                  :key="group.scope"
                  class="orphan-group"
                  :open="orphanScan.groups.length <= 3"
                >
                  <summary class="orphan-group-summary">
                    <span class="orphan-group-name">{{ group.label }}</span>
                    <span class="orphan-group-meta">
                      {{ group.count }} 个文件 · {{ formatBytes(group.bytes) || `${group.bytes} B` }}
                    </span>
                  </summary>
                  <ul class="orphan-file-list">
                    <li v-for="file in group.files" :key="file.relPath" class="orphan-file-row">
                      <span class="orphan-file-name" :title="file.relPath">{{ file.name }}</span>
                      <span class="orphan-file-meta">
                        <span>{{ formatBytes(file.bytes) || `${file.bytes} B` }}</span>
                        <span class="trash-dot" aria-hidden="true">·</span>
                        <span>{{ formatShortTime(file.mtime) }}</span>
                      </span>
                    </li>
                  </ul>
                </details>
              </div>
            </div>
          </div>
          </template>
        </section>

        <!-- Tab 4: Diagnostics -->
        <AdminPanel
          v-else-if="tab === 'diagnostics'"
          :source-names="sourceNameMap"
          :error="error"
          :metrics="metrics"
          :diagnostics="diagnostics"
          :tasks="tasks"
          :clearing-tasks="clearingTasks"
          :clearing-diagnostics="clearingDiagnostics"
          @clear-tasks="emit('clear-tasks')"
          @clear-diagnostics="emit('clear-diagnostics')"
        />

        <!-- Tab 5: MCP Service -->
        <McpSettingsPanel v-else-if="tab === 'mcp'" />
      </div>
    </div>
  </dialog>
</template>
