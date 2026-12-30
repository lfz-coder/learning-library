<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { SourceConfig, SourceGroup } from '../types/library'
import {
  BUILTIN_SOURCE_KINDS,
  getSourceKindIcon,
  getSourceKindLabel,
  getSourceKindSearchText,
  normalizeSourceKind,
} from '../lib/sourceKinds'
import AppIcon from './AppIcon.vue'

type HomeLayoutMode = 'grid' | 'list'

const LAYOUT_STORAGE_KEY = 'koma.homeLayoutMode'

function readSavedLayout(): HomeLayoutMode {
  try {
    const v = localStorage.getItem(LAYOUT_STORAGE_KEY)
    return v === 'list' ? 'list' : 'grid'
  } catch {
    return 'grid'
  }
}

const props = withDefaults(
  defineProps<{
    sources: SourceConfig[]
    groups?: SourceGroup[]
    activeSource?: SourceConfig | null
    currentChapterTitle?: string
    currentProgress?: number
    reviewDueCount?: number
    isBusy?: (sourceId: string) => boolean
  }>(),
  {
    groups: () => [],
    activeSource: null,
    currentChapterTitle: '',
    currentProgress: 0,
    reviewDueCount: 0,
    isBusy: () => false,
  },
)

const emit = defineEmits<{
  'open-source': [id: string]
  'continue-reading': []
  'open-review': []
  'open-manager': []
  'toggle-pin': [id: string, pinned: boolean]
}>()

const selectedShelf = ref<string>('all')
const selectedKind = ref<string>('all')
const search = ref('')
const layoutMode = ref<HomeLayoutMode>(readSavedLayout())

watch(layoutMode, mode => {
  try {
    localStorage.setItem(LAYOUT_STORAGE_KEY, mode)
  } catch {
    // ignore storage errors
  }
})

const groupMap = computed(() => new Map(props.groups.map(g => [g.id, g])))

function sourceGroup(s: SourceConfig): SourceGroup | null {
  return s.groupId ? (groupMap.value.get(s.groupId) ?? null) : null
}

const pinnedSources = computed(() =>
  [...props.sources]
    .filter(s => !!s.pinned)
    .sort((a, b) => (b.pinnedAt || '').localeCompare(a.pinnedAt || '')),
)

const shelfCounts = computed(() => {
  const counts = new Map<string, number>()
  let ungrouped = 0
  for (const s of props.sources) {
    if (s.groupId && groupMap.value.has(s.groupId)) {
      counts.set(s.groupId, (counts.get(s.groupId) ?? 0) + 1)
    } else {
      ungrouped += 1
    }
  }
  return { counts, ungrouped }
})

const shelfScopedSources = computed(() => {
  const shelf = selectedShelf.value
  return props.sources.filter(s => {
    if (shelf === 'all') return true
    if (shelf === 'pinned') return !!s.pinned
    if (shelf === 'ungrouped') return !sourceGroup(s)
    return s.groupId === shelf
  })
})

const availableKindFilters = computed(() => {
  const counts = new Map<string, number>()
  for (const s of shelfScopedSources.value) {
    const k = normalizeSourceKind(s.kind)
    counts.set(k, (counts.get(k) ?? 0) + 1)
  }
  const ordered: Array<{ value: string; label: string; icon: ReturnType<typeof getSourceKindIcon>; count: number }> = []
  for (const meta of BUILTIN_SOURCE_KINDS) {
    const count = counts.get(meta.value) ?? 0
    if (count > 0) {
      ordered.push({ value: meta.value, label: meta.label, icon: meta.icon, count })
      counts.delete(meta.value)
    }
  }
  for (const [k, count] of counts.entries()) {
    ordered.push({ value: k, label: getSourceKindLabel(k), icon: getSourceKindIcon(k), count })
  }
  return ordered
})

const filteredSources = computed(() => {
  const term = search.value.trim().toLocaleLowerCase()
  const kindFilter = selectedKind.value
  const list = shelfScopedSources.value.filter(s => {
    if (kindFilter !== 'all' && normalizeSourceKind(s.kind) !== kindFilter) return false
    if (!term) return true
    return (
      s.name +
      ' ' +
      (s.description || '') +
      ' ' +
      (sourceGroup(s)?.name || '') +
      ' ' +
      getSourceKindSearchText(s.kind)
    )
      .toLocaleLowerCase()
      .includes(term)
  })
  const pinned: SourceConfig[] = []
  const regular: SourceConfig[] = []
  for (const s of list) {
    if (s.pinned) pinned.push(s)
    else regular.push(s)
  }
  pinned.sort((a, b) => (b.pinnedAt || '').localeCompare(a.pinnedAt || ''))
  return [...pinned, ...regular]
})

const currentShelfTitle = computed(() => {
  if (selectedShelf.value === 'all') return '全部资料'
  if (selectedShelf.value === 'pinned') return '置顶常读'
  if (selectedShelf.value === 'ungrouped') return '未分组'
  return groupMap.value.get(selectedShelf.value)?.name || '全部资料'
})

const hasActiveFilter = computed(
  () => !!search.value.trim() || selectedKind.value !== 'all' || selectedShelf.value !== 'all',
)

function hostHint(url: string): string {
  if (!url) return ''
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

function coverMonogram(name: string): string {
  const trimmed = (name || '').trim()
  if (!trimmed) return '阅'
  return trimmed.slice(0, 1).toUpperCase()
}

function selectShelf(shelf: string) {
  selectedShelf.value = shelf
  if (selectedKind.value !== 'all') {
    const hasKind = shelfScopedSources.value.some(s => normalizeSourceKind(s.kind) === selectedKind.value)
    if (!hasKind) selectedKind.value = 'all'
  }
}

function resetFilters() {
  search.value = ''
  selectedKind.value = 'all'
  selectedShelf.value = 'all'
}
</script>

<template>
  <main class="home-shelf" data-testid="home-shelf" aria-label="书房首页">
    <!-- Left Persistent Shelf Navigation -->
    <aside class="home-sidebar" aria-label="书房导航">
      <div class="home-nav-section">
        <div class="home-nav-heading">书房</div>
        <div class="home-nav-list" role="tablist" aria-label="书房视图切换">
          <button
            type="button"
            role="tab"
            class="home-nav-item"
            :class="{ active: selectedShelf === 'all' }"
            :aria-selected="selectedShelf === 'all'"
            @click="selectShelf('all')"
          >
            <span class="home-nav-item-left">
              <AppIcon name="book-open" :size="14" />
              <span class="home-nav-item-label">全部资料</span>
            </span>
            <span class="home-nav-item-count">{{ sources.length }}</span>
          </button>

          <button
            type="button"
            role="tab"
            class="home-nav-item"
            :class="{ active: selectedShelf === 'pinned' }"
            :aria-selected="selectedShelf === 'pinned'"
            @click="selectShelf('pinned')"
          >
            <span class="home-nav-item-left">
              <AppIcon name="pin" :size="14" />
              <span class="home-nav-item-label">置顶常读</span>
            </span>
            <span class="home-nav-item-count">{{ pinnedSources.length }}</span>
          </button>

          <button
            type="button"
            class="home-nav-item"
            :class="{ 'has-due': reviewDueCount > 0 }"
            @click="emit('open-review')"
          >
            <span class="home-nav-item-left">
              <AppIcon name="flag" :size="14" />
              <span class="home-nav-item-label">复习中心</span>
            </span>
            <span class="home-nav-item-count" :class="{ 'is-due': reviewDueCount > 0 }">
              {{ reviewDueCount > 0 ? `${reviewDueCount > 99 ? '99+' : reviewDueCount} 待复习` : '已清空' }}
            </span>
          </button>
        </div>
      </div>

      <div v-if="groups.length > 0" class="home-nav-section home-nav-shelves">
        <div class="home-nav-heading">书架分组</div>
        <div class="home-nav-list" role="tablist" aria-label="书架分组筛选">
          <button
            v-for="g in groups"
            :key="g.id"
            type="button"
            role="tab"
            class="home-nav-item"
            :class="{ active: selectedShelf === g.id }"
            :aria-selected="selectedShelf === g.id"
            @click="selectShelf(g.id)"
          >
            <span class="home-nav-item-left">
              <AppIcon name="folder" :size="14" />
              <span class="home-nav-item-label" :title="g.name">{{ g.name }}</span>
            </span>
            <span class="home-nav-item-count">{{ shelfCounts.counts.get(g.id) ?? 0 }}</span>
          </button>

          <button
            v-if="shelfCounts.ungrouped > 0"
            type="button"
            role="tab"
            class="home-nav-item"
            :class="{ active: selectedShelf === 'ungrouped' }"
            :aria-selected="selectedShelf === 'ungrouped'"
            @click="selectShelf('ungrouped')"
          >
            <span class="home-nav-item-left">
              <AppIcon name="folder" :size="14" />
              <span class="home-nav-item-label">未分组</span>
            </span>
            <span class="home-nav-item-count">{{ shelfCounts.ungrouped }}</span>
          </button>
        </div>
      </div>

      <div v-if="availableKindFilters.length > 0" class="home-nav-section">
        <div class="home-nav-heading">按类型筛选</div>
        <div class="home-kind-list" role="group" aria-label="按内容类型筛选">
          <button
            type="button"
            class="home-kind-chip"
            :class="{ active: selectedKind === 'all' }"
            :aria-pressed="selectedKind === 'all'"
            @click="selectedKind = 'all'"
          >
            <span>全部类型</span>
          </button>
          <button
            v-for="item in availableKindFilters"
            :key="item.value"
            type="button"
            class="home-kind-chip"
            :class="{ active: selectedKind === item.value }"
            :data-kind="item.value"
            :aria-pressed="selectedKind === item.value"
            @click="selectedKind = selectedKind === item.value ? 'all' : item.value"
          >
            <span class="home-kind-dot" aria-hidden="true" />
            <span>{{ item.label }}</span>
            <span class="home-kind-count">{{ item.count }}</span>
          </button>
        </div>
      </div>

      <div class="home-sidebar-foot">
        <button type="button" class="home-sidebar-add-btn" @click="emit('open-manager')">
          <AppIcon name="plus" :size="14" />
          <span>导入或管理资料</span>
        </button>
      </div>
    </aside>

    <!-- Right Reading Desk -->
    <div class="home-main">
      <div class="home-main-inner">
        <!-- Sleek Continue Reading Ribbon with Tactile Book-Spine Mini Cover -->
        <article
          v-if="activeSource"
          class="home-resume-card"
          :data-kind="normalizeSourceKind(activeSource.kind)"
          data-testid="home-continue-card"
          tabindex="0"
          role="button"
          :aria-label="`继续阅读 ${activeSource.name}`"
          @click="emit('continue-reading')"
          @keydown.enter.prevent="emit('continue-reading')"
          @keydown.space.prevent="emit('continue-reading')"
        >
          <div class="home-resume-left">
            <div class="home-mini-cover" aria-hidden="true">
              <span class="home-mini-cover-kind">{{ getSourceKindLabel(activeSource.kind) }}</span>
              <span class="home-mini-cover-glyph">{{ coverMonogram(activeSource.name) }}</span>
            </div>

            <div class="home-resume-meta">
              <div class="home-resume-kicker">
                <strong>继续阅读</strong>
                <template v-if="sourceGroup(activeSource)">
                  <span class="home-kicker-sep">·</span>
                  <span>{{ sourceGroup(activeSource)?.name }}</span>
                </template>
              </div>
              <h1 class="home-resume-title">{{ activeSource.name }}</h1>
              <p class="home-resume-sub">
                <template v-if="currentChapterTitle">上次读到：{{ currentChapterTitle }}</template>
                <template v-else-if="activeSource.description">{{ activeSource.description }}</template>
                <template v-else>点击立即回到沉浸式阅读与批注工作台</template>
              </p>
            </div>
          </div>

          <div class="home-resume-right">
            <div v-if="currentProgress > 0" class="home-progress-block">
              <span class="home-progress-label">本章 {{ Math.round(currentProgress) }}%</span>
              <div class="home-progress-track">
                <div
                  class="home-progress-fill"
                  :style="{ width: `${Math.min(100, Math.max(0, currentProgress))}%` }"
                />
              </div>
            </div>
            <span class="home-resume-cta">
              <span>继续阅读</span>
              <AppIcon name="arrow-right" :size="14" />
            </span>
          </div>
        </article>

        <!-- Desk Header: Title + Inline Filter + Grid/List Toggle -->
        <header class="home-desk-head">
          <div class="home-desk-title-wrap">
            <h2 class="home-desk-title">{{ currentShelfTitle }}</h2>
            <span class="home-desk-count">{{ filteredSources.length }} 份</span>
            <button
              v-if="selectedKind !== 'all'"
              type="button"
              class="home-active-filter-chip"
              @click="selectedKind = 'all'"
            >
              <span>{{ getSourceKindLabel(selectedKind) }}</span>
              <AppIcon name="close" :size="11" />
            </button>
          </div>

          <div class="home-desk-controls">
            <div class="search-box home-search-box">
              <AppIcon name="search" :size="13" />
              <input
                v-model="search"
                type="search"
                aria-label="搜索书房资料"
                placeholder="筛选当前书架…"
              />
            </div>

            <div class="home-view-switch" role="group" aria-label="切换展示视图">
              <button
                type="button"
                class="home-view-btn"
                :class="{ active: layoutMode === 'grid' }"
                :aria-pressed="layoutMode === 'grid'"
                title="卡片网格视图"
                aria-label="卡片网格视图"
                @click="layoutMode = 'grid'"
              >
                <AppIcon name="layout-grid" :size="14" />
              </button>
              <button
                type="button"
                class="home-view-btn"
                :class="{ active: layoutMode === 'list' }"
                :aria-pressed="layoutMode === 'list'"
                title="紧凑列表视图"
                aria-label="紧凑列表视图"
                @click="layoutMode = 'list'"
              >
                <AppIcon name="list" :size="14" />
              </button>
            </div>
          </div>
        </header>

        <!-- Empty State -->
        <div v-if="!filteredSources.length" class="home-empty">
          <AppIcon name="book-open" :size="24" />
          <p>
            {{
              hasActiveFilter
                ? selectedShelf === 'pinned' && !search.trim() && selectedKind === 'all'
                  ? '还没有置顶常读的资料，在任意卡片右上角点击图钉即可置顶'
                  : '当前筛选条件下没有匹配的资料'
                : '书房还没有资料，先添加一本吧'
            }}
          </p>
          <button v-if="hasActiveFilter" type="button" class="btn-sm" @click="resetFilters">
            查看全部资料
          </button>
          <button v-else type="button" class="btn-primary btn-sm" @click="emit('open-manager')">
            添加资料
          </button>
        </div>

        <!-- Grid View (Default) -->
        <div
          v-else-if="layoutMode === 'grid'"
          class="home-card-grid"
          data-testid="home-card-grid"
        >
          <article
            v-for="s in filteredSources"
            :key="s.id"
            class="home-book-card"
            :class="{ 'is-active': activeSource?.id === s.id, 'is-pinned': !!s.pinned }"
            :data-kind="normalizeSourceKind(s.kind)"
            :data-source-id="s.id"
            tabindex="0"
            role="button"
            :aria-label="`打开 ${s.name}`"
            @click="emit('open-source', s.id)"
            @keydown.enter.prevent="emit('open-source', s.id)"
            @keydown.space.prevent="emit('open-source', s.id)"
          >
            <div class="home-book-top">
              <span class="home-book-kind" :data-kind="normalizeSourceKind(s.kind)">
                <AppIcon :name="getSourceKindIcon(s.kind)" :size="12" />
                <span>{{ getSourceKindLabel(s.kind) }}</span>
              </span>

              <div class="home-book-top-right">
                <span v-if="isBusy(s.id)" class="home-book-badge">导入中…</span>
                <span v-else-if="activeSource?.id === s.id" class="home-book-badge">在读</span>
                <button
                  type="button"
                  class="home-book-pin-btn"
                  :class="{ pinned: !!s.pinned }"
                  :aria-label="s.pinned ? `取消置顶 ${s.name}` : `置顶 ${s.name}`"
                  :title="s.pinned ? '取消置顶' : '置顶常读'"
                  @click.stop="emit('toggle-pin', s.id, !s.pinned)"
                >
                  <AppIcon name="pin" :size="13" />
                </button>
              </div>
            </div>

            <h3 class="home-book-title" :title="s.name">{{ s.name }}</h3>
            <p class="home-book-desc">
              {{ s.description || hostHint(s.homepage) || '本地自建资料库' }}
            </p>

            <div class="home-book-foot">
              <span class="home-book-shelf" :class="{ 'is-muted': !sourceGroup(s) }">
                {{ sourceGroup(s)?.name || '未分组' }}
              </span>
              <span class="home-book-open-hint">
                <span>进入阅读</span>
                <AppIcon name="arrow-right" :size="12" />
              </span>
            </div>
          </article>
        </div>

        <!-- Compact List View (Direction C style) -->
        <div
          v-else
          class="home-list-table"
          data-testid="home-card-grid"
        >
          <article
            v-for="s in filteredSources"
            :key="s.id"
            class="home-book-card home-book-row"
            :class="{ 'is-active': activeSource?.id === s.id, 'is-pinned': !!s.pinned }"
            :data-kind="normalizeSourceKind(s.kind)"
            :data-source-id="s.id"
            tabindex="0"
            role="button"
            :aria-label="`打开 ${s.name}`"
            @click="emit('open-source', s.id)"
            @keydown.enter.prevent="emit('open-source', s.id)"
            @keydown.space.prevent="emit('open-source', s.id)"
          >
            <span class="home-book-kind" :data-kind="normalizeSourceKind(s.kind)">
              <AppIcon :name="getSourceKindIcon(s.kind)" :size="12" />
              <span>{{ getSourceKindLabel(s.kind) }}</span>
            </span>

            <div class="home-row-title-cell">
              <span class="home-row-title" :title="s.name">{{ s.name }}</span>
              <span v-if="isBusy(s.id)" class="home-book-badge">导入中…</span>
              <span v-else-if="activeSource?.id === s.id" class="home-book-badge">在读</span>
            </div>

            <span class="home-row-desc">
              {{ s.description || hostHint(s.homepage) || '本地自建资料库' }}
            </span>

            <span class="home-row-shelf">
              {{ sourceGroup(s)?.name || '未分组' }}
            </span>

            <div class="home-row-actions">
              <button
                type="button"
                class="home-book-pin-btn"
                :class="{ pinned: !!s.pinned }"
                :aria-label="s.pinned ? `取消置顶 ${s.name}` : `置顶 ${s.name}`"
                :title="s.pinned ? '取消置顶' : '置顶常读'"
                @click.stop="emit('toggle-pin', s.id, !s.pinned)"
              >
                <AppIcon name="pin" :size="13" />
              </button>
              <span class="home-row-open">
                <AppIcon name="chevron-right" :size="14" />
              </span>
            </div>
          </article>
        </div>
      </div>
    </div>
  </main>
</template>
