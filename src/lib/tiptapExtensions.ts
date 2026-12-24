import { Extension, Node, mergeAttributes } from '@tiptap/vue-3'
import { type EditorState, NodeSelection, TextSelection, type Transaction } from '@tiptap/pm/state'
import { type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TableMap, addColumn, addRow, removeColumn, removeRow } from '@tiptap/pm/tables'
import Image from '@tiptap/extension-image'
import { Table } from '@tiptap/extension-table'
import DOMPurify from 'dompurify'
import { RICH_SANITIZE_OPTIONS } from './catalog'
import { detectCodeLanguage, extractPreText } from './codeHighlight'
import {
  type MathDelim,
  parseMathSource,
  renderRichMathAtomContent,
  wrapMathSource,
} from './math'
import {
  DEFAULT_MERMAID_CODE,
  MERMAID_TEMPLATES,
  observeThemeChange,
  renderMermaidSvg,
} from './mermaid'

export interface RichMathSelectPayload {
  pos: number
  atom: HTMLElement
  tex: string
  display: boolean
  delim: string
  id: string | null
  wrapperId: string | null
}

export interface RichMathExtensionOptions {
  onSelectMath?: (payload: RichMathSelectPayload) => void
}

const BARE_MATH_SKIP_SELECTOR =
  'code, pre, script, noscript, style, textarea, kbd, samp, math, svg, .math, .katex, .katex-display, .no-math, .fw-hidden-slot, .rich-mermaid, .rich-drawio'

const BARE_MATH_RE = /\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|\$\$([\s\S]*?)\$\$/g

function extractMathFromDom(dom: HTMLElement, fallbackDisplay: boolean) {
  let tex = ''
  let display = fallbackDisplay || dom.classList.contains('display')
  let delim: string = display ? 'bracket' : 'paren'

  if (dom.dataset.tex !== undefined) {
    tex = dom.dataset.tex
    display = dom.dataset.mathMode === 'display' || dom.classList.contains('display')
    delim = dom.dataset.delim || (display ? 'bracket' : 'paren')
  } else {
    const ann = dom.querySelector('annotation[encoding="application/x-tex"], annotation')
    const raw = ann?.textContent ?? dom.textContent ?? ''
    const parsed = parseMathSource(raw)
    tex = parsed ? parsed.tex : raw.trim()
    display =
      fallbackDisplay ||
      dom.classList.contains('display') ||
      !!dom.querySelector('.katex-display') ||
      !!parsed?.display
    delim = parsed?.delim || (display ? 'bracket' : 'paren')
  }
  return { tex, display, delim }
}

/**
 * Sanitize chapter HTML and wrap any bare \(...\), \[...\], $$...$$ text formulas
 * into `<span class="math inline|display">` so Tiptap parses them as atomic nodes.
 */
export function preprocessRichHtml(rawHtml: string): string {
  const sanitized = DOMPurify.sanitize(rawHtml || '', RICH_SANITIZE_OPTIONS) || ''
  if (!sanitized.trim()) return ''

  const container = document.createElement('div')
  container.innerHTML = sanitized

  // Normalize <pre> blocks so language classes and data-lang stay aligned
  for (const pre of Array.from(container.querySelectorAll<HTMLElement>('pre'))) {
    if (pre.closest('.rich-mermaid')) continue
    const lang = detectCodeLanguage(pre.querySelector('code'), pre)
    if (lang === 'mermaid') continue
    if (lang && lang !== 'plaintext') {
      pre.dataset.lang = lang
    }
    if (pre.querySelectorAll(':scope > code').length > 1) {
      const cleanText = extractPreText(pre)
      const code = document.createElement('code')
      if (lang && lang !== 'plaintext') code.className = `language-${lang}`
      code.textContent = cleanText
      pre.replaceChildren(code)
    } else {
      const code = pre.querySelector('code')
      if (code && lang && lang !== 'plaintext' && !code.className.includes(`language-${lang}`)) {
        code.classList.add(`language-${lang}`)
      }
    }
  }

  // Flatten nested callout / details containers before normalization
  flattenNestedStructureDom(container)

  // Normalize <details> blocks so <summary> and <div class="rich-details-body"> always exist
  for (const details of Array.from(container.querySelectorAll<HTMLElement>('details'))) {
    details.classList.add('rich-details')
    let summary = details.querySelector<HTMLElement>(':scope > summary')
    if (!summary) {
      summary = document.createElement('summary')
      summary.textContent = '点击展开详情'
      details.prepend(summary)
    }
    let bodyEl = details.querySelector<HTMLElement>(':scope > .rich-details-body')
    if (!bodyEl) {
      bodyEl = document.createElement('div')
      bodyEl.className = 'rich-details-body'
      const toMove: ChildNode[] = []
      for (const child of Array.from(details.childNodes)) {
        if (child === summary) continue
        toMove.push(child)
      }
      for (const node of toMove) bodyEl.appendChild(node)
      if (!bodyEl.children.length) {
        const p = document.createElement('p')
        const rawText = (bodyEl.textContent || '').trim()
        if (rawText) p.textContent = rawText
        bodyEl.replaceChildren(p)
      }
      details.appendChild(bodyEl)
    }
  }

  // Wrap bare math delimiters in text nodes
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const candidates: Text[] = []
  let cur = walker.nextNode()
  while (cur) {
    const t = cur as Text
    const val = t.nodeValue || ''
    if ((val.includes('\\') || val.includes('$$')) && !t.parentElement?.closest(BARE_MATH_SKIP_SELECTOR)) {
      candidates.push(t)
    }
    cur = walker.nextNode()
  }

  for (const textNode of candidates) {
    const val = textNode.nodeValue || ''
    BARE_MATH_RE.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIndex = 0
    let found = false
    const frag = document.createDocumentFragment()

    while ((match = BARE_MATH_RE.exec(val)) !== null) {
      const isBracket = match[1] !== undefined
      const isParen = match[2] !== undefined
      const tex = match[1] ?? match[2] ?? match[3] ?? ''
      if (!tex.trim()) continue

      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(val.slice(lastIndex, match.index)))
      }
      const display = !isParen
      const delim: MathDelim = isBracket ? 'bracket' : isParen ? 'paren' : 'dollar2'
      const span = document.createElement('span')
      span.className = `math ${display ? 'display' : 'inline'}`
      span.dataset.delim = delim
      span.textContent = wrapMathSource(tex, display, delim)
      frag.appendChild(span)
      lastIndex = match.index + match[0].length
      found = true
    }

    if (found) {
      if (lastIndex < val.length) {
        frag.appendChild(document.createTextNode(val.slice(lastIndex)))
      }
      textNode.parentNode?.replaceChild(frag, textNode)
    }
  }

  return container.innerHTML
}

/**
 * Preserves snapshot anchor IDs, Quarto cross-reference classes, and code block data-lang.
 */
export const PreserveSnapshotAttributes = Extension.create({
  name: 'preserveSnapshotAttributes',

  addGlobalAttributes() {
    return [
      {
        types: ['heading'],
        attributes: {
          id: {
            default: null,
            parseHTML: el => el.getAttribute('id') || el.closest('section[id]')?.getAttribute('id') || null,
            renderHTML: attrs => (attrs.id ? { id: attrs.id } : {}),
          },
          dataAnchorId: {
            default: null,
            parseHTML: el => el.getAttribute('data-anchor-id'),
            renderHTML: attrs => (attrs.dataAnchorId ? { 'data-anchor-id': attrs.dataAnchorId } : {}),
          },
          dataNumber: {
            default: null,
            parseHTML: el => el.getAttribute('data-number'),
            renderHTML: attrs => (attrs.dataNumber ? { 'data-number': attrs.dataNumber } : {}),
          },
        },
      },
      {
        types: ['paragraph'],
        attributes: {
          id: {
            default: null,
            parseHTML: el => el.getAttribute('id'),
            renderHTML: attrs => (attrs.id ? { id: attrs.id } : {}),
          },
        },
      },
      {
        types: ['link'],
        attributes: {
          class: {
            default: null,
            parseHTML: el => el.getAttribute('class'),
            renderHTML: attrs => (attrs.class ? { class: attrs.class } : {}),
          },
        },
      },
      {
        types: ['codeBlock'],
        attributes: {
          language: {
            default: null,
            parseHTML: el => {
              const fromData = el.getAttribute('data-lang')
              if (fromData) return fromData
              const code = el.querySelector('code')
              const cls = code?.getAttribute('class') || el.getAttribute('class') || ''
              const m = cls.match(/\blanguage-([a-z0-9_+-]+)/i)
              return m ? m[1].toLowerCase() : null
            },
            renderHTML: attrs => {
              if (!attrs.language || attrs.language === 'plaintext') return {}
              return { 'data-lang': attrs.language }
            },
          },
        },
      },
    ]
  },
})

function buildMathAtomDom(attrs: {
  tex: string
  display: boolean
  delim: string
  id?: string | null
  wrapperId?: string | null
}) {
  const atom = document.createElement('span')
  atom.className = `math ${attrs.display ? 'display' : 'inline'} rich-math-atom`
  atom.setAttribute('contenteditable', 'false')
  if (attrs.id) atom.id = attrs.id
  atom.dataset.tex = attrs.tex
  atom.dataset.delim = attrs.delim || (attrs.display ? 'bracket' : 'paren')
  atom.dataset.mathMode = attrs.display ? 'display' : 'inline'
  renderRichMathAtomContent(atom, attrs.tex, attrs.display)

  if (attrs.wrapperId) {
    const outer = document.createElement('span')
    outer.id = attrs.wrapperId
    outer.className = 'rich-math-anchor'
    outer.setAttribute('contenteditable', 'false')
    outer.appendChild(atom)
    return { dom: outer, atom }
  }
  return { dom: atom, atom }
}

/**
 * Atomic inline KaTeX math node (`<span class="math inline">\(...\)</span>`).
 */
export const RichMathInline = Node.create<RichMathExtensionOptions>({
  name: 'richMathInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return {
      onSelectMath: undefined,
    }
  },

  addAttributes() {
    return {
      tex: { default: '' },
      delim: { default: 'paren' },
      id: { default: null },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'span.math.inline',
        priority: 60,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const { tex, delim } = extractMathFromDom(el, false)
          if (!tex.trim()) return false
          return { tex, delim, id: el.getAttribute('id') || null }
        },
      },
      {
        tag: 'span.math:not(.display)',
        priority: 55,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          if (el.classList.contains('display')) return false
          const { tex, delim } = extractMathFromDom(el, false)
          if (!tex.trim()) return false
          return { tex, delim, id: el.getAttribute('id') || null }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    const tex = String(HTMLAttributes.tex ?? '')
    const delim = String(HTMLAttributes.delim || 'paren')
    const attrs: Record<string, string> = { class: 'math inline' }
    if (HTMLAttributes.id) attrs.id = String(HTMLAttributes.id)
    return ['span', attrs, wrapMathSource(tex, false, delim)]
  },

  addNodeView() {
    const onSelectMath = this.options.onSelectMath
    return ({ node, getPos }) => {
      let currentNode = node
      const { dom, atom } = buildMathAtomDom({
        tex: String(node.attrs.tex ?? ''),
        display: false,
        delim: String(node.attrs.delim || 'paren'),
        id: node.attrs.id ?? null,
      })

      const onMouseDown = (event: MouseEvent) => {
        event.preventDefault()
      }
      const onClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos === 'number' && pos >= 0) {
          onSelectMath?.({
            pos,
            atom,
            tex: String(currentNode.attrs.tex ?? ''),
            display: false,
            delim: String(currentNode.attrs.delim || 'paren'),
            id: currentNode.attrs.id ?? null,
            wrapperId: null,
          })
        }
      }

      atom.addEventListener('mousedown', onMouseDown)
      atom.addEventListener('click', onClick)

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richMathInline') return false
          currentNode = updatedNode
          const tex = String(updatedNode.attrs.tex ?? '')
          const delim = String(updatedNode.attrs.delim || 'paren')
          atom.dataset.tex = tex
          atom.dataset.delim = delim
          atom.dataset.mathMode = 'inline'
          if (updatedNode.attrs.id) atom.id = String(updatedNode.attrs.id)
          else atom.removeAttribute('id')
          renderRichMathAtomContent(atom, tex, false)
          return true
        },
        stopEvent(event) {
          return event.type === 'mousedown' || event.type === 'click'
        },
        ignoreMutation() {
          return true
        },
        destroy() {
          atom.removeEventListener('mousedown', onMouseDown)
          atom.removeEventListener('click', onClick)
        },
      }
    }
  },
})

/**
 * Atomic display KaTeX math node (`<span class="math display">\[...\]</span>`,
 * optionally wrapped by `<span id="eq-...">...</span>`).
 */
export const RichMathBlock = Node.create<RichMathExtensionOptions>({
  name: 'richMathBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addOptions() {
    return {
      onSelectMath: undefined,
    }
  },

  addAttributes() {
    return {
      tex: { default: '' },
      delim: { default: 'bracket' },
      id: { default: null },
      wrapperId: { default: null },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'span[id]',
        priority: 65,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          if (el.children.length !== 1) return false
          const child = el.firstElementChild
          if (!(child instanceof HTMLElement) || !child.matches('span.math.display')) return false
          const extraText = (el.textContent ?? '').replace(child.textContent ?? '', '').trim()
          if (extraText) return false
          const { tex, delim } = extractMathFromDom(child, true)
          if (!tex.trim()) return false
          return {
            tex,
            delim,
            id: child.getAttribute('id') || null,
            wrapperId: el.getAttribute('id') || null,
          }
        },
      },
      {
        tag: 'span.math.display',
        priority: 60,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const { tex, delim } = extractMathFromDom(el, true)
          if (!tex.trim()) return false
          return {
            tex,
            delim,
            id: el.getAttribute('id') || null,
            wrapperId: null,
          }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    const tex = String(HTMLAttributes.tex ?? '')
    const delim = String(HTMLAttributes.delim || 'bracket')
    const innerAttrs: Record<string, string> = { class: 'math display' }
    if (HTMLAttributes.id) innerAttrs.id = String(HTMLAttributes.id)
    const innerSpec: [string, Record<string, string>, string] = [
      'span',
      innerAttrs,
      wrapMathSource(tex, true, delim),
    ]
    if (HTMLAttributes.wrapperId) {
      return ['span', { id: String(HTMLAttributes.wrapperId) }, innerSpec]
    }
    return innerSpec
  },

  addNodeView() {
    const onSelectMath = this.options.onSelectMath
    return ({ node, getPos }) => {
      let currentNode = node
      const initialWrapperId = node.attrs.wrapperId ? String(node.attrs.wrapperId) : null
      const { dom, atom } = buildMathAtomDom({
        tex: String(node.attrs.tex ?? ''),
        display: true,
        delim: String(node.attrs.delim || 'bracket'),
        id: node.attrs.id ?? null,
        wrapperId: initialWrapperId,
      })

      const onMouseDown = (event: MouseEvent) => {
        event.preventDefault()
      }
      const onClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos === 'number' && pos >= 0) {
          onSelectMath?.({
            pos,
            atom,
            tex: String(currentNode.attrs.tex ?? ''),
            display: true,
            delim: String(currentNode.attrs.delim || 'bracket'),
            id: currentNode.attrs.id ?? null,
            wrapperId: currentNode.attrs.wrapperId ?? null,
          })
        }
      }

      atom.addEventListener('mousedown', onMouseDown)
      atom.addEventListener('click', onClick)

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richMathBlock') return false
          const nextWrapperId = updatedNode.attrs.wrapperId ? String(updatedNode.attrs.wrapperId) : null
          if (nextWrapperId !== initialWrapperId) return false
          currentNode = updatedNode
          const tex = String(updatedNode.attrs.tex ?? '')
          const delim = String(updatedNode.attrs.delim || 'bracket')
          atom.dataset.tex = tex
          atom.dataset.delim = delim
          atom.dataset.mathMode = 'display'
          if (updatedNode.attrs.id) atom.id = String(updatedNode.attrs.id)
          else atom.removeAttribute('id')
          renderRichMathAtomContent(atom, tex, true)
          return true
        },
        stopEvent(event) {
          return event.type === 'mousedown' || event.type === 'click'
        },
        ignoreMutation() {
          return true
        },
        destroy() {
          atom.removeEventListener('mousedown', onMouseDown)
          atom.removeEventListener('click', onClick)
        },
      }
    }
  },
})

/**
 * Extended Image node supporting width presets (50% / 75% / 100% / original) and captions.
 */
export const RichImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: el => {
          const dataWidth = el.getAttribute('data-width')
          if (dataWidth) return dataWidth
          const styleWidth = (el as HTMLElement).style?.width
          return styleWidth || null
        },
        renderHTML: attrs => {
          if (!attrs.width) return {}
          return {
            'data-width': attrs.width,
            style: `width: ${attrs.width}`,
          }
        },
      },
      caption: {
        default: null,
        parseHTML: el => el.getAttribute('data-caption') || el.getAttribute('title') || null,
        renderHTML: attrs => {
          if (!attrs.caption) return {}
          return {
            'data-caption': attrs.caption,
            title: attrs.caption,
          }
        },
      },
    }
  },
})

/**
 * Atomic HTML5 Video block node (`<video controls preload="metadata" src="...">`).
 */
export const RichVideo = Node.create({
  name: 'richVideo',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      src: { default: null },
      type: { default: null },
      title: { default: null },
      poster: { default: null },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'video',
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const sourceEl = el.querySelector('source[src]')
          const src = el.getAttribute('src') || sourceEl?.getAttribute('src') || null
          if (!src) return false
          return {
            src,
            type: el.getAttribute('data-mime') || sourceEl?.getAttribute('type') || null,
            title: el.getAttribute('title') || el.getAttribute('data-title') || null,
            poster: el.getAttribute('poster') || null,
          }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    const attrs: Record<string, string> = {
      src: String(HTMLAttributes.src || ''),
      controls: 'controls',
      preload: 'metadata',
    }
    if (HTMLAttributes.type) attrs['data-mime'] = String(HTMLAttributes.type)
    if (HTMLAttributes.title) attrs.title = String(HTMLAttributes.title)
    if (HTMLAttributes.poster) attrs.poster = String(HTMLAttributes.poster)
    return ['video', mergeAttributes(attrs)]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const wrap = document.createElement('div')
      wrap.className = 'rich-media-block rich-video-block'
      wrap.setAttribute('contenteditable', 'false')

      const head = document.createElement('div')
      head.className = 'rich-media-bar'
      const label = document.createElement('span')
      label.className = 'rich-media-label'
      label.textContent = node.attrs.title ? `视频 · ${node.attrs.title}` : '视频'
      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'rich-media-remove'
      delBtn.textContent = '移除'
      delBtn.addEventListener('click', e => {
        e.preventDefault()
        e.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos === 'number' && pos >= 0) {
          editor.chain().focus().deleteRange({ from: pos, to: pos + node.nodeSize }).run()
        }
      })
      head.append(label, delBtn)

      const TRANSPARENT_POSTER_DATA_URI =
        'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

      const video = document.createElement('video')
      video.controls = true
      video.preload = 'metadata'
      if (node.attrs.src) video.src = String(node.attrs.src)
      video.poster = node.attrs.poster ? String(node.attrs.poster) : TRANSPARENT_POSTER_DATA_URI
      if (node.attrs.title) video.title = String(node.attrs.title)

      wrap.append(head, video)

      return {
        dom: wrap,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richVideo') return false
          video.src = String(updatedNode.attrs.src || '')
          video.poster = updatedNode.attrs.poster
            ? String(updatedNode.attrs.poster)
            : TRANSPARENT_POSTER_DATA_URI
          label.textContent = updatedNode.attrs.title ? `视频 · ${updatedNode.attrs.title}` : '视频'
          return true
        },
        ignoreMutation() {
          return true
        },
      }
    }
  },
})

/**
 * Atomic HTML5 Audio block node (`<audio controls preload="metadata" src="...">`).
 */
export const RichAudio = Node.create({
  name: 'richAudio',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      src: { default: null },
      type: { default: null },
      title: { default: null },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'audio',
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const sourceEl = el.querySelector('source[src]')
          const src = el.getAttribute('src') || sourceEl?.getAttribute('src') || null
          if (!src) return false
          return {
            src,
            type: el.getAttribute('data-mime') || sourceEl?.getAttribute('type') || null,
            title: el.getAttribute('title') || el.getAttribute('data-title') || null,
          }
        },
      },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    const attrs: Record<string, string> = {
      src: String(HTMLAttributes.src || ''),
      controls: 'controls',
      preload: 'metadata',
    }
    if (HTMLAttributes.type) attrs['data-mime'] = String(HTMLAttributes.type)
    if (HTMLAttributes.title) attrs.title = String(HTMLAttributes.title)
    return ['audio', mergeAttributes(attrs)]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      const wrap = document.createElement('div')
      wrap.className = 'rich-media-block rich-audio-block'
      wrap.setAttribute('contenteditable', 'false')

      const head = document.createElement('div')
      head.className = 'rich-media-bar'
      const label = document.createElement('span')
      label.className = 'rich-media-label'
      label.textContent = node.attrs.title ? `音频 · ${node.attrs.title}` : '音频'
      const delBtn = document.createElement('button')
      delBtn.type = 'button'
      delBtn.className = 'rich-media-remove'
      delBtn.textContent = '移除'
      delBtn.addEventListener('click', e => {
        e.preventDefault()
        e.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos === 'number' && pos >= 0) {
          editor.chain().focus().deleteRange({ from: pos, to: pos + node.nodeSize }).run()
        }
      })
      head.append(label, delBtn)

      const audio = document.createElement('audio')
      audio.controls = true
      audio.preload = 'metadata'
      if (node.attrs.src) audio.src = String(node.attrs.src)
      if (node.attrs.title) audio.title = String(node.attrs.title)

      wrap.append(head, audio)

      return {
        dom: wrap,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richAudio') return false
          audio.src = String(updatedNode.attrs.src || '')
          label.textContent = updatedNode.attrs.title ? `音频 · ${updatedNode.attrs.title}` : '音频'
          return true
        },
        ignoreMutation() {
          return true
        },
      }
    }
  },
})

const CALLOUT_DOM_SELECTOR = '.rich-callout, .callout[data-callout]'

function flattenNestedStructureDom(container: HTMLElement) {
  // Flatten nested Callout containers bottom-up so Callout never nests inside Callout
  const callouts = Array.from(container.querySelectorAll<HTMLElement>(CALLOUT_DOM_SELECTOR)).reverse()
  for (const callout of callouts) {
    const parentCallout = callout.parentElement?.closest(CALLOUT_DOM_SELECTOR)
    if (!parentCallout) continue
    for (const head of Array.from(callout.querySelectorAll(':scope > .rich-callout-head'))) {
      head.remove()
    }
    const contentWrap = callout.querySelector<HTMLElement>(':scope > .rich-callout-content')
    const sourceEl = contentWrap ?? callout
    const frag = document.createDocumentFragment()
    while (sourceEl.firstChild) {
      frag.appendChild(sourceEl.firstChild)
    }
    callout.replaceWith(frag)
  }

  // Flatten nested <details> containers bottom-up so Details never nests inside Details
  const detailsList = Array.from(container.querySelectorAll<HTMLElement>('details')).reverse()
  for (const nestedDetails of detailsList) {
    const parentDetails = nestedDetails.parentElement?.closest('details')
    if (!parentDetails) continue
    const frag = document.createDocumentFragment()
    for (const child of Array.from(nestedDetails.childNodes)) {
      if (child instanceof HTMLElement && child.tagName === 'SUMMARY') {
        const text = (child.textContent || '').trim()
        if (text) {
          const p = document.createElement('p')
          p.textContent = text
          frag.appendChild(p)
        }
      } else if (child instanceof HTMLElement && child.classList.contains('rich-details-body')) {
        while (child.firstChild) {
          frag.appendChild(child.firstChild)
        }
      } else {
        frag.appendChild(child)
      }
    }
    nestedDetails.replaceWith(frag)
  }

  // Flatten nested <table> elements inside table cells bottom-up so Table never nests inside Table
  const tables = Array.from(container.querySelectorAll<HTMLElement>('table')).reverse()
  for (const nestedTable of tables) {
    const parentTable = nestedTable.parentElement?.closest('td, th, table')
    if (!parentTable) continue
    const frag = document.createDocumentFragment()
    for (const cell of Array.from(nestedTable.querySelectorAll<HTMLElement>('th, td'))) {
      const text = (cell.textContent || '').trim()
      if (text) {
        const p = document.createElement('p')
        p.textContent = text
        frag.appendChild(p)
      }
    }
    nestedTable.replaceWith(frag)
  }
}

/**
 * Flatten nested callout / details / table wrappers in pasted HTML before ProseMirror parses it.
 */
export function sanitizePastedStructureHtml(rawHtml: string): string {
  if (!rawHtml || (!rawHtml.includes('callout') && !rawHtml.includes('details') && !rawHtml.includes('<table'))) {
    return rawHtml
  }
  const container = document.createElement('div')
  container.innerHTML = rawHtml
  flattenNestedStructureDom(container)
  return container.innerHTML
}

export function getTableDimensions(tableNode: ProseMirrorNode): { rows: number; cols: number } {
  const map = TableMap.get(tableNode)
  return { rows: map.height, cols: map.width }
}

/**
 * Resize an existing ProseMirror table node in-place inside a single transaction,
 * preserving all cells within the kept area and appending/trimming rows & columns at the end.
 */
export function buildResizeTableTransaction(
  state: EditorState,
  tablePos: number,
  targetRows: number,
  targetCols: number,
): Transaction | null {
  const nextRows = Math.max(1, Math.floor(targetRows))
  const nextCols = Math.max(1, Math.floor(targetCols))
  const initialTable = state.doc.nodeAt(tablePos)
  if (!initialTable || initialTable.type.name !== 'table') return null

  const initialMap = TableMap.get(initialTable)
  if (initialMap.height === nextRows && initialMap.width === nextCols) return null

  const tr = state.tr
  const getCurrentRect = () => {
    const table = tr.doc.nodeAt(tablePos)
    if (!table || table.type.name !== 'table') return null
    const map = TableMap.get(table)
    return {
      map,
      table,
      tableStart: tablePos + 1,
      left: 0,
      top: 0,
      right: map.width,
      bottom: map.height,
    }
  }

  let rect = getCurrentRect()
  while (rect && rect.map.width < nextCols) {
    addColumn(tr, rect, rect.map.width)
    rect = getCurrentRect()
  }
  while (rect && rect.map.width > nextCols) {
    removeColumn(tr, rect, rect.map.width - 1)
    rect = getCurrentRect()
  }

  rect = getCurrentRect()
  while (rect && rect.map.height < nextRows) {
    addRow(tr, rect, rect.map.height)
    rect = getCurrentRect()
  }
  while (rect && rect.map.height > nextRows) {
    removeRow(tr, rect, rect.map.height - 1)
    rect = getCurrentRect()
  }

  return tr.docChanged ? tr : null
}

/**
 * Extended Table node placed outside the generic `block` group so tables cannot nest inside table cells,
 * while remaining permitted in top-level document, framework edit slots, callouts, and details bodies.
 */
export const RichTable = Table.extend({
  group: 'tableBlock',
})

export interface EnclosingNodeMatch {
  pos: number
  node: ProseMirrorNode
  depth: number
}

/**
 * Find the nearest enclosing ancestor node (or selected node itself) matching `nodeTypeName`.
 */
export function findEnclosingNode(state: EditorState, nodeTypeName: string): EnclosingNodeMatch | null {
  const { selection } = state
  if (selection instanceof NodeSelection && selection.node.type.name === nodeTypeName) {
    return { pos: selection.from, node: selection.node, depth: selection.$from.depth }
  }
  const { $from } = selection
  for (let depth = $from.depth; depth > 0; depth--) {
    const node = $from.node(depth)
    if (node.type.name === nodeTypeName) {
      return { pos: $from.before(depth), node, depth }
    }
  }
  return null
}

/**
 * Custom top-level Document node that explicitly permits top-level `richCallout` and `richDetails`
 * while keeping them outside the `block` group so they cannot nest inside themselves.
 */
export const RichDocument = Node.create({
  name: 'doc',
  topNode: true,
  content: '(block | richCallout | richDetails | table)+',
})

/**
 * Lossless wrappers for multi-framework scoped editing slots.
 */
export const FrameworkEditSlot = Node.create({
  name: 'frameworkEditSlot',
  group: 'block',
  content: '(block | richCallout | richDetails | table)+',

  addAttributes() {
    return {
      fwSlot: {
        default: null,
        parseHTML: el => el.getAttribute('data-fw-slot'),
        renderHTML: attrs => (attrs.fwSlot !== null ? { 'data-fw-slot': String(attrs.fwSlot) } : {}),
      },
      fwName: {
        default: null,
        parseHTML: el => el.getAttribute('data-fw-name'),
        renderHTML: attrs => (attrs.fwName ? { 'data-fw-name': String(attrs.fwName) } : {}),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div.fw-edit-slot[data-fw-slot]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'fw-edit-slot' }), 0]
  },
})

export const FrameworkHiddenSlot = Node.create({
  name: 'frameworkHiddenSlot',
  group: 'block',
  atom: true,

  addAttributes() {
    return {
      fwHidden: {
        default: null,
        parseHTML: el => el.getAttribute('data-fw-hidden'),
        renderHTML: attrs => (attrs.fwHidden !== null ? { 'data-fw-hidden': String(attrs.fwHidden) } : {}),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'div.fw-hidden-slot[data-fw-hidden]' }]
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        class: 'fw-hidden-slot',
        contenteditable: 'false',
        hidden: '',
      }),
    ]
  },
})

/* =========================================================
   Learning Structure Blocks: Callout, Details/Toggle, Mermaid
   ========================================================= */

export type CalloutType = 'theorem' | 'proof' | 'tip' | 'note' | 'warning'

export interface CalloutMeta {
  type: CalloutType
  label: string
  glyph: string
}

export const CALLOUT_META_LIST: CalloutMeta[] = [
  { type: 'theorem', label: '定理', glyph: '◆' },
  { type: 'proof', label: '证明', glyph: '∎' },
  { type: 'tip', label: '提示', glyph: '✦' },
  { type: 'note', label: '注意', glyph: '◈' },
  { type: 'warning', label: '警告', glyph: '▲' },
]

export const CALLOUT_META_MAP: Record<CalloutType, CalloutMeta> = {
  theorem: CALLOUT_META_LIST[0],
  proof: CALLOUT_META_LIST[1],
  tip: CALLOUT_META_LIST[2],
  note: CALLOUT_META_LIST[3],
  warning: CALLOUT_META_LIST[4],
}

export function normalizeCalloutType(raw: string | null | undefined): CalloutType {
  const val = String(raw || '').toLowerCase().trim()
  if (val === 'theorem' || val === 'proof' || val === 'tip' || val === 'note' || val === 'warning') {
    return val
  }
  return 'note'
}

function nextCalloutType(current: CalloutType): CalloutType {
  const idx = CALLOUT_META_LIST.findIndex(m => m.type === current)
  return CALLOUT_META_LIST[(idx + 1) % CALLOUT_META_LIST.length].type
}

/**
 * Semantic Callout card block (`<div class="rich-callout" data-callout="theorem">...</div>`).
 * Supports 5 types (theorem, proof, tip, note, warning) with one-click badge cycling in edit mode.
 */
export const RichCallout = Node.create({
  name: 'richCallout',
  group: 'calloutBlock',
  content: '(block | table)+',
  defining: true,

  addAttributes() {
    return {
      calloutType: {
        default: 'note',
        parseHTML: el => normalizeCalloutType(el.getAttribute('data-callout')),
        renderHTML: attrs => ({ 'data-callout': normalizeCalloutType(attrs.calloutType) }),
      },
    }
  },

  parseHTML() {
    return [
      { tag: 'div.rich-callout[data-callout]', priority: 60 },
      { tag: 'aside.rich-callout[data-callout]', priority: 55 },
      { tag: 'div.callout[data-callout]', priority: 50 },
    ]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'rich-callout' }), 0]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node
      const dom = document.createElement('div')
      dom.className = 'rich-callout is-editable'

      const head = document.createElement('div')
      head.className = 'rich-callout-head'
      head.setAttribute('contenteditable', 'false')

      const badgeBtn = document.createElement('button')
      badgeBtn.type = 'button'
      badgeBtn.className = 'rich-callout-badge'
      badgeBtn.setAttribute('data-callout-badge', 'true')
      badgeBtn.title = '点击一键切换提示框类型（定理 / 证明 / 提示 / 注意 / 警告）'

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'rich-block-mini-btn'
      removeBtn.textContent = '移除'
      removeBtn.title = '删除此提示框'

      head.append(badgeBtn, removeBtn)

      const contentDOM = document.createElement('div')
      contentDOM.className = 'rich-callout-content'

      dom.append(head, contentDOM)

      const syncView = (targetNode: typeof node) => {
        const type = normalizeCalloutType(targetNode.attrs.calloutType)
        const meta = CALLOUT_META_MAP[type]
        dom.dataset.callout = type
        badgeBtn.textContent = `${meta.glyph} ${meta.label}`
        badgeBtn.setAttribute('aria-label', `切换提示框类型，当前：${meta.label}`)
      }

      syncView(node)

      const onBadgeClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos !== 'number' || pos < 0) return
        const currentType = normalizeCalloutType(currentNode.attrs.calloutType)
        const nextType = nextCalloutType(currentType)
        const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
          ...currentNode.attrs,
          calloutType: nextType,
        })
        editor.view.dispatch(tr)
      }

      const onRemoveClick = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos !== 'number' || pos < 0) return
        editor.chain().focus().deleteRange({ from: pos, to: pos + currentNode.nodeSize }).run()
      }

      const preventMouseDown = (event: MouseEvent) => {
        event.preventDefault()
      }

      badgeBtn.addEventListener('mousedown', preventMouseDown)
      badgeBtn.addEventListener('click', onBadgeClick)
      removeBtn.addEventListener('mousedown', preventMouseDown)
      removeBtn.addEventListener('click', onRemoveClick)

      return {
        dom,
        contentDOM,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richCallout') return false
          currentNode = updatedNode
          syncView(updatedNode)
          return true
        },
        ignoreMutation(mutation) {
          if (mutation.target === head || head.contains(mutation.target)) return true
          return false
        },
        destroy() {
          badgeBtn.removeEventListener('mousedown', preventMouseDown)
          badgeBtn.removeEventListener('click', onBadgeClick)
          removeBtn.removeEventListener('mousedown', preventMouseDown)
          removeBtn.removeEventListener('click', onRemoveClick)
        },
      }
    }
  },
})

/**
 * Collapsible Toggle / Details block (`<details class="rich-details"><summary>...</summary><div class="rich-details-body">...</div></details>`).
 */
export const RichDetailsSummary = Node.create({
  name: 'richDetailsSummary',
  content: 'inline*',
  defining: true,
  isolating: true,

  parseHTML() {
    return [{ tag: 'summary' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['summary', mergeAttributes(HTMLAttributes, { class: 'rich-details-summary' }), 0]
  },

  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { state, view } = this.editor
        const { $from } = state.selection
        if ($from.parent.type.name !== 'richDetailsSummary') return false
        const afterSummaryPos = $from.after()
        const nextNode = state.doc.nodeAt(afterSummaryPos)
        if (nextNode && nextNode.type.name === 'richDetailsBody') {
          const targetPos = Math.min(afterSummaryPos + 2, state.doc.content.size)
          const tr = state.tr.setSelection(TextSelection.near(state.doc.resolve(targetPos)))
          view.dispatch(tr)
          return true
        }
        return false
      },
    }
  },
})

export const RichDetailsBody = Node.create({
  name: 'richDetailsBody',
  content: '(block | richCallout | table)+',
  defining: true,
  isolating: true,

  parseHTML() {
    return [{ tag: 'div.rich-details-body' }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'rich-details-body' }), 0]
  },
})

export const RichDetails = Node.create({
  name: 'richDetails',
  group: 'detailsBlock',
  content: 'richDetailsSummary richDetailsBody',
  defining: true,
  isolating: true,

  addAttributes() {
    return {
      open: {
        default: true,
        parseHTML: el => el.hasAttribute('open'),
        renderHTML: attrs => (attrs.open ? { open: 'open' } : {}),
      },
    }
  },

  parseHTML() {
    return [{ tag: 'details', priority: 60 }]
  },

  renderHTML({ HTMLAttributes }) {
    return ['details', mergeAttributes(HTMLAttributes, { class: 'rich-details' }), 0]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node
      let expanded = true

      const dom = document.createElement('div')
      dom.className = 'rich-details is-editable'
      dom.dataset.open = 'true'

      const toggleBtn = document.createElement('button')
      toggleBtn.type = 'button'
      toggleBtn.className = 'rich-details-toggle-btn'
      toggleBtn.setAttribute('contenteditable', 'false')
      toggleBtn.setAttribute('aria-label', '折叠或展开内容')
      toggleBtn.title = '折叠 / 展开'
      toggleBtn.textContent = '▾'

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'rich-block-mini-btn rich-details-remove-btn'
      removeBtn.setAttribute('contenteditable', 'false')
      removeBtn.textContent = '移除'
      removeBtn.title = '删除此折叠块'

      const contentDOM = document.createElement('div')
      contentDOM.className = 'rich-details-inner'

      dom.append(toggleBtn, removeBtn, contentDOM)

      const onToggle = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        expanded = !expanded
        dom.dataset.open = expanded ? 'true' : 'false'
        toggleBtn.textContent = expanded ? '▾' : '▸'
      }

      const onRemove = (event: MouseEvent) => {
        event.preventDefault()
        event.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos !== 'number' || pos < 0) return
        editor.chain().focus().deleteRange({ from: pos, to: pos + currentNode.nodeSize }).run()
      }

      const preventMouseDown = (event: MouseEvent) => {
        event.preventDefault()
      }

      toggleBtn.addEventListener('mousedown', preventMouseDown)
      toggleBtn.addEventListener('click', onToggle)
      removeBtn.addEventListener('mousedown', preventMouseDown)
      removeBtn.addEventListener('click', onRemove)

      return {
        dom,
        contentDOM,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richDetails') return false
          currentNode = updatedNode
          return true
        },
        ignoreMutation(mutation) {
          if (
            mutation.target === toggleBtn ||
            toggleBtn.contains(mutation.target) ||
            mutation.target === removeBtn ||
            removeBtn.contains(mutation.target)
          ) {
            return true
          }
          return false
        },
        destroy() {
          toggleBtn.removeEventListener('mousedown', preventMouseDown)
          toggleBtn.removeEventListener('click', onToggle)
          removeBtn.removeEventListener('mousedown', preventMouseDown)
          removeBtn.removeEventListener('click', onRemove)
        },
      }
    }
  },
})

/**
 * Atomic Mermaid diagram node (`<div class="rich-mermaid" data-mermaid="..."><pre class="rich-mermaid-source"><code class="language-mermaid">...</code></pre></div>`).
 * Lazily renders interactive SVG preview with Source / Split / Preview toggle and diagram templates.
 */
export const RichMermaid = Node.create({
  name: 'richMermaid',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      code: {
        default: DEFAULT_MERMAID_CODE,
      },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'div.rich-mermaid',
        priority: 70,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const code = el.getAttribute('data-mermaid') || el.querySelector('code')?.textContent || ''
          return { code: code.trim() || DEFAULT_MERMAID_CODE }
        },
      },
      {
        tag: 'pre',
        priority: 65,
        getAttrs: el => {
          if (!(el instanceof HTMLElement)) return false
          const codeEl = el.querySelector('code.language-mermaid, code.lang-mermaid')
          if (!codeEl) return false
          return { code: (codeEl.textContent || '').trim() || DEFAULT_MERMAID_CODE }
        },
      },
    ]
  },

  renderHTML({ node }) {
    const code = String(node.attrs.code ?? '').trim()
    return [
      'div',
      { class: 'rich-mermaid', 'data-mermaid': code },
      ['pre', { class: 'rich-mermaid-source' }, ['code', { class: 'language-mermaid' }, code]],
    ]
  },

  addNodeView() {
    return ({ node, editor, getPos }) => {
      let currentNode = node
      let viewMode: 'split' | 'preview' | 'source' = 'split'
      let renderTimer: number | null = null
      let renderTicket = 0
      let destroyed = false

      const dom = document.createElement('div')
      dom.className = 'rich-mermaid-editor'
      dom.dataset.mode = viewMode
      dom.setAttribute('contenteditable', 'false')

      // Header bar
      const header = document.createElement('div')
      header.className = 'rich-mermaid-header'

      const titleGroup = document.createElement('div')
      titleGroup.className = 'rich-mermaid-title-group'
      const badge = document.createElement('span')
      badge.className = 'rich-mermaid-badge'
      badge.textContent = 'Mermaid 图表'
      titleGroup.appendChild(badge)

      // Mode tabs
      const modeGroup = document.createElement('div')
      modeGroup.className = 'rich-mermaid-seg'
      const modeButtons: Array<{ mode: 'split' | 'preview' | 'source'; btn: HTMLButtonElement }> = []
      const modeDefs: Array<{ mode: 'split' | 'preview' | 'source'; label: string }> = [
        { mode: 'split', label: '实时预览' },
        { mode: 'preview', label: '仅预览' },
        { mode: 'source', label: '源码' },
      ]
      for (const def of modeDefs) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'rich-mermaid-seg-btn'
        btn.textContent = def.label
        if (def.mode === viewMode) btn.classList.add('active')
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          viewMode = def.mode
          dom.dataset.mode = viewMode
          for (const item of modeButtons) {
            item.btn.classList.toggle('active', item.mode === viewMode)
          }
          if (viewMode !== 'source') {
            void runRender(textarea.value)
          }
        })
        modeButtons.push({ mode: def.mode, btn })
        modeGroup.appendChild(btn)
      }

      // Template quick buttons
      const tplGroup = document.createElement('div')
      tplGroup.className = 'rich-mermaid-templates'
      for (const tpl of MERMAID_TEMPLATES) {
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'rich-mermaid-tpl-btn'
        btn.textContent = tpl.label
        btn.title = `套用${tpl.label}模板`
        btn.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          textarea.value = tpl.code
          commitCode(tpl.code)
          void runRender(tpl.code)
        })
        tplGroup.appendChild(btn)
      }

      // Remove button
      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.className = 'rich-block-mini-btn'
      removeBtn.textContent = '移除'
      removeBtn.addEventListener('click', e => {
        e.preventDefault()
        e.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos === 'number' && pos >= 0) {
          editor.chain().focus().deleteRange({ from: pos, to: pos + currentNode.nodeSize }).run()
        }
      })

      const rightControls = document.createElement('div')
      rightControls.className = 'rich-mermaid-controls'
      rightControls.append(modeGroup, removeBtn)

      header.append(titleGroup, tplGroup, rightControls)

      // Body: source textarea + preview canvas
      const bodyWrap = document.createElement('div')
      bodyWrap.className = 'rich-mermaid-body'

      const sourceWrap = document.createElement('div')
      sourceWrap.className = 'rich-mermaid-source-pane'
      const textarea = document.createElement('textarea')
      textarea.className = 'rich-mermaid-textarea'
      textarea.rows = 6
      textarea.spellcheck = false
      textarea.setAttribute('aria-label', 'Mermaid 图表源码')
      textarea.value = String(node.attrs.code ?? DEFAULT_MERMAID_CODE)
      sourceWrap.appendChild(textarea)

      const previewPane = document.createElement('div')
      previewPane.className = 'rich-mermaid-preview-pane'
      const previewCanvas = document.createElement('div')
      previewCanvas.className = 'rich-mermaid-canvas'
      const errorBox = document.createElement('div')
      errorBox.className = 'rich-mermaid-error'
      errorBox.hidden = true
      previewPane.append(errorBox, previewCanvas)

      bodyWrap.append(sourceWrap, previewPane)
      dom.append(header, bodyWrap)

      function commitCode(nextCode: string) {
        const pos = typeof getPos === 'function' ? getPos() : -1
        if (typeof pos !== 'number' || pos < 0) return
        if (String(currentNode.attrs.code ?? '') === nextCode) return
        const tr = editor.state.tr.setNodeMarkup(pos, undefined, {
          ...currentNode.attrs,
          code: nextCode,
        })
        editor.view.dispatch(tr)
      }

      async function runRender(code: string) {
        const ticket = ++renderTicket
        const res = await renderMermaidSvg(code, 'edit-mmd')
        if (destroyed || ticket !== renderTicket) return
        if ('svg' in res) {
          previewCanvas.innerHTML = res.svg
          errorBox.hidden = true
          errorBox.textContent = ''
        } else {
          errorBox.hidden = false
          errorBox.textContent = `语法提示：${res.error}`
        }
      }

      const onInput = () => {
        const nextCode = textarea.value
        commitCode(nextCode)
        if (renderTimer !== null) window.clearTimeout(renderTimer)
        renderTimer = window.setTimeout(() => {
          renderTimer = null
          if (viewMode !== 'source') {
            void runRender(nextCode)
          }
        }, 200)
      }

      textarea.addEventListener('input', onInput)
      const stopThemeObserve = observeThemeChange(() => {
        if (!destroyed && viewMode !== 'source') {
          void runRender(textarea.value)
        }
      })

      // Initial render
      void runRender(textarea.value)

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richMermaid') return false
          currentNode = updatedNode
          const nextCode = String(updatedNode.attrs.code ?? '')
          if (textarea.value !== nextCode && document.activeElement !== textarea) {
            textarea.value = nextCode
            if (viewMode !== 'source') {
              void runRender(nextCode)
            }
          }
          return true
        },
        stopEvent() {
          return true
        },
        ignoreMutation() {
          return true
        },
        destroy() {
          destroyed = true
          if (renderTimer !== null) window.clearTimeout(renderTimer)
          textarea.removeEventListener('input', onInput)
          stopThemeObserve()
        },
      }
    }
  },
})

/**
 * Atomic draw.io diagram node (`<figure class="rich-drawio" data-drawio-...>...</figure>`).
 */
export const RichDrawio = Node.create({
  name: 'richDrawio',
  group: 'block',
  atom: true,
  draggable: true,
  isolating: true,

  addAttributes() {
    return {
      diagramId: { default: '' },
      title: { default: 'draw.io 架构图' },
      src: { default: '' },
      svg: { default: '' },
      pages: { default: 1 },
      pageSvgs: { default: '' },
      pageNames: { default: 'Page-1' },
      pageIds: { default: 'page-1' },
      needsRender: { default: false },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'figure.rich-drawio',
        getAttrs: element => {
          const el = element as HTMLElement
          const src = el.getAttribute('data-drawio-raw-src') || el.getAttribute('data-drawio-src') || ''
          const svg =
            el.getAttribute('data-drawio-raw-svg') ||
            el.getAttribute('data-drawio-svg') ||
            el.querySelector('img')?.getAttribute('src') ||
            ''
          const title =
            el.getAttribute('data-drawio-title') ||
            el.querySelector('figcaption')?.textContent?.trim() ||
            'draw.io 架构图'
          const pages = Math.max(1, Number(el.getAttribute('data-drawio-pages') || 1) || 1)
          const pageSvgs =
            el.getAttribute('data-drawio-raw-page-svgs') ||
            el.getAttribute('data-drawio-page-svgs') ||
            svg
          const pageNames = el.getAttribute('data-drawio-page-names') || 'Page-1'
          const pageIds = el.getAttribute('data-drawio-page-ids') || 'page-1'
          const diagramId = el.getAttribute('data-drawio-id') || ''
          return { diagramId, title, src, svg, pages, pageSvgs, pageNames, pageIds, needsRender: el.getAttribute('data-drawio-needs-render') === '1' }
        },
      },
    ]
  },

  renderHTML({ node }) {
    const diagramId = String(node.attrs.diagramId || '')
    const title = String(node.attrs.title || 'draw.io 架构图')
    const src = String(node.attrs.src || '')
    const svg = String(node.attrs.svg || '')
    const pages = Math.max(1, Number(node.attrs.pages || 1) || 1)
    const pageSvgs = String(node.attrs.pageSvgs || svg)
    const pageNames = String(node.attrs.pageNames || 'Page-1')
    const pageIds = String(node.attrs.pageIds || 'page-1')

    return [
      'figure',
      {
        class: 'rich-drawio',
        'data-drawio-id': diagramId,
        'data-drawio-title': title,
        'data-drawio-src': src,
        'data-drawio-svg': svg,
        'data-drawio-pages': String(pages),
        'data-drawio-page-svgs': pageSvgs,
        'data-drawio-page-names': pageNames,
        'data-drawio-page-ids': pageIds,
        ...(node.attrs.needsRender ? { 'data-drawio-needs-render': '1' } : {}),
      },
      [
        'div',
        { class: 'rich-drawio-canvas' },
        ['img', { src: svg, alt: title, loading: 'lazy' }],
      ],
      ['figcaption', { class: 'rich-drawio-caption' }, title],
    ]
  },

  addNodeView() {
    return ({ node, getPos }) => {
      let currentNode = node

      const dom = document.createElement('figure')
      dom.className = 'rich-drawio rich-drawio-editor-card'
      dom.contentEditable = 'false'

      const header = document.createElement('div')
      header.className = 'rich-drawio-toolbar'

      const titleEl = document.createElement('span')
      titleEl.className = 'rich-drawio-title'

      const rightBox = document.createElement('div')
      rightBox.className = 'rich-drawio-actions'

      const pageBadge = document.createElement('span')
      pageBadge.className = 'rich-drawio-badge'

      const editBtn = document.createElement('button')
      editBtn.type = 'button'
      editBtn.className = 'rich-drawio-btn rich-drawio-edit-btn'
      editBtn.textContent = '编辑图表'
      editBtn.addEventListener('click', e => {
        e.preventDefault()
        e.stopPropagation()
        const pos = typeof getPos === 'function' ? getPos() : -1
        dom.dispatchEvent(
          new CustomEvent('koma-edit-drawio', {
            bubbles: true,
            detail: {
              pos,
              attrs: { ...currentNode.attrs },
            },
          }),
        )
      })

      rightBox.append(pageBadge, editBtn)
      header.append(titleEl, rightBox)

      const canvas = document.createElement('div')
      canvas.className = 'rich-drawio-canvas rich-drawio-editor-preview'
      const img = document.createElement('img')
      img.loading = 'lazy'
      canvas.appendChild(img)

      dom.append(header, canvas)

      const syncDom = () => {
        const title = String(currentNode.attrs.title || 'draw.io 架构图')
        const svg = String(currentNode.attrs.svg || '')
        const pages = Math.max(1, Number(currentNode.attrs.pages || 1) || 1)
        titleEl.textContent = title
        pageBadge.textContent = pages > 1 ? `draw.io · ${pages} 页` : 'draw.io'
        img.src = svg
        img.alt = title
      }
      syncDom()

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richDrawio') return false
          currentNode = updatedNode
          syncDom()
          return true
        },
        stopEvent(event) {
          return event.target instanceof Element && Boolean(event.target.closest('button'))
        },
        ignoreMutation() {
          return true
        },
      }
    }
  },
})
