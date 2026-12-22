import { computed, onBeforeUnmount, onMounted, ref } from 'vue'

export interface BottomSheetDragOptions {
  onClose: () => void
  thresholdPx?: number
  velocityThreshold?: number
  mobileBreakpoint?: number
  disabled?: () => boolean
}

/**
 * Smooth touch/pointer downward drag-to-dismiss for mobile Bottom Sheets.
 * Completely inactive on desktop (> mobileBreakpoint).
 */
export function useBottomSheetDrag(options: BottomSheetDragOptions) {
  const thresholdPx = options.thresholdPx ?? 96
  const velocityThreshold = options.velocityThreshold ?? 0.55
  const mobileBreakpoint = options.mobileBreakpoint ?? 768

  const dragY = ref(0)
  const dragging = ref(false)
  const isMobileViewport = ref(
    typeof window !== 'undefined' ? window.innerWidth <= mobileBreakpoint : false,
  )

  let startY = 0
  let startTime = 0
  let activePointerId: number | null = null

  function syncViewport() {
    if (typeof window !== 'undefined') {
      isMobileViewport.value = window.innerWidth <= mobileBreakpoint
    }
  }

  function cleanupListeners() {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', onPointerUp)
    window.removeEventListener('pointercancel', onPointerUp)
  }

  function onPointerMove(event: PointerEvent) {
    if (!dragging.value || (activePointerId !== null && event.pointerId !== activePointerId)) return
    const dy = event.clientY - startY
    dragY.value = dy > 0 ? dy : Math.max(-18, dy * 0.16)
  }

  function onPointerUp(event: PointerEvent) {
    if (!dragging.value || (activePointerId !== null && event.pointerId !== activePointerId)) return
    cleanupListeners()
    const elapsed = Math.max(1, performance.now() - startTime)
    const dy = dragY.value
    const velocity = dy / elapsed
    dragging.value = false
    activePointerId = null

    if (dy >= thresholdPx || (dy > 36 && velocity >= velocityThreshold)) {
      dragY.value = 0
      options.onClose()
    } else {
      dragY.value = 0
    }
  }

  function onHandlePointerDown(event: PointerEvent) {
    syncViewport()
    if (!isMobileViewport.value) return
    if (options.disabled?.()) return
    if (event.button !== 0 && event.pointerType === 'mouse') return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, a, input, textarea, select, [data-no-sheet-drag]')) return

    startY = event.clientY
    startTime = performance.now()
    activePointerId = event.pointerId
    dragging.value = true
    dragY.value = 0

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
  }

  const sheetDragStyle = computed<Record<string, string>>(() => {
    if (!dragging.value && dragY.value === 0) return {} as Record<string, string>
    return {
      transform: `translate3d(0, ${Math.round(dragY.value)}px, 0)`,
      transition: dragging.value ? 'none' : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
    }
  })

  onMounted(() => {
    syncViewport()
    window.addEventListener('resize', syncViewport)
  })

  onBeforeUnmount(() => {
    cleanupListeners()
    window.removeEventListener('resize', syncViewport)
  })

  return {
    dragY,
    dragging,
    isMobileViewport,
    sheetDragStyle,
    onHandlePointerDown,
  }
}
