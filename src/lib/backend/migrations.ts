import type { SqlExecutor } from './types'

export interface Migration {
  version: number
  name: string
  statements: string[]
}

/**
 * Ordered, idempotent schema migrations for the on-device SQLite database.
 * Adding future migrations (v2, v3, ...) guarantees zero data loss across APK upgrades.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_m1_schema_and_fts5',
    statements: [
      `CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS source_groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        archived_at TEXT,
        group_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        pinned_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_sources_group ON sources(group_id)`,
      `CREATE TABLE IF NOT EXISTS imported_pages (
        source_id TEXT NOT NULL,
        id TEXT NOT NULL,
        parent_id TEXT,
        title TEXT NOT NULL,
        slug TEXT NOT NULL DEFAULT '',
        page_type TEXT NOT NULL DEFAULT 'article',
        original_url TEXT NOT NULL DEFAULT '',
        local_path TEXT NOT NULL DEFAULT '',
        catalog_order REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_id, id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_imported_pages_source ON imported_pages(source_id)`,
      `CREATE TABLE IF NOT EXISTS chapter_edits (
        source_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        parent_id TEXT,
        body TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        sort_order REAL,
        explicit_parent INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (source_id, id)
      )`,
      `CREATE TABLE IF NOT EXISTS reading_states (
        source_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        progress INTEGER NOT NULL DEFAULT 0,
        bookmarked INTEGER NOT NULL DEFAULT 0,
        review_flag INTEGER NOT NULL DEFAULT 0,
        plan_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (source_id, page_id)
      )`,
      `CREATE TABLE IF NOT EXISTS notes (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        page_title TEXT NOT NULL DEFAULT '',
        quote TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL DEFAULT '',
        anchor_json TEXT,
        color TEXT NOT NULL DEFAULT 'amber',
        style TEXT NOT NULL DEFAULT 'highlight',
        tags_json TEXT NOT NULL DEFAULT '[]',
        cloze INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_notes_page ON notes(source_id, page_id)`,
      `CREATE INDEX IF NOT EXISTS idx_notes_source ON notes(source_id)`,
      `CREATE TABLE IF NOT EXISTS vocabulary (
        id TEXT PRIMARY KEY,
        word TEXT NOT NULL,
        word_lower TEXT NOT NULL UNIQUE,
        phonetic TEXT NOT NULL DEFAULT '',
        meanings_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        lemma TEXT,
        lemma_hint TEXT,
        source_id TEXT,
        page_id TEXT,
        page_title TEXT NOT NULL DEFAULT '',
        context_snippet TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        lookup_count INTEGER NOT NULL DEFAULT 1,
        mastered INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_vocabulary_word_lower ON vocabulary(word_lower)`,
      `CREATE TABLE IF NOT EXISTS review_schedules (
        item_type TEXT NOT NULL,
        item_id TEXT NOT NULL,
        interval_days REAL NOT NULL DEFAULT 0,
        ease_factor REAL NOT NULL DEFAULT 2.5,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        due_at TEXT NOT NULL,
        last_reviewed_at TEXT,
        last_rating TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (item_type, item_id)
      )`,
      `CREATE TABLE IF NOT EXISTS chapter_subtitles (
        source_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '字幕',
        srclang TEXT NOT NULL DEFAULT 'zh',
        cues_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (source_id, page_id, rel_path)
      )`,
      `CREATE TABLE IF NOT EXISTS search_docs (
        rowid_id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_key TEXT NOT NULL UNIQUE,
        doc_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        item_id TEXT,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        raw_title TEXT NOT NULL DEFAULT '',
        raw_body TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_search_docs_source ON search_docs(source_id, doc_type)`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        title,
        body,
        tokenize='unicode61 tokenchars ''+_#'''
      )`,
    ],
  },
  {
    version: 2,
    name: 'chapter_edit_history',
    statements: [
      `CREATE TABLE IF NOT EXISTS chapter_edit_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        origin TEXT NOT NULL DEFAULT 'manual',
        revision INTEGER NOT NULL DEFAULT 1,
        char_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_chapter_history_lookup ON chapter_edit_history(source_id, page_id, id DESC)`,
    ],
  },
  {
    version: 3,
    name: 'media_metadata_table',
    statements: [
      `CREATE TABLE IF NOT EXISTS media (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        local_path TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        checksum TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 4,
    name: 'review_schedules_source_id',
    statements: [
      `ALTER TABLE review_schedules ADD COLUMN source_id TEXT NOT NULL DEFAULT ''`,
      `UPDATE review_schedules
       SET source_id = substr(item_id, 1, instr(item_id, ':') - 1)
       WHERE item_type = 'chapter' AND source_id = '' AND instr(item_id, ':') > 1`,
      `UPDATE review_schedules
       SET source_id = COALESCE((SELECT source_id FROM notes WHERE notes.id = review_schedules.item_id), '')
       WHERE item_type = 'cloze' AND source_id = ''`,
      `UPDATE review_schedules
       SET source_id = COALESCE((SELECT source_id FROM vocabulary WHERE vocabulary.id = review_schedules.item_id), '')
       WHERE item_type = 'vocab' AND source_id = ''`,
      `CREATE INDEX IF NOT EXISTS idx_review_schedules_source ON review_schedules(source_id)`,
    ],
  },
]

export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export interface MigrationResult {
  previousVersion: number
  currentVersion: number
  appliedVersions: number[]
  fts5Available: boolean
}

export async function verifyFts5Support(db: SqlExecutor): Promise<boolean> {
  try {
    await db.execute(
      `CREATE VIRTUAL TABLE IF NOT EXISTS _fts5_probe USING fts5(content);
       DROP TABLE IF EXISTS _fts5_probe;`,
    )
    return true
  } catch {
    return false
  }
}

export async function runMigrations(
  db: SqlExecutor,
  migrations: Migration[] = MIGRATIONS,
): Promise<MigrationResult> {
  await db.execute(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`)

  const fts5Available = await verifyFts5Support(db)
  if (!fts5Available) {
    throw new Error('SQLite FTS5 extension is not available in this runtime')
  }

  const rows = await db.query<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version ASC')
  const appliedSet = new Set(rows.map(r => Number(r.version)))
  const previousVersion = rows.length ? Number(rows[rows.length - 1].version) : 0
  const appliedVersions: number[] = []

  if (rows.some(row => !migrations.some(m => m.version === Number(row.version)))) {
    throw new Error('资料库版本不兼容，请使用对应版本的应用')
  }
  const sorted = [...migrations].sort((a, b) => a.version - b.version)
  for (const migration of sorted) {
    if (appliedSet.has(migration.version)) continue
    await db.transaction(async (tx = db) => {
      for (const stmt of migration.statements) {
        const addColMatch = stmt.match(/^\s*ALTER\s+TABLE\s+([a-zA-Z0-9_]+)\s+ADD\s+COLUMN\s+([a-zA-Z0-9_]+)\b/i)
        if (addColMatch) {
          const tableName = addColMatch[1]
          const colName = addColMatch[2].toLowerCase()
          const cols = await tx.query<{ name: string }>(`PRAGMA table_info(${tableName})`)
          if (cols.some(c => String(c.name || '').toLowerCase() === colName)) {
            continue
          }
        }
        await tx.execute(stmt)
      }
      await tx.run(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
        [migration.version, migration.name, new Date().toISOString()],
      )
      await tx.execute(`PRAGMA user_version = ${migration.version}`)
    })
    appliedVersions.push(migration.version)
  }

  const currentVersion = sorted.length ? sorted[sorted.length - 1].version : previousVersion
  return { previousVersion, currentVersion, appliedVersions, fts5Available }
}
