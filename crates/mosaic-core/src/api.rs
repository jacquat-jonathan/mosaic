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

/// Stands in for the path of a note hidden from agents in what an agent is told.
const HIDDEN_NOTE: &str = "(a note hidden from agents)";

/// What happened to one note's links.
enum Rewrite {
    Unchanged,
    Written,
    Proposed(i64),
}

#[derive(Default)]
struct Rewritten {
    updated: Vec<String>,
    failed: Vec<FailedLink>,
    proposed: Vec<ProposedLink>,
}

/// An undone change: the file's path afterwards, and the proposal when the undo waits for review.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Undone {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<i64>,
}

/// A note that mentions another note's title or alias without linking to it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Mention {
    pub source: String,
    /// 1-based line number.
    pub line: usize,
    /// The line, for display.
    pub context: String,
    /// The words as written in the note (e.g. "the plan" for a note called "The Plan").
    pub text: String,
}

/// The mentions of `name` in `text` that aren't already links: (line number, byte offset in the
/// line, matched text). Frontmatter, code and existing links don't count; matches are whole words.
pub fn find_mentions(text: &str, name: &str) -> Vec<(usize, usize, String)> {
    let mask = Regex::new(r"\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|`[^`]*`|https?://\S+")
        .expect("valid regex");
    let word = Regex::new(&format!(
        r"(?i)(^|[^\p{{L}}\p{{N}}_])({})($|[^\p{{L}}\p{{N}}_])",
        regex::escape(name)
    ))
    .expect("valid regex");
    let mut out = Vec::new();
    let mut in_front = text.starts_with("---\n") || text.starts_with("---\r\n");
    let mut in_code = false;
    for (i, line) in text.lines().enumerate() {
        let t = line.trim();
        if in_front {
            if i > 0 && t == "---" {
                in_front = false;
            }
            continue;
        }
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        // Blank out links and code, keeping positions, so matches inside them are ignored.
        let masked = mask.replace_all(line, |c: &regex::Captures| " ".repeat(c[0].len()));
        if let Some(m) = word.captures(&masked) {
            let g = m.get(2).expect("group 2");
            out.push((i + 1, g.start(), line[g.start()..g.end()].to_string()));
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Bookmark {
    pub path: String,
    /// False when the file or folder was deleted or moved outside Mosaic.
    pub exists: bool,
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
    fn app_write_refusal(&self, scope: AppScope) -> Option<String> {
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
    fn close_refused_renames(&self, history: &History) {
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
    fn folder_rules(&self) -> Result<Vec<AgentRule>> {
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

/// What the caller may see, for filtering lists of paths (listings, search, queries, links). A
/// path is matched as given and as it resolves on disk: a link `Public -> Private` inside the vault
/// doesn't make `Private`'s notes visible as `Public/…`. Folders are resolved once each.
pub(crate) struct Visibility<'a> {
    rules: Vec<AgentRule>,
    vault: &'a Vault,
    /// Whether any rule hides anything; without one nothing is resolved.
    hides: bool,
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
    fn check_write(&self, path: &str) -> Result<()> {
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
    fn history_text_of(&self, path: &str) -> Option<(String, String)> {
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
    fn record(&self, path: &str, action: Action) {
        self.record_as(path, action, &self.source(), self.actor().as_deref());
    }

    /// Records a change using the identity that caused it. Review acceptance uses this to retain
    /// the proposing agent's attribution even though the app applies the change.
    fn record_as(&self, path: &str, action: Action, source: &Source, actor: Option<&str>) {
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
    fn index_failed(&self, index: &Index, problem: IndexProblem, code: &str) {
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

    fn refresh_index(&self, path: &str) -> Result<()> {
        let mut index = self.index();
        let result = index.update_path(&self.vault, path);
        if let Err(e) = &result {
            self.index_failed(&index, IndexProblem::Refresh, e.code());
        }
        result
    }

    /// Drops a moved path (and everything under it) from the index.
    fn forget_indexed(&self, path: &str) {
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

impl FileService {
    pub fn list(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        self.check_read(dir)?;
        let visibility = self.visibility()?;
        let mut entries = self.vault.list(dir, recursive)?;
        entries.retain(|e| visibility.sees(&e.path));
        Ok(entries)
    }

    /// `list` for the app's "Show hidden files and folders" (see `Vault::list_shown`): hidden
    /// entries too, never walking inside a hidden folder; a hidden `dir` lists its direct children.
    /// The folder rules apply as in `list` (a rule hiding `Private` hides `Private/.claude`).
    pub fn list_with_hidden(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        let norm = crate::vault::normalize_shown(dir)?;
        if crate::vault::is_hidden_path(&norm) {
            if !Context::visible(&self.rules()?, &norm) {
                return Err(Error::NotFound(norm));
            }
        } else {
            self.check_read(&norm)?;
        }
        let visibility = self.visibility()?;
        let mut entries = self.vault.list_shown(&norm, recursive)?;
        entries.retain(|e| visibility.sees(&e.path));
        Ok(entries)
    }

    /// Reads a hidden file for the app's view-only display (see `Vault::read_shown`). Ordinary
    /// paths are refused: they go through `read`, with its review handling.
    pub fn read_hidden(&self, path: &str) -> Result<FileContent> {
        let norm = crate::vault::normalize_shown(path)?;
        if !crate::vault::is_hidden_path(&norm) {
            return Err(Error::InvalidPath(format!("{norm} is not a hidden path")));
        }
        if !Context::visible(&self.rules()?, &norm) {
            return Err(Error::NotFound(norm));
        }
        self.vault.read_shown(&norm)
    }

    pub fn read(&self, path: &str) -> Result<FileContent> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm)
            && let Some(f) = self.read_in_review(&norm)?
        {
            return Ok(f);
        }
        self.vault.read(&norm)
    }

    /// A file's bytes as `read` sees it (any kind of file, an image too): a hidden path reads as
    /// "not found", and in a review folder your pending proposal is what you get.
    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm)
            && let Some(f) = self.read_in_review(&norm)?
        {
            return match (f.content, f.review) {
                (Some(text), _) => Ok(text.into_bytes()),
                (None, Some(id)) => self
                    .hist()
                    .proposal_data(id)?
                    .0
                    .ok_or(Error::NotFound(norm)),
                (None, None) => Err(Error::NotFound(norm)),
            };
        }
        self.vault.read_bytes(&norm)
    }

    pub fn create(&self, path: &str, content: &str) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_create(&norm, content);
        }
        let w = self.vault.create(&norm, content)?;
        self.record(&w.path, Action::Created);
        self.reindex(&w.path);
        Ok(w)
    }
}

impl FileService {
    pub fn write(&self, path: &str, content: &str, expected_hash: Option<&str>) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_write(&norm, content, expected_hash);
        }
        let existed = self.keep_before(&norm);
        let w = self.vault.write(&norm, content, expected_hash)?;
        self.record(
            &w.path,
            if existed {
                Action::Edited
            } else {
                Action::Created
            },
        );
        self.reindex(&w.path);
        Ok(w)
    }

    pub fn append(&self, path: &str, content: &str) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_append(&norm, content);
        }
        let existed = self.keep_before(&norm);
        let w = self.vault.append(&norm, content)?;
        self.record(
            &w.path,
            if existed {
                Action::Edited
            } else {
                Action::Created
            },
        );
        self.reindex(&w.path);
        Ok(w)
    }

    /// The text a line edit builds on: in a folder under review, the agent's view (its pending
    /// proposal, as `read` shows it), so a second edit extends the proposal; else the disk.
    fn text_to_edit(&self, norm: &str) -> Result<Option<(String, String)>> {
        if self.in_review(norm) {
            return Ok(self.effective(norm)?.map(|(t, h, _)| (t, h)));
        }
        Ok(self.text_of(norm))
    }

    /// Ticks (`done`) or unticks the task on `line` (1-based) of a note, from a task query. Refused
    /// with `conflict` when that line no longer holds the task `text` (the note changed since).
    pub fn set_task(&self, path: &str, line: usize, text: &str, done: bool) -> Result<Written> {
        // A hidden note reads as missing, before a conflict could reveal its hash.
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let (content, hash) = self
            .text_to_edit(&norm)?
            .ok_or_else(|| Error::NotFound(norm.clone()))?;
        let mut lines: Vec<&str> = content.split_inclusive('\n').collect();
        let conflict = || Error::Conflict {
            path: norm.clone(),
            current_hash: hash.clone(),
        };
        let raw = *lines.get(line.wrapping_sub(1)).ok_or_else(conflict)?;
        let body = raw.trim_end_matches(['\n', '\r']);
        let updated = crate::parse::with_task_mark(body, text, if done { 'x' } else { ' ' })
            .ok_or_else(conflict)?;
        let new_line = format!("{updated}{}", &raw[body.len()..]);
        lines[line - 1] = &new_line;
        self.write(&norm, &lines.concat(), Some(&hash))
    }

    /// Change one task's workflow, preserving its list marker, nesting, dates and links.
    /// Both label and previous state must still match the task shown by the board.
    pub fn set_task_workflow(
        &self,
        path: &str,
        line: usize,
        text: &str,
        expected_state: &str,
        next: &str,
    ) -> Result<Written> {
        if !crate::task_board::STATES.contains(&next) {
            return Err(Error::Invalid(format!(
                "Unknown task workflow state: {next}"
            )));
        }
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let (content, hash) = self
            .text_to_edit(&norm)?
            .ok_or_else(|| Error::NotFound(norm.clone()))?;
        let conflict = || Error::Conflict {
            path: norm.clone(),
            current_hash: hash.clone(),
        };
        let task = crate::parse::parse(&content)
            .tasks
            .into_iter()
            .find(|t| t.line == line)
            .ok_or_else(conflict)?;
        if !matches!(task.mark, ' ' | 'x' | 'X')
            || crate::task_board::label(&task.text) != text
            || crate::task_board::state(&task.text, task.mark) != expected_state
        {
            return Err(conflict());
        }
        let mut lines: Vec<&str> = content.split_inclusive('\n').collect();
        let raw = lines[line - 1];
        let body = raw.trim_end_matches(['\n', '\r']);
        let marked =
            crate::parse::with_task_mark(body, &task.text, if next == "done" { 'x' } else { ' ' })
                .ok_or_else(conflict)?;
        let annotated = crate::task_board::annotate(&task.text, next);
        let updated = crate::parse::with_task_text(&marked, &annotated).ok_or_else(conflict)?;
        let new_line = format!("{updated}{}", &raw[body.len()..]);
        lines[line - 1] = &new_line;
        self.write(&norm, &lines.concat(), Some(&hash))
    }

    pub fn patch(
        &self,
        path: &str,
        find: &str,
        replace: &str,
        expected_hash: Option<&str>,
    ) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_patch(&norm, find, replace, expected_hash);
        }
        self.keep_before(&norm);
        let w = self.vault.patch(&norm, find, replace, expected_hash)?;
        self.record(&w.path, Action::Edited);
        self.reindex(&w.path);
        Ok(w)
    }

    pub fn copy(&self, from: &str, to: &str) -> Result<Written> {
        self.check_read(from)?;
        self.check_write(to)?;
        let to_n = self.vault.spelled(to)?;
        if self.in_review(&to_n) {
            return match self.read(from)?.content {
                Some(text) => self.propose_create(&to_n, &text),
                None => self.propose_binary_create(&to_n, &self.vault.read_bytes(from)?),
            };
        }
        let w = self.vault.copy(from, &to_n)?;
        self.record(&w.path, Action::Created);
        self.reindex(&w.path);
        Ok(w)
    }

    /// Adds a file from outside the vault. When `path` is taken, " 1", " 2"… is added before the
    /// extension (like Finder), so nothing is ever overwritten.
    pub fn import(&self, path: &str, bytes: &[u8]) -> Result<Written> {
        self.check_write(path)?;
        let path = self.vault.spelled(path)?;
        let path = path.as_str();
        let name_start = path.rfind('/').map_or(0, |i| i + 1);
        let (stem, ext) = match path[name_start..].rfind('.') {
            Some(i) if i > 0 => path.split_at(name_start + i),
            _ => (path, ""),
        };
        // Only a candidate that is itself taken moves on to the next number; any other failure
        // (a file where a folder on the way should be) is returned, never retried.
        let mut last = None;
        for n in 0..1000 {
            let candidate = if n == 0 {
                path.to_string()
            } else {
                format!("{stem} {n}{ext}")
            };
            let proposed = self.in_review(&candidate);
            let result = if proposed {
                // A pending proposal can hold the name too, so any "taken" moves on here.
                self.propose_binary_create(&candidate, bytes)
            } else {
                self.vault.create_bytes(&candidate, bytes).inspect(|w| {
                    self.record(&w.path, Action::Created);
                    self.reindex(&w.path);
                })
            };
            match result {
                Err(Error::AlreadyExists(p)) if proposed || self.vault.exists(&candidate) => {
                    last = Some(p);
                }
                r => return r,
            }
        }
        Err(Error::AlreadyExists(
            last.unwrap_or_else(|| path.to_string()),
        ))
    }

    pub fn mkdir(&self, path: &str) -> Result<()> {
        self.check_write(path)?;
        // An empty folder can't be proposed; it appears when a proposed file in it is accepted.
        if self.in_review(&normalize(path)?) {
            return Err(Error::Denied(format!(
                "{path} is where the person reviews your changes, or outside the folders you may change, and an empty folder can't be proposed; create a file in it instead, and the folder appears when the person accepts it"
            )));
        }
        self.vault.mkdir(&self.vault.spelled(path)?)
    }

    /// Moves a file or folder to the Trash. Under review, proposes the deletion instead and
    /// returns the proposal's id.
    pub fn delete(&self, path: &str) -> Result<Option<i64>> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_delete(&norm);
        }
        // Keep what's deleted (every text file, for a folder), so the deletion can be undone.
        let files: Vec<String> = match self.vault.stat(&norm) {
            Ok(e) if e.is_dir => self
                .vault
                .list(&norm, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect(),
            _ => vec![norm.clone()],
        };
        let kept: Vec<(String, String, String)> = files
            .into_iter()
            .filter_map(|p| self.history_text_of(&p).map(|(t, h)| (p, t, h)))
            .collect();
        self.vault.delete(&norm)?;
        let actor = self.actor();
        for (p, text, hash) in kept {
            let _ = self.hist().record(
                &p,
                Some(&text),
                &hash,
                &self.source(),
                actor.as_deref(),
                Action::Deleted,
                None,
            );
        }
        self.reindex(&norm);
        Ok(None)
    }

    /// Moves several files and folders into `folder` (created if missing), keeping their names;
    /// links follow each move. Every destination is checked first, so nothing moves if one is taken.
    pub fn move_into(&self, paths: &[String], folder: &str) -> Result<Vec<Renamed>> {
        // The rules are checked on the paths as typed first, as `rename` does: a refusal then
        // repeats what the caller typed, never the on-disk spelling of a folder it may not see.
        let typed = normalize(folder)?;
        for p in paths {
            self.check_write(p)?;
            let name = crate::links::file_name(&normalize(p)?).to_string();
            self.check_write(&if typed.is_empty() {
                name
            } else {
                format!("{typed}/{name}")
            })?;
        }
        let folder = self.vault.spelled(folder)?;
        let mut moves: Vec<(String, String)> = Vec::new();
        let paths = paths
            .iter()
            .map(|p| self.vault.spelled(p))
            .collect::<Result<Vec<_>>>()?;
        // A file inside a folder that is moved too goes with its folder (and is listed once).
        let kept: Vec<&String> = paths
            .iter()
            .enumerate()
            .filter(|(i, p)| {
                !paths[..*i].contains(p) && !paths.iter().any(|q| p.starts_with(&format!("{q}/")))
            })
            .map(|(_, p)| p)
            .collect();
        for from in kept.into_iter().cloned() {
            self.check_write(&from)?;
            self.vault.stat(&from)?;
            if folder == from || folder.starts_with(&format!("{from}/")) {
                return Err(Error::InvalidPath(format!("can't move {from} into itself")));
            }
            let name = crate::links::file_name(&from);
            let to = if folder.is_empty() {
                name.to_string()
            } else {
                format!("{folder}/{name}")
            };
            if to == from {
                continue;
            }
            self.check_write(&to)?;
            // Two files with one name (in any case: macOS disks ignore it) can't both go there.
            let lower = path_key(&to);
            if self.vault.stat(&to).is_ok() || moves.iter().any(|(_, t)| path_key(t) == lower) {
                return Err(Error::AlreadyExists(to));
            }
            self.check_rename(&from, &to)?;
            moves.push((from, to));
        }
        // Made only for a move that is applied now: a proposed move makes it when accepted.
        let direct = moves
            .iter()
            .any(|(from, to)| !self.in_review(from) && !self.in_review(to));
        if direct && !folder.is_empty() && self.vault.stat(&folder).is_err() {
            self.check_write(&folder)?;
            self.vault.mkdir(&folder)?;
        }
        moves
            .into_iter()
            .map(|(from, to)| self.rename(&from, &to, true))
            .collect()
    }

    /// Versions of a file, newest first (see `crate::history`).
    pub fn history(&self, path: &str, limit: usize) -> Result<Vec<Version>> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let Some(since) = self.visible_versions_since(&norm)? else {
            return Err(Error::NotFound(norm));
        };
        let mut list = self.hist().list(&norm, limit)?;
        list.retain(|v| v.id >= since);
        self.hide_origins(&mut list)?;
        Ok(list)
    }

    /// The oldest version id under `path` the caller may read (`None`: none of them). A file gone
    /// from disk may have been moved into a hidden folder outside Mosaic (Finder, sync), where its
    /// versions must not follow it: they are served only when Mosaic recorded the deletion. A
    /// note made (or moved) at that path again later starts a new history, so the earlier versions
    /// stay out. Without hidden folders there is nothing to protect.
    fn visible_versions_since(&self, path: &str) -> Result<Option<i64>> {
        if !self.visibility()?.hides {
            return Ok(Some(0));
        }
        let mut versions = self.hist().list(path, usize::MAX >> 1)?;
        versions.reverse();
        if self.vault.stat(path).is_err() {
            return Ok(versions
                .last()
                .is_none_or(|v| v.action == "deleted")
                .then_some(0));
        }
        let mut since = 0;
        for pair in versions.windows(2) {
            let (before, v) = (&pair[0], &pair[1]);
            if matches!(v.action.as_str(), "created" | "renamed") && before.action != "deleted" {
                since = v.id;
            }
        }
        Ok(Some(since))
    }

    /// Blanks where a move came from when that is hidden from the caller.
    fn hide_origins(&self, list: &mut [Version]) -> Result<()> {
        let visibility = self.visibility()?;
        for v in list {
            if v.from_path.as_deref().is_some_and(|p| !visibility.sees(p)) {
                v.from_path = None;
            }
        }
        Ok(())
    }

    /// The content of one version.
    pub fn version_content(&self, id: i64) -> Result<String> {
        let version = self.hist().get(id)?;
        if let Some(v) = version {
            // A hidden file's version reads as missing, without naming the file.
            let hidden = self.check_read(&v.path).is_err()
                || self
                    .visible_versions_since(&v.path)?
                    .is_none_or(|since| v.id < since);
            if hidden {
                return Err(Error::NotFound(format!("version {id}")));
            }
        }
        self.hist()
            .content(id)?
            .ok_or_else(|| Error::NotFound(format!("version {id}")))
    }

    /// Changes made by agents and the command line, newest first.
    pub fn activity(&self, limit: usize) -> Result<Vec<Version>> {
        self.activity_since(limit, None)
    }

    /// `activity`, only the changes made at or after `since` (milliseconds since the Unix epoch).
    pub fn activity_since(&self, limit: usize, since: Option<i64>) -> Result<Vec<Version>> {
        let rules = self.rules()?;
        let mut list = self.hist().activity_since(limit, since)?;
        list.retain(|v| Context::visible(&rules, &v.path));
        self.hide_origins(&mut list)?;
        Ok(list)
    }

    /// Puts a file back to one of its versions (recreating it if it was deleted). With
    /// `expected_hash`, refuses if the file changed since it was read. The version must be one of
    /// this file's (the same "not found" whether another file's or missing, so nothing leaks).
    pub fn restore(&self, path: &str, id: i64, expected_hash: Option<&str>) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        let real = self
            .vault
            .canonical_rel(&norm)
            .unwrap_or_else(|_| norm.clone());
        let ours = self.hist().get(id)?.is_some_and(|v| {
            [v.path.as_str(), v.from_path.as_deref().unwrap_or_default()]
                .iter()
                .any(|p| *p == norm || *p == real)
        });
        if !ours {
            return Err(Error::NotFound(format!("version {id} of {norm}")));
        }
        let content = self.version_content(id)?;
        if self.in_review(&norm) {
            return self.propose_write(&norm, &content, expected_hash);
        }
        let existed = self.keep_before(&norm);
        let w = if existed {
            self.vault.write(&norm, &content, expected_hash)?
        } else {
            self.vault.create(&norm, &content)?
        };
        self.record(&w.path, Action::Restored);
        self.reindex(&w.path);
        Ok(w)
    }

    /// Undoes one change from the activity log: an edit goes back to the version before it, a
    /// created file goes to the Trash, a deleted file comes back, a rename is reversed. Refuses
    /// (`conflict`) when the file changed again since. Returns the file's path afterwards.
    pub fn undo(&self, id: i64) -> Result<String> {
        self.undo_detailed(id).map(|u| u.path)
    }

    /// [`FileService::undo`], saying whether the undo was made or proposed: it goes through the
    /// normal write path, so in a folder under review (or, under `--may-change`, outside the
    /// folders the agent may change) it becomes a proposal.
    pub fn undo_detailed(&self, id: i64) -> Result<Undone> {
        let undone = self.undo_change(id)?;
        // An accepted proposal that this undoes: tell the agent (list_proposals shows "undone").
        // A proposed undo hasn't undone anything yet.
        if undone.review.is_none() {
            let _ = self.hist().proposal_undone(id);
        }
        Ok(undone)
    }

    fn undo_change(&self, id: i64) -> Result<Undone> {
        let missing = || Error::NotFound(format!("change {id}"));
        let v = self.hist().get(id)?.ok_or_else(missing)?;
        // A hidden file's change reads as missing, before anything could reveal its state.
        self.check_read(&v.path).map_err(|_| missing())?;
        let current = self.text_of(&v.path).map(|(_, h)| h);
        let unchanged = || match &current {
            Some(h) if *h == v.hash => Ok(()),
            Some(h) => Err(Error::Conflict {
                path: v.path.clone(),
                current_hash: h.clone(),
            }),
            None => Err(Error::NotFound(v.path.clone())),
        };
        match v.action.as_str() {
            "edited" | "restored" => {
                unchanged()?;
                let prev = self.hist().previous(id)?.ok_or_else(|| {
                    Error::Invalid(format!("{} has no earlier version to go back to", v.path))
                })?;
                let w = self.restore(&v.path, prev.id, current.as_deref())?;
                Ok(Undone {
                    path: v.path,
                    review: w.review,
                })
            }
            "created" => {
                unchanged()?;
                let review = self.delete(&v.path)?;
                Ok(Undone {
                    path: v.path,
                    review,
                })
            }
            "deleted" => {
                if self.vault.stat(&v.path).is_ok() {
                    return Err(Error::AlreadyExists(v.path));
                }
                let w = self.restore(&v.path, id, None)?;
                Ok(Undone {
                    path: v.path,
                    review: w.review,
                })
            }
            "renamed" => {
                let from = v
                    .from_path
                    .clone()
                    .ok_or_else(|| Error::Invalid("this rename has no origin".into()))?;
                // Moving it back into a folder hidden from the caller would name that folder.
                if self.check_read(&from).is_err() {
                    return Err(missing());
                }
                let r = self.rename(&v.path, &from, true)?;
                Ok(Undone {
                    path: r.path,
                    review: r.review,
                })
            }
            other => Err(Error::Invalid(format!(
                "a change of type “{other}” can't be undone"
            ))),
        }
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

    /// Notes matching a structured query (see `crate::query` for the language). Agents only see
    /// what their folder rules let them see.
    pub fn query(&self, query: &str) -> Result<crate::query::QueryResult> {
        let q = crate::query::parse(query)?;
        let visibility = self.visibility()?;
        q.run(&self.reading(), |p| visibility.sees(p))
    }
}

impl LinkService {
    pub fn backlinks(&self, path: &str) -> Result<Vec<Backlink>> {
        self.check_read(path)?;
        let visibility = self.visibility()?;
        let mut list = self.reading().backlinks(&self.vault.spelled(path)?)?;
        list.retain(|b| visibility.sees(&b.source));
        Ok(list)
    }

    /// Notes related to `path` (shared tags, links, co-citation, links of links, folder and
    /// distinctive words), best first. Notes hidden from agents are neither ranked nor named.
    pub fn similar_notes(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<Vec<crate::index::SimilarNote>> {
        self.check_read(path)?;
        let visibility = self.visibility()?;
        let path = self.vault.spelled(path)?;
        // A note that doesn't exist is an error, not a note with nothing similar.
        if self.vault.stat(&path)?.is_dir {
            return Err(crate::Error::Invalid(format!(
                "{path} is a folder, not a note"
            )));
        }
        self.reading()
            .similar_notes(&path, limit, |p| visibility.sees(p))
    }

    /// Every note and the links between notes, for the graph view. Notes hidden from agents are left
    /// out, and so is a missing note only they link to.
    pub fn graph(&self) -> Result<LinkGraph> {
        let visibility = self.visibility()?;
        let mut graph = self.reading().link_graph()?;
        let missing: std::collections::HashSet<String> = graph
            .nodes
            .iter()
            .filter(|n| n.missing)
            .map(|n| n.id.clone())
            .collect();
        graph.edges.retain(|e| {
            visibility.sees(&e.source)
                && (missing.contains(&e.target) || visibility.sees(&e.target))
        });
        let linked: std::collections::HashSet<&str> =
            graph.edges.iter().map(|e| e.target.as_str()).collect();
        graph.nodes.retain(|n| match &n.path {
            Some(path) => visibility.sees(path),
            None => linked.contains(n.id.as_str()),
        });
        Ok(graph)
    }
}

impl Workspace {
    /// Tags with counts. With hidden folders, only notes agents can see are counted.
    pub fn tags(&self) -> Result<Vec<TagCount>> {
        let visibility = self.visibility()?;
        let all = self.reading().tags()?;
        if !visibility.hides {
            return Ok(all);
        }
        // One pass over the tag rows: each visible note counts for its tag and the tags above it
        // (`area` counts `area/work`), as `paths_with_tag` does.
        let mut paths: std::collections::HashMap<String, std::collections::HashSet<String>> =
            std::collections::HashMap::new();
        for (path, tag) in self.reading().tag_rows()? {
            if !visibility.sees(&path) {
                continue;
            }
            let tag = tag.to_lowercase();
            for (i, _) in tag.match_indices('/').chain([(tag.len(), "")]) {
                paths
                    .entry(tag[..i].to_string())
                    .or_default()
                    .insert(path.clone());
            }
        }
        Ok(all
            .into_iter()
            .filter_map(|t| {
                let count = paths.get(&t.tag.to_lowercase()).map_or(0, |p| p.len());
                (count > 0).then_some(TagCount { tag: t.tag, count })
            })
            .collect())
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

impl LinkService {
    /// Notes that mention `path`'s title or aliases without linking to it (at most `limit` notes).
    pub fn unlinked_mentions(&self, path: &str, limit: usize) -> Result<Vec<Mention>> {
        // Checked as typed first: a refusal never names the on-disk spelling of a hidden note.
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        self.check_read(&norm)?;
        let name = crate::links::file_name(&norm);
        let mut names = vec![name.strip_suffix(".md").unwrap_or(name).to_string()];
        if let Some(text) = self.text_of(&norm).map(|(t, _)| t) {
            names.extend(parse::parse(&text).aliases);
        }
        names.retain(|n| n.chars().count() >= 3);
        let linking: BTreeSet<String> = self
            .backlinks(&norm)?
            .into_iter()
            .map(|b| b.source)
            .collect();
        let visibility = self.visibility()?;
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for n in &names {
            // The index narrows it down; each candidate is then checked line by line.
            let hits = self
                .reading()
                .search(&format!("\"{}\"", n.replace('"', " ")), 200)?;
            for h in hits {
                if out.len() >= limit {
                    break;
                }
                if h.path == norm
                    || linking.contains(&h.path)
                    || !h.path.to_lowercase().ends_with(".md")
                    || !visibility.sees(&h.path)
                    || !seen.insert(h.path.clone())
                {
                    continue;
                }
                let Some((text, _)) = self.text_of(&h.path) else {
                    continue;
                };
                let lines: Vec<&str> = text.lines().collect();
                for (line, _, matched) in find_mentions(&text, n).into_iter().take(3) {
                    out.push(Mention {
                        source: h.path.clone(),
                        line,
                        context: lines[line - 1].trim().to_string(),
                        text: matched,
                    });
                }
            }
        }
        Ok(out)
    }

    /// Turns one unlinked mention into a link to `target`: the first unlinked occurrence of `text`
    /// on `line` of `source` becomes `[[Target]]`, or `[[Target|text]]` when the words differ.
    pub fn link_mention(
        &self,
        source: &str,
        line: usize,
        text: &str,
        target: &str,
    ) -> Result<Written> {
        // A hidden target reads as missing, so linking can't confirm that it exists.
        self.check_read(target)?;
        let file = self.files.read(source)?;
        let content = file
            .content
            .ok_or_else(|| Error::NotText(source.to_string()))?;
        let found = find_mentions(&content, text)
            .into_iter()
            .find(|(l, _, _)| *l == line);
        let Some((_, at, matched)) = found else {
            return Err(Error::Invalid(format!(
                "“{text}” isn't on line {line} of {source} any more"
            )));
        };
        let files = self.reading().file_set()?;
        let target = normalize(target)?;
        let link_text = wiki_text_for(&files, &target, Some(&file.path));
        let link = if !wiki_safe(&link_text) {
            // `#`, `^`, `|` or brackets in the name can't be written in `[[...]]`.
            let label = matched.replace(['[', ']'], "");
            format!("[{label}]({})", markdown_url_for(&target, &file.path))
        } else if link_text == matched {
            format!("[[{matched}]]")
        } else {
            format!("[[{link_text}|{matched}]]")
        };
        // Replace exactly that occurrence: the line's start plus the match's offset in it.
        let start: usize = content
            .split_inclusive('\n')
            .take(line - 1)
            .map(str::len)
            .sum::<usize>()
            + at;
        let mut out = content.clone();
        out.replace_range(start..start + matched.len(), &link);
        self.files.write(&file.path, &out, Some(&file.hash))
    }

    /// Cheap structural overview of a file — what an AI should read before deciding to load it all.
    pub fn outline(&self, path: &str) -> Result<Outline> {
        self.check_read(path)?;
        let file = self.vault.read(path)?;
        let (title, fm, aliases, tags, headings) = match (&file.content, file.kind) {
            (Some(text), FileKind::Markdown) => {
                let p = parse::parse(text);
                (
                    parse::title(&p, &file.path),
                    p.frontmatter,
                    p.aliases,
                    p.tags,
                    p.headings,
                )
            }
            _ => (
                crate::links::file_name(&file.path).to_string(),
                None,
                vec![],
                vec![],
                vec![],
            ),
        };
        let visibility = self.visibility()?;
        let index = self.reading();
        let mut backlinks = index.backlinks(&file.path)?;
        backlinks.retain(|b| visibility.sees(&b.source));
        // A link into a hidden folder reads as one to a note that doesn't exist.
        let mut links = index.outlinks(&file.path)?;
        for l in &mut links {
            if l.resolved.as_deref().is_some_and(|p| !visibility.sees(p)) {
                l.resolved = None;
            }
        }
        Ok(Outline {
            links,
            backlinks,
            path: file.path,
            kind: file.kind,
            size: file.size,
            hash: file.hash,
            title,
            frontmatter: fm,
            aliases,
            tags,
            headings,
        })
    }
}

/// Where a move of `from` to `to` puts `path`: `to` for `from` itself, the same place under `to`
/// for what is inside it, and nowhere else for the rest.
fn move_map<'a>(from: &'a str, to: &'a str) -> impl Fn(&str) -> String + 'a {
    move |p: &str| {
        if p == from {
            to.to_string()
        } else if let Some(rest) = p.strip_prefix(from).and_then(|r| r.strip_prefix('/')) {
            format!("{to}/{rest}")
        } else {
            p.to_string()
        }
    }
}

impl FileService {
    /// Moves or renames a file or folder. With `update_links`, every link pointing at a moved file
    /// (and relative Markdown links inside moved notes) is rewritten, as Obsidian does.
    pub fn rename(&self, from: &str, to: &str, update_links: bool) -> Result<Renamed> {
        self.check_write(from)?;
        self.check_write(to)?;
        let from = self.vault.spelled(from)?;
        let to_n = self.vault.spelled_destination(to)?;
        if self.in_review(&from) || self.in_review(&to_n) {
            return self.propose_rename(&from, &to_n, update_links);
        }
        let actor = self.actor();
        self.rename_direct(&from, &to_n, update_links, &self.source(), actor.as_deref())
            .map(|(renamed, _)| renamed)
    }

    /// The files a rename of `from` moves: the file, or every file in the folder.
    fn files_moved_by(&self, from: &str) -> Result<Vec<String>> {
        Ok(if self.vault.stat(from)?.is_dir {
            self.vault
                .list(from, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect()
        } else {
            vec![from.to_string()]
        })
    }

    /// The notes whose links a move of `moved` rewrites: their backlinks, the moved notes, and
    /// notes with a link that the move would turn to another file. Such a link names a moved
    /// file's name but meant a note that stays: the moved file may now be the nearest note of that
    /// name (or the only file of that name, before an alias), so the link is rewritten to keep
    /// pointing where it did.
    fn link_sources(
        &self,
        moved: &[String],
        map_path: &dyn Fn(&str) -> String,
    ) -> Result<BTreeSet<String>> {
        let index = self.index();
        let mut sources = BTreeSet::new();
        let mut keys = BTreeSet::new();
        for p in moved {
            for b in index.backlinks(p)? {
                sources.insert(b.source);
            }
            if p.to_lowercase().ends_with(".md") {
                sources.insert(p.clone());
            }
            keys.insert(link_key(p));
            keys.insert(link_key(&map_path(p)));
        }
        let old_set = index.file_set()?;
        let new_set = old_set.mapped(map_path);
        for key in keys {
            for (src, target, markdown) in index.links_with_key(&key)? {
                if sources.contains(&src) {
                    continue;
                }
                let Some(was) = old_set.resolve(&target, Some(&src), markdown) else {
                    continue;
                };
                let now = new_set.resolve(&target, Some(&map_path(&src)), markdown);
                if now.as_deref() != Some(map_path(&was).as_str()) {
                    sources.insert(src);
                }
            }
        }
        Ok(sources)
    }

    /// Links are rewritten in other notes; an agent may not change read-only ones that way. Notes
    /// hidden from it don't refuse the move (that would tell which hidden notes link where): they
    /// are left for the person, and the move stays unfinished (see `rewrite_sources`).
    fn check_link_sources(&self, from: &str, sources: &BTreeSet<String>) -> Result<()> {
        let rules = self.rules()?;
        let blocked: Vec<&String> = sources
            .iter()
            .filter(|p| access_for(&rules, p).is_some_and(|a| a != Access::Hidden))
            .collect();
        if blocked.is_empty() {
            return Ok(());
        }
        let shown: Vec<&str> = blocked
            .iter()
            .filter(|p| Context::visible(&rules, p))
            .map(|p| p.as_str())
            .collect();
        Err(Error::Denied(format!(
            "moving {from} would change links in notes agents can't change directly{}",
            if shown.is_empty() {
                String::new()
            } else {
                format!(": {}", shown.join(", "))
            }
        )))
    }

    /// What `rename` would refuse before anything moves, so that a move of several files is
    /// refused as a whole rather than half done.
    fn check_rename(&self, from: &str, to: &str) -> Result<()> {
        if self.in_review(from) || self.in_review(to) {
            return self.check_proposable_rename(from, to);
        }
        let map_path = move_map(from, to);
        self.check_link_sources(
            from,
            &self.link_sources(&self.files_moved_by(from)?, &map_path)?,
        )
    }

    /// Applies an already-authorized rename. The returned history id is the rename marker used by
    /// review mode to connect the accepted proposal to Undo.
    pub(crate) fn rename_direct(
        &self,
        from: &str,
        to_n: &str,
        update_links: bool,
        source: &Source,
        actor: Option<&str>,
    ) -> Result<(Renamed, Option<i64>)> {
        let moved = self.files_moved_by(from)?;
        let map_path = move_map(from, to_n);

        // Gather what needs rewriting before anything moves.
        let (old_set, sources, all_paths, aliases) = if update_links {
            let sources = self.link_sources(&moved, &map_path)?;
            self.check_link_sources(from, &sources)?;
            let index = self.index();
            let old_set = index.file_set()?;
            let all_paths: Vec<String> = self
                .vault
                .list("", true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect();
            let aliases = index.aliases()?;
            (Some(old_set), sources, all_paths, aliases)
        } else {
            (None, BTreeSet::new(), vec![], vec![])
        };

        // A taken name is refused before anything is journaled or changed (a case-only rename
        // of the same file is fine; the vault checks that).
        if path_key(from) != path_key(to_n) && self.vault.stat(to_n).is_ok() {
            return Err(Error::AlreadyExists(to_n.to_string()));
        }

        // Folder rules for agents follow the move. Their copies on the new name are saved before
        // anything moves, so the folder is never left unprotected: if they can't be, nothing moves.
        let root = self.vault.root();
        let mut added_rules = Vec::new();
        crate::vault_state::update_rules_for(root, |list| {
            let before = list.clone();
            added_rules = crate::vault_state::copy_moved_rules(list, from, to_n);
            *list != before
        })
        .map_err(|e| {
            Error::Invalid(format!(
                "{from} wasn't moved because its folder rules for agents can't be updated: {e}"
            ))
        })?;

        // Journaled first: if a link rewrite fails or Mosaic stops half-way, the move is known, and
        // `fix_links` finishes its links and everything that follows the move (history, index,
        // bookmarks, settings). Without a history the move still happens, unjournaled.
        let sources: Vec<String> = sources.into_iter().collect();
        let journal = self.hist().begin_rename(from, to_n, &sources).ok();
        let out = match self.vault.rename(from, to_n) {
            Ok(out) => out,
            Err(e) => {
                // Nothing moved, so there are no links to fix.
                if let Some(id) = journal {
                    let _ = self.hist().cancel_rename(id);
                }
                if !added_rules.is_empty() {
                    let _ = crate::vault_state::update_rules_for(root, |list| {
                        crate::vault_state::undo_moved_rules(list, &added_rules)
                    });
                }
                return Err(e);
            }
        };
        // The history follows before the journal says "moved": a recovery of a move not marked
        // moved still has the history to move (see `fix_links`).
        let version_id = self.hist().renamed(from, &out, source, actor).ok();
        if let Some(id) = journal {
            let _ = self.hist().moved_to(id, &out);
        }
        let (mut updated, mut failed, mut proposed) = (Vec::new(), Vec::new(), Vec::new());

        if let Some(old_set) = old_set {
            let new_paths: Vec<String> = all_paths.iter().map(|p| map_path(p)).collect();
            // Aliases follow their notes, so alias links ([[Start]] for Home.md) still resolve and stay.
            let new_aliases: Vec<(String, String)> = aliases
                .iter()
                .map(|(a, p)| (a.clone(), map_path(p)))
                .collect();
            let new_set = FileSet::new(
                new_paths.iter().map(String::as_str),
                new_aliases.iter().map(|(a, p)| (a.as_str(), p.as_str())),
            );
            // An agent restricted by `--may-change` rewrites each note through the normal write
            // path, as its `fix_links` does: notes outside the folders it may change get a proposal
            // instead of a direct write. The app (and anyone unrestricted) writes directly; the
            // folder rules were checked above, before anything moved.
            let guarded = self.source() != Source::App && self.has_change_allowlist();
            let rewritten = self.rewrite_sources(
                &old_set, &new_set, &sources, &moved, &map_path, source, actor, guarded,
            );
            (updated, failed, proposed) = (rewritten.updated, rewritten.failed, rewritten.proposed);
        }
        // The move stays unfinished while a note couldn't be rewritten or waits for review, so
        // `fix_links` can finish it once the person has accepted the proposals.
        if let Some(id) = journal
            && failed.is_empty()
            && proposed.is_empty()
        {
            let _ = self.hist().finish_rename(id);
        }

        // The old name is forgotten, not looked up: after a case-only rename on macOS it still
        // opens the moved file, and indexing it again would list the note twice.
        self.forget_indexed(from);
        self.reindex(&out);
        for p in &updated {
            self.reindex(p);
        }
        self.after_move(from, &out);
        Ok((
            Renamed {
                path: out,
                updated_links_in: updated,
                failed_links_in: failed,
                proposed_links_in: proposed,
                review: None,
            },
            version_id,
        ))
    }

    /// What follows a move besides links: the folder rules, bookmarks and preferences that name
    /// the old path. Each step is idempotent, so `fix_links` runs it again after an interruption.
    /// These are secondary: a failure here doesn't undo the rename.
    fn after_move(&self, from: &str, out: &str) {
        let root = self.vault.root();
        // The rules on the old name go once it is gone. If that fails they stay, which only keeps
        // a later file of that name hidden or read-only too.
        let _ = crate::vault_state::update_rules_for(root, |list| {
            crate::vault_state::forget_moved_rules(list, from, out)
        });
        self.remember_rule_folders();
        // Bookmarks follow the move too. They are secondary: a failure here doesn't undo the rename.
        let _ = crate::vault_state::update_bookmarks_for(root, |list| {
            crate::vault_state::remap_bookmarks(list, from, out)
        });
        let _ = Settings::update(|s| {
            let mut changed = false;
            if let Some(raw) = s.vault_preferences.get_mut(root)
                && let Ok(mut config) =
                    serde_json::from_value::<crate::preferences::VaultPreferences>(raw.clone())
            {
                let old = config.clone();
                config.remap(from, out);
                if config != old {
                    *raw = serde_json::to_value(config).expect("preferences");
                    changed = true;
                }
            }
            if let Some(raw) = s.templates.get_mut(root)
                && let Ok(mut config) =
                    serde_json::from_value::<crate::templates::TemplateConfig>(raw.clone())
            {
                let old = config.clone();
                config.remap(from, out);
                if config != old {
                    *raw = serde_json::to_value(config).expect("template configuration");
                    changed = true;
                }
            }
            changed
        });
    }

    /// The vault's bookmarks, in the user's order. They live in the app's settings, not in the vault.
    /// The vault's bookmarks. An agent sees only those it may see: none on hidden paths (and no
    /// file bookmarks at all while the folder rules can't be read).
    pub fn bookmarks(&self) -> Vec<Bookmark> {
        let rules = self.rules().ok();
        // A saved search or query that names a hidden folder would tell its name.
        let names_hidden = |text: &str| {
            let text = path_key(text);
            rules.as_ref().is_none_or(|rules| {
                rules.iter().any(|r| {
                    r.access == Access::Hidden
                        && !r.path.is_empty()
                        && text.contains(&path_key(&r.path))
                })
            })
        };
        crate::vault_state::bookmarks_for(self.vault.root())
            .unwrap_or_default()
            .into_iter()
            .filter(|path| {
                if path.starts_with("search:") || path.starts_with("query:") {
                    return !names_hidden(path);
                }
                rules.as_ref().is_some_and(|rules| {
                    let real = self
                        .vault
                        .canonical_rel(path)
                        .unwrap_or_else(|_| path.clone());
                    Context::visible(rules, &real)
                })
            })
            .map(|path| Bookmark {
                // Saved searches and structured queries always "exist".
                exists: path.starts_with("search:")
                    || path.starts_with("query:")
                    || self.vault.stat(&path).is_ok(),
                path,
            })
            .collect()
    }

    /// Bookmarks an existing file or folder (at the end of the list; no-op if already there).
    /// Bookmarks a file or folder, a search (`search:<query>`) or structured query (`query:<query>`).
    pub fn add_bookmark(&self, path: &str) -> Result<Vec<Bookmark>> {
        self.check_app_write(AppScope::Bookmarks)?;
        let path = if let Some(q) = path
            .strip_prefix("search:")
            .filter(|q| !q.trim().is_empty())
        {
            format!("search:{}", q.trim())
        } else if let Some(q) = path.strip_prefix("query:").filter(|q| !q.trim().is_empty()) {
            crate::query::parse(q.trim())?;
            format!("query:{}", q.trim())
        } else {
            // A hidden path reads as "not found", like a missing one.
            self.check_read(path)?;
            self.vault.stat(&self.vault.spelled(path)?)?.path
        };
        if path.is_empty() {
            return Err(Error::InvalidPath("cannot bookmark the vault root".into()));
        }
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            if list.contains(&path) {
                return false;
            }
            list.push(path.clone());
            true
        })?;
        Ok(self.bookmarks())
    }

    /// Removes a bookmark (also one whose file no longer exists).
    pub fn remove_bookmark(&self, path: &str) -> Result<Vec<Bookmark>> {
        self.check_app_write(AppScope::Bookmarks)?;
        // Searches and queries are stored as `add_bookmark` keeps them (trimmed), not as paths:
        // `search:https://x/` or `query:path:Daily/` must match exactly.
        let path = if let Some(q) = path.strip_prefix("search:") {
            format!("search:{}", q.trim())
        } else if let Some(q) = path.strip_prefix("query:") {
            format!("query:{}", q.trim())
        } else {
            let path = normalize(path)?;
            // A hidden path reads as "not found", bookmarked or not.
            self.check_read(&path)?;
            path
        };
        let mut found = false;
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            let before = list.len();
            list.retain(|p| p != &path);
            found = list.len() < before;
            found
        })?;
        if !found {
            return Err(Error::Invalid(format!("{path} isn't bookmarked")));
        }
        Ok(self.bookmarks())
    }

    /// Bookmarks every one of `paths`, or removes them all when each is already bookmarked, in one
    /// update of the stored list, and returns that list. Entries are kept the way `add_bookmark`
    /// keeps them; a file is checked to exist only when it is added. The app's bookmark toggles use
    /// this rather than saving its own copy of the list, which dropped a bookmark an agent added
    /// meanwhile.
    pub fn toggle_bookmarks(&self, paths: &[String]) -> Result<Vec<String>> {
        self.check_app_write(AppScope::Bookmarks)?;
        let key = |path: &str| -> Result<String> {
            if let Some(q) = path.strip_prefix("search:") {
                Ok(format!("search:{}", q.trim()))
            } else if let Some(q) = path.strip_prefix("query:") {
                Ok(format!("query:{}", q.trim()))
            } else {
                self.check_read(path)?;
                // The stored spelling of an existing file; a removed file's bookmark as written.
                let spelled = self.vault.spelled(path)?;
                Ok(self.vault.stat(&spelled).map(|e| e.path).unwrap_or(spelled))
            }
        };
        let keys = paths.iter().map(|p| key(p)).collect::<Result<Vec<_>>>()?;
        // Decided and checked inside the locked update, so a list changed by another writer
        // meanwhile can't let an unchecked entry in.
        let check = |path: &String, key: &String| -> Result<()> {
            if key.is_empty() || key == "search:" || key == "query:" {
                return Err(Error::InvalidPath(format!("cannot bookmark {path:?}")));
            }
            if let Some(q) = key.strip_prefix("query:") {
                crate::query::parse(q)?;
            } else if !key.starts_with("search:") {
                self.vault.stat(key)?;
            }
            Ok(())
        };
        let mut stored = Vec::new();
        let mut refused = None;
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            if keys.iter().all(|k| list.contains(k)) {
                list.retain(|p| !keys.contains(p));
            } else {
                // Adding: what isn't bookmarked yet must be something `add_bookmark` accepts.
                let new = paths.iter().zip(&keys).filter(|(_, k)| !list.contains(k));
                if let Some(e) = new.clone().find_map(|(p, k)| check(p, k).err()) {
                    refused = Some(e);
                    return false;
                }
                for (_, k) in new.collect::<Vec<_>>() {
                    if !list.contains(k) {
                        list.push(k.clone());
                    }
                }
            }
            stored = list.clone();
            true
        })?;
        if let Some(e) = refused {
            return Err(e);
        }
        Ok(stored)
    }

    /// Rewrites links in each source note (by its path before the move). A note that can't be
    /// rewritten is reported and the others still are: the move has already happened.
    #[allow(clippy::too_many_arguments)]
    fn rewrite_sources(
        &self,
        old_set: &FileSet,
        new_set: &FileSet,
        sources: &[String],
        moved: &[String],
        map_path: &dyn Fn(&str) -> String,
        source: &Source,
        actor: Option<&str>,
        guarded: bool,
    ) -> Rewritten {
        let moved_map: HashMap<String, String> =
            moved.iter().map(|p| (p.clone(), map_path(p))).collect();
        let mut out = Rewritten::default();
        for old_src in sources {
            let new_src = map_path(old_src);
            if self.source() != Source::App && self.check_read(&new_src).is_err() {
                // Its name stays hidden too; the person can finish the move in the app.
                out.failed.push(FailedLink {
                    path: HIDDEN_NOTE.to_string(),
                    error: "it is hidden from agents; ask the person to use Fix links in Mosaic"
                        .to_string(),
                });
                continue;
            }
            let src_moved = moved_map.contains_key(old_src);
            match self.rewrite_links(
                old_set, new_set, old_src, &new_src, src_moved, &moved_map, map_path, source,
                actor, guarded,
            ) {
                Ok(Rewrite::Written) => out.updated.push(new_src),
                Ok(Rewrite::Unchanged) => {}
                Ok(Rewrite::Proposed(review)) => out.proposed.push(ProposedLink {
                    path: new_src,
                    review,
                }),
                Err(e) => out.failed.push(FailedLink {
                    path: new_src,
                    error: e.to_string(),
                }),
            }
        }
        out
    }

    /// Moves whose links didn't all get rewritten (some failed, or Mosaic stopped half-way).
    /// Moves whose names are hidden from agents are left out, so `fix_links` doesn't find them.
    pub fn unfinished_renames(&self) -> Result<Vec<crate::history::UnfinishedRename>> {
        let rules = self.rules()?;
        let mut list = self.hist().unfinished_renames()?;
        list.retain(|op| Context::visible(&rules, &op.from) && Context::visible(&rules, &op.to));
        Ok(list)
    }

    /// Finishes an interrupted move: rewrites links that still point at the old names. Notes
    /// already updated are left as they are, so this can be run again until nothing fails. A move
    /// that never happened is simply closed.
    pub fn fix_links(&self, id: i64) -> Result<Renamed> {
        let op = self
            .unfinished_renames()?
            .into_iter()
            .find(|op| op.id == id)
            .ok_or_else(|| Error::Invalid(format!("there is no unfinished move {id}")))?;
        let (from, to) = (op.from.as_str(), op.to.as_str());
        let done = |r: Rewritten, path: &str| {
            // Still unfinished while a note couldn't be rewritten or waits for review.
            if r.failed.is_empty() && r.proposed.is_empty() {
                self.hist().finish_rename(id)?;
            }
            Ok(Renamed {
                path: path.to_string(),
                updated_links_in: r.updated,
                failed_links_in: r.failed,
                proposed_links_in: r.proposed,
                review: None,
            })
        };
        // A move that didn't happen (it was refused, or Mosaic stopped before it) has nothing to
        // fix, and neither has one whose old name is a file again: its links point there now.
        // Older histories didn't record the move, so an old name still there means it didn't.
        let from_exists = self.vault.stat(from).is_ok();
        if from_exists && (!op.moved || path_key(from) != path_key(to)) {
            return done(Rewritten::default(), from);
        }
        let Ok(dest) = self.vault.stat(to) else {
            // Stopped before the move itself: nothing points at a new name.
            return done(Rewritten::default(), from);
        };
        let actor = self.actor();
        // Stopped between the move and its journal entry "moved": the history hasn't followed yet.
        if !op.moved {
            let _ = self
                .hist()
                .renamed(from, to, &self.source(), actor.as_deref());
            let _ = self.hist().moved_to(id, to);
        }
        let moved: Vec<String> = if dest.is_dir {
            self.vault
                .list(to, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect()
        } else {
            vec![to.to_string()]
        };
        let swap = |p: &str, a: &str, b: &str| -> String {
            if p == a {
                b.to_string()
            } else if let Some(rest) = p.strip_prefix(&format!("{a}/")) {
                format!("{b}/{rest}")
            } else {
                p.to_string()
            }
        };
        // The vault as it was before the move, rebuilt from how it is now.
        let now: Vec<String> = self
            .vault
            .list("", true)?
            .into_iter()
            .filter(|e| !e.is_dir)
            .map(|e| e.path)
            .collect();
        let aliases = self.index().aliases()?;
        let before: Vec<String> = now.iter().map(|p| swap(p, to, from)).collect();
        let aliases_before: Vec<(String, String)> = aliases
            .iter()
            .map(|(a, p)| (a.clone(), swap(p, to, from)))
            .collect();
        let old_set = FileSet::new(
            before.iter().map(String::as_str),
            aliases_before.iter().map(|(a, p)| (a.as_str(), p.as_str())),
        );
        let new_set = FileSet::new(
            now.iter().map(String::as_str),
            aliases.iter().map(|(a, p)| (a.as_str(), p.as_str())),
        );
        let moved_before: Vec<String> = moved.iter().map(|p| swap(p, to, from)).collect();
        let map_path = |p: &str| swap(p, from, to);
        // The app's own Fix links writes directly, as a rename does; anyone else (an agent, the
        // CLI) goes through the normal write path, so folder rules and review apply per note.
        let guarded = self.source() != Source::App;
        let rewritten = self.rewrite_sources(
            &old_set,
            &new_set,
            &op.sources,
            &moved_before,
            &map_path,
            &self.source(),
            actor.as_deref(),
            guarded,
        );
        // What else follows a move: each step is idempotent, so a finished part is not redone.
        self.forget_indexed(from);
        self.reindex(to);
        for p in &rewritten.updated {
            self.reindex(p);
        }
        self.after_move(from, to);
        done(rewritten, to)
    }

    #[allow(clippy::too_many_arguments)]
    fn rewrite_links(
        &self,
        old_set: &FileSet,
        new_set: &FileSet,
        old_src: &str,
        new_src: &str,
        src_moved: bool,
        moved: &HashMap<String, String>,
        map_path: &dyn Fn(&str) -> String,
        source: &Source,
        actor: Option<&str>,
        guarded: bool,
    ) -> Result<Rewrite> {
        // Guarded (an agent's `fix_links`): rewrite the note as the agent sees it, its pending
        // proposal included, so running it again updates that proposal instead of conflicting.
        let (text, hash, kind, pending) = if guarded {
            let Some((text, hash, pending)) = self.effective(new_src)? else {
                return Ok(Rewrite::Unchanged);
            };
            (
                text,
                hash,
                FileKind::of(std::path::Path::new(new_src)),
                pending,
            )
        } else {
            let file = match self.vault.read(new_src) {
                Ok(f) => f,
                Err(Error::NotFound(_)) | Err(Error::NotText(_)) => return Ok(Rewrite::Unchanged),
                Err(e) => return Err(e),
            };
            let Some(text) = file.content else {
                return Ok(Rewrite::Unchanged);
            };
            (text, file.hash, file.kind, None)
        };
        // Nothing left to rewrite, but a proposal with the rewrite still waits for the person.
        let unchanged = || match pending {
            Some(id) => Rewrite::Proposed(id),
            None => Rewrite::Unchanged,
        };
        let new_text = match kind {
            FileKind::Markdown => {
                let parsed = parse::parse(&text);
                let mut edits: Vec<((usize, usize), String)> = Vec::new();
                for l in &parsed.links {
                    let markdown = l.kind == LinkKind::Markdown;
                    let Some(target) = old_set.resolve(&l.target, Some(old_src), markdown) else {
                        continue;
                    };
                    let target_moved = moved.contains_key(&target);
                    let new_target = map_path(&target);
                    // In a moved note every link is checked: a relative Markdown link breaks even if
                    // its target stayed put, and a wiki link can resolve to another note of the same
                    // name in the new folder (the "still resolves" check below keeps the others).
                    // Elsewhere, a link to a note that stayed is rewritten only when the move turned
                    // it to another file: a moved file of the same name is now nearer.
                    if !target_moved
                        && !src_moved
                        && new_set
                            .resolve(&l.target, Some(new_src), markdown)
                            .as_deref()
                            == Some(new_target.as_str())
                    {
                        continue;
                    }
                    let (range, replacement) = if markdown {
                        (l.target_range, markdown_url_for(&new_target, new_src))
                    } else {
                        let current = new_set.resolve(&l.target, Some(new_src), false);
                        if current.as_deref() == Some(new_target.as_str()) {
                            continue; // still resolves: leave the user's text alone
                        }
                        let text = wiki_text_for(new_set, &new_target, Some(new_src));
                        if wiki_safe(&text) {
                            (l.target_range, text)
                        } else {
                            // `#`, `^`, `|` or brackets in the name can't be written in `[[...]]`.
                            (
                                l.link_range,
                                wiki_as_markdown(l, &text, &new_target, new_src),
                            )
                        }
                    };
                    edits.push((range, replacement));
                }
                if edits.is_empty() {
                    return Ok(unchanged());
                }
                let mut t = text.clone();
                edits.sort_by_key(|e| std::cmp::Reverse(e.0.0));
                for ((s, e), r) in edits {
                    t.replace_range(s..e, &r);
                }
                // A moved note's relative link can come out the same (its target moved with it).
                if t == text {
                    return Ok(unchanged());
                }
                t
            }
            FileKind::Canvas => {
                let mut t = text.clone();
                for (old, new) in moved {
                    let old_json = serde_json::to_string(old).unwrap_or_default();
                    let new_json = serde_json::to_string(new).unwrap_or_default();
                    let re = Regex::new(&format!(r#"("file"\s*:\s*){}"#, regex::escape(&old_json)))
                        .expect("valid regex");
                    t = re
                        .replace_all(&t, |c: &regex::Captures| format!("{}{}", &c[1], new_json))
                        .into_owned();
                }
                if t == text {
                    return Ok(unchanged());
                }
                t
            }
            _ => return Ok(unchanged()),
        };
        if guarded {
            // The normal write path: folder permissions, review and `--may-change` apply.
            let w = self.write(new_src, &new_text, Some(&hash))?;
            return Ok(match w.review {
                Some(id) => Rewrite::Proposed(id),
                None => Rewrite::Written,
            });
        }
        let _ = self.hist().keep_before(new_src, &text, &hash, source);
        self.vault.write(new_src, &new_text, Some(&hash))?;
        self.record_as(new_src, Action::Edited, source, actor);
        Ok(Rewrite::Written)
    }
}

/// A wiki link rewritten as a Markdown link to `new_target`, keeping its embed mark, alias, heading and block.
fn wiki_as_markdown(l: &parse::Link, text: &str, new_target: &str, new_src: &str) -> String {
    let label = l
        .alias
        .clone()
        .unwrap_or_else(|| text.rsplit('/').next().unwrap_or(text).to_string())
        .replace(['[', ']'], "");
    let mut url = markdown_url_for(new_target, new_src);
    if let Some(h) = &l.heading {
        url.push('#');
        url.push_str(&encode_url_text(h));
    } else if let Some(b) = &l.block {
        url.push_str("#%5E");
        url.push_str(&encode_url_text(b));
    }
    format!("{}[{label}]({url})", if l.embed { "!" } else { "" })
}

fn read_only(path: &str) -> Error {
    Error::Denied(format!(
        "{path} is read-only for agents (set by the person using Mosaic, in Settings › AI)"
    ))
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

mod vault_settings;

#[cfg(test)]
mod tests;
