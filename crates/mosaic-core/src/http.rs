//! Mosaic's one HTTP stack (rustls), used for calendar feeds and update downloads, so there is a
//! single TLS and redirect policy to audit: HTTPS only, also after redirects, at most 5 of them.

use std::time::Duration;

/// A client for one kind of request; `timeout` bounds the whole request, body included.
pub fn client(timeout: Duration) -> Result<reqwest::Client, String> {
    builder(timeout, true)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 5 || attempt.url().scheme() != "https" {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

/// Like [`client`], but redirects come back as responses, so the caller can check each address
/// before following it (calendar feeds).
pub fn manual_redirect_client(timeout: Duration) -> Result<reqwest::Client, String> {
    builder(timeout, true)
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("couldn't start a download: {e}"))
}

fn builder(timeout: Duration, https_only: bool) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .https_only(https_only)
        .connect_timeout(Duration::from_secs(10))
        .timeout(timeout)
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
        let client = builder(Duration::from_secs(5), false)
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
