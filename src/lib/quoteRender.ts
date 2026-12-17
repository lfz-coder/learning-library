import katex from 'katex'
import type { SelectionAnchor } from '../types/library'

export type QuoteRenderVariant = 'default' | 'card' | 'single-line'

export interface RenderQuoteOptions {
  anchor?: SelectionAnchor | null
  variant?: QuoteRenderVariant
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const LATEX_WITH_CJK_RE =
  /\\(text|textrm|textbf|textit|mathrm|mathbf|mathcal|mathbb|boldsymbol|operatorname|frac|dfrac|tfrac|sum|int|prod|lim|sqrt|begin|end|tag|left|right|mathop)\b/

const STRONG_LATEX_CMD_RE =
  /\\(begin|end|tag|frac|dfrac|tfrac|sum|int|iint|prod|lim|mathop|sqrt|left|right|mathbf|mathbb|mathcal|mathrm|text|textrm|textbf|textit|operatorname|alpha|beta|gamma|delta|epsilon|varepsilon|theta|lambda|mu|sigma|omega|phi|varphi|psi|pi|partial|nabla|infty|cdot|cdots|ldots|times|leq|geq|neq|approx|equiv|sim|in|subset|forall|exists|hat|tilde|bar|vec|overline|underline)\b/

const DISPLAY_ENV_RE =
  /\\begin\{(aligned|align\*?|equation\*?|gather\*?|gathered|split|multline\*?|alignat\*?|CD|cases|dcases|rcases|array|matrix|pmatrix|bmatrix|Bmatrix|vmatrix|Vmatrix)\}/

const SINGLE_LINE_UNWRAP_ENV_RE =
  /^\\begin\{(aligned|align\*?|equation\*?|gather\*?|gathered|split|multline\*?|alignat\*?)\}(?:\{[^{}]*\})?([\s\S]*?)\\end\{\1\}$/

export function isFormulaObjectAnchor(anchor?: SelectionAnchor | null): boolean {
  const exact = anchor?.exact
  if (!exact) return false
  if (!exact.startsWith('\uFFFC["公式",') || !exact.endsWith(']\uFFFC')) return false
  return exact.indexOf('\uFFFC', 1) === exact.length - 1
}

function stripMathDelimiters(raw: string): { tex: string; explicitDisplay: boolean; delimited: boolean } {
  const s = raw.trim()
  if (s.startsWith('$$') && s.endsWith('$$') && s.length > 4) {
    return { tex: s.slice(2, -2).trim(), explicitDisplay: true, delimited: true }
  }
  if (s.startsWith('\\[') && s.endsWith('\\]') && s.length > 4) {
    return { tex: s.slice(2, -2).trim(), explicitDisplay: true, delimited: true }
  }
  if (s.startsWith('\\(') && s.endsWith('\\)') && s.length > 4) {
    return { tex: s.slice(2, -2).trim(), explicitDisplay: false, delimited: true }
  }
  if (s.startsWith('$') && s.endsWith('$') && s.length > 2 && !s.startsWith('$$') && !s.slice(1, -1).includes('$')) {
    return { tex: s.slice(1, -1).trim(), explicitDisplay: false, delimited: true }
  }
  return { tex: s, explicitDisplay: false, delimited: false }
}

export function looksLikeObjectLatex(raw: string): boolean {
  const s = raw.trim()
  if (!s || s === '图像或媒体' || s === '公式') return false
  if (/[\u4e00-\u9fff]/.test(s) && !LATEX_WITH_CJK_RE.test(s)) return false
  if (/[\\^_{}=<>±×÷∑∫√∞α-ωΑ-Ω]/.test(s)) return true
  return /^[A-Za-z0-9()[\].,+\-*/|:;!\s]{1,24}$/.test(s) && /[A-Za-z]/.test(s)
}

export function looksLikeBareLatexBlock(raw: string): boolean {
  const s = raw.trim()
  if (!s || s.includes('〔')) return false
  const stripped = stripMathDelimiters(s)
  if (stripped.delimited) return stripped.tex.length > 0
  if (!STRONG_LATEX_CMD_RE.test(s)) return false
  // Ensure any CJK characters only appear inside \text{...}/\textrm{...} etc., not as surrounding prose.
  const withoutTextMacros = s.replace(/\\(?:text|textrm|textbf|textit|mathrm|operatorname)\s*\{[^{}]*\}/g, '')
  if (/[\u4e00-\u9fff]/.test(withoutTextMacros)) return false
  return true
}

function needsDisplayMode(tex: string): boolean {
  return (
    /\\tag\*?\s*\{/.test(tex) ||
    DISPLAY_ENV_RE.test(tex) ||
    /\\\\/.test(tex) ||
    /\\displaystyle\b/.test(tex)
  )
}

function splitTopLevelLatexRows(body: string): string[] {
  const rows: string[] = []
  let depth = 0
  let current = ''
  let i = 0
  while (i < body.length) {
    if (body.startsWith('\\begin{', i)) {
      depth++
      current += '\\begin{'
      i += 7
      continue
    }
    if (body.startsWith('\\end{', i)) {
      depth = Math.max(0, depth - 1)
      current += '\\end{'
      i += 5
      continue
    }
    if (depth === 0 && body[i] === '\\' && body[i + 1] === '\\') {
      rows.push(current)
      current = ''
      i += 2
      if (body[i] === '[') {
        const closeBracket = body.indexOf(']', i + 1)
        if (closeBracket !== -1) i = closeBracket + 1
      }
      continue
    }
    current += body[i]
    i++
  }
  if (current) rows.push(current)
  return rows
}

function compactLatexForSingleLine(rawTex: string): { tex: string; tag: string } {
  let tag = ''
  let s = rawTex
    .replace(/\\label\s*\{[^{}]*\}/g, '')
    .replace(/\\tag\*?\s*\{([^{}]*)\}/g, (_m, t: string) => {
      if (!tag) tag = t.trim()
      return ''
    })
    .replace(/\\displaystyle\b/g, '')
    .trim()

  const envMatch = s.match(SINGLE_LINE_UNWRAP_ENV_RE)
  if (envMatch) {
    const rows = splitTopLevelLatexRows(envMatch[2])
      .map(r => r.replace(/(?<!\\)&/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (rows.length) {
      const first = rows[0].replace(/[,;.]\s*$/, '')
      s = rows.length > 1 ? `${first} \\; \\cdots` : first
    }
  } else if (/\\\\/.test(s)) {
    const rows = splitTopLevelLatexRows(s)
      .map(r => r.replace(/(?<!\\)&/g, ' ').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
    if (rows.length) {
      const first = rows[0].replace(/[,;.]\s*$/, '')
      s = rows.length > 1 ? `${first} \\; \\cdots` : first
    }
  }

  return { tex: s.trim(), tag }
}

function tryKatex(tex: string, displayMode: boolean): string | null {
  const cleaned = tex.trim()
  if (!cleaned) return null
  try {
    return katex.renderToString(cleaned, {
      displayMode,
      throwOnError: true,
      strict: 'ignore',
      trust: false,
    })
  } catch {
    return null
  }
}

function renderMathToken(rawTex: string, variant: QuoteRenderVariant): string | null {
  const { tex: unwrapped, explicitDisplay } = stripMathDelimiters(rawTex)
  const sanitized = unwrapped.replace(/\\label\s*\{[^{}]*\}/g, '').trim()
  if (!sanitized) return null

  if (variant === 'single-line') {
    const { tex: compactTex, tag } = compactLatexForSingleLine(sanitized)
    const tagBadge = tag ? `<span class="quote-math-tag">(${escapeHtml(tag)})</span>` : ''
    const html =
      tryKatex(compactTex, false) ??
      tryKatex(
        sanitized
          .replace(/\\tag\*?\s*\{[^{}]*\}/g, '')
          .replace(/\\displaystyle\b/g, '')
          .trim(),
        false,
      )
    if (html) {
      return `${tagBadge}<span class="quote-math quote-math-inline">${html}</span>`
    }
    if (STRONG_LATEX_CMD_RE.test(sanitized)) {
      return `<span class="quote-object-chip">${tag ? `公式 (${escapeHtml(tag)})` : '公式'}</span>`
    }
    return null
  }

  const preferDisplay = explicitDisplay || needsDisplayMode(sanitized)
  const primary = tryKatex(sanitized, preferDisplay)
  if (primary) {
    return preferDisplay
      ? `<span class="quote-math quote-math-display">${primary}</span>`
      : `<span class="quote-math">${primary}</span>`
  }

  // Fallback: if inline mode failed (e.g. a display-only command), retry in display mode.
  if (!preferDisplay) {
    const displayRetry = tryKatex(sanitized, true)
    if (displayRetry) {
      return `<span class="quote-math quote-math-display">${displayRetry}</span>`
    }
  } else {
    // Fallback: if display mode failed due to \tag or similar, retry without \tag and render tag beside it.
    let extractedTag = ''
    const withoutTag = sanitized
      .replace(/\\tag\*?\s*\{([^{}]*)\}/g, (_m, t: string) => {
        if (!extractedTag) extractedTag = t.trim()
        return ''
      })
      .trim()
    if (withoutTag && withoutTag !== sanitized) {
      const retry = tryKatex(withoutTag, true) ?? tryKatex(withoutTag, false)
      if (retry) {
        const tagHtml = extractedTag ? `<span class="quote-math-tag">(${escapeHtml(extractedTag)})</span>` : ''
        return `<span class="quote-math quote-math-display">${retry}${tagHtml}</span>`
      }
    }
  }

  return null
}

const INLINE_DELIMITED_MATH_RE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$(?!\s)([^$\n]+?)(?<!\s)\$/g

function renderPlainSegment(segment: string, variant: QuoteRenderVariant): string {
  if (!segment) return ''
  const formatText = (text: string) =>
    variant === 'single-line'
      ? escapeHtml(text).replace(/\s*\n+\s*/g, ' ')
      : escapeHtml(text).replace(/\n+/g, '<br>')

  INLINE_DELIMITED_MATH_RE.lastIndex = 0
  if (!INLINE_DELIMITED_MATH_RE.test(segment)) {
    return formatText(segment)
  }

  INLINE_DELIMITED_MATH_RE.lastIndex = 0
  const out: string[] = []
  let last = 0
  let match: RegExpExecArray | null
  while ((match = INLINE_DELIMITED_MATH_RE.exec(segment)) !== null) {
    if (match.index > last) out.push(formatText(segment.slice(last, match.index)))
    const rendered = renderMathToken(match[0], variant)
    out.push(rendered ?? formatText(match[0]))
    last = INLINE_DELIMITED_MATH_RE.lastIndex
  }
  if (last < segment.length) out.push(formatText(segment.slice(last)))
  return out.join('')
}

export function renderQuoteHtml(quote: string, options: RenderQuoteOptions = {}): string {
  const src = quote || ''
  if (!src) return ''
  const variant: QuoteRenderVariant = options.variant ?? 'default'

  // Bare LaTeX quote (e.g. historical formula notes saved without 〔...〕 delimiters)
  if (!src.includes('〔')) {
    if ((isFormulaObjectAnchor(options.anchor) && looksLikeObjectLatex(src)) || looksLikeBareLatexBlock(src)) {
      const rendered = renderMathToken(src, variant)
      if (rendered) return rendered
    }
    return renderPlainSegment(src, variant)
  }

  const parts: string[] = []
  const pattern = /〔([^〕]+)〕/g
  let last = 0
  let match: RegExpExecArray | null

  while ((match = pattern.exec(src)) !== null) {
    if (match.index > last) parts.push(renderPlainSegment(src.slice(last, match.index), variant))
    const inner = match[1].trim()
    if (looksLikeObjectLatex(inner)) {
      const html = renderMathToken(inner, variant)
      if (html) {
        parts.push(html)
        last = pattern.lastIndex
        continue
      }
    }
    parts.push(`<span class="quote-object-chip">${escapeHtml(inner)}</span>`)
    last = pattern.lastIndex
  }

  if (last < src.length) parts.push(renderPlainSegment(src.slice(last), variant))
  return parts.join('')
}
