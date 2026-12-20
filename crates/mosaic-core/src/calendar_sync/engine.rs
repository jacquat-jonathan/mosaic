//! One sync pass for one account: list its calendars, pull what changed, reconcile it with the
//! planner, send what was changed in Mosaic, and record what happened.
//!
//! A pass never trusts its own memory: everything it needs to continue is in the planner
//! database before the next step starts, every remote write is conditional on the version last
//! seen, and after every write the item is read back. So a pass that stops anywhere (a crash, a
//! lost connection, the app quitting) is simply run again.

use super::model::{DecodeContext, RemoteCalendar, RemoteItem, SeriesState};
use super::provider::{ChangeSet, EncodeRequest, ProviderError, SetupProblem, SyncProvider};
use crate::calendar_subscriptions::SecretStore;
use crate::error::{Error, Result};
use crate::planner::{
    Link, LogEntry, PlannerService, PushPlan, ReconcileMode, SyncAccount, SyncAccountStatus,
    SyncAction, SyncCalendar, SyncChange, SyncDirection, SyncGuardTrip,
};
use chrono::{DateTime, Duration, SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

/// A pass holds deletions back when they are more than this many events...
pub const GUARD_MIN_DELETIONS: u32 = 10;
/// ...and more than this share of the calendar's events, in percent.
pub const GUARD_MAX_PERCENT: u32 = 20;
/// A calendar of at least this many events that would lose every one of them is held back too.
pub const GUARD_EVERYTHING_FROM: u32 = 3;
/// How many titles a held-back deletion lists.
const GUARD_TITLES: usize = 20;
/// The longest wait after failed passes, and the longest `Retry-After` that is honoured.
const MAX_ACCOUNT_BACKOFF: Duration = Duration::hours(6);
const MAX_RETRY_AFTER: Duration = Duration::hours(24);

/// What a failed pass records as the account's error when the server itself said how long to
/// stay away (`Retry-After`), instead of [`ProviderError::Busy`]'s own words. It is also how the
/// account's wait is known to be the server's: see [`server_asked_to_wait`].
pub const SERVER_ASKED_TO_WAIT: &str = "the calendar server is busy and asked Mosaic to wait";

/// Who a pass is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AskedBy {
    /// Nobody in person: the app's timer, a change made in Mosaic, a pass owed after another.
    Schedule,
    /// A person chose "Sync now" (or "Try now") for this account.
    Person,
}

/// Whether the wait the account is in (`backoff_until`) is one its server asked for. Such a wait
/// holds for every pass. It is the whole stored wait, also where Mosaic's own wait after that
/// many failures was the longer of the two: which part was the server's is not stored.
pub fn server_asked_to_wait(account: &SyncAccount) -> bool {
    account.backoff_until.is_some() && account.last_error.as_deref() == Some(SERVER_ASKED_TO_WAIT)
}
/// How long after the server said it is busy without saying for how long (a 429 or 503 without
/// `Retry-After`, Google's 403 `rateLimitExceeded`) a pass a person asks for waits, so that
/// clicking "Sync now" again and again does not send a request each time to a server that is
/// rate-limiting. Mosaic's own, longer wait after several such failures is still skipped.
pub const PERSON_AFTER_BUSY: Duration = Duration::minutes(1);

/// Why an event is marked as one the service can't take when a send meant to carry the rest of
/// it, after a send that carried part of it, added nothing.
pub const SENT_IN_PART: &str = "Mosaic couldn't send all of this change";

/// Mosaic's own wait after `failures` failed passes in a row: a minute, doubling, up to six hours.
fn own_wait(failures: u32) -> Duration {
    Duration::minutes(1)
        .checked_mul(1 << failures.min(16).saturating_sub(1))
        .unwrap_or(MAX_ACCOUNT_BACKOFF)
        .min(MAX_ACCOUNT_BACKOFF)
}

/// The earliest time a pass a person asks for ("Sync now", "Try now") runs, or `None` when it
/// runs at once. It is the account's whole wait when the server said how long to stay away
/// ([`server_asked_to_wait`]); [`PERSON_AFTER_BUSY`] after the failure when the server said it
/// is busy without saying how long; otherwise a person's pass does not wait.
pub fn person_may_pass_at(account: &SyncAccount) -> Option<DateTime<Utc>> {
    let until = DateTime::parse_from_rfc3339(account.backoff_until.as_deref()?)
        .ok()?
        .with_timezone(&Utc);
    if server_asked_to_wait(account) {
        return Some(until);
    }
    let busy = ProviderError::Busy { retry_after: None }.to_string();
    if account.last_error.as_deref() != Some(busy.as_str()) {
        return None;
    }
    // The wait was set when that pass failed, and was Mosaic's own: it says when that was.
    let failed_at = until - own_wait(account.failures);
    Some(until.min(failed_at + PERSON_AFTER_BUSY))
}

/// How often one queued event is looked at again within a pass (after a conflict was settled).
const PUSH_ROUNDS: usize = 3;
/// How many answers a provider may split one calendar's changes into within one pass. Each is
/// stored before the next is asked for, so a calendar that needs more (over 2 GB of event text
/// at the CalDAV provider's 32 MB an answer) is finished by the following passes.
const MAX_PULL_ROUNDS: usize = 64;

/// The time a pass works with. Tests pass their own.
pub trait Clock: Sync {
    fn now(&self) -> DateTime<Utc>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> DateTime<Utc> {
        Utc::now()
    }
}

/// How one round of pulling a calendar ended.
enum PullRound {
    /// The provider has more to give: ask again.
    More,
    /// The deletion guard holds the calendar back.
    Held,
    Done,
}

/// Whether a pass changes anything.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncMode {
    Apply,
    /// A dry run: reads from the server, writes nothing anywhere, and reports what a pass would do.
    Plan,
}

/// The points between two steps of a pass, where a test can stop it as a crash would.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncStep {
    CalendarsListed,
    ChangesFetched,
    ItemReconciled,
    RemovalReconciled,
    PullFinished,
    BeforeWrite,
    AfterWrite,
    WriteRecorded,
    ReadBack,
    PushFinished,
}

/// How a pass ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SyncOutcome {
    Completed,
    /// The account is switched off.
    Disabled,
    /// The server refused the sign-in: nothing is sent until new credentials are saved.
    NeedsCredentials,
    /// This vault is a copy of the one the account was connected in (restored from a backup, or
    /// duplicated): nothing is synced here until the person chooses to
    /// ([`PlannerService::sync_adopt_vault`]).
    VaultCopy,
    /// Something outside Mosaic has to be set up before the account can sync; `message` says
    /// what. Nothing was concluded about any event. Passes are tried again, the next not
    /// before `retry_at`, and the first that works ends this.
    NeedsSetup {
        problem: SetupProblem,
        message: String,
        retry_at: Option<String>,
    },
    /// Earlier passes failed or the server asked to wait: no pass before `until`.
    Waiting {
        until: String,
    },
    /// The pass stopped early. What was queued is still queued.
    Failed {
        message: String,
        retry_at: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CalendarSyncReport {
    pub calendar_id: String,
    pub name: String,
    /// What the pass did (or, in a dry run, would do), without the events it left as they are.
    pub changes: Vec<SyncChange>,
    /// Deletions the pass held back; see [`SyncGuardTrip`].
    pub needs_confirmation: Option<SyncGuardTrip>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SyncReport {
    pub account_id: String,
    pub dry_run: bool,
    pub outcome: SyncOutcome,
    pub calendars: Vec<CalendarSyncReport>,
}

/// The Keychain id of an account's secret (a password, later a token).
pub fn secret_id(account_id: &str) -> String {
    format!("calsync-{account_id}")
}

/// Forgets an account and its secret. Its events stay in Mosaic, or go to Mosaic's Trash with
/// `trash_events`; nothing changes on the server.
pub fn remove_account(
    planner: &PlannerService,
    secrets: &impl SecretStore,
    account_id: &str,
    trash_events: bool,
) -> Result<()> {
    planner.sync_remove_account(account_id, trash_events)?;
    secrets.delete(&secret_id(account_id));
    Ok(())
}

/// Records that an account's secret is not in the Keychain: the account waits for credentials
/// with `detail` as its sentence, as after a refused sign-in, so the person is led to enter them
/// again. Nothing was asked of the server, so no failure is counted and no wait is set. An
/// account that is switched off or waits for credentials already stays as it is.
fn credentials_missing(
    planner: &PlannerService,
    account_id: &str,
    detail: &str,
    at: &str,
) -> Result<()> {
    let mut store = planner.write_store()?;
    let account = store.sync_account(account_id)?;
    if waits_for_missing_secret(&account) {
        // Already waiting for a secret that is not in the Keychain: it says what is missing now
        // (a Google client set up again leaves the sign-in to do), and nothing more. A pass of
        // such an account runs at every interval: no log line, and no write when nothing changed.
        if account.status_detail.as_deref() != Some(detail) && SECRET_MISSING.contains(&detail) {
            store.sync_set_account_status(
                account_id,
                SyncAccountStatus::NeedsCredentials,
                Some(detail),
                at,
            )?;
        }
        return Ok(());
    }
    if !matches!(
        account.status,
        SyncAccountStatus::Active | SyncAccountStatus::NeedsSetup
    ) {
        return Ok(());
    }
    let account = store.sync_set_account_status(
        account_id,
        SyncAccountStatus::NeedsCredentials,
        Some(detail),
        at,
    )?;
    store.sync_write_log(
        at,
        &LogEntry {
            account_id: Some(account_id),
            title: &account.name,
            action: "account",
            result: "failed",
            detail: Some(detail),
            ..LogEntry::default()
        },
    )
}

/// The sentences an account waits for credentials with when its secret was not in the Keychain
/// ([`ProviderError::SecretMissing`]), rather than because the server refused it.
const SECRET_MISSING: [&str; 3] = [
    super::caldav::PASSWORD_MISSING,
    super::google::SIGN_IN_MISSING,
    super::google::CLIENT_MISSING,
];

/// Whether the account waits for credentials only because its secret was not in this Mac's
/// Keychain. Such an account is looked at again on the timer: when the secret is back (the
/// Keychain restored, say), a pass started with it ([`SyncEngine::with_secret_read`]) lets it
/// sync again without the person entering anything. Nothing is asked of the server meanwhile.
pub fn waits_for_missing_secret(account: &SyncAccount) -> bool {
    account.status == SyncAccountStatus::NeedsCredentials
        && account
            .status_detail
            .as_deref()
            .is_some_and(|detail| SECRET_MISSING.contains(&detail))
}

/// Stands in for an account's provider when its secret couldn't be had from the Keychain: every
/// request fails before anything is sent, so the engine ends the pass as it ends one for that
/// failure, with nothing asked of the server. [`NoSecret::Missing`]: the Keychain confirmed the
/// entry is not there, and the account waits for credentials. [`NoSecret::Unreadable`]: it
/// couldn't be read (locked, the read refused or cancelled), which says nothing about the
/// sign-in: the pass fails as [`ProviderError::Keychain`] with the usual wait, and the account's
/// state stays as it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoSecret {
    Missing(&'static str),
    Unreadable,
}

impl NoSecret {
    fn error(&self) -> ProviderError {
        match self {
            NoSecret::Missing(detail) => ProviderError::SecretMissing(detail),
            NoSecret::Unreadable => ProviderError::Keychain,
        }
    }
}

impl SyncProvider for NoSecret {
    fn missing_secret(&self) -> Option<&'static str> {
        match self {
            NoSecret::Missing(detail) => Some(detail),
            NoSecret::Unreadable => None,
        }
    }

    async fn calendars(&self) -> std::result::Result<Vec<RemoteCalendar>, ProviderError> {
        Err(self.error())
    }

    async fn changes(
        &self,
        _: &str,
        _: Option<&str>,
        _: &[(String, String)],
    ) -> std::result::Result<ChangeSet, ProviderError> {
        Err(self.error())
    }

    async fn fetch(
        &self,
        _: &str,
        _: &str,
    ) -> std::result::Result<Option<RemoteItem>, ProviderError> {
        Err(self.error())
    }

    async fn create(
        &self,
        _: &str,
        _: &str,
        _: &str,
    ) -> std::result::Result<String, ProviderError> {
        Err(self.error())
    }

    async fn update(
        &self,
        _: &str,
        _: &str,
        _: &str,
        _: &str,
    ) -> std::result::Result<(), ProviderError> {
        Err(self.error())
    }

    async fn delete(&self, _: &str, _: &str, _: &str) -> std::result::Result<(), ProviderError> {
        Err(self.error())
    }

    fn decode(&self, _: &str, _: &DecodeContext) -> Vec<super::model::RemoteSeries> {
        Vec::new()
    }

    fn encode(&self, _: &EncodeRequest<'_>) -> std::result::Result<String, ProviderError> {
        Err(self.error())
    }
}

/// What the Keychain gave for one secret of an account: `Ok(())` when it is there, `missing`
/// when the Keychain confirmed it is not, [`NoSecret::Unreadable`] when it couldn't be read.
pub(super) fn secret_there(
    secrets: &impl SecretStore,
    id: &str,
    missing: &'static str,
) -> std::result::Result<(), NoSecret> {
    match secrets.find(id) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err(NoSecret::Missing(missing)),
        Err(_) => Err(NoSecret::Unreadable),
    }
}

/// What reading an account's items needs: the keys `default_timezone` and `own_addresses` of its
/// settings, which every provider's connect step fills in.
pub fn decode_context(account: &SyncAccount) -> DecodeContext {
    DecodeContext {
        default_timezone: account
            .config
            .get("default_timezone")
            .and_then(|value| value.as_str())
            .filter(|zone| zone.parse::<chrono_tz::Tz>().is_ok())
            .unwrap_or("UTC")
            .to_string(),
        own_addresses: account
            .config
            .get("own_addresses")
            .and_then(|value| value.as_array())
            .map(|values| {
                values
                    .iter()
                    .filter_map(|value| value.as_str())
                    .map(super::ics::address)
                    .collect()
            })
            .unwrap_or_default(),
    }
}

/// Whether deleting `deletions` of a calendar's `total` events is held back for confirmation.
pub fn deletion_guard_trips(deletions: u32, total: u32) -> bool {
    (deletions > GUARD_MIN_DELETIONS
        && u64::from(deletions) * 100 > u64::from(total) * u64::from(GUARD_MAX_PERCENT))
        || (total >= GUARD_EVERYTHING_FROM && deletions >= total)
}

fn stamp(at: DateTime<Utc>) -> String {
    at.to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn endless() -> ProviderError {
    ProviderError::Incomplete("the calendar's changes didn't come to an end".into())
}

/// Why a pass stops early.
enum Stop {
    /// The account can't go on (sign-in refused, server busy or unreachable).
    Provider(ProviderError),
    /// The planner failed, or a test stopped the pass.
    Error(Error),
}

impl From<Error> for Stop {
    fn from(error: Error) -> Self {
        Stop::Error(error)
    }
}

/// Whether a provider failure concerns the whole account rather than one calendar or event.
fn stops_account(error: &ProviderError) -> bool {
    matches!(
        error,
        ProviderError::Auth
            | ProviderError::Busy { .. }
            | ProviderError::Unavailable(_)
            | ProviderError::Setup(..)
            | ProviderError::Forbidden
            | ProviderError::Keychain
            | ProviderError::SecretMissing(_)
    )
}

type Interrupt<'a> = &'a (dyn Fn(SyncStep) -> bool + Sync);

/// Runs passes for the accounts of one planner with one provider.
pub struct SyncEngine<'a, P, C = SystemClock> {
    planner: &'a PlannerService,
    provider: &'a P,
    clock: C,
    interrupt: Option<Interrupt<'a>>,
    secret_read: bool,
}

impl<'a, P: SyncProvider> SyncEngine<'a, P, SystemClock> {
    pub fn new(planner: &'a PlannerService, provider: &'a P) -> Self {
        Self {
            planner,
            provider,
            clock: SystemClock,
            interrupt: None,
            secret_read: false,
        }
    }
}

impl<'a, P: SyncProvider, C: Clock> SyncEngine<'a, P, C> {
    pub fn with_clock<D: Clock>(self, clock: D) -> SyncEngine<'a, P, D> {
        SyncEngine {
            planner: self.planner,
            provider: self.provider,
            clock,
            interrupt: self.interrupt,
            secret_read: self.secret_read,
        }
    }

    /// The provider was made with the account's secret just read from the Keychain. A pass of
    /// an account that waits for credentials only because that secret was missing
    /// ([`waits_for_missing_secret`]) then puts it back to syncing first, and runs.
    pub fn with_secret_read(mut self) -> Self {
        self.secret_read = true;
        self
    }

    /// Stops the pass, as a crash would, at the first step boundary for which `interrupt` says so.
    pub fn with_interrupt(mut self, interrupt: Interrupt<'a>) -> Self {
        self.interrupt = Some(interrupt);
        self
    }

    fn at(&self) -> String {
        stamp(self.clock.now())
    }

    fn checkpoint(&self, step: SyncStep) -> Result<()> {
        match self.interrupt {
            Some(interrupt) if interrupt(step) => {
                Err(Error::Invalid("calendar sync was interrupted".into()))
            }
            _ => Ok(()),
        }
    }

    /// Asks the server for the account's calendars and stores the list. New calendars start
    /// switched off: nothing is imported until the person picks them.
    pub async fn refresh_calendars(&self, account_id: &str) -> Result<Vec<SyncCalendar>> {
        self.planner.store()?.sync_account(account_id)?;
        if !self.planner.sync_in_home_vault()? {
            return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
        }
        match self.provider.calendars().await {
            Ok(calendars) => {
                self.planner
                    .write_store()?
                    .sync_store_calendars(account_id, &calendars)?;
            }
            Err(error) => {
                if error == ProviderError::Auth {
                    self.needs_credentials(account_id)?;
                }
                if matches!(error, ProviderError::Setup(..)) {
                    // The account says what to set up, unless it is paused or waits for new
                    // credentials; when the next pass is due and how often one failed stay as
                    // they are.
                    self.planner.write_store()?.sync_account_needs_setup(
                        account_id,
                        &error.to_string(),
                        &self.at(),
                    )?;
                }
                return Err(Error::Invalid(error.to_string()));
            }
        }
        self.planner.store()?.sync_calendars(Some(account_id))
    }

    /// What a pass would do now, without changing anything in Mosaic or on the server.
    pub async fn plan(&self, account_id: &str) -> Result<SyncReport> {
        self.sync_account(account_id, SyncMode::Plan).await
    }

    /// [`SyncEngine::plan`], with the calendars in `calendar_ids` looked at as if they were
    /// switched on: what switching them on would bring in, for the person to see first.
    pub async fn preview(&self, account_id: &str, calendar_ids: &[String]) -> Result<SyncReport> {
        self.run(account_id, SyncMode::Plan, calendar_ids, AskedBy::Schedule)
            .await
    }

    /// One pass for the account: pull, reconcile, push the queue, record. It is a pass nobody
    /// asked for in person ([`AskedBy::Schedule`]).
    pub async fn sync_account(&self, account_id: &str, mode: SyncMode) -> Result<SyncReport> {
        self.run(account_id, mode, &[], AskedBy::Schedule).await
    }

    /// [`SyncEngine::sync_account`], saying who the pass is for. A pass a person asked for does
    /// not wait for the time Mosaic set itself after a failed pass; it does wait when it was the
    /// server that said how long to stay away ([`server_asked_to_wait`]).
    pub async fn sync_account_for(
        &self,
        account_id: &str,
        mode: SyncMode,
        asked_by: AskedBy,
    ) -> Result<SyncReport> {
        self.run(account_id, mode, &[], asked_by).await
    }

    async fn run(
        &self,
        account_id: &str,
        mode: SyncMode,
        also: &[String],
        asked_by: AskedBy,
    ) -> Result<SyncReport> {
        let dry_run = mode == SyncMode::Plan;
        let mut account = self.planner.store()?.sync_account(account_id)?;
        if self.secret_read
            && !dry_run
            && waits_for_missing_secret(&account)
            && !self.planner.sync_vault_is_copy()?
            && self.planner.sync_in_home_vault()?
        {
            account = self.secret_found(&account)?;
        }
        let mut report = SyncReport {
            account_id: account.id.clone(),
            dry_run,
            outcome: SyncOutcome::Completed,
            calendars: Vec::new(),
        };
        match account.status {
            SyncAccountStatus::Disabled => {
                report.outcome = SyncOutcome::Disabled;
                return Ok(report);
            }
            SyncAccountStatus::NeedsCredentials => {
                // Still missing, perhaps another secret than before (a Google client set up
                // again leaves the sign-in): the account says what is missing now.
                if let Some(detail) = self.provider.missing_secret()
                    && !dry_run
                    && waits_for_missing_secret(&account)
                    && !self.planner.sync_vault_is_copy()?
                    && self.planner.sync_in_home_vault()?
                {
                    credentials_missing(self.planner, &account.id, detail, &self.at())?;
                }
                report.outcome = SyncOutcome::NeedsCredentials;
                return Ok(report);
            }
            // An account that waits for something to be set up is tried again like one whose
            // last pass failed: once it is done, the next pass simply works.
            SyncAccountStatus::Active | SyncAccountStatus::NeedsSetup => {}
        }
        // A dry run records nothing, not even which vault this is.
        if self.planner.sync_vault_is_copy()? || (!dry_run && !self.planner.sync_in_home_vault()?) {
            report.outcome = SyncOutcome::VaultCopy;
            return Ok(report);
        }
        let now = self.clock.now();
        // The wait after a failed pass. Mosaic's own is for passes nobody asked for: a person
        // who chose "Sync now" (after setting something up, say) is not made to wait hours for
        // it. A wait the server asked for is kept whoever asks, and a server that said it is
        // busy is not asked again by a person within a minute of saying so.
        let waits_until = match asked_by {
            AskedBy::Person => person_may_pass_at(&account).map(stamp),
            AskedBy::Schedule => account.backoff_until.clone(),
        };
        if let Some(until) = waits_until
            && DateTime::parse_from_rfc3339(&until).is_ok_and(|until| until > now)
        {
            report.outcome = SyncOutcome::Waiting { until };
            return Ok(report);
        }
        match self.pass(&account, dry_run, also, &mut report).await {
            Ok(()) => {
                if !dry_run {
                    self.planner.write_store()?.sync_account_result(
                        &account.id,
                        None,
                        None,
                        false,
                        &self.at(),
                    )?;
                }
            }
            Err(Stop::Error(error)) => return Err(error),
            Err(Stop::Provider(ProviderError::Auth)) => {
                if !dry_run {
                    self.needs_credentials(&account.id)?;
                }
                report.outcome = SyncOutcome::NeedsCredentials;
            }
            Err(Stop::Provider(ProviderError::SecretMissing(detail))) => {
                if !dry_run {
                    credentials_missing(self.planner, &account.id, detail, &self.at())?;
                }
                report.outcome = SyncOutcome::NeedsCredentials;
            }
            Err(Stop::Provider(error)) => {
                let message = match &error {
                    ProviderError::Busy {
                        retry_after: Some(_),
                    } => SERVER_ASKED_TO_WAIT.to_string(),
                    _ => error.to_string(),
                };
                let setup = match &error {
                    ProviderError::Setup(problem, _) => Some(*problem),
                    _ => None,
                };
                let mut retry_at = None;
                if !dry_run {
                    let failures = account.failures.saturating_add(1);
                    let mut wait = own_wait(failures);
                    if let ProviderError::Busy {
                        retry_after: Some(asked),
                    } = &error
                    {
                        let asked = Duration::from_std(*asked).unwrap_or(MAX_RETRY_AFTER);
                        wait = wait.max(asked.min(MAX_RETRY_AFTER));
                    }
                    let until = stamp(self.clock.now() + wait);
                    let at = self.at();
                    let mut store = self.planner.write_store()?;
                    store.sync_account_result(
                        &account.id,
                        Some(&message),
                        Some(&until),
                        setup.is_some(),
                        &at,
                    )?;
                    store.sync_write_log(
                        &at,
                        &LogEntry {
                            account_id: Some(&account.id),
                            title: &account.name,
                            action: "account",
                            result: "failed",
                            detail: Some(&message),
                            ..LogEntry::default()
                        },
                    )?;
                    retry_at = Some(until);
                }
                report.outcome = match setup {
                    Some(problem) => SyncOutcome::NeedsSetup {
                        problem,
                        message,
                        retry_at,
                    },
                    None => SyncOutcome::Failed { message, retry_at },
                };
            }
        }
        Ok(report)
    }

    /// See [`SyncEngine::with_secret_read`]: the account syncs again, and the log says why.
    fn secret_found(&self, account: &SyncAccount) -> Result<SyncAccount> {
        let at = self.at();
        let mut store = self.planner.write_store()?;
        let current = store.sync_account(&account.id)?;
        if !waits_for_missing_secret(&current) {
            return Ok(current);
        }
        let found =
            store.sync_set_account_status(&account.id, SyncAccountStatus::Active, None, &at)?;
        store.sync_write_log(
            &at,
            &LogEntry {
                account_id: Some(&account.id),
                title: &account.name,
                action: "account",
                result: "ok",
                detail: Some("the account's sign-in is in this Mac's Keychain again"),
                ..LogEntry::default()
            },
        )?;
        Ok(found)
    }

    fn needs_credentials(&self, account_id: &str) -> Result<()> {
        let at = self.at();
        let mut store = self.planner.write_store()?;
        let account = store.sync_set_account_status(
            account_id,
            SyncAccountStatus::NeedsCredentials,
            Some("the calendar server refused the sign-in"),
            &at,
        )?;
        store.sync_write_log(
            &at,
            &LogEntry {
                account_id: Some(account_id),
                title: &account.name,
                action: "account",
                result: "failed",
                detail: Some(
                    "the calendar server refused the sign-in; sync is paused until new credentials are saved",
                ),
                ..LogEntry::default()
            },
        )
    }

    async fn pass(
        &self,
        account: &SyncAccount,
        dry_run: bool,
        also: &[String],
        report: &mut SyncReport,
    ) -> std::result::Result<(), Stop> {
        let account_context = decode_context(account);
        let listed = self.provider.calendars().await.map_err(Stop::Provider)?;
        if !dry_run {
            self.planner
                .write_store()?
                .sync_store_calendars(&account.id, &listed)?;
        }
        self.checkpoint(SyncStep::CalendarsListed)?;
        let listed: HashMap<&str, &RemoteCalendar> = listed
            .iter()
            .map(|calendar| (calendar.remote_id.as_str(), calendar))
            .collect();
        let calendars = self.planner.store()?.sync_calendars(Some(&account.id))?;
        let mut wait = None;
        for calendar in calendars {
            let wanted = calendar.enabled || (dry_run && also.contains(&calendar.id));
            if !wanted || !listed.contains_key(calendar.remote_id.as_str()) {
                continue;
            }
            let mut entry = CalendarSyncReport {
                calendar_id: calendar.id.clone(),
                name: calendar.name.clone(),
                changes: Vec::new(),
                needs_confirmation: None,
                error: None,
            };
            // Where a service organises a calendar's events under the calendar's own address,
            // that address is the account's own in this calendar.
            let mut context = account_context.clone();
            context.own_addresses.extend(
                self.provider
                    .calendar_addresses(&calendar.remote_id)
                    .iter()
                    .map(|address| super::ics::address(address)),
            );
            let result = self
                .calendar(&calendar, &context, dry_run, &mut entry)
                .await;
            let failure = match result {
                Ok(()) => None,
                Err(Stop::Provider(error)) if !stops_account(&error) => {
                    if error == endless() {
                        // The other calendars still get their turn; then the account waits,
                        // longer each time, before this is downloaded again.
                        wait = Some(error.clone());
                    }
                    Some(error.to_string())
                }
                Err(stop) => {
                    report.calendars.push(entry);
                    return Err(stop);
                }
            };
            if let Some(message) = &failure
                && !dry_run
            {
                let at = self.at();
                let mut store = self.planner.write_store()?;
                store.sync_calendar_result(&calendar.id, None, Some(message), &at)?;
                store.sync_write_log(
                    &at,
                    &LogEntry {
                        account_id: Some(&account.id),
                        calendar_id: Some(&calendar.id),
                        title: &calendar.name,
                        action: "calendar",
                        result: "failed",
                        detail: Some(message),
                        ..LogEntry::default()
                    },
                )?;
            }
            entry.error = failure;
            entry
                .changes
                .retain(|change| change.action != SyncAction::Unchanged);
            report.calendars.push(entry);
        }
        match wait {
            Some(error) => Err(Stop::Provider(error)),
            None => Ok(()),
        }
    }

    async fn calendar(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        dry_run: bool,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<(), Stop> {
        if !self.pull(calendar, context, dry_run, entry).await? {
            // Deletions are waiting for confirmation: nothing is sent from a state that may be
            // about to change.
            return Ok(());
        }
        if calendar.last_sync_at.is_none() {
            // The first pass of a calendar only brings its events in. What was put into it in
            // Mosaic meanwhile stays queued for the next pass.
            return Ok(());
        }
        self.push(calendar, context, dry_run, entry).await
    }

    /// Pulls one calendar. `false`: the deletion guard held the pull back.
    async fn pull(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        dry_run: bool,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<bool, Stop> {
        let mut cursor = self.planner.store()?.sync_calendar_cursor(&calendar.id)?;
        // The items earlier answers of this pass brought, with their versions.
        let mut seen = HashMap::new();
        for _ in 0..MAX_PULL_ROUNDS {
            match self
                .pull_round(calendar, context, dry_run, &mut cursor, &mut seen, entry)
                .await?
            {
                PullRound::More => {}
                PullRound::Held => return Ok(false),
                PullRound::Done => return Ok(true),
            }
        }
        Err(Stop::Provider(endless()))
    }

    /// One answer of the provider about what changed, taken into the planner.
    async fn pull_round(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        dry_run: bool,
        cursor: &mut Option<String>,
        seen: &mut HashMap<String, String>,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<PullRound, Stop> {
        let known = self.planner.store()?.sync_known_items(&calendar.id)?;
        // A dry run stores nothing, so it tells the provider itself what the earlier answers of
        // this pass brought: then the next part comes, and at the end what is gone.
        let held: Vec<(String, String)> = if dry_run && !seen.is_empty() {
            known
                .iter()
                .filter(|(id, _)| !seen.contains_key(id))
                .cloned()
                .chain(
                    seen.iter()
                        .map(|(id, version)| (id.clone(), version.clone())),
                )
                .collect()
        } else {
            known.clone()
        };
        let mut changes = self
            .provider
            .changes(&calendar.remote_id, cursor.as_deref(), &held)
            .await;
        if cursor.is_some() && changes == Err(ProviderError::CursorInvalid) {
            // The server forgot where the last pass stopped: compare everything instead.
            *cursor = None;
            changes = self
                .provider
                .changes(&calendar.remote_id, None, &held)
                .await;
        }
        let changes = match changes {
            Err(ProviderError::CursorInvalid) => {
                return Err(Stop::Provider(ProviderError::Incomplete(
                    "the server didn't accept a fresh listing".into(),
                )));
            }
            other => other.map_err(Stop::Provider)?,
        };
        self.checkpoint(SyncStep::ChangesFetched)?;
        let full = matches!(changes, ChangeSet::Full { .. });
        let (changed, mut removed, next_cursor, partial) = match changes {
            // Not everything yet: what came is taken in, nothing is concluded from what didn't.
            ChangeSet::Partial { changed } => (changed, Vec::new(), None, true),
            ChangeSet::Delta {
                changed,
                removed,
                cursor,
            } => (changed, removed, cursor, false),
            ChangeSet::Full {
                present,
                changed,
                cursor,
            } => {
                let present: HashSet<&str> = present.iter().map(|(id, _)| id.as_str()).collect();
                let removed = known
                    .iter()
                    .filter(|(id, _)| !present.contains(id.as_str()))
                    .map(|(id, _)| id.clone())
                    .collect();
                (changed, removed, cursor, false)
            }
        };
        if partial {
            // Each part must bring an item no earlier part of this pass brought, or the parts
            // would never come to an end. An item that only comes again under another version
            // doesn't count: a server whose versions change with every answer would be
            // downloaded from for as long as it is asked.
            let before = seen.len();
            seen.extend(
                changed
                    .iter()
                    .map(|item| (item.remote_id.clone(), item.version.clone())),
            );
            if seen.len() == before {
                return Err(Stop::Provider(endless()));
            }
        }
        // What earlier parts of this pass already moved to the Trash counts with what this one
        // would: the check is about the pass, however many answers it takes.
        let taken = u32::try_from(
            entry
                .changes
                .iter()
                .filter(|change| change.action == SyncAction::PullDelete)
                .count(),
        )
        .unwrap_or(u32::MAX);
        let changed_ids: HashSet<&str> =
            changed.iter().map(|item| item.remote_id.as_str()).collect();
        removed.retain(|id| !changed_ids.contains(id.as_str()));
        removed.sort();
        removed.dedup();
        let decoded: Vec<_> = changed
            .iter()
            .map(|item| self.provider.decode(&item.payload, context))
            .collect();
        // An item that moved on the server shows up as one removal and one new item with the same
        // identity: the event stays the same event.
        let mut moved: HashMap<&str, String> = HashMap::new();
        if !removed.is_empty() {
            let at_removed = self.planner.store()?.sync_uids_at(&calendar.id, &removed)?;
            for (item, series) in changed.iter().zip(&decoded) {
                if known.iter().any(|(id, _)| *id == item.remote_id) {
                    continue;
                }
                let Some((uid, from)) = at_removed.iter().find(|(uid, from)| {
                    removed.contains(from) && series.iter().any(|series| series.uid == *uid)
                }) else {
                    continue;
                };
                if dry_run
                    || self.planner.write_store()?.sync_rebind(
                        &calendar.id,
                        from,
                        &item.remote_id,
                        uid,
                    )?
                {
                    let from = from.clone();
                    removed.retain(|id| *id != from);
                    moved.insert(item.remote_id.as_str(), from);
                }
            }
        }
        // The events this round would move to the Trash: their ids where known, and titles.
        let (total, gone) = self
            .planner
            .store()?
            .sync_pull_deletions(&calendar.id, &removed)?;
        let mut titles: Vec<(Option<String>, String)> = gone
            .into_iter()
            .map(|(event_id, title)| (Some(event_id), title))
            .collect();
        // A changed item can take events away too (cancelled, or no longer in the item): those
        // count like the ones whose items are gone. Only items Mosaic already holds can.
        // A dry run moved nothing: there a moved item is compared with the event at its old place.
        let placed = |item: &RemoteItem| match moved.get(item.remote_id.as_str()) {
            Some(from) if dry_run => Some(RemoteItem {
                remote_id: from.clone(),
                ..item.clone()
            }),
            _ => None,
        };
        for (item, series) in changed.iter().zip(&decoded) {
            if !moved.contains_key(item.remote_id.as_str())
                && !known.iter().any(|(id, _)| *id == item.remote_id)
            {
                continue;
            }
            let renamed = placed(item);
            let preview = self.planner.write_store()?.sync_reconcile_item(
                &calendar.id,
                renamed.as_ref().unwrap_or(item),
                series,
                &self.at(),
                ReconcileMode {
                    dry_run: true,
                    ..ReconcileMode::default()
                },
            )?;
            titles.extend(
                preview
                    .into_iter()
                    .filter(|change| change.action == SyncAction::PullDelete)
                    .map(|change| (change.event_id, change.title)),
            );
        }
        let deletions = u32::try_from(titles.len())
            .unwrap_or(u32::MAX)
            .saturating_add(taken);
        let total = total.saturating_add(taken);
        // Which events: those of this round and those earlier rounds of the pass moved already.
        let events: Vec<String> = titles
            .iter()
            .filter_map(|(event_id, _)| event_id.clone())
            .chain(
                entry
                    .changes
                    .iter()
                    .filter(|change| change.action == SyncAction::PullDelete)
                    .filter_map(|change| change.event_id.clone()),
            )
            .collect();
        let tripped = deletion_guard_trips(deletions, total);
        if tripped
            && !self.planner.store()?.sync_deletions_approved(
                &calendar.id,
                SyncDirection::Pull,
                deletions,
                &events,
            )?
        {
            let trip = SyncGuardTrip {
                direction: SyncDirection::Pull,
                deletions,
                total,
                at: self.at(),
                titles: titles
                    .into_iter()
                    .map(|(_, title)| title)
                    .take(GUARD_TITLES)
                    .collect(),
            };
            if !dry_run {
                self.planner.write_store()?.sync_set_guard(
                    &calendar.id,
                    Some((&trip, &events)),
                    None,
                    &trip.at,
                )?;
            }
            entry.needs_confirmation = Some(trip);
            return Ok(PullRound::Held);
        }
        for (item, series) in changed.iter().zip(&decoded) {
            let at = self.at();
            let renamed = placed(item);
            let item = renamed.as_ref().unwrap_or(item);
            entry
                .changes
                .extend(self.planner.write_store()?.sync_reconcile_item(
                    &calendar.id,
                    item,
                    series,
                    &at,
                    ReconcileMode {
                        dry_run,
                        ..ReconcileMode::default()
                    },
                )?);
            self.checkpoint(SyncStep::ItemReconciled)?;
        }
        for remote_id in &removed {
            let at = self.at();
            entry
                .changes
                .extend(self.planner.write_store()?.sync_reconcile_removed(
                    &calendar.id,
                    remote_id,
                    &at,
                    dry_run,
                )?);
            self.checkpoint(SyncStep::RemovalReconciled)?;
        }
        if partial {
            return Ok(PullRound::More);
        }
        if !dry_run {
            let at = self.at();
            let mut store = self.planner.write_store()?;
            // The position moves only now: a pass that stopped earlier pulls the same again.
            store.sync_calendar_result(&calendar.id, Some(next_cursor.as_deref()), None, &at)?;
            if full {
                // Everything was listed again: what waited as unsendable is tried again.
                store.sync_wake_unsendable_in(&calendar.id, &at)?;
            }
            if tripped || calendar.needs_confirmation.is_some() {
                store.sync_set_guard(&calendar.id, None, Some(SyncDirection::Pull), &at)?;
            }
        }
        self.checkpoint(SyncStep::PullFinished)?;
        Ok(PullRound::Done)
    }

    async fn push(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        dry_run: bool,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<(), Stop> {
        if !dry_run {
            // Changes the service couldn't take are tried again where something they depended
            // on changed, also in this pass's pull (a new version, the event created again).
            self.planner
                .write_store()?
                .sync_wake_unsendable(&self.at())?;
        }
        let queued = self
            .planner
            .store()?
            .sync_queued_events(&calendar.id, &self.at())?;
        if queued.is_empty() {
            if !dry_run
                && calendar
                    .needs_confirmation
                    .as_ref()
                    .is_some_and(|trip| trip.direction == SyncDirection::Push)
            {
                self.planner.write_store()?.sync_set_guard(
                    &calendar.id,
                    None,
                    Some(SyncDirection::Push),
                    &self.at(),
                )?;
            }
            return Ok(());
        }
        // Count the deletions before sending anything, so too many of them stop before the first.
        let mut titles = Vec::new();
        let mut events = Vec::new();
        for event_id in &queued {
            if let PushPlan::Delete(_, local) =
                self.planner
                    .write_store()?
                    .sync_plan_push(event_id, true, &self.at())?
            {
                titles.push(local.master.title);
                events.push(event_id.clone());
            }
        }
        let deletions = u32::try_from(titles.len()).unwrap_or(u32::MAX);
        let total = self.planner.store()?.sync_remote_count(&calendar.id)?;
        let tripped = deletion_guard_trips(deletions, total);
        let hold_deletes = tripped
            && !self.planner.store()?.sync_deletions_approved(
                &calendar.id,
                SyncDirection::Push,
                deletions,
                &events,
            )?;
        if hold_deletes {
            let trip = SyncGuardTrip {
                direction: SyncDirection::Push,
                deletions,
                total,
                at: self.at(),
                titles: titles.into_iter().take(GUARD_TITLES).collect(),
            };
            if !dry_run {
                self.planner.write_store()?.sync_set_guard(
                    &calendar.id,
                    Some((&trip, &events)),
                    None,
                    &trip.at,
                )?;
            }
            entry.needs_confirmation = Some(trip);
        }
        for event_id in &queued {
            for _ in 0..PUSH_ROUNDS {
                let plan =
                    self.planner
                        .write_store()?
                        .sync_plan_push(event_id, dry_run, &self.at())?;
                let again = self
                    .push_one(
                        calendar,
                        context,
                        event_id,
                        plan,
                        hold_deletes,
                        dry_run,
                        entry,
                    )
                    .await?;
                if !again || dry_run {
                    break;
                }
            }
        }
        if !dry_run
            && !hold_deletes
            && (tripped
                || calendar
                    .needs_confirmation
                    .as_ref()
                    .is_some_and(|trip| trip.direction == SyncDirection::Push))
        {
            self.planner.write_store()?.sync_set_guard(
                &calendar.id,
                None,
                Some(SyncDirection::Push),
                &self.at(),
            )?;
        }
        self.checkpoint(SyncStep::PushFinished)?;
        Ok(())
    }

    fn log_write(
        &self,
        calendar: &SyncCalendar,
        event_id: &str,
        (title, time): (&str, &str),
        action: &str,
        result: &str,
        detail: Option<&str>,
    ) -> Result<()> {
        self.planner.write_store()?.sync_write_log(
            &self.at(),
            &LogEntry {
                account_id: Some(&calendar.account_id),
                calendar_id: Some(&calendar.id),
                event_id: Some(event_id),
                title,
                event_time: Some(time),
                action,
                result,
                detail,
            },
        )
    }

    /// Reads one item as the server has it now and reconciles it; an item that is gone is
    /// reconciled as removed.
    async fn settle(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        remote_id: &str,
        mode: ReconcileMode<'_>,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<(), Stop> {
        let item = self
            .provider
            .fetch(&calendar.remote_id, remote_id)
            .await
            .map_err(Stop::Provider)?;
        let at = self.at();
        let changes = match item {
            Some(item) => {
                let series = self.provider.decode(&item.payload, context);
                self.planner.write_store()?.sync_reconcile_item(
                    &calendar.id,
                    &item,
                    &series,
                    &at,
                    mode,
                )?
            }
            None => self.planner.write_store()?.sync_reconcile_removed(
                &calendar.id,
                remote_id,
                &at,
                mode.dry_run,
            )?,
        };
        entry.changes.extend(changes);
        Ok(())
    }

    /// After a refused conditional write whose item turned out not to have changed: the server
    /// doesn't take such writes for this event (it gives it only a weak version, say). The event
    /// becomes read-only; the next look at it puts the change back and keeps it as a conflict.
    fn refused_unchanged(
        &self,
        calendar: &SyncCalendar,
        link: &Link,
        version: &str,
        local: (&str, &str),
    ) -> Result<()> {
        if !self
            .planner
            .write_store()?
            .sync_write_refused(link.id, version, &self.at())?
        {
            return Ok(());
        }
        self.log_write(
            calendar,
            link.event_id.as_deref().unwrap_or_default(),
            local,
            "push_update",
            "failed",
            Some(
                "the server refused the change although the event is unchanged there; the event is read-only in Mosaic from now on and the change was kept as a conflict",
            ),
        )
    }

    /// A send was refused in a way that stops the pass. Where the refusal may be about this one
    /// event after all (a 403 without a reason, or one that names a missing permission, which a
    /// service may also say of a single calendar), the event also waits before its next try, so
    /// the passes in between reach the events queued behind it.
    fn write_stopped(
        &self,
        calendar: &SyncCalendar,
        event_id: &str,
        local: (&str, &str),
        action: &str,
        error: ProviderError,
    ) -> Result<Stop> {
        if matches!(error, ProviderError::Forbidden | ProviderError::Setup(..)) {
            self.event_failed(calendar, event_id, local, action, &error)?;
        }
        Ok(Stop::Provider(error))
    }

    /// A send failed for this event only: it stays queued and waits before the next try.
    fn event_failed(
        &self,
        calendar: &SyncCalendar,
        event_id: &str,
        local: (&str, &str),
        action: &str,
        error: &ProviderError,
    ) -> Result<()> {
        let message = error.to_string();
        self.log_write(calendar, event_id, local, action, "failed", Some(&message))?;
        let retry_at = stamp(self.clock.now() + Duration::minutes(15));
        self.planner
            .write_store()?
            .sync_push_failed(event_id, &message, &retry_at)
    }

    /// The service can never take this change as it is: nothing of it was sent, and the event
    /// waits, out of the queue's work, until it, its link or its calendar changes.
    fn unsendable(
        &self,
        calendar: &SyncCalendar,
        event_id: &str,
        refused: &SeriesState,
        action: &str,
        sentence: &str,
    ) -> Result<()> {
        self.planner.write_store()?.sync_push_unsendable(
            event_id,
            refused,
            sentence,
            &LogEntry {
                account_id: Some(&calendar.account_id),
                calendar_id: Some(&calendar.id),
                event_id: Some(event_id),
                title: &refused.master.title,
                event_time: Some(&refused.master.start),
                action,
                result: "failed",
                detail: None,
            },
            &self.at(),
        )
    }

    /// A send that was to carry the rest of an event (its base was what an earlier send left)
    /// left the server where it was: the event is marked as one the service can't take, instead
    /// of being sent again at every pass. Asked only when the read-back of this send kept the
    /// rest queued (`read_back` says so), never for an event that stays queued for another reason.
    fn sent_nothing_more(
        &self,
        calendar: &SyncCalendar,
        event_id: &str,
        link: &Link,
        local: &SeriesState,
        action: &str,
    ) -> Result<()> {
        if self
            .planner
            .store()?
            .sync_sent_nothing_more(event_id, link.base.as_ref())?
        {
            self.unsendable(calendar, event_id, local, action, SENT_IN_PART)?;
        }
        Ok(())
    }

    /// Does what `plan` says for one queued event. `true`: look at the event again in this pass.
    #[allow(clippy::too_many_arguments)]
    async fn push_one(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        event_id: &str,
        plan: PushPlan,
        hold_deletes: bool,
        dry_run: bool,
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<bool, Stop> {
        let normal = ReconcileMode {
            dry_run,
            ..ReconcileMode::default()
        };
        let planned = |action: SyncAction, link: &Link, time: &str, title: &str| SyncChange {
            action,
            title: title.to_string(),
            event_id: link.event_id.clone(),
            event_time: Some(time.to_string()),
            conflict: None,
            duplicate_of: None,
        };
        match plan {
            PushPlan::Nothing => Ok(false),
            PushPlan::Held(reason) => {
                if !dry_run {
                    let retry_at = stamp(self.clock.now() + Duration::hours(1));
                    self.planner
                        .write_store()?
                        .sync_push_failed(event_id, &reason, &retry_at)?;
                }
                Ok(false)
            }
            PushPlan::Revert(link) => {
                // No request: what the server has is what was stored at the last pull.
                let (Some(remote_id), Some(payload)) = (&link.remote_id, &link.payload) else {
                    return Ok(false);
                };
                let item = RemoteItem {
                    remote_id: remote_id.clone(),
                    version: link.version.clone().unwrap_or_default(),
                    payload: payload.clone(),
                };
                let series = self.provider.decode(&item.payload, context);
                let at = self.at();
                entry
                    .changes
                    .extend(self.planner.write_store()?.sync_reconcile_item(
                        &calendar.id,
                        &item,
                        &series,
                        &at,
                        ReconcileMode {
                            dry_run,
                            force: true,
                            ..ReconcileMode::default()
                        },
                    )?);
                Ok(false)
            }
            PushPlan::Refresh(link) => {
                let Some(remote_id) = &link.remote_id else {
                    return Ok(false);
                };
                if dry_run {
                    return Ok(false);
                }
                self.settle(calendar, context, remote_id, normal, entry)
                    .await?;
                self.checkpoint(SyncStep::ReadBack)?;
                Ok(true)
            }
            PushPlan::Create(link, local) => {
                let (title, time) = (local.master.title.as_str(), local.master.start.as_str());
                if dry_run {
                    entry
                        .changes
                        .push(planned(SyncAction::PushCreate, &link, time, title));
                    return Ok(false);
                }
                let payload = match self.provider.encode(&EncodeRequest {
                    uid: &link.uid,
                    base_payload: link.payload.as_deref(),
                    base: link.base.as_ref(),
                    current: &local,
                    now: self.clock.now(),
                }) {
                    Ok(payload) => payload,
                    Err(ProviderError::Unsendable(sentence)) => {
                        self.unsendable(calendar, event_id, &local, "push_create", sentence)?;
                        return Ok(false);
                    }
                    Err(error) => {
                        self.event_failed(
                            calendar,
                            event_id,
                            (title, time),
                            "push_create",
                            &error,
                        )?;
                        return Ok(false);
                    }
                };
                self.checkpoint(SyncStep::BeforeWrite)?;
                match self
                    .provider
                    .create(&calendar.remote_id, &link.uid, &payload)
                    .await
                {
                    Ok(remote_id) => {
                        self.checkpoint(SyncStep::AfterWrite)?;
                        self.planner.write_store()?.sync_record_pushed(
                            link.id,
                            &remote_id,
                            &local,
                            &self.at(),
                        )?;
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_create",
                            "ok",
                            None,
                        )?;
                        self.checkpoint(SyncStep::WriteRecorded)?;
                        let sent_part = self
                            .read_back(
                                calendar,
                                context,
                                &remote_id,
                                &payload,
                                (&link.uid, &local),
                                entry,
                            )
                            .await?;
                        entry
                            .changes
                            .push(planned(SyncAction::PushCreate, &link, time, title));
                        if sent_part {
                            self.sent_nothing_more(
                                calendar,
                                event_id,
                                &link,
                                &local,
                                "push_create",
                            )?;
                        }
                        Ok(false)
                    }
                    Err(ProviderError::Conflict {
                        remote_id: Some(remote_id),
                    }) => {
                        // The server already has an event with this identity: an earlier create
                        // that wasn't confirmed, or someone else's. Its version decides.
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_create",
                            "conflict",
                            Some("the server already has this event; its version was read instead"),
                        )?;
                        self.settle(calendar, context, &remote_id, normal, entry)
                            .await?;
                        if self.planner.write_store()?.sync_create_refused(
                            link.id,
                            &remote_id,
                            &self.at(),
                        )? {
                            // The server's item is another event here already: asking again
                            // would be refused again, at every pass.
                            self.log_write(
                                calendar,
                                event_id,
                                (title, time),
                                "push_create",
                                "failed",
                                Some(
                                    "the calendar already has this event as another entry; this one stays in Mosaic only",
                                ),
                            )?;
                            return Ok(false);
                        }
                        self.checkpoint(SyncStep::ReadBack)?;
                        Ok(true)
                    }
                    Err(ProviderError::CreateRefused) => {
                        // Refused, and the server was asked and has no event with this
                        // identity to read instead. One such answer is not taken as final:
                        // the event waits like any event whose send failed and is offered
                        // again, and only after several passes running ended this way is it
                        // left out of the queue, until the person changes it. The store
                        // counts, decides and writes the log line in one transaction.
                        let retry_at = stamp(self.clock.now() + Duration::minutes(15));
                        self.planner.write_store()?.sync_create_refused_again(
                            link.id,
                            &retry_at,
                            &self.at(),
                            &LogEntry {
                                account_id: Some(&calendar.account_id),
                                calendar_id: Some(&calendar.id),
                                event_id: Some(event_id),
                                title,
                                event_time: Some(time),
                                action: "push_create",
                                result: "failed",
                                detail: None,
                            },
                        )?;
                        Ok(false)
                    }
                    Err(ProviderError::Unsendable(sentence)) => {
                        self.unsendable(calendar, event_id, &local, "push_create", sentence)?;
                        Ok(false)
                    }
                    Err(error) if stops_account(&error) => Err(self.write_stopped(
                        calendar,
                        event_id,
                        (title, time),
                        "push_create",
                        error,
                    )?),
                    Err(error) => {
                        self.event_failed(
                            calendar,
                            event_id,
                            (title, time),
                            "push_create",
                            &error,
                        )?;
                        Ok(false)
                    }
                }
            }
            PushPlan::Update(link, local) => {
                let (title, time) = (local.master.title.as_str(), local.master.start.as_str());
                let (Some(remote_id), Some(version)) = (&link.remote_id, &link.version) else {
                    return Ok(false);
                };
                if dry_run {
                    entry
                        .changes
                        .push(planned(SyncAction::PushUpdate, &link, time, title));
                    return Ok(false);
                }
                let payload = match self.provider.encode(&EncodeRequest {
                    uid: &link.uid,
                    base_payload: link.payload.as_deref(),
                    base: link.base.as_ref(),
                    current: &local,
                    now: self.clock.now(),
                }) {
                    Ok(payload) => payload,
                    Err(ProviderError::Unsendable(sentence)) => {
                        self.unsendable(calendar, event_id, &local, "push_update", sentence)?;
                        return Ok(false);
                    }
                    Err(error) => {
                        self.event_failed(
                            calendar,
                            event_id,
                            (title, time),
                            "push_update",
                            &error,
                        )?;
                        return Ok(false);
                    }
                };
                self.checkpoint(SyncStep::BeforeWrite)?;
                match self
                    .provider
                    .update(&calendar.remote_id, remote_id, version, &payload)
                    .await
                {
                    Ok(()) => {
                        self.checkpoint(SyncStep::AfterWrite)?;
                        self.planner.write_store()?.sync_record_pushed(
                            link.id,
                            remote_id,
                            &local,
                            &self.at(),
                        )?;
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_update",
                            "ok",
                            None,
                        )?;
                        self.checkpoint(SyncStep::WriteRecorded)?;
                        let sent_part = self
                            .read_back(
                                calendar,
                                context,
                                remote_id,
                                &payload,
                                (&link.uid, &local),
                                entry,
                            )
                            .await?;
                        entry
                            .changes
                            .push(planned(SyncAction::PushUpdate, &link, time, title));
                        if sent_part {
                            self.sent_nothing_more(
                                calendar,
                                event_id,
                                &link,
                                &local,
                                "push_update",
                            )?;
                        }
                        Ok(false)
                    }
                    Err(ProviderError::Conflict { .. } | ProviderError::NotFound) => {
                        // Changed or deleted on the server since the last pull. Never sent again
                        // as it is: the server's state is read and the conflict rules decide.
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_update",
                            "conflict",
                            Some("the event changed on the server first; nothing was overwritten"),
                        )?;
                        self.settle(calendar, context, remote_id, normal, entry)
                            .await?;
                        self.refused_unchanged(calendar, &link, version, (title, time))?;
                        self.checkpoint(SyncStep::ReadBack)?;
                        Ok(true)
                    }
                    Err(ProviderError::Unsendable(sentence)) => {
                        self.unsendable(calendar, event_id, &local, "push_update", sentence)?;
                        Ok(false)
                    }
                    Err(error) if stops_account(&error) => Err(self.write_stopped(
                        calendar,
                        event_id,
                        (title, time),
                        "push_update",
                        error,
                    )?),
                    Err(error) => {
                        self.event_failed(
                            calendar,
                            event_id,
                            (title, time),
                            "push_update",
                            &error,
                        )?;
                        Ok(false)
                    }
                }
            }
            PushPlan::Delete(link, local) => {
                let (title, time) = (local.master.title.as_str(), local.master.start.as_str());
                let (Some(remote_id), Some(version)) = (&link.remote_id, &link.version) else {
                    return Ok(false);
                };
                if hold_deletes {
                    return Ok(false);
                }
                if dry_run {
                    entry
                        .changes
                        .push(planned(SyncAction::PushDelete, &link, time, title));
                    return Ok(false);
                }
                self.checkpoint(SyncStep::BeforeWrite)?;
                match self
                    .provider
                    .delete(&calendar.remote_id, remote_id, version)
                    .await
                {
                    Ok(()) | Err(ProviderError::NotFound) => {
                        self.checkpoint(SyncStep::AfterWrite)?;
                        self.planner
                            .write_store()?
                            .sync_record_deleted(link.id, &self.at())?;
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_delete",
                            "ok",
                            None,
                        )?;
                        self.checkpoint(SyncStep::WriteRecorded)?;
                        entry
                            .changes
                            .push(planned(SyncAction::PushDelete, &link, time, title));
                        Ok(false)
                    }
                    Err(ProviderError::Conflict { .. }) => {
                        // Changed on the server since: it is not deleted, it comes back.
                        self.log_write(
                            calendar,
                            event_id,
                            (title, time),
                            "push_delete",
                            "conflict",
                            Some("the event changed on the server first; it was not deleted"),
                        )?;
                        self.settle(calendar, context, remote_id, normal, entry)
                            .await?;
                        self.refused_unchanged(calendar, &link, version, (title, time))?;
                        self.checkpoint(SyncStep::ReadBack)?;
                        Ok(true)
                    }
                    Err(ProviderError::Unsendable(sentence)) => {
                        self.unsendable(calendar, event_id, &local, "push_delete", sentence)?;
                        Ok(false)
                    }
                    Err(error) if stops_account(&error) => Err(self.write_stopped(
                        calendar,
                        event_id,
                        (title, time),
                        "push_delete",
                        error,
                    )?),
                    Err(error) => {
                        self.event_failed(
                            calendar,
                            event_id,
                            (title, time),
                            "push_delete",
                            &error,
                        )?;
                        Ok(false)
                    }
                }
            }
        }
    }

    /// After a write: stores the item as the server now has it (its version, its exact text).
    /// A server that stored something that reads differently from what was sent has changed the
    /// event: that is kept as a conflict, never silently.
    ///
    /// `intended` is the event's uid and the state the send was made for. When the item reads as
    /// what was sent but as less than that state, the provider is asked whether another send
    /// would add the rest (an encode over the item, never sent): if so, the event stays queued
    /// on top of the server's version ([`ReconcileMode::more_to_send`]).
    async fn read_back(
        &self,
        calendar: &SyncCalendar,
        context: &DecodeContext,
        remote_id: &str,
        sent: &str,
        intended: (&str, &SeriesState),
        entry: &mut CalendarSyncReport,
    ) -> std::result::Result<bool, Stop> {
        let item = self
            .provider
            .fetch(&calendar.remote_id, remote_id)
            .await
            .map_err(Stop::Provider)?;
        let at = self.at();
        // Whether the read-back kept the rest of the event queued (`ReconcileMode::more_to_send`).
        let sent_part = std::cell::Cell::new(false);
        let changes = match item {
            Some(item) => {
                let series = self.provider.decode(&item.payload, context);
                // What Mosaic reads from its own payload can differ from what it holds (a zone
                // an all-day date doesn't carry): only the server's doing counts as its change.
                let as_sent = series == self.provider.decode(sent, context);
                let (uid, state) = intended;
                let more = |server: &SeriesState| {
                    let more = match self.provider.encode(&EncodeRequest {
                        uid,
                        base_payload: Some(&item.payload),
                        base: Some(server),
                        current: state,
                        now: self.clock.now(),
                    }) {
                        Ok(payload) => self.provider.decode(&payload, context) != series,
                        // The rest can't be sent as it is: the next pass says so for the event.
                        Err(ProviderError::Unsendable(_)) => true,
                        Err(_) => false,
                    };
                    // Asked last, so `true` is the read-back keeping the rest queued.
                    sent_part.set(sent_part.get() || more);
                    more
                };
                self.planner.write_store()?.sync_reconcile_item(
                    &calendar.id,
                    &item,
                    &series,
                    &at,
                    ReconcileMode {
                        after_push: !as_sent,
                        own_write: as_sent,
                        force: true,
                        more_to_send: Some(&more),
                        ..ReconcileMode::default()
                    },
                )?
            }
            None => self.planner.write_store()?.sync_reconcile_removed(
                &calendar.id,
                remote_id,
                &at,
                false,
            )?,
        };
        // Only what differs from what was sent is worth reporting.
        entry.changes.extend(
            changes
                .into_iter()
                .filter(|change| change.action != SyncAction::Unchanged),
        );
        self.checkpoint(SyncStep::ReadBack)?;
        Ok(sent_part.get())
    }
}
