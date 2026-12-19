export type SourceKind = 'book' | 'course' | 'website' | 'file';
export type PageType = 'group' | 'article';
export interface Source { readonly id:string; readonly name:string; readonly homepage:string; readonly description:string; readonly kind:SourceKind }
export interface SourceGroup {
  readonly id: string
  readonly name: string
  readonly sortOrder: number
  readonly createdAt: string
  readonly updatedAt: string
}
export interface SourceConfig extends Source { readonly crawlPattern:string; readonly enabled:boolean; readonly imported?:boolean; readonly groupId?:string|null; readonly pinned?:boolean; readonly pinnedAt?:string|null; readonly createdAt:string; readonly updatedAt:string; readonly archivedAt?:string; readonly diskBytes?:number; readonly retentionDays?:number; readonly adapter?:string; readonly pageConcurrency?:number; readonly rateLimit?:number; readonly proxy?:string; readonly timeout?:number; readonly retries?:number; readonly importMode?:'auto'|'direct'|'browser'; readonly browserProfile?:string }
export interface ImportMetrics { requests:number; pages:number; assets:number; errors:number; warnings?:number; workers:number; queueDepth:number; tasks:number; retentionDays?:number }
export type ImportTaskStatus = 'queued'|'running'|'waiting_login'|'cancelling'|'succeeded'|'failed'|'cancelled'|'needs_reimport'
export interface ImportTask { id:string; sourceId:string; status:ImportTaskStatus; startedAt?:string; finishedAt?:string; createdAt?:string; updatedAt?:string; attempt?:number; progress:number; message:string; error?:string }
export interface ContentPage { readonly edited?:boolean; readonly revision?:number; readonly snapshotFolder?:string; readonly deletedAt?:string; readonly id:string; readonly sourceId:string; readonly parentId:string|null; readonly title:string; readonly slug:string; readonly order:number; readonly pageType:PageType; readonly originalUrl:string; readonly localPath?:string }
export type NoteColor = 'amber' | 'sage' | 'sky' | 'rose';
export type NoteStyle = 'highlight' | 'underline' | 'wavy';
export interface PageState { pageId:string; progress:number; favorite:boolean; note:string; bookmarked?:boolean; review_flag?:boolean; updatedAt:string }
export interface SelectionNote { synced?:boolean; anchor?:SelectionAnchor; id:string; sourceId:string; pageId:string; pageTitle:string; quote:string; content:string; color:NoteColor; style:NoteStyle; tags:string[]; cloze?:boolean; createdAt:string; updatedAt:string }
export interface Manifest { sourceId:string; sourceUrl:string; importedAt:string; pages:ContentPage[] }

export interface SelectionAnchor {
  start: number
  exact: string
  prefix: string
  suffix: string
}

export type SourceInput = Omit<SourceConfig,'id'|'createdAt'|'updatedAt'|'enabled'>

export interface PurgeResult {
  id: string
  sourceId?: string
  freedBytes: number
}

export interface EmptyTrashResult {
  purgedSources: number
  purgedChapters: number
  freedBytes: number
  skipped: Array<{ type: string; id: string; reason: string }>
}
