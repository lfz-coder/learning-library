export interface ViewPosition { zoom: number; x: number; y: number }
type Point = { x: number; y: number }
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const midpoint = (a: Point, b: Point) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
const origin = { x: 0, y: 0 }

// Both the SVG and the gesture transform are centered in the same fixed viewport.
// x/y always measure CSS pixels from its center, independent of rasterization scale.
export function createDrawioViewport(
  viewport: HTMLElement, layer: HTMLElement,
  update: (zoom: number, committed: number) => void, fullscreen = false,
) {
  let svg: SVGSVGElement | null = null
  let width = 1, height = 1
  let vw = viewport.clientWidth, vh = viewport.clientHeight
  let view: ViewPosition = { zoom: 1, ...origin }
  let committed = 1
  let frame = 0, timer = 0
  let fitted = true
  const events = new AbortController()
  const { signal } = events
  const pointers = new Map<number, Point>()
  let start = view, anchor = origin, span = 0
  let moved = false, suppress = false
  let lastTap: (Point & { time: number }) | undefined
  const fitZoom = () => Math.min(1, Math.max(1, vw - 24) / width, Math.max(1, vh - 24) / height)
  const local = (e: MouseEvent): Point => {
    const r = viewport.getBoundingClientRect()
    return { x: e.clientX - r.left - r.width / 2, y: e.clientY - r.top - r.height / 2 }
  }
  const canPan = () => fullscreen || view.zoom > fitZoom() + 0.0001
  function paint() {
    frame = 0
    const { x, y, zoom } = view
    const ratio = zoom / committed
    const pan = x || y ? `translate3d(${x}px, ${y}px, 0)` : ''
    layer.style.transform = ratio === 1 ? pan : `${pan} scale(${ratio})`
    layer.dataset.drawioPan = `${Math.round(x)},${Math.round(y)}`
    layer.dataset.drawioZoom = String(Math.round(zoom * 100))
    const mode = canPan() || pointers.size > 1 ? 'none' : 'pan-y'
    if (mode !== viewport.style.touchAction) {
      viewport.style.touchAction = mode
      viewport.dataset.drawioTouchAction = mode
    }
    update(zoom, committed)
  }
  function commit() {
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    if (svg && (committed !== view.zoom || !svg.style.width)) {
      committed = view.zoom
      for (const [attr, size] of [['width', width], ['height', height]] as const) {
        const value = size * committed
        svg.setAttribute(attr, String(value))
        svg.style[attr] = value + 'px'
      }
      layer.dataset.drawioCommittedZoom = String(Math.round(committed * 100))
    }
    layer.style.willChange = ''
    paint()
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(paint)
    layer.style.willChange = 'transform'
    clearTimeout(timer)
    timer = window.setTimeout(commit, 120)
  }
  // Keep a strip of the drawing reachable. Compress the last 36px of travel.
  function bound(offset: number, size: number, available: number) {
    const limit = (available + size) / 2 - Math.min(80, size / 2, available / 3)
    const edge = Math.max(0, limit - 36)
    if (Math.abs(offset) <= edge) return offset
    return Math.sign(offset) * (edge + (limit - edge) * Math.tanh((Math.abs(offset) - edge) / 36))
  }
  function move(from: ViewPosition, next: number, source: Point, target = source) {
    if (!svg) return
    const zoom = Math.max(Math.min(0.25, fitZoom()), Math.min(4, next))
    const ratio = zoom / from.zoom
    view = {
      zoom,
      x: bound(target.x + (from.x - source.x) * ratio, width * zoom, vw),
      y: bound(target.y + (from.y - source.y) * ratio, height * zoom, vh),
    }
    fitted = false
    schedule()
  }
  function reset(zoom = fitZoom()) {
    fitted = zoom === fitZoom()
    view = { zoom, ...origin }
    commit()
  }
  function restore(position: ViewPosition) {
    view = position
    fitted = position.zoom === fitZoom() && !position.x && !position.y
    commit()
  }
  const observer = new ResizeObserver(() => {
    vw = viewport.clientWidth
    vh = viewport.clientHeight
    if (!svg || !vw || !vh) return
    if (fitted) reset()
    else move(view, view.zoom, origin)
  })
  observer.observe(viewport)

  let trackpadUntil = 0
  viewport.addEventListener('wheel', e => {
    if (!svg) return
    const modifier = e.ctrlKey || e.metaKey
    // Pixel wheels expose no device id. Retain a precision scroll classification
    // across momentum ticks, including large deltas at the peak of a swipe.
    if (!modifier && !e.deltaMode && (e.deltaX || Math.abs(e.deltaY) < 50 || !Number.isInteger(e.deltaY))) {
      trackpadUntil = performance.now() + 160
    }
    const scroll = !modifier && (e.deltaX || performance.now() < trackpadUntil)
    if (!modifier && !fullscreen && !(scroll && (e.deltaX || canPan()))) return
    e.preventDefault()
    if (scroll) {
      move(view, view.zoom, origin, { x: -e.deltaX, y: -e.deltaY })
    } else if (e.deltaY) {
      const delta = e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? vh : 1)
      const speed = modifier && Math.abs(delta) < 50 ? 0.01 : 0.0025
      move(view, view.zoom * Math.exp(-Math.max(-0.5, Math.min(0.5, delta * speed))), local(e))
    }
  }, { passive: false, signal })

  // Safari desktop reports trackpad pinch as GestureEvents instead of Ctrl+wheel.
  let gesture: { view: ViewPosition; point: Point } | undefined
  viewport.addEventListener('gesturestart', e => {
    if (pointers.size) return
    e.preventDefault()
    gesture = { view, point: local(e as MouseEvent) }
  }, { passive: false, signal })
  viewport.addEventListener('gesturechange', e => {
    if (!gesture || pointers.size) return
    e.preventDefault()
    const event = e as MouseEvent & { scale: number }
    if (Number.isFinite(event.scale)) {
      move(gesture.view, gesture.view.zoom * event.scale, gesture.point, local(event))
    }
  }, { passive: false, signal })
  viewport.addEventListener('gestureend', () => { gesture = undefined }, { signal })

  function begin() {
    const [a, b] = pointers.values()
    start = view
    anchor = b ? midpoint(a, b) : a
    span = b ? Math.max(1, distance(a, b)) : 0
    if (b) moved = suppress = true
  }
  viewport.addEventListener('dragstart', e => e.preventDefault(), { signal })
  viewport.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !svg) return
    if (!pointers.size) moved = suppress = false
    pointers.set(e.pointerId, local(e))
    begin()
  }, { signal })
  viewport.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return
    const point = local(e)
    pointers.set(e.pointerId, point)
    if (!moved && distance(point, anchor) < 5) return
    moved = suppress = true
    if (!span && e.pointerType === 'touch' && !canPan()) return
    if (e.isTrusted && !viewport.hasPointerCapture(e.pointerId)) viewport.setPointerCapture(e.pointerId)
    viewport.classList.add('is-dragging')
    const [a, b] = pointers.values()
    if (b) move(start, start.zoom * distance(a, b) / span, anchor, midpoint(a, b))
    else move(start, start.zoom, anchor, a)
  }, { signal })
  function end(e: PointerEvent) {
    if (!pointers.delete(e.pointerId)) return
    if (pointers.size) return begin()
    viewport.classList.remove('is-dragging')
    if (moved || e.type !== 'pointerup') {
      lastTap = undefined
      schedule()
      return
    }
    if (e.pointerType !== 'touch' || (e.target instanceof Element && e.target.closest('a'))) return
    const point = local(e)
    const time = performance.now()
    if (lastTap && time - lastTap.time < 320 && distance(point, lastTap) < 26) {
      if (view.zoom > fitZoom() + 0.001) reset()
      else move(view, fitZoom() * 2, point)
      lastTap = undefined
      suppress = true
    } else lastTap = { ...point, time }
  }
  viewport.addEventListener('pointerup', end, { signal })
  viewport.addEventListener('pointercancel', end, { signal })
  viewport.addEventListener('pointerleave', e => {
    if (!viewport.hasPointerCapture(e.pointerId)) end(e)
  }, { signal })
  viewport.addEventListener('touchmove', e => {
    if ((e.touches.length > 1 || (moved && canPan())) && e.cancelable) e.preventDefault()
  }, { passive: false, signal })
  viewport.addEventListener('click', e => {
    if (suppress && e.detail) {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
  }, { capture: true, signal })
  viewport.addEventListener('dblclick', e => {
    if (!suppress && !(e.target instanceof Element && e.target.closest('a'))) reset()
  }, { signal })

  function releaseSvg() {
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    frame = 0
    pointers.clear()
    gesture = lastTap = undefined
    viewport.classList.remove('is-dragging')
    layer.style.willChange = layer.style.transform = ''
    svg = null
    layer.replaceChildren()
  }
  return {
    position: () => view,
    getZoom: () => view.zoom,
    setZoom: (zoom: number) => move(view, zoom, origin),
    reset, restore,
    applySvg(next: SVGSVGElement, w: number, h: number) {
      releaseSvg()
      svg = next
      width = w
      height = h
      if (!fullscreen) viewport.style.aspectRatio = `${w} / ${h}`
      layer.replaceChildren(svg)
      vw = viewport.clientWidth
      vh = viewport.clientHeight
      committed = 0
      reset()
    },
    releaseSvg,
    destroy() {
      observer.disconnect()
      events.abort()
      releaseSvg()
    },
  }
}
