//! The HTTP side of Outlook: one place that decides where a Graph request may go and what goes
//! with it.
//!
//! Requests go to Graph's exact origin and under `/v1.0/` only: the first address, every paging
//! link Graph hands back, a link read back from the database, and the same address again after a
//! renewed token are each checked before anything is sent. Redirects are never followed. The
//! network rules are the calendar feeds' (HTTPS, public addresses only), answers are capped at
//! 10 MB, and requests are sent one at a time.
//!
//! What Graph's refusals mean is data ([`GRAPH_ERRORS`]); only the `error.code` (and
//! `innerError.code`) of an answer is read, and no body is kept.

use super::super::net::{Network, Origin, Refused, retry_after, within};
use super::super::oauth::Authorizer;
use super::super::provider::{ProviderError, SetupProblem};
use chrono::{DateTime, Utc};
use reqwest::Url;
use reqwest::header::{CONTENT_TYPE, DATE, IF_MATCH};
use serde_json::Value;
use std::time::Duration;

/// The largest answer that is read.
pub const MAX_ANSWER_BYTES: u64 = 10 * 1024 * 1024;
/// The path every Graph address starts with.
pub const VERSION_PATH: &str = "/v1.0/";

/// The `Prefer` values every request sends: ids that survive moves, times in UTC, bodies as text.
pub const PREFER: [&str; 3] = [
    "IdType=\"ImmutableId\"",
    "outlook.timezone=\"UTC\"",
    "outlook.body-content-type=\"text\"",
];

/// What one of Graph's error codes means, wherever it comes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Meaning {
    /// Too many requests, or the mailbox is busy: wait.
    Busy,
    /// A conditional write lost.
    Conflict,
    /// Access to the mailbox or its calendars is not granted.
    AccessDenied,
    /// The account has no mailbox Graph can reach.
    NoMailbox,
    /// The item isn't there (the code assumed for an event in Deleted Items; A23).
    ItemNotFound,
    /// A delta position Graph no longer knows.
    SyncStateGone,
}

/// Graph's error codes Mosaic knows (assumed from Microsoft's documentation; not verified).
pub const GRAPH_ERRORS: &[(&str, Meaning)] = &[
    ("ErrorServerBusy", Meaning::Busy),
    ("ApplicationThrottled", Meaning::Busy),
    ("MailboxConcurrency", Meaning::Busy),
    ("ErrorTooManyObjectsOpened", Meaning::Busy),
    ("ErrorIrresolvableConflict", Meaning::Conflict),
    ("Authorization_RequestDenied", Meaning::AccessDenied),
    ("ErrorAccessDenied", Meaning::AccessDenied),
    ("MailboxNotEnabledForRESTAPI", Meaning::NoMailbox),
    ("ErrorItemNotFound", Meaning::ItemNotFound),
    ("SyncStateNotFound", Meaning::SyncStateGone),
    ("SyncStateInvalid", Meaning::SyncStateGone),
];

/// The sentence of an account without a mailbox Graph can reach.
pub const NO_MAILBOX: &str = "This Microsoft account has no Outlook mailbox Mosaic can reach";
/// The sentence of an account that didn't grant calendar access.
pub const ACCESS_NOT_GRANTED: &str = "Calendar access was not granted";

/// The code of a Graph error answer (`error.code`, or `error.innerError.code`).
pub fn error_code(body: &str) -> Option<String> {
    let value: Value = serde_json::from_str(body).ok()?;
    let error = value.get("error")?;
    error
        .get("code")
        .and_then(Value::as_str)
        .or_else(|| {
            error
                .get("innerError")
                .or_else(|| error.get("innererror"))
                .and_then(|inner| inner.get("code"))
                .and_then(Value::as_str)
        })
        .map(str::to_string)
}

/// What a code means, when Mosaic knows it.
pub fn meaning(code: Option<&str>) -> Option<Meaning> {
    let code = code?;
    GRAPH_ERRORS
        .iter()
        .find(|(known, _)| known.eq_ignore_ascii_case(code))
        .map(|(_, meaning)| *meaning)
}

/// Where a request went, for what an unexpected answer means.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Place {
    /// `/me` or `/me/calendars`: the account as a whole.
    Account,
    /// A calendar's delta, listing, filter query or instances.
    CalendarRead,
    /// One item (the located check decides what a 404 means).
    Item,
    /// A write.
    Write,
}

/// The sentence of a calendar that answered 404 or 403 to a read.
pub const CALENDAR_UNREADABLE: &str =
    "the calendar can't be read; it may have been deleted or is no longer shared";

/// What an answer that wasn't a success means at `place`.
pub fn failure(place: Place, answer: &Answer) -> ProviderError {
    let status = answer.status;
    let known = meaning(answer.code.as_deref());
    if known == Some(Meaning::Busy) {
        return ProviderError::Busy {
            retry_after: answer.retry_after,
        };
    }
    match (place, status) {
        (Place::Account, 403) if known == Some(Meaning::AccessDenied) => {
            ProviderError::Setup(SetupProblem::AccessNotGranted, ACCESS_NOT_GRANTED)
        }
        (Place::Account, 404) if known == Some(Meaning::NoMailbox) => {
            ProviderError::Setup(SetupProblem::ApiNotEnabled, NO_MAILBOX)
        }
        (Place::Account, 403) => ProviderError::Forbidden,
        (Place::CalendarRead, 404 | 403) => ProviderError::Incomplete(CALENDAR_UNREADABLE.into()),
        (Place::Write, 403) => ProviderError::Forbidden,
        (Place::Write, 404) => ProviderError::NotFound,
        (Place::Write, 409 | 412) => ProviderError::Conflict { remote_id: None },
        (_, 409) if known == Some(Meaning::Conflict) => ProviderError::Conflict { remote_id: None },
        (_, 500..=599) => ProviderError::Unavailable(format!("HTTP {status}")),
        (Place::Write, 400 | 422) => ProviderError::Rejected(format!("HTTP {status}")),
        _ => ProviderError::Incomplete(format!("HTTP {status}")),
    }
}

/// One answer: its status, the error code if it is an error, the server's clock and the body.
#[derive(Debug)]
pub struct Answer {
    pub status: u16,
    pub code: Option<String>,
    pub retry_after: Option<Duration>,
    /// The server's `Date`.
    pub date: Option<DateTime<Utc>>,
    pub body: String,
}

impl Answer {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }

    /// The body as JSON. An answer that doesn't parse concludes nothing.
    pub fn json(&self) -> Result<Value, ProviderError> {
        serde_json::from_str(&self.body)
            .map_err(|_| ProviderError::Incomplete("Outlook's answer can't be read".into()))
    }
}

/// One request.
#[derive(Debug, Clone, Copy)]
pub struct Request<'a> {
    pub method: &'a str,
    pub url: &'a Url,
    pub if_match: Option<&'a str>,
    /// A JSON body.
    pub body: Option<&'a str>,
    /// `odata.maxpagesize`, for listings.
    pub page_size: Option<u32>,
}

impl<'a> Request<'a> {
    pub fn get(url: &'a Url) -> Self {
        Self {
            method: "GET",
            url,
            if_match: None,
            body: None,
            page_size: None,
        }
    }
}

/// Sends an account's requests to Graph.
#[derive(Debug, Clone)]
pub struct GraphTransport<A> {
    network: Network,
    auth: A,
    origin: Origin,
    root: Url,
}

impl<A: Authorizer> GraphTransport<A> {
    /// A transport to the Graph service at `root` (`https://graph.microsoft.com`).
    pub fn new(network: Network, auth: A, root: &str) -> Result<Self, ProviderError> {
        let invalid = || ProviderError::Rejected("the Outlook service address is invalid".into());
        let base = Url::parse(root).map_err(|_| invalid())?;
        let origin = Origin::of(&base).ok_or_else(invalid)?;
        let root = base.join(VERSION_PATH).map_err(|_| invalid())?;
        Ok(Self {
            network,
            auth,
            origin,
            root,
        })
    }

    /// The address of a path under `/v1.0/` (`me/calendars`), with its query.
    pub fn url(&self, path_and_query: &str) -> Result<Url, ProviderError> {
        let url = self
            .root
            .join(path_and_query)
            .map_err(|_| ProviderError::Rejected("invalid request".into()))?;
        self.verify(&url)?;
        Ok(url)
    }

    /// A link Graph handed back (a paging or delta link), or one read from the database, when it
    /// is one of Graph's own: the exact origin, no user name or password, under `/v1.0/`.
    pub fn link(&self, text: &str) -> Result<Url, ProviderError> {
        let url = Url::parse(text).map_err(|_| refused_link())?;
        self.verify(&url)?;
        Ok(url)
    }

    fn verify(&self, url: &Url) -> Result<(), ProviderError> {
        if !url.username().is_empty()
            || url.password().is_some()
            || !within(std::slice::from_ref(&self.origin), url)
            || !url.path().starts_with(VERSION_PATH)
            || url.path().contains("/../")
        {
            return Err(refused_link());
        }
        Ok(())
    }

    async fn check(&self, url: &Url) -> Result<(), ProviderError> {
        self.verify(url)?;
        self.network.admit(url).await.map_err(|why| {
            ProviderError::Rejected(
                match why {
                    Refused::Insecure => "Outlook is only reached over HTTPS",
                    Refused::NotPublic => "Outlook's address is not on the public internet",
                    Refused::Credentials | Refused::NoHost => "the Outlook address is invalid",
                }
                .into(),
            )
        })
    }

    /// Sends a request and returns any answer that isn't a redirect, a refused sign-in or a
    /// busy server; the caller decides what its status means ([`failure`]).
    pub async fn send(&self, request: Request<'_>) -> Result<Answer, ProviderError> {
        let method = reqwest::Method::from_bytes(request.method.as_bytes())
            .map_err(|_| ProviderError::Rejected("invalid request".into()))?;
        let mut renewed = false;
        loop {
            // Checked before every send, the repeat after a renewal included.
            self.check(request.url).await?;
            let mut builder = self
                .network
                .client()
                .request(method.clone(), request.url.clone());
            let mut prefer: Vec<String> = PREFER.iter().map(|value| value.to_string()).collect();
            if let Some(size) = request.page_size {
                prefer.push(format!("odata.maxpagesize={size}"));
            }
            for value in prefer {
                builder = builder.header("Prefer", value);
            }
            if let Some(etag) = request.if_match {
                builder = builder.header(IF_MATCH, etag);
            }
            if let Some(body) = request.body {
                builder = builder
                    .header(CONTENT_TYPE, "application/json")
                    .body(body.to_string());
            }
            let (builder, used) = self.auth.authorize(request.url, builder).await?;
            let response = builder
                .send()
                .await
                .map_err(|_| ProviderError::Unavailable("no answer".into()))?;
            let status = response.status().as_u16();
            if (300..400).contains(&status) {
                return Err(ProviderError::Unavailable(
                    "Outlook answered with a redirect".into(),
                ));
            }
            if status == 401 {
                if !renewed && self.auth.refused(used).await? {
                    renewed = true;
                    continue;
                }
                return Err(ProviderError::Auth);
            }
            let wait = retry_after(&response);
            if matches!(status, 429 | 503) {
                return Err(ProviderError::Busy { retry_after: wait });
            }
            let date = response
                .headers()
                .get(DATE)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| DateTime::parse_from_rfc2822(value).ok())
                .map(|date| date.with_timezone(&Utc));
            let mut bytes = Vec::new();
            crate::http::read_capped(response, MAX_ANSWER_BYTES, |chunk, _| {
                bytes.extend_from_slice(chunk);
                Ok(())
            })
            .await
            .map_err(|error| {
                if error.contains("larger") {
                    ProviderError::Incomplete("the answer is larger than 10 MB".into())
                } else {
                    ProviderError::Unavailable("the answer was interrupted".into())
                }
            })?;
            let body = String::from_utf8_lossy(&bytes).into_owned();
            let code = (status >= 400).then(|| error_code(&body)).flatten();
            let answer = Answer {
                status,
                code,
                retry_after: wait,
                date,
                body: if status >= 400 { String::new() } else { body },
            };
            if meaning(answer.code.as_deref()) == Some(Meaning::Busy) {
                return Err(ProviderError::Busy { retry_after: wait });
            }
            return Ok(answer);
        }
    }
}

fn refused_link() -> ProviderError {
    ProviderError::Rejected("Outlook pointed to an address that is not its own".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calendar_sync::caldav::BasicAuth;

    fn transport() -> GraphTransport<BasicAuth> {
        GraphTransport::new(
            Network::public().unwrap(),
            BasicAuth::new("u", "p"),
            "https://graph.microsoft.com",
        )
        .unwrap()
    }

    #[test]
    fn only_graphs_exact_origin_under_v1_is_ever_a_link() {
        let transport = transport();
        assert!(
            transport
                .link("https://graph.microsoft.com/v1.0/me/calendars?$skiptoken=x")
                .is_ok()
        );
        assert!(
            transport
                .link("https://GRAPH.microsoft.com:443/v1.0/me/events/a")
                .is_ok()
        );
        for other in [
            "https://graph.microsoft.com.evil.test/v1.0/me/calendars",
            "https://evil.test/v1.0/me/calendars",
            "http://graph.microsoft.com/v1.0/me/calendars",
            "https://graph.microsoft.com:8443/v1.0/me/calendars",
            "https://graph.microsoft.com/beta/me/calendars",
            "https://graph.microsoft.com/v1.0me/calendars",
            "https://user:pass@graph.microsoft.com/v1.0/me/calendars",
            "https://graph.microsoft.com@evil.test/v1.0/me/calendars",
            "https://graph.microsoft.us/v1.0/me/calendars",
            "https://graph.microsoft.com/v1.0/../beta/me",
            "graph.microsoft.com/v1.0/me",
            "",
        ] {
            assert!(transport.link(other).is_err(), "{other}");
        }
        assert_eq!(
            transport.url("me/calendars?$top=1").unwrap().as_str(),
            "https://graph.microsoft.com/v1.0/me/calendars?$top=1"
        );
        assert!(transport.url("https://evil.test/v1.0/me").is_err());
        assert!(transport.url("../beta/me").is_err());
    }

    #[test]
    fn graph_errors_are_read_from_the_code_and_nothing_else() {
        assert_eq!(
            error_code(r#"{"error":{"code":"ErrorAccessDenied","message":"m"}}"#).as_deref(),
            Some("ErrorAccessDenied")
        );
        assert_eq!(
            error_code(r#"{"error":{"innerError":{"code":"MailboxConcurrency"}}}"#).as_deref(),
            Some("MailboxConcurrency")
        );
        for body in [
            "",
            "ErrorAccessDenied",
            r#"{"error":"ErrorAccessDenied"}"#,
            r#"{"message":"ErrorAccessDenied"}"#,
            r#"{"error":{"code":"#,
        ] {
            assert_eq!(error_code(body), None, "{body}");
        }
        let answer = |status, code: Option<&str>| Answer {
            status,
            code: code.map(str::to_string),
            retry_after: Some(Duration::from_secs(7)),
            date: None,
            body: String::new(),
        };
        let cases = [
            (
                Place::Account,
                403,
                Some("ErrorAccessDenied"),
                ProviderError::Setup(SetupProblem::AccessNotGranted, ACCESS_NOT_GRANTED),
            ),
            (
                Place::Account,
                403,
                Some("Authorization_RequestDenied"),
                ProviderError::Setup(SetupProblem::AccessNotGranted, ACCESS_NOT_GRANTED),
            ),
            (
                Place::Account,
                404,
                Some("MailboxNotEnabledForRESTAPI"),
                ProviderError::Setup(SetupProblem::ApiNotEnabled, NO_MAILBOX),
            ),
            (Place::Account, 403, None, ProviderError::Forbidden),
            (
                Place::CalendarRead,
                404,
                Some("ErrorItemNotFound"),
                ProviderError::Incomplete(CALENDAR_UNREADABLE.into()),
            ),
            (
                Place::CalendarRead,
                403,
                Some("anything"),
                ProviderError::Incomplete(CALENDAR_UNREADABLE.into()),
            ),
            (Place::Write, 403, None, ProviderError::Forbidden),
            (
                Place::Write,
                412,
                None,
                ProviderError::Conflict { remote_id: None },
            ),
            (
                Place::Write,
                409,
                Some("ErrorIrresolvableConflict"),
                ProviderError::Conflict { remote_id: None },
            ),
            (
                Place::Item,
                409,
                Some("ErrorIrresolvableConflict"),
                ProviderError::Conflict { remote_id: None },
            ),
            (
                Place::Item,
                500,
                None,
                ProviderError::Unavailable("HTTP 500".into()),
            ),
            (
                Place::CalendarRead,
                400,
                Some("ErrorServerBusy"),
                ProviderError::Busy {
                    retry_after: Some(Duration::from_secs(7)),
                },
            ),
            (
                Place::Item,
                418,
                None,
                ProviderError::Incomplete("HTTP 418".into()),
            ),
        ];
        for (place, status, code, expected) in cases {
            assert_eq!(
                failure(place, &answer(status, code)),
                expected,
                "{place:?} {status} {code:?}"
            );
        }
    }

    /// A bearer with one fixed token, renewed once to `renewed` when refused.
    struct Fixed {
        token: std::sync::Mutex<String>,
        renewed: Option<String>,
    }

    impl Authorizer for Fixed {
        async fn authorize(
            &self,
            _url: &Url,
            request: reqwest::RequestBuilder,
        ) -> Result<(reqwest::RequestBuilder, u64), ProviderError> {
            let token = self.token.lock().unwrap().clone();
            Ok((request.bearer_auth(token), 0))
        }

        async fn refused(&self, _used: u64) -> Result<bool, ProviderError> {
            match &self.renewed {
                Some(next) => {
                    *self.token.lock().unwrap() = next.clone();
                    Ok(true)
                }
                None => Ok(false),
            }
        }
    }

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    fn live(graph: &FakeGraph, token: &str, renewed: Option<String>) -> GraphTransport<Fixed> {
        GraphTransport::new(
            graph.network(),
            Fixed {
                token: std::sync::Mutex::new(token.to_string()),
                renewed,
            },
            &graph.url(GRAPH_HOST),
        )
        .unwrap()
    }

    use crate::calendar_sync::fake_graph::{
        ELSEWHERE_HOST, FakeGraph, GRAPH_HOST, GraphFault, token,
    };

    #[test]
    fn every_request_prefers_immutable_ids_utc_and_text_and_reads_the_servers_date() {
        let graph = FakeGraph::start();
        let now = chrono::DateTime::parse_from_rfc3339("2026-03-01T09:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        graph.set_now(now);
        let transport = live(&graph, &token(&graph), None);
        let url = transport.url("me").unwrap();
        let answer = block_on(transport.send(Request {
            page_size: Some(50),
            ..Request::get(&url)
        }))
        .unwrap();
        assert_eq!(answer.status, 200);
        assert_eq!(answer.date, Some(now));
        let request = graph.requests().pop().unwrap();
        let prefer: Vec<&str> = request
            .headers
            .iter()
            .filter(|(name, _)| name == "prefer")
            .map(|(_, value)| value.as_str())
            .collect();
        for wanted in PREFER.iter().copied().chain(["odata.maxpagesize=50"]) {
            assert!(prefer.contains(&wanted), "{prefer:?}");
        }
    }

    #[test]
    fn a_refused_token_is_renewed_once_then_the_account_is_refused() {
        let graph = FakeGraph::start();
        let good = token(&graph);
        let transport = live(&graph, "stale", Some(good));
        let url = transport.url("me").unwrap();
        assert_eq!(
            block_on(transport.send(Request::get(&url))).unwrap().status,
            200
        );
        assert_eq!(graph.requests().len(), 2);
        let transport = live(&graph, "stale", Some("also-stale".into()));
        assert_eq!(
            block_on(transport.send(Request::get(&url))).unwrap_err(),
            ProviderError::Auth
        );
    }

    #[test]
    fn busy_answers_say_how_long_to_wait_in_seconds_or_as_a_date() {
        let graph = FakeGraph::start();
        let now = chrono::DateTime::parse_from_rfc3339("2026-03-01T09:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        graph.set_now(now);
        let transport = live(&graph, &token(&graph), None);
        let url = transport.url("me").unwrap();
        graph.fail_next(None, None, GraphFault::Status(429, Some("30".into())));
        assert_eq!(
            block_on(transport.send(Request::get(&url))).unwrap_err(),
            ProviderError::Busy {
                retry_after: Some(Duration::from_secs(30))
            }
        );
        graph.fail_next(
            None,
            None,
            GraphFault::Status(503, Some("Sun, 01 Mar 2026 09:02:00 GMT".into())),
        );
        assert_eq!(
            block_on(transport.send(Request::get(&url))).unwrap_err(),
            ProviderError::Busy {
                retry_after: Some(Duration::from_secs(120))
            }
        );
        // A busy code in an answer of another status is busy too.
        graph.fail_next(
            None,
            None,
            GraphFault::Error(400, "MailboxConcurrency".into()),
        );
        assert!(matches!(
            block_on(transport.send(Request::get(&url))),
            Err(ProviderError::Busy { .. })
        ));
        // A cut answer concludes nothing.
        graph.fail_next(None, None, GraphFault::Cut);
        assert!(block_on(transport.send(Request::get(&url))).is_err());
    }

    #[test]
    fn a_redirect_is_never_followed_and_another_host_is_never_asked() {
        let graph = FakeGraph::start();
        let transport = live(&graph, &token(&graph), None);
        let url = transport.url("me").unwrap();
        graph.fail_next(None, None, GraphFault::Status(302, None));
        assert!(matches!(
            block_on(transport.send(Request::get(&url))),
            Err(ProviderError::Unavailable(_))
        ));
        let elsewhere = Url::parse(&format!("{}/v1.0/me", graph.url(ELSEWHERE_HOST))).unwrap();
        assert!(block_on(transport.send(Request::get(&elsewhere))).is_err());
        assert!(
            graph
                .requests()
                .iter()
                .all(|request| !request.host.starts_with(ELSEWHERE_HOST))
        );
    }

    #[test]
    fn the_public_network_refuses_plain_http_and_local_addresses() {
        for root in [
            "http://graph.microsoft.com",
            "https://127.0.0.1",
            "https://192.168.1.10",
        ] {
            let transport =
                GraphTransport::new(Network::public().unwrap(), BasicAuth::new("u", "p"), root)
                    .unwrap();
            let url = transport.url("me").unwrap();
            assert!(
                matches!(
                    block_on(transport.send(Request::get(&url))),
                    Err(ProviderError::Rejected(_))
                ),
                "{root}"
            );
        }
    }
}
