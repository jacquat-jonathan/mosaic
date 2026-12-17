//! The scheduler's tick: dispatching created notes, draining the queue, and skip records.

use super::*;

pub(super) fn tick(app: &AppHandle, startup: bool) {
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

pub(super) fn new_id(app: &AppHandle, prefix: &str) -> String {
    let state = app.state::<TesseraState>();
    format!(
        "{prefix}-{}-{}",
        Local::now().timestamp_millis(),
        state.next.fetch_add(1, Ordering::SeqCst)
    )
}

/// Queues the `created in` runs of a new note. Runs that won't happen (paused, refused by the
/// queue) go into `skips`, for the caller to record together.
pub(super) fn dispatch_created(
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
pub(super) fn drain_queue(app: &AppHandle, ws: &Arc<mosaic_core::Workspace>) {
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
pub(super) fn queued_agent(ws: &mosaic_core::Workspace, job: &QueuedRun) -> CmdResult<Agent> {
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
pub(super) fn not_started(root: &Path, cause: &RunCause, error: &Error) {
    if let RunCause::On { run, .. } = cause {
        let _ = leave_queue(root, *run, |record| {
            end_waiting(record, "skipped", Some(error.to_string()));
        });
    }
}

/// The record of a run starting now.
pub(super) fn run_record(
    id: u64,
    agent: &str,
    title: &str,
    cause: &RunCause,
    started: i64,
) -> AgentRun {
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
pub(super) struct Skip {
    pub(super) agent: String,
    pub(super) cause: RunCause,
    pub(super) reason: String,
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
pub(super) fn record_skips(app: &AppHandle, root: &Path, skips: Vec<Skip>) {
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
pub(super) fn group_skips(skips: Vec<Skip>) -> Vec<(Skip, usize, Vec<String>)> {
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
pub(super) fn skipped_record(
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
