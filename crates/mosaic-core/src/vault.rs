//! File-level access to a vault folder. Every path crossing this boundary is vault-relative,
//! `/`-separated and validated; nothing outside the root (or inside hidden folders such as
//! `.obsidian/`) can be read or written. The one exception is the app's view-only listing and
//! reading of hidden files when the person turns on "Show hidden files and folders"
//! (`list_shown`, `read_shown`); agents, the CLI and the index never see hidden paths.

use crate::error::{Error, Result};
use crate::kind::FileKind;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::UNIX_EPOCH;

#[derive(Debug)]
pub struct Vault {
    root: PathBuf,
    /// Refuse malformed canvases, drawings, charts and JSON (see `validate`). Off for the app.
    validate: AtomicBool,
    /// How long a write waits for another Mosaic process's write to this vault (`write_lock`).
    lock_wait: std::time::Duration,
}

impl Clone for Vault {
    fn clone(&self) -> Self {
        Self {
            root: self.root.clone(),
            validate: AtomicBool::new(self.validate.load(Ordering::Relaxed)),
            lock_wait: self.lock_wait,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Entry {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub kind: Option<FileKind>,
    pub size: u64,
    /// Milliseconds since the Unix epoch.
    pub mtime: u64,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct FileContent {
    pub path: String,
    pub kind: FileKind,
    pub size: u64,
    pub mtime: u64,
    pub hash: String,
    /// `None` for binary kinds (images, PDF, unknown).
    pub content: Option<String>,
    /// For an agent in a folder under review: the pending proposal this content comes from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Written {
    pub path: String,
    pub hash: String,
    /// Set when the change wasn't made but proposed: the id of the proposal waiting for the
    /// person's review (see `crate::review`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<i64>,
}

/// How many times `append` rebuilds on a file another program changed under it.
const APPEND_TRIES: usize = 3;
/// How long a write waits for another Mosaic process's write to the same vault.
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// The vault's write lock while held (`None` where locking isn't available); released on drop.
struct WriteLock(#[allow(dead_code)] Option<fs::File>);

/// `text` with exactly one occurrence of `find` replaced (the rule `patch` enforces).
pub(crate) fn replace_once(norm: &str, text: &str, find: &str, replace: &str) -> Result<String> {
    if find.is_empty() {
        return Err(Error::Invalid("find text is empty".into()));
    }
    match text.matches(find).count() {
        1 => Ok(text.replacen(find, replace, 1)),
        0 => Err(Error::Invalid(format!(
            "text to replace not found in {norm}"
        ))),
        n => Err(Error::Invalid(format!(
            "text to replace occurs {n} times in {norm}; include more context so it is unique"
        ))),
    }
}

pub fn hash_bytes(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Validates a vault-relative path and returns it in canonical `a/b/c.md` form ("" is the root).
///
/// Only `/` separates segments, except on Windows where `\` does too. Elsewhere a backslash is an
/// ordinary file-name character, so `a\b.md` is one file in the vault root and `..\x` is not a
/// traversal (a single, harmless segment).
pub fn normalize(rel: &str) -> Result<String> {
    normalize_with(rel, false)
}

/// `normalize` for a path the app shows when "Show hidden files and folders" is on: hidden
/// segments such as `.claude` are allowed, except the ones that are never shown (see `is_internal`).
/// Only the app's read-only listing and viewing use it; every other operation keeps `normalize`.
pub fn normalize_shown(rel: &str) -> Result<String> {
    normalize_with(rel, true)
}

/// Whether a vault-relative path has a hidden (dot-prefixed) segment.
pub fn is_hidden_path(rel: &str) -> bool {
    rel.split('/').any(is_hidden)
}

fn normalize_with(rel: &str, allow_hidden: bool) -> Result<String> {
    // Not trimmed: ` Inbox` is a real folder name (a common way to sort a folder first), and
    // trimming it would address `Inbox` instead. New names are checked by `check_new_names`.
    let rel = if cfg!(windows) {
        rel.replace('\\', "/")
    } else {
        rel.to_string()
    };
    if rel.starts_with('/') {
        return Err(Error::InvalidPath(format!(
            "{rel} (must be relative to the vault)"
        )));
    }
    let mut parts = Vec::new();
    for part in rel.split('/') {
        match part {
            "" | "." => {}
            ".." => return Err(Error::InvalidPath(format!("{rel} (.. is not allowed)"))),
            p if is_hidden(p) && (!allow_hidden || is_internal(p)) => {
                return Err(Error::InvalidPath(format!(
                    "{rel} (hidden paths are not part of the vault)"
                )));
            }
            p => parts.push(p),
        }
    }
    Ok(parts.join("/"))
}

fn mtime_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.')
}

/// Hidden names that stay hidden even when the app shows hidden files: Git's repository and
/// Mosaic's own data (`.mosaic/` with the planner database and vault id, `.mosaic-*` temp files
/// and markers) are not user content and are easily damaged; `.DS_Store` and iCloud placeholders
/// (`.name.icloud`) are system clutter.
pub fn is_internal(name: &str) -> bool {
    name == ".git"
        || name == ".mosaic"
        || name.starts_with(".mosaic-")
        || name == ".DS_Store"
        || (is_hidden(name) && name.ends_with(".icloud"))
}

impl Vault {
    /// Creates `<parent>/<name>` as a new, empty vault folder and opens it. The folder must not exist.
    pub fn create_new(parent: impl AsRef<Path>, name: &str) -> Result<Self> {
        let name = name.trim();
        if name.is_empty() || name.contains('/') || name.starts_with('.') {
            return Err(Error::InvalidPath(format!("invalid vault name: {name:?}")));
        }
        let parent = parent.as_ref();
        if !parent.is_dir() {
            return Err(Error::NotFound(parent.display().to_string()));
        }
        let root = parent.join(name);
        fs::create_dir(&root).map_err(|e| Error::io(root.display().to_string(), e))?;
        Self::open(root)
    }

    pub fn open(root: impl AsRef<Path>) -> Result<Self> {
        let shown = root.as_ref().display().to_string();
        let root = fs::canonicalize(root.as_ref()).map_err(|e| Error::io(&shown, e))?;
        if !root.is_dir() {
            return Err(Error::InvalidPath(format!("{shown} is not a folder")));
        }
        Ok(Vault {
            root,
            validate: AtomicBool::new(false),
            lock_wait: LOCK_WAIT,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Absolute path for a vault-relative one, refusing anything that escapes the root
    /// (including through symlinks).
    pub fn resolve(&self, rel: &str) -> Result<PathBuf> {
        self.resolve_norm(&normalize(rel)?)
    }

    /// `resolve` for a path already normalized (by `normalize` or `normalize_shown`).
    fn resolve_norm(&self, norm: &str) -> Result<PathBuf> {
        let abs = self.root.join(norm);
        // Canonicalize the deepest existing ancestor: catches symlinks pointing outside.
        let mut probe = abs.as_path();
        loop {
            if let Ok(real) = fs::canonicalize(probe) {
                if !real.starts_with(&self.root) {
                    return Err(Error::InvalidPath(format!(
                        "{norm} (resolves outside the vault)"
                    )));
                }
                break;
            }
            match probe.parent() {
                Some(p) => probe = p,
                None => break,
            }
        }
        Ok(abs)
    }

    /// The path as it is spelled on disk ("" for the root): on a case-insensitive volume
    /// `private/x.md` opens `Private/x.md`, and APFS treats NFC and NFD names as one. The deepest
    /// existing ancestor is canonicalized and the missing tail (a new file) appended as given.
    pub fn canonical_rel(&self, rel: &str) -> Result<String> {
        let norm = normalize(rel)?;
        let abs = self.resolve(&norm)?;
        let mut existing = abs.as_path();
        let mut tail = Vec::new();
        let real = loop {
            if let Ok(real) = fs::canonicalize(existing) {
                break real;
            }
            match (existing.parent(), existing.file_name()) {
                (Some(parent), Some(name)) => {
                    tail.push(name.to_os_string());
                    existing = parent;
                }
                _ => return Ok(norm),
            }
        };
        let joined = tail.iter().rev().fold(real, |p, part| p.join(part));
        self.relative(&joined)
            .ok_or_else(|| Error::InvalidPath(format!("{norm} (resolves outside the vault)")))
    }

    /// The path as the vault lists it: each existing segment spelled as its folder holds it, the
    /// missing tail (a new file) as given. Unlike `canonical_rel`, symlinks are not followed, so
    /// the result is the spelling `list` returns. On a case-insensitive volume `notes/plan.md`
    /// gives `Notes/Plan.md`, and the NFC spelling of an NFD `Café.md` gives the NFD one. Index
    /// rows, history and journals are keyed by this spelling.
    pub fn spelled(&self, rel: &str) -> Result<String> {
        let norm = normalize(rel)?;
        self.resolve_norm(&norm)?;
        let mut dir = self.root.clone();
        let mut out: Vec<String> = Vec::new();
        let mut parts = norm.split('/').filter(|s| !s.is_empty());
        while let Some(part) = parts.next() {
            let Some(name) = listed_name(&dir, part) else {
                out.push(part.to_string());
                out.extend(parts.map(str::to_string));
                break;
            };
            dir.push(&name);
            out.push(name);
        }
        Ok(out.join("/"))
    }

    /// `spelled` for the destination of a rename: its folder as the vault lists it, its last
    /// segment as typed. On macOS `Plan.md` already opens `plan.md`, so respelling the whole path
    /// would turn the case-only rename `plan.md` → `Plan.md` into a rename onto itself.
    pub fn spelled_destination(&self, rel: &str) -> Result<String> {
        let norm = normalize(rel)?;
        Ok(match norm.rsplit_once('/') {
            Some((dir, name)) => format!("{}/{name}", self.spelled(dir)?),
            None => norm,
        })
    }

    /// Vault-relative form of an absolute path inside the root, if it is part of the vault.
    pub fn relative(&self, abs: &Path) -> Option<String> {
        self.relative_with(abs, false)
    }

    /// `relative` that also accepts hidden paths the app can show (`normalize_shown`'s rule).
    pub fn relative_shown(&self, abs: &Path) -> Option<String> {
        self.relative_with(abs, true)
    }

    fn relative_with(&self, abs: &Path, allow_hidden: bool) -> Option<String> {
        let rel = abs.strip_prefix(&self.root).ok()?;
        let mut parts = Vec::new();
        for c in rel.components() {
            match c {
                Component::Normal(s) => {
                    let s = s.to_str()?;
                    if is_hidden(s) && (!allow_hidden || is_internal(s)) {
                        return None;
                    }
                    parts.push(s);
                }
                _ => return None,
            }
        }
        Some(parts.join("/"))
    }

    fn entry(&self, rel: String, abs: &Path) -> Result<Option<Entry>> {
        // A disappeared entry is harmless during a walk, but an unreadable entry is not a
        // deletion. In particular, index reconciliation must not erase its previous rows.
        let meta = match fs::metadata(abs) {
            Ok(meta) => meta,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(Error::io(&rel, error)),
        };
        if fs::symlink_metadata(abs)
            .map_err(|e| Error::io(&rel, e))?
            .file_type()
            .is_symlink()
        {
            let real = fs::canonicalize(abs).map_err(|e| Error::io(&rel, e))?;
            if !real.starts_with(&self.root) {
                return Ok(None);
            }
        }
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
        Ok(Some(Entry {
            kind: (!meta.is_dir()).then(|| FileKind::of(abs)),
            is_dir: meta.is_dir(),
            size: if meta.is_dir() { 0 } else { meta.len() },
            mtime: mtime_ms(&meta),
            name,
            path: rel,
        }))
    }

    /// Refuses a path whose new segments (those not on disk yet) start or end with whitespace:
    /// typed names easily carry a stray space, and such a name is hard to tell from its twin.
    /// Existing names are left alone, so a folder named ` Inbox` keeps working.
    fn check_new_names(&self, norm: &str) -> Result<()> {
        let mut abs = self.root.clone();
        let mut new = false;
        for part in norm.split('/').filter(|s| !s.is_empty()) {
            abs.push(part);
            new = new || fs::symlink_metadata(&abs).is_err();
            if new && part.trim() != part {
                return Err(Error::InvalidPath(format!(
                    "{norm:?} (a name can't start or end with a space)"
                )));
            }
        }
        Ok(())
    }

    /// Lists a folder: folders first, then files, each sorted case-insensitively. Entries inside
    /// it that can't be read are left out (see `list_checked`); only an unreadable `dir` fails.
    pub fn list(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        self.list_checked(dir, recursive)
            .map(|(entries, _)| entries)
    }

    /// `list`, also returning the paths it had to leave out: a folder that can't be read (no
    /// permission, a protected location) or an entry whose metadata can't be (a looping link).
    /// One such entry never hides the rest of the vault. Folders reached through a symlink are
    /// listed but not walked: their files are listed where they really are, and a link to an
    /// ancestor would otherwise repeat the vault.
    pub fn list_checked(&self, dir: &str, recursive: bool) -> Result<(Vec<Entry>, Vec<String>)> {
        let norm = normalize(dir)?;
        let abs = self.resolve(&norm)?;
        let mut out = Vec::new();
        let mut skipped = Vec::new();
        self.list_into(&norm, &abs, recursive, false, &mut out, &mut skipped, 0)?;
        Ok((out, skipped))
    }

    /// `list` for the app's "Show hidden files and folders": also returns hidden entries (except
    /// `is_internal` ones), but never walks inside a hidden folder. Listing a hidden folder returns
    /// its direct children only, so a large `.venv/` or `.next/` costs one entry until it's opened.
    pub fn list_shown(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        let norm = normalize_shown(dir)?;
        let abs = self.resolve_norm(&norm)?;
        let recursive = recursive && !is_hidden_path(&norm);
        let mut out = Vec::new();
        self.list_into(&norm, &abs, recursive, true, &mut out, &mut Vec::new(), 0)?;
        Ok(out)
    }

    /// Whether the whole listing (`list("", true)`, or `list_shown("", true)` with `hidden`) walks
    /// into `dir`. It names without walking a folder reached through a symlink and a hidden one.
    /// The app patches the tree it holds with listings of single folders (`FileService::list_tree`):
    /// those must give what the whole listing would have.
    pub fn walks_into(&self, dir: &str, hidden: bool) -> Result<bool> {
        let norm = normalize_with(dir, hidden)?;
        Ok(!is_hidden_path(&norm) && !self.through_link(&norm))
    }

    /// Whether `norm` or a folder above it is a symlink.
    fn through_link(&self, norm: &str) -> bool {
        let mut at = self.root.clone();
        norm.split('/').filter(|part| !part.is_empty()).any(|part| {
            at.push(part);
            fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink())
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn list_into(
        &self,
        rel: &str,
        abs: &Path,
        recursive: bool,
        hidden: bool,
        out: &mut Vec<Entry>,
        skipped: &mut Vec<String>,
        depth: usize,
    ) -> Result<()> {
        let rd = match fs::read_dir(abs) {
            Ok(rd) => rd,
            // The folder asked for must be readable; one found during the walk is skipped.
            Err(e) if depth == 0 => return Err(Error::io(rel, e)),
            Err(_) => {
                skipped.push(rel.to_string());
                return Ok(());
            }
        };
        let mut entries = Vec::new();
        let mut linked = std::collections::HashSet::new();
        for child in rd {
            let Ok(child) = child else {
                skipped.push(rel.to_string());
                continue;
            };
            let Ok(name) = child.file_name().into_string() else {
                continue;
            };
            if is_hidden(&name) && (!hidden || is_internal(&name)) {
                continue;
            }
            let child_rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            if child.file_type().is_ok_and(|t| t.is_symlink()) {
                linked.insert(child_rel.clone());
            }
            // A hidden entry that can't be read (a dangling or looping link) is skipped silently:
            // showing hidden files must never make the ordinary listing fail.
            let shown_hidden = hidden && is_hidden_path(&child_rel);
            match self.entry(child_rel.clone(), &child.path()) {
                Ok(Some(entry)) => entries.push(entry),
                Ok(None) => {}
                Err(_) if shown_hidden => {}
                Err(_) => skipped.push(child_rel),
            }
        }
        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        for e in entries {
            let recurse = recursive
                && e.is_dir
                && depth < 64
                && !is_hidden(&e.name)
                && !linked.contains(&e.path);
            let child_rel = e.path.clone();
            out.push(e);
            if recurse {
                let child_abs = self.root.join(&child_rel);
                self.list_into(
                    &child_rel,
                    &child_abs,
                    true,
                    hidden,
                    out,
                    skipped,
                    depth + 1,
                )?;
            }
        }
        Ok(())
    }

    pub fn stat(&self, rel: &str) -> Result<Entry> {
        let norm = normalize(rel)?;
        let abs = self.resolve(&norm)?;
        self.entry(norm.clone(), &abs)?.ok_or(Error::NotFound(norm))
    }

    pub fn exists(&self, rel: &str) -> bool {
        self.resolve(rel).map(|p| p.exists()).unwrap_or(false)
    }

    pub fn read_bytes(&self, rel: &str) -> Result<Vec<u8>> {
        let norm = normalize(rel)?;
        let abs = self.resolve(&norm)?;
        if abs.is_dir() {
            return Err(Error::Invalid(format!("{norm} is a folder")));
        }
        fs::read(&abs).map_err(|e| Error::io(norm, e))
    }

    pub fn read(&self, rel: &str) -> Result<FileContent> {
        let norm = normalize(rel)?;
        if FileKind::of(Path::new(&norm)).is_media() {
            let abs = self.resolve(&norm)?;
            return Self::media_content(norm, &abs);
        }
        let bytes = self.read_bytes(&norm)?;
        let abs = self.resolve(&norm)?;
        let kind = FileKind::of(&abs);
        Self::content_of(norm, &abs, kind, bytes)
    }

    /// An audio or video file, which can be gigabytes: never read. The app streams it through the
    /// asset protocol in ranges; its hash is a fingerprint of its size and modification time, which
    /// is what telling a changed file from an unchanged one needs. That fingerprint is only ever
    /// handed out by a read and compared with another read's: nothing takes it back (media is not
    /// written with an expected hash), and what does compare a media file with an earlier state of
    /// it (a proposal's base in review, a deletion brought back and deleted again) hashes its
    /// bytes on both sides (`hash_of`).
    fn media_content(norm: String, abs: &Path) -> Result<FileContent> {
        let meta = fs::metadata(abs).map_err(|e| Error::io(&norm, e))?;
        if meta.is_dir() {
            return Err(Error::Invalid(format!("{norm} is a folder")));
        }
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        Ok(FileContent {
            hash: hash_bytes(format!("media:{}:{modified}", meta.len()).as_bytes()),
            size: meta.len(),
            mtime: mtime_ms(&meta),
            kind: FileKind::of(abs),
            path: norm,
            content: None,
            review: None,
        })
    }

    /// Reads a file the app shows with "Show hidden files and folders" (`normalize_shown`'s rule),
    /// with the same symlink and text checks as `read`. Dotfiles without a known extension, such as
    /// `.gitignore` or `.npmrc`, read as plain text when they are UTF-8. There is deliberately no
    /// hidden-path write, rename or delete: hidden files are view-only in Mosaic.
    pub fn read_shown(&self, rel: &str) -> Result<FileContent> {
        let norm = normalize_shown(rel)?;
        let abs = self.resolve_norm(&norm)?;
        if abs.is_dir() {
            return Err(Error::Invalid(format!("{norm} is a folder")));
        }
        if FileKind::of(&abs).is_media() {
            return Self::media_content(norm, &abs);
        }
        let bytes = fs::read(&abs).map_err(|e| Error::io(&norm, e))?;
        let kind = match FileKind::of(&abs) {
            FileKind::Other if !bytes.contains(&0) && std::str::from_utf8(&bytes).is_ok() => {
                FileKind::Text
            }
            kind => kind,
        };
        Self::content_of(norm, &abs, kind, bytes)
    }

    fn content_of(norm: String, abs: &Path, kind: FileKind, bytes: Vec<u8>) -> Result<FileContent> {
        let meta = fs::metadata(abs).map_err(|e| Error::io(&norm, e))?;
        let hash = hash_bytes(&bytes);
        let content = if kind.is_text() {
            Some(String::from_utf8(bytes).map_err(|_| Error::NotText(norm.clone()))?)
        } else {
            None
        };
        Ok(FileContent {
            hash,
            size: meta.len(),
            mtime: mtime_ms(&meta),
            path: norm,
            kind,
            content,
            review: None,
        })
    }

    /// Current content hash, or `None` when the file doesn't exist.
    pub fn hash_of(&self, rel: &str) -> Result<Option<String>> {
        match self.read_bytes(rel) {
            Ok(b) => Ok(Some(hash_bytes(&b))),
            Err(Error::NotFound(_)) => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Sets how long writes wait for another process's write (tests use short, explicit limits).
    #[cfg(test)]
    pub(crate) fn with_lock_wait(mut self, wait: std::time::Duration) -> Self {
        self.lock_wait = wait;
        self
    }

    /// Turns on checking of structured files on write (for the CLI and MCP server).
    pub fn set_validate(&self, on: bool) {
        self.validate.store(on, Ordering::Relaxed);
    }

    fn check_content(&self, norm: &str, content: &str) -> Result<()> {
        if self.validate.load(Ordering::Relaxed) {
            crate::validate::check(norm, content)
        } else {
            Ok(())
        }
    }

    /// `check_content` for raw bytes arriving at `norm` (a copy, an import, a rename that changes
    /// the kind): only structured kinds are checked, and those must be UTF-8 text.
    fn check_bytes(&self, norm: &str, bytes: &[u8]) -> Result<()> {
        if !self.validate.load(Ordering::Relaxed) || !Self::is_structured(norm) {
            return Ok(());
        }
        let text = std::str::from_utf8(bytes)
            .map_err(|_| Error::Invalid(format!("{norm} wasn't written: it isn't UTF-8 text")))?;
        self.check_content(norm, text)
    }

    /// Kinds `validate::check` looks into (a `.vl.json` is checked more strictly than other JSON).
    fn is_structured(norm: &str) -> bool {
        matches!(
            FileKind::of(Path::new(norm)),
            FileKind::Canvas | FileKind::Excalidraw | FileKind::Json
        )
    }

    fn require_text_kind(norm: &str) -> Result<()> {
        if FileKind::of(Path::new(norm)).is_text() {
            Ok(())
        } else {
            Err(Error::NotText(norm.to_string()))
        }
    }

    /// Writes via a temp file in the same folder plus rename, so readers never see a half-written file.
    /// The replaced file's extended attributes (Finder tags and comments), creation date, owner and
    /// permissions carry over; a new file gets the umask's default permissions. A symlinked file is
    /// written through to its target (which `resolve` keeps inside the vault). A hard link is still
    /// replaced by a separate file.
    fn atomic_write(&self, norm: &str, abs: &Path, bytes: &[u8], no_clobber: bool) -> Result<()> {
        let is_link = fs::symlink_metadata(abs).is_ok_and(|m| m.file_type().is_symlink());
        let target = match is_link.then(|| fs::canonicalize(abs)) {
            Some(Ok(real)) if real.starts_with(&self.root) => real,
            Some(Ok(_)) => {
                return Err(Error::InvalidPath(format!(
                    "{norm} (resolves outside the vault)"
                )));
            }
            _ => abs.to_path_buf(),
        };
        let dir = target
            .parent()
            .ok_or_else(|| Error::InvalidPath(norm.to_string()))?;
        fs::create_dir_all(dir).map_err(|e| folder_error(norm, e))?;
        let mut builder = tempfile::Builder::new();
        builder.prefix(".mosaic-").suffix(".tmp");
        #[cfg(unix)]
        {
            // Created with 0666 so the umask applies, as for any new file (tempfile's default is 0600).
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o666));
        }
        let mut tmp = builder.tempfile_in(dir).map_err(|e| raw_io(norm, e))?;
        tmp.write_all(bytes).map_err(|e| raw_io(norm, e))?;
        if let Ok(meta) = fs::metadata(&target) {
            keep_metadata(&target, &meta, tmp.as_file());
        }
        tmp.as_file().sync_all().map_err(|e| raw_io(norm, e))?;
        let res = if no_clobber {
            tmp.persist_noclobber(&target).map(|_| ())
        } else {
            tmp.persist(&target).map(|_| ())
        };
        res.map_err(|e| Error::io(norm, e.error))
    }

    /// Creates a new file; fails if it already exists.
    pub fn create(&self, rel: &str, content: &str) -> Result<Written> {
        let norm = normalize(rel)?;
        if norm.is_empty() {
            return Err(Error::InvalidPath("empty path".into()));
        }
        self.check_new_names(&norm)?;
        Self::require_text_kind(&norm)?;
        let abs = self.resolve(&norm)?;
        if abs.exists() {
            return Err(Error::AlreadyExists(norm));
        }
        self.check_content(&norm, content)?;
        self.atomic_write(&norm, &abs, content.as_bytes(), true)?;
        Ok(Written {
            hash: hash_bytes(content.as_bytes()),
            path: norm,
            review: None,
        })
    }

    /// Creates a file from raw bytes, of any kind (e.g. an image dropped from Finder). Never overwrites.
    pub fn create_bytes(&self, rel: &str, bytes: &[u8]) -> Result<Written> {
        let norm = normalize(rel)?;
        if norm.is_empty() {
            return Err(Error::InvalidPath("empty path".into()));
        }
        let abs = self.resolve(&norm)?;
        if abs.exists() {
            return Err(Error::AlreadyExists(norm));
        }
        self.check_bytes(&norm, bytes)?;
        self.check_new_names(&norm)?;
        self.atomic_write(&norm, &abs, bytes, true)?;
        Ok(Written {
            hash: hash_bytes(bytes),
            path: norm,
            review: None,
        })
    }

    /// Replaces a file's content (creating it if missing). With `expected_hash`, refuses to
    /// overwrite a file that changed since it was read.
    pub fn write(&self, rel: &str, content: &str, expected_hash: Option<&str>) -> Result<Written> {
        let norm = normalize(rel)?;
        let _lock = self.write_lock(&norm)?;
        self.write_unlocked(&norm, content, expected_hash)
    }

    /// `write` for a caller holding the write lock.
    fn write_unlocked(
        &self,
        norm: &str,
        content: &str,
        expected_hash: Option<&str>,
    ) -> Result<Written> {
        let norm = norm.to_string();
        if norm.is_empty() {
            return Err(Error::InvalidPath("empty path".into()));
        }
        self.check_new_names(&norm)?;
        Self::require_text_kind(&norm)?;
        let abs = self.resolve(&norm)?;
        if abs.is_dir() {
            return Err(Error::Invalid(format!("{norm} is a folder")));
        }
        if let Some(expected) = expected_hash {
            let current = self
                .hash_of(&norm)?
                .ok_or_else(|| Error::NotFound(norm.clone()))?;
            if current != expected {
                return Err(Error::Conflict {
                    path: norm,
                    current_hash: current,
                });
            }
        }
        self.check_content(&norm, content)?;
        self.atomic_write(&norm, &abs, content.as_bytes(), false)?;
        Ok(Written {
            hash: hash_bytes(content.as_bytes()),
            path: norm,
            review: None,
        })
    }

    /// Appends text, starting on a new line if the file doesn't end with one. Creates the file if
    /// missing. Builds on exactly what it read: a change by another program in between is noticed
    /// and the append retried on the new text.
    pub fn append(&self, rel: &str, content: &str) -> Result<Written> {
        let norm = normalize(rel)?;
        let _lock = self.write_lock(&norm)?;
        let mut tries = 0;
        loop {
            tries += 1;
            let (mut next, hash) = match self.read(&norm) {
                Ok(f) => (f.content.unwrap_or_default(), Some(f.hash)),
                Err(Error::NotFound(_)) => (String::new(), None),
                Err(e) => return Err(e),
            };
            if !next.is_empty() && !next.ends_with('\n') {
                next.push('\n');
            }
            next.push_str(content);
            let res = match &hash {
                Some(h) => self.write_unlocked(&norm, &next, Some(h)),
                None => self.create(&norm, &next),
            };
            match res {
                Err(Error::Conflict { .. } | Error::AlreadyExists(_) | Error::NotFound(_))
                    if tries < APPEND_TRIES => {}
                r => return r,
            }
        }
    }

    /// Replaces exactly one occurrence of `find`.
    pub fn patch(
        &self,
        rel: &str,
        find: &str,
        replace: &str,
        expected_hash: Option<&str>,
    ) -> Result<Written> {
        let norm = normalize(rel)?;
        let _lock = self.write_lock(&norm)?;
        let file = self.read(&norm)?;
        let text = file.content.ok_or_else(|| Error::NotText(norm.clone()))?;
        if let Some(expected) = expected_hash
            && expected != file.hash
        {
            return Err(Error::Conflict {
                path: norm,
                current_hash: file.hash,
            });
        }
        let next = replace_once(&norm, &text, find, replace)?;
        self.write_unlocked(&norm, &next, Some(&file.hash))
    }

    /// Serializes writes to this vault between the app, the CLI and MCP servers (an advisory lock
    /// next to the settings, keyed by the vault's folder), so a hash check and the replace after it
    /// can't interleave with another Mosaic process. Other programs don't take it: their changes
    /// are only caught by the hash checks. Where locks aren't available, writes go ahead unlocked.
    fn write_lock(&self, norm: &str) -> Result<WriteLock> {
        let Some(dir) = crate::settings::app_support_dir().map(|d| d.join("locks")) else {
            return Ok(WriteLock(None));
        };
        if fs::create_dir_all(&dir).is_err() {
            return Ok(WriteLock(None));
        }
        let key = hash_bytes(self.root.to_string_lossy().as_bytes());
        let mut opts = fs::OpenOptions::new();
        opts.create(true).truncate(false).read(true).write(true);
        let Ok(file) = opts.open(dir.join(format!("{}.lock", &key[..16]))) else {
            return Ok(WriteLock(None));
        };
        let deadline = std::time::Instant::now() + self.lock_wait;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(WriteLock(Some(file))),
                Err(fs::TryLockError::WouldBlock) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                Err(fs::TryLockError::WouldBlock) => {
                    return Err(Error::Io {
                        path: norm.to_string(),
                        source: std::io::Error::other(
                            "another Mosaic process is still writing to this vault; try again",
                        ),
                    });
                }
                Err(fs::TryLockError::Error(_)) => return Ok(WriteLock(None)),
            }
        }
    }

    pub fn mkdir(&self, rel: &str) -> Result<()> {
        let norm = normalize(rel)?;
        let abs = self.resolve(&norm)?;
        if abs.is_file() {
            return Err(Error::AlreadyExists(norm));
        }
        self.check_new_names(&norm)?;
        fs::create_dir_all(&abs).map_err(|e| folder_error(&norm, e))
    }

    /// Moves or renames a file or folder. The target must not exist.
    pub fn rename(&self, from: &str, to: &str) -> Result<String> {
        let from_n = normalize(from)?;
        let to_n = normalize(to)?;
        if from_n.is_empty() || to_n.is_empty() {
            return Err(Error::InvalidPath("cannot rename the vault root".into()));
        }
        if to_n == from_n || crate::paths::is_inside(&to_n, &from_n) {
            return Err(Error::InvalidPath(format!(
                "cannot move {from_n} into itself"
            )));
        }
        let src = self.resolve(&from_n)?;
        let dst = self.resolve(&to_n)?;
        if !src.exists() {
            return Err(Error::NotFound(from_n));
        }
        // A rename that only changes case or Unicode normalization (NFD `Café` to NFC) is fine
        // on macOS, where both names are the same file. On a case-sensitive volume they are
        // different files, and the target must not be overwritten.
        let case_only = crate::settings::path_key(&from_n) == crate::settings::path_key(&to_n)
            && same_file(&src, &dst);
        if dst.exists() && !case_only {
            return Err(Error::AlreadyExists(to_n));
        }
        if !case_only {
            self.check_new_names(&to_n)?;
        }
        // A file renamed into a structured kind (`draft.md` to `draft.canvas`) is checked like a
        // write. Renames within one kind keep content that was already checked or the person's own.
        let lower = |p: &str| p.to_lowercase().ends_with(".vl.json");
        if self.validate.load(Ordering::Relaxed)
            && Self::is_structured(&to_n)
            && src.is_file()
            && (FileKind::of(Path::new(&from_n)) != FileKind::of(Path::new(&to_n))
                || lower(&from_n) != lower(&to_n))
        {
            self.check_bytes(&to_n, &self.read_bytes(&from_n)?)?;
        }
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent).map_err(|e| folder_error(&to_n, e))?;
        }
        if case_only {
            fs::rename(&src, &dst).map_err(|e| Error::io(&from_n, e))?;
        } else {
            rename_noclobber(&src, &dst).map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => Error::AlreadyExists(to_n.clone()),
                _ => Error::io(&from_n, e),
            })?;
        }
        Ok(to_n)
    }

    /// Copies a file (text or binary) to a new path; fails if the target exists. Folders aren't copied.
    pub fn copy(&self, from: &str, to: &str) -> Result<Written> {
        let from_n = normalize(from)?;
        let to_n = normalize(to)?;
        if to_n.is_empty() {
            return Err(Error::InvalidPath("empty path".into()));
        }
        let bytes = self.read_bytes(&from_n)?;
        let dst = self.resolve(&to_n)?;
        if dst.exists() {
            return Err(Error::AlreadyExists(to_n));
        }
        self.check_bytes(&to_n, &bytes)?;
        self.check_new_names(&to_n)?;
        self.atomic_write(&to_n, &dst, &bytes, true)?;
        Ok(Written {
            hash: hash_bytes(&bytes),
            path: to_n,
            review: None,
        })
    }

    /// Moves a file or folder to the macOS Trash (never deletes permanently).
    pub fn delete(&self, rel: &str) -> Result<()> {
        let norm = normalize(rel)?;
        if norm.is_empty() {
            return Err(Error::InvalidPath("cannot delete the vault root".into()));
        }
        let abs = self.resolve(&norm)?;
        // An iCloud file that isn't downloaded is only a `.<name>.icloud` stub next to where the
        // file would be, so the real path doesn't exist. Trash the stub too, never read it.
        let stub = icloud_placeholder(&abs);
        let has_real = fs::symlink_metadata(&abs).is_ok();
        let has_stub = stub
            .as_ref()
            .is_some_and(|s| fs::symlink_metadata(s).is_ok());
        let targets: Vec<&Path> = [
            has_real.then_some(abs.as_path()),
            stub.as_deref().filter(|_| has_stub),
        ]
        .into_iter()
        .flatten()
        .collect();
        if targets.is_empty() {
            return Err(Error::NotFound(norm));
        }
        trash::delete_all(targets).map_err(|e| Error::Io {
            path: norm,
            source: std::io::Error::other(e.to_string()),
        })
    }

    /// Absolute path of a vault file that may be handed to its default macOS app. Only document,
    /// image and media types in `OPENABLE_EXTENSIONS` (and the media Mosaic plays, `kind::MEDIA`)
    /// are allowed; folders (which includes `.app` bundles), programs, installers, disk images, scripts, location files and anything without
    /// a known document extension are refused: opening a document must never run code.
    pub fn openable(&self, rel: &str) -> Result<PathBuf> {
        let norm = normalize(rel)?;
        let abs = self.resolve(&norm)?;
        let meta = fs::metadata(&abs).map_err(|_| Error::NotFound(norm.clone()))?;
        let refuse = |why: &str| {
            Err(Error::Denied(format!(
                "{norm} can't be opened from Mosaic: {why}"
            )))
        };
        if !meta.is_file() {
            return refuse("only files can be opened");
        }
        let ext = abs
            .extension()
            .map(|e| e.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        if !OPENABLE_EXTENSIONS.contains(&ext.as_str())
            && crate::kind::media_type(&format!("x.{ext}")).is_none()
        {
            return refuse("only documents, images, audio and video open in another app");
        }
        Ok(abs)
    }
}

/// An I/O failure that isn't about `norm` itself (a temp file, a sync): reported as such, never as
/// `norm` being missing or taken.
fn raw_io(norm: &str, source: std::io::Error) -> Error {
    Error::Io {
        path: norm.to_string(),
        source,
    }
}

/// Creating the folders on the way to `norm` failed. "Already exists" there means one of them is a
/// file, which is said plainly instead of claiming `norm` exists.
fn folder_error(norm: &str, e: std::io::Error) -> Error {
    match e.kind() {
        std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotADirectory => {
            Error::InvalidPath(format!("{norm} (a folder on its path is a file)"))
        }
        _ => raw_io(norm, e),
    }
}

/// Gives the file about to replace `old` its extended attributes, creation date (macOS), owner and
/// permissions. Best effort: a write never fails because an attribute couldn't be kept.
fn keep_metadata(old: &Path, meta: &fs::Metadata, new: &fs::File) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        copy_xattrs(old, new);
        // Only takes for another owner when allowed (root, or a group the process is in).
        let _ = std::os::unix::fs::fchown(new, Some(meta.uid()), Some(meta.gid()));
        let _ = new.set_permissions(meta.permissions());
    }
    #[cfg(target_os = "macos")]
    if let Ok(created) = meta.created() {
        use std::os::macos::fs::FileTimesExt;
        let _ = new.set_times(fs::FileTimes::new().set_created(created));
    }
    #[cfg(not(unix))]
    {
        let _ = (old, new);
        let _ = new.set_permissions(meta.permissions());
    }
}

/// Copies every extended attribute of `from` onto `to` (Finder tags, comments, colour labels…).
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn copy_xattrs(from: &Path, to: &fs::File) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::AsRawFd;
    let Ok(path) = CString::new(from.as_os_str().as_bytes()) else {
        return;
    };
    let size = xattr::list(&path, &mut []);
    if size <= 0 {
        return;
    }
    let mut names = vec![0u8; size as usize];
    let size = xattr::list(&path, &mut names);
    if size <= 0 {
        return;
    }
    names.truncate(size as usize);
    for name in names.split(|b| *b == 0).filter(|n| !n.is_empty()) {
        let Ok(name) = CString::new(name) else {
            continue;
        };
        let len = xattr::get(&path, &name, &mut []);
        if len < 0 {
            continue;
        }
        let mut value = vec![0u8; len as usize];
        let len = xattr::get(&path, &name, &mut value);
        if len >= 0 {
            xattr::set(to.as_raw_fd(), &name, &value[..len as usize]);
        }
    }
}

/// The platform's extended-attribute calls (they differ only in the macOS extra arguments).
/// An empty buffer asks for the size needed.
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod xattr {
    use std::ffi::CStr;

    fn buf(b: &mut [u8]) -> *mut u8 {
        if b.is_empty() {
            std::ptr::null_mut()
        } else {
            b.as_mut_ptr()
        }
    }

    pub fn list(path: &CStr, names: &mut [u8]) -> isize {
        let (ptr, len) = (buf(names).cast(), names.len());
        // SAFETY: `path` is NUL-terminated and `ptr` is null or valid for `len` bytes.
        #[cfg(target_os = "macos")]
        let n = unsafe { libc::listxattr(path.as_ptr(), ptr, len, 0) };
        #[cfg(target_os = "linux")]
        let n = unsafe { libc::listxattr(path.as_ptr(), ptr, len) };
        n
    }

    pub fn get(path: &CStr, name: &CStr, value: &mut [u8]) -> isize {
        let (ptr, len) = (buf(value).cast(), value.len());
        // SAFETY: both strings are NUL-terminated and `ptr` is null or valid for `len` bytes.
        #[cfg(target_os = "macos")]
        let n = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), ptr, len, 0, 0) };
        #[cfg(target_os = "linux")]
        let n = unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), ptr, len) };
        n
    }

    pub fn set(fd: i32, name: &CStr, value: &[u8]) {
        let (ptr, len) = (value.as_ptr().cast(), value.len());
        // SAFETY: `name` is NUL-terminated and `ptr` is valid for `len` bytes.
        #[cfg(target_os = "macos")]
        let _ = unsafe { libc::fsetxattr(fd, name.as_ptr(), ptr, len, 0, 0) };
        #[cfg(target_os = "linux")]
        let _ = unsafe { libc::fsetxattr(fd, name.as_ptr(), ptr, len, 0) };
    }
}

#[cfg(all(unix, not(any(target_os = "macos", target_os = "linux"))))]
fn copy_xattrs(_from: &Path, _to: &fs::File) {}

/// Renames `from` to `to` unless something is already at `to` (checked by the filesystem in the same
/// step, so a file created there in between is never replaced). Volumes without an exclusive
/// rename fall back to a check, then a plain rename.
fn rename_noclobber(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let c = |p: &Path| CString::new(p.as_os_str().as_bytes()).map_err(std::io::Error::other);
        let (f, t) = (c(from)?, c(to)?);
        // SAFETY: both paths are NUL-terminated C strings that outlive the call.
        #[cfg(target_os = "macos")]
        let rc = unsafe { libc::renamex_np(f.as_ptr(), t.as_ptr(), libc::RENAME_EXCL) };
        // SAFETY: as above; AT_FDCWD makes the paths resolve like rename(2).
        #[cfg(target_os = "linux")]
        let rc = unsafe {
            libc::renameat2(
                libc::AT_FDCWD,
                f.as_ptr(),
                libc::AT_FDCWD,
                t.as_ptr(),
                libc::RENAME_NOREPLACE,
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        match err.raw_os_error() {
            Some(libc::EINVAL | libc::ENOSYS | libc::ENOTSUP) => {}
            _ => return Err(err),
        }
    }
    if fs::symlink_metadata(to).is_ok() {
        return Err(std::io::ErrorKind::AlreadyExists.into());
    }
    fs::rename(from, to)
}

/// Where macOS leaves the stub for an evicted iCloud Drive file: `dir/.<name>.icloud`.
fn icloud_placeholder(abs: &Path) -> Option<PathBuf> {
    let name = abs.file_name()?.to_str()?;
    Some(abs.with_file_name(format!(".{name}.icloud")))
}

/// Document, image and media types whose default macOS apps show them rather than run them.
/// Anything else (programs, installers, disk images, scripts, location and configuration
/// profiles, archives that may hold apps) stays in Mosaic.
const OPENABLE_EXTENSIONS: &[&str] = &[
    // Documents and text
    "pdf", "txt", "md", "markdown", "rtf", "rtfd", "doc", "docx", "odt", "pages", "epub", "csv",
    "tsv", "xls", "xlsx", "ods", "numbers", "ppt", "pptx", "odp", "key", "json", "xml", "yaml",
    "yml", "log", "html", "htm", "ics", "vcf", "eml", // Images
    "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "svg", "ico", "psd",
    "ai", "eps", "avif",
    // Audio and video Mosaic doesn't play (those it plays are in `kind::MEDIA`)
    "mkv", "avi",
];

/// How `dir` lists the entry `name` opens, or `None` when nothing is there. On a case-sensitive
/// volume that is `name` itself; on macOS `plan.md` may open `Plan.md`, and an NFC name its NFD
/// spelling. The resolved name is checked first, so a folder is read only when they differ.
fn listed_name(dir: &Path, name: &str) -> Option<String> {
    let given = dir.join(name);
    let meta = fs::symlink_metadata(&given).ok()?;
    if !meta.file_type().is_symlink()
        && let Ok(real) = fs::canonicalize(&given)
        && real.file_name().and_then(|n| n.to_str()) == Some(name)
    {
        return Some(name.to_string());
    }
    let key = crate::settings::path_key(name);
    let mut found = None;
    for entry in fs::read_dir(dir).ok()?.flatten() {
        let Ok(listed) = entry.file_name().into_string() else {
            continue;
        };
        if listed == name {
            return Some(listed);
        }
        if found.is_none()
            && crate::settings::path_key(&listed) == key
            && same_entry(&meta, &entry.path())
        {
            found = Some(listed);
        }
    }
    Some(found.unwrap_or_else(|| name.to_string()))
}

/// Whether `path` (not followed if it is a symlink) is the entry `meta` describes.
fn same_entry(meta: &fs::Metadata, path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::symlink_metadata(path).is_ok_and(|m| m.dev() == meta.dev() && m.ino() == meta.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = (meta, path);
        false
    }
}

/// True when both paths exist and refer to the same underlying file.
fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::metadata(a), fs::metadata(b)) {
            (Ok(x), Ok(y)) => x.dev() == y.dev() && x.ino() == y.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(a), fs::canonicalize(b)) {
            (Ok(x), Ok(y)) => x == y,
            _ => false,
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    fn vault() -> (tempfile::TempDir, Vault) {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::open(dir.path()).unwrap();
        (dir, v)
    }

    #[test]
    fn delete_removes_icloud_placeholder_without_the_file() {
        let (dir, v) = vault();
        fs::create_dir(dir.path().join("notes")).unwrap();
        let stub = dir.path().join("notes/.evicted.md.icloud");
        fs::write(&stub, b"bplist00").unwrap();
        v.delete("notes/evicted.md").unwrap();
        assert!(fs::symlink_metadata(&stub).is_err());
        // Nothing real and no stub is still not found.
        assert!(matches!(
            v.delete("notes/evicted.md"),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn delete_removes_file_and_stale_placeholder() {
        let (dir, v) = vault();
        let file = dir.path().join("a.md");
        let stub = dir.path().join(".a.md.icloud");
        fs::write(&file, b"x").unwrap();
        fs::write(&stub, b"bplist00").unwrap();
        v.delete("a.md").unwrap();
        assert!(!file.exists() && fs::symlink_metadata(&stub).is_err());
    }

    /// Whether `dir` is on a volume that ignores case (macOS's default), where `plan.md` opens
    /// `Plan.md`. Tests of that behaviour return early on a case-sensitive volume (Linux CI).
    pub(crate) fn ignores_case(dir: &Path) -> bool {
        let probe = dir.join("Mosaic-case-probe");
        fs::write(&probe, "").unwrap();
        let yes = dir.join("mosaic-case-probe").exists();
        fs::remove_file(&probe).unwrap();
        yes
    }

    #[test]
    fn spelled_keeps_listed_names_links_and_a_new_tail() {
        let (dir, v) = vault();
        fs::create_dir(dir.path().join("Notes")).unwrap();
        fs::write(dir.path().join("Notes/Plan.md"), "x").unwrap();
        std::os::unix::fs::symlink("Plan.md", dir.path().join("Notes/Link.md")).unwrap();
        assert_eq!(v.spelled("Notes/Plan.md").unwrap(), "Notes/Plan.md");
        // A symlink keeps its own name: it is listed under it.
        assert_eq!(v.spelled("Notes/Link.md").unwrap(), "Notes/Link.md");
        assert_eq!(v.spelled("Notes/new/x.md").unwrap(), "Notes/new/x.md");
        assert_eq!(v.spelled("").unwrap(), "");
        assert_eq!(
            v.spelled_destination("Notes/plan.md").unwrap(),
            "Notes/plan.md"
        );
        assert_eq!(v.spelled_destination("Plan.md").unwrap(), "Plan.md");
        assert!(v.spelled("../x").is_err());
        if ignores_case(dir.path()) {
            assert_eq!(
                v.spelled("notes/plan.md").unwrap(),
                "Notes/Plan.md",
                "another spelling of an existing path should give the listed one"
            );
            assert_eq!(
                v.spelled("notes/new.md").unwrap(),
                "Notes/new.md",
                "a new name keeps its spelling, its folder takes the listed one"
            );
            // A rename keeps the new name as typed, only its folder takes the listed spelling.
            assert_eq!(
                v.spelled_destination("notes/plan.md").unwrap(),
                "Notes/plan.md"
            );
        } else {
            assert_eq!(v.spelled("notes/plan.md").unwrap(), "notes/plan.md");
        }
    }

    #[test]
    fn looping_and_linked_folders_never_fail_or_repeat_the_listing() {
        let (dir, v) = vault();
        fs::create_dir_all(dir.path().join("Projects/2026")).unwrap();
        fs::write(dir.path().join("Projects/2026/n.md"), "x").unwrap();
        std::os::unix::fs::symlink("loop", dir.path().join("loop")).unwrap();
        std::os::unix::fs::symlink(".", dir.path().join("Projects/self")).unwrap();
        std::os::unix::fs::symlink("Projects/2026", dir.path().join("Current")).unwrap();
        let (entries, skipped) = v.list_checked("", true).unwrap();
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        // Linked folders are listed, not walked: each note appears once, where it really is.
        assert_eq!(
            paths,
            [
                "Current",
                "Projects",
                "Projects/2026",
                "Projects/2026/n.md",
                "Projects/self"
            ]
        );
        assert_eq!(skipped, ["loop"]);
        assert_eq!(v.list("", true).unwrap().len(), 5);
        // A linked folder can still be opened on its own.
        assert_eq!(v.list("Current", true).unwrap()[0].path, "Current/n.md");
    }

    #[test]
    fn normalize_rules() {
        assert_eq!(normalize("a//b/./c.md").unwrap(), "a/b/c.md");
        assert_eq!(normalize("").unwrap(), "");
        assert!(normalize("../x").is_err());
        assert!(normalize("/etc/passwd").is_err());
        assert!(normalize(".obsidian/app.json").is_err());
        assert!(normalize("a/.git/config").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn backslash_is_a_file_name_character_on_unix() {
        assert_eq!(normalize("back\\slash.md").unwrap(), "back\\slash.md");
        assert_eq!(normalize("a/b\\c.md").unwrap(), "a/b\\c.md");
        let (d, v) = vault();
        fs::write(d.path().join("back\\slash.md"), "x").unwrap();
        let listed = v.list("", false).unwrap();
        assert!(listed.iter().any(|e| e.path == "back\\slash.md"));
        assert_eq!(
            v.read("back\\slash.md").unwrap().content.as_deref(),
            Some("x")
        );
        v.write("back\\slash.md", "y", None).unwrap();
        assert_eq!(
            fs::read_to_string(d.path().join("back\\slash.md")).unwrap(),
            "y"
        );
        assert!(!d.path().join("back").exists());
        v.create("new\\one.md", "n").unwrap();
        assert!(d.path().join("new\\one.md").is_file());
        v.rename("back\\slash.md", "moved\\it.md").unwrap();
        assert!(d.path().join("moved\\it.md").is_file());
        assert!(!d.path().join("back\\slash.md").exists());
        assert!(!matches!(v.delete("moved\\it.md"), Err(Error::NotFound(_))));
    }

    #[cfg(unix)]
    #[test]
    fn backslash_traversal_attempts_stay_inside_the_vault() {
        let (d, v) = vault();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "s").unwrap();
        // Real `..` segments are still refused, with or without backslashes around them.
        for bad in [
            "../secret.md",
            "a/../../secret.md",
            "a\\/../../secret.md",
            "/etc/passwd",
        ] {
            assert!(matches!(v.read(bad), Err(Error::InvalidPath(_))), "{bad}");
        }
        // `..\x` is one dot-prefixed name on Unix: refused as hidden, never read as a parent.
        assert!(matches!(
            v.resolve("..\\secret.md"),
            Err(Error::InvalidPath(_))
        ));
        assert!(matches!(
            v.read("..\\secret.md"),
            Err(Error::InvalidPath(_))
        ));
        // `x..\y` is an ordinary file name inside the vault.
        assert!(
            v.resolve("x..\\y")
                .unwrap()
                .starts_with(d.path().canonicalize().unwrap())
        );
        // A backslash does not hide a dot-prefixed segment from the hidden-path rule.
        assert!(normalize("a\\b/.git/config").is_err());
        assert!(normalize(".obsidian/x\\y").is_err());
        // Symlink escape is still refused for backslash-named links.
        std::os::unix::fs::symlink(outside.path(), d.path().join("lin\\k")).unwrap();
        assert!(matches!(
            v.read("lin\\k/secret.md"),
            Err(Error::InvalidPath(_))
        ));
    }

    #[test]
    fn create_read_write_roundtrip() {
        let (_d, v) = vault();
        let w = v.create("notes/a.md", "# A\n").unwrap();
        assert_eq!(w.path, "notes/a.md");
        assert!(matches!(
            v.create("notes/a.md", "x"),
            Err(Error::AlreadyExists(_))
        ));
        let f = v.read("notes/a.md").unwrap();
        assert_eq!(f.content.as_deref(), Some("# A\n"));
        assert_eq!(f.hash, w.hash);
        let w2 = v.write("notes/a.md", "# B\n", Some(&w.hash)).unwrap();
        assert!(matches!(
            v.write("notes/a.md", "# C\n", Some(&w.hash)),
            Err(Error::Conflict { .. })
        ));
        assert_eq!(v.read("notes/a.md").unwrap().hash, w2.hash);
    }

    #[test]
    fn canonical_rel_is_the_spelling_on_disk() {
        let (_d, v) = vault();
        v.create("Private/Secret.md", "x").unwrap();
        // A link inside the vault resolves to where it points.
        std::os::unix::fs::symlink(v.root().join("Private"), v.root().join("Public")).unwrap();
        assert_eq!(
            v.canonical_rel("Public/Secret.md").unwrap(),
            "Private/Secret.md"
        );
        // Missing files keep their tail; the existing part takes the disk's spelling.
        assert_eq!(v.canonical_rel("Private/New.md").unwrap(), "Private/New.md");
        assert_eq!(v.canonical_rel("").unwrap(), "");
        if v.root().join("private").exists() {
            // Case-insensitive volume (the macOS default).
            assert_eq!(
                v.canonical_rel("private/secret.md").unwrap(),
                "Private/Secret.md"
            );
            assert_eq!(v.canonical_rel("PRIVATE/new.md").unwrap(), "Private/new.md");
        }
    }

    #[test]
    fn copy_files_but_never_overwrite() {
        let (_d, v) = vault();
        v.create("a.md", "# A\n").unwrap();
        let w = v.copy("a.md", "sub/a 1.md").unwrap();
        assert_eq!(v.read("sub/a 1.md").unwrap().hash, w.hash);
        assert!(matches!(
            v.copy("a.md", "sub/a 1.md"),
            Err(Error::AlreadyExists(_))
        ));
        assert!(matches!(
            v.copy("missing.md", "b.md"),
            Err(Error::NotFound(_))
        ));
        assert!(v.copy("sub", "sub2").is_err());
        assert!(v.copy("a.md", "../out.md").is_err());
    }

    #[test]
    fn create_new_vault_folder() {
        let dir = tempfile::tempdir().unwrap();
        let v = Vault::create_new(dir.path(), "Notes").unwrap();
        assert!(v.root().ends_with("Notes"));
        assert!(matches!(
            Vault::create_new(dir.path(), "Notes"),
            Err(Error::AlreadyExists(_))
        ));
        assert!(Vault::create_new(dir.path(), "a/b").is_err());
        assert!(Vault::create_new(dir.path(), ".hidden").is_err());
        assert!(Vault::create_new(dir.path(), "  ").is_err());
    }

    #[test]
    fn append_and_patch() {
        let (_d, v) = vault();
        v.append("log.md", "one").unwrap();
        v.append("log.md", "two\n").unwrap();
        assert_eq!(v.read("log.md").unwrap().content.unwrap(), "one\ntwo\n");
        v.patch("log.md", "two", "2", None).unwrap();
        assert_eq!(v.read("log.md").unwrap().content.unwrap(), "one\n2\n");
        assert!(v.patch("log.md", "zzz", "y", None).is_err());
        v.write("dup.md", "a a", None).unwrap();
        assert!(v.patch("dup.md", "a", "b", None).is_err());
    }

    #[test]
    fn binary_and_non_utf8() {
        let (d, v) = vault();
        fs::write(d.path().join("img.png"), [0x89, 0x50, 0x4e, 0x47]).unwrap();
        let f = v.read("img.png").unwrap();
        assert!(f.content.is_none());
        assert!(matches!(
            v.write("img.png", "x", None),
            Err(Error::NotText(_))
        ));
        fs::write(d.path().join("bad.md"), [0xff, 0xfe, 0x00]).unwrap();
        assert!(matches!(v.read("bad.md"), Err(Error::NotText(_))));
    }

    #[test]
    fn list_hides_dotfiles_and_sorts() {
        let (d, v) = vault();
        fs::create_dir_all(d.path().join(".obsidian")).unwrap();
        fs::write(d.path().join(".obsidian/app.json"), "{}").unwrap();
        fs::write(d.path().join(".DS_Store"), "").unwrap();
        v.create("b.md", "").unwrap();
        v.create("A.md", "").unwrap();
        v.create("z/inner.md", "").unwrap();
        let top: Vec<_> = v
            .list("", false)
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(top, vec!["z", "A.md", "b.md"]);
        let all: Vec<_> = v
            .list("", true)
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .collect();
        assert_eq!(all, vec!["z", "z/inner.md", "A.md", "b.md"]);
    }

    #[test]
    fn normalize_shown_allows_hidden_segments_except_internal_ones() {
        assert_eq!(
            normalize_shown(".claude/settings.json").unwrap(),
            ".claude/settings.json"
        );
        assert_eq!(
            normalize_shown("a/.github/ci.yml").unwrap(),
            "a/.github/ci.yml"
        );
        for refused in [
            ".git/config",
            "a/.git/HEAD",
            ".mosaic/vault.json",
            "a/.mosaic-x.tmp",
            ".DS_Store",
            ".a.md.icloud",
            "../x",
            ".claude/../../x",
            "/etc/passwd",
        ] {
            assert!(normalize_shown(refused).is_err(), "{refused}");
        }
        assert!(is_hidden_path("a/.claude/x") && !is_hidden_path("a/b.md"));
    }

    #[test]
    fn list_shown_adds_hidden_entries_without_walking_into_hidden_folders() {
        let (d, v) = vault();
        for file in [
            ".obsidian/app.json",
            ".claude/skills/a/SKILL.md",
            ".gitignore",
            "a/.github/ci.yml",
            "a/note.md",
            ".git/HEAD",
            ".mosaic/vault.json",
            "a/.mosaic-x.tmp",
            ".DS_Store",
            ".b.md.icloud",
        ] {
            let path = d.path().join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "x").unwrap();
        }
        let paths = |entries: Vec<Entry>| entries.into_iter().map(|e| e.path).collect::<Vec<_>>();
        assert_eq!(
            paths(v.list_shown("", true).unwrap()),
            vec![
                ".claude",
                ".obsidian",
                "a",
                "a/.github",
                "a/note.md",
                ".gitignore"
            ]
        );
        // A hidden folder lists its direct children only, even when asked to recurse.
        assert_eq!(
            paths(v.list_shown(".claude", true).unwrap()),
            vec![".claude/skills"]
        );
        assert_eq!(
            paths(v.list_shown(".claude/skills/a", false).unwrap()),
            vec![".claude/skills/a/SKILL.md"]
        );
        assert!(v.list_shown(".git", false).is_err());
        // An unreadable hidden entry is skipped instead of failing the listing.
        std::os::unix::fs::symlink(".loop", d.path().join(".loop")).unwrap();
        assert!(!paths(v.list_shown("", false).unwrap()).contains(&".loop".to_string()));
        // The ordinary listing (the index, agents, the CLI) is unchanged.
        assert_eq!(paths(v.list("", true).unwrap()), vec!["a", "a/note.md"]);
    }

    #[test]
    fn read_shown_reads_hidden_text_but_nothing_internal_or_outside() {
        let (d, v) = vault();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        fs::create_dir_all(d.path().join(".claude")).unwrap();
        fs::create_dir_all(d.path().join(".git")).unwrap();
        fs::write(d.path().join(".claude/settings.json"), "{}").unwrap();
        fs::write(d.path().join(".gitignore"), "target/\n").unwrap();
        fs::write(d.path().join(".claude/blob"), [0u8, 159, 146, 150]).unwrap();
        fs::write(d.path().join(".git/config"), "[core]").unwrap();
        std::os::unix::fs::symlink(outside.path(), d.path().join(".escape")).unwrap();

        let json = v.read_shown(".claude/settings.json").unwrap();
        assert_eq!(
            (json.kind, json.content.as_deref()),
            (FileKind::Json, Some("{}"))
        );
        // Dotfiles without a known extension read as text when they are UTF-8.
        let ignore = v.read_shown(".gitignore").unwrap();
        assert_eq!(ignore.kind, FileKind::Text);
        assert_eq!(ignore.content.as_deref(), Some("target/\n"));
        let blob = v.read_shown(".claude/blob").unwrap();
        assert_eq!((blob.kind, blob.content), (FileKind::Other, None));

        assert!(v.read_shown(".git/config").is_err());
        assert!(v.read_shown(".claude").is_err());
        assert!(matches!(
            v.read_shown(".escape/secret.txt"),
            Err(Error::InvalidPath(_))
        ));
        // Every ordinary operation still refuses hidden paths.
        assert!(v.read(".claude/settings.json").is_err());
        assert!(v.write(".claude/settings.json", "x", None).is_err());
        assert!(v.delete(".claude/settings.json").is_err());
        assert_eq!(
            fs::read_to_string(d.path().join(".claude/settings.json")).unwrap(),
            "{}"
        );
    }

    #[test]
    fn relative_shown_maps_hidden_paths_but_not_internal_ones() {
        let (_d, v) = vault();
        let root = v.root().to_path_buf();
        assert_eq!(v.relative(&root.join(".claude/x.json")), None);
        assert_eq!(
            v.relative_shown(&root.join(".claude/x.json")).as_deref(),
            Some(".claude/x.json")
        );
        assert_eq!(v.relative_shown(&root.join(".git/index")), None);
        assert_eq!(v.relative_shown(&root.join("a/.mosaic/x")), None);
    }

    #[test]
    fn audio_and_video_are_never_read_whole_and_their_hash_still_follows_changes() {
        let (d, v) = vault();
        // A 3 GB video (sparse: no disk used) opens at once, its bytes never read.
        let big = fs::File::create(d.path().join("film.mp4")).unwrap();
        big.set_len(3 << 30).unwrap();
        let started = std::time::Instant::now();
        let film = v.read("film.mp4").unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(1));
        assert_eq!(
            (film.kind, film.size, film.content),
            (FileKind::Video, 3 << 30, None)
        );
        fs::write(d.path().join("voice.m4a"), b"one").unwrap();
        let before = v.read("voice.m4a").unwrap();
        assert_eq!(before.kind, FileKind::Audio);
        assert_eq!(v.read("voice.m4a").unwrap().hash, before.hash);
        fs::write(d.path().join("voice.m4a"), b"three").unwrap();
        assert_ne!(v.read("voice.m4a").unwrap().hash, before.hash);
        assert!(matches!(v.read("gone.wav"), Err(Error::NotFound(_))));
        fs::create_dir(d.path().join("folder.mov")).unwrap();
        assert!(matches!(v.read("folder.mov"), Err(Error::Invalid(_))));
    }

    #[test]
    fn only_plain_documents_can_be_opened_in_their_default_app() {
        use std::os::unix::fs::PermissionsExt;
        let (d, v) = vault();
        fs::write(d.path().join("Report.PDF"), "x").unwrap();
        fs::write(d.path().join("run.command"), "x").unwrap();
        fs::write(d.path().join("Setup.pkg"), "x").unwrap();
        fs::create_dir(d.path().join("Tool.app")).unwrap();
        fs::write(d.path().join("script"), "x").unwrap();
        fs::set_permissions(d.path().join("script"), fs::Permissions::from_mode(0o755)).unwrap();
        // A document with the executable bit (common on exFAT drives) still opens by its type.
        fs::write(d.path().join("synced.docx"), "x").unwrap();
        fs::set_permissions(
            d.path().join("synced.docx"),
            fs::Permissions::from_mode(0o755),
        )
        .unwrap();

        assert!(v.openable("Report.PDF").unwrap().ends_with("Report.PDF"));
        assert!(v.openable("synced.docx").is_ok());
        // Every audio and video file Mosaic plays (`kind::MEDIA`), and those it doesn't.
        for name in ["Voice.oga", "Clip.MOV", "film.mkv"] {
            fs::write(d.path().join(name), "x").unwrap();
            assert!(v.openable(name).is_ok(), "{name}");
        }
        for name in [
            "Mosaic.dmg",
            "run.py",
            "Server.vncloc",
            "Share.afploc",
            "Profile.mobileconfig",
            "notes",
        ] {
            fs::write(d.path().join(name), "x").unwrap();
        }
        for refused in [
            "run.command",
            "Setup.pkg",
            "Tool.app",
            "script",
            "Mosaic.dmg",
            "run.py",
            "Server.vncloc",
            "Share.afploc",
            "Profile.mobileconfig",
            "notes",
        ] {
            assert!(
                matches!(v.openable(refused), Err(Error::Denied(_))),
                "{refused}"
            );
        }
        assert!(matches!(v.openable("missing.pdf"), Err(Error::NotFound(_))));
        assert!(v.openable("../outside.pdf").is_err());
    }

    #[test]
    fn symlink_escape_is_refused() {
        let (d, v) = vault();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "s").unwrap();
        std::os::unix::fs::symlink(outside.path(), d.path().join("link")).unwrap();
        assert!(matches!(
            v.read("link/secret.md"),
            Err(Error::InvalidPath(_))
        ));
        assert!(v.list("", false).unwrap().iter().all(|e| e.path != "link"));
    }

    #[test]
    fn case_only_rename_never_overwrites_a_different_file() {
        let (dir, v) = vault();
        fs::write(dir.path().join("a.md"), "AAA").unwrap();
        fs::write(dir.path().join("A.md"), "BBB").unwrap();
        // Only meaningful where the two names are distinct files.
        if !same_file(&dir.path().join("a.md"), &dir.path().join("A.md")) {
            assert!(matches!(
                v.rename("a.md", "A.md"),
                Err(Error::AlreadyExists(_))
            ));
            assert_eq!(fs::read_to_string(dir.path().join("a.md")).unwrap(), "AAA");
            assert_eq!(fs::read_to_string(dir.path().join("A.md")).unwrap(), "BBB");
        }
    }

    #[test]
    fn rename_and_mkdir() {
        let (_d, v) = vault();
        v.create("a.md", "x").unwrap();
        v.create("b.md", "y").unwrap();
        assert!(matches!(
            v.rename("a.md", "b.md"),
            Err(Error::AlreadyExists(_))
        ));
        v.rename("a.md", "sub/c.md").unwrap();
        assert!(v.exists("sub/c.md") && !v.exists("a.md"));
        assert!(v.rename("sub", "sub/deeper").is_err());
        v.rename("b.md", "B.md").unwrap();
        v.mkdir("x/y").unwrap();
        assert!(v.stat("x/y").unwrap().is_dir);
    }

    #[test]
    fn a_case_only_folder_rename_is_not_a_move_into_itself() {
        let (_d, v) = vault();
        v.create("Notes/Sub/a.md", "x").unwrap();
        let into_itself = |r: Result<String>| matches!(r, Err(Error::InvalidPath(m)) if m.contains("into itself"));
        // On a Mac "notes/Sub" is inside "Notes", whatever this test's volume says.
        assert!(into_itself(v.rename("Notes", "notes/Sub")));
        assert!(into_itself(v.rename("Notes", "Notes")));
        // Respelling a folder is a rename, never refused as a move into itself (what the volume
        // then does with it is the volume's business).
        assert!(!into_itself(v.rename("Notes/Sub", "Notes/sub")));
        assert!(!into_itself(v.rename("Notes", "notes")));
    }

    #[test]
    fn atomic_write_leaves_no_temp_files() {
        let (d, v) = vault();
        v.write("a.md", "one", None).unwrap();
        v.write("a.md", "two", None).unwrap();
        let names: Vec<_> = fs::read_dir(d.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(names.len(), 1);
    }

    #[cfg(target_os = "linux")]
    fn xattr_of(p: &Path, name: &str) -> Option<Vec<u8>> {
        use std::os::unix::ffi::OsStrExt;
        let path = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        let name = std::ffi::CString::new(name).unwrap();
        let mut value = vec![0u8; 256];
        let n = xattr::get(&path, &name, &mut value);
        (n >= 0).then(|| value[..n as usize].to_vec())
    }

    #[test]
    #[cfg(target_os = "linux")]
    fn a_save_keeps_the_files_attributes_and_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let (d, v) = vault();
        let note = d.path().join("a.md");
        fs::write(&note, "one").unwrap();
        // A tag set by another program, and permissions other than the default.
        let file = fs::File::open(&note).unwrap();
        xattr::set(
            std::os::unix::io::AsRawFd::as_raw_fd(&file),
            c"user.mosaic.tag",
            b"Red",
        );
        drop(file);
        assert_eq!(
            xattr_of(&note, "user.mosaic.tag").as_deref(),
            Some(&b"Red"[..])
        );
        fs::set_permissions(&note, fs::Permissions::from_mode(0o640)).unwrap();

        v.write("a.md", "two", None).unwrap();
        assert_eq!(fs::read_to_string(&note).unwrap(), "two");
        assert_eq!(
            xattr_of(&note, "user.mosaic.tag").as_deref(),
            Some(&b"Red"[..])
        );
        assert_eq!(
            fs::metadata(&note).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }

    #[test]
    #[cfg(unix)]
    fn a_new_file_gets_the_umask_default_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let (d, v) = vault();
        // What any program creating a file gets: 0666 less the umask.
        fs::write(d.path().join("plain.txt"), "x").unwrap();
        let default = fs::metadata(d.path().join("plain.txt"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        v.create("new.md", "x").unwrap();
        v.write("written.md", "x", None).unwrap();
        v.create_bytes("pic.png", b"x").unwrap();
        for p in ["new.md", "written.md", "pic.png"] {
            let mode = fs::metadata(d.path().join(p)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, default, "{p}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn a_symlinked_note_is_written_through_to_its_target() {
        let (d, v) = vault();
        fs::create_dir(d.path().join("real")).unwrap();
        fs::write(d.path().join("real/target.md"), "one").unwrap();
        std::os::unix::fs::symlink("real/target.md", d.path().join("link.md")).unwrap();
        v.write("link.md", "two", None).unwrap();
        v.append("link.md", "three").unwrap();
        assert!(
            fs::symlink_metadata(d.path().join("link.md"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            fs::read_to_string(d.path().join("real/target.md")).unwrap(),
            "two\nthree"
        );
    }

    #[test]
    fn appends_from_two_processes_at_once_are_all_kept() {
        let (d, v) = vault();
        v.write("Daily.md", "# Today\n", None).unwrap();
        // Two vaults on one folder stand for the app and an agent's MCP server. The limit is
        // generous so a slow machine can't fail this; the timeout itself is tested on its own.
        let v = v.with_lock_wait(std::time::Duration::from_secs(600));
        let other = Vault::open(d.path())
            .unwrap()
            .with_lock_wait(std::time::Duration::from_secs(600));
        std::thread::scope(|s| {
            for (who, vault) in [("app", &v), ("agent", &other)] {
                s.spawn(move || {
                    for i in 0..40 {
                        vault.append("Daily.md", &format!("- {who} {i}\n")).unwrap();
                    }
                });
            }
        });
        let text = fs::read_to_string(d.path().join("Daily.md")).unwrap();
        for who in ["app", "agent"] {
            for i in 0..40 {
                assert!(text.contains(&format!("- {who} {i}\n")), "{who} {i} lost");
            }
        }
    }

    #[test]
    fn a_compare_and_swap_write_under_contention_never_loses_an_edit() {
        let (d, v) = vault();
        v.write("n.md", "0", None).unwrap();
        let v = v.with_lock_wait(std::time::Duration::from_secs(600));
        let other = Vault::open(d.path())
            .unwrap()
            .with_lock_wait(std::time::Duration::from_secs(600));
        // Each side reads, then writes back one more with the hash it read; a lost update would
        // leave the count short.
        let bump = |vault: &Vault| {
            let mut done = 0;
            while done < 40 {
                let f = vault.read("n.md").unwrap();
                let n: u32 = f.content.unwrap().parse().unwrap();
                match vault.write("n.md", &(n + 1).to_string(), Some(&f.hash)) {
                    Ok(_) => done += 1,
                    Err(Error::Conflict { .. }) => {}
                    Err(e) => panic!("{e}"),
                }
            }
        };
        std::thread::scope(|s| {
            s.spawn(|| bump(&v));
            s.spawn(|| bump(&other));
        });
        assert_eq!(fs::read_to_string(d.path().join("n.md")).unwrap(), "80");
    }

    #[test]
    fn a_write_gives_up_with_a_clear_error_while_another_process_holds_the_lock() {
        let (d, v) = vault();
        v.write("n.md", "0", None).unwrap();
        let held = v.write_lock("n.md").unwrap();
        assert!(held.0.is_some(), "locking is available here");
        let other = Vault::open(d.path())
            .unwrap()
            .with_lock_wait(std::time::Duration::from_millis(20));
        let err = other.write("n.md", "1", None).unwrap_err();
        assert!(err.to_string().contains("still writing"), "{err}");
        assert!(other.append("n.md", "1").is_err());
        drop(held);
        other.write("n.md", "1", None).unwrap();
        assert_eq!(fs::read_to_string(d.path().join("n.md")).unwrap(), "1");
    }

    #[test]
    fn rename_never_replaces_what_is_at_the_destination() {
        let (d, v) = vault();
        fs::write(d.path().join("a.md"), "a").unwrap();
        fs::write(d.path().join("b.md"), "b").unwrap();
        let err = rename_noclobber(&d.path().join("a.md"), &d.path().join("b.md")).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        // A plain rename(2) replaces an empty folder; this one doesn't.
        fs::create_dir(d.path().join("src")).unwrap();
        fs::create_dir(d.path().join("dst")).unwrap();
        let err = rename_noclobber(&d.path().join("src"), &d.path().join("dst")).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
        assert!(d.path().join("src").is_dir());
        assert_eq!(fs::read_to_string(d.path().join("b.md")).unwrap(), "b");
        assert_eq!(v.rename("a.md", "c.md").unwrap(), "c.md");
        assert!(matches!(
            v.rename("c.md", "b.md"),
            Err(Error::AlreadyExists(_))
        ));
    }

    #[test]
    fn checked_vaults_refuse_broken_structured_files_by_rename_copy_and_import() {
        let (d, v) = vault();
        v.set_validate(true);
        v.create("draft.md", "not json").unwrap();
        v.create("ok.json", "[]").unwrap();
        for e in [
            v.rename("draft.md", "draft.canvas").unwrap_err(),
            v.copy("draft.md", "copy.canvas").unwrap_err(),
            v.create_bytes("pic.excalidraw", b"{").unwrap_err(),
            v.rename("ok.json", "chart.vl.json").unwrap_err(),
        ] {
            assert!(matches!(e, Error::Invalid(_)), "{e}");
        }
        for p in [
            "draft.canvas",
            "copy.canvas",
            "pic.excalidraw",
            "chart.vl.json",
        ] {
            assert!(!d.path().join(p).exists(), "{p}");
        }
        // Valid content, other kinds, and an unchecked vault go through.
        v.create_bytes("data.json", b"[1]").unwrap();
        v.copy("ok.json", "ok2.json").unwrap();
        v.rename("draft.md", "draft.txt").unwrap();
        v.set_validate(false);
        v.rename("draft.txt", "draft.canvas").unwrap();
    }

    #[test]
    fn a_file_in_place_of_a_folder_is_named_as_the_problem() {
        let (_d, v) = vault();
        v.create("note.md", "x").unwrap();
        v.create("a.md", "a").unwrap();
        for e in [
            v.create("note.md/child.md", "y").unwrap_err(),
            v.write("note.md/child.md", "y", None).unwrap_err(),
            v.create_bytes("note.md/pic.png", b"y").unwrap_err(),
            v.mkdir("note.md/sub").unwrap_err(),
            v.rename("a.md", "note.md/a.md").unwrap_err(),
        ] {
            assert!(
                matches!(&e, Error::InvalidPath(m) if m.contains("is a file")),
                "{e}"
            );
        }
    }

    #[test]
    #[cfg(unix)]
    fn an_unchecked_rename_into_another_kind_never_reads_the_file() {
        use std::os::unix::fs::PermissionsExt;
        // SAFETY: geteuid has no preconditions.
        if unsafe { libc::geteuid() } == 0 {
            return; // root reads any file, so an unreadable one can't be made here
        }
        let (d, v) = vault();
        let clip = d.path().join("clip.mov");
        fs::write(&clip, "frames").unwrap();
        fs::set_permissions(&clip, fs::Permissions::from_mode(0o000)).unwrap();
        // Reading it would fail: the rename must not read it.
        v.rename("clip.mov", "clip.canvas").unwrap();
        fs::set_permissions(
            d.path().join("clip.canvas"),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
    }
}
