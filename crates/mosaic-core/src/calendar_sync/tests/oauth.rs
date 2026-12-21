//! Signing in with OAuth against the fake sign-in service: the flow, the loopback listener, the
//! token endpoint and the bearer, with nothing of a calendar in it.

use super::{block_on, test_client};
use crate::calendar_subscriptions::SecretStore;
use crate::calendar_sync::ProviderError;
use crate::calendar_sync::net::{Network, Origin};
use crate::calendar_sync::oauth::{
    self, Authorizer, ClientSecret, OAuthBearer, OAuthClient, OAuthConfig, PendingSignIn,
    RenewalRefusal, Secret, ServiceCode, SignInError, TokenCache, Tokens,
};
use crate::calendar_sync::provider::SetupProblem;
use crate::calendar_sync::testing::{
    CALENDAR_SCOPE, CLIENT_ID, CLIENT_SECRET, FakeOAuth, GOOGLE_TOKEN_HOST, MemorySecrets, browse,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Where the resource the tokens are for would be.
const RESOURCE: &str = "http://apidata.google.test:1";

fn network(oauth: &FakeOAuth) -> Network {
    Network::local(&[(
        GOOGLE_TOKEN_HOST.to_string(),
        std::net::SocketAddr::from(([127, 0, 0, 1], oauth.port())),
    )])
}

/// A sign-in service as Google's is described, at the fake's address.
fn config(oauth: &FakeOAuth) -> OAuthConfig {
    let tokens = oauth.url(GOOGLE_TOKEN_HOST);
    OAuthConfig {
        authorization_endpoint: format!("{tokens}/authorize"),
        token_endpoint: format!("{tokens}/token"),
        revoke_endpoint: Some(format!("{tokens}/revoke")),
        origins: Origin::parse(&tokens).into_iter().collect(),
        scopes: vec![CALENDAR_SCOPE.into()],
        required_scopes: vec![CALENDAR_SCOPE.into()],
        authorization_parameters: vec![
            ("access_type".into(), "offline".into()),
            ("prompt".into(), "consent".into()),
        ],
        client_secret: ClientSecret::Required,
        redirect_path: "/".into(),
        scope_resource: None,
        service_codes: &[],
        description_code_prefix: None,
    }
}

fn begin(oauth: &FakeOAuth) -> PendingSignIn {
    oauth::begin(&network(oauth), &config(oauth), &test_client()).unwrap()
}

/// A whole sign-in, agreed to in the "browser".
fn sign_in(oauth: &FakeOAuth) -> Tokens {
    let pending = begin(oauth);
    let back = oauth.consent(pending.url());
    assert_eq!(browse(&back, None).map(|(status, _)| status), Some(200));
    block_on(pending.finish(&network(oauth))).unwrap()
}

/// The address of a redirect with its `state` or `code` replaced.
fn with_parameter(address: &str, name: &str, value: &str) -> String {
    let mut url = reqwest::Url::parse(address).unwrap();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .into_owned()
        .filter(|(key, _)| key != name)
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(kept)
        .append_pair(name, value);
    url.into()
}

fn parameter(address: &str, name: &str) -> String {
    FakeOAuth::parameters(address)
        .remove(name)
        .unwrap_or_default()
}

fn status(address: &str) -> Option<u16> {
    browse(address, None).map(|(status, _)| status)
}

/// The status the listener answers `address` with when it is asked with another method.
fn sent_as(method: &str, address: &str) -> Option<u16> {
    use std::io::{Read, Write};
    let url = reqwest::Url::parse(address).ok()?;
    let port = url.port()?;
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let target = format!("{}?{}", url.path(), url.query().unwrap_or_default());
    stream
        .write_all(
            format!(
                "{method} {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\n\r\n"
            )
            .as_bytes(),
        )
        .ok()?;
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    answer.split(' ').nth(1)?.parse().ok()
}

#[test]
fn a_sign_in_sends_the_browser_off_with_pkce_and_comes_back_with_tokens() {
    let oauth = FakeOAuth::start();
    let pending = begin(&oauth);
    let asked = FakeOAuth::parameters(pending.url());
    // What Google needs to hand out a refresh token, and the proof of who asked.
    assert_eq!(asked["response_type"], "code");
    assert_eq!(asked["client_id"], CLIENT_ID);
    assert_eq!(asked["scope"], CALENDAR_SCOPE);
    assert_eq!(asked["access_type"], "offline");
    assert_eq!(asked["prompt"], "consent");
    assert_eq!(asked["code_challenge_method"], "S256");
    assert_eq!(asked["code_challenge"].len(), 43);
    assert_eq!(asked["state"].len(), 43);
    assert!(asked["redirect_uri"].starts_with("http://127.0.0.1:"));
    assert!(asked["redirect_uri"].ends_with('/'));
    // The client secret is for the token endpoint, never for the browser.
    assert!(!pending.url().contains(CLIENT_SECRET));
    assert!(
        oauth.requests().is_empty(),
        "nothing is sent before consent"
    );

    let back = oauth.consent(pending.url());
    let port = pending.port_watch();
    let (code, page) = browse(&back, None).unwrap();
    assert_eq!(code, 200);
    // The page is fixed text: nothing of the request, nothing to load, nothing to pass on.
    for header in [
        "Referrer-Policy: no-referrer",
        "Cache-Control: no-store",
        "Content-Security-Policy: default-src 'none'",
    ] {
        assert!(page.contains(header), "{page}");
    }
    assert!(page.contains("return to Mosaic"));
    for said in [parameter(&back, "code"), parameter(&back, "state")] {
        assert!(!page.contains(&said), "the page repeats the request");
    }
    let tokens = block_on(pending.finish(&network(&oauth))).unwrap();
    assert!(oauth.accepts(tokens.access.expose()));
    assert_eq!(
        oauth.live_refresh_tokens(),
        [tokens.refresh.expose().to_string()]
    );
    assert_eq!(tokens.expires_in, Some(Duration::from_secs(3600)));

    // One request, to the token endpoint, as a form: the code, the verifier whose hash was the
    // challenge, and the client's id and secret.
    let requests = oauth.requests();
    assert_eq!(requests.len(), 1);
    let exchange = &requests[0];
    assert_eq!(
        (exchange.method.as_str(), exchange.path.as_str()),
        ("POST", "/token")
    );
    assert_eq!(exchange.query, "");
    assert_eq!(
        exchange.header("content-type"),
        Some("application/x-www-form-urlencoded")
    );
    let form = FakeOAuth::parameters(&format!("http://form.test/?{}", exchange.body));
    assert_eq!(form["grant_type"], "authorization_code");
    assert_eq!(form["code"], parameter(&back, "code"));
    assert_eq!(form["client_id"], CLIENT_ID);
    assert_eq!(form["client_secret"], CLIENT_SECRET);
    assert_eq!(form["redirect_uri"], asked["redirect_uri"]);
    assert_eq!(form["code_verifier"].len(), 43);
    assert_ne!(form["code_verifier"], asked["code_challenge"]);
    assert_eq!(exchange.header("referer"), None);

    // The redirect worked once: the port is closed.
    assert!(port.closes());
}

#[test]
fn the_listener_ignores_everything_but_its_own_redirect_and_keeps_waiting() {
    let oauth = FakeOAuth::start();
    let pending = begin(&oauth);
    let back = oauth.consent(pending.url());
    let port = reqwest::Url::parse(&back).unwrap().port().unwrap();
    // It listens on 127.0.0.1 and on nothing else of this computer: the socket itself is bound
    // to that address, not to every address with only the redirect naming this one.
    assert!(back.starts_with(&format!("http://127.0.0.1:{port}/?")));
    assert_eq!(
        pending.listens_at(),
        std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, port))
    );

    let started = Instant::now();
    // A wrong state, no state, another path, another site's name for this computer.
    assert_eq!(
        status(&with_parameter(&back, "state", "guessed")),
        Some(400)
    );
    assert_eq!(
        status(&format!("http://127.0.0.1:{port}/?code=abc")),
        Some(400)
    );
    assert_eq!(
        status(&format!("http://127.0.0.1:{port}/favicon.ico")),
        Some(404)
    );
    assert_eq!(
        browse(&back, Some(&format!("evil.example:{port}"))).map(|(status, _)| status),
        Some(400)
    );
    assert_eq!(
        browse(&back, Some(&format!("localhost:{port}"))).map(|(status, _)| status),
        Some(400)
    );
    // The right address with the right state, sent as anything but a GET.
    assert_eq!(sent_as("POST", &back), Some(405));
    assert_eq!(sent_as("HEAD", &back), Some(405));
    // Whoever knocks is answered a few times a second at most.
    assert!(
        started.elapsed() >= Duration::from_millis(1400),
        "seven stray requests were answered in {:?}",
        started.elapsed()
    );
    assert!(
        oauth.requests().is_empty(),
        "a stray request reached the token endpoint"
    );
    // None of that ended the sign-in: the real redirect still completes it.
    assert_eq!(status(&back), Some(200));
    assert!(block_on(pending.finish(&network(&oauth))).is_ok());
    assert_eq!(oauth.token_calls("authorization_code"), 1);
}

#[test]
fn a_refusal_in_the_browser_ends_the_sign_in_and_nothing_is_exchanged() {
    let oauth = FakeOAuth::start();
    let pending = begin(&oauth);
    assert_eq!(status(&oauth.deny(pending.url())), Some(200));
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::Denied
    );
    // Another error the service reports, with the right state, fails it too.
    let pending = begin(&oauth);
    let failed = oauth
        .deny(pending.url())
        .replace("access_denied", "server_error");
    assert_eq!(status(&failed), Some(200));
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::Failed
    );
    assert!(oauth.requests().is_empty());
    // The same error with a state that isn't the sign-in's is ignored: no page can abort one.
    let pending = begin(&oauth);
    let forged = with_parameter(&oauth.deny(pending.url()), "state", "not-the-state");
    assert_eq!(status(&forged), Some(400));
    assert_eq!(status(&oauth.consent(pending.url())), Some(200));
    assert!(block_on(pending.finish(&network(&oauth))).is_ok());
    assert_eq!(oauth.token_calls("authorization_code"), 1);
}

#[test]
fn a_code_works_once_and_only_for_the_sign_in_it_was_made_for() {
    let oauth = FakeOAuth::start();
    // A code that was used already, brought to another sign-in.
    let first = begin(&oauth);
    let first_back = oauth.consent(first.url());
    let used_code = parameter(&first_back, "code");
    assert_eq!(status(&first_back), Some(200));
    block_on(first.finish(&network(&oauth))).unwrap();
    let second = begin(&oauth);
    let replayed = with_parameter(&oauth.consent(second.url()), "code", &used_code);
    assert_eq!(status(&replayed), Some(200));
    assert_eq!(
        block_on(second.finish(&network(&oauth))).unwrap_err(),
        SignInError::CodeRefused
    );
    // A fresh code made for one sign-in, slipped into another: the verifier doesn't fit the
    // challenge the code was made with (PKCE).
    let (victim, attacker) = (begin(&oauth), begin(&oauth));
    let stolen = parameter(&oauth.consent(victim.url()), "code");
    let injected = with_parameter(&oauth.consent(attacker.url()), "code", &stolen);
    assert_eq!(status(&injected), Some(200));
    assert_eq!(
        block_on(attacker.finish(&network(&oauth))).unwrap_err(),
        SignInError::CodeRefused
    );
    // Only the first sign-in left a refresh token behind.
    assert_eq!(oauth.live_refresh_tokens().len(), 1);
}

/// What the token endpoint answers a form sent to it directly: the status and the body.
fn exchange(oauth: &FakeOAuth, form: &[(&str, &str)]) -> (u16, String) {
    use std::io::{Read, Write};
    let body = reqwest::Url::parse_with_params("http://form.test/", form)
        .unwrap()
        .query()
        .unwrap_or_default()
        .to_string();
    let mut stream = std::net::TcpStream::connect(("127.0.0.1", oauth.port())).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .unwrap();
    stream
        .write_all(
            format!(
                "POST /token HTTP/1.1\r\nHost: {GOOGLE_TOKEN_HOST}\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .unwrap();
    let mut answer = String::new();
    let _ = stream.read_to_string(&mut answer);
    let status = answer.split(' ').nth(1).unwrap().parse().unwrap();
    (status, answer)
}

#[test]
fn a_code_is_refused_when_only_the_verifier_is_not_the_one_it_was_asked_with() {
    let oauth = FakeOAuth::start();
    // Each sign-in asks with a state and a challenge of its own.
    let (one, other) = (begin(&oauth), begin(&oauth));
    let (asked, asked_by_other) = (
        FakeOAuth::parameters(one.url()),
        FakeOAuth::parameters(other.url()),
    );
    assert_ne!(asked["state"], asked_by_other["state"]);
    assert_ne!(asked["code_challenge"], asked_by_other["code_challenge"]);
    other.canceller().cancel();

    // The code of this sign-in, its client, its secret and its redirect address, exactly as
    // Mosaic would send them, with a verifier that is well-formed and not the one behind the
    // challenge. Nothing but the verifier can be what the service refuses.
    let back = oauth.consent(one.url());
    let code = parameter(&back, "code");
    let form = |verifier: &str| {
        exchange(
            &oauth,
            &[
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("client_id", CLIENT_ID),
                ("client_secret", CLIENT_SECRET),
                ("redirect_uri", &asked["redirect_uri"]),
                ("code_verifier", verifier),
            ],
        )
    };
    let (status, answer) = form(&"v".repeat(43));
    assert_eq!(status, 400, "{answer}");
    assert!(answer.contains("invalid_grant"), "{answer}");
    assert!(oauth.live_refresh_tokens().is_empty());
    // The challenge itself is no verifier either.
    let (status, _) = form(&asked["code_challenge"]);
    assert_eq!(status, 400);
    one.canceller().cancel();

    // The same form with the sign-in's own verifier is what a sign-in that works sends: one
    // exchange, accepted, with the verifier the challenge was made from.
    let pending = begin(&oauth);
    let back = oauth.consent(pending.url());
    assert_eq!(self::status(&back), Some(200));
    block_on(pending.finish(&network(&oauth))).unwrap();
    assert_eq!(oauth.live_refresh_tokens().len(), 1);
}

#[test]
fn a_sign_in_nobody_finishes_times_out_and_one_that_is_cancelled_stops() {
    let oauth = FakeOAuth::start();
    let pending = oauth::begin_within(
        &network(&oauth),
        &config(&oauth),
        &test_client(),
        Duration::from_millis(150),
    )
    .unwrap();
    let port = pending.port_watch();
    let started = Instant::now();
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::TimedOut
    );
    assert!(started.elapsed() >= Duration::from_millis(150));
    assert!(started.elapsed() < Duration::from_secs(5));
    // Too late: nobody listens any more.
    assert!(port.closes());

    let pending = begin(&oauth);
    let port = pending.port_watch();
    pending.canceller().cancel();
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::Cancelled
    );
    assert!(port.closes());
    assert!(oauth.requests().is_empty());
}

/// The tokens the service was asked to revoke. Each was sent in the body, never in the address.
fn revoked(oauth: &FakeOAuth) -> Vec<String> {
    oauth
        .requests()
        .iter()
        .filter(|request| request.path == "/revoke")
        .map(|request| {
            assert_eq!(request.method, "POST");
            assert_eq!(request.query, "");
            FakeOAuth::parameters(&format!("http://form.test/?{}", request.body))["token"].clone()
        })
        .collect()
}

#[test]
fn a_sign_in_without_a_refresh_token_or_without_the_scope_fails_and_is_revoked() {
    // No refresh token: an account that could never renew its access is not connected.
    let oauth = FakeOAuth::start();
    oauth.quirks(|quirks| quirks.no_refresh_token = true);
    let pending = begin(&oauth);
    assert_eq!(status(&oauth.consent(pending.url())), Some(200));
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::NoRefreshToken
    );
    let handed_out = oauth.secrets();
    let access: Vec<&String> = handed_out
        .iter()
        .filter(|secret| secret.starts_with("ya29."))
        .collect();
    assert_eq!(revoked(&oauth), [access[0].clone()]);
    assert!(!oauth.accepts(access[0]));

    // The person unticked calendar access on the consent page.
    let oauth = FakeOAuth::start();
    oauth.quirks(|quirks| quirks.granted_scopes = Some("openid email".into()));
    let pending = begin(&oauth);
    assert_eq!(status(&oauth.consent(pending.url())), Some(200));
    let error = block_on(pending.finish(&network(&oauth))).unwrap_err();
    assert_eq!(error, SignInError::ScopeNotGranted);
    assert_eq!(error.to_string(), "Calendar access was not granted");
    assert_eq!(revoked(&oauth).len(), 1);
    assert!(revoked(&oauth)[0].starts_with("1//"));
    assert!(oauth.live_refresh_tokens().is_empty());

    // An answer that names no scopes grants what was asked for (RFC 6749).
    let oauth = FakeOAuth::start();
    oauth.quirks(|quirks| quirks.omit_scope = true);
    sign_in(&oauth);
    assert!(revoked(&oauth).is_empty());
}

#[test]
fn the_token_endpoints_refusals_become_fixed_messages() {
    let oauth = FakeOAuth::start();
    let finish = |client: OAuthClient| {
        let pending = oauth::begin(&network(&oauth), &config(&oauth), &client).unwrap();
        assert_eq!(status(&oauth.consent(pending.url())), Some(200));
        block_on(pending.finish(&network(&oauth))).unwrap_err()
    };
    let wrong_secret = OAuthClient {
        id: CLIENT_ID.into(),
        secret: Some(Secret::new("GOCSPX-wrong")),
    };
    let error = finish(wrong_secret);
    assert_eq!(error, SignInError::ClientRefused);
    // Whatever the service wrote in its answer stays there.
    assert!(!error.to_string().contains("description"));
    oauth.fail_next(503, "");
    assert_eq!(finish(test_client()), SignInError::Busy);
    oauth.fail_next(500, "<html>the token endpoint's own page</html>");
    assert_eq!(finish(test_client()), SignInError::Unreachable);
    oauth.fail_next(302, "");
    assert_eq!(finish(test_client()), SignInError::Refused);
    oauth.fail_next(200, "not json");
    assert_eq!(finish(test_client()), SignInError::Refused);

    // Without a client, or without the secret a service requires, nothing starts.
    for client in [
        OAuthClient {
            id: " ".into(),
            secret: Some(Secret::new(CLIENT_SECRET)),
        },
        OAuthClient {
            id: CLIENT_ID.into(),
            secret: None,
        },
    ] {
        assert_eq!(
            oauth::begin(&network(&oauth), &config(&oauth), &client).unwrap_err(),
            SignInError::MissingClient
        );
    }
}

/// The bearer of an account whose refresh token is in `secrets`.
fn bearer<'a, S: SecretStore>(
    oauth: &FakeOAuth,
    cache: &TokenCache,
    secrets: &'a S,
) -> OAuthBearer<'a, S> {
    OAuthBearer::stored(
        cache,
        network(oauth),
        config(oauth),
        test_client(),
        vec![Origin::parse(RESOURCE).unwrap()],
        secrets,
        "calsync-account",
    )
}

/// Signs a request to `address` and returns the `Authorization` header it got.
fn signed<S: SecretStore>(
    bearer: &OAuthBearer<'_, S>,
    address: &str,
) -> Result<(String, u64), ProviderError> {
    let url = reqwest::Url::parse(address).unwrap();
    let request = reqwest::Client::new().get(url.clone());
    let (request, used) = block_on(bearer.authorize(&url, request))?;
    let request = request.build().unwrap();
    let header = &request.headers()[reqwest::header::AUTHORIZATION];
    assert!(
        header.is_sensitive(),
        "the header would show in debug output"
    );
    Ok((header.to_str().unwrap().to_string(), used))
}

fn stored(oauth: &FakeOAuth) -> MemorySecrets {
    let secrets = MemorySecrets::default();
    let tokens = sign_in(oauth);
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    secrets
}

#[test]
fn the_bearer_gets_its_token_once_and_gives_it_to_its_own_origin_only() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let (first, _) = signed(&bearer, &inside).unwrap();
    let token = first.strip_prefix("Bearer ").unwrap();
    assert!(oauth.accepts(token));
    assert_eq!(oauth.token_calls("refresh_token"), 1);
    // It is kept in memory: the next request, and another provider of this process, reuse it.
    assert_eq!(signed(&bearer, &inside).unwrap().0, first);
    assert_eq!(
        signed(&self::bearer(&oauth, &cache, &secrets), &inside)
            .unwrap()
            .0,
        first
    );
    assert_eq!(oauth.token_calls("refresh_token"), 1);
    // Another host, a sibling of the right one, another port, another scheme: no token.
    for outside in [
        "http://dav.elsewhere.test:1/caldav/v2/",
        "http://lh3.google.test:1/caldav/v2/",
        "http://apidata.google.test:2/caldav/v2/",
        "https://apidata.google.test:1/caldav/v2/",
        &format!("{}/caldav/v2/", oauth.url(GOOGLE_TOKEN_HOST)),
    ] {
        assert!(
            matches!(signed(&bearer, outside), Err(ProviderError::Rejected(_))),
            "{outside}"
        );
    }
    // The refresh request: the refresh token and the client's secret, in a form, to the token
    // endpoint.
    let refresh = oauth
        .requests()
        .into_iter()
        .find(|request| request.body.contains("grant_type=refresh_token"))
        .unwrap();
    let form = FakeOAuth::parameters(&format!("http://form.test/?{}", refresh.body));
    assert_eq!(refresh.path, "/token");
    assert_eq!(refresh.query, "");
    assert_eq!(form["refresh_token"], secrets.all()["calsync-account"]);
    assert_eq!(form["client_secret"], CLIENT_SECRET);
}

#[test]
fn requests_that_need_a_token_at_the_same_time_ask_for_one_between_them() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let url = reqwest::Url::parse(&format!("{RESOURCE}/caldav/v2/")).unwrap();
    let sign = || async {
        let (request, used) = bearer
            .authorize(&url, reqwest::Client::new().get(url.clone()))
            .await
            .unwrap();
        let request = request.build().unwrap();
        let header = request.headers()[reqwest::header::AUTHORIZATION]
            .to_str()
            .unwrap()
            .to_string();
        (header, used)
    };
    let (a, b, c, d) = block_on(async { tokio::join!(sign(), sign(), sign(), sign()) });
    assert_eq!(oauth.token_calls("refresh_token"), 1);
    assert!(a == b && b == c && c == d, "one token for all of them");
    // All four are refused at once (the token ran out): again one renewal between them.
    oauth.expire_access_tokens();
    let renewed = block_on(async {
        tokio::join!(
            bearer.refused(a.1),
            bearer.refused(a.1),
            bearer.refused(a.1),
            bearer.refused(a.1)
        )
    });
    assert_eq!(renewed, (Ok(true), Ok(true), Ok(true), Ok(true)));
    assert_eq!(oauth.token_calls("refresh_token"), 2);
    let (after, used) = block_on(sign());
    assert_ne!(after, a.0);
    assert!(used > a.1);
    assert!(oauth.accepts(after.strip_prefix("Bearer ").unwrap()));
}

#[test]
fn a_token_that_is_about_to_run_out_is_renewed_before_it_is_used() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let (first, _) = signed(&bearer, &inside).unwrap();
    assert_eq!(signed(&bearer, &inside).unwrap().0, first);
    assert_eq!(oauth.token_calls("refresh_token"), 1);
    // Its time is up: the next request gets another before it sends anything.
    cache.expire("calsync-account");
    let (second, _) = signed(&bearer, &inside).unwrap();
    assert_ne!(first, second);
    assert_eq!(signed(&bearer, &inside).unwrap().0, second);
    assert_eq!(oauth.token_calls("refresh_token"), 2);
}

#[test]
fn a_token_said_to_live_no_time_at_all_is_still_used_for_more_than_one_request() {
    for life in [0, 1] {
        let oauth = FakeOAuth::start();
        oauth.quirks(|quirks| quirks.expires_in = Some(life));
        let secrets = stored(&oauth);
        let cache = TokenCache::new();
        let bearer = bearer(&oauth, &cache, &secrets);
        let inside = format!("{RESOURCE}/caldav/v2/");
        let (first, used) = signed(&bearer, &inside).unwrap();
        for _ in 0..5 {
            assert_eq!(signed(&bearer, &inside).unwrap().0, first);
        }
        assert_eq!(oauth.token_calls("refresh_token"), 1, "expires_in {life}");
        // If the server does refuse it that early, it is renewed then, once.
        assert_eq!(block_on(bearer.refused(used)), Ok(true));
        assert_ne!(signed(&bearer, &inside).unwrap().0, first);
        assert_eq!(oauth.token_calls("refresh_token"), 2);
    }
}

#[test]
fn a_token_life_no_clock_can_hold_is_capped_at_the_exchange_and_at_a_renewal() {
    let oauth = FakeOAuth::start();
    oauth.quirks(|quirks| quirks.expires_in = Some(u64::MAX));
    // The exchange: the answer is read, and keeping its access token doesn't panic.
    let tokens = sign_in(&oauth);
    assert_eq!(tokens.expires_in, Some(Duration::from_secs(24 * 60 * 60)));
    let cache = TokenCache::new();
    cache.keep("calsync-account", &tokens);
    assert!(cache.holds("calsync-account"));
    let secrets = MemorySecrets::default();
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let (first, used) = signed(&bearer, &inside).unwrap();
    assert_eq!(first, format!("Bearer {}", tokens.access.expose()));
    // A renewal with the same answer: a new token, kept, and used again.
    assert_eq!(block_on(bearer.refused(used)), Ok(true));
    let (second, _) = signed(&bearer, &inside).unwrap();
    assert_ne!(second, first);
    assert_eq!(signed(&bearer, &inside).unwrap().0, second);
    assert_eq!(oauth.token_calls("refresh_token"), 1);
}

#[test]
fn a_renewal_that_fails_is_one_question_to_the_token_endpoint_for_everyone_who_waited() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let url = reqwest::Url::parse(&format!("{RESOURCE}/caldav/v2/")).unwrap();
    let sign = || async {
        bearer
            .authorize(&url, reqwest::Client::new().get(url.clone()))
            .await
            .map(|(_, used)| used)
    };
    oauth.fail_next(503, "");
    let answers = block_on(async { tokio::join!(sign(), sign(), sign(), sign(), sign()) });
    let busy = Err(ProviderError::Busy { retry_after: None });
    assert_eq!(
        answers,
        (busy.clone(), busy.clone(), busy.clone(), busy.clone(), busy)
    );
    assert_eq!(oauth.token_calls("refresh_token"), 1);
    // A withdrawn sign-in: one refusal, told to all.
    oauth.withdraw_refresh_tokens();
    let answers = block_on(async { tokio::join!(sign(), sign(), sign()) });
    assert_eq!(
        answers,
        (
            Err(ProviderError::Auth),
            Err(ProviderError::Auth),
            Err(ProviderError::Auth)
        )
    );
    assert_eq!(oauth.token_calls("refresh_token"), 2);
    // A request that comes after the failure asks for itself.
    assert_eq!(block_on(sign()), Err(ProviderError::Auth));
    assert_eq!(oauth.token_calls("refresh_token"), 3);
}

#[test]
fn requests_on_several_threads_ask_for_one_token_between_them() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    for round in 1..=3 {
        let headers: Vec<String> = std::thread::scope(|scope| {
            let threads: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| signed(&bearer, &inside).unwrap().0))
                .collect();
            threads
                .into_iter()
                .map(|thread| thread.join().unwrap())
                .collect()
        });
        assert!(headers.iter().all(|header| *header == headers[0]));
        assert_eq!(oauth.token_calls("refresh_token"), round);
        cache.expire("calsync-account");
    }
}

#[test]
fn a_refresh_token_the_service_replaces_is_stored_before_the_new_access_token_is_used() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    oauth.quirks(|quirks| quirks.rotate = true);
    let original = secrets.all()["calsync-account"].clone();
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let (_, used) = signed(&bearer, &inside).unwrap();
    let rotated = secrets.all()["calsync-account"].clone();
    assert_ne!(rotated, original);
    assert_eq!(oauth.live_refresh_tokens(), std::slice::from_ref(&rotated));
    // The next renewal uses the one that was stored, and stores the next.
    assert_eq!(block_on(bearer.refused(used)), Ok(true));
    assert_ne!(secrets.all()["calsync-account"], rotated);
    assert_eq!(oauth.token_calls("refresh_token"), 2);
    // Another process (its own cache) reads the Keychain, not a copy of its own.
    let other = self::bearer(&oauth, &TokenCache::new(), &secrets);
    assert!(signed(&other, &inside).is_ok());
}

/// A Keychain whose writes can be made to fail.
#[derive(Default)]
struct Flaky {
    inner: MemorySecrets,
    refuse_writes: AtomicBool,
}

impl SecretStore for Flaky {
    fn set(&self, id: &str, value: &str) -> crate::Result<()> {
        if self.refuse_writes.load(Ordering::SeqCst) {
            return Err(crate::Error::Invalid("the Keychain is locked".into()));
        }
        self.inner.set(id, value)
    }
    fn find(&self, id: &str) -> crate::Result<Option<String>> {
        self.inner.find(id)
    }
    fn delete(&self, id: &str) {
        self.inner.delete(id);
    }
}

/// The refresh tokens the token endpoint was sent, oldest first.
fn refresh_tokens_sent(oauth: &FakeOAuth) -> Vec<String> {
    oauth
        .requests()
        .iter()
        .filter(|request| request.path == "/token")
        .map(|request| FakeOAuth::parameters(&format!("http://form.test/?{}", request.body)))
        .filter(|form| form.get("grant_type").map(String::as_str) == Some("refresh_token"))
        .map(|form| form["refresh_token"].clone())
        .collect()
}

#[test]
fn a_replaced_refresh_token_that_cant_be_stored_is_kept_for_the_process_and_stored_later() {
    let oauth = FakeOAuth::start();
    let secrets = Flaky::default();
    let tokens = sign_in(&oauth);
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    // Each refresh replaces the refresh token, and the one that was sent stops working.
    oauth.quirks(|quirks| quirks.rotate = true);
    secrets.refuse_writes.store(true, Ordering::SeqCst);
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    // No header: the access token that came with the unsaved refresh token is not used.
    assert_eq!(
        signed(&bearer, &inside).unwrap_err(),
        ProviderError::Keychain
    );
    assert_eq!(
        secrets.inner.all()["calsync-account"],
        tokens.refresh.expose()
    );
    assert!(cache.holds_unsaved("calsync-account"));
    let [rotated] = oauth.live_refresh_tokens().try_into().unwrap();
    // While the Keychain still refuses, every request fails without a question to the
    // service: the write is tried again first.
    let asked = oauth.token_calls("refresh_token");
    assert_eq!(
        signed(&bearer, &inside).unwrap_err(),
        ProviderError::Keychain
    );
    let next_pass = self::bearer(&oauth, &cache, &secrets);
    assert_eq!(
        signed(&next_pass, &inside).unwrap_err(),
        ProviderError::Keychain
    );
    assert_eq!(oauth.token_calls("refresh_token"), asked);
    // Once it takes it, the kept token is stored and renews; the replaced one is never sent
    // again.
    secrets.refuse_writes.store(false, Ordering::SeqCst);
    assert!(signed(&next_pass, &inside).is_ok());
    assert!(!cache.holds_unsaved("calsync-account"));
    let sent = refresh_tokens_sent(&oauth);
    assert_eq!(sent, [tokens.refresh.expose().to_string(), rotated.clone()]);
    assert_eq!(
        oauth.live_refresh_tokens(),
        [secrets.inner.all()["calsync-account"].clone()]
    );
    // A Keychain that can't be read is not a refused sign-in.
    secrets.delete("calsync-account");
    cache.expire("calsync-account");
    assert_eq!(
        signed(&next_pass, &inside).unwrap_err(),
        ProviderError::Keychain
    );
}

#[test]
fn a_pass_stores_a_kept_refresh_token_before_its_first_request_even_with_a_live_access_token() {
    let oauth = FakeOAuth::start();
    let secrets = Flaky::default();
    let tokens = sign_in(&oauth);
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    oauth.quirks(|quirks| quirks.rotate = true);
    let cache = TokenCache::new();
    let inside = format!("{RESOURCE}/caldav/v2/");
    // The rotation comes with a renewal after a refusal; the Keychain refuses the new token.
    let first = bearer(&oauth, &cache, &secrets);
    let (_, used) = signed(&first, &inside).unwrap();
    secrets.refuse_writes.store(true, Ordering::SeqCst);
    assert_eq!(
        block_on(first.refused(used)).unwrap_err(),
        ProviderError::Keychain
    );
    // The access token of before is still in the slot, but the next pass doesn't sign with it
    // until the kept refresh token is stored.
    assert!(cache.holds("calsync-account"));
    let pass = bearer(&oauth, &cache, &secrets);
    assert_eq!(signed(&pass, &inside).unwrap_err(), ProviderError::Keychain);
    secrets.refuse_writes.store(false, Ordering::SeqCst);
    assert!(signed(&pass, &inside).is_ok());
    assert!(!cache.holds_unsaved("calsync-account"));
    assert_eq!(
        oauth.live_refresh_tokens(),
        [secrets.inner.all()["calsync-account"].clone()]
    );
}

#[test]
fn after_a_restart_with_a_kept_token_unsaved_the_account_asks_to_be_signed_in_again() {
    let oauth = FakeOAuth::start();
    let secrets = Flaky::default();
    let tokens = sign_in(&oauth);
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    oauth.quirks(|quirks| quirks.rotate = true);
    secrets.refuse_writes.store(true, Ordering::SeqCst);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let before = TokenCache::new();
    assert_eq!(
        signed(&bearer(&oauth, &before, &secrets), &inside).unwrap_err(),
        ProviderError::Keychain
    );
    // A new process has its own cache: only the replaced token is in the Keychain, and the
    // service refuses it.
    secrets.refuse_writes.store(false, Ordering::SeqCst);
    let after = TokenCache::new();
    assert_eq!(
        signed(&bearer(&oauth, &after, &secrets), &inside).unwrap_err(),
        ProviderError::Auth
    );
}

#[test]
fn a_renewal_under_way_when_the_account_is_signed_in_again_keeps_nothing() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    oauth.quirks(|quirks| quirks.rotate = true);
    let cache = TokenCache::new();
    let inside = format!("{RESOURCE}/caldav/v2/");
    let again = sign_in(&oauth);
    let renewal = bearer(&oauth, &cache, &secrets);
    oauth.hold_token_answers(true);
    let asked = oauth.token_calls("refresh_token");
    let held = std::thread::scope(|scope| {
        let renewing = scope.spawn(|| signed(&renewal, &inside));
        // The renewal is at the token endpoint when the sign-in again completes.
        let until = Instant::now() + Duration::from_secs(10);
        while oauth.token_calls("refresh_token") == asked && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(oauth.token_calls("refresh_token"), asked + 1);
        cache
            .replace("calsync-account", &again, || {
                secrets.set("calsync-account", again.refresh.expose())
            })
            .unwrap();
        oauth.hold_token_answers(false);
        renewing.join().unwrap()
    });
    // The renewal's answer is dropped: nothing of it in the Keychain or the slot.
    assert_eq!(held.unwrap_err(), ProviderError::Auth);
    assert_eq!(
        secrets.all()["calsync-account"],
        again.refresh.expose().to_string()
    );
    assert!(!cache.holds_unsaved("calsync-account"));
    let (header, _) = signed(&bearer(&oauth, &cache, &secrets), &inside).unwrap();
    assert_eq!(header, format!("Bearer {}", again.access.expose()));
    assert_eq!(oauth.token_calls("refresh_token"), asked + 1);
    // A sign-in again whose Keychain write fails leaves the slot as it was.
    let failing = Flaky::default();
    failing.refuse_writes.store(true, Ordering::SeqCst);
    let third = sign_in(&oauth);
    assert!(
        cache
            .replace("calsync-account", &third, || failing
                .set("calsync-account", third.refresh.expose()))
            .is_err()
    );
    let (header, _) = signed(&bearer(&oauth, &cache, &secrets), &inside).unwrap();
    assert_eq!(header, format!("Bearer {}", again.access.expose()));
}

#[test]
fn a_removed_account_leaves_no_token_to_send_and_a_new_account_starts_empty() {
    let oauth = FakeOAuth::start();
    let secrets = Flaky::default();
    let tokens = sign_in(&oauth);
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    oauth.quirks(|quirks| quirks.rotate = true);
    secrets.refuse_writes.store(true, Ordering::SeqCst);
    let cache = TokenCache::new();
    let inside = format!("{RESOURCE}/caldav/v2/");
    assert_eq!(
        signed(&bearer(&oauth, &cache, &secrets), &inside).unwrap_err(),
        ProviderError::Keychain
    );
    let [kept] = oauth.live_refresh_tokens().try_into().unwrap();
    // Removing the account forgets the slot and hands back the token the Keychain didn't
    // take, which is the one the service knows now.
    let forgotten = cache.forget("calsync-account").unwrap();
    assert_eq!(forgotten.expose(), kept);
    assert!(!cache.holds("calsync-account"));
    assert!(!cache.holds_unsaved("calsync-account"));
    secrets.delete("calsync-account");
    // A renewal under way when the account is removed keeps nothing either.
    secrets.refuse_writes.store(false, Ordering::SeqCst);
    let other = TokenCache::new();
    let stored = sign_in(&oauth);
    secrets
        .set("calsync-other", stored.refresh.expose())
        .unwrap();
    let renewal = OAuthBearer::stored(
        &other,
        network(&oauth),
        config(&oauth),
        test_client(),
        vec![Origin::parse(RESOURCE).unwrap()],
        &secrets,
        "calsync-other",
    );
    oauth.hold_token_answers(true);
    let asked = oauth.token_calls("refresh_token");
    let held = std::thread::scope(|scope| {
        let renewing = scope.spawn(|| signed(&renewal, &inside));
        let until = Instant::now() + Duration::from_secs(10);
        while oauth.token_calls("refresh_token") == asked && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(oauth.token_calls("refresh_token"), asked + 1);
        assert_eq!(other.forget("calsync-other"), None);
        secrets.delete("calsync-other");
        oauth.hold_token_answers(false);
        renewing.join().unwrap()
    });
    assert_eq!(held.unwrap_err(), ProviderError::Auth);
    assert!(
        secrets.inner.all().is_empty(),
        "the removed sign-in came back"
    );
    assert!(!other.holds("calsync-other"));
    // A new account has a secret id of its own and starts with nothing, whatever the removed
    // one held: without its own sign-in in the Keychain, nothing is sent at all.
    let before = oauth.requests().len();
    let fresh = OAuthBearer::stored(
        &cache,
        network(&oauth),
        config(&oauth),
        test_client(),
        vec![Origin::parse(RESOURCE).unwrap()],
        &secrets,
        "calsync-new",
    );
    assert!(!cache.holds("calsync-new") && !cache.holds_unsaved("calsync-new"));
    assert_eq!(
        signed(&fresh, &inside).unwrap_err(),
        ProviderError::Keychain
    );
    assert_eq!(oauth.requests().len(), before, "something was sent");
}

#[test]
fn a_withdrawn_refresh_token_reads_as_a_refused_sign_in_and_a_refused_client_as_setup() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    oauth.withdraw_refresh_tokens();
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    let inside = format!("{RESOURCE}/caldav/v2/");
    assert_eq!(signed(&bearer, &inside).unwrap_err(), ProviderError::Auth);
    // The entry is left alone: signing in again replaces it.
    assert_eq!(secrets.all().len(), 1);

    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let wrong_client = OAuthBearer::stored(
        &TokenCache::new(),
        network(&oauth),
        config(&oauth),
        OAuthClient {
            id: CLIENT_ID.into(),
            secret: Some(Secret::new("GOCSPX-wrong")),
        },
        vec![Origin::parse(RESOURCE).unwrap()],
        &secrets,
        "calsync-account",
    );
    let error = signed(&wrong_client, &inside).unwrap_err();
    assert!(matches!(error, ProviderError::Setup(..)), "{error:?}");
    assert!(!error.to_string().contains("GOCSPX"));
    oauth.fail_next(503, "");
    assert!(matches!(
        signed(&self::bearer(&oauth, &TokenCache::new(), &secrets), &inside).unwrap_err(),
        ProviderError::Busy { .. }
    ));
}

#[test]
fn tokens_and_the_client_secret_only_go_to_the_services_own_origin_over_https() {
    let oauth = FakeOAuth::start();
    let secrets = stored(&oauth);
    let before = oauth.requests().len();
    let inside = format!("{RESOURCE}/caldav/v2/");
    // The real network: a token endpoint that is not HTTPS gets nothing, whatever the
    // settings say. (The fake's address is plain HTTP on this computer.)
    let plain = OAuthBearer::stored(
        &TokenCache::new(),
        Network::public().unwrap(),
        OAuthConfig {
            token_endpoint: format!("http://127.0.0.1:{}/token", oauth.port()),
            origins: vec![Origin::parse(&format!("http://127.0.0.1:{}", oauth.port())).unwrap()],
            ..config(&oauth)
        },
        test_client(),
        vec![Origin::parse(RESOURCE).unwrap()],
        &secrets,
        "calsync-account",
    );
    assert!(matches!(
        signed(&plain, &inside).unwrap_err(),
        ProviderError::Unavailable(_)
    ));
    assert_eq!(
        oauth::begin(&Network::public().unwrap(), &config(&oauth), &test_client()).unwrap_err(),
        SignInError::Misconfigured
    );
    // A token endpoint that is not at one of the service's origins gets nothing either.
    let elsewhere = OAuthBearer::stored(
        &TokenCache::new(),
        network(&oauth),
        OAuthConfig {
            origins: vec![Origin::parse("http://login.elsewhere.test:9").unwrap()],
            ..config(&oauth)
        },
        test_client(),
        vec![Origin::parse(RESOURCE).unwrap()],
        &secrets,
        "calsync-account",
    );
    assert!(matches!(
        signed(&elsewhere, &inside).unwrap_err(),
        ProviderError::Unavailable(_)
    ));
    assert_eq!(oauth.requests().len(), before, "something was sent");
    // Nor is a revoke sent anywhere else, or its failure anything but "not confirmed".
    let token = Secret::new(secrets.all()["calsync-account"].clone());
    let astray = OAuthConfig {
        revoke_endpoint: Some("http://login.elsewhere.test:9/revoke".into()),
        ..config(&oauth)
    };
    assert!(!block_on(oauth::revoke(&network(&oauth), &astray, &token)));
    let none = OAuthConfig {
        revoke_endpoint: None,
        ..config(&oauth)
    };
    assert!(!block_on(oauth::revoke(&network(&oauth), &none, &token)));
    assert_eq!(oauth.requests().len(), before);
    assert!(block_on(oauth::revoke(
        &network(&oauth),
        &config(&oauth),
        &token
    )));
    assert_eq!(revoked(&oauth), [token.expose().to_string()]);
    assert!(oauth.live_refresh_tokens().is_empty());
}

#[test]
fn nothing_secret_shows_when_these_types_are_printed() {
    let oauth = FakeOAuth::start();
    let pending = begin(&oauth);
    let state = parameter(pending.url(), "state");
    let mut printed = vec![format!("{pending:?}"), format!("{:?}", pending.canceller())];
    let back = oauth.consent(pending.url());
    assert_eq!(status(&back), Some(200));
    let tokens = block_on(pending.finish(&network(&oauth))).unwrap();
    let secrets = MemorySecrets::default();
    secrets
        .set("calsync-account", tokens.refresh.expose())
        .unwrap();
    let cache = TokenCache::new();
    let bearer = bearer(&oauth, &cache, &secrets);
    signed(&bearer, &format!("{RESOURCE}/caldav/v2/")).unwrap();
    printed.extend([
        format!("{tokens:?}"),
        format!("{bearer:?}"),
        format!("{cache:?}"),
        format!("{:?}", test_client()),
        format!("{:?}", Secret::new(CLIENT_SECRET)),
        format!("{:?}", config(&oauth)),
        format!(
            "{:?}",
            OAuthBearer::<MemorySecrets>::fresh(&tokens, Vec::new())
        ),
    ]);
    for error in [
        SignInError::ClientRefused,
        SignInError::CodeRefused,
        SignInError::ScopeNotGranted,
        SignInError::Refused,
    ] {
        printed.push(format!("{error:?} {error}"));
    }
    let printed = printed.join("\n");
    assert!(printed.contains("Secret(..)") && printed.contains(CLIENT_ID));
    let mut hidden = oauth.secrets();
    hidden.extend([CLIENT_SECRET.to_string(), state]);
    assert!(hidden.len() >= 5);
    for secret in hidden {
        assert!(!printed.contains(&secret), "{secret} in {printed}");
    }
}

/// Numbered codes as a service like Microsoft's would describe them (fake numbers and words).
const CODES: &[ServiceCode] = &[
    ServiceCode {
        code: 11111,
        sentence: Some("An administrator has to approve this app first (CODE11111)."),
        on_renewal: Some(RenewalRefusal::Setup(
            SetupProblem::AccessNotGranted,
            "An administrator has to approve this app first (CODE11111).",
        )),
    },
    ServiceCode {
        code: 22222,
        sentence: None,
        on_renewal: Some(RenewalRefusal::Auth),
    },
];

fn coded(oauth: &FakeOAuth) -> OAuthConfig {
    OAuthConfig {
        service_codes: CODES,
        description_code_prefix: Some("CODE"),
        ..config(oauth)
    }
}

#[test]
fn a_services_numbered_codes_become_its_fixed_sentences_at_sign_in_and_renewal() {
    let oauth = FakeOAuth::start();
    let begin = || oauth::begin(&network(&oauth), &coded(&oauth), &test_client()).unwrap();
    let described = |pending: &PendingSignIn, error: &str, description: &str| {
        let back = with_parameter(&oauth.deny(pending.url()), "error", error);
        with_parameter(&back, "error_description", description)
    };
    // A redirect: the known code's sentence, and nothing else of the description.
    let pending = begin();
    assert_eq!(
        status(&described(
            &pending,
            "access_denied",
            "CODE11111: secret words"
        )),
        Some(200)
    );
    let error = block_on(pending.finish(&network(&oauth))).unwrap_err();
    assert_eq!(
        error,
        SignInError::Service("An administrator has to approve this app first (CODE11111).")
    );
    assert!(!error.to_string().contains("secret words"));
    // A code without a sentence, or an unknown one, ends the sign-in as before.
    for (code, expected) in [
        ("CODE22222", SignInError::Denied),
        ("CODE33333", SignInError::Denied),
    ] {
        let pending = begin();
        assert_eq!(
            status(&described(&pending, "access_denied", code)),
            Some(200)
        );
        assert_eq!(
            block_on(pending.finish(&network(&oauth))).unwrap_err(),
            expected
        );
    }
    let pending = begin();
    assert_eq!(
        status(&described(&pending, "server_error", "CODE33333")),
        Some(200)
    );
    assert_eq!(
        block_on(pending.finish(&network(&oauth))).unwrap_err(),
        SignInError::Failed
    );
    assert!(oauth.requests().is_empty());
    // The token endpoint: the code of `error_codes`.
    let pending = begin();
    assert_eq!(status(&oauth.consent(pending.url())), Some(200));
    oauth.fail_next(
        400,
        r#"{"error":"invalid_grant","error_description":"secret words","error_codes":[11111]}"#,
    );
    let error = block_on(pending.finish(&network(&oauth))).unwrap_err();
    assert!(matches!(error, SignInError::Service(_)), "{error:?}");
    assert!(!error.to_string().contains("secret words"));

    // A renewal: the code's meaning for the account.
    let secrets = stored(&oauth);
    let inside = format!("{RESOURCE}/caldav/v2/");
    let renewing = || {
        OAuthBearer::stored(
            &TokenCache::new(),
            network(&oauth),
            coded(&oauth),
            test_client(),
            vec![Origin::parse(RESOURCE).unwrap()],
            &secrets,
            "calsync-account",
        )
    };
    oauth.fail_next(400, r#"{"error":"invalid_request","error_codes":[11111]}"#);
    assert_eq!(
        signed(&renewing(), &inside).unwrap_err(),
        ProviderError::Setup(
            SetupProblem::AccessNotGranted,
            "An administrator has to approve this app first (CODE11111)."
        )
    );
    oauth.fail_next(400, r#"{"error":"invalid_request","error_codes":[22222]}"#);
    assert_eq!(
        signed(&renewing(), &inside).unwrap_err(),
        ProviderError::Auth
    );
    // An unknown code, or a service without codes, reads the `error` as always.
    oauth.fail_next(400, r#"{"error":"invalid_request","error_codes":[33333]}"#);
    assert!(matches!(
        signed(&renewing(), &inside).unwrap_err(),
        ProviderError::Unavailable(_)
    ));
    oauth.fail_next(400, r#"{"error":"invalid_request","error_codes":[22222]}"#);
    assert!(matches!(
        signed(&bearer(&oauth, &TokenCache::new(), &secrets), &inside).unwrap_err(),
        ProviderError::Unavailable(_)
    ));
    assert!(signed(&renewing(), &inside).is_ok());
}
