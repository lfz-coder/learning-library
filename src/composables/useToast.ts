import { ref } from 'vue'

export type ToastTone = 'info' | 'success' | 'error'

export interface ToastItem {
  id: number
  message: string
  tone: ToastTone
}

const items = ref<ToastItem[]>([])
let seq = 0

export function useToast() {
  function dismissToast(id: number) {
    items.value = items.value.filter(t => t.id !== id)
  }

  function showToast(message: string, tone: ToastTone = 'info') {
    const id = ++seq
    items.value = [...items.value.slice(-3), { id, message, tone }]
    window.setTimeout(() => dismissToast(id), 2800)
  }

  return { items, showToast, dismissToast }
}
