<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { Toaster } from 'vue-sonner'
import 'vue-sonner/style.css'
import { DARK_THEME_MODES, useTheme } from '../composables/useTheme'

const { theme } = useTheme()
const isDark = computed(() => DARK_THEME_MODES.has(theme.value))
const isMobile = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)

function syncMobile() {
  if (typeof window !== 'undefined') {
    isMobile.value = window.innerWidth <= 768
  }
}

onMounted(() => {
  syncMobile()
  window.addEventListener('resize', syncMobile)
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', syncMobile)
})
</script>
<template>
  <Toaster
    class="koma-toaster toast-stack"
    :position="isMobile ? 'top-center' : 'bottom-right'"
    :offset="isMobile ? { top: '64px', right: '12px', bottom: '16px', left: '12px' } : { right: '18px', bottom: '18px' }"
    :mobile-offset="{ top: '64px', right: '12px', bottom: '16px', left: '12px' }"
    :theme="isDark ? 'dark' : 'light'"
    :visible-toasts="4"
    :gap="8"
    :close-button="true"
    :toast-options="{
      classes: {
        toast: 'koma-toast toast-item',
        title: 'koma-toast-title',
        description: 'koma-toast-desc',
        actionButton: 'koma-toast-action toast-action',
        closeButton: 'koma-toast-close toast-close',
        success: 'koma-toast-success',
        error: 'koma-toast-error',
        info: 'koma-toast-info',
      },
    }"
  />
</template>
