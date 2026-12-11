<script setup lang="ts">
import { computed } from 'vue'
import katex from 'katex'

const props = defineProps<{ quote: string }>()

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function looksLikeLatex(raw: string): boolean {
  const s = raw.trim()
  if (!s || s === '图像或媒体' || s === '公式') return false
  if (/[\u4e00-\u9fff]/.test(s) && !/\\(text|mathrm|mathbf|mathcal|frac|sum|int|sqrt)/.test(s)) return false
  if (/[\\^_{}=<>±×÷∑∫√∞α-ωΑ-Ω]/.test(s)) return true
  return /^[A-Za-z0-9()[\].,+\-*/|:;!\s]{1,24}$/.test(s) && /[A-Za-z]/.test(s)
}

function renderMathSafe(tex: string): string | null {
  try {
    return katex.renderToString(tex.trim(), {
      displayMode: false,
      throwOnError: true,
      strict: 'ignore',
    })
  } catch {
    return null
  }
}

const renderedHtml = computed(() => {
  const src = props.quote || ''
  if (!src) return ''
  const parts: string[] = []
  const pattern = /〔([^〕]+)〕/g
  let last = 0
  let match: RegExpExecArray | null

  const pushPlain = (segment: string) => {
    if (!segment) return
    parts.push(escapeHtml(segment).replace(/\n+/g, '<br>'))
  }

  while ((match = pattern.exec(src)) !== null) {
    if (match.index > last) pushPlain(src.slice(last, match.index))
    const inner = match[1].trim()
    if (looksLikeLatex(inner)) {
      const html = renderMathSafe(inner)
      if (html) {
        parts.push(`<span class="quote-math">${html}</span>`)
        last = pattern.lastIndex
        continue
      }
    }
    parts.push(`<span class="quote-object-chip">${escapeHtml(inner)}</span>`)
    last = pattern.lastIndex
  }

  if (last < src.length) pushPlain(src.slice(last))
  return parts.join('')
})
</script>
<template>
  <span class="quote-text" v-html="renderedHtml" />
</template>
