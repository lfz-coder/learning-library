<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { uploadMedia } from '../lib/noteStorage'
import { useConfirm } from '../composables/useConfirm'
import type { SelectionNote } from '../types/library'
import FormulaTools from './FormulaTools.vue'
import NoteBody from './NoteBody.vue'
import QuoteText from './QuoteText.vue'
import SmartTextarea from './SmartTextarea.vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  quote: string
  edit: boolean
  note?: SelectionNote
  variant?: string
  embedded?: boolean
  save: (content: string) => Promise<void>
  remove: () => Promise<void>
}>()

const emit = defineEmits<{
  close: []
  'editing-change': [value: boolean]
  'busy-change': [value: boolean]
}>()

const { confirm } = useConfirm()
const draft = ref(props.note?.content ?? '')
const editing = ref(props.edit || !props.note)
const busy = ref(false)
const error = ref('')
const inputRef = ref<InstanceType<typeof SmartTextarea>>()
const quoteEl = ref<HTMLElement>()
const quoteExpanded = ref(false)
const quoteOverflow = ref(false)

const isDirty = computed(() => {
  if (!editing.value) return false
  const baseline = props.note?.content ?? ''
  return draft.value !== baseline
})

watch(editing, val => emit('editing-change', val), { immediate: true })
watch(busy, val => emit('busy-change', val), { immediate: true })

function measureQuoteOverflow() {
  const el = quoteEl.value
  if (!el) return
  if (quoteExpanded.value) return
  quoteOverflow.value = el.scrollHeight > el.clientHeight + 2
}

onMounted(() => {
  if (editing.value) void nextTick(() => inputRef.value?.focus())
  void nextTick(measureQuoteOverflow)
})

watch(
  () => props.quote,
  () => {
    quoteExpanded.value = false
    void nextTick(measureQuoteOverflow)
  },
)

function enterEdit() {
  if (busy.value) return
  editing.value = true
  void nextTick(() => inputRef.value?.focus())
}

async function confirmDiscardIfDirty(): Promise<boolean> {
  if (!isDirty.value) return true
  return confirm({
    title: '放弃未保存的修改？',
    message: '当前便利贴内容尚未保存，离开后修改将会丢失。',
    confirmText: '放弃修改',
    danger: true,
  })
}

async function exitEdit(): Promise<boolean> {
  if (busy.value) return false
  if (!props.note) {
    const ok = await confirmDiscardIfDirty()
    if (ok) emit('close')
    return ok
  }
  const ok = await confirmDiscardIfDirty()
  if (!ok) return false
  draft.value = props.note.content
  editing.value = false
  return true
}

async function requestClose(): Promise<boolean> {
  if (busy.value) return false
  const ok = await confirmDiscardIfDirty()
  if (ok) emit('close')
  return ok
}

async function action(run: () => Promise<void>, close = false) {
  if (busy.value) return
  error.value = ''
  busy.value = true
  try {
    await run()
    if (close) emit('close')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '操作失败，请重试'
  } finally {
    busy.value = false
  }
}

async function deleteNote() {
  if (busy.value || !props.note) return
  const ok = await confirm({
    title: '删除便利贴',
    message: '确定删除这条原文便利贴吗？删除后无法恢复。',
    confirmText: '删除',
    danger: true,
  })
  if (ok) void action(props.remove, true)
}

function attach(file: File) {
  return action(async () => {
    const url = await uploadMedia(file, file.name)
    if (!url) throw new Error('附件上传失败，请重新选择或粘贴')
    const name = file.name.replace(/[\[\]\r\n]/g, '_') || '附件'
    draft.value += '\n' + (file.type.startsWith('image/') ? '!' : '') + '[' + name + '](' + url + ')\n'
  })
}

function fileChanged(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.[0]) void attach(input.files[0])
  input.value = ''
}

function paste(event: ClipboardEvent) {
  const image = Array.from(event.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'))
  if (image) {
    event.preventDefault()
    void attach(image)
  }
}

defineExpose({
  enterEdit,
  exitEdit,
  requestClose,
  requestDelete: deleteNote,
  confirmDiscardIfDirty,
  isDirty,
})
</script>
<template>
  <section
    class="passage-editor"
    :class="{ 'passage-editor-embedded': embedded }"
    :role="embedded ? undefined : 'region'"
    :aria-label="embedded ? undefined : '原文便利贴'"
    @keydown.esc="if (!embedded && !busy) { $event.stopPropagation(); void requestClose() }"
  >
    <header v-if="!embedded">
      <strong>{{ note ? '原文便利贴' : '新建便利贴' }}</strong>
      <button type="button" class="btn-icon" aria-label="关闭便利贴" :disabled="busy" @click="void requestClose()">
        <AppIcon name="close" :size="15" />
      </button>
    </header>

    <div class="passage-quote-card" :class="{ expanded: quoteExpanded }">
      <div v-if="variant" class="passage-quote-meta">
        <span class="annotation-variant-badge">{{ variant }}</span>
      </div>
      <blockquote ref="quoteEl" :class="{ clamped: !quoteExpanded }">
        <QuoteText :quote="quote" />
      </blockquote>
      <button
        v-if="quoteOverflow || quoteExpanded"
        type="button"
        class="passage-quote-toggle"
        @click="quoteExpanded = !quoteExpanded"
      >
        <span>{{ quoteExpanded ? '收起原文' : '展开原文' }}</span>
        <AppIcon :name="quoteExpanded ? 'chevron-down' : 'chevron-right'" :size="12" />
      </button>
    </div>

    <template v-if="editing">
      <FormulaTools>
        <SmartTextarea
          ref="inputRef"
          v-model="draft"
          enable-markdown-shortcuts
          aria-label="便利贴内容"
          placeholder="支持 Markdown、$ 自动配对公式、\\ 补全符号、/ 快捷排版，或直接粘贴图片（Cmd/Ctrl+Enter 保存）。"
          @paste="paste"
          @keydown.ctrl.enter.prevent="draft.trim() && action(() => save(draft), true)"
          @keydown.meta.enter.prevent="draft.trim() && action(() => save(draft), true)"
        />
      </FormulaTools>
      <div v-if="draft.trim()" class="note-preview-box" aria-label="便利贴实时预览">
        <NoteBody :content="draft" />
      </div>
      <footer>
        <div class="manage-actions">
          <label class="attach-label">
            <AppIcon name="upload" :size="13" />
            <span>添加附件</span>
            <input type="file" :disabled="busy" @change="fileChanged" />
          </label>
          <button v-if="!embedded && note" type="button" class="btn-ghost btn-sm" :disabled="busy" @click="deleteNote">删除便利贴</button>
        </div>
        <div class="manage-actions">
          <button v-if="embedded && note" type="button" class="btn-ghost btn-sm" :disabled="busy" @click="void exitEdit()">
            取消
          </button>
          <button
            type="button"
            class="btn-primary btn-sm"
            :disabled="busy || !draft.trim()"
            @click="action(() => save(draft), true)"
          >
            保存
          </button>
        </div>
      </footer>
    </template>

    <template v-else>
      <div class="passage-note-view" title="双击进入编辑" @dblclick="enterEdit">
        <NoteBody :content="draft" />
      </div>
      <footer v-if="!embedded" class="passage-view-footer">
        <button type="button" class="btn-ghost btn-sm" :disabled="busy" @click="deleteNote">删除</button>
        <button type="button" class="btn-sm" @click="enterEdit">编辑</button>
      </footer>
    </template>

    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
