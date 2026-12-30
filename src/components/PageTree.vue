<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { ContentPage } from '../types/library'
import { ancestorIds, chapterIndex, buildTreeRows, resolveParentMap } from '../lib/chapterTree'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  index: ReturnType<typeof chapterIndex>
  open: boolean
  descending: boolean
  pages: ContentPage[]
  selected: ContentPage | null
  loading: boolean
  error: string
  searching?: boolean
  filterMode?: 'all' | 'bookmarked' | 'review'
  bookmarkedIds?: Set<string>
  reviewIds?: Set<string>
  progressMap?: Record<string, number>
}>()

const RING_CIRCUMFERENCE = 2 * Math.PI * 3.8

function pageProgress(pageId: string): number {
  const raw = props.progressMap?.[pageId] ?? 0
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0
}

function progressState(pct: number): 'empty' | 'partial' | 'done' {
  if (pct >= 100) return 'done'
  if (pct > 0) return 'partial'
  return 'empty'
}

function ringDashOffset(pct: number): string {
  const clamped = Math.max(1, Math.min(99, pct))
  return (RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(2)
}

const emit = defineEmits<{
  select: [page: ContentPage]
  'add-child': [page: ContentPage]
  edit: [page: ContentPage]
  remove: [page: ContentPage]
  reorder: [payload: { pageId: string; parentId: string | null; siblingIds: string[] }]
}>()

const DRAG_MIME = 'application/x-learning-chapter-id'
const navRef = ref<HTMLElement>()
const collapsed = ref(new Set<string>())
const rows = computed(() => !collapsed.value.size || props.searching
  ? props.index : chapterIndex(buildTreeRows(props.pages, collapsed.value, false)))
const stride = 34
const scrollTop = ref(0)
const height = ref(800)
const virtual = computed(() => rows.value.length > 48)
const windowCount = computed(() => virtual.value ? Math.ceil(height.value / stride) + 11 : rows.value.length)
const start = computed(() => {
  if (!virtual.value) return 0
  const maxStart = Math.max(0, rows.value.length - windowCount.value)
  return Math.min(maxStart, Math.max(0, Math.floor(scrollTop.value / stride) - 5))
})
const windowRows = computed(() => {
  const index = rows.value
  const count = windowCount.value
  return Array.from({ length: Math.max(0, Math.min(count, index.length - start.value)) },
    (_, i) => index.at(start.value + i, props.descending))
})
watch(() => rows.value.length, len => {
  const nav = navRef.value
  if (!nav || !virtual.value) return
  const maxTop = Math.max(0, len * stride + 16 - nav.clientHeight)
  if (nav.scrollTop > maxTop) {
    nav.scrollTop = maxTop
    scrollTop.value = nav.scrollTop
  }
}, { flush: 'post' })
watch(navRef, (nav, _, cleanup) => {
  if (!nav) return
  const resize = new ResizeObserver(() => {
    const opening = !height.value && nav.clientHeight
    height.value = nav.clientHeight
    if (opening) centerActiveRow(false)
  })
  resize.observe(nav)
  cleanup(() => resize.disconnect())
})
const dragEnabled = computed(() => !props.searching && !props.loading)

type DropZone = 'before' | 'inside' | 'after'
const draggedId = ref<string | null>(null)
const dropTarget = ref<{ id: string; zone: DropZone } | null>(null)
let autoExpandTimer: number | undefined
let autoExpandId: string | null = null
let edgeScrollRaf = 0
let edgeScrollDelta = 0

function clearAutoExpand() {
  if (autoExpandTimer !== undefined) {
    window.clearTimeout(autoExpandTimer)
    autoExpandTimer = undefined
  }
  autoExpandId = null
}

function stopEdgeScroll() {
  edgeScrollDelta = 0
  if (edgeScrollRaf) {
    cancelAnimationFrame(edgeScrollRaf)
    edgeScrollRaf = 0
  }
}

function stepEdgeScroll() {
  const nav = navRef.value
  if (!nav || !edgeScrollDelta || !draggedId.value) {
    stopEdgeScroll()
    return
  }
  nav.scrollTop += edgeScrollDelta
  edgeScrollRaf = requestAnimationFrame(stepEdgeScroll)
}

function updateEdgeScroll(clientY: number) {
  const nav = navRef.value
  if (!nav || !draggedId.value) {
    stopEdgeScroll()
    return
  }
  const rect = nav.getBoundingClientRect()
  const edge = 32
  if (clientY < rect.top + edge) {
    edgeScrollDelta = -Math.max(2, Math.round(((rect.top + edge - clientY) / edge) * 9))
  } else if (clientY > rect.bottom - edge) {
    edgeScrollDelta = Math.max(2, Math.round(((clientY - (rect.bottom - edge)) / edge) * 9))
  } else {
    stopEdgeScroll()
    return
  }
  if (!edgeScrollRaf) {
    edgeScrollRaf = requestAnimationFrame(stepEdgeScroll)
  }
}

function resetDragState() {
  draggedId.value = null
  dropTarget.value = null
  clearAutoExpand()
  stopEdgeScroll()
}

function isInvalidDropTarget(sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return true
  return ancestorIds(props.pages, targetId).includes(sourceId)
}

function onRowDragStart(event: DragEvent, page: ContentPage) {
  if (!dragEnabled.value) {
    event.preventDefault()
    return
  }
  const origin = event.target as HTMLElement | null
  if (origin?.closest('.tree-actions, .tree-toggle')) {
    event.preventDefault()
    return
  }
  draggedId.value = page.id
  dropTarget.value = null
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(DRAG_MIME, page.id)
    event.dataTransfer.setData('text/plain', page.title)
  }
}

function onRowDragOver(event: DragEvent, row: { page: ContentPage; folder: boolean; expanded: boolean }) {
  if (!dragEnabled.value || !draggedId.value) return
  if (isInvalidDropTarget(draggedId.value, row.page.id)) {
    dropTarget.value = null
    clearAutoExpand()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'none'
    return
  }
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
  updateEdgeScroll(event.clientY)

  const el = event.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  const ratio = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5
  const zone: DropZone = ratio < 0.25 ? 'before' : ratio > 0.75 ? 'after' : 'inside'

  if (!dropTarget.value || dropTarget.value.id !== row.page.id || dropTarget.value.zone !== zone) {
    dropTarget.value = { id: row.page.id, zone }
  }

  if (zone === 'inside' && row.folder && !row.expanded) {
    if (autoExpandId !== row.page.id) {
      clearAutoExpand()
      autoExpandId = row.page.id
      autoExpandTimer = window.setTimeout(() => {
        const next = new Set(collapsed.value)
        next.delete(row.page.id)
        collapsed.value = next
        autoExpandTimer = undefined
        autoExpandId = null
      }, 450)
    }
  } else {
    clearAutoExpand()
  }
}

function onRowDragLeave(event: DragEvent, pageId: string) {
  const current = event.currentTarget as HTMLElement | null
  const related = event.relatedTarget as Node | null
  if (current && related && current.contains(related)) return
  if (dropTarget.value?.id === pageId) {
    dropTarget.value = null
  }
  if (autoExpandId === pageId) {
    clearAutoExpand()
  }
}

function onRowDrop(event: DragEvent, targetPage: ContentPage) {
  event.preventDefault()
  const sourceId = draggedId.value || event.dataTransfer?.getData(DRAG_MIME) || null
  const currentDrop = dropTarget.value
  resetDragState()
  if (!dragEnabled.value || !sourceId || !currentDrop || currentDrop.id !== targetPage.id) return
  if (isInvalidDropTarget(sourceId, targetPage.id)) return

  const parentMap = resolveParentMap(props.pages)
  const currentParent = parentMap.get(sourceId) ?? null
  let nextParent: string | null
  let siblingIds: string[]

  if (currentDrop.zone === 'inside') {
    nextParent = targetPage.id
    const existingChildren = props.pages
      .filter(p => (parentMap.get(p.id) ?? null) === nextParent && p.id !== sourceId)
      .map(p => p.id)
    siblingIds = props.descending ? [sourceId, ...existingChildren] : [...existingChildren, sourceId]
    if (collapsed.value.has(targetPage.id)) {
      const next = new Set(collapsed.value)
      next.delete(targetPage.id)
      collapsed.value = next
    }
  } else {
    nextParent = parentMap.get(targetPage.id) ?? null
    const siblings = props.pages
      .filter(p => (parentMap.get(p.id) ?? null) === nextParent && p.id !== sourceId)
      .map(p => p.id)
    const targetIdx = siblings.indexOf(targetPage.id)
    if (targetIdx < 0) return
    const insertIdx = (currentDrop.zone === 'before') !== props.descending ? targetIdx : targetIdx + 1
    siblingIds = [...siblings.slice(0, insertIdx), sourceId, ...siblings.slice(insertIdx)]
  }

  // Skip no-op drops
  if (nextParent === currentParent) {
    const oldSiblings = props.pages
      .filter(p => (parentMap.get(p.id) ?? null) === currentParent)
      .map(p => p.id)
    if (
      oldSiblings.length === siblingIds.length &&
      oldSiblings.every((id, idx) => id === siblingIds[idx])
    ) {
      return
    }
  }

  emit('reorder', { pageId: sourceId, parentId: nextParent, siblingIds })
}

function onNavDragLeave(event: DragEvent) {
  const nav = navRef.value
  const related = event.relatedTarget as Node | null
  if (nav && related && nav.contains(related)) return
  dropTarget.value = null
  clearAutoExpand()
  stopEdgeScroll()
}

onBeforeUnmount(() => {
  resetDragState()
})

function toggle(id: string) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
}

function centerActiveRow(smooth = true) {
  const nav = navRef.value
  const id = props.selected?.id
  if (!nav) return
  if (virtual.value) {
    const i = rows.value.position(id ?? '', props.descending)
    const top = i < 0 ? 0 : Math.min(i * stride - nav.clientHeight * 0.36,
      rows.value.length * stride + 16 - nav.clientHeight)
    nav.scrollTop = Math.max(0, top)
    scrollTop.value = nav.scrollTop
    return
  }
  if (!id) return
  const activeEl = nav.querySelector<HTMLElement>(`.tree-row[data-page-id="${CSS.escape(id)}"]`)
  if (!activeEl) return
  const navRect = nav.getBoundingClientRect()
  const rowRect = activeEl.getBoundingClientRect()
  const relativeTop = rowRect.top - navRect.top + nav.scrollTop
  const targetTop = Math.max(0, relativeTop - nav.clientHeight * 0.36)
  nav.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' })
}

// A hidden rail has no scroll range. Reapply the selected position once visible.
watch(() => props.open, open => {
  if (open && virtual.value) centerActiveRow(false)
}, { flush: 'post' })

// Move the window before patching so a flip mounts only the final rows.
watch(() => props.descending, () => {
  if (virtual.value) centerActiveRow(false)
  else void nextTick(() => centerActiveRow(false))
})
watch(
  () => [props.selected?.id, props.index] as const,
  ([selectedId], prev) => {
    const prevId = prev?.[0]
    if (!selectedId) return centerActiveRow(false)
    // Auto-expand any collapsed ancestor so the active chapter is always visible
    const ancestors = collapsed.value.size ? ancestorIds(props.pages, selectedId) : []
    if (ancestors.some(id => collapsed.value.has(id))) {
      const next = new Set(collapsed.value)
      ancestors.forEach(id => next.delete(id))
      collapsed.value = next
    }
    void nextTick(() => centerActiveRow(!!prevId))
  },
  { immediate: true, flush: 'post' },
)
</script>
<template>
  <nav ref="navRef" @scroll="scrollTop = navRef?.scrollTop ?? 0" :class="{ windowed: virtual }" class="tree" aria-label="资料目录" @dragleave="onNavDragLeave">
    <p v-if="loading" class="tree-empty">正在加载目录…</p>
    <div v-else-if="error" class="tree-error">
      <strong>暂时无法打开这个资料源</strong>
      <span>{{ error }}</span>
    </div>
    <p v-else-if="!rows.length" class="tree-empty">
      {{
        searching
          ? '没有匹配的章节'
          : filterMode === 'bookmarked'
            ? '暂无已收藏的书签章节'
            : filterMode === 'review'
              ? '暂无标记为待复习的章节'
              : '当前还没有章节，点击上方 + 新建'
      }}
    </p>
    <template v-else>
      <div
        v-if="virtual" aria-hidden="true" :style="{ height: start * stride + 'px' }" />
      <div
        v-for="row in windowRows"
        :key="row.page.id"
        :data-page-id="row.page.id"
        class="tree-row"
        :class="{
          selected: selected?.id === row.page.id,
          folder: row.folder,
          'is-draggable': dragEnabled,
          'is-dragging': draggedId === row.page.id,
          'drop-before': dropTarget?.id === row.page.id && dropTarget.zone === 'before',
          'drop-inside': dropTarget?.id === row.page.id && dropTarget.zone === 'inside',
          'drop-after': dropTarget?.id === row.page.id && dropTarget.zone === 'after',
        }"
        :style="{
          paddingLeft: (6 + row.depth * 14) + 'px',
          '--drop-indent': (10 + row.depth * 14) + 'px',
        }"
        :draggable="dragEnabled"
        @dragstart="onRowDragStart($event, row.page)"
        @dragover="onRowDragOver($event, row)"
        @dragleave="onRowDragLeave($event, row.page.id)"
        @drop="onRowDrop($event, row.page)"
        @dragend="resetDragState"
      >
        <span
          v-if="dropTarget?.id === row.page.id && dropTarget.zone !== 'inside'"
          class="tree-drop-dot"
          :class="'is-' + dropTarget.zone"
          :style="{ left: (7 + row.depth * 14) + 'px' }"
          aria-hidden="true"
        />
        <button
          v-if="row.folder"
          type="button"
          class="tree-toggle"
          draggable="false"
          :aria-label="(row.expanded ? '折叠' : '展开') + row.page.title"
          :aria-expanded="row.expanded"
          @click.stop="toggle(row.page.id)"
        >
          <AppIcon :name="row.expanded ? 'chevron-down' : 'chevron-right'" :size="13" />
        </button>
        <span
          v-else
          class="tree-dot"
          :class="'is-' + progressState(pageProgress(row.page.id))"
          :data-progress="pageProgress(row.page.id)"
          :data-progress-state="progressState(pageProgress(row.page.id))"
          aria-hidden="true"
        >
          <svg class="tree-progress-svg" viewBox="0 0 10 10" width="10" height="10" focusable="false">
            <circle
              v-if="pageProgress(row.page.id) <= 0"
              cx="5"
              cy="5"
              r="1.9"
              class="tree-ring-empty"
            />
            <template v-else-if="pageProgress(row.page.id) < 100">
              <circle cx="5" cy="5" r="3.8" class="tree-ring-track" />
              <circle
                cx="5"
                cy="5"
                r="3.8"
                class="tree-ring-arc"
                :stroke-dasharray="RING_CIRCUMFERENCE.toFixed(2)"
                :stroke-dashoffset="ringDashOffset(pageProgress(row.page.id))"
                transform="rotate(-90 5 5)"
              />
            </template>
            <circle
              v-else
              cx="5"
              cy="5"
              r="3.5"
              class="tree-ring-done"
            />
          </svg>
        </span>

        <button
          type="button"
          class="tree-title"
          :title="row.page.title"
          :aria-current="selected?.id === row.page.id ? 'page' : undefined"
          @click="emit('select', row.page)"
        >
          {{ row.page.title }}
        </button>

        <span
          v-if="bookmarkedIds?.has(row.page.id) || reviewIds?.has(row.page.id)"
          class="tree-status-icons"
          aria-hidden="true"
        >
          <AppIcon
            v-if="bookmarkedIds?.has(row.page.id)"
            name="bookmark"
            :size="11"
            class="tree-status-icon is-bookmark"
          />
          <AppIcon
            v-if="reviewIds?.has(row.page.id)"
            name="flag"
            :size="11"
            class="tree-status-icon is-review"
          />
        </span>

        <div class="tree-actions" draggable="false">
          <button
            type="button"
            class="tree-act-btn"
            :aria-label="'在「' + row.page.title + '」下方新增章节'"
            title="在此下方新增章节（默认同级）"
            @click.stop="emit('add-child', row.page)"
          >
            <AppIcon name="plus" :size="13" />
          </button>
          <button
            type="button"
            class="tree-act-btn"
            :aria-label="'编辑「' + row.page.title + '」'"
            title="编辑章节"
            @click.stop="emit('edit', row.page)"
          >
            <AppIcon name="edit" :size="13" />
          </button>
          <button
            type="button"
            class="tree-act-btn danger"
            :aria-label="'删除「' + row.page.title + '」'"
            title="删除章节"
            @click.stop="emit('remove', row.page)"
          >
            <AppIcon name="trash" :size="13" />
          </button>
        </div>
      </div>
      <div v-if="virtual" aria-hidden="true" :style="{ height: Math.max(0, rows.length - start - windowRows.length) * stride + 'px' }" />
    </template>
  </nav>
</template>
