import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'

export interface FloatingSheetOptions {
  open: Ref<boolean>
  contentKey?: Ref<string | number | undefined>
  maximized?: Ref<boolean>
  closeDisabled?: Ref<boolean>
  defaultWidth?: number
  minWidth?: number
  maxWidth?: number
  resizableHeight?: boolean
  defaultHeight?: number
  minHeight?: number
  maxHeightRatio?: number
  topSafeMin?: number
  visibleXMin?: number
  visibleBottomMin?: number
  mobileBreakpoint?: number
  onEscape?: () => void
  onFocus?: () => void
}

const BASE_Z_INDEX = 36
const activeSheetStack = ref<symbol[]>([])

function registerSheet(id: symbol) {
  const next = activeSheetStack.value.filter(item => item !== id)
  next.push(id)
  activeSheetStack.value = next
}

function unregisterSheet(id: symbol) {
  if (!activeSheetStack.value.includes(id)) return
  activeSheetStack.value = activeSheetStack.value.filter(item => item !== id)
}

export function useFloatingSheet(options: FloatingSheetOptions) {
  const defaultWidth = options.defaultWidth ?? 640
  const minWidth = options.minWidth ?? 440
  const maxWidth = options.maxWidth ?? 860
  const resizableHeight = options.resizableHeight ?? false
  const minHeight = options.minHeight ?? 320
  const maxHeightRatio = options.maxHeightRatio ?? 0.82
  const topSafeMin = options.topSafeMin ?? 64
  const visibleXMin = options.visibleXMin ?? 120
  const visibleBottomMin = options.visibleBottomMin ?? 52
  const mobileBreakpoint = options.mobileBreakpoint ?? 768

  const sheetId = Symbol('floating-sheet')
  const shellEl = ref<HTMLElement>()
  const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
  const viewportHeight = ref(typeof window !== 'undefined' ? window.innerHeight : 800)
  const isMobile = ref(viewportWidth.value < mobileBreakpoint)
  const sheetWidth = ref(defaultWidth)
  const sheetHeight = ref<number | null>(options.defaultHeight ?? null)
  const pos = ref({ x: 0, y: topSafeMin + 16 })
  const hasCustomPos = ref(false)
  const isDragging = ref(false)
  const isResizing = ref(false)
  const isResetting = ref(false)

  const isMaximized = computed(() => !isMobile.value && !!options.maximized?.value)
  const stackIndex = computed(() => activeSheetStack.value.indexOf(sheetId))
  const zIndex = computed(() => BASE_Z_INDEX + Math.max(0, stackIndex.value))
  const isTopmost = computed(() => {
    const stack = activeSheetStack.value
    return stack.length > 0 && stack[stack.length - 1] === sheetId
  })

  let resetTimer: number | null = null
  let dragRaf: number | null = null
  let pendingPos: { x: number; y: number } | null = null

  function syncViewport() {
    if (typeof window !== 'undefined') {
      viewportWidth.value = window.innerWidth
      viewportHeight.value = window.innerHeight
    }
    return {
      vw: viewportWidth.value,
      vh: viewportHeight.value,
    }
  }

  function getViewport() {
    return {
      vw: viewportWidth.value,
      vh: viewportHeight.value,
    }
  }

  function getEffectiveWidth(rawWidth = sheetWidth.value): number {
    const { vw } = getViewport()
    const maxAllowed = Math.max(320, Math.min(maxWidth, vw - 24))
    const minAllowed = Math.min(minWidth, maxAllowed)
    return Math.round(Math.min(Math.max(rawWidth, minAllowed), maxAllowed))
  }

  function getEffectiveHeight(rawHeight: number | null = sheetHeight.value): number | null {
    if (rawHeight === null) return null
    const { vh } = getViewport()
    const maxAllowed = Math.max(minHeight, Math.round(vh * maxHeightRatio))
    const minAllowed = Math.min(minHeight, maxAllowed)
    return Math.round(Math.min(Math.max(rawHeight, minAllowed), maxAllowed))
  }

  function clampPosition(x: number, y: number, width: number) {
    const { vw, vh } = getViewport()
    const minX = -(width - visibleXMin)
    const maxX = vw - visibleXMin
    const maxY = Math.max(topSafeMin, vh - visibleBottomMin)
    return {
      x: Math.round(Math.min(Math.max(x, minX), maxX)),
      y: Math.round(Math.min(Math.max(y, topSafeMin), maxY)),
    }
  }

  function computeCenterPosition(width: number, heightHint?: number) {
    const { vw, vh } = getViewport()
    const fallbackH = options.defaultHeight ?? Math.min(440, Math.round(vh * 0.6))
    const h = heightHint && heightHint > 0
      ? Math.min(heightHint, Math.round(vh * maxHeightRatio))
      : Math.min(fallbackH, Math.round(vh * maxHeightRatio))
    const rawX = Math.round((vw - width) / 2)
    const rawY = Math.round((vh - h) / 2)
    return clampPosition(rawX, rawY, width)
  }

  const effectiveWidth = computed(() => getEffectiveWidth(sheetWidth.value))
  const effectiveHeight = computed(() => getEffectiveHeight(sheetHeight.value))

  const shellStyle = computed(() => {
    const base: Record<string, string | number> = {
      zIndex: zIndex.value,
    }
    if (isMobile.value || isMaximized.value) {
      return base
    }
    return {
      ...base,
      width: `${effectiveWidth.value}px`,
      transform: `translate3d(${pos.value.x}px, ${pos.value.y}px, 0)`,
    }
  })

  const cardStyle = computed(() => {
    if (isMobile.value || isMaximized.value || effectiveHeight.value === null) {
      return undefined
    }
    return {
      height: `${effectiveHeight.value}px`,
    }
  })

  function bringToFront() {
    if (!options.open.value) return
    if (!isTopmost.value) {
      registerSheet(sheetId)
      options.onFocus?.()
    }
  }

  function resetPosition() {
    if (isMobile.value || isMaximized.value) return
    hasCustomPos.value = false
    isResetting.value = true
    pos.value = computeCenterPosition(getEffectiveWidth(), shellEl.value?.offsetHeight)
    if (resetTimer !== null) window.clearTimeout(resetTimer)
    resetTimer = window.setTimeout(() => {
      isResetting.value = false
      resetTimer = null
    }, 260)
  }

  watch(
    options.open,
    (next, prev) => {
      if (!next) {
        unregisterSheet(sheetId)
        hasCustomPos.value = false
        isDragging.value = false
        isResizing.value = false
        return
      }
      registerSheet(sheetId)
      const { vw } = syncViewport()
      isMobile.value = vw < mobileBreakpoint
      if (!prev) {
        hasCustomPos.value = false
        const w = getEffectiveWidth()
        pos.value = computeCenterPosition(w, effectiveHeight.value ?? undefined)
        void nextTick(() => {
          if (!isMobile.value && !isMaximized.value && !hasCustomPos.value && shellEl.value) {
            pos.value = computeCenterPosition(getEffectiveWidth(), shellEl.value.offsetHeight)
          }
        })
      }
    },
    { immediate: true },
  )

  if (options.contentKey) {
    watch(options.contentKey, (next, prev) => {
      if (!options.open.value || next === prev) return
      registerSheet(sheetId)
      if (!isMobile.value && !isMaximized.value) {
        pos.value = clampPosition(pos.value.x, pos.value.y, getEffectiveWidth())
      }
    })
  }

  if (options.maximized) {
    watch(options.maximized, (max, prev) => {
      if (!options.open.value) return
      if (!max && prev && !isMobile.value) {
        const w = getEffectiveWidth()
        pos.value = hasCustomPos.value
          ? clampPosition(pos.value.x, pos.value.y, w)
          : computeCenterPosition(w, effectiveHeight.value ?? shellEl.value?.offsetHeight)
      }
    })
  }

  function onWindowResize() {
    const { vw } = syncViewport()
    const wasMobile = isMobile.value
    isMobile.value = vw < mobileBreakpoint
    if (!isMobile.value && !isMaximized.value && options.open.value) {
      const w = getEffectiveWidth()
      if (wasMobile && !hasCustomPos.value) {
        pos.value = computeCenterPosition(w, shellEl.value?.offsetHeight)
      } else {
        pos.value = clampPosition(pos.value.x, pos.value.y, w)
      }
      if (sheetHeight.value !== null) {
        sheetHeight.value = getEffectiveHeight(sheetHeight.value)
      }
    }
  }

  function isInteractiveTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    return !!target.closest('button, a, input, textarea, select, [data-no-drag]')
  }

  function onHeaderPointerDown(event: PointerEvent) {
    bringToFront()
    if (isMobile.value || isMaximized.value || event.button !== 0 || isInteractiveTarget(event.target)) return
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
    if (isMobile.value || isMaximized.value || isInteractiveTarget(event.target)) return
    resetPosition()
  }

  function onResizePointerDown(event: PointerEvent, mode: 'width' | 'both' = 'width') {
    bringToFront()
    if (isMobile.value || isMaximized.value || event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()

    const startPointerX = event.clientX
    const startPointerY = event.clientY
    const startWidth = getEffectiveWidth()
    const startHeight = shellEl.value?.offsetHeight ?? effectiveHeight.value ?? 500
    isResizing.value = true

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startPointerX
      const nextW = getEffectiveWidth(startWidth + dx)
      sheetWidth.value = nextW
      if (mode === 'both' && resizableHeight) {
        const dy = ev.clientY - startPointerY
        sheetHeight.value = getEffectiveHeight(startHeight + dy)
      }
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

  function onGlobalKeydown(event: KeyboardEvent) {
    if (!options.open.value || !isTopmost.value || event.key !== 'Escape' || event.defaultPrevented) return
    if (document.querySelector('dialog[open]')) return
    if (options.closeDisabled?.value) return
    event.preventDefault()
    options.onEscape?.()
  }

  onMounted(() => {
    window.addEventListener('resize', onWindowResize)
    window.addEventListener('keydown', onGlobalKeydown)
  })

  onBeforeUnmount(() => {
    unregisterSheet(sheetId)
    window.removeEventListener('resize', onWindowResize)
    window.removeEventListener('keydown', onGlobalKeydown)
    if (resetTimer !== null) window.clearTimeout(resetTimer)
    if (dragRaf !== null) window.cancelAnimationFrame(dragRaf)
  })

  return {
    shellEl,
    isMobile,
    isMaximized,
    isDragging,
    isResizing,
    isResetting,
    isTopmost,
    zIndex,
    pos,
    sheetWidth,
    effectiveWidth,
    effectiveHeight,
    shellStyle,
    cardStyle,
    bringToFront,
    resetPosition,
    onHeaderPointerDown,
    onHeaderDoubleClick,
    onResizePointerDown,
  }
}
