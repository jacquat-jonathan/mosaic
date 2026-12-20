//! What a calendar service has to offer for the sync engine to work with it.
//!
//! The engine never speaks a wire protocol and never reads a payload: it asks a provider what
//! changed, hands every payload back to the same provider to be read ([`SyncProvider::decode`])
//! or written ([`SyncProvider::encode`]), and makes every remote write conditional on the version
//! it last saw. CalDAV is one provider; a JSON API with delta tokens and change keys (Microsoft
//! Graph) fits the same trait without the engine changing. See `docs/CALENDAR_SYNC.md`.

use super::model::{DecodeContext, RemoteCalendar, RemoteItem, RemoteSeries, SeriesState};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::time::Duration;

/// Why a provider call failed. No variant carries a URL, a user name or a secret.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    /// The server refused the credentials. The account is paused until new ones are saved.
    #[error("the calendar server refused the sign-in")]
    Auth,
    /// The stored cursor is no longer valid: everything has to be listed again.
    #[error("the calendar server no longer knows the last sync position")]
    CursorInvalid,
    /// A conditional write lost: the item changed on the server, or already exists there. For a
    /// create, `remote_id` is the item in the way when the provider knows it.
    #[error("the event changed on the calendar server")]
    Conflict { remote_id: Option<String> },
    /// The item, or the calendar, is not on the server.
    #[error("not found on the calendar server")]
    NotFound,
    /// The server refused this write and would refuse it again (forbidden, invalid data).
    #[error("the calendar server refused the change: {0}")]
    Rejected(String),
    /// The server is busy (429, 503): try again later, after `retry_after` if it said so.
    #[error("the calendar server is busy")]
    Busy { retry_after: Option<Duration> },
    /// The answer was cut short, malformed or inconsistent. Nothing may be concluded from it; in
    /// particular not that events were deleted.
    #[error("the calendar server's answer was incomplete: {0}")]
    Incomplete(String),
    /// The server couldn't be reached, or answered with an error.
    #[error("the calendar server couldn't be reached: {0}")]
    Unavailable(String),
    /// Something outside Mosaic has to be set up before the account can sync (an API switched
    /// on, access granted). Nothing is concluded about any event; the account shows the text.
    #[error("{1}")]
    Setup(SetupProblem, &'static str),
    /// The server refused the request without a reason Mosaic knows, at a service where that
    /// says nothing about the one event or calendar asked about. The pass stops.
    #[error("the calendar server refused the request")]
    Forbidden,
    /// The server refused to say what changed since the last pass, without saying that it
    /// forgot the position. To be tried again later; never a reason to list everything again
    /// unasked.
    #[error("the calendar server refused to say what changed")]
    ChangesRefused,
    /// The server refuses to take a new event and has none with its identity. Trying again
    /// would be refused again.
    #[error("the calendar server refused to add the event")]
    CreateRefused,
    /// The Keychain couldn't be read, or a renewed sign-in couldn't be saved in it. The pass
    /// stops; what was in the Keychain is still there.
    #[error("the account's sign-in couldn't be read from or saved in the Keychain")]
    Keychain,
    /// The Keychain confirmed that the account's secret is not in it (the vault came from
    /// another Mac, or the entry was removed); the text says which secret and what to do.
    /// Nothing was asked of the server. The account waits for credentials.
    #[error("{0}")]
    SecretMissing(&'static str),
    /// The service can never take this change of the event as it is (a repeat rule it can't
    /// express, say). Nothing of the change was sent, and nothing is: the event waits until it,
    /// its link or its calendar changes. The sentence is the provider's own fixed text.
    #[error("the calendar service can't take this change: {0}")]
    Unsendable(&'static str),
}

/// What has to be set up outside Mosaic before an account can sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SetupProblem {
    /// The service's calendar API is not switched on for the project the sign-in client
    /// belongs to.
    ApiNotEnabled,
    /// The sign-in doesn't include access to calendars.
    AccessNotGranted,
    /// The service no longer accepts the client id or secret.
    ClientRefused,
}

/// What changed in one remote calendar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChangeSet {
    /// Some of the items that changed, when all of them at once would be too much to hold.
    /// Nothing about deletions and no new cursor: the engine stores these items and asks again
    /// with the same cursor and the grown list of known items, until another kind of answer
    /// comes. Each answer must hold at least one item that isn't known yet.
    Partial { changed: Vec<RemoteItem> },
    /// The changes since the cursor that was passed.
    Delta {
        changed: Vec<RemoteItem>,
        /// The remote ids of deleted items.
        removed: Vec<String>,
        cursor: Option<String>,
    },
    /// The complete, verified list of the calendar's items. An item Mosaic holds that is not in
    /// `present` was deleted on the server, so a provider must fail with
    /// [`ProviderError::Incomplete`] rather than return a list it can't vouch for.
    Full {
        /// Every item's remote id and version.
        present: Vec<(String, String)>,
        /// The items that are new or whose version differs from the one passed as known.
        changed: Vec<RemoteItem>,
        cursor: Option<String>,
    },
}

/// What [`SyncProvider::encode`] turns into a payload to send.
#[derive(Debug, Clone, Copy)]
pub struct EncodeRequest<'a> {
    /// The identity the event has (or gets) on the server.
    pub uid: &'a str,
    /// The item as the server last had it; `None` for an event the server never had.
    pub base_payload: Option<&'a str>,
    /// What Mosaic had when `base_payload` was read; `None` when every field is to be written.
    pub base: Option<&'a SeriesState>,
    /// What Mosaic has now.
    pub current: &'a SeriesState,
    pub now: DateTime<Utc>,
}

/// One account at one calendar service. Calendars are named by [`RemoteCalendar::remote_id`],
/// items by [`RemoteItem::remote_id`]; both are the provider's own and opaque to the engine.
pub trait SyncProvider: Sync {
    /// The sentence of the secret this provider stands in for because it is not in this Mac's
    /// Keychain ([`super::NoSecret::Missing`]); `None` for a provider that can ask its server.
    fn missing_secret(&self) -> Option<&'static str> {
        None
    }

    /// The account's calendars that hold events.
    fn calendars(&self) -> impl Future<Output = Result<Vec<RemoteCalendar>, ProviderError>> + Send;

    /// What changed in `calendar` since `cursor`, or everything when there is none. `known` is
    /// what Mosaic holds (remote id, version), so a full listing only downloads what differs.
    fn changes(
        &self,
        calendar: &str,
        cursor: Option<&str>,
        known: &[(String, String)],
    ) -> impl Future<Output = Result<ChangeSet, ProviderError>> + Send;

    /// One item as the server has it now, or `None` when it isn't there.
    fn fetch(
        &self,
        calendar: &str,
        remote_id: &str,
    ) -> impl Future<Output = Result<Option<RemoteItem>, ProviderError>> + Send;

    /// Creates an item, only if none with this identity exists
    /// ([`ProviderError::Conflict`] otherwise). Returns its remote id.
    fn create(
        &self,
        calendar: &str,
        uid: &str,
        payload: &str,
    ) -> impl Future<Output = Result<String, ProviderError>> + Send;

    /// Replaces an item, only if the server still has `version`
    /// ([`ProviderError::Conflict`] otherwise).
    fn update(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
        payload: &str,
    ) -> impl Future<Output = Result<(), ProviderError>> + Send;

    /// Deletes an item, only if the server still has `version`.
    fn delete(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
    ) -> impl Future<Output = Result<(), ProviderError>> + Send;

    /// Reads a payload: the event series it holds (normally one) and whether Mosaic may change
    /// them. Never fails: a payload that can't be read gives a series with nothing to show.
    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries>;

    /// Addresses that are the account's own in `calendar` beyond the account's
    /// (`own_addresses` of its settings): where a service organises a calendar's events under
    /// the calendar's own address, that address. Lower case, without `mailto:`.
    fn calendar_addresses(&self, _calendar: &str) -> Vec<String> {
        Vec::new()
    }

    /// The payload to send so the server's item says what Mosaic has now, changing only what
    /// differs from `base` and keeping everything else of `base_payload` as it is.
    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError>;
}
