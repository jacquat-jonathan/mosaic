//! The `Context` every service derefs to: change allowlists, history and index access, folder
//! rules and what they let the caller see or change.

use super::*;

impl Context {
    pub(crate) fn change_allowed(&self, path: &str) -> bool {
        self.change_allowlist
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .is_none_or(|allowed| allowed.paths.iter().any(|p| rule_covers(p, path)))
    }

    /// Whether this workspace is restricted by `--may-change`.
    pub(crate) fn has_change_allowlist(&self) -> bool {
        self.change_allowlist
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    /// Why a write to this app data is refused (an allowlist without its scope), if it is. The app
    /// itself is never restricted.
    pub(super) fn app_write_refusal(&self, scope: AppScope) -> Option<String> {
        if self.source() == Source::App {
            return None;
        }
        self.change_allowlist
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(|a| a.refusal(scope))
    }

    /// Refuses a write to app data that the change allowlist doesn't cover (see `AppScope`). Every
    /// core function that writes app state outside the vault's files calls this (or, for the
    /// planner, goes through `PlannerService::write_store`) before changing anything.
    pub fn check_app_write(&self, scope: AppScope) -> Result<()> {
        match self.app_write_refusal(scope) {
            Some(message) => Err(Error::Denied(message)),
            None => Ok(()),
        }
    }

    /// The token stored on this session's proposals (see `proposal_session`).
    pub(crate) fn proposal_session(&self) -> String {
        self.proposal_session
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    /// Whether proposal `id` was made in this agent session (it carries this session's token).
    pub(crate) fn is_own_proposal(&self, id: i64) -> bool {
        self.hist()
            .proposal_owner(id)
            .is_ok_and(|o| o.as_deref() == Some(self.proposal_session().as_str()))
    }

    /// The agent's name, shown in the AI activity log (e.g. the MCP client "claude-code").
    pub fn set_actor(&self, name: &str) {
        *self.actor.lock().unwrap_or_else(|p| p.into_inner()) = Some(name.to_string());
    }

    /// The index for queries: the read-only connection when there is one.
    pub(crate) fn reading(&self) -> MutexGuard<'_, Index> {
        match &self.reader {
            Some(r) => r.lock().unwrap_or_else(|p| p.into_inner()),
            None => self.index(),
        }
    }

    /// The history, opened on first use. When the one on disk can't be opened, an in-memory one
    /// stands in: for the app for the whole session (its versions and ids must stay stable), while
    /// an agent or CLI workspace, which can't change files meanwhile (`require_history`), tries the
    /// disk again now and then.
    pub(crate) fn hist(&self) -> HistoryGuard<'_> {
        let mut slot = self.history.lock().unwrap_or_else(|p| p.into_inner());
        let retry = slot.problem.is_some()
            && self.source() != Source::App
            && slot
                .retry_at
                .is_none_or(|at| std::time::Instant::now() >= at);
        if slot.history.is_none() || retry {
            let opened = match &self.history_root {
                Some(root) => History::open_for(root),
                None => History::in_memory(),
            };
            match opened {
                Ok(mut history) => {
                    slot.notice = history.set_aside.take().map(|p| format!(
                        "This vault's undo history was damaged, so Mosaic set it aside as {} and started a new one. Earlier versions and pending AI proposals are in that file.",
                        p.display()
                    ));
                    slot.problem = None;
                    slot.retry_at = None;
                    self.close_refused_renames(&history);
                    slot.history = Some(history);
                }
                Err(e) => {
                    slot.problem = Some(e.to_string());
                    slot.retry_at = Some(std::time::Instant::now() + HISTORY_RETRY);
                    if slot.history.is_none() {
                        slot.history = Some(History::in_memory().expect("in-memory history"));
                    }
                }
            }
        }
        let mut history = HistoryGuard(slot);
        // Opened lazily, so the run is handed over each time rather than once.
        history.run = *self.run.lock().unwrap_or_else(|p| p.into_inner());
        history
    }

    /// Refuses a change by an agent or the CLI while the vault's history can't be opened: it would
    /// leave no undo, no activity entry, and a proposal the person never sees.
    pub(crate) fn require_history(&self) -> Result<()> {
        if self.source() == Source::App {
            return Ok(());
        }
        match &self.hist().0.problem {
            Some(e) => Err(Error::Invalid(format!(
                "Mosaic can't change files right now: this vault's undo history can't be opened, so the change couldn't be undone or reviewed ({e}). Try again later, or open the vault in the Mosaic app."
            ))),
            None => Ok(()),
        }
    }

    /// Older versions left a refused move open, offering to "fix" links to a note that never
    /// moved. A move not recorded as done whose old name is still there didn't happen: closed.
    pub(super) fn close_refused_renames(&self, history: &History) {
        for op in history.unfinished_renames().unwrap_or_default() {
            if !op.moved
                && path_key(&op.from) != path_key(&op.to)
                && self.vault.stat(&op.from).is_ok()
            {
                let _ = history.finish_rename(op.id);
            }
        }
    }

    pub(crate) fn source(&self) -> Source {
        self.source
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    pub(crate) fn actor(&self) -> Option<String> {
        self.actor.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// The vault's folder rules for agents (Settings › AI). They never apply to the app. When
    /// settings.json can't be read the rules are unknown, so agents are denied rather than let
    /// through as if there were none.
    pub(crate) fn rules(&self) -> Result<Vec<AgentRule>> {
        if self.source() == Source::App {
            return Ok(Vec::new());
        }
        self.folder_rules()
    }

    /// The vault's folder rules for agents whoever asks (`rules` without the app's exemption):
    /// the test override, the rules frozen for this request, or the stored ones. Unreadable rules
    /// are refused, never read as "no rules".
    pub(super) fn folder_rules(&self) -> Result<Vec<AgentRule>> {
        if let Some(rules) = self
            .fixed_rules
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            return Ok(rules.clone());
        }
        let mut frozen = self.frozen_rules.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(rules) = &frozen.rules {
            return Ok(rules.clone());
        }
        let rules = crate::vault_state::rules_for(self.vault.root()).map_err(|_| {
            Error::Denied(
                "Mosaic's folder rules can't be read, so agent access is paused; ask the person to check Settings › AI".into(),
            )
        })?;
        // A ruled folder renamed or moved outside Mosaic leaves its content unprotected wherever it
        // went, so agents are kept out until the person points the rule at it again or removes
        // it. The message names nothing: the folder may be hidden.
        if self.rule_folder_vanished(&rules) {
            return Err(Error::Denied(
                "A folder with a rule for AI is missing (renamed, moved or deleted outside Mosaic), so agent access is paused; ask the person to check Settings › AI".into(),
            ));
        }
        if frozen.depth > 0 {
            frozen.rules = Some(rules.clone());
        }
        Ok(rules)
    }
}

impl Context {
    /// Whether a folder one of `rules` names existed and is gone now (renamed, moved or deleted
    /// outside Mosaic): agents are kept out meanwhile. Anything that can't be checked counts.
    pub fn rule_folder_vanished(&self, rules: &[AgentRule]) -> bool {
        match crate::vault_state::VaultState::peek(self.vault.root()) {
            Ok(Some(state)) => state
                .vanished_rule(rules, |p| self.rule_target_exists(p))
                .unwrap_or(true),
            Ok(None) => false,
            Err(_) => true,
        }
    }

    /// Remembers which of the stored rules' folders exist now, so that one disappearing later
    /// (renamed in Finder before any agent asked) keeps agents out (see `rule_folder_vanished`).
    /// Called when the person sets the rules, when the app opens the vault, and after a move in
    /// Mosaic carries a rule to a new name. Best effort.
    pub fn remember_rule_folders(&self) {
        if let Ok(Some(state)) = crate::vault_state::VaultState::peek(self.vault.root())
            && let Ok(rules) = state.rules()
        {
            let _ = state.vanished_rule(&rules, |p| self.rule_target_exists(p));
        }
    }

    /// Whether the file or folder a rule names exists, matched as rules are (ignoring letter case
    /// and Unicode form), so a rule written `private` for `Private` counts on any disk.
    fn rule_target_exists(&self, path: &str) -> bool {
        let mut dir = self.vault.root().to_path_buf();
        for segment in path.split('/').filter(|s| !s.is_empty()) {
            let want = path_key(segment);
            let found = std::fs::read_dir(&dir).ok().and_then(|entries| {
                entries
                    .flatten()
                    .find(|e| e.file_name().to_str().is_some_and(|n| path_key(n) == want))
            });
            match found {
                Some(entry) => dir = entry.path(),
                None => return false,
            }
        }
        true
    }
}

/// What the caller may see, for filtering lists of paths (listings, search, queries, links). A
/// path is matched as given and as it resolves on disk: a link `Public -> Private` inside the vault
/// doesn't make `Private`'s notes visible as `Public/…`. Folders are resolved once each.
pub(crate) struct Visibility<'a> {
    pub(super) rules: Vec<AgentRule>,
    vault: &'a Vault,
    /// Whether any rule hides anything; without one nothing is resolved.
    pub(super) hides: bool,
    dirs: std::cell::RefCell<HashMap<String, Option<String>>>,
    /// Paths already checked.
    seen: std::cell::RefCell<HashMap<String, bool>>,
}

impl Visibility<'_> {
    pub(crate) fn sees(&self, path: &str) -> bool {
        if !Context::visible(&self.rules, path) {
            return false;
        }
        if !self.hides {
            return true;
        }
        if let Some(seen) = self.seen.borrow().get(path) {
            return *seen;
        }
        // Anything that can't be resolved stays out.
        let sees = match self.real(path) {
            Some(real) => real == path || Context::visible(&self.rules, &real),
            None => false,
        };
        self.seen.borrow_mut().insert(path.to_string(), sees);
        sees
    }

    fn real(&self, path: &str) -> Option<String> {
        if std::fs::symlink_metadata(self.vault.root().join(path))
            .is_ok_and(|m| m.file_type().is_symlink())
        {
            return self.vault.canonical_rel(path).ok();
        }
        let (dir, name) = match path.rfind('/') {
            Some(i) => (&path[..i], &path[i + 1..]),
            None => return Some(path.to_string()),
        };
        let real_dir = self
            .dirs
            .borrow_mut()
            .entry(dir.to_string())
            .or_insert_with(|| self.vault.canonical_rel(dir).ok())
            .clone()?;
        Some(if real_dir.is_empty() {
            name.to_string()
        } else {
            format!("{real_dir}/{name}")
        })
    }
}

impl Context {
    pub(crate) fn visible(rules: &[AgentRule], path: &str) -> bool {
        access_for(rules, path) != Some(Access::Hidden)
    }

    /// The caller's folder rules as a [`Visibility`] filter.
    pub(crate) fn visibility(&self) -> Result<Visibility<'_>> {
        let rules = self.rules()?;
        Ok(Visibility {
            hides: rules.iter().any(|r| r.access == Access::Hidden),
            rules,
            vault: &self.vault,
            dirs: Default::default(),
            seen: Default::default(),
        })
    }

    /// A hidden path reads as "not found", so agents can't tell it exists.
    pub(crate) fn check_read(&self, path: &str) -> Result<()> {
        let norm = normalize(path)?;
        if Context::visible(&self.rules()?, &self.vault.canonical_rel(&norm)?) {
            Ok(())
        } else {
            Err(Error::NotFound(norm))
        }
    }

    /// Refuses changes to read-only or hidden paths — for a folder, to anything inside it too.
    pub(super) fn check_write(&self, path: &str) -> Result<()> {
        self.require_history()?;
        let norm = normalize(path)?;
        let rules = self.rules()?;
        // Rules are matched against the on-disk spelling: `private/x.md` opens `Private/x.md`.
        let real = self.vault.canonical_rel(&norm)?;
        match access_for(&rules, &real) {
            Some(Access::Hidden) => return Err(Error::NotFound(norm)),
            Some(Access::ReadOnly) => return Err(read_only(&norm)),
            Some(Access::Review) | None => {}
        }
        if let Some(r) = rules
            .iter()
            .find(|r| !rule_covers(&r.path, &real) && rule_covers(&real, &r.path))
        {
            return Err(match r.access {
                Access::ReadOnly => read_only(&r.path),
                Access::Hidden => {
                    Error::Denied(format!("{norm} contains folders agents can't change"))
                }
                Access::Review => Error::Denied(format!(
                    "{norm} contains {}, where the person reviews your changes; change files there one by one",
                    r.path
                )),
            });
        }
        Ok(())
    }

    /// Current text and hash of a file, if it exists and is text.
    pub(crate) fn text_of(&self, path: &str) -> Option<(String, String)> {
        // Decided by the name, before reading: a large video or archive is never loaded to be dropped.
        if !crate::kind::FileKind::of(std::path::Path::new(path)).is_text() {
            return None;
        }
        let f = self.vault.read(path).ok()?;
        Some((f.content?, f.hash))
    }

    /// `text_of` for history bookkeeping: also `None`, without reading, for a text file too large
    /// to have history (`history::MAX_BYTES`).
    pub(super) fn history_text_of(&self, path: &str) -> Option<(String, String)> {
        let size = self.vault.stat(path).ok()?.size;
        if size > crate::history::MAX_BYTES as u64 {
            return None;
        }
        self.text_of(path)
    }

    /// Before a change: keeps the file's current content in the history if it isn't there yet.
    /// Returns whether the file existed. History problems never fail the change itself.
    pub(crate) fn keep_before(&self, path: &str) -> bool {
        let Ok(norm) = normalize(path) else {
            return false;
        };
        match self.history_text_of(&norm) {
            Some((text, hash)) => {
                let _ = self.hist().keep_before(&norm, &text, &hash, &self.source());
                true
            }
            None => self.vault.stat(&norm).is_ok(),
        }
    }

    /// After a change: records the file's new content.
    pub(super) fn record(&self, path: &str, action: Action) {
        self.record_as(path, action, &self.source(), self.actor().as_deref());
    }

    /// Records a change using the identity that caused it. Review acceptance uses this to retain
    /// the proposing agent's attribution even though the app applies the change.
    pub(super) fn record_as(
        &self,
        path: &str,
        action: Action,
        source: &Source,
        actor: Option<&str>,
    ) {
        if let Some((text, hash)) = self.history_text_of(path) {
            let _ = self
                .hist()
                .record(path, Some(&text), &hash, source, actor, action, None);
        }
    }

    pub fn index(&self) -> MutexGuard<'_, Index> {
        self.index.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn index_health(&self) -> IndexHealth {
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .snapshot
            .clone()
    }

    /// Invalidate while holding the index mutex, the same ordering used by heartbeat/sync.
    pub(super) fn index_failed(&self, index: &Index, problem: IndexProblem, code: &str) {
        index.invalidate_watch();
        self.health
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .fail(problem, code);
    }

    pub fn watcher_failed(&self, problem: IndexProblem, code: &str) {
        let index = self.index();
        self.index_failed(&index, problem, code);
        let mut health = self.health.lock().unwrap_or_else(|p| p.into_inner());
        health.watcher_required = true;
        health.snapshot.watching = false;
    }

    pub fn watcher_started(&self) {
        let mut health = self.health.lock().unwrap_or_else(|p| p.into_inner());
        health.watcher_required = true;
        health.snapshot.watching = true;
    }

    pub(super) fn refresh_index(&self, path: &str) -> Result<()> {
        let mut index = self.index();
        let result = index.update_path(&self.vault, path);
        if let Err(e) = &result {
            self.index_failed(&index, IndexProblem::Refresh, e.code());
        }
        result
    }

    /// Drops a moved path (and everything under it) from the index.
    pub(super) fn forget_indexed(&self, path: &str) {
        let mut index = self.index();
        if let Err(e) = index.forget(path) {
            self.index_failed(&index, IndexProblem::Refresh, e.code());
        }
    }

    pub(crate) fn reindex(&self, path: &str) {
        // Index errors never fail a successful file operation; the next sync repairs them.
        let _ = self.refresh_index(path);
    }
}

fn read_only(path: &str) -> Error {
    Error::Denied(format!(
        "{path} is read-only for agents (set by the person using Mosaic, in Settings › AI)"
    ))
}
