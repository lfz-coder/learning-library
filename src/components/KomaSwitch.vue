<script setup lang="ts">
import { SwitchRoot, SwitchThumb } from 'reka-ui'
import { triggerHaptic } from '../lib/haptics'
import { playUiSound } from '../lib/uiSound'

const props = withDefaults(
  defineProps<{
    modelValue: boolean
    ariaLabel?: string
    disabled?: boolean
    /** Set true when the switch itself controls UI sound so it plays sound even right before muting */
    forceSound?: boolean
    silent?: boolean
  }>(),
  {
    disabled: false,
    forceSound: false,
    silent: false,
  },
)

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
  change: [value: boolean]
}>()

function onUpdate(next: boolean) {
  emit('update:modelValue', next)
  emit('change', next)
  triggerHaptic('selection')
  if (!props.silent) {
    playUiSound(next ? 'toggleOn' : 'toggleOff', props.forceSound ? { bypassThrottle: true, force: true } : undefined)
  }
}
</script>
<template>
  <SwitchRoot
    :model-value="modelValue"
    :disabled="disabled"
    :aria-label="ariaLabel"
    class="koma-switch settings-switch"
    data-sound="none"
    @update:model-value="onUpdate"
  >
    <SwitchThumb class="koma-switch-thumb" />
  </SwitchRoot>
</template>
