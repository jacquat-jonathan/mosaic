//! Test doubles for calendar sync: a CalDAV server that runs inside the test process and speaks
//! real HTTP on a loopback port, so the real client code is what talks to it. Only in test builds
//! and with the `test-support` feature.
//!
//! The server keeps calendars with ETags, sync tokens and privileges, records every request, and
//! has switches for the ways real servers differ or fail ([`Quirks`], [`Fault`]).
//!
//! [`FakeOAuth`] is the sign-in service next to it: a token endpoint that checks codes, PKCE
//! verifiers and client secrets as a real one does. [`FakeCalDav::google`] turns the CalDAV server
//! into one that looks like Google's: bearer tokens from that service, and Google's paths.

pub use crate::calendar_subscriptions::testing::MemorySecrets;

use super::caldav::Network;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, VecDeque};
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
/// The host the Google-like server answers CalDAV on ([`FakeCalDav::google`]).
pub const GOOGLE_CALDAV_HOST: &str = "apidata.google.test";
/// The host of its token and revoke endpoints.
pub const GOOGLE_TOKEN_HOST: &str = "oauth2.google.test";
/// The OAuth client the fake sign-in service knows.
pub const CLIENT_ID: &str = "4711-mosaic.apps.example.test";
pub const CLIENT_SECRET: &str = "GOCSPX-test-client-secret-Kq81";
/// The scope Google's CalDAV needs.
pub const CALENDAR_SCOPE: &str = "https://www.googleapis.com/auth/calendar";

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
    /// A `#` in a path is written as it is in answers, not as `%23`.
    pub raw_hash: bool,
    /// The address the account starts from doesn't say who is signed in (no
    /// `current-user-principal`): it answers 404.
    pub no_root_principal: bool,
    /// Who the server says is signed in, instead of the user it was started with.
    pub principal_user: Option<String>,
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
    /// This status with this body (content type, text), and these headers.
    Body(u16, String, String, Vec<(String, String)>),
    /// A redirect (307) to this address.
    Redirect(String),
}

impl Fault {
    /// A refusal as Google's JSON APIs word it, with `reason`.
    pub fn google_json(status: u16, reason: &str) -> Self {
        Fault::Body(
            status,
            "application/json; charset=UTF-8".into(),
            format!(
                "{{\"error\":{{\"errors\":[{{\"domain\":\"usageLimits\",\"reason\":\"{reason}\",\"message\":\"m\"}}],\"code\":{status},\"message\":\"m\"}}}}"
            ),
            Vec::new(),
        )
    }

    /// The same as Google's older XML answers word it.
    pub fn google_xml(status: u16, reason: &str) -> Self {
        Fault::Body(
            status,
            "application/vnd.google.gdata.error+xml".into(),
            format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?><errors xmlns=\"http://schemas.google.com/g/2005\"><error><domain>GData</domain><code>{reason}</code><internalReason>{reason}</internalReason></error></errors>"
            ),
            Vec::new(),
        )
    }
}

#[derive(Debug, Clone)]
pub struct Recorded {
    pub method: String,
    pub path: String,
    /// What followed a `?` in the request's address; empty when there was none.
    pub query: String,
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
    /// Faults for the next request of a method whose body contains a text.
    asked_faults: Vec<(String, String, Fault)>,
    /// A fault for the request that arrives after this many others.
    countdown: Option<(usize, Fault)>,
    requests: Vec<Recorded>,
    before: Option<Hook>,
    port: u16,
    layout: Layout,
    /// The sign-in service whose access tokens this server takes instead of the password.
    oauth: Option<Arc<FakeOAuth>>,
}

/// A CalDAV server on a loopback port. Stops when dropped.
pub struct FakeCalDav {
    address: SocketAddr,
    state: Arc<Mutex<State>>,
    stop: Arc<AtomicBool>,
}

pub(super) struct Reply {
    pub(super) status: u16,
    pub(super) headers: Vec<(String, String)>,
    pub(super) body: String,
}

impl Reply {
    pub(super) fn new(status: u16) -> Self {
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
/// Where Google's CalDAV starts.
const GOOGLE_ROOT: &str = "/caldav/v2/";

/// How the server's addresses are laid out.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Layout {
    /// `/dav/`, principals and calendars below it.
    Plain,
    /// Google's: `/caldav/v2/<address>/user` is the principal, `/caldav/v2/<address>/` its
    /// home, `/caldav/v2/<calendar>/events/` a calendar.
    Google,
}

/// What a path names.
enum Target {
    Root,
    Principal,
    Home,
    /// A calendar, and the event's name when the path names one.
    Calendar(String, String),
    Nothing,
}

impl State {
    fn root(&self) -> &'static str {
        match self.layout {
            Layout::Plain => "/dav/",
            Layout::Google => GOOGLE_ROOT,
        }
    }

    fn principal(&self) -> String {
        let user = self
            .quirks
            .principal_user
            .as_deref()
            .unwrap_or(&self.username);
        match self.layout {
            Layout::Plain => PRINCIPAL.replace("user@example.test", user),
            Layout::Google => format!("{GOOGLE_ROOT}{user}/user"),
        }
    }

    fn home(&self) -> String {
        match self.layout {
            Layout::Plain => HOME.to_string(),
            Layout::Google => format!("{GOOGLE_ROOT}{}/", self.username),
        }
    }

    fn collection(&self, slug: &str) -> String {
        match self.layout {
            Layout::Plain => format!("{HOME}{slug}/"),
            Layout::Google => format!("{GOOGLE_ROOT}{slug}/events/"),
        }
    }

    fn target(&self, path: &str) -> Target {
        if path == self.root() {
            return Target::Root;
        }
        if path == self.principal() {
            return Target::Principal;
        }
        if path == self.home() {
            return Target::Home;
        }
        let split = match self.layout {
            Layout::Plain => path
                .strip_prefix(HOME)
                .map(|rest| rest.split_once('/').unwrap_or((rest, ""))),
            Layout::Google => path
                .strip_prefix(GOOGLE_ROOT)
                .and_then(|rest| rest.split_once("/events"))
                .map(|(slug, name)| (slug, name.strip_prefix('/').unwrap_or(name))),
        };
        match split {
            Some((slug, name)) if !slug.contains('/') => {
                Target::Calendar(slug.to_string(), name.to_string())
            }
            _ => Target::Nothing,
        }
    }

    fn href(&self, path: &str, host: &str) -> String {
        let path = if self.quirks.mixed_encoding {
            path.to_string()
        } else {
            path.replace('@', "%40")
        };
        let path = if self.quirks.raw_hash {
            path
        } else {
            path.replace('#', "%23")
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
        if !path.starts_with(self.root()) {
            return Reply::new(404);
        }
        match &self.oauth {
            Some(oauth) => {
                let accepted = request
                    .header("authorization")
                    .and_then(|value| value.strip_prefix("Bearer "))
                    .is_some_and(|token| oauth.accepts(token));
                if !accepted {
                    return Reply::new(401)
                        .header("WWW-Authenticate", "Bearer error=\"invalid_token\"");
                }
            }
            None => {
                let expected = format!(
                    "Basic {}",
                    base64(format!("{}:{}", self.username, self.password).as_bytes())
                );
                if request.header("authorization") != Some(expected.as_str()) {
                    return Reply::new(401).header("WWW-Authenticate", "Basic realm=\"fake\"");
                }
            }
        }
        let host = request.host.clone();
        let method = request.method.as_str();
        let (slug, name) = match self.target(&path) {
            Target::Root if self.quirks.no_root_principal => return Reply::new(404),
            Target::Root => {
                return match method {
                    "PROPFIND" => self.multistatus(
                        &[Self::propstat(
                            &self.href(self.root(), &host),
                            &format!(
                                "<d:current-user-principal><d:href>{}</d:href></d:current-user-principal>",
                                self.href(&self.principal(), &host)
                            ),
                        )],
                        None,
                    ),
                    _ => Reply::new(405),
                };
            }
            Target::Principal => {
                let home = match &self.quirks.home_host {
                    Some(other) => format!("http://{other}:{}{}", self.port, self.home()),
                    None => self.href(&self.home(), &host),
                };
                return self.multistatus(
                    &[Self::propstat(
                        &self.href(&self.principal(), &host),
                        &format!(
                            "<cal:calendar-home-set><d:href>{home}</d:href></cal:calendar-home-set><cal:calendar-user-address-set><d:href>mailto:{}</d:href><d:href>/dav/principals/user/</d:href></cal:calendar-user-address-set>",
                            self.username
                        ),
                    )],
                    None,
                );
            }
            Target::Home => {
                if method != "PROPFIND" {
                    return Reply::new(405);
                }
                let mut responses = vec![Self::propstat(
                    &self.href(&self.home(), &host),
                    "<d:resourcetype><d:collection/></d:resourcetype>",
                )];
                if request.header("depth") == Some("1") {
                    for (slug, calendar) in &self.data.calendars {
                        responses.push(Self::propstat(
                            &self.href(&self.collection(slug), &host),
                            &Self::collection_props(calendar),
                        ));
                    }
                }
                return self.multistatus(&responses, None);
            }
            Target::Calendar(slug, name) => (slug, name),
            Target::Nothing => return Reply::new(404),
        };
        if name.contains('/') {
            // Calendars have no folders: a member's name has its slashes encoded.
            return Reply::new(404);
        }
        let name = name.replace("%2F", "/");
        let name = name.as_str();
        if !self.data.calendars.contains_key(&slug) {
            return Reply::new(404);
        }
        let collection = self.collection(&slug);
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

pub(super) fn read_request(stream: &mut TcpStream) -> Option<Recorded> {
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
    // A request line may carry a query; the fake servers have none to serve.
    let (path, query) = match path.split_once('?') {
        Some((path, query)) => (path.to_string(), query.to_string()),
        None => (path, String::new()),
    };
    Some(Recorded {
        method,
        path,
        query,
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
        302 => "Found",
        307 => "Temporary Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        410 => "Gone",
        412 => "Precondition Failed",
        429 => "Too Many Requests",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

/// Writes a complete answer.
pub(super) fn write_reply(stream: &mut TcpStream, reply: Reply) {
    let mut head = format!(
        "HTTP/1.1 {} {}\r\nContent-Length: {}\r\nConnection: close\r\n",
        reply.status,
        reason(reply.status),
        reply.body.len()
    );
    for (name, value) in &reply.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(reply.body.as_bytes());
    let _ = stream.flush();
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
        let asked = state
            .asked_faults
            .iter()
            .position(|(method, text, _)| {
                *method == request.method && request.body.contains(text.as_str())
            })
            .map(|index| state.asked_faults.remove(index).2);
        let fault = counted.or(asked).or_else(|| {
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
            Some(Fault::Body(status, content_type, body, headers)) => {
                let mut reply = Reply::new(status).header("Content-Type", &content_type);
                reply.headers.extend(headers);
                reply.body = body;
                (reply, None)
            }
            Some(Fault::Redirect(location)) => {
                (Reply::new(307).header("Location", &location), None)
            }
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
            asked_faults: Vec::new(),
            countdown: None,
            requests: Vec::new(),
            before: None,
            port: address.port(),
            layout: Layout::Plain,
            oauth: None,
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

    /// A network in which [`HOST`], [`PARTITION_HOST`] and [`OTHER_SITE_HOST`] are this server,
    /// and, once it is Google-like, [`GOOGLE_CALDAV_HOST`] too and [`GOOGLE_TOKEN_HOST`] its
    /// sign-in service.
    pub fn network(&self) -> Network {
        let mut names: Vec<(String, SocketAddr)> =
            [HOST, PARTITION_HOST, OTHER_SITE_HOST, GOOGLE_CALDAV_HOST]
                .map(|host| (host.to_string(), self.address))
                .to_vec();
        if let Some(oauth) = &self.state().oauth {
            names.push((GOOGLE_TOKEN_HOST.to_string(), oauth.address));
        }
        Network::local(&names)
    }

    /// Makes this a server that looks like Google's: it takes bearer tokens from its own
    /// sign-in service (returned; started at the first call) instead of the password, and its
    /// addresses are laid out as Google's are.
    pub fn google(&self) -> Arc<FakeOAuth> {
        let mut state = self.state();
        state.layout = Layout::Google;
        state
            .oauth
            .get_or_insert_with(|| Arc::new(FakeOAuth::start()))
            .clone()
    }

    /// Whether [`FakeCalDav::google`] was called.
    pub fn is_google(&self) -> bool {
        self.state().oauth.is_some()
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

    /// The next `method` request whose body contains `text` gets `fault` instead of its
    /// answer: one kind of report among the others of a pass.
    pub fn fail_asking(&self, method: &str, text: &str, fault: Fault) {
        self.state()
            .asked_faults
            .push((method.to_string(), text.to_string(), fault));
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

/// Ways the fake sign-in service differs from the usual, or fails.
#[derive(Debug, Clone, Default)]
pub struct OAuthQuirks {
    /// Token answers leave the refresh token out.
    pub no_refresh_token: bool,
    /// Every refresh gives a new refresh token, and the one that was sent stops working.
    pub rotate: bool,
    /// The scopes token answers name; `None`: the ones that were asked for.
    pub granted_scopes: Option<String>,
    /// Token answers name no scopes at all.
    pub omit_scope: bool,
    /// How long access tokens say they live, in seconds; `None`: an hour.
    pub expires_in: Option<u64>,
    /// Revoking answers this status instead of 200.
    pub revoke_status: Option<u16>,
    /// Revoking one refresh token ends every refresh token, as a service does that keeps one
    /// grant per person and client.
    pub revoke_ends_grant: bool,
    /// Access tokens don't work from the moment they are given out.
    pub dead_on_arrival: bool,
}

struct Code {
    client_id: String,
    redirect_uri: String,
    challenge: String,
    scope: String,
    used: bool,
}

#[derive(Default)]
struct OAuthState {
    quirks: OAuthQuirks,
    codes: HashMap<String, Code>,
    /// Refresh tokens and whether they still work, with the scopes they were granted for.
    refresh: HashMap<String, (bool, String)>,
    /// Access tokens and whether they still work.
    access: HashMap<String, bool>,
    /// Everything secret this service handed out or was sent, for tests that look for leaks.
    secrets: Vec<String>,
    requests: Vec<Recorded>,
    faults: VecDeque<(u16, String)>,
    counter: u64,
    /// Requests to the token endpoint wait for their answer while this is set.
    hold_tokens: bool,
}

impl OAuthState {
    fn mint(&mut self, kind: &str) -> String {
        self.counter += 1;
        // Shaped like the real ones, with characters that change when a URL or a form encodes
        // them, so a leak in either spelling is found.
        let token = match kind {
            "code" => format!("4/0Acode~{}+z/Q=", self.counter),
            "access" => format!("ya29.access~{}+z/Q=", self.counter),
            _ => format!("1//0refresh~{}+z/Q=", self.counter),
        };
        self.secrets.push(token.clone());
        token
    }

    fn grant(&mut self, scope: &str, refresh: Option<String>) -> Reply {
        let access = self.mint("access");
        self.access
            .insert(access.clone(), !self.quirks.dead_on_arrival);
        let mut fields = vec![
            format!("\"access_token\":\"{access}\""),
            format!("\"expires_in\":{}", self.quirks.expires_in.unwrap_or(3600)),
            "\"token_type\":\"Bearer\"".to_string(),
        ];
        if !self.quirks.omit_scope {
            let scope = self
                .quirks
                .granted_scopes
                .clone()
                .unwrap_or(scope.to_string());
            fields.push(format!("\"scope\":\"{scope}\""));
        }
        if let Some(refresh) = refresh {
            fields.push(format!("\"refresh_token\":\"{refresh}\""));
        }
        Reply {
            status: 200,
            headers: vec![(
                "Content-Type".into(),
                "application/json; charset=utf-8".into(),
            )],
            body: format!("{{{}}}", fields.join(",")),
        }
    }

    fn refuse(status: u16, code: &str) -> Reply {
        Reply {
            status,
            headers: vec![(
                "Content-Type".into(),
                "application/json; charset=utf-8".into(),
            )],
            body: format!(
                "{{\"error\":\"{code}\",\"error_description\":\"a description nobody should see\"}}"
            ),
        }
    }

    fn handle(&mut self, request: &Recorded) -> Reply {
        let form: HashMap<String, String> =
            reqwest::Url::parse(&format!("http://form.test/?{}", request.body))
                .map(|url| url.query_pairs().into_owned().collect())
                .unwrap_or_default();
        let field = |name: &str| form.get(name).cloned().unwrap_or_default();
        // What an exchange was sent is secret whether or not the exchange works: a verifier
        // or a code of a refused one must not show up anywhere either.
        if request.path == "/token" && field("grant_type") == "authorization_code" {
            for sent in [field("code_verifier"), field("code")] {
                if !sent.is_empty() && !self.secrets.contains(&sent) {
                    self.secrets.push(sent);
                }
            }
        }
        if let Some((status, body)) = self.faults.pop_front() {
            let mut reply = Reply::new(status);
            reply.body = body;
            return reply;
        }
        if request.method != "POST" {
            return Reply::new(405);
        }
        match request.path.as_str() {
            "/token" => {
                if field("client_id") != CLIENT_ID || field("client_secret") != CLIENT_SECRET {
                    return Self::refuse(401, "invalid_client");
                }
                match field("grant_type").as_str() {
                    "authorization_code" => {
                        let verifier = field("code_verifier");
                        let challenge = crate::calendar_sync::oauth::base64url(&Sha256::digest(
                            verifier.as_bytes(),
                        ));
                        let redirect = field("redirect_uri");
                        let Some(code) = self.codes.get_mut(&field("code")) else {
                            return Self::refuse(400, "invalid_grant");
                        };
                        // A code works once, for the client and the redirect it was made for,
                        // and only with the verifier its challenge was made from.
                        if code.used
                            || code.client_id != CLIENT_ID
                            || code.redirect_uri != redirect
                            || code.challenge != challenge
                        {
                            code.used = true;
                            return Self::refuse(400, "invalid_grant");
                        }
                        code.used = true;
                        let scope = code.scope.clone();
                        let refresh = (!self.quirks.no_refresh_token).then(|| {
                            let token = self.mint("refresh");
                            self.refresh.insert(token.clone(), (true, scope.clone()));
                            token
                        });
                        self.grant(&scope, refresh)
                    }
                    "refresh_token" => {
                        let sent = field("refresh_token");
                        let Some((true, scope)) = self.refresh.get(&sent).cloned() else {
                            return Self::refuse(400, "invalid_grant");
                        };
                        let rotated = self.quirks.rotate.then(|| {
                            self.refresh.insert(sent.clone(), (false, scope.clone()));
                            let token = self.mint("refresh");
                            self.refresh.insert(token.clone(), (true, scope.clone()));
                            token
                        });
                        self.grant(&scope, rotated)
                    }
                    _ => Self::refuse(400, "unsupported_grant_type"),
                }
            }
            "/revoke" => {
                if let Some(status) = self.quirks.revoke_status {
                    return Self::refuse(status, "invalid_token");
                }
                let token = field("token");
                if self.refresh.contains_key(&token) && self.quirks.revoke_ends_grant {
                    self.refresh.values_mut().for_each(|entry| entry.0 = false);
                    self.access.values_mut().for_each(|valid| *valid = false);
                } else if let Some(entry) = self.refresh.get_mut(&token) {
                    entry.0 = false;
                    // Revoking a refresh token ends the access tokens that came from it.
                    self.access.values_mut().for_each(|valid| *valid = false);
                } else if let Some(valid) = self.access.get_mut(&token) {
                    *valid = false;
                } else {
                    return Self::refuse(400, "invalid_token");
                }
                Reply::new(200)
            }
            _ => Reply::new(404),
        }
    }
}

/// An OAuth sign-in service on a loopback port: the token and revoke endpoints, and the consent
/// page's decision as a method a test calls in the browser's place. Stops when dropped.
pub struct FakeOAuth {
    address: SocketAddr,
    state: Arc<Mutex<OAuthState>>,
    stop: Arc<AtomicBool>,
}

impl FakeOAuth {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let address = listener.local_addr().expect("the listener's address");
        let state = Arc::new(Mutex::new(OAuthState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let (shared, stopping) = (state.clone(), stop.clone());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if stopping.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(mut stream) = stream else { continue };
                let state = shared.clone();
                std::thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
                    let Some(request) = read_request(&mut stream) else {
                        return;
                    };
                    let held = {
                        let mut state = state.lock().unwrap_or_else(|lock| lock.into_inner());
                        state.requests.push(request.clone());
                        state.hold_tokens && request.path == "/token"
                    };
                    // A held answer waits until the test lets it go (ten seconds at most).
                    if held {
                        let until = std::time::Instant::now() + std::time::Duration::from_secs(10);
                        while state
                            .lock()
                            .unwrap_or_else(|lock| lock.into_inner())
                            .hold_tokens
                            && std::time::Instant::now() < until
                        {
                            std::thread::sleep(std::time::Duration::from_millis(5));
                        }
                    }
                    let reply = state
                        .lock()
                        .unwrap_or_else(|lock| lock.into_inner())
                        .handle(&request);
                    write_reply(&mut stream, reply);
                });
            }
        });
        Self {
            address,
            state,
            stop,
        }
    }

    fn state(&self) -> MutexGuard<'_, OAuthState> {
        self.state.lock().unwrap_or_else(|lock| lock.into_inner())
    }

    pub fn port(&self) -> u16 {
        self.address.port()
    }

    /// The service's address under [`GOOGLE_TOKEN_HOST`], or another name.
    pub fn url(&self, host: &str) -> String {
        format!("http://{host}:{}", self.address.port())
    }

    pub fn quirks(&self, change: impl FnOnce(&mut OAuthQuirks)) {
        change(&mut self.state().quirks);
    }

    /// The consent page, agreed to: checks the authorization request as the service would and
    /// returns the address the browser is sent back to, with a code.
    pub fn consent(&self, authorization_url: &str) -> String {
        let url = reqwest::Url::parse(authorization_url).expect("an authorization address");
        let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let field = |name: &str| query.get(name).cloned().unwrap_or_default();
        assert_eq!(url.path(), "/authorize");
        assert_eq!(field("response_type"), "code");
        assert_eq!(field("client_id"), CLIENT_ID);
        assert_eq!(field("code_challenge_method"), "S256");
        assert_eq!(field("code_challenge").len(), 43);
        assert!(field("state").len() >= 43);
        let redirect_uri = field("redirect_uri");
        assert!(
            redirect_uri.starts_with("http://127.0.0.1:") && redirect_uri.ends_with('/'),
            "{redirect_uri}"
        );
        assert!(!authorization_url.contains(CLIENT_SECRET));
        let mut state = self.state();
        let code = state.mint("code");
        state.codes.insert(
            code.clone(),
            Code {
                client_id: field("client_id"),
                redirect_uri: redirect_uri.clone(),
                challenge: field("code_challenge"),
                scope: field("scope"),
                used: false,
            },
        );
        let mut back = reqwest::Url::parse(&redirect_uri).expect("a redirect address");
        back.query_pairs_mut()
            .append_pair("state", &field("state"))
            .append_pair("code", &code)
            .append_pair("scope", &field("scope"));
        back.into()
    }

    /// The consent page, refused: the address the browser is sent back to, with the error.
    pub fn deny(&self, authorization_url: &str) -> String {
        let url = reqwest::Url::parse(authorization_url).expect("an authorization address");
        let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let mut back = reqwest::Url::parse(&query["redirect_uri"]).expect("a redirect address");
        back.query_pairs_mut()
            .append_pair("error", "access_denied")
            .append_pair("state", &query["state"]);
        back.into()
    }

    /// The parameters of an authorization address.
    pub fn parameters(authorization_url: &str) -> HashMap<String, String> {
        reqwest::Url::parse(authorization_url)
            .expect("an authorization address")
            .query_pairs()
            .into_owned()
            .collect()
    }

    /// Whether `token` is an access token that still works.
    pub fn accepts(&self, token: &str) -> bool {
        self.state().access.get(token).copied().unwrap_or(false)
    }

    /// Every access token stops working, as when its hour is over.
    pub fn expire_access_tokens(&self) {
        self.state()
            .access
            .values_mut()
            .for_each(|valid| *valid = false);
    }

    /// Every refresh token stops working, as when the person removes the app's access.
    pub fn withdraw_refresh_tokens(&self) {
        self.state()
            .refresh
            .values_mut()
            .for_each(|entry| entry.0 = false);
    }

    /// The refresh tokens that still work.
    pub fn live_refresh_tokens(&self) -> Vec<String> {
        let mut live: Vec<String> = self
            .state()
            .refresh
            .iter()
            .filter(|(_, (valid, _))| *valid)
            .map(|(token, _)| token.clone())
            .collect();
        live.sort();
        live
    }

    /// The next request gets this status and body instead of its answer.
    pub fn fail_next(&self, status: u16, body: &str) {
        self.state().faults.push_back((status, body.to_string()));
    }

    /// Token requests wait for their answers until this is called with `false` again.
    pub fn hold_token_answers(&self, hold: bool) {
        self.state().hold_tokens = hold;
    }

    pub fn requests(&self) -> Vec<Recorded> {
        self.state().requests.clone()
    }

    /// How many requests of `grant_type` the token endpoint received.
    pub fn token_calls(&self, grant_type: &str) -> usize {
        self.requests()
            .iter()
            .filter(|request| {
                request.path == "/token"
                    && request.body.contains(&format!("grant_type={grant_type}"))
            })
            .count()
    }

    /// Every code, token and verifier this service handed out or was sent.
    pub fn secrets(&self) -> Vec<String> {
        self.state().secrets.clone()
    }
}

impl Drop for FakeOAuth {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
    }
}

/// A planner on the vault folder `vault`, as opening that vault gives it, for tests in other
/// crates that need the planner's file (a copy of a vault, say).
/// Confirms the deletions a pass held back for a calendar the way the person who looks at
/// them does: by naming the report that waits now.
pub fn confirm_deletions(
    planner: &crate::planner::PlannerService,
    calendar_id: &str,
) -> crate::Result<crate::planner::SyncCalendar> {
    let waiting = planner
        .sync_calendars(None)?
        .into_iter()
        .find(|calendar| calendar.id == calendar_id)
        .and_then(|calendar| calendar.needs_confirmation);
    let (at, deletions) = waiting.map_or((String::new(), 0), |trip| (trip.at, trip.deletions));
    planner.sync_confirm_deletions(calendar_id, &at, deletions)
}

pub fn planner_in(vault: &std::path::Path) -> crate::planner::PlannerService {
    crate::planner::PlannerService::new(Some(vault.to_path_buf()))
}

/// What a browser does with an address: one `GET`, with the `Host` header a browser sends (or
/// `host`). Returns the status and the whole answer; `None` when nothing listens there.
pub fn browse(address: &str, host: Option<&str>) -> Option<(u16, String)> {
    let url = reqwest::Url::parse(address).ok()?;
    let port = url.port_or_known_default()?;
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let target = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_string(),
    };
    let host = host
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}:{port}", url.host_str().unwrap_or_default()));
    stream
        .write_all(
            format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nAccept: text/html\r\n\r\n")
                .as_bytes(),
        )
        .ok()?;
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    let status = answer.split(' ').nth(1)?.parse().ok()?;
    Some((status, answer))
}
