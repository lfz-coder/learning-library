import sqlite3


# URLs can occur in multiple independent learning modules.
CONTENT_TABLES = {
    "imported_pages": """
        id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        parent_id TEXT,
        title TEXT NOT NULL,
        slug TEXT NOT NULL,
        page_type TEXT NOT NULL,
        original_url TEXT NOT NULL,
        local_path TEXT NOT NULL,
        checksum TEXT,
        status TEXT NOT NULL,
        error TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        snapshot_version INTEGER NOT NULL DEFAULT 0,
        catalog_order INTEGER,
        asset_refs TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(source_id,id)""",
    "page_versions": """
        id TEXT NOT NULL,
        page_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        local_path TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        change_type TEXT NOT NULL,
        PRIMARY KEY(source_id,id)""",
    "imported_assets": """
        id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        source_id TEXT NOT NULL,
        original_url TEXT NOT NULL,
        local_path TEXT NOT NULL,
        content_type TEXT,
        size INTEGER NOT NULL DEFAULT 0,
        checksum TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(source_id,id)""",
}


def initialize_content_tables(conn: sqlite3.Connection) -> None:
    # A savepoint also makes DDL atomic when called on a legacy database.
    conn.execute("SAVEPOINT content_schema")
    try:
        for table, definition in CONTENT_TABLES.items():
            conn.execute(f"CREATE TABLE IF NOT EXISTS {table} ({definition})")
            columns = conn.execute(f"PRAGMA table_info({table})").fetchall()
            if any(row["name"] == "source_id" and row["pk"] for row in columns):
                continue
            names = ", ".join(row["name"] for row in columns)
            conn.execute(f"ALTER TABLE {table} RENAME TO {table}_legacy")
            conn.execute(f"CREATE TABLE {table} ({definition})")
            conn.execute(f"INSERT INTO {table} ({names}) SELECT {names} FROM {table}_legacy")
            conn.execute(f"DROP TABLE {table}_legacy")
        page_columns = {row["name"] for row in conn.execute("PRAGMA table_info(imported_pages)")}
        if "snapshot_version" not in page_columns:
            conn.execute("ALTER TABLE imported_pages ADD COLUMN snapshot_version INTEGER NOT NULL DEFAULT 0")
        if "catalog_order" not in page_columns:
            conn.execute("ALTER TABLE imported_pages ADD COLUMN catalog_order INTEGER")
        if "asset_refs" not in page_columns:
            conn.execute("ALTER TABLE imported_pages ADD COLUMN asset_refs TEXT")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_page_versions_page ON page_versions(page_id, version)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_pages_source ON imported_pages(source_id)")
        conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_source_url ON imported_assets(source_id, original_url)")
    except Exception:
        conn.execute("ROLLBACK TO content_schema")
        raise
    finally:
        conn.execute("RELEASE content_schema")
