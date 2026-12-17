<script setup lang="ts">
import { computed, ref } from 'vue'
import type { SelectionNote } from '../types/library'
import type { Passage } from '../lib/selectionAnchor'
import type { NoteSaveOptions } from '../composables/useSelectionNotes'
import FloatingPaperSheet from './FloatingPaperSheet.vue'
import NoteEditor from './NoteEditor.vue'
import QuoteText from './QuoteText.vue'
import AppIcon from './AppIcon.vue'

export interface StickyNoteDraft {
  key: number
  passage: Passage | null
  note?: SelectionNote
  edit?: boolean
}

const props = defineProps<{
  draft: StickyNoteDraft | null
  notes: SelectionNote[]
  noteVariants?: Record<string, string>
  saveSelection: (passage: Passage | null, content: string, existing?: SelectionNote, options?: NoteSaveOptions) => Promise<void>
  removeSelection: (id: string) => Promise<void>
  updateSelectionMeta: (note: SelectionNote, patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>) => Promise<void>
}>()

const emit = defineEmits<{
  close: []
  navigate: [note: SelectionNote]
  locate: [note: SelectionNote]
}>()

const editorRef = ref<InstanceType<typeof NoteEditor>>()
const isEditing = ref(false)
const isBusy = ref(false)

const activeQuote = computed(() => props.draft?.passage?.quote ?? props.draft?.note?.quote ?? '')
const activeAnchor = computed(() => props.draft?.passage?.anchor ?? props.draft?.note?.anchor ?? null)
const activeVariant = computed(() => (props.draft?.note ? props.noteVariants?.[props.draft.note.id] : undefined))

const currentIndex = computed(() => {
  const id = props.draft?.note?.id
  if (!id) return -1
  return props.notes.findIndex(n => n.id === id)
})

const hasPrev = computed(() => currentIndex.value > 0)
const hasNext = computed(() => currentIndex.value >= 0 && currentIndex.value < props.notes.length - 1)

async function handleClose() {
  if (isBusy.value) return
  if (editorRef.value) {
    await editorRef.value.requestClose()
    return
  }
  emit('close')
}

async function stepNote(delta: -1 | 1) {
  if (isBusy.value || currentIndex.value < 0) return
  const nextNote = props.notes[currentIndex.value + delta]
  if (!nextNote) return
  if (editorRef.value) {
    const ok = await editorRef.value.confirmDiscardIfDirty()
    if (!ok) return
  }
  emit('navigate', nextNote)
}

function toggleEditMode() {
  if (isBusy.value || !editorRef.value) return
  if (isEditing.value) {
    void editorRef.value.exitEdit()
  } else {
    editorRef.value.enterEdit()
  }
}

function handleDelete() {
  if (isBusy.value || !editorRef.value) return
  void editorRef.value.requestDelete()
}

function saveDraft(content: string, options?: NoteSaveOptions) {
  const active = props.draft!
  return props.saveSelection(active.passage, content, active.note, options)
}

function removeDraft() {
  return props.removeSelection(props.draft!.note!.id)
}

function updateDraftMeta(patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>) {
  const note = props.draft?.note
  if (!note) return Promise.resolve()
  return props.updateSelectionMeta(note, patch)
}
</script>
<template>
  <FloatingPaperSheet
    :open="!!draft"
    :content-key="draft?.key"
    label="原文便利贴"
    :default-width="640"
    :min-width="440"
    :max-width="860"
    max-height="78vh"
    :max-height-ratio="0.78"
    tone="warm"
    :close-disabled="isBusy"
    shell-class="sticky-sheet-shell"
    header-class="sticky-sheet-header"
    body-class="sticky-sheet-body"
    @close="void handleClose()"
  >
    <template #header-left>
      <span v-if="draft && !draft.note" class="sticky-sheet-badge">新建便利贴</span>
      <span class="sticky-sheet-quote-summary">
        <QuoteText :quote="activeQuote" :anchor="activeAnchor" variant="single-line" />
      </span>
      <button
        v-if="draft?.note"
        type="button"
        class="sticky-sheet-locate-btn"
        data-no-drag
        title="定位回原文位置"
        aria-label="定位回原文"
        @click="emit('locate', draft.note)"
      >
        <AppIcon name="locate" :size="13" />
        <span>定位原文</span>
      </button>
    </template>

    <template #header-right>
      <div v-if="draft?.note && currentIndex >= 0" class="sticky-sheet-nav" role="group" aria-label="切换便利贴">
        <button
          type="button"
          class="btn-icon floating-sheet-icon-btn"
          aria-label="上一条便利贴"
          title="上一条"
          :disabled="!hasPrev || isBusy"
          @click="void stepNote(-1)"
        >
          <AppIcon name="chevron-left" :size="14" />
        </button>
        <span class="sticky-sheet-counter">{{ currentIndex + 1 }} / {{ notes.length }}</span>
        <button
          type="button"
          class="btn-icon floating-sheet-icon-btn"
          aria-label="下一条便利贴"
          title="下一条"
          :disabled="!hasNext || isBusy"
          @click="void stepNote(1)"
        >
          <AppIcon name="chevron-right" :size="14" />
        </button>
      </div>

      <button
        v-if="draft?.note"
        type="button"
        class="btn-ghost btn-sm sticky-sheet-mode-btn"
        :disabled="isBusy"
        @click="toggleEditMode"
      >
        <AppIcon :name="isEditing ? 'eye' : 'edit'" :size="13" />
        <span>{{ isEditing ? '阅读' : '编辑' }}</span>
      </button>

      <button
        v-if="draft?.note"
        type="button"
        class="btn-icon floating-sheet-icon-btn sticky-sheet-delete-btn"
        aria-label="删除"
        title="删除便利贴"
        :disabled="isBusy"
        @click="handleDelete"
      >
        <AppIcon name="trash" :size="14" />
      </button>

      <button
        type="button"
        class="btn-icon floating-sheet-icon-btn"
        aria-label="关闭便利贴"
        title="关闭 (Esc)"
        :disabled="isBusy"
        @click="void handleClose()"
      >
        <AppIcon name="close" :size="15" />
      </button>
    </template>

    <NoteEditor
      v-if="draft"
      ref="editorRef"
      :key="draft.key"
      embedded
      :quote="activeQuote"
      :anchor="activeAnchor"
      :edit="Boolean(draft.passage || draft.edit)"
      :note="draft.note"
      :variant="activeVariant"
      :save="saveDraft"
      :remove="removeDraft"
      :update-meta="updateDraftMeta"
      @close="emit('close')"
      @editing-change="isEditing = $event"
      @busy-change="isBusy = $event"
    />
  </FloatingPaperSheet>
</template>
