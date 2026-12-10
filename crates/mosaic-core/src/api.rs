//! The workspace services every front end (Tauri app, CLI, MCP server) maps onto. They share one
//! context so the vault, permissions, history and index stay consistent across every operation.

use crate::error::{Error, Result};
use crate::history::{Action, History, Source, Version};
use crate::index::{Backlink, Index, LinkGraph, OutLink, SearchHit, SyncPlan, SyncStats, TagCount};
use crate::index_health::{Health, IndexHealth, IndexProblem, IndexStatus};
use crate::kind::FileKind;
use crate::links::{FileSet, encode_url_text, markdown_url_for, wiki_safe, wiki_text_for};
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
        adopt_moved_settings(vault.root());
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

/// Preferences and template defaults are kept in settings.json by vault folder: when the vault was
/// moved or renamed (its id remembers where it was), they are copied to the new folder once. A
/// failure leaves them as they were; the person can set them again in Settings.
fn adopt_moved_settings(root: &std::path::Path) {
    // No id, or a copy of a vault that is still at its old folder: a new vault, nothing to adopt.
    let Ok(Some(identity)) = crate::vault_id::peek(root) else {
        return;
    };
    let mut previous = crate::vault_id::migration_roots(root).unwrap_or_default();
    // Not identified at this folder yet: the folder it was last opened at isn't in the list.
    if let Some(from) = identity.moved_from {
        previous.retain(|p| p != &from);
        previous.push(from);
    }
    if previous.is_empty() {
        return;
    }
    let _ = Settings::try_update(|s| Ok(((), s.adopt_moved_vault(root, &previous))));
}

impl Context {
    pub fn vault_preferences(&self) -> Result<crate::preferences::VaultPreferences> {
        let raw = Settings::try_load()
            .map_err(|e| Error::io("settings.json", e))?
            .vault_preferences
            .get(self.vault.root())
            .cloned();
        let configured = raw.is_some();
        let mut preferences: crate::preferences::VaultPreferences = match raw {
            Some(raw) => serde_json::from_value(raw).map_err(|e| {
                Error::Invalid(format!("Repair vault preferences in Settings: {e}"))
            })?,
            None => Default::default(),
        };
        preferences.validate()?;
        preferences
            .other
            .entry("legacy_migrated".into())
            .or_insert(serde_json::Value::Bool(configured));
        Ok(preferences)
    }
}

impl Workspace {
    /// A partial update preserves both unrelated and unknown settings.
    pub fn set_vault_preferences(&self, patch: serde_json::Value) -> Result<()> {
        if self.source() != Source::App {
            return Err(Error::Denied(
                "Vault preferences are configured only in Settings".into(),
            ));
        }
        let patch = patch
            .as_object()
            .ok_or_else(|| Error::Invalid("Expected a preferences object".into()))?;
        let mut failure = None;
        Settings::update(|s| {
            match crate::preferences::VaultPreferences::patched(
                s.vault_preferences.get(self.vault.root()),
                patch,
            ) {
                Ok(value) => {
                    s.vault_preferences
                        .insert(self.vault.root().to_path_buf(), value);
                    true
                }
                Err(error) => {
                    failure = Some(error);
                    false
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        failure.map_or(Ok(()), Err)
    }

    /// Vault preferences as an agent sees them, with the revision `change_vault_preferences` takes,
    /// both from one read of settings.json. Folder colors of folders hidden from agents are left
    /// out.
    pub fn revised_vault_preferences(
        &self,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let raw = settings.vault_preferences.get(self.vault.root());
        self.revised_preferences(raw)
    }

    fn revised_preferences(
        &self,
        raw: Option<&serde_json::Value>,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        let mut preferences: crate::preferences::VaultPreferences = match raw {
            Some(raw) => serde_json::from_value(raw.clone()).map_err(|e| {
                Error::Invalid(format!("Repair vault preferences in Settings: {e}"))
            })?,
            None => Default::default(),
        };
        preferences.validate()?;
        preferences
            .other
            .entry("legacy_migrated".into())
            .or_insert(serde_json::Value::Bool(raw.is_some()));
        let mut hidden = Vec::new();
        let p = &mut preferences;
        for (key, path) in [
            ("agents_folder", &mut p.agents_folder),
            ("daily_folder", &mut p.daily_folder),
            ("daily_template", &mut p.daily_template),
            ("new_note_folder", &mut p.new_note_folder),
            ("attachment_folder", &mut p.attachment_folder),
            ("startup_note", &mut p.startup_note),
        ] {
            if !path.is_empty() && !self.agent_sees(path)? {
                path.clear();
                hidden.push(key.to_string());
            }
        }
        let mut colors = std::mem::take(&mut preferences.folder_colors);
        for folder in colors.keys().cloned().collect::<Vec<_>>() {
            if !self.agent_sees(&folder)? {
                colors.remove(&folder);
                if !hidden.iter().any(|h| h == "folder_colors") {
                    hidden.push("folder_colors".into());
                }
            }
        }
        preferences.folder_colors = colors;
        Ok(Revised {
            value: preferences,
            revision: settings_revision(raw),
            hidden,
        })
    }

    /// An agent's (or the CLI's) change to the vault preferences. Only `AGENT_PREFERENCES` may be
    /// set; `folder_colors` is merged per folder (`null` removes one). Refused without the
    /// `settings:` scope under `--may-change`, and a conflict when the preferences changed since
    /// `expected_revision` was read. Validated as in the app.
    pub fn change_vault_preferences(
        &self,
        patch: serde_json::Value,
        expected_revision: &str,
    ) -> Result<Revised<crate::preferences::VaultPreferences>> {
        self.check_app_write(AppScope::Settings)?;
        let patch = patch
            .as_object()
            .ok_or_else(|| Error::Invalid("Expected a preferences object".into()))?;
        if patch.is_empty() {
            return Err(Error::Invalid(
                "Name at least one preference to change".into(),
            ));
        }
        for (key, value) in patch {
            if !crate::preferences::AGENT_PREFERENCES.contains(&key.as_str()) {
                return Err(Error::Invalid(format!(
                    "`{key}` can't be changed by an agent; the person sets it in Settings. Agents may change: {}",
                    crate::preferences::AGENT_PREFERENCES.join(", ")
                )));
            }
            if key == "folder_colors" {
                let colors = value.as_object().ok_or_else(|| {
                    Error::Invalid(
                        "folder_colors maps folders to a color preset, or to null to remove one"
                            .into(),
                    )
                })?;
                for (folder, color) in colors {
                    if !(color.is_null() || color.is_string()) {
                        return Err(Error::Invalid(format!(
                            "Use a color preset or null for {folder}"
                        )));
                    }
                    self.check_agent_sees(folder)?;
                }
            } else if value.as_str() == Some("")
                && crate::preferences::DESTINATION_PREFERENCES.contains(&key.as_str())
            {
                self.check_destination(key, "")?;
            } else if let Some(path) = value.as_str()
                && crate::preferences::PATH_PREFERENCES.contains(&key.as_str())
                && !path.is_empty()
            {
                self.check_agent_sees(path)?;
                if crate::preferences::DESTINATION_PREFERENCES.contains(&key.as_str()) {
                    self.check_destination(key, path)?;
                }
            }
        }
        let mut outcome = None;
        Settings::try_update(|s| {
            let raw = s.vault_preferences.get(self.vault.root());
            let current = settings_revision(raw);
            if current != expected_revision {
                outcome = Some(Err(Error::Conflict {
                    path: "vault preferences".into(),
                    current_hash: current,
                }));
                return Ok(((), false));
            }
            let mut patch = patch.clone();
            if let Some(serde_json::Value::Object(changes)) = patch.get("folder_colors") {
                let mut colors = raw
                    .and_then(|r| r.get("folder_colors"))
                    .and_then(|c| c.as_object())
                    .cloned()
                    .unwrap_or_default();
                for (folder, color) in changes {
                    if color.is_null() {
                        colors.remove(folder);
                    } else {
                        colors.insert(folder.clone(), color.clone());
                    }
                }
                patch.insert("folder_colors".into(), serde_json::Value::Object(colors));
            }
            match crate::preferences::VaultPreferences::patched(raw, &patch) {
                Ok(value) => {
                    let revised = self.revised_preferences(Some(&value));
                    s.vault_preferences
                        .insert(self.vault.root().to_path_buf(), value);
                    let changed = revised.is_ok();
                    outcome = Some(revised);
                    Ok(((), changed))
                }
                Err(error) => {
                    outcome = Some(Err(error));
                    Ok(((), false))
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        outcome.expect("the update ran")
    }

    /// Whether the agent's folder rules let it see `path` (always, for the app). A path that can't
    /// be resolved counts as not visible; unreadable rules are an error.
    fn agent_sees(&self, path: &str) -> Result<bool> {
        match self.check_read(path) {
            Ok(()) => Ok(true),
            Err(Error::NotFound(_) | Error::InvalidPath(_)) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Refuses a setting that names a path hidden from the agent, as reading it would ("not
    /// found"). Invalid paths are left to the settings' own validation.
    /// A folder the person's own new notes or attachments go to must be one the caller could change
    /// directly: otherwise an agent could have the app write there for it, such as a workflow it
    /// wrote into the agents folder, a read-only folder, or one under review or outside its
    /// `--may-change` folders.
    fn check_destination(&self, key: &str, path: &str) -> Result<()> {
        let refused = || {
            Error::Denied(format!(
                "{key} can't be {path}: the person's new files would go where you can't change files directly"
            ))
        };
        // The vault's top level: only for a caller that may change it.
        if path.is_empty() {
            let blocked = self.source() != Source::App
                && (!self.change_allowed("")
                    || crate::settings::access_for(&self.rules()?, "").is_some());
            return if blocked { Err(refused()) } else { Ok(()) };
        }
        // A path that isn't valid is left for the preferences' own validation to refuse.
        let Ok(norm) = normalize(path) else {
            return Ok(());
        };
        self.check_write(&norm).map_err(|e| match e {
            Error::NotFound(_) | Error::InvalidPath(_) => e,
            _ => refused(),
        })?;
        if self.in_review(&norm) {
            return Err(refused());
        }
        Ok(())
    }

    fn check_agent_sees(&self, path: &str) -> Result<()> {
        match self.check_read(path) {
            Err(Error::InvalidPath(_)) | Ok(()) => Ok(()),
            Err(e) => Err(e),
        }
    }

    /// Template defaults as an agent sees them, with the revision `change_template_config` takes,
    /// both from one read of settings.json. Rules for folders or templates hidden from agents are
    /// left out (a change keeps them). Refused when the templates folder itself is hidden.
    pub fn revised_template_config(&self) -> Result<Revised<crate::templates::TemplateConfig>> {
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let raw = settings.templates.get(self.vault.root());
        let (mut config, revision) = (stored_template_config(raw)?, settings_revision(raw));
        self.check_templates_folder(&config)?;
        let mut visible = Vec::new();
        let mut hidden = Vec::new();
        for rule in config.rules {
            if !self.template_rule_hidden(&rule)? {
                visible.push(rule);
            } else if hidden.is_empty() {
                hidden.push("rules".to_string());
            }
        }
        config.rules = visible;
        Ok(Revised {
            value: config,
            revision,
            hidden,
        })
    }

    /// An agent's (or the CLI's) replacement of the template defaults: the templates folder and
    /// the per-folder rules. Rules hidden from the agent are kept. Refused without the `settings:`
    /// scope under `--may-change`, a conflict when the defaults changed since `expected_revision`
    /// was read, and validated as in the app.
    pub fn change_template_config(
        &self,
        config: crate::templates::TemplateConfig,
        expected_revision: &str,
    ) -> Result<Revised<crate::templates::TemplateConfig>> {
        self.check_app_write(AppScope::Settings)?;
        config.validate()?;
        self.check_agent_sees(&config.folder)?;
        for rule in &config.rules {
            self.check_agent_sees(&rule.folder)?;
            if let Some(template) = &rule.template {
                self.check_agent_sees(template)?;
            }
        }
        let mut outcome = None;
        Settings::try_update(|s| {
            let raw = s.templates.get(self.vault.root());
            let current = settings_revision(raw);
            if current != expected_revision {
                outcome = Some(Err(Error::Conflict {
                    path: "template defaults".into(),
                    current_hash: current,
                }));
                return Ok(((), false));
            }
            let merged = stored_template_config(raw).and_then(|stored| {
                self.check_templates_folder(&stored)?;
                let mut merged = config.clone();
                for rule in stored.rules {
                    if self.template_rule_hidden(&rule)? {
                        // A second rule for its folder would fail validation with an error about
                        // duplicates; say plainly that it's the person's, naming only the folder
                        // the agent gave.
                        let folder = rule.folder.to_lowercase();
                        if let Some(mine) =
                            config.rules.iter().find(|r| r.folder.to_lowercase() == folder)
                        {
                            return Err(Error::Denied(format!(
                                "{} already has a template default that's hidden from you, so only the person can change it (Settings › Templates)",
                                mine.folder
                            )));
                        }
                        // Their templates live in the templates folder: moving it would break
                        // rules the agent can't see or fix.
                        if !stored.folder.eq_ignore_ascii_case(&config.folder) {
                            return Err(Error::Denied(
                                "Some template defaults are for folders hidden from you, so only the person can move the templates folder (Settings › Templates)".into(),
                            ));
                        }
                        merged.rules.push(rule);
                    }
                }
                merged.validate()?;
                Ok(merged)
            });
            match merged.and_then(|m| {
                serde_json::to_value(&m)
                    .map_err(|e| Error::Invalid(e.to_string()))
                    .map(|v| (m, v))
            }) {
                Ok((m, value)) => {
                    let merged_hidden = m.rules.len() > config.rules.len();
                    let revision = settings_revision(Some(&value));
                    s.templates.insert(self.vault.root().to_path_buf(), value);
                    let hidden = if merged_hidden {
                        vec!["rules".to_string()]
                    } else {
                        Vec::new()
                    };
                    outcome = Some(Ok(Revised {
                        value: config.clone(),
                        revision,
                        hidden,
                    }));
                    Ok(((), true))
                }
                Err(error) => {
                    outcome = Some(Err(error));
                    Ok(((), false))
                }
            }
        })
        .map_err(|e| Error::io("settings.json", e))?;
        outcome.expect("the update ran")
    }

    /// Agents can't read or change template defaults kept in a folder hidden from them.
    fn check_templates_folder(&self, config: &crate::templates::TemplateConfig) -> Result<()> {
        if self.agent_sees(&config.folder)? {
            Ok(())
        } else {
            Err(Error::Denied(
                "Templates are kept in a folder hidden from agents, so their defaults are too"
                    .into(),
            ))
        }
    }

    pub(crate) fn template_rule_hidden(
        &self,
        rule: &crate::templates::TemplateRule,
    ) -> Result<bool> {
        Ok(!self.agent_sees(&rule.folder)?
            || match &rule.template {
                Some(t) => !self.agent_sees(t)?,
                None => false,
            })
    }

    /// The vault's folder rules (Settings › AI) as agents may read them: rules on or inside a
    /// hidden folder are left out and only counted, so the hidden folders' names don't leak.
    /// There is deliberately no agent path that changes them.
    pub fn agent_rules_view(&self) -> Result<AgentRulesView> {
        let rules = self.folder_rules()?;
        let visible: Vec<AgentRule> = rules
            .iter()
            .filter(|r| crate::settings::access_for(&rules, &r.path) != Some(Access::Hidden))
            .cloned()
            .collect();
        Ok(AgentRulesView {
            hidden_rules: rules.len() - visible.len(),
            rules: visible,
        })
    }

    pub fn template_config(&self) -> Result<crate::templates::TemplateConfig> {
        // Read strictly: unreadable settings must not quietly become "no template defaults".
        let settings = Settings::try_load().map_err(|e| Error::io("settings.json", e))?;
        let config: crate::templates::TemplateConfig = match settings
            .templates
            .get(self.vault.root())
        {
            Some(raw) => serde_json::from_value(raw.clone()).map_err(|_| {
                Error::Invalid("Invalid template settings; repair in Settings › Templates".into())
            })?,
            None => Default::default(),
        };
        config.validate()?;
        Ok(config)
    }

    pub fn set_template_config(&self, config: crate::templates::TemplateConfig) -> Result<()> {
        if self.source() != Source::App {
            return Err(Error::Denied(
                "Template defaults are configured only in Settings".into(),
            ));
        }
        config.validate()?;
        let value = serde_json::to_value(config).map_err(|e| Error::Invalid(e.to_string()))?;
        Settings::update(|s| {
            s.templates.insert(self.vault.root().to_path_buf(), value);
            true
        })
        .map_err(|e| Error::io("settings.json", e))
    }

    pub fn list_templates(&self, path: Option<&str>) -> Result<crate::templates::TemplateList> {
        let config = self.template_config()?;
        let default = match path {
            Some(p) => {
                let p = crate::templates::note_path(p)?;
                self.check_read(&p)?;
                crate::templates::visible_default(self, &config, &p)?
            }
            None => Default::default(),
        };
        let mut templates: Vec<_> = self
            .files
            .list("", true)?
            .into_iter()
            .filter(|e| {
                !e.is_dir
                    && e.path.to_lowercase().ends_with(".md")
                    && crate::templates::within(&e.path, &config.folder)
            })
            .map(|e| crate::templates::TemplateEntry {
                path: e.path,
                name: e.name,
            })
            .collect();
        templates.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(crate::templates::TemplateList { templates, default })
    }

    pub fn render_template(
        &self,
        request: &crate::templates::TemplateRequest,
    ) -> Result<crate::templates::TemplatePreview> {
        self.check_read(&request.path)?;
        crate::templates::render(self, &self.template_config()?, request)
    }

    pub fn create_note(
        &self,
        request: &crate::templates::TemplateRequest,
    ) -> Result<crate::templates::CreatedNote> {
        self.check_write(&request.path)?;
        let preview = self.render_template(request)?;
        let written = self.files.create(&preview.path, &preview.content)?;
        Ok(crate::templates::CreatedNote {
            written,
            template: preview.template,
            rule_folder: preview.rule_folder,
        })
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
        let rules = self.rules()?;
        let mut list = self.hist().activity(limit)?;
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

    /// The notes whose links a move of `moved` rewrites: their backlinks, and the moved notes.
    fn link_sources(&self, moved: &[String]) -> Result<BTreeSet<String>> {
        let index = self.index();
        let mut sources = BTreeSet::new();
        for p in moved {
            for b in index.backlinks(p)? {
                sources.insert(b.source);
            }
            if p.to_lowercase().ends_with(".md") {
                sources.insert(p.clone());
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
        self.check_link_sources(from, &self.link_sources(&self.files_moved_by(from)?)?)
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
        let map_path = |p: &str| -> String {
            if p == from {
                to_n.to_string()
            } else if let Some(rest) = p.strip_prefix(&format!("{from}/")) {
                format!("{to_n}/{rest}")
            } else {
                p.to_string()
            }
        };

        // Gather what needs rewriting before anything moves.
        let (old_set, sources, all_paths, aliases) = if update_links {
            let sources = self.link_sources(&moved)?;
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
                    // In a moved note every link is checked: a relative Markdown link breaks even if
                    // its target stayed put, and a wiki link can resolve to another note of the same
                    // name in the new folder (the "still resolves" check below keeps the others).
                    if !target_moved && !src_moved {
                        continue;
                    }
                    let new_target = map_path(&target);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::tests::fixture;
    use std::time::Duration;

    fn ws() -> (tempfile::TempDir, Workspace) {
        let (d, v) = fixture();
        let w = Workspace::new(v, Index::in_memory().unwrap());
        w.sync(|_, _| {}).unwrap();
        (d, w)
    }

    fn text(w: &Workspace, p: &str) -> String {
        w.files.read(p).unwrap().content.unwrap()
    }

    #[test]
    fn the_app_heartbeat_tells_other_processes_the_index_is_current() {
        let (d, v) = fixture();
        let db = d.path().join(".cache/index.db");
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        let w = Workspace::new(v, Index::open_at(&db).unwrap());
        let other = Index::open_at(&db).unwrap();
        // Not before the first full sync: the index may still be incomplete.
        w.heartbeat();
        assert!(!other.watched_within(Duration::from_secs(5)));
        w.sync(|_, _| {}).unwrap();
        w.heartbeat();
        assert!(other.watched_within(Duration::from_secs(5)));
        assert!(!other.watched_within(Duration::ZERO));
        // An in-memory index has no heartbeat to share.
        assert!(
            !Index::in_memory()
                .unwrap()
                .watched_within(Duration::from_secs(5))
        );
    }

    #[test]
    fn a_history_that_cant_open_is_reported_not_silently_lost() {
        let (d, _) = fixture();
        std::fs::create_dir_all(d.path().join(".mosaic")).unwrap();
        std::fs::write(d.path().join(".mosaic/vault.json"), "{ half").unwrap();
        let w = Workspace::open(d.path()).unwrap();
        let warning = w.history_warning().expect("a warning");
        assert!(warning.contains("vault.json"), "{warning}");
        // Notes still work, with history for this session only.
        w.files.write("Ideas.md", "changed", None).unwrap();
        assert!(!w.files.history("Ideas.md", 5).unwrap().is_empty());
        assert_eq!(
            std::fs::read_to_string(d.path().join(".mosaic/vault.json")).unwrap(),
            "{ half"
        );
    }

    #[test]
    fn an_agent_cant_change_files_while_the_history_cant_open_and_retries_it() {
        let (d, _) = fixture();
        // A folder where the history database should be: it can't be opened, and isn't damage.
        let id = crate::vault_id::identify(&std::fs::canonicalize(d.path()).unwrap())
            .unwrap()
            .id;
        let db = crate::settings::app_support_dir()
            .unwrap()
            .join("vaults")
            .join(id)
            .join("history.db");
        std::fs::create_dir_all(&db).unwrap();
        let w = Workspace::open(d.path())
            .unwrap()
            .with_source(Source::Agent);
        let before = text(&w, "Ideas.md");
        let err = w.files.write("Ideas.md", "changed", None).unwrap_err();
        assert!(err.to_string().contains("undo history"), "{err}");
        assert!(w.files.append("Ideas.md", "more").is_err());
        assert!(w.files.create("New.md", "x").is_err());
        assert_eq!(text(&w, "Ideas.md"), before);
        // Once the history opens again, writes go through and are kept on disk.
        std::fs::remove_dir(&db).unwrap();
        w.history.lock().unwrap().retry_at = None;
        w.files.write("Ideas.md", "changed", None).unwrap();
        assert!(w.history_warning().is_none());
        assert_eq!(w.files.activity(5).unwrap()[0].path, "Ideas.md");
    }

    #[test]
    fn cancelled_sync_stops_between_batches_and_can_resume() {
        let (d, v) = fixture();
        for i in 0..600 {
            std::fs::write(
                d.path().join(format!("cancel{i}.md")),
                format!("# Cancel{i}"),
            )
            .unwrap();
        }
        let w = Workspace::new(v, Index::in_memory().unwrap());
        let calls = std::cell::Cell::new(0);
        let result = w
            .sync_cancellable(|_, _| calls.set(calls.get() + 1), || calls.get() == 0)
            .unwrap();
        assert!(result.is_none());
        assert_eq!(calls.get(), 1);
        let synced = |w: &Workspace| w.health.lock().unwrap().synced_token.is_some();
        assert!(!synced(&w));
        assert_ne!(w.index_health().status, IndexStatus::Healthy);
        w.sync(|_, _| {}).unwrap();
        assert!(synced(&w));
        assert_eq!(w.index_health().status, IndexStatus::Healthy);
        assert_eq!(w.search("Cancel599", 5).unwrap()[0].path, "cancel599.md");
    }

    #[test]
    fn sync_lets_writes_in_between_batches() {
        let (d, v) = fixture();
        for i in 0..600 {
            std::fs::write(d.path().join(format!("n{i}.md")), format!("# N{i}\n")).unwrap();
        }
        let w = Workspace::new(v, Index::in_memory().unwrap());
        let mut calls = 0;
        let stats = w
            .sync(|done, total| {
                calls += 1;
                assert!(done <= total);
                // Between batches the index is free, so an autosave doesn't wait for the whole walk.
                assert!(w.index.try_lock().is_ok(), "index locked during progress");
            })
            .unwrap();
        assert!(calls >= 3, "{calls} progress calls");
        assert!(stats.indexed >= 600);
        assert_eq!(w.search("N599", 5).unwrap()[0].path, "n599.md");
        // Files that disappear while it runs aren't indexed as ghosts.
        std::fs::write(d.path().join("gone.md"), "x").unwrap();
        let again = w
            .sync(|_, _| std::fs::remove_file(d.path().join("gone.md")).unwrap_or(()))
            .unwrap();
        assert_eq!(again.unchanged, stats.indexed);
        assert!(
            w.search("x", 5)
                .unwrap()
                .iter()
                .all(|h| h.path != "gone.md")
        );
    }

    #[test]
    fn board_states_preserve_tasks_and_reject_stale_cards() {
        let (_d, w) = ws();
        w.files.create("Board.md", "# Board\r\n1. [ ] Ship [[Plan]] 📅 2026-10-10 ^ship\r\n\t- [ ] Review #urgent  \r\n- [>] Moved\r\n```\n- [ ] Fake\n```\n").unwrap();
        w.files
            .set_task_workflow(
                "Board.md",
                2,
                "Ship [[Plan]] 📅 2026-10-10 ^ship",
                "new",
                "in-progress",
            )
            .unwrap();
        assert!(text(&w, "Board.md").contains(
            "1. [ ] Ship [[Plan]] 📅 2026-10-10 <!-- mosaic:state=in-progress --> ^ship\r\n"
        ));
        assert!(matches!(
            w.files.set_task_workflow(
                "Board.md",
                2,
                "Ship [[Plan]] 📅 2026-10-10 ^ship",
                "new",
                "blocked"
            ),
            Err(Error::Conflict { .. })
        ));
        w.files
            .set_task_workflow("Board.md", 3, "Review #urgent", "new", "done")
            .unwrap();
        assert!(text(&w, "Board.md").contains("\t- [x] Review #urgent  \r\n"));
        let result = w.query("task:all workflow=done").unwrap();
        assert_eq!(result.rows.len(), 1);
        let task = result.rows[0].task.as_ref().unwrap();
        assert_eq!(task.text, "Review #urgent");
        assert_eq!(task.parent, Some(2));
        w.files
            .set_task("Board.md", 3, "Review #urgent", false)
            .unwrap();
        assert!(text(&w, "Board.md").contains("\t- [ ] Review #urgent  \r\n"));
        assert!(
            w.files
                .set_task_workflow("Board.md", 4, "Moved", "new", "blocked")
                .is_err()
        );
        assert!(
            w.files
                .set_task_workflow("Board.md", 6, "Fake", "new", "blocked")
                .is_err()
        );
        assert!(
            w.files
                .set_task_workflow("Board.md", 2, "Changed label", "in-progress", "done")
                .is_err()
        );
        assert!(
            w.files
                .set_task_workflow(
                    "Board.md",
                    2,
                    "Ship [[Plan]] 📅 2026-10-10 ^ship",
                    "in-progress",
                    "unknown"
                )
                .is_err()
        );
        w.files
            .set_task_workflow(
                "Board.md",
                2,
                "Ship [[Plan]] 📅 2026-10-10 ^ship",
                "in-progress",
                "new",
            )
            .unwrap();
        assert!(!text(&w, "Board.md").contains("mosaic:state="));
    }

    #[test]
    fn ticking_a_task_from_a_query() {
        let (d, w) = ws();
        w.files
            .create("Day.md", "# Day\r\n- [ ] Write\r\n    - [ ] Sub\r\n")
            .unwrap();
        w.files.set_task("Day.md", 3, "Sub", true).unwrap();
        assert_eq!(
            std::fs::read_to_string(d.path().join("Day.md")).unwrap(),
            "# Day\r\n- [ ] Write\r\n    - [x] Sub\r\n"
        );
        w.files.set_task("Day.md", 3, "Sub", false).unwrap();
        // The line moved or holds another task: refused, nothing written.
        assert!(matches!(
            w.files.set_task("Day.md", 2, "Sub", true),
            Err(Error::Conflict { .. })
        ));
        assert!(matches!(
            w.files.set_task("Day.md", 9, "Sub", true),
            Err(Error::Conflict { .. })
        ));
        assert!(
            std::fs::read_to_string(d.path().join("Day.md"))
                .unwrap()
                .contains("- [ ] Sub")
        );
    }

    #[test]
    fn writes_are_indexed_immediately() {
        let (_d, w) = ws();
        w.files
            .create("New.md", "Links to [[Ideas]] about #zebra")
            .unwrap();
        assert_eq!(w.search("zebra", 5).unwrap()[0].path, "New.md");
        assert!(
            w.links
                .backlinks("Ideas.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "New.md")
        );
        w.files.patch("New.md", "zebra", "okapi", None).unwrap();
        assert!(w.search("zebra", 5).unwrap().is_empty());
    }

    #[test]
    fn import_never_overwrites_and_numbers_like_finder() {
        let (_d, w) = ws();
        let png = [0x89, b'P', b'N', b'G', 0];
        assert_eq!(w.files.import("img/a.png", &png).unwrap().path, "img/a.png");
        assert_eq!(
            w.files.import("img/a.png", &png).unwrap().path,
            "img/a 1.png"
        );
        assert_eq!(
            w.files.import("img/a.png", &png).unwrap().path,
            "img/a 2.png"
        );
        assert_eq!(w.files.import("Ideas.md", b"x").unwrap().path, "Ideas 1.md");
        assert_eq!(
            w.files.import("v1.0/README", b"x").unwrap().path,
            "v1.0/README"
        );
        assert_eq!(
            w.files.import("v1.0/README", b"x").unwrap().path,
            "v1.0/README 1"
        );
        assert_eq!(
            w.files.import(".env", b"x").unwrap_err().code(),
            "invalid_path"
        );
    }

    #[test]
    fn importing_under_a_file_fails_instead_of_numbering_forever() {
        let (d, w) = empty_ws();
        w.files.write("Ideas.md", "x", None).unwrap();
        std::os::unix::fs::symlink("gone", d.path().join("Dangling")).unwrap();
        for path in [
            "Ideas.md/pic.png",
            "Ideas.md/sub/pic.png",
            "Dangling/pic.png",
        ] {
            assert!(
                matches!(w.files.import(path, b"png"), Err(Error::InvalidPath(_))),
                "{path}"
            );
        }
        assert!(!d.path().join("Ideas 1.md").exists());
    }

    #[test]
    fn renaming_a_note_updates_links_everywhere() {
        let (_d, w) = ws();
        let r = w
            .files
            .rename("Ideas.md", "Thoughts/Brainstorm.md", true)
            .unwrap();
        assert_eq!(r.path, "Thoughts/Brainstorm.md");
        let home = text(&w, "Home.md");
        assert!(
            home.contains("[[Brainstorm]] and [[Brainstorm#Later]]"),
            "{home}"
        );
        let plan = text(&w, "Projects/Mosaic/Plan.md");
        assert!(plan.contains("[[Brainstorm^later-block]]"), "{plan}");
        assert!(
            plan.contains("[Ideas](../../Thoughts/Brainstorm.md)"),
            "{plan}"
        );
        let canvas = text(&w, "Board.canvas");
        assert!(
            canvas.contains("\"file\":\"Thoughts/Brainstorm.md\""),
            "{canvas}"
        );
        assert!(r.updated_links_in.contains(&"Home.md".to_string()));
        assert!(
            w.links
                .backlinks("Thoughts/Brainstorm.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "Home.md")
        );
    }

    fn empty_ws() -> (tempfile::TempDir, Workspace) {
        let d = tempfile::tempdir().unwrap();
        let w = Workspace::new(Vault::open(d.path()).unwrap(), Index::in_memory().unwrap());
        (d, w)
    }

    fn hits(w: &Workspace, query: &str) -> Vec<String> {
        let mut paths: Vec<String> = w
            .search(query, 20)
            .unwrap()
            .into_iter()
            .map(|h| h.path)
            .collect();
        paths.sort();
        paths
    }

    #[test]
    fn a_case_only_rename_leaves_each_note_indexed_once() {
        let (d, w) = empty_ws();
        if !crate::vault::tests::ignores_case(d.path()) {
            return;
        }
        w.files.write("plan.md", "zebra\n", None).unwrap();
        w.files
            .write("daily/2026-10-01.md", "zebra\n", None)
            .unwrap();
        w.files.rename("plan.md", "Plan.md", true).unwrap();
        w.files.rename("daily", "Daily", true).unwrap();
        let mut listed: Vec<String> = std::fs::read_dir(d.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .filter(|n| !n.starts_with('.'))
            .collect();
        listed.sort();
        assert_eq!(
            listed,
            ["Daily", "Plan.md"],
            "the case-only renames should change the names on disk"
        );
        let expected = ["Daily/2026-10-01.md", "Plan.md"];
        assert_eq!(
            hits(&w, "zebra"),
            expected,
            "after a case-only rename each note should be indexed once, under its new spelling"
        );
        // A watcher event for the old spelling doesn't bring it back either.
        w.refresh("plan.md").unwrap();
        w.refresh("daily").unwrap();
        assert_eq!(
            hits(&w, "zebra"),
            expected,
            "a refresh of the old spelling should not index it again"
        );
    }

    #[test]
    fn another_spelling_of_a_path_acts_on_the_file_as_listed() {
        let (d, w) = empty_ws();
        if !crate::vault::tests::ignores_case(d.path()) {
            return;
        }
        w.files.write("Notes/Plan.md", "zebra\n", None).unwrap();
        w.files.write("Other.md", "See [[Plan]].\n", None).unwrap();
        // A write by another spelling is indexed and kept in history under the listed one.
        w.files.write("notes/plan.md", "zebra 2\n", None).unwrap();
        assert_eq!(
            hits(&w, "zebra"),
            ["Notes/Plan.md"],
            "a write by another spelling should be indexed under the listed one"
        );
        assert_eq!(
            w.files.history("Notes/Plan.md", 10).unwrap().len(),
            2,
            "a write by another spelling should be kept in the listed path's history"
        );
        let r = w
            .files
            .rename("notes/plan.md", "notes/Roadmap.md", true)
            .unwrap();
        assert_eq!(
            r.path, "Notes/Roadmap.md",
            "the destination folder as listed"
        );
        assert_eq!(
            r.updated_links_in,
            ["Other.md"],
            "links to a note renamed by another spelling should be rewritten"
        );
        assert_eq!(text(&w, "Other.md"), "See [[Roadmap]].\n");
        assert_eq!(
            hits(&w, "zebra"),
            ["Notes/Roadmap.md"],
            "no row should stay under the old or the typed spelling"
        );
    }

    #[test]
    fn a_name_with_spaces_at_its_ends_is_its_own_file() {
        let (d, w) = empty_ws();
        std::fs::create_dir(d.path().join(" Inbox")).unwrap();
        std::fs::write(d.path().join(" Inbox/x.md"), "spaced").unwrap();
        w.files.write("Inbox/x.md", "plain", None).unwrap();
        assert_eq!(text(&w, " Inbox/x.md"), "spaced");
        w.files.write(" Inbox/x.md", "edited", None).unwrap();
        assert_eq!(disk(&d, " Inbox/x.md"), "edited");
        assert_eq!(disk(&d, "Inbox/x.md"), "plain");
        // New names can't start or end with a space.
        for bad in [" new.md", "Inbox/new.md ", "new /x.md"] {
            assert!(matches!(
                w.files.create(bad, "x"),
                Err(Error::InvalidPath(_))
            ));
        }
        assert!(matches!(
            w.files.rename("Inbox/x.md", "Inbox/y.md ", false),
            Err(Error::InvalidPath(_))
        ));
        w.files.rename(" Inbox/x.md", " Inbox/z.md", false).unwrap();
        assert_eq!(disk(&d, " Inbox/z.md"), "edited");
    }

    #[test]
    fn an_unreadable_folder_keeps_its_index_and_the_rest_is_synced() {
        let (d, w) = empty_ws();
        w.files.write("x/a.md", "zebra\n", None).unwrap();
        w.sync(|_, _| {}).unwrap();
        // `x` can't be read any more (a link to itself fails like a folder without permission).
        std::fs::rename(d.path().join("x"), d.path().join("y")).unwrap();
        std::os::unix::fs::symlink("x", d.path().join("x")).unwrap();
        std::fs::write(d.path().join("new.md"), "zebra\n").unwrap();
        let stats = w.sync(|_, _| {}).unwrap();
        assert_eq!(stats.unreadable, 1);
        assert_eq!(w.index_health().unreadable, 1);
        assert_eq!(hits(&w, "zebra"), ["new.md", "x/a.md", "y/a.md"]);
    }

    #[test]
    fn an_unreadable_note_doesnt_stop_the_scan_and_is_tried_again() {
        use std::os::unix::fs::PermissionsExt;
        let (d, w) = empty_ws();
        let locked = d.path().join("a-locked.md");
        std::fs::write(&locked, "secret zebra\n").unwrap();
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
        if std::fs::read(&locked).is_ok() {
            return; // root reads it anyway
        }
        std::fs::write(d.path().join("b.md"), "zebra\n").unwrap();
        let stats = w.sync(|_, _| {}).unwrap();
        assert_eq!(stats.unreadable, 1);
        assert_eq!(hits(&w, "zebra"), ["b.md"]);
        assert!(w.index().file_set().unwrap().contains("a-locked.md"));
        std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o644)).unwrap();
        let stats = w.sync(|_, _| {}).unwrap();
        assert_eq!((stats.indexed, stats.unreadable), (1, 0));
        assert_eq!(hits(&w, "zebra"), ["a-locked.md", "b.md"]);
    }

    #[test]
    fn removing_a_folder_keeps_the_index_of_one_spelled_differently() {
        let (d, w) = empty_ws();
        if crate::vault::tests::ignores_case(d.path()) {
            return;
        }
        w.files.write("daily/a.md", "zebra\n", None).unwrap();
        w.files.write("Daily/b.md", "zebra\n", None).unwrap();
        std::fs::remove_dir_all(d.path().join("daily")).unwrap();
        w.refresh("daily").unwrap();
        assert_eq!(hits(&w, "zebra"), ["Daily/b.md"]);
    }

    #[test]
    fn moving_a_note_keeps_its_wiki_links_on_the_notes_they_meant() {
        let (_d, w) = empty_ws();
        for (p, c) in [
            ("ProjA/notes.md", "See [[README]] and [[Shared]].\n"),
            ("ProjA/README.md", "A"),
            ("ProjB/README.md", "B"),
            ("Shared.md", "S"),
        ] {
            w.files.write(p, c, None).unwrap();
        }
        let r = w
            .files
            .rename("ProjA/notes.md", "ProjB/notes.md", true)
            .unwrap();
        // `[[README]]` would now find ProjB's README, the one in its new folder.
        assert_eq!(
            text(&w, "ProjB/notes.md"),
            "See [[ProjA/README]] and [[Shared]].\n"
        );
        assert_eq!(r.updated_links_in, ["ProjB/notes.md"]);
    }

    #[test]
    fn saved_searches_with_slashes_or_dots_can_be_removed() {
        let (_d, w) = empty_ws();
        let saved = [
            "search:https://example.com/x",
            "search:Projects/",
            "search:foo/.bar",
            "search:../x",
            "query:path:Daily/",
        ];
        for b in saved {
            w.files.add_bookmark(b).unwrap();
        }
        for b in saved {
            w.files
                .remove_bookmark(b)
                .unwrap_or_else(|e| panic!("{b}: {e}"));
        }
        assert!(w.files.bookmarks().is_empty());
    }

    #[test]
    fn moving_a_note_fixes_its_own_relative_markdown_links() {
        let (_d, w) = ws();
        w.files
            .rename("Projects/Mosaic/Plan.md", "Plan.md", true)
            .unwrap();
        let plan = text(&w, "Plan.md");
        assert!(plan.contains("[Ideas](Ideas.md)"), "{plan}");
        // Home linked with the full path; it now resolves by name.
        assert!(text(&w, "Home.md").contains("[[Plan|the plan]]"));
    }

    #[test]
    fn renaming_a_folder_updates_links_into_it() {
        let (_d, w) = ws();
        w.files.rename("Projects", "Work", true).unwrap();
        // Only one "Plan" exists, so the shortest form is used (Obsidian's default).
        assert!(text(&w, "Home.md").contains("[[Plan|the plan]]"));
        assert!(
            w.links
                .backlinks("Work/Mosaic/Plan.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "Home.md")
        );
        assert!(
            w.links
                .backlinks("Ideas.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "Work/Mosaic/Plan.md")
        );
    }

    #[test]
    fn unrelated_files_and_frontmatter_are_untouched() {
        let (_d, w) = ws();
        let before = text(&w, "Daily/2026-09-30.md");
        w.files.rename("Ideas.md", "Ideas2.md", true).unwrap();
        assert_eq!(text(&w, "Daily/2026-09-30.md"), before);
        assert!(text(&w, "Home.md").starts_with(
            "---\naliases: [Start, Index]\ntags: [hub]\ncustom_key: keep me exactly\n---"
        ));
    }

    #[test]
    fn outline_summarises_a_note() {
        let (_d, w) = ws();
        let o = w.links.outline("Home.md").unwrap();
        assert_eq!(o.title, "Home");
        assert_eq!(o.aliases, vec!["Start", "Index"]);
        assert!(
            o.links
                .iter()
                .any(|l| l.resolved.as_deref() == Some("Ideas.md"))
        );
        assert!(o.backlinks.iter().any(|b| b.source == "Ideas.md"));
    }

    #[test]
    fn renaming_a_folder_updates_file_cards_of_a_canvas_inside_it() {
        let (_d, w) = ws();
        w.files.create("Test/Plan.md", "# Plan").unwrap();
        let canvas = r#"{"nodes":[{"id":"a","type":"file","file":"Test/Plan.md","x":0,"y":0,"width":10,"height":10}],"edges":[]}"#;
        w.files.create("Test/Map.canvas", canvas).unwrap();
        let r = w.files.rename("Test", "Documentation", true).unwrap();
        assert!(
            r.updated_links_in
                .contains(&"Documentation/Map.canvas".to_string()),
            "{r:?}"
        );
        assert!(text(&w, "Documentation/Map.canvas").contains(r#""file":"Documentation/Plan.md""#));
    }

    fn agent_ws() -> (tempfile::TempDir, Workspace) {
        let (d, v) = fixture();
        let w = Workspace::new(v, Index::in_memory().unwrap()).with_source(Source::Agent);
        w.set_actor("claude-code");
        w.sync(|_, _| {}).unwrap();
        (d, w)
    }

    #[test]
    fn agent_edits_are_logged_and_undone() {
        let (_d, w) = agent_ws();
        let before = text(&w, "Ideas.md");
        w.files
            .patch("Ideas.md", "Ideas", "Thoughts", None)
            .unwrap();
        let act = w.files.activity(10).unwrap();
        assert_eq!(
            (
                act[0].path.as_str(),
                act[0].action.as_str(),
                act[0].actor.as_deref()
            ),
            ("Ideas.md", "edited", Some("claude-code"))
        );
        // The version before the agent's edit is kept.
        let hist = w.files.history("Ideas.md", 10).unwrap();
        assert_eq!(
            hist.iter().map(|v| v.action.as_str()).collect::<Vec<_>>(),
            ["edited", "before"]
        );
        w.files.undo(act[0].id).unwrap();
        assert_eq!(text(&w, "Ideas.md"), before);
    }

    #[test]
    fn undo_after_replacing_a_note_by_moving_another_onto_its_name_restores_the_moved_notes_text() {
        let (_d, w) = agent_ws();
        w.files.create("PlanV2.md", "v2 original\n").unwrap();
        w.files.create("Plan.md", "old plan\n").unwrap();
        w.files.write("Plan.md", "old plan edited\n", None).unwrap();
        w.files.write("PlanV2.md", "v2 edited\n", None).unwrap();
        let edit = w.files.activity(1).unwrap()[0].id;
        w.files.delete("Plan.md").unwrap();
        w.files.rename("PlanV2.md", "Plan.md", true).unwrap();
        w.files.undo(edit).unwrap();
        assert_eq!(text(&w, "Plan.md"), "v2 original\n");
    }

    #[test]
    #[cfg(unix)]
    fn history_bookkeeping_never_reads_media_or_oversized_text() {
        let (d, w) = ws();
        // Named pipes stand in for a huge video and a huge note: reading either would block, so
        // the bookkeeping must decide from the name and size alone.
        for name in ["clip.mp4", "Folder/movie.mov"] {
            let p = d.path().join(name);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            let c = std::ffi::CString::new(p.to_str().unwrap()).unwrap();
            // SAFETY: a valid NUL-terminated path.
            assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
        }
        let big = "x".repeat(crate::history::MAX_BYTES + 1);
        std::fs::write(d.path().join("Big.md"), &big).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let w = std::sync::Arc::new(w);
        let w2 = w.clone();
        std::thread::spawn(move || {
            w2.refresh("clip.mp4").unwrap();
            w2.refresh("Big.md").unwrap();
            assert!(w2.keep_before("clip.mp4"));
            assert!(w2.history_text_of("Big.md").is_none());
            tx.send(()).unwrap();
        });
        rx.recv_timeout(std::time::Duration::from_secs(30))
            .expect("history bookkeeping read a media file");
        assert!(w.files.history("clip.mp4", 5).unwrap().is_empty());
        assert!(w.files.history("Big.md", 5).unwrap().is_empty());
        // The note itself still reads in full for editing.
        assert_eq!(w.text_of("Big.md").unwrap().0.len(), big.len());
    }

    #[test]
    fn undo_refuses_when_the_file_changed_since() {
        let (_d, w) = agent_ws();
        w.files.append("Ideas.md", "agent line").unwrap();
        let id = w.files.activity(1).unwrap()[0].id;
        w.files.append("Ideas.md", "human line").unwrap();
        assert!(matches!(w.files.undo(id), Err(Error::Conflict { .. })));
    }

    #[test]
    fn undo_reverses_create_delete_and_rename() {
        let (_d, w) = agent_ws();
        w.files.create("New.md", "hello").unwrap();
        let created = w.files.activity(1).unwrap()[0].id;
        w.files.undo(created).unwrap();
        assert!(w.files.read("New.md").is_err());

        let home = text(&w, "Home.md");
        w.files.delete("Home.md").unwrap();
        let deleted = w.files.activity(1).unwrap()[0].id;
        w.files.undo(deleted).unwrap();
        assert_eq!(text(&w, "Home.md"), home);

        w.files
            .rename("Ideas.md", "Archive/Ideas.md", true)
            .unwrap();
        let moved = w
            .files
            .activity(10)
            .unwrap()
            .into_iter()
            .find(|v| v.action == "renamed")
            .unwrap()
            .id;
        w.files.undo(moved).unwrap();
        assert!(w.files.read("Ideas.md").is_ok());
        assert!(w.files.read("Archive/Ideas.md").is_err());
    }

    #[test]
    fn external_changes_are_kept_and_restorable() {
        let (d, w) = ws();
        std::fs::write(d.path().join("Ideas.md"), "changed in another editor").unwrap();
        w.refresh("Ideas.md").unwrap();
        let hist = w.files.history("Ideas.md", 10).unwrap();
        assert_eq!(
            (hist[0].source.as_str(), hist[0].action.as_str()),
            ("external", "before")
        );
        w.files.write("Ideas.md", "mine", None).unwrap();
        // Another file's version can't be restored over this one.
        w.files.create("Other.md", "other").unwrap();
        assert!(matches!(
            w.files.restore("Other.md", hist[0].id, None),
            Err(Error::NotFound(_))
        ));
        assert_eq!(text(&w, "Other.md"), "other");
        w.files.restore("Ideas.md", hist[0].id, None).unwrap();
        assert_eq!(text(&w, "Ideas.md"), "changed in another editor");
        assert_eq!(
            w.files.history("Ideas.md", 1).unwrap()[0].action,
            "restored"
        );
    }

    #[test]
    fn search_does_not_wait_for_a_long_sync() {
        let (d, v) = fixture();
        let w =
            std::sync::Arc::new(Workspace::with_index_file(v, &d.path().join(".idx.db")).unwrap());
        w.sync(|_, _| {}).unwrap();
        // Hold the writer, as a long sync does, and search from another thread.
        let writer = w.index();
        let (tx, rx) = std::sync::mpsc::channel();
        let w2 = w.clone();
        std::thread::spawn(move || tx.send(w2.search("ideas", 5).map(|h| h.len())).unwrap());
        let found = rx
            .recv_timeout(std::time::Duration::from_secs(3))
            .expect("search waited for the writer");
        assert!(found.unwrap() > 0);
        drop(writer);
        // The reader sees the writer's later changes.
        w.files.create("Zebra.md", "zebra stripes").unwrap();
        assert_eq!(w.search("zebra", 5).unwrap()[0].path, "Zebra.md");
        assert!(
            w.links
                .backlinks("Ideas.md")
                .unwrap()
                .iter()
                .all(|b| !b.source.is_empty())
        );
    }

    #[test]
    fn alias_links_stay_when_their_note_moves() {
        let (_d, w) = ws();
        w.files
            .create("Note.md", "---\naliases: [Start]\n---\n# Note")
            .unwrap();
        w.files
            .create("Other.md", "See [[Start]] and [[Note]]")
            .unwrap();
        w.files.rename("Note.md", "Archive/Note.md", true).unwrap();
        let other = text(&w, "Other.md");
        assert!(other.contains("[[Start]]"), "alias link kept: {other}");
    }

    #[test]
    fn renaming_to_a_name_with_link_syntax_keeps_every_link_working() {
        let (_d, w) = ws();
        w.files.create("Old.md", "x").unwrap();
        w.files
            .create(
                "src.md",
                "see [[Old]] and ![[Old#Sec|shown]]\n[md](Old.md)\n",
            )
            .unwrap();
        w.files.rename("Old.md", "Notes (v2) #1.md", true).unwrap();
        let src = text(&w, "src.md");
        assert!(
            src.contains("[Notes (v2) #1](Notes%20%28v2%29%20%231.md)"),
            "{src}"
        );
        assert!(
            src.contains("![shown](Notes%20%28v2%29%20%231.md#Sec)"),
            "{src}"
        );
        assert!(src.contains("[md](Notes%20%28v2%29%20%231.md)"), "{src}");
        let back = w.index().backlinks("Notes (v2) #1.md").unwrap();
        assert!(back.iter().any(|b| b.source == "src.md"), "{back:?}");
        let links = crate::parse::parse(&src).links;
        assert_eq!(links.len(), 3);
        assert!(
            links
                .iter()
                .all(|l| l.target == "Notes (v2) #1.md" || l.target == "Notes (v2) #1"),
            "{links:?}"
        );
    }

    #[test]
    fn finds_unlinked_mentions_and_links_them() {
        assert_eq!(
            find_mentions(
                "---\ntitle: Plan\n---\nThe plan is ready.\n[[Plan]] and `plan` and planning\nsee [x](Plan.md) then Plan",
                "Plan"
            ),
            vec![(4, 4, "plan".to_string()), (6, 22, "Plan".to_string())]
        );
        let (_d, w) = ws();
        w.files.create("Roadmap.md", "# Roadmap").unwrap();
        w.files
            .create(
                "Notes.md",
                "Talked about the roadmap today.\nAlready linked elsewhere: no.",
            )
            .unwrap();
        w.files
            .create("Linked.md", "See [[Roadmap]], the roadmap.")
            .unwrap();
        let m = w.links.unlinked_mentions("Roadmap.md", 10).unwrap();
        assert_eq!(m.len(), 1, "a note that already links isn't listed: {m:?}");
        assert_eq!(
            (m[0].source.as_str(), m[0].line, m[0].text.as_str()),
            ("Notes.md", 1, "roadmap")
        );
        w.links
            .link_mention("Notes.md", 1, "roadmap", "Roadmap.md")
            .unwrap();
        assert!(text(&w, "Notes.md").starts_with("Talked about the [[Roadmap|roadmap]] today."));

        // A name `[[...]]` can't hold becomes a Markdown link that resolves back to the note.
        w.files.create("C# Basics.md", "# C#").unwrap();
        w.files
            .create("Lessons/Intro.md", "Read C# Basics first.")
            .unwrap();
        w.links
            .link_mention("Lessons/Intro.md", 1, "C# Basics", "C# Basics.md")
            .unwrap();
        assert_eq!(
            text(&w, "Lessons/Intro.md"),
            "Read [C# Basics](../C%23%20Basics.md) first."
        );
        assert_eq!(
            w.links.backlinks("C# Basics.md").unwrap().len(),
            1,
            "the new link counts as a backlink"
        );
        assert!(
            w.links
                .unlinked_mentions("Roadmap.md", 10)
                .unwrap()
                .is_empty()
        );
    }

    /// A vault where three notes link to `A.md`, with its history in a file so a restart sees it.
    fn linked_vault() -> (tempfile::TempDir, std::path::PathBuf, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            ("A.md", "# A"),
            ("Notes/One.md", "See [[A]]."),
            ("Locked/Two.md", "See [[A]]."),
            ("Notes/Three.md", "See [[A]]."),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let db = dir.path().join(".history-test.db");
        let w = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        );
        w.sync(|_, _| {}).unwrap();
        (dir, db, w)
    }

    #[test]
    fn the_link_graph_holds_notes_links_and_missing_notes() {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            (
                "A.md",
                "[[B]] twice [[B#Part]], [[a]] itself, ![[photo.png]], [[Ghost]] and [[ghost]]",
            ),
            (
                "Sub/B.md",
                "Back to [A](../A.md) and [site](https://example.com).",
            ),
            ("C.md", "No links."),
            ("photo.png", ""),
            (
                "Board.canvas",
                r#"{"nodes":[{"id":"1","type":"file","file":"C.md"}],"edges":[]}"#,
            ),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        w.sync(|_, _| {}).unwrap();
        let g = w.links.graph().unwrap();
        let ids: Vec<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(
            ids,
            ["A.md", "Board.canvas", "C.md", "Sub/B.md", "missing:ghost"]
        );
        let ghost = g.nodes.last().unwrap();
        assert!(ghost.missing && ghost.path.is_none());
        let edges: Vec<(&str, &str)> = g
            .edges
            .iter()
            .map(|e| (e.source.as_str(), e.target.as_str()))
            .collect();
        assert_eq!(
            edges,
            [
                ("A.md", "Sub/B.md"),
                ("A.md", "missing:ghost"),
                ("Board.canvas", "C.md"),
                ("Sub/B.md", "A.md"),
            ]
        );
    }

    /// A vault from `(path, content)` pairs, synced, seen by an agent under `rules`.
    fn agent_vault(
        files: &[(&str, &str)],
        rules: Vec<AgentRule>,
    ) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        )
        .with_agent_rules(rules)
        .with_source(Source::Agent);
        w.sync(|_, _| {}).unwrap();
        (dir, w)
    }

    #[test]
    fn outline_and_queries_treat_notes_hidden_from_agents_as_missing() {
        let (_d, w) = agent_vault(
            &[
                ("Open.md", "[[Salary]] and [[Plan]] and [[Nope]]"),
                ("Plan.md", "plan"),
                ("Private/Salary.md", "[[Plan]]"),
            ],
            vec![rule("Private", Access::Hidden)],
        );
        let links = w.links.outline("Open.md").unwrap().links;
        let resolved: Vec<(&str, Option<&str>)> = links
            .iter()
            .map(|l| (l.target.as_str(), l.resolved.as_deref()))
            .collect();
        assert_eq!(
            resolved,
            [("Salary", None), ("Plan", Some("Plan.md")), ("Nope", None)]
        );
        // A hidden note can't be named in a query: same answer as a note that doesn't exist.
        for q in [
            "linked-from:Salary",
            "links-to:Salary",
            "linked-from:Private/Salary",
        ] {
            let hidden = w.query(q).unwrap_err().to_string();
            let missing = w
                .query(&q.replace("Salary", "Nope"))
                .unwrap_err()
                .to_string();
            assert_eq!(hidden, missing.replace("Nope", "Salary"), "{q}");
        }
        assert_eq!(w.query("linked-from:Open").unwrap().rows.len(), 1);
    }

    #[test]
    fn search_keeps_looking_past_many_hidden_hits() {
        let mut files: Vec<(String, String)> = (0..130)
            .map(|i| {
                (
                    format!("Private/n{i}.md"),
                    "zebra zebra zebra zebra".to_string(),
                )
            })
            .collect();
        for i in 0..3 {
            files.push((
                format!("Open{i}.md"),
                format!("zebra {}", "filler ".repeat(200)),
            ));
        }
        let refs: Vec<(&str, &str)> = files
            .iter()
            .map(|(p, c)| (p.as_str(), c.as_str()))
            .collect();
        let (_d, w) = agent_vault(&refs, vec![rule("Private", Access::Hidden)]);
        let hits = w.search("zebra", 3).unwrap();
        let paths: BTreeSet<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert_eq!(paths, BTreeSet::from(["Open0.md", "Open1.md", "Open2.md"]));
    }

    #[cfg(unix)]
    #[test]
    fn a_link_into_a_hidden_folder_shows_agents_nothing_through_it() {
        let (d, _) = agent_vault(
            &[
                ("Private/Secret.md", "the salary is zebra42 #pay [[Open]]"),
                ("Open.md", "open"),
                ("Notes/Daily.md", "daily"),
            ],
            vec![],
        );
        std::os::unix::fs::symlink(d.path().join("Private"), d.path().join("Public")).unwrap();
        std::os::unix::fs::symlink(
            d.path().join("Private/Secret.md"),
            d.path().join("Notes/Link.md"),
        )
        .unwrap();
        let w = Workspace::new(Vault::open(d.path()).unwrap(), Index::in_memory().unwrap());
        w.sync(|_, _| {}).unwrap();
        // The app sees the alias like any folder.
        assert!(w.search("zebra42", 10).unwrap().len() >= 2);
        let w = w
            .with_agent_rules(vec![rule("Private", Access::Hidden)])
            .with_source(Source::Agent);
        let listed: Vec<String> = w
            .files
            .list("", true)
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(listed, ["Notes", "Notes/Daily.md", "Open.md"]);
        assert!(w.search("zebra42", 10).unwrap().is_empty());
        assert!(w.query("zebra42").unwrap().rows.is_empty());
        assert!(w.links.backlinks("Open.md").unwrap().is_empty());
        assert!(w.tags().unwrap().is_empty());
        assert!(w.paths_with_tag("pay").unwrap().is_empty());
        assert!(
            w.links
                .graph()
                .unwrap()
                .nodes
                .iter()
                .all(|n| n.id == "Open.md" || n.id == "Notes/Daily.md")
        );
        assert!(matches!(
            w.files.read("Public/Secret.md"),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn a_move_linked_from_a_hidden_note_goes_ahead_and_stays_unfinished() {
        let (d, w) = agent_vault(
            &[
                ("A.md", "a"),
                ("Notes/One.md", "See [[A]]."),
                ("Private/Two.md", "See [[A]]."),
            ],
            vec![rule("Private", Access::Hidden)],
        );
        let moved = w.files.rename("A.md", "B.md", true).unwrap();
        assert_eq!(moved.updated_links_in, ["Notes/One.md"]);
        // The hidden note is left for the person, unnamed.
        assert_eq!(moved.failed_links_in.len(), 1);
        assert_eq!(moved.failed_links_in[0].path, HIDDEN_NOTE);
        assert_eq!(disk(&d, "Private/Two.md"), "See [[A]].");
        assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
    }

    #[test]
    fn versions_dont_follow_a_note_moved_into_a_hidden_folder_outside_mosaic() {
        let (d, w) = agent_vault(&[("Notes/Plan.md", "v1")], vec![]);
        w.files.write("Notes/Plan.md", "v2", None).unwrap();
        w.files.create("Notes/Gone.md", "bye").unwrap();
        w.files.delete("Notes/Gone.md").unwrap();
        let ids: Vec<i64> = w
            .files
            .history("Notes/Plan.md", 10)
            .unwrap()
            .iter()
            .map(|v| v.id)
            .collect();
        assert!(!ids.is_empty());
        // Finder moves the note into the hidden folder.
        std::fs::create_dir_all(d.path().join("Private")).unwrap();
        std::fs::rename(
            d.path().join("Notes/Plan.md"),
            d.path().join("Private/Plan.md"),
        )
        .unwrap();
        let w = w.with_agent_rules(vec![rule("Private", Access::Hidden)]);
        for &id in &ids {
            assert!(
                matches!(w.files.version_content(id), Err(Error::NotFound(m)) if m == format!("version {id}"))
            );
        }
        assert!(matches!(
            w.files.history("Notes/Plan.md", 10),
            Err(Error::NotFound(_))
        ));
        // A new note at the old name doesn't bring them back.
        w.files.create("Notes/Plan.md", "new").unwrap();
        let shown: Vec<i64> = w
            .files
            .history("Notes/Plan.md", 10)
            .unwrap()
            .iter()
            .map(|v| v.id)
            .collect();
        for id in &ids {
            assert!(!shown.contains(id));
            assert!(w.files.version_content(*id).is_err());
        }
        // A note Mosaic deleted keeps its versions, so it can still be brought back.
        let gone = w.files.history("Notes/Gone.md", 10).unwrap();
        assert!(w.files.version_content(gone.last().unwrap().id).is_ok());
    }

    #[test]
    fn a_move_out_of_a_hidden_folder_doesnt_name_it() {
        let (_d, w) = agent_vault(&[("Private/Plan.md", "plan")], vec![]);
        w.files.rename("Private/Plan.md", "Plan.md", true).unwrap();
        let w = w.with_agent_rules(vec![rule("Private", Access::Hidden)]);
        let versions = w.files.history("Plan.md", 10).unwrap();
        let moved = versions.iter().find(|v| v.action == "renamed").unwrap();
        assert_eq!(moved.from_path, None);
        assert!(
            w.files
                .activity(10)
                .unwrap()
                .iter()
                .all(|v| v.from_path.is_none())
        );
        let id = moved.id;
        assert!(
            matches!(w.files.undo_detailed(id), Err(Error::NotFound(m)) if m == format!("change {id}"))
        );
    }

    #[test]
    fn the_link_graph_leaves_out_notes_hidden_from_agents() {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            ("Open.md", "[[Secret/Plan]] and [[Shared ghost]]"),
            (
                "Secret/Plan.md",
                "[[Open]], [[Shared ghost]] and [[Secret ghost]]",
            ),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        w.sync(|_, _| {}).unwrap();
        assert_eq!(w.links.graph().unwrap().nodes.len(), 4);
        // The app sees everything; agents don't see the hidden folder.
        let w = w.with_agent_rules(vec![rule("Secret", Access::Hidden)]);
        assert_eq!(w.links.graph().unwrap().nodes.len(), 4);
        let w = w.with_source(Source::Agent);
        let g = w.links.graph().unwrap();
        let ids: Vec<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
        assert_eq!(ids, ["Open.md", "missing:shared ghost"]);
        let edges: Vec<(&str, &str)> = g
            .edges
            .iter()
            .map(|e| (e.source.as_str(), e.target.as_str()))
            .collect();
        assert_eq!(edges, [("Open.md", "missing:shared ghost")]);
    }

    #[test]
    fn tag_counts_leave_out_notes_hidden_from_agents() {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            ("Open/A.md", "#area/work #Solo"),
            ("Open/B.md", "#area #area/home"),
            ("Secret/C.md", "#area/work #secret"),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        w.sync(|_, _| {}).unwrap();
        let w = w
            .with_agent_rules(vec![rule("Secret", Access::Hidden)])
            .with_source(Source::Agent);
        let mut counts: Vec<(String, usize)> = w
            .tags()
            .unwrap()
            .into_iter()
            .map(|t| (t.tag, t.count))
            .collect();
        counts.sort();
        // A tag counts its nested tags' notes too (`area` has A and B), as `paths_with_tag` does.
        assert_eq!(
            counts,
            [
                ("Solo".to_string(), 1),
                ("area".to_string(), 2),
                ("area/home".to_string(), 1),
                ("area/work".to_string(), 1),
            ]
        );
        for (tag, count) in &counts {
            assert_eq!(w.paths_with_tag(tag).unwrap().len(), *count, "{tag}");
        }
    }

    fn lock(dir: &std::path::Path, locked: bool) {
        use std::os::unix::fs::PermissionsExt;
        let mode = if locked { 0o555 } else { 0o755 };
        std::fs::set_permissions(dir.join("Locked"), std::fs::Permissions::from_mode(mode))
            .unwrap();
    }

    #[test]
    fn a_link_that_cant_be_rewritten_is_reported_and_can_be_fixed_later() {
        let (d, _db, w) = linked_vault();
        lock(d.path(), true);
        let renamed = w.files.rename("A.md", "B.md", true);
        lock(d.path(), false);

        // The move happened and the other notes followed; the failure is reported, not an error.
        let renamed = renamed.unwrap();
        assert_eq!(renamed.path, "B.md");
        assert_eq!(
            renamed.updated_links_in,
            vec!["Notes/One.md", "Notes/Three.md"]
        );
        assert_eq!(renamed.failed_links_in.len(), 1);
        assert_eq!(renamed.failed_links_in[0].path, "Locked/Two.md");
        assert_eq!(text(&w, "Locked/Two.md"), "See [[A]].");

        let open = w.files.unfinished_renames().unwrap();
        assert_eq!(
            (open.len(), open[0].from.as_str(), open[0].to.as_str()),
            (1, "A.md", "B.md")
        );
        let fixed = w.files.fix_links(open[0].id).unwrap();
        assert_eq!(fixed.updated_links_in, vec!["Locked/Two.md"]);
        assert!(fixed.failed_links_in.is_empty());
        assert_eq!(text(&w, "Locked/Two.md"), "See [[B]].");
        assert_eq!(text(&w, "Notes/One.md"), "See [[B]].");
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        assert!(w.files.fix_links(open[0].id).is_err());
    }

    #[test]
    fn a_move_interrupted_before_its_links_is_finished_after_a_restart() {
        let (d, db, w) = linked_vault();
        // Mosaic stopped right after moving the file: journaled, moved, no link rewritten.
        let sources = ["Locked/Two.md", "Notes/One.md", "Notes/Three.md"].map(String::from);
        w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
        w.vault.rename("A.md", "B.md").unwrap();
        drop(w);

        let w = Workspace::with_history_file(
            Vault::open(d.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        );
        w.sync(|_, _| {}).unwrap();
        let open = w.files.unfinished_renames().unwrap();
        assert_eq!(open.len(), 1);
        let fixed = w.files.fix_links(open[0].id).unwrap();
        assert_eq!(fixed.updated_links_in.len(), 3);
        for p in sources {
            assert_eq!(text(&w, &p), "See [[B]].");
        }
        assert!(w.files.unfinished_renames().unwrap().is_empty());
    }

    #[test]
    fn fixing_an_interrupted_move_also_moves_its_history_index_and_bookmarks() {
        let (d, db, w) = linked_vault();
        w.files.write("A.md", "# A\nzebra", None).unwrap();
        w.files.add_bookmark("A.md").unwrap();
        // Mosaic stopped right after moving the file, before anything followed it.
        w.hist().begin_rename("A.md", "B.md", &[]).unwrap();
        w.vault.rename("A.md", "B.md").unwrap();
        drop(w);

        let w = Workspace::with_history_file(
            Vault::open(d.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        );
        let open = w.files.unfinished_renames().unwrap();
        w.files.fix_links(open[0].id).unwrap();
        assert!(w.files.history("A.md", 10).unwrap().is_empty());
        assert!(w.files.history("B.md", 10).unwrap().len() >= 2);
        let marks: Vec<String> = w.files.bookmarks().into_iter().map(|b| b.path).collect();
        assert!(marks.contains(&"B.md".to_string()) && !marks.contains(&"A.md".to_string()));
        assert_eq!(hits(&w, "zebra"), ["B.md"]);
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        // Running it again changes nothing: there is nothing left to fix.
        assert!(w.files.fix_links(open[0].id).is_err());
    }

    #[test]
    fn moving_a_folder_and_a_file_inside_it_moves_everything_once() {
        let (d, w) = empty_ws();
        for p in ["A/x.md", "C.md"] {
            w.files.write(p, "x", None).unwrap();
        }
        let paths = ["A", "A/x.md", "C.md", "C.md"].map(String::from);
        let moved = w.files.move_into(&paths, "B").unwrap();
        let moved: Vec<&str> = moved.iter().map(|r| r.path.as_str()).collect();
        assert_eq!(moved, ["B/A", "B/C.md"]);
        assert!(d.path().join("B/A/x.md").exists() && d.path().join("B/C.md").exists());
    }

    #[test]
    fn a_refused_rename_leaves_no_move_to_fix() {
        let (d, db, w) = linked_vault();
        std::fs::write(d.path().join("B.md"), "# B").unwrap();
        w.sync(|_, _| {}).unwrap();
        assert!(matches!(
            w.files.rename("A.md", "B.md", true),
            Err(Error::AlreadyExists(_))
        ));
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");

        // Refused by the disk after it was journaled (the check above can't see this one).
        std::fs::create_dir_all(d.path().join("Box")).unwrap();
        std::fs::write(d.path().join("Box/C.md"), "x").unwrap();
        w.sync(|_, _| {}).unwrap();
        assert!(w.files.rename("A.md", "Box/C.md/A.md", true).is_err());
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        assert!(d.path().join("A.md").exists());

        // A row an older version left open is closed without touching any note: on open, and
        // by fix_links if one is opened meanwhile.
        let sources = ["Notes/One.md".to_string()];
        History::open_at(&db)
            .unwrap()
            .begin_rename("A.md", "B.md", &sources)
            .unwrap();
        drop(w);
        let w = Workspace::with_history_file(
            Vault::open(d.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        );
        w.sync(|_, _| {}).unwrap();
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        let id = w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
        let fixed = w.files.fix_links(id).unwrap();
        assert!(fixed.updated_links_in.is_empty());
        assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        // Even a move that did happen isn't "fixed" once its old name is a note again.
        let id = w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
        w.hist().moved_to(id, "B.md").unwrap();
        assert!(w.files.fix_links(id).unwrap().updated_links_in.is_empty());
        assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
    }

    /// `linked_vault`'s files, opened by an agent with these folder rules.
    fn linked_agent(d: &std::path::Path, db: &std::path::Path, rules: Vec<AgentRule>) -> Workspace {
        let w =
            Workspace::with_history_file(Vault::open(d).unwrap(), Index::in_memory().unwrap(), db)
                .with_source(Source::Agent)
                .with_agent_rules(rules);
        w.sync(|_, _| {}).unwrap();
        w
    }

    fn rule(path: &str, access: Access) -> AgentRule {
        AgentRule {
            path: path.into(),
            access,
            written_as: None,
        }
    }

    /// `linked_vault` after a move from A.md to B.md that stopped before rewriting any link.
    fn interrupted_move() -> (tempfile::TempDir, std::path::PathBuf) {
        let (d, db, w) = linked_vault();
        let sources = ["Locked/Two.md", "Notes/One.md", "Notes/Three.md"].map(String::from);
        w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
        w.vault.rename("A.md", "B.md").unwrap();
        (d, db)
    }

    fn disk(d: &tempfile::TempDir, p: &str) -> String {
        std::fs::read_to_string(d.path().join(p)).unwrap()
    }

    #[test]
    fn an_agents_fix_links_goes_through_review_and_keeps_hidden_notes_hidden() {
        let (d, db) = interrupted_move();
        let w = linked_agent(
            d.path(),
            &db,
            vec![
                rule("Locked", Access::Hidden),
                rule("Notes/Three.md", Access::Review),
            ],
        );
        let open = w.files.unfinished_renames().unwrap();
        assert_eq!(open.len(), 1);
        let fixed = w.files.fix_links(open[0].id).unwrap();
        assert_eq!(fixed.updated_links_in, vec!["Notes/One.md"]);
        assert_eq!(disk(&d, "Notes/One.md"), "See [[B]].");
        // The hidden note is reported without its name, and left alone.
        assert_eq!(fixed.failed_links_in.len(), 1);
        assert_eq!(fixed.failed_links_in[0].path, HIDDEN_NOTE);
        assert!(!fixed.failed_links_in[0].error.contains("Locked"));
        assert_eq!(disk(&d, "Locked/Two.md"), "See [[A]].");
        // The reviewed note is proposed, not written.
        assert_eq!(fixed.proposed_links_in.len(), 1, "{fixed:?}");
        let review = fixed.proposed_links_in[0].review;
        assert_eq!(fixed.proposed_links_in[0].path, "Notes/Three.md");
        assert_eq!(disk(&d, "Notes/Three.md"), "See [[A]].");
        assert_eq!(text(&w, "Notes/Three.md"), "See [[B]].");

        // Running it again keeps the one proposal, and the move stays open until it's accepted.
        let again = w.files.fix_links(open[0].id).unwrap();
        assert!(again.updated_links_in.is_empty(), "{again:?}");
        assert_eq!(
            again.proposed_links_in,
            vec![ProposedLink {
                path: "Notes/Three.md".into(),
                review
            }]
        );
        assert_eq!(w.review().list(true, 10).unwrap().len(), 1);
        assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
    }

    #[test]
    fn an_agents_fix_links_outside_its_allowlist_is_proposed() {
        let (d, db) = interrupted_move();
        let w = linked_agent(d.path(), &db, vec![]).with_change_allowlist(vec!["Notes".into()]);
        let open = w.files.unfinished_renames().unwrap();
        let fixed = w.files.fix_links(open[0].id).unwrap();
        assert_eq!(
            fixed.updated_links_in,
            vec!["Notes/One.md", "Notes/Three.md"]
        );
        assert_eq!(fixed.proposed_links_in.len(), 1, "{fixed:?}");
        assert_eq!(fixed.proposed_links_in[0].path, "Locked/Two.md");
        assert_eq!(disk(&d, "Locked/Two.md"), "See [[A]].");
        assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
    }

    const B0: &str = "See [A](../Daily/A.md) and [E](../Daily/Sub/E.md).";
    const B_A2: &str = "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).";

    #[test]
    fn folders_are_made_only_where_the_agent_may_change_files_directly() {
        let (d, _person, agent) = daily_vault(Some(&["Daily"]));
        let agent = agent.with_agent_rules(vec![rule("Projects", Access::Review)]);
        agent.files.mkdir("Daily/New").unwrap();
        assert!(d.path().join("Daily/New").is_dir());
        for path in ["Projects/New", "Elsewhere/Deep"] {
            let e = agent.files.mkdir(path).unwrap_err();
            assert_eq!(e.code(), "denied", "{path}: {e}");
            assert!(!d.path().join(path).exists());
        }
        // A move that is only proposed leaves no folder behind.
        let moved = agent
            .files
            .move_into(&["Projects/B.md".to_string()], "Projects/Archive")
            .unwrap();
        assert!(moved[0].review.is_some());
        assert!(!d.path().join("Projects/Archive").exists());
        // A direct one makes it.
        agent.files.create("Daily/Z.md", "z").unwrap();
        agent
            .files
            .move_into(&["Daily/Z.md".to_string()], "Daily/Old")
            .unwrap();
        assert!(d.path().join("Daily/Old/Z.md").is_file());
    }

    /// `Projects/B.md` links into `Daily` from outside it; `Daily/C.md` and `Daily/Sub/D.md` link
    /// from inside. Returns the person's workspace and an agent's, restricted to `may_change`.
    fn daily_vault(may_change: Option<&[&str]>) -> (tempfile::TempDir, Workspace, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            ("Daily/A.md", "# A"),
            ("Daily/C.md", "See [[A]] and [E](Sub/E.md)."),
            ("Daily/Sub/E.md", "# E"),
            ("Daily/Sub/D.md", "Up: [A](../A.md)"),
            ("Projects/B.md", B0),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let db = dir.path().join(".history-test.db");
        let open = || {
            Workspace::with_history_file(
                Vault::open(dir.path()).unwrap(),
                Index::in_memory().unwrap(),
                &db,
            )
        };
        let person = open();
        person.sync(|_, _| {}).unwrap();
        let mut agent = open().with_source(Source::Agent);
        if let Some(paths) = may_change {
            agent = agent.with_change_allowlist(paths.iter().map(|p| p.to_string()).collect());
        }
        agent.sync(|_, _| {}).unwrap();
        (dir, person, agent)
    }

    /// The restricted agent's move changed links in `Projects/B.md` only as a proposal, which the
    /// result lists, and left the move unfinished.
    fn proposed_for_b(d: &tempfile::TempDir, agent: &Workspace, r: &Renamed, before: &str) {
        assert_eq!(disk(d, "Projects/B.md"), before, "{r:?}");
        assert_eq!(r.proposed_links_in.len(), 1, "{r:?}");
        assert_eq!(r.proposed_links_in[0].path, "Projects/B.md");
        assert!(r.failed_links_in.is_empty(), "{r:?}");
        let proposals = agent.review().list(false, 10).unwrap();
        assert_eq!(proposals.len(), 1, "{proposals:?}");
        assert_eq!(
            (proposals[0].id, proposals[0].path.as_str()),
            (r.proposed_links_in[0].review, "Projects/B.md")
        );
        assert_eq!(agent.files.unfinished_renames().unwrap().len(), 1);
    }

    #[test]
    fn a_restricted_agents_rename_proposes_link_changes_outside_its_allowlist() {
        let (d, person, agent) = daily_vault(Some(&["Daily"]));
        let r = agent
            .files
            .rename("Daily/A.md", "Daily/A2.md", true)
            .unwrap();
        assert_eq!(r.path, "Daily/A2.md");
        assert_eq!(r.updated_links_in, vec!["Daily/C.md", "Daily/Sub/D.md"]);
        assert_eq!(disk(&d, "Daily/C.md"), "See [[A2]] and [E](Sub/E.md).");
        assert_eq!(disk(&d, "Daily/Sub/D.md"), "Up: [A](../A2.md)");
        proposed_for_b(&d, &agent, &r, B0);
        // The agent reads its proposal.
        assert_eq!(text(&agent, "Projects/B.md"), B_A2);

        // Once the person accepts, fix_links finishes the move.
        person
            .review()
            .accept(r.proposed_links_in[0].review, false)
            .unwrap();
        assert_eq!(disk(&d, "Projects/B.md"), B_A2);
        let id = agent.files.unfinished_renames().unwrap()[0].id;
        let fixed = agent.files.fix_links(id).unwrap();
        assert!(fixed.proposed_links_in.is_empty(), "{fixed:?}");
        assert!(agent.files.unfinished_renames().unwrap().is_empty());
    }

    #[test]
    fn a_restricted_agents_move_and_folder_rename_propose_link_changes_outside_its_allowlist() {
        let (d, _person, agent) = daily_vault(Some(&["Daily"]));
        let moved = agent
            .files
            .move_into(&["Daily/A.md".to_string()], "Daily/Archive")
            .unwrap();
        assert_eq!(moved.len(), 1);
        assert_eq!(moved[0].path, "Daily/Archive/A.md");
        assert_eq!(moved[0].updated_links_in, vec!["Daily/Sub/D.md"]);
        assert_eq!(disk(&d, "Daily/Sub/D.md"), "Up: [A](../Archive/A.md)");
        proposed_for_b(&d, &agent, &moved[0], B0);
        assert_eq!(
            text(&agent, "Projects/B.md"),
            "See [A](../Daily/Archive/A.md) and [E](../Daily/Sub/E.md)."
        );

        let (d, _person, agent) = daily_vault(Some(&["Daily"]));
        let r = agent.files.rename("Daily/Sub", "Daily/Sub2", true).unwrap();
        assert_eq!(r.path, "Daily/Sub2");
        assert!(
            r.updated_links_in.contains(&"Daily/C.md".to_string()),
            "{r:?}"
        );
        assert!(disk(&d, "Daily/C.md").contains("[[A]]"));
        assert!(!disk(&d, "Daily/C.md").contains("Sub/E"));
        proposed_for_b(&d, &agent, &r, B0);
        assert_eq!(
            text(&agent, "Projects/B.md"),
            "See [A](../Daily/A.md) and [E](../Daily/Sub2/E.md)."
        );
    }

    #[test]
    fn a_restricted_agents_rename_builds_on_its_pending_proposal() {
        let (d, person, agent) = daily_vault(Some(&["Daily"]));
        let first = agent
            .files
            .write(
                "Projects/B.md",
                "See [A](../Daily/A.md) and [E](../Daily/Sub/E.md).\nMore.",
                None,
            )
            .unwrap()
            .review
            .expect("a proposal");
        let r = agent
            .files
            .rename("Daily/A.md", "Daily/A2.md", true)
            .unwrap();
        // The same proposal now carries both changes; nothing is written outside Daily.
        assert_eq!(r.proposed_links_in[0].review, first);
        proposed_for_b(&d, &agent, &r, B0);
        assert_eq!(
            text(&agent, "Projects/B.md"),
            "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).\nMore."
        );
        person.review().accept(first, false).unwrap();
        let id = agent.files.unfinished_renames().unwrap()[0].id;
        agent.files.fix_links(id).unwrap();
        assert!(agent.files.unfinished_renames().unwrap().is_empty());
        assert_eq!(
            disk(&d, "Projects/B.md"),
            "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).\nMore."
        );
    }

    #[test]
    fn an_unrestricted_agents_and_the_apps_renames_rewrite_links_directly() {
        for app in [false, true] {
            let (d, person, agent) = daily_vault(None);
            let w = if app { &person } else { &agent };
            let r = w.files.rename("Daily/A.md", "Daily/A2.md", true).unwrap();
            assert!(r.proposed_links_in.is_empty(), "{r:?}");
            assert_eq!(
                r.updated_links_in,
                vec!["Daily/C.md", "Daily/Sub/D.md", "Projects/B.md"]
            );
            assert_eq!(disk(&d, "Projects/B.md"), B_A2);
            assert!(w.files.unfinished_renames().unwrap().is_empty());
            assert!(w.review().list(false, 10).unwrap().is_empty());
        }
    }

    #[test]
    fn moves_with_hidden_names_are_not_listed_for_agents() {
        let (d, db) = interrupted_move();
        let w = linked_agent(d.path(), &db, vec![rule("B.md", Access::Hidden)]);
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        let w = linked_agent(d.path(), &db, vec![]);
        let id = w.files.unfinished_renames().unwrap()[0].id;
        let w = linked_agent(d.path(), &db, vec![rule("B.md", Access::Hidden)]);
        assert!(matches!(w.files.fix_links(id), Err(Error::Invalid(_))));
    }

    #[test]
    fn an_agents_undo_outside_its_allowlist_is_proposed() {
        let (d, w) = agent_ws();
        w.files
            .patch("Ideas.md", "Ideas", "Thoughts", None)
            .unwrap();
        let id = w.files.activity(10).unwrap()[0].id;
        let edited = disk(&d, "Ideas.md");
        let w = w.with_change_allowlist(vec!["Daily".into()]);
        let undone = w.files.undo_detailed(id).unwrap();
        assert_eq!(undone.path, "Ideas.md");
        let review = undone.review.expect("a proposal");
        assert_eq!(disk(&d, "Ideas.md"), edited);
        let proposals = w.review().list(true, 10).unwrap();
        assert_eq!(
            (proposals[0].id, proposals[0].status.as_str()),
            (review, "pending")
        );
    }

    #[test]
    fn hidden_files_read_as_missing_to_task_version_undo_and_alias_tools() {
        let (_d, w) = agent_ws();
        w.files
            .patch("Ideas.md", "Ideas", "Thoughts", None)
            .unwrap();
        let id = w.files.activity(10).unwrap()[0].id;
        assert!(w.aliases().unwrap().iter().any(|(_, p)| p == "Home.md"));
        let w = w.with_agent_rules(vec![
            rule("Ideas.md", Access::Hidden),
            rule("Home.md", Access::Hidden),
        ]);
        // A stale line would be a conflict carrying the file's hash; hidden, it is just missing.
        assert!(matches!(
            w.files.set_task("Ideas.md", 1, "no such task", true),
            Err(Error::NotFound(_))
        ));
        assert!(
            matches!(w.files.version_content(id), Err(Error::NotFound(m)) if m == format!("version {id}"))
        );
        assert!(
            matches!(w.files.undo_detailed(id), Err(Error::NotFound(m)) if m == format!("change {id}"))
        );
        assert!(w.aliases().unwrap().iter().all(|(_, p)| p != "Home.md"));
        assert!(matches!(
            w.links
                .link_mention("Projects/Plan.md", 1, "Home", "Home.md"),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn shown_hidden_files_follow_folder_rules_and_stay_out_of_every_other_tool() {
        let (d, w) = agent_ws();
        for file in [".claude/settings.json", "Projects/.github/ci.yml"] {
            let path = d.path().join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "{}").unwrap();
        }
        let listed = |w: &Workspace| -> Vec<String> {
            w.files
                .list_with_hidden("", true)
                .unwrap()
                .into_iter()
                .map(|e| e.path)
                .filter(|p| crate::vault::is_hidden_path(p))
                .collect()
        };
        assert_eq!(listed(&w), vec![".claude", ".obsidian", "Projects/.github"]);
        assert_eq!(
            w.files
                .read_hidden(".claude/settings.json")
                .unwrap()
                .content
                .as_deref(),
            Some("{}")
        );
        // Ordinary paths keep going through `read`.
        assert!(w.files.read_hidden("Ideas.md").is_err());
        // The ordinary tools agents and the CLI use still treat hidden paths as outside the vault.
        assert!(w.files.read(".claude/settings.json").is_err());
        assert!(w.files.list(".claude", false).is_err());
        assert!(
            w.files
                .list("", true)
                .unwrap()
                .iter()
                .all(|e| !crate::vault::is_hidden_path(&e.path))
        );
        assert!(
            w.files
                .create(".claude/new.md", "x")
                .is_err_and(|e| matches!(e, Error::InvalidPath(_)))
        );
        // A rule hiding a folder hides the hidden files inside it too.
        let w = w.with_agent_rules(vec![rule("Projects", Access::Hidden)]);
        assert_eq!(listed(&w), vec![".claude", ".obsidian"]);
        assert!(matches!(
            w.files.list_with_hidden("Projects/.github", false),
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            w.files.read_hidden("Projects/.github/ci.yml"),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn a_move_interrupted_before_the_move_is_just_closed() {
        let (_d, _db, w) = linked_vault();
        let id = w
            .hist()
            .begin_rename("A.md", "B.md", &["Notes/One.md".to_string()])
            .unwrap();
        let fixed = w.files.fix_links(id).unwrap();
        assert_eq!(fixed.path, "A.md");
        assert!(fixed.updated_links_in.is_empty());
        assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
        assert!(w.files.unfinished_renames().unwrap().is_empty());
    }

    #[test]
    fn a_complete_move_leaves_nothing_to_fix() {
        let (_d, _db, w) = linked_vault();
        let renamed = w.files.rename("A.md", "B.md", true).unwrap();
        assert_eq!(renamed.updated_links_in.len(), 3);
        assert!(renamed.failed_links_in.is_empty());
        assert!(w.files.unfinished_renames().unwrap().is_empty());
    }
}
