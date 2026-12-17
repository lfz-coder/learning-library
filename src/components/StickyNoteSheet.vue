<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { SelectionNote } from '../types/library'
import type { Passage } from '../lib/selectionAnchor'
import NoteEditor from './NoteEditor.vue'
import QuoteText from './QuoteText.vue'
import AppIcon from './AppIcon.vue'

export interface StickyNoteDraft {
  key: number
  passage: Passage | null
  note?: SelectionNote
}

const props = defineProps<{
  draft: StickyNoteDraft | null
  notes: SelectionNote[]
  noteVariants?: Record<string, string>
  saveSelection: (passage: Passage | null, content: string, existing?: SelectionNote) => Promise<void>
  removeSelection: (id: string) => Promise<void>
}>()

const emit = defineEmits<{
  close: []
  navigate: [note: SelectionNote]
  locate: [note: SelectionNote]
}>()

const DEFAULT_WIDTH = 640
const MIN_WIDTH = 440
const MAX_WIDTH = 860
const TOP_SAFE_MIN = 64
const VISIBLE_X_MIN = 120
const VISIBLE_BOTTOM_MIN = 52
const MOBILE_BREAKPOINT = 768

const shellEl = ref<HTMLElement>()
const bodyEl = ref<HTMLElement>()
const editorRef = ref<InstanceType<typeof NoteEditor>>()

const isEditing = ref(false)
const isBusy = ref(false)
const isMobile = ref(typeof window !== 'undefined' ? window.innerWidth < MOBILE_BREAKPOINT : false)
const sheetWidth = ref(DEFAULT_WIDTH)
const pos = ref({ x: 0, y: TOP_SAFE_MIN + 16 })
const hasCustomPos = ref(false)
const isDragging = ref(false)
const isResizing = ref(false)
const isResetting = ref(false)

let resetTimer: number | null = null
let dragRaf: number | null = null
let pendingPos: { x: number; y: number } | null = null

const activeQuote = computed(() => props.draft?.passage?.quote ?? props.draft?.note?.quote ?? '')
const activeVariant = computed(() => (props.draft?.note ? props.noteVariants?.[props.draft.note.id] : undefined))

const currentIndex = computed(() => {
  const id = props.draft?.note?.id
  if (!id) return -1
  return props.notes.findIndex(n => n.id === id)
})

const hasPrev = computed(() => currentIndex.value > 0)
const hasNext = computed(() => currentIndex.value >= 0 && currentIndex.value < props.notes.length - 1)

function getViewport() {
  return {
    vw: typeof window !== 'undefined' ? window.innerWidth : 1280,
    vh: typeof window !== 'undefined' ? window.innerHeight : 800,
  }
}

function getEffectiveWidth(rawWidth = sheetWidth.value): number {
  const { vw } = getViewport()
  const maxAllowed = Math.max(320, Math.min(MAX_WIDTH, vw - 24))
  const minAllowed = Math.min(MIN_WIDTH, maxAllowed)
  return Math.round(Math.min(Math.max(rawWidth, minAllowed), maxAllowed))
}

function clampPosition(x: number, y: number, width: number) {
  const { vw, vh } = getViewport()
  const minX = -(width - VISIBLE_X_MIN)
  const maxX = vw - VISIBLE_X_MIN
  const maxY = Math.max(TOP_SAFE_MIN, vh - VISIBLE_BOTTOM_MIN)
  return {
    x: Math.round(Math.min(Math.max(x, minX), maxX)),
    y: Math.round(Math.min(Math.max(y, TOP_SAFE_MIN), maxY)),
  }
}

function computeCenterPosition(width: number, heightHint?: number) {
  const { vw, vh } = getViewport()
  const h = heightHint && heightHint > 0 ? Math.min(heightHint, Math.round(vh * 0.78)) : Math.min(440, Math.round(vh * 0.6))
  const rawX = Math.round((vw - width) / 2)
  const rawY = Math.round((vh - h) / 2)
  return clampPosition(rawX, rawY, width)
}

const effectiveWidth = computed(() => getEffectiveWidth(sheetWidth.value))

const shellStyle = computed(() => {
  if (isMobile.value) return undefined
  return {
    width: `${effectiveWidth.value}px`,
    transform: `translate3d(${pos.value.x}px, ${pos.value.y}px, 0)`,
  }
})

watch(
  () => props.draft,
  (next, prev) => {
    if (!next) {
      hasCustomPos.value = false
      isDragging.value = false
      isResizing.value = false
      return
    }
    isMobile.value = getViewport().vw < MOBILE_BREAKPOINT
    if (!prev) {
      // Fresh open: place centered
      hasCustomPos.value = false
      const w = getEffectiveWidth()
      pos.value = computeCenterPosition(w)
      void nextTick(() => {
        if (!isMobile.value && !hasCustomPos.value && shellEl.value) {
          pos.value = computeCenterPosition(getEffectiveWidth(), shellEl.value.offsetHeight)
        }
      })
    } else {
      // Switching note while already open: preserve user's position (just clamp safely)
      if (!isMobile.value) {
        pos.value = clampPosition(pos.value.x, pos.value.y, getEffectiveWidth())
      }
      void nextTick(() => {
        if (bodyEl.value) bodyEl.value.scrollTop = 0
      })
    }
  },
  { immediate: true },
)

function onWindowResize() {
  const { vw } = getViewport()
  const wasMobile = isMobile.value
  isMobile.value = vw < MOBILE_BREAKPOINT
  if (!isMobile.value && props.draft) {
    const w = getEffectiveWidth()
    if (wasMobile && !hasCustomPos.value) {
      pos.value = computeCenterPosition(w, shellEl.value?.offsetHeight)
    } else {
      pos.value = clampPosition(pos.value.x, pos.value.y, w)
    }
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return !!target.closest('button, a, input, textarea, select, [data-no-drag]')
}

function onHeaderPointerDown(event: PointerEvent) {
  if (isMobile.value || event.button !== 0 || isInteractiveTarget(event.target)) return
  event.preventDefault()

  const startPointerX = event.clientX
  const startPointerY = event.clientY
  const startPosX = pos.value.x
  const startPosY = pos.value.y
  const width = getEffectiveWidth()
  isResetting.value = false
  isDragging.value = true

  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - startPointerX
    const dy = ev.clientY - startPointerY
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
      hasCustomPos.value = true
    }
    pendingPos = clampPosition(startPosX + dx, startPosY + dy, width)
    if (dragRaf === null) {
      dragRaf = window.requestAnimationFrame(() => {
        if (pendingPos) pos.value = pendingPos
        dragRaf = null
      })
    }
  }

  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    if (dragRaf !== null) {
      window.cancelAnimationFrame(dragRaf)
      dragRaf = null
    }
    if (pendingPos) {
      pos.value = pendingPos
      pendingPos = null
    }
    isDragging.value = false
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

function onHeaderDoubleClick(event: MouseEvent) {
  if (isMobile.value || isInteractiveTarget(event.target)) return
  hasCustomPos.value = false
  isResetting.value = true
  pos.value = computeCenterPosition(getEffectiveWidth(), shellEl.value?.offsetHeight)
  if (resetTimer !== null) window.clearTimeout(resetTimer)
  resetTimer = window.setTimeout(() => {
    isResetting.value = false
    resetTimer = null
  }, 260)
}

function onResizePointerDown(event: PointerEvent) {
  if (isMobile.value || event.button !== 0) return
  event.preventDefault()
  event.stopPropagation()

  const startPointerX = event.clientX
  const startWidth = getEffectiveWidth()
  isResizing.value = true

  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - startPointerX
    const nextW = getEffectiveWidth(startWidth + dx)
    sheetWidth.value = nextW
    pos.value = clampPosition(pos.value.x, pos.value.y, nextW)
  }

  const onUp = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onUp)
    isResizing.value = false
  }

  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', onUp)
  window.addEventListener('pointercancel', onUp)
}

async function handleClose() {
  if (isBusy.value) return
  if (editorRef.value) {
    await editorRef.value.requestClose()
    return
  }
  emit('close')
}

async function stepNote(delta: -1 | 1) {
  if (isBusy.value || currentIndex.value < 0) return
  const nextNote = props.notes[currentIndex.value + delta]
  if (!nextNote) return
  if (editorRef.value) {
    const ok = await editorRef.value.confirmDiscardIfDirty()
    if (!ok) return
  }
  emit('navigate', nextNote)
}

function toggleEditMode() {
  if (isBusy.value || !editorRef.value) return
  if (isEditing.value) {
    void editorRef.value.exitEdit()
  } else {
    editorRef.value.enterEdit()
  }
}

function handleDelete() {
  if (isBusy.value || !editorRef.value) return
  void editorRef.value.requestDelete()
}

function saveDraft(content: string) {
  const active = props.draft!
  return props.saveSelection(active.passage, content, active.note)
}

function removeDraft() {
  return props.removeSelection(props.draft!.note!.id)
}

function onGlobalKeydown(event: KeyboardEvent) {
  if (!props.draft || event.key !== 'Escape' || event.defaultPrevented) return
  if (document.querySelector('dialog[open]')) return
  if (isBusy.value) return
  event.preventDefault()
  void handleClose()
}

onMounted(() => {
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('keydown', onGlobalKeydown)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('keydown', onGlobalKeydown)
  if (resetTimer !== null) window.clearTimeout(resetTimer)
  if (dragRaf !== null) window.cancelAnimationFrame(dragRaf)
})
</script>
<template>
  <Transition name="sticky-sheet-pop">
    <div
      v-if="draft"
      ref="shellEl"
      class="sticky-sheet-shell"
      :class="{
        'is-mobile': isMobile,
        'is-dragging': isDragging,
        'is-resizing': isResizing,
        'is-resetting': isResetting,
      }"
      :style="shellStyle"
      role="region"
      aria-label="原文便利贴"
    >
      <div class="sticky-sheet-card">
        <header
          class="sticky-sheet-header"
          :title="isMobile ? undefined : '按住拖动浮窗，双击居中复位'"
          @pointerdown="onHeaderPointerDown"
          @dblclick="onHeaderDoubleClick"
        >
          <div class="sticky-sheet-header-left">
            <span v-if="!isMobile" class="sticky-sheet-grip" aria-hidden="true">
              <i /><i /><i /><i /><i /><i />
            </span>
            <span v-if="!draft.note" class="sticky-sheet-badge">新建便利贴</span>
            <span class="sticky-sheet-quote-summary">
              <QuoteText :quote="activeQuote" />
            </span>
            <button
              v-if="draft.note"
              type="button"
              class="sticky-sheet-locate-btn"
              data-no-drag
              title="定位回原文位置"
              aria-label="定位回原文"
              @click="emit('locate', draft.note)"
            >
              <AppIcon name="locate" :size="13" />
              <span>定位原文</span>
            </button>
          </div>

          <div class="sticky-sheet-header-right" data-no-drag>
            <div v-if="draft.note && currentIndex >= 0" class="sticky-sheet-nav" role="group" aria-label="切换便利贴">
              <button
                type="button"
                class="btn-icon sticky-sheet-icon-btn"
                aria-label="上一条便利贴"
                title="上一条"
                :disabled="!hasPrev || isBusy"
                @click="void stepNote(-1)"
              >
                <AppIcon name="chevron-left" :size="14" />
              </button>
              <span class="sticky-sheet-counter">{{ currentIndex + 1 }} / {{ notes.length }}</span>
              <button
                type="button"
                class="btn-icon sticky-sheet-icon-btn"
                aria-label="下一条便利贴"
                title="下一条"
                :disabled="!hasNext || isBusy"
                @click="void stepNote(1)"
              >
                <AppIcon name="chevron-right" :size="14" />
              </button>
            </div>

            <button
              v-if="draft.note"
              type="button"
              class="btn-ghost btn-sm sticky-sheet-mode-btn"
              :disabled="isBusy"
              @click="toggleEditMode"
            >
              <AppIcon :name="isEditing ? 'eye' : 'edit'" :size="13" />
              <span>{{ isEditing ? '阅读' : '编辑' }}</span>
            </button>

            <button
              v-if="draft.note"
              type="button"
              class="btn-icon sticky-sheet-icon-btn sticky-sheet-delete-btn"
              aria-label="删除"
              title="删除便利贴"
              :disabled="isBusy"
              @click="handleDelete"
            >
              <AppIcon name="trash" :size="14" />
            </button>

            <button
              type="button"
              class="btn-icon sticky-sheet-icon-btn"
              aria-label="关闭便利贴"
              title="关闭 (Esc)"
              :disabled="isBusy"
              @click="void handleClose()"
            >
              <AppIcon name="close" :size="15" />
            </button>
          </div>
        </header>

        <div ref="bodyEl" class="sticky-sheet-body">
          <NoteEditor
            ref="editorRef"
            :key="draft.key"
            embedded
            :quote="activeQuote"
            :edit="!!draft.passage"
            :note="draft.note"
            :variant="activeVariant"
            :save="saveDraft"
            :remove="removeDraft"
            @close="emit('close')"
            @editing-change="isEditing = $event"
            @busy-change="isBusy = $event"
          />
        </div>

        <div
          v-if="!isMobile"
          class="sticky-sheet-resize-edge"
          aria-hidden="true"
          title="拖拽调整宽度"
          @pointerdown="onResizePointerDown"
        />
        <div
          v-if="!isMobile"
          class="sticky-sheet-resize-corner"
          aria-hidden="true"
          title="拖拽调整宽度"
          @pointerdown="onResizePointerDown"
        />
      </div>
    </div>
  </Transition>
</template>
