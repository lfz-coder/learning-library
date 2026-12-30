<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { SourceConfig, SourceGroup } from '../types/library'
import type { ThemeMode } from '../composables/useTheme'
import { searchLibrary, type SearchCounts, type SearchDocType, type SearchHit } from '../lib/searchApi'
import { getSourceKindIcon, getSourceKindLabel, getSourceKindSearchText } from '../lib/sourceKinds'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import AppIcon, { type IconName } from './AppIcon.vue'

export type PaletteTab = 'all' | 'current' | 'notes' | 'commands'

export interface PaletteCommand {
  id: string
  label: string
  description: string
  icon: IconName
  keywords: string[]
  category: 'action' | 'theme'
  shortcut?: string
  previewTheme?: ThemeMode
  swatch?: { bg: string; accent: string; border: string }
  active?: boolean
  disabled?: boolean
}

const props = defineProps<{
  open: boolean
  sources: SourceConfig[]
  groups: SourceGroup[]
  activeSourceId: string
  activeSourceName: string
  currentTheme: ThemeMode
  commands: PaletteCommand[]
}>()

const emit = defineEmits<{
  close: []
  'select-source': [sourceId: string]
  'select-hit': [payload: { hit: SearchHit; query: string }]
  'run-command': [commandId: string]
  'preview-theme': [theme: ThemeMode]
  'select-theme': [theme: ThemeMode]
}>()

const TABS: Array<{ id: PaletteTab; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'current', label: '当前书' },
  { id: 'notes', label: '批注与笔记' },
  { id: 'commands', label: '命令' },
]

const inputRef = ref<HTMLInputElement>()
const listRef = ref<HTMLElement>()
const rawQuery = ref('')
const { sheetDragStyle, onHandlePointerDown } = useBottomSheetDrag({
  onClose: () => closePalette(),
})
const activeTab = ref<PaletteTab>('all')
const activeIndex = ref(0)
const searching = ref(false)
const searchError = ref('')
const indexing = ref(false)
const hits = ref<SearchHit[]>([])
const counts = ref<SearchCounts>({ all: 0, chapter: 0, note: 0, page_note: 0 })

let debounceTimer: number | null = null
let abortCtrl: AbortController | null = null
let previewOriginTheme: ThemeMode | null = null
let previewedTheme: ThemeMode | null = null
let suppressPreview = false

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

const isCommandPrefix = computed(() => rawQuery.value.trimStart().startsWith('>'))
const effectiveTab = computed<PaletteTab>(() => (isCommandPrefix.value ? 'commands' : activeTab.value))
const effectiveQuery = computed(() => {
  const trimmed = rawQuery.value.trim()
  return isCommandPrefix.value ? trimmed.replace(/^>+\s*/, '').trim() : trimmed
})

const groupNameMap = computed(() => {
  const map = new Map<string, string>()
  for (const g of props.groups) map.set(g.id, g.name)
  return map
})

const sortedSources = computed(() => {
  return [...props.sources].sort((a, b) => {
    const aPin = a.pinned ? 1 : 0
    const bPin = b.pinned ? 1 : 0
    if (aPin !== bPin) return bPin - aPin
    if (a.id === props.activeSourceId) return -1
    if (b.id === props.activeSourceId) return 1
    return 0
  })
})

function matchesLocal(needle: string, fields: string[]): boolean {
  if (!needle) return true
  const tokens = needle.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const hay = fields.join(' ').toLocaleLowerCase()
  return tokens.every(tok => hay.includes(tok))
}

const filteredSources = computed(() => {
  if (effectiveTab.value === 'commands' || effectiveTab.value === 'notes' || effectiveTab.value === 'current') {
    return []
  }
  const q = effectiveQuery.value
  const list = sortedSources.value
  if (!q) return list.slice(0, 6)
  return list
    .filter(s =>
      matchesLocal(q, [
        s.name,
        s.id,
        s.description || '',
        groupNameMap.value.get(s.groupId || '') || '',
        getSourceKindSearchText(s.kind),
      ]),
    )
    .slice(0, 5)
})

const filteredCommands = computed(() => {
  const q = effectiveQuery.value
  const available = props.commands.filter(c => !c.disabled)
  if (effectiveTab.value === 'commands') {
    if (!q) return available
    return available.filter(c => matchesLocal(q, [c.label, c.description, ...c.keywords]))
  }
  if (effectiveTab.value !== 'all') return []
  if (!q) {
    return available.filter(c => c.category === 'action').slice(0, 8)
  }
  return available
    .filter(c => matchesLocal(q, [c.label, c.description, ...c.keywords]))
    .slice(0, 6)
})

type PaletteItem =
  | { kind: 'source'; key: string; section: string; source: SourceConfig }
  | { kind: 'hit'; key: string; section: string; hit: SearchHit }
  | { kind: 'command'; key: string; section: string; command: PaletteCommand }

interface PaletteSection {
  title: string
  items: Array<PaletteItem & { flatIndex: number }>
}

const flatItems = computed<PaletteItem[]>(() => {
  const out: PaletteItem[] = []
  const q = effectiveQuery.value
  if (!q && effectiveTab.value !== 'commands') {
    for (const s of filteredSources.value) {
      out.push({ kind: 'source', key: `src:${s.id}`, section: '置顶常读 · 资料源快切', source: s })
    }
    for (const c of filteredCommands.value) {
      out.push({ kind: 'command', key: `cmd:${c.id}`, section: '高频快捷命令', command: c })
    }
    return out
  }

  if (effectiveTab.value === 'commands') {
    for (const c of filteredCommands.value) {
      out.push({
        kind: 'command',
        key: `cmd:${c.id}`,
        section: c.category === 'theme' ? '阅读主题（悬停或方向键预览）' : '快捷命令',
        command: c,
      })
    }
    return out
  }

  for (const h of hits.value) {
    const section =
      h.docType === 'chapter'
        ? '章节正文'
        : h.docType === 'note'
          ? '划词标注 · 便利贴'
          : '章节学习笔记'
    out.push({
      kind: 'hit',
      key: `hit:${h.docType}:${h.sourceId}:${h.pageId}:${h.itemId || ''}`,
      section,
      hit: h,
    })
  }
  for (const s of filteredSources.value) {
    out.push({ kind: 'source', key: `src:${s.id}`, section: '资料源', source: s })
  }
  for (const c of filteredCommands.value) {
    out.push({
      kind: 'command',
      key: `cmd:${c.id}`,
      section: c.category === 'theme' ? '阅读主题（预览）' : '快捷命令',
      command: c,
    })
  }
  return out
})

const sections = computed<PaletteSection[]>(() => {
  const map = new Map<string, Array<PaletteItem & { flatIndex: number }>>()
  flatItems.value.forEach((item, flatIndex) => {
    const arr = map.get(item.section)
    const entry = { ...item, flatIndex }
    if (arr) arr.push(entry)
    else map.set(item.section, [entry])
  })
  return Array.from(map.entries()).map(([title, items]) => ({ title, items }))
})

interface TextSegment {
  text: string
  mark: boolean
}

function segmentByRanges(text: string, ranges?: Array<[number, number]>): TextSegment[] {
  if (!text) return []
  if (!ranges || !ranges.length) return [{ text, mark: false }]
  const segs: TextSegment[] = []
  let cursor = 0
  for (const [rawStart, rawEnd] of ranges) {
    const start = Math.max(0, Math.min(text.length, rawStart))
    const end = Math.max(start, Math.min(text.length, rawEnd))
    if (start > cursor) segs.push({ text: text.slice(cursor, start), mark: false })
    if (end > start) segs.push({ text: text.slice(start, end), mark: true })
    cursor = Math.max(cursor, end)
  }
  if (cursor < text.length) segs.push({ text: text.slice(cursor), mark: false })
  return segs
}

function segmentByTerms(text: string, query: string): TextSegment[] {
  if (!text) return []
  const q = query.trim()
  if (!q) return [{ text, mark: false }]
  const terms = (q.match(/[\u3400-\u9fff\uf900-\ufaff]+|[A-Za-z0-9+#_]+/g) || [])
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  if (!terms.length) return [{ text, mark: false }]
  const low = text.toLocaleLowerCase()
  const raw: Array<[number, number]> = []
  for (const term of terms) {
    const needle = term.toLocaleLowerCase()
    let pos = 0
    while (true) {
      const idx = low.indexOf(needle, pos)
      if (idx < 0) break
      raw.push([idx, idx + needle.length])
      pos = idx + Math.max(1, needle.length)
    }
  }
  if (!raw.length) return [{ text, mark: false }]
  raw.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: Array<[number, number]> = [raw[0]]
  for (let i = 1; i < raw.length; i++) {
    const prev = merged[merged.length - 1]
    if (raw[i][0] <= prev[1]) prev[1] = Math.max(prev[1], raw[i][1])
    else merged.push(raw[i])
  }
  return segmentByRanges(text, merged)
}

function restoreThemePreview() {
  if (previewOriginTheme !== null && previewedTheme !== null) {
    emit('preview-theme', previewOriginTheme)
  }
  previewOriginTheme = null
  previewedTheme = null
}

function applyThemePreview(item: PaletteItem | undefined) {
  if (!props.open || suppressPreview) return
  if (item && item.kind === 'command' && item.command.previewTheme) {
    if (previewOriginTheme === null) {
      previewOriginTheme = props.currentTheme
    }
    if (previewedTheme !== item.command.previewTheme) {
      previewedTheme = item.command.previewTheme
      emit('preview-theme', item.command.previewTheme)
    }
    return
  }
  if (previewOriginTheme !== null && previewedTheme !== null) {
    previewedTheme = null
    emit('preview-theme', previewOriginTheme)
  }
}

function cancelSearch() {
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (abortCtrl) {
    abortCtrl.abort()
    abortCtrl = null
  }
}

function scheduleRemoteSearch() {
  cancelSearch()
  const q = effectiveQuery.value
  const tab = effectiveTab.value
  if (!props.open || !q || tab === 'commands') {
    hits.value = []
    counts.value = { all: 0, chapter: 0, note: 0, page_note: 0 }
    searching.value = false
    searchError.value = ''
    indexing.value = false
    return
  }
  searching.value = true
  searchError.value = ''
  debounceTimer = window.setTimeout(() => {
    debounceTimer = null
    const ctrl = new AbortController()
    abortCtrl = ctrl
    const types: SearchDocType[] | undefined = tab === 'notes' ? ['note', 'page_note'] : undefined
    const sourceId = tab === 'current' ? props.activeSourceId : undefined
    searchLibrary({ q, types, sourceId, limit: 30 }, ctrl.signal)
      .then(res => {
        if (ctrl.signal.aborted) return
        hits.value = res.items
        counts.value = res.counts
        indexing.value = res.indexing
        searching.value = false
      })
      .catch(err => {
        if (ctrl.signal.aborted) return
        searching.value = false
        searchError.value = err instanceof Error ? err.message : '检索失败'
      })
  }, 140)
}

watch(
  () => props.open,
  opened => {
    if (opened) {
      rawQuery.value = ''
      activeTab.value = 'all'
      activeIndex.value = 0
      hits.value = []
      counts.value = { all: 0, chapter: 0, note: 0, page_note: 0 }
      searchError.value = ''
      indexing.value = false
      previewOriginTheme = null
      previewedTheme = null
      suppressPreview = false
      void nextTick(() => {
        inputRef.value?.focus()
        inputRef.value?.select()
      })
    } else {
      suppressPreview = true
      cancelSearch()
      restoreThemePreview()
    }
  },
)

watch([effectiveQuery, effectiveTab], () => {
  activeIndex.value = 0
  scheduleRemoteSearch()
})

watch(flatItems, items => {
  if (!items.length) {
    activeIndex.value = 0
    applyThemePreview(undefined)
    return
  }
  if (activeIndex.value >= items.length) {
    activeIndex.value = 0
  }
  applyThemePreview(items[activeIndex.value])
})

function onItemHover(idx: number) {
  activeIndex.value = idx
  applyThemePreview(flatItems.value[idx])
}

watch(activeIndex, idx => {
  const item = flatItems.value[idx]
  applyThemePreview(item)
  void nextTick(() => {
    const el = listRef.value?.querySelector(`[data-palette-index="${idx}"]`)
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: 'nearest' })
    }
  })
})

function closePalette() {
  suppressPreview = true
  restoreThemePreview()
  emit('close')
}

function executeItem(item: PaletteItem | undefined) {
  if (!item) return
  suppressPreview = true
  if (item.kind === 'source') {
    restoreThemePreview()
    emit('select-source', item.source.id)
    emit('close')
    return
  }
  if (item.kind === 'hit') {
    restoreThemePreview()
    emit('select-hit', { hit: item.hit, query: effectiveQuery.value })
    emit('close')
    return
  }
  if (item.command.previewTheme) {
    previewOriginTheme = null
    previewedTheme = null
    emit('select-theme', item.command.previewTheme)
    emit('close')
    return
  }
  restoreThemePreview()
  emit('run-command', item.command.id)
  emit('close')
}

function selectTab(tab: PaletteTab) {
  if (isCommandPrefix.value && tab !== 'commands') {
    rawQuery.value = effectiveQuery.value
  }
  activeTab.value = tab
  inputRef.value?.focus()
}

function cycleTab(dir: 1 | -1) {
  const currentIdx = TABS.findIndex(t => t.id === effectiveTab.value)
  const nextIdx = (currentIdx + dir + TABS.length) % TABS.length
  selectTab(TABS[nextIdx].id)
}

function onKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    closePalette()
    return
  }
  if (event.key === 'Tab') {
    event.preventDefault()
    cycleTab(event.shiftKey ? -1 : 1)
    return
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    if (!flatItems.value.length) return
    activeIndex.value = (activeIndex.value + 1) % flatItems.value.length
    return
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    if (!flatItems.value.length) return
    activeIndex.value = (activeIndex.value - 1 + flatItems.value.length) % flatItems.value.length
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    executeItem(flatItems.value[activeIndex.value])
  }
}

function tabCount(tab: PaletteTab): number | null {
  if (!effectiveQuery.value || effectiveTab.value === 'commands') return null
  if (tab === 'all') return counts.value.all
  if (tab === 'notes') return counts.value.note + counts.value.page_note
  return null
}

function docTypeLabel(type: SearchDocType, meta?: Record<string, unknown>): string {
  if (type === 'chapter') return '章节'
  if (type === 'page_note') return '学习笔记'
  if (meta?.cloze) return '挖空'
  if (meta?.hasContent) return '便利贴'
  return '高亮'
}

function docTypeIcon(type: SearchDocType): IconName {
  if (type === 'chapter') return 'file-text'
  if (type === 'page_note') return 'book-open'
  return 'highlighter'
}

onBeforeUnmount(() => {
  cancelSearch()
  restoreThemePreview()
})
</script>
<template>
  <Teleport to="body">
    <Transition name="cmdk-fade">
      <div
        v-if="open"
        class="cmdk-backdrop"
        role="presentation"
        @mousedown.self="closePalette"
      >
        <div
          class="cmdk-dialog"
          :style="sheetDragStyle"
          role="dialog"
          aria-modal="true"
          aria-label="全库检索与快捷命令"
          @keydown="onKeydown"
        >
          <div class="mobile-sheet-grabber-wrap" @pointerdown="onHandlePointerDown">
            <span class="mobile-sheet-grabber" aria-hidden="true" />
          </div>
          <!-- Input Bar -->
          <div class="cmdk-input-row">
            <AppIcon :name="effectiveTab === 'commands' ? 'terminal' : 'search'" :size="17" class="cmdk-lead-icon" />
            <input
              ref="inputRef"
              v-model="rawQuery"
              type="text"
              class="cmdk-input"
              autocomplete="off"
              autocorrect="off"
              spellcheck="false"
              aria-label="搜索全库章节、批注、笔记或输入 > 执行命令"
              placeholder="搜索全库章节、批注与学习笔记，或输入 > 执行命令…"
            />
            <button
              v-if="rawQuery"
              type="button"
              class="cmdk-clear-btn"
              aria-label="清空搜索"
              @click="rawQuery = ''; inputRef?.focus()"
            >
              <AppIcon name="close" :size="14" />
            </button>
            <kbd class="cmdk-esc-kbd">ESC</kbd>
          </div>

          <!-- Fixed-height Filter Tabs (zero vertical shift) -->
          <div class="cmdk-tabs" role="tablist" aria-label="检索范围筛选">
            <button
              v-for="tab in TABS"
              :key="tab.id"
              type="button"
              role="tab"
              class="cmdk-tab"
              :class="{ active: effectiveTab === tab.id }"
              :aria-selected="effectiveTab === tab.id"
              @click="selectTab(tab.id)"
            >
              <span>{{ tab.label }}</span>
              <span v-if="tabCount(tab.id) !== null" class="cmdk-tab-count">{{ tabCount(tab.id) }}</span>
            </button>
            <span v-if="effectiveTab === 'current' && activeSourceName" class="cmdk-scope-hint" :title="activeSourceName">
              {{ activeSourceName }}
            </span>
          </div>

          <!-- Results List -->
          <div ref="listRef" class="cmdk-body" role="listbox">
            <div v-if="searchError" class="cmdk-empty" role="alert">
              <AppIcon name="alert" :size="18" />
              <span>{{ searchError }}</span>
            </div>

            <template v-else-if="sections.length">
              <div v-for="sec in sections" :key="sec.title" class="cmdk-section">
                <div class="cmdk-section-title">{{ sec.title }}</div>
                <button
                  v-for="item in sec.items"
                  :key="item.key"
                  type="button"
                  role="option"
                  class="cmdk-item"
                  :class="{ active: activeIndex === item.flatIndex }"
                  :aria-selected="activeIndex === item.flatIndex"
                  :data-palette-index="item.flatIndex"
                  @mouseenter="onItemHover(item.flatIndex)"
                  @click="executeItem(item)"
                >
                  <!-- Source item -->
                  <template v-if="item.kind === 'source'">
                    <span class="cmdk-item-icon">
                      <AppIcon :name="item.source.pinned ? 'pin' : getSourceKindIcon(item.source.kind)" :size="15" />
                    </span>
                    <div class="cmdk-item-main">
                      <div class="cmdk-item-head">
                        <span class="cmdk-item-title">
                          <template v-for="(seg, idx) in segmentByTerms(item.source.name, effectiveQuery)" :key="idx">
                            <mark v-if="seg.mark" class="cmdk-mark">{{ seg.text }}</mark>
                            <template v-else>{{ seg.text }}</template>
                          </template>
                        </span>
                        <span v-if="item.source.id === activeSourceId" class="cmdk-badge cmdk-badge-accent">当前</span>
                        <span class="cmdk-badge">{{ getSourceKindLabel(item.source.kind) }}</span>
                        <span v-if="item.source.groupId && groupNameMap.get(item.source.groupId)" class="cmdk-badge">
                          {{ groupNameMap.get(item.source.groupId) }}
                        </span>
                      </div>
                      <div v-if="item.source.description" class="cmdk-item-sub">{{ item.source.description }}</div>
                    </div>
                    <span class="cmdk-item-trail">切换</span>
                  </template>

                  <!-- Search Hit item -->
                  <template v-else-if="item.kind === 'hit'">
                    <span class="cmdk-item-icon" :data-doc-type="item.hit.docType">
                      <AppIcon :name="docTypeIcon(item.hit.docType)" :size="15" />
                    </span>
                    <div class="cmdk-item-main">
                      <div class="cmdk-item-head">
                        <span class="cmdk-item-title">
                          <template v-for="(seg, idx) in segmentByTerms(item.hit.title || '未命名章节', effectiveQuery)" :key="idx">
                            <mark v-if="seg.mark" class="cmdk-mark">{{ seg.text }}</mark>
                            <template v-else>{{ seg.text }}</template>
                          </template>
                        </span>
                        <span class="cmdk-badge" :data-doc-type="item.hit.docType">
                          {{ docTypeLabel(item.hit.docType, item.hit.meta) }}
                        </span>
                        <span
                          v-if="typeof item.hit.videoTimestamp === 'number'"
                          class="cmdk-video-ts-badge"
                          data-testid="search-video-ts"
                          :title="`点击跳转到视频 ${item.hit.videoTimestampText || ''}`"
                        >
                          ▶ {{ item.hit.videoTimestampText }}
                        </span>
                        <span class="cmdk-source-pill">{{ item.hit.sourceName }}</span>
                      </div>
                      <div v-if="item.hit.snippet" class="cmdk-item-snippet">
                        <template v-for="(seg, idx) in segmentByRanges(item.hit.snippet, item.hit.highlights)" :key="idx">
                          <mark v-if="seg.mark" class="cmdk-mark">{{ seg.text }}</mark>
                          <template v-else>{{ seg.text }}</template>
                        </template>
                      </div>
                      <div
                        v-if="item.hit.docType === 'note' && Array.isArray(item.hit.meta?.tags) && item.hit.meta.tags.length"
                        class="cmdk-item-tags"
                      >
                        <span v-for="t in item.hit.meta.tags.slice(0, 4)" :key="String(t)" class="cmdk-tag">#{{ t }}</span>
                      </div>
                    </div>
                  </template>

                  <!-- Command item -->
                  <template v-else>
                    <span class="cmdk-item-icon">
                      <span
                        v-if="item.command.swatch"
                        class="cmdk-theme-swatch"
                        :style="{
                          background: item.command.swatch.bg,
                          borderColor: item.command.swatch.border,
                        }"
                      >
                        <span class="cmdk-theme-swatch-dot" :style="{ background: item.command.swatch.accent }" />
                      </span>
                      <AppIcon v-else :name="item.command.icon" :size="15" />
                    </span>
                    <div class="cmdk-item-main">
                      <div class="cmdk-item-head">
                        <span class="cmdk-item-title">
                          <template v-for="(seg, idx) in segmentByTerms(item.command.label, effectiveQuery)" :key="idx">
                            <mark v-if="seg.mark" class="cmdk-mark">{{ seg.text }}</mark>
                            <template v-else>{{ seg.text }}</template>
                          </template>
                        </span>
                        <span v-if="item.command.active" class="cmdk-badge cmdk-badge-accent">当前</span>
                      </div>
                      <div v-if="item.command.description" class="cmdk-item-sub">{{ item.command.description }}</div>
                    </div>
                    <kbd v-if="item.command.shortcut" class="cmdk-shortcut-kbd">{{ item.command.shortcut }}</kbd>
                  </template>
                </button>
              </div>
            </template>

            <div v-else-if="searching" class="cmdk-empty">
              <span>正在检索全库内容…</span>
            </div>

            <div v-else class="cmdk-empty">
              <AppIcon name="search" :size="18" />
              <span>未找到与「{{ effectiveQuery }}」匹配的内容</span>
            </div>
          </div>

          <!-- Footer Status & Hints -->
          <div class="cmdk-footer">
            <div class="cmdk-footer-hints">
              <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
              <span><kbd>↵</kbd> 确认</span>
              <span><kbd>Tab</kbd> 切换分类</span>
              <span><kbd>&gt;</kbd> 命令模式</span>
            </div>
            <div class="cmdk-footer-status">
              <span v-if="indexing" class="cmdk-indexing-status">
                <span class="cmdk-indexing-dot" />
                正在后台建立全文索引…
              </span>
              <span v-else-if="searching" class="cmdk-muted-status">检索中…</span>
              <span v-else class="cmdk-muted-status">{{ isMac ? '⌘K' : 'Ctrl K' }}</span>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
