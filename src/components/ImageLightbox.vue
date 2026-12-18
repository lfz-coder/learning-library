<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { clearTextSelection, useImageLightbox } from '../composables/useImageLightbox'
import AppIcon from './AppIcon.vue'

const MIN_SCALE = 0.5
const MAX_SCALE = 4.0
const BUTTON_STEP = 0.25

const { activeItem, close } = useImageLightbox()

const scale = ref(1)
const tx = ref(0)
const ty = ref(0)
const isDragging = ref(false)
const animateTransform = ref(false)
const mediaStageEl = ref<HTMLElement>()
const imgEl = ref<HTMLImageElement>()

const baseWidth = ref(0)
const baseHeight = ref(0)
const naturalWidth = ref(0)
const naturalHeight = ref(0)

let pointerId: number | null = null
let dragStartX = 0
let dragStartY = 0
let dragOriginTx = 0
let dragOriginTy = 0
let didDrag = false
let suppressBackdropClick = false
let animTimer: number | null = null
let scrollLocked = false
let previousBodyOverflow = ''

const isOpen = computed(() => activeItem.value !== null)
const scalePercent = computed(() => Math.round(scale.value * 100))
const canZoomOut = computed(() => scale.value > MIN_SCALE + 0.001)
const canZoomIn = computed(() => scale.value < MAX_SCALE - 0.001)
const canPan = computed(() => scale.value > 1.001)

const actualScaleRatio = computed(() => {
  if (!baseWidth.value) return 1
  const item = activeItem.value
  if (!item) return 1
  const intrinsicW = item.kind === 'image' ? (naturalWidth.value || item.naturalWidth) : item.width
  if (!intrinsicW) return 1
  return clampScale(intrinsicW / baseWidth.value)
})

const hasDistinctActualSize = computed(() => Math.abs(actualScaleRatio.value - 1) > 0.06)
const isAtActualSize = computed(
  () => hasDistinctActualSize.value && Math.abs(scale.value - actualScaleRatio.value) < 0.04,
)
const showFitLabel = computed(() => isAtActualSize.value || (!hasDistinctActualSize.value && Math.abs(scale.value - 1) > 0.02))

const stageTransformStyle = computed(() => ({
  transform: `translate3d(${tx.value.toFixed(2)}px, ${ty.value.toFixed(2)}px, 0) scale(${scale.value.toFixed(4)})`,
}))

function clampScale(value: number): number {
  const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
  return Math.round(clamped * 1000) / 1000
}

function measureBaseSize() {
  const el = mediaStageEl.value
  if (!el) return
  const w = el.offsetWidth
  const h = el.offsetHeight
  if (w > 0 && h > 0) {
    baseWidth.value = w
    baseHeight.value = h
  }
}

function clampPan(nextTx: number, nextTy: number, targetScale = scale.value): { x: number; y: number } {
  if (targetScale <= 1.001) {
    return { x: 0, y: 0 }
  }
  const W = window.innerWidth
  const H = window.innerHeight
  const bw = baseWidth.value || Math.min(W * 0.72, 640)
  const bh = baseHeight.value || Math.min(H * 0.68, 420)
  const vw = bw * targetScale
  const vh = bh * targetScale

  const keepVisibleX = Math.min(vw * 0.45, 160)
  const keepVisibleY = Math.min(vh * 0.45, 140)
  const hardCapX = Math.max(0, (W + vw) / 2 - keepVisibleX)
  const hardCapY = Math.max(0, (H + vh) / 2 - keepVisibleY)

  const comfortX = Math.max((vw - W) / 2 + 80, (vw * (targetScale - 1)) / (2 * targetScale) + 60)
  const comfortY = Math.max((vh - H) / 2 + 80, (vh * (targetScale - 1)) / (2 * targetScale) + 60)

  const maxX = Math.min(hardCapX, Math.max(0, comfortX))
  const maxY = Math.min(hardCapY, Math.max(0, comfortY))

  return {
    x: Math.min(maxX, Math.max(-maxX, nextTx)),
    y: Math.min(maxY, Math.max(-maxY, nextTy)),
  }
}

function triggerSmoothTransition() {
  animateTransform.value = true
  if (animTimer !== null) window.clearTimeout(animTimer)
  animTimer = window.setTimeout(() => {
    animateTransform.value = false
    animTimer = null
  }, 190)
}

function applyZoom(nextScaleRaw: number, options?: { anchorX?: number; anchorY?: number; smooth?: boolean }) {
  const prevScale = scale.value
  const nextScale = clampScale(nextScaleRaw)
  if (Math.abs(nextScale - prevScale) < 0.0005 && !(nextScale === 1 && (tx.value !== 0 || ty.value !== 0))) {
    return
  }

  if (options?.smooth) {
    triggerSmoothTransition()
  } else {
    animateTransform.value = false
  }

  let nextTx = tx.value
  let nextTy = ty.value

  if (nextScale <= 1.001) {
    nextTx = 0
    nextTy = 0
  } else if (options?.anchorX !== undefined && options?.anchorY !== undefined) {
    const canvasRect = mediaStageEl.value?.parentElement?.getBoundingClientRect()
    const cx = canvasRect ? canvasRect.left + canvasRect.width / 2 : window.innerWidth / 2
    const cy = canvasRect ? canvasRect.top + canvasRect.height / 2 : window.innerHeight / 2
    const px = options.anchorX - cx
    const py = options.anchorY - cy
    const ratio = nextScale / prevScale
    nextTx = px - (px - tx.value) * ratio
    nextTy = py - (py - ty.value) * ratio
  } else {
    const ratio = nextScale / prevScale
    nextTx = tx.value * ratio
    nextTy = ty.value * ratio
  }

  const clamped = clampPan(nextTx, nextTy, nextScale)
  scale.value = nextScale
  tx.value = clamped.x
  ty.value = clamped.y
}

function zoomIn() {
  applyZoom(Math.round((scale.value + BUTTON_STEP) * 100) / 100, { smooth: true })
}

function zoomOut() {
  applyZoom(Math.round((scale.value - BUTTON_STEP) * 100) / 100, { smooth: true })
}

function resetView() {
  triggerSmoothTransition()
  scale.value = 1
  tx.value = 0
  ty.value = 0
}

function toggleActualOrFit() {
  measureBaseSize()
  if (showFitLabel.value) {
    resetView()
    return
  }
  triggerSmoothTransition()
  scale.value = actualScaleRatio.value
  tx.value = 0
  ty.value = 0
}

function onMediaDoubleClick(event: MouseEvent) {
  event.preventDefault()
  event.stopPropagation()
  clearTextSelection()
  if (Math.abs(scale.value - 1) < 0.05) {
    applyZoom(2, { anchorX: event.clientX, anchorY: event.clientY, smooth: true })
  } else {
    resetView()
  }
}

function onWheel(event: WheelEvent) {
  if (!isOpen.value) return
  event.preventDefault()
  const deltaY = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaMode === 2 ? event.deltaY * 240 : event.deltaY
  const clampedDelta = Math.max(-180, Math.min(180, deltaY))
  const factor = Math.exp(-clampedDelta * 0.0024)
  applyZoom(scale.value * factor, {
    anchorX: event.clientX,
    anchorY: event.clientY,
    smooth: false,
  })
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0 || !canPan.value) return
  event.preventDefault()
  animateTransform.value = false
  isDragging.value = true
  didDrag = false
  pointerId = event.pointerId
  dragStartX = event.clientX
  dragStartY = event.clientY
  dragOriginTx = tx.value
  dragOriginTy = ty.value
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', onPointerUp)
  window.addEventListener('pointercancel', onPointerUp)
}

function onPointerMove(event: PointerEvent) {
  if (!isDragging.value || (pointerId !== null && event.pointerId !== pointerId)) return
  const dx = event.clientX - dragStartX
  const dy = event.clientY - dragStartY
  if (Math.hypot(dx, dy) > 3) {
    didDrag = true
  }
  const clamped = clampPan(dragOriginTx + dx, dragOriginTy + dy)
  tx.value = clamped.x
  ty.value = clamped.y
}

function stopDragging() {
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', onPointerUp)
  window.removeEventListener('pointercancel', onPointerUp)
  isDragging.value = false
  pointerId = null
}

function onPointerUp(event: PointerEvent) {
  if (!isDragging.value || (pointerId !== null && event.pointerId !== pointerId)) return
  stopDragging()
  if (didDrag) {
    suppressBackdropClick = true
    window.setTimeout(() => {
      suppressBackdropClick = false
    }, 60)
  }
}

function onBackdropClick(event: MouseEvent) {
  if (suppressBackdropClick) return
  if (event.target === event.currentTarget) {
    close()
  }
}

function onImageLoad() {
  if (imgEl.value) {
    naturalWidth.value = imgEl.value.naturalWidth || 0
    naturalHeight.value = imgEl.value.naturalHeight || 0
  }
  measureBaseSize()
}

function onKeyDown(event: KeyboardEvent) {
  if (!isOpen.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    close()
    return
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return
  if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    event.stopPropagation()
    zoomIn()
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault()
    event.stopPropagation()
    zoomOut()
  } else if (event.key === '0') {
    event.preventDefault()
    event.stopPropagation()
    resetView()
  }
}

function onResize() {
  if (!isOpen.value) return
  measureBaseSize()
  const clamped = clampPan(tx.value, ty.value)
  tx.value = clamped.x
  ty.value = clamped.y
}

function lockBodyScroll() {
  if (scrollLocked) return
  previousBodyOverflow = document.body.style.overflow
  document.body.style.overflow = 'hidden'
  scrollLocked = true
}

function unlockBodyScroll() {
  if (!scrollLocked) return
  document.body.style.overflow = previousBodyOverflow
  scrollLocked = false
}

watch(activeItem, async item => {
  stopDragging()
  scale.value = 1
  tx.value = 0
  ty.value = 0
  isDragging.value = false
  animateTransform.value = false
  didDrag = false
  baseWidth.value = 0
  baseHeight.value = 0
  naturalWidth.value = item?.kind === 'image' ? item.naturalWidth : 0
  naturalHeight.value = item?.kind === 'image' ? item.naturalHeight : 0

  if (item) {
    lockBodyScroll()
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onResize)
    await nextTick()
    measureBaseSize()
  } else {
    unlockBodyScroll()
    window.removeEventListener('keydown', onKeyDown, true)
    window.removeEventListener('resize', onResize)
  }
})

onBeforeUnmount(() => {
  stopDragging()
  if (animTimer !== null) window.clearTimeout(animTimer)
  unlockBodyScroll()
  window.removeEventListener('keydown', onKeyDown, true)
  window.removeEventListener('resize', onResize)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="image-lightbox">
      <div
        v-if="activeItem"
        class="image-lightbox-overlay"
        role="dialog"
        aria-modal="true"
        aria-label="图片放大查看"
        @click="onBackdropClick"
        @wheel.prevent="onWheel"
      >
        <div
          class="image-lightbox-canvas"
          @click="onBackdropClick"
        >
          <div
            ref="mediaStageEl"
            class="image-lightbox-stage"
            :class="{
              'is-zoomed': canPan,
              'is-dragging': isDragging,
              'is-animating': animateTransform,
              'is-svg': activeItem.kind === 'svg',
            }"
            :data-scale="scale.toFixed(3)"
            :data-tx="Math.round(tx)"
            :data-ty="Math.round(ty)"
            :style="stageTransformStyle"
            @dblclick="onMediaDoubleClick"
            @pointerdown="onPointerDown"
          >
            <img
              v-if="activeItem.kind === 'image'"
              ref="imgEl"
              class="image-lightbox-img"
              :src="activeItem.src"
              :alt="activeItem.alt || activeItem.caption || '放大图片'"
              draggable="false"
              @load="onImageLoad"
            />
            <div
              v-else
              class="image-lightbox-svg-card"
              v-html="activeItem.svgHtml"
            />
          </div>
        </div>

        <div class="image-lightbox-footer" @click.stop>
          <p v-if="activeItem.caption" class="image-lightbox-caption" :title="activeItem.caption">
            {{ activeItem.caption }}
          </p>

          <div class="image-lightbox-toolbar" role="toolbar" aria-label="缩放控制">
            <button
              type="button"
              class="image-lightbox-btn"
              :disabled="!canZoomOut"
              aria-label="缩小"
              title="缩小 (−)"
              @click="zoomOut"
            >
              <AppIcon name="minus" :size="15" />
            </button>

            <button
              type="button"
              class="image-lightbox-scale-btn"
              :aria-label="`当前缩放 ${scalePercent}%，点击复位适应屏幕`"
              title="点击复位 100%（适应屏幕居中，快捷键 0）"
              @click="resetView"
            >
              {{ scalePercent }}%
            </button>

            <button
              type="button"
              class="image-lightbox-btn"
              :disabled="!canZoomIn"
              aria-label="放大"
              title="放大 (+)"
              @click="zoomIn"
            >
              <AppIcon name="plus" :size="15" />
            </button>

            <span class="image-lightbox-sep" aria-hidden="true" />

            <button
              type="button"
              class="image-lightbox-text-btn"
              :class="{ active: isAtActualSize }"
              :aria-label="showFitLabel ? '适应屏幕' : '原始尺寸 (1:1)'"
              :title="showFitLabel ? '适应屏幕居中 (0)' : '查看原始尺寸 (1:1)'"
              @click="toggleActualOrFit"
            >
              <AppIcon :name="showFitLabel ? 'minimize' : 'maximize'" :size="14" />
              <span>{{ showFitLabel ? '适应屏幕' : '1:1' }}</span>
            </button>

            <span class="image-lightbox-sep" aria-hidden="true" />

            <button
              type="button"
              class="image-lightbox-btn image-lightbox-close-btn"
              aria-label="关闭灯箱"
              title="关闭 (Esc)"
              @click="close"
            >
              <AppIcon name="close" :size="15" />
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
