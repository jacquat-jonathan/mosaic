//! The provider-neutral model calendar sync works with: accounts, remote calendars, the state of
//! one event series as Mosaic stores it, and what a provider reads from a remote item.

use crate::planner::CreateEvent;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

/// The fields of one event that calendar sync carries both ways. Everything else an event has in
/// Mosaic (epic, colour, participants) stays local.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventState {
    pub title: String,
    pub description: String,
    pub location: String,
    pub meeting_url: Option<String>,
    pub all_day: bool,
    /// RFC 3339 UTC instant for timed events; ISO date for all-day events.
    pub start: String,
    /// RFC 3339 UTC instant for timed events; exclusive ISO date for all-day events.
    pub end: String,
    pub timezone: String,
    pub rule: Option<String>,
}

/// One event series as Mosaic stores it: the event, and for a repeating one its cancelled and
/// edited occurrences by occurrence key. Sync compares these to tell what changed locally.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeriesState {
    /// The event is in Mosaic's Trash.
    pub deleted: bool,
    pub master: EventState,
    pub cancelled: BTreeSet<String>,
    pub overrides: BTreeMap<String, EventState>,
}

/// Why an event can't be changed in Mosaic. The app shows the reason; the planner refuses the edit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum ReadOnlyReason {
    /// The server doesn't let this account write to the calendar.
    CalendarReadOnlyOnServer,
    /// The calendar is switched to read-only in Mosaic.
    CalendarReadOnlyInMosaic,
    /// Someone else organizes the event: a change would be overwritten or e-mailed.
    OrganizerIsSomeoneElse,
    /// The event has attendees and no organizer Mosaic can match to this account.
    HasAttendees,
    /// This account organizes an event with attendees; changing it would e-mail them.
    OrganizedWithAttendees,
    /// Extra dates (`RDATE`) that Mosaic's repeat rules can't hold.
    UnsupportedRecurrenceDates,
    /// A legacy exclusion rule (`EXRULE`).
    UnsupportedExclusionRule,
    /// A repeat rule Mosaic can't read, or more than one.
    UnsupportedRecurrence,
    /// An edited occurrence that covers every later one (`RANGE=THISANDFUTURE`).
    ThisAndFutureOverride,
    /// An edited occurrence the series doesn't have.
    OverrideWithoutOccurrence,
    /// A time zone Mosaic couldn't identify.
    UnknownTimezone,
    /// The remote item holds several events; Mosaic can't rewrite one without the others.
    MultipleEventsInResource,
    /// One occurrence of a series whose main event isn't in this calendar.
    DetachedOccurrence,
    /// The event is cancelled; Mosaic doesn't show it.
    Cancelled,
    /// The remote item isn't well-formed enough to rewrite safely.
    Malformed,
    /// Mosaic couldn't read the remote item at all.
    Unreadable,
    /// The server refused a change although the event hadn't changed there: it doesn't accept
    /// changes that are conditional on the event's version, and Mosaic sends no others.
    ConditionalWritesRefused,
    /// A series with changed or skipped occurrences whose times and repetition the service
    /// can't change without dropping them. Everything else of it can be changed: the one reason
    /// that is a partial lock ([`ReadOnlyReason::blocks_everything`]). No shipped provider
    /// reports it yet.
    SeriesTimesFixed,
}

impl ReadOnlyReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CalendarReadOnlyOnServer => "calendar_read_only_on_server",
            Self::CalendarReadOnlyInMosaic => "calendar_read_only_in_mosaic",
            Self::OrganizerIsSomeoneElse => "organizer_is_someone_else",
            Self::HasAttendees => "has_attendees",
            Self::OrganizedWithAttendees => "organized_with_attendees",
            Self::UnsupportedRecurrenceDates => "unsupported_recurrence_dates",
            Self::UnsupportedExclusionRule => "unsupported_exclusion_rule",
            Self::UnsupportedRecurrence => "unsupported_recurrence",
            Self::ThisAndFutureOverride => "this_and_future_override",
            Self::OverrideWithoutOccurrence => "override_without_occurrence",
            Self::UnknownTimezone => "unknown_timezone",
            Self::MultipleEventsInResource => "multiple_events_in_resource",
            Self::DetachedOccurrence => "detached_occurrence",
            Self::Cancelled => "cancelled",
            Self::Malformed => "malformed",
            Self::Unreadable => "unreadable",
            Self::ConditionalWritesRefused => "conditional_writes_refused",
            Self::SeriesTimesFixed => "series_times_fixed",
        }
    }

    /// Whether nothing of the event may be changed in Mosaic. False only for
    /// [`ReadOnlyReason::SeriesTimesFixed`], which locks the series' start, end, all-day flag,
    /// time zone and repeat rule (also "this and following", which changes the rule), and leaves
    /// the title, notes, place, meeting link, single occurrences and Trash free.
    pub fn blocks_everything(self) -> bool {
        self != Self::SeriesTimesFixed
    }

    pub fn parse(value: &str) -> Option<Self> {
        serde_json::from_value(serde_json::Value::String(value.to_string())).ok()
    }

    /// One sentence for the person, used in the planner's refusal.
    pub fn explanation(self) -> &'static str {
        match self {
            Self::CalendarReadOnlyOnServer => "its calendar can't be changed from this account",
            Self::CalendarReadOnlyInMosaic => "its calendar is set to read-only in Mosaic",
            Self::OrganizerIsSomeoneElse => "someone else organizes it",
            Self::HasAttendees | Self::OrganizedWithAttendees => {
                "it has attendees, and changing it could send them e-mail"
            }
            Self::UnsupportedRecurrenceDates
            | Self::UnsupportedExclusionRule
            | Self::UnsupportedRecurrence
            | Self::ThisAndFutureOverride
            | Self::OverrideWithoutOccurrence => "it repeats in a way Mosaic can't edit safely",
            Self::UnknownTimezone => "it uses a time zone Mosaic couldn't identify",
            Self::MultipleEventsInResource | Self::DetachedOccurrence => {
                "it is stored together with other events on the server"
            }
            Self::Cancelled => "it is cancelled",
            Self::Malformed | Self::Unreadable => "Mosaic couldn't read it completely",
            Self::ConditionalWritesRefused => {
                "its calendar server doesn't accept the safe kind of change Mosaic makes"
            }
            Self::SeriesTimesFixed => {
                "it has changed or skipped occurrences, and its calendar service would drop them if its times changed"
            }
        }
    }
}

/// An edited or cancelled occurrence of a remote series.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteOverride {
    /// The occurrence it replaces, as the planner stores a start.
    pub recurrence_key: String,
    pub cancelled: bool,
    pub event: CreateEvent,
}

/// What Mosaic shows for a remote series.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteContent {
    pub master: CreateEvent,
    /// The starts the series skips (`EXDATE`), as the planner stores a start.
    pub excluded: Vec<String>,
    pub overrides: Vec<RemoteOverride>,
}

/// One event series a provider read from a remote item. An item normally holds exactly one.
#[derive(Debug, Clone, PartialEq)]
pub struct RemoteSeries {
    /// Names the series inside its item: the UID, or the UID and an occurrence for a detached one.
    pub key: String,
    pub uid: String,
    /// For the sync log, also when there is nothing to show.
    pub title: String,
    /// `None`: nothing is shown in Mosaic (a cancelled or unreadable event).
    pub content: Option<RemoteContent>,
    pub read_only: Option<ReadOnlyReason>,
}

/// What reading a remote item needs to know about the account.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DecodeContext {
    /// The zone floating and all-day times are read in. Fixed per account, so the same item reads
    /// the same on every pass.
    pub default_timezone: String,
    /// The account's own addresses, lower case without `mailto:`, to recognise its own events.
    pub own_addresses: Vec<String>,
}

/// A calendar a provider found in the account.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteCalendar {
    /// The provider's stable name for the calendar (CalDAV: the collection URL).
    pub remote_id: String,
    pub name: String,
    pub color: Option<String>,
    /// The server doesn't let this account write to it.
    pub read_only: bool,
}

/// One remote item: an event series with everything the server holds for it.
#[derive(Clone, PartialEq, Eq)]
pub struct RemoteItem {
    /// The provider's name for the item inside its calendar (CalDAV: the resource URL).
    pub remote_id: String,
    /// Changes whenever the item does (CalDAV: the ETag; Graph: the change key).
    pub version: String,
    /// The item as the provider keeps it (CalDAV: the iCalendar text). Stored verbatim and only
    /// ever read back by the same provider.
    pub payload: String,
}

impl std::fmt::Debug for RemoteItem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemoteItem")
            .field("remote_id", &self.remote_id)
            .field("version", &self.version)
            .field("payload_bytes", &self.payload.len())
            .finish()
    }
}
