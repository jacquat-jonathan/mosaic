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
    /// The item the move stopped at, and why, when something before it was moved or proposed:
    /// it and what was asked after it are where they were, and `operation` undoes what went.
    pub failed: Option<FailedLink>,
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

const BROUGHT_BACK: &str = "changed since it was brought back";

#[cfg(test)]
thread_local! {
    /// A path whose move to the Trash fails (tests of a deletion that stops partway).
    static FAILS: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
    /// A folder that can't be listed (tests of a redo that can't check what a folder holds).
    static UNLISTED: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

impl FileService {
    /// Moves files and folders to the Trash as one deletion, kept so it can be undone with
    /// `undo_operation` (see `Trashed::operation`). A path inside another one goes with it. Under
    /// review, proposes the deletion instead. Stops at the first item that can't be moved: when
    /// nothing was moved or proposed before it, that is the error; otherwise the result says what
    /// went, the operation that undoes it, and the item it stopped at (`Trashed::failed`).
    pub fn trash(&self, paths: &[String]) -> Result<Trashed> {
        self.trash_as(paths, None)
    }

    fn move_to_trash(&self, path: &str) -> Result<()> {
        #[cfg(test)]
        if FAILS.with(|f| f.borrow().as_deref() == Some(path)) {
            return Err(Error::Io {
                path: path.to_string(),
                source: std::io::Error::other("the Trash refused it"),
            });
        }
        self.vault.delete(path)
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
        let mut failed: Option<(String, Error)> = None;
        let (reviewed, direct): (Vec<String>, Vec<String>) =
            top.into_iter().partition(|p| self.in_review(p));
        for p in reviewed {
            match self.propose_delete(&p) {
                Ok(Some(review)) => out.proposed.push(ProposedLink { path: p, review }),
                Ok(None) => {}
                Err(e) => {
                    failed = Some((p, e));
                    break;
                }
            }
        }
        if failed.is_none() && !direct.is_empty() {
            failed = self.trash_direct(&direct, summary, &mut out);
        }
        if let Some((path, e)) = failed {
            if out.deleted.is_empty() && out.proposed.is_empty() {
                return Err(e);
            }
            out.failed = Some(FailedLink {
                path,
                error: e.to_string(),
            });
        }
        Ok(out)
    }

    /// Moves `direct` (items not under review) to the Trash, into `out`. The item it stopped at,
    /// if it did.
    fn trash_direct(
        &self,
        direct: &[String],
        summary: Option<String>,
        out: &mut Trashed,
    ) -> Option<(String, Error)> {
        let capture = self.keep_for_undo(direct);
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
        for p in direct {
            match self.move_to_trash(p) {
                Ok(()) => out.deleted.push(p.clone()),
                Err(e) => {
                    failed = Some((p.clone(), e));
                    break;
                }
            }
        }
        let gone = |p: &str| out.deleted.iter().any(|d| is_same_or_inside(p, d));
        let source = self.source();
        let actor = self.actor();
        // Recorded into the operation running already (undoing a created file within an undo),
        // or into a new one when everything could be kept. It is begun after the move because it
        // is named for what went; if it can't be, the deletion stands without an undo here, as
        // when not everything could be kept: what went is in the Trash either way.
        let operation = match &capture {
            Some(c) if !out.deleted.is_empty() && crate::history::current_operation().is_none() => {
                let folders: Vec<&String> = c.folders.iter().filter(|f| gone(f)).collect();
                // Every file that went: an undo that can't bring one of them back says so.
                let files: Vec<&str> = c.files.iter().map(Kept::path).filter(|f| gone(f)).collect();
                self.hist()
                    .begin_operation(
                        &summary.unwrap_or_else(|| trash_summary(&out.deleted)),
                        &serde_json::json!({
                            "trash": out.deleted,
                            "folders": folders,
                            "files": files,
                        }),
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
        out.operation = operation;
        failed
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
        // Everything that went must still be kept: a binary file's bytes are dropped after a
        // week, and a version can be gone altogether. Then nothing is brought back, rather than
        // part of a folder while the whole of it is in the Trash, and the file is named.
        let not_kept = |path: &str| {
            Error::Invalid(format!(
                "{path} isn't kept any more, so it can't be brought back here; it is in the Trash"
            ))
        };
        for v in &versions {
            let kept = self.hist().content(v.id)?.is_some() || self.hist().bytes(v.id)?.is_some();
            if !kept {
                return Err(not_kept(&v.path));
            }
        }
        if let Some(lost) = list("files")
            .iter()
            .find(|f| !versions.iter().any(|v| v.path == **f))
        {
            return Err(not_kept(lost));
        }
        // The undo is an operation too, so it can be undone: without one, nothing is written.
        let undo = self
            .hist()
            .begin_operation(&summary, &serde_json::json!({ "untrash": top }))?;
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
        within_operation(undo, || work(&mut out));
        if out.restored.is_empty() && out.proposed.is_empty() && folders.is_empty() {
            let _ = self.hist().cancel_operation(undo);
        } else {
            out.operation = Some(undo);
        }
        Ok(out)
    }

    /// Everything in folder `path`, for `redo_trash` to compare with what the undo brought back.
    fn listed_for_redo(&self, path: &str) -> Result<Vec<crate::vault::Entry>> {
        #[cfg(test)]
        if UNLISTED.with(|f| f.borrow().as_deref() == Some(path)) {
            return Err(Error::Io {
                path: path.to_string(),
                source: std::io::Error::other("the folder can't be read"),
            });
        }
        self.vault.list(path, true)
    }

    /// Undoes the undo of a move to the Trash: what it brought back goes to the Trash again (a new
    /// deletion, kept like the first). Only what is still as the undo brought it back: an item
    /// edited since, or a folder with a file edited or added since, stays and is reported. So does
    /// an item the caller may not move, and a folder that can't be listed to be compared. An undo
    /// that brought back anything hidden from the caller reads as no operation at all.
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
        // What the undo wrote, by path: the newest version it recorded there.
        let brought: HashMap<String, Version> = self
            .hist()
            .operation_versions(operation.id)?
            .into_iter()
            .map(|v| (v.path.clone(), v))
            .collect();
        // Sizes first: a file that isn't the size it came back with is never read.
        let as_brought = |path: &str, size: u64| {
            brought.get(path).is_some_and(|v| {
                v.size as u64 == size
                    && self.vault.hash_of(path).ok().flatten().as_deref() == Some(v.hash.as_str())
            })
        };
        // Part of it hidden from the caller: the whole of it reads as missing, as for the undo.
        for p in paths.iter().chain(brought.keys()) {
            self.check_read(p)
                .map_err(|_| Error::NotFound(format!("operation {}", operation.id)))?;
        }
        let mut skipped = Vec::new();
        let mut present = Vec::new();
        let mut changed = false;
        for p in paths {
            let Ok(entry) = self.vault.stat(&p) else {
                skipped.push(FailedLink {
                    path: p,
                    error: "it is gone".into(),
                });
                continue;
            };
            // What the caller may not move is left, with the answer a deletion of it gets. For a
            // folder that is also what keeps its listing to the caller's eyes: one holding
            // anything the caller can't see or change is refused here, before it is listed, so
            // nothing in it is compared or named.
            let other = if let Err(e) = self.check_write(&p) {
                Some(e.to_string())
            } else if entry.is_dir {
                // A folder that can't be listed can't be checked: it stays, and says why.
                match self.listed_for_redo(&p) {
                    Ok(entries) => entries
                        .into_iter()
                        .find(|e| !e.is_dir && !as_brought(&e.path, e.size))
                        .map(|e| format!("{} {BROUGHT_BACK}", e.path)),
                    Err(e) => Some(e.to_string()),
                }
            } else {
                (!as_brought(&p, entry.size)).then(|| format!("it {BROUGHT_BACK}"))
            };
            match other {
                Some(error) => {
                    changed = true;
                    skipped.push(FailedLink { path: p, error });
                }
                None => present.push(p),
            }
        }
        if present.is_empty() {
            if !changed {
                return Err(Error::NotFound(format!("operation {}", operation.id)));
            }
            return Ok(OperationUndone {
                summary: operation.summary,
                restored: Vec::new(),
                skipped,
                proposed: Vec::new(),
                bookmarks: 0,
                operation: None,
            });
        }
        let trashed = self.trash_as(&present, Some(summary))?;
        skipped.extend(trashed.failed);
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
    fn a_move_that_stops_partway_says_what_went_and_can_be_undone() {
        let (d, _s, w, _) = vault(&[("A.md", b"a"), ("B.md", b"b"), ("C.md", b"c")], vec![]);
        let all: Vec<String> = ["A.md", "B.md", "C.md"].map(String::from).to_vec();
        // The Trash refuses the second item: the first went, the third was never tried.
        FAILS.with(|f| *f.borrow_mut() = Some("B.md".into()));
        let t = w.files.trash(&all).unwrap();
        assert_eq!(t.deleted, ["A.md"]);
        let failed = t.failed.clone().expect("the item it stopped at");
        assert_eq!(failed.path, "B.md");
        assert!(failed.error.contains("the Trash refused it"), "{failed:?}");
        assert!(!d.path().join("A.md").exists());
        assert!(d.path().join("B.md").exists() && d.path().join("C.md").exists());
        // What went is one operation, named for it, in the result and in the activity.
        let op = t.operation.expect("an operation for what went");
        let known = w.hist().operation(op).unwrap().unwrap().0;
        assert_eq!(known.summary, "Moved “A.md” to the Trash");
        assert!(w.search("a", 5).unwrap().iter().all(|h| h.path != "A.md"));
        let undone = w.files.undo_operation(op).unwrap();
        assert_eq!(undone.restored, ["A.md"]);
        assert_eq!(disk(&w, "A.md"), b"a");
        // Nothing moved before the failure: that is the error, as for one item.
        let err = w.files.trash(&["B.md".into(), "C.md".into()]).unwrap_err();
        assert_eq!(err.code(), "io");
        assert!(d.path().join("C.md").exists());
        FAILS.with(|f| *f.borrow_mut() = None);
        // A path that isn't there stops it the same way; without it nothing can be kept whole,
        // so what went before has no undo here.
        let t = w
            .files
            .trash(&["A.md".into(), "Nope.md".into(), "C.md".into()])
            .unwrap();
        assert_eq!((t.deleted.len(), t.operation), (1, None));
        assert_eq!(t.failed.unwrap().path, "Nope.md");
        assert!(d.path().join("C.md").exists());
    }

    #[test]
    fn a_deletion_whose_files_are_not_all_kept_any_more_is_not_undone_and_says_which() {
        let (d, _s, w, _) = vault(
            &[
                ("Pics/logo.png", PNG),
                ("Pics/Note.md", b"n"),
                ("Docs/A.md", b"a"),
                ("Docs/B.md", b"b"),
            ],
            vec![],
        );
        let pics = w.files.trash(&["Pics".into()]).unwrap().operation.unwrap();
        let docs = w.files.trash(&["Docs".into()]).unwrap().operation.unwrap();
        // A week on, the bytes kept of a binary file are dropped (`History::prune`)…
        w.hist()
            .conn
            .execute(
                "UPDATE versions SET bytes = NULL WHERE path = 'Pics/logo.png'",
                [],
            )
            .unwrap();
        // …and a version can be gone altogether (fifty newer ones of the file, or two months).
        w.hist()
            .conn
            .execute("DELETE FROM versions WHERE path = 'Docs/B.md'", [])
            .unwrap();
        for (op, lost) in [(pics, "Pics/logo.png"), (docs, "Docs/B.md")] {
            let err = w.files.undo_operation(op).unwrap_err();
            assert_eq!(err.code(), "invalid");
            assert!(
                err.to_string()
                    .starts_with(&format!("{lost} isn't kept any more")),
                "{err}"
            );
        }
        // Nothing came back, not even the folders or the files that are still kept, and no
        // undo was recorded.
        assert!(!d.path().join("Pics").exists() && !d.path().join("Docs").exists());
        let operations: i64 = w
            .hist()
            .conn
            .query_row("SELECT COUNT(*) FROM operations", [], |r| r.get(0))
            .unwrap();
        assert_eq!(operations, 2);
    }

    #[test]
    fn redoing_a_deletion_leaves_what_was_edited_or_added_since_it_came_back() {
        let (d, _s, w, _) = vault(
            &[
                ("Solo.md", b"solo"),
                ("Kept.md", b"kept"),
                ("Folder/A.md", b"a"),
                ("Folder/B.md", b"b"),
                ("Grown/A.md", b"a"),
                ("Same/logo.png", PNG),
                ("Same/clip.mp3", b"ID3 not really audio"),
            ],
            vec![],
        );
        let all: Vec<String> = ["Solo.md", "Kept.md", "Folder", "Grown", "Same"]
            .map(String::from)
            .to_vec();
        let op = w.files.trash(&all).unwrap().operation.unwrap();
        let undo = w.files.undo_operation(op).unwrap().operation.unwrap();
        // The person goes on working in what came back.
        w.files.write("Solo.md", "solo, edited", None).unwrap();
        w.files.write("Folder/B.md", "b, edited", None).unwrap();
        w.files.create("Grown/New.md", "new").unwrap();
        let redone = w.files.undo_operation(undo).unwrap();
        // Only what is exactly as the undo brought it back goes to the Trash again; a media
        // file is told by its bytes like any other.
        assert_eq!(redone.restored, ["Kept.md", "Same"]);
        let skipped: Vec<(&str, &str)> = redone
            .skipped
            .iter()
            .map(|s| (s.path.as_str(), s.error.as_str()))
            .collect();
        assert_eq!(
            skipped,
            [
                ("Solo.md", "it changed since it was brought back"),
                ("Folder", "Folder/B.md changed since it was brought back"),
                ("Grown", "Grown/New.md changed since it was brought back"),
            ]
        );
        assert_eq!(disk(&w, "Solo.md"), b"solo, edited");
        assert_eq!(disk(&w, "Folder/A.md"), b"a");
        assert_eq!(disk(&w, "Folder/B.md"), b"b, edited");
        assert_eq!(disk(&w, "Grown/New.md"), b"new");
        assert!(!d.path().join("Kept.md").exists() && !d.path().join("Same").exists());
        // The part that went again is undone like any deletion.
        w.files.undo_operation(redone.operation.unwrap()).unwrap();
        assert_eq!(disk(&w, "Same/clip.mp3"), b"ID3 not really audio");
        // With everything edited there is nothing to redo, and the result says why.
        w.files.write("Kept.md", "kept, edited", None).unwrap();
        let solo = w
            .files
            .trash(&["Kept.md".into()])
            .unwrap()
            .operation
            .unwrap();
        let back = w.files.undo_operation(solo).unwrap().operation.unwrap();
        w.files.write("Kept.md", "edited again", None).unwrap();
        let nothing = w.files.undo_operation(back).unwrap();
        assert!(nothing.restored.is_empty() && nothing.operation.is_none());
        assert_eq!(nothing.skipped.len(), 1);
        assert_eq!(disk(&w, "Kept.md"), b"edited again");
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

    #[test]
    fn redoing_a_deletion_names_nothing_the_caller_may_not_see() {
        let files: &[(&str, &[u8])] = &[
            ("Area/Private/Secret.md", b"s"),
            ("Area/Open.md", b"o"),
            ("Proj/A.md", b"a"),
            ("Solo.md", b"solo"),
        ];
        let rules = vec![
            rule("Area/Private", Access::Hidden),
            rule("Proj/Private", Access::Hidden),
        ];
        let (d, _s, w, agent) = vault(files, rules);
        let trash = |paths: &[&str]| {
            let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
            let op = w.files.trash(&paths).unwrap().operation.unwrap();
            w.files.undo_operation(op).unwrap().operation.unwrap()
        };
        // The undo brought back a file hidden from the agent, edited since: to the agent the
        // whole of it is no operation, as its undo was, and nothing is moved.
        let area = trash(&["Area"]);
        std::fs::write(d.path().join("Area/Private/Secret.md"), "s, edited").unwrap();
        let err = agent.files.undo_operation(area).unwrap_err();
        assert!(
            matches!(&err, Error::NotFound(m) if *m == format!("operation {area}")),
            "{err}"
        );
        assert!(d.path().join("Area/Open.md").exists());
        // A file added since, where the agent can't see: the folder stays, with the answer a
        // deletion of it gets, and neither the hidden folder nor the file is named.
        let proj = trash(&["Proj", "Solo.md"]);
        std::fs::create_dir(d.path().join("Proj/Private")).unwrap();
        std::fs::write(d.path().join("Proj/Private/New.md"), "new").unwrap();
        let redone = agent.files.undo_operation(proj).unwrap();
        assert_eq!(redone.restored, ["Solo.md"]);
        assert_eq!(redone.skipped.len(), 1);
        assert_eq!(redone.skipped[0].path, "Proj");
        assert_eq!(
            redone.skipped[0].error,
            "not allowed: Proj contains folders agents can't change"
        );
        let said = serde_json::to_string(&redone).unwrap();
        assert!(
            !said.contains("Private") && !said.contains("New.md"),
            "{said}"
        );
        assert_eq!(disk(&w, "Proj/A.md"), b"a");
        assert_eq!(disk(&w, "Proj/Private/New.md"), b"new");
    }

    #[test]
    fn a_folder_that_cant_be_listed_is_not_moved_to_the_trash_again_unchecked() {
        let (d, _s, w, _) = vault(
            &[
                ("Folder/A.md", b"a"),
                ("Folder/B.md", b"b"),
                ("Solo.md", b"solo"),
            ],
            vec![],
        );
        let op = w
            .files
            .trash(&["Folder".into(), "Solo.md".into()])
            .unwrap()
            .operation
            .unwrap();
        let undo = w.files.undo_operation(op).unwrap().operation.unwrap();
        w.files.write("Folder/B.md", "b, edited", None).unwrap();
        UNLISTED.with(|f| *f.borrow_mut() = Some("Folder".into()));
        let redone = w.files.undo_operation(undo);
        UNLISTED.with(|f| *f.borrow_mut() = None);
        let redone = redone.unwrap();
        // What it holds can't be compared, so it stays and says why; the rest goes.
        assert_eq!(redone.restored, ["Solo.md"]);
        assert_eq!(redone.skipped.len(), 1);
        assert_eq!(redone.skipped[0].path, "Folder");
        assert!(
            redone.skipped[0].error.contains("can't be read"),
            "{}",
            redone.skipped[0].error
        );
        assert_eq!(disk(&w, "Folder/B.md"), b"b, edited");
        assert!(!d.path().join("Solo.md").exists());
    }
}
