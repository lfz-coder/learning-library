<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  detectMathContext,
  detectSlashContext,
  getCaretCoordinates,
  searchLatexDictionary,
  SLASH_COMMANDS,
  useCommandDictionary,
  type LatexSnippet,
  type SlashCommand,
} from '../lib/editorCompletions'
import { formulaPreview } from '../lib/math'

defineOptions({ inheritAttrs: false })

const props = withDefaults(
  defineProps<{
    modelValue: string
    enableSlash?: boolean
    enableMarkdownShortcuts?: boolean
    alwaysMath?: boolean
  }>(),
  {
    enableSlash: true,
    enableMarkdownShortcuts: true,
    alwaysMath: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const { allCommands } = useCommandDictionary()
const textareaRef = ref<HTMLTextAreaElement>()
const popupRef = ref<HTMLElement>()
const caretPos = ref(0)
const focused = ref(false)
const menuIndex = ref(0)
const dismissedAt = ref(-1)
const popupPos = ref({ top: 0, left: 0 })

const PAIRS: Record<string, string> = {
  $: '$',
  '(': ')',
  '[': ']',
  '{': '}',
  '`': '`',
  '"': '"',
}
const CLOSERS = new Set(Object.values(PAIRS))

const mathCtx = computed(() => {
  if (!focused.value) return null
  return detectMathContext(props.modelValue, caretPos.value, props.alwaysMath)
})

const slashCtx = computed(() => {
  if (!focused.value || !props.enableSlash || props.alwaysMath || mathCtx.value) return null
  return detectSlashContext(props.modelValue, caretPos.value)
})

const latexMatches = computed<LatexSnippet[]>(() => {
  const ctx = mathCtx.value
  if (!ctx || ctx.cmdStart === null || dismissedAt.value === caretPos.value) return []
  return searchLatexDictionary(allCommands.value, ctx.cmdPrefix).slice(0, 8)
})

const slashMatches = computed<SlashCommand[]>(() => {
  const ctx = slashCtx.value
  if (!ctx || dismissedAt.value === caretPos.value) return []
  const q = ctx.prefix
  return SLASH_COMMANDS.filter(
    s => s.cmd.includes(q) || s.label.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q),
  ).slice(0, 8)
})

const activeMenu = computed<'latex' | 'slash' | null>(() => {
  if (latexMatches.value.length) return 'latex'
  if (slashMatches.value.length) return 'slash'
  return null
})

const liveMathPreview = computed(() => {
  if (props.alwaysMath) return null
  const ctx = mathCtx.value
  if (!ctx || !ctx.tex.trim()) return null
  try {
    return { html: formulaPreview(ctx.tex, ctx.display), error: '' }
  } catch (e) {
    return { html: '', error: e instanceof Error ? e.message.replace('KaTeX parse error: ', '') : '公式语法错误' }
  }
})

function renderSnippetPreview(tex: string) {
  try {
    return formulaPreview(tex, false)
  } catch {
    return tex
  }
}

watch(
  () => [activeMenu.value, mathCtx.value?.cmdPrefix ?? '', slashCtx.value?.prefix ?? ''] as const,
  () => {
    menuIndex.value = 0
  },
)

function scrollActiveOption() {
  void nextTick(() => {
    popupRef.value?.querySelector<HTMLElement>('.smart-option.active')?.scrollIntoView({ block: 'nearest' })
  })
}

function syncCaret() {
  const el = textareaRef.value
  if (!el) return
  caretPos.value = el.selectionStart
  const coords = getCaretCoordinates(el, el.selectionStart)
  const maxLeft = Math.max(0, el.clientWidth - 260)
  popupPos.value = {
    top: Math.max(0, Math.min(el.clientHeight + 4, coords.top + coords.lineHeight + 6)),
    left: Math.max(0, Math.min(maxLeft, coords.left)),
  }
}

function onKeyup(event: KeyboardEvent) {
  if (activeMenu.value && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) return
  syncCaret()
}

function updateValue(next: string, nextStart: number, nextEnd = nextStart) {
  emit('update:modelValue', next)
  void nextTick(() => {
    const el = textareaRef.value
    if (!el) return
    el.focus({ preventScroll: true })
    el.setSelectionRange(nextStart, nextEnd)
    syncCaret()
  })
}

function applyLatex(item: LatexSnippet) {
  const ctx = mathCtx.value
  if (!ctx || ctx.cmdStart === null) return
  const before = props.modelValue.slice(0, ctx.cmdStart)
  const after = props.modelValue.slice(caretPos.value)
  const cursor = ctx.cmdStart + (item.cursorOffset ?? item.insert.length)
  updateValue(before + item.insert + after, cursor)
}

function applySlash(item: SlashCommand) {
  const ctx = slashCtx.value
  if (!ctx) return
  const before = props.modelValue.slice(0, ctx.start)
  const after = props.modelValue.slice(ctx.end)
  const cursor = ctx.start + (item.cursorOffset ?? item.insert.length)
  updateValue(before + item.insert + after, cursor)
}

function onInput(event: Event) {
  const el = event.target as HTMLTextAreaElement
  dismissedAt.value = -1
  emit('update:modelValue', el.value)
  void nextTick(syncCaret)
}

function onKeydown(event: KeyboardEvent) {
  const el = textareaRef.value
  if (!el || event.isComposing) return

  // 1. Navigate / accept autocomplete menu
  if (activeMenu.value) {
    const len = activeMenu.value === 'latex' ? latexMatches.value.length : slashMatches.value.length
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      menuIndex.value = (menuIndex.value + 1) % len
      scrollActiveOption()
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      menuIndex.value = (menuIndex.value - 1 + len) % len
      scrollActiveOption()
      return
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      if (activeMenu.value === 'latex') applyLatex(latexMatches.value[menuIndex.value])
      else applySlash(slashMatches.value[menuIndex.value])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      dismissedAt.value = caretPos.value
      return
    }
  }

  const start = el.selectionStart
  const end = el.selectionEnd
  const val = props.modelValue
  const prevChar = start > 0 ? val[start - 1] : ''
  const nextChar = end < val.length ? val[end] : ''

  // 2. Markdown keyboard shortcuts (Cmd/Ctrl + B / I / E)
  if (props.enableMarkdownShortcuts && (event.metaKey || event.ctrlKey) && !event.altKey) {
    const k = event.key.toLowerCase()
    const wrapMap: Record<string, [string, string]> = { b: ['**', '**'], i: ['*', '*'], e: ['`', '`'] }
    if (wrapMap[k]) {
      event.preventDefault()
      const [l, r] = wrapMap[k]
      const sel = val.slice(start, end)
      updateValue(val.slice(0, start) + l + sel + r + val.slice(end), start + l.length, start + l.length + sel.length)
      return
    }
  }

  // 3. Upgrade `$|$` -> `$$\n|\n$$` when typing a second `$`
  if (event.key === '$' && start === end && prevChar === '$' && nextChar === '$' && !props.alwaysMath) {
    event.preventDefault()
    const before = val.slice(0, start)
    const after = val.slice(end)
    updateValue(before + '$\n\n$' + after, start + 2)
    return
  }

  // 4. Skip over already-present closing char (except `$` handled above when empty)
  if (CLOSERS.has(event.key) && start === end && nextChar === event.key && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key !== '$' || prevChar !== '$') {
      event.preventDefault()
      el.setSelectionRange(start + 1, start + 1)
      syncCaret()
      return
    }
  }

  // 5. Auto-pair opening delimiter (or wrap selection!)
  if (PAIRS[event.key] && !event.ctrlKey && !event.metaKey && !event.altKey) {
    // Don't auto-pair `$` in alwaysMath mode, or `"` inside a word
    if (event.key === '$' && props.alwaysMath) return
    if (event.key === '"' && /\w/.test(prevChar)) return
    event.preventDefault()
    const close = PAIRS[event.key]
    const sel = val.slice(start, end)
    updateValue(val.slice(0, start) + event.key + sel + close + val.slice(end), start + 1, start + 1 + sel.length)
    return
  }

  // 6. Backspace deletes empty pair together
  if (event.key === 'Backspace' && start === end && start > 0 && PAIRS[prevChar] === nextChar) {
    event.preventDefault()
    updateValue(val.slice(0, start - 1) + val.slice(end + 1), start - 1)
    return
  }

  // 7. Smart Enter: continue Markdown list / blockquote
  if (event.key === 'Enter' && start === end && !event.shiftKey && !event.ctrlKey && !event.metaKey && !props.alwaysMath) {
    const lineStart = val.lastIndexOf('\n', start - 1) + 1
    const line = val.slice(lineStart, start)
    const ul = line.match(/^(\s*[-*+]\s+)(.*)$/)
    const ol = line.match(/^(\s*)(\d+)\.\s+(.*)$/)
    const bq = line.match(/^(\s*>\s+)(.*)$/)
    if (ul) {
      event.preventDefault()
      if (!ul[2].trim()) {
        updateValue(val.slice(0, lineStart) + val.slice(start), lineStart)
      } else {
        const insert = '\n' + ul[1]
        updateValue(val.slice(0, start) + insert + val.slice(end), start + insert.length)
      }
      return
    }
    if (ol) {
      event.preventDefault()
      if (!ol[3].trim()) {
        updateValue(val.slice(0, lineStart) + val.slice(start), lineStart)
      } else {
        const insert = '\n' + ol[1] + (Number(ol[2]) + 1) + '. '
        updateValue(val.slice(0, start) + insert + val.slice(end), start + insert.length)
      }
      return
    }
    if (bq) {
      event.preventDefault()
      if (!bq[2].trim()) {
        updateValue(val.slice(0, lineStart) + val.slice(start), lineStart)
      } else {
        const insert = '\n' + bq[1]
        updateValue(val.slice(0, start) + insert + val.slice(end), start + insert.length)
      }
      return
    }
  }
}

let blurTimer: number | undefined
function onFocus() {
  window.clearTimeout(blurTimer)
  focused.value = true
  syncCaret()
}
function onBlur() {
  blurTimer = window.setTimeout(() => {
    focused.value = false
  }, 150)
}

onBeforeUnmount(() => window.clearTimeout(blurTimer))

defineExpose({
  focus: (options?: FocusOptions) => textareaRef.value?.focus(options),
  el: textareaRef,
})
</script>
<template>
  <div class="smart-textarea-wrap">
    <textarea
      ref="textareaRef"
      v-bind="$attrs"
      :value="modelValue"
      @input="onInput"
      @keydown="onKeydown"
      @keyup="onKeyup"
      @click="syncCaret"
      @scroll="syncCaret"
      @focus="onFocus"
      @blur="onBlur"
    />

    <!-- Autocomplete Popup (LaTeX \commands or Markdown /slash) -->
    <div
      v-if="activeMenu"
      ref="popupRef"
      class="smart-popup"
      role="listbox"
      :aria-label="activeMenu === 'latex' ? 'LaTeX 公式补全' : '快捷排版命令'"
      :style="{ top: popupPos.top + 'px', left: popupPos.left + 'px' }"
      @mousedown.prevent
    >
      <template v-if="activeMenu === 'latex'">
        <button
          v-for="(item, idx) in latexMatches"
          :key="item.cmd"
          type="button"
          role="option"
          class="smart-option"
          :class="{ active: idx === menuIndex }"
          :aria-selected="idx === menuIndex"
          @mouseenter="menuIndex = idx"
          @click="applyLatex(item)"
        >
          <span class="smart-option-katex" v-html="renderSnippetPreview(item.previewTex)" />
          <span class="smart-option-meta">
            <code>{{ item.cmd }}</code>
            <small>{{ item.label }}</small>
          </span>
        </button>
      </template>

      <template v-else>
        <button
          v-for="(item, idx) in slashMatches"
          :key="item.cmd"
          type="button"
          role="option"
          class="smart-option"
          :class="{ active: idx === menuIndex }"
          :aria-selected="idx === menuIndex"
          @mouseenter="menuIndex = idx"
          @click="applySlash(item)"
        >
          <span class="smart-slash-badge">/{{ item.cmd }}</span>
          <span class="smart-option-meta">
            <strong>{{ item.label }}</strong>
            <small>{{ item.desc }}</small>
          </span>
        </button>
      </template>
    </div>

    <!-- Live Inline KaTeX Preview Pill (shown while typing inside $...$ / $$...$$) -->
    <div
      v-if="liveMathPreview && !activeMenu"
      class="live-math-pill"
      aria-label="实时公式预览"
      :style="{ top: popupPos.top + 'px', left: popupPos.left + 'px' }"
    >
      <span v-if="liveMathPreview.error" class="live-math-error">{{ liveMathPreview.error }}</span>
      <span v-else v-html="liveMathPreview.html" />
    </div>
  </div>
</template>
