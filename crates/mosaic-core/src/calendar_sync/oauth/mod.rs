//! Signing in with OAuth 2.0 as an installed app (RFC 8252): the authorization-code flow with
//! PKCE and a loopback redirect, the token endpoint, and the bearer that signs requests.
//!
//! Nothing here knows a calendar service. What differs between services is data
//! ([`OAuthConfig`]): the endpoints, the scopes, extra parameters, whether there is a client
//! secret or a revoke endpoint, and the exact origins tokens may be sent to. Google is described
//! in `calendar_sync::google`; Microsoft fits the same shape.
//!
//! - [`begin`] opens a listener on a loopback port and returns the address for the system browser
//!   ([`PendingSignIn`]); the host opens it. No webview is involved.
//! - [`PendingSignIn::finish`] waits for the redirect and exchanges the code.
//! - [`OAuthBearer`] is the [`Authorizer`] of an account: the refresh token lives in the Keychain,
//!   the access token in memory only.
//!
//! Tokens, codes, verifiers and client secrets are [`Secret`]s: they never appear in an error, a
//! log line or `Debug` output, and no answer of the token endpoint is ever shown or stored.

mod bearer;
mod flow;
mod listener;
mod token;

use super::provider::SetupProblem;
pub use bearer::{OAuthBearer, TokenCache};
#[cfg(any(test, feature = "test-support"))]
pub(super) use flow::begin_within;
pub use flow::{Cancel, PendingSignIn, Tokens, begin};
pub(super) use token::revoke;

use super::net::Origin;
use super::provider::ProviderError;
use reqwest::Url;
use sha2::{Digest, Sha256};
use std::future::Future;

/// How requests are signed: a user name and password, or a bearer token.
pub trait Authorizer: Sync {
    /// Adds the credentials to a request that goes to `url`, or refuses to: credentials are only
    /// given to the addresses they are for. The number names the credentials that were used, for
    /// [`Authorizer::refused`].
    fn authorize(
        &self,
        url: &Url,
        request: reqwest::RequestBuilder,
    ) -> impl Future<Output = Result<(reqwest::RequestBuilder, u64), ProviderError>> + Send;

    /// The server refused the credentials named `used` (401). `true`: they were renewed (a
    /// refreshed token) and the request is worth one more try.
    fn refused(&self, _used: u64) -> impl Future<Output = Result<bool, ProviderError>> + Send {
        async { Ok(false) }
    }
}

/// A token, a code, a verifier or a client secret. It shows as `Secret(..)` wherever it is
/// printed; the value is only read where it is sent.
#[derive(Clone, PartialEq, Eq)]
pub struct Secret(String);

impl Secret {
    pub fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    /// The value, for the one place that sends it.
    pub(super) fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Secret {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Secret(..)")
    }
}

/// Whether a service's token endpoint wants a client secret.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClientSecret {
    /// The token endpoint refuses requests without one (Google's "Desktop app" clients, whose
    /// secret is not confidential but is required).
    Required,
    /// Sent when the person entered one.
    Optional,
    /// A public client: none is ever sent.
    Never,
}

/// What signing in to one service needs. All of it is data; nothing in the flow is written for
/// one service.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthConfig {
    /// Where the browser is sent. With a tenant, the tenant is part of this address.
    pub authorization_endpoint: String,
    pub token_endpoint: String,
    /// Where a token is revoked when the account is removed; `None`: the service has no such
    /// endpoint, and removing the account only forgets the token.
    pub revoke_endpoint: Option<String>,
    /// The exact origins the token and revoke endpoints are at. Codes, tokens and the client
    /// secret are sent nowhere else, and no redirect from them is followed.
    pub origins: Vec<Origin>,
    /// The scopes asked for.
    pub scopes: Vec<String>,
    /// The scopes that must have been granted for the sign-in to count: a person can untick
    /// some on the consent page.
    pub required_scopes: Vec<String>,
    /// Parameters added to the authorization request (`access_type=offline`).
    pub authorization_parameters: Vec<(String, String)>,
    pub client_secret: ClientSecret,
    /// The path of the loopback redirect address (`/`).
    pub redirect_path: String,
    /// The resource the scopes are named under (`https://graph.microsoft.com/`), for a service
    /// whose token answer may name a scope with or without it and in another case. `None`: a
    /// granted scope must equal a required one exactly (Google).
    pub scope_resource: Option<String>,
    /// The service's own numbered error codes that Mosaic knows a sentence or a meaning for.
    /// Empty: none (Google). A code is read from a token answer's `error_codes`, and from the
    /// start of a redirect's `error_description` when `description_code_prefix` is set.
    pub service_codes: &'static [ServiceCode],
    /// What a redirect's `error_description` starts with before the code's digits (`AADSTS`).
    /// Only that prefix and at most ten digits right after it are read; nothing else of the
    /// description is kept. `None`: the description is not read at all.
    pub description_code_prefix: Option<&'static str>,
}

/// One numbered error code of a sign-in service, and what Mosaic makes of it. All of it is
/// fixed text: nothing the service sent is shown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceCode {
    pub code: u32,
    /// What a sign-in that fails with this code says ([`SignInError::Service`]). `None`: the
    /// sign-in ends as it would without the code.
    pub sentence: Option<&'static str>,
    /// What a renewal of the access token that fails with this code means for the account.
    /// `None`: what the token endpoint's `error` says, as without the code.
    pub on_renewal: Option<RenewalRefusal>,
}

/// What a numbered code met while renewing an access token means for the account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RenewalRefusal {
    /// The sign-in is no longer good: the account asks to be signed in again.
    Auth,
    /// Something outside Mosaic has to be set up first; the account shows the sentence.
    Setup(SetupProblem, &'static str),
}

impl OAuthConfig {
    /// Whether the scopes a token answer names include every required one.
    pub(super) fn grants_required(&self, granted: &[String]) -> bool {
        self.required_scopes.iter().all(|required| {
            granted
                .iter()
                .any(|scope| self.same_scope(scope.as_str(), required.as_str()))
        })
    }

    /// What Mosaic knows about a service's numbered code.
    pub(super) fn service_code(&self, code: Option<u32>) -> Option<&'static ServiceCode> {
        let code = code?;
        self.service_codes.iter().find(|known| known.code == code)
    }

    /// The fixed sentence a sign-in that failed with `code` ends with, if Mosaic has one.
    pub(super) fn sign_in_sentence(&self, code: Option<u32>) -> Option<SignInError> {
        self.service_code(code)
            .and_then(|known| known.sentence)
            .map(SignInError::Service)
    }

    /// Two scope names mean the same scope: equal, or, with a resource set, equal ignoring
    /// ASCII case once the resource prefix is taken off either.
    fn same_scope(&self, a: &str, b: &str) -> bool {
        let Some(resource) = self.scope_resource.as_deref() else {
            return a == b;
        };
        let bare = |scope: &str| -> String {
            let lower = scope.to_ascii_lowercase();
            match lower.strip_prefix(&resource.to_ascii_lowercase()) {
                Some(rest) if !rest.is_empty() => rest.to_string(),
                _ => lower,
            }
        };
        bare(a) == bare(b)
    }
}

/// The app's registration at the service: the owner's own, entered in Settings.
#[derive(Clone, PartialEq, Eq)]
pub struct OAuthClient {
    pub id: String,
    pub secret: Option<Secret>,
}

impl std::fmt::Debug for OAuthClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("OAuthClient")
            .field("id", &self.id)
            .field("secret", &self.secret.as_ref().map(|_| ".."))
            .finish()
    }
}

impl OAuthClient {
    /// Reads the file a service lets the owner download for a client
    /// (`{"installed": {"client_id": ..., "client_secret": ...}}`).
    pub fn from_file(text: &str) -> Result<Self, SignInError> {
        #[derive(serde::Deserialize)]
        struct Entry {
            client_id: String,
            client_secret: Option<String>,
        }
        #[derive(serde::Deserialize)]
        struct File {
            installed: Option<Entry>,
            web: Option<Entry>,
        }
        let file: File = serde_json::from_str(text).map_err(|_| SignInError::ClientFile)?;
        // A "web" client can't be used: it has no loopback redirect.
        let entry = match (file.installed, file.web) {
            (Some(entry), _) => entry,
            (None, _) => return Err(SignInError::ClientFile),
        };
        let id = entry.client_id.trim().to_string();
        if id.is_empty() {
            return Err(SignInError::ClientFile);
        }
        Ok(Self {
            id,
            secret: entry
                .client_secret
                .filter(|secret| !secret.trim().is_empty())
                .map(|secret| Secret::new(secret.trim())),
        })
    }
}

/// Why a sign-in didn't complete. The messages are for the person; none holds anything the
/// service or the browser sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SignInError {
    #[error("enter the OAuth client id and secret in Settings first")]
    MissingClient,
    #[error("this is not the file of a \"Desktop app\" OAuth client")]
    ClientFile,
    #[error("the sign-in settings are invalid")]
    Misconfigured,
    #[error("couldn't open a local port for the sign-in to return to")]
    Listener,
    #[error("the sign-in was cancelled")]
    Cancelled,
    #[error("the sign-in wasn't finished within five minutes; start it again")]
    TimedOut,
    #[error("access was refused in the browser")]
    Denied,
    #[error("the sign-in was not completed in the browser")]
    Failed,
    #[error("Calendar access was not granted")]
    ScopeNotGranted,
    #[error("the sign-in didn't include permission to stay signed in; start it again")]
    NoRefreshToken,
    #[error("the OAuth client id or secret was refused; check them in Settings")]
    ClientRefused,
    #[error("the sign-in service refused the sign-in; start it again")]
    CodeRefused,
    #[error("the sign-in service refused the request")]
    Refused,
    #[error("the sign-in service is busy; try again later")]
    Busy,
    #[error("the sign-in service couldn't be reached")]
    Unreachable,
    /// The service named a numbered error Mosaic has a fixed sentence for
    /// ([`OAuthConfig::service_codes`]).
    #[error("{0}")]
    Service(&'static str),
}

impl From<SignInError> for crate::error::Error {
    fn from(error: SignInError) -> Self {
        crate::error::Error::Invalid(error.to_string())
    }
}

/// Base64 for URLs, without padding (RFC 4648 section 5).
pub(crate) fn base64url(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let bytes = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let value = u32::from(bytes[0]) << 16 | u32::from(bytes[1]) << 8 | u32::from(bytes[2]);
        for index in 0..=chunk.len() {
            output.push(TABLE[(value >> (18 - 6 * index) & 63) as usize] as char);
        }
    }
    output
}

/// 32 bytes from the operating system's random number generator, as 43 URL-safe characters.
pub(super) fn random_secret() -> Result<Secret, SignInError> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| SignInError::Listener)?;
    Ok(Secret::new(base64url(&bytes)))
}

/// The PKCE challenge of a verifier (RFC 7636, `S256`).
pub(super) fn challenge(verifier: &Secret) -> String {
    base64url(&Sha256::digest(verifier.expose().as_bytes()))
}

/// Compares two values in time that depends on neither: the digests are compared, every byte.
pub(super) fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a.as_bytes()), Sha256::digest(b.as_bytes()));
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_matches_the_rfc() {
        // RFC 4648 section 10, in the URL alphabet without padding.
        for (plain, encoded) in [
            ("", ""),
            ("f", "Zg"),
            ("fo", "Zm8"),
            ("foo", "Zm9v"),
            ("foob", "Zm9vYg"),
            ("fooba", "Zm9vYmE"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64url(plain.as_bytes()), encoded);
        }
        assert_eq!(base64url(&[0xfb, 0xff, 0xbe]), "-_--");
    }

    #[test]
    fn the_pkce_challenge_matches_the_rfc() {
        // RFC 7636 appendix B.
        let verifier = Secret::new("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk");
        assert_eq!(
            challenge(&verifier),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn random_secrets_are_long_url_safe_and_never_the_same() {
        let (a, b) = (random_secret().unwrap(), random_secret().unwrap());
        assert_ne!(a.expose(), b.expose());
        for secret in [&a, &b] {
            assert_eq!(secret.expose().len(), 43);
            assert!(
                secret
                    .expose()
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            );
        }
    }

    #[test]
    fn scopes_match_exactly_without_a_resource_and_by_name_with_one() {
        let config = |resource: Option<&str>| OAuthConfig {
            authorization_endpoint: "https://login.example.test/authorize".into(),
            token_endpoint: "https://login.example.test/token".into(),
            revoke_endpoint: None,
            origins: Vec::new(),
            scopes: Vec::new(),
            required_scopes: vec![
                "https://api.example.test/Calendars.ReadWrite".into(),
                "https://api.example.test/User.Read".into(),
            ],
            authorization_parameters: Vec::new(),
            client_secret: ClientSecret::Never,
            redirect_path: "/".into(),
            scope_resource: resource.map(str::to_string),
            service_codes: &[],
            description_code_prefix: None,
        };
        let granted = |scopes: &[&str]| scopes.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let exact = config(None);
        assert!(exact.grants_required(&granted(&[
            "https://api.example.test/User.Read",
            "https://api.example.test/Calendars.ReadWrite",
        ])));
        // Without a resource nothing but the exact name counts.
        for other in [
            &["Calendars.ReadWrite", "User.Read"][..],
            &[
                "https://api.example.test/calendars.readwrite",
                "https://api.example.test/User.Read",
            ][..],
            &["https://api.example.test/User.Read"][..],
        ] {
            assert!(!exact.grants_required(&granted(other)), "{other:?}");
        }
        let resource = config(Some("https://api.example.test/"));
        for named in [
            &["calendars.readwrite", "USER.READ", "offline_access"][..],
            &["https://api.example.test/Calendars.ReadWrite", "User.Read"][..],
            &["HTTPS://API.EXAMPLE.TEST/calendars.readwrite", "user.read"][..],
        ] {
            assert!(resource.grants_required(&granted(named)), "{named:?}");
        }
        for short in [
            &["Calendars.Read", "User.Read"][..],
            &["User.Read"][..],
            // Another resource's scope of the same name is not this one.
            &[
                "https://other.example.test/Calendars.ReadWrite",
                "User.Read",
            ][..],
            &["https://api.example.test/", "User.Read"][..],
        ] {
            assert!(!resource.grants_required(&granted(short)), "{short:?}");
        }
    }

    #[test]
    fn values_compare_equal_only_when_they_are() {
        assert!(same("abc", "abc"));
        assert!(!same("abc", "abd"));
        assert!(!same("abc", "abcd"));
        assert!(!same("", "a"));
    }

    #[test]
    fn a_downloaded_client_file_is_read_and_its_secret_never_printed() {
        let client = OAuthClient::from_file(
            r#"{"installed":{"client_id":"123-abc.apps.googleusercontent.com","project_id":"p",
                "auth_uri":"https://accounts.google.com/o/oauth2/auth",
                "token_uri":"https://oauth2.googleapis.com/token",
                "client_secret":"GOCSPX-not-a-real-secret","redirect_uris":["http://localhost"]}}"#,
        )
        .unwrap();
        assert_eq!(client.id, "123-abc.apps.googleusercontent.com");
        assert_eq!(
            client.secret.as_ref().map(Secret::expose),
            Some("GOCSPX-not-a-real-secret")
        );
        assert!(!format!("{client:?}").contains("GOCSPX"));
        // A web client has no loopback redirect; anything else is not a client file.
        for other in [
            r#"{"web":{"client_id":"1","client_secret":"s"}}"#,
            r#"{"installed":{"client_id":" "}}"#,
            "not json",
        ] {
            assert_eq!(
                OAuthClient::from_file(other),
                Err(SignInError::ClientFile),
                "{other}"
            );
        }
    }
}
