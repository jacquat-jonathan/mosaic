//! Incremental SQLite index of a vault: files, links, tags and full text (FTS5). It lives in
//! `~/Library/Caches/mosaic/<vault-hash>/index.db`, never inside the vault, and can always be rebuilt
//! from the files.

use crate::error::{Error, Result};
use crate::kind::FileKind;
use crate::links::{FileSet, file_name, link_key};
use crate::parse::{self, LinkKind, Parsed};
use crate::vault::{Entry, Vault, hash_bytes};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

mod similar;
pub use similar::{MAX_SIMILAR, SimilarNote};

/// The searchable text kept per file; links, tags and tasks are read from the whole file.
const MAX_INDEXED_BYTES: usize = 2 * 1024 * 1024;
/// Text files above this size are listed but not read at all (counted as `too_large`).
const MAX_READ_BYTES: u64 = 32 * 1024 * 1024;
/// Bump when the tables or what's extracted from files change: the index is then rebuilt from scratch.
/// 2: Excalidraw text only, canvas backlink context, chart data files as embeds.
/// 3: frontmatter properties as JSON (`files.props`), for queries.
/// 4: checkbox tasks (`tasks`), for task queries.
/// 5: escaped-pipe aliases in tables, anchor links, fences in list items, byte order marks.
/// 6: substring search for CJK text (`fts_cjk`).
/// 7: tags folded to lower case in Rust (`tags.key`), for non-ASCII tags.
/// 8: link keys are NFC lower case (`links::link_key`), so an NFC link finds an NFD name.
/// 9: PDF text (pages separated by `pdf_text::PAGE_BREAK`), and `fts_vocab` for similar notes.
/// 10: audio and video files have kinds of their own (`audio`, `video`). A sync only looks again
///     at files whose size or time changed, so their rows would have stayed `other` for
///     `kind:` queries.
const SCHEMA_VERSION: i64 = 10;

pub struct Index {
    conn: Connection,
    /// Cached file set, with the database's `data_version` it was read at (another connection's
    /// commit changes it, so a reader notices the writer's changes).
    files: RwLock<Option<(i64, Arc<FileSet>)>>,
    /// The database file, when not in memory (lets the workspace open a read-only twin).
    path: Option<PathBuf>,
}

#[derive(Debug, Default, Clone, Serialize, PartialEq)]
pub struct SyncStats {
    pub indexed: usize,
    pub removed: usize,
    pub unchanged: usize,
    /// Files and folders that couldn't be read: kept as they were in the index (a folder) or
    /// listed without their content (a file), and tried again on the next sync.
    pub unreadable: usize,
    /// Text files too large to read: listed, but their content, links, tags and tasks aren't indexed.
    pub too_large: usize,
}

/// What `Index::ranked` found: the FTS query, the CJK substrings and the hits with their rowids.
struct Ranked {
    text_query: Option<String>,
    cjk: Vec<String>,
    hits: Vec<(i64, SearchHit)>,
}

/// What `Index::index_entry` did with a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Indexed {
    /// The index already held this content; nothing was rewritten.
    Unchanged,
    /// The file's rows were written (or removed, for a file that vanished).
    Written,
    /// A text file that couldn't be read: listed by name only, to be tried again.
    Unreadable,
}

/// Files indexed per transaction in a sync: a write waits for one batch at most, not the walk.
pub(crate) const SYNC_BATCH: usize = 250;

/// A sync worked out from a vault listing and what the index holds, applied in batches.
pub(crate) struct SyncPlan {
    changed: Vec<Entry>,
    removed: Vec<String>,
    pub(crate) total: usize,
    pub(crate) stats: SyncStats,
}

pub(crate) struct SyncBatch<'a> {
    /// Files dealt with before this batch (unchanged ones count as done).
    pub(crate) done: usize,
    pub(crate) changed: &'a [Entry],
    pub(crate) removed: &'a [String],
}

impl SyncPlan {
    pub(crate) fn new(vault: &Vault, known: HashMap<String, (u64, u64)>) -> Result<Self> {
        let (entries, skipped) = vault.list_checked("", true)?;
        let entries: Vec<Entry> = entries.into_iter().filter(|e| !e.is_dir).collect();
        let present: HashSet<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        // What couldn't be read is not gone: its rows stay until it can be read again.
        let unreadable = |p: &str| {
            skipped.iter().any(|s| {
                p == s
                    || p.strip_prefix(s.as_str())
                        .is_some_and(|r| r.starts_with('/'))
            })
        };
        let removed: Vec<String> = known
            .keys()
            .filter(|p| !present.contains(p.as_str()) && !unreadable(p))
            .cloned()
            .collect();
        let total = entries.len();
        let too_large = entries.iter().filter(|e| too_large(e)).count();
        let changed: Vec<Entry> = entries
            .into_iter()
            .filter(|e| known.get(&e.path) != Some(&(e.mtime, e.size)))
            .collect();
        let stats = SyncStats {
            indexed: changed.len(),
            removed: removed.len(),
            unchanged: total - changed.len(),
            unreadable: skipped.len(),
            too_large,
        };
        Ok(SyncPlan {
            changed,
            removed,
            total,
            stats,
        })
    }

    /// The batches in order; removals ride along with the first one.
    pub(crate) fn batches(&self) -> Vec<SyncBatch<'_>> {
        let mut out = Vec::new();
        let mut done = self.stats.unchanged;
        let mut chunks = self.changed.chunks(SYNC_BATCH).peekable();
        if chunks.peek().is_none() && !self.removed.is_empty() {
            out.push(SyncBatch {
                done,
                changed: &[],
                removed: &self.removed,
            });
        }
        for (i, chunk) in chunks.enumerate() {
            out.push(SyncBatch {
                done,
                changed: chunk,
                removed: if i == 0 { &self.removed } else { &[] },
            });
            done += chunk.len();
        }
        out
    }
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SearchHit {
    pub path: String,
    pub title: String,
    /// Matching excerpt; matched terms are wrapped in U+E000 and U+E001 (private-use characters, so
    /// a `**` already in the note isn't taken for a match). See `SearchHit::snippet_marked`.
    pub snippet: String,
    pub score: f64,
    /// For a PDF: the page (from 1) the snippet's first match is on. For a note's quote of a PDF
    /// (a highlight): the page its link points to, with `pdf`.
    pub page: Option<u32>,
    /// For a match inside a quote followed by a link to a PDF page (as in `<PDF> highlights.md`):
    /// the PDF's vault path, to open at `page`.
    pub pdf: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Backlink {
    pub source: String,
    pub line: usize,
    /// The source line containing the link.
    pub context: String,
    pub embed: bool,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct OutLink {
    pub target: String,
    /// Vault path the link resolves to, or `None` if the note doesn't exist yet.
    pub resolved: Option<String>,
    pub line: usize,
    pub embed: bool,
}

/// Every note and the links between them, for the graph view.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct LinkGraph {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct GraphNode {
    /// The note's vault path, or `missing:<target>` for a link to a note that doesn't exist yet
    /// (check `missing`, not the prefix: a file may be named like that).
    pub id: String,
    /// Vault path of the note; `None` when it is missing.
    pub path: Option<String>,
    pub title: String,
    pub missing: bool,
    /// The note's tags (frontmatter and inline, without `#`), each once whatever its case, as first
    /// written; empty for a missing note.
    #[serde(default)]
    pub tags: Vec<String>,
}

/// A link from one note to another (one edge however many times it links).
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Hash, PartialOrd, Ord)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct GraphEdge {
    pub source: String,
    pub target: String,
}

/// Whether a Markdown link target is a URL (`https://…`, `mailto:…`) rather than a vault file.
fn is_url(target: &str) -> bool {
    target.split_once(':').is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
    })
}

/// Files that are nodes of the link graph: the kinds that hold links (attachments are left out).
fn is_graph_note(path: &str) -> bool {
    matches!(
        FileKind::of(Path::new(path)),
        FileKind::Markdown | FileKind::Canvas | FileKind::Excalidraw
    )
}

/// What a query can filter and sort on, for one file.
#[derive(Debug, Clone)]
pub struct NoteMeta {
    pub path: String,
    pub kind: String,
    pub title: String,
    /// Milliseconds since the Unix epoch.
    pub mtime: u64,
    /// Frontmatter as a JSON object (empty without frontmatter).
    pub props: serde_json::Value,
    pub tags: Vec<String>,
}

/// A checkbox task in a note, for task queries.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TaskMeta {
    pub path: String,
    pub line: usize,
    pub mark: char,
    pub text: String,
    pub depth: usize,
    pub parent: Option<usize>,
    pub due: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TagCount {
    pub tag: String,
    pub count: usize,
}

/// Retries an operation that SQLite refused because another process holds the database (up to ~5 s).
pub(crate) fn retry_busy<T>(mut f: impl FnMut() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    let mut tries = 0;
    loop {
        match f() {
            Err(rusqlite::Error::SqliteFailure(e, _))
                if tries < 50
                    && matches!(
                        e.code,
                        rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                    ) =>
            {
                tries += 1;
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            r => return r,
        }
    }
}

/// Opens a match in a search snippet.
pub const SNIPPET_OPEN: char = '\u{E000}';
/// Closes a match in a search snippet.
pub const SNIPPET_CLOSE: char = '\u{E001}';

impl SearchHit {
    /// The snippet with its matches wrapped in `open` and `close` (`**` for a terminal or an agent).
    pub fn snippet_marked(&self, open: &str, close: &str) -> String {
        self.snippet
            .replace(SNIPPET_OPEN, open)
            .replace(SNIPPET_CLOSE, close)
    }
}

/// Chinese, Japanese and Korean text, which isn't split into words by spaces: searched as
/// substrings in `fts_cjk` rather than by word prefix.
fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(c,
            '\u{2E80}'..='\u{9FFF}' | '\u{AC00}'..='\u{D7AF}' | '\u{F900}'..='\u{FAFF}'
            | '\u{FF66}'..='\u{FF9F}' | '\u{20000}'..='\u{3134F}')
    })
}

/// Whether SQLite finds the database file damaged (not a busy or locked one).
fn damaged(conn: &Connection) -> bool {
    use rusqlite::ErrorCode::{DatabaseCorrupt, NotADatabase};
    match conn.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0)) {
        Ok(result) => result != "ok",
        Err(rusqlite::Error::SqliteFailure(f, _)) => {
            matches!(f.code, DatabaseCorrupt | NotADatabase)
        }
        Err(_) => false,
    }
}

/// Removes an index database and its WAL and shared-memory files.
fn remove_db(db: &Path) -> Result<()> {
    for suffix in ["", "-wal", "-shm"] {
        let path = PathBuf::from(format!("{}{suffix}", db.display()));
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(Error::io(path.display().to_string(), e)),
        }
    }
    Ok(())
}

fn sql_err(e: rusqlite::Error) -> Error {
    Error::Io {
        path: "index".into(),
        source: std::io::Error::other(e.to_string()),
    }
}

pub fn default_db_path(vault_root: &Path) -> Option<PathBuf> {
    let hash = hash_bytes(vault_root.to_string_lossy().as_bytes());
    Some(
        crate::settings::cache_dir()?
            .join(&hash[..16])
            .join("index.db"),
    )
}

/// Content extracted from a file for the index.
struct Extracted {
    title: String,
    body: String,
    parsed: Parsed,
    /// Backlink context for each of `parsed.links`, for files without meaningful lines (canvases,
    /// drawings). Empty: the context is the source line the link is on.
    contexts: Vec<String>,
}

fn extract(path: &str, kind: FileKind, text: &str) -> Extracted {
    match kind {
        FileKind::Markdown => {
            let parsed = parse::parse(text);
            Extracted {
                title: parse::title(&parsed, path),
                body: parsed.body.clone(),
                parsed,
                contexts: Vec::new(),
            }
        }
        FileKind::Canvas => extract_canvas(path, text),
        FileKind::Excalidraw => extract_excalidraw(path, text),
        FileKind::Json if path.to_lowercase().ends_with(".vl.json") => {
            extract_vega_lite(path, text)
        }
        _ => Extracted {
            title: crate::links::file_name(path).to_string(),
            body: text.to_string(),
            parsed: Parsed::default(),
            contexts: Vec::new(),
        },
    }
}

/// A text file too large to read for the index.
fn too_large(e: &Entry) -> bool {
    e.kind.is_some_and(|k| k.is_text()) && e.size > MAX_READ_BYTES
}

/// An embed found outside Markdown (a canvas file card, a chart's data file).
fn embed_link(kind: LinkKind, target: &str, heading: Option<String>, line: usize) -> parse::Link {
    parse::Link {
        kind,
        target: target.to_string(),
        heading,
        block: None,
        alias: None,
        embed: true,
        line,
        target_range: (0, 0),
        link_range: (0, 0),
    }
}

/// Excalidraw: only the text of text elements is searchable (not the JSON around it). An element's
/// `link` (e.g. `[[Note]]`, as Obsidian's Excalidraw plugin writes) counts as a link from the drawing.
fn extract_excalidraw(path: &str, text: &str) -> Extracted {
    let mut body = String::new();
    let mut parsed = Parsed::default();
    let mut contexts = Vec::new();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
        let elements = v.get("elements").and_then(|e| e.as_array());
        for el in elements.into_iter().flatten() {
            if el.get("isDeleted").and_then(|d| d.as_bool()) == Some(true) {
                continue;
            }
            let label = el
                .get("originalText")
                .or_else(|| el.get("text"))
                .and_then(|t| t.as_str())
                .unwrap_or("");
            if el.get("type").and_then(|t| t.as_str()) == Some("text") && !label.is_empty() {
                body.push_str(label);
                body.push('\n');
            }
            if let Some(link) = el.get("link").and_then(|l| l.as_str()) {
                let context = if label.is_empty() {
                    "Linked element"
                } else {
                    label
                };
                for mut l in parse::parse(link).links {
                    l.line = 0;
                    parsed.links.push(l);
                    contexts.push(one_line(context));
                }
            }
        }
    }
    let name = crate::links::file_name(path);
    Extracted {
        title: name.strip_suffix(".excalidraw").unwrap_or(name).to_string(),
        body,
        parsed,
        contexts,
    }
}

/// Vega-Lite chart: every local `data.url` (top level or in layers, concats…) embeds that file,
/// resolved like a Markdown link (relative to the chart first). Remote URLs are ignored.
fn extract_vega_lite(path: &str, text: &str) -> Extracted {
    fn walk(v: &serde_json::Value, urls: &mut Vec<String>) {
        match v {
            serde_json::Value::Object(map) => {
                if let Some(url) = map
                    .get("data")
                    .and_then(|d| d.get("url"))
                    .and_then(|u| u.as_str())
                    && !url.contains("://")
                    && !url.starts_with("data:")
                    && !urls.iter().any(|u| u == url)
                {
                    urls.push(url.to_string());
                }
                map.values().for_each(|c| walk(c, urls));
            }
            serde_json::Value::Array(items) => items.iter().for_each(|c| walk(c, urls)),
            _ => {}
        }
    }
    let mut parsed = Parsed::default();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
        let mut urls = Vec::new();
        walk(&v, &mut urls);
        for url in urls {
            let quoted = serde_json::to_string(&url).unwrap_or_default();
            let line = text
                .lines()
                .position(|l| l.contains(&quoted))
                .map_or(0, |i| i + 1);
            parsed
                .links
                .push(embed_link(LinkKind::Markdown, &url, None, line));
        }
    }
    Extracted {
        title: crate::links::file_name(path).to_string(),
        body: text.to_string(),
        parsed,
        contexts: Vec::new(),
    }
}

/// Collapses a card's text to one trimmed line, short enough for the Backlinks panel.
fn one_line(text: &str) -> String {
    let joined = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match joined.char_indices().nth(200) {
        Some((i, _)) => format!("{}…", &joined[..i]),
        None => joined,
    }
}

/// JSON Canvas: text nodes are searchable text (and can hold links); file nodes link to their file.
fn extract_canvas(path: &str, text: &str) -> Extracted {
    let mut body = String::new();
    let mut parsed = Parsed::default();
    let mut contexts = Vec::new();
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(text) {
        for node in v
            .get("nodes")
            .and_then(|n| n.as_array())
            .into_iter()
            .flatten()
        {
            match node.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(t) = node.get("text").and_then(|t| t.as_str()) {
                        let inner = parse::parse(t);
                        let card_lines: Vec<&str> = t.lines().collect();
                        for mut l in inner.links {
                            // The card line holding the link; the card's first line if it's unknown.
                            let at = l.line.max(1) - 1;
                            let line = card_lines
                                .get(at)
                                .or(card_lines.first())
                                .copied()
                                .unwrap_or("");
                            contexts.push(one_line(line));
                            l.line = 0;
                            parsed.links.push(l);
                        }
                        parsed.tags.extend(inner.tags);
                        body.push_str(t);
                        body.push('\n');
                    }
                }
                Some("file") => {
                    if let Some(f) = node.get("file").and_then(|t| t.as_str()) {
                        let heading = node
                            .get("subpath")
                            .and_then(|s| s.as_str())
                            .map(|s| s.trim_start_matches('#').to_string());
                        parsed.links.push(embed_link(LinkKind::Wiki, f, heading, 0));
                        contexts.push("File card".to_string());
                    }
                }
                Some("group") => {
                    if let Some(l) = node.get("label").and_then(|t| t.as_str()) {
                        body.push_str(l);
                        body.push('\n');
                    }
                }
                Some("link") => {
                    if let Some(u) = node.get("url").and_then(|t| t.as_str()) {
                        body.push_str(u);
                        body.push('\n');
                    }
                }
                _ => {}
            }
        }
    }
    let name = crate::links::file_name(path);
    Extracted {
        title: name.strip_suffix(".canvas").unwrap_or(name).to_string(),
        body,
        parsed,
        contexts,
    }
}

/// Builds an FTS5 query: every term must match (prefix match), quoted phrases stay phrases.
fn fts_query(q: &str) -> Option<String> {
    let mut parts = Vec::new();
    let mut rest = q.trim();
    while !rest.is_empty() {
        if let Some(stripped) = rest.strip_prefix('"') {
            let end = stripped.find('"').unwrap_or(stripped.len());
            let phrase = stripped[..end].replace('"', "");
            if !phrase.trim().is_empty() {
                parts.push(format!("\"{}\"", phrase.trim()));
            }
            rest = stripped.get(end + 1..).unwrap_or("").trim_start();
        } else {
            let end = rest.find(char::is_whitespace).unwrap_or(rest.len());
            // Quoted whole, FTS5 splits the term the way it split the note: `report.pdf` is the
            // phrase `report pdf`. A term with nothing to match (only punctuation) is left out, and
            // one ending in punctuation (`C++`, `C#`) is a whole word, not a prefix.
            let term = rest[..end].replace('"', "");
            if term.chars().any(char::is_alphanumeric) {
                let prefix = term.ends_with(char::is_alphanumeric);
                parts.push(format!("\"{term}\"{}", if prefix { "*" } else { "" }));
            }
            rest = rest[end..].trim_start();
        }
    }
    (!parts.is_empty()).then(|| parts.join(" "))
}

/// The byte offset in `body` of a snippet's first match. A snippet is a verbatim run of the
/// body, with match markers added and `…` at a cut end.
fn match_offset(body: &str, snippet: &str) -> Option<usize> {
    let first = snippet.find(SNIPPET_OPEN)?;
    let plain = |s: &str| s.replace([SNIPPET_OPEN, SNIPPET_CLOSE], "");
    let mut candidates = vec![(snippet, first)];
    if let Some(rest) = snippet.strip_prefix('…')
        && first >= '…'.len_utf8()
    {
        let rest = rest.strip_suffix('…').unwrap_or(rest);
        candidates.insert(0, (rest, first - '…'.len_utf8()));
    }
    let trimmed_end = snippet.strip_suffix('…').unwrap_or(snippet);
    candidates.push((trimmed_end, first));
    candidates
        .into_iter()
        .find_map(|(s, first)| body.find(&plain(s)).map(|at| at + first))
}

/// For a position inside a Markdown quote (`> …` lines): the PDF page link on the first line after
/// the quote, as `<PDF> highlights.md` writes it (`[[Paper.pdf#page=3|p. 3]]`): (target as
/// written, whether it is a Markdown link, page).
fn quoted_pdf_page(body: &str, at: usize) -> Option<(String, bool, u32)> {
    let start = body.get(..at)?.rfind('\n').map_or(0, |i| i + 1);
    let mut lines = body[start..].lines();
    if !lines.next()?.trim_start().starts_with('>') {
        return None;
    }
    let after = lines.find(|l| !l.trim_start().starts_with('>'))?;
    parse::parse(after).links.into_iter().find_map(|l| {
        let page = l
            .heading
            .as_deref()?
            .strip_prefix("page=")?
            .trim()
            .parse::<u32>()
            .ok()
            .filter(|&p| p > 0)?;
        l.target
            .to_lowercase()
            .ends_with(".pdf")
            .then(|| (l.target.clone(), l.kind == LinkKind::Markdown, page))
    })
}

/// Extracted PDF text by vault path, read before a write transaction.
type PdfTexts = HashMap<String, String>;

/// The searchable text of a PDF (empty when too large, unreadable or without a text layer).
fn pdf_body(vault: &Vault, e: &Entry) -> String {
    if e.size > crate::pdf_text::MAX_PDF_BYTES {
        return String::new();
    }
    match vault.read_bytes(&e.path) {
        Ok(bytes) => crate::pdf_text::extract(bytes),
        Err(_) => String::new(),
    }
}

/// The text of the PDFs among `entries`, read a few at a time in parallel.
fn pdf_texts(vault: &Vault, entries: Vec<&Entry>) -> PdfTexts {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};
    let pdfs: Vec<&Entry> = entries
        .into_iter()
        .filter(|e| !e.is_dir && e.kind == Some(FileKind::Pdf))
        .collect();
    let out = Mutex::new(PdfTexts::new());
    if pdfs.is_empty() {
        return PdfTexts::new();
    }
    let next = AtomicUsize::new(0);
    let workers = std::thread::available_parallelism()
        .map_or(2, |n| n.get())
        .clamp(1, 4)
        .min(pdfs.len());
    std::thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(e) = pdfs.get(i) else { break };
                    let text = pdf_body(vault, e);
                    if let Ok(mut out) = out.lock() {
                        out.insert(e.path.clone(), text);
                    }
                }
            });
        }
    });
    out.into_inner().unwrap_or_default()
}

impl Index {
    /// Opens (creating if needed) the index for a vault at its default cache location.
    pub fn open_for(vault: &Vault) -> Result<Self> {
        let db = default_db_path(vault.root())
            .ok_or_else(|| Error::Invalid("HOME is not set".into()))?;
        Self::open_at(&db)
    }

    pub fn open_at(db: &Path) -> Result<Self> {
        if let Some(dir) = db.parent() {
            std::fs::create_dir_all(dir).map_err(|e| Error::io(dir.display().to_string(), e))?;
        }
        let (mut index, reset) = match Self::init(Connection::open(db).map_err(sql_err)?) {
            Ok(opened) => opened,
            // A damaged database (a full disk, a cleaner that removed the WAL) is only a cache
            // of the vault: start a new one instead of failing on every open.
            Err(e) => {
                if !damaged(&Connection::open(db).map_err(sql_err)?) {
                    return Err(e);
                }
                remove_db(db)?;
                Self::init(Connection::open(db).map_err(sql_err)?)?
            }
        };
        index.path = Some(db.to_path_buf());
        if reset {
            // Other processes' freshness leases describe tables that are gone.
            index.invalidate_watch();
        }
        Ok(index)
    }

    /// Starts a new database file when this one is damaged; true when it did. Reopen readers.
    pub(crate) fn recover(&mut self) -> Result<bool> {
        let Some(db) = self.path.clone() else {
            return Ok(false);
        };
        if !damaged(&self.conn) {
            return Ok(false);
        }
        // The damaged connection stays usable as it is until the new file is open; it keeps the
        // removed file's data until it's dropped.
        remove_db(&db)?;
        *self = Self::open_at(&db)?;
        Ok(true)
    }

    /// A second, read-only connection to the same database. With WAL it reads the last committed
    /// state while a sync is writing, so search and backlinks don't wait for a long sync.
    /// Where the app's watcher says it's keeping this index current (see `mark_watched`).
    fn heartbeat_path(&self) -> Option<PathBuf> {
        let db = self.path.as_ref()?;
        Some(db.with_extension("db.watched"))
    }

    /// Invalidation epoch shared with other app/CLI processes. Heartbeats include this token;
    /// an old watcher cannot resurrect freshness after another process fails to update the index.
    pub(crate) fn freshness_token(&self) -> Result<String> {
        let Some(db) = &self.path else {
            return Ok(String::new());
        };
        let path = db.with_extension("db.dirty");
        match std::fs::read_to_string(&path) {
            Ok(token) => Ok(token),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
            Err(e) => Err(Error::io("index freshness", e)),
        }
    }

    pub(crate) fn clear_watch(&self) {
        if let Some(path) = self.heartbeat_path() {
            let _ = std::fs::remove_file(path);
        }
    }

    pub(crate) fn invalidate_watch(&self) {
        self.clear_watch();
        if let Some(db) = &self.path {
            let _ = self.write_marker(
                &db.with_extension("db.dirty"),
                &uuid::Uuid::new_v4().to_string(),
            );
        }
    }

    fn write_marker(&self, path: &Path, token: &str) -> std::io::Result<()> {
        use std::io::Write;
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().expect("index parent"))?;
        tmp.write_all(token.as_bytes())?;
        tmp.persist(path).map_err(|e| e.error)?;
        Ok(())
    }

    pub(crate) fn mark_watched_token(&self, token: &str) -> Result<()> {
        if self.freshness_token()? != token {
            return Err(Error::Invalid("index requires reconciliation".into()));
        }
        if let Some(p) = self.heartbeat_path() {
            self.write_marker(&p, token)
                .map_err(|e| Error::io("index heartbeat", e))?;
        }
        Ok(())
    }

    /// Whether a watcher marked this index within `age`, with the current invalidation epoch.
    pub fn watched_within(&self, age: std::time::Duration) -> bool {
        let Some(path) = self.heartbeat_path() else {
            return false;
        };
        let fresh = std::fs::metadata(&path)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|e| e < age);
        fresh
            && std::fs::read_to_string(path)
                .ok()
                .zip(self.freshness_token().ok())
                .is_some_and(|(watched, current)| watched == current)
    }

    /// `None` for an in-memory index.
    pub fn open_reader(&self) -> Option<Self> {
        let path = self.path.as_ref()?;
        let conn = Connection::open_with_flags(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .ok()?;
        conn.busy_timeout(std::time::Duration::from_secs(5)).ok()?;
        Some(Index {
            conn,
            files: RwLock::new(None),
            path: Some(path.clone()),
        })
    }

    pub fn in_memory() -> Result<Self> {
        Ok(Self::init(Connection::open_in_memory().map_err(sql_err)?)?.0)
    }

    /// Opens the schema; true when the tables were (re)created.
    fn init(mut conn: Connection) -> Result<(Self, bool)> {
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(sql_err)?;
        // Switching to WAL needs the file to itself for a moment: wait while another process has it.
        retry_busy(|| conn.pragma_update(None, "journal_mode", "WAL")).map_err(sql_err)?;
        conn.pragma_update(None, "synchronous", "NORMAL")
            .map_err(sql_err)?;
        // Check and create the schema in one IMMEDIATE transaction, so the app and the CLI opening
        // a new (or outdated) index at the same moment can't drop each other's tables.
        // (The busy timeout covers BEGIN IMMEDIATE: it waits for the other process.)
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let version: i64 = tx
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .map_err(sql_err)?;
        if version > SCHEMA_VERSION {
            // Dropping it would empty the index under the newer Mosaic that uses it.
            return Err(Error::Invalid(format!(
                "the search index was made by a newer Mosaic (version {version}); update this one"
            )));
        }
        let reset = version != SCHEMA_VERSION;
        if reset {
            tx.execute_batch(
                "DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS links; DROP TABLE IF EXISTS tags; DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS fts_cjk; DROP TABLE IF EXISTS fts_paths; DROP TABLE IF EXISTS tasks; DROP TABLE IF EXISTS fts_vocab;",
            )
            .map_err(sql_err)?;
        }
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS files (
                path TEXT PRIMARY KEY, kind TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
                hash TEXT, title TEXT NOT NULL, aliases TEXT NOT NULL DEFAULT '[]', props TEXT NOT NULL DEFAULT '{}');
             CREATE TABLE IF NOT EXISTS links (
                src TEXT NOT NULL, target TEXT NOT NULL, key TEXT NOT NULL, heading TEXT, alias TEXT,
                embed INTEGER NOT NULL, markdown INTEGER NOT NULL, line INTEGER NOT NULL, context TEXT NOT NULL);
             CREATE INDEX IF NOT EXISTS links_key ON links(key);
             CREATE INDEX IF NOT EXISTS links_src ON links(src);
             CREATE TABLE IF NOT EXISTS tags (path TEXT NOT NULL, tag TEXT NOT NULL, key TEXT NOT NULL);
             CREATE INDEX IF NOT EXISTS tags_key ON tags(key);
             CREATE INDEX IF NOT EXISTS tags_path ON tags(path);
             CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(path, title, body, tokenize = 'unicode61 remove_diacritics 2');
             CREATE TABLE IF NOT EXISTS fts_paths (rowid INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
             CREATE VIRTUAL TABLE IF NOT EXISTS fts_cjk USING fts5(body, tokenize = 'trigram');
             CREATE VIRTUAL TABLE IF NOT EXISTS fts_vocab USING fts5vocab(fts, row);
             CREATE TABLE IF NOT EXISTS tasks (
                path TEXT NOT NULL, line INTEGER NOT NULL, mark TEXT NOT NULL, text TEXT NOT NULL,
                depth INTEGER NOT NULL, parent INTEGER, due TEXT);
             CREATE INDEX IF NOT EXISTS tasks_path ON tasks(path, line);",
        )
        .map_err(sql_err)?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)
            .map_err(sql_err)?;
        tx.commit().map_err(sql_err)?;
        Ok((
            Index {
                conn,
                files: RwLock::new(None),
                path: None,
            },
            reset,
        ))
    }

    fn invalidate(&self) {
        *self.files.write().expect("fileset lock") = None;
    }

    /// Every indexed path plus aliases, for link resolution. Notes are read by path (byte order), so
    /// where notes share an alias the first note by path wins, whatever order they were indexed in.
    pub fn file_set(&self) -> Result<Arc<FileSet>> {
        let version: i64 = self
            .conn
            .pragma_query_value(None, "data_version", |r| r.get(0))
            .map_err(sql_err)?;
        if let Some((v, fs)) = self.files.read().expect("fileset lock").as_ref()
            && *v == version
        {
            return Ok(fs.clone());
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path, aliases FROM files ORDER BY path")
            .map_err(sql_err)?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(sql_err)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_err)?;
        let mut aliases = Vec::new();
        for (path, json) in &rows {
            for a in serde_json::from_str::<Vec<String>>(json).unwrap_or_default() {
                aliases.push((a, path.clone()));
            }
        }
        let fs = Arc::new(FileSet::new(
            rows.iter().map(|(p, _)| p.as_str()),
            aliases.iter().map(|(a, p)| (a.as_str(), p.as_str())),
        ));
        *self.files.write().expect("fileset lock") = Some((version, fs.clone()));
        Ok(fs)
    }

    /// Brings the index in line with the vault: re-indexes new or changed files (by mtime and size)
    /// and forgets deleted ones. `progress(done, total)` is called periodically.
    pub fn sync(
        &mut self,
        vault: &Vault,
        mut progress: impl FnMut(usize, usize),
    ) -> Result<SyncStats> {
        let plan = SyncPlan::new(vault, self.known_files()?)?;
        let mut stats = plan.stats.clone();
        for batch in plan.batches() {
            progress(batch.done, plan.total);
            stats.unreadable += self.apply_sync(vault, batch.changed, batch.removed)?;
        }
        progress(plan.total, plan.total);
        Ok(stats)
    }

    /// What the index holds: path → (mtime, size), to tell changed files from unchanged ones.
    pub(crate) fn known_files(&self) -> Result<HashMap<String, (u64, u64)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT path, mtime, size FROM files")
            .map_err(sql_err)?;
        stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (r.get::<_, i64>(1)? as u64, r.get::<_, i64>(2)? as u64),
            ))
        })
        .map_err(sql_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_err)
    }

    /// One batch of a sync, in one transaction: indexes `changed` (as they are now: a file
    /// changed or deleted since the plan is stat'ed again) and forgets `removed`.
    pub(crate) fn apply_sync(
        &mut self,
        vault: &Vault,
        changed: &[Entry],
        removed: &[String],
    ) -> Result<usize> {
        // PDF text is read first: extraction can take seconds, the write lock must not wait on it.
        let pdfs = pdf_texts(vault, changed.iter().collect());
        // IMMEDIATE: take the write lock up front. A deferred transaction that later upgrades gets
        // "database is locked" at once (no busy wait) when another process wrote in between.
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let mut unreadable = 0;
        for e in changed {
            match vault.stat(&e.path) {
                // Sync and full rebuilds re-extract every file they're given, unchanged or not.
                Ok(now) if !now.is_dir => {
                    if Self::index_entry(&tx, vault, &now, true, &pdfs)? == Indexed::Unreadable {
                        unreadable += 1;
                    }
                }
                Ok(_) | Err(Error::NotFound(_)) | Err(Error::InvalidPath(_)) => {
                    Self::delete_rows(&tx, &e.path)?
                }
                Err(error) => return Err(error),
            }
        }
        // The plan listed these as gone, but a file can come back between the listing and this
        // batch (a checkout, a delete-then-create save) and be indexed by the watcher meanwhile.
        // Only a path its folder lists again under that exact name counts as back: on a
        // case-insensitive disk `ideas.md` still stats after a rename to `Ideas.md`, and an
        // excluded file still stats but isn't listed.
        let mut listings: HashMap<String, HashMap<String, Entry>> = HashMap::new();
        for path in removed {
            let parent = path.rsplit_once('/').map_or("", |(p, _)| p).to_string();
            if !listings.contains_key(&parent) {
                let listed = match vault.list(&parent, false) {
                    Ok(entries) => entries
                        .into_iter()
                        .filter(|e| !e.is_dir)
                        .map(|e| (e.path.clone(), e))
                        .collect(),
                    Err(Error::NotFound(_)) | Err(Error::InvalidPath(_)) => HashMap::new(),
                    Err(error) => return Err(error),
                };
                listings.insert(parent.clone(), listed);
            }
            match listings[&parent].get(path) {
                Some(now) => {
                    Self::index_entry(&tx, vault, now, true, &pdfs)?;
                }
                None => Self::delete_rows(&tx, path)?,
            }
        }
        tx.commit().map_err(sql_err)?;
        self.invalidate();
        Ok(unreadable)
    }

    /// The text of the PDFs at or under `path` that the index doesn't hold as they are now (by
    /// size and mtime), read before `update_path` takes the write lock.
    fn changed_pdf_texts(&self, vault: &Vault, path: &str) -> Result<PdfTexts> {
        let Ok(norm) = crate::vault::normalize(path) else {
            return Ok(PdfTexts::new());
        };
        let spelled = vault.spelled(&norm).unwrap_or(norm);
        let entries = match vault.stat(&spelled) {
            Ok(e) if e.is_dir => vault.list(&spelled, true).unwrap_or_default(),
            Ok(e) => vec![e],
            Err(_) => return Ok(PdfTexts::new()),
        };
        let mut stmt = self
            .conn
            .prepare_cached("SELECT size, mtime FROM files WHERE path = ?1")
            .map_err(sql_err)?;
        let mut stale = Vec::new();
        for e in &entries {
            if e.is_dir || e.kind != Some(FileKind::Pdf) {
                continue;
            }
            let stored: Option<(i64, i64)> = stmt
                .query_row([&e.path], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(sql_err)?;
            if stored != Some((e.size as i64, e.mtime as i64)) {
                stale.push(e);
            }
        }
        Ok(pdf_texts(vault, stale))
    }

    /// Re-indexes one path after a change (or forgets it if it no longer exists).
    pub fn update_path(&mut self, vault: &Vault, path: &str) -> Result<()> {
        let pdfs = self.changed_pdf_texts(vault, path)?;
        // IMMEDIATE: take the write lock up front. A deferred transaction that later upgrades gets
        // "database is locked" at once (no busy wait) when another process wrote in between.
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        let mut changed = false;
        // Rows are keyed by the spelling the vault lists. On a case-insensitive volume `plan.md`
        // still opens `Plan.md` after a case-only rename, so rows under another spelling of the
        // same path are forgotten rather than indexed again.
        let (path, spelled) = match crate::vault::normalize(path) {
            Ok(norm) => {
                let spelled = vault.spelled(&norm).unwrap_or_else(|_| norm.clone());
                (norm, spelled)
            }
            Err(_) => (path.to_string(), path.to_string()),
        };
        if spelled != path {
            changed = true;
            Self::forget_tx(&tx, &path)?;
        }
        match vault.stat(&spelled) {
            Ok(e) if e.is_dir => {
                for child in vault
                    .list(&spelled, true)?
                    .into_iter()
                    .filter(|c| !c.is_dir)
                {
                    changed |=
                        Self::index_entry(&tx, vault, &child, false, &pdfs)? != Indexed::Unchanged;
                }
            }
            Ok(e) => {
                changed = Self::index_entry(&tx, vault, &e, false, &pdfs)? != Indexed::Unchanged;
            }
            Err(Error::NotFound(_)) | Err(Error::InvalidPath(_)) => {
                changed = true;
                Self::forget_tx(&tx, &spelled)?;
            }
            Err(e) => return Err(e),
        }
        tx.commit().map_err(sql_err)?;
        if changed {
            self.invalidate();
        }
        Ok(())
    }

    /// Forgets a path and, for a folder, everything under it, whatever is on disk now: after a
    /// move, the old name may still open the moved file (a case-only rename on macOS).
    pub fn forget(&mut self, path: &str) -> Result<()> {
        let tx = self
            .conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(sql_err)?;
        Self::forget_tx(&tx, path)?;
        tx.commit().map_err(sql_err)?;
        self.invalidate();
        Ok(())
    }

    fn forget_tx(tx: &rusqlite::Transaction, path: &str) -> Result<()> {
        Self::delete_rows(tx, path)?;
        // A folder: forget everything under it. Compared byte for byte: LIKE would ignore letter
        // case (`daily/` would take `Daily/x.md`, another folder on a case-sensitive volume) and
        // take `_` and `%` in names for wildcards.
        let prefix = format!("{path}/");
        let children: Vec<String> = {
            let mut stmt = tx
                .prepare("SELECT path FROM files WHERE substr(path, 1, length(?1)) = ?1")
                .map_err(sql_err)?;
            stmt.query_map([prefix], |r| r.get(0))
                .map_err(sql_err)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_err)?
        };
        for c in children {
            Self::delete_rows(tx, &c)?;
        }
        Ok(())
    }

    fn delete_rows(tx: &rusqlite::Transaction, path: &str) -> Result<()> {
        for sql in [
            "DELETE FROM files WHERE path = ?1",
            "DELETE FROM links WHERE src = ?1",
            "DELETE FROM tags WHERE path = ?1",
            "DELETE FROM tasks WHERE path = ?1",
            "DELETE FROM fts WHERE rowid = (SELECT rowid FROM fts_paths WHERE path = ?1)",
            "DELETE FROM fts_cjk WHERE rowid = (SELECT rowid FROM fts_paths WHERE path = ?1)",
            "DELETE FROM fts_paths WHERE path = ?1",
        ] {
            tx.execute(sql, [path]).map_err(sql_err)?;
        }
        Ok(())
    }

    /// Indexes one file. Unless `force`, a file whose content the index already holds (an app save
    /// followed by its watcher event, or a folder event over unchanged files) is left as is
    /// (`Indexed::Unchanged`). A text file that couldn't be read is listed by name only, with an
    /// mtime no file has, so the next sync tries it again (`Indexed::Unreadable`).
    fn index_entry(
        tx: &rusqlite::Transaction,
        vault: &Vault,
        e: &Entry,
        force: bool,
        pdfs: &PdfTexts,
    ) -> Result<Indexed> {
        // Rows are keyed by the spelling the vault lists, never by a caller's variant of it.
        debug_assert_eq!(
            vault.spelled(&e.path).ok().as_deref(),
            Some(e.path.as_str()),
            "index row not spelled as on disk"
        );
        let kind = e.kind.unwrap_or(FileKind::Other);
        let mut readable = true;
        let text = if kind.is_text() && !too_large(e) {
            // Invalid UTF-8 is a non-text file. An unreadable text file (no permission, an
            // iCloud file offline) must not stop the scan, nor be stored as indexed.
            match vault.read_bytes(&e.path) {
                Ok(bytes) => String::from_utf8(bytes).ok(),
                Err(Error::NotFound(_)) => {
                    Self::delete_rows(tx, &e.path)?;
                    return Ok(Indexed::Written);
                }
                Err(_) => {
                    readable = false;
                    None
                }
            }
        } else {
            None
        };
        let hash = text.as_ref().map(|t| hash_bytes(t.as_bytes()));
        let kind_name = serde_json::to_value(kind)
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        let stored: Option<(String, i64, i64, Option<String>)> = tx
            .query_row(
                "SELECT kind, size, mtime, hash FROM files WHERE path = ?1",
                [&e.path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .optional()
            .map_err(sql_err)?;
        if let Some((k, size, mtime, h)) = stored.filter(|_| !force && readable)
            && k == kind_name
            && h == hash
        {
            // Same content: what's extracted can't differ. Without text, same size and time.
            let same_stat = size == e.size as i64 && mtime == e.mtime as i64;
            if h.is_some() && !same_stat {
                tx.execute(
                    "UPDATE files SET size = ?2, mtime = ?3 WHERE path = ?1",
                    params![e.path, e.size as i64, e.mtime as i64],
                )
                .map_err(sql_err)?;
                return Ok(Indexed::Written);
            }
            if same_stat {
                return Ok(Indexed::Unchanged);
            }
        }
        Self::delete_rows(tx, &e.path)?;
        let name = crate::links::file_name(&e.path).to_string();
        let mut ex = match &text {
            Some(t) => extract(&e.path, kind, t),
            None => Extracted {
                title: name.clone(),
                // Normally read before the transaction (`pdf_texts`), so a slow PDF doesn't hold
                // the write lock; read here only for a file that wasn't expected.
                body: if kind == FileKind::Pdf {
                    pdfs.get(&e.path)
                        .cloned()
                        .unwrap_or_else(|| pdf_body(vault, e))
                } else {
                    String::new()
                },
                parsed: Parsed::default(),
                contexts: Vec::new(),
            },
        };
        if ex.body.len() > MAX_INDEXED_BYTES {
            let mut end = MAX_INDEXED_BYTES;
            while !ex.body.is_char_boundary(end) {
                end -= 1;
            }
            ex.body.truncate(end);
        }
        // Frontmatter as a JSON object (dates stay strings), for structured queries.
        let props = ex
            .parsed
            .frontmatter
            .as_deref()
            .and_then(|y| serde_norway::from_str::<serde_json::Value>(y).ok())
            .filter(serde_json::Value::is_object)
            .map_or_else(|| "{}".to_string(), |v| v.to_string());
        tx.execute(
            "INSERT INTO files (path, kind, size, mtime, hash, title, aliases, props) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                e.path,
                kind_name,
                e.size as i64,
                if readable { e.mtime as i64 } else { -1 },
                hash,
                ex.title,
                serde_json::to_string(&ex.parsed.aliases).unwrap_or_else(|_| "[]".into()),
                props,
            ],
        )
        .map_err(sql_err)?;
        let lines: Vec<&str> = text
            .as_deref()
            .map(|t| t.lines().collect())
            .unwrap_or_default();
        for (i, l) in ex.parsed.links.iter().enumerate() {
            let context = match ex.contexts.get(i) {
                Some(c) => c.as_str(),
                None if l.line > 0 => lines.get(l.line - 1).copied().unwrap_or(""),
                None => "",
            };
            tx.execute(
                "INSERT INTO links (src, target, key, heading, alias, embed, markdown, line, context) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    e.path,
                    l.target,
                    link_key(&l.target),
                    l.heading,
                    l.alias,
                    l.embed,
                    l.kind == LinkKind::Markdown,
                    l.line as i64,
                    context.trim(),
                ],
            )
            .map_err(sql_err)?;
        }
        for t in &ex.parsed.tags {
            tx.execute(
                "INSERT INTO tags (path, tag, key) VALUES (?1, ?2, ?3)",
                params![e.path, t, t.to_lowercase()],
            )
            .map_err(sql_err)?;
        }
        for t in &ex.parsed.tasks {
            tx.execute(
                "INSERT INTO tasks (path, line, mark, text, depth, parent, due) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    e.path,
                    t.line as i64,
                    t.mark.to_string(),
                    t.text,
                    t.depth as i64,
                    t.parent.map(|l| l as i64),
                    t.due,
                ],
            )
            .map_err(sql_err)?;
        }
        let searchable_path = e.path.replace(['/', '.', '-', '_'], " ");
        tx.execute(
            "INSERT INTO fts (path, title, body) VALUES (?1, ?2, ?3)",
            params![searchable_path, ex.title, ex.body],
        )
        .map_err(sql_err)?;
        let rowid = tx.last_insert_rowid();
        // The FTS path column is tokenized for matching; map its rowid back to the real path.
        tx.execute(
            "INSERT INTO fts_paths (rowid, path) VALUES (?1, ?2)",
            params![rowid, e.path],
        )
        .map_err(sql_err)?;
        if has_cjk(&ex.title) || has_cjk(&ex.body) {
            tx.execute(
                "INSERT INTO fts_cjk (rowid, body) VALUES (?1, ?2)",
                params![rowid, format!("{}\n{}", ex.title, ex.body)],
            )
            .map_err(sql_err)?;
        }
        Ok(if readable {
            Indexed::Written
        } else {
            Indexed::Unreadable
        })
    }

    /// Full-text search over path, title and content. Supports `tag:name` and `path:folder` filters.
    pub fn search(&self, query: &str, limit: usize) -> Result<Vec<SearchHit>> {
        let ranked = self.ranked(query, limit)?;
        let mut hits = Vec::with_capacity(ranked.hits.len());
        // Snippets only for the hits returned: one per match before the cut would cost most of
        // a broad search.
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT snippet(fts, 2, '{SNIPPET_OPEN}', '{SNIPPET_CLOSE}', '…', 14) FROM fts WHERE fts MATCH ?1 AND rowid = ?2"
            ))
            .map_err(sql_err)?;
        for (rowid, mut hit) in ranked.hits {
            if let Some(q) = &ranked.text_query {
                hit.snippet = stmt
                    .query_row(params![q, rowid], |r| r.get(0))
                    .optional()
                    .map_err(sql_err)?
                    .unwrap_or_default();
            } else if let Some(term) = ranked.cjk.first() {
                hit.snippet = self.substring_snippet(rowid, term)?;
            }
            if !hit.snippet.is_empty() {
                self.locate(rowid, &mut hit)?;
            }
            hits.push(hit);
        }
        Ok(hits)
    }

    /// Where a hit's first match is: its page in a PDF, or, inside a quote of a PDF page (a
    /// highlight), that PDF and page. Reads the file's text only for PDFs and notes that link to a
    /// PDF page.
    fn locate(&self, rowid: i64, hit: &mut SearchHit) -> Result<()> {
        let is_pdf = FileKind::of(Path::new(&hit.path)) == FileKind::Pdf;
        let sql = if is_pdf {
            "SELECT body FROM fts WHERE rowid = ?1"
        } else {
            "SELECT body FROM fts WHERE rowid = ?1 AND instr(lower(body), '.pdf#page=') > 0"
        };
        let body: Option<String> = self
            .conn
            .prepare_cached(sql)
            .map_err(sql_err)?
            .query_row([rowid], |r| r.get(0))
            .optional()
            .map_err(sql_err)?;
        let Some(body) = body else { return Ok(()) };
        let Some(at) = match_offset(&body, &hit.snippet) else {
            return Ok(());
        };
        if is_pdf {
            hit.page = Some(crate::pdf_text::page_at(&body, at));
        } else if let Some((target, markdown, page)) = quoted_pdf_page(&body, at) {
            let files = self.file_set()?;
            if let Some(pdf) = files.resolve(&target, Some(&hit.path), markdown)
                && FileKind::of(Path::new(&pdf)) == FileKind::Pdf
            {
                hit.pdf = Some(pdf);
                hit.page = Some(page);
            }
        }
        Ok(())
    }

    /// A snippet around the first place `term` occurs in a file's text, for substring matches.
    fn substring_snippet(&self, rowid: i64, term: &str) -> Result<String> {
        let body: Option<String> = self
            .conn
            .query_row("SELECT body FROM fts WHERE rowid = ?1", [rowid], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)?;
        let body = body.unwrap_or_default();
        let lower = body.to_lowercase();
        let Some(at) = body.find(term).or_else(|| {
            (lower.len() == body.len())
                .then(|| lower.find(&term.to_lowercase()))
                .flatten()
        }) else {
            return Ok(String::new());
        };
        let end = at + term.len();
        // Lower-casing can move offsets (`K` is 3 bytes, `k` 1): never slice off a character.
        let (Some(head), Some(hit), Some(rest)) =
            (body.get(..at), body.get(at..end), body.get(end..))
        else {
            return Ok(String::new());
        };
        let before: String = head
            .chars()
            .rev()
            .take(20)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        let after: String = rest.chars().take(30).collect();
        let lead = if before.len() < at { "…" } else { "" };
        let tail = if end + after.len() < body.len() {
            "…"
        } else {
            ""
        };
        Ok(format!(
            "{lead}{before}{SNIPPET_OPEN}{hit}{SNIPPET_CLOSE}{after}{tail}"
        ))
    }

    /// The paths `search` would return, best first, without a limit or snippets (for queries).
    pub fn search_paths(&self, query: &str) -> Result<Vec<String>> {
        Ok(self
            .ranked(query, usize::MAX)?
            .hits
            .into_iter()
            .map(|(_, h)| h.path)
            .collect())
    }

    /// The hits of `search` with their FTS rowids, without snippets.
    fn ranked(&self, query: &str, limit: usize) -> Result<Ranked> {
        let mut terms = Vec::new();
        let mut tag_filter: Option<String> = None;
        let mut path_filter: Option<String> = None;
        for word in query.split_whitespace() {
            if let Some(t) = word.strip_prefix("tag:") {
                tag_filter = Some(t.trim_start_matches('#').to_lowercase());
            } else if let Some(p) = word.strip_prefix("path:") {
                path_filter = Some(p.trim_matches('/').to_lowercase());
            } else {
                terms.push(word);
            }
        }
        // CJK words match anywhere in a run of text, not only at its start.
        let (cjk, terms): (Vec<&str>, Vec<&str>) = terms.into_iter().partition(|w| has_cjk(w));
        let cjk: Vec<String> = cjk.iter().map(|w| w.replace('"', "")).collect();
        let cjk_rows = if cjk.is_empty() {
            None
        } else {
            Some(self.cjk_rows(&cjk)?)
        };
        let text_query = fts_query(&terms.join(" "));
        let tagged: Option<HashSet<String>> = match &tag_filter {
            Some(t) => Some(self.paths_with_tag(t)?.into_iter().collect()),
            None => None,
        };
        // Filters run as rows arrive in rank order, so a filtered search reads past the top
        // matches until it has `limit` hits instead of filtering a cut that may hold none.
        let keep = |path: &str| {
            let in_path = path_filter.as_ref().is_none_or(|p| {
                let lower = path.to_lowercase();
                lower == *p || lower.starts_with(&format!("{p}/"))
            });
            in_path && tagged.as_ref().is_none_or(|t| t.contains(path))
        };
        let in_cjk = |rowid: i64| cjk_rows.as_ref().is_none_or(|r| r.contains(&rowid));
        let filtered = tagged.is_some() || path_filter.is_some() || cjk_rows.is_some();
        let mut hits = Vec::new();
        if let Some(q) = &text_query {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT p.path, f.title, fts.rowid, bm25(fts, 4.0, 8.0, 1.0)
                     FROM fts JOIN fts_paths p ON p.rowid = fts.rowid JOIN files f ON f.path = p.path
                     WHERE fts MATCH ?1 ORDER BY bm25(fts, 4.0, 8.0, 1.0) LIMIT ?2",
                )
                .map_err(sql_err)?;
            let sql_limit = if filtered {
                -1
            } else {
                i64::try_from(limit).unwrap_or(-1)
            };
            let rows = stmt
                .query_map(params![q, sql_limit], |r| {
                    Ok((
                        r.get::<_, i64>(2)?,
                        SearchHit {
                            path: r.get(0)?,
                            title: r.get(1)?,
                            snippet: String::new(),
                            score: -r.get::<_, f64>(3)?,
                            page: None,
                            pdf: None,
                        },
                    ))
                })
                .map_err(sql_err)?;
            for h in rows {
                if hits.len() >= limit {
                    break;
                }
                let h = h.map_err(sql_err)?;
                if in_cjk(h.0) && keep(&h.1.path) {
                    hits.push(h);
                }
            }
        } else if let Some(rows) = &cjk_rows {
            let ids: Vec<i64> = rows.iter().copied().collect();
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT p.rowid, p.path, f.title FROM fts_paths p JOIN files f ON f.path = p.path
                     WHERE p.rowid IN (SELECT value FROM json_each(?1)) ORDER BY p.path",
                )
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([serde_json::to_string(&ids).unwrap_or_default()], |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        SearchHit {
                            path: r.get(1)?,
                            title: r.get(2)?,
                            snippet: String::new(),
                            score: 0.0,
                            page: None,
                            pdf: None,
                        },
                    ))
                })
                .map_err(sql_err)?;
            for h in rows {
                if hits.len() >= limit {
                    break;
                }
                let h = h.map_err(sql_err)?;
                if keep(&h.1.path) {
                    hits.push(h);
                }
            }
        } else if filtered {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT path, title FROM files ORDER BY path")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok(SearchHit {
                        path: r.get(0)?,
                        title: r.get(1)?,
                        snippet: String::new(),
                        score: 0.0,
                        page: None,
                        pdf: None,
                    })
                })
                .map_err(sql_err)?;
            for h in rows {
                if hits.len() >= limit {
                    break;
                }
                let h = h.map_err(sql_err)?;
                if keep(&h.path) {
                    hits.push((0, h));
                }
            }
        }
        Ok(Ranked {
            text_query,
            cjk,
            hits,
        })
    }

    /// The FTS rowids of files containing every one of `terms` as a substring.
    fn cjk_rows(&self, terms: &[String]) -> Result<HashSet<i64>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT rowid FROM fts_cjk WHERE body LIKE ?1 ESCAPE '\\'")
            .map_err(sql_err)?;
        let mut out: Option<HashSet<i64>> = None;
        for term in terms {
            let pattern = format!(
                "%{}%",
                term.replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_")
            );
            let rows: HashSet<i64> = stmt
                .query_map([pattern], |r| r.get(0))
                .map_err(sql_err)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_err)?;
            out = Some(match out {
                Some(prev) => prev.intersection(&rows).copied().collect(),
                None => rows,
            });
        }
        Ok(out.unwrap_or_default())
    }

    /// Paths carrying `tag` or any nested tag under it (`area` matches `area/work`).
    pub fn paths_with_tag(&self, tag: &str) -> Result<Vec<String>> {
        let tag = tag.trim_start_matches('#');
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT DISTINCT path FROM tags WHERE key = ?1 OR (key > ?2 AND key < ?3) ORDER BY path",
            )
            .map_err(sql_err)?;
        // Case folded in Rust (`Été` = `été`), which SQLite's NOCASE and lower() only do for ASCII.
        // Nested tags are the keys between `tag/` and `tag0` ('0' follows '/').
        let key = tag.to_lowercase();
        stmt.query_map(params![key, format!("{key}/"), format!("{key}0")], |r| {
            r.get(0)
        })
        .map_err(sql_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_err)
    }

    /// Every (path, tag) carrying one of the tags `keys` (lower case) or a tag nested under one,
    /// by path: one pass for what a tag rename needs to know about its two tags.
    pub fn tags_under(&self, keys: &[&str]) -> Result<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT path, tag FROM tags WHERE key = ?1 OR (key > ?2 AND key < ?3) ORDER BY path, rowid",
            )
            .map_err(sql_err)?;
        let mut out: Vec<(String, String)> = Vec::new();
        for key in keys {
            let rows = stmt
                .query_map(params![key, format!("{key}/"), format!("{key}0")], |r| {
                    Ok((r.get(0)?, r.get(1)?))
                })
                .map_err(sql_err)?;
            for row in rows {
                out.push(row.map_err(sql_err)?);
            }
        }
        out.sort();
        out.dedup();
        Ok(out)
    }

    /// The files of the given kinds (as `files.kind` names them) after `after` in path order,
    /// with their sizes, handed to `each` until it says stop: one pass for what a find and
    /// replace looks at. With `tag`, only files carrying it or a tag nested under it.
    pub fn files_of_kinds(
        &self,
        kinds: &[&str],
        tag: Option<&str>,
        after: &str,
        mut each: impl FnMut(String, u64) -> bool,
    ) -> Result<()> {
        // The kinds are the caller's constants, never typed text.
        let kinds = kinds
            .iter()
            .map(|k| format!("'{k}'"))
            .collect::<Vec<_>>()
            .join(", ");
        let tagged = if tag.is_some() {
            " AND path IN (SELECT path FROM tags WHERE key = ?2 OR (key > ?3 AND key < ?4))"
        } else {
            " AND ?2 IS NULL AND ?3 IS NULL AND ?4 IS NULL"
        };
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT path, size FROM files WHERE path > ?1 AND kind IN ({kinds}){tagged} ORDER BY path"
            ))
            .map_err(sql_err)?;
        // Case folded in Rust, and nested tags by range, as `paths_with_tag`.
        let key = tag.map(|t| t.trim_start_matches('#').to_lowercase());
        let mut rows = stmt
            .query(params![
                after,
                key,
                key.as_ref().map(|k| format!("{k}/")),
                key.as_ref().map(|k| format!("{k}0")),
            ])
            .map_err(sql_err)?;
        while let Some(row) = rows.next().map_err(sql_err)? {
            let size: i64 = row.get(1).map_err(sql_err)?;
            if !each(row.get(0).map_err(sql_err)?, size.max(0) as u64) {
                break;
            }
        }
        Ok(())
    }

    /// Notes that link to (or embed) `path`.
    pub fn backlinks(&self, path: &str) -> Result<Vec<Backlink>> {
        let files = self.file_set()?;
        let mut keys = vec![link_key(path)];
        let aliases: Option<String> = self
            .conn
            .query_row("SELECT aliases FROM files WHERE path = ?1", [path], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)?;
        keys.extend(
            serde_json::from_str::<Vec<String>>(&aliases.unwrap_or_default())
                .unwrap_or_default()
                .iter()
                .map(|a| crate::settings::path_key(a)),
        );
        let mut out = Vec::new();
        let mut stmt = self
            .conn
            .prepare_cached("SELECT src, target, embed, markdown, line, context FROM links WHERE key = ?1 ORDER BY src, line")
            .map_err(sql_err)?;
        for key in keys {
            let rows = stmt
                .query_map([key], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, bool>(2)?,
                        r.get::<_, bool>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, String>(5)?,
                    ))
                })
                .map_err(sql_err)?;
            for row in rows {
                let (src, target, embed, markdown, line, context) = row.map_err(sql_err)?;
                if files.resolve(&target, Some(&src), markdown).as_deref() == Some(path) {
                    let b = Backlink {
                        source: src,
                        line: line as usize,
                        context,
                        embed,
                    };
                    if !out.contains(&b) {
                        out.push(b);
                    }
                }
            }
        }
        Ok(out)
    }

    /// Every link whose key (`links::link_key`: its folded last segment) is `key`, unresolved:
    /// `(source, target as written, markdown)`. A move checks these for links it would make point
    /// at another note of the same name.
    pub fn links_with_key(&self, key: &str) -> Result<Vec<(String, String, bool)>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT src, target, markdown FROM links WHERE key = ?1 ORDER BY src")
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(sql_err)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_err)?;
        Ok(rows)
    }

    /// Links going out of `path`, resolved.
    pub fn outlinks(&self, path: &str) -> Result<Vec<OutLink>> {
        let files = self.file_set()?;
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT target, embed, markdown, line FROM links WHERE src = ?1 ORDER BY line",
            )
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([path], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, bool>(1)?,
                    r.get::<_, bool>(2)?,
                    r.get::<_, i64>(3)?,
                ))
            })
            .map_err(sql_err)?;
        let mut out = Vec::new();
        for row in rows {
            let (target, embed, markdown, line) = row.map_err(sql_err)?;
            out.push(OutLink {
                resolved: files.resolve(&target, Some(path), markdown),
                target,
                line: line as usize,
                embed,
            });
        }
        Ok(out)
    }

    /// Every note and the resolved links between notes, plus a node for each note that is linked
    /// but doesn't exist yet. Links to attachments and a note's links to itself are left out.
    pub fn link_graph(&self) -> Result<LinkGraph> {
        let files = self.file_set()?;
        let mut nodes = Vec::new();
        let mut notes = HashSet::new();
        let mut tags: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT path, tag, key FROM tags ORDER BY path, rowid")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                    ))
                })
                .map_err(sql_err)?;
            let mut seen = HashSet::new();
            for row in rows {
                let (path, tag, key) = row.map_err(sql_err)?;
                if seen.insert((path.clone(), key)) {
                    tags.entry(path).or_default().push(tag);
                }
            }
        }
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT path, title FROM files ORDER BY path")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(sql_err)?;
            for row in rows {
                let (path, title) = row.map_err(sql_err)?;
                if !is_graph_note(&path) {
                    continue;
                }
                notes.insert(path.clone());
                nodes.push(GraphNode {
                    id: path.clone(),
                    tags: tags.remove(&path).unwrap_or_default(),
                    path: Some(path),
                    title,
                    missing: false,
                });
            }
        }
        let mut edges = std::collections::BTreeSet::new();
        let mut missing: HashMap<String, String> = HashMap::new();
        let mut stmt = self
            .conn
            .prepare_cached("SELECT src, target, markdown FROM links")
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            })
            .map_err(sql_err)?;
        for row in rows {
            let (src, target, markdown) = row.map_err(sql_err)?;
            let written = target.trim();
            if !notes.contains(&src) || written.is_empty() || (markdown && is_url(written)) {
                continue;
            }
            match files.resolve(written, Some(&src), markdown) {
                Some(to) if notes.contains(&to) && to != src => {
                    edges.insert(GraphEdge {
                        source: src,
                        target: to,
                    });
                }
                Some(_) => {}
                // Only note-like targets become missing notes: `![[photo.png]]` isn't a note to write.
                None if is_graph_note(written)
                    || FileKind::of(Path::new(written)) == FileKind::Other =>
                {
                    let lower = written.to_lowercase();
                    let key = lower.strip_suffix(".md").unwrap_or(&lower).to_string();
                    let id = format!("missing:{key}");
                    let title = file_name(written);
                    missing
                        .entry(id.clone())
                        .or_insert_with(|| title.strip_suffix(".md").unwrap_or(title).to_string());
                    edges.insert(GraphEdge {
                        source: src,
                        target: id,
                    });
                }
                None => {}
            }
        }
        let mut missing: Vec<_> = missing.into_iter().collect();
        missing.sort();
        nodes.extend(missing.into_iter().map(|(id, title)| GraphNode {
            id,
            path: None,
            title,
            missing: true,
            tags: Vec::new(),
        }));
        Ok(LinkGraph {
            nodes,
            edges: edges.into_iter().collect(),
        })
    }

    /// Tags carried by the notes `keep` accepts, with counts: a tag counts each kept note that
    /// carries it or a tag nested under it once (`area` counts `#area/work`), as `paths_with_tag`
    /// finds them. Only tags a kept note carries are listed. Each is spelled as most kept notes
    /// spell it, ties going to the first in byte order. Most notes first, then by byte order.
    pub fn tag_counts(&self, keep: impl Fn(&str) -> bool) -> Result<Vec<TagCount>> {
        /// Notes counted once each: rows come by path, so a note is new when it isn't the last one.
        #[derive(Default)]
        struct Notes {
            count: usize,
            last: usize,
        }
        impl Notes {
            fn add(&mut self, note: usize) {
                if self.last != note {
                    self.last = note;
                    self.count += 1;
                }
            }
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path, tag, key FROM tags ORDER BY path")
            .map_err(sql_err)?;
        let mut rows = stmt.query([]).map_err(sql_err)?;
        // Per key, the notes counted (its own and its nested tags') and the notes per spelling.
        let mut notes: HashMap<String, Notes> = HashMap::new();
        let mut spellings: HashMap<String, Vec<(String, Notes)>> = HashMap::new();
        // Notes are numbered from 1 in path order; `keep` is asked once per note.
        let (mut path, mut note, mut kept) = (String::new(), 0, false);
        fn text<'r>(r: &'r rusqlite::Row, i: usize) -> Result<&'r str> {
            r.get_ref(i)
                .map_err(sql_err)?
                .as_str()
                .map_err(|e| sql_err(e.into()))
        }
        while let Some(r) = rows.next().map_err(sql_err)? {
            let p = text(r, 0)?;
            if note == 0 || p != path {
                p.clone_into(&mut path);
                note += 1;
                kept = keep(p);
            }
            if !kept {
                continue;
            }
            let (tag, key) = (text(r, 1)?, text(r, 2)?);
            for (i, _) in key.match_indices('/').chain([(key.len(), "")]) {
                match notes.get_mut(&key[..i]) {
                    Some(n) => n.add(note),
                    None => notes.entry(key[..i].to_string()).or_default().add(note),
                }
            }
            let spelled = match spellings.get_mut(key) {
                Some(s) => s,
                None => spellings.entry(key.to_string()).or_default(),
            };
            match spelled.iter_mut().find(|(t, _)| t == tag) {
                Some((_, n)) => n.add(note),
                None => {
                    let mut n = Notes::default();
                    n.add(note);
                    spelled.push((tag.to_string(), n));
                }
            }
        }
        let mut out: Vec<TagCount> = spellings
            .into_iter()
            .map(|(key, spelled)| {
                let tag = spelled
                    .into_iter()
                    .max_by(|(a, an), (b, bn)| an.count.cmp(&bn.count).then_with(|| b.cmp(a)))
                    .map(|(tag, _)| tag)
                    .unwrap_or_default();
                let count = notes.get(&key).map_or(0, |n| n.count);
                TagCount { tag, count }
            })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
        Ok(out)
    }

    /// Tags over every note (see `tag_counts`).
    pub fn tags(&self) -> Result<Vec<TagCount>> {
        self.tag_counts(|_| true)
    }

    /// Every checkbox task, in note order (for task queries in `crate::query`).
    pub fn tasks(&self) -> Result<Vec<TaskMeta>> {
        self.tasks_where("1", "[]")
    }

    /// The tasks with a due date or in one of `paths`, in note order (for the calendar).
    pub fn tasks_due_or_in(&self, paths: &[String]) -> Result<Vec<TaskMeta>> {
        let paths = serde_json::to_string(paths).unwrap_or_else(|_| "[]".into());
        self.tasks_where(
            "due IS NOT NULL OR path IN (SELECT value FROM json_each(?1))",
            &paths,
        )
    }

    fn tasks_where(&self, condition: &str, arg: &str) -> Result<Vec<TaskMeta>> {
        let mut stmt = self
            .conn
            .prepare_cached(&format!(
                "SELECT path, line, mark, text, depth, parent, due FROM tasks
                 WHERE ({condition}) AND ?1 IS NOT NULL ORDER BY path, line"
            ))
            .map_err(sql_err)?;
        stmt.query_map([arg], |r| {
            Ok(TaskMeta {
                path: r.get(0)?,
                line: r.get::<_, i64>(1)? as usize,
                mark: r.get::<_, String>(2)?.chars().next().unwrap_or(' '),
                text: r.get(3)?,
                depth: r.get::<_, i64>(4)? as usize,
                parent: r.get::<_, Option<i64>>(5)?.map(|l| l as usize),
                due: r.get(6)?,
            })
        })
        .map_err(sql_err)?
        .collect::<std::result::Result<_, _>>()
        .map_err(sql_err)
    }

    /// The paths of indexed Markdown notes, in path order.
    pub fn note_paths(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path FROM files WHERE kind = 'markdown' ORDER BY path")
            .map_err(sql_err)?;
        stmt.query_map([], |r| r.get(0))
            .map_err(sql_err)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_err)
    }

    /// Every indexed file with its frontmatter and tags (for `crate::query`).
    pub fn notes_meta(&self) -> Result<Vec<NoteMeta>> {
        let mut tags: HashMap<String, Vec<String>> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT path, tag FROM tags")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(sql_err)?;
            for row in rows {
                let (p, t) = row.map_err(sql_err)?;
                tags.entry(p).or_default().push(t);
            }
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path, kind, title, mtime, props FROM files ORDER BY path")
            .map_err(sql_err)?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)?,
                    r.get::<_, String>(4)?,
                ))
            })
            .map_err(sql_err)?;
        let mut out = Vec::new();
        for row in rows {
            let (path, kind, title, mtime, props) = row.map_err(sql_err)?;
            out.push(NoteMeta {
                tags: tags.remove(&path).unwrap_or_default(),
                path,
                kind,
                title,
                mtime: mtime as u64,
                props: serde_json::from_str(&props).unwrap_or_else(|_| serde_json::json!({})),
            });
        }
        Ok(out)
    }

    /// Hash of the last indexed content of `path` (used to recognise the app's own writes).
    pub fn hash_of(&self, path: &str) -> Result<Option<String>> {
        self.conn
            .query_row("SELECT hash FROM files WHERE path = ?1", [path], |r| {
                r.get(0)
            })
            .optional()
            .map(|h| h.flatten())
            .map_err(sql_err)
    }

    /// Aliases of every note, for link completion and link resolution in the UI: notes by path
    /// (byte order), each note's aliases in front-matter order. Where notes share an alias, the
    /// first note by path wins, as in `file_set`.
    pub fn aliases(&self) -> Result<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT path, aliases FROM files WHERE aliases != '[]' ORDER BY path")
            .map_err(sql_err)?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(sql_err)?
            .collect::<std::result::Result<_, _>>()
            .map_err(sql_err)?;
        Ok(rows
            .into_iter()
            .flat_map(|(p, json)| {
                serde_json::from_str::<Vec<String>>(&json)
                    .unwrap_or_default()
                    .into_iter()
                    .map(move |a| (a, p.clone()))
            })
            .collect())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::fs;

    /// Copies `fixtures/vault` into a temp dir so tests can modify it.
    pub(crate) fn fixture() -> (tempfile::TempDir, Vault) {
        let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/vault");
        let dir = tempfile::tempdir().unwrap();
        copy_dir(&src, dir.path());
        let v = Vault::open(dir.path()).unwrap();
        (dir, v)
    }

    fn copy_dir(from: &Path, to: &Path) {
        for e in fs::read_dir(from).unwrap() {
            let e = e.unwrap();
            let dest = to.join(e.file_name());
            if e.file_type().unwrap().is_dir() {
                fs::create_dir_all(&dest).unwrap();
                copy_dir(&e.path(), &dest);
            } else {
                fs::copy(e.path(), dest).unwrap();
            }
        }
    }

    fn synced() -> (tempfile::TempDir, Vault, Index) {
        let (d, v) = fixture();
        let mut idx = Index::in_memory().unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        (d, v, idx)
    }

    #[test]
    fn a_removed_folder_forgets_only_its_own_paths_and_tags_match_exactly() {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in [
            ("Daily/One.md", "#a/x"),
            ("daily/Two.md", "two"),
            ("axb/Three.md", "three"),
            ("a_b/Four.md", "four"),
        ] {
            let file = dir.path().join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, text).unwrap();
        }
        let v = Vault::open(dir.path()).unwrap();
        let mut idx = Index::in_memory().unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        let paths = |idx: &Index| -> Vec<String> {
            let mut p: Vec<String> = idx
                .notes_meta()
                .unwrap()
                .into_iter()
                .map(|n| n.path)
                .collect();
            p.sort();
            p
        };
        // On a disk that tells letter case apart, `daily` going leaves `Daily` alone, and `a_b`
        // leaves `axb` (LIKE would have taken `_` for any letter).
        if fs::metadata(dir.path().join("DAILY")).is_err() {
            fs::remove_dir_all(dir.path().join("daily")).unwrap();
            idx.update_path(&v, "daily").unwrap();
            assert!(paths(&idx).contains(&"Daily/One.md".to_string()));
            assert!(!paths(&idx).contains(&"daily/Two.md".to_string()));
        }
        fs::remove_dir_all(dir.path().join("a_b")).unwrap();
        idx.update_path(&v, "a_b").unwrap();
        assert!(paths(&idx).contains(&"axb/Three.md".to_string()));
        assert!(!paths(&idx).contains(&"a_b/Four.md".to_string()));
        // A backslash in a tag is literal, not an escape.
        assert_eq!(idx.paths_with_tag("a").unwrap(), ["Daily/One.md"]);
        assert!(idx.paths_with_tag("a\\").unwrap().is_empty());
    }

    #[test]
    fn sync_is_incremental_and_ignores_obsidian_folder() {
        let (_d, v) = fixture();
        let mut idx = Index::in_memory().unwrap();
        let first = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!(first.indexed, 7);
        let again = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!(
            again,
            SyncStats {
                indexed: 0,
                removed: 0,
                unchanged: 7,
                unreadable: 0,
                too_large: 0,
            }
        );
        assert!(!idx.file_set().unwrap().contains(".obsidian/app.json"));
    }

    #[test]
    fn an_index_made_before_audio_and_video_had_kinds_is_rebuilt_with_them() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("Song.mp3"), b"ID3").unwrap();
        fs::write(dir.path().join("Clip.mov"), b"moov").unwrap();
        fs::write(dir.path().join("Note.md"), "# Note\n").unwrap();
        let v = Vault::open(dir.path()).unwrap();
        let cache = tempfile::tempdir().unwrap();
        let db = cache.path().join("index.db");
        let mut idx = Index::open_at(&db).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        drop(idx);
        // The index as version 9 left it: media was `other`, and the files haven't changed since.
        let raw = Connection::open(&db).unwrap();
        raw.execute(
            "UPDATE files SET kind = 'other' WHERE kind IN ('audio', 'video')",
            [],
        )
        .unwrap();
        raw.pragma_update(None, "user_version", 9).unwrap();
        drop(raw);
        let mut idx = Index::open_at(&db).unwrap();
        let stats = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!((stats.indexed, stats.unchanged), (3, 0));
        let kinds: Vec<(String, String)> = idx
            .notes_meta()
            .unwrap()
            .into_iter()
            .map(|n| (n.path, n.kind))
            .collect();
        assert_eq!(
            kinds,
            [
                ("Clip.mov".to_string(), "video".to_string()),
                ("Note.md".to_string(), "markdown".to_string()),
                ("Song.mp3".to_string(), "audio".to_string()),
            ]
        );
    }

    #[test]
    fn a_damaged_or_foreign_index_file_is_handled() {
        let (_d, v) = fixture();
        let cache = tempfile::tempdir().unwrap();
        let db = cache.path().join("index.db");
        // Not a database at all: replaced by a new one.
        fs::write(
            &db,
            b"this is not an SQLite database, just junk bytes......",
        )
        .unwrap();
        let mut idx = Index::open_at(&db).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        assert!(!idx.search("graph view", 5).unwrap().is_empty());
        assert!(!idx.recover().unwrap());
        // A leaseholder's token stops being current when the schema is reset.
        idx.invalidate_watch();
        let token = idx.freshness_token().unwrap();
        drop(idx);
        let raw = Connection::open(&db).unwrap();
        raw.pragma_update(None, "user_version", SCHEMA_VERSION - 1)
            .unwrap();
        drop(raw);
        let idx = Index::open_at(&db).unwrap();
        assert_ne!(idx.freshness_token().unwrap(), token);
        drop(idx);
        // A newer Mosaic's index is refused, not emptied.
        let mut idx = Index::open_at(&db).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        drop(idx);
        let raw = Connection::open(&db).unwrap();
        raw.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
            .unwrap();
        drop(raw);
        assert!(matches!(Index::open_at(&db), Err(Error::Invalid(_))));
        let raw = Connection::open(&db).unwrap();
        let files: i64 = raw
            .query_row("SELECT COUNT(*) FROM files", [], |r| r.get(0))
            .unwrap();
        assert_eq!(files, 7);
    }

    #[test]
    fn a_rebuild_replaces_an_index_file_with_damaged_pages() {
        let (_d, v) = fixture();
        let cache = tempfile::tempdir().unwrap();
        let db = cache.path().join("index.db");
        let mut idx = Index::open_at(&db).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        idx.conn
            .pragma_update(None, "wal_checkpoint", "TRUNCATE")
            .unwrap();
        drop(idx);
        // The first page (header and schema) survives, the tables' pages don't: it opens, but
        // reading it fails until a rebuild starts a new file.
        let mut bytes = fs::read(&db).unwrap();
        let page: usize = u16::from_be_bytes([bytes[16], bytes[17]]).into();
        bytes[page..].fill(0x5a);
        fs::write(&db, &bytes).unwrap();
        let mut idx = Index::open_at(&db).unwrap();
        assert!(idx.recover().unwrap());
        idx.sync(&v, |_, _| {}).unwrap();
        assert!(!idx.search("graph view", 5).unwrap().is_empty());
        assert!(!idx.recover().unwrap());
    }

    #[test]
    fn a_planned_removal_keeps_a_file_that_came_back() {
        let (d, v, mut idx) = synced();
        // Planned as removed, then recreated before the batch ran: it stays in the index.
        idx.apply_sync(&v, &[], &["Ideas.md".to_string()]).unwrap();
        assert!(idx.file_set().unwrap().contains("Ideas.md"));
        // On disk but not listed under that name (excluded here; a case-only rename on macOS
        // behaves the same): not indexed again.
        idx.apply_sync(&v, &[], &[".obsidian/app.json".to_string()])
            .unwrap();
        assert!(!idx.file_set().unwrap().contains(".obsidian/app.json"));
        // Still gone: forgotten.
        idx.apply_sync(&v, &[], &["Nowhere.md".to_string()])
            .unwrap();
        fs::remove_file(d.path().join("Home.md")).unwrap();
        idx.apply_sync(&v, &[], &["Home.md".to_string()]).unwrap();
        assert!(!idx.file_set().unwrap().contains("Home.md"));
    }

    #[test]
    fn large_files_keep_links_tags_and_tasks() {
        let (d, v, mut idx) = synced();
        // Past the searchable-text cap: links, tags and tasks still count; only search stops early.
        let big = format!(
            "early-word\n{}\nlate-word [[Ideas]] #bigtag\n- [ ] Big task\n",
            "filler text line\n".repeat(200_000)
        );
        assert!(big.len() > MAX_INDEXED_BYTES);
        v.write("Big.md", &big, None).unwrap();
        idx.update_path(&v, "Big.md").unwrap();
        assert!(
            idx.backlinks("Ideas.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "Big.md")
        );
        assert_eq!(idx.paths_with_tag("bigtag").unwrap(), ["Big.md"]);
        assert!(idx.tasks().unwrap().iter().any(|t| t.path == "Big.md"));
        assert!(
            idx.search("early-word", 5)
                .unwrap()
                .iter()
                .any(|h| h.path == "Big.md")
        );
        assert!(idx.search("late-word", 5).unwrap().is_empty());
        // A file too large to read is listed and counted.
        let huge = fs::File::create(d.path().join("Huge.md")).unwrap();
        huge.set_len(MAX_READ_BYTES + 1).unwrap();
        let stats = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!(stats.too_large, 1);
        assert!(idx.file_set().unwrap().contains("Huge.md"));
    }

    #[test]
    fn search_finds_content_titles_and_paths() {
        let (_d, _v, idx) = synced();
        let hits = idx.search("graph view", 10).unwrap();
        assert_eq!(hits[0].path, "Ideas.md");
        assert!(hits[0].snippet.contains(SNIPPET_OPEN) && hits[0].snippet.contains(SNIPPET_CLOSE));
        assert_eq!(
            idx.search("plan", 10).unwrap()[0].path,
            "Projects/Mosaic/Plan.md"
        );
        assert!(
            idx.search("diagram", 10)
                .unwrap()
                .iter()
                .any(|h| h.path == "Attachments/diagram.png")
        );
        assert!(
            idx.search("\"not a link inside code\"", 10)
                .unwrap()
                .iter()
                .any(|h| h.path == "Home.md")
        );
        assert_eq!(
            idx.search("worked tag:journal", 10).unwrap()[0].path,
            "Daily/2026-09-30.md"
        );
        assert!(
            idx.search("tag:area", 10)
                .unwrap()
                .iter()
                .any(|h| h.path == "Home.md")
        );
        assert!(idx.search("hello path:Daily", 10).unwrap().is_empty());
        assert!(idx.search("", 10).unwrap().is_empty());
    }

    #[test]
    fn non_ascii_tags_match_and_merge_ignoring_case() {
        let (_d, v, mut idx) = synced();
        v.write("A.md", "#Été #Été/juillet\n", None).unwrap();
        v.write("B.md", "#été\n", None).unwrap();
        idx.update_path(&v, "A.md").unwrap();
        idx.update_path(&v, "B.md").unwrap();
        assert_eq!(idx.paths_with_tag("ÉTÉ").unwrap(), ["A.md", "B.md"]);
        assert_eq!(idx.paths_with_tag("été/JUILLET").unwrap(), ["A.md"]);
        let counts: Vec<(String, usize)> = idx
            .tags()
            .unwrap()
            .into_iter()
            .filter(|t| t.tag.to_lowercase().starts_with("été"))
            .map(|t| (t.tag.to_lowercase(), t.count))
            .collect();
        assert_eq!(
            counts,
            [("été".to_string(), 2), ("été/juillet".to_string(), 1)]
        );
        assert_eq!(idx.search("tag:Été", 10).unwrap().len(), 2);
    }

    proptest::proptest! {
        #![proptest_config(proptest::prelude::ProptestConfig::with_cases(24))]
        /// Every word of a note finds it, punctuation and all (as written, case aside).
        #[test]
        fn every_word_of_a_note_finds_it(
            words in proptest::collection::vec("[A-Za-zéüß0-9][A-Za-zéüß0-9.,;:'@#+/&_-]{0,10}", 1..12)
        ) {
            let dir = tempfile::tempdir().unwrap();
            let v = Vault::open(dir.path()).unwrap();
            let text = words.join(" ");
            v.write("Note.md", &format!("{text}\n"), None).unwrap();
            let mut idx = Index::in_memory().unwrap();
            idx.sync(&v, |_, _| {}).unwrap();
            for w in &words {
                let found = idx.search(w, 5).unwrap().iter().any(|h| h.path == "Note.md");
                proptest::prop_assert!(found, "{w:?} in {text:?}");
            }
        }
    }

    #[test]
    fn cjk_text_is_found_by_substring() {
        let (_d, v, mut idx) = synced();
        v.write("Zh.md", "这是中文句子，关于报告。\n", None)
            .unwrap();
        v.write("Ja.md", "# 会議メモ\n東京で打ち合わせ report\n", None)
            .unwrap();
        idx.update_path(&v, "Zh.md").unwrap();
        idx.update_path(&v, "Ja.md").unwrap();
        v.write("Shift.md", "\u{212A} ab漢字 İİ\n", None).unwrap();
        idx.update_path(&v, "Shift.md").unwrap();
        let paths = |q: &str| -> Vec<String> {
            idx.search(q, 10)
                .unwrap()
                .into_iter()
                .map(|h| h.path)
                .collect()
        };
        // The middle of a run, short and long substrings, alone or with other words.
        assert_eq!(paths("中文"), ["Zh.md"]);
        assert_eq!(paths("中文句子"), ["Zh.md"]);
        assert_eq!(paths("文"), ["Zh.md"]);
        assert_eq!(paths("打ち合わせ"), ["Ja.md"]);
        assert_eq!(paths("メモ"), ["Ja.md"]);
        assert_eq!(paths("打ち合わせ report"), ["Ja.md"]);
        assert_eq!(paths("中文 report"), Vec::<String>::new());
        assert_eq!(paths("中文 path:Zh.md"), ["Zh.md"]);
        assert!(paths("韓国").is_empty());
        // Lower-casing that shifts byte offsets (K, İ) never panics the snippet.
        assert_eq!(paths("Ab漢字"), ["Shift.md"]);
        let hit = &idx.search("中文", 1).unwrap()[0];
        assert!(
            hit.snippet.contains("\u{E000}中文\u{E001}"),
            "{}",
            hit.snippet
        );
        assert_eq!(idx.search_paths("中文").unwrap(), ["Zh.md"]);
        // Forgotten with its file.
        std::fs::remove_file(v.root().join("Zh.md")).ok();
        idx.update_path(&v, "Zh.md").unwrap();
        assert!(idx.search("中文", 10).unwrap().is_empty());
    }

    #[test]
    fn snippet_markers_dont_collide_with_bold_text() {
        let (_d, v, mut idx) = synced();
        v.write(
            "Bold.md",
            "This is **important** and mentions zebras.\n",
            None,
        )
        .unwrap();
        idx.update_path(&v, "Bold.md").unwrap();
        let hit = &idx.search("zebras", 1).unwrap()[0];
        assert!(hit.snippet.contains("**important**"), "{}", hit.snippet);
        assert_eq!(
            hit.snippet_marked("[", "]"),
            hit.snippet
                .replace('\u{E000}', "[")
                .replace('\u{E001}', "]")
        );
        assert!(hit.snippet_marked("[", "]").contains("[zebras]"));
    }

    #[test]
    fn search_filters_apply_before_the_result_limit() {
        let (_d, v, mut idx) = synced();
        // Sixty notes outrank the one tagged note for "meeting"; a filter applied after a
        // top-N cut would drop it.
        for i in 0..60 {
            let path = format!("Notes/M{i}.md");
            v.write(&path, "meeting meeting meeting\n", None).unwrap();
            idx.update_path(&v, &path).unwrap();
        }
        let long = format!("meeting #acme {}\n", "filler ".repeat(400));
        v.write("Clients/Acme.md", &long, None).unwrap();
        idx.update_path(&v, "Clients/Acme.md").unwrap();
        let hits = idx.search("meeting tag:acme", 1).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "Clients/Acme.md");
        let hits = idx.search("meeting path:clients", 1).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "Clients/Acme.md");
        assert_eq!(idx.search("meeting", 5).unwrap().len(), 5);
        assert_eq!(idx.search("tag:acme", 5).unwrap().len(), 1);
    }

    #[test]
    fn search_finds_terms_with_punctuation_as_they_were_written() {
        let (_d, v, mut idx) = synced();
        let text = "See report.pdf and l'école est fermée. Don't ship v1.2 to user@example.com; \
                    we use C++ and C# at Café-Bar, under Projects/Mosaic.\n";
        v.write("Punct.md", text, None).unwrap();
        v.write("Other.md", "Cobalt and cats only.\n", None)
            .unwrap();
        idx.update_path(&v, "Punct.md").unwrap();
        idx.update_path(&v, "Other.md").unwrap();
        let finds = |q: &str| {
            idx.search(q, 50)
                .unwrap_or_else(|e| panic!("{q}: {e}"))
                .iter()
                .any(|h| h.path == "Punct.md")
        };
        for q in [
            "report.pdf",
            "l'école",
            "don't",
            "v1.2",
            "user@example.com",
            "Projects/Mosaic",
            "C++",
            "C#",
            "café-bar",
            "repo",
        ] {
            assert!(finds(q), "{q}");
        }
        // Every word of the note finds it, punctuation and all.
        for word in text.split_whitespace() {
            assert!(finds(word), "{word}");
        }
        // `C++` is the word c, not every word starting with c.
        assert!(
            !idx.search("C++", 50)
                .unwrap()
                .iter()
                .any(|h| h.path == "Other.md")
        );
        // Nothing to match is no error and no hits; it doesn't widen the other terms either.
        for q in ["...", "+", "\"\"", "#", "report ..."] {
            assert!(idx.search(q, 50).is_ok(), "{q}");
        }
        assert!(idx.search("...", 50).unwrap().is_empty());
        assert!(finds("report ..."));
        assert!(!finds("report.doc"));
    }

    #[test]
    fn backlinks_follow_obsidian_resolution() {
        let (_d, _v, idx) = synced();
        let ideas: Vec<_> = idx
            .backlinks("Ideas.md")
            .unwrap()
            .into_iter()
            .map(|b| b.source)
            .collect();
        assert!(ideas.contains(&"Home.md".to_string()));
        assert!(
            ideas.contains(&"Projects/Mosaic/Plan.md".to_string()),
            "markdown + block links count"
        );
        assert!(
            ideas.contains(&"Board.canvas".to_string()),
            "canvas file nodes count"
        );
        let home: Vec<_> = idx
            .backlinks("Home.md")
            .unwrap()
            .into_iter()
            .map(|b| (b.source, b.line))
            .collect();
        assert!(
            home.contains(&("Ideas.md".to_string(), 3)),
            "via name and alias: {home:?}"
        );
        assert!(
            home.contains(&("Projects/Mosaic/Plan.md".to_string(), 3)),
            "case-insensitive"
        );
        let img = idx.backlinks("Attachments/diagram.png").unwrap();
        assert!(img[0].embed);
        let out = idx.outlinks("Home.md").unwrap();
        assert!(
            out.iter()
                .any(|l| l.target == "Does not exist" && l.resolved.is_none())
        );
    }

    /// An index over `files`, each indexed in the order given.
    fn indexed_in_order(files: &[(&str, &str)]) -> (tempfile::TempDir, Vault, Index) {
        let d = tempfile::tempdir().unwrap();
        let v = Vault::open(d.path()).unwrap();
        let mut idx = Index::in_memory().unwrap();
        for (path, text) in files {
            v.write(path, text, None).unwrap();
            idx.update_path(&v, path).unwrap();
        }
        (d, v, idx)
    }

    fn tag_list(tags: Vec<TagCount>) -> Vec<(String, usize)> {
        tags.into_iter().map(|t| (t.tag, t.count)).collect()
    }

    #[test]
    fn tag_spelling_is_the_most_used_then_byte_order() {
        let expected = [("plan".to_string(), 3), ("Beta".to_string(), 2)];
        // The minority spelling indexed last, then first: the row order must not matter.
        for order in [
            ["Y.md", "Z.md", "X.md", "P.md", "Q.md"],
            ["X.md", "Y.md", "Z.md", "Q.md", "P.md"],
        ] {
            let text = |p: &str| match p {
                "X.md" => "#Plan",
                "Y.md" | "Z.md" => "#plan",
                "P.md" => "#beta",
                _ => "#Beta",
            };
            let files: Vec<(&str, &str)> = order.iter().map(|p| (*p, text(p))).collect();
            let (_d, _v, idx) = indexed_in_order(&files);
            assert_eq!(tag_list(idx.tags().unwrap()), expected, "{order:?}");
        }

        // Only kept notes count and vote: a nested tag only a hidden note carries stays out of the
        // list and of its visible parent's count, and the hidden spelling doesn't win.
        let (_d, _v, idx) = indexed_in_order(&[
            ("Open/V.md", "#top"),
            ("Hidden/H.md", "#Top #top/secret"),
            ("Hidden/I.md", "#Top"),
        ]);
        assert_eq!(
            tag_list(idx.tag_counts(|p| !p.starts_with("Hidden/")).unwrap()),
            [("top".to_string(), 1)]
        );
        assert_eq!(
            tag_list(idx.tag_counts(|_| true).unwrap()),
            [("Top".to_string(), 3), ("top/secret".to_string(), 1)]
        );
    }

    #[test]
    fn a_shared_alias_resolves_to_the_first_note_by_path() {
        let shared = "---\naliases: [Shared]\n---\n";
        let (_d, v, mut idx) = indexed_in_order(&[("A.md", shared), ("B.md", shared)]);
        // Editing A re-inserts its row after B's.
        v.write("A.md", &format!("{shared}Edited.\n"), None)
            .unwrap();
        idx.update_path(&v, "A.md").unwrap();
        assert_eq!(
            idx.file_set()
                .unwrap()
                .resolve("Shared", None, false)
                .as_deref(),
            Some("A.md")
        );
        assert_eq!(
            idx.aliases().unwrap(),
            [
                ("Shared".to_string(), "A.md".to_string()),
                ("Shared".to_string(), "B.md".to_string())
            ]
        );
    }

    #[test]
    fn tags_are_counted_with_frontmatter() {
        let (_d, _v, idx) = synced();
        let tags = idx.tags().unwrap();
        assert!(tags.iter().any(|t| t.tag == "hub" && t.count == 1));
        assert!(tags.iter().any(|t| t.tag == "journal"));
        assert!(!tags.iter().any(|t| t.tag == "notatag"));
    }

    #[test]
    fn an_nfc_link_reaches_a_note_named_in_nfd() {
        let d = tempfile::tempdir().unwrap();
        // Finder stores `Café.md` decomposed; a typed link is precomposed.
        fs::write(d.path().join("Cafe\u{301}.md"), "menu").unwrap();
        fs::write(d.path().join("Other.md"), "See [[Caf\u{e9}]].").unwrap();
        let v = Vault::open(d.path()).unwrap();
        let mut idx = Index::in_memory().unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        let sources: Vec<String> = idx
            .backlinks("Cafe\u{301}.md")
            .unwrap()
            .into_iter()
            .map(|b| b.source)
            .collect();
        assert_eq!(sources, ["Other.md"]);
    }

    #[test]
    fn update_path_leaves_unchanged_content_alone() {
        let (d, v, mut idx) = synced();
        v.write("Same.md", "# Same\n[[Ideas]] #tag\n", None)
            .unwrap();
        idx.update_path(&v, "Same.md").unwrap();
        // The watcher's event after an app save, or a folder event: nothing is rewritten.
        let before = idx.conn.total_changes();
        idx.update_path(&v, "Same.md").unwrap();
        idx.update_path(&v, "Daily").unwrap();
        assert_eq!(idx.conn.total_changes(), before);
        // A new modification time with the same content only updates the stored time.
        let file = fs::File::options()
            .write(true)
            .open(d.path().join("Same.md"))
            .unwrap();
        file.set_modified(
            std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000),
        )
        .unwrap();
        idx.update_path(&v, "Same.md").unwrap();
        assert_eq!(idx.known_files().unwrap()["Same.md"].0, 1_000_000_000);
        assert_eq!(idx.conn.total_changes(), before + 1);
        assert!(
            idx.backlinks("Ideas.md")
                .unwrap()
                .iter()
                .any(|b| b.source == "Same.md")
        );
        // Changed content is indexed again.
        v.write("Same.md", "# Same\n#other\n", None).unwrap();
        idx.update_path(&v, "Same.md").unwrap();
        assert_eq!(idx.paths_with_tag("other").unwrap(), ["Same.md"]);
        assert!(idx.paths_with_tag("tag").unwrap().is_empty());
        assert_eq!(
            idx.search_paths("same").unwrap(),
            idx.search("same", 100)
                .unwrap()
                .into_iter()
                .map(|h| h.path)
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn update_path_tracks_changes_and_deletions() {
        let (d, v, mut idx) = synced();
        v.write("Ideas.md", "# Ideas\n\nNow about zebras.\n", None)
            .unwrap();
        idx.update_path(&v, "Ideas.md").unwrap();
        assert_eq!(idx.search("zebras", 5).unwrap()[0].path, "Ideas.md");
        fs::remove_dir_all(d.path().join("Projects")).unwrap();
        idx.update_path(&v, "Projects").unwrap();
        assert!(!idx.file_set().unwrap().contains("Projects/Mosaic/Plan.md"));
        assert!(
            idx.search("plan", 5)
                .unwrap()
                .iter()
                .all(|h| !h.path.starts_with("Projects/"))
        );
    }

    // PERFORMANCE WORKLOAD BEGIN search
    fn perf_metric(name: &str, elapsed: std::time::Duration) {
        eprintln!(
            "MOSAIC_PERF {}",
            serde_json::json!({"name": name, "unit": "ms", "value": elapsed.as_secs_f64() * 1000.0})
        );
    }

    /// Run with `cargo test --release -p mosaic-core -- --ignored bench`.
    #[test]
    #[ignore]
    fn bench_search_5000_notes_under_one_second() {
        let dir = tempfile::tempdir().unwrap();
        let words = [
            "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india",
            "juliet",
        ];
        for i in 0..5000 {
            let folder = dir.path().join(format!("f{}", i % 50));
            fs::create_dir_all(&folder).unwrap();
            let mut body = format!(
                "# Note {i}\n\nLinks to [[Note {}]] and #tag{}\n",
                (i * 7) % 5000,
                i % 20
            );
            for j in 0..60 {
                body.push_str(words[(i + j * 3) % words.len()]);
                body.push(' ');
            }
            fs::write(folder.join(format!("Note {i}.md")), body).unwrap();
        }
        let v = Vault::open(dir.path()).unwrap();
        let database = tempfile::tempdir().unwrap();
        let mut idx = Index::open_at(&database.path().join("index.db")).unwrap();
        let t = std::time::Instant::now();
        idx.sync(&v, |_, _| {}).unwrap();
        perf_metric("core.cold_index_5000", t.elapsed());
        let t = std::time::Instant::now();
        idx.sync(&v, |_, _| {}).unwrap();
        perf_metric("core.warm_index_5000", t.elapsed());
        let t = std::time::Instant::now();
        let hits = idx.search("charlie golf", 50).unwrap();
        let took = t.elapsed();
        eprintln!("search: {took:?}, {} hits", hits.len());
        assert!(!hits.is_empty());
        if std::env::var_os("MOSAIC_PERF_REPORT").is_none() {
            assert!(took < std::time::Duration::from_secs(1));
        }
        perf_metric("core.search_5000", took);
        for _ in 0..19 {
            let t = std::time::Instant::now();
            assert_eq!(idx.search("charlie golf", 50).unwrap().len(), hits.len());
            perf_metric("core.search_5000", t.elapsed());
        }
        for i in 0..100 {
            fs::write(
                dir.path().join(format!("f{}/Note {i}.md", i % 50)),
                format!("# Note {i}\n\nuniquebursttoken {i}"),
            )
            .unwrap();
        }
        let t = std::time::Instant::now();
        idx.sync(&v, |_, _| {}).unwrap();
        perf_metric("core.burst_100_sync", t.elapsed());
        assert_eq!(idx.search("uniquebursttoken", 200).unwrap().len(), 100);
        let t = std::time::Instant::now();
        let b = idx.backlinks("f0/Note 0.md").unwrap();
        eprintln!("backlinks: {:?} ({} hits)", t.elapsed(), b.len());
    }

    // PERFORMANCE WORKLOAD END search

    /// A temporary vault holding exactly `files`, indexed.
    pub(super) fn vault_with(files: &[(&str, &str)]) -> (tempfile::TempDir, Index) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let path = dir.path().join(p);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, c).unwrap();
        }
        let v = Vault::open(dir.path()).unwrap();
        let mut idx = Index::in_memory().unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        (dir, idx)
    }

    #[test]
    fn excalidraw_indexes_only_its_text() {
        let drawing = r#"{"type":"excalidraw","elements":[
            {"type":"rectangle","id":"r1","link":"[[Plan]]"},
            {"type":"text","id":"t1","text":"Merge\nconflict","originalText":"Merge conflict"},
            {"type":"text","id":"t2","text":"gone","isDeleted":true}
        ]}"#;
        let (_d, idx) = vault_with(&[("Layers.excalidraw", drawing), ("Plan.md", "# Plan")]);
        let hits = idx.search("conflict", 5).unwrap();
        assert_eq!(hits[0].path, "Layers.excalidraw");
        assert_eq!(hits[0].title, "Layers");
        assert!(
            !hits[0].snippet.contains("originalText"),
            "{}",
            hits[0].snippet
        );
        assert!(
            idx.search("gone", 5).unwrap().is_empty(),
            "deleted elements are skipped"
        );
        assert!(
            idx.search("rectangle", 5).unwrap().is_empty(),
            "JSON keys aren't indexed"
        );
        let b = idx.backlinks("Plan.md").unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(
            (b[0].source.as_str(), b[0].context.as_str()),
            ("Layers.excalidraw", "Linked element")
        );
    }

    #[test]
    fn canvas_backlinks_carry_the_card_text() {
        let canvas = r##"{"nodes":[
            {"id":"a","type":"text","text":"# Roadmap\nNext: see [[Plan]] for   details","x":0,"y":0,"width":10,"height":10},
            {"id":"b","type":"file","file":"Plan.md","x":0,"y":0,"width":10,"height":10}
        ],"edges":[]}"##;
        let (_d, idx) = vault_with(&[("Board.canvas", canvas), ("Plan.md", "# Plan")]);
        let mut contexts: Vec<String> = idx
            .backlinks("Plan.md")
            .unwrap()
            .into_iter()
            .map(|b| b.context)
            .collect();
        contexts.sort();
        assert_eq!(contexts, ["File card", "Next: see [[Plan]] for details"]);
    }

    #[test]
    fn chart_data_files_are_embeds() {
        let chart = "{\n  \"layer\": [\n    {\"data\": {\"url\": \"code-size.csv\"}, \"mark\": \"bar\"},\n    {\"data\": {\"url\": \"https://example.com/remote.csv\"}}\n  ]\n}\n";
        let (_d, idx) = vault_with(&[
            ("Charts/Code size.vl.json", chart),
            ("Charts/code-size.csv", "a,b\n1,2\n"),
            ("Other/code-size.csv", "a,b\n"),
        ]);
        let b = idx.backlinks("Charts/code-size.csv").unwrap();
        assert_eq!(b.len(), 1);
        assert_eq!(
            (b[0].source.as_str(), b[0].line, b[0].embed),
            ("Charts/Code size.vl.json", 3, true)
        );
        assert!(b[0].context.contains("code-size.csv"));
        assert!(
            idx.backlinks("Other/code-size.csv").unwrap().is_empty(),
            "resolved relative to the chart"
        );
    }

    #[test]
    fn one_line_collapses_and_shortens() {
        assert_eq!(one_line("  a\n\n b  "), "a b");
        let long = "x".repeat(300);
        assert_eq!(one_line(&long).chars().count(), 201);
    }

    // PERFORMANCE WORKLOAD BEGIN concurrent
    /// The app and the CLI index the same vault at once (two connections to one database, as two
    /// processes have): neither may fail with "database is locked", and both see the same result.
    /// Run with `scripts/bench.sh`.
    #[test]
    #[ignore]
    fn bench_two_indexers_share_one_vault() {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..5000 {
            let folder = dir.path().join(format!("f{}", i % 50));
            fs::create_dir_all(&folder).unwrap();
            fs::write(
                folder.join(format!("Note {i}.md")),
                format!(
                    "# Note {i}\n\nLinks to [[Note {}]] #t{}\n",
                    (i * 7) % 5000,
                    i % 20
                ),
            )
            .unwrap();
        }
        let database = tempfile::tempdir().unwrap();
        let db = database.path().join("index.db");
        let t = std::time::Instant::now();
        let handles: Vec<_> = (0..2)
            .map(|n| {
                let root = dir.path().to_path_buf();
                let db = db.clone();
                std::thread::spawn(move || {
                    let v = Vault::open(&root).unwrap();
                    let mut idx = Index::open_at(&db).unwrap();
                    idx.sync(&v, |_, _| {}).unwrap();
                    // Then both keep changing notes and re-syncing, like an agent and the app.
                    for round in 0..20 {
                        let p = root.join(format!("f{n}/Note {n}.md"));
                        fs::write(&p, format!("# Note {n}\n\nround {round} by indexer {n}"))
                            .unwrap();
                        idx.sync(&v, |_, _| {}).unwrap();
                        assert!(!idx.search("round", 10).unwrap().is_empty());
                    }
                    idx.file_set().unwrap().contains("f0/Note 0.md")
                })
            })
            .collect();
        for h in handles {
            assert!(h.join().expect("an indexer failed (database locked?)"));
        }
        eprintln!(
            "two indexers, 5000 notes, 20 concurrent edit+sync rounds each: {:?}",
            t.elapsed()
        );
        perf_metric("core.concurrent_indexers_5000_40_edits", t.elapsed());
        let check = Index::open_at(&db).unwrap();
        assert_eq!(
            check.search("round", 10).unwrap().len(),
            2,
            "both indexers' last edits are in the shared index"
        );
        let _ = fs::remove_file(&db);
    }
    // PERFORMANCE WORKLOAD END concurrent

    fn write_pdf(dir: &Path, path: &str, pages: &[&str]) {
        let full = dir.join(path);
        fs::create_dir_all(full.parent().unwrap()).unwrap();
        fs::write(full, crate::pdf_text::sample_pdf(pages)).unwrap();
    }

    #[test]
    fn pdf_text_is_searchable_with_its_page() {
        let (dir, mut idx) = vault_with(&[("Note.md", "nothing here")]);
        write_pdf(
            dir.path(),
            "Papers/Cells.pdf",
            &["Introduction to biology", "Mitochondria produce energy"],
        );
        let v = Vault::open(dir.path()).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        let hits = idx.search("mitochondria", 10).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, "Papers/Cells.pdf");
        assert_eq!(hits[0].page, Some(2));
        assert!(hits[0].snippet.contains("Mitochondria"), "{:?}", hits[0]);
        assert_eq!(idx.search("introduction", 10).unwrap()[0].page, Some(1));
        // A match in the name only has no page.
        assert_eq!(idx.search("cells", 10).unwrap()[0].page, None);
    }

    #[test]
    fn a_pdf_without_text_is_still_found_by_name() {
        let (dir, mut idx) = vault_with(&[]);
        write_pdf(dir.path(), "Scan 2026.pdf", &["", ""]);
        let v = Vault::open(dir.path()).unwrap();
        let stats = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!(stats.indexed, 1);
        let hits = idx.search("scan", 10).unwrap();
        assert_eq!(hits[0].path, "Scan 2026.pdf");
        assert_eq!(hits[0].page, None);
    }

    #[test]
    fn an_unchanged_pdf_is_not_read_again() {
        let (dir, mut idx) = vault_with(&[]);
        write_pdf(dir.path(), "Paper.pdf", &["Quantum entanglement"]);
        let v = Vault::open(dir.path()).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        let stats = idx.sync(&v, |_, _| {}).unwrap();
        assert_eq!((stats.indexed, stats.unchanged), (0, 1));
        // A watcher event for the same file leaves its rows alone.
        let v = Vault::open(dir.path()).unwrap();
        assert!(changed_pdf(&idx, &v, "Paper.pdf").is_empty());
        idx.update_path(&v, "Paper.pdf").unwrap();
        // A new version is read again, by sync and by a single update.
        write_pdf(
            dir.path(),
            "Paper.pdf",
            &["Quantum teleportation", "and more"],
        );
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert_eq!(changed_pdf(&idx, &v, "Paper.pdf").len(), 1);
        idx.update_path(&v, "Paper.pdf").unwrap();
        assert!(idx.search("entanglement", 10).unwrap().is_empty());
        assert_eq!(idx.search("teleportation", 10).unwrap()[0].page, Some(1));
    }

    fn changed_pdf(idx: &Index, v: &Vault, path: &str) -> Vec<String> {
        idx.changed_pdf_texts(v, path)
            .unwrap()
            .into_keys()
            .collect()
    }

    #[test]
    fn a_match_in_a_highlight_quote_names_the_pdf_page() {
        let (dir, mut idx) = vault_with(&[
            (
                "Papers/Cells highlights.md",
                "# Highlights of [[Cells.pdf]]\n\n> The powerhouse\n> of the cell\n[[Cells.pdf#page=7|p. 7]]\n\n> Ribosomes read RNA\n[[Cells.pdf#page=12|p. 12]]\n\nUnquoted ribosomes remark\n",
            ),
            (
                "Elsewhere.md",
                "> A quote about ribosomes\n[[Missing.pdf#page=2]]\n\n> Quote about powerhouse\n[[Note#page=2]]\n",
            ),
        ]);
        write_pdf(dir.path(), "Papers/Cells.pdf", &["one"]);
        let v = Vault::open(dir.path()).unwrap();
        idx.sync(&v, |_, _| {}).unwrap();
        let hit = |q: &str, path: &str| {
            idx.search(q, 10)
                .unwrap()
                .into_iter()
                .find(|h| h.path == path)
                .unwrap()
        };
        let h = hit("powerhouse", "Papers/Cells highlights.md");
        assert_eq!(h.pdf.as_deref(), Some("Papers/Cells.pdf"));
        assert_eq!(h.page, Some(7));
        let h = hit("\"of the cell\"", "Papers/Cells highlights.md");
        assert_eq!(
            (h.pdf.as_deref(), h.page),
            (Some("Papers/Cells.pdf"), Some(7))
        );
        let h = hit("RNA", "Papers/Cells highlights.md");
        assert_eq!(h.page, Some(12));
        // Not in a quote, or a quote of something that isn't a PDF that exists: nothing to open.
        let h = hit("remark", "Papers/Cells highlights.md");
        assert_eq!((h.pdf, h.page), (None, None));
        let h = hit("ribosomes", "Elsewhere.md");
        assert_eq!((h.pdf, h.page), (None, None));
        let h = hit("powerhouse", "Elsewhere.md");
        assert_eq!((h.pdf, h.page), (None, None));
    }

    #[test]
    fn match_offsets_follow_the_snippet() {
        let body = "alpha beta gamma beta delta";
        let s = format!("…gamma {SNIPPET_OPEN}beta{SNIPPET_CLOSE} delta");
        assert_eq!(match_offset(body, &s), Some(17));
        let s = format!("{SNIPPET_OPEN}alpha{SNIPPET_CLOSE} beta…");
        assert_eq!(match_offset(body, &s), Some(0));
        assert_eq!(match_offset(body, "no marker"), None);
    }
}
