<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { uploadMedia } from '../lib/noteStorage'
import { NOTE_COLORS, NOTE_STYLES, SUGGESTED_TAGS } from '../lib/noteMeta'
import { useConfirm } from '../composables/useConfirm'
import type { HostedMediaAsset, NoteColor, NoteStyle, SelectionAnchor, SelectionNote } from '../types/library'
import { formatMediaMarkdown } from '../lib/mediaApi'
import MediaInsertPopover from './MediaInsertPopover.vue'
import type { NoteSaveOptions } from '../composables/useSelectionNotes'
import FormulaTools from './FormulaTools.vue'
import NoteBody from './NoteBody.vue'
import QuoteText from './QuoteText.vue'
import SmartTextarea from './SmartTextarea.vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  quote: string
  anchor?: SelectionAnchor | null
  edit: boolean
  note?: SelectionNote
  variant?: string
  embedded?: boolean
  save: (content: string, options?: NoteSaveOptions) => Promise<void>
  remove: () => Promise<void>
  updateMeta?: (patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>) => Promise<void>
}>()

const emit = defineEmits<{
  close: []
  'editing-change': [value: boolean]
  'busy-change': [value: boolean]
}>()

const { confirm } = useConfirm()
const draft = ref(props.note?.content ?? '')
const color = ref<NoteColor>(props.note?.color ?? 'amber')
const style = ref<NoteStyle>(props.note?.style ?? 'highlight')
const showMediaPopover = ref(false)

function insertNoteMedia(asset: HostedMediaAsset) {
  draft.value += `\n${formatMediaMarkdown(asset)}\n`
  showMediaPopover.value = false
}
const tags = ref<string[]>([...(props.note?.tags ?? [])])
const cloze = ref(Boolean(props.note?.cloze))
const customTag = ref('')
const tagPickerOpen = ref(false)
const readingCustomTag = ref('')
const readingTagInputRef = ref<HTMLInputElement>()
const editing = ref(props.edit || !props.note || !props.note.content.trim())
const busy = ref(false)
const error = ref('')
const inputRef = ref<InstanceType<typeof SmartTextarea>>()
const quoteEl = ref<HTMLElement>()
const quoteExpanded = ref(false)
const quoteOverflow = ref(false)

function sameTags(a: string[], b: string[]) {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

const isDirty = computed(() => {
  if (!editing.value) return false
  const baseline = props.note?.content ?? ''
  const baseColor = props.note?.color ?? 'amber'
  const baseStyle = props.note?.style ?? 'highlight'
  const baseTags = props.note?.tags ?? []
  const baseCloze = Boolean(props.note?.cloze)
  return (
    draft.value !== baseline ||
    color.value !== baseColor ||
    style.value !== baseStyle ||
    cloze.value !== baseCloze ||
    !sameTags(tags.value, baseTags)
  )
})

function toggleTag(tag: string) {
  if (tags.value.includes(tag)) {
    tags.value = tags.value.filter(t => t !== tag)
  } else {
    tags.value = [...tags.value, tag]
  }
}

function addCustomTag() {
  const cleaned = customTag.value.trim().slice(0, 40)
  customTag.value = ''
  if (!cleaned || tags.value.includes(cleaned)) return
  tags.value = [...tags.value, cleaned]
}

function toggleReadingTagPicker() {
  tagPickerOpen.value = !tagPickerOpen.value
  if (tagPickerOpen.value) {
    void nextTick(() => readingTagInputRef.value?.focus())
  }
}

function persistReadingMeta(patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>) {
  if (!props.note || !props.updateMeta) return
  void props.updateMeta(patch)
}

function toggleReadingTag(tag: string) {
  const next = tags.value.includes(tag) ? tags.value.filter(t => t !== tag) : [...tags.value, tag]
  tags.value = next
  persistReadingMeta({ tags: next })
}

function removeReadingTag(tag: string) {
  const next = tags.value.filter(t => t !== tag)
  tags.value = next
  persistReadingMeta({ tags: next })
}

function addReadingCustomTag() {
  const cleaned = readingCustomTag.value.trim().slice(0, 40)
  readingCustomTag.value = ''
  if (!cleaned || tags.value.includes(cleaned)) return
  const next = [...tags.value, cleaned]
  tags.value = next
  persistReadingMeta({ tags: next })
}

function setReadingColor(nextColor: NoteColor) {
  if (color.value === nextColor) return
  color.value = nextColor
  persistReadingMeta({ color: nextColor })
}

function toggleReadingCloze() {
  const next = !cloze.value
  cloze.value = next
  persistReadingMeta({ cloze: next })
}

function submitSave() {
  return action(
    () => props.save(draft.value, { color: color.value, style: style.value, tags: tags.value, cloze: cloze.value }),
    true,
  )
}

watch(editing, val => {
  if (val) tagPickerOpen.value = false
  emit('editing-change', val)
}, { immediate: true })
watch(busy, val => emit('busy-change', val), { immediate: true })
watch(
  () => props.note,
  next => {
    if (!next || editing.value) return
    draft.value = next.content
    color.value = next.color ?? 'amber'
    style.value = next.style ?? 'highlight'
    tags.value = [...(next.tags ?? [])]
    cloze.value = Boolean(next.cloze)
  },
)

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

function handleNoteViewDblClick(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('.code-copy-button')) return
  enterEdit()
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
  color.value = props.note.color ?? 'amber'
  style.value = props.note.style ?? 'highlight'
  tags.value = [...(props.note.tags ?? [])]
  cloze.value = Boolean(props.note.cloze)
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
        <QuoteText :quote="quote" :anchor="anchor ?? note?.anchor" variant="default" />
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
      <div class="note-meta-controls">
        <div class="note-meta-row">
          <div class="toolbar-swatches" role="group" aria-label="标注颜色">
            <button
              v-for="c in NOTE_COLORS"
              :key="c.id"
              type="button"
              class="hl-swatch-btn"
              :data-color="c.id"
              :class="{ active: color === c.id }"
              :aria-pressed="color === c.id"
              :aria-label="`颜色：${c.label}`"
              :title="`${c.label} · ${c.hint}`"
              @click="color = c.id"
            />
          </div>
          <div class="toolbar-styles" role="group" aria-label="标注样式">
            <button
              v-for="s in NOTE_STYLES"
              :key="s.id"
              type="button"
              class="toolbar-icon-btn"
              :class="{ active: style === s.id }"
              :aria-pressed="style === s.id"
              :aria-label="`样式：${s.label}`"
              :title="s.label"
              @click="style = s.id"
            >
              <AppIcon :name="s.id === 'highlight' ? 'highlighter' : s.id === 'underline' ? 'underline' : 'wavy'" :size="13" />
            </button>
          </div>
          <button
            type="button"
            class="toolbar-action-btn note-cloze-toggle"
            :class="{ active: cloze }"
            :aria-pressed="cloze"
            title="开启自测模式时自动遮罩该选区"
            @click="cloze = !cloze"
          >
            <AppIcon name="eye-off" :size="13" />
            <span>挖空自测</span>
          </button>
          <input
            v-model="customTag"
            type="text"
            class="note-tag-input"
            aria-label="添加自定义标签"
            placeholder="+ 自定义标签，回车"
            @keydown.enter.prevent="addCustomTag"
          />
        </div>
        <div class="tag-chip-row" aria-label="标注标签">
          <button
            v-for="t in SUGGESTED_TAGS"
            :key="t"
            type="button"
            class="tag-chip"
            :class="{ active: tags.includes(t) }"
            :aria-pressed="tags.includes(t)"
            @click="toggleTag(t)"
          >
            #{{ t }}
          </button>
          <button
            v-for="t in tags.filter(x => !SUGGESTED_TAGS.includes(x))"
            :key="'custom-' + t"
            type="button"
            class="tag-chip active"
            :aria-label="`移除标签 ${t}`"
            @click="toggleTag(t)"
          >
            #{{ t }} ×
          </button>
        </div>
      </div>

      <FormulaTools>
        <SmartTextarea
          ref="inputRef"
          v-model="draft"
          enable-markdown-shortcuts
          aria-label="便利贴内容"
          placeholder="支持 Markdown、$ 自动配对公式、\ 补全符号、/ 快捷排版，或直接粘贴图片（Cmd/Ctrl+Enter 保存）。"
          @paste="paste"
          @keydown.ctrl.enter.prevent="submitSave()"
          @keydown.meta.enter.prevent="submitSave()"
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
          <div class="toolbar-popover-anchor">
            <button
              type="button"
              class="btn-ghost btn-sm"
              :disabled="busy"
              aria-label="插入媒体"
              :aria-expanded="showMediaPopover"
              @click="showMediaPopover = !showMediaPopover"
            >
              <AppIcon name="image" :size="13" />
              <span>插入媒体</span>
            </button>
            <MediaInsertPopover
              v-if="showMediaPopover"
              mode="note"
              :disabled="busy"
              @insert="insertNoteMedia"
              @close="showMediaPopover = false"
            />
          </div>
          <button v-if="!embedded && note" type="button" class="btn-ghost btn-sm" :disabled="busy" @click="deleteNote">删除便利贴</button>
        </div>
        <div class="manage-actions">
          <button v-if="embedded && note" type="button" class="btn-ghost btn-sm" :disabled="busy" @click="void exitEdit()">
            取消
          </button>
          <button
            type="button"
            class="btn-primary btn-sm"
            :disabled="busy"
            @click="submitSave()"
          >
            保存
          </button>
        </div>
      </footer>
    </template>

    <template v-else>
      <div v-if="note" class="note-reading-meta-bar" aria-label="便利贴标签与属性">
        <div class="note-reading-meta-row">
          <div class="note-reading-tags-group">
            <span v-for="t in tags" :key="t" class="note-reading-tag-pill">
              <span>#{{ t }}</span>
              <button
                type="button"
                class="note-reading-tag-remove"
                :aria-label="`移除标签 ${t}`"
                title="移除标签"
                @click="removeReadingTag(t)"
              >
                ×
              </button>
            </span>
            <button
              type="button"
              class="note-reading-tag-add"
              :class="{ active: tagPickerOpen }"
              :aria-expanded="tagPickerOpen"
              @click="toggleReadingTagPicker"
            >
              + 标签
            </button>
          </div>
          <div class="note-reading-quick-props">
            <div class="toolbar-swatches note-reading-swatches" role="group" aria-label="快捷改色">
              <button
                v-for="c in NOTE_COLORS"
                :key="c.id"
                type="button"
                class="hl-swatch-btn"
                :data-color="c.id"
                :class="{ active: color === c.id }"
                :aria-pressed="color === c.id"
                :aria-label="`改为${c.label}`"
                :title="`${c.label} · ${c.hint}`"
                @click="setReadingColor(c.id)"
              />
            </div>
            <button
              type="button"
              class="note-reading-cloze-btn"
              :class="{ active: cloze }"
              :aria-pressed="cloze"
              title="开启自测模式时自动遮罩该选区"
              @click="toggleReadingCloze"
            >
              <AppIcon name="eye-off" :size="12" />
              <span>挖空自测</span>
            </button>
          </div>
        </div>
        <div v-if="tagPickerOpen" class="note-reading-tag-picker" role="group" aria-label="选择或添加标签">
          <div class="note-reading-tag-presets">
            <button
              v-for="t in SUGGESTED_TAGS"
              :key="t"
              type="button"
              class="tag-chip"
              :class="{ active: tags.includes(t) }"
              :aria-pressed="tags.includes(t)"
              @click="toggleReadingTag(t)"
            >
              #{{ t }}
            </button>
          </div>
          <input
            ref="readingTagInputRef"
            v-model="readingCustomTag"
            type="text"
            class="note-reading-tag-input"
            aria-label="自定义标签"
            placeholder="输入标签，回车添加"
            @keydown.enter.prevent="addReadingCustomTag"
            @keydown.esc.stop="tagPickerOpen = false"
          />
        </div>
      </div>
      <div class="passage-note-view" title="双击进入编辑" @dblclick="handleNoteViewDblClick">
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
