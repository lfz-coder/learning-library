import DOMPurify from 'dompurify'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeAttr(text: string): string {
  return escapeHtml(text).replaceAll('\n', '&#10;').replaceAll('\r', '&#13;')
}

function unescapeAttr(text: string): string {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

function safeDirectiveUrl(raw: string): string {
  const cleaned = unescapeAttr(raw || '').trim()
  const lowered = cleaned.replace(/[\s\x00-\x1f]+/g, '').toLowerCase()
  if (lowered.startsWith('javascript:') || lowered.startsWith('vbscript:') || lowered.startsWith('data:text/html')) {
    return '#'
  }
  return cleaned
}

function parseDrawioDirectiveAttrs(rawAttrs: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s}]+))/g
  let m: RegExpExecArray | null
  while ((m = re.exec(rawAttrs || '')) !== null) {
    attrs[m[1]] = unescapeAttr(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function renderDrawioDirective(rawAttrs: string, innerLines: string[]): string {
  const attrs = parseDrawioDirectiveAttrs(rawAttrs)
  let fallbackTitle = ''
  let fallbackSvg = ''
  for (const line of innerLines) {
    const m = line.match(/!\[([^\]]*)\]\(([^)\s]+)\)/)
    if (m) {
      fallbackTitle = m[1].trim()
      fallbackSvg = m[2].trim()
      break
    }
  }
  const dId = (attrs.id || attrs.diagramId || 'drawio-1').trim()
  const dTitle = (attrs.title || fallbackTitle || 'draw.io 架构图').trim()
  const dSrc = safeDirectiveUrl(attrs.src || '')
  const dSvg = safeDirectiveUrl(attrs.svg || fallbackSvg || '')
  const pageSvgs = (attrs.pageSvgs || '')
    .split(',')
    .map(s => safeDirectiveUrl(s))
    .filter(Boolean)
  if (!pageSvgs.length && dSvg) pageSvgs.push(dSvg)
  const pageNames = (attrs.pageNames || '')
    .split('|')
    .map(s => s.trim())
    .filter(Boolean)
  const pageIds = (attrs.pageIds || '')
    .split('|')
    .map(s => s.trim())
    .filter(Boolean)
  const parsedPages = Number(attrs.pages || pageSvgs.length || 1)
  const pages = Math.max(1, Number.isSafeInteger(parsedPages) && parsedPages <= 1000 ? parsedPages : 1, pageSvgs.length)
  while (pageNames.length < pages) pageNames.push(`Page-${pageNames.length + 1}`)
  while (pageIds.length < pages) pageIds.push(`page-${pageIds.length + 1}`)
  const needsRender = /^(?:1|true|yes)$/i.test((attrs.needsRender || '').trim())

  const figAttrs = [
    `class="rich-drawio"`,
    `data-drawio-id="${escapeAttr(dId)}"`,
    `data-drawio-title="${escapeAttr(dTitle)}"`,
    `data-drawio-src="${escapeAttr(dSrc)}"`,
    `data-drawio-svg="${escapeAttr(dSvg)}"`,
    `data-drawio-pages="${pages}"`,
    `data-drawio-page-svgs="${escapeAttr(pageSvgs.join(','))}"`,
    `data-drawio-page-names="${escapeAttr(pageNames.join('|'))}"`,
    `data-drawio-page-ids="${escapeAttr(pageIds.join('|'))}"`,
  ]
  if (needsRender) figAttrs.push(`data-drawio-needs-render="1"`)
  return (
    `<figure ${figAttrs.join(' ')}>` +
    `<div class="rich-drawio-canvas">` +
    `<img src="${escapeAttr(dSvg)}" alt="${escapeAttr(dTitle)}" loading="lazy" />` +
    `</div>` +
    `<figcaption class="rich-drawio-caption">${escapeHtml(dTitle)}</figcaption>` +
    `</figure>`
  )
}

/**
 * Compiles lightweight Markdown into clean semantic HTML while keeping
 * LaTeX math spans ($$...$$, \[...\], \(...\), $...$) verbatim for KaTeX.
 */
export function renderMarkdownToHtml(source: string): string {
  const normalized = source.replace(/\r\n?/g, '\n')
  const mathTokens: string[] = []
  const stashMath = (raw: string) => {
    const idx = mathTokens.length
    mathTokens.push(raw)
    return `\uE000MATH${idx}\uE001`
  }

  // Extract fenced code blocks using a safe line-by-line parser (supports ```, ~~~, and accidental Chinese IME 、、、 / ｀｀｀ fences).
  const codeBlocks: string[] = []
  const rawLines = normalized.split('\n')
  const processedLines: string[] = []
  const openFenceRe = /^[ \t]*(```|~~~|、、、|｀｀｀)[ \t]*([a-zA-Z0-9_+-]*)[ \t]*$/
  const closeFenceRe = /^[ \t]*(```|~~~|、、、|｀｀｀)[ \t]*$/
  const drawioSingleRe = /^[ \t]*:::drawio\{([^}]*)\}:::[ \t]*$/
  const drawioOpenRe = /^[ \t]*:::drawio\{([^}]*)\}[ \t]*$/
  const drawioCloseRe = /^[ \t]*:::[ \t]*$/
  let li = 0
  while (li < rawLines.length) {
    const singleDrawio = rawLines[li].match(drawioSingleRe)
    if (singleDrawio) {
      const idx = codeBlocks.length
      codeBlocks.push(renderDrawioDirective(singleDrawio[1], []))
      processedLines.push(`\uE000CODE${idx}\uE001`)
      li++
      continue
    }
    const openDrawio = rawLines[li].match(drawioOpenRe)
    if (openDrawio) {
      const attrStr = openDrawio[1]
      const innerLines: string[] = []
      li++
      while (li < rawLines.length && !drawioCloseRe.test(rawLines[li])) {
        innerLines.push(rawLines[li])
        li++
      }
      if (li < rawLines.length && drawioCloseRe.test(rawLines[li])) {
        li++
      }
      const idx = codeBlocks.length
      codeBlocks.push(renderDrawioDirective(attrStr, innerLines))
      processedLines.push(`\uE000CODE${idx}\uE001`)
      continue
    }
    const openMatch = rawLines[li].match(openFenceRe)
    if (openMatch) {
      const lang = (openMatch[2] || '').trim().toLowerCase()
      const bodyLines: string[] = []
      li++
      while (li < rawLines.length && !closeFenceRe.test(rawLines[li])) {
        bodyLines.push(rawLines[li])
        li++
      }
      if (li < rawLines.length && closeFenceRe.test(rawLines[li])) {
        li++ // consume closing fence
      }
      const idx = codeBlocks.length
      const rawCode = bodyLines.join('\n')
      if (lang === 'mermaid') {
        codeBlocks.push(
          `<div class="rich-mermaid" data-mermaid="${escapeAttr(rawCode.trim())}"><pre class="rich-mermaid-source"><code class="language-mermaid">${escapeHtml(rawCode)}</code></pre></div>`,
        )
      } else {
        const cls = lang ? ` class="language-${escapeAttr(lang)}"` : ''
        const dataLang = lang ? ` data-lang="${escapeAttr(lang)}"` : ''
        codeBlocks.push(
          `<div class="code-copy-outer-scaffold"${dataLang}><button type="button" class="code-copy-button" aria-label="复制代码"></button><pre${dataLang}><code${cls}>${escapeHtml(rawCode)}</code></pre></div>`,
        )
      }
      processedLines.push(`\uE000CODE${idx}\uE001`)
    } else {
      processedLines.push(rawLines[li])
      li++
    }
  }
  const withCodePlaceholders = processedLines.join('\n')

  // Protect inline code spans before math extraction so `$a + $b`, `$HOME`,
  // and `\(x\)` inside backticks stay literal and cannot be consumed as math.
  const inlineCodeTokens: string[] = []
  const withInlineCodePlaceholders = withCodePlaceholders
    .split(/(\uE000CODE\d+\uE001)/g)
    .map(segment => {
      if (/^\uE000CODE\d+\uE001$/.test(segment)) return segment
      return segment.replace(/``([^`\n]+?)``|`([^`\n]+)`/g, (_m, dbl: string | undefined, single: string | undefined) => {
        const idx = inlineCodeTokens.length
        inlineCodeTokens.push(`<code>${escapeHtml(dbl ?? single ?? '')}</code>`)
        return `\uE000ICODE${idx}\uE001`
      })
    })
    .join('')

  // Protect math across the complete non-code source, not one line at a time. A
  // pasted \( ... \) formula commonly contains line breaks; protecting each
  // line separately leaves the delimiters to Markdown escaping and KaTeX never
  // sees them. Multiline inline formulas are rendered as display math, which is
  // the only unambiguous representation once they span paragraphs.
  const protectMath = (text: string): string => {
    let out = text
    out = out.replace(/\$\$[\s\S]+?\$\$/g, m => stashMath(m))
    out = out.replace(/\\\[[\s\S]+?\\\]/g, m => stashMath(m))
    out = out.replace(/\\\([\s\S]+?\\\)/g, m => {
      return m.includes('\n') ? stashMath(`$$${m.slice(2, -2)}$$`) : stashMath(m)
    })
    out = out.replace(/(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$/g, m => stashMath(m))
    return out
  }

  // Run this before splitting into Markdown lines so \( ... \), \[ ... \]
  // and $$ ... $$ can span newlines. Both fenced and inline code spans have
  // already become opaque placeholders and therefore cannot be consumed by
  // these expressions.
  const protectedMarkdown = withInlineCodePlaceholders
    .split(/(\uE000(?:CODE|ICODE)\d+\uE001)/g)
    .map(segment => /^\uE000(?:CODE|ICODE)\d+\uE001$/.test(segment) ? segment : protectMath(segment))
    .join('')

  const formatInline = (raw: string): string => {
    let text = escapeHtml(raw)
    // Images & links
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)(?:\{#([\p{L}\p{N}_.:-]+)\})?/gu,
      (_m, alt: string, url: string, id?: string) => `<img src="${url}" alt="${alt}"${id ? ` id="${id}"` : ''} />`)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => `<a href="${url}" target="_blank" rel="noopener">${label}</a>`)
    // Bold / Italic / Strikethrough (require boundary for __bold__ so Python __init__ is preserved)
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    text = text.replace(/(^|\s)__([^_\n]+)__(?=\s|$|[.,!?;:。，！？；：])/g, '$1<strong>$2</strong>')
    text = text.replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    text = text.replace(/(^|\s)_([^_\n]+)_(?=\s|$|[.,!?;:。，！？；：])/g, '$1<em>$2</em>')
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>')
    // Allow safe inline <sup> / <sub> tags (e.g. from PDF superscript/subscript restoration)
    text = text.replace(/&lt;(sup|sub)&gt;([^<>\n]{1,40})&lt;\/\1&gt;/g, '<$1>$2</$1>')
    // Allow safe attribute-less <br> / <br/> / <br /> line breaks (e.g. inside Markdown table cells)
    text = text.replace(/&lt;br\s*\/?&gt;/gi, '<br />')
    // Restore inline code and math (math is HTML-escaped except delimiters so KaTeX reads `<`/`>` safely).
    text = text.replace(/\uE000ICODE(\d+)\uE001/g, (_m, i: string) => inlineCodeTokens[Number(i)] ?? '')
    text = text.replace(/\uE000MATH(\d+)\uE001/g, (_m, i: string) => escapeHtml(mathTokens[Number(i)] ?? ''))
    return text
  }

  const CALLOUT_ALIASES: Record<string, string> = {
    theorem: 'theorem',
    lemma: 'theorem',
    proposition: 'theorem',
    corollary: 'theorem',
    definition: 'theorem',
    proof: 'proof',
    tip: 'tip',
    hint: 'tip',
    example: 'tip',
    note: 'note',
    info: 'note',
    important: 'note',
    abstract: 'note',
    warning: 'warning',
    caution: 'warning',
    danger: 'warning',
    attention: 'warning',
  }

  const parseBlocks = (blockLines: string[]): string[] => {
    const blocks: string[] = []
    let i = 0

    while (i < blockLines.length) {
      const line = blockLines[i]
      if (!line.trim()) {
        i++
        continue
      }

      const codeMatch = line.trim().match(/^\uE000CODE(\d+)\uE001$/)
      if (codeMatch) {
        blocks.push(codeBlocks[Number(codeMatch[1])] ?? '')
        i++
        continue
      }

      // Collapsible <details> ... </details> block
      const detailsOpen = line.match(/^\s*<details(\b[^>]*)?>\s*$/i)
      if (detailsOpen) {
        const isOpen = /\bopen\b/i.test(detailsOpen[1] || '')
        i++
        let summaryText = '展开详情'
        const innerLines: string[] = []
        let depth = 1
        while (i < blockLines.length) {
          const cur = blockLines[i]
          if (/^\s*<details\b[^>]*>\s*$/i.test(cur)) {
            depth++
            innerLines.push(cur)
            i++
            continue
          }
          if (/^\s*<\/details>\s*$/i.test(cur)) {
            depth--
            i++
            if (depth === 0) break
            innerLines.push(cur)
            continue
          }
          if (depth === 1 && innerLines.length === 0) {
            const sumMatch = cur.match(/^\s*<summary\b[^>]*>(.*?)<\/summary>\s*$/i)
            if (sumMatch) {
              summaryText = sumMatch[1].trim() || '展开详情'
              i++
              continue
            }
          }
          innerLines.push(cur)
          i++
        }
        const innerHtml = parseBlocks(innerLines).join('\n') || '<p></p>'
        const openAttr = isOpen ? ' open="open"' : ''
        blocks.push(
          `<details class="rich-details"${openAttr}><summary class="rich-details-summary">${formatInline(summaryText)}</summary><div class="rich-details-body">${innerHtml}</div></details>`,
        )
        continue
      }

      // Horizontal rule
      if (/^\s*(?:---|\*\*\*|___)\s*$/.test(line)) {
        blocks.push('<hr />')
        i++
        continue
      }

      // Heading (# .. ####)
      const heading = line.match(/^(#{1,4})\s+(.+)$/)
      if (heading) {
        const level = Math.min(4, Math.max(2, heading[1].length === 1 ? 2 : heading[1].length))
        const title = heading[2].trim()
        const anchor = title.match(/\s+\{#([\p{L}\p{N}_.:-]+)\}$/u)
        const attr = anchor ? ` id="${anchor[1]}"` : ''
        blocks.push(`<h${level}${attr}>${formatInline(title.slice(0, anchor?.index))}</h${level}>`)
        i++
        continue
      }

      // GFM Pipe Table (header row + separator row like | --- | :---: | ---: |)
      if (
        line.includes('|') &&
        i + 1 < blockLines.length &&
        /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(blockLines[i + 1])
      ) {
        const splitCells = (row: string) =>
          row
            .trim()
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split(/(?<!\\)\|/)
            .map(c => c.replace(/\\\|/g, '|').trim())
        const headers = splitCells(line)
        const aligns = splitCells(blockLines[i + 1]).map(sep => {
          const left = sep.startsWith(':')
          const right = sep.endsWith(':')
          if (left && right) return ' style="text-align:center"'
          if (right) return ' style="text-align:right"'
          return ''
        })
        i += 2
        const bodyRows: string[][] = []
        while (i < blockLines.length && blockLines[i].trim() && blockLines[i].includes('|')) {
          bodyRows.push(splitCells(blockLines[i]))
          i++
        }
        const thead = `<thead><tr>${headers.map((h, idx) => `<th${aligns[idx] ?? ''}>${formatInline(h)}</th>`).join('')}</tr></thead>`
        const tbody = bodyRows.length
          ? `<tbody>${bodyRows
              .map(r => `<tr>${headers.map((_, idx) => `<td${aligns[idx] ?? ''}>${formatInline(r[idx] ?? '')}</td>`).join('')}</tr>`)
              .join('')}</tbody>`
          : ''
        blocks.push(`<table>${thead}${tbody}</table>`)
        continue
      }

      // Blockquote or GitHub/Obsidian Callout (> [!theorem|proof|tip|note|warning])
      if (/^\s*>\s?/.test(line)) {
        const quoteLines: string[] = []
        while (i < blockLines.length && /^\s*>\s?/.test(blockLines[i])) {
          quoteLines.push(blockLines[i].replace(/^\s*>\s?/, ''))
          i++
        }
        const calloutMatch = quoteLines[0]?.match(/^\s*\[!([a-zA-Z]+)\]\s*(.*)$/)
        const calloutType = calloutMatch ? CALLOUT_ALIASES[calloutMatch[1].toLowerCase()] : undefined
        if (calloutMatch && calloutType) {
          const titleTail = calloutMatch[2].trim()
          const innerBlocks = parseBlocks(quoteLines.slice(1))
          const parts: string[] = []
          if (titleTail) parts.push(`<p><strong>${formatInline(titleTail)}</strong></p>`)
          if (innerBlocks.length) parts.push(...innerBlocks)
          if (!parts.length) parts.push('<p></p>')
          blocks.push(`<div class="rich-callout" data-callout="${calloutType}">${parts.join('\n')}</div>`)
        } else {
          blocks.push(`<blockquote><p>${quoteLines.map(formatInline).join('<br />')}</p></blockquote>`)
        }
        continue
      }

      // Unordered & Ordered lists (supports continuation lines, nested indented lists, and <ol start="N">)
      const ulMatch = line.match(/^([ \t]*)[-*+]\s+(.*)$/)
      const olMatch = line.match(/^([ \t]*)(\d+)\.\s+(.*)$/)
      if (ulMatch || olMatch) {
        const parseList = (minIndent: number, ordered: boolean): string => {
          const items: string[] = []
          let startNum = 1
          let isFirst = true
          while (i < blockLines.length) {
            const cur = blockLines[i]
            const m = ordered
              ? cur.match(/^([ \t]*)(\d+)\.\s+(.*)$/)
              : cur.match(/^([ \t]*)[-*+]\s+(.*)$/)
            if (!m) break
            const indent = m[1].replace(/\t/g, '  ').length
            if (indent < minIndent) break
            if (indent > minIndent) {
              // Nested sub-list belonging to previous item
              const subHtml = parseList(indent, ordered)
              if (items.length) {
                items[items.length - 1] = items[items.length - 1].replace(/<\/li>$/, `${subHtml}</li>`)
              }
              continue
            }
            if (ordered && isFirst) {
              startNum = Math.max(1, Number(m[2]))
            }
            isFirst = false
            const textPart = ordered ? m[3] : m[2]
            const itemLines = [formatInline(textPart)]
            i++

            // Consume continuation lines and indented nested sub-lists belonging to this list item
            while (i < blockLines.length) {
              const next = blockLines[i]
              if (!next.trim()) break
              if (/^\uE000CODE\d+\uE001$/.test(next.trim())) break
              if (/^\s*<details(\b[^>]*)?>\s*$/i.test(next)) break
              if (/^(#{1,4})\s+.+$/.test(next) || /^\s*(?:---|\*\*\*|___)\s*$/.test(next) || /^\s*>\s?/.test(next)) break

              const nextUl = next.match(/^([ \t]*)[-*+]\s+(.*)$/)
              const nextOl = next.match(/^([ \t]*)(\d+)\.\s+(.*)$/)
              if (nextUl || nextOl) {
                const nextIndent = (nextUl ? nextUl[1] : nextOl![1]).replace(/\t/g, '  ').length
                if (nextIndent > indent) {
                  const nestedHtml = parseList(nextIndent, !!nextOl)
                  itemLines.push(nestedHtml)
                  continue
                }
                break
              }
              itemLines.push(`<br />${formatInline(next.trim())}`)
              i++
            }

            items.push(`<li>${itemLines.join('')}</li>`)
          }
          if (ordered) {
            const startAttr = startNum > 1 ? ` start="${startNum}"` : ''
            return `<ol${startAttr}>${items.join('')}</ol>`
          }
          return `<ul>${items.join('')}</ul>`
        }

        const baseIndent = (ulMatch ? ulMatch[1] : olMatch![1]).replace(/\t/g, '  ').length
        blocks.push(parseList(baseIndent, !!olMatch))
        continue
      }

      // Display math block spanning multiple lines
      if (/^\s*(\$\$|\\\[)/.test(line)) {
        const closer = line.trim().startsWith('$$') ? '$$' : '\\]'
        const mathLines = [line]
        const singleLine =
          (closer === '$$' && line.trim().length > 2 && line.trim().endsWith('$$')) ||
          (closer === '\\]' && line.includes('\\]'))
        i++
        if (!singleLine) {
          while (i < blockLines.length) {
            mathLines.push(blockLines[i])
            if (blockLines[i].includes(closer)) {
              i++
              break
            }
            i++
          }
        }
        blocks.push(`<p>${escapeHtml(mathLines.join('\n'))}</p>`)
        continue
      }

      // Standalone HTML <video> or <audio> media block
      if (/^\s*<(video|audio)\b[^>]*>[\s\S]*<\/\1>\s*$/i.test(line)) {
        blocks.push(line.trim())
        i++
        continue
      }

      // Paragraph (collect until blank line or block starter)
      const para: string[] = []
      while (
        i < blockLines.length &&
        blockLines[i].trim() &&
        !/^\uE000CODE\d+\uE001$/.test(blockLines[i].trim()) &&
        !/^\s*<details(\b[^>]*)?>\s*$/i.test(blockLines[i]) &&
        !/^(#{1,4})\s+.+$/.test(blockLines[i]) &&
        !/^\s*>\s?/.test(blockLines[i]) &&
        !/^\s*[-*+]\s+/.test(blockLines[i]) &&
        !/^\s*\d+\.\s+/.test(blockLines[i]) &&
        !/^\s*(?:---|\*\*\*|___)\s*$/.test(blockLines[i])
      ) {
        para.push(formatInline(blockLines[i]))
        i++
      }
      if (!para.length && i < blockLines.length) {
        para.push(formatInline(blockLines[i]))
        i++
      }
      blocks.push(`<p>${para.join('<br />')}</p>`)
    }
    return blocks
  }

  const blocks = parseBlocks(protectedMarkdown.split('\n'))

  return DOMPurify.sanitize(blocks.join('\n'), {
    FORBID_TAGS: ['form', 'style', 'iframe', 'object', 'embed', 'base', 'link', 'meta'],
    ADD_TAGS: ['details', 'summary', 'mark', 'u', 's', 'video', 'audio', 'source'],
    ADD_ATTR: ['open', 'target', 'rel', 'style', 'controls', 'muted', 'playsinline', 'preload', 'poster', 'type'],
    ALLOW_DATA_ATTR: true,
  })
}

export function wrapMarkdownSnapshot(source: string): string {
  const rendered = renderMarkdownToHtml(source)
  return `<div class="personal-markdown" data-markdown="${escapeAttr(source)}">${rendered}</div>`
}

export function extractMarkdownSource(html: string): { mode: 'markdown' | 'rich'; content: string } {
  if (!html.trim()) return { mode: 'markdown', content: '' }
  const wrapper = document.createElement('div')
  wrapper.innerHTML = html
  const first = wrapper.firstElementChild
  if (wrapper.children.length === 1 && first instanceof HTMLElement) {
    if (first.classList.contains('personal-markdown') && first.hasAttribute('data-markdown')) {
      return { mode: 'markdown', content: first.getAttribute('data-markdown') ?? '' }
    }
    if (first.classList.contains('personal-text')) {
      return { mode: 'markdown', content: first.textContent ?? '' }
    }
  }
  return { mode: 'rich', content: html }
}

/**
 * Returns true if the HTML contains rich layout widgets (tabs, callouts, custom grids, figures)
 * that cannot be 100% represented in plain Markdown.
 */
export function hasComplexRichHtml(html: string): boolean {
  if (!html.trim()) return false
  const root = document.createElement('div')
  root.innerHTML = html
  return !!root.querySelector('.panel-tabset, .d2l-hero, .d2l-parts, .callout, .admonition, .cell-output, figure, table')
}

/**
 * Converts rich chapter HTML into clean, structured Markdown while preserving headings,
 * formatting, links, images, lists, blockquotes, fenced code blocks, tables, and LaTeX math.
 */
export function htmlToMarkdown(html: string): string {
  if (!html.trim()) return ''
  const extracted = extractMarkdownSource(html)
  if (extracted.mode === 'markdown') return extracted.content

  const root = document.createElement('div')
  root.innerHTML = html

  const extractTex = (el: Element): string | null => {
    const dataTex = el.getAttribute('data-tex')
    if (dataTex) return dataTex.trim()
    const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation')
    if (ann?.textContent) return ann.textContent.trim()
    return null
  }

  const stripMathDelimiters = (raw: string): string => {
    const s = raw.trim()
    for (const [l, r] of [
      ['$$', '$$'],
      ['\\[', '\\]'],
      ['\\(', '\\)'],
      ['$', '$'],
    ] as const) {
      if (s.startsWith(l) && s.endsWith(r) && s.length > l.length + r.length) {
        return s.slice(l.length, -r.length).trim()
      }
    }
    return s
  }

  const inlineChildren = (parent: Node): string => {
    let out = ''
    for (const child of parent.childNodes) out += renderInline(child)
    return out
  }

  const renderInline = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      return (node.textContent ?? '').replace(/\s+/g, ' ')
    }
    if (!(node instanceof Element)) return ''
    const tag = node.tagName.toLowerCase()

    if (tag === 'button' && node.classList.contains('code-copy-button')) return ''
    if (node.matches('.katex-display, .math.display')) {
      const tex = stripMathDelimiters(extractTex(node) ?? node.textContent ?? '')
      return tex ? `\n\n$$\n${tex}\n$$\n\n` : ''
    }
    if (node.matches('.katex, .math, math')) {
      const tex = extractTex(node) ?? node.textContent?.trim() ?? ''
      if (!tex) return ''
      if (/^(\$\$|\\\[|\\\(|[$])/.test(tex)) return tex
      return `$${tex}$`
    }
    if (tag === 'br') return '\n'
    if (tag === 'code') {
      const text = node.textContent ?? ''
      return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``
    }
    if (tag === 'strong' || tag === 'b') {
      const inner = inlineChildren(node).trim()
      return inner ? `**${inner}**` : ''
    }
    if (tag === 'em' || tag === 'i') {
      const inner = inlineChildren(node).trim()
      return inner ? `*${inner}*` : ''
    }
    if (tag === 'del' || tag === 's') {
      const inner = inlineChildren(node).trim()
      return inner ? `~~${inner}~~` : ''
    }
    if (tag === 'a') {
      const href = node.getAttribute('href')?.trim() || ''
      const text = inlineChildren(node).trim() || href
      return href ? `[${text}](${href})` : text
    }
    if (tag === 'img') {
      const src = node.getAttribute('src')?.trim() || ''
      const alt = (node.getAttribute('alt') ?? '').trim()
      return src ? `![${alt}](${src})` : ''
    }
    return inlineChildren(node)
  }

  const renderList = (listEl: Element, ordered: boolean, indent = 0): string => {
    const lines: string[] = []
    let idx = 1
    const pad = '  '.repeat(indent)
    for (const child of Array.from(listEl.children)) {
      if (child.tagName.toLowerCase() !== 'li') continue
      const marker = ordered ? `${idx++}. ` : '- '
      const nested: string[] = []
      let itemInline = ''
      for (const n of Array.from(child.childNodes)) {
        if (n instanceof Element && (n.tagName.toLowerCase() === 'ul' || n.tagName.toLowerCase() === 'ol')) {
          nested.push(renderList(n, n.tagName.toLowerCase() === 'ol', indent + 1))
        } else if (n instanceof Element && n.tagName.toLowerCase() === 'p') {
          itemInline += (itemInline ? ' ' : '') + inlineChildren(n).trim()
        } else {
          itemInline += renderInline(n)
        }
      }
      lines.push(`${pad}${marker}${itemInline.trim()}`)
      for (const sub of nested) {
        if (sub) lines.push(sub)
      }
    }
    return lines.join('\n')
  }

  const renderTable = (table: Element): string => {
    const rows = Array.from(table.querySelectorAll('tr'))
      .map(tr =>
        Array.from(tr.children)
          .filter(cell => {
            const tag = cell.tagName.toLowerCase()
            return tag === 'th' || tag === 'td'
          })
          .map(cell =>
            inlineChildren(cell)
              .trim()
              .replace(/[ \t]*\n[ \t]*/g, '<br>')
              .replace(/[ \t]+/g, ' ')
              .replace(/\|/g, '\\|'),
          ),
      )
      .filter(r => r.length > 0)
    if (!rows.length) return ''
    const cols = Math.max(...rows.map(r => r.length))
    const padRow = (r: string[]) => `| ${Array.from({ length: cols }, (_, i) => r[i] ?? '').join(' | ')} |`
    const head = padRow(rows[0])
    const sep = `| ${Array.from({ length: cols }, () => '---').join(' | ')} |`
    const body = rows.slice(1).map(padRow)
    return [head, sep, ...body].join('\n')
  }

  const renderBlock = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? '').trim()
      return text ? text : ''
    }
    if (!(node instanceof Element)) return ''
    const tag = node.tagName.toLowerCase()

    if (tag === 'button' && node.classList.contains('code-copy-button')) return ''
    if (node.matches('.katex-display, .math.display')) {
      const tex = stripMathDelimiters(extractTex(node) ?? node.textContent ?? '')
      return tex ? `$$\n${tex}\n$$` : ''
    }
    if (/^h[1-6]$/.test(tag)) {
      const level = Math.min(4, Math.max(1, Number(tag[1])))
      const text = inlineChildren(node).trim()
      return text ? `${'#'.repeat(level)} ${text}` : ''
    }
    if (tag === 'hr') return '---'
    if (node.classList.contains('rich-mermaid')) {
      const src = (node.getAttribute('data-mermaid') || node.querySelector('code')?.textContent || '').trim()
      return src ? `\`\`\`mermaid\n${src}\n\`\`\`` : ''
    }
    if (node.classList.contains('rich-callout') || (node.classList.contains('callout') && node.hasAttribute('data-callout'))) {
      const kind = (node.getAttribute('data-callout') || 'note').trim().toLowerCase()
      const inner = renderBlocks(node)
      const quoted = inner
        ? inner
            .split('\n')
            .map(l => (l.trim() ? `> ${l}` : '>'))
            .join('\n')
        : '>'
      return `> [!${kind}]\n${quoted}`
    }
    if (tag === 'details') {
      const summaryEl = node.querySelector(':scope > summary')
      const summaryText = summaryEl ? inlineChildren(summaryEl).trim() : '展开详情'
      const bodyEl = node.querySelector(':scope > .rich-details-body')
      const bodyMd = bodyEl
        ? renderBlocks(bodyEl)
        : Array.from(node.childNodes)
            .filter(child => child !== summaryEl)
            .map(renderBlock)
            .filter(Boolean)
            .join('\n\n')
      const openAttr = node.hasAttribute('open') ? ' open' : ''
      return `<details${openAttr}>\n<summary>${summaryText}</summary>\n\n${bodyMd}\n\n</details>`
    }
    if (tag === 'pre' || node.classList.contains('code-copy-outer-scaffold')) {
      const pre = tag === 'pre' ? node : node.querySelector('pre')
      if (!pre) return ''
      const codeEl = pre.querySelector('code')
      const ignoredClasses = new Set([
        'sourcecode',
        'code-with-copy',
        'hljs',
        'numbersource',
        'cell-code',
        'highlight',
        'codehilite',
        'code-copy-outer-scaffold',
      ])
      const detectLang = (...els: Array<Element | null | undefined>): string => {
        for (const el of els) {
          if (!el) continue
          const dl = el.getAttribute('data-lang')?.trim()
          if (dl) return dl.toLowerCase()
          const clsList = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean)
          for (const cls of clsList) {
            const m = cls.match(/^(?:language|lang)-([a-z0-9_+-]+)$/i)
            if (m) return m[1].toLowerCase()
          }
          for (const cls of clsList) {
            const lower = cls.toLowerCase()
            if (!ignoredClasses.has(lower) && /^[a-z][a-z0-9_+-]{0,15}$/.test(lower)) {
              return lower
            }
          }
        }
        return ''
      }
      const lang = detectLang(codeEl, pre, node)
      const text = (codeEl?.textContent ?? pre.textContent ?? '').replace(/\n$/, '')
      return `\`\`\`${lang}\n${text}\n\`\`\``
    }
    if (tag === 'blockquote') {
      const inner = renderBlocks(node)
      return inner
        ? inner
            .split('\n')
            .map(l => (l.trim() ? `> ${l}` : '>'))
            .join('\n')
        : ''
    }
    if (tag === 'ul') return renderList(node, false)
    if (tag === 'ol') return renderList(node, true)
    if (tag === 'table') return renderTable(node)
    if (tag === 'figure') {
      if (node.classList.contains('rich-drawio')) {
        const dId = (node.getAttribute('data-drawio-id') || '').trim()
        const dTitle = (
          node.getAttribute('data-drawio-title') ||
          node.querySelector('figcaption')?.textContent ||
          '架构图'
        )
          .trim()
          .replace(/"/g, "'")
        const dSrc = (node.getAttribute('data-drawio-raw-src') || node.getAttribute('data-drawio-src') || '').trim()
        const dSvg = (
          node.getAttribute('data-drawio-raw-svg') ||
          node.getAttribute('data-drawio-svg') ||
          node.querySelector('img')?.getAttribute('src') ||
          ''
        ).trim()
        const dPages = (node.getAttribute('data-drawio-pages') || '1').trim() || '1'
        const dPageSvgs = (
          node.getAttribute('data-drawio-raw-page-svgs') ||
          node.getAttribute('data-drawio-page-svgs') ||
          ''
        ).trim()
        const dPageNames = (node.getAttribute('data-drawio-page-names') || '').trim().replace(/"/g, "'")
        const dPageIds = (node.getAttribute('data-drawio-page-ids') || '').trim().replace(/"/g, "'")
        const dNeedsRender = (node.getAttribute('data-drawio-needs-render') || '').trim() === '1'
        const attrsParts: string[] = []
        if (dId) attrsParts.push(`id="${dId}"`)
        attrsParts.push(`title="${dTitle}"`)
        if (dSrc) attrsParts.push(`src="${dSrc}"`)
        if (dSvg) attrsParts.push(`svg="${dSvg}"`)
        if (dPages && dPages !== '1') attrsParts.push(`pages="${dPages}"`)
        if (dPageSvgs) attrsParts.push(`pageSvgs="${dPageSvgs}"`)
        if (dPageNames) attrsParts.push(`pageNames="${dPageNames}"`)
        if (dPageIds) attrsParts.push(`pageIds="${dPageIds}"`)
        if (dNeedsRender) attrsParts.push(`needsRender="1"`)
        const fallbackImg = dSvg ? `![${dTitle}](${dSvg})` : ''
        return dSrc || dSvg ? `:::drawio{${attrsParts.join(' ')}}\n${fallbackImg}\n:::` : ''
      }
      const parts: string[] = []
      const img = node.querySelector('img')
      if (img) parts.push(renderInline(img))
      const cap = node.querySelector('figcaption')
      if (cap) {
        const capText = inlineChildren(cap).trim()
        if (capText) parts.push(`*${capText}*`)
      }
      return parts.join('\n\n')
    }
    if (tag === 'p') {
      return inlineChildren(node).trim()
    }
    if (['div', 'section', 'article', 'main', 'header', 'footer', 'aside'].includes(tag)) {
      return renderBlocks(node)
    }
    return inlineChildren(node).trim()
  }

  const renderBlocks = (container: Element): string => {
    const blocks: string[] = []
    let inlineBuf = ''
    const flushInline = () => {
      const trimmed = inlineBuf.trim()
      if (trimmed) blocks.push(trimmed)
      inlineBuf = ''
    }
    for (const child of Array.from(container.childNodes)) {
      if (
        child.nodeType === Node.TEXT_NODE ||
        (child instanceof Element &&
          ['a', 'span', 'strong', 'b', 'em', 'i', 'code', 'del', 's', 'img', 'br', 'sub', 'sup', 'math'].includes(
            child.tagName.toLowerCase(),
          ) &&
          !child.matches('.katex-display, .math.display'))
      ) {
        inlineBuf += renderInline(child)
      } else {
        flushInline()
        const b = renderBlock(child)
        if (b.trim()) blocks.push(b.trim())
      }
    }
    flushInline()
    return blocks.join('\n\n')
  }

  return renderBlocks(root).replace(/\n{3,}/g, '\n\n').trim()
}
