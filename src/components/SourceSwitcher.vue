<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import type { SourceConfig, SourceGroup } from '../types/library'
import { getSourceKindIcon, getSourceKindLabel, getSourceKindSearchText } from '../lib/sourceKinds'
import AppIcon from './AppIcon.vue'

const props = withDefaults(
  defineProps<{
    sources: SourceConfig[]
    groups?: SourceGroup[]
    activeId: string
  }>(),
  {
    groups: () => [],
  },
)
const emit = defineEmits<{
  select: [id: string]
  manage: []
}>()

const open = ref(false)
const query = ref('')
const root = ref<HTMLElement>()
const collapsedIds = ref<Set<string>>(new Set())

const active = computed(() => props.sources.find(s => s.id === props.activeId))
const searching = computed(() => query.value.trim().length > 0)
const showSearch = computed(() => props.sources.length > 1)

const filtered = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  if (!term) return props.sources
  return props.sources.filter(s =>
    (s.name + ' ' + s.description + ' ' + getSourceKindSearchText(s.kind)).toLocaleLowerCase().includes(term),
  )
})

function sortPinned(list: SourceConfig[]): SourceConfig[] {
  return [...list].sort((a, b) => (b.pinnedAt || '').localeCompare(a.pinnedAt || ''))
}

const pinnedSources = computed(() => sortPinned(filtered.value.filter(s => !!s.pinned)))
const regularSources = computed(() => filtered.value.filter(s => !s.pinned))

const hasCustomGroups = computed(() => props.groups.length > 0)

interface SwitcherSection {
  id: string
  name: string
  items: SourceConfig[]
  ungrouped?: boolean
}

const groupedSections = computed<SwitcherSection[]>(() => {
  if (!hasCustomGroups.value) return []
  const validGroupIds = new Set(props.groups.map(g => g.id))
  const byGroup = new Map<string, SourceConfig[]>()
  const ungrouped: SourceConfig[] = []
  for (const s of regularSources.value) {
    if (s.groupId && validGroupIds.has(s.groupId)) {
      const bucket = byGroup.get(s.groupId)
      if (bucket) bucket.push(s)
      else byGroup.set(s.groupId, [s])
    } else {
      ungrouped.push(s)
    }
  }
  const sections: SwitcherSection[] = []
  for (const g of props.groups) {
    const items = byGroup.get(g.id)
    if (items?.length) {
      sections.push({ id: g.id, name: g.name, items })
    }
  }
  if (ungrouped.length) {
    sections.push({ id: '__ungrouped__', name: '未分组', items: ungrouped, ungrouped: true })
  }
  return sections
})

function isCollapsed(sectionId: string): boolean {
  if (searching.value) return false
  return collapsedIds.value.has(sectionId)
}

function toggleSection(sectionId: string) {
  const next = new Set(collapsedIds.value)
  if (next.has(sectionId)) next.delete(sectionId)
  else next.add(sectionId)
  collapsedIds.value = next
}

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
  <div ref="root" class="source-switcher" @keydown.esc="open = false">
    <button
      type="button"
      class="source-trigger"
      aria-label="切换资料源"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span class="source-trigger-main">
        <AppIcon :name="active ? getSourceKindIcon(active.kind) : 'book-open'" :size="15" />
        <span class="source-trigger-name" :title="active?.name">{{ active?.name || '选择资料源' }}</span>
      </span>
      <AppIcon name="chevron-down" :size="14" />
    </button>

    <div v-if="open" class="source-dropdown" role="menu" aria-label="资料源列表" @keydown.esc.stop="open = false">
      <div v-if="showSearch" class="search-box">
        <AppIcon name="search" :size="13" />
        <input v-model="query" type="search" aria-label="筛选资料源" placeholder="筛选资料源…" />
      </div>

      <div class="source-dropdown-list">
        <p v-if="!filtered.length" class="source-dropdown-empty">未找到匹配的资料源</p>

        <template v-else>
          <!-- Pinned section -->
          <div v-if="pinnedSources.length" class="source-dropdown-section is-pinned">
            <div class="source-dropdown-heading is-pinned-heading">
              <span class="source-dropdown-heading-left">
                <AppIcon name="pin" :size="11" />
                <span>置顶常读</span>
              </span>
              <span class="source-dropdown-count">{{ pinnedSources.length }}</span>
            </div>
            <button
              v-for="s in pinnedSources"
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
                <AppIcon v-else name="pin" :size="13" class="source-option-pin" />
                <span class="source-option-name" :title="s.name">{{ s.name }}</span>
              </span>
              <span class="kind-tag">{{ getSourceKindLabel(s.kind) }}</span>
            </button>
          </div>

          <!-- Grouped shelves when custom groups exist -->
          <template v-if="hasCustomGroups">
            <div
              v-for="section in groupedSections"
              :key="section.id"
              class="source-dropdown-section"
              :data-group-id="section.id"
            >
              <button
                type="button"
                class="source-dropdown-heading is-collapsible"
                :aria-expanded="!isCollapsed(section.id)"
                @click.stop="toggleSection(section.id)"
              >
                <span class="source-dropdown-heading-left">
                  <AppIcon :name="isCollapsed(section.id) ? 'chevron-right' : 'chevron-down'" :size="11" />
                  <span class="source-dropdown-group-name" :title="section.name">{{ section.name }}</span>
                </span>
                <span class="source-dropdown-count">{{ section.items.length }}</span>
              </button>
              <div v-if="!isCollapsed(section.id)" class="source-dropdown-group-items">
                <button
                  v-for="s in section.items"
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
                    <AppIcon v-else :name="getSourceKindIcon(s.kind)" :size="14" />
                    <span class="source-option-name" :title="s.name">{{ s.name }}</span>
                  </span>
                  <span class="kind-tag">{{ getSourceKindLabel(s.kind) }}</span>
                </button>
              </div>
            </div>
          </template>

          <!-- Flat list when no custom groups exist -->
          <template v-else-if="regularSources.length">
            <div v-if="pinnedSources.length" class="source-dropdown-divider" role="separator" />
            <button
              v-for="s in regularSources"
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
                <AppIcon v-else :name="getSourceKindIcon(s.kind)" :size="14" />
                <span class="source-option-name" :title="s.name">{{ s.name }}</span>
              </span>
              <span class="kind-tag">{{ getSourceKindLabel(s.kind) }}</span>
            </button>
          </template>
        </template>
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
