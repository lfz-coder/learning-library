<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { ContentPage, ImportTask, NoteColor, NoteStyle, SelectionNote } from './types/library'
import type { Passage } from './lib/selectionAnchor'
import { formatBlockquote } from './lib/selectionMarkdown'
import type { TocItem } from './lib/chapterTree'
import { api } from './lib/request'
import { clearDiagnostics as clearDiagnosticsApi } from './lib/importApi'
import { catalogUpdate } from './lib/importStatus'
import { chapterUrl } from './lib/catalog'
import { purgeChapter as purgeChapterApi } from './lib/sourceStorage'
import { downloadExport, exportChapterUrl, exportSourceUrl } from './lib/exportDownload'
import { fetchFormats, importChapterFile, type ImportedChapterResult } from './lib/convertApi'
import { acceptFromSources, defaultUploadTarget, emptyCapabilities, extFromMime, type ConvertCapabilities } from './lib/convertFormats'
import { useExportPopover } from './composables/useExportPopover'
import { useFileDropConvert } from './composables/useFileDropConvert'
import { useImportMonitor } from './composables/useImportMonitor'
import { useLibrary } from './composables/useLibrary'
import { useSources } from './composables/useSources'
import { useSelectionNotes, type NoteSaveOptions } from './composables/useSelectionNotes'
import { useReadingState } from './composables/useReadingState'
import { useTheme } from './composables/useTheme'
import { useConfirm } from './composables/useConfirm'
import { useToast } from './composables/useToast'
import TopBar from './components/TopBar.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import PageTree from './components/PageTree.vue'
import ReaderPane from './components/ReaderPane.vue'
import CompanionPanel, { type AnnotationKind, type AnnotationScope, type CompanionTab } from './components/CompanionPanel.vue'
import StickyNoteSheet, { type StickyNoteDraft } from './components/StickyNoteSheet.vue'
import LibraryManagerDialog, { type ManagerTab } from './components/LibraryManagerDialog.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import FileDropCard from './components/FileDropCard.vue'
import ImageLightbox from './components/ImageLightbox.vue'
import ToastStack from './components/ToastStack.vue'
import AppIcon from './components/AppIcon.vue'
import AppActionMenu, { type ActionMenuItem } from './components/AppActionMenu.vue'
import OutlineList, { type OutlineItem } from './components/OutlineList.vue'

const ChapterEditor = defineAsyncComponent(() => import('./components/ChapterEditor.vue'))
const PageNoteEditor = defineAsyncComponent(() => import('./components/PageNoteEditor.vue'))

const { theme, textSize, measure, fontFamily, codeFont, lineHeight, codeWrap, objectAnnotate, dictionary, resetAppearance } = useTheme()
const { confirm } = useConfirm()
const { showToast } = useToast()

const noteStore = useSelectionNotes()
const library = useLibrary()
const {
  sources: configuredSources,
  groups: sourceGroups,
  tasks,
  currentTask,
  activeId,
  activeSource,
  isBusy,
  hasRunningImport,
  error: importError,
  trash: sourceTrash,
  saveSource,
  createGroup,
  renameGroup,
  deleteGroup,
  togglePinSource,
  moveSourceToGroup,
  remove: removeSource,
  restore: restoreSource,
  purge: purgeSource,
  clearTrash,
  removeTask,
  clearFinishedTasks,
  runImport,
  uploadFiles,
  cancel: cancelImport,
  retry: retryTask,
  confirmLogin: confirmImportLogin,
  skipPage: skipImportPage,
  refreshTasks,
  refreshSources,
} = useSources()

const { pages, trash: chapterTrash, reading, filtered, selected, localHtml, query, loading, error } = library
const pageNotes = computed(() => noteStore.forPage(selected.value))
const sourceNotes = computed(() => noteStore.forSource(activeId.value))
const {
  state: pageState,
  bookmarkedIds,
  reviewIds,
  error: stateError,
  saving: stateSaving,
  update: updateState,
  retry: retryState,
  loadSourceStates,
} = useReadingState(selected, activeId)

type CatalogFilter = 'all' | 'bookmarked' | 'review'
const catalogFilter = ref<CatalogFilter>('all')

const visiblePageIds = computed(() => new Set(pages.value.map(p => p.id)))
const bookmarkedCount = computed(() => {
  let count = 0
  for (const id of bookmarkedIds.value) {
    if (visiblePageIds.value.has(id)) count++
  }
  return count
})
const reviewCount = computed(() => {
  let count = 0
  for (const id of reviewIds.value) {
    if (visiblePageIds.value.has(id)) count++
  }
  return count
})
const catalogPages = computed(() => {
  if (catalogFilter.value === 'bookmarked') {
    return filtered.value.filter(p => bookmarkedIds.value.has(p.id))
  }
  if (catalogFilter.value === 'review') {
    return filtered.value.filter(p => reviewIds.value.has(p.id))
  }
  return filtered.value
})

function toggleBookmark() {
  if (!selected.value) return
  const next = !pageState.value?.bookmarked
  updateState({ bookmarked: next })
  showToast(next ? '已收藏到书签' : '已取消书签收藏', next ? 'success' : 'info')
}

function toggleReviewFlag() {
  if (!selected.value) return
  const next = !pageState.value?.review_flag
  updateState({ review_flag: next })
  showToast(next ? '已加入待复习清单' : '已移出待复习清单', next ? 'success' : 'info')
}

const { metrics, diagnostics, monitorError, diagnosticsError, onDiagnosticsVisible, refreshMonitor, refreshDiagnostics } =
  useImportMonitor(hasRunningImport, refreshTasks, () => {
    if (stateError.value) retryState()
  })

const clearingTasks = ref(false)
const clearingDiagnostics = ref(false)

async function handleClearTasks() {
  if (clearingTasks.value) return
  clearingTasks.value = true
  try {
    const result = await clearFinishedTasks()
    await refreshDiagnostics(true)
    if (!result) {
      if (importError.value) showToast(importError.value, 'error')
      return
    }
    showToast(result.cleared ? `已清除 ${result.cleared} 条已结束任务` : '没有可清除的已结束任务', 'success')
  } finally {
    clearingTasks.value = false
  }
}

async function handleClearDiagnostics() {
  if (clearingDiagnostics.value) return
  clearingDiagnostics.value = true
  try {
    const result = await clearDiagnosticsApi()
    await refreshDiagnostics(true)
    showToast(result.cleared ? `已清空 ${result.cleared} 条诊断记录` : '诊断记录已清空', 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '清空诊断记录失败', 'error')
  } finally {
    clearingDiagnostics.value = false
  }
}

// Workbench pane visibility
function readBool(key: string, fallback: boolean) {
  const val = localStorage.getItem(key)
  return val === null ? fallback : val === 'true'
}
const isMobile = () => window.matchMedia('(max-width: 760px)').matches
const isMedium = () => window.matchMedia('(max-width: 1080px)').matches

const leftOpen = ref(isMobile() ? false : readBool('learning-library:left-open', true))
const rightOpen = ref(isMedium() ? false : readBool('learning-library:right-open', true))
watch(leftOpen, v => { if (!isMobile() && !isFocusEditing.value) localStorage.setItem('learning-library:left-open', String(v)) })
watch(rightOpen, v => { if (!isMedium() && !isFocusEditing.value) localStorage.setItem('learning-library:right-open', String(v)) })

const centerStage = ref<HTMLElement>()
const readerRef = ref<InstanceType<typeof ReaderPane>>()
const chapterEditorRef = ref<InstanceType<typeof ChapterEditor>>()
const managerRef = ref<InstanceType<typeof LibraryManagerDialog>>()

// Authoring mode & Focus sidebar auto-collapse
const authoring = ref<{ mode: 'create' | 'edit'; anchorPage?: ContentPage } | null>(null)
const editorDirty = ref(false)
const editorRailTab = ref<'outline' | 'catalog'>('outline')
const editorOutline = ref<OutlineItem[]>([])
const activeEditorHeadingId = ref('')
const noteExpanded = ref(false)
const pageNoteLoaded = ref(false)
watch(noteExpanded, open => {
  if (open) {
    pageNoteLoaded.value = true
    if (isMobile()) rightOpen.value = false
  }
})
const isFocusEditing = computed(() => !!authoring.value)
const focusReading = ref(false)
let preFocusReadingRails: { left: boolean; right: boolean } | null = null

watch(focusReading, on => {
  if (on) {
    preFocusReadingRails = { left: leftOpen.value, right: rightOpen.value }
    leftOpen.value = false
    rightOpen.value = false
  } else if (preFocusReadingRails) {
    leftOpen.value = preFocusReadingRails.left
    rightOpen.value = preFocusReadingRails.right
    preFocusReadingRails = null
  }
})

function handleResetAppearance() {
  resetAppearance()
  focusReading.value = false
  showToast('已恢复默认阅读设置', 'info')
}
let panesBeforeFocus: { left: boolean; right: boolean } | null = null

watch(isFocusEditing, (active, prev) => {
  if (active && !prev) {
    panesBeforeFocus = { left: leftOpen.value, right: rightOpen.value }
    rightOpen.value = false
    if (authoring.value) {
      editorRailTab.value = 'outline'
      leftOpen.value = window.innerWidth >= 1120
    } else if (window.innerWidth < 1360) {
      leftOpen.value = false
    }
  } else if (!active && prev && panesBeforeFocus) {
    if (!isMobile()) leftOpen.value = panesBeforeFocus.left
    if (!isMedium()) rightOpen.value = panesBeforeFocus.right
    panesBeforeFocus = null
  }
})

async function guardDirty(): Promise<boolean> {
  if (!authoring.value || !editorDirty.value) return true
  return confirm({
    title: '放弃未保存的改动？',
    message: '当前章节草稿尚未保存，切换后修改将会丢失。',
    confirmText: '放弃并继续',
    danger: true,
  })
}

// Companion state
const companionTab = ref<CompanionTab>('note')
const tocItems = ref<TocItem[]>([])
const activeHeadingId = ref('')
const activeVariant = ref('')
const variantOptions = ref<string[]>([])
const noteVariants = ref<Record<string, string>>({})
const annotationScope = ref<AnnotationScope>('page')
const annotationKind = ref<AnnotationKind>('sticky')
const annotationKindPinned = ref(false)
const annotationColor = ref<NoteColor | ''>('')
const annotationTag = ref('')
const annotationQuery = ref('')
const filterCurrentVariant = ref(false)
const pendingJumpNote = shallowRef<{ note: SelectionNote; edit: boolean } | null>(null)

const scopedNotes = computed(() =>
  annotationScope.value === 'source' ? sourceNotes.value : pageNotes.value,
)

const stickyCount = computed(() => scopedNotes.value.filter(n => n.content.trim().length > 0).length)
const highlightCount = computed(() => scopedNotes.value.filter(n => n.content.trim().length === 0).length)

function syncDefaultAnnotationKind() {
  if (annotationKindPinned.value) return
  if (stickyCount.value > 0) {
    annotationKind.value = 'sticky'
  } else if (highlightCount.value > 0) {
    annotationKind.value = 'highlight'
  } else {
    annotationKind.value = 'sticky'
  }
}

watch([stickyCount, highlightCount], () => {
  syncDefaultAnnotationKind()
}, { immediate: true })

function handleUpdateAnnotationKind(kind: AnnotationKind) {
  annotationKind.value = kind
  annotationKindPinned.value = true
}

const filteredScopedNotes = computed(() => {
  const term = annotationQuery.value.trim().toLocaleLowerCase()
  const kind = annotationKind.value
  const color = annotationColor.value
  const tag = annotationTag.value
  const onlyActive =
    annotationScope.value === 'page' &&
    filterCurrentVariant.value &&
    !!activeVariant.value &&
    variantOptions.value.length > 1
  return scopedNotes.value.filter(n => {
    const hasContent = n.content.trim().length > 0
    if (kind === 'sticky' && !hasContent) return false
    if (kind === 'highlight' && hasContent) return false
    if (color && (n.color || 'amber') !== color) return false
    if (tag && !(n.tags || []).includes(tag)) return false
    if (onlyActive) {
      const owner = noteVariants.value[n.id]
      if (owner && owner !== activeVariant.value) return false
    }
    if (!term) return true
    const haystack = `${n.pageTitle} ${n.quote} ${n.content} ${(n.tags || []).join(' ')}`.toLocaleLowerCase()
    return haystack.includes(term)
  })
})

watch(annotationScope, scope => {
  if (scope === 'source' && activeId.value) {
    void noteStore.loadSourceRemote(activeId.value)
  }
})

function onVariantChange(payload: { active: string; options: string[]; noteVariants: Record<string, string> }) {
  activeVariant.value = payload.active
  variantOptions.value = payload.options
  noteVariants.value = payload.noteVariants
}
const annotationDraft = shallowRef<StickyNoteDraft | null>(null)
let annotationSerial = 0

function openCreateChapter(anchor?: ContentPage) {
  void (async () => {
    if (!(await guardDirty())) return
    if (isMobile()) leftOpen.value = false
    noteExpanded.value = false
    authoring.value = { mode: 'create', anchorPage: anchor }
    editorDirty.value = false
    centerStage.value?.scrollTo(0, 0)
  })()
}

function openEditChapter(page?: ContentPage) {
  void (async () => {
    const target = page ?? selected.value
    if (!target) return
    if (!(await guardDirty())) return
    if (selected.value?.id !== target.id) {
      await library.select(target)
    }
    if (isMobile()) leftOpen.value = false
    noteExpanded.value = false
    authoring.value = { mode: 'edit' }
    editorDirty.value = false
    centerStage.value?.scrollTo(0, 0)
  })()
}

async function onChapterSaved(id: string) {
  authoring.value = null
  editorDirty.value = false
  exportPopover.invalidateFrameworks(activeId.value)
  await library.load(activeId.value, id)
}

async function deleteChapter(page: ContentPage) {
  const ok = await confirm({
    title: '删除章节',
    message: `将「${page.title}」移入章节回收站？子章节将显示在上一级。`,
    confirmText: '移入回收站',
    danger: true,
  })
  if (!ok) return
  try {
    await api(chapterUrl(activeId.value, page.id), 'DELETE')
    if (selected.value?.id === page.id) authoring.value = null
    exportPopover.invalidateFrameworks(activeId.value)
    showToast('章节已移入回收站', 'info')
    await library.load(activeId.value, page.parentId ?? undefined)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '删除章节失败', 'error')
  }
}

async function restoreChapter(pageId: string) {
  try {
    await api(chapterUrl(activeId.value, pageId) + '/restore', 'PUT')
    exportPopover.invalidateFrameworks(activeId.value)
    showToast('章节已恢复', 'success')
    await library.load(activeId.value, pageId)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '恢复章节失败', 'error')
  }
}

function formatFreedBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

async function handlePurgeSource(id: string) {
  const result = await purgeSource(id)
  if (!result) {
    if (importError.value) showToast(importError.value, 'error')
    return
  }
  exportPopover.invalidateFrameworks(id)
  const freed = formatFreedBytes(result.freedBytes)
  showToast(freed ? `已彻底删除资料源，释放 ${freed}` : '已彻底删除资料源', 'success')
}

async function handlePurgeChapter(pageId: string) {
  if (!activeId.value) return
  try {
    const result = await purgeChapterApi(activeId.value, pageId)
    exportPopover.invalidateFrameworks(activeId.value)
    const freed = formatFreedBytes(result.freedBytes)
    showToast(freed ? `已彻底删除章节，释放 ${freed}` : '已彻底删除章节', 'success')
    await library.load(activeId.value, selected.value?.id)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '彻底删除章节失败', 'error')
  }
}

async function handleEmptyTrash() {
  const targetSourceId = activeId.value || undefined
  const result = await clearTrash(targetSourceId)
  if (!result) {
    if (importError.value) showToast(importError.value, 'error')
    return
  }
  exportPopover.invalidateFrameworks()
  if (activeId.value) {
    await library.load(activeId.value, selected.value?.id)
  }
  const parts: string[] = []
  if (result.purgedSources) parts.push(`${result.purgedSources} 个资料源`)
  if (result.purgedChapters) parts.push(`${result.purgedChapters} 篇章节`)
  const freed = formatFreedBytes(result.freedBytes)
  const skippedNote = result.skipped.length ? `（跳过 ${result.skipped.length} 项）` : ''
  if (!parts.length && result.skipped.length) {
    showToast(`未能清理 ${result.skipped.length} 项，请检查是否有正在进行的导入任务`, 'error')
    return
  }
  showToast(
    `已清空回收站：删除 ${parts.join('、') || '0 项'}${freed ? `，释放 ${freed}` : ''}${skippedNote}`,
    'success',
  )
}

async function choosePage(page: ContentPage) {
  if (!(await guardDirty())) return
  authoring.value = null
  noteExpanded.value = false
  editorDirty.value = false
  annotationDraft.value = null
  if (isMobile()) leftOpen.value = false
  await library.select(page)
  centerStage.value?.scrollTo({ top: 0, behavior: 'auto' })
  if (isMobile()) window.scrollTo(0, 0)
}

async function switchSource(id: string) {
  if (id === activeId.value) {
    managerRef.value?.close()
    return
  }
  if (!(await guardDirty())) return
  authoring.value = null
  noteExpanded.value = false
  editorDirty.value = false
  annotationDraft.value = null
  activeId.value = id
  managerRef.value?.close()
  centerStage.value?.scrollTo({ top: 0, behavior: 'auto' })
  if (isMobile()) window.scrollTo(0, 0)
}

async function exportCurrentChapter(framework?: string) {
  if (!activeId.value || !selected.value) return
  const filename = await downloadExport(
    exportChapterUrl(activeId.value, selected.value.id, framework),
    `${selected.value.title || 'chapter'}.md`,
  )
  showToast(`已导出 ${filename}`, 'success')
}

async function exportActiveSource(format: 'zip' | 'md', framework?: string) {
  if (!activeId.value) return
  const name = activeSource.value?.name || activeId.value
  showToast(format === 'zip' ? '正在打包资料源 ZIP…' : '正在生成合集 Markdown…', 'info')
  const filename = await downloadExport(exportSourceUrl(activeId.value, format, framework), `${name}.${format}`)
  showToast(`已导出 ${filename}`, 'success')
}

function openManager(tab: ManagerTab = 'sources') {
  void refreshMonitor()
  void refreshSources().catch(() => {})
  managerRef.value?.open(tab)
}

/* ---------- Multi-format export popover & window file-drop conversion ---------- */

const convertCapabilities = ref<ConvertCapabilities | null>(null)
const convertEnabled = computed(() => !!convertCapabilities.value?.enabled)
const showExportEntry = computed(() => !!activeId.value || convertEnabled.value)
const convertSources = computed(() => convertCapabilities.value?.sources ?? [])
const uploadInput = ref<HTMLInputElement>()
const uploadAccept = computed(() => acceptFromSources(convertSources.value))
const chapterImportInput = ref<HTMLInputElement>()
const importingChapters = ref(false)
const chapterImportStatus = ref('')
const chapterImportAccept = computed(() =>
  acceptFromSources(
    convertSources.value.length
      ? convertSources.value
      : ['docx', 'pdf', 'epub', 'hwpx', 'md', 'markdown', 'html', 'htm'],
  ),
)

const chapterAddMenuItems = computed<ActionMenuItem[]>(() => [
  {
    id: 'create-blank-chapter',
    label: '新建空白章节',
    description: '手写或粘贴 Markdown 创建新章节',
    icon: 'edit',
    disabled: importingChapters.value,
    onSelect: () => openCreateChapter(),
  },
  {
    id: 'import-local-chapter',
    label: importingChapters.value ? (chapterImportStatus.value || '正在导入文档…') : '导入本地文档为章节',
    description: '支持 PDF / DOCX / EPUB / MD / HTML 等，可多选',
    icon: 'upload',
    disabled: importingChapters.value,
    onSelect: () => { void triggerChapterImport() },
  },
])

async function triggerChapterImport() {
  if (importingChapters.value || !activeId.value) return
  if (!(await guardDirty())) return
  chapterImportInput.value?.click()
}

async function onChapterFilesPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  const targetSourceId = activeId.value
  if (!files.length || !targetSourceId || importingChapters.value) return
  importingChapters.value = true
  const imported: ImportedChapterResult[] = []
  const errors: string[] = []
  try {
    for (let i = 0; i < files.length; i++) {
      const file = files[i]
      chapterImportStatus.value = files.length > 1
        ? `正在导入 ${i + 1}/${files.length}…`
        : '正在导入文档…'
      try {
        imported.push(await importChapterFile(targetSourceId, file))
      } catch (e) {
        const msg = e instanceof Error ? e.message : '导入失败'
        errors.push(`${file.name}：${msg}`)
      }
    }
    if (imported.length) {
      authoring.value = null
      noteExpanded.value = false
      editorDirty.value = false
      exportPopover.invalidateFrameworks(targetSourceId)
      if (activeId.value === targetSourceId) {
        await library.load(targetSourceId, imported[0].pageId)
        centerStage.value?.scrollTo({ top: 0, behavior: 'auto' })
      }
      if (errors.length) {
        showToast(`已导入 ${imported.length} 篇章节，${errors.length} 篇失败（${errors[0]}）`, 'error')
      } else {
        showToast(`已导入 ${imported.length} 篇章节`, 'success')
      }
    } else if (errors.length) {
      showToast(errors[0], 'error')
    }
  } finally {
    importingChapters.value = false
    chapterImportStatus.value = ''
  }
}

async function onUploaded(sourceId: string) {
  await refreshSources()
  if (sourceId) activeId.value = sourceId
  showToast('已上传文件，正在生成章节…', 'success')
}

async function onUploadPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length) return
  try {
    const created = await uploadFiles(files, defaultUploadTarget)
    if (created[0]?.sourceId) await onUploaded(created[0].sourceId)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '上传文件失败', 'error')
  }
}

const exportPopover = useExportPopover({
  capabilities: convertCapabilities,
  exportContext: () => ({
    sourceId: activeId.value,
    pageId: selected.value?.id ?? null,
    chapterTitle: selected.value?.title || '',
    sourceName: activeSource.value?.name || activeId.value,
    pageCount: pages.value.length,
    activeVariant: activeVariant.value,
    chapterVariants: variantOptions.value,
  }),
  exportChapterMarkdown: exportCurrentChapter,
  exportSourceMarkdown: (framework?: string) => exportActiveSource('md', framework),
  exportSourceZip: () => exportActiveSource('zip'),
})

const fileDrop = useFileDropConvert({
  tasks,
  uploadFiles,
  onIngested: async (created: ImportTask[]) => {
    await refreshSources()
    if (created[0]?.sourceId) activeId.value = created[0].sourceId
  },
})

function hasFiles(event: DragEvent) {
  return !!event.dataTransfer && Array.from(event.dataTransfer.types).includes('Files')
}

function describeDrag(transfer: DataTransfer) {
  const items = Array.from(transfer.items || []).filter(item => item.kind === 'file')
  return { count: items.length || transfer.files?.length || 0, ext: extFromMime(items[0]?.type ?? '') }
}

/** Editable surfaces own their own drops (chapter editor, inputs) — the drop card must not hijack them. */
function overEditableSurface(event: DragEvent) {
  const target = event.target as HTMLElement | null
  if (!target || typeof target.closest !== 'function') return false
  return !!target.closest('[contenteditable="true"], input, textarea')
}

function onDragEnter(event: DragEvent) {
  if (!hasFiles(event) || event.defaultPrevented || fileDrop.busy.value) return
  event.preventDefault()
  if (overEditableSurface(event)) return
  if (fileDrop.phase.value === 'dragging') fileDrop.moveDrag(event.clientX, event.clientY)
  else fileDrop.beginDrag(describeDrag(event.dataTransfer!))
}

function onDragOver(event: DragEvent) {
  if (!hasFiles(event) || event.defaultPrevented || fileDrop.busy.value) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
  if (overEditableSurface(event)) {
    fileDrop.leaveDrag()
    return
  }
  if (fileDrop.phase.value === 'dragging') fileDrop.moveDrag(event.clientX, event.clientY)
  else fileDrop.beginDrag(describeDrag(event.dataTransfer!))
}

function onDragLeave(event: DragEvent) {
  if (event.relatedTarget === null) fileDrop.leaveDrag()
}

function onDrop(event: DragEvent) {
  if (!hasFiles(event)) return
  // A component already consumed the drop (e.g. the chapter editor) — stay out of the way.
  if (event.defaultPrevented || overEditableSurface(event)) {
    fileDrop.leaveDrag()
    return
  }
  event.preventDefault()
  fileDrop.dropFiles(Array.from(event.dataTransfer?.files ?? []), event.clientX, event.clientY)
}

function onExportShortcut(event: KeyboardEvent) {
  if (!showExportEntry.value) return
  if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== 'e') return
  const target = event.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable ||
    target.closest?.('[contenteditable="true"]'))) return
  if (document.querySelector('dialog[open]')) return
  event.preventDefault()
  exportPopover.togglePanel()
}

function attachDropListeners() {
  window.addEventListener('dragenter', onDragEnter)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('dragleave', onDragLeave)
  window.addEventListener('drop', onDrop)
}

function detachDropListeners() {
  window.removeEventListener('dragenter', onDragEnter)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('dragleave', onDragLeave)
  window.removeEventListener('drop', onDrop)
}

watch(convertEnabled, enabled => (enabled ? attachDropListeners() : detachDropListeners()), { immediate: true })
onMounted(() => window.addEventListener('keydown', onExportShortcut))
onBeforeUnmount(() => {
  detachDropListeners()
  window.removeEventListener('keydown', onExportShortcut)
})

async function onBackupRestored() {
  exportPopover.invalidateFrameworks()
  await refreshSources()
  await library.load(activeId.value, selected.value?.id)
  void noteStore.loadRemote(selected.value)
  void loadSourceStates(activeId.value)
  retryState()
}

function handleAnnotate(payload: { passage: Passage; existing?: SelectionNote }) {
  annotationDraft.value = {
    key: ++annotationSerial,
    passage: payload.passage,
    note: payload.existing,
  }
  if (isMobile()) {
    rightOpen.value = false
  } else if (rightOpen.value) {
    companionTab.value = 'annotations'
  }
}

function handleOpenNote(note: SelectionNote, scrollToArticle = false, forceEdit = false) {
  annotationDraft.value = {
    key: ++annotationSerial,
    passage: null,
    note,
    edit: forceEdit,
  }
  if (isMobile()) {
    rightOpen.value = false
  } else if (rightOpen.value) {
    companionTab.value = 'annotations'
  }
  if (scrollToArticle) {
    void nextTick(() => readerRef.value?.scrollToNote(note))
  }
}

async function handleSelectCompanionNote(note: SelectionNote, forceEdit = false) {
  if (selected.value?.id !== note.pageId) {
    const target = pages.value.find(p => p.id === note.pageId)
    if (!target) {
      showToast('未找到对应章节', 'error')
      return
    }
    pendingJumpNote.value = { note, edit: forceEdit }
    await choosePage(target)
    return
  }
  handleOpenNote(note, true, forceEdit)
}

function handleLocateNote(note: SelectionNote) {
  void nextTick(() => readerRef.value?.scrollToNote(note))
}

async function handleQuickHighlight(payload: {
  passage: Passage
  existing?: SelectionNote
  color: NoteColor
  style: NoteStyle
  cloze?: boolean
}) {
  if (!selected.value) return
  try {
    await noteStore.save(selected.value, payload.passage, payload.existing?.content ?? '', payload.existing, {
      color: payload.color,
      style: payload.style,
      ...(payload.cloze !== undefined ? { cloze: payload.cloze } : {}),
    })
    showToast(
      payload.cloze === true
        ? '已设为挖空自测'
        : payload.cloze === false
          ? '已取消挖空自测'
          : payload.existing
            ? '已更新标注样式'
            : '已添加高亮标注',
      'success',
    )
  } catch (e) {
    showToast(e instanceof Error ? e.message : '标注保存失败', 'error')
  }
}

async function handleUpdateNote(payload: {
  note: SelectionNote
  patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze'>>
}) {
  try {
    const updated = await noteStore.updateMeta(payload.note, payload.patch)
    if (annotationDraft.value?.note?.id === updated.id) {
      annotationDraft.value = { ...annotationDraft.value, note: updated }
    }
    if (payload.patch.cloze !== undefined) {
      showToast(payload.patch.cloze ? '已设为挖空自测' : '已取消挖空自测', 'success')
    }
  } catch (e) {
    showToast(e instanceof Error ? e.message : '标注更新失败', 'error')
  }
}

async function handleClearNotes(targets: SelectionNote[]) {
  if (!targets.length) return
  const unique = Array.from(new Map(targets.map(n => [n.id, n])).values())
  const withContent = unique.filter(n => n.content.trim().length > 0)
  if (withContent.length > 0) {
    const ok = await confirm({
      title: unique.length > 1 ? `清除 ${unique.length} 条标记？` : '删除含便利贴正文的标记？',
      message:
        unique.length > 1
          ? `选中的 ${unique.length} 条标记中包含 ${withContent.length} 条带手写内容的便利贴，清除后便利贴正文将一并删除且不可恢复。`
          : '该标记包含手写便利贴正文，清除后便利贴内容将一并删除且不可恢复。',
      confirmText: unique.length > 1 ? '全部删除' : '确认删除',
      danger: true,
    })
    if (!ok) return
  }
  try {
    for (const note of unique) {
      await noteStore.remove(note.id)
      if (annotationDraft.value?.note?.id === note.id) annotationDraft.value = null
    }
    showToast(
      unique.length > 1
        ? `已清除 ${unique.length} 条标记`
        : withContent.length > 0
          ? '便利贴已删除'
          : '已清除 1 条标记',
      'info',
    )
  } catch (e) {
    showToast(e instanceof Error ? e.message : '清除标记失败', 'error')
  }
}

async function handleDeleteNote(note: SelectionNote) {
  await handleClearNotes([note])
}

function handleQuoteToNote(markdown: string) {
  if (!selected.value) return
  const quoted = formatBlockquote(markdown)
  if (!quoted) return
  const prev = (pageState.value?.note || '').trimEnd()
  const next = prev ? `${prev}\n\n${quoted}\n` : `${quoted}\n`
  updateState({ note: next })
  showToast('已引用到本章学习笔记', 'success', {
    label: '打开笔记',
    onClick: () => {
      rightOpen.value = true
      companionTab.value = 'note'
    },
  })
}

function handleAppendToNote(markdown: string) {
  if (!selected.value) return
  const text = markdown.trim()
  if (!text) return
  const prev = (pageState.value?.note || '').trimEnd()
  const next = prev ? `${prev}\n${text}\n` : `${text}\n`
  updateState({ note: next })
  showToast('已记入本章学习笔记', 'success', {
    label: '打开笔记',
    onClick: () => {
      rightOpen.value = true
      companionTab.value = 'note'
    },
  })
}

async function saveSelection(
  passage: Passage | null,
  content: string,
  existing?: SelectionNote,
  options?: NoteSaveOptions,
) {
  if (!selected.value) return
  await noteStore.save(selected.value, passage, content, existing, options)
  if (content.trim() && annotationKind.value === 'highlight') {
    annotationKind.value = 'sticky'
  }
  showToast(content.trim() ? '便利贴已保存' : '标注已保存', 'success')
}

async function removeSelection(id: string) {
  await noteStore.remove(id)
  if (annotationDraft.value?.note?.id === id) annotationDraft.value = null
  showToast('便利贴已删除', 'info')
}

function jumpHeading(id: string) {
  activeHeadingId.value = id
  if (isMobile()) rightOpen.value = false
  readerRef.value?.scrollToHeading(id)
}

function jumpEditorOutline(item: OutlineItem) {
  activeEditorHeadingId.value = item.id
  if (isMobile()) leftOpen.value = false
  chapterEditorRef.value?.jumpToOutline(item)
}

function onCenterScroll() {
  if (!centerStage.value) return
  const containerTop = centerStage.value.getBoundingClientRect().top
  if (authoring.value) {
    if (!editorOutline.value.length) return
    const editable = centerStage.value.querySelector('.editable-body')
    if (!editable) return
    const headings = Array.from(editable.querySelectorAll('h2, h3, h4')).filter(
      el => !el.closest('[hidden], .fw-hidden-slot'),
    )
    let current = editorOutline.value[0]?.id || ''
    for (let idx = 0; idx < headings.length && idx < editorOutline.value.length; idx++) {
      if (headings[idx].getBoundingClientRect().top - containerTop <= 140) {
        current = editorOutline.value[idx].id
      }
    }
    activeEditorHeadingId.value = current
    return
  }
  if (!tocItems.value.length) return
  let current = tocItems.value[0].id
  for (const item of tocItems.value) {
    const el = centerStage.value.querySelector('#' + CSS.escape(item.id))
    if (el && el.getBoundingClientRect().top - containerTop <= 96) {
      current = item.id
    }
  }
  activeHeadingId.value = current
}

function closeDrawers() {
  if (isMobile()) leftOpen.value = false
  if (isMedium()) rightOpen.value = false
}

onMounted(() => {
  void library.load(activeId.value)
  void refreshSources().catch(() => {
    monitorError.value = '资料源同步失败，请检查本地服务。'
  })
  void fetchFormats()
    .then(capabilities => { convertCapabilities.value = capabilities })
    .catch(() => { convertCapabilities.value = emptyCapabilities() })
})

watch(activeId, id => {
  query.value = ''
  catalogFilter.value = 'all'
  tocItems.value = []
  activeVariant.value = ''
  variantOptions.value = []
  noteVariants.value = {}
  annotationScope.value = 'page'
  annotationKindPinned.value = false
  annotationColor.value = ''
  annotationTag.value = ''
  annotationQuery.value = ''
  filterCurrentVariant.value = false
  annotationDraft.value = null
  pendingJumpNote.value = null
  void library.load(id)
})
watch(selected, page => {
  annotationDraft.value = null
  annotationKindPinned.value = false
  if (annotationScope.value === 'page') {
    annotationQuery.value = ''
  }
  filterCurrentVariant.value = false
  tocItems.value = []
  activeHeadingId.value = ''
  activeVariant.value = ''
  variantOptions.value = []
  noteVariants.value = {}
  void noteStore.loadRemote(page)
})
watch([reading, localHtml], ([isReading]) => {
  if (isReading || !pendingJumpNote.value) return
  const { note: target, edit } = pendingJumpNote.value
  if (selected.value?.id !== target.pageId) return
  pendingJumpNote.value = null
  void nextTick(() => {
    window.setTimeout(() => {
      readerRef.value?.scrollToNote(target)
      if (edit || target.content.trim()) {
        handleOpenNote(target, true, edit)
      }
    }, 60)
  })
})
watch(tasks, (next, previous) => {
  const previousById = new Map(previous.map(task => [task.id, task]))
  for (const task of next) {
    if (task.status === 'waiting_login' && previousById.get(task.id)?.status !== 'waiting_login') {
      const name = configuredSources.value.find(s => s.id === task.sourceId)?.name
      showToast((name ? name + ' · ' : '') + task.message, 'info')
    }
  }
  const currentActive = currentTask.value
  if (!currentActive) return
  const prevActive = previousById.get(currentActive.id)
  const update = catalogUpdate(currentActive, prevActive)
  if (update === 'reload' && (prevActive || (!loading.value && !selected.value))) {
    exportPopover.invalidateFrameworks(activeId.value)
    void library.load(activeId.value, selected.value?.id)
  } else if (update === 'refresh' && !activeSource.value?.imported) {
    void library.refreshCatalog(activeId.value)
  }
})
</script>
<template>
  <div
    class="reading-app"
    :data-theme="theme"
    :data-size="textSize"
    :data-measure="measure"
    :data-font="fontFamily"
    :data-code-font="codeFont"
    :data-leading="lineHeight"
    :data-code-wrap="codeWrap ? 'true' : 'false'"
  >
    <TopBar
      v-model:theme="theme"
      v-model:size="textSize"
      v-model:measure="measure"
      v-model:font-family="fontFamily"
      v-model:code-font="codeFont"
      v-model:line-height="lineHeight"
      v-model:code-wrap="codeWrap"
      v-model:focus-mode="focusReading"
      v-model:object-annotate="objectAnnotate"
      v-model:dictionary="dictionary"
      :source-name="activeSource?.name || ''"
      :chapter-title="selected?.title || ''"
      :can-edit="!!selected && !loading && !reading && !error"
      :editing="!!authoring"
      :left-open="leftOpen"
      :right-open="rightOpen"
      :has-running-import="hasRunningImport"
      :show-export="showExportEntry"
      :export-controller="exportPopover"
      @toggle-left="leftOpen = !leftOpen"
      @toggle-right="rightOpen = !rightOpen"
      @edit="openEditChapter()"
      @cancel-edit="guardDirty().then(ok => { if (ok) { authoring = null; editorDirty = false } })"
      @open-manager="openManager('sources')"
      @reset-appearance="handleResetAppearance"
    />

    <div class="workbench" :class="{ 'left-open': leftOpen, 'right-open': rightOpen }">
      <div
        class="drawer-backdrop"
        :class="{ active: leftOpen || rightOpen }"
        @click="closeDrawers"
      />

      <!-- Left Navigation Rail (Auto-switches to Live Editor Outline when authoring) -->
      <aside v-show="leftOpen" id="chapter-nav" class="catalog-rail" :aria-label="authoring ? '编辑大纲与目录' : '章节导航'">
        <div v-if="authoring" class="editor-rail-tabs" role="tablist" aria-label="编辑侧栏切换">
          <div class="segmented" style="grid-template-columns: repeat(2, 1fr); width: 100%">
            <button
              type="button"
              role="tab"
              :class="{ active: editorRailTab === 'outline' }"
              :aria-selected="editorRailTab === 'outline'"
              @click="editorRailTab = 'outline'"
            >
              本文大纲
              <span v-if="editorOutline.length" class="tab-badge" style="margin-left: 4px">{{ editorOutline.length }}</span>
            </button>
            <button
              type="button"
              role="tab"
              :class="{ active: editorRailTab === 'catalog' }"
              :aria-selected="editorRailTab === 'catalog'"
              @click="editorRailTab = 'catalog'"
            >
              全部目录
            </button>
          </div>
        </div>

        <Transition name="stage-fade" mode="out-in">
          <div v-if="authoring && editorRailTab === 'outline'" key="editor-outline" class="editor-outline-pane">
            <div class="editor-outline-head">
              <span class="editor-outline-caption">{{ authoring.mode === 'edit' ? (selected?.title || '当前章节') : '新章节草稿' }}</span>
              <span class="editor-outline-count">{{ editorOutline.length }} 个小节</span>
            </div>
            <div class="editor-outline-scroll">
              <OutlineList
                :items="editorOutline"
                :active-id="activeEditorHeadingId"
                searchable
                empty-text="输入 ## 或点击上方 H2 / H3 按钮，本文大纲会实时同步生成。"
                @select="jumpEditorOutline"
              />
            </div>
          </div>

          <div v-else key="book-catalog" class="catalog-pane-inner">
            <div class="rail-top">
              <SourceSwitcher
                :sources="configuredSources"
                :groups="sourceGroups"
                :active-id="activeId"
                @select="switchSource"
                @manage="openManager('sources')"
              />
              <div class="rail-search-row">
                <div class="search-box">
                  <AppIcon name="search" :size="13" />
                  <input v-model="query" type="search" aria-label="搜索章节" placeholder="搜索章节…" />
                </div>
                <AppActionMenu
                  :items="chapterAddMenuItems"
                  icon="plus"
                  variant="primary"
                  size="sm"
                  align="left"
                  :menu-width="244"
                  aria-label="新增章节"
                  title="新增章节或导入本地文档"
                  :disabled="!activeId || loading || importingChapters"
                />
              </div>
              <div class="rail-filter-pills" role="group" aria-label="章节状态筛选">
                <button
                  type="button"
                  class="rail-filter-pill"
                  :class="{ active: catalogFilter === 'all' }"
                  :aria-pressed="catalogFilter === 'all'"
                  @click="catalogFilter = 'all'"
                >
                  全部
                </button>
                <button
                  type="button"
                  class="rail-filter-pill"
                  :class="{ active: catalogFilter === 'bookmarked' }"
                  :aria-pressed="catalogFilter === 'bookmarked'"
                  @click="catalogFilter = 'bookmarked'"
                >
                  <AppIcon name="bookmark" :size="11" />
                  <span>书签</span>
                  <span v-if="bookmarkedCount" class="rail-filter-count">{{ bookmarkedCount }}</span>
                </button>
                <button
                  type="button"
                  class="rail-filter-pill"
                  :class="{ active: catalogFilter === 'review' }"
                  :aria-pressed="catalogFilter === 'review'"
                  @click="catalogFilter = 'review'"
                >
                  <AppIcon name="flag" :size="11" />
                  <span>待复习</span>
                  <span v-if="reviewCount" class="rail-filter-count">{{ reviewCount }}</span>
                </button>
              </div>
              <div class="rail-meta">
                <span v-if="importingChapters" class="chapter-import-status" role="status">{{ chapterImportStatus || '正在导入文档…' }}</span>
                <span v-else>{{ catalogPages.length }} 个条目</span>
                <button
                  v-if="chapterTrash.length"
                  type="button"
                  class="btn-ghost btn-sm"
                  style="padding: 1px 5px; font-size: 11px"
                  @click="openManager('trash')"
                >
                  回收站 ({{ chapterTrash.length }})
                </button>
              </div>
            </div>

            <PageTree
              :searching="!!query.trim() || catalogFilter !== 'all'"
              :filter-mode="catalogFilter"
              :bookmarked-ids="bookmarkedIds"
              :review-ids="reviewIds"
              :pages="catalogPages"
              :selected="selected"
              :loading="loading"
              :error="error"
              @select="choosePage"
              @add-child="openCreateChapter"
              @edit="openEditChapter"
              @remove="deleteChapter"
            />
          </div>
        </Transition>

        <footer class="rail-footer">
          <button type="button" class="rail-footer-btn" @click="openManager('sources')">
            <AppIcon name="database" :size="14" />
            <span>资料管理</span>
            <span v-if="hasRunningImport" class="live-dot" style="margin-left: auto" />
          </button>
        </footer>
      </aside>

      <!-- Center Stage: Authoring OR Reading -->
      <main ref="centerStage" class="center-stage" @scroll.passive="onCenterScroll">
        <Transition name="stage-fade" mode="out-in" @after-enter="library.onReaderEntered">
          <ChapterEditor
            v-if="authoring && activeId"
            ref="chapterEditorRef"
            :key="'edit-' + (authoring.mode === 'edit' ? selected?.id : 'new') + '-' + (authoring.anchorPage?.id || '')"
            :source-id="activeId"
            :page="selected"
            :pages="pages"
            :html="localHtml"
            :anchor-page="authoring.anchorPage"
            :mode="authoring.mode"
            @saved="onChapterSaved"
            @cancel="authoring = null; editorDirty = false"
            @dirty-change="editorDirty = $event"
            @outline-change="editorOutline = $event; if (!activeEditorHeadingId && $event.length) activeEditorHeadingId = $event[0].id"
          />
          <div v-else :key="'read-' + activeId + '/' + selected?.id">
            <ReaderPane
              ref="readerRef"
              :source="activeSource"
              :importing="!!activeId && isBusy(activeId)"
              :task="currentTask"
              :import-error="importError || (hasRunningImport ? monitorError : '')"
              :page="selected"
              :pages="pages"
              :html="localHtml"
              :loading="loading"
              :reading="reading"
              :progress="pageState?.progress || 0"
              :bookmarked="!!pageState?.bookmarked"
              :review-flag="!!pageState?.review_flag"
              :notes="pageNotes"
              :active-note-id="annotationDraft?.note?.id ?? null"
              :object-annotate="objectAnnotate"
              :dictionary="dictionary"
              :importing-chapter="importingChapters"
              :chapter-import-status="chapterImportStatus"
              :follow-link="library.followLink"
              @snapshot-ready="library.snapshotReady"
              @annotate="handleAnnotate"
              @quick-highlight="handleQuickHighlight"
              @update-note="handleUpdateNote"
              @delete-note="handleDeleteNote"
              @clear-notes="handleClearNotes"
              @quote-to-note="handleQuoteToNote"
              @append-to-note="handleAppendToNote"
              @open-note="handleOpenNote($event, false)"
              @toc-change="tocItems = $event"
              @variant-change="onVariantChange"
              @select-page="choosePage"
              @toggle-bookmark="toggleBookmark"
              @toggle-review="toggleReviewFlag"
              @mark-done="updateState({ progress: 100 }); showToast('已标记为完成学习', 'success')"
              @new-chapter="openCreateChapter()"
              @import-chapter="triggerChapterImport()"
              @start-import="activeId && runImport(activeId)"
              @reupload="uploadInput?.click()"
              @retry-import="retryTask"
              @cancel-import="cancelImport(activeId)"
              @confirm-login="confirmImportLogin($event)"
              @skip-page="skipImportPage($event)"
              @show-tasks="openManager('tasks')"
            />
          </div>
        </Transition>
      </main>

      <!-- Right Study Companion -->
      <CompanionPanel
        v-show="rightOpen"
        v-model:active-tab="companionTab"
        v-model:annotation-scope="annotationScope"
        :annotation-kind="annotationKind"
        v-model:annotation-color="annotationColor"
        v-model:annotation-tag="annotationTag"
        v-model:annotation-query="annotationQuery"
        v-model:filter-current-variant="filterCurrentVariant"
        :page="selected"
        :toc="tocItems"
        :active-heading-id="activeHeadingId"
        :state="pageState"
        :state-error="stateError || ''"
        :notes="scopedNotes"
        :filtered-notes="filteredScopedNotes"
        :sticky-count="stickyCount"
        :highlight-count="highlightCount"
        :active-note-id="annotationDraft?.note?.id ?? null"
        :active-variant="activeVariant"
        :variant-options="variantOptions"
        :note-variants="noteVariants"
        :note-expanded="noteExpanded"
        @update:annotation-kind="handleUpdateAnnotationKind"
        @jump-heading="jumpHeading"
        @progress="updateState({ progress: $event })"
        @note="updateState({ note: $event })"
        @toggle-note-expand="noteExpanded = !noteExpanded"
        @retry-state="retryState"
        @download-notes="noteStore.download(filteredScopedNotes, annotationScope === 'source' ? (activeSource?.name || selected?.title) : selected?.title)"
        @select-note="handleSelectCompanionNote($event, false)"
        @annotate-note="handleSelectCompanionNote($event, true)"
        @delete-note="handleDeleteNote"
      />
    </div>

    <StickyNoteSheet
      :draft="annotationDraft"
      :notes="filteredScopedNotes"
      :note-variants="noteVariants"
      :save-selection="saveSelection"
      :remove-selection="removeSelection"
      :update-selection-meta="(note, patch) => handleUpdateNote({ note, patch })"
      @close="annotationDraft = null"
      @navigate="handleOpenNote($event, true)"
      @locate="handleLocateNote"
    />

    <PageNoteEditor
      v-if="pageNoteLoaded && selected"
      :open="noteExpanded"
      :chapter-key="activeId + '/' + selected.id"
      :chapter-title="selected.title"
      :model-value="pageState?.note || ''"
      :error="stateError || ''"
      :saving="stateSaving"
      @update:model-value="updateState({ note: $event })"
      @collapse="noteExpanded = false"
      @retry="retryState"
    />

    <LibraryManagerDialog
      ref="managerRef"
      :sources="configuredSources"
      :groups="sourceGroups"
      :source-trash="sourceTrash"
      :chapter-trash="chapterTrash"
      :tasks="tasks"
      :metrics="metrics"
      :diagnostics="diagnostics"
      :active-id="activeId"
      :is-busy="isBusy"
      :error="importError || monitorError || diagnosticsError"
      :save-source="saveSource"
      :create-group="createGroup"
      :rename-group="renameGroup"
      :delete-group="deleteGroup"
      :toggle-pin-source="togglePinSource"
      :move-source-to-group="moveSourceToGroup"
      :convert-sources="convertSources"
      :upload-files="uploadFiles"
      :clearing-tasks="clearingTasks"
      :clearing-diagnostics="clearingDiagnostics"
      @select="switchSource"
      @remove-source="removeSource($event)"
      @restore-source="restoreSource($event)"
      @purge-source="handlePurgeSource($event)"
      @restore-chapter="restoreChapter($event)"
      @purge-chapter="handlePurgeChapter($event)"
      @empty-trash="handleEmptyTrash"
      @import-source="runImport($event)"
      @cancel-import="cancelImport($event)"
      @retry-task="retryTask($event)"
      @confirm-login="confirmImportLogin($event)"
      @skip-page="skipImportPage($event)"
      @remove-task="removeTask($event)"
      @clear-tasks="handleClearTasks"
      @clear-diagnostics="handleClearDiagnostics"
      @diagnostics-visible="onDiagnosticsVisible"
      @restored="onBackupRestored"
      @uploaded="onUploaded"
    />

    <input
      v-if="convertEnabled"
      ref="uploadInput"
      type="file"
      multiple
      :accept="uploadAccept"
      style="display: none"
      aria-hidden="true"
      tabindex="-1"
      @change="onUploadPicked"
    />

    <input
      ref="chapterImportInput"
      type="file"
      multiple
      :accept="chapterImportAccept"
      style="display: none"
      aria-label="导入本地文档为章节"
      aria-hidden="true"
      tabindex="-1"
      @change="onChapterFilesPicked"
    />

    <ConfirmDialog />
    <FileDropCard :controller="fileDrop" />
    <ImageLightbox />
    <ToastStack />
  </div>
</template>
