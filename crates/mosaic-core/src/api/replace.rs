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
            return Some("the result would be over 2 MB, too large to keep a version of".into());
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
            if !scan.found.is_empty() {
                match Self::replace_refusal(path, &text, &scan.rewritten(|_| true)) {
                    Some(error) => out.skipped.push(FailedLink {
                        path: path.clone(),
                        error,
                    }),
                    None => {
                        left -= scan.found.len();
                        out.files.push(ReplaceFile {
                            path: path.clone(),
                            hash,
                            matches: scan.shown(),
                        });
                    }
                }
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
    /// still undone in one step.
    pub fn replace_in_files(
        &self,
        query: &ReplaceQuery,
        files: &[ReplaceSelection],
        operation: Option<i64>,
    ) -> Result<Replaced> {
        self.require_history()?;
        let matcher = Matcher::new(query).map_err(Error::Invalid)?;
        let scope = self.replace_scope(query)?;
        let tagged: Option<HashSet<String>> = match &scope.tag {
            Some(tag) => Some(self.reading().paths_with_tag(tag)?.into_iter().collect()),
            None => None,
        };
        let agent = self.source() != Source::App;
        let joined = match operation {
            Some(id) => {
                let known = self.hist().operation(id)?;
                if !known.is_some_and(|(_, detail)| detail.get("replace").is_some()) {
                    return Err(Error::NotFound(format!("replace operation {id}")));
                }
                Some(id)
            }
            None => None,
        };
        let operation = joined.or_else(|| {
            self.hist()
                .begin_operation(
                    &crate::replace::summary(query),
                    &serde_json::json!({ "replace": query }),
                )
                .ok()
        });
        let mut out = Replaced::default();
        for file in files {
            let path = &file.path;
            let mut skip = |error: String| {
                out.skipped.push(FailedLink {
                    path: path.clone(),
                    error,
                })
            };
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
            let Some(limit) = chosen.iter().max().map(|last| last + 1) else {
                continue;
            };
            let scan = matcher.scan(&text, limit).map_err(Error::Invalid)?;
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
            let write = || self.write(path, &after, Some(&hash));
            let written = match operation {
                Some(id) => crate::history::within_operation(id, write),
                None => write(),
            };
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
        if let Some(id) = operation {
            if joined.is_none() && out.changed.is_empty() {
                let _ = self.hist().cancel_operation(id);
            } else {
                out.operation = Some(id);
            }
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
