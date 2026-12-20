//! Renaming a tag across the vault (or merging it into another), and undoing an operation: the
//! changes made together by one such rename.

use super::*;
use crate::tags::{self, TagRename};
use std::sync::LazyLock;

/// A note a tag rename changes: its hash when the preview read it, and how many tags in it take
/// the new name.
#[derive(Debug, Clone, Serialize, serde::Deserialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TagFile {
    pub path: String,
    pub hash: String,
    #[serde(default)]
    pub occurrences: usize,
}

/// What renaming a tag would do, before anything is written.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TagRenamePreview {
    /// The tag as the vault spells it.
    pub from: String,
    /// The name its occurrences get: as typed, or as the vault already spells the tag it joins.
    pub to: String,
    /// Nothing to do: every note already spells the tag that way.
    pub unchanged: bool,
    /// `to` is already in use: the two become one tag.
    pub merge: bool,
    /// Notes that carry `to` (or a tag nested under it) before the rename.
    pub notes_with_target: usize,
    /// Tags nested under `from`, renamed with it (`project/alpha` when `project` is renamed).
    pub nested: Vec<String>,
    /// The notes it changes.
    pub files: Vec<TagFile>,
    /// Notes that carry the tag but would be left as they are, and why.
    pub skipped: Vec<FailedLink>,
    /// Saved searches and queries among the bookmarks that name the tag and would follow.
    pub bookmarks: usize,
}

/// What a tag rename did.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TagRenamed {
    pub from: String,
    pub to: String,
    pub unchanged: bool,
    pub merge: bool,
    pub nested: Vec<String>,
    /// The notes that were changed.
    pub changed: Vec<String>,
    /// How many tags took the new name in them.
    pub occurrences: usize,
    /// Notes left as they were, and why: changed since the preview, read-only for the agent, or
    /// tags written in a way that can't be rewritten safely.
    pub skipped: Vec<FailedLink>,
    /// Notes whose rename waits for the person's review (an agent's, in a folder under review).
    pub proposed: Vec<ProposedLink>,
    /// Saved searches and queries among the bookmarks that were updated.
    pub bookmarks: usize,
    /// The id that undoes the whole rename (`FileService::undo_operation`), when it changed
    /// anything.
    pub operation: Option<i64>,
}

/// What undoing an operation did.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct OperationUndone {
    /// What was undone ("Renamed #old to #new").
    pub summary: String,
    /// The notes put back as they were before the operation.
    pub restored: Vec<String>,
    /// Notes left as they are, and why (changed again since, or gone).
    pub skipped: Vec<FailedLink>,
    /// Notes whose undo waits for the person's review.
    pub proposed: Vec<ProposedLink>,
    /// Bookmarks put back.
    pub bookmarks: usize,
    /// The undo is an operation too: undoing it does the rename again.
    pub operation: Option<i64>,
}

/// What a rename covers, from the index alone.
struct Scope {
    rename: TagRename,
    preview: TagRenamePreview,
    /// The new name is the tag's own, in any case: a note changes only where it spells it another
    /// way.
    same: bool,
    /// The notes that carry the tag or a tag nested under it, by path.
    candidates: Vec<String>,
}

/// `tag:` filters in a saved search or query: the filter with what precedes it, then its values.
static TAG_FILTER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)((?:^|[\s(])-?tag:)([^\s"()]+)"#).expect("valid"));

/// A saved search or query with its `tag:` filters renamed, if it names the tag.
fn renamed_filters(saved: &str, rename: &TagRename) -> Option<String> {
    let (prefix, query) = ["search:", "query:"]
        .iter()
        .find_map(|p| Some((*p, saved.strip_prefix(p)?)))?;
    let out = TAG_FILTER.replace_all(query, |c: &regex::Captures| {
        let values: Vec<String> = c[2]
            .split('|')
            .map(|value| {
                let name = value.trim_start_matches('#');
                match rename.apply(name) {
                    Some(to) => format!("{}{to}", &value[..value.len() - name.len()]),
                    None => value.to_string(),
                }
            })
            .collect();
        format!("{}{}", &c[1], values.join("|"))
    });
    (out != query).then(|| format!("{prefix}{out}"))
}

/// The spelling most notes use; of two used as much, the first in byte order (as the tag list).
fn listed_spelling(spellings: &HashMap<String, usize>) -> Option<String> {
    spellings
        .iter()
        .max_by(|(a, an), (b, bn)| an.cmp(bn).then_with(|| b.cmp(a)))
        .map(|(tag, _)| tag.clone())
}

impl FileService {
    /// What `rename_tag` would do: the notes it changes (with the hash each has now), whether the
    /// new name is already a tag (a merge) and the nested tags that follow. Nothing is written.
    pub fn preview_tag_rename(&self, from: &str, to: &str) -> Result<TagRenamePreview> {
        let Scope {
            rename,
            mut preview,
            same,
            candidates,
        } = self.tag_scope(from, to)?;
        for path in candidates {
            match self.tag_rewrite(&path, &rename) {
                Ok(Some((hash, rewritten))) => preview.files.push(TagFile {
                    path,
                    hash,
                    occurrences: rewritten.occurrences,
                }),
                Ok(None) => {}
                Err(error) => preview.skipped.push(FailedLink { path, error }),
            }
        }
        preview.bookmarks = self.bookmark_renames(&rename).len();
        preview.unchanged = same
            && preview.files.is_empty()
            && preview.skipped.is_empty()
            && preview.bookmarks == 0;
        Ok(preview)
    }

    /// Renames the tag `from` to `to` in every note: frontmatter `tags` and inline `#tags`, and
    /// the tags nested under it (`from/x` becomes `to/x`). When `to` is already a tag the two
    /// merge. Each note is written through the normal write path, so an agent's folder rules and
    /// review apply. With `expected` (the files of a preview), a note that changed since, or that
    /// wasn't in the preview, is skipped and reported, never overwritten. The whole rename is one
    /// operation in the history (`undo_operation`). Saved searches and queries among the
    /// bookmarks follow.
    pub fn rename_tag(
        &self,
        from: &str,
        to: &str,
        expected: Option<&[TagFile]>,
    ) -> Result<TagRenamed> {
        self.require_history()?;
        let Scope {
            rename,
            preview,
            same,
            candidates,
        } = self.tag_scope(from, to)?;
        let mut out = TagRenamed {
            from: preview.from,
            to: preview.to,
            unchanged: false,
            merge: preview.merge,
            nested: preview.nested,
            changed: Vec::new(),
            occurrences: 0,
            skipped: Vec::new(),
            proposed: Vec::new(),
            bookmarks: 0,
            operation: None,
        };
        let expected: Option<HashMap<&str, &str>> = expected.map(|files| {
            files
                .iter()
                .map(|f| (f.path.as_str(), f.hash.as_str()))
                .collect()
        });
        let bookmarks = self.bookmark_renames(&rename);
        let summary = if out.merge {
            format!("Merged #{} into #{}", out.from, out.to)
        } else {
            format!("Renamed #{} to #{}", out.from, out.to)
        };
        let operation = self
            .hist()
            .begin_operation(&summary, &serde_json::json!({ "bookmarks": bookmarks }))
            .ok();
        const CHANGED: &str = "it changed since the preview";
        for path in candidates {
            let (hash, rewritten) = match self.tag_rewrite(&path, &rename) {
                Ok(Some(found)) => found,
                Ok(None) => continue,
                Err(error) => {
                    out.skipped.push(FailedLink { path, error });
                    continue;
                }
            };
            if let Some(expected) = &expected {
                let problem = match expected.get(path.as_str()) {
                    None => Some("it got the tag after the preview"),
                    Some(seen) if *seen != hash => Some(CHANGED),
                    Some(_) => None,
                };
                if let Some(problem) = problem {
                    out.skipped.push(FailedLink {
                        path,
                        error: problem.into(),
                    });
                    continue;
                }
            }
            let write = || self.write(&path, &rewritten.text, Some(&hash));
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
                    out.occurrences += rewritten.occurrences;
                    out.changed.push(w.path);
                }
                Err(e) => out.skipped.push(FailedLink {
                    path,
                    error: match e {
                        Error::Conflict { .. } => CHANGED.into(),
                        e => e.to_string(),
                    },
                }),
            }
        }
        out.bookmarks = self.replace_bookmarks(&bookmarks);
        if let Some(id) = operation {
            if out.changed.is_empty() && out.bookmarks == 0 {
                let _ = self.hist().cancel_operation(id);
            } else {
                out.operation = Some(id);
            }
        }
        out.unchanged = same
            && out.changed.is_empty()
            && out.skipped.is_empty()
            && out.proposed.is_empty()
            && out.bookmarks == 0;
        Ok(out)
    }

    /// Undoes an operation (a tag rename) as one step: every note it changed goes back to how it
    /// was before, through the normal write path, and its bookmarks go back too. A note that
    /// changed again since is left as it is and reported. The undo is itself an operation.
    pub fn undo_operation(&self, id: i64) -> Result<OperationUndone> {
        self.require_history()?;
        let missing = || Error::NotFound(format!("operation {id}"));
        let (operation, detail) = self.hist().operation(id)?.ok_or_else(missing)?;
        let summary = undo_summary(&operation.summary);
        // A move to the Trash, and the undo of one (see `api::trash`).
        if detail.get("trash").is_some() {
            return self.undo_trash(id, operation, &detail, summary);
        }
        if detail.get("untrash").is_some() {
            return self.redo_trash(operation, &detail, summary);
        }
        let versions: Vec<Version> = self
            .hist()
            .operation_versions(id)?
            .into_iter()
            // A note hidden from the caller is neither undone nor named.
            .filter(|v| self.check_read(&v.path).is_ok())
            .collect();
        let bookmarks: Vec<(String, String)> = detail
            .get("bookmarks")
            .and_then(|b| serde_json::from_value::<Vec<(String, String)>>(b.clone()).ok())
            .unwrap_or_default()
            .into_iter()
            .map(|(before, after)| (after, before))
            .collect();
        if versions.is_empty() && bookmarks.is_empty() {
            return Err(missing());
        }
        let undo = self
            .hist()
            .begin_operation(&summary, &serde_json::json!({ "bookmarks": bookmarks }))
            .ok();
        let mut out = OperationUndone {
            summary: operation.summary,
            restored: Vec::new(),
            skipped: Vec::new(),
            proposed: Vec::new(),
            bookmarks: 0,
            operation: None,
        };
        for v in versions {
            let change = || self.undo_change(v.id);
            let undone = match undo {
                Some(op) => crate::history::within_operation(op, change),
                None => change(),
            };
            match undone {
                Ok(Undone {
                    path,
                    review: Some(review),
                }) => out.proposed.push(ProposedLink { path, review }),
                Ok(u) => out.restored.push(u.path),
                Err(e) => out.skipped.push(FailedLink {
                    path: v.path,
                    error: match e {
                        Error::Conflict { .. } => "it changed again since".into(),
                        Error::NotFound(_) => "it is gone".into(),
                        e => e.to_string(),
                    },
                }),
            }
        }
        out.bookmarks = self.replace_bookmarks(&bookmarks);
        if let Some(op) = undo {
            if out.restored.is_empty() && out.bookmarks == 0 {
                let _ = self.hist().cancel_operation(op);
            } else {
                out.operation = Some(op);
            }
        }
        Ok(out)
    }

    /// What a rename of `from` to `to` covers, read from the index in one pass: both names
    /// checked, the spellings in use, whether it is a merge, and the notes to rewrite.
    fn tag_scope(&self, from: &str, to: &str) -> Result<Scope> {
        let (from, typed) = (tags::normalize(from), tags::normalize(to));
        if from.is_empty() {
            return Err(Error::Invalid("Name the tag to rename.".into()));
        }
        if !tags::is_valid(&typed) {
            return Err(Error::Invalid(if typed.is_empty() {
                "Give the tag a name.".to_string()
            } else {
                format!(
                    "“{typed}” can't be a tag: a tag is letters, digits, _ and -, with / between nested parts, and can't be only digits."
                )
            }));
        }
        let (from_key, to_key) = (tags::key(&from), tags::key(&typed));
        let visibility = self.visibility()?;
        let rows = {
            let index = self.reading();
            index.tags_under(&[from_key.as_str(), to_key.as_str()])?
        };
        // Notes per spelling of the two tags themselves, and of each tag nested under `from`.
        let mut from_spellings: HashMap<String, usize> = HashMap::new();
        let mut to_spellings: HashMap<String, usize> = HashMap::new();
        let mut nested: HashMap<String, HashMap<String, usize>> = HashMap::new();
        let mut candidates: Vec<String> = Vec::new();
        let mut with_target: Vec<&str> = Vec::new();
        for (path, tag) in &rows {
            if visibility.hides && !visibility.sees(path) {
                continue;
            }
            let key = tags::key(tag);
            if tags::is_under(&key, &from_key) {
                if candidates.last() != Some(path) {
                    candidates.push(path.clone());
                }
                if key == from_key {
                    *from_spellings.entry(tag.clone()).or_default() += 1;
                } else {
                    *nested
                        .entry(key)
                        .or_default()
                        .entry(tag.clone())
                        .or_default() += 1;
                }
            } else if tags::is_under(&key, &to_key) {
                if with_target.last() != Some(&path.as_str()) {
                    with_target.push(path);
                }
                if key == to_key {
                    *to_spellings.entry(tag.clone()).or_default() += 1;
                }
            }
        }
        if candidates.is_empty() {
            return Err(Error::NotFound(format!("tag #{from}")));
        }
        let mut nested: Vec<String> = nested.values().filter_map(listed_spelling).collect();
        nested.sort();
        let listed = listed_spelling(&from_spellings).unwrap_or(from);
        // One spelling per tag: a tag that joins another takes the name the vault lists it under.
        let to = listed_spelling(&to_spellings).unwrap_or(typed);
        let preview = TagRenamePreview {
            unchanged: false,
            from: listed,
            merge: !with_target.is_empty(),
            notes_with_target: with_target.len(),
            nested,
            files: Vec::new(),
            skipped: Vec::new(),
            bookmarks: 0,
            to: to.clone(),
        };
        Ok(Scope {
            rename: TagRename::new(&from_key, &to),
            same: from_key == to_key,
            candidates,
            preview,
        })
    }

    /// The note at `path` with the tag renamed and its hash now: `Ok(None)` when nothing in it
    /// changes, `Err` (with the reason) when it must be left as it is. An agent rewrites the note
    /// as it sees it (its pending proposal included) and only where it may write.
    fn tag_rewrite(
        &self,
        path: &str,
        rename: &TagRename,
    ) -> std::result::Result<Option<(String, tags::Rewritten)>, String> {
        let app = self.source() == Source::App;
        if !app {
            self.check_write(path).map_err(|e| e.to_string())?;
        }
        let read = if app {
            Ok(self.text_of(path))
        } else {
            self.text_to_edit(path)
        };
        let Some((text, hash)) = read.map_err(|e| e.to_string())? else {
            return Err("it can't be read as text".into());
        };
        let kind = FileKind::of(std::path::Path::new(path));
        Ok(tags::rename_in(kind, &text, rename)?.map(|rewritten| (hash, rewritten)))
    }

    /// The bookmarks (saved searches and queries) that name the tag, as (now, renamed). None when
    /// the caller may not change bookmarks.
    fn bookmark_renames(&self, rename: &TagRename) -> Vec<(String, String)> {
        if self.app_write_refusal(AppScope::Bookmarks).is_some() {
            return Vec::new();
        }
        self.bookmarks()
            .into_iter()
            .filter_map(|b| {
                let after = renamed_filters(&b.path, rename)?;
                Some((b.path, after))
            })
            .collect()
    }

    /// Replaces each bookmark `.0` still in the list with `.1` (dropping it if `.1` is there
    /// already). How many were replaced.
    fn replace_bookmarks(&self, pairs: &[(String, String)]) -> usize {
        if pairs.is_empty() || self.app_write_refusal(AppScope::Bookmarks).is_some() {
            return 0;
        }
        let mut replaced = 0;
        let _ = crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            for (before, after) in pairs {
                let Some(at) = list.iter().position(|b| b == before) else {
                    continue;
                };
                if list.contains(after) {
                    list.remove(at);
                } else {
                    list[at] = after.clone();
                }
                replaced += 1;
            }
            replaced > 0
        });
        replaced
    }
}

/// What undoing an operation summed up as `summary` is called: "Undid: …", or "Redid: …" for
/// the undo of an undo.
fn undo_summary(summary: &str) -> String {
    match summary.strip_prefix("Undid: ") {
        Some(original) => format!("Redid: {original}"),
        None => format!(
            "Undid: {}",
            summary.strip_prefix("Redid: ").unwrap_or(summary)
        ),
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

    fn tag_list(w: &Workspace) -> Vec<(String, usize)> {
        let mut tags: Vec<_> = w
            .tags()
            .unwrap()
            .into_iter()
            .map(|t| (t.tag, t.count))
            .collect();
        tags.sort();
        tags
    }

    const NOTES: &[(&str, &str)] = &[
        (
            "A.md",
            "---\ntags: [project, keep]\n---\n# A\n\n#project/alpha and `#project` in code.\n",
        ),
        ("B.md", "Inline #Project here.\n\n```\n#project\n```\n"),
        ("C.md", "Only #project/beta and #projects.\n"),
        ("D.md", "No tags, just https://x.y/#project.\n"),
    ];

    #[test]
    fn a_rename_reaches_every_note_and_the_nested_tags() {
        let (_d, w) = app(NOTES);
        let preview = w.files.preview_tag_rename("#project", "work").unwrap();
        assert_eq!(
            (preview.from.as_str(), preview.to.as_str()),
            // Two spellings used as much: the first in byte order, as the tag list shows it.
            ("Project", "work")
        );
        assert!(!preview.merge && !preview.unchanged);
        assert_eq!(preview.nested, ["project/alpha", "project/beta"]);
        let seen: Vec<(&str, usize)> = preview
            .files
            .iter()
            .map(|f| (f.path.as_str(), f.occurrences))
            .collect();
        assert_eq!(seen, [("A.md", 2), ("B.md", 1), ("C.md", 1)]);
        // A preview writes nothing.
        assert_eq!(text(&w, "B.md"), NOTES[1].1);

        let done = w
            .files
            .rename_tag("project", "work", Some(&preview.files))
            .unwrap();
        assert_eq!(done.changed, ["A.md", "B.md", "C.md"]);
        assert_eq!(done.occurrences, 4);
        assert!(done.skipped.is_empty() && done.proposed.is_empty());
        assert_eq!(
            text(&w, "A.md"),
            "---\ntags: [work, keep]\n---\n# A\n\n#work/alpha and `#project` in code.\n"
        );
        assert_eq!(
            text(&w, "B.md"),
            "Inline #work here.\n\n```\n#project\n```\n"
        );
        assert_eq!(text(&w, "C.md"), "Only #work/beta and #projects.\n");
        assert_eq!(text(&w, "D.md"), NOTES[3].1);
        // The index follows at once.
        assert_eq!(
            tag_list(&w),
            [
                ("keep".to_string(), 1),
                ("projects".to_string(), 1),
                ("work".to_string(), 3),
                ("work/alpha".to_string(), 1),
                ("work/beta".to_string(), 1),
            ]
        );
    }

    #[test]
    fn a_nested_tag_renamed_alone_leaves_its_parent_and_siblings() {
        let (_d, w) = app(NOTES);
        let done = w.files.rename_tag("project/alpha", "done", None).unwrap();
        assert_eq!(done.changed, ["A.md"]);
        assert!(done.nested.is_empty());
        assert_eq!(
            text(&w, "A.md"),
            "---\ntags: [project, keep]\n---\n# A\n\n#done and `#project` in code.\n"
        );
        assert_eq!(text(&w, "C.md"), NOTES[2].1);
    }

    #[test]
    fn renaming_onto_a_tag_in_use_merges_and_keeps_its_spelling() {
        let (_d, w) = app(&[
            ("A.md", "---\ntags: [draft, Idea]\n---\n#draft\n"),
            ("B.md", "#draft only\n"),
            ("C.md", "#Idea already\n"),
            ("D.md", "#idea/later too\n"),
        ]);
        let preview = w.files.preview_tag_rename("draft", "idea").unwrap();
        assert!(preview.merge);
        // "2 notes have #draft; 3 already have #Idea": what a click on the tag finds.
        assert_eq!(preview.files.len(), 2);
        assert_eq!(preview.notes_with_target, 3);
        // One spelling per tag: the merged tag keeps the name the vault lists it under.
        assert_eq!(preview.to, "Idea");
        let done = w
            .files
            .rename_tag("draft", "idea", Some(&preview.files))
            .unwrap();
        assert!(done.merge);
        // The note that had both keeps one in its frontmatter.
        assert_eq!(text(&w, "A.md"), "---\ntags: [Idea]\n---\n#Idea\n");
        assert_eq!(text(&w, "B.md"), "#Idea only\n");
        assert_eq!(
            tag_list(&w),
            [("Idea".to_string(), 4), ("idea/later".to_string(), 1)]
        );
    }

    #[test]
    fn a_note_that_changed_since_the_preview_is_skipped_not_overwritten() {
        let (_d, w) = app(&[("A.md", "#old a\n"), ("B.md", "#old b\n"), ("C.md", "c\n")]);
        let preview = w.files.preview_tag_rename("old", "new").unwrap();
        // The person keeps typing in B, and tags C, before confirming.
        w.files.write("B.md", "#old b, edited\n", None).unwrap();
        w.files.write("C.md", "c #old\n", None).unwrap();
        let done = w
            .files
            .rename_tag("old", "new", Some(&preview.files))
            .unwrap();
        assert_eq!(done.changed, ["A.md"]);
        assert_eq!(
            done.skipped,
            [
                FailedLink {
                    path: "B.md".into(),
                    error: "it changed since the preview".into()
                },
                FailedLink {
                    path: "C.md".into(),
                    error: "it got the tag after the preview".into()
                },
            ]
        );
        assert_eq!(text(&w, "A.md"), "#new a\n");
        assert_eq!(text(&w, "B.md"), "#old b, edited\n");
        assert_eq!(text(&w, "C.md"), "c #old\n");
        // Without a preview (the command line, an agent), every note is renamed as it is now.
        let rest = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(rest.changed, ["B.md", "C.md"]);
    }

    #[test]
    fn the_new_name_must_be_a_tag_and_the_old_one_in_use() {
        let (_d, w) = app(NOTES);
        for bad in ["two words", "123", "a//b", "/a", "a/", "", "#", "a.b"] {
            let err = w.files.preview_tag_rename("project", bad).unwrap_err();
            assert_eq!(err.code(), "invalid", "{bad:?}: {err}");
            assert_eq!(
                w.files.rename_tag("project", bad, None).unwrap_err().code(),
                "invalid"
            );
        }
        assert_eq!(
            w.files.preview_tag_rename("", "x").unwrap_err().code(),
            "invalid"
        );
        let err = w.files.preview_tag_rename("nowhere", "x").unwrap_err();
        assert_eq!(err.code(), "not_found");
        assert_eq!(err.to_string(), "not found: tag #nowhere");
        // A tag only starting the same isn't it.
        assert!(w.files.preview_tag_rename("proj", "x").is_err());
        assert_eq!(text(&w, "A.md"), NOTES[0].1);
    }

    #[test]
    fn the_same_name_is_a_no_op_and_a_change_of_case_respells() {
        let (_d, w) = app(&[
            ("A.md", "#Project\n"),
            ("B.md", "#Project/x\n"),
            ("C.md", "#project\n"),
            ("D.md", "#Project\n"),
        ]);
        // The name the vault lists it under: only the note that spells it another way changes.
        let preview = w.files.preview_tag_rename("project", "Project").unwrap();
        assert!(!preview.unchanged && !preview.merge);
        assert_eq!(preview.from, "Project");
        let paths: Vec<&str> = preview.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["C.md"]);
        let done = w.files.rename_tag("project", "Project", None).unwrap();
        assert_eq!(done.changed, ["C.md"]);
        assert_eq!(text(&w, "C.md"), "#Project\n");
        // Every note spells it that way now, with or without `#`: nothing to do, and it says so.
        for same in ["Project", " #Project "] {
            let preview = w.files.preview_tag_rename("project", same).unwrap();
            assert!(preview.unchanged && preview.files.is_empty() && !preview.merge);
            let done = w.files.rename_tag("PROJECT", same, None).unwrap();
            assert!(done.unchanged && done.changed.is_empty());
            assert_eq!(done.operation, None);
        }
        // Another case is a rename of the same tag: every note takes that spelling.
        let preview = w.files.preview_tag_rename("Project", "project").unwrap();
        assert!(!preview.unchanged && !preview.merge);
        assert_eq!(preview.files.len(), 4);
        w.files.rename_tag("Project", "project", None).unwrap();
        assert_eq!(text(&w, "A.md"), "#project\n");
        assert_eq!(text(&w, "B.md"), "#project/x\n");
        assert_eq!(
            tag_list(&w),
            [("project".to_string(), 4), ("project/x".to_string(), 1)]
        );
    }

    #[test]
    fn a_tag_can_move_under_itself_or_onto_its_parent() {
        let (_d, w) = app(&[
            ("A.md", "#area #area/work #area/archive\n"),
            ("B.md", "---\ntags: [area, area/work]\n---\n"),
        ]);
        // Under itself: every tag moves once, the one already there included. Not a merge.
        let preview = w.files.preview_tag_rename("area", "area/archive").unwrap();
        assert!(!preview.merge);
        w.files.rename_tag("area", "area/archive", None).unwrap();
        assert_eq!(
            text(&w, "A.md"),
            "#area/archive #area/archive/work #area/archive/archive\n"
        );
        assert_eq!(
            text(&w, "B.md"),
            "---\ntags: [area/archive, area/archive/work]\n---\n"
        );
        // Onto its parent: nested tags move up, and it merges with what is there.
        let preview = w.files.preview_tag_rename("area/archive", "area").unwrap();
        assert!(!preview.merge, "nothing carries #area itself any more");
        w.files.rename_tag("area/archive", "area", None).unwrap();
        assert_eq!(text(&w, "A.md"), "#area #area/work #area/archive\n");
        assert_eq!(text(&w, "B.md"), "---\ntags: [area, area/work]\n---\n");
        let preview = w.files.preview_tag_rename("area/work", "area").unwrap();
        assert!(preview.merge);
        assert_eq!(preview.notes_with_target, 2);
        w.files.rename_tag("area/work", "area", None).unwrap();
        assert_eq!(text(&w, "A.md"), "#area #area #area/archive\n");
        assert_eq!(text(&w, "B.md"), "---\ntags: [area]\n---\n");
    }

    #[test]
    fn what_the_parser_skips_is_not_renamed() {
        let note = "# old\n\n<!-- ai: tag this #old -->\n[jump](#old) and [[Note#old]] and <a href=\"#old\">x</a>\n\n~~~\n#old\n~~~\n\n> \\#old escaped, #old quoted\n";
        let (_d, w) = app(&[("A.md", note)]);
        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.occurrences, 1);
        assert_eq!(text(&w, "A.md"), note.replace("#old quoted", "#new quoted"));
    }

    #[test]
    fn a_canvas_card_is_renamed_and_unsafe_frontmatter_is_reported() {
        let canvas =
            "{\"nodes\":[{\"id\":\"1\",\"type\":\"text\",\"text\":\"Card #old\"}],\"edges\":[]}";
        let block = "---\ntags: |\n  old\n---\nBody\n";
        let (_d, w) = app(&[
            ("Board.canvas", canvas),
            ("Odd.md", block),
            ("N.md", "#old\n"),
        ]);
        let preview = w.files.preview_tag_rename("old", "new").unwrap();
        assert_eq!(preview.files.len(), 2);
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(preview.skipped[0].path, "Odd.md");
        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.changed, ["Board.canvas", "N.md"]);
        assert_eq!(done.skipped, preview.skipped);
        assert_eq!(text(&w, "Board.canvas"), canvas.replace("#old", "#new"));
        assert_eq!(text(&w, "Odd.md"), block);
    }

    #[test]
    fn the_whole_rename_is_undone_as_one_step_and_can_be_redone() {
        let (_d, w) = app(&[
            ("A.md", "---\ntags: [old]\n---\n#old\n"),
            ("B.md", "#old/x\n"),
            ("C.md", "#old c\n"),
        ]);
        // The person's own edit just before: the rename must not merge into that version.
        w.files.write("C.md", "#old c, typed\n", None).unwrap();
        let done = w.files.rename_tag("old", "new", None).unwrap();
        let op = done.operation.expect("an operation");
        // One entry in the activity log, whoever made it, and each note's history names it.
        let activity = w.files.activity(10).unwrap();
        assert_eq!(activity.len(), 1, "{activity:?}");
        let operation = activity[0].operation.as_ref().expect("an operation");
        assert_eq!(
            (operation.id, operation.summary.as_str(), operation.changes),
            (op, "Renamed #old to #new", 3)
        );
        for path in ["A.md", "B.md", "C.md"] {
            let newest = &w.files.history(path, 1).unwrap()[0];
            assert_eq!(newest.action, "edited", "{path}");
            assert_eq!(newest.operation.as_ref().map(|o| o.id), Some(op), "{path}");
        }
        // B changes again before the undo: it is left alone and reported.
        w.files.write("B.md", "#new/x and more\n", None).unwrap();
        let undone = w.files.undo_operation(op).unwrap();
        assert_eq!(undone.summary, "Renamed #old to #new");
        assert_eq!(undone.restored, ["A.md", "C.md"]);
        assert_eq!(
            undone.skipped,
            [FailedLink {
                path: "B.md".into(),
                error: "it changed again since".into()
            }]
        );
        assert_eq!(text(&w, "A.md"), "---\ntags: [old]\n---\n#old\n");
        assert_eq!(text(&w, "B.md"), "#new/x and more\n");
        assert_eq!(text(&w, "C.md"), "#old c, typed\n");
        // The undo is an operation too: undoing it does the rename again.
        let redo = undone.operation.expect("the undo's operation");
        let latest = &w.files.activity(1).unwrap()[0];
        assert_eq!(
            latest.operation.as_ref().unwrap().summary,
            "Undid: Renamed #old to #new"
        );
        let redone = w.files.undo_operation(redo).unwrap();
        assert_eq!(redone.restored, ["A.md", "C.md"]);
        assert_eq!(text(&w, "A.md"), "---\ntags: [new]\n---\n#new\n");
        assert_eq!(text(&w, "C.md"), "#new c, typed\n");
        assert_eq!(
            w.files.activity(1).unwrap()[0]
                .operation
                .as_ref()
                .unwrap()
                .summary,
            "Redid: Renamed #old to #new"
        );
        assert_eq!(
            w.files.undo_operation(9_999).unwrap_err().code(),
            "not_found"
        );
    }

    #[test]
    fn one_change_of_an_operation_can_still_be_undone_alone() {
        let (_d, w) = app(&[("A.md", "#old\n"), ("B.md", "#old\n")]);
        w.files.rename_tag("old", "new", None).unwrap();
        let change = w.files.history("A.md", 1).unwrap().remove(0);
        assert!(change.operation.is_some());
        w.files.undo(change.id).unwrap();
        assert_eq!(text(&w, "A.md"), "#old\n");
        assert_eq!(text(&w, "B.md"), "#new\n");
    }

    #[test]
    fn an_agents_rename_follows_its_folder_rules() {
        let files = [
            ("Open/A.md", "#old open\n"),
            ("Locked/B.md", "#old locked\n"),
            ("Private/C.md", "#old private #secret\n"),
            ("Review/D.md", "#old reviewed\n"),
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
        let preview = w.files.preview_tag_rename("old", "new").unwrap();
        let paths: Vec<&str> = preview.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, ["Open/A.md", "Review/D.md"]);
        assert_eq!(preview.skipped.len(), 1);
        assert_eq!(preview.skipped[0].path, "Locked/B.md");
        assert!(preview.skipped[0].error.contains("read-only"));
        // A tag only hidden notes carry doesn't exist for the agent.
        assert_eq!(
            w.files
                .preview_tag_rename("secret", "x")
                .unwrap_err()
                .code(),
            "not_found"
        );

        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.changed, ["Open/A.md"]);
        assert_eq!(done.skipped, preview.skipped);
        assert_eq!(done.proposed.len(), 1);
        assert_eq!(done.proposed[0].path, "Review/D.md");
        let said = serde_json::to_string(&done).unwrap();
        assert!(!said.contains("Private"), "{said}");
        assert_eq!(text(&w, "Open/A.md"), "#new open\n");
        for (path, content) in &files[1..] {
            assert_eq!(text(&w, path), *content, "{path}");
        }
        // The proposal holds the renamed note; the agent's undo leaves hidden notes alone too.
        let proposals = w.review().list(false, 10).unwrap();
        assert_eq!(proposals.len(), 1);
        assert_eq!(proposals[0].path, "Review/D.md");
        let undone = w.files.undo_operation(done.operation.unwrap()).unwrap();
        assert_eq!(undone.restored, ["Open/A.md"]);
        assert_eq!(text(&w, "Open/A.md"), "#old open\n");
    }

    #[test]
    fn an_agent_sees_the_persons_rename_without_the_notes_hidden_from_it() {
        let (_d, w) = vault(
            &[("Open/A.md", "#old\n"), ("Private/B.md", "#old\n")],
            Source::App,
            vec![rule("Private", Access::Hidden)],
        );
        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.changed, ["Open/A.md", "Private/B.md"]);
        let op = done.operation.unwrap();
        let mine = w.files.activity(10).unwrap();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].path, "Private/B.md");
        assert_eq!(mine[0].operation.as_ref().unwrap().changes, 2);

        // The agent's activity has the operation by the note it may see, and counts only that.
        let agent = w.with_source(Source::Agent);
        let theirs = agent.files.activity(10).unwrap();
        assert_eq!(theirs.len(), 1, "{theirs:?}");
        assert_eq!(theirs[0].path, "Open/A.md");
        assert_eq!(theirs[0].operation.as_ref().unwrap().changes, 1);
        let undone = agent.files.undo_operation(op).unwrap();
        assert_eq!(undone.restored, ["Open/A.md"]);
        assert_eq!(text(&agent, "Open/A.md"), "#old\n");
        assert_eq!(text(&agent, "Private/B.md"), "#new\n");
    }

    #[test]
    fn an_agent_limited_to_some_folders_proposes_the_rest() {
        let (_d, w) = vault(
            &[("Daily/A.md", "#old\n"), ("Notes/B.md", "#old\n")],
            Source::Agent,
            Vec::new(),
        );
        let w = w.with_change_allowlist(vec!["Daily".into()]);
        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.changed, ["Daily/A.md"]);
        assert_eq!(done.proposed.len(), 1);
        assert_eq!(done.proposed[0].path, "Notes/B.md");
        assert_eq!(text(&w, "Notes/B.md"), "#old\n");
    }

    #[test]
    fn saved_searches_and_queries_that_name_the_tag_follow() {
        let (_d, w) = app(&[("A.md", "#old #old/x #keep\n")]);
        for saved in [
            "search:tag:old meeting",
            "query:tag:#Old/x|keep -tag:older status=open",
            "search:old tag:keep",
            "A.md",
        ] {
            w.files.add_bookmark(saved).unwrap();
        }
        let list = |w: &Workspace| -> Vec<String> {
            w.files.bookmarks().into_iter().map(|b| b.path).collect()
        };
        assert_eq!(
            w.files.preview_tag_rename("old", "new").unwrap().bookmarks,
            2
        );
        let done = w.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.bookmarks, 2);
        assert_eq!(
            list(&w),
            [
                "search:tag:new meeting",
                "query:tag:#new/x|keep -tag:older status=open",
                "search:old tag:keep",
                "A.md",
            ]
        );
        // They go back with the rename.
        let undone = w.files.undo_operation(done.operation.unwrap()).unwrap();
        assert_eq!(undone.bookmarks, 2);
        assert_eq!(list(&w)[0], "search:tag:old meeting");
        assert_eq!(list(&w)[1], "query:tag:#Old/x|keep -tag:older status=open");
    }

    #[test]
    fn an_agent_without_the_bookmarks_scope_leaves_bookmarks_alone() {
        let (_d, w) = app(&[("Daily/A.md", "#old\n")]);
        w.files.add_bookmark("search:tag:old").unwrap();
        let root = w.vault.root().to_path_buf();
        let agent = Workspace::new(Vault::open(&root).unwrap(), Index::in_memory().unwrap())
            .with_source(Source::Agent)
            .with_change_allowlist(vec!["Daily".into()]);
        agent.sync(|_, _| {}).unwrap();
        let done = agent.files.rename_tag("old", "new", None).unwrap();
        assert_eq!(done.changed, ["Daily/A.md"]);
        assert_eq!(done.bookmarks, 0);
        assert_eq!(w.files.bookmarks()[0].path, "search:tag:old");
    }
}
