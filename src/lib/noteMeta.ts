import type { NoteColor, NoteStyle } from '../types/library'

export interface NoteColorMeta {
  id: NoteColor
  label: string
  hint: string
}

export interface NoteStyleMeta {
  id: NoteStyle
  label: string
}

export const NOTE_COLORS: readonly NoteColorMeta[] = [
  { id: 'amber', label: '暖黄', hint: '重点' },
  { id: 'sage', label: '草绿', hint: '已懂/定义' },
  { id: 'sky', label: '天蓝', hint: '公式/代码' },
  { id: 'rose', label: '淡红', hint: '疑问/易错' },
] as const

export const NOTE_STYLES: readonly NoteStyleMeta[] = [
  { id: 'highlight', label: '高亮' },
  { id: 'underline', label: '下划线' },
  { id: 'wavy', label: '波浪线' },
] as const

export const SUGGESTED_TAGS: readonly string[] = [
  '重点',
  '易错',
  '公式',
  '待推导',
  '面试高频',
] as const

const VALID_COLORS = new Set<string>(NOTE_COLORS.map(c => c.id))
const VALID_STYLES = new Set<string>(NOTE_STYLES.map(s => s.id))

export function normalizeColor(value?: unknown): NoteColor {
  return typeof value === 'string' && VALID_COLORS.has(value) ? (value as NoteColor) : 'amber'
}

export function normalizeStyle(value?: unknown): NoteStyle {
  return typeof value === 'string' && VALID_STYLES.has(value) ? (value as NoteStyle) : 'highlight'
}

export function normalizeTags(value?: unknown): string[] {
  let list: unknown = value
  if (typeof list === 'string') {
    const trimmed = list.trim()
    if (!trimmed) return []
    try {
      list = JSON.parse(trimmed)
    } catch {
      return []
    }
  }
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const tag = item.trim().slice(0, 40)
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    out.push(tag)
  }
  return out
}

export function noteColorLabel(color: NoteColor): string {
  return NOTE_COLORS.find(c => c.id === color)?.label ?? '暖黄'
}

export function noteStyleLabel(style: NoteStyle): string {
  return NOTE_STYLES.find(s => s.id === style)?.label ?? '高亮'
}
