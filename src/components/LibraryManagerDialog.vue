<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ContentPage, ImportMetrics, ImportTask, SourceConfig, SourceInput } from '../types/library'
import { canRetryImport, isActiveImport, statusLabels } from '../lib/importStatus'
import { useConfirm } from '../composables/useConfirm'
import SourceManager from './SourceManager.vue'
import AdminPanel from './AdminPanel.vue'
import AppIcon from './AppIcon.vue'

export type ManagerTab = 'sources' | 'tasks' | 'trash' | 'diagnostics'

const props = defineProps<{
  sources: SourceConfig[]
  sourceTrash: SourceConfig[]
  chapterTrash: ContentPage[]
  tasks: ImportTask[]
  metrics: Partial<ImportMetrics>
  diagnostics: Array<Record<string, unknown>>
  activeId: string
  isBusy: (sourceId: string) => boolean
  error: string
  saveSource: (input: SourceInput, source?: SourceConfig) => Promise<void>
  convertSources?: string[]
  uploadFiles?: (files: File[], target: 'html' | 'md' | ((file: File) => 'html' | 'md')) => Promise<ImportTask[]>
}>()

const emit = defineEmits<{
  select: [id: string]
  'remove-source': [id: string]
  'restore-source': [id: string]
  'restore-chapter': [id: string]
  'import-source': [sourceId: string]
  'cancel-import': [sourceId: string]
  'retry-task': [taskId: string]
  'confirm-login': [taskId: string]
  'skip-page': [taskId: string]
  'remove-task': [taskId: string]
  restored: []
  uploaded: [sourceId: string]
  'diagnostics-visible': [visible: boolean]
}>()

const { confirm } = useConfirm()
const dialog = ref<HTMLDialogElement>()
const tab = ref<ManagerTab>('sources')
const onlyActiveTasks = ref(false)

const sourceNameMap = computed(() => new Map(props.sources.map(s => [s.id, s.name])))
const hasActiveTasks = computed(() => props.tasks.some(isActiveImport))
const visibleTasks = computed(() =>
  onlyActiveTasks.value ? props.tasks.filter(t => t.sourceId === props.activeId) : props.tasks,
)
const totalTrash = computed(() => props.sourceTrash.length + props.chapterTrash.length)

const TAB_ORDER: ManagerTab[] = ['sources', 'tasks', 'trash', 'diagnostics']
const tabListRef = ref<HTMLElement>()

function selectTab(next: ManagerTab) {
  tab.value = next
  emit('diagnostics-visible', next === 'diagnostics')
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
  if (dialog.value && !dialog.value.open) dialog.value.showModal()
}

function close() {
  dialog.value?.close()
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

defineExpose({ open, close })
</script>
<template>
  <dialog
    ref="dialog"
    class="library-dialog"
    aria-label="资料管理"
    @close="emit('diagnostics-visible', false)"
    @click="($event.target === dialog) && close()"
  >
    <div class="dialog-shell">
      <header class="dialog-header">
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
          <span class="dialog-tab-label">资料源</span>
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
          <span class="dialog-tab-label">导入任务</span>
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
          <span class="dialog-tab-label">回收站</span>
          <span v-if="totalTrash" class="dialog-tab-badge">{{ totalTrash }}</span>
        </button>
        <button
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
      </div>

      <div class="dialog-body">
        <p v-if="error" role="alert">{{ error }}</p>

        <!-- Tab 1: Sources -->
        <SourceManager
          v-if="tab === 'sources'"
          :sources="sources"
          :tasks="tasks"
          :active-id="activeId"
          :is-busy="isBusy"
          :save-source="saveSource"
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
                  <button type="button" class="btn-sm" @click="emit('skip-page', task.id)">跳过此篇</button>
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

        <!-- Tab 3: Trash -->
        <section v-else-if="tab === 'trash'" class="task-list-panel">
          <div class="trash-section">
            <h3>资料源回收站（{{ sourceTrash.length }}）</h3>
            <p v-if="!sourceTrash.length" style="color: var(--muted); font-size: 13px; margin: 0">暂无已删除的资料源。</p>
            <div v-for="s in sourceTrash" :key="s.id" class="trash-row">
              <div>
                <strong>{{ s.name }}</strong>
                <div v-if="s.description" style="font-size: 12px; color: var(--muted)">{{ s.description }}</div>
              </div>
              <button type="button" class="btn-sm" @click="emit('restore-source', s.id)">
                <AppIcon name="rotate-ccw" :size="13" />
                <span>恢复资料源</span>
              </button>
            </div>
          </div>

          <div class="trash-section">
            <h3>章节回收站（{{ chapterTrash.length }}）</h3>
            <p v-if="!chapterTrash.length" style="color: var(--muted); font-size: 13px; margin: 0">当前资料源暂无已删除章节。</p>
            <div v-for="p in chapterTrash" :key="p.id" class="trash-row">
              <strong>{{ p.title }}</strong>
              <button type="button" class="btn-sm" @click="emit('restore-chapter', p.id)">
                <AppIcon name="rotate-ccw" :size="13" />
                <span>恢复章节</span>
              </button>
            </div>
          </div>
        </section>

        <!-- Tab 4: Diagnostics -->
        <AdminPanel v-else :metrics="metrics" :diagnostics="diagnostics" :tasks="tasks" />
      </div>
    </div>
  </dialog>
</template>
