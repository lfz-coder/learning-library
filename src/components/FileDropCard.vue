<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { FORMAT_CARD_META } from '../lib/convertFormats'
import type { FileDropConvertController } from '../composables/useFileDropConvert'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  controller: FileDropConvertController
}>()

const cardRef = ref<HTMLElement>()

watch(cardRef, el => {
  props.controller.cardEl.value = el ?? null
}, { immediate: true })

onBeforeUnmount(() => {
  props.controller.cardEl.value = null
})
</script>

<template>
  <Transition name="drop-card-fade">
    <div
      v-if="controller.open.value"
      class="file-drop-backdrop"
      :class="{
        'is-dragging': controller.phase.value === 'dragging',
        'is-busy': controller.busy.value,
      }"
      :data-phase="controller.phase.value"
    >
      <div
        ref="cardRef"
        class="file-drop-card"
        role="dialog"
        aria-label="拖入文件转换与入库"
        :data-phase="controller.phase.value"
      >
        <div class="export-head">
          <div class="file-drop-title-wrap">
            <AppIcon name="upload" :size="15" />
            <span class="export-title">拖入文件转换 / 入库</span>
            <span class="settings-badge">{{ controller.countLabel.value }}</span>
          </div>
          <button
            v-if="controller.phase.value !== 'dragging'"
            type="button"
            class="file-drop-close"
            aria-label="关闭"
            @click="controller.close()"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>

        <p v-if="controller.subtitle.value" class="file-drop-sub" aria-live="polite">
          {{ controller.subtitle.value }}
        </p>

        <div class="export-format-grid file-drop-grid" role="group" aria-label="目标格式">
          <button
            v-for="slice in controller.slices.value"
            :key="slice.id"
            type="button"
            class="export-format-card"
            :class="{
              'is-ingest': slice.mode === 'ingest',
              'is-disabled': !slice.enabled,
              'is-hover': controller.hoverId.value === slice.id,
              'is-active': controller.activeId.value === slice.id,
            }"
            :data-drop-format="slice.id"
            :disabled="!slice.enabled || controller.busy.value"
            :aria-disabled="!slice.enabled"
            :aria-label="slice.mode === 'ingest' ? `${FORMAT_CARD_META[slice.id].title}（入库）` : FORMAT_CARD_META[slice.id].title"
            @click="controller.start(slice.id)"
          >
            <span class="export-format-top">
              <strong class="export-format-title">{{ FORMAT_CARD_META[slice.id].title }}</strong>
              <span v-if="slice.mode === 'ingest'" class="file-drop-ingest-tag">入库</span>
            </span>
            <span class="export-format-sub">{{ FORMAT_CARD_META[slice.id].subtitle }}</span>
          </button>
        </div>

        <div v-if="controller.phase.value === 'converting'" class="export-status" aria-live="polite">
          <div class="export-status-row">
            <span class="export-status-text">{{ controller.subtitle.value }}</span>
            <span class="export-status-pct">{{ Math.round(controller.progress.value) }}%</span>
            <button type="button" class="export-status-btn" @click="controller.cancel()">取消</button>
          </div>
          <div class="export-progress-track" role="progressbar" :aria-valuenow="Math.round(controller.progress.value)" aria-valuemin="0" aria-valuemax="100">
            <div class="export-progress-fill" :style="{ width: `${Math.max(6, Math.min(100, controller.progress.value))}%` }" />
          </div>
        </div>

        <div v-else-if="controller.phase.value === 'error'" class="export-error" role="alert">
          <span class="export-error-text">{{ controller.errorText.value }}</span>
          <button
            v-if="controller.canRetry.value"
            type="button"
            class="export-error-retry"
            @click="controller.retry()"
          >
            重试
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>
