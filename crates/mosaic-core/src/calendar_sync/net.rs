//! Where calendar sync may send a request: the client, and the checks an address passes before
//! anything is sent to it. Shared by the CalDAV transport and the OAuth token client.
//!
//! The rules are the calendar feeds' (`calendar_subscriptions`): HTTPS only, public internet
//! addresses only, redirects never followed by the client itself.

use crate::calendar_subscriptions::{Addresses, ensure_reachable};
use reqwest::Url;
use std::time::Duration;

// A test network reaches servers on this computer over plain HTTP. It is for tests of this
// crate and of the app and the command-line tool, which name the feature among their
// dev-dependencies only; an optimised build that has it is a mistake in a manifest.
//
// The guard also stops an optimised build of the app's or the tool's own tests
// (`cargo test --release --workspace`, `cargo clippy --release --all-targets`): there this
// crate is built as a plain library with the feature on. Nothing in the repository does that.
// Checked: every workflow in .github/workflows, every script in scripts/, and
// docs/RELEASING.md. The only optimised test run is scripts/bench.sh (`cargo test --release
// -p mosaic-core`, which the Performance workflow runs through scripts/performance/report.mjs);
// it selects this crate alone, so the feature is off and the guard passes. Release and smoke
// builds (`tauri build`, `cargo build --release -p mosaic-cli`) build no tests and so no
// dev-dependency. `no_job_builds_the_workspaces_tests_optimised` keeps it so: whoever adds
// such a command is told to build the tests unoptimised or to name this crate alone.
#[cfg(all(feature = "test-support", not(debug_assertions), not(test)))]
compile_error!(
    "mosaic-core's `test-support` feature (calendar servers on this computer, over plain HTTP) \
     must not be part of a release build"
);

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
    /// The origin of an address, when it has a host and a known port. An address that carries
    /// a user name or a password has none: such an address is never one of a service's own,
    /// whoever asks (`https://apidata.googleusercontent.com@evil.example/` reads like one).
    pub fn of(url: &Url) -> Option<Self> {
        if !url.username().is_empty() || url.password().is_some() {
            return None;
        }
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

/// How long a server that answered busy asks to be left alone (`Retry-After`): a number of
/// seconds, or a date counted from the answer's own `Date` (this computer's clock without one).
/// `None`: it didn't say, or said something that is not a wait.
pub(super) fn retry_after(response: &reqwest::Response) -> Option<Duration> {
    retry_after_in(response.headers(), chrono::Utc::now())
}

fn retry_after_in(
    headers: &reqwest::header::HeaderMap,
    now: chrono::DateTime<chrono::Utc>,
) -> Option<Duration> {
    let value = headers
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let until = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let from = headers
        .get(reqwest::header::DATE)
        .and_then(|date| date.to_str().ok())
        .and_then(|date| chrono::DateTime::parse_from_rfc2822(date).ok())
        .map_or(now, |date| date.with_timezone(&chrono::Utc));
    (until.with_timezone(&chrono::Utc) - from).to_std().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wait_is_read_as_seconds_or_as_a_date_from_the_answers_own_clock() {
        use reqwest::header::{DATE, HeaderMap, HeaderValue, RETRY_AFTER};
        let now = chrono::DateTime::parse_from_rfc3339("2026-03-01T12:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        let wait = |pairs: &[(reqwest::header::HeaderName, &str)]| {
            let mut headers = HeaderMap::new();
            for (name, value) in pairs {
                headers.insert(name, HeaderValue::from_str(value).unwrap());
            }
            retry_after_in(&headers, now)
        };
        assert_eq!(
            wait(&[(RETRY_AFTER, "120")]),
            Some(Duration::from_secs(120))
        );
        assert_eq!(wait(&[(RETRY_AFTER, " 0 ")]), Some(Duration::ZERO));
        // A date: from the server's own Date when it sent one, else from this computer's.
        assert_eq!(
            wait(&[
                (RETRY_AFTER, "Sun, 01 Mar 2026 13:00:00 GMT"),
                (DATE, "Sun, 01 Mar 2026 12:59:00 GMT"),
            ]),
            Some(Duration::from_secs(60))
        );
        assert_eq!(
            wait(&[(RETRY_AFTER, "Sun, 01 Mar 2026 13:00:00 GMT")]),
            Some(Duration::from_secs(3600))
        );
        // A date gone by, or anything else, is no wait.
        for value in ["Sun, 01 Mar 2026 11:00:00 GMT", "-5", "soon", "1.5"] {
            assert_eq!(wait(&[(RETRY_AFTER, value)]), None, "{value}");
        }
        assert_eq!(wait(&[]), None);
    }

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

    /// The part of a manifest under `[dev-dependencies]`, and the rest of it.
    fn dev_and_rest(manifest: &str) -> (String, String) {
        let (mut dev, mut rest, mut inside) = (String::new(), String::new(), false);
        for line in manifest.lines() {
            if line.starts_with('[') {
                inside = line.trim() == "[dev-dependencies]";
            }
            let part = if inside { &mut dev } else { &mut rest };
            part.push_str(line);
            part.push('\n');
        }
        (dev, rest)
    }

    #[test]
    fn only_tests_of_the_app_and_the_command_line_tool_get_the_test_network() {
        // `Network::local` (loopback servers, plain HTTP) exists with the `test-support`
        // feature. Dev-dependencies are not part of what `cargo build` or `tauri build` makes
        // (the workspace uses a feature resolver that keeps them apart), so the feature may be
        // named there and nowhere else; and no feature of either crate may switch it on.
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        for manifest in ["src-tauri/Cargo.toml", "crates/mosaic-cli/Cargo.toml"] {
            let text = std::fs::read_to_string(root.join(manifest)).unwrap();
            let (_, rest) = dev_and_rest(&text);
            assert!(
                !rest.contains("test-support"),
                "{manifest} names test-support outside [dev-dependencies]"
            );
        }
        let workspace = std::fs::read_to_string(root.join("Cargo.toml")).unwrap();
        assert!(!workspace.contains("test-support"));
        assert!(
            workspace.contains("resolver = \"3\"") || workspace.contains("resolver = \"2\""),
            "dev-dependency features leak into builds without the newer feature resolver"
        );
        let own = std::fs::read_to_string(root.join("crates/mosaic-core/Cargo.toml")).unwrap();
        assert!(own.contains("test-support = []"));
        assert!(
            !own.contains("default = ["),
            "mosaic-core has no default features, so test-support is never on by default"
        );
        // The check reads manifests the way it claims to.
        let (dev, rest) = dev_and_rest("[dependencies]\na = 1\n[dev-dependencies]\nb = 2\n[x]\n");
        assert_eq!(
            (dev.contains("b = 2"), rest.contains("b = 2")),
            (true, false)
        );
        assert!(rest.contains("a = 1") && rest.contains("[x]"));
    }

    /// Whether a line of a script or a workflow builds tests of more than this crate with
    /// optimisation: the build the `compile_error!` at the top of this file refuses.
    fn builds_workspace_tests_optimised(line: &str) -> bool {
        let line = line.trim();
        if line.starts_with('#') || !line.contains("cargo") {
            return false;
        }
        let words: Vec<&str> = line.split_whitespace().collect();
        let has = |word: &str| words.contains(&word);
        let tests = has("test")
            || has("bench")
            || has("llvm-cov")
            || has("nextest")
            || ((has("clippy") || has("check") || has("build"))
                && (has("--all-targets") || has("--tests")));
        let optimised = has("--release")
            || words
                .iter()
                .any(|word| word.starts_with("--profile") && !word.ends_with("dev"));
        let this_crate_alone = words
            .windows(2)
            .filter(|pair| pair[0] == "-p" || pair[0] == "--package")
            .map(|pair| pair[1])
            .collect::<Vec<_>>()
            == ["mosaic-core"];
        tests && optimised && !this_crate_alone
    }

    /// The text with each command continued on the next line with `\` read as one line.
    fn joined(text: &str) -> String {
        text.replace("\\\n", " ")
    }

    #[test]
    fn no_job_builds_the_workspaces_tests_optimised() {
        // The check reads a command the way it claims to.
        for refused in [
            "cargo test --locked --release --workspace",
            "run: cargo clippy --release --workspace --all-targets -- -D warnings",
            "cargo test --release -p mosaic-cli",
            "cargo test --release -p mosaic-core -p mosaic-cli",
            "cargo test --profile=release",
            "cargo llvm-cov --release --workspace",
        ] {
            assert!(builds_workspace_tests_optimised(refused), "{refused}");
        }
        let continued = joined("run: |\n  cargo test --locked \\\n    --release --workspace\n");
        assert!(continued.lines().any(builds_workspace_tests_optimised));
        for allowed in [
            "cargo test --locked --workspace --no-fail-fast",
            "cargo clippy --locked --workspace --all-targets -- -D warnings",
            "cargo test --locked --release -p mosaic-core -- --ignored bench",
            "cargo build --locked --release -p mosaic-cli",
            "# cargo test --release --workspace",
            "pnpm tauri build -- --locked",
        ] {
            assert!(!builds_workspace_tests_optimised(allowed), "{allowed}");
        }
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let mut files = vec![root.join("docs/RELEASING.md")];
        for (folder, extensions) in [
            (".github/workflows", &["yml", "yaml"][..]),
            ("scripts", &["sh", "mjs", "py"][..]),
            ("scripts/performance", &["sh", "mjs"][..]),
        ] {
            for entry in std::fs::read_dir(root.join(folder)).unwrap() {
                let path = entry.unwrap().path();
                let known = path
                    .extension()
                    .and_then(|extension| extension.to_str())
                    .is_some_and(|extension| extensions.contains(&extension));
                if known {
                    files.push(path);
                }
            }
        }
        assert!(files.len() > 10, "the scripts and workflows were not found");
        for file in files {
            let text = joined(&std::fs::read_to_string(&file).unwrap());
            for line in text.lines() {
                assert!(
                    !builds_workspace_tests_optimised(line),
                    "{}: `{}` builds tests of the app or the command-line tool optimised, \
                     which mosaic-core refuses with its test network on (see the top of \
                     calendar_sync/net.rs): build them unoptimised, or name mosaic-core alone",
                    file.display(),
                    line.trim()
                );
            }
        }
    }

    #[test]
    fn an_address_with_a_user_name_or_a_password_is_within_no_origin() {
        let google = [Origin::parse("https://apidata.googleusercontent.com").unwrap()];
        let at = |address: &str| within(&google, &Url::parse(address).unwrap());
        // The right host, with credentials in front of it: refused here, not only by `admit`.
        for address in [
            "https://someone@apidata.googleusercontent.com/caldav/v2/",
            "https://someone:secret@apidata.googleusercontent.com/caldav/v2/",
            "https://:secret@apidata.googleusercontent.com/caldav/v2/",
            // Another host made to read like the right one.
            "https://apidata.googleusercontent.com@evil.example/caldav/v2/",
            "https://apidata.googleusercontent.com:443@evil.example/",
        ] {
            assert!(!at(address), "{address}");
            assert_eq!(Origin::parse(address), None, "{address}");
        }
        assert!(at(
            "https://apidata.googleusercontent.com/caldav/v2/someone@example.com/"
        ));
    }
}
