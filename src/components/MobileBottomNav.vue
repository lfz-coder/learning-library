<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { triggerHaptic } from '../lib/haptics'
import { playUiSound } from '../lib/uiSound'
import AppIcon from './AppIcon.vue'

type NavTab = 'library' | 'catalog' | 'search' | 'review' | 'settings'

const props = defineProps<{
  libraryOpen?: boolean
  catalogOpen: boolean
  reviewOpen?: boolean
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

const navRef = ref<HTMLElement>()
const glidingTab = ref<NavTab | null>(null)
const pillState = ref({ x: 0, width: 0, visible: false, instant: true })
let resizeObserver: ResizeObserver | null = null
let activePointerId: number | null = null
let pointerStartX = 0
let didGlide = false

const activeTab = computed<NavTab | null>(() => {
  if (glidingTab.value) return glidingTab.value
  if (props.libraryOpen) return 'library'
  if (props.catalogOpen) return 'catalog'
  if (props.searchOpen) return 'search'
  if (props.reviewOpen) return 'review'
  if (props.settingsOpen) return 'settings'
  return null
})

const pillStyle = computed<Record<string, string>>(() => ({
  transform: `translate3d(${pillState.value.x}px, 0, 0)`,
  width: `${pillState.value.width}px`,
  opacity: pillState.value.visible ? '1' : '0',
}))

function measurePill(instant = false) {
  const nav = navRef.value
  const tab = activeTab.value
  if (!nav || !tab) {
    pillState.value = { ...pillState.value, visible: false }
    return
  }
  const btn = nav.querySelector<HTMLElement>(`[data-nav-tab="${tab}"]`)
  if (!btn || btn.offsetWidth === 0) {
    pillState.value = { ...pillState.value, visible: false }
    return
  }
  const inset = 4
  const width = Math.max(44, btn.offsetWidth - inset * 2)
  const x = btn.offsetLeft + inset
  const wasHidden = !pillState.value.visible
  pillState.value = {
    x,
    width,
    visible: true,
    instant: instant || wasHidden,
  }
  if (instant || wasHidden) {
    requestAnimationFrame(() => {
      pillState.value = { ...pillState.value, instant: false }
    })
  }
}

function triggerTab(tab: NavTab) {
  triggerHaptic('selection')
  playUiSound('snap')
  if (tab === 'library') emit('open-library')
  else if (tab === 'catalog') emit('toggle-catalog')
  else if (tab === 'search') emit('open-search')
  else if (tab === 'review') emit('open-review')
  else if (tab === 'settings') emit('open-settings')
}

function hitTestTab(clientX: number): NavTab | null {
  const nav = navRef.value
  if (!nav) return null
  const buttons = nav.querySelectorAll<HTMLElement>('[data-nav-tab]')
  for (const btn of buttons) {
    const rect = btn.getBoundingClientRect()
    if (clientX >= rect.left && clientX <= rect.right) {
      return (btn.dataset.navTab as NavTab) || null
    }
  }
  return null
}

function onNavPointerDown(event: PointerEvent) {
  if (event.pointerType === 'mouse' && event.button !== 0) return
  activePointerId = event.pointerId
  pointerStartX = event.clientX
  didGlide = false
}

function onNavPointerMove(event: PointerEvent) {
  if (activePointerId === null || event.pointerId !== activePointerId) return
  if (!didGlide && Math.abs(event.clientX - pointerStartX) < 14) return
  didGlide = true
  const hit = hitTestTab(event.clientX)
  if (hit && hit !== glidingTab.value) {
    glidingTab.value = hit
    triggerHaptic('selection')
    playUiSound('snap')
    measurePill(false)
  }
}

function onNavPointerUp(event: PointerEvent) {
  if (activePointerId === null || event.pointerId !== activePointerId) return
  const target = didGlide ? glidingTab.value : null
  activePointerId = null
  glidingTab.value = null
  if (target) {
    triggerTab(target)
    // Suppress the trailing click after a glide
    window.setTimeout(() => {
      didGlide = false
    }, 60)
  } else {
    didGlide = false
    void nextTick(() => measurePill(false))
  }
}

function onItemClick(tab: NavTab) {
  if (didGlide) return
  triggerTab(tab)
}

watch(activeTab, () => {
  void nextTick(() => measurePill(false))
})

onMounted(() => {
  void nextTick(() => measurePill(true))
  if (typeof ResizeObserver !== 'undefined' && navRef.value) {
    resizeObserver = new ResizeObserver(() => measurePill(true))
    resizeObserver.observe(navRef.value)
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})
</script>

<template>
  <nav
    ref="navRef"
    class="mobile-bottom-nav"
    :class="{ 'is-hidden': hidden, 'is-gliding': !!glidingTab }"
    aria-label="移动端主导航"
    @pointerdown="onNavPointerDown"
    @pointermove="onNavPointerMove"
    @pointerup="onNavPointerUp"
    @pointercancel="onNavPointerUp"
  >
    <span
      class="mobile-nav-pill"
      :class="{ 'is-instant': pillState.instant }"
      :style="pillStyle"
      aria-hidden="true"
    />

    <button
      type="button"
      data-nav-tab="library"
      class="mobile-nav-item"
      :class="{ active: activeTab === 'library' }"
      :aria-pressed="!!libraryOpen"
      aria-label="资料管理"
      @click="onItemClick('library')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="book" :size="20" />
        <span v-if="hasRunningImport" class="mobile-nav-dot" aria-hidden="true" />
      </span>
      <span class="mobile-nav-label">资料</span>
    </button>

    <button
      type="button"
      data-nav-tab="catalog"
      class="mobile-nav-item"
      :class="{ active: activeTab === 'catalog' }"
      :aria-pressed="catalogOpen"
      aria-label="章节目录"
      @click="onItemClick('catalog')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="list" :size="20" />
      </span>
      <span class="mobile-nav-label">目录</span>
    </button>

    <button
      type="button"
      data-nav-tab="search"
      class="mobile-nav-item"
      :class="{ active: activeTab === 'search' }"
      :aria-pressed="searchOpen"
      aria-label="全库搜索"
      @click="onItemClick('search')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="search" :size="20" />
      </span>
      <span class="mobile-nav-label">搜索</span>
    </button>

    <button
      type="button"
      data-nav-tab="review"
      class="mobile-nav-item"
      :class="{ active: activeTab === 'review' }"
      :aria-pressed="!!reviewOpen"
      aria-label="复习中心"
      @click="onItemClick('review')"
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
      data-nav-tab="settings"
      class="mobile-nav-item"
      :class="{ active: activeTab === 'settings' }"
      :aria-pressed="settingsOpen"
      aria-label="阅读设置"
      @click="onItemClick('settings')"
    >
      <span class="mobile-nav-icon-wrap">
        <AppIcon name="settings" :size="20" />
      </span>
      <span class="mobile-nav-label">设置</span>
    </button>
  </nav>
</template>
