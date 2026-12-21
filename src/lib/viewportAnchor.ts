export interface ViewportAnchor {
  headingText?: string
  headingIndex?: number
  headingOffsetPx?: number
  blockText?: string
  scrollRatio: number
  framework?: string
}

const BLOCK_SELECTOR = 'h2, h3, h4, p, li, pre, blockquote, table'
const HEADING_SELECTOR = 'h2, h3, h4'

export function isMobileViewport(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 760px)').matches
}

export function getScrollMetrics(container?: HTMLElement | null): {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  containerTop: number
  containerBottom: number
} {
  if (!container || isMobileViewport()) {
    const docEl = document.documentElement
    const scrollTop = window.scrollY || docEl.scrollTop || 0
    const clientHeight = window.innerHeight || docEl.clientHeight || 0
    const scrollHeight = Math.max(docEl.scrollHeight, document.body?.scrollHeight || 0)
    return {
      scrollTop,
      scrollHeight,
      clientHeight,
      containerTop: 52,
      containerBottom: clientHeight,
    }
  }
  const rect = container.getBoundingClientRect()
  return {
    scrollTop: container.scrollTop,
    scrollHeight: container.scrollHeight,
    clientHeight: container.clientHeight,
    containerTop: rect.top,
    containerBottom: rect.bottom,
  }
}

export function setScrollTop(container: HTMLElement | null | undefined, top: number): void {
  const safeTop = Math.max(0, Math.round(top))
  if (!container || isMobileViewport()) {
    window.scrollTo({ top: safeTop, behavior: 'auto' })
    return
  }
  container.scrollTop = safeTop
}

export function computeScrollRatio(container?: HTMLElement | null): number {
  const { scrollTop, scrollHeight, clientHeight } = getScrollMetrics(container)
  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  if (maxScroll <= 0) return 0
  return Math.max(0, Math.min(1, scrollTop / maxScroll))
}

export function normalizeBlockSample(raw: string, maxLen = 60): string {
  return raw
    .replace(/¶+$/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function isHiddenElement(el: Element): boolean {
  if (el.closest('[hidden], .fw-hidden-slot, [data-snapshot-ui]')) return true
  const rect = el.getBoundingClientRect()
  return rect.width === 0 && rect.height === 0
}

function visibleElements(root: HTMLElement, selector: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(el => !isHiddenElement(el))
}

export function captureDomAnchor(
  root: HTMLElement | null | undefined,
  container?: HTMLElement | null,
  options?: { topInset?: number; framework?: string },
): ViewportAnchor {
  const scrollRatio = computeScrollRatio(container)
  const framework = options?.framework || undefined
  if (!root) return { scrollRatio, framework }

  const topInset = options?.topInset ?? 16
  const { containerTop, containerBottom } = getScrollMetrics(container)
  const viewportTop = containerTop + topInset

  // 1. Find nearest visible heading at or above viewport top
  const headings = visibleElements(root, HEADING_SELECTOR)
  let headingText: string | undefined
  let headingIndex: number | undefined
  let headingOffsetPx: number | undefined

  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    const rect = h.getBoundingClientRect()
    const offset = rect.top - viewportTop
    if (offset <= 24) {
      const sample = normalizeBlockSample(h.textContent || '', 80)
      if (sample) {
        headingText = sample
        headingIndex = i
        headingOffsetPx = Math.round(offset)
      }
    } else {
      break
    }
  }

  // 2. Find first visible semantic block intersecting the top of the viewport
  const blocks = visibleElements(root, BLOCK_SELECTOR)
  let blockText: string | undefined
  for (const el of blocks) {
    const rect = el.getBoundingClientRect()
    if (rect.bottom <= viewportTop + 4) continue
    if (rect.top > containerBottom) break
    const sample = normalizeBlockSample(el.textContent || '', 60)
    if (sample.length >= 4) {
      blockText = sample
      break
    }
  }

  return {
    ...(headingText ? { headingText, headingIndex, headingOffsetPx } : {}),
    ...(blockText ? { blockText } : {}),
    scrollRatio,
    ...(framework ? { framework } : {}),
  }
}

export function captureReaderAnchor(
  snapshotRoot: HTMLElement | null | undefined,
  container?: HTMLElement | null,
  framework?: string,
): ViewportAnchor {
  return captureDomAnchor(snapshotRoot, container, { topInset: 20, framework })
}

export function captureEditorAnchor(
  editableRoot: HTMLElement | null | undefined,
  container?: HTMLElement | null,
  framework?: string,
): ViewportAnchor {
  return captureDomAnchor(editableRoot, container, { topInset: 112, framework })
}

function blockMatchesSample(elText: string, sample: string): boolean {
  const norm = normalizeBlockSample(elText, 80).toLocaleLowerCase()
  const target = normalizeBlockSample(sample, 60).toLocaleLowerCase()
  if (!norm || !target) return false
  if (norm === target) return true
  if (norm.startsWith(target) || target.startsWith(norm)) return true
  const probeLen = Math.min(24, target.length)
  if (probeLen >= 6 && norm.includes(target.slice(0, probeLen))) return true
  return false
}

export function findAnchorElement(
  root: HTMLElement,
  anchor: ViewportAnchor,
): { el: HTMLElement; isHeading: boolean } | null {
  const headings = visibleElements(root, HEADING_SELECTOR)
  let matchedHeading: HTMLElement | null = null
  let nextHeading: HTMLElement | null = null

  if (anchor.headingText) {
    const targetHeading = normalizeBlockSample(anchor.headingText, 80).toLocaleLowerCase()
    if (typeof anchor.headingIndex === 'number' && anchor.headingIndex >= 0 && anchor.headingIndex < headings.length) {
      const candidate = headings[anchor.headingIndex]
      if (normalizeBlockSample(candidate.textContent || '', 80).toLocaleLowerCase() === targetHeading) {
        matchedHeading = candidate
        nextHeading = headings[anchor.headingIndex + 1] ?? null
      }
    }
    if (!matchedHeading) {
      const idx = headings.findIndex(
        h => normalizeBlockSample(h.textContent || '', 80).toLocaleLowerCase() === targetHeading,
      )
      if (idx >= 0) {
        matchedHeading = headings[idx]
        nextHeading = headings[idx + 1] ?? null
      }
    }
  }

  if (anchor.blockText) {
    const blocks = visibleElements(root, BLOCK_SELECTOR)
    if (matchedHeading) {
      const startIdx = blocks.indexOf(matchedHeading)
      const endIdx = nextHeading ? blocks.indexOf(nextHeading) : blocks.length
      const slice = startIdx >= 0 ? blocks.slice(startIdx, endIdx > startIdx ? endIdx : blocks.length) : blocks
      const hit = slice.find(el => blockMatchesSample(el.textContent || '', anchor.blockText!))
      if (hit) return { el: hit, isHeading: hit === matchedHeading }
    }
    const globalHit = blocks.find(el => blockMatchesSample(el.textContent || '', anchor.blockText!))
    if (globalHit) return { el: globalHit, isHeading: globalHit.matches(HEADING_SELECTOR) }
  }

  if (matchedHeading) {
    return { el: matchedHeading, isHeading: true }
  }
  return null
}

export function resolveAnchorScrollTop(
  root: HTMLElement | null | undefined,
  container: HTMLElement | null | undefined,
  anchor: ViewportAnchor,
  topInset = 20,
): number {
  const metrics = getScrollMetrics(container)
  if (root) {
    const found = findAnchorElement(root, anchor)
    if (found) {
      const elRect = found.el.getBoundingClientRect()
      const absTop = elRect.top - metrics.containerTop + metrics.scrollTop
      if (found.isHeading && typeof anchor.headingOffsetPx === 'number' && anchor.headingOffsetPx <= 24 && anchor.headingOffsetPx >= -360) {
        return Math.max(0, Math.round(absTop - topInset - anchor.headingOffsetPx))
      }
      return Math.max(0, Math.round(absTop - topInset))
    }
  }
  const maxScroll = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  return Math.max(0, Math.round(anchor.scrollRatio * maxScroll))
}

export function stabilizeScrollAnchor(
  container: HTMLElement | null | undefined,
  observeEl: HTMLElement | null | undefined,
  resolveTargetY: () => number | null,
  timeoutMs = 1500,
): () => void {
  const controller = new AbortController()
  const { signal } = controller
  let observer: ResizeObserver | undefined
  let timer: number | undefined

  const cancel = () => {
    if (signal.aborted) return
    controller.abort()
    observer?.disconnect()
    if (timer !== undefined) window.clearTimeout(timer)
  }

  const align = () => {
    if (signal.aborted) return
    const targetY = resolveTargetY()
    if (targetY !== null && Number.isFinite(targetY)) {
      setScrollTop(container, targetY)
    }
  }

  for (const type of ['wheel', 'touchmove', 'pointerdown'] as const) {
    window.addEventListener(type, cancel, { capture: true, passive: true, signal })
  }
  window.addEventListener(
    'keydown',
    event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        cancel()
      }
    },
    { capture: true, signal },
  )

  if (observeEl && typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(align)
    observer.observe(observeEl)
  }

  align()
  timer = window.setTimeout(cancel, timeoutMs)
  return cancel
}
