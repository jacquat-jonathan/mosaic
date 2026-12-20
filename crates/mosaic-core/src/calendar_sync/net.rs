//! Where calendar sync may send a request: the client, and the checks an address passes before
//! anything is sent to it. Shared by the CalDAV transport and the OAuth token client.
//!
//! The rules are the calendar feeds' (`calendar_subscriptions`): HTTPS only, public internet
//! addresses only, redirects never followed by the client itself.

use crate::calendar_subscriptions::{Addresses, ensure_reachable};
use reqwest::Url;
use std::time::Duration;

/// One request, body included. Longer than a feed download: a listing of a large calendar is
/// computed by the server before the first byte arrives.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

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

/// Why an address is refused before anything is sent to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Refused {
    /// It carries a user name or a password.
    Credentials,
    NoHost,
    /// Not HTTPS.
    Insecure,
    /// Not on the public internet.
    NotPublic,
}

impl Network {
    /// The real thing: HTTPS to public addresses.
    pub fn public() -> Result<Self, super::provider::ProviderError> {
        Ok(Self {
            client: crate::http::manual_redirect_client(REQUEST_TIMEOUT).map_err(|_| {
                super::provider::ProviderError::Unavailable("couldn't start a connection".into())
            })?,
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

    /// Only a test network reaches anything over plain HTTP.
    pub(super) fn allows_plain_http(&self) -> bool {
        !matches!(self.reach, Reach::Public)
    }

    /// The client. It follows no redirect: whoever sends decides about each address first.
    pub(super) fn client(&self) -> &reqwest::Client {
        &self.client
    }

    /// Refuses an address this network doesn't reach, before anything is sent to it.
    pub(super) async fn admit(&self, url: &Url) -> Result<(), Refused> {
        if !url.username().is_empty() || url.password().is_some() {
            return Err(Refused::Credentials);
        }
        if url.host_str().is_none() {
            return Err(Refused::NoHost);
        }
        match &self.reach {
            Reach::Public => {
                if url.scheme() != "https" {
                    return Err(Refused::Insecure);
                }
                ensure_reachable(url, Addresses::Public)
                    .await
                    .map_err(|_| Refused::NotPublic)
            }
            #[cfg(any(test, feature = "test-support"))]
            Reach::Local(names) => {
                let host = url.host_str().unwrap_or_default();
                let loopback = host
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback());
                if loopback || names.iter().any(|name| name.eq_ignore_ascii_case(host)) {
                    Ok(())
                } else {
                    Err(Refused::NotPublic)
                }
            }
        }
    }
}

/// A scheme, host and port: the unit a credential is bound to. Two addresses with the same
/// origin reach the same server; nothing else is assumed to.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct Origin {
    scheme: String,
    host: String,
    port: u16,
}

impl Origin {
    /// The origin of an address, when it has a host and a known port.
    pub fn of(url: &Url) -> Option<Self> {
        Some(Self {
            scheme: url.scheme().to_ascii_lowercase(),
            host: url.host_str()?.to_ascii_lowercase(),
            port: url.port_or_known_default()?,
        })
    }

    /// The origin of an address written as text (`https://oauth2.googleapis.com`).
    pub fn parse(address: &str) -> Option<Self> {
        Self::of(&Url::parse(address).ok()?)
    }
}

/// Whether `url` is at one of `origins`, exactly: the same scheme, host and port.
pub(super) fn within(origins: &[Origin], url: &Url) -> bool {
    Origin::of(url).is_some_and(|origin| origins.contains(&origin))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_origin_is_the_scheme_the_host_and_the_port_and_nothing_looser() {
        let google = [Origin::parse("https://apidata.googleusercontent.com").unwrap()];
        let at = |address: &str| within(&google, &Url::parse(address).unwrap());
        assert!(at("https://apidata.googleusercontent.com/caldav/v2/"));
        assert!(at("https://APIDATA.googleusercontent.com:443/x"));
        // Another host of the same domain, a subdomain, another port, another scheme.
        assert!(!at("https://lh3.googleusercontent.com/caldav/v2/"));
        assert!(!at("https://evil.apidata.googleusercontent.com/"));
        assert!(!at("https://apidata.googleusercontent.com:8443/"));
        assert!(!at("http://apidata.googleusercontent.com/"));
        assert!(!at("https://apidata.googleusercontent.com.evil.example/"));
        assert_eq!(Origin::parse("not an address"), None);
    }
}
