import {ref} from 'vue'
import type {ContentPage, SelectionNote} from '../types/library'
import type {Passage} from '../lib/selectionAnchor'
import {downloadNotes, readNotes, loadSelectionNotes, removeSyncedNote, saveSelectionNotes, syncNote} from '../lib/noteStorage'

export function useSelectionNotes() {
  const notes = ref(loadSelectionNotes())
  let revision = 0
  function commit(next: SelectionNote[]) {
    notes.value = next
    try { saveSelectionNotes(next) } catch { /* The database remains authoritative. */ }
  }
  function forPage(page: ContentPage | null) {
    return notes.value.filter(n => n.sourceId === page?.sourceId && n.pageId === page.id)
      .sort((a,b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  async function loadRemote(page: ContentPage | null) {
    if (!page) return
    const version = revision
    try {
      const params = new URLSearchParams({sourceId:page.sourceId, pageId:page.id})
      const response = await fetch(`/api/notes?${params}`)
      if (!response.ok) return
      const remote = readNotes(await response.json()).map(n=>({...n,synced:true}))
      if (version !== revision) return
      // Older clients could keep unsynced, unanchored notes in browser storage.
      const ids = new Set(remote.map(n => n.id))
      commit([...notes.value.filter(n => !ids.has(n.id) &&
        (n.sourceId !== page.sourceId || n.pageId !== page.id || (!n.anchor && !n.synced))), ...remote])
    } catch { /* Reading cached notes is supported while the service is offline. */ }
  }
  async function save(page: ContentPage, passage: Passage | null, content: string, existing?: SelectionNote) {
    if (!existing && !passage) throw new Error('请选择原文')
    const now = new Date().toISOString()
    const saved = await syncNote({
      id:existing?.id ?? crypto.randomUUID(), createdAt:existing?.createdAt ?? now, updatedAt:now,
      sourceId:page.sourceId, pageId:page.id, pageTitle:page.title, content,
      quote:passage?.quote ?? existing!.quote, anchor:passage?.anchor ?? existing?.anchor,
    },existing?.synced ? existing.updatedAt : undefined)
    revision++
    commit([...notes.value.filter(n => n.id !== saved.id && n.id !== existing?.id), saved])
  }
  async function remove(id: string) {
    await removeSyncedNote(id)
    revision++
    commit(notes.value.filter(n => n.id !== id))
  }
  return {forPage, loadRemote, save, remove, download:downloadNotes}
}
