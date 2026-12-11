<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

export interface OutlineItem {
  id: string
  text: string
  level: number
  line?: number
  index?: number
}

const props = withDefaults(
  defineProps<{
    items: OutlineItem[]
    activeId?: string
    searchable?: boolean
    emptyText?: string
  }>(),
  {
    activeId: '',
    searchable: false,
    emptyText: '当前章节没有二级或三级小节标题。',
  },
)

const emit = defineEmits<{
  select: [item: OutlineItem]
}>()

const query = ref('')
const listRef = ref<HTMLElement>()

const filtered = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  if (!term) return props.items
  return props.items.filter(item => item.text.toLocaleLowerCase().includes(term))
})

watch(
  () => props.activeId,
  id => {
    if (!id) return
    void nextTick(() => {
      const active = listRef.value?.querySelector<HTMLElement>('.toc-item.active')
      active?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  },
)
</script>
<template>
  <div class="outline-wrap">
    <div v-if="searchable && items.length >= 6" class="outline-search">
      <div class="search-box">
        <AppIcon name="search" :size="13" />
        <input v-model="query" type="search" aria-label="筛选本文大纲" placeholder="筛选小节标题…" />
      </div>
    </div>

    <div v-if="filtered.length" ref="listRef" class="toc-list outline-list" role="navigation" aria-label="文内大纲">
      <button
        v-for="item in filtered"
        :key="item.id"
        type="button"
        class="toc-item"
        :data-level="item.level"
        :class="{ active: activeId === item.id }"
        :title="item.text"
        @click="emit('select', item)"
      >
        <span class="toc-item-dot" aria-hidden="true" />
        <span class="toc-item-text">{{ item.text }}</span>
      </button>
    </div>

    <div v-else class="outline-empty">
      <AppIcon name="list" :size="20" />
      <p>{{ items.length ? '没有匹配的小节标题' : emptyText }}</p>
    </div>
  </div>
</template>
