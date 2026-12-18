<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import DOMPurify from 'dompurify'
import { CODE_LANGUAGE_OPTIONS, detectCodeLanguage, extractPreText } from '../lib/codeHighlight'
import { hydrateRichMath, serializeRichMath } from '../lib/math'
import FormulaTools from './FormulaTools.vue'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'

const html = defineModel<string>({ required: true })
const source = ref(false)
const body = ref<HTMLElement>()
const formulaToolsRef = ref<InstanceType<typeof FormulaTools>>()
const codeLang = ref('python')
let activePre: HTMLElement | null = null
let lastEmittedHtml = ''

function syncHtmlFromDom() {
  if (!body.value) return
  const serialized = serializeRichMath(body.value)
  lastEmittedHtml = serialized
  html.value = serialized
}

function render() {
  if (body.value) {
    body.value.innerHTML =
      DOMPurify.sanitize(html.value, {
        FORBID_TAGS: ['form', 'style', 'iframe', 'object', 'embed', 'base', 'link', 'meta'],
      }) || ''
    // Normalize fragmented multi-<code> blocks (from previous contenteditable pastes) & ensure language badges display cleanly
    for (const pre of body.value.querySelectorAll<HTMLElement>('pre')) {
      const lang = detectCodeLanguage(pre.querySelector('code'), pre)
      if (lang && !pre.dataset.lang) pre.dataset.lang = lang
      if (pre.querySelectorAll(':scope > code').length > 1) {
        const cleanText = extractPreText(pre)
        const code = document.createElement('code')
        if (lang && lang !== 'plaintext') code.className = `language-${lang}`
        code.textContent = cleanText
        pre.replaceChildren(code)
      }
    }
    hydrateRichMath(body.value)
    lastEmittedHtml = html.value
  }
}

function syncActiveCodeBlock() {
  if (!body.value) return
  const sel = window.getSelection()
  const node = sel?.anchorNode
  const pre = node ? (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('pre') : null
  if (pre && body.value.contains(pre)) {
    activePre = pre
    const detected = detectCodeLanguage(pre.querySelector('code'), pre)
    if (detected && CODE_LANGUAGE_OPTIONS.some(o => o.value === detected)) {
      codeLang.value = detected
    }
  } else {
    activePre = null
  }
}

function applyLanguageToPre(pre: HTMLElement, lang: string) {
  pre.dataset.lang = lang === 'plaintext' ? '' : lang
  const scaffold = pre.closest<HTMLElement>('.code-copy-outer-scaffold')
  if (scaffold) scaffold.dataset.lang = lang === 'plaintext' ? '' : lang
  let code = pre.querySelector('code')
  if (!code) {
    code = document.createElement('code')
    code.textContent = pre.textContent ?? ''
    pre.replaceChildren(code)
  }
  // Remove old language classes and set the chosen one
  for (const cls of Array.from(code.classList)) {
    if (cls.startsWith('language-') || cls.startsWith('lang-') || CODE_LANGUAGE_OPTIONS.some(o => o.value === cls.toLowerCase())) {
      code.classList.remove(cls)
    }
  }
  for (const cls of Array.from(pre.classList)) {
    if (cls.startsWith('language-') || cls.startsWith('lang-') || CODE_LANGUAGE_OPTIONS.some(o => o.value === cls.toLowerCase())) {
      pre.classList.remove(cls)
    }
  }
  if (lang && lang !== 'plaintext') {
    code.classList.add(`language-${lang}`)
  }
}

function onCodeLangChange(lang: string) {
  codeLang.value = lang
  if (activePre && body.value?.contains(activePre)) {
    applyLanguageToPre(activePre, lang)
    syncHtmlFromDom()
  }
}

function insertPlainTextInPre(text: string) {
  const sel = window.getSelection()
  if (!sel?.rangeCount) return false
  const range = sel.getRangeAt(0)
  const pre = (range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)?.closest('pre')
  if (!pre || !body.value?.contains(pre)) return false
  range.deleteContents()
  const textNode = document.createTextNode(text)
  range.insertNode(textNode)
  range.setStartAfter(textNode)
  range.collapse(true)
  sel.removeAllRanges()
  sel.addRange(range)
  return true
}

function paste(event: ClipboardEvent) {
  event.preventDefault()
  const text = (event.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n')
  if (!text) return
  if (!insertPlainTextInPre(text)) {
    document.execCommand('insertText', false, text)
  }
  syncHtmlFromDom()
}

function exec(cmd: string, value?: string) {
  if (!body.value) return
  body.value.focus()
  document.execCommand(cmd, false, value)
  syncHtmlFromDom()
}

function insertCodeBlock() {
  if (!body.value) return
  body.value.focus()
  const lang = codeLang.value || 'python'
  const sel = window.getSelection()
  const selectedText = sel && !sel.isCollapsed ? sel.toString() : ''
  const pre = document.createElement('pre')
  if (lang !== 'plaintext') pre.dataset.lang = lang
  const code = document.createElement('code')
  if (lang !== 'plaintext') code.className = `language-${lang}`
  code.textContent = selectedText || '# 在此编写代码…'
  pre.appendChild(code)

  const afterP = document.createElement('p')
  afterP.innerHTML = '<br>'

  if (sel && sel.rangeCount && body.value.contains(sel.anchorNode)) {
    const range = sel.getRangeAt(0)
    range.deleteContents()
    range.insertNode(afterP)
    range.insertNode(pre)
  } else {
    body.value.appendChild(pre)
    body.value.appendChild(afterP)
  }

  activePre = pre
  const nextRange = document.createRange()
  nextRange.selectNodeContents(code)
  sel?.removeAllRanges()
  sel?.addRange(nextRange)
  syncHtmlFromDom()
}

const BLOCK_BOUNDARY_TAGS = new Set(['P', 'DIV', 'LI', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'SECTION', 'ARTICLE', 'MAIN'])

function unwrapMathAtomNode(node: Node | null): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null
  if (node.classList.contains('rich-math-atom')) return node
  if (node.tagName === 'SPAN' && node.children.length === 1 && node.firstElementChild instanceof HTMLElement) {
    if (node.firstElementChild.classList.contains('rich-math-atom') && !(node.textContent ?? '').replace(node.firstElementChild.textContent ?? '', '').trim()) {
      return node.firstElementChild
    }
  }
  return null
}

function findAdjacentMathAtom(range: Range, direction: 'backward' | 'forward', root: HTMLElement): HTMLElement | null {
  const step = (n: Node | null) => (direction === 'backward' ? n?.previousSibling ?? null : n?.nextSibling ?? null)
  const skipEmpty = (start: Node | null): Node | null => {
    let cur = start
    while (cur && cur.nodeType === Node.TEXT_NODE && !(cur.nodeValue || '').replace(/\u200B/g, '')) {
      cur = step(cur)
    }
    return cur
  }

  let cur: Node | null = null
  const container = range.startContainer
  const offset = range.startOffset

  if (container.nodeType === Node.TEXT_NODE) {
    const text = container.nodeValue || ''
    if (direction === 'backward' && offset > 0) return null
    if (direction === 'forward' && offset < text.length) return null
    cur = skipEmpty(step(container))
    let walk: Node | null = container.parentNode
    while (!cur && walk && walk !== root && walk instanceof HTMLElement && !BLOCK_BOUNDARY_TAGS.has(walk.tagName)) {
      cur = skipEmpty(step(walk))
      walk = walk.parentNode
    }
  } else if (container instanceof Element) {
    const idx = direction === 'backward' ? offset - 1 : offset
    cur = skipEmpty(container.childNodes[idx] ?? null)
    let walk: Node | null = container
    while (!cur && walk && walk !== root && walk instanceof HTMLElement && !BLOCK_BOUNDARY_TAGS.has(walk.tagName)) {
      cur = skipEmpty(step(walk))
      walk = walk.parentNode
    }
  }

  return unwrapMathAtomNode(cur)
}

function onRichMousedown(event: MouseEvent) {
  const target = event.target as Element | null
  const atom = target?.closest<HTMLElement>('.rich-math-atom')
  if (atom && body.value?.contains(atom)) {
    // Prevent contenteditable host focus from scrolling the page before click opens the popover
    event.preventDefault()
  }
}

function onRichClick(event: MouseEvent) {
  const target = event.target as Element | null
  if (target?.closest('a')) event.preventDefault()
  const atom = target?.closest<HTMLElement>('.rich-math-atom')
  if (atom && body.value?.contains(atom)) {
    event.preventDefault()
    event.stopPropagation()
    formulaToolsRef.value?.openForAtom(atom)
    return
  }
  if (!formulaToolsRef.value?.isOpen) {
    formulaToolsRef.value?.clearSelectedAtom()
  }
}

function onRichKeydown(event: KeyboardEvent) {
  if ((event.key === 'Backspace' || event.key === 'Delete') && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const sel = window.getSelection()
    if (sel?.rangeCount && sel.isCollapsed && body.value) {
      const atom = findAdjacentMathAtom(sel.getRangeAt(0), event.key === 'Backspace' ? 'backward' : 'forward', body.value)
      if (atom && body.value.contains(atom)) {
        event.preventDefault()
        const parent = atom.parentElement
        const removeTarget =
          parent && parent !== body.value && parent.tagName === 'SPAN' && parent.children.length === 1 && parent.id
            ? parent
            : atom
        const nextRange = document.createRange()
        nextRange.setStartBefore(removeTarget)
        nextRange.collapse(true)
        if (atom.classList.contains('rich-math-selected')) {
          formulaToolsRef.value?.cancel()
        }
        removeTarget.remove()
        sel.removeAllRanges()
        sel.addRange(nextRange)
        syncHtmlFromDom()
        return
      }
    }
  }
  if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey) return
  const sel = window.getSelection()
  if (!sel?.rangeCount) return
  const node = sel.anchorNode
  const pre = (node instanceof Element ? node : node?.parentElement)?.closest('pre')
  if (!pre || !body.value?.contains(pre)) return
  event.preventDefault()
  if (!insertPlainTextInPre('\n')) {
    document.execCommand('insertText', false, '\n')
  }
  syncHtmlFromDom()
}

function toggleFormulaPopover() {
  if (formulaToolsRef.value?.isOpen) {
    formulaToolsRef.value.cancel(true)
  } else {
    formulaToolsRef.value?.begin()
  }
}

onMounted(render)
watch(
  source,
  isSource => {
    if (isSource) {
      formulaToolsRef.value?.cancel()
    } else {
      render()
    }
  },
  { flush: 'post' },
)
watch(
  html,
  next => {
    if (!source.value && body.value && next !== lastEmittedHtml) {
      render()
    }
  },
  { flush: 'post' },
)
</script>
<template>
  <div class="rich-editor-wrap">
    <div class="editor-toolbar">
      <div v-if="!source" class="toolbar-group" role="toolbar" aria-label="富文本格式">
        <button type="button" class="toolbar-btn" title="二级标题" @mousedown.prevent @click="exec('formatBlock', '<h2>')">H2</button>
        <button type="button" class="toolbar-btn" title="三级标题" @mousedown.prevent @click="exec('formatBlock', '<h3>')">H3</button>
        <button type="button" class="toolbar-btn" title="正文段落" @mousedown.prevent @click="exec('formatBlock', '<p>')">正文</button>
        <button type="button" class="toolbar-btn" title="加粗" @mousedown.prevent @click="exec('bold')"><AppIcon name="bold" :size="14" /></button>
        <button type="button" class="toolbar-btn" title="斜体" @mousedown.prevent @click="exec('italic')"><AppIcon name="italic" :size="14" /></button>
        <button type="button" class="toolbar-btn" title="无序列表" @mousedown.prevent @click="exec('insertUnorderedList')"><AppIcon name="list" :size="14" /></button>
        <button type="button" class="toolbar-btn" title="有序列表" @mousedown.prevent @click="exec('insertOrderedList')"><AppIcon name="list-ordered" :size="14" /></button>
        <button type="button" class="toolbar-btn" title="引用" @mousedown.prevent @click="exec('formatBlock', '<blockquote>')"><AppIcon name="quote" :size="14" /></button>
        <button type="button" class="toolbar-btn" title="插入代码块" @mousedown.prevent @click="insertCodeBlock"><AppIcon name="code" :size="14" /></button>
        <span class="toolbar-divider" aria-hidden="true" />
        <button
          type="button"
          class="toolbar-btn toolbar-formula-btn"
          :class="{ active: formulaToolsRef?.isOpen }"
          title="插入或编辑公式（Ctrl+M / Alt+M）"
          aria-label="插入公式"
          :aria-expanded="!!formulaToolsRef?.isOpen"
          @mousedown.prevent
          @click="toggleFormulaPopover"
        >
          <span class="toolbar-formula-symbol" aria-hidden="true">ƒ</span>
          <span>插入公式</span>
        </button>
      </div>
      <span v-else style="font-size: 12px; color: var(--muted)">HTML 源码模式</span>

      <div class="manage-actions" style="gap: 10px">
        <div v-if="!source" style="width: 118px" title="设置当前代码块语言，或指定新插入代码块的语言">
          <AppSelect
            :model-value="codeLang"
            aria-label="代码块语言"
            size="sm"
            :options="CODE_LANGUAGE_OPTIONS"
            @update:model-value="onCodeLangChange"
          />
        </div>
        <label class="source-toggle">
          <input v-model="source" type="checkbox" />
          <span>编辑 HTML 源码</span>
        </label>
      </div>
    </div>

    <FormulaTools ref="formulaToolsRef" :html-source="source" :rich-math="!source" floating :hide-trigger="!source">
      <label v-if="source" style="display: grid; gap: 6px; margin-top: 8px">
        <span class="settings-label">章节正文（HTML）</span>
        <textarea v-model="html" class="editor-textarea" style="border-radius: 8px" rows="12" />
      </label>
      <div
        v-else
        ref="body"
        class="editable-body"
        contenteditable="true"
        role="textbox"
        aria-label="章节正文"
        aria-multiline="true"
        @input="syncHtmlFromDom"
        @mouseup="syncActiveCodeBlock"
        @keyup="syncActiveCodeBlock"
        @keydown="onRichKeydown"
        @paste="paste"
        @drop.prevent
        @mousedown="onRichMousedown"
        @click="onRichClick"
      />
    </FormulaTools>
  </div>
</template>
