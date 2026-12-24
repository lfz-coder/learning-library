import { stageImport } from './fileCommit'
import type {
  ContentPage,
  NoteColor,
  NoteStyle,
  PageState,
  ReviewItemType,
  ReviewQueueItem,
  ReviewRating,
  ReviewSchedule,
  ReviewSummary,
  SelectionNote,
  SourceConfig,
  SourceGroup,
  VocabItem,
} from '../../types/library'
import type { SearchDocType, SearchHit, SearchResponse, SearchStatus } from '../searchApi'
import { computePlanProgress } from '../learningPlan'
import { normalizeColor, normalizeStyle, normalizeTags } from '../noteMeta'
import { parseVttClient, type SubtitleCue } from '../subtitles'
import { buildFtsQuery, buildSnippet, extractQueryTerms, formatDisplayTimestamp } from './fts'
import { deleteSearchDoc, deleteSearchDocsBySource, indexChapter, upsertSearchDoc } from './searchIndex'
import { computeNextSchedule, defaultSchedule } from './sm2'
import { importOfflinePackageZip, type ZipImportSummary } from './zipImport'
import {
  importLocalFileAsSource,
  importLocalFileIntoSource,
  injectTrackIntoVideoHtml,
  removeTracksFromVideoHtml,
  validateSubtitleCues,
  type BinaryInput,
  type LocalChapterImportResult,
  type LocalImportSummary,
} from './localImport'
import {
  exportLocalBackup,
  exportLocalChapterMarkdown,
  exportLocalSourceMarkdown,
  exportLocalSourceZip,
  type LocalExportPayload,
} from './localExport'
import {
  CapacitorOfflineDictionaryStore,
  lookupOfflineDictionary,
  type OfflineDictionaryStatus,
  type OfflineDictionaryStore,
} from './offlineDictionary'
import { MobileImportQueue } from './mobileImportQueue'
import {
  saveLocalDiagramPair,
  type LocalSaveDiagramPayload,
} from './diagramSanitize'
import {
  MIME_TO_EXT,
  fetchMobileRemoteMedia,
  inspectMobileMediaUrl,
  saveLocalSourceAsset,
} from './mobileMediaInspect'
import { probeVideoUrl } from './mobileVideoImport'
import { createCapacitorWebScraper, type WebScraperBridge } from './webScraper'
import { UnsupportedFeatureError, type FileStore, type SqlExecutor } from './types'

function utcNow(): string {
  return new Date().toISOString()
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function makeUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'id-' + Math.random().toString(36).slice(2) + '-' + Date.now().toString(36)
}

export class LocalBackendRouter {
  readonly db: SqlExecutor
  readonly fs: FileStore
  readonly dictStore: OfflineDictionaryStore
  readonly scraper: WebScraperBridge
  readonly importQueue: MobileImportQueue

  constructor(
    db: SqlExecutor,
    fs: FileStore,
    dictStore?: OfflineDictionaryStore,
    scraper?: WebScraperBridge,
  ) {
    this.db = db
    this.fs = fs
    this.dictStore = dictStore ?? new CapacitorOfflineDictionaryStore()
    this.scraper = scraper ?? createCapacitorWebScraper()
    this.importQueue = new MobileImportQueue(this.db, this.fs, this.scraper)
  }

  private atomic<T>(work: (router: LocalBackendRouter) => Promise<T>, withFiles = false): Promise<T> {
    const run = (db: SqlExecutor, fs: FileStore) => db.transaction(async (tx = db) => {
      const scoped = Object.create(this, { db: { value: tx }, fs: { value: fs } })
      return work(scoped)
    })
    return withFiles && this.fs.publisher
      ? stageImport(this.db, this.fs, this.fs.publisher, run)
      : run(this.db, this.fs)
  }

  async importZip(zipBytes: Uint8Array, filename: string, lan = false): Promise<ZipImportSummary> {
    return importOfflinePackageZip(zipBytes, filename, this.db, this.fs, lan)
  }

  async importLocalFile(input: BinaryInput, filename: string): Promise<LocalImportSummary> {
    if (this.fs.publisher && !/\.zip$/i.test(filename)) {
      return stageImport(this.db, this.fs, this.fs.publisher, (db, fs) => importLocalFileAsSource(input, filename, db, fs, this.scraper))
    }
    return importLocalFileAsSource(input, filename, this.db, this.fs, this.scraper)
  }

  async importLocalChapter(
    sourceId: string,
    input: BinaryInput,
    filename: string,
    options?: { parentId?: string | null; title?: string },
  ): Promise<LocalChapterImportResult> {
    if (this.fs.publisher) {
      return stageImport(this.db, this.fs, this.fs.publisher, (db, fs) => importLocalFileIntoSource(sourceId, input, filename, db, fs, options))
    }
    return importLocalFileIntoSource(sourceId, input, filename, this.db, this.fs, options)
  }

  async exportPayload(pathWithQuery: string): Promise<LocalExportPayload> {
    const [rawPath, rawQuery = ''] = pathWithQuery.split('?', 2)
    const path = rawPath.replace(/\/+$/, '') || '/'
    const query = new URLSearchParams(rawQuery)

    const chExpMatch = path.match(/^\/api\/sources\/([^/]+)\/chapters\/([^/]+)\/export$/)
    if (chExpMatch) {
      return exportLocalChapterMarkdown(
        this.db,
        this.fs,
        decodeURIComponent(chExpMatch[1]),
        decodeURIComponent(chExpMatch[2]),
      )
    }
    const srcExpMatch = path.match(/^\/api\/sources\/([^/]+)\/export$/)
    if (srcExpMatch) {
      const sourceId = decodeURIComponent(srcExpMatch[1])
      const fmt = (query.get('format') || 'zip').toLowerCase()
      if (fmt === 'md' || fmt === 'markdown') {
        return exportLocalSourceMarkdown(this.db, this.fs, sourceId)
      }
      return exportLocalSourceZip(this.db, this.fs, sourceId)
    }
    if (path === '/api/backup') {
      const fmt = (query.get('format') || 'json').toLowerCase() === 'zip' ? 'zip' : 'json'
      return this.atomic(router => exportLocalBackup(router.db, fmt, router.fs))
    }
    throw new UnsupportedFeatureError('该导出格式仅在桌面版支持')
  }

  async dictionaryStatus(): Promise<OfflineDictionaryStatus> {
    return this.dictStore.status()
  }

  async pickAndInstallDictionary(): Promise<OfflineDictionaryStatus> {
    return this.dictStore.pickAndInstall()
  }

  async installDictionaryBytes(bytes: Uint8Array, fileName = 'ecdict.db'): Promise<OfflineDictionaryStatus> {
    return this.dictStore.installFromBytes(bytes, fileName)
  }

  async removeDictionary(): Promise<{ removed: boolean; freedBytes: number }> {
    return this.dictStore.remove()
  }

  async readContentText(relPath: string): Promise<string | null> {
    return this.fs.readText(relPath)
  }

  resolveContentUrl(relPath: string): string {
    return this.fs.toPublicUrl(relPath)
  }

  async handle(pathWithQuery: string, method = 'GET', body?: unknown): Promise<unknown> {
    const upperMethod = method.toUpperCase()
    const [rawPath, rawQuery = ''] = pathWithQuery.split('?', 2)
    const path = rawPath.replace(/\/+$/, '') || '/'
    const query = new URLSearchParams(rawQuery)

    // --- Sources & Source Groups ---
    if (path === '/api/sources' && upperMethod === 'GET') {
      return this.listSources(false)
    }
    if (path === '/api/sources/trash' && upperMethod === 'GET') {
      return this.listSources(true)
    }
    if (path === '/api/sources' && upperMethod === 'POST') {
      const src = (body as { source?: SourceConfig } | undefined)?.source
      if (!src?.id) throw new Error('无效的资料源配置')
      return this.saveSource(src)
    }
    if (path === '/api/source-groups' && upperMethod === 'GET') {
      return this.listSourceGroups()
    }
    if (path === '/api/source-groups' && upperMethod === 'POST') {
      const name = String((body as { name?: string } | undefined)?.name || '').trim()
      if (!name) throw new Error('分组名称不能为空')
      return this.createSourceGroup(name)
    }
    const groupMatch = path.match(/^\/api\/source-groups\/([^/]+)$/)
    if (groupMatch) {
      const id = decodeURIComponent(groupMatch[1])
      if (upperMethod === 'PUT') {
        const name = String((body as { name?: string } | undefined)?.name || '').trim()
        return this.renameSourceGroup(id, name)
      }
      if (upperMethod === 'DELETE') {
        return this.deleteSourceGroup(id)
      }
    }

    const sourcePinMatch = path.match(/^\/api\/sources\/([^/]+)\/pin$/)
    if (sourcePinMatch && upperMethod === 'PUT') {
      const id = decodeURIComponent(sourcePinMatch[1])
      const pinned = Boolean((body as { pinned?: boolean } | undefined)?.pinned)
      return this.setSourcePinned(id, pinned)
    }
    const sourceGroupMatch = path.match(/^\/api\/sources\/([^/]+)\/group$/)
    if (sourceGroupMatch && upperMethod === 'PUT') {
      const id = decodeURIComponent(sourceGroupMatch[1])
      const groupId = (body as { groupId?: string | null } | undefined)?.groupId ?? null
      return this.setSourceGroup(id, groupId)
    }
    const sourceRestoreMatch = path.match(/^\/api\/sources\/([^/]+)\/restore$/)
    if (sourceRestoreMatch && upperMethod === 'PUT') {
      return this.restoreSource(decodeURIComponent(sourceRestoreMatch[1]))
    }
    const sourcePurgeMatch = path.match(/^\/api\/sources\/([^/]+)\/purge$/)
    if (sourcePurgeMatch && upperMethod === 'DELETE') {
      return this.purgeSource(decodeURIComponent(sourcePurgeMatch[1]))
    }
    const chapterOrderMatch = path.match(/^\/api\/chapter-order\/([^/]+)$/)
    if (chapterOrderMatch && (upperMethod === 'GET' || upperMethod === 'PUT')) {
      const id = decodeURIComponent(chapterOrderMatch[1])
      const existing = await this.db.query<{ id: string }>(
        'SELECT id FROM sources WHERE id = ? AND archived_at IS NULL',
        [id],
      )
      if (!existing.length) throw new Error('资料源不存在或已移入回收站')
      const key = 'chapter-order:' + id
      if (upperMethod === 'PUT') {
        const descending = (body as { descending?: boolean })?.descending
        if (typeof descending !== 'boolean') throw new Error('无效的章节顺序')
        await this.db.run('INSERT OR REPLACE INTO app_meta(key,value) VALUES (?,?)', [key, descending ? '1' : '0'])
        return { descending }
      }
      const rows = await this.db.query<{ value: string }>('SELECT value FROM app_meta WHERE key=?', [key])
      return { descending: rows[0]?.value === '1' }
    }
    const sourceStatesMatch = path.match(/^\/api\/sources\/([^/]+)\/states$/)
    if (sourceStatesMatch && upperMethod === 'GET') {
      return this.listSourceStates(decodeURIComponent(sourceStatesMatch[1]))
    }
    const sourceNotesMatch = path.match(/^\/api\/sources\/([^/]+)\/notes$/)
    if (sourceNotesMatch && upperMethod === 'GET') {
      return this.listNotes(decodeURIComponent(sourceNotesMatch[1]))
    }
    const sourceFrameworksMatch = path.match(/^\/api\/sources\/([^/]+)\/frameworks$/)
    if (sourceFrameworksMatch && upperMethod === 'GET') {
      return { frameworks: [] }
    }
    const sourceSubtitlesMatch = path.match(/^\/api\/sources\/([^/]+)\/chapters\/([^/]+)\/subtitles$/)
    if (sourceSubtitlesMatch) {
      const sourceId = decodeURIComponent(sourceSubtitlesMatch[1])
      const pageId = decodeURIComponent(sourceSubtitlesMatch[2])
      if (upperMethod === 'POST') {
        const p = body as { filename?: string; content?: string; label?: string; srclang?: string }
        return this.atomic(router => router.uploadSubtitle(sourceId, pageId, p), true)
      }
      if (upperMethod === 'DELETE') {
        return this.atomic(router => router.deleteSubtitles(sourceId, pageId), true)
      }
    }
    const sourceSingleMatch = path.match(/^\/api\/sources\/([^/]+)$/)
    if (sourceSingleMatch) {
      const id = decodeURIComponent(sourceSingleMatch[1])
      if (upperMethod === 'PUT') {
        const src = (body as { source?: SourceConfig } | undefined)?.source
        if (!src) throw new Error('无效的资料源配置')
        return this.saveSource({ ...src, id })
      }
      if (upperMethod === 'DELETE') {
        return this.archiveSource(id)
      }
    }

    // --- Chapters & Reading States ---
    const chapterStateMatch = path.match(/^\/api\/library\/([^/]+)\/chapters\/([^/]+)\/state$/)
    if (chapterStateMatch) {
      const sourceId = decodeURIComponent(chapterStateMatch[1])
      const pageId = decodeURIComponent(chapterStateMatch[2])
      if (upperMethod === 'GET') return this.getReadingState(sourceId, pageId)
      if (upperMethod === 'PUT') return this.atomic(router => router.updateReadingState(sourceId, pageId, (body ?? {}) as Record<string, unknown>))
    }
    const chapterPurgeMatch = path.match(/^\/api\/library\/([^/]+)\/chapters\/([^/]+)\/purge$/)
    if (chapterPurgeMatch && upperMethod === 'DELETE') {
      return this.purgeChapter(decodeURIComponent(chapterPurgeMatch[1]), decodeURIComponent(chapterPurgeMatch[2]))
    }
    const chapterRestoreMatch = path.match(/^\/api\/library\/([^/]+)\/chapters\/([^/]+)\/restore$/)
    if (chapterRestoreMatch && upperMethod === 'PUT') {
      return this.restoreChapter(decodeURIComponent(chapterRestoreMatch[1]), decodeURIComponent(chapterRestoreMatch[2]))
    }
    const chapterHistoryMatch = path.match(/^\/api\/library\/([^/]+)\/chapters\/([^/]+)\/history/)
    if (chapterHistoryMatch && upperMethod === 'GET') {
      return { items: [] }
    }
    const chapterSingleMatch = path.match(/^\/api\/library\/([^/]+)\/chapters\/([^/]+)$/)
    if (chapterSingleMatch) {
      const sourceId = decodeURIComponent(chapterSingleMatch[1])
      const pageId = decodeURIComponent(chapterSingleMatch[2])
      if (upperMethod === 'GET') return this.getChapterBody(sourceId, pageId)
      if (upperMethod === 'PUT') return this.saveChapterEdit(sourceId, pageId, (body ?? {}) as Record<string, unknown>)
      if (upperMethod === 'DELETE') return this.deleteChapter(sourceId, pageId)
    }
    const chapterListMatch = path.match(/^\/api\/library\/([^/]+)\/chapters$/)
    if (chapterListMatch) {
      const sourceId = decodeURIComponent(chapterListMatch[1])
      if (upperMethod === 'GET') return this.listChapters(sourceId)
      if (upperMethod === 'POST') return this.createChapter(sourceId, (body ?? {}) as Record<string, unknown>)
    }

    // --- Notes & Media ---
    if (path === '/api/notes' && upperMethod === 'GET') {
      return this.listNotes(query.get('sourceId') || '', query.get('pageId') || undefined)
    }
    if (path === '/api/notes' && upperMethod === 'POST') {
      const note = (body as { note?: Record<string, unknown> } | undefined)?.note
      if (!note) throw new Error('无效的笔记内容')
      return this.atomic(router => router.upsertNote(note))
    }
    const noteMatch = path.match(/^\/api\/notes\/([^/]+)$/)
    if (noteMatch) {
      const id = decodeURIComponent(noteMatch[1])
      if (upperMethod === 'PUT') return this.atomic(router => router.updateNote(id, (body ?? {}) as Record<string, unknown>))
      if (upperMethod === 'DELETE') return this.atomic(router => router.deleteNote(id))
    }
    if (path === '/api/media' && upperMethod === 'POST') {
      return this.saveMedia((body ?? {}) as { data?: string; filename?: string; contentType?: string })
    }
    if (path === '/api/media/inspect' && upperMethod === 'POST') {
      const payload = (body ?? {}) as { url?: string; allowBrowserSniff?: boolean }
      return inspectMobileMediaUrl(String(payload.url || ''), this.scraper, {
        allowBrowserSniff: payload.allowBrowserSniff ?? true,
      })
    }
    if (path === '/api/media/fetch-url' && upperMethod === 'POST') {
      const payload = (body ?? {}) as { url?: string; referer?: string; allowBrowserSniff?: boolean }
      return fetchMobileRemoteMedia({
        url: String(payload.url || ''),
        scraper: this.scraper,
        referer: payload.referer,
        allowBrowserSniff: payload.allowBrowserSniff ?? true,
      })
    }
    const sourceAssetUploadMatch = path.match(/^\/api\/sources\/([^/]+)\/assets\/upload$/)
    if (sourceAssetUploadMatch && upperMethod === 'POST') {
      const sourceId = decodeURIComponent(sourceAssetUploadMatch[1])
      return this.uploadSourceAsset(sourceId, (body ?? {}) as Record<string, unknown>)
    }
    const sourceDiagramMatch = path.match(/^\/api\/sources\/([^/]+)\/diagrams$/)
    if (sourceDiagramMatch && upperMethod === 'POST') {
      const sourceId = decodeURIComponent(sourceDiagramMatch[1])
      return this.saveSourceDiagram(sourceId, (body ?? {}) as Record<string, unknown>)
    }
    const sourceAssetFetchMatch = path.match(/^\/api\/sources\/([^/]+)\/assets\/fetch-url$/)
    if (sourceAssetFetchMatch && upperMethod === 'POST') {
      const sourceId = decodeURIComponent(sourceAssetFetchMatch[1])
      const payload = (body ?? {}) as { url?: string; referer?: string; allowBrowserSniff?: boolean }
      return fetchMobileRemoteMedia({
        url: String(payload.url || ''),
        scraper: this.scraper,
        db: this.db,
        sourceId,
        referer: payload.referer,
        allowBrowserSniff: payload.allowBrowserSniff ?? true,
      })
    }

    // --- Search ---
    if (path === '/api/search' && upperMethod === 'GET') {
      return this.search(query)
    }
    if (path === '/api/search/status' && upperMethod === 'GET') {
      return this.searchStatus()
    }

    // --- Review & Vocabulary ---
    if (path === '/api/review/summary' && upperMethod === 'GET') {
      return this.reviewSummary(query.get('sourceId') || undefined)
    }
    if (path === '/api/review/queue' && upperMethod === 'GET') {
      const typesRaw = query.get('types')
      const types = typesRaw
        ? (typesRaw.split(',').filter(t => t === 'cloze' || t === 'chapter' || t === 'vocab') as ReviewItemType[])
        : undefined
      const dueOnly = query.get('dueOnly') !== '0'
      const limit = Number(query.get('limit') || '100') || 100
      return this.reviewQueue({ sourceId: query.get('sourceId') || undefined, types, dueOnly, limit })
    }
    if (path === '/api/review/submit' && upperMethod === 'POST') {
      const p = body as { itemType: ReviewItemType; itemId: string; rating: ReviewRating }
      return this.submitReview(p.itemType, p.itemId, p.rating)
    }
    if (path === '/api/review/reset' && upperMethod === 'POST') {
      const p = body as { itemType: ReviewItemType; itemId: string }
      return this.resetReview(p.itemType, p.itemId)
    }
    if (path === '/api/vocabulary' && upperMethod === 'GET') {
      const masteredParam = query.get('mastered')
      return this.listVocabulary({
        query: query.get('q') || undefined,
        sourceId: query.get('sourceId') || undefined,
        mastered: masteredParam === null ? undefined : masteredParam === 'true',
        limit: Number(query.get('limit') || '200') || 200,
      })
    }
    if (path === '/api/vocabulary/status' && upperMethod === 'GET') {
      return this.vocabularyStatus(query.get('word') || '')
    }
    if (path === '/api/vocabulary' && upperMethod === 'POST') {
      return this.saveVocabulary((body ?? {}) as Record<string, unknown>)
    }
    const vocabMatch = path.match(/^\/api\/vocabulary\/([^/]+)$/)
    if (vocabMatch) {
      const id = decodeURIComponent(vocabMatch[1])
      if (upperMethod === 'PUT') return this.updateVocabulary(id, (body ?? {}) as Record<string, unknown>)
      if (upperMethod === 'DELETE') return this.deleteVocabulary(id)
    }

    // --- Trash empty ---
    if (path === '/api/trash/empty' && upperMethod === 'POST') {
      return this.emptyTrash((body as { sourceId?: string } | undefined)?.sourceId)
    }

    // --- M3 On-device Web & Video Import Engine ---
    if (path === '/api/import/probe-video' && upperMethod === 'POST') {
      const payload = (body ?? {}) as { url?: string }
      return probeVideoUrl(String(payload.url || ''), this.scraper)
    }
    if (path === '/api/import' && upperMethod === 'GET') {
      return this.importQueue.listTasks()
    }
    if (path === '/api/import' && upperMethod === 'POST') {
      const payload = (body ?? {}) as { source?: SourceConfig }
      if (!payload.source) throw new Error('缺少 source 参数')
      return this.importQueue.startImport(payload.source)
    }
    if (path === '/api/import/history' && upperMethod === 'DELETE') {
      return this.importQueue.clearHistory()
    }
    const importActionMatch = path.match(/^\/api\/import\/([^/]+)\/(confirm-login|fallback-quality|skip-page|retry|history)$/)
    if (importActionMatch) {
      const taskId = decodeURIComponent(importActionMatch[1])
      const action = importActionMatch[2]
      if (action === 'confirm-login' && upperMethod === 'POST') return this.importQueue.confirmLogin(taskId)
      if (action === 'fallback-quality' && upperMethod === 'POST') return this.importQueue.fallbackQuality(taskId)
      if (action === 'skip-page' && upperMethod === 'POST') return this.importQueue.skipPage(taskId)
      if (action === 'retry' && upperMethod === 'PUT') return this.importQueue.retryTask(taskId)
      if (action === 'history' && upperMethod === 'DELETE') return this.importQueue.clearHistory(taskId)
    }
    const importTaskMatch = path.match(/^\/api\/import\/([^/]+)$/)
    if (importTaskMatch && upperMethod === 'DELETE') {
      return this.importQueue.cancelTask(decodeURIComponent(importTaskMatch[1]))
    }

    // --- Safe read-only stubs for desktop-only endpoints (never crash or white-screen) ---
    if (upperMethod === 'GET') {
      if (path === '/api/metrics') {
        return this.importQueue.getMetrics()
      }
      if (path === '/api/diagnostics') return []
      if (path === '/api/convert/formats') return { enabled: false, sources: [], ingestTargets: [], downloadTargets: [] }
      if (path === '/api/storage/paths') {
        const dir = (path: string) => ({ path, source: 'default' as const, envVar: '', sizeBytes: 0, exists: true })
        return {
          dataDir: dir('App 私有目录（手机本地）'),
          contentDir: dir('App 私有目录/content'),
          defaultExportDir: '',
          defaultExportDirValid: false,
          defaultExportDirError: '',
          exportMode: 'browser',
          platform: 'android',
          canOpenInFinder: false,
          canOpenInFileManager: false,
          fileManagerLabel: '文件管理器',
          storageMode: 'standard',
          storageModeLabel: '手机本地模式',
          singleFileSafeMode: false,
          journalMode: 'WAL',
          suggestedExportDirs: [],
        }
      }
      if (path === '/api/storage/orphans') {
        return {
          scannedFiles: 0,
          orphanCount: 0,
          orphanBytes: 0,
          graceSeconds: 600,
          protected: { recentFiles: 0, activeSources: [], bundledDemoProtected: true, trashAndHistoryProtected: true },
          groups: [],
        }
      }
      if (path === '/api/mcp/config') {
        throw new UnsupportedFeatureError('MCP 服务仅在桌面版提供')
      }
      if (path === '/api/dictionary/status') {
        return this.dictStore.status()
      }
      if (path === '/api/dictionary/lookup') {
        return lookupOfflineDictionary(this.dictStore, query.get('q') || '')
      }
    }

    if (path === '/api/dictionary' && upperMethod === 'DELETE') {
      return this.dictStore.remove()
    }

    // --- M2–M4 write/action endpoints: gentle unsupported message ---
    if (
      path.startsWith('/api/import') ||
      path.startsWith('/api/convert') ||
      path.startsWith('/api/export') ||
      path.startsWith('/api/backup') ||
      path.startsWith('/api/mcp') ||
      path.startsWith('/api/storage') ||
      path.startsWith('/api/dictionary') ||
      path.includes('/live-preview') ||
      path.includes('/assets/upload')
    ) {
      throw new UnsupportedFeatureError('该功能将在后续版本提供')
    }

    throw new UnsupportedFeatureError('该功能将在后续版本提供')
  }

  // ==================== Sources & Groups ====================

  private async listSources(archived: boolean): Promise<SourceConfig[]> {
    const rows = await this.db.query<{
      payload: string
      archived_at: string | null
      group_id: string | null
      pinned: number
      pinned_at: string | null
    }>(
      `SELECT payload, archived_at, group_id, pinned, pinned_at
       FROM sources WHERE archived = ? ORDER BY created_at ASC`,
      [archived ? 1 : 0],
    )
    const out: SourceConfig[] = []
    for (const r of rows) {
      const base = safeJsonParse<SourceConfig | null>(r.payload, null)
      if (!base) continue
      out.push({
        ...base,
        groupId: r.group_id ?? null,
        pinned: Boolean(r.pinned),
        pinnedAt: r.pinned_at ?? null,
        ...(archived && r.archived_at ? { archivedAt: r.archived_at } : {}),
      })
    }
    return out
  }

  private async saveSource(source: SourceConfig): Promise<SourceConfig> {
    const now = utcNow()
    const normalized: SourceConfig = {
      ...source,
      updatedAt: now,
      createdAt: source.createdAt || now,
    }
    await this.db.run(
      `INSERT INTO sources(id, payload, archived, archived_at, group_id, pinned, pinned_at, created_at, updated_at)
       VALUES (?, ?, 0, NULL, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         payload = excluded.payload,
         group_id = excluded.group_id,
         pinned = excluded.pinned,
         pinned_at = excluded.pinned_at,
         updated_at = excluded.updated_at`,
      [
        normalized.id,
        JSON.stringify(normalized),
        normalized.groupId ?? null,
        normalized.pinned ? 1 : 0,
        normalized.pinnedAt ?? null,
        normalized.createdAt,
        now,
      ],
    )
    return normalized
  }

  private async archiveSource(id: string): Promise<{ archived: boolean; id: string }> {
    const now = utcNow()
    await this.db.run('UPDATE sources SET archived = 1, archived_at = ?, updated_at = ? WHERE id = ?', [now, now, id])
    return { archived: true, id }
  }

  private async restoreSource(id: string): Promise<SourceConfig> {
    const now = utcNow()
    await this.db.run('UPDATE sources SET archived = 0, archived_at = NULL, updated_at = ? WHERE id = ?', [now, id])
    const list = await this.listSources(false)
    const found = list.find(s => s.id === id)
    if (!found) throw new Error('资料源不存在')
    return found
  }

  private async purgeSource(id: string): Promise<{ id: string; freedBytes: number }> {
    await this.db.transaction(async (tx = this.db) => {
      await deleteSearchDocsBySource(tx, id)
      const noteRows = await tx.query<{ id: string }>('SELECT id FROM notes WHERE source_id = ?', [id])
      for (const n of noteRows) {
        await tx.run("DELETE FROM review_schedules WHERE item_type = 'cloze' AND item_id = ?", [n.id])
      }
      await tx.run("DELETE FROM review_schedules WHERE item_type = 'chapter' AND item_id LIKE ?", [`${id}:%`])
      await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ?', [id])
      await tx.run('DELETE FROM chapter_edits WHERE source_id = ?', [id])
      await tx.run('DELETE FROM imported_pages WHERE source_id = ?', [id])
      await tx.run('DELETE FROM app_meta WHERE key=?', ['chapter-order:' + id])
      await tx.run('DELETE FROM reading_states WHERE source_id = ?', [id])
      await tx.run('DELETE FROM notes WHERE source_id = ?', [id])
      await tx.run('DELETE FROM sources WHERE id = ?', [id])
    })
    await this.fs.deletePath(id)
    return { id, freedBytes: 0 }
  }

  private async listSourceGroups(): Promise<SourceGroup[]> {
    const rows = await this.db.query<{
      id: string
      name: string
      sort_order: number
      created_at: string
      updated_at: string
    }>('SELECT id, name, sort_order, created_at, updated_at FROM source_groups ORDER BY sort_order ASC, created_at ASC')
    return rows.map(r => ({
      id: r.id,
      name: r.name,
      sortOrder: Number(r.sort_order || 0),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }))
  }

  private async createSourceGroup(name: string): Promise<SourceGroup> {
    const now = utcNow()
    const id = `grp-${makeUuid().slice(0, 8)}`
    const countRows = await this.db.query<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM source_groups')
    const sortOrder = Number(countRows[0]?.cnt ?? 0)
    await this.db.run(
      'INSERT INTO source_groups(id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, name, sortOrder, now, now],
    )
    return { id, name, sortOrder, createdAt: now, updatedAt: now }
  }

  private async renameSourceGroup(id: string, name: string): Promise<SourceGroup> {
    const now = utcNow()
    await this.db.run('UPDATE source_groups SET name = ?, updated_at = ? WHERE id = ?', [name, now, id])
    const rows = await this.listSourceGroups()
    const found = rows.find(g => g.id === id)
    if (!found) throw new Error('分组不存在')
    return found
  }

  private async deleteSourceGroup(id: string): Promise<{ id: string; ungroupedCount: number }> {
    const res = await this.db.run('UPDATE sources SET group_id = NULL WHERE group_id = ?', [id])
    await this.db.run('DELETE FROM source_groups WHERE id = ?', [id])
    return { id, ungroupedCount: res.changes }
  }

  private async setSourcePinned(id: string, pinned: boolean): Promise<SourceConfig> {
    const now = utcNow()
    await this.db.run('UPDATE sources SET pinned = ?, pinned_at = ?, updated_at = ? WHERE id = ?', [
      pinned ? 1 : 0,
      pinned ? now : null,
      now,
      id,
    ])
    const list = await this.listSources(false)
    const found = list.find(s => s.id === id)
    if (!found) throw new Error('资料源不存在')
    return found
  }

  private async setSourceGroup(id: string, groupId: string | null): Promise<SourceConfig> {
    const now = utcNow()
    await this.db.run('UPDATE sources SET group_id = ?, updated_at = ? WHERE id = ?', [groupId, now, id])
    const list = await this.listSources(false)
    const found = list.find(s => s.id === id)
    if (!found) throw new Error('资料源不存在')
    return found
  }

  // ==================== Chapters & Reading States ====================

  private async listChapters(sourceId: string): Promise<{ pages: ContentPage[]; trash: ContentPage[] }> {
    const imported = await this.db.query<{
      id: string
      parent_id: string | null
      title: string
      slug: string
      page_type: string
      original_url: string
      local_path: string
      catalog_order: number
    }>(
      `SELECT id, parent_id, title, slug, page_type, original_url, local_path, catalog_order
       FROM imported_pages WHERE source_id = ? ORDER BY catalog_order ASC, id ASC`,
      [sourceId],
    )
    const map = new Map<string, ContentPage & { deleted?: boolean }>()
    for (let i = 0; i < imported.length; i++) {
      const r = imported[i]
      map.set(r.id, {
        id: r.id,
        sourceId,
        snapshotFolder: sourceId,
        parentId: r.parent_id ?? null,
        title: r.title,
        slug: r.slug || '',
        order: Number(r.catalog_order ?? i),
        pageType: (r.page_type === 'group' ? 'group' : 'article'),
        originalUrl: r.original_url || '',
        localPath: r.local_path || undefined,
      })
    }

    const edits = await this.db.query<{
      id: string
      title: string
      parent_id: string | null
      body: string | null
      deleted: number
      deleted_at: string | null
      revision: number
      sort_order: number | null
      explicit_parent: number
    }>(
      `SELECT id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent
       FROM chapter_edits WHERE source_id = ?`,
      [sourceId],
    )
    for (const e of edits) {
      const existing = map.get(e.id)
      const merged: ContentPage & { deleted?: boolean } = {
        id: e.id,
        sourceId,
        snapshotFolder: sourceId,
        parentId: e.parent_id ?? null,
        title: e.title,
        slug: existing?.slug || '',
        order: e.sort_order !== null && e.sort_order !== undefined ? Number(e.sort_order) : (existing?.order ?? map.size),
        pageType: existing?.pageType ?? 'article',
        originalUrl: existing?.originalUrl || '',
        localPath: existing?.localPath,
        revision: Number(e.revision || 1),
        edited: e.body !== null && e.body !== undefined,
        explicitParent: Boolean(e.explicit_parent),
        deleted: Boolean(e.deleted),
        ...(e.deleted && e.deleted_at ? { deletedAt: e.deleted_at } : {}),
      }
      map.set(e.id, merged)
    }

    const pages: ContentPage[] = []
    const trash: ContentPage[] = []
    for (const item of map.values()) {
      const { deleted, ...clean } = item
      if (deleted) {
        trash.push(clean)
      } else {
        pages.push(clean)
      }
    }
    pages.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    return { pages, trash }
  }

  private async getChapterBody(sourceId: string, pageId: string): Promise<{ body: string }> {
    const rows = await this.db.query<{ body: string | null }>(
      'SELECT body FROM chapter_edits WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    if (rows[0]?.body !== null && rows[0]?.body !== undefined) {
      return { body: rows[0].body }
    }
    const pageRows = await this.db.query<{ local_path: string }>(
      'SELECT local_path FROM imported_pages WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    const localPath = pageRows[0]?.local_path
    if (localPath) {
      const text = await this.fs.readText(`${sourceId}/${localPath}`)
      if (text !== null) return { body: text }
    }
    return { body: '' }
  }

  private async createChapter(sourceId: string, payload: Record<string, unknown>): Promise<ContentPage> {
    const id = `ch-${makeUuid().slice(0, 10)}`
    const title = String(payload.title || '未命名章节').trim() || '未命名章节'
    const parentId = typeof payload.parentId === 'string' && payload.parentId ? payload.parentId : null
    const body = typeof payload.body === 'string' ? payload.body : ''
    const { pages } = await this.listChapters(sourceId)
    const anchorId = payload.beforeId ?? payload.afterId
    const anchor = pages.find(page => page.id === anchorId)
    let sortOrder = pages.length
    if (anchor) {
      const before = !!payload.beforeId
      const siblings = pages.filter(page => (page.parentId ?? null) === parentId)
      const other = before ? siblings.filter(page => page.order < anchor.order).at(-1)
        : siblings.find(page => page.order > anchor.order)
      sortOrder = anchor.order + (other ? other.order - anchor.order : before ? -1 : 1) / 2
    }
    await this.db.run(
      `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, revision, sort_order, explicit_parent)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?, 1)`,
      [sourceId, id, title, parentId, body, sortOrder],
    )
    await this.reindexChapter(sourceId, id, title, body)
    return {
      id,
      sourceId,
      snapshotFolder: sourceId,
      parentId,
      title,
      slug: '',
      order: sortOrder,
      pageType: 'article',
      originalUrl: '',
      edited: true,
      revision: 1,
    }
  }

  private async saveChapterEdit(sourceId: string, pageId: string, payload: Record<string, unknown>): Promise<ContentPage> {
    const existing = await this.db.query<{ title: string; parent_id: string | null; body: string | null; revision: number; sort_order: number | null }>(
      'SELECT title, parent_id, body, revision, sort_order FROM chapter_edits WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    const imp = await this.db.query<{ title: string; parent_id: string | null; catalog_order: number }>(
      'SELECT title, parent_id, catalog_order FROM imported_pages WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    const title = typeof payload.title === 'string' ? payload.title.trim() : (existing[0]?.title ?? imp[0]?.title ?? '未命名章节')
    const parentId = payload.parentId !== undefined ? (payload.parentId as string | null) : (existing[0]?.parent_id ?? imp[0]?.parent_id ?? null)
    const body = typeof payload.body === 'string' ? payload.body : (existing[0]?.body ?? null)
    const revision = Number(existing[0]?.revision ?? 0) + 1
    const sortOrder = typeof payload.order === 'number' ? payload.order : (existing[0]?.sort_order ?? imp[0]?.catalog_order ?? 0)
    const guarded = typeof payload.revision === 'number'
    if (guarded && (payload.revision !== revision - 1 || (!existing.length && !imp.length))) {
      throw new Error('章节已变化，请刷新后重试')
    }
    const written = await this.db.run(
      `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, revision, sort_order, explicit_parent)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1)
       ON CONFLICT(source_id, id) DO UPDATE SET
         title = excluded.title,
         parent_id = excluded.parent_id,
         body = COALESCE(excluded.body, chapter_edits.body),
         revision = excluded.revision,
         sort_order = excluded.sort_order
       ${guarded ? 'WHERE chapter_edits.revision = ? AND chapter_edits.deleted = 0' : ''}`,
      [sourceId, pageId, title, parentId, body, revision, sortOrder, ...(guarded ? [payload.revision] : [])],
    )
    if (guarded && !written.changes) throw new Error('章节已变化，请刷新后重试')
    const effectiveBody = body !== null ? body : (await this.getChapterBody(sourceId, pageId)).body
    await this.reindexChapter(sourceId, pageId, title, effectiveBody)
    const { pages } = await this.listChapters(sourceId)
    return pages.find(p => p.id === pageId) ?? {
      id: pageId,
      sourceId,
      snapshotFolder: sourceId,
      parentId,
      title,
      slug: '',
      order: sortOrder,
      pageType: 'article',
      originalUrl: '',
      edited: body !== null,
      revision,
    }
  }

  private async deleteChapter(sourceId: string, pageId: string): Promise<{ deleted: boolean }> {
    const now = utcNow()
    const { pages } = await this.listChapters(sourceId)
    const page = pages.find(p => p.id === pageId)
    await this.db.transaction(async (tx = this.db) => {
      await tx.run(
        `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, deleted_at, revision, sort_order, explicit_parent)
         VALUES (?, ?, ?, ?, NULL, 1, ?, 1, ?, 0)
         ON CONFLICT(source_id, id) DO UPDATE SET deleted = 1, deleted_at = excluded.deleted_at`,
        [sourceId, pageId, page?.title ?? pageId, page?.parentId ?? null, now, page?.order ?? 0],
      )
      await deleteSearchDoc(tx, `chapter:${sourceId}:${pageId}`)
      await deleteSearchDoc(tx, `page_note:${sourceId}:${pageId}`)
    })
    return { deleted: true }
  }

  private async restoreChapter(sourceId: string, pageId: string): Promise<{ restored: boolean }> {
    await this.db.run('UPDATE chapter_edits SET deleted = 0, deleted_at = NULL WHERE source_id = ? AND id = ?', [sourceId, pageId])
    const { pages } = await this.listChapters(sourceId)
    const page = pages.find(p => p.id === pageId)
    if (page) {
      const { body } = await this.getChapterBody(sourceId, pageId)
      await this.reindexChapter(sourceId, pageId, page.title, body)
      const state = (await this.getReadingState(sourceId, pageId)).state
      if (state?.note && state.note.trim()) {
        await upsertSearchDoc(this.db, {
          docKey: `page_note:${sourceId}:${pageId}`,
          docType: 'page_note',
          sourceId,
          pageId,
          itemId: null,
          rawTitle: page.title,
          rawBody: state.note,
          meta: {},
          now: utcNow(),
        })
      }
    }
    return { restored: true }
  }

  private extractSourceAssetsFromHtml(sourceId: string, html: string): Set<string> {
    const assets = new Set<string>()
    if (!html) return assets
    const prefixes = [`/content/${encodeURIComponent(sourceId)}/`, `/content/${sourceId}/`]
    const re = /\b(?:src|poster)\s*=\s*(?:"([^"]+)"|'([^']+)')/gi
    let m: RegExpExecArray | null
    while ((m = re.exec(html)) !== null) {
      const raw = (m[1] ?? m[2] ?? '').split('#')[0].split('?')[0].trim()
      for (const prefix of prefixes) {
        if (raw.startsWith(prefix)) {
          const rel = raw.slice(prefix.length)
          if (rel.startsWith('assets/') && !rel.includes('..')) {
            assets.add(rel)
          }
          break
        }
      }
    }
    return assets
  }

  private async purgeChapter(sourceId: string, pageId: string): Promise<{ id: string; sourceId: string; freedBytes: number }> {
    const pageRows = await this.db.query<{ local_path: string }>(
      'SELECT local_path FROM imported_pages WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    const subRows = await this.db.query<{ rel_path: string }>(
      'SELECT rel_path FROM chapter_subtitles WHERE source_id = ? AND page_id = ?',
      [sourceId, pageId],
    )
    const noteRows = await this.db.query<{ id: string }>(
      'SELECT id FROM notes WHERE source_id = ? AND page_id = ?',
      [sourceId, pageId],
    )
    const { body: purgedHtml } = await this.getChapterBody(sourceId, pageId)
    const candidateAssets = this.extractSourceAssetsFromHtml(sourceId, purgedHtml)

    await this.db.transaction(async (tx = this.db) => {
      await deleteSearchDoc(tx, `chapter:${sourceId}:${pageId}`)
      await deleteSearchDoc(tx, `page_note:${sourceId}:${pageId}`)
      for (const n of noteRows) {
        await deleteSearchDoc(tx, `note:${n.id}`)
        await tx.run("DELETE FROM review_schedules WHERE item_type = 'cloze' AND item_id = ?", [n.id])
      }
      await tx.run("DELETE FROM review_schedules WHERE item_type = 'chapter' AND item_id = ?", [`${sourceId}:${pageId}`])
      await tx.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [sourceId, pageId])
      await tx.run('DELETE FROM chapter_edits WHERE source_id = ? AND id = ?', [sourceId, pageId])
      await tx.run('DELETE FROM imported_pages WHERE source_id = ? AND id = ?', [sourceId, pageId])
      await tx.run('DELETE FROM reading_states WHERE source_id = ? AND page_id = ?', [sourceId, pageId])
      await tx.run('DELETE FROM notes WHERE source_id = ? AND page_id = ?', [sourceId, pageId])
    })

    // Clean disk artifacts: chapter HTML, subtitle VTTs, and assets exclusively used by this chapter
    for (const p of pageRows) {
      if (p.local_path) {
        await this.fs.deletePath(`${sourceId}/${p.local_path}`).catch(() => {})
      }
    }
    for (const s of subRows) {
      if (s.rel_path) {
        await this.fs.deletePath(`${sourceId}/${s.rel_path}`).catch(() => {})
      }
    }
    if (candidateAssets.size > 0) {
      const remaining = await this.listChapters(sourceId)
      const stillReferenced = new Set<string>()
      for (const rem of [...remaining.pages, ...remaining.trash]) {
        const { body } = await this.getChapterBody(sourceId, rem.id)
        for (const rel of this.extractSourceAssetsFromHtml(sourceId, body)) {
          stillReferenced.add(rel)
        }
      }
      for (const rel of candidateAssets) {
        if (!stillReferenced.has(rel)) {
          await this.fs.deletePath(`${sourceId}/${rel}`).catch(() => {})
        }
      }
    }

    return { id: pageId, sourceId, freedBytes: 0 }
  }

  private async emptyTrash(sourceId?: string): Promise<{ purgedSources: number; purgedChapters: number; freedBytes: number; skipped: unknown[] }> {
    let purgedSources = 0
    let purgedChapters = 0
    if (!sourceId) {
      const archived = await this.listSources(true)
      for (const s of archived) {
        await this.purgeSource(s.id)
        purgedSources++
      }
    }
    const trashedChapters = sourceId
      ? await this.db.query<{ source_id: string; id: string }>('SELECT source_id, id FROM chapter_edits WHERE deleted = 1 AND source_id = ?', [sourceId])
      : await this.db.query<{ source_id: string; id: string }>('SELECT source_id, id FROM chapter_edits WHERE deleted = 1')
    for (const ch of trashedChapters) {
      await this.purgeChapter(ch.source_id, ch.id)
      purgedChapters++
    }
    return { purgedSources, purgedChapters, freedBytes: 0, skipped: [] }
  }

  private async getReadingState(sourceId: string, pageId: string): Promise<{ state: Partial<PageState> | null }> {
    const rows = await this.db.query<{
      note: string
      progress: number
      bookmarked: number
      review_flag: number
      plan_json: string
    }>(
      'SELECT note, progress, bookmarked, review_flag, plan_json FROM reading_states WHERE source_id = ? AND page_id = ?',
      [sourceId, pageId],
    )
    if (!rows.length) return { state: null }
    const row = rows[0]
    const plan = safeJsonParse<PageState['plan']>(row.plan_json, []) ?? []
    const { summary } = computePlanProgress(plan)
    return {
      state: {
        note: row.note || '',
        progress: Number(row.progress || 0),
        bookmarked: Boolean(row.bookmarked),
        review_flag: Boolean(row.review_flag),
        plan,
        planSummary: summary,
      },
    }
  }

  private async updateReadingState(
    sourceId: string,
    pageId: string,
    changes: Record<string, unknown>,
  ): Promise<{ state: Partial<PageState> }> {
    const now = utcNow()
    const current = (await this.getReadingState(sourceId, pageId)).state
    const nextNote = typeof changes.note === 'string' ? changes.note : (current?.note ?? '')
    const nextBookmarked = changes.bookmarked !== undefined ? Boolean(changes.bookmarked) : Boolean(current?.bookmarked)
    const nextReviewFlag = changes.review_flag !== undefined ? Boolean(changes.review_flag) : Boolean(current?.review_flag)
    const nextPlan = Array.isArray(changes.plan) ? (changes.plan as NonNullable<PageState['plan']>) : (current?.plan ?? [])
    const computed = computePlanProgress(nextPlan)
    const nextProgress = nextPlan.length > 0
      ? computed.progress
      : (typeof changes.progress === 'number' ? Math.max(0, Math.min(100, Math.round(changes.progress))) : (current?.progress ?? 0))

    await this.db.run(
      `INSERT INTO reading_states(source_id, page_id, note, progress, bookmarked, review_flag, plan_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source_id, page_id) DO UPDATE SET
         note = excluded.note,
         progress = excluded.progress,
         bookmarked = excluded.bookmarked,
         review_flag = excluded.review_flag,
         plan_json = excluded.plan_json,
         updated_at = excluded.updated_at`,
      [sourceId, pageId, nextNote, nextProgress, nextBookmarked ? 1 : 0, nextReviewFlag ? 1 : 0, JSON.stringify(nextPlan), now],
    )

    if (changes.review_flag !== undefined && !nextReviewFlag) {
      await this.db.run("DELETE FROM review_schedules WHERE item_type = 'chapter' AND item_id = ?", [`${sourceId}:${pageId}`])
    }

    if (changes.note !== undefined) {
      const { pages } = await this.listChapters(sourceId)
      const page = pages.find(p => p.id === pageId)
      if (nextNote.trim()) {
        await upsertSearchDoc(this.db, {
          docKey: `page_note:${sourceId}:${pageId}`,
          docType: 'page_note',
          sourceId,
          pageId,
          itemId: null,
          rawTitle: page?.title || '',
          rawBody: nextNote,
          meta: {},
          now,
        })
      } else {
        await deleteSearchDoc(this.db, `page_note:${sourceId}:${pageId}`)
      }
    }

    return {
      state: {
        note: nextNote,
        progress: nextProgress,
        bookmarked: nextBookmarked,
        review_flag: nextReviewFlag,
        plan: nextPlan,
        planSummary: computed.summary,
      },
    }
  }

  private async listSourceStates(sourceId: string): Promise<{ states: Array<Partial<PageState> & { pageId: string }> }> {
    const rows = await this.db.query<{
      page_id: string
      note: string
      progress: number
      bookmarked: number
      review_flag: number
      plan_json: string
    }>(
      'SELECT page_id, note, progress, bookmarked, review_flag, plan_json FROM reading_states WHERE source_id = ?',
      [sourceId],
    )
    return {
      states: rows.map(r => {
        const plan = safeJsonParse<PageState['plan']>(r.plan_json, []) ?? []
        const { summary } = computePlanProgress(plan)
        return {
          pageId: r.page_id,
          note: r.note || '',
          progress: Number(r.progress || 0),
          bookmarked: Boolean(r.bookmarked),
          review_flag: Boolean(r.review_flag),
          plan,
          planSummary: summary,
        }
      }),
    }
  }

  // ==================== Notes & Highlights ====================

  private mapNoteRow(r: Record<string, unknown>): SelectionNote {
    return {
      id: String(r.id),
      sourceId: String(r.source_id),
      pageId: String(r.page_id),
      pageTitle: String(r.page_title || ''),
      quote: String(r.quote || ''),
      content: String(r.content || ''),
      anchor: safeJsonParse(r.anchor_json, undefined),
      color: normalizeColor(r.color as NoteColor),
      style: normalizeStyle(r.style as NoteStyle),
      tags: normalizeTags(safeJsonParse<string[]>(r.tags_json, [])),
      cloze: Boolean(r.cloze),
      createdAt: String(r.created_at || ''),
      updatedAt: String(r.updated_at || ''),
      synced: true,
    }
  }

  private async listNotes(sourceId: string, pageId?: string): Promise<SelectionNote[]> {
    const rows = pageId
      ? await this.db.query('SELECT * FROM notes WHERE source_id = ? AND page_id = ? ORDER BY updated_at DESC', [sourceId, pageId])
      : sourceId
        ? await this.db.query('SELECT * FROM notes WHERE source_id = ? ORDER BY updated_at DESC', [sourceId])
        : await this.db.query('SELECT * FROM notes ORDER BY updated_at DESC')
    return rows.map(r => this.mapNoteRow(r))
  }

  private async upsertNote(note: Record<string, unknown>): Promise<SelectionNote> {
    const now = utcNow()
    const id = String(note.id || makeUuid())
    if (note.previousUpdate) {
      const rows = await this.db.query<{ updated_at: string }>('SELECT updated_at FROM notes WHERE id = ?', [id])
      if (rows[0]?.updated_at !== note.previousUpdate) throw new Error('批注已被修改，请重新加载后再编辑')
    }
    const sourceId = String(note.source_id ?? note.sourceId ?? '')
    const pageId = String(note.page_id ?? note.pageId ?? '')
    const pageTitle = String(note.page_title ?? note.pageTitle ?? '')
    const quote = String(note.quote ?? '')
    const content = String(note.content ?? '')
    const anchorJson = note.anchor ? JSON.stringify(note.anchor) : null
    const color = normalizeColor(note.color as NoteColor)
    const style = normalizeStyle(note.style as NoteStyle)
    const tags = normalizeTags(note.tags as string[])
    const cloze = Boolean(note.cloze)
    const createdAt = String(note.created_at ?? note.createdAt ?? now)

    await this.db.run(
      `INSERT INTO notes(id, source_id, page_id, page_title, quote, content, anchor_json, color, style, tags_json, cloze, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         page_title = excluded.page_title,
         quote = excluded.quote,
         content = excluded.content,
         anchor_json = excluded.anchor_json,
         color = excluded.color,
         style = excluded.style,
         tags_json = excluded.tags_json,
         cloze = excluded.cloze,
         updated_at = excluded.updated_at`,
      [id, sourceId, pageId, pageTitle, quote, content, anchorJson, color, style, JSON.stringify(tags), cloze ? 1 : 0, createdAt, now],
    )

    await upsertSearchDoc(this.db, {
      docKey: `note:${id}`,
      docType: 'note',
      sourceId,
      pageId,
      itemId: id,
      rawTitle: pageTitle,
      rawBody: `${quote}\n${content}`.trim(),
      meta: { noteId: id, color, style, tags, cloze, quote, hasContent: Boolean(content.trim()) },
      now,
    })

    const rows = await this.db.query('SELECT * FROM notes WHERE id = ?', [id])
    return this.mapNoteRow(rows[0])
  }

  private async updateNote(id: string, patch: Record<string, unknown>): Promise<SelectionNote> {
    const rows = await this.db.query('SELECT * FROM notes WHERE id = ?', [id])
    if (!rows.length) throw new Error('标注不存在')
    const cur = this.mapNoteRow(rows[0])
    return this.upsertNote({
      id,
      previousUpdate: patch.previousUpdate,
      source_id: cur.sourceId,
      page_id: cur.pageId,
      page_title: cur.pageTitle,
      quote: patch.quote ?? cur.quote,
      content: patch.content ?? cur.content,
      anchor: patch.anchor !== undefined ? patch.anchor : cur.anchor,
      color: patch.color ?? cur.color,
      style: patch.style ?? cur.style,
      tags: patch.tags ?? cur.tags,
      cloze: patch.cloze !== undefined ? patch.cloze : cur.cloze,
      created_at: cur.createdAt,
    })
  }

  private async deleteNote(id: string): Promise<{ deleted: boolean }> {
    await this.db.run('DELETE FROM notes WHERE id = ?', [id])
    await this.db.run("DELETE FROM review_schedules WHERE item_type = 'cloze' AND item_id = ?", [id])
    await deleteSearchDoc(this.db, `note:${id}`)
    return { deleted: true }
  }

  private async uploadSourceAsset(sourceId: string, payload: Record<string, unknown>) {
    let bytes: Uint8Array
    let filename = String(payload.filename || payload.name || '')
    let contentType = String(payload.contentType || '')
    if (payload.bytes instanceof Uint8Array) {
      bytes = payload.bytes
    } else if (typeof payload.data === 'string' && payload.data.trim()) {
      const raw = payload.data.trim()
      const comma = raw.indexOf(',')
      const header = raw.startsWith('data:') && comma > 0 ? raw.slice(5, comma) : ''
      const encoded = raw.startsWith('data:') && comma > 0 ? raw.slice(comma + 1) : raw
      if (!contentType && header) {
        contentType = header.split(';')[0].trim().toLowerCase()
      }
      const bin = atob(encoded)
      bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    } else {
      throw new Error('上传文件不能为空')
    }
    return saveLocalSourceAsset({
      db: this.db,
      fs: this.fs,
      sourceId,
      filename,
      contentType,
      bytes,
      scraper: this.scraper,
    })
  }

  private async saveSourceDiagram(sourceId: string, payload: Record<string, unknown>) {
    const rows = await this.db.query<{ id: string; archived: number }>(
      'SELECT id, archived FROM sources WHERE id = ?',
      [sourceId],
    )
    if (!rows.length || Number(rows[0].archived) === 1) {
      throw new Error('资料源不存在或已移入回收站')
    }
    const reqPayload: LocalSaveDiagramPayload = {
      xml: typeof payload.xml === 'string' ? payload.xml : '',
      svg: typeof payload.svg === 'string' ? payload.svg : undefined,
      pageSvgs: Array.isArray(payload.pageSvgs) ? payload.pageSvgs.map(String) : undefined,
      title: typeof payload.title === 'string' ? payload.title : undefined,
      diagramId: typeof payload.diagramId === 'string' ? payload.diagramId : undefined,
      pageNames: Array.isArray(payload.pageNames) ? payload.pageNames.map(String) : undefined,
      pageIds: Array.isArray(payload.pageIds) ? payload.pageIds.map(String) : undefined,
    }
    return this.atomic(r => saveLocalDiagramPair(r.fs, sourceId, reqPayload), true)
  }

  private async saveMedia(payload: { data?: string; filename?: string; contentType?: string }): Promise<{ url: string }> {
    const dataUrl = String(payload.data || '')
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
    if (!match) throw new Error('无效的媒体数据')
    const mime = (payload.contentType || match[1] || 'application/octet-stream').split(';')[0].trim().toLowerCase()
    const rawName = String(payload.filename || '')
    const dot = rawName.lastIndexOf('.')
    const nameExt = dot >= 0 ? rawName.slice(dot).toLowerCase() : ''
    const ext = MIME_TO_EXT[mime] || (nameExt && /^\.[a-z0-9]{2,5}$/.test(nameExt) ? nameExt : '.bin')
    const bin = atob(match[2])
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const rel = `_media/${makeUuid().slice(0, 12)}${ext}`
    await this.fs.writeBytes(rel, bytes)
    return { url: `/content/${rel}` }
  }

  // ==================== Subtitles ====================

  private async persistChapterHtml(sourceId: string, pageId: string, nextHtml: string): Promise<void> {
    const editRows = await this.db.query<{ id: string; body: string | null }>(
      'SELECT id, body FROM chapter_edits WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    if (editRows.length && editRows[0].body !== null && editRows[0].body !== undefined) {
      await this.db.run(
        'UPDATE chapter_edits SET body = ?, revision = revision + 1 WHERE source_id = ? AND id = ?',
        [nextHtml, sourceId, pageId],
      )
      return
    }
    const pageRows = await this.db.query<{ local_path: string }>(
      'SELECT local_path FROM imported_pages WHERE source_id = ? AND id = ?',
      [sourceId, pageId],
    )
    const localPath = pageRows[0]?.local_path
    if (localPath) {
      await this.fs.writeText(`${sourceId}/${localPath}`, nextHtml)
      return
    }
    const { pages } = await this.listChapters(sourceId)
    const page = pages.find(p => p.id === pageId)
    await this.db.run(
      `INSERT INTO chapter_edits(source_id, id, title, parent_id, body, deleted, revision, sort_order, explicit_parent)
       VALUES (?, ?, ?, ?, ?, 0, 1, ?, 0)
       ON CONFLICT(source_id, id) DO UPDATE SET body = excluded.body, revision = chapter_edits.revision + 1`,
      [sourceId, pageId, page?.title ?? pageId, page?.parentId ?? null, nextHtml, page?.order ?? 0],
    )
  }

  private async uploadSubtitle(
    sourceId: string,
    pageId: string,
    payload: { filename?: string; content?: string; label?: string; srclang?: string },
  ) {
    const now = utcNow()
    const raw = String(payload.content || '')
    const { vtt, cues } = validateSubtitleCues(raw)
    const relPath = `assets/sub-${pageId}-${makeUuid().slice(0, 6)}.vtt`
    const fullPath = `${sourceId}/${relPath}`
    const label = payload.label?.trim() || (payload.filename ? payload.filename.replace(/\.[^.]+$/, '') : '字幕') || '字幕'
    const srclang = payload.srclang?.trim() || 'zh'

    // Clean any previously uploaded subtitle files for this chapter so disk doesn't leak
    const oldRows = await this.db.query<{ rel_path: string }>(
      'SELECT rel_path FROM chapter_subtitles WHERE source_id = ? AND page_id = ?',
      [sourceId, pageId],
    )

    await this.fs.writeText(fullPath, vtt)
    try {
      await this.db.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [sourceId, pageId])
      await this.db.run(
        `INSERT INTO chapter_subtitles(source_id, page_id, rel_path, label, srclang, cues_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [sourceId, pageId, relPath, label, srclang, JSON.stringify(cues), now],
      )
      const { body } = await this.getChapterBody(sourceId, pageId)
      const contentSrc = `/content/${encodeURIComponent(sourceId)}/${relPath}`
      const updatedBody = injectTrackIntoVideoHtml(body, { src: contentSrc, srclang, label })
      if (updatedBody !== body) {
        await this.persistChapterHtml(sourceId, pageId, updatedBody)
      }
      const { pages } = await this.listChapters(sourceId)
      const page = pages.find(p => p.id === pageId)
      await this.reindexChapter(sourceId, pageId, page?.title || '', updatedBody)
      for (const old of oldRows) {
        if (old.rel_path && old.rel_path !== relPath) {
          await this.fs.deletePath(`${sourceId}/${old.rel_path}`).catch(() => {})
        }
      }
    } catch (err) {
      await this.fs.deletePath(fullPath).catch(() => {})
      throw err
    }

    return {
      track: { src: this.fs.toPublicUrl(fullPath), srclang, label, default: true, relPath },
      cues,
      cueCount: cues.length,
    }
  }

  private async deleteSubtitles(sourceId: string, pageId: string) {
    const rows = await this.db.query<{ rel_path: string }>(
      'SELECT rel_path FROM chapter_subtitles WHERE source_id = ? AND page_id = ?',
      [sourceId, pageId],
    )
    for (const r of rows) {
      await this.fs.deletePath(`${sourceId}/${r.rel_path}`).catch(() => {})
    }
    await this.db.run('DELETE FROM chapter_subtitles WHERE source_id = ? AND page_id = ?', [sourceId, pageId])
    const { body } = await this.getChapterBody(sourceId, pageId)
    const cleanedBody = removeTracksFromVideoHtml(body)
    if (cleanedBody !== body) {
      await this.persistChapterHtml(sourceId, pageId, cleanedBody)
    }
    const { pages } = await this.listChapters(sourceId)
    const page = pages.find(p => p.id === pageId)
    await this.reindexChapter(sourceId, pageId, page?.title || '', cleanedBody)
    return {
      removed: rows.length > 0 || cleanedBody !== body,
      removedTracks: rows.map(r => r.rel_path),
      cleanedAssets: rows.map(r => r.rel_path),
    }
  }

  // ==================== Full-Text Search (FTS5 + Subtitles) ====================

  private async reindexChapter(sourceId: string, pageId: string, title: string, html: string): Promise<void> {
    await indexChapter(this.db, { sourceId, pageId, title, html, now: utcNow() })
  }

  private async searchStatus(): Promise<SearchStatus> {
    const rows = await this.db.query<{ cnt: number; latest: string | null }>(
      'SELECT COUNT(*) AS cnt, MAX(updated_at) AS latest FROM search_docs',
    )
    return {
      ready: true,
      building: false,
      docCount: Number(rows[0]?.cnt ?? 0),
      indexedAt: rows[0]?.latest ?? null,
    }
  }

  private async search(query: URLSearchParams): Promise<SearchResponse> {
    const q = (query.get('q') || '').trim()
    const limit = Math.max(1, Math.min(200, Number(query.get('limit') || '50') || 50))
    const sourceIdFilter = query.get('sourceId') || undefined
    const groupIdFilter = query.get('groupId') || undefined
    const clozeOnly = query.get('clozeOnly') === '1'
    const tagFilter = query.get('tag') || undefined
    const colorFilter = query.get('color') || undefined
    const typesParam = query.get('types')
    const allowedTypes = typesParam
      ? new Set(typesParam.split(',').filter(Boolean) as SearchDocType[])
      : null

    const emptyCounts = { all: 0, chapter: 0, note: 0, page_note: 0 }
    const ftsQuery = buildFtsQuery(q)
    if (!ftsQuery) {
      return { query: q, total: 0, indexing: false, counts: emptyCounts, items: [] }
    }

    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))

    const sql = `
      SELECT d.rowid_id, d.doc_type, d.source_id, d.page_id, d.item_id,
             d.raw_title, d.raw_body, d.meta_json, bm25(search_fts, 4.0, 1.0) AS rank_score
      FROM search_fts
      JOIN search_docs d ON d.rowid_id = search_fts.rowid
      WHERE search_fts MATCH ?
        AND NOT EXISTS (
          SELECT 1 FROM chapter_edits e
          WHERE e.source_id = d.source_id AND e.id = d.page_id AND e.deleted = 1
        )
      ORDER BY rank_score ASC
      LIMIT 300
    `
    const rows = await this.db.query<{
      rowid_id: number
      doc_type: SearchDocType
      source_id: string
      page_id: string
      item_id: string | null
      raw_title: string
      raw_body: string
      meta_json: string
      rank_score: number
    }>(sql, [ftsQuery])

    const counts = { all: 0, chapter: 0, note: 0, page_note: 0 }
    const items: SearchHit[] = []
    const terms = extractQueryTerms(q).map(t => t.toLowerCase())

    for (const r of rows) {
      const src = sourceMap.get(r.source_id)
      if (!src) continue // skip archived/deleted sources
      if (sourceIdFilter && r.source_id !== sourceIdFilter) continue
      if (groupIdFilter && src.groupId !== groupIdFilter) continue
      const meta = safeJsonParse<Record<string, unknown>>(r.meta_json, {})
      if (clozeOnly && !meta.cloze) continue
      if (colorFilter && meta.color !== colorFilter) continue
      if (tagFilter) {
        const tags = Array.isArray(meta.tags) ? (meta.tags as string[]) : []
        if (!tags.includes(tagFilter)) continue
      }

      counts.all++
      counts[r.doc_type] = (counts[r.doc_type] ?? 0) + 1
      if (allowedTypes && !allowedTypes.has(r.doc_type)) continue
      if (items.length >= limit) continue

      const titleLower = (r.raw_title || '').toLowerCase()
      const bodyLower = (r.raw_body || '').toLowerCase()
      const inTitle = terms.some(t => titleLower.includes(t))
      const inBody = terms.some(t => bodyLower.includes(t))
      const matchedIn: SearchHit['matchedIn'] = inTitle && inBody ? 'title+body' : inTitle ? 'title' : 'body'

      let snippetText = r.raw_body
      let videoTimestamp: number | null = null
      let videoTimestampText: string | null = null

      if (r.doc_type === 'chapter') {
        const subRows = await this.db.query<{ cues_json: string }>(
          'SELECT cues_json FROM chapter_subtitles WHERE source_id = ? AND page_id = ?',
          [r.source_id, r.page_id],
        )
        for (const sr of subRows) {
          const cues = safeJsonParse<SubtitleCue[]>(sr.cues_json, [])
          const matchedCue = cues.find(c => terms.some(t => c.text.toLowerCase().includes(t)))
          if (matchedCue) {
            videoTimestamp = matchedCue.start
            videoTimestampText = formatDisplayTimestamp(matchedCue.start)
            snippetText = `[${videoTimestampText}] ${matchedCue.text}`
            break
          }
        }
      }

      const { snippet, highlights } = buildSnippet(snippetText, q)
      items.push({
        docType: r.doc_type,
        sourceId: r.source_id,
        sourceName: src.name,
        groupId: src.groupId ?? null,
        pageId: r.page_id,
        parentId: null,
        itemId: r.item_id,
        title: r.raw_title,
        snippet,
        highlights,
        score: -Number(r.rank_score || 0),
        matchedIn,
        videoTimestamp,
        videoTimestampText,
        meta,
      })
    }

    return { query: q, total: items.length, indexing: false, counts, items }
  }

  // ==================== Vocabulary & SM-2 Review ====================

  private async getScheduleMap(): Promise<Map<string, ReviewSchedule>> {
    const rows = await this.db.query<{
      item_type: string
      item_id: string
      interval_days: number
      ease_factor: number
      reps: number
      lapses: number
      due_at: string
      last_reviewed_at: string | null
      last_rating: ReviewRating | null
    }>('SELECT * FROM review_schedules')
    const map = new Map<string, ReviewSchedule>()
    for (const r of rows) {
      map.set(`${r.item_type}:${r.item_id}`, {
        intervalDays: Number(r.interval_days || 0),
        easeFactor: Number(r.ease_factor || 2.5),
        reps: Number(r.reps || 0),
        lapses: Number(r.lapses || 0),
        dueAt: r.due_at,
        lastReviewedAt: r.last_reviewed_at,
        lastRating: r.last_rating,
      })
    }
    return map
  }

  private async buildAllReviewItems(sourceId?: string): Promise<ReviewQueueItem[]> {
    const nowIso = utcNow()
    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))
    const schedules = await this.getScheduleMap()
    const items: ReviewQueueItem[] = []

    // 1. Cloze notes
    const clozeRows = await this.db.query(`
      SELECT n.* FROM notes n
      WHERE n.cloze = 1 AND NOT EXISTS (
        SELECT 1 FROM chapter_edits e
        WHERE e.source_id = n.source_id AND e.id = n.page_id AND e.deleted = 1
      ) ${sourceId ? 'AND n.source_id = ?' : ''}
    `, sourceId ? [sourceId] : [])
    for (const r of clozeRows) {
      const n = this.mapNoteRow(r)
      const src = sourceMap.get(n.sourceId)
      if (!src) continue
      const schedule = schedules.get(`cloze:${n.id}`) ?? defaultSchedule(n.createdAt || nowIso)
      items.push({
        itemType: 'cloze',
        itemId: n.id,
        sourceId: n.sourceId,
        sourceName: src.name,
        pageId: n.pageId,
        pageTitle: n.pageTitle,
        canJump: true,
        isDue: schedule.dueAt <= nowIso,
        dueAt: schedule.dueAt,
        schedule,
        updatedAt: n.updatedAt,
        quote: n.quote,
        content: n.content,
        anchor: n.anchor ?? null,
        color: n.color,
        style: n.style,
        tags: n.tags,
      })
    }

    // 2. Flagged chapters
    const flagRows = sourceId
      ? await this.db.query<{ source_id: string; page_id: string; note: string; progress: number; bookmarked: number; updated_at: string }>(
          'SELECT source_id, page_id, note, progress, bookmarked, updated_at FROM reading_states WHERE review_flag = 1 AND source_id = ?',
          [sourceId],
        )
      : await this.db.query<{ source_id: string; page_id: string; note: string; progress: number; bookmarked: number; updated_at: string }>(
          'SELECT source_id, page_id, note, progress, bookmarked, updated_at FROM reading_states WHERE review_flag = 1',
        )
    for (const r of flagRows) {
      const src = sourceMap.get(r.source_id)
      if (!src) continue
      const { pages } = await this.listChapters(r.source_id)
      const page = pages.find(p => p.id === r.page_id)
      if (!page) continue
      const itemId = `${r.source_id}:${r.page_id}`
      const schedule = schedules.get(`chapter:${itemId}`) ?? defaultSchedule(r.updated_at || nowIso)
      items.push({
        itemType: 'chapter',
        itemId,
        sourceId: r.source_id,
        sourceName: src.name,
        pageId: r.page_id,
        pageTitle: page.title,
        canJump: true,
        isDue: schedule.dueAt <= nowIso,
        dueAt: schedule.dueAt,
        schedule,
        updatedAt: r.updated_at || nowIso,
        note: r.note || '',
        notePreview: (r.note || '').slice(0, 140),
        progress: Number(r.progress || 0),
        bookmarked: Boolean(r.bookmarked),
      })
    }

    // 3. Vocabulary (unmastered)
    const vocabRows = sourceId
      ? await this.db.query('SELECT * FROM vocabulary WHERE mastered = 0 AND source_id = ?', [sourceId])
      : await this.db.query('SELECT * FROM vocabulary WHERE mastered = 0')
    for (const r of vocabRows) {
      const v = this.mapVocabRow(r, sourceMap, schedules, nowIso)
      items.push({
        itemType: 'vocab',
        itemId: v.id,
        sourceId: v.sourceId,
        sourceName: v.sourceName,
        pageId: v.pageId,
        pageTitle: v.pageTitle,
        canJump: v.canJump,
        isDue: v.isDue,
        dueAt: v.dueAt,
        schedule: v.schedule,
        updatedAt: v.updatedAt,
        word: v.word,
        phonetic: v.phonetic,
        meanings: v.meanings,
        lemma: v.lemma,
        lemmaHint: v.lemmaHint,
        contextSnippet: v.contextSnippet,
        lookupCount: v.lookupCount,
        note: v.note,
      })
    }

    items.sort((a, b) => a.dueAt.localeCompare(b.dueAt))
    return items
  }

  private summarizeReview(items: ReviewQueueItem[]): ReviewSummary {
    const summary: ReviewSummary = {
      dueTotal: 0,
      dueCloze: 0,
      dueChapter: 0,
      dueVocab: 0,
      totalCloze: 0,
      totalChapter: 0,
      totalVocab: 0,
    }
    for (const it of items) {
      if (it.itemType === 'cloze') {
        summary.totalCloze++
        if (it.isDue) { summary.dueCloze++; summary.dueTotal++ }
      } else if (it.itemType === 'chapter') {
        summary.totalChapter++
        if (it.isDue) { summary.dueChapter++; summary.dueTotal++ }
      } else if (it.itemType === 'vocab') {
        summary.totalVocab++
        if (it.isDue) { summary.dueVocab++; summary.dueTotal++ }
      }
    }
    return summary
  }

  private async reviewSummary(sourceId?: string): Promise<ReviewSummary> {
    return this.summarizeReview(await this.buildAllReviewItems(sourceId))
  }

  private async reviewQueue(options: { sourceId?: string; types?: ReviewItemType[]; dueOnly?: boolean; limit?: number }) {
    const all = await this.buildAllReviewItems(options.sourceId)
    const summary = this.summarizeReview(all)
    let filtered = all
    if (options.types?.length) {
      const set = new Set(options.types)
      filtered = filtered.filter(i => set.has(i.itemType))
    }
    if (options.dueOnly !== false) {
      filtered = filtered.filter(i => i.isDue)
    }
    const limited = filtered.slice(0, options.limit ?? 100)
    return { summary, count: limited.length, totalMatched: filtered.length, items: limited }
  }

  private async submitReview(itemType: ReviewItemType, itemId: string, rating: ReviewRating) {
    const existing = await this.db.query<{
      interval_days: number
      ease_factor: number
      reps: number
      lapses: number
      due_at: string
      last_reviewed_at: string | null
      last_rating: ReviewRating | null
    }>('SELECT * FROM review_schedules WHERE item_type = ? AND item_id = ?', [itemType, itemId])
    const current = existing[0]
      ? {
          intervalDays: Number(existing[0].interval_days),
          easeFactor: Number(existing[0].ease_factor),
          reps: Number(existing[0].reps),
          lapses: Number(existing[0].lapses),
        }
      : null
    const next = computeNextSchedule(current, rating)
    await this.db.run(
      `INSERT OR REPLACE INTO review_schedules(item_type, item_id, interval_days, ease_factor, reps, lapses, due_at, last_reviewed_at, last_rating, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemType, itemId, next.intervalDays, next.easeFactor, next.reps, next.lapses, next.dueAt, next.lastReviewedAt, next.lastRating, next.updatedAt],
    )
    return { itemType, itemId, rating, schedule: next }
  }

  private async resetReview(itemType: ReviewItemType, itemId: string) {
    await this.db.run('DELETE FROM review_schedules WHERE item_type = ? AND item_id = ?', [itemType, itemId])
    return { reset: true, itemType, itemId }
  }

  private mapVocabRow(
    r: Record<string, unknown>,
    sourceMap: Map<string, SourceConfig>,
    schedules: Map<string, ReviewSchedule>,
    nowIso: string,
  ): VocabItem {
    const id = String(r.id)
    const sourceId = r.source_id ? String(r.source_id) : null
    const pageId = r.page_id ? String(r.page_id) : null
    const src = sourceId ? sourceMap.get(sourceId) : undefined
    const schedule = schedules.get(`vocab:${id}`) ?? defaultSchedule(String(r.created_at || nowIso))
    return {
      id,
      word: String(r.word),
      wordLower: String(r.word_lower),
      phonetic: String(r.phonetic || ''),
      meanings: safeJsonParse(r.meanings_json, []),
      tags: safeJsonParse(r.tags_json, []),
      lemma: r.lemma ? String(r.lemma) : null,
      lemmaHint: r.lemma_hint ? String(r.lemma_hint) : null,
      sourceId,
      sourceName: src?.name || '',
      pageId,
      pageTitle: String(r.page_title || ''),
      contextSnippet: String(r.context_snippet || ''),
      note: String(r.note || ''),
      lookupCount: Number(r.lookup_count || 1),
      mastered: Boolean(r.mastered),
      canJump: Boolean(src && pageId),
      isDue: !r.mastered && schedule.dueAt <= nowIso,
      dueAt: schedule.dueAt,
      schedule,
      createdAt: String(r.created_at || ''),
      updatedAt: String(r.updated_at || ''),
    }
  }

  private async listVocabulary(options: { query?: string; sourceId?: string; mastered?: boolean; limit?: number }) {
    const nowIso = utcNow()
    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))
    const schedules = await this.getScheduleMap()
    const allRows = await this.db.query('SELECT * FROM vocabulary ORDER BY updated_at DESC')
    const allItems = allRows.map(r => this.mapVocabRow(r, sourceMap, schedules, nowIso))

    const masteredCount = allItems.filter(i => i.mastered).length
    const learningCount = allItems.length - masteredCount

    let filtered = allItems
    if (options.sourceId) filtered = filtered.filter(i => i.sourceId === options.sourceId)
    if (options.mastered !== undefined) filtered = filtered.filter(i => i.mastered === options.mastered)
    if (options.query) {
      const q = options.query.toLowerCase()
      filtered = filtered.filter(
        i =>
          i.wordLower.includes(q) ||
          i.note.toLowerCase().includes(q) ||
          i.meanings.some(m => m.text.toLowerCase().includes(q)),
      )
    }
    const items = filtered.slice(0, options.limit ?? 200)
    return { count: items.length, total: allItems.length, matched: filtered.length, masteredCount, learningCount, items }
  }

  private async vocabularyStatus(word: string): Promise<{ saved: boolean; item: VocabItem | null }> {
    const cleaned = word.trim().toLowerCase()
    if (!cleaned) return { saved: false, item: null }
    const rows = await this.db.query('SELECT * FROM vocabulary WHERE word_lower = ?', [cleaned])
    if (!rows.length) return { saved: false, item: null }
    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))
    const schedules = await this.getScheduleMap()
    return { saved: true, item: this.mapVocabRow(rows[0], sourceMap, schedules, utcNow()) }
  }

  private async saveVocabulary(payload: Record<string, unknown>): Promise<{ created: boolean; item: VocabItem }> {
    const now = utcNow()
    const word = String(payload.word || '').trim()
    if (!word) throw new Error('请输入有效的单词或短语')
    const wordLower = word.toLowerCase()
    const existing = await this.db.query('SELECT * FROM vocabulary WHERE word_lower = ?', [wordLower])
    let id: string
    let created = false
    if (existing.length) {
      id = String(existing[0].id)
      await this.db.run(
        `UPDATE vocabulary
         SET phonetic = COALESCE(NULLIF(?, ''), phonetic),
             meanings_json = CASE WHEN ? != '[]' THEN ? ELSE meanings_json END,
             context_snippet = COALESCE(NULLIF(?, ''), context_snippet),
             note = COALESCE(NULLIF(?, ''), note),
             lookup_count = lookup_count + 1,
             updated_at = ?
         WHERE id = ?`,
        [
          String(payload.phonetic || ''),
          JSON.stringify(payload.meanings || []),
          JSON.stringify(payload.meanings || []),
          String(payload.contextSnippet || ''),
          String(payload.note || ''),
          now,
          id,
        ],
      )
    } else {
      created = true
      id = `voc-${makeUuid().slice(0, 10)}`
      await this.db.run(
        `INSERT INTO vocabulary(id, word, word_lower, phonetic, meanings_json, tags_json, lemma, lemma_hint, source_id, page_id, page_title, context_snippet, note, lookup_count, mastered, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          id,
          word,
          wordLower,
          String(payload.phonetic || ''),
          JSON.stringify(payload.meanings || []),
          JSON.stringify(payload.tags || []),
          payload.lemma ? String(payload.lemma) : null,
          payload.lemmaHint ? String(payload.lemmaHint) : null,
          payload.sourceId ? String(payload.sourceId) : null,
          payload.pageId ? String(payload.pageId) : null,
          String(payload.pageTitle || ''),
          String(payload.contextSnippet || ''),
          String(payload.note || ''),
          payload.mastered ? 1 : 0,
          now,
          now,
        ],
      )
    }
    const rows = await this.db.query('SELECT * FROM vocabulary WHERE id = ?', [id])
    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))
    const schedules = await this.getScheduleMap()
    return { created, item: this.mapVocabRow(rows[0], sourceMap, schedules, now) }
  }

  private async updateVocabulary(id: string, patch: Record<string, unknown>): Promise<{ item: VocabItem }> {
    const now = utcNow()
    const rows = await this.db.query('SELECT * FROM vocabulary WHERE id = ?', [id])
    if (!rows.length) throw new Error('生词不存在')
    const cur = rows[0]
    const mastered = patch.mastered !== undefined ? (patch.mastered ? 1 : 0) : Number(cur.mastered || 0)
    const note = patch.note !== undefined ? String(patch.note) : String(cur.note || '')
    const contextSnippet = patch.contextSnippet !== undefined ? String(patch.contextSnippet) : String(cur.context_snippet || '')
    await this.db.run(
      'UPDATE vocabulary SET mastered = ?, note = ?, context_snippet = ?, updated_at = ? WHERE id = ?',
      [mastered, note, contextSnippet, now, id],
    )
    const updated = await this.db.query('SELECT * FROM vocabulary WHERE id = ?', [id])
    const sources = await this.listSources(false)
    const sourceMap = new Map(sources.map(s => [s.id, s]))
    const schedules = await this.getScheduleMap()
    return { item: this.mapVocabRow(updated[0], sourceMap, schedules, now) }
  }

  private async deleteVocabulary(id: string): Promise<{ deleted: boolean; id: string; word: string }> {
    const rows = await this.db.query<{ word: string }>('SELECT word FROM vocabulary WHERE id = ?', [id])
    await this.db.run('DELETE FROM vocabulary WHERE id = ?', [id])
    await this.db.run("DELETE FROM review_schedules WHERE item_type = 'vocab' AND item_id = ?", [id])
    return { deleted: true, id, word: rows[0]?.word || '' }
  }
}
