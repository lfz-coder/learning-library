<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch, watchEffect } from 'vue'
import type { ContentPage, HostedMediaAsset } from '../types/library'
import { formatMediaMarkdown } from '../lib/mediaApi'
import { buildDrawioMarkdownSnippet, type SavedDiagramResult } from '../lib/drawioApi'
import MediaInsertPopover from './MediaInsertPopover.vue'
import DrawioEditorModal from './DrawioEditorModal.vue'
import type { ViewportAnchor } from '../lib/viewportAnchor'
import { api } from '../lib/request'
import { chapterUrl } from '../lib/catalog'
import { extractMarkdownSource, hasComplexRichHtml, htmlToMarkdown, renderMarkdownToHtml, wrapMarkdownSnapshot } from '../lib/markdown'
import { detectChapterFrameworks, extractFrameworkView, mergeFrameworkView, variantStorageKey } from '../lib/frameworkScope'
import { wrapSnapshotTables } from '../lib/snapshotTables'
import { typesetSnapshot } from '../lib/math'
import { highlightCodeBlocks } from '../lib/codeHighlight'
import { renderMermaidBlocks } from '../lib/mermaid'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import FormulaTools from './FormulaTools.vue'
import ChapterBodyEditor from './ChapterBodyEditor.vue'
import MarkdownCodeEditor from './MarkdownCodeEditor.vue'
import CommandDictionaryModal from './CommandDictionaryModal.vue'
import { type LatexSnippet } from '../lib/editorCompletions'
import { buildTreeRows, extractHeadingText, resolveParentMap } from '../lib/chapterTree'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'
import type { OutlineItem } from './OutlineList.vue'

const props = defineProps<{
  sourceId: string
  page: ContentPage | null
  pages: ContentPage[]
  html: string
  descending?: boolean
  anchorPage?: ContentPage | null
  mode: 'create' | 'edit'
  initialAnchor?: ViewportAnchor | null
  initialFramework?: string
}>()

const emit = defineEmits<{
  saved: [id: string]
  cancel: []
  'open-history': []
  'dirty-change': [dirty: boolean]
  'outline-change': [items: OutlineItem[]]
}>()

const { confirm } = useConfirm()
const { showToast } = useToast()

const initial = props.mode === 'edit' ? extractMarkdownSource(props.html) : { mode: 'markdown' as const, content: '' }

const parentMap = computed(() => resolveParentMap(props.pages))
const anchorParentId = computed(() => (props.anchorPage ? (parentMap.value.get(props.anchorPage.id) ?? '') : ''))
const anchorGrandParentId = computed(() => {
  const p = anchorParentId.value
  return p ? (parentMap.value.get(p) ?? '') : null
})

const editorMode = ref<'markdown' | 'rich'>(initial.mode)
const title = ref(props.mode === 'edit' && props.page ? props.page.title : '')
// Default when creating from a chapter's `+` button: SAME level (sibling right below anchorPage).
const parentId = ref(
  props.mode === 'edit' && props.page
    ? (parentMap.value.get(props.page.id) ?? '')
    : props.anchorPage
      ? (parentMap.value.get(props.anchorPage.id) ?? '')
      : '',
)
const fwDetected = initial.mode === 'rich' ? detectChapterFrameworks(initial.content) : { frameworks: [], defaultFramework: '' }
const chapterFrameworks = ref<string[]>(fwDetected.frameworks)
const activeFramework = ref<string>(
  props.initialFramework && fwDetected.frameworks.includes(props.initialFramework)
    ? props.initialFramework
    : fwDetected.defaultFramework,
)
const fullRichBacking = ref<string>(initial.mode === 'rich' ? initial.content : '')
let slotOriginals = new Map<string, string>()

function loadInitialRichBody(): string {
  if (initial.mode !== 'rich') return ''
  if (activeFramework.value) {
    const extracted = extractFrameworkView(initial.content, activeFramework.value)
    slotOriginals = extracted.slotOriginals
    return extracted.scopedHtml
  }
  return initial.content
}

const markdownBody = ref(initial.mode === 'markdown' ? initial.content : '')
const richBody = ref(loadInitialRichBody())
const showPreview = ref(false)
const showMdMediaPopover = ref(false)
const mdDrawioModalOpen = ref(false)

function handleMdDrawioSaved(result: SavedDiagramResult) {
  insertMd(`\n${buildDrawioMarkdownSnippet(result)}\n`)
  showToast('已插入 draw.io 架构图', 'success')
}

function insertMdMedia(asset: HostedMediaAsset) {
  const snippet = `\n${formatMediaMarkdown(asset)}\n`
  if (mdInput.value) {
    mdInput.value.insertWrap(snippet, '', '')
  } else {
    markdownBody.value += snippet
  }
  showMdMediaPopover.value = false
}
const saving = ref(false)
const error = ref('')

const mdInput = ref<InstanceType<typeof MarkdownCodeEditor>>()
const richEditorRef = ref<InstanceType<typeof ChapterBodyEditor>>()
const previewEl = ref<HTMLElement>()
const dictRef = ref<InstanceType<typeof CommandDictionaryModal>>()
const formEl = ref<HTMLFormElement>()

const editorOutline = computed<OutlineItem[]>(() => {
  if (editorMode.value === 'markdown') {
    const items: OutlineItem[] = []
    const lines = markdownBody.value.replace(/\r\n?/g, '\n').split('\n')
    let inFence = false
    let idx = 0
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim()
      if (/^(```|~~~|、、、|｀｀｀)/.test(trimmed)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const m = trimmed.match(/^(#{1,4})\s+(.+)$/)
      if (!m) continue
      const level = Math.min(4, Math.max(2, m[1].length))
      const text = m[2].replace(/[*`~_]+/g, '').trim()
      if (!text) continue
      items.push({ id: `md-h-${idx}`, text, level, line: i + 1, index: idx })
      idx++
    }
    return items
  }
  if (!richBody.value.trim()) return []
  const tmp = document.createElement('div')
  tmp.innerHTML = richBody.value
  const items: OutlineItem[] = []
  let idx = 0
  for (const el of tmp.querySelectorAll('h2, h3, h4')) {
    if (el.closest('[hidden], .fw-hidden-slot')) continue
    const text = extractHeadingText(el)
    if (!text) continue
    const level = Number(el.tagName[1])
    items.push({ id: `rich-h-${idx}`, text, level, index: idx })
    idx++
  }
  return items
})

watch(editorOutline, items => emit('outline-change', items), { immediate: true })

function flashHeading(el: Element) {
  el.classList.remove('outline-jump-flash')
  void (el as HTMLElement).offsetWidth
  el.classList.add('outline-jump-flash')
  window.setTimeout(() => el.classList.remove('outline-jump-flash'), 950)
}

function jumpToOutline(item: OutlineItem) {
  if (editorMode.value === 'markdown') {
    if (item.line) mdInput.value?.scrollToLine(item.line)
    if (showPreview.value && previewEl.value && typeof item.index === 'number') {
      const target = previewEl.value.querySelectorAll('h2, h3, h4')[item.index]
      if (target) {
        target.scrollIntoView({ block: 'center', behavior: 'smooth' })
        flashHeading(target)
      }
    }
    return
  }
  const editable = formEl.value?.querySelector('.editable-body')
  if (!editable || typeof item.index !== 'number') return
  const headings = Array.from(editable.querySelectorAll('h2, h3, h4')).filter(
    el => !el.closest('[hidden], .fw-hidden-slot'),
  )
  const target = headings[item.index]
  if (target) {
    target.scrollIntoView({ block: 'center', behavior: 'smooth' })
    flashHeading(target)
  }
}

function captureViewportAnchor(): ViewportAnchor {
  const fw = activeFramework.value && activeFramework.value !== '__all__' ? activeFramework.value : undefined
  if (editorMode.value === 'markdown') {
    return mdInput.value?.captureViewportAnchor(fw) ?? { scrollRatio: 0, ...(fw ? { framework: fw } : {}) }
  }
  return richEditorRef.value?.captureViewportAnchor(fw) ?? { scrollRatio: 0, ...(fw ? { framework: fw } : {}) }
}

onMounted(() => {
  if (props.mode !== 'edit' || !props.initialAnchor) return
  const targetAnchor = props.initialAnchor
  void nextTick(() => {
    requestAnimationFrame(() => {
      if (editorMode.value === 'markdown') {
        mdInput.value?.scrollToAnchor(targetAnchor)
      } else {
        richEditorRef.value?.scrollToAnchor(targetAnchor)
      }
    })
  })
})

defineExpose({ jumpToOutline, captureViewportAnchor })

function insertFromDictionary(snippet: LatexSnippet) {
  mdInput.value?.insertSnippet(snippet)
}

const initialTitle = title.value
const initialParent = parentId.value
const initialMode = editorMode.value
const initialContent = initial.content
const initialRichSnapshot = ref(richBody.value)
const frameworkSwitchedAndEdited = ref(false)

const dirty = computed(() => {
  if (title.value !== initialTitle || parentId.value !== initialParent || editorMode.value !== initialMode) return true
  if (editorMode.value === 'markdown') return markdownBody.value !== initialContent
  if (frameworkSwitchedAndEdited.value) return true
  return richBody.value !== initialRichSnapshot.value
})

watch(dirty, val => emit('dirty-change', val), { immediate: true })

const parentOptions = computed(() => {
  const selfId = props.mode === 'edit' ? props.page?.id : undefined
  const rows = buildTreeRows(props.pages, new Set(), true)
  const map = parentMap.value
  return rows.filter(row => {
    const seen = new Set<string>()
    let next: string | null = row.page.id
    while (next && !seen.has(next)) {
      if (next === selfId) return false
      seen.add(next)
      next = map.get(next) ?? null
    }
    return true
  })
})

function insertionAnchor(): string | undefined {
  if (props.mode !== 'create' || !props.anchorPage) return undefined
  const targetParent = parentId.value || null
  // Walk up from anchorPage to find the node whose parent matches targetParent so insertion lands right below it.
  let cursor: string | null = props.anchorPage.id
  const seen = new Set<string>()
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor)
    const p: string | null = parentMap.value.get(cursor) ?? null
    if (p === targetParent) return cursor
    cursor = p
  }
  return undefined
}

watchEffect(() => {
  if (editorMode.value !== 'markdown' || !showPreview.value || !previewEl.value) return
  previewEl.value.innerHTML = renderMarkdownToHtml(markdownBody.value)
  wrapSnapshotTables(previewEl.value)
  typesetSnapshot(previewEl.value)
  highlightCodeBlocks(previewEl.value)
  void renderMermaidBlocks(previewEl.value)
})

const parentSelectOptions = computed(() => [
  { value: '', label: '顶层', depth: 0 },
  ...parentOptions.value.map(row => ({
    value: row.page.id,
    label: row.page.title,
    depth: row.depth,
  })),
])

// Lossless round-trip cache: switching modes without editing restores the exact original source
let richToMdCache: { rich: string; md: string } | null = null
let mdToRichCache: { md: string; rich: string } | null = null

function flushCurrentRichToBacking(): string {
  if (activeFramework.value && activeFramework.value !== '__all__' && slotOriginals.size) {
    return mergeFrameworkView(richBody.value, activeFramework.value, slotOriginals)
  }
  return richBody.value
}

function selectEditorFramework(nextFw: string) {
  if (nextFw === activeFramework.value) return
  if (editorMode.value === 'rich') {
    const editedInCurrentView = richBody.value !== initialRichSnapshot.value
    if (editedInCurrentView) {
      frameworkSwitchedAndEdited.value = true
      fullRichBacking.value = flushCurrentRichToBacking()
    }
  }
  activeFramework.value = nextFw
  if (nextFw !== '__all__') {
    localStorage.setItem(variantStorageKey(chapterFrameworks.value), nextFw)
    const extracted = extractFrameworkView(fullRichBacking.value, nextFw, chapterFrameworks.value)
    slotOriginals = extracted.slotOriginals
    richBody.value = extracted.scopedHtml
  } else {
    slotOriginals = new Map()
    richBody.value = fullRichBacking.value
  }
  if (!frameworkSwitchedAndEdited.value) {
    initialRichSnapshot.value = richBody.value
  }
  richToMdCache = null
  mdToRichCache = null
  if (editorMode.value === 'markdown') {
    const converted = htmlToMarkdown(richBody.value)
    richToMdCache = { rich: richBody.value, md: converted }
    markdownBody.value = converted
  }
}

async function switchMode(next: 'markdown' | 'rich') {
  if (next === editorMode.value) return
  if (next === 'rich') {
    if (richToMdCache && markdownBody.value === richToMdCache.md) {
      richBody.value = richToMdCache.rich
    } else {
      const rendered = renderMarkdownToHtml(markdownBody.value)
      mdToRichCache = { md: markdownBody.value, rich: rendered }
      richToMdCache = null
      slotOriginals = new Map()
      chapterFrameworks.value = []
      activeFramework.value = ''
      richBody.value = rendered
    }
    editorMode.value = 'rich'
  } else {
    if (mdToRichCache && richBody.value === mdToRichCache.rich) {
      markdownBody.value = mdToRichCache.md
      editorMode.value = 'markdown'
      return
    }
    if (richBody.value.trim()) {
      if (hasComplexRichHtml(richBody.value)) {
        const ok = await confirm({
          title: '切换到 Markdown 模式',
          message: '当前章节包含复杂排版组件（如图文卡片、标签页或表格）。若仅查看未修改，切回「富文本」会自动无损还原；若在 Markdown 下修改并保存，将以 Markdown 结构为准。',
          confirmText: '切换查看/编辑',
        })
        if (!ok) return
      }
      const converted = htmlToMarkdown(richBody.value)
      richToMdCache = { rich: richBody.value, md: converted }
      mdToRichCache = null
      markdownBody.value = converted
    } else {
      markdownBody.value = ''
    }
    editorMode.value = 'markdown'
  }
}

function insertMd(prefix: string, suffix = '', placeholder = '') {
  mdInput.value?.insertWrap(prefix, suffix, placeholder)
}

function onEditorKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void save()
  }
}

async function handleCancel() {
  if (dirty.value) {
    const ok = await confirm({
      title: '放弃未保存的改动？',
      message: '当前章节草稿尚未保存，离开后修改将会丢失。',
      confirmText: '放弃修改',
      danger: true,
    })
    if (!ok) return
  }
  emit('cancel')
}

async function save() {
  if (saving.value) return
  const cleanTitle = title.value.trim()
  if (!cleanTitle) {
    error.value = '请输入章节标题'
    return
  }
  saving.value = true
  error.value = ''
  try {
    const isEdit = props.mode === 'edit' && !!props.page
    const payload: { title: string; parentId: string | null; afterId?: string; beforeId?: string; body?: string; revision?: number } = {
      title: cleanTitle,
      parentId: parentId.value || null,
      [props.descending ? 'beforeId' : 'afterId']: insertionAnchor(),
      revision: isEdit ? (props.page!.revision ?? 0) : undefined,
    }
    const finalRichBody = editorMode.value === 'rich' ? flushCurrentRichToBacking() : richBody.value
    const bodyChanged =
      editorMode.value === 'markdown'
        ? editorMode.value !== initialMode || markdownBody.value !== initialContent
        : frameworkSwitchedAndEdited.value || richBody.value !== initialRichSnapshot.value
    if (!isEdit || bodyChanged) {
      payload.body = editorMode.value === 'markdown' ? wrapMarkdownSnapshot(markdownBody.value) : finalRichBody
    }
    const result = await api<{ id: string }>(
      chapterUrl(props.sourceId, isEdit ? props.page!.id : undefined),
      isEdit ? 'PUT' : 'POST',
      payload,
    )
    showToast(isEdit ? '章节已保存' : '已创建新章节', 'success')
    emit('dirty-change', false)
    emit('saved', result.id)
  } catch (e) {
    error.value = e instanceof Error ? e.message : '章节保存失败'
  } finally {
    saving.value = false
  }
}
</script>
<template>
  <form ref="formEl" class="chapter-editor" @submit.prevent="save" @keydown="onEditorKeydown">
    <div class="editor-header">
      <div class="editor-header-left">
        <h2>{{ mode === 'edit' ? '编辑章节' : '新增章节' }}</h2>
        <div class="segmented" role="group" aria-label="写作模式" style="grid-template-columns: repeat(2, auto)">
          <button
            type="button"
            :class="{ active: editorMode === 'markdown' }"
            :aria-pressed="editorMode === 'markdown'"
            @click="switchMode('markdown')"
          >
            Markdown
          </button>
          <button
            type="button"
            :class="{ active: editorMode === 'rich' }"
            :aria-pressed="editorMode === 'rich'"
            @click="switchMode('rich')"
          >
            富文本
          </button>
        </div>
      </div>

      <div class="manage-actions">
        <button
          v-if="mode === 'edit' && page"
          type="button"
          class="btn-ghost editor-history-btn"
          :disabled="saving"
          aria-label="历史版本"
          title="查看本章历史版本并支持一键回滚"
          @click="emit('open-history')"
        >
          <AppIcon name="rotate-ccw" :size="14" />
          <span class="editor-btn-full">历史版本</span>
          <span class="editor-btn-short" aria-hidden="true">历史</span>
        </button>
        <button type="button" class="btn-ghost editor-cancel-btn" :disabled="saving" @click="handleCancel">取消</button>
        <button type="submit" class="btn-primary editor-save-btn" :disabled="saving" aria-label="保存章节">
          <AppIcon name="check" :size="15" />
          <span class="editor-btn-full">保存章节</span>
          <span class="editor-btn-short" aria-hidden="true">保存</span>
        </button>
      </div>
    </div>

    <p v-if="error" role="alert">{{ error }}</p>

    <div class="editor-meta" :class="{ 'is-compact-edit': mode === 'edit' }">
      <label class="editor-meta-title">
        <span class="editor-meta-label">章节标题</span>
        <input v-model="title" required placeholder="输入章节标题…" />
      </label>
      <label class="editor-meta-parent">
        <span class="editor-meta-label">上级目录</span>
        <AppSelect v-model="parentId" aria-label="上级目录" :options="parentSelectOptions" />
      </label>
    </div>

    <div v-if="chapterFrameworks.length > 1" class="editor-framework-bar" role="region" aria-label="编辑框架范围">
      <div class="framework-bar-left">
        <span class="framework-bar-label">编辑版本</span>
        <div class="framework-pills" role="tablist" aria-label="选择要编辑的框架版本">
          <button
            v-for="fw in chapterFrameworks"
            :key="fw"
            type="button"
            role="tab"
            class="framework-pill"
            :class="{ active: activeFramework === fw }"
            :aria-selected="activeFramework === fw"
            @click="selectEditorFramework(fw)"
          >
            {{ fw }}
          </button>
          <button
            type="button"
            role="tab"
            class="framework-pill"
            :class="{ active: activeFramework === '__all__' }"
            :aria-selected="activeFramework === '__all__'"
            @click="selectEditorFramework('__all__')"
          >
            全部版本
          </button>
        </div>
      </div>
      <span class="editor-fw-hint">
        <template v-if="editorMode === 'rich' && activeFramework !== '__all__'">
          仅编辑 {{ activeFramework }}，其余版本自动无损保留
        </template>
        <template v-else-if="editorMode === 'markdown' && activeFramework !== '__all__'">
          已过滤为纯净 {{ activeFramework }} Markdown
        </template>
        <template v-else>
          正在同时查看全部版本
        </template>
      </span>
    </div>

    <div v-if="mode === 'create' && anchorPage" class="level-quick-bar">
      <span class="settings-label">相对「{{ anchorPage.title }}」的层级：</span>
      <div class="manage-actions" style="gap: 6px">
        <button
          type="button"
          class="btn-sm"
          :class="parentId === anchorParentId ? 'btn-primary' : 'btn-ghost'"
          @click="parentId = anchorParentId"
        >
          同级（紧跟下方）
        </button>
        <button
          type="button"
          class="btn-sm"
          :class="parentId === anchorPage.id ? 'btn-primary' : 'btn-ghost'"
          @click="parentId = anchorPage.id"
        >
          子章节（下一级）
        </button>
        <button
          v-if="anchorGrandParentId !== null"
          type="button"
          class="btn-sm"
          :class="parentId === anchorGrandParentId ? 'btn-primary' : 'btn-ghost'"
          @click="parentId = anchorGrandParentId"
        >
          大一级（上一级）
        </button>
      </div>
    </div>

    <template v-if="editorMode === 'markdown'">
      <div class="markdown-editor-wrap">
        <div class="editor-toolbar-dock">
          <div class="editor-toolbar">
          <div class="toolbar-group" role="toolbar" aria-label="Markdown 快捷格式">
            <button type="button" class="toolbar-btn" title="二级标题" @click="insertMd('## ', '', '小节标题')">H2</button>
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
                :class="{ active: showMdMediaPopover }"
                title="插入图片、视频或音频（本地/网址）"
                aria-label="插入媒体"
                :aria-expanded="showMdMediaPopover"
                @click="showMdMediaPopover = !showMdMediaPopover"
              >
                <AppIcon name="image" :size="14" />
                <span>插入媒体</span>
              </button>
              <MediaInsertPopover
                v-if="showMdMediaPopover"
                mode="source"
                :source-id="sourceId"
                @insert="insertMdMedia"
                @insert-drawio="mdDrawioModalOpen = true"
                @close="showMdMediaPopover = false"
              />
            </div>
          </div>
          <div class="toolbar-group">
            <button type="button" class="toolbar-btn" @click="dictRef?.open()">
              <AppIcon name="book" :size="14" />
              <span>命令字典</span>
            </button>
            <button
              type="button"
              class="toolbar-btn"
              :class="{ active: showPreview }"
              :aria-pressed="showPreview"
              @click="showPreview = !showPreview"
            >
              <AppIcon name="eye" :size="14" />
              <span>{{ showPreview ? '关闭预览' : '实时预览' }}</span>
            </button>
          </div>
        </div>
        </div>

        <div class="editor-split" :class="{ 'with-preview': showPreview }">
          <FormulaTools>
            <MarkdownCodeEditor
              ref="mdInput"
              v-model="markdownBody"
              aria-label="章节正文"
              placeholder="支持 Markdown 实时着色、代码块语法高亮、$ 自动配对公式、\ 或中文补全、/ 快捷排版（Cmd/Ctrl+S 快速保存）…"
            />
          </FormulaTools>
          <div v-if="showPreview" ref="previewEl" class="editor-preview snapshot" aria-label="Markdown 预览" />
        </div>
      </div>
    </template>

    <ChapterBodyEditor v-else ref="richEditorRef" :key="page?.id || 'new-rich'" v-model="richBody" :source-id="sourceId" />

    <DrawioEditorModal
      :open="mdDrawioModalOpen"
      :source-id="sourceId"
      @close="mdDrawioModalOpen = false"
      @saved="handleMdDrawioSaved"
    />
    <CommandDictionaryModal ref="dictRef" @insert="insertFromDictionary" />
  </form>
</template>
