import { DARK_THEME_MODES, type ThemeMode } from '../composables/useTheme'
import { openDesktopUrl } from './desktopBridge'
import {
  ensureSvgViewBoxAndSize,
  fetchDrawioText,
  sanitizeInlineDrawioSvg,
} from './drawioApi'

export interface DrawioEditRequest {
  diagramId: string
  title: string
  src: string
  rawSrc: string
  svg: string
  rawSvg: string
  pages: number
  pageSvgs: string[]
  rawPageSvgs: string[]
  pageNames: string[]
  pageIds: string[]
  figureIndex: number
}

export interface SnapshotDrawioOptions {
  sourceId?: string | null
  pageId?: string | null
  onEditDiagram?: (req: DrawioEditRequest) => void
  onFollowLink?: (href: string, body: HTMLElement) => boolean
  onNeedsRender?: (req: DrawioEditRequest) => void
  onLayoutChange?: () => void
}

export interface SnapshotDrawioController {
  destroy(): void
  syncTheme(): void
}

const MIN_ZOOM = 0.25
const MAX_ZOOM = 4.0
const ZOOM_STEP = 0.25
const SETTLE_DEBOUNCE_MS = 120

function clampZoom(z: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100))
}

function isDarkDocumentTheme(): boolean {
  if (typeof document === 'undefined') return false
  const theme = (document.documentElement.dataset.theme || 'koma-paper') as ThemeMode
  return DARK_THEME_MODES.has(theme)
}

function parsePipeOrComma(raw: string | null, sep: string): string[] {
  if (!raw) return []
  return raw
    .split(sep)
    .map(s => s.trim())
    .filter(Boolean)
}

function readFigureMeta(fig: HTMLElement, figureIndex: number): DrawioEditRequest {
  const src = fig.getAttribute('data-drawio-src') || ''
  const rawSrc = fig.getAttribute('data-drawio-raw-src') || src
  const svg =
    fig.getAttribute('data-drawio-svg') ||
    fig.querySelector<HTMLImageElement>('img')?.getAttribute('src') ||
    ''
  const rawSvg = fig.getAttribute('data-drawio-raw-svg') || svg
  const pageSvgs = parsePipeOrComma(fig.getAttribute('data-drawio-page-svgs'), ',')
  const rawPageSvgs = parsePipeOrComma(fig.getAttribute('data-drawio-raw-page-svgs'), ',')
  const resolvedPageSvgs = pageSvgs.length ? pageSvgs : svg ? [svg] : []
  const resolvedRawPageSvgs = rawPageSvgs.length ? rawPageSvgs : rawSvg ? [rawSvg] : resolvedPageSvgs
  const pagesAttr = Number(fig.getAttribute('data-drawio-pages') || resolvedPageSvgs.length || 1)
  const pages = Math.max(1, Number.isSafeInteger(pagesAttr) && pagesAttr <= 1000 ? pagesAttr : 1, resolvedPageSvgs.length)
  const parsedNames = parsePipeOrComma(fig.getAttribute('data-drawio-page-names'), '|')
  const parsedIds = parsePipeOrComma(fig.getAttribute('data-drawio-page-ids'), '|')
  const pageNames = Array.from({ length: pages }, (_, i) => parsedNames[i] || `Page-${i + 1}`)
  const pageIds = Array.from({ length: pages }, (_, i) => parsedIds[i] || `page-${i + 1}`)
  const title =
    fig.getAttribute('data-drawio-title') ||
    fig.querySelector('figcaption')?.textContent?.trim() ||
    'draw.io 架构图'
  const diagramId = fig.getAttribute('data-drawio-id') || `drawio-${figureIndex + 1}`

  return {
    diagramId,
    title,
    src,
    rawSrc,
    svg,
    rawSvg,
    pages,
    pageSvgs: resolvedPageSvgs,
    rawPageSvgs: resolvedRawPageSvgs,
    pageNames,
    pageIds,
    figureIndex,
  }
}

interface VectorZoomHandle {
  getZoom(): number
  setZoom(nextZoom: number, immediate?: boolean): void
  fitToWidth(): void
  applySvg(svg: SVGSVGElement, baseW: number, baseH: number): void
  releaseSvg(): void
  destroy(): void
}

/**
 * Two-stage HD vector zoom controller:
 * - Stage 1 (during gesture): GPU-composited `transform: scale(target / committed)` with a 60 fps target.
 * - Stage 2 (after 120ms debounce): commits true `<svg width/height>` vector dimensions and
 *   resets `scale` transform back to none so browser re-rasterizes vector paths & text crisply.
 */
function createTwoStageVectorZoom(
  viewport: HTMLElement,
  layer: HTMLElement,
  onZoomStateChange: (displayZoom: number, committedZoom: number) => void,
  options: { enablePan?: boolean } = {},
): VectorZoomHandle {
  let svgEl: SVGSVGElement | null = null
  let baseW = 640
  let baseH = 360
  let displayZoom = 1
  let committedZoom = 1
  let panX = 0
  let panY = 0
  let settleTimer: number | null = null

  // Unified Pointer Events state for single-finger pan & two-finger pinch-to-zoom
  const activePointers = new Map<number, { x: number; y: number }>()
  let dragging = false
  let dragPointerId: number | null = null
  let dragStartX = 0
  let dragStartY = 0
  let dragOrigX = 0
  let dragOrigY = 0
  let pinching = false
  let pinchStartDist = 0
  let pinchStartZoom = 1
  let pinchStartMidX = 0
  let pinchStartMidY = 0
  let pinchStartPanX = 0
  let pinchStartPanY = 0

  const syncTouchAction = () => {
    const mode = options.enablePan || displayZoom > 1.01 || pinching ? 'none' : 'pan-y'
    viewport.style.touchAction = mode
    viewport.dataset.drawioTouchAction = mode
  }
  syncTouchAction()

  const applyTransform = () => {
    const ratio = committedZoom > 0 ? displayZoom / committedZoom : 1
    const hasScale = Math.abs(ratio - 1) > 0.001
    const hasPan = Math.abs(panX) > 0.5 || Math.abs(panY) > 0.5
    layer.dataset.drawioPan = `${Math.round(panX)},${Math.round(panY)}`
    if (hasScale) {
      layer.style.willChange = 'transform'
      layer.style.transformOrigin = '0 0'
      layer.style.transform = hasPan
        ? `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${ratio.toFixed(4)})`
        : `scale(${ratio.toFixed(4)})`
    } else if (hasPan) {
      layer.style.willChange = 'transform'
      layer.style.transformOrigin = '0 0'
      layer.style.transform = `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0)`
    } else {
      layer.style.willChange = ''
      layer.style.transform = ''
    }
  }

  const commitVectorRedraw = () => {
    settleTimer = null
    committedZoom = displayZoom
    if (svgEl) {
      const targetW = Math.max(1, Math.round(baseW * committedZoom))
      const targetH = Math.max(1, Math.round(baseH * committedZoom))
      svgEl.setAttribute('width', String(targetW))
      svgEl.setAttribute('height', String(targetH))
      svgEl.style.width = `${targetW}px`
      svgEl.style.height = `${targetH}px`
      svgEl.style.maxWidth = 'none'
    }
    // Reset CSS scale back to 1 (no scale() left on layer -> zero blurry bitmap cache!)
    applyTransform()
    layer.dataset.drawioCommittedZoom = String(Math.round(committedZoom * 100))
    onZoomStateChange(displayZoom, committedZoom)
  }

  const scheduleCommit = (immediate = false) => {
    if (settleTimer !== null) {
      window.clearTimeout(settleTimer)
      settleTimer = null
    }
    if (immediate) {
      commitVectorRedraw()
      return
    }
    settleTimer = window.setTimeout(commitVectorRedraw, SETTLE_DEBOUNCE_MS)
  }

  const setZoom = (nextZoom: number, immediate = false) => {
    const clamped = clampZoom(nextZoom)
    displayZoom = clamped
    if (!options.enablePan && displayZoom <= 1.01) {
      panX = 0
      panY = 0
    }
    layer.dataset.drawioZoom = String(Math.round(displayZoom * 100))
    syncTouchAction()
    applyTransform()
    onZoomStateChange(displayZoom, committedZoom)
    scheduleCommit(immediate)
  }

  const fitToWidth = () => {
    const availW = Math.max(240, viewport.clientWidth - 24)
    const ratio = baseW > 0 ? Math.min(1, availW / baseW) : 1
    panX = 0
    panY = 0
    setZoom(ratio, true)
  }

  const applySvg = (svg: SVGSVGElement, nextBaseW: number, nextBaseH: number) => {
    svgEl = svg
    baseW = nextBaseW
    baseH = nextBaseH
    layer.replaceChildren(svg)
    commitVectorRedraw()
  }

  // Wheel zoom: Ctrl/Meta + wheel in inline mode; plain wheel in lightbox (enablePan)
  const onWheel = (event: WheelEvent) => {
    if (!options.enablePan && !event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    const delta = event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP
    setZoom(displayZoom + delta, false)
  }

  const beginPinchFromPointers = () => {
    const pts = Array.from(activePointers.values())
    if (pts.length < 2) return
    const [p1, p2] = pts
    const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y)
    pinching = true
    dragging = false
    dragPointerId = null
    viewport.classList.remove('is-dragging')
    pinchStartDist = Math.max(10, dist)
    pinchStartZoom = displayZoom
    pinchStartMidX = (p1.x + p2.x) / 2
    pinchStartMidY = (p1.y + p2.y) / 2
    pinchStartPanX = panX
    pinchStartPanY = panY
    syncTouchAction()
  }

  // Unified Pointer Events: single-finger pan (when zoomed > 100% or lightbox) + two-finger pinch
  const onPointerDown = (event: PointerEvent) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (event.target instanceof Element && event.target.closest('a, button')) return

    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (activePointers.size >= 2) {
      beginPinchFromPointers()
      try {
        viewport.setPointerCapture(event.pointerId)
      } catch {
        // ignore
      }
      return
    }

    const canPan = Boolean(options.enablePan) || displayZoom > 1.01
    if (!canPan) return

    dragging = true
    dragPointerId = event.pointerId
    dragStartX = event.clientX
    dragStartY = event.clientY
    dragOrigX = panX
    dragOrigY = panY
    viewport.classList.add('is-dragging')
    try {
      viewport.setPointerCapture(event.pointerId)
    } catch {
      // ignore
    }
  }

  const onPointerMove = (event: PointerEvent) => {
    if (!activePointers.has(event.pointerId)) return
    activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY })

    if (pinching && activePointers.size >= 2) {
      const [p1, p2] = Array.from(activePointers.values())
      const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y)
      const midX = (p1.x + p2.x) / 2
      const midY = (p1.y + p2.y) / 2
      const nextZoom = clampZoom(pinchStartZoom * (dist / pinchStartDist))
      if (options.enablePan || nextZoom > 1.01) {
        panX = pinchStartPanX + (midX - pinchStartMidX)
        panY = pinchStartPanY + (midY - pinchStartMidY)
      }
      displayZoom = nextZoom
      layer.dataset.drawioZoom = String(Math.round(displayZoom * 100))
      syncTouchAction()
      applyTransform()
      onZoomStateChange(displayZoom, committedZoom)
      return
    }

    if (dragging && dragPointerId === event.pointerId) {
      panX = dragOrigX + (event.clientX - dragStartX)
      panY = dragOrigY + (event.clientY - dragStartY)
      applyTransform()
    }
  }

  const onPointerUp = (event: PointerEvent) => {
    const wasTracked = activePointers.delete(event.pointerId)
    try {
      if (viewport.hasPointerCapture?.(event.pointerId)) {
        viewport.releasePointerCapture(event.pointerId)
      }
    } catch {
      // ignore
    }

    if (pinching && activePointers.size < 2) {
      pinching = false
      if (!options.enablePan && displayZoom <= 1.01) {
        panX = 0
        panY = 0
      }
      syncTouchAction()
      applyTransform()
      // Schedule Stage-2 true <svg> vector redraw 120ms after pinch ends
      scheduleCommit(false)

      // Smoothly transition remaining single finger into pan if still zoomed in
      if (activePointers.size === 1 && (options.enablePan || displayZoom > 1.01)) {
        const [remId, remPt] = Array.from(activePointers.entries())[0]
        dragging = true
        dragPointerId = remId
        dragStartX = remPt.x
        dragStartY = remPt.y
        dragOrigX = panX
        dragOrigY = panY
        viewport.classList.add('is-dragging')
      }
      return
    }

    if (dragging && (dragPointerId === event.pointerId || !wasTracked)) {
      dragging = false
      dragPointerId = null
      viewport.classList.remove('is-dragging')
    }
  }

  const onDblClick = (event: MouseEvent) => {
    if (!options.enablePan && displayZoom <= 1.01) return
    if (event.target instanceof Element && event.target.closest('a, button')) return
    panX = 0
    panY = 0
    setZoom(1, true)
  }

  // Fallback TouchEvent pinch for WebViews that suppress multi-touch PointerEvents
  let touchPinchStartDist = 0
  let touchPinchStartZoom = 1
  const touchDist = (t1: Touch, t2: Touch) =>
    Math.hypot(t1.clientX - t2.clientX, t1.clientY - t2.clientY)

  const onTouchStart = (event: TouchEvent) => {
    if (pinching) return
    if (event.touches.length === 2) {
      touchPinchStartDist = touchDist(event.touches[0], event.touches[1])
      touchPinchStartZoom = displayZoom
    }
  }

  const onTouchMove = (event: TouchEvent) => {
    if (pinching) {
      if (event.touches.length >= 2) event.preventDefault()
      return
    }
    if (event.touches.length === 2 && touchPinchStartDist > 10) {
      event.preventDefault()
      const dist = touchDist(event.touches[0], event.touches[1])
      setZoom(touchPinchStartZoom * (dist / touchPinchStartDist), false)
    }
  }

  const onTouchEnd = () => {
    if (touchPinchStartDist > 0) {
      touchPinchStartDist = 0
      scheduleCommit(false)
    }
  }

  viewport.addEventListener('wheel', onWheel, { passive: false })
  viewport.addEventListener('pointerdown', onPointerDown)
  viewport.addEventListener('pointermove', onPointerMove)
  viewport.addEventListener('pointerup', onPointerUp)
  viewport.addEventListener('pointercancel', onPointerUp)
  viewport.addEventListener('dblclick', onDblClick)
  viewport.addEventListener('touchstart', onTouchStart, { passive: true })
  viewport.addEventListener('touchmove', onTouchMove, { passive: false })
  viewport.addEventListener('touchend', onTouchEnd, { passive: true })
  viewport.addEventListener('touchcancel', onTouchEnd, { passive: true })

  return {
    getZoom: () => displayZoom,
    setZoom,
    fitToWidth,
    applySvg,
    releaseSvg() { svgEl = null },
    destroy() {
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer)
        settleTimer = null
      }
      activePointers.clear()
      viewport.removeEventListener('wheel', onWheel)
      viewport.removeEventListener('pointerdown', onPointerDown)
      viewport.removeEventListener('pointermove', onPointerMove)
      viewport.removeEventListener('pointerup', onPointerUp)
      viewport.removeEventListener('pointercancel', onPointerUp)
      viewport.removeEventListener('dblclick', onDblClick)
      viewport.removeEventListener('touchstart', onTouchStart)
      viewport.removeEventListener('touchmove', onTouchMove)
      viewport.removeEventListener('touchend', onTouchEnd)
      viewport.removeEventListener('touchcancel', onTouchEnd)
    },
  }
}

export function enhanceSnapshotDrawio(
  container: HTMLElement,
  options: SnapshotDrawioOptions = {},
): SnapshotDrawioController {
  const figures = Array.from(container.querySelectorAll<HTMLElement>('figure.rich-drawio'))
  if (!figures.length) {
    return { destroy() {}, syncTheme() {} }
  }

  const cleanups: Array<() => void> = []
  const themeSyncers: Array<() => void> = []
  const abortController = new AbortController()
  let lightboxVersion = 0
  let activeLightboxCleanup: (() => void) | null = null

  const closeActiveLightbox = () => {
    lightboxVersion++
    if (activeLightboxCleanup) {
      activeLightboxCleanup()
      activeLightboxCleanup = null
    }
  }

  const handleLinkClick = (
    event: MouseEvent,
    meta: DrawioEditRequest,
    switchPageById: (pageId: string) => void,
  ) => {
    const target = event.target instanceof Element ? event.target.closest('a') : null
    if (!target) return
    const href = (
      target.getAttribute('href') ||
      target.getAttribute('xlink:href') ||
      target.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ||
      ''
    ).trim()
    if (!href) return
    event.preventDefault()
    event.stopPropagation()

    // 1. Internal draw.io page jump: data:page/id,<pageId>
    if (href.toLowerCase().startsWith('data:page/id,')) {
      const targetPageId = href.slice('data:page/id,'.length).trim()
      if (targetPageId) switchPageById(targetPageId)
      return
    }

    // 2. Same-chapter anchor jump: #<id>
    if (href.startsWith('#')) {
      const anchorId = decodeURIComponent(href.slice(1))
      if (!anchorId) return
      const el =
        container.querySelector(`[id="${CSS.escape(anchorId)}"]`) ||
        document.getElementById(anchorId)
      if (el) {
        closeActiveLightbox()
        el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
      return
    }

    // 3. External http(s) link
    if (/^https?:\/\//i.test(href)) {
      void openDesktopUrl(href)
      return
    }

    // 4. Cross-chapter link (koma://chapter/<pageId>[#anchor] or relative <chapter>.html)
    if (options.onFollowLink) {
      closeActiveLightbox()
      options.onFollowLink(href, container)
    }
  }

  const observer =
    typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver(
          entries => {
            for (const entry of entries) {
              const fig = entry.target as HTMLElement & {
                __drawioHydrate?: () => void
                __drawioDehydrate?: () => void
              }
              if (entry.isIntersecting) {
                fig.__drawioHydrate?.()
              } else if (entry.boundingClientRect.bottom < -2200 || entry.boundingClientRect.top > window.innerHeight + 2200) {
                fig.__drawioDehydrate?.()
              }
            }
          },
          { rootMargin: '240px 0px' },
        )
      : null

  figures.forEach((fig, figureIndex) => {
    const meta = readFigureMeta(fig, figureIndex)
    const canvas = fig.querySelector<HTMLElement>('.rich-drawio-canvas')
    if (!canvas) return

    // Preserve original lazy <img> for instant first paint & dehydration fallback
    const fallbackImg = canvas.querySelector<HTMLImageElement>('img')
    const svgTextCache = new Map<number, string>()
    let activePageIndex = 0
    let hydrated = false
    let hydrating = false
    let darkInvertOverride: boolean | null = null

    // Build top toolbar
    const toolbar = document.createElement('div')
    toolbar.className = 'rich-drawio-toolbar'
    toolbar.setAttribute('data-snapshot-ui', '1')

    const titleSpan = document.createElement('span')
    titleSpan.className = 'rich-drawio-title'
    titleSpan.textContent = meta.title

    const actions = document.createElement('div')
    actions.className = 'rich-drawio-actions'

    const mkBtn = (label: string, title: string, cls = 'rich-drawio-btn', testAttr?: string) => {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = cls
      btn.textContent = label
      btn.title = title
      btn.setAttribute('aria-label', title)
      if (testAttr) btn.setAttribute('data-drawio-action', testAttr)
      return btn
    }

    const zoomOutBtn = mkBtn('−', '缩小 (Ctrl+滚轮)', 'rich-drawio-btn', 'zoom-out')
    const zoomReadoutBtn = mkBtn('100%', '点击重置为 100%', 'rich-drawio-btn rich-drawio-zoom-readout', 'zoom-reset')
    const zoomInBtn = mkBtn('+', '放大 (Ctrl+滚轮，最高 400%)', 'rich-drawio-btn', 'zoom-in')
    const fitBtn = mkBtn('适应', '适应宽度', 'rich-drawio-btn', 'zoom-fit')
    const invertBtn = mkBtn('反色', '切换暗色自适应反色', 'rich-drawio-btn', 'toggle-invert')
    const fullscreenBtn = mkBtn('全屏', '全屏灯箱查看与拖拽', 'rich-drawio-btn', 'fullscreen')
    const editBtn = mkBtn('编辑图表', '在离线 draw.io 编辑器中修改此图', 'rich-drawio-btn rich-drawio-edit-btn', 'edit')

    actions.append(zoomOutBtn, zoomReadoutBtn, zoomInBtn, fitBtn, invertBtn, fullscreenBtn)
    if (options.onEditDiagram) {
      actions.append(editBtn)
    }
    toolbar.append(titleSpan, actions)

    // Viewport + vector layer
    const viewport = document.createElement('div')
    viewport.className = 'rich-drawio-viewport'
    const vectorLayer = document.createElement('div')
    vectorLayer.className = 'rich-drawio-vector-layer'
    if (fallbackImg) {
      vectorLayer.appendChild(fallbackImg)
    }
    viewport.appendChild(vectorLayer)
    canvas.replaceChildren(viewport)

    fig.insertBefore(toolbar, canvas)

    // Multi-page tab bar (zero-iframe instant switching)
    const tabButtons: HTMLButtonElement[] = []
    let tabBar: HTMLElement | null = null
    if (meta.pages > 1) {
      tabBar = document.createElement('div')
      tabBar.className = 'rich-drawio-tabs'
      tabBar.setAttribute('data-snapshot-ui', '1')
      meta.pageNames.forEach((name, idx) => {
        const tab = document.createElement('button')
        tab.type = 'button'
        tab.className = `rich-drawio-tab${idx === 0 ? ' is-active' : ''}`
        tab.textContent = name
        tab.setAttribute('data-drawio-page-index', String(idx))
        tab.setAttribute('data-drawio-page-id', meta.pageIds[idx] || `page-${idx + 1}`)
        tab.addEventListener('click', () => {
          void loadPage(idx)
        })
        tabButtons.push(tab)
        tabBar!.appendChild(tab)
      })
      canvas.after(tabBar)
    }

    const syncInvertState = () => {
      const dark = isDarkDocumentTheme()
      const shouldInvert = darkInvertOverride !== null ? darkInvertOverride : dark
      fig.classList.toggle('is-dark-invert', shouldInvert)
      invertBtn.classList.toggle('is-active', shouldInvert)
      invertBtn.style.display = dark || darkInvertOverride !== null ? '' : 'none'
    }
    syncInvertState()
    themeSyncers.push(syncInvertState)

    const zoomCtrl = createTwoStageVectorZoom(viewport, vectorLayer, (displayZoom, committedZoom) => {
      zoomReadoutBtn.textContent = `${Math.round(displayZoom * 100)}%`
      fig.dataset.drawioZoom = String(Math.round(displayZoom * 100))
      fig.dataset.drawioCommittedZoom = String(Math.round(committedZoom * 100))
    })

    const renderSvgText = (rawSvg: string) => {
      const svg = sanitizeInlineDrawioSvg(rawSvg)
      if (!svg) return false
      const { width, height } = ensureSvgViewBoxAndSize(svg)
      svg.classList.add('rich-drawio-svg')
      zoomCtrl.applySvg(svg, width, height)
      hydrated = true
      fig.dataset.drawioHydrated = '1'
      options.onLayoutChange?.()
      return true
    }

    const loadPage = async (pageIdx: number): Promise<string | null> => {
      const safeIdx = Math.max(0, Math.min(pageIdx, meta.pageSvgs.length - 1))
      activePageIndex = safeIdx
      fig.dataset.drawioActivePage = String(safeIdx)
      tabButtons.forEach((btn, i) => btn.classList.toggle('is-active', i === safeIdx))

      const cached = svgTextCache.get(safeIdx)
      if (cached) {
        renderSvgText(cached)
        return cached
      }
      const targetUrl = meta.pageSvgs[safeIdx] || meta.svg
      if (!targetUrl) return null
      try {
        const text = await fetchDrawioText(targetUrl, abortController.signal)
        if (abortController.signal.aborted) return null
        if (safeIdx !== activePageIndex) return null
        svgTextCache.set(safeIdx, text)
        renderSvgText(text)
        return text
      } catch {
        return null
      }
    }

    const switchPageById = (pageId: string) => {
      const idx = meta.pageIds.findIndex(id => id === pageId)
      if (idx >= 0) {
        void loadPage(idx)
      }
    }

    const hydrate = async () => {
      if (hydrated || hydrating) return
      hydrating = true
      try {
        await loadPage(activePageIndex)
        if (!abortController.signal.aborted && fig.getAttribute('data-drawio-needs-render') === '1' && options.onNeedsRender) {
          options.onNeedsRender(meta)
        }
      } finally {
        hydrating = false
      }
    }

    const dehydrate = () => {
      // Keep hydrated if user zoomed in; only release when far off-screen at 100%
      if (!hydrated || Math.abs(zoomCtrl.getZoom() - 1) > 0.05) return
      hydrated = false
      zoomCtrl.releaseSvg()
      svgTextCache.clear()
      delete fig.dataset.drawioHydrated
      if (fallbackImg) {
        fallbackImg.src = meta.pageSvgs[activePageIndex] || meta.svg
        vectorLayer.replaceChildren(fallbackImg)
      }
    }

    const figExt = fig as HTMLElement & {
      __drawioHydrate?: () => void
      __drawioDehydrate?: () => void
    }
    figExt.__drawioHydrate = () => void hydrate()
    figExt.__drawioDehydrate = dehydrate

    if (observer) {
      observer.observe(fig)
    } else {
      void hydrate()
    }

    // Wire toolbar buttons
    zoomOutBtn.addEventListener('click', () => {
      void hydrate().then(() => zoomCtrl.setZoom(zoomCtrl.getZoom() - ZOOM_STEP, false))
    })
    zoomInBtn.addEventListener('click', () => {
      void hydrate().then(() => zoomCtrl.setZoom(zoomCtrl.getZoom() + ZOOM_STEP, false))
    })
    zoomReadoutBtn.addEventListener('click', () => {
      void hydrate().then(() => zoomCtrl.setZoom(1, true))
    })
    fitBtn.addEventListener('click', () => {
      void hydrate().then(() => zoomCtrl.fitToWidth())
    })
    invertBtn.addEventListener('click', () => {
      const currentlyInverted = fig.classList.contains('is-dark-invert')
      darkInvertOverride = !currentlyInverted
      syncInvertState()
    })
    editBtn.addEventListener('click', () => {
      options.onEditDiagram?.(meta)
    })

    // Delegated SVG link drill-down
    const onCanvasClick = (event: MouseEvent) => handleLinkClick(event, meta, switchPageById)
    vectorLayer.addEventListener('click', onCanvasClick)

    // Fullscreen Lightbox
    const openLightbox = async () => {
      closeActiveLightbox()
      const version = lightboxVersion
      const svgText = svgTextCache.get(activePageIndex) || await loadPage(activePageIndex)
      if (!svgText || version !== lightboxVersion || abortController.signal.aborted) return

      const overlay = document.createElement('div')
      overlay.className = 'rich-drawio-lightbox'
      overlay.setAttribute('data-drawio-lightbox', '1')
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-label', meta.title)

      const header = document.createElement('div')
      header.className = 'rich-drawio-lightbox-header'

      const lbTitle = document.createElement('span')
      lbTitle.className = 'rich-drawio-lightbox-title'
      lbTitle.textContent = meta.title

      const lbActions = document.createElement('div')
      lbActions.className = 'rich-drawio-actions'

      const lbOut = mkBtn('−', '缩小', 'rich-drawio-btn', 'lb-zoom-out')
      const lbReadout = mkBtn('100%', '点击重置 100%', 'rich-drawio-btn rich-drawio-zoom-readout', 'lb-zoom-reset')
      const lbIn = mkBtn('+', '放大（最高 400%）', 'rich-drawio-btn', 'lb-zoom-in')
      const lbFit = mkBtn('适应', '适应屏幕', 'rich-drawio-btn', 'lb-zoom-fit')
      const lbEdit = mkBtn('编辑图表', '进入全屏 draw.io 编辑器', 'rich-drawio-btn rich-drawio-edit-btn', 'lb-edit')
      const lbClose = mkBtn('关闭', '关闭灯箱 (Esc)', 'rich-drawio-btn', 'lb-close')

      lbActions.append(lbOut, lbReadout, lbIn, lbFit)
      if (options.onEditDiagram) lbActions.append(lbEdit)
      lbActions.append(lbClose)
      header.append(lbTitle, lbActions)

      const lbViewport = document.createElement('div')
      lbViewport.className = 'rich-drawio-lightbox-viewport'
      if (fig.classList.contains('is-dark-invert')) {
        lbViewport.classList.add('is-dark-invert')
      }
      const lbLayer = document.createElement('div')
      lbLayer.className = 'rich-drawio-vector-layer'
      lbViewport.appendChild(lbLayer)

      overlay.append(header, lbViewport)

      // Lightbox multi-page tabs if multi-page
      let lbTabs: HTMLButtonElement[] = []
      if (meta.pages > 1) {
        const lbTabBar = document.createElement('div')
        lbTabBar.className = 'rich-drawio-tabs rich-drawio-lightbox-tabs'
        meta.pageNames.forEach((name, idx) => {
          const t = document.createElement('button')
          t.type = 'button'
          t.className = `rich-drawio-tab${idx === activePageIndex ? ' is-active' : ''}`
          t.textContent = name
          t.addEventListener('click', () => {
            void loadPage(idx).then(nextText => {
              if (!nextText || !overlay.isConnected || activePageIndex !== idx) return
              const nextSvg = sanitizeInlineDrawioSvg(nextText)
              if (!nextSvg) return
              const dims = ensureSvgViewBoxAndSize(nextSvg)
              nextSvg.classList.add('rich-drawio-svg')
              lbZoomCtrl.applySvg(nextSvg, dims.width, dims.height)
              lbTabs.forEach((b, i) => b.classList.toggle('is-active', i === idx))
            })
          })
          lbTabs.push(t)
          lbTabBar.appendChild(t)
        })
        overlay.appendChild(lbTabBar)
      }

      document.body.appendChild(overlay)

      const lbZoomCtrl = createTwoStageVectorZoom(
        lbViewport,
        lbLayer,
        (displayZoom, committedZoom) => {
          lbReadout.textContent = `${Math.round(displayZoom * 100)}%`
          overlay.dataset.drawioZoom = String(Math.round(displayZoom * 100))
          overlay.dataset.drawioCommittedZoom = String(Math.round(committedZoom * 100))
        },
        { enablePan: true },
      )

      const parsedSvg = sanitizeInlineDrawioSvg(svgText)
      if (parsedSvg) {
        const dims = ensureSvgViewBoxAndSize(parsedSvg)
        parsedSvg.classList.add('rich-drawio-svg')
        lbZoomCtrl.applySvg(parsedSvg, dims.width, dims.height)
      }

      const onLbKeydown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          closeActiveLightbox()
        }
      }
      const onLbCloseMobileOverlay = (e: Event) => {
        if (document.querySelector('dialog[open]')) return
        e.preventDefault()
        closeActiveLightbox()
      }
      const onLbBackdropClick = (e: MouseEvent) => {
        if (e.target === overlay) closeActiveLightbox()
      }
      const onLbLinkClick = (e: MouseEvent) => {
        handleLinkClick(e, meta, pageId => {
          const idx = meta.pageIds.findIndex(id => id === pageId)
          if (idx >= 0) lbTabs[idx]?.click()
        })
      }

      lbOut.addEventListener('click', () => lbZoomCtrl.setZoom(lbZoomCtrl.getZoom() - ZOOM_STEP, false))
      lbIn.addEventListener('click', () => lbZoomCtrl.setZoom(lbZoomCtrl.getZoom() + ZOOM_STEP, false))
      lbReadout.addEventListener('click', () => lbZoomCtrl.setZoom(1, true))
      lbFit.addEventListener('click', () => lbZoomCtrl.fitToWidth())
      lbEdit.addEventListener('click', () => {
        closeActiveLightbox()
        options.onEditDiagram?.(meta)
      })
      lbClose.addEventListener('click', closeActiveLightbox)
      lbLayer.addEventListener('click', onLbLinkClick)
      overlay.addEventListener('click', onLbBackdropClick)
      document.addEventListener('keydown', onLbKeydown)
      window.addEventListener('ll:close-mobile-overlay', onLbCloseMobileOverlay)

      activeLightboxCleanup = () => {
        document.removeEventListener('keydown', onLbKeydown)
        window.removeEventListener('ll:close-mobile-overlay', onLbCloseMobileOverlay)
        overlay.removeEventListener('click', onLbBackdropClick)
        lbLayer.removeEventListener('click', onLbLinkClick)
        lbZoomCtrl.destroy()
        overlay.remove()
      }
    }

    fullscreenBtn.addEventListener('click', () => {
      void openLightbox()
    })

    cleanups.push(() => {
      observer?.unobserve(fig)
      vectorLayer.removeEventListener('click', onCanvasClick)
      zoomCtrl.destroy()
      svgTextCache.clear()
      delete figExt.__drawioHydrate
      delete figExt.__drawioDehydrate
    })
  })

  return {
    destroy() {
      abortController.abort()
      closeActiveLightbox()
      observer?.disconnect()
      for (const fn of cleanups) fn()
    },
    syncTheme() {
      for (const fn of themeSyncers) fn()
    },
  }
}
