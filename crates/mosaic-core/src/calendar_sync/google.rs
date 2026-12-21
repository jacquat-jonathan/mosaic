//! Google Calendar: the CalDAV provider, signed with an OAuth bearer token, at Google's own
//! addresses and nowhere else.
//!
//! Nothing here could be tried against Google's service. Everything that is assumed about it
//! is data in this file ([`Service::google`] and [`DIALECT`]), and listed in
//! `docs/CALENDAR_SYNC.md` under "Google: what is assumed and not verified".
//!
//! The OAuth client is the owner's own: its id is kept by the app's settings and stored with
//! each account, its secret in the Keychain ([`Google::save_client`]). No client ships with
//! Mosaic.

use super::caldav::{self, CalDavProvider, CalendarAddress, Dialect, SetupRule};
use super::engine::{self, NoSecret, SyncEngine, secret_id};
use super::ics;
use super::net::{Network, Origin};
use super::oauth::{
    self, ClientSecret, OAuthBearer, OAuthClient, OAuthConfig, PendingSignIn, Secret, SignInError,
    TokenCache, Tokens,
};
use super::provider::{ProviderError, SetupProblem};
use crate::calendar_subscriptions::SecretStore;
use crate::error::{Error, Result};
use crate::planner::{
    NewSyncAccount, PlannerService, SyncAccount, SyncAccountStatus, SyncCalendar,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;

/// The provider name Google accounts are stored with.
pub const PROVIDER: &str = "google";

/// What the account says after signing in with another Google account than its own.
pub const DIFFERENT_ACCOUNT: &str = "That is a different Google account";
/// The sentence of an account whose refresh token is not in the Keychain.
pub const SIGN_IN_MISSING: &str =
    "this calendar account's sign-in is not in this Mac's Keychain; sign in again";
/// The sentence of an account whose OAuth client's secret is not in the Keychain.
pub const CLIENT_MISSING: &str = "the Google sign-in client this account signed in with is not in this Mac's Keychain; set the client up again, then sign in again";

/// How Google words its refusals, as far as its documentation of other APIs suggests. A reason
/// that is not in these lists falls to the careful default: the pass stops and waits.
pub static DIALECT: Dialect = Dialect {
    reason_fields: &["reason", "status", "internalReason", "code"],
    rate_limit_reasons: &[
        "rateLimitExceeded",
        "userRateLimitExceeded",
        "quotaExceeded",
        "dailyLimitExceeded",
        "RATE_LIMIT_EXCEEDED",
        "RESOURCE_EXHAUSTED",
    ],
    setup: &[
        SetupRule {
            reasons: &["accessNotConfigured", "SERVICE_DISABLED"],
            challenges: &[],
            problem: SetupProblem::ApiNotEnabled,
            message: "Enable the CalDAV API and the Google Calendar API in your Google Cloud project",
        },
        SetupRule {
            reasons: &["insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"],
            challenges: &["insufficient_scope"],
            problem: SetupProblem::AccessNotGranted,
            message: "Calendar access was not granted",
        },
    ],
    forbidden_stops_pass: true,
    strict_sync_errors: true,
    give_up_refused_creates: true,
    calendar_address: Some(CalendarAddress {
        before: "/caldav/v2/",
        after: "/events/",
        domains: &["group.calendar.google.com"],
    }),
};

/// Where Google's service is and how to sign in to it. Data, so that a correction is one line
/// and a test can put a server of its own in Google's place.
#[derive(Debug, Clone)]
pub struct Service {
    pub oauth: OAuthConfig,
    /// Where CalDAV starts; asked who is signed in.
    pub caldav_root: String,
    /// The principal of an address, for when the root doesn't say who is signed in. `{root}`
    /// and `{address}` are filled in.
    pub principal_template: String,
    /// The exact origins CalDAV requests, and with them the access token, may go to.
    pub origins: Vec<Origin>,
    pub dialect: &'static Dialect,
}

impl Service {
    /// Google's service.
    pub fn google() -> Self {
        Self::at(
            "https://apidata.googleusercontent.com",
            "https://accounts.google.com/o/oauth2/v2/auth",
            "https://oauth2.googleapis.com",
        )
    }

    /// The same service at other addresses: `caldav` and `tokens` are origins, `authorization`
    /// the address of the consent page. Tests name their own servers here.
    pub fn at(caldav: &str, authorization: &str, tokens: &str) -> Self {
        Self {
            oauth: OAuthConfig {
                authorization_endpoint: authorization.to_string(),
                token_endpoint: format!("{tokens}/token"),
                revoke_endpoint: Some(format!("{tokens}/revoke")),
                origins: Origin::parse(tokens).into_iter().collect(),
                // CalDAV takes nothing narrower than full calendar access.
                scopes: vec!["https://www.googleapis.com/auth/calendar".into()],
                required_scopes: vec!["https://www.googleapis.com/auth/calendar".into()],
                // A refresh token is only given with offline access, and only reliably when
                // the consent page is shown again.
                authorization_parameters: vec![
                    ("access_type".into(), "offline".into()),
                    ("prompt".into(), "consent".into()),
                ],
                client_secret: ClientSecret::Required,
                redirect_path: "/".into(),
                scope_resource: None,
                service_codes: &[],
                description_code_prefix: None,
            },
            caldav_root: format!("{caldav}/caldav/v2/"),
            principal_template: "{root}{address}/user".into(),
            origins: Origin::parse(caldav).into_iter().collect(),
            dialect: &DIALECT,
        }
    }

    fn principal_of(&self, address: &str) -> String {
        self.principal_template
            .replace("{root}", &self.caldav_root)
            .replace("{address}", &segment(address))
    }

    /// The address a principal path is for, when the path has the template's shape.
    fn address_of(&self, principal: &str) -> Option<String> {
        let (before, after) = self.principal_template.split_once("{address}")?;
        let root = reqwest::Url::parse(&self.caldav_root).ok()?;
        let before = before.replace("{root}", root.path());
        let address = principal.strip_prefix(&before)?.strip_suffix(after)?;
        let address = ics::address(&unescaped(address));
        (address.contains('@') && !address.contains('/')).then_some(address)
    }

    /// Whether two principal paths are one account: the same path, or paths for the same
    /// address written in other letter case (an account's address may be typed either way
    /// before the server names it).
    fn same_principal(&self, one: &str, other: &str) -> bool {
        one == other
            || matches!(
                (self.address_of(one), self.address_of(other)),
                (Some(one), Some(other)) if one == other
            )
    }
}

/// One path segment: every byte that isn't unreserved is percent-encoded.
fn segment(text: &str) -> String {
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

fn unescaped(text: &str) -> String {
    let raw = text.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len());
    let mut index = 0;
    while index < raw.len() {
        match text
            .get(index + 1..index + 3)
            .filter(|_| raw[index] == b'%')
            .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            Some(byte) => {
                bytes.push(byte);
                index += 3;
            }
            None => {
                bytes.push(raw[index]);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Where the stored principal of an account came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalSource {
    /// The server said who is signed in.
    Reported,
    /// The server didn't say: the principal was made from the address the person entered. All
    /// that signing in again can check then is that the new sign-in may read that principal.
    Typed,
}

/// What Mosaic stores for a Google account. No secret is in here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GoogleConfig {
    /// The account's Google address, lower case.
    pub address: String,
    /// The path of the principal the account's calendars belong to: who the account is, for
    /// the check when it is signed in again.
    pub principal: String,
    pub principal_source: PrincipalSource,
    /// The calendar home found at connect time.
    pub home: String,
    /// The zone floating and all-day times are read in.
    pub default_timezone: String,
    /// The account's own calendar addresses, lower case without `mailto:`.
    pub own_addresses: Vec<String>,
    /// The OAuth client the account signed in with; its refresh token works with no other.
    pub client_id: String,
}

impl GoogleConfig {
    pub fn of(account: &SyncAccount) -> Result<Self> {
        if account.provider != PROVIDER {
            return Err(Error::Invalid("this is not a Google account".into()));
        }
        serde_json::from_value(account.config.clone())
            .map_err(|_| Error::Invalid("the Google account's settings can't be read".into()))
    }
}

/// What connecting a Google account needs besides the sign-in.
#[derive(Debug, Clone)]
pub struct ConnectRequest {
    /// What the account is called in Mosaic.
    pub name: String,
    /// The account's Google address. Mosaic doesn't ask Google for it (that would need a
    /// second permission); it is used to find the calendars when Google doesn't say who is
    /// signed in.
    pub address: String,
    /// The zone floating and all-day times are read in (the computer's).
    pub default_timezone: String,
}

/// The Keychain id of an OAuth client's secret. One entry per client id, so an account keeps
/// working with the client it signed in with after another one is entered.
pub fn client_secret_id(client_id: &str) -> String {
    let hash: String = Sha256::digest(client_id.trim().as_bytes())
        .iter()
        .take(8)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("calsync-oauth-{PROVIDER}-{hash}")
}

fn refused(error: ProviderError) -> Error {
    Error::Invalid(error.to_string())
}

/// Google accounts of one Mosaic: the service, the network, the Keychain and this process's
/// access tokens.
pub struct Google<'a, S> {
    service: Service,
    network: Network,
    secrets: &'a S,
    cache: Arc<TokenCache>,
}

impl<S> std::fmt::Debug for Google<'_, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Google(..)")
    }
}

impl<'a, S: SecretStore> Google<'a, S> {
    /// Google's real service over the public network.
    pub fn new(secrets: &'a S) -> Result<Self> {
        Ok(Self {
            service: Service::google(),
            network: Network::public().map_err(refused)?,
            secrets,
            cache: TokenCache::shared(),
        })
    }

    /// With another service, network and token cache (tests).
    pub fn with(
        service: Service,
        network: Network,
        secrets: &'a S,
        cache: Arc<TokenCache>,
    ) -> Self {
        Self {
            service,
            network,
            secrets,
            cache,
        }
    }

    /// Keeps the owner's OAuth client: its secret goes to the Keychain. The id is not secret;
    /// the app keeps it in its settings and passes it to [`Google::begin_sign_in`].
    pub fn save_client(&self, client: &OAuthClient) -> Result<()> {
        let id = client.id.trim();
        let Some(secret) = &client.secret else {
            return Err(SignInError::MissingClient.into());
        };
        if id.is_empty() {
            return Err(SignInError::MissingClient.into());
        }
        self.secrets.set(&client_secret_id(id), secret.expose())
    }

    /// Whether a client's secret is in the Keychain.
    pub fn has_client(&self, client_id: &str) -> bool {
        self.secrets.get(&client_secret_id(client_id)).is_ok()
    }

    /// Forgets a client's secret. Accounts that signed in with it stop syncing until they are
    /// signed in again with another client.
    pub fn forget_client(&self, client_id: &str) {
        self.secrets.delete(&client_secret_id(client_id));
    }

    fn client(&self, client_id: &str) -> Result<OAuthClient> {
        let id = client_id.trim().to_string();
        if id.is_empty() {
            return Err(SignInError::MissingClient.into());
        }
        let secret = self
            .secrets
            .get(&client_secret_id(&id))
            .map_err(|_| Error::from(SignInError::MissingClient))?;
        Ok(OAuthClient {
            id,
            secret: Some(Secret::new(secret)),
        })
    }

    /// Starts a sign-in with the owner's client. The host opens [`PendingSignIn::url`] in the
    /// system browser and passes the sign-in to [`Google::connect`] or
    /// [`Google::reauthorize`], which wait for the browser.
    pub fn begin_sign_in(&self, client_id: &str) -> Result<PendingSignIn> {
        let client = self.client(client_id)?;
        Ok(oauth::begin(&self.network, &self.service.oauth, &client)?)
    }

    /// [`Google::begin_sign_in`] with another wait for the browser (tests).
    #[cfg(any(test, feature = "test-support"))]
    pub fn begin_sign_in_within(
        &self,
        client_id: &str,
        timeout: std::time::Duration,
    ) -> Result<PendingSignIn> {
        let client = self.client(client_id)?;
        Ok(oauth::begin_within(
            &self.network,
            &self.service.oauth,
            &client,
            timeout,
        )?)
    }

    fn bearer(&self, account_id: &str, client: OAuthClient) -> OAuthBearer<'a, S> {
        OAuthBearer::stored(
            &self.cache,
            self.network.clone(),
            self.service.oauth.clone(),
            client,
            self.service.origins.clone(),
            self.secrets,
            &secret_id(account_id),
        )
    }

    /// Who is signed in with `tokens`, and where their calendars are.
    async fn discover(
        &self,
        tokens: &Tokens,
        address: &str,
    ) -> std::result::Result<caldav::Discovered, ProviderError> {
        caldav::discover_exact(
            self.network.clone(),
            OAuthBearer::<S>::fresh(tokens, self.service.origins.clone()),
            self.service.origins.clone(),
            self.service.dialect,
            &self.service.caldav_root,
            &self.service.principal_of(address),
        )
        .await
    }

    /// Tells Google to forget tokens that are not going to be used. Best effort.
    async fn discard(&self, tokens: &Tokens) {
        oauth::revoke(&self.network, &self.service.oauth, &tokens.refresh).await;
    }

    /// Connects a Google account: waits for the sign-in, finds the account's calendars, stores
    /// the account in the planner and its refresh token in the Keychain. Nothing is imported
    /// yet: the calendars start switched off.
    pub async fn connect(
        &self,
        planner: &PlannerService,
        sign_in: PendingSignIn,
        request: ConnectRequest,
    ) -> Result<(SyncAccount, Vec<SyncCalendar>)> {
        let typed = ics::address(request.address.trim());
        let plain = typed.contains('@')
            && !typed
                .chars()
                .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '?' | '#'));
        if !plain {
            return Err(Error::Invalid("enter the account's Google address".into()));
        }
        // Asked before anything is sent: a copy of a vault doesn't get a second set of accounts.
        if !planner.sync_in_home_vault()? {
            return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
        }
        let timezone = if request.default_timezone.parse::<chrono_tz::Tz>().is_ok() {
            request.default_timezone.clone()
        } else {
            "UTC".to_string()
        };
        let client_id = sign_in.client().id.clone();
        // Tokens of a connection that fails are revoked, so that nothing is left behind;
        // unless an account that signed in with the same client is stored already. Revoking
        // may end every token the same person gave the client, and the person may be
        // connecting an account a second time.
        let shared = planner.sync_accounts()?.iter().any(|account| {
            GoogleConfig::of(account).is_ok_and(|config| config.client_id == client_id)
        });
        let tokens = sign_in.finish(&self.network).await?;
        let found = match self.discover(&tokens, &typed).await {
            Ok(found) => found,
            Err(error) => {
                if !shared {
                    self.discard(&tokens).await;
                }
                return Err(refused(error));
            }
        };
        // Who is signed in is what the server says, not what was typed.
        let address = self
            .service
            .address_of(&found.principal)
            .filter(|_| found.principal_reported)
            .unwrap_or(typed);
        let mut own_addresses = found.own_addresses;
        own_addresses.push(address.clone());
        own_addresses.sort();
        own_addresses.dedup();
        let config = GoogleConfig {
            address,
            principal: found.principal,
            principal_source: if found.principal_reported {
                PrincipalSource::Reported
            } else {
                PrincipalSource::Typed
            },
            home: found.home,
            default_timezone: timezone,
            own_addresses,
            client_id,
        };
        let stored: Result<(SyncAccount, Vec<SyncCalendar>)> = async {
            let account = planner.sync_add_account(NewSyncAccount {
                provider: PROVIDER.into(),
                name: request.name,
                config: serde_json::to_value(&config)
                    .map_err(|error| Error::Invalid(error.to_string()))?,
            })?;
            let listed = async {
                self.secrets
                    .set(&secret_id(&account.id), tokens.refresh.expose())?;
                self.cache.keep(&secret_id(&account.id), &tokens);
                let provider = self.provider(&account)?;
                SyncEngine::new(planner, &provider)
                    .refresh_calendars(&account.id)
                    .await
            }
            .await;
            match listed {
                Ok(calendars) => Ok((account, calendars)),
                Err(error) => {
                    // Half an account is worse than none.
                    let _ = engine::remove_account(planner, self.secrets, &account.id, false);
                    self.cache.forget(&secret_id(&account.id));
                    Err(error)
                }
            }
        }
        .await;
        if stored.is_err() && !shared {
            self.discard(&tokens).await;
        }
        stored
    }

    /// Signs an account in again: the account, its calendars and its events stay as they are,
    /// the Keychain entry is replaced, and the account syncs again. Refused, with the new
    /// tokens revoked and nothing changed, when the sign-in is for another Google account.
    /// When it fails for any other reason, the account and its stored sign-in are untouched.
    pub async fn reauthorize(
        &self,
        planner: &PlannerService,
        sign_in: PendingSignIn,
        account_id: &str,
    ) -> Result<SyncAccount> {
        let account = planner.store()?.sync_account(account_id)?;
        let mut config = GoogleConfig::of(&account)?;
        if !planner.sync_in_home_vault()? {
            return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
        }
        let client_id = sign_in.client().id.clone();
        let tokens = sign_in.finish(&self.network).await?;
        // New tokens are revoked in one case only: they are known to be another account's.
        // Revoking a token may end every token the same person gave this client, the
        // account's stored one included; so when it isn't known who signed in (the server
        // was busy or unreachable, or the Keychain refused the write), the new tokens are
        // dropped unrevoked and the account is as it was.
        let found = self
            .discover(&tokens, &config.address)
            .await
            .map_err(refused)?;
        if !self
            .service
            .same_principal(&found.principal, &config.principal)
        {
            self.discard(&tokens).await;
            return Err(Error::Invalid(DIFFERENT_ACCOUNT.into()));
        }
        let id = secret_id(account_id);
        // A renewal of the old sign-in still under way keeps nothing of its own.
        self.cache.replace(&id, &tokens, || {
            self.secrets.set(&id, tokens.refresh.expose())
        })?;
        if found.principal_reported {
            config.principal_source = PrincipalSource::Reported;
        }
        config.home = found.home;
        config.client_id = client_id;
        for address in found.own_addresses {
            if !config.own_addresses.contains(&address) {
                config.own_addresses.push(address);
            }
        }
        config.own_addresses.sort();
        let config =
            serde_json::to_value(&config).map_err(|error| Error::Invalid(error.to_string()))?;
        planner.sync_update_account(account_id, None, Some(&config))?;
        planner.sync_set_account_status(account_id, SyncAccountStatus::Active, None)
    }

    /// What of an account's sign-in is not in the Keychain, as the sentence to show: the secret
    /// of the client it signed in with ([`CLIENT_MISSING`]) before its own sign-in
    /// ([`SIGN_IN_MISSING`]), since signing in again needs the client first. Only what the
    /// Keychain confirms is missing counts; [`NoSecret::Unreadable`] when it couldn't be read.
    fn secrets_there(&self, account: &SyncAccount) -> Result<std::result::Result<(), NoSecret>> {
        let config = GoogleConfig::of(account)?;
        Ok(engine::secret_there(
            self.secrets,
            &client_secret_id(config.client_id.trim()),
            CLIENT_MISSING,
        )
        .and_then(|()| {
            engine::secret_there(self.secrets, &secret_id(&account.id), SIGN_IN_MISSING)
        }))
    }

    /// The sentence of [`Google::secrets_there`] for what the Keychain confirms is missing,
    /// or `None` (also when it couldn't be read).
    pub fn missing(&self, account: &SyncAccount) -> Result<Option<&'static str>> {
        Ok(match self.secrets_there(account)? {
            Err(NoSecret::Missing(detail)) => Some(detail),
            _ => None,
        })
    }

    /// [`Google::provider`] for a pass, or what stands in for it when the sign-in or its
    /// client's secret couldn't be had from the Keychain ([`NoSecret`]): the engine then ends
    /// the pass with nothing asked of a server. Only what the Keychain confirms is missing (the
    /// vault came to another Mac, or the entry was removed) makes the account wait for
    /// credentials, with the sentence of [`Google::missing`]; [`Google::reauthorize`] brings it
    /// back with its calendars and events as they are. A Keychain that couldn't be read fails
    /// the pass and changes nothing else. Reads only: a dry run or a vault copy records nothing.
    pub fn open(
        &self,
        account: &SyncAccount,
    ) -> Result<std::result::Result<CalDavProvider<OAuthBearer<'a, S>>, NoSecret>> {
        if let Err(without) = self.secrets_there(account)? {
            return Ok(Err(without));
        }
        self.provider(account).map(Ok)
    }

    /// The provider for a stored Google account. Its refresh token and its client's secret are
    /// read from the Keychain when a token is needed, never from the planner.
    pub fn provider(&self, account: &SyncAccount) -> Result<CalDavProvider<OAuthBearer<'a, S>>> {
        let config = GoogleConfig::of(account)?;
        match self.secrets_there(account)? {
            Ok(()) => {}
            Err(NoSecret::Missing(detail)) => return Err(Error::Invalid(detail.into())),
            Err(NoSecret::Unreadable) => {
                return Err(Error::Invalid(ProviderError::Keychain.to_string()));
            }
        }
        let client = self
            .client(&config.client_id)
            .map_err(|_| Error::Invalid(CLIENT_MISSING.into()))?;
        CalDavProvider::exact(
            self.network.clone(),
            self.bearer(&account.id, client),
            &config.home,
            &config.default_timezone,
            self.service.origins.clone(),
            self.service.dialect,
        )
        .map_err(refused)
    }

    /// Forgets an account and its sign-in, and asks Google to revoke the refresh token. The
    /// account and the Keychain entry are gone whatever Google answers; `false` says Google
    /// didn't confirm, so the person may want to remove Mosaic's access in their Google
    /// account themselves. Events stay in Mosaic, or go to its Trash with `trash_events`;
    /// nothing changes in the calendars at Google.
    pub async fn remove_account(
        &self,
        planner: &PlannerService,
        account_id: &str,
        trash_events: bool,
    ) -> Result<bool> {
        let account = planner.store()?.sync_account(account_id)?;
        if account.provider != PROVIDER {
            return Err(Error::Invalid("this is not a Google account".into()));
        }
        let id = secret_id(account_id);
        let token = self.secrets.get(&id).ok().map(Secret::new);
        engine::remove_account(planner, self.secrets, account_id, trash_events)?;
        // A refresh token the Keychain didn't take is the one the service knows now.
        let token = self.cache.forget(&id).or(token);
        match token {
            Some(token) => Ok(oauth::revoke(&self.network, &self.service.oauth, &token).await),
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_real_service_is_googles_and_only_googles() {
        let service = Service::google();
        assert_eq!(
            service.caldav_root,
            "https://apidata.googleusercontent.com/caldav/v2/"
        );
        assert_eq!(
            service.origins,
            vec![Origin::parse("https://apidata.googleusercontent.com:443").unwrap()]
        );
        assert_eq!(
            service.oauth.origins,
            vec![Origin::parse("https://oauth2.googleapis.com:443").unwrap()]
        );
        assert_eq!(
            service.oauth.token_endpoint,
            "https://oauth2.googleapis.com/token"
        );
        assert_eq!(
            service.oauth.revoke_endpoint.as_deref(),
            Some("https://oauth2.googleapis.com/revoke")
        );
        assert_eq!(
            service.oauth.scopes,
            vec!["https://www.googleapis.com/auth/calendar".to_string()]
        );
        assert_eq!(service.oauth.required_scopes, service.oauth.scopes);
        assert_eq!(
            service.principal_of("First.Last+tag@gmail.com"),
            "https://apidata.googleusercontent.com/caldav/v2/First.Last%2Btag%40gmail.com/user"
        );
    }

    #[test]
    fn a_principal_path_names_its_address_only_in_the_expected_shape() {
        let service = Service::google();
        assert_eq!(
            service.address_of("/caldav/v2/Someone%40Gmail.com/user"),
            Some("someone@gmail.com".to_string())
        );
        for other in [
            "/caldav/v2/someone%40gmail.com/events/",
            "/principals/someone%40gmail.com/user",
            "/caldav/v2/nobody/user",
            "/caldav/v2/a%2Fb%40gmail.com/user",
        ] {
            assert_eq!(service.address_of(other), None, "{other}");
        }
        // One account is one path, or one address in whatever letter case.
        let stored = "/caldav/v2/someone%40gmail.com/user";
        assert!(service.same_principal(stored, stored));
        assert!(service.same_principal(stored, "/caldav/v2/Someone%40GMail.com/user"));
        assert!(service.same_principal("/other/shape", "/other/shape"));
        for other in [
            "/caldav/v2/someone.else%40gmail.com/user",
            "/caldav/v2/someone%40gmail.com.example/user",
            "/caldav/v2/someone%40gmail.com/events/",
            "/Other/Shape",
        ] {
            assert!(!service.same_principal(stored, other), "{other}");
            assert!(!service.same_principal("/other/shape", other), "{other}");
        }
    }

    #[test]
    fn a_clients_secret_has_its_own_keychain_entry_whose_name_tells_nothing() {
        let id = client_secret_id(" 4711-abc.apps.googleusercontent.com ");
        assert_eq!(id, client_secret_id("4711-abc.apps.googleusercontent.com"));
        assert_ne!(id, client_secret_id("4712-abc.apps.googleusercontent.com"));
        assert!(id.starts_with("calsync-oauth-google-"));
        assert!(!id.contains("4711"));
    }
}
