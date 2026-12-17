//! The workflow commands the UI calls, and what quitting does to running workflows.

use super::*;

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
pub(super) struct TranscriptChanged {
    pub(super) run: u64,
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
pub(super) fn end_group(pgid: u32, escalate: bool) {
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
pub(super) fn process_alive(pid: u32) -> bool {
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
