<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CodeFontMode, DictionarySettings, FontFamilyMode, LineHeightMode, ObjectAnnotateSettings, ThemeMode } from '../composables/useTheme'
import type { ExportPopoverController } from '../composables/useExportPopover'
import AppIcon from './AppIcon.vue'
import ExportPopover from './ExportPopover.vue'
import ReadingSettings from './ReadingSettings.vue'

defineProps<{
  sourceName: string
  chapterTitle: string
  canEdit: boolean
  editing: boolean
  leftOpen: boolean
  rightOpen: boolean
  hasRunningImport: boolean
  showExport?: boolean
  exportController?: ExportPopoverController
  mobileHidden?: boolean
}>()

const theme = defineModel<ThemeMode>('theme', { required: true })
const size = defineModel<string>('size', { required: true })
const measure = defineModel<string>('measure', { required: true })
const fontFamily = defineModel<FontFamilyMode>('fontFamily', { required: true })
const codeFont = defineModel<CodeFontMode>('codeFont', { required: true })
const lineHeight = defineModel<LineHeightMode>('lineHeight', { required: true })
const codeWrap = defineModel<boolean>('codeWrap', { required: true })
const focusMode = defineModel<boolean>('focusMode', { required: true })
const objectAnnotate = defineModel<ObjectAnnotateSettings>('objectAnnotate', { required: true })
const dictionary = defineModel<DictionarySettings>('dictionary', { required: true })

const emit = defineEmits<{
  'toggle-left': []
  'toggle-right': []
  'open-palette': []
  edit: []
  'cancel-edit': []
  'open-manager': []
  'reset-appearance': []
  'settings-open-change': [open: boolean]
}>()

const settingsRef = ref<InstanceType<typeof ReadingSettings>>()
const settingsOpen = computed(() => !!settingsRef.value?.isOpen)

function toggleSettings() {
  settingsRef.value?.togglePanel()
}

function closeSettings() {
  settingsRef.value?.closePanel()
}

defineExpose({ toggleSettings, closeSettings, settingsOpen })

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
</script>
<template>
  <header class="app-bar" :class="{ 'is-mobile-hidden': mobileHidden }">
    <div class="bar-left">
      <button
        type="button"
        class="top-btn top-btn-catalog-toggle"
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
      <div class="mobile-bar-title" :title="chapterTitle || sourceName || '学习资料库'">
        {{ chapterTitle || sourceName || '学习资料库' }}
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
        type="button"
        class="top-search-pill"
        aria-label="全库搜索与快捷命令"
        :title="`全库搜索与快捷命令 (${isMac ? '⌘K' : 'Ctrl+K'})`"
        @click="emit('open-palette')"
      >
        <AppIcon name="search" :size="14" />
        <span class="top-search-label">搜索…</span>
        <kbd class="top-search-kbd">{{ isMac ? '⌘K' : 'Ctrl K' }}</kbd>
      </button>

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
          class="top-btn top-btn-accent"
          aria-label="编辑章节"
          @click="emit('edit')"
        >
          <AppIcon name="edit" :size="15" />
          <span class="top-btn-label">编辑章节</span>
        </button>
      </template>

      <ReadingSettings
        ref="settingsRef"
        v-model:theme="theme"
        v-model:size="size"
        v-model:measure="measure"
        v-model:font-family="fontFamily"
        v-model:code-font="codeFont"
        v-model:line-height="lineHeight"
        v-model:code-wrap="codeWrap"
        v-model:focus-mode="focusMode"
        v-model:object-annotate="objectAnnotate"
        v-model:dictionary="dictionary"
        @reset="emit('reset-appearance')"
        @open-change="emit('settings-open-change', $event)"
      />

      <ExportPopover
        v-if="showExport && exportController"
        :controller="exportController"
      />

      <button
        v-if="!leftOpen"
        type="button"
        class="top-btn top-btn-manager-entry"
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
