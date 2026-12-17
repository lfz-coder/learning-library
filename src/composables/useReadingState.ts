import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ContentPage, PageState } from '../types/library'
import { loadPageStates, savePageState } from '../lib/storage'
import { chapterUrl } from '../lib/catalog'
import { api } from '../lib/request'

type Fields = Pick<PageState, 'note' | 'progress'>
type StateResponse = { state: Fields | null }
const draftKey = 'learning-library:unsaved-reading'

export function useReadingState(selected: Ref<ContentPage | null>) {
  const states = ref(loadPageStates())
  let drafts: Record<string, Partial<Fields>> = {}
  try {
    drafts = JSON.parse(localStorage.getItem(draftKey) || '{}') || {}
  } catch {
    /* No stored draft. */
  }
  const errors = ref<Record<string, string>>({})
  const savingIds = ref<Record<string, boolean>>({})
  const inflight = new Set<string>()
  const revisions = new Map<string, number>()
  const retryTimers = new Map<string, number>()

  const key = (p: ContentPage) => p.sourceId + '/' + p.id
  const url = (p: ContentPage) => chapterUrl(p.sourceId, p.id) + '/state'
  const state = computed(() => selected.value && (states.value[key(selected.value)] ?? states.value[selected.value.id]))
  const error = computed(() => selected.value && errors.value[key(selected.value)])
  const saving = computed(() => !!(selected.value && savingIds.value[key(selected.value)]))

  function cache(page: ContentPage, change: Partial<Fields>) {
    const id = key(page)
    const old = states.value[id] ?? states.value[page.id]
    const value = {
      pageId: id,
      progress: old?.progress ?? 0,
      note: old?.note ?? '',
      favorite: old?.favorite ?? false,
      ...change,
      updatedAt: new Date().toISOString(),
    }
    states.value[id] = value
    try {
      savePageState(value)
    } catch {
      /* Database remains authoritative if browser storage is full. */
    }
  }

  function persistDrafts() {
    try {
      localStorage.setItem(draftKey, JSON.stringify(drafts))
    } catch {
      /* Keep in-memory draft if storage is unavailable. */
    }
  }

  function scheduleRetry(page: ContentPage, delayMs = 2000) {
    const id = key(page)
    if (retryTimers.has(id)) return
    const handle = window.setTimeout(() => {
      retryTimers.delete(id)
      if (selected.value && key(selected.value) === id && errors.value[id]) {
        void load(page, false)
      }
    }, delayMs)
    retryTimers.set(id, handle)
  }

  async function flush(page: ContentPage, allowRetry = true) {
    const id = key(page)
    if (inflight.has(id)) return
    inflight.add(id)
    savingIds.value[id] = true
    try {
      while (drafts[id]) {
        const change = drafts[id]
        const { state: stored } = await api<StateResponse>(url(page), 'PUT', change)
        if (change === drafts[id]) {
          delete drafts[id]
          persistDrafts()
          if (stored) cache(page, stored)
        }
      }
      delete errors.value[id]
    } catch {
      errors.value[id] = '本地服务暂时未连接，笔记已保存在浏览器缓存中，恢复后会自动写入。'
      if (allowRetry) scheduleRetry(page, 2500)
    } finally {
      inflight.delete(id)
      delete savingIds.value[id]
    }
  }

  function update(change: Partial<Fields>) {
    const page = selected.value
    if (!page) return
    const id = key(page)
    revisions.set(id, (revisions.get(id) ?? 0) + 1)
    cache(page, change)
    drafts[id] = { ...drafts[id], ...change }
    persistDrafts()
    void flush(page)
  }

  async function load(page: ContentPage, allowRetry = true) {
    const id = key(page)
    const revision = revisions.get(id)
    if (drafts[id]) {
      cache(page, drafts[id])
      return flush(page, allowRetry)
    }
    try {
      const { state: stored } = await api<StateResponse>(url(page))
      if (revisions.get(id) !== revision) return
      delete errors.value[id]
      if (stored) cache(page, stored)
      else {
        const legacy = states.value[id] ?? states.value[page.id]
        if (legacy) {
          drafts[id] = { note: legacy.note, progress: legacy.progress }
          persistDrafts()
          await flush(page, allowRetry)
        }
      }
    } catch {
      errors.value[id] = '本地服务暂时未连接，已显示浏览器缓存内容。'
      if (allowRetry) scheduleRetry(page, 2000)
    }
  }

  function retry() {
    if (!selected.value) return
    const id = key(selected.value)
    delete errors.value[id]
    void load(selected.value, false)
  }

  watch(selected, p => {
    if (p) void load(p)
  })

  onBeforeUnmount(() => {
    for (const handle of retryTimers.values()) window.clearTimeout(handle)
    retryTimers.clear()
  })

  return { state, error, saving, update, retry }
}
