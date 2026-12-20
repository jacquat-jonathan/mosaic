//! Find and replace across the vault: a preview of what a query changes, file by file, and the
//! replacement itself, as one operation in the history.
//!
//! The index names the files to look at (one pass over its list of text files, narrowed by a
//! folder or a tag); what matches is decided by reading each file as it is now, never by what the
//! index kept of it. Files are read and written a batch at a time, so a caller can show progress
//! and stop between batches, and no more than a batch is in memory.

use super::*;
use crate::replace::{MATCH_CAP, Matcher, ReplaceMatch, ReplaceQuery};
use std::collections::HashSet;

/// The kinds a replace looks at: Markdown and the other kinds stored as plain text, which the
/// index keeps whole. Canvases and drawings are text too, but JSON with a shape of its own that
/// a text change can break, so they are left out.
const KINDS: &[FileKind] = &[
    FileKind::Markdown,
    FileKind::Text,
    FileKind::Csv,
    FileKind::Json,
    FileKind::Yaml,
    FileKind::Graphviz,
    FileKind::Html,
    FileKind::Code,
];

/// The most files one call of `preview_replace` reads, and the most text.
const BATCH_FILES: usize = if cfg!(test) { 3 } else { 500 };
const BATCH_BYTES: usize = 16 * 1024 * 1024;

const CHANGED: &str = "it changed since the preview";
const GONE: &str = "it is gone";
const NOT_TEXT: &str = "it can't be read as text";
const TOO_LARGE: &str = "the result would be over 2 MB, too large to keep a version of";

#[cfg(test)]
type Hook = Box<dyn Fn(&str)>;

#[cfg(test)]
thread_local! {
    /// Called with a file's path after it was read and just before it is written (tests of a
    /// file that changes in between).
    static BEFORE_WRITE: std::cell::RefCell<Option<Hook>> = const { std::cell::RefCell::new(None) };
}

/// A file a replace changes: its hash when the preview read it, and the changes in it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ReplaceFile {
    pub path: String,
    pub hash: String,
    pub matches: Vec<ReplaceMatch>,
}

/// What a replace would do in a batch of files, before anything is written.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ReplacePreview {
    /// The files it changes, by path, each with its changes.
    pub files: Vec<ReplaceFile>,
    /// Files with matches that would be left as they are, and why (read-only for the agent, or
    /// the result wouldn't be a valid file).
    pub skipped: Vec<FailedLink>,
    /// How many files this batch looked at.
    pub searched: usize,
    /// How many files the whole search covers. Only on the first batch.
    pub total: Option<usize>,
    /// Files not looked into: over 2 MB (too large to keep a version of, so a change couldn't be
    /// undone) or not readable as text.
    pub unsearched: usize,
    /// More files remain: ask again with this as `after`.
    pub next: Option<String>,
    /// The run's limit (`replace::MATCH_CAP` changes) is reached and there are more. Only what
    /// was previewed can be replaced; running it again takes the next ones.
    pub capped: bool,
}

/// The changes of a preview to make in one file: `matches` are their indexes.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ReplaceSelection {
    pub path: String,
    /// The file's hash in the preview: changed since, it is skipped.
    pub hash: String,
    pub matches: Vec<usize>,
}

/// What a replace did.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Replaced {
    /// The files that were changed.
    pub changed: Vec<String>,
    /// How many replacements were made in them.
    pub replacements: usize,
    /// Files left as they were, and why: changed since the preview, read-only for the agent, or
    /// the result wouldn't be a valid file.
    pub skipped: Vec<FailedLink>,
    /// Files whose change waits for the person's review (an agent's, in a folder under review).
    pub proposed: Vec<ProposedLink>,
    /// The id that undoes all of it (`FileService::undo_operation`), when it changed anything.
    pub operation: Option<i64>,
    /// Files not looked into (see `ReplacePreview::unsearched`). Set by a whole run.
    pub unsearched: usize,
    /// The run stopped at its limit and there are more matches. Set by a whole run.
    pub capped: bool,
}

/// Where a query looks, for the caller it runs for.
struct Scope<'a> {
    visibility: super::context::Visibility<'a>,
    /// A folder (or one file), lower case, without slashes around it.
    path: Option<String>,
    tag: Option<String>,
}

impl Scope<'_> {
    fn keeps(&self, path: &str) -> bool {
        let in_path = self.path.as_ref().is_none_or(|p| {
            let lower = path.to_lowercase();
            lower == *p || lower.starts_with(&format!("{p}/"))
        });
        in_path && self.visibility.sees(path)
    }
}

/// Whether a replace looks at files of this kind.
fn replaceable(kind: FileKind) -> bool {
    KINDS.contains(&kind)
}

/// The kinds as the index names them.
fn kind_names() -> Vec<String> {
    KINDS
        .iter()
        .filter_map(|k| serde_json::to_value(k).ok()?.as_str().map(str::to_string))
        .collect()
}

impl FileService {
    fn replace_scope(&self, query: &ReplaceQuery) -> Result<Scope<'_>> {
        let clean = |value: &Option<String>, strip: &[char]| {
            value
                .as_deref()
                .map(|v| v.trim().trim_matches(strip).to_string())
                .filter(|v| !v.is_empty())
        };
        Ok(Scope {
            visibility: self.visibility()?,
            path: clean(&query.path, &['/']).map(|p| p.to_lowercase()),
            tag: clean(&query.tag, &['#']),
        })
    }

    /// Up to `limit` files of the scope after `after`, with their indexed sizes, and whether
    /// there are more: one pass over the index's list of text files.
    fn replace_candidates(
        &self,
        scope: &Scope,
        after: &str,
        limit: usize,
    ) -> Result<(Vec<(String, u64)>, bool)> {
        let names = kind_names();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut out = Vec::new();
        let mut more = false;
        self.reading()
            .files_of_kinds(&names, scope.tag.as_deref(), after, |path, size| {
                if !scope.keeps(&path) {
                    return true;
                }
                if out.len() == limit {
                    more = true;
                    return false;
                }
                out.push((path, size));
                true
            })?;
        Ok((out, more))
    }

    /// How many files the scope covers.
    fn replace_total(&self, scope: &Scope) -> Result<usize> {
        let names = kind_names();
        let names: Vec<&str> = names.iter().map(String::as_str).collect();
        let mut total = 0;
        self.reading()
            .files_of_kinds(&names, scope.tag.as_deref(), "", |path, _| {
                total += usize::from(scope.keeps(&path));
                true
            })?;
        Ok(total)
    }

    /// The text a replace reads and its hash: the file as the caller sees it (an agent's pending
    /// proposal included). `Err` says why it is left out.
    fn replace_text(&self, path: &str) -> std::result::Result<(String, String), &'static str> {
        let read = if self.source() == Source::App {
            Ok(self.text_of(path))
        } else {
            self.text_to_edit(path)
        };
        match read {
            Ok(Some(found)) => Ok(found),
            _ if !self.vault.exists(path) => Err(GONE),
            _ => Err(NOT_TEXT),
        }
    }

    /// Why `after`, the text a replace would write at `path` in place of `before`, must not be
    /// written, if it must not.
    fn replace_refusal(path: &str, before: &str, after: &str) -> Option<String> {
        if after.len() > crate::history::MAX_BYTES {
            return Some(TOO_LARGE.into());
        }
        // A JSON file that was valid stays valid; one already broken is the person's to mend.
        if FileKind::of(std::path::Path::new(path)) == FileKind::Json
            && crate::validate::check(path, before).is_ok()
            && crate::validate::check(path, after).is_err()
        {
            return Some("the result would not be valid JSON".into());
        }
        None
    }

    /// Why the file at `path` must not have every match in `text` replaced, if it must not: what
    /// the preview decides a file with more matches than it lists on, and a write of some of a
    /// file's matches too, so the two agree.
    fn whole_refusal(matcher: &Matcher, path: &str, text: &str) -> Result<Option<String>> {
        Ok(
            match matcher.replaced_whole(text).map_err(Error::Invalid)? {
                Some(after) => Self::replace_refusal(path, text, &after),
                None => Some(TOO_LARGE.into()),
            },
        )
    }

    /// What `replace_in_files` would change in the next batch of files after `after` (none: from
    /// the start), with every change on its line. `found` is how many changes earlier batches
    /// listed, so the run's limit holds across them. Nothing is written. `invalid` when the query
    /// can't run (nothing to find, a pattern that isn't one or that can match nothing).
    pub fn preview_replace(
        &self,
        query: &ReplaceQuery,
        after: Option<&str>,
        found: usize,
    ) -> Result<ReplacePreview> {
        let matcher = Matcher::new(query).map_err(Error::Invalid)?;
        let scope = self.replace_scope(query)?;
        let agent = self.source() != Source::App;
        let mut out = ReplacePreview::default();
        if after.is_none() {
            out.total = Some(self.replace_total(&scope)?);
        }
        let (paths, more) = self.replace_candidates(&scope, after.unwrap_or(""), BATCH_FILES)?;
        let mut left = MATCH_CAP.saturating_sub(found);
        let mut read = 0;
        let mut last = None;
        let mut all = true;
        for (path, size) in &paths {
            if read >= BATCH_BYTES {
                all = false;
                break;
            }
            last = Some(path);
            out.searched += 1;
            if *size > crate::history::MAX_BYTES as u64 {
                out.unsearched += 1;
                continue;
            }
            let (text, hash) = match self.replace_text(path) {
                Ok(found) => found,
                Err(reason) => {
                    out.unsearched += usize::from(reason != GONE);
                    continue;
                }
            };
            read += text.len();
            if text.len() > crate::history::MAX_BYTES {
                out.unsearched += 1;
                continue;
            }
            // A file the agent may not change is named when it has a match, and takes none of
            // the run's limit.
            let refused = if agent {
                self.check_write(path).err().map(|e| e.to_string())
            } else {
                None
            };
            let limit = if refused.is_some() { 1 } else { left };
            let scan = matcher.scan(&text, limit).map_err(Error::Invalid)?;
            if let Some(error) = refused {
                if !scan.found.is_empty() {
                    out.skipped.push(FailedLink {
                        path: path.clone(),
                        error,
                    });
                }
                continue;
            }
            // The scan stops building replacements once they are more than a file may hold, so
            // a replacement that would be gigabytes is refused here having cost next to nothing.
            // A file with more changes than the run has left is judged on all of them too: one
            // whose whole replacement must not be written isn't offered in part, to be left half
            // replaced when the next run refuses the rest.
            let refusal = if scan.too_large {
                Some(TOO_LARGE.to_string())
            } else if scan.found.is_empty() {
                None
            } else {
                let shown = Self::replace_refusal(path, &text, &scan.rewritten(|_| true));
                match shown {
                    None if scan.more => Self::whole_refusal(&matcher, path, &text)?,
                    shown => shown,
                }
            };
            // A file left as it is takes none of the run's limit and doesn't end the run: the
            // files after it are still reached, now and when the run is made again.
            if let Some(error) = refusal {
                out.skipped.push(FailedLink {
                    path: path.clone(),
                    error,
                });
                continue;
            }
            if !scan.found.is_empty() {
                left -= scan.found.len();
                out.files.push(ReplaceFile {
                    path: path.clone(),
                    hash,
                    matches: scan.shown(),
                });
            }
            if scan.more {
                out.capped = true;
                break;
            }
        }
        if !out.capped && (more || !all) {
            out.next = last.cloned();
        }
        Ok(out)
    }

    /// Makes the changes of a preview: in each file of `files`, the matches named, if the file is
    /// still as the preview read it. A file that changed since is skipped and reported, never
    /// overwritten; so is one the query no longer covers. Each file is written through the normal
    /// write path, so an agent's folder rules and review apply. The files changed are one
    /// operation in the history (`undo_operation`); with `operation` (what an earlier call for
    /// the same replace returned) they join that one, so a replace made a batch at a time is
    /// still undone in one step. Only the caller's own operation for this very query can be
    /// joined, and one operation makes at most `MATCH_CAP` changes: a selection that names more,
    /// or a match numbered past the limit, is `invalid` and nothing is written.
    pub fn replace_in_files(
        &self,
        query: &ReplaceQuery,
        files: &[ReplaceSelection],
        operation: Option<i64>,
    ) -> Result<Replaced> {
        self.require_history()?;
        let matcher = Matcher::new(query).map_err(Error::Invalid)?;
        let scope = self.replace_scope(query)?;
        // The selection is the caller's word: checked whole before anything is written.
        let mut asked = 0usize;
        for file in files {
            if file.matches.iter().any(|index| *index >= MATCH_CAP) {
                return Err(Error::Invalid(format!(
                    "{}: a replace numbers its changes in a file from 0 to {}",
                    file.path,
                    MATCH_CAP - 1
                )));
            }
            let distinct: HashSet<usize> = file.matches.iter().copied().collect();
            asked = asked.saturating_add(distinct.len());
        }
        let tagged: Option<HashSet<String>> = match &scope.tag {
            Some(tag) => Some(self.reading().paths_with_tag(tag)?.into_iter().collect()),
            None => None,
        };
        let agent = self.source() != Source::App;
        // Who runs it and what it replaces: what a later batch must match to join.
        let mut detail = serde_json::json!({
            "replace": query,
            "by": { "source": self.source().as_str(), "actor": self.actor() },
            "made": 0,
        });
        let joined = match operation {
            Some(id) => {
                let known = self.hist().operation(id)?.map(|(_, known)| known);
                // Another caller's operation, or another query's, reads as one that isn't there.
                let made = known
                    .filter(|known| {
                        ["replace", "by"]
                            .iter()
                            .all(|key| known.get(key) == detail.get(key))
                    })
                    .and_then(|known| known.get("made")?.as_u64())
                    .ok_or_else(|| Error::NotFound(format!("replace operation {id}")))?;
                detail["made"] = made.into();
                Some(id)
            }
            None => None,
        };
        let made = detail["made"].as_u64().map_or(MATCH_CAP, |n| n as usize);
        if made.saturating_add(asked) > MATCH_CAP {
            return Err(Error::Invalid(format!(
                "One replace makes at most {MATCH_CAP} changes. Run it again for the rest."
            )));
        }
        // What is asked for counts against the operation before any of it is written: a count
        // that can't be recorded fails the run here, so no later batch starts from a stale one
        // and takes the operation past its limit. Without an operation the replace couldn't be
        // undone as one either: it fails before it writes.
        detail["made"] = (made + asked).into();
        let operation = match joined {
            Some(id) => {
                self.hist().set_operation_detail(id, &detail)?;
                id
            }
            None => self
                .hist()
                .begin_operation(&crate::replace::summary(query), &detail)?,
        };
        let mut out = Replaced::default();
        for file in files {
            let mut skip = |error: String| {
                out.skipped.push(FailedLink {
                    path: file.path.clone(),
                    error,
                })
            };
            // The path as the vault lists it: what the scope, the folder rules and the tag are
            // compared with, whichever way the caller spelled it. One that is no path of the
            // vault (`..`, a hidden folder) is refused as that.
            let path = match self.vault.spelled(&file.path) {
                Ok(path) => path,
                Err(e) => {
                    skip(e.to_string());
                    continue;
                }
            };
            let path = &path;
            // A file hidden from the caller reads as one that isn't there.
            if !scope.visibility.sees(path) {
                skip(GONE.into());
                continue;
            }
            if !replaceable(FileKind::of(std::path::Path::new(path)))
                || !scope.keeps(path)
                || tagged.as_ref().is_some_and(|t| !t.contains(path))
            {
                skip("it is not part of this search".into());
                continue;
            }
            if agent && let Err(e) = self.check_write(path) {
                skip(e.to_string());
                continue;
            }
            let (text, hash) = match self.replace_text(path) {
                Ok(found) => found,
                Err(reason) => {
                    skip(reason.into());
                    continue;
                }
            };
            if hash != file.hash {
                skip(CHANGED.into());
                continue;
            }
            let chosen: HashSet<usize> = file.matches.iter().copied().collect();
            // Below `MATCH_CAP`, checked above.
            let Some(limit) = chosen.iter().max().map(|last| last + 1) else {
                continue;
            };
            let scan = matcher
                .scan_chosen(&text, limit, |index| chosen.contains(&index))
                .map_err(Error::Invalid)?;
            if scan.too_large {
                skip(TOO_LARGE.into());
                continue;
            }
            if scan.found.len() < limit {
                skip(CHANGED.into());
                continue;
            }
            let after = scan.rewritten(|index| chosen.contains(&index));
            if after == text {
                continue;
            }
            if let Some(error) = Self::replace_refusal(path, &text, &after) {
                skip(error);
                continue;
            }
            // Some of the file's matches only: refused when all of them would be, as the
            // preview refuses the file then (it lists no part of it).
            let partial = scan.more || scan.found.len() != chosen.len();
            if partial && let Some(error) = Self::whole_refusal(&matcher, path, &text)? {
                skip(error);
                continue;
            }
            #[cfg(test)]
            BEFORE_WRITE.with(|hook| {
                if let Some(hook) = hook.borrow().as_ref() {
                    hook(path)
                }
            });
            let written = crate::history::within_operation(operation, || {
                self.write(path, &after, Some(&hash))
            });
            match written {
                Ok(Written {
                    review: Some(review),
                    path,
                    ..
                }) => out.proposed.push(ProposedLink { path, review }),
                Ok(w) => {
                    out.replacements += chosen.len();
                    out.changed.push(w.path);
                }
                Err(Error::Conflict { .. }) => skip(CHANGED.into()),
                Err(e) => skip(e.to_string()),
            }
        }
        if joined.is_none() && out.changed.is_empty() {
            let _ = self.hist().cancel_operation(operation);
        } else {
            out.operation = Some(operation);
        }
        Ok(out)
    }

    /// The whole preview of a query, batch after batch: what a dry run reports. It stops at the
    /// run's limit like the preview the app pages through.
    pub fn preview_replace_everywhere(&self, query: &ReplaceQuery) -> Result<ReplacePreview> {
        let mut out = ReplacePreview::default();
        let mut after: Option<String> = None;
        loop {
            let found = out.files.iter().map(|f| f.matches.len()).sum();
            let batch = self.preview_replace(query, after.as_deref(), found)?;
            out.total = out.total.or(batch.total);
            out.files.extend(batch.files);
            out.skipped.extend(batch.skipped);
            out.searched += batch.searched;
            out.unsearched += batch.unsearched;
            out.capped = batch.capped;
            match batch.next {
                Some(next) => after = Some(next),
                None => return Ok(out),
            }
        }
    }

    /// Finds and replaces in one call, for the command line and agents: every change a preview
    /// would list, each file as it is now, as one operation. Stops at the run's limit and says
    /// so (`capped`): running it again takes the next ones.
    pub fn replace_everywhere(&self, query: &ReplaceQuery) -> Result<Replaced> {
        self.require_history()?;
        let mut out = Replaced::default();
        let mut after: Option<String> = None;
        let mut previewed = 0;
        loop {
            let batch = self.preview_replace(query, after.as_deref(), previewed)?;
            let files: Vec<ReplaceSelection> = batch
                .files
                .into_iter()
                .map(|f| ReplaceSelection {
                    path: f.path,
                    hash: f.hash,
                    matches: f.matches.iter().map(|m| m.index).collect(),
                })
                .collect();
            previewed += files.iter().map(|f| f.matches.len()).sum::<usize>();
            if !files.is_empty() {
                let done = self.replace_in_files(query, &files, out.operation)?;
                out.changed.extend(done.changed);
                out.replacements += done.replacements;
                out.skipped.extend(done.skipped);
                out.proposed.extend(done.proposed);
                out.operation = done.operation;
            }
            out.skipped.extend(batch.skipped);
            out.unsearched += batch.unsearched;
            out.capped = batch.capped;
            match batch.next {
                Some(next) => after = Some(next),
                None => return Ok(out),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A vault from `(path, content)` pairs, synced, as `source` sees it under `rules`.
    fn vault(
        files: &[(&str, &str)],
        source: Source,
        rules: Vec<AgentRule>,
    ) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        )
        .with_agent_rules(rules)
        .with_source(source);
        w.sync(|_, _| {}).unwrap();
        (dir, w)
    }

    fn app(files: &[(&str, &str)]) -> (tempfile::TempDir, Workspace) {
        vault(files, Source::App, Vec::new())
    }

    fn rule(path: &str, access: Access) -> AgentRule {
        AgentRule {
            path: path.into(),
            access,
            written_as: None,
        }
    }

    fn text(w: &Workspace, path: &str) -> String {
        std::fs::read_to_string(w.vault.root().join(path)).unwrap()
    }

    fn query(find: &str, replace: &str) -> ReplaceQuery {
        ReplaceQuery {
            find: find.into(),
            replace: replace.into(),
            ..Default::default()
        }
    }

    /// Every change of a preview, as the app sends it back.
    fn all(preview: &ReplacePreview) -> Vec<ReplaceSelection> {
        preview
            .files
            .iter()
            .map(|f| ReplaceSelection {
                path: f.path.clone(),
                hash: f.hash.clone(),
                matches: f.matches.iter().map(|m| m.index).collect(),
            })
            .collect()
    }

    /// (path, how many changes) of a preview's files.
    fn counts(preview: &ReplacePreview) -> Vec<(&str, usize)> {
        preview
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.matches.len()))
            .collect()
    }

    const NOTES: &[(&str, &str)] = &[
        (
            "A.md",
            "---\ntitle: old plan\n---\n# Old\n\n`old` code and [[old note]].\n",
        ),
        ("Area/B.md", "An old thing.\n\n```\nold in a block\n```\n"),
        ("Area/C.txt", "plain old text\n"),
        ("D.md", "Nothing here.\n"),
        ("old note.md", "#keep\n"),
    ];

    #[test]
    fn a_preview_lists_every_change_and_the_replace_makes_them() {
        let (_d, w) = app(NOTES);
        let q = query("old", "new");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        // Frontmatter, code and links are text: all of it is listed, each on its line.
        assert_eq!(
            counts(&preview),
            [("A.md", 4), ("Area/B.md", 2), ("Area/C.txt", 1)]
        );
        assert_eq!((preview.total, preview.searched), (Some(5), 5));
        assert!(!preview.capped && preview.skipped.is_empty() && preview.next.is_none());
        let lines: Vec<usize> = preview.files[0].matches.iter().map(|m| m.line).collect();
        assert_eq!(lines, [2, 4, 6, 6]);
        assert_eq!(preview.files[0].matches[1].matched, "Old");
        // A preview writes nothing.
        assert_eq!(text(&w, "A.md"), NOTES[0].1);

        let done = w.files.replace_in_files(&q, &all(&preview), None).unwrap();
        assert_eq!(done.changed, ["A.md", "Area/B.md", "Area/C.txt"]);
        assert_eq!(done.replacements, 7);
        assert!(done.skipped.is_empty() && done.proposed.is_empty());
        assert_eq!(
            text(&w, "A.md"),
            "---\ntitle: new plan\n---\n# new\n\n`new` code and [[new note]].\n"
        );
        assert_eq!(
            text(&w, "Area/B.md"),
            "An new thing.\n\n```\nnew in a block\n```\n"
        );
        assert_eq!(text(&w, "Area/C.txt"), "plain new text\n");
        // The index follows through the normal change path: search, and the link that changed.
        assert_eq!(w.search("new thing", 10).unwrap()[0].path, "Area/B.md");
        assert!(w.links.backlinks("old note.md").unwrap().is_empty());
        // Nothing left to replace.
        assert!(
            w.files
                .preview_replace_everywhere(&q)
                .unwrap()
                .files
                .is_empty()
        );
    }

    #[test]
    fn a_match_or_a_file_left_out_stays_as_it_is() {
        let (_d, w) = app(NOTES);
        let q = query("old", "new");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        let mut chosen = all(&preview);
        // Not the title in A's frontmatter, and nothing in B.
        chosen[0].matches.retain(|index| *index != 0);
        chosen.remove(1);
        let done = w.files.replace_in_files(&q, &chosen, None).unwrap();
        assert_eq!(done.changed, ["A.md", "Area/C.txt"]);
        assert_eq!(done.replacements, 4);
        assert_eq!(
            text(&w, "A.md"),
            "---\ntitle: old plan\n---\n# new\n\n`new` code and [[new note]].\n"
        );
        assert_eq!(text(&w, "Area/B.md"), NOTES[1].1);
        // A file with nothing chosen is not written, and not an operation.
        let none = vec![ReplaceSelection {
            matches: Vec::new(),
            ..all(&w.files.preview_replace_everywhere(&q).unwrap())[0].clone()
        }];
        let done = w.files.replace_in_files(&q, &none, None).unwrap();
        assert!(done.changed.is_empty() && done.skipped.is_empty());
        assert_eq!(done.operation, None);
    }

    #[test]
    fn a_file_that_changed_since_the_preview_is_skipped_not_overwritten() {
        let (_d, w) = app(&[("A.md", "old a\n"), ("B.md", "old b\n"), ("C.md", "c\n")]);
        let q = query("old", "new");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        // The person keeps typing in B, writes "old" in C and deletes nothing, before confirming.
        w.files.write("B.md", "old b, edited\n", None).unwrap();
        w.files.write("C.md", "c old\n", None).unwrap();
        let done = w.files.replace_in_files(&q, &all(&preview), None).unwrap();
        assert_eq!(done.changed, ["A.md"]);
        assert_eq!(
            done.skipped,
            [FailedLink {
                path: "B.md".into(),
                error: "it changed since the preview".into()
            }]
        );
        assert_eq!(text(&w, "B.md"), "old b, edited\n");
        // What wasn't in the preview is not touched: only the previewed set is replaced.
        assert_eq!(text(&w, "C.md"), "c old\n");
        // A file deleted meanwhile, and a selection that names more than the file has.
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        let mut chosen = all(&preview);
        chosen[0].matches.push(7);
        w.files.delete("C.md").unwrap();
        let done = w.files.replace_in_files(&q, &chosen, None).unwrap();
        assert!(done.changed.is_empty());
        let reasons: Vec<(&str, &str)> = done
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.error.as_str()))
            .collect();
        assert_eq!(
            reasons,
            [
                ("B.md", "it changed since the preview"),
                ("C.md", "it is gone")
            ]
        );
    }

    #[test]
    fn only_text_files_in_the_vault_and_in_scope_are_looked_at() {
        let canvas =
            "{\"nodes\":[{\"id\":\"1\",\"type\":\"text\",\"text\":\"old card\"}],\"edges\":[]}";
        let (dir, w) = app(&[
            ("Notes/A.md", "old #work\n"),
            ("Notes/Sub/B.md", "old #work/now\n"),
            ("Other/C.md", "old #home\n"),
            ("Other/data.csv", "name,old\n"),
            ("Other/conf.yaml", "key: old\n"),
            ("Other/page.html", "<p>old</p>\n"),
            ("Other/graph.dot", "digraph { old }\n"),
            ("Other/run.sh", "echo old\n"),
            ("Other/set.json", "{\"k\": \"old\"}\n"),
            ("Board.canvas", canvas),
            (
                "Draw.excalidraw",
                "{\"elements\":[{\"type\":\"text\",\"text\":\"old\"}]}",
            ),
            ("old.png", "old"),
            ("old.bin", "old"),
        ]);
        // Mosaic's own data and folders hidden from the person are not part of the vault.
        for hidden in [".mosaic/old.md", ".obsidian/old.md", "Notes/.hidden/old.md"] {
            let full = dir.path().join(hidden);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, "old\n").unwrap();
        }
        w.sync(|_, _| {}).unwrap();
        let paths = |q: &ReplaceQuery| -> Vec<String> {
            let preview = w.files.preview_replace_everywhere(q).unwrap();
            preview.files.into_iter().map(|f| f.path).collect()
        };
        assert_eq!(
            paths(&query("old", "new")),
            [
                "Notes/A.md",
                "Notes/Sub/B.md",
                "Other/C.md",
                "Other/conf.yaml",
                "Other/data.csv",
                "Other/graph.dot",
                "Other/page.html",
                "Other/run.sh",
                "Other/set.json",
            ]
        );
        // A folder and a tag narrow it, as `path:` and `tag:` narrow a search.
        let scoped = |path: Option<&str>, tag: Option<&str>| ReplaceQuery {
            path: path.map(str::to_string),
            tag: tag.map(str::to_string),
            ..query("old", "new")
        };
        assert_eq!(
            paths(&scoped(Some("/notes/"), None)),
            ["Notes/A.md", "Notes/Sub/B.md"]
        );
        assert_eq!(
            paths(&scoped(Some("Notes/Sub/B.md"), None)),
            ["Notes/Sub/B.md"]
        );
        assert_eq!(paths(&scoped(Some("Note"), None)), [] as [&str; 0]);
        assert_eq!(
            paths(&scoped(None, Some("#Work"))),
            ["Notes/A.md", "Notes/Sub/B.md"]
        );
        assert_eq!(
            paths(&scoped(Some("Notes/Sub"), Some("work"))),
            ["Notes/Sub/B.md"]
        );
        assert_eq!(paths(&scoped(Some("Other"), Some("work"))), [] as [&str; 0]);

        // A replace acts on the files its own search lists: anything else named is refused.
        let q = scoped(Some("Notes"), Some("work/now"));
        let pick = |path: &str| ReplaceSelection {
            path: path.into(),
            hash: w.vault.hash_of(path).ok().flatten().unwrap_or_default(),
            matches: vec![0],
        };
        let done = w
            .files
            .replace_in_files(
                &q,
                &[
                    pick("Notes/Sub/B.md"),
                    pick("Notes/A.md"),
                    pick("Other/C.md"),
                    pick("Board.canvas"),
                    pick("old.png"),
                ],
                None,
            )
            .unwrap();
        assert_eq!(done.changed, ["Notes/Sub/B.md"]);
        assert_eq!(done.skipped.len(), 4);
        assert!(
            done.skipped
                .iter()
                .all(|s| s.error == "it is not part of this search"),
            "{:?}",
            done.skipped
        );
        assert_eq!(text(&w, "Board.canvas"), canvas);
        for hidden in [".mosaic/old.md", ".obsidian/old.md", "Notes/.hidden/old.md"] {
            assert_eq!(text(&w, hidden), "old\n");
        }
    }

    #[test]
    fn the_whole_replace_is_undone_as_one_step_however_many_batches_made_it() {
        let files: Vec<(String, String)> = (0..8)
            .map(|i| (format!("N{i}.md"), format!("old {i}\n")))
            .collect();
        let files: Vec<(&str, &str)> = files
            .iter()
            .map(|(p, c)| (p.as_str(), c.as_str()))
            .collect();
        let (_d, w) = app(&files);
        let q = query("old", "new");
        // The app pages through the preview: a batch of files a call (three, in tests).
        let first = w.files.preview_replace(&q, None, 0).unwrap();
        assert_eq!((first.total, first.searched), (Some(8), 3));
        assert_eq!(first.next.as_deref(), Some("N2.md"));
        let second = w
            .files
            .preview_replace(&q, first.next.as_deref(), 3)
            .unwrap();
        assert_eq!(second.total, None);
        assert_eq!(counts(&second), [("N3.md", 1), ("N4.md", 1), ("N5.md", 1)]);
        let third = w
            .files
            .preview_replace(&q, second.next.as_deref(), 6)
            .unwrap();
        assert_eq!((third.searched, third.next.as_deref()), (2, None));

        // And writes it a batch at a time, each joining the first one's operation.
        let one = w.files.replace_in_files(&q, &all(&first), None).unwrap();
        let op = one.operation.expect("an operation");
        let two = w
            .files
            .replace_in_files(&q, &all(&second), Some(op))
            .unwrap();
        assert_eq!(two.operation, Some(op));
        // The run is stopped here: what was written is one operation, the rest is untouched.
        assert_eq!(text(&w, "N5.md"), "new 5\n");
        assert_eq!(text(&w, "N6.md"), "old 6\n");
        let activity = w.files.activity(10).unwrap();
        assert_eq!(activity.len(), 1, "{activity:?}");
        let operation = activity[0].operation.as_ref().unwrap();
        assert_eq!(
            (operation.id, operation.summary.as_str(), operation.changes),
            (op, "Replaced “old” with “new”", 6)
        );

        // N1 changes again before the undo: it is left alone and reported.
        w.files.write("N1.md", "new 1 and more\n", None).unwrap();
        let undone = w.files.undo_operation(op).unwrap();
        assert_eq!(undone.summary, "Replaced “old” with “new”");
        assert_eq!(
            undone.restored,
            ["N0.md", "N2.md", "N3.md", "N4.md", "N5.md"]
        );
        assert_eq!(undone.skipped.len(), 1);
        assert_eq!(text(&w, "N0.md"), "old 0\n");
        assert_eq!(text(&w, "N1.md"), "new 1 and more\n");
        // The undo is an operation too: undoing it replaces again.
        let redone = w.files.undo_operation(undone.operation.unwrap()).unwrap();
        assert_eq!(redone.restored.len(), 5);
        assert_eq!(text(&w, "N0.md"), "new 0\n");

        // Only a replace's own operation can be joined.
        let (_d2, tagged) = app(&[("T.md", "#x old\n")]);
        let other = tagged.files.rename_tag("x", "y", None).unwrap().operation;
        let preview = tagged.files.preview_replace(&q, None, 0).unwrap();
        for bad in [other, Some(4_242)] {
            let err = tagged
                .files
                .replace_in_files(&q, &all(&preview), bad)
                .unwrap_err();
            assert_eq!(err.code(), "not_found");
        }
        assert_eq!(text(&tagged, "T.md"), "#y old\n");
    }

    #[test]
    fn the_run_stops_at_its_limit_and_says_there_is_more() {
        let many = "a ".repeat(MATCH_CAP + 2);
        let (_d, w) = app(&[("A.md", "a a a\n"), ("B.md", &many), ("C.md", "a\n")]);
        let q = query("a", "b");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        assert!(preview.capped);
        assert_eq!(counts(&preview), [("A.md", 3), ("B.md", MATCH_CAP - 3)]);
        assert_eq!(preview.next, None);
        // Exactly the limit is not "more": a file after it without a match doesn't cap the run.
        let exact = format!("{}\n", "a ".repeat(MATCH_CAP));
        let (_d2, full) = app(&[("A.md", &exact), ("B.md", "nothing\n")]);
        let at_limit = full.files.preview_replace_everywhere(&q).unwrap();
        assert!(!at_limit.capped);
        assert_eq!(counts(&at_limit), [("A.md", MATCH_CAP)]);

        // Only the previewed changes are made; running it again takes the next ones.
        let done = w.files.replace_everywhere(&q).unwrap();
        assert!(done.capped);
        assert_eq!(done.replacements, MATCH_CAP);
        assert_eq!(done.changed, ["A.md", "B.md"]);
        assert_eq!(text(&w, "A.md"), "b b b\n");
        assert_eq!(text(&w, "C.md"), "a\n");
        let rest = w.files.replace_everywhere(&q).unwrap();
        assert!(!rest.capped);
        assert_eq!(rest.replacements, 6);
        assert_eq!(text(&w, "B.md"), "b ".repeat(MATCH_CAP + 2));
        assert_eq!(text(&w, "C.md"), "b\n");
    }

    #[test]
    fn deleting_matches_line_endings_and_files_that_would_break() {
        let (_d, w) = app(&[
            ("Win.md", "\u{feff}one old\r\ntwo\r\n"),
            ("set.json", "{\"k\": \"an old value\"}\n"),
            ("broken.json", "{old\n"),
            ("Same.md", "new\n"),
        ]);
        // An empty replacement deletes; the BOM and the Windows line endings stay.
        let done = w.files.replace_everywhere(&query(" old", "")).unwrap();
        assert_eq!(done.changed, ["Win.md", "set.json"]);
        assert_eq!(text(&w, "Win.md"), "\u{feff}one\r\ntwo\r\n");
        assert_eq!(text(&w, "set.json"), "{\"k\": \"an value\"}\n");
        let done = w
            .files
            .replace_everywhere(&ReplaceQuery {
                regex: true,
                ..query("two$", r"2\n3")
            })
            .unwrap();
        assert_eq!(done.changed, ["Win.md"]);
        assert_eq!(text(&w, "Win.md"), "\u{feff}one\r\n2\r\n3\r\n");

        // A JSON file that would stop being JSON is left alone and named, in the preview too;
        // one that was already broken is text like any other.
        let q = query("\"k\"", "k");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        assert!(preview.files.is_empty());
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(
            (
                preview.skipped[0].path.as_str(),
                preview.skipped[0].error.as_str()
            ),
            ("set.json", "the result would not be valid JSON")
        );
        let done = w.files.replace_everywhere(&query("{old", "{}")).unwrap();
        assert_eq!(done.changed, ["broken.json"]);

        // A replacement that changes nothing is not a change: nothing is listed or written.
        let same = w
            .files
            .preview_replace_everywhere(&query("new", "new"))
            .unwrap();
        assert!(same.files.is_empty());
        let done = w.files.replace_everywhere(&query("NEW", "new")).unwrap();
        assert!(done.changed.is_empty());
        assert_eq!(done.operation, None);
        assert!(
            w.files
                .activity(10)
                .unwrap()
                .iter()
                .all(|v| v.path != "Same.md")
        );
    }

    #[test]
    fn files_too_large_to_undo_are_not_touched() {
        let big = format!("old {}\n", "x".repeat(crate::history::MAX_BYTES));
        let near = format!("old {}\n", "x".repeat(crate::history::MAX_BYTES - 10));
        let (_d, w) = app(&[("Big.md", &big), ("Near.md", &near), ("A.md", "old\n")]);
        // Over 2 MB: not looked into, and counted.
        let preview = w
            .files
            .preview_replace_everywhere(&query("old", "new"))
            .unwrap();
        assert_eq!(counts(&preview), [("A.md", 1), ("Near.md", 1)]);
        assert_eq!(preview.unsearched, 1);
        // A result that would be over 2 MB: skipped with the reason.
        let grow = query("old", &"y".repeat(100));
        let preview = w.files.preview_replace_everywhere(&grow).unwrap();
        assert_eq!(counts(&preview), [("A.md", 1)]);
        assert_eq!(preview.skipped.len(), 1);
        assert!(preview.skipped[0].error.contains("over 2 MB"));
        let done = w.files.replace_everywhere(&grow).unwrap();
        assert_eq!(done.changed, ["A.md"]);
        assert_eq!(done.unsearched, 1);
        assert_eq!(text(&w, "Near.md"), near);
        assert_eq!(text(&w, "Big.md"), big);
    }

    #[test]
    fn a_replacement_that_would_be_gigabytes_is_refused_without_being_built() {
        // `$0` is the whole match: 2,500 of them on a megabyte would be 2.5 GB of preview, and
        // as much again to write. It is refused for what it would be, having built none of it.
        let note = format!("{}\n", "x".repeat(1024 * 1024));
        let (_d, w) = app(&[("Big.md", &note), ("Small.md", "tiny\n")]);
        let bomb = ReplaceQuery {
            regex: true,
            ..query("(?s).+", &"$0".repeat(2_500))
        };
        let started = std::time::Instant::now();
        let preview = w.files.preview_replace_everywhere(&bomb).unwrap();
        let skipped: Vec<(&str, &str)> = preview
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.error.as_str()))
            .collect();
        assert_eq!(skipped, [("Big.md", TOO_LARGE)]);
        // The file after it is still looked at, and is small enough to change.
        assert_eq!(counts(&preview), [("Small.md", 1)]);
        assert!(!preview.capped);
        // Named outright, with the hash it has: skipped the same way.
        let direct = [ReplaceSelection {
            path: "Big.md".into(),
            hash: w.vault.hash_of("Big.md").unwrap().unwrap(),
            matches: vec![0],
        }];
        let done = w.files.replace_in_files(&bomb, &direct, None).unwrap();
        assert!(done.changed.is_empty() && done.operation.is_none());
        assert_eq!(done.skipped[0].error, TOO_LARGE);
        let done = w.files.replace_everywhere(&bomb).unwrap();
        assert_eq!(done.changed, ["Small.md"]);
        assert_eq!(done.skipped.len(), 1);
        assert_eq!(text(&w, "Big.md"), note);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(20),
            "{:?}",
            started.elapsed()
        );
    }

    #[test]
    fn a_selection_past_the_limit_is_invalid_and_writes_nothing() {
        let (_d, w) = app(&[("A.md", "a a a\n"), ("B.md", "a a a\n")]);
        let q = query("a", "b");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        let pick = |file: usize, matches: Vec<usize>| ReplaceSelection {
            matches,
            ..all(&preview)[file].clone()
        };
        // A match numbered at or past the limit, up to the largest number there is.
        for index in [MATCH_CAP, usize::MAX - 1, usize::MAX] {
            let err = w
                .files
                .replace_in_files(&q, &[pick(0, vec![0, 1]), pick(1, vec![0, index])], None)
                .unwrap_err();
            assert_eq!(err.code(), "invalid", "{index}: {err}");
        }
        // More matches than one replace makes, however they are spread over the files.
        let half: Vec<usize> = (0..=MATCH_CAP / 2).collect();
        let err = w
            .files
            .replace_in_files(&q, &[pick(0, half.clone()), pick(1, half.clone())], None)
            .unwrap_err();
        assert_eq!(err.code(), "invalid");
        assert!(err.to_string().contains("5000"), "{err}");
        assert_eq!(text(&w, "A.md"), "a a a\n");
        assert_eq!(text(&w, "B.md"), "a a a\n");
        assert!(w.files.activity(10).unwrap().is_empty());
        // The limit is the operation's: a later batch can't take it past it. A match named twice
        // counts once, and the limit itself is allowed.
        let one = w
            .files
            .replace_in_files(&q, &[pick(0, vec![0, 0, 0])], None)
            .unwrap();
        assert_eq!(
            (one.replacements, text(&w, "A.md").as_str()),
            (1, "b a a\n")
        );
        let rest: Vec<usize> = (0..MATCH_CAP - 1).collect();
        let err = w
            .files
            .replace_in_files(&q, &[pick(1, (0..MATCH_CAP).collect())], one.operation)
            .unwrap_err();
        assert_eq!(err.code(), "invalid");
        assert_eq!(text(&w, "B.md"), "a a a\n");
        // B has three matches, so a selection of 4,999 no longer fits what it holds: skipped as
        // changed, not refused for its size.
        let done = w
            .files
            .replace_in_files(&q, &[pick(1, rest)], one.operation)
            .unwrap();
        assert_eq!(done.skipped[0].error, CHANGED);
        // And with that the operation has had its 5,000: nothing more joins it.
        let err = w
            .files
            .replace_in_files(&q, &[pick(1, vec![0])], one.operation)
            .unwrap_err();
        assert_eq!(err.code(), "invalid");
        let fresh = w
            .files
            .replace_in_files(&q, &[pick(1, vec![0])], None)
            .unwrap();
        assert_eq!(fresh.changed, ["B.md"]);
    }

    #[test]
    fn a_file_left_as_it_is_does_not_use_up_the_run_or_end_it() {
        // A JSON list with more matches than a run makes, which the replace would break; a note
        // that would grow past what a version can hold; and, after both, a note to change.
        let list = format!("[{}\"q\"]\n", "\"q\",".repeat(MATCH_CAP + 5));
        let grows = format!("{}\n", "q ".repeat(MATCH_CAP + 5));
        let (_d, w) = app(&[
            ("A.json", &list),
            ("B.md", &grows),
            ("C.md", "one \"q\" here\n"),
        ]);
        let q = query("\"q\"", "q");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        assert!(!preview.capped);
        assert_eq!(counts(&preview), [("C.md", 1)]);
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(preview.skipped[0].path, "A.json");
        let done = w.files.replace_everywhere(&q).unwrap();
        assert!(!done.capped);
        assert_eq!(done.changed, ["C.md"]);
        assert_eq!(text(&w, "C.md"), "one q here\n");
        assert_eq!(text(&w, "A.json"), list);
        // A file whose result is too large is passed the same way.
        let q = query("q", &"y".repeat(1_000));
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        assert!(!preview.capped);
        assert_eq!(counts(&preview), [("C.md", 1)]);
        let skipped: Vec<&str> = preview.skipped.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(skipped, ["A.json", "B.md"]);
        assert!(preview.skipped.iter().all(|s| s.error == TOO_LARGE));
    }

    #[test]
    fn a_file_that_changes_between_its_read_and_its_write_is_left_and_the_rest_go_on() {
        let (dir, w) = app(&[
            ("A.md", "old a\n"),
            ("B.md", "old b\n"),
            ("C.md", "old c\n"),
        ]);
        let root = dir.path().to_path_buf();
        BEFORE_WRITE.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |path| {
                if path == "B.md" {
                    std::fs::write(root.join("B.md"), "old b, saved by another app\n").unwrap();
                }
            }))
        });
        let done = w.files.replace_everywhere(&query("old", "new"));
        BEFORE_WRITE.with(|hook| *hook.borrow_mut() = None);
        let done = done.unwrap();
        assert_eq!(done.changed, ["A.md", "C.md"]);
        assert_eq!(done.replacements, 2);
        assert_eq!(done.skipped.len(), 1);
        assert_eq!(
            (
                done.skipped[0].path.as_str(),
                done.skipped[0].error.as_str()
            ),
            ("B.md", CHANGED)
        );
        assert_eq!(text(&w, "B.md"), "old b, saved by another app\n");
        // The operation holds what was written, and its undo takes exactly that back.
        let undone = w.files.undo_operation(done.operation.unwrap()).unwrap();
        assert_eq!(undone.restored, ["A.md", "C.md"]);
        assert!(undone.skipped.is_empty());
        assert_eq!(text(&w, "B.md"), "old b, saved by another app\n");
    }

    #[test]
    fn a_file_is_offered_in_part_only_if_all_of_it_may_be_replaced() {
        // The run has one change left. Replacing the first `1` keeps the JSON valid and all of
        // them breaks it; the first line of the note fits a file and all three don't.
        let json = "{\"a\": \"x1\", \"b\": 1}\n";
        let long = format!("{}\n", "1".repeat(500_000)).repeat(3);
        let (_d, w) = app(&[("A.json", json), ("B.md", &long), ("C.md", "1 and 1\n")]);
        let q = query("1", "one");
        let preview = w.files.preview_replace(&q, None, MATCH_CAP - 1).unwrap();
        let skipped: Vec<(&str, &str)> = preview
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.error.as_str()))
            .collect();
        assert_eq!(
            skipped,
            [
                ("A.json", "the result would not be valid JSON"),
                ("B.md", TOO_LARGE)
            ]
        );
        // Neither took the change the run had left: the next file has it, and more remain there.
        assert_eq!(counts(&preview), [("C.md", 1)]);
        assert!(preview.capped);
        // Asked for outright, the first match alone, each gets the answer the preview gave.
        let first = |path: &str| ReplaceSelection {
            path: path.into(),
            hash: w.vault.hash_of(path).unwrap().unwrap(),
            matches: vec![0],
        };
        let done = w
            .files
            .replace_in_files(&q, &[first("A.json"), first("B.md"), first("C.md")], None)
            .unwrap();
        assert_eq!(done.changed, ["C.md"]);
        assert_eq!(done.skipped, preview.skipped);
        assert_eq!(text(&w, "A.json"), json);
        assert_eq!(text(&w, "B.md"), long);
        assert_eq!(text(&w, "C.md"), "one and 1\n");
        // With room for every change, both are refused the same way.
        let all = w.files.preview_replace_everywhere(&q).unwrap();
        assert_eq!(counts(&all), [("C.md", 1)]);
        assert_eq!(all.skipped, preview.skipped);
    }

    #[test]
    fn the_whole_replacement_is_what_the_changes_one_by_one_add_up_to() {
        for (find, replace, regex) in [
            ("old", "new", false),
            ("(o)(ld)", "$2-$1\n", true),
            ("old\n", "", false),
            ("é+", "$0$0", true),
        ] {
            let m = Matcher::new(&ReplaceQuery {
                regex,
                ..query(find, replace)
            })
            .unwrap();
            for text in [
                "old and old\n",
                "\u{feff}old\r\nold\r\n",
                "no match\n",
                "ééé old é\nold",
                "old\n",
            ] {
                let scan = m.scan(text, usize::MAX).unwrap();
                assert_eq!(
                    m.replaced_whole(text).unwrap().as_deref(),
                    Some(scan.rewritten(|_| true).as_str()),
                    "{find:?} in {text:?}"
                );
            }
        }
        // More than a file may hold: refused, not built.
        let grows = Matcher::new(&ReplaceQuery {
            regex: true,
            ..query("(?s).+", &"$0".repeat(2_500))
        })
        .unwrap();
        let started = std::time::Instant::now();
        assert_eq!(
            grows.replaced_whole(&"x".repeat(1024 * 1024)).unwrap(),
            None
        );
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_path_hidden_from_an_agent_reads_the_same_whether_or_not_it_exists() {
        let (dir, w) = vault(
            &[
                ("Open/A.md", "old #work\n"),
                ("Private/B.md", "old #work\n"),
                ("Private/Sub/C.md", "old\n"),
                ("Private/pic.png", "old\n"),
                ("Secret.md", "old #work\n"),
            ],
            Source::Agent,
            vec![
                rule("Private", Access::Hidden),
                rule("Secret.md", Access::Hidden),
                rule("Nowhere.md", Access::Hidden),
            ],
        );
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path().join("Private"), dir.path().join("Open/Link"))
            .unwrap();
        // Each pair: a path that is there, and one beside it that isn't.
        let mut pairs = vec![
            ("Private/B.md", "Private/Nope.md"),
            ("Private/Sub/C.md", "Private/Sub/Nope.md"),
            ("Private/Sub/C.md", "Private/None/Nope.md"),
            ("Private/pic.png", "Private/nope.png"),
            ("Private/Sub", "Private/None"),
            ("Secret.md", "Nowhere.md"),
        ];
        if cfg!(unix) {
            pairs.push(("Open/Link/B.md", "Open/Link/Nope.md"));
        }
        let scopes = [
            query("old", "new"),
            ReplaceQuery {
                path: Some("Private".into()),
                ..query("old", "new")
            },
            ReplaceQuery {
                path: Some("Open".into()),
                ..query("old", "new")
            },
            ReplaceQuery {
                tag: Some("work".into()),
                ..query("old", "new")
            },
        ];
        // With the hash the file has, and with one it doesn't: neither tells them apart.
        let hashes = [crate::vault::hash_bytes(b"old #work\n"), "0".repeat(16)];
        for q in &scopes {
            for hash in &hashes {
                for (there, missing) in &pairs {
                    let answer = |path: &str| {
                        let chosen = [ReplaceSelection {
                            path: path.into(),
                            hash: hash.clone(),
                            matches: vec![0],
                        }];
                        let done = w.files.replace_in_files(q, &chosen, None).unwrap();
                        assert!(done.changed.is_empty() && done.proposed.is_empty());
                        assert!(done.operation.is_none());
                        done.skipped[0].error.clone()
                    };
                    assert_eq!(answer(there), answer(missing), "{there} / {missing}: {q:?}");
                    assert_eq!(answer(there), GONE, "{there}: {q:?}");
                }
            }
        }
        assert_eq!(text(&w, "Private/B.md"), "old #work\n");
        assert!(w.files.activity(10).unwrap().is_empty());
    }

    #[test]
    fn what_a_batch_asks_for_counts_against_the_operation_before_it_is_written() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("A.md"), "a\n").unwrap();
        std::fs::write(dir.path().join("B.md"), "a a\n").unwrap();
        let support = tempfile::tempdir().unwrap();
        let db = support.path().join("history.db");
        let open = || {
            let w = Workspace::with_history_file(
                Vault::open(dir.path()).unwrap(),
                Index::in_memory().unwrap(),
                &db,
            );
            w.sync(|_, _| {}).unwrap();
            w
        };
        let (w, watching) = (open(), open());
        let q = query("a", "b");
        let pick = |path: &str, matches: Vec<usize>| ReplaceSelection {
            path: path.into(),
            hash: w.vault.hash_of(path).unwrap().unwrap(),
            matches,
        };
        let first = w
            .files
            .replace_in_files(&q, &[pick("A.md", vec![0])], None)
            .unwrap();
        let operation = first.operation.unwrap();
        let made = move |w: &Workspace| {
            let (_, detail) = w.files.hist().operation(operation).unwrap().unwrap();
            detail["made"].as_u64().unwrap()
        };
        assert_eq!(made(&w), 1);
        // The second batch: when its first file is written, the operation already counts it.
        let seen = std::rc::Rc::new(std::cell::Cell::new(0));
        let at_write = seen.clone();
        BEFORE_WRITE.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |_| at_write.set(made(&watching))))
        });
        let second = w
            .files
            .replace_in_files(&q, &[pick("B.md", vec![0, 1])], Some(operation));
        BEFORE_WRITE.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(second.unwrap().replacements, 2);
        assert_eq!(seen.get(), 3);
        assert_eq!(made(&w), 3);
    }

    #[test]
    fn a_path_is_read_as_the_vault_spells_it_before_anything_is_decided() {
        let (dir, w) = app(&[
            ("Notes/A.md", "old #work\n"),
            ("Notes/B.md", "old #work\n"),
            ("Notes/Sub/C.md", "old #work\n"),
            ("Other/D.md", "old #work\n"),
        ]);
        let scoped = ReplaceQuery {
            path: Some("Notes".into()),
            tag: Some("work".into()),
            ..query("old", "new")
        };
        let pick = |given: &str, real: &str| ReplaceSelection {
            path: given.into(),
            hash: w.vault.hash_of(real).unwrap().unwrap(),
            matches: vec![0],
        };
        // Another spelling of a file in the search is that file; one that climbs out of the
        // folder searched is no path of the vault, and nothing outside the folder is written.
        let done = w
            .files
            .replace_in_files(
                &scoped,
                &[
                    pick("./Notes/A.md", "Notes/A.md"),
                    pick("Notes//B.md", "Notes/B.md"),
                    pick("Notes/./Sub/C.md", "Notes/Sub/C.md"),
                    pick("Notes/../Other/D.md", "Other/D.md"),
                    pick("Notes/Sub/../../Other/D.md", "Other/D.md"),
                    pick("Other/D.md", "Other/D.md"),
                ],
                None,
            )
            .unwrap();
        assert_eq!(done.changed, ["Notes/A.md", "Notes/B.md", "Notes/Sub/C.md"]);
        let skipped: Vec<(&str, &str)> = done
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.error.as_str()))
            .collect();
        assert_eq!(
            skipped,
            [
                (
                    "Notes/../Other/D.md",
                    "invalid path: Notes/../Other/D.md (.. is not allowed)"
                ),
                (
                    "Notes/Sub/../../Other/D.md",
                    "invalid path: Notes/Sub/../../Other/D.md (.. is not allowed)"
                ),
                ("Other/D.md", "it is not part of this search"),
            ]
        );
        assert_eq!(text(&w, "Other/D.md"), "old #work\n");
        // Where the volume ignores case, another case is the same file, under its listed name.
        w.files.undo_operation(done.operation.unwrap()).unwrap();
        let other_case = w
            .files
            .replace_in_files(&scoped, &[pick("notes/a.MD", "Notes/A.md")], None)
            .unwrap();
        if crate::vault::tests::ignores_case(dir.path()) {
            assert_eq!(other_case.changed, ["Notes/A.md"]);
        } else {
            assert!(other_case.changed.is_empty() && other_case.skipped.len() == 1);
        }
    }

    #[test]
    fn no_spelling_of_a_path_reaches_what_an_agent_may_not_see_or_change() {
        let files = [
            ("Open/A.md", "old\n"),
            ("Private/B.md", "old\n"),
            ("Locked/C.md", "old\n"),
        ];
        let (dir, w) = vault(
            &files,
            Source::Agent,
            vec![
                rule("Private", Access::Hidden),
                rule("Locked", Access::ReadOnly),
            ],
        );
        let q = query("old", "new");
        let hash = crate::vault::hash_bytes(b"old\n");
        let mut spellings = vec![
            "./Private/B.md",
            "Private//B.md",
            "Private/./B.md",
            "Open/../Private/B.md",
            "/Private/B.md",
            "Locked/./C.md",
            "Open/../Locked/C.md",
        ];
        if crate::vault::tests::ignores_case(dir.path()) {
            spellings.extend(["private/b.md", "PRIVATE/B.MD", "locked/c.md"]);
        }
        let chosen: Vec<ReplaceSelection> = spellings
            .iter()
            .map(|path| ReplaceSelection {
                path: path.to_string(),
                hash: hash.clone(),
                matches: vec![0],
            })
            .collect();
        let done = w.files.replace_in_files(&q, &chosen, None).unwrap();
        assert!(done.changed.is_empty() && done.proposed.is_empty());
        assert_eq!(done.skipped.len(), spellings.len());
        for (path, content) in &files {
            assert_eq!(text(&w, path), *content, "{path}");
        }
        // What is hidden reads as gone, however it was spelled, and what is no path of the vault
        // is refused as that whatever it names: never as "read-only" or "changed".
        for s in &done.skipped {
            if s.path.contains("..") || s.path.starts_with('/') {
                assert!(
                    s.error.starts_with("invalid path"),
                    "{}: {}",
                    s.path,
                    s.error
                );
            } else if s.path.to_lowercase().contains("private") {
                assert_eq!(s.error, GONE, "{}", s.path);
            } else {
                assert!(s.error.contains("read-only"), "{}: {}", s.path, s.error);
            }
        }
    }

    #[test]
    fn only_the_caller_that_began_a_replace_adds_to_it_and_only_with_its_query() {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in [
            ("A.md", "old a\n"),
            ("B.md", "old b\n"),
            ("C.md", "old c\n"),
        ] {
            std::fs::write(dir.path().join(p), c).unwrap();
        }
        let support = tempfile::tempdir().unwrap();
        let db = support.path().join("history.db");
        let open = || {
            Workspace::with_history_file(
                Vault::open(dir.path()).unwrap(),
                Index::in_memory().unwrap(),
                &db,
            )
        };
        let person = open();
        person.sync(|_, _| {}).unwrap();
        let agent = open().with_source(Source::Agent);
        agent.set_actor("claude-code");
        agent.sync(|_, _| {}).unwrap();
        let other = open().with_source(Source::Agent);
        other.set_actor("another-agent");
        other.sync(|_, _| {}).unwrap();

        let q = query("old", "new");
        let pick = |w: &Workspace, path: &str| {
            vec![ReplaceSelection {
                path: path.into(),
                hash: w.vault.hash_of(path).unwrap().unwrap(),
                matches: vec![0],
            }]
        };
        let mine = person
            .files
            .replace_in_files(&q, &pick(&person, "A.md"), None)
            .unwrap()
            .operation;
        // An agent can't put its writes into the person's operation, nor one agent into another's.
        for w in [&agent, &other] {
            let err = w
                .files
                .replace_in_files(&q, &pick(w, "B.md"), mine)
                .unwrap_err();
            assert_eq!(err.code(), "not_found");
        }
        let theirs = agent
            .files
            .replace_in_files(&q, &pick(&agent, "B.md"), None)
            .unwrap()
            .operation;
        assert!(theirs.is_some() && theirs != mine);
        for (w, op) in [(&person, theirs), (&other, theirs)] {
            let err = w
                .files
                .replace_in_files(&q, &pick(w, "C.md"), op)
                .unwrap_err();
            assert_eq!(err.code(), "not_found");
        }
        // Nor does another query join it: the operation is named for one replace.
        let err = person
            .files
            .replace_in_files(&query("old", "other"), &pick(&person, "C.md"), mine)
            .unwrap_err();
        assert_eq!(err.code(), "not_found");
        assert_eq!(
            std::fs::read_to_string(dir.path().join("C.md")).unwrap(),
            "old c\n"
        );
        // Each still adds to its own.
        let done = person
            .files
            .replace_in_files(&q, &pick(&person, "C.md"), mine)
            .unwrap();
        assert_eq!((done.operation, done.changed.len()), (mine, 1));
        let undone = person.files.undo_operation(mine.unwrap()).unwrap();
        assert_eq!(undone.restored, ["A.md", "C.md"]);
    }

    #[test]
    fn a_query_that_cant_run_is_invalid_and_changes_nothing() {
        let (_d, w) = app(&[("A.md", "a word\n")]);
        let regex = |find: &str| ReplaceQuery {
            regex: true,
            ..query(find, "x")
        };
        for q in [
            query("", "x"),
            regex("(unclosed"),
            regex("a*"),
            regex(r"\b"),
        ] {
            for err in [
                w.files.preview_replace(&q, None, 0).err(),
                w.files.preview_replace_everywhere(&q).err(),
                w.files.replace_everywhere(&q).err(),
                w.files.replace_in_files(&q, &[], None).err(),
            ] {
                // `\b` only fails where it matches nothing, which an empty selection never asks.
                if let Some(err) = err {
                    assert_eq!(err.code(), "invalid", "{q:?}: {err}");
                } else {
                    assert_eq!(q.find, r"\b");
                }
            }
        }
        assert_eq!(text(&w, "A.md"), "a word\n");
        assert!(w.files.activity(10).unwrap().is_empty());
    }

    #[test]
    fn an_agents_replace_follows_its_folder_rules() {
        let files = [
            ("Open/A.md", "old open\n"),
            ("Locked/B.md", "old locked\n"),
            ("Locked/None.md", "nothing\n"),
            ("Private/C.md", "old private\n"),
            ("Review/D.md", "old reviewed\n"),
        ];
        let (_d, w) = vault(
            &files,
            Source::Agent,
            vec![
                rule("Locked", Access::ReadOnly),
                rule("Private", Access::Hidden),
                rule("Review", Access::Review),
            ],
        );
        let q = query("old", "new");
        let preview = w.files.preview_replace_everywhere(&q).unwrap();
        assert_eq!(counts(&preview), [("Open/A.md", 1), ("Review/D.md", 1)]);
        // A read-only note with a match is named; one without, and a hidden one, are not.
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(preview.skipped[0].path, "Locked/B.md");
        assert!(preview.skipped[0].error.contains("read-only"));
        assert_eq!(preview.total, Some(4));

        let done = w.files.replace_everywhere(&q).unwrap();
        assert_eq!(done.changed, ["Open/A.md"]);
        assert_eq!(done.skipped, preview.skipped);
        assert_eq!(done.proposed.len(), 1);
        assert_eq!(done.proposed[0].path, "Review/D.md");
        let said = serde_json::to_string(&(&preview, &done)).unwrap();
        assert!(!said.contains("Private"), "{said}");
        assert_eq!(text(&w, "Open/A.md"), "new open\n");
        for (path, content) in &files[1..] {
            assert_eq!(text(&w, path), *content, "{path}");
        }
        // The proposal holds the replaced text, and a second run extends it rather than redo it.
        let proposals = w.review().list(false, 10).unwrap();
        assert_eq!(proposals.len(), 1);
        assert_eq!(proposals[0].path, "Review/D.md");
        let again = w.files.replace_everywhere(&q).unwrap();
        assert!(again.changed.is_empty() && again.proposed.is_empty());
        // A hidden note named outright reads as one that isn't there, as a missing one does.
        let pick = |path: &str| ReplaceSelection {
            path: path.into(),
            hash: String::new(),
            matches: vec![0],
        };
        let direct = w
            .files
            .replace_in_files(&q, &[pick("Private/C.md"), pick("Open/Nope.md")], None)
            .unwrap();
        let reasons: Vec<&str> = direct.skipped.iter().map(|s| s.error.as_str()).collect();
        assert_eq!(reasons, ["it is gone", "it is gone"]);
        // The agent's undo is one step too.
        let undone = w.files.undo_operation(done.operation.unwrap()).unwrap();
        assert_eq!(undone.restored, ["Open/A.md"]);
        assert_eq!(text(&w, "Open/A.md"), "old open\n");
    }

    #[test]
    fn an_agent_limited_to_some_folders_proposes_the_rest() {
        let (_d, w) = vault(
            &[("Daily/A.md", "old\n"), ("Notes/B.md", "old\n")],
            Source::Agent,
            Vec::new(),
        );
        let w = w.with_change_allowlist(vec!["Daily".into()]);
        let done = w.files.replace_everywhere(&query("old", "new")).unwrap();
        assert_eq!(done.changed, ["Daily/A.md"]);
        assert_eq!(done.proposed.len(), 1);
        assert_eq!(done.proposed[0].path, "Notes/B.md");
        assert_eq!(text(&w, "Notes/B.md"), "old\n");
    }

    #[test]
    fn the_kinds_looked_at_are_the_text_kinds_the_index_keeps_whole() {
        assert_eq!(
            kind_names(),
            [
                "markdown", "text", "csv", "json", "yaml", "graphviz", "html", "code"
            ]
        );
        for kind in KINDS {
            assert!(kind.is_text(), "{kind:?}");
        }
    }
}
