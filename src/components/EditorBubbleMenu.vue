<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { Editor } from '@tiptap/vue-3'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  open: boolean
  editor: Editor | null | undefined
  anchorX: number
  anchorTop: number
  anchorBottom: number
}>()

const emit = defineEmits<{
  formula: []
}>()

const editingLink = ref(false)
const linkInput = ref('')
const linkInputEl = ref<HTMLInputElement>()

watch(
  () => props.open,
  isOpen => {
    if (!isOpen) {
      editingLink.value = false
    }
  },
)

const barStyle = computed(() => {
  const estWidth = editingLink.value ? 290 : 284
  const estHeight = 38
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
  const pad = 12

  const left = Math.max(pad, Math.min(props.anchorX - estWidth / 2, vw - estWidth - pad))
  const placeBelow = props.anchorTop < estHeight + 18
  const top = placeBelow ? props.anchorBottom + 8 : props.anchorTop - estHeight - 8

  return {
    left: `${Math.round(left)}px`,
    top: `${Math.round(Math.max(pad, top))}px`,
  }
})

function openLinkEditor() {
  if (!props.editor) return
  linkInput.value = String(props.editor.getAttributes('link').href || '')
  editingLink.value = true
  void nextTick(() => linkInputEl.value?.focus())
}

function applyLink() {
  if (!props.editor) return
  const url = linkInput.value.trim()
  if (!url) {
    props.editor.chain().focus().unsetLink().run()
  } else {
    props.editor.chain().focus().extendMarkRange('link').setLink({ href: url }).run()
  }
  editingLink.value = false
}

function cancelLink() {
  editingLink.value = false
  props.editor?.commands.focus()
}
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open && editor"
      class="editor-bubble-menu"
      :style="barStyle"
      role="toolbar"
      aria-label="选区快捷格式栏"
    >
      <template v-if="!editingLink">
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('bold') }"
          title="加粗"
          aria-label="加粗"
          @mousedown.prevent
          @click="editor.chain().focus().toggleBold().run()"
        >
          <AppIcon name="bold" :size="13" />
        </button>
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('italic') }"
          title="斜体"
          aria-label="斜体"
          @mousedown.prevent
          @click="editor.chain().focus().toggleItalic().run()"
        >
          <AppIcon name="italic" :size="13" />
        </button>
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('underline') }"
          title="下划线"
          aria-label="下划线"
          @mousedown.prevent
          @click="editor.chain().focus().toggleUnderline().run()"
        >
          <AppIcon name="underline" :size="13" />
        </button>
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('strike') }"
          title="删除线"
          aria-label="删除线"
          @mousedown.prevent
          @click="editor.chain().focus().toggleStrike().run()"
        >
          <AppIcon name="strikethrough" :size="13" />
        </button>
        <span class="bubble-divider" aria-hidden="true" />
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('code') }"
          title="行内代码"
          aria-label="行内代码"
          @mousedown.prevent
          @click="editor.chain().focus().toggleCode().run()"
        >
          <AppIcon name="code" :size="13" />
        </button>
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('highlight') }"
          title="高亮"
          aria-label="高亮"
          @mousedown.prevent
          @click="editor.chain().focus().toggleHighlight().run()"
        >
          <AppIcon name="highlighter" :size="13" />
        </button>
        <button
          type="button"
          class="bubble-btn"
          :class="{ active: editor.isActive('link') }"
          title="链接"
          aria-label="链接"
          @mousedown.prevent
          @click="openLinkEditor"
        >
          <AppIcon name="link" :size="13" />
        </button>
        <span class="bubble-divider" aria-hidden="true" />
        <button
          type="button"
          class="bubble-btn bubble-formula-btn"
          title="转为或插入公式"
          aria-label="公式"
          @mousedown.prevent
          @click="emit('formula')"
        >
          <span aria-hidden="true">ƒ</span>
        </button>
      </template>
      <div v-else class="bubble-link-form">
        <input
          ref="linkInputEl"
          v-model="linkInput"
          type="url"
          class="bubble-link-input"
          placeholder="https:// 或 #锚点"
          aria-label="链接地址"
          @keydown.enter.prevent="applyLink"
          @keydown.esc.prevent="cancelLink"
        />
        <button type="button" class="bubble-link-apply" @mousedown.prevent @click="applyLink">确定</button>
        <button type="button" class="bubble-btn" title="取消" aria-label="取消" @mousedown.prevent @click="cancelLink">
          <AppIcon name="close" :size="12" />
        </button>
      </div>
    </div>
  </Teleport>
</template>
