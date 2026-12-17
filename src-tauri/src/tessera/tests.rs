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
    let source = include_str!("commands.rs");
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
