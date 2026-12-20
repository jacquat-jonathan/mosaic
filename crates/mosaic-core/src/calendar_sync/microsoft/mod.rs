//! Outlook and Microsoft 365 calendars, through Microsoft Graph v1.0.
//!
//! Nothing here could be tried against Microsoft's service. What is assumed about it is data in
//! these files ([`Service::microsoft`], [`SERVICE_CODES`], `http::GRAPH_ERRORS`) and listed in
//! `docs/CALENDAR_SYNC.md` under "Outlook: what is assumed and not verified".
//!
//! The app registration is the owner's own: a public client in Microsoft Entra with a loopback
//! redirect. Its id and tenant are kept by the app's settings and stored with each account;
//! there is no client secret. The refresh token is the only secret, in the Keychain under the
//! account's [`secret_id`]. No client id ships with Mosaic.

pub mod codec;
pub mod cursor;
pub mod http;
pub mod provider;
mod write;
pub mod zones;

use self::http::{GraphTransport, Place, Request};
use self::provider::GraphProvider;
use super::engine::{self, NoSecret, SyncEngine, secret_id};
use super::net::{Network, Origin};
use super::oauth::{
    self, ClientSecret, OAuthBearer, OAuthClient, OAuthConfig, PendingSignIn, RenewalRefusal,
    ServiceCode, SignInError, TokenCache, Tokens,
};
use super::provider::{ProviderError, SetupProblem};
use crate::calendar_subscriptions::SecretStore;
use crate::error::{Error, Result};
use crate::planner::{
    NewSyncAccount, PlannerService, SyncAccount, SyncAccountStatus, SyncCalendar,
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// The provider name Outlook accounts are stored with.
pub const PROVIDER: &str = "microsoft";

/// What the account says after signing in with another Microsoft account than its own.
pub const DIFFERENT_ACCOUNT: &str = "That is a different Microsoft account";
/// The sentence of an account whose refresh token is not in the Keychain (the same as for any
/// other signed-in account).
pub const SIGN_IN_MISSING: &str = super::google::SIGN_IN_MISSING;
/// What the app says once an Outlook account is removed. Microsoft has no endpoint an app can
/// end its own access with (assumption A26), so Mosaic only forgets the sign-in.
pub const REMOVED: &str = "Mosaic forgot its sign-in. Microsoft has no way for an app to end its own access; to remove it, use your Microsoft account's privacy page (personal accounts) or My Apps (work or school)";
/// The sentence of a client id that is not an application (client) ID.
pub const CLIENT_ID_INVALID: &str =
    "enter the Application (client) ID of your app registration in Microsoft Entra";
/// The sentence of a tenant Mosaic doesn't build a sign-in address with.
pub const TENANT_INVALID: &str =
    "enter common, organizations, consumers, or your organisation's tenant ID or domain";
/// The sentence of a sign-in started without a client id.
pub const CLIENT_MISSING: &str =
    "enter the Application (client) ID of your app registration in Settings first";

/// The tenants that are not one organisation.
pub const TENANTS: [&str; 3] = ["common", "organizations", "consumers"];

/// The tenant as Mosaic puts it in the sign-in address: `common`, `organizations`,
/// `consumers`, a GUID or a domain (`[a-z0-9-]+(\.[a-z0-9-]+)+`), in lower case. Anything else
/// is refused before an address is built.
pub fn tenant(text: &str) -> Option<String> {
    let tenant = text.trim().to_ascii_lowercase();
    let label = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    let domain = tenant.contains('.') && tenant.split('.').all(label);
    (TENANTS.contains(&tenant.as_str()) || guid(&tenant).is_some() || domain).then_some(tenant)
}

/// A GUID (`8-4-4-4-12` hex digits), in lower case.
pub fn guid(text: &str) -> Option<String> {
    let text = text.trim().to_ascii_lowercase();
    let groups: Vec<&str> = text.split('-').collect();
    let shape = [8, 4, 4, 4, 12];
    (groups.len() == shape.len()
        && groups.iter().zip(shape).all(|(group, length)| {
            group.len() == length && group.bytes().all(|byte| byte.is_ascii_hexdigit())
        }))
    .then_some(text)
}

/// An application (client) ID as Mosaic keeps it: a GUID.
pub fn client_id(text: &str) -> Option<String> {
    guid(text)
}

macro_rules! admin {
    ($code:literal) => {
        ServiceCode {
            code: $code,
            sentence: Some(concat!(
                "Your organisation's administrator has to approve this app before you can sign in (AADSTS",
                stringify!($code),
                "). Ask them to grant admin consent for your app registration."
            )),
            on_renewal: Some(RenewalRefusal::Setup(
                SetupProblem::AccessNotGranted,
                concat!(
                    "Your organisation's administrator has to approve this app before Mosaic can read your calendars (AADSTS",
                    stringify!($code),
                    ")"
                ),
            )),
        }
    };
}

macro_rules! public_client {
    ($code:literal) => {
        ServiceCode {
            code: $code,
            sentence: Some(concat!(
                "Add the platform \"Mobile and desktop applications\" to the app registration and allow public client flows (AADSTS",
                stringify!($code),
                ")"
            )),
            on_renewal: Some(RenewalRefusal::Setup(
                SetupProblem::ClientRefused,
                concat!(
                    "Add the platform \"Mobile and desktop applications\" to the app registration and allow public client flows (AADSTS",
                    stringify!($code),
                    ")"
                ),
            )),
        }
    };
}

macro_rules! policy {
    ($code:literal) => {
        ServiceCode {
            code: $code,
            sentence: Some(concat!(
                "Your organisation's access policies block this sign-in (AADSTS",
                stringify!($code),
                ")"
            )),
            on_renewal: Some(RenewalRefusal::Setup(
                SetupProblem::AccessNotGranted,
                concat!(
                    "Your organisation's access policies block this sign-in (AADSTS",
                    stringify!($code),
                    ")"
                ),
            )),
        }
    };
}

macro_rules! sign_in_again {
    ($code:literal) => {
        ServiceCode {
            code: $code,
            sentence: None,
            on_renewal: Some(RenewalRefusal::Auth),
        }
    };
}

/// The Microsoft identity platform's numbered errors (AADSTS) Mosaic has a sentence or a meaning
/// for (assumption A3). The number is part of the sentence because an administrator needs it.
pub static SERVICE_CODES: &[ServiceCode] = &[
    admin!(65001),
    admin!(90094),
    admin!(90095),
    ServiceCode {
        code: 65004,
        sentence: Some("access was refused in the browser"),
        on_renewal: None,
    },
    ServiceCode {
        code: 50194,
        sentence: Some(
            "This app registration is for one organisation only: choose \"One organisation\" and enter its tenant ID (AADSTS50194)",
        ),
        on_renewal: None,
    },
    ServiceCode {
        code: 700016,
        sentence: Some(
            "Microsoft doesn't know this client id in that tenant; check the client id and tenant in Settings (AADSTS700016)",
        ),
        on_renewal: Some(RenewalRefusal::Setup(
            SetupProblem::ClientRefused,
            "Microsoft doesn't know this client id in that tenant; check the client id and tenant in Settings (AADSTS700016)",
        )),
    },
    ServiceCode {
        code: 50020,
        sentence: Some(
            "This account can't sign in with this app registration; check its supported account types (AADSTS50020)",
        ),
        on_renewal: None,
    },
    public_client!(7000218),
    public_client!(9002327),
    policy!(53003),
    policy!(530003),
    sign_in_again!(700082),
    sign_in_again!(50173),
    sign_in_again!(50076),
    sign_in_again!(50079),
];

/// Where Microsoft's services are. Data, so that a correction is one line and a test can put
/// servers of its own in their place.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Service {
    /// Graph's origin (`https://graph.microsoft.com`); requests go under `/v1.0/`.
    pub graph: String,
    /// The sign-in service's origin; the tenant is the first path segment.
    pub login: String,
}

impl Service {
    /// Microsoft's global service.
    pub fn microsoft() -> Self {
        Self::at(
            "https://graph.microsoft.com",
            "https://login.microsoftonline.com",
        )
    }

    /// The same service at other origins (tests).
    pub fn at(graph: &str, login: &str) -> Self {
        Self {
            graph: graph.trim_end_matches('/').to_string(),
            login: login.trim_end_matches('/').to_string(),
        }
    }

    /// The exact origins the access token may go to: Graph's only.
    pub fn origins(&self) -> Vec<Origin> {
        Origin::parse(&self.graph).into_iter().collect()
    }

    /// How to sign in to `tenant`, which must be one [`tenant`] accepts.
    pub fn oauth(&self, tenant_text: &str) -> Result<OAuthConfig> {
        let tenant = tenant(tenant_text).ok_or_else(|| Error::Invalid(TENANT_INVALID.into()))?;
        let calendars = "https://graph.microsoft.com/Calendars.ReadWrite".to_string();
        let user = "https://graph.microsoft.com/User.Read".to_string();
        Ok(OAuthConfig {
            authorization_endpoint: format!("{}/{tenant}/oauth2/v2.0/authorize", self.login),
            token_endpoint: format!("{}/{tenant}/oauth2/v2.0/token", self.login),
            // Microsoft has no endpoint that revokes a token for the app (A26).
            revoke_endpoint: None,
            origins: Origin::parse(&self.login).into_iter().collect(),
            scopes: vec!["offline_access".into(), calendars.clone(), user.clone()],
            required_scopes: vec![calendars, user],
            authorization_parameters: vec![("prompt".into(), "select_account".into())],
            client_secret: ClientSecret::Never,
            redirect_path: "/".into(),
            scope_resource: Some("https://graph.microsoft.com/".into()),
            service_codes: SERVICE_CODES,
            description_code_prefix: Some("AADSTS"),
        })
    }

    /// The tenant of a sign-in address this service built.
    fn tenant_of(&self, authorization_url: &str) -> Option<String> {
        let url = reqwest::Url::parse(authorization_url).ok()?;
        let tenant = url
            .path()
            .strip_prefix('/')?
            .strip_suffix("/oauth2/v2.0/authorize")?;
        self::tenant(tenant)
    }
}

/// What Mosaic stores for an Outlook account. No secret is in here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MicrosoftConfig {
    /// Graph's id of the signed-in user: who the account is, for the check when it is signed in
    /// again.
    pub user_id: String,
    /// The account's address (`mail`, or the user principal name), lower case.
    pub address: String,
    /// The tenant the account signed in through.
    pub tenant: String,
    /// The app registration the account signed in with; its refresh token works with no other.
    pub client_id: String,
    /// The zone floating and all-day times are read in.
    pub default_timezone: String,
    /// The account's own addresses, lower case.
    pub own_addresses: Vec<String>,
}

impl MicrosoftConfig {
    pub fn of(account: &SyncAccount) -> Result<Self> {
        if account.provider != PROVIDER {
            return Err(Error::Invalid("this is not an Outlook account".into()));
        }
        serde_json::from_value(account.config.clone())
            .map_err(|_| Error::Invalid("the Outlook account's settings can't be read".into()))
    }
}

/// What connecting an Outlook account needs besides the sign-in.
#[derive(Debug, Clone)]
pub struct ConnectRequest {
    /// What the account is called in Mosaic.
    pub name: String,
    /// The zone floating and all-day times are read in (the computer's).
    pub default_timezone: String,
}

/// Who `/me` says is signed in.
struct Me {
    id: String,
    addresses: Vec<String>,
}

fn refused(error: ProviderError) -> Error {
    Error::Invalid(error.to_string())
}

/// Outlook accounts of one Mosaic: the service, the network, the Keychain and this process's
/// access tokens.
pub struct Microsoft<'a, S> {
    service: Service,
    network: Network,
    secrets: &'a S,
    cache: Arc<TokenCache>,
}

impl<S> std::fmt::Debug for Microsoft<'_, S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Microsoft(..)")
    }
}

impl<'a, S: SecretStore> Microsoft<'a, S> {
    /// Microsoft's real service over the public network.
    pub fn new(secrets: &'a S) -> Result<Self> {
        Ok(Self {
            service: Service::microsoft(),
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

    fn client(client_text: &str) -> Result<OAuthClient> {
        if client_text.trim().is_empty() {
            return Err(Error::Invalid(CLIENT_MISSING.into()));
        }
        let id = client_id(client_text).ok_or_else(|| Error::Invalid(CLIENT_ID_INVALID.into()))?;
        Ok(OAuthClient { id, secret: None })
    }

    /// Starts a sign-in with the owner's app registration in `tenant`. The host opens
    /// [`PendingSignIn::url`] in the system browser and passes the sign-in to
    /// [`Microsoft::connect`] or [`Microsoft::reauthorize`], which wait for the browser.
    pub fn begin_sign_in(&self, client_id: &str, tenant: &str) -> Result<PendingSignIn> {
        let client = Self::client(client_id)?;
        let config = self.service.oauth(tenant)?;
        Ok(oauth::begin(&self.network, &config, &client)?)
    }

    /// [`Microsoft::begin_sign_in`] with another wait for the browser (tests).
    #[cfg(any(test, feature = "test-support"))]
    pub fn begin_sign_in_within(
        &self,
        client_id: &str,
        tenant: &str,
        timeout: std::time::Duration,
    ) -> Result<PendingSignIn> {
        let client = Self::client(client_id)?;
        let config = self.service.oauth(tenant)?;
        Ok(oauth::begin_within(
            &self.network,
            &config,
            &client,
            timeout,
        )?)
    }

    /// Asks Graph who signed in with `tokens`.
    async fn me(&self, tokens: &Tokens) -> std::result::Result<Me, ProviderError> {
        let transport = GraphTransport::new(
            self.network.clone(),
            OAuthBearer::<S>::fresh(tokens, self.service.origins()),
            &self.service.graph,
        )?;
        let url = transport.url("me?$select=id,mail,userPrincipalName")?;
        let answer = transport.send(Request::get(&url)).await?;
        if !answer.ok() {
            return Err(http::failure(Place::Account, &answer));
        }
        let value = answer.json()?;
        let field = |name: &str| {
            value
                .get(name)
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|text| !text.is_empty())
        };
        let id = field("id")
            .ok_or_else(|| ProviderError::Incomplete("Outlook didn't say who signed in".into()))?
            .to_string();
        let mut addresses: Vec<String> = [field("mail"), field("userPrincipalName")]
            .into_iter()
            .flatten()
            .map(super::ics::address)
            .filter(|address| address.contains('@'))
            .collect();
        addresses.dedup();
        Ok(Me { id, addresses })
    }

    /// Connects an Outlook account: waits for the sign-in, asks Graph who signed in, stores the
    /// account in the planner and its refresh token in the Keychain, and lists its calendars,
    /// switched off. If anything after the sign-in fails, nothing is left behind; there is no
    /// revoke, so the tokens are only dropped.
    pub async fn connect(
        &self,
        planner: &PlannerService,
        sign_in: PendingSignIn,
        request: ConnectRequest,
    ) -> Result<(SyncAccount, Vec<SyncCalendar>)> {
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
        let tenant = self
            .service
            .tenant_of(sign_in.url())
            .ok_or_else(|| Error::from(SignInError::Misconfigured))?;
        let tokens = sign_in.finish(&self.network).await?;
        let me = self.me(&tokens).await.map_err(refused)?;
        let config = MicrosoftConfig {
            user_id: me.id,
            address: me.addresses.first().cloned().unwrap_or_default(),
            tenant,
            client_id,
            default_timezone: timezone,
            own_addresses: {
                let mut own = me.addresses;
                own.sort();
                own.dedup();
                own
            },
        };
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

    /// Signs an account in again: `/me` is asked before anything is stored. The same user: the
    /// Keychain entry is written, then the account's slot replaced, and the account syncs again
    /// with its calendars and events as they are. Another user: [`DIFFERENT_ACCOUNT`]. Any other
    /// failure leaves the account, its stored sign-in and its slot as they were.
    pub async fn reauthorize(
        &self,
        planner: &PlannerService,
        sign_in: PendingSignIn,
        account_id: &str,
    ) -> Result<SyncAccount> {
        let account = planner.store()?.sync_account(account_id)?;
        let mut config = MicrosoftConfig::of(&account)?;
        if !planner.sync_in_home_vault()? {
            return Err(Error::Invalid(crate::planner::VAULT_COPY.into()));
        }
        let client_id = sign_in.client().id.clone();
        let tenant = self
            .service
            .tenant_of(sign_in.url())
            .ok_or_else(|| Error::from(SignInError::Misconfigured))?;
        let tokens = sign_in.finish(&self.network).await?;
        let me = self.me(&tokens).await.map_err(refused)?;
        if me.id != config.user_id {
            return Err(Error::Invalid(DIFFERENT_ACCOUNT.into()));
        }
        let id = secret_id(account_id);
        // A renewal of the old sign-in still under way keeps nothing of its own.
        self.cache.replace(&id, &tokens, || {
            self.secrets.set(&id, tokens.refresh.expose())
        })?;
        config.client_id = client_id;
        config.tenant = tenant;
        for address in me.addresses {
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

    fn secrets_there(&self, account: &SyncAccount) -> Result<std::result::Result<(), NoSecret>> {
        MicrosoftConfig::of(account)?;
        Ok(engine::secret_there(
            self.secrets,
            &secret_id(&account.id),
            SIGN_IN_MISSING,
        ))
    }

    /// [`SIGN_IN_MISSING`] when the Keychain confirms the account's sign-in is not there, or
    /// `None` (also when it couldn't be read).
    pub fn missing(&self, account: &SyncAccount) -> Result<Option<&'static str>> {
        Ok(match self.secrets_there(account)? {
            Err(NoSecret::Missing(detail)) => Some(detail),
            _ => None,
        })
    }

    /// [`Microsoft::provider`] for a pass, or what stands in for it when the sign-in couldn't
    /// be had from the Keychain ([`NoSecret`]): the engine then ends the pass with nothing
    /// asked of a server. Reads only.
    pub fn open(
        &self,
        account: &SyncAccount,
    ) -> Result<std::result::Result<GraphProvider<OAuthBearer<'a, S>>, NoSecret>> {
        if let Err(without) = self.secrets_there(account)? {
            return Ok(Err(without));
        }
        self.provider(account).map(Ok)
    }

    /// The provider for a stored Outlook account, for a pass that starts today. Its refresh
    /// token is read from the Keychain when a token is needed, never from the planner.
    pub fn provider(&self, account: &SyncAccount) -> Result<GraphProvider<OAuthBearer<'a, S>>> {
        self.provider_on(account, chrono::Utc::now().date_naive())
    }

    /// [`Microsoft::provider`] for a pass on `today` (the windows and horizons are counted from
    /// it).
    pub fn provider_on(
        &self,
        account: &SyncAccount,
        today: NaiveDate,
    ) -> Result<GraphProvider<OAuthBearer<'a, S>>> {
        let config = MicrosoftConfig::of(account)?;
        match self.secrets_there(account)? {
            Ok(()) => {}
            Err(NoSecret::Missing(detail)) => return Err(Error::Invalid(detail.into())),
            Err(NoSecret::Unreadable) => {
                return Err(Error::Invalid(ProviderError::Keychain.to_string()));
            }
        }
        let client = Self::client(&config.client_id)?;
        let bearer = OAuthBearer::stored(
            &self.cache,
            self.network.clone(),
            self.service.oauth(&config.tenant)?,
            client,
            self.service.origins(),
            self.secrets,
            &secret_id(&account.id),
        );
        let transport = GraphTransport::new(self.network.clone(), bearer, &self.service.graph)
            .map_err(refused)?;
        Ok(GraphProvider::new(
            transport,
            engine::decode_context(account),
            today,
        ))
    }

    /// Forgets an account and its sign-in: the rows, the Keychain entry and the slot. Nothing
    /// is sent to Microsoft, which has no way for an app to end its own access; the app shows
    /// [`REMOVED`]. Events stay in Mosaic, or go to its Trash with `trash_events`; nothing
    /// changes in the calendars at Microsoft.
    pub fn remove_account(
        &self,
        planner: &PlannerService,
        account_id: &str,
        trash_events: bool,
    ) -> Result<&'static str> {
        let account = planner.store()?.sync_account(account_id)?;
        if account.provider != PROVIDER {
            return Err(Error::Invalid("this is not an Outlook account".into()));
        }
        engine::remove_account(planner, self.secrets, account_id, trash_events)?;
        self.cache.forget(&secret_id(account_id));
        Ok(REMOVED)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_real_service_is_microsofts_and_only_microsofts() {
        let service = Service::microsoft();
        assert_eq!(
            service.origins(),
            vec![Origin::parse("https://graph.microsoft.com:443").unwrap()]
        );
        let oauth = service.oauth("Common").unwrap();
        assert_eq!(
            oauth.authorization_endpoint,
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"
        );
        assert_eq!(
            oauth.token_endpoint,
            "https://login.microsoftonline.com/common/oauth2/v2.0/token"
        );
        assert_eq!(
            oauth.origins,
            vec![Origin::parse("https://login.microsoftonline.com:443").unwrap()]
        );
        assert_eq!(oauth.revoke_endpoint, None);
        assert_eq!(oauth.client_secret, ClientSecret::Never);
        assert_eq!(
            oauth.scopes,
            [
                "offline_access",
                "https://graph.microsoft.com/Calendars.ReadWrite",
                "https://graph.microsoft.com/User.Read"
            ]
        );
        assert_eq!(oauth.required_scopes, oauth.scopes[1..]);
        assert_eq!(
            oauth.authorization_parameters,
            [("prompt".to_string(), "select_account".to_string())]
        );
    }

    #[test]
    fn only_known_tenant_shapes_make_a_sign_in_address() {
        for (typed, kept) in [
            ("common", "common"),
            (" Organizations ", "organizations"),
            ("consumers", "consumers"),
            (
                "72F988BF-86F1-41AF-91AB-2D7CD011DB47",
                "72f988bf-86f1-41af-91ab-2d7cd011db47",
            ),
            ("contoso.onmicrosoft.com", "contoso.onmicrosoft.com"),
            ("my-org.example", "my-org.example"),
        ] {
            assert_eq!(tenant(typed).as_deref(), Some(kept), "{typed}");
        }
        for refused in [
            "",
            "contoso",
            "common/../evil",
            "a..b",
            ".example",
            "evil.test/path",
            "evil.test?x=1",
            "evil.test#x",
            "user@evil.test",
            "über.example",
            "a b.example",
            "72f988bf-86f1-41af-91ab-2d7cd011db4",
        ] {
            assert_eq!(tenant(refused), None, "{refused}");
            assert!(Service::microsoft().oauth(refused).is_err(), "{refused}");
        }
    }

    #[test]
    fn a_client_id_is_a_guid() {
        assert_eq!(
            client_id(" 00000000-0000-4000-8000-0000000FA4E1 ").as_deref(),
            Some("00000000-0000-4000-8000-0000000fa4e1")
        );
        for refused in [
            "",
            "abc",
            "0000000000004000800000000000fa4e1",
            "g0000000-0000-4000-8000-0000000fa4e1",
        ] {
            assert_eq!(client_id(refused), None, "{refused}");
        }
    }

    #[test]
    fn every_aadsts_sentence_names_its_number_and_holds_nothing_else_of_the_service() {
        for known in SERVICE_CODES {
            let mut texts: Vec<&str> = known.sentence.into_iter().collect();
            if let Some(RenewalRefusal::Setup(_, sentence)) = known.on_renewal {
                texts.push(sentence);
            }
            for text in texts {
                if known.code != 65004 {
                    assert!(
                        text.contains(&format!("(AADSTS{})", known.code)),
                        "{} {text}",
                        known.code
                    );
                }
            }
        }
        let mut codes: Vec<u32> = SERVICE_CODES.iter().map(|known| known.code).collect();
        let count = codes.len();
        codes.sort();
        codes.dedup();
        assert_eq!(codes.len(), count);
    }
}
