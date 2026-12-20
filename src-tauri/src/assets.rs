//! Revocable asset access, separate from public vault-session identity.
use crate::{AppState, CmdResult};
use mosaic_core::Error;
use std::collections::{HashSet, VecDeque};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::{Mutex, RwLock};
use tauri::State;
use tauri::http::{Request, Response, StatusCode};

#[derive(Default)]
pub(crate) struct AssetState(
    RwLock<Option<ActiveAssets>>,
    /// Why the latest activation failed, with its generation, for a useful viewer message.
    Mutex<Option<(String, String)>>,
);

struct ActiveAssets {
    generation: String,
    capability: String,
    root: File,
    previews: tempfile::TempDir,
    /// Most recent HTML previews first to last; older ones are dropped beyond `MAX_PAGE_GRANTS`.
    pages: Mutex<VecDeque<PageGrant>>,
}

/// HTML previews kept readable at once; each rebuild of a preview issues a new grant.
const MAX_PAGE_GRANTS: usize = 32;

/// An HTML preview's own token. It reads the sanitized document at the page's path and, beside it,
/// only the files in the page's folder and the files the page references, never the whole vault.
struct PageGrant {
    token: String,
    /// The sanitized document's file name in the previews directory.
    document: String,
    page: String,
    /// The page's folder; `None` for a page at the vault root, which reads only `resources`.
    dir: Option<String>,
    resources: HashSet<String>,
    csp: String,
}

impl PageGrant {
    fn allows(&self, path: &str) -> bool {
        self.resources.contains(path)
            || self.dir.as_deref().is_some_and(|dir| {
                path.strip_prefix(dir)
                    .is_some_and(|rest| rest.starts_with('/'))
            })
    }
}

impl AssetState {
    /// Replacing the guard revokes all previous URLs, including same-root reactivation.
    /// A failure leaves assets unavailable rather than retaining the old grant.
    pub(crate) fn activate(&self, root: &Path, generation: &str) {
        let next = (|| -> std::io::Result<ActiveAssets> {
            Ok(ActiveAssets {
                generation: generation.into(),
                capability: uuid::Uuid::new_v4().simple().to_string(),
                root: open_root(root)?,
                previews: tempfile::Builder::new()
                    .prefix("mosaic-preview-")
                    .tempdir()?,
                pages: Mutex::default(),
            })
        })();
        *self.1.lock().expect("asset lock poisoned") = next
            .as_ref()
            .err()
            .map(|error| (generation.to_owned(), error.to_string()));
        *self.0.write().expect("asset lock poisoned") = next.ok();
    }

    /// Revokes every URL and removes the preview folder (on exit, which skips destructors).
    pub(crate) fn clear(&self) {
        *self.0.write().expect("asset lock poisoned") = None;
    }

    fn with_active<T>(
        &self,
        generation: &str,
        f: impl FnOnce(&ActiveAssets) -> CmdResult<T>,
    ) -> CmdResult<T> {
        let guard = self.0.read().expect("asset lock poisoned");
        let active = guard
            .as_ref()
            .filter(|a| a.generation == generation)
            .ok_or_else(|| {
                match self.1.lock().expect("asset lock poisoned").as_ref() {
                    Some((failed, reason)) if failed == generation => Error::Invalid(format!(
                        "Images, PDFs, audio, video and HTML previews can't be shown in this vault because Mosaic couldn't open its folder: {reason}"
                    )),
                    _ => Error::Invalid("Asset session is no longer active".into()),
                }
            })?;
        f(active)
    }

    fn file_path(&self, path: &str, generation: &str) -> CmdResult<String> {
        validate_path(path).map_err(|_| Error::InvalidPath(path.into()))?;
        self.with_active(generation, |active| {
            // Check now for useful viewer feedback; every actual read checks again.
            open_beneath(&active.root, path).map_err(|_| {
                Error::InvalidPath("Asset is unavailable or uses a symbolic link".into())
            })?;
            Ok(format!("{}/vault/{path}", active.capability))
        })
    }

    /// Publishes a sanitized preview of `page` under a new page-scoped token, served with `csp`.
    /// `resources` are the vault files outside the page's folder that the page references.
    pub(crate) fn preview_path(
        &self,
        html: &str,
        page: &str,
        resources: &[String],
        csp: &str,
        generation: &str,
    ) -> CmdResult<String> {
        validate_path(page).map_err(|_| Error::InvalidPath(page.into()))?;
        if csp.contains(['\r', '\n']) {
            return Err(Error::Invalid("Invalid preview policy".into()));
        }
        self.with_active(generation, |active| {
            let path = crate::html_preview::write_document(active.previews.path(), html)?;
            let token = uuid::Uuid::new_v4().simple().to_string();
            let grant = PageGrant {
                token: token.clone(),
                document: path.file_name().unwrap().to_string_lossy().into_owned(),
                page: page.into(),
                dir: page.rsplit_once('/').map(|(dir, _)| dir.to_owned()),
                resources: resources
                    .iter()
                    .filter(|path| validate_path(path).is_ok())
                    .cloned()
                    .collect(),
                csp: csp.into(),
            };
            let mut pages = active.pages.lock().expect("preview lock poisoned");
            if pages.len() >= MAX_PAGE_GRANTS {
                pages.pop_front();
            }
            pages.push_back(grant);
            Ok(format!("{token}/{page}"))
        })
    }

    pub(crate) fn respond(&self, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
        // Authorize and open under the grant guard; once activation replaces the grant no request
        // can use the old capability. The body is read after the guard is released, so a slow
        // read (a stalled network share) never holds up opening a vault. No-store prevents a
        // later HTTP-cache bypass.
        let prepared = {
            let guard = self.0.read().expect("asset lock poisoned");
            let Some(active) = guard.as_ref() else {
                return response(StatusCode::FORBIDDEN, Vec::new());
            };
            prepare(active, &request)
        };
        match prepared.and_then(Prepared::finish) {
            Ok(result) => result,
            Err(status) => response(status, Vec::new()),
        }
    }
}

#[tauri::command(async)]
#[specta::specta]
pub(crate) fn asset_path(
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<String> {
    state.assets.file_path(&path, &generation)
}

fn response(status: StatusCode, body: Vec<u8>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header("Cache-Control", "no-store")
        .header("Pragma", "no-cache")
        .header("Referrer-Policy", "no-referrer")
        .header("X-Content-Type-Options", "nosniff")
        // Images/PDF fetches and sandboxed HTML use app-distinct origins. Authorization is the
        // unguessable capability, not Origin; never accept credentials on this protocol.
        .header("Access-Control-Allow-Origin", "*")
        .header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Range, Accept-Ranges",
        )
        .body(body)
        .expect("constant response headers")
}

fn validate_path(path: &str) -> Result<(), StatusCode> {
    if path.is_empty()
        || path.contains(['\\', '\0'])
        || path
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('.'))
    {
        return Err(StatusCode::FORBIDDEN);
    }
    Ok(())
}

/// Opens a directory only to look names up in it. This needs search (execute) permission, not
/// read: a vault under a folder the person can enter but not list (such as iCloud Drive's
/// `Mobile Documents` without Full Disk Access) still opens.
#[cfg(target_vendor = "apple")]
const SEARCH_DIRECTORY: libc::c_int = libc::O_SEARCH;
#[cfg(any(target_os = "linux", target_os = "android"))]
const SEARCH_DIRECTORY: libc::c_int = libc::O_PATH | libc::O_DIRECTORY;
#[cfg(all(
    unix,
    not(any(target_vendor = "apple", target_os = "linux", target_os = "android"))
))]
const SEARCH_DIRECTORY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY;

/// Anchor the canonical vault root without following a swapped symlink in any ancestor.
#[cfg(unix)]
fn open_root(root: &Path) -> std::io::Result<File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    if !root.is_absolute() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let mut dir = File::open("/")?;
    for part in root.components() {
        let part = match part {
            std::path::Component::RootDir => continue,
            std::path::Component::Normal(part) => part,
            _ => return Err(std::io::ErrorKind::InvalidInput.into()),
        };
        let name = std::ffi::CString::new(part.as_bytes())
            .map_err(|_| std::io::ErrorKind::InvalidInput)?;
        // SAFETY: live directory descriptor and NUL-terminated component; own each returned fd once.
        let fd = unsafe {
            libc::openat(
                dir.as_raw_fd(),
                name.as_ptr(),
                SEARCH_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        dir = unsafe { File::from_raw_fd(fd) };
    }
    Ok(dir)
}

#[cfg(not(unix))]
fn open_root(_root: &Path) -> std::io::Result<File> {
    Err(std::io::ErrorKind::Unsupported.into())
}

/// Open every component relative to an already-open directory, refusing symlinks at every step.
/// Unlike canonicalize-then-open this cannot race a directory swap into an external symlink.
#[cfg(unix)]
fn open_beneath(root: &File, path: &str) -> std::io::Result<File> {
    use std::os::fd::{AsRawFd, FromRawFd};
    validate_path(path).map_err(|_| std::io::Error::from(std::io::ErrorKind::PermissionDenied))?;
    let mut dir = root.try_clone()?;
    let parts: Vec<_> = path.split('/').collect();
    for (index, part) in parts.iter().enumerate() {
        let name = std::ffi::CString::new(*part).map_err(|_| std::io::ErrorKind::InvalidInput)?;
        let flags = if index + 1 < parts.len() {
            SEARCH_DIRECTORY | libc::O_CLOEXEC | libc::O_NOFOLLOW
        } else {
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK
        };
        // SAFETY: dir and CString live through openat; the successful owned fd is wrapped once.
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        dir = unsafe { File::from_raw_fd(fd) };
    }
    if !dir.metadata()?.is_file() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    Ok(dir)
}

#[cfg(not(unix))]
fn open_beneath(_root: &File, _path: &str) -> std::io::Result<File> {
    // Mosaic ships on macOS. Fail closed until a handle-relative Windows implementation exists.
    Err(std::io::ErrorKind::Unsupported.into())
}

fn decoded_path(encoded: &str) -> Result<String, StatusCode> {
    let bytes = encoded.as_bytes();
    for (i, byte) in bytes.iter().enumerate() {
        if *byte == b'%'
            && (i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit())
        {
            return Err(StatusCode::BAD_REQUEST);
        }
    }
    percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| StatusCode::BAD_REQUEST)
}

/// Longest body sent for one range request; clients ask again for the rest, as with Tauri's own
/// asset protocol.
const MAX_RANGE_BYTES: u64 = 1024 * 1024;
/// Largest body sent to a request without a range. Responses are built in memory, so a larger
/// file is refused rather than read whole; media and PDF.js read large files in ranges.
const MAX_UNRANGED_BYTES: u64 = 256 * 1024 * 1024;

/// An authorized response whose body (if any) is read after the grant guard is released.
struct Prepared {
    file: File,
    start: u64,
    count: u64,
    read_body: bool,
    response: Response<Vec<u8>>,
}

impl Prepared {
    fn finish(mut self) -> Result<Response<Vec<u8>>, StatusCode> {
        if self.read_body {
            let mut body = Vec::new();
            self.file
                .seek(SeekFrom::Start(self.start))
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            self.file
                .take(self.count)
                .read_to_end(&mut body)
                .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
            if body.len() as u64 != self.count {
                return Err(StatusCode::SERVICE_UNAVAILABLE);
            }
            *self.response.body_mut() = body;
        }
        Ok(self.response)
    }
}

#[cfg(test)]
fn serve(
    active: &ActiveAssets,
    request: &Request<Vec<u8>>,
) -> Result<Response<Vec<u8>>, StatusCode> {
    prepare(active, request)?.finish()
}

/// Checks the grant, opens the file and builds the headers. The open file stays readable after
/// the grant is revoked, so the body can be read without holding the grant guard.
fn prepare(active: &ActiveAssets, request: &Request<Vec<u8>>) -> Result<Prepared, StatusCode> {
    if request.method() != "GET" && request.method() != "HEAD" {
        return Err(StatusCode::METHOD_NOT_ALLOWED);
    }
    let decoded = decoded_path(request.uri().path())?;
    let (head, rest) = decoded
        .trim_start_matches('/')
        .split_once('/')
        .ok_or(StatusCode::FORBIDDEN)?;
    // `document_csp` is set for a preview document; every vault file gets the inert raw-file policy.
    let (root, path, document_csp) = if head == active.capability {
        let (kind, path) = rest.split_once('/').ok_or(StatusCode::FORBIDDEN)?;
        if kind != "vault" {
            return Err(StatusCode::FORBIDDEN);
        }
        validate_path(path)?;
        (active.root.try_clone(), path.to_owned(), None)
    } else {
        validate_path(rest)?;
        let pages = active.pages.lock().expect("preview lock poisoned");
        let grant = pages
            .iter()
            .find(|grant| grant.token == head)
            .ok_or(StatusCode::FORBIDDEN)?;
        if rest == grant.page {
            (
                File::open(active.previews.path()),
                grant.document.clone(),
                Some(grant.csp.clone()),
            )
        } else if grant.allows(rest) {
            (active.root.try_clone(), rest.to_owned(), None)
        } else {
            return Err(StatusCode::FORBIDDEN);
        }
    };
    let root = root.map_err(|_| StatusCode::FORBIDDEN)?;
    let path = path.as_str();
    let mut file = open_beneath(&root, path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            StatusCode::NOT_FOUND
        } else {
            StatusCode::FORBIDDEN
        }
    })?;
    let len = file
        .metadata()
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?
        .len();
    let mut magic = vec![0; len.min(8192) as usize];
    file.read_exact(&mut magic)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    // Audio and video by Mosaic's own table: WebKit's player refuses a type it doesn't know (the
    // generic detection names an .m4a `audio/m4a`, and a file it can't detect `text/html`).
    let mime = mosaic_core::kind::media_type(path).map_or_else(
        || tauri::utils::mime_type::MimeType::parse(&magic, path),
        str::to_owned,
    );
    let mut range_headers = request.headers().get_all("range").iter();
    let range = range_headers.next().map(|h| {
        // Repeated headers represent multiple ranges just like a comma-separated value.
        if range_headers.next().is_some() {
            return None;
        }
        h.to_str().ok().and_then(|s| byte_range(s, len))
    });
    let head = request.method() == "HEAD";
    if range == Some(None) {
        let mut out = response(StatusCode::RANGE_NOT_SATISFIABLE, Vec::new());
        out.headers_mut()
            .insert("Content-Range", format!("bytes */{len}").parse().unwrap());
        return Ok(Prepared {
            file,
            start: 0,
            count: 0,
            read_body: false,
            response: out,
        });
    }
    let (start, count) = match range.flatten() {
        Some((start, count)) => (start, count.min(MAX_RANGE_BYTES)),
        None if !head && len > MAX_UNRANGED_BYTES => return Err(StatusCode::PAYLOAD_TOO_LARGE),
        None => (0, len),
    };
    let mut out = response(
        if range.is_some() {
            StatusCode::PARTIAL_CONTENT
        } else {
            StatusCode::OK
        },
        Vec::new(),
    );
    let headers = out.headers_mut();
    if let Some(csp) = document_csp {
        // The preview's permission-specific policy, also as a header so markup can't loosen it.
        headers.insert(
            "Content-Security-Policy",
            csp.parse().map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
        );
    } else {
        // A script-enabled preview can navigate its own frame to a raw HTML/SVG asset.
        // Do not let that discard the preview's network/script policy. This policy applies
        // when the response becomes a document; image/PDF/CSS/script subresource consumers
        // retain the embedding document's policy. Executable HTML goes through /preview/
        // with the separately constructed, permission-specific CSP.
        headers.insert(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'none'; connect-src 'none'; style-src 'unsafe-inline'; img-src data: mosaic-asset: http://mosaic-asset.localhost; media-src mosaic-asset: http://mosaic-asset.localhost; font-src data: mosaic-asset: http://mosaic-asset.localhost; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; sandbox"
                .parse()
                .unwrap(),
        );
    }
    headers.insert(
        "Content-Type",
        mime.parse()
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?,
    );
    headers.insert("Content-Length", count.to_string().parse().unwrap());
    headers.insert("Accept-Ranges", "bytes".parse().unwrap());
    if range.is_some() {
        headers.insert(
            "Content-Range",
            format!("bytes {start}-{}/{len}", start + count - 1)
                .parse()
                .unwrap(),
        );
    }
    Ok(Prepared {
        file,
        start,
        count,
        read_body: !head,
        response: out,
    })
}

/// Single ranges suffice for PDF.js/media. Reject multipart rather than returning an incorrect body.
fn byte_range(value: &str, len: u64) -> Option<(u64, u64)> {
    let (start, end) = value.strip_prefix("bytes=")?.split_once('-')?;
    if len == 0
        || !start.bytes().all(|b| b.is_ascii_digit())
        || !end.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    if start.is_empty() {
        let count = end.parse::<u64>().ok()?.min(len);
        return (count > 0).then_some((len - count, count));
    }
    let start = start.parse::<u64>().ok()?;
    let end = if end.is_empty() {
        len - 1
    } else {
        end.parse::<u64>().ok()?.min(len - 1)
    };
    if start >= len || end < start {
        return None;
    }
    Some((start, end - start + 1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn request(path: &str, range: Option<&str>) -> Request<Vec<u8>> {
        let mut builder = Request::builder().uri(format!("mosaic-asset://localhost/{path}"));
        if let Some(range) = range {
            builder = builder.header("Range", range);
        }
        builder.body(Vec::new()).unwrap()
    }

    #[test]
    fn switching_and_reopening_revoke_assets_and_previews() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        fs::write(a.path().join("image.svg"), "<svg>A</svg>").unwrap();
        fs::write(b.path().join("image.svg"), "<svg>B</svg>").unwrap();
        let state = AssetState::default();
        state.activate(&a.path().canonicalize().unwrap(), "1");
        let old = state.file_path("image.svg", "1").unwrap();
        let preview = state
            .preview_path("<h1>A</h1>", "page.html", &[], "default-src 'none'", "1")
            .unwrap();
        assert_eq!(state.respond(request(&old, None)).body(), b"<svg>A</svg>");
        assert_eq!(state.respond(request(&preview, None)).status(), 200);
        state.activate(&b.path().canonicalize().unwrap(), "2");
        assert_eq!(state.respond(request(&old, None)).status(), 403);
        assert_eq!(state.respond(request(&preview, None)).status(), 403);
        assert!(state.file_path("image.svg", "1").is_err());
        assert!(
            state
                .preview_path("stale", "page.html", &[], "default-src 'none'", "1")
                .is_err()
        );
        let new = state.file_path("image.svg", "2").unwrap();
        assert_eq!(state.respond(request(&new, None)).body(), b"<svg>B</svg>");
        state.activate(&b.path().canonicalize().unwrap(), "3");
        assert_eq!(state.respond(request(&new, None)).status(), 403);
        assert_ne!(new, state.file_path("image.svg", "3").unwrap());
    }

    #[test]
    fn exit_removes_the_preview_folder() {
        let dir = tempfile::tempdir().unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let preview = state
            .preview_path("<p>x</p>", "page.html", &[], "default-src 'none'", "1")
            .unwrap();
        let folder = state
            .0
            .read()
            .unwrap()
            .as_ref()
            .unwrap()
            .previews
            .path()
            .to_owned();
        assert!(folder.is_dir());
        state.clear();
        assert!(!folder.exists());
        assert_eq!(state.respond(request(&preview, None)).status(), 403);
    }

    #[test]
    fn ranges_head_encoding_and_content_headers() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("space # %.pdf"), b"%PDF-123456789").unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let path = state
            .file_path("space # %.pdf", "1")
            .unwrap()
            .replace(' ', "%20")
            .replace('#', "%23")
            .replace("%.pdf", "%25.pdf");
        let whole = state.respond(request(&path, None));
        assert_eq!(whole.status(), 200);
        assert_eq!(whole.headers()["Content-Type"], "application/pdf");
        assert_eq!(whole.headers()["Cache-Control"], "no-store");
        assert_eq!(whole.headers()["Referrer-Policy"], "no-referrer");
        let part = state.respond(request(&path, Some("bytes=5-8")));
        assert_eq!(part.status(), 206);
        assert_eq!(part.body(), b"1234");
        assert_eq!(part.headers()["Content-Range"], "bytes 5-8/14");
        assert_eq!(
            state.respond(request(&path, Some("bytes=-3"))).body(),
            b"789"
        );
        assert_eq!(
            state.respond(request(&path, Some("bytes=11-"))).body(),
            b"789"
        );
        for range in [
            "bytes=99-",
            "bytes=5-2",
            "bytes=0-1,3-4",
            "bytes=-0",
            "bytes=a-b",
        ] {
            let out = state.respond(request(&path, Some(range)));
            assert_eq!(out.status(), 416, "{range}");
            assert_eq!(out.headers()["Content-Range"], "bytes */14");
        }
        let mut head = request(&path, None);
        *head.method_mut() = tauri::http::Method::HEAD;
        let out = state.respond(head);
        assert!(out.body().is_empty());
        assert_eq!(out.headers()["Content-Length"], "14");
        let mut post = request(&path, None);
        *post.method_mut() = tauri::http::Method::POST;
        assert_eq!(state.respond(post).status(), 405);
    }

    #[test]
    fn raw_document_navigation_cannot_discard_preview_permissions() {
        let dir = tempfile::tempdir().unwrap();
        let html = "<script>fetch('https://unapproved.example/')</script>";
        fs::write(dir.path().join("page.html"), html).unwrap();
        fs::write(
            dir.path().join("image.svg"),
            "<svg><script>fetch('https://unapproved.example/')</script></svg>",
        )
        .unwrap();
        // The policy is independent of MIME/extension, including a misnamed document.
        fs::write(dir.path().join("disguised.txt"), html).unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        for name in ["page.html", "image.svg", "disguised.txt"] {
            let path = state.file_path(name, "1").unwrap();
            for range in [None, Some("bytes=0-9")] {
                let response = state.respond(request(&path, range));
                let csp = response.headers()["Content-Security-Policy"]
                    .to_str()
                    .unwrap();
                assert!(csp.contains("script-src 'none'"));
                assert!(csp.contains("connect-src 'none'"));
                assert!(csp.ends_with("sandbox"));
                assert!(!csp.contains("https:"));
            }
        }
        let csp = "script-src data:; connect-src https://approved.example";
        let preview = state
            .preview_path("<p>preview</p>", "page.html", &[], csp, "1")
            .unwrap();
        let response = state.respond(request(&preview, None));
        assert_eq!(response.headers()["Content-Security-Policy"], csp);
        assert_eq!(response.body(), b"<p>preview</p>");
        assert!(
            state
                .preview_path("<p>x</p>", "page.html", &[], "a\r\nSet-Cookie: x", "1")
                .is_err()
        );
    }

    /// A WAV file of `samples` silent 8-bit mono samples at 8 kHz.
    fn wav(samples: u32) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + samples).to_le_bytes());
        out.extend_from_slice(b"WAVEfmt ");
        for field in [16u32, 1 | (1 << 16), 8000, 8000, 1 | (8 << 16)] {
            out.extend_from_slice(&field.to_le_bytes());
        }
        out.extend_from_slice(b"data");
        out.extend_from_slice(&samples.to_le_bytes());
        out.resize(out.len() + samples as usize, 128);
        out
    }

    #[test]
    fn media_is_served_in_ranges_with_the_type_webkit_plays() {
        let dir = tempfile::tempdir().unwrap();
        let state = AssetState::default();
        // Every type Mosaic plays, whatever the bytes say (these say nothing).
        for (ext, ..) in mosaic_core::kind::MEDIA {
            fs::write(dir.path().join(format!("clip.{ext}")), b"\0\0\0\0").unwrap();
        }
        fs::write(dir.path().join("voice memo.wav"), wav(3 * 1024 * 1024)).unwrap();
        let len = 44 + 3 * 1024 * 1024;
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        for (ext, _, mime) in mosaic_core::kind::MEDIA {
            let path = state.file_path(&format!("clip.{ext}"), "1").unwrap();
            let out = state.respond(request(&path, Some("bytes=0-1")));
            assert_eq!(out.status(), 206, "{ext}");
            assert_eq!(out.headers()["Content-Type"], *mime, "{ext}");
        }
        let path = state
            .file_path("voice memo.wav", "1")
            .unwrap()
            .replace(' ', "%20");
        // WebKit's first request: two bytes, to learn the length and that ranges work.
        let probe = state.respond(request(&path, Some("bytes=0-1")));
        assert_eq!(probe.status(), 206);
        assert_eq!(probe.body(), b"RI");
        assert_eq!(probe.headers()["Accept-Ranges"], "bytes");
        assert_eq!(probe.headers()["Content-Length"], "2");
        assert_eq!(probe.headers()["Content-Range"], format!("bytes 0-1/{len}"));
        // An open-ended range gets at most 1 MiB, and says so: the player asks for the rest.
        let open = state.respond(request(&path, Some("bytes=44-")));
        assert_eq!(open.status(), 206);
        assert_eq!(open.body().len(), 1024 * 1024);
        assert_eq!(
            open.headers()["Content-Range"],
            format!("bytes 44-{}/{len}", 44 + 1024 * 1024 - 1)
        );
        // The end of the file (a suffix range), as a player seeking to the end reads it.
        let tail = state.respond(request(&path, Some("bytes=-10")));
        assert_eq!(tail.status(), 206);
        assert_eq!(tail.body(), &[128; 10]);
        assert_eq!(
            tail.headers()["Content-Range"],
            format!("bytes {}-{}/{len}", len - 10, len - 1)
        );
        let past = state.respond(request(&path, Some(&format!("bytes={len}-"))));
        assert_eq!(past.status(), 416);
        assert_eq!(past.headers()["Content-Range"], format!("bytes */{len}"));
        // No range: the whole (small enough) file, still saying ranges work.
        let whole = state.respond(request(&path, None));
        assert_eq!(whole.status(), 200);
        assert_eq!(whole.body().len(), len);
        assert_eq!(whole.headers()["Content-Type"], "audio/wav");
    }

    #[test]
    fn the_window_plays_media_from_the_asset_protocol_only() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let csp = conf["app"]["security"]["csp"].as_str().unwrap();
        let media: Vec<&str> = csp
            .split(';')
            .map(str::trim)
            .filter_map(|d| d.strip_prefix("media-src "))
            .collect();
        // Vault files through the revocable protocol; no remote origin, no blob: or data: media.
        assert_eq!(media, ["mosaic-asset: http://mosaic-asset.localhost"]);
    }

    #[test]
    fn media_outside_what_images_may_read_is_not_served() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.mp4"), b"x").unwrap();
        fs::create_dir(dir.path().join(".hidden")).unwrap();
        fs::write(dir.path().join(".hidden/clip.mp4"), b"x").unwrap();
        fs::create_dir(dir.path().join("Page")).unwrap();
        fs::write(dir.path().join("elsewhere.mp3"), b"x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            outside.path().join("secret.mp4"),
            dir.path().join("linked.mp4"),
        )
        .unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        assert!(state.file_path(".hidden/clip.mp4", "1").is_err());
        assert!(state.file_path("linked.mp4", "1").is_err());
        let capability = state.file_path("elsewhere.mp3", "1").unwrap();
        let capability = capability.split('/').next().unwrap();
        for path in [
            "vault/.hidden/clip.mp4",
            "vault/linked.mp4",
            "vault/../secret.mp4",
        ] {
            let out = state.respond(request(&format!("{capability}/{path}"), Some("bytes=0-0")));
            assert_eq!(out.status(), 403, "{path}");
        }
        // An HTML preview's grant reads its own folder, not a clip elsewhere in the vault.
        let preview = state
            .preview_path(
                "<p>x</p>",
                "Page/index.html",
                &[],
                "default-src 'none'",
                "1",
            )
            .unwrap();
        let token = preview.split('/').next().unwrap();
        let out = state.respond(request(
            &format!("{token}/elsewhere.mp3"),
            Some("bytes=0-0"),
        ));
        assert_eq!(out.status(), 403);
    }

    #[test]
    fn empty_files_overflow_and_repeated_ranges_fail_safely() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("empty.pdf"), []).unwrap();
        fs::write(dir.path().join("data.pdf"), b"%PDF-1234").unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let empty = state.file_path("empty.pdf", "1").unwrap();
        let out = state.respond(request(&empty, None));
        assert_eq!(out.status(), 200);
        assert_eq!(out.headers()["Content-Length"], "0");
        assert_eq!(
            state.respond(request(&empty, Some("bytes=0-"))).status(),
            416
        );
        let path = state.file_path("data.pdf", "1").unwrap();
        for range in [
            "bytes=+0-1",
            "bytes=0-+1",
            "bytes=-+1",
            "bytes=-",
            "bytes=18446744073709551616-",
        ] {
            assert_eq!(
                state.respond(request(&path, Some(range))).status(),
                416,
                "{range}"
            );
        }
        let mut repeated = request(&path, Some("bytes=0-1"));
        repeated
            .headers_mut()
            .append("Range", "bytes=2-3".parse().unwrap());
        assert_eq!(state.respond(repeated).status(), 416);
    }

    #[test]
    fn activation_waits_for_authorized_reads_then_removes_old_previews() {
        use std::sync::{Arc, Barrier};
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "a").unwrap();
        let root = dir.path().canonicalize().unwrap();
        let state = Arc::new(AssetState::default());
        state.activate(&root, "1");
        let old = state
            .preview_path("<p>old</p>", "page.html", &[], "default-src 'none'", "1")
            .unwrap();
        let grant = state.0.read().unwrap();
        let preview_dir = grant.as_ref().unwrap().previews.path().to_owned();
        let barrier = Arc::new(Barrier::new(2));
        let worker = {
            let state = state.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                state.activate(&root, "2");
            })
        };
        barrier.wait();
        // A response already authorized under this grant may finish; replacement cannot
        // destroy its preview while that read guard remains held.
        assert_eq!(
            serve(grant.as_ref().unwrap(), &request(&old, None))
                .unwrap()
                .status(),
            200
        );
        assert!(preview_dir.exists());
        drop(grant);
        worker.join().unwrap();
        assert!(!preview_dir.exists());
        assert_eq!(state.respond(request(&old, None)).status(), 403);
    }

    #[test]
    fn traversal_private_paths_malformed_encoding_and_symlinks_are_refused() {
        use std::os::unix::fs::symlink;
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "private").unwrap();
        fs::write(dir.path().join("ok.txt"), "ok").unwrap();
        fs::create_dir(dir.path().join("nested")).unwrap();
        fs::write(dir.path().join("nested/a.css"), "body{}").unwrap();
        symlink(outside.path(), dir.path().join("escape")).unwrap();
        symlink(dir.path().join("ok.txt"), dir.path().join("internal.txt")).unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let prefix = state
            .file_path("ok.txt", "1")
            .unwrap()
            .trim_end_matches("ok.txt")
            .to_owned();
        for path in [
            "../secret.txt",
            "%2e%2e/secret.txt",
            "nested/%2e%2e/ok.txt",
            "escape/secret.txt",
            "internal.txt",
            ".mosaic/vault.json",
            "nested%5c..%5cok.txt",
            "%00",
            "nested//a.css",
        ] {
            assert_eq!(
                state
                    .respond(request(&format!("{prefix}{path}"), None))
                    .status(),
                403,
                "{path}"
            );
        }
        for path in ["%", "%0", "%GG", "%FF"] {
            assert_eq!(
                state
                    .respond(request(&format!("{prefix}{path}"), None))
                    .status(),
                400
            );
        }
        let nested = format!("{prefix}nested/a.css");
        assert_eq!(state.respond(request(&nested, None)).status(), 200);
        // Directory replacement after URL creation cannot escape the pinned root.
        fs::remove_file(dir.path().join("nested/a.css")).unwrap();
        fs::remove_dir(dir.path().join("nested")).unwrap();
        symlink(outside.path(), dir.path().join("nested")).unwrap();
        assert_eq!(state.respond(request(&nested, None)).status(), 403);
    }

    #[test]
    fn failed_activation_revokes_previous_grant() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("a.txt"), "a").unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let old = state.file_path("a.txt", "1").unwrap();
        state.activate(&dir.path().join("missing"), "2");
        assert_eq!(state.respond(request(&old, None)).status(), 403);
    }

    #[test]
    fn previews_read_only_their_folder_and_listed_resources() {
        let dir = tempfile::tempdir().unwrap();
        for (path, body) in [
            ("notes/secret.md", "secret"),
            ("report/index.html", "raw"),
            ("report/img/chart.png", "chart"),
            ("shared/style.css", "css"),
            ("shared/other.css", "other"),
            ("top.html", "raw top"),
            ("logo.png", "logo"),
        ] {
            let file = dir.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, body).unwrap();
        }
        let state = AssetState::default();
        state.activate(&dir.path().canonicalize().unwrap(), "1");
        let none = "default-src 'none'";
        let capability = state.file_path("logo.png", "1").unwrap();
        let capability = capability.split('/').next().unwrap();
        let resources = ["shared/style.css".to_owned(), "../escape".to_owned()];
        let url = state
            .preview_path("<p>doc</p>", "report/index.html", &resources, none, "1")
            .unwrap();
        let (token, page) = url.split_once('/').unwrap();
        assert_eq!(page, "report/index.html");
        // The page URL carries its own token, never the vault-wide capability.
        assert!(!url.contains(capability));
        let get =
            |token: &str, path: &str| state.respond(request(&format!("{token}/{path}"), None));
        // The page path serves the sanitized document, so `#anchor` links stay in the preview.
        assert_eq!(get(token, "report/index.html").body(), b"<p>doc</p>");
        let chart = get(token, "report/img/chart.png");
        assert_eq!(chart.body(), b"chart");
        assert!(
            chart.headers()["Content-Security-Policy"]
                .to_str()
                .unwrap()
                .ends_with("sandbox")
        );
        assert_eq!(get(token, "shared/style.css").body(), b"css");
        for path in [
            "shared/other.css",
            "notes/secret.md",
            "logo.png",
            "report/../notes/secret.md",
            "reportx/a.png",
            "report",
        ] {
            assert_eq!(get(token, path).status(), 403, "{path}");
        }
        // A page at the vault root reads only itself and what it references.
        let top = state
            .preview_path(
                "<p>top</p>",
                "top.html",
                &["logo.png".to_owned()],
                none,
                "1",
            )
            .unwrap();
        let (top_token, _) = top.split_once('/').unwrap();
        assert_eq!(get(top_token, "top.html").body(), b"<p>top</p>");
        assert_eq!(get(top_token, "logo.png").body(), b"logo");
        assert_eq!(get(top_token, "notes/secret.md").status(), 403);
        assert_eq!(get(top_token, "report/img/chart.png").status(), 403);
        assert!(
            state
                .preview_path("<p>x</p>", "../top.html", &[], none, "1")
                .is_err()
        );
        // Older grants are dropped once enough newer previews exist, and activation revokes all.
        for n in 0..MAX_PAGE_GRANTS {
            state
                .preview_path(&format!("<p>{n}</p>"), "top.html", &[], none, "1")
                .unwrap();
        }
        assert_eq!(get(token, "report/index.html").status(), 403);
        let fresh = state
            .preview_path("<p>doc</p>", "report/index.html", &[], none, "1")
            .unwrap();
        assert_eq!(state.respond(request(&fresh, None)).status(), 200);
        state.activate(&dir.path().canonicalize().unwrap(), "2");
        assert_eq!(state.respond(request(&fresh, None)).status(), 403);
    }

    #[test]
    fn vaults_under_folders_that_can_be_entered_but_not_listed_serve_assets() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let vault = dir.path().join("locked/vault");
        fs::create_dir_all(vault.join("img")).unwrap();
        fs::write(vault.join("img/a.png"), "png").unwrap();
        let root = vault.canonicalize().unwrap();
        // Search permission without read, like iCloud Drive's container without Full Disk Access.
        fs::set_permissions(dir.path().join("locked"), fs::Permissions::from_mode(0o311)).unwrap();
        fs::set_permissions(vault.join("img"), fs::Permissions::from_mode(0o311)).unwrap();
        let state = AssetState::default();
        state.activate(&root, "1");
        let url = state.file_path("img/a.png", "1");
        fs::set_permissions(vault.join("img"), fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(dir.path().join("locked"), fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(state.respond(request(&url.unwrap(), None)).body(), b"png");
    }

    #[test]
    fn a_failed_activation_says_why_assets_are_unavailable() {
        let dir = tempfile::tempdir().unwrap();
        let state = AssetState::default();
        state.activate(&dir.path().join("missing"), "1");
        let error = state.file_path("a.png", "1").unwrap_err().to_string();
        assert!(error.contains("couldn't open its folder"), "{error}");
        state.activate(&dir.path().canonicalize().unwrap(), "2");
        let stale = state.file_path("a.png", "1").unwrap_err().to_string();
        assert!(stale.contains("no longer active"), "{stale}");
    }

    #[test]
    fn large_bodies_are_bounded_and_read_outside_the_grant() {
        let dir = tempfile::tempdir().unwrap();
        let big = fs::File::create(dir.path().join("big.pdf")).unwrap();
        big.set_len(MAX_UNRANGED_BYTES + 1).unwrap();
        fs::write(dir.path().join("mid.pdf"), vec![7u8; 3 * 1024 * 1024]).unwrap();
        let root = dir.path().canonicalize().unwrap();
        let state = AssetState::default();
        state.activate(&root, "1");
        let big = state.file_path("big.pdf", "1").unwrap();
        assert_eq!(state.respond(request(&big, None)).status(), 413);
        let mut head = request(&big, None);
        *head.method_mut() = tauri::http::Method::HEAD;
        assert_eq!(state.respond(head).status(), 200);
        let part = state.respond(request(&big, Some("bytes=0-")));
        assert_eq!(part.status(), 206);
        assert_eq!(part.body().len() as u64, MAX_RANGE_BYTES);
        assert_eq!(
            part.headers()["Content-Range"],
            format!("bytes 0-{}/{}", MAX_RANGE_BYTES - 1, MAX_UNRANGED_BYTES + 1).as_str()
        );
        let mid = state.file_path("mid.pdf", "1").unwrap();
        assert_eq!(
            state.respond(request(&mid, None)).body().len(),
            3 * 1024 * 1024
        );
        // A request authorized before activation finishes its read afterwards, and activation
        // does not wait for it.
        let prepared = {
            let guard = state.0.read().unwrap();
            prepare(guard.as_ref().unwrap(), &request(&mid, Some("bytes=0-3"))).unwrap()
        };
        state.activate(&root, "2");
        assert_eq!(state.respond(request(&mid, None)).status(), 403);
        assert_eq!(prepared.finish().unwrap().body(), &[7u8; 4]);
    }
}
