import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue'
import type { ImportTask } from '../types/library'
import {
  cancelConvertJob,
  downloadConvertJob,
  fetchFormats,
  fetchFrameworks,
  getConvertJob,
  startExportConvert,
  startFileConvert,
} from '../lib/convertApi'
import {
  buildExportSlices,
  buildImportSlices,
  displayExt,
  extFromFilename,
  intersectSlices,
  isIngestTarget,
  type ConvertCapabilities,
  type ConvertFormatId,
  type DonutSlice,
} from '../lib/convertFormats'
import { useToast } from './useToast'

export type DonutMode = 'import' | 'export'
export type DonutPhase = 'closed' | 'dragging' | 'choose' | 'framework' | 'converting' | 'error'
export type ExportScope = 'chapter' | 'source'

/** Radial geometry — fixed so the ring never jumps between modes. */
export const DONUT_GEOMETRY = {
  outer: 118,
  inner: 74,
  center: 58,
  ring: 66,
  gap: 2,
  pad: 20,
  /** Distance kept from the viewport edges so the whole ring stays visible. */
  clamp: 142,
} as const

export const DONUT_SIZE = (DONUT_GEOMETRY.outer + DONUT_GEOMETRY.pad) * 2
export const DONUT_CENTER = DONUT_SIZE / 2
export const SLICE_COUNT = 7
const SLICE_STEP = 360 / SLICE_COUNT
const START_ANGLE = -90
const LABEL_RADIUS = (DONUT_GEOMETRY.inner + DONUT_GEOMETRY.outer) / 2

export function sliceAngles(index: number) {
  const a0 = START_ANGLE + index * SLICE_STEP + DONUT_GEOMETRY.gap / 2
  const a1 = START_ANGLE + (index + 1) * SLICE_STEP - DONUT_GEOMETRY.gap / 2
  return { a0, a1, mid: (a0 + a1) / 2 }
}

export function polar(radius: number, degrees: number) {
  const radians = (degrees * Math.PI) / 180
  return { x: Math.cos(radians) * radius, y: Math.sin(radians) * radius }
}

function point(radius: number, degrees: number) {
  const p = polar(radius, degrees)
  return `${(DONUT_CENTER + p.x).toFixed(2)} ${(DONUT_CENTER + p.y).toFixed(2)}`
}

/** Annulus sector path for one slice, drawn inside the SVG viewBox. */
export function slicePath(index: number) {
  const { a0, a1 } = sliceAngles(index)
  const { outer, inner } = DONUT_GEOMETRY
  return [
    `M ${point(outer, a0)}`,
    `A ${outer} ${outer} 0 0 1 ${point(outer, a1)}`,
    `L ${point(inner, a1)}`,
    `A ${inner} ${inner} 0 0 0 ${point(inner, a0)}`,
    'Z',
  ].join(' ')
}

/** Hit-test a pointer position against the ring; -1 when outside every slice. */
export function hitTestSlice(px: number, py: number, cx: number, cy: number): number {
  const dx = px - cx
  const dy = py - cy
  const radius = Math.hypot(dx, dy)
  if (radius < DONUT_GEOMETRY.inner - 4 || radius > DONUT_GEOMETRY.outer + 4) return -1
  const angle = ((Math.atan2(dy, dx) * 180) / Math.PI - START_ANGLE + 360) % 360
  const index = Math.min(SLICE_COUNT - 1, Math.floor(angle / SLICE_STEP))
  const { a0, a1 } = sliceAngles(index)
  const local = START_ANGLE + angle
  return local >= a0 && local <= a1 ? index : -1
}

export interface ExportContext {
  sourceId: string
  pageId: string | null
  chapterTitle: string
  sourceName: string
}

export interface ConvertDonutDeps {
  capabilities: Ref<ConvertCapabilities | null>
  /** Import task snapshots from `useSources()`, used for ingest progress. */
  tasks: Ref<ImportTask[]>
  uploadFiles: (files: File[], target: 'html' | 'md') => Promise<ImportTask[]>
  onIngested: (tasks: ImportTask[]) => Promise<void> | void
  exportContext: () => ExportContext
  exportChapterMarkdown: (framework?: string) => Promise<void>
  exportSourceMarkdown: (framework?: string) => Promise<void>
}

export interface UploadFailure extends Error {
  failedFiles?: File[]
}

const sleep = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms))

export function useConvertDonut(deps: ConvertDonutDeps) {
  const { showToast } = useToast()

  const phase = ref<DonutPhase>('closed')
  const mode = ref<DonutMode>('import')
  const x = ref(0)
  const y = ref(0)
  const slices = ref<DonutSlice[]>(buildImportSlices(null))
  const hoverIndex = ref(-1)
  const activeIndex = ref(-1)
  const progress = ref(0)
  const errorText = ref('')
  const scope = ref<ExportScope>('chapter')
  const hint = ref('')
  const frameworks = ref<string[]>([])
  const selectedFramework = ref<string | undefined>()
  const dragCount = ref(0)
  const dragExt = ref('')
  const rootEl = shallowRef<HTMLElement | null>(null)

  let runToken = 0
  let activeJobId = ''
  let anchored = false
  let pendingFiles: File[] = []
  let lastTarget: ConvertFormatId | null = null
  let sliceRequest = 0

  const open = computed(() => phase.value !== 'closed')
  const busy = computed(() => phase.value === 'converting')
  const hovered = computed(() => slices.value[hoverIndex.value] ?? null)

  const countLabel = computed(() => {
    if (mode.value === 'export') return ''
    if (dragCount.value <= 0) return '拖入文件'
    if (dragCount.value === 1) {
      const ext = displayExt(dragExt.value)
      return ext ? `1 个 ${ext}` : '1 个文件'
    }
    return `${dragCount.value} 个文件`
  })

  const title = computed(() => {
    if (phase.value === 'error') return errorText.value
    if (phase.value === 'framework') return '选择导出范围'
    if (phase.value === 'converting') return `正在转换… ${Math.round(progress.value)}%`
    if (mode.value === 'export') return scope.value === 'chapter' ? '当前章节' : '整本资料源'
    if (phase.value === 'dragging') return countLabel.value
    if (hovered.value) {
      return hovered.value.mode === 'ingest' ? `入库为 ${hovered.value.label}` : `转换为 ${hovered.value.label}`
    }
    return '选择目标格式'
  })

  const subtitle = computed(() => {
    if (phase.value === 'error' || phase.value === 'converting') {
      const target = lastTarget ? slices.value.find(slice => slice.id === lastTarget) : null
      return target ? `→ ${target.label}` : ''
    }
    if (phase.value === 'framework') return `请选择 ${lastTarget ? slices.value.find(s => s.id === lastTarget)?.label || '文件' : '导出'} 版本`
    if (mode.value === 'export') return hovered.value ? `导出 → ${hovered.value.label}` : '选择导出格式'
    if (phase.value === 'dragging') return hovered.value ? `松开 → ${hovered.value.label}` : '松开以选择格式'
    return countLabel.value
  })

  function clampCenter(px: number, py: number) {
    const margin = DONUT_GEOMETRY.clamp
    const vw = window.innerWidth || 1280
    const vh = window.innerHeight || 800
    return {
      x: Math.min(Math.max(px, margin), Math.max(margin, vw - margin)),
      y: Math.min(Math.max(py, margin), Math.max(margin, vh - margin)),
    }
  }

  function setCenter(px: number, py: number) {
    const next = clampCenter(px, py)
    x.value = next.x
    y.value = next.y
  }

  function firstEnabled() {
    return slices.value.findIndex(slice => slice.enabled)
  }

  function resetRun() {
    runToken++
    activeJobId = ''
    progress.value = 0
    errorText.value = ''
    hint.value = ''
    selectedFramework.value = undefined
  }

  function close() {
    if (phase.value === 'converting') {
      runToken++
      if (activeJobId) void cancelConvertJob(activeJobId)
      activeJobId = ''
    }
    phase.value = 'closed'
    hoverIndex.value = -1
    activeIndex.value = -1
    pendingFiles = []
    lastTarget = null
    anchored = false
    hint.value = ''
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

  function fail(message: string) {
    errorText.value = message
    phase.value = 'error'
    showToast(message, 'error')
  }

  /* ---------------- drag (import) ---------------- */

  function beginDrag(px: number, py: number, info: { count: number; ext: string }) {
    if (busy.value) return
    resetRun()
    mode.value = 'import'
    dragCount.value = info.count
    dragExt.value = info.ext
    pendingFiles = []
    hoverIndex.value = -1
    activeIndex.value = -1
    anchored = false
    slices.value = buildImportSlices(null)
    setCenter(px, py)
    phase.value = 'dragging'
    void resolveSlicesForExt(info.ext)
  }

  function moveDrag(px: number, py: number) {
    if (phase.value !== 'dragging') return
    if (!anchored && Math.hypot(px - x.value, py - y.value) <= DONUT_GEOMETRY.center) {
      setCenter(px, py)
      hoverIndex.value = -1
      return
    }
    // Once the pointer leaves the centre disc the ring freezes so slices stay reachable.
    anchored = true
    const index = hitTestSlice(px, py, x.value, y.value)
    hoverIndex.value = index >= 0 && slices.value[index]?.enabled ? index : -1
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
      beginDrag(px, py, { count: files.length, ext: extFromFilename(files[0]?.name ?? '') })
    }
    pendingFiles = files
    dragCount.value = files.length
    dragExt.value = extFromFilename(files[0]?.name ?? '')
    const index = hitTestSlice(px, py, x.value, y.value)
    if (index >= 0 && slices.value[index]?.enabled) {
      void start(index)
      return
    }
    hoverIndex.value = -1
    phase.value = 'choose'
    void resolveSlicesForFiles(files)
  }

  /* ---------------- export ---------------- */

  function openExport(
    px?: number,
    py?: number,
    options?: { scope?: ExportScope; presetTarget?: ConvertFormatId; frameworks?: string[] },
  ) {
    if (busy.value) return
    resetRun()
    mode.value = 'export'
    const context = deps.exportContext()
    scope.value = options?.scope ?? (context.pageId ? 'chapter' : 'source')
    slices.value = buildExportSlices(deps.capabilities.value)
    const presetIdx = options?.presetTarget
      ? slices.value.findIndex(s => s.id === options.presetTarget && s.enabled)
      : -1
    hoverIndex.value = presetIdx
    activeIndex.value = presetIdx >= 0 ? presetIdx : firstEnabled()
    setCenter(px ?? window.innerWidth / 2, py ?? window.innerHeight / 2)
    if (presetIdx >= 0 && options?.frameworks && options.frameworks.length >= 2) {
      lastTarget = options.presetTarget ?? null
      frameworks.value = options.frameworks
      phase.value = 'framework'
      hint.value = ''
      return
    }
    phase.value = 'choose'
    hint.value = context.pageId ? 'Tab 切换范围' : ''
  }

  function toggleScope() {
    if (mode.value !== 'export' || phase.value !== 'choose') return
    const context = deps.exportContext()
    if (!context.pageId) return
    scope.value = scope.value === 'chapter' ? 'source' : 'chapter'
    hint.value = 'Tab 切换范围'
  }

  /* ---------------- conversion ---------------- */

  async function start(index: number) {
    const slice = slices.value[index]
    if (!slice || !slice.enabled || busy.value) return
    const chosenFramework = selectedFramework.value
    resetRun()
    // Keep the explicit choice while resuming the format after the selector.
    if (mode.value === 'export' && chosenFramework) selectedFramework.value = chosenFramework
    const token = runToken
    activeIndex.value = index
    hoverIndex.value = index
    lastTarget = slice.id
    phase.value = 'converting'
    try {
      if (mode.value === 'export') await runExport(slice, token)
      else await runImport(slice, token)
      if (token === runToken && phase.value !== ('framework' as DonutPhase)) close()
    } catch (cause) {
      if (token !== runToken) return
      fail(cause instanceof Error ? cause.message : '转换失败')
    }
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

  async function runImport(slice: DonutSlice, token: number) {
    const files = pendingFiles
    if (!files.length) throw new Error('没有可转换的文件')
    if (slice.mode === 'ingest' && isIngestTarget(slice.id)) {
      let tasks: ImportTask[]
      try {
        tasks = await deps.uploadFiles(files, slice.id)
      } catch (cause) {
        // Only the files that were not accepted yet may be retried.
        const failed = (cause as UploadFailure)?.failedFiles
        if (failed?.length) pendingFiles = failed
        throw cause
      }
      await waitForTasks(tasks.map(task => task.id), token)
      await deps.onIngested(tasks)
      showToast(`已入库 ${tasks.length} 个文件`, 'success')
      return
    }
    const job = await startFileConvert(files, slice.id)
    const done = await pollJob(job.id, token)
    const filename = await downloadConvertJob(done.id, fallbackName(files, slice.id))
    showToast(`已转换 ${filename}`, 'success')
  }

  async function runExport(slice: DonutSlice, token: number) {
    const context = deps.exportContext()
    if (!context.sourceId) throw new Error('没有可导出的资料源')
    const pageId = scope.value === 'chapter' ? context.pageId : null
    if (!selectedFramework.value) {
      const found = await fetchFrameworks(context.sourceId)
      if (found.length >= 2) {
        frameworks.value = found
        phase.value = 'framework'
        return
      }
    }
    if (slice.mode === 'sync') {
      if (pageId) await deps.exportChapterMarkdown(selectedFramework.value)
      else await deps.exportSourceMarkdown(selectedFramework.value)
      return
    }
    const job = await startExportConvert({ sourceId: context.sourceId, pageId, format: slice.id, visual: slice.id === 'pdf', framework: selectedFramework.value })
    const done = await pollJob(job.id, token)
    const base = pageId ? context.chapterTitle || 'chapter' : context.sourceName || context.sourceId
    const filename = await downloadConvertJob(done.id, `${base}.${slice.id}`)
    showToast(`已导出 ${filename}`, 'success')
  }

  function chooseFramework(framework: string) {
    if (phase.value !== 'framework' || (framework !== 'all' && !frameworks.value.includes(framework))) return
    selectedFramework.value = framework
    phase.value = 'choose'
    const index = activeIndex.value
    if (index >= 0) void start(index)
  }

  function retry() {
    const index = activeIndex.value
    if (index < 0 || phase.value !== 'error') return
    void start(index)
  }

  /* ---------------- keyboard ---------------- */

  function step(delta: number) {
    if (!open.value || phase.value === 'converting' || phase.value === 'error') return
    let next = activeIndex.value < 0 ? (delta > 0 ? -1 : 0) : activeIndex.value
    for (let i = 0; i < SLICE_COUNT; i++) {
      next = (next + delta + SLICE_COUNT) % SLICE_COUNT
      if (slices.value[next]?.enabled) break
    }
    activeIndex.value = next
    hoverIndex.value = next
    focusSlice(next)
  }

  function jump(index: number) {
    if (!open.value || phase.value === 'converting' || phase.value === 'error') return
    if (!slices.value[index]?.enabled) return
    activeIndex.value = index
    hoverIndex.value = index
    focusSlice(index)
  }

  function focusSlice(index: number) {
    const el = rootEl.value?.querySelector<HTMLElement>(`[data-slice-index="${index}"]`)
    el?.focus({ preventScroll: true })
  }

  function onKeydown(event: KeyboardEvent) {
    if (!open.value) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (phase.value === 'converting' || phase.value === 'error') return
    const inside = event.target instanceof Node && !!rootEl.value?.contains(event.target)
    if (event.key === 'Tab') {
      if (mode.value === 'export') {
        event.preventDefault()
        toggleScope()
      }
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      step(1)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      step(-1)
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (inside && event.target instanceof HTMLElement && event.target.closest('button')) return
      event.preventDefault()
      const index = activeIndex.value >= 0 ? activeIndex.value : hoverIndex.value
      if (index >= 0) void start(index)
    } else if (/^[1-7]$/.test(event.key)) {
      event.preventDefault()
      jump(Number(event.key) - 1)
    }
  }

  function onPointerDown(event: PointerEvent) {
    if (phase.value !== 'choose' && phase.value !== 'error') return
    const target = event.target as Node | null
    if (target && rootEl.value?.contains(target)) return
    close()
  }

  function onResize() {
    if (open.value) setCenter(x.value, y.value)
  }

  watch(open, isOpen => {
    if (isOpen) {
      window.addEventListener('keydown', onKeydown)
      document.addEventListener('pointerdown', onPointerDown, true)
      window.addEventListener('resize', onResize)
    } else {
      window.removeEventListener('keydown', onKeydown)
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', onResize)
    }
  })

  onBeforeUnmount(() => {
    window.removeEventListener('keydown', onKeydown)
    document.removeEventListener('pointerdown', onPointerDown, true)
    window.removeEventListener('resize', onResize)
  })

  return {
    // state
    phase, mode, x, y, slices, hoverIndex, activeIndex, progress, errorText, scope, hint, frameworks,
    rootEl, open, busy, hovered, title, subtitle, countLabel,
    // geometry helpers used by the component
    geometry: DONUT_GEOMETRY,
    size: DONUT_SIZE,
    center: DONUT_CENTER,
    labelRadius: LABEL_RADIUS,
    // actions
    beginDrag, moveDrag, leaveDrag, dropFiles, openExport, toggleScope,
    start, chooseFramework, retry, close, setHover: (index: number) => { hoverIndex.value = index },
  }
}

export type ConvertDonutController = ReturnType<typeof useConvertDonut>
