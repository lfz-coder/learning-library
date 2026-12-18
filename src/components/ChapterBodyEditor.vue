<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Highlight from '@tiptap/extension-highlight'
import Link from '@tiptap/extension-link'
import TextAlign from '@tiptap/extension-text-align'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import { Table } from '@tiptap/extension-table'
import TableRow from '@tiptap/extension-table-row'
import TableHeader from '@tiptap/extension-table-header'
import TableCell from '@tiptap/extension-table-cell'
import Placeholder from '@tiptap/extension-placeholder'
import { CODE_LANGUAGE_OPTIONS } from '../lib/codeHighlight'
import {
  FrameworkEditSlot,
  FrameworkHiddenSlot,
  PreserveSnapshotAttributes,
  RichAudio,
  RichImage,
  RichMathBlock,
  RichMathInline,
  RichVideo,
  preprocessRichHtml,
  type RichMathSelectPayload,
} from '../lib/tiptapExtensions'
import { useToast } from '../composables/useToast'
import FormulaTools from './FormulaTools.vue'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'

const props = defineProps<{
  sourceId?: string
}>()

const html = defineModel<string>({ required: true })
const { showToast } = useToast()

const source = ref(false)
const formulaToolsRef = ref<InstanceType<typeof FormulaTools>>()
const codeLang = ref('python')
const uploading = ref(false)

// Popover states
const activePopover = ref<'none' | 'table' | 'media' | 'link'>('none')
const tableHoverRows = ref(3)
const tableHoverCols = ref(3)
const mediaUrlInput = ref('')
const mediaUrlKind = ref<'video' | 'audio'>('video')
const linkUrlInput = ref('')

// Hidden file inputs
const imageInputRef = ref<HTMLInputElement>()
const videoInputRef = ref<HTMLInputElement>()
const audioInputRef = ref<HTMLInputElement>()

// Active image caption input
const imageCaptionInput = ref('')

// Track hydration vs user edits so opening 3.6 never marks dirty
let isHydrating = true
let lastEmittedHtml = html.value
let activeMathPayload: RichMathSelectPayload | null = null
let savedMathRange: { from: number; to: number } | null = null

const blockStyleOptions = [
  { value: 'p', label: '正文' },
  { value: 'h1', label: '标题 1' },
  { value: 'h2', label: '标题 2' },
  { value: 'h3', label: '标题 3' },
  { value: 'h4', label: '标题 4' },
]

function closePopovers() {
  activePopover.value = 'none'
}

function togglePopover(kind: 'table' | 'media' | 'link') {
  if (activePopover.value === kind) {
    activePopover.value = 'none'
    return
  }
  if (kind === 'link' && editor.value) {
    linkUrlInput.value = String(editor.value.getAttributes('link').href || '')
  }
  if (kind === 'table') {
    tableHoverRows.value = 3
    tableHoverCols.value = 3
  }
  activePopover.value = kind
}

function handleSelectMath(payload: RichMathSelectPayload) {
  closePopovers()
  activeMathPayload = payload
  savedMathRange = null
  formulaToolsRef.value?.openForAtom(payload.atom)
}

function resolveMathPos(targetAtom: HTMLElement | null): number | null {
  const ed = editor.value
  if (!ed) return null
  if (activeMathPayload) {
    const candidate = ed.state.doc.nodeAt(activeMathPayload.pos)
    if (candidate && (candidate.type.name === 'richMathInline' || candidate.type.name === 'richMathBlock')) {
      return activeMathPayload.pos
    }
  }
  if (targetAtom) {
    try {
      const domPos = ed.view.posAtDOM(targetAtom, 0)
      for (const offset of [0, -1, 1]) {
        const p = domPos + offset
        if (p < 0 || p > ed.state.doc.content.size) continue
        const n = ed.state.doc.nodeAt(p)
        if (n && (n.type.name === 'richMathInline' || n.type.name === 'richMathBlock')) {
          return p
        }
      }
    } catch {
      // ignore detached DOM
    }
  }
  return null
}

function focusWithoutScroll(ed: NonNullable<typeof editor.value>) {
  const dom = ed.view.dom as HTMLElement
  const stage = dom.closest<HTMLElement>('.center-stage')
  const prevTop = stage?.scrollTop
  dom.focus({ preventScroll: true })
  if (stage && prevTop !== undefined && stage.scrollTop !== prevTop) {
    stage.scrollTop = prevTop
  }
}

function handleRichMathApply(payload: { tex: string; display: boolean; atom: HTMLElement | null }) {
  const ed = editor.value
  if (!ed) return
  const { tex, display, atom } = payload
  const schema = ed.state.schema
  const targetTypeName = display ? 'richMathBlock' : 'richMathInline'
  const targetType = schema.nodes[targetTypeName]
  if (!targetType) return

  const stage = (ed.view.dom as HTMLElement).closest<HTMLElement>('.center-stage')
  const prevScrollTop = stage?.scrollTop

  if (atom) {
    const pos = resolveMathPos(atom)
    if (pos !== null) {
      const existing = ed.state.doc.nodeAt(pos)
      if (existing) {
        const prevDisplay = existing.type.name === 'richMathBlock'
        const delim =
          prevDisplay === display
            ? String(existing.attrs.delim || (display ? 'bracket' : 'paren'))
            : display
              ? 'bracket'
              : 'paren'
        const tr = ed.state.tr
        let afterPos = pos + existing.nodeSize
        if (prevDisplay === display) {
          tr.setNodeMarkup(pos, undefined, {
            ...existing.attrs,
            tex,
            delim,
          })
        } else {
          const nextAttrs = display
            ? { tex, delim, id: existing.attrs.id ?? null, wrapperId: null }
            : { tex, delim, id: existing.attrs.id ?? null }
          const nextNode = targetType.create(nextAttrs)
          tr.replaceWith(pos, pos + existing.nodeSize, nextNode)
          afterPos = pos + nextNode.nodeSize
        }
        const safePos = Math.max(0, Math.min(afterPos, tr.doc.content.size))
        tr.setSelection(TextSelection.near(tr.doc.resolve(safePos)))
        ed.view.dispatch(tr)
        activeMathPayload = null
        savedMathRange = null
        focusWithoutScroll(ed)
        if (stage && prevScrollTop !== undefined && stage.scrollTop !== prevScrollTop) {
          stage.scrollTop = prevScrollTop
        }
        return
      }
    }
  }

  // Inserting a new formula at cursor / saved range without scrolling
  const delim = display ? 'bracket' : 'paren'
  const nodeAttrs = display ? { tex, delim, id: null, wrapperId: null } : { tex, delim, id: null }
  const newNode = targetType.create(nodeAttrs)
  const range = savedMathRange ?? { from: ed.state.selection.from, to: ed.state.selection.to }
  const maxPos = ed.state.doc.content.size
  const from = Math.max(0, Math.min(range.from, maxPos))
  const to = Math.max(from, Math.min(range.to, maxPos))
  const tr = ed.state.tr.replaceRangeWith(from, to, newNode)
  const safePos = Math.max(0, Math.min(from + newNode.nodeSize, tr.doc.content.size))
  tr.setSelection(TextSelection.near(tr.doc.resolve(safePos)))
  ed.view.dispatch(tr)
  activeMathPayload = null
  savedMathRange = null
  focusWithoutScroll(ed)
  if (stage && prevScrollTop !== undefined && stage.scrollTop !== prevScrollTop) {
    stage.scrollTop = prevScrollTop
  }
}

function handleRichMathCancel(restoreFocus: boolean) {
  activeMathPayload = null
  savedMathRange = null
  if (restoreFocus && editor.value) {
    focusWithoutScroll(editor.value)
  }
}

async function uploadAndInsertFile(file: File) {
  const ed = editor.value
  if (!ed) return
  const sid = (props.sourceId || 'd2l-zh').trim()
  const form = new FormData()
  form.append('file', file, file.name || 'asset')
  uploading.value = true
  try {
    const resp = await fetch(`/api/sources/${encodeURIComponent(sid)}/assets/upload`, {
      method: 'POST',
      body: form,
    })
    const data = await resp.json().catch(() => ({}))
    if (!resp.ok) {
      throw new Error(data?.error || `上传失败（${resp.status}）`)
    }
    const url = String(data.url || '')
    const name = String(data.name || file.name || '')
    const mime = String(data.mime || file.type || '')
    const kind = String(data.kind || '')
    if (!url) throw new Error('上传成功但未返回资源地址')

    if (kind === 'image') {
      ed.chain().focus().setImage({ src: url, alt: name }).run()
    } else if (kind === 'video') {
      ed.chain().focus().insertContent({ type: 'richVideo', attrs: { src: url, type: mime, title: name } }).run()
    } else if (kind === 'audio') {
      ed.chain().focus().insertContent({ type: 'richAudio', attrs: { src: url, type: mime, title: name } }).run()
    }
    showToast(`已插入${kind === 'image' ? '图片' : kind === 'video' ? '视频' : '音频'}`, 'success')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '媒体上传失败', 'error')
  } finally {
    uploading.value = false
  }
}

function isSupportedMediaFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase()
  if (mime.startsWith('image/') || mime.startsWith('video/') || mime.startsWith('audio/')) return true
  return /\.(png|jpe?g|gif|webp|svg|mp4|webm|mov|mp3|wav|ogg|m4a)$/i.test(file.name || '')
}

function syncToolbarState() {
  const ed = editor.value
  if (!ed) return
  if (ed.isActive('codeBlock')) {
    const lang = String(ed.getAttributes('codeBlock').language || 'plaintext').toLowerCase()
    if (CODE_LANGUAGE_OPTIONS.some(o => o.value === lang)) {
      codeLang.value = lang
    }
  }
  if (ed.isActive('image')) {
    const activeEl = document.activeElement
    if (!(activeEl instanceof HTMLInputElement && activeEl.classList.contains('context-bar-input'))) {
      const attrs = ed.getAttributes('image')
      imageCaptionInput.value = String(attrs.caption || attrs.alt || '')
    }
  }
}

const editor = useEditor({
  content: preprocessRichHtml(html.value),
  extensions: [
    StarterKit.configure({
      link: false,
      underline: false,
      heading: { levels: [1, 2, 3, 4] },
    }),
    Underline,
    Highlight,
    Link.configure({
      openOnClick: false,
      autolink: true,
    }),
    TextAlign.configure({
      types: ['heading', 'paragraph'],
    }),
    TaskList,
    TaskItem.configure({
      nested: true,
    }),
    Table.configure({
      resizable: false,
    }),
    TableRow,
    TableHeader,
    TableCell,
    Placeholder.configure({
      placeholder: '在此编辑章节正文，支持表格、图片/音视频拖拽上传与点击公式就地编辑…',
    }),
    RichImage.configure({
      inline: true,
      allowBase64: true,
    }),
    RichVideo,
    RichAudio,
    RichMathInline.configure({
      onSelectMath: handleSelectMath,
    }),
    RichMathBlock.configure({
      onSelectMath: handleSelectMath,
    }),
    FrameworkEditSlot,
    FrameworkHiddenSlot,
    PreserveSnapshotAttributes,
  ],
  editorProps: {
    attributes: {
      class: 'editable-body tiptap-body',
      role: 'textbox',
      'aria-label': '章节正文',
      'aria-multiline': 'true',
    },
    handlePaste(_view, event) {
      const files = Array.from(event.clipboardData?.files ?? []).filter(isSupportedMediaFile)
      if (!files.length) return false
      event.preventDefault()
      for (const file of files) {
        void uploadAndInsertFile(file)
      }
      return true
    },
    handleDrop(_view, event) {
      const files = Array.from(event.dataTransfer?.files ?? []).filter(isSupportedMediaFile)
      if (!files.length) return false
      event.preventDefault()
      for (const file of files) {
        void uploadAndInsertFile(file)
      }
      return true
    },
    handleClick(_view, _pos, event) {
      const target = event.target as Element | null
      if (target?.closest('a')) {
        event.preventDefault()
      }
      if (!target?.closest('.rich-math-atom') && !formulaToolsRef.value?.isOpen) {
        formulaToolsRef.value?.clearSelectedAtom()
      }
      return false
    },
  },
  onCreate() {
    isHydrating = false
    lastEmittedHtml = html.value
    syncToolbarState()
  },
  onUpdate({ editor: ed }) {
    if (isHydrating) return
    const nextHtml = ed.getHTML()
    lastEmittedHtml = nextHtml
    html.value = nextHtml
    syncToolbarState()
  },
  onSelectionUpdate() {
    syncToolbarState()
  },
})

const currentBlockStyle = computed(() => {
  const ed = editor.value
  if (!ed) return 'p'
  for (const level of [1, 2, 3, 4] as const) {
    if (ed.isActive('heading', { level })) return `h${level}`
  }
  return 'p'
})

const isInTable = computed(() => !!editor.value?.isActive('table'))
const isImageSelected = computed(() => !!editor.value?.isActive('image'))
const activeImageWidth = computed(() => String(editor.value?.getAttributes('image').width || ''))

function onBlockStyleChange(val: string) {
  const ed = editor.value
  if (!ed) return
  if (val === 'p') {
    ed.chain().focus().setParagraph().run()
  } else if (val.startsWith('h')) {
    const level = Number(val.slice(1)) as 1 | 2 | 3 | 4
    ed.chain().focus().setHeading({ level }).run()
  }
}

function onCodeLangChange(lang: string) {
  codeLang.value = lang
  const ed = editor.value
  if (ed && ed.isActive('codeBlock')) {
    ed.chain().focus().updateAttributes('codeBlock', { language: lang === 'plaintext' ? null : lang }).run()
  }
}

function toggleCodeBlock() {
  const ed = editor.value
  if (!ed) return
  const lang = codeLang.value && codeLang.value !== 'plaintext' ? codeLang.value : null
  if (ed.isActive('codeBlock')) {
    ed.chain().focus().toggleCodeBlock().run()
  } else {
    if (lang) ed.chain().focus().setCodeBlock({ language: lang }).run()
    else ed.chain().focus().setCodeBlock().run()
  }
}

function insertTableWithSize(rows: number, cols: number) {
  editor.value?.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run()
  closePopovers()
}

function applyLink() {
  const ed = editor.value
  if (!ed) return
  const url = linkUrlInput.value.trim()
  if (!url) {
    ed.chain().focus().unsetLink().run()
  } else {
    ed.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
  }
  closePopovers()
}

function removeLink() {
  editor.value?.chain().focus().unsetLink().run()
  linkUrlInput.value = ''
  closePopovers()
}

function triggerFileInput(kind: 'image' | 'video' | 'audio') {
  closePopovers()
  if (kind === 'image') imageInputRef.value?.click()
  else if (kind === 'video') videoInputRef.value?.click()
  else audioInputRef.value?.click()
}

function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  for (const file of files) {
    void uploadAndInsertFile(file)
  }
}

function insertMediaByUrl() {
  const ed = editor.value
  const url = mediaUrlInput.value.trim()
  if (!ed || !url) return
  if (!/^(https?:\/\/|\/content\/)/i.test(url)) {
    showToast('请输入以 http://、https:// 或 /content/ 开头的媒体链接', 'error')
    return
  }
  const type = mediaUrlKind.value === 'video' ? 'richVideo' : 'richAudio'
  const title = url.split('/').pop()?.split('?')[0] || (mediaUrlKind.value === 'video' ? '外链视频' : '外链音频')
  ed.chain().focus().insertContent({ type, attrs: { src: url, title } }).run()
  mediaUrlInput.value = ''
  closePopovers()
}

function updateActiveImageAttrs(patch: Record<string, unknown>) {
  const ed = editor.value
  if (!ed) return
  const { selection, doc, tr } = ed.state
  const direct = doc.nodeAt(selection.from)
  if (direct && direct.type.name === 'image') {
    tr.setNodeMarkup(selection.from, undefined, { ...direct.attrs, ...patch })
    ed.view.dispatch(tr)
    return
  }
  ed.commands.updateAttributes('image', patch)
}

function setImageWidth(width: string | null) {
  updateActiveImageAttrs({ width })
}

function applyImageCaption() {
  const ed = editor.value
  if (!ed) return
  const caption = imageCaptionInput.value.trim()
  const currentAlt = String(ed.getAttributes('image').alt || '')
  updateActiveImageAttrs({
    caption: caption || null,
    alt: caption || currentAlt,
  })
}

function deleteSelectedImage() {
  editor.value?.chain().focus().deleteSelection().run()
}

function toggleFormulaPopover() {
  closePopovers()
  if (formulaToolsRef.value?.isOpen) {
    formulaToolsRef.value.cancel(true)
    return
  }
  const ed = editor.value
  if (ed) {
    savedMathRange = { from: ed.state.selection.from, to: ed.state.selection.to }
  }
  activeMathPayload = null
  formulaToolsRef.value?.begin()
}

function loadHtmlIntoEditor(raw: string) {
  const ed = editor.value
  if (!ed) return
  isHydrating = true
  ed.commands.setContent(preprocessRichHtml(raw), { emitUpdate: false })
  lastEmittedHtml = raw
  isHydrating = false
  syncToolbarState()
}

function onDocumentPointerDown(event: PointerEvent) {
  if (activePopover.value === 'none') return
  const target = event.target as Element | null
  if (target?.closest('.toolbar-popover-anchor, .toolbar-popover')) return
  closePopovers()
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})

watch(
  source,
  isSource => {
    closePopovers()
    if (isSource) {
      formulaToolsRef.value?.cancel(false)
    } else {
      void nextTick(() => loadHtmlIntoEditor(html.value))
    }
  },
  { flush: 'post' },
)

watch(
  html,
  next => {
    if (!source.value && editor.value && next !== lastEmittedHtml) {
      loadHtmlIntoEditor(next)
    }
  },
  { flush: 'post' },
)
</script>

<template>
  <div class="rich-editor-wrap">
    <div class="editor-toolbar tiptap-toolbar">
      <div v-if="!source && editor" class="toolbar-group" role="toolbar" aria-label="富文本格式">
        <!-- History -->
        <button
          type="button"
          class="toolbar-btn"
          title="撤销（Ctrl+Z）"
          aria-label="撤销"
          :disabled="!editor.can().undo()"
          @mousedown.prevent
          @click="editor.chain().focus().undo().run()"
        >
          <AppIcon name="undo" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          title="重做（Ctrl+Shift+Z）"
          aria-label="重做"
          :disabled="!editor.can().redo()"
          @mousedown.prevent
          @click="editor.chain().focus().redo().run()"
        >
          <AppIcon name="redo" :size="14" />
        </button>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Heading dropdown -->
        <div class="toolbar-select-wrap" style="width: 86px" title="段落与标题层级">
          <AppSelect
            :model-value="currentBlockStyle"
            aria-label="标题样式"
            size="sm"
            :options="blockStyleOptions"
            @update:model-value="onBlockStyleChange"
          />
        </div>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Inline marks -->
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('bold') }"
          title="加粗"
          aria-label="加粗"
          @mousedown.prevent
          @click="editor.chain().focus().toggleBold().run()"
        >
          <AppIcon name="bold" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('italic') }"
          title="斜体"
          aria-label="斜体"
          @mousedown.prevent
          @click="editor.chain().focus().toggleItalic().run()"
        >
          <AppIcon name="italic" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('underline') }"
          title="下划线"
          aria-label="下划线"
          @mousedown.prevent
          @click="editor.chain().focus().toggleUnderline().run()"
        >
          <AppIcon name="underline" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('strike') }"
          title="删除线"
          aria-label="删除线"
          @mousedown.prevent
          @click="editor.chain().focus().toggleStrike().run()"
        >
          <AppIcon name="strikethrough" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('code') }"
          title="行内代码"
          aria-label="行内代码"
          @mousedown.prevent
          @click="editor.chain().focus().toggleCode().run()"
        >
          <AppIcon name="code" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('highlight') }"
          title="高亮标记"
          aria-label="高亮"
          @mousedown.prevent
          @click="editor.chain().focus().toggleHighlight().run()"
        >
          <AppIcon name="highlighter" :size="14" />
        </button>

        <!-- Link popover -->
        <div class="toolbar-popover-anchor">
          <button
            type="button"
            class="toolbar-btn"
            :class="{ active: editor.isActive('link') || activePopover === 'link' }"
            title="插入或编辑链接"
            aria-label="链接"
            @mousedown.prevent
            @click="togglePopover('link')"
          >
            <AppIcon name="link" :size="14" />
          </button>
          <div v-if="activePopover === 'link'" class="toolbar-popover toolbar-link-popover" role="dialog" aria-label="编辑链接">
            <input
              v-model="linkUrlInput"
              type="url"
              class="toolbar-popover-input"
              placeholder="https:// 或 #锚点"
              @keydown.enter.prevent="applyLink"
            />
            <div class="toolbar-popover-actions">
              <button type="button" class="btn-primary btn-sm" @click="applyLink">应用</button>
              <button v-if="editor.isActive('link')" type="button" class="btn-ghost btn-sm" @click="removeLink">移除</button>
            </div>
          </div>
        </div>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Lists -->
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('bulletList') }"
          title="无序列表"
          aria-label="无序列表"
          @mousedown.prevent
          @click="editor.chain().focus().toggleBulletList().run()"
        >
          <AppIcon name="list" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('orderedList') }"
          title="有序列表"
          aria-label="有序列表"
          @mousedown.prevent
          @click="editor.chain().focus().toggleOrderedList().run()"
        >
          <AppIcon name="list-ordered" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('taskList') }"
          title="任务清单"
          aria-label="任务清单"
          @mousedown.prevent
          @click="editor.chain().focus().toggleTaskList().run()"
        >
          <AppIcon name="check-square" :size="14" />
        </button>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Blocks -->
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('blockquote') }"
          title="引用块"
          aria-label="引用"
          @mousedown.prevent
          @click="editor.chain().focus().toggleBlockquote().run()"
        >
          <AppIcon name="quote" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          :class="{ active: editor.isActive('codeBlock') }"
          title="代码块"
          aria-label="代码块"
          @mousedown.prevent
          @click="toggleCodeBlock"
        >
          <AppIcon name="terminal" :size="14" />
        </button>
        <button
          type="button"
          class="toolbar-btn"
          title="分割线"
          aria-label="分割线"
          @mousedown.prevent
          @click="editor.chain().focus().setHorizontalRule().run()"
        >
          <AppIcon name="minus" :size="14" />
        </button>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Table picker -->
        <div class="toolbar-popover-anchor">
          <button
            type="button"
            class="toolbar-btn"
            :class="{ active: isInTable || activePopover === 'table' }"
            title="插入表格"
            aria-label="表格"
            :aria-expanded="activePopover === 'table'"
            @mousedown.prevent
            @click="togglePopover('table')"
          >
            <AppIcon name="table" :size="14" />
          </button>
          <div v-if="activePopover === 'table'" class="toolbar-popover toolbar-table-popover" role="dialog" aria-label="插入表格">
            <div class="table-grid-header">
              <span>插入 {{ tableHoverRows }} × {{ tableHoverCols }} 表格</span>
              <button type="button" class="btn-ghost btn-sm" @click="insertTableWithSize(3, 3)">快捷 3×3</button>
            </div>
            <div class="table-grid-picker">
              <div v-for="r in 6" :key="r" class="table-grid-row">
                <button
                  v-for="c in 6"
                  :key="c"
                  type="button"
                  class="table-grid-cell"
                  :class="{ active: r <= tableHoverRows && c <= tableHoverCols }"
                  :aria-label="`插入 ${r} 行 ${c} 列表格`"
                  @mouseenter="tableHoverRows = r; tableHoverCols = c"
                  @click="insertTableWithSize(r, c)"
                />
              </div>
            </div>
          </div>
        </div>

        <!-- Media picker -->
        <div class="toolbar-popover-anchor">
          <button
            type="button"
            class="toolbar-btn"
            :class="{ active: activePopover === 'media' }"
            :disabled="uploading"
            title="插入图片、视频或音频"
            aria-label="插入媒体"
            :aria-expanded="activePopover === 'media'"
            @mousedown.prevent
            @click="togglePopover('media')"
          >
            <AppIcon name="image" :size="14" />
          </button>
          <div v-if="activePopover === 'media'" class="toolbar-popover toolbar-media-popover" role="dialog" aria-label="插入媒体">
            <div class="media-upload-grid">
              <button type="button" class="media-menu-btn" @click="triggerFileInput('image')">
                <AppIcon name="image" :size="14" />
                <span>上传图片</span>
              </button>
              <button type="button" class="media-menu-btn" @click="triggerFileInput('video')">
                <AppIcon name="video" :size="14" />
                <span>上传视频</span>
              </button>
              <button type="button" class="media-menu-btn" @click="triggerFileInput('audio')">
                <AppIcon name="music" :size="14" />
                <span>上传音频</span>
              </button>
            </div>
            <div class="media-url-section">
              <div class="media-url-tabs">
                <button
                  type="button"
                  class="media-tab-btn"
                  :class="{ active: mediaUrlKind === 'video' }"
                  @click="mediaUrlKind = 'video'"
                >
                  外链视频
                </button>
                <button
                  type="button"
                  class="media-tab-btn"
                  :class="{ active: mediaUrlKind === 'audio' }"
                  @click="mediaUrlKind = 'audio'"
                >
                  外链音频
                </button>
              </div>
              <div class="media-url-row">
                <input
                  v-model="mediaUrlInput"
                  type="url"
                  class="toolbar-popover-input"
                  :placeholder="mediaUrlKind === 'video' ? '输入视频 URL（.mp4/.webm）' : '输入音频 URL（.mp3/.wav）'"
                  @keydown.enter.prevent="insertMediaByUrl"
                />
                <button type="button" class="btn-primary btn-sm" :disabled="!mediaUrlInput.trim()" @click="insertMediaByUrl">
                  插入
                </button>
              </div>
            </div>
          </div>
        </div>

        <span class="toolbar-divider" aria-hidden="true" />

        <!-- Formula -->
        <button
          type="button"
          class="toolbar-btn toolbar-formula-btn"
          :class="{ active: formulaToolsRef?.isOpen }"
          title="插入或编辑公式（Ctrl+M / Alt+M）"
          aria-label="插入公式"
          :aria-expanded="!!formulaToolsRef?.isOpen"
          @mousedown.prevent
          @click="toggleFormulaPopover"
        >
          <span class="toolbar-formula-symbol" aria-hidden="true">ƒ</span>
          <span>插入公式</span>
        </button>
      </div>
      <span v-else style="font-size: 12px; color: var(--muted)">HTML 源码模式</span>

      <div class="manage-actions" style="gap: 8px">
        <div v-if="!source" style="width: 112px" title="设置当前代码块语言，或指定新插入代码块的语言">
          <AppSelect
            :model-value="codeLang"
            aria-label="代码块语言"
            size="sm"
            :options="CODE_LANGUAGE_OPTIONS"
            @update:model-value="onCodeLangChange"
          />
        </div>
        <label class="source-toggle">
          <input v-model="source" type="checkbox" />
          <span>编辑 HTML 源码</span>
        </label>
      </div>
    </div>

    <!-- Contextual Table Bar -->
    <div v-if="!source && editor && isInTable" class="editor-context-bar" role="toolbar" aria-label="表格编辑操作">
      <span class="context-bar-tag">表格</span>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().addRowBefore().run()">上方插行</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().addRowAfter().run()">下方插行</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().addColumnBefore().run()">左侧插列</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().addColumnAfter().run()">右侧插列</button>
      <span class="toolbar-divider" aria-hidden="true" />
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().deleteRow().run()">删除行</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().deleteColumn().run()">删除列</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().toggleHeaderRow().run()">切换表头</button>
      <button type="button" class="context-bar-btn" @mousedown.prevent @click="editor.chain().focus().mergeOrSplit().run()">合并/拆分</button>
      <button type="button" class="context-bar-btn danger" @mousedown.prevent @click="editor.chain().focus().deleteTable().run()">删除表格</button>
    </div>

    <!-- Contextual Image Bar -->
    <div v-if="!source && editor && isImageSelected" class="editor-context-bar" role="toolbar" aria-label="图片设置">
      <span class="context-bar-tag">图片</span>
      <button type="button" class="context-bar-btn" :class="{ active: activeImageWidth === '50%' }" @mousedown.prevent @click="setImageWidth('50%')">50%</button>
      <button type="button" class="context-bar-btn" :class="{ active: activeImageWidth === '75%' }" @mousedown.prevent @click="setImageWidth('75%')">75%</button>
      <button type="button" class="context-bar-btn" :class="{ active: activeImageWidth === '100%' }" @mousedown.prevent @click="setImageWidth('100%')">100%</button>
      <button type="button" class="context-bar-btn" :class="{ active: !activeImageWidth }" @mousedown.prevent @click="setImageWidth(null)">原宽</button>
      <span class="toolbar-divider" aria-hidden="true" />
      <input
        v-model="imageCaptionInput"
        type="text"
        class="context-bar-input"
        placeholder="编辑图片说明 / 图注…"
        aria-label="图片图注"
        @input="applyImageCaption"
        @keydown.enter.prevent="applyImageCaption"
        @blur="applyImageCaption"
      />
      <button type="button" class="context-bar-btn danger" @mousedown.prevent @click="deleteSelectedImage">移除</button>
    </div>

    <!-- Hidden file inputs -->
    <input
      ref="imageInputRef"
      type="file"
      accept=".png,.jpg,.jpeg,.gif,.webp,.svg,image/*"
      style="display: none"
      aria-label="选择图片文件"
      @change="onFileSelected"
    />
    <input
      ref="videoInputRef"
      type="file"
      accept=".mp4,.webm,.mov,video/*"
      style="display: none"
      aria-label="选择视频文件"
      @change="onFileSelected"
    />
    <input
      ref="audioInputRef"
      type="file"
      accept=".mp3,.wav,.ogg,.m4a,audio/*"
      style="display: none"
      aria-label="选择音频文件"
      @change="onFileSelected"
    />

    <FormulaTools
      ref="formulaToolsRef"
      :html-source="source"
      :rich-math="!source"
      floating
      :hide-trigger="!source"
      :on-rich-math-apply="handleRichMathApply"
      :on-rich-math-cancel="handleRichMathCancel"
    >
      <label v-if="source" style="display: grid; gap: 6px; margin-top: 8px">
        <span class="settings-label">章节正文（HTML）</span>
        <textarea v-model="html" class="editor-textarea" style="border-radius: 8px" rows="12" />
      </label>
      <EditorContent v-else-if="editor" :editor="editor" class="tiptap-editor-host" />
    </FormulaTools>
  </div>
</template>
