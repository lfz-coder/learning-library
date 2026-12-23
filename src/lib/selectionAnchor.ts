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
  clip?: DOMRect | null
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
      if (current.clip === r.clip && r.left - current.right <= 28) {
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
export type MatchLevel = 'exact' | 'normalized' | 'fuzzy'
export type AnchorStatus = MatchLevel | 'orphaned'
export interface LocateResult { start: number; length: number; matchLevel: MatchLevel }

const PUNCT_MAP: Record<string, string> = {
  '，': ',', '。': '.', '；': ';', '：': ':', '！': '!', '？': '?',
  '（': '(', '）': ')', '【': '[', '】': ']', '「': '"', '」': '"',
  '『': '"', '』': '"', '“': '"', '”': '"', '‘': "'", '’': "'",
  '、': ',', '—': '-', '–': '-', '…': '...', '·': '.',
}

function normalizeChar(ch: string): string {
  const code = ch.charCodeAt(0)
  if (code === 0x3000) return ' '
  if (code >= 0xff01 && code <= 0xff5e) return String.fromCharCode(code - 0xfee0).toLowerCase()
  if (ch in PUNCT_MAP) return PUNCT_MAP[ch]
  if (/[\u200B-\u200D\uFEFF]/.test(ch)) return ''
  if (/\s/.test(ch)) return ' '
  return ch.toLowerCase()
}

function normalizeWithMap(raw: string): { text: string; map: number[] } {
  const chars: string[] = []
  const map: number[] = []
  let inObject = false
  let prevSpace = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '\uFFFC') {
      inObject = !inObject
      if (!prevSpace && chars.length > 0) {
        chars.push(' ')
        map.push(i)
        prevSpace = true
      }
      continue
    }
    if (inObject) continue
    const norm = normalizeChar(ch)
    if (!norm) continue
    if (norm === ' ') {
      if (prevSpace || chars.length === 0) continue
      chars.push(' ')
      map.push(i)
      prevSpace = true
      continue
    }
    prevSpace = false
    for (let k = 0; k < norm.length; k++) {
      chars.push(norm[k])
      map.push(i)
    }
  }
  while (chars.length > 0 && chars[chars.length - 1] === ' ') {
    chars.pop()
    map.pop()
  }
  return { text: chars.join(''), map }
}

function normalizeSimple(raw: string): string {
  return normalizeWithMap(raw).text
}

function bigrams(str: string): Map<string, number> {
  const bag = new Map<string, number>()
  if (str.length < 2) {
    if (str.length === 1) bag.set(str, 1)
    return bag
  }
  for (let i = 0; i < str.length - 1; i++) {
    const bg = str.slice(i, i + 2)
    bag.set(bg, (bag.get(bg) ?? 0) + 1)
  }
  return bag
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0
  const bagA = bigrams(a)
  const bagB = bigrams(b)
  let intersect = 0
  for (const [k, countA] of bagA) {
    const countB = bagB.get(k)
    if (countB) intersect += Math.min(countA, countB)
  }
  return (2 * intersect) / (a.length - 1 + (b.length - 1))
}

function contextSimilarity(leftDoc: string, rightDoc: string, prefix: string, suffix: string): number {
  let matched = 0
  let total = 0
  if (prefix) {
    const pLen = Math.min(prefix.length, 24)
    const pTail = prefix.slice(-pLen)
    const lTail = leftDoc.slice(-pLen)
    total += pLen
    let a = 0
    while (a < lTail.length && a < pTail.length && lTail[lTail.length - 1 - a] === pTail[pTail.length - 1 - a]) a++
    matched += Math.max(a, diceSimilarity(lTail, pTail) * pLen)
  }
  if (suffix) {
    const sLen = Math.min(suffix.length, 24)
    const sHead = suffix.slice(0, sLen)
    const rHead = rightDoc.slice(0, sLen)
    total += sLen
    let b = 0
    while (b < rHead.length && b < sHead.length && rHead[b] === sHead[b]) b++
    matched += Math.max(b, diceSimilarity(rHead, sHead) * sLen)
  }
  return total > 0 ? Math.min(1, matched / total) : 0.5
}

function parseSingleObjectToken(raw: string): { kind: string; value: string } | null {
  if (!raw.startsWith('\uFFFC') || !raw.endsWith('\uFFFC')) return null
  const inner = raw.slice(1, -1)
  if (inner.includes('\uFFFC')) return null
  try {
    const parsed = JSON.parse(inner)
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      return { kind: parsed[0], value: parsed[1] }
    }
  } catch {
    /* ignore */
  }
  return null
}

function mediaBasename(urlOrPath: string): string {
  const clean = urlOrPath.split(/[?#]/)[0].trim()
  const parts = clean.split('/').filter(Boolean)
  return (parts[parts.length - 1] || clean).toLowerCase()
}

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
  private normCache?: { text: string; map: number[] }
  readonly root: HTMLElement
  readonly text: string
  constructor(root: HTMLElement) {
    this.root = root
    const parts: string[] = []
    let offset = 0
    const visit = (node: Node) => {
      if (node instanceof Element && node.hasAttribute('data-snapshot-ui')) return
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
    let start = this.offset(range.startContainer, range.startOffset, false)
    let end = this.offset(range.endContainer, range.endOffset, true)
    if (end <= start) return null
    while (start < end && /\s/.test(this.text[start])) start++
    while (end > start && /\s/.test(this.text[end - 1])) end--
    if (end <= start) return null
    const exact = this.text.slice(start, end)
    if (!exact.trim()) return null
    const quote = this.units.filter(u => u.end > start && u.start < end).map(u =>
      u.node instanceof Text ? u.node.data.slice(Math.max(0, start - u.start), end - u.start) : u.label
    ).join('')
    return {quote, anchor: {start, exact, prefix: this.text.slice(Math.max(0,start-48),start), suffix: this.text.slice(end,end+48)}}
  }

  private getNormalized(): { text: string; map: number[] } {
    if (!this.normCache) {
      this.normCache = normalizeWithMap(this.text)
    }
    return this.normCache
  }

  private locateExact(anchor: SelectionAnchor | undefined, quote: string): LocateResult | null {
    const exact = anchor?.exact || quote
    if (!exact) return null
    let unique = -1, count = 0, best = -1, bestScore = -1
    for (let pos = this.text.indexOf(exact); pos !== -1; pos = this.text.indexOf(exact, pos + 1)) {
      count++
      unique = pos
      if (!anchor) continue
      const left = this.text.slice(Math.max(0, pos - anchor.prefix.length), pos)
      const right = this.text.slice(pos + exact.length, pos + exact.length + anchor.suffix.length)
      if (pos === anchor.start && left === anchor.prefix && right === anchor.suffix) {
        return { start: pos, length: exact.length, matchLevel: 'exact' }
      }
      let a = 0, b = 0
      while (a < left.length && left[left.length - 1 - a] === anchor.prefix[anchor.prefix.length - 1 - a]) a++
      while (b < right.length && right[b] === anchor.suffix[b]) b++
      if (a + b > bestScore) { bestScore = a + b; best = pos }
      else if (a + b === bestScore) best = -1
    }
    const found = count === 1 ? unique : best >= 0 && bestScore > 0 ? best : null
    return found !== null ? { start: found, length: exact.length, matchLevel: 'exact' } : null
  }

  private locateObjectTolerant(anchor: SelectionAnchor | undefined, exact: string): LocateResult | null {
    const token = parseSingleObjectToken(exact)
    if (!token) return null
    const normPrefix = normalizeSimple(anchor?.prefix || '')
    const normSuffix = normalizeSimple(anchor?.suffix || '')

    const candidates: Array<{ unit: Unit; baseScore: number }> = []
    for (const unit of this.units) {
      if (!(unit.node instanceof Element) || unit.node.matches('br')) continue
      const unitRaw = this.text.slice(unit.start, unit.end)
      const unitToken = parseSingleObjectToken(unitRaw)
      if (!unitToken || unitToken.kind !== token.kind) continue

      if (token.kind === '公式') {
        const aTex = token.value.replace(/\s+/g, '')
        const bTex = unitToken.value.replace(/\s+/g, '')
        if (aTex && aTex === bTex) {
          candidates.push({ unit, baseScore: 1 })
        }
      } else if (token.value.trimStart().startsWith('<svg')) {
        // Inline SVG / Mermaid: never compare volatile outerHTML; match via SVG element + surrounding context
        if (unit.node.matches('svg')) {
          candidates.push({ unit, baseScore: 0.5 })
        }
      } else {
        const aBase = mediaBasename(token.value)
        const bBase = mediaBasename(unitToken.value)
        if (aBase && aBase === bBase) {
          candidates.push({ unit, baseScore: 1 })
        }
      }
    }

    if (!candidates.length) return null
    const isSvg = token.value.trimStart().startsWith('<svg')
    if (candidates.length === 1 && !isSvg) {
      const u = candidates[0].unit
      return { start: u.start, length: u.end - u.start, matchLevel: 'normalized' }
    }

    let bestUnit: Unit | null = null
    let bestScore = -1
    let secondScore = -1
    for (const c of candidates) {
      const leftRaw = this.text.slice(Math.max(0, c.unit.start - 64), c.unit.start)
      const rightRaw = this.text.slice(c.unit.end, c.unit.end + 64)
      const ctx = contextSimilarity(normalizeSimple(leftRaw), normalizeSimple(rightRaw), normPrefix, normSuffix)
      if (ctx > bestScore) {
        secondScore = bestScore
        bestScore = ctx
        bestUnit = c.unit
      } else if (ctx > secondScore) {
        secondScore = ctx
      }
    }
    if (!bestUnit) return null
    if (isSvg) {
      const threshold = candidates.length === 1 ? 0.35 : 0.5
      if (bestScore < threshold || (candidates.length > 1 && bestScore - secondScore < 0.08)) return null
      return { start: bestUnit.start, length: bestUnit.end - bestUnit.start, matchLevel: 'fuzzy' }
    }
    if (bestScore <= 0 || bestScore - secondScore < 0.05) return null
    return { start: bestUnit.start, length: bestUnit.end - bestUnit.start, matchLevel: 'normalized' }
  }

  private mapNormSpanToOrig(normStart: number, normEnd: number): { start: number; length: number } | null {
    const { map } = this.getNormalized()
    if (normStart < 0 || normEnd <= normStart || normEnd > map.length) return null
    const origStart = map[normStart]
    const origLast = map[normEnd - 1]
    const origEnd = Math.min(this.text.length, origLast + 1)
    if (origEnd <= origStart) return null
    return { start: origStart, length: origEnd - origStart }
  }

  private locateNormalized(anchor: SelectionAnchor | undefined, exact: string): LocateResult | null {
    const normExact = normalizeSimple(exact)
    if (!normExact) return null
    const { text: normDoc } = this.getNormalized()
    const normPrefix = normalizeSimple(anchor?.prefix || '')
    const normSuffix = normalizeSimple(anchor?.suffix || '')

    let unique = -1
    let count = 0
    let best = -1
    let bestScore = -1
    let secondScore = -1

    for (let pos = normDoc.indexOf(normExact); pos !== -1; pos = normDoc.indexOf(normExact, pos + 1)) {
      count++
      unique = pos
      const left = normDoc.slice(Math.max(0, pos - 32), pos)
      const right = normDoc.slice(pos + normExact.length, pos + normExact.length + 32)
      const score = contextSimilarity(left, right, normPrefix, normSuffix)
      if (score > bestScore) {
        secondScore = bestScore
        bestScore = score
        best = pos
      } else if (score > secondScore) {
        secondScore = score
      }
    }

    const chosen = count === 1 ? unique : best >= 0 && bestScore > 0.2 && bestScore - secondScore >= 0.05 ? best : -1
    if (chosen < 0) return null
    const span = this.mapNormSpanToOrig(chosen, chosen + normExact.length)
    return span ? { ...span, matchLevel: 'normalized' } : null
  }

  private locateFuzzy(anchor: SelectionAnchor | undefined, exact: string): LocateResult | null {
    if (exact.length < 6) return null
    const normExact = normalizeSimple(exact)
    if (normExact.length < 6) return null
    const { text: normDoc, map } = this.getNormalized()
    if (!normDoc) return null

    const normPrefix = normalizeSimple(anchor?.prefix || '')
    const normSuffix = normalizeSimple(anchor?.suffix || '')
    const targetLen = normExact.length

    // Collect candidate start positions in normDoc via prefix/suffix probes
    const candidateStarts = new Set<number>()
    const addProbeHits = (probe: string, deltaFromHit: number, minPos: number, maxPos: number) => {
      if (probe.length < 4) return
      let idx = normDoc.indexOf(probe, Math.max(0, minPos))
      let hits = 0
      while (idx !== -1 && idx <= maxPos && hits < 25) {
        const est = idx + deltaFromHit
        if (est >= 0 && est < normDoc.length) candidateStarts.add(est)
        hits++
        idx = normDoc.indexOf(probe, idx + 1)
      }
    }

    // Approximate normalized offset of anchor.start
    let approxNormStart = -1
    if (anchor && typeof anchor.start === 'number') {
      let lo = 0, hi = map.length - 1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (map[mid] < anchor.start) lo = mid + 1
        else hi = mid - 1
      }
      approxNormStart = Math.min(Math.max(0, lo), Math.max(0, normDoc.length - 1))
    }

    const searchProbes = (minPos: number, maxPos: number) => {
      for (const pLen of [16, 10, 6]) {
        if (normPrefix.length >= pLen) {
          addProbeHits(normPrefix.slice(-pLen), pLen, minPos, maxPos)
          if (candidateStarts.size > 0) break
        }
      }
      for (const sLen of [16, 10, 6]) {
        if (normSuffix.length >= sLen) {
          addProbeHits(normSuffix.slice(0, sLen), -targetLen, minPos, maxPos)
          if (candidateStarts.size > 0) break
        }
      }
    }

    if (approxNormStart >= 0) {
      searchProbes(Math.max(0, approxNormStart - 2000), Math.min(normDoc.length, approxNormStart + 2000))
      candidateStarts.add(approxNormStart)
    }
    if (candidateStarts.size <= 1) {
      searchProbes(0, normDoc.length)
    }
    if (!candidateStarts.size) return null

    // Evaluate each candidate with local refinement
    const scored: Array<{ start: number; end: number; bodySim: number; combined: number }> = []
    const step = Math.max(1, Math.min(4, Math.floor(targetLen / 8)))
    const lenDelta = Math.max(2, Math.min(16, Math.round(targetLen * 0.25)))

    for (const center of candidateStarts) {
      let localBest: { start: number; end: number; bodySim: number; combined: number } | null = null
      const shiftRadius = Math.min(24, Math.max(6, Math.round(targetLen * 0.35)))
      const minS = Math.max(0, center - shiftRadius)
      const maxS = Math.min(normDoc.length - 4, center + shiftRadius)

      for (let s = minS; s <= maxS; s += step) {
        for (const dLen of [0, -lenDelta, lenDelta, -Math.floor(lenDelta / 2), Math.floor(lenDelta / 2)]) {
          const e = Math.min(normDoc.length, Math.max(s + 4, s + targetLen + dLen))
          const candidate = normDoc.slice(s, e)
          const bodySim = diceSimilarity(candidate, normExact)
          if (bodySim < 0.72) continue
          const left = normDoc.slice(Math.max(0, s - 32), s)
          const right = normDoc.slice(e, e + 32)
          const ctxSim = contextSimilarity(left, right, normPrefix, normSuffix)
          const combined = 0.7 * bodySim + 0.3 * ctxSim
          if (!localBest || combined > localBest.combined) {
            localBest = { start: s, end: e, bodySim, combined }
          }
        }
      }

      if (localBest) {
        // Fine 1-char polish around localBest
        let best = localBest
        for (let ds = -2; ds <= 2; ds++) {
          for (let de = -2; de <= 2; de++) {
            const s = Math.max(0, best.start + ds)
            const e = Math.min(normDoc.length, Math.max(s + 4, best.end + de))
            const bodySim = diceSimilarity(normDoc.slice(s, e), normExact)
            if (bodySim < 0.72) continue
            const ctxSim = contextSimilarity(
              normDoc.slice(Math.max(0, s - 32), s),
              normDoc.slice(e, e + 32),
              normPrefix,
              normSuffix,
            )
            const combined = 0.7 * bodySim + 0.3 * ctxSim
            if (combined > best.combined) {
              best = { start: s, end: e, bodySim, combined }
            }
          }
        }
        scored.push(best)
      }
    }

    if (!scored.length) return null
    scored.sort((a, b) => b.combined - a.combined)
    const top = scored[0]
    if (top.bodySim < 0.72 || top.combined < 0.75) return null

    // Find best distinct candidate (non-overlapping with top) to enforce margin >= 0.08
    const second = scored.find(item => item.end <= top.start || item.start >= top.end)
    if (second && top.combined - second.combined < 0.08) return null

    const span = this.mapNormSpanToOrig(top.start, top.end)
    return span ? { ...span, matchLevel: 'fuzzy' } : null
  }

  locateWithStatus(anchor: SelectionAnchor | undefined, quote: string): LocateResult | null {
    const exact = anchor?.exact || quote
    if (!exact) return null

    // L1: Exact match
    const l1 = this.locateExact(anchor, quote)
    if (l1) return l1

    // Object tolerance for formula / image / media / SVG
    if (exact.includes('\uFFFC')) {
      return this.locateObjectTolerant(anchor, exact)
    }

    // L2: Whitespace / punctuation / width normalized match
    const l2 = this.locateNormalized(anchor, exact)
    if (l2) return l2

    // L3: Prefix/suffix anchor window + local Dice similarity
    return this.locateFuzzy(anchor, exact)
  }

  locate(anchor: SelectionAnchor | undefined, quote: string) {
    return this.locateWithStatus(anchor, quote)?.start ?? null
  }

  nodeAt(start:number) {
    return this.units.find(u=>u.start<=start && u.end>start)?.node
  }

  endRect(start: number, length: number): HighlightBox | DOMRect | null {
    const end = start + length
    if (end <= start) return null
    for (let uIdx = this.units.length - 1; uIdx >= 0; uIdx--) {
      const unit = this.units[uIdx]
      if (unit.start >= end) continue
      if (unit.end <= start) break
      if (unit.node instanceof Text) {
        const s = Math.max(0, start - unit.start)
        const e = Math.min(unit.node.data.length, end - unit.start)
        for (let i = e - 1; i >= s; i--) {
          if (/\s/.test(unit.node.data[i])) continue
          const r = document.createRange()
          r.setStart(unit.node, i)
          r.setEnd(unit.node, i + 1)
          const rects = r.getClientRects()
          const rect = rects[rects.length - 1]
          if (rect && (rect.width > 0 || rect.height > 0)) return rect
        }
      } else if (unit.node instanceof Element) {
        if (unit.node.matches('br')) continue
        const rect = unit.node.getBoundingClientRect()
        if (rect.width > 0.5 || rect.height > 0.5) return rect
      }
    }
    const fallbackRects = this.rects(start, length)
    return fallbackRects.length ? fallbackRects[fallbackRects.length - 1] : null
  }

  rects(start: number, length: number, clipFor?: (node: Node) => DOMRect | null): HighlightBox[] {
    const end = start + length
    const out: HighlightBox[] = []
    for (const unit of this.units) {
      if (unit.end <= start) continue
      if (unit.start >= end) break
      const clip = clipFor?.(unit.node)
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
              clip,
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
            clip,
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
