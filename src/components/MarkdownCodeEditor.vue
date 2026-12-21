<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView, highlightActiveLine, keymap, placeholder as cmPlaceholder } from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { bracketMatching, HighlightStyle, LanguageDescription, syntaxHighlighting } from '@codemirror/language'
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap, type Completion, type CompletionContext } from '@codemirror/autocomplete'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { markdown } from '@codemirror/lang-markdown'
import { python } from '@codemirror/lang-python'
import { cpp } from '@codemirror/lang-cpp'
import { javascript } from '@codemirror/lang-javascript'
import { sql } from '@codemirror/lang-sql'
import { json } from '@codemirror/lang-json'
import { tags } from '@lezer/highlight'
import {
  detectMathContext,
  detectSlashContext,
  searchLatexDictionary,
  SLASH_COMMANDS,
  useCommandDictionary,
  type LatexSnippet,
} from '../lib/editorCompletions'
import { formulaPreview } from '../lib/math'
import {
  computeScrollRatio,
  getScrollMetrics,
  normalizeBlockSample,
  setScrollTop,
  type ViewportAnchor,
} from '../lib/viewportAnchor'

const props = withDefaults(
  defineProps<{
    modelValue: string
    placeholder?: string
    ariaLabel?: string
  }>(),
  {
    placeholder: '',
    ariaLabel: '正文编辑器',
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const { allCommands } = useCommandDictionary()
const hostRef = ref<HTMLElement>()
const liveMath = ref<{ html: string; error: string; top: number; left: number } | null>(null)
let view: EditorView | null = null
let updatingFromParent = false

const codeLanguages = [
  LanguageDescription.of({ name: 'python', alias: ['py'], load: async () => python() }),
  LanguageDescription.of({ name: 'cpp', alias: ['c', 'c++', 'cxx', 'glsl', 'cuda'], load: async () => cpp() }),
  LanguageDescription.of({ name: 'javascript', alias: ['js', 'jsx'], load: async () => javascript({ jsx: true }) }),
  LanguageDescription.of({ name: 'typescript', alias: ['ts', 'tsx'], load: async () => javascript({ typescript: true, jsx: true }) }),
  LanguageDescription.of({ name: 'sql', load: async () => sql() }),
  LanguageDescription.of({ name: 'json', load: async () => json() }),
]

const editorialHighlight = HighlightStyle.define([
  { tag: tags.heading1, fontSize: '1.38em', fontWeight: '700', color: 'var(--ink-strong)' },
  { tag: tags.heading2, fontSize: '1.22em', fontWeight: '700', color: 'var(--ink-strong)' },
  { tag: tags.heading3, fontSize: '1.1em', fontWeight: '600', color: 'var(--ink-strong)' },
  { tag: tags.strong, fontWeight: '700', color: 'var(--ink-strong)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.quote, color: 'var(--muted)', fontStyle: 'italic' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.url, color: 'var(--subtle)' },
  { tag: tags.monospace, fontFamily: 'var(--mono)', color: 'var(--syn-fn)' },
  { tag: tags.keyword, color: 'var(--syn-kw)', fontWeight: '600' },
  { tag: [tags.string, tags.special(tags.string)], color: 'var(--syn-st)' },
  { tag: [tags.number, tags.bool, tags.null], color: 'var(--syn-num)' },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: 'var(--syn-fn)' },
  { tag: tags.comment, color: 'var(--syn-co)', fontStyle: 'italic' },
  { tag: [tags.typeName, tags.className, tags.definition(tags.variableName)], color: 'var(--syn-bu)' },
  { tag: tags.meta, color: 'var(--syn-at)' },
  { tag: tags.operator, color: 'var(--syn-op)' },
])

function completionSource(context: CompletionContext) {
  const doc = context.state.doc.toString()
  const pos = context.pos

  // 1. Inside $...$ / $$...$$ -> LaTeX command dictionary (supports \, English, Chinese)
  const mathCtx = detectMathContext(doc, pos, false)
  if (mathCtx && mathCtx.cmdStart !== null) {
    const matches = searchLatexDictionary(allCommands.value, mathCtx.cmdPrefix).slice(0, 12)
    if (!matches.length) return null
    const options: Completion[] = matches.map(item => ({
      label: item.cmd,
      detail: item.label,
      type: 'keyword',
      apply(v, _c, from, to) {
        const cursor = from + (item.cursorOffset ?? item.insert.length)
        v.dispatch({
          changes: { from, to, insert: item.insert },
          selection: { anchor: cursor },
        })
      },
    }))
    return { from: mathCtx.cmdStart, options, filter: false }
  }

  // 2. Markdown /slash commands at line start or after space
  const slashCtx = detectSlashContext(doc, pos)
  if (slashCtx) {
    const matches = SLASH_COMMANDS.filter(
      s => s.cmd.includes(slashCtx.prefix) || s.label.toLowerCase().includes(slashCtx.prefix),
    )
    if (!matches.length) return null
    const options: Completion[] = matches.map(item => ({
      label: '/' + item.cmd,
      detail: item.label,
      info: item.desc,
      type: 'function',
      apply(v, _c, from, to) {
        const cursor = from + (item.cursorOffset ?? item.insert.length)
        v.dispatch({
          changes: { from, to, insert: item.insert },
          selection: { anchor: cursor },
        })
      },
    }))
    return { from: slashCtx.start, options, filter: false }
  }

  return null
}

function updateLiveMath(v: EditorView) {
  if (!v.hasFocus || !hostRef.value) {
    liveMath.value = null
    return
  }
  const pos = v.state.selection.main.head
  const doc = v.state.doc.toString()
  const ctx = detectMathContext(doc, pos, false)
  if (!ctx || !ctx.tex.trim()) {
    liveMath.value = null
    return
  }
  const coords = v.coordsAtPos(pos)
  const hostRect = hostRef.value.getBoundingClientRect()
  if (!coords) {
    liveMath.value = null
    return
  }
  const top = Math.max(4, coords.bottom - hostRect.top + 8)
  const left = Math.max(8, Math.min(hostRect.width - 240, coords.left - hostRect.left))
  try {
    liveMath.value = { html: formulaPreview(ctx.tex, ctx.display), error: '', top, left }
  } catch (e) {
    liveMath.value = {
      html: '',
      error: e instanceof Error ? e.message.replace('KaTeX parse error: ', '') : '公式语法错误',
      top,
      left,
    }
  }
}

function dollarAutoPair(v: EditorView): boolean {
  const { from, to } = v.state.selection.main
  const doc = v.state.doc.toString()
  const prev = from > 0 ? doc[from - 1] : ''
  const next = to < doc.length ? doc[to] : ''
  // Upgrade $|$ -> $$\n|\n$$
  if (from === to && prev === '$' && next === '$') {
    v.dispatch({
      changes: { from, to, insert: '$\n\n$' },
      selection: { anchor: from + 2 },
    })
    return true
  }
  // Skip over closing $
  if (from === to && next === '$' && prev !== '$') {
    v.dispatch({ selection: { anchor: from + 1 } })
    return true
  }
  // Wrap selection or auto-pair $$
  const sel = doc.slice(from, to)
  v.dispatch({
    changes: { from, to, insert: `$${sel}$` },
    selection: { anchor: from + 1, head: from + 1 + sel.length },
  })
  return true
}

function wrapCommand(prefix: string, suffix: string) {
  return (v: EditorView) => {
    const { from, to } = v.state.selection.main
    const sel = v.state.doc.sliceString(from, to)
    v.dispatch({
      changes: { from, to, insert: prefix + sel + suffix },
      selection: { anchor: from + prefix.length, head: from + prefix.length + sel.length },
    })
    return true
  }
}

onMounted(() => {
  if (!hostRef.value) return
  const state = EditorState.create({
    doc: props.modelValue,
    extensions: [
      history(),
      bracketMatching(),
      closeBrackets(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      markdown({ codeLanguages }),
      syntaxHighlighting(editorialHighlight),
      autocompletion({
        override: [completionSource],
        activateOnTyping: true,
        icons: false,
      }),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({
        role: 'textbox',
        'aria-label': props.ariaLabel,
        'aria-multiline': 'true',
      }),
      cmPlaceholder(props.placeholder),
      Prec.highest(
        keymap.of([
          ...completionKeymap,
          { key: 'Mod-b', run: wrapCommand('**', '**') },
          { key: 'Mod-i', run: wrapCommand('*', '*') },
          { key: 'Mod-e', run: wrapCommand('`', '`') },
        ]),
      ),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
      EditorView.domEventHandlers({
        keydown(event, v) {
          if (event.key === '$' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing) {
            event.preventDefault()
            return dollarAutoPair(v)
          }
          return false
        },
        blur() {
          liveMath.value = null
        },
      }),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !updatingFromParent) {
          emit('update:modelValue', update.state.doc.toString())
        }
        if (update.docChanged || update.selectionSet || update.focusChanged) {
          updateLiveMath(update.view)
        }
      }),
    ],
  })

  view = new EditorView({ state, parent: hostRef.value })
})

watch(
  () => props.modelValue,
  next => {
    if (!view) return
    const current = view.state.doc.toString()
    if (next === current) return
    updatingFromParent = true
    view.dispatch({ changes: { from: 0, to: current.length, insert: next } })
    updatingFromParent = false
  },
)

onBeforeUnmount(() => {
  view?.destroy()
  view = null
})

function insertWrap(prefix: string, suffix = '', fallback = '') {
  if (!view) return
  const { from, to } = view.state.selection.main
  const sel = view.state.doc.sliceString(from, to) || fallback
  const insert = prefix + sel + suffix
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + prefix.length, head: from + prefix.length + sel.length },
  })
  view.focus()
}

function insertSnippet(snippet: LatexSnippet) {
  if (!view) return
  const { from, to } = view.state.selection.main
  const doc = view.state.doc.toString()
  const inMath = !!detectMathContext(doc, from, false)
  const text = inMath ? snippet.insert : `$${snippet.insert}$`
  const offset = inMath ? (snippet.cursorOffset ?? snippet.insert.length) : 1 + (snippet.cursorOffset ?? snippet.insert.length)
  view.dispatch({
    changes: { from, to, insert: text },
    selection: { anchor: from + offset },
  })
  view.focus()
}

function focus() {
  view?.focus()
}

function scrollToLine(lineNumber: number) {
  if (!view) return
  const clamped = Math.max(1, Math.min(view.state.doc.lines, lineNumber))
  const line = view.state.doc.line(clamped)
  view.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: 'center' }),
  })
  view.focus()
}

function stripMdLine(raw: string): string {
  return normalizeBlockSample(
    raw
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, '')
      .replace(/[*`~_[\]]+/g, '')
      .replace(/\([^)]*\)/g, ''),
    60,
  )
}

function scrollToAnchor(anchor: ViewportAnchor) {
  if (!view || !hostRef.value) return
  const stage = hostRef.value.closest<HTMLElement>('.center-stage')
  const lines = view.state.doc.toString().replace(/\r\n?/g, '\n').split('\n')

  let targetLine = 0
  let inFence = false
  const headings: Array<{ line: number; text: string }> = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (/^(```|~~~|、、、|｀｀｀)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (m) {
      headings.push({ line: i + 1, text: normalizeBlockSample(m[2].replace(/[*`~_]+/g, ''), 80) })
    }
  }

  let sectionStartLine = 1
  let sectionEndLine = lines.length
  if (anchor.headingText) {
    const normTarget = normalizeBlockSample(anchor.headingText, 80).toLocaleLowerCase()
    let matchedIdx = -1
    if (typeof anchor.headingIndex === 'number' && anchor.headingIndex >= 0 && anchor.headingIndex < headings.length) {
      if (headings[anchor.headingIndex].text.toLocaleLowerCase() === normTarget) {
        matchedIdx = anchor.headingIndex
      }
    }
    if (matchedIdx < 0) {
      matchedIdx = headings.findIndex(h => h.text.toLocaleLowerCase() === normTarget)
    }
    if (matchedIdx >= 0) {
      targetLine = headings[matchedIdx].line
      sectionStartLine = headings[matchedIdx].line
      sectionEndLine = headings[matchedIdx + 1] ? headings[matchedIdx + 1].line - 1 : lines.length
    }
  }

  if (anchor.blockText) {
    const targetBlock = normalizeBlockSample(anchor.blockText, 60).toLocaleLowerCase()
    const probe = targetBlock.slice(0, Math.min(20, targetBlock.length))
    if (probe.length >= 4) {
      const scanRange = (fromLine: number, toLine: number) => {
        for (let ln = fromLine; ln <= toLine; ln++) {
          const clean = stripMdLine(lines[ln - 1] || '').toLocaleLowerCase()
          if (clean && (clean.startsWith(probe) || targetBlock.startsWith(clean) || clean.includes(probe))) {
            return ln
          }
        }
        return 0
      }
      const inSec = scanRange(sectionStartLine, sectionEndLine)
      const found = inSec || scanRange(1, lines.length)
      if (found) targetLine = found
    }
  }

  if (targetLine > 0) {
    const clamped = Math.max(1, Math.min(view.state.doc.lines, targetLine))
    const line = view.state.doc.line(clamped)
    view.dispatch({ selection: { anchor: line.from } })
    const metrics = getScrollMetrics(stage)
    const contentRect = view.contentDOM.getBoundingClientRect()
    const lineBlock = view.lineBlockAt(line.from)
    const absTop = contentRect.top - metrics.containerTop + metrics.scrollTop + lineBlock.top
    setScrollTop(stage, Math.max(0, absTop - 112))
    return
  }

  const metrics = getScrollMetrics(stage)
  const maxScroll = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  setScrollTop(stage, Math.round(anchor.scrollRatio * maxScroll))
}

function captureViewportAnchor(framework?: string): ViewportAnchor {
  const stage = hostRef.value?.closest<HTMLElement>('.center-stage') ?? null
  const scrollRatio = computeScrollRatio(stage)
  if (!view) return { scrollRatio, ...(framework ? { framework } : {}) }

  const metrics = getScrollMetrics(stage)
  const contentRect = view.contentDOM.getBoundingClientRect()
  const viewportTop = metrics.containerTop + 112
  const relY = Math.max(0, viewportTop - contentRect.top)
  const block = view.lineBlockAtHeight(relY)
  const topLineNo = view.state.doc.lineAt(block.from).number
  const lines = view.state.doc.toString().replace(/\r\n?/g, '\n').split('\n')

  let inFence = false
  let headingIdx = -1
  let headingText: string | undefined
  let headingIndex: number | undefined
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (/^(```|~~~|、、、|｀｀｀)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = trimmed.match(/^(#{1,4})\s+(.+)$/)
    if (m) {
      headingIdx++
      if (i + 1 <= topLineNo) {
        headingText = normalizeBlockSample(m[2].replace(/[*`~_]+/g, ''), 80)
        headingIndex = headingIdx
      }
    }
  }

  let blockText: string | undefined
  for (let ln = topLineNo; ln <= Math.min(lines.length, topLineNo + 6); ln++) {
    const raw = (lines[ln - 1] || '').trim()
    if (!raw || /^(```|~~~|、、、|｀｀｀|---+$|\*\*\*+$)/.test(raw)) continue
    const clean = stripMdLine(raw)
    if (clean.length >= 4) {
      blockText = clean
      break
    }
  }

  return {
    ...(headingText ? { headingText, headingIndex } : {}),
    ...(blockText ? { blockText } : {}),
    scrollRatio,
    ...(framework ? { framework } : {}),
  }
}

defineExpose({ insertWrap, insertSnippet, focus, scrollToLine, scrollToAnchor, captureViewportAnchor })
</script>
<template>
  <div class="cm-editor-shell">
    <div ref="hostRef" class="cm-editor-host" />
    <div
      v-if="liveMath"
      class="live-math-pill"
      aria-label="实时公式预览"
      :style="{ top: liveMath.top + 'px', left: liveMath.left + 'px' }"
    >
      <span v-if="liveMath.error" class="live-math-error">{{ liveMath.error }}</span>
      <span v-else v-html="liveMath.html" />
    </div>
  </div>
</template>
