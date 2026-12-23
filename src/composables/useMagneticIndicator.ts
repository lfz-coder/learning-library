import { nextTick, onBeforeUnmount, onMounted, watch, type Ref } from 'vue'
import { triggerHaptic } from '../lib/haptics'
import { playUiSound } from '../lib/uiSound'

export interface MagneticIndicatorOptions {
  /** Selector for the active item inside the container. Defaults to '.active, [aria-selected="true"], [aria-pressed="true"]'. */
  activeSelector?: string
  /** Optional reactive source that triggers re-measurement when changed. */
  watchSource?: () => unknown
  /** Whether to trigger subtle mobile haptic feedback when the active item changes. */
  haptic?: boolean
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/**
 * Cross-platform (PC + Mobile) GPU-accelerated spring sliding pill for
 * segmented controls, dialog tabs, companion tabs, and filter pill bars.
 * Drives only transform/width/height/opacity with zero layout reflow.
 */
export function useMagneticIndicator(
  containerRef: Ref<HTMLElement | undefined>,
  options: MagneticIndicatorOptions = {},
) {
  const activeSelector =
    options.activeSelector ?? ':scope > .active, :scope > [aria-selected="true"], :scope > [aria-pressed="true"]'

  let pillEl: HTMLSpanElement | null = null
  let resizeObserver: ResizeObserver | null = null
  let mutationObserver: MutationObserver | null = null
  let lastActiveEl: HTMLElement | null = null
  let initialized = false

  function ensurePill(container: HTMLElement): HTMLSpanElement {
    let existing = container.querySelector<HTMLSpanElement>(':scope > .mag-active-pill')
    if (!existing) {
      existing = document.createElement('span')
      existing.className = 'mag-active-pill is-instant'
      existing.setAttribute('aria-hidden', 'true')
      container.prepend(existing)
    }
    if (!container.classList.contains('has-mag-indicator')) {
      container.classList.add('has-mag-indicator')
    }
    pillEl = existing
    return existing
  }

  function sync(instant = false) {
    const container = containerRef.value
    if (!container) return
    const active = container.querySelector<HTMLElement>(activeSelector)
    const pill = ensurePill(container)

    if (!active || active.offsetWidth === 0 || active.offsetHeight === 0) {
      pill.classList.remove('is-visible')
      return
    }

    const changed = lastActiveEl !== null && lastActiveEl !== active
    lastActiveEl = active

    const useInstant = instant || !initialized || prefersReducedMotion()
    if (useInstant) pill.classList.add('is-instant')
    else pill.classList.remove('is-instant')

    pill.style.width = `${active.offsetWidth}px`
    pill.style.height = `${active.offsetHeight}px`
    pill.style.transform = `translate3d(${active.offsetLeft}px, ${active.offsetTop}px, 0)`
    pill.classList.add('is-visible')

    if (changed && options.haptic !== false) {
      triggerHaptic('selection')
      playUiSound('snap')
    }

    if (useInstant) {
      initialized = true
      requestAnimationFrame(() => {
        pill.classList.remove('is-instant')
      })
    }
  }

  function attach(container: HTMLElement) {
    detach()
    initialized = false
    lastActiveEl = null
    ensurePill(container)
    sync(true)

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => sync(true))
      resizeObserver.observe(container)
      Array.from(container.children).forEach(child => {
        if (child instanceof HTMLElement && !child.classList.contains('mag-active-pill')) {
          resizeObserver?.observe(child)
        }
      })
    }

    if (typeof MutationObserver !== 'undefined') {
      mutationObserver = new MutationObserver(records => {
        const relevant = records.some(record => {
          const target = record.target as HTMLElement | null
          if (!target || target === container || target.classList?.contains('mag-active-pill')) return false
          if (record.type === 'childList') {
            const onlyPillAdded =
              record.removedNodes.length === 0 &&
              Array.from(record.addedNodes).every(
                n => n instanceof HTMLElement && n.classList.contains('mag-active-pill'),
              )
            if (onlyPillAdded) return false
          }
          return true
        })
        if (relevant) void nextTick(() => sync(false))
      })
      mutationObserver.observe(container, {
        attributes: true,
        attributeFilter: ['class', 'aria-selected', 'aria-pressed'],
        subtree: true,
        childList: true,
      })
    }
  }

  function detach() {
    resizeObserver?.disconnect()
    resizeObserver = null
    mutationObserver?.disconnect()
    mutationObserver = null
    pillEl = null
  }

  watch(
    containerRef,
    el => {
      if (el) void nextTick(() => attach(el))
      else detach()
    },
    { flush: 'post' },
  )

  if (options.watchSource) {
    watch(
      options.watchSource,
      () => {
        void nextTick(() => sync(false))
      },
      { flush: 'post' },
    )
  }

  onMounted(() => {
    if (containerRef.value) attach(containerRef.value)
  })

  onBeforeUnmount(() => {
    detach()
  })

  return { sync }
}
