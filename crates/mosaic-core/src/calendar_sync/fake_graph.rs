//! Test doubles for Outlook: a Microsoft Graph v1.0 calendar service ([`FakeGraph`]) and the
//! Microsoft identity platform's token endpoint ([`FakeEntra`]), each on a loopback port and
//! speaking real HTTP, so the real client code is what talks to them. Only in test builds and
//! with the `test-support` feature (the `net.rs` guard keeps that feature out of releases).
//!
//! Nothing here was compared with Microsoft's service: it is what the plan assumes Graph does
//! (`docs/CALENDAR_SYNC.md`, "Outlook: what is assumed and not verified"), plus switches for the
//! ways it might do otherwise ([`GraphQuirks`]). Every value in it is fake.

use super::microsoft::zones;
use super::net::Network;
use super::testing::{Recorded, Reply, read_request, write_reply};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};
use chrono_tz::Tz;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::io::Write;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

/// The host the fake Graph answers on.
pub const GRAPH_HOST: &str = "graph.microsoft.test";
/// Another host that reaches the same fake: a request to it is a request that went astray.
pub const ELSEWHERE_HOST: &str = "graph.elsewhere.test";
/// The host of the fake sign-in service.
pub const LOGIN_HOST: &str = "login.microsoftonline.test";
/// The app registration the fake sign-in service knows. Obviously not a real one.
pub const MS_CLIENT_ID: &str = "00000000-0000-4000-8000-0000000fa4e1";
/// Who is signed in.
pub const ME_ID: &str = "fake-user-0000-0001";
pub const ME_MAIL: &str = "owner@contoso.test";
pub const ME_UPN: &str = "owner@contoso.onmicrosoft.test";
/// The scopes Mosaic asks for.
pub const CALENDARS_SCOPE: &str = "https://graph.microsoft.com/Calendars.ReadWrite";
pub const USER_SCOPE: &str = "https://graph.microsoft.com/User.Read";

/// How the token endpoint names the granted scopes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ScopeForm {
    /// As asked, with the resource prefix.
    #[default]
    Prefixed,
    /// Without the prefix (`Calendars.ReadWrite User.Read`).
    Bare,
    /// In other letter case.
    OtherCase,
}

/// Ways the fake sign-in service differs or fails.
#[derive(Debug, Clone, Default)]
pub struct EntraQuirks {
    /// A refresh token that was replaced and is used again ends every token of its sign-in
    /// (strict). Off: the replaced token keeps working (lenient).
    pub lenient_rotation: bool,
    pub scope_form: ScopeForm,
    /// Token answers leave the refresh token out.
    pub no_refresh_token: bool,
    /// Token answers grant only these scopes (space separated), as written.
    pub granted_scopes: Option<String>,
    /// The next token answers refuse with this `error` and AADSTS code.
    pub refuse_with: Option<(u16, String, u32)>,
    /// How long access tokens say they live.
    pub expires_in: Option<u64>,
}

struct Code {
    tenant: String,
    redirect_uri: String,
    challenge: String,
    scope: String,
    used: bool,
}

#[derive(Default)]
struct EntraState {
    quirks: EntraQuirks,
    codes: HashMap<String, Code>,
    /// Refresh tokens: their sign-in (family), whether they still work, and their scopes.
    refresh: HashMap<String, (u64, bool, String)>,
    /// Access tokens: their family and whether they still work.
    access: HashMap<String, (u64, bool)>,
    secrets: Vec<String>,
    requests: Vec<Recorded>,
    counter: u64,
    families: u64,
    hold_tokens: bool,
}

fn json_reply(status: u16, body: String) -> Reply {
    Reply {
        status,
        headers: vec![(
            "Content-Type".into(),
            "application/json; charset=utf-8".into(),
        )],
        body,
    }
}

fn form_of(text: &str) -> HashMap<String, String> {
    reqwest::Url::parse(&format!("http://form.test/?{text}"))
        .map(|url| url.query_pairs().into_owned().collect())
        .unwrap_or_default()
}

impl EntraState {
    fn mint(&mut self, kind: &str) -> String {
        self.counter += 1;
        // Characters that change when a URL or a form encodes them, so a leak in either
        // spelling is found.
        let token = match kind {
            "code" => format!("M.C5_code~{}+z/Q=", self.counter),
            "access" => format!("EwB.access~{}+z/Q=", self.counter),
            _ => format!("M.R3_refresh~{}+z/Q=", self.counter),
        };
        self.secrets.push(token.clone());
        token
    }

    fn refuse(status: u16, error: &str, code: u32) -> Reply {
        json_reply(
            status,
            format!(
                "{{\"error\":\"{error}\",\"error_description\":\"AADSTS{code}: a description nobody should see. Trace ID: 0000\",\"error_codes\":[{code}],\"timestamp\":\"2026-01-01 00:00:00Z\"}}"
            ),
        )
    }

    fn scope_text(&self, asked: &str) -> String {
        if let Some(granted) = &self.quirks.granted_scopes {
            return granted.clone();
        }
        // offline_access is never named in the answer.
        let scopes: Vec<String> = asked
            .split(' ')
            .filter(|scope| !scope.is_empty() && *scope != "offline_access")
            .map(|scope| match self.quirks.scope_form {
                ScopeForm::Prefixed => scope.to_string(),
                ScopeForm::Bare => scope
                    .strip_prefix("https://graph.microsoft.com/")
                    .unwrap_or(scope)
                    .to_string(),
                ScopeForm::OtherCase => scope.to_ascii_lowercase(),
            })
            .collect();
        scopes.join(" ")
    }

    fn grant(&mut self, family: u64, scope: &str, refresh: bool) -> Reply {
        let access = self.mint("access");
        self.access.insert(access.clone(), (family, true));
        let mut fields = vec![
            "\"token_type\":\"Bearer\"".to_string(),
            format!("\"scope\":\"{}\"", self.scope_text(scope)),
            format!("\"expires_in\":{}", self.quirks.expires_in.unwrap_or(3600)),
            format!("\"access_token\":\"{access}\""),
        ];
        if refresh && !self.quirks.no_refresh_token {
            let token = self.mint("refresh");
            self.refresh
                .insert(token.clone(), (family, true, scope.to_string()));
            fields.push(format!("\"refresh_token\":\"{token}\""));
        }
        json_reply(200, format!("{{{}}}", fields.join(",")))
    }

    fn end_family(&mut self, family: u64) {
        for entry in self.refresh.values_mut() {
            if entry.0 == family {
                entry.1 = false;
            }
        }
        for entry in self.access.values_mut() {
            if entry.0 == family {
                entry.1 = false;
            }
        }
    }

    fn handle(&mut self, request: &Recorded) -> Reply {
        let form = form_of(&request.body);
        let field = |name: &str| form.get(name).cloned().unwrap_or_default();
        for name in ["code", "code_verifier", "refresh_token", "client_secret"] {
            let sent = field(name);
            if !sent.is_empty() && !self.secrets.contains(&sent) {
                self.secrets.push(sent);
            }
        }
        let Some(tenant) = request
            .path
            .strip_prefix('/')
            .and_then(|rest| rest.strip_suffix("/oauth2/v2.0/token"))
        else {
            return Reply::new(404);
        };
        if request.method != "POST" {
            return Reply::new(405);
        }
        // A public client has no secret: one sent is refused.
        if form.contains_key("client_secret") || form.contains_key("client_assertion") {
            return Self::refuse(401, "invalid_client", 700025);
        }
        if field("client_id") != MS_CLIENT_ID {
            return Self::refuse(400, "unauthorized_client", 700016);
        }
        if let Some((status, error, code)) = self.quirks.refuse_with.clone() {
            return Self::refuse(status, &error, code);
        }
        match field("grant_type").as_str() {
            "authorization_code" => {
                let verifier = field("code_verifier");
                let challenge =
                    crate::calendar_sync::oauth::base64url(&Sha256::digest(verifier.as_bytes()));
                let redirect = field("redirect_uri");
                let Some(code) = self.codes.get_mut(&field("code")) else {
                    return Self::refuse(400, "invalid_grant", 70000);
                };
                let good = !code.used
                    && code.tenant == tenant
                    && code.redirect_uri == redirect
                    && code.challenge == challenge;
                code.used = true;
                if !good {
                    return Self::refuse(400, "invalid_grant", 70000);
                }
                let scope = code.scope.clone();
                self.families += 1;
                let family = self.families;
                self.grant(family, &scope, true)
            }
            "refresh_token" => {
                let sent = field("refresh_token");
                match self.refresh.get(&sent).cloned() {
                    Some((family, true, scope)) => {
                        // Every renewal rotates the refresh token.
                        if !self.quirks.lenient_rotation
                            && let Some(entry) = self.refresh.get_mut(&sent)
                        {
                            entry.1 = false;
                        }
                        self.grant(family, &scope, true)
                    }
                    Some((family, false, _)) => {
                        // A replaced token used again: the whole sign-in ends.
                        self.end_family(family);
                        Self::refuse(400, "invalid_grant", 70000)
                    }
                    None => Self::refuse(400, "invalid_grant", 9002313),
                }
            }
            _ => Self::refuse(400, "unsupported_grant_type", 70003),
        }
    }
}

/// The Microsoft identity platform's token endpoint, and the consent page as methods a test
/// calls in the browser's place. Stops when dropped.
pub struct FakeEntra {
    address: SocketAddr,
    state: Arc<Mutex<EntraState>>,
    stop: Arc<AtomicBool>,
}

impl FakeEntra {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let address = listener.local_addr().expect("the listener's address");
        let state = Arc::new(Mutex::new(EntraState::default()));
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
                        state.hold_tokens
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

    fn state(&self) -> MutexGuard<'_, EntraState> {
        self.state.lock().unwrap_or_else(|lock| lock.into_inner())
    }

    pub fn address(&self) -> SocketAddr {
        self.address
    }

    /// The service's origin under [`LOGIN_HOST`].
    pub fn url(&self) -> String {
        format!("http://{LOGIN_HOST}:{}", self.address.port())
    }

    pub fn quirks(&self, change: impl FnOnce(&mut EntraQuirks)) {
        change(&mut self.state().quirks);
    }

    /// The consent page, agreed to: checks the authorization request as the service would and
    /// returns the address the browser is sent back to, with a code.
    pub fn consent(&self, authorization_url: &str) -> String {
        let client = Self::parameters(authorization_url)
            .get("client_id")
            .cloned()
            .unwrap_or_default();
        assert_eq!(client, MS_CLIENT_ID);
        self.consent_as(authorization_url)
    }

    /// [`FakeEntra::consent`] for any app registration: the page doesn't know them, only the
    /// token endpoint does.
    pub fn consent_as(&self, authorization_url: &str) -> String {
        let url = reqwest::Url::parse(authorization_url).expect("an authorization address");
        let query: HashMap<String, String> = url.query_pairs().into_owned().collect();
        let field = |name: &str| query.get(name).cloned().unwrap_or_default();
        let tenant = url
            .path()
            .strip_prefix('/')
            .and_then(|rest| rest.strip_suffix("/oauth2/v2.0/authorize"))
            .expect("an authorize path with a tenant")
            .to_string();
        assert_eq!(field("response_type"), "code");
        assert!(!field("client_id").is_empty());
        assert_eq!(field("code_challenge_method"), "S256");
        assert_eq!(field("code_challenge").len(), 43);
        assert_eq!(field("prompt"), "select_account");
        assert!(field("state").len() >= 43);
        assert!(!query.contains_key("client_secret"));
        let scope = field("scope");
        for needed in ["offline_access", CALENDARS_SCOPE, USER_SCOPE] {
            assert!(scope.split(' ').any(|one| one == needed), "{scope}");
        }
        let redirect_uri = field("redirect_uri");
        assert!(
            redirect_uri.starts_with("http://127.0.0.1:"),
            "{redirect_uri}"
        );
        let mut state = self.state();
        let code = state.mint("code");
        state.codes.insert(
            code.clone(),
            Code {
                tenant,
                redirect_uri: redirect_uri.clone(),
                challenge: field("code_challenge"),
                scope,
                used: false,
            },
        );
        let mut back = reqwest::Url::parse(&redirect_uri).expect("a redirect address");
        back.query_pairs_mut()
            .append_pair("code", &code)
            .append_pair("state", &field("state"))
            .append_pair("session_state", "fake-session");
        back.into()
    }

    /// The consent page ending in an error: the address the browser is sent back to, with
    /// `error` and an `error_description` that starts with the AADSTS code.
    pub fn refuse(&self, authorization_url: &str, error: &str, code: u32) -> String {
        let query = Self::parameters(authorization_url);
        let mut back = reqwest::Url::parse(&query["redirect_uri"]).expect("a redirect address");
        back.query_pairs_mut()
            .append_pair("error", error)
            .append_pair(
                "error_description",
                &format!("AADSTS{code}: hostile <b>text</b> nobody should see"),
            )
            .append_pair("state", &query["state"]);
        back.into()
    }

    pub fn parameters(authorization_url: &str) -> HashMap<String, String> {
        reqwest::Url::parse(authorization_url)
            .expect("an authorization address")
            .query_pairs()
            .into_owned()
            .collect()
    }

    /// Whether `token` is an access token that still works.
    pub fn accepts(&self, token: &str) -> bool {
        accepts(&self.state, token)
    }

    /// Every access token stops working, as when its hour is over.
    pub fn expire_access_tokens(&self) {
        self.state()
            .access
            .values_mut()
            .for_each(|entry| entry.1 = false);
    }

    /// Every refresh token stops working (consent removed).
    pub fn withdraw_refresh_tokens(&self) {
        self.state()
            .refresh
            .values_mut()
            .for_each(|entry| entry.1 = false);
    }

    pub fn live_refresh_tokens(&self) -> Vec<String> {
        let mut live: Vec<String> = self
            .state()
            .refresh
            .iter()
            .filter(|(_, entry)| entry.1)
            .map(|(token, _)| token.clone())
            .collect();
        live.sort();
        live
    }

    pub fn hold_token_answers(&self, hold: bool) {
        self.state().hold_tokens = hold;
    }

    pub fn requests(&self) -> Vec<Recorded> {
        self.state().requests.clone()
    }

    /// How many token requests of `grant_type` came.
    pub fn token_calls(&self, grant_type: &str) -> usize {
        self.requests()
            .iter()
            .filter(|request| {
                form_of(&request.body).get("grant_type").map(String::as_str) == Some(grant_type)
            })
            .count()
    }

    /// Every code, token and verifier this service handed out or was sent.
    pub fn secrets(&self) -> Vec<String> {
        self.state().secrets.clone()
    }
}

fn accepts(state: &Mutex<EntraState>, token: &str) -> bool {
    state
        .lock()
        .unwrap_or_else(|lock| lock.into_inner())
        .access
        .get(token)
        .is_some_and(|entry| entry.1)
}

impl Drop for FakeEntra {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
    }
}

// ---------------------------------------------------------------------------------------------
// Graph

/// How `/me/events/{id}/calendar` answers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum CalendarAnswer {
    /// The calendar the event is in, with the id `/me/calendars` lists.
    #[default]
    Normal,
    /// The calendar's id in another form, for every event (A23 wrong).
    OtherIdForm,
    /// 404 for every event (A23 wrong).
    NotFoundEverywhere,
    /// The id of another listed calendar for every event (A23 wrong in the one way the located
    /// check can't see from a single answer: only the anchor shows it).
    AnotherListedCalendar,
    /// 500.
    Failing,
}

/// How an event in Deleted Items answers `/calendar`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DeletedItemsAnswer {
    /// 404 `ErrorItemNotFound` (what Mosaic assumes, A23).
    #[default]
    NotFound,
    /// 404 with another code.
    NotFoundOtherCode,
    /// 200 with the id of the Deleted Items folder, which is no calendar.
    FolderId,
}

/// One failure, used once.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GraphFault {
    /// This status, with a `Retry-After` header if given.
    Status(u16, Option<String>),
    /// This status with a Graph error body naming `code`.
    Error(u16, String),
    /// A complete answer whose JSON stops half way.
    Cut,
}

/// Ways the fake Graph differs from what is assumed, or fails.
#[derive(Debug, Clone, Default)]
pub struct GraphQuirks {
    pub calendar_answer: CalendarAnswer,
    pub deleted_items: DeletedItemsAnswer,
    /// `/me/events/{id}` and `/calendar` answer 404 for series masters (one type only).
    pub masters_not_found: bool,
    /// A calendar-scoped GET of an event (and of its instances) answers wherever the event is
    /// in the mailbox: in another calendar or in Deleted Items (A23 says it may or may not 404).
    pub scoped_get_anywhere: bool,
    /// Calendars per page of `/me/calendars`; 0: all on one.
    pub calendar_page_size: usize,
    /// This page of `/me/calendars` (from 0) answers 500.
    pub failing_calendar_page: Option<usize>,
    /// Calendars that answer this status on their delta, listings and instances.
    pub unreadable: HashMap<String, u16>,
    /// Paging links start with this instead of the service's own `http://host:port/v1.0`.
    pub link_base: Option<String>,
    /// `If-Match` is not checked.
    pub ignore_if_match: bool,
    /// The status of a lost conditional write (412 normally, or 409).
    pub conflict_status: Option<u16>,
    /// The extended-property lookup answers 500.
    pub lookup_fails: bool,
    /// The extended-property lookup answers a page that claims more but has no link.
    pub lookup_truncated: bool,
    /// `originalStart` is written with this zone's offset instead of `Z`.
    pub original_start_zone: Option<Tz>,
    /// The full listing leaves out this series (the A9 cross-check).
    pub listing_omits: Option<String>,
    /// A master's change key moves when one of its occurrences changes (unknown, A12).
    pub master_moves_with_occurrences: bool,
    /// Items per page of listings and delta, when `Prefer: odata.maxpagesize` says nothing.
    pub page_size: Option<usize>,
    /// Every series' instance listing goes on with this many more occurrences after its own:
    /// a series with more occurrences than Mosaic reads, without storing that many.
    pub extra_instances: usize,
}

#[derive(Debug, Clone)]
struct GEvent {
    id: String,
    /// `None`: in Deleted Items.
    calendar: Option<String>,
    /// The fields as written (Graph's write form: wall times and a zone name).
    fields: Map<String, Value>,
    change: u64,
    modified: DateTime<Utc>,
    ical_uid: String,
    /// A rebuild of the occurrences (after a change of times) gives them new ids.
    generation: u32,
    /// Original starts (UTC) of deleted occurrences.
    deleted: BTreeSet<DateTime<Utc>>,
    /// Edited occurrences by original start: their changed fields and change counter.
    exceptions: BTreeMap<DateTime<Utc>, (Map<String, Value>, u64)>,
    /// Occurrences whose `originalStart` Graph names wrongly, by how far off it is.
    shifted: BTreeMap<DateTime<Utc>, Duration>,
}

#[derive(Debug, Clone)]
struct GCalendar {
    id: String,
    name: String,
    can_edit: bool,
    owner: String,
}

#[derive(Debug, Clone)]
enum Change {
    Touched(String),
    /// Ids gone from the calendar, each with the start that puts it in a delta window or not
    /// (`None`: in every window). A delta reports each one whose start is in its window.
    Gone(Vec<(String, Option<DateTime<Utc>>)>),
}

struct GraphState {
    port: u16,
    calendars: Vec<GCalendar>,
    events: BTreeMap<String, GEvent>,
    /// Changes by sequence number, per calendar.
    log: Vec<(u64, String, Change)>,
    seq: u64,
    /// Delta tokens below this per calendar answer 410.
    expired_below: HashMap<String, u64>,
    transactions: HashMap<String, String>,
    counter: u64,
    quirks: GraphQuirks,
    faults: VecDeque<(Option<String>, Option<String>, GraphFault)>,
    requests: Vec<Recorded>,
    now: Option<DateTime<Utc>>,
    me: (String, String, String),
    entra: Arc<Mutex<EntraState>>,
}

fn graph_error(status: u16, code: &str) -> Reply {
    json_reply(
        status,
        json!({"error": {"code": code, "message": "a message nobody should see", "innerError": {"date": "2026-01-01T00:00:00", "request-id": "0000"}}})
            .to_string(),
    )
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(byte) = text
                .get(index + 1..index + 3)
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            out.push(byte);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A Graph `dateTimeTimeZone` as an instant: its wall time in its zone.
fn instant_of(value: &Value) -> Option<DateTime<Utc>> {
    let wall =
        NaiveDateTime::parse_from_str(value.get("dateTime")?.as_str()?, "%Y-%m-%dT%H:%M:%S%.f")
            .ok()?;
    let zone: Tz = zones::iana_of(
        value
            .get("timeZone")
            .and_then(Value::as_str)
            .unwrap_or("UTC"),
    )?
    .parse()
    .ok()?;
    zone.from_local_datetime(&wall)
        .earliest()
        .map(|time| time.with_timezone(&Utc))
}

fn utc_value(instant: DateTime<Utc>) -> Value {
    json!({"dateTime": instant.format("%Y-%m-%dT%H:%M:%S.0000000").to_string(), "timeZone": "UTC"})
}

fn http_date(instant: DateTime<Utc>) -> String {
    instant.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn strip_html(text: &str) -> String {
    let mut out = String::new();
    let mut inside = false;
    for c in text.chars() {
        match c {
            '<' => inside = true,
            '>' => inside = false,
            c if !inside => out.push(c),
            _ => {}
        }
    }
    // Graph's conversion ends with a line break.
    format!("{}\r\n", out.trim())
}

const GRAPH_DAYS: [&str; 7] = [
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
    "sunday",
];

fn weekday_index(name: &str) -> Option<u32> {
    GRAPH_DAYS
        .iter()
        .position(|day| *day == name)
        .map(|index| index as u32)
}

/// The original starts of a series' occurrences up to `until`, as Graph is assumed to expand
/// its patterns: in the recurrence's own zone, weeks from `firstDayOfWeek` (Sunday when it is
/// not given, A28), `endDate` inclusive.
fn expand(fields: &Map<String, Value>, until: NaiveDate) -> Vec<DateTime<Utc>> {
    let Some(recurrence) = fields.get("recurrence").filter(|value| !value.is_null()) else {
        return Vec::new();
    };
    let pattern = &recurrence["pattern"];
    let range = &recurrence["range"];
    let all_day = fields.get("isAllDay").and_then(Value::as_bool) == Some(true);
    let Some(start) = fields.get("start") else {
        return Vec::new();
    };
    let Some(wall) = start
        .get("dateTime")
        .and_then(Value::as_str)
        .and_then(|text| NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M:%S%.f").ok())
    else {
        return Vec::new();
    };
    let zone: Tz = start
        .get("timeZone")
        .and_then(Value::as_str)
        .and_then(zones::iana_of)
        .and_then(|name| name.parse().ok())
        .unwrap_or(Tz::UTC);
    let Some(first) = range
        .get("startDate")
        .and_then(Value::as_str)
        .and_then(|text| NaiveDate::parse_from_str(text, "%Y-%m-%d").ok())
    else {
        return Vec::new();
    };
    let interval = pattern
        .get("interval")
        .and_then(Value::as_i64)
        .unwrap_or(1)
        .max(1);
    let days: Vec<u32> = pattern
        .get("daysOfWeek")
        .and_then(Value::as_array)
        .map(|all| {
            all.iter()
                .filter_map(|day| day.as_str().and_then(weekday_index))
                .collect()
        })
        .unwrap_or_default();
    let week_start = pattern
        .get("firstDayOfWeek")
        .and_then(Value::as_str)
        .and_then(weekday_index)
        .unwrap_or(6);
    let day_of_month = pattern
        .get("dayOfMonth")
        .and_then(Value::as_u64)
        .unwrap_or(0) as u32;
    let month = pattern.get("month").and_then(Value::as_u64).unwrap_or(0) as u32;
    let index = pattern
        .get("index")
        .and_then(Value::as_str)
        .unwrap_or("first");
    let end = match range.get("type").and_then(Value::as_str) {
        Some("endDate") => range
            .get("endDate")
            .and_then(Value::as_str)
            .and_then(|text| NaiveDate::parse_from_str(text, "%Y-%m-%d").ok()),
        _ => None,
    };
    let count = match range.get("type").and_then(Value::as_str) {
        Some("numbered") => range.get("numberOfOccurrences").and_then(Value::as_u64),
        _ => None,
    };
    let begin_of_week = |date: NaiveDate| {
        let offset = (date.weekday().num_days_from_monday() + 7 - week_start) % 7;
        date - Duration::days(offset.into())
    };
    let months = |date: NaiveDate| {
        (date.year() - first.year()) as i64 * 12 + date.month() as i64 - first.month() as i64
    };
    let relative = |date: NaiveDate| {
        if !days.contains(&date.weekday().num_days_from_monday()) {
            return false;
        }
        let nth = (date.day() - 1) / 7;
        let last = (date + Duration::days(7)).month() != date.month();
        match index {
            "first" => nth == 0,
            "second" => nth == 1,
            "third" => nth == 2,
            "fourth" => nth == 3,
            "last" => last,
            _ => false,
        }
    };
    let matches = |date: NaiveDate| match pattern.get("type").and_then(Value::as_str) {
        Some("daily") => (date - first).num_days() % interval == 0,
        Some("weekly") => {
            days.contains(&date.weekday().num_days_from_monday())
                && ((begin_of_week(date) - begin_of_week(first)).num_days() / 7) % interval == 0
        }
        Some("absoluteMonthly") => date.day() == day_of_month && months(date) % interval == 0,
        Some("relativeMonthly") => relative(date) && months(date) % interval == 0,
        Some("absoluteYearly") => {
            date.month() == month
                && date.day() == day_of_month
                && (date.year() - first.year()) as i64 % interval == 0
        }
        Some("relativeYearly") => {
            date.month() == month
                && relative(date)
                && (date.year() - first.year()) as i64 % interval == 0
        }
        _ => false,
    };
    let mut found = Vec::new();
    let mut date = first;
    while date <= until && found.len() < 30_000 {
        if end.is_some_and(|end| date > end)
            || count.is_some_and(|count| found.len() as u64 >= count)
        {
            break;
        }
        if matches(date) {
            let instant = if all_day {
                Utc.from_utc_datetime(&date.and_time(NaiveTime::MIN))
            } else {
                match zone
                    .from_local_datetime(&date.and_time(wall.time()))
                    .earliest()
                {
                    Some(time) => time.with_timezone(&Utc),
                    None => {
                        date = date.succ_opt().unwrap_or(date);
                        continue;
                    }
                }
            };
            found.push(instant);
        }
        let Some(next) = date.succ_opt() else { break };
        date = next;
    }
    found
}

/// The fields that change an event's times or repeat rule.
const TIMING: [&str; 4] = ["start", "end", "isAllDay", "recurrence"];

impl GraphState {
    fn now(&self) -> DateTime<Utc> {
        self.now.unwrap_or_else(Utc::now)
    }

    fn base(&self, host: &str) -> String {
        self.quirks
            .link_base
            .clone()
            .unwrap_or_else(|| format!("http://{host}/v1.0"))
    }

    fn record(&mut self, calendar: &str, change: Change) {
        self.seq += 1;
        self.log.push((self.seq, calendar.to_string(), change));
    }

    fn mint_id(&mut self, prefix: &str) -> String {
        self.counter += 1;
        // Shaped like an immutable id, with characters a path must encode.
        format!("AAMk{prefix}{:04}-x/y+z=", self.counter)
    }

    fn change_key(change: u64) -> String {
        format!("CK{change:06}")
    }

    fn page_size(&self, request: &Recorded) -> usize {
        request
            .header("prefer")
            .and_then(|prefer| {
                prefer
                    .split(',')
                    .find_map(|part| part.trim().strip_prefix("odata.maxpagesize="))
                    .and_then(|size| size.parse().ok())
            })
            .or(self.quirks.page_size)
            .unwrap_or(50)
            .max(1)
    }

    fn duration(event: &GEvent) -> Duration {
        match (
            event.fields.get("start").and_then(instant_of),
            event.fields.get("end").and_then(instant_of),
        ) {
            (Some(start), Some(end)) => end - start,
            _ => Duration::zero(),
        }
    }

    fn kind(event: &GEvent) -> &'static str {
        if event
            .fields
            .get("recurrence")
            .is_some_and(|value| !value.is_null())
        {
            "seriesMaster"
        } else {
            "singleInstance"
        }
    }

    fn occurrence_id(event: &GEvent, start: DateTime<Utc>) -> String {
        format!(
            "{}_occ{}_{}",
            event.id,
            event.generation,
            start.format("%Y%m%dT%H%M%S")
        )
    }

    /// The event and the original start an occurrence id names, when it names one that exists
    /// now (an id from before a rebuild names nothing).
    fn occurrence(&self, id: &str) -> Option<(String, DateTime<Utc>)> {
        let (master, rest) = id.rsplit_once("_occ")?;
        let (generation, stamp) = rest.split_once('_')?;
        let event = self.events.get(master)?;
        if generation.parse::<u32>().ok()? != event.generation {
            return None;
        }
        let start = NaiveDateTime::parse_from_str(stamp, "%Y%m%dT%H%M%S")
            .ok()?
            .and_utc();
        self.instants(event)
            .contains(&start)
            .then(|| (master.to_string(), start))
    }

    fn horizon_end(&self) -> NaiveDate {
        (self.now() + Duration::days(366 * 7)).date_naive()
    }

    /// Every original start of a series (not deleted ones excluded).
    fn instants(&self, event: &GEvent) -> Vec<DateTime<Utc>> {
        expand(&event.fields, self.horizon_end())
    }

    fn original_start_text(&self, start: DateTime<Utc>) -> String {
        match self.quirks.original_start_zone {
            Some(zone) => start.with_timezone(&zone).to_rfc3339(),
            None => start.format("%Y-%m-%dT%H:%M:%SZ").to_string(),
        }
    }

    fn calendar_of_id(&self, id: &str) -> Option<&GCalendar> {
        self.calendars.iter().find(|calendar| calendar.id == id)
    }

    /// An event as Graph answers it (`Prefer: outlook.timezone="UTC"`, text bodies).
    fn render(&self, event: &GEvent, text_body: bool) -> Value {
        let mut out = event.fields.clone();
        let all_day = out.get("isAllDay").and_then(Value::as_bool) == Some(true);
        for name in ["start", "end"] {
            if let Some(value) = out.get(name).cloned() {
                let rendered = if all_day {
                    let date = value
                        .get("dateTime")
                        .and_then(Value::as_str)
                        .and_then(|text| text.get(..10))
                        .unwrap_or_default()
                        .to_string();
                    json!({"dateTime": format!("{date}T00:00:00.0000000"), "timeZone": "UTC"})
                } else {
                    instant_of(&value).map(utc_value).unwrap_or(value.clone())
                };
                out.insert(name.into(), rendered);
            }
        }
        let zone = event
            .fields
            .get("start")
            .and_then(|start| start.get("timeZone"))
            .cloned()
            .unwrap_or(json!("UTC"));
        out.insert("originalStartTimeZone".into(), zone.clone());
        out.insert("originalEndTimeZone".into(), zone);
        if text_body
            && let Some(body) = out.get_mut("body")
            && body.get("contentType").and_then(Value::as_str) == Some("html")
        {
            let content = body
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or_default();
            *body = json!({"contentType": "text", "content": strip_html(content)});
        }
        out.insert("id".into(), json!(event.id));
        out.insert("changeKey".into(), json!(Self::change_key(event.change)));
        out.insert(
            "@odata.etag".into(),
            json!(format!("W/\"{}\"", Self::change_key(event.change))),
        );
        out.insert("iCalUId".into(), json!(event.ical_uid));
        out.insert("type".into(), json!(Self::kind(event)));
        out.insert(
            "lastModifiedDateTime".into(),
            json!(
                event
                    .modified
                    .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
            ),
        );
        out.entry("isCancelled").or_insert(json!(false));
        out.entry("isOnlineMeeting").or_insert(json!(false));
        out.entry("isOrganizer").or_insert(json!(true));
        out.entry("organizer")
            .or_insert(json!({"emailAddress": {"name": "Owner", "address": self.me.1}}));
        out.entry("attendees").or_insert(json!([]));
        out.entry("recurrence").or_insert(Value::Null);
        Value::Object(out)
    }

    /// One occurrence or edited occurrence as Graph answers it.
    fn render_occurrence(&self, event: &GEvent, start: DateTime<Utc>, text_body: bool) -> Value {
        let master = self.render(event, text_body);
        let mut out = master.as_object().cloned().unwrap_or_default();
        out.remove("recurrence");
        let duration = Self::duration(event);
        let all_day = out.get("isAllDay").and_then(Value::as_bool) == Some(true);
        let (mut begin, mut finish) = (utc_value(start), utc_value(start + duration));
        if all_day {
            begin = json!({"dateTime": start.format("%Y-%m-%dT00:00:00.0000000").to_string(), "timeZone": "UTC"});
            finish = json!({"dateTime": (start + duration).format("%Y-%m-%dT00:00:00.0000000").to_string(), "timeZone": "UTC"});
        }
        out.insert("start".into(), begin);
        out.insert("end".into(), finish);
        let mut change = format!("{}-o", Self::change_key(event.change));
        let mut kind = "occurrence";
        if let Some((fields, counter)) = event.exceptions.get(&start) {
            kind = "exception";
            change = format!("{}-x{counter}", Self::change_key(event.change));
            for (name, value) in fields {
                let value = match name.as_str() {
                    "start" | "end" if !all_day => {
                        instant_of(value).map(utc_value).unwrap_or(value.clone())
                    }
                    _ => value.clone(),
                };
                out.insert(name.clone(), value);
            }
        }
        out.insert("id".into(), json!(Self::occurrence_id(event, start)));
        out.insert("type".into(), json!(kind));
        out.insert("seriesMasterId".into(), json!(event.id));
        let named = start
            + event
                .shifted
                .get(&start)
                .copied()
                .unwrap_or_else(Duration::zero);
        out.insert(
            "originalStart".into(),
            json!(self.original_start_text(named)),
        );
        out.insert("changeKey".into(), json!(change));
        out.insert("@odata.etag".into(), json!(format!("W/\"{change}\"")));
        Value::Object(out)
    }

    /// The live (not deleted) occurrences of a series whose start is in `[from, to)`.
    fn live_occurrences(
        &self,
        event: &GEvent,
        from: DateTime<Utc>,
        to: DateTime<Utc>,
    ) -> Vec<DateTime<Utc>> {
        self.instants(event)
            .into_iter()
            .filter(|start| *start >= from && *start < to && !event.deleted.contains(start))
            .collect()
    }

    /// The start of a single event, as a delta window places it.
    fn single_start(event: &GEvent) -> Option<DateTime<Utc>> {
        event.fields.get("start").and_then(|start| {
            if event.fields.get("isAllDay").and_then(Value::as_bool) == Some(true) {
                start
                    .get("dateTime")
                    .and_then(Value::as_str)
                    .and_then(|text| NaiveDate::parse_from_str(text.get(..10)?, "%Y-%m-%d").ok())
                    .map(|date| Utc.from_utc_datetime(&date.and_time(NaiveTime::MIN)))
            } else {
                instant_of(start)
            }
        })
    }

    /// What a calendar view holds of an event, as `@removed` names it when the event leaves:
    /// a single by its id, a series by its live occurrences (never by its master, which a
    /// calendar view doesn't list).
    fn view_entries(&self, event: &GEvent) -> Vec<(String, Option<DateTime<Utc>>)> {
        if Self::kind(event) == "singleInstance" {
            return vec![(event.id.clone(), Self::single_start(event))];
        }
        let from = self.now() - Duration::days(3650);
        let to = self.now() + Duration::days(3650);
        self.live_occurrences(event, from, to)
            .into_iter()
            .map(|start| (Self::occurrence_id(event, start), Some(start)))
            .collect()
    }

    /// What a delta page lists for one event in the window: the single, or the occurrences.
    fn delta_items(&self, event: &GEvent, from: DateTime<Utc>, to: DateTime<Utc>) -> Vec<Value> {
        if Self::kind(event) == "singleInstance" {
            return match Self::single_start(event) {
                Some(start) if start >= from && start < to => vec![json!({
                    "id": event.id, "type": "singleInstance", "changeKey": Self::change_key(event.change)
                })],
                _ => Vec::new(),
            };
        }
        self.live_occurrences(event, from, to)
            .into_iter()
            .map(|start| {
                let kind = if event.exceptions.contains_key(&start) { "exception" } else { "occurrence" };
                json!({"id": Self::occurrence_id(event, start), "type": kind, "seriesMasterId": event.id})
            })
            .collect()
    }

    fn calendar_events(&self, calendar: &str) -> Vec<&GEvent> {
        self.events
            .values()
            .filter(|event| event.calendar.as_deref() == Some(calendar))
            .collect()
    }

    fn page(
        &self,
        host: &str,
        path: &str,
        items: Vec<Value>,
        offset: usize,
        size: usize,
        extra: &str,
    ) -> Value {
        let end = (offset + size).min(items.len());
        let mut out = json!({"value": items[offset.min(items.len())..end].to_vec()});
        if end < items.len() {
            out["@odata.nextLink"] =
                json!(format!("{}{path}?$skiptoken={end}{extra}", self.base(host)));
        }
        out
    }

    fn handle(&mut self, request: &Recorded) -> Reply {
        let query = form_of(&request.query);
        let param = |name: &str| query.get(name).cloned();
        let Some(path) = request.path.strip_prefix("/v1.0") else {
            return graph_error(400, "BadRequest");
        };
        let segments: Vec<String> = path
            .split('/')
            .filter(|part| !part.is_empty())
            .map(percent_decode)
            .collect();
        let parts: Vec<&str> = segments.iter().map(String::as_str).collect();
        // Every request carries a token the sign-in service gave out and that still works.
        let token = request
            .header("authorization")
            .and_then(|value| value.strip_prefix("Bearer "))
            .unwrap_or_default();
        if !accepts(&self.entra, token) {
            return graph_error(401, "InvalidAuthenticationToken");
        }
        let text_body = request
            .header("prefer")
            .is_some_and(|prefer| prefer.contains("outlook.body-content-type=\"text\""));
        let host = request.host.clone();
        let skip: usize = param("$skiptoken")
            .and_then(|token| token.parse().ok())
            .unwrap_or(0);
        let size = self.page_size(request);
        let unreadable = |calendar: &str| self.quirks.unreadable.get(calendar).copied();
        match (request.method.as_str(), parts.as_slice()) {
            ("GET", ["me"]) => json_reply(
                200,
                json!({"id": self.me.0, "mail": self.me.1, "userPrincipalName": self.me.2, "displayName": "Owner"}).to_string(),
            ),
            ("GET", ["me", "calendars"]) => {
                let per_page = if self.quirks.calendar_page_size == 0 {
                    usize::MAX / 2
                } else {
                    self.quirks.calendar_page_size
                };
                let page_index = skip / per_page.max(1);
                if self.quirks.failing_calendar_page == Some(page_index) {
                    return graph_error(500, "InternalServerError");
                }
                let items: Vec<Value> = self
                    .calendars
                    .iter()
                    .map(|calendar| {
                        json!({"id": calendar.id, "name": calendar.name, "hexColor": "#3a87ad", "canEdit": calendar.can_edit,
                               "owner": {"name": "Owner", "address": calendar.owner}})
                    })
                    .collect();
                json_reply(200, self.page(&host, "/me/calendars", items, skip, per_page, "").to_string())
            }
            ("GET", ["me", "calendars", calendar, "events"]) => {
                if self.calendar_of_id(calendar).is_none() {
                    return graph_error(404, "ErrorItemNotFound");
                }
                if let Some(status) = unreadable(calendar) {
                    return graph_error(status, "ErrorAccessDenied");
                }
                let filter = param("$filter").unwrap_or_default();
                let mut events: Vec<&GEvent> = self.calendar_events(calendar);
                let mut extra = String::new();
                if let Some(rest) = filter.strip_prefix("lastModifiedDateTime ge ") {
                    let Ok(since) = DateTime::parse_from_rfc3339(rest.trim()) else {
                        return graph_error(400, "BadRequest");
                    };
                    events.retain(|event| event.modified >= since);
                    extra = format!("&$filter={}", urlencode(&filter));
                } else if filter.starts_with("singleValueExtendedProperties/Any(") {
                    if self.quirks.lookup_fails {
                        return graph_error(500, "InternalServerError");
                    }
                    let wanted = filter
                        .split("ep/value eq '")
                        .nth(1)
                        .and_then(|rest| rest.split('\'').next())
                        .unwrap_or_default()
                        .to_string();
                    events.retain(|event| {
                        event
                            .fields
                            .get("singleValueExtendedProperties")
                            .and_then(Value::as_array)
                            .is_some_and(|all| all.iter().any(|property| {
                                property.get("value").and_then(Value::as_str) == Some(wanted.as_str())
                                    && property.get("id").and_then(Value::as_str).is_some_and(|id| id.ends_with("Name MosaicUid"))
                            }))
                    });
                    if self.quirks.lookup_truncated {
                        return json_reply(200, "{\"value\":[".to_string());
                    }
                    extra = format!("&$filter={}", urlencode(&filter));
                } else if !filter.is_empty() {
                    return graph_error(400, "BadRequest");
                }
                if let Some(omitted) = &self.quirks.listing_omits {
                    events.retain(|event| &event.id != omitted);
                }
                let items: Vec<Value> = events
                    .iter()
                    .map(|event| {
                        json!({"id": event.id, "changeKey": Self::change_key(event.change), "type": Self::kind(event),
                               "lastModifiedDateTime": event.modified.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)})
                    })
                    .collect();
                let top: Option<usize> = param("$top").and_then(|top| top.parse().ok());
                let size = top.map_or(size, |top| top.min(size));
                let mut answer = self.page(&host, &format!("/me/calendars/{}/events", urlencode(calendar)), items, skip, size, &extra);
                if top.is_some() {
                    answer.as_object_mut().map(|object| object.remove("@odata.nextLink"));
                }
                json_reply(200, answer.to_string())
            }
            ("GET", ["me", "calendars", calendar, "calendarView", "delta"]) => {
                if self.calendar_of_id(calendar).is_none() {
                    return graph_error(404, "ErrorItemNotFound");
                }
                if let Some(status) = unreadable(calendar) {
                    return graph_error(status, "ErrorAccessDenied");
                }
                self.delta(&host, calendar, &query, size)
            }
            ("GET", ["me", "calendars", calendar, "events", id, "instances"]) => {
                if let Some(status) = unreadable(calendar) {
                    return graph_error(status, "ErrorAccessDenied");
                }
                let anywhere = self.quirks.scoped_get_anywhere;
                let Some(event) = self.events.get(*id).filter(|event| anywhere || event.calendar.as_deref() == Some(*calendar)) else {
                    return graph_error(404, "ErrorItemNotFound");
                };
                let range = |name: &str| {
                    param(name).and_then(|text| {
                        DateTime::parse_from_rfc3339(&text)
                            .ok()
                            .map(|time| time.with_timezone(&Utc))
                            .or_else(|| NaiveDateTime::parse_from_str(&text, "%Y-%m-%dT%H:%M:%S").ok().map(|time| time.and_utc()))
                    })
                };
                let (Some(from), Some(to)) = (range("startDateTime"), range("endDateTime")) else {
                    return graph_error(400, "ErrorInvalidParameter");
                };
                // Only the page asked for is rendered: the rest of the listing is counted.
                let starts = self.live_occurrences(event, from, to);
                let total = starts.len() + self.quirks.extra_instances;
                let items: Vec<Value> = (0..total)
                    .map(|index| {
                        if index < skip || index >= skip + size {
                            Value::Null
                        } else if let Some(start) = starts.get(index) {
                            let full = self.render_occurrence(event, *start, text_body);
                            json!({"id": full["id"], "type": full["type"], "originalStart": full["originalStart"],
                                   "changeKey": full["changeKey"], "@odata.etag": full["@odata.etag"], "isCancelled": false})
                        } else {
                            let extra = index - starts.len();
                            let start = from + Duration::minutes(extra as i64);
                            json!({"id": format!("{}-extra-{extra}", event.id), "type": "occurrence",
                                   "originalStart": start.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
                                   "changeKey": "extra", "isCancelled": false})
                        }
                    })
                    .collect();
                let extra = format!(
                    "&startDateTime={}&endDateTime={}",
                    urlencode(&param("startDateTime").unwrap_or_default()),
                    urlencode(&param("endDateTime").unwrap_or_default())
                );
                json_reply(200, self.page(&host, &format!("/me/calendars/{}/events/{}/instances", urlencode(calendar), urlencode(id)), items, skip, size, &extra).to_string())
            }
            ("GET", ["me", "calendars", calendar, "events", id]) => {
                let anywhere = self.quirks.scoped_get_anywhere;
                if let Some(event) = self.events.get(*id) {
                    if !anywhere && event.calendar.as_deref() != Some(*calendar) {
                        return graph_error(404, "ErrorItemNotFound");
                    }
                    return json_reply(200, self.render(event, text_body).to_string());
                }
                match self.occurrence(id) {
                    Some((master, start)) => {
                        let event = &self.events[&master];
                        if !anywhere && event.calendar.as_deref() != Some(*calendar) {
                            return graph_error(404, "ErrorItemNotFound");
                        }
                        json_reply(200, self.render_occurrence(event, start, text_body).to_string())
                    }
                    None => graph_error(404, "ErrorItemNotFound"),
                }
            }
            ("GET", ["me", "events", id]) => {
                let Some(event) = self.events.get(*id) else {
                    return graph_error(404, "ErrorItemNotFound");
                };
                if self.quirks.masters_not_found && Self::kind(event) == "seriesMaster" {
                    return graph_error(404, "ErrorItemNotFound");
                }
                json_reply(200, json!({"id": event.id, "type": Self::kind(event)}).to_string())
            }
            ("GET", ["me", "events", id, "calendar"]) => {
                let Some(event) = self.events.get(*id) else {
                    return graph_error(404, "ErrorItemNotFound");
                };
                if self.quirks.masters_not_found && Self::kind(event) == "seriesMaster" {
                    return graph_error(404, "ErrorItemNotFound");
                }
                match self.quirks.calendar_answer {
                    CalendarAnswer::Failing => return graph_error(500, "InternalServerError"),
                    CalendarAnswer::NotFoundEverywhere => return graph_error(404, "ErrorItemNotFound"),
                    _ => {}
                }
                let Some(calendar) = &event.calendar else {
                    return match self.quirks.deleted_items {
                        DeletedItemsAnswer::NotFound => graph_error(404, "ErrorItemNotFound"),
                        DeletedItemsAnswer::NotFoundOtherCode => graph_error(404, "ResourceNotFound"),
                        DeletedItemsAnswer::FolderId => json_reply(200, json!({"id": "AAMkDeletedItems-folder"}).to_string()),
                    };
                };
                let id = match self.quirks.calendar_answer {
                    CalendarAnswer::OtherIdForm => {
                        format!("AQMk{}", calendar.trim_start_matches("AAMk"))
                    }
                    CalendarAnswer::AnotherListedCalendar => self
                        .calendars
                        .iter()
                        .find(|listed| &listed.id != calendar)
                        .map_or_else(|| calendar.clone(), |listed| listed.id.clone()),
                    _ => calendar.clone(),
                };
                json_reply(200, json!({"id": id}).to_string())
            }
            ("POST", ["me", "calendars", calendar, "events"]) => self.create(calendar, &request.body, text_body),
            ("PATCH", ["me", "calendars", calendar, "events", id]) => {
                let if_match = request.header("if-match").map(str::to_string);
                self.patch(calendar, id, if_match.as_deref(), &request.body, text_body)
            }
            ("DELETE", ["me", "calendars", calendar, "events", id]) => {
                let if_match = request.header("if-match").map(str::to_string);
                self.delete(calendar, id, if_match.as_deref())
            }
            _ => graph_error(400, "BadRequest"),
        }
    }

    fn delta(
        &mut self,
        host: &str,
        calendar: &str,
        query: &HashMap<String, String>,
        size: usize,
    ) -> Reply {
        let calendar_path = format!("/me/calendars/{}/calendarView/delta", urlencode(calendar));
        // A state token: `<seq>.<from>.<to>`; a page token adds `.<offset>.<new seq>`.
        let (seq, from, to, offset, initial) = if let Some(token) = query.get("$deltatoken") {
            let mut parts = token.split('.');
            let seq: u64 = match parts.next().and_then(|seq| seq.parse().ok()) {
                Some(seq) => seq,
                None => return graph_error(400, "BadRequest"),
            };
            let (Some(from), Some(to)) = (parts.next(), parts.next()) else {
                return graph_error(400, "BadRequest");
            };
            (seq, from.to_string(), to.to_string(), 0usize, false)
        } else if let Some(token) = query.get("$skiptoken") {
            let parts: Vec<&str> = token.split('.').collect();
            let [seq, from, to, offset, initial] = parts.as_slice() else {
                return graph_error(400, "BadRequest");
            };
            (
                seq.parse().unwrap_or(0),
                from.to_string(),
                to.to_string(),
                offset.parse().unwrap_or(0),
                *initial == "i",
            )
        } else {
            let (Some(from), Some(to)) = (query.get("startDateTime"), query.get("endDateTime"))
            else {
                return graph_error(400, "ErrorInvalidParameter");
            };
            (0, from.replace(':', "-"), to.replace(':', "-"), 0, true)
        };
        if !initial && seq < self.expired_below.get(calendar).copied().unwrap_or(0) {
            return graph_error(410, "SyncStateNotFound");
        }
        let instant = |text: &str| {
            NaiveDateTime::parse_from_str(
                &text.replace('-', ":").replacen(':', "-", 2),
                "%Y-%m-%dT%H:%M:%S",
            )
            .ok()
            .map(|time| time.and_utc())
            .or_else(|| {
                DateTime::parse_from_rfc3339(&text.replace('-', ":").replacen(':', "-", 2))
                    .ok()
                    .map(|time| time.with_timezone(&Utc))
            })
        };
        let (Some(window_from), Some(window_to)) = (instant(&from), instant(&to)) else {
            return graph_error(400, "ErrorInvalidParameter");
        };
        let mut items = Vec::new();
        if initial {
            for event in self.calendar_events(calendar) {
                items.extend(self.delta_items(event, window_from, window_to));
            }
        } else {
            let mut seen = BTreeSet::new();
            for (at, logged, change) in &self.log {
                if *at <= seq || logged != calendar {
                    continue;
                }
                match change {
                    Change::Touched(id) => {
                        if !seen.insert(id.clone()) {
                            continue;
                        }
                        // An event that left the calendar since has its own `Gone` record.
                        let Some(event) = self
                            .events
                            .get(id)
                            .filter(|event| event.calendar.as_deref() == Some(calendar))
                        else {
                            continue;
                        };
                        let listed = self.delta_items(event, window_from, window_to);
                        if listed.is_empty() && Self::kind(event) == "singleInstance" {
                            // Changed so that it left the window (moved years ahead, say): a
                            // calendar view reports it removed, though it is still there.
                            items.push(json!({"id": id, "@removed": {"reason": "deleted"}}));
                        }
                        items.extend(listed);
                    }
                    Change::Gone(ids) => {
                        for (id, start) in ids {
                            if start.is_none_or(|start| start >= window_from && start < window_to) {
                                items.push(json!({"id": id, "@removed": {"reason": "deleted"}}));
                            }
                        }
                    }
                }
            }
        }
        let now_seq = self.seq;
        let end = (offset + size).min(items.len());
        let mut answer = json!({"value": items[offset.min(items.len())..end].to_vec()});
        if end < items.len() {
            answer["@odata.nextLink"] = json!(format!(
                "{}{calendar_path}?$skiptoken={seq}.{from}.{to}.{end}.{}",
                self.base(host),
                if initial { "i" } else { "d" }
            ));
        } else {
            answer["@odata.deltaLink"] = json!(format!(
                "{}{calendar_path}?$deltatoken={now_seq}.{from}.{to}",
                self.base(host)
            ));
        }
        json_reply(200, answer.to_string())
    }

    fn conflict(&self) -> Reply {
        let status = self.quirks.conflict_status.unwrap_or(412);
        graph_error(status, "ErrorIrresolvableConflict")
    }

    fn matches(&self, expected: &str, if_match: Option<&str>) -> bool {
        self.quirks.ignore_if_match || if_match == Some(expected) || if_match == Some("*")
    }

    fn create(&mut self, calendar: &str, body: &str, text_body: bool) -> Reply {
        let Some(found) = self.calendar_of_id(calendar) else {
            return graph_error(404, "ErrorItemNotFound");
        };
        if !found.can_edit {
            return graph_error(403, "ErrorAccessDenied");
        }
        let Ok(Value::Object(mut fields)) = serde_json::from_str::<Value>(body) else {
            return graph_error(400, "BadRequest");
        };
        if let Some(transaction) = fields
            .remove("transactionId")
            .and_then(|value| value.as_str().map(str::to_string))
            && let Some(id) = self.transactions.get(&transaction).cloned()
            && let Some(event) = self.events.get(&id)
        {
            return json_reply(201, self.render(event, text_body).to_string());
        } else if let Some(transaction) =
            serde_json::from_str::<Value>(body).ok().and_then(|value| {
                value
                    .get("transactionId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
        {
            let id = self.insert(calendar, fields);
            self.transactions.insert(transaction, id.clone());
            let event = &self.events[&id];
            return json_reply(201, self.render(event, text_body).to_string());
        }
        let id = self.insert(calendar, fields);
        let event = &self.events[&id];
        json_reply(201, self.render(event, text_body).to_string())
    }

    fn insert(&mut self, calendar: &str, fields: Map<String, Value>) -> String {
        let id = self.mint_id("evt");
        let change = self.counter;
        let ical_uid = format!("040000008200E00074C5B7101A82E008{:08X}", self.counter);
        let now = self.now();
        self.events.insert(
            id.clone(),
            GEvent {
                id: id.clone(),
                calendar: Some(calendar.to_string()),
                fields,
                change,
                modified: now,
                ical_uid,
                generation: 0,
                deleted: BTreeSet::new(),
                exceptions: BTreeMap::new(),
                shifted: BTreeMap::new(),
            },
        );
        self.record(calendar, Change::Touched(id.clone()));
        id
    }

    fn bump(&mut self, id: &str) {
        self.counter += 1;
        let (counter, now) = (self.counter, self.now());
        if let Some(event) = self.events.get_mut(id) {
            event.change = counter;
            event.modified = now;
        }
    }

    fn merge(fields: &mut Map<String, Value>, patch: Map<String, Value>) {
        for (name, value) in patch {
            if name == "singleValueExtendedProperties" {
                let mut properties: Vec<Value> = fields
                    .get(&name)
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for property in value.as_array().cloned().unwrap_or_default() {
                    let id = property.get("id").cloned();
                    properties.retain(|old| old.get("id") != id.as_ref());
                    properties.push(property);
                }
                fields.insert(name, Value::Array(properties));
            } else {
                fields.insert(name, value);
            }
        }
    }

    fn patch(
        &mut self,
        calendar: &str,
        id: &str,
        if_match: Option<&str>,
        body: &str,
        text_body: bool,
    ) -> Reply {
        let Ok(Value::Object(patch)) = serde_json::from_str::<Value>(body) else {
            return graph_error(400, "BadRequest");
        };
        if self
            .calendar_of_id(calendar)
            .is_some_and(|found| !found.can_edit)
        {
            return graph_error(403, "ErrorAccessDenied");
        }
        if let Some(event) = self.events.get(id) {
            if event.calendar.as_deref() != Some(calendar) {
                return graph_error(404, "ErrorItemNotFound");
            }
            let expected = format!("W/\"{}\"", Self::change_key(event.change));
            if !self.matches(&expected, if_match) {
                return self.conflict();
            }
            let timing = patch.keys().any(|name| TIMING.contains(&name.as_str()));
            let event = self.events.get_mut(id).expect("checked");
            Self::merge(&mut event.fields, patch);
            if timing
                && event
                    .fields
                    .get("recurrence")
                    .is_some_and(|value| !value.is_null())
            {
                // Exchange rebuilds the occurrences: edits and deletions are gone, and every
                // occurrence has a new id (A13).
                event.generation += 1;
                event.deleted.clear();
                event.exceptions.clear();
            }
            self.bump(id);
            self.record(calendar, Change::Touched(id.to_string()));
            let event = &self.events[id];
            return json_reply(200, self.render(event, text_body).to_string());
        }
        let Some((master, start)) = self.occurrence(id) else {
            return graph_error(404, "ErrorItemNotFound");
        };
        let event = &self.events[&master];
        if event.calendar.as_deref() != Some(calendar) || event.deleted.contains(&start) {
            return graph_error(404, "ErrorItemNotFound");
        }
        let current = self.render_occurrence(event, start, false);
        let expected = current["@odata.etag"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        if !self.matches(&expected, if_match) {
            return self.conflict();
        }
        self.counter += 1;
        let counter = self.counter;
        let event = self.events.get_mut(&master).expect("checked");
        let entry = event
            .exceptions
            .entry(start)
            .or_insert_with(|| (Map::new(), counter));
        Self::merge(&mut entry.0, patch);
        entry.1 = counter;
        self.occurrence_changed(&master);
        self.record(calendar, Change::Touched(master.clone()));
        let event = &self.events[&master];
        json_reply(
            200,
            self.render_occurrence(event, start, text_body).to_string(),
        )
    }

    fn occurrence_changed(&mut self, master: &str) {
        let now = self.now();
        if self.quirks.master_moves_with_occurrences {
            self.bump(master);
        } else if let Some(event) = self.events.get_mut(master) {
            event.modified = now;
        }
    }

    fn delete(&mut self, calendar: &str, id: &str, if_match: Option<&str>) -> Reply {
        if self
            .calendar_of_id(calendar)
            .is_some_and(|found| !found.can_edit)
        {
            return graph_error(403, "ErrorAccessDenied");
        }
        if let Some(event) = self.events.get(id) {
            if event.calendar.as_deref() != Some(calendar) {
                return graph_error(404, "ErrorItemNotFound");
            }
            let expected = format!("W/\"{}\"", Self::change_key(event.change));
            if !self.matches(&expected, if_match) {
                return self.conflict();
            }
            self.trash(id);
            return Reply::new(204);
        }
        let Some((master, start)) = self.occurrence(id) else {
            return graph_error(404, "ErrorItemNotFound");
        };
        let event = &self.events[&master];
        if event.calendar.as_deref() != Some(calendar) || event.deleted.contains(&start) {
            return graph_error(404, "ErrorItemNotFound");
        }
        let expected = self.render_occurrence(event, start, false)["@odata.etag"]
            .as_str()
            .unwrap_or_default()
            .to_string();
        if !self.matches(&expected, if_match) {
            return self.conflict();
        }
        let event = self.events.get_mut(&master).expect("checked");
        event.deleted.insert(start);
        event.exceptions.remove(&start);
        let occurrence = Self::occurrence_id(event, start);
        self.occurrence_changed(&master);
        self.record(calendar, Change::Gone(vec![(occurrence, Some(start))]));
        Reply::new(204)
    }

    /// Moves an event to Deleted Items, where it still answers by its id (A15).
    fn trash(&mut self, id: &str) {
        let Some(event) = self.events.get(id) else {
            return;
        };
        let Some(calendar) = event.calendar.clone() else {
            return;
        };
        let gone = self.view_entries(event);
        self.bump(id);
        if let Some(event) = self.events.get_mut(id) {
            event.calendar = None;
        }
        self.record(&calendar, Change::Gone(gone));
    }
}

fn urlencode(text: &str) -> String {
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

fn serve(mut stream: TcpStream, state: &Mutex<GraphState>) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let Some(request) = read_request(&mut stream) else {
        return;
    };
    let (reply, cut) = {
        let mut state = state.lock().unwrap_or_else(|lock| lock.into_inner());
        state.requests.push(request.clone());
        let position = state.faults.iter().position(|(method, path, _)| {
            method
                .as_deref()
                .is_none_or(|method| method == request.method)
                && path.as_deref().is_none_or(|path| {
                    percent_decode(&format!("{}?{}", request.path, request.query)).contains(path)
                })
        });
        let fault = position
            .and_then(|index| state.faults.remove(index))
            .map(|(_, _, fault)| fault);
        let now = state.now();
        let (mut reply, cut) = match fault {
            Some(GraphFault::Status(status, retry)) => {
                let mut reply = graph_error(
                    status,
                    if status == 429 {
                        "ApplicationThrottled"
                    } else {
                        "ServiceUnavailable"
                    },
                );
                if let Some(retry) = retry {
                    reply.headers.push(("Retry-After".into(), retry));
                }
                (reply, false)
            }
            Some(GraphFault::Error(status, code)) => (graph_error(status, &code), false),
            Some(GraphFault::Cut) => (state.handle(&request), true),
            None => (state.handle(&request), false),
        };
        reply.headers.push(("Date".into(), http_date(now)));
        (reply, cut)
    };
    if cut {
        let half = reply.body.len() / 2;
        let head = format!(
            "HTTP/1.1 {} X\r\nContent-Length: {}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n",
            reply.status,
            reply.body.len()
        );
        let _ = stream.write_all(head.as_bytes());
        let _ = stream.write_all(&reply.body.as_bytes()[..half]);
        let _ = stream.flush();
        return;
    }
    write_reply(&mut stream, reply);
}

/// The fake Graph service with its own sign-in service ([`FakeGraph::entra`]). Stops when
/// dropped.
pub struct FakeGraph {
    address: SocketAddr,
    state: Arc<Mutex<GraphState>>,
    stop: Arc<AtomicBool>,
    entra: FakeEntra,
}

impl FakeGraph {
    pub fn start() -> Self {
        let entra = FakeEntra::start();
        let listener = TcpListener::bind("127.0.0.1:0").expect("a loopback port");
        let address = listener.local_addr().expect("the listener's address");
        let state = Arc::new(Mutex::new(GraphState {
            port: address.port(),
            calendars: Vec::new(),
            events: BTreeMap::new(),
            log: Vec::new(),
            seq: 0,
            expired_below: HashMap::new(),
            transactions: HashMap::new(),
            counter: 0,
            quirks: GraphQuirks::default(),
            faults: VecDeque::new(),
            requests: Vec::new(),
            now: None,
            me: (ME_ID.into(), ME_MAIL.into(), ME_UPN.into()),
            entra: entra.state.clone(),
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
            entra,
        }
    }

    fn state(&self) -> MutexGuard<'_, GraphState> {
        self.state.lock().unwrap_or_else(|lock| lock.into_inner())
    }

    pub fn entra(&self) -> &FakeEntra {
        &self.entra
    }

    /// The service's origin under [`GRAPH_HOST`], or another of its names.
    pub fn url(&self, host: &str) -> String {
        format!("http://{host}:{}", self.address.port())
    }

    pub fn port(&self) -> u16 {
        self.state().port
    }

    /// A network in which [`GRAPH_HOST`] and [`ELSEWHERE_HOST`] are this service and
    /// [`LOGIN_HOST`] its sign-in service.
    pub fn network(&self) -> Network {
        Network::local(&[
            (GRAPH_HOST.to_string(), self.address),
            (ELSEWHERE_HOST.to_string(), self.address),
            (LOGIN_HOST.to_string(), self.entra.address),
        ])
    }

    pub fn quirks(&self, change: impl FnOnce(&mut GraphQuirks)) {
        change(&mut self.state().quirks);
    }

    /// The server's clock (its `Date` header and `lastModifiedDateTime`); the real clock when
    /// not set.
    pub fn set_now(&self, now: DateTime<Utc>) {
        self.state().now = Some(now);
    }

    /// Who `/me` says is signed in.
    pub fn set_me(&self, id: &str, mail: &str) {
        self.state().me = (id.into(), mail.into(), format!("{id}@upn.test"));
    }

    /// Adds a calendar; its id is returned.
    pub fn add_calendar(&self, name: &str, can_edit: bool) -> String {
        let mut state = self.state();
        let id = state.mint_id("cal");
        let owner = state.me.1.clone();
        state.calendars.push(GCalendar {
            id: id.clone(),
            name: name.into(),
            can_edit,
            owner,
        });
        id
    }

    /// Deletes a calendar: it leaves `/me/calendars`, and its events are gone with it.
    pub fn remove_calendar(&self, id: &str) {
        let mut state = self.state();
        state.calendars.retain(|calendar| calendar.id != id);
        state
            .events
            .retain(|_, event| event.calendar.as_deref() != Some(id));
    }

    /// Adds an event as Outlook would (Graph's write form); its id is returned.
    pub fn put_event(&self, calendar: &str, event: Value) -> String {
        let Value::Object(fields) = event else {
            panic!("an event is an object")
        };
        self.state().insert(calendar, fields)
    }

    /// Changes an event as Outlook would.
    pub fn edit_event(&self, id: &str, patch: Value) {
        let mut state = self.state();
        let calendar = state
            .events
            .get(id)
            .and_then(|event| event.calendar.clone());
        let Value::Object(patch) = patch else { return };
        if let Some(event) = state.events.get_mut(id) {
            GraphState::merge(&mut event.fields, patch);
        }
        state.bump(id);
        if let Some(calendar) = calendar {
            state.record(&calendar, Change::Touched(id.to_string()));
        }
    }

    /// Deletes an event in Outlook: it goes to Deleted Items.
    pub fn delete_event(&self, id: &str) {
        self.state().trash(id);
    }

    /// Deletes an event for good: it no longer answers at all.
    pub fn purge_event(&self, id: &str) {
        let mut state = self.state();
        let Some(event) = state.events.get(id) else {
            return;
        };
        let gone = state.view_entries(event);
        if let Some(event) = state.events.remove(id)
            && let Some(calendar) = event.calendar
        {
            state.record(&calendar, Change::Gone(gone));
        }
    }

    /// Moves an event to another calendar; it keeps its id (A18).
    pub fn move_event(&self, id: &str, calendar: &str) {
        let mut state = self.state();
        let Some(from) = state
            .events
            .get(id)
            .and_then(|event| event.calendar.clone())
        else {
            return;
        };
        let gone = state.view_entries(&state.events[id]);
        state.bump(id);
        if let Some(event) = state.events.get_mut(id) {
            event.calendar = Some(calendar.to_string());
        }
        state.record(&from, Change::Gone(gone));
        state.record(calendar, Change::Touched(id.to_string()));
    }

    /// The original start of a series' `n`th occurrence (from 0).
    pub fn occurrence_start(&self, id: &str, n: usize) -> DateTime<Utc> {
        let state = self.state();
        state.instants(&state.events[id])[n]
    }

    /// The id the `n`th occurrence of a series has now.
    pub fn occurrence_id(&self, id: &str, n: usize) -> String {
        let state = self.state();
        let event = &state.events[id];
        GraphState::occurrence_id(event, state.instants(event)[n])
    }

    /// Deletes the `n`th occurrence of a series in Outlook.
    pub fn delete_occurrence(&self, id: &str, n: usize) {
        let mut state = self.state();
        let start = state.instants(&state.events[id])[n];
        let calendar = state.events[id].calendar.clone().unwrap_or_default();
        let event = state.events.get_mut(id).expect("an event");
        event.deleted.insert(start);
        event.exceptions.remove(&start);
        let occurrence = GraphState::occurrence_id(event, start);
        state.occurrence_changed(id);
        state.record(&calendar, Change::Gone(vec![(occurrence, Some(start))]));
    }

    /// Changes the `n`th occurrence of a series in Outlook.
    pub fn edit_occurrence(&self, id: &str, n: usize, patch: Value) {
        let mut state = self.state();
        let start = state.instants(&state.events[id])[n];
        let calendar = state.events[id].calendar.clone().unwrap_or_default();
        state.counter += 1;
        let counter = state.counter;
        let Value::Object(patch) = patch else { return };
        let event = state.events.get_mut(id).expect("an event");
        let entry = event
            .exceptions
            .entry(start)
            .or_insert_with(|| (Map::new(), counter));
        GraphState::merge(&mut entry.0, patch);
        entry.1 = counter;
        state.occurrence_changed(id);
        state.record(&calendar, Change::Touched(id.to_string()));
    }

    /// Moves the `n`th occurrence's original start (as Graph might, wrongly, an hour off).
    pub fn shift_occurrence_start(&self, id: &str, n: usize, by: Duration) {
        let mut state = self.state();
        let start = state.instants(&state.events[id])[n];
        let event = state.events.get_mut(id).expect("an event");
        event.shifted.insert(start, by);
    }

    /// The event as Graph answers it, wherever it is (Deleted Items included).
    pub fn event(&self, id: &str) -> Option<Value> {
        let state = self.state();
        state.events.get(id).map(|event| state.render(event, true))
    }

    /// The events of a calendar as Graph answers them.
    pub fn events(&self, calendar: &str) -> Vec<Value> {
        let state = self.state();
        state
            .calendar_events(calendar)
            .into_iter()
            .map(|event| state.render(event, true))
            .collect()
    }

    /// The calendar an event is in; `None` for Deleted Items or no such event.
    pub fn calendar_of(&self, id: &str) -> Option<String> {
        self.state()
            .events
            .get(id)
            .and_then(|event| event.calendar.clone())
    }

    /// The live occurrences of a series (original start, id, its fields as Graph answers).
    pub fn occurrences(&self, id: &str) -> Vec<Value> {
        let state = self.state();
        let event = &state.events[id];
        let from = state.now() - Duration::days(3650);
        let to = state.now() + Duration::days(3650);
        state
            .live_occurrences(event, from, to)
            .into_iter()
            .map(|start| state.render_occurrence(event, start, true))
            .collect()
    }

    /// Delta tokens of this calendar given out so far answer 410.
    pub fn expire_delta(&self, calendar: &str) {
        let mut state = self.state();
        let seq = state.seq + 1;
        state.expired_below.insert(calendar.to_string(), seq);
    }

    /// The next request that matches (method, and text in its decoded path and query) gets
    /// this fault instead of its answer.
    pub fn fail_next(&self, method: Option<&str>, path: Option<&str>, fault: GraphFault) {
        self.state().faults.push_back((
            method.map(str::to_string),
            path.map(str::to_string),
            fault,
        ));
    }

    pub fn requests(&self) -> Vec<Recorded> {
        self.state().requests.clone()
    }

    pub fn take_requests(&self) -> Vec<Recorded> {
        std::mem::take(&mut self.state().requests)
    }

    /// The writes (anything but `GET`) among the requests.
    pub fn writes(&self) -> Vec<Recorded> {
        self.requests()
            .into_iter()
            .filter(|request| request.method != "GET")
            .collect()
    }
}

impl Drop for FakeGraph {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect(self.address);
    }
}

/// A plain request to the fake as a test sends it, signed with `token`.
#[cfg(test)]
pub(crate) fn get(
    graph: &FakeGraph,
    path: &str,
    token: &str,
    prefer: &[&str],
) -> (u16, Value, Vec<(String, String)>) {
    let mut stream = TcpStream::connect(graph.address).expect("the fake");
    let mut head = format!(
        "GET {path} HTTP/1.1\r\nHost: {GRAPH_HOST}:{}\r\nAuthorization: Bearer {token}\r\n",
        graph.address.port()
    );
    for prefer in prefer {
        head.push_str(&format!("Prefer: {prefer}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).expect("sent");
    let mut answer = String::new();
    let _ = std::io::Read::read_to_string(&mut stream, &mut answer);
    let (head, body) = answer.split_once("\r\n\r\n").unwrap_or((&answer, ""));
    let status = head
        .split(' ')
        .nth(1)
        .and_then(|status| status.parse().ok())
        .unwrap_or(0);
    let headers = head
        .lines()
        .skip(1)
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    (
        status,
        serde_json::from_str(body).unwrap_or(Value::Null),
        headers,
    )
}

/// An access token straight from the fake sign-in service, for tests of the fake itself.
#[cfg(test)]
pub(crate) fn token(graph: &FakeGraph) -> String {
    let mut state = graph.entra.state();
    state.families += 1;
    let family = state.families;
    let token = state.mint("access");
    state.access.insert(token.clone(), (family, true));
    token
}

#[cfg(test)]
mod tests {
    use super::*;

    fn weekly(calendar: &str, graph: &FakeGraph, first_day: Option<&str>) -> String {
        let mut pattern = json!({"type": "weekly", "interval": 2, "daysOfWeek": ["monday", "wednesday", "friday"]});
        if let Some(first) = first_day {
            pattern["firstDayOfWeek"] = json!(first);
        }
        graph.put_event(
            calendar,
            json!({
                "subject": "Standup",
                "isAllDay": false,
                "start": {"dateTime": "2026-03-02T09:00:00", "timeZone": "W. Europe Standard Time"},
                "end": {"dateTime": "2026-03-02T09:15:00", "timeZone": "W. Europe Standard Time"},
                "recurrence": {"pattern": pattern, "range": {"type": "endDate", "startDate": "2026-03-02", "endDate": "2026-04-03", "recurrenceTimeZone": "W. Europe Standard Time"}}
            }),
        )
    }

    #[test]
    fn a_series_expands_in_its_own_zone_across_a_dst_change_and_ends_on_its_end_date() {
        let graph = FakeGraph::start();
        let calendar = graph.add_calendar("Work", true);
        let id = weekly(&calendar, &graph, Some("monday"));
        let starts: Vec<String> = graph
            .occurrences(&id)
            .iter()
            .map(|occurrence| occurrence["originalStart"].as_str().unwrap().to_string())
            .collect();
        // Weeks of 2 March, 16 March and 30 March; Berlin moves to summer time on 29 March.
        assert_eq!(
            starts,
            [
                "2026-03-02T08:00:00Z",
                "2026-03-04T08:00:00Z",
                "2026-03-06T08:00:00Z",
                "2026-03-16T08:00:00Z",
                "2026-03-18T08:00:00Z",
                "2026-03-20T08:00:00Z",
                "2026-03-30T07:00:00Z",
                "2026-04-01T07:00:00Z",
                "2026-04-03T07:00:00Z",
            ]
        );
    }

    #[test]
    fn without_a_first_day_of_week_the_weeks_start_on_sunday() {
        let graph = FakeGraph::start();
        let calendar = graph.add_calendar("Work", true);
        let monday = weekly(&calendar, &graph, Some("monday"));
        let sunday = weekly(&calendar, &graph, None);
        let starts = |id: &str| -> Vec<Value> {
            graph
                .occurrences(id)
                .iter()
                .map(|o| o["originalStart"].clone())
                .collect()
        };
        // The same days, different weeks once Sunday starts them: the series starts on a
        // Monday either way, so they agree here, and a Sunday in the pattern would not.
        assert_eq!(starts(&monday), starts(&sunday));
        let with_sunday = graph.put_event(
            &calendar,
            json!({
                "subject": "S", "isAllDay": false,
                "start": {"dateTime": "2026-03-02T09:00:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-03-02T10:00:00", "timeZone": "UTC"},
                "recurrence": {"pattern": {"type": "weekly", "interval": 2, "daysOfWeek": ["monday", "sunday"]},
                               "range": {"type": "numbered", "numberOfOccurrences": 3, "startDate": "2026-03-02", "recurrenceTimeZone": "UTC"}}
            }),
        );
        // Weeks from Sunday: 1 March (Mon 2), 15 March (Sun 15, Mon 16).
        assert_eq!(
            starts(&with_sunday),
            [
                json!("2026-03-02T09:00:00Z"),
                json!("2026-03-15T09:00:00Z"),
                json!("2026-03-16T09:00:00Z")
            ]
        );
    }

    #[test]
    fn reads_need_a_live_token_and_answer_in_utc_with_text_bodies() {
        let graph = FakeGraph::start();
        let calendar = graph.add_calendar("Work", true);
        let id = graph.put_event(
            &calendar,
            json!({
                "subject": "Lunch", "isAllDay": false,
                "body": {"contentType": "html", "content": "<p>Bring <b>salad</b></p>"},
                "start": {"dateTime": "2026-05-04T12:00:00", "timeZone": "W. Europe Standard Time"},
                "end": {"dateTime": "2026-05-04T13:00:00", "timeZone": "W. Europe Standard Time"},
            }),
        );
        let path = format!(
            "/v1.0/me/calendars/{}/events/{}",
            urlencode(&calendar),
            urlencode(&id)
        );
        assert_eq!(get(&graph, &path, "nonsense", &[]).0, 401);
        let token = token(&graph);
        let (status, event, headers) = get(
            &graph,
            &path,
            &token,
            &["outlook.body-content-type=\"text\""],
        );
        assert_eq!(status, 200);
        assert_eq!(event["start"]["dateTime"], "2026-05-04T10:00:00.0000000");
        assert_eq!(event["start"]["timeZone"], "UTC");
        assert_eq!(event["originalStartTimeZone"], "W. Europe Standard Time");
        assert_eq!(event["body"]["content"], "Bring salad\r\n");
        assert!(event["@odata.etag"].as_str().unwrap().starts_with("W/\""));
        assert!(headers.iter().any(|(name, _)| name == "date"));
        // Another calendar doesn't have it; the mailbox does.
        let other = graph.add_calendar("Home", true);
        let elsewhere = format!(
            "/v1.0/me/calendars/{}/events/{}",
            urlencode(&other),
            urlencode(&id)
        );
        assert_eq!(get(&graph, &elsewhere, &token, &[]).0, 404);
        let calendar_of = format!("/v1.0/me/events/{}/calendar", urlencode(&id));
        assert_eq!(
            get(&graph, &calendar_of, &token, &[]).1["id"],
            json!(calendar)
        );
    }

    #[test]
    fn a_deleted_event_stays_in_deleted_items_and_a_moved_one_keeps_its_id() {
        let graph = FakeGraph::start();
        let token = token(&graph);
        let work = graph.add_calendar("Work", true);
        let home = graph.add_calendar("Home", true);
        let single = |subject: &str| {
            json!({"subject": subject, "isAllDay": true,
                   "start": {"dateTime": "2026-05-04T00:00:00", "timeZone": "UTC"},
                   "end": {"dateTime": "2026-05-05T00:00:00", "timeZone": "UTC"}})
        };
        let deleted = graph.put_event(&work, single("Gone"));
        let moved = graph.put_event(&work, single("Moved"));
        graph.delete_event(&deleted);
        graph.move_event(&moved, &home);
        let calendar_of = |id: &str| {
            get(
                &graph,
                &format!("/v1.0/me/events/{}/calendar", urlencode(id)),
                &token,
                &[],
            )
        };
        assert_eq!(
            get(
                &graph,
                &format!("/v1.0/me/events/{}", urlencode(&deleted)),
                &token,
                &[]
            )
            .0,
            200
        );
        let (status, body, _) = calendar_of(&deleted);
        assert_eq!(
            (status, body["error"]["code"].clone()),
            (404, json!("ErrorItemNotFound"))
        );
        assert_eq!(calendar_of(&moved).1["id"], json!(home));
        // The quirks of revision 3: another id form, 404 everywhere, 404 for masters only.
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::OtherIdForm);
        assert_ne!(calendar_of(&moved).1["id"], json!(home));
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::NotFoundEverywhere);
        assert_eq!(calendar_of(&moved).0, 404);
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::Failing);
        assert_eq!(calendar_of(&moved).0, 500);
        graph.quirks(|quirks| {
            quirks.calendar_answer = CalendarAnswer::Normal;
            quirks.deleted_items = DeletedItemsAnswer::FolderId;
        });
        assert_eq!(
            calendar_of(&deleted).1["id"],
            json!("AAMkDeletedItems-folder")
        );
    }

    #[test]
    fn delta_lists_the_window_then_changes_and_removals_and_expires_with_410() {
        let graph = FakeGraph::start();
        let token = token(&graph);
        let work = graph.add_calendar("Work", true);
        let near = graph.put_event(
            &work,
            json!({"subject": "Near", "isAllDay": false,
            "start": {"dateTime": "2026-05-04T08:00:00", "timeZone": "UTC"},
            "end": {"dateTime": "2026-05-04T09:00:00", "timeZone": "UTC"}}),
        );
        let _far = graph.put_event(
            &work,
            json!({"subject": "Far", "isAllDay": false,
            "start": {"dateTime": "2031-05-04T08:00:00", "timeZone": "UTC"},
            "end": {"dateTime": "2031-05-04T09:00:00", "timeZone": "UTC"}}),
        );
        let base = format!("/v1.0/me/calendars/{}/calendarView/delta", urlencode(&work));
        let first = get(
            &graph,
            &format!("{base}?startDateTime=2026-01-01T00:00:00Z&endDateTime=2028-01-01T00:00:00Z"),
            &token,
            &["odata.maxpagesize=50"],
        )
        .1;
        assert_eq!(first["value"].as_array().unwrap().len(), 1);
        let link = first["@odata.deltaLink"].as_str().unwrap().to_string();
        let path = link
            .split_once(&format!("{GRAPH_HOST}:{}", graph.port()))
            .unwrap()
            .1
            .to_string();
        graph.delete_event(&near);
        let second = get(&graph, &path, &token, &[]).1;
        assert_eq!(second["value"][0]["id"], json!(near));
        assert!(second["value"][0].get("@removed").is_some());
        graph.expire_delta(&work);
        assert_eq!(get(&graph, &path, &token, &[]).0, 410);
    }

    #[test]
    fn writes_are_conditional_and_a_time_change_rebuilds_the_occurrences() {
        let graph = FakeGraph::start();
        let work = graph.add_calendar("Work", true);
        let id = weekly(&work, &graph, Some("monday"));
        let old = graph.occurrence_id(&id, 1);
        graph.delete_occurrence(&id, 2);
        let mut state = graph.state();
        let stale = state.patch(&work, &id, Some("W/\"nope\""), r#"{"subject":"x"}"#, true);
        assert_eq!(stale.status, 412);
        let etag = format!("W/\"{}\"", GraphState::change_key(state.events[&id].change));
        let moved = state.patch(
            &work,
            &id,
            Some(&etag),
            r#"{"start":{"dateTime":"2026-03-02T10:00:00","timeZone":"W. Europe Standard Time"},"end":{"dateTime":"2026-03-02T10:15:00","timeZone":"W. Europe Standard Time"}}"#,
            true,
        );
        assert_eq!(moved.status, 200);
        // The deleted occurrence is back and every occurrence has a new id.
        assert!(state.events[&id].deleted.is_empty());
        assert_eq!(state.delete(&work, &old, Some("*")).status, 404);
        drop(state);
        assert_eq!(graph.occurrences(&id).len(), 9);
        graph.quirks(|quirks| quirks.ignore_if_match = true);
        assert_eq!(
            graph
                .state()
                .patch(&work, &id, Some("W/\"nope\""), r#"{"subject":"y"}"#, true)
                .status,
            200
        );
    }

    #[test]
    fn a_repeated_create_with_the_same_transaction_id_makes_one_event() {
        let graph = FakeGraph::start();
        let work = graph.add_calendar("Work", true);
        let body = r#"{"subject":"Once","isAllDay":false,"transactionId":"tx-1",
            "start":{"dateTime":"2026-05-04T08:00:00","timeZone":"UTC"},
            "end":{"dateTime":"2026-05-04T09:00:00","timeZone":"UTC"}}"#;
        let first = graph.state().create(&work, body, true);
        let second = graph.state().create(&work, body, true);
        assert_eq!(first.status, 201);
        assert_eq!(first.body, second.body);
        assert_eq!(graph.events(&work).len(), 1);
    }

    #[test]
    fn the_sign_in_service_checks_pkce_refuses_secrets_and_rotates_strictly() {
        let entra = FakeEntra::start();
        let mut state = entra.state();
        state.codes.insert(
            "the-code".into(),
            Code {
                tenant: "common".into(),
                redirect_uri: "http://127.0.0.1:1/".into(),
                challenge: crate::calendar_sync::oauth::base64url(&Sha256::digest(b"verifier")),
                scope: format!("offline_access {CALENDARS_SCOPE} {USER_SCOPE}"),
                used: false,
            },
        );
        let post = |state: &mut EntraState, tenant: &str, body: &str| {
            state.handle(&Recorded {
                method: "POST".into(),
                path: format!("/{tenant}/oauth2/v2.0/token"),
                query: String::new(),
                host: LOGIN_HOST.into(),
                headers: Vec::new(),
                body: body.into(),
            })
        };
        let exchange = format!(
            "grant_type=authorization_code&client_id={MS_CLIENT_ID}&code=the-code&redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2F&code_verifier="
        );
        assert!(
            post(
                &mut state,
                "common",
                &format!("{exchange}verifier&client_secret=s")
            )
            .body
            .contains("invalid_client")
        );
        assert!(
            post(&mut state, "organizations", &format!("{exchange}verifier"))
                .body
                .contains("invalid_grant")
        );
        // The code was spent by the refused try.
        state.codes.get_mut("the-code").unwrap().used = false;
        let granted: Value =
            serde_json::from_str(&post(&mut state, "common", &format!("{exchange}verifier")).body)
                .unwrap();
        assert_eq!(
            granted["scope"],
            json!(format!("{CALENDARS_SCOPE} {USER_SCOPE}"))
        );
        let first = granted["refresh_token"].as_str().unwrap().to_string();
        let refresh = |token: &str| {
            format!(
                "grant_type=refresh_token&client_id={MS_CLIENT_ID}&refresh_token={}",
                urlencode(token)
            )
        };
        let renewed: Value =
            serde_json::from_str(&post(&mut state, "common", &refresh(&first)).body).unwrap();
        let second = renewed["refresh_token"].as_str().unwrap().to_string();
        assert_ne!(first, second);
        // The replaced one used again ends the sign-in: the new one stops working too.
        assert!(
            post(&mut state, "common", &refresh(&first))
                .body
                .contains("\"error_codes\":[70000]")
        );
        assert!(
            post(&mut state, "common", &refresh(&second))
                .body
                .contains("invalid_grant")
        );
    }
}
