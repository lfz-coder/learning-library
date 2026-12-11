# Learning Library Frontend Workbench Refactor Design

Date: 2026-12-07
Status: Draft (pending builder check & user approval)

## 1. Intent & Why

`learning-library` is a local-first personal study library and interactive textbook reader backed by a Python service (`server/`). Its backend already supports offline HTML snapshots (such as crawled textbooks like *Dive into Deep Learning* / 《动手学深度学习》), hierarchical chapter CRUD with optimistic concurrency revisions and trash/restore, KaTeX math rendering, reading progress and page notes, anchored passage/image/formula sticky notes with file/image attachments, and background web-crawl import jobs.

The user uses this application across **four high-frequency, interleaved workflows**:
1. Reading long technical tutorials/books (crawled or self-written).
2. Annotating text, images, and formulas **while reading** (side-by-side, without losing reading position).
3. Frequently authoring new chapters and organizing chapter hierarchies.
4. Managing multiple learning sources and running/monitoring online imports.

Today's frontend is a minimal prototype (`src/App.vue`, `src/style.css`) that breaks these workflows:
- Page notes, progress slider, and sticky-note lists are buried at the very bottom of long chapters.
- No in-page Table of Contents (TOC) or Previous/Next chapter navigation.
- Annotations have no visual highlight on the text, pop an absolute-positioned editor directly over the article, and trigger accidentally on any single click on an image or formula.
- Switching sources requires opening a cramped 560px modal that vertically stacks source management, import jobs, trash, and ops diagnostics.
- Creating/editing a chapter injects an inline form at the top of the reading pane, pushing the article down.
- Visual hierarchy, themes, icons, and feedback rely on bare native controls (`window.confirm`, `<details>`, unstyled selects).

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Unified 3-Pane Study Workbench**: Seamless switching between sources, chapters, reading/writing, and side-by-side TOC/notes/annotations in a single workspace.
- **Non-Intrusive, High-Precision Annotation UX**: Visual passage highlights without mutating snapshot DOM offsets, intentional trigger (floating selection toolbar for text; hover action button for images/formulas), and right-pane annotation viewing/editing that never obscures the article text.
- **Focused Authoring Mode**: Creating or editing a chapter switches the center pane into a dedicated, full-width editor instead of squeezing a form above the article.
- **Clean Multi-Source & Import Management**: Quick source switcher in the sidebar plus a spacious tabbed management dialog (`资料源` / `导入任务` / `回收站` / `运行诊断`).
- **Polished Reading Aesthetics & Themes**: Refined editorial typography and layout with Light (`浅色`), Paper/Sepia (`护眼纸感`), and Dark (`深色`) themes, inline SVG icons, in-app confirmation dialog, and toast feedback.
- **Full Mobile/Narrow-Viewport Usability**: Responsive drawer behavior on narrow screens (`<= 900px` / `<= 760px`) with zero horizontal overflow.
- **Backward Compatibility & Test Coverage**: Zero breaking changes to the Python backend API or stored data; Playwright E2E test suite (`tests/browser/`) updated and passing for all refactored interactions.

### Non-Goals
- Modifying Python backend endpoints, SQLite schemas, or crawler/adapter logic.
- Adding external heavy UI frameworks (e.g., Element Plus, Vuetify, Tailwind) or CDN-hosted icon/font dependencies that break offline usage.
- Introducing multi-user accounts, cloud sync, or full-text search across all chapters on the backend.
- Drag-and-drop chapter reordering (parent selection via dropdown + quick "新建子章节" on tree nodes is sufficient for this phase).

### Anti-Goals (Failure Conditions)
- **Corrupting `PassageIndex` offsets**: Mutating the snapshot DOM with `<mark>` wrappers that break `PassageIndex` anchor matching or KaTeX rendering would be a regression. Highlights must be rendered as a non-destructive overlay layer.
- **Accidental annotation popups**: Clicking an image or formula casually while scrolling/reading must not hijack focus with an editor.
- **Hiding core features behind deep menus**: Switching sources, creating chapters, or taking a note while mid-article must take 1 click.

## 3. Constraints

- **Stack**: Vue 3 (`<script setup lang="ts">`), Vite, TypeScript, KaTeX, DOMPurify, plain CSS with custom properties (`src/style.css` + scoped/modular CSS as needed).
- **Offline-First**: All icons must be local inline SVGs (no external icon CDNs). System/local font fallbacks must look crisp offline.
- **Backend API Contract**: Reuse all existing endpoints (`/api/sources`, `/api/chapters`, `/api/notes`, `/api/state`, `/api/import`, `/api/metrics`, `/api/diagnostics`, `/api/media`) and existing composables (`useLibrary`, `useSources`, `useSelectionNotes`, `useReadingState`) without breaking persistence or optimistic locking (`revision` / `updatedAt`).
- **Dead Code Cleanup**: Remove unused legacy components (`src/components/LibraryHeader.vue`, `src/components/SourceSidebar.vue`) once confirmed unreferenced.

## 4. Approaches Considered

1. **Approach A — Unified 3-Pane Study Workbench (Selected)**:
   - Collapsible Left Navigation Rail (source switcher + chapter tree + library manager trigger), Center Reading/Writing Stage (reading mode with TOC progress + focus authoring mode), Collapsible Right Study Companion (3 tabs: `大纲` / `笔记` / `便利贴`), and a tabbed wide modal for Library & Import Management.
   - *Tradeoffs*: Medium-large frontend refactor and Playwright selector updates, but directly unifies reading, annotating, writing, and source management without modal friction.
2. **Approach B — Minimalist 2-Pane Reader + Slide-Over Drawers**:
   - Keep 2-pane layout, add source switcher, put TOC/notes/annotations in on-demand overlay drawers and chapter editing in modals.
   - *Tradeoffs*: Smaller diff and widest default reading canvas, but forces repeated drawer/modal toggling for users who heavily take notes and author chapters.
3. **Approach C — Multi-View App (Bookshelf Home + Reader View + Authoring View)**:
   - Separate full-screen views with routing for source bookshelf, reader, and split-screen authoring/tree organizer.
   - *Tradeoffs*: Cleanest per-task separation, but largest scope and adds navigation hops when jumping between reading a textbook and editing/organizing chapters.

**Decision**: User selected **Approach A** because their core workflow interleaves reading crawled textbooks, side-by-side annotation, frequent chapter authoring, and multi-source management.

## 5. Detailed Design

### 5.1 Overall Workbench Layout & Responsive Behavior

Desktop (`> 1080px`):
- **Top Bar (`52px` sticky)**:
  - Left: Toggle Left Sidebar button (`☰`), compact brand mark (`学 学习资料库`), breadcrumb (`<Active Source> / <Current Chapter>`).
  - Right: Primary contextual action (`编辑章节` when a chapter is selected, or `退出编辑` when authoring), Reading Appearance popover (`Aa` — theme, font size, content width), `资料管理` button (with live dot indicator when an import task is `running` or `queued`), Toggle Right Companion button.
- **Left Rail (`268px`, collapsible, persisted in `localStorage`)**:
  - Top: **Source Switcher** dropdown/popover listing all sources (with active checkmark, kind badge, quick search when > 5 sources, and a footer shortcut `+ 管理/添加资料源`).
  - Toolbar: Chapter search input + `+ 新增章节` icon/button.
  - Body: Scrollable hierarchical `PageTree`. Each row shows expand/collapse chevron (if folder), chapter title, and subtle hover quick-actions (`+` add child chapter, `✎` edit chapter, `🗑` delete chapter). Selected row is highlighted with accent bar and soft tint.
  - Footer: `资料库与导入管理` button (shows live running-task pill if any import is active) + collapsible `章节回收站` shortcut when `chapterTrash.length > 0`.
- **Center Stage (`minmax(0, 1fr)`, independent scroll on desktop within `calc(100dvh - 52px)` alongside Left Rail and Right Companion — builder call)**:
  - **Thin top reading-progress bar** (`3px`) reflecting current chapter scroll progress or manual learning progress.
  - **Reading Mode**: Centered editorial column (`--measure`: 紧凑 `660px`, 标准 `780px`, 宽 `960px`). Displays article title, `AnnotatedSnapshot`, source external link (`阅读原文 ↗`) + `标记为已学习` button, and **Previous / Next Chapter** navigation cards computed from the flattened visible chapter tree order.
  - **Authoring Mode** (when creating or editing a chapter): Replaces the reading view in the center stage with a clean, full-width focus editor:
    - Sticky editor header: Mode title (`新增章节` / `编辑章节`), mode switcher (`Markdown` / `富文本` — plus `HTML 源码` toggle inside Rich Text mode), `保存章节` primary button, `取消` button.
    - Metadata row: `章节标题` input + `上级目录` select.
    - **Dual Authoring Modes (User-selected)**:
      - **Markdown 模式** (default for newly created chapters and existing Markdown/plain-text chapters): Clean Markdown textarea + quick formatting bar (`H2`/`H3`, 加粗, 斜体, 行内代码, 代码块, 引用, 列表) + `FormulaTools` + toggleable live preview pane. On save, Markdown is compiled to clean semantic HTML (preserving `$...$` / `$$...$$` / `\(...\)` / `\[...\]` LaTeX for KaTeX) and wrapped in `<div class="personal-markdown" data-markdown="...">...</div>` so reading, TOC extraction, and `PassageIndex` highlights work natively while re-editing recovers exact Markdown source. Existing legacy `<div class="personal-text">` chapters open seamlessly in Markdown mode.
      - **富文本模式 (WYSIWYG)** (default for imported rich HTML chapters, and freely selectable for new chapters or switching from Markdown): Upgraded `ChapterBodyEditor` with a lightweight formatting toolbar (headings, bold/italic, list, code, quote, formula insert) plus `编辑 HTML 源码` toggle. Saving from Rich Text mode stores clean sanitized HTML directly (without stale `data-markdown`).
    - Unsaved changes guard (builder call): Navigating to another chapter/source or clicking `取消` while the draft is dirty prompts the in-app `ConfirmDialog`.
    - Inline error alert banner (retains draft on conflict/failure, preserving optimistic-locking behavior).
- **Right Companion (`320px`, collapsible, persisted in `localStorage`)**:
  - Segmented Tab Bar: `大纲` | `笔记` | `便利贴 (N)`.
  - **`大纲` (TOC) Tab**: Auto-extracted from `h2`, `h3`, `h4` inside `.snapshot` after rendering. Clicking an item smoothly scrolls to that heading; IntersectionObserver highlights the currently active section. Empty state if the chapter has no subheadings.
  - **`笔记` (Page Notes) Tab**:
    - Learning progress card: percentage display + range slider + quick `标记 100%` toggle.
    - Page note editor (`我的学习笔记` textarea wrapped in `FormulaTools`) with live rendered preview (`NoteBody` supporting KaTeX) and `清空本页笔记` action (via in-app confirm dialog).
    - Sync error alert + `重试同步` button if `stateError` is present.
  - **`便利贴` (Annotations) Tab**:
    - Header with count + `导出 Markdown` button + search input (when notes exist).
    - Active draft/selected annotation card pinned or expanded inline at the top/selected slot: shows quoted passage (`blockquote`), `FormulaTools` + textarea (supports image paste & file attachment upload), `保存` / `取消` / `删除`.
    - List of all page annotations (sorted by document position or updated time, with snippet of quote + rendered `NoteBody` preview). Clicking a card scrolls the center pane to the passage highlight and pulses it.

Responsive Breakpoints:
- **Medium (`761px - 1080px`)**: Right companion defaults to collapsed and opens as an overlay drawer when toggled or when creating/viewing an annotation.
- **Mobile (`<= 760px`)**: Both Left Rail and Right Companion act as slide-over drawers with a dim backdrop; Top Bar compacts gracefully; `documentElement.scrollWidth <= viewportWidth`.

### 5.2 Visual Design System & Themes

- **Themes** (`data-theme="light" | "paper" | "dark"`, persisted in `localStorage` under `learning-library:theme`, default `paper` to preserve the warm bookish identity):
  - `paper` (护眼纸感): Warm ivory canvas (`#faf8f3`), soft stone sidebar (`#f2f0e8`), deep forest ink (`#24302a`), pine accent (`#2f5d46`), amber annotation highlight (`rgba(245, 196, 81, 0.28)`).
  - `light` (纯净浅色): Crisp white canvas (`#ffffff`), cool neutral sidebar (`#f6f7f5`), slate ink (`#1f2924`), pine accent (`#2a6049`).
  - `dark` (深色夜间): Deep charcoal-pine canvas (`#161b18`), elevated surface (`#1e2521`), warm off-white ink (`#e5e9e4`), muted sage accent (`#6db590`), amber dark highlight (`rgba(230, 180, 70, 0.25)`).
- **Typography**: Editorial serif (`Noto Serif SC`, `Source Han Serif SC`, Georgia) for article reading body; clean sans-serif (`DM Sans`, `PingFang SC`, system-ui) for UI chrome; monospace for code blocks and LaTeX source.
- **Icons**: Dedicated lightweight `AppIcon.vue` component with crisp 16–18px stroke inline SVGs (menu, sidebar-right, book, plus, edit, trash, search, settings, sun/moon, highlight, copy, chevron, close, upload, download, refresh, check).
- **Feedback**:
  - Replace all `window.confirm(...)` calls with a clean, accessible in-app `<ConfirmDialog>` component (supports title, description, danger styling, Enter/Esc keyboard handling).
  - Lightweight non-blocking `<ToastStack>` at bottom-right for subtle confirmations (`已保存章节`, `已复制代码`, `已移入回收站`, `已恢复`, etc.).

### 5.3 Non-Intrusive Annotation & Highlight Engine

1. **Non-Destructive Highlights**:
   - Extend `PassageIndex` in `src/lib/selectionAnchor.ts` with `rects(start: number, length: number): DOMRect[]` that collects client rects across all text/object units covered by `[start, start + length)` relative to the snapshot host container.
   - `AnnotatedSnapshot.vue` renders a pointer-events-none highlight overlay layer (`div.highlight-rect`) behind/over the text using `mix-blend-mode: multiply` (light/paper) or translucent fill (dark), plus small unobtrusive clickable margin/inline markers (`aria-label="展开原文便利贴"`) so existing marker accessibility is preserved.
   - Clicking a highlight marker or an existing annotation opens the Right Companion on the `便利贴` tab and focuses/expands that annotation card (and scrolls the center pane if triggered from the list).
2. **Intentional Trigger (No Accidental Popups)**:
   - **Text Selection**: When the user selects non-empty text in `.snapshot` (`pointerup` / `keyup`), show a compact floating selection toolbar (`role="toolbar"`) right above/below the selection with two buttons: `写便利贴` and `复制`. Clicking `写便利贴` captures the `Passage`, opens the Right Companion on the `便利贴` tab, and opens the editor for that passage (or existing matching note).
   - **Images & Formulas**: Hovering (or focusing via keyboard) an annotatable object matching `objectSelector` excluding `br` (`img, svg, math, .math, .katex, mjx-container, video, audio, canvas` — builder call, avoiding `figure` so `PassageIndex` unit boundaries stay exact) reveals a small floating corner action button (`✎ 批注`, `aria-label="批注此对象"`). Clicking that button captures the object's `Passage` and opens the Right Companion editor. Casual clicking on images or formulas does NOT open an editor.
   - **Links, Tabs & Code Copy**: Preserved intact (`followLink`, `SnapshotTabs`, `.code-copy-button`).

### 5.4 Library & Import Management Modal (`LibraryManagerDialog.vue`)

Replaces the cramped 560px dialog with a wide (`min(860px, calc(100% - 32px))`), clean tabbed `<dialog>`:
- **Tab 1: `资料源` (Sources)**:
  - Search bar + `+ 添加资料源` button.
  - Card grid/list of configured sources showing name, type badge (`书籍`/`课程`/`网站`), homepage URL (if online), description, active state, and actions (`切换阅读`, `编辑`, `在线导入` / `取消导入`, `移入回收站`).
  - Adding/editing a source opens `SourceForm` cleanly inside the tab (with basic fields visible and advanced crawl settings in a collapsible section).
- **Tab 2: `导入任务` (Import Tasks)**:
  - Filterable list of import tasks across sources (defaulting to all or active source toggle), each showing source name, status badge (`进行中` / `完成` / `失败` / `已取消` / `需重新导入`), visual progress bar, message, and actions (`重试`, `取消`, `删除记录`).
- **Tab 3: `回收站` (Trash)**:
  - Unified view with two clear sections: **资料源回收站** (restore archived sources) and **当前资料源章节回收站** (restore archived chapters).
- **Tab 4: `运行诊断` (Diagnostics)**:
  - Elevated `AdminPanel` with 4 KPI metric cards (`队列等待`, `并发工作器`, `错误数`, `任务总数`), recent tasks list, and diagnostics log list, plus connection error banner if polling fails.

### 5.5 Data Flow & Component Architecture

- Keep existing composables (`useLibrary`, `useSources`, `useSelectionNotes`, `useReadingState`) as the single source of truth for API calls and state. Extend `useSources` so `runImport(sourceId?)` and `cancel(sourceId?)` can target a specific source card/task directly rather than only `activeId` (builder call).
- Add small UI composables:
  - `useConfirm()` — promise-based in-app confirm dialog state (`confirm({ title, message, confirmText, danger })`).
  - `useToast()` — lightweight toast notifications queue.
  - `useTheme()` — manages `theme` (`paper` | `light` | `dark`), `textSize` (`小` | `标准` | `大`), `measure` (`紧凑` | `标准` | `宽`), persisted in `localStorage`.
- Component structure under `src/components/`:
  - `AppIcon.vue` — inline SVG icon library.
  - `ConfirmDialog.vue` & `ToastStack.vue` — global feedback primitives.
  - `TopBar.vue` — top header bar with breadcrumb, actions, and `ReadingSettings` popover.
  - `SourceSwitcher.vue` — left-rail source selector dropdown.
  - `PageTree.vue` — upgraded chapter tree with hover quick actions (`+子章节`, `编辑`, `删除`).
  - `ReaderPane.vue` — center reading view (progress bar, `AnnotatedSnapshot`, prev/next chapter nav, empty state).
  - `AnnotatedSnapshot.vue` — snapshot renderer with non-destructive highlight overlay, floating text selection toolbar, and hover object-annotate button.
  - `ChapterEditor.vue` — focus authoring view (replaces inline form in `ChapterManager.vue`; uses `ChapterBodyEditor.vue` + `FormulaTools.vue`).
  - `CompanionPanel.vue` — right sidebar with `大纲`, `笔记`, `便利贴` tabs (integrates `NoteEditor.vue`, `NoteBody.vue`, `FormulaTools.vue`).
  - `LibraryManagerDialog.vue` — wide 4-tab modal integrating `SourceManager.vue`, `SourceForm.vue`, trash, and `AdminPanel.vue`.

### 5.6 Testing Strategy

- Update Playwright E2E specs (`tests/browser/annotations.spec.ts`, `tests/browser/management.spec.ts`, `tests/browser/formulas.spec.ts`) to match the upgraded interactions (e.g., clicking `写便利贴` in the selection toolbar, hovering/clicking the object annotate button, in-app confirm dialog instead of native `page.on('dialog')`, right-panel note editor, focus chapter editor, and tabbed management modal).
- Add E2E assertions for the new workflows:
  - Theme switching (`light`/`paper`/`dark`) persistence across reload.
  - Quick source switching from the left rail.
  - TOC extraction & jump, and Previous/Next chapter navigation.
  - Mobile viewport (`390x844`) zero horizontal overflow with drawers.
- Run `npm run build` (`vue-tsc --noEmit && vite build`), `npm test` (Python backend unit tests), and `npm run test:browser` (Playwright E2E suite) to verify everything passes.

## 6. Left to the Builder

- Exact CSS spacing, border-radius, shadow values, and transition timings.
- Exact SVG path definitions in `AppIcon.vue`.
- Internal helper decomposition for TOC heading extraction and flattened Prev/Next chapter computation.
- Exact copy refinements for empty states and toast messages as long as they stay clear, concise Chinese.
