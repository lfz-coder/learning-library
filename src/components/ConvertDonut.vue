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
const leaving = ref(false)
let leaveTimer: number | undefined

const ringCircumference = 2 * Math.PI * donut.geometry.ring

const positions = computed(() =>
  donut.slices.value.map(slice => {
    const { mid } = sliceAngles(slice.index)
    const point = polar(donut.labelRadius, mid)
    const length = Math.hypot(point.x, point.y) || 1
    return {
      left: `${(DONUT_CENTER + point.x).toFixed(2)}px`,
      top: `${(DONUT_CENTER + point.y).toFixed(2)}px`,
      // Unit vector pointing away from the centre, so a hovered slice lifts outward.
      liftX: (point.x / length).toFixed(3),
      liftY: (point.y / length).toFixed(3),
    }
  }),
)

const dashOffset = computed(() => ringCircumference * (1 - Math.min(100, Math.max(0, donut.progress.value)) / 100))
const showRing = computed(() => donut.phase.value === 'converting')
const centerKey = computed(() => donut.phase.value)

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
    if (open) {
      window.clearTimeout(leaveTimer)
      leaving.value = false
      showPopover()
      return
    }
    // Let the ring settle before it disappears.
    leaving.value = true
    leaveTimer = window.setTimeout(() => {
      leaving.value = false
      hidePopover()
    }, 170)
  },
)

onMounted(() => {
  donut.rootEl.value = rootRef.value ?? null
})

onBeforeUnmount(() => {
  window.clearTimeout(leaveTimer)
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
      visible: donut.open.value || leaving,
      'is-leaving': leaving,
      'is-dragging': donut.phase.value === 'dragging',
      'is-busy': donut.phase.value === 'converting',
      'is-error': donut.phase.value === 'error',
      'has-hover': donut.hoverIndex.value >= 0 && donut.phase.value !== 'converting',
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
      <div class="convert-donut-halo" aria-hidden="true" />
      <div class="convert-donut-plate" aria-hidden="true" />

      <svg
        class="convert-donut-svg"
        :viewBox="`0 0 ${donut.size} ${donut.size}`"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <linearGradient id="donut-ring-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" style="stop-color: var(--accent)" />
            <stop offset="100%" style="stop-color: var(--accent-hover)" />
          </linearGradient>
        </defs>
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
          :style="{
            '--i': slice.index,
            '--lx': positions[slice.index].liftX,
            '--ly': positions[slice.index].liftY,
          }"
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
        :style="{
          left: positions[slice.index].left,
          top: positions[slice.index].top,
          '--i': slice.index,
          '--lx': positions[slice.index].liftX,
          '--ly': positions[slice.index].liftY,
        }"
        @pointerenter="donut.setHover(slice.enabled ? slice.index : -1)"
        @pointerleave="donut.setHover(-1)"
        @focus="donut.setHover(slice.enabled ? slice.index : -1)"
        @click="donut.start(slice.index)"
      >
        <span class="convert-donut-item-label">{{ slice.label }}</span>
        <span v-if="slice.mode === 'ingest'" class="convert-donut-item-tag">入库</span>
      </button>

      <div class="convert-donut-center" aria-live="polite">
        <Transition name="donut-center" mode="out-in">
          <div :key="centerKey" class="convert-donut-center-body">
            <strong class="convert-donut-title">{{ donut.title.value }}</strong>
            <span v-if="donut.subtitle.value" class="convert-donut-sub">{{ donut.subtitle.value }}</span>
            <span v-if="donut.hint.value && donut.phase.value === 'choose'" class="convert-donut-hint">
              {{ donut.hint.value }}
            </span>
            <div v-if="donut.phase.value === 'framework'" class="convert-framework-options" role="group" aria-label="导出范围">
              <button type="button" class="convert-framework-option" @click="donut.chooseFramework('all')">全部版本</button>
              <button v-for="name in donut.frameworks.value" :key="name" type="button" class="convert-framework-option" @click="donut.chooseFramework(name)">{{ name }}</button>
              <button type="button" class="convert-framework-option is-cancel" @click="donut.close()">取消</button>
            </div>
            <div v-if="donut.phase.value === 'error'" class="convert-donut-actions">
              <button type="button" class="convert-donut-action" @click="donut.retry()">重试</button>
              <button type="button" class="convert-donut-action" @click="donut.close()">关闭</button>
            </div>
          </div>
        </Transition>
      </div>
    </div>
  </div>
</template>
