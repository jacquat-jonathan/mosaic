//! The bearer token of an OAuth account.
//!
//! The refresh token is in the Keychain under the account's secret id and is read from there
//! each time a new access token is needed, so two programs on one account (the app and the
//! command-line tool) see each other's renewals. The access token is only ever in memory. One
//! request at a time renews it, within one process; the others wait for that one.

use super::super::net::{Network, Origin, within};
use super::super::provider::{ProviderError, SetupProblem};
use super::token::{self, TokenError};
use super::{Authorizer, OAuthClient, OAuthConfig, Secret, Tokens};
use crate::calendar_subscriptions::SecretStore;
use reqwest::Url;
use reqwest::header::{AUTHORIZATION, HeaderValue};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::task::{Poll, Waker};
use std::time::{Duration, Instant};

/// What an account says when the token endpoint no longer takes the client id or secret.
const CLIENT_REFUSED: &str = "the OAuth client id or secret was refused; check them in Settings";

/// An access token is renewed this long before it runs out (or half its life, if that is less).
const EXPIRY_MARGIN: Duration = Duration::from_secs(60);

struct Access {
    token: Secret,
    /// When to stop using it; `None`: until the server refuses it.
    usable_until: Option<Instant>,
}

#[derive(Default)]
struct State {
    access: Option<Access>,
    /// Counts the access tokens this slot has held, so a refusal names the one it is about.
    generation: u64,
    /// A request is at the token endpoint.
    renewing: bool,
    waiting: Vec<Waker>,
}

/// One account's access token.
#[derive(Default)]
struct Slot(Mutex<State>);

impl Slot {
    fn state(&self) -> MutexGuard<'_, State> {
        self.0.lock().unwrap_or_else(|lock| lock.into_inner())
    }

    /// Takes a new access token. Returns its number.
    fn hold(&self, token: Secret, expires_in: Option<Duration>) -> u64 {
        let mut state = self.state();
        state.generation += 1;
        state.access = Some(Access {
            token,
            usable_until: expires_in
                .map(|life| Instant::now() + life.saturating_sub(EXPIRY_MARGIN.min(life / 2))),
        });
        state.generation
    }
}

/// Ends a renewal however it ends, also when its future is dropped half way.
struct Renewing<'a>(&'a Slot);

impl Drop for Renewing<'_> {
    fn drop(&mut self) {
        let mut state = self.0.state();
        state.renewing = false;
        for waker in state.waiting.drain(..) {
            waker.wake();
        }
    }
}

/// The access tokens of this process, by account. They are never written anywhere.
#[derive(Default)]
pub struct TokenCache(Mutex<HashMap<String, Arc<Slot>>>);

impl std::fmt::Debug for TokenCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TokenCache(..)")
    }
}

impl TokenCache {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// The cache every pass of this process shares, so a pass doesn't begin by asking for a
    /// token the last one still holds.
    pub fn shared() -> Arc<Self> {
        static SHARED: OnceLock<Arc<TokenCache>> = OnceLock::new();
        SHARED.get_or_init(Self::new).clone()
    }

    fn slot(&self, key: &str) -> Arc<Slot> {
        self.0
            .lock()
            .unwrap_or_else(|lock| lock.into_inner())
            .entry(key.to_string())
            .or_default()
            .clone()
    }

    /// Takes the access token of a sign-in that just completed, so the account's first pass
    /// doesn't begin by asking for another.
    pub(in super::super) fn keep(&self, key: &str, tokens: &Tokens) {
        self.slot(key)
            .hold(tokens.access.clone(), tokens.expires_in);
    }

    /// Drops an account's access token (the account was removed, or signed in again).
    pub fn forget(&self, key: &str) {
        self.0
            .lock()
            .unwrap_or_else(|lock| lock.into_inner())
            .remove(key);
    }
}

/// Where a bearer gets its next access token from.
struct Renewal<'a, S> {
    network: Network,
    config: OAuthConfig,
    client: OAuthClient,
    secrets: &'a S,
    secret_id: String,
}

/// Signs requests with an OAuth access token, and renews it with the refresh token in the
/// Keychain.
pub struct OAuthBearer<'a, S> {
    slot: Arc<Slot>,
    /// The exact origins the access token is for. It is added to no request that goes elsewhere.
    resources: Vec<Origin>,
    /// `None`: the token of a sign-in that is not stored yet, which can't be renewed.
    renewal: Option<Arc<Renewal<'a, S>>>,
}

impl<S> Clone for OAuthBearer<'_, S> {
    fn clone(&self) -> Self {
        Self {
            slot: self.slot.clone(),
            resources: self.resources.clone(),
            renewal: self.renewal.clone(),
        }
    }
}

impl<S> std::fmt::Debug for OAuthBearer<'_, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("OAuthBearer(..)")
    }
}

impl<'a, S: SecretStore> OAuthBearer<'a, S> {
    /// The bearer of a stored account: its refresh token is in `secrets` under `secret_id`.
    pub fn stored(
        cache: &TokenCache,
        network: Network,
        config: OAuthConfig,
        client: OAuthClient,
        resources: Vec<Origin>,
        secrets: &'a S,
        secret_id: &str,
    ) -> Self {
        Self {
            slot: cache.slot(secret_id),
            resources,
            renewal: Some(Arc::new(Renewal {
                network,
                config,
                client,
                secrets,
                secret_id: secret_id.to_string(),
            })),
        }
    }

    /// The bearer of a sign-in that just completed and is not stored yet: it has the access
    /// token and nothing to renew it with.
    pub(in super::super) fn fresh(tokens: &Tokens, resources: Vec<Origin>) -> Self {
        let slot = Arc::new(Slot::default());
        slot.hold(tokens.access.clone(), tokens.expires_in);
        Self {
            slot,
            resources,
            renewal: None,
        }
    }

    /// Gets a new access token from the token endpoint. A refresh token that came with it
    /// replaces the stored one before the access token is used.
    async fn renew(renewal: &Renewal<'a, S>) -> Result<(Secret, Option<Duration>), ProviderError> {
        // A Keychain that can't be read now is not a sign-in that was refused.
        let stored = renewal
            .secrets
            .get(&renewal.secret_id)
            .map(Secret::new)
            .map_err(|_| ProviderError::Keychain)?;
        let granted = token::refresh(&renewal.network, &renewal.config, &renewal.client, &stored)
            .await
            .map_err(|error| match error {
                TokenError::InvalidGrant => ProviderError::Auth,
                TokenError::ClientRefused => {
                    ProviderError::Setup(SetupProblem::ClientRefused, CLIENT_REFUSED)
                }
                TokenError::Busy(retry_after) => ProviderError::Busy { retry_after },
                TokenError::Refused | TokenError::Unreachable | TokenError::NotAllowed => {
                    ProviderError::Unavailable("the sign-in service gave no new token".into())
                }
            })?;
        if let Some(rotated) = &granted.refresh
            && *rotated != stored
        {
            // The old one may be dead from now on: the new one is kept before anything is done
            // with the access token. If it can't be kept, the pass stops here.
            renewal
                .secrets
                .set(&renewal.secret_id, rotated.expose())
                .map_err(|_| ProviderError::Keychain)?;
        }
        Ok((granted.access, granted.expires_in))
    }

    /// The access token to use and its number. With `refused`, the token of that number is not
    /// used again: a newer one is returned, renewing if no other request has done so.
    async fn token(&self, refused: Option<u64>) -> Result<(Secret, u64), ProviderError> {
        loop {
            // Decided under the lock: use what is there, renew, or wait for the request that
            // is renewing.
            let renewing = {
                let mut state = self.slot.state();
                if let Some(access) = &state.access
                    && refused != Some(state.generation)
                    && access
                        .usable_until
                        .is_none_or(|until| Instant::now() < until)
                {
                    return Ok((access.token.clone(), state.generation));
                }
                if state.renewing {
                    None
                } else {
                    state.renewing = true;
                    Some(Renewing(&self.slot))
                }
            };
            let Some(renewing) = renewing else {
                std::future::poll_fn(|context| {
                    let mut state = self.slot.state();
                    if state.renewing {
                        state.waiting.push(context.waker().clone());
                        Poll::Pending
                    } else {
                        Poll::Ready(())
                    }
                })
                .await;
                continue;
            };
            let Some(renewal) = &self.renewal else {
                return Err(ProviderError::Auth);
            };
            let (token, life) = Self::renew(renewal).await?;
            let generation = self.slot.hold(token.clone(), life);
            drop(renewing);
            // Returned as it came, however short its life: one renewal per request at most.
            return Ok((token, generation));
        }
    }
}

impl<S: SecretStore> Authorizer for OAuthBearer<'_, S> {
    async fn authorize(
        &self,
        url: &Url,
        request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::RequestBuilder, u64), ProviderError> {
        if !within(&self.resources, url) {
            return Err(ProviderError::Rejected(
                "the calendar server points to a different site".into(),
            ));
        }
        let (token, generation) = self.token(None).await?;
        let mut value = HeaderValue::from_str(&format!("Bearer {}", token.expose()))
            .map_err(|_| ProviderError::Auth)?;
        value.set_sensitive(true);
        Ok((request.header(AUTHORIZATION, value), generation))
    }

    async fn refused(&self, used: u64) -> Result<bool, ProviderError> {
        if self.renewal.is_none() {
            return Ok(false);
        }
        self.token(Some(used)).await.map(|_| true)
    }
}
