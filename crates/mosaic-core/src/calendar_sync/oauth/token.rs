//! The token endpoint: exchanging a code, refreshing, revoking.
//!
//! Every request is a form in the body of a `POST` to an address at one of the service's exact
//! origins, over HTTPS. No redirect is followed. Of an answer only the fields that are needed
//! are read; its text is never shown, stored or logged, and neither is reqwest's own error.

use super::super::net::{Network, within};
use super::{ClientSecret, OAuthClient, OAuthConfig, Secret};
use reqwest::Url;
use reqwest::header::{ACCEPT, RETRY_AFTER};
use std::time::Duration;

/// The most of a token endpoint's answer that is read.
const MAX_ANSWER_BYTES: u64 = 64 * 1024;

/// What the token endpoint granted.
pub(super) struct Granted {
    pub access: Secret,
    /// How long the access token is good for.
    pub expires_in: Option<Duration>,
    /// A refresh token: the first one, or a new one that replaces the one that was sent.
    pub refresh: Option<Secret>,
    /// The scopes granted, when the answer names them.
    pub scopes: Option<Vec<String>>,
}

/// Why a request to the token endpoint failed. A refusal carries the service's own numbered
/// code when the answer named one (`error_codes`), for [`super::OAuthConfig::service_codes`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum TokenError {
    /// The code or the refresh token is not (or no longer) good.
    InvalidGrant(Option<u32>),
    /// The client id or secret is not accepted.
    ClientRefused(Option<u32>),
    /// Refused for another reason.
    Refused(Option<u32>),
    Busy(Option<Duration>),
    Unreachable,
    /// The endpoint is not one this service's tokens may be sent to, or not one this network
    /// reaches. Nothing was sent.
    NotAllowed,
}

#[derive(serde::Deserialize)]
struct Answer {
    access_token: Option<String>,
    token_type: Option<String>,
    expires_in: Option<u64>,
    refresh_token: Option<String>,
    scope: Option<String>,
}

#[derive(serde::Deserialize)]
struct Failure {
    error: Option<String>,
    /// A service's numbered codes for the error (Microsoft's `AADSTS` numbers); only the
    /// first is read. Kept as any JSON: a shape other than a list of numbers is read as no code,
    /// so it can't turn a known `error` (Google's `invalid_grant`) into an unreadable answer.
    error_codes: Option<serde_json::Value>,
}

/// Sends `form` to `endpoint`. Returns the status and the answer's text.
async fn post(
    network: &Network,
    config: &OAuthConfig,
    endpoint: &str,
    form: &[(&str, &str)],
) -> Result<(u16, String), TokenError> {
    let url = Url::parse(endpoint).map_err(|_| TokenError::NotAllowed)?;
    if !within(&config.origins, &url) || url.query().is_some() || url.fragment().is_some() {
        return Err(TokenError::NotAllowed);
    }
    network
        .admit(&url)
        .await
        .map_err(|_| TokenError::NotAllowed)?;
    let response = network
        .client()
        .post(url)
        .header(ACCEPT, "application/json")
        .form(form)
        .send()
        .await
        .map_err(|_| TokenError::Unreachable)?;
    let status = response.status().as_u16();
    if matches!(status, 429 | 503) {
        let retry_after = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.trim().parse::<u64>().ok())
            .map(Duration::from_secs);
        return Err(TokenError::Busy(retry_after));
    }
    let mut bytes = Vec::new();
    crate::http::read_capped(response, MAX_ANSWER_BYTES, |chunk, _| {
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .await
    .map_err(|_| TokenError::Unreachable)?;
    Ok((status, String::from_utf8_lossy(&bytes).into_owned()))
}

/// Reads a token answer, or says why there is none.
fn granted(status: u16, body: &str) -> Result<Granted, TokenError> {
    match status {
        200 => {
            let answer: Answer =
                serde_json::from_str(body).map_err(|_| TokenError::Refused(None))?;
            if answer
                .token_type
                .as_deref()
                .is_some_and(|kind| !kind.eq_ignore_ascii_case("bearer"))
            {
                return Err(TokenError::Refused(None));
            }
            let access = answer
                .access_token
                .filter(|token| !token.is_empty())
                .ok_or(TokenError::Refused(None))?;
            Ok(Granted {
                access: Secret::new(access),
                // Capped: a number no clock can hold is not a life.
                expires_in: answer
                    .expires_in
                    .map(|seconds| Duration::from_secs(seconds).min(super::bearer::MAX_LIFE)),
                refresh: answer
                    .refresh_token
                    .filter(|token| !token.is_empty())
                    .map(Secret::new),
                scopes: answer
                    .scope
                    .map(|scope| scope.split_whitespace().map(str::to_string).collect()),
            })
        }
        400 | 401 | 403 => {
            let failure = serde_json::from_str::<Failure>(body).ok();
            let number = failure
                .as_ref()
                .and_then(|failure| failure.error_codes.as_ref())
                .and_then(|codes| codes.as_array()?.first()?.as_u64())
                .and_then(|code| u32::try_from(code).ok());
            let code = failure
                .and_then(|failure| failure.error)
                .unwrap_or_default();
            Err(match code.as_str() {
                "invalid_grant" => TokenError::InvalidGrant(number),
                "invalid_client" | "unauthorized_client" => TokenError::ClientRefused(number),
                _ => TokenError::Refused(number),
            })
        }
        500..=599 => Err(TokenError::Unreachable),
        // A redirect is never followed: a token endpoint that moved is a settings error.
        _ => Err(TokenError::Refused(None)),
    }
}

/// The client's part of a form: its id, and its secret where the service takes one.
fn client_fields<'a>(
    config: &OAuthConfig,
    client: &'a OAuthClient,
) -> Result<Vec<(&'static str, &'a str)>, TokenError> {
    let mut fields = vec![("client_id", client.id.as_str())];
    match (config.client_secret, &client.secret) {
        (ClientSecret::Never, _) | (ClientSecret::Optional, None) => {}
        (ClientSecret::Required, None) => return Err(TokenError::ClientRefused(None)),
        (ClientSecret::Required | ClientSecret::Optional, Some(secret)) => {
            fields.push(("client_secret", secret.expose()));
        }
    }
    Ok(fields)
}

/// Exchanges an authorization code for tokens.
pub(super) async fn exchange(
    network: &Network,
    config: &OAuthConfig,
    client: &OAuthClient,
    code: &Secret,
    verifier: &Secret,
    redirect_uri: &str,
) -> Result<Granted, TokenError> {
    let mut form = vec![
        ("grant_type", "authorization_code"),
        ("code", code.expose()),
        ("code_verifier", verifier.expose()),
        ("redirect_uri", redirect_uri),
    ];
    form.extend(client_fields(config, client)?);
    let (status, body) = post(network, config, &config.token_endpoint, &form).await?;
    granted(status, &body)
}

/// Gets a new access token for a refresh token.
pub(super) async fn refresh(
    network: &Network,
    config: &OAuthConfig,
    client: &OAuthClient,
    refresh_token: &Secret,
) -> Result<Granted, TokenError> {
    let mut form = vec![
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token.expose()),
    ];
    form.extend(client_fields(config, client)?);
    let (status, body) = post(network, config, &config.token_endpoint, &form).await?;
    granted(status, &body)
}

/// Asks the service to forget a token (RFC 7009). The token goes in the body, never in the
/// address. `false`: the service has no revoke endpoint, or didn't confirm.
pub(in super::super) async fn revoke(
    network: &Network,
    config: &OAuthConfig,
    token: &Secret,
) -> bool {
    let Some(endpoint) = &config.revoke_endpoint else {
        return false;
    };
    matches!(
        post(network, config, endpoint, &[("token", token.expose())]).await,
        Ok((200, _))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_answer_is_read_and_a_refusal_is_told_apart_by_its_code_only() {
        let answer = granted(
            200,
            r#"{"access_token":"ya29.a","expires_in":3599,"refresh_token":"1//r",
                "scope":"https://www.googleapis.com/auth/calendar openid","token_type":"Bearer"}"#,
        )
        .ok()
        .unwrap();
        assert_eq!(answer.access.expose(), "ya29.a");
        assert_eq!(answer.expires_in, Some(Duration::from_secs(3599)));
        assert_eq!(answer.refresh.as_ref().map(Secret::expose), Some("1//r"));
        assert_eq!(
            answer.scopes,
            Some(vec![
                "https://www.googleapis.com/auth/calendar".to_string(),
                "openid".to_string()
            ])
        );
        let error = |status, body| granted(status, body).err();
        assert_eq!(
            error(
                400,
                r#"{"error":"invalid_grant","error_description":"Token has been expired or revoked."}"#
            ),
            Some(TokenError::InvalidGrant(None))
        );
        assert_eq!(
            error(401, r#"{"error":"invalid_client"}"#),
            Some(TokenError::ClientRefused(None))
        );
        assert_eq!(
            error(400, r#"{"error":"invalid_scope"}"#),
            Some(TokenError::Refused(None))
        );
        assert_eq!(error(400, "<html>"), Some(TokenError::Refused(None)));
        assert_eq!(error(200, "{}"), Some(TokenError::Refused(None)));
        assert_eq!(
            error(200, r#"{"access_token":"a","token_type":"mac"}"#),
            Some(TokenError::Refused(None))
        );
        assert_eq!(error(302, ""), Some(TokenError::Refused(None)));
        assert_eq!(error(500, ""), Some(TokenError::Unreachable));
    }

    #[test]
    fn a_services_numbered_code_is_read_from_error_codes_and_nothing_else() {
        let error = |status, body| granted(status, body).err();
        assert_eq!(
            error(
                400,
                r#"{"error":"invalid_grant","error_description":"AADSTS700082: expired.","error_codes":[700082,1]}"#
            ),
            Some(TokenError::InvalidGrant(Some(700082)))
        );
        assert_eq!(
            error(
                401,
                r#"{"error":"unauthorized_client","error_codes":[7000218]}"#
            ),
            Some(TokenError::ClientRefused(Some(7000218)))
        );
        assert_eq!(
            error(400, r#"{"error":"invalid_request","error_codes":[65001]}"#),
            Some(TokenError::Refused(Some(65001)))
        );
        // A description alone names no code, and neither does a number no code can be.
        for body in [
            r#"{"error":"invalid_grant","error_description":"AADSTS50173: changed."}"#,
            r#"{"error":"invalid_grant","error_codes":[]}"#,
            r#"{"error":"invalid_grant","error_codes":[99999999999]}"#,
        ] {
            assert_eq!(
                error(400, body),
                Some(TokenError::InvalidGrant(None)),
                "{body}"
            );
        }
        // Codes in any other shape are no code: the `error` is still read.
        for body in [
            r#"{"error":"invalid_grant","error_codes":["65001"]}"#,
            r#"{"error":"invalid_grant","error_codes":65001}"#,
            r#"{"error":"invalid_grant","error_codes":null}"#,
            r#"{"error":"invalid_grant","error_codes":{"first":65001}}"#,
            r#"{"error":"invalid_grant","error_codes":[-1]}"#,
            r#"{"error":"invalid_grant","error_codes":[1.5]}"#,
        ] {
            assert_eq!(
                error(400, body),
                Some(TokenError::InvalidGrant(None)),
                "{body}"
            );
        }
        // An answer that isn't JSON at all is still unreadable.
        assert_eq!(error(400, "not json"), Some(TokenError::Refused(None)));
    }
}
