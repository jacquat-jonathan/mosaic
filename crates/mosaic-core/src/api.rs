//! The workspace services every front end (Tauri app, CLI, MCP server) maps onto. They share one
//! context so the vault, permissions, history and index stay consistent across every operation.

use crate::error::{Error, Result};
use crate::history::{Action, History, Source, Version};
use crate::index::{Backlink, Index, LinkGraph, OutLink, SearchHit, SyncPlan, SyncStats, TagCount};
use crate::index_health::{Health, IndexHealth, IndexProblem, IndexStatus};
use crate::kind::FileKind;
use crate::links::{
    FileSet, encode_url_text, link_key, markdown_url_for, wiki_safe, wiki_text_for,
};
use crate::parse::{self, Heading, LinkKind};
use crate::planner::PlannerService;
use crate::settings::{Access, AgentRule, Settings, access_for, path_key, rule_covers};
use crate::vault::{Entry, FileContent, Vault, Written, normalize};
use regex::Regex;
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use std::ops::Deref;
use std::sync::{Arc, Mutex, MutexGuard};

pub struct Workspace {
    ctx: Arc<Context>,
    /// Vault file operations, history and rename/link-rewrite coordination.
    pub files: FileService,
    /// Backlinks, unlinked mentions and note outlines.
    pub links: LinkService,
    /// Epics, tasks, work sessions and calendar events (see `planner::PlannerService`).
    pub planner: PlannerService,
}

/// The workspace's history and how it was opened.
#[derive(Default)]
struct HistorySlot {
    history: Option<History>,
    /// Why the history on disk couldn't be opened, while an in-memory one stands in for it.
    problem: Option<String>,
    /// Something the person should know about a history that did open (it was repaired).
    notice: Option<String>,
    /// When an agent or CLI workspace tries the history on disk again.
    retry_at: Option<std::time::Instant>,
}

/// How long an agent or CLI workspace waits before trying an unopenable history again.
const HISTORY_RETRY: std::time::Duration = std::time::Duration::from_secs(10);

/// The workspace's history, locked (see `Context::hist`).
pub(crate) struct HistoryGuard<'a>(MutexGuard<'a, HistorySlot>);

impl std::ops::Deref for HistoryGuard<'_> {
    type Target = History;
    fn deref(&self) -> &History {
        self.0
            .history
            .as_ref()
            .expect("history is opened before it is handed out")
    }
}

impl std::ops::DerefMut for HistoryGuard<'_> {
    fn deref_mut(&mut self) -> &mut History {
        self.0
            .history
            .as_mut()
            .expect("history is opened before it is handed out")
    }
}

/// State shared by the workspace's services. `Workspace` dereferences to this context so existing
/// integrations that inspect `ws.vault` keep working while file and link operations move behind
/// their focused services.
pub struct Context {
    pub vault: Vault,
    health: Mutex<Health>,
    /// Serializes full reconciliations without holding the index lock across a vault walk.
    sync_lock: Mutex<()>,
    index: Mutex<Index>,
    /// A read-only connection to the same index for queries, so a long sync doesn't block search.
    /// `None` for an in-memory index (tests), where queries use `index`.
    reader: Option<Mutex<Index>>,
    /// Versions of every file changed through this workspace (see `history`).
    /// Opened on first use for `open` (from `history_root`), so reading notes creates nothing.
    history: Mutex<HistorySlot>,
    history_root: Option<std::path::PathBuf>,
    /// Who changes files through this workspace: the app, the CLI or an agent.
    source: Mutex<Source>,
    /// The agent's name (MCP client), once known.
    actor: Mutex<Option<String>>,
    /// The workflow run this workspace works for (`tessera::RUN_ENV`), recorded in the history.
    run: Mutex<Option<u64>>,
    /// Folder rules for agents given directly instead of read from the settings (tests).
    fixed_rules: Mutex<Option<Vec<AgentRule>>>,
    /// While an agent operation runs (see `freeze_rules`), the rules it read first, so every check
    /// in that operation sees the same rules even if the person edits them meanwhile.
    frozen_rules: Mutex<FrozenRules>,
    /// Direct-write paths and app-state scopes for one scheduled run (`--may-change`); other file
    /// writes become proposals and other app-state writes are refused.
    change_allowlist: Mutex<Option<ChangeAllowlist>>,
    /// This agent session's secret token, stored on the proposals it makes (see `PROPOSAL_SESSION_ENV`).
    /// An agent under an allowlist may build on or withdraw only proposals carrying it.
    proposal_session: Mutex<String>,
    /// Content hashes of files with pending proposals, by path, with the modification time and
    /// size they were taken at: the proposal list checks staleness without re-reading each file.
    pub(crate) proposal_hashes: Mutex<std::collections::HashMap<String, FileStamp>>,
}

/// Environment variable carrying an agent session's proposal token across processes (see
/// `Workspace::with_proposal_session`). Mosaic sets a fresh random one for each chat and workflow run.
pub const PROPOSAL_SESSION_ENV: &str = "MOSAIC_AGENT_SESSION";

/// The proposal token for a new agent session: `PROPOSAL_SESSION_ENV` when set (16 characters or
/// more, see `Workspace::with_proposal_session`), else a fresh random one.
pub fn proposal_session_token() -> String {
    std::env::var(PROPOSAL_SESSION_ENV)
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| t.len() >= 16)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string())
}

/// A file's modification time and size, and its content hash at that point.
pub(crate) type FileStamp = (std::time::SystemTime, u64, String);

/// App data an agent writes directly, outside the vault's files, so it can't be proposed for
/// review. Under `--may-change`, a write to one is refused unless the allowlist names its scope
/// (`planner:`, `bookmarks:`, `subscriptions:`, `settings:`, `agents:`). Each store is one scope; a
/// new kind of app data gets a new one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppScope {
    /// The planner database: Board tasks and epics, calendar events, work sessions, iCal imports.
    Planner,
    /// The vault's bookmarks.
    Bookmarks,
    /// Calendar subscriptions (ICS feeds), their URLs in the Keychain and their cached downloads.
    Subscriptions,
    /// The vault's settings in settings.json: vault preferences (folder colors included) and
    /// template defaults. Never the agent folder rules, which no agent can change.
    Settings,
    /// Tessera's workflow control: pausing and resuming workflows and asking for runs. The app never
    /// passes it to a workflow run (`tessera::workflow_may_change`).
    Agents,
}

impl AppScope {
    pub const ALL: [AppScope; 5] = [
        AppScope::Planner,
        AppScope::Bookmarks,
        AppScope::Subscriptions,
        AppScope::Settings,
        AppScope::Agents,
    ];

    /// The scope's name in `--may-change` and an agent's `may-change`, without the colon.
    pub fn name(self) -> &'static str {
        match self {
            AppScope::Planner => "planner",
            AppScope::Bookmarks => "bookmarks",
            AppScope::Subscriptions => "subscriptions",
            AppScope::Settings => "settings",
            AppScope::Agents => "agents",
        }
    }

    fn what(self) -> &'static str {
        match self {
            AppScope::Planner => {
                "the planner (Board tasks and epics, calendar events and work sessions)"
            }
            AppScope::Bookmarks => "bookmarks",
            AppScope::Subscriptions => "calendar subscriptions",
            AppScope::Settings => {
                "the vault's settings (preferences such as folder colors, and template defaults)"
            }
            AppScope::Agents => "Tessera's workflows (pausing, resuming and starting runs)",
        }
    }

    /// The scope an allowlist entry names (`planner:`), if it names a known one.
    pub fn parse(entry: &str) -> Option<AppScope> {
        let name = entry.trim().strip_suffix(':')?;
        Self::ALL
            .into_iter()
            .find(|s| s.name().eq_ignore_ascii_case(name.trim()))
    }
}

/// A setting with the revision a change to it must name (`expected_revision`), so an agent never
/// overwrites a newer change made in the app.
#[derive(Debug, Clone, Serialize)]
pub struct Revised<T> {
    #[serde(flatten)]
    pub value: T,
    pub revision: String,
    /// Settings left out (blank) because they name a path hidden from the agent.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub hidden: Vec<String>,
}

/// The vault's folder rules as an agent sees them (`Workspace::agent_rules_view`).
#[derive(Debug, Clone, Serialize)]
pub struct AgentRulesView {
    pub rules: Vec<AgentRule>,
    /// Rules on or inside folders hidden from agents, left out of `rules`.
    pub hidden_rules: usize,
}

/// The revision of one stored settings value (absent included).
fn settings_revision(raw: Option<&serde_json::Value>) -> String {
    let bytes = serde_json::to_vec(&raw).expect("JSON values serialize");
    crate::vault::hash_bytes(&bytes)
}

fn stored_template_config(
    raw: Option<&serde_json::Value>,
) -> Result<crate::templates::TemplateConfig> {
    let config: crate::templates::TemplateConfig = match raw {
        Some(raw) => serde_json::from_value(raw.clone()).map_err(|_| {
            Error::Invalid("Invalid template settings; repair in Settings › Templates".into())
        })?,
        None => Default::default(),
    };
    config.validate()?;
    Ok(config)
}

/// Whether an allowlist entry names an app-state scope (ends in `:`) rather than a vault path.
pub fn is_scope_entry(entry: &str) -> bool {
    entry.trim().ends_with(':')
}

/// A parsed `--may-change` list.
#[derive(Clone, Debug)]
struct ChangeAllowlist {
    /// Normalized vault paths that may be written directly.
    paths: Vec<String>,
    scopes: Vec<AppScope>,
}

impl ChangeAllowlist {
    fn new(raw: Vec<String>) -> Self {
        let paths = raw
            .iter()
            .filter(|p| !is_scope_entry(p))
            .filter_map(|p| normalize(p.trim_matches('/')).ok())
            .collect();
        let scopes = raw.iter().filter_map(|e| AppScope::parse(e)).collect();
        Self { paths, scopes }
    }

    /// Why a write to `scope` is refused, or `None` when it is allowed.
    fn refusal(&self, scope: AppScope) -> Option<String> {
        if self.scopes.contains(&scope) {
            return None;
        }
        // `.mosaic-…` entries are Mosaic's own markers (no direct writes at all), not folders.
        let folders: Vec<&str> = self
            .paths
            .iter()
            .map(String::as_str)
            .filter(|p| !p.starts_with(".mosaic-"))
            .collect();
        let allowed = if folders.is_empty() {
            "no folders".to_string()
        } else {
            folders.join(", ")
        };
        if scope == AppScope::Agents {
            // Never suggested for a workflow: the app doesn't pass `agents:` to workflow runs.
            return Some(format!(
                "Refused: you are restricted to changing {allowed} directly (the agent's may-change setting), and {what} is the person's control, which needs the scope `agents:`. Scheduled workflows never get it. Don't retry this or work around it. Tell the person what you wanted to pause, resume or run so they can do it in Mosaic's Workflows view.",
                what = scope.what(),
            ));
        }
        Some(format!(
            "Refused: you are restricted to changing {allowed} directly (the agent's may-change setting), and {what} is app data that can't be proposed for review, so changes to it need the scope `{name}:`. Don't retry this or work around it. Tell the person what you wanted to change so they can do it, or suggest they add `{name}:` to the agent's may-change setting (for the planner: the workflow's \"Can change Board and calendar\" switch).",
            what = scope.what(),
            name = scope.name(),
        ))
    }
}

#[derive(Clone)]
pub struct FileService {
    ctx: Arc<Context>,
}

#[derive(Clone)]
pub struct LinkService {
    ctx: Arc<Context>,
    files: FileService,
}

impl Deref for Workspace {
    type Target = Context;

    fn deref(&self) -> &Self::Target {
        &self.ctx
    }
}

impl Deref for FileService {
    type Target = Context;

    fn deref(&self) -> &Self::Target {
        &self.ctx
    }
}

impl Deref for LinkService {
    type Target = Context;

    fn deref(&self) -> &Self::Target {
        &self.ctx
    }
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Renamed {
    pub path: String,
    /// Other files whose links were rewritten to follow the move.
    pub updated_links_in: Vec<String>,
    /// Files whose links couldn't be rewritten, and why. The move itself happened; the app offers
    /// **Fix links** for it (`FileService::fix_links`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub failed_links_in: Vec<FailedLink>,
    /// Files whose rewritten links wait for the person's review: an agent's `fix_links` in a
    /// folder under review or outside the folders it may change, or a rename or move by an agent
    /// restricted by `--may-change` that changes links outside those folders. The move happened;
    /// it stays unfinished until the proposals are accepted and `fix_links` runs again.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub proposed_links_in: Vec<ProposedLink>,
    /// Set when the rename is waiting for review rather than applied.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct FailedLink {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ProposedLink {
    pub path: String,
    /// The proposal waiting for the person's review.
    pub review: i64,
}

/// An undone change: the file's path afterwards, and the proposal when the undo waits for review.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Undone {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<i64>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Bookmark {
    pub path: String,
    /// False when the file or folder was deleted or moved outside Mosaic.
    pub exists: bool,
}

/// The furthest `search_page` pages: past it, a narrower search is the answer.
pub const SEARCH_OFFSET_MAX: usize = 10_000;

/// What a partial read returns: the file as `read` gives it, its content cut to the part asked
/// for, and which lines that is. `part` is absent for a whole-file read.
#[derive(Debug, Clone, Serialize)]
pub struct FileExcerpt {
    #[serde(flatten)]
    pub file: FileContent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<crate::excerpt::Part>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Outline {
    pub path: String,
    pub kind: FileKind,
    pub title: String,
    pub frontmatter: Option<String>,
    pub aliases: Vec<String>,
    pub tags: Vec<String>,
    pub headings: Vec<Heading>,
    pub links: Vec<OutLink>,
    pub backlinks: Vec<Backlink>,
    pub size: u64,
    pub hash: String,
}

impl Workspace {
    /// A workspace with in-memory history (tests and previews); `open` keeps history on disk.
    pub fn new(vault: Vault, index: Index) -> Self {
        let history = History::in_memory().expect("in-memory history");
        Self::with_history(vault, index, history)
    }

    fn with_history(vault: Vault, index: Index, history: History) -> Self {
        Self::assemble(vault, index, Some(history), None, None)
    }

    fn assemble(
        vault: Vault,
        index: Index,
        history: Option<History>,
        history_root: Option<std::path::PathBuf>,
        planner_root: Option<std::path::PathBuf>,
    ) -> Self {
        let reader = index.open_reader().map(Mutex::new);
        let history = Mutex::new(HistorySlot {
            history,
            ..Default::default()
        });
        let ctx = Arc::new(Context {
            vault,
            health: Default::default(),
            sync_lock: Default::default(),
            reader,
            index: Mutex::new(index),
            history,
            history_root,
            source: Mutex::new(Source::App),
            actor: Mutex::new(None),
            run: Mutex::new(None),
            fixed_rules: Mutex::new(None),
            frozen_rules: Mutex::default(),
            change_allowlist: Mutex::new(None),
            proposal_session: Mutex::new(uuid::Uuid::new_v4().to_string()),
            proposal_hashes: Mutex::default(),
        });
        if let Some(history) = &ctx
            .history
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .history
        {
            ctx.close_refused_renames(history);
        }
        let files = FileService { ctx: ctx.clone() };
        let links = LinkService {
            ctx: ctx.clone(),
            files: files.clone(),
        };
        Workspace {
            ctx,
            files,
            links,
            planner: PlannerService::new(planner_root),
        }
    }

    /// A workspace whose index lives in `db` (tests that need a file-backed index).
    #[cfg(test)]
    pub fn with_index_file(vault: Vault, db: &std::path::Path) -> Result<Self> {
        Ok(Self::with_history(
            vault,
            Index::open_at(db)?,
            History::in_memory()?,
        ))
    }

    /// A workspace whose history lives in `db` (tests where the app and an agent share one history).
    pub fn with_history_file(vault: Vault, index: Index, db: &std::path::Path) -> Self {
        let history = History::open_at(db).expect("history database");
        Self::with_history(vault, index, history)
    }

    /// Uses these folder rules for agents instead of the ones in the settings (tests).
    pub fn with_agent_rules(self, rules: Vec<AgentRule>) -> Self {
        *self.fixed_rules.lock().unwrap_or_else(|p| p.into_inner()) = Some(rules);
        self
    }

    /// Restricts this agent workspace to direct writes below these vault-relative paths; other file
    /// writes become proposals. Entries ending in `:` name app-state scopes (`planner:`,
    /// `bookmarks:`, see `AppScope`): app-state writes outside them are refused.
    pub fn with_change_allowlist(self, entries: Vec<String>) -> Self {
        *self
            .change_allowlist
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(ChangeAllowlist::new(entries));
        self.sync_planner_guard();
        self
    }

    /// Hands the planner the refusal for its writes, from the source and allowlist together, so the
    /// order of `with_source` and `with_change_allowlist` doesn't matter.
    fn sync_planner_guard(&self) {
        self.planner
            .set_write_refusal(self.app_write_refusal(AppScope::Planner));
    }

    /// Opens a vault with its index in Caches (in memory if that fails) and its history in
    /// Application Support (see `History::open_for`). If the history can't be opened, it's kept
    /// in memory and `history_warning` says why.
    pub fn open(root: impl AsRef<std::path::Path>) -> Result<Self> {
        let vault = Vault::open(root)?;
        vault_settings::adopt_moved_settings(vault.root());
        let index = Index::open_for(&vault).or_else(|_| Index::in_memory())?;
        let root = vault.root().to_path_buf();
        Ok(Self::assemble(
            vault,
            index,
            None,
            Some(root.clone()),
            Some(root),
        ))
    }

    /// Why undo history and proposals won't outlast this session, if they won't, or that a damaged
    /// history was set aside. Opens the history now: the app asks when a vault opens, to show it.
    pub fn history_warning(&self) -> Option<String> {
        let h = self.hist();
        h.0.problem
            .as_ref()
            .map(|e| format!("Undo history and AI proposals can't be saved for this vault, so changes from this session can't be undone after Mosaic quits: {e}"))
            .or_else(|| h.0.notice.clone())
    }

    /// Who changes files through this workspace (recorded in the history). The app is the default.
    pub fn with_source(self, source: Source) -> Self {
        self.planner.set_actor_context(Some(source.as_str()), None);
        *self.source.lock().unwrap_or_else(|p| p.into_inner()) = source;
        self.sync_planner_guard();
        self
    }

    /// The agent's name, shown in the AI activity log and on planner activity entries (e.g. the
    /// MCP client "claude-code").
    pub fn set_actor(&self, name: &str) {
        self.ctx.set_actor(name);
        self.planner.set_actor_context(None, Some(name));
    }

    /// Continues an agent session across processes: proposals made with the same `token` (each
    /// `mosaic` command of one workflow run, or an MCP server restarted by its client) count as
    /// this session's own. Tokens shorter than 16 characters are ignored, so a guessable value
    /// can't be used to take over another session's proposals.
    pub fn with_proposal_session(self, token: &str) -> Self {
        let token = token.trim();
        if token.len() >= 16 {
            *self
                .proposal_session
                .lock()
                .unwrap_or_else(|p| p.into_inner()) = token.to_string();
        }
        self
    }

    /// The workflow run whose agent changes files through this workspace. Every version it records
    /// carries the run, so a note the run creates continues its workflow chain.
    pub fn with_run(self, run: u64) -> Self {
        *self.run.lock().unwrap_or_else(|p| p.into_inner()) = Some(run);
        self
    }
}

impl Workspace {
    /// Reads the folder rules at most once until the guard is dropped: front ends hold one for
    /// each agent request (an MCP tool call, a CLI command), so all of its checks agree.
    pub fn freeze_rules(&self) -> RulesFrozen<&Self> {
        RulesFrozen::new(self)
    }

    /// `freeze_rules` for a shared workspace; the guard derefs to it.
    pub fn frozen(ws: std::sync::Arc<Self>) -> RulesFrozen<std::sync::Arc<Self>> {
        RulesFrozen::new(ws)
    }
}

impl Workspace {
    /// Refuse malformed canvases, drawings, charts and JSON on write, with an error saying what's
    /// wrong. For agent front ends (CLI, MCP); the app saves half-typed files while someone edits.
    pub fn validating(self) -> Self {
        self.vault.set_validate(true);
        self
    }

    /// Brings the index up to date with the disk. The vault is walked without the index lock, and
    /// files are indexed in batches that each take it briefly, so a write made meanwhile (an
    /// autosave) waits for one batch at most.
    pub fn sync(&self, mut progress: impl FnMut(usize, usize)) -> Result<SyncStats> {
        self.reconcile(&mut progress, false, &mut || true)
            .map(|stats| stats.expect("unconditional sync cannot be cancelled"))
    }

    /// Stops obsolete background indexing between batches. A cancelled scan never marks the
    /// index fully synchronized or healthy; completed batches remain consistent and the next
    /// sync resumes.
    pub fn sync_cancellable(
        &self,
        mut progress: impl FnMut(usize, usize),
        mut current: impl FnMut() -> bool,
    ) -> Result<Option<SyncStats>> {
        self.reconcile(&mut progress, false, &mut current)
    }

    /// Re-reads every file even when size and mtime did not change. Retains the last consistent
    /// index during each batch and removes entries for files no longer present.
    pub fn rebuild_index(&self, mut progress: impl FnMut(usize, usize)) -> Result<SyncStats> {
        self.reconcile(&mut progress, true, &mut || true)
            .map(|stats| stats.expect("unconditional rebuild cannot be cancelled"))
    }

    /// Cancellable form of [`Workspace::rebuild_index`]; see [`Workspace::sync_cancellable`].
    pub fn rebuild_index_cancellable(
        &self,
        mut progress: impl FnMut(usize, usize),
        mut current: impl FnMut() -> bool,
    ) -> Result<Option<SyncStats>> {
        self.reconcile(&mut progress, true, &mut current)
    }

    /// `Ok(None)` means `current` reported the scan obsolete. Health then stays `Rebuilding`
    /// without a freshness token, so this workspace never advertises a partial scan as synced.
    fn reconcile(
        &self,
        progress: &mut impl FnMut(usize, usize),
        full: bool,
        current: &mut impl FnMut() -> bool,
    ) -> Result<Option<SyncStats>> {
        let _sync = self.sync_lock.lock().unwrap_or_else(|p| p.into_inner());
        if !current() {
            return Ok(None);
        }
        let (generation, token) = {
            let index = self.index();
            let mut health = self.health.lock().unwrap_or_else(|p| p.into_inner());
            health.snapshot.status = IndexStatus::Rebuilding;
            health.synced_token = None;
            index.clear_watch();
            (health.generation, index.freshness_token())
        };
        let result = (|| {
            let mut token = token?;
            if full {
                // A rebuild also repairs a damaged index file, which every sync fails on.
                let mut index = self.index();
                if index.recover()? {
                    if let Some(reader) = &self.reader
                        && let Some(fresh) = index.open_reader()
                    {
                        *reader.lock().unwrap_or_else(|p| p.into_inner()) = fresh;
                    }
                    token = index.freshness_token()?;
                }
            }
            let mut known = self.index().known_files()?;
            if full {
                known
                    .values_mut()
                    .for_each(|value| *value = (u64::MAX, u64::MAX));
            }
            let plan = SyncPlan::new(&self.vault, known)?;
            let mut stats = plan.stats.clone();
            for batch in plan.batches() {
                if !current() {
                    return Ok(None);
                }
                progress(batch.done, plan.total);
                stats.unreadable +=
                    self.index()
                        .apply_sync(&self.vault, batch.changed, batch.removed)?;
            }
            if !current() {
                return Ok(None);
            }
            progress(plan.total, plan.total);
            let index = self.index();
            let mut health = self.health.lock().unwrap_or_else(|p| p.into_inner());
            if health.generation != generation || index.freshness_token()? != token {
                return Err(Error::Invalid(
                    "index changed during reconciliation; retry required".into(),
                ));
            }
            health.synced_token = Some(token);
            health.snapshot.unreadable = stats.unreadable;
            if !health.watcher_required || health.snapshot.watching {
                health.snapshot.status = IndexStatus::Healthy;
                health.snapshot.diagnostic = None;
            } else {
                health.snapshot.status = IndexStatus::Degraded;
            }
            Ok(Some(stats))
        })();
        if let Err(e) = &result {
            self.index_failed(&self.index(), IndexProblem::Scan, e.code());
        }
        result
    }

    /// Only a completed, error-free reconciliation may advertise freshness. A failed update in
    /// another process invalidates our token too, even if this watcher has not seen its event yet.
    pub fn heartbeat(&self) {
        let index = self.index();
        let token = {
            let health = self.health.lock().unwrap_or_else(|p| p.into_inner());
            if health.watcher_required && !health.snapshot.watching {
                return;
            }
            health.synced_token.clone()
        };
        if let Some(token) = token
            && let Err(e) = index.mark_watched_token(&token)
        {
            self.index_failed(&index, IndexProblem::Freshness, e.code());
        }
    }

    /// Re-indexes a path after a change made outside this API (file watcher). A change by another
    /// program is kept in the history, so it can be compared with or restored later.
    pub fn refresh(&self, path: &str) -> Result<()> {
        if let Some((text, hash)) = self.history_text_of(path) {
            let _ = self
                .hist()
                .keep_before(path, &text, &hash, &Source::External);
        }
        self.refresh_index(path)
    }
}

impl Workspace {
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let visibility = self.visibility()?;
        if visibility.rules.is_empty() {
            return self.reading().search(query, limit);
        }
        // Ask for more until `limit` visible hits are found or there are no more, so hidden hits
        // never leave the agent with a short list.
        let mut want = limit.saturating_add(100);
        loop {
            let mut hits = self.reading().search(query, want)?;
            let exhausted = hits.len() < want;
            hits.retain(|h| visibility.sees(&h.path));
            for h in &mut hits {
                // A quote of a hidden PDF doesn't name it.
                if h.pdf.as_deref().is_some_and(|p| !visibility.sees(p)) {
                    h.pdf = None;
                    h.page = None;
                }
            }
            if exhausted || hits.len() >= limit || want >= 100_000 {
                hits.truncate(limit);
                return Ok(hits);
            }
            want = want.saturating_mul(4).min(100_000);
        }
    }

    /// One page of `search`: `limit` hits after skipping `offset` visible ones, so a hidden
    /// folder never shifts a page.
    pub fn search_page(&self, query: &str, offset: usize, limit: usize) -> Result<Vec<SearchHit>> {
        if offset > SEARCH_OFFSET_MAX {
            return Err(Error::Invalid(format!(
                "offset is limited to {SEARCH_OFFSET_MAX}: narrow the search instead"
            )));
        }
        let mut hits = self.search(query, offset.saturating_add(limit))?;
        Ok(hits.split_off(offset.min(hits.len())))
    }

    /// Notes matching a structured query (see `crate::query` for the language). Agents only see
    /// what their folder rules let them see.
    pub fn query(&self, query: &str) -> Result<crate::query::QueryResult> {
        let q = crate::query::parse(query)?;
        let visibility = self.visibility()?;
        q.run(&self.reading(), |p| visibility.sees(p))
    }
}

impl Workspace {
    /// Tags with counts (see `Index::tag_counts`). With hidden folders, only notes agents can see
    /// are counted, listed and spelled from.
    pub fn tags(&self) -> Result<Vec<TagCount>> {
        let visibility = self.visibility()?;
        self.reading()
            .tag_counts(|p| !visibility.hides || visibility.sees(p))
    }

    pub fn paths_with_tag(&self, tag: &str) -> Result<Vec<String>> {
        let visibility = self.visibility()?;
        let mut paths = self.reading().paths_with_tag(tag)?;
        paths.retain(|p| visibility.sees(p));
        Ok(paths)
    }

    /// Every frontmatter alias and the note it names, without notes hidden from agents.
    pub fn aliases(&self) -> Result<Vec<(String, String)>> {
        let visibility = self.visibility()?;
        let mut aliases = self.reading().aliases()?;
        aliases.retain(|(_, path)| visibility.sees(path));
        Ok(aliases)
    }
}

#[derive(Default)]
struct FrozenRules {
    depth: usize,
    rules: Option<Vec<AgentRule>>,
}

/// See `Workspace::freeze_rules`. Requests may overlap; the rules are read again after the last ends.
pub struct RulesFrozen<W: std::ops::Deref<Target = Workspace>> {
    ws: W,
}

impl<W: std::ops::Deref<Target = Workspace>> RulesFrozen<W> {
    fn new(ws: W) -> Self {
        ws.frozen_rules
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .depth += 1;
        Self { ws }
    }
}

impl<W: std::ops::Deref<Target = Workspace>> std::ops::Deref for RulesFrozen<W> {
    type Target = Workspace;
    fn deref(&self) -> &Workspace {
        &self.ws
    }
}

impl<W: std::ops::Deref<Target = Workspace>> Drop for RulesFrozen<W> {
    fn drop(&mut self) {
        let mut frozen = self
            .ws
            .frozen_rules
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        frozen.depth -= 1;
        if frozen.depth == 0 {
            frozen.rules = None;
        }
    }
}

mod context;
mod files;
mod links;
mod replace;
mod tags;
mod trash;
mod vault_settings;

pub use links::{Mention, find_mentions};
pub use replace::{ReplaceFile, ReplacePreview, ReplaceSelection, Replaced};
pub use tags::{OperationUndone, TagFile, TagRenamePreview, TagRenamed};
pub use trash::{TRASH_UNDO_MAX_BYTES, TRASH_UNDO_MAX_FILES, Trashed};

#[cfg(test)]
use files::HIDDEN_NOTE;

#[cfg(test)]
mod tests;
