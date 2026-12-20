//! Test doubles for calendar sync: a CalDAV server that runs inside the test process and speaks
//! real HTTP on a loopback port, so the real client code is what talks to it. Only in test builds
//! and with the `test-support` feature.
//!
//! The server keeps calendars with ETags, sync tokens and privileges, records every request, and
//! has switches for the ways real servers differ or fail ([`Quirks`], [`Fault`]).

pub use crate::calendar_subscriptions::testing::MemorySecrets;

use super::caldav::Network;
use std::collections::{BTreeMap, VecDeque};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

const DAV: &str = "DAV:";
const CALDAV: &str = "urn:ietf:params:xml:ns:caldav";

/// The host names that resolve to the fake server in [`FakeCalDav::network`].
pub const HOST: &str = "caldav.example.test";
/// A second host of the same site (as iCloud's `pNN-caldav` hosts are).
pub const PARTITION_HOST: &str = "p42-caldav.example.test";
/// A host of another site.
pub const OTHER_SITE_HOST: &str = "dav.elsewhere.test";

/// What a `PUT` answers about the new version.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PutEtag {
    #[default]
    Strong,
    Weak,
    Absent,
}

/// Ways the fake server differs from the textbook, as real servers do.
#[derive(Debug, Clone, Default)]
pub struct Quirks {
    /// `sync-collection` reports are refused: only ctag and ETags tell what changed.
    pub no_sync_collection: bool,
    pub put_etag: PutEtag,
    /// A new event is stored under a name the server picks, not the one it was sent to.
    pub rename_on_create: bool,
    /// ...and the answer says where (`Location`).
    pub announce_rename: bool,
    /// Multistatus answers name resources with absolute URLs instead of paths.
    pub absolute_hrefs: bool,
    /// `sync-collection` answers at most this many members at a time (status 507 for the rest).
    pub sync_page: Option<usize>,
    /// `calendar-multiget` says nothing about members that are gone instead of 404.
    pub multiget_omits_missing: bool,
    /// The principal's calendar home is announced on this host (an absolute URL).
    pub home_host: Option<String>,
    /// Where `/.well-known/caldav` redirects to; `None`: `/dav/` on the same host.
    pub well_known: Option<String>,
    /// Paths are written with a raw `@` in some answers and `%40` in others.
    pub mixed_encoding: bool,
    /// A listing (`PROPFIND` with `Depth: 1`) names at most this many members and marks the
    /// calendar itself with status 507 when there are more.
    pub listing_limit: Option<usize>,
    /// Every ETag is a weak one (`W/"..."`), which no `If-Match` ever matches.
    pub weak_etags: bool,
    /// A new event whose UID another item of the calendar has is refused (409), without saying
    /// which item that is.
    pub unique_uids: bool,
    /// Every `sync-collection` report that names a sync position is refused with 400.
    pub refuse_tokens: bool,
    /// A `sync-collection` answer that is cut into parts ([`Quirks::sync_page`]) gives back the
    /// position it was asked with, so the next part never comes.
    pub stuck_page: bool,
    /// Listings and sync reports mark every ETag as weak (`W/"..."`), while downloads show it
    /// plain and `If-Match` takes the plain one.
    pub weak_listing_etags: bool,
    /// Every answer shows every event under a version no answer showed before.
    pub restless_etags: bool,
}

/// One answer that goes wrong, used once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fault {
    /// This status, with a `Retry-After` header if given.
    Status(u16, Option<String>),
    /// The request is carried out, then the connection closes in the middle of the answer (or
    /// before it, when the answer has no body).
    Drop,
    /// A complete HTTP answer whose XML stops half way.
    CutXml,
    /// A well-formed multistatus with nothing in it.
    EmptyMultistatus,
}

#[derive(Debug, Clone)]
pub struct Recorded {
    pub method: String,
    pub path: String,
    pub host: String,
    /// Header names in lower case.
    pub headers: Vec<(String, String)>,
    pub body: String,
}

impl Recorded {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

#[derive(Debug, Clone)]
struct Resource {
    etag: String,
    body: String,
    /// The calendar revision of its last change.
    revision: u64,
}

/// One calendar of the fake server.
#[derive(Debug, Clone, Default)]
pub struct FakeCalendar {
    pub name: String,
    pub color: Option<String>,
    /// The component types it holds (`VEVENT`, `VTODO`).
    pub components: Vec<String>,
    /// The signed-in user may not write to it.
    pub read_only: bool,
    /// Answers listings as if it had no events, while keeping them.
    pub pretend_empty: bool,
    resources: BTreeMap<String, Resource>,
    /// Names removed, with the revision of the removal.
    removed: BTreeMap<String, u64>,
    revision: u64,
    /// Sync tokens below this are no longer valid.
    oldest_token: u64,
}

/// The fake server's data, for a test's own changes ("someone edited it on their phone").
#[derive(Debug, Default)]
pub struct Data {
    calendars: BTreeMap<String, FakeCalendar>,
    next_etag: u64,
}

impl Data {
    fn calendar(&mut self, slug: &str) -> &mut FakeCalendar {
        self.calendars
            .get_mut(slug)
            .unwrap_or_else(|| panic!("the fake server has no calendar {slug}"))
    }

    /// Stores an event as another client would. Returns its new ETag.
    pub fn put(&mut self, slug: &str, name: &str, body: &str) -> String {
        self.next_etag += 1;
        let etag = format!("\"e{}\"", self.next_etag);
        let calendar = self.calendar(slug);
        calendar.revision += 1;
        calendar.removed.remove(name);
        calendar.resources.insert(
            name.to_string(),
            Resource {
                etag: etag.clone(),
                body: body.to_string(),
                revision: calendar.revision,
            },
        );
        etag
    }

    /// Deletes an event as another client would.
    pub fn remove(&mut self, slug: &str, name: &str) -> bool {
        let calendar = self.calendar(slug);
        if calendar.resources.remove(name).is_none() {
            return false;
        }
        calendar.revision += 1;
        calendar.removed.insert(name.to_string(), calendar.revision);
        true
    }

    pub fn get(&self, slug: &str, name: &str) -> Option<String> {
        self.calendars
            .get(slug)?
            .resources
            .get(name)
            .map(|resource| resource.body.clone())
    }

    pub fn etag(&self, slug: &str, name: &str) -> Option<String> {
        self.calendars
            .get(slug)?
            .resources
            .get(name)
            .map(|resource| resource.etag.clone())
    }

    /// The names of a calendar's events, sorted.
    pub fn names(&self, slug: &str) -> Vec<String> {
        self.calendars
            .get(slug)
            .map(|calendar| calendar.resources.keys().cloned().collect())
            .unwrap_or_default()
    }

    /// Every event of a calendar: name and text.
    pub fn events(&self, slug: &str) -> Vec<(String, String)> {
        self.calendars
            .get(slug)
            .map(|calendar| {
                calendar
                    .resources
                    .iter()
                    .map(|(name, resource)| (name.clone(), resource.body.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }
}

type Hook = Box<dyn FnMut(&Recorded, &mut Data) + Send>;

struct State {
    username: String,
    password: String,
    data: Data,
    quirks: Quirks,
    faults: VecDeque<(Option<String>, Fault)>,
    /// A fault for the request that arrives after this many others.
    countdown: Option<(usize, Fault)>,
    requests: Vec<Recorded>,
    before: Option<Hook>,
    port: u16,
}

/// A CalDAV server on a loopback port. Stops when dropped.
pub struct FakeCalDav {
    address: SocketAddr,
    state: Arc<Mutex<State>>,
    stop: Arc<AtomicBool>,
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Reply {
    fn new(status: u16) -> Self {
        Self {
            status,
            headers: Vec::new(),
            body: String::new(),
        }
    }

    fn xml(status: u16, body: String) -> Self {
        Self {
            status,
            headers: vec![(
                "Content-Type".into(),
                "application/xml; charset=utf-8".into(),
            )],
            body,
        }
    }

    fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

fn base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::new();
    for chunk in input.chunks(3) {
        let bytes = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let value = u32::from(bytes[0]) << 16 | u32::from(bytes[1]) << 8 | u32::from(bytes[2]);
        for index in 0..4 {
            if index <= chunk.len() {
                output.push(TABLE[(value >> (18 - 6 * index) & 63) as usize] as char);
            } else {
                output.push('=');
            }
        }
    }
    output
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The path of the member `name` of `collection`: a slash in a name is written `%2F`.
fn member(collection: &str, name: &str) -> String {
    format!("{collection}{}", name.replace('/', "%2F"))
}

/// A request path decoded, except for the slashes that came percent-encoded.
fn decode_path(path: &str) -> String {
    const KEPT: &str = "\u{0}slash\u{0}";
    percent_decode(&path.replace("%2F", KEPT).replace("%2f", KEPT)).replace(KEPT, "%2F")
}

fn percent_decode(path: &str) -> String {
    let raw = path.as_bytes();
    let mut bytes = Vec::new();
    let mut index = 0;
    while index < raw.len() {
        if raw[index] == b'%'
            && let Some(hex) = path.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            bytes.push(byte);
            index += 3;
        } else {
            bytes.push(raw[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

const HOME: &str = "/dav/calendars/user@example.test/";
const PRINCIPAL: &str = "/dav/principals/user@example.test/";

impl State {
    fn href(&self, path: &str, host: &str) -> String {
        let path = if self.quirks.mixed_encoding {
            path.to_string()
        } else {
            path.replace('@', "%40")
        };
        if self.quirks.absolute_hrefs {
            format!("http://{host}{path}")
        } else {
            path
        }
    }

    fn token(revision: u64) -> String {
        format!("http://fake.test/sync/{revision}")
    }

    fn multistatus(&self, responses: &[String], token: Option<u64>) -> Reply {
        let token = token
            .map(|revision| format!("<d:sync-token>{}</d:sync-token>", Self::token(revision)))
            .unwrap_or_default();
        Reply::xml(
            207,
            format!(
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<d:multistatus xmlns:d=\"DAV:\" xmlns:cal=\"{CALDAV}\" xmlns:cs=\"http://calendarserver.org/ns/\" xmlns:ic=\"http://apple.com/ns/ical/\">{}{token}</d:multistatus>",
                responses.concat()
            ),
        )
    }

    fn propstat(href: &str, props: &str) -> String {
        format!(
            "<d:response><d:href>{href}</d:href><d:propstat><d:prop>{props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
        )
    }

    fn gone(href: &str) -> String {
        format!(
            "<d:response><d:href>{href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>"
        )
    }

    fn collection_props(calendar: &FakeCalendar) -> String {
        let components: String = calendar
            .components
            .iter()
            .map(|name| format!("<cal:comp name=\"{name}\"/>"))
            .collect();
        let privileges = if calendar.read_only {
            "<d:privilege><d:read/></d:privilege>"
        } else {
            "<d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege><d:privilege><d:write-content/></d:privilege>"
        };
        format!(
            "<d:resourcetype><d:collection/><cal:calendar/></d:resourcetype><d:displayname>{}</d:displayname>{}<cal:supported-calendar-component-set>{components}</cal:supported-calendar-component-set><d:current-user-privilege-set>{privileges}</d:current-user-privilege-set><cs:getctag>{}</cs:getctag>",
            escape(&calendar.name),
            calendar
                .color
                .as_ref()
                .map(|color| format!("<ic:calendar-color>{color}</ic:calendar-color>"))
                .unwrap_or_default(),
            calendar.revision
        )
    }

    /// The ETag as answers show it.
    fn shown(&self, etag: &str) -> String {
        let etag = if self.quirks.restless_etags {
            format!("\"{}-{}\"", etag.trim_matches('"'), self.requests.len())
        } else {
            etag.to_string()
        };
        if self.quirks.weak_etags {
            format!("W/{etag}")
        } else {
            etag
        }
    }

    /// The ETag as a listing or a sync report shows it.
    fn listed(&self, etag: &str) -> String {
        let shown = self.shown(etag);
        if self.quirks.weak_listing_etags && !shown.starts_with("W/") {
            format!("W/{shown}")
        } else {
            shown
        }
    }

    fn handle(&mut self, request: &Recorded) -> Reply {
        let path = decode_path(&request.path);
        if path == "/.well-known/caldav" {
            let target = self
                .quirks
                .well_known
                .clone()
                .unwrap_or_else(|| "/dav/".into());
            return Reply::new(301).header("Location", &target);
        }
        if !path.starts_with("/dav/") {
            return Reply::new(404);
        }
        let expected = format!(
            "Basic {}",
            base64(format!("{}:{}", self.username, self.password).as_bytes())
        );
        if request.header("authorization") != Some(expected.as_str()) {
            return Reply::new(401).header("WWW-Authenticate", "Basic realm=\"fake\"");
        }
        let host = request.host.clone();
        let method = request.method.as_str();
        if path == "/dav/" {
            return match method {
                "PROPFIND" => self.multistatus(
                    &[Self::propstat(
                        &self.href("/dav/", &host),
                        &format!(
                            "<d:current-user-principal><d:href>{}</d:href></d:current-user-principal>",
                            self.href(PRINCIPAL, &host)
                        ),
                    )],
                    None,
                ),
                _ => Reply::new(405),
            };
        }
        if path == PRINCIPAL {
            let home = match &self.quirks.home_host {
                Some(other) => format!("http://{other}:{}{HOME}", self.port),
                None => self.href(HOME, &host),
            };
            return self.multistatus(
                &[Self::propstat(
                    &self.href(PRINCIPAL, &host),
                    &format!(
                        "<cal:calendar-home-set><d:href>{home}</d:href></cal:calendar-home-set><cal:calendar-user-address-set><d:href>mailto:{}</d:href><d:href>/dav/principals/user/</d:href></cal:calendar-user-address-set>",
                        self.username
                    ),
                )],
                None,
            );
        }
        let Some(rest) = path.strip_prefix(HOME) else {
            return Reply::new(404);
        };
        if rest.is_empty() {
            if method != "PROPFIND" {
                return Reply::new(405);
            }
            let mut responses = vec![Self::propstat(
                &self.href(HOME, &host),
                "<d:resourcetype><d:collection/></d:resourcetype>",
            )];
            if request.header("depth") == Some("1") {
                for (slug, calendar) in &self.data.calendars {
                    responses.push(Self::propstat(
                        &self.href(&format!("{HOME}{slug}/"), &host),
                        &Self::collection_props(calendar),
                    ));
                }
            }
            return self.multistatus(&responses, None);
        }
        let (slug, name) = rest.split_once('/').unwrap_or((rest, ""));
        if name.contains('/') {
            // Calendars have no folders: a member's name has its slashes encoded.
            return Reply::new(404);
        }
        let name = name.replace("%2F", "/");
        let name = name.as_str();
        let slug = slug.to_string();
        if !self.data.calendars.contains_key(&slug) {
            return Reply::new(404);
        }
        let collection = format!("{HOME}{slug}/");
        if name.is_empty() {
            return match method {
                "PROPFIND" => self.propfind_collection(&slug, &collection, request, &host),
                "REPORT" => self.report(&slug, &collection, request, &host),
                _ => Reply::new(405),
            };
        }
        let read_only = self.data.calendars[&slug].read_only;
        match method {
            "GET" => match self.data.calendars[&slug].resources.get(name) {
                Some(resource) => Reply {
                    status: 200,
                    headers: vec![
                        ("Content-Type".into(), "text/calendar; charset=utf-8".into()),
                        ("ETag".into(), self.shown(&resource.etag)),
                    ],
                    body: resource.body.clone(),
                },
                None => Reply::new(404),
            },
            "PUT" if read_only => Reply::new(403),
            "PUT" => {
                let existing = self.data.calendars[&slug].resources.get(name).cloned();
                if request.header("if-none-match") == Some("*") && existing.is_some() {
                    return Reply::new(412);
                }
                if let Some(expected) = request.header("if-match") {
                    match &existing {
                        Some(resource) if resource.etag == expected && !self.quirks.weak_etags => {}
                        Some(_) => return Reply::new(412),
                        None => return Reply::new(412),
                    }
                }
                let uid_of = |body: &str| {
                    body.lines()
                        .find_map(|line| line.trim_end().strip_prefix("UID:").map(str::to_string))
                };
                if existing.is_none()
                    && self.quirks.unique_uids
                    && let Some(uid) = uid_of(&request.body)
                    && self.data.calendars[&slug]
                        .resources
                        .values()
                        .any(|resource| uid_of(&resource.body).as_deref() == Some(uid.as_str()))
                {
                    return Reply::xml(
                        409,
                        "<d:error xmlns:d=\"DAV:\" xmlns:cal=\"urn:ietf:params:xml:ns:caldav\"><cal:no-uid-conflict/></d:error>".into(),
                    );
                }
                let mut stored_as = name.to_string();
                if existing.is_none() && self.quirks.rename_on_create {
                    stored_as = format!("server-{}.ics", self.data.next_etag + 1);
                }
                let etag = self.data.put(&slug, &stored_as, &request.body);
                let mut reply = Reply::new(if existing.is_some() { 204 } else { 201 });
                match self.quirks.put_etag {
                    PutEtag::Strong => reply = reply.header("ETag", &etag),
                    PutEtag::Weak => reply = reply.header("ETag", &format!("W/{etag}")),
                    PutEtag::Absent => {}
                }
                if stored_as != name && self.quirks.announce_rename {
                    reply = reply.header("Location", &format!("{collection}{stored_as}"));
                }
                reply
            }
            "DELETE" if read_only => Reply::new(403),
            "DELETE" => {
                let Some(existing) = self.data.calendars[&slug].resources.get(name) else {
                    return Reply::new(404);
                };
                if request
                    .header("if-match")
                    .is_some_and(|expected| expected != existing.etag || self.quirks.weak_etags)
                {
                    return Reply::new(412);
                }
                self.data.remove(&slug, name);
                Reply::new(204)
            }
            _ => Reply::new(405),
        }
    }

    fn propfind_collection(
        &self,
        slug: &str,
        collection: &str,
        request: &Recorded,
        host: &str,
    ) -> Reply {
        let calendar = &self.data.calendars[slug];
        let listing = request.header("depth") == Some("1") && !calendar.pretend_empty;
        let limit = self
            .quirks
            .listing_limit
            .filter(|limit| listing && calendar.resources.len() > *limit);
        let mut responses = vec![match limit {
            Some(_) => format!(
                "<d:response><d:href>{}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>",
                self.href(collection, host)
            ),
            None => Self::propstat(
                &self.href(collection, host),
                &Self::collection_props(calendar),
            ),
        }];
        if listing {
            for (name, resource) in calendar.resources.iter().take(limit.unwrap_or(usize::MAX)) {
                responses.push(Self::propstat(
                    &self.href(&member(collection, name), host),
                    &format!(
                        "<d:resourcetype/><d:getetag>{}</d:getetag>",
                        escape(&self.listed(&resource.etag))
                    ),
                ));
            }
        }
        self.multistatus(&responses, None)
    }

    fn report(&self, slug: &str, collection: &str, request: &Recorded, host: &str) -> Reply {
        let calendar = &self.data.calendars[slug];
        let Ok(document) = roxmltree::Document::parse(&request.body) else {
            return Reply::new(400);
        };
        let root = document.root_element();
        let kind = (
            root.tag_name().namespace().unwrap_or_default(),
            root.tag_name().name(),
        );
        let texts = |namespace: &str, name: &str| -> Vec<String> {
            root.descendants()
                .filter(|node| {
                    node.is_element()
                        && node.tag_name().name() == name
                        && node.tag_name().namespace() == Some(namespace)
                })
                .map(|node| node.text().unwrap_or_default().trim().to_string())
                .collect()
        };
        match kind {
            (DAV, "sync-collection") => {
                if self.quirks.no_sync_collection {
                    return Reply::xml(
                        403,
                        "<d:error xmlns:d=\"DAV:\"><d:supported-report/></d:error>".into(),
                    );
                }
                let token = texts(DAV, "sync-token")
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                if !token.is_empty() && self.quirks.refuse_tokens {
                    return Reply::new(400);
                }
                let since = if token.is_empty() {
                    0
                } else {
                    match token
                        .strip_prefix("http://fake.test/sync/")
                        .and_then(|revision| revision.parse::<u64>().ok())
                    {
                        Some(revision)
                            if revision >= calendar.oldest_token
                                && revision <= calendar.revision =>
                        {
                            revision
                        }
                        _ => {
                            return Reply::xml(
                                403,
                                "<d:error xmlns:d=\"DAV:\"><d:valid-sync-token/></d:error>".into(),
                            );
                        }
                    }
                };
                // Everything that changed after `since`, oldest change first.
                let mut entries: Vec<(u64, String)> = Vec::new();
                if calendar.pretend_empty {
                    for (name, resource) in &calendar.resources {
                        if !token.is_empty() {
                            entries.push((
                                resource.revision.max(since + 1),
                                Self::gone(&self.href(&member(collection, name), host)),
                            ));
                        }
                    }
                } else {
                    for (name, resource) in &calendar.resources {
                        if resource.revision > since {
                            entries.push((
                                resource.revision,
                                Self::propstat(
                                    &self.href(&member(collection, name), host),
                                    &format!(
                                        "<d:getetag>{}</d:getetag>",
                                        escape(&self.listed(&resource.etag))
                                    ),
                                ),
                            ));
                        }
                    }
                    if !token.is_empty() {
                        for (name, revision) in &calendar.removed {
                            if *revision > since {
                                entries.push((
                                    *revision,
                                    Self::gone(&self.href(&member(collection, name), host)),
                                ));
                            }
                        }
                    }
                }
                entries.sort_by_key(|(revision, _)| *revision);
                let mut next = calendar.revision;
                let mut responses: Vec<String> = Vec::new();
                match self.quirks.sync_page {
                    Some(page) if entries.len() > page && !calendar.pretend_empty => {
                        next = if self.quirks.stuck_page {
                            since
                        } else {
                            entries[page - 1].0
                        };
                        responses.extend(entries.into_iter().take(page).map(|(_, entry)| entry));
                        responses.push(format!(
                            "<d:response><d:href>{}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>",
                            self.href(collection, host)
                        ));
                    }
                    _ => responses.extend(entries.into_iter().map(|(_, entry)| entry)),
                }
                self.multistatus(&responses, Some(next))
            }
            (CALDAV, "calendar-multiget") => {
                let mut responses = Vec::new();
                for href in texts(DAV, "href") {
                    let path = match href.find("://") {
                        Some(scheme) => href[scheme + 3..]
                            .find('/')
                            .map(|slash| href[scheme + 3 + slash..].to_string())
                            .unwrap_or_default(),
                        None => href.clone(),
                    };
                    let path = decode_path(&path);
                    let name = path
                        .strip_prefix(collection)
                        .filter(|name| !name.contains('/'))
                        .unwrap_or_default()
                        .replace("%2F", "/");
                    let name = name.as_str();
                    match calendar.resources.get(name) {
                        Some(resource) => responses.push(Self::propstat(
                            &self.href(&member(collection, name), host),
                            &format!(
                                "<d:getetag>{}</d:getetag><cal:calendar-data>{}</cal:calendar-data>",
                                escape(&self.shown(&resource.etag)),
                                escape(&resource.body)
                            ),
                        )),
                        None if self.quirks.multiget_omits_missing => {}
                        None => responses.push(Self::gone(&self.href(&path, host))),
                    }
                }
                self.multistatus(&responses, None)
            }
            (CALDAV, "calendar-query") => {
                let uid = texts(CALDAV, "text-match")
                    .into_iter()
                    .next()
                    .unwrap_or_default();
                let responses: Vec<String> = calendar
                    .resources
                    .iter()
                    // As real servers match text: any UID that contains the one asked for.
                    .filter(|(_, resource)| {
                        resource
                            .body
                            .lines()
                            .any(|line| line.starts_with("UID:") && line.contains(uid.as_str()))
                    })
                    .map(|(name, resource)| {
                        Self::propstat(
                            &self.href(&member(collection, name), host),
                            &format!(
                                "<d:getetag>{}</d:getetag><cal:calendar-data>{}</cal:calendar-data>",
                                escape(&self.shown(&resource.etag)),
                                escape(&resource.body)
                            ),
                        )
                    })
                    .collect();
                self.multistatus(&responses, None)
            }
            _ => Reply::new(400),
        }
    }
}

fn read_request(stream: &mut TcpStream) -> Option<Recorded> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    let head_end = loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break end;
        }
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        bytes.extend_from_slice(&chunk[..read]);
    };
    let head = String::from_utf8_lossy(&bytes[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut request_line = lines.next()?.split(' ');
    let method = request_line.next()?.to_string();
    let path = request_line.next()?.to_string();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = bytes[head_end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    let host = headers
        .iter()
        .find(|(name, _)| name == "host")
        .map(|(_, value)| value.clone())
        .unwrap_or_default();
    // A request line may carry a query; the fake server has none to serve.
    let path = path.split('?').next().unwrap_or_default().to_string();
    Some(Recorded {
        method,
        path,
        host,
        headers,
        body: String::from_utf8_lossy(&body).into_owned(),
    })
}

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        207 => "Multi-Status",
        301 => "Moved Permanently",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        412 => "Precondition Failed",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

fn serve(mut stream: TcpStream, state: &Mutex<State>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    let (reply, cut) = {
        let mut state = state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.requests.push(request.clone());
        if let Some(mut hook) = state.before.take() {
            hook(&request, &mut state.data);
            state.before = Some(hook);
        }
        let counted = match state.countdown.take() {
            Some((0, fault)) => Some(fault),
            Some((left, fault)) => {
                state.countdown = Some((left - 1, fault));
                None
            }
            None => None,
        };
        let fault = counted.or_else(|| {
            state
                .faults
                .iter()
                .position(|(method, _)| {
                    method
                        .as_deref()
                        .is_none_or(|method| method == request.method)
                })
                .and_then(|index| state.faults.remove(index))
                .map(|(_, fault)| fault)
        });
        match fault {
            Some(Fault::Status(status, retry_after)) => {
                let mut reply = Reply::new(status);
                if let Some(value) = retry_after {
                    reply = reply.header("Retry-After", &value);
                }
                (reply, None)
            }
            Some(Fault::EmptyMultistatus) => (
                Reply::xml(207, "<d:multistatus xmlns:d=\"DAV:\"/>".into()),
                None,
            ),
            Some(fault) => (state.handle(&request), Some(fault)),
            None => (state.handle(&request), None),
        }
    };
    let mut body = reply.body.into_bytes();
    let declared = body.len();
    if cut == Some(Fault::Drop) && declared == 0 {
        // Nothing to cut in half: the connection closes before any of the answer is sent.
        return;
    }
    match cut {
        Some(Fault::CutXml) => body.truncate(declared / 2),
        Some(Fault::Drop) => body.truncate(declared / 2),
        _ => {}
    }
    let length = if cut == Some(Fault::Drop) {
        declared.max(1)
    } else {
        body.len()
    };
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {length}\r\nConnection: close\r\n",
        reply.status,
        reason(reply.status)
    );
    for (name, value) in &reply.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

impl FakeCalDav {
    /// Starts a server whose one user signs in with `username` and `password`.
    pub fn start(username: &str, password: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let address = listener.local_addr().expect("the listener's address");
        let state = Arc::new(Mutex::new(State {
            username: username.into(),
            password: password.into(),
            data: Data::default(),
            quirks: Quirks::default(),
            faults: VecDeque::new(),
            countdown: None,
            requests: Vec::new(),
            before: None,
            port: address.port(),
        }));
        let stop = Arc::new(AtomicBool::new(false));
        let (shared, stopping) = (state.clone(), stop.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(stream) = stream {
                    let state = shared.clone();
                    std::thread::spawn(move || serve(stream, &state));
                }
            }
        });
        Self {
            address,
            state,
            stop,
        }
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The server's address under one of its host names, e.g. `http://caldav.example.test:PORT`.
    pub fn url(&self, host: &str) -> String {
        format!("http://{host}:{}", self.address.port())
    }

    pub fn port(&self) -> u16 {
        self.address.port()
    }

    /// A network in which [`HOST`], [`PARTITION_HOST`] and [`OTHER_SITE_HOST`] are this server.
    pub fn network(&self) -> Network {
        Network::local(
            &[HOST, PARTITION_HOST, OTHER_SITE_HOST].map(|host| (host.to_string(), self.address)),
        )
    }

    /// Adds a calendar for events at `/dav/calendars/<user>/<slug>/`.
    pub fn add_calendar(&self, slug: &str, name: &str) {
        self.state().data.calendars.insert(
            slug.to_string(),
            FakeCalendar {
                name: name.to_string(),
                components: vec!["VEVENT".into()],
                oldest_token: 0,
                ..FakeCalendar::default()
            },
        );
    }

    /// Changes a calendar's settings (name, colour, components, privileges).
    pub fn calendar(&self, slug: &str, change: impl FnOnce(&mut FakeCalendar)) {
        change(self.state().data.calendar(slug));
    }

    pub fn remove_calendar(&self, slug: &str) {
        self.state().data.calendars.remove(slug);
    }

    /// Reads or changes the stored events as another client would.
    pub fn data<T>(&self, work: impl FnOnce(&mut Data) -> T) -> T {
        work(&mut self.state().data)
    }

    pub fn put(&self, slug: &str, name: &str, body: &str) -> String {
        self.data(|data| data.put(slug, name, body))
    }

    pub fn remove(&self, slug: &str, name: &str) -> bool {
        self.data(|data| data.remove(slug, name))
    }

    pub fn get(&self, slug: &str, name: &str) -> Option<String> {
        self.data(|data| data.get(slug, name))
    }

    pub fn names(&self, slug: &str) -> Vec<String> {
        self.data(|data| data.names(slug))
    }

    /// Forgets every sync token handed out so far, as servers do after a while.
    pub fn invalidate_sync_tokens(&self, slug: &str) {
        let mut state = self.state();
        let calendar = state.data.calendar(slug);
        calendar.revision += 1;
        calendar.oldest_token = calendar.revision;
        calendar.removed.clear();
    }

    pub fn quirks(&self, change: impl FnOnce(&mut Quirks)) {
        change(&mut self.state().quirks);
    }

    pub fn set_password(&self, password: &str) {
        self.state().password = password.to_string();
    }

    /// The next request (of `method`, if given) gets `fault` instead of its answer.
    pub fn fail_next(&self, method: Option<&str>, fault: Fault) {
        self.state()
            .faults
            .push_back((method.map(str::to_string), fault));
    }

    /// The request that arrives after `skip` others gets `fault` instead of its answer.
    /// [`Fault::Drop`] and [`Fault::CutXml`] still act on the request: only the answer is lost.
    pub fn fail_request(&self, skip: usize, fault: Fault) {
        self.state().countdown = Some((skip, fault));
    }

    /// Runs `hook` before each request is answered: the place to change data "at the same time".
    pub fn before(&self, hook: impl FnMut(&Recorded, &mut Data) + Send + 'static) {
        self.state().before = Some(Box::new(hook));
    }

    pub fn clear_before(&self) {
        self.state().before = None;
    }

    /// Every request received so far.
    pub fn requests(&self) -> Vec<Recorded> {
        self.state().requests.clone()
    }

    /// The requests received since the last call.
    pub fn take_requests(&self) -> Vec<Recorded> {
        std::mem::take(&mut self.state().requests)
    }
}

impl Drop for FakeCalDav {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        // Wakes the accept loop so it sees the flag.
        let _ = TcpStream::connect(self.address);
    }
}
