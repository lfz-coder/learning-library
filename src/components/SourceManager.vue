<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue'
import {
  backendFetch,
  importHotSnapshotFile,
  importLocalFile,
  importOfflineZipFile,
  isLocalBackend,
  SUPPORTED_LOCAL_REUPLOAD_ACCEPT,
} from '../lib/backend'
import { MAX_IMPORT_ZIP_BYTES } from '../lib/backend/zipImport'
import SourceForm from './SourceForm.vue'
import AppIcon from './AppIcon.vue'
import AppActionMenu, { type ActionMenuItem } from './AppActionMenu.vue'
import TimeMachineDialog from './TimeMachineDialog.vue'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import { useStoragePaths } from '../composables/useStoragePaths'
import { acceptFromSources, defaultUploadTarget, formatSourceHint } from '../lib/convertFormats'
import { downloadExport, exportSourceUrl } from '../lib/exportDownload'
import { fetchFrameworks } from '../lib/convertApi'
import { activeImports, canRetryImport, latestImports, statusLabels } from '../lib/importStatus'
import {
  getSourceKindIcon,
  getSourceKindLabel,
  getSourceKindSearchText,
  isUploadSource,
  normalizeSourceKind,
} from '../lib/sourceKinds'
import type { ImportTask, SourceConfig, SourceGroup, SourceInput } from '../types/library'

const props = withDefaults(
  defineProps<{
    sources: SourceConfig[]
    groups?: SourceGroup[]
    tasks: ImportTask[]
    activeId: string
    isBusy: (sourceId: string) => boolean
    saveSource: (input: SourceInput, source?: SourceConfig) => Promise<void>
    createGroup?: (name: string) => Promise<SourceGroup>
    renameGroup?: (id: string, name: string) => Promise<SourceGroup>
    deleteGroup?: (id: string) => Promise<{ id: string; ungroupedCount: number }>
    togglePinSource?: (id: string, pinned: boolean) => Promise<SourceConfig>
    moveSourceToGroup?: (id: string, groupId: string | null) => Promise<SourceConfig>
    /** Source extensions accepted by the converter; empty hides the upload entry. */
    convertSources?: string[]
    uploadFiles?: (
      files: File[],
      target: 'html' | 'md' | ((file: File) => 'html' | 'md'),
      options?: { replaceSourceId?: string },
    ) => Promise<ImportTask[]>
  }>(),
  {
    groups: () => [],
  },
)

const { showToast } = useToast()
const { showExportSuccessToast } = useStoragePaths()
const exportingKey = ref('')
const frameworkPrompt = ref<{ source: SourceConfig; format: 'zip' | 'md'; frameworks: string[] } | null>(null)
const uploadInput = ref<HTMLInputElement>()
const reuploadInput = ref<HTMLInputElement>()
const reuploadTargetSource = ref<SourceConfig | null>(null)
const uploading = ref(false)
const uploadAccept = computed(() => acceptFromSources(props.convertSources ?? []))
const reuploadAccept = computed(() => (localMode ? SUPPORTED_LOCAL_REUPLOAD_ACCEPT : uploadAccept.value))
const uploadFormatHint = computed(() => formatSourceHint(props.convertSources ?? []))
const canUpload = computed(() => !!props.uploadFiles && (props.convertSources?.length ?? 0) > 0)
const localMode = isLocalBackend()
const isMobileViewport = ref(typeof window !== 'undefined' ? window.innerWidth <= 768 : false)
function syncMobileViewport() {
  if (typeof window !== 'undefined') {
    isMobileViewport.value = window.innerWidth <= 768
  }
}
const selectedCustomGroup = computed(() =>
  props.groups.find(g => g.id === selectedShelf.value) ?? null,
)
const activeSourceItem = computed(() => props.sources.find(s => s.id === props.activeId) ?? props.sources[0] ?? null)

// Shelf navigation state
type ShelfFilter = 'all' | 'pinned' | 'ungrouped' | string
const selectedShelf = ref<ShelfFilter>('all')
const creatingShelf = ref(false)
const newShelfName = ref('')
const createShelfFormRef = ref<HTMLFormElement>()
const newShelfInput = ref<HTMLInputElement>()
const savingShelf = ref(false)

const renamingShelfId = ref<string | null>(null)
const renameShelfName = ref('')
const renameShelfInput = ref<HTMLInputElement | HTMLInputElement[] | null>(null)

const deletingShelfId = ref<string | null>(null)
const deleteShelfConfirmRef = ref<HTMLElement | HTMLElement[] | null>(null)
const busyPinId = ref<string | null>(null)

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false
}

const groupMap = computed(() => new Map(props.groups.map(g => [g.id, g])))

watch(
  () => props.groups,
  next => {
    const ids = new Set(next.map(g => g.id))
    if (
      selectedShelf.value !== 'all' &&
      selectedShelf.value !== 'pinned' &&
      selectedShelf.value !== 'ungrouped' &&
      !ids.has(selectedShelf.value)
    ) {
      selectedShelf.value = 'all'
    }
    if (renamingShelfId.value && !ids.has(renamingShelfId.value)) {
      renamingShelfId.value = null
      renameShelfName.value = ''
    }
    if (deletingShelfId.value && !ids.has(deletingShelfId.value)) {
      deletingShelfId.value = null
    }
  },
)

function sourceGroup(s: SourceConfig): SourceGroup | undefined {
  return s.groupId ? groupMap.value.get(s.groupId) : undefined
}

const pinnedCount = computed(() => props.sources.filter(s => !!s.pinned).length)
const ungroupedCount = computed(() => props.sources.filter(s => !sourceGroup(s)).length)
const groupCounts = computed(() => {
  const counts = new Map<string, number>()
  for (const s of props.sources) {
    if (s.groupId && groupMap.value.has(s.groupId)) {
      counts.set(s.groupId, (counts.get(s.groupId) ?? 0) + 1)
    }
  }
  return counts
})

async function openCreateShelf() {
  renamingShelfId.value = null
  deletingShelfId.value = null
  creatingShelf.value = true
  newShelfName.value = ''
  await nextTick()
  const reduced = prefersReducedMotion()
  createShelfFormRef.value?.scrollIntoView({
    block: 'nearest',
    inline: 'nearest',
    behavior: reduced ? 'auto' : 'smooth',
  })
  newShelfInput.value?.focus({ preventScroll: true })
}

function cancelCreateShelf() {
  creatingShelf.value = false
  newShelfName.value = ''
}

async function submitCreateShelf() {
  const name = newShelfName.value.trim()
  if (!name) {
    showToast('请输入书架名称', 'error')
    return
  }
  if (!props.createGroup || savingShelf.value) return
  savingShelf.value = true
  try {
    const created = await props.createGroup(name)
    creatingShelf.value = false
    newShelfName.value = ''
    selectedShelf.value = created.id
    showToast(`已新建书架「${created.name}」`, 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '新建书架失败', 'error')
  } finally {
    savingShelf.value = false
  }
}

async function startRenameShelf(group: SourceGroup) {
  creatingShelf.value = false
  deletingShelfId.value = null
  renamingShelfId.value = group.id
  renameShelfName.value = group.name
  await nextTick()
  const inputEl = Array.isArray(renameShelfInput.value) ? renameShelfInput.value[0] : renameShelfInput.value
  inputEl?.focus()
  inputEl?.select()
}

function cancelRenameShelf() {
  renamingShelfId.value = null
  renameShelfName.value = ''
}

async function submitRenameShelf(group: SourceGroup) {
  const name = renameShelfName.value.trim()
  if (!name) {
    showToast('请输入书架名称', 'error')
    return
  }
  if (name === group.name) {
    cancelRenameShelf()
    return
  }
  if (!props.renameGroup || savingShelf.value) return
  savingShelf.value = true
  try {
    const updated = await props.renameGroup(group.id, name)
    renamingShelfId.value = null
    renameShelfName.value = ''
    showToast(`已重命名为「${updated.name}」`, 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '重命名书架失败', 'error')
  } finally {
    savingShelf.value = false
  }
}

async function startDeleteShelf(group: SourceGroup) {
  creatingShelf.value = false
  renamingShelfId.value = null
  const nextId = deletingShelfId.value === group.id ? null : group.id
  deletingShelfId.value = nextId
  if (!nextId) return
  await nextTick()
  const confirmEl = Array.isArray(deleteShelfConfirmRef.value)
    ? deleteShelfConfirmRef.value[0]
    : deleteShelfConfirmRef.value
  const reduced = prefersReducedMotion()
  confirmEl?.scrollIntoView({
    block: 'nearest',
    inline: 'nearest',
    behavior: reduced ? 'auto' : 'smooth',
  })
}

async function confirmDeleteShelf(group: SourceGroup) {
  if (!props.deleteGroup || savingShelf.value) return
  savingShelf.value = true
  try {
    const res = await props.deleteGroup(group.id)
    deletingShelfId.value = null
    if (selectedShelf.value === group.id) selectedShelf.value = 'all'
    const hint = res.ungroupedCount > 0 ? `，${res.ungroupedCount} 项资料已归回未分组` : ''
    showToast(`已删除书架「${group.name}」${hint}`, 'info')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '删除书架失败', 'error')
  } finally {
    savingShelf.value = false
  }
}

async function onTogglePin(source: SourceConfig) {
  if (!props.togglePinSource || busyPinId.value === source.id) return
  busyPinId.value = source.id
  const nextPinned = !source.pinned
  try {
    await props.togglePinSource(source.id, nextPinned)
    showToast(nextPinned ? `已置顶「${source.name}」` : `已取消置顶「${source.name}」`, 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '更新置顶状态失败', 'error')
  } finally {
    busyPinId.value = null
  }
}

async function onMoveToGroup(source: SourceConfig, groupId: string | null) {
  if (!props.moveSourceToGroup) return
  try {
    await props.moveSourceToGroup(source.id, groupId)
    const targetName = groupId ? groupMap.value.get(groupId)?.name : null
    showToast(targetName ? `已移入书架「${targetName}」` : `已将「${source.name}」移出分组`, 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '移动书架失败', 'error')
  }
}

async function exportSource(source: SourceConfig, format: 'zip' | 'md', framework?: string) {
  if (format === 'md' && framework === undefined) {
    try {
      const frameworks = await fetchFrameworks(source.id)
      if (frameworks.length >= 2) {
        frameworkPrompt.value = { source, format, frameworks }
        return
      }
    } catch (e) {
      showToast(e instanceof Error ? e.message : '读取导出范围失败', 'error')
      return
    }
  }
  const key = `${source.id}:${format}`
  if (exportingKey.value) return
  exportingKey.value = key
  try {
    const fallback = `${source.name || source.id}.${format}`
    const outcome = await downloadExport(exportSourceUrl(source.id, format, framework), fallback)
    showExportSuccessToast(outcome)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出资料源失败', 'error')
  } finally {
    exportingKey.value = ''
  }
}

function chooseFramework(framework?: string) {
  const pending = frameworkPrompt.value
  if (!pending) return
  frameworkPrompt.value = null
  void exportSource(pending.source, pending.format, framework ?? 'all')
}

const activeTasks = computed(() => activeImports(props.tasks))
const latestTasks = computed(() => latestImports(props.tasks))
const importedIds = computed(() => new Set(props.tasks.filter(t => t.status === 'succeeded').map(t => t.sourceId)))

function isImported(source: SourceConfig) {
  return !!source.imported || importedIds.value.has(source.id)
}

function resumeTaskId(sourceId: string) {
  const task = latestTasks.value.get(sourceId)
  return task && canRetryImport(task) ? task.id : undefined
}

function importSource(sourceId: string) {
  const taskId = resumeTaskId(sourceId)
  if (taskId) emit('retry', taskId)
  else emit('import', sourceId)
}

const backingUp = ref(false)

async function downloadBackup(format: 'zip' | 'json' = 'zip') {
  if (backingUp.value) return
  backingUp.value = true
  try {
    const dateTag = new Date().toISOString().slice(0, 10)
    if (format === 'zip') {
      showToast('正在打包完整备份 (ZIP)，请稍候…', 'info')
      const outcome = await downloadExport('/api/backup?format=zip', `learning-library-backup-${dateTag}.zip`)
      showExportSuccessToast(outcome, `已导出完整备份 ${outcome.filename}`)
      return
    }
    const outcome = await downloadExport('/api/backup?format=json', `learning-library-backup-${dateTag}.json`)
    showExportSuccessToast(outcome, `已导出轻量元数据备份 ${outcome.filename}`)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出备份失败，请确认本地服务正在运行', 'error')
  } finally {
    backingUp.value = false
  }
}

const emit = defineEmits<{
  select: [id: string]
  remove: [id: string]
  import: [sourceId: string]
  retry: [taskId: string]
  cancel: [sourceId: string]
  restored: []
  uploaded: [sourceId: string]
}>()

async function onUploadPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length || !props.uploadFiles) return
  uploading.value = true
  try {
    const created = await props.uploadFiles(files, defaultUploadTarget)
    if (created[0]?.sourceId) emit('uploaded', created[0].sourceId)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '上传文件失败', 'error')
  } finally {
    uploading.value = false
  }
}

function startReupload(source: SourceConfig) {
  reuploadTargetSource.value = source
  reuploadInput.value?.click()
}

async function onReuploadPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const target = reuploadTargetSource.value
  reuploadTargetSource.value = null
  if (!file || !target) return
  uploading.value = true
  try {
    if (localMode) {
      await importLocalFile(file, { replaceSourceId: target.id })
      showToast(`已原地更新「${target.name}」（原笔记与进度已保留）`, 'success')
      emit('restored')
      return
    }
    if (!props.uploadFiles) return
    const created = await props.uploadFiles([file], defaultUploadTarget, { replaceSourceId: target.id })
    if (created[0]?.sourceId) {
      showToast(`正在原地更新「${target.name}」，保留原笔记与阅读进度…`, 'info')
      emit('uploaded', created[0].sourceId)
    }
  } catch (e) {
    showToast(e instanceof Error ? e.message : '重新上传文件失败', 'error')
  } finally {
    uploading.value = false
  }
}

const { confirm } = useConfirm()
type SourceFormState = { mode: 'new' | 'edit' | 'clone'; source?: SourceConfig }
const form = ref<SourceFormState | null>(null)
const sourceScrollRef = ref<HTMLElement>()
const sourceFormRef = ref<InstanceType<typeof SourceForm>>()
const search = ref('')
const backupInput = ref<HTMLInputElement>()
const restoring = ref(false)
const timeMachineOpen = ref(false)

async function openSourceForm(next: SourceFormState) {
  form.value = next
  await nextTick()
  const reduced = prefersReducedMotion()
  sourceScrollRef.value?.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' })
  sourceFormRef.value?.focusName()
}

async function onBackupFilePicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  const lowerName = file.name.toLowerCase()
  const isZip = lowerName.endsWith('.zip') || file.type === 'application/zip' || file.type === 'application/x-zip-compressed'

  if (isLocalBackend()) {
    if (!isZip) {
      showToast('手机端请使用 ZIP 备份或 .koma-snap.zip 热快照恢复。', 'error')
      return
    }
    if (lowerName.endsWith('.koma-snap.zip')) {
      const MAX_SNAPSHOT_IMPORT_BYTES = 256 * 1024 * 1024
      if (file.size > MAX_SNAPSHOT_IMPORT_BYTES) {
        const mb = (file.size / (1024 * 1024)).toFixed(0)
        showToast(
          `该热快照体积为 ${mb} MB，超过 256 MB 安全上限。请确认是否为完整备份包或使用「设置 → 局域网快传」一键同步。`,
          'error',
        )
        return
      }
      if (!await confirm({
        title: '从热快照恢复',
        message: '将先自动保存当前手机保护快照，再合并恢复该热快照中的全部书架分组、笔记、学习计划与阅读进度。确定继续吗？',
        confirmText: '确认恢复',
      })) return
      restoring.value = true
      try {
        const res = await importHotSnapshotFile(file, 'merge')
        const r = (res.restored as Record<string, number> | undefined) ?? {}
        showToast(
          `热快照恢复成功：${r.sources ?? 0} 个资料源、${r.notes ?? 0} 条笔记；如需补齐正文与图片，请使用「设置 → 局域网快传」一键同步`,
          'success',
        )
        emit('restored')
      } catch (e) {
        showToast(e instanceof Error ? e.message : '热快照恢复失败', 'error')
      } finally {
        restoring.value = false
      }
      return
    }
    if (file.size > MAX_IMPORT_ZIP_BYTES) {
      const mb = (file.size / (1024 * 1024)).toFixed(0)
      showToast(
        `该备份包体积为 ${mb} MB，超过手机单文件 512 MB 上限。请前往「设置 → 局域网快传 → 一键完整同步」无上限流式同步。`,
        'error',
      )
      return
    }
    if (!await confirm({
      title: '从 ZIP 备份恢复',
      message: '备份中的同名文件和相同 ID 的记录将覆盖本地内容。请先备份当前资料，确定继续吗？',
      confirmText: '确认恢复',
    })) return
    restoring.value = true
    try {
      const summary = await importOfflineZipFile(file)
      showToast(`已恢复「${summary.sourceName}」：${summary.pagesImported} 篇章节，${summary.notesImported} 条便利贴`, 'success')
      emit('restored')
    } catch (e) {
      showToast(e instanceof Error ? e.message : '恢复失败', 'error')
    } finally {
      restoring.value = false
    }
    return
  }

  if (isZip) {
    const mb = (file.size / (1024 * 1024)).toFixed(1)
    const ok = await confirm({
      title: '从完整 ZIP 备份恢复',
      message: `即将上传并恢复完整备份「${file.name}」（约 ${mb} MB），包含数据库核心记录、离线快照与媒体图片。同 ID 的资料源与章节将被覆盖（覆盖前会自动留存章节历史快照），本地 MCP Token 保持不变。确定继续吗？`,
      confirmText: '确认恢复',
    })
    if (!ok) return
    restoring.value = true
    try {
      const res = await backendFetch('/api/backup/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/zip' },
        body: file,
      })
      const result = await res.json<{
        error?: string
        format?: string
        sourceName?: string
        pagesImported?: number
        restored?: Record<string, number>
        restoredFiles?: number
      }>().catch(() => null)
      if (!res.ok) throw new Error(result?.error || 'ZIP 备份恢复失败')
      if (result?.format === 'single-source-zip') {
        showToast(
          `已导入单源离线包「${result.sourceName || file.name}」：${result.pagesImported ?? 0} 篇章节`,
          'success',
        )
        emit('restored')
        return
      }
      const r = result?.restored ?? {}
      const filesCount = Number(result?.restoredFiles ?? 0)
      const vocabExtra = r.vocabulary ? `、${r.vocabulary} 条生词` : ''
      const schedExtra = r.reviewSchedules ? `、${r.reviewSchedules} 条复习进度` : ''
      showToast(
        `完整恢复成功：${r.sources ?? 0} 个资料源、${r.chapters ?? 0} 篇章节、${r.notes ?? 0} 条便利贴${vocabExtra}${schedExtra}${filesCount ? `、${filesCount} 个快照/媒体文件` : ''}`,
        'success',
      )
      emit('restored')
    } catch (e) {
      showToast(e instanceof Error ? e.message : '恢复 ZIP 备份失败', 'error')
    } finally {
      restoring.value = false
    }
    return
  }

  try {
    const parsed = JSON.parse(await file.text()) as Record<string, unknown>
    const groupCount = Array.isArray(parsed.sourceGroups) ? parsed.sourceGroups.length : 0
    const srcCount = Array.isArray(parsed.sources) ? parsed.sources.length : 0
    const archivedCount = Array.isArray(parsed.archivedSources) ? parsed.archivedSources.length : 0
    const chCount = Array.isArray(parsed.chapterEdits) ? parsed.chapterEdits.length : 0
    const historyCount = Array.isArray(parsed.chapterEditHistory) ? parsed.chapterEditHistory.length : 0
    const importedPageCount = Array.isArray(parsed.importedPages) ? parsed.importedPages.length : 0
    const importedAssetCount = Array.isArray(parsed.importedAssets) ? parsed.importedAssets.length : 0
    const mediaCount = Array.isArray(parsed.media) ? parsed.media.length : 0
    const noteCount = Array.isArray(parsed.notes) ? parsed.notes.length : 0
    const stateCount = Array.isArray(parsed.readingStates) ? parsed.readingStates.length : 0
    const vocabCount = Array.isArray(parsed.vocabulary) ? parsed.vocabulary.length : 0
    const schedCount = Array.isArray(parsed.reviewSchedules) ? parsed.reviewSchedules.length : 0
    if (
      !groupCount &&
      !srcCount &&
      !archivedCount &&
      !chCount &&
      !historyCount &&
      !importedPageCount &&
      !importedAssetCount &&
      !mediaCount &&
      !noteCount &&
      !stateCount &&
      !vocabCount &&
      !schedCount
    ) {
      showToast('所选 JSON 文件不包含有效的备份数据', 'error')
      return
    }
    const ok = await confirm({
      title: '从 JSON 备份恢复',
      message: `即将恢复：${groupCount ? `${groupCount} 个书架分组、` : ''}${srcCount} 个资料源、${archivedCount} 个回收站资料源、${chCount} 篇章节改动、${stateCount} 条笔记与进度、${noteCount} 条原文便利贴${vocabCount ? `、${vocabCount} 条生词` : ''}${schedCount ? `、${schedCount} 条复习进度` : ''}。同 ID 的资料源、章节改动、笔记与进度会被备份内容覆盖，其他已有资料保持不变。确定继续吗？`,
      confirmText: '确认恢复',
    })
    if (!ok) return
    restoring.value = true
    const res = await backendFetch('/api/backup/restore', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(parsed),
    })
    const result = await res.json<{
      error?: string
      restored?: Record<string, number>
    }>().catch(() => null)
    if (!res.ok) throw new Error(result?.error || '恢复失败')
    const r = result?.restored ?? {}
    showToast(
      `恢复成功：${r.groups ? `${r.groups} 个书架、` : ''}${r.sources ?? 0} 个资料源、${r.chapters ?? 0} 篇章节、${r.states ?? 0} 条笔记与进度、${r.notes ?? 0} 条便利贴${r.vocabulary ? `、${r.vocabulary} 条生词` : ''}${r.reviewSchedules ? `、${r.reviewSchedules} 条复习进度` : ''}`,
      'success',
    )
    emit('restored')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '读取或恢复备份文件失败', 'error')
  } finally {
    restoring.value = false
  }
}

const matches = computed(() => {
  const shelf = selectedShelf.value
  const term = search.value.trim().toLocaleLowerCase()
  const scoped = props.sources.filter(s => {
    if (shelf === 'pinned' && !s.pinned) return false
    if (shelf === 'ungrouped' && !!sourceGroup(s)) return false
    if (shelf !== 'all' && shelf !== 'pinned' && shelf !== 'ungrouped' && s.groupId !== shelf) return false
    if (!term) return true
    return (s.name + ' ' + s.description + ' ' + getSourceKindSearchText(s.kind)).toLocaleLowerCase().includes(term)
  })
  // Keep pinned sources surfaced first while preserving original order within each tier.
  const pinned: SourceConfig[] = []
  const regular: SourceConfig[] = []
  for (const s of scoped) {
    if (s.pinned) pinned.push(s)
    else regular.push(s)
  }
  pinned.sort((a, b) => (b.pinnedAt || '').localeCompare(a.pinnedAt || ''))
  return [...pinned, ...regular]
})

// Hide the mobile continue-reading strip when the active source is already the first visible card
const showContinueHero = computed(() => {
  if (form.value || search.value.trim() || selectedShelf.value !== 'all') return false
  const active = activeSourceItem.value
  if (!active) return false
  return matches.value.length > 1 && matches.value[0]?.id !== active.id
})

const contentEls = new Map<string, HTMLElement>()
const overflowingIds = ref<Set<string>>(new Set())
let resizeObserver: ResizeObserver | null = null

function isContentOverflowing(el: HTMLElement): boolean {
  return el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1
}

function updateOverflow(id: string, el: HTMLElement) {
  const overflowing = isContentOverflowing(el)
  const had = overflowingIds.value.has(id)
  if (overflowing === had) return
  const next = new Set(overflowingIds.value)
  if (overflowing) next.add(id)
  else next.delete(id)
  overflowingIds.value = next
}

function measureAllOverflows() {
  let changed = false
  const next = new Set(overflowingIds.value)
  for (const [id, el] of contentEls) {
    const overflowing = isContentOverflowing(el)
    if (overflowing !== next.has(id)) {
      changed = true
      if (overflowing) next.add(id)
      else next.delete(id)
    }
  }
  for (const id of Array.from(next)) {
    if (!contentEls.has(id)) {
      next.delete(id)
      changed = true
    }
  }
  if (changed) overflowingIds.value = next
}

function setContentRef(id: string, el: Element | ComponentPublicInstance | null) {
  const prev = contentEls.get(id)
  if (prev && prev !== el) {
    resizeObserver?.unobserve(prev)
    contentEls.delete(id)
  }
  if (el instanceof HTMLElement) {
    contentEls.set(id, el)
    resizeObserver?.observe(el)
    updateOverflow(id, el)
  } else if (prev && overflowingIds.value.has(id)) {
    const next = new Set(overflowingIds.value)
    next.delete(id)
    overflowingIds.value = next
  }
}

onMounted(() => {
  syncMobileViewport()
  window.addEventListener('resize', syncMobileViewport)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(entries => {
      for (const entry of entries) {
        const el = entry.target as HTMLElement
        const id = el.dataset.sourceId
        if (id) updateOverflow(id, el)
      }
    })
    for (const el of contentEls.values()) {
      resizeObserver.observe(el)
    }
  }
  measureAllOverflows()
  if (typeof document !== 'undefined' && 'fonts' in document) {
    void (document as Document & { fonts: FontFaceSet }).fonts.ready.then(() => {
      measureAllOverflows()
    })
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('resize', syncMobileViewport)
  resizeObserver?.disconnect()
  resizeObserver = null
  contentEls.clear()
})

watch(
  () =>
    matches.value
      .map(
        s =>
          `${s.id}\0${s.name}\0${s.description ?? ''}\0${s.homepage ?? ''}\0${s.groupId ?? ''}\0${sourceGroup(s)?.name ?? ''}\0${s.pinned ? 1 : 0}\0${isImported(s) ? 1 : 0}\0${props.isBusy(s.id) ? 1 : 0}`,
      )
      .join('\n'),
  () => {
    measureAllOverflows()
  },
  { flush: 'post' },
)

async function archive(source: SourceConfig) {
  const ok = await confirm({
    title: '移入回收站',
    message: '将「' + source.name + '」移入回收站？恢复后可以继续阅读原章节和笔记。',
    confirmText: '移入回收站',
    danger: true,
  })
  if (ok) {
    form.value = null
    emit('remove', source.id)
  }
}

const backupMenuItems = computed<ActionMenuItem[]>(() => [
  {
    id: 'time-machine',
    label: '时光机恢复（热快照）',
    description: '浏览准实时自动快照时间线、一键回滚或跨端导入',
    icon: 'rotate-ccw',
    disabled: restoring.value,
    onSelect: () => { timeMachineOpen.value = true },
  },
  {
    id: 'export-zip',
    label: backingUp.value ? '正在打包备份…' : '导出完整备份 (ZIP)',
    icon: 'folder',
    dividerBefore: true,
    disabled: backingUp.value || restoring.value,
    onSelect: () => void downloadBackup('zip'),
  },
  {
    id: 'export-json',
    label: '导出轻量元数据 (JSON)',
    description: '仅含资料源配置、书架分组、自建章节、进度与便利贴',
    icon: 'download',
    disabled: backingUp.value || restoring.value,
    onSelect: () => void downloadBackup('json'),
  },
  {
    id: 'restore-backup',
    label: isLocalBackend() ? '从 ZIP 备份恢复' : '从备份恢复 (ZIP / JSON)',
    description: isLocalBackend() ? '支持 .zip 备份' : '自动识别完整 .zip 备份或轻量 .json 备份文件',
    icon: 'rotate-ccw',
    dividerBefore: true,
    disabled: restoring.value || backingUp.value,
    onSelect: () => backupInput.value?.click(),
  },
])

const addMenuItems = computed<ActionMenuItem[]>(() => [
  {
    id: 'new-source',
    label: '新建在线 / 空白资料源',
    icon: 'book',
    onSelect: () => { void openSourceForm({ mode: 'new' }) },
  },
  {
    id: 'upload-local',
    label: uploading.value ? '上传中…' : '上传本地文档',
    description: uploadFormatHint.value,
    icon: 'upload',
    disabled: uploading.value,
    onSelect: () => uploadInput.value?.click(),
  },
])

function exportMenuItems(s: SourceConfig): ActionMenuItem[] {
  return [
    {
      id: 'zip',
      label: exportingKey.value === `${s.id}:zip` ? '正在打包 ZIP…' : '导出离线知识包 (ZIP)',
      icon: 'folder',
      disabled: !!exportingKey.value,
      onSelect: () => void exportSource(s, 'zip'),
    },
    {
      id: 'md',
      label: exportingKey.value === `${s.id}:md` ? '正在生成 MD…' : '导出单文件合集 (MD)',
      icon: 'file-text',
      disabled: !!exportingKey.value,
      onSelect: () => void exportSource(s, 'md'),
    },
  ]
}

function moreMenuItems(s: SourceConfig): ActionMenuItem[] {
  const items: ActionMenuItem[] = [
    {
      id: 'edit',
      label: '编辑资料源',
      icon: 'edit',
      onSelect: () => { void openSourceForm({ mode: 'edit', source: s }) },
    },
  ]
  if (isImported(s)) {
    items.push({
      id: 'clone',
      label: '另存为新副本',
      icon: 'copy',
      onSelect: () => { void openSourceForm({ mode: 'clone', source: s }) },
    })
  } else if (s.homepage && !props.isBusy(s.id) && resumeTaskId(s.id)) {
    items.push({
      id: 'restart',
      label: '重新导入',
      icon: 'rotate-ccw',
      onSelect: () => emit('import', s.id),
    })
  }
  const canReupload = isUploadSource(s, { localMode }) && (canUpload.value || localMode)
  if (canReupload && !props.isBusy(s.id)) {
    items.push({
      id: 'reupload',
      label: '重新上传文件',
      description: '原地替换内容，保留笔记与进度',
      icon: 'upload',
      onSelect: () => startReupload(s),
    })
  }

  // Move to shelf section
  if (props.moveSourceToGroup) {
    const currentGroup = sourceGroup(s)
    if (props.groups.length > 0) {
      props.groups.forEach((g, idx) => {
        const isCurrent = currentGroup?.id === g.id
        items.push({
          id: `shelf:${g.id}`,
          label: g.name,
          icon: isCurrent ? 'check' : 'folder',
          checked: isCurrent,
          disabled: isCurrent,
          dividerBefore: idx === 0,
          sectionLabel: idx === 0 ? '移至书架' : undefined,
          onSelect: () => void onMoveToGroup(s, g.id),
        })
      })
      if (currentGroup) {
        items.push({
          id: 'shelf:ungroup',
          label: '移出分组（设为未分组）',
          icon: 'close',
          onSelect: () => void onMoveToGroup(s, null),
        })
      }
    } else {
      items.push({
        id: 'shelf:empty',
        label: '暂无自定义书架',
        description: '可在左侧先新建书架',
        icon: 'folder',
        disabled: true,
        dividerBefore: true,
        sectionLabel: '移至书架',
        onSelect: () => {},
      })
    }
  }

  items.push({
    id: 'delete',
    label: '删除资料源',
    icon: 'trash',
    danger: true,
    dividerBefore: true,
    onSelect: () => void archive(s),
  })
  return items
}
</script>
<template>
  <section class="source-manager">
    <!-- Left lightweight shelf navigation -->
    <aside class="shelf-sidebar" aria-label="书架筛选">
      <div class="shelf-nav-group">
        <button
          type="button"
          class="shelf-item"
          :class="{ active: selectedShelf === 'all' }"
          :aria-current="selectedShelf === 'all' ? 'true' : undefined"
          @click="selectedShelf = 'all'"
        >
          <span class="shelf-item-main">
            <AppIcon name="book-open" :size="14" />
            <span class="shelf-item-name">全部资料</span>
          </span>
          <span class="shelf-item-count">{{ sources.length }}</span>
        </button>

        <button
          type="button"
          class="shelf-item"
          :class="{ active: selectedShelf === 'pinned' }"
          :aria-current="selectedShelf === 'pinned' ? 'true' : undefined"
          @click="selectedShelf = 'pinned'"
        >
          <span class="shelf-item-main">
            <AppIcon name="pin" :size="14" />
            <span class="shelf-item-name">置顶常读</span>
          </span>
          <span class="shelf-item-count">{{ pinnedCount }}</span>
        </button>

        <button
          type="button"
          class="shelf-item"
          :class="{ active: selectedShelf === 'ungrouped' }"
          :aria-current="selectedShelf === 'ungrouped' ? 'true' : undefined"
          @click="selectedShelf = 'ungrouped'"
        >
          <span class="shelf-item-main">
            <AppIcon name="folder" :size="14" />
            <span class="shelf-item-name">未分组</span>
          </span>
          <span class="shelf-item-count">{{ ungroupedCount }}</span>
        </button>
      </div>

      <div class="shelf-divider" role="separator" />

      <div class="shelf-section-head">
        <span class="shelf-section-title">自定义书架</span>
        <button
          v-if="createGroup"
          type="button"
          class="shelf-add-btn"
          aria-label="新建书架"
          @click="openCreateShelf"
        >
          <AppIcon name="plus" :size="12" />
          <span>新建书架</span>
        </button>
      </div>

      <form v-if="!isMobileViewport && creatingShelf" ref="createShelfFormRef" class="shelf-inline-form shelf-inline-form-desktop" @submit.prevent="submitCreateShelf">
        <input
          ref="newShelfInput"
          v-model="newShelfName"
          type="text"
          class="shelf-inline-input"
          aria-label="新书架名称"
          placeholder="输入书架名…"
          maxlength="40"
          @keydown.esc.stop="cancelCreateShelf"
        />
        <div class="shelf-inline-actions">
          <button type="submit" class="btn-primary btn-xs" :disabled="savingShelf">创建</button>
          <button type="button" class="btn-ghost btn-xs" @click="cancelCreateShelf">取消</button>
        </div>
      </form>

      <div class="shelf-custom-list">
        <p v-if="!groups.length && !creatingShelf" class="shelf-empty-hint">
          按主题建几个书架，管理更轻松
        </p>

        <div
          v-for="g in groups"
          :key="g.id"
          class="shelf-row-wrap"
          :data-shelf-id="g.id"
        >
          <form
            v-if="renamingShelfId === g.id"
            class="shelf-inline-form"
            @submit.prevent="submitRenameShelf(g)"
          >
            <input
              ref="renameShelfInput"
              v-model="renameShelfName"
              type="text"
              class="shelf-inline-input"
              aria-label="重命名书架"
              maxlength="40"
              @keydown.esc.stop="cancelRenameShelf"
            />
            <div class="shelf-inline-actions">
              <button type="submit" class="btn-primary btn-xs" :disabled="savingShelf">保存</button>
              <button type="button" class="btn-ghost btn-xs" @click="cancelRenameShelf">取消</button>
            </div>
          </form>

          <template v-else>
            <div class="shelf-row" :class="{ active: selectedShelf === g.id }">
              <button
                type="button"
                class="shelf-item shelf-item-custom"
                :class="{ active: selectedShelf === g.id }"
                :aria-current="selectedShelf === g.id ? 'true' : undefined"
                @click="selectedShelf = g.id"
              >
                <span class="shelf-item-main">
                  <AppIcon name="folder" :size="14" />
                  <span class="shelf-item-name" :title="g.name">{{ g.name }}</span>
                </span>
                <span class="shelf-item-count">{{ groupCounts.get(g.id) ?? 0 }}</span>
              </button>
              <div v-if="renameGroup || deleteGroup" class="shelf-row-actions">
                <button
                  v-if="renameGroup"
                  type="button"
                  class="shelf-row-icon-btn"
                  :aria-label="`重命名「${g.name}」`"
                  title="重命名书架"
                  @click.stop="startRenameShelf(g)"
                >
                  <AppIcon name="edit" :size="12" />
                </button>
                <button
                  v-if="deleteGroup"
                  type="button"
                  class="shelf-row-icon-btn is-danger"
                  :aria-label="`删除「${g.name}」`"
                  title="删除书架（保留书籍）"
                  @click.stop="startDeleteShelf(g)"
                >
                  <AppIcon name="trash" :size="12" />
                </button>
              </div>
            </div>

            <div v-if="deletingShelfId === g.id" ref="deleteShelfConfirmRef" class="shelf-delete-confirm">
              <span class="shelf-delete-hint">仅移除书架，书籍归回未分组</span>
              <div class="shelf-inline-actions">
                <button
                  type="button"
                  class="btn-danger btn-xs"
                  :disabled="savingShelf"
                  @click="confirmDeleteShelf(g)"
                >
                  确认删除
                </button>
                <button type="button" class="btn-ghost btn-xs" @click="deletingShelfId = null">取消</button>
              </div>
            </div>
          </template>
        </div>
      </div>
    </aside>

    <!-- Mobile-only full-width shelf management bar (create / rename / delete outside horizontal scroll strip) -->
    <div
      v-if="isMobileViewport && (creatingShelf || selectedCustomGroup)"
      class="mobile-shelf-manage-bar"
    >
      <form v-if="creatingShelf" class="shelf-inline-form" @submit.prevent="submitCreateShelf">
        <input
          v-model="newShelfName"
          type="text"
          class="shelf-inline-input"
          aria-label="新书架名称"
          placeholder="输入新书架名称…"
          maxlength="40"
          @keydown.esc.stop="cancelCreateShelf"
        />
        <div class="shelf-inline-actions">
          <button type="submit" class="btn-primary btn-xs" :disabled="savingShelf">创建</button>
          <button type="button" class="btn-ghost btn-xs" @click="cancelCreateShelf">取消</button>
        </div>
      </form>

      <template v-else-if="selectedCustomGroup">
        <form
          v-if="renamingShelfId === selectedCustomGroup.id"
          class="shelf-inline-form"
          @submit.prevent="submitRenameShelf(selectedCustomGroup)"
        >
          <input
            v-model="renameShelfName"
            type="text"
            class="shelf-inline-input"
            aria-label="重命名书架"
            maxlength="40"
            @keydown.esc.stop="cancelRenameShelf"
          />
          <div class="shelf-inline-actions">
            <button type="submit" class="btn-primary btn-xs" :disabled="savingShelf">保存</button>
            <button type="button" class="btn-ghost btn-xs" @click="cancelRenameShelf">取消</button>
          </div>
        </form>

        <div v-else-if="deletingShelfId === selectedCustomGroup.id" class="shelf-delete-confirm">
          <span class="shelf-delete-hint">删除「{{ selectedCustomGroup.name }}」？资料将归回未分组</span>
          <div class="shelf-inline-actions">
            <button
              type="button"
              class="btn-danger btn-xs"
              :disabled="savingShelf"
              @click="confirmDeleteShelf(selectedCustomGroup)"
            >
              确认删除
            </button>
            <button type="button" class="btn-ghost btn-xs" @click="deletingShelfId = null">取消</button>
          </div>
        </div>

        <div v-else-if="renameGroup || deleteGroup" class="mobile-shelf-active-bar">
          <span class="mobile-shelf-active-name">书架：{{ selectedCustomGroup.name }}</span>
          <div class="mobile-shelf-active-actions">
            <button
              v-if="renameGroup"
              type="button"
              class="btn-ghost btn-xs"
              @click="startRenameShelf(selectedCustomGroup)"
            >
              <AppIcon name="edit" :size="12" />
              <span>重命名</span>
            </button>
            <button
              v-if="deleteGroup"
              type="button"
              class="btn-ghost btn-xs is-danger"
              @click="startDeleteShelf(selectedCustomGroup)"
            >
              <AppIcon name="trash" :size="12" />
              <span>删除</span>
            </button>
          </div>
        </div>
      </template>
    </div>

    <!-- Right fixed toolbar + scrolling fixed-height card grid -->
    <div class="source-main">
      <div class="source-toolbar">
        <div class="search-box" style="max-width: 280px">
          <AppIcon name="search" :size="14" />
          <input
            v-model="search"
            type="search"
            class="module-search"
            aria-label="搜索资料源"
            placeholder="搜索资料源…"
          />
        </div>
        <div class="manage-actions">
          <AppActionMenu
            :items="backupMenuItems"
            icon="database"
            :label="restoring ? '恢复中…' : backingUp ? '打包中…' : '数据备份'"
            aria-label="数据备份"
            title="时光机热快照、导出完整 ZIP/JSON 备份，或从备份恢复"
            variant="ghost"
            size="md"
            :menu-width="320"
            align="right"
            show-chevron
            :disabled="restoring || backingUp"
          />
          <input ref="backupInput" type="file" :accept="isLocalBackend() ? '.zip,application/zip' : '.zip,.json,application/zip,application/json'"  style="display: none" @change="onBackupFilePicked" />

          <AppActionMenu
            v-if="canUpload"
            :items="addMenuItems"
            icon="plus"
            :label="uploading ? '上传中…' : '添加资料'"
            aria-label="添加资料"
            title="新建在线 / 空白资料源，或上传本地文档"
            variant="primary"
            size="md"
            :menu-width="280"
            align="right"
            show-chevron
            :disabled="uploading"
          />
          <button
            v-else
            type="button"
            class="btn-primary add-source"
            @click="openSourceForm({ mode: 'new' })"
          >
            <AppIcon name="plus" :size="14" />
            <span>添加资料</span>
          </button>
          <input
            v-if="canUpload"
            ref="uploadInput"
            type="file"
            multiple
            :accept="uploadAccept"
            style="display: none"
            @change="onUploadPicked"
          />
          <input
            v-if="canUpload || localMode"
            ref="reuploadInput"
            type="file"
            :accept="reuploadAccept"
            style="display: none"
            aria-label="重新上传文件替换原资料源"
            @change="onReuploadPicked"
          />
        </div>
      </div>

      <div ref="sourceScrollRef" class="source-scroll">
        <!-- Mobile Compact Continue-Reading Strip (hidden on desktop or when active card is already first) -->
        <section v-if="showContinueHero && activeSourceItem" class="koma-shelf-hero" aria-label="继续阅读">
          <div class="koma-hero-card">
            <div class="koma-hero-main">
              <span class="koma-hero-badge">继续</span>
              <strong class="koma-hero-title">{{ activeSourceItem.name }}</strong>
            </div>
            <button
              type="button"
              class="koma-hero-cta"
              @click="emit('select', activeSourceItem.id)"
            >
              <span>阅读</span>
              <AppIcon name="chevron-right" :size="13" />
            </button>
          </div>
        </section>

        <SourceForm
          v-if="form"
          ref="sourceFormRef"
          :key="form.mode + ':' + (form.source?.id || 'new')"
          :source="form.mode === 'edit' ? form.source : undefined"
          :clone-from="form.mode === 'clone' ? form.source : undefined"
          :locked-import="form.mode === 'edit' && !!form.source && isImported(form.source)"
          :importing="form.mode === 'edit' && !!form.source && isBusy(form.source.id)"
          :save="saveSource"
          @close="form = null"
        />

        <div v-if="!matches.length" class="source-empty-state">
          <p v-if="search.trim()">当前筛选下未找到匹配的资料源。</p>
          <p v-else-if="selectedShelf === 'pinned'">还没有置顶常读的资料，点击卡片右下角图钉即可置顶。</p>
          <p v-else-if="selectedShelf === 'ungrouped'">所有资料均已分配到书架中。</p>
          <p v-else-if="selectedShelf !== 'all'">这个书架还没有资料，可在资料卡片「…」菜单中移入。</p>
          <p v-else>暂无资料源。</p>
          <button
            v-if="selectedShelf !== 'all' || search.trim()"
            type="button"
            class="btn-ghost btn-sm"
            @click="selectedShelf = 'all'; search = ''"
          >
            查看全部资料
          </button>
        </div>

        <div v-else class="source-grid">
          <article
            v-for="s in matches"
            :key="s.id"
            class="source-card source"
            :class="{ active: s.id === activeId, 'is-pinned': !!s.pinned }"
            :data-source-id="s.id"
          >
            <div
              :ref="el => setContentRef(s.id, el)"
              :data-source-id="s.id"
              class="source-card-content"
              :class="{ 'is-overflowing': overflowingIds.has(s.id) }"
            >
              <div class="source-card-head">
                <strong class="source-card-title" :title="s.name">{{ s.name }}</strong>
                <div class="source-card-badges">
                  <span
                    v-if="isImported(s) && !isBusy(s.id)"
                    class="status-pill"
                    data-status="succeeded"
                    title="已存为本地副本"
                  >
                    <span class="status-pill-dot" aria-hidden="true" />
                    <span class="status-pill-text">{{ localMode ? '离线' : '本地副本' }}</span>
                  </span>
                  <span class="kind-tag" :data-kind="normalizeSourceKind(s.kind)">
                    <AppIcon :name="getSourceKindIcon(s.kind)" :size="11" />
                    <span>{{ getSourceKindLabel(s.kind) }}</span>
                  </span>
                </div>
              </div>
              <div v-if="sourceGroup(s)" class="source-card-shelf-row">
                <span class="source-card-shelf-tag" :title="`所属书架：${sourceGroup(s)?.name}`">
                  <AppIcon name="folder" :size="11" />
                  <span>{{ sourceGroup(s)?.name }}</span>
                </span>
              </div>
              <p v-if="s.description" class="source-card-desc" :title="s.description">{{ s.description }}</p>
              <div v-if="s.homepage" class="source-card-url" :title="s.homepage">{{ s.homepage }}</div>
            </div>

            <div v-if="isBusy(s.id)" class="source-import-live" aria-live="polite">
              <div class="source-import-head">
                <span class="manage-actions" style="gap: 6px">
                  <span class="spinner" aria-hidden="true" />
                  <strong>{{ statusLabels[activeTasks.get(s.id)?.status ?? 'queued'] }}</strong>
                </span>
                <b>{{ activeTasks.get(s.id)?.progress ?? 0 }}%</b>
              </div>
              <div class="progress-track">
                <div
                  class="progress-bar-inner animated"
                  :style="{ width: Math.max(8, Math.min(100, activeTasks.get(s.id)?.progress ?? 8)) + '%' }"
                />
              </div>
              <small v-if="activeTasks.get(s.id)?.message" class="source-import-msg">{{ activeTasks.get(s.id)?.message }}</small>
            </div>

            <div class="source-card-footer">
              <div class="source-card-primary">
                <button
                  type="button"
                  class="btn-sm"
                  :class="s.id === activeId ? 'btn-primary' : ''"
                  @click="form = null; emit('select', s.id)"
                >
                  {{ s.id === activeId ? (localMode ? '阅读中' : '当前阅读中') : (localMode ? '阅读' : '切换阅读') }}
                </button>
                <button
                  v-if="isBusy(s.id)"
                  type="button"
                  class="btn-sm"
                  :disabled="!activeTasks.has(s.id) || activeTasks.get(s.id)?.status === 'cancelling'"
                  @click="emit('cancel', s.id)"
                >
                  取消导入
                </button>
                <button
                  v-else-if="!isImported(s) && s.homepage"
                  type="button"
                  class="btn-sm"
                  @click="importSource(s.id)"
                >
                  {{ resumeTaskId(s.id) ? '继续导入' : (localMode ? '导入' : '开始在线导入') }}
                </button>
              </div>

              <div class="source-card-secondary">
                <button
                  v-if="togglePinSource"
                  type="button"
                  class="btn-icon source-pin-btn"
                  :class="{ 'is-pinned': !!s.pinned }"
                  :aria-label="s.pinned ? '取消置顶' : '置顶常读'"
                  :aria-pressed="!!s.pinned"
                  :title="s.pinned ? '取消置顶常读' : '置顶常读'"
                  :disabled="busyPinId === s.id"
                  @click="onTogglePin(s)"
                >
                  <AppIcon name="pin" :size="14" />
                </button>
                <AppActionMenu
                  :items="exportMenuItems(s)"
                  icon="download"
                  aria-label="导出资料源"
                  title="导出资料源（ZIP / 合集 MD）"
                  variant="icon"
                  align="right"
                />
                <AppActionMenu
                  :items="moreMenuItems(s)"
                  icon="more"
                  aria-label="更多操作"
                  title="编辑、移至书架、另存为新副本或删除"
                  variant="icon"
                  align="right"
                />
              </div>
            </div>
          </article>
        </div>
      </div>
    </div>

    <div v-if="frameworkPrompt" class="modal-backdrop" role="presentation" @click.self="frameworkPrompt = null">
      <div class="confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="source-framework-title">
        <h3 id="source-framework-title">选择导出范围</h3>
        <p>该资料源包含多个框架版本，请选择要导出的内容。</p>
        <div class="manage-actions" role="group" aria-label="导出范围">
          <button type="button" class="btn-primary" @click="chooseFramework()">全部版本</button>
          <button
            v-for="name in frameworkPrompt.frameworks"
            :key="name"
            type="button"
            class="btn-ghost"
            @click="chooseFramework(name)"
          >{{ name }}</button>
          <button type="button" class="btn-ghost" @click="frameworkPrompt = null">取消</button>
        </div>
      </div>
    </div>
    <TimeMachineDialog
      v-model:open="timeMachineOpen"
      @restored="emit('restored')"
    />
  </section>
</template>
