<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ImportMetrics, ImportTask, ImportTaskStatus } from '../types/library'
import { isActiveImport, latestImports, statusLabels } from '../lib/importStatus'
import { describeEntry, formatTime, taskDate } from '../lib/diagnostics'

const props = defineProps<{
  metrics: Partial<ImportMetrics>
  diagnostics: Array<Record<string, unknown>>
  tasks: ImportTask[]
  sourceNames: Map<string, string>
  error: string
  clearingTasks?: boolean
  clearingDiagnostics?: boolean
}>()

const emit = defineEmits<{
  'clear-tasks': []
  'clear-diagnostics': []
}>()

const issuesOnly = ref(false)
const confirmingTasks = ref(false)
const confirmingDiagnostics = ref(false)
const entries = computed(() => props.diagnostics.map(describeEntry).sort((a, b) => b.timestamp - a.timestamp))
const issues = computed(() => entries.value.filter(e => e.level === 'warning' || e.level === 'error'))
const visible = computed(() => issuesOnly.value ? issues.value : entries.value)
const recent = computed(() => [...props.tasks].sort((a, b) =>
  (Date.parse(taskDate(b)) || 0) - (Date.parse(taskDate(a)) || 0)).slice(0, 8))
const hasClearableTasks = computed(() => props.tasks.some(t => !isActiveImport(t)))
const hasDiagnostics = computed(() => entries.value.length > 0)
const retentionDays = computed(() => props.metrics.retentionDays || 7)

watch(hasClearableTasks, has => {
  if (!has) confirmingTasks.value = false
})

watch(hasDiagnostics, has => {
  if (!has) confirmingDiagnostics.value = false
})

function startConfirmTasks() {
  confirmingDiagnostics.value = false
  confirmingTasks.value = true
}

function confirmClearTasks() {
  confirmingTasks.value = false
  emit('clear-tasks')
}

function startConfirmDiagnostics() {
  confirmingTasks.value = false
  confirmingDiagnostics.value = true
}

function confirmClearDiagnostics() {
  confirmingDiagnostics.value = false
  emit('clear-diagnostics')
}

const overview = computed(() => {
  if (props.error) return ['warning', '请查看上方提示', '当前数据可能不完整']
  if (props.metrics.queueDepth == null) return ['info', '正在读取运行状态', '']
  if (props.tasks.some(t => t.status === 'waiting_login')) return ['warning', '等待验证', '请在「导入任务」中确认登录或跳过页面']
  const latest = [...latestImports(props.tasks).values()]
  const failed = latest.filter(t => ['failed', 'needs_reimport'].includes(t.status)).length
  if (failed) return ['error', `${failed} 项导入待处理`, '请在「导入任务」中查看原因并重试']
  if (props.tasks.some(isActiveImport) || props.metrics.queueDepth) return ['info', '导入进行中', '可在「导入任务」中查看进度']
  if (props.metrics.errors || issues.value.some(e => e.level === 'error')) {
    return ['warning', '当前无活动任务', '有历史错误，请核对相关任务的结果']
  }
  if (issues.value.length) return ['warning', '当前无活动任务', `最近有 ${issues.value.length} 条告警，可筛选查看`]
  return ['success', '运行正常', '当前无需处理']
})

const metricItems = computed(() => {
  const items: Array<{ key: string; label: string; value: string | number; alert: boolean }> = [
    { key: 'queue', label: '排队中', value: props.metrics.queueDepth ?? '—', alert: false },
    { key: 'workers', label: '并发上限', value: props.metrics.workers ?? '—', alert: false },
    { key: 'errors', label: '历史错误', value: props.metrics.errors ?? '—', alert: (props.metrics.errors ?? 0) > 0 },
    { key: 'tasks', label: '任务总数', value: props.metrics.tasks ?? props.tasks.length, alert: false },
  ]
  const yt = props.metrics.mediaTools?.ytDlp
  if (yt) {
    items.push({
      key: 'ytdlp',
      label: 'yt-dlp',
      value: yt.available ? (yt.version ? `已就绪 (${yt.version})` : '已就绪') : '未安装',
      alert: false,
    })
  }
  return items
})

function sourceName(task: ImportTask) {
  return props.sourceNames.get(task.sourceId) || task.sourceId
}

function taskLevel(status: ImportTaskStatus) {
  if (status === 'succeeded') return 'success'
  if (status === 'failed' || status === 'needs_reimport') return 'error'
  if (status === 'waiting_login') return 'warning'
  if (status === 'running' || status === 'queued' || status === 'cancelling') return 'info'
  return 'muted'
}
</script>
<template>
  <section class="admin-panel">
    <div class="overview" role="status">
      <div class="overview-summary">
        <span class="soft-dot is-overview" :data-level="overview[0]" aria-hidden="true" />
        <strong class="overview-title">{{ overview[1] }}</strong>
        <span v-if="overview[2]" class="overview-sep" aria-hidden="true">·</span>
        <span v-if="overview[2]" class="overview-detail">{{ overview[2] }}</span>
      </div>
      <div class="overview-metrics" aria-label="运行指标">
        <div v-for="item in metricItems" :key="item.key" class="overview-metric">
          <span class="overview-metric-label">{{ item.label }}</span>
          <b class="overview-metric-value" :class="{ 'is-alert': item.alert }">{{ item.value }}</b>
        </div>
      </div>
    </div>

    <div class="admin-columns">
      <section class="diag-card">
        <header class="diag-card-head">
          <h3>最近任务</h3>
          <div class="diag-head-actions">
            <template v-if="hasClearableTasks">
              <span v-if="confirmingTasks" class="diag-inline-confirm" role="group" aria-label="确认清除已完成任务">
                <button
                  type="button"
                  class="diag-action-link is-danger"
                  :disabled="clearingTasks"
                  @click="confirmClearTasks"
                >
                  确认清除
                </button>
                <button
                  type="button"
                  class="diag-action-link"
                  :disabled="clearingTasks"
                  @click="confirmingTasks = false"
                >
                  取消
                </button>
              </span>
              <button
                v-else
                type="button"
                class="diag-action-link"
                :disabled="clearingTasks"
                @click="startConfirmTasks"
              >
                清除已完成
              </button>
            </template>
            <small v-else class="diag-card-sub">
              {{ tasks.length ? '仅含进行中任务' : `保留近 ${retentionDays} 天` }}
            </small>
          </div>
        </header>
        <div class="diag-scroll">
          <div v-if="!tasks.length" class="diag-empty">
            <p class="diag-empty-title">暂无最近任务</p>
            <p class="diag-empty-sub">已结束的任务记录将在 {{ retentionDays }} 天后自动清理</p>
          </div>
          <article
            v-for="task in recent"
            :key="task.id"
            class="task-item"
            :class="{ 'is-done': task.status === 'succeeded' }"
            :data-status="task.status"
          >
            <div class="task-row">
              <span
                class="soft-dot"
                :data-level="taskLevel(task.status)"
                :title="statusLabels[task.status]"
                aria-hidden="true"
              />
              <strong class="task-name clip" :title="sourceName(task)">{{ sourceName(task) }}</strong>
              <template v-if="task.status === 'succeeded'">
                <span class="task-done-state">{{ statusLabels[task.status] }}</span>
                <time class="item-time" :title="taskDate(task)">{{ formatTime(taskDate(task)) }}</time>
              </template>
              <span v-else class="task-status-tag" :data-status="task.status">{{ statusLabels[task.status] }}</span>
            </div>
            <div v-if="task.status !== 'succeeded'" class="task-meta">
              <time class="item-time" :title="taskDate(task)">{{ formatTime(taskDate(task)) }}</time>
              <div class="task-progress">
                <div
                  class="task-progress-track"
                  role="progressbar"
                  :aria-valuenow="task.progress"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  aria-label="导入进度"
                >
                  <div
                    class="task-progress-fill"
                    :data-status="task.status"
                    :style="{ width: Math.min(100, Math.max(0, task.progress)) + '%' }"
                  />
                </div>
                <span class="task-progress-pct">{{ task.progress }}%</span>
              </div>
            </div>
          </article>
        </div>
      </section>

      <section class="diag-card">
        <header class="diag-card-head">
          <h3>诊断记录</h3>
          <div class="diag-head-actions">
            <div class="filters" role="group" aria-label="筛选诊断记录">
              <button type="button" :aria-pressed="!issuesOnly" @click="issuesOnly = false">全部 {{ entries.length }}</button>
              <button type="button" :aria-pressed="issuesOnly" @click="issuesOnly = true">仅告警与错误 {{ issues.length }}</button>
            </div>
            <template v-if="hasDiagnostics">
              <span v-if="confirmingDiagnostics" class="diag-inline-confirm" role="group" aria-label="确认清空诊断记录">
                <button
                  type="button"
                  class="diag-action-link is-danger"
                  :disabled="clearingDiagnostics"
                  @click="confirmClearDiagnostics"
                >
                  确认清空
                </button>
                <button
                  type="button"
                  class="diag-action-link"
                  :disabled="clearingDiagnostics"
                  @click="confirmingDiagnostics = false"
                >
                  取消
                </button>
              </span>
              <button
                v-else
                type="button"
                class="diag-action-link"
                :disabled="clearingDiagnostics"
                @click="startConfirmDiagnostics"
              >
                清空记录
              </button>
            </template>
          </div>
        </header>
        <div class="diag-scroll">
          <div v-if="!visible.length" class="diag-empty">
            <p class="diag-empty-title">{{ issuesOnly ? '最近记录中没有告警或错误' : '暂无诊断记录' }}</p>
            <p v-if="!issuesOnly" class="diag-empty-sub">系统诊断日志将在 {{ retentionDays }} 天后自动清理</p>
          </div>
          <article
            v-for="item in visible"
            :key="item.id"
            class="diag-entry"
            :data-level="item.level"
          >
            <details class="diag-details">
              <summary class="diag-summary">
                <span class="soft-dot" :data-level="item.level" aria-hidden="true" />
                <span v-if="item.level !== 'info'" class="diag-level-tag" :data-level="item.level">
                  {{ item.level === 'error' ? '错误' : '告警' }}
                </span>
                <strong class="diag-title clip" :title="item.summary">{{ item.summary }}</strong>
                <time class="item-time" :title="item.date">{{ formatTime(item.date) }}</time>
                <span class="diag-chevron" aria-hidden="true" />
              </summary>
              <div class="diag-detail-body">
                <p v-if="item.advice" class="diag-advice">{{ item.advice }}</p>
                <div v-if="item.url" class="diag-url" :title="item.url">{{ item.url }}</div>
                <div class="diag-raw">{{ item.code }} · {{ item.message }}</div>
              </div>
            </details>
          </article>
        </div>
      </section>
    </div>
  </section>
</template>
<style scoped>
.admin-panel {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-size: 13px;
}

/* 1. Lightweight Top Overview Strip */
.overview {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px 20px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: 14px;
  background: color-mix(in srgb, var(--surface) 76%, var(--bg));
}

.overview-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 260px;
  line-height: 1.45;
}

.overview-title {
  color: var(--ink-strong);
  font-weight: 600;
  font-size: 13px;
  white-space: nowrap;
}

.overview-sep {
  color: var(--subtle);
}

.overview-detail {
  color: var(--muted);
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.overview-metrics {
  display: flex;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}

.overview-metric {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  white-space: nowrap;
}

.overview-metric-label {
  font-size: 11.5px;
  color: var(--muted);
}

.overview-metric-value {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-strong);
  font-variant-numeric: tabular-nums;
}

.overview-metric-value.is-alert {
  color: var(--danger);
}

/* Soft Semantic Dots */
.soft-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--subtle) 80%, transparent);
}

.soft-dot.is-overview {
  width: 8px;
  height: 8px;
}

.soft-dot[data-level="success"] {
  background: var(--success);
}

.soft-dot.is-overview[data-level="success"] {
  box-shadow: 0 0 0 3px var(--success-soft);
}

.soft-dot[data-level="info"] {
  background: color-mix(in srgb, var(--muted) 56%, var(--accent));
}

.soft-dot.is-overview[data-level="info"] {
  background: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.soft-dot[data-level="warning"] {
  background: var(--warn);
}

.soft-dot.is-overview[data-level="warning"] {
  box-shadow: 0 0 0 3px var(--warn-soft);
}

.soft-dot[data-level="error"] {
  background: var(--danger);
}

.soft-dot.is-overview[data-level="error"] {
  box-shadow: 0 0 0 3px var(--danger-soft);
}

/* 2 & 3. Soft Rounded Column Cards with Independent Smooth Scroll */
.diag-card {
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  border-radius: 16px;
  background: color-mix(in srgb, var(--surface) 64%, var(--bg));
  overflow: hidden;
}

.diag-card-head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: nowrap;
  padding: 14px 16px 10px;
  min-height: 48px;
}

.diag-card-head h3 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--ink-strong);
  letter-spacing: 0.01em;
  white-space: nowrap;
  flex-shrink: 0;
}

.diag-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex-shrink: 0;
}

.diag-inline-confirm {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ink) 5%, transparent);
}

.diag-action-link {
  border: 0;
  border-radius: 999px;
  background: transparent;
  box-shadow: none;
  color: var(--muted);
  padding: 4px 8px;
  font-size: 11.5px;
  font-weight: 500;
  min-height: 26px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 0.16s ease, color 0.16s ease, opacity 0.16s ease;
}

.diag-action-link:hover:not(:disabled) {
  color: var(--ink-strong);
  background: color-mix(in srgb, var(--surface-hover) 72%, transparent);
}

.diag-action-link.is-danger {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger-soft) 72%, transparent);
  font-weight: 600;
}

.diag-action-link.is-danger:hover:not(:disabled) {
  background: var(--danger-soft);
}

.diag-action-link:disabled {
  opacity: 0.5;
  cursor: default;
}

.diag-card-sub {
  font-size: 11.5px;
  color: var(--subtle);
  white-space: nowrap;
}

.diag-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-gutter: stable;
  scroll-behavior: smooth;
  padding: 2px 10px 22px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.diag-empty {
  margin: auto 0;
  padding: 32px 16px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  text-align: center;
}

.diag-empty-title {
  margin: 0;
  color: var(--muted);
  font-size: 12.5px;
  font-weight: 500;
}

.diag-empty-sub {
  margin: 0;
  color: var(--subtle);
  font-size: 11.5px;
}

/* Recent Tasks Items */
.task-item {
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 9px 10px;
  border-radius: 11px;
  transition: background-color 0.16s ease;
}

.task-item:hover {
  background: color-mix(in srgb, var(--surface-hover) 58%, transparent);
}

.task-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.task-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 500;
  color: var(--ink);
}

.task-item:not(.is-done) .task-name {
  color: var(--ink-strong);
}

.task-done-state {
  font-size: 11px;
  font-weight: 500;
  color: color-mix(in srgb, var(--success) 78%, var(--muted));
  white-space: nowrap;
}

.task-status-tag {
  font-size: 11px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 999px;
  white-space: nowrap;
  background: color-mix(in srgb, var(--surface-hover) 72%, transparent);
  color: var(--muted);
}

.task-status-tag[data-status="running"],
.task-status-tag[data-status="queued"] {
  background: var(--accent-soft);
  color: var(--accent);
}

.task-status-tag[data-status="waiting_login"] {
  background: var(--warn-soft);
  color: var(--warn);
}

.task-status-tag[data-status="failed"],
.task-status-tag[data-status="needs_reimport"] {
  background: var(--danger-soft);
  color: var(--danger);
}

.task-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  padding-left: 15px;
}

.task-progress {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
}

.task-progress-track {
  flex: 1;
  min-width: 0;
  height: 4px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--line) 58%, transparent);
  overflow: hidden;
}

.task-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent);
  transition: width 0.24s ease;
}

.task-progress-fill[data-status="waiting_login"] {
  background: var(--warn);
}

.task-progress-fill[data-status="failed"],
.task-progress-fill[data-status="needs_reimport"] {
  background: var(--danger);
}

.task-progress-fill[data-status="cancelled"],
.task-progress-fill[data-status="cancelling"] {
  background: var(--subtle);
}

.task-progress-pct {
  font-size: 11.5px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* Segmented Capsule Filter */
.filters {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--ink) 6%, transparent);
}

.filters button {
  border: 0;
  border-radius: 999px;
  background: transparent;
  box-shadow: none;
  color: var(--muted);
  padding: 4px 10px;
  font-size: 11.5px;
  font-weight: 500;
  min-height: 26px;
  line-height: 1;
  white-space: nowrap;
  transition: background-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}

.filters button:hover:not([aria-pressed="true"]) {
  color: var(--ink);
  background: color-mix(in srgb, var(--bg-elevated) 48%, transparent);
}

.filters button[aria-pressed="true"] {
  background: var(--bg-elevated);
  color: var(--ink-strong);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

/* Diagnostics Records */
.diag-entry {
  border-radius: 11px;
  transition: background-color 0.16s ease;
}

.diag-entry[data-level="info"]:hover {
  background: color-mix(in srgb, var(--surface-hover) 54%, transparent);
}

.diag-entry[data-level="warning"] {
  background: color-mix(in srgb, var(--warn-soft) 46%, transparent);
}

.diag-entry[data-level="warning"]:hover {
  background: color-mix(in srgb, var(--warn-soft) 72%, transparent);
}

.diag-entry[data-level="error"] {
  background: color-mix(in srgb, var(--danger-soft) 46%, transparent);
}

.diag-entry[data-level="error"]:hover {
  background: color-mix(in srgb, var(--danger-soft) 72%, transparent);
}

.diag-details {
  min-width: 0;
}

.diag-summary {
  list-style: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 9px 10px;
  cursor: pointer;
  border-radius: 11px;
  user-select: none;
}

.diag-summary::-webkit-details-marker {
  display: none;
}

.diag-summary:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--accent) 55%, transparent);
  outline-offset: -2px;
}

.diag-level-tag {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  white-space: nowrap;
}

.diag-level-tag[data-level="warning"] {
  color: var(--warn);
  background: color-mix(in srgb, var(--warn-soft) 88%, transparent);
}

.diag-level-tag[data-level="error"] {
  color: var(--danger);
  background: color-mix(in srgb, var(--danger-soft) 88%, transparent);
}

.diag-title {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 500;
  color: color-mix(in srgb, var(--ink) 78%, var(--muted));
}

.diag-entry[data-level="warning"] .diag-title,
.diag-entry[data-level="error"] .diag-title {
  color: var(--ink-strong);
  font-weight: 600;
}

.diag-chevron {
  width: 6px;
  height: 6px;
  flex-shrink: 0;
  border-right: 1.5px solid var(--subtle);
  border-bottom: 1.5px solid var(--subtle);
  transform: rotate(-45deg);
  transition: transform 0.18s ease, border-color 0.16s ease;
  margin-left: 2px;
}

.diag-details[open] .diag-chevron {
  transform: rotate(45deg);
  border-color: var(--muted);
}

.diag-detail-body {
  display: grid;
  gap: 6px;
  padding: 0 12px 11px 25px;
  font-size: 12px;
  overflow-wrap: anywhere;
}

.diag-advice {
  margin: 0;
  color: var(--muted);
  line-height: 1.5;
}

.diag-url {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.45;
  user-select: text;
}

.diag-raw {
  padding: 6px 9px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--bg) 72%, var(--bg-elevated));
  color: var(--muted);
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.45;
  user-select: text;
}

/* Shared Utilities */
.item-time {
  color: var(--subtle);
  font-size: 11.5px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.clip {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

@media (max-width: 960px) {
  .diag-card {
    max-height: 360px;
  }
}
</style>
