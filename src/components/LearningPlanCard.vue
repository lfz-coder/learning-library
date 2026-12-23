<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { playUiSound } from '../lib/uiSound'
import type {
  LearningPlanEvidence,
  LearningPlanItem,
  LearningPlanSummary,
  PlanPriority,
} from '../types/library'
import {
  MAX_PLAN_EVIDENCE,
  MAX_PLAN_NOTE_CHARS,
  PLAN_STAGES,
  PRIORITY_META,
  PRIORITY_ORDER,
  PRIORITY_WEIGHTS,
  computePlanProgress,
  createEvidenceId,
  createPlanItemId,
  formatCompletedAt,
  formatLinkLabel,
  hasPlanItemRecord,
  isValidPlanLinkUrl,
  nearestStageValue,
  nextPriority,
} from '../lib/learningPlan'
import { uploadMedia } from '../lib/noteStorage'
import { useConfirm } from '../composables/useConfirm'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  progress?: number
  plan?: LearningPlanItem[]
  planSummary?: LearningPlanSummary
  pageKey?: string
}>()

const emit = defineEmits<{
  progress: [value: number]
  plan: [items: LearningPlanItem[], pageKey?: string]
}>()

const { confirm } = useConfirm()

const items = computed<LearningPlanItem[]>(() => (Array.isArray(props.plan) ? props.plan : []))
const hasPlan = computed(() => items.value.length > 0)

const computedPlan = computed(() => computePlanProgress(items.value))
const summary = computed<LearningPlanSummary>(() => props.planSummary ?? computedPlan.value.summary)
const displayProgress = computed(() => {
  if (hasPlan.value) return computedPlan.value.progress
  const raw = Number(props.progress ?? 0)
  return Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.round(raw))) : 0
})

const activeStage = computed(() => nearestStageValue(displayProgress.value))

const prioritySummaryParts = computed(() => {
  const bp = summary.value.byPriority
  const parts: string[] = []
  for (const key of PRIORITY_ORDER) {
    const bucket = bp[key]
    if (bucket && bucket.total > 0) {
      parts.push(`${PRIORITY_META[key].label} ${bucket.done}/${bucket.total}`)
    }
  }
  return parts
})

const withEvidenceCount = computed(
  () => summary.value.withEvidenceCount ?? computedPlan.value.summary.withEvidenceCount ?? 0,
)

const collapsed = ref(false)
const composerOpen = ref(false)
const draftTitle = ref('')
const draftPriority = ref<PlanPriority>('important')
const addInputEl = ref<HTMLInputElement | null>(null)

const editingId = ref<string | null>(null)
const editingTitle = ref('')
const cardEl = ref<HTMLElement | null>(null)

// Evidence & note drawer state (accordion: at most one item open at a time)
const expandedId = ref<string | null>(null)
const noteDraft = ref('')
const uploading = ref(false)
const drawerFeedback = ref('')
const linkFormOpen = ref(false)
const linkUrl = ref('')
const linkCaption = ref('')
const linkError = ref('')
const fileInputEl = ref<HTMLInputElement | null>(null)
const linkUrlInputEl = ref<HTMLInputElement | null>(null)

// Fullscreen image lightbox state
const lightboxEvidence = ref<LearningPlanEvidence | null>(null)

watch(
  [() => props.pageKey, items],
  ([nextKey, nextItems], [prevKey, prevItems]) => {
    if (nextKey !== prevKey) {
      if (expandedId.value && prevKey) {
        commitNoteDraft(expandedId.value, prevItems, prevKey)
      }
      composerOpen.value = false
      editingId.value = null
      editingTitle.value = ''
      draftTitle.value = ''
      expandedId.value = null
      noteDraft.value = ''
      uploading.value = false
      linkFormOpen.value = false
      linkUrl.value = ''
      linkCaption.value = ''
      linkError.value = ''
      drawerFeedback.value = ''
      lightboxEvidence.value = null
      return
    }
    if (!expandedId.value) return
    const current = nextItems.find(i => i.id === expandedId.value)
    if (!current) {
      expandedId.value = null
      noteDraft.value = ''
      linkFormOpen.value = false
    }
  },
)

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && lightboxEvidence.value) {
    e.preventDefault()
    e.stopPropagation()
    lightboxEvidence.value = null
  }
}

watch(lightboxEvidence, val => {
  if (typeof window === 'undefined') return
  if (val) {
    window.addEventListener('keydown', onGlobalKeydown, true)
  } else {
    window.removeEventListener('keydown', onGlobalKeydown, true)
  }
})

onBeforeUnmount(() => {
  if (expandedId.value) {
    commitNoteDraft(expandedId.value, items.value, props.pageKey)
  }
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', onGlobalKeydown, true)
  }
})

function openComposer() {
  composerOpen.value = true
  void nextTick(() => {
    addInputEl.value?.focus()
  })
}

function closeComposer() {
  composerOpen.value = false
  draftTitle.value = ''
}

function addItem() {
  const title = draftTitle.value.trim()
  if (!title) return
  if (items.value.length >= 50) return
  const next: LearningPlanItem[] = [
    ...items.value,
    {
      id: createPlanItemId(),
      title: title.slice(0, 200),
      priority: draftPriority.value,
      done: false,
      note: '',
      evidence: [],
      completedAt: null,
    },
  ]
  emit('plan', next)
  draftTitle.value = ''
  composerOpen.value = false
  collapsed.value = false
  void nextTick(() => {
    addInputEl.value?.focus()
  })
}

function toggleItem(id: string) {
  const nowIso = new Date().toISOString()
  let completedNow = false
  const next = items.value.map(item => {
    if (item.id !== id) return item
    const nextDone = !item.done
    if (nextDone) completedNow = true
    return {
      ...item,
      done: nextDone,
      completedAt: nextDone ? nowIso : null,
    }
  })
  playUiSound(completedNow ? 'chime' : 'tap')
  emit('plan', next)
}

function cyclePriority(id: string) {
  const next = items.value.map(item =>
    item.id === id ? { ...item, priority: nextPriority(item.priority) } : item,
  )
  emit('plan', next)
}

function startEdit(item: LearningPlanItem) {
  editingId.value = item.id
  editingTitle.value = item.title
  void nextTick(() => {
    const input = cardEl.value?.querySelector<HTMLInputElement>('.plan-item-edit')
    input?.focus()
    input?.select()
  })
}

function commitEdit(id: string) {
  if (editingId.value !== id) return
  const trimmed = editingTitle.value.trim()
  editingId.value = null
  if (!trimmed) return
  const current = items.value.find(i => i.id === id)
  if (!current || current.title === trimmed) return
  const next = items.value.map(item =>
    item.id === id ? { ...item, title: trimmed.slice(0, 200) } : item,
  )
  emit('plan', next)
}

function cancelEdit() {
  editingId.value = null
  editingTitle.value = ''
}

function removeItem(id: string) {
  if (expandedId.value === id) {
    expandedId.value = null
    noteDraft.value = ''
    linkFormOpen.value = false
  }
  const next = items.value.filter(item => item.id !== id)
  emit('plan', next)
}

async function clearPlan() {
  const ok = await confirm({
    title: '清空学习计划',
    message: '清空后将退回 4 档学习阶段模式，当前章节的计划条目会被移除。',
    confirmText: '清空计划',
    danger: true,
  })
  if (ok) {
    editingId.value = null
    composerOpen.value = false
    expandedId.value = null
    noteDraft.value = ''
    linkFormOpen.value = false
    emit('plan', [])
  }
}

function segmentTooltip(item: LearningPlanItem): string {
  const meta = PRIORITY_META[item.priority]
  return `${item.title}（${meta.label} ×${meta.weight} · ${item.done ? '已完成' : '未完成'}）`
}

// --- Evidence & Note Helpers ---

function itemEvidences(item: LearningPlanItem): LearningPlanEvidence[] {
  return Array.isArray(item.evidence) ? item.evidence : []
}

function itemImages(item: LearningPlanItem): LearningPlanEvidence[] {
  return itemEvidences(item).filter(ev => ev.kind === 'image')
}

function itemLinks(item: LearningPlanItem): LearningPlanEvidence[] {
  return itemEvidences(item).filter(ev => ev.kind === 'link')
}

function evidenceCount(item: LearningPlanItem): number {
  return itemEvidences(item).length
}

function normalizeNoteValue(raw: string): string {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  while (lines.length && !lines[0].trim()) lines.shift()
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  return lines.join('\n').slice(0, MAX_PLAN_NOTE_CHARS)
}

function commitNoteDraft(
  id: string,
  sourceItems: LearningPlanItem[] = items.value,
  targetPageKey?: string,
) {
  const current = sourceItems.find(i => i.id === id)
  if (!current) return
  const normalized = normalizeNoteValue(noteDraft.value)
  const existing = normalizeNoteValue(current.note ?? '')
  if (targetPageKey === undefined || targetPageKey === props.pageKey) {
    noteDraft.value = normalized
  }
  if (normalized === existing) return
  const next = sourceItems.map(item =>
    item.id === id ? { ...item, note: normalized } : item,
  )
  emit('plan', next, targetPageKey)
}

function toggleDrawer(item: LearningPlanItem) {
  if (expandedId.value === item.id) {
    commitNoteDraft(item.id)
    expandedId.value = null
    linkFormOpen.value = false
    linkError.value = ''
    drawerFeedback.value = ''
    return
  }
  if (expandedId.value) {
    commitNoteDraft(expandedId.value)
  }
  expandedId.value = item.id
  noteDraft.value = item.note ?? ''
  linkFormOpen.value = false
  linkUrl.value = ''
  linkCaption.value = ''
  linkError.value = ''
  drawerFeedback.value = ''
}

function onNoteKeydown(item: LearningPlanItem, event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    commitNoteDraft(item.id)
    ;(event.target as HTMLTextAreaElement | null)?.blur()
  }
}

async function uploadImageFiles(item: LearningPlanItem, files: File[]) {
  const originPageKey = props.pageKey
  const existing = itemEvidences(item)
  const remaining = MAX_PLAN_EVIDENCE - existing.length
  if (remaining <= 0) {
    drawerFeedback.value = `每条计划最多保存 ${MAX_PLAN_EVIDENCE} 条证据`
    return
  }
  const imageFiles = files.filter(f => f.type.startsWith('image/')).slice(0, remaining)
  if (!imageFiles.length) return

  uploading.value = true
  drawerFeedback.value = ''
  const added: LearningPlanEvidence[] = []
  let failed = 0
  try {
    for (const file of imageFiles) {
      const url = await uploadMedia(file, file.name || 'plan-evidence.png')
      if (props.pageKey !== originPageKey) return
      if (url) {
        added.push({
          id: createEvidenceId(),
          kind: 'image',
          url,
          caption: '',
          createdAt: new Date().toISOString(),
        })
      } else {
        failed += 1
      }
    }
    if (props.pageKey !== originPageKey) return
    if (!items.value.some(entry => entry.id === item.id)) return
    if (added.length) {
      const normalizedNote = expandedId.value === item.id ? normalizeNoteValue(noteDraft.value) : (item.note ?? '')
      const next = items.value.map(entry =>
        entry.id === item.id
          ? {
              ...entry,
              note: normalizedNote,
              evidence: [...itemEvidences(entry), ...added].slice(0, MAX_PLAN_EVIDENCE),
            }
          : entry,
      )
      emit('plan', next)
    }
    if (failed > 0) {
      drawerFeedback.value = '部分图片上传失败，请检查本地服务连接'
    }
  } finally {
    if (props.pageKey === originPageKey) {
      uploading.value = false
    }
  }
}

function onNotePaste(item: LearningPlanItem, event: ClipboardEvent) {
  const clipboardItems = event.clipboardData?.items
  if (!clipboardItems) return
  const files: File[] = []
  for (const clip of Array.from(clipboardItems)) {
    if (clip.type.startsWith('image/')) {
      const file = clip.getAsFile()
      if (file) files.push(file)
    }
  }
  if (!files.length) return
  event.preventDefault()
  void uploadImageFiles(item, files)
}

function triggerImagePicker() {
  drawerFeedback.value = ''
  fileInputEl.value?.click()
}

function onFileSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const files = input.files ? Array.from(input.files) : []
  input.value = ''
  if (!files.length || !expandedId.value) return
  const target = items.value.find(i => i.id === expandedId.value)
  if (!target) return
  void uploadImageFiles(target, files)
}

function toggleLinkForm() {
  linkFormOpen.value = !linkFormOpen.value
  linkError.value = ''
  if (linkFormOpen.value) {
    void nextTick(() => {
      linkUrlInputEl.value?.focus()
    })
  } else {
    linkUrl.value = ''
    linkCaption.value = ''
  }
}

function addLinkEvidence(item: LearningPlanItem) {
  const rawUrl = linkUrl.value.trim()
  if (!isValidPlanLinkUrl(rawUrl)) {
    linkError.value = '请输入有效的 http:// 或 https:// 链接'
    return
  }
  const existing = itemEvidences(item)
  if (existing.length >= MAX_PLAN_EVIDENCE) {
    linkError.value = `每条计划最多保存 ${MAX_PLAN_EVIDENCE} 条证据`
    return
  }
  const newLink: LearningPlanEvidence = {
    id: createEvidenceId(),
    kind: 'link',
    url: rawUrl.slice(0, 2000),
    caption: linkCaption.value.trim().slice(0, 200),
    createdAt: new Date().toISOString(),
  }
  const normalizedNote = expandedId.value === item.id ? normalizeNoteValue(noteDraft.value) : (item.note ?? '')
  const next = items.value.map(entry =>
    entry.id === item.id
      ? {
          ...entry,
          note: normalizedNote,
          evidence: [...itemEvidences(entry), newLink],
        }
      : entry,
  )
  emit('plan', next)
  linkUrl.value = ''
  linkCaption.value = ''
  linkError.value = ''
  linkFormOpen.value = false
}

function removeEvidence(item: LearningPlanItem, evidenceId: string) {
  if (lightboxEvidence.value?.id === evidenceId) {
    lightboxEvidence.value = null
  }
  const next = items.value.map(entry =>
    entry.id === item.id
      ? {
          ...entry,
          evidence: itemEvidences(entry).filter(ev => ev.id !== evidenceId),
        }
      : entry,
  )
  emit('plan', next)
}

function clearItemRecord(item: LearningPlanItem) {
  noteDraft.value = ''
  drawerFeedback.value = ''
  linkFormOpen.value = false
  linkError.value = ''
  const next = items.value.map(entry =>
    entry.id === item.id
      ? {
          ...entry,
          note: '',
          evidence: [],
        }
      : entry,
  )
  emit('plan', next)
}

function openLightbox(ev: LearningPlanEvidence) {
  lightboxEvidence.value = ev
}

function closeLightbox() {
  lightboxEvidence.value = null
}
</script>

<template>
  <section ref="cardEl" class="companion-card progress-card" aria-label="学习进度">
    <div class="card-head progress-card-head">
      <h3>学习进度</h3>
      <div class="progress-head-right">
        <span
          v-if="hasPlan && withEvidenceCount > 0"
          class="plan-evidence-header-badge"
          :title="`已有 ${withEvidenceCount} 条计划附带学习记录或证据`"
        >
          <AppIcon name="paperclip" :size="11" />
          <span>{{ withEvidenceCount }}</span>
        </span>
        <strong class="progress-pct">{{ displayProgress }}%</strong>
      </div>
    </div>

    <!-- Mode 1: Weighted Learning Plan -->
    <template v-if="hasPlan">
      <div v-if="prioritySummaryParts.length" class="plan-summary-meta">
        {{ prioritySummaryParts.join(' · ') }}
      </div>

      <div
        class="weighted-bar"
        role="progressbar"
        :aria-valuenow="displayProgress"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-label="加权学习进度"
      >
        <span
          v-for="item in items"
          :key="item.id"
          class="weighted-seg"
          :class="{ done: item.done }"
          :data-priority="item.priority"
          :style="{ flexGrow: PRIORITY_WEIGHTS[item.priority] }"
          :title="segmentTooltip(item)"
        />
      </div>

      <div class="plan-section">
        <div class="plan-section-head">
          <button
            type="button"
            class="plan-collapse-btn"
            :aria-expanded="!collapsed"
            @click="collapsed = !collapsed"
          >
            <AppIcon :name="collapsed ? 'chevron-right' : 'chevron-down'" :size="13" />
            <span>学习计划 {{ summary.done }}/{{ summary.total }}</span>
          </button>
          <button
            type="button"
            class="btn-ghost btn-sm plan-clear-btn"
            @click="clearPlan"
          >
            清空计划
          </button>
        </div>

        <div
          class="plan-collapse"
          :class="{ 'is-collapsed': collapsed }"
          :aria-hidden="collapsed ? 'true' : undefined"
          :inert="collapsed"
        >
          <div class="plan-collapse-inner">
            <div class="plan-body">
        <input
          ref="fileInputEl"
          type="file"
          accept="image/*"
          multiple
          class="sr-only"
          aria-label="上传证据图片"
          @change="onFileSelected"
        />

        <ul
          class="plan-list"
          :class="{ 'has-expanded': Boolean(expandedId) }"
          aria-label="章节学习计划清单"
        >
          <li
            v-for="item in items"
            :key="item.id"
            class="plan-item"
            :class="{
              'is-done': item.done,
              'is-expanded': expandedId === item.id,
              'has-record': hasPlanItemRecord(item),
            }"
          >
            <div class="plan-item-row">
              <button
                type="button"
                role="checkbox"
                class="plan-check"
                data-sound="none"
                :aria-checked="item.done"
                :aria-label="`${item.done ? '取消完成' : '标记完成'}：${item.title}`"
                @click="toggleItem(item.id)"
              >
                <AppIcon v-if="item.done" name="check" :size="11" />
              </button>

              <input
                v-if="editingId === item.id"
                v-model="editingTitle"
                type="text"
                class="plan-item-edit"
                aria-label="编辑计划项标题"
                maxlength="200"
                @keydown.enter.prevent="commitEdit(item.id)"
                @keydown.escape.prevent="cancelEdit"
                @blur="commitEdit(item.id)"
              />
              <button
                v-else
                type="button"
                class="plan-item-title"
                :title="`${item.title}（点击可编辑）`"
                @click="startEdit(item)"
              >
                {{ item.title }}
              </button>

              <button
                type="button"
                class="plan-evidence-toggle"
                :class="{
                  'has-content': hasPlanItemRecord(item),
                  active: expandedId === item.id,
                }"
                :aria-expanded="expandedId === item.id"
                :aria-label="`${expandedId === item.id ? '收起' : '展开'}学习记录与证据：${item.title}`"
                :title="hasPlanItemRecord(item) ? '查看或编辑学习记录与证据' : '添加文字记录、图片证据或链接'"
                @click="toggleDrawer(item)"
              >
                <AppIcon name="paperclip" :size="11" />
                <span v-if="evidenceCount(item) > 0" class="plan-ev-count">{{ evidenceCount(item) }}</span>
                <span v-else-if="hasPlanItemRecord(item)" class="plan-ev-dot" aria-hidden="true" />
              </button>

              <button
                type="button"
                class="plan-priority-badge"
                :data-priority="item.priority"
                :title="`当前权重：${PRIORITY_META[item.priority].label} ×${PRIORITY_META[item.priority].weight}，点击切换`"
                @click="cyclePriority(item.id)"
              >
                {{ PRIORITY_META[item.priority].label }}
              </button>

              <button
                type="button"
                class="plan-item-delete"
                :aria-label="`删除计划项：${item.title}`"
                title="删除此项"
                @click="removeItem(item.id)"
              >
                <AppIcon name="close" :size="11" />
              </button>
            </div>

            <!-- Collapsible Evidence & Note Drawer -->
            <div v-if="expandedId === item.id" class="plan-drawer">
              <textarea
                v-model="noteDraft"
                class="plan-note-input"
                rows="2"
                :maxlength="MAX_PLAN_NOTE_CHARS"
                aria-label="计划项学习心得"
                placeholder="记录结论或踩坑心得，支持 Cmd+V 直接粘贴截图…"
                @blur="commitNoteDraft(item.id)"
                @keydown="onNoteKeydown(item, $event)"
                @paste="onNotePaste(item, $event)"
              />

              <!-- Image Evidence Grid -->
              <div v-if="itemImages(item).length" class="plan-evidence-grid" aria-label="图片证据">
                <div
                  v-for="img in itemImages(item)"
                  :key="img.id"
                  class="plan-thumb-card"
                >
                  <button
                    type="button"
                    class="plan-thumb-btn"
                    :aria-label="`放大查看图片证据${img.caption ? '：' + img.caption : ''}`"
                    @click="openLightbox(img)"
                  >
                    <img :src="img.url" :alt="img.caption || '学习证据图片'" loading="lazy" />
                  </button>
                  <button
                    type="button"
                    class="plan-thumb-remove"
                    aria-label="删除此图片证据"
                    title="删除图片"
                    @click.stop="removeEvidence(item, img.id)"
                  >
                    <AppIcon name="close" :size="10" />
                  </button>
                </div>
              </div>

              <!-- Reference Links -->
              <ul v-if="itemLinks(item).length" class="plan-link-list" aria-label="参考链接">
                <li v-for="lnk in itemLinks(item)" :key="lnk.id" class="plan-link-pill">
                  <a
                    :href="lnk.url"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="plan-link-anchor"
                    :title="lnk.url"
                  >
                    <AppIcon name="link" :size="11" />
                    <span class="plan-link-text">{{ formatLinkLabel(lnk.url, lnk.caption) }}</span>
                  </a>
                  <button
                    type="button"
                    class="plan-link-remove"
                    :aria-label="`删除参考链接：${formatLinkLabel(lnk.url, lnk.caption)}`"
                    title="删除链接"
                    @click="removeEvidence(item, lnk.id)"
                  >
                    <AppIcon name="close" :size="10" />
                  </button>
                </li>
              </ul>

              <!-- Inline Add Link Form -->
              <form v-if="linkFormOpen" class="plan-link-form" @submit.prevent="addLinkEvidence(item)">
                <input
                  ref="linkUrlInputEl"
                  v-model="linkUrl"
                  type="url"
                  class="plan-link-input"
                  aria-label="参考链接地址"
                  placeholder="https://…"
                  @keydown.escape.prevent="toggleLinkForm"
                />
                <div class="plan-link-form-row">
                  <input
                    v-model="linkCaption"
                    type="text"
                    class="plan-link-input"
                    aria-label="参考链接标题（可选）"
                    placeholder="标题（可选）"
                    maxlength="200"
                    @keydown.escape.prevent="toggleLinkForm"
                  />
                  <button type="submit" class="btn-sm plan-link-submit">添加</button>
                </div>
                <p v-if="linkError" class="plan-drawer-error">{{ linkError }}</p>
              </form>

              <p v-if="drawerFeedback" class="plan-drawer-error">{{ drawerFeedback }}</p>

              <!-- Compact Action Bar -->
              <div class="plan-drawer-actions">
                <button
                  type="button"
                  class="plan-drawer-btn"
                  :disabled="uploading || evidenceCount(item) >= MAX_PLAN_EVIDENCE"
                  @click="triggerImagePicker"
                >
                  <AppIcon name="image" :size="11" />
                  <span>{{ uploading ? '上传中…' : '+ 传图' }}</span>
                </button>
                <button
                  type="button"
                  class="plan-drawer-btn"
                  :class="{ active: linkFormOpen }"
                  :disabled="evidenceCount(item) >= MAX_PLAN_EVIDENCE"
                  @click="toggleLinkForm"
                >
                  <AppIcon name="link" :size="11" />
                  <span>+ 链接</span>
                </button>
                <button
                  v-if="hasPlanItemRecord(item)"
                  type="button"
                  class="plan-drawer-clear"
                  @click="clearItemRecord(item)"
                >
                  清空记录
                </button>
              </div>

              <div v-if="item.completedAt" class="plan-completed-at">
                完成于 {{ formatCompletedAt(item.completedAt) }}
              </div>
            </div>
          </li>
        </ul>

        <form class="plan-add-box" @submit.prevent="addItem">
          <div class="plan-add-row">
            <input
              ref="addInputEl"
              v-model="draftTitle"
              type="text"
              class="plan-add-input"
              aria-label="新增学习目标"
              placeholder="添加学习目标，回车确认"
              maxlength="200"
            />
            <button
              type="submit"
              class="btn-sm plan-add-submit"
              :disabled="!draftTitle.trim() || items.length >= 50"
            >
              添加
            </button>
          </div>
          <div class="plan-priority-picker" role="group" aria-label="新目标权重">
            <span class="plan-picker-label">权重</span>
            <button
              v-for="p in PRIORITY_ORDER"
              :key="p"
              type="button"
              class="plan-picker-pill"
              :data-priority="p"
              :class="{ active: draftPriority === p }"
              :aria-pressed="draftPriority === p"
              :title="`${PRIORITY_META[p].label}（权重 ×${PRIORITY_META[p].weight}）`"
              @click="draftPriority = p"
            >
              {{ PRIORITY_META[p].label }}
            </button>
          </div>
        </form>
            </div>
          </div>
        </div>
      </div>
    </template>

    <!-- Mode 2: Default 4-Stage Pills -->
    <template v-else>
      <div
        class="progress-bar-track"
        role="progressbar"
        :aria-valuenow="displayProgress"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-label="章节学习进度"
      >
        <div class="progress-bar-fill" :style="{ width: `${displayProgress}%` }" />
      </div>

      <div class="stage-pills" role="group" aria-label="学习阶段">
        <button
          v-for="stage in PLAN_STAGES"
          :key="stage.value"
          type="button"
          class="stage-pill"
          :class="{ active: activeStage === stage.value }"
          :aria-pressed="activeStage === stage.value"
          @click="emit('progress', stage.value)"
        >
          {{ stage.label }}
        </button>
      </div>

      <form v-if="composerOpen" class="plan-add-box plan-add-box-inline" @submit.prevent="addItem">
        <div class="plan-add-row">
          <input
            ref="addInputEl"
            v-model="draftTitle"
            type="text"
            class="plan-add-input"
            aria-label="新增学习目标"
            placeholder="输入第一条学习目标，回车添加"
            maxlength="200"
            @keydown.escape.prevent="closeComposer"
          />
          <button
            type="submit"
            class="btn-sm plan-add-submit"
            :disabled="!draftTitle.trim()"
          >
            添加
          </button>
        </div>
        <div class="plan-priority-picker" role="group" aria-label="新目标权重">
          <span class="plan-picker-label">权重</span>
          <button
            v-for="p in PRIORITY_ORDER"
            :key="p"
            type="button"
            class="plan-picker-pill"
            :data-priority="p"
            :class="{ active: draftPriority === p }"
            :aria-pressed="draftPriority === p"
            :title="`${PRIORITY_META[p].label}（权重 ×${PRIORITY_META[p].weight}）`"
            @click="draftPriority = p"
          >
            {{ PRIORITY_META[p].label }}
          </button>
          <button
            type="button"
            class="btn-ghost btn-sm plan-cancel-btn"
            @click="closeComposer"
          >
            取消
          </button>
        </div>
      </form>

      <button
        v-else
        type="button"
        class="plan-open-btn"
        @click="openComposer"
      >
        <AppIcon name="plus" :size="12" />
        <span>拆解学习计划</span>
      </button>
    </template>

    <!-- Fullscreen Image Lightbox -->
    <Teleport to="body">
      <div
        v-if="lightboxEvidence"
        class="plan-lightbox-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label="图片证据预览"
        @click.self="closeLightbox"
      >
        <div class="plan-lightbox-stage">
          <button
            type="button"
            class="plan-lightbox-close"
            aria-label="关闭预览"
            title="关闭 (Esc)"
            @click="closeLightbox"
          >
            <AppIcon name="close" :size="16" />
          </button>
          <img
            :src="lightboxEvidence.url"
            :alt="lightboxEvidence.caption || '学习证据大图'"
            class="plan-lightbox-img"
          />
          <p v-if="lightboxEvidence.caption" class="plan-lightbox-caption">
            {{ lightboxEvidence.caption }}
          </p>
        </div>
      </div>
    </Teleport>
  </section>
</template>
