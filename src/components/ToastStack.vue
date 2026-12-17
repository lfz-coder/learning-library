<script setup lang="ts">
import { useToast, type ToastItem } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const { items, dismissToast } = useToast()

function triggerAction(toast: ToastItem) {
  toast.action?.onClick()
  dismissToast(toast.id)
}
</script>
<template>
  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <div v-for="toast in items" :key="toast.id" class="toast-item" :data-tone="toast.tone">
      <AppIcon :name="toast.tone === 'error' ? 'alert' : toast.tone === 'success' ? 'check' : 'book'" :size="15" />
      <span>{{ toast.message }}</span>
      <button
        v-if="toast.action"
        type="button"
        class="toast-action"
        @click="triggerAction(toast)"
      >
        {{ toast.action.label }}
      </button>
      <button type="button" class="toast-close" aria-label="关闭提示" @click="dismissToast(toast.id)">
        <AppIcon name="close" :size="13" />
      </button>
    </div>
  </div>
</template>
