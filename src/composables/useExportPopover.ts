import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import {
  cancelConvertJob,
  downloadConvertJob,
  fetchFrameworks,
  getConvertJob,
  startExportConvert,
} from '../lib/convertApi'
import {
  buildExportSlices,
  FORMAT_CARD_META,
  type ConvertCapabilities,
  type ConvertFormatId,
  type DonutSlice,
} from '../lib/convertFormats'
import { useToast } from './useToast'

export type ExportScope = 'chapter' | 'source'
export type ExportPhase = 'idle' | 'converting' | 'error'
export type ExportTargetId = ConvertFormatId | 'zip'

export interface ExportContext {
  sourceId: string
  pageId: string | null
  chapterTitle: string
  sourceName: string
  pageCount: number
  activeVariant: string
}

export interface ExportPopoverDeps {
  capabilities: Ref<ConvertCapabilities | null>
  exportContext: () => ExportContext
  exportChapterMarkdown: (framework?: string) => Promise<void>
  exportSourceMarkdown: (framework?: string) => Promise<void>
  exportSourceZip: () => Promise<void>
}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export function useExportPopover(deps: ExportPopoverDeps) {
  const { showToast } = useToast()

  const open = ref(false)
  const phase = ref<ExportPhase>('idle')
  const scope = ref<ExportScope>('chapter')
  const progress = ref(0)
  const errorText = ref('')
  const activeTarget = ref<ExportTargetId | null>(null)
  const frameworks = ref<string[]>([])
  const loadingFrameworks = ref(false)
  const selectedFramework = ref<string>('all')
  const rootEl = shallowRef<HTMLElement | null>(null)

  const frameworkCache = new Map<string, string[]>()
  const frameworkChoiceBySource = new Map<string, string>()

  let runToken = 0
  let activeJobId = ''
  let lastTarget: ExportTargetId | null = null
  let frameworkRequestId = 0

  const context = computed(() => deps.exportContext())
  const hasSource = computed(() => !!context.value.sourceId)
  const hasChapter = computed(() => !!context.value.sourceId && !!context.value.pageId)
  const busy = computed(() => phase.value === 'converting')
  const convertAvailable = computed(() => !!deps.capabilities.value?.enabled)
  const formats = computed<DonutSlice[]>(() => buildExportSlices(deps.capabilities.value))
  const hasFrameworks = computed(() => frameworks.value.length >= 2)

  const targetHint = computed(() => {
    const ctx = context.value
    if (!ctx.sourceId) return '请先打开一个资料源'
    if (scope.value === 'chapter' && ctx.pageId) {
      return ctx.chapterTitle ? `《${ctx.chapterTitle}》` : '当前章节'
    }
    const name = ctx.sourceName || ctx.sourceId
    return ctx.pageCount > 0 ? `${name} · 共 ${ctx.pageCount} 篇` : name
  })

  const statusLabel = computed(() => {
    if (!activeTarget.value) return '正在导出…'
    if (activeTarget.value === 'zip') return '正在打包离线知识包…'
    const meta = FORMAT_CARD_META[activeTarget.value]
    return `正在生成 ${meta?.title || activeTarget.value.toUpperCase()}…`
  })

  function pickDefaultFramework(sourceId: string, list: string[], activeVariant: string): string {
    const remembered = frameworkChoiceBySource.get(sourceId)
    if (remembered && (remembered === 'all' || list.includes(remembered))) return remembered
    if (activeVariant) {
      const matched = list.find(item => item.toLowerCase() === activeVariant.toLowerCase())
      if (matched) return matched
    }
    return 'all'
  }

  async function ensureFrameworks(sourceId: string): Promise<string[]> {
    if (!sourceId) {
      frameworks.value = []
      selectedFramework.value = 'all'
      return []
    }
    const cached = frameworkCache.get(sourceId)
    if (cached) {
      frameworks.value = cached
      if (cached.length >= 2) {
        selectedFramework.value = pickDefaultFramework(sourceId, cached, context.value.activeVariant)
      } else {
        selectedFramework.value = 'all'
      }
      return cached
    }
    const req = ++frameworkRequestId
    loadingFrameworks.value = true
    try {
      const list = await fetchFrameworks(sourceId)
      frameworkCache.set(sourceId, list)
      if (req === frameworkRequestId && context.value.sourceId === sourceId) {
        frameworks.value = list
        selectedFramework.value = list.length >= 2
          ? pickDefaultFramework(sourceId, list, context.value.activeVariant)
          : 'all'
      }
      return list
    } catch {
      if (req === frameworkRequestId && context.value.sourceId === sourceId) {
        frameworks.value = []
        selectedFramework.value = 'all'
      }
      return []
    } finally {
      if (req === frameworkRequestId) loadingFrameworks.value = false
    }
  }

  function openPanel(preferredScope?: ExportScope) {
    if (open.value) return
    const ctx = context.value
    scope.value = preferredScope
      ? (preferredScope === 'chapter' && !ctx.pageId ? 'source' : preferredScope)
      : (ctx.pageId ? 'chapter' : 'source')
    if (phase.value === 'error') {
      phase.value = 'idle'
      errorText.value = ''
    }
    open.value = true
    if (ctx.sourceId) void ensureFrameworks(ctx.sourceId)
  }

  function togglePanel() {
    if (open.value) {
      if (!busy.value) close()
    } else {
      openPanel()
    }
  }

  function setScope(next: ExportScope) {
    if (busy.value) return
    if (next === 'chapter' && !hasChapter.value) return
    if (next === 'source' && !hasSource.value) return
    scope.value = next
    if (phase.value === 'error') {
      phase.value = 'idle'
      errorText.value = ''
    }
  }

  function toggleScope() {
    if (busy.value || !hasChapter.value) return
    setScope(scope.value === 'chapter' ? 'source' : 'chapter')
  }

  function selectFramework(name: string) {
    if (busy.value) return
    if (name !== 'all' && !frameworks.value.includes(name)) return
    selectedFramework.value = name
    if (context.value.sourceId) {
      frameworkChoiceBySource.set(context.value.sourceId, name)
    }
    if (phase.value === 'error') {
      phase.value = 'idle'
      errorText.value = ''
    }
  }

  function cancel() {
    if (phase.value !== 'converting') return
    runToken++
    if (activeJobId) void cancelConvertJob(activeJobId)
    activeJobId = ''
    phase.value = 'idle'
    progress.value = 0
    activeTarget.value = null
    errorText.value = ''
  }

  function close() {
    if (phase.value === 'converting') {
      runToken++
      if (activeJobId) void cancelConvertJob(activeJobId)
      activeJobId = ''
    }
    open.value = false
    phase.value = 'idle'
    progress.value = 0
    activeTarget.value = null
    errorText.value = ''
  }

  async function pollJob(id: string, token: number) {
    activeJobId = id
    for (;;) {
      if (token !== runToken) throw new Error('已取消')
      const job = await getConvertJob(id)
      if (token !== runToken) throw new Error('已取消')
      progress.value = Math.min(100, Math.max(0, Math.round(job.progress ?? 0)))
      if (job.status === 'succeeded') return job
      if (job.status === 'failed' || job.status === 'cancelled') {
        throw new Error(job.error || job.message || '导出失败')
      }
      await sleep(1000)
    }
  }

  async function exportZip() {
    if (busy.value || !hasSource.value) return
    const token = ++runToken
    activeJobId = ''
    activeTarget.value = 'zip'
    lastTarget = 'zip'
    progress.value = 40
    errorText.value = ''
    phase.value = 'converting'
    try {
      await deps.exportSourceZip()
      if (token === runToken) close()
    } catch (cause) {
      if (token !== runToken) return
      const msg = cause instanceof Error ? cause.message : '导出离线知识包失败'
      errorText.value = msg
      phase.value = 'error'
    }
  }

  async function exportFormat(id: ConvertFormatId) {
    const slice = formats.value.find(item => item.id === id)
    if (!slice || !slice.enabled || busy.value) return
    const ctx = context.value
    if (!ctx.sourceId) {
      errorText.value = '没有可导出的资料源'
      phase.value = 'error'
      return
    }
    const token = ++runToken
    activeJobId = ''
    activeTarget.value = id
    lastTarget = id
    progress.value = slice.mode === 'sync' ? 40 : 8
    errorText.value = ''
    phase.value = 'converting'
    try {
      const fwList = await ensureFrameworks(ctx.sourceId)
      if (token !== runToken) return
      const framework = fwList.length >= 2 ? (selectedFramework.value || 'all') : undefined
      const pageId = scope.value === 'chapter' ? ctx.pageId : null
      if (slice.mode === 'sync') {
        if (pageId) await deps.exportChapterMarkdown(framework)
        else await deps.exportSourceMarkdown(framework)
        if (token === runToken) close()
        return
      }
      const job = await startExportConvert({
        sourceId: ctx.sourceId,
        pageId,
        format: id,
        visual: id === 'pdf',
        framework,
      })
      const done = await pollJob(job.id, token)
      const base = pageId ? ctx.chapterTitle || 'chapter' : ctx.sourceName || ctx.sourceId
      const filename = await downloadConvertJob(done.id, `${base}.${id}`)
      showToast(`已导出 ${filename}`, 'success')
      if (token === runToken) close()
    } catch (cause) {
      if (token !== runToken) return
      const msg = cause instanceof Error ? cause.message : '导出失败'
      errorText.value = msg
      phase.value = 'error'
      showToast(msg, 'error')
    }
  }

  function retry() {
    if (phase.value !== 'error' || !lastTarget) return
    if (lastTarget === 'zip') void exportZip()
    else void exportFormat(lastTarget)
  }

  function getFormatButtons(): HTMLButtonElement[] {
    if (!rootEl.value) return []
    return Array.from(rootEl.value.querySelectorAll<HTMLButtonElement>('[data-export-item]:not(:disabled)'))
  }

  function stepFocus(delta: number) {
    const items = getFormatButtons()
    if (!items.length) return
    const current = document.activeElement instanceof HTMLButtonElement
      ? items.indexOf(document.activeElement)
      : -1
    const next = current < 0
      ? (delta > 0 ? 0 : items.length - 1)
      : (current + delta + items.length) % items.length
    items[next]?.focus({ preventScroll: true })
  }

  function onKeydown(event: KeyboardEvent) {
    if (!open.value) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (busy.value) return
    if (event.key === 'Tab') {
      if (hasChapter.value) {
        event.preventDefault()
        toggleScope()
      }
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      stepFocus(event.key === 'ArrowDown' ? 2 : 1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      stepFocus(event.key === 'ArrowUp' ? -2 : -1)
    } else if (event.key === 'Enter') {
      const target = event.target as HTMLElement | null
      if (target && rootEl.value?.contains(target) && target.closest('button')) return
      const items = getFormatButtons()
      if (items[0]) {
        event.preventDefault()
        items[0].click()
      }
    }
  }

  function onPointerDown(event: PointerEvent) {
    if (!open.value || busy.value) return
    const target = event.target as Node | null
    if (target && rootEl.value?.contains(target)) return
    close()
  }

  // Keep scope valid if chapter changes while open
  watch(() => context.value.pageId, pageId => {
    if (open.value && !pageId && scope.value === 'chapter') {
      scope.value = 'source'
    }
  })

  // Refresh framework list if active source changes while open
  watch(() => context.value.sourceId, sourceId => {
    if (open.value && sourceId) {
      void ensureFrameworks(sourceId)
    }
  })

  watch(open, isOpen => {
    if (isOpen) {
      window.addEventListener('keydown', onKeydown)
      document.addEventListener('pointerdown', onPointerDown, true)
    } else {
      window.removeEventListener('keydown', onKeydown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  })

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
    document.removeEventListener('pointerdown', onPointerDown, true)
  })

  return {
    open,
    phase,
    scope,
    progress,
    errorText,
    activeTarget,
    frameworks,
    loadingFrameworks,
    selectedFramework,
    rootEl,
    hasSource,
    hasChapter,
    busy,
    convertAvailable,
    formats,
    hasFrameworks,
    targetHint,
    statusLabel,
    openPanel,
    togglePanel,
    setScope,
    toggleScope,
    selectFramework,
    exportZip,
    exportFormat,
    cancel,
    retry,
    close,
  }
}

export type ExportPopoverController = ReturnType<typeof useExportPopover>
