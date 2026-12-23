<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ContentPage, LearningPlanItem, NoteColor, PageState, SelectionNote } from '../types/library'
import type { TocItem } from '../lib/chapterTree'
import type { AnchorStatus } from '../lib/selectionAnchor'
import { NOTE_COLORS, noteStyleLabel } from '../lib/noteMeta'
import { useConfirm } from '../composables/useConfirm'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import { useMagneticIndicator } from '../composables/useMagneticIndicator'
import FormulaTools from './FormulaTools.vue'
import LearningPlanCard from './LearningPlanCard.vue'
import NoteBody from './NoteBody.vue'
import QuoteText from './QuoteText.vue'
import SmartTextarea from './SmartTextarea.vue'
import AppIcon from './AppIcon.vue'
import OutlineList from './OutlineList.vue'

export type CompanionTab = 'toc' | 'note' | 'annotations'
export type AnnotationScope = 'page' | 'source'
export type AnnotationKind = 'sticky' | 'highlight' | 'all'

const props = defineProps<{
  page: ContentPage | null
  toc: TocItem[]
  activeHeadingId: string
  state?: PageState | null
  stateError: string
  notes: SelectionNote[]
  filteredNotes: SelectionNote[]
  stickyCount: number
  highlightCount: number
  annotationScope: AnnotationScope
  annotationKind: AnnotationKind
  annotationColor: NoteColor | ''
  annotationTag: string
  annotationQuery: string
  filterCurrentVariant: boolean
  activeNoteId?: string | null
  activeVariant?: string
  variantOptions?: string[]
  noteVariants?: Record<string, string>
  anchorStatuses?: Record<string, AnchorStatus>
  reanchoringNoteId?: string | null
  activeTab: CompanionTab
  noteExpanded?: boolean
}>()

const emit = defineEmits<{
  'update:activeTab': [tab: CompanionTab]
  'update:annotationScope': [value: AnnotationScope]
  'update:annotationKind': [value: AnnotationKind]
  'update:annotationColor': [value: NoteColor | '']
  'update:annotationTag': [value: string]
  'update:annotationQuery': [value: string]
  'update:filterCurrentVariant': [value: boolean]
  'jump-heading': [id: string]
  progress: [value: number]
  plan: [items: LearningPlanItem[], pageKey?: string]
  note: [value: string]
  'toggle-note-expand': []
  'retry-state': []
  'download-notes': []
  'select-note': [note: SelectionNote]
  'annotate-note': [note: SelectionNote]
  'reanchor-note': [note: SelectionNote]
  'cancel-reanchor': []
  'delete-note': [note: SelectionNote]
  close: []
}>()

const { confirm } = useConfirm()
const bodyEl = ref<HTMLElement>()
const tabsRef = ref<HTMLElement>()
const scopeSegRef = ref<HTMLElement>()
const kindSegRef = ref<HTMLElement>()
const previewNote = ref(false)
watch([() => props.page?.sourceId, () => props.page?.id, () => Boolean(props.state?.note)], () => {
  previewNote.value = false
})
const mobileFiltersOpen = ref(false)
const {
  isMobileViewport,
  sheetDragStyle,
  onHandlePointerDown,
  onBodyPointerDown,
} = useBottomSheetDrag({
  onClose: () => emit('close'),
  snapPoints: ['half', 'full'],
  initialSnap: 'full',
  scrollEl: bodyEl,
})
useMagneticIndicator(tabsRef, { watchSource: () => props.activeTab })
useMagneticIndicator(scopeSegRef, { watchSource: () => [props.annotationScope, props.activeTab] })
useMagneticIndicator(kindSegRef, { watchSource: () => [props.annotationKind, props.activeTab, props.stickyCount, props.highlightCount] })

const availableTags = computed(() => {
  const counts = new Map<string, number>()
  for (const note of props.notes) {
    for (const tag of note.tags || []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1)
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, count]) => ({ tag, count }))
})

const hasActiveFilters = computed(
  () => !!props.annotationColor || !!props.annotationTag || !!props.annotationQuery.trim() || props.filterCurrentVariant,
)

const currentKindTotal = computed(() => {
  if (props.annotationKind === 'sticky') return props.stickyCount
  if (props.annotationKind === 'highlight') return props.highlightCount
  return props.notes.length
})

const summaryLabel = computed(() => {
  if (hasActiveFilters.value) {
    return `匹配 ${props.filteredNotes.length} / ${currentKindTotal.value} 条`
  }
  if (props.annotationKind === 'sticky') return `共 ${props.stickyCount} 条便利贴`
  if (props.annotationKind === 'highlight') return `共 ${props.highlightCount} 条纯标记`
  return `共 ${props.notes.length} 条标注`
})

watch(
  () => props.activeNoteId,
  id => {
    if (!id || props.activeTab !== 'annotations') return
    void nextTick(() => {
      const active = bodyEl.value?.querySelector<HTMLElement>('.annotation-card.active')
      active?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  },
)

watch(
  () => props.activeHeadingId,
  id => {
    if (!id || props.activeTab !== 'toc') return
    void nextTick(() => {
      const active = bodyEl.value?.querySelector<HTMLElement>('.toc-item.active')
      active?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  },
)

async function clearNote() {
  const ok = await confirm({
    title: '清空本页笔记',
    message: '确定清空当前章节的个人学习笔记吗？',
    confirmText: '清空',
    danger: true,
  })
  if (ok) emit('note', '')
}
</script>
<template>
  <aside id="companion-panel" class="companion-rail" :style="sheetDragStyle" aria-label="学习伴侣">
    <div class="mobile-sheet-grabber-wrap" @pointerdown="onHandlePointerDown">
      <span class="mobile-sheet-grabber" aria-hidden="true" />
    </div>
    <div ref="tabsRef" class="companion-tabs" role="tablist" aria-label="伴侣面板切换" @pointerdown="onHandlePointerDown">
      <button
        type="button"
        role="tab"
        class="companion-tab"
        :class="{ active: activeTab === 'toc' }"
        :aria-selected="activeTab === 'toc'"
        @click="emit('update:activeTab', 'toc')"
      >
        <AppIcon name="list" :size="14" />
        <span>大纲</span>
      </button>
      <button
        type="button"
        role="tab"
        class="companion-tab"
        :class="{ active: activeTab === 'note' }"
        :aria-selected="activeTab === 'note'"
        @click="emit('update:activeTab', 'note')"
      >
        <AppIcon name="file-text" :size="14" />
        <span>笔记</span>
      </button>
      <button
        type="button"
        role="tab"
        class="companion-tab"
        :class="{ active: activeTab === 'annotations' }"
        :aria-selected="activeTab === 'annotations'"
        @click="emit('update:activeTab', 'annotations')"
      >
        <AppIcon name="sticky-note" :size="14" />
        <span>标注</span>
        <span v-if="notes.length" class="tab-badge">{{ notes.length }}</span>
      </button>
    </div>

    <div ref="bodyEl" class="companion-body" @pointerdown="onBodyPointerDown">
      <template v-if="!page">
        <p class="companion-empty">选择章节开始阅读</p>
      </template>

      <!-- Tab 1: TOC -->
      <template v-else-if="activeTab === 'toc'">
        <OutlineList
          :items="toc"
          :active-id="activeHeadingId"
          empty-text="本章暂无小节"
          @select="emit('jump-heading', $event.id)"
        />
      </template>

      <!-- Tab 2: Page Notes & Progress -->
      <template v-else-if="activeTab === 'note'">
        <LearningPlanCard
          :progress="state?.progress"
          :plan="state?.plan"
          :plan-summary="state?.planSummary"
          :page-key="page ? `${page.sourceId}/${page.id}` : ''"
          @progress="emit('progress', $event)"
          @plan="(items, pageKey) => emit('plan', items, pageKey)"
        />

        <section class="companion-card">
          <div class="card-head" style="flex-wrap: wrap">
            <h3>{{ noteExpanded ? '浮窗编辑中' : '我的学习笔记' }}</h3>
            <div class="manage-actions" style="gap: 4px">
              <template v-if="state?.note && !noteExpanded">
                <button type="button" class="btn-ghost btn-sm" aria-label="清空本页笔记" @click="clearNote">清空</button>
                <button type="button" class="btn-ghost btn-sm" @click="previewNote = !previewNote">{{ previewNote ? '编辑' : '预览' }}</button>
              </template>
              <button
                type="button"
                class="btn-ghost btn-sm"
                :title="noteExpanded ? '收起学习笔记浮窗' : '以可拖拽浮窗展开编辑'"
                :aria-label="noteExpanded ? '收起学习笔记' : '展开编辑学习笔记'"
                @click="emit('toggle-note-expand')"
              >
                <AppIcon :name="noteExpanded ? 'minimize' : 'maximize'" :size="14" />
                <span>{{ noteExpanded ? '收起' : '展开' }}</span>
              </button>
            </div>
          </div>
          <FormulaTools v-if="!noteExpanded && !previewNote">
            <label class="note-label">
              <SmartTextarea
                :model-value="state?.note || ''"
                enable-markdown-shortcuts
                aria-label="我的学习笔记"
                placeholder="记录自己的理解、疑问和行动"
                @update:model-value="emit('note', $event)"
              />
            </label>
          </FormulaTools>
          <div v-else-if="!noteExpanded && state?.note" class="note-preview-box">
            <NoteBody :content="state.note" />
          </div>
          <p v-if="stateError" role="alert">
            <span>{{ stateError }}</span>
            <button type="button" class="btn-sm" @click="emit('retry-state')">重新连接</button>
          </p>
        </section>
      </template>

      <!-- Tab 3: Annotations -->
      <template v-else>
        <div class="annotation-scope-row">
          <div ref="scopeSegRef" class="segmented" role="group" aria-label="标注范围切换" style="grid-template-columns: repeat(2, 1fr); flex: 1">
            <button
              type="button"
              :class="{ active: annotationScope === 'page' }"
              :aria-pressed="annotationScope === 'page'"
              @click="emit('update:annotationScope', 'page')"
            >
              本章
            </button>
            <button
              type="button"
              :class="{ active: annotationScope === 'source' }"
              :aria-pressed="annotationScope === 'source'"
              @click="emit('update:annotationScope', 'source')"
            >
              全书
            </button>
          </div>
          <button
            v-if="isMobileViewport && notes.length"
            type="button"
            class="btn-ghost btn-sm annotation-filter-toggle"
            :class="{ active: mobileFiltersOpen || hasActiveFilters }"
            :aria-expanded="mobileFiltersOpen"
            @click="mobileFiltersOpen = !mobileFiltersOpen"
          >
            <AppIcon name="search" :size="13" />
            <span>筛选</span>
            <span v-if="hasActiveFilters" class="annotation-filter-dot" aria-hidden="true" />
          </button>
          <button type="button" class="btn-ghost btn-sm" :disabled="!notes.length" @click="emit('download-notes')">
            <AppIcon name="download" :size="13" />
            <span>导出</span>
          </button>
        </div>

        <div ref="kindSegRef" class="segmented annotation-kind-segmented" role="group" aria-label="标注类型筛选">
          <button
            type="button"
            :class="{ active: annotationKind === 'sticky' }"
            :aria-pressed="annotationKind === 'sticky'"
            @click="emit('update:annotationKind', 'sticky')"
          >
            便利贴 ({{ stickyCount }})
          </button>
          <button
            type="button"
            :class="{ active: annotationKind === 'highlight' }"
            :aria-pressed="annotationKind === 'highlight'"
            @click="emit('update:annotationKind', 'highlight')"
          >
            纯标记 ({{ highlightCount }})
          </button>
          <button
            type="button"
            :class="{ active: annotationKind === 'all' }"
            :aria-pressed="annotationKind === 'all'"
            @click="emit('update:annotationKind', 'all')"
          >
            全部 ({{ notes.length }})
          </button>
        </div>

        <div v-if="!isMobileViewport || mobileFiltersOpen || hasActiveFilters" class="annotation-filters-drawer">
          <div class="card-head" style="margin-top: -2px">
            <span style="font-size: 12px; color: var(--muted)">
              {{ summaryLabel }}
            </span>
            <button
              v-if="hasActiveFilters"
              type="button"
              class="btn-ghost btn-sm"
              style="padding: 1px 6px; font-size: 11.5px"
              @click="
                emit('update:annotationColor', '');
                emit('update:annotationTag', '');
                emit('update:annotationQuery', '');
                emit('update:filterCurrentVariant', false)
              "
            >
              重置筛选
            </button>
          </div>

          <div v-if="notes.length" class="annotation-color-filter" role="group" aria-label="按颜色筛选标注">
            <button
              type="button"
              class="color-filter-all"
              :class="{ active: !annotationColor }"
              :aria-pressed="!annotationColor"
              @click="emit('update:annotationColor', '')"
            >
              全部
            </button>
            <button
              v-for="c in NOTE_COLORS"
              :key="c.id"
              type="button"
              class="hl-swatch-btn"
              :data-color="c.id"
              :class="{ active: annotationColor === c.id }"
              :aria-pressed="annotationColor === c.id"
              :aria-label="`筛选${c.label}`"
              :title="`${c.label} · ${c.hint}`"
              @click="emit('update:annotationColor', annotationColor === c.id ? '' : c.id)"
            />
          </div>

          <div v-if="availableTags.length" class="annotation-tag-filter" role="group" aria-label="按标签筛选标注">
            <button
              v-for="item in availableTags"
              :key="item.tag"
              type="button"
              class="tag-chip"
              :class="{ active: annotationTag === item.tag }"
              :aria-pressed="annotationTag === item.tag"
              @click="emit('update:annotationTag', annotationTag === item.tag ? '' : item.tag)"
            >
              #{{ item.tag }}
              <span class="tag-chip-count">{{ item.count }}</span>
            </button>
          </div>

          <div
            v-if="annotationScope === 'page' && notes.length && (variantOptions?.length ?? 0) > 1 && activeVariant"
            class="annotation-filter-row"
          >
            <div class="segmented" role="group" aria-label="按版本筛选便利贴" style="grid-template-columns: repeat(2, 1fr); width: 100%">
              <button
                type="button"
                :class="{ active: !filterCurrentVariant }"
                :aria-pressed="!filterCurrentVariant"
                @click="emit('update:filterCurrentVariant', false)"
              >
                全部 ({{ notes.length }})
              </button>
              <button
                type="button"
                :class="{ active: filterCurrentVariant }"
                :aria-pressed="filterCurrentVariant"
                @click="emit('update:filterCurrentVariant', true)"
              >
                仅 {{ activeVariant }}
              </button>
            </div>
          </div>

          <div v-if="notes.length" class="search-box">
            <AppIcon name="search" :size="13" />
            <input
              :value="annotationQuery"
              type="search"
              :aria-label="annotationScope === 'page' ? '搜索本页便利贴' : '搜索全书便利贴'"
              :placeholder="annotationScope === 'page' ? '搜索选文、标签或笔记' : '搜索全书选文或标签'"
              @input="emit('update:annotationQuery', ($event.target as HTMLInputElement).value)"
            />
          </div>
        </div>

        <p v-if="!notes.length" class="companion-empty">
          划选正文即可标注
        </p>
        <p v-else-if="notes.length && !filteredNotes.length" class="companion-empty">
          <template v-if="!hasActiveFilters && annotationKind === 'sticky' && highlightCount">
            暂无便利贴（纯标记 {{ highlightCount }} 条）
          </template>
          <template v-else-if="!hasActiveFilters && annotationKind === 'highlight' && stickyCount">
            暂无纯标记（便利贴 {{ stickyCount }} 条）
          </template>
          <template v-else>
            {{ filterCurrentVariant ? `「${activeVariant}」暂无匹配` : '暂无匹配标注' }}
          </template>
        </p>

        <div v-if="filteredNotes.length" class="annotation-list">
          <div
            v-for="n in filteredNotes"
            :key="n.id"
            role="button"
            tabindex="0"
            class="annotation-card"
            :data-color="n.color || 'amber'"
            :class="{
              active: activeNoteId === n.id,
              'is-pure-highlight': !n.content.trim(),
              'is-orphaned': annotationScope === 'page' && anchorStatuses?.[n.id] === 'orphaned',
              'is-reanchoring': reanchoringNoteId === n.id,
            }"
            :aria-current="activeNoteId === n.id ? 'true' : undefined"
            @click="emit('select-note', n)"
            @keydown.enter.self="emit('select-note', n)"
            @keydown.space.self.prevent="emit('select-note', n)"
          >
            <div v-if="annotationScope === 'source' && n.pageTitle" class="annotation-card-chapter">
              <span class="annotation-chapter-badge">{{ n.pageTitle }}</span>
            </div>
            <span class="annotation-quote" :data-color="n.color || 'amber'"><QuoteText :quote="n.quote" :anchor="n.anchor" variant="card" /></span>
            <div v-if="n.content.trim()" class="annotation-snippet">
              <NoteBody :content="n.content" compact />
            </div>
            <div class="annotation-card-footer">
              <div class="annotation-card-tags">
                <span v-if="annotationScope === 'page' && anchorStatuses?.[n.id] === 'orphaned'" class="annotation-orphan-badge">原文已变更</span>
                <span v-if="n.cloze" class="annotation-cloze-badge">挖空</span>
                <span v-if="!n.content.trim()" class="annotation-kind-badge">{{ noteStyleLabel(n.style) }}</span>
                <span v-if="annotationScope === 'page' && noteVariants?.[n.id]" class="annotation-variant-badge">{{ noteVariants[n.id] }}</span>
                <span v-for="t in (n.tags || [])" :key="t" class="tag-pill">#{{ t }}</span>
              </div>
              <div class="annotation-card-controls">
                <button
                  v-if="annotationScope === 'page' && anchorStatuses?.[n.id] === 'orphaned'"
                  type="button"
                  class="annotation-reanchor-btn"
                  :class="{ active: reanchoringNoteId === n.id }"
                  @click.stop="reanchoringNoteId === n.id ? emit('cancel-reanchor') : emit('reanchor-note', n)"
                >
                  <AppIcon name="highlighter" :size="11" />
                  <span>{{ reanchoringNoteId === n.id ? '取消重绑' : '重新划选' }}</span>
                </button>
                <button
                  v-if="!n.content.trim()"
                  type="button"
                  class="annotation-promote-btn"
                  @click.stop="emit('annotate-note', n)"
                >
                  <AppIcon name="edit" :size="11" />
                  <span>补写便利贴</span>
                </button>
                <span class="annotation-color-dot" :data-color="n.color || 'amber'" aria-hidden="true" />
                <button
                  type="button"
                  class="annotation-card-delete"
                  :aria-label="n.content.trim() ? '删除便利贴' : '清除标记'"
                  :title="n.content.trim() ? '删除便利贴' : '清除标记'"
                  @click.stop="emit('delete-note', n)"
                >
                  <AppIcon :name="n.content.trim() ? 'trash' : 'eraser'" :size="12" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>
  </aside>
</template>
