import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ContentPage, LearningPlanItem, PageState } from '../types/library'
import { loadPageStates, savePageState } from '../lib/storage'
import { chapterUrl } from '../lib/catalog'
import { computePlanProgress } from '../lib/learningPlan'
import { api } from '../lib/request'

type Fields = Pick<PageState, 'note' | 'progress' | 'bookmarked' | 'review_flag' | 'plan' | 'planSummary'>
type StateResponse = { state: Fields | null }
type SourceStateItem = Fields & { pageId: string }
type SourceStatesResponse = { states: SourceStateItem[] }
const draftKey = 'learning-library:unsaved-reading'

export function useReadingState(selected: Ref<ContentPage | null>, activeSourceId?: Ref<string>) {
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

  const keyFor = (sourceId: string, pageId: string) => sourceId + '/' + pageId
  const key = (p: ContentPage) => keyFor(p.sourceId, p.id)
  const url = (p: ContentPage) => chapterUrl(p.sourceId, p.id) + '/state'
  const state = computed(() => selected.value && (states.value[key(selected.value)] ?? states.value[selected.value.id]))
  const error = computed(() => selected.value && errors.value[key(selected.value)])
  const saving = computed(() => !!(selected.value && savingIds.value[key(selected.value)]))

  const bookmarkedIds = computed(() => {
    const src = activeSourceId?.value
    const result = new Set<string>()
    if (!src) return result
    const prefix = src + '/'
    for (const [k, item] of Object.entries(states.value)) {
      if (k.startsWith(prefix) && item?.bookmarked) {
        result.add(k.slice(prefix.length))
      }
    }
    return result
  })

  const reviewIds = computed(() => {
    const src = activeSourceId?.value
    const result = new Set<string>()
    if (!src) return result
    const prefix = src + '/'
    for (const [k, item] of Object.entries(states.value)) {
      if (k.startsWith(prefix) && item?.review_flag) {
        result.add(k.slice(prefix.length))
      }
    }
    return result
  })

  const progressByPageId = computed<Record<string, number>>(() => {
    const src = activeSourceId?.value
    const result: Record<string, number> = {}
    if (!src) return result
    const prefix = src + '/'
    for (const [k, item] of Object.entries(states.value)) {
      if (!k.startsWith(prefix) || !item) continue
      const pid = k.slice(prefix.length)
      const pct =
        Array.isArray(item.plan) && item.plan.length > 0
          ? computePlanProgress(item.plan).progress
          : Math.max(0, Math.min(100, Math.round(Number(item.progress ?? 0))))
      if (pct > 0) result[pid] = pct
    }
    return result
  })

  function cacheEntry(sourceId: string, pageId: string, change: Partial<Fields>) {
    const id = keyFor(sourceId, pageId)
    const old = states.value[id] ?? states.value[pageId]
    const nextPlan: LearningPlanItem[] = Array.isArray(change.plan)
      ? change.plan
      : (Array.isArray(old?.plan) ? old.plan : [])
    const computedFromPlan = computePlanProgress(nextPlan)
    const nextProgress =
      nextPlan.length > 0
        ? computedFromPlan.progress
        : (typeof change.progress === 'number' ? change.progress : (old?.progress ?? 0))
    const value: PageState = {
      pageId: id,
      note: old?.note ?? '',
      favorite: old?.favorite ?? false,
      bookmarked: old?.bookmarked ?? false,
      review_flag: old?.review_flag ?? false,
      ...change,
      progress: nextProgress,
      plan: nextPlan,
      planSummary: change.planSummary ?? computedFromPlan.summary,
      updatedAt: new Date().toISOString(),
    }
    states.value[id] = value
    try {
      savePageState(value)
    } catch {
      /* Database remains authoritative if browser storage is full. */
    }
  }

  function cache(page: ContentPage, change: Partial<Fields>) {
    cacheEntry(page.sourceId, page.id, change)
  }

  function persistDrafts() {
    try {
      localStorage.setItem(draftKey, JSON.stringify(drafts))
    } catch {
      return false
    }
    return true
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
      errors.value[id] = persistDrafts()
        ? '保存失败，修改已暂存在浏览器缓存中，请检查可用空间并重试。'
        : '保存和草稿缓存均失败，请勿关闭页面，请先复制笔记并清理存储空间。'
      if (allowRetry) scheduleRetry(page, 2500)
    } finally {
      inflight.delete(id)
      delete savingIds.value[id]
    }
  }

  function update(change: Partial<Fields>, targetPageKey?: string) {
    let page: ContentPage | null = selected.value
    if (targetPageKey && (!page || key(page) !== targetPageKey)) {
      const sep = targetPageKey.indexOf('/')
      if (sep <= 0 || sep >= targetPageKey.length - 1) return
      const sourceId = targetPageKey.slice(0, sep)
      const pageId = targetPageKey.slice(sep + 1)
      page = { id: pageId, sourceId, title: '', order: 0 } as ContentPage
    }
    if (!page) return
    const id = key(page)
    revisions.set(id, (revisions.get(id) ?? 0) + 1)
    const payload: Partial<Fields> = { ...change }
    delete payload.planSummary
    cache(page, change)
    drafts[id] = { ...drafts[id], ...payload }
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
          drafts[id] = {
            note: legacy.note,
            progress: legacy.progress,
            plan: legacy.plan,
            bookmarked: !!legacy.bookmarked,
            review_flag: !!legacy.review_flag,
          }
          persistDrafts()
          await flush(page, allowRetry)
        }
      }
    } catch {
      errors.value[id] = '本地服务暂时未连接，已显示浏览器缓存内容。'
      if (allowRetry) scheduleRetry(page, 2000)
    }
  }

  async function loadSourceStates(sourceId: string | null | undefined) {
    if (!sourceId) return
    try {
      const before = new Map(revisions)
      const { states: remote } = await api<SourceStatesResponse>(
        `/api/sources/${encodeURIComponent(sourceId)}/states`,
      )
      if (!Array.isArray(remote)) return
      const remotePageIds = new Set<string>()
      for (const item of remote) {
        if (!item?.pageId) continue
        remotePageIds.add(item.pageId)
        const id = keyFor(sourceId, item.pageId)
        if (drafts[id] || before.get(id) !== revisions.get(id)) continue
        cacheEntry(sourceId, item.pageId, {
          note: item.note ?? '',
          progress: item.progress ?? 0,
          bookmarked: Boolean(item.bookmarked),
          review_flag: Boolean(item.review_flag),
          plan: Array.isArray(item.plan) ? item.plan : [],
          planSummary: item.planSummary,
        })
      }
      // Clear stale local states for pages that no longer exist in backend states
      const prefix = sourceId + '/'
      for (const [k, existing] of Object.entries(states.value)) {
        if (!k.startsWith(prefix) || before.get(k) !== revisions.get(k)) continue
        const pid = k.slice(prefix.length)
        const hasStale =
          Boolean(existing.bookmarked) ||
          Boolean(existing.review_flag) ||
          Number(existing.progress ?? 0) > 0 ||
          Boolean(existing.note) ||
          (Array.isArray(existing.plan) && existing.plan.length > 0)
        if (!remotePageIds.has(pid) && !drafts[k] && hasStale) {
          cacheEntry(sourceId, pid, {
            note: '',
            progress: 0,
            bookmarked: false,
            review_flag: false,
            plan: [],
          })
        }
      }
    } catch {
      /* Offline fallback keeps cached states. */
    }
  }

  function resetLocalCache() {
    states.value = {}
    drafts = {}
    errors.value = {}
    for (const handle of retryTimers.values()) window.clearTimeout(handle)
    retryTimers.clear()
    try {
      localStorage.removeItem('learning-library:page-states')
      localStorage.removeItem(draftKey)
    } catch {
      /* Ignore storage errors. */
    }
  }

  function retry() {
    if (activeSourceId?.value) void loadSourceStates(activeSourceId.value)
    if (!selected.value) return
    const id = key(selected.value)
    delete errors.value[id]
    void load(selected.value, false)
  }

  watch(selected, p => {
    if (p) void load(p)
  })

  if (activeSourceId) {
    watch(
      activeSourceId,
      id => {
        if (id) void loadSourceStates(id)
      },
      { immediate: true },
    )
  }

  onBeforeUnmount(() => {
    for (const handle of retryTimers.values()) window.clearTimeout(handle)
    retryTimers.clear()
  })

  return { state, states, bookmarkedIds, reviewIds, progressByPageId, error, saving, update, retry, loadSourceStates, resetLocalCache }
}
