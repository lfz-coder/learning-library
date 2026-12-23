import { toast } from 'vue-sonner'

export type ToastTone = 'info' | 'success' | 'error'

export interface ToastAction {
  label: string
  onClick: () => void
}

export function useToast() {
  function dismissToast(id?: string | number) {
    toast.dismiss(id)
  }

  function showToast(message: string, tone: ToastTone = 'info', action?: ToastAction) {
    const options = {
      duration: action ? 6000 : 2800,
      action: action
        ? {
            label: action.label,
            onClick: () => action.onClick(),
          }
        : undefined,
    }
    if (tone === 'success') return toast.success(message, options)
    if (tone === 'error') return toast.error(message, options)
    return toast.info(message, options)
  }

  return { showToast, dismissToast }
}
