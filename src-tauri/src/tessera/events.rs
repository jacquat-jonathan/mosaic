//! Vault-event triggers: the event snapshot, created and moved notes, and the scheduler's loop.

use super::*;

/// Resets the event snapshot and queue when a vault becomes active. Existing files never count as
/// creations, which also means there is intentionally no offline catch-up.
/// The vault's files are listed on a thread of their own, so opening a large or slow vault doesn't wait
/// for a walk of it; until the list is ready, no change counts as a creation (a note created meanwhile
/// is taken as existing, like any note there before the vault opened).
pub fn reset_events(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
    let (ticket, dropped) = app
        .state::<TesseraState>()
        .enter_vault_seeding(ws.vault.root());
    // Automatic runs that were waiting can't start any more: say so, once per workflow.
    let mut by_root: HashMap<PathBuf, Vec<Skip>> = HashMap::new();
    for job in dropped {
        by_root.entry(job.root).or_default().push(Skip {
            agent: job.agent,
            cause: job.cause,
            reason: VAULT_LEFT.into(),
        });
    }
    for (root, skips) in by_root {
        record_skips(app, &root, skips);
    }
    let app = app.clone();
    let ws = ws.clone();
    std::thread::spawn(move || {
        let known = ws
            .files
            .list("", true)
            .unwrap_or_default()
            .into_iter()
            .filter(|e| !e.is_dir)
            .map(|e| e.path)
            .collect();
        app.state::<TesseraState>()
            .seeded(ws.vault.root(), ticket, known, &VaultFiles(&ws));
    });
}

/// Makes waiting runs follow a note or folder that moved in this vault.
pub fn follow_move(app: &AppHandle, ws: &mosaic_core::Workspace, from: &str, to: &str) {
    let (Ok(from), Ok(to)) = (
        mosaic_core::vault::normalize(from),
        mosaic_core::vault::normalize(to),
    ) else {
        return;
    };
    let tessera = app.state::<TesseraState>();
    let waiting = tessera.follow_move(ws.vault.root(), &from, &to);
    // A paused workflow whose file was renamed stays paused under its new name.
    let paused = store(ws.vault.root())
        .and_then(|state| core::follow_agent_move(ws, &state, &from, &to))
        .unwrap_or(false);
    if waiting || paused {
        let _ = app.emit("tessera-changed", ());
    }
}

/// The moves behind a watcher batch, as (old path, new path). `rename_path` reports its own at
/// once; this finds the others: an undo, an accepted proposal, an agent's move.
pub(super) fn moves_in(ws: &mosaic_core::Workspace, paths: &[String]) -> Vec<(String, String)> {
    paths
        .iter()
        .filter(|path| ws.vault.exists(path))
        .filter_map(|path| match recent_mosaic_move_source(ws, path) {
            Some((source, true)) if !ws.vault.exists(&source) => Some((source, path.clone())),
            _ => None,
        })
        .collect()
}

/// Called after the vault watcher refreshed changed paths. A path not in the activation snapshot is
/// a creation (see `detect_creations`); only Markdown notes can match M26 event triggers.
pub fn vault_changed(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>, paths: &[String]) {
    let root = ws.vault.root();
    // Looking up moves reads the history for every path, so only when a run or a pause could
    // follow one.
    let waiting = lock(&app.state::<TesseraState>().events)
        .queue
        .person_waiting();
    let paused = lock(&app.state::<TesseraState>().control)
        .as_ref()
        .is_some_and(|(_, control, _)| !control.paused_agents.is_empty());
    if waiting || paused {
        for (from, to) in moves_in(ws, paths) {
            follow_move(app, ws, &from, &to);
        }
    }
    let state = app.state::<TesseraState>();
    let mut events = lock(&state.events);
    if events.root != root {
        return;
    }
    if events.seeding.is_some() {
        // Still listing the vault's files: what changes now is taken as existing (see `reset_events`).
        events.seen_while_seeding.extend(paths.iter().cloned());
        return;
    }
    let events = &mut *events;
    let detected = detect_creations(paths, &mut events.known, &VaultFiles(ws));
    // Started by `flush_created` once each note has stayed unchanged for `CREATED_QUIET`.
    events.pending.observe(paths, &detected, Instant::now());
}

/// Starts the `created in` workflows of new notes that have stayed unchanged long enough and still
/// exist. The scheduler loop calls it.
fn flush_created(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
    let root = ws.vault.root();
    let state = app.state::<TesseraState>();
    let due = {
        let mut events = lock(&state.events);
        if events.root != root || events.pending.is_empty() {
            return;
        }
        events.pending.take_due(Instant::now())
    };
    // Most turns find nothing due: no record, no event, no drain.
    if due.is_empty() {
        return;
    }
    let mut skips = Vec::new();
    for path in due {
        if !ws.vault.exists(&path) || ws.files.read(&path).is_err() {
            continue;
        }
        // The history says who made the note: a workflow run's server stamps its run on every
        // change, whichever tool made it, so the run's chain continues.
        let author = Author::of(&ws.files.history(&path, 10).unwrap_or_default());
        let cfg = config(root).unwrap_or_default();
        let chain = creation_chain(&cfg, author, || new_id(app, "event"));
        dispatch_created(app, ws, &path, chain, &mut skips);
    }
    // One write and one record per workflow and reason, however many notes arrived.
    record_skips(app, root, skips);
    let _ = app.emit("tessera-changed", ());
    drain_queue(app, ws);
}

/// The vault and its history as creation detection sees them.
pub(super) struct VaultFiles<'a>(pub(super) &'a mosaic_core::Workspace);

impl VaultView for VaultFiles<'_> {
    fn exists(&self, path: &str) -> bool {
        self.0.vault.exists(path)
    }
    fn is_dir(&self, path: &str) -> bool {
        self.0.vault.stat(path).is_ok_and(|entry| entry.is_dir)
    }
    fn files_under(&self, dir: &str) -> Vec<String> {
        let entries = self.0.files.list(dir, true).unwrap_or_default();
        entries
            .into_iter()
            .filter(|e| !e.is_dir)
            .map(|e| e.path)
            .collect()
    }
    fn renamed_from(&self, path: &str) -> Vec<String> {
        let versions = self.0.files.history(path, 3).unwrap_or_default();
        versions
            .into_iter()
            .filter(|v| v.action == "renamed")
            .filter_map(|v| v.from_path)
            .collect()
    }
}

pub(super) fn recent_mosaic_move_source(
    ws: &mosaic_core::Workspace,
    path: &str,
) -> Option<(String, bool)> {
    let now = Local::now().timestamp_millis();
    let mut candidate = path;
    loop {
        if let Some(version) = ws.files.history(candidate, 3).ok().and_then(|versions| {
            versions.into_iter().find(|version| {
                version.action == "renamed"
                    && (0..=5_000).contains(&now.saturating_sub(version.time))
            })
        }) && let Some(from) = version.from_path
        {
            let suffix = path.strip_prefix(candidate).unwrap_or_default();
            return Some((format!("{from}{suffix}"), candidate == path));
        }
        let (parent, _) = candidate.rsplit_once('/')?;
        candidate = parent;
    }
}

/// Runs one turn of the scheduler loop. A panic ends only that turn: the loop keeps handling
/// schedules and run requests for the rest of the session.
pub(super) fn guarded(turn: impl FnOnce()) {
    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(turn)).is_err() {
        eprintln!("mosaic: a workflow scheduler turn failed; still scheduling");
    }
}

/// Invalidates the old vault's schedule loop and starts one for the newly active vault.
pub fn start_scheduler(app: AppHandle) {
    let generation = app
        .state::<TesseraState>()
        .generation
        .fetch_add(1, Ordering::SeqCst)
        + 1;
    mosaic_core::diag::spawn("workflow-scheduler", move || {
        guarded(|| tick(&app, true));
        let mut last_tick = Instant::now();
        loop {
            std::thread::sleep(core::POLL);
            if app
                .state::<TesseraState>()
                .generation
                .load(Ordering::SeqCst)
                != generation
            {
                break;
            }
            if let Ok(ws) = app.state::<AppState>().get() {
                guarded(|| poll_external(&app, &ws));
                // The same poll picks up the notes agents asked the app to show.
                guarded(|| crate::open_notes::poll(&app, &ws));
                guarded(|| flush_created(&app, &ws));
            }
            if last_tick.elapsed() >= Duration::from_secs(30) {
                last_tick = Instant::now();
                guarded(|| tick(&app, false));
            }
        }
    });
}

/// Picks up what other processes (`mosaic mcp`) asked through `mosaic_core::tessera`: run
/// requests are queued like agent-created events (they wait while paused and count toward the
/// chain-depth limit), and a resume written by another process starts what was waiting.
fn poll_external(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
    let root = ws.vault.root();
    let tessera = app.state::<TesseraState>();
    let external = tessera.observe_external(root);
    let skips = external
        .skipped
        .into_iter()
        .map(|(agent, cause, reason)| Skip {
            agent,
            cause,
            reason,
        });
    record_skips(app, root, skips.collect());
    if external.changed {
        let _ = app.emit("tessera-changed", ());
        // A resume, or a request taken while nothing is paused, can start what was waiting.
        drain_queue(app, ws);
    }
}

/// What `observe_external` found.
#[derive(Default)]
pub(super) struct External {
    /// Requests the queue refused (chain-depth limit, repeats, full queue): agent, cause, reason.
    pub(super) skipped: Vec<(String, RunCause, String)>,
    /// Requests were taken or another process changed a pause.
    pub(super) changed: bool,
    /// Something paused before can run now.
    pub(super) resumed: bool,
}
