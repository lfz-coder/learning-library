<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import DOMPurify from 'dompurify'
import { CODE_LANGUAGE_OPTIONS, detectCodeLanguage, extractPreText } from '../lib/codeHighlight'
import FormulaTools from './FormulaTools.vue'
import AppIcon from './AppIcon.vue'
import AppSelect from './AppSelect.vue'

const html = defineModel<string>({ required: true })
const source = ref(false)
const body = ref<HTMLElement>()
const codeLang = ref('python')
let activePre: HTMLElement | null = null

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
    html.value = body.value.innerHTML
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
  if (body.value) html.value = body.value.innerHTML
}

function exec(cmd: string, value?: string) {
  if (!body.value) return
  body.value.focus()
  document.execCommand(cmd, false, value)
  html.value = body.value.innerHTML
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
  html.value = body.value.innerHTML
}

function onRichKeydown(event: KeyboardEvent) {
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
  html.value = body.value.innerHTML
}

onMounted(render)
watch(source, render, { flush: 'post' })
watch(
  html,
  next => {
    if (!source.value && body.value && body.value.innerHTML !== next) {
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

    <FormulaTools :html-source="source">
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
        @input="html = body!.innerHTML"
        @mouseup="syncActiveCodeBlock"
        @keyup="syncActiveCodeBlock"
        @keydown="onRichKeydown"
        @paste="paste"
        @drop.prevent
        @click="($event.target as Element).closest('a') && $event.preventDefault()"
      />
    </FormulaTools>
  </div>
</template>
