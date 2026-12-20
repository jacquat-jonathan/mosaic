//! The HTTP side of CalDAV: one place that decides where a request may go and what goes with it.
//!
//! The rules are the calendar feeds' (`calendar_subscriptions`): HTTPS only, public internet
//! addresses only, redirects followed by hand so every address is checked first, at most five of
//! them, answers capped in size. On top of that, an account's credentials only ever go to the
//! site the account was connected to.

use super::super::net::{Network, Origin, Refused, within};
use super::super::oauth::Authorizer;
use super::super::provider::{ProviderError, SetupProblem};
use reqwest::Url;
use reqwest::header::{
    CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH, LOCATION, RETRY_AFTER, WWW_AUTHENTICATE,
};
use std::time::Duration;

/// The largest answer that is read (the calendar feeds' limit).
pub(super) const MAX_ANSWER_BYTES: u64 = 10 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
/// What [`ProviderError::Incomplete`] says when an answer was over the size limit.
pub(super) const TOO_LARGE: &str = "the answer is larger than 10 MB";

/// A user name and password (for iCloud, an app-specific password).
#[derive(Clone)]
pub struct BasicAuth {
    username: String,
    password: String,
}

impl BasicAuth {
    pub fn new(username: impl Into<String>, password: impl Into<String>) -> Self {
        Self {
            username: username.into(),
            password: password.into(),
        }
    }
}

impl std::fmt::Debug for BasicAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("BasicAuth(..)")
    }
}

impl Authorizer for BasicAuth {
    async fn authorize(
        &self,
        _url: &Url,
        request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::RequestBuilder, u64), ProviderError> {
        // Where it may go is the transport's rule: the site the account was connected to.
        Ok((request.basic_auth(&self.username, Some(&self.password)), 0))
    }
}

/// One reason a server gives for a 403 that means something outside Mosaic has to be set up.
#[derive(Debug)]
pub struct SetupRule {
    /// Reasons in the answer's body, compared without regard to case.
    pub reasons: &'static [&'static str],
    /// `error` values of the answer's `WWW-Authenticate` header (RFC 6750).
    pub challenges: &'static [&'static str],
    pub problem: SetupProblem,
    /// What the account says until it is done.
    pub message: &'static str,
}

/// Where in a calendar's path its own address is (`/caldav/v2/<address>/events/`), for servers
/// that name a calendar by an address its events are organised under.
#[derive(Debug)]
pub struct CalendarAddress {
    /// The path up to the address.
    pub before: &'static str,
    /// The path after it.
    pub after: &'static str,
    /// Only addresses in these domains count: calendars the service makes for an account, not
    /// another person's own calendar.
    pub domains: &'static [&'static str],
}

/// How one kind of server words its refusals, and what they mean. The generic rules read a
/// status code; a dialect is asked first. It is data: everything assumed about a service that
/// could not be tried is in one table.
#[derive(Debug)]
pub struct Dialect {
    /// The fields (JSON) or elements (XML) of a 403 answer that hold its reason.
    pub reason_fields: &'static [&'static str],
    /// Reasons that mean "too many requests": the pass waits and concludes nothing.
    pub rate_limit_reasons: &'static [&'static str],
    pub setup: &'static [SetupRule],
    /// A 403 without a known reason stops the pass (and the account waits) instead of counting
    /// as the refusal of one request.
    pub forbidden_stops_pass: bool,
    /// Only the `valid-sync-token` precondition or a 410 mean that the server forgot a sync
    /// position. Any other refusal of a report that names one is an error to try again later,
    /// never a reason to list everything again.
    pub strict_sync_errors: bool,
    /// A refused create whose event the server doesn't have under any name is given up, not
    /// tried again at every pass.
    pub give_up_refused_creates: bool,
    pub calendar_address: Option<CalendarAddress>,
}

/// Servers nothing particular is known about: iCloud, Fastmail, Nextcloud and the rest.
pub static GENERIC: Dialect = Dialect {
    reason_fields: &[],
    rate_limit_reasons: &[],
    setup: &[],
    forbidden_stops_pass: false,
    strict_sync_errors: false,
    give_up_refused_creates: false,
    calendar_address: None,
};

/// The most reasons that are read from one answer.
const MAX_REASONS: usize = 50;

/// The values of the fields named `fields` anywhere in a JSON or XML text. Empty when the text
/// is neither.
fn reasons(body: &str, fields: &[&str]) -> Vec<String> {
    fn walk(value: &serde_json::Value, fields: &[&str], depth: usize, found: &mut Vec<String>) {
        if depth > 16 || found.len() >= MAX_REASONS {
            return;
        }
        match value {
            serde_json::Value::Object(entries) => {
                for (key, value) in entries {
                    match value {
                        serde_json::Value::String(text) if fields.contains(&key.as_str()) => {
                            found.push(text.clone());
                        }
                        other => walk(other, fields, depth + 1, found),
                    }
                }
            }
            serde_json::Value::Array(items) => {
                for item in items {
                    walk(item, fields, depth + 1, found);
                }
            }
            _ => {}
        }
    }
    let mut found = Vec::new();
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(body) {
        walk(&value, fields, 0, &mut found);
    } else if let Ok(document) = roxmltree::Document::parse(body) {
        found.extend(
            document
                .descendants()
                .filter(|node| node.is_element() && fields.contains(&node.tag_name().name()))
                .filter_map(|node| node.text())
                .map(|text| text.trim().to_string())
                .take(MAX_REASONS),
        );
    }
    found
}

/// The `error` of a `WWW-Authenticate: Bearer error="..."` header.
fn challenge_error(header: &str) -> Option<&str> {
    let rest = &header[header.find("error=")? + "error=".len()..];
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let end = rest.find(['"', ',', ' ']).unwrap_or(rest.len());
    Some(&rest[..end])
}

impl Dialect {
    /// What a 403 means when its answer says why: too many requests, or something to set up.
    /// `None`: the answer gives no reason this dialect knows.
    fn forbidden(
        &self,
        body: &str,
        challenge: Option<&str>,
        retry_after: Option<Duration>,
    ) -> Option<ProviderError> {
        if self.reason_fields.is_empty() && self.setup.is_empty() {
            return None;
        }
        let reasons = reasons(body, self.reason_fields);
        let named = |known: &[&str]| {
            reasons
                .iter()
                .any(|reason| known.iter().any(|known| reason.eq_ignore_ascii_case(known)))
        };
        if named(self.rate_limit_reasons) {
            return Some(ProviderError::Busy { retry_after });
        }
        let challenge = challenge.and_then(challenge_error);
        self.setup
            .iter()
            .find(|rule| {
                named(rule.reasons)
                    || challenge.is_some_and(|error| rule.challenges.contains(&error))
            })
            .map(|rule| ProviderError::Setup(rule.problem, rule.message))
    }

    /// What a status that no caller expected means.
    pub(super) fn failure(&self, status: u16) -> ProviderError {
        match status {
            401 => ProviderError::Auth,
            403 if self.forbidden_stops_pass => ProviderError::Forbidden,
            404 | 410 => ProviderError::NotFound,
            412 => ProviderError::Conflict { remote_id: None },
            500..=599 => ProviderError::Unavailable(format!("HTTP {status}")),
            _ => ProviderError::Rejected(format!("HTTP {status}")),
        }
    }
}

/// Where an account's requests may go.
#[derive(Debug, Clone)]
pub(super) enum Site {
    /// The site the account was connected to: its host and the hosts related to it.
    Related(String),
    /// These origins and no other, however related another host looks.
    Exact(Vec<Origin>),
}

/// Whether two hosts belong to one site: the same host, one a subdomain of the other, or both
/// directly under the same domain of at least two labels (`caldav.icloud.com` and
/// `p42-caldav.icloud.com`). IP addresses only match themselves.
pub(super) fn related(a: &str, b: &str) -> bool {
    let (a, b) = (a.to_ascii_lowercase(), b.to_ascii_lowercase());
    if a == b {
        return true;
    }
    let is_ip = |host: &str| {
        host.trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok()
    };
    if is_ip(&a) || is_ip(&b) {
        return false;
    }
    if a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}")) {
        return true;
    }
    let parent = |host: &str| host.split_once('.').map(|(_, parent)| parent.to_string());
    matches!((parent(&a), parent(&b)),
        (Some(a), Some(b)) if a == b && a.contains('.') && !shared_suffix(&a))
}

/// Whether `domain` is one that unrelated organisations register names under, so two hosts
/// directly below it say nothing about each other: a country's second level (`co.uk`,
/// `com.au`) or a hosting service's domain. Not the full public suffix list, which Mosaic
/// doesn't carry: the common cases.
fn shared_suffix(domain: &str) -> bool {
    const SECOND_LEVELS: [&str; 22] = [
        "ac", "co", "com", "edu", "gen", "go", "gob", "gov", "gv", "id", "info", "ltd", "me",
        "mil", "ne", "net", "nom", "or", "org", "plc", "sch", "web",
    ];
    const HOSTING: [&str; 24] = [
        "amazonaws.com",
        "appspot.com",
        "azurewebsites.net",
        "blogspot.com",
        "cloudfront.net",
        "ddns.net",
        "duckdns.org",
        "dyndns.org",
        "fly.dev",
        "github.io",
        "gitlab.io",
        "herokuapp.com",
        "myqnapcloud.com",
        "netlify.app",
        "no-ip.org",
        "nohost.me",
        "onrender.com",
        "pages.dev",
        "synology.me",
        "vercel.app",
        "web.app",
        "workers.dev",
        "ynh.fr",
        "zapto.org",
    ];
    // Domains that look like a country's second level and belong to one organisation, which
    // runs a calendar service on hosts below them.
    const ONE_ORGANISATION: [&str; 1] = ["web.de"];
    if HOSTING
        .iter()
        .any(|suffix| domain == *suffix || domain.ends_with(&format!(".{suffix}")))
    {
        return true;
    }
    if ONE_ORGANISATION.contains(&domain) {
        return false;
    }
    match domain.split('.').collect::<Vec<_>>().as_slice() {
        [second, top] => top.len() == 2 && SECOND_LEVELS.contains(second),
        _ => false,
    }
}

/// A path as Mosaic stores and compares it: every byte that isn't unreserved is percent-encoded,
/// so `@` and `%40` (which servers use interchangeably) are one path.
///
/// A slash that came percent-encoded stays encoded: `a%2Fb.ics` is one name with a slash in it,
/// not the file `b.ics` in a folder `a`.
pub(super) fn canonical_path(path: &str) -> String {
    // Each byte, and whether it is a separator of the path (a slash written as a slash).
    let mut bytes = Vec::with_capacity(path.len());
    let raw = path.as_bytes();
    let mut index = 0;
    while index < raw.len() {
        let hex = |byte: u8| (byte as char).to_digit(16);
        match (raw[index], raw.get(index + 1), raw.get(index + 2)) {
            (b'%', Some(high), Some(low)) if hex(*high).is_some() && hex(*low).is_some() => {
                let byte = (hex(*high).unwrap_or(0) * 16 + hex(*low).unwrap_or(0)) as u8;
                bytes.push((byte, false));
                index += 3;
            }
            (byte, _, _) => {
                bytes.push((byte, byte == b'/'));
                index += 1;
            }
        }
    }
    let mut canonical = String::with_capacity(bytes.len());
    for (byte, separator) in bytes {
        if separator || byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            canonical.push(byte as char);
        } else {
            canonical.push_str(&format!("%{byte:02X}"));
        }
    }
    canonical
}

/// One request. Redirects are only followed for requests that change nothing.
pub(super) struct Request<'a> {
    pub method: &'a str,
    pub url: &'a Url,
    pub depth: Option<&'a str>,
    pub if_match: Option<&'a str>,
    pub if_none_match: bool,
    /// The body and its content type.
    pub body: Option<(&'a str, &'a str)>,
    pub authenticated: bool,
}

impl<'a> Request<'a> {
    pub(super) fn new(method: &'a str, url: &'a Url) -> Self {
        Self {
            method,
            url,
            depth: None,
            if_match: None,
            if_none_match: false,
            body: None,
            authenticated: true,
        }
    }

    pub(super) fn xml(mut self, depth: &'a str, body: &'a str) -> Self {
        self.depth = Some(depth);
        self.body = Some((body, "application/xml; charset=utf-8"));
        self
    }
}

#[derive(Debug)]
pub(super) struct Answer {
    pub status: u16,
    /// The address that answered, after redirects.
    pub url: Url,
    pub etag: Option<String>,
    pub location: Option<String>,
    pub body: String,
}

/// Sends requests for one account.
#[derive(Debug, Clone)]
pub(super) struct Transport<A> {
    network: Network,
    auth: A,
    /// Where requests may go; nothing is sent anywhere else, with or without credentials.
    site: Site,
    dialect: &'static Dialect,
}

/// Where a redirect from `from` leads, when it may be followed: `followed` redirects were
/// followed for this request already. Whether the address itself may be reached is checked
/// before anything is sent to it.
fn redirected(from: &Url, location: &str, followed: usize) -> Result<Url, ProviderError> {
    let next = from
        .join(location)
        .map_err(|_| ProviderError::Incomplete("an invalid redirect".into()))?;
    if followed >= MAX_REDIRECTS {
        return Err(ProviderError::Unavailable("too many redirects".into()));
    }
    if from.scheme() == "https" && next.scheme() != "https" {
        return Err(ProviderError::Rejected(
            "the calendar server redirected to an insecure address".into(),
        ));
    }
    Ok(next)
}

fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    let value = response.headers().get(RETRY_AFTER)?.to_str().ok()?.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let until = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let from = response
        .headers()
        .get(reqwest::header::DATE)
        .and_then(|date| date.to_str().ok())
        .and_then(|date| chrono::DateTime::parse_from_rfc2822(date).ok())
        .map_or_else(chrono::Utc::now, |date| date.with_timezone(&chrono::Utc));
    (until.with_timezone(&chrono::Utc) - from).to_std().ok()
}

impl<A: Authorizer> Transport<A> {
    pub(super) fn new(network: Network, auth: A, site: &Url) -> Result<Self, ProviderError> {
        let site = site
            .host_str()
            .ok_or_else(|| ProviderError::Rejected("the server address has no host".into()))?
            .to_string();
        Ok(Self {
            network,
            auth,
            site: Site::Related(site),
            dialect: &GENERIC,
        })
    }

    /// A transport that only ever talks to `origins`, reading refusals as `dialect` says.
    pub(super) fn exact(
        network: Network,
        auth: A,
        origins: Vec<Origin>,
        dialect: &'static Dialect,
    ) -> Self {
        Self {
            network,
            auth,
            site: Site::Exact(origins),
            dialect,
        }
    }

    pub(super) fn dialect(&self) -> &'static Dialect {
        self.dialect
    }

    /// Refuses an address before anything is sent to it.
    async fn check(&self, url: &Url) -> Result<(), ProviderError> {
        let refused = |why: &str| Err(ProviderError::Rejected(why.to_string()));
        if !url.username().is_empty() || url.password().is_some() {
            return refused("a server address must not contain a user name or password");
        }
        let Some(host) = url.host_str() else {
            return refused("the server address has no host");
        };
        let on_site = match &self.site {
            Site::Related(site) => related(site, host),
            Site::Exact(origins) => within(origins, url),
        };
        if !on_site {
            return refused(
                "the calendar server points to a different site; enter that server's address instead",
            );
        }
        self.network.admit(url).await.map_err(|why| {
            ProviderError::Rejected(
                match why {
                    Refused::Credentials => {
                        "a server address must not contain a user name or password"
                    }
                    Refused::NoHost => "the server address has no host",
                    Refused::Insecure => "calendar servers are only reached over HTTPS",
                    Refused::NotPublic => {
                        "the calendar server's address is not on the public internet"
                    }
                }
                .into(),
            )
        })
    }

    pub(super) async fn send(&self, request: Request<'_>) -> Result<Answer, ProviderError> {
        let unreachable = || ProviderError::Unavailable("no answer".into());
        let method = reqwest::Method::from_bytes(request.method.as_bytes())
            .map_err(|_| ProviderError::Rejected("invalid request".into()))?;
        let safe = matches!(request.method, "GET" | "PROPFIND" | "REPORT");
        let mut url = request.url.clone();
        let mut renewed = false;
        let mut redirects = 0;
        loop {
            // Every address is checked before anything is sent to it: the first one, each
            // redirect, and the same again when a request is repeated with a renewed token.
            self.check(&url).await?;
            let mut builder = self.network.client().request(method.clone(), url.clone());
            if let Some(depth) = request.depth {
                builder = builder.header("Depth", depth);
            }
            if let Some(version) = request.if_match {
                builder = builder.header(IF_MATCH, version);
            }
            if request.if_none_match {
                builder = builder.header(IF_NONE_MATCH, "*");
            }
            if let Some((body, content_type)) = request.body {
                builder = builder
                    .header(CONTENT_TYPE, content_type)
                    .body(body.to_string());
            }
            let mut used = 0;
            if request.authenticated {
                (builder, used) = self.auth.authorize(&url, builder).await?;
            }
            let response = builder.send().await.map_err(|_| unreachable())?;
            let status = response.status().as_u16();
            let header = |name| {
                response
                    .headers()
                    .get(name)
                    .and_then(|value: &reqwest::header::HeaderValue| value.to_str().ok())
                    .map(str::to_string)
            };
            if matches!(status, 301 | 302 | 307 | 308)
                && let Some(location) = header(LOCATION)
            {
                if !safe {
                    // A write is never sent a second time to wherever a server points.
                    return Err(ProviderError::Rejected(
                        "the calendar server moved; connect the account again".into(),
                    ));
                }
                url = redirected(&url, &location, redirects)?;
                redirects += 1;
                continue;
            }
            if status == 401 && request.authenticated {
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
            let challenge = header(WWW_AUTHENTICATE);
            let etag = header(ETAG);
            let location = header(LOCATION);
            let final_url = response.url().clone();
            let mut bytes = Vec::new();
            crate::http::read_capped(response, MAX_ANSWER_BYTES, |chunk, _| {
                bytes.extend_from_slice(chunk);
                Ok(())
            })
            .await
            .map_err(|error| {
                if error.contains("larger") {
                    ProviderError::Incomplete(TOO_LARGE.into())
                } else {
                    ProviderError::Unavailable("the answer was interrupted".into())
                }
            })?;
            let body = String::from_utf8_lossy(&bytes).into_owned();
            // A refusal that says why is read before anyone looks at the status alone.
            if status == 403
                && let Some(error) = self.dialect.forbidden(&body, challenge.as_deref(), wait)
            {
                return Err(error);
            }
            return Ok(Answer {
                status,
                url: final_url,
                etag,
                location,
                body,
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_reasons_of_a_refusal_are_read_from_json_and_xml_and_from_nothing_else() {
        let fields = ["reason", "status"];
        // The older JSON shape, the newer one, and both at once.
        assert_eq!(
            reasons(
                r#"{"error":{"errors":[{"domain":"usageLimits","reason":"rateLimitExceeded","message":"m"}],"code":403,"message":"m"}}"#,
                &fields
            ),
            ["rateLimitExceeded"]
        );
        assert_eq!(
            reasons(
                r#"{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"@type":"t","reason":"SERVICE_DISABLED","metadata":{"service":"caldav.googleapis.com"}}]}}"#,
                &fields
            ),
            ["SERVICE_DISABLED", "PERMISSION_DENIED"]
        );
        // A number or an object under a known name is not a reason.
        assert!(reasons(r#"{"reason":403,"status":{"x":"y"}}"#, &fields).is_empty());
        assert_eq!(
            reasons(r#"{"reason":403,"status":{"reason":"inner"}}"#, &fields),
            ["inner"]
        );
        // XML, whatever the namespace.
        assert_eq!(
            reasons(
                "<?xml version=\"1.0\"?><errors xmlns=\"http://schemas.google.com/g/2005\"><error>\
                 <domain>usageLimits</domain><reason> quotaExceeded </reason></error></errors>",
                &fields
            ),
            ["quotaExceeded"]
        );
        // Anything else has none, and a name in running text is not one.
        for body in [
            "",
            "rateLimitExceeded",
            "<html><body>reason: rateLimitExceeded",
            r#"{"error":{"message":"reason rateLimitExceeded"}}"#,
            r#"{"error":"#,
            "<errors><error><reason>cut off",
        ] {
            assert!(reasons(body, &fields).is_empty(), "{body}");
        }
        // Nesting without end and reasons without end are cut short.
        let deep = format!(
            "{}{{\"reason\":\"deep\"}}{}",
            "[".repeat(40),
            "]".repeat(40)
        );
        assert!(reasons(&deep, &fields).is_empty());
        let many = format!("[{}]", vec![r#"{"reason":"r"}"#; 500].join(","));
        assert_eq!(reasons(&many, &fields).len(), MAX_REASONS);
    }

    #[test]
    fn the_error_of_a_bearer_challenge_is_read_quoted_or_not() {
        for (header, error) in [
            (
                "Bearer error=\"insufficient_scope\"",
                Some("insufficient_scope"),
            ),
            (
                "Bearer realm=\"x\", error=\"insufficient_scope\", scope=\"a b\"",
                Some("insufficient_scope"),
            ),
            ("Bearer error=invalid_token, realm=x", Some("invalid_token")),
            ("Bearer error=invalid_token", Some("invalid_token")),
            ("Bearer realm=\"x\"", None),
            ("", None),
        ] {
            assert_eq!(challenge_error(header), error, "{header}");
        }
    }

    #[test]
    fn a_refusal_means_what_the_dialect_says_and_nothing_where_it_says_nothing() {
        static DIALECT: Dialect = Dialect {
            reason_fields: &["reason"],
            rate_limit_reasons: &["slowDown"],
            setup: &[SetupRule {
                reasons: &["switchedOff"],
                challenges: &["insufficient_scope"],
                problem: SetupProblem::ApiNotEnabled,
                message: "switch it on",
            }],
            forbidden_stops_pass: true,
            strict_sync_errors: true,
            give_up_refused_creates: true,
            calendar_address: None,
        };
        let wait = Some(Duration::from_secs(30));
        assert!(matches!(
            DIALECT.forbidden(r#"{"reason":"SLOWDOWN"}"#, None, wait),
            Some(ProviderError::Busy { retry_after }) if retry_after == wait
        ));
        // Too many requests comes first: it passes by itself.
        assert!(matches!(
            DIALECT.forbidden(
                r#"[{"reason":"switchedOff"},{"reason":"slowDown"}]"#,
                Some("Bearer error=\"insufficient_scope\""),
                None
            ),
            Some(ProviderError::Busy { retry_after: None })
        ));
        for (body, challenge) in [
            (r#"{"reason":"switchedOff"}"#, None),
            ("<e><reason>switchedOff</reason></e>", None),
            ("", Some("Bearer error=\"insufficient_scope\"")),
        ] {
            assert!(
                matches!(
                    DIALECT.forbidden(body, challenge, None),
                    Some(ProviderError::Setup(
                        SetupProblem::ApiNotEnabled,
                        "switch it on"
                    ))
                ),
                "{body} {challenge:?}"
            );
        }
        for (body, challenge) in [
            ("", None),
            (r#"{"reason":"somethingElse"}"#, None),
            (r#"{"other":"slowDown"}"#, None),
            ("", Some("Bearer error=\"invalid_token\"")),
        ] {
            assert!(DIALECT.forbidden(body, challenge, None).is_none(), "{body}");
        }
        assert!(matches!(DIALECT.failure(403), ProviderError::Forbidden));
        // The generic rules read nothing into an answer's text.
        assert!(
            GENERIC
                .forbidden(
                    r#"{"reason":"slowDown"}"#,
                    Some("Bearer error=\"insufficient_scope\""),
                    None
                )
                .is_none()
        );
        assert!(matches!(GENERIC.failure(403), ProviderError::Rejected(_)));
        assert!(matches!(GENERIC.failure(401), ProviderError::Auth));
    }

    #[test]
    fn hosts_of_one_site_are_related_and_others_are_not() {
        assert!(related("caldav.icloud.com", "p42-caldav.icloud.com"));
        assert!(related("fastmail.com", "caldav.fastmail.com"));
        assert!(related("Cloud.Example.org", "cloud.example.org"));
        assert!(!related("caldav.icloud.com", "icloud.com.evil.example"));
        assert!(!related("example.com", "example.org"));
        // Two hosts that only share a top-level domain are different sites.
        assert!(!related("one.com", "two.com"));
        // Nor are two that share a domain anyone can register under.
        assert!(!related("caldav.one.co.uk", "caldav.two.co.uk"));
        assert!(!related("one.co.uk", "two.co.uk"));
        assert!(!related("alice.github.io", "mallory.github.io"));
        assert!(!related("a.b.herokuapp.com", "c.b.herokuapp.com"));
        assert!(related("caldav.one.co.uk", "p01.one.co.uk"));
        assert!(related("one.co.uk", "caldav.one.co.uk"));
        assert!(related("dav.sbb.ch", "p3.sbb.ch"));
        // web.de is a mail and calendar service, not a second level of `.de`; `web` is one
        // under other countries.
        assert!(related("caldav.web.de", "p07-caldav.web.de"));
        assert!(related("web.de", "caldav.web.de"));
        assert!(!related("one.web.za", "two.web.za"));
        assert!(!related("caldav.web.de", "caldav.gmx.de"));
        assert!(!related("127.0.0.1", "localhost"));
        assert!(!related("10.0.0.1", "10.0.0.2"));
    }

    #[test]
    fn paths_compare_the_same_however_they_were_encoded() {
        assert_eq!(
            canonical_path("/cal/user@example.com/a b.ics"),
            canonical_path("/cal/user%40example.com/a%20b.ics")
        );
        assert_eq!(canonical_path("/cal/%e2%82%ac.ics"), "/cal/%E2%82%AC.ics");
        assert_eq!(canonical_path("/cal/100%.ics"), "/cal/100%25.ics");
        assert_eq!(canonical_path("/a/b-c_d.e~f/"), "/a/b-c_d.e~f/");
        // A slash inside a name is not a separator, however its escape is spelled.
        assert_eq!(canonical_path("/cal/a%2Fb.ics"), "/cal/a%2Fb.ics");
        assert_eq!(canonical_path("/cal/a%2fb.ics"), "/cal/a%2Fb.ics");
        assert_ne!(
            canonical_path("/cal/a%2Fb.ics"),
            canonical_path("/cal/a/b.ics")
        );
    }

    #[test]
    fn a_redirect_is_followed_a_few_times_and_never_from_https_to_plain_http() {
        let from = Url::parse("https://dav.example.com/.well-known/caldav").unwrap();
        assert_eq!(
            redirected(&from, "/dav/", 0).unwrap().as_str(),
            "https://dav.example.com/dav/"
        );
        assert_eq!(
            redirected(&from, "https://p12.example.com/1/", MAX_REDIRECTS - 1)
                .unwrap()
                .as_str(),
            "https://p12.example.com/1/"
        );
        assert!(matches!(
            redirected(&from, "/dav/", MAX_REDIRECTS),
            Err(ProviderError::Unavailable(_))
        ));
        for insecure in [
            "http://dav.example.com/dav/",
            "//dav.example.com:80/",
            "ftp://dav.example.com/",
        ] {
            let next = redirected(&from, insecure, 0);
            assert!(
                matches!(&next, Err(ProviderError::Rejected(_)))
                    || next.as_ref().is_ok_and(|next| next.scheme() == "https"),
                "{insecure}: {next:?}"
            );
        }
        assert!(matches!(
            redirected(&from, "http://dav.example.com/dav/", 0),
            Err(ProviderError::Rejected(_))
        ));
        assert!(matches!(
            redirected(&from, "https://exa mple.com:99999/", 0),
            Err(ProviderError::Incomplete(_))
        ));
        // The test server speaks plain HTTP: there a redirect may stay on it or go up.
        let plain = Url::parse("http://caldav.test:8080/").unwrap();
        assert!(redirected(&plain, "/dav/", 0).is_ok());
    }

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    #[test]
    fn nothing_is_sent_to_private_addresses_plain_http_or_addresses_with_credentials() {
        let auth = BasicAuth::new("user", "hunter2-secret");
        let site = Url::parse("https://192.168.1.10/").unwrap();
        let transport = Transport::new(Network::public().unwrap(), auth.clone(), &site).unwrap();
        for (base, address) in [
            ("https://192.168.1.10/", "https://192.168.1.10/dav/"),
            ("https://127.0.0.1/", "https://127.0.0.1/dav/"),
            ("https://[::1]/", "https://[::1]/dav/"),
            ("https://example.com/", "http://example.com/dav/"),
            ("https://example.com/", "https://user:pass@example.com/dav/"),
        ] {
            let transport = Transport {
                site: Site::Related(Url::parse(base).unwrap().host_str().unwrap().to_string()),
                ..transport.clone()
            };
            let url = Url::parse(address).unwrap();
            let error = block_on(transport.send(Request::new("PROPFIND", &url))).unwrap_err();
            assert!(
                matches!(error, ProviderError::Rejected(_)),
                "{address}: {error:?}"
            );
            assert!(!error.to_string().contains("hunter2"));
        }
        assert_eq!(format!("{auth:?}"), "BasicAuth(..)");
    }
}
