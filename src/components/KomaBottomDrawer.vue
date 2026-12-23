<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  DrawerContent,
  DrawerDescription,
  DrawerHandle,
  DrawerOverlay,
  DrawerPortal,
  DrawerRoot,
  DrawerTitle,
} from 'vaul-vue'
import { triggerHaptic } from '../lib/haptics'
import { playUiSound } from '../lib/uiSound'

const props = withDefaults(
  defineProps<{
    open: boolean
    title?: string
    description?: string
    ariaLabel?: string
    /** Multi-detent snap points (e.g. [0.62, 1]) or omitted for single full drawer */
    snapPoints?: Array<number | string>
    initialSnap?: number | string | null
    contentClass?: string
    dismissible?: boolean
  }>(),
  {
    title: '',
    description: '',
    ariaLabel: '',
    dismissible: true,
  },
)

const emit = defineEmits<{
  'update:open': [value: boolean]
  close: []
}>()

const activeSnapPoint = ref<number | string | null>(props.initialSnap ?? (props.snapPoints?.length ? props.snapPoints[props.snapPoints.length - 1] : null))

watch(
  () => props.open,
  (isOpen, prev) => {
    if (isOpen && !prev) {
      activeSnapPoint.value = props.initialSnap ?? (props.snapPoints?.length ? props.snapPoints[props.snapPoints.length - 1] : null)
      playUiSound('sheet')
    } else if (!isOpen && prev) {
      playUiSound('sheet')
    }
  },
)

watch(activeSnapPoint, (next, prev) => {
  if (props.open && prev !== undefined && next !== prev) {
    triggerHaptic('light')
    playUiSound('sheet')
  }
})

function onOpenChange(next: boolean) {
  emit('update:open', next)
  if (!next) {
    triggerHaptic('light')
    emit('close')
  }
}

const resolvedLabel = computed(() => props.ariaLabel || props.title || '底部抽屉')
</script>
<template>
  <DrawerRoot
    :open="open"
    :dismissible="dismissible"
    :should-scale-background="false"
    @update:open="onOpenChange"
  >
    <DrawerPortal>
      <DrawerOverlay class="koma-drawer-overlay" />
      <DrawerContent
        class="koma-drawer-content"
        :class="contentClass"
        :aria-label="resolvedLabel"
      >
        <div class="koma-drawer-handle-wrap">
          <DrawerHandle class="koma-drawer-handle" />
        </div>
        <DrawerTitle class="sr-only">{{ resolvedLabel }}</DrawerTitle>
        <DrawerDescription v-if="description" class="sr-only">{{ description }}</DrawerDescription>
        <slot />
      </DrawerContent>
    </DrawerPortal>
  </DrawerRoot>
</template>
