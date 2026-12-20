//! The CalDAV provider (RFC 4791): iCloud, Fastmail, Nextcloud and other servers that sign in
//! with a user name and password.
//!
//! - A calendar is a collection, named by its path on the server; an item is one `.ics` resource
//!   holding one event series, named by its path too. Its version is its ETag.
//! - Changes come from a `sync-collection` report (RFC 6578) where the server has one, else from
//!   comparing the collection's ctag and the ETags of its members.
//! - Every write is conditional: `If-None-Match: *` to create, `If-Match` to replace or delete.

mod http;
mod xml;

pub use super::net::Network;
pub use super::oauth::Authorizer;
pub use http::{BasicAuth, CalendarAddress, Dialect, GENERIC, SetupRule};

use super::engine::{self, NoSecret, SyncEngine, secret_id};
use super::ics;
use super::model::{DecodeContext, RemoteCalendar, RemoteItem, RemoteSeries};
use super::net::Origin;
use super::provider::{ChangeSet, EncodeRequest, ProviderError, SyncProvider};
use crate::calendar_subscriptions::SecretStore;
use crate::error::{Error, Result};
use crate::planner::{
    NewSyncAccount, PlannerService, SyncAccount, SyncAccountStatus, SyncCalendar,
};
use http::{Request, TOO_LARGE, Transport, canonical_path};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use xml::{APPLE_ICAL, CALDAV, CALENDAR_SERVER, DAV};

/// The provider name accounts of this kind are stored with.
pub const PROVIDER: &str = "caldav";
/// The sentence of an account whose password is not in the Keychain.
pub const PASSWORD_MISSING: &str =
    "this calendar account's password is not in this Mac's Keychain; enter it again";
/// How many items one `calendar-multiget` asks for.
const MULTIGET_BATCH: usize = 50;
/// The most items one calendar may list; more is refused rather than half-synced.
const MAX_ITEMS: usize = 50_000;
/// The most answers a `sync-collection` that the server cuts into pieces is followed for.
const MAX_SYNC_PAGES: usize = 200;
const MAX_OWN_ADDRESSES: usize = 20;
/// How much event text one answer about a calendar's changes holds at most. A calendar with
/// more to download is taken in several answers ([`ChangeSet::Partial`]), so the memory a pass
/// needs doesn't grow with the calendar.
const DOWNLOAD_BUDGET: usize = 32 * 1024 * 1024;
/// How many items a search by UID looks at.
const MAX_UID_MATCHES: usize = 20;
const SYNC_CURSOR: &str = "sync:";
const CTAG_CURSOR: &str = "ctag:";

/// What Mosaic stores for a CalDAV account. No secret is in here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CalDavConfig {
    /// The address the person entered.
    pub server: String,
    pub username: String,
    /// The calendar home found at connect time; every calendar and event is a path below its host.
    pub home: String,
    /// The zone floating and all-day times are read in.
    pub default_timezone: String,
    /// The account's own calendar addresses, lower case without `mailto:`.
    pub own_addresses: Vec<String>,
}

impl CalDavConfig {
    pub fn of(account: &SyncAccount) -> Result<Self> {
        if account.provider != PROVIDER {
            return Err(Error::Invalid("this is not a CalDAV account".into()));
        }
        serde_json::from_value(account.config.clone())
            .map_err(|_| Error::Invalid("the CalDAV account's settings can't be read".into()))
    }
}

/// One CalDAV account.
#[derive(Debug, Clone)]
pub struct CalDavProvider<A = BasicAuth> {
    transport: Transport<A>,
    home: Url,
    default_timezone: String,
    download_budget: usize,
}

/// The file name a new event gets: its UID when that is a plain name, else a hash of it.
fn resource_name(uid: &str) -> String {
    let plain = !uid.is_empty()
        && uid.len() <= 120
        && uid
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'@'))
        && !uid.starts_with('.');
    if plain {
        format!("{uid}.ics")
    } else {
        let hash: String = Sha256::digest(uid.as_bytes())
            .iter()
            .take(20)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("{hash}.ics")
    }
}

fn incomplete(why: &str) -> ProviderError {
    ProviderError::Incomplete(why.to_string())
}

/// An ETag as it is compared with the one Mosaic stored: without the weak mark and the quotes.
/// Servers write the same version as `"abc"` in one answer and `W/"abc"` or `abc` in another;
/// read as different versions, every item would be downloaded again at every listing.
fn bare_etag(etag: &str) -> &str {
    let etag = etag.trim();
    let etag = etag.strip_prefix("W/").unwrap_or(etag);
    etag.strip_prefix('"')
        .and_then(|rest| rest.strip_suffix('"'))
        .unwrap_or(etag)
}

/// The path of `href` (absolute or relative, as a server writes it) when it names something on
/// the host that answered; `None` when it points elsewhere.
///
/// An href names a resource, never a place inside one: a `#` a server left unescaped (calendar
/// names such as `addressbook#contacts@...`) is part of the name, not the start of a fragment.
fn path_of(answered: &Url, href: &str) -> Option<String> {
    let url = answered.join(&href.replace('#', "%23")).ok()?;
    (url.host_str() == answered.host_str()).then(|| canonical_path(url.path()))
}

/// A collection path always ends in a slash.
fn collection_path(path: &str) -> String {
    let path = canonical_path(path);
    if path.ends_with('/') {
        path
    } else {
        format!("{path}/")
    }
}

impl<A: Authorizer> CalDavProvider<A> {
    /// A provider for the calendar home `home`, signing requests with `auth`.
    pub fn new(
        network: Network,
        auth: A,
        home: &str,
        default_timezone: &str,
    ) -> std::result::Result<Self, ProviderError> {
        let home = Url::parse(home)
            .map_err(|_| ProviderError::Rejected("the calendar home address is invalid".into()))?;
        Ok(Self {
            transport: Transport::new(network, auth, &home)?,
            home,
            default_timezone: default_timezone.to_string(),
            download_budget: DOWNLOAD_BUDGET,
        })
    }

    /// A provider that only ever talks to `origins`, however related another host looks, and
    /// reads the server's refusals as `dialect` says.
    pub fn exact(
        network: Network,
        auth: A,
        home: &str,
        default_timezone: &str,
        origins: Vec<Origin>,
        dialect: &'static Dialect,
    ) -> std::result::Result<Self, ProviderError> {
        let home = Url::parse(home)
            .map_err(|_| ProviderError::Rejected("the calendar home address is invalid".into()))?;
        Ok(Self {
            transport: Transport::exact(network, auth, origins, dialect),
            home,
            default_timezone: default_timezone.to_string(),
            download_budget: DOWNLOAD_BUDGET,
        })
    }

    fn failure(&self, status: u16) -> ProviderError {
        self.transport.dialect().failure(status)
    }

    /// With another limit on the event text one answer about changes holds (for tests).
    #[cfg(any(test, feature = "test-support"))]
    pub fn with_download_budget(mut self, bytes: usize) -> Self {
        self.download_budget = bytes;
        self
    }

    fn url(&self, path: &str) -> std::result::Result<Url, ProviderError> {
        if !path.starts_with('/') {
            return Err(ProviderError::Rejected("invalid calendar path".into()));
        }
        self.home
            .join(path)
            .map_err(|_| ProviderError::Rejected("invalid calendar path".into()))
    }

    /// The path of `href` (absolute or relative, as a server writes it) when it names something
    /// on the host that answered; `None` when it points elsewhere.
    fn path_of(&self, answered: &Url, href: &str) -> Option<String> {
        path_of(answered, href)
    }

    async fn report(
        &self,
        url: &Url,
        depth: &str,
        body: &str,
    ) -> std::result::Result<http::Answer, ProviderError> {
        self.transport
            .send(Request::new("REPORT", url).xml(depth, body))
            .await
    }

    async fn propfind(
        &self,
        url: &Url,
        depth: &str,
        body: &str,
    ) -> std::result::Result<http::Answer, ProviderError> {
        self.transport
            .send(Request::new("PROPFIND", url).xml(depth, body))
            .await
    }

    /// Runs `sync-collection` from `token` (empty: from the beginning). Returns what changed
    /// (path and ETag), what is gone, and the token to continue from; `None` when the server
    /// doesn't offer the report.
    #[allow(clippy::type_complexity)]
    async fn sync_collection(
        &self,
        calendar: &str,
        token: &str,
    ) -> std::result::Result<Option<(Vec<(String, String)>, Vec<String>, String)>, ProviderError>
    {
        let url = self.url(calendar)?;
        let mut token = token.to_string();
        let initial = token.is_empty();
        // Later pages win: a member can change and then go within one run.
        let mut seen: HashMap<String, Option<String>> = HashMap::new();
        let mut order = Vec::new();
        for _ in 0..MAX_SYNC_PAGES {
            let answer = self
                .report(&url, "0", &xml::sync_collection(&token))
                .await?;
            let strict = self.transport.dialect().strict_sync_errors;
            match answer.status {
                207 => {}
                404 => return Err(ProviderError::NotFound),
                // A refusal the service gave no known reason for says nothing about the sync
                // position, nor that reports aren't supported: only WebDAV's own words for
                // those two do.
                403 if self.transport.dialect().forbidden_stops_pass
                    && !xml::error_names(&answer.body, DAV, "valid-sync-token")
                    && !xml::error_names(&answer.body, DAV, "supported-report") =>
                {
                    return Err(ProviderError::Forbidden);
                }
                // Where the server's words are known, only its own "that position is gone"
                // leads to listing everything again; any other refusal is tried again later.
                400..=499
                    if !initial
                        && strict
                        && answer.status != 410
                        && !xml::error_names(&answer.body, DAV, "valid-sync-token") =>
                {
                    return Err(ProviderError::ChangesRefused);
                }
                400..=499 if !initial => return Err(ProviderError::CursorInvalid),
                400 | 403 | 405 | 409 | 412 | 415 | 501 => return Ok(None),
                status => return Err(self.failure(status)),
            }
            let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
            let mut truncated = false;
            for response in &parsed.responses {
                let path = self
                    .path_of(&answer.url, &response.href)
                    .ok_or_else(|| incomplete("an entry points to another server"))?;
                if collection_path(&path) == calendar {
                    truncated |= response.status == Some(507);
                    continue;
                }
                if !path.starts_with(calendar) {
                    continue;
                }
                let state = match response.status {
                    Some(404) => None,
                    None | Some(200..=299) => Some(
                        response
                            .text(DAV, "getetag")
                            .unwrap_or_default()
                            .to_string(),
                    ),
                    Some(_) => return Err(incomplete("an entry has an unexpected status")),
                };
                if seen.insert(path.clone(), state).is_none() {
                    order.push(path);
                }
                if order.len() > MAX_ITEMS {
                    return Err(incomplete("the calendar has too many events"));
                }
            }
            let Some(next) = parsed.sync_token else {
                if initial {
                    return Ok(None);
                }
                return Err(incomplete("the answer has no sync position"));
            };
            if !truncated {
                let mut changed = Vec::new();
                let mut removed = Vec::new();
                for path in order {
                    match seen.remove(&path).flatten() {
                        Some(etag) => changed.push((path, etag)),
                        None => removed.push(path),
                    }
                }
                return Ok(Some((changed, removed, next)));
            }
            if next == token {
                return Err(incomplete(
                    "the server keeps returning the same partial answer",
                ));
            }
            token = next;
        }
        Err(incomplete("the server's answer has too many parts"))
    }

    /// Lists the calendar's members with their ETags, and its ctag.
    async fn listing(
        &self,
        calendar: &str,
    ) -> std::result::Result<(Vec<(String, String)>, Option<String>), ProviderError> {
        let url = self.url(calendar)?;
        let answer = self.propfind(&url, "1", xml::LISTING_PROPFIND).await?;
        if answer.status != 207 {
            return Err(self.failure(answer.status));
        }
        let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
        let mut members = Vec::new();
        let mut ctag = None;
        let mut has_itself = false;
        for response in &parsed.responses {
            let path = self
                .path_of(&answer.url, &response.href)
                .ok_or_else(|| incomplete("an entry points to another server"))?;
            if collection_path(&path) == calendar {
                // A server that lists only part of a large calendar says so on the calendar's
                // own entry (507, as for sync reports). Whatever else the status is, it isn't
                // "here is everything".
                if response
                    .status
                    .is_some_and(|status| !(200..300).contains(&status))
                {
                    return Err(incomplete("the listing is not complete"));
                }
                has_itself = true;
                ctag = response
                    .text(CALENDAR_SERVER, "getctag")
                    .map(str::to_string);
                continue;
            }
            if !path.starts_with(calendar)
                || response
                    .prop(DAV, "resourcetype")
                    .is_some_and(|kind| kind.has(DAV, "collection"))
            {
                continue;
            }
            if response
                .status
                .is_some_and(|status| !(200..300).contains(&status))
            {
                return Err(incomplete("an entry has an unexpected status"));
            }
            members.push((
                path,
                response
                    .text(DAV, "getetag")
                    .unwrap_or_default()
                    .to_string(),
            ));
            if members.len() > MAX_ITEMS {
                return Err(incomplete("the calendar has too many events"));
            }
        }
        // A listing always includes the calendar itself: without it this is not a listing, and
        // "no events" must not be read from it.
        if !has_itself {
            return Err(incomplete("the listing doesn't include the calendar"));
        }
        Ok((members, ctag))
    }

    async fn ctag(&self, calendar: &str) -> std::result::Result<Option<String>, ProviderError> {
        let url = self.url(calendar)?;
        let answer = self.propfind(&url, "0", xml::CTAG_PROPFIND).await?;
        if answer.status != 207 {
            return Err(self.failure(answer.status));
        }
        let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
        Ok(parsed
            .responses
            .iter()
            .find_map(|response| response.text(CALENDAR_SERVER, "getctag"))
            .map(str::to_string))
    }

    /// Reads one item with a plain `GET`. `None`: it isn't there.
    async fn get(&self, path: &str) -> std::result::Result<Option<RemoteItem>, ProviderError> {
        let url = self.url(path)?;
        let answer = match self.transport.send(Request::new("GET", &url)).await {
            // One event over the size limit is kept as an item Mosaic can't read, not as a
            // reason to stop syncing the calendar.
            Err(ProviderError::Incomplete(why)) if why == TOO_LARGE => {
                return Ok(Some(RemoteItem {
                    remote_id: path.to_string(),
                    version: "too-large".into(),
                    payload: String::new(),
                }));
            }
            other => other?,
        };
        match answer.status {
            200 => Ok(Some(RemoteItem {
                remote_id: path.to_string(),
                version: answer
                    .etag
                    .ok_or_else(|| incomplete("an event came without a version"))?,
                payload: answer.body,
            })),
            404 | 410 => Ok(None),
            status => Err(self.failure(status)),
        }
    }

    /// Downloads `paths` of one calendar. Returns the items, the paths that are gone, and
    /// whether every path was asked for: with a `budget`, downloading stops once the items hold
    /// that much text. Every path that was asked for is accounted for, or the call fails.
    async fn multiget(
        &self,
        calendar: &str,
        paths: &[String],
        budget: Option<usize>,
    ) -> std::result::Result<(Vec<RemoteItem>, Vec<String>, bool), ProviderError> {
        let url = self.url(calendar)?;
        let mut items: Vec<RemoteItem> = Vec::new();
        let mut missing = Vec::new();
        // Batches that come back too large are split until one item is asked for at a time.
        let mut pending: Vec<Vec<String>> = paths
            .chunks(MULTIGET_BATCH)
            .map(<[String]>::to_vec)
            .collect();
        pending.reverse();
        while let Some(batch) = pending.pop() {
            let held: usize = items.iter().map(|item| item.payload.len()).sum();
            if budget.is_some_and(|budget| held >= budget) {
                return Ok((items, missing, false));
            }
            let answer = match self.report(&url, "1", &xml::multiget(&batch)).await {
                Err(ProviderError::Incomplete(why)) if why == TOO_LARGE => {
                    if batch.len() == 1 {
                        match self.get(&batch[0]).await? {
                            Some(item) => items.push(item),
                            None => missing.push(batch[0].clone()),
                        }
                    } else {
                        let (first, second) = batch.split_at(batch.len() / 2);
                        pending.push(second.to_vec());
                        pending.push(first.to_vec());
                    }
                    continue;
                }
                other => other?,
            };
            if answer.status != 207 {
                return Err(self.failure(answer.status));
            }
            let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
            let mut asked: HashSet<&str> = batch.iter().map(String::as_str).collect();
            for response in &parsed.responses {
                let Some(path) = self.path_of(&answer.url, &response.href) else {
                    continue;
                };
                if !asked.remove(path.as_str()) {
                    continue;
                }
                let data = response
                    .prop(CALDAV, "calendar-data")
                    .map(|prop| &prop.text);
                match (response.status, data, response.text(DAV, "getetag")) {
                    (Some(404), _, _) => missing.push(path),
                    (None | Some(200..=299), Some(data), Some(etag)) => items.push(RemoteItem {
                        remote_id: path,
                        version: etag.to_string(),
                        payload: data.clone(),
                    }),
                    // No data and no clear "gone": ask for this one directly.
                    _ => match self.get(&path).await? {
                        Some(item) => items.push(item),
                        None => missing.push(path),
                    },
                }
            }
            // A server that leaves a path out says nothing about it: ask directly.
            for path in asked {
                match self.get(path).await? {
                    Some(item) => items.push(item),
                    None => missing.push(path.to_string()),
                }
            }
        }
        Ok((items, missing, true))
    }

    /// Where the server keeps the event with this UID. `Ok(None)` says the server was asked,
    /// answered completely, and has no such event; a query that failed, was cut short or
    /// couldn't be read to the end is an error, never "nothing found".
    async fn find_by_uid(
        &self,
        calendar: &str,
        uid: &str,
    ) -> std::result::Result<Option<String>, ProviderError> {
        let url = self.url(calendar)?;
        let answer = self.report(&url, "1", &xml::uid_query(uid)).await?;
        if answer.status != 207 {
            return Err(self.failure(answer.status));
        }
        let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
        // The server's text match finds every UID that contains this one: each candidate's own
        // text decides whether it is the event.
        let mut candidates = Vec::new();
        for response in &parsed.responses {
            let path = self
                .path_of(&answer.url, &response.href)
                .ok_or_else(|| incomplete("an entry points to another server"))?;
            let fine = response
                .status
                .is_none_or(|status| (200..300).contains(&status));
            if collection_path(&path) == calendar {
                // A server that answers with part of what matches says so on the calendar's
                // own entry (507).
                if !fine {
                    return Err(incomplete("the search for the event was cut short"));
                }
                continue;
            }
            if !path.starts_with(calendar) || response.status == Some(404) {
                continue;
            }
            if !fine {
                return Err(incomplete("an entry has an unexpected status"));
            }
            candidates.push((
                path,
                response
                    .prop(CALDAV, "calendar-data")
                    .map(|prop| prop.text.clone()),
            ));
        }
        let all = candidates.len();
        for (path, data) in candidates.into_iter().take(MAX_UID_MATCHES) {
            let data = match data {
                Some(data) => Some(data),
                None => self.get(&path).await?.map(|item| item.payload),
            };
            if data.is_some_and(|data| ics::has_uid(&data, uid)) {
                return Ok(Some(path));
            }
        }
        if all > MAX_UID_MATCHES {
            // More candidates than are looked at: the event may be among the others.
            return Err(incomplete("too many events match the search for the event"));
        }
        Ok(None)
    }
}

impl<A: Authorizer> SyncProvider for CalDavProvider<A> {
    async fn calendars(&self) -> std::result::Result<Vec<RemoteCalendar>, ProviderError> {
        let answer = self
            .propfind(&self.home, "1", xml::CALENDARS_PROPFIND)
            .await?;
        if answer.status != 207 {
            return Err(self.failure(answer.status));
        }
        let parsed = xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)?;
        // A listing of the home always has the home itself in it. An answer with nothing in it
        // is a broken answer, not an account whose calendars are all gone.
        if parsed.responses.is_empty() {
            return Err(incomplete("the list of calendars is empty"));
        }
        let mut calendars = Vec::new();
        for response in &parsed.responses {
            let is_calendar = response
                .prop(DAV, "resourcetype")
                .is_some_and(|kind| kind.has(CALDAV, "calendar"));
            let holds_events = response
                .prop(CALDAV, "supported-calendar-component-set")
                .is_none_or(|set| {
                    set.components.is_empty() || set.components.iter().any(|name| name == "VEVENT")
                });
            if !is_calendar || !holds_events {
                continue;
            }
            let Some(path) = self.path_of(&answer.url, &response.href) else {
                continue;
            };
            let path = collection_path(&path);
            // Without a privilege list the server decides at the first write.
            let read_only = response
                .prop(DAV, "current-user-privilege-set")
                .is_some_and(|set| {
                    !["write", "write-content", "all"]
                        .iter()
                        .any(|name| set.has(DAV, name))
                });
            let name = response
                .text(DAV, "displayname")
                .map(str::to_string)
                .unwrap_or_else(|| {
                    path.trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .unwrap_or("Calendar")
                        .to_string()
                });
            calendars.push(RemoteCalendar {
                remote_id: path,
                name,
                // Apple writes `#RRGGBBAA`; Mosaic keeps the colour part.
                color: response
                    .text(APPLE_ICAL, "calendar-color")
                    .filter(|color| color.starts_with('#') && color.len() >= 7)
                    .and_then(|color| color.get(..7))
                    .map(str::to_string),
                read_only,
            });
        }
        calendars.sort_by(|a, b| a.remote_id.cmp(&b.remote_id));
        calendars.dedup_by(|a, b| a.remote_id == b.remote_id);
        Ok(calendars)
    }

    async fn changes(
        &self,
        calendar: &str,
        cursor: Option<&str>,
        known: &[(String, String)],
    ) -> std::result::Result<ChangeSet, ProviderError> {
        let known: HashMap<&str, &str> = known
            .iter()
            .map(|(id, version)| (id.as_str(), version.as_str()))
            .collect();
        let differs = |(path, etag): &(String, String)| {
            etag.is_empty()
                || known
                    .get(path.as_str())
                    .is_none_or(|known| bare_etag(known) != bare_etag(etag))
        };
        // What to download of `entries`: what Mosaic doesn't hold at all first, so that an
        // answer cut off by the download budget always brings something new.
        let wanted = |entries: &[(String, String)]| {
            let (new, changed): (Vec<_>, Vec<_>) = entries
                .iter()
                .filter(|entry| differs(entry))
                .map(|(path, _)| path.clone())
                .partition(|path| !known.contains_key(path.as_str()));
            [new, changed].concat()
        };
        if let Some(token) = cursor.and_then(|cursor| cursor.strip_prefix(SYNC_CURSOR)) {
            let Some((changed, mut removed, next)) = self.sync_collection(calendar, token).await?
            else {
                return Err(ProviderError::CursorInvalid);
            };
            let paths = wanted(&changed);
            let (items, missing, complete) = self
                .multiget(calendar, &paths, Some(self.download_budget))
                .await?;
            if !complete {
                return Ok(ChangeSet::Partial { changed: items });
            }
            removed.extend(missing);
            return Ok(ChangeSet::Delta {
                changed: items,
                removed,
                cursor: Some(format!("{SYNC_CURSOR}{next}")),
            });
        }
        let (mut present, next) = match cursor.and_then(|cursor| cursor.strip_prefix(CTAG_CURSOR)) {
            Some(ctag) => {
                if !ctag.is_empty() && self.ctag(calendar).await?.as_deref() == Some(ctag) {
                    return Ok(ChangeSet::Delta {
                        changed: Vec::new(),
                        removed: Vec::new(),
                        cursor: cursor.map(str::to_string),
                    });
                }
                let (members, ctag) = self.listing(calendar).await?;
                (members, ctag.map(|ctag| format!("{CTAG_CURSOR}{ctag}")))
            }
            None => match self.sync_collection(calendar, "").await? {
                Some((members, _, token)) => (members, Some(format!("{SYNC_CURSOR}{token}"))),
                None => {
                    let (members, ctag) = self.listing(calendar).await?;
                    (members, ctag.map(|ctag| format!("{CTAG_CURSOR}{ctag}")))
                }
            },
        };
        let paths = wanted(&present);
        let (items, missing, complete) = self
            .multiget(calendar, &paths, Some(self.download_budget))
            .await?;
        if !complete {
            return Ok(ChangeSet::Partial { changed: items });
        }
        // Gone between the listing and the download.
        present.retain(|(path, _)| !missing.contains(path));
        for item in &items {
            if let Some(entry) = present.iter_mut().find(|(path, _)| *path == item.remote_id) {
                entry.1 = item.version.clone();
            }
        }
        Ok(ChangeSet::Full {
            present,
            changed: items,
            cursor: next,
        })
    }

    async fn fetch(
        &self,
        calendar: &str,
        remote_id: &str,
    ) -> std::result::Result<Option<RemoteItem>, ProviderError> {
        let (mut items, _, _) = self
            .multiget(calendar, &[remote_id.to_string()], None)
            .await?;
        Ok(items.pop())
    }

    async fn create(
        &self,
        calendar: &str,
        uid: &str,
        payload: &str,
    ) -> std::result::Result<String, ProviderError> {
        let path = format!("{calendar}{}", canonical_path(&resource_name(uid)));
        let url = self.url(&path)?;
        let mut request = Request::new("PUT", &url);
        request.if_none_match = true;
        request.body = Some((payload, "text/calendar; charset=utf-8"));
        let answer = self.transport.send(request).await?;
        match answer.status {
            200 | 201 | 204 => {
                // The server may keep the event somewhere else than where it was put.
                if let Some(moved) = answer
                    .location
                    .as_deref()
                    .and_then(|location| self.path_of(&answer.url, location))
                    .filter(|moved| moved.starts_with(calendar))
                {
                    return Ok(moved);
                }
                if self.get(&path).await?.is_some() {
                    return Ok(path);
                }
                self.find_by_uid(calendar, uid)
                    .await?
                    .ok_or_else(|| incomplete("the server accepted the event but doesn't list it"))
            }
            403 | 409 | 412 => {
                let dialect = self.transport.dialect();
                let collision = xml::error_names(&answer.body, CALDAV, "no-uid-conflict");
                let other = xml::error_href(&answer.body, CALDAV, "no-uid-conflict")
                    .and_then(|href| self.path_of(&answer.url, &href));
                match (answer.status, other) {
                    (_, Some(other)) => Err(ProviderError::Conflict {
                        remote_id: Some(other),
                    }),
                    (412, None) => Err(ProviderError::Conflict {
                        remote_id: Some(path),
                    }),
                    // At a service where a 403 says nothing about this one event, it is not
                    // read as "the event is already there" unless the server says so.
                    (403, None) if dialect.forbidden_stops_pass && !collision => {
                        Err(ProviderError::Forbidden)
                    }
                    // Refused without saying why: a server that allows a UID once per calendar
                    // does this when it already has the event under another name. Then that
                    // one decides, as for any event the server already has.
                    (status, None) => match self.find_by_uid(calendar, uid).await? {
                        Some(other) => Err(ProviderError::Conflict {
                            remote_id: Some(other),
                        }),
                        // Refused, and the server has no such event to show: it would be
                        // refused again at every pass (an identity the server remembers from
                        // an event in its own trash, say).
                        None if dialect.give_up_refused_creates => {
                            Err(ProviderError::CreateRefused)
                        }
                        None => Err(self.failure(status)),
                    },
                }
            }
            status => Err(self.failure(status)),
        }
    }

    async fn update(
        &self,
        _calendar: &str,
        remote_id: &str,
        version: &str,
        payload: &str,
    ) -> std::result::Result<(), ProviderError> {
        let url = self.url(remote_id)?;
        let mut request = Request::new("PUT", &url);
        request.if_match = Some(version);
        request.body = Some((payload, "text/calendar; charset=utf-8"));
        let answer = self.transport.send(request).await?;
        match answer.status {
            200 | 201 | 204 => Ok(()),
            status => Err(self.failure(status)),
        }
    }

    async fn delete(
        &self,
        _calendar: &str,
        remote_id: &str,
        version: &str,
    ) -> std::result::Result<(), ProviderError> {
        let url = self.url(remote_id)?;
        let mut request = Request::new("DELETE", &url);
        request.if_match = Some(version);
        let answer = self.transport.send(request).await?;
        match answer.status {
            200 | 202 | 204 => Ok(()),
            status => Err(self.failure(status)),
        }
    }

    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
        ics::decode(payload, context)
    }

    fn calendar_addresses(&self, calendar: &str) -> Vec<String> {
        let Some(rule) = &self.transport.dialect().calendar_address else {
            return Vec::new();
        };
        let address = calendar
            .strip_prefix(rule.before)
            .and_then(|rest| rest.strip_suffix(rule.after))
            .map(percent_decoded)
            .map(|address| ics::address(&address))
            .filter(|address| {
                rule.domains
                    .iter()
                    .any(|domain| address.ends_with(&format!("@{domain}")))
            });
        address.into_iter().collect()
    }

    fn encode(&self, request: &EncodeRequest<'_>) -> std::result::Result<String, ProviderError> {
        ics::encode(request, &self.default_timezone).map_err(ProviderError::Rejected)
    }
}

/// What connecting a CalDAV account needs.
#[derive(Clone)]
pub struct ConnectRequest {
    /// What the account is called in Mosaic.
    pub name: String,
    /// A server address (`https://caldav.icloud.com`), a host, or an e-mail address whose
    /// domain announces its calendar server.
    pub server: String,
    pub username: String,
    pub password: String,
    /// The zone floating and all-day times are read in (the computer's).
    pub default_timezone: String,
}

impl std::fmt::Debug for ConnectRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConnectRequest")
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// What discovery found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Discovered {
    pub home: String,
    pub own_addresses: Vec<String>,
    /// The path of the principal the calendars belong to: who is signed in, in the server's
    /// own words.
    pub principal: String,
    /// The server named the principal itself (`current-user-principal`); `false`: it was taken
    /// from what the person entered.
    pub principal_reported: bool,
}

/// A path with its percent-escapes read.
fn percent_decoded(path: &str) -> String {
    let raw = path.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len());
    let mut index = 0;
    while index < raw.len() {
        match path
            .get(index + 1..index + 3)
            .filter(|_| raw[index] == b'%')
            .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            Some(byte) => {
                bytes.push(byte);
                index += 3;
            }
            None => {
                bytes.push(raw[index]);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// The addresses to try for what the person entered, and whether it was only a domain.
pub(super) fn candidates(
    server: &str,
    local: bool,
) -> std::result::Result<(Vec<Url>, Url), ProviderError> {
    let invalid = || ProviderError::Rejected("enter the calendar server's address".into());
    let entered = server.trim();
    if entered.is_empty() {
        return Err(invalid());
    }
    let has_scheme = entered.contains("://");
    let address = match (has_scheme, entered.rsplit_once('@')) {
        (true, _) => entered.to_string(),
        // An e-mail address: its domain says where the calendars are.
        (false, Some((_, domain))) if !domain.contains('/') => format!("https://{domain}"),
        (false, _) => format!("https://{entered}"),
    };
    let url = Url::parse(&address).map_err(|_| invalid())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(ProviderError::Rejected(
            "a server address must not contain a user name or password".into(),
        ));
    }
    if url.scheme() != "https" && !(local && url.scheme() == "http") {
        return Err(ProviderError::Rejected(
            "calendar servers are only reached over HTTPS".into(),
        ));
    }
    if url.host_str().is_none() {
        return Err(invalid());
    }
    let well_known = url.join("/.well-known/caldav").map_err(|_| invalid())?;
    let bare = matches!(url.path(), "" | "/");
    Ok((
        if bare {
            vec![well_known, url.clone()]
        } else {
            vec![url.clone(), well_known]
        },
        url,
    ))
}

/// Finds an account's calendar home (RFC 6764 without the DNS part): from the address entered or
/// its `/.well-known/caldav`, to the signed-in principal, to that principal's calendar home.
///
/// The password is only sent to an address that asked for it: each candidate is first tried
/// without credentials, and only one that answers 401 (or with WebDAV) gets a signed request.
async fn discover<A: Authorizer + Clone>(
    network: &Network,
    auth: &A,
    server: &str,
    local: bool,
) -> std::result::Result<Discovered, ProviderError> {
    let (candidates, entered) = candidates(server, local)?;
    let transport = Transport::new(network.clone(), auth.clone(), &entered)?;
    let not_found = || {
        ProviderError::Rejected(
            "no calendar server answered at this address; enter the server's CalDAV address".into(),
        )
    };
    let mut start = None;
    let mut refusal = None;
    for candidate in &candidates {
        let mut probe = Request::new("PROPFIND", candidate).xml("0", xml::PRINCIPAL_PROPFIND);
        probe.authenticated = false;
        match transport.send(probe).await {
            Ok(answer) if matches!(answer.status, 401 | 207) => {
                start = Some(answer.url);
                break;
            }
            Ok(_) => {}
            Err(error @ (ProviderError::Busy { .. } | ProviderError::Unavailable(_))) => {
                return Err(error);
            }
            Err(error) => refusal = Some(error),
        }
    }
    let Some(start) = start else {
        return Err(refusal.unwrap_or_else(not_found));
    };
    from_start(&transport, &start, None).await
}

/// From an address that answers WebDAV to the signed-in principal and its calendar home.
/// `fallback` is the principal to use when the server doesn't name one at `start`.
async fn from_start<A: Authorizer>(
    transport: &Transport<A>,
    start: &Url,
    fallback: Option<&Url>,
) -> std::result::Result<Discovered, ProviderError> {
    let failure = |status| transport.dialect().failure(status);
    let multistatus = |answer: &http::Answer| {
        if answer.status == 207 {
            xml::multistatus(&answer.body).map_err(ProviderError::Incomplete)
        } else {
            Err(failure(answer.status))
        }
    };
    let join = |answered: &Url, href: &str| {
        answered
            .join(&href.replace('#', "%23"))
            .map_err(|_| incomplete("the server named an invalid address"))
    };
    let answer = transport
        .send(Request::new("PROPFIND", start).xml("0", xml::PRINCIPAL_PROPFIND))
        .await?;
    let reported = match (answer.status, fallback) {
        // With somewhere else to look, a server that doesn't answer here is not an error yet.
        (400..=499, Some(_)) => None,
        _ => multistatus(&answer)?
            .responses
            .iter()
            .find_map(|response| response.prop(DAV, "current-user-principal"))
            .and_then(|prop| prop.hrefs.first().cloned()),
    };
    // A server without that property: the address itself may be the principal, or the home.
    let principal = match (&reported, fallback) {
        (Some(href), _) => join(&answer.url, href)?,
        (None, Some(fallback)) => fallback.clone(),
        (None, None) => answer.url.clone(),
    };
    let answer = transport
        .send(Request::new("PROPFIND", &principal).xml("0", xml::HOME_PROPFIND))
        .await?;
    let parsed = multistatus(&answer)?;
    let home = parsed
        .responses
        .iter()
        .find_map(|response| response.prop(CALDAV, "calendar-home-set"))
        .and_then(|prop| prop.hrefs.first().cloned());
    let home = match home {
        Some(href) => join(&answer.url, &href)?,
        None => answer.url.clone(),
    };
    let own_addresses = parsed
        .responses
        .iter()
        .filter_map(|response| response.prop(CALDAV, "calendar-user-address-set"))
        .flat_map(|prop| prop.hrefs.iter())
        .map(|href| ics::address(href))
        .filter(|address| !address.is_empty())
        .take(MAX_OWN_ADDRESSES)
        .collect();
    let mut home = home;
    if !home.path().ends_with('/') {
        let path = format!("{}/", home.path());
        home.set_path(&path);
    }
    // The home is where every later request goes: it has to pass the same checks now.
    let answer = transport
        .send(Request::new("PROPFIND", &home).xml("0", xml::CTAG_PROPFIND))
        .await?;
    if answer.status != 207 {
        return Err(ProviderError::Rejected(
            "no calendar server answered at this address; enter the server's CalDAV address".into(),
        ));
    }
    Ok(Discovered {
        home: answer.url.to_string(),
        own_addresses,
        principal: canonical_path(principal.path()),
        principal_reported: reported.is_some(),
    })
}

/// Finds the signed-in principal and its calendar home at a service whose addresses are fixed:
/// from `root`, or from the principal `fallback` when the root doesn't name one. Every request
/// goes to one of `origins` or nowhere.
pub(super) async fn discover_exact<A: Authorizer>(
    network: Network,
    auth: A,
    origins: Vec<Origin>,
    dialect: &'static Dialect,
    root: &str,
    fallback: &str,
) -> std::result::Result<Discovered, ProviderError> {
    let invalid = || ProviderError::Rejected("the calendar service's address is invalid".into());
    let root = Url::parse(root).map_err(|_| invalid())?;
    let fallback = Url::parse(fallback).map_err(|_| invalid())?;
    let transport = Transport::exact(network, auth, origins, dialect);
    from_start(&transport, &root, Some(&fallback)).await
}

fn refused(error: ProviderError) -> Error {
    Error::Invalid(error.to_string())
}

/// Connects a CalDAV account: finds its calendars, stores the account in the planner and the
/// password in the Keychain. Nothing is imported yet: the calendars start switched off.
pub async fn connect(
    planner: &PlannerService,
    secrets: &impl SecretStore,
    network: Network,
    request: ConnectRequest,
) -> Result<(SyncAccount, Vec<SyncCalendar>)> {
    let username = request.username.trim().to_string();
    if username.is_empty() || request.password.is_empty() {
        return Err(Error::Invalid(
            "a calendar account needs a user name and a password".into(),
        ));
    }
    // Asked before anything is sent: a copy of a vault doesn't get a second set of accounts.
    if !planner.sync_in_home_vault()? {
        return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
    }
    let timezone = if request.default_timezone.parse::<chrono_tz::Tz>().is_ok() {
        request.default_timezone.clone()
    } else {
        "UTC".to_string()
    };
    let auth = BasicAuth::new(&username, &request.password);
    let found = discover(
        &network,
        &auth,
        &request.server,
        network.allows_plain_http(),
    )
    .await
    .map_err(refused)?;
    let mut own_addresses = found.own_addresses;
    if username.contains('@') {
        own_addresses.push(ics::address(&username));
    }
    own_addresses.sort();
    own_addresses.dedup();
    let config = CalDavConfig {
        server: request.server.trim().to_string(),
        username,
        home: found.home,
        default_timezone: timezone,
        own_addresses,
    };
    let provider = CalDavProvider::new(network, auth, &config.home, &config.default_timezone)
        .map_err(refused)?;
    let account = planner.sync_add_account(NewSyncAccount {
        provider: PROVIDER.into(),
        name: request.name,
        config: serde_json::to_value(&config).map_err(|error| Error::Invalid(error.to_string()))?,
    })?;
    let stored = secrets
        .set(&secret_id(&account.id), &request.password)
        .and(Ok(()));
    let calendars = match stored {
        Ok(()) => {
            SyncEngine::new(planner, &provider)
                .refresh_calendars(&account.id)
                .await
        }
        Err(error) => Err(error),
    };
    match calendars {
        Ok(calendars) => Ok((account, calendars)),
        Err(error) => {
            // Half an account is worse than none.
            let _ = super::engine::remove_account(planner, secrets, &account.id, false);
            Err(error)
        }
    }
}

/// The provider for a stored CalDAV account, with its password from the Keychain.
pub fn provider(
    account: &SyncAccount,
    secrets: &impl SecretStore,
    network: Network,
) -> Result<CalDavProvider<BasicAuth>> {
    let config = CalDavConfig::of(account)?;
    let password = match secrets.find(&secret_id(&account.id)) {
        Ok(Some(password)) => password,
        Ok(None) => return Err(Error::Invalid(PASSWORD_MISSING.into())),
        Err(_) => return Err(Error::Invalid(ProviderError::Keychain.to_string())),
    };
    CalDavProvider::new(
        network,
        BasicAuth::new(config.username, password),
        &config.home,
        &config.default_timezone,
    )
    .map_err(refused)
}

/// [`provider`] for a pass, or what stands in for it when the password couldn't be had from
/// the Keychain ([`NoSecret`]): the engine then ends the pass with nothing asked of the server.
/// Only a password the Keychain confirms is missing (the vault came to another Mac, or the
/// entry was removed) makes the account wait for credentials, with [`PASSWORD_MISSING`];
/// [`update_password`] brings it back with its calendars and events as they are. A Keychain
/// that couldn't be read fails the pass and changes nothing else. Reads only: what a pass
/// records is up to the engine, so a dry run or a vault copy records nothing.
pub fn open(
    account: &SyncAccount,
    secrets: &impl SecretStore,
    network: Network,
) -> Result<std::result::Result<CalDavProvider<BasicAuth>, NoSecret>> {
    if let Err(without) = engine::secret_there(secrets, &secret_id(&account.id), PASSWORD_MISSING) {
        return Ok(Err(without));
    }
    provider(account, secrets, network).map(Ok)
}

/// Saves a new password for an account after checking that the server accepts it, and lets the
/// account sync again.
pub async fn update_password(
    planner: &PlannerService,
    secrets: &impl SecretStore,
    network: Network,
    account_id: &str,
    password: &str,
) -> Result<SyncAccount> {
    let account = planner.store()?.sync_account(account_id)?;
    if !planner.sync_in_home_vault()? {
        return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
    }
    let config = CalDavConfig::of(&account)?;
    let provider = CalDavProvider::new(
        network,
        BasicAuth::new(config.username, password),
        &config.home,
        &config.default_timezone,
    )
    .map_err(refused)?;
    provider.calendars().await.map_err(refused)?;
    secrets.set(&secret_id(account_id), password)?;
    planner.sync_set_account_status(account_id, SyncAccountStatus::Active, None)
}
