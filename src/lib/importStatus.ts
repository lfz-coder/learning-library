import type { ImportTask, ImportTaskStatus } from '../types/library'

export const statusLabels: Record<ImportTaskStatus, string> = {
  succeeded: '完成',
  failed: '失败',
  needs_reimport: '需重新导入',
  cancelled: '已取消',
  cancelling: '正在取消',
  running: '进行中',
  waiting_login: '等待登录或验证',
  queued: '排队中',
}

export function isActiveImport(task: ImportTask) {
  return ['queued', 'running', 'waiting_login', 'cancelling'].includes(task.status)
}

export function canRetryImport(task: ImportTask) {
  return ['needs_reimport', 'failed', 'cancelled'].includes(task.status)
}

export function latestImports(tasks: ImportTask[], include?: (task: ImportTask) => boolean) {
  const latest = new Map<string, ImportTask>()
  for (const task of tasks) {
    if (include && !include(task)) continue
    if (!latest.has(task.sourceId)) latest.set(task.sourceId, task)
  }
  return latest
}

export function activeImports(tasks: ImportTask[]) {
  return latestImports(tasks, isActiveImport)
}

export function catalogUpdate(task: ImportTask, previous?: ImportTask) {
  if (task.status === 'succeeded') {
    return previous?.status === 'succeeded' ? undefined : 'reload'
  }
  if (task.status === 'queued') return
  // A fast worker may save chapters and then pause or finish between two polls.
  // For large books even a saved chapter can still round down to 0%.
  const progressed = task.progress > 0 && task.progress !== previous?.progress
  const paused = task.status === 'waiting_login' && previous?.status !== task.status
  const stopped = previous && isActiveImport(previous) && !isActiveImport(task)
  if (progressed || paused || stopped) return 'refresh'
}
