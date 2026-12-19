//! Per-vault state Mosaic keeps outside the vault, next to its history in Application Support,
//! under the vault's id (see `vault_id`): `vaults/<id>/rules.json` (agents' folder rules),
//! `bookmarks.json`, `tessera-state.json` (the scheduler's pauses and settings, and its heartbeat,
//! rewritten every 30 s), `tessera-runs.json` (the run history, written only when a run changes),
//! `tessera-requests.json` (runs other processes asked the app to start; see `tessera`) and
//! `workflow-approvals.json` (the workflow definitions the person allowed to run on their own here;
//! see `workflow_approval`).
//! Kept apart from settings.json, a scheduler write can never touch the rules, and all three follow
//! a vault that is moved or renamed.
//!
//! Mosaic 0.20 and earlier kept them in settings.json under the vault's path. They are copied here
//! the first time the vault is used with an id and left in settings.json, so going back to 0.20
//! still finds them. `rules.json` is written last: once it exists, the copy is done.

use crate::error::{Error, Result};
use crate::settings::{AgentRule, Settings, TesseraSettings, app_support_dir, path_key};
use crate::tessera::RunRequest;
use crate::vault_id;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

pub const RULES_FILE: &str = "rules.json";
pub const BOOKMARKS_FILE: &str = "bookmarks.json";
pub const TESSERA_FILE: &str = "tessera-state.json";
/// The run history, kept apart so the scheduler's heartbeat doesn't rewrite it. Older versions kept
/// the runs in `TESSERA_FILE`: they are read from there until this file exists.
pub const TESSERA_RUNS_FILE: &str = "tessera-runs.json";
pub const REQUESTS_FILE: &str = "tessera-requests.json";
/// The app's report of the files open in its tabs (see `open_notes`).
pub const OPEN_NOTES_FILE: &str = "open-notes.json";
/// Notes agents asked the app to show, until it picks them up (see `open_notes`).
pub const OPEN_REQUESTS_FILE: &str = "open-requests.json";
pub const APPROVALS_FILE: &str = "workflow-approvals.json";
/// Present while this Mac has no folder rules of its own for a vault it didn't make the id of (see
/// `rules_unconfirmed`).
pub const UNCONFIRMED_FILE: &str = "rules-unconfirmed";
/// The rule paths (`path_key`) whose folder agents' checks have seen exist (see `vanished_rule`).
pub const SEEN_FILE: &str = "rule-folders-seen.json";

/// Workflow definitions the person allowed to run without them on this Mac (see `workflow_approval`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowApprovals {
    /// Definition path → the content hash that was approved.
    pub approved: BTreeMap<String, String>,
    /// Set when this file was first made for a vault whose workflows had already been scheduled or
    /// run here: the definitions found next are approved as they are, so an upgrade stops nothing.
    pub approve_existing: bool,
}

#[derive(Debug, Clone)]
pub struct VaultState {
    dir: PathBuf,
}

impl VaultState {
    /// The vault's state, giving the vault an id (`.mosaic/vault.json`) if it has none yet.
    pub fn open(root: &Path) -> Result<Self> {
        Self::open_in(root, &support()?)
    }

    /// Like `open`, but never writes into the vault (agent reads): `None` when the vault has no id
    /// yet, in which case settings.json still holds its state.
    pub fn peek(root: &Path) -> Result<Option<Self>> {
        Self::peek_in(root, &support()?)
    }

    /// `open` with the Application Support folder given (tests).
    pub fn open_in(root: &Path, support: &Path) -> Result<Self> {
        let vault = vault_id::identify_with(root, Some(support))?;
        Self::at(support, root, &vault)
    }

    /// `peek` with the Application Support folder given (tests).
    pub fn peek_in(root: &Path, support: &Path) -> Result<Option<Self>> {
        match vault_id::peek(root)? {
            Some(vault) => Self::at(support, root, &vault).map(Some),
            None => Ok(None),
        }
    }

    fn at(support: &Path, root: &Path, vault: &vault_id::VaultIdentity) -> Result<Self> {
        let state = Self::in_dir(support.join("vaults").join(&vault.id))?;
        state.migrate(support, root, vault)?;
        Ok(state)
    }

    /// State kept in `dir` (tests).
    pub fn in_dir(dir: PathBuf) -> Result<Self> {
        std::fs::create_dir_all(&dir).map_err(|e| Error::io(dir.display().to_string(), e))?;
        let state = Self { dir };
        state.start_approvals();
        Ok(state)
    }

    /// Makes `workflow-approvals.json` the first time, before anything else is copied or written
    /// here, from this folder alone: nothing in the vault can mark it as used before. Not written
    /// (an error) leaves nothing approved.
    fn start_approvals(&self) {
        if self.dir.join(APPROVALS_FILE).exists() {
            return;
        }
        let _ = self.locked(|| {
            if self.dir.join(APPROVALS_FILE).exists() {
                return Ok(());
            }
            let used = self
                .read::<TesseraSettings>(TESSERA_FILE)
                .ok()
                .flatten()
                .is_some_and(|t| t.last_checked != 0 || !t.runs.is_empty())
                || self.dir.join(TESSERA_RUNS_FILE).exists();
            self.write(
                APPROVALS_FILE,
                &WorkflowApprovals {
                    approve_existing: used,
                    ..Default::default()
                },
            )
        });
    }

    /// The approved workflow definitions; a missing file approves nothing.
    pub fn approvals(&self) -> Result<WorkflowApprovals> {
        Ok(self.read(APPROVALS_FILE)?.unwrap_or_default())
    }

    /// Read, mutate and persist the approvals under the state lock.
    pub fn update_approvals<T>(
        &self,
        change: impl FnOnce(&mut WorkflowApprovals) -> T,
    ) -> Result<T> {
        self.locked(|| {
            let mut approvals = self.approvals()?;
            let result = change(&mut approvals);
            self.write(APPROVALS_FILE, &approvals)?;
            Ok(result)
        })
    }

    /// Copies this vault's entries out of settings.json once. If settings.json can't be read, nothing
    /// is copied and the error is returned, so agents are refused rather than run without rules.
    /// A copy (or a vault that lost its id file) starts with the folder rules of the vault it came
    /// from. A vault that already had an id but has no rules on this Mac (opened on another Mac,
    /// restored, copied from a vault whose state isn't here) is marked `rules_unconfirmed`.
    fn migrate(&self, support: &Path, root: &Path, vault: &vault_id::VaultIdentity) -> Result<()> {
        let moved_from = vault.moved_from.as_deref();
        if self.dir.join(RULES_FILE).exists() {
            return Ok(());
        }
        self.locked(|| {
            if self.dir.join(RULES_FILE).exists() {
                return Ok(());
            }
            let settings = Settings::try_load_in(support).map_err(|e| unreadable_settings(&e))?;
            let pick = |key: &dyn Fn(&Path) -> bool| {
                std::iter::once(root)
                    .chain(moved_from)
                    .find(|r| key(r))
                    .map(Path::to_path_buf)
            };
            if let Some(r) = pick(&|r| settings.tessera.contains_key(r)) {
                self.write(TESSERA_FILE, &settings.tessera[&r])?;
            }
            let bookmarks = pick(&|r| settings.bookmarks.contains_key(r))
                .map(|r| settings.bookmarks[&r].clone())
                .unwrap_or_default();
            self.write(BOOKMARKS_FILE, &bookmarks)?;
            let inherited = match &vault.copied_from {
                Some(id) => Self {
                    dir: support.join("vaults").join(id),
                }
                .read::<Vec<AgentRule>>(RULES_FILE)?,
                None => None,
            };
            let legacy = pick(&|r| settings.agent_rules.contains_key(r))
                .map(|r| settings.agent_rules[&r].clone());
            if inherited.is_none() && legacy.is_none() && !vault.new {
                self.write(UNCONFIRMED_FILE, &())?;
            }
            let rules = inherited.or(legacy).unwrap_or_default();
            self.write(RULES_FILE, &rules)
        })
    }

    /// Agents' folder rules. A file that can't be read is an error, never "no rules".
    pub fn rules(&self) -> Result<Vec<AgentRule>> {
        Ok(self.read(RULES_FILE)?.unwrap_or_default())
    }

    /// Replaces the rules (an empty list is written too, so old ones are never copied back).
    pub fn set_rules(&self, rules: Vec<AgentRule>) -> Result<()> {
        self.locked(|| self.set_rules_unlocked(rules))
    }

    fn set_rules_unlocked(&self, mut rules: Vec<AgentRule>) -> Result<()> {
        for r in &mut rules {
            r.path = r.path.nfc().collect();
        }
        self.write(RULES_FILE, &rules)?;
        // Only folders of current rules are remembered: a rule removed and made again later for a
        // folder that doesn't exist yet isn't taken for a vanished one.
        if let Some(seen) = self.read::<Vec<String>>(SEEN_FILE)? {
            let keys: Vec<String> = rules.iter().map(|r| path_key(&r.path)).collect();
            let kept: Vec<String> = seen.into_iter().filter(|k| keys.contains(k)).collect();
            self.write(SEEN_FILE, &kept)?;
        }
        // The person has set the rules for this vault here.
        match std::fs::remove_file(self.dir.join(UNCONFIRMED_FILE)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Error::io(
                self.dir.join(UNCONFIRMED_FILE).display().to_string(),
                e,
            )),
            _ => Ok(()),
        }
    }

    /// Whether a rule's folder that existed is gone now (renamed, moved or deleted outside
    /// Mosaic): its content may be unprotected wherever it went. `exists` tells whether a rule's
    /// path is on disk; one seen for the first time is remembered. A rule whose folder was never
    /// seen (made before its folder) doesn't count.
    pub fn vanished_rule(
        &self,
        rules: &[AgentRule],
        exists: impl Fn(&str) -> bool,
    ) -> Result<bool> {
        let seen: Vec<String> = self.read(SEEN_FILE)?.unwrap_or_default();
        let mut found = Vec::new();
        let mut vanished = false;
        for rule in rules {
            let key = path_key(&rule.path);
            if exists(&rule.path) {
                if !seen.contains(&key) {
                    found.push(key);
                }
            } else if seen.contains(&key) {
                vanished = true;
            }
        }
        if !found.is_empty() {
            self.locked(|| {
                let mut seen: Vec<String> = self.read(SEEN_FILE)?.unwrap_or_default();
                for key in found {
                    if !seen.contains(&key) {
                        seen.push(key);
                    }
                }
                self.write(SEEN_FILE, &seen)
            })?;
        }
        Ok(vanished)
    }

    /// Whether the rules were never set on this Mac for a vault that already existed: it may have
    /// had hidden folders elsewhere (another Mac, a copy whose original's state isn't here, a
    /// restore), which agents would now see. Cleared by setting the rules, even to none.
    pub fn rules_unconfirmed(&self) -> bool {
        self.dir.join(UNCONFIRMED_FILE).exists()
    }

    pub fn bookmarks(&self) -> Result<Vec<String>> {
        Ok(self.read(BOOKMARKS_FILE)?.unwrap_or_default())
    }

    /// Applies `change` to the bookmarks and saves them, without duplicates, if it returns true.
    pub fn update_bookmarks(&self, change: impl FnOnce(&mut Vec<String>) -> bool) -> Result<()> {
        self.locked(|| {
            let mut list = self.bookmarks()?;
            if !change(&mut list) {
                return Ok(());
            }
            let mut seen = std::collections::HashSet::new();
            list.retain(|p| seen.insert(p.clone()));
            self.write(BOOKMARKS_FILE, &list)
        })
    }

    /// The scheduler's state: its control file and its run history. A missing file starts from the
    /// defaults. One that can't be read is set aside (`<name>.broken-<unix time>`) and replaced by the
    /// defaults, with a `notice` saying so; broken pauses come back as "everything paused".
    pub fn tessera(&self) -> Result<TesseraSettings> {
        match self.load_tessera(false) {
            Ok((cfg, _)) => Ok(cfg),
            Err(Broken::Io(e)) => Err(e),
            Err(Broken::Parse) => self.locked(|| {
                let (cfg, recovered) = self.recover_tessera()?;
                if recovered {
                    self.save_tessera(&cfg, None)?;
                }
                Ok(cfg)
            }),
        }
    }

    /// Read, mutate and persist under the same cross-process lock. Never replace a stale snapshot.
    /// Only the files whose part changed are written: the runs first, then the control file.
    pub fn update_tessera<T>(&self, change: impl FnOnce(&mut TesseraSettings) -> T) -> Result<T> {
        self.locked(|| {
            let (mut state, recovered) = self.recover_tessera()?;
            let before = (!recovered).then(|| Saved::of(&state));
            let result = change(&mut state);
            self.save_tessera(&state, before.as_ref())?;
            Ok(result)
        })
    }

    /// Like `update_tessera`, for a change to the control part only (pauses, limits, the
    /// heartbeat): the run history is neither read nor written. `change` sees no runs.
    pub fn update_tessera_control<T>(
        &self,
        change: impl FnOnce(&mut TesseraSettings) -> T,
    ) -> Result<T> {
        self.locked(|| {
            let control = match self.parse::<TesseraSettings>(TESSERA_FILE) {
                Ok(Some(state)) if self.dir.join(TESSERA_RUNS_FILE).exists() => state,
                // Still to be split, missing or broken: the whole state, which migrates or
                // recovers it.
                _ => {
                    let (mut state, recovered) = self.recover_tessera()?;
                    let before = (!recovered).then(|| Saved::of(&state));
                    let runs = std::mem::take(&mut state.runs);
                    let result = change(&mut state);
                    state.runs = runs;
                    self.save_tessera(&state, before.as_ref())?;
                    return Ok(result);
                }
            };
            let mut state = TesseraSettings {
                runs: Vec::new(),
                ..control
            };
            let before = control_json(&state)?;
            let result = change(&mut state);
            let after = control_json(&state)?;
            if after != before {
                self.write_raw(TESSERA_FILE, &after)?;
            }
            Ok(result)
        })
    }

    /// The state as stored, or why it can't be read. `recover` sets broken files aside (the lock
    /// must be held).
    fn load_tessera(&self, recover: bool) -> std::result::Result<(TesseraSettings, bool), Broken> {
        let mut recovered = false;
        let mut notices = Vec::new();
        let mut cfg = match self.parse::<TesseraSettings>(TESSERA_FILE) {
            Ok(cfg) => cfg.unwrap_or_default(),
            Err(Broken::Parse) if recover => {
                let aside = self.set_aside(TESSERA_FILE).map_err(Broken::Io)?;
                recovered = true;
                notices.push(format!(
                    "Mosaic couldn't read its workflow settings and set them aside as {aside}. Automatic workflows are paused until you resume them."
                ));
                TesseraSettings {
                    paused: true,
                    ..TesseraSettings::default()
                }
            }
            Err(e) => return Err(e),
        };
        match self.parse::<Vec<crate::settings::AgentRun>>(TESSERA_RUNS_FILE) {
            Ok(Some(runs)) => cfg.runs = runs,
            // Not split yet: the runs are still in the control file.
            Ok(None) => {}
            Err(Broken::Parse) if recover => {
                let aside = self.set_aside(TESSERA_RUNS_FILE).map_err(Broken::Io)?;
                recovered = true;
                cfg.runs = Vec::new();
                notices.push(format!(
                    "Mosaic couldn't read the workflow run history and set it aside as {aside}. New runs start a new history."
                ));
            }
            Err(e) => return Err(e),
        }
        if !notices.is_empty() {
            cfg.notice = Some(notices.join(" "));
        }
        Ok((cfg, recovered))
    }

    /// `load_tessera`, setting broken files aside. Holds the lock.
    fn recover_tessera(&self) -> Result<(TesseraSettings, bool)> {
        self.load_tessera(true).map_err(|e| match e {
            Broken::Io(e) => e,
            Broken::Parse => Error::Invalid("the workflow state can't be read".into()),
        })
    }

    /// Writes what changed since `before` (everything without it): the runs first and synced, so a
    /// crash before the control file is written never loses them, then the control file without
    /// the runs.
    fn save_tessera(&self, state: &TesseraSettings, before: Option<&Saved>) -> Result<()> {
        let now = Saved::of(state);
        let split = self.dir.join(TESSERA_RUNS_FILE).exists();
        if !split || before.is_none_or(|b| b.runs != now.runs) {
            self.write_raw(TESSERA_RUNS_FILE, &now.runs)?;
        }
        if !split || before.is_none_or(|b| b.control != now.control) {
            self.write_raw(TESSERA_FILE, &now.control)?;
        }
        Ok(())
    }

    /// Renames a file that can't be read out of the way; returns its new name.
    fn set_aside(&self, name: &str) -> Result<String> {
        let aside = format!("{name}.broken-{}", chrono::Utc::now().timestamp());
        std::fs::rename(self.dir.join(name), self.dir.join(&aside))
            .map_err(|e| Error::io(self.dir.join(name).display().to_string(), e))?;
        Ok(aside)
    }

    /// Reads a JSON file: `None` if missing, `Broken::Parse` if it isn't what it should be.
    fn parse<T: DeserializeOwned>(&self, name: &str) -> std::result::Result<Option<T>, Broken> {
        let path = self.dir.join(name);
        match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| Broken::Parse),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Broken::Io(Error::io(path.display().to_string(), e))),
        }
    }

    /// When the scheduler's state was last written: lets the app notice another process's change
    /// without reading the whole run history.
    pub fn tessera_modified(&self) -> Option<std::time::SystemTime> {
        std::fs::metadata(self.dir.join(TESSERA_FILE))
            .and_then(|m| m.modified())
            .ok()
    }

    /// Runs requested by other processes that the app hasn't picked up yet.
    pub fn run_requests(&self) -> Result<Vec<RunRequest>> {
        Ok(self.read(REQUESTS_FILE)?.unwrap_or_default())
    }

    /// Read, mutate and persist the run requests under the state lock. Not written when the change
    /// leaves the list as it was, so the app's poll doesn't rewrite the file.
    pub fn update_run_requests<T>(
        &self,
        change: impl FnOnce(&mut Vec<RunRequest>) -> T,
    ) -> Result<T> {
        self.locked(|| {
            let before = self.run_requests()?;
            let mut list = before.clone();
            let result = change(&mut list);
            if list != before {
                self.write(REQUESTS_FILE, &list)?;
            }
            Ok(result)
        })
    }

    /// The files the app last reported open in its tabs, if it ever did.
    pub fn open_notes(&self) -> Result<Option<crate::open_notes::OpenNotes>> {
        self.read(OPEN_NOTES_FILE)
    }

    /// Replaces the app's report of its open tabs.
    pub fn set_open_notes(&self, report: &crate::open_notes::OpenNotes) -> Result<()> {
        self.locked(|| self.write(OPEN_NOTES_FILE, report))
    }

    /// Read, mutate and persist the notes waiting to be shown in the app, under the state lock.
    /// Not written when the change leaves the list as it was, so the app's poll doesn't rewrite
    /// the file.
    pub fn update_open_requests<T>(
        &self,
        change: impl FnOnce(&mut Vec<crate::open_notes::OpenRequest>) -> T,
    ) -> Result<T> {
        self.locked(|| {
            let before: Vec<crate::open_notes::OpenRequest> =
                self.read(OPEN_REQUESTS_FILE)?.unwrap_or_default();
            let mut list = before.clone();
            let result = change(&mut list);
            if list != before {
                self.write(OPEN_REQUESTS_FILE, &list)?;
            }
            Ok(result)
        })
    }

    fn read<T: DeserializeOwned>(&self, name: &str) -> Result<Option<T>> {
        let path = self.dir.join(name);
        match crate::settings::read_or_backup(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| Error::Invalid(format!("{} can't be read: {e}", path.display()))),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(Error::io(path.display().to_string(), e)),
        }
    }

    /// Written whole, then renamed over the old file: a half-written file is never seen.
    fn write<T: Serialize + ?Sized>(&self, name: &str, value: &T) -> Result<()> {
        let json = serde_json::to_vec_pretty(value).map_err(|e| Error::Invalid(e.to_string()))?;
        self.write_raw(name, &json)
    }

    /// Written whole and synced to disk, then renamed over the old file: neither a half-written
    /// file nor (after a power loss) an empty one is ever seen.
    fn write_raw(&self, name: &str, json: &[u8]) -> Result<()> {
        let io = |e: std::io::Error| Error::io(self.dir.join(name).display().to_string(), e);
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir).map_err(io)?;
        std::io::Write::write_all(&mut tmp, json).map_err(io)?;
        crate::settings::persist_durably(tmp, &self.dir.join(name)).map_err(io)
    }

    /// Serializes read-modify-write between the app, the CLI and MCP servers.
    fn locked<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let path = self.dir.join("state.lock");
        let io = |e: std::io::Error| Error::io(path.display().to_string(), e);
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(&path)
            .map_err(io)?;
        lock.lock().map_err(io)?;
        f()
    }
}

/// Why a state file couldn't be read.
enum Broken {
    Io(Error),
    /// It isn't valid: set aside when recovering.
    Parse,
}

/// The scheduler's state as its two files hold it.
struct Saved {
    control: Vec<u8>,
    runs: Vec<u8>,
}

impl Saved {
    fn of(state: &TesseraSettings) -> Self {
        Saved {
            control: control_json(state).unwrap_or_default(),
            runs: serde_json::to_vec(&state.runs).unwrap_or_default(),
        }
    }
}

/// The control file: the state without its runs.
fn control_json(state: &TesseraSettings) -> Result<Vec<u8>> {
    let mut value = serde_json::to_value(state).map_err(|e| Error::Invalid(e.to_string()))?;
    if let Some(map) = value.as_object_mut() {
        map.remove("runs");
    }
    serde_json::to_vec_pretty(&value).map_err(|e| Error::Invalid(e.to_string()))
}

fn support() -> Result<PathBuf> {
    app_support_dir().ok_or_else(|| Error::Invalid("HOME is not set".into()))
}

fn unreadable_settings(e: &std::io::Error) -> Error {
    Error::Invalid(format!("Mosaic's settings can't be read ({e})"))
}

/// The folder rules agents get for the vault at `root`: from its state, or from settings.json while
/// the vault has no id yet. Never writes into the vault.
pub fn rules_for(root: &Path) -> Result<Vec<AgentRule>> {
    rules_in(root, &support()?)
}

/// `rules_for` with the Application Support folder given (tests). A copy the app hasn't opened
/// yet, or a vault whose id file went missing, gets the rules of the vault it came from.
pub fn rules_in(root: &Path, support: &Path) -> Result<Vec<AgentRule>> {
    if let Some(state) = VaultState::peek_in(root, support)? {
        return state.rules();
    }
    if let Some(id) = vault_id::fallback_id(root, support)? {
        let from = VaultState {
            dir: support.join("vaults").join(id),
        };
        if let Some(rules) = from.read(RULES_FILE)? {
            return Ok(rules);
        }
    }
    Settings::try_load_in(support)
        .map(|s| s.agent_rules(root))
        .map_err(|e| unreadable_settings(&e))
}

/// The vault's bookmarks, read the same way as `rules_for`.
pub fn bookmarks_for(root: &Path) -> Result<Vec<String>> {
    match VaultState::peek(root)? {
        Some(state) => state.bookmarks(),
        None => Ok(Settings::load().bookmarks(root)),
    }
}

/// Changes the vault's bookmarks where they are kept (see `rules_for`).
pub fn update_bookmarks_for(
    root: &Path,
    change: impl FnOnce(&mut Vec<String>) -> bool,
) -> Result<()> {
    match VaultState::peek(root)? {
        Some(state) => state.update_bookmarks(change),
        None => Settings::update(|s| {
            let mut list = s.bookmarks(root);
            let changed = change(&mut list);
            if changed {
                s.set_bookmarks(root, list);
            }
            changed
        })
        .map_err(|e| unreadable_settings(&e)),
    }
}

/// Changes the vault's folder rules where they are kept (see `rules_for`), under the state lock.
pub fn update_rules_for(
    root: &Path,
    change: impl FnOnce(&mut Vec<AgentRule>) -> bool,
) -> Result<()> {
    match VaultState::peek(root)? {
        Some(state) => state.locked(|| {
            let mut list = state.rules()?;
            if change(&mut list) {
                state.set_rules_unlocked(list)?;
            }
            Ok(())
        }),
        None => Settings::try_update(|s| {
            let mut list = s.agent_rules(root);
            let changed = change(&mut list);
            if changed {
                s.set_agent_rules(root, list);
            }
            Ok(((), changed))
        })
        .map_err(|e| unreadable_settings(&e)),
    }
}

fn moved_rule(rule: &AgentRule, from: &str, to: &str) -> Option<AgentRule> {
    if from.is_empty() {
        return None;
    }
    let rest = crate::paths::rest_below(&rule.path, from)?;
    let mut moved = rule.clone();
    moved.path = if rest.is_empty() {
        to.nfc().collect()
    } else {
        format!("{to}/{rest}").nfc().collect()
    };
    Some(moved)
}

/// First half of making rules follow a move of `from` to `to`: adds a copy of every rule on
/// `from` or inside it at its new path, keeping the old ones, so both names stay covered while the
/// move happens. A case-only move (same `path_key`) just respells them. Returns the copies added,
/// for `forget_moved_rules` or, if the move fails, `undo_moved_rules`.
pub fn copy_moved_rules(rules: &mut Vec<AgentRule>, from: &str, to: &str) -> Vec<AgentRule> {
    if path_key(from) == path_key(to) {
        for r in rules.iter_mut() {
            if let Some(m) = moved_rule(r, from, to) {
                *r = m;
            }
        }
        return Vec::new();
    }
    let same = |a: &AgentRule, b: &AgentRule| {
        path_key(&a.path) == path_key(&b.path)
            && a.access == b.access
            && a.written_as == b.written_as
    };
    // Each copy goes right after its rule, so the list keeps its order once the old ones go.
    let mut added: Vec<AgentRule> = Vec::new();
    let mut i = 0;
    while i < rules.len() {
        if let Some(m) = moved_rule(&rules[i], from, to)
            && !rules.iter().chain(&added).any(|r| same(r, &m))
        {
            added.push(m.clone());
            rules.insert(i + 1, m);
            i += 1;
        }
        i += 1;
    }
    added
}

/// Second half, once the move happened: drops the rules on `from` and inside it (not those on
/// the new name). Returns whether anything changed.
pub fn forget_moved_rules(rules: &mut Vec<AgentRule>, from: &str, to: &str) -> bool {
    if path_key(from) == path_key(to) || from.is_empty() {
        return false;
    }
    let before = rules.len();
    rules.retain(|r| {
        crate::paths::rest_below(&r.path, from).is_none()
            || crate::paths::rest_below(&r.path, to).is_some()
    });
    rules.len() != before
}

/// When the move failed: removes the copies `copy_moved_rules` added, and nothing else.
pub fn undo_moved_rules(rules: &mut Vec<AgentRule>, added: &[AgentRule]) -> bool {
    let before = rules.len();
    for a in added {
        if let Some(i) = rules.iter().rposition(|r| r == a) {
            rules.remove(i);
        }
    }
    rules.len() != before
}

/// Makes bookmarks follow a move of `from` to `to` (also inside a moved folder). Returns whether
/// anything changed.
pub fn remap_bookmarks(list: &mut [String], from: &str, to: &str) -> bool {
    let mut changed = false;
    for p in list.iter_mut() {
        if let Some(m) = crate::paths::moved(p, from, to) {
            *p = m;
            changed = true;
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::{Access, AgentRun};

    fn folder(parent: &Path, name: &str) -> PathBuf {
        let p = parent.join(name);
        std::fs::create_dir_all(&p).unwrap();
        std::fs::canonicalize(p).unwrap()
    }

    fn rule(path: &str, access: Access) -> AgentRule {
        AgentRule {
            path: path.into(),
            access,
            written_as: None,
        }
    }

    /// settings.json as Mosaic 0.20 wrote it for the vault at `root`.
    fn old_settings(support: &Path, root: &Path) -> Vec<u8> {
        let mut s = Settings::default();
        s.set_agent_rules(root, vec![rule("Private", Access::Hidden)]);
        s.set_bookmarks(root, vec!["A.md".into()]);
        s.set_tessera(
            root,
            TesseraSettings {
                last_checked: 42,
                ..Default::default()
            },
        );
        let json = serde_json::to_vec_pretty(&s).unwrap();
        std::fs::write(support.join("settings.json"), &json).unwrap();
        json
    }

    fn run(id: u64) -> AgentRun {
        serde_json::from_value(serde_json::json!({
            "id": id, "agent": "test", "title": "Test", "started": 1,
            "finished": null, "late": false, "status": "running", "answer": "",
            "error": null, "proposals": 0
        }))
        .unwrap()
    }

    #[test]
    fn concurrent_completions_and_preferences_preserve_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(dir.path().into()).unwrap();
        state
            .update_tessera(|s| s.runs = vec![run(1), run(2)])
            .unwrap();
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        std::thread::scope(|scope| {
            for id in 1..=2 {
                let state = state.clone();
                let barrier = barrier.clone();
                scope.spawn(move || {
                    // Both jobs have observed the same pre-completion state.
                    assert!(
                        state
                            .tessera()
                            .unwrap()
                            .runs
                            .iter()
                            .all(|r| r.finished.is_none())
                    );
                    barrier.wait();
                    state
                        .update_tessera(|s| {
                            let run = s.runs.iter_mut().find(|r| r.id == id).unwrap();
                            run.finished = Some(42);
                            run.status = "done".into();
                            run.transcript.push(crate::chat::ChatEvent::Text {
                                text: format!("run {id}"),
                            });
                        })
                        .unwrap();
                });
            }
            barrier.wait();
            state
                .update_tessera(|s| {
                    s.paused = true;
                    s.last_checked = 42;
                })
                .unwrap();
        });
        let saved = state.tessera().unwrap();
        assert!(saved.paused);
        assert_eq!(saved.last_checked, 42);
        assert!(
            saved
                .runs
                .iter()
                .all(|r| r.finished == Some(42) && r.transcript.events.len() == 1)
        );
    }

    #[test]
    fn a_broken_control_file_is_set_aside_and_workflows_pause() {
        let dir = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(dir.path().into()).unwrap();
        state.update_tessera(|s| s.runs = vec![run(1)]).unwrap();
        // A crash or a full disk left the file truncated.
        std::fs::write(dir.path().join(TESSERA_FILE), "{broken").unwrap();
        let cfg = state.tessera().unwrap();
        assert!(cfg.paused);
        assert_eq!(cfg.runs.len(), 1);
        let notice = cfg.notice.unwrap();
        assert!(notice.contains("paused"), "{notice}");
        let aside: Vec<_> = std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("tessera-state.json.broken-"))
            .collect();
        assert_eq!(aside.len(), 1);
        assert_eq!(
            std::fs::read_to_string(dir.path().join(&aside[0])).unwrap(),
            "{broken"
        );
        // From then on it works as before, and remembers the notice until it is dismissed.
        state.update_tessera(|s| s.last_checked = 5).unwrap();
        let cfg = state.tessera().unwrap();
        assert!(cfg.paused && cfg.notice.is_some() && cfg.last_checked == 5);
        state.update_tessera_control(|s| s.notice = None).unwrap();
        assert!(state.tessera().unwrap().notice.is_none());
    }

    #[test]
    fn a_broken_run_history_is_set_aside_and_the_pauses_stay() {
        let dir = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(dir.path().into()).unwrap();
        state
            .update_tessera(|s| {
                s.paused_agents = vec!["digest".into()];
                s.runs = vec![run(1)];
            })
            .unwrap();
        std::fs::write(dir.path().join(TESSERA_RUNS_FILE), "[{").unwrap();
        let changed = state.update_tessera(|s| s.runs.len()).unwrap();
        assert_eq!(changed, 0);
        let cfg = state.tessera().unwrap();
        assert!(!cfg.paused);
        assert_eq!(cfg.paused_agents, ["digest"]);
        assert!(cfg.notice.unwrap().contains("run history"));
    }

    #[test]
    fn runs_move_to_their_own_file_and_the_heartbeat_leaves_them_alone() {
        let dir = tempfile::tempdir().unwrap();
        // Written by an older Mosaic: the runs are in the control file.
        let old = serde_json::json!({"paused": true, "last_checked": 7, "runs": [run(1)]});
        std::fs::write(dir.path().join(TESSERA_FILE), old.to_string()).unwrap();
        let state = VaultState::in_dir(dir.path().into()).unwrap();
        assert_eq!(state.tessera().unwrap().runs.len(), 1);

        state
            .update_tessera_control(|s| s.last_checked = 8)
            .unwrap();
        let control = std::fs::read_to_string(dir.path().join(TESSERA_FILE)).unwrap();
        assert!(!control.contains("\"runs\""), "{control}");
        let cfg = state.tessera().unwrap();
        assert_eq!((cfg.runs.len(), cfg.last_checked, cfg.paused), (1, 8, true));

        // The heartbeat writes the small file only.
        let runs = dir.path().join(TESSERA_RUNS_FILE);
        std::fs::write(
            &runs,
            format!("{}\n", std::fs::read_to_string(&runs).unwrap()),
        )
        .unwrap();
        let before = std::fs::read(&runs).unwrap();
        state
            .update_tessera_control(|s| s.last_checked = 9)
            .unwrap();
        state.update_tessera(|s| s.paused = false).unwrap();
        assert_eq!(std::fs::read(&runs).unwrap(), before);
        state.update_tessera(|s| s.runs.clear()).unwrap();
        assert_ne!(std::fs::read(&runs).unwrap(), before);
        assert_eq!(state.tessera().unwrap().last_checked, 9);
    }

    #[test]
    fn state_process_writer() {
        let Some(dir) = std::env::var_os("MOSAIC_STATE_TEST_DIR") else {
            return;
        };
        let state = VaultState::in_dir(dir.into()).unwrap();
        // A pipe barrier starts independently opened writers together without sleep-based ordering.
        use std::io::Read;
        std::io::stdin().read_exact(&mut [0u8; 1]).unwrap();
        for _ in 0..25 {
            state.update_tessera(|s| s.last_checked += 1).unwrap();
        }
    }

    #[test]
    fn independent_process_writers_do_not_lose_updates() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let mut children: Vec<_> = (0..3)
            .map(|_| {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "vault_state::tests::state_process_writer"])
                    .env("MOSAIC_STATE_TEST_DIR", dir.path())
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for child in &mut children {
            child.stdin.take().unwrap().write_all(b"!").unwrap();
        }
        for child in &mut children {
            assert!(child.wait().unwrap().success());
        }
        assert_eq!(
            VaultState::in_dir(dir.path().into())
                .unwrap()
                .tessera()
                .unwrap()
                .last_checked,
            75
        );
    }

    #[test]
    fn a_vaults_state_moves_out_of_settings_json_once_and_stays_there_for_a_downgrade() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        let before = old_settings(&support, &root);

        let state = VaultState::open_in(&root, &support).unwrap();
        assert_eq!(
            state.rules().unwrap(),
            vec![rule("Private", Access::Hidden)]
        );
        assert_eq!(state.bookmarks().unwrap(), vec!["A.md"]);
        assert_eq!(state.tessera().unwrap().last_checked, 42);
        assert_eq!(
            std::fs::read(support.join("settings.json")).unwrap(),
            before
        );

        // Clearing every rule is kept: the old ones are never copied back.
        state.set_rules(vec![]).unwrap();
        let again = VaultState::open_in(&root, &support).unwrap();
        assert!(again.rules().unwrap().is_empty());
    }

    #[test]
    fn a_moved_vault_finds_its_state_under_its_old_path() {
        let d = tempfile::tempdir().unwrap();
        let support = folder(d.path(), "support");
        let old = folder(d.path(), "Old");
        crate::vault_id::identify(&old).unwrap();
        old_settings(&support, &old);
        std::fs::rename(&old, d.path().join("New")).unwrap();
        let new = std::fs::canonicalize(d.path().join("New")).unwrap();

        // An agent read migrates without writing into the vault.
        let before = std::fs::read(new.join(crate::vault_id::FILE)).unwrap();
        let state = VaultState::peek_in(&new, &support).unwrap().unwrap();
        assert_eq!(
            state.rules().unwrap(),
            vec![rule("Private", Access::Hidden)]
        );
        assert_eq!(
            std::fs::read(new.join(crate::vault_id::FILE)).unwrap(),
            before
        );
    }

    /// A Finder duplicate of the vault at `root`: a new folder holding the same `vault.json`.
    fn duplicate(root: &Path, to: &Path) -> PathBuf {
        let copy = folder(
            to.parent().unwrap(),
            &to.file_name().unwrap().to_string_lossy(),
        );
        std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
        std::fs::copy(
            root.join(crate::vault_id::FILE),
            copy.join(crate::vault_id::FILE),
        )
        .unwrap();
        copy
    }

    #[test]
    fn a_copy_of_a_vault_keeps_its_folder_rules() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        let hidden = vec![rule("Private", Access::Hidden)];
        let original = VaultState::open_in(&root, &support).unwrap();
        original.set_rules(hidden.clone()).unwrap();
        let copy = duplicate(&root, &d.path().join("Vault copy"));
        // An agent reaching the copy before the app does gets the original's rules.
        assert_eq!(rules_in(&copy, &support).unwrap(), hidden);
        let copied = VaultState::open_in(&copy, &support).unwrap();
        assert_eq!(copied.rules().unwrap(), hidden);
        assert!(!copied.rules_unconfirmed());
        assert_ne!(
            crate::vault_id::peek(&copy).unwrap().unwrap().id,
            crate::vault_id::peek(&root).unwrap().unwrap().id
        );
        // Each changes its own rules from then on.
        copied.set_rules(vec![]).unwrap();
        assert_eq!(original.rules().unwrap(), hidden);
    }

    #[cfg(unix)]
    #[test]
    fn a_copy_is_a_copy_even_when_the_original_moved_too() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Notes"));
        let hidden = vec![rule("Private", Access::Hidden)];
        VaultState::open_in(&root, &support)
            .unwrap()
            .set_rules(hidden.clone())
            .unwrap();
        let id = crate::vault_id::peek(&root).unwrap().unwrap().id;
        let copy = duplicate(&root, &d.path().join("Notes copy"));
        std::fs::rename(&root, d.path().join("Notes old")).unwrap();
        std::fs::rename(&copy, d.path().join("Notes new")).unwrap();
        let (old, new) = (
            std::fs::canonicalize(d.path().join("Notes old")).unwrap(),
            std::fs::canonicalize(d.path().join("Notes new")).unwrap(),
        );
        assert!(VaultState::peek_in(&new, &support).unwrap().is_none());
        assert_eq!(rules_in(&new, &support).unwrap(), hidden);
        let copied = VaultState::open_in(&new, &support).unwrap();
        let moved = VaultState::open_in(&old, &support).unwrap();
        assert_eq!(crate::vault_id::peek(&old).unwrap().unwrap().id, id);
        assert_ne!(crate::vault_id::peek(&new).unwrap().unwrap().id, id);
        assert_eq!(copied.rules().unwrap(), hidden);
        assert_eq!(moved.rules().unwrap(), hidden);
    }

    #[test]
    fn a_vault_that_lost_its_id_file_keeps_its_folder_rules() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        let hidden = vec![rule("Private", Access::Hidden)];
        VaultState::open_in(&root, &support)
            .unwrap()
            .set_rules(hidden.clone())
            .unwrap();
        let id = crate::vault_id::peek(&root).unwrap().unwrap().id;
        // A sync that drops dot-folders.
        std::fs::remove_dir_all(root.join(".mosaic")).unwrap();
        assert_eq!(rules_in(&root, &support).unwrap(), hidden);
        let state = VaultState::open_in(&root, &support).unwrap();
        assert_eq!(state.rules().unwrap(), hidden);
        assert!(!state.rules_unconfirmed());
        assert_ne!(crate::vault_id::peek(&root).unwrap().unwrap().id, id);
    }

    #[test]
    fn a_known_vault_without_rules_on_this_mac_is_marked_until_they_are_set() {
        let d = tempfile::tempdir().unwrap();
        let (here, elsewhere) = (folder(d.path(), "here"), folder(d.path(), "elsewhere"));
        let root = folder(d.path(), "Vault");
        // Opened first on another Mac (another Application Support folder).
        VaultState::open_in(&root, &elsewhere)
            .unwrap()
            .set_rules(vec![rule("Private", Access::Hidden)])
            .unwrap();
        assert!(
            !VaultState::open_in(&root, &elsewhere)
                .unwrap()
                .rules_unconfirmed()
        );
        let state = VaultState::open_in(&root, &here).unwrap();
        assert!(state.rules().unwrap().is_empty());
        assert!(state.rules_unconfirmed());
        // Setting the rules here, even to none, confirms them.
        state.set_rules(vec![]).unwrap();
        assert!(!state.rules_unconfirmed());
        // A vault Mosaic has never seen starts without the mark.
        let fresh = folder(d.path(), "Fresh");
        assert!(
            !VaultState::open_in(&fresh, &here)
                .unwrap()
                .rules_unconfirmed()
        );
    }

    #[test]
    fn only_a_ruled_folder_that_was_seen_counts_as_vanished() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        let state = VaultState::open_in(&root, &support).unwrap();
        let rules = vec![
            rule("Private", Access::Hidden),
            rule("Reports", Access::Review),
        ];
        let on_disk = |present: &'static [&'static str]| {
            move |p: &str| present.iter().any(|q| path_key(q) == path_key(p))
        };
        // `Reports` was ruled before it was made: never seen, so missing is fine.
        assert!(!state.vanished_rule(&rules, on_disk(&["Private"])).unwrap());
        assert!(state.vanished_rule(&rules, on_disk(&[])).unwrap());
        // Removing the rule forgets the folder; ruled again before it exists, it doesn't count.
        state
            .set_rules(vec![rule("Reports", Access::Review)])
            .unwrap();
        state.set_rules(rules.clone()).unwrap();
        assert!(!state.vanished_rule(&rules, on_disk(&[])).unwrap());
    }

    #[test]
    fn a_vault_without_an_id_is_left_alone() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        assert!(VaultState::peek_in(&root, &support).unwrap().is_none());
        assert!(!root.join(".mosaic").exists());
        assert!(!support.join("vaults").exists());
    }

    #[test]
    fn unreadable_rules_or_settings_are_errors_never_no_rules() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        std::fs::write(support.join("settings.json"), "{ half written").unwrap();
        assert!(VaultState::open_in(&root, &support).is_err());
        let id = crate::vault_id::peek(&root).unwrap().unwrap().id;
        assert!(!support.join("vaults").join(&id).join(RULES_FILE).exists());

        std::fs::write(support.join("settings.json"), "{}").unwrap();
        let state = VaultState::open_in(&root, &support).unwrap();
        std::fs::write(support.join("vaults").join(&id).join(RULES_FILE), "[{").unwrap();
        assert!(state.rules().is_err());
    }

    #[test]
    fn scheduler_writes_never_touch_settings_json_or_the_rules() {
        let d = tempfile::tempdir().unwrap();
        let (support, root) = (folder(d.path(), "support"), folder(d.path(), "Vault"));
        let before = old_settings(&support, &root);
        let state = VaultState::open_in(&root, &support).unwrap();
        let rules = std::fs::read(state.dir.join(RULES_FILE)).unwrap();
        let mut t = state.tessera().unwrap();
        t.last_checked = 99;
        t.runs.push(AgentRun {
            id: 1,
            agent: "a".into(),
            title: "A".into(),
            started: 1,
            finished: None,
            late: false,
            trigger: None,
            trigger_path: None,
            chain_id: None,
            chain_depth: None,
            model: None,
            attempts: 1,
            status: "running".into(),
            answer: String::new(),
            error: None,
            proposals: 0,
            changes: vec![],
            changed_paths: vec![],
            proposal_ids: vec![],
            transcript: crate::chat::RunTranscript {
                events: vec![crate::chat::ChatEvent::Text {
                    text: "Working on [[Note]]".into(),
                }],
                truncated: false,
            },
            subject: None,
            reply: None,
            pid: None,
            warnings: None,
        });
        state.update_tessera(|state| *state = t.clone()).unwrap();
        assert_eq!(state.tessera().unwrap().last_checked, 99);
        assert_eq!(
            VaultState::open_in(&root, &support)
                .unwrap()
                .tessera()
                .unwrap()
                .runs[0]
                .transcript,
            t.runs[0].transcript
        );
        assert_eq!(
            std::fs::read(support.join("settings.json")).unwrap(),
            before
        );
        assert_eq!(std::fs::read(state.dir.join(RULES_FILE)).unwrap(), rules);
    }

    #[test]
    fn bookmarks_stay_unique_and_follow_moves() {
        let d = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(d.path().join("v")).unwrap();
        state
            .update_bookmarks(|l| {
                *l = vec![
                    "Notes/x.md".into(),
                    "Notes".into(),
                    "Notes2/y.md".into(),
                    "Notes".into(),
                ];
                true
            })
            .unwrap();
        assert_eq!(
            state.bookmarks().unwrap(),
            vec!["Notes/x.md", "Notes", "Notes2/y.md"]
        );
        state
            .update_bookmarks(|l| remap_bookmarks(l, "Notes", "Archive/Notes"))
            .unwrap();
        assert_eq!(
            state.bookmarks().unwrap(),
            vec!["Archive/Notes/x.md", "Archive/Notes", "Notes2/y.md"]
        );
        let mut list = state.bookmarks().unwrap();
        assert!(!remap_bookmarks(&mut list, "Missing.md", "Other.md"));
    }

    #[test]
    fn rules_follow_a_move_by_the_key_they_are_matched_with() {
        let paths = |l: &[AgentRule]| l.iter().map(|r| r.path.clone()).collect::<Vec<_>>();
        let mut list = vec![
            rule("private", Access::Hidden),
            rule("Private/Sub", Access::ReadOnly),
            rule("Private2", Access::Hidden),
            rule("Café", Access::Review),
            rule("", Access::Review),
        ];
        // The copies are added; the old names stay covered until the move is done.
        let added = copy_moved_rules(&mut list, "Private", "Archive/Personal");
        assert_eq!(paths(&added), ["Archive/Personal", "Archive/Personal/Sub"]);
        assert_eq!(list.len(), 7);
        assert!(forget_moved_rules(&mut list, "Private", "Archive/Personal"));
        assert_eq!(
            paths(&list),
            [
                "Archive/Personal",
                "Archive/Personal/Sub",
                "Private2",
                "Café",
                ""
            ]
        );
        // NFD and NFC spellings are one name; the new path is stored in NFC.
        copy_moved_rules(&mut list, "Cafe\u{301}", "Bistro\u{301}");
        forget_moved_rules(&mut list, "Cafe\u{301}", "Bistro\u{301}");
        assert!(paths(&list).contains(&"Bistr\u{f3}".to_string()));
        // A case-only move just respells; nothing to forget afterwards.
        assert!(copy_moved_rules(&mut list, "private2", "PRIVATE2").is_empty());
        assert!(!forget_moved_rules(&mut list, "private2", "PRIVATE2"));
        assert_eq!(paths(&list)[2], "PRIVATE2");
        // A rule already there isn't doubled, and undo takes back only what was added.
        let mut list = vec![rule("A", Access::Hidden), rule("B", Access::Hidden)];
        assert!(copy_moved_rules(&mut list, "A", "B").is_empty());
        let mut list = vec![rule("A", Access::Hidden), rule("B", Access::ReadOnly)];
        let added = copy_moved_rules(&mut list, "A", "B");
        assert!(undo_moved_rules(&mut list, &added));
        assert_eq!(
            list,
            [rule("A", Access::Hidden), rule("B", Access::ReadOnly)]
        );
        assert!(!undo_moved_rules(&mut list, &[]));
        // The vault root and unrelated names never move.
        assert!(copy_moved_rules(&mut list, "", "X").is_empty());
        assert!(!forget_moved_rules(&mut list, "", "X"));
        assert!(copy_moved_rules(&mut list, "A/deeper", "Z").is_empty());
    }

    #[test]
    fn a_state_file_emptied_by_a_power_cut_comes_back_from_its_backup() {
        let d = tempfile::tempdir().unwrap();
        let root = folder(d.path(), "Vault");
        let support = folder(d.path(), "support");
        let state = VaultState::open_in(&root, &support).unwrap();
        for note in ["A.md", "B.md"] {
            state
                .update_bookmarks(|b| {
                    b.push(note.into());
                    true
                })
                .unwrap();
        }
        std::fs::write(state.dir.join(BOOKMARKS_FILE), "").unwrap();
        assert_eq!(state.bookmarks().unwrap(), vec!["A.md"]);
    }
}
