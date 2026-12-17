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

mod commands;
mod dispatch;
mod events;
mod launch;
mod state;
#[cfg(test)]
mod tests;

pub use commands::*;
use dispatch::*;
pub use events::*;
use launch::*;
