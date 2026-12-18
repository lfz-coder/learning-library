<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SourceConfig } from '../types/library'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  sources: SourceConfig[]
  activeId: string
}>()
const emit = defineEmits<{
  select: [id: string]
  manage: []
}>()

const open = ref(false)
const query = ref('')
const root = ref<HTMLElement>()

const kindLabels: Record<SourceConfig['kind'], string> = {
  book: '书籍',
  course: '课程',
  website: '网站',
  file: '文件',
}

const active = computed(() => props.sources.find(s => s.id === props.activeId))
const filtered = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  if (!term) return props.sources
  return props.sources.filter(s => (s.name + ' ' + s.description).toLocaleLowerCase().includes(term))
})

function pick(id: string) {
  open.value = false
  query.value = ''
  if (id !== props.activeId) emit('select', id)
}

function onOutside(event: MouseEvent) {
  if (open.value && root.value && !root.value.contains(event.target as Node)) {
    open.value = false
  }
}

onMounted(() => document.addEventListener('pointerdown', onOutside))
onBeforeUnmount(() => document.removeEventListener('pointerdown', onOutside))
</script>
<template>
  <div ref="root" class="source-switcher">
    <button
      type="button"
      class="source-trigger"
      aria-label="切换资料源"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span class="source-trigger-main">
        <AppIcon name="book-open" :size="15" />
        <span class="source-trigger-name" :title="active?.name">{{ active?.name || '选择资料源' }}</span>
      </span>
      <AppIcon name="chevron-down" :size="14" />
    </button>

    <div v-if="open" class="source-dropdown" role="menu" aria-label="资料源列表" @keydown.esc.stop="open = false">
      <div v-if="sources.length > 5" class="search-box">
        <AppIcon name="search" :size="13" />
        <input v-model="query" type="search" aria-label="筛选资料源" placeholder="筛选资料源…" />
      </div>
      <div class="source-dropdown-list">
        <button
          v-for="s in filtered"
          :key="s.id"
          type="button"
          role="menuitemradio"
          :aria-checked="s.id === activeId"
          class="source-option"
          :class="{ active: s.id === activeId }"
          @click="pick(s.id)"
        >
          <span class="source-option-left">
            <AppIcon v-if="s.id === activeId" name="check" :size="14" />
            <AppIcon v-else name="book" :size="14" />
            <span :title="s.name">{{ s.name }}</span>
          </span>
          <span class="kind-tag">{{ kindLabels[s.kind] }}</span>
        </button>
      </div>
      <div class="source-dropdown-foot">
        <button
          type="button"
          class="source-option"
          @click="open = false; emit('manage')"
        >
          <span class="source-option-left">
            <AppIcon name="database" :size="14" />
            <span>资料管理…</span>
          </span>
        </button>
      </div>
    </div>
  </div>
</template>
