<script setup lang="ts">
import AppIcon from './AppIcon.vue'

defineProps<{
  catalogOpen: boolean
  reviewDueCount: number
  hasRunningImport: boolean
  settingsOpen: boolean
  searchOpen: boolean
  hidden?: boolean
}>()

const emit = defineEmits<{
  'open-library': []
  'toggle-catalog': []
  'open-search': []
  'open-review': []
  'open-settings': []
}>()
</script>

<template>
  <nav
    class="mobile-bottom-nav"
    :class="{ 'is-hidden': hidden }"
    aria-label="移动端主导航"
  >
    <button
      type="button"
      class="mobile-nav-item"
      aria-label="资料管理"
      @click="emit('open-library')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="book" :size="20" />
        <span v-if="hasRunningImport" class="mobile-nav-dot" aria-hidden="true" />
      </span>
      <span class="mobile-nav-label">资料</span>
    </button>

    <button
      type="button"
      class="mobile-nav-item"
      :class="{ active: catalogOpen }"
      :aria-pressed="catalogOpen"
      aria-label="章节目录"
      @click="emit('toggle-catalog')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="list" :size="20" />
      </span>
      <span class="mobile-nav-label">目录</span>
    </button>

    <button
      type="button"
      class="mobile-nav-item"
      :class="{ active: searchOpen }"
      :aria-pressed="searchOpen"
      aria-label="全库搜索"
      @click="emit('open-search')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="search" :size="20" />
      </span>
      <span class="mobile-nav-label">搜索</span>
    </button>

    <button
      type="button"
      class="mobile-nav-item"
      aria-label="复习中心"
      @click="emit('open-review')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="flag" :size="20" />
        <span v-if="reviewDueCount > 0" class="mobile-nav-badge">
          {{ reviewDueCount > 99 ? '99+' : reviewDueCount }}
        </span>
      </span>
      <span class="mobile-nav-label">复习</span>
    </button>

    <button
      type="button"
      class="mobile-nav-item"
      :class="{ active: settingsOpen }"
      :aria-pressed="settingsOpen"
      aria-label="阅读设置"
      @click="emit('open-settings')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="settings" :size="20" />
      </span>
      <span class="mobile-nav-label">设置</span>
    </button>
  </nav>
</template>
