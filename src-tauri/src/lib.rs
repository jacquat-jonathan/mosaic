//! Tauri front end: every command is a thin mapping onto `mosaic_core::Workspace`.

mod assets;
mod backup;
mod calendar_subscriptions;
mod calendar_sync;
mod capture;
mod chat;
#[cfg(test)]
mod contract_tests;
mod drag_out;
mod html_preview;
mod http;
mod indexing;
mod interface_language;
mod menu;
#[cfg(feature = "native-smoke")]
mod native_smoke;
mod navigation;
mod note_windows;
mod open_notes;
mod planner;
mod quit;
mod spellcheck;
mod surface;
mod tessera;
mod update;
mod window_state;

use mosaic_core::api::{
    Mention, OperationUndone, Outline, Renamed, ReplacePreview, ReplaceSelection, Replaced,
    TagFile, TagRenamePreview, TagRenamed, Trashed,
};
use mosaic_core::history::{UnfinishedRename, Version};
use mosaic_core::index::{Backlink, LinkGraph, SearchHit, TagCount};
use mosaic_core::replace::ReplaceQuery;
use mosaic_core::settings::{AgentRule, Settings};
use mosaic_core::vault_state::VaultState;
use mosaic_core::{Entry, Error, FileContent, Workspace, Written};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

type CmdResult<T> = Result<T, Error>;

#[derive(Default)]
pub(crate) struct AppState {
    ws: RwLock<Option<(Arc<Workspace>, VaultSession)>>,
    activation: Mutex<()>,
    assets: assets::AssetState,
    generation: AtomicU64,
    watcher: Mutex<Option<indexing::Monitor>>,
    /// Reports proposals and history written by agents (MCP servers, the CLI) as `history-changed`.
    history_watcher: Mutex<Option<mosaic_core::watch::Watcher>>,
    /// Reports planner writes made by agents or other Mosaic processes as `planner-changed`.
    planner_watcher: Mutex<Option<mosaic_core::watch::Watcher>>,
    settings_watcher: Mutex<Option<mosaic_core::watch::Watcher>>,
    /// Calendar accounts: which passes run, and the sign-in that waits for the browser.
    pub(crate) calendar_sync: calendar_sync::SyncState,
}

impl AppState {
    pub(crate) fn get(&self) -> CmdResult<Arc<Workspace>> {
        self.ws
            .read()
            .expect("workspace lock poisoned")
            .as_ref()
            .map(|(ws, _)| ws.clone())
            .ok_or_else(Error::no_vault)
    }

    /// The open workspace, if it is still the activation `generation` the request was made for.
    /// Relative paths and per-vault ids (proposals, versions, moves) mean nothing in another vault.
    pub(crate) fn get_for(&self, generation: &str) -> CmdResult<Arc<Workspace>> {
        let active = self.ws.read().expect("workspace lock poisoned");
        let (ws, session) = active.as_ref().ok_or_else(Error::no_vault)?;
        if session.generation != generation {
            return Err(Error::StaleSession);
        }
        Ok(ws.clone())
    }

    /// The activation that is open now (`VaultSession::generation`).
    pub(crate) fn generation(&self) -> CmdResult<String> {
        let active = self.ws.read().expect("workspace lock poisoned");
        let (_, session) = active.as_ref().ok_or_else(Error::no_vault)?;
        Ok(session.generation.clone())
    }

    fn install(&self, ws: Arc<Workspace>) -> VaultSession {
        let mut active = self.ws.write().expect("workspace lock poisoned");
        self.generation.fetch_add(1, Ordering::SeqCst);
        let session = VaultSession {
            vault_id: mosaic_core::vault_id::peek(ws.vault.root())
                .ok()
                .flatten()
                .map(|identity| identity.id),
            root: ws.vault.root().display().to_string(),
            generation: self.generation.load(Ordering::SeqCst).to_string(),
        };
        self.assets.activate(ws.vault.root(), &session.generation);
        *active = Some((ws.clone(), session.clone()));
        session
    }

    pub(crate) fn session_for(&self, ws: &Arc<Workspace>) -> Option<VaultSession> {
        let active = self.ws.read().expect("workspace lock poisoned");
        active
            .as_ref()
            .filter(|(current, _)| Arc::ptr_eq(current, ws))
            .map(|(_, session)| session.clone())
    }

    /// [`AppState::session_for`] that never panics: `None` also when the lock is poisoned. For
    /// code that runs while a panic unwinds, where a second panic aborts the app.
    pub(crate) fn session_for_unwinding(&self, ws: &Arc<Workspace>) -> Option<VaultSession> {
        let active = self.ws.read().ok()?;
        active
            .as_ref()
            .filter(|(current, _)| Arc::ptr_eq(current, ws))
            .map(|(_, session)| session.clone())
    }
}

/// Persistent identity follows vault moves; generation distinguishes every activation, including A → B → A.
#[derive(Serialize, Clone, specta::Type)]
pub(crate) struct VaultSession {
    /// Absent only when this vault cannot persist its identity (notes remain usable).
    vault_id: Option<String>,
    root: String,
    generation: String,
}

#[cfg(test)]
impl VaultSession {
    /// The session the in-memory UI mock reports; shared wire fixtures use it on both sides.
    pub(crate) fn mock() -> Self {
        Self {
            vault_id: Some("mock-vault".into()),
            root: "/mock/vault".into(),
            generation: "0".into(),
        }
    }
}

#[derive(Serialize, Clone)]
struct VaultChanges {
    session: VaultSession,
    #[serde(flatten)]
    changes: mosaic_core::watch::Changes,
}

#[derive(Serialize, Clone, specta::Type)]
struct VaultInfo {
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<VaultSession>,
    root: String,
    name: String,
    /// Set when undo history and proposals can't be saved for this vault (shown as a banner).
    #[serde(skip_serializing_if = "Option::is_none")]
    history_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    planner_unavailable: Option<mosaic_core::planner::PlannerUnavailable>,
    /// Set when this Mac has no folder rules for AI of its own for a vault that existed before
    /// (another Mac, a copy, a restore): shown as a banner until the person sets them.
    #[serde(skip_serializing_if = "Option::is_none")]
    rules_unconfirmed: Option<bool>,
}

#[derive(Serialize, Clone)]
struct IndexProgress {
    session: VaultSession,
    done: usize,
    total: usize,
    finished: bool,
    failed: bool,
}

fn info(ws: &Workspace) -> VaultInfo {
    let root = ws.vault.root();
    VaultInfo {
        session: None,
        root: root.display().to_string(),
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        history_warning: ws.history_warning(),
        planner_unavailable: ws.planner.unavailable(),
        rules_unconfirmed: VaultState::peek(root)
            .ok()
            .flatten()
            .is_some_and(|state| state.rules_unconfirmed())
            .then_some(true),
    }
}

#[tauri::command(async)]
#[specta::specta]
fn open_vault(app: AppHandle, state: State<AppState>, path: String) -> CmdResult<VaultInfo> {
    let ws = Workspace::open(&path)?;
    activate(app, &state, ws)
}

/// Creates `<parent>/<name>` as a new, empty vault folder. The UI then opens it with `open_vault`.
#[tauri::command(async)]
#[specta::specta]
fn create_vault(parent: String, name: String) -> CmdResult<VaultInfo> {
    let vault = mosaic_core::Vault::create_new(&parent, &name)?;
    let root = vault.root();
    Ok(VaultInfo {
        session: None,
        root: root.display().to_string(),
        name: root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        history_warning: None,
        planner_unavailable: None,
        rules_unconfirmed: None,
    })
}

/// Makes `ws` the open vault: remembers it, starts the watcher and indexes in the background.
fn activate(app: AppHandle, state: &AppState, ws: Workspace) -> CmdResult<VaultInfo> {
    let _activation = state.activation.lock().expect("activation lock poisoned");
    let ws = Arc::new(ws);
    // Note windows of the vault that was open before are gone by now (the main window had them
    // save and close first). One that is still open was never asked: the switch is refused
    // rather than its note dropped. Those of this vault, reconnected, take the new activation.
    note_windows::leave_for(&app, &ws.vault.root().display().to_string())?;
    let session = state.install(ws.clone());
    // A place chosen in the backup's save dialog was chosen for the vault that was open then.
    if let Some(destinations) = app.try_state::<backup::BackupDestinations>() {
        destinations.forget();
    }
    note_windows::vault_activated(&app, &session.root);
    if let Err(e) = Settings::update(|settings| {
        settings.remember_vault(ws.vault.root().to_path_buf());
        true
    }) {
        mosaic_core::diag::record("activation", "remember_vault_failed", &e.to_string());
    }
    // Moves this vault's rules, bookmarks and scheduler state out of settings.json the first time.
    if let Err(e) = VaultState::open(ws.vault.root()) {
        mosaic_core::diag::record("activation", "vault_state_failed", &e.to_string());
    }
    // Ruled folders there now count as seen: one renamed in Finder later keeps agents out.
    ws.remember_rule_folders();
    let history_events = app.clone();
    let history_session = session.clone();
    *state.history_watcher.lock().expect("watcher lock poisoned") =
        mosaic_core::watch::watch_history(ws.vault.root(), move || {
            let _ = history_events.emit("history-changed", &history_session);
        })
        .ok()
        .flatten();
    let mut out = info(&ws);
    let planner_events = app.clone();
    let planner_ws = ws.clone();
    *state.planner_watcher.lock().expect("watcher lock poisoned") =
        if out.planner_unavailable.is_none() {
            mosaic_core::watch::watch_planner(ws.vault.root(), move || {
                planner::changed_on_disk(&planner_events, &planner_ws);
            })
            .ok()
        } else {
            None
        };
    out.session = Some(session.clone());
    tessera::reset_events(&app, &ws);
    tessera::start_scheduler(app.clone());

    // One owner handles startup, errors and bounded reconciliation. Every callback checks the
    // active Workspace, so dropping the monitor on switch cannot publish late old-vault results.
    let events = app.clone();
    let event_ws = ws.clone();
    let event_session = session.clone();
    let progress_app = app.clone();
    let progress_ws = ws.clone();
    let progress_session = session.clone();
    let health_ws = ws.clone();
    let health_session = session.clone();
    let monitor = indexing::start(
        ws,
        move |changes| {
            if !is_active(&events, &event_ws) {
                return;
            }
            tessera::vault_changed(&events, &event_ws, &changes.paths);
            // Moves made by an agent or the CLI, and notes a window deleted that are there again.
            note_windows::vault_changed(&events, event_ws.vault.root(), &changes);
            let _ = events.emit(
                "vault-changed",
                VaultChanges {
                    session: event_session.clone(),
                    changes,
                },
            );
        },
        move |done, total, finished, failed| {
            if is_active(&progress_app, &progress_ws) {
                let _ = progress_app.emit(
                    "index-progress",
                    IndexProgress {
                        session: progress_session.clone(),
                        done,
                        total,
                        finished,
                        failed,
                    },
                );
            }
        },
        move |health| {
            if is_active(&app, &health_ws) {
                let _ = app.emit(
                    "index-health",
                    IndexHealthEvent {
                        session: health_session.clone(),
                        root: health_ws.vault.root().display().to_string(),
                        health,
                    },
                );
            }
        },
    );
    *state.watcher.lock().expect("watcher lock poisoned") = Some(monitor);
    Ok(out)
}

fn is_active(app: &AppHandle, ws: &Arc<Workspace>) -> bool {
    app.state::<AppState>()
        .get()
        .is_ok_and(|active| Arc::ptr_eq(&active, ws))
}

#[derive(Serialize, Clone)]
struct IndexHealthEvent {
    session: VaultSession,
    root: String,
    health: mosaic_core::index_health::IndexHealth,
}

#[tauri::command(async)]
#[specta::specta]
fn index_health(
    state: State<AppState>,
    generation: String,
) -> CmdResult<mosaic_core::index_health::IndexHealth> {
    Ok(state.get_for(&generation)?.index_health())
}

/// Requests an asynchronous full reindex. Does not reopen the vault or replace editor buffers.
#[tauri::command(async)]
#[specta::specta]
fn rebuild_index(state: State<AppState>, generation: String) -> CmdResult<()> {
    // Held while the rebuild is requested, so the watcher still belongs to this activation.
    let ws = state.ws.read().expect("workspace lock poisoned");
    match ws.as_ref() {
        None => return Err(Error::no_vault()),
        Some((_, session)) if session.generation != generation => {
            return Err(Error::StaleSession);
        }
        Some(_) => {}
    }
    state
        .watcher
        .lock()
        .expect("watcher lock poisoned")
        .as_ref()
        .ok_or_else(|| Error::Invalid("index watcher is unavailable; reconnect the vault".into()))?
        .request_rebuild();
    Ok(())
}

#[derive(Serialize, specta::Type)]
struct RecentVault {
    root: String,
    name: String,
    /// False when the folder is gone (deleted, or on an unplugged disk).
    exists: bool,
}

#[tauri::command(async)]
#[specta::specta]
fn recent_vaults() -> Vec<RecentVault> {
    Settings::load()
        .recent_vaults
        .into_iter()
        .map(|p| RecentVault {
            name: p
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default(),
            exists: p.is_dir(),
            root: p.display().to_string(),
        })
        .collect()
}

#[tauri::command(async)]
#[specta::specta]
fn forget_vault(path: String) -> CmdResult<()> {
    Settings::update(|settings| {
        settings.forget_vault(std::path::Path::new(&path));
        true
    })
    .map_err(|e| Error::Io { path, source: e })
}

#[tauri::command(async)]
#[specta::specta]
fn get_bookmarks(state: State<AppState>) -> CmdResult<Vec<String>> {
    VaultState::open(state.get()?.vault.root())?.bookmarks()
}

#[tauri::command(async)]
#[specta::specta]
fn get_agent_rules(state: State<AppState>) -> CmdResult<Vec<AgentRule>> {
    VaultState::open(state.get()?.vault.root())?.rules()
}

#[tauri::command(async)]
#[specta::specta]
fn set_agent_rules(
    state: State<AppState>,
    rules: Vec<AgentRule>,
    generation: String,
) -> CmdResult<()> {
    let ws = state.get_for(&generation)?;
    VaultState::open(ws.vault.root())?.set_rules(rules)?;
    // A ruled folder that disappears from now on keeps agents out.
    ws.remember_rule_folders();
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
fn set_bookmarks(state: State<AppState>, paths: Vec<String>, generation: String) -> CmdResult<()> {
    VaultState::open(state.get_for(&generation)?.vault.root())?.update_bookmarks(|list| {
        *list = paths;
        true
    })
}

/// Bookmarks all of `paths`, or removes them all when each is already bookmarked, in one update
/// of the stored list, and returns it (`FileService::toggle_bookmarks`).
#[tauri::command(async)]
#[specta::specta]
fn toggle_bookmarks(
    state: State<AppState>,
    paths: Vec<String>,
    generation: String,
) -> CmdResult<Vec<String>> {
    state.get_for(&generation)?.files.toggle_bookmarks(&paths)
}

#[tauri::command(async)]
#[specta::specta]
fn copy_path(
    state: State<AppState>,
    from: String,
    to: String,
    generation: String,
) -> CmdResult<Written> {
    state.get_for(&generation)?.files.copy(&from, &to)
}

/// Adds a file dropped from Finder. The bytes come as the raw request body (no JSON round trip for
/// large images); the vault path comes URI-encoded in the `x-path` header, the activation it was
/// made for in `x-generation`.
#[tauri::command(async)]
fn import_file(state: State<AppState>, request: tauri::ipc::Request<'_>) -> CmdResult<Written> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(Error::Invalid("import_file expects raw bytes".into()));
    };
    let path = request
        .headers()
        .get("x-path")
        .and_then(|v| v.to_str().ok())
        .and_then(percent_decode)
        .ok_or_else(|| Error::Invalid("import_file needs an x-path header".into()))?;
    let generation = request
        .headers()
        .get("x-generation")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| Error::Invalid("import_file needs an x-generation header".into()))?;
    state.get_for(generation)?.files.import(&path, bytes)
}

/// Undoes JavaScript's `encodeURIComponent`.
fn percent_decode(s: &str) -> Option<String> {
    let mut out = Vec::with_capacity(s.len());
    let mut bytes = s.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex = [bytes.next()?, bytes.next()?];
            out.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            out.push(b);
        }
    }
    String::from_utf8(out).ok()
}

#[tauri::command(async)]
#[specta::specta]
fn current_vault(state: State<AppState>) -> Option<VaultInfo> {
    state.get().ok().map(|ws| {
        let mut out = info(&ws);
        out.session = state.session_for(&ws);
        out
    })
}

#[tauri::command(async)]
#[specta::specta]
fn last_vault() -> Option<PathBuf> {
    Settings::load().last_vault.filter(|p| p.is_dir())
}

#[tauri::command(async)]
#[specta::specta]
fn list_dir(
    state: State<AppState>,
    dir: String,
    recursive: bool,
    include_hidden: bool,
    as_tree: bool,
) -> CmdResult<Vec<Entry>> {
    let ws = state.get()?;
    let hidden = include_hidden && ws.vault_preferences()?.show_hidden_files;
    if as_tree {
        // A folder as the whole listing has it: what the tree is patched with.
        ws.files.list_tree(&dir, recursive, hidden)
    } else if hidden {
        ws.files.list_with_hidden(&dir, recursive)
    } else {
        ws.files.list(&dir, recursive)
    }
}

/// A hidden file (`.claude/settings.json`) for view-only display, while "Show hidden files and
/// folders" is on. The MCP server and CLI have no such command.
#[tauri::command(async)]
#[specta::specta]
fn read_hidden_file(state: State<AppState>, path: String) -> CmdResult<FileContent> {
    let ws = state.get()?;
    if !ws.vault_preferences()?.show_hidden_files {
        return Err(Error::Denied(
            "Turn on Show hidden files and folders in Settings to view hidden files".into(),
        ));
    }
    ws.files.read_hidden(&path)
}

#[tauri::command(async)]
#[specta::specta]
fn read_file(state: State<AppState>, path: String) -> CmdResult<FileContent> {
    state.get()?.files.read(&path)
}

#[tauri::command(async)]
#[specta::specta]
fn create_file(
    state: State<AppState>,
    path: String,
    content: String,
    generation: String,
) -> CmdResult<Written> {
    state.get_for(&generation)?.files.create(&path, &content)
}

#[tauri::command(async)]
#[specta::specta]
fn template_config(state: State<AppState>) -> CmdResult<mosaic_core::templates::TemplateConfig> {
    state.get()?.template_config()
}
#[tauri::command(async)]
#[specta::specta]
fn vault_preferences(
    state: State<AppState>,
) -> CmdResult<mosaic_core::preferences::VaultPreferences> {
    state.get()?.vault_preferences()
}
#[tauri::command(async)]
#[specta::specta]
fn set_vault_preferences(
    state: State<AppState>,
    patch: JsonValue,
    generation: String,
) -> CmdResult<()> {
    let JsonValue(patch) = patch;
    state.get_for(&generation)?.set_vault_preferences(patch)
}
#[tauri::command(async)]
#[specta::specta]
fn set_template_config(
    state: State<AppState>,
    config: mosaic_core::templates::TemplateConfig,
    generation: String,
) -> CmdResult<()> {
    state.get_for(&generation)?.set_template_config(config)
}
#[tauri::command(async)]
#[specta::specta]
fn list_templates(
    state: State<AppState>,
    path: Option<String>,
) -> CmdResult<mosaic_core::templates::TemplateList> {
    state.get()?.list_templates(path.as_deref())
}
#[tauri::command(async)]
#[specta::specta]
fn render_template(
    state: State<AppState>,
    request: mosaic_core::templates::TemplateRequest,
) -> CmdResult<mosaic_core::templates::TemplatePreview> {
    state.get()?.render_template(&request)
}
#[tauri::command(async)]
#[specta::specta]
fn create_note(
    state: State<AppState>,
    request: mosaic_core::templates::TemplateRequest,
    generation: String,
) -> CmdResult<mosaic_core::templates::CreatedNote> {
    state.get_for(&generation)?.create_note(&request)
}
#[tauri::command(async)]
#[specta::specta]
fn template_starters() -> Vec<(&'static str, &'static str)> {
    mosaic_core::templates::STARTERS.to_vec()
}

#[tauri::command(async)]
#[specta::specta]
fn write_file(
    state: State<AppState>,
    path: String,
    content: String,
    expected_hash: Option<String>,
    generation: String,
) -> CmdResult<Written> {
    state
        .get_for(&generation)?
        .files
        .write(&path, &content, expected_hash.as_deref())
}

/// Adds text at the end of a note (on a new line), creating the note if it's missing: quick capture.
#[tauri::command(async)]
#[specta::specta]
fn append_file(
    state: State<AppState>,
    path: String,
    content: String,
    generation: String,
) -> CmdResult<Written> {
    state.get_for(&generation)?.files.append(&path, &content)
}

#[tauri::command(async)]
#[specta::specta]
fn make_dir(state: State<AppState>, path: String, generation: String) -> CmdResult<()> {
    state.get_for(&generation)?.files.mkdir(&path)
}

#[tauri::command(async)]
#[specta::specta]
fn rename_path(
    app: AppHandle,
    state: State<AppState>,
    from: String,
    to: String,
    generation: String,
) -> CmdResult<Renamed> {
    let ws = state.get_for(&generation)?;
    // From here until its windows were told, the file is missing under its old name: a note
    // window that notices first (the watcher is quick, rewriting links is not) must not take
    // it for deleted. Named as the vault lists it, which is how windows know their files.
    let was = ws.vault.spelled(&from).unwrap_or_else(|_| from.clone());
    let moving = note_windows::moving(&app, &was);
    let renamed = ws.files.rename(&from, &to, true)?;
    tessera::follow_move(&app, &ws, &from, &renamed.path);
    moving.done(&renamed.path);
    Ok(renamed)
}

/// Moves whose link rewrites didn't all finish; the app offers **Fix links** for each.
#[tauri::command(async)]
#[specta::specta]
fn unfinished_renames(state: State<AppState>) -> CmdResult<Vec<UnfinishedRename>> {
    state.get()?.files.unfinished_renames()
}

#[tauri::command(async)]
#[specta::specta]
fn fix_links(state: State<AppState>, id: i64, generation: String) -> CmdResult<Renamed> {
    state.get_for(&generation)?.files.fix_links(id)
}

/// Moves a file or folder to the Trash; `Trashed::operation` undoes it (`undo_operation`).
#[tauri::command(async)]
#[specta::specta]
fn delete_path<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<Trashed> {
    let trashed = state.get_for(&generation)?.files.trash(&[path])?;
    // A note window that deletes its note closes: the main window offers the Undo instead.
    note_windows::trashed(window.app_handle(), window.label(), &trashed);
    Ok(trashed)
}

/// Moves several files and folders to the Trash as one deletion, undone at once.
#[tauri::command(async)]
#[specta::specta]
fn delete_paths(
    state: State<AppState>,
    paths: Vec<String>,
    generation: String,
) -> CmdResult<Trashed> {
    state.get_for(&generation)?.files.trash(&paths)
}

/// Opens the macOS print dialog for the window ("Save as PDF" is in it). The UI shows only the
/// print preview when printing, through print CSS.
#[tauri::command]
#[specta::specta]
fn print_window(window: tauri::WebviewWindow) -> CmdResult<()> {
    window
        .print()
        .map_err(|e| Error::Invalid(format!("couldn't print: {e}")))
}

#[tauri::command(async)]
#[specta::specta]
fn unlinked_mentions(state: State<AppState>, path: String) -> CmdResult<Vec<Mention>> {
    state.get()?.links.unlinked_mentions(&path, 30)
}

#[tauri::command(async)]
#[specta::specta]
fn similar_notes(
    state: State<AppState>,
    path: String,
    limit: Option<usize>,
) -> CmdResult<Vec<mosaic_core::index::SimilarNote>> {
    state.get()?.links.similar_notes(&path, limit.unwrap_or(10))
}

#[tauri::command(async)]
#[specta::specta]
fn link_mention(
    state: State<AppState>,
    source: String,
    line: usize,
    text: String,
    target: String,
    generation: String,
) -> CmdResult<Written> {
    state
        .get_for(&generation)?
        .links
        .link_mention(&source, line, &text, &target)
}

#[tauri::command(async)]
#[specta::specta]
fn file_history(state: State<AppState>, path: String) -> CmdResult<Vec<Version>> {
    state.get()?.files.history(&path, 50)
}

#[tauri::command(async)]
#[specta::specta]
fn version_content(state: State<AppState>, id: i64) -> CmdResult<String> {
    state.get()?.files.version_content(id)
}

#[tauri::command(async)]
#[specta::specta]
fn restore_version(
    state: State<AppState>,
    path: String,
    id: i64,
    expected_hash: Option<String>,
    generation: String,
) -> CmdResult<Written> {
    state
        .get_for(&generation)?
        .files
        .restore(&path, id, expected_hash.as_deref())
}

#[tauri::command(async)]
#[specta::specta]
fn ai_activity(state: State<AppState>, limit: Option<usize>) -> CmdResult<Vec<Version>> {
    state.get()?.files.activity(limit.unwrap_or(200))
}

#[tauri::command(async)]
#[specta::specta]
fn undo_change(state: State<AppState>, id: i64, generation: String) -> CmdResult<String> {
    state.get_for(&generation)?.files.undo(id)
}

#[tauri::command(async)]
#[specta::specta]
fn absolute_path(state: State<AppState>, path: String) -> CmdResult<String> {
    Ok(state.get()?.vault.resolve(&path)?.display().to_string())
}

/// Opens a file of the open vault with its default macOS app. The webview has no general
/// "open path" permission: programs, installers and folders are refused (`Vault::openable`).
#[tauri::command(async)]
#[specta::specta]
fn open_in_default_app(app: AppHandle, state: State<AppState>, path: String) -> CmdResult<()> {
    let abs = state.get()?.vault.openable(&path)?;
    app.opener()
        .open_path(abs.display().to_string(), None::<&str>)
        .map_err(|error| Error::Invalid(format!("Couldn't open {path}: {error}")))
}

/// Shows a file or folder of the open vault (or the vault itself, with `""`) in Finder. The
/// webview has no general reveal permission, so it can't point Finder outside the vault.
#[tauri::command(async)]
#[specta::specta]
fn reveal_in_finder(app: AppHandle, state: State<AppState>, path: String) -> CmdResult<()> {
    let abs = state.get()?.vault.resolve(&path)?;
    app.opener()
        .reveal_item_in_dir(&abs)
        .map_err(|error| Error::Invalid(format!("Couldn't show {path} in Finder: {error}")))
}

#[tauri::command(async)]
#[specta::specta]
fn search(
    state: State<AppState>,
    query: String,
    limit: Option<usize>,
    offset: Option<usize>,
) -> CmdResult<Vec<SearchHit>> {
    // A later page skips `offset` hits; past `SEARCH_OFFSET_MAX` the core asks for a narrower search.
    state
        .get()?
        .search_page(&query, offset.unwrap_or(0), limit.unwrap_or(50))
}

#[tauri::command(async)]
#[specta::specta]
fn proposals(
    state: State<AppState>,
    include_decided: Option<bool>,
) -> CmdResult<Vec<mosaic_core::review::Proposal>> {
    state
        .get()?
        .review()
        .list(include_decided.unwrap_or(false), 200)
}

#[tauri::command(async)]
#[specta::specta]
fn proposal_content(state: State<AppState>, id: i64) -> CmdResult<Option<String>> {
    state.get()?.review().content(id)
}

#[tauri::command(async)]
#[specta::specta]
fn proposal_base(state: State<AppState>, id: i64) -> CmdResult<Option<String>> {
    state.get()?.review().base(id)
}

/// `seen` is the proposal's `updated` the person reviewed; a proposal changed since is refused
/// with `conflict`.
#[tauri::command(async)]
#[specta::specta]
fn accept_proposal(
    state: State<AppState>,
    id: i64,
    force: Option<bool>,
    content: Option<String>,
    seen: Option<i64>,
    generation: String,
) -> CmdResult<String> {
    state.get_for(&generation)?.review().accept_selected(
        id,
        force.unwrap_or(false),
        content.as_deref(),
        seen,
    )
}

/// `seen`, as for `accept_proposal`: the proposal's `updated` the person reviewed.
#[tauri::command(async)]
#[specta::specta]
fn reject_proposal(
    state: State<AppState>,
    id: i64,
    reason: Option<String>,
    seen: Option<i64>,
    generation: String,
) -> CmdResult<()> {
    state
        .get_for(&generation)?
        .review()
        .reject(id, reason.as_deref(), seen)
}

#[tauri::command(async)]
#[specta::specta]
fn agents(state: State<AppState>) -> CmdResult<Vec<mosaic_core::agents::Agent>> {
    state.get()?.agents()
}

#[tauri::command(async)]
#[specta::specta]
fn mirror_agents(
    state: State<AppState>,
    generation: String,
) -> CmdResult<mosaic_core::agents::MirrorReport> {
    state.get_for(&generation)?.mirror_agents()
}

#[tauri::command(async)]
#[specta::specta]
fn daily_note(state: State<AppState>, day: String) -> CmdResult<Option<String>> {
    state.get()?.daily_note(&day)
}

#[tauri::command(async)]
#[specta::specta]
fn days(
    state: State<AppState>,
    from: String,
    to: String,
    today: String,
) -> CmdResult<mosaic_core::days::Days> {
    state.get()?.days(&from, &to, &today)
}

#[tauri::command(async)]
#[specta::specta]
fn carry_over(
    state: State<AppState>,
    day: String,
    path: Option<String>,
    new_note: Option<String>,
    generation: String,
) -> CmdResult<mosaic_core::days::CarryOver> {
    state
        .get_for(&generation)?
        .carry_over(&day, path.as_deref(), new_note.as_deref())
}

#[tauri::command(async)]
#[specta::specta]
fn set_task(
    state: State<AppState>,
    path: String,
    line: usize,
    text: String,
    done: bool,
    generation: String,
) -> CmdResult<Written> {
    state
        .get_for(&generation)?
        .files
        .set_task(&path, line, &text, done)
}

#[tauri::command(async)]
#[specta::specta]
fn set_task_workflow(
    state: State<AppState>,
    path: String,
    line: usize,
    text: String,
    expected_state: String,
    next: String,
    generation: String,
) -> CmdResult<Written> {
    state
        .get_for(&generation)?
        .files
        .set_task_workflow(&path, line, &text, &expected_state, &next)
}

#[tauri::command(async)]
#[specta::specta]
fn query_notes(
    state: State<AppState>,
    query: String,
) -> CmdResult<mosaic_core::query::QueryResult> {
    state.get()?.query(&query)
}

#[tauri::command(async)]
#[specta::specta]
fn backlinks(state: State<AppState>, path: String) -> CmdResult<Vec<Backlink>> {
    state.get()?.links.backlinks(&path)
}

#[tauri::command(async)]
#[specta::specta]
fn link_graph(state: State<AppState>) -> CmdResult<LinkGraph> {
    state.get()?.links.graph()
}

#[tauri::command(async)]
#[specta::specta]
fn tags(state: State<AppState>) -> CmdResult<Vec<TagCount>> {
    state.get()?.tags()
}

/// What renaming the tag `from` to `to` would change (see `FileService::preview_tag_rename`).
#[tauri::command(async)]
#[specta::specta]
fn preview_tag_rename(
    state: State<AppState>,
    from: String,
    to: String,
) -> CmdResult<TagRenamePreview> {
    state.get()?.files.preview_tag_rename(&from, &to)
}

/// Renames a tag in every note. `files` are the preview's: a note that changed since is skipped.
#[tauri::command(async)]
#[specta::specta]
fn rename_tag(
    state: State<AppState>,
    from: String,
    to: String,
    files: Vec<TagFile>,
    generation: String,
) -> CmdResult<TagRenamed> {
    state
        .get_for(&generation)?
        .files
        .rename_tag(&from, &to, Some(&files))
}

/// What a find and replace would change in the next batch of files after `after` (see
/// `FileService::preview_replace`). `found` is how many changes earlier batches listed.
#[tauri::command(async)]
#[specta::specta]
fn preview_replace(
    state: State<AppState>,
    query: ReplaceQuery,
    after: Option<String>,
    found: usize,
) -> CmdResult<ReplacePreview> {
    state
        .get()?
        .files
        .preview_replace(&query, after.as_deref(), found)
}

/// Makes the chosen changes of a preview in a batch of files. A file that changed since the
/// preview is skipped. `operation` is what an earlier batch of the same replace returned.
#[tauri::command(async)]
#[specta::specta]
fn replace_in_files(
    state: State<AppState>,
    query: ReplaceQuery,
    files: Vec<ReplaceSelection>,
    operation: Option<i64>,
    generation: String,
) -> CmdResult<Replaced> {
    state
        .get_for(&generation)?
        .files
        .replace_in_files(&query, &files, operation)
}

/// Undoes every change of one operation (a tag rename, a replace, a move to the Trash) together.
#[tauri::command(async)]
#[specta::specta]
fn undo_operation<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<AppState>,
    id: i64,
    generation: String,
) -> CmdResult<OperationUndone> {
    let undone = state.get_for(&generation)?.files.undo_operation(id)?;
    // A note window that made this deletion and is still open has nothing left to report.
    note_windows::deletion_undone(&app, id);
    Ok(undone)
}

#[tauri::command(async)]
#[specta::specta]
fn aliases(state: State<AppState>) -> CmdResult<Vec<(String, String)>> {
    state.get()?.aliases()
}

#[tauri::command(async)]
#[specta::specta]
fn outline(state: State<AppState>, path: String) -> CmdResult<Outline> {
    state.get()?.links.outline(&path)
}

#[derive(Serialize, specta::Type)]
struct CliInfo {
    /// The `mosaic` binary shipped inside the app.
    path: Option<String>,
    /// Where `install_cli` links it (on the user's PATH).
    link: String,
    installed: bool,
}

pub(crate) fn bundled_cli() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let p = exe.parent()?.join("mosaic");
    p.is_file().then_some(p)
}

/// Refuses to point links or other apps' settings at a copy of Mosaic that will disappear (the
/// disk image, or macOS's temporary copy of a quarantined download).
fn check_lasting_location() -> CmdResult<()> {
    match update::running_bundle().and_then(|b| update::location_problem(&b, false)) {
        Some(problem) => Err(Error::Invalid(problem.into())),
        None => Ok(()),
    }
}

fn cli_link() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default()).join(".local/bin/mosaic")
}

#[tauri::command(async)]
#[specta::specta]
fn cli_info() -> CliInfo {
    let path = bundled_cli();
    let link = cli_link();
    let installed = match (&path, std::fs::read_link(&link)) {
        (Some(p), Ok(target)) => &target == p,
        _ => false,
    };
    CliInfo {
        path: path.map(|p| p.display().to_string()),
        link: link.display().to_string(),
        installed,
    }
}

/// Symlinks the bundled CLI into ~/.local/bin (no admin rights needed).
#[tauri::command(async)]
#[specta::specta]
fn install_cli() -> CmdResult<CliInfo> {
    check_lasting_location()?;
    let src = bundled_cli()
        .ok_or_else(|| Error::Invalid("the mosaic command isn't bundled in this build".into()))?;
    let link = cli_link();
    let io = |e| Error::Io {
        path: link.display().to_string(),
        source: e,
    };
    std::fs::create_dir_all(link.parent().expect("link has a parent")).map_err(io)?;
    if std::fs::symlink_metadata(&link).is_ok() {
        std::fs::remove_file(&link).map_err(io)?;
    }
    std::os::unix::fs::symlink(&src, &link).map_err(io)?;
    Ok(cli_info())
}

#[derive(Serialize, specta::Type)]
struct AiSetupStatus {
    /// Mosaic's entry in Claude Desktop's config; `None` without a bundled command.
    desktop: Option<mosaic_core::mcp_setup::DesktopStatus>,
    /// Every Claude Code registration named `mosaic`, with what's wrong with each.
    claude_code: Vec<mosaic_core::mcp_setup::Registration>,
}

fn desktop_target() -> CmdResult<(PathBuf, mosaic_core::mcp_setup::ServerEntry)> {
    check_lasting_location()?;
    let cli = bundled_cli()
        .ok_or_else(|| Error::Invalid("the mosaic command isn't bundled in this build".into()))?;
    let path = mosaic_core::mcp_setup::claude_desktop_config_path().ok_or_else(|| {
        Error::Invalid("can't tell where Claude Desktop keeps its settings".into())
    })?;
    Ok((path, mosaic_core::mcp_setup::ServerEntry::for_cli(&cli)))
}

/// How Mosaic is registered in Claude Desktop and Claude Code (read-only).
#[tauri::command(async)]
#[specta::specta]
fn ai_setup_status() -> AiSetupStatus {
    use mosaic_core::mcp_setup::*;
    let cli = bundled_cli();
    AiSetupStatus {
        desktop: desktop_target()
            .ok()
            .map(|(path, entry)| desktop_status(&path, &entry)),
        claude_code: claude_code_config_path()
            .map(|config| claude_code_registrations(&config, cli.as_deref()))
            .unwrap_or_default(),
    }
}

/// Adds (or updates) Mosaic in Claude Desktop's config, keeping its other servers. `tools` are
/// the groups of tools to offer there; every group means the plain `mosaic mcp`.
#[tauri::command(async)]
#[specta::specta]
fn write_claude_desktop_config(
    tools: Vec<mosaic_core::mcp_setup::Toolset>,
) -> CmdResult<mosaic_core::mcp_setup::DesktopStatus> {
    if tools.is_empty() {
        return Err(Error::Invalid("choose at least one group of tools".into()));
    }
    let (path, _) = desktop_target()?;
    let cli = bundled_cli()
        .ok_or_else(|| Error::Invalid("the mosaic command isn't bundled in this build".into()))?;
    let entry = mosaic_core::mcp_setup::ServerEntry::for_cli_tools(&cli, &tools);
    mosaic_core::mcp_setup::write_desktop_config(&path, &entry)
}

fn skill_dir() -> CmdResult<PathBuf> {
    mosaic_core::skill::default_dir()
        .ok_or_else(|| Error::Invalid("can't tell where Claude Code keeps its skills".into()))
}

/// Whether the `mosaic` skill for Claude Code is installed, and whether it is this version's.
#[tauri::command(async)]
#[specta::specta]
fn skill_status() -> CmdResult<mosaic_core::skill::SkillStatus> {
    Ok(mosaic_core::skill::status(&skill_dir()?))
}

/// Writes (or updates) the `mosaic` skill in the person's Claude Code skills folder.
#[tauri::command(async)]
#[specta::specta]
fn install_skill() -> CmdResult<mosaic_core::skill::SkillStatus> {
    mosaic_core::skill::install(&skill_dir()?)
}

/// Removes the `mosaic` skill's files, leaving anything else in its folder.
#[tauri::command(async)]
#[specta::specta]
fn remove_skill() -> CmdResult<mosaic_core::skill::SkillStatus> {
    mosaic_core::skill::remove(&skill_dir()?)
}

/// Takes Mosaic out of Claude Desktop's config, keeping everything else.
#[tauri::command(async)]
#[specta::specta]
fn remove_claude_desktop_entry() -> CmdResult<mosaic_core::mcp_setup::DesktopStatus> {
    let (path, entry) = desktop_target()?;
    mosaic_core::mcp_setup::remove_desktop_entry(&path, &entry)
}

/// Starts the bundled `mosaic mcp` the way Claude Desktop would and checks the MCP handshake.
#[tauri::command(async)]
#[specta::specta]
fn test_mcp_connection() -> CmdResult<mosaic_core::mcp_setup::ProbeResult> {
    let (_, entry) = desktop_target()?;
    Ok(mosaic_core::mcp_setup::probe(
        std::path::Path::new(&entry.command),
        &entry.args,
        &[],
        std::time::Duration::from_secs(20),
    ))
}

/// WebKit's "check spelling while typing" is off unless this default is set, and it's read once,
/// before the first web view exists. With it on, each editor's `spellcheck` attribute (Settings ›
/// Spellcheck) decides. WebKit only checks words as they're typed, never text already there.
#[cfg(target_os = "macos")]
fn enable_webkit_spellcheck() {
    use objc2_foundation::{NSUserDefaults, ns_string};
    NSUserDefaults::standardUserDefaults()
        .setBool_forKey(true, ns_string!("WebContinuousSpellCheckingEnabled"));
}

/// Free-form JSON from the UI (a preferences patch): `unknown` in the TypeScript bindings.
#[derive(serde::Deserialize)]
#[serde(transparent)]
struct JsonValue(serde_json::Value);

impl specta::Type for JsonValue {
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        specta_typescript::Unknown::<()>::definition(types)
    }
}

/// The app's commands, as the UI calls them: registered from this one list, and exported to
/// `ui/src/ipc/bindings.ts` (see the `bindings_are_current` test).
pub(crate) fn specta_builder() -> tauri_specta::Builder<tauri::Wry> {
    tauri_specta::Builder::<tauri::Wry>::new()
        .error_handling(tauri_specta::ErrorHandlingMode::Throw)
        // ids, sizes and millisecond times are 64-bit in Rust but always below 2^53: plain numbers,
        // as the UI already receives them.
        .dangerously_cast_bigints_to_number()
        .commands(tauri_specta::collect_commands![
            open_vault,
            index_health,
            rebuild_index,
            query_notes,
            set_task,
            set_task_workflow,
            daily_note,
            days,
            carry_over,
            planner::planner_summary,
            planner::planner_board_columns,
            planner::planner_set_column_limit,
            planner::planner_activity,
            planner::planner_epics,
            planner::planner_tasks,
            planner::planner_create_epic,
            planner::planner_update_epic,
            planner::planner_archive_epic,
            planner::planner_restore_epic,
            planner::planner_trash_epic,
            planner::planner_create_task,
            planner::planner_update_task,
            planner::planner_move_task,
            planner::planner_complete_task,
            planner::planner_add_task_dependency,
            planner::planner_remove_task_dependency,
            planner::planner_reopen_task,
            planner::planner_archive_task,
            planner::planner_restore_task,
            planner::planner_trash_task,
            planner::planner_set_task_reminder,
            planner::planner_todos,
            planner::planner_create_todo,
            planner::planner_update_todo,
            planner::planner_set_todo_reminder,
            planner::planner_move_todo,
            planner::planner_delete_todo,
            planner::planner_clear_completed_todos,
            planner::planner_todo_sections,
            planner::planner_create_todo_section,
            planner::planner_update_todo_section,
            planner::planner_move_todo_section,
            planner::planner_delete_todo_section,
            planner::planner_work_sessions,
            planner::planner_task_spans,
            planner::planner_create_work_session,
            planner::planner_update_work_session,
            planner::planner_cancel_work_session,
            planner::planner_calendar_range,
            planner::planner_events,
            planner::planner_create_event,
            planner::planner_update_event,
            planner::planner_archive_event,
            planner::planner_restore_event,
            planner::planner_trash_event,
            planner::planner_cancel_event_occurrence,
            planner::planner_replace_event_occurrence,
            planner::planner_ical_preview,
            planner::planner_ical_import,
            planner::planner_ical_export,
            planner::planner_ical_export_file,
            planner::planner_export,
            planner::planner_export_file,
            planner::planner_restore_backup,
            backup::backup_choose_destination,
            backup::backup_create,
            calendar_subscriptions::calendar_subscriptions,
            calendar_subscriptions::add_calendar_subscription,
            calendar_subscriptions::update_calendar_subscription,
            calendar_subscriptions::remove_calendar_subscription,
            calendar_subscriptions::refresh_calendar_subscriptions,
            calendar_subscriptions::calendar_overlay_range,
            // Calendar accounts (two-way sync). All of these are for the main window only.
            calendar_sync::calendar_sync_overview,
            calendar_sync::calendar_sync_connect_caldav,
            calendar_sync::calendar_sync_update_password,
            calendar_sync::calendar_sync_save_google_client,
            calendar_sync::calendar_sync_forget_google_client,
            calendar_sync::calendar_sync_sign_in_google,
            calendar_sync::calendar_sync_save_microsoft_client,
            calendar_sync::calendar_sync_forget_microsoft_client,
            calendar_sync::calendar_sync_sign_in_microsoft,
            calendar_sync::calendar_sync_cancel_sign_in,
            calendar_sync::calendar_sync_reauthorize,
            calendar_sync::calendar_sync_preview,
            calendar_sync::calendar_sync_set_calendar,
            calendar_sync::calendar_sync_now,
            calendar_sync::calendar_sync_confirm_deletions,
            calendar_sync::calendar_sync_relist_calendar,
            calendar_sync::calendar_sync_set_account_enabled,
            calendar_sync::calendar_sync_remove_account,
            calendar_sync::calendar_sync_adopt_vault,
            calendar_sync::calendar_sync_conflicts,
            calendar_sync::calendar_sync_restore_conflict,
            calendar_sync::calendar_sync_dismiss_conflict,
            calendar_sync::calendar_sync_log,
            calendar_sync::calendar_sync_event_infos,
            calendar_sync::calendar_sync_create_event,
            calendar_sync::calendar_sync_move_event,
            agents,
            mirror_agents,
            chat::chat_check,
            chat::chat_send,
            chat::chat_stop,
            tessera::tessera_status,
            tessera::tessera_run,
            tessera::tessera_run_on,
            tessera::tessera_cancel_waiting,
            tessera::tessera_stop,
            tessera::tessera_set_max_run_minutes,
            tessera::tessera_dismiss_notice,
            tessera::tessera_transcript,
            tessera::tessera_test_event,
            tessera::tessera_pause_all,
            tessera::tessera_pause_agent,
            tessera::tessera_set_max_chain_depth,
            tessera::tessera_pending_approvals,
            tessera::tessera_approve,
            proposals,
            proposal_content,
            proposal_base,
            accept_proposal,
            reject_proposal,
            create_vault,
            recent_vaults,
            forget_vault,
            get_bookmarks,
            set_bookmarks,
            open_notes::report_open_notes,
            toggle_bookmarks,
            copy_path,
            current_vault,
            last_vault,
            list_dir,
            read_file,
            read_hidden_file,
            create_file,
            template_config,
            vault_preferences,
            set_vault_preferences,
            set_template_config,
            list_templates,
            render_template,
            create_note,
            template_starters,
            write_file,
            append_file,
            make_dir,
            rename_path,
            delete_path::<tauri::Wry>,
            delete_paths,
            file_history,
            unlinked_mentions,
            similar_notes,
            print_window,
            link_mention,
            get_agent_rules,
            set_agent_rules,
            version_content,
            restore_version,
            ai_activity,
            undo_change,
            undo_operation::<tauri::Wry>,
            absolute_path,
            assets::asset_path,
            open_in_default_app,
            reveal_in_finder,
            drag_out::drag_out_attach,
            drag_out::drag_out_detach,
            drag_out::drag_out_end,
            unfinished_renames,
            fix_links,
            html_preview::html_preview_document,
            search,
            backlinks,
            link_graph,
            tags,
            preview_tag_rename,
            rename_tag,
            preview_replace,
            replace_in_files,
            aliases,
            outline,
            cli_info,
            install_cli,
            ai_setup_status,
            write_claude_desktop_config,
            remove_claude_desktop_entry,
            test_mcp_connection,
            skill_status,
            install_skill,
            remove_skill,
            update::update_status,
            update::check_updates,
            update::start_update,
            update::cancel_update,
            update::finish_update,
            update::dismiss_install_error,
            menu::sync_menu,
            menu::set_menu_texts::<tauri::Wry>,
            quit::hold_quit::<tauri::Wry>,
            quit::finish_quit::<tauri::Wry>,
            capture::set_capture_shortcut,
            capture::show_capture,
            capture::hide_capture,
            note_windows::open_note_window::<tauri::Wry>,
            note_windows::note_window_path::<tauri::Wry>,
            note_windows::show_note::<tauri::Wry>,
            note_windows::run_in_main_window::<tauri::Wry>,
            note_windows::close_note_window::<tauri::Wry>,
            note_windows::close_note_windows::<tauri::Wry>,
            note_windows::raise_window::<tauri::Wry>,
            spellcheck::spellcheck_languages,
            spellcheck::set_spellcheck_language,
            interface_language::set_interface_language::<tauri::Wry>,
        ])
        .constant("MENU_COMMANDS", menu::command_ids())
        .constant("MENU_TEXTS", menu::english_texts())
        // Which window may call what (`surface.rs`): the mock backend follows the same tables.
        .constant("MAIN_WINDOW_COMMANDS", surface::MAIN_ONLY)
        .constant("OWN_NOTE_COMMANDS", surface::own_note_commands())
        // What a note window hands to the main window (`note_windows::run_in_main_window`).
        .constant("NOTE_WINDOW_MAIN_COMMANDS", note_windows::RUN_IN_MAIN)
        .constant(
            "NOTE_WINDOW_MAIN_FAMILIES",
            note_windows::RUN_IN_MAIN_FAMILIES,
        )
        .constant("NOTE_WINDOW_MAIN_EXCEPT", note_windows::RUN_IN_MAIN_EXCEPT)
}

pub fn run() {
    // Panics anywhere (a background thread included) leave a line in ~/Library/Logs/Mosaic.
    mosaic_core::diag::set_process("app");
    mosaic_core::diag::install_panic_hook(None);
    #[cfg(feature = "native-smoke")]
    native_smoke::validate_environment().expect("native smoke requires isolated roots");
    #[cfg(target_os = "macos")]
    enable_webkit_spellcheck();
    tauri::Builder::default()
        .register_asynchronous_uri_scheme_protocol("mosaic-asset", |context, request, responder| {
            let app = context.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(app.state::<AppState>().assets.respond(request));
            });
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(navigation::plugin())
        .plugin(capture::plugin())
        .plugin(tauri_plugin_notification::init())
        .manage(AppState::default())
        .manage(capture::CaptureState::default())
        .manage(update::UpdateState::default())
        .manage(chat::ChatState::default())
        .manage(tessera::TesseraState::default())
        .manage(menu::MenuState::default())
        .manage(quit::QuitState::default())
        .manage(note_windows::NoteWindows::default())
        .manage(backup::BackupDestinations::default())
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            capture::on_window_event(window, event);
            let label = window.label();
            // Quitting by closing the main window: every window's notes are saved (or knowingly
            // discarded) first.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event
                && label == "main"
                && !quit::allow(window.app_handle(), quit::Kind::Close)
            {
                api.prevent_close();
            }
            // A note in a window of its own: closing it saves the note first, and the window
            // goes when it has answered (`note_windows::finish_close`).
            if note_windows::is_label(label) || label == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. }
                        if note_windows::is_label(label) =>
                    {
                        api.prevent_close();
                        note_windows::request_close(window.app_handle(), label);
                    }
                    tauri::WindowEvent::Focused(true) => {
                        note_windows::window_focused(window.app_handle(), label)
                    }
                    tauri::WindowEvent::Destroyed => {
                        note_windows::window_destroyed(window.app_handle(), label)
                    }
                    _ => {}
                }
            }
            // Only the main window's place is remembered: written once it settles, and on close.
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::CloseRequested { .. } => window_state::save(window),
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        window_state::changed(window)
                    }
                    _ => {}
                }
            }
        })
        .setup(|app| {
            update::clean_up_after_earlier_runs();
            mosaic_core::version::record_app_version();
            #[cfg(target_os = "macos")]
            menu::install(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                window_state::restore(&window);
                #[cfg(feature = "native-smoke")]
                {
                    window.show()?;
                    window.set_focus()?;
                }
            }
            // Agents change bookmarks through the CLI/MCP, which write settings.json directly.
            let handle = app.handle().clone();
            let watcher = mosaic_core::watch::watch_settings(move || {
                let _ = handle.emit("settings-changed", ());
            })
            .ok();
            *app.state::<AppState>()
                .settings_watcher
                .lock()
                .expect("watcher lock poisoned") = watcher;
            // Passes of calendar accounts: shortly after launch, then when they are due.
            calendar_sync::start_timer(app.handle());
            Ok(())
        })
        .invoke_handler({
            // Every typed command goes through the same list the TypeScript bindings come from;
            // only `import_file` (raw bytes in the request body) is routed by hand.
            let typed = specta_builder().invoke_handler();
            let raw: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
                Box::new(tauri::generate_handler![import_file]);
            #[cfg(feature = "native-smoke")]
            let smoke: Box<dyn Fn(tauri::ipc::Invoke) -> bool + Send + Sync> =
                Box::new(tauri::generate_handler![
                    native_smoke::smoke_context,
                    native_smoke::smoke_external,
                    native_smoke::smoke_report
                ]);
            move |invoke| {
                #[cfg(feature = "native-smoke")]
                if invoke.message.command().starts_with("smoke_") {
                    return smoke(invoke);
                }
                // Which window may call what: checked before any command runs.
                if let Err(refused) = surface::check(&invoke.message) {
                    invoke.resolver.reject(refused);
                    return true;
                }
                if invoke.message.command() == "import_file" {
                    raw(invoke)
                } else {
                    typed(invoke)
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while running Mosaic")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                // Workflow runs in progress end with the app, and their records say so.
                tessera::on_exit(app);
                app.state::<AppState>().assets.clear();
                update::clean_up_on_exit(&app.state::<update::UpdateState>());
                window_state::flush();
                // A backup still being made ends with the app: its unencrypted working copy
                // must not stay behind in the temporary folder.
                mosaic_core::backup::remove_staging();
            }
        });
}

#[cfg(test)]
mod bindings_tests {
    /// `ui/src/ipc/bindings.ts` is generated from the commands above; this fails when it's stale.
    /// Regenerate it with `MOSAIC_WRITE_BINDINGS=1 cargo test -p mosaic-app bindings_are_current`.
    #[test]
    fn bindings_are_current() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui/src/ipc/bindings.ts");
        let dir = tempfile::tempdir().unwrap();
        let fresh = dir.path().join("bindings.ts");
        super::specta_builder()
            .export(
                specta_typescript::Typescript::default().header(
                    "// Generated from src-tauri (tauri-specta). Don't edit: see bindings_are_current.\n",
                ),
                &fresh,
            )
            .expect("export bindings");
        let fresh = std::fs::read_to_string(fresh).unwrap();
        // Documented enum variants can leave spaces before line breaks in the exporter.
        let fresh = fresh
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n")
            + "\n";
        if std::env::var_os("MOSAIC_WRITE_BINDINGS").is_some() {
            std::fs::write(&path, &fresh).unwrap();
        }
        let current = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            current == fresh,
            "ui/src/ipc/bindings.ts is out of date: run MOSAIC_WRITE_BINDINGS=1 cargo test -p mosaic-app bindings_are_current"
        );
    }
}

#[cfg(test)]
mod session_tests {
    use super::*;

    #[test]
    fn reopening_a_vault_keeps_identity_but_rejects_old_workspace_callbacks() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let identity = mosaic_core::vault_id::identify(a.path()).unwrap().id;
        let open = |root: &std::path::Path| {
            Arc::new(Workspace::new(
                mosaic_core::Vault::open(root).unwrap(),
                mosaic_core::index::Index::in_memory().unwrap(),
            ))
        };
        let state = AppState::default();
        let first = open(a.path());
        let first_session = state.install(first.clone());
        let middle = open(b.path());
        state.install(middle.clone());
        assert!(state.session_for(&first).is_none());
        let last = open(a.path());
        let last_session = state.install(last.clone());
        assert_eq!(first_session.vault_id, Some(identity));
        assert_eq!(first_session.vault_id, last_session.vault_id);
        assert_ne!(first_session.generation, last_session.generation);
        assert!(state.session_for(&first).is_none());
        assert!(state.session_for(&middle).is_none());
        assert_eq!(
            state.session_for(&last).unwrap().generation,
            last_session.generation
        );
        assert_eq!(
            state.session_for_unwinding(&last).unwrap().generation,
            last_session.generation
        );
        assert!(state.session_for_unwinding(&first).is_none());

        // A poisoned lock: the unwinding variant answers `None` instead of panicking.
        let poisoned = std::thread::scope(|scope| {
            scope
                .spawn(|| {
                    let _held = state.ws.write().unwrap();
                    panic!("poisons the workspace lock (this panic is the test's)");
                })
                .join()
        });
        assert!(poisoned.is_err());
        assert!(state.session_for_unwinding(&last).is_none());
    }
}

#[cfg(test)]
mod planner_availability_tests {
    use super::*;

    fn assert_notes_work(ws: &Workspace) {
        ws.files.create("available.md", "before").unwrap();
        ws.files.write("available.md", "after", None).unwrap();
        assert_eq!(
            ws.files.read("available.md").unwrap().content.as_deref(),
            Some("after")
        );
        assert!(ws.planner.summary().is_err());
        assert!(
            ws.planner
                .create_task(mosaic_core::planner::CreateTask {
                    title: "must not be saved".into(),
                    description: String::new(),
                    epic_id: None,
                    parent_id: None,
                    status: mosaic_core::planner::TaskStatus::New,
                    due_date: None,
                    estimate_minutes: None,
                    recurrence_rule: None,
                })
                .is_err()
        );
    }

    #[test]
    fn corrupt_planner_without_backup_does_not_block_notes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir(dir.path().join(".mosaic")).unwrap();
        let database = dir.path().join(".mosaic/planner.sqlite3");
        std::fs::write(&database, "damaged database").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let failure = info(&ws).planner_unavailable.unwrap();
        assert_eq!(failure.code, "planner_corrupt");
        assert!(!failure.can_restore);
        assert_notes_work(&ws);
        assert_eq!(
            std::fs::read_to_string(database).unwrap(),
            "damaged database"
        );
    }

    #[test]
    fn recoverable_planner_keeps_notes_available_and_preserves_damage_on_restore() {
        let dir = tempfile::tempdir().unwrap();
        drop(mosaic_core::planner::PlannerStore::open(dir.path()).unwrap());
        let database = dir.path().join(".mosaic/planner.sqlite3");
        std::fs::copy(&database, dir.path().join(".mosaic/planner-backup.sqlite3")).unwrap();
        std::fs::write(&database, "damaged database").unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let failure = info(&ws).planner_unavailable.unwrap();
        assert_eq!(failure.code, "planner_corrupt");
        assert!(failure.can_restore);
        assert_notes_work(&ws);
        let preserved =
            mosaic_core::planner::PlannerStore::restore_last_backup(dir.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(preserved).unwrap(),
            "damaged database"
        );
        let reopened = Workspace::open(dir.path()).unwrap();
        assert!(info(&reopened).planner_unavailable.is_none());
        assert_eq!(
            reopened
                .files
                .read("available.md")
                .unwrap()
                .content
                .as_deref(),
            Some("after")
        );
    }

    #[cfg(unix)]
    #[test]
    fn inaccessible_planner_does_not_block_notes() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        drop(mosaic_core::planner::PlannerStore::open(dir.path()).unwrap());
        let database = dir.path().join(".mosaic/planner.sqlite3");
        std::fs::set_permissions(&database, std::fs::Permissions::from_mode(0o000)).unwrap();
        let ws = Workspace::open(dir.path()).unwrap();
        let failure = info(&ws).planner_unavailable;
        std::fs::set_permissions(&database, std::fs::Permissions::from_mode(0o600)).unwrap();
        let failure = failure.expect("test must run as an unprivileged user");
        assert_eq!(failure.code, "planner_unavailable");
        assert!(!failure.can_restore);
        assert_notes_work(&ws);
    }
}
