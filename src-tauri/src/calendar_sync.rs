//! Calendar accounts: the commands the Settings section and the calendar call, and the threads
//! that run passes. The rules are in `service` (what each command does and refuses) and
//! `scheduler` (when a pass runs); this file adds the window, the system browser and the
//! Keychain.
//!
//! Every command here is for the main window only, and none has an MCP tool or a `mosaic`
//! command: connecting, signing in, removing, confirming deletions and listing again are the
//! person's own decisions (docs/MCP_COVERAGE.md).
//!
//! All network traffic is in this process. The webview gets no address to fetch and no secret:
//! a password or an OAuth client file comes in once, as a command's argument, and no answer or
//! event carries one. The address of a sign-in is opened in the system browser from here and is
//! never sent to the webview, logged or put in an error.

mod scheduler;
mod service;
#[cfg(test)]
mod tests;
mod views;

use crate::{AppState, CmdResult, VaultSession};
use mosaic_core::calendar_subscriptions::Keychain;
use mosaic_core::calendar_sync::net::Network;
use mosaic_core::calendar_sync::oauth::TokenCache;
use mosaic_core::calendar_sync::{AskedBy, SyncReport, caldav, google, microsoft};
use mosaic_core::planner::{CreateEvent, PlannerEvent, SyncLogEntry, UpdateEvent};
use mosaic_core::settings::Settings;
use mosaic_core::{Error, Workspace};
use scheduler::Asked;
use serde::Serialize;
use service::{Backend, Browser, ClientIds, PassEnd, SyncShared};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;
use views::{
    SyncAccountRemoved, SyncAccountView, SyncCalendarView, SyncConflictView, SyncEventView,
    SyncGoogleClient, SyncMicrosoftClient, SyncOverview, SyncRequested,
};

/// The key of the Google OAuth client id in the app's settings file. The id is not a secret.
const GOOGLE_CLIENT_ID_KEY: &str = "calendar_sync_google_client_id";
/// The keys of the Microsoft app registration's client id and tenant in the app's settings
/// file. Neither is a secret.
const MICROSOFT_CLIENT_ID_KEY: &str = "calendar_sync_microsoft_client_id";
const MICROSOFT_TENANT_KEY: &str = "calendar_sync_microsoft_tenant";

/// What the app keeps about calendar sync while it runs.
#[derive(Default)]
pub(crate) struct SyncState {
    shared: Arc<SyncShared>,
    /// The planner changes that wait to be sent, while a thread waits for their burst to end.
    changed: Mutex<scheduler::Burst>,
    timer: AtomicBool,
}

/// The app's settings file holds the client id.
struct SettingsFile;

impl ClientIds for SettingsFile {
    fn google(&self) -> Option<String> {
        Settings::load()
            .other
            .get(GOOGLE_CLIENT_ID_KEY)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    }

    fn set_google(&self, id: Option<&str>) -> CmdResult<()> {
        Settings::update(|settings| {
            match id {
                Some(id) => settings
                    .other
                    .insert(GOOGLE_CLIENT_ID_KEY.into(), serde_json::Value::from(id)),
                None => settings.other.remove(GOOGLE_CLIENT_ID_KEY),
            };
            true
        })
        .map_err(|error| Error::Invalid(format!("couldn't save the app's settings: {error}")))
    }

    fn microsoft(&self) -> Option<(String, String)> {
        let settings = Settings::load();
        let text = |key: &str| {
            settings
                .other
                .get(key)
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        };
        Some((text(MICROSOFT_CLIENT_ID_KEY)?, text(MICROSOFT_TENANT_KEY)?))
    }

    fn set_microsoft(&self, client: Option<(&str, &str)>) -> CmdResult<()> {
        Settings::update(|settings| {
            match client {
                Some((id, tenant)) => {
                    settings
                        .other
                        .insert(MICROSOFT_CLIENT_ID_KEY.into(), serde_json::Value::from(id));
                    settings
                        .other
                        .insert(MICROSOFT_TENANT_KEY.into(), serde_json::Value::from(tenant));
                }
                None => {
                    settings.other.remove(MICROSOFT_CLIENT_ID_KEY);
                    settings.other.remove(MICROSOFT_TENANT_KEY);
                }
            }
            true
        })
        .map_err(|error| Error::Invalid(format!("couldn't save the app's settings: {error}")))
    }
}

/// The real services: the macOS Keychain, the public network, Google's and Microsoft's
/// addresses.
fn backend() -> CmdResult<Backend<Keychain>> {
    Ok(Backend {
        secrets: Keychain,
        network: Network::public().map_err(|error| Error::Invalid(error.to_string()))?,
        google: google::Service::google(),
        microsoft: microsoft::Service::microsoft(),
        tokens: TokenCache::shared(),
        client_ids: Box::new(SettingsFile),
    })
}

/// The system browser, through the opener the app already uses for files.
struct SystemBrowser(AppHandle);

impl Browser for SystemBrowser {
    fn open(&self, address: &str) -> bool {
        self.0.opener().open_url(address, None::<&str>).is_ok()
    }
}

/// Told to the webview when something about calendar accounts changed: a pass started or
/// ended, an account or a calendar was changed. It names no account and carries no detail;
/// the view asks for the overview again.
#[derive(Clone, Serialize, specta::Type)]
pub(crate) struct CalendarSyncChanged {
    session: VaultSession,
}

fn announce(app: &AppHandle, workspace: &Arc<Workspace>) {
    if let Some(session) = app.state::<AppState>().session_for(workspace) {
        app.emit("calendar-sync-changed", CalendarSyncChanged { session })
            .ok();
    }
}

struct TellIfPanicking<'a>(&'a AppHandle, &'a Arc<Workspace>);

impl Drop for TellIfPanicking<'_> {
    /// Runs while a panic unwinds, where a second panic aborts the app: nothing here may panic
    /// (no `expect` on a lock, no state that might not be managed).
    fn drop(&mut self) {
        if !std::thread::panicking() {
            return;
        }
        let Some(state) = self.0.try_state::<AppState>() else {
            return;
        };
        if let Some(session) = state.session_for_unwinding(self.1) {
            self.0
                .emit("calendar-sync-changed", CalendarSyncChanged { session })
                .ok();
        }
    }
}

fn shared(app: &AppHandle) -> Arc<SyncShared> {
    app.state::<AppState>().calendar_sync.shared.clone()
}

/// Asks for a pass of each account. One that is syncing gets one more pass after the running
/// one; the others start now, each on a thread of its own that ends with its passes.
/// `asked_by` says whether a person chose "Sync now" for them.
fn start(
    app: &AppHandle,
    workspace: &Arc<Workspace>,
    accounts: Vec<String>,
    asked_by: AskedBy,
) -> SyncRequested {
    let shared = shared(app);
    let mut requested = SyncRequested {
        started: Vec::new(),
        queued: Vec::new(),
    };
    for account in accounts {
        let asked = match asked_by {
            AskedBy::Person => shared.request_by_person(&account),
            AskedBy::Schedule => shared.request(&account),
        };
        if asked == Asked::Queued {
            requested.queued.push(account);
            continue;
        }
        let (app, workspace, passes, id) = (
            app.clone(),
            workspace.clone(),
            shared.clone(),
            account.clone(),
        );
        // A thread of its own, not the async runtime's pool: a pass can take minutes, and
        // nothing waits for it, quitting included.
        let spawned = std::thread::Builder::new()
            .name("mosaic-calendar-sync".into())
            .spawn(move || {
                // A pass that panics has freed its account (the service's guard): the views
                // still have to hear of it, or the card says "Syncing…" until something else
                // makes them ask.
                let _told = TellIfPanicking(&app, &workspace);
                let ended = |end: &PassEnd| {
                    if end.changed {
                        let _ = crate::planner::changed(&app, &workspace, Vec::new());
                    }
                    announce(&app, &workspace);
                };
                match backend() {
                    Ok(backend) => {
                        service::run_started(&workspace.planner, &backend, &passes, &id, &ended);
                    }
                    Err(_) => {
                        passes.abandon(&id);
                        announce(&app, &workspace);
                    }
                }
            });
        match spawned {
            Ok(_) => requested.started.push(account),
            Err(_) => shared.abandon(&account),
        }
    }
    if !requested.started.is_empty() {
        announce(app, workspace);
    }
    requested
}

/// Asks for a pass of each account in `also`, and of each account a pass was asked for while a
/// command held it. Called after every such command, whether it worked or not, and by the
/// timer: a request made during a hold is never dropped with the hold.
fn start_owed(app: &AppHandle, workspace: &Arc<Workspace>, also: Vec<String>) {
    let mut accounts = also;
    for account in service::owed_accounts(&workspace.planner, &shared(app)) {
        if !accounts.contains(&account) {
            accounts.push(account);
        }
    }
    if !accounts.is_empty() {
        start(app, workspace, accounts, AskedBy::Schedule);
    }
}

/// Starts the timer, once: a first look shortly after launch, then one every half minute for
/// accounts that are due. It does nothing while no vault is open or the vault has no account.
pub(crate) fn start_timer(app: &AppHandle) {
    let state = app.state::<AppState>();
    if state.calendar_sync.timer.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("mosaic-calendar-timer".into())
        .spawn(move || {
            std::thread::sleep(scheduler::LAUNCH_DELAY);
            loop {
                if let Ok(workspace) = app.state::<AppState>().get() {
                    let due = service::due_accounts(&workspace.planner, &shared(&app));
                    start_owed(&app, &workspace, due);
                }
                std::thread::sleep(scheduler::TICK);
            }
        });
}

fn burst(app: &AppHandle) -> std::sync::MutexGuard<'_, scheduler::Burst> {
    app.state::<AppState>()
        .inner()
        .calendar_sync
        .changed
        .lock()
        .unwrap_or_else(|lock| lock.into_inner())
}

/// The planner changed (in the app, or on disk by an agent). A few seconds after the last
/// change of a burst, and half a minute after its first at the latest, what waits to be sent
/// is sent.
pub(crate) fn planner_changed(app: &AppHandle) {
    if !burst(app).changed(Instant::now()) {
        return;
    }
    let handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("mosaic-calendar-debounce".into())
        .spawn(move || {
            let app = handle;
            loop {
                let wait = burst(&app).wait(Instant::now());
                match wait {
                    Some(wait) => std::thread::sleep(wait),
                    None => break,
                }
            }
            // For the vault that is open now, whichever one the burst began in. Changes made
            // in a vault that was opened meanwhile are not held up, and those of one that was
            // closed wait for the timer of the next time it is open: no pass is started for a
            // vault that is no longer the open one.
            if let Ok(workspace) = app.state::<AppState>().get() {
                let accounts = service::outbound_accounts(&workspace.planner, &shared(&app));
                if !accounts.is_empty() {
                    start(&app, &workspace, accounts, AskedBy::Schedule);
                }
            }
        });
    if spawned.is_err() {
        burst(app).forget();
    }
}

/// Runs `work` off the async runtime's own threads: it may wait for the network or, for a
/// sign-in, for the person.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> CmdResult<T> + Send + 'static,
) -> CmdResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| Error::Invalid("the calendar sync task stopped unexpectedly".into()))?
}

// The commands. Each is for the main window only. Keep them together, and in the one block of
// `specta_builder` in lib.rs.

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_overview(
    app: AppHandle,
    state: State<'_, AppState>,
    generation: String,
) -> CmdResult<SyncOverview> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    blocking(move || service::overview(&workspace.planner, &backend()?, &shared)).await
}

#[tauri::command]
#[specta::specta]
// Tauri injects app/state alongside the flat arguments shared with the generated UI bindings.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn calendar_sync_connect_caldav(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    server: String,
    username: String,
    password: String,
    timezone: String,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let announced = (app.clone(), workspace.clone());
    let account = blocking(move || {
        service::connect_caldav(
            &workspace.planner,
            &backend()?,
            &shared,
            caldav::ConnectRequest {
                name,
                server,
                username,
                password,
                default_timezone: timezone,
            },
        )
    })
    .await?;
    announce(&announced.0, &announced.1);
    Ok(account)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_update_password(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    password: String,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let (planner, id) = (workspace.clone(), account_id.clone());
    let account = blocking(move || {
        service::update_password(&planner.planner, &backend()?, &shared, &id, &password)
    })
    .await;
    // With the new password the account syncs again; a refused one starts nothing new.
    start_owed(
        &app,
        &workspace,
        account.iter().map(|_| account_id.clone()).collect(),
    );
    announce(&app, &workspace);
    account
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_save_google_client(
    app: AppHandle,
    file: Option<String>,
    client_id: Option<String>,
    client_secret: Option<String>,
) -> CmdResult<SyncGoogleClient> {
    let client = blocking(move || {
        service::save_google_client(
            &backend()?,
            file.as_deref(),
            client_id.as_deref(),
            client_secret.as_deref(),
        )
    })
    .await?;
    if let Ok(workspace) = app.state::<AppState>().get() {
        announce(&app, &workspace);
    }
    Ok(client)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_forget_google_client(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<SyncGoogleClient> {
    let workspace = state.get().ok();
    let open = workspace.clone();
    let client = blocking(move || {
        service::forget_google_client(open.as_ref().map(|open| &open.planner), &backend()?)
    })
    .await?;
    if let Some(workspace) = workspace {
        announce(&app, &workspace);
    }
    Ok(client)
}

/// Opens the browser for a Google sign-in and waits for it: up to five minutes, or until
/// `calendar_sync_cancel_sign_in`.
#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_sign_in_google(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    address: String,
    timezone: String,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let (browser, planner) = (SystemBrowser(app.clone()), workspace.clone());
    let account = blocking(move || {
        service::sign_in_google(
            &planner.planner,
            &backend()?,
            &shared,
            &browser,
            google::ConnectRequest {
                name,
                address,
                default_timezone: timezone,
            },
        )
    })
    .await;
    announce(&app, &workspace);
    account
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_save_microsoft_client(
    app: AppHandle,
    client_id: String,
    tenant: String,
) -> CmdResult<SyncMicrosoftClient> {
    let client =
        blocking(move || service::save_microsoft_client(&backend()?, &client_id, &tenant)).await?;
    if let Ok(workspace) = app.state::<AppState>().get() {
        announce(&app, &workspace);
    }
    Ok(client)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_forget_microsoft_client(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CmdResult<SyncMicrosoftClient> {
    let workspace = state.get().ok();
    let open = workspace.clone();
    let client = blocking(move || {
        service::forget_microsoft_client(open.as_ref().map(|open| &open.planner), &backend()?)
    })
    .await?;
    if let Some(workspace) = workspace {
        announce(&app, &workspace);
    }
    Ok(client)
}

/// Opens the browser for a Microsoft sign-in and waits for it: up to five minutes, or until
/// `calendar_sync_cancel_sign_in`.
#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_sign_in_microsoft(
    app: AppHandle,
    state: State<'_, AppState>,
    name: String,
    timezone: String,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let (browser, planner) = (SystemBrowser(app.clone()), workspace.clone());
    let account = blocking(move || {
        service::sign_in_microsoft(
            &planner.planner,
            &backend()?,
            &shared,
            &browser,
            microsoft::ConnectRequest {
                name,
                default_timezone: timezone,
            },
        )
    })
    .await;
    announce(&app, &workspace);
    account
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_cancel_sign_in(app: AppHandle) {
    shared(&app).cancel_sign_in();
}

/// Signs a Google or Outlook account in again in the browser, and waits as
/// `calendar_sync_sign_in_google`.
#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_reauthorize(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let (browser, planner, id) = (
        SystemBrowser(app.clone()),
        workspace.clone(),
        account_id.clone(),
    );
    let account = blocking(move || {
        service::reauthorize(&planner.planner, &backend()?, &shared, &browser, &id)
    })
    .await;
    start_owed(
        &app,
        &workspace,
        account.iter().map(|_| account_id.clone()).collect(),
    );
    announce(&app, &workspace);
    account
}

/// What switching `calendar_ids` on would bring in. Changes nothing, here or on the server.
#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_preview(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    calendar_ids: Vec<String>,
    generation: String,
) -> CmdResult<SyncReport> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let (planner, id) = (workspace.clone(), account_id.clone());
    let report = blocking(move || {
        service::preview(&planner.planner, &backend()?, &shared, &id, &calendar_ids)
    })
    .await;
    start_owed(&app, &workspace, Vec::new());
    report
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_set_calendar(
    app: AppHandle,
    state: State<AppState>,
    calendar_id: String,
    enabled: Option<bool>,
    read_only: Option<bool>,
    generation: String,
) -> CmdResult<SyncCalendarView> {
    let workspace = state.get_for(&generation)?;
    let calendar = service::set_calendar(&workspace.planner, &calendar_id, enabled, read_only)?;
    if calendar.enabled {
        start(
            &app,
            &workspace,
            vec![calendar.account_id.clone()],
            AskedBy::Schedule,
        );
    }
    announce(&app, &workspace);
    Ok(calendar)
}

/// Asks for a pass now: of one account, or of every account that is not paused. A person asks
/// this, so the pass does not wait for the time Mosaic set itself after a failed pass; a wait
/// the server asked for still holds (the overview says which it is, and until when).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_now(
    app: AppHandle,
    state: State<AppState>,
    account_id: Option<String>,
    generation: String,
) -> CmdResult<SyncRequested> {
    let workspace = state.get_for(&generation)?;
    let accounts = service::accounts_to_sync(&workspace.planner, account_id.as_deref())?;
    Ok(start(&app, &workspace, accounts, AskedBy::Person))
}

/// Allows the deletions a pass held back, for the next pass. `at` and `deletions` are those of
/// the report the person was shown (`needs_confirmation`); refused with `conflict` when that
/// is no longer the one that waits.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_confirm_deletions(
    app: AppHandle,
    state: State<AppState>,
    calendar_id: String,
    at: String,
    deletions: u32,
    generation: String,
) -> CmdResult<SyncCalendarView> {
    let workspace = state.get_for(&generation)?;
    let calendar = service::confirm_deletions(&workspace.planner, &calendar_id, &at, deletions);
    if calendar.is_err() {
        // What waits is not what the view showed: it asks for the overview again.
        announce(&app, &workspace);
    }
    let calendar = calendar?;
    start(
        &app,
        &workspace,
        vec![calendar.account_id.clone()],
        AskedBy::Schedule,
    );
    announce(&app, &workspace);
    Ok(calendar)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_relist_calendar(
    app: AppHandle,
    state: State<AppState>,
    calendar_id: String,
    generation: String,
) -> CmdResult<SyncCalendarView> {
    let workspace = state.get_for(&generation)?;
    let calendar = service::relist_calendar(&workspace.planner, &calendar_id)?;
    start(
        &app,
        &workspace,
        vec![calendar.account_id.clone()],
        AskedBy::Schedule,
    );
    announce(&app, &workspace);
    Ok(calendar)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_set_account_enabled(
    app: AppHandle,
    state: State<AppState>,
    account_id: String,
    enabled: bool,
    generation: String,
) -> CmdResult<SyncAccountView> {
    let workspace = state.get_for(&generation)?;
    let account = service::set_account_enabled(
        &workspace.planner,
        &backend()?,
        &shared(&app),
        &account_id,
        enabled,
    )?;
    if enabled {
        start(&app, &workspace, vec![account_id], AskedBy::Schedule);
    }
    announce(&app, &workspace);
    Ok(account)
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn calendar_sync_remove_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    trash_events: bool,
    generation: String,
) -> CmdResult<SyncAccountRemoved> {
    let workspace = state.get_for(&generation)?;
    let shared = shared(&app);
    let planner = workspace.clone();
    let removed = blocking(move || {
        service::remove_account(
            &planner.planner,
            &backend()?,
            &shared,
            &account_id,
            trash_events,
        )
    })
    .await;
    // A removal that failed leaves the account, and the pass that was asked for meanwhile.
    start_owed(&app, &workspace, Vec::new());
    let removed = removed?;
    crate::planner::changed(&app, &workspace, Vec::new())?;
    announce(&app, &workspace);
    Ok(removed)
}

/// The person chooses to sync calendars from this copy of the vault.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_adopt_vault(
    app: AppHandle,
    state: State<AppState>,
    generation: String,
) -> CmdResult<()> {
    let workspace = state.get_for(&generation)?;
    service::adopt_vault(&workspace.planner)?;
    announce(&app, &workspace);
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_conflicts(
    state: State<AppState>,
    include_resolved: bool,
    generation: String,
) -> CmdResult<Vec<SyncConflictView>> {
    service::conflicts(&state.get_for(&generation)?.planner, include_resolved)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_restore_conflict(
    app: AppHandle,
    state: State<AppState>,
    id: i64,
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
    let event = service::restore_conflict(&workspace.planner, id)?;
    crate::planner::changed(&app, &workspace, vec![event.id.clone()])?;
    announce(&app, &workspace);
    Ok(event)
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_dismiss_conflict(
    app: AppHandle,
    state: State<AppState>,
    id: i64,
    generation: String,
) -> CmdResult<()> {
    let workspace = state.get_for(&generation)?;
    service::dismiss_conflict(&workspace.planner, id)?;
    announce(&app, &workspace);
    Ok(())
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_log(
    state: State<AppState>,
    before_id: Option<i64>,
    limit: u32,
    generation: String,
) -> CmdResult<Vec<SyncLogEntry>> {
    service::log(&state.get_for(&generation)?.planner, before_id, limit)
}

/// Which events are in a synced calendar, and which of them can't be changed here and why.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_event_infos(
    state: State<AppState>,
    generation: String,
) -> CmdResult<Vec<SyncEventView>> {
    service::event_infos(&state.get_for(&generation)?.planner)
}

/// A new event in a synced calendar: it is sent with the next pass.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_create_event(
    app: AppHandle,
    state: State<AppState>,
    input: CreateEvent,
    calendar_id: String,
    generation: String,
) -> CmdResult<PlannerEvent> {
    let workspace = state.get_for(&generation)?;
    let event = service::create_event(&workspace.planner, input, &calendar_id)?;
    crate::planner::changed(&app, &workspace, vec![event.id.clone()])?;
    Ok(event)
}

/// Puts a local event into a synced calendar: it is sent with the next pass. `input`, when
/// given, rewrites the event first, in the same transaction: both happen or neither, so a
/// refused move leaves the event at the revision the editor holds.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn calendar_sync_move_event(
    app: AppHandle,
    state: State<AppState>,
    event_id: String,
    calendar_id: String,
    input: Option<UpdateEvent>,
    generation: String,
) -> CmdResult<SyncEventView> {
    let workspace = state.get_for(&generation)?;
    let moved = service::move_event(&workspace.planner, &event_id, &calendar_id, input)?;
    crate::planner::changed(&app, &workspace, vec![event_id])?;
    Ok(moved)
}
