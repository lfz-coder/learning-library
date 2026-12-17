import type { SelectionAnchor } from '../types/library'

export const imageObjectSelector = 'img, svg, canvas'
export const formulaObjectSelector = 'math, .math, .katex, mjx-container'
export const mediaObjectSelector = 'video, audio'
export const annotatableObjectSelector = `${imageObjectSelector}, ${formulaObjectSelector}, ${mediaObjectSelector}`
export const objectSelector = `${annotatableObjectSelector}, br`

export type AnnotatableObjectKind = 'image' | 'formula' | 'media'

export function classifyAnnotatableObject(el: Element): AnnotatableObjectKind | null {
  if (el.matches(formulaObjectSelector)) return 'formula'
  if (el.matches(imageObjectSelector)) return 'image'
  if (el.matches(mediaObjectSelector)) return 'media'
  return null
}
interface Unit { node: Node; start: number; end: number; label: string }
export interface HighlightBox {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
  isObject?: boolean
}

function isBlockHighlightElement(el: Element): boolean {
  if (el.matches('img, video, audio, canvas, svg')) {
    const r = el.getBoundingClientRect()
    return r.height > 36 || r.width > 120
  }
  if (el.matches('.katex-display, .math.display') || el.querySelector('.katex-display')) return true
  const display = window.getComputedStyle(el).display
  return display === 'block' || display === 'flex' || display === 'grid' || display === 'table'
}

export function mergeHighlightBoxes(raw: HighlightBox[]): HighlightBox[] {
  const objects: HighlightBox[] = []
  const inline: HighlightBox[] = []
  for (const r of raw) {
    if (r.width <= 0.5 || r.height <= 0.5) continue
    if (r.isObject) objects.push(r)
    else inline.push(r)
  }

  // Group inline rects into visual lines by vertical overlap
  inline.sort((a, b) => (Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left))
  const lines: Array<{ top: number; bottom: number; rects: HighlightBox[] }> = []
  for (const r of inline) {
    let target = lines.find(line => {
      const overlap = Math.min(line.bottom, r.bottom) - Math.max(line.top, r.top)
      const minH = Math.min(line.bottom - line.top, r.height)
      return minH > 0 && overlap / minH >= 0.35
    })
    if (!target) {
      target = { top: r.top, bottom: r.bottom, rects: [] }
      lines.push(target)
    }
    target.rects.push(r)
    target.top = Math.min(target.top, r.top)
    target.bottom = Math.max(target.bottom, r.bottom)
  }

  // Merge adjacent segments on the same visual line into one seamless ribbon
  const merged: HighlightBox[] = []
  for (const line of lines) {
    line.rects.sort((a, b) => a.left - b.left)
    let current: HighlightBox | null = null
    for (const r of line.rects) {
      if (!current) {
        current = { ...r }
        continue
      }
      if (r.left - current.right <= 28) {
        current.left = Math.min(current.left, r.left)
        current.right = Math.max(current.right, r.right)
        current.top = Math.min(current.top, r.top)
        current.bottom = Math.max(current.bottom, r.bottom)
        current.width = current.right - current.left
        current.height = current.bottom - current.top
      } else {
        merged.push(current)
        current = { ...r }
      }
    }
    if (current) merged.push(current)
  }

  return [...merged, ...objects]
}

export interface Passage { anchor: SelectionAnchor; quote: string }

function objectIdentity(el: Element) {
  if (el.matches('br')) return {text: '\n', label: '\n'}
  const tex = el.getAttribute('data-tex') ?? el.querySelector('annotation')?.textContent
  const kind = el.matches('math,.math,.katex,mjx-container') ? '公式' : '图像或媒体'
  const value = tex || el.getAttribute('src') || (el.matches('svg') ? el.outerHTML : el.textContent) || el.outerHTML
  const label = el.getAttribute('alt') || tex || kind
  return {text: '\uFFFC' + JSON.stringify([kind, value]) + '\uFFFC', label: '〔' + label + '〕'}
}

function point(node: Node, offset: number) {
  const range = document.createRange()
  range.setStart(node, offset)
  range.collapse(true)
  return range
}

/** DOM ranges and persisted offsets share one stream. Images and formulae occupy whole units. */
export class PassageIndex {
  private readonly units: Unit[] = []
  readonly text: string
  constructor(readonly root: HTMLElement) {
    const parts: string[] = []
    let offset = 0
    const visit = (node: Node) => {
      let part
      if (node instanceof Text) part = {text: node.data, label: node.data}
      else if (node instanceof Element && node.matches(objectSelector)) part = objectIdentity(node)
      else {
        for (const child of node.childNodes) visit(child)
        return
      }
      if (!part.text) return
      this.units.push({node, start: offset, end: offset + part.text.length, label: part.label})
      offset += part.text.length
      parts.push(part.text)
    }
    visit(root)
    this.text = parts.join('')
  }

  private offset(node: Node, offset: number, end: boolean) {
    const boundary = point(node, offset)
    for (const unit of this.units) {
      if (unit.node === node && node instanceof Text) return unit.start + offset
      if (unit.node.contains(node)) return end ? unit.end : unit.start
      const edges = document.createRange()
      edges.selectNode(unit.node)
      if (boundary.compareBoundaryPoints(Range.START_TO_START, edges) <= 0) return unit.start
    }
    return this.text.length
  }

  capture(range: Range): Passage | null {
    if (range.collapsed || !this.root.contains(range.commonAncestorContainer)) return null
    const start = this.offset(range.startContainer, range.startOffset, false)
    const end = this.offset(range.endContainer, range.endOffset, true)
    const exact = this.text.slice(start, end)
    if (!exact.trim()) return null
    const quote = this.units.filter(u => u.end > start && u.start < end).map(u =>
      u.node instanceof Text ? u.node.data.slice(Math.max(0, start - u.start), end - u.start) : u.label
    ).join('')
    return {quote, anchor: {start, exact, prefix: this.text.slice(Math.max(0,start-48),start), suffix: this.text.slice(end,end+48)}}
  }

  locate(anchor: SelectionAnchor | undefined, quote: string) {
    const exact = anchor?.exact || quote
    if (!exact) return null
    let unique = -1, count = 0, best = -1, bestScore = -1
    for (let pos = this.text.indexOf(exact); pos !== -1; pos = this.text.indexOf(exact, pos + 1)) {
      count++
      unique = pos
      if (!anchor) continue
      const left = this.text.slice(Math.max(0,pos-anchor.prefix.length),pos)
      const right = this.text.slice(pos+exact.length,pos+exact.length+anchor.suffix.length)
      if (pos === anchor.start && left === anchor.prefix && right === anchor.suffix) return pos
      let a=0, b=0
      while (a < left.length && left[left.length-1-a] === anchor.prefix[anchor.prefix.length-1-a]) a++
      while (b < right.length && right[b] === anchor.suffix[b]) b++
      if (a+b > bestScore) { bestScore=a+b; best=pos }
      else if (a+b === bestScore) best=-1
    }
    return count === 1 ? unique : best >= 0 && bestScore > 0 ? best : null
  }

  nodeAt(start:number) {
    return this.units.find(u=>u.start<=start && u.end>start)?.node
  }

  endRect(start: number, length: number) {
    const end = start + length
    const unit = this.units.find(u => u.start < end && u.end >= end)
    if (!unit) return null
    if (!(unit.node instanceof Text)) {
      if (unit.node instanceof Element) {
        const rect = unit.node.getBoundingClientRect()
        return rect.width > 0.5 || rect.height > 0.5 ? rect : null
      }
      return null
    }
    const r = document.createRange()
    r.setStart(unit.node, end - unit.start - 1)
    r.setEnd(unit.node, end - unit.start)
    const rects = r.getClientRects()
    return rects[rects.length - 1] ?? null
  }

  rects(start: number, length: number): HighlightBox[] {
    const end = start + length
    const out: HighlightBox[] = []
    for (const unit of this.units) {
      if (unit.end <= start) continue
      if (unit.start >= end) break
      if (unit.node instanceof Text) {
        const s = Math.max(0, start - unit.start)
        const e = Math.min(unit.node.data.length, end - unit.start)
        if (e <= s) continue
        const r = document.createRange()
        r.setStart(unit.node, s)
        r.setEnd(unit.node, e)
        for (const rect of Array.from(r.getClientRects())) {
          if (rect.width > 0.5 && rect.height > 0.5) {
            out.push({
              left: rect.left,
              top: rect.top,
              right: rect.right,
              bottom: rect.bottom,
              width: rect.width,
              height: rect.height,
            })
          }
        }
      } else if (unit.node instanceof Element) {
        if (unit.node.matches('br')) continue
        const rect = unit.node.getBoundingClientRect()
        if (rect.width > 0.5 && rect.height > 0.5) {
          out.push({
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            isObject: isBlockHighlightElement(unit.node),
          })
        }
      }
    }
    return mergeHighlightBoxes(out)
  }
}
