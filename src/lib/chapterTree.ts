import type { ContentPage } from '../types/library'

export interface TreeRow {
  page: ContentPage
  depth: number
  folder: boolean
  expanded: boolean
}

export interface TocItem {
  id: string
  text: string
  level: number
}

function extractSectionNumber(title: string): string | null {
  const match = title.trim().match(/^(\d+(?:\.\d+)*)(?=\s|$|[.、:：\-])/)
  return match ? match[1] : null
}

function slugDirectory(slug: string): { dir: string; isIndex: boolean } | null {
  const clean = slug.replace(/^\/+|\/+$/g, '')
  const slash = clean.lastIndexOf('/')
  if (slash <= 0) return null
  const dir = clean.slice(0, slash)
  const file = clean.slice(slash + 1)
  return { dir, isIndex: file === 'index.html' || file === 'index.htm' }
}

/**
 * Computes effective parentId for each page. Preserves explicit parentId relationships
 * and additionally infers nested chapter hierarchy among flat siblings that share the
 * same parentId (e.g. `1 预备知识` -> `1.1 数据操作`, `2 线性回归` -> `2.1 线性回归`,
 * or `dir/index.html` -> `dir/page.html`).
 */
export function resolveParentMap(pages: ContentPage[]): Map<string, string | null> {
  const ids = new Set(pages.map(p => p.id))
  const explicitParent = new Map<string, string | null>()
  const siblingGroups = new Map<string | null, ContentPage[]>()

  for (const page of pages) {
    const parent = page.parentId && ids.has(page.parentId) ? page.parentId : null
    explicitParent.set(page.id, parent)
    const group = siblingGroups.get(parent) ?? []
    group.push(page)
    siblingGroups.set(parent, group)
  }

  const effective = new Map<string, string | null>(explicitParent)

  for (const [groupParent, siblings] of siblingGroups) {
    if (siblings.length < 2) continue

    const bySection = new Map<string, ContentPage>()
    const byDirIndex = new Map<string, ContentPage>()

    for (const p of siblings) {
      const sec = extractSectionNumber(p.title)
      if (sec && !bySection.has(sec)) bySection.set(sec, p)
      const slugInfo = p.slug ? slugDirectory(p.slug) : null
      if (slugInfo?.isIndex && !byDirIndex.has(slugInfo.dir)) byDirIndex.set(slugInfo.dir, p)
    }

    for (const p of siblings) {
      // Respect user-explicit parent placement (e.g. dragged to top-level or another folder).
      if (p.explicitParent) {
        effective.set(p.id, groupParent)
        continue
      }
      let inferred: ContentPage | undefined
      const sec = extractSectionNumber(p.title)
      if (sec && sec.includes('.')) {
        const parts = sec.split('.')
        while (parts.length > 1) {
          parts.pop()
          const candidate = bySection.get(parts.join('.'))
          if (candidate && candidate.id !== p.id) {
            inferred = candidate
            break
          }
        }
      }
      if (!inferred && p.slug) {
        const slugInfo = slugDirectory(p.slug)
        if (slugInfo && !slugInfo.isIndex) {
          const candidate = byDirIndex.get(slugInfo.dir)
          if (candidate && candidate.id !== p.id) inferred = candidate
        }
      }
      if (inferred) {
        effective.set(p.id, inferred.id)
      } else {
        effective.set(p.id, groupParent)
      }
    }
  }

  return effective
}

export function ancestorIds(pages: ContentPage[], targetId: string | undefined): string[] {
  if (!targetId) return []
  const parentMap = resolveParentMap(pages)
  const ancestors: string[] = []
  const seen = new Set<string>([targetId])
  let cur = parentMap.get(targetId) ?? null
  while (cur && !seen.has(cur)) {
    ancestors.push(cur)
    seen.add(cur)
    cur = parentMap.get(cur) ?? null
  }
  return ancestors
}

export function buildTreeRows(pages: ContentPage[], collapsed: Set<string>, searching: boolean): TreeRow[] {
  const parentMap = resolveParentMap(pages)
  const children = new Map<string | null, ContentPage[]>()
  for (const page of pages) {
    const parent = parentMap.get(page.id) ?? null
    const siblings = children.get(parent) ?? []
    siblings.push(page)
    children.set(parent, siblings)
  }
  const visible: TreeRow[] = []
  const visited = new Set<string>()
  function append(page: ContentPage, depth: number) {
    if (visited.has(page.id)) return
    visited.add(page.id)
    const nested = children.get(page.id) ?? []
    const expanded = searching || !collapsed.has(page.id)
    visible.push({ page, depth, folder: nested.length > 0, expanded })
    if (expanded) nested.forEach(child => append(child, depth + 1))
  }
  children.get(null)?.forEach(page => append(page, 0))
  return visible
}

export function flattenChapterOrder(pages: ContentPage[]): ContentPage[] {
  return buildTreeRows(pages, new Set(), true).map(row => row.page)
}

export function adjacentChapters(
  pages: ContentPage[],
  currentId: string | undefined,
): { prev: ContentPage | null; next: ContentPage | null } {
  if (!currentId) return { prev: null, next: null }
  const ordered = flattenChapterOrder(pages)
  const idx = ordered.findIndex(p => p.id === currentId)
  if (idx < 0) return { prev: null, next: null }
  return {
    prev: idx > 0 ? ordered[idx - 1] : null,
    next: idx + 1 < ordered.length ? ordered[idx + 1] : null,
  }
}

export function extractHeadingText(el: Element): string {
  const clone = el.cloneNode(true) as Element
  for (const anchor of clone.querySelectorAll('.headerlink, .anchor-link')) {
    anchor.remove()
  }
  for (const katex of clone.querySelectorAll('.katex')) {
    const hasHtml = !!katex.querySelector('.katex-html')
    if (hasHtml) {
      for (const mathml of katex.querySelectorAll('.katex-mathml')) {
        mathml.remove()
      }
    } else {
      for (const ann of katex.querySelectorAll('annotation')) {
        ann.remove()
      }
    }
  }
  return (clone.textContent ?? '')
    .replace(/\u200b/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*¶$/, '')
    .trim()
}

export function extractToc(root: HTMLElement): TocItem[] {
  const items: TocItem[] = []
  const used = new Set<string>()
  const headings = root.querySelectorAll<HTMLElement>('h2, h3, h4')
  let seq = 0
  for (const el of headings) {
    const text = extractHeadingText(el)
    if (!text) continue
    let id = el.id?.trim() || ''
    if (!id || used.has(id)) {
      seq++
      id = `toc-sec-${seq}`
      while (used.has(id) || root.querySelector('#' + CSS.escape(id))) {
        seq++
        id = `toc-sec-${seq}`
      }
      el.id = id
    }
    used.add(id)
    const level = Number(el.tagName.slice(1))
    items.push({ id, text, level })
  }
  return items
}

// A subtree occupies a contiguous interval in preorder. In descending order,
// all rows after that interval precede its root, as do its own ancestors.
export function chapterIndex(rows: TreeRow[]) {
  const positions = new Map<string, number>()
  const nested = rows.some(row => row.folder)
  const reverse = nested ? new Uint32Array(rows.length) : undefined
  const inverse = nested ? new Uint32Array(rows.length) : undefined
  const ends: number[] = []
  for (let i = rows.length - 1; i >= 0; i--) {
    const { page, depth } = rows[i]
    positions.set(page.id, i)
    if (reverse && inverse) {
      while (ends.length && rows[ends[ends.length - 1]].depth > depth) ends.pop()
      const end = ends[ends.length - 1] ?? rows.length
      const rank = rows.length - end + depth
      reverse[rank] = i
      inverse[i] = rank
      ends.push(i)
    }
  }
  return {
    length: rows.length,
    at(i: number, descending: boolean) {
      return rows[descending ? reverse?.[i] ?? rows.length - 1 - i : i]
    },
    position(id: string, descending: boolean) {
      const i = positions.get(id)
      if (i === undefined) return -1
      return descending ? inverse?.[i] ?? rows.length - 1 - i : i
    },
  }
}
