//! Moving files and folders to the Trash, and undoing that. Before Mosaic moves something to the
//! Trash it keeps what it needs to bring it back in the history: a note's text as a "deleted"
//! version (as it always has), a binary file's bytes, and a folder's subfolders. One deletion,
//! of one item or several, is one operation (`History::begin_operation`), so `undo_operation`
//! puts everything back at once, and undoing that moves it to the Trash again. The copy in the
//! Trash is never touched: Mosaic doesn't read the Trash.

use super::*;
use crate::history::within_operation;
use crate::paths::is_same_or_inside;

/// A deletion is offered for undo only when everything in it can be kept: at most this many
/// files…
pub const TRASH_UNDO_MAX_FILES: usize = 500;
/// …of at most this many bytes together, each at most `history::MAX_BYTES`.
pub const TRASH_UNDO_MAX_BYTES: u64 = 50 * 1024 * 1024;

/// What a move to the Trash did.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Trashed {
    /// What was moved to the Trash, as the vault spells it.
    pub deleted: Vec<String>,
    /// Deletions proposed instead, waiting for the person's review.
    pub proposed: Vec<ProposedLink>,
    /// The operation that undoes it (`undo_operation`). `None` when not everything could be kept
    /// to bring it back (too many or too large files, hidden files in a folder): it is only in the
    /// Trash.
    pub operation: Option<i64>,
}

/// A file kept to bring it back.
enum Kept {
    Text { path: String, text: String },
    Bytes { path: String, bytes: Vec<u8> },
}

impl Kept {
    fn path(&self) -> &str {
        match self {
            Kept::Text { path, .. } | Kept::Bytes { path, .. } => path,
        }
    }
}

/// Everything under the items to delete, kept (see `FileService::keep_for_undo`).
#[derive(Default)]
struct Capture {
    files: Vec<Kept>,
    folders: Vec<String>,
    bytes: u64,
}

impl Capture {
    /// Adds `rel` (at `abs`), and everything in it for a folder. `None` when it can't all be kept.
    fn add(&mut self, rel: &str, abs: &std::path::Path) -> Option<()> {
        let meta = std::fs::symlink_metadata(abs).ok()?;
        if meta.is_dir() {
            self.folders.push(rel.to_string());
            for entry in std::fs::read_dir(abs).ok()? {
                let entry = entry.ok()?;
                let name = entry.file_name().into_string().ok()?;
                // Finder's clutter isn't brought back; any other hidden file (an iCloud placeholder
                // of a file that isn't downloaded, a `.obsidian` folder) can't be written back
                // through Mosaic, so the folder isn't offered for undo.
                if name == ".DS_Store" {
                    continue;
                }
                if name.starts_with('.') {
                    return None;
                }
                self.add(&format!("{rel}/{name}"), &entry.path())?;
            }
            return Some(());
        }
        if !meta.is_file() || meta.len() > crate::history::MAX_BYTES as u64 {
            return None;
        }
        self.bytes += meta.len();
        if self.files.len() >= TRASH_UNDO_MAX_FILES || self.bytes > TRASH_UNDO_MAX_BYTES {
            return None;
        }
        let bytes = std::fs::read(abs).ok()?;
        let path = rel.to_string();
        self.files
            .push(if FileKind::of(std::path::Path::new(rel)).is_text() {
                match String::from_utf8(bytes) {
                    Ok(text) => Kept::Text { path, text },
                    Err(e) => Kept::Bytes {
                        path,
                        bytes: e.into_bytes(),
                    },
                }
            } else {
                Kept::Bytes { path, bytes }
            });
        Some(())
    }
}

/// "Moved “Plan.md” to the Trash", or "Moved 3 items to the Trash".
fn trash_summary(paths: &[String]) -> String {
    match paths {
        [one] => format!("Moved “{}” to the Trash", crate::links::file_name(one)),
        many => format!("Moved {} items to the Trash", many.len()),
    }
}

impl FileService {
    /// Moves files and folders to the Trash as one deletion, kept so it can be undone with
    /// `undo_operation` (see `Trashed::operation`). A path inside another one goes with it. Under
    /// review, proposes the deletion instead. Stops at the first item that can't be moved; what
    /// was moved before it stays moved and can be undone.
    pub fn trash(&self, paths: &[String]) -> Result<Trashed> {
        self.trash_as(paths, None)
    }

    pub(super) fn trash_as(&self, paths: &[String], summary: Option<String>) -> Result<Trashed> {
        for p in paths {
            self.check_write(p)?;
        }
        let mut spelled: Vec<String> = Vec::new();
        for p in paths {
            let n = self.vault.spelled(p)?;
            if !spelled.contains(&n) {
                spelled.push(n);
            }
        }
        let top: Vec<String> = spelled
            .iter()
            .filter(|p| !spelled.iter().any(|q| q != *p && is_same_or_inside(p, q)))
            .cloned()
            .collect();
        if top.is_empty() {
            return Err(Error::Invalid("nothing to move to the Trash".into()));
        }
        let mut out = Trashed::default();
        let (reviewed, direct): (Vec<String>, Vec<String>) =
            top.into_iter().partition(|p| self.in_review(p));
        for p in reviewed {
            if let Some(review) = self.propose_delete(&p)? {
                out.proposed.push(ProposedLink { path: p, review });
            }
        }
        if direct.is_empty() {
            return Ok(out);
        }
        let capture = self.keep_for_undo(&direct);
        // Without everything kept, the notes' text still is, one by one, as before operations.
        let loose: Vec<(String, String, String)> = if capture.is_some() {
            Vec::new()
        } else {
            direct
                .iter()
                .flat_map(|p| match self.vault.stat(p) {
                    Ok(e) if e.is_dir => self
                        .vault
                        .list(p, true)
                        .unwrap_or_default()
                        .into_iter()
                        .filter(|e| !e.is_dir)
                        .map(|e| e.path)
                        .collect(),
                    _ => vec![p.clone()],
                })
                .filter_map(|p| self.history_text_of(&p).map(|(t, h)| (p, t, h)))
                .collect()
        };
        let mut failed = None;
        for p in &direct {
            match self.vault.delete(p) {
                Ok(()) => out.deleted.push(p.clone()),
                Err(e) => {
                    failed = Some(e);
                    break;
                }
            }
        }
        let gone = |p: &str| out.deleted.iter().any(|d| is_same_or_inside(p, d));
        let source = self.source();
        let actor = self.actor();
        // Recorded into the operation running already (undoing a created file within an undo),
        // or into a new one when everything could be kept.
        let operation = match &capture {
            Some(c) if !out.deleted.is_empty() && crate::history::current_operation().is_none() => {
                let folders: Vec<&String> = c.folders.iter().filter(|f| gone(f)).collect();
                self.hist()
                    .begin_operation(
                        &summary.unwrap_or_else(|| trash_summary(&out.deleted)),
                        &serde_json::json!({ "trash": out.deleted, "folders": folders }),
                    )
                    .ok()
            }
            _ => None,
        };
        let record = || {
            let history = self.hist();
            for kept in capture.iter().flat_map(|c| &c.files) {
                if !gone(kept.path()) {
                    continue;
                }
                let _ = match kept {
                    Kept::Text { path, text } => history.record(
                        path,
                        Some(text),
                        &crate::vault::hash_bytes(text.as_bytes()),
                        &source,
                        actor.as_deref(),
                        Action::Deleted,
                        None,
                    ),
                    Kept::Bytes { path, bytes } => {
                        history.record_deleted_bytes(path, bytes, &source, actor.as_deref())
                    }
                };
            }
            for (p, text, hash) in &loose {
                if gone(p) {
                    let _ = history.record(
                        p,
                        Some(text),
                        hash,
                        &source,
                        actor.as_deref(),
                        Action::Deleted,
                        None,
                    );
                }
            }
        };
        match operation {
            Some(id) => within_operation(id, record),
            None => record(),
        }
        for p in &out.deleted {
            self.reindex(p);
        }
        if let Some(e) = failed {
            return Err(e);
        }
        out.operation = operation;
        Ok(out)
    }

    /// What deleting `paths` needs kept to be undone: every file's content and every folder, or
    /// `None` when that isn't possible (see `TRASH_UNDO_MAX_FILES`).
    fn keep_for_undo(&self, paths: &[String]) -> Option<Capture> {
        let mut capture = Capture::default();
        for p in paths {
            capture.add(p, &self.vault.resolve(p).ok()?)?;
        }
        Some(capture)
    }

    /// Brings back a file Mosaic moved to the Trash from what it kept (`version` is its "deleted"
    /// version), through the normal write path: its history continues.
    pub(super) fn restore_deleted(&self, version: &Version) -> Result<Undone> {
        if self.vault.stat(&version.path).is_ok() {
            return Err(Error::AlreadyExists(version.path.clone()));
        }
        let Some(bytes) = self.hist().bytes(version.id)? else {
            let w = self.restore(&version.path, version.id, None)?;
            return Ok(Undone {
                path: w.path,
                review: w.review,
            });
        };
        self.check_write(&version.path)?;
        let w = if self.in_review(&version.path) {
            self.propose_binary_create(&version.path, &bytes)?
        } else {
            let w = self.vault.create_bytes(&version.path, &bytes)?;
            let _ = self.hist().record_binary(
                &w.path,
                &w.hash,
                bytes.len(),
                &self.source(),
                self.actor().as_deref(),
                Action::Restored,
            );
            self.reindex(&w.path);
            w
        };
        Ok(Undone {
            path: w.path,
            review: w.review,
        })
    }

    /// Undoes a move to the Trash (`detail` holds what was deleted and its folders): everything
    /// comes back where it was, or nothing does when something is in the way now.
    pub(super) fn undo_trash(
        &self,
        id: i64,
        operation: crate::history::Operation,
        detail: &serde_json::Value,
        summary: String,
    ) -> Result<OperationUndone> {
        let missing = || Error::NotFound(format!("operation {id}"));
        let list = |key: &str| -> Vec<String> {
            detail
                .get(key)
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or_default()
        };
        let (top, folders) = (list("trash"), list("folders"));
        let versions: Vec<Version> = self
            .hist()
            .operation_versions(id)?
            .into_iter()
            .filter(|v| v.action == "deleted")
            .collect();
        let paths: Vec<&str> = top
            .iter()
            .chain(&folders)
            .map(String::as_str)
            .chain(versions.iter().map(|v| v.path.as_str()))
            .collect();
        // Part of it hidden from the caller: the whole deletion reads as missing, never half undone.
        for p in &paths {
            self.check_read(p).map_err(|_| missing())?;
        }
        for p in &paths {
            self.check_write(p)?;
        }
        for p in top
            .iter()
            .map(String::as_str)
            .chain(versions.iter().map(|v| v.path.as_str()))
        {
            if self.vault.stat(p).is_ok() {
                return Err(Error::AlreadyExists(p.to_string()));
            }
        }
        for v in &versions {
            let kept = self.hist().content(v.id)?.is_some() || self.hist().bytes(v.id)?.is_some();
            if !kept {
                return Err(Error::Invalid(format!(
                    "{} isn't kept any more, so it can't be brought back here; it is in the Trash",
                    v.path
                )));
            }
        }
        let undo = self
            .hist()
            .begin_operation(&summary, &serde_json::json!({ "untrash": top }))
            .ok();
        let mut out = OperationUndone {
            summary: operation.summary,
            restored: Vec::new(),
            skipped: Vec::new(),
            proposed: Vec::new(),
            bookmarks: 0,
            operation: None,
        };
        let work = |out: &mut OperationUndone| {
            for f in &folders {
                if !self.in_review(f)
                    && self.vault.stat(f).is_err()
                    && let Err(e) = self.vault.mkdir(f)
                {
                    out.skipped.push(FailedLink {
                        path: f.clone(),
                        error: e.to_string(),
                    });
                }
            }
            for v in &versions {
                match self.restore_deleted(v) {
                    Ok(Undone {
                        path,
                        review: Some(review),
                    }) => out.proposed.push(ProposedLink { path, review }),
                    Ok(u) => out.restored.push(u.path),
                    Err(e) => out.skipped.push(FailedLink {
                        path: v.path.clone(),
                        error: e.to_string(),
                    }),
                }
            }
        };
        match undo {
            Some(op) => within_operation(op, || work(&mut out)),
            None => work(&mut out),
        }
        if let Some(op) = undo {
            if out.restored.is_empty() && out.proposed.is_empty() && folders.is_empty() {
                let _ = self.hist().cancel_operation(op);
            } else {
                out.operation = Some(op);
            }
        }
        Ok(out)
    }

    /// Undoes the undo of a move to the Trash: what it brought back goes to the Trash again (a new
    /// deletion, kept like the first).
    pub(super) fn redo_trash(
        &self,
        operation: crate::history::Operation,
        detail: &serde_json::Value,
        summary: String,
    ) -> Result<OperationUndone> {
        let paths: Vec<String> = detail
            .get("untrash")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let mut skipped = Vec::new();
        let mut present = Vec::new();
        for p in paths {
            if self.check_read(&p).is_err() {
                continue;
            }
            if self.vault.stat(&p).is_ok() {
                present.push(p);
            } else {
                skipped.push(FailedLink {
                    path: p,
                    error: "it is gone".into(),
                });
            }
        }
        if present.is_empty() {
            return Err(Error::NotFound(format!("operation {}", operation.id)));
        }
        let trashed = self.trash_as(&present, Some(summary))?;
        Ok(OperationUndone {
            summary: operation.summary,
            restored: trashed.deleted,
            skipped,
            proposed: trashed.proposed,
            bookmarks: 0,
            operation: trashed.operation,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A vault from `(path, bytes)` pairs, as the app and as an agent under `rules`, sharing one
    /// history.
    fn vault(
        files: &[(&str, &[u8])],
        rules: Vec<AgentRule>,
    ) -> (tempfile::TempDir, tempfile::TempDir, Workspace, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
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
        let app = open();
        app.sync(|_, _| {}).unwrap();
        let agent = open().with_source(Source::Agent).with_agent_rules(rules);
        agent.set_actor("claude-code");
        agent.sync(|_, _| {}).unwrap();
        (dir, support, app, agent)
    }

    fn disk(w: &Workspace, path: &str) -> Vec<u8> {
        std::fs::read(w.vault.root().join(path)).unwrap()
    }

    fn rule(path: &str, access: Access) -> AgentRule {
        AgentRule {
            path: path.into(),
            access,
            written_as: None,
        }
    }

    const PNG: &[u8] = &[
        0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0xff, 0xfe, 7,
    ];

    #[test]
    fn a_deleted_note_comes_back_with_its_exact_bytes_and_its_history_continues() {
        let (_d, _s, w, _) = vault(&[("Plan.md", b"one\r\n")], vec![]);
        w.files.write("Plan.md", "one\r\ntwo\r\n", None).unwrap();
        let before = w.files.history("Plan.md", 10).unwrap().len();
        let t = w.files.trash(&["Plan.md".into()]).unwrap();
        assert_eq!(t.deleted, ["Plan.md"]);
        assert!(!w.vault.root().join("Plan.md").exists());
        let undone = w.files.undo_operation(t.operation.unwrap()).unwrap();
        assert_eq!(undone.summary, "Moved “Plan.md” to the Trash");
        assert_eq!(undone.restored, ["Plan.md"]);
        assert_eq!(disk(&w, "Plan.md"), b"one\r\ntwo\r\n");
        // The same file's history, with the deletion and the return on top.
        let history = w.files.history("Plan.md", 10).unwrap();
        assert_eq!(history.len(), before + 2);
        assert_eq!(
            history[..2]
                .iter()
                .map(|v| v.action.as_str())
                .collect::<Vec<_>>(),
            ["restored", "deleted"]
        );
        // It is searchable again.
        assert!(
            w.search("two", 5)
                .unwrap()
                .iter()
                .any(|h| h.path == "Plan.md")
        );
    }

    #[test]
    fn a_folder_comes_back_with_its_binary_files_and_empty_folders_and_can_be_deleted_again() {
        let (d, _s, w, _) = vault(
            &[
                ("Project/Notes.md", b"# Notes\n"),
                ("Project/assets/logo.png", PNG),
                ("Project/.DS_Store", b"clutter"),
            ],
            vec![],
        );
        std::fs::create_dir_all(d.path().join("Project/Empty/Deeper")).unwrap();
        let t = w.files.trash(&["Project".into()]).unwrap();
        let op = t.operation.unwrap();
        assert!(!d.path().join("Project").exists());
        let undone = w.files.undo_operation(op).unwrap();
        assert_eq!(undone.restored.len(), 2);
        assert_eq!(disk(&w, "Project/assets/logo.png"), PNG);
        assert_eq!(disk(&w, "Project/Notes.md"), b"# Notes\n");
        assert!(d.path().join("Project/Empty/Deeper").is_dir());
        // Finder's clutter isn't brought back.
        assert!(!d.path().join("Project/.DS_Store").exists());
        // Undoing the undo moves it to the Trash again, kept again; and that is undone too.
        let redo = undone.operation.unwrap();
        let again = w.files.undo_operation(redo).unwrap();
        assert_eq!(again.restored, ["Project"]);
        assert!(!d.path().join("Project").exists());
        let back = w.files.undo_operation(again.operation.unwrap()).unwrap();
        assert_eq!(back.summary, "Redid: Moved “Project” to the Trash");
        assert_eq!(disk(&w, "Project/assets/logo.png"), PNG);
    }

    #[test]
    fn a_binary_files_history_offers_no_restore_and_its_deletion_is_undone_from_the_operation() {
        let (d, _s, w, _) = vault(&[("logo.png", PNG)], vec![]);
        let t = w.files.trash(&["logo.png".into()]).unwrap();
        let deleted = w.files.history("logo.png", 5).unwrap()[0].clone();
        assert_eq!(deleted.action, "deleted");
        // History keeps no text of a binary file, kept bytes or not: like a version with no
        // content, it has nothing to show and nothing "Restore" can write.
        assert!(matches!(
            w.files.version_content(deleted.id),
            Err(Error::NotFound(_))
        ));
        assert!(matches!(
            w.files.restore("logo.png", deleted.id, None),
            Err(Error::NotFound(_))
        ));
        assert!(!d.path().join("logo.png").exists());
        // The bytes it kept bring it back through the deletion's own undo.
        w.files.undo_operation(t.operation.unwrap()).unwrap();
        assert_eq!(disk(&w, "logo.png"), PNG);
        let restored = w.files.history("logo.png", 5).unwrap()[0].clone();
        assert_eq!(restored.action, "restored");
        assert!(matches!(
            w.files.restore("logo.png", restored.id, None),
            Err(Error::NotFound(_))
        ));
    }

    #[test]
    fn several_items_are_one_deletion_undone_at_once() {
        let (d, _s, w, _) = vault(
            &[("A.md", b"a"), ("B/c.md", b"c"), ("D.pdf", b"%PDF-1.4")],
            vec![],
        );
        let t = w
            .files
            .trash(&["A.md".into(), "B".into(), "B/c.md".into(), "D.pdf".into()])
            .unwrap();
        assert_eq!(t.deleted, ["A.md", "B", "D.pdf"]);
        let op = w.hist().operation(t.operation.unwrap()).unwrap().unwrap().0;
        assert_eq!(op.summary, "Moved 3 items to the Trash");
        w.files.undo_operation(op.id).unwrap();
        for (p, c) in [
            ("A.md", &b"a"[..]),
            ("B/c.md", b"c"),
            ("D.pdf", b"%PDF-1.4"),
        ] {
            assert_eq!(std::fs::read(d.path().join(p)).unwrap(), c);
        }
    }

    #[test]
    fn undo_refuses_and_changes_nothing_when_the_name_is_taken_again() {
        let (d, _s, w, _) = vault(
            &[("Folder/A.md", b"old a"), ("Folder/B.md", b"old b")],
            vec![],
        );
        let op = w
            .files
            .trash(&["Folder".into()])
            .unwrap()
            .operation
            .unwrap();
        w.files.create("Folder/B.md", "new b").unwrap();
        assert!(matches!(
            w.files.undo_operation(op),
            Err(Error::AlreadyExists(p)) if p == "Folder"
        ));
        assert!(!d.path().join("Folder/A.md").exists());
        assert_eq!(disk(&w, "Folder/B.md"), b"new b");
        // A single file: the same.
        w.files.create("Solo.md", "solo").unwrap();
        let op = w
            .files
            .trash(&["Solo.md".into()])
            .unwrap()
            .operation
            .unwrap();
        w.files.create("Solo.md", "another").unwrap();
        assert!(matches!(
            w.files.undo_operation(op),
            Err(Error::AlreadyExists(_))
        ));
        assert_eq!(disk(&w, "Solo.md"), b"another");
    }

    #[test]
    fn a_parent_folder_that_is_gone_is_made_again() {
        let (d, _s, w, _) = vault(&[("Deep/Down/Note.md", b"hi")], vec![]);
        let op = w
            .files
            .trash(&["Deep/Down/Note.md".into()])
            .unwrap()
            .operation
            .unwrap();
        std::fs::remove_dir_all(d.path().join("Deep")).unwrap();
        w.files.undo_operation(op).unwrap();
        assert_eq!(disk(&w, "Deep/Down/Note.md"), b"hi");
    }

    #[test]
    fn nothing_is_offered_for_undo_when_it_cant_all_be_kept() {
        let big = vec![b'x'; crate::history::MAX_BYTES + 1];
        let (d, _s, w, _) = vault(
            &[
                ("Big.md", &big),
                ("Mixed/Small.md", b"small"),
                ("Mixed/Big.png", &big),
                ("Dotted/.obsidian/app.json", b"{}"),
                ("Dotted/Note.md", b"n"),
            ],
            vec![],
        );
        for p in ["Big.md", "Mixed", "Dotted"] {
            let t = w.files.trash(&[p.into()]).unwrap();
            assert_eq!(t.deleted, [p]);
            assert_eq!(t.operation, None, "{p}");
            assert!(!d.path().join(p).exists());
        }
        // A note's text is still kept on its own, as before, for its history.
        assert_eq!(
            w.files.history("Mixed/Small.md", 5).unwrap()[0].action,
            "deleted"
        );
    }

    #[test]
    fn too_many_files_offer_no_undo() {
        let (d, _s, w, _) = vault(&[], vec![]);
        for i in 0..=TRASH_UNDO_MAX_FILES {
            let p = d.path().join(format!("Many/n{i}.md"));
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        let t = w.files.trash(&["Many".into()]).unwrap();
        assert_eq!(t.operation, None);
    }

    #[test]
    fn a_file_deleted_outside_mosaic_has_no_undo() {
        let (d, _s, w, agent) = vault(&[("Gone.md", b"bye")], vec![]);
        w.files.write("Gone.md", "bye now", None).unwrap();
        // Finder, sync or another editor deletes it; the watcher tells the workspace.
        std::fs::remove_file(d.path().join("Gone.md")).unwrap();
        w.refresh("Gone.md").unwrap();
        let history = w.files.history("Gone.md", 10).unwrap();
        assert!(
            history
                .iter()
                .all(|v| v.action != "deleted" && v.operation.is_none())
        );
        assert!(agent.files.activity(10).unwrap().is_empty());
        let operations: i64 = w
            .hist()
            .conn
            .query_row("SELECT COUNT(*) FROM operations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(operations, 0);
    }

    #[test]
    fn an_agents_deletion_is_one_operation_in_the_activity_and_undone_with_undo_operation() {
        let (d, _s, _w, agent) = vault(&[("Notes/A.md", b"a"), ("Notes/B.md", b"b")], vec![]);
        let t = agent.files.trash(&["Notes".into()]).unwrap();
        let activity = agent.files.activity(10).unwrap();
        assert_eq!(activity.len(), 1);
        let op = activity[0].operation.clone().unwrap();
        assert_eq!((op.id, op.changes), (t.operation.unwrap(), 2));
        assert_eq!(activity[0].actor.as_deref(), Some("claude-code"));
        agent.files.undo_operation(op.id).unwrap();
        assert_eq!(std::fs::read(d.path().join("Notes/B.md")).unwrap(), b"b");
    }

    #[test]
    fn an_agent_cant_undo_a_deletion_that_holds_what_it_may_not_see_or_change() {
        let (d, _s, w, _) = vault(
            &[
                ("Area/Private/Secret.md", b"s"),
                ("Area/Open.md", b"o"),
                ("Fixed/Rule.md", b"r"),
            ],
            vec![],
        );
        let area = w.files.trash(&["Area".into()]).unwrap().operation.unwrap();
        let fixed = w.files.trash(&["Fixed".into()]).unwrap().operation.unwrap();
        let hidden = w
            .with_agent_rules(vec![
                rule("Area/Private", Access::Hidden),
                rule("Fixed", Access::ReadOnly),
            ])
            .with_source(Source::Agent);
        assert!(matches!(
            hidden.files.undo_operation(area),
            Err(Error::NotFound(m)) if m == format!("operation {area}")
        ));
        assert!(matches!(
            hidden.files.undo_operation(fixed),
            Err(Error::Denied(_))
        ));
        assert!(!d.path().join("Area").exists() && !d.path().join("Fixed").exists());
    }
}
