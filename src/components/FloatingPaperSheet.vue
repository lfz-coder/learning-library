<script setup lang="ts">
import { computed, nextTick, ref, toRef, watch } from 'vue'
import { useFloatingSheet } from '../composables/useFloatingSheet'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'

const props = withDefaults(
  defineProps<{
    open: boolean
    label: string
    contentKey?: string | number
    defaultWidth?: number
    minWidth?: number
    maxWidth?: number
    defaultHeight?: number
    minHeight?: number
    maxHeight?: string
    maxHeightRatio?: number
    resizableHeight?: boolean
    maximized?: boolean
    closeDisabled?: boolean
    tone?: 'warm' | 'accent'
    shellClass?: string
    headerClass?: string
    bodyClass?: string
    noBodyScroll?: boolean
  }>(),
  {
    contentKey: undefined,
    defaultWidth: 640,
    minWidth: 440,
    maxWidth: 860,
    defaultHeight: undefined,
    minHeight: 320,
    maxHeight: '78vh',
    maxHeightRatio: 0.82,
    resizableHeight: false,
    maximized: false,
    closeDisabled: false,
    tone: 'warm',
    shellClass: '',
    headerClass: '',
    bodyClass: '',
    noBodyScroll: false,
  },
)

const emit = defineEmits<{
  close: []
  'focus-sheet': []
}>()

const bodyEl = ref<HTMLElement>()

const {
  sheetDragStyle,
  backdropStyle: sheetBackdropStyle,
  onHandlePointerDown: onSheetDragDown,
  onBodyPointerDown: onSheetBodyDragDown,
} = useBottomSheetDrag({
  onClose: () => emit('close'),
  disabled: () => props.closeDisabled,
  scrollEl: bodyEl,
})

const {
  shellEl,
  isMobile,
  isMaximized,
  isDragging,
  isResizing,
  isResetting,
  isTopmost,
  effectiveWidth,
  shellStyle,
  cardStyle,
  bringToFront,
  resetPosition,
  onHeaderPointerDown,
  onHeaderDoubleClick,
  onResizePointerDown,
} = useFloatingSheet({
  open: toRef(props, 'open'),
  contentKey: toRef(props, 'contentKey'),
  maximized: toRef(props, 'maximized'),
  closeDisabled: toRef(props, 'closeDisabled'),
  defaultWidth: props.defaultWidth,
  minWidth: props.minWidth,
  maxWidth: props.maxWidth,
  defaultHeight: props.defaultHeight,
  minHeight: props.minHeight,
  maxHeightRatio: props.maxHeightRatio,
  resizableHeight: props.resizableHeight,
  onEscape: () => emit('close'),
  onFocus: () => emit('focus-sheet'),
})

const mergedCardStyle = computed(() => {
  const base: Record<string, string> = {}
  if (!isMobile.value && !isMaximized.value) {
    base['--sheet-max-height'] = props.maxHeight
  }
  const merged = cardStyle.value ? { ...base, ...cardStyle.value } : base
  if (isMobile.value && Object.keys(sheetDragStyle.value).length) {
    return { ...merged, ...sheetDragStyle.value }
  }
  return merged
})

function scrollBodyToTop() {
  if (bodyEl.value) bodyEl.value.scrollTop = 0
}

watch(
  () => props.contentKey,
  (next, prev) => {
    if (props.open && next !== prev) {
      void nextTick(() => scrollBodyToTop())
    }
  },
)

defineExpose({
  bringToFront,
  resetPosition,
  scrollBodyToTop,
  effectiveWidth,
  isMobile,
})
</script>
<template>
  <Transition name="floating-sheet-pop">
    <div
      v-if="open"
      ref="shellEl"
      class="floating-sheet-shell"
      :class="[
        shellClass,
        `tone-${tone}`,
        {
          'is-mobile': isMobile,
          'is-maximized': isMaximized,
          'is-dragging': isDragging,
          'is-resizing': isResizing,
          'is-resetting': isResetting,
          'is-topmost': isTopmost,
        },
      ]"
      :style="shellStyle"
      role="region"
      :aria-label="label"
      @pointerdown.capture="bringToFront"
    >
      <div
        v-if="isMobile"
        class="floating-sheet-mobile-backdrop"
        :style="sheetBackdropStyle"
        @click="!closeDisabled && emit('close')"
      />
      <div class="floating-sheet-card" :style="mergedCardStyle">
        <div
          v-if="isMobile"
          class="mobile-sheet-grabber-wrap"
          @pointerdown="onSheetDragDown"
        >
          <span class="mobile-sheet-grabber" aria-hidden="true" />
        </div>
        <header
          class="floating-sheet-header"
          :class="headerClass"
          :title="isMobile || isMaximized ? undefined : '按住拖动浮窗，双击居中复位'"
          @pointerdown="isMobile ? onSheetDragDown($event) : onHeaderPointerDown($event)"
          @dblclick="onHeaderDoubleClick"
        >
          <div class="floating-sheet-header-left">
            <span v-if="!isMobile && !isMaximized" class="floating-sheet-grip" aria-hidden="true">
              <i /><i /><i /><i /><i /><i />
            </span>
            <slot name="header-left" :width="effectiveWidth" :is-mobile="isMobile" :is-maximized="isMaximized" />
          </div>

          <div class="floating-sheet-header-right" data-no-drag>
            <slot name="header-right" :width="effectiveWidth" :is-mobile="isMobile" :is-maximized="isMaximized" />
          </div>
        </header>

        <div
          ref="bodyEl"
          class="floating-sheet-body"
          :class="[bodyClass, { 'no-scroll': noBodyScroll }]"
          @pointerdown="isMobile ? onSheetBodyDragDown($event) : undefined"
        >
          <slot :width="effectiveWidth" :is-mobile="isMobile" :is-maximized="isMaximized" />
        </div>

        <footer v-if="$slots.footer" class="floating-sheet-footer">
          <slot name="footer" :width="effectiveWidth" :is-mobile="isMobile" :is-maximized="isMaximized" />
        </footer>

        <div
          v-if="!isMobile && !isMaximized"
          class="floating-sheet-resize-edge"
          aria-hidden="true"
          title="拖拽调整宽度"
          @pointerdown="onResizePointerDown($event, 'width')"
        />
        <div
          v-if="!isMobile && !isMaximized"
          class="floating-sheet-resize-corner"
          aria-hidden="true"
          :title="resizableHeight ? '拖拽调整大小' : '拖拽调整宽度'"
          @pointerdown="onResizePointerDown($event, resizableHeight ? 'both' : 'width')"
        />
      </div>
    </div>
  </Transition>
</template>
