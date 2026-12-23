<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type {
  ReviewItemType,
  ReviewQueueItem,
  ReviewRating,
  ReviewSummary,
  SourceConfig,
  VocabItem,
} from '../types/library'
import { speakEnglish, stopSpeaking, type DictionaryAccent } from '../lib/dictionary'
import { chapterUrl } from '../lib/catalog'
import { api } from '../lib/request'
import { updateSyncedNote } from '../lib/noteStorage'
import {
  deleteVocabulary,
  exportVocabularyMarkdown,
  exportVocabularyTsv,
  fetchReviewQueue,
  fetchVocabulary,
  resetReviewSchedule,
  submitReviewResult,
  updateVocabulary,
} from '../lib/reviewApi'
import { useToast } from '../composables/useToast'
import { useStoragePaths } from '../composables/useStoragePaths'
import { useBottomSheetDrag } from '../composables/useBottomSheetDrag'
import { useMagneticIndicator } from '../composables/useMagneticIndicator'
import { playUiSound } from '../lib/uiSound'
import AppIcon from './AppIcon.vue'
import NoteBody from './NoteBody.vue'
import QuoteText from './QuoteText.vue'

export type ReviewTab = 'today' | 'overview' | 'vocab'

const props = defineProps<{
  sources: SourceConfig[]
  preferredAccent: DictionaryAccent
}>()

const emit = defineEmits<{
  'jump-chapter': [payload: { sourceId: string; pageId: string }]
  'jump-cloze': [payload: { sourceId: string; pageId: string; noteId: string }]
  'jump-vocab': [payload: { sourceId: string; pageId: string; word: string; contextSnippet?: string }]
  'review-changed': [payload: { sourceId?: string | null; pageId?: string | null; kind: 'cloze' | 'chapter' | 'vocab' | 'any' }]
}>()

const { showToast } = useToast()
const { showExportSuccessToast } = useStoragePaths()
const dialog = ref<HTMLDialogElement>()
const tabListRef = ref<HTMLElement>()
const dialogBodyRef = ref<HTMLElement>()
const todayFilterRef = ref<HTMLElement>()
const isOpen = ref(false)
const tab = ref<ReviewTab>('today')

const { sheetDragStyle, onHandlePointerDown, onBodyPointerDown, resetSnap } = useBottomSheetDrag({
  onClose: () => close(),
  scrollEl: dialogBodyRef,
})
useMagneticIndicator(tabListRef, { watchSource: () => [tab.value, isOpen.value] })

const summary = ref<ReviewSummary>({
  dueTotal: 0,
  dueCloze: 0,
  dueChapter: 0,
  dueVocab: 0,
  totalCloze: 0,
  totalChapter: 0,
  totalVocab: 0,
})

// Tab 1: Today's Review (quiet flashcard stream)
const todayFilter = ref<'all' | ReviewItemType>('all')
useMagneticIndicator(todayFilterRef, { watchSource: () => [todayFilter.value, tab.value, isOpen.value] })
const todayLoading = ref(false)
const todayQueue = ref<ReviewQueueItem[]>([])
const sessionTotal = ref(0)
const sessionDone = ref(0)
const revealed = ref(false)
const submitting = ref(false)

// Tab 2: Overview (all cloze + review chapters across books)
const overviewLoading = ref(false)
const overviewItems = ref<ReviewQueueItem[]>([])
const overviewSource = ref('')
const overviewType = ref<'all' | 'cloze' | 'chapter'>('all')
const overviewQuery = ref('')

// Tab 3: Vocabulary book
const vocabLoading = ref(false)
const vocabItems = ref<VocabItem[]>([])
const vocabStats = ref({ total: 0, masteredCount: 0, learningCount: 0 })
const vocabSource = ref('')
const vocabMastery = ref<'all' | 'learning' | 'mastered'>('all')
const vocabQuery = ref('')

// Audio state
const playingKey = ref<string | null>(null)

const TAB_ORDER: ReviewTab[] = ['today', 'overview', 'vocab']

const currentCard = computed<ReviewQueueItem | null>(() => todayQueue.value[0] ?? null)

const progressPercent = computed(() => {
  if (!sessionTotal.value) return 0
  return Math.min(100, Math.round((sessionDone.value / sessionTotal.value) * 100))
})

const hasAnyLearningItems = computed(
  () => summary.value.totalCloze + summary.value.totalChapter + summary.value.totalVocab > 0,
)

const filteredOverview = computed(() => {
  const q = overviewQuery.value.trim().toLowerCase()
  return overviewItems.value.filter(item => {
    if (overviewSource.value && item.sourceId !== overviewSource.value) return false
    if (overviewType.value !== 'all' && item.itemType !== overviewType.value) return false
    if (!q) return true
    const hay = `${item.sourceName} ${item.pageTitle} ${item.quote || ''} ${item.content || ''} ${item.notePreview || ''} ${(item.tags || []).join(' ')}`.toLowerCase()
    return hay.includes(q)
  })
})

const filteredVocab = computed(() => {
  const q = vocabQuery.value.trim().toLowerCase()
  return vocabItems.value.filter(item => {
    if (vocabSource.value && item.sourceId !== vocabSource.value) return false
    if (vocabMastery.value === 'learning' && item.mastered) return false
    if (vocabMastery.value === 'mastered' && !item.mastered) return false
    if (!q) return true
    const meaningsText = item.meanings.map(m => `${m.pos} ${m.text}`).join(' ')
    const hay = `${item.word} ${item.phonetic} ${meaningsText} ${item.contextSnippet} ${item.note} ${item.sourceName} ${item.pageTitle}`.toLowerCase()
    return hay.includes(q)
  })
})

const accentsOrder = computed<Array<{ id: DictionaryAccent; label: string; aria: string }>>(() => {
  const us = { id: 'us' as const, label: 'US', aria: '美式发音' }
  const uk = { id: 'uk' as const, label: 'UK', aria: '英式发音' }
  return props.preferredAccent === 'uk' ? [uk, us] : [us, uk]
})

function posTone(posLabel: string): string {
  const p = posLabel.toLowerCase()
  if (p.startsWith('n')) return 'noun'
  if (p.startsWith('v')) return 'verb'
  if (p.startsWith('adj')) return 'adj'
  if (p.startsWith('adv')) return 'adv'
  return 'other'
}

function playWord(word: string, accent: DictionaryAccent, key: string) {
  const target = word.trim()
  if (!target) return
  if (playingKey.value === key) {
    stopSpeaking()
    playingKey.value = null
    return
  }
  speakEnglish(target, accent, {
    onStart: () => {
      playingKey.value = key
    },
    onEnd: () => {
      if (playingKey.value === key) playingKey.value = null
    },
  })
}

function formatDueStatus(item: { isDue: boolean; dueAt: string; schedule: { reps: number } }): string {
  if (item.schedule.reps === 0) return '新加入 · 今日可刷'
  if (item.isDue) return '今日到期'
  const dueMs = Date.parse(item.dueAt)
  if (Number.isNaN(dueMs)) return '待安排'
  const diffDays = Math.ceil((dueMs - Date.now()) / 86_400_000)
  if (diffDays <= 0) return '今日到期'
  if (diffDays === 1) return '明天复习'
  return `${diffDays} 天后复习`
}

let todaySeq = 0
let overviewSeq = 0
let vocabSeq = 0

async function loadTodayQueue() {
  const seq = ++todaySeq
  todayLoading.value = true
  revealed.value = false
  stopSpeaking()
  playingKey.value = null
  try {
    const types = todayFilter.value === 'all' ? undefined : [todayFilter.value]
    const res = await fetchReviewQueue({ types, dueOnly: true, limit: 120 })
    if (seq !== todaySeq) return
    summary.value = res.summary
    todayQueue.value = res.items
    sessionTotal.value = res.items.length
    sessionDone.value = 0
  } catch (err) {
    if (seq !== todaySeq) return
    showToast(err instanceof Error ? err.message : '加载今日复习队列失败', 'error')
  } finally {
    if (seq === todaySeq) todayLoading.value = false
  }
}

async function loadOverview() {
  const seq = ++overviewSeq
  overviewLoading.value = true
  try {
    const res = await fetchReviewQueue({ types: ['cloze', 'chapter'], dueOnly: false, limit: 300 })
    if (seq !== overviewSeq) return
    summary.value = res.summary
    overviewItems.value = res.items
  } catch (err) {
    if (seq !== overviewSeq) return
    showToast(err instanceof Error ? err.message : '加载待复习总览失败', 'error')
  } finally {
    if (seq === overviewSeq) overviewLoading.value = false
  }
}

async function loadVocab() {
  const seq = ++vocabSeq
  vocabLoading.value = true
  try {
    const res = await fetchVocabulary({ limit: 500 })
    if (seq !== vocabSeq) return
    vocabItems.value = res.items
    vocabStats.value = {
      total: res.total,
      masteredCount: res.masteredCount,
      learningCount: res.learningCount,
    }
  } catch (err) {
    if (seq !== vocabSeq) return
    showToast(err instanceof Error ? err.message : '加载生词本失败', 'error')
  } finally {
    if (seq === vocabSeq) vocabLoading.value = false
  }
}

function selectTab(next: ReviewTab) {
  stopSpeaking()
  playingKey.value = null
  tab.value = next
  if (next === 'today') void loadTodayQueue()
  else if (next === 'overview') void loadOverview()
  else void loadVocab()
}

function selectTodayFilter(next: 'all' | ReviewItemType) {
  todayFilter.value = next
  void loadTodayQueue()
}

function onTabKeydown(event: KeyboardEvent) {
  const idx = TAB_ORDER.indexOf(tab.value)
  if (idx < 0) return
  let nextIdx = -1
  if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
  else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
  else if (event.key === 'Home') nextIdx = 0
  else if (event.key === 'End') nextIdx = TAB_ORDER.length - 1
  if (nextIdx < 0) return
  event.preventDefault()
  selectTab(TAB_ORDER[nextIdx])
  const buttons = tabListRef.value?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  buttons?.[nextIdx]?.focus()
}

function revealCurrent() {
  if (!currentCard.value || revealed.value) return
  revealed.value = true
}

async function rateCurrent(rating: ReviewRating) {
  const card = currentCard.value
  if (!card || submitting.value) return
  submitting.value = true
  stopSpeaking()
  playingKey.value = null
  try {
    await submitReviewResult(card.itemType, card.itemId, rating)
    const rest = todayQueue.value.slice(1)
    if (rating === 'again') {
      // Gently push to the end of the current session so the user reinforces it once more
      todayQueue.value = [...rest, card]
    } else {
      playUiSound('chime')
      todayQueue.value = rest
      sessionDone.value = Math.min(sessionTotal.value, sessionDone.value + 1)
      summary.value = {
        ...summary.value,
        dueTotal: Math.max(0, summary.value.dueTotal - 1),
        dueCloze: card.itemType === 'cloze' ? Math.max(0, summary.value.dueCloze - 1) : summary.value.dueCloze,
        dueChapter: card.itemType === 'chapter' ? Math.max(0, summary.value.dueChapter - 1) : summary.value.dueChapter,
        dueVocab: card.itemType === 'vocab' ? Math.max(0, summary.value.dueVocab - 1) : summary.value.dueVocab,
      }
    }
    revealed.value = false
    emit('review-changed', { sourceId: card.sourceId, pageId: card.pageId, kind: card.itemType })
  } catch (err) {
    showToast(err instanceof Error ? err.message : '提交复习评分失败', 'error')
  } finally {
    submitting.value = false
  }
}

async function removeFromReview(item: ReviewQueueItem) {
  if (submitting.value) return
  submitting.value = true
  try {
    if (item.itemType === 'cloze') {
      await updateSyncedNote(item.itemId, { cloze: false })
      showToast('已取消挖空复习', 'info')
    } else if (item.itemType === 'chapter' && item.sourceId && item.pageId) {
      await api(`${chapterUrl(item.sourceId, item.pageId)}/state`, 'PUT', { review_flag: false })
      showToast('已移出待复习章节', 'info')
    } else if (item.itemType === 'vocab') {
      await updateVocabulary(item.itemId, { mastered: true })
      showToast('已标为掌握，移出今日队列', 'success')
    }
    emit('review-changed', { sourceId: item.sourceId, pageId: item.pageId, kind: item.itemType })
    if (tab.value === 'today') {
      todayQueue.value = todayQueue.value.filter(q => !(q.itemType === item.itemType && q.itemId === item.itemId))
      sessionTotal.value = Math.max(sessionDone.value, sessionTotal.value - 1)
      revealed.value = false
      const refreshed = await fetchReviewQueue({ dueOnly: true, limit: 1 })
      summary.value = refreshed.summary
    } else {
      await loadOverview()
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '操作失败', 'error')
  } finally {
    submitting.value = false
  }
}

async function resetItemSchedule(item: ReviewQueueItem) {
  try {
    await resetReviewSchedule(item.itemType, item.itemId)
    showToast('已重置复习进度，立即可重新复习', 'success')
    emit('review-changed', { sourceId: item.sourceId, pageId: item.pageId, kind: item.itemType })
    if (tab.value === 'overview') await loadOverview()
    else if (tab.value === 'today') await loadTodayQueue()
  } catch (err) {
    showToast(err instanceof Error ? err.message : '重置进度失败', 'error')
  }
}

async function toggleVocabMastered(item: VocabItem) {
  try {
    const next = !item.mastered
    await updateVocabulary(item.id, { mastered: next })
    if (next) playUiSound('chime')
    showToast(next ? `已将「${item.word}」标为掌握` : `已将「${item.word}」恢复到复习队列`, next ? 'success' : 'info')
    emit('review-changed', { sourceId: item.sourceId, pageId: item.pageId, kind: 'vocab' })
    await loadVocab()
    const refreshed = await fetchReviewQueue({ dueOnly: true, limit: 1 })
    summary.value = refreshed.summary
  } catch (err) {
    showToast(err instanceof Error ? err.message : '更新生词状态失败', 'error')
  }
}

async function removeVocabItem(item: VocabItem) {
  try {
    await deleteVocabulary(item.id)
    showToast(`已删除生词「${item.word}」`, 'info')
    emit('review-changed', { sourceId: item.sourceId, pageId: item.pageId, kind: 'vocab' })
    await loadVocab()
    const refreshed = await fetchReviewQueue({ dueOnly: true, limit: 1 })
    summary.value = refreshed.summary
  } catch (err) {
    showToast(err instanceof Error ? err.message : '删除生词失败', 'error')
  }
}

function handleJumpItem(item: ReviewQueueItem) {
  if (!item.canJump || !item.sourceId || !item.pageId) return
  close()
  if (item.itemType === 'cloze') {
    emit('jump-cloze', { sourceId: item.sourceId, pageId: item.pageId, noteId: item.itemId })
  } else if (item.itemType === 'chapter') {
    emit('jump-chapter', { sourceId: item.sourceId, pageId: item.pageId })
  } else if (item.itemType === 'vocab') {
    emit('jump-vocab', {
      sourceId: item.sourceId,
      pageId: item.pageId,
      word: item.word || '',
      contextSnippet: item.contextSnippet,
    })
  }
}

function handleJumpVocab(item: VocabItem) {
  if (!item.canJump || !item.sourceId || !item.pageId) return
  close()
  emit('jump-vocab', {
    sourceId: item.sourceId,
    pageId: item.pageId,
    word: item.word,
    contextSnippet: item.contextSnippet,
  })
}

async function handleExportMarkdown() {
  if (!filteredVocab.value.length) return
  try {
    const outcome = await exportVocabularyMarkdown(filteredVocab.value)
    showExportSuccessToast(outcome, `已导出 ${filteredVocab.value.length} 条生词为 Markdown`)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出失败', 'error')
  }
}

async function handleExportTsv() {
  if (!filteredVocab.value.length) return
  try {
    const outcome = await exportVocabularyTsv(filteredVocab.value)
    showExportSuccessToast(outcome, `已导出 ${filteredVocab.value.length} 条生词为 Anki TSV`)
  } catch (e) {
    showToast(e instanceof Error ? e.message : '导出失败', 'error')
  }
}

function onDialogKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
    return
  }
  if (tab.value !== 'today' || !currentCard.value || submitting.value) return
  const target = event.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) {
    return
  }
  if ((event.key === ' ' || event.key === 'Enter') && !revealed.value) {
    const isCardActionBtn = !!target?.closest?.('.dict-audio-pill, .review-card-head button')
    if (event.key === 'Enter' && target?.tagName === 'BUTTON' && !target.classList.contains('review-reveal-btn') && !target.classList.contains('review-cloze-blank')) {
      return
    }
    if (event.key === ' ' && isCardActionBtn) return
    event.preventDefault()
    revealCurrent()
    return
  }
  if (revealed.value) {
    if (event.key === '1') {
      event.preventDefault()
      void rateCurrent('again')
    } else if (event.key === '2') {
      event.preventDefault()
      void rateCurrent('hard')
    } else if (event.key === '3') {
      event.preventDefault()
      void rateCurrent('good')
    }
  }
}

function open(initialTab: ReviewTab = 'today') {
  isOpen.value = true
  resetSnap()
  selectTab(initialTab)
  if (dialog.value && !dialog.value.open) {
    dialog.value.showModal()
  }
}

function close() {
  stopSpeaking()
  playingKey.value = null
  isOpen.value = false
  if (dialog.value?.open) {
    dialog.value.close()
  }
}

function onNativeClose() {
  stopSpeaking()
  playingKey.value = null
  isOpen.value = false
}

onBeforeUnmount(() => {
  stopSpeaking()
})

defineExpose({ open, close, isOpen })
</script>
<template>
  <dialog
    ref="dialog"
    class="library-dialog review-dialog"
    aria-label="复习中心"
    @close="onNativeClose"
    @keydown="onDialogKeydown"
    @click="($event.target === dialog) && close()"
  >
    <div class="dialog-shell" :style="sheetDragStyle">
      <div class="mobile-sheet-grabber-wrap" @pointerdown="onHandlePointerDown">
        <span class="mobile-sheet-grabber" aria-hidden="true" />
      </div>
      <header class="dialog-header" @pointerdown="onHandlePointerDown">
        <div class="review-dialog-title">
          <h2>复习中心</h2>
          <span v-if="summary.dueTotal > 0" class="review-header-pill">今日待复习 {{ summary.dueTotal }} 项</span>
          <span v-else class="review-header-pill is-calm">今日已清零</span>
        </div>
        <button type="button" class="btn-ghost" @click="close">
          <span>返回阅读</span>
          <AppIcon name="close" :size="15" />
        </button>
      </header>

      <div ref="tabListRef" class="dialog-tabs" role="tablist" aria-label="复习中心分类" @keydown="onTabKeydown">
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'today' }"
          :aria-selected="tab === 'today'"
          :tabindex="tab === 'today' ? 0 : -1"
          @click="selectTab('today')"
        >
          <span class="dialog-tab-label">今日复习</span>
          <span v-if="summary.dueTotal > 0" class="dialog-tab-badge">{{ summary.dueTotal }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'overview' }"
          :aria-selected="tab === 'overview'"
          :tabindex="tab === 'overview' ? 0 : -1"
          @click="selectTab('overview')"
        >
          <span class="dialog-tab-label">待复习总览</span>
          <span class="dialog-tab-badge">{{ summary.totalCloze + summary.totalChapter }}</span>
        </button>
        <button
          type="button"
          role="tab"
          class="dialog-tab"
          :class="{ active: tab === 'vocab' }"
          :aria-selected="tab === 'vocab'"
          :tabindex="tab === 'vocab' ? 0 : -1"
          @click="selectTab('vocab')"
        >
          <span class="dialog-tab-label">生词本</span>
          <span class="dialog-tab-badge">{{ vocabStats.total || summary.totalVocab }}</span>
        </button>
      </div>

      <div ref="dialogBodyRef" class="dialog-body review-dialog-body" @pointerdown="onBodyPointerDown">
        <!-- TAB 1: Today's Review (Quiet Card Stream) -->
        <section v-if="tab === 'today'" class="review-tab-pane review-today-pane">
          <div class="review-toolbar">
            <div ref="todayFilterRef" class="review-filter-pills" role="group" aria-label="按类型筛选今日复习">
              <button
                type="button"
                class="review-pill"
                :class="{ active: todayFilter === 'all' }"
                @click="selectTodayFilter('all')"
              >
                全部 <span class="review-pill-count">{{ summary.dueTotal }}</span>
              </button>
              <button
                type="button"
                class="review-pill"
                :class="{ active: todayFilter === 'cloze' }"
                @click="selectTodayFilter('cloze')"
              >
                挖空 <span class="review-pill-count">{{ summary.dueCloze }}</span>
              </button>
              <button
                type="button"
                class="review-pill"
                :class="{ active: todayFilter === 'chapter' }"
                @click="selectTodayFilter('chapter')"
              >
                章节 <span class="review-pill-count">{{ summary.dueChapter }}</span>
              </button>
              <button
                type="button"
                class="review-pill"
                :class="{ active: todayFilter === 'vocab' }"
                @click="selectTodayFilter('vocab')"
              >
                生词 <span class="review-pill-count">{{ summary.dueVocab }}</span>
              </button>
            </div>
            <div v-if="sessionTotal > 0" class="review-progress-meta" aria-label="本轮进度">
              <span>{{ Math.min(sessionDone + (currentCard ? 1 : 0), sessionTotal) }} / {{ sessionTotal }}</span>
            </div>
          </div>

          <div v-if="sessionTotal > 0" class="review-progress-track" aria-hidden="true">
            <div class="review-progress-fill" :style="{ width: progressPercent + '%' }" />
          </div>

          <div v-if="todayLoading" class="review-empty-state">
            <p class="review-empty-sub">正在整理今日复习队列…</p>
          </div>

          <!-- Active Flashcard -->
          <div v-else-if="currentCard" class="review-stage">
            <article class="review-card" :data-kind="currentCard.itemType">
              <header class="review-card-head">
                <div class="review-card-meta">
                  <span class="review-kind-badge" :data-kind="currentCard.itemType">
                    {{ currentCard.itemType === 'cloze' ? '挖空自测' : currentCard.itemType === 'chapter' ? '待复习章节' : '生词记忆' }}
                  </span>
                  <span v-if="currentCard.sourceName" class="review-source-pill">{{ currentCard.sourceName }}</span>
                  <span v-if="currentCard.pageTitle" class="review-page-crumb">{{ currentCard.pageTitle }}</span>
                </div>
                <button
                  v-if="currentCard.canJump"
                  type="button"
                  class="btn-ghost btn-sm"
                  @click="handleJumpItem(currentCard)"
                >
                  <AppIcon name="external" :size="13" />
                  <span>{{ currentCard.itemType === 'chapter' ? '跳转精读' : currentCard.itemType === 'vocab' ? '跳转出处' : '跳转原文' }}</span>
                </button>
              </header>

              <!-- Cloze Card Body -->
              <div v-if="currentCard.itemType === 'cloze'" class="review-card-body">
                <div class="review-cloze-context">
                  <span v-if="currentCard.anchor?.prefix" class="review-cloze-affix">…{{ currentCard.anchor.prefix }}</span>
                  <button
                    v-if="!revealed"
                    type="button"
                    class="review-cloze-blank"
                    @click="revealCurrent"
                  >
                    点击或按空格揭晓挖空内容
                  </button>
                  <span v-else class="review-cloze-answer">
                    <QuoteText :quote="currentCard.quote || ''" :anchor="currentCard.anchor" variant="card" />
                  </span>
                  <span v-if="currentCard.anchor?.suffix" class="review-cloze-affix">{{ currentCard.anchor.suffix }}…</span>
                </div>

                <div v-if="revealed && currentCard.content?.trim()" class="review-card-note">
                  <div class="review-card-note-label">我的批注</div>
                  <NoteBody :content="currentCard.content" />
                </div>

                <div v-if="currentCard.tags?.length" class="review-card-tags">
                  <span v-for="t in currentCard.tags" :key="t" class="tag-pill">#{{ t }}</span>
                </div>
              </div>

              <!-- Chapter Card Body -->
              <div v-else-if="currentCard.itemType === 'chapter'" class="review-card-body">
                <h3 class="review-chapter-title">{{ currentCard.pageTitle || '未命名章节' }}</h3>
                <p class="review-chapter-sub">
                  当前学习进度 {{ currentCard.progress ?? 0 }}%
                  <template v-if="currentCard.schedule.reps > 0"> · 已复习 {{ currentCard.schedule.reps }} 次</template>
                </p>

                <div v-if="revealed" class="review-card-note">
                  <div class="review-card-note-label">章节学习笔记</div>
                  <NoteBody v-if="currentCard.note?.trim()" :content="currentCard.note" />
                  <p v-else class="review-muted-hint">本章暂无个人笔记，可点击右上角「跳转精读」回看正文。</p>
                </div>
              </div>

              <!-- Vocabulary Card Body -->
              <div v-else class="review-card-body">
                <div class="review-vocab-head">
                  <h3 class="review-vocab-word">{{ currentCard.word }}</h3>
                  <span v-if="currentCard.lemmaHint" class="review-vocab-lemma">{{ currentCard.lemmaHint }}</span>
                </div>

                <div class="dict-audio-row review-audio-row" role="group" aria-label="英美发音">
                  <button
                    v-for="acc in accentsOrder"
                    :key="acc.id"
                    type="button"
                    class="dict-audio-pill"
                    :class="{
                      preferred: preferredAccent === acc.id,
                      playing: playingKey === `card:${currentCard.itemId}:${acc.id}`,
                    }"
                    @click="playWord(currentCard.word || '', acc.id, `card:${currentCard.itemId}:${acc.id}`)"
                  >
                    <span class="dict-audio-badge">{{ acc.label }}</span>
                    <span v-if="currentCard.phonetic" class="dict-phonetic">/{{ currentCard.phonetic }}/</span>
                    <AppIcon name="volume" :size="13" class="dict-speaker-icon" />
                  </button>
                </div>

                <p v-if="currentCard.contextSnippet" class="review-vocab-context">
                  “{{ currentCard.contextSnippet }}”
                </p>

                <div v-if="revealed" class="review-vocab-answer">
                  <ul v-if="currentCard.meanings?.length" class="dict-meanings-list">
                    <li v-for="(m, idx) in currentCard.meanings" :key="idx" class="dict-meaning-item">
                      <span v-if="m.pos" class="dict-pos-pill" :data-tone="posTone(m.pos)">{{ m.pos }}</span>
                      <span class="dict-meaning-text">{{ m.text }}</span>
                    </li>
                  </ul>
                  <p v-else class="review-muted-hint">暂未收录中文释义。</p>
                  <p v-if="currentCard.note" class="review-vocab-note">{{ currentCard.note }}</p>
                </div>
              </div>

              <footer class="review-card-foot">
                <template v-if="!revealed">
                  <button type="button" class="btn-primary review-reveal-btn" @click="revealCurrent">
                    <span>显示答案</span>
                    <kbd>Space</kbd>
                  </button>
                </template>
                <template v-else>
                  <div class="review-rating-group" role="group" aria-label="复习掌握度评分">
                    <button
                      type="button"
                      class="review-rate-btn is-again"
                      :disabled="submitting"
                      @click="rateCurrent('again')"
                    >
                      <span>忘掉</span>
                      <kbd>1</kbd>
                    </button>
                    <button
                      type="button"
                      class="review-rate-btn is-hard"
                      :disabled="submitting"
                      @click="rateCurrent('hard')"
                    >
                      <span>模糊</span>
                      <kbd>2</kbd>
                    </button>
                    <button
                      type="button"
                      class="review-rate-btn is-good"
                      :disabled="submitting"
                      @click="rateCurrent('good')"
                    >
                      <span>记得</span>
                      <kbd>3</kbd>
                    </button>
                  </div>
                  <button
                    type="button"
                    class="btn-ghost btn-sm review-dismiss-btn"
                    :disabled="submitting"
                    @click="removeFromReview(currentCard)"
                  >
                    {{ currentCard.itemType === 'vocab' ? '标为已掌握' : currentCard.itemType === 'cloze' ? '取消挖空' : '移出待复习' }}
                  </button>
                </template>
              </footer>
            </article>

            <p class="review-kbd-hint">
              <span><kbd>Space</kbd> 揭晓</span>
              <span><kbd>1</kbd> 忘掉 · <kbd>2</kbd> 模糊 · <kbd>3</kbd> 记得</span>
              <span><kbd>Esc</kbd> 关闭</span>
            </p>
          </div>

          <!-- Calm Completion or Gentle Empty State -->
          <div v-else class="review-empty-state">
            <div class="review-empty-icon">
              <AppIcon :name="hasAnyLearningItems ? 'check' : 'book-open'" :size="24" />
            </div>
            <template v-if="hasAnyLearningItems">
              <h3>{{ todayFilter === 'all' ? '今日复习已全部完成' : '当前分类暂无到期项目' }}</h3>
              <p class="review-empty-sub">节奏舒缓，记忆正在沉淀。可以切到「待复习总览」或「生词本」随时回顾，也可以安心继续阅读。</p>
              <div class="review-empty-actions">
                <button v-if="todayFilter !== 'all'" type="button" class="btn-sm" @click="selectTodayFilter('all')">
                  查看全部分类
                </button>
                <button type="button" class="btn-ghost btn-sm" @click="selectTab('overview')">
                  浏览待复习总览
                </button>
                <button type="button" class="btn-ghost btn-sm" @click="selectTab('vocab')">
                  打开生词本
                </button>
              </div>
            </template>
            <template v-else>
              <h3>复习中心尚未收录内容</h3>
              <p class="review-empty-sub">在日常阅读中随手积累，系统会按轻量间隔复习节奏为你安排每日回顾：</p>
              <ul class="review-empty-guide">
                <li><strong>挖空自测</strong>：划选正文关键结论或公式，点击「挖空」按钮。</li>
                <li><strong>章节复习</strong>：在章节顶部点击「标记复习」，加入跨书复习清单。</li>
                <li><strong>生词本</strong>：划选英文单词查词时，点击浮卡底部「生词本」即可收录。</li>
              </ul>
            </template>
          </div>
        </section>

        <!-- TAB 2: Overview (All Cloze & Review Chapters across books) -->
        <section v-else-if="tab === 'overview'" class="review-tab-pane review-list-pane">
          <div class="review-list-controls">
            <div class="search-box review-search-box">
              <AppIcon name="search" :size="13" />
              <input v-model="overviewQuery" type="search" aria-label="搜索待复习内容" placeholder="搜索章节、原文或标签…" />
            </div>
            <select v-model="overviewSource" class="review-select" aria-label="按资料源筛选">
              <option value="">全部资料源</option>
              <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
            <div class="review-filter-pills" role="group" aria-label="按类型筛选">
              <button type="button" class="review-pill" :class="{ active: overviewType === 'all' }" @click="overviewType = 'all'">全部</button>
              <button type="button" class="review-pill" :class="{ active: overviewType === 'cloze' }" @click="overviewType = 'cloze'">挖空</button>
              <button type="button" class="review-pill" :class="{ active: overviewType === 'chapter' }" @click="overviewType = 'chapter'">章节</button>
            </div>
          </div>

          <div v-if="overviewLoading" class="review-empty-state">
            <p class="review-empty-sub">正在加载待复习清单…</p>
          </div>
          <div v-else-if="!filteredOverview.length" class="review-empty-state">
            <p class="review-empty-sub">暂无符合条件的待复习章节或挖空卡片。</p>
          </div>
          <div v-else class="review-item-list">
            <article v-for="item in filteredOverview" :key="`${item.itemType}:${item.itemId}`" class="review-row-card">
              <div class="review-row-main">
                <div class="review-row-head">
                  <span class="review-kind-badge" :data-kind="item.itemType">
                    {{ item.itemType === 'cloze' ? '挖空' : '章节' }}
                  </span>
                  <span class="review-source-pill">{{ item.sourceName }}</span>
                  <span class="review-row-title">{{ item.pageTitle }}</span>
                  <span class="review-due-tag" :class="{ due: item.isDue }">{{ formatDueStatus(item) }}</span>
                </div>
                <p v-if="item.itemType === 'cloze'" class="review-row-excerpt">
                  <QuoteText :quote="item.quote || ''" :anchor="item.anchor" variant="card" />
                </p>
                <p v-else-if="item.notePreview" class="review-row-excerpt">{{ item.notePreview }}</p>
              </div>
              <div class="review-row-actions">
                <button v-if="item.canJump" type="button" class="btn-ghost btn-sm" @click="handleJumpItem(item)">
                  <AppIcon name="external" :size="12" />
                  <span>{{ item.itemType === 'chapter' ? '精读' : '原文' }}</span>
                </button>
                <button
                  v-if="item.schedule.reps > 0 || item.schedule.lastReviewedAt"
                  type="button"
                  class="btn-ghost btn-sm"
                  title="重置复习进度，立即可重新刷题"
                  @click="resetItemSchedule(item)"
                >
                  <AppIcon name="rotate-ccw" :size="12" />
                  <span>重置</span>
                </button>
                <button
                  type="button"
                  class="btn-ghost btn-sm"
                  @click="removeFromReview(item)"
                >
                  {{ item.itemType === 'cloze' ? '取消挖空' : '取消复习' }}
                </button>
              </div>
            </article>
          </div>
        </section>

        <!-- TAB 3: Vocabulary Book -->
        <section v-else class="review-tab-pane review-list-pane">
          <div class="review-list-controls">
            <div class="search-box review-search-box">
              <AppIcon name="search" :size="13" />
              <input v-model="vocabQuery" type="search" aria-label="搜索生词本" placeholder="搜索单词、释义或例句…" />
            </div>
            <select v-model="vocabSource" class="review-select" aria-label="按来源资料源筛选">
              <option value="">全部资料源</option>
              <option v-for="s in sources" :key="s.id" :value="s.id">{{ s.name }}</option>
            </select>
            <div class="review-filter-pills" role="group" aria-label="按掌握状态筛选">
              <button type="button" class="review-pill" :class="{ active: vocabMastery === 'all' }" @click="vocabMastery = 'all'">
                全部 <span class="review-pill-count">{{ vocabStats.total }}</span>
              </button>
              <button type="button" class="review-pill" :class="{ active: vocabMastery === 'learning' }" @click="vocabMastery = 'learning'">
                学习中 <span class="review-pill-count">{{ vocabStats.learningCount }}</span>
              </button>
              <button type="button" class="review-pill" :class="{ active: vocabMastery === 'mastered' }" @click="vocabMastery = 'mastered'">
                已掌握 <span class="review-pill-count">{{ vocabStats.masteredCount }}</span>
              </button>
            </div>
            <div class="review-export-group">
              <button
                type="button"
                class="btn-ghost btn-sm"
                :disabled="!filteredVocab.length"
                title="导出当前筛选生词为 Markdown"
                @click="handleExportMarkdown"
              >
                <AppIcon name="download" :size="12" />
                <span>Markdown</span>
              </button>
              <button
                type="button"
                class="btn-ghost btn-sm"
                :disabled="!filteredVocab.length"
                title="导出为 Anki 可直接导入的 TSV 文件"
                @click="handleExportTsv"
              >
                <AppIcon name="download" :size="12" />
                <span>Anki TSV</span>
              </button>
            </div>
          </div>

          <div v-if="vocabLoading" class="review-empty-state">
            <p class="review-empty-sub">正在加载生词本…</p>
          </div>
          <div v-else-if="!filteredVocab.length" class="review-empty-state">
            <p class="review-empty-sub">
              {{ vocabStats.total ? '没有匹配的生词记录。' : '生词本还是空的，划选英文单词查词时点「生词本」即可收录。' }}
            </p>
          </div>
          <div v-else class="review-item-list">
            <article
              v-for="item in filteredVocab"
              :key="item.id"
              class="review-row-card vocab-row-card"
              :class="{ 'is-mastered': item.mastered }"
            >
              <div class="review-row-main">
                <div class="review-row-head">
                  <strong class="vocab-row-word">{{ item.word }}</strong>
                  <span v-if="item.phonetic" class="vocab-row-phonetic">/{{ item.phonetic }}/</span>
                  <div class="vocab-row-audio">
                    <button
                      v-for="acc in accentsOrder"
                      :key="acc.id"
                      type="button"
                      class="vocab-mini-audio"
                      :class="{ playing: playingKey === `list:${item.id}:${acc.id}` }"
                      :aria-label="`${acc.aria} ${item.word}`"
                      @click="playWord(item.word, acc.id, `list:${item.id}:${acc.id}`)"
                    >
                      <span>{{ acc.label }}</span>
                      <AppIcon name="volume" :size="11" />
                    </button>
                  </div>
                  <span v-if="item.lookupCount > 1" class="vocab-lookup-pill">查词 {{ item.lookupCount }} 次</span>
                  <span v-if="item.mastered" class="review-due-tag">已掌握</span>
                </div>
                <p v-if="item.meanings.length" class="vocab-row-meanings">
                  {{ item.meanings.map(m => (m.pos ? `${m.pos} ${m.text}` : m.text)).join('；') }}
                </p>
                <p v-if="item.contextSnippet" class="vocab-row-context">“{{ item.contextSnippet }}”</p>
                <div v-if="item.sourceName || item.pageTitle" class="vocab-row-origin">
                  <button
                    v-if="item.canJump"
                    type="button"
                    class="vocab-origin-link"
                    @click="handleJumpVocab(item)"
                  >
                    <AppIcon name="book-open" :size="11" />
                    <span>{{ [item.sourceName, item.pageTitle].filter(Boolean).join(' · ') }}</span>
                  </button>
                  <span v-else class="vocab-origin-muted">
                    {{ [item.sourceName, item.pageTitle].filter(Boolean).join(' · ') }}（原章节已移除）
                  </span>
                </div>
              </div>
              <div class="review-row-actions">
                <button
                  type="button"
                  class="btn-ghost btn-sm"
                  @click="toggleVocabMastered(item)"
                >
                  <AppIcon :name="item.mastered ? 'rotate-ccw' : 'check'" :size="12" />
                  <span>{{ item.mastered ? '重新学习' : '已掌握' }}</span>
                </button>
                <button
                  type="button"
                  class="btn-ghost btn-sm danger"
                  :aria-label="`删除生词 ${item.word}`"
                  @click="removeVocabItem(item)"
                >
                  <AppIcon name="trash" :size="12" />
                </button>
              </div>
            </article>
          </div>
        </section>
      </div>
    </div>
  </dialog>
</template>
