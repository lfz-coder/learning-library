import { resolveDesktopUrl } from './desktopBridge'
import {
  fetchDrawioText,
  parseDrawioPagesFromXml,
  saveDiagramPair,
  type SavedDiagramResult,
} from './drawioApi'
import type { DrawioEditRequest } from './snapshotDrawio'

export interface SilentDrawioRenderJob {
  sourceId: string
  pageId: string
  req: DrawioEditRequest
  onRendered?: (result: SavedDiagramResult) => void | Promise<void>
}

const RENDER_TIMEOUT_MS = 25_000

let queueTail: Promise<void> = Promise.resolve()
const inflightKeys = new Set<string>()

function jobKey(job: SilentDrawioRenderJob): string {
  return `${job.sourceId}::${job.pageId}::${job.req.diagramId}::${job.req.rawSrc || job.req.src}`
}

function decodeSvgDataUrl(data: string): string {
  const raw = (data || '').trim()
  if (raw.startsWith('<svg') || raw.startsWith('<?xml')) return raw
  const idx = raw.indexOf(',')
  if (idx === -1) return raw
  const header = raw.slice(0, idx).toLowerCase()
  const payload = raw.slice(idx + 1)
  if (header.includes(';base64')) {
    const bin = atob(payload)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return new TextDecoder('utf-8').decode(bytes)
  }
  return decodeURIComponent(payload)
}

// draw.io intentionally filters custom links from SVG exports. Reattach only
// links to known pages, using the cell IDs from this exact exported graph.
function restorePageLinks(raw: string, diagram: Element | undefined, pageIds: string[]) {
  if (!diagram) return raw
  const links = new Map<string, string>()
  for (const cell of Array.from(diagram.querySelectorAll('[link][id]'))) {
    const href = cell.getAttribute('link') || ''
    if (href.startsWith('data:page/id,') && pageIds.includes(href.slice('data:page/id,'.length))) {
      links.set(cell.id, href)
    }
  }
  if (!links.size) return raw
  const doc = new DOMParser().parseFromString(raw, 'image/svg+xml')
  if (doc.documentElement.localName !== 'svg') throw new Error('导出的矢量图格式无效')
  for (const group of Array.from(doc.querySelectorAll('g[data-cell-id]'))) {
    const href = links.get(group.getAttribute('data-cell-id') || '')
    if (!href || group.closest('a')) continue
    const link = doc.createElementNS('http://www.w3.org/2000/svg', 'a')
    link.setAttribute('href', href)
    group.replaceWith(link)
    link.appendChild(group)
  }
  return new XMLSerializer().serializeToString(doc.documentElement)
}

export function renderXmlInHiddenIframe(xml: string, pageIds: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined' || typeof window === 'undefined') {
      reject(new Error('Silent draw.io render requires a browser DOM'))
      return
    }

    const params = new URLSearchParams({
      embed: '1',
      proto: 'json',
      configure: '0',
      spin: '0',
      libraries: '0',
      offline: '1',
      stealth: '1',
      gapi: '0',
      db: '0',
      od: '0',
      tr: '0',
      gh: '0',
      gl: '0',
      browser: '0',
      local: '0',
      ui: 'min',
      lang: 'zh',
    })

    const iframe = document.createElement('iframe')
    iframe.src = resolveDesktopUrl(`/vendor/drawio/index.html?${params.toString()}`)
    iframe.setAttribute('data-drawio-silent-iframe', '1')
    iframe.setAttribute('aria-hidden', 'true')
    iframe.tabIndex = -1
    iframe.style.position = 'fixed'
    iframe.style.left = '-9999px'
    iframe.style.top = '-9999px'
    iframe.style.width = '1200px'
    iframe.style.height = '800px'
    iframe.style.opacity = '0'
    iframe.style.pointerEvents = 'none'
    iframe.style.border = '0'

    // draw.io's pageId option only selects PNG pages. SVG uses the active
    // graph, so load each page separately in this disposable frame.
    const doc = new DOMParser().parseFromString(xml, 'application/xml')
    const diagrams = Array.from(doc.querySelectorAll('mxfile > diagram'))
    const serializer = new XMLSerializer()
    const loadPage = (idx: number) => {
      let pageXml = xml
      if (diagrams.length > 1) {
        const file = doc.documentElement.cloneNode(false) as Element
        file.removeAttribute('page')
        file.appendChild(diagrams[idx].cloneNode(true))
        pageXml = serializer.serializeToString(file)
      }
      post({ action: 'load', xml: pageXml, autosave: 0 })
    }
    const collectedSvgs: string[] = []
    let exportStarted = false
    let settled = false

    const post = (payload: Record<string, unknown>) => {
      const win = iframe.contentWindow
      if (!win) return
      win.postMessage(JSON.stringify(payload), window.location.origin)
    }

    const cleanup = () => {
      window.clearTimeout(timer)
      window.removeEventListener('message', onMessage)
      try {
        iframe.src = 'about:blank'
      } catch {
        // ignore
      }
      iframe.remove()
    }

    const finish = (err: Error | null, svgs?: string[]) => {
      if (settled) return
      settled = true
      cleanup()
      if (err) reject(err)
      else resolve(svgs || [])
    }

    const timer = window.setTimeout(() => {
      finish(new Error('静默导出 draw.io 高清 SVG 超时'))
    }, RENDER_TIMEOUT_MS)

    const onMessage = (event: MessageEvent) => {
      if (settled) return
      if (event.origin !== window.location.origin) return
      if (event.source !== iframe.contentWindow) return
      if (typeof event.data !== 'string' || !event.data.startsWith('{')) return

      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        return
      }

      const ev = String(msg.event || '')
      if (ev === 'init') {
        loadPage(0)
        return
      }
      if (ev === 'load') {
        if (!exportStarted) {
          exportStarted = true
          post({ action: 'export', format: 'svg', asText: true })
        }
        return
      }
      if (ev === 'export' && exportStarted) {
        exportStarted = false
        const svgText = decodeSvgDataUrl(typeof msg.data === 'string' ? msg.data : '')
        if (!svgText) return finish(new Error('导出 SVG 失败'))
        try {
          collectedSvgs.push(restorePageLinks(svgText, diagrams[collectedSvgs.length], pageIds))
        } catch {
          return finish(new Error('导出图表链接失败，请重试'))
        }
        if (collectedSvgs.length < pageIds.length) loadPage(collectedSvgs.length)
        else finish(null, collectedSvgs)
      }
    }

    window.addEventListener('message', onMessage)
    document.body.appendChild(iframe)
  })
}

async function runSilentRenderJob(job: SilentDrawioRenderJob): Promise<void> {
  const key = jobKey(job)
  try {
    const xmlUrl = job.req.src || job.req.rawSrc
    if (!xmlUrl) return
    const xml = await fetchDrawioText(xmlUrl)
    if (!xml.trim()) return

    const { pageIds, pageNames } = parseDrawioPagesFromXml(xml)
    const svgs = await renderXmlInHiddenIframe(xml, pageIds)
    if (!svgs.length) return

    const saved = await saveDiagramPair(job.sourceId, {
      xml,
      svg: svgs[0],
      pageSvgs: svgs,
      title: job.req.title,
      diagramId: job.req.diagramId,
      pageNames,
      pageIds,
    })

    await job.onRendered?.(saved)
  } catch (err) {
    // Silent background enhancement must never break reading mode
    console.warn('[drawio-silent-render] failed:', err)
  } finally {
    inflightKeys.delete(key)
  }
}

/**
 * Enqueues a draw.io figure marked `data-drawio-needs-render="1"` into a serial
 * background queue. Each job mounts a hidden offline draw.io iframe, exports HD
 * vector SVG(s), persists them via POST /api/sources/:id/diagrams, and
 * immediately unmounts the hidden iframe to release memory.
 */
export function enqueueSilentDrawioRender(job: SilentDrawioRenderJob): void {
  const key = jobKey(job)
  if (inflightKeys.has(key)) return
  inflightKeys.add(key)
  queueTail = queueTail
    .then(() => runSilentRenderJob(job))
    .catch(() => {
      inflightKeys.delete(key)
    })
}
