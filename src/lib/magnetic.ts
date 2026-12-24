/**
 * Global tactile magnetic interaction engine:
 * 1. Sliding magnetic capsule for grouped tabs, pills, segmented switches, and toolbars.
 * 2. Subtle micro-magnetic pull (±2px) for compact standalone buttons.
 * Respects prefers-reduced-motion and only activates on fine pointers (mouse/trackpad).
 */

const GROUP_SELECTOR = '.companion-tabs, .framework-pills, .segmented, .dialog-tabs, .toolbar-group, .formula-presets, .outline-list'
const ITEM_SELECTOR = 'button:not(:disabled)'
const PULL_SELECTOR = '.top-btn:not(:disabled), .btn-primary:not(:disabled), .btn-danger:not(:disabled), .btn-icon:not(:disabled), .formula-trigger:not(:disabled), .rail-search-row > button:not(:disabled)'

function ensureCapsule(group: HTMLElement): HTMLElement {
  let cap = group.querySelector<HTMLElement>(':scope > .mag-capsule')
  if (!cap) {
    cap = document.createElement('span')
    cap.className = 'mag-capsule instant'
    cap.setAttribute('aria-hidden', 'true')
    group.prepend(cap)
  }
  return cap
}

function moveCapsule(group: HTMLElement, item: HTMLElement) {
  const cap = ensureCapsule(group)
  const wasHidden = !cap.classList.contains('visible')
  if (wasHidden) cap.classList.add('instant')
  cap.style.width = `${item.offsetWidth}px`
  cap.style.height = `${item.offsetHeight}px`
  cap.style.transform = `translate3d(${item.offsetLeft}px, ${item.offsetTop}px, 0)`
  cap.classList.add('visible')
  if (wasHidden) {
    requestAnimationFrame(() => cap.classList.remove('instant'))
  }
}

function hideCapsule(group: HTMLElement) {
  const cap = group.querySelector<HTMLElement>(':scope > .mag-capsule')
  if (cap) cap.classList.remove('visible')
}

const TOUCH_FEEDBACK_SELECTOR =
  'button, summary, a[href], .source-card, [role="button"], [role="tab"], [role="option"], [role="switch"], [role="radio"], [role="checkbox"], [role="menuitem"], [role="menuitemradio"], [role="combobox"]'

// Android WebView can skip :active during a touch. Observe the primary
// pointer without capturing it or cancelling scrolling and text selection.
function initTouchFeedback() {
  let pressed: Element | null = null
  const clear = () => {
    pressed?.removeAttribute('data-touch-pressed')
    pressed = null
  }
  const options = { capture: true, passive: true }
  document.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.pointerType !== 'touch') return
    clear()
    if (!(event.target instanceof Element)) return
    pressed = event.target.closest(TOUCH_FEEDBACK_SELECTOR)
    pressed?.setAttribute('data-touch-pressed', '')
  }, options)
  const release = (event: PointerEvent) => {
    if (event.isPrimary && event.pointerType === 'touch') clear()
  }
  document.addEventListener('pointerup', release, options)
  document.addEventListener('pointercancel', release, options)
  window.addEventListener('blur', clear)
}

export function initMagneticInteractions() {
  if (typeof window === 'undefined') return
  initTouchFeedback()
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  const fine = window.matchMedia('(pointer: fine)')
  const enabled = () => !reduced.matches && fine.matches

  let activeGroup: HTMLElement | null = null
  let activePullBtn: HTMLElement | null = null

  const resetPull = (btn: HTMLElement | null) => {
    if (!btn) return
    btn.classList.remove('is-mag-pull')
    btn.style.removeProperty('--mag-x')
    btn.style.removeProperty('--mag-y')
  }

  document.addEventListener(
    'pointerover',
    event => {
      if (!enabled() || !(event.target instanceof Element)) return

      // 1. Grouped sliding capsule
      const group = event.target.closest<HTMLElement>(GROUP_SELECTOR)
      if (activeGroup && activeGroup !== group) {
        hideCapsule(activeGroup)
        activeGroup = null
      }
      if (group) {
        activeGroup = group
        const item = event.target.closest<HTMLElement>(ITEM_SELECTOR)
        if (item && item.parentElement === group) {
          moveCapsule(group, item)
        }
      }

      // 2. Micro-magnetic pull button tracking
      const pullBtn = event.target.closest<HTMLElement>(PULL_SELECTOR)
      if (activePullBtn && activePullBtn !== pullBtn) {
        resetPull(activePullBtn)
        activePullBtn = null
      }
      if (pullBtn) {
        activePullBtn = pullBtn
        pullBtn.classList.add('is-mag-pull')
      }
    },
    { passive: true },
  )

  document.addEventListener(
    'pointermove',
    event => {
      if (!enabled() || !activePullBtn) return
      if (!activePullBtn.isConnected) {
        activePullBtn = null
        return
      }
      const rect = activePullBtn.getBoundingClientRect()
      if (
        event.clientX < rect.left - 4 ||
        event.clientX > rect.right + 4 ||
        event.clientY < rect.top - 4 ||
        event.clientY > rect.bottom + 4
      ) {
        resetPull(activePullBtn)
        activePullBtn = null
        return
      }
      const relX = (event.clientX - (rect.left + rect.width / 2)) / Math.max(rect.width / 2, 1)
      const relY = (event.clientY - (rect.top + rect.height / 2)) / Math.max(rect.height / 2, 1)
      const maxX = Math.min(2.4, rect.width * 0.06)
      const maxY = Math.min(1.8, rect.height * 0.08)
      activePullBtn.style.setProperty('--mag-x', `${(relX * maxX).toFixed(2)}px`)
      activePullBtn.style.setProperty('--mag-y', `${(relY * maxY).toFixed(2)}px`)
    },
    { passive: true },
  )

  document.addEventListener(
    'pointerleave',
    () => {
      if (activeGroup) {
        hideCapsule(activeGroup)
        activeGroup = null
      }
      if (activePullBtn) {
        resetPull(activePullBtn)
        activePullBtn = null
      }
    },
    { passive: true },
  )

  document.addEventListener(
    'pointerdown',
    () => {
      if (activePullBtn) resetPull(activePullBtn)
    },
    { passive: true },
  )
}
