<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { ContentPage } from '../types/library'
import { ancestorIds, buildTreeRows } from '../lib/chapterTree'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  pages: ContentPage[]
  selected: ContentPage | null
  loading: boolean
  error: string
  searching?: boolean
  filterMode?: 'all' | 'bookmarked' | 'review'
  bookmarkedIds?: Set<string>
  reviewIds?: Set<string>
}>()

const emit = defineEmits<{
  select: [page: ContentPage]
  'add-child': [page: ContentPage]
  edit: [page: ContentPage]
  remove: [page: ContentPage]
}>()

const navRef = ref<HTMLElement>()
const collapsed = ref(new Set<string>())
const rows = computed(() => buildTreeRows(props.pages, collapsed.value, !!props.searching))

function toggle(id: string) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
}

function centerActiveRow(smooth = true) {
  const nav = navRef.value
  const id = props.selected?.id
  if (!nav || !id) return
  const activeEl = nav.querySelector<HTMLElement>(`.tree-row[data-page-id="${CSS.escape(id)}"]`)
  if (!activeEl) return
  const navRect = nav.getBoundingClientRect()
  const rowRect = activeEl.getBoundingClientRect()
  const relativeTop = rowRect.top - navRect.top + nav.scrollTop
  const targetTop = Math.max(0, relativeTop - nav.clientHeight * 0.36)
  nav.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' })
}

watch(
  () => [props.selected?.id, props.pages.length] as const,
  ([selectedId], prev) => {
    const prevId = prev?.[0]
    if (!selectedId) return
    // Auto-expand any collapsed ancestor so the active chapter is always visible
    const ancestors = ancestorIds(props.pages, selectedId)
    if (ancestors.some(id => collapsed.value.has(id))) {
      const next = new Set(collapsed.value)
      ancestors.forEach(id => next.delete(id))
      collapsed.value = next
    }
    void nextTick(() => centerActiveRow(!!prevId))
  },
  { immediate: true, flush: 'post' },
)
</script>
<template>
  <nav ref="navRef" class="tree" aria-label="资料目录">
    <p v-if="loading" class="tree-empty">正在加载目录…</p>
    <div v-else-if="error" class="tree-error">
      <strong>暂时无法打开这个资料源</strong>
      <span>{{ error }}</span>
    </div>
    <p v-else-if="!rows.length" class="tree-empty">
      {{
        searching
          ? '没有匹配的章节'
          : filterMode === 'bookmarked'
            ? '暂无已收藏的书签章节'
            : filterMode === 'review'
              ? '暂无标记为待复习的章节'
              : '当前还没有章节，点击上方 + 新建'
      }}
    </p>
    <template v-else>
      <div
        v-for="row in rows"
        :key="row.page.id"
        :data-page-id="row.page.id"
        class="tree-row"
        :class="{ selected: selected?.id === row.page.id, folder: row.folder }"
        :style="{ paddingLeft: (6 + row.depth * 14) + 'px' }"
      >
        <button
          v-if="row.folder"
          type="button"
          class="tree-toggle"
          :aria-label="(row.expanded ? '折叠' : '展开') + row.page.title"
          :aria-expanded="row.expanded"
          @click.stop="toggle(row.page.id)"
        >
          <AppIcon :name="row.expanded ? 'chevron-down' : 'chevron-right'" :size="13" />
        </button>
        <span v-else class="tree-dot" aria-hidden="true">·</span>

        <button
          type="button"
          class="tree-title"
          :title="row.page.title"
          :aria-current="selected?.id === row.page.id ? 'page' : undefined"
          @click="emit('select', row.page)"
        >
          {{ row.page.title }}
        </button>

        <span
          v-if="bookmarkedIds?.has(row.page.id) || reviewIds?.has(row.page.id)"
          class="tree-status-icons"
          aria-hidden="true"
        >
          <AppIcon
            v-if="bookmarkedIds?.has(row.page.id)"
            name="bookmark"
            :size="11"
            class="tree-status-icon is-bookmark"
          />
          <AppIcon
            v-if="reviewIds?.has(row.page.id)"
            name="flag"
            :size="11"
            class="tree-status-icon is-review"
          />
        </span>

        <div class="tree-actions">
          <button
            type="button"
            class="tree-act-btn"
            :aria-label="'在「' + row.page.title + '」下方新增章节'"
            title="在此下方新增章节（默认同级）"
            @click.stop="emit('add-child', row.page)"
          >
            <AppIcon name="plus" :size="13" />
          </button>
          <button
            type="button"
            class="tree-act-btn"
            :aria-label="'编辑「' + row.page.title + '」'"
            title="编辑章节"
            @click.stop="emit('edit', row.page)"
          >
            <AppIcon name="edit" :size="13" />
          </button>
          <button
            type="button"
            class="tree-act-btn danger"
            :aria-label="'删除「' + row.page.title + '」'"
            title="删除章节"
            @click.stop="emit('remove', row.page)"
          >
            <AppIcon name="trash" :size="13" />
          </button>
        </div>
      </div>
    </template>
  </nav>
</template>
