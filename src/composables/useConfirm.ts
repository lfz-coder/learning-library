import { ref } from 'vue'

export interface ConfirmOptions {
  title: string
  message: string
  confirmText?: string
  cancelText?: string
  danger?: boolean
}

type PendingConfirm = ConfirmOptions & { resolve: (ok: boolean) => void }

const current = ref<PendingConfirm | null>(null)

export function useConfirm() {
  function confirm(options: ConfirmOptions): Promise<boolean> {
    if (current.value) {
      current.value.resolve(false)
    }
    return new Promise(resolve => {
      current.value = { ...options, resolve }
    })
  }

  function answer(ok: boolean) {
    const active = current.value
    current.value = null
    active?.resolve(ok)
  }

  return { current, confirm, answer }
}
