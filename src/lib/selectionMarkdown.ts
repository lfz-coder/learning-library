/**
 * Serializes a DOM Range from the reader snapshot into clean Markdown / LaTeX.
 * Preserves KaTeX/Math LaTeX source from annotation[encoding="application/x-tex"],
 * inline code, bold, italic, links, and block structure.
 */

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'SECTION', 'ARTICLE', 'BLOCKQUOTE', 'LI',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR', 'DT', 'DD',
])

function extractLatex(el: Element): { tex: string; display: boolean } | null {
  const isDisplay = el.matches('.katex-display, .math.display')
    || !!el.closest('.katex-display, .math.display')
  const annotation = el.querySelector('annotation[encoding="application/x-tex"]')
    ?? el.querySelector('annotation')
  const raw = annotation?.textContent ?? el.getAttribute('data-tex')
  if (!raw || !raw.trim()) return null
  return { tex: raw.trim(), display: isDisplay }
}

function isMathElement(el: Element): boolean {
  return el.matches('.katex-display, .katex, .math, math, mjx-container')
}

function serializeNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent || '').replace(/\u00a0/g, ' ')
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return ''
  const el = node as Element
  const tag = el.tagName.toUpperCase()

  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON' || el.getAttribute('aria-hidden') === 'true') {
    // Allow .katex-mathml / .katex which may contain aria-hidden children, handled below
    if (!isMathElement(el)) return ''
  }

  if (isMathElement(el)) {
    const math = extractLatex(el)
    if (math) {
      return math.display ? `\n$$\n${math.tex}\n$$\n` : `$${math.tex}$`
    }
    return (el.textContent || '').trim()
  }

  if (tag === 'BR') return '\n'

  if (tag === 'IMG') {
    const alt = (el.getAttribute('alt') || '图片').replace(/[\[\]]/g, '')
    const src = el.getAttribute('src') || ''
    return src ? `![${alt}](${src})` : `[${alt}]`
  }

  if (tag === 'PRE') {
    const codeEl = el.querySelector('code')
    const raw = (codeEl ?? el).textContent || ''
    const cls = codeEl?.className || el.className || ''
    const langMatch = cls.match(/language-([a-zA-Z0-9_+-]+)/)
    const lang = langMatch ? langMatch[1] : ''
    return `\n\`\`\`${lang}\n${raw.replace(/\n$/, '')}\n\`\`\`\n`
  }

  if (tag === 'CODE') {
    const text = el.textContent || ''
    if (!text) return ''
    const fence = text.includes('`') ? '``' : '`'
    return `${fence}${text}${fence}`
  }

  const inner = Array.from(el.childNodes).map(serializeNode).join('')

  if (tag === 'STRONG' || tag === 'B') {
    const trimmed = inner.trim()
    return trimmed ? `**${trimmed}**` : ''
  }
  if (tag === 'EM' || tag === 'I') {
    const trimmed = inner.trim()
    return trimmed ? `*${trimmed}*` : ''
  }
  if (tag === 'DEL' || tag === 'S') {
    const trimmed = inner.trim()
    return trimmed ? `~~${trimmed}~~` : ''
  }
  if (tag === 'A') {
    const href = el.getAttribute('href') || ''
    const text = inner.trim()
    if (!text) return ''
    return href && !href.startsWith('javascript:') ? `[${text}](${href})` : text
  }
  if (tag === 'H1' || tag === 'H2' || tag === 'H3' || tag === 'H4' || tag === 'H5' || tag === 'H6') {
    const level = Number(tag.slice(1))
    const text = inner.trim()
    return text ? `\n${'#'.repeat(level)} ${text}\n` : ''
  }
  if (tag === 'LI') {
    const text = inner.trim()
    return text ? `\n- ${text}` : ''
  }
  if (tag === 'BLOCKQUOTE') {
    const text = inner.trim()
    return text ? `\n${formatBlockquote(text)}\n` : ''
  }
  if (BLOCK_TAGS.has(tag)) {
    const text = inner.trim()
    return text ? `\n${text}\n` : ''
  }
  return inner
}

function cleanupMarkdown(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function serializeRangeToMarkdown(range: Range): string {
  if (range.collapsed) return ''

  // If the entire selection is inside a single math element (e.g. KaTeX), extract its LaTeX directly.
  const ancestor = range.commonAncestorContainer
  const ancestorEl = ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as Element) : ancestor.parentElement
  const enclosingMath = ancestorEl?.closest('.katex-display, .katex, .math, math, mjx-container')
  if (enclosingMath) {
    const math = extractLatex(enclosingMath)
    if (math) {
      return math.display ? `$$\n${math.tex}\n$$` : `$${math.tex}$`
    }
  }

  // Clone range contents into a detached container for clean serialization.
  const container = document.createElement('div')
  container.appendChild(range.cloneContents())

  // If the range started or ended inside an inline wrapper (code/strong/em/a), preserve that formatting.
  let result = cleanupMarkdown(Array.from(container.childNodes).map(serializeNode).join(''))
  if (!result) return ''

  if (ancestorEl && !container.querySelector('code, pre, strong, b, em, i, a, .katex, .math')) {
    if (ancestorEl.closest('code') && !ancestorEl.closest('pre')) {
      const fence = result.includes('`') ? '``' : '`'
      result = `${fence}${result}${fence}`
    } else if (ancestorEl.closest('strong, b')) {
      result = `**${result}**`
    } else if (ancestorEl.closest('em, i')) {
      result = `*${result}*`
    } else {
      const link = ancestorEl.closest('a[href]')
      if (link) {
        const href = link.getAttribute('href') || ''
        if (href && !href.startsWith('javascript:')) {
          result = `[${result}](${href})`
        }
      }
    }
  }

  return result
}

export function formatBlockquote(markdown: string): string {
  const cleaned = cleanupMarkdown(markdown)
  if (!cleaned) return ''
  return cleaned
    .split('\n')
    .map(line => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
}
