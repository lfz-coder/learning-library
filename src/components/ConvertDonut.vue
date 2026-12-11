<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  DONUT_CENTER,
  sliceAngles,
  slicePath,
  polar,
  type ConvertDonutController,
} from '../composables/useConvertDonut'

const props = defineProps<{ donut: ConvertDonutController }>()
const donut = props.donut

const rootRef = ref<HTMLElement>()
const ringCircumference = 2 * Math.PI * donut.geometry.ring

const positions = computed(() =>
  donut.slices.value.map(slice => {
    const { mid } = sliceAngles(slice.index)
    const point = polar(donut.labelRadius, mid)
    return {
      left: `${(DONUT_CENTER + point.x).toFixed(2)}px`,
      top: `${(DONUT_CENTER + point.y).toFixed(2)}px`,
    }
  }),
)

const dashOffset = computed(() => ringCircumference * (1 - Math.min(100, Math.max(0, donut.progress.value)) / 100))
const showRing = computed(() => donut.phase.value === 'converting')

function showPopover() {
  const el = rootRef.value as (HTMLElement & { showPopover?: () => void }) | undefined
  try {
    el?.showPopover?.()
  } catch {
    // Popover API unavailable — the element stays visible through the class.
  }
}

function hidePopover() {
  const el = rootRef.value as (HTMLElement & { hidePopover?: () => void }) | undefined
  try {
    el?.hidePopover?.()
  } catch {
    // Ignore if already hidden
  }
}

watch(
  () => donut.open.value,
  async open => {
    await nextTick()
    if (open) showPopover()
    else hidePopover()
  },
)

onMounted(() => {
  donut.rootEl.value = rootRef.value ?? null
})

onBeforeUnmount(() => {
  donut.rootEl.value = null
})
</script>

<template>
  <div
    ref="rootRef"
    popover="manual"
    role="menu"
    aria-label="转换格式菜单"
    class="convert-donut"
    :class="{
      visible: donut.open.value,
      'is-dragging': donut.phase.value === 'dragging',
      'is-busy': donut.phase.value === 'converting',
      'is-error': donut.phase.value === 'error',
    }"
    :data-mode="donut.mode.value"
    :data-phase="donut.phase.value"
    :style="{
      left: `${donut.x.value - donut.size / 2}px`,
      top: `${donut.y.value - donut.size / 2}px`,
      width: `${donut.size}px`,
      height: `${donut.size}px`,
    }"
  >
    <div
      class="convert-donut-stage"
      :style="{ width: `${donut.size}px`, height: `${donut.size}px` }"
    >
      <div class="convert-donut-plate" aria-hidden="true" />

      <svg
        class="convert-donut-svg"
        :viewBox="`0 0 ${donut.size} ${donut.size}`"
        aria-hidden="true"
        focusable="false"
      >
        <path
          v-for="slice in donut.slices.value"
          :key="slice.id"
          class="convert-donut-arc"
          :class="{
            'is-ingest': slice.mode === 'ingest',
            'is-disabled': !slice.enabled,
            'is-hover': slice.index === donut.hoverIndex.value,
            'is-active': slice.index === donut.activeIndex.value,
          }"
          :d="slicePath(slice.index)"
        />
        <circle
          class="convert-donut-ring-track"
          :class="{ 'is-visible': showRing }"
          :cx="donut.center"
          :cy="donut.center"
          :r="donut.geometry.ring"
        />
        <circle
          class="convert-donut-ring-fill"
          :class="{ 'is-visible': showRing }"
          :cx="donut.center"
          :cy="donut.center"
          :r="donut.geometry.ring"
          :stroke-dasharray="ringCircumference"
          :stroke-dashoffset="dashOffset"
          :transform="`rotate(-90 ${donut.center} ${donut.center})`"
        />
      </svg>

      <button
        v-for="slice in donut.slices.value"
        :key="slice.id"
        type="button"
        role="menuitem"
        class="convert-donut-item"
        :class="{
          'is-ingest': slice.mode === 'ingest',
          'is-disabled': !slice.enabled,
          'is-hover': slice.index === donut.hoverIndex.value,
          'is-active': slice.index === donut.activeIndex.value,
        }"
        :data-slice-index="slice.index"
        :data-format="slice.id"
        :aria-disabled="!slice.enabled"
        :aria-label="slice.mode === 'ingest' ? `${slice.label}（入库）` : slice.label"
        :style="positions[slice.index]"
        @pointerenter="donut.setHover(slice.enabled ? slice.index : -1)"
        @pointerleave="donut.setHover(-1)"
        @focus="donut.setHover(slice.enabled ? slice.index : -1)"
        @click="donut.start(slice.index)"
      >
        <span class="convert-donut-item-label">{{ slice.label }}</span>
        <span v-if="slice.mode === 'ingest'" class="convert-donut-item-tag">入库</span>
      </button>

      <div class="convert-donut-center" aria-live="polite">
        <strong class="convert-donut-title">{{ donut.title.value }}</strong>
        <span v-if="donut.subtitle.value" class="convert-donut-sub">{{ donut.subtitle.value }}</span>
        <span v-if="donut.hint.value && donut.phase.value === 'choose'" class="convert-donut-hint">
          {{ donut.hint.value }}
        </span>
        <div v-if="donut.phase.value === 'error'" class="convert-donut-actions">
          <button type="button" class="convert-donut-action" @click="donut.retry()">重试</button>
          <button type="button" class="convert-donut-action" @click="donut.close()">关闭</button>
        </div>
      </div>
    </div>
  </div>
</template>
