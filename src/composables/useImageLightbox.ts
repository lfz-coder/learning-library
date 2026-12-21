import { shallowRef } from 'vue'

export interface LightboxImageItem {
  kind: 'image'
  src: string
  alt: string
  caption: string
  naturalWidth: number
  naturalHeight: number
}

export interface LightboxSvgItem {
  kind: 'svg'
  svgHtml: string
  caption: string
  width: number
  height: number
}

export type LightboxItem = LightboxImageItem | LightboxSvgItem

const activeItem = shallowRef<LightboxItem | null>(null)
let cloneSeq = 0

function extractCaption(el: Element, fallback = ''): string {
  const figure = el.closest('figure')
  const figcaption = figure?.querySelector('figcaption')?.textContent?.trim()
  if (figcaption) return figcaption
  const titleAttr = el.getAttribute('title')?.trim()
  if (titleAttr) return titleAttr
  return fallback.trim()
}

function parseSvgDimensions(svg: SVGSVGElement): { width: number; height: number } {
  const vb = svg.viewBox?.baseVal
  if (vb && vb.width > 0 && vb.height > 0) {
    return { width: vb.width, height: vb.height }
  }
  const attrW = Number.parseFloat(svg.getAttribute('width') || '')
  const attrH = Number.parseFloat(svg.getAttribute('height') || '')
  if (Number.isFinite(attrW) && attrW > 0 && Number.isFinite(attrH) && attrH > 0) {
    return { width: attrW, height: attrH }
  }
  const rect = svg.getBoundingClientRect()
  return {
    width: Math.max(240, Math.round(rect.width || 640)),
    height: Math.max(160, Math.round(rect.height || 360)),
  }
}

function cloneMermaidSvg(svg: SVGSVGElement): { svgHtml: string; width: number; height: number } {
  const { width, height } = parseSvgDimensions(svg)
  const clone = svg.cloneNode(true) as SVGSVGElement
  const oldId = clone.getAttribute('id') || ''
  clone.style.removeProperty('max-width')
  clone.style.removeProperty('max-height')
  clone.style.removeProperty('width')
  clone.style.removeProperty('height')
  clone.setAttribute('width', String(Math.round(width)))
  clone.setAttribute('height', String(Math.round(height)))
  if (!clone.getAttribute('viewBox')) {
    clone.setAttribute('viewBox', `0 0 ${Math.round(width)} ${Math.round(height)}`)
  }
  clone.classList.add('lightbox-cloned-svg')

  let svgHtml = clone.outerHTML
  if (oldId) {
    const newId = `ll-lb-${++cloneSeq}-${oldId}`
    svgHtml = svgHtml.split(oldId).join(newId)
  }
  return { svgHtml, width, height }
}

export function clearTextSelection() {
  try {
    window.getSelection()?.removeAllRanges()
  } catch {
    // ignore selection errors
  }
}

export function useImageLightbox() {
  function openImage(img: HTMLImageElement) {
    const src = img.currentSrc || img.getAttribute('src') || ''
    if (!src) return
    const alt = (img.getAttribute('alt') || '').trim()
    const caption = extractCaption(img, alt)
    const rect = img.getBoundingClientRect()
    activeItem.value = {
      kind: 'image',
      src,
      alt,
      caption,
      naturalWidth: img.naturalWidth || Math.round(rect.width) || 0,
      naturalHeight: img.naturalHeight || Math.round(rect.height) || 0,
    }
  }

  function openMermaidSvg(svg: SVGSVGElement) {
    const { svgHtml, width, height } = cloneMermaidSvg(svg)
    const block = svg.closest('.rich-mermaid') || svg
    const caption = extractCaption(block, 'Mermaid 图表')
    activeItem.value = {
      kind: 'svg',
      svgHtml,
      caption,
      width,
      height,
    }
  }

  function openFromDoubleClick(event: MouseEvent): boolean {
    if (!(event.target instanceof Element)) return false
    if (event.ctrlKey || event.metaKey || event.altKey) return false
    if (event.target.closest('button, input, textarea, select')) return false

    const img = event.target instanceof HTMLImageElement ? event.target : event.target.closest('img')
    if (img instanceof HTMLImageElement) {
      event.preventDefault()
      event.stopPropagation()
      clearTextSelection()
      openImage(img)
      return true
    }

    const mermaidSvg = event.target.closest('.rich-mermaid svg')
    if (mermaidSvg instanceof SVGSVGElement) {
      event.preventDefault()
      event.stopPropagation()
      clearTextSelection()
      openMermaidSvg(mermaidSvg)
      return true
    }

    return false
  }

  function close() {
    activeItem.value = null
  }

  return {
    activeItem,
    openImage,
    openMermaidSvg,
    openFromDoubleClick,
    close,
  }
}
