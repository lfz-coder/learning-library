<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ChapterHistoryDetail, ChapterHistoryItem, ChapterHistoryOrigin, ContentPage } from '../types/library'
import { api } from '../lib/request'
import { chapterUrl, sanitizeSnapshot } from '../lib/catalog'
import { wrapSnapshotTables } from '../lib/snapshotTables'
import { typesetSnapshot } from '../lib/math'
import { highlightCodeBlocks } from '../lib/codeHighlight'
import { renderMermaidBlocks } from '../lib/mermaid'
import { useConfirm } from '../composables/useConfirm'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  sourceId: string
  page: ContentPage | null
}>()

const emit = defineEmits<{
  restored: [payload: { pageId: string; title: string; revision: number }]
  'history-changed': [payload: { pageId: string; historyCount: number }]
}>()

const { confirm } = useConfirm()
const { showToast } = useToast()

const dialog = ref<HTMLDialogElement>()
const previewEl = ref<HTMLElement>()
const loadingList = ref(false)
const loadingDetail = ref(false)
const restoring = ref(false)
const deletingId = ref<number | null>(null)
const clearing = ref(false)
const error = ref('')
const items = ref<ChapterHistoryItem[]>([])
const activeId = ref<number | null>(null)
const activeDetail = ref<ChapterHistoryDetail | null>(null)
const detailCache = new Map<number, ChapterHistoryDetail>()

const busy = computed(() => restoring.value || deletingId.value !== null || clearing.value)

const originMeta: Record<string, { label: string; tone: string }> = {
  manual: { label: '手动', tone: 'manual' },
  mcp: { label: 'MCP', tone: 'mcp' },
  import_baseline: { label: '导入原版', tone: 'baseline' },
  restore_history: { label: '回滚前', tone: 'restore' },
  restore_backup: { label: '恢复前', tone: 'restore' },
}

function getOriginInfo(origin: ChapterHistoryOrigin) {
  return originMeta[origin] ?? { label: origin || '手动', tone: 'manual' }
}

function formatTime(iso: string): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return iso
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

const activeItem = computed(() => items.value.find(i => i.id === activeId.value) ?? null)

async function renderPreview(detail: ChapterHistoryDetail | null) {
  await nextTick()
  const el = previewEl.value
  if (!el) return
  if (!detail) {
    el.innerHTML = ''
    return
  }
  const folder = props.page?.snapshotFolder ?? props.sourceId
  el.innerHTML = sanitizeSnapshot(detail.body || '', folder, props.page?.originalUrl)
  wrapSnapshotTables(el)
  typesetSnapshot(el)
  highlightCodeBlocks(el)
  void renderMermaidBlocks(el)
}

watch([activeDetail, previewEl], ([detail, el]) => {
  if (el) void renderPreview(detail)
})

async function selectEntry(id: number) {
  if (!props.page) return
  activeId.value = id
  const cached = detailCache.get(id)
  if (cached) {
    activeDetail.value = cached
    return
  }
  loadingDetail.value = true
  error.value = ''
  try {
    const detail = await api<ChapterHistoryDetail>(
      `${chapterUrl(props.sourceId, props.page.id)}/history/${id}`,
    )
    detailCache.set(id, detail)
    if (activeId.value === id) {
      activeDetail.value = detail
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : '加载历史版本正文失败'
  } finally {
    loadingDetail.value = false
  }
}

async function loadList() {
  if (!props.page) return
  loadingList.value = true
  error.value = ''
  detailCache.clear()
  items.value = []
  activeId.value = null
  activeDetail.value = null
  try {
    const res = await api<{ items: ChapterHistoryItem[] }>(
      `${chapterUrl(props.sourceId, props.page.id)}/history`,
    )
    items.value = res.items ?? []
    if (props.page && (props.page.historyCount ?? 0) !== items.value.length) {
      emit('history-changed', { pageId: props.page.id, historyCount: items.value.length })
    }
    loadingList.value = false
    if (items.value.length > 0) {
      await nextTick()
      await selectEntry(items.value[0].id)
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : '加载章节历史失败'
  } finally {
    loadingList.value = false
  }
}

async function handleRestore() {
  if (!props.page || !activeItem.value || busy.value) return
  const target = activeItem.value
  const ok = await confirm({
    title: '恢复此历史版本',
    message: `确定将「${props.page.title}」恢复到 ${formatTime(target.createdAt)} 的版本（${getOriginInfo(target.origin).label}）？恢复前会自动保存当前版本，可随时再次撤销。`,
    confirmText: '确认恢复',
  })
  if (!ok) return
  restoring.value = true
  error.value = ''
  try {
    const res = await api<{ id: string; title: string; revision: number }>(
      `${chapterUrl(props.sourceId, props.page.id)}/history/${target.id}/restore`,
      'POST',
      { revision: props.page.revision ?? 0 },
    )
    showToast('已恢复到所选历史版本（当前版本已自动留存）', 'success')
    close()
    emit('restored', { pageId: res.id, title: res.title, revision: res.revision })
  } catch (e) {
    error.value = e instanceof Error ? e.message : '恢复历史版本失败'
  } finally {
    restoring.value = false
  }
}

async function handleDeleteEntry(target: ChapterHistoryItem) {
  if (!props.page || busy.value) return
  const ok = await confirm({
    title: '删除此历史快照',
    message: `确定删除 ${formatTime(target.createdAt)} 的历史快照（v${target.revision} · ${getOriginInfo(target.origin).label}）？仅删除该条历史记录，不影响当前正文。`,
    confirmText: '确认删除',
    danger: true,
  })
  if (!ok) return
  deletingId.value = target.id
  error.value = ''
  try {
    const res = await api<{ ok: boolean; deletedId: number; historyCount: number }>(
      `${chapterUrl(props.sourceId, props.page.id)}/history/${target.id}`,
      'DELETE',
    )
    const oldIdx = items.value.findIndex(i => i.id === target.id)
    detailCache.delete(target.id)
    items.value = items.value.filter(i => i.id !== target.id)
    const nextCount = typeof res.historyCount === 'number' ? res.historyCount : items.value.length
    emit('history-changed', { pageId: props.page.id, historyCount: nextCount })
    if (activeId.value === target.id) {
      if (items.value.length > 0) {
        const nextIdx = Math.min(Math.max(oldIdx, 0), items.value.length - 1)
        await selectEntry(items.value[nextIdx].id)
      } else {
        activeId.value = null
        activeDetail.value = null
      }
    }
    showToast('已删除该历史快照', 'success')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '删除历史快照失败'
  } finally {
    deletingId.value = null
  }
}

async function handleClearAll() {
  if (!props.page || !items.value.length || busy.value) return
  const count = items.value.length
  const ok = await confirm({
    title: '清空本章历史快照',
    message: `确定清空「${props.page.title}」的全部 ${count} 个历史快照？清空后仅删除历史快照，不影响当前正文。`,
    confirmText: '确认清空',
    danger: true,
  })
  if (!ok) return
  clearing.value = true
  error.value = ''
  try {
    await api<{ ok: boolean; deletedCount: number; historyCount: number }>(
      `${chapterUrl(props.sourceId, props.page.id)}/history`,
      'DELETE',
    )
    detailCache.clear()
    items.value = []
    activeId.value = null
    activeDetail.value = null
    emit('history-changed', { pageId: props.page.id, historyCount: 0 })
    showToast('已清空本章历史快照', 'success')
  } catch (e) {
    error.value = e instanceof Error ? e.message : '清空历史快照失败'
  } finally {
    clearing.value = false
  }
}

function open() {
  if (!props.page) return
  if (dialog.value && !dialog.value.open) {
    dialog.value.showModal()
  }
  void loadList()
}

function close() {
  dialog.value?.close()
}

defineExpose({ open, close })
</script>
<template>
  <dialog
    ref="dialog"
    class="chapter-history-dialog"
    aria-label="章节历史版本"
    @click="($event.target === dialog) && close()"
  >
    <div class="dialog-shell">
      <header class="dialog-header">
        <div class="history-dialog-title">
          <AppIcon name="rotate-ccw" :size="16" />
          <h2>历史版本</h2>
          <span v-if="page" class="history-dialog-page-name" :title="page.title">{{ page.title }}</span>
        </div>
        <button type="button" class="btn-ghost history-dialog-close" @click="close">
          <span>关闭</span>
          <AppIcon name="close" :size="15" />
        </button>
      </header>

      <div class="history-dialog-body">
        <p v-if="error" role="alert" class="history-error">{{ error }}</p>

        <div v-if="loadingList" class="history-empty-state">
          <span class="spinner" aria-hidden="true" />
          <span>正在加载历史版本…</span>
        </div>

        <div v-else-if="!items.length" class="history-empty-state" data-testid="history-empty-state">
          <AppIcon name="rotate-ccw" :size="24" />
          <p>本章暂无历史版本记录。</p>
          <small>在编辑保存或 MCP 改写后，系统会自动留存最近 20 个历史快照。</small>
        </div>

        <div v-else class="history-layout">
          <aside class="history-timeline" aria-label="版本时间线">
            <div class="history-timeline-head">
              <span class="history-timeline-count">共 {{ items.length }} 个快照</span>
              <button
                v-if="items.length > 0"
                type="button"
                class="history-clear-btn"
                data-testid="history-clear-all-btn"
                :disabled="busy"
                title="清空本章全部历史快照（不影响当前正文）"
                @click="handleClearAll"
              >
                <AppIcon name="trash" :size="12" />
                <span>{{ clearing ? '清空中…' : '清空' }}</span>
              </button>
            </div>
            <div class="history-timeline-list">
              <div
                v-for="item in items"
                :key="item.id"
                class="history-item"
                :class="{ active: item.id === activeId }"
                data-testid="history-item"
              >
                <button
                  type="button"
                  class="history-item-select"
                  :aria-current="item.id === activeId ? 'true' : undefined"
                  @click="selectEntry(item.id)"
                >
                  <div class="history-item-top">
                    <span class="history-origin-badge" :data-origin="getOriginInfo(item.origin).tone">
                      {{ getOriginInfo(item.origin).label }}
                    </span>
                    <span class="history-item-rev">v{{ item.revision }}</span>
                  </div>
                  <strong class="history-item-title" :title="item.title">{{ item.title }}</strong>
                  <div class="history-item-meta">
                    <span>{{ formatTime(item.createdAt) }}</span>
                    <span>{{ item.charCount.toLocaleString() }} 字</span>
                  </div>
                </button>
                <button
                  type="button"
                  class="history-item-delete"
                  data-testid="history-item-delete-btn"
                  :disabled="busy"
                  :aria-label="`删除快照 v${item.revision}`"
                  title="删除此快照"
                  @click.stop="handleDeleteEntry(item)"
                >
                  <AppIcon name="trash" :size="13" />
                </button>
              </div>
            </div>
          </aside>

          <section class="history-preview-pane" aria-label="历史内容预览">
            <div v-if="activeItem" class="history-preview-bar">
              <div class="history-preview-meta">
                <strong :title="activeItem.title">{{ activeItem.title }}</strong>
                <small>
                  {{ formatTime(activeItem.createdAt) }} ·
                  {{ getOriginInfo(activeItem.origin).label }} ·
                  约 {{ activeItem.charCount.toLocaleString() }} 字符
                </small>
              </div>
              <div class="history-preview-actions">
                <button
                  type="button"
                  class="btn-ghost btn-sm history-delete-btn"
                  data-testid="history-delete-active-btn"
                  :disabled="busy || loadingDetail"
                  title="删除当前预览的历史快照（不影响当前正文）"
                  @click="handleDeleteEntry(activeItem)"
                >
                  <AppIcon name="trash" :size="14" />
                  <span>{{ deletingId === activeItem.id ? '删除中…' : '删除' }}</span>
                </button>
                <button
                  type="button"
                  class="btn-primary btn-sm history-restore-btn"
                  data-testid="history-restore-btn"
                  :disabled="busy || loadingDetail"
                  @click="handleRestore"
                >
                  <AppIcon name="rotate-ccw" :size="14" />
                  <span>{{ restoring ? '正在恢复…' : '恢复此版本' }}</span>
                </button>
              </div>
            </div>

            <div class="history-preview-scroll">
              <div v-if="loadingDetail" class="history-empty-state">
                <span class="spinner" aria-hidden="true" />
                <span>正在加载版本内容…</span>
              </div>
              <div
                v-show="!loadingDetail"
                ref="previewEl"
                class="snapshot history-preview-content"
              />
            </div>
          </section>
        </div>
      </div>
    </div>
  </dialog>
</template>
