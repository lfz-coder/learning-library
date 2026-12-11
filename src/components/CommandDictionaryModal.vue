<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  LATEX_CATEGORIES,
  searchLatexDictionary,
  SLASH_COMMANDS,
  useCommandDictionary,
  type LatexCategory,
  type LatexSnippet,
} from '../lib/editorCompletions'
import { formulaPreview } from '../lib/math'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{
  insert: [snippet: LatexSnippet]
}>()

const { allCommands, addCustomCommand, removeCustomCommand } = useCommandDictionary()
const { showToast } = useToast()

const dialog = ref<HTMLDialogElement>()
const query = ref('')
const category = ref<'全部' | LatexCategory>('全部')
const adding = ref(false)
const customCmd = ref('')
const customLabel = ref('')
const customInsert = ref('')

const filtered = computed(() => {
  const byCat =
    category.value === '全部'
      ? allCommands.value
      : allCommands.value.filter(item => item.category === category.value)
  return searchLatexDictionary(byCat, query.value)
})

const customPreview = computed(() => {
  if (!customInsert.value.trim()) return { html: '', error: '' }
  try {
    return { html: formulaPreview(customInsert.value, false), error: '' }
  } catch (e) {
    return { html: '', error: e instanceof Error ? e.message.replace('KaTeX parse error: ', '') : '公式语法错误' }
  }
})

function renderPreview(tex: string) {
  try {
    return formulaPreview(tex, false)
  } catch {
    return tex
  }
}

function open() {
  if (dialog.value && !dialog.value.open) dialog.value.showModal()
}
function close() {
  dialog.value?.close()
}

function pick(item: LatexSnippet) {
  emit('insert', item)
  close()
}

function saveCustom() {
  if (!customCmd.value.trim() || !customInsert.value.trim() || customPreview.value.error) return
  addCustomCommand({
    cmd: customCmd.value,
    label: customLabel.value,
    insert: customInsert.value,
  })
  showToast(`已添加到命令字典：${customCmd.value.startsWith('\\') ? customCmd.value : '\\' + customCmd.value}`, 'success')
  customCmd.value = ''
  customLabel.value = ''
  customInsert.value = ''
  adding.value = false
  category.value = '自定义'
}

defineExpose({ open, close })
</script>
<template>
  <dialog
    ref="dialog"
    class="library-dialog dict-dialog"
    aria-label="公式与命令字典"
    @click="($event.target === dialog) && close()"
  >
    <div class="dialog-shell">
      <header class="dialog-header">
        <div>
          <h2>公式与命令字典</h2>
          <small style="color: var(--muted)">在 $…$ 中输入 \、英文缩写或中文关键词均可自动匹配，也可点击下方卡片直接插入</small>
        </div>
        <button type="button" class="btn-ghost" @click="close">
          <span>关闭</span>
          <AppIcon name="close" :size="15" />
        </button>
      </header>

      <div class="dialog-body">
        <div class="source-toolbar">
          <div class="search-box" style="max-width: 300px">
            <AppIcon name="search" :size="14" />
            <input
              v-model="query"
              type="search"
              aria-label="搜索命令字典"
              placeholder="搜 \frac、分数、矩阵、softmax、注意力…"
            />
          </div>
          <button type="button" class="btn-primary btn-sm" @click="adding = !adding">
            <AppIcon name="plus" :size="14" />
            <span>{{ adding ? '收起自定义' : '添加自定义命令' }}</span>
          </button>
        </div>

        <form v-if="adding" class="source-form" @submit.prevent="saveCustom">
          <div class="source-form-grid">
            <label>触发命令（如 \ce 或 ce）<input v-model="customCmd" required placeholder="\ce" /></label>
            <label>中文说明<input v-model="customLabel" placeholder="例如：交叉熵损失" /></label>
          </div>
          <label>LaTeX 模板<input v-model="customInsert" required placeholder="-\sum_i y_i \log \hat{y}_i" /></label>
          <p v-if="customPreview.error" role="alert">{{ customPreview.error }}</p>
          <div v-else-if="customPreview.html" class="formula-preview" v-html="customPreview.html" />
          <div class="manage-actions" style="justify-content: flex-end">
            <button type="button" class="btn-ghost btn-sm" @click="adding = false">取消</button>
            <button type="submit" class="btn-primary btn-sm" :disabled="!customCmd.trim() || !customInsert.trim() || !!customPreview.error">
              保存到字典
            </button>
          </div>
        </form>

        <div class="dict-cats" role="tablist" aria-label="命令分类">
          <button
            v-for="cat in LATEX_CATEGORIES"
            :key="cat"
            type="button"
            role="tab"
            class="btn-sm"
            :class="category === cat ? 'btn-primary' : 'btn-ghost'"
            :aria-selected="category === cat"
            @click="category = cat"
          >
            {{ cat }}
          </button>
        </div>

        <div v-if="filtered.length" class="dict-grid">
          <div
            v-for="item in filtered"
            :key="item.id || item.cmd"
            class="dict-card"
            role="button"
            tabindex="0"
            @click="pick(item)"
            @keydown.enter.prevent="pick(item)"
          >
            <div class="dict-card-preview" v-html="renderPreview(item.previewTex)" />
            <div class="dict-card-info">
              <code>{{ item.cmd }}</code>
              <span>{{ item.label }}</span>
            </div>
            <button
              v-if="item.custom && item.id"
              type="button"
              class="dict-del-btn"
              aria-label="删除自定义命令"
              title="删除自定义命令"
              @click.stop="removeCustomCommand(item.id)"
            >
              <AppIcon name="trash" :size="12" />
            </button>
          </div>
        </div>
        <p v-else class="companion-empty">没有找到匹配的命令，可以点击右上角「添加自定义命令」。</p>

        <details style="border-top: 1px solid var(--line); padding-top: 10px">
          <summary style="font-size: 13px; color: var(--muted)">Markdown 斜杠命令速查（行首输入 / 触发）</summary>
          <div class="dict-slash-list">
            <div v-for="s in SLASH_COMMANDS" :key="s.cmd" class="dict-slash-item">
              <span class="smart-slash-badge">/{{ s.cmd }}</span>
              <div>
                <strong>{{ s.label }}</strong>
                <small style="display: block; color: var(--muted)">{{ s.desc }}</small>
              </div>
            </div>
          </div>
        </details>
      </div>
    </div>
  </dialog>
</template>
