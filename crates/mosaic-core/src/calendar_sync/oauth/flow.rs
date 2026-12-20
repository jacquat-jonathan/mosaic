//! One sign-in: from the address for the browser to the tokens.

use super::super::net::Network;
use super::listener::{Listener, Outcome};
use super::token::{self, TokenError};
use super::{
    ClientSecret, OAuthClient, OAuthConfig, Secret, SignInError, challenge, random_secret,
};
use reqwest::Url;
use std::time::Duration;

pub use super::listener::Cancel;

/// How long a sign-in waits for the browser.
const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// What a completed sign-in gives: an access token for now and a refresh token to keep.
pub struct Tokens {
    pub(in super::super) access: Secret,
    pub(in super::super) expires_in: Option<Duration>,
    pub(in super::super) refresh: Secret,
}

impl std::fmt::Debug for Tokens {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Tokens(..)")
    }
}

/// A sign-in that waits for the person to finish it in their browser.
pub struct PendingSignIn {
    url: String,
    redirect_uri: String,
    verifier: Secret,
    listener: Listener,
    config: OAuthConfig,
    client: OAuthClient,
}

impl std::fmt::Debug for PendingSignIn {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The address holds the state; the verifier is the other half of the proof.
        f.write_str("PendingSignIn(..)")
    }
}

/// Starts a sign-in: opens the loopback listener and returns the address the host opens in the
/// system browser. Nothing has been sent anywhere yet.
pub fn begin(
    network: &Network,
    config: &OAuthConfig,
    client: &OAuthClient,
) -> Result<PendingSignIn, SignInError> {
    begin_within(network, config, client, SIGN_IN_TIMEOUT)
}

/// [`begin`] with another wait for the browser (tests).
pub(in super::super) fn begin_within(
    network: &Network,
    config: &OAuthConfig,
    client: &OAuthClient,
    timeout: Duration,
) -> Result<PendingSignIn, SignInError> {
    if client.id.trim().is_empty()
        || (config.client_secret == ClientSecret::Required && client.secret.is_none())
    {
        return Err(SignInError::MissingClient);
    }
    let mut url =
        Url::parse(&config.authorization_endpoint).map_err(|_| SignInError::Misconfigured)?;
    let secure = |url: &Url| url.scheme() == "https" || network.allows_plain_http();
    let token_endpoint =
        Url::parse(&config.token_endpoint).map_err(|_| SignInError::Misconfigured)?;
    if !secure(&url) || !secure(&token_endpoint) || !config.redirect_path.starts_with('/') {
        return Err(SignInError::Misconfigured);
    }
    let state = random_secret()?;
    let verifier = random_secret()?;
    let listener = Listener::start_reading_codes(
        state.clone(),
        config.redirect_path.clone(),
        config.description_code_prefix,
        timeout,
    )
    .map_err(|_| SignInError::Listener)?;
    let redirect_uri = format!(
        "http://127.0.0.1:{}{}",
        listener.port(),
        config.redirect_path
    );
    url.query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", client.id.trim())
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", &config.scopes.join(" "))
        .append_pair("state", state.expose())
        .append_pair("code_challenge", &challenge(&verifier))
        .append_pair("code_challenge_method", "S256")
        .extend_pairs(&config.authorization_parameters);
    Ok(PendingSignIn {
        url: url.into(),
        redirect_uri,
        verifier,
        listener,
        config: config.clone(),
        client: client.clone(),
    })
}

impl PendingSignIn {
    /// The address to open in the system browser. It is for the browser only: it is not logged
    /// or stored.
    pub fn url(&self) -> &str {
        &self.url
    }

    /// A handle that ends the wait for the browser from elsewhere.
    pub fn canceller(&self) -> Cancel {
        self.listener.canceller()
    }

    /// The address the sign-in listens on for the browser.
    #[cfg(test)]
    pub(in super::super) fn listens_at(&self) -> std::net::SocketAddr {
        self.listener.address()
    }

    /// Whether the sign-in's port is closed, also after the sign-in itself is gone.
    #[cfg(test)]
    pub(in super::super) fn port_watch(&self) -> super::listener::PortWatch {
        self.listener.port_watch()
    }

    pub(in super::super) fn client(&self) -> &OAuthClient {
        &self.client
    }

    /// Waits for the browser to come back and exchanges the code. Tokens that came without
    /// what the sign-in needs (a refresh token, the scopes) are revoked and dropped.
    pub async fn finish(self, network: &Network) -> Result<Tokens, SignInError> {
        let code = match self.listener.outcome().await {
            Outcome::Code(code) => code,
            Outcome::Denied => return Err(SignInError::Denied),
            Outcome::Failed => return Err(SignInError::Failed),
            Outcome::Service { code, denied } => {
                return Err(self
                    .config
                    .sign_in_sentence(Some(code))
                    .unwrap_or(match denied {
                        true => SignInError::Denied,
                        false => SignInError::Failed,
                    }));
            }
            Outcome::TimedOut => return Err(SignInError::TimedOut),
            Outcome::Cancelled => return Err(SignInError::Cancelled),
        };
        let granted = token::exchange(
            network,
            &self.config,
            &self.client,
            &code,
            &self.verifier,
            &self.redirect_uri,
        )
        .await
        .map_err(|error| match error {
            TokenError::InvalidGrant(code) => self
                .config
                .sign_in_sentence(code)
                .unwrap_or(SignInError::CodeRefused),
            TokenError::ClientRefused(code) => self
                .config
                .sign_in_sentence(code)
                .unwrap_or(SignInError::ClientRefused),
            TokenError::Refused(code) => self
                .config
                .sign_in_sentence(code)
                .unwrap_or(SignInError::Refused),
            TokenError::Busy(_) => SignInError::Busy,
            TokenError::Unreachable => SignInError::Unreachable,
            TokenError::NotAllowed => SignInError::Misconfigured,
        })?;
        // An answer that names no scopes grants what was asked for (RFC 6749 section 5.1).
        let missing_scope = granted
            .scopes
            .as_ref()
            .is_some_and(|scopes| !self.config.grants_required(scopes));
        let problem = match (&granted.refresh, missing_scope) {
            (_, true) => Some(SignInError::ScopeNotGranted),
            (None, false) => Some(SignInError::NoRefreshToken),
            (Some(_), false) => None,
        };
        if let Some(problem) = problem {
            // What was granted is of no use: the service is told to forget it.
            let token = granted.refresh.as_ref().unwrap_or(&granted.access);
            token::revoke(network, &self.config, token).await;
            return Err(problem);
        }
        let Some(refresh) = granted.refresh else {
            return Err(SignInError::NoRefreshToken);
        };
        Ok(Tokens {
            access: granted.access,
            expires_in: granted.expires_in,
            refresh,
        })
    }
}
