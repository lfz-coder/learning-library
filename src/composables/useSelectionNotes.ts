import { ref } from 'vue'
import type { ContentPage, NoteColor, NoteStyle, SelectionNote } from '../types/library'
import type { Passage } from '../lib/selectionAnchor'
import { backendFetch } from '../lib/backend'
import {
  downloadNotes,
  fetchSourceNotes,
  loadSelectionNotes,
  readNotes,
  removeSyncedNote,
  saveSelectionNotes,
  syncNote,
  updateSyncedNote,
} from '../lib/noteStorage'

export interface NoteSaveOptions {
  color?: NoteColor
  style?: NoteStyle
  tags?: string[]
  cloze?: boolean
}

export function useSelectionNotes() {
  const notes = ref(loadSelectionNotes())
  let revision = 0

  function commit(next: SelectionNote[]) {
    notes.value = next
    try {
      saveSelectionNotes(next)
    } catch {
      /* The database remains authoritative. */
    }
  }

  function forPage(page: ContentPage | null) {
    if (!page) return []
    return notes.value
      .filter(n => n.sourceId === page.sourceId && n.pageId === page.id)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  function forSource(sourceId: string | null | undefined) {
    if (!sourceId) return []
    return notes.value
      .filter(n => n.sourceId === sourceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }

  async function loadRemote(page: ContentPage | null) {
    if (!page) return
    const version = revision
    try {
      const params = new URLSearchParams({ sourceId: page.sourceId, pageId: page.id })
      const response = await backendFetch(`/api/notes?${params}`)
      if (!response.ok) return
      const remote = readNotes(await response.json()).map(n => ({ ...n, synced: true }))
      if (version !== revision) return
      const ids = new Set(remote.map(n => n.id))
      commit([
        ...notes.value.filter(
          n =>
            !ids.has(n.id) &&
            (n.sourceId !== page.sourceId || n.pageId !== page.id || (!n.anchor && !n.synced)),
        ),
        ...remote,
      ])
    } catch {
      /* Reading cached notes is supported while the service is offline. */
    }
  }

  async function loadSourceRemote(sourceId: string | null | undefined) {
    if (!sourceId) return
    const version = revision
    try {
      const remote = await fetchSourceNotes(sourceId)
      if (version !== revision) return
      const ids = new Set(remote.map(n => n.id))
      commit([
        ...notes.value.filter(n => !ids.has(n.id) && (n.sourceId !== sourceId || (!n.anchor && !n.synced))),
        ...remote,
      ])
    } catch {
      /* Offline fallback uses cached notes. */
    }
  }

  async function save(
    page: ContentPage,
    passage: Passage | null,
    content: string,
    existing?: SelectionNote,
    options?: NoteSaveOptions,
  ): Promise<SelectionNote> {
    if (!existing && !passage) throw new Error('请选择原文')
    const now = new Date().toISOString()
    const saved = await syncNote(
      {
        id: existing?.id ?? crypto.randomUUID(),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        sourceId: page.sourceId,
        pageId: page.id,
        pageTitle: page.title,
        content,
        quote: passage?.quote ?? existing!.quote,
        anchor: passage?.anchor ?? existing?.anchor,
        color: options?.color ?? existing?.color ?? 'amber',
        style: options?.style ?? existing?.style ?? 'highlight',
        tags: options?.tags ?? existing?.tags ?? [],
        cloze: options?.cloze ?? existing?.cloze ?? false,
      },
      existing?.synced ? existing.updatedAt : undefined,
    )
    revision++
    commit([...notes.value.filter(n => n.id !== saved.id && n.id !== existing?.id), saved])
    return saved
  }

  const confirmed = new Map<string, SelectionNote>()
  const pendingUpdates = new Map<string, Promise<SelectionNote>>()

  function updateMeta(
    note: SelectionNote,
    patch: Partial<Pick<SelectionNote, 'color' | 'style' | 'tags' | 'cloze' | 'content' | 'quote' | 'anchor'>>,
  ): Promise<SelectionNote> {
    const id = note.id
    const current = notes.value.find(n => n.id === id) ?? note
    const optimistic: SelectionNote = {
      ...current,
      ...patch,
    }
    revision++
    commit([...notes.value.filter(n => n.id !== id), optimistic])

    const previous = pendingUpdates.get(id) ?? Promise.resolve(current)
    const next: Promise<SelectionNote> = previous
      .catch(() => confirmed.get(id) ?? current)
      .then(async latest => {
        try {
          const saved = await updateSyncedNote(id, {
            ...patch,
            previousUpdate: latest.synced ? latest.updatedAt : undefined,
          })
          revision++
          const after = pendingUpdates.get(id) !== next && notes.value.find(n => n.id === id)
          // Preserve any newer optimistic edits made while this request was in flight.
          const merged: SelectionNote = after
            ? { ...after, updatedAt: saved.updatedAt, synced: true }
            : saved
          commit([...notes.value.filter(n => n.id !== id), merged])
          confirmed.set(id, saved)
          return saved
        } catch (err) {
          // Roll back optimistic state on server rejection (e.g. 409 NoteConflict).
          revision++
          confirmed.set(id, latest)
          if (pendingUpdates.get(id) === next) commit([...notes.value.filter(n => n.id !== id), latest])
          throw err
        }
      })
    pendingUpdates.set(id, next)
    const cleanup = () => {
      if (pendingUpdates.get(id) === next) {
        pendingUpdates.delete(id)
        confirmed.delete(id)
      }
    }
    void next.then(cleanup, cleanup)
    // Keep the queue chained to the confirmed server revision, but do not rewind
    // the open editor to an older response while newer edits are pending.
    return next.then(saved => notes.value.find(n => n.id === id) ?? saved)
  }

  async function remove(id: string) {
    await pendingUpdates.get(id)?.catch(() => {})
    await removeSyncedNote(id)
    revision++
    commit(notes.value.filter(n => n.id !== id))
  }

  return { forPage, forSource, loadRemote, loadSourceRemote, save, updateMeta, remove, download: downloadNotes }
}
