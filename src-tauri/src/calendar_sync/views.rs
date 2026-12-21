//! What the webview is told about calendar accounts. None of these types has a field for a
//! password, a token, a client secret or a sign-in address, so none can be sent by mistake:
//! an account's stored settings (`SyncAccount::config`) and a calendar's address on the server
//! (`SyncCalendar::remote_id`) stay in the host.

use mosaic_core::calendar_sync::{ReadOnlyReason, google, microsoft};
use mosaic_core::planner::{
    EventSyncInfo, SyncAccount, SyncAccountStatus, SyncCalendar, SyncConflict, SyncConflictKind,
    SyncGuardTrip, SyncLinkState,
};
use serde::Serialize;

/// How an account of a kind is signed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SyncSignIn {
    /// A server address, a user name and an app password.
    Password,
    /// A sign-in in the browser, with an OAuth client of the owner's own.
    Browser,
}

/// A server the add-account form can fill in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncServerPreset {
    pub id: String,
    pub name: String,
    /// Empty: the person enters their own server's address.
    pub server: String,
    pub user_hint: String,
    pub password_hint: String,
}

/// A kind of calendar account the app can connect. The list is data: a new kind is a new entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncAccountKind {
    /// The provider's name in the core (`caldav`, `google`).
    pub id: String,
    pub name: String,
    pub description: String,
    pub sign_in: SyncSignIn,
    pub presets: Vec<SyncServerPreset>,
}

fn preset(id: &str, name: &str, server: &str, user: &str, password: &str) -> SyncServerPreset {
    SyncServerPreset {
        id: id.into(),
        name: name.into(),
        server: server.into(),
        user_hint: user.into(),
        password_hint: password.into(),
    }
}

/// The kinds of account this Mosaic connects.
pub(crate) fn kinds() -> Vec<SyncAccountKind> {
    vec![
        SyncAccountKind {
            id: mosaic_core::calendar_sync::caldav::PROVIDER.into(),
            name: "CalDAV".into(),
            description: "iCloud, Fastmail, Nextcloud and other CalDAV servers".into(),
            sign_in: SyncSignIn::Password,
            presets: vec![
                preset(
                    "icloud",
                    "iCloud",
                    "https://caldav.icloud.com",
                    "Your Apple Account e-mail address",
                    "An app-specific password, made at account.apple.com under Sign-In and Security. Not your Apple Account password.",
                ),
                preset(
                    "fastmail",
                    "Fastmail",
                    "https://caldav.fastmail.com",
                    "Your Fastmail address",
                    "An app password, made in Fastmail's settings under Privacy & Security. Not your Fastmail password.",
                ),
                preset(
                    "nextcloud",
                    "Nextcloud",
                    "",
                    "Your Nextcloud user name",
                    "An app password, made in Nextcloud under Personal settings, Security. The server address is the \"Primary CalDAV address\" in the Calendar's settings.",
                ),
                preset(
                    "other",
                    "Other server",
                    "",
                    "The user name of the calendar account",
                    "An app password if the service offers one.",
                ),
            ],
        },
        SyncAccountKind {
            id: google::PROVIDER.into(),
            name: "Google".into(),
            description:
                "Google Calendar, signed in in your browser with an OAuth client of your own".into(),
            sign_in: SyncSignIn::Browser,
            presets: Vec::new(),
        },
        SyncAccountKind {
            id: microsoft::PROVIDER.into(),
            name: "Outlook / Microsoft 365".into(),
            description: "Outlook.com and Microsoft 365 calendars, signed in in your browser with an app registration of your own".into(),
            sign_in: SyncSignIn::Browser,
            presets: Vec::new(),
        },
    ]
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncCalendarView {
    pub id: String,
    pub account_id: String,
    pub name: String,
    pub color: Option<String>,
    pub enabled: bool,
    pub server_read_only: bool,
    pub user_read_only: bool,
    /// The account no longer lists this calendar.
    pub missing: bool,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    /// Deletions a pass held back until the person confirms them.
    pub needs_confirmation: Option<SyncGuardTrip>,
    pub events: u32,
    pub cannot_read_changes: bool,
}

impl From<SyncCalendar> for SyncCalendarView {
    fn from(calendar: SyncCalendar) -> Self {
        Self {
            id: calendar.id,
            account_id: calendar.account_id,
            name: calendar.name,
            color: calendar.color,
            enabled: calendar.enabled,
            server_read_only: calendar.server_read_only,
            user_read_only: calendar.user_read_only,
            missing: calendar.missing,
            last_sync_at: calendar.last_sync_at,
            last_error: calendar.last_error,
            needs_confirmation: calendar.needs_confirmation,
            events: calendar.events,
            cannot_read_changes: calendar.cannot_read_changes,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncAccountView {
    pub id: String,
    /// The [`SyncAccountKind::id`] it was connected as.
    pub kind: String,
    pub name: String,
    /// Who the account is: the user name the owner entered, the Google address, or the address
    /// Microsoft named at sign-in.
    pub user: String,
    pub status: SyncAccountStatus,
    /// A sentence to show with the status, where the core has one.
    pub status_detail: Option<String>,
    pub last_sync_at: Option<String>,
    pub last_error: Option<String>,
    /// No pass is made by itself before this time (earlier ones failed, or the server asked
    /// to wait).
    pub retry_at: Option<String>,
    /// `retry_at` is a wait the server asked for: "Sync now" waits for it too. Otherwise it is
    /// Mosaic's own wait after a failed pass, which "Sync now" does not wait for.
    pub retry_asked_by_server: bool,
    /// "Sync now" ("Try now") asks the server no sooner than this: `retry_at` when the server
    /// asked to wait, a minute after a failure where the server said it is busy without saying
    /// how long, otherwise nothing (it asks at once).
    pub person_retry_at: Option<String>,
    /// A pass of this account is running now.
    pub running: bool,
    /// The account waits to be signed in again, and the Google sign-in client that needs is
    /// not in the Keychain: the client is set up first.
    pub needs_client: bool,
    /// Changes made in Mosaic that the account's service can't take as they are, so they were
    /// not sent (each event says why).
    pub unsendable: u32,
    pub calendars: Vec<SyncCalendarView>,
}

impl SyncAccountView {
    pub(crate) fn new(
        account: SyncAccount,
        calendars: Vec<SyncCalendar>,
        running: bool,
        now: chrono::DateTime<chrono::Utc>,
    ) -> Self {
        let text = |key: &str| {
            account
                .config
                .get(key)
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default()
                .to_string()
        };
        let user =
            if account.provider == google::PROVIDER || account.provider == microsoft::PROVIDER {
                text("address")
            } else {
                text("username")
            };
        let asked_by_server = mosaic_core::calendar_sync::server_asked_to_wait(&account);
        let person_retry_at = mosaic_core::calendar_sync::person_may_pass_at(&account)
            .filter(|until| *until > now)
            .map(|until| until.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        let retry_at = account.backoff_until.filter(|until| {
            chrono::DateTime::parse_from_rfc3339(until).is_ok_and(|until| until > now)
        });
        Self {
            calendars: calendars
                .into_iter()
                .filter(|calendar| calendar.account_id == account.id)
                .map(SyncCalendarView::from)
                .collect(),
            id: account.id,
            kind: account.provider,
            name: account.name,
            user,
            status: account.status,
            status_detail: account.status_detail,
            last_sync_at: account.last_sync_at,
            last_error: account.last_error,
            retry_asked_by_server: asked_by_server && retry_at.is_some(),
            person_retry_at,
            retry_at,
            running,
            needs_client: false,
            unsendable: 0,
        }
    }
}

/// The owner's Google OAuth client, as far as the webview may know it: its id (which is not a
/// secret) and whether its secret is in the Keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncGoogleClient {
    pub client_id: Option<String>,
    /// The client's secret is stored: a sign-in can start.
    pub ready: bool,
}

/// The owner's Microsoft app registration, as far as the webview may know it: its client id and
/// tenant, neither of which is a secret. There is no client secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncMicrosoftClient {
    pub client_id: Option<String>,
    /// `common`, `organizations`, `consumers`, or one organisation's tenant ID or domain.
    pub tenant: Option<String>,
    /// Both are set: a sign-in can start.
    pub ready: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncOverview {
    pub kinds: Vec<SyncAccountKind>,
    pub accounts: Vec<SyncAccountView>,
    /// This vault is a copy of the one its accounts were connected in: nothing syncs here until
    /// the person chooses to. `vault_copy_message` is the core's sentence for it.
    pub vault_copy: bool,
    pub vault_copy_message: String,
    pub google_client: SyncGoogleClient,
    pub microsoft_client: SyncMicrosoftClient,
    /// Versions of events that sync replaced and that the person has not restored or dismissed.
    pub open_conflicts: u32,
    /// A sign-in is waiting for the browser.
    pub signing_in: bool,
}

/// What an event that sync replaced looked like in Mosaic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncConflictView {
    pub id: i64,
    pub occurred_at: String,
    pub account_id: String,
    pub calendar_id: String,
    pub event_id: String,
    /// The event's title now.
    pub title: String,
    pub kind: SyncConflictKind,
    /// What Mosaic had: title, start and end as the planner stores them, and whether it was in
    /// the Trash.
    pub local_title: String,
    pub local_start: String,
    pub local_end: String,
    pub local_all_day: bool,
    pub local_deleted: bool,
    pub resolved_at: Option<String>,
    /// `restored` or `dismissed`.
    pub resolution: Option<String>,
}

impl From<SyncConflict> for SyncConflictView {
    fn from(conflict: SyncConflict) -> Self {
        Self {
            id: conflict.id,
            occurred_at: conflict.occurred_at,
            account_id: conflict.account_id,
            calendar_id: conflict.calendar_id,
            event_id: conflict.event_id,
            title: conflict.title,
            kind: conflict.kind,
            local_title: conflict.local.master.title,
            local_start: conflict.local.master.start,
            local_end: conflict.local.master.end,
            local_all_day: conflict.local.master.all_day,
            local_deleted: conflict.local.deleted,
            resolved_at: conflict.resolved_at,
            resolution: conflict.resolution,
        }
    }
}

/// Where an event is synced, and whether it can be changed in Mosaic.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncEventView {
    pub event_id: String,
    pub calendar_id: String,
    pub account_id: String,
    pub state: SyncLinkState,
    pub read_only: Option<ReadOnlyReason>,
    /// The core's words for `read_only`, to finish "This event can't be changed here because …".
    pub read_only_explanation: Option<String>,
    /// `read_only` locks only the times and the repetition of the series (start, end, all-day,
    /// zone, repeat rule, "this and following"); the rest of it can be changed. False when
    /// `read_only` is none.
    pub times_only: bool,
    /// A change made in Mosaic is waiting to be sent.
    pub pending: bool,
    /// The calendar refused this new event and has none like it: it is in Mosaic only until it
    /// is changed.
    pub create_refused: bool,
    /// The calendar service can't take the change made in Mosaic as it is, so none of it was
    /// sent: its fixed sentence saying why. Changing the event again retries it.
    pub unsendable: Option<String>,
}

impl From<EventSyncInfo> for SyncEventView {
    fn from(info: EventSyncInfo) -> Self {
        Self {
            read_only_explanation: info
                .read_only
                .map(|reason| reason.explanation().to_string()),
            times_only: info
                .read_only
                .is_some_and(|reason| !reason.blocks_everything()),
            create_refused: info.state == SyncLinkState::PendingCreate
                && !info.pending
                && info.unsendable.is_none(),
            event_id: info.event_id,
            calendar_id: info.calendar_id,
            account_id: info.account_id,
            state: info.state,
            read_only: info.read_only,
            pending: info.pending,
            unsendable: info.unsendable,
        }
    }
}

/// What removing an account did about the access it had.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncAccountRemoved {
    /// A sentence to show when the service did not confirm that its access ended, or has no way
    /// to end it (Microsoft).
    pub notice: Option<String>,
}

/// What asking for a pass did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
pub(crate) struct SyncRequested {
    /// Accounts a pass was started for.
    pub started: Vec<String>,
    /// Accounts whose running pass will be followed by one more.
    pub queued: Vec<String>,
}
