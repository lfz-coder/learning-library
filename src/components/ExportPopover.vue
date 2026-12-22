<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { isLocalBackend } from '../lib/backend'
import { FORMAT_CARD_META } from '../lib/convertFormats'
import type { ExportPopoverController } from '../composables/useExportPopover'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  controller: ExportPopoverController
}>()

const root = ref<HTMLElement>()
const localMode = isLocalBackend()
const { isMobileViewport, sheetDragStyle, onHandlePointerDown } = useBottomSheetDrag({
  onClose: () => props.controller.close(),
})

onMounted(() => {
  props.controller.rootEl.value = root.value ?? null
})

onBeforeUnmount(() => {
  if (props.controller.rootEl.value === root.value) {
    props.controller.rootEl.value = null
  }
})
</script>

<template>
  <div ref="root" class="export-popover">
    <button
      type="button"
      class="top-btn"
      :class="{ active: controller.open.value }"
      aria-label="导出与转换"
      aria-haspopup="dialog"
      :aria-expanded="controller.open.value"
      title="导出与转换（⌘⇧E）"
      @click="controller.togglePanel()"
    >
      <AppIcon name="download" :size="15" />
      <span class="top-btn-label">导出 / 转换</span>
    </button>

    <Teleport to="body" :disabled="!isMobileViewport">
      <div
        v-if="controller.open.value"
        class="mobile-sheet-backdrop"
        @click="controller.close()"
      />

      <div
        v-if="controller.open.value"
        class="export-panel"
        :style="sheetDragStyle"
        role="dialog"
        aria-label="导出与转换"
        :data-phase="controller.phase.value"
        :data-scope="controller.scope.value"
      >
      <div class="mobile-sheet-grabber-wrap" @pointerdown="onHandlePointerDown">
        <span class="mobile-sheet-grabber" aria-hidden="true" />
      </div>
      <div class="export-head" @pointerdown="onHandlePointerDown">
        <span class="export-title">导出当前内容</span>
        <kbd class="export-shortcut" aria-label="快捷键 Command Shift E">⌘⇧E</kbd>
      </div>

      <!-- 1. Scope Switcher -->
      <div class="export-section">
        <div class="segmented export-scope-seg" role="group" aria-label="导出范围">
          <button
            type="button"
            :class="{ active: controller.scope.value === 'chapter' }"
            :aria-pressed="controller.scope.value === 'chapter'"
            :disabled="!controller.hasChapter.value || controller.busy.value"
            @click="controller.setScope('chapter')"
          >
            当前章节
          </button>
          <button
            type="button"
            :class="{ active: controller.scope.value === 'source' }"
            :aria-pressed="controller.scope.value === 'source'"
            :disabled="!controller.hasSource.value || controller.busy.value"
            @click="controller.setScope('source')"
          >
            整本资料源
          </button>
        </div>
        <p class="export-target-hint" :title="controller.targetHint.value">
          {{ controller.targetHint.value }}
        </p>
      </div>

      <!-- 2. Framework Version (only for multi-framework sources or while detecting) -->
      <div v-if="controller.hasFrameworks.value || controller.showFrameworkLoading.value" class="export-section">
        <span class="export-label">代码框架版本</span>
        <div
          v-if="controller.hasFrameworks.value"
          class="export-fw-pills"
          role="group"
          aria-label="代码框架版本"
        >
          <button
            type="button"
            class="export-fw-pill"
            :class="{ active: controller.selectedFramework.value === 'all' }"
            :aria-pressed="controller.selectedFramework.value === 'all'"
            :disabled="controller.busy.value"
            @click="controller.selectFramework('all')"
          >
            全部版本
          </button>
          <button
            v-for="name in controller.frameworks.value"
            :key="name"
            type="button"
            class="export-fw-pill"
            :class="{ active: controller.selectedFramework.value === name }"
            :aria-pressed="controller.selectedFramework.value === name"
            :disabled="controller.busy.value"
            @click="controller.selectFramework(name)"
          >
            {{ name }}
          </button>
        </div>
        <div v-else class="export-fw-loading" role="status" aria-live="polite">
          <span class="export-fw-dot" aria-hidden="true" />
          <span>正在检测代码框架版本…</span>
        </div>
        <p v-if="controller.frameworkHint.value" class="export-fw-hint" role="status" aria-live="polite">
          {{ controller.frameworkHint.value }}
        </p>
      </div>

      <div class="export-divider" aria-hidden="true" />

      <!-- 3. Export Formats -->
      <div class="export-section">
        <!-- Featured ZIP Card in source scope -->
        <button
          v-if="controller.scope.value === 'source'"
          type="button"
          class="export-zip-card"
          :class="{ 'is-active': controller.activeTarget.value === 'zip' }"
          data-export-item="zip"
          :disabled="!controller.hasSource.value || controller.busy.value"
          @click="controller.exportZip()"
        >
          <span class="export-zip-icon" aria-hidden="true">
            <AppIcon name="folder" :size="16" />
          </span>
          <span class="export-zip-body">
            <span class="export-zip-top">
              <strong class="export-zip-title">离线知识包 · ZIP</strong>
              <span class="export-zip-badge">离线归档</span>
            </span>
            <span class="export-zip-desc">含目录层级、本地图片与全部笔记</span>
          </span>
        </button>

        <span class="export-label">导出格式</span>
        <div class="export-format-grid" role="group" aria-label="导出格式">
          <button
            v-for="item in controller.formats.value"
            :key="item.id"
            type="button"
            class="export-format-card"
            :class="{
              'is-disabled': !item.enabled || !controller.hasSource.value,
              'is-active': controller.activeTarget.value === item.id,
            }"
            :data-export-item="item.id"
            :data-format="item.id"
            :disabled="!item.enabled || !controller.hasSource.value || controller.busy.value"
            :aria-disabled="!item.enabled || !controller.hasSource.value"
            @click="controller.exportFormat(item.id)"
          >
            <strong class="export-format-title">{{ FORMAT_CARD_META[item.id].title }}</strong>
            <span class="export-format-sub">{{ FORMAT_CARD_META[item.id].subtitle }}</span>
          </button>
        </div>
      </div>

      <!-- Footer: Progress / Error / Subtle Tip -->
      <div v-if="controller.phase.value === 'converting'" class="export-status" aria-live="polite">
        <div class="export-status-row">
          <span class="export-status-text">{{ controller.statusLabel.value }}</span>
          <span class="export-status-pct">{{ Math.round(controller.progress.value) }}%</span>
          <button type="button" class="export-status-btn" @click="controller.cancel()">取消</button>
        </div>
        <div class="export-progress-track" role="progressbar" :aria-valuenow="Math.round(controller.progress.value)" aria-valuemin="0" aria-valuemax="100">
          <div class="export-progress-fill" :style="{ width: `${Math.max(6, Math.min(100, controller.progress.value))}%` }" />
        </div>
      </div>

      <div v-else-if="controller.phase.value === 'error'" class="export-error" role="alert">
        <span class="export-error-text">{{ controller.errorText.value }}</span>
        <button type="button" class="export-error-retry" @click="controller.retry()">重试</button>
      </div>

      <template v-else>
        <div v-if="localMode" class="export-dest-bar">
          <div class="export-dest-info">
            <AppIcon name="download" :size="13" />
            <span class="export-dest-path">导出方式：Android 系统分享面板</span>
          </div>
        </div>
        <div v-else class="export-dest-bar">
          <div class="export-dest-info">
            <AppIcon :name="controller.usingDefaultDir.value ? 'folder' : 'download'" :size="13" />
            <span
              v-if="controller.usingDefaultDir.value"
              class="export-dest-path"
              :title="`将保存到：${controller.defaultExportDir.value}`"
            >
              保存到：{{ controller.defaultExportDir.value }}
            </span>
            <span v-else class="export-dest-path">
              导出方式：浏览器默认下载
            </span>
          </div>
          <div class="export-dest-actions">
            <button
              v-if="controller.exportMode.value === 'directory'"
              type="button"
              class="export-dest-link"
              @click="controller.toggleForceBrowser()"
            >
              {{ controller.forceBrowserDownload.value ? '用默认目录' : '改为浏览器下载' }}
            </button>
            <button
              type="button"
              class="export-dest-link"
              @click="controller.openExportPathSettings()"
            >
              {{ controller.exportMode.value === 'directory' ? '路径设置' : '设置目录' }}
            </button>
          </div>
        </div>
        <p class="export-foot-tip">
          <template v-if="localMode">
            支持单章 / 整本 Markdown 与离线知识包 ZIP 分享导出，临时缓存自动清理
          </template>
          <template v-else-if="controller.convertAvailable.value">
            提示：也可直接拖入本地文件转换或入库
          </template>
          <template v-else>
            转换服务未启用，当前仅支持同步 ZIP 与 Markdown 导出
          </template>
        </p>
      </template>
      </div>
    </Teleport>
  </div>
</template>
