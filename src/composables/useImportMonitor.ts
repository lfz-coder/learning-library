import { onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { fetchDiagnostics, fetchMetrics } from '../lib/importApi'
import type { ImportMetrics } from '../types/library'

export function useImportMonitor(
  active: Ref<boolean>,
  refreshTasks: () => Promise<void>,
  onConnected: () => void,
) {
  const metrics = ref<Partial<ImportMetrics>>({})
  const diagnostics = ref<Array<Record<string, unknown>>>([])
  const monitorError = ref('')
  const diagnosticsError = ref('')
  const diagnosticsVisible = ref(false)
  let timer: number | undefined
  let refreshing = false
  let diagnosticsRequest: AbortController | undefined
  let stopped = false
  let failures = 0

  function schedule() {
    window.clearTimeout(timer)
    if (stopped || refreshing) return
    const interval = active.value ? 1_000 : diagnosticsVisible.value ? 2_500 : 10_000
    const delay = failures ? Math.min(15_000, 1_000 * 2 ** failures) : interval
    timer = window.setTimeout(refreshMonitor, document.hidden ? Math.max(delay, 10_000) : delay)
  }

  async function refreshDiagnostics(force = false) {
    if (stopped || !diagnosticsVisible.value) return
    if (diagnosticsRequest) {
      if (!force) return
      diagnosticsRequest.abort()
      diagnosticsRequest = undefined
    }
    const request = new AbortController()
    diagnosticsRequest = request
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(10_000)])
    try {
      const [counts, entries] = await Promise.all([fetchMetrics(signal), fetchDiagnostics(undefined, signal)])
      if (request.signal.aborted) return
      metrics.value = counts
      diagnostics.value = entries
      diagnosticsError.value = ''
    } catch {
      if (!request.signal.aborted) diagnosticsError.value = '运行诊断暂时不可用，正在重试。'
      request.abort()
    } finally {
      if (diagnosticsRequest === request) diagnosticsRequest = undefined
    }
  }

  async function refreshMonitor() {
    if (refreshing || stopped) return
    window.clearTimeout(timer)
    refreshing = true
    void refreshDiagnostics()
    try {
      await refreshTasks()
      if (stopped) return
      onConnected()
      monitorError.value = ''
      failures = 0
    } catch {
      monitorError.value = '无法读取导入服务状态，正在重新连接。'
      failures++
    } finally {
      refreshing = false
      schedule()
    }
  }

  function onDiagnosticsVisible(visible: boolean) {
    diagnosticsVisible.value = visible
    if (visible) {
      void refreshDiagnostics()
    } else {
      diagnosticsRequest?.abort()
      diagnosticsRequest = undefined
      diagnosticsError.value = ''
    }
    schedule()
  }

  function visibilityChanged() {
    if (document.hidden) schedule()
    else void refreshMonitor()
  }

  watch(active, schedule)
  onMounted(() => {
    document.addEventListener('visibilitychange', visibilityChanged)
    void refreshMonitor()
  })
  onBeforeUnmount(() => {
    stopped = true
    diagnosticsRequest?.abort()
    document.removeEventListener('visibilitychange', visibilityChanged)
    window.clearTimeout(timer)
  })
  return { metrics, diagnostics, monitorError, diagnosticsError, onDiagnosticsVisible, refreshMonitor, refreshDiagnostics }
}
