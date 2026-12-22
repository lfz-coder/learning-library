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
import { useStoragePaths } from './useStoragePaths'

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
  chapterVariants?: string[]
}

export interface ExportPopoverDeps {
  capabilities: Ref<ConvertCapabilities | null>
  exportContext: () => ExportContext
  exportChapterMarkdown: (framework?: string, forceBrowser?: boolean) => Promise<void>
  exportSourceMarkdown: (framework?: string, forceBrowser?: boolean) => Promise<void>
  exportSourceZip: (forceBrowser?: boolean) => Promise<void>
  openStorageSettings?: () => void
}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export function useExportPopover(deps: ExportPopoverDeps) {
  const { showToast } = useToast()
  const storagePaths = useStoragePaths()

  const open = ref(false)
  const phase = ref<ExportPhase>('idle')
  const scope = ref<ExportScope>('chapter')
  const progress = ref(0)
  const errorText = ref('')
  const activeTarget = ref<ExportTargetId | null>(null)
  const sourceFrameworks = ref<string[]>([])
  const loadingFrameworks = ref(false)
  const selectedFramework = ref<string>('all')
  const frameworkHint = ref('')
  const forceBrowserDownload = ref(false)
  const rootEl = shallowRef<HTMLElement | null>(null)

  const usingDefaultDir = computed(
    () => storagePaths.exportMode.value === 'directory' && !forceBrowserDownload.value,
  )

  const sourceFrameworkCache = new Map<string, string[]>()
  const inFlightFrameworks = new Map<string, Promise<string[]>>()
  const cacheGeneration = new Map<string, number>()
  const frameworkChoiceBySource = new Map<string, string>()

  let runToken = 0
  let activeJobId = ''
  let lastTarget: ExportTargetId | null = null

  const context = computed(() => deps.exportContext())
  const hasSource = computed(() => !!context.value.sourceId)
  const hasChapter = computed(() => !!context.value.sourceId && !!context.value.pageId)
  const busy = computed(() => phase.value === 'converting')
  const convertAvailable = computed(() => !!deps.capabilities.value?.enabled)
  const formats = computed<DonutSlice[]>(() => buildExportSlices(deps.capabilities.value))
  const chapterFrameworks = computed<string[]>(() => {
    const list = context.value.chapterVariants
    return Array.isArray(list) && list.length >= 2 ? list : []
  })
  const frameworks = computed<string[]>(() => {
    if (scope.value === 'chapter' && chapterFrameworks.value.length >= 2) {
      return chapterFrameworks.value
    }
    if (sourceFrameworks.value.length >= 2) return sourceFrameworks.value
    if (chapterFrameworks.value.length >= 2) return chapterFrameworks.value
    return []
  })
  const hasFrameworks = computed(() => frameworks.value.length >= 2)
  const showFrameworkLoading = computed(() => !hasFrameworks.value && loadingFrameworks.value)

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

  function syncSelectedFramework(list: string[] = frameworks.value) {
    const sourceId = context.value.sourceId
    if (!sourceId || list.length < 2) {
      selectedFramework.value = 'all'
      return
    }
    selectedFramework.value = pickDefaultFramework(sourceId, list, context.value.activeVariant)
  }

  function ensureSourceFrameworks(sourceId: string): Promise<string[]> {
    if (!sourceId) {
      sourceFrameworks.value = []
      loadingFrameworks.value = false
      syncSelectedFramework([])
      return Promise.resolve([])
    }
    const cached = sourceFrameworkCache.get(sourceId)
    if (cached) {
      if (context.value.sourceId === sourceId) {
        sourceFrameworks.value = cached
        loadingFrameworks.value = false
        syncSelectedFramework()
      }
      return Promise.resolve(cached)
    }
    const existing = inFlightFrameworks.get(sourceId)
    if (existing) {
      if (context.value.sourceId === sourceId) loadingFrameworks.value = true
      return existing
    }
    const gen = cacheGeneration.get(sourceId) ?? 0
    if (context.value.sourceId === sourceId) loadingFrameworks.value = true
    const promise = fetchFrameworks(sourceId)
      .then(list => {
        if ((cacheGeneration.get(sourceId) ?? 0) === gen) {
          sourceFrameworkCache.set(sourceId, list)
          if (context.value.sourceId === sourceId) {
            sourceFrameworks.value = list
            syncSelectedFramework()
          }
        }
        return list
      })
      .catch(() => {
        if (context.value.sourceId === sourceId && (cacheGeneration.get(sourceId) ?? 0) === gen) {
          sourceFrameworks.value = []
          syncSelectedFramework()
        }
        return []
      })
      .finally(() => {
        if (inFlightFrameworks.get(sourceId) === promise) {
          inFlightFrameworks.delete(sourceId)
        }
        if (context.value.sourceId === sourceId) {
          loadingFrameworks.value = inFlightFrameworks.has(sourceId)
        }
      })
    inFlightFrameworks.set(sourceId, promise)
    return promise
  }

  function invalidateFrameworks(sourceId?: string) {
    if (sourceId) {
      cacheGeneration.set(sourceId, (cacheGeneration.get(sourceId) ?? 0) + 1)
      sourceFrameworkCache.delete(sourceId)
      inFlightFrameworks.delete(sourceId)
      if (context.value.sourceId === sourceId) {
        sourceFrameworks.value = []
        syncSelectedFramework()
        void ensureSourceFrameworks(sourceId)
      }
      return
    }
    for (const id of new Set([...sourceFrameworkCache.keys(), ...inFlightFrameworks.keys()])) {
      cacheGeneration.set(id, (cacheGeneration.get(id) ?? 0) + 1)
    }
    sourceFrameworkCache.clear()
    inFlightFrameworks.clear()
    sourceFrameworks.value = []
    syncSelectedFramework()
    if (context.value.sourceId) void ensureSourceFrameworks(context.value.sourceId)
  }

  function openPanel(preferredScope?: ExportScope) {
    if (open.value) return
    const ctx = context.value
    scope.value = preferredScope
      ? (preferredScope === 'chapter' && !ctx.pageId ? 'source' : preferredScope)
      : (ctx.pageId ? 'chapter' : 'source')
    frameworkHint.value = ''
    if (phase.value === 'error') {
      phase.value = 'idle'
      errorText.value = ''
    }
    syncSelectedFramework()
    forceBrowserDownload.value = false
    open.value = true
    void storagePaths.refresh(false)
    if (ctx.sourceId) void ensureSourceFrameworks(ctx.sourceId)
  }

  function toggleForceBrowser() {
    if (busy.value) return
    forceBrowserDownload.value = !forceBrowserDownload.value
  }

  function openExportPathSettings() {
    close()
    deps.openStorageSettings?.()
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
    frameworkHint.value = ''
    syncSelectedFramework()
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
    frameworkHint.value = ''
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
    frameworkHint.value = ''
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
      await deps.exportSourceZip(forceBrowserDownload.value)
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
    const hadVisibleFrameworks = hasFrameworks.value
    activeJobId = ''
    activeTarget.value = id
    lastTarget = id
    progress.value = slice.mode === 'sync' ? 40 : 8
    errorText.value = ''
    frameworkHint.value = ''
    phase.value = 'converting'
    try {
      let fwList: string[]
      if (scope.value === 'chapter' && chapterFrameworks.value.length >= 2) {
        fwList = chapterFrameworks.value
      } else {
        fwList = await ensureSourceFrameworks(ctx.sourceId)
        if (token !== runToken) return
        if (fwList.length >= 2 && !hadVisibleFrameworks) {
          phase.value = 'idle'
          progress.value = 0
          activeTarget.value = null
          syncSelectedFramework(fwList)
          frameworkHint.value = '已检测到多个代码框架版本，请确认版本后再次点击导出'
          return
        }
      }
      const framework = fwList.length >= 2 ? (selectedFramework.value || 'all') : undefined
      const pageId = scope.value === 'chapter' ? ctx.pageId : null
      if (slice.mode === 'sync') {
        if (pageId) await deps.exportChapterMarkdown(framework, forceBrowserDownload.value)
        else await deps.exportSourceMarkdown(framework, forceBrowserDownload.value)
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
      const outcome = await downloadConvertJob(done.id, `${base}.${id}`, {
        forceBrowser: forceBrowserDownload.value,
      })
      storagePaths.showExportSuccessToast(outcome)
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
    const target = event.target as Element | null
    if (target && rootEl.value?.contains(target)) return
    if (target && typeof target.closest === 'function' && target.closest('.export-panel')) return
    close()
  }

  // Keep scope valid if chapter changes while open
  watch(() => context.value.pageId, pageId => {
    if (open.value && !pageId && scope.value === 'chapter') {
      scope.value = 'source'
    }
  })

  // Silently prefetch & cache framework list whenever active source changes
  watch(() => context.value.sourceId, sourceId => {
    frameworkHint.value = ''
    sourceFrameworks.value = sourceId ? (sourceFrameworkCache.get(sourceId) ?? []) : []
    loadingFrameworks.value = sourceId ? inFlightFrameworks.has(sourceId) : false
    syncSelectedFramework()
    if (sourceId) {
      void ensureSourceFrameworks(sourceId)
    }
  }, { immediate: true })

  // Keep selected framework aligned with the chapter's detected variants and active reader tab
  watch([chapterFrameworks, () => context.value.activeVariant], () => {
    syncSelectedFramework()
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
    showFrameworkLoading,
    selectedFramework,
    frameworkHint,
    defaultExportDir: storagePaths.defaultExportDir,
    exportMode: storagePaths.exportMode,
    forceBrowserDownload,
    usingDefaultDir,
    toggleForceBrowser,
    openExportPathSettings,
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
    invalidateFrameworks,
    exportZip,
    exportFormat,
    cancel,
    retry,
    close,
    closePanel: close,
  }
}

export type ExportPopoverController = ReturnType<typeof useExportPopover>
