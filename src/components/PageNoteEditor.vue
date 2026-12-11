<script setup lang="ts">
import { ref, watchEffect } from 'vue'
import { renderMarkdownToHtml } from '../lib/markdown'
import { typesetSnapshot } from '../lib/math'
import { highlightCodeBlocks } from '../lib/codeHighlight'
import { type LatexSnippet } from '../lib/editorCompletions'
import { useConfirm } from '../composables/useConfirm'
import MarkdownCodeEditor from './MarkdownCodeEditor.vue'
import FormulaTools from './FormulaTools.vue'
import CommandDictionaryModal from './CommandDictionaryModal.vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  chapterTitle: string
  modelValue: string
  error: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  collapse: []
  retry: []
}>()

const { confirm } = useConfirm()
const showPreview = ref(true)
const mdInput = ref<InstanceType<typeof MarkdownCodeEditor>>()
const previewEl = ref<HTMLElement>()
const dictRef = ref<InstanceType<typeof CommandDictionaryModal>>()

watchEffect(() => {
  if (!showPreview.value || !previewEl.value) return
  previewEl.value.innerHTML = props.modelValue.trim()
    ? renderMarkdownToHtml(props.modelValue)
    : '<p style="color: var(--subtle)">在左侧输入 Markdown 或 $公式$，此处将实时渲染预览…</p>'
  typesetSnapshot(previewEl.value)
  highlightCodeBlocks(previewEl.value)
})

function insertMd(prefix: string, suffix = '', placeholder = '') {
  mdInput.value?.insertWrap(prefix, suffix, placeholder)
}

function insertFromDictionary(snippet: LatexSnippet) {
  mdInput.value?.insertSnippet(snippet)
}

async function clearNote() {
  const ok = await confirm({
    title: '清空本页笔记',
    message: '确定清空当前章节的个人学习笔记吗？',
    confirmText: '清空',
    danger: true,
  })
  if (ok) emit('update:modelValue', '')
}
</script>
<template>
  <section class="chapter-editor" aria-label="展开编辑学习笔记" @keydown.esc="emit('collapse')">
    <div class="editor-header">
      <div class="editor-header-left">
        <h2>我的学习笔记</h2>
        <span class="kind-tag">{{ chapterTitle }}</span>
        <span style="font-size: 12px; color: var(--muted)">实时自动保存到本地</span>
      </div>

      <div class="manage-actions">
        <button v-if="modelValue" type="button" class="btn-ghost btn-sm" @click="clearNote">清空本页笔记</button>
        <button type="button" class="btn-primary" @click="emit('collapse')">
          <AppIcon name="minimize" :size="14" />
          <span>收起返回阅读</span>
        </button>
      </div>
    </div>

    <p v-if="error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="btn-sm" @click="emit('retry')">重新连接</button>
    </p>

    <div>
      <div class="editor-toolbar">
        <div class="toolbar-group" role="toolbar" aria-label="笔记快捷格式">
          <button type="button" class="toolbar-btn" title="二级标题" @click="insertMd('## ', '', '笔记要点')">H2</button>
          <button type="button" class="toolbar-btn" title="三级标题" @click="insertMd('### ', '', '子标题')">H3</button>
          <button type="button" class="toolbar-btn" title="加粗" @click="insertMd('**', '**', '加粗文字')"><AppIcon name="bold" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="斜体" @click="insertMd('*', '*', '斜体文字')"><AppIcon name="italic" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="行内代码" @click="insertMd('`', '`', 'code')"><AppIcon name="code" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="代码块" @click="insertMd('\n```python\n', '\n```\n', '# 代码')">代码块</button>
          <button type="button" class="toolbar-btn" title="引用" @click="insertMd('> ', '', '引用内容')"><AppIcon name="quote" :size="14" /></button>
          <button type="button" class="toolbar-btn" title="列表" @click="insertMd('- ', '', '列表项')"><AppIcon name="list" :size="14" /></button>
        </div>
        <div class="toolbar-group">
          <button type="button" class="toolbar-btn" @click="dictRef?.open()">
            <AppIcon name="book" :size="14" />
            <span>命令字典</span>
          </button>
          <button
            type="button"
            class="toolbar-btn"
            :class="{ active: showPreview }"
            :aria-pressed="showPreview"
            @click="showPreview = !showPreview"
          >
            <AppIcon name="eye" :size="14" />
            <span>{{ showPreview ? '关闭预览' : '实时预览' }}</span>
          </button>
        </div>
      </div>

      <div class="editor-split" :class="{ 'with-preview': showPreview }">
        <FormulaTools>
          <MarkdownCodeEditor
            ref="mdInput"
            :model-value="modelValue"
            aria-label="我的学习笔记（全屏）"
            placeholder="尽情记录你的推导、代码总结与思考（支持 Markdown 实时着色、代码块高亮、$ 自动配对公式、\\ 或中文补全、/ 快捷排版）…"
            @update:model-value="emit('update:modelValue', $event)"
          />
        </FormulaTools>
        <div v-if="showPreview" ref="previewEl" class="editor-preview snapshot" aria-label="笔记实时预览" />
      </div>
    </div>

    <CommandDictionaryModal ref="dictRef" @insert="insertFromDictionary" />
  </section>
</template>
