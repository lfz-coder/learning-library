import { createDrawioViewport, type ViewPosition } from './drawioViewport'
import { DARK_THEME_MODES, type ThemeMode } from '../composables/useTheme'
import { openDesktopUrl } from './desktopBridge'
import {
  ensureSvgViewBoxAndSize,
  fetchDrawioText,
  hasAdaptiveDrawioLightDark,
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
  let activeLightboxCleanup: (() => void) | null = null

  const closeActiveLightbox = () => {
    if (activeLightboxCleanup) {
      activeLightboxCleanup()
      activeLightboxCleanup = null
    }
  }

  const handleLinkClick = (
    event: MouseEvent,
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

  figures.forEach((fig, figureIndex) => {
    const canvas = fig.querySelector<HTMLElement>('.rich-drawio-canvas')
    if (!canvas) return
    const meta = readFigureMeta(fig, figureIndex)
    const fallback = canvas.querySelector('img')
    const history: Array<{ page: number; position: ViewPosition }> = []
    let current = 0
    let request: AbortController | undefined
    let saved: ViewPosition | undefined
    let invert: boolean | undefined
    let adaptive = false
    let full: ReturnType<typeof buildView> | undefined

    function element(cls: string) {
      const el = document.createElement('div')
      el.className = 'rich-drawio-' + cls
      return el
    }

    function buildView(root: HTMLElement, host: HTMLElement, fullscreen: boolean) {
      const header = element(fullscreen ? 'lightbox-header' : 'toolbar')
      header.dataset.snapshotUi = '1'
      const title = element(fullscreen ? 'lightbox-title' : 'title')
      title.textContent = meta.title
      const actions = element('actions')
      header.append(title, actions)
      const viewport = element(fullscreen ? 'lightbox-viewport' : 'viewport')
      const layer = element('vector-layer')
      viewport.append(layer)
      if (fullscreen) host.append(header, viewport)
      else {
        host.replaceChildren(viewport)
        host.before(header)
        if (fallback) layer.append(fallback)
      }
      const control = createDrawioViewport(viewport, layer, (zoom, committed) => {
        const pct = String(Math.round(zoom * 100))
        if (readout.textContent !== pct + '%') readout.textContent = pct + '%'
        root.dataset.drawioZoom = pct
        root.dataset.drawioCommittedZoom = String(Math.round(committed * 100))
      }, fullscreen)

      function action(key: string, text: string, label: string, click: () => void) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'rich-drawio-btn'
        btn.dataset.drawioAction = (fullscreen ? 'lb-' : '') + key
        btn.textContent = text
        btn.title = label
        btn.setAttribute('aria-label', label)
        btn.onclick = click
        actions.append(btn)
        return btn
      }
      const back = action('back', '←', '返回上一浏览位置', () => {
        const last = history.at(-1)
        if (last) void load(last.page, last.position)
      })
      back.hidden = history.length === 0
      action('zoom-out', '−', '缩小', () => control.setZoom(control.getZoom() - 0.25))
      const readout = action('zoom-reset', '100%', '重置为 100%', () => control.reset(1))
      readout.classList.add('rich-drawio-zoom-readout')
      action('zoom-in', '+', '放大', () => control.setZoom(control.getZoom() + 0.25))
      action('zoom-fit', '适应', '适应窗口', () => control.reset())
      action('actual', '1:1', '原始大小', () => control.reset(1))
      const toggle = action('toggle-invert', '反色', '切换暗色反色', () => {
        invert = !fig.classList.contains('is-dark-invert')
        syncTheme()
      })
      if (!fullscreen) action('fullscreen', '全屏', '全屏查看', openLightbox)
      if (options.onEditDiagram) action('edit', '编辑', '编辑图表', () => {
        closeActiveLightbox()
        options.onEditDiagram?.(meta)
      }).classList.add('rich-drawio-edit-btn')
      if (fullscreen) action('close', '关闭', '退出全屏 (Esc)', closeActiveLightbox)

      const tabsWrap = element('tabs-wrap')
      tabsWrap.dataset.snapshotUi = '1'
      const tabs = element('tabs')
      tabs.dataset.snapshotUi = '1'
      if (fullscreen) tabs.classList.add('rich-drawio-lightbox-tabs')
      const buttons = meta.pageNames.map((name, i) => {
        const tab = document.createElement('button')
        tab.type = 'button'
        tab.className = 'rich-drawio-tab'
        tab.textContent = name
        tab.dataset.drawioPageIndex = String(i)
        tab.dataset.drawioPageId = meta.pageIds[i]
        tab.onclick = () => void load(i)
        tabs.append(tab)
        return tab
      })
      tabsWrap.append(tabs)
      const updateTabsFade = () => {
        const maxScroll = Math.max(0, tabs.scrollWidth - tabs.clientWidth)
        const canLeft = maxScroll > 1 && tabs.scrollLeft > 1
        const canRight = maxScroll > 1 && tabs.scrollLeft < maxScroll - 1
        tabsWrap.classList.toggle('can-scroll-left', canLeft)
        tabsWrap.classList.toggle('can-scroll-right', canRight)
        tabs.classList.toggle('can-scroll-left', canLeft)
        tabs.classList.toggle('can-scroll-right', canRight)
        tabs.dataset.scrollLeft = canLeft ? '1' : '0'
        tabs.dataset.scrollRight = canRight ? '1' : '0'
      }
      const onTabsWheel = (e: WheelEvent) => {
        if (e.ctrlKey || e.metaKey) return
        const maxScroll = tabs.scrollWidth - tabs.clientWidth
        if (maxScroll <= 1) return
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          const delta = e.deltaY * (e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? tabs.clientWidth : 1)
          const next = Math.max(0, Math.min(maxScroll, tabs.scrollLeft + delta))
          if (next !== tabs.scrollLeft) {
            e.preventDefault()
            tabs.scrollLeft = next
            updateTabsFade()
          }
        }
      }
      tabs.addEventListener('scroll', updateTabsFade, { passive: true })
      tabs.addEventListener('wheel', onTabsWheel, { passive: false })
      const tabsObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(updateTabsFade)
      let tabsRaf = 0
      if (meta.pages > 1) {
        ;(fullscreen ? viewport : host).after(tabsWrap)
        tabsObserver?.observe(tabs)
        tabsRaf = requestAnimationFrame(() => {
          tabsRaf = 0
          updateTabsFade()
        })
      }
      function sync() {
        root.dataset.drawioActivePage = String(current)
        back.hidden = !history.length
        buttons.forEach((btn, i) => btn.classList.toggle('is-active', current === i))
        const btn = buttons[current]
        if (btn && tabs.isConnected) {
          tabs.scrollLeft = btn.offsetLeft - tabs.offsetLeft - (tabs.clientWidth - btn.offsetWidth) / 2
          updateTabsFade()
        }
      }
      sync()
      layer.onclick = e => handleLinkClick(e, id => {
        const idx = meta.pageIds.indexOf(id)
        if (idx >= 0) void load(idx)
      })
      const destroyView = () => {
        if (tabsRaf) {
          cancelAnimationFrame(tabsRaf)
          tabsRaf = 0
        }
        tabsObserver?.disconnect()
        tabs.removeEventListener('scroll', updateTabsFade)
        tabs.removeEventListener('wheel', onTabsWheel)
        control.destroy()
      }
      return { control, sync, toggle, viewport, layer, header, tabs, tabsWrap, updateTabsFade, destroy: destroyView }
    }

    const inline = buildView(fig, canvas, false)
    function syncTheme() {
      const dark = isDarkDocumentTheme()
      const active = dark ? (invert ?? !adaptive) : false
      const colorScheme = adaptive && dark ? 'dark' : 'light'
      fig.classList.toggle('is-dark-invert', active)
      fig.dataset.drawioAdaptive = adaptive ? '1' : '0'
      full?.viewport.classList.toggle('is-dark-invert', active)
      for (const view of [inline, full]) {
        if (!view) continue
        view.viewport.style.colorScheme = colorScheme
        view.viewport.dataset.drawioColorScheme = colorScheme
        view.toggle.classList.toggle('is-active', active)
        view.toggle.hidden = !dark
      }
    }
    syncTheme()
    themeSyncers.push(syncTheme)

    function display(view: typeof inline, svg: SVGSVGElement) {
      const { width, height } = ensureSvgViewBoxAndSize(svg)
      svg.classList.add('rich-drawio-svg')
      view.control.applySvg(svg, width, height)
      view.sync()
    }

    const retry = document.createElement('button')
    retry.type = 'button'
    retry.className = 'rich-drawio-btn'
    retry.textContent = '图表加载失败，点击重试'
    retry.dataset.snapshotUi = '1'
    async function load(page: number, restore?: ViewPosition, hydrate = false) {
      const url = meta.pageSvgs[page] || (page === 0 && meta.svg)
      if (!url) return
      request?.abort()
      const task = new AbortController()
      request = task
      retry.remove()
      try {
        const text = await fetchDrawioText(url, task.signal)
        if (task.signal.aborted) return
        const svg = sanitizeInlineDrawioSvg(text)
        if (!svg) throw new Error('图表格式无效')
        if (restore && !hydrate) history.pop()
        else if (page !== current) {
          history.push({ page: current, position: (full || inline).control.position() })
          if (history.length > 64) history.shift()
        }
        current = page
        adaptive = hasAdaptiveDrawioLightDark(svg)
        display(inline, svg)
        if (full) display(full, svg.cloneNode(true) as SVGSVGElement)
        if (restore) (full || inline).control.restore(restore)
        syncTheme()
        fig.dataset.drawioHydrated = '1'
        options.onLayoutChange?.()
      } catch {
        if (task.signal.aborted) return
        retry.onclick = () => void load(page, restore, hydrate)
        const view = full || inline
        view.header.append(retry)
      } finally {
        if (task === request) request = undefined
      }
    }

    function openLightbox() {
      const svg = inline.layer.querySelector('svg')
      if (!svg) return
      closeActiveLightbox()
      const overlay = element('lightbox')
      overlay.dataset.drawioLightbox = '1'
      overlay.setAttribute('role', 'dialog')
      overlay.setAttribute('aria-modal', 'true')
      overlay.setAttribute('aria-label', meta.title)
      document.body.append(overlay)
      full = buildView(overlay, overlay, true)
      display(full, svg.cloneNode(true) as SVGSVGElement)
      syncTheme()
      const close = (e: Event) => {
        if (e instanceof KeyboardEvent && e.key !== 'Escape') return
        if (document.querySelector('dialog[open]')) return
        e.preventDefault()
        closeActiveLightbox()
      }
      document.addEventListener('keydown', close)
      window.addEventListener('ll:close-mobile-overlay', close)
      activeLightboxCleanup = () => {
        document.removeEventListener('keydown', close)
        window.removeEventListener('ll:close-mobile-overlay', close)
        full?.destroy()
        full = undefined
        overlay.remove()
      }
    }

    function hydrate() {
      if (request || fig.dataset.drawioHydrated) return
      void load(current, saved, true)
      if (fig.dataset.drawioNeedsRender === '1') options.onNeedsRender?.(meta)
    }
    function release() {
      if (full) return
      request?.abort()
      request = undefined
      if (!fig.dataset.drawioHydrated) return
      saved = inline.control.position()
      inline.control.releaseSvg()
      delete fig.dataset.drawioHydrated
      if (fallback) {
        fallback.src = meta.pageSvgs[current] || meta.svg
        inline.layer.append(fallback)
      }
    }
    // A second threshold is needed: leaving the prefetch margin does not
    // generate another intersection callback when scrolling further away.
    const near = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(
      entries => { if (entries.some(e => e.isIntersecting)) hydrate() }, { rootMargin: '240px 0px' })
    const far = near && new IntersectionObserver(
      entries => { if (!entries.at(-1)?.isIntersecting) release() }, { rootMargin: '1600px 0px' })
    if (near) {
      near.observe(fig)
      far?.observe(fig)
    } else hydrate()
    cleanups.push(() => {
      near?.disconnect()
      far?.disconnect()
      request?.abort()
      inline.destroy()
      inline.header.remove()
      inline.tabsWrap.remove()
      delete fig.dataset.drawioHydrated
      canvas.replaceChildren(...(fallback ? [fallback] : []))
    })
  })
  return {
    destroy() {
      closeActiveLightbox()
      for (const fn of cleanups) fn()
    },
    syncTheme() {
      for (const fn of themeSyncers) fn()
    },
  }
}
