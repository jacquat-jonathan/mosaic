//! The scheduler's state: the queue, reservations, pauses, live runs and seeding.

use super::*;

impl TesseraState {
    /// Takes the pending run requests into the event queue and compares the pauses with the ones
    /// seen last time. Reads the state file only when it was written since.
    pub(super) fn observe_external(&self, root: &Path) -> External {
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
    pub(super) fn queue_requested(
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
    pub(super) fn take_next(&self, root: &Path) -> Option<(QueuedRun, Reservation)> {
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
    pub(super) fn reserve(&self, root: &Path, agent: &str) -> Option<Reservation> {
        let key = running_key(root, agent);
        lock(&self.running)
            .insert(key.clone())
            .then(|| Reservation {
                running: self.running.clone(),
                key,
            })
    }

    pub(super) fn run_id(&self) -> u64 {
        (Local::now().timestamp_millis() as u64) * 1_000
            + self.next.fetch_add(1, Ordering::SeqCst) % 1_000
    }

    /// Records a run a person started on `subject` as waiting, and queues it. If the queue refuses
    /// it, the record goes again and the reason is the error.
    pub(super) fn queue_on(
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
    pub(super) fn cancel_waiting(&self, root: &Path, id: u64) -> CmdResult<()> {
        if !leave_queue(root, id, |run| end_waiting(run, "cancelled", None))? {
            return Err(Error::Invalid("This run has already started.".into()));
        }
        lock(&self.events).queue.cancel(root, id);
        Ok(())
    }

    /// Records that a run starts now and returns its id; the process may start only after this. A
    /// waiting run is checked again and leaves the queue here, unless it was cancelled or skipped
    /// first. `cause` gets a task's current title.
    pub(super) fn begin(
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
    pub(super) fn enter_vault_seeding(&self, root: &Path) -> (u64, Vec<QueuedRun>) {
        let dropped = self.enter_vault(root, HashSet::new());
        let ticket = self.next.fetch_add(1, Ordering::SeqCst);
        lock(&self.events).seeding = Some(ticket);
        (ticket, dropped)
    }

    /// The vault's files as listed for activation `ticket`; ignored when another activation (of this
    /// vault or another) came since. Whether it was taken.
    pub(super) fn seeded(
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
    pub(super) fn stop_of(&self, id: u64) -> Option<RunStop> {
        lock(&self.procs).get(&id).and_then(|p| p.stop.clone())
    }

    /// Asks a run in progress to end, and signals its process group if an attempt is running.
    /// False if it isn't running here or was asked already.
    pub(super) fn stop_run(&self, id: u64, stop: RunStop) -> bool {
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
    pub(super) fn stop_where(
        &self,
        which: impl Fn(&Proc) -> bool,
        stop: &RunStop,
    ) -> Vec<(u64, PathBuf)> {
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
    pub(super) fn attach(&self, id: u64, pgid: u32) {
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

    pub(super) fn detach(&self, id: u64) {
        if let Some(proc) = lock(&self.procs).get_mut(&id) {
            proc.pgid = None;
        }
    }

    /// Makes `root` the vault whose events and queue count, and records as skipped the runs that
    /// were waiting in the vault being left, or in this one when Mosaic last closed it. Runs going
    /// on in another vault are stopped, and records this vault's runs left `running` end as
    /// interrupted.
    /// Returns the automatic runs that were waiting, which won't start now.
    pub(super) fn enter_vault(&self, root: &Path, known: HashSet<String>) -> Vec<QueuedRun> {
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
    pub(super) fn follow_move(&self, root: &Path, from: &str, to: &str) -> bool {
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
