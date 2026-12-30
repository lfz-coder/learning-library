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

export const MAX_PLAN_EVIDENCE = 12
export const MAX_PLAN_NOTE_CHARS = 2000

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

export function createEvidenceId(): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  return `ev-${rand}`
}

export function isValidPlanLinkUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.hostname)
  } catch {
    return false
  }
}

export function hasPlanItemRecord(item: LearningPlanItem): boolean {
  const hasNote = typeof item.note === 'string' && item.note.trim().length > 0
  const hasEvidence = Array.isArray(item.evidence) && item.evidence.length > 0
  return hasNote || hasEvidence
}

export function formatCompletedAt(iso?: string | null): string {
  if (!iso) return ''
  const dt = new Date(iso)
  if (Number.isNaN(dt.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(dt.getMonth() + 1)}-${pad(dt.getDate())} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`
}

export function formatLinkLabel(url: string, caption?: string): string {
  const trimmedCaption = (caption || '').trim()
  if (trimmedCaption) return trimmedCaption
  try {
    const parsed = new URL(url)
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname.replace(/\/$/, '') : ''
    return `${parsed.hostname}${path}`.slice(0, 60)
  } catch {
    return url.slice(0, 60)
  }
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
  let withEvidenceCount = 0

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
    if (hasPlanItemRecord(item)) {
      withEvidenceCount += 1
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
      withEvidenceCount,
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

export function applyMagneticSnap(
  rawPercent: number,
  magnetRadius = 6,
): { value: number; snappedStage: number | null } {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(rawPercent) ? rawPercent : 0))
  for (const stage of PLAN_STAGES) {
    if (Math.abs(clamped - stage.value) <= magnetRadius) {
      return { value: stage.value, snappedStage: stage.value }
    }
  }
  return { value: Math.round(clamped), snappedStage: null }
}

export function stepStageValue(currentProgress: number, direction: -1 | 1): number {
  const currentStage = nearestStageValue(currentProgress)
  const idx = PLAN_STAGES.findIndex(s => s.value === currentStage)
  const safeIdx = idx >= 0 ? idx : 0
  const nextIdx = Math.max(0, Math.min(PLAN_STAGES.length - 1, safeIdx + direction))
  return PLAN_STAGES[nextIdx].value
}

export function stageLabelForValue(progress: number): string {
  const nearest = nearestStageValue(progress)
  return PLAN_STAGES.find(s => s.value === nearest)?.label ?? '未读'
}
