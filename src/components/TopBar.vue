<script setup lang="ts">
import type { CodeFontMode, FontFamilyMode, LineHeightMode, ThemeMode } from '../composables/useTheme'
import AppIcon from './AppIcon.vue'
import ReadingSettings from './ReadingSettings.vue'

defineProps<{
  sourceName: string
  chapterTitle: string
  canEdit: boolean
  editing: boolean
  leftOpen: boolean
  rightOpen: boolean
  hasRunningImport: boolean
  convertEnabled?: boolean
}>()

const theme = defineModel<ThemeMode>('theme', { required: true })
const size = defineModel<string>('size', { required: true })
const measure = defineModel<string>('measure', { required: true })
const fontFamily = defineModel<FontFamilyMode>('fontFamily', { required: true })
const codeFont = defineModel<CodeFontMode>('codeFont', { required: true })
const lineHeight = defineModel<LineHeightMode>('lineHeight', { required: true })
const codeWrap = defineModel<boolean>('codeWrap', { required: true })
const focusMode = defineModel<boolean>('focusMode', { required: true })

const emit = defineEmits<{
  'toggle-left': []
  'toggle-right': []
  edit: []
  'export-chapter': []
  'cancel-edit': []
  'open-manager': []
  'open-convert': []
  'reset-appearance': []
}>()
</script>
<template>
  <header class="app-bar">
    <div class="bar-left">
      <button
        type="button"
        class="top-btn"
        :class="{ active: leftOpen }"
        aria-label="章节目录"
        aria-controls="chapter-nav"
        :aria-expanded="leftOpen"
        @click="emit('toggle-left')"
      >
        <AppIcon name="menu" :size="16" />
      </button>
      <div class="wordmark">
        <span class="book-mark" aria-hidden="true">学</span>
        <span>学习资料库</span>
      </div>
      <div v-if="sourceName" class="breadcrumb" aria-label="当前位置">
        <span class="breadcrumb-sep">/</span>
        <span class="breadcrumb-item">{{ sourceName }}</span>
        <template v-if="chapterTitle">
          <span class="breadcrumb-sep">/</span>
          <span class="breadcrumb-item breadcrumb-current">{{ chapterTitle }}</span>
        </template>
      </div>
    </div>

    <div class="bar-actions">
      <button
        v-if="editing"
        type="button"
        class="top-btn"
        @click="emit('cancel-edit')"
      >
        <AppIcon name="close" :size="15" />
        <span class="top-btn-label">退出编辑</span>
      </button>
      <template v-else-if="canEdit">
        <button
          type="button"
          class="top-btn"
          aria-label="导出本章节 Markdown"
          title="导出当前章节为 Markdown（含公式、学习笔记与便利贴）"
          @click="emit('export-chapter')"
        >
          <AppIcon name="download" :size="15" />
          <span class="top-btn-label">导出 MD</span>
        </button>
        <button
          type="button"
          class="top-btn top-btn-accent"
          aria-label="编辑章节"
          @click="emit('edit')"
        >
          <AppIcon name="edit" :size="15" />
          <span class="top-btn-label">编辑章节</span>
        </button>
      </template>

      <ReadingSettings
        v-model:theme="theme"
        v-model:size="size"
        v-model:measure="measure"
        v-model:font-family="fontFamily"
        v-model:code-font="codeFont"
        v-model:line-height="lineHeight"
        v-model:code-wrap="codeWrap"
        v-model:focus-mode="focusMode"
        @reset="emit('reset-appearance')"
      />

      <button
        v-if="convertEnabled"
        type="button"
        class="top-btn"
        aria-label="转换与导出"
        title="转换为 PDF / DOCX / EPUB / HWPX 等格式（⌘⇧E）"
        @click="emit('open-convert')"
      >
        <AppIcon name="convert" :size="15" />
        <span class="top-btn-label">转换</span>
      </button>

      <button
        type="button"
        class="top-btn"
        aria-label="资料管理"
        @click="emit('open-manager')"
      >
        <AppIcon name="database" :size="15" />
        <span class="top-btn-label">资料管理</span>
        <span v-if="hasRunningImport" class="live-dot" title="有正在进行的导入任务" />
      </button>

      <button
        type="button"
        class="top-btn"
        :class="{ active: rightOpen }"
        aria-label="学习伴侣栏"
        aria-controls="companion-panel"
        :aria-expanded="rightOpen"
        @click="emit('toggle-right')"
      >
        <AppIcon name="panel-right" :size="16" />
      </button>
    </div>
  </header>
</template>
