<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch, watchEffect } from 'vue'
import { renderMarkdownToHtml } from '../lib/markdown'
import { wrapSnapshotTables } from '../lib/snapshotTables'
import { typesetSnapshot } from '../lib/math'
import { copyCodeFromButton, highlightCodeBlocks } from '../lib/codeHighlight'
import { enhanceVideoTimestamps, handleTimestampBadgeClick } from '../lib/videoStudy'
import { type LatexSnippet } from '../lib/editorCompletions'
import { useConfirm } from '../composables/useConfirm'
import FloatingPaperSheet from './FloatingPaperSheet.vue'
import MarkdownCodeEditor from './MarkdownCodeEditor.vue'
import FormulaTools from './FormulaTools.vue'
import CommandDictionaryModal from './CommandDictionaryModal.vue'
import AppIcon from './AppIcon.vue'
import MediaInsertPopover from './MediaInsertPopover.vue'
import { formatMediaMarkdown } from '../lib/mediaApi'
import type { HostedMediaAsset } from '../types/library'

const props = withDefaults(
  defineProps<{
    open: boolean
    chapterKey?: string
    chapterTitle: string
    modelValue: string
    error: string
    saving?: boolean
  }>(),
  {
    chapterKey: '',
    saving: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
  collapse: []
  retry: []
}>()

type PageNoteViewMode = 'edit' | 'split' | 'preview'

const { confirm } = useConfirm()
const viewMode = ref<PageNoteViewMode>(props.modelValue.trim() ? 'preview' : 'split')
const isMaximized = ref(false)
const savePhase = ref<'idle' | 'saving' | 'saved'>('idle')
const mdInput = ref<InstanceType<typeof MarkdownCodeEditor>>()
const previewEl = ref<HTMLElement>()
const dictRef = ref<InstanceType<typeof CommandDictionaryModal>>()
const showMediaPopover = ref(false)

function insertPageNoteMedia(asset: HostedMediaAsset) {
  const snippet = `\n${formatMediaMarkdown(asset)}\n`
  if (mdInput.value) {
    mdInput.value.insertWrap(snippet, '', '')
  } else {
    handleUpdate(`${props.modelValue}${snippet}`)
  }
  showMediaPopover.value = false
}

const showEditor = computed(() => viewMode.value === 'edit' || viewMode.value === 'split')
const showPreview = computed(() => viewMode.value === 'split' || viewMode.value === 'preview')
const activeModeIndex = computed(() => (viewMode.value === 'edit' ? 0 : viewMode.value === 'split' ? 1 : 2))

function resolveDefaultViewMode(): PageNoteViewMode {
  return props.modelValue.trim() ? 'preview' : 'split'
}

function setViewMode(mode: PageNoteViewMode, focusEditor = false) {
  viewMode.value = mode
  if (focusEditor && (mode === 'edit' || mode === 'split')) {
    void nextTick(() => {
      mdInput.value?.focus()
    })
  }
}

function handlePreviewClick(event: MouseEvent) {
  if (handleTimestampBadgeClick(event)) return
  if (!(event.target instanceof Element)) return
  const btn = event.target.closest<HTMLButtonElement>('.code-copy-button')
  if (!btn) return
  event.preventDefault()
  event.stopPropagation()
  void copyCodeFromButton(btn)
}

function handlePreviewDblClick(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('.code-copy-button, .ll-ts-badge')) return
  if (viewMode.value !== 'preview') return
  setViewMode('edit', true)
}

let savedTimer: number | null = null

const charCount = computed(() => props.modelValue.replace(/\s+/g, '').length)
const lineCount = computed(() => (props.modelValue ? props.modelValue.split(/\r?\n/).length : 0))

const saveStatusLabel = computed(() => {
  if (props.error) return '已暂存本地（离线）'
  if (savePhase.value === 'saving' || props.saving) return '保存中…'
  if (savePhase.value === 'saved') return '已自动保存'
  return '实时自动保存到本地'
})

const saveStatusState = computed(() => {
  if (props.error) return 'warn'
  if (savePhase.value === 'saving' || props.saving) return 'saving'
  if (savePhase.value === 'saved') return 'saved'
  return 'idle'
})

function scheduleSavedTransition(delayMs = 260) {
  if (savedTimer !== null) window.clearTimeout(savedTimer)
  savedTimer = window.setTimeout(() => {
    if (!props.saving) {
      savePhase.value = 'saved'
    }
    savedTimer = null
  }, delayMs)
}

watch(
  () => props.open,
  open => {
    if (!open) {
      isMaximized.value = false
    } else {
      savePhase.value = 'idle'
      viewMode.value = resolveDefaultViewMode()
    }
  },
)

watch(
  () => props.saving,
  saving => {
    if (saving) {
      if (savedTimer !== null) {
        window.clearTimeout(savedTimer)
        savedTimer = null
      }
      savePhase.value = 'saving'
    } else if (savePhase.value === 'saving') {
      scheduleSavedTransition(220)
    }
  },
)

watchEffect(() => {
  if (!props.open || !showPreview.value || !previewEl.value) return
  previewEl.value.innerHTML = props.modelValue.trim()
    ? renderMarkdownToHtml(props.modelValue)
    : viewMode.value === 'preview'
      ? '<p class="page-note-preview-empty">暂无笔记内容，双击此处或点击右上角「编辑」开始记录…</p>'
      : '<p class="page-note-preview-empty">在左侧输入 Markdown 或 $公式$，此处将实时渲染预览…</p>'
  wrapSnapshotTables(previewEl.value)
  typesetSnapshot(previewEl.value)
  highlightCodeBlocks(previewEl.value)
  enhanceVideoTimestamps(previewEl.value)
})

function handleUpdate(value: string) {
  savePhase.value = 'saving'
  emit('update:modelValue', value)
  if (!props.saving) {
    scheduleSavedTransition(280)
  }
}

function insertMd(prefix: string, suffix = '', placeholder = '') {
  mdInput.value?.insertWrap(prefix, suffix, placeholder)
}

function insertFromDictionary(snippet: LatexSnippet) {
  mdInput.value?.insertSnippet(snippet)
}

async function clearNote() {
  const ok = await confirm({
    title: '清空本页笔记',
    message: '确定清空当前章节的个人学习笔记吗？',
    confirmText: '清空',
    danger: true,
  })
  if (ok) handleUpdate('')
}

onBeforeUnmount(() => {
  if (savedTimer !== null) window.clearTimeout(savedTimer)
})
</script>
<template>
  <FloatingPaperSheet
    :open="open"
    :content-key="chapterKey"
    label="展开编辑学习笔记"
    :default-width="740"
    :min-width="480"
    :max-width="1080"
    :default-height="580"
    :min-height="360"
    max-height="82vh"
    :max-height-ratio="0.82"
    resizable-height
    :maximized="isMaximized"
    tone="accent"
    no-body-scroll
    shell-class="page-note-sheet-shell"
    header-class="page-note-sheet-header"
    body-class="page-note-sheet-body"
    @close="emit('collapse')"
  >
    <template #header-left>
      <span class="page-note-sheet-icon" aria-hidden="true">
        <AppIcon name="file-text" :size="14" />
      </span>
      <span class="page-note-sheet-title">我的学习笔记</span>
      <span class="page-note-sheet-chapter">{{ chapterTitle }}</span>
    </template>

    <template #header-right="{ isMobile }">
      <button
        v-if="modelValue"
        type="button"
        class="btn-icon floating-sheet-icon-btn sticky-sheet-delete-btn"
        aria-label="清空本页笔记"
        title="清空本页笔记"
        @click="clearNote"
      >
        <AppIcon name="trash" :size="14" />
      </button>

      <button
        v-if="!isMobile"
        type="button"
        class="btn-ghost btn-sm page-note-maximize-btn"
        :aria-label="isMaximized ? '恢复浮窗' : '最大化'"
        :title="isMaximized ? '恢复为可拖拽浮窗' : '最大化（全屏沉浸写作）'"
        @click="isMaximized = !isMaximized"
      >
        <AppIcon :name="isMaximized ? 'minimize' : 'maximize'" :size="13" />
        <span>{{ isMaximized ? '恢复浮窗' : '最大化' }}</span>
      </button>

      <button
        type="button"
        class="btn-icon floating-sheet-icon-btn"
        aria-label="收起学习笔记"
        title="收起 (Esc)"
        @click="emit('collapse')"
      >
        <AppIcon name="close" :size="15" />
      </button>
    </template>

    <template #default="{ width, isMobile, isMaximized: sheetMax }">
      <p v-if="error" class="page-note-error" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="btn-sm" @click="emit('retry')">重新连接</button>
      </p>

      <div class="page-note-toolbar" :class="{ 'is-preview-mode': viewMode === 'preview' }">
        <div
          v-if="showEditor"
          class="toolbar-group page-note-format-group"
          role="toolbar"
          aria-label="笔记快捷格式"
        >
          <button type="button" class="toolbar-btn" title="二级标题" @click="insertMd('## ', '', '笔记要点')">H2</button>
          <button type="button" class="toolbar-btn" title="三级标题" @click="insertMd('### ', '', '子标题')">H3</button>
          <button type="button" class="toolbar-btn" title="加粗" @click="insertMd('**', '**', '加粗文字')"><AppIcon name="bold" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="斜体" @click="insertMd('*', '*', '斜体文字')"><AppIcon name="italic" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="行内代码" @click="insertMd('`', '`', 'code')"><AppIcon name="code" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="代码块" @click="insertMd('\n```python\n', '\n```\n', '# 代码')">代码块</button>
          <button type="button" class="toolbar-btn" title="引用" @click="insertMd('> ', '', '引用内容')"><AppIcon name="quote" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="列表" @click="insertMd('- ', '', '列表项')"><AppIcon name="list" :size="14" /></button>
          <div class="toolbar-popover-anchor">
            <button
              type="button"
              class="toolbar-btn"
              :class="{ active: showMediaPopover }"
              title="插入图片、视频或音频（本地/网址）"
              aria-label="插入媒体"
              :aria-expanded="showMediaPopover"
              @click="showMediaPopover = !showMediaPopover"
            >
              <AppIcon name="image" :size="14" />
              <span>媒体</span>
            </button>
            <MediaInsertPopover
              v-if="showMediaPopover"
              mode="note"
              @insert="insertPageNoteMedia"
              @close="showMediaPopover = false"
            />
          </div>
          <span class="page-note-toolbar-sep" aria-hidden="true" />
          <button type="button" class="toolbar-btn" @click="dictRef?.open()">
            <AppIcon name="book" :size="14" />
            <span>命令字典</span>
          </button>
        </div>
        <span v-else class="page-note-preview-hint">双击正文可进入编辑</span>

        <div class="segmented page-note-view-switch" role="group" aria-label="笔记视图模式">
          <span
            class="page-note-view-thumb"
            aria-hidden="true"
            :style="{ transform: `translate3d(${activeModeIndex * 100}%, 0, 0)` }"
          />
          <button
            type="button"
            :class="{ active: viewMode === 'edit' }"
            :aria-pressed="viewMode === 'edit'"
            @click="setViewMode('edit', true)"
          >
            编辑
          </button>
          <button
            type="button"
            :class="{ active: viewMode === 'split' }"
            :aria-pressed="viewMode === 'split'"
            @click="setViewMode('split')"
          >
            分栏
          </button>
          <button
            type="button"
            :class="{ active: viewMode === 'preview' }"
            :aria-pressed="viewMode === 'preview'"
            @click="setViewMode('preview')"
          >
            预览
          </button>
        </div>
      </div>

      <div
        class="page-note-split"
        :class="[
          `mode-${viewMode}`,
          {
            'with-preview': viewMode === 'split',
            'is-narrow': isMobile || (!sheetMax && width < 620),
          },
        ]"
      >
        <div v-if="showEditor" class="page-note-editor-pane">
          <FormulaTools>
            <MarkdownCodeEditor
              ref="mdInput"
              :model-value="modelValue"
              aria-label="我的学习笔记（浮窗编辑）"
              placeholder="尽情记录你的推导、代码总结与思考（支持 Markdown 实时着色、代码块高亮、$ 自动配对公式、\ 或中文补全、/ 快捷排版）…"
              @update:model-value="handleUpdate"
            />
          </FormulaTools>
        </div>
        <div
          v-if="showPreview"
          class="page-note-preview-pane"
          :class="{ 'is-full-preview': viewMode === 'preview' }"
          aria-label="笔记实时预览"
          @click="handlePreviewClick"
          @dblclick="handlePreviewDblClick"
        >
          <div ref="previewEl" class="page-note-preview-content snapshot" />
        </div>
      </div>

      <CommandDictionaryModal ref="dictRef" @insert="insertFromDictionary" />
    </template>

    <template #footer>
      <div class="page-note-status-left">
        <span class="page-note-word-count" data-testid="page-note-word-count">{{ charCount }} 字</span>
        <span v-if="lineCount > 0" class="page-note-line-count">· {{ lineCount }} 行</span>
      </div>
      <div class="page-note-status-right" :class="`is-${saveStatusState}`" role="status" aria-live="polite">
        <span class="page-note-status-dot" aria-hidden="true" />
        <span data-testid="page-note-save-status">{{ saveStatusLabel }}</span>
      </div>
    </template>
  </FloatingPaperSheet>
</template>
