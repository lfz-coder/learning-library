<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { ContentPage, ImportTask, LearningPlanItem, NoteColor, NoteStyle, SelectionNote, SourceConfig } from '../types/library'
import type { DictionarySettings, ObjectAnnotateSettings } from '../composables/useTheme'
import { useLivePreview } from '../composables/useLivePreview'
import { isLocalBackend } from '../lib/backend'
import { isUploadSource } from '../lib/sourceKinds'
import { canRetryImport, isActiveImport, statusLabels } from '../lib/importStatus'
import { fetchOriginalHtml, prepareSandboxedOriginalHtml } from '../lib/catalog'
import { PLAN_STAGES, computePlanProgress, nearestStageValue, stageLabelForValue } from '../lib/learningPlan'
import type { AnchorStatus, Passage } from '../lib/selectionAnchor'
import type { DrawioEditRequest } from '../lib/snapshotDrawio'
import type { TocItem } from '../lib/chapterTree'
import AnnotatedSnapshot from './AnnotatedSnapshot.vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  source?: SourceConfig | null
  importing?: boolean
  task?: ImportTask
  importError?: string
  page: ContentPage | null
  neighbors: { prev: ContentPage | null; next: ContentPage | null }
  pages: ContentPage[]
  html: string
  snapshotError?: string
  loading: boolean
  reading: boolean
  progress: number
  scrollProgress?: number
  plan?: LearningPlanItem[]
  bookmarked?: boolean
  reviewFlag?: boolean
  notes: SelectionNote[]
  activeNoteId?: string | null
  objectAnnotate?: ObjectAnnotateSettings
  dictionary?: DictionarySettings
  importingChapter?: boolean
  chapterImportStatus?: string
  reanchoringNote?: SelectionNote | null
  anchorStatuses?: Record<string, AnchorStatus>
  followLink: (url: URL, body: HTMLElement) => boolean
}>()

const emit = defineEmits<{
  annotate: [payload: { passage: Passage; existing?: SelectionNote }]
  'quick-highlight': [payload: { passage: Passage; existing?: SelectionNote; color: NoteColor; style: NoteStyle; cloze?: boolean }]
  'update-note': [payload: { note: SelectionNote; patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>> }]
  'delete-note': [note: SelectionNote]
  'clear-notes': [notes: SelectionNote[]]
  'quote-to-note': [markdown: string]
  'append-to-note': [markdown: string]
  'vocab-change': []
  'open-note': [note: SelectionNote]
  'toc-change': [items: TocItem[]]
  'snapshot-ready': [pageId: string, body: HTMLElement]
  'variant-change': [payload: { active: string; options: string[]; noteVariants: Record<string, string> }]
  'anchor-status-change': [statuses: Record<string, AnchorStatus>]
  'reanchor-select': [payload: { note: SelectionNote; passage: Passage }]
  'cancel-reanchor': []
  'edit-drawio': [req: DrawioEditRequest]
  'needs-render-drawio': [req: DrawioEditRequest]
  'select-page': [page: ContentPage]
  'toggle-bookmark': []
  'toggle-review': []
  'open-history': []
  'mark-done': []
  'set-progress': [value: number]
  'open-plan': []
  'new-chapter': []
  'import-chapter': []
  'start-import': []
  'reupload': []
  'retry-import': [taskId: string]
  'cancel-import': []
  'confirm-login': [taskId: string]
  'skip-page': [taskId: string]
  'fallback-quality': [taskId: string]
  'show-tasks': []
  'retry-snapshot': []
}>()

const snapshotRef = ref<InstanceType<typeof AnnotatedSnapshot>>()
const localMode = isLocalBackend()
const fullscreenExitBtnRef = ref<HTMLButtonElement>()
const selfTestMode = ref(false)
const revealedClozeIds = ref<Set<string>>(new Set())
const stagePopoverOpen = ref(false)
const htmlViewMode = ref<'original' | 'annotated'>('annotated')
const originalFullscreen = ref(false)
const originalHtmlRaw = ref('')
const originalHtmlHasScripts = ref(false)
const originalScriptsEnabled = ref(false)
const originalHtmlLoading = ref(false)
const originalHtmlError = ref('')
const originalReloadNonce = ref(0)
let originalAbort: AbortController | null = null

const hasOriginalHtml = computed(() => Boolean(props.page?.hasOriginalHtml))
const showingOriginalHtml = computed(() => hasOriginalHtml.value && htmlViewMode.value === 'original')
const originalSandboxAttr = computed(() => (originalScriptsEnabled.value ? 'allow-scripts' : ''))
const sandboxedOriginalHtml = computed(() =>
  originalHtmlRaw.value
    ? prepareSandboxedOriginalHtml(originalHtmlRaw.value, originalScriptsEnabled.value).html
    : '',
)

function retryOriginalHtml() {
  originalReloadNonce.value++
}

watch(
  [() => props.page?.sourceId, () => props.page?.id, showingOriginalHtml, originalReloadNonce],
  async ([sourceId, pageId, isShowing]) => {
    originalAbort?.abort()
    originalAbort = null
    if (!isShowing || !sourceId || !pageId) {
      originalHtmlLoading.value = false
      return
    }
    const controller = new AbortController()
    originalAbort = controller
    originalHtmlLoading.value = true
    originalHtmlError.value = ''
    try {
      const raw = await fetchOriginalHtml(sourceId, pageId, controller.signal)
      if (controller.signal.aborted) return
      originalHtmlRaw.value = raw
      originalHtmlHasScripts.value = prepareSandboxedOriginalHtml(raw, false).hasScripts
    } catch (cause) {
      if (controller.signal.aborted) return
      originalHtmlRaw.value = ''
      originalHtmlHasScripts.value = false
      originalHtmlError.value = cause instanceof Error && cause.message ? cause.message : '原版 HTML 加载失败'
    } finally {
      if (!controller.signal.aborted) {
        originalHtmlLoading.value = false
      }
    }
  },
  { immediate: true },
)

function onFullscreenKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && originalFullscreen.value) {
    originalFullscreen.value = false
  }
}

watch(originalFullscreen, isFs => {
  if (typeof window === 'undefined') return
  if (isFs) {
    window.addEventListener('keydown', onFullscreenKeydown, true)
    void nextTick(() => fullscreenExitBtnRef.value?.focus())
  } else {
    window.removeEventListener('keydown', onFullscreenKeydown, true)
  }
})

const planItems = computed(() => (Array.isArray(props.plan) ? props.plan : []))
const hasPlan = computed(() => planItems.value.length > 0)
const planStats = computed(() => computePlanProgress(planItems.value))
const learningProgress = computed(() => {
  if (hasPlan.value) return planStats.value.progress
  const raw = Number(props.progress ?? 0)
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0
})
const activeStage = computed(() => nearestStageValue(learningProgress.value))
const learningStageLabel = computed(() => stageLabelForValue(learningProgress.value))
const clampedScrollProgress = computed(() => {
  const raw = Number(props.scrollProgress ?? 0)
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : 0
})
const stageStateClass = computed(() => {
  if (learningProgress.value >= 100) return 'is-done'
  if (learningProgress.value > 0) return 'is-partial'
  return 'is-empty'
})

function onStageOutsidePointerDown(e: PointerEvent) {
  const target = e.target as HTMLElement | null
  if (!target?.closest('.reading-progress-dock')) {
    stagePopoverOpen.value = false
  }
}

function onStageKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && stagePopoverOpen.value) {
    stagePopoverOpen.value = false
  }
}

watch(stagePopoverOpen, open => {
  if (typeof window === 'undefined') return
  if (open) {
    window.addEventListener('pointerdown', onStageOutsidePointerDown, true)
    window.addEventListener('keydown', onStageKeydown, true)
  } else {
    window.removeEventListener('pointerdown', onStageOutsidePointerDown, true)
    window.removeEventListener('keydown', onStageKeydown, true)
  }
})

onBeforeUnmount(() => {
  originalAbort?.abort()
  originalAbort = null
  if (typeof window !== 'undefined') {
    window.removeEventListener('pointerdown', onStageOutsidePointerDown, true)
    window.removeEventListener('keydown', onStageKeydown, true)
    window.removeEventListener('keydown', onFullscreenKeydown, true)
  }
})

function toggleStagePopover() {
  if (!props.page) return
  stagePopoverOpen.value = !stagePopoverOpen.value
}

function quickSelectStage(value: number) {
  emit('set-progress', value)
  stagePopoverOpen.value = false
}

function quickPlanAction() {
  stagePopoverOpen.value = false
  emit('mark-done')
}

function openCompanionPlan() {
  stagePopoverOpen.value = false
  emit('open-plan')
}

const clozeNotes = computed(() => props.notes.filter(n => n.cloze))
const activeClozeNotes = computed(() =>
  clozeNotes.value.filter(n => props.anchorStatuses?.[n.id] !== 'orphaned'),
)
const orphanedClozeCount = computed(() => clozeNotes.value.length - activeClozeNotes.value.length)
const clozeCount = computed(() => activeClozeNotes.value.length)
const revealedCount = computed(() => activeClozeNotes.value.filter(n => revealedClozeIds.value.has(n.id)).length)

watch(
  () => [
    props.page?.sourceId,
    props.page?.id,
    props.page?.revision,
    props.page?.hasOriginalHtml,
    props.page?.preferOriginalHtml,
    props.page?.edited,
    props.html,
    props.task?.id,
    props.task?.status,
  ] as const,
  ([sourceId, pageId, revision, hasOrig, preferOrig, edited, html, taskId, taskStatus], prev) => {
    const prevSourceId = prev?.[0]
    const prevPageId = prev?.[1]
    const prevRevision = prev?.[2]
    const prevHasOrig = prev?.[3]
    const prevPreferOrig = prev?.[4]
    const prevEdited = prev?.[5]
    const prevHtml = prev?.[6]
    const prevTaskId = prev?.[7]
    const prevTaskStatus = prev?.[8]

    const identityChanged = sourceId !== prevSourceId || pageId !== prevPageId
    const taskJustSucceeded = taskStatus === 'succeeded' && (taskId !== prevTaskId || prevTaskStatus !== 'succeeded')
    const contentChanged =
      revision !== prevRevision ||
      hasOrig !== prevHasOrig ||
      preferOrig !== prevPreferOrig ||
      edited !== prevEdited ||
      html !== prevHtml ||
      taskJustSucceeded

    if (identityChanged) {
      selfTestMode.value = false
      revealedClozeIds.value = new Set()
      stagePopoverOpen.value = false
      originalFullscreen.value = false
      originalScriptsEnabled.value = false
      originalHtmlRaw.value = ''
      originalHtmlHasScripts.value = false
      originalHtmlError.value = ''
      htmlViewMode.value = hasOrig && preferOrig && !edited ? 'original' : 'annotated'
      return
    }

    if (contentChanged) {
      // Force-reset script opt-in whenever page revision/snapshot/replace changes so
      // replaced content can never inherit prior script consent.
      originalScriptsEnabled.value = false
      if (revision !== prevRevision || html !== prevHtml || taskJustSucceeded || hasOrig !== prevHasOrig) {
        originalHtmlRaw.value = ''
        originalHtmlHasScripts.value = false
        originalHtmlError.value = ''
        originalReloadNonce.value++
      }
    }

    if (!hasOrig && htmlViewMode.value === 'original') {
      originalFullscreen.value = false
      htmlViewMode.value = 'annotated'
    } else if (edited && !prevEdited && htmlViewMode.value === 'original') {
      originalFullscreen.value = false
      htmlViewMode.value = 'annotated'
    }
  },
  { immediate: true },
)

watch(activeClozeNotes, list => {
  const valid = new Set(list.map(n => n.id))
  const next = new Set(Array.from(revealedClozeIds.value).filter(id => valid.has(id)))
  if (next.size !== revealedClozeIds.value.size) {
    revealedClozeIds.value = next
  }
  if (!list.length && selfTestMode.value) {
    selfTestMode.value = false
  }
})

function toggleSelfTestMode() {
  if (!clozeCount.value) return
  selfTestMode.value = !selfTestMode.value
  revealedClozeIds.value = new Set()
}

function toggleClozeReveal(noteId: string) {
  const next = new Set(revealedClozeIds.value)
  if (next.has(noteId)) next.delete(noteId)
  else next.add(noteId)
  revealedClozeIds.value = next
}

function revealAllCloze() {
  revealedClozeIds.value = new Set(activeClozeNotes.value.map(n => n.id))
}

function hideAllCloze() {
  revealedClozeIds.value = new Set()
}

function handleQuickHighlight(payload: {
  passage: Passage
  existing?: SelectionNote
  color: NoteColor
  style: NoteStyle
  cloze?: boolean
}) {
  if (payload.cloze === true) {
    selfTestMode.value = true
    if (payload.existing?.id && revealedClozeIds.value.has(payload.existing.id)) {
      const next = new Set(revealedClozeIds.value)
      next.delete(payload.existing.id)
      revealedClozeIds.value = next
    }
  }
  emit('quick-highlight', payload)
}

function handleUpdateNote(payload: {
  note: SelectionNote
  patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>
}) {
  if (payload.patch.cloze === true) {
    selfTestMode.value = true
    if (revealedClozeIds.value.has(payload.note.id)) {
      const next = new Set(revealedClozeIds.value)
      next.delete(payload.note.id)
      revealedClozeIds.value = next
    }
  }
  emit('update-note', payload)
}


const activeTask = computed(() => props.task && isActiveImport(props.task) ? props.task : undefined)
const taskError = computed(() => props.importError || props.task?.error)
const retryableTask = computed(() => props.task && props.source?.homepage && canRetryImport(props.task)
  ? props.task : undefined)

const { livePage, liveLoading, liveError, previewUrl, retryPreview, followLiveLink } =
  useLivePreview(props, taskError)

function scrollToNote(note: SelectionNote): boolean {
  return snapshotRef.value?.scrollToNote(note) ?? false
}
function scrollToHeading(id: string) {
  snapshotRef.value?.scrollToHeading(id)
}
function highlightSearchTerm(query: string, snippet?: string) {
  snapshotRef.value?.highlightSearchTerm(query, snippet)
}
function getSnapshotEl(): HTMLElement | undefined {
  return snapshotRef.value?.getBodyEl()
}

function setHtmlViewMode(mode: 'annotated' | 'original') {
  if (mode === 'original' && !hasOriginalHtml.value) return
  if (mode === 'annotated') originalFullscreen.value = false
  htmlViewMode.value = mode
}

defineExpose({ scrollToNote, scrollToHeading, highlightSearchTerm, getSnapshotEl, setHtmlViewMode })
</script>
<template>
  <div class="reading-progress-dock">
    <div
      class="reading-progress-bar"
      role="progressbar"
      aria-label="正文阅读滚动进度"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="Math.round(clampedScrollProgress)"
      :data-scroll-progress="Math.round(clampedScrollProgress)"
      @click="toggleStagePopover"
    >
      <div
        class="reading-progress-fill"
        :style="{ transform: `scaleX(${clampedScrollProgress / 100})` }"
      />
    </div>

    <div v-if="page" class="reading-stage-anchor">
      <button
        type="button"
        class="reading-stage-pill"
        :class="[stageStateClass, { 'is-open': stagePopoverOpen }]"
        :aria-expanded="stagePopoverOpen"
        :aria-label="`本章学习进度 ${learningProgress}%（${hasPlan ? '学习计划' : learningStageLabel}），点击快捷调整`"
        :title="hasPlan ? `学习计划 ${planStats.summary.done}/${planStats.summary.total}（${learningProgress}%）` : `学习阶段：${learningStageLabel}（${learningProgress}%），点击快捷切换`"
        @click.stop="toggleStagePopover"
      >
        <span class="reading-stage-dot" aria-hidden="true" />
        <span class="reading-stage-pct">{{ learningProgress }}%</span>
      </button>

      <div
        v-if="stagePopoverOpen"
        class="reading-stage-popover"
        role="dialog"
        aria-label="快捷切换学习阶段"
      >
        <template v-if="!hasPlan">
          <div class="reading-stage-grid" role="group" aria-label="4 档学习阶段">
            <button
              v-for="stage in PLAN_STAGES"
              :key="stage.value"
              type="button"
              class="reading-stage-opt"
              :class="{ active: activeStage === stage.value }"
              :aria-pressed="activeStage === stage.value"
              @click="quickSelectStage(stage.value)"
            >
              <span>{{ stage.label }}</span>
              <span class="reading-stage-opt-pct">{{ stage.value }}%</span>
            </button>
          </div>
        </template>
        <template v-else>
          <div class="reading-stage-plan-meta">
            <span>计划进度 {{ planStats.summary.done }}/{{ planStats.summary.total }}</span>
            <strong>{{ learningProgress }}%</strong>
          </div>
          <div class="reading-stage-plan-actions">
            <button
              type="button"
              class="reading-stage-plan-btn is-primary"
              @click="quickPlanAction"
            >
              {{ learningProgress >= 100 ? '重置计划' : '全部完成' }}
            </button>
            <button
              type="button"
              class="reading-stage-plan-btn"
              @click="openCompanionPlan"
            >
              查看计划
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>

  <div class="reading-main">
    <div v-if="activeTask" class="live-preview-banner import-status" role="status">
      <div class="live-preview-info">
        <strong>{{ statusLabels[activeTask.status] }} · {{ activeTask.progress }}%</strong>
        <span>{{ activeTask.message }}</span>
        <span v-if="importError" class="task-error" role="alert">{{ importError }}</span>
      </div>
      <div class="manage-actions import-status-actions">
        <template v-if="activeTask.status === 'waiting_login'">
          <button type="button" class="btn-primary btn-sm" @click="emit('confirm-login', activeTask.id)">
            <AppIcon name="check" :size="13" />
            <span>我已登录，继续导入</span>
          </button>
          <button
            v-if="activeTask.actionHint === 'video_quality_login' || activeTask.actionHint === 'video_vip_downgrade'"
            type="button"
            class="btn-sm"
            @click="emit('fallback-quality', activeTask.id)"
          >使用当前最高画质继续</button>
          <button v-else type="button" class="btn-sm" @click="emit('skip-page', activeTask.id)">跳过此篇，继续后续</button>
        </template>
        <button v-if="activeTask.status !== 'cancelling'" type="button" class="btn-ghost btn-sm" @click="emit('cancel-import')">取消导入</button>
      </div>
    </div>
    <div
      v-else-if="taskError || (retryableTask && !source?.imported)"
      class="live-preview-banner import-status"
      :role="taskError ? 'alert' : 'status'"
    >
      <span :class="{ 'task-error': taskError }">{{ taskError || retryableTask?.message }}</span>
      <div class="manage-actions">
        <button
          v-if="retryableTask"
          type="button"
          class="btn-sm"
          :disabled="importing"
          @click="emit('retry-import', retryableTask.id)"
        >继续导入</button>
        <button type="button" class="btn-sm" @click="emit('show-tasks')">查看任务</button>
      </div>
    </div>
    <article v-if="page" class="reader">
      <div class="chapter-action-bar" role="region" aria-label="章节快捷操作">
        <div class="chapter-flag-group">
          <button
            type="button"
            class="chapter-pill-btn"
            :class="{ active: !!bookmarked, 'is-bookmark': true }"
            :aria-pressed="!!bookmarked"
            :title="bookmarked ? '取消书签收藏' : '收藏本章书签'"
            @click="emit('toggle-bookmark')"
          >
            <AppIcon name="bookmark" :size="13" />
            <span>{{ bookmarked ? '已收藏' : '收藏书签' }}</span>
          </button>
          <button
            type="button"
            class="chapter-pill-btn"
            :class="{ active: !!reviewFlag, 'is-review': true }"
            :aria-pressed="!!reviewFlag"
            :title="reviewFlag ? '取消待复习标记' : '将本章标记为待复习'"
            @click="emit('toggle-review')"
          >
            <AppIcon name="flag" :size="13" />
            <span>{{ reviewFlag ? '待复习' : '标记复习' }}</span>
          </button>
          <button
            v-if="(page.historyCount ?? 0) > 0"
            type="button"
            class="chapter-pill-btn is-history"
            title="查看本章编辑历史并支持一键回滚"
            @click="emit('open-history')"
          >
            <AppIcon name="rotate-ccw" :size="13" />
            <span>历史 ({{ page.historyCount }})</span>
          </button>
          <span v-if="orphanedClozeCount > 0" class="cloze-orphan-hint" role="status">
            另有 {{ orphanedClozeCount }} 处挖空原文已变更
          </span>
        </div>

        <div v-if="hasOriginalHtml" class="html-view-controls">
          <div class="html-view-switch" role="group" aria-label="HTML 阅读视图切换">
            <button
              type="button"
              class="html-view-switch-btn"
              :class="{ active: htmlViewMode === 'original' }"
              :aria-pressed="htmlViewMode === 'original'"
              data-html-view="original"
              title="在隔离安全沙箱中完整渲染原版 HTML 样式、SVG 与交互图表"
              @click="htmlViewMode = 'original'"
            >
              原版视图
            </button>
            <button
              type="button"
              class="html-view-switch-btn"
              :class="{ active: htmlViewMode === 'annotated' }"
              :aria-pressed="htmlViewMode === 'annotated'"
              data-html-view="annotated"
              title="精简排版视图，支持划词批注、便利贴、挖空与全文检索"
              @click="originalFullscreen = false; htmlViewMode = 'annotated'"
            >
              精简批注
            </button>
          </div>
        </div>
      </div>

      <div v-if="clozeCount > 0 && !reanchoringNote && !showingOriginalHtml" class="cloze-sticky-dock">
        <div
          class="cloze-control-bar"
          :class="{ 'is-active': selfTestMode }"
          role="group"
          aria-label="挖空自测控制"
        >
          <button
            v-if="clozeCount > 0"
            type="button"
            class="chapter-pill-btn is-cloze-toggle"
            :class="{ active: selfTestMode }"
            :aria-pressed="selfTestMode"
            :title="selfTestMode ? '退出挖空自测模式' : '开启挖空自测模式，遮罩关键结论与公式'"
            @click="toggleSelfTestMode"
          >
            <AppIcon :name="selfTestMode ? 'eye' : 'eye-off'" :size="13" />
            <span>{{ selfTestMode ? '退出自测' : `自测模式 (${clozeCount})` }}</span>
          </button>
          <template v-if="selfTestMode && clozeCount > 0">
            <span class="cloze-progress-pill" role="status">
              已揭晓 {{ revealedCount }} / {{ clozeCount }}
            </span>
            <button
              type="button"
              class="cloze-sub-btn"
              :disabled="revealedCount >= clozeCount"
              @click="revealAllCloze"
            >
              全部揭晓
            </button>
            <button
              type="button"
              class="cloze-sub-btn"
              :disabled="revealedCount === 0"
              @click="hideAllCloze"
            >
              全部隐藏
            </button>
          </template>
        </div>
      </div>

      <h1>{{ page.title }}</h1>

      <section
        v-if="showingOriginalHtml"
        class="original-html-stage"
        :class="{ 'is-fullscreen': originalFullscreen }"
        aria-label="原版安全沙箱视图"
      >
        <div class="original-html-toolbar">
          <div class="original-html-toolbar-meta">
            <span
              class="original-html-badge"
              :title="originalScriptsEnabled
                ? '断网 CSP + 无同源隔离沙箱运行，禁止访问父页、Cookie 与本地接口'
                : '默认零脚本安全沙箱（sandbox=&quot;&quot;）+ 断网 CSP，杜绝未信任脚本与自动跳转'"
            >
              {{ originalScriptsEnabled ? '安全沙箱 · 已启用脚本（隔离无同源）' : '安全沙箱 · 零脚本隔离' }}
            </span>
            <span v-if="originalFullscreen" class="original-html-fs-hint">
              点右上角退出全屏（焦点在沙箱内时先点工具栏再按 Esc）
            </span>
          </div>
          <div class="original-html-toolbar-actions">
            <button
              v-if="originalHtmlHasScripts"
              type="button"
              class="original-html-action-btn original-html-script-toggle"
              :class="{ active: originalScriptsEnabled }"
              :aria-pressed="originalScriptsEnabled"
              data-sandbox-scripts-toggle
              :title="originalScriptsEnabled
                ? '点击停用内嵌脚本，恢复默认零脚本隔离沙箱'
                : '检测到页面含内嵌脚本，当前以零脚本安全沙箱渲染；点击手动启用交互脚本（始终无同源隔离）'"
              @click="originalScriptsEnabled = !originalScriptsEnabled"
            >
              <span>{{ originalScriptsEnabled ? '停用内嵌脚本' : '启用内嵌脚本' }}</span>
            </button>
            <button
              v-if="originalFullscreen"
              type="button"
              class="original-html-action-btn"
              @click="originalFullscreen = false; htmlViewMode = 'annotated'"
            >
              精简批注
            </button>
            <button
              ref="fullscreenExitBtnRef"
              type="button"
              class="original-html-action-btn"
              @click="originalFullscreen = !originalFullscreen"
            >
              <AppIcon :name="originalFullscreen ? 'minimize' : 'maximize'" :size="13" />
              <span>{{ originalFullscreen ? '退出全屏' : '全屏查看' }}</span>
            </button>
          </div>
        </div>
        <div v-if="originalHtmlLoading" class="original-html-state" role="status">
          正在加载原版安全沙箱…
        </div>
        <div v-else-if="originalHtmlError" class="original-html-state is-error" role="alert">
          <p class="original-html-state-msg">{{ originalHtmlError }}</p>
          <div class="original-html-state-actions">
            <button type="button" class="btn-primary btn-sm" @click="retryOriginalHtml">
              <AppIcon name="refresh" :size="13" />
              <span>重试加载</span>
            </button>
            <button
              type="button"
              class="btn btn-sm"
              @click="originalFullscreen = false; htmlViewMode = 'annotated'"
            >
              切换到精简批注
            </button>
          </div>
        </div>
        <iframe
          v-else
          :key="`${page.sourceId}-${page.id}-${page.revision ?? 0}-${originalReloadNonce}-${originalScriptsEnabled ? 'js' : 'nojs'}`"
          class="original-html-frame"
          :srcdoc="sandboxedOriginalHtml"
          :sandbox="originalSandboxAttr"
          referrerpolicy="no-referrer"
          :title="`${page.title} - 原版视图`"
        />
      </section>

      <p v-else-if="reading" class="companion-empty">正在加载章节内容…</p>
      <div v-else-if="snapshotError" class="snapshot-error-card" role="alert">
        <div class="snapshot-error-head">
          <AppIcon name="alert" :size="16" />
          <strong>页面快照加载失败</strong>
        </div>
        <p class="snapshot-error-detail">{{ snapshotError }}</p>
        <p class="snapshot-error-hint">左侧目录仍可正常切换章节，也可以点击顶部「编辑章节」直接撰写或修复正文。</p>
        <div class="snapshot-error-actions">
          <button type="button" class="btn-primary btn-sm" @click="emit('retry-snapshot')">
            <AppIcon name="refresh" :size="13" />
            <span>重新加载</span>
          </button>
          <button
            v-if="hasOriginalHtml"
            type="button"
            class="btn btn-sm"
            @click="htmlViewMode = 'original'"
          >
            <AppIcon name="eye" :size="13" />
            <span>查看原版视图</span>
          </button>
        </div>
      </div>
      <AnnotatedSnapshot
        v-else
        ref="snapshotRef"
        :source-id="source?.id ?? null"
        :title="page.title"
        :page="page"
        :pages="pages"
        :html="html"
        :notes="notes"
        :active-note-id="activeNoteId"
        :object-annotate="objectAnnotate"
        :dictionary="dictionary"
        :self-test-mode="selfTestMode"
        :revealed-cloze-ids="revealedClozeIds"
        :reanchoring-note="reanchoringNote"
        :follow-link="followLink"
        @snapshot-ready="(id, body) => emit('snapshot-ready', id, body)"
        @annotate="emit('annotate', $event)"
        @quick-highlight="handleQuickHighlight"
        @update-note="handleUpdateNote"
        @delete-note="emit('delete-note', $event)"
        @clear-notes="emit('clear-notes', $event)"
        @quote-to-note="emit('quote-to-note', $event)"
        @append-to-note="emit('append-to-note', $event)"
        @vocab-change="emit('vocab-change')"
        @open-note="emit('open-note', $event)"
        @toggle-cloze-reveal="toggleClozeReveal"
        @toc-change="emit('toc-change', $event)"
        @variant-change="emit('variant-change', $event)"
        @anchor-status-change="emit('anchor-status-change', $event)"
        @reanchor-select="emit('reanchor-select', $event)"
        @cancel-reanchor="emit('cancel-reanchor')"
        @edit-drawio="emit('edit-drawio', $event)"
        @needs-render-drawio="emit('needs-render-drawio', $event)"
        @select-page="emit('select-page', $event)"
      />
      <p v-if="!showingOriginalHtml && !reading && !snapshotError && !html" class="companion-empty">尚未加载本页快照，可以点击顶部「编辑章节」开始撰写。</p>

      <div class="article-end">
        <a v-if="page.originalUrl" :href="page.originalUrl" target="_blank" rel="noopener">
          阅读原文 <AppIcon name="external" :size="13" />
        </a>
        <span v-else class="edition">本地自建章节</span>
        <button
          type="button"
          class="btn-primary btn-sm article-mark-done-btn"
          :class="{ 'is-completed': learningProgress >= 100 }"
          :aria-pressed="learningProgress >= 100"
          :title="learningProgress >= 100
            ? (hasPlan ? '全部学习计划已完成，点击可重置进度' : '已完成学习，点击可取消标记')
            : (hasPlan ? '本章包含学习计划，点击确认全部标记为完成' : '将本章标记为已完成学习')"
          @click="emit('mark-done')"
        >
          <AppIcon name="check" :size="14" />
          <span>{{ learningProgress >= 100 ? '已完成学习' : '标记为已学习' }}</span>
        </button>
      </div>

      <nav v-if="neighbors.prev || neighbors.next" class="chapter-pager" aria-label="章节切换">
        <button
          v-if="neighbors.prev"
          type="button"
          class="pager-card prev"
          @click="emit('select-page', neighbors.prev)"
        >
          <span class="pager-dir"><AppIcon name="chevron-left" :size="14" /> 上一章</span>
          <span class="pager-title">{{ neighbors.prev.title }}</span>
        </button>
        <div v-else />
        <button
          v-if="neighbors.next"
          type="button"
          class="pager-card next"
          @click="emit('select-page', neighbors.next)"
        >
          <span class="pager-dir">下一章 <AppIcon name="chevron-right" :size="14" /></span>
          <span class="pager-title">{{ neighbors.next.title }}</span>
        </button>
      </nav>
    </article>

    <article v-else-if="!loading && source?.homepage && (livePage || liveLoading)" class="reader">
      <div class="live-preview-banner">
        <div class="live-preview-info">
          <span class="live-preview-badge">在线实时阅读</span>
          <span class="live-preview-hint">
            {{ importing ? '正在保存本地副本' : '导入后支持离线阅读、编辑章节与写便利贴' }}
          </span>
        </div>
        <div class="manage-actions" style="gap: 6px; flex-wrap: nowrap">
          <button v-if="!importing" type="button" class="btn-primary btn-sm" @click="emit('start-import')">
            <AppIcon name="download" :size="13" />
            <span>{{ retryableTask ? '重新导入' : '导入到本地' }}</span>
          </button>
          <a
            :href="previewUrl"
            target="_blank"
            rel="noopener"
            class="btn btn-sm"
            style="text-decoration: none"
          >
            <span>原网页</span>
            <AppIcon name="external" :size="12" />
          </a>
        </div>
      </div>

      <p v-if="liveLoading" class="companion-empty">正在实时拉取在线页面内容…</p>
      <template v-else-if="livePage">
        <h1>{{ livePage.title }}</h1>
        <AnnotatedSnapshot
          ref="snapshotRef"
          :title="livePage.title"
          :page="null"
          :pages="[]"
          :html="livePage.html"
          :notes="[]"
          :follow-link="followLiveLink"
          @toc-change="emit('toc-change', $event)"
        />
      </template>
    </article>

    <div v-else-if="!loading" class="empty-stage">
      <AppIcon name="book-open" :size="36" />
      <template v-if="importing">
        <h2>{{ activeTask?.status === 'waiting_login' ? '请在导入浏览器中完成验证' : '正在导入「' + source?.name + '」' }}</h2>
        <p>已导入的章节会自动出现在左侧目录中。</p>
      </template>
      <template v-else-if="source?.homepage">
        <h2>{{ liveError ? '在线实时预览受限' : '尚未导入在线内容' }}</h2>
        <p>
          {{ liveError || `「${source.name}」已配置在线地址，点击下方按钮一键抓取到本地离线阅读，或直接在浏览器打开原文。` }}
        </p>
        <div class="manage-actions" style="justify-content: center; margin-top: 4px">
          <button type="button" class="btn-primary" @click="emit('start-import')">
            <AppIcon name="download" :size="15" />
            <span>{{ retryableTask ? '重新导入' : '开始在线导入' }}</span>
          </button>
          <a :href="previewUrl" target="_blank" rel="noopener" class="btn" style="text-decoration: none">
            <span>浏览器打开原文</span>
            <AppIcon name="external" :size="14" />
          </a>
          <button type="button" class="btn-ghost" @click="retryPreview">重试预览</button>
        </div>
      </template>
      <template v-else-if="source && isUploadSource(source, { localMode })">
        <h2>此资料源来自上传文件</h2>
        <p>「{{ source.name }}」由本地文件导入，没有可在线抓取的地址。重新上传文件即可原地更新此资料源（保留笔记与阅读进度）。</p>
        <div class="manage-actions" style="justify-content: center; margin-top: 4px">
          <button type="button" class="btn-primary" @click="emit('reupload')">
            <AppIcon name="upload" :size="15" />
            <span>重新上传文件</span>
          </button>
        </div>
      </template>
      <template v-else>
        <h2>开始你的学习与写作</h2>
        <p>新建空白章节开始撰写，或直接将本地文档批量导入为当前资料源的章节。</p>
        <div class="empty-stage-actions">
          <button
            type="button"
            class="btn-primary"
            :disabled="importingChapter"
            @click="emit('new-chapter')"
          >
            <AppIcon name="plus" :size="15" />
            <span>新建空白章节</span>
          </button>
          <button
            type="button"
            class="btn"
            :disabled="importingChapter"
            @click="emit('import-chapter')"
          >
            <AppIcon name="upload" :size="15" />
            <span>{{ importingChapter ? (chapterImportStatus || '正在导入文档…') : '导入本地文档' }}</span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
