//! Starting and supervising a run: its prompt, arguments and environment, the process, the
//! watchdog, and collecting its result.

use super::*;

/// Starts a run that doesn't wait: Run now, a schedule or a test event. Refused while the workflow
/// runs.
pub(super) fn start_agent(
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
pub(super) fn spawn(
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
pub(super) fn time_limit(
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
pub(super) fn run_date(
    ws: &mosaic_core::Workspace,
    now: chrono::DateTime<chrono::FixedOffset>,
) -> String {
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
pub(super) fn run_prompt(agent: &Agent, cause: &RunCause, date: &str) -> String {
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
pub(super) struct RunFolder(pub(super) PathBuf);

impl RunFolder {
    fn create(run_id: u64) -> std::io::Result<Self> {
        Self::create_in(&std::env::temp_dir(), run_id)
    }

    pub(super) fn create_in(parent: &Path, run_id: u64) -> std::io::Result<Self> {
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
pub(super) fn server_args(root: &Path, agent: &Agent) -> Vec<String> {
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
pub(super) fn run_args(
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
pub(super) fn run_env(shell: bool) -> &'static [(&'static str, &'static str)] {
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
