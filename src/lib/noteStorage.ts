import type { SelectionNote } from '../types/library';
const KEY='learning-library:selection-notes';
type NoteRow = Partial<SelectionNote> & {
  source_id?: string
  page_id?: string
  page_title?: string
  created_at?: string
  updated_at?: string
}

export function readNotes(rows: NoteRow[]): SelectionNote[] {
  const result: SelectionNote[] = []
  for (const row of rows) {
    const sourceId = row?.sourceId ?? row?.source_id
    const pageId = row?.pageId ?? row?.page_id
    if (!row?.id || !sourceId || !pageId) continue
    result.push({
      synced:row.synced, anchor: row.anchor ?? undefined, id: row.id, sourceId, pageId, pageTitle: row.pageTitle ?? row.page_title ?? '',
      quote: row.quote ?? '', content: row.content ?? '',
      createdAt: row.createdAt ?? row.created_at ?? '', updatedAt: row.updatedAt ?? row.updated_at ?? '',
    })
  }
  return result
}

export function loadSelectionNotes():SelectionNote[]{try{const value=JSON.parse(localStorage.getItem(KEY)||'[]');return Array.isArray(value)?readNotes(value):[]}catch{return []}}
export function saveSelectionNotes(notes:SelectionNote[]):void{localStorage.setItem(KEY,JSON.stringify(notes))}
export async function syncNote(note: SelectionNote, previousUpdate?:string): Promise<SelectionNote> {
  const response = await fetch('/api/notes', {
    method:'POST', headers:{'content-type':'application/json'},
    body:JSON.stringify({note:{id:note.id,source_id:note.sourceId,page_id:note.pageId,page_title:note.pageTitle,
      previousUpdate, quote:note.quote, anchor:note.anchor, content:note.content,created_at:note.createdAt,updated_at:note.updatedAt}}),
  })
  if (!response.ok) {
    const feedback=await response.json().catch(()=>null)
    throw new Error(feedback?.error || '笔记保存失败，请重试')
  }
  const saved = readNotes([await response.json()])[0]
  if (!saved) throw new Error("服务未返回保存的笔记")
  return {...saved,synced:true}
}
export async function removeSyncedNote(id:string): Promise<void> {
  const response = await fetch(`/api/notes/${encodeURIComponent(id)}`, {method:'DELETE'})
  if (!response.ok) throw new Error("笔记删除失败，请重试")
}
export async function uploadMedia(file:Blob, filename='pasted-image'):Promise<string|null>{
  try { const dataUrl=await new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsDataURL(file)}); const response=await fetch('/api/media',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({data:dataUrl,filename,contentType:file.type})}); if(!response.ok)return null; const result=await response.json() as {url?:string}; return result.url||null } catch { return null }
}
export function downloadNotes(notes:SelectionNote[], pageTitle?:string):void{const markdown=notes.map(note=>`## ${note.pageTitle}\n\n> ${note.quote.replaceAll('\n','\n> ')}\n\n${note.content}\n\n---`).join('\n\n'); const blob=new Blob([`# 学习笔记\n\n${markdown}`],{type:'text/markdown;charset=utf-8'}); const url=URL.createObjectURL(blob); const link=document.createElement('a'); link.href=url; link.download=`${pageTitle||'学习笔记'}.md`; link.click(); URL.revokeObjectURL(url)}
