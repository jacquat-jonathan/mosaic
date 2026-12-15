//! Tessera control shared by the app and other processes (`mosaic mcp`): scheduler status, pausing,
//! and run requests. The scheduler itself runs inside the app; everything here is stored in the
//! vault's state folder (`vault_state`) under its cross-process lock, so another process reads and
//! changes the same state the app acts on.
//!
//! - Pauses are written straight to `tessera-state.json`. The app re-reads them before every
//!   scheduled, event or queued run, and notices a resume within its poll (`POLL`).
//! - A run another process wants goes into `tessera-requests.json`. The app takes the requests on its
//!   poll and queues them like agent-created events: they wait while paused, and the chain-depth
//!   limit applies to them.
//! - The chain-depth limit has no setter here on purpose: only the app changes it.
//! - Pausing, resuming and requesting runs are app-state writes under the scope `agents:`
//!   (`AppScope::Agents`): refused for an agent restricted by `--may-change` unless it names the
//!   scope. The app never passes `agents:` to a workflow run (`workflow_may_change`), so a scheduled
//!   agent can't pause, resume or start workflows.

use crate::Workspace;
use crate::agents::{Agent, EventTrigger, SubjectKind};
use crate::api::AppScope;
use crate::chat::{ChatEvent, RunTranscript};
use crate::error::{Error, Result};
use crate::kind::FileKind;
use crate::settings::{Access, AgentRule, AgentRun, SubjectRecord, TesseraSettings, access_for};
use crate::vault::{is_hidden_path, normalize};
use crate::vault_state::VaultState;
use crate::workflow::{Chain, RunSubject};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::time::Duration;

/// How often the app checks for pauses and run requests from other processes.
pub const POLL: Duration = Duration::from_secs(2);
/// Pending requests the app hasn't picked up; more are refused rather than piling up.
pub const MAX_REQUESTS: usize = 20;
/// A request the app hasn't picked up within this long (it was closed, or on another vault) is
/// dropped as skipped rather than run at a surprising time later.
pub const REQUEST_TTL_SECS: i64 = 10 * 60;
/// The longest selected text a run can be started on.
pub const MAX_SELECTION_CHARS: usize = 20_000;
/// Run records kept, besides the waiting ones.
const MAX_RUNS: usize = 100;
/// The app's scheduler rewrites `last_checked` every 30 s; older than this, it isn't running.
const SCHEDULER_STALE_SECS: i64 = 90;
/// Set by the app on the `mosaic mcp` server of each workflow run: that run's id, so a run it
/// requests continues the run's chain. The agent can't change it (it has no shell).
pub const RUN_ENV: &str = "MOSAIC_TESSERA_RUN";

#[derive(Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TesseraStatus {
    pub paused: bool,
    pub max_chain_depth: u8,
    #[cfg_attr(feature = "specta", specta(optional))]
    pub max_run_minutes: u32,
    /// Something to tell the person about the workflow state, such as a file that couldn't be read.
    #[cfg_attr(feature = "specta", specta(optional))]
    pub notice: Option<String>,
    pub agents: Vec<WorkflowAgent>,
    pub runs: Vec<AgentRun>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct WorkflowAgent {
    pub name: String,
    pub title: String,
    pub schedule: Option<String>,
    pub on: Vec<String>,
    pub model: Option<String>,
    pub paused: bool,
    pub running: bool,
    pub queued: usize,
    pub error: Option<String>,
}

/// A run asked for by another process, waiting for the app.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRequest {
    pub id: u64,
    /// The workflow's name.
    pub agent: String,
    /// Unix seconds.
    pub requested: i64,
    /// The workflow run whose agent asked (`RUN_ENV`), if any.
    pub parent_run: Option<u64>,
    /// Worked out when the request was made, from the parent run.
    pub chain: RequestChain,
}

impl RunRequest {
    pub fn expired(&self, now: i64) -> bool {
        now.saturating_sub(self.requested) > REQUEST_TTL_SECS
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestChain {
    pub id: String,
    pub depth: u8,
}

impl From<RequestChain> for Chain {
    fn from(c: RequestChain) -> Self {
        Chain {
            id: c.id,
            depth: c.depth,
        }
    }
}

/// What makes a workflow's triggers unusable, if anything.
pub fn trigger_error(agent: &Agent) -> Option<String> {
    let mut errors: Vec<String> = agent.definition_error.iter().cloned().collect();
    if let Some(schedule) = &agent.schedule
        && let Err(e) = crate::schedule::parse(schedule)
    {
        errors.push(e);
    }
    for event in &agent.on {
        if let Err(e) = EventTrigger::parse(event) {
            errors.push(e);
        }
    }
    (!errors.is_empty()).then(|| errors.join(" · "))
}

/// The scheduler's status. `running` and `queued` answer per workflow name: the app passes its live
/// state, another process `stored_status`.
pub fn status(
    ws: &Workspace,
    cfg: TesseraSettings,
    running: impl Fn(&str) -> bool,
    queued: impl Fn(&str) -> usize,
) -> Result<TesseraStatus> {
    let agents = ws
        .agents()?
        .into_iter()
        .map(|a| WorkflowAgent {
            paused: cfg.paused_agents.contains(&a.name),
            running: running(&a.name),
            queued: queued(&a.name),
            error: trigger_error(&a),
            name: a.name,
            title: a.title,
            schedule: a.schedule,
            on: a.on,
            model: a.model,
        })
        .collect();
    Ok(TesseraStatus {
        paused: cfg.paused,
        max_chain_depth: cfg.max_chain_depth,
        max_run_minutes: cfg.max_run_minutes,
        notice: cfg.notice,
        agents,
        runs: cfg.runs,
    })
}

/// The status as another process sees it: running from the run records, queued from the records of
/// waiting runs and the requests the app hasn't taken yet (its in-memory event queue isn't visible).
/// A run the app was killed during stays "running" in the records; `scheduler_active` tells whether
/// the app is there.
pub fn stored_status(ws: &Workspace, state: &VaultState) -> Result<TesseraStatus> {
    let cfg = state.tessera()?;
    let requests = state.run_requests()?;
    let running: Vec<String> = cfg
        .runs
        .iter()
        .filter(|r| r.status == "running" && r.finished.is_none())
        .map(|r| r.agent.clone())
        .collect();
    let mut queued = HashMap::<String, usize>::new();
    let waiting = cfg.runs.iter().filter(|r| r.status == "queued");
    for agent in waiting
        .map(|r| &r.agent)
        .chain(requests.iter().map(|r| &r.agent))
    {
        *queued.entry(agent.clone()).or_default() += 1;
    }
    status(
        ws,
        cfg,
        |name| running.iter().any(|a| a == name),
        |name| queued.get(name).copied().unwrap_or(0),
    )
}

/// Checks that a workflow may run on `subject` now, and returns it with a task's current title.
/// `rules` are the vault's folder rules for agents: the app's own workspace isn't limited by them,
/// but the run will be. A path that can't be checked counts as hidden.
pub fn check_subject(
    ws: &Workspace,
    rules: &[AgentRule],
    subject: RunSubject,
) -> Result<RunSubject> {
    match &subject {
        RunSubject::Note { path } => check_note(ws, rules, path)?,
        RunSubject::Selection { path, text } => {
            check_note(ws, rules, path)?;
            if text.trim().is_empty() {
                return Err(Error::Invalid("Select some text first.".into()));
            }
            if text.chars().count() > MAX_SELECTION_CHARS {
                return Err(Error::Invalid(
                    "Select at most 20,000 characters, or run the workflow on the whole note."
                        .into(),
                ));
            }
        }
        RunSubject::Task { id, .. } => {
            let task = ws
                .planner
                .tasks(false, false)?
                .into_iter()
                .find(|task| task.id == *id)
                .ok_or_else(|| Error::Invalid("This task is no longer on the Board.".into()))?;
            return Ok(RunSubject::Task {
                id: task.id,
                title: task.title,
            });
        }
    }
    Ok(subject)
}

/// Hidden comes first, so a refusal never tells whether a hidden note exists. No message names the
/// path: the reason is stored as the run's error.
fn check_note(ws: &Workspace, rules: &[AgentRule], path: &str) -> Result<()> {
    let hidden = || Error::Invalid("This is hidden from AI, so workflows can't use it.".into());
    // Matched on the on-disk spelling, as `check_read` does.
    let real = ws.vault.canonical_rel(path).map_err(|_| hidden())?;
    if is_hidden_path(&real) || access_for(rules, &real) == Some(Access::Hidden) {
        return Err(hidden());
    }
    match ws.vault.stat(path) {
        Ok(entry) if entry.kind == Some(FileKind::Markdown) => Ok(()),
        Ok(_) => Err(Error::Invalid("Workflows can only run on notes.".into())),
        Err(Error::NotFound(_)) => Err(Error::Invalid("This note no longer exists.".into())),
        Err(_) => Err(hidden()),
    }
}

/// What a run's record keeps of its subject: never the selected text.
pub fn subject_record(subject: &RunSubject) -> SubjectRecord {
    SubjectRecord {
        kind: subject.kind(),
        path: subject.path().map(str::to_string),
        task_id: match subject {
            RunSubject::Task { id, .. } => Some(id.clone()),
            _ => None,
        },
        title: subject.title(),
    }
}

/// Keeps the newest 100 records, and every waiting or running one however old, so a run in
/// progress always finds its record. One left running when Mosaic quit is ended when the vault is
/// next opened (`reclaim_running`).
pub fn trim_runs(runs: &mut Vec<AgentRun>) {
    let mut newer = 0;
    runs.retain(|run| {
        newer += 1;
        newer <= MAX_RUNS || run.status == "queued" || run.status == "running"
    });
}

/// Ends as `interrupted` the records left `running` by a run that can't still be going: not
/// `live` in this process, and either from no other process that is still `alive`, or older than
/// any run can last (`max_run_minutes`, with a margin). Returns whether any changed.
pub fn reclaim_running(
    cfg: &mut TesseraSettings,
    now: i64,
    own_pid: u32,
    live: impl Fn(u64) -> bool,
    alive: impl Fn(u32) -> bool,
) -> bool {
    let longest = i64::from(cfg.max_run_minutes) * 60 + 10 * 60;
    let mut changed = false;
    for run in cfg.runs.iter_mut().filter(|r| r.status == "running") {
        let elsewhere = run
            .pid
            .is_some_and(|pid| pid != own_pid && alive(pid) && now - run.started < longest);
        if live(run.id) || elsewhere {
            continue;
        }
        run.status = "interrupted".into();
        run.finished = Some(now);
        run.pid = None;
        run.error
            .get_or_insert_with(|| "Mosaic quit or stopped during this run.".into());
        changed = true;
    }
    changed
}

/// The only way a waiting record changes status, so a start and a cancel can't both win. If `run` is
/// still `"queued"`, applies `change` and makes it the newest record, so a long wait doesn't get it
/// trimmed as soon as it starts. Otherwise changes nothing and returns false.
pub fn leave_queue(
    cfg: &mut TesseraSettings,
    run: u64,
    change: impl FnOnce(&mut AgentRun),
) -> bool {
    let waiting = |r: &AgentRun| r.id == run && r.status == "queued";
    let Some(position) = cfg.runs.iter().position(waiting) else {
        return false;
    };
    let mut record = cfg.runs.remove(position);
    change(&mut record);
    cfg.runs.insert(0, record);
    true
}

/// What a run shows agents in place of its answer when its details are left out.
pub const REDACTED_ANSWER: &str = "(left out: this run involves a note you can't see now)";

/// Removes what agents may not see from the runs. The person's replies always go. A run's details
/// stay only if every note it names or touched (its subject, its trigger note, its changed notes
/// and the notes of its transcript's tool calls, reads included) is still visible to agents, still
/// at that path and, as far as the file history knows, still the same note; and if none of its
/// text names a folder hidden from agents. Otherwise, or when this can't be checked (unreadable
/// rules, a transcript cut short), its subject, trigger, changes, changed paths, transcript, answer
/// and error go: the output can describe any of those notes, so it can't be kept in part. A note
/// moved into a hidden folder, or replaced by another at its path, counts as hidden this way; so do
/// deleted and openly moved ones. `ws` must be the agent's workspace: the app's own isn't limited
/// by the folder rules.
pub fn redact_for_agents(ws: &Workspace, status: &mut TesseraStatus) {
    let hidden_folders = ws.rules().ok().map(|rules| {
        rules
            .into_iter()
            .filter(|rule| rule.access == Access::Hidden)
            .map(|rule| folded(&rule.path))
            .filter(|path| !path.is_empty())
            .collect::<Vec<_>>()
    });
    for run in &mut status.runs {
        run.reply = None;
        if hidden_folders
            .as_deref()
            .is_some_and(|folders| shown_to_agents(ws, run, folders))
        {
            continue;
        }
        // Only fixed labels: a trigger's own text can name a note.
        let trigger = match run.trigger.as_deref().unwrap_or_default() {
            _ if run.subject.is_some() => "Run on this",
            _ if run.trigger_path.is_some() => "Event",
            t if t.starts_with("Scheduled") => "Scheduled",
            "Manual" => "Manual",
            "Requested" => "Requested",
            _ => "Run",
        };
        run.trigger = Some(trigger.into());
        run.subject = None;
        run.trigger_path = None;
        run.changes.clear();
        run.changed_paths.clear();
        run.transcript = RunTranscript::default();
        run.answer = REDACTED_ANSWER.into();
        if run.error.is_some() {
            run.error = Some("This run didn't complete.".into());
        }
    }
}

/// Text compared with hidden folders' paths: one Unicode form, lower case.
fn folded(text: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    text.nfc().collect::<String>().to_lowercase()
}

/// Whether `run`'s details may stay for an agent (`redact_for_agents`).
fn shown_to_agents(ws: &Workspace, run: &AgentRun, hidden_folders: &[String]) -> bool {
    if run.transcript.truncated {
        return false;
    }
    // History times are in ms, a run's in whole seconds: its end is somewhere in that second, so
    // only what happened before the second began is known to be from before the end. A note the
    // run made in its last second counts as unknown, and is hidden rather than shown.
    let at = run.finished.unwrap_or(run.started).saturating_mul(1000);
    if let Some(subject) = &run.subject
        && subject.kind != SubjectKind::Task
        && !subject
            .path
            .as_deref()
            .is_some_and(|path| same_note(ws, path, at, false))
    {
        return false;
    }
    let tool_paths = run
        .transcript
        .events
        .iter()
        .filter_map(|event| match event {
            ChatEvent::Tool { path, .. } => path.as_deref(),
            _ => None,
        });
    let paths_ok = run
        .trigger_path
        .iter()
        .chain(&run.changed_paths)
        .map(String::as_str)
        .chain(tool_paths)
        .all(|path| same_note(ws, path, at, true));
    if !paths_ok {
        return false;
    }
    let transcript_text = run
        .transcript
        .events
        .iter()
        .filter_map(|event| match event {
            ChatEvent::Text { text } => Some(text.as_str()),
            ChatEvent::Tool { summary, .. } => Some(summary.as_str()),
            ChatEvent::ToolDone { error, .. } | ChatEvent::Done { error, .. } => error.as_deref(),
            _ => None,
        });
    let text = run
        .trigger
        .iter()
        .chain(&run.error)
        .chain(&run.changes)
        .map(String::as_str)
        .chain([run.answer.as_str()])
        .chain(transcript_text)
        .map(folded)
        .collect::<Vec<_>>();
    !text
        .iter()
        .any(|text| hidden_folders.iter().any(|folder| text.contains(folder)))
}

/// Whether `path` is visible to agents and still holds what it held at `at` (ms): the same note by
/// the file history (`History::unchanged_since`), or, if `folders` allows it, a folder. Anything
/// that can't be checked isn't.
fn same_note(ws: &Workspace, path: &str, at: i64, folders: bool) -> bool {
    let (Ok(norm), Ok(real)) = (normalize(path), ws.vault.canonical_rel(path)) else {
        return false;
    };
    if is_hidden_path(&real) || ws.check_read(path).is_err() {
        return false;
    }
    match ws.vault.stat(path) {
        Ok(entry) if entry.is_dir => folders,
        Ok(_) => ws
            .hist()
            .unchanged_since(&[norm.as_str(), real.as_str()], at)
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// Whether the app's scheduler checked in recently (its 30 s tick rewrites `last_checked`).
pub fn scheduler_active(cfg: &TesseraSettings, now: i64) -> bool {
    cfg.last_checked > 0 && now.saturating_sub(cfg.last_checked) <= SCHEDULER_STALE_SECS
}

/// Pause or resume every workflow. Refused under an allowlist without `agents:`.
pub fn pause_all(ws: &Workspace, state: &VaultState, paused: bool) -> Result<()> {
    ws.check_app_write(AppScope::Agents)?;
    state.update_tessera_control(|cfg| cfg.paused = paused)
}

/// Keeps a paused workflow paused when its file or folder moves from `from` to `to` (normalized
/// paths): its pause is stored under its name, which comes from the file name unless the definition
/// gives `name:`. Returns whether a pause moved.
pub fn follow_agent_move(ws: &Workspace, state: &VaultState, from: &str, to: &str) -> Result<bool> {
    let folder = ws.vault_preferences()?.agents_folder;
    let renamed: Vec<(String, String)> = ws
        .agents()?
        .into_iter()
        .filter_map(|agent| {
            let suffix = agent.path.strip_prefix(to)?;
            if !(suffix.is_empty() || suffix.starts_with('/')) {
                return None;
            }
            let before = format!("{from}{suffix}");
            let (title, skill_folder) = crate::agents::agent_file(&folder, &before)?;
            let text = ws.files.read(&agent.path).ok()?.content?;
            let old = crate::agents::parse_agent(&before, &title, skill_folder, &text).name;
            (old != agent.name).then_some((old, agent.name))
        })
        .collect();
    if renamed.is_empty() {
        return Ok(false);
    }
    state.update_tessera_control(|cfg| {
        let mut moved = false;
        for (old, new) in &renamed {
            if let Some(i) = cfg.paused_agents.iter().position(|n| n == old) {
                cfg.paused_agents.remove(i);
                if !cfg.paused_agents.contains(new) {
                    cfg.paused_agents.push(new.clone());
                }
                moved = true;
            }
        }
        moved
    })
}

/// Clears the workflow state's notice once the person has seen it.
pub fn dismiss_notice(state: &VaultState) -> Result<()> {
    state.update_tessera_control(|cfg| cfg.notice = None)
}

/// Pause or resume one workflow, by name. Refused under an allowlist without `agents:`.
pub fn pause_agent(ws: &Workspace, state: &VaultState, name: &str, paused: bool) -> Result<()> {
    ws.check_app_write(AppScope::Agents)?;
    state.update_tessera_control(|cfg| {
        cfg.paused_agents.retain(|n| n != name);
        if paused {
            cfg.paused_agents.push(name.to_string());
        }
    })
}

/// The chain a requested run joins. From inside a workflow run it continues that run's chain one
/// step deeper (as a note the run creates would); otherwise it starts a chain at depth 1, so a
/// requested run always counts as a chained run.
pub fn requested_chain(
    cfg: &TesseraSettings,
    parent_run: Option<u64>,
    request: u64,
) -> Result<RequestChain> {
    let Some(parent) = parent_run else {
        return Ok(RequestChain {
            id: format!("request-{request}"),
            depth: 1,
        });
    };
    let run = cfg
        .runs
        .iter()
        .find(|r| r.id == parent)
        .ok_or_else(|| Error::Invalid(format!("workflow run {parent} isn't known")))?;
    Ok(RequestChain {
        id: run
            .chain_id
            .clone()
            .unwrap_or_else(|| format!("run-{parent}")),
        depth: run.chain_depth.unwrap_or(0).saturating_add(1),
    })
}

/// Ask the app to run workflow `name`. Returns the request; the run starts once the app picks it up
/// (within `POLL` while it is open), unless everything or this workflow is paused, in which case it
/// waits. Refused when the run would go past the chain-depth limit, and under an allowlist without
/// `agents:`. `parent_run` must come from `parent_run_from_env`, never from the agent.
pub fn request_run(
    ws: &Workspace,
    state: &VaultState,
    name: &str,
    parent_run: Option<u64>,
    now_ms: i64,
) -> Result<RunRequest> {
    ws.check_app_write(AppScope::Agents)?;
    let agent = ws.agent(name)?;
    if let Some(error) = trigger_error(&agent) {
        return Err(Error::Invalid(error));
    }
    let cfg = state.tessera()?;
    state.update_run_requests(|pending| {
        if pending.len() >= MAX_REQUESTS {
            return Err(Error::Invalid(format!(
                "{MAX_REQUESTS} workflow runs are already waiting for Mosaic"
            )));
        }
        let base = u64::try_from(now_ms).unwrap_or(0).saturating_mul(1_000);
        let id = pending
            .iter()
            .map(|r| r.id + 1)
            .max()
            .unwrap_or(0)
            .max(base);
        let chain = requested_chain(&cfg, parent_run, id)?;
        if chain.depth > cfg.max_chain_depth {
            return Err(Error::Invalid(format!(
                "Refused: this run would be at workflow-chain depth {} (maximum {}). Workflows that start workflows stop at the limit the person set in Mosaic; don't retry.",
                chain.depth, cfg.max_chain_depth
            )));
        }
        let request = RunRequest {
            id,
            agent: agent.name.clone(),
            requested: now_ms / 1_000,
            parent_run,
            chain,
        };
        pending.push(request.clone());
        Ok(request)
    })?
}

/// Take every pending request (the app).
pub fn take_run_requests(state: &VaultState) -> Result<Vec<RunRequest>> {
    state.update_run_requests(std::mem::take)
}

/// The parent run id from `RUN_ENV`, for a `mosaic mcp` server started by a workflow run. A value
/// that isn't a run id is an error, never a fresh chain.
pub fn parent_run_from_env() -> Result<Option<u64>> {
    parse_parent_run(std::env::var_os(RUN_ENV).as_deref())
}

fn parse_parent_run(raw: Option<&std::ffi::OsStr>) -> Result<Option<u64>> {
    let Some(raw) = raw else { return Ok(None) };
    raw.to_str()
        .and_then(|s| s.trim().parse().ok())
        .map(Some)
        .ok_or_else(|| Error::Invalid(format!("{RUN_ENV} isn't a workflow run id")))
}

/// The `--may-change` entries the app passes to a workflow run's `mosaic mcp`: the workflow's own,
/// minus `agents:` (a scheduled agent never controls Tessera, even if its front matter names the
/// scope) and, without `web: true`, minus `subscriptions:` (adding a feed downloads from any web
/// address), or a marker that allows no folders when nothing is left.
pub fn workflow_may_change(agent: &Agent) -> Vec<String> {
    let mut entries: Vec<String> = agent
        .may_change
        .iter()
        .filter(|e| match AppScope::parse(e) {
            Some(AppScope::Agents) => false,
            Some(AppScope::Subscriptions) => agent.web,
            _ => true,
        })
        .cloned()
        .collect();
    if entries.is_empty() {
        entries.push(NO_DIRECT_WRITES.to_string());
    }
    entries
}

/// A `--may-change` entry that names no folder: no direct writes at all.
pub const NO_DIRECT_WRITES: &str = "/.mosaic-no-direct-writes";

/// What another process can change and the app must react to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Control {
    pub paused: bool,
    pub paused_agents: Vec<String>,
}

impl Control {
    pub fn of(cfg: &TesseraSettings) -> Self {
        let mut paused_agents = cfg.paused_agents.clone();
        paused_agents.sort();
        paused_agents.dedup();
        Self {
            paused: cfg.paused,
            paused_agents,
        }
    }

    /// Whether going from `self` to `next` let anything run that couldn't before.
    pub fn resumed(&self, next: &Control) -> bool {
        (self.paused && !next.paused)
            || self
                .paused_agents
                .iter()
                .any(|name| !next.paused_agents.contains(name))
    }
}

/// The runs as the app's status lists them: each with the number of its failed tool calls
/// (`warnings`, from the live transcript of a run in progress), but without its transcript, which
/// is fetched for one run at a time (`transcript_of`). A status is asked for on every change, so
/// it stays small however long the logs are.
pub fn without_transcripts(
    mut cfg: TesseraSettings,
    live: impl Fn(u64) -> Option<usize>,
) -> TesseraSettings {
    for run in &mut cfg.runs {
        let transcript = std::mem::take(&mut run.transcript);
        run.warnings = Some(live(run.id).unwrap_or_else(|| transcript.failed_tools()) as u32);
    }
    cfg
}

/// A run's transcript: the live one of a run in progress, else the stored one.
pub fn transcript_of(
    cfg: &TesseraSettings,
    id: u64,
    live: Option<RunTranscript>,
) -> Result<RunTranscript> {
    if let Some(live) = live {
        return Ok(live);
    }
    cfg.runs
        .iter()
        .find(|run| run.id == id)
        .map(|run| run.transcript.clone())
        .ok_or_else(|| Error::Invalid("This run is unavailable.".into()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workflow::{QueuedRun, RunCause, WorkflowQueue};
    use crate::{Vault, index::Index};
    use std::time::Instant;

    #[test]
    fn a_wrong_run_on_value_does_not_stop_a_schedule() {
        use chrono::{Local, TimeZone};
        let agent = crate::agents::parse_agent(
            "Agents/Daily.md",
            "Daily",
            false,
            "---\nrun-on: [folder]\nschedule: daily 08:00\n---\nGo.\n",
        );
        assert_eq!(trigger_error(&agent), None);
        let now = Local
            .with_ymd_and_hms(2026, 10, 7, 8, 1, 0)
            .single()
            .unwrap();
        let cfg = TesseraSettings {
            last_checked: now.timestamp() - 120,
            ..TesseraSettings::default()
        };
        let runs = crate::workflow::scheduled_runs(&[agent], &cfg, now, false);
        assert_eq!(runs.len(), 1);
    }

    struct Fixture {
        _vault: tempfile::TempDir,
        _state: tempfile::TempDir,
        ws: Workspace,
        state: VaultState,
    }

    fn fixture() -> Fixture {
        let vault = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let ws = Workspace::new(
            Vault::open(vault.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        let folder = ws.vault_preferences().unwrap().agents_folder;
        ws.files
            .create(
                &format!("{folder}/digest.md"),
                "---\ntitle: Digest\non: [created in Inbox/]\n---\nSummarize.",
            )
            .unwrap();
        ws.files
            .create(
                &format!("{folder}/broken.md"),
                "---\ntitle: Broken\nschedule: whenever\n---\nNope.",
            )
            .unwrap();
        let state = VaultState::in_dir(dir.path().into()).unwrap();
        Fixture {
            _vault: vault,
            _state: dir,
            ws,
            state,
        }
    }

    fn run(id: u64, chain: Option<(&str, u8)>) -> AgentRun {
        serde_json::from_value(serde_json::json!({
            "id": id, "agent": "digest", "title": "Digest", "started": 1,
            "finished": null, "late": false, "status": "running", "answer": "",
            "error": null, "proposals": 0,
            "chain_id": chain.map(|c| c.0), "chain_depth": chain.map(|c| c.1),
        }))
        .unwrap()
    }

    #[test]
    fn pauses_are_shared_state() {
        let f = fixture();
        pause_all(&f.ws, &f.state, true).unwrap();
        pause_agent(&f.ws, &f.state, "digest", true).unwrap();
        pause_agent(&f.ws, &f.state, "digest", true).unwrap();
        // Another handle on the same folder, as another process would open it.
        let other = VaultState::in_dir(f._state.path().into()).unwrap();
        let cfg = other.tessera().unwrap();
        assert!(cfg.paused);
        assert_eq!(cfg.paused_agents, vec!["digest"]);
        pause_all(&f.ws, &other, false).unwrap();
        pause_agent(&f.ws, &other, "digest", false).unwrap();
        let cfg = f.state.tessera().unwrap();
        assert!(!cfg.paused);
        assert!(cfg.paused_agents.is_empty());
    }

    #[test]
    fn control_reports_resumes_only() {
        let paused = Control {
            paused: true,
            paused_agents: vec!["a".into()],
        };
        let all_resumed = Control {
            paused: false,
            paused_agents: vec!["a".into()],
        };
        assert!(paused.resumed(&all_resumed));
        assert!(!all_resumed.resumed(&paused));
        assert!(all_resumed.resumed(&Control::default()));
        assert!(!Control::default().resumed(&all_resumed));
    }

    #[test]
    fn requests_are_queued_and_taken_once() {
        let f = fixture();
        let a = request_run(&f.ws, &f.state, "digest", None, 5_000)
            .unwrap()
            .id;
        let b = request_run(&f.ws, &f.state, "Digest", None, 5_000)
            .unwrap()
            .id;
        assert_ne!(a, b);
        let other = VaultState::in_dir(f._state.path().into()).unwrap();
        let taken = take_run_requests(&other).unwrap();
        assert_eq!(taken.len(), 2);
        assert_eq!(taken[0].agent, "digest");
        assert_eq!(taken[0].requested, 5);
        assert_eq!(
            taken[0].chain,
            RequestChain {
                id: format!("request-{a}"),
                depth: 1
            }
        );
        assert!(take_run_requests(&f.state).unwrap().is_empty());
        assert!(!taken[0].expired(5 + REQUEST_TTL_SECS));
        assert!(taken[0].expired(6 + REQUEST_TTL_SECS));
    }

    #[test]
    fn requests_refuse_unknown_or_broken_workflows() {
        let f = fixture();
        assert!(request_run(&f.ws, &f.state, "nobody", None, 1).is_err());
        assert!(request_run(&f.ws, &f.state, "broken", None, 1).is_err());
        assert!(f.state.run_requests().unwrap().is_empty());
    }

    #[test]
    fn requested_runs_continue_the_parent_chain_and_respect_the_limit() {
        let f = fixture();
        f.state
            .update_tessera(|cfg| {
                cfg.max_chain_depth = 2;
                cfg.runs = vec![
                    run(7, None),
                    run(8, Some(("event-1", 1))),
                    run(9, Some(("event-1", 2))),
                ];
            })
            .unwrap();
        // A manual run (no chain) is depth 0: its request is depth 1 in the run's own chain.
        request_run(&f.ws, &f.state, "digest", Some(7), 1).unwrap();
        request_run(&f.ws, &f.state, "digest", Some(8), 1).unwrap();
        let chains: Vec<_> = f
            .state
            .run_requests()
            .unwrap()
            .into_iter()
            .map(|r| (r.chain.id, r.chain.depth))
            .collect();
        assert_eq!(chains, vec![("run-7".into(), 1), ("event-1".into(), 2)]);
        // Depth 3 > maximum 2.
        let error = request_run(&f.ws, &f.state, "digest", Some(9), 1).unwrap_err();
        assert!(error.to_string().contains("depth 3"), "{error}");
        // An unknown parent is refused, never treated as a fresh chain.
        assert!(request_run(&f.ws, &f.state, "digest", Some(404), 1).is_err());
        // With the limit at 0 nothing can be requested at all.
        f.state
            .update_tessera(|cfg| cfg.max_chain_depth = 0)
            .unwrap();
        assert!(request_run(&f.ws, &f.state, "digest", None, 1).is_err());
        assert_eq!(f.state.run_requests().unwrap().len(), 2);
    }

    #[test]
    fn pending_requests_are_bounded() {
        let f = fixture();
        for _ in 0..MAX_REQUESTS {
            request_run(&f.ws, &f.state, "digest", None, 1).unwrap();
        }
        assert!(request_run(&f.ws, &f.state, "digest", None, 1).is_err());
        take_run_requests(&f.state).unwrap();
        assert!(request_run(&f.ws, &f.state, "digest", None, 1).is_ok());
    }

    #[test]
    fn concurrent_requests_all_land() {
        let f = fixture();
        let dir = f._state.path().to_path_buf();
        std::thread::scope(|scope| {
            for _ in 0..8 {
                let dir = dir.clone();
                let ws = &f.ws;
                scope.spawn(move || {
                    let state = VaultState::in_dir(dir).unwrap();
                    request_run(ws, &state, "digest", None, 1).unwrap();
                });
            }
        });
        let ids: std::collections::HashSet<_> = take_run_requests(&f.state)
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids.len(), 8);
    }

    #[test]
    fn requested_runs_enter_the_queue_under_the_chain_limit() {
        let mut queue = WorkflowQueue::default();
        let job = |depth| QueuedRun {
            root: "/v".into(),
            agent: "digest".into(),
            cause: RunCause::Requested {
                chain: Chain {
                    id: format!("c{depth}"),
                    depth,
                },
                request: 1,
            },
        };
        let now = Instant::now();
        assert!(queue.enqueue(job(1), 1, now).is_none());
        assert!(queue.enqueue(job(2), 1, now).unwrap().contains("depth 2"));
        // The same workflow requested twice in one chain runs once.
        assert!(queue.enqueue(job(1), 1, now).unwrap().contains("repeated"));
        assert_eq!(queue.count(std::path::Path::new("/v"), "digest"), 1);
        let paused = TesseraSettings {
            paused: true,
            ..Default::default()
        };
        assert!(
            queue
                .next(std::path::Path::new("/v"), &paused, |_, _| false)
                .is_none()
        );
        let next = queue
            .next(
                std::path::Path::new("/v"),
                &TesseraSettings::default(),
                |_, _| false,
            )
            .unwrap();
        assert_eq!(next.cause.label(), "Requested");
        assert_eq!(next.cause.chain().unwrap().depth, 1);
    }

    #[test]
    fn stored_status_reads_state_and_requests() {
        let f = fixture();
        f.state
            .update_tessera(|cfg| {
                cfg.paused_agents = vec!["digest".into()];
                cfg.runs = vec![run(1, None)];
            })
            .unwrap();
        request_run(&f.ws, &f.state, "digest", None, 1).unwrap();
        let status = stored_status(&f.ws, &f.state).unwrap();
        assert!(!status.paused);
        assert_eq!(status.max_chain_depth, 3);
        let digest = status.agents.iter().find(|a| a.name == "digest").unwrap();
        assert!(digest.paused && digest.running);
        assert_eq!(digest.queued, 1);
        let broken = status.agents.iter().find(|a| a.name == "broken").unwrap();
        assert!(broken.error.is_some() && !broken.running);
        assert_eq!(status.runs.len(), 1);
    }

    fn rule(path: &str, access: Access) -> AgentRule {
        AgentRule {
            path: path.into(),
            access,
            written_as: None,
        }
    }

    fn note(path: &str) -> RunSubject {
        RunSubject::Note { path: path.into() }
    }

    fn selection(path: &str, text: &str) -> RunSubject {
        RunSubject::Selection {
            path: path.into(),
            text: text.into(),
        }
    }

    /// `run` with another status, as a finished or waiting one is stored.
    fn run_as(id: u64, status: &str) -> AgentRun {
        AgentRun {
            status: status.into(),
            finished: (status == "done").then_some(2),
            ..run(id, None)
        }
    }

    fn ids(cfg: &TesseraSettings) -> Vec<u64> {
        cfg.runs.iter().map(|r| r.id).collect()
    }

    #[test]
    fn subjects_hidden_from_ai_are_refused() {
        let f = fixture();
        f.ws.files.create("Priv\u{e9}/A.md", "secret").unwrap();
        f.ws.files.create("Open/A.md", "open").unwrap();
        std::os::unix::fs::symlink(
            f.ws.vault.root().join("Priv\u{e9}/A.md"),
            f.ws.vault.root().join("Open/Link.md"),
        )
        .unwrap();
        let hidden = [rule("Priv\u{e9}", Access::Hidden)];
        for path in [
            "Priv\u{e9}/A.md",
            "priv\u{e9}/A.md",
            "Prive\u{301}/A.md",
            // Not telling whether it exists.
            "Priv\u{e9}/Missing.md",
            "Open/Link.md",
            ".claude/skills/A.md",
            // A path that can't be checked counts as hidden.
            "../A.md",
        ] {
            for subject in [note(path), selection(path, "text")] {
                let error = check_subject(&f.ws, &hidden, subject).unwrap_err();
                assert_eq!(
                    error.to_string(),
                    "This is hidden from AI, so workflows can't use it.",
                    "{path}"
                );
            }
        }
        check_subject(&f.ws, &hidden, note("Open/A.md")).unwrap();
        for access in [Access::ReadOnly, Access::Review] {
            let rules = [rule("Priv\u{e9}", access)];
            let subject = note("Priv\u{e9}/A.md");
            assert_eq!(
                check_subject(&f.ws, &rules, subject.clone()).unwrap(),
                subject
            );
        }
    }

    #[test]
    fn subjects_must_exist_and_fit() {
        let f = fixture();
        f.ws.files.create("A.md", "a").unwrap();
        f.ws.files.create("A.canvas", "{}").unwrap();
        std::fs::create_dir(f.ws.vault.root().join("Folder.md")).unwrap();
        let message = |subject| check_subject(&f.ws, &[], subject).unwrap_err().to_string();
        for subject in [note("Gone.md"), selection("Gone.md", "text")] {
            assert_eq!(message(subject), "This note no longer exists.");
        }
        for path in ["A.canvas", "Folder.md"] {
            let error = check_subject(&f.ws, &[], note(path)).unwrap_err();
            assert!(matches!(error, Error::Invalid(_)), "{path}: {error}");
        }
        // Characters, not bytes: each of these is two bytes long.
        let fits = selection("A.md", &"\u{e9}".repeat(MAX_SELECTION_CHARS));
        assert_eq!(check_subject(&f.ws, &[], fits.clone()).unwrap(), fits);
        assert_eq!(
            message(selection("A.md", &"a".repeat(20_001))),
            "Select at most 20,000 characters, or run the workflow on the whole note."
        );
        assert!(check_subject(&f.ws, &[], selection("A.md", " \n\t")).is_err());
    }

    #[test]
    fn task_subjects_must_be_on_the_board() {
        let f = fixture();
        let task = |title: &str| {
            f.ws.planner
                .create_task(crate::planner::CreateTask {
                    epic_id: None,
                    parent_id: None,
                    title: title.into(),
                    description: String::new(),
                    status: crate::planner::TaskStatus::New,
                    due_date: None,
                    estimate_minutes: None,
                    recurrence_rule: None,
                })
                .unwrap()
        };
        let subject = |id: &str| RunSubject::Task {
            id: id.into(),
            title: "Old title".into(),
        };
        let (active, archived, trashed) = (task("Current"), task("Archived"), task("Trashed"));
        // A task is archived before it can go to Trash.
        for task in [&archived, &trashed] {
            f.ws.planner.archive_task(&task.id, task.revision).unwrap();
        }
        f.ws.planner
            .trash_task(&trashed.id, trashed.revision + 1)
            .unwrap();
        assert_eq!(
            check_subject(&f.ws, &[], subject(&active.id)).unwrap(),
            RunSubject::Task {
                id: active.id,
                title: "Current".into()
            }
        );
        for id in [archived.id.as_str(), trashed.id.as_str(), "unknown"] {
            let error = check_subject(&f.ws, &[], subject(id)).unwrap_err();
            assert_eq!(error.to_string(), "This task is no longer on the Board.");
        }
    }

    #[test]
    fn records_name_the_subject_without_the_selected_text() {
        let record = subject_record(&selection("Open/Plan.md", "the selected words"));
        assert_eq!(
            record,
            SubjectRecord {
                kind: SubjectKind::Selection,
                path: Some("Open/Plan.md".into()),
                task_id: None,
                title: "Plan".into(),
            }
        );
        let record = subject_record(&RunSubject::Task {
            id: "t1".into(),
            title: "Call Ana".into(),
        });
        assert_eq!(
            record,
            SubjectRecord {
                kind: SubjectKind::Task,
                path: None,
                task_id: Some("t1".into()),
                title: "Call Ana".into(),
            }
        );
    }

    #[test]
    fn old_run_records_still_load() {
        let run = run(1, None);
        assert_eq!(run.subject, None);
        assert_eq!(run.reply, None);
    }

    #[test]
    fn trimming_keeps_waiting_runs() {
        let finished = |n: u64| (1..=n).map(|id| run_as(id, "done")).collect::<Vec<_>>();
        let mut runs = finished(100);
        runs.push(run_as(500, "queued"));
        trim_runs(&mut runs);
        assert_eq!(runs.len(), 101);
        assert_eq!(runs[100].id, 500);

        let mut runs = finished(101);
        trim_runs(&mut runs);
        assert_eq!(runs.len(), 100);
        assert_eq!(runs[99].id, 100);

        // A run in progress keeps its record, however many newer ones arrive, so its result is
        // never dropped.
        let mut runs = finished(100);
        runs.push(run_as(500, "running"));
        trim_runs(&mut runs);
        assert_eq!(runs.len(), 101);
        assert_eq!(runs[100].id, 500);
    }

    #[test]
    fn the_status_counts_failed_tool_calls_and_leaves_transcripts_out() {
        let mut done = run_as(1, "done");
        done.transcript.push(ChatEvent::ToolDone {
            id: "a".into(),
            error: Some("Denied".into()),
            review: None,
        });
        done.transcript.push(ChatEvent::Text {
            text: "x".repeat(1000),
        });
        let cfg = TesseraSettings {
            runs: vec![run_as(2, "running"), done],
            ..TesseraSettings::default()
        };
        let live = RunTranscript {
            events: vec![ChatEvent::Text {
                text: "live".into(),
            }],
            truncated: false,
        };
        assert_eq!(transcript_of(&cfg, 2, Some(live.clone())).unwrap(), live);
        assert_eq!(transcript_of(&cfg, 1, None).unwrap().events.len(), 2);
        assert!(transcript_of(&cfg, 3, None).is_err());

        let shown = without_transcripts(cfg, |id| (id == 2).then_some(4));
        assert!(shown.runs.iter().all(|r| r.transcript.events.is_empty()));
        assert_eq!(shown.runs[0].warnings, Some(4));
        assert_eq!(shown.runs[1].warnings, Some(1));
    }

    #[test]
    fn a_paused_workflow_stays_paused_when_its_file_is_renamed() {
        let f = fixture();
        let folder = f.ws.vault_preferences().unwrap().agents_folder;
        pause_agent(&f.ws, &f.state, "digest", true).unwrap();
        let (from, to) = (
            format!("{folder}/digest.md"),
            format!("{folder}/Daily digest.md"),
        );
        f.ws.files.rename(&from, &to, true).unwrap();
        assert!(follow_agent_move(&f.ws, &f.state, &from, &to).unwrap());
        assert_eq!(f.state.tessera().unwrap().paused_agents, ["daily-digest"]);
        // A later workflow named like the old one isn't paused by the old entry.
        f.ws.files
            .create(&format!("{folder}/digest.md"), "Summarize.")
            .unwrap();
        let status = stored_status(&f.ws, &f.state).unwrap();
        let paused = |name: &str| {
            status
                .agents
                .iter()
                .find(|a| a.name == name)
                .unwrap()
                .paused
        };
        assert!(paused("daily-digest") && !paused("digest"));

        // A name set in the definition doesn't change with the file: nothing to follow.
        let named = format!("{folder}/named.md");
        f.ws.files
            .create(&named, "---\nname: Fixed\n---\nGo.")
            .unwrap();
        let moved = format!("{folder}/renamed.md");
        f.ws.files.rename(&named, &moved, true).unwrap();
        assert!(!follow_agent_move(&f.ws, &f.state, &named, &moved).unwrap());
    }

    #[test]
    fn runs_left_running_are_ended_unless_still_going() {
        let now = 10_000;
        let running = |id: u64, pid: Option<u32>, started: i64| AgentRun {
            pid,
            started,
            ..run_as(id, "running")
        };
        let mut cfg = TesseraSettings {
            runs: vec![
                running(1, None, now - 60),      // an older record, no owner
                running(2, Some(7), now - 60),   // this process, not running any more
                running(3, Some(7), now - 60),   // this process, still running
                running(4, Some(8), now - 60),   // another app process, alive
                running(5, Some(9), now - 60),   // another app process, gone
                running(6, Some(8), now - 7200), // longer than any run lasts: the pid was reused
                run_as(7, "done"),
            ],
            ..TesseraSettings::default()
        };
        assert!(reclaim_running(
            &mut cfg,
            now,
            7,
            |id| id == 3,
            |pid| pid == 8
        ));
        let status: Vec<&str> = cfg.runs.iter().map(|r| r.status.as_str()).collect();
        assert_eq!(
            status,
            [
                "interrupted",
                "interrupted",
                "running",
                "running",
                "interrupted",
                "interrupted",
                "done"
            ]
        );
        assert!(cfg.runs[0].finished == Some(now) && cfg.runs[0].error.is_some());
        assert!(!reclaim_running(
            &mut cfg,
            now,
            7,
            |id| id == 3,
            |pid| pid == 8
        ));
    }

    #[test]
    fn a_long_wait_does_not_lose_the_run() {
        for (left_as, ends_as) in [("running", "done"), ("cancelled", "cancelled")] {
            let mut cfg = TesseraSettings::default();
            let add = |cfg: &mut TesseraSettings, run| {
                cfg.runs.insert(0, run);
                trim_runs(&mut cfg.runs);
            };
            add(&mut cfg, run_as(1, "queued"));
            for id in 2..=101 {
                add(&mut cfg, run_as(id, "done"));
            }
            assert!(leave_queue(&mut cfg, 1, |r| r.status = left_as.into()));
            assert_eq!(cfg.runs[0].id, 1);
            add(&mut cfg, run_as(102, "done"));
            let run = cfg.runs.iter_mut().find(|r| r.id == 1).unwrap();
            assert_eq!(run.status, left_as);
            run.status = ends_as.into();
            trim_runs(&mut cfg.runs);
            assert_eq!(ids(&cfg)[..2], [102, 1]);
            assert_eq!(cfg.runs[1].status, ends_as);
        }
    }

    #[test]
    fn only_a_waiting_run_can_leave_the_queue() {
        let mut cfg = TesseraSettings {
            runs: vec![run_as(3, "done"), run_as(2, "queued"), run_as(1, "queued")],
            ..Default::default()
        };
        assert!(leave_queue(&mut cfg, 1, |r| r.status = "cancelled".into()));
        assert_eq!(ids(&cfg), [1, 3, 2]);
        for id in [1, 3, 404] {
            assert!(!leave_queue(&mut cfg, id, |r| r.status = "running".into()));
        }
        assert_eq!(ids(&cfg), [1, 3, 2]);
        let statuses: Vec<_> = cfg.runs.iter().map(|r| r.status.as_str()).collect();
        assert_eq!(statuses, ["cancelled", "done", "queued"]);
    }

    #[test]
    fn waiting_runs_count_as_queued_for_other_processes() {
        let f = fixture();
        f.state
            .update_tessera(|cfg| cfg.runs = vec![run_as(1, "queued"), run_as(2, "done")])
            .unwrap();
        request_run(&f.ws, &f.state, "digest", None, 1).unwrap();
        let status = stored_status(&f.ws, &f.state).unwrap();
        let digest = status.agents.iter().find(|a| a.name == "digest").unwrap();
        assert_eq!(digest.queued, 2);
        assert!(!digest.running);
    }

    /// A run that finished in a second after every note the test made so far.
    fn finished_now(id: u64) -> AgentRun {
        ended_in(id, crate::history::now_ms() / 1000 + 1)
    }

    fn ended_in(id: u64, second: i64) -> AgentRun {
        AgentRun {
            started: second,
            finished: Some(second),
            ..run_as(id, "done")
        }
    }

    /// Waits for a new second to begin, and returns it.
    fn next_second() -> i64 {
        let ms = crate::history::now_ms();
        std::thread::sleep(std::time::Duration::from_millis((1000 - ms % 1000) as u64));
        crate::history::now_ms() / 1000
    }

    /// Asserts that none of `names` appears anywhere in the runs agents get.
    fn assert_never_named(status: &TesseraStatus, names: &[&str]) {
        let text = serde_json::to_string(&status.runs).unwrap();
        for name in names {
            assert!(!text.contains(name), "{name} in {text}");
        }
    }

    fn tool(path: &str, writes: bool) -> ChatEvent {
        ChatEvent::Tool {
            id: path.into(),
            summary: format!("Read {path}"),
            path: Some(path.into()),
            writes,
            mutates: writes,
            shell: false,
        }
    }

    #[test]
    fn agents_never_see_replies_or_subjects_that_are_or_may_be_hidden() {
        let f = fixture();
        // Both exist, so only the folder rule tells them apart.
        for path in ["Open/Plan.md", "Priv\u{e9}/Plan.md"] {
            f.ws.files.create(path, "text").unwrap();
        }
        let ws =
            f.ws.with_source(crate::history::Source::Agent)
                .with_agent_rules(vec![rule("Priv\u{e9}", Access::Hidden)]);
        let on = |subject: RunSubject| AgentRun {
            trigger: Some(subject.label()),
            subject: Some(subject_record(&subject)),
            reply: Some("in French".into()),
            answer: "Plan is done".into(),
            ..finished_now(1)
        };
        let mut status = status(&ws, TesseraSettings::default(), |_| false, |_| 0).unwrap();
        status.runs = vec![
            on(note("Open/Plan.md")),
            on(RunSubject::Task {
                id: "t1".into(),
                title: "Plan".into(),
            }),
            on(note("Priv\u{e9}/Plan.md")),
            on(note("PRIVE\u{301}/Plan.md")),
            // Can't be checked, so treated as hidden.
            on(note("../Plan.md")),
        ];
        redact_for_agents(&ws, &mut status);
        assert!(status.runs.iter().all(|r| r.reply.is_none()));
        for run in &status.runs[..2] {
            assert!(run.subject.is_some());
            assert_eq!(run.answer, "Plan is done");
        }
        for run in &status.runs[2..] {
            assert_eq!(run.subject, None);
            assert_eq!(run.trigger.as_deref(), Some("Run on this"));
            assert_eq!(run.answer, REDACTED_ANSWER);
            assert_eq!(run.error, None);
        }
        assert_never_named(&status, &["in French", "Priv", "PRIV"]);
    }

    #[test]
    fn runs_on_notes_that_moved_away_are_hidden_from_agents() {
        // (moved from, moved to, the folder hidden from agents)
        for (from, to, hidden) in [
            ("Open/Plan.md", "Secret/Plan.md", "Secret"),
            ("Open", "Renamed", "Renamed"),
        ] {
            let f = fixture();
            f.ws.files.create("Open/Plan.md", "text").unwrap();
            f.ws.files.create("Secret/Other.md", "text").unwrap();
            let on = |subject: RunSubject| AgentRun {
                subject: Some(subject_record(&subject)),
                trigger: Some("On Plan".into()),
                answer: "Rewrote Plan.".into(),
                error: Some("couldn't save Open/Plan.md".into()),
                changes: vec!["Edited Open/Plan".into()],
                changed_paths: vec!["Open/Plan.md".into()],
                ..run_as(1, "failed")
            };
            let runs = vec![
                on(note("Open/Plan.md")),
                on(selection("Open/Plan.md", "text")),
            ];
            f.ws.files.rename(from, to, true).unwrap();
            let ws =
                f.ws.with_source(crate::history::Source::Agent)
                    .with_agent_rules(vec![rule(hidden, Access::Hidden)]);
            let mut status = status(&ws, TesseraSettings::default(), |_| false, |_| 0).unwrap();
            status.runs = runs;
            redact_for_agents(&ws, &mut status);
            assert_never_named(&status, &["Plan", "Open"]);
        }
    }

    #[test]
    fn event_runs_on_hidden_notes_are_hidden_from_agents() {
        let f = fixture();
        for path in ["Inbox/Open.md", "Secret/Idea.md"] {
            f.ws.files.create(path, "text").unwrap();
        }
        let ws =
            f.ws.with_source(crate::history::Source::Agent)
                .with_agent_rules(vec![rule("Secret", Access::Hidden)]);
        let on = |path: &str| AgentRun {
            trigger: Some(format!("created in Inbox/ \u{b7} {path}")),
            trigger_path: Some(path.into()),
            answer: format!("Filed {path}"),
            ..finished_now(1)
        };
        let mut status = status(&ws, TesseraSettings::default(), |_| false, |_| 0).unwrap();
        status.runs = vec![on("Inbox/Open.md"), on("Secret/Idea.md")];
        redact_for_agents(&ws, &mut status);
        assert_eq!(
            status.runs[0].trigger_path.as_deref(),
            Some("Inbox/Open.md")
        );
        assert_eq!(status.runs[0].answer, "Filed Inbox/Open.md");
        assert_eq!(status.runs[1].trigger.as_deref(), Some("Event"));
        assert_eq!(status.runs[1].answer, REDACTED_ANSWER);
        assert_never_named(&status, &["Secret", "Idea"]);
    }

    #[test]
    fn runs_touching_notes_hidden_later_are_hidden_from_agents() {
        let f = fixture();
        for path in ["Open/A.md", "Journal/Day.md", "Journal/Read.md"] {
            f.ws.files.create(path, "text").unwrap();
        }
        let base = || AgentRun {
            trigger: Some("Manual".into()),
            ..finished_now(1)
        };
        let runs = vec![
            // Changed a note in a folder hidden since.
            AgentRun {
                changes: vec!["Edited Journal/Day".into()],
                changed_paths: vec!["Journal/Day.md".into()],
                answer: "Added a line to Day.".into(),
                ..base()
            },
            // Only read one: the answer can describe it.
            AgentRun {
                transcript: RunTranscript {
                    events: vec![tool("Journal/Read.md", false)],
                    truncated: false,
                },
                answer: "It says hello.".into(),
                ..base()
            },
            // Names the hidden folder only in its text.
            AgentRun {
                changes: vec!["Copied journal/Day to Open/A".into()],
                changed_paths: vec!["Open/A.md".into()],
                answer: "Copied it.".into(),
                ..base()
            },
            AgentRun {
                error: Some("couldn't read JOURNAL/Read.md".into()),
                ..base()
            },
            // Its transcript was cut short, so what it read isn't known.
            AgentRun {
                transcript: RunTranscript {
                    events: vec![],
                    truncated: true,
                },
                answer: "Done.".into(),
                ..base()
            },
            // Touched only visible notes, and a folder.
            AgentRun {
                changes: vec!["Edited Open/A".into()],
                changed_paths: vec!["Open/A.md".into()],
                transcript: RunTranscript {
                    events: vec![tool("Open/A.md", true), tool("Open", false)],
                    truncated: false,
                },
                answer: "Edited A.".into(),
                ..base()
            },
        ];
        let ws =
            f.ws.with_source(crate::history::Source::Agent)
                .with_agent_rules(vec![rule("Journal", Access::Hidden)]);
        let mut status = status(&ws, TesseraSettings::default(), |_| false, |_| 0).unwrap();
        status.runs = runs;
        redact_for_agents(&ws, &mut status);
        let (hidden, shown) = status.runs.split_at(5);
        for run in hidden {
            assert_eq!(run.answer, REDACTED_ANSWER);
            assert_eq!(run.trigger.as_deref(), Some("Manual"));
            assert!(run.changes.is_empty() && run.changed_paths.is_empty());
            assert!(run.transcript.events.is_empty());
        }
        assert_eq!(
            hidden[3].error.as_deref(),
            Some("This run didn't complete.")
        );
        assert_never_named(
            &TesseraStatus {
                runs: hidden.to_vec(),
                ..status_of(&ws)
            },
            &["Journal", "journal", "JOURNAL", "Day", "Read", "hello"],
        );
        assert_eq!(shown[0].answer, "Edited A.");
        assert_eq!(shown[0].changed_paths, vec!["Open/A.md"]);
        assert_eq!(shown[0].transcript.events.len(), 2);
    }

    #[test]
    fn a_new_note_at_a_moved_notes_path_does_not_show_the_old_runs() {
        // The move comes in the second the runs ended (times in seconds can't order the two), or
        // in a later one.
        for later in [false, true] {
            let f = fixture();
            f.ws.files.create("Open/Plan.md", "private plans").unwrap();
            let ended = ended_in(1, next_second());
            let runs = vec![
                AgentRun {
                    subject: Some(subject_record(&note("Open/Plan.md"))),
                    trigger: Some("On Plan".into()),
                    answer: "Summed up the private plans.".into(),
                    ..ended.clone()
                },
                AgentRun {
                    trigger: Some("created in Open/ \u{b7} Open/Plan.md".into()),
                    trigger_path: Some("Open/Plan.md".into()),
                    changes: vec!["Edited Open/Plan".into()],
                    changed_paths: vec!["Open/Plan.md".into()],
                    answer: "Tidied the private plans.".into(),
                    ..ended
                },
            ];
            if later {
                next_second();
            }
            f.ws.files
                .rename("Open/Plan.md", "Secret/Plan.md", false)
                .unwrap();
            f.ws.files.create("Open/Plan.md", "new").unwrap();
            let ws =
                f.ws.with_source(crate::history::Source::Agent)
                    .with_agent_rules(vec![rule("Secret", Access::Hidden)]);
            let mut status = status_of(&ws);
            status.runs = runs;
            redact_for_agents(&ws, &mut status);
            assert_eq!(status.runs[0].trigger.as_deref(), Some("Run on this"));
            assert_eq!(status.runs[1].trigger.as_deref(), Some("Event"));
            assert_never_named(&status, &["Plan", "Open", "private"]);
        }
    }

    fn status_of(ws: &Workspace) -> TesseraStatus {
        status(ws, TesseraSettings::default(), |_| false, |_| 0).unwrap()
    }

    #[test]
    fn writes_need_the_agents_scope_under_an_allowlist() {
        let f = fixture();
        let ws = f.ws.with_source(crate::history::Source::Agent);
        // Unrestricted (an agent the person runs by hand): allowed.
        pause_all(&ws, &f.state, true).unwrap();
        let ws = ws.with_change_allowlist(vec!["Daily".into(), "planner:".into()]);
        for error in [
            pause_all(&ws, &f.state, false).unwrap_err(),
            pause_agent(&ws, &f.state, "digest", true).unwrap_err(),
            request_run(&ws, &f.state, "digest", None, 1).unwrap_err(),
        ] {
            assert!(matches!(error, Error::Denied(_)), "{error}");
            let message = error.to_string();
            assert!(message.contains("`agents:`"), "{message}");
            assert!(message.contains("Tell the person"), "{message}");
            // Never suggests giving a workflow the scope: the app strips it.
            assert!(!message.contains("suggest they add"), "{message}");
        }
        let cfg = f.state.tessera().unwrap();
        assert!(cfg.paused && cfg.paused_agents.is_empty());
        assert!(f.state.run_requests().unwrap().is_empty());
        let ws = ws.with_change_allowlist(vec!["Daily".into(), "Agents:".into()]);
        pause_all(&ws, &f.state, false).unwrap();
        pause_agent(&ws, &f.state, "digest", true).unwrap();
        request_run(&ws, &f.state, "digest", None, 1).unwrap();
    }

    #[test]
    fn workflow_runs_never_get_the_agents_scope() {
        let f = fixture();
        let mut agent = f.ws.agent("digest").unwrap();
        agent.may_change = vec![
            "Daily".into(),
            "planner:".into(),
            "agents:".into(),
            " Agents :".into(),
        ];
        assert_eq!(workflow_may_change(&agent), vec!["Daily", "planner:"]);
        agent.may_change = vec!["agents:".into()];
        assert_eq!(workflow_may_change(&agent), vec![NO_DIRECT_WRITES]);
        agent.may_change = vec![];
        assert_eq!(workflow_may_change(&agent), vec![NO_DIRECT_WRITES]);
    }

    #[test]
    fn a_parent_run_that_is_not_a_run_id_is_refused() {
        use std::ffi::OsStr;
        assert_eq!(parse_parent_run(None).unwrap(), None);
        assert_eq!(
            parse_parent_run(Some(OsStr::new(" 42 "))).unwrap(),
            Some(42)
        );
        assert!(parse_parent_run(Some(OsStr::new(""))).is_err());
        assert!(parse_parent_run(Some(OsStr::new("forty"))).is_err());
    }

    #[test]
    fn scheduler_activity_follows_the_last_check() {
        let cfg = |last_checked| TesseraSettings {
            last_checked,
            ..Default::default()
        };
        assert!(!scheduler_active(&cfg(0), 100));
        assert!(scheduler_active(&cfg(1_000), 1_060));
        assert!(!scheduler_active(&cfg(1_000), 1_200));
    }
}
