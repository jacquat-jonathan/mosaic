# Asset access lifetime

Mosaic serves local viewer resources through `mosaic-asset`, not Tauri's growing
filesystem allowlist. Each activation creates a random capability independent of
its public vault identity/generation. Native URL requests include the expected
generation; every protocol read checks the current capability. Switching vaults,
including reopening the same vault, replaces the capability and deletes that
activation's temporary HTML preview directory. Old URLs then return 403.

Allowed consumers are Markdown/canvas images, image and PDF viewers, the media viewer and
audio/video embedded in notes, and HTML previews.
The capability belongs to the activation, not to a window: a note in a window of its own
(`src-tauri/src/note_windows.rs`) asks for its URLs through the same commands and gets the
same grant as the main window, no wider. Its Tauri capability (`capabilities/note.toml`)
adds no filesystem or asset permission. When the vault is reconnected, a note window
builds its viewer again for the new activation, as the main window does.
URLs retain directory separators so relative resources resolve within the grant.
The main app and sandboxed previews have separate origins.

An HTML preview never receives the activation capability. Each preview build gets its own
random page token (the 32 most recent stay valid until the next activation). Its URL is
`<token>/<page path>`, which serves the sanitized document with its CSP as a response header,
so relative URLs and `#anchor` links resolve beside the page without a `<base>`. Under that
token the preview reads only files in the page's folder (and its subfolders) plus the local
files the page's own markup references (images, media, scripts and stylesheets, which the
sanitizer lists). A page at the vault root reads only the files it references. A script in
an allowed page can still read those files and, if an internet origin is approved, send
them there; the internet prompt says so. Previews share one asset origin, so a script can
read the token of another open preview in the same window; the HTML preview is the only
frame on that origin. HTML sandbox and CSP
remain in force; permission for external network resources remains separate.
Raw vault resources carry a restrictive document CSP and sandbox response header.
If a script-enabled preview navigates to raw HTML or SVG, it cannot shed the
preview policy to gain script or network access. Raw document navigation is inert;
interactive HTML is rendered only through the sanitized preview path, whose CSP
contains the separately approved permissions. Resource reads (CSS, images, PDF,
fonts and scripts) remain governed by the embedding preview's policy.

Capabilities stay in transient viewer URLs; they are never saved in app settings or logs.
URLs do not expose the absolute vault root.

Every successful and failed response is `no-store`, suppresses referrers, and
uses `nosniff`. GET and HEAD are supported; single byte ranges support PDF.js and
media. Invalid, unsatisfiable and multipart ranges return 416. A range response carries
at most 1 MiB (clients request the rest); a request without a range for a file over
256 MiB returns 413.

Audio and video (`mp3, m4a, aac, wav, aif/aiff, flac, ogg/oga, opus` and `mp4, m4v, mov,
webm`, the table `mosaic_core::kind::MEDIA`) are streamed the same way, never read into
memory or turned into blob/data URLs: WebKit's player asks for byte ranges (first
`bytes=0-1`, then open-ended and suffix ranges), each answered with 206, `Content-Range`,
`Accept-Ranges: bytes` and at most 1 MiB. Their `Content-Type` comes from that table
(`audio/mp4` for `.m4a`, `video/quicktime` for `.mov`…), not from sniffing, because WebKit
refuses media whose type it doesn't recognise. Opening a media file reads only its
metadata in core (`Vault::read` gives a size-and-time fingerprint as its hash), so a
multi-gigabyte video opens at once. The main window's CSP has
`media-src mosaic-asset: http://mosaic-asset.localhost` and nothing else: no remote origin,
no `blob:` or `data:`. A remote clip in a note (`![](https://…/clip.mp4)`) is not loaded,
like a remote image. The scope rules below are the same for media as for images: hidden
paths, symbolic links and files outside the vault are refused, and an HTML preview's page
token reads only its own folder and the files it references. Agents get no media bytes:
`read_file` returns no content for audio and video, as for any binary file. Capability checking and opening the file hold a shared guard:
activation waits for those to finish, then revokes the old grant. The body is read
from the already-open file after the guard is released, so a stalled read never
blocks opening a vault; such a request finishes even if the grant is revoked meanwhile.
Bytes already rendered or copied into memory cannot be recalled; revocation prevents
subsequent requests.

On macOS, the vault root and each requested component are opened relative to
pinned directory descriptors with `O_NOFOLLOW`. Directories (the root's ancestors, the
root and folders inside it) are opened search-only (`O_SEARCH`), so a vault under a folder
that can be entered but not listed, such as iCloud Drive's container without Full Disk
Access, still serves its files. If activation fails anyway, viewers say that Mosaic
couldn't open the vault's folder. This avoids canonicalize/open
symlink races. Traversal, empty components, backslashes, NULs, hidden components,
malformed encoding, non-regular files and all symbolic links are rejected. This
intentionally also rejects in-vault symlink assets; ordinary note operations keep
their existing symlink policy. A missing or unopenable root at activation fails closed. An already-open root remains pinned to
the original directory if it is renamed; it never follows a replacement directory
or symlink at the former path. Other platforms
fail closed until equivalent handle-relative implementations are supplied.

A revocable protocol was chosen over webview recreation because recreation would
also replace editor state, subscriptions and dirty buffers, while still requiring
careful prevention of cached old loads. The protocol keeps the established UI
lifecycle and isolates authorization in one module (`assets.rs`). The built-in
asset protocol is disabled and has no allow grants. Preview files are content
addressed in a private temporary directory, never in the vault or persistent
cache. Replacement and normal exit (Tauri's `RunEvent::Exit`, since the process
ends without dropping managed state) remove the owned directory; a crash may leave
one behind, and the next launch removes `mosaic-preview-*` folders untouched for a day.

Tests cover A-to-B and same-root revocation, stale URL issuance, preview revocation and page-token scope,
PDF ranges/headers, media types and the ranges a media player asks for, media outside the scope, encoded filenames, traversal and symlink replacement, and HTML
CSP/network permission behavior. Packaged WKWebView image/PDF/HTML resource reads
remain part of native smoke verification (architecture improvement 09); the smoke journey also
loads a generated WAV in the media viewer until WebKit's player reports its duration.
