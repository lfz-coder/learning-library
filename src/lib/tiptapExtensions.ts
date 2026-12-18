import { Extension, Node, mergeAttributes } from '@tiptap/vue-3'
import Image from '@tiptap/extension-image'
import DOMPurify from 'dompurify'
import { RICH_SANITIZE_OPTIONS } from './catalog'
import { detectCodeLanguage, extractPreText } from './codeHighlight'
import {
  type MathDelim,
  parseMathSource,
  renderRichMathAtomContent,
  wrapMathSource,
} from './math'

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
  'code, pre, script, noscript, style, textarea, kbd, samp, math, svg, .math, .katex, .katex-display, .no-math, .fw-hidden-slot'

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
    const lang = detectCodeLanguage(pre.querySelector('code'), pre)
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

      const video = document.createElement('video')
      video.controls = true
      video.preload = 'metadata'
      if (node.attrs.src) video.src = String(node.attrs.src)
      if (node.attrs.poster) video.poster = String(node.attrs.poster)
      if (node.attrs.title) video.title = String(node.attrs.title)

      wrap.append(head, video)

      return {
        dom: wrap,
        update(updatedNode) {
          if (updatedNode.type.name !== 'richVideo') return false
          video.src = String(updatedNode.attrs.src || '')
          if (updatedNode.attrs.poster) video.poster = String(updatedNode.attrs.poster)
          else video.removeAttribute('poster')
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

/**
 * Lossless wrappers for multi-framework scoped editing slots.
 */
export const FrameworkEditSlot = Node.create({
  name: 'frameworkEditSlot',
  group: 'block',
  content: 'block+',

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
