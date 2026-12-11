import type { ContentPage, Source } from '../types/library';
export const sources: Source[] = [{ id: 'd2l-zh', name: '动手学深度学习', homepage: 'https://zh.d2l.ai/', description: '李沐等人的开源深度学习教材，保留官方章节结构。', kind: 'book' }];
export async function loadCatalog(): Promise<ContentPage[]> {
  const manifest = await fetch('/content/d2l/manifest.json').then((response) => response.json());
  return manifest.pages.map((page: Record<string, unknown>) => ({
    id: String(page.id), sourceId: String(page.source_id), parentId: page.parent_id ? String(page.parent_id) : null,
    title: String(page.title), slug: String(page.slug), order: Number(page.order), pageType: page.page_type as ContentPage['pageType'], originalUrl: String(page.original_url), localPath: String(page.local_path),
  }));
}
