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
/// How long one connection may take to send its request, from the moment it is accepted and
/// however it spaces its bytes; also the longest an answer may take to be written.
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
    /// The service reported an error and named its own numbered code for it at the start of
    /// the description; `denied`: the error was `access_denied`.
    Service {
        code: u32,
        denied: bool,
    },
    TimedOut,
    Cancelled,
}

#[derive(Default)]
struct Wait {
    outcome: Option<Outcome>,
    /// The sign-in's own redirect arrived and is being answered: the result is the redirect's,
    /// and the time can no longer run out.
    accepted: bool,
    waker: Option<Waker>,
}

struct Shared {
    wait: Mutex<Wait>,
    cancelled: AtomicBool,
    /// The port is open. It closes when the listening thread ends, however it ends.
    listening: AtomicBool,
}

/// Marks the port as closed once the listening thread has let go of it.
struct Closing(Arc<Shared>);

impl Drop for Closing {
    fn drop(&mut self) {
        self.0.listening.store(false, Ordering::SeqCst);
    }
}

impl Shared {
    fn ended(&self) -> bool {
        self.wait
            .lock()
            .unwrap_or_else(|lock| lock.into_inner())
            .outcome
            .is_some()
    }

    fn finish(&self, outcome: Outcome) {
        let mut wait = self.wait.lock().unwrap_or_else(|lock| lock.into_inner());
        Self::end(&mut wait, outcome);
    }

    fn end(wait: &mut Wait, outcome: Outcome) {
        if wait.outcome.is_none() {
            wait.outcome = Some(outcome);
        }
        if let Some(waker) = wait.waker.take() {
            waker.wake();
        }
    }

    /// The sign-in's own redirect arrived. `false`: the wait had ended already, so the redirect
    /// came too late and its browser must not be told that the sign-in is done.
    fn accept(&self) -> bool {
        let mut wait = self.wait.lock().unwrap_or_else(|lock| lock.into_inner());
        wait.accepted = wait.outcome.is_none();
        wait.accepted
    }

    /// The time is up. `false`: the redirect was accepted first, so the wait ends with what it
    /// brought as soon as its browser has been answered, and not with a timeout.
    /// Checked and ended under one lock, so a redirect accepted in between can't be told
    /// "done" while the wait ends as timed out.
    fn time_out(&self) -> bool {
        let mut wait = self.wait.lock().unwrap_or_else(|lock| lock.into_inner());
        if wait.accepted {
            return false;
        }
        Self::end(&mut wait, Outcome::TimedOut);
        true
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

/// Tells a test whether a sign-in's port is closed, by the listener's own word: a connection
/// attempt could reach a port another test was given meanwhile.
#[cfg(test)]
pub(in super::super) struct PortWatch(Arc<Shared>);

#[cfg(test)]
impl PortWatch {
    /// Whether the port is closed, or closes within two seconds.
    pub(in super::super) fn closes(&self) -> bool {
        let until = Instant::now() + Duration::from_secs(2);
        while self.0.listening.load(Ordering::SeqCst) && Instant::now() < until {
            std::thread::sleep(TICK);
        }
        !self.0.listening.load(Ordering::SeqCst)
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

/// Reads a request as far as its headers, until `until` at the latest. `None`: it didn't arrive
/// in time, is too large, or the sign-in was cancelled meanwhile.
///
/// The time is counted for the whole request, not for each read: a sender that trickles a byte
/// at a time holds the listener no longer than one that sends nothing.
fn read_head(stream: &mut TcpStream, until: Instant, cancelled: &AtomicBool) -> Option<String> {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            return Some(String::from_utf8_lossy(&bytes[..end]).into_owned());
        }
        if bytes.len() > MAX_REQUEST_BYTES || cancelled.load(Ordering::SeqCst) {
            return None;
        }
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        // Short waits, so a cancellation is noticed while a request is still arriving.
        stream.set_read_timeout(Some(left.min(TICK * 5))).ok()?;
        match stream.read(&mut chunk) {
            Ok(0) => return None,
            Ok(read) => bytes.extend_from_slice(&chunk[..read]),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) => {}
            Err(_) => return None,
        }
    }
}

/// Decides about one request from its request line and headers (tests).
#[cfg(test)]
fn judge(head: &str, port: u16, path: &str, state: &Secret) -> Seen {
    judge_reading_codes(head, port, path, state, None)
}

/// The number at the start of an error description: `prefix` and then one to ten digits, which
/// end the description or are followed by something that is not a digit. Nothing else of the
/// description is looked at or kept.
fn leading_code(description: &str, prefix: &str) -> Option<u32> {
    let rest = description.strip_prefix(prefix)?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    if digits == 0 || digits > 10 {
        return None;
    }
    rest[..digits].parse().ok()
}

/// Decides about one request from its request line and headers, reading a service's numbered code from the description of an error when `prefix`
/// is set.
fn judge_reading_codes(
    head: &str,
    port: u16,
    path: &str,
    state: &Secret,
    prefix: Option<&str>,
) -> Seen {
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
    if let ([], [error], Some(prefix)) = (codes.as_slice(), errors.as_slice(), prefix)
        && let [description] = values("error_description").as_slice()
        && let Some(code) = leading_code(description, prefix)
    {
        return Seen::Ended(Outcome::Service {
            code,
            denied: error == "access_denied",
        });
    }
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

/// A second pair of eyes on the clock and on Cancel, so that neither depends on what the
/// listening thread is busy with: the wait ends on time whatever is connected.
fn watch_the_clock(watch: Arc<Shared>, deadline: Instant) -> std::io::Result<()> {
    std::thread::Builder::new()
        .name("mosaic-sign-in-clock".into())
        .spawn(move || {
            loop {
                if watch.ended() {
                    return;
                }
                if watch.cancelled.load(Ordering::SeqCst) {
                    return watch.finish(Outcome::Cancelled);
                }
                if Instant::now() >= deadline + TICK * 5 && watch.time_out() {
                    return;
                }
                std::thread::sleep(TICK);
            }
        })
        .map(drop)
}

impl Listener {
    /// Listens on a free port of 127.0.0.1 for a `GET` of `path` that carries `state`, for at
    /// most `timeout` (tests; a sign-in names its service's code prefix).
    #[cfg(test)]
    pub(super) fn start(state: Secret, path: String, timeout: Duration) -> std::io::Result<Self> {
        Self::start_reading_codes(state, path, None, timeout)
    }

    /// [`Listener::start`], reading a service's numbered code from the start of an error's
    /// description when `prefix` is set ([`super::OAuthConfig::description_code_prefix`]).
    pub(super) fn start_reading_codes(
        state: Secret,
        path: String,
        prefix: Option<&'static str>,
        timeout: Duration,
    ) -> std::io::Result<Self> {
        Self::start_full(state, path, prefix, timeout, answer, watch_the_clock)
    }

    /// [`Listener::start`], with the two parts a test replaces: how a request is answered and
    /// how the clock is watched.
    #[cfg(test)]
    fn start_with(
        state: Secret,
        path: String,
        timeout: Duration,
        answer: fn(&mut TcpStream, u16),
        clock: impl FnOnce(Arc<Shared>, Instant) -> std::io::Result<()>,
    ) -> std::io::Result<Self> {
        Self::start_full(state, path, None, timeout, answer, clock)
    }

    fn start_full(
        state: Secret,
        path: String,
        prefix: Option<&'static str>,
        timeout: Duration,
        answer: fn(&mut TcpStream, u16),
        clock: impl FnOnce(Arc<Shared>, Instant) -> std::io::Result<()>,
    ) -> std::io::Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let address = listener.local_addr()?;
        let shared = Arc::new(Shared {
            wait: Mutex::new(Wait::default()),
            cancelled: AtomicBool::new(false),
            listening: AtomicBool::new(true),
        });
        let background = shared.clone();
        let deadline = Instant::now() + timeout;
        std::thread::Builder::new()
            .name("mosaic-sign-in".into())
            .spawn(move || {
                // Declared before the socket, so it is dropped after it.
                let _closing = Closing(background.clone());
                let listener = listener;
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
                        && stream.set_write_timeout(Some(READ_TIMEOUT)).is_ok();
                    // One request gets two seconds in all, and none outlives the sign-in.
                    let until = (Instant::now() + READ_TIMEOUT).min(deadline);
                    let head = if ready {
                        read_head(&mut stream, until, &background.cancelled)
                    } else {
                        None
                    };
                    let seen = match head {
                        Some(head) => judge_reading_codes(&head, port, &path, &state, prefix),
                        None => Seen::Ignored(400),
                    };
                    match seen {
                        Seen::Ignored(status) => {
                            answer(&mut stream, status);
                            drop(stream);
                            if !background.cancelled.load(Ordering::SeqCst) {
                                std::thread::sleep(PAUSE);
                            }
                        }
                        Seen::Ended(outcome) => {
                            // From here the result is the redirect's: the browser is told
                            // "done" only when the wait has not ended, and the time cannot
                            // run out while it is being told. Cancel still ends the wait.
                            if !background.accept() {
                                return answer(&mut stream, 400);
                            }
                            answer(&mut stream, 200);
                            // The state is used up: the port closes before anyone is told.
                            drop(stream);
                            drop(listener);
                            return background.finish(outcome);
                        }
                    }
                }
            })?;
        if let Err(error) = clock(shared.clone(), deadline) {
            // No sign-in comes of this, and nobody holds a `Listener` whose drop would say so:
            // the listening thread is told here, and frees the port.
            shared.cancelled.store(true, Ordering::SeqCst);
            return Err(error);
        }
        Ok(Self { address, shared })
    }

    pub(super) fn port(&self) -> u16 {
        self.address.port()
    }

    /// The address the listener is bound to.
    #[cfg(test)]
    pub(super) fn address(&self) -> SocketAddr {
        self.address
    }

    /// A view of the port that outlives the sign-in.
    #[cfg(test)]
    pub(super) fn port_watch(&self) -> PortWatch {
        PortWatch(self.shared.clone())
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

    fn fresh() -> Arc<Shared> {
        Arc::new(Shared {
            wait: Mutex::new(Wait::default()),
            cancelled: AtomicBool::new(false),
            listening: AtomicBool::new(true),
        })
    }

    #[test]
    fn only_the_digits_after_the_prefix_are_read_from_an_error_description() {
        let host = "127.0.0.1:4321";
        let judged = |target: &str, prefix| match judge_reading_codes(
            &head(target, host),
            4321,
            "/",
            &Secret::new("the-state"),
            prefix,
        ) {
            Seen::Ended(outcome) => Some(outcome),
            Seen::Ignored(_) => None,
        };
        let with = |error: &str, description: &str| {
            let mut url = reqwest::Url::parse("http://127.0.0.1:4321/").unwrap();
            url.query_pairs_mut()
                .append_pair("error", error)
                .append_pair("error_description", description)
                .append_pair("state", "the-state");
            format!("/?{}", url.query().unwrap())
        };
        let prefix = Some("AADSTS");
        assert_eq!(
            judged(
                &with(
                    "access_denied",
                    "AADSTS65004: User declined. <script>x</script>"
                ),
                prefix
            ),
            Some(Outcome::Service {
                code: 65004,
                denied: true
            })
        );
        assert_eq!(
            judged(&with("invalid_request", "AADSTS4294967295"), prefix),
            Some(Outcome::Service {
                code: u32::MAX,
                denied: false
            })
        );
        // Anything else is the plain error: no digits, too many, too large, not at the start,
        // another prefix, another case, or no prefix asked for.
        for (description, denied) in [
            ("AADSTS: no number", true),
            ("AADSTS12345678901 eleven digits", false),
            ("AADSTS4294967296", false),
            (" AADSTS65001", true),
            ("Error AADSTS65001", false),
            ("aadsts65001", true),
            ("AADSTS\u{0665}5001", false),
        ] {
            let error = if denied {
                "access_denied"
            } else {
                "server_error"
            };
            let expected = if denied {
                Outcome::Denied
            } else {
                Outcome::Failed
            };
            assert_eq!(
                judged(&with(error, description), prefix),
                Some(expected.clone()),
                "{description}"
            );
            assert_eq!(
                judged(&with(error, "AADSTS65001"), None),
                Some(expected),
                "{description}"
            );
        }
        // Two descriptions, or a code alongside, are what they were.
        assert_eq!(
            judged(
                &format!(
                    "{}&error_description=AADSTS1",
                    with("server_error", "AADSTS2")
                ),
                prefix
            ),
            Some(Outcome::Failed)
        );
        assert_eq!(
            judged(
                "/?state=the-state&code=abc&error_description=AADSTS65001",
                prefix
            ),
            Some(Outcome::Code(Secret::new("abc")))
        );
        // The state still decides first.
        assert_eq!(
            judged(
                &with("access_denied", "AADSTS65004").replace("the-state", "another"),
                prefix
            ),
            None
        );
    }

    #[test]
    fn a_redirect_and_the_timeout_never_both_win() {
        // In either order, one of the two decides, and only that one.
        let shared = fresh();
        assert!(shared.accept());
        assert!(!shared.time_out());
        assert!(!shared.ended());
        let shared = fresh();
        assert!(shared.time_out());
        assert!(!shared.accept());
        assert_eq!(shared.wait.lock().unwrap().outcome, Some(Outcome::TimedOut));
        // And when they come at the same moment.
        for _ in 0..200 {
            let shared = fresh();
            let other = shared.clone();
            let timer = std::thread::spawn(move || other.time_out());
            let accepted = shared.accept();
            let timed_out = timer.join().unwrap();
            assert_ne!(accepted, timed_out);
            let outcome = shared.wait.lock().unwrap().outcome.clone();
            assert_eq!(outcome == Some(Outcome::TimedOut), timed_out);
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

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(future)
    }

    /// A program that connects and sends one byte every 100 ms, for as long as it is let.
    /// Returns when its connection ends.
    fn trickle(port: u16) -> std::thread::JoinHandle<Duration> {
        let (ready, started) = std::sync::mpsc::channel();
        let sender = std::thread::spawn(move || {
            let begun = Instant::now();
            let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            ready.send(()).unwrap();
            for byte in b"GET /".iter().chain(std::iter::repeat(&b'a')).take(600) {
                if stream.write_all(&[*byte]).is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            begun.elapsed()
        });
        started.recv().unwrap();
        // Long enough for the listener to have accepted it and be reading.
        std::thread::sleep(Duration::from_millis(150));
        sender
    }

    fn closes(listener: &Listener) -> bool {
        listener.port_watch().closes()
    }

    #[test]
    fn a_sender_that_trickles_its_request_holds_up_neither_the_redirect_nor_cancel_nor_the_timeout()
    {
        // The real redirect, sent while the slow sender is being read, is served once that
        // sender's two seconds are over.
        let listener = Listener::start(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_secs(60),
        )
        .unwrap();
        let port = listener.port();
        let slow = trickle(port);
        let browser = std::thread::spawn(move || {
            let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            stream
                .write_all(
                    format!(
                        "GET /?state=the-state&code=abc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .unwrap();
            let mut answer = String::new();
            let _ = stream.read_to_string(&mut answer);
            answer
        });
        let begun = Instant::now();
        assert_eq!(
            block_on(listener.outcome()),
            Outcome::Code(Secret::new("abc"))
        );
        let waited = begun.elapsed();
        assert!(waited < Duration::from_secs(4), "{waited:?}");
        assert!(browser.join().unwrap().starts_with("HTTP/1.1 200 "));
        assert!(slow.join().unwrap() < Duration::from_secs(5));
        assert!(closes(&listener));

        // Cancel ends the wait at once, whatever is connected, and the port closes.
        let listener = Listener::start(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_secs(60),
        )
        .unwrap();
        let port = listener.port();
        let slow = trickle(port);
        let begun = Instant::now();
        listener.canceller().cancel();
        assert_eq!(block_on(listener.outcome()), Outcome::Cancelled);
        let waited = begun.elapsed();
        assert!(waited < Duration::from_millis(500), "{waited:?}");
        assert!(slow.join().unwrap() < Duration::from_secs(3));
        assert!(closes(&listener));

        // So does the sign-in's own timeout, which a request being read can't outlast.
        let listener = Listener::start(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_millis(600),
        )
        .unwrap();
        let port = listener.port();
        let begun = Instant::now();
        let slow = trickle(port);
        assert_eq!(block_on(listener.outcome()), Outcome::TimedOut);
        let waited = begun.elapsed();
        assert!(waited < Duration::from_millis(1200), "{waited:?}");
        assert!(slow.join().unwrap() < Duration::from_secs(3));
        assert!(closes(&listener));

        // A sign-in nobody waits for any more lets go of a slow sender too.
        let listener = Listener::start(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_secs(60),
        )
        .unwrap();
        let port = listener.port();
        let slow = trickle(port);
        let port = listener.port_watch();
        drop(listener);
        assert!(slow.join().unwrap() < Duration::from_secs(3));
        assert!(port.closes());
    }

    fn redirect(port: u16) -> std::thread::JoinHandle<String> {
        std::thread::spawn(move || {
            let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
            stream
                .write_all(
                    format!(
                        "GET /?state=the-state&code=abc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .unwrap();
            let mut answer = String::new();
            let _ = stream.read_to_string(&mut answer);
            answer
        })
    }

    #[test]
    fn a_redirect_that_was_accepted_decides_the_sign_in_however_long_its_answer_takes() {
        // The browser takes its answer slowly: the answer is still being written when the
        // sign-in's time is up, and for longer than the clock allows the listening thread.
        fn slowly(stream: &mut TcpStream, status: u16) {
            std::thread::sleep(Duration::from_millis(700));
            answer(stream, status);
        }
        let listener = Listener::start_with(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_millis(300),
            slowly,
            watch_the_clock,
        )
        .unwrap();
        let browser = redirect(listener.port());
        // The browser is told that the sign-in is done, and it is.
        assert_eq!(
            block_on(listener.outcome()),
            Outcome::Code(Secret::new("abc"))
        );
        assert!(browser.join().unwrap().starts_with("HTTP/1.1 200 "));
        assert!(closes(&listener));

        // A redirect whose request is complete only after the wait ended is not told "done".
        let listener = Listener::start_with(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_secs(60),
            answer,
            watch_the_clock,
        )
        .unwrap();
        let port = listener.port();
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream.write_all(b"GET /?state=the-state&code=abc").unwrap();
        std::thread::sleep(Duration::from_millis(150));
        listener.shared.finish(Outcome::TimedOut);
        stream
            .write_all(format!(" HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n").as_bytes())
            .unwrap();
        let mut answered = String::new();
        let _ = stream.read_to_string(&mut answered);
        assert!(answered.starts_with("HTTP/1.1 400 "), "{answered}");
        assert_eq!(block_on(listener.outcome()), Outcome::TimedOut);
        assert!(closes(&listener));
    }

    #[test]
    fn a_sign_in_whose_clock_cannot_be_started_frees_its_port() {
        let mut port = None;
        let started = Listener::start_with(
            Secret::new("the-state"),
            "/".into(),
            Duration::from_secs(60),
            answer,
            |shared, _| {
                port = Some(PortWatch(shared));
                Err(std::io::Error::other("no thread to be had"))
            },
        );
        assert!(started.is_err());
        assert!(port.unwrap().closes());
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
