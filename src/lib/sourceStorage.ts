import {api} from './request'
import { isLocalBackend } from './backend'
import type { EmptyTrashResult, ImportTask, OrphanMediaCleanResult, OrphanMediaScanResult, PurgeResult, SourceConfig, SourceGroup, SourceInput } from '../types/library';

const SOURCES_KEY = 'learning-library:sources';
const GROUPS_KEY = 'learning-library:source-groups';
const TASKS_KEY = 'learning-library:import-tasks';
const defaultSource: SourceConfig = { id: 'd2l-zh', name: '动手学深度学习', homepage: 'https://zh.d2l.ai/', description: '李沐等人的开源深度学习教材，保留官方章节结构。', kind: 'book', crawlPattern: 'chapter_*/(index|*.html)', enabled: true, createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() };
function read<T>(key:string, fallback:T):T { try { const value=JSON.parse(localStorage.getItem(key)||'null'); return value ?? fallback } catch { return fallback } }
export function loadSources():SourceConfig[] { return read<SourceConfig[]>(SOURCES_KEY, isLocalBackend() ? [] : [defaultSource]) }
export function saveSources(sources: SourceConfig[]): void {
  try {
    const cached = sources.map(({ proxy, browserProfile, ...summary }) => summary)
    localStorage.setItem(SOURCES_KEY, JSON.stringify(cached))
  } catch {
    // The service retains the complete configuration even if storage is full.
  }
}
const sourceUrl = (id:string) => '/api/sources/' + encodeURIComponent(id)
export function syncSource(source:SourceConfig, edit:boolean) {
  return api<SourceConfig>(edit ? sourceUrl(source.id) : '/api/sources',edit?'PUT':'POST',{source})
}
export const archiveSource = (id:string) => api(sourceUrl(id),'DELETE')
export const restoreSource = (id:string) => api<SourceConfig>(sourceUrl(id)+'/restore','PUT')
export const purgeSource = (id:string) => api<PurgeResult>(sourceUrl(id)+'/purge','DELETE')
export const purgeChapter = (sourceId:string, pageId:string) =>
  api<PurgeResult>('/api/library/' + encodeURIComponent(sourceId) + '/chapters/' + encodeURIComponent(pageId) + '/purge', 'DELETE')
export const emptyTrash = (sourceId?:string) =>
  api<EmptyTrashResult>('/api/trash/empty', 'POST', sourceId ? { sourceId } : {})
export const scanOrphanMedia = () =>
  api<OrphanMediaScanResult>('/api/storage/orphans')
export const cleanOrphanMedia = (relPaths: string[]) =>
  api<OrphanMediaCleanResult>('/api/storage/orphans/clean', 'POST', { relPaths })
export function loadSourceGroups(): SourceGroup[] {
  return read<SourceGroup[]>(GROUPS_KEY, [])
}
export function saveSourceGroups(groups: SourceGroup[]): void {
  try {
    localStorage.setItem(GROUPS_KEY, JSON.stringify(groups))
  } catch {
    // Ignore storage quota errors
  }
}
export const loadRemoteSourceGroups = () => api<SourceGroup[]>('/api/source-groups')
export const createSourceGroup = (name: string) => api<SourceGroup>('/api/source-groups', 'POST', { name })
export const renameSourceGroup = (id: string, name: string) =>
  api<SourceGroup>('/api/source-groups/' + encodeURIComponent(id), 'PUT', { name })
export const deleteSourceGroup = (id: string) =>
  api<{ id: string; ungroupedCount: number }>('/api/source-groups/' + encodeURIComponent(id), 'DELETE')
export const setSourcePinned = (id: string, pinned: boolean) =>
  api<SourceConfig>(sourceUrl(id) + '/pin', 'PUT', { pinned })
export const setSourceGroup = (id: string, groupId: string | null) =>
  api<SourceConfig>(sourceUrl(id) + '/group', 'PUT', { groupId })
export const loadRemoteSources = () => api<SourceConfig[]>('/api/sources')
export const loadSourceTrash = () => api<SourceConfig[]>('/api/sources/trash')
export function loadTasks():ImportTask[] { return read<ImportTask[]>(TASKS_KEY, []) }
export function saveTasks(tasks: ImportTask[]): void {
  try {
    // The server keeps the settings needed for retry, including private profile paths.
    const recent = tasks.slice(0, 50).map(task => {
      const { source, ...summary } = task as ImportTask & { source?: unknown }
      return summary
    })
    localStorage.setItem(TASKS_KEY, JSON.stringify(recent))
  } catch {
    // A full browser cache must not turn a successful submission into a failure.
  }
}
export function createSource(input:SourceInput):SourceConfig { const now=new Date().toISOString(); return { ...input, adapter:input.adapter||'auto', pageConcurrency:input.pageConcurrency||4, id:`source-${crypto.randomUUID()}`, enabled:true, createdAt:now, updatedAt:now } }
