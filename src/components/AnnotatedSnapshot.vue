<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { ContentPage, NoteColor, NoteStyle, SelectionNote } from '../types/library'
import {
  annotatableObjectSelector,
  classifyAnnotatableObject,
  PassageIndex,
  type AnchorStatus,
  type LocateResult,
  type Passage,
} from '../lib/selectionAnchor'
import {
  DEFAULT_DICTIONARY_SETTINGS,
  DEFAULT_OBJECT_ANNOTATE,
  type DictionarySettings,
  type ObjectAnnotateSettings,
} from '../composables/useTheme'
import { extractLookupCandidate } from '../lib/dictionary'
import { NOTE_COLORS, NOTE_STYLES, SUGGESTED_TAGS } from '../lib/noteMeta'
import { serializeRangeToMarkdown } from '../lib/selectionMarkdown'
import { enhanceSnapshotTables, wrapSnapshotTables, type SnapshotTableController } from '../lib/snapshotTables'
import { enhanceSnapshotVideos, type SnapshotVideoController } from '../lib/snapshotVideos'
import { enhanceSnapshotDrawio, type DrawioEditRequest, type SnapshotDrawioController } from '../lib/snapshotDrawio'
import { typesetSnapshot } from '../lib/math'
import { copyCodeFromButton, highlightCodeBlocks } from '../lib/codeHighlight'
import { observeThemeChange, renderMermaidBlocks } from '../lib/mermaid'
import { resolveLinkPreview, type LinkPreviewData } from '../lib/linkPreview'
import { SnapshotTabs } from '../lib/snapshotTabs'
import { extractToc, type TocItem } from '../lib/chapterTree'
import { useToast } from '../composables/useToast'
import { useImageLightbox } from '../composables/useImageLightbox'
import AppIcon from './AppIcon.vue'
import DictionaryCard, { type AnchorRect } from './DictionaryCard.vue'

const props = defineProps<{
  sourceId?: string | null
  title: string
  page?: ContentPage | null
  pages?: ContentPage[]
  html: string
  notes: SelectionNote[]
  activeNoteId?: string | null
  objectAnnotate?: ObjectAnnotateSettings
  dictionary?: DictionarySettings
  selfTestMode?: boolean
  revealedClozeIds?: Set<string>
  reanchoringNote?: SelectionNote | null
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
  'toggle-cloze-reveal': [noteId: string]
  'toc-change': [items: TocItem[]]
  'snapshot-ready': [pageId: string, body: HTMLElement]
  'variant-change': [payload: { active: string; options: string[]; noteVariants: Record<string, string> }]
  'anchor-status-change': [statuses: Record<string, AnchorStatus>]
  'reanchor-select': [payload: { note: SelectionNote; passage: Passage }]
  'cancel-reanchor': []
  'edit-drawio': [req: DrawioEditRequest]
  'needs-render-drawio': [req: DrawioEditRequest]
  'select-page': [page: ContentPage]
}>()

const { showToast } = useToast()
const { openFromDoubleClick } = useImageLightbox()
const host = ref<HTMLElement>()
const body = ref<HTMLElement>()
const selectionToolbarEl = ref<HTMLElement>()
const notePopoverEl = ref<HTMLElement>()

const markers = ref<Array<{ id: string; left: number; top: number; color: NoteColor; hasNote: boolean; cloze: boolean }>>([])
const highlights = ref<Array<{
  key: string
  noteId: string
  left: number
  top: number
  width: number
  height: number
  color: NoteColor
  style: NoteStyle
  cloze: boolean
  showClozeHint: boolean
  isObject?: boolean
}>>([])
const hoveredClozeId = ref<string | null>(null)
const clozeRects = computed(() => highlights.value.filter(r => r.cloze))

function isClozeRevealed(noteId: string): boolean {
  return !!props.revealedClozeIds?.has(noteId)
}

function isHiddenCloze(noteId: string): boolean {
  if (!props.selfTestMode) return false
  const note = props.notes.find(n => n.id === noteId)
  return !!note?.cloze && !isClozeRevealed(noteId)
}
const selectionBar = shallowRef<{
  left: number
  top: number
  below: boolean
  passage: Passage
  markdown: string
  existingId?: string
  overlappingIds: string[]
} | null>(null)
const selectionExistingNote = computed(() =>
  selectionBar.value?.existingId
    ? props.notes.find(n => n.id === selectionBar.value!.existingId) ?? undefined
    : undefined,
)
const selectionOverlappingNotes = computed(() => {
  const ids = selectionBar.value?.overlappingIds
  if (!ids?.length) return []
  const idSet = new Set(ids)
  return props.notes.filter(n => idSet.has(n.id))
})
const dictionaryConfig = computed(() => props.dictionary ?? DEFAULT_DICTIONARY_SETTINGS)
const selectionLookupQuery = computed(() => {
  if (!dictionaryConfig.value.enabled || !selectionBar.value) return null
  return extractLookupCandidate(selectionBar.value.passage.quote)
})
const dictionaryCard = shallowRef<{ query: string; anchorRect: AnchorRect; contextSnippet: string } | null>(null)
const notePopover = shallowRef<{
  noteId: string
  left: number
  top: number
  below: boolean
  anchor: { left: number; top: number; right: number; bottom: number }
} | null>(null)
const popoverShowTags = ref(false)
const popoverTagInput = ref('')
const preferredStyle = ref<NoteStyle>(
  (() => {
    const saved = localStorage.getItem('learning-library:highlight-style')
    return saved === 'underline' || saved === 'wavy' ? saved : 'highlight'
  })(),
)
const activePopoverNote = computed(() =>
  notePopover.value ? props.notes.find(n => n.id === notePopover.value!.noteId) ?? null : null,
)
const hoveredObject = shallowRef<{ left: number; top: number; atom: Element } | null>(null)
const frameworkOptions = ref<string[]>([])
const activeFramework = ref('')
const showLocalTabs = ref(false)
const previewCard = shallowRef<{ data: LinkPreviewData; left: number; top: number; placement: 'above' | 'below' } | null>(null)
const previewBodyEl = ref<HTMLElement>()
const searchPulseBoxes = shallowRef<Array<{ key: string; left: number; top: number; width: number; height: number }>>([])
let searchPulseTimer: number | undefined
let searchPulseSeq = 0

let tabs: SnapshotTabs | undefined
let index: PassageIndex | undefined
let locatedCache = new Map<string, LocateResult | null>()
let tableResize: SnapshotTableController | undefined
let videoPlayers: SnapshotVideoController | undefined
let drawioViewer: SnapshotDrawioController | undefined
let resize: ResizeObserver | undefined
let frame = 0
let hideHoverTimer: number | undefined
let linkShowTimer: number | undefined
let linkHideTimer: number | undefined
let selectionChangeTimer: number | undefined
let linkSeq = 0
let activeSelectionRange: Range | null = null
let scrollContainer: HTMLElement | null = null

const VIEWPORT_PAD = 12
const TOP_SAFE = 64
const TOOLBAR_GAP = 10

type ViewportRect = { left: number; top: number; right: number; bottom: number; width: number; height: number }

function isTouchOrNarrowViewport(): boolean {
  if (typeof window === 'undefined') return false
  return window.innerWidth <= 768 || (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
}

function computeFixedToolbarPos(anchorRect: ViewportRect, barWidth: number, barHeight: number) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const effectiveWidth = Math.min(barWidth, Math.max(120, vw - VIEWPORT_PAD * 2))
  const effectiveHeight = Math.max(32, barHeight)
  const centerX = anchorRect.left + anchorRect.width / 2
  const maxLeft = Math.max(VIEWPORT_PAD, vw - effectiveWidth - VIEWPORT_PAD)
  const left = Math.round(Math.min(Math.max(VIEWPORT_PAD, centerX - effectiveWidth / 2), maxLeft))

  // On Android touch / narrow screens, the OS native Copy/Share floating bar appears above
  // the selection; place our toolbar below the selection to avoid overlapping it.
  const preferBelow = isTouchOrNarrowViewport()
  const gap = preferBelow ? 18 : TOOLBAR_GAP
  const topAbove = anchorRect.top - (preferBelow ? 64 : TOOLBAR_GAP) - effectiveHeight
  const topBelow = anchorRect.bottom + gap
  const maxTop = Math.max(TOP_SAFE, vh - effectiveHeight - VIEWPORT_PAD)

  let below = preferBelow
  let top = preferBelow ? topBelow : topAbove

  if (preferBelow) {
    if (topBelow > maxTop) {
      if (topAbove >= TOP_SAFE) {
        below = false
        top = topAbove
      } else {
        top = maxTop
      }
    }
  } else {
    if (topAbove < TOP_SAFE) {
      below = true
      top = topBelow
    }
    if (below && top > maxTop) {
      top = topAbove >= TOP_SAFE ? topAbove : maxTop
      if (top === topAbove) below = false
    }
  }

  top = Math.round(Math.min(Math.max(TOP_SAFE, top), maxTop))
  return { left, top, below }
}

function hostBoxToViewportRect(box: { left: number; top: number; right: number; bottom: number }): ViewportRect | null {
  const el = host.value
  if (!el) return null
  const origin = el.getBoundingClientRect()
  const scaleX = el.offsetWidth ? origin.width / el.offsetWidth : 1
  const scaleY = el.offsetHeight ? origin.height / el.offsetHeight : 1
  const left = origin.left + box.left * (scaleX || 1)
  const top = origin.top + box.top * (scaleY || 1)
  const right = origin.left + box.right * (scaleX || 1)
  const bottom = origin.top + box.bottom * (scaleY || 1)
  return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
}

function isRectOutOfView(rect: ViewportRect): boolean {
  return (rect.width === 0 && rect.height === 0) || rect.bottom < 52 || rect.top > window.innerHeight
}

function repositionSelectionBar(closeIfHidden = false) {
  const bar = selectionBar.value
  const el = selectionToolbarEl.value
  if (!bar || !activeSelectionRange) return
  const rect = activeSelectionRange.getBoundingClientRect()
  if (closeIfHidden && isRectOutOfView(rect)) {
    selectionBar.value = null
    activeSelectionRange = null
    return
  }
  const width = el?.offsetWidth || (bar.overlappingIds.length ? 520 : 420)
  const height = el?.offsetHeight || 40
  const pos = computeFixedToolbarPos(rect, width, height)
  if (pos.left !== bar.left || pos.top !== bar.top || pos.below !== bar.below) {
    selectionBar.value = { ...bar, left: pos.left, top: pos.top, below: pos.below }
  }
}

function repositionNotePopover(closeIfHidden = false) {
  const pop = notePopover.value
  const el = notePopoverEl.value
  if (!pop) return
  const rect = hostBoxToViewportRect(pop.anchor)
  if (!rect) return
  if (closeIfHidden && isRectOutOfView(rect)) {
    notePopover.value = null
    popoverShowTags.value = false
    popoverTagInput.value = ''
    return
  }
  const width = el?.offsetWidth || 460
  const height = el?.offsetHeight || 40
  const pos = computeFixedToolbarPos(rect, width, height)
  if (pos.left !== pop.left || pos.top !== pop.top || pos.below !== pop.below) {
    notePopover.value = { ...pop, left: pos.left, top: pos.top, below: pos.below }
  }
}

function onViewportScrollOrResize() {
  if (selectionBar.value) repositionSelectionBar(true)
  if (notePopover.value) repositionNotePopover(true)
}

function relativeBox(rect: { left: number; top: number; right: number; bottom: number; width: number; height: number }) {
  const el = host.value!
  const origin = el.getBoundingClientRect()
  const scaleX = el.offsetWidth ? origin.width / el.offsetWidth : 1
  const scaleY = el.offsetHeight ? origin.height / el.offsetHeight : 1
  return {
    left: (rect.left - origin.left) / (scaleX || 1),
    top: (rect.top - origin.top) / (scaleY || 1),
    right: (rect.right - origin.left) / (scaleX || 1),
    bottom: (rect.bottom - origin.top) / (scaleY || 1),
    width: rect.width / (scaleX || 1),
    height: rect.height / (scaleY || 1),
    hostWidth: el.offsetWidth || origin.width,
  }
}

function getLocated(note: SelectionNote): LocateResult | null {
  if (!index) return null
  if (locatedCache.has(note.id)) return locatedCache.get(note.id) ?? null
  const res = index.locateWithStatus(note.anchor, note.quote)
  locatedCache.set(note.id, res)
  return res
}

const SCROLL_CLIP_SELECTOR = '.snapshot-table-scroll, pre, .katex-display, .math.display'

function findScrollClipContainer(node: Node | undefined, root: HTMLElement | undefined): HTMLElement | null {
  if (!node || !root) return null
  let cur: HTMLElement | null = node instanceof HTMLElement ? node : node.parentElement
  while (cur && cur !== root) {
    if (cur.matches(SCROLL_CLIP_SELECTOR)) return cur
    cur = cur.parentElement
  }
  return null
}

function layout() {
  if (!index || !host.value) return
  const placedMarkers: typeof markers.value = []
  const placedRects: typeof highlights.value = []
  const statuses: Record<string, AnchorStatus> = {}

  // A selection may span normal text and several independently scrolling blocks.
  const clips = new Map<HTMLElement, DOMRect>()
  function clipFor(node: Node | undefined) {
    const container = findScrollClipContainer(node, body.value)
    if (!container) return null
    if (!clips.has(container)) clips.set(container, container.getBoundingClientRect())
    return clips.get(container)!
  }
  for (const note of props.notes) {
    const loc = getLocated(note)
    if (!loc) {
      statuses[note.id] = 'orphaned'
      continue
    }
    statuses[note.id] = loc.matchLevel
    const start = loc.start
    // Historical anchors may end in whitespace outside the last scroll container.
    const len = index.text.slice(start, start + loc.length).trimEnd().length
    const endNode = index.nodeAt(start + len - 1)
    const visibleRects = index.rects(start, len, clipFor).flatMap(r => {
      if (!r.clip) return [r]
      const left = Math.max(r.left, r.clip.left)
      const right = Math.min(r.right, r.clip.right)
      const top = Math.max(r.top, r.clip.top)
      const bottom = Math.min(r.bottom, r.clip.bottom)
      if (right - left <= 0.5 || bottom - top <= 0.5) return []
      return [{ ...r, left, right, top, bottom, width: right - left, height: bottom - top }]
    })

    const color = note.color || 'amber'
    const style = note.style || 'highlight'
    const hasNote = !!note.content.trim()
    const cloze = Boolean(note.cloze)
    let widestIdx = 0
    let widestWidth = -1
    visibleRects.forEach((r, idx) => {
      if (r.width > widestWidth) {
        widestWidth = r.width
        widestIdx = idx
      }
    })
    visibleRects.forEach((r, idx) => {
      const box = relativeBox(r)
      const clipBox = r.clip ? relativeBox(r.clip) : null
      const padX = r.isObject ? 4 : 2
      const padY = r.isObject ? 4 : 1
      let left = Math.max(0, box.left - padX)
      let right = box.right + padX
      let top = Math.max(0, box.top - padY)
      let bottom = box.bottom + padY
      if (clipBox) {
        left = Math.max(left, clipBox.left)
        right = Math.min(right, clipBox.right)
        top = Math.max(top, clipBox.top)
        bottom = Math.min(bottom, clipBox.bottom)
        if (right - left <= 0.5 || bottom - top <= 0.5) return
      }
      placedRects.push({
        key: `${note.id}-${idx}`,
        noteId: note.id,
        left,
        top,
        width: right - left,
        height: bottom - top,
        color,
        style,
        cloze,
        showClozeHint: idx === widestIdx,
        isObject: r.isObject,
      })
    })

    const clipRect = clipFor(endNode)
    const clipBox = clipRect ? relativeBox(clipRect) : null
    const endRect = index.endRect(start, len)
    if (!endRect || (!endRect.height && !endRect.width)) continue
    if (clipRect && (endRect.right <= clipRect.left + 1 || endRect.left >= clipRect.right - 1)) continue
    const box = relativeBox(endRect)
    const maxMarkerLeft = clipBox
      ? Math.min(Math.max(0, box.hostWidth - 20), Math.max(clipBox.left, clipBox.right - 10))
      : Math.max(0, box.hostWidth - 20)
    const pos = {
      left: Math.min(Math.max(clipBox ? clipBox.left : 0, box.right + 2), maxMarkerLeft),
      top: box.bottom,
    }
    const endpoint = endNode
    if (endpoint instanceof Element) {
      pos.left = Math.max(0, pos.left - 19)
      pos.top += 5
    }
    while (placedMarkers.some(m => Math.abs(m.top - pos.top) < 17 && Math.abs(m.left - pos.left) < 17)) {
      pos.top += 18
    }
    placedMarkers.push({ id: note.id, color, hasNote, cloze, ...pos })
  }

  markers.value = placedMarkers
  highlights.value = placedRects
  emit('anchor-status-change', statuses)
  emitVariantInfo()
}

function emitVariantInfo() {
  const noteVariants: Record<string, string> = {}
  if (index && tabs && frameworkOptions.value.length > 1) {
    for (const note of props.notes) {
      const loc = getLocated(note)
      if (!loc) continue
      const node = index.nodeAt(loc.start)
      const v = tabs.variantOf(node)
      if (v) noteVariants[note.id] = v
    }
  }
  emit('variant-change', {
    active: activeFramework.value,
    options: frameworkOptions.value,
    noteVariants,
  })
}

function schedule() {
  cancelAnimationFrame(frame)
  frame = requestAnimationFrame(layout)
}

function prepare() {
  if (!body.value) return
  tableResize?.destroy()
  tableResize = undefined
  videoPlayers?.destroy()
  videoPlayers = undefined
  drawioViewer?.destroy()
  drawioViewer = undefined
  body.value.innerHTML = props.html
  const first = body.value.querySelector('h1')
  if (first?.textContent?.trim() === props.title.trim()) first.classList.add('article-title')
  tableResize = enhanceSnapshotTables(body.value, {
    sourceId: props.sourceId ?? null,
    pageId: props.page?.id ?? null,
    onLayoutChange: schedule,
  })
  typesetSnapshot(body.value)
  highlightCodeBlocks(body.value)
  const targetBody = body.value
  void renderMermaidBlocks(targetBody).then(changed => {
    if (changed && body.value === targetBody) schedule()
  })
  tabs = new SnapshotTabs(body.value)
  frameworkOptions.value = [...tabs.frameworkOptions]
  activeFramework.value = tabs.activeFramework
  showLocalTabs.value = false
  videoPlayers = enhanceSnapshotVideos(body.value, {
    sourceId: props.sourceId ?? null,
    pageId: props.page?.id ?? null,
    onAppendNote: props.page ? (markdown: string) => emit('append-to-note', markdown) : undefined,
  })
  drawioViewer = enhanceSnapshotDrawio(body.value, {
    sourceId: props.sourceId ?? null,
    pageId: props.page?.id ?? null,
    onEditDiagram: req => emit('edit-drawio', req),
    onNeedsRender: req => emit('needs-render-drawio', req),
    onFollowLink: (href, targetEl) => {
      if (href.toLowerCase().startsWith('koma://chapter/')) {
        const rest = href.slice('koma://chapter/'.length)
        const [rawId] = rest.split('#')
        const targetId = decodeURIComponent(rawId || '').trim()
        const found = props.pages?.find(p => p.id === targetId || p.slug === targetId)
        if (found) {
          emit('select-page', found)
          return true
        }
        return false
      }
      try {
        return props.followLink(new URL(href, window.location.href), targetEl)
      } catch {
        return false
      }
    },
    onLayoutChange: schedule,
  })
  index = new PassageIndex(body.value)
  locatedCache = new Map()
  selectionBar.value = null
  activeSelectionRange = null
  notePopover.value = null
  popoverShowTags.value = false
  hoveredObject.value = null
  previewCard.value = null
  emit('toc-change', extractToc(body.value))
  if (props.page) emit('snapshot-ready', props.page.id, body.value)
  layout()
}

watch(() => props.html, prepare, { flush: 'post' })
watch(() => props.notes, () => {
  locatedCache = new Map()
  schedule()
}, { flush: 'post' })
watch(() => props.reanchoringNote, note => {
  if (note) {
    selectionBar.value = null
    activeSelectionRange = null
    notePopover.value = null
    hoveredObject.value = null
  }
})
watch(
  () => props.objectAnnotate,
  () => {
    if (hoveredObject.value && !isObjectAnnotateAllowed(hoveredObject.value.atom)) {
      window.clearTimeout(hideHoverTimer)
      hoveredObject.value = null
    }
  },
  { deep: true },
)

function onDocumentPointerDown(event: MouseEvent) {
  if (!(event.target instanceof Element)) return
  if (hoveredObject.value && !event.target.closest('.object-annotate-btn')) {
    window.clearTimeout(hideHoverTimer)
    hoveredObject.value = null
  }
  if (selectionBar.value && !event.target.closest('.selection-toolbar')) {
    selectionBar.value = null
    activeSelectionRange = null
  }
  if (notePopover.value && !event.target.closest('.annotation-popover, .passage-marker-dot')) {
    notePopover.value = null
    popoverShowTags.value = false
    popoverTagInput.value = ''
  }
}

function onDocumentSelectionChange() {
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed && hoveredObject.value) {
    window.clearTimeout(hideHoverTimer)
    hoveredObject.value = null
  }
  window.clearTimeout(selectionChangeTimer)
  if (!sel || sel.isCollapsed) {
    if (selectionBar.value && isTouchOrNarrowViewport()) {
      selectionChangeTimer = window.setTimeout(() => {
        const cur = window.getSelection()
        if (!cur || cur.isCollapsed) {
          selectionBar.value = null
          activeSelectionRange = null
        }
      }, 140)
    }
    return
  }
  // On Android touch / mobile WebView, handle drags fire selectionchange without pointerup.
  // Debounce so the toolbar settles smoothly without jumping while dragging selection handles.
  selectionChangeTimer = window.setTimeout(() => {
    const cur = window.getSelection()
    if (!cur?.rangeCount || cur.isCollapsed || !body.value) return
    const range = cur.getRangeAt(0)
    if (!body.value.contains(range.commonAncestorContainer) && !range.intersectsNode(body.value)) return
    captureSelection()
  }, 160)
}

function onDocumentPointerUp(event: PointerEvent) {
  if (tableResize?.isInteracting()) return
  if (
    event.target instanceof Element &&
    event.target.closest('[data-snapshot-ui], .selection-toolbar, .annotation-popover, .object-annotate-btn, .companion-rail, .catalog-rail, .app-bar, dialog')
  ) {
    return
  }
  captureSelection(event)
}

let stopThemeObserver: (() => void) | undefined

function onDocumentKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape' && props.reanchoringNote) {
    event.preventDefault()
    emit('cancel-reanchor')
  }
}

onMounted(() => {
  prepare()
  stopThemeObserver = observeThemeChange(() => {
    if (!body.value) return
    drawioViewer?.syncTheme()
    const targetBody = body.value
    void renderMermaidBlocks(targetBody).then(changed => {
      if (changed && body.value === targetBody) {
        index = new PassageIndex(targetBody)
        locatedCache = new Map()
        schedule()
      }
    })
  })
  resize = new ResizeObserver(schedule)
  if (host.value) resize.observe(host.value)
  void document.fonts.ready.then(schedule)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('pointerup', onDocumentPointerUp)
  document.addEventListener('selectionchange', onDocumentSelectionChange)
  document.addEventListener('keydown', onDocumentKeydown)
  scrollContainer = host.value?.closest<HTMLElement>('.center-stage') ?? null
  scrollContainer?.addEventListener('scroll', onViewportScrollOrResize, { passive: true })
  window.addEventListener('scroll', onViewportScrollOrResize, { passive: true })
  window.addEventListener('resize', onViewportScrollOrResize, { passive: true })
})

watch([popoverShowTags, () => activePopoverNote.value?.tags.length], () => {
  if (notePopover.value) void nextTick(() => repositionNotePopover(false))
})

let previewObserver: { disconnect(): void } | undefined
watch(previewCard, card => {
  if (!card) previewObserver?.disconnect()
})
onBeforeUnmount(() => {
  clearSearchPulse()
  tableResize?.destroy()
  tableResize = undefined
  videoPlayers?.destroy()
  videoPlayers = undefined
  drawioViewer?.destroy()
  drawioViewer = undefined
  stopThemeObserver?.()
  previewObserver?.disconnect()
  resize?.disconnect()
  cancelAnimationFrame(frame)
  window.clearTimeout(hideHoverTimer)
  window.clearTimeout(linkShowTimer)
  window.clearTimeout(linkHideTimer)
  window.clearTimeout(selectionChangeTimer)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('pointerup', onDocumentPointerUp)
  document.removeEventListener('selectionchange', onDocumentSelectionChange)
  document.removeEventListener('keydown', onDocumentKeydown)
  scrollContainer?.removeEventListener('scroll', onViewportScrollOrResize)
  window.removeEventListener('scroll', onViewportScrollOrResize)
  window.removeEventListener('resize', onViewportScrollOrResize)
})

function isNodeInHiddenVariant(node: Node | undefined): boolean {
  if (!node) return false
  if (tabs && frameworkOptions.value.length > 1 && activeFramework.value) {
    const v = tabs.variantOf(node)
    if (v && v !== activeFramework.value) return true
  }
  const el = node instanceof Element ? node : node.parentElement
  if (el?.closest('[hidden], .fw-hidden-slot')) return true
  return false
}

function noteSpan(note: SelectionNote): { start: number; end: number; exact: string } | null {
  if (!index) return null
  const loc = getLocated(note)
  if (!loc) return null
  const node = index.nodeAt(loc.start)
  if (isNodeInHiddenVariant(node)) return null
  const exact = index.text.slice(loc.start, loc.start + loc.length)
  return { start: loc.start, end: loc.start + loc.length, exact }
}

function trimmedBounds(start: number, exact: string) {
  const lead = exact.length - exact.trimStart().length
  const trail = exact.length - exact.trimEnd().length
  return { start: start + lead, end: start + exact.length - trail }
}

function findExistingNote(passage: Passage) {
  if (!index) return undefined
  const selStart = passage.anchor.start
  const selExact = passage.anchor.exact
  const selEnd = selStart + selExact.length
  const selTrim = trimmedBounds(selStart, selExact)
  let trimmedMatch: SelectionNote | undefined
  for (const n of props.notes) {
    const span = noteSpan(n)
    if (!span) continue
    if (span.start === selStart && span.end === selEnd) return n
    if (!trimmedMatch) {
      const nTrim = trimmedBounds(span.start, span.exact)
      if (nTrim.start === selTrim.start && nTrim.end === selTrim.end && nTrim.end > nTrim.start) {
        trimmedMatch = n
      }
    }
  }
  return trimmedMatch
}

function findOverlappingNotes(passage: Passage): SelectionNote[] {
  if (!index) return []
  const selStart = passage.anchor.start
  const selEnd = selStart + passage.anchor.exact.length
  const selTrim = trimmedBounds(selStart, passage.anchor.exact)
  const hit: SelectionNote[] = []
  for (const n of props.notes) {
    const span = noteSpan(n)
    if (!span) continue
    const nTrim = trimmedBounds(span.start, span.exact)
    if (nTrim.start < selTrim.end && nTrim.end > selTrim.start) {
      hit.push(n)
    } else if (span.start < selEnd && span.end > selStart) {
      hit.push(n)
    }
  }
  return hit
}

function captureSelection(event?: PointerEvent | KeyboardEvent) {
  if (!index || !body.value || !host.value) return
  if (tableResize?.isInteracting()) return
  if (event instanceof KeyboardEvent && !event.shiftKey && event.key !== 'Shift') return
  if (event?.target instanceof Element && event.target.closest('.dict-card, [data-snapshot-ui]')) return
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) {
    selectionBar.value = null
    activeSelectionRange = null
    return
  }
  const rawRange = selection.getRangeAt(0)
  let range = rawRange
  if (!body.value.contains(rawRange.commonAncestorContainer)) {
    if (!rawRange.intersectsNode(body.value)) {
      selectionBar.value = null
      activeSelectionRange = null
      return
    }
    const clamped = rawRange.cloneRange()
    const bodyBounds = document.createRange()
    bodyBounds.selectNodeContents(body.value)
    if (clamped.compareBoundaryPoints(Range.START_TO_START, bodyBounds) < 0) {
      clamped.setStart(bodyBounds.startContainer, bodyBounds.startOffset)
    }
    if (clamped.compareBoundaryPoints(Range.END_TO_END, bodyBounds) > 0) {
      clamped.setEnd(bodyBounds.endContainer, bodyBounds.endOffset)
    }
    if (clamped.collapsed || !body.value.contains(clamped.commonAncestorContainer)) {
      selectionBar.value = null
      activeSelectionRange = null
      return
    }
    range = clamped
  }
  const passage = index.capture(range)
  if (!passage) {
    selectionBar.value = null
    activeSelectionRange = null
    return
  }
  if (props.reanchoringNote) {
    selectionBar.value = null
    activeSelectionRange = null
    window.getSelection()?.removeAllRanges()
    emit('reanchor-select', { note: props.reanchoringNote, passage })
    return
  }
  const existing = findExistingNote(passage)
  const overlapping = findOverlappingNotes(passage)
  const rect = range.getBoundingClientRect()
  activeSelectionRange = range.cloneRange()
  const estWidth = overlapping.length ? 520 : 420
  const pos = computeFixedToolbarPos(rect, estWidth, 40)
  const markdown = serializeRangeToMarkdown(range) || passage.quote
  window.clearTimeout(hideHoverTimer)
  hoveredObject.value = null
  notePopover.value = null
  selectionBar.value = {
    left: pos.left,
    top: pos.top,
    below: pos.below,
    passage,
    markdown,
    existingId: existing?.id,
    overlappingIds: overlapping.map(n => n.id),
  }
  void nextTick(() => repositionSelectionBar(false))
}

function setPreferredStyle(style: NoteStyle) {
  preferredStyle.value = style
  try {
    localStorage.setItem('learning-library:highlight-style', style)
  } catch { /* ignore */ }
  const existing = selectionExistingNote.value
  if (existing && existing.style !== style) {
    emit('update-note', { note: existing, patch: { style } })
    showToast('已更新标注样式', 'success')
  }
}

function triggerQuickHighlight(color: NoteColor) {
  const bar = selectionBar.value
  if (!bar) return
  const existing = selectionExistingNote.value
  const style = existing ? existing.style : preferredStyle.value
  selectionBar.value = null
  activeSelectionRange = null
  window.getSelection()?.removeAllRanges()
  emit('quick-highlight', { passage: bar.passage, existing, color, style })
}

function triggerQuickCloze() {
  const bar = selectionBar.value
  if (!bar) return
  const existing = selectionExistingNote.value
  const color = existing?.color ?? 'amber'
  const style = existing?.style ?? preferredStyle.value
  const cloze = existing ? !existing.cloze : true
  selectionBar.value = null
  activeSelectionRange = null
  window.getSelection()?.removeAllRanges()
  emit('quick-highlight', { passage: bar.passage, existing, color, style, cloze })
}

function triggerClearSelectionNotes() {
  const targets = selectionOverlappingNotes.value
  if (!targets.length) return
  selectionBar.value = null
  activeSelectionRange = null
  window.getSelection()?.removeAllRanges()
  emit('clear-notes', targets)
}

function triggerTextAnnotate() {
  const bar = selectionBar.value
  if (!bar) return
  const existing = selectionExistingNote.value
  selectionBar.value = null
  activeSelectionRange = null
  window.getSelection()?.removeAllRanges()
  emit('annotate', { passage: bar.passage, existing })
}

function triggerQuoteToNote() {
  const bar = selectionBar.value
  if (!bar) return
  const md = bar.markdown || bar.passage.quote
  selectionBar.value = null
  activeSelectionRange = null
  window.getSelection()?.removeAllRanges()
  emit('quote-to-note', md)
}

function copySelectedMarkdown() {
  const bar = selectionBar.value
  if (!bar) return
  const md = bar.markdown || bar.passage.quote
  void navigator.clipboard.writeText(md).then(
    () => showToast('已复制为 Markdown / LaTeX', 'success'),
    () => showToast('复制失败', 'error'),
  )
  selectionBar.value = null
  activeSelectionRange = null
}

function triggerDictionaryLookup() {
  const query = selectionLookupQuery.value
  const bar = selectionBar.value
  if (!query || !bar) return
  const rect = activeSelectionRange?.getBoundingClientRect()
  const anchorRect: AnchorRect = rect && (rect.width > 0 || rect.height > 0)
    ? {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      }
    : {
        left: bar.left,
        top: bar.top,
        right: bar.left + 120,
        bottom: bar.top + 24,
        width: 120,
        height: 24,
      }
  const rawCtx = `${bar.passage.anchor.prefix || ''}${bar.passage.quote || ''}${bar.passage.anchor.suffix || ''}`
    .replace(/\s+/g, ' ')
    .trim()
  const contextSnippet = rawCtx.length > 180 ? `${rawCtx.slice(0, 179)}…` : rawCtx
  selectionBar.value = null
  activeSelectionRange = null
  notePopover.value = null
  dictionaryCard.value = { query, anchorRect, contextSnippet }
}

watch(
  () => [props.html, props.page?.id, dictionaryConfig.value.enabled],
  () => {
    dictionaryCard.value = null
  },
)

function openNotePopover(
  note: SelectionNote,
  anchor: { left: number; top: number; right: number; bottom: number },
) {
  const rect = hostBoxToViewportRect(anchor)
  if (!rect) return
  const pos = computeFixedToolbarPos(rect, 460, 40)
  window.clearTimeout(hideHoverTimer)
  hoveredObject.value = null
  selectionBar.value = null
  activeSelectionRange = null
  popoverShowTags.value = false
  popoverTagInput.value = ''
  notePopover.value = { noteId: note.id, left: pos.left, top: pos.top, below: pos.below, anchor }
  void nextTick(() => repositionNotePopover(false))
}

function updatePopoverNote(patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>) {
  const note = activePopoverNote.value
  if (!note) return
  if (patch.cloze === true) {
    notePopover.value = null
    popoverShowTags.value = false
    popoverTagInput.value = ''
  }
  emit('update-note', { note, patch })
}

function togglePopoverTag(tag: string) {
  const note = activePopoverNote.value
  if (!note) return
  const exists = note.tags.includes(tag)
  const next = exists ? note.tags.filter(t => t !== tag) : [...note.tags, tag]
  updatePopoverNote({ tags: next })
}

function addPopoverCustomTag() {
  const note = activePopoverNote.value
  const tag = popoverTagInput.value.trim().slice(0, 40)
  popoverTagInput.value = ''
  if (!note || !tag || note.tags.includes(tag)) return
  updatePopoverNote({ tags: [...note.tags, tag] })
}

function openNoteFromPopover() {
  const note = activePopoverNote.value
  if (!note) return
  notePopover.value = null
  popoverShowTags.value = false
  emit('open-note', note)
}

function deleteNoteFromPopover() {
  const note = activePopoverNote.value
  if (!note) return
  notePopover.value = null
  popoverShowTags.value = false
  emit('delete-note', note)
}

function isObjectAnnotateAllowed(atom: Element): boolean {
  const cfg = props.objectAnnotate ?? DEFAULT_OBJECT_ANNOTATE
  if (!cfg.enabled) return false
  const kind = classifyAnnotatableObject(atom)
  if (!kind) return false
  return Boolean(cfg[kind])
}

function outermostObject(target: Element): Element | null {
  if (!body.value) return null
  const match = target.closest(annotatableObjectSelector)
  if (!match || !body.value.contains(match)) return null
  let atom: Element = match
  for (let p = match.parentElement; p && p !== body.value; p = p.parentElement) {
    if (p.matches(annotatableObjectSelector)) atom = p
  }
  return atom
}

// KaTeX centers the bases independently of the absolutely positioned tag.
function observePreviewEquations(root: HTMLElement) {
  let disconnected = false
  let rafId = 0
  const equations = Array.from(root.querySelectorAll<HTMLElement>('.katex-display > .katex > .katex-html > .katex-tag'), tag => {
    const row = tag.parentElement!
    const bases = Array.from(row.querySelectorAll<HTMLElement>(':scope > .katex-base'))
    return { row, bases, tag }
  })
  function update() {
    if (disconnected) return
    for (const { row, bases, tag } of equations) {
      const width = bases.reduce((sum, base) => sum + base.getBoundingClientRect().width, 0)
      const margin = (row.getBoundingClientRect().width - width) / 2
      const tagWidth = tag.getBoundingClientRect().width
      const isStacked = row.classList.contains('stack-tag')
      // Use a small hysteresis band so threshold widths do not oscillate between layouts.
      const shouldStack = margin < tagWidth + (isStacked ? 12 : 8)
      if (shouldStack !== isStacked) row.classList.toggle('stack-tag', shouldStack)
    }
  }
  function scheduleUpdate() {
    if (disconnected || rafId) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      update()
    })
  }
  const observer = new ResizeObserver(scheduleUpdate)
  for (const { row } of equations) observer.observe(row)
  void document.fonts.ready.then(update)
  update()
  return {
    disconnect() {
      disconnected = true
      if (rafId) {
        cancelAnimationFrame(rafId)
        rafId = 0
      }
      observer.disconnect()
    },
  }
}

function showLinkPreview(anchor: HTMLAnchorElement) {
  window.clearTimeout(linkHideTimer)
  window.clearTimeout(linkShowTimer)
  const seq = ++linkSeq
  linkShowTimer = window.setTimeout(async () => {
    if (!body.value) return
    const data = await resolveLinkPreview(anchor, body.value, props.pages ?? [], props.page ?? null)
    if (seq !== linkSeq || !data) return
    const rect = anchor.getBoundingClientRect()
    const cardW = data.kind === 'figure' ? 500 : data.kind === 'equation' ? 480 : 440
    const left = Math.max(14, Math.min(window.innerWidth - cardW - 14, rect.left))
    const spaceBelow = window.innerHeight - rect.bottom
    const placement = spaceBelow >= 230 || spaceBelow >= rect.top ? 'below' : 'above'
    const top = placement === 'below' ? rect.bottom + 10 : rect.top - 10
    previewCard.value = { data, left, top, placement }
    await nextTick()
    if (previewBodyEl.value && previewCard.value?.data === data) {
      previewBodyEl.value.innerHTML = data.html
      wrapSnapshotTables(previewBodyEl.value)
      typesetSnapshot(previewBodyEl.value)
      previewObserver?.disconnect()
      previewObserver = observePreviewEquations(previewBodyEl.value)
      highlightCodeBlocks(previewBodyEl.value)
    }
  }, 200)
}

function scheduleHideLinkPreview() {
  window.clearTimeout(linkShowTimer)
  window.clearTimeout(linkHideTimer)
  linkHideTimer = window.setTimeout(() => {
    linkSeq++
    previewCard.value = null
  }, 180)
}

function cancelHideLinkPreview() {
  window.clearTimeout(linkHideTimer)
}

function onPointerOver(event: PointerEvent) {
  if (!host.value || !(event.target instanceof Element)) return
  const anchor = event.target.closest<HTMLAnchorElement>('a[href]')
  if (anchor && body.value?.contains(anchor) && !anchor.closest('[role="tablist"]')) {
    showLinkPreview(anchor)
  }
  if (event.buttons !== 0 || selectionBar.value || notePopover.value) {
    if (hoveredObject.value) {
      window.clearTimeout(hideHoverTimer)
      hoveredObject.value = null
    }
    return
  }
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed) {
    if (hoveredObject.value) {
      window.clearTimeout(hideHoverTimer)
      hoveredObject.value = null
    }
    return
  }
  const atom = outermostObject(event.target)
  if (!atom || !isObjectAnnotateAllowed(atom)) return
  window.clearTimeout(hideHoverTimer)
  const rect = atom.getBoundingClientRect()
  if (!rect.width && !rect.height) return
  const box = relativeBox(rect)
  const above = box.top >= 32
  hoveredObject.value = {
    left: Math.min(Math.max(0, box.right - 56), Math.max(0, box.hostWidth - 64)),
    top: above ? box.top - 28 : box.bottom + 4,
    atom,
  }
}

function onPointerOut(event: PointerEvent) {
  if (!(event.target instanceof Element)) return
  if (event.target.closest('a[href]')) {
    scheduleHideLinkPreview()
  }
}

function scheduleHideHover() {
  window.clearTimeout(hideHoverTimer)
  hideHoverTimer = window.setTimeout(() => {
    hoveredObject.value = null
  }, 240)
}

function cancelHideHover() {
  window.clearTimeout(hideHoverTimer)
}

function annotateHoveredObject() {
  if (!index || !hoveredObject.value) return
  const range = document.createRange()
  range.selectNode(hoveredObject.value.atom)
  const passage = index.capture(range)
  hoveredObject.value = null
  if (!passage) return
  if (props.reanchoringNote) {
    emit('reanchor-select', { note: props.reanchoringNote, passage })
    return
  }
  emit('annotate', { passage, existing: findExistingNote(passage) })
}

function tabKey(event: KeyboardEvent) {
  if (
    event.target instanceof HTMLElement &&
    ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) &&
    tabs?.activate(event.target, event.key)
  ) {
    event.preventDefault()
    schedule()
  }
}

function selectFramework(name: string) {
  if (!tabs) return
  tabs.setFramework(name)
  activeFramework.value = name
  schedule()
}

function toggleLocalTabs() {
  showLocalTabs.value = !showLocalTabs.value
  tabs?.setSeamless(!showLocalTabs.value)
  schedule()
}

function follow(event: MouseEvent) {
  if (!(event.target instanceof Element) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
  if (tableResize?.isInteracting() || event.target.closest('[data-snapshot-ui]')) return
  const tab = event.target.closest('[role="tab"]')
  if (tab && tabs?.activate(tab)) {
    event.preventDefault()
    schedule()
    return
  }
  const copy = event.target.closest<HTMLButtonElement>('.code-copy-button')
  if (copy) {
    event.preventDefault()
    event.stopPropagation()
    void copyCodeFromButton(copy).then(ok => {
      if (ok) showToast('代码已复制', 'success')
    })
    return
  }
  const anchor = event.target.closest('a[href]')
  if (anchor instanceof HTMLAnchorElement) {
    previewCard.value = null
    if (body.value && props.followLink(new URL(anchor.href), body.value)) event.preventDefault()
    return
  }
  const sel = window.getSelection()
  if (sel && !sel.isCollapsed) return
  if (host.value && highlights.value.length) {
    const pos = relativeBox({ left: event.clientX, top: event.clientY, right: event.clientX, bottom: event.clientY, width: 0, height: 0 })
    const hit = [...highlights.value]
      .reverse()
      .find(
        r =>
          pos.left >= r.left - 2 &&
          pos.left <= r.left + r.width + 2 &&
          pos.top >= r.top - 2 &&
          pos.top <= r.top + r.height + 2,
      )
    if (hit) {
      const note = props.notes.find(n => n.id === hit.noteId)
      if (note) {
        openNotePopover(note, {
          left: hit.left,
          top: hit.top,
          right: hit.left + hit.width,
          bottom: hit.top + hit.height,
        })
      }
    }
  }
}

function onDoubleClick(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('[data-snapshot-ui]')) return
  if (openFromDoubleClick(event)) {
    selectionBar.value = null
    notePopover.value = null
    hoveredObject.value = null
    previewCard.value = null
  }
}

function scrollToNote(note: SelectionNote): boolean {
  if (!index || !host.value) return false
  const loc = getLocated(note)
  const node = loc !== null ? index.nodeAt(loc.start) : undefined
  if (!node) return false
  if (tabs) {
    tabs.reveal(node)
    activeFramework.value = tabs.activeFramework
    layout()
  }
  const target = node instanceof Element ? node : node.parentElement
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  return true
}

function getBodyEl(): HTMLElement | undefined {
  return body.value
}

function scrollToHeading(id: string) {
  const el = body.value?.querySelector('#' + CSS.escape(id))
  el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

function clearSearchPulse() {
  if (searchPulseTimer !== undefined) {
    window.clearTimeout(searchPulseTimer)
    searchPulseTimer = undefined
  }
  searchPulseBoxes.value = []
}

function findSearchSpan(text: string, query: string, snippet?: string): { start: number; length: number } | null {
  if (!text) return null
  const lowText = text.toLocaleLowerCase()
  const terms = (query.trim().match(/[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9+#_]+/g) || [])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)

  // Try matching a clean fragment from the snippet first for contextual precision
  const cleanSnippet = (snippet || '').replace(/^…+|…+$/g, '').trim()
  if (cleanSnippet.length >= 6) {
    const firstTerm = terms[0]?.toLocaleLowerCase()
    const snippetLow = cleanSnippet.toLocaleLowerCase()
    const termInSnippet = firstTerm ? snippetLow.indexOf(firstTerm) : -1
    if (termInSnippet >= 0 && firstTerm) {
      const probeStart = Math.max(0, termInSnippet - 12)
      const probe = cleanSnippet.slice(probeStart, Math.min(cleanSnippet.length, termInSnippet + firstTerm.length + 12))
      const probePos = lowText.indexOf(probe.toLocaleLowerCase())
      if (probePos >= 0) {
        return { start: probePos + (termInSnippet - probeStart), length: firstTerm.length }
      }
    }
  }

  // Try exact full query
  const full = query.trim().toLocaleLowerCase()
  if (full) {
    const exactPos = lowText.indexOf(full)
    if (exactPos >= 0) return { start: exactPos, length: full.length }
  }

  // Fallback to individual terms (longest first)
  for (const term of terms) {
    const pos = lowText.indexOf(term.toLocaleLowerCase())
    if (pos >= 0) return { start: pos, length: term.length }
  }
  return null
}

function highlightSearchTerm(query: string, snippet?: string) {
  if (!index || !host.value || !query.trim()) return
  const span = findSearchSpan(index.text, query, snippet)
  if (!span) return
  const node = index.nodeAt(span.start)
  if (node && tabs) {
    tabs.reveal(node)
    activeFramework.value = tabs.activeFramework
    layout()
  }
  const target = node instanceof Element ? node : node?.parentElement
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' })

  clearSearchPulse()
  const seq = ++searchPulseSeq
  const computeBoxes = () => {
    if (!index || !host.value || seq !== searchPulseSeq) return
    const rawRects = index.rects(span.start, span.length)
    searchPulseBoxes.value = rawRects.map((r, i) => {
      const box = relativeBox(r)
      return {
        key: `pulse-${seq}-${i}`,
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
      }
    })
  }
  computeBoxes()
  window.setTimeout(computeBoxes, 220)
  searchPulseTimer = window.setTimeout(() => {
    if (seq === searchPulseSeq) searchPulseBoxes.value = []
    searchPulseTimer = undefined
  }, 1850)
}

defineExpose({ scrollToNote, scrollToHeading, highlightSearchTerm, getBodyEl })
</script>
<template>
  <div v-if="frameworkOptions.length > 1" class="framework-bar" role="region" aria-label="版本切换">
    <div class="framework-bar-left">
      <span class="framework-bar-label">切换版本</span>
      <div class="framework-pills" role="tablist" aria-label="全局版本选择">
        <button
          v-for="fw in frameworkOptions"
          :key="fw"
          type="button"
          role="tab"
          class="framework-pill"
          :class="{ active: activeFramework === fw }"
          :aria-selected="activeFramework === fw"
          @click="selectFramework(fw)"
        >
          {{ fw }}
        </button>
      </div>
    </div>
    <button
      type="button"
      class="btn-ghost btn-sm"
      :aria-pressed="showLocalTabs"
      @click="toggleLocalTabs"
    >
      {{ showLocalTabs ? '隐藏局部标签' : '对比模式' }}
    </button>
  </div>

  <div v-if="reanchoringNote" class="reanchor-banner-dock" data-snapshot-ui="true">
    <div class="reanchor-banner" role="status" aria-live="polite">
      <div class="reanchor-banner-text">
        <AppIcon name="highlighter" :size="14" />
        <span>
          正在为「{{ reanchoringNote.quote.slice(0, 26) }}{{ reanchoringNote.quote.length > 26 ? '…' : '' }}」重新划选位置 — 请在正文划选新文本或点击图片/公式，按 Esc 取消
        </span>
      </div>
      <button type="button" class="btn-ghost btn-sm" @click="emit('cancel-reanchor')">取消</button>
    </div>
  </div>

  <div ref="host" class="annotated-snapshot" :class="{ 'is-reanchoring': !!reanchoringNote }" @mouseleave="scheduleHideHover">
    <div class="highlight-layer" aria-hidden="true">
      <div
        v-for="r in highlights"
        :key="r.key"
        class="highlight-rect"
        :data-color="r.color"
        :data-style="r.style"
        :class="{
          active: activeNoteId === r.noteId || activePopoverNote?.id === r.noteId,
          'is-object': r.isObject,
          'is-cloze': r.cloze,
        }"
        :style="{ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }"
      />
    </div>

    <div v-if="searchPulseBoxes.length" class="search-pulse-layer" aria-hidden="true">
      <div
        v-for="r in searchPulseBoxes"
        :key="r.key"
        class="search-pulse-rect"
        :style="{
          left: Math.max(0, r.left - 3) + 'px',
          top: Math.max(0, r.top - 2) + 'px',
          width: r.width + 6 + 'px',
          height: r.height + 4 + 'px',
        }"
      />
    </div>

    <div
      ref="body"
      class="snapshot"
      @scroll.capture="schedule(); onViewportScrollOrResize()"
      @pointerup="captureSelection"
      @keyup="captureSelection"
      @pointerover="onPointerOver"
      @pointerout="onPointerOut"
      @keydown="tabKey"
      @click="follow"
      @dblclick="onDoubleClick"
      @load.capture="schedule"
    />

    <div v-if="selfTestMode && clozeRects.length" class="cloze-layer" role="group" aria-label="挖空遮罩">
      <button
        v-for="r in clozeRects"
        :key="'cloze-' + r.key"
        type="button"
        class="cloze-mask"
        :data-color="r.color"
        :data-cloze-id="r.noteId"
        :data-revealed="isClozeRevealed(r.noteId) ? 'true' : 'false'"
        :class="{
          'is-revealed': isClozeRevealed(r.noteId),
          'is-hovered': hoveredClozeId === r.noteId,
          'is-object': r.isObject,
        }"
        :aria-pressed="isClozeRevealed(r.noteId)"
        :aria-label="isClozeRevealed(r.noteId) ? '已揭晓，点击重新遮盖' : '挖空遮罩，点击揭晓'"
        :title="isClozeRevealed(r.noteId) ? '点击重新遮盖' : '点击揭晓答案'"
        :style="{
          left: Math.max(0, r.left - 2) + 'px',
          top: Math.max(0, r.top - 2) + 'px',
          width: r.width + 4 + 'px',
          height: r.height + 4 + 'px',
        }"
        @mouseenter="hoveredClozeId = r.noteId"
        @mouseleave="hoveredClozeId = hoveredClozeId === r.noteId ? null : hoveredClozeId"
        @click.stop="emit('toggle-cloze-reveal', r.noteId)"
      >
        <span
          v-if="!isClozeRevealed(r.noteId) && r.showClozeHint && r.width >= 52 && r.height >= 16"
          class="cloze-mask-hint"
        >
          点击揭晓
        </span>
      </button>
    </div>

    <template v-for="m in markers" :key="m.id">
      <button
        v-if="m.hasNote && !isHiddenCloze(m.id)"
        type="button"
        class="passage-marker"
        :data-color="m.color"
        :class="{ active: activeNoteId === m.id }"
        :style="{ left: m.left + 'px', top: m.top + 'px' }"
        :aria-pressed="activeNoteId === m.id"
        aria-label="展开原文便利贴"
        title="查看便利贴"
        @click="emit('open-note', notes.find(n => n.id === m.id)!)"
      >
        <AppIcon name="sticky-note" :size="11" />
      </button>
      <button
        v-else-if="!isHiddenCloze(m.id)"
        type="button"
        class="passage-marker-dot"
        :data-color="m.color"
        :class="{ active: activePopoverNote?.id === m.id }"
        :style="{ left: m.left + 'px', top: m.top + 'px' }"
        :aria-pressed="activePopoverNote?.id === m.id"
        aria-label="编辑标注"
        title="编辑高亮标注"
        @click.stop="openNotePopover(notes.find(n => n.id === m.id)!, { left: m.left, top: Math.max(0, m.top - 14), right: m.left + 12, bottom: m.top })"
      />
    </template>

    <Teleport to="body">
      <div
        v-if="selectionBar"
        ref="selectionToolbarEl"
        class="selection-toolbar"
        :data-below="selectionBar.below"
        role="toolbar"
        aria-label="选区操作"
        :style="{ left: selectionBar.left + 'px', top: selectionBar.top + 'px' }"
        @mousedown.prevent
      >
      <div class="toolbar-swatches" role="group" aria-label="高亮颜色">
        <button
          v-for="c in NOTE_COLORS"
          :key="c.id"
          type="button"
          class="hl-swatch-btn"
          :data-color="c.id"
          :class="{ active: selectionExistingNote?.color === c.id }"
          :aria-label="`标注${c.label}（${c.hint}）`"
          :title="`${c.label} · ${c.hint}`"
          @click="triggerQuickHighlight(c.id)"
        />
      </div>
      <div class="toolbar-styles" role="group" aria-label="标注样式">
        <button
          v-for="s in NOTE_STYLES"
          :key="s.id"
          type="button"
          class="toolbar-icon-btn"
          :class="{ active: (selectionExistingNote?.style ?? preferredStyle) === s.id }"
          :aria-pressed="(selectionExistingNote?.style ?? preferredStyle) === s.id"
          :aria-label="`样式：${s.label}`"
          :title="s.label"
          @click="setPreferredStyle(s.id)"
        >
          <AppIcon :name="s.id === 'highlight' ? 'highlighter' : s.id === 'underline' ? 'underline' : 'wavy'" :size="13" />
        </button>
      </div>
      <span class="toolbar-divider" aria-hidden="true" />
      <button type="button" class="toolbar-action-btn" @click="triggerTextAnnotate">
        <AppIcon name="sticky-note" :size="13" />
        <span>写便利贴</span>
      </button>
      <button
        type="button"
        class="toolbar-action-btn"
        :class="{ active: !!selectionExistingNote?.cloze }"
        :aria-pressed="!!selectionExistingNote?.cloze"
        :title="selectionExistingNote?.cloze ? '取消挖空自测遮罩' : '将选区设为挖空自测遮罩'"
        @click="triggerQuickCloze"
      >
        <AppIcon name="eye-off" :size="13" />
        <span>挖空自测</span>
      </button>
      <button
        type="button"
        class="toolbar-action-btn"
        aria-label="引用到笔记"
        title="引用到本章学习笔记"
        @click="triggerQuoteToNote"
      >
        <AppIcon name="quote" :size="13" />
        <span>引用</span>
      </button>
      <button
        type="button"
        class="toolbar-action-btn"
        aria-label="复制为 Markdown / LaTeX"
        title="复制为 Markdown / LaTeX"
        @click="copySelectedMarkdown"
      >
        <AppIcon name="copy" :size="13" />
        <span>复制</span>
      </button>
      <button
        v-if="selectionLookupQuery"
        type="button"
        class="toolbar-action-btn toolbar-dict-btn"
        aria-label="英文查词"
        title="查询离线词典与英美发音"
        @click="triggerDictionaryLookup"
      >
        <AppIcon name="dictionary" :size="13" />
        <span>查词</span>
      </button>
      <template v-if="selectionOverlappingNotes.length">
        <span class="toolbar-divider" aria-hidden="true" />
        <button
          type="button"
          class="toolbar-action-btn danger"
          :title="selectionOverlappingNotes.length > 1 ? `清除选区命中的 ${selectionOverlappingNotes.length} 条标记` : '清除此选区的已有标记'"
          @click="triggerClearSelectionNotes"
        >
          <AppIcon name="eraser" :size="13" />
          <span>{{ selectionOverlappingNotes.length > 1 ? `清除标记 (${selectionOverlappingNotes.length})` : '清除标记' }}</span>
        </button>
      </template>
    </div>

    <div
      v-if="notePopover && activePopoverNote"
      ref="notePopoverEl"
      class="annotation-popover"
      :data-below="notePopover.below"
      role="toolbar"
      aria-label="标注操作"
      :style="{ left: notePopover.left + 'px', top: notePopover.top + 'px' }"
    >
      <div class="annotation-popover-row">
        <div class="toolbar-swatches" role="group" aria-label="切换标注颜色">
          <button
            v-for="c in NOTE_COLORS"
            :key="c.id"
            type="button"
            class="hl-swatch-btn"
            :data-color="c.id"
            :class="{ active: activePopoverNote.color === c.id }"
            :aria-pressed="activePopoverNote.color === c.id"
            :aria-label="`改为${c.label}`"
            :title="`${c.label} · ${c.hint}`"
            @click="updatePopoverNote({ color: c.id })"
          />
        </div>
        <div class="toolbar-styles" role="group" aria-label="切换标注样式">
          <button
            v-for="s in NOTE_STYLES"
            :key="s.id"
            type="button"
            class="toolbar-icon-btn"
            :class="{ active: activePopoverNote.style === s.id }"
            :aria-pressed="activePopoverNote.style === s.id"
            :aria-label="`改为${s.label}`"
            :title="s.label"
            @click="updatePopoverNote({ style: s.id })"
          >
            <AppIcon :name="s.id === 'highlight' ? 'highlighter' : s.id === 'underline' ? 'underline' : 'wavy'" :size="13" />
          </button>
        </div>
        <span class="toolbar-divider" aria-hidden="true" />
        <button
          type="button"
          class="toolbar-action-btn"
          :class="{ active: !!activePopoverNote.cloze }"
          :aria-pressed="!!activePopoverNote.cloze"
          :title="activePopoverNote.cloze ? '取消挖空自测' : '设为挖空自测'"
          @click="updatePopoverNote({ cloze: !activePopoverNote.cloze })"
        >
          <AppIcon name="eye-off" :size="13" />
          <span>挖空自测</span>
        </button>
        <button
          type="button"
          class="toolbar-action-btn"
          :class="{ active: popoverShowTags || activePopoverNote.tags.length > 0 }"
          :aria-pressed="popoverShowTags"
          @click="popoverShowTags = !popoverShowTags"
        >
          <AppIcon name="tag" :size="13" />
          <span>{{ activePopoverNote.tags.length ? `标签(${activePopoverNote.tags.length})` : '标签' }}</span>
        </button>
        <button type="button" class="toolbar-action-btn" @click="openNoteFromPopover">
          <AppIcon name="sticky-note" :size="13" />
          <span>{{ activePopoverNote.content.trim() ? '编辑便利贴' : '写便利贴' }}</span>
        </button>
        <button
          type="button"
          class="toolbar-action-btn danger"
          aria-label="清除标记"
          title="清除标记"
          @click="deleteNoteFromPopover"
        >
          <AppIcon name="eraser" :size="13" />
          <span>清除标记</span>
        </button>
      </div>

      <div v-if="popoverShowTags" class="annotation-popover-tags">
        <div class="tag-chip-row">
          <button
            v-for="tag in SUGGESTED_TAGS"
            :key="tag"
            type="button"
            class="tag-chip"
            :class="{ active: activePopoverNote.tags.includes(tag) }"
            :aria-pressed="activePopoverNote.tags.includes(tag)"
            @click="togglePopoverTag(tag)"
          >
            #{{ tag }}
          </button>
          <button
            v-for="tag in activePopoverNote.tags.filter(t => !SUGGESTED_TAGS.includes(t))"
            :key="'custom-' + tag"
            type="button"
            class="tag-chip active"
            :aria-label="`移除标签 ${tag}`"
            @click="togglePopoverTag(tag)"
          >
            #{{ tag }} ×
          </button>
        </div>
        <input
          v-model="popoverTagInput"
          type="text"
          class="popover-tag-input"
          aria-label="自定义标签"
          placeholder="输入自定义标签后回车…"
          @keydown.enter.prevent="addPopoverCustomTag"
        />
      </div>
    </div>
    </Teleport>

    <button
      v-if="hoveredObject && !selectionBar && !notePopover"
      type="button"
      class="object-annotate-btn"
      aria-label="批注此对象"
      :style="{ left: hoveredObject.left + 'px', top: hoveredObject.top + 'px' }"
      @mouseenter="cancelHideHover"
      @mouseleave="scheduleHideHover"
      @click.stop="annotateHoveredObject"
    >
      <AppIcon name="highlighter" :size="12" />
      <span>批注</span>
    </button>

    <div
      v-if="previewCard"
      class="link-preview-card"
      :data-kind="previewCard.data.kind"
      :data-placement="previewCard.placement"
      role="tooltip"
      aria-label="引用预览"
      :style="{ left: previewCard.left + 'px', top: previewCard.top + 'px' }"
      @mouseenter="cancelHideLinkPreview"
      @mouseleave="scheduleHideLinkPreview"
    >
      <div v-if="previewCard.data.sourceTitle" class="link-preview-source">
        <AppIcon name="book-open" :size="12" />
        <span>{{ previewCard.data.sourceTitle }}</span>
      </div>
      <div ref="previewBodyEl" class="link-preview-body snapshot" />
    </div>

    <DictionaryCard
      v-if="dictionaryCard"
      :query="dictionaryCard.query"
      :anchor-rect="dictionaryCard.anchorRect"
      :preferred-accent="dictionaryConfig.accent"
      :source-id="sourceId ?? page?.sourceId ?? null"
      :page-id="page?.id ?? null"
      :page-title="page?.title || title"
      :context-snippet="dictionaryCard.contextSnippet"
      @close="dictionaryCard = null"
      @append-to-note="emit('append-to-note', $event)"
      @vocab-change="emit('vocab-change')"
    />
  </div>
</template>
