//! MCP server over stdio: one typed tool per core operation. Tool errors are returned as tool results
//! (`is_error`) with a stable code, so the model can recover (e.g. re-read after a `conflict`).

use base64::Engine;
use mosaic_core::mcp_setup::Toolset;
use mosaic_core::planner::{
    CreateEpic, CreateEvent, CreateTask, CreateTodo, CreateWorkSession, FutureSessionPolicy,
    MoveTask, PlannerEvent, PlannerTask, TaskStatus, Todo, UpdateEpic, UpdateEvent, UpdateTask,
    UpdateTodo, UpdateWorkSession,
};
use mosaic_core::settings::Settings;
use mosaic_core::{Error, Workspace};
use rmcp::handler::server::{router::tool::ToolRouter, wrapper::Parameters};
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, GetPromptRequestParams,
    GetPromptResponse, GetPromptResult, Implementation, InitializeRequestParams, InitializeResult,
    ListPromptsResult, ListResourcesResult, PaginatedRequestParams, Prompt, PromptArgument,
    PromptMessage, ReadResourceRequestParams, ReadResourceResponse, ReadResourceResult, Resource,
    ResourceContents, Role, ServerCapabilities, ServerConfig,
};
use rmcp::service::RequestContext;
use rmcp::{ErrorData, RoleServer, ServerHandler, ServiceExt, tool, tool_handler, tool_router};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

mod files;
mod history;
mod links;
mod local;
mod logging;
mod planner;
mod subscriptions;
mod workflows;

pub use local::{Local, ToolFailure, tools};
use logging::internal_failure;
pub use logging::log_warnings_to_stderr;

#[cfg(test)]
use files::SearchArgs;
#[cfg(test)]
use logging::StderrWarnings;

type ToolResult = Result<String, String>;

/// Added to results of changes that were proposed instead of made (folders under review).
const REVIEW_NOTE: &str = "Proposed, not applied: the person reviews changes in this folder and will accept or reject it in the Mosaic app. Your later reads and edits of this file build on the proposal. Check the outcome with list_proposals.";

/// A write's result, with a note when it became a proposal.
fn written(w: mosaic_core::Written) -> ToolResult {
    if w.review.is_some() {
        let mut v = serde_json::to_value(&w).map_err(|e| e.to_string())?;
        v["note"] = REVIEW_NOTE.into();
        ok(v)
    } else {
        ok(w)
    }
}

/// A move's result, with a note when the move itself or some of its link changes were proposed.
fn renamed_value(r: &mosaic_core::api::Renamed) -> Result<serde_json::Value, String> {
    let mut v = serde_json::to_value(r).map_err(|e| e.to_string())?;
    if r.review.is_some() || !r.proposed_links_in.is_empty() {
        v["note"] = REVIEW_NOTE.into();
    }
    Ok(v)
}

/// A tool's result as compact JSON (indentation would add a third to every result).
fn ok<T: Serialize>(value: T) -> ToolResult {
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

/// The one-time refusal after the app switched vaults (see `MosaicMcp::switched`).
fn vault_changed(from: &std::path::Path, to: &std::path::Path) -> String {
    serde_json::json!({
        "code": mosaic_core::error::ErrorCode::VaultChanged.as_str(),
        "from": from.display().to_string(),
        "to": to.display().to_string(),
        "message": format!(
            "Not run: the person switched the Mosaic app from the vault at {} to the vault at {}, and this server now works on the new one. Paths, files and proposals you saw before belong to the old vault. If this call is meant for the new vault, make it again; otherwise tell the person.",
            from.display(),
            to.display()
        ),
    })
    .to_string()
}

fn err(e: Error) -> String {
    serde_json::to_string(&e).unwrap_or_else(|_| e.to_string())
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PathArg {
    /// Vault-relative path, e.g. `Projects/Plan.md`.
    path: String,
}

/// Notes listed as MCP resources at most (clients show them in a picker).
const MAX_RESOURCES: usize = 5000;

/// `Folder/My note.md` → `mosaic:///Folder/My%20note.md`.
fn resource_uri(path: &str) -> String {
    let mut out = String::from("mosaic:///");
    for c in path.chars() {
        match c {
            ' ' => out.push_str("%20"),
            '%' => out.push_str("%25"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            c => out.push(c),
        }
    }
    out
}

/// The vault path in a `mosaic:///…` URI (percent-decoded).
fn resource_path(uri: &str) -> Option<String> {
    let rest = uri
        .strip_prefix("mosaic:///")
        .or_else(|| uri.strip_prefix("mosaic://"))?;
    let hex = |b: u8| (b as char).to_digit(16).map(|d| d as u8);
    let bytes = rest.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && let (Some(hi), Some(lo)) = (
                bytes.get(i + 1).and_then(|&b| hex(b)),
                bytes.get(i + 2).and_then(|&b| hex(b)),
            )
        {
            out.push(hi * 16 + lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

tokio::task_local! {
    /// The workspace `call_tool` resolved for the call being answered (see `MosaicMcp::ws`).
    static CALL_WS: Arc<Workspace>;
}

/// Largest file an agent can add in one `import_file` call.
const MAX_IMPORT_BYTES: usize = 20 * 1024 * 1024;

/// The longest JSON-RPC message the server reads: a 20 MB `import_file` in base64 (4/3 of it) with
/// room for the rest of the call. Longer lines are dropped by the transport without a reply.
const MAX_MESSAGE_BYTES: usize = 32 * 1024 * 1024;

/// `import_file`'s data: base64 with or without padding, line breaks and spaces ignored, at most
/// `MAX_IMPORT_BYTES` once decoded.
fn decode_import(data: &str) -> Result<Vec<u8>, Error> {
    use base64::Engine;
    use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
    let engine = GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent),
    );
    let compact: String = data.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = engine
        .decode(compact)
        .map_err(|e| Error::Invalid(format!("data isn't valid base64: {e}")))?;
    if bytes.len() > MAX_IMPORT_BYTES {
        return Err(Error::Invalid(format!(
            "the file is {:.1} MB; the limit is 20 MB",
            bytes.len() as f64 / 1_048_576.0
        )));
    }
    Ok(bytes)
}

/// Which vault the server works on: one given on the command line, or whichever is open in the app.
#[derive(Clone, Copy, PartialEq)]
pub enum VaultMode {
    /// `--vault` or `$MOSAIC_VAULT`: always this folder.
    Pinned,
    /// No vault given: the vault open in the Mosaic app, switching when the human switches.
    FollowApp,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct MosaicMcp {
    /// `None` until a vault opens: the server still answers the MCP handshake and lists its tools,
    /// and tools explain what to do (see `no_vault`). It only ever moves from `None` to `Some`.
    ws: Arc<RwLock<Option<Arc<Workspace>>>>,
    mode: VaultMode,
    /// The pinned `--vault` folder, retried while it can't be opened. Never replaced by the app's.
    pinned: Option<PathBuf>,
    /// `--may-change`, re-applied when another vault opens.
    may_change: Option<Vec<String>>,
    /// Whether clients know about the vault's resources and prompts: true when a vault was open at
    /// startup, set once they're told it opened later.
    announced: Arc<std::sync::atomic::AtomicBool>,
    /// The MCP client's name, recorded with every change in the file history.
    actor: Arc<RwLock<Option<String>>>,
    /// False for the command line's own in-process server (`Local`): its changes are the command
    /// line's, with no client to name.
    named: bool,
    /// This session's proposal token, kept across vault reopens (see `proposal_session_token`).
    proposal_session: String,
    /// Follow mode: the vault the app switched away from and the one it switched to, until the
    /// next tool call is refused once to tell the agent (see `call_tool`).
    switched: Arc<Mutex<Option<(PathBuf, PathBuf)>>>,
    tool_router: ToolRouter<Self>,
    /// `--tools`: the groups of tools this server offers; `None` for all of them.
    toolsets: Option<Vec<Toolset>>,
    /// The app's calendar subscriptions (see `subscriptions`); `None` without an app data folder.
    feeds: Option<Arc<dyn subscriptions::Feeds>>,
    /// When this server last walked the vault, and which vault (it can follow the app's).
    last_sync: Arc<Mutex<Option<(PathBuf, Instant)>>>,
}

/// The tool that explains the vault. It is offered whatever `--tools` says.
const GUIDE_TOOL: &str = "vault_guide";

/// The group a tool belongs to, for `--tools`. Total on purpose: a new tool lands in a group
/// without anyone listing it. It goes by name, so a new tool can land in the wrong one:
/// `a_server_limited_to_some_tool_sets_offers_only_those` pins each group's size, which makes
/// whoever adds a tool look at where it went.
pub(crate) fn toolset_of(tool: &str) -> Toolset {
    const WORKFLOWS: &[&str] = &[
        "list_agents",
        "get_tessera_status",
        "pause_agents",
        "resume_agents",
        "pause_agent",
        "resume_agent",
        "run_agent",
    ];
    let calendar = ["_event", "work_session", "ical", "calendar"];
    if WORKFLOWS.contains(&tool) {
        Toolset::Workflows
    } else if calendar.iter().any(|part| tool.contains(part)) {
        Toolset::Calendar
    } else if tool.contains("planner") {
        Toolset::Planner
    } else {
        Toolset::Notes
    }
}

/// Opens `root` for an agent: as the agent, with `--may-change` and the workflow run this server
/// works for. Every open (at startup, the lazy first one and each follow-mode switch) goes through
/// here. The index isn't synced: answering the handshake and quick calls mustn't wait for a walk
/// of a large vault, and the first index-backed call syncs when the app isn't keeping it current
/// (`MosaicMcp::fresh`).
pub fn open_for_agent(
    root: &std::path::Path,
    may_change: Option<&[String]>,
) -> mosaic_core::Result<Workspace> {
    let mut ws = Workspace::open(root)?
        .validating()
        .with_source(mosaic_core::history::Source::Agent);
    if let Some(only) = may_change {
        ws = ws.with_change_allowlist(only.to_vec());
    }
    // A workflow run's server stamps its run on every change, so the app can continue the run's
    // workflow chain from any note it creates (with any tool).
    if let Ok(Some(run)) = mosaic_core::tessera::parent_run_from_env() {
        ws = ws.with_run(run);
    }
    Ok(ws)
}

/// For the server's instructions: a warning when this server is older than the app, which a
/// registration pointing at a separately installed `mosaic` can be.
fn behind_note() -> Option<String> {
    let app = mosaic_core::version::app_ahead()?;
    Some(format!(
        "Note: {}. Mention it to the person.\n\n",
        mosaic_core::version::behind_note(&app)
    ))
}

/// The app's watcher marks the index every 2 s; older than this, it isn't running.
pub(crate) const APP_HEARTBEAT_AGE: Duration = Duration::from_secs(5);
/// Calls closer together than this share one walk of the vault.
const RESYNC_AFTER: Duration = Duration::from_millis(500);

/// The vault the app has open (the last one it opened), if it still exists.
fn app_vault() -> Option<PathBuf> {
    Settings::load().last_vault.filter(|p| p.is_dir())
}

impl MosaicMcp {
    pub fn new(
        ws: Option<Workspace>,
        mode: VaultMode,
        pinned: Option<PathBuf>,
        may_change: Option<Vec<String>>,
    ) -> Self {
        let proposal_session = mosaic_core::api::proposal_session_token();
        Self {
            announced: Arc::new(std::sync::atomic::AtomicBool::new(ws.is_some())),
            ws: Arc::new(RwLock::new(
                ws.map(|w| Arc::new(w.with_proposal_session(&proposal_session))),
            )),
            proposal_session,
            switched: Default::default(),
            mode,
            pinned,
            may_change,
            actor: Arc::new(RwLock::new(None)),
            named: true,
            tool_router: Self::planner_router()
                + Self::subscription_router()
                + Self::files_router()
                + Self::links_router()
                + Self::history_router()
                + Self::workflows_router(),
            toolsets: None,
            feeds: subscriptions::app_feeds(),
            last_sync: Default::default(),
        }
    }

    /// For the command line's in-process server: changes aren't stamped with a client's name.
    fn unnamed(mut self) -> Self {
        self.named = false;
        self
    }

    /// Limits the server to these groups of tools (`--tools`): the others are neither listed nor
    /// callable. The guide stays, since it is how an agent learns what the vault is.
    pub fn with_toolsets(mut self, sets: Vec<Toolset>) -> Self {
        for tool in self.tool_router.list_all() {
            if tool.name != GUIDE_TOOL && !sets.contains(&toolset_of(&tool.name)) {
                self.tool_router.remove_route(&tool.name);
            }
        }
        self.toolsets = Some(sets);
        self
    }

    /// The workspace for this call, with the folder rules read once for the whole call (see
    /// `Workspace::freeze_rules`). Only reached after `call_tool` (or another entry point) has
    /// checked that a vault is open; the slot never goes back to `None`.
    fn ws(&self) -> mosaic_core::api::RulesFrozen<Arc<Workspace>> {
        let ws = CALL_WS
            .try_with(Arc::clone)
            .ok()
            .or_else(|| self.workspace())
            .expect("entry points check for an open vault first");
        Workspace::frozen(ws)
    }

    /// The current workspace, if any. In follow mode, switches first if the app opened another
    /// vault (or opens the app's vault when none was open yet). A pinned server only ever retries
    /// its own folder.
    fn workspace(&self) -> Option<Arc<Workspace>> {
        let current = self.ws.read().unwrap_or_else(|p| p.into_inner()).clone();
        let wanted = match self.mode {
            VaultMode::FollowApp => app_vault(),
            VaultMode::Pinned if current.is_none() => self.pinned.clone(),
            VaultMode::Pinned => None,
        }
        // Compared with the open vault's root, which is canonical: a folder reached through a
        // symlink (`/var` is `/private/var` on macOS) is the same vault, not a switch.
        .map(|root| std::fs::canonicalize(&root).unwrap_or(root));
        if let Some(root) = wanted
            && current.as_ref().is_none_or(|c| root != c.vault.root())
            && let Ok(next) = open_for_agent(&root, self.may_change.as_deref())
        {
            let next = Arc::new(next.with_proposal_session(&self.proposal_session));
            if let Some(name) = self
                .actor
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .as_deref()
            {
                next.set_actor(name);
            }
            // Not synced here: the first index-backed call does it (`fresh`), unless the app's
            // watcher keeps the index current.
            let mut slot = self.ws.write().unwrap_or_else(|p| p.into_inner());
            // Another call may have switched meanwhile: keep whichever came first.
            let unchanged = match (&*slot, &current) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            };
            if !unchanged {
                return slot.clone();
            }
            if let Some(old) = &current {
                // The agent's next call is refused once, and clients relist resources and prompts.
                *self.switched.lock().unwrap_or_else(|p| p.into_inner()) =
                    Some((old.vault.root().to_path_buf(), root.clone()));
                self.announced
                    .store(false, std::sync::atomic::Ordering::SeqCst);
            }
            *slot = Some(next.clone());
            return Some(next);
        }
        current
    }

    /// The MCP client's name, recorded with every change; a vault opened later picks it up in
    /// `workspace()`.
    fn remember_actor(&self, name: String) {
        if !self.named {
            return;
        }
        if let Some(ws) = self.workspace() {
            ws.set_actor(&name);
        }
        *self.actor.write().unwrap_or_else(|p| p.into_inner()) = Some(name);
    }

    /// Opens the vault if it can be opened now. When it opens during this request, tells the
    /// client (once) that resources and prompts changed: it listed them empty before.
    async fn open_vault(&self, peer: &rmcp::Peer<RoleServer>) -> Option<Arc<Workspace>> {
        let ws = self.workspace()?;
        if !self
            .announced
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            let _ = peer.notify_resource_list_changed().await;
            let _ = peer.notify_prompt_list_changed().await;
        }
        Some(ws)
    }

    /// Why no vault is open, and what the human can do about it: returned by every tool but
    /// `vault_guide` until a vault opens.
    fn no_vault(&self) -> String {
        let message = match (&self.mode, &self.pinned) {
            (VaultMode::Pinned, Some(path)) => format!(
                "The Mosaic vault this server is pinned to ({}, from --vault or MOSAIC_VAULT) can't be opened: it was moved, renamed or isn't mounted. Ask the human to update the MCP registration: remove `--vault ...` so it follows the vault open in the Mosaic app (the command is in Mosaic › Settings › AI › Connections), or point it at the vault's current folder.",
                path.display()
            ),
            _ => "No Mosaic vault is open yet. Ask the human to open (or create) a vault in the Mosaic app; this server picks it up on the next call, without restarting.".to_string(),
        };
        let code = mosaic_core::Error::NoVault(String::new()).code();
        serde_json::json!({ "code": code, "message": message }).to_string()
    }

    /// A warning when a pinned vault isn't the one the human is looking at in the app.
    fn mismatch_note(&self) -> Option<String> {
        if self.mode != VaultMode::Pinned {
            return None;
        }
        let root = self.workspace()?.vault.root().to_path_buf();
        let app = app_vault()?;
        (app != root).then(|| {
            format!(
                "Note: this server is pinned to the vault {} (--vault), but the Mosaic app has {} open. Files you write may not be where the human is looking; mention it to them.\n\n",
                root.display(),
                app.display()
            )
        })
    }

    /// Picks up changes made by the app or other tools before answering index-backed questions.
    /// Skipped while the app's watcher keeps this index current, and right after the last walk
    /// (an agent's burst of calls), so a call costs a walk of the vault only when it's needed.
    fn fresh(&self) {
        let ws = self.ws();
        if ws.index().watched_within(APP_HEARTBEAT_AGE) {
            return;
        }
        let mut last = self.last_sync.lock().unwrap_or_else(|p| p.into_inner());
        if last
            .as_ref()
            .is_some_and(|(root, at)| root == ws.vault.root() && at.elapsed() < RESYNC_AFTER)
        {
            return;
        }
        if ws.sync(|_, _| {}).is_ok() {
            *last = Some((ws.vault.root().to_path_buf(), Instant::now()));
        }
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for MosaicMcp {
    /// Every tool is listed even without a vault, so clients connect and the agent learns why
    /// calls fail (`no_vault`). `vault_guide` needs no vault.
    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, ErrorData> {
        // Clients that skip `initialize` (the stateless lifecycle) name themselves on each request.
        if self
            .actor
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .is_none()
            && let Some(info) = context.meta.client_info()
        {
            self.remember_actor(info.name);
        }
        // The vault is resolved once per call: every `ws()` in the tool uses this one, so a call
        // can't act on two vaults when the person switches in the app while it runs.
        let opened = if request.name == "vault_guide" {
            None
        } else {
            match self.open_vault(&context.peer).await {
                Some(ws) => Some(ws),
                None => {
                    return Ok(
                        CallToolResult::error(vec![ContentBlock::text(self.no_vault())]).into(),
                    );
                }
            }
        };
        // The person switched vaults in the app since the agent's last call: refuse this one call,
        // so a change meant for the old vault isn't made in the new one without the agent knowing.
        if request.name != "vault_guide"
            && let Some((from, to)) = self
                .switched
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
        {
            return Ok(
                CallToolResult::error(vec![ContentBlock::text(vault_changed(&from, &to))]).into(),
            );
        }
        // Each call runs on the blocking pool (tools do synchronous file and index work) and a
        // panic becomes an error result, so the client gets an answer instead of waiting forever.
        let server = self.clone();
        let tool = request.name.to_string();
        let runtime = tokio::runtime::Handle::current();
        let started = Instant::now();
        let answer = contained(&tool, move || {
            runtime.block_on(async {
                let tcc =
                    rmcp::handler::server::tool::ToolCallContext::new(&server, request, context);
                let call = server.tool_router.call(tcc);
                match opened {
                    Some(ws) => CALL_WS.scope(ws, call).await,
                    None => call.await,
                }
            })
        })
        .await;
        let failed = match &answer {
            Ok(CallToolResponse::Complete(done)) => done.is_error.unwrap_or(false),
            Ok(_) => false,
            Err(_) => true,
        };
        logging::record_call(&tool, started.elapsed(), failed);
        answer
    }

    /// Every note as an MCP resource (`mosaic:///Folder/Note.md`), so clients can attach notes as
    /// context without a tool call. Hidden folders (Settings › AI) are left out.
    async fn list_resources(
        &self,
        request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListResourcesResult, ErrorData> {
        // The cursor is how many notes earlier pages listed.
        let skip = match request.and_then(|r| r.cursor) {
            Some(cursor) => cursor.parse::<usize>().map_err(|_| {
                ErrorData::invalid_params(format!("unknown cursor {cursor:?}"), None)
            })?,
            None => 0,
        };
        if self.open_vault(&context.peer).await.is_none() {
            return Ok(ListResourcesResult::with_all_items(vec![]));
        }
        let entries = self
            .ws()
            .files
            .list("", true)
            .map_err(|e| ErrorData::internal_error(e.to_string(), None))?;
        let notes: Vec<_> = entries
            .into_iter()
            .filter(|e| !e.is_dir && e.path.to_lowercase().ends_with(".md"))
            .collect();
        let more = notes.len() > skip + MAX_RESOURCES;
        let resources = notes
            .into_iter()
            .skip(skip)
            .take(MAX_RESOURCES)
            .map(|e| {
                let title = e.name.strip_suffix(".md").unwrap_or(&e.name).to_string();
                Resource::new(resource_uri(&e.path), e.path.clone())
                    .with_title(title)
                    .with_mime_type("text/markdown")
                    .with_size(e.size)
            })
            .collect();
        let mut page = ListResourcesResult::with_all_items(resources);
        page.next_cursor = more.then(|| (skip + MAX_RESOURCES).to_string());
        Ok(page)
    }

    async fn read_resource(
        &self,
        request: ReadResourceRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<ReadResourceResponse, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Err(ErrorData::resource_not_found(self.no_vault(), None));
        }
        let path = resource_path(&request.uri).ok_or_else(|| {
            ErrorData::invalid_params(format!("not a Mosaic note URI: {}", request.uri), None)
        })?;
        let file = self
            .ws()
            .files
            .read(&path)
            .map_err(|e| ErrorData::resource_not_found(e.to_string(), None))?;
        let text = file
            .content
            .ok_or_else(|| ErrorData::invalid_params(format!("{path} isn't a text file"), None))?;
        Ok(ReadResourceResult::new(vec![
            ResourceContents::text(text, request.uri).with_mime_type("text/markdown"),
        ])
        .into())
    }

    /// Every agent in `Agents/` as a prompt: in Claude Code, `/mosaic:<name>` starts it.
    async fn list_prompts(
        &self,
        _request: Option<PaginatedRequestParams>,
        context: RequestContext<RoleServer>,
    ) -> Result<ListPromptsResult, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Ok(ListPromptsResult::with_all_items(vec![]));
        }
        let agents = self
            .ws()
            .agents()
            .map_err(|e| ErrorData::internal_error(e.to_string(), None))?;
        let prompts = agents
            .into_iter()
            .map(|a| {
                let mut arg = PromptArgument::new("request");
                arg.description = Some("Anything to add for this run (optional)".into());
                arg.required = Some(false);
                let mut p = Prompt::new(a.name, Some(a.description), Some(vec![arg]));
                p.title = Some(a.title);
                p
            })
            .collect();
        Ok(ListPromptsResult::with_all_items(prompts))
    }

    async fn get_prompt(
        &self,
        request: GetPromptRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<GetPromptResponse, ErrorData> {
        if self.open_vault(&context.peer).await.is_none() {
            return Err(ErrorData::invalid_params(self.no_vault(), None));
        }
        let agent = self
            .ws()
            .agent(&request.name)
            .map_err(|e| ErrorData::invalid_params(e.to_string(), None))?;
        let extra = request
            .arguments
            .as_ref()
            .and_then(|a| a.get("request"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let text = mosaic_core::agents::agent_prompt(&agent, extra.as_deref());
        Ok(
            GetPromptResult::new(vec![PromptMessage::new_text(Role::User, text)])
                .with_description(agent.description)
                .into(),
        )
    }

    /// Remembers the client's name (e.g. "claude-code") for the file history and activity log.
    async fn initialize(
        &self,
        request: InitializeRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<InitializeResult, ErrorData> {
        self.remember_actor(request.client_info.name.clone());
        context.peer.set_peer_info(request.clone());
        self.negotiate_initialize(&request)
    }

    fn get_info(&self) -> ServerConfig {
        let root = self
            .workspace()
            .map(|ws| ws.vault.root().display().to_string());
        let which = match (self.mode, root) {
            (VaultMode::FollowApp, Some(root)) => format!(
                "the vault open in the Mosaic app (now {root}; it follows when the human switches vaults, and the first call after a switch fails once with code vault_changed so you can check it was meant for the new vault)"
            ),
            (VaultMode::FollowApp, None) => "the vault open in the Mosaic app (none is open yet: until the human opens one, tools explain what to do)".to_string(),
            (VaultMode::Pinned, Some(root)) => format!("the Mosaic vault at {root}"),
            (VaultMode::Pinned, None) => format!(
                "the Mosaic vault at {} (it can't be opened now: tools explain what to do)",
                self.pinned.as_deref().unwrap_or(std::path::Path::new("?")).display()
            ),
        };
        // An agent asked for something this registration left out should say so, not guess.
        let limited = match &self.toolsets {
            Some(sets) if sets.len() < Toolset::ALL.len() => format!(
                " This connection offers only some of Mosaic's tools ({}); if the person asks for something else (the others are {}), tell them it is turned off in Mosaic › AI › Connections.",
                sets.iter().map(|s| s.name()).collect::<Vec<_>>().join(", "),
                Toolset::ALL
                    .iter()
                    .filter(|s| !sets.contains(s))
                    .map(|s| s.name())
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
            _ => String::new(),
        };
        ServerConfig::new(ServerCapabilities::builder()
                .enable_tools()
                .enable_resources()
                .enable_resources_list_changed()
                .enable_prompts()
                .enable_prompts_list_changed()
                .build())
            .with_server_info(Implementation::new("mosaic", env!("CARGO_PKG_VERSION")))
            .with_instructions(format!(
                "{}Tools for {which}: an Obsidian-compatible folder of Markdown notes, canvases, charts and diagrams that a human reads in the Mosaic app. Call vault_guide once for the conventions, and again with a topic (notes, canvas, workflows, planner) before that kind of work. Use vault-relative paths; read (or outline) before editing, prefer patch_file, and pass expected_hash to avoid overwriting the human's edits.{limited}",
                [self.mismatch_note(), behind_note()]
                    .into_iter()
                    .flatten()
                    .collect::<String>()
            ))
    }
}

/// Runs one tool call on the blocking pool; a panic in it is answered with `internal_failure`.
async fn contained(
    tool: &str,
    work: impl FnOnce() -> Result<CallToolResponse, ErrorData> + Send + 'static,
) -> Result<CallToolResponse, ErrorData> {
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result,
        Err(_) => Ok(internal_failure(tool).into()),
    }
}

/// Serves even when no vault can be opened (`ws` is `None`): a client that can't complete the
/// handshake only reports "failed to connect", while tools can tell the agent what's wrong.
pub async fn serve(
    ws: Option<Workspace>,
    mode: VaultMode,
    pinned: Option<PathBuf>,
    may_change: Option<Vec<String>>,
    toolsets: Option<Vec<Toolset>>,
) -> anyhow::Result<()> {
    let mut server = MosaicMcp::new(ws, mode, pinned, may_change);
    if let Some(sets) = toolsets {
        server = server.with_toolsets(sets);
    }
    let service = server
        .serve(
            rmcp::transport::async_rw::AsyncRwTransport::new_server(
                tokio::io::stdin(),
                tokio::io::stdout(),
            )
            .with_max_line_length(MAX_MESSAGE_BYTES),
        )
        .await?;
    service.waiting().await?;
    Ok(())
}

#[cfg(test)]
mod tests;
