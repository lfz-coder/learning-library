# Learning Library Frontend Workbench Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor the `learning-library` frontend into a polished, offline-first 3-pane study workbench with dual Markdown/WYSIWYG chapter authoring, non-intrusive passage highlights and side-panel annotations, quick source switching, TOC/prev-next navigation, 3 themes, and a tabbed library/import management modal.

**Architecture:** Preserve the Vue 3 + Vite + TypeScript stack and all existing Python backend APIs and data composables (`useLibrary`, `useSources`, `useSelectionNotes`, `useReadingState`). Layer a clean CSS custom-property theme system (`paper` / `light` / `dark`), inline SVG icon primitives, and promise-based in-app confirm/toast feedback underneath three coordinated panes (Left Navigation Rail, Center Reading/Authoring Stage, Right Study Companion) plus a wide 4-tab Library Manager dialog.

**Tech Stack:** Vue 3 (`<script setup lang="ts">`), TypeScript, Vite, KaTeX, DOMPurify, Playwright (`@playwright/test`), Python `unittest`.

**Spec:** [2026-12-07-frontend-workbench-refactor-design.md](file:///Users/lifangzai/God/PyTorch/learning-library/docs/superpowers/specs/2026-12-07-frontend-workbench-refactor-design.md)

## Global Constraints

- Do not modify Python backend endpoints, SQLite schemas, or crawler/adapter logic (`server/`).
- No heavy external UI frameworks or CDN-hosted icon/font dependencies; all icons must be local inline SVGs in `AppIcon.vue`.
- Never mutate `.snapshot` DOM with `<mark>` wrappers for annotation highlights; use a non-destructive overlay layer so `PassageIndex` offsets and KaTeX rendering remain intact.
- Replace all `window.confirm` calls with the in-app `ConfirmDialog`.
- Preserve optimistic-locking conflict handling (`revision` on chapters, `updatedAt` on notes) and retain unsaved drafts on save failure.
- Preserve existing `localStorage` keys (`learning-library:text-size`, `learning-library:measure`, `learning-library:formula-shortcut`, `learning-library:active-source`) and add `learning-library:theme`, `learning-library:left-open`, `learning-library:right-open`.
- All UI copy must be concise, natural Chinese.
- Workspace is not a git repository; verify each task with `npm run build` (`vue-tsc --noEmit && vite build`) and relevant tests.

## Review Focus

1. **LaTeX inside Markdown**: Markdown compilation must not corrupt `$...$`, `$$...$$`, `\(...\)`, or `\[...\]` (e.g., underscores `_` or asterisks `*` inside formulas turning into `<em>` tags) — tested in Task 1 & Task 8 (`formulas.spec.ts`).
2. **Casual click vs. intentional object annotation**: Clicking an `<img>` or `.math` element casually must NOT open an annotation editor; only clicking the hover/focus `批注此对象` button does — tested in Task 8 (`annotations.spec.ts`).
3. **Dirty authoring draft protection**: Navigating to another chapter or clicking `取消` with unsaved edits must prompt `ConfirmDialog` and keep the draft if cancelled — tested in Task 8 (`management.spec.ts`).
4. **Mobile viewport overflow & drawer usability**: At `390×844`, `document.documentElement.scrollWidth <= 390` and both left/right drawers open/close cleanly without overlapping horizontally — tested in Task 8 (`annotations.spec.ts`).
5. **Multi-line / cross-node passage highlights**: `PassageIndex.rects(start, length)` must return valid relative rects for passages spanning multiple text nodes, inline objects, and wrapped lines without throwing on empty/hidden tab panes — tested in Task 1 & Task 8 (`annotations.spec.ts`).

---

### Task 1: Core Utilities, Markdown Compiler, Highlight Rects & UI Composables

**Files:**
- Create: `src/lib/markdown.ts`
- Create: `src/lib/chapterTree.ts`
- Create: `src/composables/useTheme.ts`
- Create: `src/composables/useConfirm.ts`
- Create: `src/composables/useToast.ts`
- Modify: `src/lib/selectionAnchor.ts:95-107`
- Modify: `src/composables/useSources.ts:70-85`

**Interfaces:**
- Produces:
  - `src/lib/markdown.ts`:
    - `renderMarkdownToHtml(source: string): string` — compiles Markdown (headings `#`–`####`, paragraphs, fenced code blocks ```` ``` ````, blockquotes `>`, unordered/ordered lists, `**bold**`, `*italic*`, `` `code` ``, `[text](url)`, `---`) to sanitized HTML while protecting `$...$`, `$$...$$`, `\(...\)`, `\[...\]` math spans verbatim for KaTeX.
    - `wrapMarkdownSnapshot(source: string): string` — returns `<div class="personal-markdown" data-markdown="...">${renderMarkdownToHtml(source)}</div>`.
    - `extractMarkdownSource(html: string): { mode: 'markdown' | 'rich'; content: string }` — detects `.personal-markdown[data-markdown]` (returns `mode: 'markdown'` + decoded source), legacy `.personal-text` (returns `mode: 'markdown'` + `textContent`), or rich HTML (returns `mode: 'rich'` + `html`).
  - `src/lib/chapterTree.ts`:
    - `export interface TreeRow { page: ContentPage; depth: number; folder: boolean; expanded: boolean }`
    - `buildTreeRows(pages: ContentPage[], collapsed: Set<string>, searching: boolean): TreeRow[]`
    - `flattenChapterOrder(pages: ContentPage[]): ContentPage[]`
    - `adjacentChapters(pages: ContentPage[], currentId: string | undefined): { prev: ContentPage | null; next: ContentPage | null }`
    - `export interface TocItem { id: string; text: string; level: number }`
    - `extractToc(root: HTMLElement): TocItem[]` — extracts `h2, h3, h4` inside `root`, assigning stable `id` attributes (`sec-1`, etc.) when missing.
  - `src/lib/selectionAnchor.ts`:
    - `export const annotatableObjectSelector = 'img, svg, math, .math, .katex, mjx-container, video, audio, canvas'`
    - `PassageIndex.prototype.rects(start: number, length: number): DOMRect[]` — collects visible non-zero `DOMRect`s across all units overlapping `[start, start + length)`.
  - `src/composables/useTheme.ts`:
    - `export type ThemeMode = 'paper' | 'light' | 'dark'`
    - `useTheme(): { theme: Ref<ThemeMode>; textSize: Ref<string>; measure: Ref<string> }`
  - `src/composables/useConfirm.ts`:
    - `export interface ConfirmOptions { title: string; message: string; confirmText?: string; cancelText?: string; danger?: boolean }`
    - `useConfirm(): { current: Ref<(ConfirmOptions & { resolve: (ok: boolean) => void }) | null>; confirm: (opts: ConfirmOptions) => Promise<boolean>; answer: (ok: boolean) => void }` (singleton module state so any component can call `confirm()`).
  - `src/composables/useToast.ts`:
    - `export interface ToastItem { id: number; message: string; tone: 'info' | 'success' | 'error' }`
    - `useToast(): { items: Ref<ToastItem[]>; showToast: (message: string, tone?: 'info' | 'success' | 'error') => void; dismissToast: (id: number) => void }` (singleton module state, auto-dismiss after 2800ms).
  - `src/composables/useSources.ts`:
    - Update `runImport(sourceId?: string)` and `cancel(sourceId?: string)` and expose `isBusy(sourceId: string): boolean` and `hasRunningImport: ComputedRef<boolean>`.

- [ ] **Step 1: Implement `src/lib/markdown.ts`**
  Protect math spans (`$$...$$`, `\[...\]`, `\(...\)`, `$...$`) with unique placeholders before inline formatting so underscores/asterisks inside LaTeX are never mangled, then restore them and sanitize with `DOMPurify`.
- [ ] **Step 2: Implement `src/lib/chapterTree.ts`**
  Pure tree traversal, prev/next calculation, and `extractToc(root)` helper.
- [ ] **Step 3: Add `annotatableObjectSelector` and `PassageIndex.rects()` to `src/lib/selectionAnchor.ts`**
  Iterate units overlapping `[start, end)`, build a `Range` for each text slice or `selectNode` for element units, and collect non-empty `DOMRect`s.
- [ ] **Step 4: Create `useTheme.ts`, `useConfirm.ts`, `useToast.ts`, and update `useSources.ts`**
  Add per-source `runImport(sourceId?)`, `cancel(sourceId?)`, `isBusy(sourceId)`, and `hasRunningImport` while preserving existing behavior when called with no arguments.
- [ ] **Step 5: Verify TypeScript compilation**
  Run: `npm run build`
  Expected: Exit code 0 with zero `vue-tsc` or Vite errors.

---

### Task 2: Design System, Themes, Icons & Global Feedback Primitives

**Files:**
- Create: `src/components/AppIcon.vue`
- Create: `src/components/ConfirmDialog.vue`
- Create: `src/components/ToastStack.vue`
- Modify: `src/components/ReadingSettings.vue`
- Modify: `src/style.css`

**Interfaces:**
- Consumes: `useConfirm`, `useToast`, `ThemeMode` from Task 1.
- Produces:
  - `AppIcon.vue`: props `{ name: IconName; size?: number }` rendering crisp 1.75px-stroke inline SVGs (`menu`, `panel-right`, `book`, `plus`, `edit`, `trash`, `search`, `settings`, `sun`, `moon`, `book-open`, `highlighter`, `copy`, `check`, `chevron-down`, `chevron-right`, `chevron-left`, `close`, `upload`, `download`, `refresh`, `external`, `list`, `sticky-note`, `file-text`, `folder`, `database`, `code`, `bold`, `italic`, `quote`, `heading`, `rotate-ccw`, `alert`).
  - `ConfirmDialog.vue`: renders `<dialog role="alertdialog">` bound to `useConfirm().current`, with keyboard `Escape` cancel and accessible `确认` / `取消` buttons.
  - `ToastStack.vue`: renders `aria-live="polite"` toast notifications bound to `useToast().items`.
  - `ReadingSettings.vue`: `defineModel<ThemeMode>('theme')`, `defineModel<string>('size')`, `defineModel<string>('measure')` in a clean popover with segmented buttons for Theme (`浅色` / `护眼` / `深色`), Font Size (`小` / `标准` / `大`), and Width (`紧凑` / `标准` / `宽`).

- [ ] **Step 1: Create `src/components/AppIcon.vue`**
- [ ] **Step 2: Create `src/components/ConfirmDialog.vue` and `src/components/ToastStack.vue`**
- [ ] **Step 3: Upgrade `src/components/ReadingSettings.vue`** with Theme + Size + Width controls (keeping accessible labels `正文字号`, `正文宽度`, `阅读主题`).
- [ ] **Step 4: Rewrite `src/style.css`** with clean CSS custom properties for `paper` (default), `light`, and `dark` themes, 3-pane desktop grid (`calc(100dvh - 52px)` independent pane scrolling), editorial typography, highlight overlay styles, floating selection toolbar, hover object badge, focus editor layout, tabbed wide modal, and responsive mobile drawers (`<= 1080px` and `<= 760px`).
- [ ] **Step 5: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 3: Top Bar, Source Switcher & Upgraded Chapter Tree

**Files:**
- Create: `src/components/TopBar.vue`
- Create: `src/components/SourceSwitcher.vue`
- Modify: `src/components/PageTree.vue`
- Delete: `src/components/LibraryHeader.vue`, `src/components/SourceSidebar.vue`

**Interfaces:**
- Consumes: `AppIcon`, `ReadingSettings`, `buildTreeRows` from Tasks 1–2.
- Produces:
  - `TopBar.vue`:
    - Props: `sourceName: string; chapterTitle: string; canEdit: boolean; editing: boolean; leftOpen: boolean; rightOpen: boolean; hasRunningImport: boolean`
    - Models: `theme`, `size`, `measure`
    - Emits: `toggle-left`, `toggle-right`, `edit`, `cancel-edit`, `open-manager`
  - `SourceSwitcher.vue`:
    - Props: `sources: SourceConfig[]; activeId: string`
    - Emits: `select: [id: string]`, `manage: []`
  - `PageTree.vue`:
    - Props: `pages: ContentPage[]; selected: ContentPage | null; loading: boolean; error: string; searching?: boolean`
    - Emits: `select: [page: ContentPage]`, `add-child: [page: ContentPage]`, `edit: [page: ContentPage]`, `remove: [page: ContentPage]`

- [ ] **Step 1: Create `src/components/TopBar.vue`** with breadcrumb, contextual `编辑章节` button, `ReadingSettings`, `资料管理` (with live pulse dot when `hasRunningImport`), and left/right pane toggles.
- [ ] **Step 2: Create `src/components/SourceSwitcher.vue`** with clean dropdown popover, active indicator, kind badge, inline filter when > 5 sources, and `管理资料库` footer button.
- [ ] **Step 3: Upgrade `src/components/PageTree.vue`** to use `buildTreeRows` and show subtle hover/focus quick actions (`新建子章节`, `编辑章节`, `删除章节`) while keeping `.tree-title` accessible button semantics and `aria-current="page"`.
- [ ] **Step 4: Remove unused `src/components/LibraryHeader.vue` and `src/components/SourceSidebar.vue`**.
- [ ] **Step 5: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 4: Non-Intrusive Annotated Reader & TOC / Prev-Next Navigation

**Files:**
- Modify: `src/components/AnnotatedSnapshot.vue`
- Modify: `src/components/ReaderPane.vue`

**Interfaces:**
- Consumes: `PassageIndex`, `annotatableObjectSelector`, `extractToc`, `adjacentChapters`, `AppIcon`, `useToast` from Tasks 1–2.
- Produces:
  - `AnnotatedSnapshot.vue`:
    - Props: `title: string; html: string; notes: SelectionNote[]; activeNoteId?: string | null; followLink: (url: URL) => boolean`
    - Emits: `annotate: [payload: { passage: Passage; existing?: SelectionNote }]`, `open-note: [note: SelectionNote]`, `toc-change: [items: TocItem[]]`
    - Exposes: `scrollToNote(note: SelectionNote): void`, `scrollToHeading(id: string): void`
  - `ReaderPane.vue`:
    - Props: `page: ContentPage | null; pages: ContentPage[]; html: string; loading: boolean; reading: boolean; progress: number; notes: SelectionNote[]; activeNoteId?: string | null; followLink: (url: URL) => boolean`
    - Emits: `annotate`, `open-note`, `toc-change`, `select-page: [page: ContentPage]`, `mark-done: []`, `new-chapter: []`
    - Exposes: `scrollToNote(note: SelectionNote): void`, `scrollToHeading(id: string): void`

- [ ] **Step 1: Refactor `src/components/AnnotatedSnapshot.vue`**
  - Render non-destructive highlight overlay rectangles via `index.rects(...)` + small clickable `展开原文便利贴` margin/end markers (`active` pulse state when `activeNoteId === m.id`).
  - On text selection (`pointerup` / `keyup`), display a floating selection toolbar (`role="toolbar"`) with `写便利贴` and `复制` buttons positioned cleanly within the host bounds. Clicking `写便利贴` emits `annotate` with the captured `Passage` (and matching existing `SelectionNote` if exact+start match) and clears the toolbar.
  - On pointer hover (or focus) over an `annotatableObjectSelector` element, position a small floating `✎ 批注` button (`aria-label="批注此对象"`) at the object's top-right corner. Clicking it captures the outermost annotatable object atom and emits `annotate`. Casual clicks on images/formulas do NOT trigger annotation.
  - Extract TOC via `extractToc(body.value)` after `prepare()` and emit `toc-change`.
  - Keep `SnapshotTabs`, `.code-copy-button` (with toast feedback), and `followLink` intact.
- [ ] **Step 2: Refactor `src/components/ReaderPane.vue`**
  - Display top 3px progress bar, article title + `AnnotatedSnapshot`, bottom bar (`阅读原文 ↗`, `标记为已学习`), and `上一章` / `下一章` navigation cards using `adjacentChapters(pages, page?.id)`.
  - Clean empty state with a primary `新增章节` CTA when no chapter is selected.
- [ ] **Step 3: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 5: Right Study Companion (`大纲` / `笔记` / `便利贴`) & Upgraded NoteEditor

**Files:**
- Create: `src/components/CompanionPanel.vue`
- Modify: `src/components/NoteEditor.vue`

**Interfaces:**
- Consumes: `AppIcon`, `FormulaTools`, `NoteBody`, `useConfirm`, `useToast`, `TocItem` from Tasks 1–2.
- Produces:
  - `CompanionPanel.vue`:
    - Props: `page: ContentPage | null; toc: TocItem[]; activeHeadingId: string; state?: PageState | null; stateError: string; notes: SelectionNote[]; activeTab: 'toc' | 'note' | 'annotations'; draft: { key: number; passage: Passage | null; note?: SelectionNote } | null; saveSelection: (passage: Passage | null, content: string, existing?: SelectionNote) => Promise<void>; removeSelection: (id: string) => Promise<void>`
    - Emits: `update:activeTab`, `jump-heading: [id: string]`, `progress: [value: number]`, `note: [value: string]`, `retry-state: []`, `download-notes: []`, `select-note: [note: SelectionNote]`, `close-draft: []`
  - `NoteEditor.vue`:
    - Upgraded inline card design (fits cleanly inside Right Companion without absolute positioning over the article), preserving `quote`, `FormulaTools`, image paste, file attachment upload, `NoteBody` preview, `保存`, `编辑`, `删除` (via `useConfirm()`), and `关闭便利贴`.

- [ ] **Step 1: Upgrade `src/components/NoteEditor.vue`** to render as a clean inline card (`role="region"` / `aria-label="原文便利贴"`) using `useConfirm()` instead of `window.confirm`.
- [ ] **Step 2: Create `src/components/CompanionPanel.vue`** with the 3-tab bar (`大纲`, `笔记`, `便利贴`), TOC list with active heading indicator, Page Notes card (progress slider + `我的学习笔记` + `FormulaTools` + `NoteBody` preview + `清空本页笔记` via `useConfirm()`), and Annotations tab (search, `导出 Markdown`, active `NoteEditor` card, and clickable annotation list with quote + preview).
- [ ] **Step 3: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 6: Focus Chapter Authoring Mode (Dual Markdown + WYSIWYG Editor)

**Files:**
- Create: `src/components/ChapterEditor.vue`
- Modify: `src/components/ChapterBodyEditor.vue`
- Delete: `src/components/ChapterManager.vue`

**Interfaces:**
- Consumes: `renderMarkdownToHtml`, `wrapMarkdownSnapshot`, `extractMarkdownSource`, `FormulaTools`, `AppIcon`, `useConfirm`, `useToast`, `api`, `chapterUrl`.
- Produces:
  - `ChapterEditor.vue`:
    - Props: `sourceId: string; page: ContentPage | null; pages: ContentPage[]; html: string; initialParentId?: string; mode: 'create' | 'edit'`
    - Emits: `saved: [id: string]`, `cancel: []`, `dirty-change: [dirty: boolean]`
  - `ChapterBodyEditor.vue`:
    - Upgraded with a lightweight WYSIWYG formatting toolbar (`H2`, `H3`, `加粗`, `斜体`, `列表`, `引用`, `代码`) above the `contenteditable` area, plus existing `编辑 HTML 源码` toggle and `FormulaTools` integration.

- [ ] **Step 1: Upgrade `src/components/ChapterBodyEditor.vue`** with formatting toolbar buttons (using `document.execCommand` / selection wrapping) while preserving `role="textbox"`, `aria-label="章节正文"`, HTML source toggle, and `FormulaTools`.
- [ ] **Step 2: Create `src/components/ChapterEditor.vue`**
  - Full-width focus editor with sticky header (`新增章节`/`编辑章节`, `Markdown` / `富文本` mode toggle, `保存章节`, `取消`).
  - Metadata row (`章节标题`, `上级目录` excluding self/descendants).
  - Markdown mode: quick format toolbar (`H2`, `H3`, `加粗`, `斜体`, `代码`, `代码块`, `引用`, `列表`) + `FormulaTools`-wrapped textarea (`aria-label="章节正文"`) + toggleable live preview rendered with `renderMarkdownToHtml` + KaTeX (`typesetSnapshot`).
  - Rich mode: `ChapterBodyEditor`. Switching Markdown → Rich converts current Markdown via `renderMarkdownToHtml`; switching Rich → Markdown converts/extracts cleanly or warns if rich markup exists.
  - Emits `dirty-change` so `App.vue` can guard navigation with `ConfirmDialog`; retains draft and displays `[role="alert"]` on API/revision conflict error.
- [ ] **Step 3: Delete `src/components/ChapterManager.vue`**.
- [ ] **Step 4: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 7: Tabbed Library & Import Management Modal

**Files:**
- Create: `src/components/LibraryManagerDialog.vue`
- Modify: `src/components/SourceManager.vue`
- Modify: `src/components/SourceForm.vue`
- Modify: `src/components/AdminPanel.vue`

**Interfaces:**
- Consumes: `AppIcon`, `useConfirm`, `useToast`, `SourceConfig`, `SourceInput`, `ImportTask`, `ImportMetrics`, `ContentPage`.
- Produces:
  - `LibraryManagerDialog.vue`:
    - Props: `sources: SourceConfig[]; sourceTrash: SourceConfig[]; chapterTrash: ContentPage[]; tasks: ImportTask[]; metrics: Partial<ImportMetrics>; diagnostics: Array<Record<string, unknown>>; activeId: string; isBusy: (sourceId: string) => boolean; error: string; saveSource: (input: SourceInput, source?: SourceConfig) => Promise<void>`
    - Emits: `select`, `remove-source`, `restore-source`, `restore-chapter`, `import-source`, `cancel-import`, `retry-task`, `remove-task`
    - Exposes: `open(tab?: 'sources' | 'tasks' | 'trash' | 'diagnostics'): void`, `close(): void`

- [ ] **Step 1: Create `src/components/LibraryManagerDialog.vue`** with 4 tabs (`资料源`, `导入任务`, `回收站`, `运行诊断`) and `返回阅读` close button.
- [ ] **Step 2: Upgrade `src/components/SourceManager.vue`** to render clean source cards (name, kind badge, homepage, active badge, `切换阅读`, `编辑`, `开始在线导入` / `取消导入`, `删除资料源` via `useConfirm()`), search filter, and inline `SourceForm`.
- [ ] **Step 3: Polish `src/components/SourceForm.vue`** and `src/components/AdminPanel.vue`** (KPI metric cards, visual progress bars for tasks, clean diagnostics list, `删除记录` via `useConfirm()`).
- [ ] **Step 4: Verify build**
  Run: `npm run build`
  Expected: Exit code 0.

---

### Task 8: Wire Unified Workbench in `App.vue` + Update & Run All Tests

**Files:**
- Modify: `src/App.vue`
- Modify: `tests/browser/annotations.spec.ts`
- Modify: `tests/browser/management.spec.ts`
- Modify: `tests/browser/formulas.spec.ts`

**Interfaces:**
- Consumes: All components & composables from Tasks 1–7.

- [ ] **Step 1: Refactor `src/App.vue`** to assemble the 3-pane workbench:
  - `TopBar` + Left Rail (`SourceSwitcher`, search, `+ 新增章节`, `PageTree`, footer `资料库管理` + chapter trash badge) + Center Stage (`ChapterEditor` when authoring, `ReaderPane` when reading) + Right `CompanionPanel` (`大纲` / `笔记` / `便利贴`) + `LibraryManagerDialog` + `ConfirmDialog` + `ToastStack`.
  - Wire unsaved-draft guard (`ConfirmDialog`) when switching chapter/source while `editorDirty` is true.
  - Wire responsive mobile drawer backdrops and `localStorage` persistence for `leftOpen` / `rightOpen`.
  - Wire chapter delete & restore API calls with toast feedback.
- [ ] **Step 2: Run `npm run build`** to confirm zero TypeScript/Vite errors.
- [ ] **Step 3: Update Playwright E2E tests** (`tests/browser/annotations.spec.ts`, `tests/browser/management.spec.ts`, `tests/browser/formulas.spec.ts`) for the refactored workbench interactions AND add tests for all 5 Review Focus items:
  - Non-destructive highlight overlay + floating `写便利贴` toolbar + hover `批注此对象` button (and asserting casual image/formula click does NOT open editor).
  - Markdown authoring with LaTeX (`$x^2$`, `\[\frac{a}{b}\]`) + Rich Text mode toggle + unsaved draft confirm guard.
  - Quick source switching from left rail, TOC heading jump, Prev/Next chapter navigation, Theme persistence (`dark`/`paper`/`light`).
  - Mobile viewport (`390×844`) zero overflow & drawer interaction.
- [ ] **Step 4: Run full verification suite**
  - Run: `npm run build` → Expected: PASS (exit 0)
  - Run: `npm test` → Expected: All Python unit tests PASS
  - Run: `npm run test:browser` → Expected: All Playwright browser E2E tests PASS
