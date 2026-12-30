import type { BuiltinSourceKind, MediaInspectResult, SourceConfig, SourceKind } from '../types/library'

export type SourceKindIconName =
  | 'book'
  | 'graduation-cap'
  | 'scroll-text'
  | 'book-text'
  | 'newspaper'
  | 'video'
  | 'headphones'
  | 'notebook-pen'
  | 'globe'
  | 'file-text'
  | 'tag'

export interface SourceKindMeta {
  readonly value: SourceKind
  readonly label: string
  readonly description: string
  readonly icon: SourceKindIconName
  readonly aliases: readonly string[]
}

export interface KindSelectOption {
  readonly value: SourceKind
  readonly label: string
  readonly description: string
  readonly icon: SourceKindIconName
}

export const BUILTIN_SOURCE_KINDS: readonly SourceKindMeta[] = [
  {
    value: 'book',
    label: '书籍',
    description: '教材、专著、电子书',
    icon: 'book',
    aliases: ['书籍', 'book', '教材', '电子书'],
  },
  {
    value: 'course',
    label: '课程',
    description: '系列课、多 P 教程、MOOC',
    icon: 'graduation-cap',
    aliases: ['课程', 'course', '教程'],
  },
  {
    value: 'paper',
    label: '论文',
    description: '学术论文、技术报告',
    icon: 'scroll-text',
    aliases: ['论文', 'paper', '文献', 'arxiv'],
  },
  {
    value: 'docs',
    label: '文档',
    description: '官方文档、API 手册、Wiki',
    icon: 'book-text',
    aliases: ['文档', 'docs', '手册', 'wiki'],
  },
  {
    value: 'article',
    label: '文章',
    description: '博客专栏、CSDN、单篇长文',
    icon: 'newspaper',
    aliases: ['文章', 'article', '专栏', '博客'],
  },
  {
    value: 'video',
    label: '视频',
    description: '演讲、公开课、单集视频',
    icon: 'video',
    aliases: ['视频', 'video'],
  },
  {
    value: 'audio',
    label: '音频',
    description: '播客、听力、语音资料',
    icon: 'headphones',
    aliases: ['音频', 'audio', '播客'],
  },
  {
    value: 'notes',
    label: '笔记',
    description: '个人笔记本、本地知识库',
    icon: 'notebook-pen',
    aliases: ['笔记', 'notes', '知识库'],
  },
  {
    value: 'website',
    label: '网站',
    description: '通用网页与整站资料',
    icon: 'globe',
    aliases: ['网站', 'website', '网页'],
  },
] as const

const FILE_KIND_META: SourceKindMeta = {
  value: 'file',
  label: '文件',
  description: '本地上传导入的文件',
  icon: 'file-text',
  aliases: ['文件', 'file'],
}

const BUILTIN_BY_KEY = new Map<string, SourceKindMeta>(
  BUILTIN_SOURCE_KINDS.map(item => [item.value, item]),
)

const WEBSITE_META = BUILTIN_BY_KEY.get('website')!

export function normalizeSourceKind(kind?: string | null): string {
  const raw = String(kind ?? '').trim()
  if (!raw) return 'website'
  const lower = raw.toLowerCase()
  if (lower === 'web') return 'website'
  if (lower === 'file') return 'file'
  if (BUILTIN_BY_KEY.has(lower)) return lower
  return raw
}

export function getSourceKindMeta(kind?: string | null): SourceKindMeta {
  const normalized = normalizeSourceKind(kind)
  const builtin = BUILTIN_BY_KEY.get(normalized)
  if (builtin) return builtin
  if (normalized === 'file') return FILE_KIND_META
  return {
    value: normalized,
    label: normalized,
    description: '外部自定义类型',
    icon: 'tag',
    aliases: [normalized],
  }
}

export function getSourceKindLabel(kind?: string | null): string {
  return getSourceKindMeta(kind).label
}

export function getSourceKindIcon(kind?: string | null): SourceKindIconName {
  return getSourceKindMeta(kind).icon
}

export function getSourceKindSearchText(kind?: string | null): string {
  return getSourceKindMeta(kind).aliases.join(' ')
}

export function buildKindSelectOptions(currentKind?: string | null): KindSelectOption[] {
  const options: KindSelectOption[] = BUILTIN_SOURCE_KINDS.map(item => ({
    value: item.value,
    label: item.label,
    description: item.description,
    icon: item.icon,
  }))
  const raw = String(currentKind ?? '').trim()
  if (!raw) return options
  const normalized = normalizeSourceKind(raw)
  if (BUILTIN_BY_KEY.has(normalized)) return options
  const extra = getSourceKindMeta(normalized)
  options.push({
    value: raw === normalized ? extra.value : raw,
    label: extra.label,
    description: extra.description,
    icon: extra.icon,
  })
  return options
}

export function isUploadSource(
  source: Pick<SourceConfig, 'kind' | 'sourceOrigin' | 'homepage'> | null | undefined,
  options?: { localMode?: boolean },
): boolean {
  if (!source) return false
  if (source.sourceOrigin === 'upload') return true
  if (normalizeSourceKind(source.kind) === 'file') return true
  // Backward compatibility: pre-upgrade Android local EPUB/PDF uploads stored kind='book' with no homepage and no sourceOrigin key.
  if (
    options?.localMode &&
    source.sourceOrigin === undefined &&
    !source.homepage?.trim() &&
    normalizeSourceKind(source.kind) === 'book'
  ) {
    return true
  }
  return false
}

const VIDEO_URL_RE =
  /bilibili\.com\/video\/(BV[0-9A-Za-z]+|av\d+)|(?:youtube\.com\/watch|youtu\.be\/|media\.ccc\.de)|\/(?:videos\/watch\/|w\/(?!(?:index|api|load)\.php\b)[A-Za-z0-9_-]+(?:$|[/?#]))|\.(?:mp4|webm|mov|m4v|m3u8|mpd)(?:\?|$)/i

const AUDIO_URL_RE =
  /(?:soundcloud\.com|bandcamp\.com)|\.(?:mp3|wav|m4a|aac|ogg|flac|opus)(?:\?|$)/i

const PAPER_HOST_RE =
  /(?:^|\.)(?:arxiv\.org|openreview\.net|aclanthology\.org|biorxiv\.org|medrxiv\.org|semanticscholar\.org|papers\.ssrn\.com)$/i

const ARTICLE_HOST_RE =
  /(?:^|\.)(?:blog\.csdn\.net|juejin\.cn|zhuanlan\.zhihu\.com|medium\.com|substack\.com|mp\.weixin\.qq\.com|cnblogs\.com)$/i

const DOCS_HOST_RE =
  /(?:^docs\.|\.(?:readthedocs\.io|readthedocs\.org)$|(?:^|\.)developer\.mozilla\.org$|learnopengl|wiki)/i

const DOCS_PATH_RE = /\/(?:docs|doc|guide|manual|reference)(?:\/|$)/i

export function inferKindFromUrl(url: string): BuiltinSourceKind {
  const trimmed = String(url ?? '').trim()
  if (!trimmed) return 'notes'
  if (VIDEO_URL_RE.test(trimmed)) return 'video'
  if (AUDIO_URL_RE.test(trimmed)) return 'audio'

  let hostname = ''
  let pathname = ''
  try {
    const parsed = new URL(trimmed)
    hostname = parsed.hostname.toLowerCase()
    pathname = parsed.pathname.toLowerCase()
  } catch {
    const lower = trimmed.toLowerCase()
    if (/\.pdf(?:\?|$)/i.test(lower)) return 'paper'
    return 'website'
  }

  if (PAPER_HOST_RE.test(hostname) || pathname.endsWith('.pdf')) return 'paper'
  if (ARTICLE_HOST_RE.test(hostname) || /\/blog(?:\/|$)/i.test(pathname)) return 'article'
  if (DOCS_HOST_RE.test(hostname) || DOCS_PATH_RE.test(pathname)) return 'docs'
  return WEBSITE_META.value as BuiltinSourceKind
}

export function inferKindFromProbe(url: string, inspected: MediaInspectResult): BuiltinSourceKind {
  if (inspected.kind === 'video') {
    const episodes = inspected.videoProbe?.episodes ?? []
    return episodes.length > 1 ? 'course' : 'video'
  }
  if (inspected.kind === 'audio') return 'audio'
  return inferKindFromUrl(inspected.finalUrl || url)
}

export function inferKindForFormat(format: string): BuiltinSourceKind {
  const norm = String(format ?? '').trim().toLowerCase().replace(/^\./, '')
  if (norm === 'epub' || norm === 'pdf') return 'book'
  if (['video', 'mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi', 'ogv'].includes(norm)) return 'video'
  if (['audio', 'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'opus'].includes(norm)) return 'audio'
  return 'docs'
}
