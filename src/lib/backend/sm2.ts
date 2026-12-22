import type { ReviewRating, ReviewSchedule } from '../../types/library'

export const DEFAULT_EASE_FACTOR = 2.5

export interface ComputedSchedule extends ReviewSchedule {
  updatedAt: string
}

/**
 * TypeScript port of server/review_service.py 3-grade SM-2 scheduler.
 */
export function computeNextSchedule(
  current: Partial<ReviewSchedule> | null | undefined,
  rating: ReviewRating,
  now: Date = new Date(),
): ComputedSchedule {
  if (rating !== 'again' && rating !== 'hard' && rating !== 'good') {
    throw new Error('评分仅支持 again、hard 或 good')
  }

  const nowIso = now.toISOString()
  const reps = Number(current?.reps ?? 0)
  const lapses = Number(current?.lapses ?? 0)
  const intervalDays = Number(current?.intervalDays ?? 0)
  const easeFactor = Number(current?.easeFactor ?? DEFAULT_EASE_FACTOR)

  let nextReps: number
  let nextLapses: number
  let nextEf: number
  let nextInterval: number
  let dueMs: number

  if (rating === 'again') {
    nextReps = 0
    nextLapses = lapses + 1
    nextEf = Math.max(1.3, Math.round((easeFactor - 0.2) * 100) / 100)
    nextInterval = 0
    dueMs = now.getTime() + 10 * 60 * 1000
  } else if (rating === 'hard') {
    nextEf = Math.max(1.3, Math.round((easeFactor - 0.15) * 100) / 100)
    nextLapses = lapses
    if (reps === 0) {
      nextInterval = 1
      nextReps = 1
    } else {
      nextInterval = Math.max(1, Math.round(intervalDays * 1.2 * 10) / 10)
      nextReps = reps + 1
    }
    dueMs = now.getTime() + nextInterval * 86_400_000
  } else {
    nextEf = Math.min(2.8, Math.round((easeFactor + 0.05) * 100) / 100)
    nextLapses = lapses
    if (reps === 0) {
      nextInterval = 1
    } else if (reps === 1) {
      nextInterval = 3
    } else {
      nextInterval = Math.max(1, Math.round(intervalDays * nextEf * 10) / 10)
    }
    nextReps = reps + 1
    dueMs = now.getTime() + nextInterval * 86_400_000
  }

  return {
    intervalDays: nextInterval,
    easeFactor: nextEf,
    reps: nextReps,
    lapses: nextLapses,
    dueAt: new Date(dueMs).toISOString(),
    lastReviewedAt: nowIso,
    lastRating: rating,
    updatedAt: nowIso,
  }
}

export function defaultSchedule(fallbackDue: string): ReviewSchedule {
  return {
    intervalDays: 0,
    easeFactor: DEFAULT_EASE_FACTOR,
    reps: 0,
    lapses: 0,
    dueAt: fallbackDue,
    lastReviewedAt: null,
    lastRating: null,
  }
}
