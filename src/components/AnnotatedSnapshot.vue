<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { ContentPage, SelectionNote } from '../types/library'
import { annotatableObjectSelector, PassageIndex, type Passage } from '../lib/selectionAnchor'
import { typesetSnapshot } from '../lib/math'
import { highlightCodeBlocks } from '../lib/codeHighlight'
import { resolveLinkPreview, type LinkPreviewData } from '../lib/linkPreview'
import { SnapshotTabs } from '../lib/snapshotTabs'
import { extractToc, type TocItem } from '../lib/chapterTree'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  title: string
  page?: ContentPage | null
  pages?: ContentPage[]
  html: string
  notes: SelectionNote[]
  activeNoteId?: string | null
  followLink: (url: URL) => boolean
}>()

const emit = defineEmits<{
  annotate: [payload: { passage: Passage; existing?: SelectionNote }]
  'open-note': [note: SelectionNote]
  'toc-change': [items: TocItem[]]
  'variant-change': [payload: { active: string; options: string[]; noteVariants: Record<string, string> }]
}>()

const { showToast } = useToast()
const host = ref<HTMLElement>()
const body = ref<HTMLElement>()

const markers = ref<Array<{ id: string; left: number; top: number }>>([])
const highlights = ref<Array<{ key: string; noteId: string; left: number; top: number; width: number; height: number; isObject?: boolean }>>([])
const selectionBar = shallowRef<{ left: number; top: number; below: boolean; passage: Passage; existing?: SelectionNote } | null>(null)
const hoveredObject = shallowRef<{ left: number; top: number; atom: Element } | null>(null)
const frameworkOptions = ref<string[]>([])
const activeFramework = ref('')
const showLocalTabs = ref(false)
const previewCard = shallowRef<{ data: LinkPreviewData; left: number; top: number; placement: 'above' | 'below' } | null>(null)
const previewBodyEl = ref<HTMLElement>()

let tabs: SnapshotTabs | undefined
let index: PassageIndex | undefined
let resize: ResizeObserver | undefined
let frame = 0
let hideHoverTimer: number | undefined
let linkShowTimer: number | undefined
let linkHideTimer: number | undefined
let linkSeq = 0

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

function layout() {
  if (!index || !host.value) return
  const placedMarkers: typeof markers.value = []
  const placedRects: typeof highlights.value = []

  for (const note of props.notes) {
    const start = index.locate(note.anchor, note.quote)
    if (start === null) continue
    const len = (note.anchor?.exact ?? note.quote).length
    const rects = index.rects(start, len)
    rects.forEach((r, idx) => {
      const box = relativeBox(r)
      const padX = r.isObject ? 3 : 2
      const padY = r.isObject ? 3 : 1
      placedRects.push({
        key: `${note.id}-${idx}`,
        noteId: note.id,
        left: Math.max(0, box.left - padX),
        top: Math.max(0, box.top - padY),
        width: box.width + padX * 2,
        height: box.height + padY * 2,
        isObject: r.isObject,
      })
    })

    const endRect = index.endRect(start, len)
    if (!endRect || (!endRect.height && !endRect.width)) continue
    const box = relativeBox(endRect)
    const pos = {
      left: Math.min(Math.max(0, box.right + 2), Math.max(0, box.hostWidth - 20)),
      top: box.bottom,
    }
    const endpoint = index.nodeAt(start + len - 1)
    if (endpoint instanceof Element) {
      pos.left = Math.max(0, pos.left - 19)
      pos.top += 5
    }
    while (placedMarkers.some(m => Math.abs(m.top - pos.top) < 17 && Math.abs(m.left - pos.left) < 17)) {
      pos.top += 18
    }
    placedMarkers.push({ id: note.id, ...pos })
  }

  markers.value = placedMarkers
  highlights.value = placedRects
  emitVariantInfo()
}

function emitVariantInfo() {
  const noteVariants: Record<string, string> = {}
  if (index && tabs && frameworkOptions.value.length > 1) {
    for (const note of props.notes) {
      const start = index.locate(note.anchor, note.quote)
      if (start === null) continue
      const node = index.nodeAt(start)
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
  body.value.innerHTML = props.html
  const first = body.value.querySelector('h1')
  if (first?.textContent?.trim() === props.title.trim()) first.classList.add('article-title')
  typesetSnapshot(body.value)
  highlightCodeBlocks(body.value)
  tabs = new SnapshotTabs(body.value)
  frameworkOptions.value = [...tabs.frameworkOptions]
  activeFramework.value = tabs.activeFramework
  showLocalTabs.value = false
  index = new PassageIndex(body.value)
  selectionBar.value = null
  hoveredObject.value = null
  previewCard.value = null
  emit('toc-change', extractToc(body.value))
  layout()
}

watch(() => props.html, prepare, { flush: 'post' })
watch(() => props.notes, schedule, { flush: 'post' })

function onDocumentPointerDown(event: MouseEvent) {
  if (selectionBar.value && event.target instanceof Element && !event.target.closest('.selection-toolbar')) {
    selectionBar.value = null
  }
}

function onDocumentPointerUp(event: PointerEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest('.selection-toolbar, .object-annotate-btn, .companion-rail, .catalog-rail, .app-bar, dialog')
  ) {
    return
  }
  captureSelection(event)
}

onMounted(() => {
  prepare()
  resize = new ResizeObserver(schedule)
  if (host.value) resize.observe(host.value)
  void document.fonts.ready.then(schedule)
  document.addEventListener('pointerdown', onDocumentPointerDown)
  document.addEventListener('pointerup', onDocumentPointerUp)
})

let previewObserver: { disconnect(): void } | undefined
watch(previewCard, card => {
  if (!card) previewObserver?.disconnect()
})
onBeforeUnmount(() => {
  previewObserver?.disconnect()
  resize?.disconnect()
  cancelAnimationFrame(frame)
  window.clearTimeout(hideHoverTimer)
  window.clearTimeout(linkShowTimer)
  window.clearTimeout(linkHideTimer)
  document.removeEventListener('pointerdown', onDocumentPointerDown)
  document.removeEventListener('pointerup', onDocumentPointerUp)
})

function findExistingNote(passage: Passage) {
  if (!index) return undefined
  const { start, exact } = passage.anchor
  return props.notes.find(n => (n.anchor?.exact ?? n.quote) === exact && index!.locate(n.anchor, n.quote) === start)
}

function captureSelection(event: PointerEvent | KeyboardEvent) {
  if (!index || !body.value || !host.value) return
  if (event instanceof KeyboardEvent && !event.shiftKey && event.key !== 'Shift') return
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) {
    selectionBar.value = null
    return
  }
  const rawRange = selection.getRangeAt(0)
  let range = rawRange
  if (!body.value.contains(rawRange.commonAncestorContainer)) {
    if (!rawRange.intersectsNode(body.value)) {
      selectionBar.value = null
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
      return
    }
    range = clamped
  }
  const passage = index.capture(range)
  if (!passage) {
    selectionBar.value = null
    return
  }
  const rect = range.getBoundingClientRect()
  const box = relativeBox(rect)
  const center = Math.min(Math.max(76, box.left + box.width / 2), Math.max(76, box.hostWidth - 76))
  const below = box.top < 46
  const top = below ? box.bottom + 8 : box.top - 8
  selectionBar.value = { left: center, top, below, passage, existing: findExistingNote(passage) }
}

function triggerTextAnnotate() {
  const bar = selectionBar.value
  if (!bar) return
  selectionBar.value = null
  window.getSelection()?.removeAllRanges()
  emit('annotate', { passage: bar.passage, existing: bar.existing })
}

function copySelectedText() {
  const bar = selectionBar.value
  if (!bar) return
  void navigator.clipboard.writeText(bar.passage.quote).then(
    () => showToast('已复制选中文字', 'success'),
    () => showToast('复制失败', 'error'),
  )
  selectionBar.value = null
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
  const atom = outermostObject(event.target)
  if (!atom) return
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
  const tab = event.target.closest('[role="tab"]')
  if (tab && tabs?.activate(tab)) {
    event.preventDefault()
    schedule()
    return
  }
  const copy = event.target.closest<HTMLButtonElement>('.code-copy-button')
  if (copy) {
    const code = copy.parentElement?.querySelector('pre code')
    if (code) {
      void navigator.clipboard.writeText(code.textContent || '').then(
        () => {
          copy.dataset.feedback = '已复制'
          showToast('代码已复制', 'success')
          window.setTimeout(() => { delete copy.dataset.feedback }, 1800)
        },
        () => { copy.dataset.feedback = '复制失败' },
      )
    }
    return
  }
  const anchor = event.target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return
  previewCard.value = null
  if (props.followLink(new URL(anchor.href))) event.preventDefault()
}

function scrollToNote(note: SelectionNote) {
  if (!index || !host.value) return
  const pos = index.locate(note.anchor, note.quote)
  const node = pos !== null ? index.nodeAt(pos) : undefined
  if (node && tabs) {
    tabs.reveal(node)
    activeFramework.value = tabs.activeFramework
    layout()
  }
  const target = node instanceof Element ? node : node?.parentElement
  target?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

function scrollToHeading(id: string) {
  const el = body.value?.querySelector('#' + CSS.escape(id))
  el?.scrollIntoView({ block: 'start', behavior: 'smooth' })
}

defineExpose({ scrollToNote, scrollToHeading })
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

  <div ref="host" class="annotated-snapshot" @mouseleave="scheduleHideHover">
    <div class="highlight-layer" aria-hidden="true">
      <div
        v-for="r in highlights"
        :key="r.key"
        class="highlight-rect"
        :class="{ active: activeNoteId === r.noteId, 'is-object': r.isObject }"
        :style="{ left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' }"
      />
    </div>

    <div
      ref="body"
      class="snapshot"
      @pointerup="captureSelection"
      @keyup="captureSelection"
      @pointerover="onPointerOver"
      @pointerout="onPointerOut"
      @keydown="tabKey"
      @click="follow"
      @load.capture="schedule"
    />

    <button
      v-for="m in markers"
      :key="m.id"
      type="button"
      class="passage-marker"
      :class="{ active: activeNoteId === m.id }"
      :style="{ left: m.left + 'px', top: m.top + 'px' }"
      :aria-pressed="activeNoteId === m.id"
      aria-label="展开原文便利贴"
      title="查看便利贴"
      @click="emit('open-note', notes.find(n => n.id === m.id)!)"
    >
      <AppIcon name="sticky-note" :size="11" />
    </button>

    <div
      v-if="selectionBar"
      class="selection-toolbar"
      :data-below="selectionBar.below"
      role="toolbar"
      aria-label="选区操作"
      :style="{ left: selectionBar.left + 'px', top: selectionBar.top + 'px' }"
      @mousedown.prevent
    >
      <button type="button" @click="triggerTextAnnotate">
        <AppIcon name="highlighter" :size="13" />
        <span>写便利贴</span>
      </button>
      <button type="button" @click="copySelectedText">
        <AppIcon name="copy" :size="13" />
        <span>复制</span>
      </button>
    </div>

    <button
      v-if="hoveredObject"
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
  </div>
</template>
