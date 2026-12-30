import { computed, onScopeDispose, ref } from 'vue'
import { editedSnapshot, fetchCatalog, fetchSnapshot } from '../lib/catalog'
import type { ContentPage } from '../types/library'

const LAST_PAGE_KEY = 'learning-library:last-read-pages'

function readLastPages(): Record<string, string> {
  try {
    const raw = JSON.parse(localStorage.getItem(LAST_PAGE_KEY) || '{}')
    return raw && typeof raw === 'object' ? (raw as Record<string, string>) : {}
  } catch {
    return {}
  }
}

function saveLastPage(sourceId: string, pageId: string) {
  if (!sourceId || !pageId) return
  try {
    const map = readLastPages()
    map[sourceId] = pageId
    localStorage.setItem(LAST_PAGE_KEY, JSON.stringify(map))
  } catch {
    /* Ignore quota/private-mode errors */
  }
}

export function useLibrary() {
  const pages = ref<ContentPage[]>([])
  const trash = ref<ContentPage[]>([])
  const reading = ref(false)
  const selected = ref<ContentPage | null>(null)
  const localHtml = ref('')
  const query = ref('')
  const loading = ref(true)
  const catalogError = ref('')
  const snapshotError = ref('')
  const error = catalogError
  let navigation: { controller: AbortController; pageId: string; hash: string; align?: () => void } | undefined
  onScopeDispose(() => navigation?.controller.abort())
  let generation = 0
  let request: AbortController | undefined
  let refreshing = false
  let refreshPending = false

  const filtered = computed(() => {
    const term = query.value.trim().toLocaleLowerCase()
    if (!term) return pages.value
    const byId = new Map(pages.value.map(page => [page.id, page]))
    const matched = new Set<string>()
    for (const page of pages.value) {
      if (!page.title.toLocaleLowerCase().includes(term)) continue
      let current: ContentPage | undefined = page
      while (current && !matched.has(current.id)) {
        matched.add(current.id)
        current = current.parentId ? byId.get(current.parentId) : undefined
      }
    }
    return pages.value.filter(page => matched.has(page.id))
  })

  async function load(sourceId = 'd2l-zh', preferredId?: string) {
    const revision = ++generation
    navigation?.controller.abort()
    request?.abort()
    reading.value = false
    loading.value = true
    refreshing = false
    refreshPending = false
    catalogError.value = ''
    snapshotError.value = ''
    trash.value = []
    pages.value = []
    selected.value = null
    localHtml.value = ''
    try {
      if (!sourceId) return
      const catalog = await fetchCatalog(sourceId)
      if (revision !== generation) return
      trash.value = catalog.trash
      const manifest = catalog.pages
      pages.value = manifest
      if (manifest.length) {
        const targetId = preferredId ?? readLastPages()[sourceId]
        await select(manifest.find(page => page.id === targetId) ?? manifest[0])
      }
    } catch (cause) {
      if (revision === generation) catalogError.value = cause instanceof Error ? cause.message : '目录加载失败'
    } finally {
      if (revision === generation) {
        loading.value = false
        if (!pages.value.length || catalogError.value) reading.value = false
        if (refreshPending) void refreshCatalog(sourceId)
      }
    }
  }

  async function select(page: ContentPage) {
    navigation?.controller.abort()
    request?.abort()
    const controller = new AbortController()
    request = controller
    selected.value = page
    saveLastPage(page.sourceId, page.id)
    localHtml.value = ''
    snapshotError.value = ''
    reading.value = false
    if (!page.localPath && !page.edited) return
    reading.value = true
    try {
      const html = page.edited ? await editedSnapshot(page,controller.signal) : await fetchSnapshot(page.snapshotFolder ?? page.sourceId, page.localPath!, controller.signal, page.originalUrl)
      if (!controller.signal.aborted) localHtml.value = html
    } catch (cause) {
      if (!controller.signal.aborted) {
        snapshotError.value = cause instanceof Error && cause.message ? cause.message : '页面快照加载失败'
      }
    } finally { if(!controller.signal.aborted) reading.value=false }
  }

  async function retrySnapshot() {
    if (!selected.value) return
    await select(selected.value)
  }

  function followLink(link: URL, body: HTMLElement) {
    const hash = link.hash
    const url = new URL(link)
    url.hash = ''
    const page = hash && !selected.value?.originalUrl && url.href === location.href.split('#')[0]
      ? selected.value
      : pages.value.find(item => item.originalUrl === url.href)
    if (!page) return false
    const samePage = selected.value?.id === page.id
    if (!samePage) void select(page)
    navigation?.controller.abort()
    const controller = new AbortController()
    navigation = { controller, pageId: page.id, hash }
    const { signal } = controller
    const cancel = () => controller.abort()
    signal.addEventListener('abort', () => { navigation = undefined }, { once: true })
    for (const type of ['wheel', 'touchmove', 'pointerdown'] as const) {
      window.addEventListener(type, cancel, { capture: true, passive: true, signal })
    }
    window.addEventListener('keydown', event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) cancel()
    }, { capture: true, signal })

    if (samePage) snapshotReady(page.id, body)
    return true
  }

  // The outgoing chapter remains mounted during the out-in transition. Only
  // resolve IDs against the new snapshot after it has generated its outline.
  function snapshotReady(pageId: string, snapshot: HTMLElement) {
    if (!navigation || navigation.pageId !== pageId || navigation.align) return
    const { controller, hash } = navigation
    let id = hash.slice(1)
    try { id = decodeURIComponent(id) } catch { /* Preserve literal fragment. */ }
    const target = id && snapshot.querySelector('#' + CSS.escape(id))
    const reader = snapshot.closest('.reader')
    if (!target || !reader) {
      reader?.scrollIntoView({ block: 'start' })
      controller.abort()
      return
    }

    // Fonts and images can reflow content long after the first paint.
    const align = () => {
      if (!controller.signal.aborted && target.isConnected) target.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
    navigation.align = align
    const observer = new ResizeObserver(align)
    observer.observe(reader)
    controller.signal.addEventListener('abort', () => observer.disconnect(), { once: true })
    align()
  }

  function onReaderEntered() {
    // The enter transition translates the reader without changing its size.
    navigation?.align?.()
  }

  async function refreshCatalog(sourceId: string) {
    if (!sourceId) return
    if (loading.value || refreshing) {
      // Many progress ticks can arrive before one large catalog finishes.
      // Apply that response, then read the latest revision just once.
      refreshPending = true
      return
    }
    refreshing = true
    refreshPending = false
    const revision = generation
    try {
      const catalog = await fetchCatalog(sourceId)
      if (revision !== generation) return
      trash.value = catalog.trash
      pages.value = catalog.pages
      if (!selected.value && catalog.pages.length) {
        const rememberedId = readLastPages()[sourceId]
        await select(catalog.pages.find(p => p.id === rememberedId) ?? catalog.pages[0])
      } else if (selected.value) {
        const updated = catalog.pages.find(p => p.id === selected.value?.id)
        if (updated && (updated.localPath !== selected.value.localPath ||
            updated.revision !== selected.value.revision || updated.edited !== selected.value.edited)) {
          await select(updated)
        } else if (updated && (updated.title !== selected.value.title || updated.historyCount !== selected.value.historyCount)) {
          selected.value = updated
        }
      }
    } catch {
      /* Ignore transient errors during background polling. */
    } finally {
      if (revision === generation) {
        refreshing = false
        if (refreshPending) void refreshCatalog(sourceId)
      }
    }
  }

  async function reloadCurrent(sourceId: string, pageId: string) {
    if (!sourceId || !pageId) return
    const revision = ++generation
    navigation?.controller.abort()
    request?.abort()
    reading.value = false
    const controller = new AbortController()
    request = controller
    try {
      const catalog = await fetchCatalog(sourceId)
      if (revision !== generation || controller.signal.aborted) return
      const target = catalog.pages.find(p => p.id === pageId) ?? catalog.pages[0] ?? null
      trash.value = catalog.trash
      pages.value = catalog.pages
      selected.value = target
      catalogError.value = ''
      if (target) saveLastPage(target.sourceId, target.id)
      let html = ''
      let snapErr = ''
      if (target && (target.localPath || target.edited)) {
        reading.value = true
        try {
          html = target.edited
            ? await editedSnapshot(target, controller.signal)
            : await fetchSnapshot(target.snapshotFolder ?? target.sourceId, target.localPath!, controller.signal, target.originalUrl)
        } catch (snapCause) {
          snapErr = snapCause instanceof Error && snapCause.message ? snapCause.message : '页面快照加载失败'
        }
      }
      if (revision !== generation || controller.signal.aborted) return
      localHtml.value = html
      snapshotError.value = snapErr
    } catch (cause) {
      if (revision === generation && !controller.signal.aborted) {
        catalogError.value = cause instanceof Error ? cause.message : '章节刷新失败'
      }
    } finally {
      if (revision === generation && !controller.signal.aborted) {
        reading.value = false
      }
    }
  }

  function updatePageHistoryCount(pageId: string, historyCount: number) {
    pages.value = pages.value.map(p => (p.id === pageId ? { ...p, historyCount } : p))
    if (selected.value?.id === pageId) {
      selected.value = { ...selected.value, historyCount }
    }
  }

  function hasPendingNavigation(): boolean {
    return !!navigation
  }

  return { pages, trash, reading, selected, localHtml, query, loading, error, catalogError, snapshotError, filtered, load, reloadCurrent, refreshCatalog, retrySnapshot, updatePageHistoryCount, select, followLink, snapshotReady, onReaderEntered, hasPendingNavigation }
}
