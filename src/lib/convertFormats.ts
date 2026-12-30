/**
 * Client mirror of the server conversion capabilities.
 *
 * The ring geometry is deliberately fixed (6 slices, fixed order) so the menu
 * never jumps between import and export mode; only the enabled/disabled state
 * and the mode of a slice change.
 */

export type ConvertFormatId = 'pdf' | 'docx' | 'epub' | 'txt' | 'html' | 'md'

/** Fixed format order used by import drop cards. */
export const RING_ORDER: readonly ConvertFormatId[] = ['pdf', 'docx', 'epub', 'txt', 'html', 'md']

/** Editorial 2-column display order used by the top-bar export popover (2×3 grid). */
export const EXPORT_FORMAT_ORDER: readonly ConvertFormatId[] = ['pdf', 'md', 'docx', 'epub', 'html', 'txt']

export const FORMAT_LABELS: Record<ConvertFormatId, string> = {
  pdf: 'PDF',
  docx: 'DOCX',
  epub: 'EPUB',
  txt: 'TXT',
  html: 'HTML',
  md: 'MD',
}

export interface FormatCardMeta {
  title: string
  subtitle: string
}

export const FORMAT_CARD_META: Record<ConvertFormatId, FormatCardMeta> = {
  pdf: { title: 'PDF', subtitle: '排版还原' },
  md: { title: 'Markdown', subtitle: 'MD' },
  docx: { title: 'Word', subtitle: 'DOCX' },
  epub: { title: '电子书', subtitle: 'EPUB' },
  html: { title: '网页', subtitle: 'HTML' },
  txt: { title: '纯文本', subtitle: 'TXT' },
}

/** Targets that create a readable source instead of downloading a file. */
export const INGEST_TARGETS: readonly ConvertFormatId[] = ['html', 'md']

export function isIngestTarget(id: string): id is 'html' | 'md' {
  return id === 'html' || id === 'md'
}

export type ConvertTargetMode = 'ingest' | 'download'

export interface ConvertCapabilities {
  enabled: boolean
  sources: string[]
  ingestTargets: string[]
  downloadTargets: string[]
}

export interface ConvertTargetInfo {
  id: string
  label: string
  mode: ConvertTargetMode
}

export interface ConvertFormatInfo {
  ext: string
  format: string
  name: string
  enabled: boolean
  source: 'filee' | 'fallback'
  targets: ConvertTargetInfo[]
  engines?: Record<string, unknown>
}

/** `sync` uses the existing synchronous export routes (Markdown). */
export type SliceMode = 'ingest' | 'download' | 'sync'

export interface DonutSlice {
  id: ConvertFormatId
  label: string
  index: number
  enabled: boolean
  mode: SliceMode
}

export function emptyCapabilities(): ConvertCapabilities {
  return { enabled: false, sources: [], ingestTargets: [], downloadTargets: [] }
}

function defaultMode(id: ConvertFormatId): SliceMode {
  return isIngestTarget(id) ? 'ingest' : 'download'
}

function isRingId(id: string): id is ConvertFormatId {
  return (RING_ORDER as readonly string[]).includes(id)
}

/**
 * Build the six fixed slices for an import (drop) session.
 * `targets === null` means capabilities are still unknown — every slice stays
 * enabled and is refined once the real filename extension is known.
 */
export function buildImportSlices(targets: ConvertTargetInfo[] | null): DonutSlice[] {
  const byId = new Map((targets ?? []).map(target => [target.id, target]))
  return RING_ORDER.map((id, index) => {
    const target = byId.get(id)
    return {
      id,
      label: FORMAT_LABELS[id],
      index,
      enabled: targets === null ? true : !!target,
      mode: target && isRingId(target.id) ? target.mode : defaultMode(id),
    }
  })
}

/** Build the six format items for an export session (Markdown stays synchronous even offline). */
export function buildExportSlices(capabilities: ConvertCapabilities | null): DonutSlice[] {
  const convertAvailable = !!capabilities?.enabled
  const allowed = convertAvailable
    ? new Set([...capabilities!.downloadTargets, ...capabilities!.ingestTargets])
    : null
  return EXPORT_FORMAT_ORDER.map((id, index) => ({
    id,
    label: FORMAT_LABELS[id],
    index,
    enabled: id === 'md' ? true : !!(allowed && allowed.has(id)),
    mode: id === 'md' ? 'sync' : 'download',
  }))
}

/** Intersect several per-extension slice lists (a multi-file drop must satisfy every file). */
export function intersectSlices(lists: DonutSlice[][]): DonutSlice[] {
  if (!lists.length) return buildImportSlices(null)
  return lists[0].map((slice, index) => ({
    ...slice,
    enabled: lists.every(list => list[index]?.enabled),
  }))
}

/** `dataTransfer.files` is unreadable until drop, so drag uses MIME types only. */
export const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': 'pdf',
  'application/msword': 'docx',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/epub+zip': 'epub',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'text/x-markdown': 'md',
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'application/zip': 'zip',
  'application/x-zip-compressed': 'zip',
}

export function extFromMime(mime: string): string {
  return MIME_EXTENSIONS[(mime || '').toLowerCase()] ?? ''
}

export function extFromFilename(filename: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(filename || '')
  return match ? match[1].toLowerCase() : ''
}

/** Default ingest target per file: PDF, DOCX, Markdown and TXT enter via Markdown; others use HTML. */
export function defaultUploadTarget(file: File | string): 'html' | 'md' {
  const ext = extFromFilename(typeof file === 'string' ? file : file.name)
  return ext === 'docx' || ext === 'pdf' || ext === 'md' || ext === 'markdown' || ext === 'txt' ? 'md' : 'html'
}

/** Uppercase display extension used by the centre copy (`1 个 PDF`). */
export function displayExt(ext: string): string {
  return ext ? ext.toUpperCase() : ''
}

const SOURCE_HINT_ALIASES: Readonly<Record<string, string>> = {
  markdown: 'MD',
  md: 'MD',
  htm: 'HTML',
  html: 'HTML',
  docx: 'DOCX',
  pdf: 'PDF',
  epub: 'EPUB',
  txt: 'TXT',
  drawio: 'DRAWIO',
  zip: 'ZIP',
  mp4: 'MP4',
  webm: 'WEBM',
  m4v: 'M4V',
}

const SOURCE_HINT_ORDER = [
  'PDF',
  'DOCX',
  'EPUB',
  'MD',
  'HTML',
  'TXT',
  'DRAWIO',
  'MP4',
  'WEBM',
  'M4V',
  'ZIP',
] as const

/** Derive the human-readable supported upload format hint from the single `sources` list. */
export function formatSourceHint(sources: string[]): string {
  const seen = new Set<string>()
  const labels: string[] = []
  for (const raw of sources) {
    const ext = raw.trim().replace(/^\./, '').toLowerCase()
    if (!ext) continue
    const label = SOURCE_HINT_ALIASES[ext] ?? ext.toUpperCase()
    if (!seen.has(label)) {
      seen.add(label)
      labels.push(label)
    }
  }
  if (!labels.length) return ''
  const rank = (label: string) => {
    const idx = (SOURCE_HINT_ORDER as readonly string[]).indexOf(label)
    return idx >= 0 ? idx : SOURCE_HINT_ORDER.length
  }
  labels.sort((a, b) => rank(a) - rank(b))
  return labels.join(' / ')
}

/** `accept` attribute for the hidden file input, built from the server source list. */
export function acceptFromSources(sources: string[]): string {
  return sources.map(source => '.' + source.replace(/^\./, '')).join(',')
}
