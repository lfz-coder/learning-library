import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import type { ImportTask } from '../types/library'
import {
  cancelConvertJob,
  downloadConvertJob,
  fetchFormats,
  getConvertJob,
  startFileConvert,
} from '../lib/convertApi'
import {
  buildImportSlices,
  displayExt,
  extFromFilename,
  FORMAT_CARD_META,
  intersectSlices,
  isIngestTarget,
  type ConvertFormatId,
  type DonutSlice,
} from '../lib/convertFormats'
import { useToast } from './useToast'
import { useStoragePaths } from './useStoragePaths'

export type DropPhase = 'closed' | 'dragging' | 'choose' | 'converting' | 'error'

export interface UploadFailure extends Error {
  failedFiles?: File[]
}

export interface FileDropConvertDeps {
  tasks: Ref<ImportTask[]>
  uploadFiles: (files: File[], target: 'html' | 'md') => Promise<ImportTask[]>
  onIngested: (tasks: ImportTask[]) => Promise<void> | void
}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export function useFileDropConvert(deps: FileDropConvertDeps) {
  const { showToast } = useToast()
  const { showExportSuccessToast } = useStoragePaths()

  const phase = ref<DropPhase>('closed')
  const slices = ref<DonutSlice[]>(buildImportSlices(null))
  const hoverId = ref<ConvertFormatId | null>(null)
  const activeId = ref<ConvertFormatId | null>(null)
  const progress = ref(0)
  const errorText = ref('')
  const dragCount = ref(0)
  const dragExt = ref('')
  const cardEl = shallowRef<HTMLElement | null>(null)

  let runToken = 0
  let activeJobId = ''
  let pendingFiles: File[] = []
  let lastTarget: ConvertFormatId | null = null
  let sliceRequest = 0

  const open = computed(() => phase.value !== 'closed')
  const busy = computed(() => phase.value === 'converting')
  const hovered = computed(() => (hoverId.value ? slices.value.find(s => s.id === hoverId.value) ?? null : null))

  const countLabel = computed(() => {
    if (dragCount.value <= 0) return '拖入文件'
    if (dragCount.value === 1) {
      const ext = displayExt(dragExt.value)
      return ext ? `1 个 ${ext}` : '1 个文件'
    }
    return `${dragCount.value} 个文件`
  })

  const subtitle = computed(() => {
    if (phase.value === 'dragging') {
      if (hovered.value) {
        return hovered.value.mode === 'ingest'
          ? `松开即可入库为 ${hovered.value.label}`
          : `松开即可转换为 ${hovered.value.label}`
      }
      return '松开以选择目标格式，或直接拖到下方卡片'
    }
    if (phase.value === 'choose') {
      return '选带「入库」标签可直接加入资料库，或转换为其他格式下载'
    }
    if (phase.value === 'converting') {
      const target = activeId.value ? FORMAT_CARD_META[activeId.value]?.title || activeId.value.toUpperCase() : ''
      const slice = activeId.value ? slices.value.find(s => s.id === activeId.value) : null
      return slice?.mode === 'ingest' ? `正在入库为 ${target}…` : `正在转换为 ${target}…`
    }
    return ''
  })

  function resetRun() {
    runToken++
    activeJobId = ''
    progress.value = 0
    errorText.value = ''
  }

  function close() {
    if (phase.value === 'converting') {
      runToken++
      if (activeJobId) void cancelConvertJob(activeJobId)
      activeJobId = ''
    }
    phase.value = 'closed'
    hoverId.value = null
    activeId.value = null
    pendingFiles = []
    lastTarget = null
    progress.value = 0
    errorText.value = ''
  }

  function cancel() {
    if (phase.value !== 'converting') return
    runToken++
    if (activeJobId) void cancelConvertJob(activeJobId)
    activeJobId = ''
    activeId.value = null
    progress.value = 0
    errorText.value = ''
    phase.value = pendingFiles.length ? 'choose' : 'closed'
  }

  function fail(message: string) {
    errorText.value = message
    phase.value = 'error'
    showToast(message, 'error')
  }

  async function resolveSlicesForExt(ext: string) {
    const request = ++sliceRequest
    if (!ext) {
      slices.value = buildImportSlices(null)
      return
    }
    try {
      const info = await fetchFormats(ext)
      if (request !== sliceRequest || phase.value === 'closed') return
      slices.value = buildImportSlices(info.targets ?? [])
    } catch {
      if (request !== sliceRequest) return
      slices.value = buildImportSlices(null)
    }
  }

  async function resolveSlicesForFiles(files: File[]) {
    const request = ++sliceRequest
    const exts = Array.from(new Set(files.map(file => extFromFilename(file.name)).filter(Boolean))).slice(0, 4)
    if (!exts.length) {
      slices.value = buildImportSlices(null)
      return
    }
    try {
      const infos = await Promise.all(exts.map(ext => fetchFormats(ext)))
      if (request !== sliceRequest || phase.value !== 'choose') return
      slices.value = intersectSlices(infos.map(info => buildImportSlices(info.targets ?? [])))
      if (!slices.value.some(slice => slice.enabled)) {
        fail(`暂不支持 ${exts.map(displayExt).join(' / ')} 文件`)
      }
    } catch {
      if (request !== sliceRequest) return
      slices.value = buildImportSlices(null)
    }
  }

  function hitTestFormat(px: number, py: number): ConvertFormatId | null {
    if (!cardEl.value) return null
    const items = cardEl.value.querySelectorAll<HTMLElement>('[data-drop-format]')
    for (const el of items) {
      const rect = el.getBoundingClientRect()
      if (px >= rect.left && px <= rect.right && py >= rect.top && py <= rect.bottom) {
        const id = el.dataset.dropFormat as ConvertFormatId | undefined
        if (!id) continue
        const slice = slices.value.find(s => s.id === id)
        return slice?.enabled ? id : null
      }
    }
    return null
  }

  function beginDrag(info: { count: number; ext: string }) {
    if (busy.value) return
    resetRun()
    dragCount.value = info.count
    dragExt.value = info.ext
    pendingFiles = []
    hoverId.value = null
    activeId.value = null
    slices.value = buildImportSlices(null)
    phase.value = 'dragging'
    void resolveSlicesForExt(info.ext)
  }

  function moveDrag(px: number, py: number) {
    if (phase.value !== 'dragging') return
    hoverId.value = hitTestFormat(px, py)
  }

  function leaveDrag() {
    if (phase.value === 'dragging') close()
  }

  function dropFiles(files: File[], px: number, py: number) {
    if (busy.value) return
    if (!files.length) {
      close()
      return
    }
    if (phase.value !== 'dragging') {
      beginDrag({ count: files.length, ext: extFromFilename(files[0]?.name ?? '') })
    }
    pendingFiles = files
    dragCount.value = files.length
    dragExt.value = extFromFilename(files[0]?.name ?? '')
    const hit = hitTestFormat(px, py)
    hoverId.value = null
    if (hit) {
      void start(hit)
      return
    }
    phase.value = 'choose'
    void resolveSlicesForFiles(files)
  }

  function waitForTasks(ids: string[], token: number) {
    return new Promise<void>((resolve, reject) => {
      const stop = watch(
        () => deps.tasks.value,
        () => check(),
      )
      function check() {
        if (token !== runToken) {
          stop()
          reject(new Error('已取消'))
          return
        }
        const found = ids
          .map(id => deps.tasks.value.find(task => task.id === id))
          .filter((task): task is ImportTask => !!task)
        if (found.length) {
          progress.value = found.reduce((sum, task) => sum + (task.progress || 0), 0) / found.length
        }
        if (found.length === ids.length && found.every(task => task.status === 'succeeded')) {
          stop()
          resolve()
        } else if (found.some(task => ['failed', 'cancelled', 'needs_reimport'].includes(task.status))) {
          stop()
          reject(new Error(found.find(task => task.error)?.error || '导入失败'))
        }
      }
      check()
    })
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
        throw new Error(job.error || job.message || '转换失败')
      }
      await sleep(1000)
    }
  }

  function fallbackName(files: File[], target: ConvertFormatId) {
    const base = (files[0]?.name ?? 'converted').replace(/\.[^.]+$/, '')
    return `${base}.${target}`
  }

  async function start(id: ConvertFormatId) {
    const slice = slices.value.find(s => s.id === id)
    if (!slice || !slice.enabled || busy.value) return
    const files = pendingFiles
    if (!files.length) {
      fail('没有可转换的文件')
      return
    }
    resetRun()
    const token = runToken
    activeId.value = id
    lastTarget = id
    progress.value = 8
    phase.value = 'converting'
    try {
      if (slice.mode === 'ingest' && isIngestTarget(slice.id)) {
        let tasks: ImportTask[]
        try {
          tasks = await deps.uploadFiles(files, slice.id)
        } catch (cause) {
          const failed = (cause as UploadFailure)?.failedFiles
          if (failed?.length) pendingFiles = failed
          throw cause
        }
        await waitForTasks(tasks.map(task => task.id), token)
        await deps.onIngested(tasks)
        showToast(`已入库 ${tasks.length} 个文件`, 'success')
      } else {
        const job = await startFileConvert(files, slice.id)
        const done = await pollJob(job.id, token)
        const outcome = await downloadConvertJob(done.id, fallbackName(files, slice.id))
        showExportSuccessToast(outcome, `已转换 ${outcome.filename}`)
      }
      if (token === runToken) close()
    } catch (cause) {
      if (token !== runToken) return
      fail(cause instanceof Error ? cause.message : '转换失败')
    }
  }

  function retry() {
    if (phase.value !== 'error' || !lastTarget) return
    void start(lastTarget)
  }

  function onKeydown(event: KeyboardEvent) {
    if (!open.value) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }

  function onPointerDown(event: PointerEvent) {
    if (phase.value !== 'choose' && phase.value !== 'error') return
    const target = event.target as Node | null
    if (target && cardEl.value?.contains(target)) return
    close()
  }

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
    phase,
    slices,
    hoverId,
    activeId,
    progress,
    errorText,
    cardEl,
    open,
    busy,
    hovered,
    countLabel,
    subtitle,
    beginDrag,
    moveDrag,
    leaveDrag,
    dropFiles,
    start,
    cancel,
    retry,
    close,
  }
}

export type FileDropConvertController = ReturnType<typeof useFileDropConvert>
