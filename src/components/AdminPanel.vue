<script setup lang="ts">
import type { ImportMetrics, ImportTask } from '../types/library'
import { statusLabels } from '../lib/importStatus'

defineProps<{
  metrics: Partial<ImportMetrics>
  diagnostics: Array<Record<string, unknown>>
  tasks: ImportTask[]
}>()
</script>
<template>
  <section class="admin-panel" style="display: grid; gap: 16px">
    <div class="metric-grid">
      <div class="metric-card"><b>{{ metrics.queueDepth ?? 0 }}</b><span>队列等待</span></div>
      <div class="metric-card"><b>{{ metrics.workers ?? 0 }}</b><span>并发工作器</span></div>
      <div class="metric-card"><b>{{ metrics.errors ?? 0 }}</b><span>错误数</span></div>
      <div class="metric-card"><b>{{ tasks.length }}</b><span>任务总数</span></div>
    </div>

    <div class="admin-columns">
      <div>
        <h3 style="margin: 0 0 8px; font-size: 14px">最近任务</h3>
        <p v-if="!tasks.length" style="font-size: 13px; color: var(--muted)">暂无任务</p>
        <div v-for="task in tasks.slice(0, 8)" :key="task.id" class="admin-task">
          <span>{{ task.message }}</span>
          <span class="manage-actions">
            <b>{{ task.progress }}%</b>
            <small style="color: var(--muted)">{{ statusLabels[task.status] }}</small>
          </span>
        </div>
      </div>
      <div>
        <h3 style="margin: 0 0 8px; font-size: 14px">诊断记录</h3>
        <p v-if="!diagnostics.length" style="font-size: 13px; color: var(--muted)">暂无诊断记录</p>
        <div v-for="item in diagnostics.slice(0, 8)" :key="String(item.id)" class="admin-task">
          <span>{{ item.message }}</span>
          <small style="color: var(--muted)">{{ item.code }}</small>
        </div>
      </div>
    </div>
  </section>
</template>
