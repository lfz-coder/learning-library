export type BuiltinSourceKind = 'book' | 'course' | 'paper' | 'docs' | 'article' | 'video' | 'audio' | 'notes' | 'website';
export type SourceKind = BuiltinSourceKind | 'file' | (string & {});
export type SourceOrigin = '' | 'upload';
export type PageType = 'group' | 'article';
export interface Source { readonly id:string; readonly name:string; readonly homepage:string; readonly description:string; readonly kind:SourceKind }
export interface SourceGroup {
  readonly id: string
  readonly name: string
  readonly sortOrder: number
  readonly createdAt: string
  readonly updatedAt: string
}
export interface SourceConfig extends Source { readonly sourceOrigin?:SourceOrigin; readonly crawlPattern:string; readonly enabled:boolean; readonly imported?:boolean; readonly groupId?:string|null; readonly pinned?:boolean; readonly pinnedAt?:string|null; readonly createdAt:string; readonly updatedAt:string; readonly archivedAt?:string; readonly diskBytes?:number; readonly retentionDays?:number; readonly adapter?:string; readonly pageConcurrency?:number; readonly rateLimit?:number; readonly proxy?:string; readonly timeout?:number; readonly retries?:number; readonly importMode?:'auto'|'direct'|'browser'; readonly browserProfile?:string; readonly videoQuality?:string; readonly selectedEpisodes?:string[]; readonly selectedStreamUrl?:string; readonly selectedFormatId?:string }
export interface MediaToolsStatus {
  ytDlp: { available: boolean; version: string }
  ffmpeg?: { available: boolean }
}
export interface ImportMetrics { requests:number; pages:number; assets:number; errors:number; warnings?:number; workers:number; queueDepth:number; tasks:number; retentionDays?:number; mediaTools?:MediaToolsStatus }
export type ImportTaskStatus = 'queued'|'running'|'waiting_login'|'cancelling'|'succeeded'|'failed'|'cancelled'|'needs_reimport'
export interface ImportTask { id:string; sourceId:string; status:ImportTaskStatus; startedAt?:string; finishedAt?:string; createdAt?:string; updatedAt?:string; attempt?:number; progress:number; message:string; error?:string; actionHint?:string }
export type VideoQualityAccess = 'available' | 'login_required' | 'vip_required'
export interface VideoQualityOption {
  qn: number
  label: string
  shortLabel: string
  width: number
  height: number
  fps?: number | null
  codec?: string
  estimatedBytes?: number | null
  estimatedSizeText?: string
  access: VideoQualityAccess
  accessLabel: string
  hasAudio: boolean
  recommended: boolean
  src?: string
}
export interface VideoEpisodeOption {
  id: string
  index: number
  title: string
  duration: number
  durationText?: string
  bvid?: string
  aid?: number
  cid?: number
  page?: number
  url: string
  sectionTitle?: string
  isCurrent?: boolean
}
export interface VideoProbeResult {
  supported: boolean
  platform: 'bilibili' | 'html5' | 'hls' | 'dash' | 'ytdlp' | 'youtube' | 'soundcloud' | 'bandcamp' | 'peertube' | 'mediaccc' | 'unknown'
  url: string
  title?: string
  description?: string
  author?: string
  duration?: number
  durationText?: string
  poster?: string
  loggedIn?: boolean
  isVip?: boolean
  username?: string
  ffmpegAvailable?: boolean
  maxAvailableQn?: number
  maxLoginUnlockableQn?: number
  recommendedQn?: number
  qualities: VideoQualityOption[]
  isMultiPart?: boolean
  isCollection?: boolean
  collectionTitle?: string
  episodes?: VideoEpisodeOption[]
}
export interface ContentPage { readonly edited?:boolean; readonly revision?:number; readonly historyCount?:number; readonly explicitParent?:boolean; readonly snapshotFolder?:string; readonly deletedAt?:string; readonly hasOriginalHtml?:boolean; readonly preferOriginalHtml?:boolean; readonly id:string; readonly sourceId:string; readonly parentId:string|null; readonly title:string; readonly slug:string; readonly order:number; readonly pageType:PageType; readonly originalUrl:string; readonly localPath?:string }
export type NoteColor = 'amber' | 'sage' | 'sky' | 'rose';
export type NoteStyle = 'highlight' | 'underline' | 'wavy';
export type PlanPriority = 'core' | 'important' | 'optional';
export type LearningPlanEvidenceKind = 'image' | 'link';
export interface LearningPlanEvidence {
  id: string
  kind: LearningPlanEvidenceKind
  url: string
  caption?: string
  createdAt?: string
}
export interface LearningPlanItem {
  id: string
  title: string
  priority: PlanPriority
  done: boolean
  note?: string
  evidence?: LearningPlanEvidence[]
  completedAt?: string | null
}
export interface PlanPriorityBreakdown {
  total: number
  done: number
}
export interface LearningPlanSummary {
  total: number
  done: number
  totalWeight: number
  doneWeight: number
  withEvidenceCount?: number
  byPriority: {
    core: PlanPriorityBreakdown
    important: PlanPriorityBreakdown
    optional: PlanPriorityBreakdown
  }
}
export interface PageState { pageId:string; progress:number; favorite:boolean; note:string; bookmarked?:boolean; review_flag?:boolean; plan?:LearningPlanItem[]; planSummary?:LearningPlanSummary; updatedAt:string }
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

export type ChapterHistoryOrigin = 'manual' | 'mcp' | 'import_baseline' | 'restore_history' | 'restore_backup' | string

export interface ChapterHistoryItem {
  id: number
  sourceId: string
  pageId: string
  title: string
  origin: ChapterHistoryOrigin
  revision: number
  charCount: number
  createdAt: string
}

export interface ChapterHistoryDetail extends ChapterHistoryItem {
  body: string
}

export interface OrphanMediaFile {
  relPath: string
  name: string
  bytes: number
  mtime: string
}

export interface OrphanMediaGroup {
  scope: string
  label: string
  count: number
  bytes: number
  files: OrphanMediaFile[]
}

export interface OrphanMediaScanResult {
  scannedFiles: number
  orphanCount: number
  orphanBytes: number
  graceSeconds: number
  protected: {
    recentFiles: number
    activeSources: string[]
    bundledDemoProtected: boolean
    trashAndHistoryProtected: boolean
  }
  groups: OrphanMediaGroup[]
}

export interface OrphanMediaCleanResult {
  deletedCount: number
  freedBytes: number
  skippedCount: number
}

export type ReviewItemType = 'cloze' | 'chapter' | 'vocab'
export type ReviewRating = 'again' | 'hard' | 'good'

export interface ReviewSchedule {
  intervalDays: number
  easeFactor: number
  reps: number
  lapses: number
  dueAt: string
  lastReviewedAt: string | null
  lastRating: ReviewRating | null
}

export interface ReviewSummary {
  dueTotal: number
  dueCloze: number
  dueChapter: number
  dueVocab: number
  totalCloze: number
  totalChapter: number
  totalVocab: number
}

export interface VocabMeaning {
  pos: string
  text: string
}

export interface VocabItem {
  id: string
  word: string
  wordLower: string
  phonetic: string
  meanings: VocabMeaning[]
  tags: string[]
  lemma: string | null
  lemmaHint: string | null
  sourceId: string | null
  sourceName: string
  pageId: string | null
  pageTitle: string
  contextSnippet: string
  note: string
  lookupCount: number
  mastered: boolean
  canJump: boolean
  isDue: boolean
  dueAt: string
  schedule: ReviewSchedule
  createdAt: string
  updatedAt: string
}

export interface ReviewQueueItem {
  itemType: ReviewItemType
  itemId: string
  sourceId: string | null
  sourceName: string
  pageId: string | null
  pageTitle: string
  canJump: boolean
  isDue: boolean
  dueAt: string
  schedule: ReviewSchedule
  updatedAt: string
  // cloze fields
  quote?: string
  content?: string
  anchor?: SelectionAnchor | null
  color?: NoteColor
  style?: NoteStyle
  tags?: string[]
  // chapter fields
  note?: string
  notePreview?: string
  progress?: number
  bookmarked?: boolean
  // vocab fields
  word?: string
  phonetic?: string
  meanings?: VocabMeaning[]
  lemma?: string | null
  lemmaHint?: string | null
  contextSnippet?: string
  lookupCount?: number
}

export type DetectedMediaKind = 'image' | 'audio' | 'video' | 'article' | 'unknown'

export interface DetectedMediaCandidate {
  kind: 'image' | 'audio' | 'video'
  url: string
  audioUrl?: string
  mime?: string
  ext?: string
  label?: string
  streamType?: 'direct' | 'hls' | 'dash' | 'bilibili' | 'ytdlp' | 'newpipe'
  referer?: string
  headers?: Record<string, string>
  formatId?: string
  qn?: number
  sourceHint?: string
  confidence?: number
}

export interface PublicSubtitleCandidate {
  url: string
  srclang: string
  label: string
  ext?: string
  autoGenerated?: boolean
}

export interface MediaInspectResult {
  url: string
  finalUrl?: string
  kind: DetectedMediaKind
  title: string
  platform: string
  mime?: string
  candidates: DetectedMediaCandidate[]
  videoProbe?: VideoProbeResult | null
  subtitles?: PublicSubtitleCandidate[]
  canHostLocally: boolean
  protectedMedia?: boolean
  embedUrl?: string
  reason?: string
}

export interface HostedMediaAsset {
  url: string
  name: string
  mime: string
  kind: 'image' | 'audio' | 'video'
  size?: number
  sha256?: string
  originalUrl?: string
  title?: string
  posterUrl?: string
}
