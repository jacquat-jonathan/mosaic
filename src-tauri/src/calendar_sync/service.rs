//! Calendar accounts for the app, on top of `mosaic_core::calendar_sync`: connecting, signing in,
//! passes and what the person decides about them. Nothing here knows Tauri, so every rule and
//! every refusal is tested with the core's fake servers; `super` (the commands) only adds the
//! window, the system browser and the threads.
//!
//! Secrets: a password or an OAuth client file comes in as an argument, goes to the core (which
//! puts it in the Keychain) and is dropped. Nothing here stores one, logs one or returns one, and
//! no error is built from one: errors are the core's sentences or fixed ones of this file.

use super::scheduler::{Asked, Scheduler, first_pass_done};
use super::views::{
    SyncAccountRemoved, SyncAccountView, SyncCalendarView, SyncConflictView, SyncEventView,
    SyncGoogleClient, SyncMicrosoftClient, SyncOverview, kinds,
};
use crate::CmdResult;
use chrono::Utc;
use mosaic_core::Error;
use mosaic_core::calendar_subscriptions::SecretStore;
use mosaic_core::calendar_sync::net::Network;
use mosaic_core::calendar_sync::oauth::{
    Cancel, OAuthClient, PendingSignIn, Secret, SignInError, TokenCache,
};
use mosaic_core::calendar_sync::{
    AskedBy, NoSecret, SyncEngine, SyncMode, SyncOutcome, SyncProvider, SyncReport, caldav, engine,
    google, microsoft,
};
use mosaic_core::planner::{
    CreateEvent, EventSyncInfo, PlannerEvent, PlannerService, SyncAccount, SyncAccountStatus,
    SyncLogEntry, UpdateEvent, VAULT_COPY,
};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard};

/// The sentence for a request that would overlap a running pass of the same account.
pub(crate) const BUSY: &str = "this account is syncing right now; try again in a moment";
/// The sentence for a second sign-in while one waits for the browser.
pub(crate) const SIGN_IN_WAITING: &str =
    "a sign-in is already waiting in the browser; finish it or cancel it first";
/// The sentence for signing in again, in the browser, an account that signs in with a password
/// or is of a kind this Mosaic doesn't know.
pub(crate) const NOT_IN_THE_BROWSER: &str = "this account doesn't sign in in the browser";
pub(crate) const BROWSER_FAILED: &str = "Mosaic couldn't open your browser for the sign-in";
/// Shown after removing a Google account when Google didn't confirm that the sign-in ended.
pub(crate) const ACCESS_NOT_CONFIRMED: &str = "The account was removed from Mosaic, but Google didn't confirm that Mosaic's access ended. You can remove Mosaic's access in your Google account, under Security, in the list of third-party apps with access.";
/// What an account's card says after a pass of it ended in a panic, until its next pass.
pub(crate) const STOPPED: &str =
    "the last sync of this account stopped unexpectedly; Mosaic tries again by itself";
const UNKNOWN_KIND: &str = "this version of Mosaic can't sync that kind of calendar account";
const CLIENT_IN_USE: &str = "a Google account in this vault signs in with this OAuth client; remove that account first, or replace the client instead";
const MICROSOFT_CLIENT_IN_USE: &str = "an Outlook account in this vault signs in with this app registration; remove that account first, or replace the registration instead";

/// Runs a future to its end on the calling thread, which must not be one of the async
/// runtime's own (commands call this inside `spawn_blocking`, passes on a thread of their own).
fn wait<T>(future: impl Future<Output = T>) -> T {
    tauri::async_runtime::block_on(future)
}

fn invalid(message: impl Into<String>) -> Error {
    Error::Invalid(message.into())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Where the id of the owner's Google OAuth client, and the client id and tenant of their
/// Microsoft app registration, are kept. None of them is a secret (a Google client's secret is in
/// the Keychain; a Microsoft registration has none); they are the app's to remember, not a
/// vault's.
pub(crate) trait ClientIds: Send + Sync {
    fn google(&self) -> Option<String>;
    fn set_google(&self, id: Option<&str>) -> CmdResult<()>;
    /// The client id and the tenant.
    fn microsoft(&self) -> Option<(String, String)>;
    fn set_microsoft(&self, client: Option<(&str, &str)>) -> CmdResult<()>;
}

/// Opens an address in the system browser. The address of a sign-in goes here and nowhere else.
pub(crate) trait Browser {
    /// `false`: the browser could not be opened.
    fn open(&self, address: &str) -> bool;
}

/// What reaching calendar services needs: the Keychain, the network, Google's and Microsoft's
/// addresses and this process's access tokens.
pub(crate) struct Backend<S> {
    pub secrets: S,
    pub network: Network,
    pub google: google::Service,
    pub microsoft: microsoft::Service,
    pub tokens: Arc<TokenCache>,
    pub client_ids: Box<dyn ClientIds>,
}

impl<S: SecretStore> Backend<S> {
    fn google(&self) -> google::Google<'_, S> {
        google::Google::with(
            self.google.clone(),
            self.network.clone(),
            &self.secrets,
            self.tokens.clone(),
        )
    }

    /// The client a sign-in starts with: the one in the app's settings.
    fn google_client_id(&self) -> CmdResult<String> {
        self.client_ids
            .google()
            .filter(|id| !id.trim().is_empty())
            .ok_or_else(|| SignInError::MissingClient.into())
    }

    fn microsoft(&self) -> microsoft::Microsoft<'_, S> {
        microsoft::Microsoft::with(
            self.microsoft.clone(),
            self.network.clone(),
            &self.secrets,
            self.tokens.clone(),
        )
    }

    /// The registration a sign-in starts with: the one in the app's settings.
    fn microsoft_client_id(&self) -> CmdResult<(String, String)> {
        self.client_ids
            .microsoft()
            .filter(|(id, tenant)| !id.trim().is_empty() && !tenant.trim().is_empty())
            .ok_or_else(|| invalid(microsoft::CLIENT_MISSING))
    }

    pub(crate) fn microsoft_client(&self) -> SyncMicrosoftClient {
        let saved = self.client_ids.microsoft();
        SyncMicrosoftClient {
            ready: self.microsoft_client_id().is_ok(),
            client_id: saved.as_ref().map(|(id, _)| id.clone()),
            tenant: saved.map(|(_, tenant)| tenant),
        }
    }

    pub(crate) fn google_client(&self) -> SyncGoogleClient {
        let client_id = self.client_ids.google().filter(|id| !id.trim().is_empty());
        SyncGoogleClient {
            ready: client_id
                .as_deref()
                .is_some_and(|id| self.google().has_client(id)),
            client_id,
        }
    }
}

/// What the app remembers about passes and sign-ins while it runs. Nothing of it is stored.
#[derive(Default)]
pub(crate) struct SyncShared {
    scheduler: Mutex<Scheduler>,
    /// The sign-in that waits for the browser, to cancel it.
    sign_in: Mutex<Option<Cancel>>,
    /// Why the last pass of an account could not even start (its stored settings can't be
    /// read, say). The engine records every other failure with the account itself, and the
    /// core a secret that is not in the Keychain.
    errors: Mutex<HashMap<String, String>>,
}

impl SyncShared {
    pub(crate) fn request(&self, account: &str) -> Asked {
        lock(&self.scheduler).request(account, Utc::now())
    }

    /// [`SyncShared::request`] for a person who chose "Sync now".
    pub(crate) fn request_by_person(&self, account: &str) -> Asked {
        lock(&self.scheduler).request_by_person(account, Utc::now())
    }

    pub(crate) fn running(&self, account: &str) -> bool {
        lock(&self.scheduler).running(account)
    }

    pub(crate) fn signing_in(&self) -> bool {
        lock(&self.sign_in).is_some()
    }

    /// Ends the wait of a sign-in for the browser, if one waits.
    pub(crate) fn cancel_sign_in(&self) {
        if let Some(cancel) = lock(&self.sign_in).as_ref() {
            cancel.cancel();
        }
    }

    /// The scheduler itself, for tests that set up a state no command reaches on its own.
    #[cfg(test)]
    pub(crate) fn with_scheduler<T>(&self, work: impl FnOnce(&mut Scheduler) -> T) -> T {
        work(&mut lock(&self.scheduler))
    }

    /// Gives up a pass that was asked for and could not be started.
    pub(crate) fn abandon(&self, account: &str) {
        let mut scheduler = lock(&self.scheduler);
        scheduler.take_person(account);
        scheduler.free(account);
    }

    /// Takes the account for something that must not overlap a pass. `None`: one is running.
    fn hold<'a>(&'a self, account: &'a str) -> Option<Held<'a>> {
        // The lock is given back before the guard exists: dropping a guard takes it again.
        let taken = lock(&self.scheduler).hold(account);
        taken.then(|| Held {
            shared: self,
            account,
        })
    }
}

/// An account taken for something that is not a pass and must not overlap one. Dropping it
/// gives the account back, also when what held it panicked: without that the account would
/// stay "syncing", with "Sync now" only queueing and removal refused, until the app restarts.
/// A pass that was asked for meanwhile is then owed ([`owed_accounts`]), whether what held the
/// account worked or not.
struct Held<'a> {
    shared: &'a SyncShared,
    account: &'a str,
}

impl Drop for Held<'_> {
    fn drop(&mut self) {
        lock(&self.shared.scheduler).free(self.account);
    }
}

/// The passes of an account that [`run_started`] is running. Dropped before they ended, which
/// only a panic in a pass does, it frees the account and leaves the sentence the card shows.
struct Running<'a> {
    shared: &'a SyncShared,
    account: &'a str,
    ended: bool,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        if self.ended {
            return;
        }
        lock(&self.shared.errors).insert(self.account.to_string(), STOPPED.to_string());
        self.shared.abandon(self.account);
    }
}

fn account(planner: &PlannerService, id: &str) -> CmdResult<SyncAccount> {
    planner
        .sync_accounts()?
        .into_iter()
        .find(|account| account.id == id)
        .ok_or_else(|| Error::NotFound(format!("calendar account {id}")))
}

/// How many changes each account's service can't take, by account id: one read of the events'
/// sync state for however many accounts are shown. A count is only shown on the card, so a read
/// that fails counts none rather than hiding the accounts.
fn unsendable_counts(planner: &PlannerService) -> HashMap<String, u32> {
    counted(planner.sync_event_infos())
}

/// [`unsendable_counts`] of what reading the events' sync state gave.
pub(crate) fn counted(infos: mosaic_core::Result<Vec<EventSyncInfo>>) -> HashMap<String, u32> {
    let mut counts = HashMap::new();
    let infos = infos.unwrap_or_else(|_| {
        // A fixed line only: the error could name the vault's path.
        if cfg!(debug_assertions) {
            eprintln!(
                "mosaic: the events' sync state could not be read; no change counted as unsendable"
            );
        }
        Vec::new()
    });
    for info in infos {
        if info.unsendable.is_some() {
            let count: &mut u32 = counts.entry(info.account_id).or_default();
            *count = count.saturating_add(1);
        }
    }
    counts
}

fn view<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account: SyncAccount,
    unsendable: &HashMap<String, u32>,
) -> CmdResult<SyncAccountView> {
    let calendars = planner.sync_calendars(Some(&account.id))?;
    let running = shared.running(&account.id);
    let error = lock(&shared.errors).get(&account.id).cloned();
    // Asked of the Keychain only for an account that waits to be signed in again.
    let needs_client = account.status == SyncAccountStatus::NeedsCredentials
        && google::GoogleConfig::of(&account).is_ok_and(|config| {
            let client = backend.google_client_id().unwrap_or(config.client_id);
            !backend.google().has_client(&client)
        });
    let unsendable = unsendable.get(&account.id).copied().unwrap_or(0);
    let mut view = SyncAccountView::new(account, calendars, running, Utc::now());
    view.needs_client = needs_client;
    view.unsendable = unsendable;
    if let Some(error) = error {
        view.last_error = Some(error);
    }
    Ok(view)
}

/// Everything the Settings section shows.
pub(crate) fn overview<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
) -> CmdResult<SyncOverview> {
    let unsendable = unsendable_counts(planner);
    let accounts = planner
        .sync_accounts()?
        .into_iter()
        .map(|account| view(planner, backend, shared, account, &unsendable))
        .collect::<CmdResult<Vec<_>>>()?;
    Ok(SyncOverview {
        kinds: kinds(),
        vault_copy: !accounts.is_empty() && planner.sync_vault_is_copy()?,
        vault_copy_message: VAULT_COPY.to_string(),
        google_client: backend.google_client(),
        microsoft_client: backend.microsoft_client(),
        open_conflicts: u32::try_from(planner.sync_conflicts(false)?.len()).unwrap_or(u32::MAX),
        signing_in: shared.signing_in(),
        accounts,
    })
}

/// What one request does with an account's engine.
enum Run<'a> {
    Pass(AskedBy),
    Preview(&'a [String]),
}

async fn run_with<P: SyncProvider>(
    planner: &PlannerService,
    provider: &P,
    secret_read: bool,
    account_id: &str,
    run: &Run<'_>,
) -> mosaic_core::Result<SyncReport> {
    let engine = SyncEngine::new(planner, provider);
    let engine = if secret_read {
        engine.with_secret_read()
    } else {
        engine
    };
    match run {
        Run::Pass(asked_by) => {
            engine
                .sync_account_for(account_id, SyncMode::Apply, *asked_by)
                .await
        }
        Run::Preview(calendars) => engine.preview(account_id, calendars).await,
    }
}

/// Runs `run` with the account's provider, or, when its secret couldn't be had from the
/// Keychain, with what stands in for it ([`NoSecret`]): the engine then ends the pass with
/// nothing asked of the server, as it ends one for that failure, and records only what a real
/// pass would (nothing in a dry run or a vault copy).
fn run_opened<P: SyncProvider>(
    planner: &PlannerService,
    opened: Result<P, NoSecret>,
    account_id: &str,
    run: &Run<'_>,
) -> CmdResult<SyncReport> {
    match opened {
        Ok(provider) => wait(run_with(planner, &provider, true, account_id, run)),
        Err(without) => wait(run_with(planner, &without, false, account_id, run)),
    }
}

fn run<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    account: &SyncAccount,
    run: &Run<'_>,
) -> CmdResult<SyncReport> {
    match account.provider.as_str() {
        caldav::PROVIDER => run_opened(
            planner,
            caldav::open(account, &backend.secrets, backend.network.clone())?,
            &account.id,
            run,
        ),
        google::PROVIDER => run_opened(planner, backend.google().open(account)?, &account.id, run),
        microsoft::PROVIDER => run_opened(
            planner,
            backend.microsoft().open(account)?,
            &account.id,
            run,
        ),
        _ => Err(invalid(UNKNOWN_KIND)),
    }
}

/// How one pass of an account ended, for whoever shows it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct PassEnd {
    pub account_id: String,
    /// `Err`: the pass could not start, with the sentence why.
    pub report: Result<SyncReport, String>,
    /// The pass changed events in Mosaic or may have: views of the planner reload.
    pub changed: bool,
}

/// One pass. `true` in the second place: it was the first pass of a calendar, so one more is
/// owed at once.
fn pass<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
) -> (PassEnd, bool) {
    let before = planner.sync_calendars(Some(account_id)).unwrap_or_default();
    let asked_by = match lock(&shared.scheduler).take_person(account_id) {
        true => AskedBy::Person,
        false => AskedBy::Schedule,
    };
    let report = account(planner, account_id)
        .and_then(|account| run(planner, backend, &account, &Run::Pass(asked_by)))
        .map_err(|error| error.to_string());
    match &report {
        Ok(_) => lock(&shared.errors).remove(account_id),
        Err(error) => lock(&shared.errors).insert(account_id.to_string(), error.clone()),
    };
    let after = planner.sync_calendars(Some(account_id)).unwrap_or_default();
    let completed = matches!(&report, Ok(report) if report.outcome == SyncOutcome::Completed);
    let follow_up = completed && first_pass_done(&before, &after);
    let changed = report.as_ref().is_ok_and(|report| {
        report
            .calendars
            .iter()
            .any(|calendar| !calendar.changes.is_empty())
    });
    (
        PassEnd {
            account_id: account_id.to_string(),
            report,
            changed,
        },
        follow_up,
    )
}

/// Runs the pass that [`SyncShared::request`] answered [`Asked::Start`] for, and every pass that
/// is owed after it: one more when one was asked for meanwhile, one more after a calendar's
/// first pass. `ended` hears of each. Blocks until the account is free again.
pub(crate) fn run_started<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
    ended: &dyn Fn(&PassEnd),
) {
    let mut running = Running {
        shared,
        account: account_id,
        ended: false,
    };
    loop {
        let (end, follow_up) = pass(planner, backend, shared, account_id);
        let unsent = !follow_up && unsent_accounts(planner).iter().any(|id| id == account_id);
        let more = {
            let mut scheduler = lock(&shared.scheduler);
            scheduler.sent(account_id, unsent, Utc::now());
            scheduler.finished(account_id, follow_up, Utc::now())
        };
        // The account is free (or taken for the next pass) before anyone hears of this one.
        running.ended = !more;
        ended(&end);
        if !more {
            break;
        }
        running.ended = false;
    }
}

/// The accounts the timer starts a pass for now. None in a vault that is a copy, none when
/// the planner can't be read, and none when there is no account.
pub(crate) fn due_accounts(planner: &PlannerService, shared: &SyncShared) -> Vec<String> {
    let Ok(accounts) = planner.sync_accounts() else {
        return Vec::new();
    };
    if accounts.is_empty() || planner.sync_vault_is_copy().unwrap_or(true) {
        return Vec::new();
    }
    let now = Utc::now();
    let scheduler = lock(&shared.scheduler);
    accounts
        .iter()
        .filter(|account| scheduler.due(account, now))
        .map(|account| account.id.clone())
        .collect()
}

/// The accounts of this vault that a pass was asked for while a command held them (a dry run,
/// a new password, a sign-in, a removal that failed). The caller asks for those passes: after
/// every such command, whatever became of it, and on the timer.
pub(crate) fn owed_accounts(planner: &PlannerService, shared: &SyncShared) -> Vec<String> {
    let owed = lock(&shared.scheduler).take_owed();
    if owed.is_empty() {
        return owed;
    }
    let known = planner.sync_accounts().unwrap_or_default();
    let (owed, dropped): (Vec<_>, Vec<_>) = owed
        .into_iter()
        .partition(|id| known.iter().any(|account| &account.id == id));
    // A pass that is dropped (its vault is no longer the open one) takes its "Sync now" with
    // it: otherwise the next pass of that account, whenever its vault is open again, would skip
    // Mosaic's wait for a person who asked long before.
    if !dropped.is_empty() {
        let mut scheduler = lock(&shared.scheduler);
        for id in &dropped {
            scheduler.take_person(id);
        }
    }
    owed
}

/// The accounts a change made in Mosaic starts a pass for now: those that have something to
/// send, may run, and are not held back after passes that left the same work behind.
pub(crate) fn outbound_accounts(planner: &PlannerService, shared: &SyncShared) -> Vec<String> {
    let unsent = unsent_accounts(planner);
    let now = Utc::now();
    let scheduler = lock(&shared.scheduler);
    unsent
        .into_iter()
        .filter(|account| scheduler.may_send(account, now))
        .collect()
}

/// The accounts that have a change made in Mosaic to send now and may run: the core names
/// them, and no other account is asked because one of them has work.
fn unsent_accounts(planner: &PlannerService) -> Vec<String> {
    let unsent = planner.sync_outbound_accounts().unwrap_or_default();
    if unsent.is_empty() {
        return unsent;
    }
    let now = Utc::now();
    planner
        .sync_accounts()
        .unwrap_or_default()
        .iter()
        .filter(|account| account.status == SyncAccountStatus::Active)
        .filter(|account| Scheduler::may_run(account, now) && unsent.contains(&account.id))
        .map(|account| account.id.clone())
        .collect()
}

/// The accounts "Sync now" is for: the named one, or all that are not paused.
pub(crate) fn accounts_to_sync(
    planner: &PlannerService,
    account_id: Option<&str>,
) -> CmdResult<Vec<String>> {
    if planner.sync_vault_is_copy()? {
        return Err(invalid(VAULT_COPY));
    }
    match account_id {
        Some(id) => Ok(vec![account(planner, id)?.id]),
        None => Ok(planner
            .sync_accounts()?
            .into_iter()
            .filter(|account| account.status != SyncAccountStatus::Disabled)
            .map(|account| account.id)
            .collect()),
    }
}

/// What a first pass of `calendar_ids` would bring in, without changing anything in Mosaic or
/// on the server.
pub(crate) fn preview<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
    calendar_ids: &[String],
) -> CmdResult<SyncReport> {
    let account = account(planner, account_id)?;
    let known = planner.sync_calendars(Some(account_id))?;
    if let Some(unknown) = calendar_ids
        .iter()
        .find(|id| !known.iter().any(|calendar| &calendar.id == *id))
    {
        return Err(Error::NotFound(format!("calendar {unknown}")));
    }
    let Some(held) = shared.hold(account_id) else {
        return Err(invalid(BUSY));
    };
    let _held = held;
    run(planner, backend, &account, &Run::Preview(calendar_ids))
}

/// Connects a CalDAV account with a password. Nothing is imported: its calendars come switched
/// off, for the person to look at ([`preview`]) and switch on.
pub(crate) fn connect_caldav<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    request: caldav::ConnectRequest,
) -> CmdResult<SyncAccountView> {
    if request.server.trim().is_empty() {
        return Err(invalid("enter the calendar server's address"));
    }
    let mut request = request;
    if request.name.trim().is_empty() {
        request.name = request.username.trim().to_string();
    }
    let (account, _) = wait(caldav::connect(
        planner,
        &backend.secrets,
        backend.network.clone(),
        request,
    ))?;
    view(
        planner,
        backend,
        shared,
        account,
        &unsendable_counts(planner),
    )
}

/// Saves a new password for a CalDAV account the server refused, and lets it sync again.
pub(crate) fn update_password<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
    password: &str,
) -> CmdResult<SyncAccountView> {
    let account = account(planner, account_id)?;
    if account.provider != caldav::PROVIDER {
        return Err(invalid("this account doesn't sign in with a password"));
    }
    if password.is_empty() {
        return Err(invalid("enter the new password"));
    }
    let Some(held) = shared.hold(account_id) else {
        return Err(invalid(BUSY));
    };
    let updated = wait(caldav::update_password(
        planner,
        &backend.secrets,
        backend.network.clone(),
        account_id,
        password,
    ));
    drop(held);
    lock(&shared.errors).remove(account_id);
    view(
        planner,
        backend,
        shared,
        updated?,
        &unsendable_counts(planner),
    )
}

/// Keeps the owner's Google OAuth client: from the file Google lets them download, or from the
/// id and the secret typed in. The secret goes to the Keychain; the id to the app's settings.
pub(crate) fn save_google_client<S: SecretStore>(
    backend: &Backend<S>,
    file: Option<&str>,
    client_id: Option<&str>,
    client_secret: Option<&str>,
) -> CmdResult<SyncGoogleClient> {
    let client = match (file, client_id, client_secret) {
        (Some(text), _, _) if !text.trim().is_empty() => OAuthClient::from_file(text)?,
        (_, Some(id), Some(secret)) if !id.trim().is_empty() && !secret.trim().is_empty() => {
            OAuthClient {
                id: id.trim().to_string(),
                secret: Some(Secret::new(secret.trim())),
            }
        }
        _ => return Err(SignInError::MissingClient.into()),
    };
    backend.google().save_client(&client)?;
    backend.client_ids.set_google(Some(client.id.trim()))?;
    Ok(backend.google_client())
}

/// Forgets the owner's Google OAuth client. Refused while an account of the open vault signs
/// in with it: that account would stop syncing.
pub(crate) fn forget_google_client<S: SecretStore>(
    planner: Option<&PlannerService>,
    backend: &Backend<S>,
) -> CmdResult<SyncGoogleClient> {
    let Some(id) = backend.client_ids.google() else {
        return Ok(backend.google_client());
    };
    if let Some(planner) = planner {
        let in_use = planner.sync_accounts()?.iter().any(|account| {
            google::GoogleConfig::of(account).is_ok_and(|config| config.client_id == id)
        });
        if in_use {
            return Err(invalid(CLIENT_IN_USE));
        }
    }
    backend.google().forget_client(&id);
    backend.client_ids.set_google(None)?;
    Ok(backend.google_client())
}

/// Keeps the owner's Microsoft app registration: its client id (a GUID) and the tenant to sign in
/// through. Neither is a secret, and nothing goes to the Keychain.
pub(crate) fn save_microsoft_client<S: SecretStore>(
    backend: &Backend<S>,
    client_id: &str,
    tenant: &str,
) -> CmdResult<SyncMicrosoftClient> {
    let id = microsoft::client_id(client_id).ok_or_else(|| {
        invalid(if client_id.trim().is_empty() {
            microsoft::CLIENT_MISSING
        } else {
            microsoft::CLIENT_ID_INVALID
        })
    })?;
    let tenant = microsoft::tenant(tenant).ok_or_else(|| invalid(microsoft::TENANT_INVALID))?;
    backend.client_ids.set_microsoft(Some((&id, &tenant)))?;
    Ok(backend.microsoft_client())
}

/// Forgets the owner's Microsoft app registration. Refused while an account of the open vault
/// signs in with that client id: signing it in again would need it.
pub(crate) fn forget_microsoft_client<S: SecretStore>(
    planner: Option<&PlannerService>,
    backend: &Backend<S>,
) -> CmdResult<SyncMicrosoftClient> {
    let Some((id, _)) = backend.client_ids.microsoft() else {
        return Ok(backend.microsoft_client());
    };
    if let Some(planner) = planner {
        let in_use = planner.sync_accounts()?.iter().any(|account| {
            microsoft::MicrosoftConfig::of(account).is_ok_and(|config| config.client_id == id)
        });
        if in_use {
            return Err(invalid(MICROSOFT_CLIENT_IN_USE));
        }
    }
    backend.client_ids.set_microsoft(None)?;
    Ok(backend.microsoft_client())
}

/// Clears the waiting sign-in when the wait ends, however it ends.
struct Waiting<'a>(&'a SyncShared);

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        *lock(&self.0.sign_in) = None;
    }
}

/// Starts a sign-in with `begin`, opens the browser for it and hands it to `then`, which waits
/// for the browser. One at a time, whichever service it is for; [`SyncShared::cancel_sign_in`]
/// ends the wait.
fn signed_in<T>(
    shared: &SyncShared,
    browser: &dyn Browser,
    begin: impl FnOnce() -> CmdResult<PendingSignIn>,
    then: impl FnOnce(PendingSignIn) -> CmdResult<T>,
) -> CmdResult<T> {
    let sign_in = {
        let mut waiting = lock(&shared.sign_in);
        if waiting.is_some() {
            return Err(invalid(SIGN_IN_WAITING));
        }
        let sign_in = begin()?;
        *waiting = Some(sign_in.canceller());
        sign_in
    };
    let _waiting = Waiting(shared);
    if !browser.open(sign_in.url()) {
        sign_in.canceller().cancel();
        return Err(invalid(BROWSER_FAILED));
    }
    then(sign_in)
}

/// Connects a Google account: opens the browser, waits for the person to agree there (five
/// minutes at most, or until cancelled), and stores the account with its calendars switched off.
pub(crate) fn sign_in_google<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    browser: &dyn Browser,
    request: google::ConnectRequest,
) -> CmdResult<SyncAccountView> {
    // Said before the browser opens, not after the person signed in there.
    let address = request.address.trim().to_string();
    if !address.contains('@') || address.chars().any(char::is_whitespace) {
        return Err(invalid("enter the account's Google address"));
    }
    if planner.sync_vault_is_copy()? {
        return Err(invalid(VAULT_COPY));
    }
    let mut request = request;
    if request.name.trim().is_empty() {
        request.name = address;
    }
    let client_id = backend.google_client_id()?;
    let google = backend.google();
    let (account, _) = signed_in(
        shared,
        browser,
        || google.begin_sign_in(&client_id),
        |sign_in| wait(google.connect(planner, sign_in, request)),
    )?;
    view(
        planner,
        backend,
        shared,
        account,
        &unsendable_counts(planner),
    )
}

/// Connects an Outlook account: opens the browser, waits for the person to sign in there (five
/// minutes at most, or until cancelled), and stores the account with its calendars switched off.
pub(crate) fn sign_in_microsoft<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    browser: &dyn Browser,
    request: microsoft::ConnectRequest,
) -> CmdResult<SyncAccountView> {
    if planner.sync_vault_is_copy()? {
        return Err(invalid(VAULT_COPY));
    }
    let mut request = request;
    if request.name.trim().is_empty() {
        request.name = "Outlook".into();
    }
    let (client_id, tenant) = backend.microsoft_client_id()?;
    let microsoft = backend.microsoft();
    let (account, _) = signed_in(
        shared,
        browser,
        || microsoft.begin_sign_in(&client_id, &tenant),
        |sign_in| wait(microsoft.connect(planner, sign_in, request)),
    )?;
    view(
        planner,
        backend,
        shared,
        account,
        &unsendable_counts(planner),
    )
}

/// Signs an account that signs in in the browser in again, keeping its calendars and events.
/// Another person's account is refused by the core, and nothing changes then.
pub(crate) fn reauthorize<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    browser: &dyn Browser,
    account_id: &str,
) -> CmdResult<SyncAccountView> {
    let account = account(planner, account_id)?;
    // Which service, and the registration to sign in with. Google: the client in the app's
    // settings (the newest); else the one the account signed in with. Microsoft: the account's
    // own registration, with the tenant in the settings only when they hold that same
    // registration; another one may be for another tenant, where this account can't sign in.
    enum Service {
        Google(String),
        Microsoft(String, String),
    }
    let service = match account.provider.as_str() {
        microsoft::PROVIDER => {
            let config = microsoft::MicrosoftConfig::of(&account)?;
            let (id, tenant) = backend
                .microsoft_client_id()
                .ok()
                .filter(|(id, _)| id.eq_ignore_ascii_case(&config.client_id))
                .unwrap_or((config.client_id, config.tenant));
            Service::Microsoft(id, tenant)
        }
        google::PROVIDER => {
            let config = google::GoogleConfig::of(&account)?;
            Service::Google(backend.google_client_id().unwrap_or(config.client_id))
        }
        _ => return Err(invalid(NOT_IN_THE_BROWSER)),
    };
    if planner.sync_vault_is_copy()? {
        return Err(invalid(VAULT_COPY));
    }
    let Some(held) = shared.hold(account_id) else {
        return Err(invalid(BUSY));
    };
    let done = match service {
        Service::Google(client_id) => {
            let google = backend.google();
            signed_in(
                shared,
                browser,
                || google.begin_sign_in(&client_id),
                |sign_in| wait(google.reauthorize(planner, sign_in, account_id)),
            )
        }
        Service::Microsoft(client_id, tenant) => {
            let microsoft = backend.microsoft();
            signed_in(
                shared,
                browser,
                || microsoft.begin_sign_in(&client_id, &tenant),
                |sign_in| wait(microsoft.reauthorize(planner, sign_in, account_id)),
            )
        }
    };
    drop(held);
    let account = done?;
    lock(&shared.errors).remove(account_id);
    view(
        planner,
        backend,
        shared,
        account,
        &unsendable_counts(planner),
    )
}

/// Switches a calendar on or off, or read-only in Mosaic.
pub(crate) fn set_calendar(
    planner: &PlannerService,
    calendar_id: &str,
    enabled: Option<bool>,
    read_only: Option<bool>,
) -> CmdResult<SyncCalendarView> {
    Ok(planner
        .sync_set_calendar(calendar_id, enabled, read_only)?
        .into())
}

/// The person confirms the deletions a pass held back for a calendar. The next pass makes them.
/// `seen_at` and `seen_deletions` name the report they looked at: when a later pass has put
/// another in its place, the core refuses and nothing is allowed.
pub(crate) fn confirm_deletions(
    planner: &PlannerService,
    calendar_id: &str,
    seen_at: &str,
    seen_deletions: u32,
) -> CmdResult<SyncCalendarView> {
    Ok(planner
        .sync_confirm_deletions(calendar_id, seen_at, seen_deletions)?
        .into())
}

/// Has a calendar listed from the start at its next pass.
pub(crate) fn relist_calendar(
    planner: &PlannerService,
    calendar_id: &str,
) -> CmdResult<SyncCalendarView> {
    Ok(planner.sync_relist_calendar(calendar_id)?.into())
}

/// Pauses an account, or lets a paused one sync again.
pub(crate) fn set_account_enabled<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
    enabled: bool,
) -> CmdResult<SyncAccountView> {
    let account = account(planner, account_id)?;
    let status = match (enabled, account.status) {
        (false, _) => SyncAccountStatus::Disabled,
        (true, SyncAccountStatus::Disabled) => SyncAccountStatus::Active,
        // Not paused: there is nothing to resume, and a refused sign-in stays refused.
        (true, _) => {
            return view(
                planner,
                backend,
                shared,
                account,
                &unsendable_counts(planner),
            );
        }
    };
    let account = planner.sync_set_account_status(account_id, status, None)?;
    view(
        planner,
        backend,
        shared,
        account,
        &unsendable_counts(planner),
    )
}

/// Removes an account from Mosaic: its events stay as local events, or go to Mosaic's Trash.
/// Nothing changes in the calendars on the server.
pub(crate) fn remove_account<S: SecretStore>(
    planner: &PlannerService,
    backend: &Backend<S>,
    shared: &SyncShared,
    account_id: &str,
    trash_events: bool,
) -> CmdResult<SyncAccountRemoved> {
    let account = account(planner, account_id)?;
    let Some(held) = shared.hold(account_id) else {
        return Err(invalid(BUSY));
    };
    let removed = match account.provider.as_str() {
        google::PROVIDER => wait(backend.google().remove_account(
            planner,
            account_id,
            trash_events,
        ))
        .map(|confirmed| (!confirmed).then(|| ACCESS_NOT_CONFIRMED.to_string())),
        microsoft::PROVIDER => backend
            .microsoft()
            .remove_account(planner, account_id, trash_events)
            .map(|notice| Some(notice.to_string())),
        _ => engine::remove_account(planner, &backend.secrets, account_id, trash_events)
            .map(|()| None),
    };
    drop(held);
    let notice = removed?;
    lock(&shared.errors).remove(account_id);
    lock(&shared.scheduler).forget(account_id);
    Ok(SyncAccountRemoved { notice })
}

/// The person chooses to sync calendars from this copy of the vault.
pub(crate) fn adopt_vault(planner: &PlannerService) -> CmdResult<()> {
    planner.sync_adopt_vault()
}

pub(crate) fn conflicts(
    planner: &PlannerService,
    include_resolved: bool,
) -> CmdResult<Vec<SyncConflictView>> {
    Ok(planner
        .sync_conflicts(include_resolved)?
        .into_iter()
        .map(SyncConflictView::from)
        .collect())
}

pub(crate) fn restore_conflict(planner: &PlannerService, id: i64) -> CmdResult<PlannerEvent> {
    planner.sync_restore_conflict(id)
}

pub(crate) fn dismiss_conflict(planner: &PlannerService, id: i64) -> CmdResult<()> {
    planner.sync_dismiss_conflict(id)
}

/// The sync log, newest first: at most 200 entries a page.
pub(crate) fn log(
    planner: &PlannerService,
    before_id: Option<i64>,
    limit: u32,
) -> CmdResult<Vec<SyncLogEntry>> {
    planner.sync_log(before_id, limit.clamp(1, 200) as usize)
}

pub(crate) fn event_infos(planner: &PlannerService) -> CmdResult<Vec<SyncEventView>> {
    Ok(planner
        .sync_event_infos()?
        .into_iter()
        .map(SyncEventView::from)
        .collect())
}

pub(crate) fn create_event(
    planner: &PlannerService,
    input: CreateEvent,
    calendar_id: &str,
) -> CmdResult<PlannerEvent> {
    planner.sync_create_event_in_calendar(input, calendar_id)
}

/// Puts a local event into a synced calendar, after rewriting it with `edit` when the person
/// changed it in the same dialog. One change: a refused move leaves the event unedited too.
pub(crate) fn move_event(
    planner: &PlannerService,
    event_id: &str,
    calendar_id: &str,
    edit: Option<UpdateEvent>,
) -> CmdResult<SyncEventView> {
    Ok(planner
        .sync_move_event_to_calendar(event_id, calendar_id, edit)?
        .into())
}
