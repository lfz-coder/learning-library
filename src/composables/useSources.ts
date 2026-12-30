import { computed, ref, shallowRef, watch } from 'vue'
import {api} from '../lib/request'
import { isUploadSource } from '../lib/sourceKinds'
import type { EmptyTrashResult, ImportTask, PurgeResult, SourceConfig, SourceGroup, SourceInput } from '../types/library'
import {
  createSource,
  createSourceGroup,
  deleteSourceGroup,
  emptyTrash,
  loadRemoteSourceGroups,
  loadRemoteSources,
  loadSourceGroups,
  loadSources,
  loadTasks,
  archiveSource,
  purgeSource,
  renameSourceGroup,
  restoreSource,
  loadSourceTrash,
  saveSourceGroups,
  saveSources,
  saveTasks,
  setSourceGroup,
  setSourcePinned,
  syncSource,
} from '../lib/sourceStorage'
import { cancelImport, clearImportHistory, confirmImportLogin, fallbackImportQuality, listImports, retryImport, skipImportPage, startImport } from '../lib/importApi'
import { uploadForIngest } from '../lib/convertApi'
import { defaultUploadTarget } from '../lib/convertFormats'
import { activeImports, isActiveImport } from '../lib/importStatus'

export function useSources() {
  const sources = ref(loadSources())
  const groups = ref<SourceGroup[]>(loadSourceGroups())
  const trash = ref<SourceConfig[]>([])
  let sourceRevision = 0
  // Progress updates replace snapshots. Large task histories need no deep proxies.
  const tasks = shallowRef(loadTasks())
  const error = ref('')
  const savedId = localStorage.getItem('learning-library:active-source')
  const activeId = ref(sources.value.find(s=>s.id===savedId)?.id ?? sources.value[0]?.id ?? '')
  watch(activeId, id => {
    error.value = ''
    if (id) localStorage.setItem('learning-library:active-source', id)
  })
  const activeSource = computed(() => sources.value.find(source => source.id === activeId.value))
  const submittingIds = ref(new Set<string>())
  const activeTasks = computed(() => activeImports(tasks.value))
  const currentTask = computed(() => activeTasks.value.get(activeId.value) ??
    tasks.value.find(task => task.sourceId === activeId.value))
  const hasRunningImport = computed(() => submittingIds.value.size > 0 || activeTasks.value.size > 0)
  function isBusy(sourceId: string) {
    return submittingIds.value.has(sourceId) || activeTasks.value.has(sourceId)
  }
  const busy = computed(() => (activeId.value ? isBusy(activeId.value) : false))
  let revision = 0
  let taskEtag: string | undefined

  function commit(next: ImportTask[], etag?: string) {
    revision++
    taskEtag = etag
    tasks.value = next
    saveTasks(next)
    const completed = new Set(next.filter(task => task.status === 'succeeded').map(task => task.sourceId))
    if (sources.value.some(source => !source.imported && completed.has(source.id))) {
      sources.value = sources.value.map(source => completed.has(source.id) ? { ...source, imported: true } : source)
      saveSources(sources.value)
    }
  }
  function upsert(task: ImportTask) {
    const previous = tasks.value.find(item => item.id === task.id)
    if (previous?.updatedAt && task.updatedAt && previous.updatedAt > task.updatedAt) return
    commit([task, ...tasks.value.filter(item => item.id !== task.id)])
  }
  async function refreshTasks() {
    const initial = revision
    const result = await listImports(taskEtag)
    if (!result || initial !== revision) return
    const remote = result.tasks
    if (!Array.isArray(remote)) {
      const changed = new Set([...remote.removed, ...remote.updated.map(task => task.id)])
      commit([...remote.updated, ...tasks.value.filter(task => !changed.has(task.id))], result.etag)
      return
    }
    if (remote.length === tasks.value.length && remote.every((task, i) => {
      const previous = tasks.value[i]
      return task.id === previous.id && task.updatedAt === previous.updatedAt &&
        task.status === previous.status && task.progress === previous.progress &&
        task.message === previous.message && task.error === previous.error
    })) {
      taskEtag = result.etag
      return
    }
    commit(remote, result.etag)
  }
  async function refreshSources() {
    const revision = ++sourceRevision
    const [remote, removed, remoteGroups] = await Promise.all([
      loadRemoteSources(),
      loadSourceTrash(),
      loadRemoteSourceGroups().catch(() => groups.value),
    ])
    if (revision !== sourceRevision) return
    sources.value = remote
    trash.value = removed
    groups.value = remoteGroups
    if (!remote.some(item => item.id === activeId.value)) {
      const remembered = localStorage.getItem('learning-library:active-source')
      activeId.value = remote.find(item => item.id === remembered)?.id ?? remote[0]?.id ?? ''
    }
    saveSources(remote)
    saveSourceGroups(remoteGroups)
  }
  async function perform(action: () => Promise<void>) {
    error.value = ''
    try { await action() }
    catch (cause) { error.value = cause instanceof Error ? cause.message : '无法连接本地服务' }
  }
  async function saveSource(input: SourceInput, existing?: SourceConfig) {
    const source = existing ? {...existing,...input} : createSource(input)
    const saved = await syncSource(source,!!existing)
    sourceRevision++
    const current = sources.value.find(item => item.id === saved.id)
    sources.value = [...sources.value.filter(s => s.id !== saved.id), { ...saved, imported: current?.imported ?? saved.imported }]
    saveSources(sources.value)
    activeId.value = saved.id
  }
  function remove(id:string) {
    return perform(async () => {await archiveSource(id); await refreshSources()})
  }
  function restore(id:string) {
    return perform(async () => {await restoreSource(id); await refreshSources(); activeId.value=id})
  }
  async function purge(id:string): Promise<PurgeResult | undefined> {
    let result: PurgeResult | undefined
    await perform(async () => {
      result = await purgeSource(id)
      await Promise.all([refreshSources(), refreshTasks()])
    })
    return result
  }
  async function clearTrash(sourceId?:string): Promise<EmptyTrashResult | undefined> {
    let result: EmptyTrashResult | undefined
    await perform(async () => {
      result = await emptyTrash(sourceId)
      await Promise.all([refreshSources(), refreshTasks()])
    })
    return result
  }
  function removeTask(id:string) {
    return perform(async () => {
      await api('/api/import/'+encodeURIComponent(id)+'/history','DELETE')
      commit(tasks.value.filter(task=>task.id!==id))
    })
  }
  async function clearFinishedTasks(): Promise<{ cleared: number; removedIds: string[]; remaining: number } | undefined> {
    let result: { cleared: number; removedIds: string[]; remaining: number } | undefined
    await perform(async () => {
      result = await clearImportHistory()
      const removed = new Set(result.removedIds)
      commit(tasks.value.filter(task => isActiveImport(task) || !removed.has(task.id)))
      await refreshTasks()
    })
    return result
  }
  async function submit(id: string, action: () => Promise<ImportTask>) {
    if (isBusy(id)) return
    submittingIds.value.add(id)
    try { await perform(async () => upsert(await action())) }
    finally { submittingIds.value.delete(id) }
  }
  function runImport(targetSourceId?: string) {
    const source = sources.value.find(s => s.id === (targetSourceId ?? activeId.value))
    // Uploaded file sources can never be re-crawled; they are replaced by uploading again.
    if (source && !isUploadSource(source) && source.homepage?.trim()) return submit(source.id, () => startImport(source))
  }
  /** One `POST /api/import/file` per file; each returned task is upserted immediately.
   * Continues across remaining files on partial error so callers can refresh succeeded sources.
   */
  async function uploadFiles(
    files: File[],
    target: 'html' | 'md' | ((file: File) => 'html' | 'md') = defaultUploadTarget,
    options?: { replaceSourceId?: string },
  ) {
    const created: ImportTask[] = []
    const failedFiles: File[] = []
    const errors: string[] = []
    const replaceSourceId = options?.replaceSourceId?.trim() || undefined
    for (let index = 0; index < files.length; index++) {
      const file = files[index]
      try {
        const resolvedTarget = typeof target === 'function' ? target(file) : target
        const task = await uploadForIngest(
          file,
          resolvedTarget,
          replaceSourceId && index === 0 ? { replaceSourceId } : undefined,
        )
        upsert(task)
        created.push(task)
      } catch (cause) {
        failedFiles.push(file)
        const msg = cause instanceof Error ? cause.message : '上传文件失败'
        errors.push(`${file.name}：${msg}`)
      }
    }
    if (failedFiles.length) {
      const summary = created.length
        ? `成功 ${created.length} 个、失败 ${failedFiles.length} 个（${errors[0]}）`
        : errors[0] || '上传文件失败'
      const error = new Error(summary) as Error & {
        failedFiles?: File[]
        succeededTasks?: ImportTask[]
        errors?: string[]
      }
      error.failedFiles = failedFiles
      error.succeededTasks = created
      error.errors = errors
      throw error
    }
    return created
  }
  function cancel(targetSourceId?: string) {
    const id = targetSourceId ?? activeId.value
    const task = activeTasks.value.get(id)
    if (task && task.status !== 'cancelling') return perform(async () => upsert(await cancelImport(task.id)))
  }
  function retry(id: string) {
    const task = tasks.value.find(item => item.id === id)
    if (task) return submit(task.sourceId, () => retryImport(id))
  }
  function confirmLogin(taskId: string) {
    return perform(async () => upsert(await confirmImportLogin(taskId)))
  }
  function skipPage(taskId: string) {
    return perform(async () => upsert(await skipImportPage(taskId)))
  }
  function fallbackQuality(taskId: string) {
    return perform(async () => upsert(await fallbackImportQuality(taskId)))
  }
  async function createGroup(name: string): Promise<SourceGroup> {
    const created = await createSourceGroup(name)
    groups.value = [...groups.value, created]
    saveSourceGroups(groups.value)
    return created
  }
  async function renameGroup(id: string, name: string): Promise<SourceGroup> {
    const updated = await renameSourceGroup(id, name)
    groups.value = groups.value.map(g => (g.id === id ? updated : g))
    saveSourceGroups(groups.value)
    return updated
  }
  async function deleteGroup(id: string): Promise<{ id: string; ungroupedCount: number }> {
    const result = await deleteSourceGroup(id)
    groups.value = groups.value.filter(g => g.id !== id)
    sources.value = sources.value.map(s => (s.groupId === id ? { ...s, groupId: null } : s))
    saveSourceGroups(groups.value)
    saveSources(sources.value)
    return result
  }
  async function togglePinSource(id: string, pinned: boolean): Promise<SourceConfig> {
    const updated = await setSourcePinned(id, pinned)
    sourceRevision++
    sources.value = sources.value.map(s => (s.id === id ? { ...s, ...updated, imported: s.imported ?? updated.imported } : s))
    saveSources(sources.value)
    return updated
  }
  async function moveSourceToGroup(id: string, groupId: string | null): Promise<SourceConfig> {
    const updated = await setSourceGroup(id, groupId)
    sourceRevision++
    sources.value = sources.value.map(s => (s.id === id ? { ...s, ...updated, imported: s.imported ?? updated.imported } : s))
    saveSources(sources.value)
    return updated
  }
  return {sources, groups, tasks, currentTask, activeId, activeSource, busy, isBusy, hasRunningImport, error, trash, saveSource, createGroup, renameGroup, deleteGroup, togglePinSource, moveSourceToGroup, remove, restore, purge, clearTrash, removeTask, clearFinishedTasks, runImport, uploadFiles, cancel, retry, confirmLogin, skipPage, fallbackQuality, refreshTasks, refreshSources}
}
