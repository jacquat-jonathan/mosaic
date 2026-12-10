//! Keeps every webview on the app. A link clicked in rendered content (a chat answer, a diagram, a
//! print preview) would otherwise load its URL in place of Mosaic, with no way back. The UI routes
//! link clicks itself (`handleRenderedLinkClick` in ui/src/markdown.ts); this guard is the net for
//! anything that slips through. It only blocks: WebKit asks it about iframe navigations too, so
//! opening the browser from here could open pages nobody clicked.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, Url};

/// Whether a webview may navigate to `url`: the app itself, its IPC and asset protocols, blob
/// documents and `about:` frames, and in development the dev server.
pub fn allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "tauri" | "ipc" | "mosaic-asset" => url.host_str() == Some("localhost"),
        "about" | "blob" => true,
        "http" | "https" => {
            matches!(
                url.host_str(),
                Some("tauri.localhost" | "ipc.localhost" | "mosaic-asset.localhost")
            ) || dev_url.is_some_and(|dev| dev.origin() == url.origin())
        }
        _ => false,
    }
}

pub fn plugin<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("navigation-guard")
        .on_navigation(|webview, url| {
            let dev_url = if tauri::is_dev() {
                webview.config().build.dev_url.as_ref()
            } else {
                None
            };
            allowed(url, dev_url)
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::allowed;
    use tauri::Url;

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn the_app_and_its_protocols_are_allowed() {
        for ok in [
            "tauri://localhost/",
            "tauri://localhost/index.html?window=capture",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/",
            "ipc://localhost/plugin",
            "http://ipc.localhost/plugin",
            "mosaic-asset://localhost/Notes/page.html",
            "http://mosaic-asset.localhost/Notes/page.html",
            "about:blank",
            "about:srcdoc",
            "blob:tauri://localhost/1b2c",
        ] {
            assert!(allowed(&url(ok), None), "{ok}");
        }
    }

    #[test]
    fn links_out_of_the_app_are_blocked() {
        for blocked in [
            "https://example.com/",
            "http://example.com/docs",
            "mailto:someone@example.com",
            "file:///etc/passwd",
            "tauri://evil/",
            "http://tauri.localhost.example.com/",
            "javascript:alert(1)",
            "data:text/html,<h1>hi</h1>",
            "http://localhost:1420/",
        ] {
            assert!(!allowed(&url(blocked), None), "{blocked}");
        }
    }

    #[test]
    fn the_dev_server_is_allowed_only_when_given() {
        let dev = url("http://localhost:1420");
        assert!(allowed(
            &url("http://localhost:1420/src/main.tsx"),
            Some(&dev)
        ));
        assert!(!allowed(&url("http://localhost:1421/"), Some(&dev)));
        assert!(!allowed(&url("https://example.com/"), Some(&dev)));
    }
}
