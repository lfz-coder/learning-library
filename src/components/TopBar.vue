<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CodeFontMode, DictionarySettings, FontFamilyMode, LineHeightMode, ObjectAnnotateSettings, StartupViewMode, ThemeMode } from '../composables/useTheme'
import type { ExportPopoverController } from '../composables/useExportPopover'
import { isTauriDesktop } from '../lib/desktopBridge'
import AppIcon from './AppIcon.vue'
import ExportPopover from './ExportPopover.vue'
import ReadingSettings from './ReadingSettings.vue'

defineProps<{
  viewMode?: StartupViewMode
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
const soundEnabled = defineModel<boolean>('soundEnabled', { required: true })
const soundVolume = defineModel<number>('soundVolume', { default: 1 })
const startupView = defineModel<StartupViewMode>('startupView', { default: 'home' })

const emit = defineEmits<{
  'go-home': []
  'continue-reading': []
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
const isMacDesktop = isTauriDesktop() && isMac
</script>
<template>
  <header
    class="app-bar"
    :class="{ 'is-mobile-hidden': mobileHidden, 'is-mac-desktop': isMacDesktop }"
    :data-tauri-drag-region="isMacDesktop ? '' : undefined"
  >
    <div class="bar-left" :data-tauri-drag-region="isMacDesktop ? '' : undefined">
      <button
        v-if="viewMode !== 'home'"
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
      <button
        v-if="viewMode !== 'home'"
        type="button"
        class="top-btn top-btn-home"
        aria-label="返回书房"
        title="返回书房首页"
        @click="emit('go-home')"
      >
        <AppIcon name="home" :size="15" />
        <span class="top-btn-label">书房</span>
      </button>
      <div class="wordmark" :data-tauri-drag-region="isMacDesktop ? '' : undefined">
        <span class="book-mark koma-brand-mark" aria-hidden="true">
          <svg viewBox="0 0 28 28" width="22" height="22" fill="none">
            <rect x="1" y="1" width="26" height="26" rx="7" fill="#FBF2E3" stroke="#3A322C" stroke-width="1.4"/>
            <path d="M5.5 10.2C8 9.2 11.4 9.5 14 11V20.5C11.4 19 8 18.7 5.5 19.7V10.2Z" fill="#FFFDF8" stroke="#3A322C" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M14 11C16.6 9.5 20 9.2 22.5 10.2V19.7C20 18.7 16.6 19 14 20.5V11Z" fill="#FFFDF8" stroke="#3A322C" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M16.5 7.4H20V14.2L18.25 12.8L16.5 14.2V7.4Z" fill="#E99A7D" stroke="#3A322C" stroke-width="1.2" stroke-linejoin="round"/>
            <path d="M7.8 13.4H11.6M7.8 16H10.6" stroke="#8FA98E" stroke-width="1.4" stroke-linecap="round"/>
          </svg>
        </span>
        <span class="wordmark-text">阅格 <small class="wordmark-en">Koma</small></span>
      </div>
      <div class="mobile-bar-title" :title="chapterTitle || sourceName || '阅格 Koma'">
        {{ chapterTitle || sourceName || '阅格 Koma' }}
      </div>
      <div v-if="viewMode !== 'home' && sourceName" class="breadcrumb" aria-label="当前位置" :data-tauri-drag-region="isMacDesktop ? '' : undefined">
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
        v-if="viewMode === 'home' && sourceName"
        type="button"
        class="top-btn top-btn-accent"
        aria-label="继续阅读"
        @click="emit('continue-reading')"
      >
        <AppIcon name="book-open" :size="15" />
        <span class="top-btn-label">继续阅读</span>
      </button>

      <button
        v-if="viewMode !== 'home' && editing"
        type="button"
        class="top-btn"
        @click="emit('cancel-edit')"
      >
        <AppIcon name="close" :size="15" />
        <span class="top-btn-label">退出编辑</span>
      </button>
      <template v-else-if="viewMode !== 'home' && canEdit">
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
        v-model:sound-enabled="soundEnabled"
        v-model:sound-volume="soundVolume"
        v-model:startup-view="startupView"
        @reset="emit('reset-appearance')"
        @open-change="emit('settings-open-change', $event)"
      />

      <ExportPopover
        v-if="viewMode !== 'home' && showExport && exportController"
        :controller="exportController"
      />

      <button
        v-if="viewMode === 'home' || !leftOpen"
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
        v-if="viewMode !== 'home'"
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
