//! The `FileService`: reading, writing, moving and deleting files, their history, bookmarks, and
//! the link rewrites a rename makes.

use super::*;

/// Stands in for the path of a note hidden from agents in what an agent is told.
pub(super) const HIDDEN_NOTE: &str = "(a note hidden from agents)";

/// What happened to one note's links.
enum Rewrite {
    Unchanged,
    Written,
    Proposed(i64),
}

#[derive(Default)]
struct Rewritten {
    updated: Vec<String>,
    failed: Vec<FailedLink>,
    proposed: Vec<ProposedLink>,
}

impl FileService {
    pub fn list(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        self.check_read(dir)?;
        let visibility = self.visibility()?;
        let mut entries = self.vault.list(dir, recursive)?;
        entries.retain(|e| visibility.sees(&e.path));
        Ok(entries)
    }

    /// `list` for the app's "Show hidden files and folders" (see `Vault::list_shown`): hidden
    /// entries too, never walking inside a hidden folder; a hidden `dir` lists its direct children.
    /// The folder rules apply as in `list` (a rule hiding `Private` hides `Private/.claude`).
    pub fn list_with_hidden(&self, dir: &str, recursive: bool) -> Result<Vec<Entry>> {
        let norm = crate::vault::normalize_shown(dir)?;
        if crate::vault::is_hidden_path(&norm) {
            if !Context::visible(&self.rules()?, &norm) {
                return Err(Error::NotFound(norm));
            }
        } else {
            self.check_read(&norm)?;
        }
        let visibility = self.visibility()?;
        let mut entries = self.vault.list_shown(&norm, recursive)?;
        entries.retain(|e| visibility.sees(&e.path));
        Ok(entries)
    }

    /// `dir`'s part of the whole listing (`list("", true)`, or `list_with_hidden` with `hidden`):
    /// the entries inside it, or only its direct children, exactly as the whole listing has them
    /// and in its order. So nothing for a folder the whole listing doesn't walk into (see
    /// `Vault::walks_into`). The app patches its file tree with these.
    pub fn list_tree(&self, dir: &str, recursive: bool, hidden: bool) -> Result<Vec<Entry>> {
        if !self.vault.walks_into(dir, hidden)? {
            return Ok(Vec::new());
        }
        if hidden {
            self.list_with_hidden(dir, recursive)
        } else {
            self.list(dir, recursive)
        }
    }

    /// Reads a hidden file for the app's view-only display (see `Vault::read_shown`). Ordinary
    /// paths are refused: they go through `read`, with its review handling.
    pub fn read_hidden(&self, path: &str) -> Result<FileContent> {
        let norm = crate::vault::normalize_shown(path)?;
        if !crate::vault::is_hidden_path(&norm) {
            return Err(Error::InvalidPath(format!("{norm} is not a hidden path")));
        }
        if !Context::visible(&self.rules()?, &norm) {
            return Err(Error::NotFound(norm));
        }
        self.vault.read_shown(&norm)
    }

    pub fn read(&self, path: &str) -> Result<FileContent> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm)
            && let Some(f) = self.read_in_review(&norm)?
        {
            return Ok(f);
        }
        self.vault.read(&norm)
    }

    /// `read`, cut to one section (`heading`) or a range of lines (`lines`, e.g. `40-80`). The
    /// hash and size stay the whole file's, so `expected_hash` works after a partial read.
    pub fn read_part(
        &self,
        path: &str,
        heading: Option<&str>,
        lines: Option<&str>,
    ) -> Result<FileExcerpt> {
        let mut file = self.read(path)?;
        let part = match (heading, lines) {
            (None, None) => None,
            (Some(_), Some(_)) => {
                return Err(Error::Invalid("give `heading` or `lines`, not both".into()));
            }
            (heading, lines) => {
                let Some(text) = file.content.as_deref() else {
                    return Err(Error::NotText(file.path));
                };
                let (text, part) = match (heading, lines) {
                    (Some(heading), _) => {
                        crate::excerpt::section(text, heading).map_err(|headings| {
                            let known = if headings.is_empty() {
                                "it has no headings".to_string()
                            } else {
                                let more = headings.len().saturating_sub(30);
                                let mut shown = headings[..headings.len() - more].join(" · ");
                                if more > 0 {
                                    shown.push_str(&format!(" · … ({more} more)"));
                                }
                                format!("its headings: {shown}")
                            };
                            Error::NotFound(format!(
                                "heading `{heading}` in {}; {known}",
                                file.path
                            ))
                        })?
                    }
                    (None, Some(spec)) => crate::excerpt::lines(text, spec)?,
                    (None, None) => unreachable!("handled above"),
                };
                file.content = Some(text);
                Some(part)
            }
        };
        Ok(FileExcerpt { file, part })
    }

    /// A file's bytes as `read` sees it (any kind of file, an image too): a hidden path reads as
    /// "not found", and in a review folder your pending proposal is what you get.
    pub fn read_bytes(&self, path: &str) -> Result<Vec<u8>> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm)
            && let Some(f) = self.read_in_review(&norm)?
        {
            return match (f.content, f.review) {
                (Some(text), _) => Ok(text.into_bytes()),
                (None, Some(id)) => self
                    .hist()
                    .proposal_data(id)?
                    .0
                    .ok_or(Error::NotFound(norm)),
                (None, None) => Err(Error::NotFound(norm)),
            };
        }
        self.vault.read_bytes(&norm)
    }

    pub fn create(&self, path: &str, content: &str) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_create(&norm, content);
        }
        let w = self.vault.create(&norm, content)?;
        self.record(&w.path, Action::Created);
        self.reindex(&w.path);
        Ok(w)
    }
}

impl FileService {
    pub fn write(&self, path: &str, content: &str, expected_hash: Option<&str>) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_write(&norm, content, expected_hash);
        }
        let existed = self.keep_before(&norm);
        let w = self.vault.write(&norm, content, expected_hash)?;
        self.record(
            &w.path,
            if existed {
                Action::Edited
            } else {
                Action::Created
            },
        );
        self.reindex(&w.path);
        Ok(w)
    }

    pub fn append(&self, path: &str, content: &str) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_append(&norm, content);
        }
        let existed = self.keep_before(&norm);
        let w = self.vault.append(&norm, content)?;
        self.record(
            &w.path,
            if existed {
                Action::Edited
            } else {
                Action::Created
            },
        );
        self.reindex(&w.path);
        Ok(w)
    }

    /// The text a line edit builds on: in a folder under review, the agent's view (its pending
    /// proposal, as `read` shows it), so a second edit extends the proposal; else the disk.
    pub(super) fn text_to_edit(&self, norm: &str) -> Result<Option<(String, String)>> {
        if self.in_review(norm) {
            return Ok(self.effective(norm)?.map(|(t, h, _)| (t, h)));
        }
        Ok(self.text_of(norm))
    }

    /// Ticks (`done`) or unticks the task on `line` (1-based) of a note, from a task query. Refused
    /// with `conflict` when that line no longer holds the task `text` (the note changed since).
    pub fn set_task(&self, path: &str, line: usize, text: &str, done: bool) -> Result<Written> {
        // A hidden note reads as missing, before a conflict could reveal its hash.
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let (content, hash) = self
            .text_to_edit(&norm)?
            .ok_or_else(|| Error::NotFound(norm.clone()))?;
        let mut lines: Vec<&str> = content.split_inclusive('\n').collect();
        let conflict = || Error::Conflict {
            path: norm.clone(),
            current_hash: hash.clone(),
        };
        let raw = *lines.get(line.wrapping_sub(1)).ok_or_else(conflict)?;
        let body = raw.trim_end_matches(['\n', '\r']);
        let updated = crate::parse::with_task_mark(body, text, if done { 'x' } else { ' ' })
            .ok_or_else(conflict)?;
        let new_line = format!("{updated}{}", &raw[body.len()..]);
        lines[line - 1] = &new_line;
        self.write(&norm, &lines.concat(), Some(&hash))
    }

    /// Change one task's workflow, preserving its list marker, nesting, dates and links.
    /// Both label and previous state must still match the task shown by the board.
    pub fn set_task_workflow(
        &self,
        path: &str,
        line: usize,
        text: &str,
        expected_state: &str,
        next: &str,
    ) -> Result<Written> {
        if !crate::task_board::STATES.contains(&next) {
            return Err(Error::Invalid(format!(
                "Unknown task workflow state: {next}"
            )));
        }
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let (content, hash) = self
            .text_to_edit(&norm)?
            .ok_or_else(|| Error::NotFound(norm.clone()))?;
        let conflict = || Error::Conflict {
            path: norm.clone(),
            current_hash: hash.clone(),
        };
        let task = crate::parse::parse(&content)
            .tasks
            .into_iter()
            .find(|t| t.line == line)
            .ok_or_else(conflict)?;
        if !matches!(task.mark, ' ' | 'x' | 'X')
            || crate::task_board::label(&task.text) != text
            || crate::task_board::state(&task.text, task.mark) != expected_state
        {
            return Err(conflict());
        }
        let mut lines: Vec<&str> = content.split_inclusive('\n').collect();
        let raw = lines[line - 1];
        let body = raw.trim_end_matches(['\n', '\r']);
        let marked =
            crate::parse::with_task_mark(body, &task.text, if next == "done" { 'x' } else { ' ' })
                .ok_or_else(conflict)?;
        let annotated = crate::task_board::annotate(&task.text, next);
        let updated = crate::parse::with_task_text(&marked, &annotated).ok_or_else(conflict)?;
        let new_line = format!("{updated}{}", &raw[body.len()..]);
        lines[line - 1] = &new_line;
        self.write(&norm, &lines.concat(), Some(&hash))
    }

    pub fn patch(
        &self,
        path: &str,
        find: &str,
        replace: &str,
        expected_hash: Option<&str>,
    ) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_patch(&norm, find, replace, expected_hash);
        }
        self.keep_before(&norm);
        let w = self.vault.patch(&norm, find, replace, expected_hash)?;
        self.record(&w.path, Action::Edited);
        self.reindex(&w.path);
        Ok(w)
    }

    pub fn copy(&self, from: &str, to: &str) -> Result<Written> {
        self.check_read(from)?;
        self.check_write(to)?;
        let to_n = self.vault.spelled(to)?;
        if self.in_review(&to_n) {
            return match self.read(from)?.content {
                Some(text) => self.propose_create(&to_n, &text),
                None => self.propose_binary_create(&to_n, &self.vault.read_bytes(from)?),
            };
        }
        let w = self.vault.copy(from, &to_n)?;
        self.record(&w.path, Action::Created);
        self.reindex(&w.path);
        Ok(w)
    }

    /// Adds a file from outside the vault. When `path` is taken, " 1", " 2"… is added before the
    /// extension (like Finder), so nothing is ever overwritten.
    pub fn import(&self, path: &str, bytes: &[u8]) -> Result<Written> {
        self.check_write(path)?;
        let path = self.vault.spelled(path)?;
        let path = path.as_str();
        let name_start = path.rfind('/').map_or(0, |i| i + 1);
        let (stem, ext) = match path[name_start..].rfind('.') {
            Some(i) if i > 0 => path.split_at(name_start + i),
            _ => (path, ""),
        };
        // Only a candidate that is itself taken moves on to the next number; any other failure
        // (a file where a folder on the way should be) is returned, never retried.
        let mut last = None;
        for n in 0..1000 {
            let candidate = if n == 0 {
                path.to_string()
            } else {
                format!("{stem} {n}{ext}")
            };
            let proposed = self.in_review(&candidate);
            let result = if proposed {
                // A pending proposal can hold the name too, so any "taken" moves on here.
                self.propose_binary_create(&candidate, bytes)
            } else {
                self.vault.create_bytes(&candidate, bytes).inspect(|w| {
                    self.record(&w.path, Action::Created);
                    self.reindex(&w.path);
                })
            };
            match result {
                Err(Error::AlreadyExists(p)) if proposed || self.vault.exists(&candidate) => {
                    last = Some(p);
                }
                r => return r,
            }
        }
        Err(Error::AlreadyExists(
            last.unwrap_or_else(|| path.to_string()),
        ))
    }

    pub fn mkdir(&self, path: &str) -> Result<()> {
        self.check_write(path)?;
        // An empty folder can't be proposed; it appears when a proposed file in it is accepted.
        if self.in_review(&normalize(path)?) {
            return Err(Error::Denied(format!(
                "{path} is where the person reviews your changes, or outside the folders you may change, and an empty folder can't be proposed; create a file in it instead, and the folder appears when the person accepts it"
            )));
        }
        self.vault.mkdir(&self.vault.spelled(path)?)
    }

    /// Moves a file or folder to the Trash. Under review, proposes the deletion instead and
    /// returns the proposal's id.
    pub fn delete(&self, path: &str) -> Result<Option<i64>> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        if self.in_review(&norm) {
            return self.propose_delete(&norm);
        }
        // Keep what's deleted (every text file, for a folder), so the deletion can be undone.
        let files: Vec<String> = match self.vault.stat(&norm) {
            Ok(e) if e.is_dir => self
                .vault
                .list(&norm, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect(),
            _ => vec![norm.clone()],
        };
        let kept: Vec<(String, String, String)> = files
            .into_iter()
            .filter_map(|p| self.history_text_of(&p).map(|(t, h)| (p, t, h)))
            .collect();
        self.vault.delete(&norm)?;
        let actor = self.actor();
        for (p, text, hash) in kept {
            let _ = self.hist().record(
                &p,
                Some(&text),
                &hash,
                &self.source(),
                actor.as_deref(),
                Action::Deleted,
                None,
            );
        }
        self.reindex(&norm);
        Ok(None)
    }

    /// Moves several files and folders into `folder` (created if missing), keeping their names;
    /// links follow each move. Every destination is checked first, so nothing moves if one is taken.
    pub fn move_into(&self, paths: &[String], folder: &str) -> Result<Vec<Renamed>> {
        // The rules are checked on the paths as typed first, as `rename` does: a refusal then
        // repeats what the caller typed, never the on-disk spelling of a folder it may not see.
        let typed = normalize(folder)?;
        for p in paths {
            self.check_write(p)?;
            let name = crate::links::file_name(&normalize(p)?).to_string();
            self.check_write(&if typed.is_empty() {
                name
            } else {
                format!("{typed}/{name}")
            })?;
        }
        let folder = self.vault.spelled(folder)?;
        let mut moves: Vec<(String, String)> = Vec::new();
        let paths = paths
            .iter()
            .map(|p| self.vault.spelled(p))
            .collect::<Result<Vec<_>>>()?;
        // A file inside a folder that is moved too goes with its folder (and is listed once).
        let kept: Vec<&String> = paths
            .iter()
            .enumerate()
            .filter(|(i, p)| {
                !paths[..*i].contains(p) && !paths.iter().any(|q| p.starts_with(&format!("{q}/")))
            })
            .map(|(_, p)| p)
            .collect();
        for from in kept.into_iter().cloned() {
            self.check_write(&from)?;
            self.vault.stat(&from)?;
            if crate::paths::is_same_or_inside(&folder, &from) {
                return Err(Error::InvalidPath(format!("can't move {from} into itself")));
            }
            let name = crate::links::file_name(&from);
            let to = if folder.is_empty() {
                name.to_string()
            } else {
                format!("{folder}/{name}")
            };
            if to == from {
                continue;
            }
            self.check_write(&to)?;
            // Two files with one name (in any case: macOS disks ignore it) can't both go there.
            let lower = path_key(&to);
            if self.vault.stat(&to).is_ok() || moves.iter().any(|(_, t)| path_key(t) == lower) {
                return Err(Error::AlreadyExists(to));
            }
            self.check_rename(&from, &to)?;
            moves.push((from, to));
        }
        // Made only for a move that is applied now: a proposed move makes it when accepted.
        let direct = moves
            .iter()
            .any(|(from, to)| !self.in_review(from) && !self.in_review(to));
        if direct && !folder.is_empty() && self.vault.stat(&folder).is_err() {
            self.check_write(&folder)?;
            self.vault.mkdir(&folder)?;
        }
        moves
            .into_iter()
            .map(|(from, to)| self.rename(&from, &to, true))
            .collect()
    }

    /// Versions of a file, newest first (see `crate::history`).
    pub fn history(&self, path: &str, limit: usize) -> Result<Vec<Version>> {
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        let Some(since) = self.visible_versions_since(&norm)? else {
            return Err(Error::NotFound(norm));
        };
        let mut list = self.hist().list(&norm, limit)?;
        list.retain(|v| v.id >= since);
        self.hide_origins(&mut list)?;
        Ok(list)
    }

    /// The oldest version id under `path` the caller may read (`None`: none of them). A file gone
    /// from disk may have been moved into a hidden folder outside Mosaic (Finder, sync), where its
    /// versions must not follow it: they are served only when Mosaic recorded the deletion. A
    /// note made (or moved) at that path again later starts a new history, so the earlier versions
    /// stay out. Without hidden folders there is nothing to protect.
    fn visible_versions_since(&self, path: &str) -> Result<Option<i64>> {
        if !self.visibility()?.hides {
            return Ok(Some(0));
        }
        let mut versions = self.hist().list(path, usize::MAX >> 1)?;
        versions.reverse();
        if self.vault.stat(path).is_err() {
            return Ok(versions
                .last()
                .is_none_or(|v| v.action == "deleted")
                .then_some(0));
        }
        let mut since = 0;
        for pair in versions.windows(2) {
            let (before, v) = (&pair[0], &pair[1]);
            if matches!(v.action.as_str(), "created" | "renamed") && before.action != "deleted" {
                since = v.id;
            }
        }
        Ok(Some(since))
    }

    /// Blanks where a move came from when that is hidden from the caller.
    fn hide_origins(&self, list: &mut [Version]) -> Result<()> {
        let visibility = self.visibility()?;
        for v in list {
            if v.from_path.as_deref().is_some_and(|p| !visibility.sees(p)) {
                v.from_path = None;
            }
        }
        Ok(())
    }

    /// The content of one version.
    pub fn version_content(&self, id: i64) -> Result<String> {
        let version = self.hist().get(id)?;
        if let Some(v) = version {
            // A hidden file's version reads as missing, without naming the file.
            let hidden = self.check_read(&v.path).is_err()
                || self
                    .visible_versions_since(&v.path)?
                    .is_none_or(|since| v.id < since);
            if hidden {
                return Err(Error::NotFound(format!("version {id}")));
            }
        }
        self.hist()
            .content(id)?
            .ok_or_else(|| Error::NotFound(format!("version {id}")))
    }

    /// Changes made by agents and the command line, newest first.
    pub fn activity(&self, limit: usize) -> Result<Vec<Version>> {
        self.activity_since(limit, None)
    }

    /// `activity`, only the changes made at or after `since` (milliseconds since the Unix epoch).
    pub fn activity_since(&self, limit: usize, since: Option<i64>) -> Result<Vec<Version>> {
        let rules = self.rules()?;
        let mut list = self.hist().activity_since(limit, since)?;
        // An operation is listed by its newest change. For a caller some notes are hidden from,
        // that is the newest it may see, and only those are counted.
        if rules.iter().any(|r| r.access == Access::Hidden) {
            for v in &mut list {
                let Some(mut operation) = v.operation.take() else {
                    continue;
                };
                let mut seen: Vec<Version> = self
                    .hist()
                    .operation_versions(operation.id)?
                    .into_iter()
                    .filter(|member| Context::visible(&rules, &member.path))
                    .collect();
                operation.changes = seen.len();
                if let Some(newest) = seen.pop() {
                    *v = newest;
                }
                v.operation = Some(operation);
            }
        }
        list.retain(|v| Context::visible(&rules, &v.path));
        self.hide_origins(&mut list)?;
        Ok(list)
    }

    /// Puts a file back to one of its versions (recreating it if it was deleted). With
    /// `expected_hash`, refuses if the file changed since it was read. The version must be one of
    /// this file's (the same "not found" whether another file's or missing, so nothing leaks).
    pub fn restore(&self, path: &str, id: i64, expected_hash: Option<&str>) -> Result<Written> {
        self.check_write(path)?;
        let norm = self.vault.spelled(path)?;
        let real = self
            .vault
            .canonical_rel(&norm)
            .unwrap_or_else(|_| norm.clone());
        let ours = self.hist().get(id)?.is_some_and(|v| {
            [v.path.as_str(), v.from_path.as_deref().unwrap_or_default()]
                .iter()
                .any(|p| *p == norm || *p == real)
        });
        if !ours {
            return Err(Error::NotFound(format!("version {id} of {norm}")));
        }
        let content = self.version_content(id)?;
        if self.in_review(&norm) {
            return self.propose_write(&norm, &content, expected_hash);
        }
        let existed = self.keep_before(&norm);
        let w = if existed {
            self.vault.write(&norm, &content, expected_hash)?
        } else {
            self.vault.create(&norm, &content)?
        };
        self.record(&w.path, Action::Restored);
        self.reindex(&w.path);
        Ok(w)
    }

    /// Undoes one change from the activity log: an edit goes back to the version before it, a
    /// created file goes to the Trash, a deleted file comes back, a rename is reversed. Refuses
    /// (`conflict`) when the file changed again since. Returns the file's path afterwards.
    pub fn undo(&self, id: i64) -> Result<String> {
        self.undo_detailed(id).map(|u| u.path)
    }

    /// [`FileService::undo`], saying whether the undo was made or proposed: it goes through the
    /// normal write path, so in a folder under review (or, under `--may-change`, outside the
    /// folders the agent may change) it becomes a proposal.
    pub fn undo_detailed(&self, id: i64) -> Result<Undone> {
        let undone = self.undo_change(id)?;
        // An accepted proposal that this undoes: tell the agent (list_proposals shows "undone").
        // A proposed undo hasn't undone anything yet.
        if undone.review.is_none() {
            let _ = self.hist().proposal_undone(id);
        }
        Ok(undone)
    }

    pub(super) fn undo_change(&self, id: i64) -> Result<Undone> {
        let missing = || Error::NotFound(format!("change {id}"));
        let v = self.hist().get(id)?.ok_or_else(missing)?;
        // A hidden file's change reads as missing, before anything could reveal its state.
        self.check_read(&v.path).map_err(|_| missing())?;
        let current = self.text_of(&v.path).map(|(_, h)| h);
        let unchanged = || match &current {
            Some(h) if *h == v.hash => Ok(()),
            Some(h) => Err(Error::Conflict {
                path: v.path.clone(),
                current_hash: h.clone(),
            }),
            None => Err(Error::NotFound(v.path.clone())),
        };
        match v.action.as_str() {
            "edited" | "restored" => {
                unchanged()?;
                let prev = self.hist().previous(id)?.ok_or_else(|| {
                    Error::Invalid(format!("{} has no earlier version to go back to", v.path))
                })?;
                let w = self.restore(&v.path, prev.id, current.as_deref())?;
                Ok(Undone {
                    path: v.path,
                    review: w.review,
                })
            }
            "created" => {
                unchanged()?;
                let review = self.delete(&v.path)?;
                Ok(Undone {
                    path: v.path,
                    review,
                })
            }
            "deleted" => {
                if self.vault.stat(&v.path).is_ok() {
                    return Err(Error::AlreadyExists(v.path));
                }
                let w = self.restore(&v.path, id, None)?;
                Ok(Undone {
                    path: v.path,
                    review: w.review,
                })
            }
            "renamed" => {
                let from = v
                    .from_path
                    .clone()
                    .ok_or_else(|| Error::Invalid("this rename has no origin".into()))?;
                // Moving it back into a folder hidden from the caller would name that folder.
                if self.check_read(&from).is_err() {
                    return Err(missing());
                }
                let r = self.rename(&v.path, &from, true)?;
                Ok(Undone {
                    path: r.path,
                    review: r.review,
                })
            }
            other => Err(Error::Invalid(format!(
                "a change of type “{other}” can't be undone"
            ))),
        }
    }
}

/// Where a move of `from` to `to` puts `path`: `to` for `from` itself, the same place under `to`
/// for what is inside it, and nowhere else for the rest.
fn move_map<'a>(from: &'a str, to: &'a str) -> impl Fn(&str) -> String + 'a {
    move |p: &str| crate::paths::moved(p, from, to).unwrap_or_else(|| p.to_string())
}

impl FileService {
    /// Moves or renames a file or folder. With `update_links`, every link pointing at a moved file
    /// (and relative Markdown links inside moved notes) is rewritten, as Obsidian does.
    pub fn rename(&self, from: &str, to: &str, update_links: bool) -> Result<Renamed> {
        self.check_write(from)?;
        self.check_write(to)?;
        let from = self.vault.spelled(from)?;
        let to_n = self.vault.spelled_destination(to)?;
        if self.in_review(&from) || self.in_review(&to_n) {
            return self.propose_rename(&from, &to_n, update_links);
        }
        let actor = self.actor();
        self.rename_direct(&from, &to_n, update_links, &self.source(), actor.as_deref())
            .map(|(renamed, _)| renamed)
    }

    /// The files a rename of `from` moves: the file, or every file in the folder.
    fn files_moved_by(&self, from: &str) -> Result<Vec<String>> {
        Ok(if self.vault.stat(from)?.is_dir {
            self.vault
                .list(from, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect()
        } else {
            vec![from.to_string()]
        })
    }

    /// The notes whose links a move of `moved` rewrites: their backlinks, the moved notes, and
    /// notes with a link that the move would turn to another file. Such a link names a moved
    /// file's name but meant a note that stays: the moved file may now be the nearest note of that
    /// name (or the only file of that name, before an alias), so the link is rewritten to keep
    /// pointing where it did.
    fn link_sources(
        &self,
        moved: &[String],
        map_path: &dyn Fn(&str) -> String,
    ) -> Result<BTreeSet<String>> {
        let index = self.index();
        let mut sources = BTreeSet::new();
        let mut keys = BTreeSet::new();
        for p in moved {
            for b in index.backlinks(p)? {
                sources.insert(b.source);
            }
            if p.to_lowercase().ends_with(".md") {
                sources.insert(p.clone());
            }
            keys.insert(link_key(p));
            keys.insert(link_key(&map_path(p)));
        }
        let old_set = index.file_set()?;
        let new_set = old_set.mapped(map_path);
        for key in keys {
            for (src, target, markdown) in index.links_with_key(&key)? {
                if sources.contains(&src) {
                    continue;
                }
                let Some(was) = old_set.resolve(&target, Some(&src), markdown) else {
                    continue;
                };
                let now = new_set.resolve(&target, Some(&map_path(&src)), markdown);
                if now.as_deref() != Some(map_path(&was).as_str()) {
                    sources.insert(src);
                }
            }
        }
        Ok(sources)
    }

    /// Links are rewritten in other notes; an agent may not change read-only ones that way. Notes
    /// hidden from it don't refuse the move (that would tell which hidden notes link where): they
    /// are left for the person, and the move stays unfinished (see `rewrite_sources`).
    fn check_link_sources(&self, from: &str, sources: &BTreeSet<String>) -> Result<()> {
        let rules = self.rules()?;
        let blocked: Vec<&String> = sources
            .iter()
            .filter(|p| access_for(&rules, p).is_some_and(|a| a != Access::Hidden))
            .collect();
        if blocked.is_empty() {
            return Ok(());
        }
        let shown: Vec<&str> = blocked
            .iter()
            .filter(|p| Context::visible(&rules, p))
            .map(|p| p.as_str())
            .collect();
        Err(Error::Denied(format!(
            "moving {from} would change links in notes agents can't change directly{}",
            if shown.is_empty() {
                String::new()
            } else {
                format!(": {}", shown.join(", "))
            }
        )))
    }

    /// What `rename` would refuse before anything moves, so that a move of several files is
    /// refused as a whole rather than half done.
    fn check_rename(&self, from: &str, to: &str) -> Result<()> {
        if self.in_review(from) || self.in_review(to) {
            return self.check_proposable_rename(from, to);
        }
        let map_path = move_map(from, to);
        self.check_link_sources(
            from,
            &self.link_sources(&self.files_moved_by(from)?, &map_path)?,
        )
    }

    /// Applies an already-authorized rename. The returned history id is the rename marker used by
    /// review mode to connect the accepted proposal to Undo.
    pub(crate) fn rename_direct(
        &self,
        from: &str,
        to_n: &str,
        update_links: bool,
        source: &Source,
        actor: Option<&str>,
    ) -> Result<(Renamed, Option<i64>)> {
        let moved = self.files_moved_by(from)?;
        let map_path = move_map(from, to_n);

        // Gather what needs rewriting before anything moves.
        let (old_set, sources, all_paths, aliases) = if update_links {
            let sources = self.link_sources(&moved, &map_path)?;
            self.check_link_sources(from, &sources)?;
            let index = self.index();
            let old_set = index.file_set()?;
            let all_paths: Vec<String> = self
                .vault
                .list("", true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect();
            let aliases = index.aliases()?;
            (Some(old_set), sources, all_paths, aliases)
        } else {
            (None, BTreeSet::new(), vec![], vec![])
        };

        // A taken name is refused before anything is journaled or changed (a case-only rename
        // of the same file is fine; the vault checks that).
        if path_key(from) != path_key(to_n) && self.vault.stat(to_n).is_ok() {
            return Err(Error::AlreadyExists(to_n.to_string()));
        }

        // Folder rules for agents follow the move. Their copies on the new name are saved before
        // anything moves, so the folder is never left unprotected: if they can't be, nothing moves.
        let root = self.vault.root();
        let mut added_rules = Vec::new();
        crate::vault_state::update_rules_for(root, |list| {
            let before = list.clone();
            added_rules = crate::vault_state::copy_moved_rules(list, from, to_n);
            *list != before
        })
        .map_err(|e| {
            Error::Invalid(format!(
                "{from} wasn't moved because its folder rules for agents can't be updated: {e}"
            ))
        })?;

        // Journaled first: if a link rewrite fails or Mosaic stops half-way, the move is known, and
        // `fix_links` finishes its links and everything that follows the move (history, index,
        // bookmarks, settings). Without a history the move still happens, unjournaled.
        let sources: Vec<String> = sources.into_iter().collect();
        let journal = self.hist().begin_rename(from, to_n, &sources).ok();
        let out = match self.vault.rename(from, to_n) {
            Ok(out) => out,
            Err(e) => {
                // Nothing moved, so there are no links to fix.
                if let Some(id) = journal {
                    let _ = self.hist().cancel_rename(id);
                }
                if !added_rules.is_empty() {
                    let _ = crate::vault_state::update_rules_for(root, |list| {
                        crate::vault_state::undo_moved_rules(list, &added_rules)
                    });
                }
                return Err(e);
            }
        };
        // The history follows before the journal says "moved": a recovery of a move not marked
        // moved still has the history to move (see `fix_links`).
        let version_id = self.hist().renamed(from, &out, source, actor).ok();
        if let Some(id) = journal {
            let _ = self.hist().moved_to(id, &out);
        }
        let (mut updated, mut failed, mut proposed) = (Vec::new(), Vec::new(), Vec::new());

        if let Some(old_set) = old_set {
            let new_paths: Vec<String> = all_paths.iter().map(|p| map_path(p)).collect();
            // Aliases follow their notes, so alias links ([[Start]] for Home.md) still resolve and stay.
            let new_aliases: Vec<(String, String)> = aliases
                .iter()
                .map(|(a, p)| (a.clone(), map_path(p)))
                .collect();
            let new_set = FileSet::new(
                new_paths.iter().map(String::as_str),
                new_aliases.iter().map(|(a, p)| (a.as_str(), p.as_str())),
            );
            // An agent restricted by `--may-change` rewrites each note through the normal write
            // path, as its `fix_links` does: notes outside the folders it may change get a proposal
            // instead of a direct write. The app (and anyone unrestricted) writes directly; the
            // folder rules were checked above, before anything moved.
            let guarded = self.source() != Source::App && self.has_change_allowlist();
            let rewritten = self.rewrite_sources(
                &old_set, &new_set, &sources, &moved, &map_path, source, actor, guarded,
            );
            (updated, failed, proposed) = (rewritten.updated, rewritten.failed, rewritten.proposed);
        }
        // The move stays unfinished while a note couldn't be rewritten or waits for review, so
        // `fix_links` can finish it once the person has accepted the proposals.
        if let Some(id) = journal
            && failed.is_empty()
            && proposed.is_empty()
        {
            let _ = self.hist().finish_rename(id);
        }

        // The old name is forgotten, not looked up: after a case-only rename on macOS it still
        // opens the moved file, and indexing it again would list the note twice.
        self.forget_indexed(from);
        self.reindex(&out);
        for p in &updated {
            self.reindex(p);
        }
        self.after_move(from, &out);
        Ok((
            Renamed {
                path: out,
                updated_links_in: updated,
                failed_links_in: failed,
                proposed_links_in: proposed,
                review: None,
            },
            version_id,
        ))
    }

    /// What follows a move besides links: the folder rules, bookmarks and preferences that name
    /// the old path. Each step is idempotent, so `fix_links` runs it again after an interruption.
    /// These are secondary: a failure here doesn't undo the rename.
    fn after_move(&self, from: &str, out: &str) {
        let root = self.vault.root();
        // The rules on the old name go once it is gone. If that fails they stay, which only keeps
        // a later file of that name hidden or read-only too.
        let _ = crate::vault_state::update_rules_for(root, |list| {
            crate::vault_state::forget_moved_rules(list, from, out)
        });
        self.remember_rule_folders();
        // Bookmarks follow the move too. They are secondary: a failure here doesn't undo the rename.
        let _ = crate::vault_state::update_bookmarks_for(root, |list| {
            crate::vault_state::remap_bookmarks(list, from, out)
        });
        let _ = Settings::update(|s| {
            let mut changed = false;
            if let Some(raw) = s.vault_preferences.get_mut(root)
                && let Ok(mut config) =
                    serde_json::from_value::<crate::preferences::VaultPreferences>(raw.clone())
            {
                let old = config.clone();
                config.remap(from, out);
                if config != old {
                    let mut value = serde_json::to_value(config).expect("preferences");
                    // Without it they count as migrated; an explicit `false` would not.
                    if raw.get("legacy_migrated").is_none()
                        && let Some(value) = value.as_object_mut()
                    {
                        value.remove("legacy_migrated");
                    }
                    *raw = value;
                    changed = true;
                }
            }
            if let Some(raw) = s.templates.get_mut(root)
                && let Ok(mut config) =
                    serde_json::from_value::<crate::templates::TemplateConfig>(raw.clone())
            {
                let old = config.clone();
                config.remap(from, out);
                if config != old {
                    *raw = serde_json::to_value(config).expect("template configuration");
                    changed = true;
                }
            }
            changed
        });
    }

    /// The vault's bookmarks, in the user's order. They live in the app's settings, not in the vault.
    /// The vault's bookmarks. An agent sees only those it may see: none on hidden paths (and no
    /// file bookmarks at all while the folder rules can't be read).
    pub fn bookmarks(&self) -> Vec<Bookmark> {
        let rules = self.rules().ok();
        // A saved search or query that names a hidden folder would tell its name.
        let names_hidden = |text: &str| {
            let text = path_key(text);
            rules.as_ref().is_none_or(|rules| {
                rules.iter().any(|r| {
                    r.access == Access::Hidden
                        && !r.path.is_empty()
                        && text.contains(&path_key(&r.path))
                })
            })
        };
        crate::vault_state::bookmarks_for(self.vault.root())
            .unwrap_or_default()
            .into_iter()
            .filter(|path| {
                if path.starts_with("search:") || path.starts_with("query:") {
                    return !names_hidden(path);
                }
                rules.as_ref().is_some_and(|rules| {
                    let real = self
                        .vault
                        .canonical_rel(path)
                        .unwrap_or_else(|_| path.clone());
                    Context::visible(rules, &real)
                })
            })
            .map(|path| Bookmark {
                // Saved searches and structured queries always "exist".
                exists: path.starts_with("search:")
                    || path.starts_with("query:")
                    || self.vault.stat(&path).is_ok(),
                path,
            })
            .collect()
    }

    /// Bookmarks an existing file or folder (at the end of the list; no-op if already there).
    /// Bookmarks a file or folder, a search (`search:<query>`) or structured query (`query:<query>`).
    pub fn add_bookmark(&self, path: &str) -> Result<Vec<Bookmark>> {
        self.check_app_write(AppScope::Bookmarks)?;
        let path = if let Some(q) = path
            .strip_prefix("search:")
            .filter(|q| !q.trim().is_empty())
        {
            format!("search:{}", q.trim())
        } else if let Some(q) = path.strip_prefix("query:").filter(|q| !q.trim().is_empty()) {
            crate::query::parse(q.trim())?;
            format!("query:{}", q.trim())
        } else {
            // A hidden path reads as "not found", like a missing one.
            self.check_read(path)?;
            self.vault.stat(&self.vault.spelled(path)?)?.path
        };
        if path.is_empty() {
            return Err(Error::InvalidPath("cannot bookmark the vault root".into()));
        }
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            if list.contains(&path) {
                return false;
            }
            list.push(path.clone());
            true
        })?;
        Ok(self.bookmarks())
    }

    /// Removes a bookmark (also one whose file no longer exists).
    pub fn remove_bookmark(&self, path: &str) -> Result<Vec<Bookmark>> {
        self.check_app_write(AppScope::Bookmarks)?;
        // Searches and queries are stored as `add_bookmark` keeps them (trimmed), not as paths:
        // `search:https://x/` or `query:path:Daily/` must match exactly.
        let path = if let Some(q) = path.strip_prefix("search:") {
            format!("search:{}", q.trim())
        } else if let Some(q) = path.strip_prefix("query:") {
            format!("query:{}", q.trim())
        } else {
            let path = normalize(path)?;
            // A hidden path reads as "not found", bookmarked or not.
            self.check_read(&path)?;
            path
        };
        let mut found = false;
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            let before = list.len();
            list.retain(|p| p != &path);
            found = list.len() < before;
            found
        })?;
        if !found {
            return Err(Error::Invalid(format!("{path} isn't bookmarked")));
        }
        Ok(self.bookmarks())
    }

    /// Bookmarks every one of `paths`, or removes them all when each is already bookmarked, in one
    /// update of the stored list, and returns that list. Entries are kept the way `add_bookmark`
    /// keeps them; a file is checked to exist only when it is added. The app's bookmark toggles use
    /// this rather than saving its own copy of the list, which dropped a bookmark an agent added
    /// meanwhile.
    pub fn toggle_bookmarks(&self, paths: &[String]) -> Result<Vec<String>> {
        self.check_app_write(AppScope::Bookmarks)?;
        let key = |path: &str| -> Result<String> {
            if let Some(q) = path.strip_prefix("search:") {
                Ok(format!("search:{}", q.trim()))
            } else if let Some(q) = path.strip_prefix("query:") {
                Ok(format!("query:{}", q.trim()))
            } else {
                self.check_read(path)?;
                // The stored spelling of an existing file; a removed file's bookmark as written.
                let spelled = self.vault.spelled(path)?;
                Ok(self.vault.stat(&spelled).map(|e| e.path).unwrap_or(spelled))
            }
        };
        let keys = paths.iter().map(|p| key(p)).collect::<Result<Vec<_>>>()?;
        // Decided and checked inside the locked update, so a list changed by another writer
        // meanwhile can't let an unchecked entry in.
        let check = |path: &String, key: &String| -> Result<()> {
            if key.is_empty() || key == "search:" || key == "query:" {
                return Err(Error::InvalidPath(format!("cannot bookmark {path:?}")));
            }
            if let Some(q) = key.strip_prefix("query:") {
                crate::query::parse(q)?;
            } else if !key.starts_with("search:") {
                self.vault.stat(key)?;
            }
            Ok(())
        };
        let mut stored = Vec::new();
        let mut refused = None;
        crate::vault_state::update_bookmarks_for(self.vault.root(), |list| {
            if keys.iter().all(|k| list.contains(k)) {
                list.retain(|p| !keys.contains(p));
            } else {
                // Adding: what isn't bookmarked yet must be something `add_bookmark` accepts.
                let new = paths.iter().zip(&keys).filter(|(_, k)| !list.contains(k));
                if let Some(e) = new.clone().find_map(|(p, k)| check(p, k).err()) {
                    refused = Some(e);
                    return false;
                }
                for (_, k) in new.collect::<Vec<_>>() {
                    if !list.contains(k) {
                        list.push(k.clone());
                    }
                }
            }
            stored = list.clone();
            true
        })?;
        if let Some(e) = refused {
            return Err(e);
        }
        Ok(stored)
    }

    /// Rewrites links in each source note (by its path before the move). A note that can't be
    /// rewritten is reported and the others still are: the move has already happened.
    #[allow(clippy::too_many_arguments)]
    fn rewrite_sources(
        &self,
        old_set: &FileSet,
        new_set: &FileSet,
        sources: &[String],
        moved: &[String],
        map_path: &dyn Fn(&str) -> String,
        source: &Source,
        actor: Option<&str>,
        guarded: bool,
    ) -> Rewritten {
        let moved_map: HashMap<String, String> =
            moved.iter().map(|p| (p.clone(), map_path(p))).collect();
        let mut out = Rewritten::default();
        for old_src in sources {
            let new_src = map_path(old_src);
            if self.source() != Source::App && self.check_read(&new_src).is_err() {
                // Its name stays hidden too; the person can finish the move in the app.
                out.failed.push(FailedLink {
                    path: HIDDEN_NOTE.to_string(),
                    error: "it is hidden from agents; ask the person to use Fix links in Mosaic"
                        .to_string(),
                });
                continue;
            }
            let src_moved = moved_map.contains_key(old_src);
            match self.rewrite_links(
                old_set, new_set, old_src, &new_src, src_moved, &moved_map, map_path, source,
                actor, guarded,
            ) {
                Ok(Rewrite::Written) => out.updated.push(new_src),
                Ok(Rewrite::Unchanged) => {}
                Ok(Rewrite::Proposed(review)) => out.proposed.push(ProposedLink {
                    path: new_src,
                    review,
                }),
                Err(e) => out.failed.push(FailedLink {
                    path: new_src,
                    error: e.to_string(),
                }),
            }
        }
        out
    }

    /// Moves whose links didn't all get rewritten (some failed, or Mosaic stopped half-way).
    /// Moves whose names are hidden from agents are left out, so `fix_links` doesn't find them.
    pub fn unfinished_renames(&self) -> Result<Vec<crate::history::UnfinishedRename>> {
        let rules = self.rules()?;
        let mut list = self.hist().unfinished_renames()?;
        list.retain(|op| Context::visible(&rules, &op.from) && Context::visible(&rules, &op.to));
        Ok(list)
    }

    /// Finishes an interrupted move: rewrites links that still point at the old names. Notes
    /// already updated are left as they are, so this can be run again until nothing fails. A move
    /// that never happened is simply closed.
    pub fn fix_links(&self, id: i64) -> Result<Renamed> {
        let op = self
            .unfinished_renames()?
            .into_iter()
            .find(|op| op.id == id)
            .ok_or_else(|| Error::Invalid(format!("there is no unfinished move {id}")))?;
        let (from, to) = (op.from.as_str(), op.to.as_str());
        let done = |r: Rewritten, path: &str| {
            // Still unfinished while a note couldn't be rewritten or waits for review.
            if r.failed.is_empty() && r.proposed.is_empty() {
                self.hist().finish_rename(id)?;
            }
            Ok(Renamed {
                path: path.to_string(),
                updated_links_in: r.updated,
                failed_links_in: r.failed,
                proposed_links_in: r.proposed,
                review: None,
            })
        };
        // A move that didn't happen (it was refused, or Mosaic stopped before it) has nothing to
        // fix, and neither has one whose old name is a file again: its links point there now.
        // Older histories didn't record the move, so an old name still there means it didn't.
        let from_exists = self.vault.stat(from).is_ok();
        if from_exists && (!op.moved || path_key(from) != path_key(to)) {
            return done(Rewritten::default(), from);
        }
        let Ok(dest) = self.vault.stat(to) else {
            // Stopped before the move itself: nothing points at a new name.
            return done(Rewritten::default(), from);
        };
        let actor = self.actor();
        // Stopped between the move and its journal entry "moved": the history hasn't followed yet.
        if !op.moved {
            let _ = self
                .hist()
                .renamed(from, to, &self.source(), actor.as_deref());
            let _ = self.hist().moved_to(id, to);
        }
        let moved: Vec<String> = if dest.is_dir {
            self.vault
                .list(to, true)?
                .into_iter()
                .filter(|e| !e.is_dir)
                .map(|e| e.path)
                .collect()
        } else {
            vec![to.to_string()]
        };
        let swap = |p: &str, a: &str, b: &str| -> String {
            crate::paths::moved(p, a, b).unwrap_or_else(|| p.to_string())
        };
        // The vault as it was before the move, rebuilt from how it is now.
        let now: Vec<String> = self
            .vault
            .list("", true)?
            .into_iter()
            .filter(|e| !e.is_dir)
            .map(|e| e.path)
            .collect();
        let aliases = self.index().aliases()?;
        let before: Vec<String> = now.iter().map(|p| swap(p, to, from)).collect();
        let aliases_before: Vec<(String, String)> = aliases
            .iter()
            .map(|(a, p)| (a.clone(), swap(p, to, from)))
            .collect();
        let old_set = FileSet::new(
            before.iter().map(String::as_str),
            aliases_before.iter().map(|(a, p)| (a.as_str(), p.as_str())),
        );
        let new_set = FileSet::new(
            now.iter().map(String::as_str),
            aliases.iter().map(|(a, p)| (a.as_str(), p.as_str())),
        );
        let moved_before: Vec<String> = moved.iter().map(|p| swap(p, to, from)).collect();
        let map_path = |p: &str| swap(p, from, to);
        // The app's own Fix links writes directly, as a rename does; anyone else (an agent, the
        // CLI) goes through the normal write path, so folder rules and review apply per note.
        let guarded = self.source() != Source::App;
        let rewritten = self.rewrite_sources(
            &old_set,
            &new_set,
            &op.sources,
            &moved_before,
            &map_path,
            &self.source(),
            actor.as_deref(),
            guarded,
        );
        // What else follows a move: each step is idempotent, so a finished part is not redone.
        self.forget_indexed(from);
        self.reindex(to);
        for p in &rewritten.updated {
            self.reindex(p);
        }
        self.after_move(from, to);
        done(rewritten, to)
    }

    #[allow(clippy::too_many_arguments)]
    fn rewrite_links(
        &self,
        old_set: &FileSet,
        new_set: &FileSet,
        old_src: &str,
        new_src: &str,
        src_moved: bool,
        moved: &HashMap<String, String>,
        map_path: &dyn Fn(&str) -> String,
        source: &Source,
        actor: Option<&str>,
        guarded: bool,
    ) -> Result<Rewrite> {
        // Guarded (an agent's `fix_links`): rewrite the note as the agent sees it, its pending
        // proposal included, so running it again updates that proposal instead of conflicting.
        let (text, hash, kind, pending) = if guarded {
            let Some((text, hash, pending)) = self.effective(new_src)? else {
                return Ok(Rewrite::Unchanged);
            };
            (
                text,
                hash,
                FileKind::of(std::path::Path::new(new_src)),
                pending,
            )
        } else {
            let file = match self.vault.read(new_src) {
                Ok(f) => f,
                Err(Error::NotFound(_)) | Err(Error::NotText(_)) => return Ok(Rewrite::Unchanged),
                Err(e) => return Err(e),
            };
            let Some(text) = file.content else {
                return Ok(Rewrite::Unchanged);
            };
            (text, file.hash, file.kind, None)
        };
        // Nothing left to rewrite, but a proposal with the rewrite still waits for the person.
        let unchanged = || match pending {
            Some(id) => Rewrite::Proposed(id),
            None => Rewrite::Unchanged,
        };
        let new_text = match kind {
            FileKind::Markdown => {
                let parsed = parse::parse(&text);
                let mut edits: Vec<((usize, usize), String)> = Vec::new();
                for l in &parsed.links {
                    let markdown = l.kind == LinkKind::Markdown;
                    let Some(target) = old_set.resolve(&l.target, Some(old_src), markdown) else {
                        continue;
                    };
                    let target_moved = moved.contains_key(&target);
                    let new_target = map_path(&target);
                    // In a moved note every link is checked: a relative Markdown link breaks even if
                    // its target stayed put, and a wiki link can resolve to another note of the same
                    // name in the new folder (the "still resolves" check below keeps the others).
                    // Elsewhere, a link to a note that stayed is rewritten only when the move turned
                    // it to another file: a moved file of the same name is now nearer.
                    if !target_moved
                        && !src_moved
                        && new_set
                            .resolve(&l.target, Some(new_src), markdown)
                            .as_deref()
                            == Some(new_target.as_str())
                    {
                        continue;
                    }
                    let (range, replacement) = if markdown {
                        (l.target_range, markdown_url_for(&new_target, new_src))
                    } else {
                        let current = new_set.resolve(&l.target, Some(new_src), false);
                        if current.as_deref() == Some(new_target.as_str()) {
                            continue; // still resolves: leave the user's text alone
                        }
                        let text = wiki_text_for(new_set, &new_target, Some(new_src));
                        if wiki_safe(&text) {
                            (l.target_range, text)
                        } else {
                            // `#`, `^`, `|` or brackets in the name can't be written in `[[...]]`.
                            (
                                l.link_range,
                                wiki_as_markdown(l, &text, &new_target, new_src),
                            )
                        }
                    };
                    edits.push((range, replacement));
                }
                if edits.is_empty() {
                    return Ok(unchanged());
                }
                let mut t = text.clone();
                edits.sort_by_key(|e| std::cmp::Reverse(e.0.0));
                for ((s, e), r) in edits {
                    t.replace_range(s..e, &r);
                }
                // A moved note's relative link can come out the same (its target moved with it).
                if t == text {
                    return Ok(unchanged());
                }
                t
            }
            FileKind::Canvas => {
                let mut t = text.clone();
                for (old, new) in moved {
                    let old_json = serde_json::to_string(old).unwrap_or_default();
                    let new_json = serde_json::to_string(new).unwrap_or_default();
                    let re = Regex::new(&format!(r#"("file"\s*:\s*){}"#, regex::escape(&old_json)))
                        .expect("valid regex");
                    t = re
                        .replace_all(&t, |c: &regex::Captures| format!("{}{}", &c[1], new_json))
                        .into_owned();
                }
                if t == text {
                    return Ok(unchanged());
                }
                t
            }
            _ => return Ok(unchanged()),
        };
        if guarded {
            // The normal write path: folder permissions, review and `--may-change` apply.
            let w = self.write(new_src, &new_text, Some(&hash))?;
            return Ok(match w.review {
                Some(id) => Rewrite::Proposed(id),
                None => Rewrite::Written,
            });
        }
        let _ = self.hist().keep_before(new_src, &text, &hash, source);
        self.vault.write(new_src, &new_text, Some(&hash))?;
        self.record_as(new_src, Action::Edited, source, actor);
        Ok(Rewrite::Written)
    }
}

/// A wiki link rewritten as a Markdown link to `new_target`, keeping its embed mark, alias, heading and block.
fn wiki_as_markdown(l: &parse::Link, text: &str, new_target: &str, new_src: &str) -> String {
    let label = l
        .alias
        .clone()
        .unwrap_or_else(|| text.rsplit('/').next().unwrap_or(text).to_string())
        .replace(['[', ']'], "");
    let mut url = markdown_url_for(new_target, new_src);
    if let Some(h) = &l.heading {
        url.push('#');
        url.push_str(&encode_url_text(h));
    } else if let Some(b) = &l.block {
        url.push_str("#%5E");
        url.push_str(&encode_url_text(b));
    }
    format!("{}[{label}]({url})", if l.embed { "!" } else { "" })
}
