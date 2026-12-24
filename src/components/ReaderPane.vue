<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ContentPage, ImportTask, NoteColor, NoteStyle, SelectionNote, SourceConfig } from '../types/library'
import type { DictionarySettings, ObjectAnnotateSettings } from '../composables/useTheme'
import { useLivePreview } from '../composables/useLivePreview'
import { canRetryImport, isActiveImport, statusLabels } from '../lib/importStatus'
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
  loading: boolean
  reading: boolean
  progress: number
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
}>()

const snapshotRef = ref<InstanceType<typeof AnnotatedSnapshot>>()
const selfTestMode = ref(false)
const revealedClozeIds = ref<Set<string>>(new Set())

const clozeNotes = computed(() => props.notes.filter(n => n.cloze))
const activeClozeNotes = computed(() =>
  clozeNotes.value.filter(n => props.anchorStatuses?.[n.id] !== 'orphaned'),
)
const orphanedClozeCount = computed(() => clozeNotes.value.length - activeClozeNotes.value.length)
const clozeCount = computed(() => activeClozeNotes.value.length)
const revealedCount = computed(() => activeClozeNotes.value.filter(n => revealedClozeIds.value.has(n.id)).length)

watch(
  () => props.page?.id,
  () => {
    selfTestMode.value = false
    revealedClozeIds.value = new Set()
  },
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

defineExpose({ scrollToNote, scrollToHeading, highlightSearchTerm, getSnapshotEl })
</script>
<template>
  <div class="reading-progress-bar" aria-hidden="true">
    <div class="reading-progress-fill" :style="{ width: Math.min(100, Math.max(0, progress)) + '%' }" />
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
      </div>

      <div v-if="clozeCount > 0 && !reanchoringNote" class="cloze-sticky-dock">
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

      <p v-if="reading" class="companion-empty">正在加载章节内容…</p>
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
      <p v-if="!reading && !html" class="companion-empty">尚未加载本页快照，可以点击顶部「编辑章节」开始撰写。</p>

      <div class="article-end">
        <a v-if="page.originalUrl" :href="page.originalUrl" target="_blank" rel="noopener">
          阅读原文 <AppIcon name="external" :size="13" />
        </a>
        <span v-else class="edition">本地自建章节</span>
        <button type="button" class="btn-primary btn-sm" @click="emit('mark-done')">
          <AppIcon name="check" :size="14" />
          <span>{{ progress >= 100 ? '已完成学习' : '标记为已学习' }}</span>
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
      <template v-else-if="source?.kind === 'file'">
        <h2>此资料源来自上传文件</h2>
        <p>「{{ source.name }}」由本地文件导入，没有可在线抓取的地址。重新上传文件即可生成新的资料源。</p>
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
