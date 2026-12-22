<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { isLocalBackend, pickAndInstallOfflineDictionary } from '../lib/backend'
import {
  clearDictionaryLookupCache,
  formatDictionaryNoteMarkdown,
  formatDictionaryPlainText,
  lookupDictionary,
  speakEnglish,
  stopSpeaking,
  type DictionaryAccent,
  type DictionaryLookupResult,
} from '../lib/dictionary'
import {
  deleteVocabulary,
  fetchVocabularyStatus,
  saveVocabulary,
} from '../lib/reviewApi'
import { useToast } from '../composables/useToast'
import AppIcon from './AppIcon.vue'

export interface AnchorRect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

const props = defineProps<{
  query: string
  anchorRect: AnchorRect
  preferredAccent: DictionaryAccent
  sourceId?: string | null
  pageId?: string | null
  pageTitle?: string
  contextSnippet?: string
}>()

const emit = defineEmits<{
  close: []
  'append-to-note': [markdown: string]
  'vocab-change': []
}>()

const { showToast } = useToast()

const cardEl = ref<HTMLElement>()
const bodyScrollEl = ref<HTMLElement>()
const loading = ref(true)
const error = ref('')
const entry = ref<DictionaryLookupResult | null>(null)
const playingAccent = ref<DictionaryAccent | null>(null)
const copied = ref(false)
const noted = ref(false)
const vocabId = ref<string | null>(null)
const vocabBusy = ref(false)
const importingDict = ref(false)
const localMode = isLocalBackend()
const hasScrollOverflow = ref(false)

async function handleImportOfflineDict() {
  if (importingDict.value) return
  importingDict.value = true
  try {
    const status = await pickAndInstallOfflineDictionary()
    clearDictionaryLookupCache()
    showToast(`已挂载离线词典（${status.entries.toLocaleString()} 词条）`, 'success')
    await fetchEntry(props.query)
  } catch (err) {
    const msg = err instanceof Error ? err.message : '导入离线词典失败'
    if (!/取消/.test(msg)) {
      showToast(msg, 'error')
    }
  } finally {
    importingDict.value = false
  }
}
const scrolledToBottom = ref(true)

const pos = ref<{ left: number; top: number; placement: 'above' | 'below' }>({
  left: 16,
  top: 72,
  placement: 'below',
})

let abortController: AbortController | null = null
let resizeObserver: ResizeObserver | null = null
let copyTimer: number | undefined
let noteTimer: number | undefined

const VIEWPORT_PAD = 12
const TOP_SAFE = 60
const CARD_GAP = 10

const displayWord = computed(() => entry.value?.word || props.query)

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

function updatePosition() {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const cardW = cardEl.value?.offsetWidth || Math.min(324, vw - VIEWPORT_PAD * 2)
  const cardH = cardEl.value?.offsetHeight || 220

  const centerX = props.anchorRect.left + props.anchorRect.width / 2
  const maxLeft = Math.max(VIEWPORT_PAD, vw - cardW - VIEWPORT_PAD)
  const left = Math.round(Math.min(Math.max(VIEWPORT_PAD, centerX - cardW / 2), maxLeft))

  const spaceBelow = vh - props.anchorRect.bottom - CARD_GAP - VIEWPORT_PAD
  const spaceAbove = props.anchorRect.top - TOP_SAFE - CARD_GAP

  let placement: 'above' | 'below' = 'below'
  let top = props.anchorRect.bottom + CARD_GAP

  if (spaceBelow < cardH && spaceAbove > spaceBelow) {
    placement = 'above'
    top = props.anchorRect.top - CARD_GAP - cardH
  }

  const maxTop = Math.max(TOP_SAFE, vh - cardH - VIEWPORT_PAD)
  top = Math.round(Math.min(Math.max(TOP_SAFE, top), maxTop))
  pos.value = { left, top, placement }
}

function checkScrollOverflow() {
  const el = bodyScrollEl.value
  if (!el) {
    hasScrollOverflow.value = false
    scrolledToBottom.value = true
    return
  }
  const overflow = el.scrollHeight > el.clientHeight + 4
  hasScrollOverflow.value = overflow
  scrolledToBottom.value = !overflow || el.scrollTop + el.clientHeight >= el.scrollHeight - 4
}

async function fetchEntry(q: string) {
  abortController?.abort()
  const controller = new AbortController()
  abortController = controller
  loading.value = true
  error.value = ''
  copied.value = false
  noted.value = false
  vocabId.value = null
  stopSpeaking()
  playingAccent.value = null

  const vocabStatusPromise = fetchVocabularyStatus(q, controller.signal).catch(() => ({ saved: false, item: null }))

  try {
    const [res, vocabStatus] = await Promise.all([
      lookupDictionary(q, controller.signal),
      vocabStatusPromise,
    ])
    if (abortController !== controller) return
    entry.value = res
    vocabId.value = vocabStatus.saved && vocabStatus.item ? vocabStatus.item.id : null
    if (!vocabId.value && res.word && res.word.toLowerCase() !== q.trim().toLowerCase()) {
      const altStatus = await fetchVocabularyStatus(res.word, controller.signal).catch(() => ({ saved: false, item: null }))
      if (abortController === controller && altStatus.saved && altStatus.item) {
        vocabId.value = altStatus.item.id
      }
    }
  } catch (err) {
    if (abortController !== controller || (err instanceof DOMException && err.name === 'AbortError')) return
    error.value = err instanceof Error ? err.message : '查词失败，请稍后重试'
    entry.value = null
  } finally {
    if (abortController === controller) {
      loading.value = false
      await nextTick()
      if (abortController === controller) {
        updatePosition()
        checkScrollOverflow()
      }
    }
  }
}

function playPronunciation(accent: DictionaryAccent) {
  const target = displayWord.value.trim()
  if (!target) return
  if (playingAccent.value === accent) {
    stopSpeaking()
    playingAccent.value = null
    return
  }
  speakEnglish(target, accent, {
    onStart: () => {
      playingAccent.value = accent
    },
    onEnd: () => {
      if (playingAccent.value === accent) playingAccent.value = null
    },
  })
}

async function copyEntry() {
  const text = entry.value ? formatDictionaryPlainText(entry.value) : displayWord.value
  try {
    await navigator.clipboard.writeText(text)
    copied.value = true
    showToast('已复制词条释义', 'success')
    if (copyTimer) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => { copied.value = false }, 1600)
  } catch {
    showToast('复制失败，请检查剪贴板权限', 'error')
  }
}

function saveToNote() {
  const target: DictionaryLookupResult = entry.value ?? {
    found: false,
    available: true,
    query: props.query,
    word: props.query,
    isPhrase: props.query.includes(' '),
    phonetic: '',
    meanings: [],
    tags: [],
    lemma: null,
    lemmaHint: null,
  }
  const md = formatDictionaryNoteMarkdown(target)
  emit('append-to-note', md)
  noted.value = true
  if (noteTimer) window.clearTimeout(noteTimer)
  noteTimer = window.setTimeout(() => { noted.value = false }, 1800)
}

async function toggleVocabulary() {
  const word = displayWord.value.trim()
  if (!word || vocabBusy.value) return
  const currentVocabId = vocabId.value
  vocabBusy.value = true
  try {
    if (currentVocabId) {
      await deleteVocabulary(currentVocabId)
      if (displayWord.value.trim() === word) {
        vocabId.value = null
      }
      emit('vocab-change')
      showToast('已从生词本移除', 'info')
    } else {
      const res = await saveVocabulary({
        word,
        phonetic: entry.value?.phonetic || '',
        meanings: entry.value?.meanings || [],
        tags: entry.value?.tags || [],
        lemma: entry.value?.lemma ?? null,
        lemmaHint: entry.value?.lemmaHint ?? null,
        sourceId: props.sourceId ?? null,
        pageId: props.pageId ?? null,
        pageTitle: props.pageTitle || '',
        contextSnippet: props.contextSnippet || '',
      })
      if (displayWord.value.trim() === word) {
        vocabId.value = res.item.id
      }
      emit('vocab-change')
      showToast('已加入生词本', 'success')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : '生词本操作失败', 'error')
  } finally {
    vocabBusy.value = false
  }
}

function onGlobalPointerDown(event: PointerEvent) {
  const el = cardEl.value
  if (el && event.target instanceof Node && el.contains(event.target)) return
  emit('close')
}

function onGlobalKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    event.preventDefault()
    event.stopPropagation()
    emit('close')
  }
}

watch(
  () => props.query,
  q => {
    void fetchEntry(q)
  },
  { immediate: true },
)

watch(
  () => props.anchorRect,
  () => {
    void nextTick(updatePosition)
  },
  { deep: true },
)

onMounted(() => {
  void nextTick(() => {
    updatePosition()
    checkScrollOverflow()
    if (cardEl.value && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        updatePosition()
        checkScrollOverflow()
      })
      resizeObserver.observe(cardEl.value)
    }
  })
  document.addEventListener('pointerdown', onGlobalPointerDown, true)
  document.addEventListener('keydown', onGlobalKeyDown, true)
  window.addEventListener('resize', updatePosition, { passive: true })
})

onBeforeUnmount(() => {
  abortController?.abort()
  stopSpeaking()
  resizeObserver?.disconnect()
  if (copyTimer) window.clearTimeout(copyTimer)
  if (noteTimer) window.clearTimeout(noteTimer)
  document.removeEventListener('pointerdown', onGlobalPointerDown, true)
  document.removeEventListener('keydown', onGlobalKeyDown, true)
  window.removeEventListener('resize', updatePosition)
})
</script>
<template>
  <Teleport to="body">
    <aside
      ref="cardEl"
      class="dict-card"
      :data-placement="pos.placement"
      role="dialog"
      aria-label="英文词典卡片"
      :style="{ left: pos.left + 'px', top: pos.top + 'px' }"
      @mousedown.stop
      @pointerup.stop
    >
      <header class="dict-card-head">
        <div class="dict-card-title-wrap">
          <div class="dict-card-word-row">
            <h3 class="dict-card-word">{{ displayWord }}</h3>
            <span v-if="entry?.isPhrase" class="dict-kind-pill">短语</span>
          </div>
          <p v-if="entry?.lemmaHint" class="dict-card-lemma">{{ entry.lemmaHint }}</p>
        </div>
        <button
          type="button"
          class="dict-close-btn"
          aria-label="关闭词典卡片"
          title="关闭 (Esc)"
          @click="emit('close')"
        >
          <AppIcon name="close" :size="14" />
        </button>
      </header>

      <div class="dict-audio-row" role="group" aria-label="英美发音">
        <button
          v-for="acc in accentsOrder"
          :key="acc.id"
          type="button"
          class="dict-audio-pill"
          :class="{
            preferred: preferredAccent === acc.id,
            playing: playingAccent === acc.id,
          }"
          :aria-label="`${acc.aria} ${displayWord}`"
          :aria-pressed="playingAccent === acc.id"
          @click="playPronunciation(acc.id)"
        >
          <span class="dict-audio-badge">{{ acc.label }}</span>
          <span v-if="entry?.phonetic" class="dict-phonetic">/{{ entry.phonetic }}/</span>
          <span v-if="playingAccent === acc.id" class="dict-wave" aria-hidden="true">
            <i /><i /><i />
          </span>
          <AppIcon v-else name="volume" :size="13" class="dict-speaker-icon" />
        </button>
      </div>

      <div v-if="entry?.tags?.length" class="dict-tags-row" aria-label="词汇标签">
        <span v-for="tag in entry.tags" :key="tag" class="dict-exam-tag">{{ tag }}</span>
      </div>

      <div class="dict-body-wrap" :class="{ 'has-fade': hasScrollOverflow && !scrolledToBottom }">
        <div
          ref="bodyScrollEl"
          class="dict-body-scroll"
          @scroll.passive="checkScrollOverflow"
        >
          <div v-if="loading" class="dict-skeleton" aria-label="正在查询释义">
            <span class="dict-skel-line w-85" />
            <span class="dict-skel-line w-70" />
            <span class="dict-skel-line w-55" />
          </div>

          <div v-else-if="error" class="dict-fallback-box" role="alert">
            <p class="dict-fallback-text">{{ error }}</p>
          </div>

          <ul v-else-if="entry?.found && entry.meanings.length" class="dict-meanings-list">
            <li v-for="(item, idx) in entry.meanings" :key="idx" class="dict-meaning-item">
              <span v-if="item.pos" class="dict-pos-pill" :data-tone="posTone(item.pos)">{{ item.pos }}</span>
              <span class="dict-meaning-text">{{ item.text }}</span>
            </li>
          </ul>

          <div v-else class="dict-fallback-box">
            <p class="dict-fallback-text">
              {{ entry?.message || '词典暂未收录该表达，可直接点击上方 US / UK 按钮朗读。' }}
            </p>
            <button
              v-if="localMode && entry?.available === false"
              type="button"
              class="btn-sm dict-import-btn"
              style="margin-top: 8px"
              :disabled="importingDict"
              @click="handleImportOfflineDict"
            >
              <AppIcon name="upload" :size="12" />
              <span>{{ importingDict ? '正在挂载词典…' : '导入本地离线词典 (ecdict.db)' }}</span>
            </button>
          </div>
        </div>
      </div>

      <footer class="dict-card-foot">
        <button type="button" class="dict-foot-btn dict-foot-btn-copy" @click="copyEntry">
          <AppIcon :name="copied ? 'check' : 'copy'" :size="13" />
          <span>{{ copied ? '已复制' : '复制' }}</span>
        </button>
        <button
          type="button"
          class="dict-foot-btn dict-foot-btn-vocab"
          :class="{ saved: !!vocabId }"
          :disabled="vocabBusy"
          :aria-pressed="!!vocabId"
          :title="vocabId ? '点击从生词本移除' : '加入生词本并参与复习'"
          @click="toggleVocabulary"
        >
          <AppIcon :name="vocabId ? 'check' : 'bookmark'" :size="13" />
          <span>{{ vocabId ? '已在生词本' : '生词本' }}</span>
        </button>
        <button type="button" class="dict-foot-btn dict-foot-btn-primary" @click="saveToNote">
          <AppIcon :name="noted ? 'check' : 'sticky-note'" :size="13" />
          <span>{{ noted ? '已记入笔记' : '记入笔记' }}</span>
        </button>
      </footer>
    </aside>
  </Teleport>
</template>
