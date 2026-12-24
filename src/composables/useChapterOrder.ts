import { ref, watch, type Ref } from 'vue'
import { api } from '../lib/request'

export function useChapterOrder(source: Ref<string>, warn: (message: string) => void) {
  const descending = ref(false)
  const ready = ref(false)
  const pending = new Map<string, { desired: boolean; saved: boolean }>()
  const url = (id: string) => '/api/chapter-order/' + encodeURIComponent(id)

  const revision = ref(0)
  watch([source, revision], async ([id], _, onCleanup) => {
    let stale = false
    onCleanup(() => { stale = true })
    ready.value = false
    descending.value = false
    if (!id) return
    try {
      const queued = pending.get(id)
      const order = queued ? queued.desired : (await api<{ descending: boolean }>(url(id))).descending
      if (!stale) descending.value = order
    } catch (err) {
      const status = typeof err === 'object' && err !== null && 'status' in err
        ? (err as { status?: unknown }).status
        : undefined
      if (!stale && status !== 404) warn('读取章节顺序失败，暂用正序')
    } finally {
      if (!stale) ready.value = true
    }
  }, { immediate: true, flush: 'sync' })

  async function toggle() {
    const id = source.value
    if (!ready.value || !id) return
    const previous = descending.value
    descending.value = !previous
    const queued = pending.get(id)
    if (queued) {
      queued.desired = descending.value
      return
    }
    const job = { desired: descending.value, saved: previous }
    pending.set(id, job)
    try {
      while (job.desired !== job.saved) {
        const value = job.desired
        await api(url(id), 'PUT', { descending: value })
        job.saved = value
      }
    } catch {
      if (source.value === id) descending.value = job.saved
      warn('资料「' + id + '」章节顺序保存失败，请重试')
    } finally {
      pending.delete(id)
    }
  }
  return { descending, ready, toggle, reload: () => { revision.value++ } }
}
