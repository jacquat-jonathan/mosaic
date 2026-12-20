//! Mosaic's one HTTP stack (rustls), used for calendar feeds and update downloads, so there is a
//! single TLS and redirect policy to audit: HTTPS only, also after redirects, at most 5 of them.

use std::time::Duration;

/// A client for one kind of request; `timeout` bounds the whole request, body included.
pub fn client(timeout: Duration) -> Result<reqwest::Client, String> {
    builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

/// A client for large downloads. There is no limit on the whole request, so a slow link can finish;
/// instead connecting, and every wait for the next bytes, must not take longer than `idle`.
pub fn streaming_client(idle: Duration) -> Result<reqwest::Client, String> {
    streaming_builder(idle)
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

/// Like [`client`], but redirects come back as responses, so the caller can check each address
/// before following it (calendar feeds).
pub fn manual_redirect_client(timeout: Duration) -> Result<reqwest::Client, String> {
    base()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

/// A [`manual_redirect_client`] for tests against a server on this computer: plain HTTP is
/// allowed, the system proxy is ignored, and each of `names` resolves to its address.
#[cfg(any(test, feature = "test-support"))]
pub fn local_test_client(
    timeout: Duration,
    names: &[(String, std::net::SocketAddr)],
) -> Result<reqwest::Client, String> {
    let mut builder = base()
        .https_only(false)
        .no_proxy()
        .timeout(timeout)
        .redirect(reqwest::redirect::Policy::none());
    for (name, address) in names {
        builder = builder.resolve(name, *address);
    }
    builder
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

fn streaming_builder(idle: Duration) -> reqwest::ClientBuilder {
    builder().read_timeout(idle)
}

fn builder() -> reqwest::ClientBuilder {
    base().redirect(reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 || attempt.url().scheme() != "https" {
            attempt.stop()
        } else {
            attempt.follow()
        }
    }))
}

/// The settings every client shares.
fn base() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(10))
        .user_agent("Mosaic")
        // A feed URL can carry a private token: never pass it on to the next host.
        .referer(false)
}

/// Streams a successful response's body to `sink`, refusing more than `max` bytes. `sink` sees the
/// total so far after each chunk and can stop the download by returning an error.
pub async fn read_capped(
    mut response: reqwest::Response,
    max: u64,
    mut sink: impl FnMut(&[u8], u64) -> Result<(), String>,
) -> Result<u64, String> {
    if response.content_length().is_some_and(|len| len > max) {
        return Err("the download is larger than expected".into());
    }
    let mut total = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "the download was interrupted".to_string())?
    {
        total = total.saturating_add(chunk.len() as u64);
        if total > max {
            return Err("the download is larger than expected".into());
        }
        sink(&chunk, total)?;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_http_is_refused_before_anything_is_sent() {
        let client = client(Duration::from_secs(5)).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert!(
            runtime
                .block_on(client.get("http://example.com/").send())
                .is_err()
        );
    }

    /// Serves one response of `parts` chunks, `gap` apart; with `stall`, stops sending after the
    /// first chunk and keeps the connection open until the test ends.
    fn slow_server(
        parts: usize,
        gap: Duration,
        stall: bool,
    ) -> (String, std::sync::mpsc::Sender<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/archive", listener.local_addr().unwrap());
        let (done, finished) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0; 1024];
            let _ = stream.read(&mut request);
            let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {parts}\r\n\r\n");
            stream.write_all(header.as_bytes()).unwrap();
            for i in 0..parts {
                if i > 0 {
                    std::thread::sleep(gap);
                }
                if stream.write_all(b"x").and_then(|_| stream.flush()).is_err() {
                    return;
                }
                if stall {
                    let _ = finished.recv();
                    return;
                }
            }
        });
        (url, done)
    }

    fn fetch(client: reqwest::Client, url: &str) -> Result<u64, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let response = client.get(url).send().await.map_err(|e| e.to_string())?;
            read_capped(response, 1024, |_, _| Ok(())).await
        })
    }

    #[test]
    fn a_slow_but_steady_download_is_not_cut_off() {
        // The body takes several times the old whole-request limit, but never goes quiet for long.
        let gap = Duration::from_millis(40);
        let (url, _keep) = slow_server(12, gap, false);
        let whole = builder()
            .https_only(false)
            .timeout(gap * 3)
            .build()
            .unwrap();
        assert!(
            fetch(whole, &url).is_err(),
            "a whole-request limit cuts it off"
        );
        let (url, _keep) = slow_server(12, gap, false);
        let streaming = streaming_builder(Duration::from_secs(5))
            .https_only(false)
            .build()
            .unwrap();
        assert_eq!(fetch(streaming, &url), Ok(12));
    }

    #[test]
    fn a_stalled_download_fails_once_it_stays_idle() {
        let (url, done) = slow_server(10, Duration::ZERO, true);
        let streaming = streaming_builder(Duration::from_millis(300))
            .https_only(false)
            .build()
            .unwrap();
        assert!(fetch(streaming, &url).is_err());
        drop(done);
    }

    #[test]
    fn the_streaming_client_also_refuses_plain_http() {
        let client = streaming_client(Duration::from_secs(5)).unwrap();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        assert!(
            runtime
                .block_on(client.get("http://example.com/").send())
                .is_err()
        );
    }

    #[test]
    fn redirects_never_carry_the_previous_address_as_referer() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for response in [
                format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://localhost:{port}/next\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ),
                "HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut bytes = Vec::new();
                let mut chunk = [0u8; 1024];
                while !bytes.windows(4).any(|window| window == b"\r\n\r\n") {
                    let read = stream.read(&mut chunk).unwrap();
                    if read == 0 {
                        break;
                    }
                    bytes.extend_from_slice(&chunk[..read]);
                }
                requests.push(String::from_utf8(bytes).unwrap().to_ascii_lowercase());
                stream.write_all(response.as_bytes()).unwrap();
            }
            requests
        });
        // Plain HTTP only so the test needs no certificate; the settings are the shared ones.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let _runtime = runtime.enter();
        // `base`: the redirect policy of `builder` would stop at the plain-HTTP hop.
        let client = base()
            .https_only(false)
            .timeout(Duration::from_secs(5))
            .no_proxy()
            .build()
            .unwrap();
        let url = format!("http://127.0.0.1:{port}/feed.ics?token=secret");
        runtime.block_on(client.get(&url).send()).unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 2);
        assert!(!requests[1].contains("referer"), "{}", requests[1]);
    }
}
