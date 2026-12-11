import { computed, onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { ContentPage, SourceConfig } from '../types/library'
import { sanitizeSnapshot } from '../lib/catalog'
import { api } from '../lib/request'

interface PreviewContext {
  source?: SourceConfig | null
  page: ContentPage | null
  loading: boolean
  importing?: boolean
}

interface Preview {
  title: string
  url: string
  html: string
  previewLinks?: string[]
}

export function useLivePreview(props: PreviewContext, taskError: Ref<string | undefined>) {
  const livePage = ref<Preview | null>(null)
  const liveLoading = ref(false)
  const liveError = ref('')
  const requestedUrl = ref('')
  const previewUrl = computed(() => requestedUrl.value || props.source?.homepage || '')
  let controller: AbortController | undefined

  function stop() {
    controller?.abort()
    controller = undefined
    liveLoading.value = false
  }

  async function load(target: string) {
    const source = props.source
    if (!source?.homepage || props.importing || props.loading || props.page) return
    stop()
    const request = new AbortController()
    controller = request
    requestedUrl.value = target
    liveLoading.value = true
    liveError.value = ''
    const query = target === source.homepage ? '' : '?url=' + encodeURIComponent(target)
    const path = '/api/sources/' + encodeURIComponent(source.id) + '/live-preview' + query
    try {
      const data = await api<Preview>(path, 'GET', undefined, request.signal)
      if (request.signal.aborted) return
      const url = data.url || target
      requestedUrl.value = url
      livePage.value = {
        ...data, url, title: data.title || source.name,
        html: sanitizeSnapshot(data.html || '', source.id, url),
      }
    } catch (cause) {
      if (request.signal.aborted) return
      livePage.value = null
      liveError.value = cause instanceof Error ? cause.message : '在线页面加载失败'
    } finally {
      if (controller === request) {
        controller = undefined
        liveLoading.value = false
      }
    }
  }

  function followLiveLink(url: URL) {
    if (!props.source?.homepage) return false
    const home = new URL(props.source.homepage)
    const allowed = url.host === home.host || livePage.value?.previewLinks?.includes(url.href)
    if (!props.importing && ['http:', 'https:'].includes(url.protocol) && allowed) {
      void load(url.href)
    } else {
      window.open(url.href, '_blank', 'noopener')
    }
    return true
  }

  // Watch individual values so replacing a source with an equivalent server
  // record does not launch a second browser or discard an open article.
  watch([
    () => props.source?.id, () => props.source?.homepage, () => props.page?.id,
    () => props.loading, () => !!props.importing, () => props.source?.importMode ?? 'auto',
    () => props.source?.browserProfile ?? '', () => props.source?.adapter ?? 'auto',
    () => props.source?.proxy ?? '', () => props.source?.timeout, () => props.source?.retries,
    () => props.source?.crawlPattern,
  ], ([id, homepage, pageId, loading, importing], previous) => {
    const changed = previous[0] !== id || previous[1] !== homepage
    if (changed || pageId || !homepage) {
      livePage.value = null
      liveError.value = ''
      requestedUrl.value = ''
    }
    if (loading || pageId || !id || !homepage || importing) {
      stop()
      return
    }
    if (!changed && previous[4] && (livePage.value || liveError.value || taskError.value)) return
    void load(previewUrl.value)
  }, { immediate: true })
  onBeforeUnmount(stop)

  return { livePage, liveLoading, liveError, previewUrl, followLiveLink, retryPreview: () => load(previewUrl.value) }
}
