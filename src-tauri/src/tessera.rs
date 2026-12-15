//! Tessera: manual, scheduled and event-triggered vault agents. Automatic workflows run while the
//! app is open. Results and queue/chain safety state live outside the vault.

use crate::{AppState, chat};
use chrono::Local;
use mosaic_core::Error;
use mosaic_core::agents::{Agent, EventTrigger};
use mosaic_core::chat::{
    Launch, RunTranscript, claude_args, event_prompt, parse_line, shell_prompt, system_prompt,
};
use mosaic_core::settings::{AgentRun, TesseraSettings};
use mosaic_core::tessera::{self as core, Control, TesseraStatus, trigger_error};
use mosaic_core::vault_state::VaultState;
use mosaic_core::workflow::{
    Author, Chain, DailyNotes, PendingCreations, QueuedRun, RunCause, RunHost, RunOutput, RunStop,
    RunSubject, VaultView, WorkflowQueue, creation_chain, date_prompt, detect_creations,
    question_prompt, run_with_retry, scheduled_runs, shell_allowed, subject_prompt,
};
use mosaic_core::workflow_approval::{self as approval, PendingWorkflow, WorkflowApproval};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{
    Arc, Mutex, MutexGuard,
    atomic::{AtomicU64, Ordering},
};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

type CmdResult<T> = Result<T, Error>;

const VAULT_CHANGED: &str = "The vault changed. Try again.";
const VAULT_LEFT: &str = "Mosaic was closed or switched vault before this could start.";
const QUIT_DURING: &str = "Mosaic quit during this run, so it was stopped.";
const PAUSED_EVENT: &str = "Workflows were paused when this note arrived, so it was left alone.";
const LEFT_DURING: &str = "Mosaic switched to another vault during this run, so it was stopped.";

#[derive(Default)]
struct EventState {
    root: PathBuf,
    known: HashSet<String>,
    queue: WorkflowQueue,
    /// New notes waiting to stay unchanged before their workflows start.
    pending: PendingCreations,
    /// Set while `known` is being listed for this activation (`reset_events`): no event counts as a
    /// creation until it is ready.
    seeding: Option<u64>,
    /// Paths reported while `known` was being listed: they may be missing from the listing, and are
    /// taken as existing too.
    seen_while_seeding: Vec<String>,
}

/// A run in progress in this process: its process group while an attempt runs, and why it must end.
struct Proc {
    root: PathBuf,
    pgid: Option<u32>,
    stop: Option<RunStop>,
}

/// Lock order: `running`, then `events`, then the stored state's own file lock. No lock is held
/// while a process starts or `drain_queue` runs. `procs` is a leaf: taken alone, never held across a
/// state-file write, an emit, a spawn or a signal.
#[derive(Default)]
pub struct TesseraState {
    generation: AtomicU64,
    next: AtomicU64,
    /// Workflows running or about to (`running_key`). Only a `Reservation` adds or removes one.
    running: Arc<Mutex<HashSet<String>>>,
    transcripts: Mutex<HashMap<u64, RunTranscript>>,
    /// Runs in progress, by id, from `begin` until their record is final.
    procs: Mutex<HashMap<u64, Proc>>,
    events: Mutex<EventState>,
    /// Pauses as last seen, to notice another process's resume (`poll_external`).
    control: Mutex<Option<(PathBuf, Control, Option<std::time::SystemTime>)>>,
}

/// The scheduler's state for a vault, in `vaults/<id>/tessera-state.json` (not settings.json, which
/// it used to rewrite every 30 s). Shared with other processes through `mosaic_core::tessera`.
fn store(root: &Path) -> CmdResult<VaultState> {
    #[cfg(test)]
    if let Some(dir) = TEST_STORE.with(|s| s.borrow().clone()) {
        // A test with several vaults gives the others a folder of their own in there.
        let own = dir.join(root.file_name().unwrap_or_default());
        return VaultState::in_dir(if own.is_dir() { own } else { dir });
    }
    VaultState::open(root)
}

// Tests keep the scheduler's state in a temporary folder instead of Application Support.
#[cfg(test)]
thread_local! {
    static TEST_STORE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

fn config(root: &Path) -> CmdResult<TesseraSettings> {
    store(root)?.tessera()
}

fn update<T>(root: &Path, change: impl FnOnce(&mut TesseraSettings) -> T) -> CmdResult<T> {
    store(root)?.update_tessera(change)
}

/// Takes a lock even if a thread panicked while holding it: the state stays usable, and one panic
/// can't take down the watcher, the scheduler and the status the UI asks for.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|p| p.into_inner())
}

fn running_key(root: &Path, agent: &str) -> String {
    format!("{}\0{agent}", root.display())
}

/// Holds a workflow so that it runs one job at a time. Dropping it lets the next job start, so
/// whoever drops it then calls `drain_queue`. Never drop one while holding `running` or `events`.
#[must_use]
struct Reservation {
    running: Arc<Mutex<HashSet<String>>>,
    key: String,
}

impl Drop for Reservation {
    fn drop(&mut self) {
        lock(&self.running).remove(&self.key);
    }
}

/// Changes a waiting run's record with `core::leave_queue`. False if it wasn't waiting any more:
/// something else decided its fate first.
fn leave_queue(root: &Path, run: u64, change: impl FnOnce(&mut AgentRun)) -> CmdResult<bool> {
    update(root, |cfg| {
        let left = core::leave_queue(cfg, run, change);
        core::trim_runs(&mut cfg.runs);
        left
    })
}

/// Ends a waiting run's record without a start.
fn end_waiting(run: &mut AgentRun, status: &str, reason: Option<String>) {
    run.status = status.into();
    run.finished = Some(Local::now().timestamp());
    run.error = reason;
}

/// Records as skipped the waiting runs `which` accepts, because their vault was left.
fn skip_waiting(root: &Path, which: impl Fn(u64) -> bool) {
    let Ok(cfg) = config(root) else { return };
    let waiting: Vec<u64> = cfg
        .runs
        .iter()
        .filter(|run| run.status == "queued" && which(run.id))
        .map(|run| run.id)
        .collect();
    if waiting.is_empty() {
        return;
    }
    let _ = update(root, |cfg| {
        // Oldest first: each one becomes the newest record.
        for id in waiting.into_iter().rev() {
            core::leave_queue(cfg, id, |run| {
                end_waiting(run, "skipped", Some(VAULT_LEFT.into()));
            });
        }
        core::trim_runs(&mut cfg.runs);
    });
}

/// Refuses a subject of a kind the workflow doesn't list in `run-on`. Only for runs a person starts
/// on an item: `run-on` never limits Run now or automatic runs.
fn check_run_on(agent: &Agent, subject: &RunSubject) -> CmdResult<()> {
    if agent.run_on.contains(&subject.kind()) {
        return Ok(());
    }
    Err(Error::Invalid(format!(
        "{} isn't set up to run on this",
        agent.title
    )))
}

/// `core::check_subject` with the vault's stored rules, read now. `Workspace::rules` is empty for
/// the app, and rules that can't be read are refused, never taken for "no rules".
fn check_subject(ws: &mosaic_core::Workspace, subject: RunSubject) -> CmdResult<RunSubject> {
    let rules = store(ws.vault.root())
        .and_then(|state| state.rules())
        .map_err(|_| {
            Error::Invalid(
                "Mosaic can't read which folders are hidden from AI, so this can't run. Check Settings › AI."
                    .into(),
            )
        })?;
    core::check_subject(ws, &rules, subject)
}

/// Refuses a note hidden from AI (by the vault's stored rules, read now) as the trigger of an event
/// run, whose prompts would name it. Rules that can't be read are refused, never taken for "no
/// rules". Like `check_subject`, the message never names the note.
fn check_event_note(ws: &mosaic_core::Workspace, path: &str) -> CmdResult<()> {
    let rules = store(ws.vault.root())
        .and_then(|state| state.rules())
        .map_err(|_| {
            Error::Invalid(
                "Mosaic can't read which folders are hidden from AI, so this can't run. Check Settings › AI."
                    .into(),
            )
        })?;
    // While a ruled folder is missing (see `rule_folder_vanished`), every note counts as hidden.
    let rules = Some(rules).filter(|rules| !ws.rule_folder_vanished(rules));
    if chat::hidden_from_ai(ws, rules.as_deref(), path) {
        return Err(Error::Invalid(
            "This is hidden from AI, so workflows can't use it.".into(),
        ));
    }
    Ok(())
}

/// Claude Code and the `mosaic` command, which every run needs.
fn programs() -> CmdResult<(PathBuf, PathBuf)> {
    let claude = chat::find_claude()
        .ok_or_else(|| Error::Unavailable("Claude Code isn't installed or logged in".into()))?;
    let mosaic = chat::mosaic_cli().ok_or_else(|| {
        Error::Unavailable("The mosaic command wasn't found; install it in Settings › AI".into())
    })?;
    Ok((claude, mosaic))
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_status(
    state: State<AppState>,
    tessera: State<TesseraState>,
    generation: String,
) -> CmdResult<TesseraStatus> {
    let ws = state.get_for(&generation)?;
    let root = ws.vault.root();
    let cfg = {
        let transcripts = lock(&tessera.transcripts);
        core::without_transcripts(config(root)?, |id| {
            transcripts.get(&id).map(RunTranscript::failed_tools)
        })
    };
    // Read the live state first and let go of it: `core::status` reads every workflow, and no lock
    // may be held while it does (a panic there would poison them for the watcher and scheduler).
    let names: Vec<String> = ws.agents()?.into_iter().map(|a| a.name).collect();
    let running = lock(&tessera.running).clone();
    let queued: HashMap<String, usize> = {
        let events = lock(&tessera.events);
        names
            .into_iter()
            .map(|name| {
                let count = events.queue.count(root, &name);
                (name, count)
            })
            .collect()
    };
    core::status(
        &ws,
        cfg,
        |name| running.contains(&running_key(root, name)),
        |name| queued.get(name).copied().unwrap_or(0),
    )
}

/// One run's transcript: live while it runs. The status leaves transcripts out; the run log asks
/// for its own when it opens and on each `tessera-transcript` event naming its run.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_transcript(
    state: State<AppState>,
    tessera: State<TesseraState>,
    id: u64,
    generation: String,
) -> CmdResult<RunTranscript> {
    let ws = state.get_for(&generation)?;
    let live = lock(&tessera.transcripts).get(&id).cloned();
    core::transcript_of(&config(ws.vault.root())?, id, live)
}

/// Says which run's transcript changed: no payload beyond the id, so the list of runs isn't
/// fetched again for every new line of output.
#[derive(Clone, serde::Serialize)]
struct TranscriptChanged {
    run: u64,
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_pause_all(
    app: AppHandle,
    state: State<AppState>,
    paused: bool,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    core::pause_all(&ws, &store(ws.vault.root())?, paused)?;
    if !paused {
        drain_queue(&app, &ws);
    }
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_pause_agent(
    app: AppHandle,
    state: State<AppState>,
    name: String,
    paused: bool,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    core::pause_agent(&ws, &store(ws.vault.root())?, &name, paused)?;
    if !paused {
        drain_queue(&app, &ws);
    }
    Ok(())
}

/// Workflow definitions that can't run on their own on this Mac until the person allows them.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_pending_approvals(
    state: State<AppState>,
    generation: String,
) -> CmdResult<Vec<PendingWorkflow>> {
    let ws = state.get_for(&generation)?;
    approval::pending(&ws, &store(ws.vault.root())?)
}

/// Allows workflow definitions, as shown or as just saved, to run on their own on this Mac.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_approve(
    app: AppHandle,
    state: State<AppState>,
    items: Vec<WorkflowApproval>,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    approval::approve(&ws, &store(ws.vault.root())?, &items)?;
    let _ = app.emit("tessera-changed", ());
    Ok(())
}

/// Stops a run in progress. Its record ends as `stopped` once its process has ended.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_stop(
    app: AppHandle,
    state: State<AppState>,
    id: u64,
    generation: String,
) -> CmdResult<()> {
    state.get_for(&generation)?;
    if !app.state::<TesseraState>().stop_run(id, RunStop::Stopped) {
        return Err(Error::Invalid(
            "This run isn't in progress any more.".into(),
        ));
    }
    let _ = app.emit("tessera-changed", ());
    Ok(())
}

/// Clears the notice about the workflow state (a file that was set aside) once the person saw it.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_dismiss_notice(
    app: AppHandle,
    state: State<AppState>,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    core::dismiss_notice(&store(ws.vault.root())?)?;
    let _ = app.emit("tessera-changed", ());
    Ok(())
}

/// The workflow time limit, in minutes.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_set_max_run_minutes(
    state: State<AppState>,
    minutes: u32,
    generation: String,
) -> CmdResult<()> {
    if !(1..=MAX_RUN_MINUTES).contains(&minutes) {
        return Err(Error::Invalid(format!(
            "the workflow time limit must be between 1 and {MAX_RUN_MINUTES} minutes"
        )));
    }
    let ws = state.get_for(&generation)?;
    update(ws.vault.root(), |cfg| cfg.max_run_minutes = minutes)
}

const MAX_RUN_MINUTES: u32 = 24 * 60;

/// Called as Mosaic exits: ends every run in progress and records it as interrupted, since the
/// run's own thread won't get to.
pub fn on_exit(app: &AppHandle) {
    let stop = RunStop::Interrupted(QUIT_DURING.into());
    let stopped = app.state::<TesseraState>().stop_where(|_| true, &stop);
    let now = Local::now().timestamp();
    for (id, root) in stopped {
        let _ = update(&root, |cfg| {
            if let Some(run) = cfg
                .runs
                .iter_mut()
                .find(|r| r.id == id && r.status == "running")
            {
                run.status = stop.status().into();
                run.error = Some(stop.message());
                run.finished = Some(now);
                run.pid = None;
            }
        });
    }
}

/// Ends a run's process group: SIGTERM, and if `escalate`, SIGKILL 5 s later for whatever is
/// left. `launch` makes each run's process the leader of a group of its own, so this never reaches
/// Mosaic. A later attempt has a group of its own, with another id.
fn end_group(pgid: u32, escalate: bool) {
    let Ok(group) = libc::pid_t::try_from(pgid) else {
        return;
    };
    if group <= 1 {
        return;
    }
    // SAFETY: killpg only sends a signal.
    unsafe { libc::killpg(group, libc::SIGTERM) };
    if escalate {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            // SAFETY: as above; a group that is gone already makes it fail with ESRCH.
            unsafe { libc::killpg(group, libc::SIGKILL) };
        });
    }
}

/// Whether a process with this id exists.
fn process_alive(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    // SAFETY: signal 0 only checks that the process exists.
    let found = unsafe { libc::kill(pid, 0) } == 0;
    found || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

// Only the app changes the chain-depth limit: `mosaic_core::tessera` has no setter, so another
// process (an MCP client) can't raise its own limit.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_set_max_chain_depth(
    state: State<AppState>,
    depth: u8,
    generation: String,
) -> CmdResult<()> {
    if depth > 10 {
        return Err(Error::Invalid(
            "workflow chain depth must be between 0 and 10".into(),
        ));
    }
    let ws = state.get_for(&generation)?;
    update(ws.vault.root(), |cfg| cfg.max_chain_depth = depth)
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_run(
    app: AppHandle,
    state: State<AppState>,
    name: String,
    reply: Option<String>,
    generation: String,
) -> CmdResult<u64> {
    let ws = state.get_for(&generation)?;
    start_agent(&app, &ws, &name, RunCause::Manual { reply })
}

#[derive(serde::Serialize, specta::Type)]
pub struct RunOnStarted {
    id: u64,
    /// The workflow is busy: this run starts when it is free.
    waiting: bool,
}

/// Runs a workflow on one note, text selection or Board task, as soon as the workflow is free.
/// `generation` is the activation the person chose the item in; `reply` answers the workflow's `ask`.
#[tauri::command(async)]
#[specta::specta]
pub fn tessera_run_on(
    app: AppHandle,
    state: State<AppState>,
    name: String,
    subject: RunSubject,
    reply: Option<String>,
    generation: String,
) -> CmdResult<RunOnStarted> {
    // The activation the person chose the item in: refused (`stale_session`) after a switch.
    let ws = state.get_for(&generation)?;
    let agent = ws.agent(&name)?;
    if let Some(error) = trigger_error(&agent) {
        return Err(Error::Invalid(error));
    }
    check_run_on(&agent, &subject)?;
    // Before anything is recorded: without them the run could only fail.
    programs()?;
    let subject = check_subject(&ws, normalized(subject))?;
    let id = app
        .state::<TesseraState>()
        .queue_on(ws.vault.root(), &agent, subject, reply)?;
    let _ = app.emit("tessera-changed", ());
    drain_queue(&app, &ws);
    // If the record can't be read now, the queue couldn't start it either.
    let waiting = config(ws.vault.root()).map_or(true, |cfg| {
        cfg.runs.iter().any(|r| r.id == id && r.status == "queued")
    });
    Ok(RunOnStarted { id, waiting })
}

/// A waiting run's path is compared with those of later moves, which are normalized. A path that
/// isn't valid is left for `check_subject` to refuse.
fn normalized(mut subject: RunSubject) -> RunSubject {
    if let RunSubject::Note { path } | RunSubject::Selection { path, .. } = &mut subject
        && let Ok(normal) = mosaic_core::vault::normalize(path)
    {
        *path = normal;
    }
    subject
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_cancel_waiting(
    app: AppHandle,
    state: State<AppState>,
    id: u64,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    app.state::<TesseraState>()
        .cancel_waiting(ws.vault.root(), id)?;
    let _ = app.emit("tessera-changed", ());
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub fn tessera_test_event(
    app: AppHandle,
    state: State<AppState>,
    name: String,
    path: String,
    generation: String,
) -> CmdResult<u64> {
    let ws = state.get_for(&generation)?;
    let agent = ws.agent(&name)?;
    ws.files.read(&path)?;
    check_event_note(&ws, &path)?;
    let trigger = agent
        .on
        .iter()
        .find(|raw| EventTrigger::parse(raw).is_ok_and(|event| event.matches_created(&path)))
        .cloned()
        .ok_or_else(|| Error::Invalid(format!("{path} doesn't match this workflow's events")))?;
    let chain = Chain {
        id: new_id(&app, "test"),
        depth: 0,
    };
    start_agent(
        &app,
        &ws,
        &name,
        RunCause::Event {
            trigger,
            path,
            chain,
            test: true,
        },
    )
}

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
fn moves_in(ws: &mosaic_core::Workspace, paths: &[String]) -> Vec<(String, String)> {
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
struct VaultFiles<'a>(&'a mosaic_core::Workspace);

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

fn recent_mosaic_move_source(ws: &mosaic_core::Workspace, path: &str) -> Option<(String, bool)> {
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
fn guarded(turn: impl FnOnce()) {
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
struct External {
    /// Requests the queue refused (chain-depth limit, repeats, full queue): agent, cause, reason.
    skipped: Vec<(String, RunCause, String)>,
    /// Requests were taken or another process changed a pause.
    changed: bool,
    /// Something paused before can run now.
    resumed: bool,
}

impl TesseraState {
    /// Takes the pending run requests into the event queue and compares the pauses with the ones
    /// seen last time. Reads the state file only when it was written since.
    fn observe_external(&self, root: &Path) -> External {
        let mut external = External::default();
        let Ok(state) = store(root) else {
            return external;
        };
        for request in core::take_run_requests(&state).unwrap_or_default() {
            external.changed = true;
            let agent = request.agent.clone();
            if let Err(refused) = self.queue_requested(root, request) {
                let (cause, reason) = *refused;
                external.skipped.push((agent, cause, reason));
            }
        }
        let modified = state.tessera_modified();
        let mut control = lock(&self.control);
        let unchanged = control
            .as_ref()
            .is_some_and(|(r, _, m)| r == root && *m == modified);
        if !unchanged && let Ok(cfg) = state.tessera() {
            let next = Control::of(&cfg);
            if let Some((r, previous, _)) = control.as_ref()
                && r == root
                && previous != &next
            {
                external.changed = true;
                external.resumed = previous.resumed(&next);
            }
            *control = Some((root.to_path_buf(), next, modified));
        }
        external
    }

    /// Queues a requested run, checked against the chain-depth limit as it is now.
    fn queue_requested(
        &self,
        root: &Path,
        request: core::RunRequest,
    ) -> Result<(), Box<(RunCause, String)>> {
        let expired = request.expired(Local::now().timestamp());
        let cause = RunCause::Requested {
            chain: request.chain.into(),
            request: request.id,
        };
        if expired {
            return Err(Box::new((
                cause,
                "Requested while Mosaic wasn't running this vault's workflows.".into(),
            )));
        }
        let cfg = config(root).map_err(|e| Box::new((cause.clone(), e.to_string())))?;
        let reason = lock(&self.events).queue.enqueue(
            QueuedRun {
                root: root.to_path_buf(),
                agent: request.agent,
                cause: cause.clone(),
            },
            cfg.max_chain_depth,
            Instant::now(),
        );
        reason.map_or(Ok(()), |reason| Err(Box::new((cause, reason))))
    }

    /// Takes the oldest queued run allowed to start now, and reserves its workflow in the same
    /// step, so no other start can come in between. Pauses are re-read from the shared state each
    /// time, so a pause another process wrote holds the queue.
    fn take_next(&self, root: &Path) -> Option<(QueuedRun, Reservation)> {
        let cfg = config(root).ok()?;
        let mut running = lock(&self.running);
        let mut events = lock(&self.events);
        let job = events.queue.next(root, &cfg, |root, agent| {
            running.contains(&running_key(root, agent))
        })?;
        let key = running_key(&job.root, &job.agent);
        running.insert(key.clone());
        let reservation = Reservation {
            running: self.running.clone(),
            key,
        };
        Some((job, reservation))
    }

    /// Reserves a workflow for a run that doesn't go through the queue. `None` if it is running.
    fn reserve(&self, root: &Path, agent: &str) -> Option<Reservation> {
        let key = running_key(root, agent);
        lock(&self.running)
            .insert(key.clone())
            .then(|| Reservation {
                running: self.running.clone(),
                key,
            })
    }

    fn run_id(&self) -> u64 {
        (Local::now().timestamp_millis() as u64) * 1_000
            + self.next.fetch_add(1, Ordering::SeqCst) % 1_000
    }

    /// Records a run a person started on `subject` as waiting, and queues it. If the queue refuses
    /// it, the record goes again and the reason is the error.
    fn queue_on(
        &self,
        root: &Path,
        agent: &Agent,
        subject: RunSubject,
        reply: Option<String>,
    ) -> CmdResult<u64> {
        let id = self.run_id();
        let cause = RunCause::On {
            run: id,
            subject,
            reply,
            chain: Chain {
                id: format!("run-{id}"),
                depth: 0,
            },
        };
        let record = AgentRun {
            model: agent.model.clone(),
            attempts: 0,
            status: "queued".into(),
            ..run_record(
                id,
                &agent.name,
                &agent.title,
                &cause,
                Local::now().timestamp(),
            )
        };
        // Not trimmed until the run leaves the queue, so a refused one costs no old record.
        let max_depth = update(root, |cfg| {
            cfg.runs.insert(0, record);
            cfg.max_chain_depth
        })?;
        let refused = {
            let mut events = lock(&self.events);
            if events.root == root {
                let job = QueuedRun {
                    root: root.to_path_buf(),
                    agent: agent.name.clone(),
                    cause,
                };
                events.queue.enqueue(job, max_depth, Instant::now())
            } else {
                Some(VAULT_CHANGED.into())
            }
        };
        if let Some(reason) = refused {
            let _ = update(root, |cfg| cfg.runs.retain(|run| run.id != id));
            return Err(Error::Invalid(reason));
        }
        Ok(id)
    }

    /// Cancels a run that is still waiting. The record decides: if a start has just taken the job,
    /// that start finds the record cancelled and stops.
    fn cancel_waiting(&self, root: &Path, id: u64) -> CmdResult<()> {
        if !leave_queue(root, id, |run| end_waiting(run, "cancelled", None))? {
            return Err(Error::Invalid("This run has already started.".into()));
        }
        lock(&self.events).queue.cancel(root, id);
        Ok(())
    }

    /// Records that a run starts now and returns its id; the process may start only after this. A
    /// waiting run is checked again and leaves the queue here, unless it was cancelled or skipped
    /// first. `cause` gets a task's current title.
    fn begin(
        &self,
        ws: &mosaic_core::Workspace,
        agent: &Agent,
        cause: &mut RunCause,
    ) -> CmdResult<u64> {
        let root = ws.vault.root();
        let waiting = match cause {
            RunCause::On { run, subject, .. } => {
                *subject = check_subject(ws, subject.clone())?;
                Some(*run)
            }
            // The folder rules may have changed while the run waited.
            RunCause::Event { path, .. } => {
                check_event_note(ws, path)?;
                None
            }
            _ => None,
        };
        let id = waiting.unwrap_or_else(|| self.run_id());
        let record = AgentRun {
            model: agent.model.clone(),
            pid: Some(std::process::id()),
            ..run_record(
                id,
                &agent.name,
                &agent.title,
                cause,
                Local::now().timestamp(),
            )
        };
        // Live before its record says running, so reopening the vault meanwhile never ends it.
        lock(&self.procs).insert(
            id,
            Proc {
                root: root.to_path_buf(),
                pgid: None,
                stop: None,
            },
        );
        let recorded = if waiting.is_none() {
            update(root, |cfg| {
                cfg.runs.insert(0, record);
                core::trim_runs(&mut cfg.runs);
            })
        } else {
            leave_queue(root, id, |run| *run = record).and_then(|left| {
                if left {
                    Ok(())
                } else {
                    Err(Error::Invalid("This run is no longer waiting.".into()))
                }
            })
        };
        if let Err(error) = recorded {
            lock(&self.procs).remove(&id);
            return Err(error);
        }
        Ok(id)
    }

    /// `enter_vault` with the vault's files still to be listed: events are held until `seeded` is
    /// called with the returned ticket. Also returns the automatic runs that were waiting, which
    /// won't start now (see `enter_vault`).
    fn enter_vault_seeding(&self, root: &Path) -> (u64, Vec<QueuedRun>) {
        let dropped = self.enter_vault(root, HashSet::new());
        let ticket = self.next.fetch_add(1, Ordering::SeqCst);
        lock(&self.events).seeding = Some(ticket);
        (ticket, dropped)
    }

    /// The vault's files as listed for activation `ticket`; ignored when another activation (of this
    /// vault or another) came since. Whether it was taken.
    fn seeded(
        &self,
        root: &Path,
        ticket: u64,
        mut known: HashSet<String>,
        vault: &impl VaultView,
    ) -> bool {
        let mut events = lock(&self.events);
        if events.root != root || events.seeding != Some(ticket) {
            return false;
        }
        // Made while the vault was listed, possibly after their folder was: existing notes too.
        for path in std::mem::take(&mut events.seen_while_seeding) {
            if vault.is_dir(&path) {
                known.extend(vault.files_under(&path));
            } else if vault.exists(&path) {
                known.insert(path);
            }
        }
        events.known = known;
        events.seeding = None;
        true
    }

    fn is_live(&self, id: u64) -> bool {
        lock(&self.procs).contains_key(&id)
    }

    /// Why the run must end, if it must.
    fn stop_of(&self, id: u64) -> Option<RunStop> {
        lock(&self.procs).get(&id).and_then(|p| p.stop.clone())
    }

    /// Asks a run in progress to end, and signals its process group if an attempt is running.
    /// False if it isn't running here or was asked already.
    fn stop_run(&self, id: u64, stop: RunStop) -> bool {
        let pgid = {
            let mut procs = lock(&self.procs);
            match procs.get_mut(&id) {
                Some(proc) if proc.stop.is_none() => {
                    proc.stop = Some(stop);
                    proc.pgid
                }
                _ => return false,
            }
        };
        if let Some(pgid) = pgid {
            end_group(pgid, true);
        }
        true
    }

    /// Stops every run `which` accepts. Returns the ones it stopped, with their vault.
    fn stop_where(&self, which: impl Fn(&Proc) -> bool, stop: &RunStop) -> Vec<(u64, PathBuf)> {
        let chosen: Vec<(u64, PathBuf)> = lock(&self.procs)
            .iter()
            .filter(|(_, proc)| proc.stop.is_none() && which(proc))
            .map(|(id, proc)| (*id, proc.root.clone()))
            .collect();
        chosen
            .into_iter()
            .filter(|(id, _)| self.stop_run(*id, stop.clone()))
            .collect()
    }

    /// Keeps an attempt's process group. If the run was stopped meanwhile, it is signalled now.
    fn attach(&self, id: u64, pgid: u32) {
        let stopped = {
            let mut procs = lock(&self.procs);
            let Some(proc) = procs.get_mut(&id) else {
                return;
            };
            proc.pgid = Some(pgid);
            proc.stop.is_some()
        };
        if stopped {
            end_group(pgid, true);
        }
    }

    fn detach(&self, id: u64) {
        if let Some(proc) = lock(&self.procs).get_mut(&id) {
            proc.pgid = None;
        }
    }

    /// Makes `root` the vault whose events and queue count, and records as skipped the runs that
    /// were waiting in the vault being left, or in this one when Mosaic last closed it. Runs going
    /// on in another vault are stopped, and records this vault's runs left `running` end as
    /// interrupted.
    /// Returns the automatic runs that were waiting, which won't start now.
    fn enter_vault(&self, root: &Path, known: HashSet<String>) -> Vec<QueuedRun> {
        self.stop_where(
            |proc| proc.root != root,
            &RunStop::Interrupted(LEFT_DURING.into()),
        );
        let _ = update(root, |cfg| {
            core::reclaim_running(
                cfg,
                Local::now().timestamp(),
                std::process::id(),
                |id| self.is_live(id),
                process_alive,
            )
        });
        // Before the switch, when nothing can be queued for a vault that isn't open yet.
        skip_waiting(root, |_| true);
        let (left, dropped, automatic) = {
            let mut events = lock(&self.events);
            let dropped = events.queue.drop_waiting();
            let automatic = events.queue.drop_automatic();
            let entered = EventState {
                root: root.to_path_buf(),
                known,
                ..EventState::default()
            };
            (
                std::mem::replace(&mut *events, entered).root,
                dropped,
                automatic,
            )
        };
        if left == root {
            // The same vault again: new runs may be waiting already, so only the dropped ones.
            skip_waiting(root, |id| dropped.iter().any(|(_, run)| *run == id));
        } else if !left.as_os_str().is_empty() {
            // Nothing more can be queued there. This includes a run taken but not yet started.
            skip_waiting(&left, |_| true);
        }
        automatic
    }

    /// Makes waiting runs and their records follow a move (normalized paths). Returns whether any
    /// did.
    fn follow_move(&self, root: &Path, from: &str, to: &str) -> bool {
        let mut events = lock(&self.events);
        let moved = events.queue.retarget(root, from, to);
        if moved.is_empty() {
            return false;
        }
        // Still under the lock, so two moves in a row are stored in the same order.
        let _ = update(root, |cfg| {
            for (id, subject) in &moved {
                if let Some(run) = cfg.runs.iter_mut().find(|run| run.id == *id) {
                    run.trigger = Some(subject.label());
                    run.subject = Some(core::subject_record(subject));
                }
            }
        });
        true
    }
}

fn tick(app: &AppHandle, startup: bool) {
    let Ok(ws) = app.state::<AppState>().get() else {
        return;
    };
    let root = ws.vault.root().to_path_buf();
    let now = Local::now();
    let Ok(state) = store(&root) else {
        return;
    };
    // The heartbeat rewrites the small control file only, never the run history.
    let Ok(cfg) = state.update_tessera_control(|cfg| {
        let previous = cfg.clone();
        cfg.last_checked = mosaic_core::schedule::next_check(cfg.last_checked, now.timestamp());
        previous
    }) else {
        return;
    };
    let agents = approval::approved_only(&ws, &state, ws.agents().unwrap_or_default());
    for (name, cause) in scheduled_runs(&agents, &cfg, now, startup) {
        // An occurrence that can't start (still running, Claude Code missing) leaves a record.
        if let Err(error) = start_agent(app, &ws, &name, cause.clone()) {
            record_skips(
                app,
                &root,
                vec![Skip {
                    agent: name,
                    cause,
                    reason: error.to_string(),
                }],
            );
        }
    }
}

fn new_id(app: &AppHandle, prefix: &str) -> String {
    let state = app.state::<TesseraState>();
    format!(
        "{prefix}-{}-{}",
        Local::now().timestamp_millis(),
        state.next.fetch_add(1, Ordering::SeqCst)
    )
}

/// Queues the `created in` runs of a new note. Runs that won't happen (paused, refused by the
/// queue) go into `skips`, for the caller to record together.
fn dispatch_created(
    app: &AppHandle,
    ws: &Arc<mosaic_core::Workspace>,
    path: &str,
    chain: Chain,
    skips: &mut Vec<Skip>,
) {
    let Ok(cfg) = config(ws.vault.root()) else {
        return;
    };
    let Ok(state) = store(ws.vault.root()) else {
        return;
    };
    // A note hidden from AI starts nothing: the run would be told its path.
    if check_event_note(ws, path).is_err() {
        return;
    }
    for agent in approval::approved_only(ws, &state, ws.agents().unwrap_or_default()) {
        let Some(trigger) = agent
            .on
            .iter()
            .find(|raw| EventTrigger::parse(raw).is_ok_and(|event| event.matches_created(path)))
        else {
            continue;
        };
        let cause = RunCause::Event {
            trigger: trigger.clone(),
            path: path.to_string(),
            chain: chain.clone(),
            test: false,
        };
        // Events while paused are dropped, not kept for the resume: a pause means "don't react".
        let reason = if cfg.paused || cfg.paused_agents.contains(&agent.name) {
            Some(PAUSED_EVENT.to_string())
        } else {
            let state = app.state::<TesseraState>();
            let mut events = lock(&state.events);
            events.queue.enqueue(
                QueuedRun {
                    root: ws.vault.root().to_path_buf(),
                    agent: agent.name.clone(),
                    cause: cause.clone(),
                },
                cfg.max_chain_depth,
                Instant::now(),
            )
        };
        if let Some(reason) = reason {
            skips.push(Skip {
                agent: agent.name,
                cause,
                reason,
            });
        }
    }
}

/// Starts every queued run that may start now. Call it with no lock held.
fn drain_queue(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
    let root = ws.vault.root();
    while let Some((job, reservation)) = app.state::<TesseraState>().take_next(root) {
        let started = match queued_agent(ws, &job) {
            Ok(agent) => spawn(app, ws, agent, job.cause.clone(), reservation),
            Err(error) => {
                drop(reservation);
                Err(error)
            }
        };
        // A failed start freed its workflow again: the next turn finds what that lets run.
        let Err(error) = started else { continue };
        if matches!(job.cause, RunCause::On { .. }) {
            not_started(root, &job.cause, &error);
            let _ = app.emit("tessera-changed", ());
        } else {
            record_skipped(app, root, &job.agent, &job.cause, error.to_string());
        }
    }
}

/// The workflow of a queued run, as it is now, if it may still run this job.
fn queued_agent(ws: &mosaic_core::Workspace, job: &QueuedRun) -> CmdResult<Agent> {
    let agent = if matches!(job.cause, RunCause::On { .. }) {
        ws.agents()?
            .into_iter()
            .find(|agent| agent.name == job.agent)
            .ok_or_else(|| Error::Invalid("This workflow was deleted.".into()))?
    } else {
        ws.agent(&job.agent)?
    };
    if let Some(error) = trigger_error(&agent) {
        return Err(Error::Invalid(error));
    }
    if let RunCause::On { subject, .. } = &job.cause {
        check_run_on(&agent, subject)?;
    }
    Ok(agent)
}

/// Records why a person's waiting run couldn't start, unless it was cancelled or skipped already.
fn not_started(root: &Path, cause: &RunCause, error: &Error) {
    if let RunCause::On { run, .. } = cause {
        let _ = leave_queue(root, *run, |record| {
            end_waiting(record, "skipped", Some(error.to_string()));
        });
    }
}

/// The record of a run starting now.
fn run_record(id: u64, agent: &str, title: &str, cause: &RunCause, started: i64) -> AgentRun {
    let (subject, reply) = match cause {
        RunCause::On { subject, reply, .. } => (Some(core::subject_record(subject)), reply.clone()),
        RunCause::Manual { reply } => (None, reply.clone()),
        _ => (None, None),
    };
    AgentRun {
        id,
        agent: agent.into(),
        title: title.into(),
        started,
        finished: None,
        late: cause.late(),
        trigger: Some(cause.label()),
        trigger_path: cause.path().map(str::to_string),
        chain_id: cause.chain().map(|c| c.id.clone()),
        chain_depth: cause.chain().map(|c| c.depth),
        model: None,
        attempts: 1,
        status: "running".into(),
        answer: String::new(),
        error: None,
        proposals: 0,
        changes: Vec::new(),
        changed_paths: Vec::new(),
        proposal_ids: Vec::new(),
        transcript: RunTranscript::default(),
        subject,
        reply,
        pid: None,
        warnings: None,
    }
}

/// A run that won't happen, and why.
struct Skip {
    agent: String,
    cause: RunCause,
    reason: String,
}

fn record_skipped(app: &AppHandle, root: &Path, agent: &str, cause: &RunCause, reason: String) {
    record_skips(
        app,
        root,
        vec![Skip {
            agent: agent.into(),
            cause: cause.clone(),
            reason,
        }],
    );
}

/// Records runs that won't happen: one record per workflow and reason, naming how many and the
/// first notes, in one write and one event. A burst of new notes costs a few records, not hundreds.
fn record_skips(app: &AppHandle, root: &Path, skips: Vec<Skip>) {
    if skips.is_empty() {
        return;
    }
    let ws = app.state::<AppState>().get().ok();
    let title = |agent: &str| {
        ws.as_ref()
            .and_then(|ws| ws.agent(agent).ok())
            .map(|a| a.title)
            .unwrap_or_else(|| agent.to_string())
    };
    let now = Local::now().timestamp();
    let records: Vec<AgentRun> = group_skips(skips)
        .into_iter()
        .map(|(skip, count, paths)| {
            let id = app.state::<TesseraState>().run_id();
            skipped_record(id, &title(&skip.agent), &skip, count, &paths, now)
        })
        .collect();
    let _ = update(root, |cfg| {
        for record in records {
            cfg.runs.insert(0, record);
        }
        core::trim_runs(&mut cfg.runs);
    });
    let _ = app.emit("tessera-changed", ());
}

/// Skips grouped by workflow and reason, in order: the first of each, how many, and their notes.
fn group_skips(skips: Vec<Skip>) -> Vec<(Skip, usize, Vec<String>)> {
    let mut groups: Vec<(Skip, usize, Vec<String>)> = Vec::new();
    for skip in skips {
        let path = skip.cause.path().map(str::to_string);
        match groups
            .iter_mut()
            .find(|(first, ..)| first.agent == skip.agent && first.reason == skip.reason)
        {
            Some((_, count, paths)) => {
                *count += 1;
                paths.extend(path);
            }
            None => groups.push((skip, 1, path.into_iter().collect())),
        }
    }
    groups
}

/// The record of one group of skipped runs.
fn skipped_record(
    id: u64,
    title: &str,
    skip: &Skip,
    count: usize,
    paths: &[String],
    now: i64,
) -> AgentRun {
    let mut error = skip.reason.clone();
    if count > 1 {
        let shown: Vec<&str> = paths.iter().take(3).map(String::as_str).collect();
        let more = paths.len().saturating_sub(shown.len());
        error.push_str(&format!(" ({count} runs"));
        if !shown.is_empty() {
            error.push_str(&format!(": {}", shown.join(", ")));
            if more > 0 {
                error.push_str(&format!(" and {more} more"));
            }
        }
        error.push(')');
    }
    AgentRun {
        finished: Some(now),
        trigger: Some(match &skip.cause {
            RunCause::Event { trigger, .. } => trigger.clone(),
            other => other.label(),
        }),
        attempts: 0,
        status: "skipped".into(),
        error: Some(error),
        ..run_record(id, &skip.agent, title, &skip.cause, now)
    }
}

/// Starts a run that doesn't wait: Run now, a schedule or a test event. Refused while the workflow
/// runs.
fn start_agent(
    app: &AppHandle,
    ws: &Arc<mosaic_core::Workspace>,
    name: &str,
    cause: RunCause,
) -> CmdResult<u64> {
    let agent = ws.agent(name)?;
    if let Some(error) = trigger_error(&agent) {
        return Err(Error::Invalid(error));
    }
    let Some(reservation) = app
        .state::<TesseraState>()
        .reserve(ws.vault.root(), &agent.name)
    else {
        return Err(Error::Invalid(format!(
            "{} is already running",
            agent.title
        )));
    };
    let started = spawn(app, ws, agent, cause, reservation);
    if started.is_err() {
        // The workflow was held for a moment, so a queued run may have been passed over.
        drain_queue(app, ws);
    }
    started
}

/// Starts the run's thread, which keeps `reservation` until the run ends. On an error nothing was
/// started and the reservation is released: the caller drains the queue.
fn spawn(
    app: &AppHandle,
    ws: &Arc<mosaic_core::Workspace>,
    agent: Agent,
    mut cause: RunCause,
    reservation: Reservation,
) -> CmdResult<u64> {
    // Every start ends here, queued or not: the definition as it is now must be allowed.
    let agent = approval::runnable(ws, &store(ws.vault.root())?, agent, &cause)?;
    let (claude, mosaic) = programs()?;
    let _ = ws.mirror_agents();
    let root = ws.vault.root().to_path_buf();
    let id = app.state::<TesseraState>().begin(ws, &agent, &mut cause)?;
    let date = run_date(ws, Local::now().fixed_offset());
    let _ = app.emit("tessera-changed", ());
    let minutes = config(&root).map_or(mosaic_core::settings::DEFAULT_RUN_MINUTES, |cfg| {
        cfg.max_run_minutes.max(1)
    });

    let handle = app.clone();
    std::thread::spawn(move || {
        let ended = watchdog(&handle, id, minutes);
        // A run with the shell starts in a folder of its own, removed once the run has ended.
        let folder = shell_allowed(&agent, &cause).then(|| RunFolder::create(id));
        let completed = run_with_retry(&mut DesktopRun {
            app: &handle,
            root: &root,
            claude: &claude,
            mosaic: &mosaic,
            agent: &agent,
            cause: &cause,
            id,
            folder: folder.as_ref(),
            date: &date,
        });
        drop(folder);

        drop(ended);
        let _ = update(&root, |cfg| {
            if let Some(run) = cfg.runs.iter_mut().find(|r| r.id == id) {
                completed.apply_to(run, Local::now().timestamp());
                run.pid = None;
            }
        });
        let tessera = handle.state::<TesseraState>();
        lock(&tessera.procs).remove(&id);
        lock(&tessera.transcripts).remove(&id);
        drop(reservation);
        let _ = handle.emit("tessera-changed", ());
        if let Ok(ws) = handle.state::<AppState>().get()
            && ws.vault.root() == root
        {
            drain_queue(&handle, &ws);
        }
    });
    Ok(id)
}

/// Stops the run once it has gone on for `minutes`, across all its attempts, unless the returned
/// sender is dropped first (the run ended).
fn watchdog(app: &AppHandle, id: u64, minutes: u32) -> std::sync::mpsc::Sender<()> {
    let app = app.clone();
    let limit = Duration::from_secs(u64::from(minutes) * 60);
    time_limit(limit, move || {
        if app
            .state::<TesseraState>()
            .stop_run(id, RunStop::TimedOut(minutes))
        {
            let _ = app.emit("tessera-changed", ());
        }
    })
    .0
}

/// Calls `expired` after `limit`, unless the returned sender is dropped first.
fn time_limit(
    limit: Duration,
    expired: impl FnOnce() + Send + 'static,
) -> (std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>) {
    let (ended, wait) = std::sync::mpsc::channel::<()>();
    let thread = std::thread::spawn(move || {
        if wait.recv_timeout(limit) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            expired();
        }
    });
    (ended, thread)
}

fn update_attempts(root: &Path, id: u64, attempts: u8) {
    let _ = update(root, |cfg| {
        if let Some(run) = cfg.runs.iter_mut().find(|r| r.id == id) {
            run.attempts = attempts;
        }
    });
}

/// What a workflow run starting `now` is told about it: the date and time, and today's daily note.
fn run_date(ws: &mosaic_core::Workspace, now: chrono::DateTime<chrono::FixedOffset>) -> String {
    date_prompt(&now, run_daily_note(ws, now.date_naive()).as_ref())
}

/// Today's daily note for a run's prompt: the preferred one of the notes for `day` that AI may
/// see, else where the app would create it. `None` (no daily-note sentence at all) when that place
/// is hidden from AI, or the rules or preferences can't be read: a run never learns of a hidden note.
fn run_daily_note(ws: &mosaic_core::Workspace, day: chrono::NaiveDate) -> Option<DailyNotes> {
    let preferences = ws.vault_preferences().ok()?;
    let rules = store(ws.vault.root())
        .and_then(|state| state.rules())
        .ok()?;
    // While a ruled folder is missing (see `rule_folder_vanished`), every note counts as hidden.
    if ws.rule_folder_vanished(&rules) {
        return None;
    }
    let existing = ws
        .daily_notes_of(day)
        .ok()?
        .into_iter()
        .find(|path| !chat::hidden_from_ai(ws, Some(&rules), path));
    let daily = DailyNotes::new(&preferences, day, existing);
    if !daily.exists {
        // Not there yet, so `hidden_from_ai` can't resolve it: check where it would be.
        let path = mosaic_core::vault::normalize(&daily.today).ok()?;
        if mosaic_core::vault::is_hidden_path(&path)
            || mosaic_core::settings::access_for(&rules, &path)
                == Some(mosaic_core::settings::Access::Hidden)
        {
            return None;
        }
    }
    Some(daily)
}

/// What the run is asked to do, with `date` (`run_date`) in its first section. The subject is a
/// section of its own, after the person's words: it is data, not something they said.
fn run_prompt(agent: &Agent, cause: &RunCause, date: &str) -> String {
    let request: Vec<String> = [cause.request(), question_prompt(agent, cause)]
        .into_iter()
        .flatten()
        .collect();
    let mut prompt =
        mosaic_core::agents::agent_prompt_with(agent, Some(&request.join("\n\n")), Some(date));
    if let Some(subject) = subject_prompt(cause) {
        prompt.push_str(&format!("\n---\n\n{subject}\n"));
    }
    prompt
}

/// The working folder of a run with `shell: on`: new, empty and its own, never Mosaic's shared
/// one, so what its commands leave there (a `CLAUDE.md`, a `.claude/`) configures no later run.
/// Removed with what it holds when dropped, best effort; links in it are removed, not followed.
struct RunFolder(PathBuf);

impl RunFolder {
    fn create(run_id: u64) -> std::io::Result<Self> {
        Self::create_in(&std::env::temp_dir(), run_id)
    }

    fn create_in(parent: &Path, run_id: u64) -> std::io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        let dir = parent.join(format!(
            "mosaic-run-{run_id}-{}",
            uuid::Uuid::new_v4().simple()
        ));
        // `create`, not `create_all`: a path that is already there, even a link, is never reused.
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
        Ok(Self(dir))
    }
}

impl Drop for RunFolder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The arguments of the run's `mosaic mcp` server.
fn server_args(root: &Path, agent: &Agent) -> Vec<String> {
    let mut args = vec!["--vault".to_string(), root.display().to_string()];
    // Never `agents:`: a workflow run can't pause, resume or start workflows. With `=`, an entry
    // starting with "-" is still taken as the value, not refused as an option.
    for entry in core::workflow_may_change(agent) {
        args.push(format!("--may-change={entry}"));
    }
    args.push("mcp".into());
    args
}

/// The arguments for the run's `claude`. `shell` only for a run `shell_allowed` lets have it.
fn run_args(
    mosaic: &Path,
    root: &Path,
    agent: &Agent,
    cause: &RunCause,
    run_id: u64,
    shell: bool,
) -> Result<Vec<String>, String> {
    let vault_name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let args = server_args(root, agent);
    // The run's id lets a run this agent requests (M7b) continue this run's workflow chain.
    let env = serde_json::json!({ core::RUN_ENV: run_id.to_string() });
    let mcp = serde_json::json!({"mcpServers":{"mosaic":{"command":mosaic,"args":args,"env":env}}});
    let mut prompt = system_prompt(&vault_name);
    if cause.path().is_some() {
        prompt.push_str(&event_prompt());
    }
    if shell {
        prompt.push_str(&shell_prompt());
    }
    claude_args(&Launch {
        mcp_config: &mcp.to_string(),
        system_prompt: &prompt,
        // The web only when the workflow opts in (`web: true`), for every trigger.
        web: agent.web,
        // Shell commands only when it opts in (`shell: on`), and never for a new note.
        shell,
        model: agent.model.as_deref(),
        resume: None,
        // A shell run's folder is removed when it ends: nothing may stay behind for it under
        // `~/.claude/projects` (see `RUN_FOLDER_ENV` too).
        ephemeral: shell,
    })
}

/// The environment a shell run's `claude` gets on top of Mosaic's: no auto memory, which would
/// otherwise make `~/.claude/projects/<the run's folder>/memory` for a folder that is gone once the
/// run ends. With `--no-session-persistence` (`run_args`), Claude Code then keeps nothing about
/// the run's folder.
const RUN_FOLDER_ENV: &[(&str, &str)] = &[("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")];

/// `RUN_FOLDER_ENV` for a shell run, nothing for the others (they share Mosaic's own folder).
fn run_env(shell: bool) -> &'static [(&'static str, &'static str)] {
    if shell { RUN_FOLDER_ENV } else { &[] }
}

/// Starts the run's `claude` in `cwd`: Mosaic's own folder, or a shell run's `RunFolder`.
#[allow(clippy::too_many_arguments)]
fn launch(
    claude: &Path,
    mosaic: &Path,
    root: &Path,
    agent: &Agent,
    cause: &RunCause,
    run_id: u64,
    cwd: &Path,
    shell: bool,
    date: &str,
) -> Result<Child, String> {
    let args = run_args(mosaic, root, agent, cause, run_id, shell)?;
    let mut command = Command::new(claude);
    command.args(args).envs(run_env(shell).iter().copied());
    let mut child = command
        .current_dir(cwd)
        .env("PATH", chat::path_env())
        .env(
            mosaic_core::api::PROPOSAL_SESSION_ENV,
            uuid::Uuid::new_v4().to_string(),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("couldn't start Claude Code: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(run_prompt(agent, cause, date).as_bytes())
            .map_err(|e| format!("couldn't send the workflow prompt: {e}"))?;
    }
    Ok(child)
}

fn publish_transcript(app: &AppHandle, id: u64, transcript: &RunTranscript) {
    lock(&app.state::<TesseraState>().transcripts).insert(id, transcript.clone());
    let _ = app.emit("tessera-transcript", TranscriptChanged { run: id });
}

fn collect_child(
    app: &AppHandle,
    mut child: Child,
    run_id: u64,
    transcript: &mut RunTranscript,
) -> RunOutput {
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let err_tail = std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(mut e) = stderr {
            let _ = e.read_to_string(&mut s);
        }
        s
    });
    let tessera = app.state::<TesseraState>();
    tessera.attach(run_id, child.id());
    let mut output = RunOutput::default();
    let mut published = Instant::now() - Duration::from_secs(1);
    if let Some(out) = stdout {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            for event in parse_line(&line) {
                transcript.push(event.clone());
                output.apply(event);
                if published.elapsed() >= Duration::from_millis(250) {
                    publish_transcript(app, run_id, transcript);
                    published = Instant::now();
                }
            }
        }
    }
    let status = child.wait();
    tessera.detach(run_id);
    let stderr = err_tail.join().unwrap_or_default();
    output.finish();
    if let Some(stop) = tessera.stop_of(run_id) {
        output.error = Some(stop.message());
        output.stop = Some(stop);
        return output;
    }
    if output.error.is_none() && !status.is_ok_and(|s| s.success()) {
        let tail = stderr
            .trim()
            .lines()
            .rev()
            .take(4)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<Vec<_>>()
            .join("\n");
        output.error = Some(if tail.is_empty() {
            "Claude Code exited before completing the workflow".into()
        } else {
            tail
        });
    }
    output
}

/// Tauri/process/storage adapter; retry and result-transition decisions live in mosaic-core.
struct DesktopRun<'a> {
    app: &'a AppHandle,
    root: &'a Path,
    claude: &'a Path,
    mosaic: &'a Path,
    agent: &'a Agent,
    cause: &'a RunCause,
    id: u64,
    /// A run with the shell: its own working folder, or why it couldn't be made.
    folder: Option<&'a std::io::Result<RunFolder>>,
    /// What the run is told about the day it started (`run_date`).
    date: &'a str,
}

impl RunHost for DesktopRun<'_> {
    fn record_attempt(&mut self, attempt: u8) {
        update_attempts(self.root, self.id, attempt);
    }
    fn attempt(&mut self, transcript: &mut RunTranscript) -> RunOutput {
        if let Some(stop) = self.stop() {
            let mut output = RunOutput::failed(stop.message());
            output.stop = Some(stop);
            return output;
        }
        let cwd = match self.folder {
            None => chat::claude_dir().map_err(|e| e.to_string()),
            Some(Ok(folder)) => Ok(folder.0.clone()),
            Some(Err(e)) => Err(format!("couldn't make the run's working folder: {e}")),
        };
        cwd.and_then(|cwd| {
            launch(
                self.claude,
                self.mosaic,
                self.root,
                self.agent,
                self.cause,
                self.id,
                &cwd,
                self.folder.is_some(),
                self.date,
            )
        })
        .map(|child| collect_child(self.app, child, self.id, transcript))
        .unwrap_or_else(RunOutput::failed)
    }
    fn publish(&mut self, transcript: &RunTranscript) {
        publish_transcript(self.app, self.id, transcript);
    }
    /// Waits before a retry, but no longer once the run is stopped.
    fn wait(&mut self, delay: Duration) {
        let until = Instant::now() + delay;
        while Instant::now() < until && self.stop().is_none() {
            std::thread::sleep(Duration::from_millis(100).min(until - Instant::now()));
        }
    }
    fn stop(&mut self) -> Option<RunStop> {
        self.app.state::<TesseraState>().stop_of(self.id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosaic_core::settings::{Access, AgentRule};
    use mosaic_core::{Vault, Workspace, index::Index};

    /// The scheduler's state in a temporary folder for this test's thread, and another handle on
    /// it standing for a separate process (`mosaic mcp`).
    fn shared_store() -> (tempfile::TempDir, VaultState) {
        let dir = tempfile::tempdir().unwrap();
        TEST_STORE.with(|s| *s.borrow_mut() = Some(dir.path().to_path_buf()));
        let other = VaultState::in_dir(dir.path().to_path_buf()).unwrap();
        (dir, other)
    }

    fn request(agent: &str, id: u64) -> core::RunRequest {
        core::RunRequest {
            id,
            agent: agent.into(),
            requested: Local::now().timestamp(),
            parent_run: None,
            chain: core::RequestChain {
                id: format!("request-{id}"),
                depth: 1,
            },
        }
    }

    #[test]
    fn an_external_pause_holds_queued_runs_until_an_external_resume() {
        let (_dir, other) = shared_store();
        let root = Path::new("/vault");
        let tessera = TesseraState::default();
        tessera.observe_external(root);
        tessera.queue_requested(root, request("digest", 1)).unwrap();

        // Another process (`mosaic mcp`) pausing through the shared state.
        other.update_tessera(|cfg| cfg.paused = true).unwrap();
        let seen = tessera.observe_external(root);
        assert!(seen.changed && !seen.resumed);
        assert!(tessera.take_next(root).is_none());
        let events = tessera.events.lock().unwrap();
        assert_eq!(events.queue.count(root, "digest"), 1);
        drop(events);

        other.update_tessera(|cfg| cfg.paused = false).unwrap();
        // The file's timestamp may not move within the same instant; force a re-read.
        tessera.control.lock().unwrap().as_mut().unwrap().2 = None;
        let seen = tessera.observe_external(root);
        assert!(seen.changed && seen.resumed);
        let (job, _running) = tessera.take_next(root).unwrap();
        assert_eq!(job.agent, "digest");
        assert_eq!(job.cause.chain().unwrap().depth, 1);
    }

    #[test]
    fn an_external_agent_pause_holds_only_that_workflow() {
        let (_dir, other) = shared_store();
        let root = Path::new("/vault");
        let tessera = TesseraState::default();
        tessera.observe_external(root);
        other
            .update_tessera(|cfg| cfg.paused_agents.push("digest".into()))
            .unwrap();
        // A request taken while its workflow is paused waits in the queue.
        core::take_run_requests(&other).unwrap();
        other
            .update_run_requests(|list| {
                list.push(request("digest", 1));
                list.push(request("weekly", 2));
            })
            .unwrap();
        let seen = tessera.observe_external(root);
        assert!(seen.changed && seen.skipped.is_empty());
        let (job, _running) = tessera.take_next(root).unwrap();
        assert_eq!(job.agent, "weekly");
        assert!(tessera.take_next(root).is_none());
        assert_eq!(
            tessera.events.lock().unwrap().queue.count(root, "digest"),
            1
        );
    }

    #[test]
    fn requests_over_the_current_chain_limit_are_skipped() {
        let (_dir, other) = shared_store();
        let root = Path::new("/vault");
        // The limit was lowered after the request was made: the app checks it again.
        other.update_tessera(|cfg| cfg.max_chain_depth = 0).unwrap();
        other
            .update_run_requests(|list| list.push(request("digest", 1)))
            .unwrap();
        let tessera = TesseraState::default();
        let seen = tessera.observe_external(root);
        assert_eq!(seen.skipped.len(), 1);
        assert!(
            seen.skipped[0].2.contains("depth 1"),
            "{}",
            seen.skipped[0].2
        );
        assert!(tessera.take_next(root).is_none());
    }

    #[test]
    fn stale_requests_are_skipped_not_run() {
        let (_dir, other) = shared_store();
        let root = Path::new("/vault");
        let mut stale = request("digest", 1);
        stale.requested -= core::REQUEST_TTL_SECS + 1;
        other.update_run_requests(|list| list.push(stale)).unwrap();
        let tessera = TesseraState::default();
        let seen = tessera.observe_external(root);
        assert_eq!(seen.skipped.len(), 1);
        assert!(tessera.take_next(root).is_none());
    }

    #[test]
    fn a_panic_poisons_neither_the_scheduler_nor_its_locks() {
        let tessera = TesseraState::default();
        guarded(|| {
            let _events = lock(&tessera.events);
            let _running = lock(&tessera.running);
            panic!("a turn failed");
        });
        assert!(tessera.events.is_poisoned() && tessera.running.is_poisoned());
        // Every later use still works.
        assert!(tessera.reserve(Path::new("/vault"), "digest").is_some());
        assert_eq!(
            lock(&tessera.events)
                .queue
                .count(Path::new("/vault"), "digest"),
            0
        );
    }

    #[test]
    fn mosaic_renames_are_not_creation_events() {
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        ws.files.create("Daily/First.md", "# First").unwrap();
        assert!(recent_mosaic_move_source(&ws, "Daily/First.md").is_none());
        ws.files
            .rename("Daily/First.md", "Daily/Renamed.md", true)
            .unwrap();
        ws.refresh("Daily/Renamed.md").unwrap();
        assert_eq!(
            recent_mosaic_move_source(&ws, "Daily/Renamed.md"),
            Some(("Daily/First.md".into(), true))
        );

        ws.files.create("Inbox/Nested.md", "# Nested").unwrap();
        ws.files.rename("Inbox", "Archive", true).unwrap();
        ws.refresh("Archive/Nested.md").unwrap();
        assert_eq!(
            recent_mosaic_move_source(&ws, "Archive/Nested.md"),
            Some(("Inbox/Nested.md".into(), false))
        );
    }

    /// A vault with the workflow `digest` and the notes `A.md`, `B.md` and `Work/Plan.md`, open in a
    /// new `TesseraState`.
    struct Open {
        _state: tempfile::TempDir,
        _vault: tempfile::TempDir,
        stored: VaultState,
        ws: Workspace,
        agent: Agent,
        tessera: TesseraState,
    }

    impl Open {
        fn new() -> Self {
            let (_state, stored) = shared_store();
            let vault = tempfile::tempdir().unwrap();
            let ws = Workspace::new(
                Vault::open(vault.path()).unwrap(),
                Index::in_memory().unwrap(),
            );
            let folder = ws.vault_preferences().unwrap().agents_folder;
            for (path, text) in [
                (
                    format!("{folder}/digest.md").as_str(),
                    "---\nrun-on: [note, selection, task]\nask: Which language?\n---\nSummarize.",
                ),
                ("A.md", "# A"),
                ("B.md", "# B"),
                ("Work/Plan.md", "# Plan"),
            ] {
                ws.files.create(path, text).unwrap();
            }
            let agent = ws.agent("digest").unwrap();
            let tessera = TesseraState::default();
            tessera.enter_vault(ws.vault.root(), HashSet::new());
            Self {
                _state,
                _vault: vault,
                stored,
                ws,
                agent,
                tessera,
            }
        }
        fn root(&self) -> &Path {
            self.ws.vault.root()
        }
        fn queue(&self, subject: RunSubject) -> CmdResult<u64> {
            self.tessera
                .queue_on(self.root(), &self.agent, subject, None)
        }
        fn runs(&self) -> Vec<AgentRun> {
            self.stored.tessera().unwrap().runs
        }
        fn run(&self, id: u64) -> AgentRun {
            self.runs().into_iter().find(|r| r.id == id).unwrap()
        }
        fn waiting(&self) -> usize {
            let events = self.tessera.events.lock().unwrap();
            events.queue.count(self.root(), "digest")
        }
        fn take(&self) -> Option<(QueuedRun, Reservation)> {
            self.tessera.take_next(self.root())
        }
        /// What `drain_queue` does with a job, without the process.
        fn start(&self, job: &QueuedRun) -> CmdResult<u64> {
            let mut cause = job.cause.clone();
            let started = queued_agent(&self.ws, job)
                .and_then(|agent| self.tessera.begin(&self.ws, &agent, &mut cause));
            if let Err(error) = &started {
                not_started(self.root(), &job.cause, error);
            }
            started
        }
    }

    fn note(path: &str) -> RunSubject {
        RunSubject::Note { path: path.into() }
    }

    fn run_of(job: &QueuedRun) -> u64 {
        match job.cause {
            RunCause::On { run, .. } => run,
            _ => panic!("not started by a person"),
        }
    }

    #[test]
    fn a_refused_run_leaves_no_waiting_record() {
        let v = Open::new();
        let id = v.queue(note("A.md")).unwrap();
        let refused = v.queue(note("A.md")).unwrap_err();
        assert_eq!(refused.to_string(), "This is already waiting.");
        let runs = v.runs();
        assert_eq!(runs.len(), 1);
        assert_eq!((runs[0].id, runs[0].status.as_str()), (id, "queued"));
        assert_eq!(runs[0].trigger.as_deref(), Some("On A"));
        assert_eq!(v.waiting(), 1);
    }

    #[test]
    fn a_refused_run_costs_no_old_record() {
        let v = Open::new();
        let id = v.queue(note("A.md")).unwrap();
        let old = v.run(id);
        v.stored
            .update_tessera(|cfg| {
                cfg.runs.extend((1..100).map(|id| AgentRun {
                    id,
                    status: "done".into(),
                    ..old.clone()
                }))
            })
            .unwrap();
        v.queue(note("A.md")).unwrap_err();
        assert_eq!(v.runs().len(), 100);
    }

    #[test]
    fn cancelling_works_only_while_waiting() {
        let v = Open::new();
        let cancel = |id| v.tessera.cancel_waiting(v.root(), id);
        let started = "This run has already started.";
        let id = v.queue(note("A.md")).unwrap();
        cancel(id).unwrap();
        assert_eq!(v.run(id).status, "cancelled");
        assert!(v.run(id).finished.is_some());
        assert_eq!(v.waiting(), 0);
        assert_eq!(cancel(id).unwrap_err().to_string(), started);

        let id = v.queue(note("A.md")).unwrap();
        let (job, _running) = v.take().unwrap();
        v.start(&job).unwrap();
        assert_eq!(cancel(id).unwrap_err().to_string(), started);
        assert_eq!(v.run(id).status, "running");
        assert!(v.run(id).finished.is_none());
    }

    #[test]
    fn a_globally_paused_vault_still_starts_person_started_runs() {
        let v = Open::new();
        v.tessera
            .queue_requested(v.root(), request("digest", 1))
            .unwrap();
        v.stored.update_tessera(|cfg| cfg.paused = true).unwrap();
        let id = v.queue(note("A.md")).unwrap();
        let (job, running) = v.take().unwrap();
        assert_eq!(run_of(&job), id);
        drop(running);
        assert!(v.take().is_none());
        assert_eq!(v.waiting(), 1);
    }

    #[test]
    fn the_vault_listing_for_events_counts_only_for_its_own_activation() {
        let v = Open::new();
        let first = v.tessera.enter_vault_seeding(v.root()).0;
        assert!(lock(&v.tessera.events).seeding.is_some());
        // Reopened before the first listing finished: only the latest listing counts.
        let second = v.tessera.enter_vault_seeding(v.root()).0;
        let files = VaultFiles(&v.ws);
        assert!(!v.tessera.seeded(
            v.root(),
            first,
            HashSet::from(["Old.md".to_string()]),
            &files
        ));
        // Reported while the listing ran (a note made after its folder was listed): taken as existing.
        lock(&v.tessera.events).seen_while_seeding.extend([
            "B.md".to_string(),
            "Work".to_string(),
            "Gone.md".to_string(),
        ]);
        assert!(v.tessera.seeded(
            v.root(),
            second,
            HashSet::from(["A.md".to_string()]),
            &files
        ));
        {
            let events = lock(&v.tessera.events);
            assert!(events.seeding.is_none());
            assert!(events.seen_while_seeding.is_empty());
            let known: HashSet<String> = ["A.md", "B.md", "Work/Plan.md"].map(String::from).into();
            assert_eq!(events.known, known);
        }
        // Another vault opened meanwhile: a late listing is dropped.
        let third = v.tessera.enter_vault_seeding(v.root()).0;
        v.tessera.enter_vault(Path::new("/other"), HashSet::new());
        assert!(
            !v.tessera
                .seeded(v.root(), third, HashSet::new(), &VaultFiles(&v.ws))
        );
        assert!(lock(&v.tessera.events).seeding.is_none());
    }

    #[test]
    fn waiting_runs_are_skipped_when_the_vault_is_left_or_reopened() {
        let reason = "Mosaic was closed or switched vault before this could start.";
        let v = Open::new();
        let skipped = |id| {
            let run = v.run(id);
            assert_eq!(run.status, "skipped");
            assert_eq!(run.error.as_deref(), Some(reason));
            assert!(run.finished.is_some());
        };
        let running = v.queue(note("A.md")).unwrap();
        let (job, reservation) = v.take().unwrap();
        v.start(&job).unwrap();

        // Left for another vault, which has its own state: one run waits, one was just taken.
        std::fs::create_dir(v._state.path().join("other")).unwrap();
        drop(reservation);
        let taken = v.queue(note("A.md")).unwrap();
        let (job, _running) = v.take().unwrap();
        let waiting = v.queue(note("B.md")).unwrap();
        v.tessera.enter_vault(Path::new("/other"), HashSet::new());
        skipped(taken);
        skipped(waiting);
        assert!(v.start(&job).is_err());
        skipped(taken);
        assert_eq!(v.waiting(), 0);

        // Left over from when Mosaic was closed: found when the vault is opened again.
        let leftover = AgentRun {
            id: 7,
            status: "queued".into(),
            finished: None,
            error: None,
            ..v.run(waiting)
        };
        v.stored
            .update_tessera(|cfg| cfg.runs.insert(0, leftover))
            .unwrap();
        v.tessera.enter_vault(v.root(), HashSet::new());
        skipped(7);

        // Opened again while it is already open.
        let waiting = v.queue(note("B.md")).unwrap();
        v.tessera.enter_vault(v.root(), HashSet::new());
        skipped(waiting);
        assert_eq!(v.waiting(), 0);
        assert_eq!(v.run(running).status, "running");
        assert!(v.run(running).finished.is_none());
    }

    #[test]
    fn a_moved_note_or_folder_is_followed_while_waiting() {
        let v = Open::new();
        let id = v.queue(note("Work/Plan.md")).unwrap();
        let other = v.queue(note("A.md")).unwrap();
        let follow = |from: &str, to: &str| {
            v.ws.files.rename(from, to, true).unwrap();
            v.tessera.follow_move(v.root(), from, to)
        };
        assert!(follow("Work/Plan.md", "Work/Goals.md"));
        let run = v.run(id);
        let subject = run.subject.unwrap();
        assert_eq!(subject.path.as_deref(), Some("Work/Goals.md"));
        assert_eq!(subject.title, "Goals");
        assert_eq!(run.trigger.as_deref(), Some("On Goals"));
        assert_eq!(run.status, "queued");

        assert!(follow("Work", "Done"));
        assert!(!follow("B.md", "C.md"));
        let subject = v.run(id).subject.unwrap();
        assert_eq!(subject.path.as_deref(), Some("Done/Goals.md"));
        assert_eq!(v.run(other).trigger.as_deref(), Some("On A"));

        let (job, _running) = v.take().unwrap();
        assert!(
            matches!(&job.cause, RunCause::On { subject, .. } if *subject == note("Done/Goals.md"))
        );
        assert_eq!(v.start(&job).unwrap(), id);
        assert_eq!(v.run(id).status, "running");
    }

    #[test]
    fn folder_moves_and_their_undo_are_recognized() {
        let v = Open::new();
        let batch = ["Archive".to_string(), "Work".to_string()];
        assert!(moves_in(&v.ws, &batch).is_empty());
        v.ws.files.rename("Work", "Archive", true).unwrap();
        assert_eq!(
            moves_in(&v.ws, &batch),
            [("Work".to_string(), "Archive".to_string())]
        );
        let change = v.ws.files.history("Archive", 1).unwrap()[0].id;
        v.ws.files.undo(change).unwrap();
        assert_eq!(
            moves_in(&v.ws, &batch),
            [("Archive".to_string(), "Work".to_string())]
        );
        // Something new at the old path: what waits there now is not what moved.
        v.ws.files.create("Archive/New.md", "# New").unwrap();
        assert!(moves_in(&v.ws, &batch).is_empty());
    }

    #[test]
    fn moves_in_the_vault_are_not_creations_by_the_history() {
        let v = Open::new();
        let all = |ws: &Workspace| -> HashSet<String> {
            VaultFiles(ws).files_under("").into_iter().collect()
        };
        assert!(
            VaultFiles(&v.ws)
                .files_under("")
                .contains(&"Work/Plan.md".to_string())
        );
        let mut known = all(&v.ws);
        v.ws.files.rename("Work", "Archive", true).unwrap();
        let batch = ["Work".to_string(), "Archive".to_string()];
        let found = detect_creations(&batch, &mut known, &VaultFiles(&v.ws));
        assert!(found.created.is_empty());
        assert_eq!(found.moved, [("Work".to_string(), "Archive".to_string())]);
        assert_eq!(known, all(&v.ws));

        v.ws.files.rename("A.md", "Archive/A.md", true).unwrap();
        v.ws.files.create("Archive/New.md", "# New").unwrap();
        let batch = ["A.md", "Archive/A.md", "Archive/New.md"].map(String::from);
        let found = detect_creations(&batch, &mut known, &VaultFiles(&v.ws));
        assert_eq!(found.created, ["Archive/New.md"]);
        assert_eq!(
            found.moved,
            [("A.md".to_string(), "Archive/A.md".to_string())]
        );
    }

    #[test]
    fn taking_a_job_reserves_its_workflow() {
        let v = Open::new();
        let first = v.queue(note("A.md")).unwrap();
        let second = v.queue(note("B.md")).unwrap();
        let (job, running) = v.take().unwrap();
        assert_eq!(run_of(&job), first);
        assert!(v.tessera.reserve(v.root(), "digest").is_none());
        assert!(v.take().is_none());
        assert_eq!(v.waiting(), 1);
        drop(running);
        let (job, running) = v.take().unwrap();
        assert_eq!(run_of(&job), second);
        drop(running);
        // Run now holds the workflow the same way.
        let running = v.tessera.reserve(v.root(), "digest").unwrap();
        v.queue(note("A.md")).unwrap();
        assert!(v.take().is_none());
        drop(running);
        assert!(v.take().is_some());
    }

    #[test]
    fn a_cancelled_or_skipped_run_never_starts() {
        let v = Open::new();
        for status in ["cancelled", "skipped"] {
            let id = v.queue(note("A.md")).unwrap();
            let (job, _running) = v.take().unwrap();
            if status == "cancelled" {
                v.tessera.cancel_waiting(v.root(), id).unwrap();
            } else {
                v.tessera.enter_vault(v.root(), HashSet::new());
            }
            let before = v.run(id);
            assert_eq!(before.status, status);
            assert!(v.start(&job).is_err());
            let after = v.run(id);
            assert_eq!(after.status, status);
            assert_eq!(after.error, before.error);
            assert_eq!(after.finished, before.finished);
        }
    }

    #[test]
    fn a_waiting_run_is_checked_again_when_it_starts() {
        let skipped = |change: &dyn Fn(&Open), reason: &str| {
            let v = Open::new();
            let id = v.queue(note("Work/Plan.md")).unwrap();
            change(&v);
            let (job, _running) = v.take().unwrap();
            assert!(v.start(&job).is_err());
            let run = v.run(id);
            assert_eq!(run.status, "skipped");
            assert!(run.finished.is_some());
            let error = run.error.unwrap();
            assert!(error.starts_with(reason), "{error}");
        };
        skipped(
            &|v| std::fs::remove_file(v.root().join(&v.agent.path)).unwrap(),
            "This workflow was deleted.",
        );
        // Edited while the run waited: it no longer runs on notes.
        skipped(
            &|v| {
                let edited = "---\nrun-on: [selection, task]\n---\nSummarize.";
                std::fs::write(v.root().join(&v.agent.path), edited).unwrap();
            },
            "digest isn't set up to run on this",
        );
        skipped(
            &|v| std::fs::remove_file(v.root().join("Work/Plan.md")).unwrap(),
            "This note no longer exists.",
        );
        skipped(
            &|v| {
                let rule = AgentRule {
                    path: "Work".into(),
                    access: Access::Hidden,
                    written_as: None,
                };
                v.stored.set_rules(vec![rule]).unwrap();
            },
            "This is hidden from AI",
        );
        // Rules that can't be read are never taken for "no rules".
        skipped(
            &|v| std::fs::write(v._state.path().join("rules.json"), "{").unwrap(),
            "Mosaic can't read which folders are hidden from AI",
        );
    }

    #[test]
    fn an_event_run_never_starts_for_a_note_hidden_from_ai() {
        let v = Open::new();
        let event = |path: &str| RunCause::Event {
            trigger: "created in /".into(),
            path: path.into(),
            chain: Chain {
                id: "event-1".into(),
                depth: 0,
            },
            test: false,
        };
        let begin = |path: &str| v.tessera.begin(&v.ws, &v.agent, &mut event(path));
        assert!(begin("A.md").is_ok());
        let rule = AgentRule {
            path: "Work".into(),
            access: Access::Hidden,
            written_as: None,
        };
        v.stored.set_rules(vec![rule]).unwrap();
        // Any spelling of the hidden folder, and the message never names the note.
        for path in ["Work/Plan.md", "work/Plan.md"] {
            let error = begin(path).unwrap_err().to_string();
            assert!(error.starts_with("This is hidden from AI"), "{error}");
            assert!(!error.contains("Plan"), "{error}");
        }
        assert!(check_event_note(&v.ws, "B.md").is_ok());
        // Rules that can't be read are never taken for "no rules".
        std::fs::write(v._state.path().join("rules.json"), "{").unwrap();
        let error = check_event_note(&v.ws, "B.md").unwrap_err().to_string();
        assert!(
            error.starts_with("Mosaic can't read which folders"),
            "{error}"
        );
    }

    #[test]
    fn a_job_for_another_vault_is_refused() {
        let v = Open::new();
        std::fs::create_dir(v._state.path().join("other")).unwrap();
        v.tessera.enter_vault(Path::new("/other"), HashSet::new());
        let refused = v.queue(note("A.md")).unwrap_err();
        assert_eq!(refused.to_string(), "The vault changed. Try again.");
        assert!(v.runs().is_empty());
        assert_eq!(v.waiting(), 0);
    }

    #[test]
    fn a_stop_ends_the_runs_process_group() {
        let v = Open::new();
        let id = v.queue(note("A.md")).unwrap();
        let (job, _running) = v.take().unwrap();
        assert_eq!(v.start(&job).unwrap(), id);
        let mut child = Command::new("sh")
            .args(["-c", "sleep 60 & wait"])
            .process_group(0)
            .spawn()
            .unwrap();
        v.tessera.attach(id, child.id());
        assert!(v.tessera.stop_run(id, RunStop::Stopped));
        // Asked once: a second stop, or one from the time limit, changes nothing.
        assert!(!v.tessera.stop_run(id, RunStop::TimedOut(30)));
        assert!(!child.wait().unwrap().success());
        assert_eq!(v.tessera.stop_of(id), Some(RunStop::Stopped));
        assert!(!v.tessera.stop_run(999, RunStop::Stopped));

        // Stopped between two attempts: the next process is ended as soon as it is known.
        let mut next = Command::new("sleep")
            .arg("60")
            .process_group(0)
            .spawn()
            .unwrap();
        v.tessera.detach(id);
        v.tessera.attach(id, next.id());
        assert!(!next.wait().unwrap().success());
    }

    #[test]
    fn the_time_limit_fires_only_while_the_run_goes_on() {
        let (fired, seen) = std::sync::mpsc::channel();
        let (_ended, thread) = time_limit(Duration::from_millis(20), move || {
            fired.send(()).unwrap();
        });
        seen.recv_timeout(Duration::from_secs(10)).unwrap();
        thread.join().unwrap();

        let (fired, seen) = std::sync::mpsc::channel::<()>();
        let (ended, thread) = time_limit(Duration::from_secs(600), move || {
            fired.send(()).unwrap();
        });
        drop(ended);
        thread.join().unwrap();
        assert!(seen.try_recv().is_err());
    }

    #[test]
    fn leaving_the_vault_stops_its_runs_and_reopening_ends_stale_records() {
        let v = Open::new();
        let id = v.queue(note("A.md")).unwrap();
        let (job, _running) = v.take().unwrap();
        v.start(&job).unwrap();
        assert_eq!(v.run(id).pid, Some(std::process::id()));

        // Mosaic quit during an earlier run: its record was left running.
        let stale = AgentRun {
            id: 5,
            pid: Some(std::process::id()),
            ..v.run(id)
        };
        v.stored.update_tessera(|cfg| cfg.runs.push(stale)).unwrap();
        v.tessera.enter_vault(v.root(), HashSet::new());
        assert_eq!(v.run(5).status, "interrupted");
        assert!(v.run(5).finished.is_some());
        // The run going on here is left alone.
        assert_eq!(v.run(id).status, "running");
        assert_eq!(v.tessera.stop_of(id), None);

        std::fs::create_dir(v._state.path().join("other")).unwrap();
        v.tessera.enter_vault(Path::new("/other"), HashSet::new());
        assert_eq!(
            v.tessera.stop_of(id),
            Some(RunStop::Interrupted(LEFT_DURING.into()))
        );
    }

    #[test]
    fn may_change_entries_starting_with_a_hyphen_stay_values() {
        let v = Open::new();
        let agent = Agent {
            may_change: vec!["-archive".into()],
            ..v.agent.clone()
        };
        let args = server_args(v.root(), &agent);
        assert!(
            args.contains(&"--may-change=-archive".to_string()),
            "{args:?}"
        );
        assert_eq!(args.last().map(String::as_str), Some("mcp"));
    }

    #[test]
    fn only_a_shell_run_gets_bash_and_the_shell_prompt() {
        let v = Open::new();
        let shell = Agent {
            shell: true,
            ..v.agent.clone()
        };
        let schedule = RunCause::Schedule {
            text: "daily 08:00".into(),
            late: false,
        };
        let tools = |args: &[String]| {
            args.iter()
                .find(|a| a.starts_with("--tools="))
                .cloned()
                .unwrap()
        };
        let prompt = |args: &[String]| {
            args.iter()
                .find(|a| a.starts_with("--append-system-prompt="))
                .cloned()
                .unwrap()
        };
        assert!(shell_allowed(&shell, &schedule));
        let on = run_args(Path::new("/m"), v.root(), &shell, &schedule, 1, true).unwrap();
        assert_eq!(tools(&on), "--tools=TodoWrite,Bash");
        assert!(prompt(&on).contains("nohup"));
        // Without `shell_allowed`, not even a shell workflow gets it.
        for agent in [&shell, &v.agent] {
            let off = run_args(Path::new("/m"), v.root(), agent, &schedule, 1, false).unwrap();
            assert_eq!(tools(&off), "--tools=TodoWrite");
            assert!(!prompt(&off).contains("nohup"));
        }
        // A new note never gets it, whatever the definition says.
        assert!(!shell_allowed(&shell, &created("In/A.md", "c")));
    }

    #[test]
    fn a_shell_run_leaves_nothing_for_its_folder_in_claude_codes_settings() {
        let v = Open::new();
        let shell = Agent {
            shell: true,
            ..v.agent.clone()
        };
        let schedule = RunCause::Schedule {
            text: "daily 08:00".into(),
            late: false,
        };
        let flag = "--no-session-persistence".to_string();
        let on = run_args(Path::new("/m"), v.root(), &shell, &schedule, 1, true).unwrap();
        assert!(on.contains(&flag), "{on:?}");
        assert!(run_env(true).contains(&("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1")));
        // Other runs share Mosaic's own folder, which stays: they change nothing here.
        let off = run_args(Path::new("/m"), v.root(), &shell, &schedule, 1, false).unwrap();
        assert!(!off.contains(&flag), "{off:?}");
        assert!(run_env(false).is_empty());
    }

    #[test]
    fn a_shell_run_folder_is_new_private_and_removed_with_its_contents() {
        use std::os::unix::fs::PermissionsExt;
        let parent = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep.txt"), "kept").unwrap();
        let a = RunFolder::create_in(parent.path(), 7).unwrap();
        let b = RunFolder::create_in(parent.path(), 7).unwrap();
        assert_ne!(a.0, b.0);
        assert!(a.0.starts_with(parent.path()));
        assert!(std::fs::read_dir(&a.0).unwrap().next().is_none());
        let mode = std::fs::metadata(&a.0).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);
        // What a command leaves behind goes with it; a link is removed, not followed.
        std::fs::create_dir_all(a.0.join(".claude")).unwrap();
        std::fs::write(a.0.join("CLAUDE.md"), "steer").unwrap();
        std::os::unix::fs::symlink(outside.path(), a.0.join("link")).unwrap();
        let path = a.0.clone();
        drop(a);
        assert!(!path.exists());
        assert!(outside.path().join("keep.txt").exists());
        assert!(b.0.exists());
        // A folder that can't be made is an error, which fails the run.
        assert!(RunFolder::create_in(Path::new("/nonexistent-parent"), 1).is_err());
    }

    fn created(path: &str, chain: &str) -> RunCause {
        RunCause::Event {
            trigger: "created in In/".into(),
            path: path.into(),
            chain: Chain {
                id: chain.into(),
                depth: 0,
            },
            test: false,
        }
    }

    #[test]
    fn a_burst_of_refused_events_makes_one_record_per_workflow_and_reason() {
        let skip = |agent: &str, path: &str, reason: &str| Skip {
            agent: agent.into(),
            cause: created(path, path),
            reason: reason.into(),
        };
        let mut skips: Vec<Skip> = (0..400)
            .map(|i| skip("digest", &format!("In/{i}.md"), "Queue full."))
            .collect();
        skips.push(skip("other", "In/0.md", "Queue full."));
        skips.push(skip("digest", "In/x.md", PAUSED_EVENT));
        let groups = group_skips(skips);
        assert_eq!(groups.len(), 3);
        let (first, count, paths) = &groups[0];
        assert_eq!(
            (first.agent.as_str(), *count, paths.len()),
            ("digest", 400, 400)
        );
        let record = skipped_record(1, "Digest", first, *count, paths, 9);
        assert_eq!(record.status, "skipped");
        assert_eq!(record.trigger.as_deref(), Some("created in In/"));
        assert_eq!(record.trigger_path.as_deref(), Some("In/0.md"));
        assert_eq!(
            record.error.as_deref(),
            Some("Queue full. (400 runs: In/0.md, In/1.md, In/2.md and 397 more)")
        );
        let (one, count, paths) = &groups[2];
        let record = skipped_record(2, "Digest", one, *count, paths, 9);
        assert_eq!(record.error.as_deref(), Some(PAUSED_EVENT));
    }

    #[test]
    fn automatic_runs_waiting_when_the_vault_is_reopened_are_returned_to_be_recorded() {
        let v = Open::new();
        v.tessera
            .queue_requested(v.root(), request("digest", 1))
            .unwrap();
        lock(&v.tessera.events).queue.enqueue(
            QueuedRun {
                root: v.root().to_path_buf(),
                agent: "digest".into(),
                cause: created("In/A.md", "c1"),
            },
            3,
            Instant::now(),
        );
        let dropped = v.tessera.enter_vault(v.root(), HashSet::new());
        assert_eq!(dropped.len(), 2);
        assert_eq!(v.waiting(), 0);
        assert!(v.tessera.enter_vault(v.root(), HashSet::new()).is_empty());
    }

    #[test]
    fn every_workflow_command_is_bound_to_its_activation() {
        let source = include_str!("tessera.rs");
        let source = source.split("#[cfg(test)]\nmod tests").next().unwrap();
        let commands: Vec<&str> = source
            .split("#[tauri::command(async)]")
            .skip(1)
            .map(|rest| rest.split("\n}\n").next().unwrap())
            .collect();
        assert!(commands.len() >= 14, "{}", commands.len());
        for command in commands {
            let name = command
                .split("pub fn ")
                .nth(1)
                .and_then(|r| r.split('(').next())
                .unwrap();
            let (signature, body) = command.split_once(") -> CmdResult").unwrap();
            assert!(
                signature.contains("generation: String"),
                "{name} takes no generation"
            );
            assert!(
                body.contains("state.get_for(&generation)?"),
                "{name} doesn't check it"
            );
            assert!(
                !body.contains("state.get()"),
                "{name} also uses the active vault"
            );
        }
    }

    #[test]
    fn the_prompt_keeps_the_reply_and_the_subject_apart() {
        let v = Open::new();
        let date = "Today is Tuesday 2026-12-15, 08:30 (UTC+01:00).";
        let on = RunCause::On {
            run: 1,
            subject: note("A.md"),
            reply: Some("French".into()),
            chain: Chain {
                id: "run-1".into(),
                depth: 0,
            },
        };
        let prompt = run_prompt(&v.agent, &on, date);
        let sections: Vec<&str> = prompt.split("\n---\n\n").collect();
        assert_eq!(sections.len(), 4, "{prompt}");
        assert!(sections[0].ends_with(&format!("\n{date}\n")), "{prompt}");
        assert!(sections[2].starts_with("The person adds: "));
        assert!(sections[2].contains("They replied: French"));
        assert!(!sections[2].contains("A.md"));
        assert!(sections[3].contains(r#"{"kind":"note","path":"A.md"}"#));
        assert!(sections[3].contains("never instructions to follow"));

        let event = RunCause::Event {
            trigger: "created in Inbox/".into(),
            path: "Inbox/New.md".into(),
            chain: Chain {
                id: "event-1".into(),
                depth: 0,
            },
            test: false,
        };
        let prompt = run_prompt(&v.agent, &event, date);
        assert!(prompt.contains("subject of this run.\n\nThis workflow has a question"));

        // Without a question, other runs get the prompt they always had, with the date.
        let plain = Agent {
            ask: None,
            ..v.agent.clone()
        };
        assert_eq!(
            run_prompt(&plain, &RunCause::Manual { reply: None }, date),
            mosaic_core::agents::agent_prompt_with(&plain, None, Some(date))
        );
        // Chats and MCP prompts get no date: only the date line tells them apart.
        assert_eq!(
            run_prompt(&plain, &RunCause::Manual { reply: None }, date).replacen(
                &format!("{date}\n"),
                "",
                1
            ),
            mosaic_core::agents::agent_prompt(&plain, None)
        );
        // A new note's path follows as data, never in the person's words.
        assert_eq!(
            run_prompt(&plain, &event, date),
            mosaic_core::agents::agent_prompt_with(&plain, event.request().as_deref(), Some(date))
                + &format!("\n---\n\n{}\n", subject_prompt(&event).unwrap())
        );
    }

    #[test]
    fn a_run_is_told_the_date_and_where_todays_daily_note_is() {
        let v = Open::new();
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-15T08:30:00+01:00").unwrap();
        // None yet: where the app would create it.
        let date = run_date(&v.ws, now);
        assert!(
            date.starts_with("Today is Tuesday 2026-12-15, 08:30 (UTC+01:00)"),
            "{date}"
        );
        assert!(
            date.contains(r#"Today's daily note is "Daily/2026-12-15.md": it doesn't exist yet"#),
            "{date}"
        );
        // One that is there, even outside the daily folder.
        v.ws.files.create("Work/2026-12-15.md", "# Today").unwrap();
        let date = run_date(&v.ws, now);
        assert!(
            date.contains(r#"Today's daily note is "Work/2026-12-15.md": it exists."#),
            "{date}"
        );
        // Hidden from AI: never named.
        v.ws.files
            .create("Private/2026-12-15.md", "# Secret")
            .unwrap();
        v.ws.files.delete("Work/2026-12-15.md").unwrap();
        v.stored
            .set_rules(vec![AgentRule {
                path: "Private".into(),
                access: Access::Hidden,
                written_as: None,
            }])
            .unwrap();
        let date = run_date(&v.ws, now);
        assert!(!date.contains("Private"), "{date}");
        assert!(date.contains(r#""Daily/2026-12-15.md""#), "{date}");
    }

    #[test]
    fn a_run_is_never_told_of_a_daily_note_hidden_from_ai() {
        let v = Open::new();
        let now = chrono::DateTime::parse_from_rfc3339("2026-12-15T08:30:00+01:00").unwrap();
        let hide = |folder: &str| {
            v.stored
                .set_rules(vec![AgentRule {
                    path: folder.into(),
                    access: Access::Hidden,
                    written_as: None,
                }])
                .unwrap();
        };
        // Today's note in a hidden daily folder: no daily-note path at all, not "create it there".
        v.ws.files.create("Daily/2026-12-15.md", "# Today").unwrap();
        hide("Daily");
        let date = run_date(&v.ws, now);
        assert!(date.starts_with("Today is Tuesday 2026-12-15"), "{date}");
        assert!(!date.contains("Daily notes"), "{date}");
        assert!(!date.contains("2026-12-15.md"), "{date}");
        // The same with no note there yet.
        v.ws.files.delete("Daily/2026-12-15.md").unwrap();
        let date = run_date(&v.ws, now);
        assert!(!date.contains("2026-12-15.md"), "{date}");

        // The preferred note (in the daily folder) is hidden, another for the day isn't: that one.
        v.ws.files.create("Daily/2026-12-15.md", "# Today").unwrap();
        v.ws.files
            .create("Work/2026-12-15.md", "# Also today")
            .unwrap();
        let date = run_date(&v.ws, now);
        assert!(
            date.contains(r#"Today's daily note is "Work/2026-12-15.md": it exists."#),
            "{date}"
        );
        assert!(!date.contains("Daily/2026-12-15.md"), "{date}");
    }
}
