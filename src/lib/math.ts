import katex from 'katex'
import renderMathInElement from 'katex/contrib/auto-render'
import 'katex/dist/katex.min.css'

export type MathDelim = 'dollar2' | 'bracket' | 'paren' | 'dollar'

const settings = {trust:false, strict:'ignore'} as const
export const delimiters = [
  {left:'$$',right:'$$',display:true,delim:'dollar2' as MathDelim},
  {left:'\\[',right:'\\]',display:true,delim:'bracket' as MathDelim},
  {left:'\\(',right:'\\)',display:false,delim:'paren' as MathDelim},
  {left:'$',right:'$',display:false,delim:'dollar' as MathDelim},
] as const

export function parseMathSource(raw:string) {
  const source = raw.trim()
  for (const delimiter of delimiters) {
    if (source.startsWith(delimiter.left) && source.endsWith(delimiter.right) && source.length > delimiter.left.length + delimiter.right.length) {
      return {
        tex: source.slice(delimiter.left.length, -delimiter.right.length),
        display: delimiter.display,
        delim: delimiter.delim,
      }
    }
  }
  return null
}

export function wrapMathSource(tex:string, display:boolean, delim?:string): string {
  const kind = (delim || (display ? 'bracket' : 'paren')) as MathDelim
  if (kind === 'dollar2') return `$$${tex}$$`
  if (kind === 'bracket') return `\\[${tex}\\]`
  if (kind === 'dollar') return `$${tex}$`
  return `\\(${tex}\\)`
}

export function formulaPreview(tex:string, display:boolean) {
  return katex.renderToString(tex,{...settings,displayMode:display,throwOnError:true})
}

export function typesetNote(root:HTMLElement) {
  renderMathInElement(root,{
    ...settings, throwOnError:false, delimiters,
    ignoredTags:['script','noscript','style','textarea','pre','code','kbd','samp','math','svg'],
    ignoredClasses:['math','katex','katex-display','katex-error','no-math'],
  })
}

export function typesetSnapshot(root:HTMLElement) {
  for(const node of root.querySelectorAll<HTMLElement>('.math')) {
    if(node.closest('code,pre,math,.katex') || node.querySelector('math,.katex')) continue
    const raw=node.textContent?.trim() || ''
    const parsed=parseMathSource(raw)
    const tex=node.dataset.tex || parsed?.tex || raw
    node.dataset.tex=tex
    katex.render(tex,node,{...settings,throwOnError:false,displayMode:node.classList.contains('display') || !!parsed?.display})
  }
  typesetNote(root)
}

const RICH_MATH_SKIP_SELECTOR =
  'code, pre, script, noscript, style, textarea, kbd, samp, math, svg, .rich-math-atom, .katex, .katex-display, .no-math, .fw-hidden-slot'

const BARE_RICH_MATH_RE = /\\\[([\s\S]*?)\\\]|\\\(([\s\S]*?)\\\)|\$\$([\s\S]*?)\$\$/g

export function renderRichMathAtomContent(atom: HTMLElement, tex: string, display: boolean) {
  try {
    katex.render(tex, atom, { ...settings, displayMode: display, throwOnError: true })
    atom.classList.remove('rich-math-error')
    delete atom.dataset.mathError
    atom.setAttribute('title', '点击编辑公式')
  } catch (e) {
    atom.classList.add('rich-math-error')
    atom.dataset.mathError = 'true'
    const msg = e instanceof Error ? e.message.replace(/^KaTeX parse error:\s*/i, '') : '公式语法有误'
    atom.setAttribute('title', `公式语法有误（点击编辑）：${msg}`)
    const fallback = document.createElement('code')
    fallback.className = 'rich-math-fallback'
    fallback.textContent = wrapMathSource(tex, display, atom.dataset.delim)
    atom.replaceChildren(fallback)
  }
}

export function createRichMathAtom(
  tex: string,
  display: boolean,
  options?: { delim?: MathDelim | string; id?: string },
): HTMLSpanElement {
  const atom = document.createElement('span')
  const delim = options?.delim || (display ? 'bracket' : 'paren')
  atom.className = `math ${display ? 'display' : 'inline'} rich-math-atom`
  atom.setAttribute('contenteditable', 'false')
  if (options?.id) atom.id = options.id
  atom.dataset.tex = tex
  atom.dataset.delim = delim
  atom.dataset.mathMode = display ? 'display' : 'inline'
  renderRichMathAtomContent(atom, tex, display)
  return atom
}

export function updateRichMathAtom(atom: HTMLElement, tex: string, display: boolean) {
  const prevDisplay = atom.dataset.mathMode === 'display' || atom.classList.contains('display')
  let delim = atom.dataset.delim || (display ? 'bracket' : 'paren')
  if (prevDisplay !== display) {
    delim = display ? 'bracket' : 'paren'
  }
  atom.classList.add('math', 'rich-math-atom')
  atom.classList.toggle('display', display)
  atom.classList.toggle('inline', !display)
  atom.setAttribute('contenteditable', 'false')
  atom.dataset.tex = tex
  atom.dataset.delim = delim
  atom.dataset.mathMode = display ? 'display' : 'inline'
  renderRichMathAtomContent(atom, tex, display)
}

export function hydrateRichMath(root: HTMLElement) {
  // 1. Hydrate existing .math elements in-place (preserving id and any anchor attributes)
  for (const node of Array.from(root.querySelectorAll<HTMLElement>('.math'))) {
    if (node.closest('code, pre, math, .katex, .rich-math-atom, .fw-hidden-slot')) continue
    let tex = ''
    let display = node.classList.contains('display')
    let delim: string = display ? 'bracket' : 'paren'

    if (node.dataset.tex !== undefined) {
      tex = node.dataset.tex
      display = node.dataset.mathMode === 'display' || node.classList.contains('display')
      delim = node.dataset.delim || (display ? 'bracket' : 'paren')
    } else {
      const ann = node.querySelector('annotation[encoding="application/x-tex"], annotation')
      const raw = ann?.textContent ?? node.textContent ?? ''
      const parsed = parseMathSource(raw)
      tex = parsed ? parsed.tex : raw.trim()
      display = node.classList.contains('display') || !!node.querySelector('.katex-display') || !!parsed?.display
      delim = parsed?.delim || (display ? 'bracket' : 'paren')
    }

    if (!tex.trim()) continue
    node.classList.add('math', 'rich-math-atom')
    node.classList.toggle('display', display)
    node.classList.toggle('inline', !display)
    node.setAttribute('contenteditable', 'false')
    node.dataset.tex = tex
    node.dataset.delim = delim
    node.dataset.mathMode = display ? 'display' : 'inline'
    renderRichMathAtomContent(node, tex, display)
  }

  // 2. Hydrate bare delimited math (\(...\), \[...\], $$...$$) inside text nodes
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const candidates: Text[] = []
  let current = walker.nextNode()
  while (current) {
    const textNode = current as Text
    const val = textNode.nodeValue || ''
    if ((val.includes('\\') || val.includes('$$')) && !textNode.parentElement?.closest(RICH_MATH_SKIP_SELECTOR)) {
      candidates.push(textNode)
    }
    current = walker.nextNode()
  }

  for (const textNode of candidates) {
    const val = textNode.nodeValue || ''
    BARE_RICH_MATH_RE.lastIndex = 0
    let match: RegExpExecArray | null
    let lastIndex = 0
    let hasAtom = false
    const frag = document.createDocumentFragment()

    while ((match = BARE_RICH_MATH_RE.exec(val)) !== null) {
      const isBracket = match[1] !== undefined
      const isParen = match[2] !== undefined
      const tex = match[1] ?? match[2] ?? match[3] ?? ''
      if (!tex.trim()) continue

      if (match.index > lastIndex) {
        frag.appendChild(document.createTextNode(val.slice(lastIndex, match.index)))
      }
      const display = !isParen
      const delim: MathDelim = isBracket ? 'bracket' : isParen ? 'paren' : 'dollar2'
      frag.appendChild(createRichMathAtom(tex, display, { delim }))
      lastIndex = match.index + match[0].length
      hasAtom = true
    }

    if (hasAtom) {
      if (lastIndex < val.length) {
        frag.appendChild(document.createTextNode(val.slice(lastIndex)))
      }
      textNode.parentNode?.replaceChild(frag, textNode)
    }
  }
}

export function serializeRichMath(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const flashed of clone.querySelectorAll('.outline-jump-flash')) {
    flashed.classList.remove('outline-jump-flash')
  }
  for (const atom of Array.from(clone.querySelectorAll<HTMLElement>('.rich-math-atom'))) {
    const tex = atom.dataset.tex ?? ''
    const display = atom.dataset.mathMode === 'display' || atom.classList.contains('display')
    const delim = atom.dataset.delim || (display ? 'bracket' : 'paren')
    const wrapped = wrapMathSource(tex, display, delim)

    atom.removeAttribute('contenteditable')
    atom.removeAttribute('data-tex')
    atom.removeAttribute('data-delim')
    atom.removeAttribute('data-math-mode')
    atom.removeAttribute('data-math-error')
    atom.removeAttribute('title')
    atom.classList.remove('rich-math-atom', 'rich-math-selected', 'rich-math-error')
    atom.classList.add('math', display ? 'display' : 'inline')
    atom.classList.toggle('display', display)
    atom.classList.toggle('inline', !display)
    atom.textContent = wrapped
  }
  return clone.innerHTML
}
