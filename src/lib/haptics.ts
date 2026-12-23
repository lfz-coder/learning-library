import { Capacitor, registerPlugin } from '@capacitor/core'

export type HapticStyle = 'light' | 'medium' | 'selection'

interface SystemUiHapticPlugin {
  haptic(options: { style: HapticStyle }): Promise<void>
}

const SystemUi = registerPlugin<SystemUiHapticPlugin>('SystemUi')

let lastHapticAt = 0

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

/**
 * Lightweight cross-platform tactile feedback:
 * - On Android native (Capacitor), calls SystemUiPlugin.haptic() using performHapticFeedback (zero dependencies).
 * - On mobile web, silently falls back to navigator.vibrate when supported.
 * - On desktop or reduced-motion, completely no-op.
 */
export function triggerHaptic(style: HapticStyle = 'light'): void {
  if (typeof window === 'undefined' || prefersReducedMotion()) return
  const now = performance.now()
  if (now - lastHapticAt < 28) return
  lastHapticAt = now

  if (Capacitor.isNativePlatform()) {
    void SystemUi.haptic({ style }).catch(() => {
      // Ignore on unsupported devices
    })
    return
  }

  const isCoarse = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
  if (isCoarse && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(style === 'medium' ? 10 : 5)
    } catch {
      // Ignore vibration permission errors
    }
  }
}
