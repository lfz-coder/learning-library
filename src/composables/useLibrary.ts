import { computed, nextTick, ref } from 'vue'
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
  const error = ref('')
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
    request?.abort()
    loading.value = true
    refreshing = false
    refreshPending = false
    error.value = ''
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
      if (revision === generation) error.value = cause instanceof Error ? cause.message : '目录加载失败'
    } finally {
      if (revision === generation) {
        loading.value = false
        if (refreshPending) void refreshCatalog(sourceId)
      }
    }
  }

  async function select(page: ContentPage) {
    request?.abort()
    const controller = new AbortController()
    request = controller
    selected.value = page
    saveLastPage(page.sourceId, page.id)
    localHtml.value = ''
    error.value = ''
    reading.value = false
    if (!page.localPath && !page.edited) return
    reading.value = true
    try {
      const html = page.edited ? await editedSnapshot(page,controller.signal) : await fetchSnapshot(page.snapshotFolder ?? page.sourceId, page.localPath!, controller.signal, page.originalUrl)
      if (!controller.signal.aborted) localHtml.value = html
    } catch {
      if (!controller.signal.aborted) error.value = '页面快照加载失败'
    } finally { if(!controller.signal.aborted) reading.value=false }
  }

  function followLink(link: URL) {
    const hash = link.hash
    const url = new URL(link)
    url.hash = ''
    const page = pages.value.find(item => item.originalUrl === url.href)
    if (!page) return false
    void (async () => {
      if (selected.value?.id !== page.id) await select(page)
      await nextTick()
      if (selected.value?.id !== page.id) return
      let id = hash.slice(1)
      try { id = decodeURIComponent(id) } catch { /* Preserve literal fragment. */ }
      const target = id && document.querySelector('.snapshot #' + CSS.escape(id))
      const destination = target || document.querySelector('.reader')
      destination?.scrollIntoView({block:'start'})
    })()
    return true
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
        } else if (updated && updated.title !== selected.value.title) {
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

  return { pages, trash, reading, selected, localHtml, query, loading, error, filtered, load, refreshCatalog, select, followLink }
}
