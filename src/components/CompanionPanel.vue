<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ContentPage, PageState, SelectionNote } from '../types/library'
import type { Passage } from '../lib/selectionAnchor'
import type { TocItem } from '../lib/chapterTree'
import { useConfirm } from '../composables/useConfirm'
import FormulaTools from './FormulaTools.vue'
import NoteBody from './NoteBody.vue'
import NoteEditor from './NoteEditor.vue'
import QuoteText from './QuoteText.vue'
import SmartTextarea from './SmartTextarea.vue'
import AppIcon from './AppIcon.vue'
import OutlineList from './OutlineList.vue'

export type CompanionTab = 'toc' | 'note' | 'annotations'

const props = defineProps<{
  page: ContentPage | null
  toc: TocItem[]
  activeHeadingId: string
  state?: PageState | null
  stateError: string
  notes: SelectionNote[]
  activeVariant?: string
  variantOptions?: string[]
  noteVariants?: Record<string, string>
  activeTab: CompanionTab
  noteExpanded?: boolean
  draft: { key: number; passage: Passage | null; note?: SelectionNote } | null
  saveSelection: (passage: Passage | null, content: string, existing?: SelectionNote) => Promise<void>
  removeSelection: (id: string) => Promise<void>
}>()

const emit = defineEmits<{
  'update:activeTab': [tab: CompanionTab]
  'jump-heading': [id: string]
  progress: [value: number]
  note: [value: string]
  'toggle-note-expand': []
  'retry-state': []
  'download-notes': []
  'select-note': [note: SelectionNote]
  'close-draft': []
}>()

const { confirm } = useConfirm()
const query = ref('')
const filterCurrentVariant = ref(false)
const bodyEl = ref<HTMLElement>()

watch(
  () => props.draft?.key,
  key => {
    if (key) void nextTick(() => bodyEl.value?.scrollTo({ top: 0, behavior: 'smooth' }))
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

const matchingNotes = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  const onlyActive = filterCurrentVariant.value && !!props.activeVariant && (props.variantOptions?.length ?? 0) > 1
  return props.notes.filter(n => {
    if (onlyActive) {
      const owner = props.noteVariants?.[n.id]
      if (owner && owner !== props.activeVariant) return false
    }
    if (!term) return true
    return (n.quote + ' ' + n.content).toLocaleLowerCase().includes(term)
  })
})

function plainSnippet(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '[$1]')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

async function clearNote() {
  const ok = await confirm({
    title: '清空本页笔记',
    message: '确定清空当前章节的个人学习笔记吗？',
    confirmText: '清空',
    danger: true,
  })
  if (ok) emit('note', '')
}

function saveDraft(content: string) {
  const active = props.draft!
  return props.saveSelection(active.passage, content, active.note)
}

function removeDraft() {
  return props.removeSelection(props.draft!.note!.id)
}
</script>
<template>
  <aside id="companion-panel" class="companion-rail" aria-label="学习伴侣">
    <div class="companion-tabs" role="tablist" aria-label="伴侣面板切换">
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
        <span>便利贴</span>
        <span v-if="notes.length" class="tab-badge">{{ notes.length }}</span>
      </button>
    </div>

    <div ref="bodyEl" class="companion-body">
      <template v-if="!page">
        <p class="companion-empty">选择章节后，可在此查看文内大纲、记录学习笔记和管理便利贴。</p>
      </template>

      <!-- Tab 1: TOC -->
      <template v-else-if="activeTab === 'toc'">
        <OutlineList
          :items="toc"
          :active-id="activeHeadingId"
          empty-text="当前章节没有二级或三级小节标题。"
          @select="emit('jump-heading', $event.id)"
        />
      </template>

      <!-- Tab 2: Page Notes & Progress -->
      <template v-else-if="activeTab === 'note'">
        <section class="companion-card">
          <div class="card-head">
            <h3>学习进度</h3>
            <strong>{{ state?.progress || 0 }}%</strong>
          </div>
          <div class="progress-row">
            <input
              type="range"
              aria-label="学习进度"
              min="0"
              max="100"
              :value="state?.progress || 0"
              @input="emit('progress', Number(($event.target as HTMLInputElement).value))"
            />
            <button
              type="button"
              class="btn-sm"
              @click="emit('progress', (state?.progress || 0) >= 100 ? 0 : 100)"
            >
              {{ (state?.progress || 0) >= 100 ? '重置' : '已完成' }}
            </button>
          </div>
        </section>

        <section class="companion-card">
          <div class="card-head">
            <h3>我的学习笔记</h3>
            <div class="manage-actions" style="gap: 4px">
              <button v-if="state?.note" type="button" class="btn-ghost btn-sm" @click="clearNote">清空本页笔记</button>
              <button
                type="button"
                class="btn-ghost btn-sm"
                :title="noteExpanded ? '收起返回阅读' : '展开到中间大屏编辑'"
                :aria-label="noteExpanded ? '收起学习笔记' : '展开编辑学习笔记'"
                @click="emit('toggle-note-expand')"
              >
                <AppIcon :name="noteExpanded ? 'minimize' : 'maximize'" :size="14" />
                <span>{{ noteExpanded ? '收起' : '展开' }}</span>
              </button>
            </div>
          </div>
          <FormulaTools>
            <label class="note-label">
              <SmartTextarea
                :model-value="state?.note || ''"
                enable-markdown-shortcuts
                aria-label="我的学习笔记"
                placeholder="记录自己的理解、疑问和行动（输入 $ 自动配对公式、\\ 补全符号）"
                @update:model-value="emit('note', $event)"
              />
            </label>
          </FormulaTools>
          <div v-if="state?.note" class="note-preview-box">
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
        <div class="card-head">
          <span style="font-size: 12.5px; color: var(--muted)">共 {{ notes.length }} 条便利贴</span>
          <button type="button" class="btn-ghost btn-sm" :disabled="!notes.length" @click="emit('download-notes')">
            <AppIcon name="download" :size="13" />
            <span>导出 Markdown</span>
          </button>
        </div>

        <NoteEditor
          v-if="draft"
          :key="draft.key"
          :quote="draft.passage?.quote ?? draft.note!.quote"
          :edit="!!draft.passage"
          :note="draft.note"
          :save="saveDraft"
          :remove="removeDraft"
          @close="emit('close-draft')"
        />

        <div v-if="notes.length && (variantOptions?.length ?? 0) > 1 && activeVariant" class="annotation-filter-row">
          <div class="segmented" role="group" aria-label="按版本筛选便利贴" style="grid-template-columns: repeat(2, 1fr); width: 100%">
            <button
              type="button"
              :class="{ active: !filterCurrentVariant }"
              :aria-pressed="!filterCurrentVariant"
              @click="filterCurrentVariant = false"
            >
              全部 ({{ notes.length }})
            </button>
            <button
              type="button"
              :class="{ active: filterCurrentVariant }"
              :aria-pressed="filterCurrentVariant"
              @click="filterCurrentVariant = true"
            >
              仅 {{ activeVariant }}
            </button>
          </div>
        </div>

        <div v-if="notes.length" class="search-box">
          <AppIcon name="search" :size="13" />
          <input v-model="query" type="search" aria-label="搜索本页便利贴" placeholder="搜索选文或笔记内容" />
        </div>

        <p v-if="!notes.length && !draft" class="companion-empty">
          划选正文文字后点击「写便利贴」，或悬停图片/公式点击右上角「批注」，即可在此边读边记。
        </p>
        <p v-else-if="notes.length && !matchingNotes.length" class="companion-empty">
          {{ filterCurrentVariant ? `当前「${activeVariant}」版本下暂无匹配的便利贴` : '没有匹配的便利贴' }}
        </p>

        <div v-if="matchingNotes.length" class="annotation-list">
          <button
            v-for="n in matchingNotes"
            :key="n.id"
            type="button"
            class="annotation-card"
            :class="{ active: draft?.note?.id === n.id }"
            @click="emit('select-note', n)"
          >
            <div v-if="noteVariants?.[n.id]" class="annotation-card-meta">
              <span class="annotation-variant-badge">{{ noteVariants[n.id] }}</span>
            </div>
            <span class="annotation-quote"><QuoteText :quote="n.quote" /></span>
            <span class="annotation-snippet">{{ plainSnippet(n.content) }}</span>
          </button>
        </div>
      </template>
    </div>
  </aside>
</template>
