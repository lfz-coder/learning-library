import { computed, onBeforeUnmount, onMounted, ref, type Ref } from 'vue'
import { triggerHaptic } from '../lib/haptics'
import { playUiSound } from '../lib/uiSound'

export type SheetSnapPoint = 'full' | 'half'

export interface BottomSheetDragOptions {
  onClose: () => void
  thresholdPx?: number
  velocityThreshold?: number
  mobileBreakpoint?: number
  disabled?: () => boolean
  /** Supported detent snap points. Defaults to ['full'] (drag down to dismiss). */
  snapPoints?: SheetSnapPoint[]
  /** Initial detent when snapPoints includes 'half'. */
  initialSnap?: SheetSnapPoint
  /** Optional scroll container ref for seamless top-of-scroll downward drag handoff. */
  scrollEl?: Ref<HTMLElement | undefined>
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/**
 * Smooth touch/pointer Bottom Sheet physics for mobile:
 * - Fixes snap-back jump via explicit settling phase until transition finishes
 * - Supports Full / Half / Dismiss magnetic detents with rubber-band over-pull damping
 * - Real-time backdrop opacity linkage (0..1)
 * - Seamless handoff when pulling down at scrollTop === 0
 * Completely inactive on desktop (> mobileBreakpoint).
 */
export function useBottomSheetDrag(options: BottomSheetDragOptions) {
  const thresholdPx = options.thresholdPx ?? 96
  const velocityThreshold = options.velocityThreshold ?? 0.55
  const mobileBreakpoint = options.mobileBreakpoint ?? 768
  const snapPoints: SheetSnapPoint[] = options.snapPoints?.length ? options.snapPoints : ['full']
  const supportsHalf = snapPoints.includes('half') && snapPoints.includes('full')

  const currentSnap = ref<SheetSnapPoint>(
    supportsHalf ? (options.initialSnap ?? 'half') : 'full',
  )
  const dragY = ref(0)
  const dragging = ref(false)
  const settling = ref(false)
  const dismissing = ref(false)
  const isMobileViewport = ref(
    typeof window !== 'undefined' ? window.innerWidth <= mobileBreakpoint : false,
  )

  let startY = 0
  let startX = 0
  let startTime = 0
  let activePointerId: number | null = null
  let pendingScrollHandoff = false
  let crossedDismissOnce = false
  let settleTimer: number | undefined
  let closeTimer: number | undefined

  function halfOffsetPx(): number {
    if (!supportsHalf || typeof window === 'undefined') return 0
    // In 'half' detent, shift the full-height sheet downward by ~30% of viewport height
    return Math.round(window.innerHeight * 0.28)
  }

  function baseOffsetPx(): number {
    return currentSnap.value === 'half' ? halfOffsetPx() : 0
  }

  function syncViewport() {
    if (typeof window !== 'undefined') {
      isMobileViewport.value = window.innerWidth <= mobileBreakpoint
    }
  }

  function clearTimers() {
    if (settleTimer !== undefined) {
      window.clearTimeout(settleTimer)
      settleTimer = undefined
    }
    if (closeTimer !== undefined) {
      window.clearTimeout(closeTimer)
      closeTimer = undefined
    }
  }

  function cleanupListeners() {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', onPointerUp)
    window.removeEventListener('pointercancel', onPointerUp)
  }

  function rubberBandUp(absDy: number): number {
    const maxPull = 34
    return -maxPull * (1 - Math.exp(-absDy / 140))
  }

  function onPointerMove(event: PointerEvent) {
    if (activePointerId !== null && event.pointerId !== activePointerId) return
    const rawDy = event.clientY - startY
    const rawDx = event.clientX - startX

    if (pendingScrollHandoff) {
      if (Math.abs(rawDx) > 8 && Math.abs(rawDx) > Math.abs(rawDy)) {
        // Horizontal gesture — abort handoff
        pendingScrollHandoff = false
        activePointerId = null
        cleanupListeners()
        return
      }
      if (rawDy < -6) {
        // User scrolling content upward — let native scroll handle it
        pendingScrollHandoff = false
        activePointerId = null
        cleanupListeners()
        return
      }
      if (rawDy > 10) {
        const scroller = options.scrollEl?.value
        if (scroller && scroller.scrollTop > 1) {
          pendingScrollHandoff = false
          activePointerId = null
          cleanupListeners()
          return
        }
        pendingScrollHandoff = false
        dragging.value = true
        startY = event.clientY
        startTime = performance.now()
      } else {
        return
      }
    }

    if (!dragging.value) return
    const dy = event.clientY - startY
    const base = baseOffsetPx()
    const projected = base + dy

    if (projected < 0) {
      dragY.value = -base + rubberBandUp(-projected)
    } else {
      dragY.value = dy
    }

    const effectiveDown = projected
    if (effectiveDown >= thresholdPx + base && !crossedDismissOnce) {
      crossedDismissOnce = true
      triggerHaptic('light')
    } else if (effectiveDown < thresholdPx + base - 16 && crossedDismissOnce) {
      crossedDismissOnce = false
    }
  }

  function finishSettle() {
    clearTimers()
    settling.value = true
    const wait = prefersReducedMotion() ? 0 : 320
    settleTimer = window.setTimeout(() => {
      settling.value = false
      settleTimer = undefined
    }, wait)
  }

  function onPointerUp(event: PointerEvent) {
    if (activePointerId !== null && event.pointerId !== activePointerId) return
    cleanupListeners()
    const wasDragging = dragging.value
    pendingScrollHandoff = false
    dragging.value = false
    activePointerId = null
    crossedDismissOnce = false

    if (!wasDragging) return

    const elapsed = Math.max(1, performance.now() - startTime)
    const dy = dragY.value
    const velocity = dy / elapsed

    // Check upward snap from half -> full
    if (supportsHalf && currentSnap.value === 'half' && (dy <= -64 || velocity <= -0.45)) {
      currentSnap.value = 'full'
      dragY.value = 0
      triggerHaptic('light')
      playUiSound('sheet')
      finishSettle()
      return
    }

    // Check downward snap from full -> half (gentle drag) vs dismiss (deep/fast drag)
    const shouldDismiss =
      dy >= thresholdPx ||
      (dy > 38 && velocity >= velocityThreshold)

    if (supportsHalf && currentSnap.value === 'full' && !shouldDismiss && (dy >= 58 || (dy > 28 && velocity >= 0.35))) {
      currentSnap.value = 'half'
      dragY.value = 0
      triggerHaptic('light')
      playUiSound('sheet')
      finishSettle()
      return
    }

    if (shouldDismiss) {
      triggerHaptic('light')
      playUiSound('sheet')
      if (prefersReducedMotion()) {
        dragY.value = 0
        dismissing.value = false
        options.onClose()
        return
      }
      dismissing.value = true
      settling.value = true
      dragY.value = Math.max(window.innerHeight * 0.72, 360)
      clearTimers()
      closeTimer = window.setTimeout(() => {
        dismissing.value = false
        settling.value = false
        dragY.value = 0
        currentSnap.value = supportsHalf ? (options.initialSnap ?? 'half') : 'full'
        closeTimer = undefined
        options.onClose()
      }, 210)
    } else {
      dragY.value = 0
      finishSettle()
    }
  }

  function onHandlePointerDown(event: PointerEvent) {
    syncViewport()
    if (!isMobileViewport.value) return
    if (options.disabled?.()) return
    if (event.button !== 0 && event.pointerType === 'mouse') return
    const target = event.target as HTMLElement | null
    if (target?.closest('button, a, input, textarea, select, [data-no-sheet-drag]')) return

    clearTimers()
    settling.value = false
    dismissing.value = false
    startY = event.clientY
    startX = event.clientX
    startTime = performance.now()
    activePointerId = event.pointerId
    pendingScrollHandoff = false
    dragging.value = true
    dragY.value = 0
    crossedDismissOnce = false

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
  }

  /** Optional handler to attach on scrollable body for seamless downward pull-to-dismiss at scrollTop === 0. */
  function onBodyPointerDown(event: PointerEvent) {
    syncViewport()
    if (!isMobileViewport.value) return
    if (options.disabled?.()) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('input, textarea, select, [contenteditable="true"], [data-no-sheet-drag]')) return
    const scroller = options.scrollEl?.value
    if (scroller && scroller.scrollTop > 1) return

    clearTimers()
    settling.value = false
    dismissing.value = false
    startY = event.clientY
    startX = event.clientX
    startTime = performance.now()
    activePointerId = event.pointerId
    pendingScrollHandoff = true
    dragging.value = false
    dragY.value = 0
    crossedDismissOnce = false

    window.addEventListener('pointermove', onPointerMove, { passive: true })
    window.addEventListener('pointerup', onPointerUp, { passive: true })
    window.addEventListener('pointercancel', onPointerUp, { passive: true })
  }

  function resetSnap() {
    clearTimers()
    dragging.value = false
    settling.value = false
    dismissing.value = false
    dragY.value = 0
    currentSnap.value = supportsHalf ? (options.initialSnap ?? 'half') : 'full'
  }

  const totalTranslateY = computed(() => Math.round(baseOffsetPx() + dragY.value))

  const backdropOpacity = computed(() => {
    if (!isMobileViewport.value) return 1
    if (dismissing.value) return 0
    const down = Math.max(0, dragY.value)
    if (down <= 0) return 1
    const vh = typeof window !== 'undefined' ? Math.max(360, window.innerHeight * 0.55) : 440
    return Math.max(0.08, Math.min(1, 1 - down / vh))
  })

  const backdropStyle = computed<Record<string, string>>(() => {
    if (!isMobileViewport.value) return {} as Record<string, string>
    if (!dragging.value && !settling.value && !dismissing.value) return {} as Record<string, string>
    return {
      opacity: backdropOpacity.value.toFixed(3),
      transition: dragging.value ? 'none' : 'opacity 240ms cubic-bezier(0.22, 1, 0.36, 1)',
    }
  })

  const sheetDragStyle = computed<Record<string, string>>(() => {
    if (!isMobileViewport.value) return {} as Record<string, string>
    const y = totalTranslateY.value
    if (!dragging.value && !settling.value && !dismissing.value && y === 0) {
      return {} as Record<string, string>
    }
    return {
      transform: `translate3d(0, ${y}px, 0)`,
      transition: dragging.value
        ? 'none'
        : dismissing.value
          ? 'transform 210ms cubic-bezier(0.4, 0, 1, 1)'
          : 'transform 300ms var(--spring-sheet, cubic-bezier(0.22, 1, 0.36, 1))',
    }
  })

  onMounted(() => {
    syncViewport()
    window.addEventListener('resize', syncViewport)
  })

  onBeforeUnmount(() => {
    clearTimers()
    cleanupListeners()
    window.removeEventListener('resize', syncViewport)
  })

  return {
    dragY,
    dragging,
    settling,
    currentSnap,
    isMobileViewport,
    backdropOpacity,
    backdropStyle,
    sheetDragStyle,
    onHandlePointerDown,
    onBodyPointerDown,
    resetSnap,
  }
}
