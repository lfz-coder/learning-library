<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { LearningPlanItem, LearningPlanSummary, PlanPriority } from '../types/library'
import {
  PLAN_STAGES,
  PRIORITY_META,
  PRIORITY_ORDER,
  PRIORITY_WEIGHTS,
  computePlanProgress,
  createPlanItemId,
  nearestStageValue,
  nextPriority,
} from '../lib/learningPlan'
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
  plan: [items: LearningPlanItem[]]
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

const collapsed = ref(false)
const composerOpen = ref(false)
const draftTitle = ref('')
const draftPriority = ref<PlanPriority>('important')
const addInputEl = ref<HTMLInputElement | null>(null)

const editingId = ref<string | null>(null)
const editingTitle = ref('')
const cardEl = ref<HTMLElement | null>(null)

watch(
  () => props.pageKey,
  () => {
    composerOpen.value = false
    editingId.value = null
    editingTitle.value = ''
    draftTitle.value = ''
  },
)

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
  const next = items.value.map(item =>
    item.id === id ? { ...item, done: !item.done } : item,
  )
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
    emit('plan', [])
  }
}

function segmentTooltip(item: LearningPlanItem): string {
  const meta = PRIORITY_META[item.priority]
  return `${item.title}（${meta.label} ×${meta.weight} · ${item.done ? '已完成' : '未完成'}）`
}
</script>

<template>
  <section ref="cardEl" class="companion-card progress-card" aria-label="学习进度">
    <div class="card-head progress-card-head">
      <h3>学习进度</h3>
      <strong class="progress-pct">{{ displayProgress }}%</strong>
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

      <div v-show="!collapsed" class="plan-body">
        <ul class="plan-list" aria-label="章节学习计划清单">
          <li
            v-for="item in items"
            :key="item.id"
            class="plan-item"
            :class="{ 'is-done': item.done }"
          >
            <button
              type="button"
              role="checkbox"
              class="plan-check"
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
  </section>
</template>
