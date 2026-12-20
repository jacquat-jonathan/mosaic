//! The planner as its own service on the workspace (`ws.planner`): it owns its store and lock, so
//! note operations never touch it and it can't reach into theirs. The store opens on first use, so
//! a damaged or newer planner never stops notes from working, and a vault that never used it gets
//! no `.mosaic/` folder.

use super::PlannerStore;
use crate::error::{Error, Result};
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

/// A stable, machine-readable explanation of partial workspace availability.
#[derive(Clone, Debug, serde::Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct PlannerUnavailable {
    pub code: String,
    pub message: String,
    pub can_restore: bool,
    /// When the backup that "Restore planner backup" would use was written (RFC 3339, UTC).
    #[cfg_attr(feature = "specta", specta(optional))]
    pub backup_at: Option<String>,
}

/// How long a failure that may pass (a lock held by another process, a synced folder that isn't
/// ready) is reported before the next call tries to open the planner again.
#[cfg(not(test))]
const RETRY_AFTER: Duration = Duration::from_secs(2);
#[cfg(test)]
const RETRY_AFTER: Duration = Duration::ZERO;

pub struct PlannerService {
    store: OnceLock<Mutex<PlannerStore>>,
    /// Why the planner didn't open. A damaged or newer database stays refused until the workspace
    /// is reopened, so recovery never replaces a database with a live connection; any other
    /// failure is tried again after `RETRY_AFTER`.
    failure: Mutex<Option<(PlannerUnavailable, Instant)>>,
    /// The vault whose `.mosaic/planner.sqlite3` this is; `None`: in memory (tests).
    root: Option<PathBuf>,
    /// Who changes the planner through this service, stamped on every activity entry.
    context: Mutex<(String, Option<String>)>,
    /// Why writes through this service are refused (an agent's `--may-change` without `planner:`),
    /// set by the workspace. Reads are unaffected.
    write_refusal: Mutex<Option<String>>,
}

impl PlannerService {
    pub(crate) fn new(root: Option<PathBuf>) -> Self {
        Self {
            store: OnceLock::new(),
            failure: Mutex::new(None),
            root,
            context: Mutex::new(("app".into(), None)),
            write_refusal: Mutex::new(None),
        }
    }

    /// The vault folder this planner is in; `None`: in memory.
    pub(super) fn root(&self) -> Option<&std::path::Path> {
        self.root.as_deref()
    }

    /// Opens the store now rather than on first use: the app does, so a damaged database is
    /// reported when the vault opens, where it can offer to restore the last backup.
    pub fn open(&self) -> Result<()> {
        self.store().map(drop)
    }

    /// Opening a planner is optional for note access. A damaged or newer database stays
    /// unavailable until the workspace is reopened, so recovery never replaces a database with a
    /// live connection.
    pub fn unavailable(&self) -> Option<PlannerUnavailable> {
        let _ = self.open();
        if self.store.get().is_some() {
            return None;
        }
        self.failure
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(|(failure, _)| failure.clone())
    }

    /// Who acts through this service: `source` is `app`, `cli` or `agent`; `actor` the agent's name.
    pub(crate) fn set_actor_context(&self, source: Option<&str>, actor: Option<&str>) {
        let mut context = self.context.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(source) = source {
            context.0 = source.to_string();
        }
        if let Some(actor) = actor {
            context.1 = Some(actor.to_string());
        }
    }

    pub(crate) fn set_write_refusal(&self, refusal: Option<String>) {
        *self.write_refusal.lock().unwrap_or_else(|p| p.into_inner()) = refusal;
    }

    /// The store for a change. Every method that writes the planner uses this instead of `store`,
    /// so an agent restricted by `--may-change` without `planner:` is refused before anything
    /// changes.
    pub(crate) fn write_store(&self) -> Result<MutexGuard<'_, PlannerStore>> {
        if let Some(refusal) = self
            .write_refusal
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
        {
            return Err(Error::Denied(refusal));
        }
        self.store()
    }

    /// The planner's store, opened the first time it's needed. Only for reads; writes use
    /// `write_store`.
    pub(crate) fn store(&self) -> Result<MutexGuard<'_, PlannerStore>> {
        let m = match self.store.get() {
            Some(m) => m,
            None => self.open_store()?,
        };
        let guard = m.lock().unwrap_or_else(|p| p.into_inner());
        let (source, actor) = self
            .context
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        guard.set_activity_context(&source, actor.as_deref())?;
        Ok(guard)
    }

    fn open_store(&self) -> Result<&Mutex<PlannerStore>> {
        // One opening at a time; the failure lock also guards against opening twice.
        let mut failure = self.failure.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(m) = self.store.get() {
            return Ok(m);
        }
        if let Some((known, at)) = failure.as_ref()
            && (known.code != "planner_unavailable" || at.elapsed() < RETRY_AFTER)
        {
            return Err(unavailable_error(known));
        }
        match match &self.root {
            Some(root) => PlannerStore::open(root),
            None => PlannerStore::in_memory(),
        } {
            Ok(store) => {
                *failure = None;
                Ok(self.store.get_or_init(|| Mutex::new(store)))
            }
            Err(e) => {
                let backup = (e.code() == "planner_corrupt")
                    .then(|| self.root.as_deref().and_then(super::schema::latest_backup))
                    .flatten();
                let known = PlannerUnavailable {
                    code: match e.code() {
                        "planner_corrupt" => "planner_corrupt",
                        "planner_newer_schema" => "planner_newer_schema",
                        _ => "planner_unavailable",
                    }
                    .into(),
                    message: e.to_string(),
                    can_restore: backup.is_some(),
                    backup_at: backup.map(|(_, at)| {
                        chrono::DateTime::<chrono::Utc>::from(at)
                            .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
                    }),
                };
                let error = unavailable_error(&known);
                *failure = Some((known, Instant::now()));
                Err(error)
            }
        }
    }
}

fn unavailable_error(failure: &PlannerUnavailable) -> Error {
    Error::Planner {
        code: match failure.code.as_str() {
            "planner_corrupt" => crate::error::ErrorCode::PlannerCorrupt,
            "planner_newer_schema" => crate::error::ErrorCode::PlannerNewerSchema,
            _ => crate::error::ErrorCode::PlannerUnavailable,
        },
        message: format!("the planner is unavailable: {}", failure.message),
    }
}
