<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { TooltipProvider } from 'reka-ui'
import type { ContentPage, ImportTask, NoteColor, NoteStyle, SelectionNote } from './types/library'
import type { AnchorStatus, Passage } from './lib/selectionAnchor'
import {
  captureReaderAnchor,
  computeScrollRatio,
  getScrollMetrics,
  resolveAnchorScrollTop,
  setScrollTop,
  stabilizeScrollAnchor,
  type ViewportAnchor,
} from './lib/viewportAnchor'
import { clearReadingPosition, getReadingPosition, saveReadingPosition } from './lib/readingPosition'
import { clearVideoProgressByPage, clearVideoProgressBySource } from './lib/videoProgress'
import { dispatchVideoSeek } from './lib/videoStudy'
import { formatBlockquote } from './lib/selectionMarkdown'
import { useChapterOrder } from './composables/useChapterOrder'
import { buildTreeRows, chapterIndex, type TocItem } from './lib/chapterTree'
import { api } from './lib/request'
import {
  importLocalFile,
  isLocalBackend,
  readLocalContentText,
  SUPPORTED_LOCAL_IMPORT_ACCEPT,
  SUPPORTED_LOCAL_REUPLOAD_ACCEPT,
  SUPPORTED_LOCAL_REUPLOAD_EXTENSIONS,
} from './lib/backend'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { App as CapacitorApp } from '@capacitor/app'
import { StatusBar, Style as StatusBarStyle } from '@capacitor/status-bar'
import { clearDiagnostics as clearDiagnosticsApi } from './lib/importApi'
import { catalogUpdate } from './lib/importStatus'
import { isUploadSource } from './lib/sourceKinds'
import { chapterUrl, fetchCatalog } from './lib/catalog'
import { buildDrawioFigureHtml, buildDrawioMarkdownSnippet, fetchDrawioText, type SavedDiagramResult } from './lib/drawioApi'
import { enqueueSilentDrawioRender } from './lib/drawioSilentRender'
import type { DrawioEditRequest } from './lib/snapshotDrawio'
import DrawioEditorModal from './components/DrawioEditorModal.vue'
import { purgeChapter as purgeChapterApi } from './lib/sourceStorage'
import { downloadExport, exportChapterUrl, exportSourceUrl } from './lib/exportDownload'
import { fetchFormats, importChapterFile, type ImportedChapterResult } from './lib/convertApi'
import { acceptFromSources, defaultUploadTarget, emptyCapabilities, extFromMime, formatSourceHint, type ConvertCapabilities } from './lib/convertFormats'
import { useExportPopover } from './composables/useExportPopover'
import { useFileDropConvert } from './composables/useFileDropConvert'
import { useImportMonitor } from './composables/useImportMonitor'
import { useLibrary } from './composables/useLibrary'
import { useSources } from './composables/useSources'
import { useSelectionNotes, type NoteSaveOptions } from './composables/useSelectionNotes'
import { useReadingState } from './composables/useReadingState'
import { useTheme, DARK_THEME_MODES, THEME_BG_COLORS, type ThemeMode } from './composables/useTheme'
import { THEME_MANIFEST } from './lib/themeManifest'
import { useBottomSheetDrag } from './composables/useBottomSheetDrag'
import { playUiSound } from './lib/uiSound'
import { useConfirm } from './composables/useConfirm'
import { useToast } from './composables/useToast'
import { useStoragePaths } from './composables/useStoragePaths'
import type { SearchHit } from './lib/searchApi'
import TopBar from './components/TopBar.vue'
import MobileBottomNav from './components/MobileBottomNav.vue'
import CommandPalette, { type PaletteCommand } from './components/CommandPalette.vue'
import SourceSwitcher from './components/SourceSwitcher.vue'
import PageTree from './components/PageTree.vue'
import ReaderPane from './components/ReaderPane.vue'
import CompanionPanel, { type AnnotationKind, type AnnotationScope, type CompanionTab } from './components/CompanionPanel.vue'
import StickyNoteSheet, { type StickyNoteDraft } from './components/StickyNoteSheet.vue'
import LibraryManagerDialog, { type ManagerTab } from './components/LibraryManagerDialog.vue'
import ReviewCenterDialog, { type ReviewTab } from './components/ReviewCenterDialog.vue'
import ChapterHistoryDialog from './components/ChapterHistoryDialog.vue'
import { fetchReviewSummary } from './lib/reviewApi'
import ConfirmDialog from './components/ConfirmDialog.vue'
import LockConflictModal from './components/LockConflictModal.vue'
import FileDropCard from './components/FileDropCard.vue'
import {
  getDesktopBackendConfig,
  resolveDesktopLockConflict,
  subscribeDesktopConfig,
  type LockConflictInfo,
} from './lib/desktopBridge'
import ImageLightbox from './components/ImageLightbox.vue'
import ToastStack from './components/ToastStack.vue'
import AppIcon from './components/AppIcon.vue'
import AppActionMenu, { type ActionMenuItem } from './components/AppActionMenu.vue'
import OutlineList, { type OutlineItem } from './components/OutlineList.vue'
import HomeShelfView from './components/HomeShelfView.vue'

const ChapterEditor = defineAsyncComponent(() => import('./components/ChapterEditor.vue'))
const PageNoteEditor = defineAsyncComponent(() => import('./components/PageNoteEditor.vue'))

const { theme, materialFamily, textSize, measure, fontFamily, codeFont, lineHeight, codeWrap, objectAnnotate, dictionary, soundEnabled, soundVolume, startupView, resetAppearance } = useTheme()
const viewMode = ref<'home' | 'reader'>(startupView.value)
const { confirm } = useConfirm()
const { showToast } = useToast()
const { showExportSuccessToast } = useStoragePaths()
const localMode = isLocalBackend()
const desktopLockConflict = ref<LockConflictInfo | null>(getDesktopBackendConfig()?.lockConflict ?? null)
const lockConflictModalRef = ref<InstanceType<typeof LockConflictModal> | null>(null)
const unsubscribeDesktopConfig = subscribeDesktopConfig(cfg => {
  desktopLockConflict.value = cfg?.lockConflict ?? null
})
onBeforeUnmount(() => {
  unsubscribeDesktopConfig()
})

async function handleLockConflictAction(action: 'quit' | 'readonly' | 'force') {
  try {
    const updated = await resolveDesktopLockConflict(action)
    if (action === 'quit') return
    if (updated?.ready) {
      desktopLockConflict.value = null
      showToast(
        action === 'readonly' ? '已进入只读浏览模式' : '已强制接管资料目录',
        action === 'readonly' ? 'info' : 'success',
      )
      await refreshSources()
    } else {
      lockConflictModalRef.value?.resetBusy(updated?.error || '未能完成切换，请重试')
    }
  } catch (err) {
    lockConflictModalRef.value?.resetBusy(err instanceof Error ? err.message : '操作失败')
  }
}
const zipImportInput = ref<HTMLInputElement>()
const importingZip = ref(false)

function triggerOfflineZipImport() {
  if (importingZip.value) return
  zipImportInput.value?.click()
}

async function onOfflineZipPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  importingZip.value = true
  try {
    const summary = await importLocalFile(file)
    await refreshSources()
    if (summary.format === 'zip') reloadOrder()
    if (summary.sourceId) {
      activeId.value = summary.sourceId
      await library.load(summary.sourceId, summary.firstPageId ?? undefined)
    }
    await refreshReviewDueCount()
    showToast(
      `已导入「${summary.sourceName}」：${summary.pagesImported} 篇章节${summary.assetsImported ? `，${summary.assetsImported} 个媒体资源` : ''}`,
      'success',
    )
  } catch (err) {
    showToast(err instanceof Error ? err.message : '导入本地文件失败', 'error')
  } finally {
    importingZip.value = false
  }
}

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
  fallbackQuality: fallbackImportQuality,
  refreshTasks,
  refreshSources,
} = useSources()

const { pages, trash: chapterTrash, reading, filtered, selected, localHtml, query, loading, catalogError, snapshotError } = library
const pageNotes = computed(() => noteStore.forPage(selected.value))
const sourceNotes = computed(() => noteStore.forSource(activeId.value))
const {
  state: pageState,
  bookmarkedIds,
  reviewIds,
  progressByPageId,
  error: stateError,
  saving: stateSaving,
  update: updateState,
  retry: retryState,
  loadSourceStates,
  resetLocalCache: resetReadingStateCache,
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

const { descending, ready: orderReady, toggle: toggleOrder, reload: reloadOrder } = useChapterOrder(activeId, message => showToast(message, 'error'))
const catalogIndex = computed(() => chapterIndex(buildTreeRows(catalogPages.value, new Set(), true)))
const neighbors = computed(() => {
  const index = catalogIndex.value
  const desc = descending.value
  const i = index.position(selected.value?.id ?? '', desc)
  return {
    prev: i > 0 ? index.at(i - 1, desc).page : null,
    next: i >= 0 && i + 1 < index.length ? index.at(i + 1, desc).page : null,
  }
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
  window.setTimeout(() => { void refreshReviewDueCount() }, 280)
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
const isMobile = () => window.matchMedia('(max-width: 768px)').matches
const isMedium = () => window.matchMedia('(max-width: 1080px)').matches

const leftOpen = ref(isMobile() ? false : readBool('learning-library:left-open', true))
const rightOpen = ref(isMedium() ? false : readBool('learning-library:right-open', true))
watch(leftOpen, v => { if (!isMobile() && !isFocusEditing.value) localStorage.setItem('learning-library:left-open', String(v)) })
watch(rightOpen, v => { if (!isMedium() && !isFocusEditing.value) localStorage.setItem('learning-library:right-open', String(v)) })

const topBarRef = ref<InstanceType<typeof TopBar>>()
const settingsSheetOpen = ref(false)
const mobileHeaderHidden = ref(false)
let lastMobileScrollY = 0

function updateMobileHeaderOnScroll(currentY: number) {
  if (!isMobile()) {
    mobileHeaderHidden.value = false
    lastMobileScrollY = 0
    return
  }
  if (leftOpen.value || rightOpen.value || authoring.value || paletteOpen.value || settingsSheetOpen.value) {
    mobileHeaderHidden.value = false
    lastMobileScrollY = currentY
    return
  }
  const delta = currentY - lastMobileScrollY
  if (currentY <= 36) {
    mobileHeaderHidden.value = false
  } else if (delta > 10 && currentY > 72) {
    mobileHeaderHidden.value = true
  } else if (delta < -8) {
    mobileHeaderHidden.value = false
  }
  lastMobileScrollY = currentY
}

function onWindowScroll() {
  if (!isMobile()) return
  updateMobileHeaderOnScroll(window.scrollY || document.documentElement.scrollTop || 0)
  scheduleScrollProgressSync()
}

const readingScrollProgress = ref(0)
let scrollProgressRaf = 0

function syncReadingScrollProgress() {
  scrollProgressRaf = 0
  if (authoring.value || !selected.value || reading.value || loading.value) {
    readingScrollProgress.value = 0
    return
  }
  const ratio = computeScrollRatio(centerStage.value)
  readingScrollProgress.value = Math.round(ratio * 1000) / 10
}

function scheduleScrollProgressSync() {
  if (scrollProgressRaf) return
  scrollProgressRaf = window.requestAnimationFrame(syncReadingScrollProgress)
}

function handleQuickSetProgress(value: number) {
  if (!selected.value) return
  updateState({ progress: value })
  playUiSound(value >= 100 ? 'chime' : 'snap')
  showToast(`学习进度已更新为 ${value}%`, 'info')
}

function openCompanionPlan() {
  rightOpen.value = true
  companionTab.value = 'note'
}

async function handleMarkDone() {
  if (!selected.value) return
  const currentPlan = Array.isArray(pageState.value?.plan) ? pageState.value.plan : []
  if (currentPlan.length > 0) {
    const undoneCount = currentPlan.filter(item => !item.done).length
    if (undoneCount > 0) {
      const ok = await confirm({
        title: '将全部学习计划标记为完成？',
        message: `当前章节还有 ${undoneCount} / ${currentPlan.length} 项学习计划未完成。确认后将全部标记为已完成，本章进度达成 100%。`,
        confirmText: '全部标记完成',
      })
      if (!ok) return
      const nowIso = new Date().toISOString()
      const nextPlan = currentPlan.map(item => ({
        ...item,
        done: true,
        completedAt: item.completedAt || nowIso,
      }))
      updateState({ plan: nextPlan })
      playUiSound('chime')
      showToast(`已完成全部 ${currentPlan.length} 项学习计划（100%）`, 'success')
      return
    }
    const ok = await confirm({
      title: '取消「已完成学习」标记？',
      message: `当前章节的全部 ${currentPlan.length} 项学习计划均已完成。是否将所有计划项重置为未完成？`,
      confirmText: '重置为未完成',
      danger: true,
    })
    if (!ok) return
    const nextPlan = currentPlan.map(item => ({
      ...item,
      done: false,
      completedAt: null,
    }))
    updateState({ plan: nextPlan })
    playUiSound('tap')
    showToast('已重置本章学习计划进度', 'info')
    return
  }

  const currentProgress = pageState.value?.progress ?? 0
  if (currentProgress >= 100) {
    updateState({ progress: 0 })
    playUiSound('tap')
    showToast('已取消完成学习标记', 'info')
    return
  }
  updateState({ progress: 100 })
  playUiSound('chime')
  showToast('已标记为完成学习', 'success')
}

const {
  sheetDragStyle: catalogDragStyle,
  onHandlePointerDown: onCatalogSheetDrag,
} = useBottomSheetDrag({
  onClose: () => { leftOpen.value = false },
})

watch([leftOpen, rightOpen, settingsSheetOpen], ([l, r, s]) => {
  if (l || r || s) mobileHeaderHidden.value = false
})

const centerStage = ref<HTMLElement>()
const readerRef = ref<InstanceType<typeof ReaderPane>>()
const chapterEditorRef = ref<InstanceType<typeof ChapterEditor>>()
const managerRef = ref<InstanceType<typeof LibraryManagerDialog>>()
const reviewDialogRef = ref<InstanceType<typeof ReviewCenterDialog>>()
const historyDialogRef = ref<InstanceType<typeof ChapterHistoryDialog>>()
const reviewDueCount = ref(0)

async function refreshReviewDueCount() {
  try {
    const s = await fetchReviewSummary()
    reviewDueCount.value = s.dueTotal
  } catch {
    /* keep previous badge count when offline */
  }
}

function openReviewCenter(initialTab: ReviewTab = 'today') {
  reviewDialogRef.value?.open(initialTab)
}

// Authoring mode & Focus sidebar auto-collapse
const authoring = ref<{ mode: 'create' | 'edit'; anchorPage?: ContentPage } | null>(null)
const editorInitialAnchor = shallowRef<ViewportAnchor | null>(null)
const pendingEditorReturnAnchor = shallowRef<{ sourceId: string; pageId: string; anchor: ViewportAnchor } | null>(null)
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
const anchorStatuses = ref<Record<string, AnchorStatus>>({})
const reanchoringNote = shallowRef<SelectionNote | null>(null)
let cancelScrollStabilize: (() => void) | undefined
let readingPosTimer: number | undefined
const annotationScope = ref<AnnotationScope>('page')
const annotationKind = ref<AnnotationKind>('sticky')
const annotationKindPinned = ref(false)
const annotationColor = ref<NoteColor | ''>('')
const annotationTag = ref('')
const annotationQuery = ref('')
const filterCurrentVariant = ref(false)
const pendingJumpNote = shallowRef<{ note: SelectionNote; edit: boolean } | null>(null)
const pendingJumpNoteId = shallowRef<{ sourceId: string; pageId: string; noteId: string } | null>(null)
const pendingJumpSearch = shallowRef<{
  sourceId: string
  pageId: string
  query: string
  snippet?: string
  videoTimestamp?: number | null
} | null>(null)
let pendingPreferredPageId: string | undefined
let preservePendingJump = false

// Command Palette (Cmd+K / Ctrl+K)
const paletteOpen = ref(false)
watch(paletteOpen, open => { if (open) mobileHeaderHidden.value = false })

const THEME_PALETTE_ITEMS: Array<{
  value: ThemeMode
  label: string
  tagline: string
  bg: string
  accent: string
  border: string
  keywords: string[]
}> = THEME_MANIFEST.map(desc => ({
  value: desc.id,
  label: desc.label,
  tagline: desc.tagline,
  bg: desc.bg,
  accent: desc.accent,
  border: desc.border,
  keywords: desc.keywords,
}))

const paletteCommands = computed<PaletteCommand[]>(() => {
  const canEditChapter = !!selected.value && !loading.value && !reading.value && !catalogError.value
  const actions: PaletteCommand[] = [
    {
      id: 'go-home',
      label: viewMode.value === 'home' ? '进入当前阅读页' : '返回书房首页',
      description: viewMode.value === 'home' ? '回到上次打开的阅读工作台' : '切换回书房总览，按书架与类型挑选资料',
      icon: viewMode.value === 'home' ? 'book-open' : 'home',
      keywords: ['home', 'shelf', 'bookshelf', '书房', '首页', '书架'],
      category: 'action',
    },
    {
      id: 'new-chapter',
      label: '新建章节',
      description: '在当前资料源中创建一篇新的 Markdown 章节',
      icon: 'plus',
      keywords: ['new', 'create', 'chapter', '新建', '创建', '写'],
      category: 'action',
      disabled: !activeId.value,
    },
    {
      id: 'edit-chapter',
      label: '编辑当前章节',
      description: selected.value ? `编辑「${selected.value.title}」` : '编辑当前阅读章节',
      icon: 'edit',
      keywords: ['edit', 'modify', '编辑', '修改'],
      category: 'action',
      disabled: !canEditChapter || !!authoring.value,
    },
    {
      id: 'toggle-focus',
      label: focusReading.value ? '退出专注阅读' : '开启专注阅读',
      description: '收起左右侧栏，沉浸式阅读正文',
      icon: focusReading.value ? 'minimize' : 'maximize',
      keywords: ['focus', 'zen', '专注', '沉浸', '全屏'],
      category: 'action',
      active: focusReading.value,
    },
    {
      id: 'toggle-left',
      label: leftOpen.value ? '收起左侧目录栏' : '展开左侧目录栏',
      description: '切换书籍切换器与章节目录树',
      icon: 'menu',
      keywords: ['left', 'catalog', 'sidebar', '目录', '左栏', '侧栏'],
      category: 'action',
    },
    {
      id: 'toggle-right',
      label: rightOpen.value ? '收起右侧伴读栏' : '展开右侧伴读栏',
      description: '切换本章学习笔记、标注与小节大纲',
      icon: 'panel-right',
      keywords: ['right', 'companion', 'panel', '伴读', '右栏', '笔记'],
      category: 'action',
    },
    {
      id: 'toggle-bookmark',
      label: pageState.value?.bookmarked ? '取消本章书签' : '收藏本章到书签',
      description: '快速标记重要章节以便回看',
      icon: 'bookmark',
      keywords: ['bookmark', 'star', '书签', '收藏'],
      category: 'action',
      disabled: !selected.value,
      active: !!pageState.value?.bookmarked,
    },
    {
      id: 'toggle-review',
      label: pageState.value?.review_flag ? '移出待复习清单' : '加入待复习清单',
      description: '标记当前章节为待复习状态',
      icon: 'flag',
      keywords: ['review', 'flag', '复习', '待复习'],
      category: 'action',
      disabled: !selected.value,
      active: !!pageState.value?.review_flag,
    },
    {
      id: 'expand-page-note',
      label: '展开本章学习笔记',
      description: '以大屏弹窗编辑本章学习笔记',
      icon: 'book-open',
      keywords: ['note', 'study', '学习笔记', '笔记', '展开'],
      category: 'action',
      disabled: !selected.value,
    },
    {
      id: 'open-export',
      label: '导出与格式转换',
      description: '导出当前章节、整本资料或本地文件格式转换',
      icon: 'download',
      keywords: ['export', 'download', 'markdown', 'zip', 'pdf', '导出', '转换'],
      category: 'action',
      shortcut: '⇧⌘E',
      disabled: !showExportEntry.value,
    },
    {
      id: 'open-review-center',
      label: '打开复习中心',
      description: '静谧卡片流复习到期挖空、待复习章节与生词',
      icon: 'flag',
      keywords: ['review', 'srs', 'cloze', 'flashcard', '复习', '复习中心', '刷题', '挖空'],
      category: 'action',
    },
    {
      id: 'open-vocabulary',
      label: '打开生词本',
      description: '管理查词收藏、英美朗读与导出 Markdown / Anki TSV',
      icon: 'dictionary',
      keywords: ['vocab', 'vocabulary', 'word', 'dict', '生词', '生词本', '单词'],
      category: 'action',
    },
    {
      id: 'open-manager-sources',
      label: '打开资料管理',
      description: '管理资料源、书架分组、在线导入与备份恢复',
      icon: 'database',
      keywords: ['manage', 'sources', 'library', '资料管理', '书架', '导入'],
      category: 'action',
    },
    {
      id: 'open-manager-trash',
      label: '打开回收站与存储路径',
      description: '查看数据路径、配置默认导出目录，或恢复与清理回收站',
      icon: 'trash',
      keywords: ['trash', 'bin', 'recycle', 'storage', 'path', 'export', '回收站', '恢复', '存储', '路径', '导出'],
      category: 'action',
    },
    {
      id: 'open-manager-diagnostics',
      label: '打开运行诊断',
      description: '查看导入任务指标与系统运行日志',
      icon: 'alert',
      keywords: ['diagnostics', 'logs', 'health', '诊断', '日志'],
      category: 'action',
    },
    {
      id: 'open-manager-mcp',
      label: '打开 MCP 接入设置',
      description: '配置本地 MCP Token 与 AI 客户端接入',
      icon: 'terminal',
      keywords: ['mcp', 'ai', 'token', '接入', '设置'],
      category: 'action',
    },
  ]

  const themeCmds: PaletteCommand[] = THEME_PALETTE_ITEMS.map(t => ({
    id: `theme:${t.value}`,
    label: `切换主题：${t.label}`,
    description: t.tagline,
    icon: 'sun',
    keywords: ['theme', '主题', '外观', '配色', ...t.keywords],
    category: 'theme',
    previewTheme: t.value,
    swatch: { bg: t.bg, accent: t.accent, border: t.border },
    active: theme.value === t.value,
  }))

  return [...actions, ...themeCmds]
})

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

function flushReadingPosition() {
  if (readingPosTimer !== undefined) {
    window.clearTimeout(readingPosTimer)
    readingPosTimer = undefined
  }
  if (!activeId.value || !selected.value || authoring.value || reading.value || loading.value) return
  const metrics = getScrollMetrics(centerStage.value)
  if (metrics.scrollTop < 48) {
    clearReadingPosition(activeId.value, selected.value.id)
    return
  }
  const anchor = captureReaderAnchor(readerRef.value?.getSnapshotEl(), centerStage.value, activeVariant.value)
  saveReadingPosition(activeId.value, selected.value.id, anchor)
}

function scheduleReadingPositionSave() {
  if (authoring.value || reading.value || loading.value) return
  if (readingPosTimer !== undefined) window.clearTimeout(readingPosTimer)
  readingPosTimer = window.setTimeout(() => {
    readingPosTimer = undefined
    flushReadingPosition()
  }, 300)
}

function openCreateChapter(anchor?: ContentPage) {
  void (async () => {
    if (!(await guardDirty())) return
    flushReadingPosition()
    if (isMobile()) leftOpen.value = false
    noteExpanded.value = false
    reanchoringNote.value = null
    editorInitialAnchor.value = null
    authoring.value = { mode: 'create', anchorPage: anchor }
    editorDirty.value = false
    setScrollTop(centerStage.value, 0)
  })()
}

function openEditChapter(page?: ContentPage) {
  void (async () => {
    const target = page ?? selected.value
    if (!target) return
    if (!(await guardDirty())) return
    const editingSamePage = selected.value?.id === target.id && !authoring.value
    const captured = editingSamePage
      ? captureReaderAnchor(readerRef.value?.getSnapshotEl(), centerStage.value, activeVariant.value)
      : null
    flushReadingPosition()
    if (selected.value?.id !== target.id) {
      await library.select(target)
    }
    if (isMobile()) leftOpen.value = false
    noteExpanded.value = false
    reanchoringNote.value = null
    editorInitialAnchor.value = captured
    authoring.value = { mode: 'edit' }
    editorDirty.value = false
  })()
}

function cancelEditMode() {
  if (authoring.value?.mode === 'edit' && selected.value && activeId.value) {
    const anchor = chapterEditorRef.value?.captureViewportAnchor()
    if (anchor) {
      pendingEditorReturnAnchor.value = {
        sourceId: activeId.value,
        pageId: selected.value.id,
        anchor,
      }
    }
  }
  authoring.value = null
  editorDirty.value = false
  editorInitialAnchor.value = null
}

async function onChapterSaved(id: string) {
  const wasEditSamePage = authoring.value?.mode === 'edit' && selected.value?.id === id
  if (wasEditSamePage && activeId.value) {
    const anchor = chapterEditorRef.value?.captureViewportAnchor()
    if (anchor) {
      pendingEditorReturnAnchor.value = {
        sourceId: activeId.value,
        pageId: id,
        anchor,
      }
    }
  }
  authoring.value = null
  editorDirty.value = false
  editorInitialAnchor.value = null
  exportPopover.invalidateFrameworks(activeId.value)
  if (wasEditSamePage) {
    await library.reloadCurrent(activeId.value, id)
  } else {
    await library.load(activeId.value, id)
  }
  await nextTick()
  readerRef.value?.setHtmlViewMode('annotated')
  playUiSound('chime')
}

function openChapterHistory() {
  if (!selected.value || !activeId.value) return
  historyDialogRef.value?.open()
}

const readingDrawioEdit = ref<{
  sourceId: string
  pageId: string
  req: DrawioEditRequest
} | null>(null)

function openReadingDrawioEditor(req: DrawioEditRequest) {
  if (!selected.value || !activeId.value) return
  readingDrawioEdit.value = {
    sourceId: activeId.value,
    pageId: selected.value.id,
    req,
  }
}

async function persistDiagramIntoChapter(
  sourceId: string,
  pageId: string,
  req: DrawioEditRequest,
  result: SavedDiagramResult,
  silent = false,
) {
  // Read the revision first so changes during either read invalidate the PUT.
  const current = (await fetchCatalog(sourceId)).pages.find(page => page.id === pageId)
  if (!current) throw new Error('图表所在章节已删除')
  let existingHtml: string
  if (!current.edited && current.localPath) {
    const folder = current.snapshotFolder || sourceId
    const path = current.localPath
    if (path.startsWith('/') || path.includes('..') || path.includes('\\')) throw new Error('无效的章节路径')
    existingHtml = localMode
      ? (await readLocalContentText(folder + '/' + path)) || ''
      : await fetchDrawioText('/content/' + encodeURIComponent(folder) + '/' + path)
  } else {
    existingHtml = (await api<{body: string}>(chapterUrl(sourceId, pageId), 'GET')).body
  }
  const parser = new DOMParser()
  const doc = parser.parseFromString(`<div id="__koma_root">${existingHtml}</div>`, 'text/html')
  const root = doc.getElementById('__koma_root')
  if (!root) throw new Error('无法解析章节内容')

  const figures = Array.from(root.querySelectorAll('figure.rich-drawio'))
  // A render can finish after another editor replaced or deleted the figure.
  // Never fall back to an unrelated index or append to the newer document.
  const candidates = figures.filter(el => {
    const id = el.getAttribute('data-drawio-id')
    const src = el.getAttribute('data-drawio-raw-src') || el.getAttribute('data-drawio-src')
    return (!id || id === req.diagramId) && src === (req.rawSrc || req.src)
  })
  const targetFig = candidates.length === 1 ? candidates[0] : undefined
  if (!targetFig || (silent && (targetFig.getAttribute('data-drawio-needs-render') !== '1' ||
      (targetFig.getAttribute('data-drawio-raw-svg') || targetFig.getAttribute('data-drawio-svg')) !== req.rawSvg))) {
    if (silent) return
    throw new Error('原图表已变化，请重新打开章节后再编辑')
  }

  const nextFigHtml = buildDrawioFigureHtml({
    diagramId: result.diagramId,
    title: result.title,
    src: result.drawioUrl,
    svg: result.svgUrl,
    pages: result.pages,
    pageSvgs: result.pageSvgs,
    pageNames: result.pageNames,
    pageIds: result.pageIds,
    needsRender: result.needsClientRender,
  })

  const tpl = doc.createElement('template')
  tpl.innerHTML = nextFigHtml
  targetFig.replaceWith(tpl.content.firstElementChild!)

  // Keep personal-markdown data-markdown source in sync when present
  const mdWrapper = root.firstElementChild
  if (
    root.children.length === 1 &&
    mdWrapper instanceof HTMLElement &&
    mdWrapper.classList.contains('personal-markdown') &&
    mdWrapper.hasAttribute('data-markdown')
  ) {
    const rawMd = mdWrapper.getAttribute('data-markdown') || ''
    if (rawMd && req.diagramId) {
      const escapedId = req.diagramId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const blockRe = new RegExp(
        `^[ \\t]*:::drawio\\{[^}]*?\\bid\\s*=\\s*(?:"${escapedId}"|'${escapedId}'|${escapedId})[^}]*\\}(?::::|[ \\t]*\\n[\\s\\S]*?\\n[ \\t]*:::)[ \\t]*$`,
        'm',
      )
      const nextSnippet = buildDrawioMarkdownSnippet(result)
      if (blockRe.test(rawMd)) {
        mdWrapper.setAttribute('data-markdown', rawMd.replace(blockRe, () => nextSnippet))
      }
    }
  }

  await api(chapterUrl(sourceId, pageId), 'PUT', {
    body: root.innerHTML,
    revision: current.revision ?? 0,
  })

  exportPopover.invalidateFrameworks(sourceId)
  if (activeId.value === sourceId && selected.value?.id === pageId) {
    await library.reloadCurrent(sourceId, pageId)
  }
}

async function handleReadingDrawioSaved(result: SavedDiagramResult) {
  const ctx = readingDrawioEdit.value
  if (!ctx) throw new Error('图表编辑已关闭')
  await persistDiagramIntoChapter(ctx.sourceId, ctx.pageId, ctx.req, result)
  readingDrawioEdit.value = null
  showToast('图表已保存并热更新当前章节', 'success')
}

function handleReadingDrawioNeedsRender(req: DrawioEditRequest) {
  if (!activeId.value || !selected.value) return
  const sourceId = activeId.value
  const pageId = selected.value.id
  enqueueSilentDrawioRender({
    sourceId,
    pageId,
    req,
    onRendered: async result => {
      await persistDiagramIntoChapter(sourceId, pageId, req, result, true)
    },
  })
}

async function onHistoryRestored(payload: { pageId: string; title: string; revision: number }) {
  if (!activeId.value) return
  const anchor = authoring.value
    ? chapterEditorRef.value?.captureViewportAnchor()
    : captureReaderAnchor(readerRef.value?.getSnapshotEl(), centerStage.value, activeVariant.value)
  if (anchor) {
    pendingEditorReturnAnchor.value = {
      sourceId: activeId.value,
      pageId: payload.pageId,
      anchor,
    }
  }
  authoring.value = null
  editorDirty.value = false
  editorInitialAnchor.value = null
  exportPopover.invalidateFrameworks(activeId.value)
  await library.reloadCurrent(activeId.value, payload.pageId)
  await nextTick()
  readerRef.value?.setHtmlViewMode('annotated')
}

function onHistoryChanged(payload: { pageId: string; historyCount: number }) {
  library.updatePageHistoryCount(payload.pageId, payload.historyCount)
}

async function handleReorderChapter(payload: { pageId: string; parentId: string | null; siblingIds: string[] }) {
  if (!activeId.value) return
  const sid = activeId.value
  const prevPages = pages.value.map(p => ({ ...p }))
  // Optimistically update local order and parentId
  const orderMap = new Map<string, number>()
  payload.siblingIds.forEach((id, idx) => orderMap.set(id, (idx + 1) * 1000))
  const nextPages = pages.value.map(p => {
    if (p.id === payload.pageId) {
      return {
        ...p,
        parentId: payload.parentId,
        explicitParent: true,
        order: orderMap.get(p.id) ?? p.order,
      }
    }
    if (orderMap.has(p.id)) {
      const nextParent = payload.parentId !== null && p.parentId === null ? payload.parentId : p.parentId
      return {
        ...p,
        parentId: nextParent,
        explicitParent: nextParent !== p.parentId ? true : p.explicitParent,
        order: orderMap.get(p.id)!,
      }
    }
    return p
  })
  nextPages.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  pages.value = nextPages
  try {
    await api(`${chapterUrl(sid)}/reorder`, 'PUT', payload)
    exportPopover.invalidateFrameworks(sid)
    void library.refreshCatalog(sid)
  } catch (e) {
    pages.value = prevPages
    showToast(e instanceof Error ? e.message : '调整目录顺序失败', 'error')
  }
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
    const sid = activeId.value
    const target = selected.value?.id === page.id
      ? neighbors.value.next?.id ?? neighbors.value.prev?.id ?? page.parentId
      : selected.value?.id
    await api(chapterUrl(sid, page.id), 'DELETE')
    if (sid !== activeId.value) return
    if (selected.value?.id === page.id) authoring.value = null
    exportPopover.invalidateFrameworks(activeId.value)
    showToast('章节已移入回收站', 'info')
    await library.load(sid, target ?? undefined)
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
  clearVideoProgressBySource(id)
  exportPopover.invalidateFrameworks(id)
  const freed = formatFreedBytes(result.freedBytes)
  showToast(freed ? `已彻底删除资料源，释放 ${freed}` : '已彻底删除资料源', 'success')
}

async function handlePurgeChapter(pageId: string) {
  if (!activeId.value) return
  try {
    const result = await purgeChapterApi(activeId.value, pageId)
    clearVideoProgressByPage(activeId.value, pageId)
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
  const trashedSourceIds = sourceTrash.value.map(s => s.id)
  const trashedChapterIds = targetSourceId ? chapterTrash.value.map(p => p.id) : []
  const result = await clearTrash(targetSourceId)
  if (!result) {
    if (importError.value) showToast(importError.value, 'error')
    return
  }
  const skippedSourceIds = new Set(result.skipped.filter(item => item.type === 'source').map(item => item.id))
  const skippedChapterIds = new Set(result.skipped.filter(item => item.type === 'chapter').map(item => item.id))
  for (const sid of trashedSourceIds) {
    if (!skippedSourceIds.has(sid)) clearVideoProgressBySource(sid)
  }
  if (targetSourceId) {
    for (const pid of trashedChapterIds) {
      if (!skippedChapterIds.has(pid)) clearVideoProgressByPage(targetSourceId, pid)
    }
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
  const changed = selected.value?.id !== page.id
  flushReadingPosition()
  authoring.value = null
  editorInitialAnchor.value = null
  noteExpanded.value = false
  editorDirty.value = false
  annotationDraft.value = null
  reanchoringNote.value = null
  if (isMobile()) leftOpen.value = false
  await library.select(page)
  if (changed) playUiSound('page')
}

async function goHome() {
  if (viewMode.value === 'home') return
  if (authoring.value && !(await guardDirty())) return
  flushReadingPosition()
  authoring.value = null
  editorDirty.value = false
  editorInitialAnchor.value = null
  noteExpanded.value = false
  viewMode.value = 'home'
}

function continueReadingFromHome() {
  viewMode.value = 'reader'
}

async function switchSource(id: string, preferredPageId?: string): Promise<boolean> {
  if (id === activeId.value) {
    managerRef.value?.close()
    if (preferredPageId && selected.value?.id !== preferredPageId) {
      const target = pages.value.find(p => p.id === preferredPageId)
      if (target) {
        if (!(await guardDirty())) return false
        await choosePage(target)
      } else {
        if (!(await guardDirty())) return false
        flushReadingPosition()
        authoring.value = null
        editorInitialAnchor.value = null
        noteExpanded.value = false
        editorDirty.value = false
        annotationDraft.value = null
        reanchoringNote.value = null
        await library.load(id, preferredPageId)
      }
    } else if (authoring.value) {
      if (!(await guardDirty())) return false
      authoring.value = null
      editorDirty.value = false
      editorInitialAnchor.value = null
    }
    viewMode.value = 'reader'
    return true
  }
  if (!(await guardDirty())) return false
  flushReadingPosition()
  viewMode.value = 'reader'
  authoring.value = null
  editorInitialAnchor.value = null
  noteExpanded.value = false
  editorDirty.value = false
  annotationDraft.value = null
  reanchoringNote.value = null
  pendingPreferredPageId = preferredPageId
  activeId.value = id
  managerRef.value?.close()
  return true
}

function handlePaletteRunCommand(commandId: string) {
  switch (commandId) {
    case 'new-chapter':
      openCreateChapter()
      break
    case 'edit-chapter':
      openEditChapter()
      break
    case 'go-home':
      if (viewMode.value === 'home') continueReadingFromHome()
      else void goHome()
      break
    case 'toggle-focus':
      focusReading.value = !focusReading.value
      break
    case 'toggle-left':
      leftOpen.value = !leftOpen.value
      break
    case 'toggle-right':
      rightOpen.value = !rightOpen.value
      break
    case 'toggle-bookmark':
      toggleBookmark()
      break
    case 'toggle-review':
      toggleReviewFlag()
      break
    case 'expand-page-note':
      if (selected.value) noteExpanded.value = true
      break
    case 'open-export':
      exportPopover.togglePanel()
      break
    case 'open-review-center':
      openReviewCenter('today')
      break
    case 'open-vocabulary':
      openReviewCenter('vocab')
      break
    case 'open-manager-sources':
      openManager('sources')
      break
    case 'open-manager-trash':
      openManager('trash')
      break
    case 'open-manager-diagnostics':
      openManager('diagnostics')
      break
    case 'open-manager-mcp':
      openManager('mcp')
      break
  }
}

function handlePalettePreviewTheme(nextTheme: ThemeMode) {
  theme.value = nextTheme
}

function handlePaletteSelectTheme(nextTheme: ThemeMode) {
  theme.value = nextTheme
  const item = THEME_PALETTE_ITEMS.find(t => t.value === nextTheme)
  if (item) showToast(`已切换为「${item.label}」主题`, 'info')
}

async function handlePaletteHit(payload: { hit: SearchHit; query: string }) {
  const { hit, query: hitQuery } = payload
  const sameChapter =
    hit.sourceId === activeId.value &&
    selected.value?.id === hit.pageId &&
    !authoring.value &&
    !reading.value

  if (hit.docType === 'chapter') {
    const videoTs = typeof hit.videoTimestamp === 'number' && Number.isFinite(hit.videoTimestamp)
      ? hit.videoTimestamp
      : null
    if (sameChapter) {
      if (videoTs !== null) {
        dispatchVideoSeek(videoTs, 0)
      } else {
        readerRef.value?.setHtmlViewMode('annotated')
        if (readerRef.value?.getSnapshotEl()) {
          readerRef.value.highlightSearchTerm(hitQuery, hit.snippet)
        } else {
          pendingJumpSearch.value = {
            sourceId: hit.sourceId,
            pageId: hit.pageId,
            query: hitQuery,
            snippet: hit.snippet,
            videoTimestamp: null,
          }
        }
      }
      return
    }
    pendingJumpSearch.value = {
      sourceId: hit.sourceId,
      pageId: hit.pageId,
      query: hitQuery,
      snippet: hit.snippet,
      videoTimestamp: videoTs,
    }
    if (hit.sourceId !== activeId.value) preservePendingJump = true
    const switched = await switchSource(hit.sourceId, hit.pageId)
    if (!switched) {
      pendingJumpSearch.value = null
      preservePendingJump = false
    }
    return
  }

  if (hit.docType === 'note') {
    const noteId = hit.itemId || (typeof hit.meta?.noteId === 'string' ? hit.meta.noteId : '')
    if (!isMobile()) {
      rightOpen.value = true
      companionTab.value = 'annotations'
    }
    if (sameChapter) {
      const existing = pageNotes.value.find(n => n.id === noteId)
      if (existing) {
        handleOpenNote(existing, true, false)
        return
      }
      pendingJumpNoteId.value = { sourceId: hit.sourceId, pageId: hit.pageId, noteId }
      void noteStore.loadRemote(selected.value)
      return
    }
    pendingJumpNoteId.value = { sourceId: hit.sourceId, pageId: hit.pageId, noteId }
    if (hit.sourceId !== activeId.value) preservePendingJump = true
    const switched = await switchSource(hit.sourceId, hit.pageId)
    if (!switched) {
      pendingJumpNoteId.value = null
      preservePendingJump = false
    }
    return
  }

  if (hit.docType === 'page_note') {
    rightOpen.value = true
    companionTab.value = 'note'
    await switchSource(hit.sourceId, hit.pageId)
  }
}

async function handleReviewJumpChapter(payload: { sourceId: string; pageId: string }) {
  await switchSource(payload.sourceId, payload.pageId)
}

async function handleReviewJumpCloze(payload: { sourceId: string; pageId: string; noteId: string }) {
  const sameChapter =
    payload.sourceId === activeId.value &&
    selected.value?.id === payload.pageId &&
    !authoring.value &&
    !reading.value
  if (!isMobile()) {
    rightOpen.value = true
    companionTab.value = 'annotations'
  }
  if (sameChapter) {
    const existing = pageNotes.value.find(n => n.id === payload.noteId)
    if (existing) {
      handleOpenNote(existing, true, false)
      return
    }
    pendingJumpNoteId.value = payload
    void noteStore.loadRemote(selected.value)
    return
  }
  pendingJumpNoteId.value = payload
  if (payload.sourceId !== activeId.value) preservePendingJump = true
  const switched = await switchSource(payload.sourceId, payload.pageId)
  if (!switched) {
    pendingJumpNoteId.value = null
    preservePendingJump = false
  }
}

async function handleReviewJumpVocab(payload: {
  sourceId: string
  pageId: string
  word: string
  contextSnippet?: string
}) {
  const sameChapter =
    payload.sourceId === activeId.value &&
    selected.value?.id === payload.pageId &&
    !authoring.value &&
    !reading.value
  if (sameChapter) {
    readerRef.value?.setHtmlViewMode('annotated')
    if (readerRef.value?.getSnapshotEl()) {
      readerRef.value.highlightSearchTerm(payload.word, payload.contextSnippet)
    } else {
      pendingJumpSearch.value = {
        sourceId: payload.sourceId,
        pageId: payload.pageId,
        query: payload.word,
        snippet: payload.contextSnippet,
      }
    }
    return
  }
  pendingJumpSearch.value = {
    sourceId: payload.sourceId,
    pageId: payload.pageId,
    query: payload.word,
    snippet: payload.contextSnippet,
  }
  if (payload.sourceId !== activeId.value) preservePendingJump = true
  const switched = await switchSource(payload.sourceId, payload.pageId)
  if (!switched) {
    pendingJumpSearch.value = null
    preservePendingJump = false
  }
}

function handleReviewChanged(payload: { sourceId?: string | null; pageId?: string | null; kind: 'cloze' | 'chapter' | 'vocab' | 'any' }) {
  void refreshReviewDueCount()
  if (payload.kind === 'chapter' && payload.sourceId && payload.sourceId === activeId.value) {
    void loadSourceStates(activeId.value)
  }
  if (payload.kind === 'cloze' && payload.sourceId && payload.sourceId === activeId.value) {
    void noteStore.loadRemote(selected.value)
    if (annotationScope.value === 'source') void noteStore.loadSourceRemote(activeId.value)
  }
}

function handleSnapshotReady(pageId: string, snapshotEl: HTMLElement) {
  cancelScrollStabilize?.()
  cancelScrollStabilize = undefined
  // A link without a matching fragment scrolls to the top and clears navigation
  // synchronously. Do not immediately undo that jump with the saved position.
  const linked = library.hasPendingNavigation()
  library.snapshotReady(pageId, snapshotEl)

  // P1a: Cmd+K full-text search hit jump
  const pendingSearch = pendingJumpSearch.value
  if (
    pendingSearch &&
    pendingSearch.sourceId === activeId.value &&
    pendingSearch.pageId === pageId &&
    !reading.value &&
    localHtml.value
  ) {
    pendingJumpSearch.value = null
    pendingEditorReturnAnchor.value = null
    window.setTimeout(() => {
      if (typeof pendingSearch.videoTimestamp === 'number' && Number.isFinite(pendingSearch.videoTimestamp)) {
        dispatchVideoSeek(pendingSearch.videoTimestamp, 0)
      } else {
        readerRef.value?.highlightSearchTerm(pendingSearch.query, pendingSearch.snippet)
      }
    }, 80)
    return
  }

  // P1b: Pending note jump (from Cmd+K or cross-chapter companion panel)
  if (
    (pendingJumpNoteId.value && pendingJumpNoteId.value.sourceId === activeId.value && pendingJumpNoteId.value.pageId === pageId) ||
    (pendingJumpNote.value && pendingJumpNote.value.note.pageId === pageId)
  ) {
    pendingEditorReturnAnchor.value = null
    if (pendingJumpNoteId.value && pendingJumpNoteId.value.sourceId === activeId.value && pendingJumpNoteId.value.pageId === pageId) {
      const found = pageNotes.value.find(n => n.id === pendingJumpNoteId.value?.noteId)
      if (found) {
        pendingJumpNoteId.value = null
        window.setTimeout(() => {
          if (!isMobile()) {
            rightOpen.value = true
            companionTab.value = 'annotations'
          }
          handleOpenNote(found, true, false)
        }, 80)
      }
    } else if (pendingJumpNote.value && pendingJumpNote.value.note.pageId === pageId) {
      const { note: target, edit } = pendingJumpNote.value
      pendingJumpNote.value = null
      window.setTimeout(() => {
        const ok = readerRef.value?.scrollToNote(target)
        if (ok === false) {
          showToast('原句已变更，可点击「重新划选」重新定位', 'info')
        }
        if (edit || target.content.trim()) {
          handleOpenNote(target, false, edit)
        }
      }, 60)
    }
    return
  }

  // P1c: Active hash/cross-chapter link navigation owned by useLibrary
  if (linked) {
    pendingEditorReturnAnchor.value = null
    return
  }

  const readerEl = snapshotEl.closest<HTMLElement>('.reader')

  // P2: Returning from editor mode -> restore in-place viewport anchor
  const editorReturn = pendingEditorReturnAnchor.value
  if (editorReturn && editorReturn.sourceId === activeId.value && editorReturn.pageId === pageId) {
    pendingEditorReturnAnchor.value = null
    cancelScrollStabilize = stabilizeScrollAnchor(
      centerStage.value,
      readerEl,
      () => resolveAnchorScrollTop(snapshotEl, centerStage.value, editorReturn.anchor, 20),
      1500,
    )
    if (editorReturn.anchor.scrollRatio > 0.01) {
      saveReadingPosition(activeId.value, pageId, editorReturn.anchor)
    }
    scheduleScrollProgressSync()
    return
  }

  // P3: Auto-resume saved reading position for this chapter
  const savedPos = activeId.value ? getReadingPosition(activeId.value, pageId) : null
  if (savedPos && (savedPos.scrollRatio > 0.005 || savedPos.headingText || savedPos.blockText)) {
    cancelScrollStabilize = stabilizeScrollAnchor(
      centerStage.value,
      readerEl,
      () => resolveAnchorScrollTop(snapshotEl, centerStage.value, savedPos, 20),
      1500,
    )
    scheduleScrollProgressSync()
    return
  }

  // Default: start at top of new chapter
  setScrollTop(centerStage.value, 0)
  scheduleScrollProgressSync()
}

async function exportCurrentChapter(framework?: string, forceBrowser?: boolean) {
  if (!activeId.value || !selected.value) return
  const outcome = await downloadExport(
    exportChapterUrl(activeId.value, selected.value.id, framework),
    `${selected.value.title || 'chapter'}.md`,
    { forceBrowser },
  )
  showExportSuccessToast(outcome)
  playUiSound('chime')
}

async function exportActiveSource(format: 'zip' | 'md', framework?: string, forceBrowser?: boolean) {
  if (!activeId.value) return
  const name = activeSource.value?.name || activeId.value
  showToast(format === 'zip' ? '正在打包资料源 ZIP…' : '正在生成合集 Markdown…', 'info')
  const outcome = await downloadExport(
    exportSourceUrl(activeId.value, format, framework),
    `${name}.${format}`,
    { forceBrowser },
  )
  showExportSuccessToast(outcome)
  playUiSound('chime')
}

async function handleDownloadNotes() {
  try {
    const title = annotationScope.value === 'source'
      ? (activeSource.value?.name || selected.value?.title)
      : selected.value?.title
    const outcome = await noteStore.download(filteredScopedNotes.value, title)
    showExportSuccessToast(outcome)
    playUiSound('chime')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出笔记失败', 'error')
  }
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
const reuploadInput = ref<HTMLInputElement>()
const uploadAccept = computed(() => acceptFromSources(convertSources.value))
const reuploadAccept = computed(() => (localMode ? SUPPORTED_LOCAL_REUPLOAD_ACCEPT : uploadAccept.value))
const chapterImportInput = ref<HTMLInputElement>()
const importingChapters = ref(false)
const chapterImportStatus = ref('')
const DEFAULT_DESKTOP_CHAPTER_SOURCES = ['docx', 'pdf', 'epub', 'md', 'markdown', 'txt', 'html', 'htm', 'drawio']
const desktopChapterSources = computed(() => {
  const filtered = convertSources.value.filter(ext => ext !== 'zip')
  return filtered.length ? filtered : DEFAULT_DESKTOP_CHAPTER_SOURCES
})
const chapterImportAccept = computed(() =>
  localMode
    ? SUPPORTED_LOCAL_REUPLOAD_ACCEPT
    : acceptFromSources(desktopChapterSources.value),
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
    label: importingChapters.value ? (chapterImportStatus.value || '正在导入文档…') : '导入本地文档/视频为章节',
    description: localMode
      ? `支持 ${formatSourceHint([...SUPPORTED_LOCAL_REUPLOAD_EXTENSIONS])}，可多选`
      : `支持 ${formatSourceHint(desktopChapterSources.value)}，可多选`,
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
      const chapterWarnings = imported.flatMap(item => item.warnings ?? []).filter(Boolean)
      if (errors.length) {
        showToast(`已导入 ${imported.length} 篇章节，${errors.length} 篇失败（${errors[0]}）`, 'error')
      } else if (chapterWarnings.length) {
        showToast(`已导入 ${imported.length} 篇章节（${chapterWarnings[0]}）`, 'info')
        playUiSound('chime')
      } else {
        showToast(`已导入 ${imported.length} 篇章节`, 'success')
        playUiSound('chime')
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
  if (sourceId) {
    const sameActive = activeId.value === sourceId
    activeId.value = sourceId
    const latest = tasks.value.find(t => t.sourceId === sourceId)
    if (sameActive && latest?.status === 'succeeded') {
      exportPopover.invalidateFrameworks(sourceId)
      await library.load(sourceId, selected.value?.id)
    }
  }
  showToast('已上传文件，正在生成章节…', 'success')
  playUiSound('chime')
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
    const partial = (e as { succeededTasks?: ImportTask[] } | null)?.succeededTasks
    if (partial?.length) {
      await refreshSources().catch(() => {})
      if (partial[0]?.sourceId) activeId.value = partial[0].sourceId
    }
    showToast(e instanceof Error ? e.message : '上传文件失败', 'error')
  }
}

async function onReuploadPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const targetId = activeId.value
  if (!file || !targetId) return
  try {
    if (localMode) {
      const summary = await importLocalFile(file, { replaceSourceId: targetId })
      await refreshSources()
      await library.load(targetId, summary.firstPageId ?? selected.value?.id)
      showToast(`已原地更新「${summary.sourceName}」（原笔记与进度已保留）`, 'success')
      playUiSound('chime')
      return
    }
    const created = await uploadFiles([file], defaultUploadTarget, { replaceSourceId: targetId })
    if (created[0]?.sourceId) {
      await refreshSources()
      if (created[0].status === 'succeeded') {
        exportPopover.invalidateFrameworks(targetId)
        await library.load(targetId, selected.value?.id)
        showToast('已完成原地更新，原笔记与阅读进度已保留', 'success')
      } else {
        showToast('已提交原地更新，正在保留笔记与进度并刷新章节…', 'info')
      }
      playUiSound('chime')
    }
  } catch (e) {
    showToast(e instanceof Error ? e.message : '重新上传文件失败', 'error')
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
  exportSourceMarkdown: (framework?: string, forceBrowser?: boolean) => exportActiveSource('md', framework, forceBrowser),
  exportSourceZip: (forceBrowser?: boolean) => exportActiveSource('zip', undefined, forceBrowser),
  openStorageSettings: () => openManager('trash'),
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
  const items = Array.from(event.dataTransfer?.items ?? [])
  const hasDirectory = items.some(item => {
    const withEntry = item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }
    try {
      return Boolean(withEntry.webkitGetAsEntry?.()?.isDirectory)
    } catch {
      return false
    }
  })
  fileDrop.dropFiles(Array.from(event.dataTransfer?.files ?? []), event.clientX, event.clientY, { hasDirectory })
}

function onGlobalShortcut(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return

  if (!event.defaultPrevented && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
      !authoring.value && !paletteOpen.value && !document.querySelector('dialog[open], [role="dialog"]') &&
      !(event.target as HTMLElement)?.closest?.('input, textarea, select, button, [contenteditable], video, audio, [role="slider"], [role="tab"]')) {
    const page = event.key === 'ArrowLeft' ? neighbors.value.prev : neighbors.value.next
    if (page) {
      event.preventDefault()
      void choosePage(page)
    }
    return
  }

  const isMacPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)
  const isCmdK = isMacPlatform
    ? event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k'
    : event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k'

  if (isCmdK) {
    if (document.querySelector('dialog[open]')) return
    event.preventDefault()
    paletteOpen.value = !paletteOpen.value
    return
  }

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

function onPageHideOrUnload() {
  flushReadingPosition()
}

function onVisibilityChange() {
  if (document.visibilityState === 'hidden') flushReadingPosition()
}

watch(convertEnabled, enabled => (enabled ? attachDropListeners() : detachDropListeners()), { immediate: true })
onMounted(() => {
  window.addEventListener('keydown', onGlobalShortcut)
  window.addEventListener('beforeunload', onPageHideOrUnload)
  window.addEventListener('scroll', onWindowScroll, { passive: true })
  document.addEventListener('visibilitychange', onVisibilityChange)
})
onBeforeUnmount(() => {
  flushReadingPosition()
  cancelScrollStabilize?.()
  if (scrollProgressRaf) {
    window.cancelAnimationFrame(scrollProgressRaf)
    scrollProgressRaf = 0
  }
  detachDropListeners()
  window.removeEventListener('keydown', onGlobalShortcut)
  window.removeEventListener('beforeunload', onPageHideOrUnload)
  window.removeEventListener('scroll', onWindowScroll)
  document.removeEventListener('visibilitychange', onVisibilityChange)
})

async function onBackupRestored() {
  resetReadingStateCache()
  reloadOrder()
  exportPopover.invalidateFrameworks()
  await refreshSources()
  await library.load(activeId.value, selected.value?.id)
  void noteStore.loadRemote(selected.value)
  void loadSourceStates(activeId.value)
  playUiSound('chime')
  void refreshReviewDueCount()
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
    readerRef.value?.setHtmlViewMode('annotated')
    void nextTick(() => {
      if (!readerRef.value?.getSnapshotEl()) {
        pendingJumpNote.value = { note, edit: forceEdit }
        return
      }
      const ok = readerRef.value?.scrollToNote(note)
      if (ok === false) {
        showToast('原句已变更，可点击「重新划选」重新定位', 'info')
      }
    })
  }
}

function startReanchorNote(note: SelectionNote) {
  reanchoringNote.value = note
  annotationDraft.value = null
  if (isMobile()) rightOpen.value = false
}

function cancelReanchorNote() {
  reanchoringNote.value = null
}

async function handleReanchorSelect(payload: { note: SelectionNote; passage: Passage }) {
  try {
    const updated = await noteStore.updateMeta(payload.note, {
      anchor: payload.passage.anchor,
      quote: payload.passage.quote,
    })
    reanchoringNote.value = null
    if (annotationDraft.value?.note?.id === updated.id) {
      annotationDraft.value = { ...annotationDraft.value, note: updated }
    }
    showToast('已重新定位标注位置', 'success')
  } catch (e) {
    showToast(e instanceof Error ? e.message : '重新定位失败，请调整划选范围', 'error')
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
  readerRef.value?.setHtmlViewMode('annotated')
  void nextTick(() => {
    if (!readerRef.value?.getSnapshotEl()) {
      pendingJumpNote.value = { note, edit: false }
      return
    }
    const ok = readerRef.value?.scrollToNote(note)
    if (ok === false) {
      showToast('原句已变更，可点击「重新划选」重新定位', 'info')
    }
  })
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
    if (payload.cloze !== undefined) void refreshReviewDueCount()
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
      void refreshReviewDueCount()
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
  readerRef.value?.setHtmlViewMode('annotated')
  void nextTick(() => {
    readerRef.value?.scrollToHeading(id)
  })
}

function jumpEditorOutline(item: OutlineItem) {
  activeEditorHeadingId.value = item.id
  if (isMobile()) leftOpen.value = false
  chapterEditorRef.value?.jumpToOutline(item)
}

function onCenterScroll() {
  if (!centerStage.value) return
  if (isMobile()) {
    updateMobileHeaderOnScroll(centerStage.value.scrollTop || window.scrollY || 0)
  }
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
  scheduleReadingPositionSave()
  scheduleScrollProgressSync()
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

interface SystemUiPluginContract {
  setSystemBars(options: { statusBarColor: string; navigationBarColor: string; isDark: boolean }): Promise<void>
}

const SystemUi = Capacitor.isNativePlatform()
  ? registerPlugin<SystemUiPluginContract>('SystemUi')
  : null
let nativeBackHandle: { remove: () => Promise<void> } | null = null

function applyNativeStatusBar(mode: ThemeMode) {
  if (!Capacitor.isNativePlatform()) return
  const bgColor = THEME_BG_COLORS[mode] ?? '#faf8f3'
  const isDark = DARK_THEME_MODES.has(mode)
  void StatusBar.setBackgroundColor({ color: bgColor })
    .then(() => StatusBar.setStyle({
      style: isDark ? StatusBarStyle.Dark : StatusBarStyle.Light,
    }))
    .catch(() => undefined)
    .finally(() => {
      void SystemUi?.setSystemBars({
        statusBarColor: bgColor,
        navigationBarColor: bgColor,
        isDark,
      }).catch(() => undefined)
    })
}

if (Capacitor.isNativePlatform()) {
  watch(theme, applyNativeStatusBar)
}

onBeforeUnmount(() => {
  void nativeBackHandle?.remove()
  nativeBackHandle = null
})

onMounted(() => {
  void library.load(activeId.value)
  void refreshSources().catch(() => {
    monitorError.value = localMode ? '本地知识库初始化失败，请重试。' : '资料源同步失败，请检查本地服务。'
  })
  void refreshReviewDueCount()
  void fetchFormats()
    .then(capabilities => { convertCapabilities.value = capabilities })
    .catch(() => { convertCapabilities.value = emptyCapabilities() })

  if (Capacitor.isNativePlatform()) {
    applyNativeStatusBar(theme.value)

    void CapacitorApp.addListener('backButton', () => {
      // 0. Close floating mobile bottom sheets (reading settings, export menu, video overlays)
      if (settingsSheetOpen.value) {
        topBarRef.value?.closeSettings()
        return
      }
      if (exportPopover.open.value) {
        exportPopover.closePanel()
        return
      }
      const overlayEvent = new CustomEvent('ll:close-mobile-overlay', { cancelable: true })
      if (!window.dispatchEvent(overlayEvent)) {
        return
      }
      // 1. Close the topmost dialog the same way Esc would: fire `cancel` first so dialogs that
      // own a pending promise (e.g. ConfirmDialog resolves false) settle instead of hanging.
      const openDialogs = document.querySelectorAll<HTMLDialogElement>('dialog[open]')
      const openDialog = openDialogs[openDialogs.length - 1]
      if (openDialog) {
        const cancel = new Event('cancel', { cancelable: true })
        if (openDialog.dispatchEvent(cancel)) openDialog.close()
        return
      }
      if (paletteOpen.value) {
        paletteOpen.value = false
        return
      }
      if (annotationDraft.value) {
        annotationDraft.value = null
        return
      }
      if (noteExpanded.value) {
        noteExpanded.value = false
        return
      }
      if (authoring.value) {
        void guardDirty().then(ok => { if (ok) cancelEditMode() })
        return
      }
      // 2. Close mobile drawers / bottom sheets
      if (leftOpen.value || rightOpen.value) {
        leftOpen.value = false
        rightOpen.value = false
        return
      }
      // 3. Minimize app cleanly instead of hard-exiting
      void CapacitorApp.minimizeApp().catch(() => undefined)
    }).then(h => { nativeBackHandle = h })
  }
})

watch(activeId, id => {
  const targetPageId = pendingPreferredPageId
  pendingPreferredPageId = undefined
  const keepPending = preservePendingJump
  preservePendingJump = false

  query.value = ''
  catalogFilter.value = 'all'
  tocItems.value = []
  activeVariant.value = ''
  variantOptions.value = []
  noteVariants.value = {}
  anchorStatuses.value = {}
  reanchoringNote.value = null
  annotationScope.value = 'page'
  annotationKindPinned.value = false
  annotationColor.value = ''
  annotationTag.value = ''
  annotationQuery.value = ''
  filterCurrentVariant.value = false
  annotationDraft.value = null
  if (!keepPending) {
    pendingJumpNote.value = null
    pendingJumpNoteId.value = null
    pendingJumpSearch.value = null
  }
  void library.load(id, targetPageId)
})
watch(selected, page => {
  mobileHeaderHidden.value = false
  lastMobileScrollY = 0
  readingScrollProgress.value = 0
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
  anchorStatuses.value = {}
  reanchoringNote.value = null
  void noteStore.loadRemote(page)
})
watch([selected, pendingJumpSearch, pendingJumpNoteId, pendingJumpNote, authoring], ([page, pSearch, pNoteId, pNote, isAuthoring]) => {
  if (!page || isAuthoring) return
  const needsAnnotated =
    (pSearch && pSearch.sourceId === activeId.value && pSearch.pageId === page.id && pSearch.videoTimestamp == null) ||
    (pNoteId && pNoteId.sourceId === activeId.value && pNoteId.pageId === page.id) ||
    (pNote && pNote.note.pageId === page.id)
  if (needsAnnotated) {
    void nextTick(() => {
      readerRef.value?.setHtmlViewMode('annotated')
    })
  }
})
watch([reading, localHtml, pageNotes, authoring], ([isReading, , , isAuthoring]) => {
  if (isReading || isAuthoring) return
  if (pendingJumpNoteId.value && selected.value?.id === pendingJumpNoteId.value.pageId && activeId.value === pendingJumpNoteId.value.sourceId) {
    const found = pageNotes.value.find(n => n.id === pendingJumpNoteId.value?.noteId)
    if (found) {
      pendingJumpNoteId.value = null
      void nextTick(() => {
        window.setTimeout(() => {
          if (!isMobile()) {
            rightOpen.value = true
            companionTab.value = 'annotations'
          }
          handleOpenNote(found, true, false)
        }, 80)
      })
    }
  }
  if (!pendingJumpNote.value) return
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
  let shouldRefreshRolledBackSources = false
  for (const task of next) {
    const prevStatus = previousById.get(task.id)?.status
    if (task.status === 'waiting_login' && prevStatus !== 'waiting_login') {
      const name = configuredSources.value.find(s => s.id === task.sourceId)?.name
      showToast((name ? name + ' · ' : '') + task.message, 'info')
    }
    if (task.status === 'failed' && prevStatus !== 'failed') {
      const matchedSource = configuredSources.value.find(s => s.id === task.sourceId)
      if (isUploadSource(matchedSource, { localMode: isLocalBackend() }) || task.sourceId === activeId.value) {
        shouldRefreshRolledBackSources = true
      }
    }
  }
  if (shouldRefreshRolledBackSources) {
    void refreshSources().catch(() => {})
  }
  const currentActive = currentTask.value
  if (!currentActive) return
  const prevActive = previousById.get(currentActive.id)
  const update = catalogUpdate(currentActive, prevActive)
  const isNewSucceededForActive =
    !prevActive &&
    currentActive.status === 'succeeded' &&
    currentActive.sourceId === activeId.value
  if (update === 'reload' && (prevActive || isNewSucceededForActive || (!loading.value && !selected.value))) {
    exportPopover.invalidateFrameworks(activeId.value)
    void library.load(activeId.value, selected.value?.id)
  } else if (update === 'refresh' && !activeSource.value?.imported) {
    void library.refreshCatalog(activeId.value)
  }
})
</script>
<template>
  <TooltipProvider :delay-duration="360">
  <div
    class="reading-app"
    :data-theme="theme"
    :data-material="materialFamily"
    :data-size="textSize"
    :data-measure="measure"
    :data-font="fontFamily"
    :data-code-font="codeFont"
    :data-leading="lineHeight"
    :data-code-wrap="codeWrap ? 'true' : 'false'"
    :data-editing="authoring ? 'true' : 'false'"
  >
    <TopBar
      ref="topBarRef"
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
      v-model:sound-enabled="soundEnabled"
      v-model:sound-volume="soundVolume"
      v-model:startup-view="startupView"
      :view-mode="viewMode"
      :source-name="activeSource?.name || ''"
      :chapter-title="selected?.title || ''"
      :can-edit="!!selected && !loading && !reading && !catalogError"
      :editing="!!authoring"
      :left-open="leftOpen"
      :right-open="rightOpen"
      :has-running-import="hasRunningImport"
      :show-export="showExportEntry"
      :export-controller="exportPopover"
      :mobile-hidden="mobileHeaderHidden"
      @go-home="goHome"
      @continue-reading="continueReadingFromHome"
      @toggle-left="leftOpen = !leftOpen"
      @toggle-right="rightOpen = !rightOpen"
      @open-palette="paletteOpen = true"
      @edit="openEditChapter()"
      @cancel-edit="guardDirty().then(ok => { if (ok) cancelEditMode() })"
      @open-manager="openManager('sources')"
      @reset-appearance="handleResetAppearance"
      @settings-open-change="settingsSheetOpen = $event"
    />

    <HomeShelfView
      v-if="viewMode === 'home'"
      :sources="configuredSources"
      :groups="sourceGroups"
      :active-source="activeSource"
      :current-chapter-title="selected?.title || ''"
      :current-progress="pageState?.progress ?? 0"
      :review-due-count="reviewDueCount"
      :is-busy="isBusy"
      @open-source="switchSource"
      @continue-reading="continueReadingFromHome"
      @open-review="openReviewCenter('today')"
      @open-manager="openManager('sources')"
      @toggle-pin="togglePinSource"
    />

    <div v-else class="workbench" :class="{ 'left-open': leftOpen, 'right-open': rightOpen }">
      <div
        class="drawer-backdrop"
        :class="{ active: leftOpen || rightOpen }"
        @click="closeDrawers"
      />

      <!-- Left Navigation Rail (Auto-switches to Live Editor Outline when authoring) -->
      <aside v-show="leftOpen" id="chapter-nav" class="catalog-rail" :style="catalogDragStyle" :aria-label="authoring ? '编辑大纲与目录' : '章节导航'">
        <div class="mobile-sheet-grabber-wrap" @pointerdown="onCatalogSheetDrag">
          <span class="mobile-sheet-grabber" aria-hidden="true" />
        </div>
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
                <button type="button" class="chapter-order" data-sound="none" :disabled="!orderReady"
                  :aria-pressed="descending" :title="descending ? '切换为正序' : '切换为倒序'" @click="toggleOrder">
                  <span aria-hidden="true">↑</span>{{ descending ? '倒序' : '正序' }}
                </button>
              </div>
            </div>

            <PageTree
              :key="activeId"
              :descending="descending"
              :open="leftOpen"
              :index="catalogIndex"
              :searching="!!query.trim() || catalogFilter !== 'all'"
              :filter-mode="catalogFilter"
              :bookmarked-ids="bookmarkedIds"
              :review-ids="reviewIds"
              :progress-map="progressByPageId"
              :pages="catalogPages"
              :selected="selected"
              :loading="loading"
              :error="catalogError"
              @select="choosePage"
              @add-child="openCreateChapter"
              @edit="openEditChapter"
              @remove="deleteChapter"
              @reorder="handleReorderChapter"
            />
          </div>
        </Transition>

        <footer class="rail-footer">
          <button v-if="localMode" type="button" class="rail-footer-btn" :disabled="importingZip" @click="triggerOfflineZipImport">
            <AppIcon name="upload" :size="14" />
            <span>{{ importingZip ? '导入中…' : '导入文件' }}</span>
          </button>
          <button type="button" class="rail-footer-btn" @click="openReviewCenter('today')">
            <AppIcon name="flag" :size="14" />
            <span>复习中心</span>
            <span v-if="reviewDueCount > 0" class="rail-due-badge" :title="`今日待复习 ${reviewDueCount} 项`">{{ reviewDueCount > 99 ? '99+' : reviewDueCount }}</span>
          </button>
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
            :descending="descending"
            :anchor-page="authoring.anchorPage"
            :mode="authoring.mode"
            :initial-anchor="editorInitialAnchor"
            :initial-framework="activeVariant"
            @saved="onChapterSaved"
            @cancel="cancelEditMode"
            @open-history="openChapterHistory"
            @dirty-change="editorDirty = $event"
            @outline-change="editorOutline = $event; if (!activeEditorHeadingId && $event.length) activeEditorHeadingId = $event[0].id"
          />
          <div v-else-if="localMode && !configuredSources.length && !loading" key="mobile-welcome" class="mobile-welcome-wrap">
            <section class="mobile-welcome-card">
              <div class="mobile-welcome-mark koma-welcome-emblem" aria-hidden="true">
                <svg viewBox="0 0 108 108" width="68" height="68" fill="none">
                  <rect x="2" y="2" width="104" height="104" rx="24" fill="#FBF2E3" stroke="#3A322C" stroke-width="3"/>
                  <path d="M25.5 39C34 36 45.5 37 54 41.8V75.8C45.5 71 34 70 25.5 73V39Z" fill="#FFFDF8" stroke="#3A322C" stroke-width="2.8" stroke-linejoin="round"/>
                  <path d="M54 41.8C62.5 37 74 36 82.5 39V73C74 70 62.5 71 54 75.8V41.8Z" fill="#FFFDF8" stroke="#3A322C" stroke-width="2.8" stroke-linejoin="round"/>
                  <path d="M32 49C36.5 47.9 42.5 48.3 47.5 50M32 56.5C36.5 55.4 42.5 55.8 47.5 57.5M60.5 58C64.5 57 70.5 56.8 75.5 57.8" stroke="#8FA98E" stroke-width="3" stroke-linecap="round"/>
                  <path d="M63.5 31.5H73.5V53L68.5 48.5L63.5 53V31.5Z" fill="#E99A7D" stroke="#3A322C" stroke-width="2.6" stroke-linejoin="round"/>
                  <path d="M31 28L32.2 31.2L35.4 32.4L32.2 33.6L31 36.8L29.8 33.6L26.6 32.4L29.8 31.2Z" fill="#E99A7D"/>
                </svg>
              </div>
              <span class="mobile-welcome-pill">温柔读页 · 轻漫笔记</span>
              <h1>阅格 <span class="koma-title-en">Koma</span></h1>
              <p>全部资料、视频、字幕、批注与复习进度均保存在手机本地，随时随地离线沉浸阅读。</p>
              <button
                type="button"
                class="btn btn-primary mobile-welcome-cta"
                :disabled="importingZip"
                @click="triggerOfflineZipImport"
              >
                <AppIcon name="upload" :size="16" />
                <span>{{ importingZip ? '正在解析导入…' : '导入本地文档 / 视频 / 知识包' }}</span>
              </button>
              <p class="mobile-welcome-hint">支持 .md / .txt / .html / .epub / .docx / .pdf / .drawio / .mp4 / .webm / .m4v 与离线知识包 (.zip)。</p>
            </section>
          </div>
          <div v-else :key="'read-' + activeId + '/' + selected?.id">
            <ReaderPane
              ref="readerRef"
              :neighbors="neighbors"
              :source="activeSource"
              :importing="!!activeId && isBusy(activeId)"
              :task="currentTask"
              :import-error="importError || (hasRunningImport ? monitorError : '')"
              :page="selected"
              :pages="pages"
              :html="localHtml"
              :snapshot-error="snapshotError"
              :loading="loading"
              :reading="reading"
              :progress="pageState?.progress || 0"
              :scroll-progress="readingScrollProgress"
              :plan="pageState?.plan"
              :bookmarked="!!pageState?.bookmarked"
              :review-flag="!!pageState?.review_flag"
              :notes="pageNotes"
              :active-note-id="annotationDraft?.note?.id ?? null"
              :object-annotate="objectAnnotate"
              :dictionary="dictionary"
              :importing-chapter="importingChapters"
              :chapter-import-status="chapterImportStatus"
              :reanchoring-note="reanchoringNote"
              :anchor-statuses="anchorStatuses"
              :follow-link="library.followLink"
              @snapshot-ready="handleSnapshotReady"
              @annotate="handleAnnotate"
              @quick-highlight="handleQuickHighlight"
              @update-note="handleUpdateNote"
              @delete-note="handleDeleteNote"
              @clear-notes="handleClearNotes"
              @quote-to-note="handleQuoteToNote"
              @append-to-note="handleAppendToNote"
              @vocab-change="refreshReviewDueCount"
              @open-note="handleOpenNote($event, false)"
              @toc-change="tocItems = $event"
              @variant-change="onVariantChange"
              @anchor-status-change="anchorStatuses = $event"
              @reanchor-select="handleReanchorSelect"
              @cancel-reanchor="cancelReanchorNote"
              @edit-drawio="openReadingDrawioEditor"
              @needs-render-drawio="handleReadingDrawioNeedsRender"
              @select-page="choosePage"
              @toggle-bookmark="toggleBookmark"
              @toggle-review="toggleReviewFlag"
              @open-history="openChapterHistory"
              @mark-done="handleMarkDone"
              @set-progress="handleQuickSetProgress"
              @open-plan="openCompanionPlan"
              @new-chapter="openCreateChapter()"
              @retry-snapshot="library.retrySnapshot()"
              @import-chapter="triggerChapterImport()"
              @start-import="activeId && runImport(activeId)"
              @reupload="reuploadInput?.click()"
              @retry-import="retryTask"
              @cancel-import="cancelImport(activeId)"
              @confirm-login="confirmImportLogin($event)"
              @skip-page="skipImportPage($event)"
              @fallback-quality="fallbackImportQuality($event)"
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
        :anchor-statuses="anchorStatuses"
        :reanchoring-note-id="reanchoringNote?.id ?? null"
        :note-expanded="noteExpanded"
        @update:annotation-kind="handleUpdateAnnotationKind"
        @jump-heading="jumpHeading"
        @progress="updateState({ progress: $event })"
        @plan="(items, pageKey) => updateState({ plan: items }, pageKey)"
        @note="updateState({ note: $event })"
        @toggle-note-expand="noteExpanded = !noteExpanded"
        @retry-state="retryState"
        @download-notes="handleDownloadNotes"
        @select-note="handleSelectCompanionNote($event, false)"
        @annotate-note="handleSelectCompanionNote($event, true)"
        @reanchor-note="startReanchorNote"
        @cancel-reanchor="cancelReanchorNote"
        @delete-note="handleDeleteNote"
        @close="rightOpen = false"
      />
    </div>

    <MobileBottomNav
      :library-open="Boolean(managerRef?.isOpen)"
      :catalog-open="leftOpen"
      :review-open="Boolean(reviewDialogRef?.isOpen)"
      :review-due-count="reviewDueCount"
      :has-running-import="hasRunningImport"
      :settings-open="settingsSheetOpen"
      :search-open="paletteOpen"
      :hidden="!!authoring"
      @open-library="leftOpen = false; rightOpen = false; openManager('sources')"
      @toggle-catalog="rightOpen = false; leftOpen = !leftOpen"
      @open-search="leftOpen = false; rightOpen = false; paletteOpen = true"
      @open-review="leftOpen = false; rightOpen = false; openReviewCenter('today')"
      @open-settings="leftOpen = false; rightOpen = false; topBarRef?.toggleSettings()"
    />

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

    <ChapterHistoryDialog
      ref="historyDialogRef"
      :source-id="activeId"
      :page="selected"
      @restored="onHistoryRestored"
      @history-changed="onHistoryChanged"
    />

    <ReviewCenterDialog
      ref="reviewDialogRef"
      :sources="configuredSources"
      :preferred-accent="dictionary.accent"
      @jump-chapter="handleReviewJumpChapter"
      @jump-cloze="handleReviewJumpCloze"
      @jump-vocab="handleReviewJumpVocab"
      @review-changed="handleReviewChanged"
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
      @fallback-quality="fallbackImportQuality($event)"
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
      v-if="convertEnabled || localMode"
      ref="reuploadInput"
      type="file"
      :accept="reuploadAccept"
      style="display: none"
      aria-label="重新上传文件替换当前资料源"
      aria-hidden="true"
      tabindex="-1"
      @change="onReuploadPicked"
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

    <input
      ref="zipImportInput"
      type="file"
      :accept="SUPPORTED_LOCAL_IMPORT_ACCEPT"
      style="display: none"
      aria-label="导入本地文档、视频或离线知识包"
      aria-hidden="true"
      tabindex="-1"
      @change="onOfflineZipPicked"
    />

    <CommandPalette
      :open="paletteOpen"
      :sources="configuredSources"
      :groups="sourceGroups"
      :active-source-id="activeId"
      :active-source-name="activeSource?.name || ''"
      :current-theme="theme"
      :commands="paletteCommands"
      @close="paletteOpen = false"
      @select-source="switchSource($event)"
      @select-hit="handlePaletteHit"
      @run-command="handlePaletteRunCommand"
      @preview-theme="handlePalettePreviewTheme"
      @select-theme="handlePaletteSelectTheme"
    />

    <ConfirmDialog />
    <LockConflictModal
      ref="lockConflictModalRef"
      :conflict="desktopLockConflict"
      @action="handleLockConflictAction"
    />
    <FileDropCard :controller="fileDrop" />
    <ImageLightbox />
    <DrawioEditorModal
      :open="!!readingDrawioEdit"
      :source-id="readingDrawioEdit?.sourceId || activeId"
      :initial-title="readingDrawioEdit?.req.title || '系统架构图'"
      :initial-diagram-id="readingDrawioEdit?.req.diagramId || ''"
      :initial-drawio-url="readingDrawioEdit?.req.src || ''"
      @close="readingDrawioEdit = null"
      :commit-chapter="handleReadingDrawioSaved"
    />
    <ToastStack />
  </div>
  </TooltipProvider>
</template>
