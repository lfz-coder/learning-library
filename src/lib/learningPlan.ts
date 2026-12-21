import type { LearningPlanItem, LearningPlanSummary, PlanPriority } from '../types/library'

export const PLAN_STAGES = [
  { label: '未读', value: 0 },
  { label: '在读', value: 30 },
  { label: '精读', value: 70 },
  { label: '已掌握', value: 100 },
] as const

export const PRIORITY_WEIGHTS: Record<PlanPriority, number> = {
  core: 3,
  important: 2,
  optional: 1,
}

export const PRIORITY_ORDER: readonly PlanPriority[] = ['core', 'important', 'optional']

export const PRIORITY_META: Record<PlanPriority, { label: string; weight: number }> = {
  core: { label: '核心', weight: 3 },
  important: { label: '重要', weight: 2 },
  optional: { label: '了解', weight: 1 },
}

export function nextPriority(current: PlanPriority): PlanPriority {
  const idx = PRIORITY_ORDER.indexOf(current)
  return PRIORITY_ORDER[(idx + 1) % PRIORITY_ORDER.length] ?? 'important'
}

export function createPlanItemId(): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  return `plan-${rand}`
}

export function computePlanProgress(items: readonly LearningPlanItem[]): {
  progress: number
  summary: LearningPlanSummary
} {
  const byPriority = {
    core: { total: 0, done: 0 },
    important: { total: 0, done: 0 },
    optional: { total: 0, done: 0 },
  }
  let total = 0
  let done = 0
  let totalWeight = 0
  let doneWeight = 0

  for (const item of items) {
    const priority: PlanPriority = item.priority in PRIORITY_WEIGHTS ? item.priority : 'important'
    const weight = PRIORITY_WEIGHTS[priority]
    total += 1
    totalWeight += weight
    byPriority[priority].total += 1
    if (item.done) {
      done += 1
      doneWeight += weight
      byPriority[priority].done += 1
    }
  }

  const progress = totalWeight > 0 ? Math.round((doneWeight / totalWeight) * 100) : 0
  return {
    progress,
    summary: {
      total,
      done,
      totalWeight,
      doneWeight,
      byPriority,
    },
  }
}

export function nearestStageValue(progress: number): number {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(progress) ? progress : 0))
  let best: number = PLAN_STAGES[0].value
  let bestDist = Math.abs(clamped - best)
  for (const stage of PLAN_STAGES) {
    const dist = Math.abs(clamped - stage.value)
    if (dist < bestDist) {
      best = stage.value
      bestDist = dist
    }
  }
  return best
}
