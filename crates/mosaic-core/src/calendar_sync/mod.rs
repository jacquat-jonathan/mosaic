//! Two-way calendar sync: accounts at calendar services whose events live in the planner next to
//! Mosaic's own.
//!
//! - [`engine`]: one pass for one account (pull, reconcile, push the queue, record), and the dry
//!   run of it. It knows no wire protocol.
//! - [`provider`]: what a calendar service has to offer for that ([`SyncProvider`]).
//! - [`caldav`]: the CalDAV provider (iCloud, Fastmail, Nextcloud), with [`ics`] reading and
//!   patching its iCalendar items.
//! - [`google`]: Google Calendar, which is the CalDAV provider at Google's addresses with an
//!   OAuth sign-in.
//! - [`oauth`]: signing in with OAuth 2.0 and the bearer token of such an account; [`net`]: where
//!   requests may go.
//! - The storage is the planner database's (`planner/sync_store.rs`); secrets are in the Keychain.
//!
//! `docs/CALENDAR_SYNC.md` has the rules: conflicts, deletions, what is read-only and why.

pub mod caldav;
pub mod engine;
pub mod google;
pub mod ics;
pub mod microsoft;
pub mod model;
pub mod net;
pub mod oauth;
pub mod provider;
mod vtimezone;

#[cfg(any(test, feature = "test-support"))]
pub mod fake_graph;
#[cfg(any(test, feature = "test-support"))]
pub mod testing;

#[cfg(test)]
mod tests;

pub use engine::{
    AskedBy, CalendarSyncReport, Clock, NoSecret, PERSON_AFTER_BUSY, SERVER_ASKED_TO_WAIT,
    SyncEngine, SyncMode, SyncOutcome, SyncReport, SyncStep, SystemClock, person_may_pass_at,
    remove_account, secret_id, server_asked_to_wait, waits_for_missing_secret,
};
pub use model::{
    DecodeContext, EventState, ReadOnlyReason, RemoteCalendar, RemoteContent, RemoteItem,
    RemoteOverride, RemoteSeries, SeriesState,
};
pub use provider::{ChangeSet, EncodeRequest, ProviderError, SetupProblem, SyncProvider};
