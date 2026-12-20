//! The Outlook provider: Mosaic's sync engine on Microsoft Graph v1.0.
//!
//! Reading a calendar ([`GraphProvider::changes`]) follows its delta over a fixed window, asks for
//! everything modified since the last pass anywhere in time, and fetches each named item whole
//! (a series with its instances up to the calendar's horizon). A pass without a cursor lists the
//! calendar completely and cross-checks it against a fresh delta.
//!
//! Nothing is concluded deleted from a windowed answer. An item is removed from a calendar only
//! when the **located check** says so; the rule is closed, and everything it doesn't name is
//! inconclusive, which fails the calendar for the pass and changes nothing
//! (`docs/CALENDAR_SYNC.md`, "Outlook › Change detection").

use super::codec::{self, Occurrence, Payload};
use super::cursor::{self, Cursor};
use super::http::{self, Answer, GraphTransport, Place, Request};
use crate::calendar_sync::model::{DecodeContext, RemoteCalendar, RemoteItem, RemoteSeries};
use crate::calendar_sync::oauth::Authorizer;
use crate::calendar_sync::provider::{ChangeSet, EncodeRequest, ProviderError, SyncProvider};
use chrono::{DateTime, Duration, NaiveDate, Utc};
use reqwest::Url;
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

/// What a calendar fails with when a located check is inconclusive.
pub const INCONCLUSIVE: &str =
    "Outlook answered in a way Mosaic doesn't recognise; nothing was changed in this calendar";
/// What a calendar fails with when its complete listing doesn't hold a series its delta named.
pub const LISTING_INCOMPLETE: &str = "Outlook's list of the calendar's events left out an event it reported elsewhere; nothing was concluded";

/// The most a pass downloads before it answers with part of the changes.
pub const BUDGET_BYTES: usize = 32 * 1024 * 1024;
/// The most items a complete listing may hold.
pub const MAX_LISTING: usize = 50_000;
/// Items per page asked for.
pub const PAGE_SIZE: u32 = 50;
/// How far back the "modified since" query reaches before the last change seen.
pub const SINCE_OVERLAP_MINUTES: i64 = 5;
/// The code a 404 of `/calendar` must carry to mean "in Deleted Items" (A23; a guess).
pub const DELETED_ITEMS_CODE: &str = "ErrorItemNotFound";

/// The fields read for a master, single or edited occurrence.
pub const SELECT: &str = "id,changeKey,iCalUId,type,subject,body,start,end,isAllDay,originalStartTimeZone,originalEndTimeZone,location,locations,recurrence,isOrganizer,organizer,attendees,isCancelled,isOnlineMeeting,onlineMeeting,seriesMasterId,originalStart";

/// Single events and series masters: the two kinds the located check anchors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    Single,
    Series,
}

impl Kind {
    fn of(graph_type: &str) -> Option<Self> {
        match graph_type {
            "singleInstance" => Some(Self::Single),
            "seriesMaster" => Some(Self::Series),
            _ => None,
        }
    }

    /// The kind a stored version says: a single has `-` for its instance hash.
    fn of_version(version: &str) -> Option<Self> {
        codec::version_parts(version)
            .map(|(_, single, _)| if single { Self::Single } else { Self::Series })
    }
}

/// What the located check concludes about an item in a calendar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Located {
    Present,
    /// Gone from this calendar: deleted, in Deleted Items, or moved to another listed calendar.
    Removed,
    /// Anything else. Never a deletion, never `NotFound`, never a create.
    Inconclusive,
}

/// Whether an item to read is known to be in the calendar it is read from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placed {
    /// This pass saw it in the calendar's own delta or listing, or located it there just now.
    Seen,
    /// Named some other way (a removed occurrence, the fallback after a map miss, the engine's
    /// read-back): its master is located before its content counts, because a calendar-scoped
    /// GET may answer for an event in another calendar or in Deleted Items (A23).
    Unchecked,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Anchor {
    /// An event of this kind passed the check in this calendar: a 404 of the kind means gone.
    Passed,
    /// The anchor failed: every check of the kind in this calendar is inconclusive.
    Failed,
    /// No event of this kind is known outside this pass's removals: each removal is confirmed
    /// against the calendar's complete listing (addendum 1).
    Listing,
}

#[derive(Default)]
struct Memo {
    /// The calendar ids of this pass's complete `calendars()`.
    calendars: Option<Vec<String>>,
    horizons: HashMap<String, NaiveDate>,
    anchors: HashMap<(String, Kind), Anchor>,
    /// Events this pass saw present in a calendar's delta or listing.
    seen: HashMap<String, Vec<(String, Kind)>>,
    /// What Mosaic holds per calendar, from `changes`.
    known: HashMap<String, Vec<(String, Kind)>>,
    /// Ids this pass is checking as removed, or has put through the located check: none of them
    /// anchors its calendar (an item can't vouch for itself).
    removing: HashMap<String, HashSet<String>>,
    /// Complete id listings, per calendar.
    listings: HashMap<String, HashSet<String>>,
    /// Items already returned by `changes` in this pass, per calendar.
    returned: HashMap<String, HashSet<String>>,
}

/// One Outlook account's provider for one pass.
pub struct GraphProvider<A> {
    transport: GraphTransport<A>,
    context: DecodeContext,
    today: NaiveDate,
    memo: Mutex<Memo>,
    /// Requests sent per pass, for tests and the log; never their content.
    requests: Arc<std::sync::atomic::AtomicUsize>,
}

impl<A> std::fmt::Debug for GraphProvider<A> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("GraphProvider(..)")
    }
}

/// A path segment: every byte that isn't unreserved is percent-encoded.
pub fn segment(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// A query value.
fn query_value(text: &str) -> String {
    segment(text)
}

fn text<'v>(value: &'v Value, field: &str) -> Option<&'v str> {
    value.get(field).and_then(Value::as_str)
}

fn unreadable() -> ProviderError {
    ProviderError::Incomplete("Outlook's answer can't be read".into())
}

fn inconclusive() -> ProviderError {
    ProviderError::Incomplete(INCONCLUSIVE.into())
}

impl<A: Authorizer> GraphProvider<A> {
    pub fn new(transport: GraphTransport<A>, context: DecodeContext, today: NaiveDate) -> Self {
        Self {
            transport,
            context,
            today,
            memo: Mutex::default(),
            requests: Arc::default(),
        }
    }

    fn memo(&self) -> MutexGuard<'_, Memo> {
        self.memo.lock().unwrap_or_else(|lock| lock.into_inner())
    }

    pub(super) fn transport(&self) -> &GraphTransport<A> {
        &self.transport
    }

    pub(super) async fn send(&self, request: Request<'_>) -> Result<Answer, ProviderError> {
        self.requests
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.transport.send(request).await
    }

    async fn get(&self, url: &Url) -> Result<Answer, ProviderError> {
        self.send(Request {
            page_size: Some(PAGE_SIZE),
            ..Request::get(url)
        })
        .await
    }

    /// Every page of a listing from `first`, or the failure of the first page that failed.
    /// `limit`: more items than this is incomplete.
    async fn pages(
        &self,
        first: Url,
        place: Place,
        limit: usize,
    ) -> Result<(Vec<Value>, Option<DateTime<Utc>>), ProviderError> {
        let mut items = Vec::new();
        let mut url = first;
        let mut date = None;
        loop {
            let answer = self.get(&url).await?;
            date = date.or(answer.date);
            if !answer.ok() {
                return Err(http::failure(place, &answer));
            }
            let page = answer.json()?;
            let values = page
                .get("value")
                .and_then(Value::as_array)
                .ok_or_else(unreadable)?;
            items.extend(values.iter().cloned());
            if items.len() > limit {
                return Err(ProviderError::Incomplete(
                    "the calendar holds more events than Mosaic reads".into(),
                ));
            }
            match page.get("@odata.nextLink") {
                None => return Ok((items, date)),
                Some(Value::String(link)) => url = self.transport.link(link)?,
                Some(_) => return Err(unreadable()),
            }
        }
    }

    pub(super) fn calendar_path(calendar: &str) -> String {
        format!("me/calendars/{}", segment(calendar))
    }

    pub(super) fn horizon(&self, calendar: &str) -> NaiveDate {
        self.memo()
            .horizons
            .get(calendar)
            .copied()
            .unwrap_or_else(|| cursor::windows(self.today).2)
    }

    // -----------------------------------------------------------------------------------------
    // The located check

    /// Whether `id` is in `calendar`. `kind`: what Mosaic knows the item to be.
    ///
    /// Every conclusion rests on the calendar's anchor of the item's kind: a failed anchor makes
    /// the check inconclusive whatever `/calendar` answers, and with no anchor to be had the
    /// calendar's complete listing decides (addendum 1).
    pub(super) async fn located(
        &self,
        calendar: &str,
        id: &str,
        kind: Option<Kind>,
    ) -> Result<Located, ProviderError> {
        let Some(calendars) = self.memo().calendars.clone() else {
            return Ok(Located::Inconclusive);
        };
        self.memo()
            .removing
            .entry(calendar.to_string())
            .or_default()
            .insert(id.to_string());
        // Step 1, not scoped to a calendar: is the event anywhere in the mailbox?
        let url = self
            .transport
            .url(&format!("me/events/{}?$select=id,type", segment(id)))?;
        let answer = self.get(&url).await?;
        let kind = match answer.status {
            200 => {
                let value = answer.json()?;
                match text(&value, "type").and_then(Kind::of) {
                    Some(found) => found,
                    None => return Ok(Located::Inconclusive),
                }
            }
            404 => {
                let Some(kind) = kind else {
                    return Ok(Located::Inconclusive);
                };
                return Ok(match self.anchor(calendar, kind).await? {
                    Anchor::Passed => Located::Removed,
                    Anchor::Listing => self.by_listing(calendar, id).await?,
                    Anchor::Failed => Located::Inconclusive,
                });
            }
            _ => return Ok(Located::Inconclusive),
        };
        // The calendar's anchor of this kind, before anything `/calendar` says counts.
        match self.anchor(calendar, kind).await? {
            Anchor::Failed => return Ok(Located::Inconclusive),
            Anchor::Listing => return self.by_listing(calendar, id).await,
            Anchor::Passed => {}
        }
        // Step 2: which calendar is it in?
        let (status, code, found) = self.calendar_of(id).await?;
        match (status, found) {
            (200, Some(found)) if found == calendar => Ok(Located::Present),
            (200, Some(found)) if calendars.contains(&found) => Ok(Located::Removed),
            (404, _) if code.as_deref() == Some(DELETED_ITEMS_CODE) => Ok(Located::Removed),
            _ => Ok(Located::Inconclusive),
        }
    }

    /// A write changed `calendar`: its listing read earlier in the pass no longer holds.
    pub(super) fn wrote(&self, calendar: &str) {
        self.memo().listings.remove(calendar);
    }

    /// `GET /me/events/{id}/calendar`: status, error code and the calendar id.
    async fn calendar_of(
        &self,
        id: &str,
    ) -> Result<(u16, Option<String>, Option<String>), ProviderError> {
        let url = self
            .transport
            .url(&format!("me/events/{}/calendar?$select=id", segment(id)))?;
        let answer = self.get(&url).await?;
        let found = if answer.ok() {
            answer
                .json()
                .ok()
                .and_then(|value| text(&value, "id").map(str::to_string))
        } else {
            None
        };
        Ok((answer.status, answer.code.clone(), found))
    }

    /// Whether an anchor of `kind` passes the check in `calendar`, deciding it once per pass.
    async fn anchor(&self, calendar: &str, kind: Kind) -> Result<Anchor, ProviderError> {
        if let Some(anchor) = self.memo().anchors.get(&(calendar.to_string(), kind)) {
            return Ok(*anchor);
        }
        let (seen, known, removing) = {
            let memo = self.memo();
            (
                memo.seen.get(calendar).cloned().unwrap_or_default(),
                memo.known.get(calendar).cloned().unwrap_or_default(),
                memo.removing.get(calendar).cloned().unwrap_or_default(),
            )
        };
        let mut candidates: Vec<String> = seen
            .iter()
            .filter(|(id, found)| *found == kind && !removing.contains(id))
            .map(|(id, _)| id.clone())
            .take(1)
            .collect();
        if candidates.is_empty() && seen.is_empty() {
            // Nothing seen this pass: the calendar's first event, whatever it is.
            let url = self.transport.url(&format!(
                "{}/events?$top=1&$select=id,type",
                Self::calendar_path(calendar)
            ))?;
            let answer = self.get(&url).await?;
            if !answer.ok() {
                return Err(http::failure(Place::CalendarRead, &answer));
            }
            let value = answer.json()?;
            let first = value
                .get("value")
                .and_then(Value::as_array)
                .ok_or_else(unreadable)?
                .first()
                .cloned();
            if let Some(first) = first
                && let (Some(id), Some(found)) =
                    (text(&first, "id"), text(&first, "type").and_then(Kind::of))
                && found == kind
                && !removing.contains(id)
            {
                candidates.push(id.to_string());
            }
        }
        if candidates.is_empty() {
            // Known links of the kind that this pass isn't removing, up to three.
            candidates = known
                .iter()
                .filter(|(id, found)| *found == kind && !removing.contains(id))
                .map(|(id, _)| id.clone())
                .take(3)
                .collect();
            if candidates.is_empty() {
                self.memo()
                    .anchors
                    .insert((calendar.to_string(), kind), Anchor::Listing);
                return Ok(Anchor::Listing);
            }
        }
        let mut anchor = Anchor::Failed;
        for candidate in candidates {
            if self.present_as(calendar, &candidate, kind).await? {
                anchor = Anchor::Passed;
                break;
            }
        }
        self.memo()
            .anchors
            .insert((calendar.to_string(), kind), anchor);
        Ok(anchor)
    }

    /// Steps 1 and 2 of the check for an event expected present in `calendar`.
    async fn present_as(
        &self,
        calendar: &str,
        id: &str,
        kind: Kind,
    ) -> Result<bool, ProviderError> {
        let url = self
            .transport
            .url(&format!("me/events/{}?$select=id,type", segment(id)))?;
        let answer = self.get(&url).await?;
        if answer.status != 200 {
            return Ok(false);
        }
        let same_kind = answer
            .json()
            .ok()
            .and_then(|value| text(&value, "type").and_then(Kind::of))
            == Some(kind);
        if !same_kind {
            return Ok(false);
        }
        let (status, _, found) = self.calendar_of(id).await?;
        Ok(status == 200 && found.as_deref() == Some(calendar))
    }

    /// The located check by the calendar's complete listing (addendum 1).
    async fn by_listing(&self, calendar: &str, id: &str) -> Result<Located, ProviderError> {
        let cached = self.memo().listings.get(calendar).cloned();
        let listing = match cached {
            Some(listing) => listing,
            None => {
                let url = self.transport.url(&format!(
                    "{}/events?$select=id,type",
                    Self::calendar_path(calendar)
                ))?;
                let (items, _) = self.pages(url, Place::CalendarRead, MAX_LISTING).await?;
                let mut listing = HashSet::new();
                for item in items {
                    listing.insert(text(&item, "id").ok_or_else(unreadable)?.to_string());
                }
                self.memo()
                    .listings
                    .insert(calendar.to_string(), listing.clone());
                listing
            }
        };
        Ok(if listing.contains(id) {
            Located::Present
        } else {
            Located::Removed
        })
    }

    // -----------------------------------------------------------------------------------------
    // Reading items

    /// One item whole, or `None` when the located check says it is gone from the calendar.
    pub(super) async fn fetch_item(
        &self,
        calendar: &str,
        id: &str,
        kind: Option<Kind>,
        placed: Placed,
    ) -> Result<Option<(RemoteItem, Payload)>, ProviderError> {
        self.fetch_item_at(calendar, id, kind, self.horizon(calendar), placed)
            .await
    }

    /// [`GraphProvider::fetch_item`] with the instances listed up to `horizon`.
    pub(super) async fn fetch_item_at(
        &self,
        calendar: &str,
        id: &str,
        kind: Option<Kind>,
        horizon: NaiveDate,
        placed: Placed,
    ) -> Result<Option<(RemoteItem, Payload)>, ProviderError> {
        let expand = format!(
            "singleValueExtendedProperties($filter=id eq '{}' or id eq '{}' or id eq '{}')",
            codec::property_id(codec::UID_PROPERTY),
            codec::property_id(codec::MEETING_PROPERTY),
            codec::property_id(codec::ZONE_PROPERTY)
        );
        let url = self.transport.url(&format!(
            "{}/events/{}?$select={SELECT}&$expand={}",
            Self::calendar_path(calendar),
            segment(id),
            query_value(&expand)
        ))?;
        let answer = self.get(&url).await?;
        if answer.status == 404 {
            return match self.located(calendar, id, kind).await? {
                Located::Removed => Ok(None),
                _ => Err(inconclusive()),
            };
        }
        if !answer.ok() {
            return Err(http::failure(Place::Item, &answer));
        }
        let master = answer.json()?;
        if text(&master, "id").is_none() {
            return Err(unreadable());
        }
        if placed == Placed::Unchecked {
            // A 200 here doesn't say the event is in this calendar.
            let kind = text(&master, "type").and_then(Kind::of).or(kind);
            match self.located(calendar, id, kind).await? {
                Located::Present => {}
                Located::Removed => return Ok(None),
                Located::Inconclusive => return Err(inconclusive()),
            }
        }
        let mut payload = Payload {
            v: 1,
            master: master.clone(),
            occurrences: Vec::new(),
            exceptions: Vec::new(),
            horizon: horizon.to_string(),
            truncated: false,
        };
        if master
            .get("recurrence")
            .is_some_and(|value| !value.is_null())
        {
            let start = master
                .get("start")
                .and_then(|start| text(start, "dateTime"))
                .and_then(|raw| raw.get(..10))
                .and_then(|date| NaiveDate::parse_from_str(date, "%Y-%m-%d").ok())
                .unwrap_or(self.today)
                - Duration::days(1);
            // Up to the horizon's first instant, where Mosaic's own expansion stops too: an
            // instance listed past it would be one Mosaic doesn't expect.
            let url = self.transport.url(&format!(
                "{}/events/{}/instances?startDateTime={}T00:00:00Z&endDateTime={}&$select=id,type,originalStart,changeKey,isCancelled",
                Self::calendar_path(calendar),
                segment(id),
                start,
                codec::horizon_instant(horizon).format("%Y-%m-%dT%H:%M:%SZ")
            ))?;
            let instances = match self
                .pages(url, Place::CalendarRead, codec::MAX_INSTANCES + 1)
                .await
            {
                Ok((instances, _)) => instances,
                // More instances than Mosaic reads: the series is read-only, and no skipped
                // occurrence is derived from a list that stopped short.
                Err(ProviderError::Incomplete(why)) if why.contains("more events") => {
                    payload.truncated = true;
                    Vec::new()
                }
                Err(other) => return Err(other),
            };
            for instance in instances {
                let occurrence = Occurrence {
                    start: text(&instance, "originalStart")
                        .ok_or_else(unreadable)?
                        .to_string(),
                    id: text(&instance, "id").ok_or_else(unreadable)?.to_string(),
                    kind: text(&instance, "type").unwrap_or("occurrence").to_string(),
                    change_key: text(&instance, "changeKey").unwrap_or_default().to_string(),
                    etag: text(&instance, "@odata.etag").map(str::to_string),
                    cancelled: instance.get("isCancelled").and_then(Value::as_bool) == Some(true),
                };
                if occurrence.kind == "exception" {
                    let url = self.transport.url(&format!(
                        "{}/events/{}?$select={SELECT}&$expand={}",
                        Self::calendar_path(calendar),
                        segment(&occurrence.id),
                        query_value(&expand)
                    ))?;
                    let answer = self.get(&url).await?;
                    if !answer.ok() {
                        return Err(match http::failure(Place::Item, &answer) {
                            ProviderError::Incomplete(_) | ProviderError::NotFound => {
                                ProviderError::Incomplete(
                                    "an edited occurrence couldn't be read".into(),
                                )
                            }
                            other => other,
                        });
                    }
                    payload.exceptions.push(answer.json()?);
                }
                payload.occurrences.push(occurrence);
            }
        }
        let version = codec::version(&payload, &self.context);
        let text = serde_json::to_string(&payload).map_err(|_| unreadable())?;
        Ok(Some((
            RemoteItem {
                remote_id: text_id(&master),
                version,
                payload: text,
            },
            payload,
        )))
    }

    // -----------------------------------------------------------------------------------------
    // Changes

    /// Follows a delta from `first` to its end: the items named (id, kind; occurrences name
    /// their master), the removed ids, the occurrence map's additions, the new delta link, and
    /// the server's clock.
    async fn follow_delta(&self, first: Url) -> Result<DeltaRead, ProviderError> {
        let mut read = DeltaRead::default();
        let mut url = first;
        loop {
            let answer = self.get(&url).await?;
            read.date = read.date.or(answer.date);
            if !answer.ok() {
                return Err(match answer.status {
                    410 => ProviderError::CursorInvalid,
                    _ if http::meaning(answer.code.as_deref())
                        == Some(http::Meaning::SyncStateGone) =>
                    {
                        ProviderError::CursorInvalid
                    }
                    404 | 403 => http::failure(Place::CalendarRead, &answer),
                    400..=499 => ProviderError::ChangesRefused,
                    _ => http::failure(Place::CalendarRead, &answer),
                });
            }
            let page = answer.json()?;
            for item in page
                .get("value")
                .and_then(Value::as_array)
                .ok_or_else(unreadable)?
            {
                let id = text(item, "id").ok_or_else(unreadable)?.to_string();
                if item.get("@removed").is_some() {
                    read.removed.push(id);
                    continue;
                }
                match text(item, "type") {
                    Some("singleInstance") => read.named.push((id, Kind::Single)),
                    Some("seriesMaster") => read.named.push((id, Kind::Series)),
                    Some("occurrence" | "exception") => {
                        let master = text(item, "seriesMasterId").ok_or_else(unreadable)?;
                        read.occurrences
                            .insert(cursor::occurrence_hash(&id), master.to_string());
                        read.named.push((master.to_string(), Kind::Series));
                    }
                    _ => return Err(unreadable()),
                }
            }
            if let Some(link) = page.get("@odata.nextLink") {
                url = self.transport.link(link.as_str().ok_or_else(unreadable)?)?;
                continue;
            }
            let link = page
                .get("@odata.deltaLink")
                .and_then(Value::as_str)
                .ok_or_else(unreadable)?;
            // Checked now and again whenever it is read back from the database.
            self.transport.link(link)?;
            read.link = link.to_string();
            return Ok(read);
        }
    }

    fn remember_seen(&self, calendar: &str, items: impl IntoIterator<Item = (String, Kind)>) {
        let mut memo = self.memo();
        let seen = memo.seen.entry(calendar.to_string()).or_default();
        for item in items {
            if !seen.contains(&item) {
                seen.push(item);
            }
        }
    }

    /// Fetches what was named, within the budget. `true` when the budget ran out.
    async fn fetch_named(
        &self,
        calendar: &str,
        named: Vec<(String, Option<Kind>)>,
        changed: &mut Vec<RemoteItem>,
        removed: &mut Vec<String>,
        payloads: &mut HashMap<String, String>,
    ) -> Result<bool, ProviderError> {
        let mut bytes = 0;
        let mut done = HashSet::new();
        for (id, kind) in named {
            if !done.insert(id.clone())
                || self
                    .memo()
                    .returned
                    .get(calendar)
                    .is_some_and(|returned| returned.contains(&id))
            {
                continue;
            }
            if bytes > BUDGET_BYTES {
                return Ok(true);
            }
            let placed = if self
                .memo()
                .seen
                .get(calendar)
                .is_some_and(|seen| seen.iter().any(|(seen, _)| seen == &id))
            {
                Placed::Seen
            } else {
                Placed::Unchecked
            };
            match self.fetch_item(calendar, &id, kind, placed).await? {
                Some((item, _)) => {
                    bytes += item.payload.len();
                    payloads.insert(item.remote_id.clone(), item.version.clone());
                    changed.push(item);
                }
                None => removed.push(id),
            }
        }
        Ok(false)
    }

    async fn delta_pass(
        &self,
        calendar: &str,
        mut stored: Cursor,
        known: &[(String, String)],
    ) -> Result<ChangeSet, ProviderError> {
        let known_kinds: HashMap<&str, Option<Kind>> = known
            .iter()
            .map(|(id, version)| (id.as_str(), Kind::of_version(version)))
            .collect();
        let first = self.transport.link(&stored.delta)?;
        let delta = self.follow_delta(first).await?;
        let mut occurrences = stored.occurrences();
        occurrences.extend(delta.occurrences.clone());
        self.remember_seen(calendar, delta.named.iter().cloned());
        let mut named: Vec<(String, Option<Kind>)> = delta
            .named
            .iter()
            .map(|(id, kind)| (id.clone(), Some(*kind)))
            .collect();
        // Anywhere in time: what was modified since the last pass.
        let since = stored.since - Duration::minutes(SINCE_OVERLAP_MINUTES);
        let filter = format!(
            "lastModifiedDateTime ge {}",
            since.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
        );
        let url = self.transport.url(&format!(
            "{}/events?$filter={}&$select=id,changeKey,type,lastModifiedDateTime",
            Self::calendar_path(calendar),
            query_value(&filter)
        ))?;
        let (modified, _) = self.pages(url, Place::CalendarRead, MAX_LISTING).await?;
        let mut latest: Option<DateTime<Utc>> = None;
        for item in &modified {
            let id = text(item, "id").ok_or_else(unreadable)?.to_string();
            let kind = text(item, "type").and_then(Kind::of);
            if let Some(at) = text(item, "lastModifiedDateTime")
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            {
                let at = at.with_timezone(&Utc);
                latest = Some(latest.map_or(at, |latest| latest.max(at)));
            }
            if let Some(kind) = kind {
                self.remember_seen(calendar, [(id.clone(), kind)]);
            }
            let unchanged_single = kind == Some(Kind::Single)
                && known.iter().any(|(known_id, version)| {
                    known_id == &id
                        && codec::version_parts(version)
                            .is_some_and(|(key, _, _)| Some(key) == text(item, "changeKey"))
                });
            if !unchanged_single {
                named.push((id, kind));
            }
        }
        // Removals: only what the located check concludes.
        let mut removed = Vec::new();
        let mut fallback = false;
        {
            let mut memo = self.memo();
            let removing = memo.removing.entry(calendar.to_string()).or_default();
            for id in &delta.removed {
                if known_kinds.contains_key(id.as_str()) {
                    removing.insert(id.clone());
                }
            }
        }
        for id in &delta.removed {
            if let Some(kind) = known_kinds.get(id.as_str()) {
                match self.located(calendar, id, *kind).await? {
                    Located::Removed => removed.push(id.clone()),
                    Located::Present => {
                        if let Some(kind) = kind {
                            self.remember_seen(calendar, [(id.clone(), *kind)]);
                        }
                        named.push((id.clone(), *kind));
                    }
                    Located::Inconclusive => return Err(inconclusive()),
                }
            } else if let Some(series) = occurrences.get(&cursor::occurrence_hash(id)) {
                named.push((series.clone(), Some(Kind::Series)));
            } else {
                fallback = true;
            }
        }
        if fallback {
            // An occurrence Mosaic has no map entry for: every known series is read again.
            for (id, kind) in &known_kinds {
                if *kind == Some(Kind::Series) {
                    named.push((id.to_string(), Some(Kind::Series)));
                }
            }
        }
        let named: Vec<(String, Option<Kind>)> = named
            .into_iter()
            .filter(|(id, _)| !removed.contains(id))
            .collect();
        let mut changed = Vec::new();
        let mut payloads = HashMap::new();
        let mut gone = Vec::new();
        let over = self
            .fetch_named(calendar, named, &mut changed, &mut gone, &mut payloads)
            .await?;
        // A named item that turned out gone is a removal only if Mosaic holds it.
        removed.extend(
            gone.into_iter()
                .filter(|id| known_kinds.contains_key(id.as_str())),
        );
        self.note_returned(calendar, &changed);
        if over {
            return Ok(ChangeSet::Partial { changed });
        }
        stored.delta = delta.link;
        stored.since = latest.or(delta.date).unwrap_or(stored.since);
        stored.set_occurrences(&occurrences);
        removed.sort();
        removed.dedup();
        Ok(ChangeSet::Delta {
            changed,
            removed,
            cursor: Some(stored.write()),
        })
    }

    fn note_returned(&self, calendar: &str, changed: &[RemoteItem]) {
        let mut memo = self.memo();
        let returned = memo.returned.entry(calendar.to_string()).or_default();
        returned.extend(changed.iter().map(|item| item.remote_id.clone()));
    }

    async fn full_pass(
        &self,
        calendar: &str,
        known: &[(String, String)],
    ) -> Result<ChangeSet, ProviderError> {
        let (from, to, horizon) = cursor::windows(self.today);
        self.memo().horizons.insert(calendar.to_string(), horizon);
        // 1. The delta first, over the new window.
        let first = self.transport.url(&format!(
            "{}/calendarView/delta?startDateTime={from}T00:00:00Z&endDateTime={to}T00:00:00Z",
            Self::calendar_path(calendar)
        ))?;
        let delta = self.follow_delta(first).await?;
        // 2. The complete listing, cross-checked against the series the delta named.
        let url = self.transport.url(&format!(
            "{}/events?$select=id,changeKey,type,lastModifiedDateTime",
            Self::calendar_path(calendar)
        ))?;
        let (listing, _) = self.pages(url, Place::CalendarRead, MAX_LISTING).await?;
        let mut listed: HashMap<String, (Kind, String)> = HashMap::new();
        let mut latest: Option<DateTime<Utc>> = None;
        for item in &listing {
            let id = text(item, "id").ok_or_else(unreadable)?.to_string();
            let kind = text(item, "type")
                .and_then(Kind::of)
                .ok_or_else(unreadable)?;
            let key = text(item, "changeKey").ok_or_else(unreadable)?.to_string();
            if let Some(at) = text(item, "lastModifiedDateTime")
                .and_then(|at| DateTime::parse_from_rfc3339(at).ok())
            {
                let at = at.with_timezone(&Utc);
                latest = Some(latest.map_or(at, |latest| latest.max(at)));
            }
            listed.insert(id, (kind, key));
        }
        let named_series: BTreeSet<&String> = delta
            .named
            .iter()
            .filter(|(_, kind)| *kind == Kind::Series)
            .map(|(id, _)| id)
            .collect();
        if named_series.iter().any(|id| !listed.contains_key(*id))
            || delta
                .named
                .iter()
                .any(|(id, kind)| *kind == Kind::Single && !listed.contains_key(id))
        {
            return Err(ProviderError::Incomplete(LISTING_INCOMPLETE.into()));
        }
        self.remember_seen(
            calendar,
            listed.iter().map(|(id, (kind, _))| (id.clone(), *kind)),
        );
        {
            let mut memo = self.memo();
            memo.listings.insert(
                calendar.to_string(),
                listed.keys().cloned().collect::<HashSet<_>>(),
            );
        }
        // 3. What differs: new items, singles with another change key, every series.
        let known: HashMap<&str, &str> = known
            .iter()
            .map(|(id, version)| (id.as_str(), version.as_str()))
            .collect();
        let mut present = Vec::new();
        let mut named = Vec::new();
        let mut ids: Vec<&String> = listed.keys().collect();
        ids.sort();
        for id in ids {
            let (kind, key) = &listed[id];
            match (kind, known.get(id.as_str())) {
                (Kind::Single, Some(version))
                    if codec::version_parts(version)
                        .is_some_and(|(known_key, single, _)| single && known_key == key) =>
                {
                    present.push((id.clone(), version.to_string()));
                }
                _ => named.push((id.clone(), Some(*kind))),
            }
        }
        let mut changed = Vec::new();
        let mut payloads = HashMap::new();
        let mut gone = Vec::new();
        let over = self
            .fetch_named(calendar, named, &mut changed, &mut gone, &mut payloads)
            .await?;
        if !gone.is_empty() {
            // Listed a moment ago, gone now: nothing is concluded from this listing.
            return Err(ProviderError::Incomplete(LISTING_INCOMPLETE.into()));
        }
        self.note_returned(calendar, &changed);
        if over {
            return Ok(ChangeSet::Partial { changed });
        }
        for item in &changed {
            present.push((item.remote_id.clone(), item.version.clone()));
        }
        // Items returned by an earlier part of this pass are present with the version they had.
        for id in listed.keys() {
            if !present.iter().any(|(present_id, _)| present_id == id)
                && let Some(version) = known.get(id.as_str())
            {
                present.push((id.clone(), version.to_string()));
            }
        }
        let mut stored = Cursor {
            v: 1,
            delta: delta.link,
            since: latest
                .or(delta.date)
                .unwrap_or_else(|| codec::midnight(self.today)),
            from,
            to,
            horizon,
            occ: String::new(),
            series: Vec::new(),
        };
        stored.set_occurrences(&delta.occurrences);
        Ok(ChangeSet::Full {
            present,
            changed,
            cursor: Some(stored.write()),
        })
    }
}

fn text_id(value: &Value) -> String {
    text(value, "id").unwrap_or_default().to_string()
}

#[derive(Default)]
struct DeltaRead {
    named: Vec<(String, Kind)>,
    removed: Vec<String>,
    occurrences: HashMap<u64, String>,
    link: String,
    date: Option<DateTime<Utc>>,
}

impl<A: Authorizer> SyncProvider for GraphProvider<A> {
    async fn calendars(&self) -> Result<Vec<RemoteCalendar>, ProviderError> {
        let url = self
            .transport
            .url("me/calendars?$select=id,name,hexColor,canEdit,owner")?;
        // Every page, or nothing: a partial list would mark calendars missing.
        let (items, _) = self
            .pages(url, Place::Account, MAX_LISTING)
            .await
            .map_err(|error| match error {
                ProviderError::Rejected(_) => {
                    ProviderError::Incomplete("Outlook's list of calendars can't be read".into())
                }
                other => other,
            })?;
        let mut calendars = Vec::new();
        for item in items {
            let id = text(&item, "id").ok_or_else(unreadable)?.to_string();
            let owner = item
                .get("owner")
                .and_then(|owner| text(owner, "address"))
                .map(crate::calendar_sync::ics::address);
            // No shared-calendar editing: a calendar someone else owns is read-only.
            let shared = owner.is_some_and(|owner| {
                !owner.is_empty() && !self.context.own_addresses.contains(&owner)
            });
            calendars.push(RemoteCalendar {
                remote_id: id,
                name: text(&item, "name").unwrap_or("Calendar").to_string(),
                color: text(&item, "hexColor")
                    .filter(|color| color.starts_with('#') && color.len() == 7)
                    .map(str::to_string),
                read_only: item.get("canEdit").and_then(Value::as_bool) != Some(true) || shared,
            });
        }
        self.memo().calendars = Some(
            calendars
                .iter()
                .map(|calendar| calendar.remote_id.clone())
                .collect(),
        );
        Ok(calendars)
    }

    async fn changes(
        &self,
        calendar: &str,
        cursor: Option<&str>,
        known: &[(String, String)],
    ) -> Result<ChangeSet, ProviderError> {
        {
            let mut memo = self.memo();
            memo.known.insert(
                calendar.to_string(),
                known
                    .iter()
                    .filter_map(|(id, version)| {
                        Kind::of_version(version).map(|kind| (id.clone(), kind))
                    })
                    .collect(),
            );
        }
        let Some(text) = cursor else {
            return self.full_pass(calendar, known).await;
        };
        let Some(stored) = Cursor::read(text) else {
            return Err(ProviderError::CursorInvalid);
        };
        if stored.due_for_rebuild(self.today) {
            return Err(ProviderError::CursorInvalid);
        }
        self.memo()
            .horizons
            .insert(calendar.to_string(), stored.horizon);
        self.delta_pass(calendar, stored, known).await
    }

    async fn fetch(
        &self,
        calendar: &str,
        remote_id: &str,
    ) -> Result<Option<RemoteItem>, ProviderError> {
        let kind = self.memo().known.get(calendar).and_then(|known| {
            known
                .iter()
                .find(|(id, _)| id == remote_id)
                .map(|(_, kind)| *kind)
        });
        // The engine's read-back: located whatever this pass saw before.
        Ok(self
            .fetch_item(calendar, remote_id, kind, Placed::Unchecked)
            .await?
            .map(|(item, _)| item))
    }

    async fn create(
        &self,
        calendar: &str,
        uid: &str,
        payload: &str,
    ) -> Result<String, ProviderError> {
        super::write::create(self, calendar, uid, payload).await
    }

    async fn update(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
        payload: &str,
    ) -> Result<(), ProviderError> {
        super::write::update(self, calendar, remote_id, version, payload).await
    }

    async fn delete(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
    ) -> Result<(), ProviderError> {
        super::write::delete(self, calendar, remote_id, version).await
    }

    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
        codec::decode(payload, context)
    }

    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError> {
        codec::encode(request, &self.context, cursor::windows(self.today).2)
    }
}
