<script setup lang="ts">
import { computed, ref } from 'vue'
import type { ImportMetrics, ImportTask } from '../types/library'
import { isActiveImport, latestImports, statusLabels } from '../lib/importStatus'
import { describeEntry, formatTime, taskDate } from '../lib/diagnostics'

const props = defineProps<{
  metrics: Partial<ImportMetrics>
  diagnostics: Array<Record<string, unknown>>
  tasks: ImportTask[]
  sourceNames: Map<string, string>
  error: string
}>()

const issuesOnly = ref(false)
const entries = computed(() => props.diagnostics.map(describeEntry).sort((a, b) => b.timestamp - a.timestamp))
const issues = computed(() => entries.value.filter(e => e.level === 'warning' || e.level === 'error'))
const visible = computed(() => issuesOnly.value ? issues.value : entries.value)
const recent = computed(() => [...props.tasks].sort((a, b) =>
  (Date.parse(taskDate(b)) || 0) - (Date.parse(taskDate(a)) || 0)).slice(0, 8))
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
</script>
<template>
  <section class="admin-panel">
    <div class="overview" role="status">
      <strong class="badge" :data-level="overview[0]">{{ overview[1] }}</strong>{{ overview[2] }}
    </div>
    <div class="metric-grid">
      <div class="metric-card"><span>排队中</span><b>{{ metrics.queueDepth ?? '—' }}</b><span>等待开始的任务</span></div>
      <div class="metric-card"><span>并发上限</span><b>{{ metrics.workers ?? '—' }}</b><span>可同时导入的网页任务</span></div>
      <div class="metric-card"><span>历史错误</span><b>{{ metrics.errors ?? '—' }}</b><span>保留的错误记录数</span></div>
      <div class="metric-card"><span>任务总数</span><b>{{ metrics.tasks ?? tasks.length }}</b><span>包含进行中和已结束</span></div>
    </div>
    <div class="admin-columns">
      <section>
        <header><h3>最近任务</h3><small>按更新时间</small></header>
        <p v-if="!tasks.length">暂无任务</p>
        <article v-for="task in recent" :key="task.id">
          <div class="row">
            <strong class="clip" :title="sourceNames.get(task.sourceId) || task.sourceId">{{ sourceNames.get(task.sourceId) || task.sourceId }}</strong>
            <span class="status-pill" :data-status="task.status">{{ statusLabels[task.status] }}</span>
          </div>
          <div class="row">
            <time :title="taskDate(task)">{{ formatTime(taskDate(task)) }}</time>
            <progress :value="task.progress" max="100" aria-label="导入进度"></progress>{{ task.progress }}%
          </div>
        </article>
      </section>
      <section>
        <header>
          <h3>诊断记录</h3>
          <div class="filters" role="group" aria-label="筛选诊断记录">
            <button type="button" :aria-pressed="!issuesOnly" @click="issuesOnly = false">全部 {{ entries.length }}</button>
            <button type="button" :aria-pressed="issuesOnly" @click="issuesOnly = true">仅告警与错误 {{ issues.length }}</button>
          </div>
        </header>
        <p v-if="!visible.length">{{ issuesOnly ? '最近记录中没有告警或错误' : '暂无诊断记录' }}</p>
        <article v-for="item in visible" :key="item.id">
          <div class="row">
            <span class="badge" :data-level="item.level">{{ item.level === 'error' ? '错误' : item.level === 'warning' ? '告警' : '提示' }}</span>
            <strong>{{ item.summary }}</strong>
            <time :title="item.date">{{ formatTime(item.date) }}</time>
          </div>
          <span v-if="item.advice">{{ item.advice }}</span>
          <details>
            <summary class="clip" :title="item.url || item.code">{{ item.url || '查看详情' }}</summary>
            <div v-if="item.url">{{ item.url }}</div>
            <div>{{ item.code }} · {{ item.message }}</div>
          </details>
        </article>
      </section>
    </div>
  </section>
</template>
<style scoped>
.admin-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; font-size: 13px; min-width: 0; }
.overview, header, .row, .filters { display: flex; align-items: center; gap: 8px; }
header { justify-content: space-between; flex-wrap: wrap; min-height: 40px; }
h3 { font-size: 14px; margin: 0; }
article { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; border-top: 1px solid var(--line); padding: 12px 0; }
.row strong { flex: 1; }
time, small, summary, article > span, p { color: var(--muted); font-size: 12px; }
time, .status-pill, .badge { white-space: nowrap; }
progress { flex: 1; min-width: 0; height: 6px; accent-color: var(--accent); }
.clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
summary { cursor: pointer; }
summary:hover, summary:focus-visible { color: var(--accent); text-decoration: underline; }
details { overflow-wrap: anywhere; }
details div { margin-top: 6px; user-select: text; }
.badge { border-radius: 99px; padding: 3px 9px; font-size: 12px; color: var(--accent); background: var(--accent-soft); }
[data-level="success"] { color: var(--success); background: var(--success-soft); }
[data-level="warning"] { color: var(--warn); background: var(--warn-soft); }
[data-level="error"] { color: var(--danger); background: var(--danger-soft); }
.filters { background: var(--bg); border-radius: 9px; padding: 3px; gap: 2px; }
.filters button { background: transparent; border: 0; box-shadow: none; color: var(--muted); padding: 4px 8px; font-size: 12px; min-height: 26px; }
.filters button[aria-pressed="true"] { color: var(--accent); background: var(--accent-soft); font-weight: 600; }
</style>
