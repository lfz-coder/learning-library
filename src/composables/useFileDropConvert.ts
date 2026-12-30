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

export const MAX_DROP_FILE_BYTES = 50 * 1024 * 1024
export const DEFAULT_TASK_WAIT_TIMEOUT_MS = 180_000

export interface UploadFailure extends Error {
  failedFiles?: File[]
  succeededTasks?: ImportTask[]
  errors?: string[]
}

export interface FileDropConvertDeps {
  tasks: Ref<ImportTask[]>
  uploadFiles: (files: File[], target: 'html' | 'md') => Promise<ImportTask[]>
  onIngested: (tasks: ImportTask[]) => Promise<void> | void
  taskTimeoutMs?: number
}

export interface DropFilesOptions {
  hasDirectory?: boolean
}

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
  const lastTargetRef = ref<ConvertFormatId | null>(null)
  const pendingFilesCount = ref(0)

  let runToken = 0
  let activeJobId = ''
  let pendingFiles: File[] = []
  let sliceRequest = 0
  const activeCleanups = new Set<() => void>()

  function setPendingFiles(next: File[]) {
    pendingFiles = next
    pendingFilesCount.value = next.length
  }

  function abortActiveWaiters() {
    for (const fn of Array.from(activeCleanups)) {
      try {
        fn()
      } catch {
        // Ignore cleanup errors
      }
    }
    activeCleanups.clear()
  }

  function cancellableSleep(ms: number, token: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (token !== runToken) {
        reject(new Error('已取消'))
        return
      }
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        activeCleanups.delete(cleanup)
        reject(new Error('已取消'))
      }
      const timer = window.setTimeout(() => {
        if (settled) return
        settled = true
        activeCleanups.delete(cleanup)
        if (token !== runToken) reject(new Error('已取消'))
        else resolve()
      }, ms)
      activeCleanups.add(cleanup)
    })
  }

  const open = computed(() => phase.value !== 'closed')
  const busy = computed(() => phase.value === 'converting')
  const canRetry = computed(
    () => phase.value === 'error' && lastTargetRef.value !== null && pendingFilesCount.value > 0,
  )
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
    abortActiveWaiters()
    activeJobId = ''
    progress.value = 0
    errorText.value = ''
  }

  function close() {
    runToken++
    abortActiveWaiters()
    if (activeJobId) {
      void cancelConvertJob(activeJobId)
      activeJobId = ''
    }
    phase.value = 'closed'
    hoverId.value = null
    activeId.value = null
    setPendingFiles([])
    lastTargetRef.value = null
    progress.value = 0
    errorText.value = ''
  }

  function cancel() {
    if (phase.value !== 'converting') return
    runToken++
    abortActiveWaiters()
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

  async function resolveSlicesForFiles(files: File[]): Promise<boolean> {
    const request = ++sliceRequest
    const exts = Array.from(new Set(files.map(file => extFromFilename(file.name)).filter(Boolean)))
    if (!exts.length) {
      slices.value = buildImportSlices([])
      fail('无法识别文件格式，请拖入带有效扩展名的文档文件')
      return false
    }
    try {
      const infos = await Promise.all(exts.map(ext => fetchFormats(ext)))
      if (request !== sliceRequest || phase.value === 'closed') return false
      slices.value = intersectSlices(infos.map(info => buildImportSlices(info.targets ?? [])))
      if (!slices.value.some(slice => slice.enabled)) {
        fail(`暂不支持 ${exts.map(displayExt).join(' / ')} 文件`)
        return false
      }
      return true
    } catch {
      if (request !== sliceRequest) return false
      slices.value = buildImportSlices(null)
      return true
    }
  }

  function validateDroppedFiles(files: File[], options?: DropFilesOptions): string | null {
    if (options?.hasDirectory) {
      return '暂不支持直接拖入文件夹，请选择具体文档文件'
    }
    for (const file of files) {
      const ext = extFromFilename(file.name)
      if (!ext) {
        if (file.size === 0 || file.size === 4096) {
          return `「${file.name || '未命名项'}」可能是文件夹或缺少扩展名，请拖入具体文档文件`
        }
        return `文件「${file.name}」缺少扩展名，无法识别格式`
      }
      if (file.size > MAX_DROP_FILE_BYTES) {
        const limitMb = Math.round(MAX_DROP_FILE_BYTES / (1024 * 1024))
        return `文件「${file.name}」超过 ${limitMb}MB 上限`
      }
    }
    return null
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
    setPendingFiles([])
    lastTargetRef.value = null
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

  function dropFiles(files: File[], px: number, py: number, options?: DropFilesOptions) {
    if (busy.value) return
    if (!files.length && !options?.hasDirectory) {
      close()
      return
    }
    if (phase.value !== 'dragging') {
      beginDrag({ count: files.length, ext: extFromFilename(files[0]?.name ?? '') })
    }
    const hit = hitTestFormat(px, py)
    hoverId.value = null
    dragCount.value = files.length
    dragExt.value = extFromFilename(files[0]?.name ?? '')

    const preValidationError = validateDroppedFiles(files, options)
    if (preValidationError) {
      setPendingFiles([])
      lastTargetRef.value = null
      slices.value = buildImportSlices([])
      fail(preValidationError)
      return
    }

    setPendingFiles(files)
    lastTargetRef.value = null
    phase.value = 'choose'
    const dropToken = runToken
    void resolveSlicesForFiles(files).then(ok => {
      if (!ok || dropToken !== runToken || phase.value !== 'choose') return
      if (!hit) return
      const targetSlice = slices.value.find(s => s.id === hit)
      if (targetSlice?.enabled) {
        void start(hit)
      } else {
        const label = FORMAT_CARD_META[hit]?.title || hit.toUpperCase()
        showToast(`当前文件不支持目标格式 ${label}，请重新选择可用格式`, 'error')
      }
    })
  }

  function waitForTasks(ids: string[], token: number) {
    const timeoutMs = deps.taskTimeoutMs ?? DEFAULT_TASK_WAIT_TIMEOUT_MS
    return new Promise<{ succeeded: ImportTask[]; failed: ImportTask[] }>((resolve, reject) => {
      let settled = false
      let timer: number | undefined
      const cleanup = () => {
        stop()
        if (timer !== undefined) {
          window.clearTimeout(timer)
          timer = undefined
        }
        activeCleanups.delete(abortWait)
      }
      const abortWait = () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('已取消'))
      }
      const stop = watch(
        () => deps.tasks.value,
        () => check(),
      )
      activeCleanups.add(abortWait)
      if (timeoutMs > 0) {
        timer = window.setTimeout(() => {
          if (settled) return
          settled = true
          cleanup()
          reject(new Error('导入等待超时，请在「资料管理 → 任务」中查看后台进度或重试'))
        }, timeoutMs)
      }
      function check() {
        if (settled) return
        if (token !== runToken) {
          settled = true
          cleanup()
          reject(new Error('已取消'))
          return
        }
        const found = ids
          .map(id => deps.tasks.value.find(task => task.id === id))
          .filter((task): task is ImportTask => !!task)
        if (found.length) {
          progress.value = found.reduce((sum, task) => sum + (task.progress || 0), 0) / found.length
        }
        const terminal = found.filter(task =>
          ['succeeded', 'failed', 'cancelled', 'needs_reimport'].includes(task.status),
        )
        if (terminal.length === ids.length) {
          settled = true
          cleanup()
          const succeeded = terminal.filter(task => task.status === 'succeeded')
          const failed = terminal.filter(task => task.status !== 'succeeded')
          resolve({ succeeded, failed })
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
      await cancellableSleep(1000, token)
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
    lastTargetRef.value = id
    progress.value = 8
    phase.value = 'converting'
    try {
      if (slice.mode === 'ingest' && isIngestTarget(slice.id)) {
        let submittedTasks: ImportTask[] = []
        let uploadFailedFiles: File[] = []
        let uploadErrors: string[] = []
        try {
          submittedTasks = await deps.uploadFiles(files, slice.id)
        } catch (cause) {
          const failure = cause as UploadFailure
          submittedTasks = failure.succeededTasks ?? []
          uploadFailedFiles = failure.failedFiles ?? files
          uploadErrors = failure.errors ?? [failure instanceof Error ? failure.message : '上传文件失败']
          if (!submittedTasks.length) {
            if (uploadFailedFiles.length) setPendingFiles(uploadFailedFiles)
            throw cause
          }
        }
        const uploadFailedSet = new Set(uploadFailedFiles)
        const uploadedFiles = files.filter(file => !uploadFailedSet.has(file))
        const taskToFile = new Map<string, File>()
        submittedTasks.forEach((task, idx) => {
          const mapped = uploadedFiles[idx]
          if (mapped) taskToFile.set(task.id, mapped)
        })
        const { succeeded, failed } = await waitForTasks(
          submittedTasks.map(task => task.id),
          token,
        )
        if (succeeded.length) {
          await deps.onIngested(succeeded)
        }
        const totalFailed = uploadFailedFiles.length + failed.length
        if (totalFailed > 0) {
          const failedTaskFiles = failed
            .map(task => taskToFile.get(task.id))
            .filter((file): file is File => !!file)
          const retryFiles = [...uploadFailedFiles, ...failedTaskFiles]
          if (retryFiles.length) {
            setPendingFiles(retryFiles)
          }
          const firstReason =
            failed.find(t => t.error)?.error ||
            uploadErrors[0] ||
            '部分文件导入失败'
          if (succeeded.length > 0) {
            throw new Error(`成功 ${succeeded.length} 个、失败 ${totalFailed} 个（${firstReason}）`)
          }
          throw new Error(firstReason)
        }
        showToast(`已入库 ${succeeded.length} 个文件`, 'success')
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
    if (!canRetry.value || !lastTargetRef.value) return
    void start(lastTargetRef.value)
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
    close()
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
    canRetry,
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
