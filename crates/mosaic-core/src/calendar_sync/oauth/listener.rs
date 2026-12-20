//! The loopback listener a sign-in's browser redirect arrives at (RFC 8252 section 7.3).
//!
//! It is reachable by every program and every web page on this computer, so it believes nothing
//! but a request that carries the sign-in's own `state`: everything else is answered with an
//! error and ignored, and the sign-in keeps waiting. A page scanning local ports can therefore
//! neither complete a sign-in nor abort one. It listens on 127.0.0.1 only, answers a few
//! requests a second at most, and closes with the first request it believes or after the timeout.

use super::{Secret, same};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Poll, Waker};
use std::time::{Duration, Instant};

/// The most of a request that is read: a redirect's request line and headers are far smaller.
const MAX_REQUEST_BYTES: usize = 16 * 1024;
/// How long one connection may take to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// The pause after each request: at most four are answered a second, whoever sends them.
const PAUSE: Duration = Duration::from_millis(250);
/// How often the listener looks for a connection, a cancellation and the timeout.
const TICK: Duration = Duration::from_millis(20);

/// What the page says once the sign-in's own redirect arrived. Nothing of the request is in it.
const DONE_PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Mosaic</title></head><body><p>You can close this window and return to Mosaic.</p></body></html>";
const IGNORED_PAGE: &str = "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>Mosaic</title></head><body><p>Nothing to see here.</p></body></html>";

/// How waiting for the redirect ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Outcome {
    /// The authorization code.
    Code(Secret),
    /// The service says the person refused.
    Denied,
    /// The service reported another error.
    Failed,
    TimedOut,
    Cancelled,
}

#[derive(Default)]
struct Wait {
    outcome: Option<Outcome>,
    waker: Option<Waker>,
}

struct Shared {
    wait: Mutex<Wait>,
    cancelled: AtomicBool,
}

impl Shared {
    fn finish(&self, outcome: Outcome) {
        let mut wait = self.wait.lock().unwrap_or_else(|lock| lock.into_inner());
        if wait.outcome.is_none() {
            wait.outcome = Some(outcome);
        }
        if let Some(waker) = wait.waker.take() {
            waker.wake();
        }
    }
}

/// Stops a sign-in that is waiting for the browser.
#[derive(Clone)]
pub struct Cancel(Arc<Shared>);

impl Cancel {
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::SeqCst);
    }
}

impl std::fmt::Debug for Cancel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Cancel")
    }
}

pub(super) struct Listener {
    address: SocketAddr,
    shared: Arc<Shared>,
}

/// What one request to the listener is.
enum Seen {
    /// Not the sign-in's redirect: answered with this status and ignored.
    Ignored(u16),
    Ended(Outcome),
}

/// Reads a request as far as its headers. `None`: it didn't arrive, or is too large.
fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&bytes[..end]).into_owned());
        }
        if bytes.len() > MAX_REQUEST_BYTES {
            return None;
        }
        match stream.read(&mut chunk) {
            Ok(0) | Err(_) => return None,
            Ok(read) => bytes.extend_from_slice(&chunk[..read]),
        }
    }
}

/// Decides about one request from its request line and headers.
fn judge(head: &str, port: u16, path: &str, state: &Secret) -> Seen {
    let mut lines = head.split("\r\n");
    let mut request = lines.next().unwrap_or_default().split(' ');
    let (Some(method), Some(target), Some(_version), None) = (
        request.next(),
        request.next(),
        request.next(),
        request.next(),
    ) else {
        return Seen::Ignored(400);
    };
    if method != "GET" {
        return Seen::Ignored(405);
    }
    // A page of another site that resolves its own name to 127.0.0.1 sends that name here.
    let hosts: Vec<&str> = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.trim().eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.trim())
        .collect();
    if hosts != [format!("127.0.0.1:{port}").as_str()] {
        return Seen::Ignored(400);
    }
    if !target.starts_with('/') {
        return Seen::Ignored(400);
    }
    let Ok(url) = reqwest::Url::parse(&format!("http://127.0.0.1:{port}{target}")) else {
        return Seen::Ignored(400);
    };
    if url.path() != path {
        return Seen::Ignored(404);
    }
    let values = |name: &str| -> Vec<String> {
        url.query_pairs()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
            .collect()
    };
    // Exactly one state, and it is this sign-in's.
    let states = values("state");
    if states.len() != 1 || !same(&states[0], state.expose()) {
        return Seen::Ignored(400);
    }
    let (codes, errors) = (values("code"), values("error"));
    match (codes.as_slice(), errors.as_slice()) {
        ([code], []) if !code.is_empty() => Seen::Ended(Outcome::Code(Secret::new(code.clone()))),
        ([], [error]) if error == "access_denied" => Seen::Ended(Outcome::Denied),
        ([], [_]) => Seen::Ended(Outcome::Failed),
        _ => Seen::Ignored(400),
    }
}

fn answer(stream: &mut TcpStream, status: u16) {
    let (reason, page) = match status {
        200 => ("OK", DONE_PAGE),
        404 => ("Not Found", IGNORED_PAGE),
        405 => ("Method Not Allowed", IGNORED_PAGE),
        _ => ("Bad Request", IGNORED_PAGE),
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nReferrer-Policy: no-referrer\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        page.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(page.as_bytes());
    let _ = stream.flush();
}

impl Listener {
    /// Listens on a free port of 127.0.0.1 for a `GET` of `path` that carries `state`, for at
    /// most `timeout`.
    pub(super) fn start(state: Secret, path: String, timeout: Duration) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        let shared = Arc::new(Shared {
            wait: Mutex::new(Wait::default()),
            cancelled: AtomicBool::new(false),
        });
        let background = shared.clone();
        let deadline = Instant::now() + timeout;
        std::thread::Builder::new()
            .name("mosaic-sign-in".into())
            .spawn(move || {
                let port = address.port();
                loop {
                    if background.cancelled.load(Ordering::SeqCst) {
                        return background.finish(Outcome::Cancelled);
                    }
                    if Instant::now() >= deadline {
                        return background.finish(Outcome::TimedOut);
                    }
                    let Ok((mut stream, _)) = listener.accept() else {
                        std::thread::sleep(TICK);
                        continue;
                    };
                    let ready = stream.set_nonblocking(false).is_ok()
                        && stream.set_read_timeout(Some(READ_TIMEOUT)).is_ok()
                        && stream.set_write_timeout(Some(READ_TIMEOUT)).is_ok();
                    let seen = match read_head(&mut stream) {
                        Some(head) if ready => judge(&head, port, &path, &state),
                        _ => Seen::Ignored(400),
                    };
                    match seen {
                        Seen::Ignored(status) => {
                            answer(&mut stream, status);
                            drop(stream);
                            std::thread::sleep(PAUSE);
                        }
                        Seen::Ended(outcome) => {
                            answer(&mut stream, 200);
                            // The state is used up: the port closes before anyone is told.
                            drop(stream);
                            drop(listener);
                            return background.finish(outcome);
                        }
                    }
                }
            })?;
        Ok(Self { address, shared })
    }

    pub(super) fn port(&self) -> u16 {
        self.address.port()
    }

    pub(super) fn canceller(&self) -> Cancel {
        Cancel(self.shared.clone())
    }

    /// Waits for the redirect, the timeout or a cancellation.
    pub(super) async fn outcome(&self) -> Outcome {
        std::future::poll_fn(|context| {
            let mut wait = self
                .shared
                .wait
                .lock()
                .unwrap_or_else(|lock| lock.into_inner());
            match wait.outcome.clone() {
                Some(outcome) => Poll::Ready(outcome),
                None => {
                    wait.waker = Some(context.waker().clone());
                    Poll::Pending
                }
            }
        })
        .await
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        // A sign-in nobody waits for any more stops listening.
        self.shared.cancelled.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(target: &str, host: &str) -> String {
        format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nAccept: */*")
    }

    fn outcome(head: &str) -> Option<Outcome> {
        match judge(head, 4321, "/", &Secret::new("the-state")) {
            Seen::Ended(outcome) => Some(outcome),
            Seen::Ignored(_) => None,
        }
    }

    #[test]
    fn only_the_sign_ins_own_redirect_is_believed() {
        let host = "127.0.0.1:4321";
        assert_eq!(
            outcome(&head("/?state=the-state&code=4%2Fabc", host)),
            Some(Outcome::Code(Secret::new("4/abc")))
        );
        assert_eq!(
            outcome(&head("/?error=access_denied&state=the-state", host)),
            Some(Outcome::Denied)
        );
        assert_eq!(
            outcome(&head("/?error=server_error&state=the-state", host)),
            Some(Outcome::Failed)
        );
        for ignored in [
            head("/?code=abc", host),
            head("/?state=another&code=abc", host),
            head("/?state=the-state", host),
            head("/?state=the-state&code=", host),
            head("/?state=the-state&state=the-state&code=abc", host),
            head("/?state=the-state&code=abc&code=def", host),
            head("/?state=the-state&code=abc&error=access_denied", host),
            head("/callback?state=the-state&code=abc", host),
            head("/favicon.ico", host),
            head("http://127.0.0.1:4321/?state=the-state&code=abc", host),
            // Another name for this computer, another port, no Host at all, two of them.
            head("/?state=the-state&code=abc", "localhost:4321"),
            head("/?state=the-state&code=abc", "evil.example:4321"),
            head("/?state=the-state&code=abc", "127.0.0.1:4322"),
            head("/?state=the-state&code=abc", "127.0.0.1"),
            "GET /?state=the-state&code=abc HTTP/1.1\r\nAccept: */*".to_string(),
            "GET /?state=the-state&code=abc HTTP/1.1\r\nHost: 127.0.0.1:4321\r\nHost: evil.example"
                .to_string(),
            "POST /?state=the-state&code=abc HTTP/1.1\r\nHost: 127.0.0.1:4321".to_string(),
            "GET /?state=the-state&code=abc".to_string(),
            String::new(),
        ] {
            assert_eq!(outcome(&ignored), None, "{ignored}");
        }
    }

    #[test]
    fn the_pages_hold_nothing_but_fixed_text() {
        for page in [DONE_PAGE, IGNORED_PAGE] {
            assert!(!page.contains("http"));
            assert!(!page.contains("<script"));
            assert!(!page.contains("src="));
            assert!(!page.contains("href="));
        }
    }
}
