<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useStoragePaths } from '../composables/useStoragePaths'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const {
  storageInfo,
  loading,
  saving,
  loadError,
  canOpenInFinder,
  refresh,
  saveExportPath,
  clearExportPath,
  openInFinder,
} = useStoragePaths()
const { showToast } = useToast()

const exportInput = ref('')
const createIfMissing = ref(true)
const feedbackText = ref('')
const feedbackTone = ref<'success' | 'error' | ''>('')
const copiedKey = ref<'dataDir' | 'contentDir' | ''>('')
let copiedTimer: number | undefined

const isDirectoryMode = computed(() => storageInfo.value?.exportMode === 'directory')
const hasConfiguredExportDir = computed(() => Boolean(storageInfo.value?.defaultExportDir))

watch(
  () => storageInfo.value?.defaultExportDir,
  val => {
    if (typeof val === 'string') {
      exportInput.value = val
    }
  },
  { immediate: true },
)

onMounted(() => {
  void refresh(true)
})

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes === null || Number.isNaN(bytes)) return '—'
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

function sourceLabel(source?: 'default' | 'env', envVar?: string): string {
  if (source === 'env') return envVar ? `环境变量 ${envVar}` : '环境变量'
  return '默认路径'
}

async function copyPath(key: 'dataDir' | 'contentDir', text?: string) {
  if (!text) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
    }
    copiedKey.value = key
    if (copiedTimer) window.clearTimeout(copiedTimer)
    copiedTimer = window.setTimeout(() => {
      copiedKey.value = ''
    }, 1800)
  } catch {
    showToast('复制路径失败，请手动选中复制', 'error')
  }
}

function applySuggestion(path: string) {
  exportInput.value = path
  feedbackText.value = ''
  feedbackTone.value = ''
}

async function handleSave() {
  if (saving.value) return
  feedbackText.value = ''
  feedbackTone.value = ''
  const trimmed = exportInput.value.trim()
  if (!trimmed) {
    await handleResetToBrowser()
    return
  }
  try {
    const updated = await saveExportPath(trimmed, createIfMissing.value)
    exportInput.value = updated.defaultExportDir
    feedbackTone.value = 'success'
    feedbackText.value = `已保存默认导出路径：${updated.defaultExportDir}`
    showToast('已更新默认导出路径', 'success')
  } catch (err) {
    feedbackTone.value = 'error'
    feedbackText.value = err instanceof Error ? err.message : '保存默认导出路径失败'
  }
}

async function handleResetToBrowser() {
  if (saving.value) return
  feedbackText.value = ''
  feedbackTone.value = ''
  try {
    await clearExportPath()
    exportInput.value = ''
    feedbackTone.value = 'success'
    feedbackText.value = '已恢复为浏览器默认下载模式'
    showToast('已恢复默认（浏览器下载）', 'success')
  } catch (err) {
    feedbackTone.value = 'error'
    feedbackText.value = err instanceof Error ? err.message : '恢复默认失败'
  }
}
</script>

<template>
  <section class="trash-section storage-paths-section" aria-label="存储与路径">
    <div class="storage-paths-head">
      <div>
        <h3>存储与路径</h3>
        <p class="storage-paths-subtitle">
          查看当前知识库本地数据目录，并配置文档与笔记的默认导出位置。
        </p>
      </div>
      <button
        type="button"
        class="btn-sm"
        :disabled="loading"
        @click="refresh(true)"
      >
        <AppIcon name="refresh" :size="13" />
        <span>{{ loading ? '刷新中…' : '刷新占用' }}</span>
      </button>
    </div>

    <p v-if="loadError && !storageInfo" role="alert" class="task-error">{{ loadError }}</p>

    <!-- 1. Read-only Data & Content Directories -->
    <div class="storage-card">
      <div class="storage-card-header">
        <span class="storage-card-title">数据文件路径（只读）</span>
      </div>

      <div class="storage-path-list">
        <div class="storage-path-row" data-storage-row="dataDir">
          <div class="storage-path-main">
            <div class="storage-path-label-line">
              <AppIcon name="database" :size="14" />
              <strong>数据库与配置目录</strong>
              <span class="storage-badge" :data-source="storageInfo?.dataDir.source || 'default'">
                {{ sourceLabel(storageInfo?.dataDir.source, storageInfo?.dataDir.envVar) }}
              </span>
              <span class="storage-size">{{ formatBytes(storageInfo?.dataDir.sizeBytes) }}</span>
            </div>
            <code class="storage-path-code" :title="storageInfo?.dataDir.path || ''">
              {{ storageInfo?.dataDir.path || '读取中…' }}
            </code>
          </div>
          <div class="storage-path-actions">
            <button
              type="button"
              class="btn-sm storage-copy-btn"
              :disabled="!storageInfo?.dataDir.path"
              @click="copyPath('dataDir', storageInfo?.dataDir.path)"
            >
              <AppIcon :name="copiedKey === 'dataDir' ? 'check' : 'copy'" :size="13" />
              <span>{{ copiedKey === 'dataDir' ? '已复制' : '复制路径' }}</span>
            </button>
            <button
              v-if="canOpenInFinder"
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.dataDir.exists"
              @click="openInFinder('dataDir')"
            >
              <AppIcon name="folder" :size="13" />
              <span>在 Finder 中打开</span>
            </button>
          </div>
        </div>

        <div class="storage-path-row" data-storage-row="contentDir">
          <div class="storage-path-main">
            <div class="storage-path-label-line">
              <AppIcon name="folder" :size="14" />
              <strong>离线内容与视频目录</strong>
              <span class="storage-badge" :data-source="storageInfo?.contentDir.source || 'default'">
                {{ sourceLabel(storageInfo?.contentDir.source, storageInfo?.contentDir.envVar) }}
              </span>
              <span class="storage-size">{{ formatBytes(storageInfo?.contentDir.sizeBytes) }}</span>
            </div>
            <code class="storage-path-code" :title="storageInfo?.contentDir.path || ''">
              {{ storageInfo?.contentDir.path || '读取中…' }}
            </code>
          </div>
          <div class="storage-path-actions">
            <button
              type="button"
              class="btn-sm storage-copy-btn"
              :disabled="!storageInfo?.contentDir.path"
              @click="copyPath('contentDir', storageInfo?.contentDir.path)"
            >
              <AppIcon :name="copiedKey === 'contentDir' ? 'check' : 'copy'" :size="13" />
              <span>{{ copiedKey === 'contentDir' ? '已复制' : '复制路径' }}</span>
            </button>
            <button
              v-if="canOpenInFinder"
              type="button"
              class="btn-sm"
              :disabled="!storageInfo?.contentDir.exists"
              @click="openInFinder('contentDir')"
            >
              <AppIcon name="folder" :size="13" />
              <span>在 Finder 中打开</span>
            </button>
          </div>
        </div>
      </div>

      <p class="storage-readonly-note">
        数据目录在服务启动时通过环境变量确定，此处只读展示以确保数据安全。
      </p>
    </div>

    <!-- 2. Configurable Default Export Directory -->
    <div class="storage-card">
      <div class="storage-card-header">
        <span class="storage-card-title">默认导出路径</span>
        <span
          class="storage-mode-pill"
          :data-mode="isDirectoryMode ? 'directory' : 'browser'"
        >
          {{ isDirectoryMode ? '保存到本地目录' : '浏览器默认下载' }}
        </span>
      </div>

      <p class="storage-export-desc">
        配置后，导出章节/整本 Markdown、离线 ZIP、整库备份、转换文件、学习笔记与生词本将直接落盘到该目录（同名文件自动编号防覆盖）。
      </p>

      <div class="storage-export-form">
        <input
          v-model="exportInput"
          type="text"
          class="storage-export-input"
          aria-label="默认导出路径"
          placeholder="留空则使用浏览器下载，例如 ~/Documents/learning-library-exports"
          :disabled="saving"
          @keydown.enter.prevent="handleSave"
        />
        <button
          type="button"
          class="btn-primary btn-sm"
          :disabled="saving"
          @click="handleSave"
        >
          {{ saving ? '保存中…' : '保存路径' }}
        </button>
      </div>

      <div class="storage-export-options">
        <label class="storage-checkbox">
          <input v-model="createIfMissing" type="checkbox" :disabled="saving" />
          <span>目录不存在时自动创建</span>
        </label>

        <div v-if="storageInfo?.suggestedExportDirs?.length" class="storage-suggestions">
          <span class="storage-suggestions-label">常用位置：</span>
          <button
            v-for="suggestion in storageInfo.suggestedExportDirs"
            :key="suggestion"
            type="button"
            class="storage-suggestion-pill"
            :title="suggestion"
            :disabled="saving"
            @click="applySuggestion(suggestion)"
          >
            {{ suggestion.replace(/^\/Users\/[^/]+/, '~') }}
          </button>
        </div>
      </div>

      <div class="storage-export-footer">
        <div class="storage-export-secondary-actions">
          <button
            v-if="canOpenInFinder"
            type="button"
            class="btn-sm"
            :disabled="!hasConfiguredExportDir || storageInfo?.defaultExportDirValid === false || saving"
            @click="openInFinder('exportDir')"
          >
            <AppIcon name="folder" :size="13" />
            <span>在 Finder 中打开</span>
          </button>
          <button
            type="button"
            class="btn-sm"
            :disabled="!hasConfiguredExportDir || saving"
            @click="handleResetToBrowser"
          >
            <AppIcon name="rotate-ccw" :size="13" />
            <span>恢复默认（浏览器下载）</span>
          </button>
        </div>

        <p
          class="storage-feedback"
          :data-tone="feedbackTone || (storageInfo?.defaultExportDir && !storageInfo.defaultExportDirValid ? 'error' : 'idle')"
          role="status"
          aria-live="polite"
        >
          <template v-if="feedbackText">
            {{ feedbackText }}
          </template>
          <template v-else-if="storageInfo?.defaultExportDir && !storageInfo.defaultExportDirValid">
            {{ storageInfo.defaultExportDirError || '当前配置的导出目录不可用，请重新设置' }}
          </template>
        </p>
      </div>
    </div>
  </section>
</template>
