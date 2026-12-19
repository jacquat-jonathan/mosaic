//! User settings shared by the app and the CLI (e.g. the last opened vault), stored outside any vault in
//! `~/Library/Application Support/dev.jona.mosaic/settings.json`.

use crate::agents::SubjectKind;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

pub const APP_ID: &str = "dev.jona.mosaic";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub last_vault: Option<PathBuf>,
    pub recent_vaults: Vec<PathBuf>,
    /// Bookmarks, folder rules and scheduler state per vault root, as Mosaic 0.20 and earlier kept
    /// them. They now live per vault id (`vault_state`), are copied from here once, and these are
    /// only read for a vault that has no id yet; kept so going back to 0.20 still finds them.
    pub bookmarks: BTreeMap<PathBuf, Vec<String>>,
    pub agent_rules: BTreeMap<PathBuf, Vec<AgentRule>>,
    pub tessera: BTreeMap<PathBuf, TesseraSettings>,
    /// Raw values preserve invalid/newer configurations so they can be reported and repaired.
    pub templates: BTreeMap<PathBuf, serde_json::Value>,
    pub vault_preferences: BTreeMap<PathBuf, serde_json::Value>,
    /// Whether the vault preferences were checked for the `legacy_migrated: false` that Mosaic 0.22
    /// to 1.1.1 stored by mistake (see `Settings::upgraded`).
    pub legacy_migrated_checked: bool,
    /// The version of the Mosaic app that last started (see `version::record_app_version`), so an
    /// older `mosaic` command line can say it has fallen behind.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_version: Option<String>,
    /// Settings a newer Mosaic wrote that this version doesn't know: kept so saving doesn't drop them.
    #[serde(flatten)]
    pub other: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TesseraSettings {
    pub paused: bool,
    pub paused_agents: Vec<String>,
    /// Maximum number of agent-to-agent event steps after the root event.
    pub max_chain_depth: u8,
    /// Last scheduler check, Unix seconds. Used to run one missed occurrence on startup.
    pub last_checked: i64,
    /// A workflow run still going after this many minutes is stopped.
    pub max_run_minutes: u32,
    /// Something the person should know about this state, such as a file that couldn't be read
    /// and was set aside. Shown until they dismiss it.
    pub notice: Option<String>,
    pub runs: Vec<AgentRun>,
}

/// The workflow time limit unless the person chose another.
pub const DEFAULT_RUN_MINUTES: u32 = 30;

impl Default for TesseraSettings {
    fn default() -> Self {
        Self {
            paused: false,
            paused_agents: Vec::new(),
            max_chain_depth: 3,
            last_checked: 0,
            max_run_minutes: DEFAULT_RUN_MINUTES,
            notice: None,
            runs: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AgentRun {
    pub id: u64,
    pub agent: String,
    pub title: String,
    pub started: i64,
    pub finished: Option<i64>,
    pub late: bool,
    /// Human-readable cause: Manual, the item a person chose, a schedule, or an event.
    #[serde(default)]
    pub trigger: Option<String>,
    /// Note that caused an event run.
    #[serde(default)]
    pub trigger_path: Option<String>,
    /// Shared by all runs caused by one root event.
    #[serde(default)]
    pub chain_id: Option<String>,
    #[serde(default)]
    pub chain_depth: Option<u8>,
    /// Claude model actually requested; absent means Claude Code's default.
    #[serde(default)]
    pub model: Option<String>,
    /// Process attempts made for this run (one plus automatic retries).
    #[serde(default = "one_attempt")]
    pub attempts: u8,
    /// `queued` (ended only by `tessera::leave_queue`), `running`, `done`, `failed`, `skipped`,
    /// `cancelled` (before it started), `stopped` (by a person while it ran), or `interrupted`
    /// (Mosaic quit or left the vault during the run, or it was unfinished in a restored backup).
    pub status: String,
    pub answer: String,
    pub error: Option<String>,
    pub proposals: usize,
    #[serde(default)]
    pub changes: Vec<String>,
    #[serde(default)]
    pub changed_paths: Vec<String>,
    #[serde(default)]
    pub proposal_ids: Vec<i64>,
    /// Saved answers and tool calls; older runs have no transcript.
    #[serde(default)]
    pub transcript: crate::chat::RunTranscript,
    /// The item a person started the run on.
    #[serde(default)]
    pub subject: Option<SubjectRecord>,
    /// The person's answer to the workflow's `ask`. Never shown to agents.
    #[serde(default)]
    pub reply: Option<String>,
    /// The app process running it, while `running`: a record left running by a process that is gone
    /// was interrupted.
    #[serde(default)]
    #[cfg_attr(feature = "specta", specta(optional))]
    pub pid: Option<u32>,
    /// Failed tool calls, in the app's status, which leaves out the transcript. Never set in the
    /// stored records.
    #[serde(default)]
    #[cfg_attr(feature = "specta", specta(optional))]
    pub warnings: Option<u32>,
}

/// What a run was started on, as its record keeps it: never the selected text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SubjectRecord {
    pub kind: SubjectKind,
    /// The note, also for text selected in it.
    pub path: Option<String>,
    pub task_id: Option<String>,
    pub title: String,
}

fn one_attempt() -> u8 {
    1
}

/// What agents may do in a folder (and everything inside it).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum Access {
    /// Agents can read and search it, but not change anything.
    ReadOnly,
    /// Agents can't see it: it's left out of listings and search, and reading it says "not found".
    Hidden,
    /// Agents' changes become proposals that the person accepts or rejects in the app.
    Review,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "RawRule", into = "RawRule")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct AgentRule {
    /// Vault-relative folder (or file) path.
    pub path: String,
    pub access: Access,
    /// The access as written, when it's one this version doesn't know (a newer Mosaic added it).
    /// Such a rule is enforced as read-only and saved back unchanged.
    pub written_as: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
struct RawRule {
    path: String,
    access: String,
}

impl From<RawRule> for AgentRule {
    fn from(r: RawRule) -> Self {
        let known = serde_json::from_value(serde_json::Value::String(r.access.clone())).ok();
        AgentRule {
            path: r.path,
            access: known.unwrap_or(Access::ReadOnly),
            written_as: known.is_none().then_some(r.access),
        }
    }
}

impl From<AgentRule> for RawRule {
    fn from(r: AgentRule) -> Self {
        let access = r.written_as.unwrap_or_else(|| {
            serde_json::to_value(r.access)
                .ok()
                .and_then(|v| v.as_str().map(str::to_string))
                .unwrap_or_default()
        });
        RawRule {
            path: r.path,
            access,
        }
    }
}

/// A path in the form rules are matched in: NFC-normalized and lower-cased, because macOS
/// volumes treat `Private`, `private` and the NFC and NFD spellings of `Café` as one name.
pub fn path_key(path: &str) -> String {
    path.nfc()
        .collect::<String>()
        .to_lowercase()
        .nfc()
        .collect()
}

/// Whether the rule path `rule` is `path` or a folder containing it (compared by `path_key`).
pub fn rule_covers(rule: &str, path: &str) -> bool {
    let (rule, path) = (path_key(rule), path_key(path));
    rule.is_empty() || path == rule || path.starts_with(&format!("{rule}/"))
}

/// The strictest rule covering `path` (a rule on a folder covers everything inside it): hidden,
/// then read-only, then review.
pub fn access_for(rules: &[AgentRule], path: &str) -> Option<Access> {
    let covered = |r: &&AgentRule| rule_covers(&r.path, path);
    let found: Vec<Access> = rules.iter().filter(covered).map(|r| r.access).collect();
    [Access::Hidden, Access::ReadOnly, Access::Review]
        .into_iter()
        .find(|a| found.contains(a))
}

/// Where settings.json lives. `MOSAIC_SETTINGS_DIR` overrides it (used by tests).
pub fn app_support_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("MOSAIC_SETTINGS_DIR") {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support")
            .join(APP_ID),
    )
}

/// Where search indexes live. `MOSAIC_CACHE_DIR` overrides it (used by tests).
pub const SETTINGS_FILE: &str = "settings.json";

pub fn cache_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("MOSAIC_CACHE_DIR") {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Caches/mosaic"))
}

impl Settings {
    /// Configuration mutations must never turn a malformed settings file into silent defaults.
    pub fn try_load() -> std::io::Result<Self> {
        match app_support_dir() {
            Some(dir) => Self::try_load_in(&dir),
            None => Ok(Self::default()),
        }
    }

    /// `try_load` from the settings.json in `dir`.
    pub fn try_load_in(dir: &Path) -> std::io::Result<Self> {
        match read_or_backup(&dir.join(SETTINGS_FILE)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Self::upgraded)
                .map_err(std::io::Error::other),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Self::default().upgraded()),
            Err(e) => Err(e),
        }
    }
    pub fn load() -> Self {
        app_support_dir()
            .and_then(|d| std::fs::read(d.join(SETTINGS_FILE)).ok())
            .and_then(|b| serde_json::from_slice::<Self>(&b).ok())
            .unwrap_or_default()
            .upgraded()
    }

    /// Mosaic 0.22 to 1.1.1 stored `legacy_migrated: false` in the vault preferences that an
    /// agent's change (through MCP) created or a rename rewrote, and sent the app `true` for every
    /// vault with stored preferences all the same, so the app never copied the per-app settings
    /// of Mosaic 0.17 into those vaults. Those `false`s become `true`, once, so it doesn't copy
    /// them now over what the vault has been using. Saved with the next change to settings.json.
    fn upgraded(mut self) -> Self {
        if !self.legacy_migrated_checked {
            for raw in self.vault_preferences.values_mut() {
                if let Some(flag) = raw.get_mut("legacy_migrated")
                    && *flag == serde_json::Value::Bool(false)
                {
                    *flag = serde_json::Value::Bool(true);
                }
            }
            self.legacy_migrated_checked = true;
        }
        self
    }

    pub fn save(&self) -> std::io::Result<()> {
        let dir = app_support_dir().ok_or_else(|| std::io::Error::other("HOME not set"))?;
        self.save_in(&dir)
    }

    fn save_in(&self, dir: &Path) -> std::io::Result<()> {
        std::fs::create_dir_all(dir)?;
        let json = serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?;
        // Atomic: the app and agents (CLI/MCP) both write this file, and a half-written one would
        // load as defaults and lose every setting on the next save.
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        std::io::Write::write_all(&mut tmp, &json)?;
        persist_durably(tmp, &dir.join(SETTINGS_FILE))
    }

    /// Loads, applies `change`, and saves only if something changed.
    pub fn update(change: impl FnOnce(&mut Settings) -> bool) -> std::io::Result<()> {
        Self::try_update(|settings| Ok(((), change(settings))))
    }

    /// Fallible read-modify-write. Failed mutations leave the original file untouched.
    pub fn try_update<T>(
        change: impl FnOnce(&mut Settings) -> std::io::Result<(T, bool)>,
    ) -> std::io::Result<T> {
        let dir = app_support_dir().ok_or_else(|| std::io::Error::other("HOME not set"))?;
        Self::try_update_in(&dir, change)
    }

    /// Explicit-directory variant for isolated callers and tests.
    pub fn try_update_in<T>(
        dir: &Path,
        change: impl FnOnce(&mut Settings) -> std::io::Result<(T, bool)>,
    ) -> std::io::Result<T> {
        std::fs::create_dir_all(dir)?;
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(dir.join("settings.lock"))?;
        lock.lock()?;
        let mut s = Settings::try_load_in(dir)?;
        let (result, changed) = change(&mut s)?;
        if changed {
            s.save_in(dir)?;
        }
        Ok(result)
    }

    /// Records a vault as the most recently opened one.
    pub fn remember_vault(&mut self, root: PathBuf) {
        self.recent_vaults.retain(|p| p != &root);
        self.recent_vaults.insert(0, root.clone());
        self.recent_vaults.truncate(10);
        self.last_vault = Some(root);
    }

    /// Drops a vault from the recent list (its folder is left untouched).
    pub fn forget_vault(&mut self, root: &Path) {
        self.recent_vaults.retain(|p| p != root);
        if self.last_vault.as_deref() == Some(root) {
            self.last_vault = None;
        }
    }

    /// A vault whose folder was moved or renamed keeps its preferences and template defaults: they
    /// are copied to `root` from the newest of its `previous` folders (oldest first) that has them.
    /// Entries `root` already has win, and the old entries stay, so moving the folder back works.
    /// Whether anything changed.
    pub fn adopt_moved_vault(&mut self, root: &Path, previous: &[PathBuf]) -> bool {
        let mut changed = false;
        for map in [&mut self.vault_preferences, &mut self.templates] {
            if map.contains_key(root) {
                continue;
            }
            if let Some(value) = previous
                .iter()
                .rev()
                .filter(|old| old.as_path() != root)
                .find_map(|old| map.get(old).cloned())
            {
                map.insert(root.to_path_buf(), value);
                changed = true;
            }
        }
        changed
    }

    pub fn agent_rules(&self, root: &Path) -> Vec<AgentRule> {
        self.agent_rules.get(root).cloned().unwrap_or_default()
    }

    pub fn set_agent_rules(&mut self, root: &Path, mut rules: Vec<AgentRule>) {
        for r in &mut rules {
            r.path = r.path.nfc().collect();
        }
        if rules.is_empty() {
            self.agent_rules.remove(root);
        } else {
            self.agent_rules.insert(root.to_path_buf(), rules);
        }
    }

    pub fn tessera(&self, root: &Path) -> TesseraSettings {
        self.tessera.get(root).cloned().unwrap_or_default()
    }

    pub fn set_tessera(&mut self, root: &Path, value: TesseraSettings) {
        self.tessera.insert(root.to_path_buf(), value);
    }

    pub fn bookmarks(&self, root: &Path) -> Vec<String> {
        self.bookmarks.get(root).cloned().unwrap_or_default()
    }

    /// Replaces a vault's bookmarks, keeping their order and dropping duplicates.
    pub fn set_bookmarks(&mut self, root: &Path, paths: Vec<String>) {
        let mut seen = std::collections::HashSet::new();
        let paths: Vec<String> = paths
            .into_iter()
            .filter(|p| seen.insert(p.clone()))
            .collect();
        if paths.is_empty() {
            self.bookmarks.remove(root);
        } else {
            self.bookmarks.insert(root.to_path_buf(), paths);
        }
    }
}

/// Where `path`'s previous good version is kept (`settings.json.bak`).
fn backup_of(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".bak");
    PathBuf::from(name)
}

/// Replaces `path` with `tmp` so that a power cut can't leave it empty: the new bytes reach the disk
/// before the rename, the replaced file is kept as `<path>.bak`, and the rename itself is synced.
pub(crate) fn persist_durably(tmp: tempfile::NamedTempFile, path: &Path) -> std::io::Result<()> {
    tmp.as_file().sync_all()?;
    keep_backup(path);
    tmp.persist(path).map_err(|e| e.error)?;
    sync_parent(path);
    Ok(())
}

/// Keeps the current, non-empty `path` as `<path>.bak` (a hard link, so nothing is copied: the
/// rename that follows gives `path` a new file and leaves this one to the backup).
pub(crate) fn keep_backup(path: &Path) {
    if std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.len() > 0) {
        let bak = backup_of(path);
        let _ = std::fs::remove_file(&bak);
        if std::fs::hard_link(path, &bak).is_err() {
            let _ = std::fs::copy(path, &bak);
        }
    }
}

/// Makes a rename in `path`'s folder durable (best effort).
pub(crate) fn sync_parent(path: &Path) {
    if let Some(dir) = path.parent()
        && let Ok(dir) = std::fs::File::open(dir)
    {
        let _ = dir.sync_all();
    }
}

/// Reads `path`, or its `.bak` when `path` is empty: what a power cut during an unsynced save
/// leaves behind. Any other unreadable content is reported, never silently replaced.
pub(crate) fn read_or_backup(path: &Path) -> std::io::Result<Vec<u8>> {
    let bytes = std::fs::read(path)?;
    if bytes.is_empty()
        && let Ok(bak) = std::fs::read(backup_of(path))
        && !bak.is_empty()
    {
        return Ok(bak);
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_moved_vault_adopts_its_newest_previous_preferences_and_templates() {
        let (oldest, old, new) = (
            PathBuf::from("/a/Notes"),
            PathBuf::from("/b/Notes"),
            PathBuf::from("/c/Vault"),
        );
        let mut s = super::Settings::default();
        s.vault_preferences.insert(
            oldest.clone(),
            serde_json::json!({ "agents_folder": "Oldest" }),
        );
        s.vault_preferences
            .insert(old.clone(), serde_json::json!({ "agents_folder": "Bots" }));
        s.templates
            .insert(oldest.clone(), serde_json::json!({ "folder": "Tpl" }));
        assert!(s.adopt_moved_vault(&new, &[oldest.clone(), old.clone()]));
        assert_eq!(s.vault_preferences[&new]["agents_folder"], "Bots");
        assert_eq!(s.templates[&new]["folder"], "Tpl");
        // The old entries stay; what the new folder has is never replaced.
        assert_eq!(s.vault_preferences[&old]["agents_folder"], "Bots");
        s.vault_preferences
            .insert(new.clone(), serde_json::json!({ "agents_folder": "Mine" }));
        assert!(!s.adopt_moved_vault(&new, std::slice::from_ref(&old)));
        assert_eq!(s.vault_preferences[&new]["agents_folder"], "Mine");
        // A vault that never moved adopts nothing.
        assert!(!s.adopt_moved_vault(Path::new("/d/Other"), &[]));
    }

    #[test]
    fn fallible_mutation_preserves_unreadable_and_rejected_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        std::fs::write(&path, "{broken").unwrap();
        assert!(Settings::try_update_in(dir.path(), |_| Ok(((), true))).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{broken");
        std::fs::write(&path, "{}").unwrap();
        let result: std::io::Result<()> = Settings::try_update_in(dir.path(), |s| {
            s.other.insert("changed".into(), serde_json::json!(true));
            Err(std::io::Error::other("invalid metadata"))
        });
        assert!(result.is_err());
        assert_eq!(std::fs::read_to_string(path).unwrap(), "{}");
    }

    #[test]
    fn concurrent_settings_mutations_keep_other_writers_fields() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            for id in 0..4 {
                let barrier = &barrier;
                let path = dir.path();
                scope.spawn(move || {
                    barrier.wait();
                    Settings::try_update_in(path, |settings| {
                        settings
                            .other
                            .insert(format!("writer-{id}"), serde_json::json!(id));
                        Ok(((), true))
                    })
                    .unwrap();
                });
            }
        });
        assert_eq!(Settings::try_load_in(dir.path()).unwrap().other.len(), 4);
    }

    #[test]
    fn old_run_history_gains_empty_detail_fields() {
        let run: super::AgentRun = serde_json::from_str(r#"{"id":1,"agent":"review","title":"Review","started":1,"finished":2,"late":false,"status":"done","answer":"OK","error":null,"proposals":1,"changes":["Edited note"]}"#).unwrap();
        assert!(run.proposal_ids.is_empty());
        assert!(run.changed_paths.is_empty());
        assert!(run.transcript.events.is_empty());
        assert_eq!(run.changes, vec!["Edited note"]);
        assert_eq!(run.attempts, 1);
        assert_eq!(run.trigger, None);
        assert_eq!(TesseraSettings::default().max_chain_depth, 3);
    }

    use super::*;

    #[test]
    fn settings_from_a_newer_version_load_fail_closed_and_survive_a_save() {
        // A newer Mosaic added an access kind and a setting this version doesn't know. Loading must
        // keep every other rule (not fall back to no rules at all), enforce the unknown one as
        // read-only, and write both back unchanged.
        let json = r#"{
            "bookmarks": { "/v": ["A.md"] },
            "agent_rules": { "/v": [
                { "path": "Private", "access": "hidden" },
                { "path": "Drafts", "access": "approve-twice" }
            ] },
            "future_setting": { "on": true }
        }"#;
        let s: Settings = serde_json::from_str(json).unwrap();
        let rules = s.agent_rules(Path::new("/v"));
        assert_eq!(access_for(&rules, "Private/x.md"), Some(Access::Hidden));
        assert_eq!(access_for(&rules, "Drafts/x.md"), Some(Access::ReadOnly));
        assert_eq!(access_for(&rules, "private/X.md"), Some(Access::Hidden));
        assert_eq!(access_for(&rules, "DRAFTS"), Some(Access::ReadOnly));
        assert_eq!(access_for(&rules, "Privateer/x.md"), None);
        assert_eq!(s.bookmarks[Path::new("/v")], ["A.md"]);

        let saved: serde_json::Value = serde_json::to_value(&s).unwrap();
        assert_eq!(saved["agent_rules"]["/v"][1]["access"], "approve-twice");
        assert_eq!(saved["agent_rules"]["/v"][0]["access"], "hidden");
        assert_eq!(saved["future_setting"]["on"], true);
    }

    #[test]
    fn recent_vaults_are_ordered_capped_and_forgettable() {
        let mut s = Settings::default();
        for i in 0..12 {
            s.remember_vault(PathBuf::from(format!("/v{i}")));
        }
        s.remember_vault(PathBuf::from("/v5"));
        assert_eq!(s.recent_vaults.len(), 10);
        assert_eq!(s.recent_vaults[0], PathBuf::from("/v5"));
        assert_eq!(
            s.recent_vaults
                .iter()
                .filter(|p| p.as_path() == Path::new("/v5"))
                .count(),
            1
        );
        s.forget_vault(Path::new("/v5"));
        assert!(!s.recent_vaults.contains(&PathBuf::from("/v5")));
        assert_eq!(s.last_vault, None);
    }

    #[test]
    fn bookmarks_are_per_vault_and_deduplicated() {
        let mut s = Settings::default();
        let a = Path::new("/a");
        s.set_bookmarks(a, vec!["x.md".into(), "y.md".into(), "x.md".into()]);
        assert_eq!(s.bookmarks(a), vec!["x.md", "y.md"]);
        assert!(s.bookmarks(Path::new("/b")).is_empty());
        s.set_bookmarks(a, vec![]);
        assert!(!s.bookmarks.contains_key(a));
    }

    #[test]
    fn a_settings_file_emptied_by_a_power_cut_comes_back_from_its_backup() {
        let d = tempfile::tempdir().unwrap();
        for daily in ["One", "Two"] {
            Settings::try_update_in(d.path(), |s| {
                s.other.insert("daily".into(), serde_json::json!(daily));
                Ok(((), true))
            })
            .unwrap();
        }
        std::fs::write(d.path().join(SETTINGS_FILE), "").unwrap();
        let s = Settings::try_load_in(d.path()).unwrap();
        assert_eq!(s.other["daily"], "One");
        // Anything else that can't be read is still reported, not replaced.
        std::fs::write(d.path().join(SETTINGS_FILE), "{ half").unwrap();
        assert!(Settings::try_load_in(d.path()).is_err());
    }
}
