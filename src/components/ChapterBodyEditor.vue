<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import { NodeSelection, TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Highlight from '@tiptap/extension-highlight'
import Link from '@tiptap/extension-link'
import TextAlign from '@tiptap/extension-text-align'
import TaskList from '@tiptap/extension-task-list'
import TaskItem from '@tiptap/extension-task-item'
import TableRow from '@tiptap/extension-table-row'
import TableHeader from '@tiptap/extension-table-header'
import TableCell from '@tiptap/extension-table-cell'
import Placeholder from '@tiptap/extension-placeholder'
import { CODE_LANGUAGE_OPTIONS } from '../lib/codeHighlight'
import {
  CALLOUT_META_LIST,
  FrameworkEditSlot,
  FrameworkHiddenSlot,
  PreserveSnapshotAttributes,
  RichAudio,
  RichCallout,
  RichDetails,
  RichDetailsBody,
  RichDetailsSummary,
  RichDocument,
  RichImage,
  RichMathBlock,
  RichMathInline,
  RichMermaid,
  RichDrawio,
  RichTable,
  RichVideo,
  buildResizeTableTransaction,
  findEnclosingNode,
  getTableDimensions,
  normalizeCalloutType,
  preprocessRichHtml,
  sanitizePastedStructureHtml,
  type CalloutType,
  type RichMathSelectPayload,
} from '../lib/tiptapExtensions'
import { DEFAULT_MERMAID_CODE } from '../lib/mermaid'
import {
  captureEditorAnchor,
  findAnchorElement,
  resolveAnchorScrollTop,
  setScrollTop,
  stabilizeScrollAnchor,
  type ViewportAnchor,
} from '../lib/viewportAnchor'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import FormulaTools from './FormulaTools.vue'
import EditorSlashMenu, { type SlashCommandItem } from './EditorSlashMenu.vue'
import EditorBubbleMenu from './EditorBubbleMenu.vue'
import AppIcon from './AppIcon.vue'
import MediaInsertPopover from './MediaInsertPopover.vue'
import DrawioEditorModal from './DrawioEditorModal.vue'
import type { SavedDiagramResult } from '../lib/drawioApi'
import { uploadSourceMediaFile } from '../lib/mediaApi'
import type { HostedMediaAsset } from '../types/library'
import AppSelect from './AppSelect.vue'

const props = defineProps<{
  sourceId?: string
}>()

const html = defineModel<string>({ required: true })
const { showToast } = useToast()
const { confirm } = useConfirm()

const source = ref(false)
const formulaToolsRef = ref<InstanceType<typeof FormulaTools>>()
const codeLang = ref('python')
const uploading = ref(false)

// Popover states
const activePopover = ref<'none' | 'list' | 'table' | 'media' | 'link' | 'insert'>('none')
const tableHoverRows = ref(3)
const tableHoverCols = ref(3)
const mediaUrlInput = ref('')
const mediaUrlKind = ref<'video' | 'audio'>('video')
const linkUrlInput = ref('')

// Slash command menu state
const slashMenuRef = ref<InstanceType<typeof EditorSlashMenu>>()
const slashState = ref<{
  open: boolean
  query: string
  from: number
  to: number
  anchorX: number
  anchorY: number
  anchorBottom: number
  selectedIndex: number
}>({
  open: false,
  query: '',
  from: 0,
  to: 0,
  anchorX: 0,
  anchorY: 0,
  anchorBottom: 0,
  selectedIndex: 0,
})

// Selection floating bubble menu state
const bubbleState = ref<{
  open: boolean
  anchorX: number
  anchorTop: number
  anchorBottom: number
}>({
  open: false,
  anchorX: 0,
  anchorTop: 0,
  anchorBottom: 0,
})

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

function closeSlashMenu() {
  if (slashState.value.open) {
    slashState.value.open = false
  }
}

function closeBubbleMenu() {
  if (bubbleState.value.open) {
    bubbleState.value.open = false
  }
}

function togglePopover(kind: 'list' | 'table' | 'media' | 'link' | 'insert') {
  closeSlashMenu()
  if (activePopover.value === kind) {
    activePopover.value = 'none'
    return
  }
  if (kind === 'link' && editor.value) {
    linkUrlInput.value = String(editor.value.getAttributes('link').href || '')
  }
  if (kind === 'table') {
    const ed = editor.value
    const enclosingTable = ed ? findEnclosingNode(ed.state, 'table') : null
    if (enclosingTable) {
      const dims = getTableDimensions(enclosingTable.node)
      tableHoverRows.value = Math.min(6, Math.max(1, dims.rows))
      tableHoverCols.value = Math.min(6, Math.max(1, dims.cols))
    } else {
      tableHoverRows.value = 3
      tableHoverCols.value = 3
    }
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
  uploading.value = true
  try {
    const asset = await uploadSourceMediaFile(sid, file)
    insertMediaAsset(asset)
    showToast(`已插入${asset.kind === 'image' ? '图片' : asset.kind === 'video' ? '视频' : '音频'}`, 'success')
  } catch (err) {
    showToast(err instanceof Error ? err.message : '媒体上传失败', 'error')
  } finally {
    uploading.value = false
  }
}

function insertMediaAsset(asset: HostedMediaAsset) {
  const ed = editor.value
  if (!ed || !asset.url) return
  if (ed.state.selection instanceof NodeSelection) {
    ed.commands.setTextSelection(ed.state.selection.to)
  }
  if (asset.kind === 'image') {
    ed.chain().focus().setImage({ src: asset.url, alt: asset.name }).run()
  } else if (asset.kind === 'video') {
    ed.chain().focus().insertContent({
      type: 'richVideo',
      attrs: {
        src: asset.url,
        type: asset.mime || '',
        title: asset.name,
        poster: asset.posterUrl || null,
      },
    }).run()
  } else if (asset.kind === 'audio') {
    ed.chain().focus().insertContent({ type: 'richAudio', attrs: { src: asset.url, type: asset.mime || '', title: asset.name } }).run()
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
  updateSlashMenu(ed)
  updateBubbleMenu(ed)
}

function updateSlashMenu(ed: NonNullable<typeof editor.value>) {
  if (source.value || formulaToolsRef.value?.isOpen) {
    closeSlashMenu()
    return
  }
  const { selection } = ed.state
  if (!selection.empty || !(selection instanceof TextSelection)) {
    closeSlashMenu()
    return
  }
  const { $from } = selection
  if (!$from.parent.isTextblock || ed.isActive('codeBlock')) {
    closeSlashMenu()
    return
  }
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
  const match = /(?:^|\s)\/([^\s/]*)$/.exec(textBefore)
  if (!match) {
    closeSlashMenu()
    return
  }
  const query = match[1] ?? ''
  const slashLen = query.length + 1
  const from = selection.from - slashLen
  const to = selection.from
  try {
    const coords = ed.view.coordsAtPos(selection.from)
    const prevQuery = slashState.value.query
    slashState.value = {
      open: true,
      query,
      from,
      to,
      anchorX: coords.left,
      anchorY: coords.top,
      anchorBottom: coords.bottom,
      selectedIndex: prevQuery === query ? slashState.value.selectedIndex : 0,
    }
  } catch {
    closeSlashMenu()
  }
}

function updateBubbleMenu(ed: NonNullable<typeof editor.value>) {
  if (source.value || slashState.value.open || formulaToolsRef.value?.isOpen) {
    closeBubbleMenu()
    return
  }
  const { selection } = ed.state
  if (
    selection.empty ||
    !(selection instanceof TextSelection) ||
    ed.isActive('codeBlock') ||
    ed.isActive('image')
  ) {
    closeBubbleMenu()
    return
  }
  const selectedText = ed.state.doc.textBetween(selection.from, selection.to, ' ').trim()
  if (!selectedText) {
    closeBubbleMenu()
    return
  }
  try {
    let rect: { left: number; right: number; top: number; bottom: number } | null = null
    const domSel = window.getSelection()
    if (domSel && domSel.rangeCount > 0 && !domSel.isCollapsed) {
      const r = domSel.getRangeAt(0).getBoundingClientRect()
      if (r.width > 0 || r.height > 0) rect = r
    }
    if (!rect) {
      const start = ed.view.coordsAtPos(selection.from)
      const end = ed.view.coordsAtPos(selection.to)
      rect = {
        left: Math.min(start.left, end.left),
        right: Math.max(start.right, end.right),
        top: Math.min(start.top, end.top),
        bottom: Math.max(start.bottom, end.bottom),
      }
    }
    bubbleState.value = {
      open: true,
      anchorX: (rect.left + rect.right) / 2,
      anchorTop: rect.top,
      anchorBottom: rect.bottom,
    }
  } catch {
    closeBubbleMenu()
  }
}

function insertCallout(calloutType: CalloutType) {
  closePopovers()
  const ed = editor.value
  if (!ed) return
  const enclosing = findEnclosingNode(ed.state, 'richCallout')
  if (enclosing) {
    const currentType = normalizeCalloutType(enclosing.node.attrs.calloutType)
    if (currentType !== calloutType) {
      const tr = ed.state.tr.setNodeMarkup(enclosing.pos, undefined, {
        ...enclosing.node.attrs,
        calloutType,
      })
      ed.view.dispatch(tr)
    }
    ed.commands.focus()
    return
  }
  ed.chain()
    .focus()
    .insertContent({
      type: 'richCallout',
      attrs: { calloutType },
      content: [{ type: 'paragraph' }],
    })
    .run()
}

function insertDetails() {
  closePopovers()
  const ed = editor.value
  if (!ed) return
  if (findEnclosingNode(ed.state, 'richDetails')) {
    showToast('当前已在折叠块内，不支持嵌套折叠块', 'info')
    ed.commands.focus()
    return
  }
  ed.chain()
    .focus()
    .insertContent({
      type: 'richDetails',
      attrs: { open: true },
      content: [
        { type: 'richDetailsSummary', content: [{ type: 'text', text: '点击展开解答或推导' }] },
        { type: 'richDetailsBody', content: [{ type: 'paragraph', content: [{ type: 'text', text: '在此输入详细推导步骤…' }] }] },
      ],
    })
    .run()
}

const drawioModalOpen = ref(false)
const drawioEditPos = ref<number | null>(null)
const drawioInitialTitle = ref('系统架构图')
const drawioInitialDiagramId = ref('')
const drawioInitialUrl = ref('')

function openDrawioEditor(existing?: { pos: number; attrs: Record<string, unknown> }) {
  closePopovers()
  if (existing && typeof existing.pos === 'number' && existing.pos >= 0) {
    drawioEditPos.value = existing.pos
    drawioInitialTitle.value = String(existing.attrs.title || '系统架构图')
    drawioInitialDiagramId.value = String(existing.attrs.diagramId || '')
    drawioInitialUrl.value = String(existing.attrs.src || '')
  } else {
    drawioEditPos.value = null
    drawioInitialTitle.value = '系统架构图'
    drawioInitialDiagramId.value = ''
    drawioInitialUrl.value = ''
  }
  drawioModalOpen.value = true
}

function handleDrawioSaved(result: SavedDiagramResult) {
  const ed = editor.value
  if (!ed) return
  const nextAttrs = {
    diagramId: result.diagramId,
    title: result.title,
    src: result.drawioUrl,
    needsRender: result.needsClientRender,
    svg: result.svgUrl,
    pages: result.pages,
    pageSvgs: result.pageSvgs.join(','),
    pageNames: result.pageNames.join('|'),
    pageIds: result.pageIds.join('|'),
  }
  if (drawioEditPos.value !== null && drawioEditPos.value >= 0) {
    const pos = drawioEditPos.value
    const node = ed.state.doc.nodeAt(pos)
    if (node && node.type.name === 'richDrawio') {
      const tr = ed.state.tr.setNodeMarkup(pos, undefined, nextAttrs)
      ed.view.dispatch(tr)
      showToast('已更新 draw.io 架构图', 'success')
      return
    }
  }
  ed.chain()
    .focus()
    .insertContent([
      { type: 'richDrawio', attrs: nextAttrs },
      { type: 'paragraph' },
    ])
    .run()
  showToast('已插入 draw.io 架构图', 'success')
}

function onKomaEditDrawio(event: Event) {
  const detail = (event as CustomEvent<{ pos: number; attrs: Record<string, unknown> }>).detail
  if (detail) openDrawioEditor(detail)
}

function insertMermaid(code = DEFAULT_MERMAID_CODE) {
  closePopovers()
  const ed = editor.value
  if (!ed) return
  ed.chain()
    .focus()
    .insertContent({
      type: 'richMermaid',
      attrs: { code },
    })
    .run()
}

function executeSlashCommand(item: SlashCommandItem) {
  const ed = editor.value
  if (!ed) return
  const { from, to } = slashState.value
  closeSlashMenu()
  ed.chain().focus().deleteRange({ from, to }).run()

  switch (item.id) {
    case 'h1':
      ed.chain().focus().setHeading({ level: 1 }).run()
      break
    case 'h2':
      ed.chain().focus().setHeading({ level: 2 }).run()
      break
    case 'h3':
      ed.chain().focus().setHeading({ level: 3 }).run()
      break
    case 'bulletList':
      ed.chain().focus().toggleBulletList().run()
      break
    case 'orderedList':
      ed.chain().focus().toggleOrderedList().run()
      break
    case 'taskList':
      ed.chain().focus().toggleTaskList().run()
      break
    case 'blockquote':
      ed.chain().focus().toggleBlockquote().run()
      break
    case 'codeBlock':
      toggleCodeBlock()
      break
    case 'hr':
      ed.chain().focus().setHorizontalRule().run()
      break
    case 'callout-theorem':
      insertCallout('theorem')
      break
    case 'callout-proof':
      insertCallout('proof')
      break
    case 'callout-tip':
      insertCallout('tip')
      break
    case 'callout-note':
      insertCallout('note')
      break
    case 'callout-warning':
      insertCallout('warning')
      break
    case 'details':
      insertDetails()
      break
    case 'mermaid':
      insertMermaid()
      break
    case 'math':
      toggleFormulaPopover()
      break
    case 'table':
      if (findEnclosingNode(ed.state, 'table')) {
        showToast('当前已在表格内，不支持嵌套表格；可在工具栏表格按钮中调整尺寸', 'info')
        ed.commands.focus()
      } else {
        void insertTableWithSize(3, 3)
      }
      break
    case 'image':
      triggerFileInput('image')
      break
    case 'video':
      triggerFileInput('video')
      break
    case 'audio':
      triggerFileInput('audio')
      break
  }
}

const editor = useEditor({
  content: preprocessRichHtml(html.value),
  extensions: [
    StarterKit.configure({
      document: false,
      link: false,
      underline: false,
      heading: { levels: [1, 2, 3, 4] },
    }),
    RichDocument,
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
    RichTable.configure({
      resizable: false,
    }),
    TableRow,
    TableHeader,
    TableCell,
    Placeholder.configure({
      placeholder: '在此编辑章节正文，输入 / 快速插入提示框、折叠块、Mermaid 图表、表格或公式…',
    }),
    RichImage.configure({
      inline: true,
      allowBase64: true,
    }),
    RichVideo,
    RichAudio,
    RichCallout,
    RichDetailsSummary,
    RichDetailsBody,
    RichDetails,
    RichMermaid,
    RichDrawio,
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
    handleKeyDown(_view, event) {
      if (slashState.value.open) {
        const items = slashMenuRef.value?.getFilteredItems() ?? []
        if (event.key === 'Escape') {
          event.preventDefault()
          closeSlashMenu()
          return true
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          if (items.length) {
            slashState.value.selectedIndex = (slashState.value.selectedIndex + 1) % items.length
          }
          return true
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          if (items.length) {
            slashState.value.selectedIndex = (slashState.value.selectedIndex - 1 + items.length) % items.length
          }
          return true
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          const picked = items[slashState.value.selectedIndex] ?? items[0]
          if (picked) {
            executeSlashCommand(picked)
          } else {
            closeSlashMenu()
          }
          return true
        }
      }
      return false
    },
    transformPastedHTML(rawHtml) {
      return sanitizePastedStructureHtml(rawHtml)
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

let cancelAnchorStabilize: (() => void) | undefined

function scrollToAnchor(anchor: ViewportAnchor) {
  const ed = editor.value
  if (!ed) return
  cancelAnchorStabilize?.()
  const dom = ed.view.dom as HTMLElement
  const stage = dom.closest<HTMLElement>('.center-stage')
  const applyScroll = () => resolveAnchorScrollTop(dom, stage, anchor, 112)
  cancelAnchorStabilize = stabilizeScrollAnchor(stage, dom, applyScroll, 600)

  const found = findAnchorElement(dom, anchor)
  if (found) {
    try {
      const pos = ed.view.posAtDOM(found.el, 0)
      const safePos = Math.max(0, Math.min(pos, ed.state.doc.content.size))
      const tr = ed.state.tr.setSelection(TextSelection.near(ed.state.doc.resolve(safePos)))
      ed.view.dispatch(tr)
      focusWithoutScroll(ed)
    } catch {
      /* ignore detached DOM */
    }
  }
}

function captureViewportAnchor(framework?: string): ViewportAnchor {
  const dom = editor.value?.view.dom as HTMLElement | undefined
  const stage = dom?.closest<HTMLElement>('.center-stage') ?? null
  return captureEditorAnchor(dom, stage, framework)
}

onBeforeUnmount(() => {
  cancelAnchorStabilize?.()
})

defineExpose({ scrollToAnchor, captureViewportAnchor })

const currentBlockStyle = computed(() => {
  const ed = editor.value
  if (!ed) return 'p'
  for (const level of [1, 2, 3, 4] as const) {
    if (ed.isActive('heading', { level })) return `h${level}`
  }
  return 'p'
})

const isInTable = computed(() => !!editor.value?.isActive('table'))
const isInCodeBlock = computed(() => !!editor.value?.isActive('codeBlock'))
const isInList = computed(() => {
  const ed = editor.value
  if (!ed) return false
  return ed.isActive('bulletList') || ed.isActive('orderedList') || ed.isActive('taskList')
})
const activeListIcon = computed<'list' | 'list-ordered' | 'check-square'>(() => {
  const ed = editor.value
  if (!ed) return 'list'
  if (ed.isActive('orderedList')) return 'list-ordered'
  if (ed.isActive('taskList')) return 'check-square'
  return 'list'
})
const activeTableSize = computed<{ rows: number; cols: number } | null>(() => {
  const ed = editor.value
  if (!ed) return null
  const enclosing = findEnclosingNode(ed.state, 'table')
  return enclosing ? getTableDimensions(enclosing.node) : null
})
const isImageSelected = computed(() => !!editor.value?.isActive('image'))
const activeImageWidth = computed(() => String(editor.value?.getAttributes('image').width || ''))
const activeCalloutType = computed<CalloutType | null>(() => {
  const ed = editor.value
  if (!ed) return null
  const enclosing = findEnclosingNode(ed.state, 'richCallout')
  return enclosing ? normalizeCalloutType(enclosing.node.attrs.calloutType) : null
})
const isInDetails = computed(() => {
  const ed = editor.value
  if (!ed) return false
  return !!findEnclosingNode(ed.state, 'richDetails')
})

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

function deleteCodeBlock() {
  const ed = editor.value
  if (!ed) return
  ed.chain().focus().deleteNode('codeBlock').run()
}

function toggleListType(kind: 'bullet' | 'ordered' | 'task') {
  closePopovers()
  const ed = editor.value
  if (!ed) return
  if (kind === 'bullet') ed.chain().focus().toggleBulletList().run()
  else if (kind === 'ordered') ed.chain().focus().toggleOrderedList().run()
  else ed.chain().focus().toggleTaskList().run()
}

function insertHorizontalRule() {
  closePopovers()
  editor.value?.chain().focus().setHorizontalRule().run()
}

async function insertTableWithSize(rows: number, cols: number) {
  const ed = editor.value
  if (!ed) return
  closePopovers()

  const enclosingTable = findEnclosingNode(ed.state, 'table')
  if (enclosingTable) {
    const { rows: curRows, cols: curCols } = getTableDimensions(enclosingTable.node)
    if (rows === curRows && cols === curCols) {
      ed.commands.focus()
      return
    }
    if (rows < curRows || cols < curCols) {
      const ok = await confirm({
        title: '调整表格尺寸',
        message: `将表格从 ${curRows}×${curCols} 调整为 ${rows}×${cols} 会裁剪掉末尾多余的行/列及其内容，确定继续吗？`,
        confirmText: '确定裁剪',
        cancelText: '取消',
        danger: true,
      })
      if (!ok) {
        ed.commands.focus()
        return
      }
      const latestTable = findEnclosingNode(ed.state, 'table')
      if (!latestTable) return
      const tr = buildResizeTableTransaction(ed.state, latestTable.pos, rows, cols)
      if (tr) {
        ed.view.dispatch(tr)
      }
      ed.commands.focus()
      return
    }
    const tr = buildResizeTableTransaction(ed.state, enclosingTable.pos, rows, cols)
    if (tr) {
      ed.view.dispatch(tr)
    }
    ed.commands.focus()
    return
  }

  ed.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run()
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
  if (ed.state.selection instanceof NodeSelection) {
    ed.commands.setTextSelection(ed.state.selection.to)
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
    const pos = selection.from
    tr.setNodeMarkup(pos, undefined, { ...direct.attrs, ...patch })
    tr.setSelection(NodeSelection.create(tr.doc, pos))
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
  closeSlashMenu()
  closeBubbleMenu()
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
  const target = event.target as Element | null
  if (activePopover.value !== 'none' && !target?.closest('.toolbar-popover-anchor, .toolbar-popover')) {
    closePopovers()
  }
  if (slashState.value.open && !target?.closest('.slash-menu-popover, .tiptap-body')) {
    closeSlashMenu()
  }
  if (bubbleState.value.open && !target?.closest('.editor-bubble-menu, .tiptap-body')) {
    closeBubbleMenu()
  }
}

function onViewportChange() {
  const ed = editor.value
  if (!ed) return
  if (slashState.value.open) updateSlashMenu(ed)
  if (bubbleState.value.open) updateBubbleMenu(ed)
}

onMounted(() => {
  document.addEventListener('pointerdown', onDocumentPointerDown, true)
  window.addEventListener('resize', onViewportChange, { passive: true })
  window.addEventListener('scroll', onViewportChange, { passive: true, capture: true })
  document.addEventListener('koma-edit-drawio', onKomaEditDrawio)
})

onBeforeUnmount(() => {
  document.removeEventListener('koma-edit-drawio', onKomaEditDrawio)
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  window.removeEventListener('resize', onViewportChange)
  window.removeEventListener('scroll', onViewportChange, true)
})

watch(
  source,
  isSource => {
    closePopovers()
    closeSlashMenu()
    closeBubbleMenu()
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
    <div class="tiptap-toolbar-sticky">
      <div class="tiptap-toolbar-dock">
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
          <div class="toolbar-select-wrap" title="段落与标题层级">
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

          <!-- Blocks & Lists -->
          <div class="toolbar-popover-anchor">
            <button
              type="button"
              class="toolbar-btn toolbar-dropdown-btn"
              :class="{ active: isInList || activePopover === 'list' }"
              title="无序 / 有序 / 任务列表"
              aria-label="列表"
              :aria-expanded="activePopover === 'list'"
              @mousedown.prevent
              @click="togglePopover('list')"
            >
              <AppIcon :name="activeListIcon" :size="14" />
              <AppIcon name="chevron-down" :size="11" class="toolbar-chevron" />
            </button>
            <div v-if="activePopover === 'list'" class="toolbar-popover toolbar-list-popover" role="menu" aria-label="列表样式">
              <button
                type="button"
                role="menuitem"
                class="toolbar-menu-item"
                :class="{ active: editor.isActive('bulletList') }"
                @mousedown.prevent
                @click="toggleListType('bullet')"
              >
                <AppIcon name="list" :size="14" />
                <span>无序列表</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="toolbar-menu-item"
                :class="{ active: editor.isActive('orderedList') }"
                @mousedown.prevent
                @click="toggleListType('ordered')"
              >
                <AppIcon name="list-ordered" :size="14" />
                <span>有序列表</span>
              </button>
              <button
                type="button"
                role="menuitem"
                class="toolbar-menu-item"
                :class="{ active: editor.isActive('taskList') }"
                @mousedown.prevent
                @click="toggleListType('task')"
              >
                <AppIcon name="check-square" :size="14" />
                <span>任务清单</span>
              </button>
            </div>
          </div>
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
            <div v-if="activePopover === 'table'" class="toolbar-popover toolbar-table-popover" role="dialog" :aria-label="isInTable ? '调整表格尺寸' : '插入表格'">
              <div class="table-grid-header">
                <span v-if="activeTableSize">
                  调整为 {{ tableHoverRows }} × {{ tableHoverCols }}（当前 {{ activeTableSize.rows }}×{{ activeTableSize.cols }}）
                </span>
                <span v-else>插入 {{ tableHoverRows }} × {{ tableHoverCols }} 表格</span>
                <button v-if="!isInTable" type="button" class="btn-ghost btn-sm" @click="insertTableWithSize(3, 3)">快捷 3×3</button>
              </div>
              <div class="table-grid-picker">
                <div v-for="r in 6" :key="r" class="table-grid-row">
                  <button
                    v-for="c in 6"
                    :key="c"
                    type="button"
                    class="table-grid-cell"
                    :class="{ active: r <= tableHoverRows && c <= tableHoverCols }"
                    :aria-label="isInTable ? `调整为 ${r} 行 ${c} 列表格` : `插入 ${r} 行 ${c} 列表格`"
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
            <MediaInsertPopover
              v-if="activePopover === 'media'"
              mode="source"
              :source-id="sourceId"
              :disabled="uploading"
              @insert="insertMediaAsset"
              @insert-drawio="openDrawioEditor()"
              @close="closePopovers"
            />
          </div>

          <!-- Insert learning blocks, Mermaid & divider dropdown -->
          <div class="toolbar-popover-anchor">
            <button
              type="button"
              class="toolbar-btn toolbar-insert-btn"
              :class="{ active: activePopover === 'insert' }"
              title="插入提示框、折叠块、Mermaid 图表或分割线"
              aria-label="插入结构块"
              :aria-expanded="activePopover === 'insert'"
              @mousedown.prevent
              @click="togglePopover('insert')"
            >
              <AppIcon name="plus" :size="13" />
              <span>插入</span>
              <AppIcon name="chevron-down" :size="11" class="toolbar-chevron" />
            </button>
            <div v-if="activePopover === 'insert'" class="toolbar-popover toolbar-insert-popover" role="dialog" aria-label="插入学习结构块">
              <div class="insert-section-title">
                {{ activeCalloutType ? '提示框 Callout（切换当前类型）' : '提示框 Callout' }}
              </div>
              <div class="insert-callout-grid">
                <button
                  v-for="item in CALLOUT_META_LIST"
                  :key="item.type"
                  type="button"
                  class="insert-callout-btn"
                  :class="{ active: activeCalloutType === item.type }"
                  :data-callout="item.type"
                  @mousedown.prevent
                  @click="insertCallout(item.type)"
                >
                  <span class="insert-callout-glyph" aria-hidden="true">{{ item.glyph }}</span>
                  <span>{{ item.label }}</span>
                </button>
              </div>
              <div class="insert-section-title">结构与图表</div>
              <div class="insert-block-list">
                <button type="button" class="insert-block-btn" @mousedown.prevent @click="insertDetails()">
                  <span class="insert-block-glyph" aria-hidden="true">▾</span>
                  <span class="insert-block-meta">
                    <strong>折叠块（Toggle）</strong>
                    <span>适合习题解答、长公式推导</span>
                  </span>
                </button>
                <button type="button" class="insert-block-btn" @mousedown.prevent @click="insertMermaid()">
                  <span class="insert-block-glyph" aria-hidden="true">◇</span>
                  <span class="insert-block-meta">
                    <strong>Mermaid 图表</strong>
                    <span>流程图 / 时序图 / 类图 / 状态图</span>
                  </span>
                </button>
                <button type="button" class="insert-block-btn" data-insert-drawio-menu="1" @mousedown.prevent @click="openDrawioEditor()">
                  <span class="insert-block-glyph" aria-hidden="true">◫</span>
                  <span class="insert-block-meta">
                    <strong>架构图（draw.io）</strong>
                    <span>离线完整版矢量架构图 / 多页下钻</span>
                  </span>
                </button>
                <button type="button" class="insert-block-btn" @mousedown.prevent @click="insertHorizontalRule()">
                  <span class="insert-block-glyph" aria-hidden="true">—</span>
                  <span class="insert-block-meta">
                    <strong>分割线</strong>
                    <span>插入章节内容分隔横线</span>
                  </span>
                </button>
              </div>
            </div>
          </div>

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
            <span>公式</span>
          </button>
        </div>
        <div v-else class="toolbar-source-badge">
          <AppIcon name="code" :size="13" />
          <span>HTML 源码模式</span>
        </div>

        <div class="toolbar-right-group">
          <button
            type="button"
            class="toolbar-btn toolbar-source-btn"
            :class="{ active: source }"
            :aria-pressed="source"
            title="切换编辑 HTML 源码"
            aria-label="编辑 HTML 源码"
            @mousedown.prevent
            @click="source = !source"
          >
            <AppIcon name="code" :size="13" />
            <span>HTML</span>
          </button>
        </div>
      </div>
      </div>

      <!-- Contextual Code Block Bar -->
      <div v-if="!source && editor && isInCodeBlock" class="editor-context-bar" role="toolbar" aria-label="代码块设置">
        <span class="context-bar-tag">代码块</span>
        <span class="context-bar-label">代码语言</span>
        <div class="context-bar-select" title="设置当前代码块语言">
          <AppSelect
            :model-value="codeLang"
            aria-label="代码块语言"
            size="sm"
            :options="CODE_LANGUAGE_OPTIONS"
            @update:model-value="onCodeLangChange"
          />
        </div>
        <span class="toolbar-divider" aria-hidden="true" />
        <button type="button" class="context-bar-btn danger" @mousedown.prevent @click="deleteCodeBlock">删除代码块</button>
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

    <EditorSlashMenu
      ref="slashMenuRef"
      :open="slashState.open"
      :query="slashState.query"
      :anchor-x="slashState.anchorX"
      :anchor-y="slashState.anchorY"
      :anchor-bottom="slashState.anchorBottom"
      :selected-index="slashState.selectedIndex"
      :active-callout-type="activeCalloutType"
      :in-details="isInDetails"
      :in-table="isInTable"
      @hover="idx => (slashState.selectedIndex = idx)"
      @select="executeSlashCommand"
    />

    <EditorBubbleMenu
      :open="bubbleState.open"
      :editor="editor"
      :anchor-x="bubbleState.anchorX"
      :anchor-top="bubbleState.anchorTop"
      :anchor-bottom="bubbleState.anchorBottom"
      @formula="toggleFormulaPopover"
    />

    <DrawioEditorModal
      :open="drawioModalOpen"
      :source-id="sourceId || 'd2l-zh'"
      :initial-title="drawioInitialTitle"
      :initial-diagram-id="drawioInitialDiagramId"
      :initial-drawio-url="drawioInitialUrl"
      @close="drawioModalOpen = false"
      @saved="handleDrawioSaved"
    />
  </div>
</template>
