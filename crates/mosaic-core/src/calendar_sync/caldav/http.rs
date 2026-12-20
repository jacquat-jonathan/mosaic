//! The HTTP side of CalDAV: one place that decides where a request may go and what goes with it.
//!
//! The rules are the calendar feeds' (`calendar_subscriptions`): HTTPS only, public internet
//! addresses only, redirects followed by hand so every address is checked first, at most five of
//! them, answers capped in size. On top of that, an account's credentials only ever go to the
//! site the account was connected to.

use super::super::provider::ProviderError;
use crate::calendar_subscriptions::{Addresses, ensure_reachable};
use reqwest::Url;
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MATCH, IF_NONE_MATCH, LOCATION, RETRY_AFTER};
use std::future::Future;
use std::time::Duration;

/// The largest answer that is read (the calendar feeds' limit).
pub(super) const MAX_ANSWER_BYTES: u64 = 10 * 1024 * 1024;
const MAX_REDIRECTS: usize = 5;
/// One request, body included. Longer than a feed download: a listing of a large calendar is
/// computed by the server before the first byte arrives.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// What [`ProviderError::Incomplete`] says when an answer was over the size limit.
pub(super) const TOO_LARGE: &str = "the answer is larger than 10 MB";

/// How requests are signed. Basic authentication here; OAuth adds a bearer token the same way.
pub trait Authorizer: Sync {
    /// Adds the credentials to a request.
    fn authorize(
        &self,
        request: reqwest::RequestBuilder,
    ) -> impl Future<Output = Result<reqwest::RequestBuilder, ProviderError>> + Send;

    /// The server refused the credentials (401). `true`: they were renewed (a refreshed token)
    /// and the request is worth one more try.
    fn refused(&self) -> impl Future<Output = bool> + Send {
        async { false }
    }
}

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
        request: reqwest::RequestBuilder,
    ) -> Result<reqwest::RequestBuilder, ProviderError> {
        Ok(request.basic_auth(&self.username, Some(&self.password)))
    }
}

/// Which hosts requests may go to.
#[derive(Debug, Clone)]
enum Reach {
    /// Public internet addresses, over HTTPS.
    Public,
    /// A test server on this computer: loopback addresses and these names, also over plain HTTP.
    #[cfg(any(test, feature = "test-support"))]
    Local(Vec<String>),
}

/// The client and address policy requests are sent with.
#[derive(Debug, Clone)]
pub struct Network {
    client: reqwest::Client,
    reach: Reach,
}

impl Network {
    /// The real thing: HTTPS to public addresses.
    pub fn public() -> Result<Self, ProviderError> {
        Ok(Self {
            client: crate::http::manual_redirect_client(REQUEST_TIMEOUT)
                .map_err(|_| ProviderError::Unavailable("couldn't start a connection".into()))?,
            reach: Reach::Public,
        })
    }

    /// For tests against a server on this computer: each of `names` resolves to its address,
    /// plain HTTP is allowed, and no other host is reachable.
    #[cfg(any(test, feature = "test-support"))]
    pub fn local(names: &[(String, std::net::SocketAddr)]) -> Self {
        Self {
            client: crate::http::local_test_client(REQUEST_TIMEOUT, names)
                .expect("a local test client"),
            reach: Reach::Local(names.iter().map(|(name, _)| name.clone()).collect()),
        }
    }
}

impl Network {
    /// Only a test network reaches anything over plain HTTP.
    pub(super) fn allows_plain_http(&self) -> bool {
        !matches!(self.reach, Reach::Public)
    }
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
    matches!((parent(&a), parent(&b)), (Some(a), Some(b)) if a == b && a.contains('.'))
}

/// A path as Mosaic stores and compares it: every byte that isn't unreserved is percent-encoded,
/// so `@` and `%40` (which servers use interchangeably) are one path.
pub(super) fn canonical_path(path: &str) -> String {
    let mut bytes = Vec::with_capacity(path.len());
    let raw = path.as_bytes();
    let mut index = 0;
    while index < raw.len() {
        let hex = |byte: u8| (byte as char).to_digit(16);
        match (raw[index], raw.get(index + 1), raw.get(index + 2)) {
            (b'%', Some(high), Some(low)) if hex(*high).is_some() && hex(*low).is_some() => {
                bytes.push((hex(*high).unwrap_or(0) * 16 + hex(*low).unwrap_or(0)) as u8);
                index += 3;
            }
            (byte, _, _) => {
                bytes.push(byte);
                index += 1;
            }
        }
    }
    let mut canonical = String::with_capacity(bytes.len());
    for byte in bytes {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/') {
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
    /// The host the account was connected to; requests only go to its site.
    site: String,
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
            site,
        })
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
        if !related(&self.site, host) {
            return refused(
                "the calendar server points to a different site; enter that server's address instead",
            );
        }
        match &self.network.reach {
            Reach::Public => {
                if url.scheme() != "https" {
                    return refused("calendar servers are only reached over HTTPS");
                }
                ensure_reachable(url, Addresses::Public).await.map_err(|_| {
                    ProviderError::Rejected(
                        "the calendar server's address is not on the public internet".into(),
                    )
                })
            }
            #[cfg(any(test, feature = "test-support"))]
            Reach::Local(names) => {
                let loopback = host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback());
                if loopback || names.iter().any(|name| name.eq_ignore_ascii_case(host)) {
                    Ok(())
                } else {
                    refused("the calendar server's address is not on the public internet")
                }
            }
        }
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
            self.check(&url).await?;
            let mut builder = self.network.client.request(method.clone(), url.clone());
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
            if request.authenticated {
                builder = self.auth.authorize(builder).await?;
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
                let next = url
                    .join(&location)
                    .map_err(|_| ProviderError::Incomplete("an invalid redirect".into()))?;
                if redirects >= MAX_REDIRECTS {
                    return Err(ProviderError::Unavailable("too many redirects".into()));
                }
                if url.scheme() == "https" && next.scheme() != "https" {
                    return Err(ProviderError::Rejected(
                        "the calendar server redirected to an insecure address".into(),
                    ));
                }
                redirects += 1;
                url = next;
                continue;
            }
            if status == 401 && request.authenticated {
                if !renewed && self.auth.refused().await {
                    renewed = true;
                    continue;
                }
                return Err(ProviderError::Auth);
            }
            if matches!(status, 429 | 503) {
                return Err(ProviderError::Busy {
                    retry_after: retry_after(&response),
                });
            }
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
            return Ok(Answer {
                status,
                url: final_url,
                etag,
                location,
                body: String::from_utf8_lossy(&bytes).into_owned(),
            });
        }
    }
}

/// What a status that no caller expected means.
pub(super) fn failure(status: u16) -> ProviderError {
    match status {
        401 => ProviderError::Auth,
        404 | 410 => ProviderError::NotFound,
        412 => ProviderError::Conflict { remote_id: None },
        500..=599 => ProviderError::Unavailable(format!("HTTP {status}")),
        _ => ProviderError::Rejected(format!("HTTP {status}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hosts_of_one_site_are_related_and_others_are_not() {
        assert!(related("caldav.icloud.com", "p42-caldav.icloud.com"));
        assert!(related("fastmail.com", "caldav.fastmail.com"));
        assert!(related("Cloud.Example.org", "cloud.example.org"));
        assert!(!related("caldav.icloud.com", "icloud.com.evil.example"));
        assert!(!related("example.com", "example.org"));
        // Two hosts that only share a top-level domain are different sites.
        assert!(!related("one.com", "two.com"));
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
    }

    fn block_on<T>(future: impl Future<Output = T>) -> T {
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
                site: Url::parse(base).unwrap().host_str().unwrap().to_string(),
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
