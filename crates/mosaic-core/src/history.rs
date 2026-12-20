//! File history: every change made through Mosaic (app, CLI, MCP agents) keeps a version of the file,
//! so a bad edit — by a person or an agent — can be looked at and undone. Stored per vault in
//! `history.db` under Application Support (`vaults/<vault id>/`, never the vault), shared by the app
//! and the CLI through SQLite's WAL mode.

use crate::error::{Error, Result};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::path::{Path, PathBuf};

/// Versions kept per file (the newest are kept). Files that were at the same path count apart.
const KEEP_PER_FILE: i64 = 50;
/// Versions older than this are dropped, except each file's newest one.
const KEEP_DAYS: i64 = 60;
/// The app's autosaves to one file within this window become a single version.
const COALESCE_MS: i64 = 10 * 60 * 1000;
/// How long the history waits for a database another process holds.
const BUSY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
/// How often `prune` runs.
const PRUNE_EVERY_MS: i64 = 24 * 3600 * 1000;
/// A proposal's content may be at most this large (a review folder isn't a place for huge files).
pub const MAX_PROPOSAL_BYTES: usize = 64 * 1024 * 1024;
/// Text files above this size get no history.
pub const MAX_BYTES: usize = 2 * 1024 * 1024;
/// How long the bytes of a binary file Mosaic moved to the Trash are kept to undo that (a deleted
/// note's text follows the versions' own retention).
const KEEP_DELETED_BYTES_DAYS: i64 = 7;

/// Who made a change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The Mosaic app (a person).
    App,
    /// The `mosaic` command line.
    Cli,
    /// An AI agent over MCP.
    Agent,
    /// Another program (an editor, Obsidian, git…), noticed by the app's file watcher.
    External,
}

impl Source {
    pub(crate) fn parse(s: &str) -> Source {
        match s {
            "app" => Source::App,
            "cli" => Source::Cli,
            "external" => Source::External,
            _ => Source::Agent,
        }
    }

    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Source::App => "app",
            Source::Cli => "cli",
            Source::Agent => "agent",
            Source::External => "external",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    /// The file as it was before Mosaic first changed it (or after another program did).
    Before,
    Created,
    Edited,
    Deleted,
    Renamed,
    Restored,
}

impl Action {
    fn as_str(self) -> &'static str {
        match self {
            Action::Before => "before",
            Action::Created => "created",
            Action::Edited => "edited",
            Action::Deleted => "deleted",
            Action::Renamed => "renamed",
            Action::Restored => "restored",
        }
    }
}

/// A move whose link rewrites didn't all finish (some failed, or Mosaic stopped half-way). Its
/// links can be fixed later by running the rewrite again (`crate::api::FileService::fix_links`).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct UnfinishedRename {
    pub id: i64,
    pub from: String,
    pub to: String,
    /// Milliseconds since the Unix epoch.
    pub started: i64,
    /// Notes (by their path before the move) whose links pointed at the moved files.
    #[serde(skip)]
    pub sources: Vec<String>,
    /// The move itself happened (older histories didn't record it and say false).
    #[serde(skip)]
    pub moved: bool,
}

/// One version of a file (its content is fetched separately with [`History::content`]).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Version {
    pub id: i64,
    pub path: String,
    /// Milliseconds since the Unix epoch.
    pub time: i64,
    pub source: String,
    /// The agent or client name (e.g. "claude-code"), when known.
    pub actor: Option<String>,
    pub action: String,
    /// Content hash (empty for renames).
    pub hash: String,
    pub size: i64,
    /// For renames: where the file came from.
    pub from_path: Option<String>,
    /// The workflow run whose agent made the change (`tessera::RUN_ENV`), if one did. Tessera
    /// continues that run's workflow chain from a note it created, however it created it.
    #[serde(skip)]
    pub run: Option<u64>,
    /// The operation the change is part of, when it was one of several made together (a tag
    /// renamed across the vault): `FileService::undo_operation` undoes them as one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<Operation>,
}

/// Several changes made together, undone together (see `Version::operation`).
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Operation {
    pub id: i64,
    /// What it did, for a list of changes: "Renamed #old to #new".
    pub summary: String,
    /// How many changes it made (the activity log lists it once, by its newest).
    pub changes: usize,
}

thread_local! {
    /// The operation whose changes this thread is recording (see `within_operation`).
    static OPERATION: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
}

/// The operation this thread is recording into, if any (see `within_operation`).
pub(crate) fn current_operation() -> Option<i64> {
    OPERATION.with(|op| op.get())
}

/// Runs `work`; every version this thread records meanwhile belongs to operation `id`. Per
/// thread, so a save made by another request at the same moment stays out of it.
pub(crate) fn within_operation<T>(id: i64, work: impl FnOnce() -> T) -> T {
    struct Reset(Option<i64>);
    impl Drop for Reset {
        fn drop(&mut self) {
            OPERATION.with(|op| op.set(self.0));
        }
    }
    let _reset = Reset(OPERATION.with(|op| op.replace(Some(id))));
    work()
}

pub struct History {
    pub(crate) conn: Connection,
    /// The workflow run changing files through this history, stamped on every version it records.
    pub(crate) run: Option<u64>,
    /// Where a damaged history file was moved when this one was started in its place.
    pub(crate) set_aside: Option<PathBuf>,
}

fn sql_err(e: rusqlite::Error) -> Error {
    Error::Io {
        path: "history".into(),
        source: std::io::Error::other(e.to_string()),
    }
}

/// A `since` for `activity_since`, in milliseconds since the Unix epoch: a local date like
/// `2026-10-04` (its first moment here), or an RFC 3339 time like `2026-10-04T09:00:00+02:00`.
pub fn parse_since(since: &str) -> Result<i64> {
    parse_since_in(since, &chrono::Local)
}

/// `parse_since`, with a date's first moment taken in `zone`.
pub fn parse_since_in<Tz: chrono::TimeZone>(since: &str, zone: &Tz) -> Result<i64> {
    let since = since.trim();
    if let Ok(time) = chrono::DateTime::parse_from_rfc3339(since) {
        return Ok(time.timestamp_millis());
    }
    let day = chrono::NaiveDate::parse_from_str(since, "%Y-%m-%d").map_err(|_| {
        Error::Invalid(format!(
            "{since:?} isn't a date like 2026-10-04 or a time like 2026-10-04T09:00:00+02:00"
        ))
    })?;
    // The day's first moment that exists there: a clock change can skip midnight.
    (0..24)
        .filter_map(|hour| day.and_hms_opt(hour, 0, 0))
        .find_map(|t| zone.from_local_datetime(&t).earliest())
        .map(|t| t.timestamp_millis())
        .ok_or_else(|| Error::Invalid(format!("{since:?} has no start in this time zone")))
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Where versions 0.19 and older kept the history: beside the search index in Caches, keyed by
/// the vault's path. Only read, to migrate it.
fn legacy_db_path(cache: &Path, vault_root: &Path) -> PathBuf {
    let hash = crate::vault::hash_bytes(vault_root.to_string_lossy().as_bytes());
    cache.join(&hash[..16]).join("history.db")
}

/// Copies an old history into `db`, once: the old file is kept, marked as migrated.
fn migrate(legacy: &Path, db: &Path, id: &str, busy: std::time::Duration) -> Result<bool> {
    let marker = legacy.with_extension("db.migrated");
    if !legacy.is_file() || marker.exists() {
        return Ok(false);
    }
    let src = Connection::open_with_flags(legacy, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(sql_err)?;
    src.busy_timeout(busy).map_err(sql_err)?;
    // A first read waits at most the busy timeout; the copy below retries a busy file forever.
    src.query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| {
        r.get::<_, i64>(0)
    })
    .map_err(sql_err)?;
    // Into a temporary file first, so an interrupted copy never looks like a history.
    let tmp = db.with_extension(format!("db.{}.migrating", uuid::Uuid::new_v4()));
    {
        let mut dst = Connection::open(&tmp).map_err(sql_err)?;
        if let Err(e) = rusqlite::backup::Backup::new(&src, &mut dst)
            .and_then(|b| b.run_to_completion(256, std::time::Duration::ZERO, None))
        {
            drop(dst);
            let _ = std::fs::remove_file(&tmp);
            return Err(sql_err(e));
        }
    }
    // Only if no other process got there first (a hard link fails if `db` exists).
    let linked = std::fs::hard_link(&tmp, db);
    let _ = std::fs::remove_file(&tmp);
    match linked {
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(true),
        other => other.map_err(|e| Error::io(db.display().to_string(), e))?,
    }
    let _ = std::fs::write(&marker, format!("moved to vault {id}\n"));
    Ok(true)
}

/// Whether the database file is damaged (not merely busy or unreadable): only then is it set aside.
fn is_damaged(db: &Path, busy: std::time::Duration) -> bool {
    let Ok(conn) = Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
    else {
        return false;
    };
    let _ = conn.busy_timeout(busy);
    match conn.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0)) {
        Ok(result) => result != "ok",
        Err(rusqlite::Error::SqliteFailure(e, _)) => matches!(
            e.code,
            rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
        ),
        Err(_) => false,
    }
}

/// Moves a damaged history (with its WAL files) to `history.db.corrupt-<ms>`, kept for recovery.
fn set_aside(db: &Path) -> std::io::Result<PathBuf> {
    let aside = db.with_extension(format!("db.corrupt-{}", now_ms()));
    std::fs::rename(db, &aside)?;
    for suffix in ["-wal", "-shm"] {
        let mut from = db.as_os_str().to_owned();
        from.push(suffix);
        let mut to = aside.as_os_str().to_owned();
        to.push(suffix);
        let _ = std::fs::rename(&from, &to);
    }
    Ok(aside)
}

impl History {
    /// The vault's history in Application Support, under the id kept in the vault (so it follows
    /// a moved folder), migrated from the old cache location the first time.
    pub fn open_for(vault_root: &Path) -> Result<Self> {
        let support = crate::settings::app_support_dir()
            .ok_or_else(|| Error::Invalid("HOME is not set".into()))?;
        let cache = crate::settings::cache_dir();
        Self::open_in(vault_root, &support, cache.as_deref())
    }

    /// `open_for` with explicit folders: `support` for the history, `cache` for the old one.
    pub fn open_in(vault_root: &Path, support: &Path, cache: Option<&Path>) -> Result<Self> {
        Self::open_in_waiting(vault_root, support, cache, BUSY_TIMEOUT)
    }

    /// `open_in`, waiting at most `busy` for a database another process holds.
    fn open_in_waiting(
        vault_root: &Path,
        support: &Path,
        cache: Option<&Path>,
        busy: std::time::Duration,
    ) -> Result<Self> {
        let vault = crate::vault_id::identify_with(vault_root, Some(support))?;
        let dir = support.join("vaults").join(&vault.id);
        std::fs::create_dir_all(&dir).map_err(|e| Error::io(dir.display().to_string(), e))?;
        let db = dir.join("history.db");
        if !db.exists()
            && let Some(cache) = cache
        {
            // Under the vault's current path, or the one it had before it was moved.
            for root in std::iter::once(vault_root).chain(vault.moved_from.as_deref()) {
                let legacy = legacy_db_path(cache, root);
                match migrate(&legacy, &db, &vault.id, busy) {
                    Ok(true) => break,
                    Ok(false) => {}
                    // A damaged old file is marked, so it isn't retried on every open (it stays
                    // where it is). Any other failure may pass: the open fails and is tried again.
                    Err(e) if is_damaged(&legacy, busy) => {
                        let _ = std::fs::write(
                            legacy.with_extension("db.migrated"),
                            format!("not moved to vault {}: {e}\n", vault.id),
                        );
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        match Self::open_at_waiting(&db, busy) {
            Err(e) if is_damaged(&db, busy) => {
                let aside = set_aside(&db).map_err(|_| e)?;
                let mut h = Self::open_at_waiting(&db, busy)?;
                h.set_aside = Some(aside);
                Ok(h)
            }
            r => r.map_err(|e| match e {
                Error::Io { source, .. } => Error::Io {
                    path: db.display().to_string(),
                    source,
                },
                e => e,
            }),
        }
    }

    pub fn in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory().map_err(sql_err)?, BUSY_TIMEOUT)
    }

    /// A history in a given database file (tests where two workspaces share one history).
    pub fn open_at(db: &Path) -> Result<Self> {
        Self::open_at_waiting(db, BUSY_TIMEOUT)
    }

    fn open_at_waiting(db: &Path, busy: std::time::Duration) -> Result<Self> {
        Self::init(Connection::open(db).map_err(sql_err)?, busy)
    }

    fn init(conn: Connection, busy: std::time::Duration) -> Result<Self> {
        conn.busy_timeout(busy).map_err(sql_err)?;
        // A new history gives freed pages back to the disk (`prune`); it can only be chosen before
        // the first table. Older ones keep their size until compacted.
        let empty: bool = conn
            .query_row("SELECT COUNT(*) = 0 FROM sqlite_master", [], |r| r.get(0))
            .map_err(sql_err)?;
        if empty {
            let _ = conn.pragma_update(None, "auto_vacuum", "INCREMENTAL");
        }
        crate::index::retry_busy(|| conn.pragma_update(None, "journal_mode", "WAL"))
            .map_err(sql_err)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, time INTEGER NOT NULL,
                source TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, hash TEXT NOT NULL,
                size INTEGER NOT NULL, content TEXT, from_path TEXT);
             CREATE INDEX IF NOT EXISTS versions_path ON versions(path, id);
             CREATE INDEX IF NOT EXISTS versions_source ON versions(source, id);
             CREATE TABLE IF NOT EXISTS proposals (
                id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, action TEXT NOT NULL,
                base_hash TEXT, content TEXT, hash TEXT, source TEXT NOT NULL, actor TEXT,
                created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL,
                reason TEXT, decided INTEGER);
             CREATE INDEX IF NOT EXISTS proposals_status ON proposals(status, path);
             CREATE TABLE IF NOT EXISTS renames (
                id INTEGER PRIMARY KEY AUTOINCREMENT, from_path TEXT NOT NULL, to_path TEXT NOT NULL,
                sources TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER);
             CREATE TABLE IF NOT EXISTS operations (
                id INTEGER PRIMARY KEY AUTOINCREMENT, summary TEXT NOT NULL, detail TEXT,
                time INTEGER NOT NULL);
             CREATE TABLE IF NOT EXISTS maintenance (key TEXT PRIMARY KEY, value INTEGER NOT NULL);",
        )
        .map_err(sql_err)?;
        // Columns added since the first version: (table, column, type).
        const ADDED: &[(&str, &str, &str)] = &[
            // 0.9.1: what an accepted proposal overwrote, and the change it made (for Undo).
            ("proposals", "overwrote", "INTEGER NOT NULL DEFAULT 0"),
            ("proposals", "version_id", "INTEGER"),
            ("proposals", "binary", "INTEGER NOT NULL DEFAULT 0"),
            ("proposals", "to_path", "TEXT"),
            ("proposals", "update_links", "INTEGER NOT NULL DEFAULT 1"),
            // After 1.0.0: the agent session that made it (see `Context::proposal_session`).
            ("proposals", "owner", "TEXT"),
            // After 1.0.0: whether a journaled move happened, so it is never guessed from the disk.
            ("renames", "moved", "INTEGER NOT NULL DEFAULT 0"),
            // After 1.0.0: the workflow run behind a change.
            ("versions", "run", "INTEGER"),
            // After 1.0.0: when the autosaves merged into a version began (NULL until the first
            // merge, when it is the version's own time), so the merge window doesn't slide.
            ("versions", "started", "INTEGER"),
            // After 1.0.0: which file a version belongs to, kept across moves and new for a file
            // created (or recreated after a deletion) at a path. Older versions count as one file
            // per path (the backfill below, run until no version lacks one).
            ("versions", "lineage", "INTEGER"),
            // After 1.2.0: the operation a change is part of (see `Operation`).
            ("versions", "op", "INTEGER"),
            // After 1.2.0: a binary file's bytes when Mosaic moved it to the Trash, so that can be
            // undone (`record_deleted_bytes`). Text stays in `content`.
            ("versions", "bytes", "BLOB"),
        ];
        let has = |table: &str, col: &str| -> Result<bool> {
            conn.query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
                [table, col],
                |r| r.get(0),
            )
            .map_err(sql_err)
        };
        let untagged = || -> Result<bool> {
            Ok(has("versions", "lineage")?
                && conn
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM versions WHERE lineage IS NULL)",
                        [],
                        |r| r.get(0),
                    )
                    .map_err(sql_err)?)
        };
        let mut pending = untagged()?;
        for (table, col, _) in ADDED {
            pending |= !has(table, col)?;
        }
        if pending {
            // Under the write lock, checked again: two processes upgrading at once don't both
            // add a column (the second would fail), and the upgrade is all or nothing.
            let tx = rusqlite::Transaction::new_unchecked(
                &conn,
                rusqlite::TransactionBehavior::Immediate,
            )
            .map_err(sql_err)?;
            for (table, col, ty) in ADDED {
                if !has(table, col)? {
                    conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {ty}"))
                        .map_err(sql_err)?;
                }
            }
            if untagged()? {
                conn.execute(
                    "UPDATE versions SET lineage = (SELECT MIN(id) FROM versions v WHERE v.path = versions.path) WHERE lineage IS NULL",
                    [],
                )
                .map_err(sql_err)?;
            }
            tx.commit().map_err(sql_err)?;
        }
        // Only an operation's changes are in it, so the activity log finds them without a scan.
        conn.execute_batch(
            "CREATE INDEX IF NOT EXISTS versions_op ON versions(op) WHERE op IS NOT NULL",
        )
        .map_err(sql_err)?;
        let h = History {
            conn,
            run: None,
            set_aside: None,
        };
        // Housekeeping: a failure here (a read-only folder, a busy database) never fails the open.
        let _ = h.prune();
        Ok(h)
    }

    fn row(r: &rusqlite::Row) -> rusqlite::Result<Version> {
        Ok(Version {
            id: r.get(0)?,
            path: r.get(1)?,
            time: r.get(2)?,
            source: r.get(3)?,
            actor: r.get(4)?,
            action: r.get(5)?,
            hash: r.get(6)?,
            size: r.get(7)?,
            from_path: r.get(8)?,
            run: r
                .get::<_, Option<i64>>(9)?
                .and_then(|run| u64::try_from(run).ok()),
            operation: match (r.get::<_, Option<i64>>(10)?, r.get(11)?) {
                (Some(id), Some(summary)) => Some(Operation {
                    id,
                    summary,
                    changes: r.get::<_, i64>(12)? as usize,
                }),
                _ => None,
            },
        })
    }

    const COLUMNS: &'static str = "id, path, time, source, actor, action, hash, size, from_path, run, op, (SELECT summary FROM operations WHERE operations.id = versions.op), (SELECT COUNT(*) FROM versions members WHERE members.op = versions.op)";

    /// The newest version of `path` that has content (not a rename marker).
    pub fn latest(&self, path: &str) -> Result<Option<Version>> {
        self.conn
            .query_row(
                &format!("SELECT {} FROM versions WHERE path = ?1 AND action != 'renamed' ORDER BY id DESC LIMIT 1", Self::COLUMNS),
                [path],
                Self::row,
            )
            .optional()
            .map_err(sql_err)
    }

    /// Whether the file now at one of `paths` (spellings of one path) may still be the one that was
    /// there at `at` (ms): the history has a row for it from before `at`, and nothing at the path
    /// was deleted, and nothing moved to it or to a folder above it, from `at` on. A move rewrites
    /// the moved file's rows to its new path, so a file that left has no earlier rows here, and one
    /// that arrived brings a newer `renamed` row. Only what Mosaic did is known: a file moved or
    /// replaced in the Finder still counts as the same one.
    pub fn unchanged_since(&self, paths: &[&str], at: i64) -> Result<bool> {
        let mut earlier = false;
        for path in paths {
            let (had, replaced): (bool, bool) = self
                .conn
                .query_row(
                    "SELECT
                        EXISTS(SELECT 1 FROM versions WHERE path = ?1 AND time < ?2),
                        EXISTS(SELECT 1 FROM versions WHERE time >= ?2
                            AND action IN ('deleted', 'renamed')
                            AND (path = ?1 OR substr(?1, 1, length(path) + 1) = path || '/'))",
                    params![path, at],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(sql_err)?;
            if replaced {
                return Ok(false);
            }
            earlier |= had;
        }
        Ok(earlier)
    }

    /// Before Mosaic changes a file: keeps its current content if the history doesn't have it yet
    /// (first change through Mosaic, or another program changed it since).
    pub fn keep_before(
        &self,
        path: &str,
        content: &str,
        hash: &str,
        source: &Source,
    ) -> Result<()> {
        if content.len() > MAX_BYTES {
            return Ok(());
        }
        match self.latest(path)? {
            Some(v) if v.hash == hash && v.action != "deleted" => Ok(()),
            _ => self.insert(
                path,
                Some(content),
                hash,
                source,
                None,
                Action::Before,
                None,
            ),
        }
    }

    /// Records a change. The app's repeated autosaves of one file merge into one version.
    #[allow(clippy::too_many_arguments)]
    pub fn record(
        &self,
        path: &str,
        content: Option<&str>,
        hash: &str,
        source: &Source,
        actor: Option<&str>,
        action: Action,
        from: Option<&str>,
    ) -> Result<()> {
        if content.is_some_and(|c| c.len() > MAX_BYTES) {
            return Ok(());
        }
        let latest = self.latest(path)?;
        if let Some(v) = &latest {
            if action == Action::Edited && v.hash == hash {
                return Ok(());
            }
            if action == Action::Edited
                && *source == Source::App
                && v.source == "app"
                // An operation's change stays its own version, so undoing it undoes only that.
                && v.operation.is_none()
                && OPERATION.with(|op| op.get()).is_none()
                && (v.action == "edited" || v.action == "created")
                && now_ms() - self.started(v.id)? < COALESCE_MS
                && !self.is_pending_base(path, &v.hash)?
            {
                // `started` keeps the merged version's first time: the window doesn't slide.
                self.conn
                    .execute(
                        "UPDATE versions SET content = ?1, hash = ?2, size = ?3, started = COALESCE(started, time), time = ?4 WHERE id = ?5",
                        params![content, hash, content.map_or(0, |c| c.len() as i64), now_ms(), v.id],
                    )
                    .map_err(sql_err)?;
                return Ok(());
            }
        }
        self.insert(path, content, hash, source, actor, action, from)?;
        self.prune_path(path)
    }

    /// Records that Mosaic moved a binary file to the Trash, keeping its bytes (at most
    /// `MAX_BYTES`) so the deletion can be undone (`bytes`).
    pub fn record_deleted_bytes(
        &self,
        path: &str,
        bytes: &[u8],
        source: &Source,
        actor: Option<&str>,
    ) -> Result<()> {
        if bytes.len() > MAX_BYTES {
            return Ok(());
        }
        let hash = crate::vault::hash_bytes(bytes);
        self.insert(path, None, &hash, source, actor, Action::Deleted, None)?;
        self.conn
            .execute(
                "UPDATE versions SET bytes = ?1, size = ?2 WHERE id = ?3",
                params![bytes, bytes.len() as i64, self.conn.last_insert_rowid()],
            )
            .map_err(sql_err)?;
        self.prune_path(path)
    }

    /// Records a change to a binary file, which history keeps no content of (its hash and size).
    pub fn record_binary(
        &self,
        path: &str,
        hash: &str,
        size: usize,
        source: &Source,
        actor: Option<&str>,
        action: Action,
    ) -> Result<()> {
        self.insert(path, None, hash, source, actor, action, None)?;
        self.conn
            .execute(
                "UPDATE versions SET size = ?1 WHERE id = ?2",
                params![size as i64, self.conn.last_insert_rowid()],
            )
            .map_err(sql_err)?;
        self.prune_path(path)
    }

    /// The bytes kept with version `id` (a binary file Mosaic moved to the Trash), if still kept.
    pub fn bytes(&self, id: i64) -> Result<Option<Vec<u8>>> {
        self.conn
            .query_row("SELECT bytes FROM versions WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)
            .map(Option::flatten)
    }

    /// Starts a write transaction (`BEGIN IMMEDIATE`: the write lock is taken first, so another
    /// process's read-then-write can't interleave). Rolled back unless committed.
    pub(crate) fn write_transaction(&self) -> Result<rusqlite::Transaction<'_>> {
        rusqlite::Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)
    }

    /// When the autosaves merged into version `id` began.
    fn started(&self, id: i64) -> Result<i64> {
        self.conn
            .query_row(
                "SELECT COALESCE(started, time) FROM versions WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .map_err(sql_err)
    }

    /// Whether a pending proposal for `path` was made on the content with this hash: that
    /// version is what the review compares against, so it is never merged away.
    fn is_pending_base(&self, path: &str, hash: &str) -> Result<bool> {
        self.conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM proposals WHERE path = ?1 AND status = 'pending' AND base_hash = ?2)",
                params![path, hash],
                |r| r.get(0),
            )
            .map_err(sql_err)
    }

    #[allow(clippy::too_many_arguments)]
    fn insert(
        &self,
        path: &str,
        content: Option<&str>,
        hash: &str,
        source: &Source,
        actor: Option<&str>,
        action: Action,
        from: Option<&str>,
    ) -> Result<()> {
        let lineage = self.lineage_for(path, action)?;
        // A new file's lineage is its first version's id, set in the same statement.
        self.conn
            .execute(
                "INSERT INTO versions (path, time, source, actor, action, hash, size, content, from_path, run, lineage, op) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                    COALESCE(?11, (SELECT seq FROM sqlite_sequence WHERE name = 'versions'), 0) + (?11 IS NULL), ?12)",
                // A "before" version is the file as it was, not part of what the operation did.
                params![path, now_ms(), source.as_str(), actor, action.as_str(), hash, content.map_or(0, |c| c.len() as i64), content, from, self.run.and_then(|run| i64::try_from(run).ok()), lineage, OPERATION.with(|op| op.get()).filter(|_| action != Action::Before)],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// The file a new version at `path` belongs to: the one there now, unless it was deleted (only
    /// restoring brings that one back) or this version creates a file. `None` starts a new one.
    fn lineage_for(&self, path: &str, action: Action) -> Result<Option<i64>> {
        if action == Action::Created {
            return Ok(None);
        }
        let last: Option<(String, Option<i64>)> = self
            .conn
            .query_row(
                "SELECT action, lineage FROM versions WHERE path = ?1 ORDER BY id DESC LIMIT 1",
                [path],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(sql_err)?;
        Ok(match last {
            Some((last, lineage)) if last != "deleted" || action == Action::Restored => lineage,
            _ => None,
        })
    }

    /// The lineage of version `id` (see `lineage_for`).
    fn lineage_of(&self, id: i64) -> Result<Option<i64>> {
        self.conn
            .query_row("SELECT lineage FROM versions WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)
            .map(Option::flatten)
    }

    /// A file or folder moved: its history follows it, and the move itself is recorded once.
    pub fn renamed(
        &self,
        from: &str,
        to: &str,
        source: &Source,
        actor: Option<&str>,
    ) -> Result<i64> {
        // All or nothing: the versions follow the file and the move is recorded together.
        let tx = self.write_transaction()?;
        // The moved file stays itself: rows already at `to` (a file deleted there earlier) keep
        // their own lineage, and the move is recorded in the moved file's.
        let moved: Option<i64> = self
            .conn
            .query_row(
                "SELECT lineage FROM versions WHERE path = ?1 ORDER BY id DESC LIMIT 1",
                [from],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?
            .flatten();
        self.conn
            .execute(
                "UPDATE versions SET path = ?2 || substr(path, length(?1) + 1) WHERE path = ?1 OR substr(path, 1, length(?1) + 1) = ?1 || '/'",
                params![from, to],
            )
            .map_err(sql_err)?;
        // Pending proposals follow the file, so accepting one doesn't recreate the old path.
        self.proposals_renamed(from, to)?;
        self.insert(to, None, "", source, actor, Action::Renamed, Some(from))?;
        let id = self.conn.last_insert_rowid();
        if let Some(lineage) = moved {
            self.conn
                .execute(
                    "UPDATE versions SET lineage = ?1 WHERE id = ?2",
                    params![lineage, id],
                )
                .map_err(sql_err)?;
        }
        tx.commit().map_err(sql_err)?;
        Ok(id)
    }

    /// Moves recorded since `since` (ms since the epoch), oldest first, as (from, to). `to` is where
    /// the moved file's history is now, so a later move of the same file reports its latest name.
    pub fn renamed_since(&self, since: i64) -> Result<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT from_path, path FROM versions WHERE action = 'renamed' AND from_path IS NOT NULL AND time >= ?1 ORDER BY id",
            )
            .map_err(sql_err)?;
        stmt.query_map([since], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql_err)
    }

    /// Journals a move before it happens, with the notes whose links will need rewriting.
    pub fn begin_rename(&self, from: &str, to: &str, sources: &[String]) -> Result<i64> {
        self.conn
            .execute(
                "INSERT INTO renames (from_path, to_path, sources, started) VALUES (?1, ?2, ?3, ?4)",
                params![from, to, serde_json::to_string(sources).unwrap_or_default(), now_ms()],
            )
            .map_err(sql_err)?;
        Ok(self.conn.last_insert_rowid())
    }

    /// The move happened, and where it ended up (the vault may spell the destination differently).
    pub fn moved_to(&self, id: i64, to: &str) -> Result<()> {
        self.conn
            .execute(
                "UPDATE renames SET to_path = ?2, moved = 1 WHERE id = ?1",
                params![id, to],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// The move was refused: forgets it, so nothing offers to fix its links.
    pub fn cancel_rename(&self, id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM renames WHERE id = ?1", params![id])
            .map_err(sql_err)?;
        Ok(())
    }

    /// Every link rewrite of the move succeeded.
    pub fn finish_rename(&self, id: i64) -> Result<()> {
        self.conn
            .execute(
                "UPDATE renames SET finished = ?2 WHERE id = ?1",
                params![id, now_ms()],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// Moves whose links still need fixing, oldest first.
    pub fn unfinished_renames(&self) -> Result<Vec<UnfinishedRename>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, from_path, to_path, started, sources, moved FROM renames WHERE finished IS NULL ORDER BY id",
            )
            .map_err(sql_err)?;
        stmt.query_map([], |r| {
            Ok(UnfinishedRename {
                id: r.get(0)?,
                from: r.get(1)?,
                to: r.get(2)?,
                started: r.get(3)?,
                sources: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                moved: r.get(5)?,
            })
        })
        .map_err(sql_err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql_err)
    }

    /// Versions of `path`, newest first.
    pub fn list(&self, path: &str, limit: usize) -> Result<Vec<Version>> {
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT {} FROM versions WHERE path = ?1 ORDER BY id DESC LIMIT ?2",
                Self::COLUMNS
            ))
            .map_err(sql_err)?;
        stmt.query_map(params![path, limit as i64], Self::row)
            .map_err(sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql_err)
    }

    /// The newest kept content of `path` with this hash.
    pub fn content_by_hash(&self, path: &str, hash: &str) -> Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT content FROM versions WHERE path = ?1 AND hash = ?2 AND content IS NOT NULL ORDER BY id DESC LIMIT 1",
                params![path, hash],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)
    }

    pub fn get(&self, id: i64) -> Result<Option<Version>> {
        self.conn
            .query_row(
                &format!("SELECT {} FROM versions WHERE id = ?1", Self::COLUMNS),
                [id],
                Self::row,
            )
            .optional()
            .map_err(sql_err)
    }

    pub fn content(&self, id: i64) -> Result<Option<String>> {
        self.conn
            .query_row("SELECT content FROM versions WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)
            .map(Option::flatten)
    }

    /// The version of the same file just before `id` (what an undo goes back to).
    pub fn previous(&self, id: i64) -> Result<Option<Version>> {
        let Some(v) = self.get(id)? else {
            return Ok(None);
        };
        // Only the same file's: another file that was at this path before (deleted, then this one
        // moved here) has versions in between.
        let lineage = self.lineage_of(id)?;
        self.conn
            .query_row(
                &format!("SELECT {} FROM versions WHERE path = ?1 AND id < ?2 AND action != 'renamed' AND (?3 IS NULL OR lineage = ?3) ORDER BY id DESC LIMIT 1", Self::COLUMNS),
                params![v.path, id, lineage],
                Self::row,
            )
            .optional()
            .map_err(sql_err)
    }

    /// Starts an operation: several changes recorded together (see `within_operation`) and undone
    /// together. `detail` is what else undoing it needs, as JSON.
    pub fn begin_operation(&self, summary: &str, detail: &serde_json::Value) -> Result<i64> {
        self.conn
            .execute(
                "INSERT INTO operations (summary, detail, time) VALUES (?1, ?2, ?3)",
                params![summary, detail.to_string(), now_ms()],
            )
            .map_err(sql_err)?;
        Ok(self.conn.last_insert_rowid())
    }

    /// Replaces what an operation keeps for its undo and for the calls that add to it.
    pub fn set_operation_detail(&self, id: i64, detail: &serde_json::Value) -> Result<()> {
        self.conn
            .execute(
                "UPDATE operations SET detail = ?2 WHERE id = ?1",
                params![id, detail.to_string()],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// Forgets an operation that changed nothing.
    pub fn cancel_operation(&self, id: i64) -> Result<()> {
        self.conn
            .execute(
                "DELETE FROM operations WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM versions WHERE op = ?1)",
                [id],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// An operation's summary and detail.
    pub fn operation(&self, id: i64) -> Result<Option<(Operation, serde_json::Value)>> {
        self.conn
            .query_row(
                "SELECT summary, detail FROM operations WHERE id = ?1",
                [id],
                |r| Ok((r.get(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(sql_err)
            .map(|found| {
                found.map(|(summary, detail)| {
                    let detail = detail
                        .and_then(|d| serde_json::from_str(&d).ok())
                        .unwrap_or_default();
                    let changes = self
                        .conn
                        .query_row("SELECT COUNT(*) FROM versions WHERE op = ?1", [id], |r| {
                            r.get::<_, i64>(0)
                        })
                        .unwrap_or(0) as usize;
                    (
                        Operation {
                            id,
                            summary,
                            changes,
                        },
                        detail,
                    )
                })
            })
    }

    /// The changes an operation made, oldest first.
    pub fn operation_versions(&self, id: i64) -> Result<Vec<Version>> {
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT {} FROM versions WHERE op = ?1 ORDER BY id",
                Self::COLUMNS
            ))
            .map_err(sql_err)?;
        stmt.query_map([id], Self::row)
            .map_err(sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql_err)
    }

    /// Changes made by agents and the command line, newest first: the AI activity log. An
    /// operation is in it whoever made it, so it can be undone from there, and once: by its newest
    /// change (`Operation::changes` says how many it made).
    pub fn activity(&self, limit: usize) -> Result<Vec<Version>> {
        self.activity_since(limit, None)
    }

    /// `activity`, only the changes made at or after `since` (milliseconds since the Unix epoch).
    pub fn activity_since(&self, limit: usize, since: Option<i64>) -> Result<Vec<Version>> {
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT {} FROM versions WHERE (source IN ('agent', 'cli') OR op IS NOT NULL) AND action != 'before' AND (?2 IS NULL OR time >= ?2) AND (op IS NULL OR id = (SELECT MAX(members.id) FROM versions members WHERE members.op = versions.op)) ORDER BY id DESC LIMIT ?1",
                Self::COLUMNS
            ))
            .map_err(sql_err)?;
        stmt.query_map(params![limit as i64, since], Self::row)
            .map_err(sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql_err)
    }

    fn prune_path(&self, path: &str) -> Result<()> {
        self.conn
            .execute(
                "DELETE FROM versions WHERE id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY lineage ORDER BY id DESC) AS n FROM versions WHERE path = ?1) WHERE n > ?2)",
                params![path, KEEP_PER_FILE],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// Drops versions older than the retention period, keeping each file's newest one.
    /// Also drops the content of proposals decided before the retention period (their outcome and
    /// the versions they made stay), and moves whose links were all fixed by then. Runs at most
    /// once a day, not on every open (each CLI command opens the history).
    fn prune(&self) -> Result<()> {
        let now = now_ms();
        let last: Option<i64> = self
            .conn
            .query_row(
                "SELECT value FROM maintenance WHERE key = 'pruned'",
                [],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        if last.is_some_and(|t| (0..PRUNE_EVERY_MS).contains(&(now - t))) {
            return Ok(());
        }
        let cutoff = now - KEEP_DAYS * 24 * 3600 * 1000;
        let tx = self.write_transaction()?;
        self.conn
            .execute(
                "DELETE FROM versions WHERE time < ?1 AND id NOT IN (SELECT MAX(id) FROM versions GROUP BY path)",
                [cutoff],
            )
            .map_err(sql_err)?;
        self.conn
            .execute(
                "UPDATE versions SET bytes = NULL WHERE bytes IS NOT NULL AND time < ?1",
                [now - KEEP_DELETED_BYTES_DAYS * 24 * 3600 * 1000],
            )
            .map_err(sql_err)?;
        self.conn
            .execute(
                "UPDATE proposals SET content = NULL WHERE status != 'pending' AND decided < ?1 AND content IS NOT NULL",
                [cutoff],
            )
            .map_err(sql_err)?;
        self.conn
            .execute(
                "DELETE FROM renames WHERE finished IS NOT NULL AND finished < ?1",
                [cutoff],
            )
            .map_err(sql_err)?;
        self.conn
            .execute(
                "DELETE FROM operations WHERE time < ?1 AND NOT EXISTS (SELECT 1 FROM versions WHERE op = operations.id)",
                [cutoff],
            )
            .map_err(sql_err)?;
        self.conn
            .execute(
                "INSERT INTO maintenance (key, value) VALUES ('pruned', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1",
                [now],
            )
            .map_err(sql_err)?;
        tx.commit().map_err(sql_err)?;
        // Returns freed pages to the disk where the history allows it (see `init`).
        // One page per step: drained to the end.
        if let Ok(mut stmt) = self.conn.prepare("PRAGMA incremental_vacuum")
            && let Ok(mut rows) = stmt.query([])
        {
            while let Ok(Some(_)) = rows.next() {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h() -> History {
        History::in_memory().unwrap()
    }

    #[test]
    fn a_1_0_history_gains_the_move_and_run_columns() {
        let has = |h: &History, table: &str, col: &str| -> bool {
            h.conn
                .query_row(
                    "SELECT COUNT(*) > 0 FROM pragma_table_info(?1) WHERE name = ?2",
                    params![table, col],
                    |r| r.get(0),
                )
                .unwrap()
        };
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("history.db");
        // The 1.0.0 tables, with one version and one journaled move in them.
        let old = Connection::open(&db).unwrap();
        old.execute_batch(
            "CREATE TABLE versions (
                id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, time INTEGER NOT NULL,
                source TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, hash TEXT NOT NULL,
                size INTEGER NOT NULL, content TEXT, from_path TEXT);
             CREATE TABLE renames (
                id INTEGER PRIMARY KEY AUTOINCREMENT, from_path TEXT NOT NULL, to_path TEXT NOT NULL,
                sources TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER);
             INSERT INTO versions (path, time, source, action, hash, size, content)
                VALUES ('a.md', 1, 'app', 'created', 'h', 1, 'a');
             INSERT INTO renames (from_path, to_path, sources, started) VALUES ('a', 'b', '[]', 1);",
        )
        .unwrap();
        drop(old);
        for _ in 0..2 {
            let mut h = History::open_at(&db).unwrap();
            assert!(has(&h, "renames", "moved") && has(&h, "versions", "run"));
            assert!(has(&h, "versions", "started") && has(&h, "versions", "lineage"));
            assert!(has(&h, "versions", "op"));
            let old = h.list("a.md", 5).unwrap()[0].clone();
            assert_eq!(old.run, None);
            assert_eq!(h.lineage_of(old.id).unwrap(), Some(old.id));
            assert!(!h.unfinished_renames().unwrap()[0].moved);
            h.run = Some(9);
            h.record(
                "c.md",
                Some("c"),
                "hc",
                &Source::Agent,
                None,
                Action::Created,
                None,
            )
            .unwrap();
            assert_eq!(h.list("c.md", 1).unwrap()[0].run, Some(9));
        }
        let fresh = h();
        assert!(has(&fresh, "renames", "moved") && has(&fresh, "versions", "run"));
    }

    /// The history as Mosaic 1.2.0 leaves it: the first version's tables with every column added
    /// up to that release, and one version in it.
    fn history_written_by_1_2_0(db: &Path) {
        Connection::open(db)
            .unwrap()
            .execute_batch(
                "CREATE TABLE versions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, time INTEGER NOT NULL,
                    source TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, hash TEXT NOT NULL,
                    size INTEGER NOT NULL, content TEXT, from_path TEXT);
                 CREATE INDEX versions_path ON versions(path, id);
                 CREATE INDEX versions_source ON versions(source, id);
                 CREATE TABLE proposals (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, action TEXT NOT NULL,
                    base_hash TEXT, content TEXT, hash TEXT, source TEXT NOT NULL, actor TEXT,
                    created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL,
                    reason TEXT, decided INTEGER);
                 CREATE INDEX proposals_status ON proposals(status, path);
                 CREATE TABLE renames (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, from_path TEXT NOT NULL, to_path TEXT NOT NULL,
                    sources TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER);
                 CREATE TABLE maintenance (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
                 ALTER TABLE proposals ADD COLUMN overwrote INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE proposals ADD COLUMN version_id INTEGER;
                 ALTER TABLE proposals ADD COLUMN binary INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE proposals ADD COLUMN to_path TEXT;
                 ALTER TABLE proposals ADD COLUMN update_links INTEGER NOT NULL DEFAULT 1;
                 ALTER TABLE proposals ADD COLUMN owner TEXT;
                 ALTER TABLE renames ADD COLUMN moved INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE versions ADD COLUMN run INTEGER;
                 ALTER TABLE versions ADD COLUMN started INTEGER;
                 ALTER TABLE versions ADD COLUMN lineage INTEGER;
                 INSERT INTO versions (path, time, source, action, hash, size, content, lineage)
                    VALUES ('a.md', 1, 'agent', 'edited', 'h1', 2, 'a1', 1);",
            )
            .unwrap();
    }

    #[test]
    fn a_1_2_0_history_gains_operations_and_1_2_0_can_still_use_it_afterwards() {
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("history.db");
        history_written_by_1_2_0(&db);
        // This version opens it: the column and the table are added, what was there is kept.
        let op = {
            let h = History::open_at(&db).unwrap();
            let old = h.list("a.md", 5).unwrap();
            assert_eq!(old.len(), 1);
            assert_eq!((old[0].hash.as_str(), &old[0].operation), ("h1", &None));
            let op = h
                .begin_operation("Renamed #old to #new", &serde_json::json!({}))
                .unwrap();
            within_operation(op, || {
                h.record(
                    "a.md",
                    Some("a2"),
                    "h2",
                    &Source::Agent,
                    None,
                    Action::Edited,
                    None,
                )
                .unwrap()
            });
            // A binary file moved to the Trash keeps its bytes in the column added after 1.2.0.
            h.record_deleted_bytes("b.png", b"\x89PNG", &Source::App, None)
                .unwrap();
            op
        };
        // Mosaic 1.2.0 (the app put back, or an older `mosaic` command) opens the same file. It
        // creates its tables only if missing, names the columns it reads and writes, and never
        // counts them: these are its statements, word for word.
        {
            let old = Connection::open(&db).unwrap();
            old.execute_batch(
                "CREATE TABLE IF NOT EXISTS versions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, time INTEGER NOT NULL,
                    source TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, hash TEXT NOT NULL,
                    size INTEGER NOT NULL, content TEXT, from_path TEXT);
                 CREATE TABLE IF NOT EXISTS maintenance (key TEXT PRIMARY KEY, value INTEGER NOT NULL);",
            )
            .unwrap();
            let known: i64 = old
                .query_row(
                    "SELECT COUNT(*) FROM pragma_table_info('versions') WHERE name IN ('run', 'started', 'lineage')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(known, 3, "1.2.0 finds its columns and adds none");
            // It never names `bytes`: the row it reads back for the trashed image is whole.
            let (action, size): (String, i64) = old
                .query_row(
                    "SELECT id, path, time, source, actor, action, hash, size, from_path, run FROM versions WHERE path = ?1 ORDER BY id DESC LIMIT ?2",
                    params!["b.png", 1],
                    |r| Ok((r.get(5)?, r.get(7)?)),
                )
                .unwrap();
            assert_eq!((action.as_str(), size), ("deleted", 4));
            old.execute(
                "INSERT INTO versions (path, time, source, actor, action, hash, size, content, from_path, run, lineage) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                    COALESCE(?11, (SELECT seq FROM sqlite_sequence WHERE name = 'versions'), 0) + (?11 IS NULL))",
                params!["a.md", 3, "cli", None::<String>, "edited", "h3", 2, "a3", None::<String>, None::<i64>, 1],
            )
            .unwrap();
            let listed: Vec<String> = old
                .prepare(
                    "SELECT id, path, time, source, actor, action, hash, size, from_path, run FROM versions WHERE source IN ('agent', 'cli') AND action != 'before' AND (?2 IS NULL OR time >= ?2) ORDER BY id DESC LIMIT ?1",
                )
                .unwrap()
                .query_map(params![10, None::<i64>], |r| r.get(6))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap();
            // It lists an operation's change like any other, and keeps it when it prunes.
            assert_eq!(listed, ["h3", "h2", "h1"]);
            old.execute(
                "INSERT INTO versions (path, time, source, actor, action, hash, size, content, from_path, run, lineage) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                    COALESCE(?11, (SELECT seq FROM sqlite_sequence WHERE name = 'versions'), 0) + (?11 IS NULL))",
                params!["c.png", 4, "cli", None::<String>, "created", "h4", 9, None::<String>, None::<String>, None::<i64>, None::<i64>],
            )
            .unwrap();
            old.execute(
                "DELETE FROM versions WHERE time < ?1 AND id NOT IN (SELECT MAX(id) FROM versions GROUP BY path)",
                [2],
            )
            .unwrap();
        }
        // Back in this version: the operation is whole, and what 1.2.0 wrote belongs to none.
        let h = History::open_at(&db).unwrap();
        let (operation, _) = h.operation(op).unwrap().unwrap();
        assert_eq!(operation.changes, 1);
        let members = h.operation_versions(op).unwrap();
        assert_eq!(members.len(), 1);
        assert_eq!(members[0].hash, "h2");
        let newest = &h.list("a.md", 1).unwrap()[0];
        assert_eq!((newest.hash.as_str(), &newest.operation), ("h3", &None));
        // The trashed image's bytes survived 1.2.0, and what 1.2.0 wrote has none.
        let trashed = &h.list("b.png", 1).unwrap()[0];
        assert_eq!(
            h.bytes(trashed.id).unwrap().as_deref(),
            Some(&b"\x89PNG"[..])
        );
        let created = &h.list("c.png", 1).unwrap()[0];
        assert_eq!(h.bytes(created.id).unwrap(), None);
    }

    #[test]
    fn two_processes_upgrading_an_old_history_at_once_both_open_it() {
        for _ in 0..5 {
            let d = tempfile::tempdir().unwrap();
            let db = d.path().join("history.db");
            Connection::open(&db)
                .unwrap()
                .execute_batch(
                    "CREATE TABLE versions (
                        id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, time INTEGER NOT NULL,
                        source TEXT NOT NULL, actor TEXT, action TEXT NOT NULL, hash TEXT NOT NULL,
                        size INTEGER NOT NULL, content TEXT, from_path TEXT);
                     INSERT INTO versions (path, time, source, action, hash, size, content)
                        VALUES ('a.md', 1, 'app', 'created', 'h', 1, 'a');",
                )
                .unwrap();
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|s| {
                for _ in 0..2 {
                    s.spawn(|| {
                        barrier.wait();
                        History::open_at(&db).unwrap();
                    });
                }
            });
        }
    }

    #[test]
    fn pruning_runs_daily_and_drops_old_decided_proposals_content_and_finished_moves() {
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("history.db");
        let long_ago = now_ms() - (KEEP_DAYS + 1) * 24 * 3600 * 1000;
        let h = History::open_at(&db).unwrap();
        h.conn
            .execute_batch(&format!(
                "INSERT INTO proposals (path, action, content, source, created, updated, status, decided)
                    VALUES ('old.md', 'edited', 'old text', 'agent', 1, 1, 'accepted', {long_ago}),
                           ('new.md', 'edited', 'new text', 'agent', 1, 1, 'rejected', {now}),
                           ('wait.md', 'edited', 'waiting', 'agent', 1, 1, 'pending', NULL);
                 INSERT INTO renames (from_path, to_path, sources, started, finished)
                    VALUES ('a', 'b', '[]', 1, {long_ago}), ('c', 'd', '[]', 1, NULL);",
                now = now_ms()
            ))
            .unwrap();
        let content = |h: &History, path: &str| -> Option<String> {
            h.conn
                .query_row(
                    "SELECT content FROM proposals WHERE path = ?1",
                    [path],
                    |r| r.get(0),
                )
                .unwrap()
        };
        drop(h);
        // Opened again the same day: nothing is pruned yet.
        let h = History::open_at(&db).unwrap();
        assert!(content(&h, "old.md").is_some());
        // A day later it is.
        h.conn
            .execute(
                "UPDATE maintenance SET value = value - ?1",
                [PRUNE_EVERY_MS + 1],
            )
            .unwrap();
        drop(h);
        let h = History::open_at(&db).unwrap();
        assert_eq!(content(&h, "old.md"), None);
        assert_eq!(content(&h, "new.md").as_deref(), Some("new text"));
        assert_eq!(content(&h, "wait.md").as_deref(), Some("waiting"));
        assert_eq!(h.unfinished_renames().unwrap().len(), 1);
        let renames: i64 = h
            .conn
            .query_row("SELECT COUNT(*) FROM renames", [], |r| r.get(0))
            .unwrap();
        assert_eq!(renames, 1);
        let mode: i64 = h
            .conn
            .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
            .unwrap();
        assert_eq!(mode, 2, "a new history frees pages incrementally");
        // Pages freed by a prune go back to the disk, all of them.
        let big = "x".repeat(200_000);
        h.conn
            .execute(
                "INSERT INTO versions (path, time, source, action, hash, size, content, lineage)
                 VALUES ('gone.md', ?1, 'app', 'edited', 'h1', 1, ?2, 1),
                        ('gone.md', ?1, 'app', 'edited', 'h2', 1, ?2, 1)",
                params![long_ago, big],
            )
            .unwrap();
        h.conn
            .execute(
                "UPDATE maintenance SET value = value - ?1",
                [PRUNE_EVERY_MS + 1],
            )
            .unwrap();
        h.prune().unwrap();
        let free: i64 = h
            .conn
            .query_row("PRAGMA freelist_count", [], |r| r.get(0))
            .unwrap();
        assert_eq!(free, 0);
    }

    #[test]
    fn history_moves_out_of_caches_once_and_follows_the_vault_id() {
        let d = tempfile::tempdir().unwrap();
        let (support, cache) = (d.path().join("support"), d.path().join("cache"));
        let root = d.path().join("Vault");
        std::fs::create_dir_all(&root).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        // A 0.19 history beside the index.
        let legacy = legacy_db_path(&cache, &root);
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        History::open_at(&legacy)
            .unwrap()
            .keep_before("Note.md", "old text", "h1", &Source::Cli)
            .unwrap();

        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        assert_eq!(h.list("Note.md", 10).unwrap().len(), 1);
        let id = crate::vault_id::identify(&root).unwrap().id;
        assert!(
            support
                .join("vaults")
                .join(&id)
                .join("history.db")
                .is_file()
        );
        assert!(legacy.is_file(), "the old file is kept");
        assert!(legacy.with_extension("db.migrated").exists());
        drop(h);

        // Clearing Caches no longer loses anything.
        std::fs::remove_dir_all(&cache).unwrap();
        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        assert_eq!(h.list("Note.md", 10).unwrap().len(), 1);
    }

    #[test]
    fn an_interrupted_lineage_upgrade_is_finished_on_the_next_open() {
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("history.db");
        let h = History::open_at(&db).unwrap();
        h.record(
            "n.md",
            Some("a"),
            "a",
            &Source::Agent,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.record(
            "n.md",
            Some("b"),
            "b",
            &Source::Agent,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
        // The column was added, but the process stopped before the backfill.
        h.conn
            .execute("UPDATE versions SET lineage = NULL", [])
            .unwrap();
        drop(h);
        let h = History::open_at(&db).unwrap();
        h.record(
            "n.md",
            Some("c"),
            "c",
            &Source::Agent,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
        let edit = h.latest("n.md").unwrap().unwrap().id;
        let prev = h.previous(edit).unwrap().unwrap();
        assert_eq!(h.content(prev.id).unwrap().as_deref(), Some("b"));
    }

    #[test]
    fn a_legacy_history_that_fails_to_move_for_another_reason_is_tried_again() {
        let d = tempfile::tempdir().unwrap();
        let (support, cache) = (d.path().join("support"), d.path().join("cache"));
        let root = d.path().join("Vault");
        std::fs::create_dir_all(&root).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let legacy = legacy_db_path(&cache, &root);
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        let old = History::open_at(&legacy).unwrap();
        old.keep_before("Note.md", "old text", "h1", &Source::Cli)
            .unwrap();
        // Another process holds the old file locked: the move fails, but nothing is damaged.
        old.conn
            .pragma_update(None, "journal_mode", "DELETE")
            .unwrap();
        old.conn.execute_batch("BEGIN EXCLUSIVE").unwrap();
        let short = std::time::Duration::from_millis(20);
        assert!(History::open_in_waiting(&root, &support, Some(&cache), short).is_err());
        assert!(!legacy.with_extension("db.migrated").exists());
        old.conn.execute_batch("COMMIT").unwrap();
        drop(old);
        // Once it is free, the next open moves it.
        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        assert_eq!(h.list("Note.md", 10).unwrap().len(), 1);
    }

    #[test]
    fn a_damaged_history_is_set_aside_and_a_failed_migration_is_not_retried() {
        let d = tempfile::tempdir().unwrap();
        let (support, cache) = (d.path().join("support"), d.path().join("cache"));
        let root = d.path().join("Vault");
        std::fs::create_dir_all(&root).unwrap();
        let root = std::fs::canonicalize(root).unwrap();
        let id = crate::vault_id::identify(&root).unwrap().id;
        // An old history that can't be read, and a current one that is damaged.
        let legacy = legacy_db_path(&cache, &root);
        std::fs::create_dir_all(legacy.parent().unwrap()).unwrap();
        std::fs::write(&legacy, vec![7u8; 4096]).unwrap();
        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        drop(h);
        let marker = legacy.with_extension("db.migrated");
        assert!(
            std::fs::read_to_string(&marker)
                .unwrap()
                .starts_with("not moved")
        );
        let db = support.join("vaults").join(&id).join("history.db");
        std::fs::remove_file(&db).unwrap();
        std::fs::write(&db, vec![7u8; 4096]).unwrap();

        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        let aside = h.set_aside.clone().expect("the damaged file is set aside");
        assert_eq!(std::fs::read(&aside).unwrap(), vec![7u8; 4096]);
        h.keep_before("Note.md", "text", "h", &Source::App).unwrap();
        drop(h);
        // The failed migration isn't tried again, and the new history opens as it is.
        assert!(
            std::fs::read_to_string(&marker)
                .unwrap()
                .starts_with("not moved")
        );
        assert!(legacy.is_file(), "the old file is kept");
        let h = History::open_in(&root, &support, Some(&cache)).unwrap();
        assert!(h.set_aside.is_none());
        assert_eq!(h.list("Note.md", 5).unwrap().len(), 1);
    }

    #[test]
    fn a_090_database_gains_the_new_proposal_columns() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("history.db");
        let old = Connection::open(&db).unwrap();
        old.execute_batch(
            "CREATE TABLE proposals (
                id INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL, action TEXT NOT NULL,
                base_hash TEXT, content TEXT, hash TEXT, source TEXT NOT NULL, actor TEXT,
                created INTEGER NOT NULL, updated INTEGER NOT NULL, status TEXT NOT NULL,
                reason TEXT, decided INTEGER);
             INSERT INTO proposals (path, action, source, created, updated, status)
                VALUES ('A.md', 'edited', 'agent', 1, 1, 'accepted');",
        )
        .unwrap();
        drop(old);
        let h = History::open_at(&db).unwrap();
        let p = h.proposals(true, 10).unwrap();
        assert_eq!((p.len(), p[0].overwrote), (1, false));
        // Opening it again doesn't try to add the columns twice.
        drop(h);
        History::open_at(&db).unwrap();
    }

    #[test]
    fn keeps_the_original_before_the_first_change() {
        let h = h();
        h.keep_before("a.md", "v1", "h1", &Source::Agent).unwrap();
        h.record(
            "a.md",
            Some("v2"),
            "h2",
            &Source::Agent,
            Some("claude-code"),
            Action::Edited,
            None,
        )
        .unwrap();
        // Unchanged since: no second "before".
        h.keep_before("a.md", "v2", "h2", &Source::Agent).unwrap();
        let list = h.list("a.md", 10).unwrap();
        assert_eq!(
            list.iter().map(|v| v.action.as_str()).collect::<Vec<_>>(),
            ["edited", "before"]
        );
        assert_eq!(list[0].actor.as_deref(), Some("claude-code"));
        assert_eq!(h.content(list[1].id).unwrap().as_deref(), Some("v1"));
        assert_eq!(h.previous(list[0].id).unwrap().unwrap().id, list[1].id);
    }

    #[test]
    fn app_autosaves_merge_but_agent_edits_do_not() {
        let h = h();
        for i in 0..5 {
            h.record(
                "n.md",
                Some(&format!("t{i}")),
                &format!("h{i}"),
                &Source::App,
                None,
                Action::Edited,
                None,
            )
            .unwrap();
        }
        assert_eq!(h.list("n.md", 10).unwrap().len(), 1);
        assert_eq!(
            h.content(h.latest("n.md").unwrap().unwrap().id)
                .unwrap()
                .as_deref(),
            Some("t4")
        );
        h.record(
            "n.md",
            Some("a1"),
            "a1",
            &Source::Agent,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
        h.record(
            "n.md",
            Some("a2"),
            "a2",
            &Source::Agent,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
        assert_eq!(h.list("n.md", 10).unwrap().len(), 3);
        // The same content twice is one version.
        h.record(
            "n.md",
            Some("a2"),
            "a2",
            &Source::Agent,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
        assert_eq!(h.list("n.md", 10).unwrap().len(), 3);
    }

    /// Moves every recorded time `ms` into the past, as if that long had gone by.
    fn age(h: &History, ms: i64) {
        h.conn
            .execute(
                "UPDATE versions SET time = time - ?1, started = started - ?1",
                [ms],
            )
            .unwrap();
    }

    fn autosave(h: &History, text: &str) {
        h.record(
            "n.md",
            Some(text),
            text,
            &Source::App,
            None,
            Action::Edited,
            None,
        )
        .unwrap();
    }

    #[test]
    fn a_long_editing_session_keeps_a_version_every_ten_minutes() {
        let h = h();
        let minute = 60 * 1000;
        autosave(&h, "9:00");
        // Saves every 4 minutes, never a 10-minute pause.
        for i in 1..=5 {
            age(&h, 4 * minute);
            autosave(&h, &format!("save {i}"));
        }
        // 20 minutes in: the first version closed at its 10-minute mark and a later one began.
        let kept: Vec<String> = h
            .list("n.md", 10)
            .unwrap()
            .iter()
            .map(|v| h.content(v.id).unwrap().unwrap())
            .collect();
        assert!(kept.len() >= 2, "{kept:?}");
        assert_eq!(kept[0], "save 5");
    }

    #[test]
    fn an_autosave_never_merges_away_a_pending_proposals_base() {
        let h = h();
        autosave(&h, "base");
        h.conn
            .execute(
                "INSERT INTO proposals (path, action, base_hash, content, hash, source, created, updated, status)
                 VALUES ('n.md', 'write', 'base', 'proposed', 'p', 'agent', 1, 1, 'pending')",
                [],
            )
            .unwrap();
        autosave(&h, "typed after the proposal");
        assert_eq!(
            h.content_by_hash("n.md", "base").unwrap().as_deref(),
            Some("base")
        );
        assert_eq!(h.list("n.md", 10).unwrap().len(), 2);
        // Later autosaves merge into the new version as usual.
        autosave(&h, "typed more");
        assert_eq!(h.list("n.md", 10).unwrap().len(), 2);
    }

    #[test]
    fn a_file_moved_away_deleted_or_replaced_is_not_the_same_one() {
        let h = h();
        let created = |path: &str| {
            h.record(
                path,
                Some("x"),
                "hx",
                &Source::App,
                None,
                Action::Created,
                None,
            )
            .unwrap()
        };
        // Rows land strictly before or after `at`.
        let tick = || {
            let start = now_ms();
            while now_ms() <= start {
                std::thread::sleep(std::time::Duration::from_millis(1));
            }
            now_ms()
        };
        for path in [
            "Open/Plan.md",
            "Open/Gone.md",
            "Open/Kept.md",
            "Old/Plan.md",
        ] {
            created(path);
        }
        let at = tick();
        tick();
        let same = |path: &str| h.unchanged_since(&[path], at).unwrap();
        assert!(same("Open/Plan.md"));
        assert!(!same("Never.md"), "no history: can't tell");

        // Moved away, then another note created at its path.
        h.renamed("Open/Plan.md", "Secret/Plan.md", &Source::App, None)
            .unwrap();
        assert!(!same("Open/Plan.md"));
        created("Open/Plan.md");
        assert!(!same("Open/Plan.md"));
        // Deleted, then recreated.
        h.record(
            "Open/Gone.md",
            Some("x"),
            "hx",
            &Source::App,
            None,
            Action::Deleted,
            None,
        )
        .unwrap();
        created("Open/Gone.md");
        assert!(!same("Open/Gone.md"));
        // An older note moved in, alone or with its folder, brings rows older than `at`.
        h.renamed("Old/Plan.md", "Elsewhere/Plan.md", &Source::App, None)
            .unwrap();
        h.renamed("Elsewhere", "Moved", &Source::App, None).unwrap();
        assert!(!same("Moved/Plan.md"));
        // Edited since is still the same note; a later change at any spelling isn't.
        created("Open/Kept.md");
        assert!(same("Open/Kept.md"));
        assert!(
            h.unchanged_since(&["open/kept.md", "Open/Kept.md"], at)
                .unwrap()
        );
        assert!(
            !h.unchanged_since(&["Open/Kept.md", "Open/Gone.md"], at)
                .unwrap()
        );
    }

    #[test]
    fn history_follows_renames_of_files_and_folders() {
        let h = h();
        h.record(
            "Old/a.md",
            Some("x"),
            "hx",
            &Source::App,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.record(
            "Old_b.md",
            Some("y"),
            "hy",
            &Source::App,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.renamed("Old", "New", &Source::Agent, Some("bot"))
            .unwrap();
        assert_eq!(h.list("New/a.md", 10).unwrap().len(), 1);
        assert!(h.list("Old/a.md", 10).unwrap().is_empty());
        assert_eq!(
            h.list("Old_b.md", 10).unwrap().len(),
            1,
            "a sibling with a similar name stays"
        );
        let moves = h.list("New", 10).unwrap();
        assert_eq!(
            (moves[0].action.as_str(), moves[0].from_path.as_deref()),
            ("renamed", Some("Old"))
        );
    }

    #[test]
    fn activity_lists_agent_and_cli_changes_only() {
        let h = h();
        h.record(
            "a.md",
            Some("1"),
            "1",
            &Source::App,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.keep_before("a.md", "1", "1", &Source::Agent).unwrap();
        h.record(
            "a.md",
            Some("2"),
            "2",
            &Source::Agent,
            Some("claude-code"),
            Action::Edited,
            None,
        )
        .unwrap();
        h.record("b.md", None, "", &Source::Cli, None, Action::Deleted, None)
            .unwrap();
        let acts = h.activity(10).unwrap();
        assert_eq!(
            acts.iter()
                .map(|v| (v.path.as_str(), v.action.as_str()))
                .collect::<Vec<_>>(),
            [("b.md", "deleted"), ("a.md", "edited")]
        );
    }

    #[test]
    fn an_operations_changes_stay_apart_are_found_together_and_listed_once() {
        let h = h();
        let edit = |path: &str, text: &str| {
            h.record(
                path,
                Some(text),
                text,
                &Source::App,
                None,
                Action::Edited,
                None,
            )
            .unwrap()
        };
        edit("a.md", "a1");
        let op = h
            .begin_operation(
                "Renamed #old to #new",
                &serde_json::json!({ "bookmarks": [] }),
            )
            .unwrap();
        within_operation(op, || {
            // Not folded into the app's edit a moment ago: the operation's change is its own.
            edit("a.md", "a2");
            edit("b.md", "b2");
            // The text kept from before a change is not something the operation did.
            h.keep_before("c.md", "c1", "c1", &Source::App).unwrap();
        });
        // After it, an edit is not folded into the operation's either.
        edit("b.md", "b3");
        assert_eq!(h.list("a.md", 10).unwrap().len(), 2);
        assert_eq!(h.list("b.md", 10).unwrap().len(), 2);

        let members = h.operation_versions(op).unwrap();
        let paths: Vec<&str> = members.iter().map(|v| v.path.as_str()).collect();
        assert_eq!(paths, ["a.md", "b.md"]);
        let (operation, detail) = h.operation(op).unwrap().unwrap();
        assert_eq!(operation.summary, "Renamed #old to #new");
        assert_eq!(operation.changes, 2);
        assert_eq!(detail["bookmarks"], serde_json::json!([]));

        // The activity log has the operation once, by its newest change, though the app made it;
        // the app's other edits stay out.
        let acts = h.activity(10).unwrap();
        assert_eq!(acts.len(), 1, "{acts:?}");
        assert_eq!(acts[0].path, "b.md");
        assert_eq!(acts[0].operation, Some(operation));

        // An operation that changed nothing is forgotten; one with changes is not.
        let empty = h
            .begin_operation("Renamed #x to #y", &serde_json::json!({}))
            .unwrap();
        h.cancel_operation(empty).unwrap();
        h.cancel_operation(op).unwrap();
        assert!(h.operation(empty).unwrap().is_none());
        assert!(h.operation(op).unwrap().is_some());
    }

    #[test]
    fn activity_since_leaves_out_older_changes() {
        let h = h();
        h.record(
            "a.md",
            Some("1"),
            "1",
            &Source::Agent,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.record(
            "b.md",
            Some("2"),
            "2",
            &Source::Cli,
            None,
            Action::Created,
            None,
        )
        .unwrap();
        h.conn
            .execute("UPDATE versions SET time = 1000 WHERE path = 'a.md'", [])
            .unwrap();
        h.conn
            .execute("UPDATE versions SET time = 5000 WHERE path = 'b.md'", [])
            .unwrap();
        let paths = |since| {
            h.activity_since(10, since)
                .unwrap()
                .into_iter()
                .map(|v| v.path)
                .collect::<Vec<_>>()
        };
        assert_eq!(paths(None), ["b.md", "a.md"]);
        assert_eq!(paths(Some(1000)), ["b.md", "a.md"]);
        assert_eq!(paths(Some(1001)), ["b.md"]);
        assert_eq!(paths(Some(5001)), Vec::<String>::new());
    }

    #[test]
    fn since_is_a_local_date_or_an_rfc_3339_time() {
        let plus_two = chrono::FixedOffset::east_opt(2 * 3600).unwrap();
        assert_eq!(
            parse_since_in("2026-10-04", &plus_two).unwrap(),
            parse_since_in("2026-10-04T00:00:00+02:00", &chrono::Utc).unwrap()
        );
        assert_eq!(
            parse_since_in("2026-10-04T09:00:00Z", &plus_two).unwrap(),
            chrono::DateTime::parse_from_rfc3339("2026-10-04T09:00:00Z")
                .unwrap()
                .timestamp_millis()
        );
        for bad in ["yesterday", "2026-13-01", "04-10-2026", ""] {
            assert!(
                matches!(parse_since_in(bad, &chrono::Utc), Err(Error::Invalid(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn a_note_moved_onto_a_deleted_notes_path_keeps_its_own_undo_and_version_count() {
        let h = h();
        let rec = |path: &str, text: &str, action: Action| {
            h.record(path, Some(text), text, &Source::Agent, None, action, None)
                .unwrap();
        };
        rec("B.md", "b0", Action::Created);
        rec("A.md", "a0", Action::Created);
        rec("A.md", "a1", Action::Edited);
        rec("A.md", "a1", Action::Deleted);
        rec("B.md", "b1", Action::Edited);
        let edit = h.latest("B.md").unwrap().unwrap().id;
        h.renamed("B.md", "A.md", &Source::App, None).unwrap();
        let prev = h.previous(edit).unwrap().unwrap();
        assert_eq!(h.content(prev.id).unwrap().as_deref(), Some("b0"));
        // The deleted note's versions don't count against the moved one's fifty.
        for i in 0..55 {
            rec("A.md", &format!("n{i}"), Action::Edited);
        }
        let list = h.list("A.md", 200).unwrap();
        let deleted_kept = list.iter().filter(|v| v.hash.starts_with('a')).count();
        assert_eq!(deleted_kept, 3, "the deleted note's own versions stay");
        // Fifty of the moved note's versions (its rename marker included) remain.
        assert_eq!(list.len() - deleted_kept, 50);
        // Deleting and recreating a file starts a new one: undo doesn't reach into the old.
        rec("A.md", "gone", Action::Deleted);
        rec("A.md", "fresh", Action::Created);
        rec("A.md", "fresh edit", Action::Edited);
        let edit = h.latest("A.md").unwrap().unwrap().id;
        let prev = h.previous(edit).unwrap().unwrap();
        assert_eq!(h.content(prev.id).unwrap().as_deref(), Some("fresh"));
    }

    #[test]
    fn renaming_a_folder_leaves_folders_differing_only_in_case_alone() {
        let h = h();
        for path in ["daily/a.md", "Daily/b.md", "daily_x/c.md", "daily%/d.md"] {
            h.record(
                path,
                Some("x"),
                "hx",
                &Source::App,
                None,
                Action::Created,
                None,
            )
            .unwrap();
        }
        h.renamed("daily", "journal", &Source::App, None).unwrap();
        assert_eq!(h.list("journal/a.md", 5).unwrap().len(), 1);
        // A case-sensitive volume holds both folders: the other one's history stays.
        assert_eq!(h.list("Daily/b.md", 5).unwrap().len(), 1);
        assert_eq!(h.list("daily_x/c.md", 5).unwrap().len(), 1);
        assert_eq!(h.list("daily%/d.md", 5).unwrap().len(), 1);
        assert!(h.list("journal/b.md", 5).unwrap().is_empty());
    }

    #[test]
    fn keeps_at_most_fifty_versions_per_file() {
        let h = h();
        for i in 0..60 {
            h.record(
                "a.md",
                Some(&i.to_string()),
                &i.to_string(),
                &Source::Agent,
                None,
                Action::Edited,
                None,
            )
            .unwrap();
        }
        let list = h.list("a.md", 100).unwrap();
        assert_eq!(list.len(), 50);
        assert_eq!(h.content(list[0].id).unwrap().as_deref(), Some("59"));
    }
}
