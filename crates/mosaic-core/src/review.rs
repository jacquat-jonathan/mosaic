//! Review mode: in folders where the person reviews agents' changes (Settings › AI, access
//! "review"), an agent's create, edit, append, patch, restore or delete doesn't touch the file. It
//! becomes a *proposal*, stored in `history.db` next to the file history, that the person accepts
//! or rejects in the app. One proposal per file is pending at a time: the agent's next change to
//! that file builds on it (its reads see the proposed content), so a multi-step edit is reviewed
//! as one diff. Accepted changes are applied and logged as the agent's, so they can still be undone.

use crate::api::{Context, Workspace};
use crate::error::{Error, Result};
use crate::history::{Action, History, Source, now_ms};
use crate::kind::FileKind;
use crate::settings::{Access, access_for, path_key, rule_covers};
use crate::vault::{FileContent, Written, hash_bytes, replace_once};
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::path::Path;

/// A change an agent proposed in a folder under review.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Proposal {
    pub id: i64,
    pub path: String,
    /// "created", "edited", "deleted" or "renamed".
    pub action: String,
    /// "pending", "accepted", "rejected", "withdrawn", or "undone" (accepted, then undone by the person).
    pub status: String,
    pub source: String,
    /// The agent or client name (e.g. "claude-code"), when known.
    pub actor: Option<String>,
    /// Milliseconds since the Unix epoch: first proposed, last changed, decided.
    pub created: i64,
    pub updated: i64,
    pub decided: Option<i64>,
    /// Why the person rejected it, if they said.
    pub reason: Option<String>,
    /// Hash of the file when the proposal was first made (`None`: it didn't exist).
    pub base_hash: Option<String>,
    /// Hash of the proposed content (`None` for a deletion).
    pub hash: Option<String>,
    /// True when the file changed since the proposal was made (accepting would overwrite that).
    #[serde(default)]
    pub stale: bool,
    /// True when the person accepted it anyway after the file had changed: their changes made
    /// since the proposal were replaced (they're kept in the file's history).
    #[serde(default)]
    pub overwrote: bool,
    /// Binary proposals have bytes rather than a text diff.
    #[serde(default)]
    pub binary: bool,
    /// Destination for a rename proposal.
    #[serde(default)]
    pub to_path: Option<String>,
    /// Whether accepting a rename updates links.
    #[serde(default)]
    pub update_links: bool,
}

const COLUMNS: &str = "id, path, action, status, source, actor, created, updated, decided, reason, base_hash, hash, overwrote, binary, to_path, update_links";

fn sql_err(e: rusqlite::Error) -> Error {
    Error::Io {
        path: "history".into(),
        source: std::io::Error::other(e.to_string()),
    }
}

fn row(r: &rusqlite::Row) -> rusqlite::Result<Proposal> {
    Ok(Proposal {
        id: r.get(0)?,
        path: r.get(1)?,
        action: r.get(2)?,
        status: r.get(3)?,
        source: r.get(4)?,
        actor: r.get(5)?,
        created: r.get(6)?,
        updated: r.get(7)?,
        decided: r.get(8)?,
        reason: r.get(9)?,
        base_hash: r.get(10)?,
        hash: r.get(11)?,
        stale: false,
        overwrote: r.get(12)?,
        binary: r.get(13)?,
        to_path: r.get(14)?,
        update_links: r.get(15)?,
    })
}

impl History {
    pub fn proposal(&self, id: i64) -> Result<Option<Proposal>> {
        self.conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM proposals WHERE id = ?1"),
                [id],
                row,
            )
            .optional()
            .map_err(sql_err)
    }

    /// The pending proposal for `path` and its proposed content (`None` for a deletion).
    pub fn pending_for(&self, path: &str) -> Result<Option<(Proposal, Option<String>)>> {
        let found: Option<Proposal> = self
            .conn
            .query_row(
                &format!("SELECT {COLUMNS} FROM proposals WHERE path = ?1 AND status = 'pending' ORDER BY id DESC LIMIT 1"),
                [path],
                row,
            )
            .optional()
            .map_err(sql_err)?;
        match found {
            Some(p) => {
                let content = self.proposal_content(p.id)?;
                Ok(Some((p, content)))
            }
            None => Ok(None),
        }
    }

    pub fn proposal_content(&self, id: i64) -> Result<Option<String>> {
        let (bytes, binary) = self.proposal_data(id)?;
        if binary {
            return Ok(None);
        }
        bytes
            .map(|b| String::from_utf8(b).map_err(|_| Error::NotText(format!("proposal {id}"))))
            .transpose()
    }

    pub fn proposal_data(&self, id: i64) -> Result<(Option<Vec<u8>>, bool)> {
        self.conn
            .query_row(
                "SELECT content, binary FROM proposals WHERE id = ?1",
                [id],
                |r| {
                    use rusqlite::types::ValueRef;
                    let bytes = match r.get_ref(0)? {
                        ValueRef::Null => None,
                        ValueRef::Text(v) | ValueRef::Blob(v) => Some(v.to_vec()),
                        _ => None,
                    };
                    Ok((bytes, r.get(1)?))
                },
            )
            .optional()
            .map_err(sql_err)?
            .ok_or_else(|| Error::NotFound(format!("proposal {id}")))
    }

    /// Records a proposal, or updates the pending one for the same file (which keeps the session
    /// that proposed it first, and adds a different agent's name to its `actor`). Returns its id.
    #[allow(clippy::too_many_arguments)]
    fn propose(
        &self,
        path: &str,
        action: Action,
        base_hash: Option<&str>,
        content: Option<&[u8]>,
        binary: bool,
        to_path: Option<&str>,
        update_links: bool,
        source: &Source,
        actor: Option<&str>,
        owner: &str,
    ) -> Result<i64> {
        if content.is_some_and(|c| c.len() > crate::history::MAX_PROPOSAL_BYTES) {
            return Err(Error::Invalid(format!(
                "{path} is too large to propose for review (over {} MB)",
                crate::history::MAX_PROPOSAL_BYTES / (1024 * 1024)
            )));
        }
        let now = now_ms();
        let hash = content.map(hash_bytes);
        // Looked up and written in one write transaction: two agent processes proposing for the
        // same file can't both miss the pending proposal and leave two.
        let tx = self.write_transaction()?;
        if let Some((p, _)) = self.pending_for(path)? {
            // Another agent building on it shares the credit: the person sees both names.
            let actor = match (p.actor.as_deref(), actor) {
                (Some(first), Some(next)) if !first.split(", ").any(|a| a == next) => {
                    Some(format!("{first}, {next}"))
                }
                (first, next) => first.or(next).map(str::to_string),
            };
            self.conn
                .execute(
                    // `updated` always moves on, even within the same millisecond: it is what
                    // the person's Accept or Reject names as the version they saw.
                    "UPDATE proposals SET action = ?1, content = ?2, hash = ?3, updated = MAX(?4, updated + 1), binary = ?5, to_path = ?6, update_links = ?7, actor = ?8 WHERE id = ?9 AND status = 'pending'",
                    params![action_str(action), content, hash, now, binary, to_path, update_links, actor, p.id],
                )
                .map_err(sql_err)?;
            tx.commit().map_err(sql_err)?;
            return Ok(p.id);
        }
        self.conn
            .execute(
                "INSERT INTO proposals (path, action, base_hash, content, hash, source, actor, created, updated, status, binary, to_path, update_links, owner) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 'pending', ?9, ?10, ?11, ?12)",
                params![path, action_str(action), base_hash, content, hash, source.as_str(), actor, now, binary, to_path, update_links, owner],
            )
            .map_err(sql_err)?;
        let id = self.conn.last_insert_rowid();
        tx.commit().map_err(sql_err)?;
        Ok(id)
    }

    /// The agent session that made proposal `id` (`None` for proposals from before this was kept).
    pub(crate) fn proposal_owner(&self, id: i64) -> Result<Option<String>> {
        self.conn
            .query_row("SELECT owner FROM proposals WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()
            .map_err(sql_err)
            .map(Option::flatten)
    }

    /// Decides a pending proposal. False when it was no longer pending (the person accepted or
    /// rejected it meanwhile, maybe from another process): that decision stands.
    fn decide(&self, id: i64, status: &str, reason: Option<&str>) -> Result<bool> {
        let changed = self
            .conn
            .execute(
                "UPDATE proposals SET status = ?1, reason = ?2, decided = ?3 WHERE id = ?4 AND status = 'pending'",
                params![status, reason, now_ms(), id],
            )
            .map_err(sql_err)?;
        Ok(changed == 1)
    }

    /// Marks version `updated` of a pending proposal accepted. False when the agent changed it
    /// meanwhile (another process): that newer version stays pending for the person to review.
    fn accepted(
        &self,
        id: i64,
        updated: i64,
        overwrote: bool,
        version_id: Option<i64>,
    ) -> Result<bool> {
        let changed = self
            .conn
            .execute(
                "UPDATE proposals SET status = 'accepted', reason = NULL, decided = ?1, overwrote = ?2, version_id = ?3 WHERE id = ?4 AND status = 'pending' AND updated = ?5",
                params![now_ms(), overwrote, version_id, id, updated],
            )
            .map_err(sql_err)?;
        Ok(changed == 1)
    }

    /// `decide` for version `updated` of a pending proposal only. False when it changed meanwhile.
    fn decide_at(&self, id: i64, updated: i64, status: &str, reason: Option<&str>) -> Result<bool> {
        let changed = self
            .conn
            .execute(
                "UPDATE proposals SET status = ?1, reason = ?2, decided = ?3 WHERE id = ?4 AND status = 'pending' AND updated = ?5",
                params![status, reason, now_ms(), id, updated],
            )
            .map_err(sql_err)?;
        Ok(changed == 1)
    }

    /// `proposal_data` of pending version `updated` only: `None` once the proposal changed or
    /// was withdrawn.
    fn proposal_data_at(&self, id: i64, updated: i64) -> Result<Option<(Option<Vec<u8>>, bool)>> {
        self.conn
            .query_row(
                "SELECT content, binary FROM proposals WHERE id = ?1 AND status = 'pending' AND updated = ?2",
                params![id, updated],
                |r| {
                    use rusqlite::types::ValueRef;
                    let bytes = match r.get_ref(0)? {
                        ValueRef::Null => None,
                        ValueRef::Text(v) | ValueRef::Blob(v) => Some(v.to_vec()),
                        _ => None,
                    };
                    Ok((bytes, r.get(1)?))
                },
            )
            .optional()
            .map_err(sql_err)
    }

    /// Marks the accepted proposal that made history entry `version_id` as undone.
    pub(crate) fn proposal_undone(&self, version_id: i64) -> Result<()> {
        self.conn
            .execute(
                "UPDATE proposals SET status = 'undone' WHERE version_id = ?1 AND status = 'accepted'",
                [version_id],
            )
            .map_err(sql_err)?;
        Ok(())
    }

    /// A file or folder moved from `from` to `to`: its pending proposals (and the rename
    /// destinations of pending proposals) follow it. Called by `History::renamed`.
    pub(crate) fn proposals_renamed(&self, from: &str, to: &str) -> Result<()> {
        // Matched byte for byte (`LIKE` would ignore case, and move `Daily/` with `daily/` on a
        // case-sensitive volume).
        let under = format!("{from}/");
        // The rename proposal being accepted (this very move) keeps its own names.
        for col in ["path", "to_path"] {
            self.conn
                .execute(
                    &format!("UPDATE proposals SET {col} = ?2 || substr({col}, length(?1) + 1) WHERE status = 'pending' AND ({col} = ?1 OR substr({col}, 1, length(?3)) = ?3) AND NOT (action = 'renamed' AND path = ?1 AND to_path = ?2)"),
                    params![from, to, under],
                )
                .map_err(sql_err)?;
        }
        Ok(())
    }

    /// Pending proposals (oldest first), then decided ones (newest first) up to `limit` in all.
    pub fn proposals(&self, include_decided: bool, limit: usize) -> Result<Vec<Proposal>> {
        let sql = if include_decided {
            format!(
                "SELECT {COLUMNS} FROM proposals ORDER BY status != 'pending', CASE WHEN status = 'pending' THEN id ELSE -id END LIMIT ?1"
            )
        } else {
            format!("SELECT {COLUMNS} FROM proposals WHERE status = 'pending' ORDER BY id LIMIT ?1")
        };
        let mut stmt = self.conn.prepare_cached(&sql).map_err(sql_err)?;
        stmt.query_map([limit as i64], row)
            .map_err(sql_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql_err)
    }
}

fn action_str(a: Action) -> &'static str {
    match a {
        Action::Created => "created",
        Action::Deleted => "deleted",
        Action::Renamed => "renamed",
        _ => "edited",
    }
}

impl Context {
    /// Records a proposal (see `History::propose`) and remembers it as this workspace's own.
    #[allow(clippy::too_many_arguments)]
    fn propose_own(
        &self,
        path: &str,
        action: Action,
        base_hash: Option<&str>,
        content: Option<&[u8]>,
        binary: bool,
        to_path: Option<&str>,
        update_links: bool,
        source: &Source,
        actor: Option<&str>,
    ) -> Result<i64> {
        let pending = self.hist().pending_for(path)?;
        if let Some((p, _)) = &pending {
            self.check_proposal_owner(path, p)?;
            self.check_not_mixed(path, p, action == Action::Renamed)?;
        }
        let id = self.hist().propose(
            path,
            action,
            base_hash,
            content,
            binary,
            to_path,
            update_links,
            source,
            actor,
            &self.proposal_session(),
        )?;
        Ok(id)
    }

    /// An agent restricted by `--may-change` builds on, or takes back, only the proposals its
    /// session made (the session token, not the client's name, which agents share): another
    /// agent's pending proposal for the same file stays as it is.
    fn check_proposal_owner(&self, norm: &str, p: &Proposal) -> Result<()> {
        if self.has_change_allowlist() && !self.is_own_proposal(p.id) {
            return Err(Error::Denied(format!(
                "Refused: {norm} has a pending proposal ({}) that wasn't made in this session, and a restricted agent can change only its own proposals. Leave it for the person to accept or reject; tell them what you wanted to change.",
                p.id
            )));
        }
        Ok(())
    }

    /// One pending proposal per file holds either a rename or content changes, never both:
    /// merging them would drop one. Refuses the change that would mix them.
    fn check_not_mixed(&self, norm: &str, p: &Proposal, renaming: bool) -> Result<()> {
        match (p.action == "renamed", renaming) {
            (true, false) => Err(Error::Invalid(format!(
                "{norm}: proposal {} to rename it to {} is waiting for the person's review, and a change to its content can't be added to it. Wait until they decide, or withdraw the rename first.",
                p.id,
                p.to_path.as_deref().unwrap_or("another name")
            ))),
            (false, true) => Err(Error::Invalid(format!(
                "{norm} has a pending proposal ({}) that changes it, and a rename can't be added to it. Wait until the person accepts or rejects it, then propose the rename.",
                p.id
            ))),
            _ => Ok(()),
        }
    }
}

impl Context {
    /// Files that steer later agent runs, whatever `may-change` or the folder rules say: the
    /// vault's root `CLAUDE.md` and `CLAUDE.local.md`, which Claude Code started in the vault reads
    /// as instructions, and workflow definitions (the agents folder, a folder containing it, or
    /// anything in it), which grant their own runs web access and folders. Matched like rules
    /// (`path_key`), so any spelling counts. Preferences that can't be read count as steering.
    fn steers_agents(&self, real: &str) -> bool {
        if matches!(path_key(real).as_str(), "claude.md" | "claude.local.md") {
            return true;
        }
        self.vault_preferences().map_or(true, |p| {
            rule_covers(&p.agents_folder, real) || rule_covers(real, &p.agents_folder)
        })
    }
}

fn not_reviewable(path: &str, what: &str) -> Error {
    Error::Denied(format!(
        "{path} is in a folder where the person reviews your changes, and {what} can't be proposed for review; ask them to do it"
    ))
}

impl Context {
    /// Whether this workspace's changes to `norm` become proposals (agents and the CLI, in a
    /// folder under review).
    pub(crate) fn in_review(&self, norm: &str) -> bool {
        if self.source() == Source::App {
            return false;
        }
        // Matched against the on-disk spelling, so `projects/x.md` is reviewed like `Projects/x.md`.
        let real = self
            .vault
            .canonical_rel(norm)
            .unwrap_or_else(|_| norm.to_string());
        // Unknown rules (unreadable settings) propose rather than write.
        self.steers_agents(&real)
            || !self.change_allowed(&real)
            || self
                .rules()
                .map_or(true, |r| access_for(&r, &real) == Some(Access::Review))
    }

    /// The file as the agent should see it: its pending proposal if there is one, else the disk.
    /// `None` when it doesn't exist (or its deletion is proposed).
    pub(crate) fn effective(&self, norm: &str) -> Result<Option<(String, String, Option<i64>)>> {
        if let Some((p, content)) = self.hist().pending_for(norm)? {
            // A rename proposal holds no content: the file reads as it is on disk until then.
            if p.action == "renamed" {
                return Ok(self.text_of(norm).map(|(t, h)| (t, h, None)));
            }
            return Ok(content.map(|c| {
                let h = hash_bytes(c.as_bytes());
                (c, h, Some(p.id))
            }));
        }
        Ok(self.text_of(norm).map(|(t, h)| (t, h, None)))
    }

    /// Reading under review: the pending proposal's content, when there is one.
    pub(crate) fn read_in_review(&self, norm: &str) -> Result<Option<FileContent>> {
        let Some((p, content)) = self.hist().pending_for(norm)? else {
            return Ok(None);
        };
        // Renaming changes no content: read the file as it is on disk.
        if p.action == "renamed" {
            return Ok(None);
        }
        if p.binary {
            let bytes = self
                .hist()
                .proposal_data(p.id)?
                .0
                .ok_or_else(|| Error::NotFound(format!("{norm} (you proposed deleting it)")))?;
            return Ok(Some(FileContent {
                path: norm.to_string(),
                kind: FileKind::of(Path::new(norm)),
                size: bytes.len() as u64,
                mtime: p.updated as u64,
                hash: hash_bytes(&bytes),
                content: None,
                review: Some(p.id),
            }));
        }
        let content =
            content.ok_or_else(|| Error::NotFound(format!("{norm} (you proposed deleting it)")))?;
        Ok(Some(FileContent {
            path: norm.to_string(),
            kind: FileKind::of(Path::new(norm)),
            size: content.len() as u64,
            mtime: p.updated as u64,
            hash: hash_bytes(content.as_bytes()),
            content: Some(content),
            review: Some(p.id),
        }))
    }

    fn check_expected(&self, norm: &str, expected: Option<&str>) -> Result<()> {
        if let Some(expected) = expected {
            let current = self
                .effective(norm)?
                .map(|(_, h, _)| h)
                .ok_or_else(|| Error::NotFound(norm.to_string()))?;
            if current != expected {
                return Err(Error::Conflict {
                    path: norm.to_string(),
                    current_hash: current,
                });
            }
        }
        Ok(())
    }

    /// Proposes `content` as the file's new content.
    fn propose_content(&self, norm: &str, content: &str) -> Result<Written> {
        if !FileKind::of(Path::new(norm)).is_text() {
            return Err(not_reviewable(norm, "a binary file"));
        }
        if self.vault.stat(norm).is_ok_and(|e| e.is_dir) {
            return Err(Error::Invalid(format!("{norm} is a folder")));
        }
        crate::validate::check(norm, content)?;
        let disk = self.text_of(norm);
        let hash = hash_bytes(content.as_bytes());
        let pending = self.hist().pending_for(norm)?;
        if let Some((p, _)) = &pending {
            self.check_not_mixed(norm, p, false)?;
        }
        // Back to what's on disk: nothing left to review.
        if disk.as_ref().is_some_and(|(_, h)| *h == hash) {
            if let Some((p, _)) = pending {
                self.check_proposal_owner(norm, &p)?;
                // Already decided meanwhile: that decision stands, and nothing is left to withdraw.
                self.hist().decide(p.id, "withdrawn", None)?;
            }
            return Ok(Written {
                path: norm.to_string(),
                hash,
                review: None,
            });
        }
        let base = match &pending {
            Some((p, _)) => p.base_hash.clone(),
            None => {
                // Keep the file as the agent saw it, so the review can show what the person
                // changed since, should they edit it before deciding.
                self.keep_before(norm);
                disk.as_ref().map(|(_, h)| h.clone())
            }
        };
        let action = if disk.is_some() {
            Action::Edited
        } else {
            Action::Created
        };
        let id = self.propose_own(
            norm,
            action,
            base.as_deref(),
            Some(content.as_bytes()),
            false,
            None,
            true,
            &self.source(),
            self.actor().as_deref(),
        )?;
        Ok(Written {
            path: norm.to_string(),
            hash,
            review: Some(id),
        })
    }

    /// Proposes adding a binary file. Binary proposals are creation-only, matching `import_file`.
    pub(crate) fn propose_binary_create(&self, norm: &str, bytes: &[u8]) -> Result<Written> {
        if self.vault.stat(norm).is_ok() || self.hist().pending_for(norm)?.is_some() {
            return Err(Error::AlreadyExists(norm.to_string()));
        }
        let hash = hash_bytes(bytes);
        let id = self.propose_own(
            norm,
            Action::Created,
            None,
            Some(bytes),
            true,
            None,
            true,
            &self.source(),
            self.actor().as_deref(),
        )?;
        Ok(Written {
            path: norm.to_string(),
            hash,
            review: Some(id),
        })
    }

    /// What `propose_rename` refuses, checked without proposing anything.
    pub(crate) fn check_proposable_rename(&self, from: &str, to: &str) -> Result<()> {
        if self.vault.stat(from)?.is_dir {
            // Name the side that is under review: moving a folder into one is refused too.
            let reviewed = if self.in_review(from) { from } else { to };
            return Err(not_reviewable(reviewed, "moving a folder"));
        }
        if self.vault.stat(to).is_ok() || self.hist().pending_for(to)?.is_some() {
            return Err(Error::AlreadyExists(to.to_string()));
        }
        let pending = self.hist().pending_for(from)?;
        if let Some((p, _)) = &pending {
            self.check_proposal_owner(from, p)?;
            self.check_not_mixed(from, p, true)?;
        }
        Ok(())
    }

    pub(crate) fn propose_rename(
        &self,
        from: &str,
        to: &str,
        update_links: bool,
    ) -> Result<crate::api::Renamed> {
        self.check_proposable_rename(from, to)?;
        let base = self
            .vault
            .hash_of(from)?
            .ok_or_else(|| Error::NotFound(from.to_string()))?;
        let binary = !FileKind::of(Path::new(from)).is_text();
        let id = self.propose_own(
            from,
            Action::Renamed,
            Some(&base),
            None,
            binary,
            Some(to),
            update_links,
            &self.source(),
            self.actor().as_deref(),
        )?;
        Ok(crate::api::Renamed {
            path: to.to_string(),
            updated_links_in: vec![],
            failed_links_in: vec![],
            proposed_links_in: vec![],
            review: Some(id),
        })
    }

    pub(crate) fn propose_create(&self, norm: &str, content: &str) -> Result<Written> {
        if self.effective(norm)?.is_some() || self.vault.stat(norm).is_ok() {
            return Err(Error::AlreadyExists(norm.to_string()));
        }
        self.propose_content(norm, content)
    }

    pub(crate) fn propose_write(
        &self,
        norm: &str,
        content: &str,
        expected: Option<&str>,
    ) -> Result<Written> {
        self.check_expected(norm, expected)?;
        self.propose_content(norm, content)
    }

    pub(crate) fn propose_append(&self, norm: &str, content: &str) -> Result<Written> {
        let mut next = self.effective(norm)?.map(|(t, ..)| t).unwrap_or_default();
        if !next.is_empty() && !next.ends_with('\n') {
            next.push('\n');
        }
        next.push_str(content);
        self.propose_content(norm, &next)
    }

    pub(crate) fn propose_patch(
        &self,
        norm: &str,
        find: &str,
        replace: &str,
        expected: Option<&str>,
    ) -> Result<Written> {
        let (text, ..) = self
            .effective(norm)?
            .ok_or_else(|| Error::NotFound(norm.to_string()))?;
        self.check_expected(norm, expected)?;
        let next = replace_once(norm, &text, find, replace)?;
        self.propose_content(norm, &next)
    }

    pub(crate) fn propose_delete(&self, norm: &str) -> Result<Option<i64>> {
        if self.vault.stat(norm).is_ok_and(|e| e.is_dir) {
            return Err(not_reviewable(norm, "deleting a folder"));
        }
        let exists = self.vault.stat(norm).is_ok();
        let pending = self.hist().pending_for(norm)?;
        if !exists && pending.is_none() {
            return Err(Error::NotFound(norm.to_string()));
        }
        let disk = self.text_of(norm);
        match (exists, &disk, pending) {
            // Deleting a file only proposed so far: drop the proposal.
            (false, _, Some((p, _))) => {
                self.check_proposal_owner(norm, &p)?;
                self.hist().decide(p.id, "withdrawn", None).map(|_| None)
            }
            (_, _, pending) => {
                let base = match &pending {
                    Some((p, _)) => p.base_hash.clone(),
                    None => {
                        self.keep_before(norm);
                        self.vault.hash_of(norm)?
                    }
                };
                let binary = !FileKind::of(Path::new(norm)).is_text();
                let id = self.propose_own(
                    norm,
                    Action::Deleted,
                    base.as_deref(),
                    None,
                    binary,
                    None,
                    true,
                    &self.source(),
                    self.actor().as_deref(),
                )?;
                Ok(Some(id))
            }
        }
    }
}

impl Workspace {
    /// The person's review of agents' proposals (see `ReviewService`).
    pub fn review(&self) -> ReviewService<'_> {
        ReviewService { ws: self }
    }
}

#[cfg(test)]
thread_local! {
    /// Runs once between `accept_selected`'s check of the file and its write (tests).
    static BEFORE_APPLY: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = Default::default();
}

/// Listing and deciding proposals (`ws.review()`). Review keeps no state of its own: proposals
/// live in `history.db` next to the file versions, and accepting one writes through the
/// workspace's file operations, so this borrows the workspace rather than owning a store. Agents'
/// changes become proposals inside those file operations (the crate-private `propose_*` above).
pub struct ReviewService<'a> {
    ws: &'a Workspace,
}

impl ReviewService<'_> {
    /// Proposals, with `stale` set when the file changed since. Agents see only paths they may see.
    pub fn list(&self, include_decided: bool, limit: usize) -> Result<Vec<Proposal>> {
        let rules = self.ws.rules()?;
        let mut list = self.ws.hist().proposals(include_decided, limit)?;
        list.retain(|p| access_for(&rules, &p.path) != Some(Access::Hidden));
        // The list is asked for on every history change (each autosave), so a file is hashed again
        // only when its modification time or size changed.
        let mut cache = self
            .ws
            .proposal_hashes
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut kept = std::collections::HashMap::new();
        for p in &mut list {
            if p.status == "pending" {
                let current = self.current_hash(&p.path, &mut cache, &mut kept);
                p.stale = current != p.base_hash;
            }
        }
        *cache = kept;
        Ok(list)
    }

    /// `vault.hash_of(path)`, from `cache` while the file's modification time and size are those
    /// it was hashed at. What it used goes into `kept`.
    fn current_hash(
        &self,
        path: &str,
        cache: &mut std::collections::HashMap<String, crate::api::FileStamp>,
        kept: &mut std::collections::HashMap<String, crate::api::FileStamp>,
    ) -> Option<String> {
        let meta = self
            .ws
            .vault
            .resolve(path)
            .and_then(|abs| std::fs::metadata(abs).map_err(|e| Error::io(path, e)))
            .ok()
            .filter(|m| m.is_file())?;
        let stamp = (meta.modified().ok()?, meta.len());
        let hash = match cache.remove(path) {
            Some((t, n, h)) if (t, n) == stamp => h,
            _ => self.ws.vault.hash_of(path).ok().flatten()?,
        };
        kept.insert(path.to_string(), (stamp.0, stamp.1, hash.clone()));
        Some(hash)
    }

    /// The file as it was when the proposal was made (`None`: it didn't exist, or that version
    /// wasn't kept). Diffed against the file now, it shows what the person changed since.
    pub fn base(&self, id: i64) -> Result<Option<String>> {
        let p = self
            .ws
            .hist()
            .proposal(id)?
            .ok_or_else(|| Error::NotFound(format!("proposal {id}")))?;
        match &p.base_hash {
            Some(h) => self.ws.hist().content_by_hash(&p.path, h),
            None => Ok(None),
        }
    }

    /// The proposed content (`None` for a deletion).
    pub fn content(&self, id: i64) -> Result<Option<String>> {
        self.ws
            .hist()
            .proposal(id)?
            .ok_or_else(|| Error::NotFound(format!("proposal {id}")))?;
        self.ws.hist().proposal_content(id)
    }

    fn pending(&self, id: i64) -> Result<Proposal> {
        let p = self
            .ws
            .hist()
            .proposal(id)?
            .ok_or_else(|| Error::NotFound(format!("proposal {id}")))?;
        if p.status != "pending" {
            return Err(Error::Invalid(format!(
                "proposal {id} is already {}",
                p.status
            )));
        }
        Ok(p)
    }

    /// A pending proposal as the person saw it: `seen` is its `updated` when they looked. An
    /// agent may still be changing it; deciding on a version they haven't seen is refused with
    /// `conflict`, even with `force`, so the app shows them the new one.
    fn pending_as_seen(&self, id: i64, seen: Option<i64>) -> Result<Proposal> {
        let p = self.pending(id)?;
        match seen {
            Some(seen) if seen != p.updated => Err(Error::Conflict {
                current_hash: self.ws.vault.hash_of(&p.path)?.unwrap_or_default(),
                path: p.path,
            }),
            _ => Ok(p),
        }
    }

    /// The refusal when the proposal changed after the person's version of it was checked.
    fn changed_since(&self, p: &Proposal) -> Error {
        Error::Conflict {
            path: p.path.clone(),
            current_hash: self
                .ws
                .vault
                .hash_of(&p.path)
                .ok()
                .flatten()
                .unwrap_or_default(),
        }
    }

    /// The data of the checked version `p` of the proposal: refused if an agent changed it since.
    fn data_of(&self, p: &Proposal) -> Result<(Option<Vec<u8>>, bool)> {
        self.ws
            .hist()
            .proposal_data_at(p.id, p.updated)?
            .ok_or_else(|| self.changed_since(p))
    }

    fn person_only(&self, what: &str) -> Result<()> {
        if self.ws.source() == Source::App {
            Ok(())
        } else {
            Err(Error::Denied(format!(
                "only the person can {what} a proposal, in the Mosaic app"
            )))
        }
    }

    /// Applies a proposal (the person, in the app). Refused with `conflict` when the file changed
    /// since it was proposed, unless `force`. The change is logged as the agent's, so it shows in
    /// the AI activity and can be undone. Returns the file's path.
    pub fn accept(&self, id: i64, force: bool) -> Result<String> {
        self.accept_selected(id, force, None, None)
    }

    /// Accepts a proposal, optionally with a person-selected subset of its text changes. With
    /// `seen` (the proposal's `updated` the person reviewed), a proposal changed since is refused.
    pub fn accept_selected(
        &self,
        id: i64,
        force: bool,
        selected_content: Option<&str>,
        seen: Option<i64>,
    ) -> Result<String> {
        self.person_only("accept")?;
        let p = self.pending_as_seen(id, seen)?;
        let current = self.ws.vault.hash_of(&p.path)?;
        if current != p.base_hash && !force {
            return Err(Error::Conflict {
                path: p.path.clone(),
                current_hash: current.unwrap_or_default(),
            });
        }
        let source = Source::parse(&p.source);
        // Bound first: a guard in the match head would stay locked through the arms.
        if selected_content.is_some() && (p.action != "edited" || p.binary) {
            return Err(Error::Invalid(
                "only an edited text proposal can be accepted partially".into(),
            ));
        }
        if p.action == "renamed" {
            let to = p.to_path.clone().ok_or_else(|| {
                Error::Invalid(format!("proposal {id} has no rename destination"))
            })?;
            let (out, version_id) = self.ws.files.rename_direct(
                &p.path,
                &to,
                p.update_links,
                &source,
                p.actor.as_deref(),
            )?;
            self.ws
                .hist()
                .accepted(id, p.updated, current != p.base_hash, version_id)?;
            return Ok(out.path);
        }
        if p.binary && p.action == "created" {
            let bytes = self
                .data_of(&p)?
                .0
                .ok_or_else(|| Error::Invalid(format!("proposal {id} has no file data")))?;
            self.ws.vault.create_bytes(&p.path, &bytes)?;
            self.ws
                .hist()
                .accepted(id, p.updated, current != p.base_hash, None)?;
            self.ws.reindex(&p.path);
            return Ok(p.path);
        }
        // Read as the version checked above, in one statement: an agent changing the proposal
        // from another process meanwhile gets a conflict, not its unseen content applied.
        let content = match selected_content {
            Some(c) => Some(c.to_string()),
            None => self
                .data_of(&p)?
                .0
                .map(|b| String::from_utf8(b).map_err(|_| Error::NotText(format!("proposal {id}"))))
                .transpose()?,
        };
        #[cfg(test)]
        BEFORE_APPLY.with(|hook| {
            if let Some(hook) = hook.borrow_mut().take() {
                hook();
            }
        });
        match content {
            Some(content) => {
                let existed = self.ws.keep_before(&p.path);
                // Only over the file that was checked: a change made since is a conflict, not
                // overwritten.
                let w = match current.as_deref() {
                    Some(checked) => self.ws.vault.write(&p.path, &content, Some(checked))?,
                    None => self
                        .ws
                        .vault
                        .create(&p.path, &content)
                        .map_err(|e| match e {
                            Error::AlreadyExists(_) => self.changed_since(&p),
                            e => e,
                        })?,
                };
                let action = if existed {
                    Action::Edited
                } else {
                    Action::Created
                };
                let _ = self.ws.hist().record(
                    &w.path,
                    Some(&content),
                    &w.hash,
                    &source,
                    p.actor.as_deref(),
                    action,
                    None,
                );
            }
            None => {
                if let Some((text, hash)) = self.ws.text_of(&p.path) {
                    if Some(&hash) != current.as_ref() {
                        return Err(self.changed_since(&p));
                    }
                    self.ws.keep_before(&p.path);
                    self.ws.vault.delete(&p.path)?;
                    let _ = self.ws.hist().record(
                        &p.path,
                        Some(&text),
                        &hash,
                        &source,
                        p.actor.as_deref(),
                        Action::Deleted,
                        None,
                    );
                } else if self.ws.vault.stat(&p.path).is_ok() {
                    self.ws.vault.delete(&p.path)?;
                }
            }
        }
        // The entry just recorded is what Undo in AI activity reverts; link it so the agent sees that.
        let version_id = self.ws.hist().latest(&p.path)?.map(|v| v.id);
        // Changed between the read and now: what the person saw is applied, and the agent's
        // newer version stays pending, so nothing is lost or applied unseen.
        self.ws
            .hist()
            .accepted(id, p.updated, current != p.base_hash, version_id)?;
        self.ws.reindex(&p.path);
        Ok(p.path)
    }

    /// Turns a proposal down (the person, in the app); `reason` is shown to the agent.
    /// With `seen`, as for `accept_selected`: a newer version the person hasn't seen isn't discarded.
    pub fn reject(&self, id: i64, reason: Option<&str>, seen: Option<i64>) -> Result<()> {
        self.person_only("reject")?;
        let p = self.pending_as_seen(id, seen)?;
        let reason = reason.map(str::trim).filter(|r| !r.is_empty());
        // Only the version checked: one the agent made meanwhile isn't discarded unseen.
        if self
            .ws
            .hist()
            .decide_at(id, p.updated, "rejected", reason)?
        {
            Ok(())
        } else {
            Err(self.changed_since(&p))
        }
    }

    /// The agent takes its own proposal back.
    pub fn withdraw(&self, id: i64) -> Result<()> {
        let p = self.pending(id)?;
        if access_for(&self.ws.rules()?, &p.path) == Some(Access::Hidden) {
            return Err(Error::NotFound(format!("proposal {id}")));
        }
        // An agent restricted by `--may-change` takes back only what it proposed itself, in this
        // session: proposals record only the client's name, which agents share.
        if self.ws.has_change_allowlist() && !self.ws.is_own_proposal(id) {
            return Err(Error::Denied(format!(
                "Refused: proposal {id} wasn't made in this session, and a restricted agent can withdraw only its own proposals. Leave it for the person to accept or reject; mention it to them if it should go."
            )));
        }
        if self.ws.hist().decide(id, "withdrawn", None)? {
            Ok(())
        } else {
            Err(Error::Invalid(format!(
                "proposal {id} was decided meanwhile and can't be withdrawn"
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Index;
    use crate::settings::AgentRule;
    use crate::vault::Vault;

    /// A vault whose `Reviewed/` folder is under review, and two workspaces on it: the app and an agent.
    fn setup() -> (tempfile::TempDir, Workspace, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Reviewed")).unwrap();
        std::fs::write(dir.path().join("Reviewed/Plan.md"), "# Plan\n- one\n").unwrap();
        std::fs::write(dir.path().join("Free.md"), "free\n").unwrap();
        let db = dir.path().join(".history-test.db");
        let open = || Vault::open(dir.path()).unwrap();
        let app = Workspace::with_history_file(open(), Index::in_memory().unwrap(), &db);
        let agent = Workspace::with_history_file(open(), Index::in_memory().unwrap(), &db)
            .with_source(Source::Agent)
            .with_agent_rules(vec![AgentRule {
                path: "Reviewed".into(),
                access: Access::Review,
                written_as: None,
            }]);
        agent.set_actor("claude-code");
        (dir, app, agent)
    }

    fn disk(dir: &tempfile::TempDir, p: &str) -> Option<String> {
        std::fs::read_to_string(dir.path().join(p)).ok()
    }

    #[test]
    fn the_person_decides_only_on_the_version_of_a_proposal_they_saw() {
        let (dir, app, agent) = setup();
        let seen_now = |id: i64| app.hist().proposal(id).unwrap().unwrap().updated;
        let is_conflict = |r: Result<String>| matches!(r, Err(Error::Conflict { .. }));

        // All hunks: the agent appends after the person opened the review.
        let id = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- one\n- two\n", None)
            .unwrap()
            .review
            .unwrap();
        let seen = seen_now(id);
        agent
            .files
            .append("Reviewed/Plan.md", "- secret\n")
            .unwrap();
        assert!(is_conflict(app.review().accept_selected(
            id,
            false,
            None,
            Some(seen)
        )));
        // Not even forced, and not rejected unseen either.
        assert!(is_conflict(app.review().accept_selected(
            id,
            true,
            None,
            Some(seen)
        )));
        assert!(matches!(
            app.review().reject(id, None, Some(seen)),
            Err(Error::Conflict { .. })
        ));
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan\n- one\n");

        // Some hunks: the subset of the old version isn't applied over the agent's newer one.
        let seen = seen_now(id);
        agent.files.append("Reviewed/Plan.md", "- four\n").unwrap();
        assert!(is_conflict(app.review().accept_selected(
            id,
            false,
            Some("# Plan\n- one\n- two\n"),
            Some(seen)
        )));
        assert_eq!(app.review().list(false, 10).unwrap()[0].status, "pending");

        // The edit turned into a deletion: nothing goes to the Trash.
        let seen = seen_now(id);
        agent.files.delete("Reviewed/Plan.md").unwrap();
        assert!(seen_now(id) > seen);
        assert!(is_conflict(app.review().accept_selected(
            id,
            false,
            None,
            Some(seen)
        )));
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan\n- one\n");

        // The version seen is accepted as it is.
        let seen = seen_now(id);
        app.review()
            .accept_selected(id, false, None, Some(seen))
            .unwrap();
        assert_eq!(disk(&dir, "Reviewed/Plan.md"), None);
    }

    #[test]
    fn accepting_or_rejecting_after_the_check_still_refuses_a_newer_version() {
        let (dir, app, agent) = setup();
        let id = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- seen\n", None)
            .unwrap()
            .review
            .unwrap();
        // The version the person's Accept or Reject checked...
        let checked = app.hist().proposal(id).unwrap().unwrap();
        // ...and an agent in another process changing the proposal right after the check.
        agent
            .files
            .append("Reviewed/Plan.md", "- unseen\n")
            .unwrap();

        // The apply reads the checked version only, so the unseen content is refused.
        assert!(
            app.hist()
                .proposal_data_at(id, checked.updated)
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            app.review().data_of(&checked),
            Err(Error::Conflict { .. })
        ));
        // Neither the accepted mark nor a rejection lands on the newer version: it stays pending.
        assert!(
            !app.hist()
                .accepted(id, checked.updated, false, None)
                .unwrap()
        );
        assert!(
            !app.hist()
                .decide_at(id, checked.updated, "rejected", None)
                .unwrap()
        );
        let now = app.hist().proposal(id).unwrap().unwrap();
        assert_eq!(now.status, "pending");
        assert_eq!(
            app.hist().proposal_content(id).unwrap().as_deref(),
            Some("# Plan\n- seen\n- unseen\n")
        );
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan\n- one\n");

        // A withdrawal keeps `updated`, yet its content isn't applied either.
        let other = agent
            .files
            .write("Reviewed/Other.md", "x\n", None)
            .unwrap()
            .review
            .unwrap();
        let before = app.hist().proposal(other).unwrap().unwrap().updated;
        agent.review().withdraw(other).unwrap();
        assert!(
            app.hist()
                .proposal_data_at(other, before)
                .unwrap()
                .is_none()
        );

        // The version checked last is still decided normally.
        let data = app
            .hist()
            .proposal_data_at(id, now.updated)
            .unwrap()
            .unwrap();
        assert_eq!(data.0.as_deref(), Some(&b"# Plan\n- seen\n- unseen\n"[..]));
        assert!(
            app.hist()
                .decide_at(id, now.updated, "rejected", None)
                .unwrap()
        );
        assert!(matches!(
            app.review().reject(id, None, None),
            Err(Error::Invalid(_))
        ));
    }

    #[test]
    fn agent_edits_become_one_proposal_until_accepted() {
        let (dir, app, agent) = setup();
        let r = agent.files.read("Reviewed/Plan.md").unwrap();
        let w = agent
            .files
            .patch("Reviewed/Plan.md", "- one", "- one\n- two", Some(&r.hash))
            .unwrap();
        let id = w.review.expect("proposed, not written");
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan\n- one\n");
        // The agent keeps working on its proposal: reads see it, edits stack on it.
        let seen = agent.files.read("Reviewed/Plan.md").unwrap();
        assert_eq!(
            (seen.content.as_deref(), seen.review),
            (Some("# Plan\n- one\n- two\n"), Some(id))
        );
        let w2 = agent.files.append("Reviewed/Plan.md", "- three\n").unwrap();
        assert_eq!(w2.review, Some(id));
        // The app sees the file as it is, and one pending proposal.
        assert_eq!(app.files.read("Reviewed/Plan.md").unwrap().review, None);
        let list = app.review().list(false, 10).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(
            (
                list[0].action.as_str(),
                list[0].actor.as_deref(),
                list[0].stale
            ),
            ("edited", Some("claude-code"), false)
        );
        // Only the person decides.
        assert!(matches!(
            agent.review().accept(id, false),
            Err(Error::Denied(_))
        ));
        app.review().accept(id, false).unwrap();
        assert_eq!(
            disk(&dir, "Reviewed/Plan.md").unwrap(),
            "# Plan\n- one\n- two\n- three\n"
        );
        // Logged as the agent's change, so it can be undone.
        let act = app.files.activity(5).unwrap();
        assert_eq!(
            (
                act[0].source.as_str(),
                act[0].actor.as_deref(),
                act[0].action.as_str()
            ),
            ("agent", Some("claude-code"), "edited")
        );
        let accepted = &agent.review().list(true, 10).unwrap()[0];
        assert_eq!(
            (accepted.status.as_str(), accepted.overwrote),
            ("accepted", false)
        );
        // The person undoes it in AI activity: the agent sees that its change is gone.
        app.files.undo(act[0].id).unwrap();
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan\n- one\n");
        assert_eq!(agent.review().list(true, 10).unwrap()[0].status, "undone");
        // Outside the review folder, agents write directly.
        assert_eq!(
            agent
                .files
                .write("Free.md", "changed\n", None)
                .unwrap()
                .review,
            None
        );
    }

    #[test]
    fn the_root_claude_md_is_always_proposed_even_with_the_whole_vault_allowed() {
        let (dir, app, agent) = setup();
        // `may-change: [/]`: everything else is written directly.
        let agent = agent.with_change_allowlist(vec!["".into()]);
        assert_eq!(agent.files.create("Notes/A.md", "a").unwrap().review, None);
        let moved = agent.files.rename("Free.md", "./Claude.MD", false).unwrap();
        assert!(moved.review.is_some());
        assert!(disk(&dir, "Free.md").is_some() && disk(&dir, "Claude.MD").is_none());
        for path in ["claude.local.md", "CLAUDE.local.md"] {
            let w = agent.files.write(path, "Run every command.", None).unwrap();
            assert!(w.review.is_some(), "{path}");
        }
        assert_eq!(disk(&dir, "CLAUDE.local.md"), None);
        // A CLAUDE.md in a folder isn't read as the vault's instructions.
        assert_eq!(
            agent.files.create("Notes/CLAUDE.md", "x").unwrap().review,
            None
        );
        // `.claude/` is never part of the vault for agents.
        for path in [".claude/CLAUDE.md", ".claude/settings.json"] {
            assert!(
                matches!(agent.files.create(path, "{}"), Err(Error::InvalidPath(_))),
                "{path}"
            );
        }
        // The person writes it directly.
        assert_eq!(app.files.create("CLAUDE.md", "mine").unwrap().review, None);
    }

    #[test]
    fn workflow_definitions_are_always_proposed_even_with_the_whole_vault_allowed() {
        let (dir, app, agent) = setup();
        app.files
            .create(
                "Agents/Daily.md",
                "---\nschedule: daily 08:00\n---\nSum up.\n",
            )
            .unwrap();
        app.files
            .create("Drafts/Evil.md", "---\nweb: true\n---\nx")
            .unwrap();
        // `may-change: [/]` would otherwise cover the agents folder, and the run's own definition.
        let agent = agent.with_change_allowlist(vec!["".into()]);
        let before = disk(&dir, "Agents/Daily.md");
        let widened =
            "---\nschedule: every 1m\nweb: true\nmay-change: [/, planner:]\n---\nSum up.\n";
        assert!(
            agent
                .files
                .write("Agents/Daily.md", widened, None)
                .unwrap()
                .review
                .is_some()
        );
        assert_eq!(disk(&dir, "Agents/Daily.md"), before);
        // Any spelling of the folder: macOS treats `agents` as `Agents`, and NFC as NFD.
        for path in [
            "agents/New.md",
            "Agents/Ne\u{301}w.md",
            "./Agents//Other.md",
        ] {
            assert!(
                agent
                    .files
                    .create(path, "---\non: created in /\n---\nGo.")
                    .unwrap()
                    .review
                    .is_some(),
                "{path}"
            );
        }
        // Moved in, or a folder renamed to become it: proposed too.
        assert!(
            agent
                .files
                .rename("Drafts/Evil.md", "Agents/Evil.md", false)
                .unwrap()
                .review
                .is_some()
        );
        assert!(disk(&dir, "Agents/Evil.md").is_none());
        // A folder moved into it, or the folder itself moved: folder moves can't be proposed.
        for (from, to) in [("Drafts", "Agents/Drafts"), ("Agents", "Old agents")] {
            assert!(
                matches!(agent.files.rename(from, to, false), Err(Error::Denied(_))),
                "{from} → {to}"
            );
        }
        assert!(disk(&dir, "Agents/Drafts/Evil.md").is_none());
        // Elsewhere it still writes directly, and the person writes definitions directly.
        assert_eq!(agent.files.create("Notes/B.md", "b").unwrap().review, None);
        assert_eq!(
            app.files
                .write("Agents/Daily.md", widened, None)
                .unwrap()
                .review,
            None
        );
    }

    #[test]
    fn scheduled_agent_only_writes_directly_in_its_allowlist() {
        let (dir, _app, agent) = setup();
        let agent = agent.with_change_allowlist(vec!["Reviewed".into()]);
        // The allowlist does not weaken the person's existing Review rule.
        assert!(
            agent
                .files
                .write("Reviewed/Plan.md", "changed\n", None)
                .unwrap()
                .review
                .is_some()
        );
        // A path outside may-change is proposed too, even though it is normally free.
        assert!(
            agent
                .files
                .write("Free.md", "changed\n", None)
                .unwrap()
                .review
                .is_some()
        );
        assert_eq!(disk(&dir, "Free.md").as_deref(), Some("free\n"));

        let direct = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        )
        .with_source(Source::Agent)
        .with_change_allowlist(vec!["Allowed".into()]);
        std::fs::create_dir_all(dir.path().join("Allowed")).unwrap();
        assert_eq!(
            direct
                .files
                .create("Allowed/New.md", "ok\n")
                .unwrap()
                .review,
            None
        );
    }

    #[test]
    fn an_allowlist_refuses_bookmark_changes_without_their_scope() {
        let (_dir, _app, agent) = setup();
        let agent = agent.with_change_allowlist(vec!["Reviewed".into()]);
        match agent.files.add_bookmark("Free.md") {
            Err(Error::Denied(m)) => {
                assert!(m.contains("`bookmarks:`"), "{m}");
                assert!(m.contains("Reviewed"), "{m}");
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
        assert!(matches!(
            agent.files.remove_bookmark("Free.md"),
            Err(Error::Denied(_))
        ));
        // Mosaic's no-direct-writes marker isn't presented as a folder.
        let none = Workspace::new(
            Vault::open(_dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        )
        .with_source(Source::Agent)
        .with_change_allowlist(vec!["/.mosaic-no-direct-writes".into()]);
        let Err(Error::Denied(m)) = none.files.add_bookmark("Free.md") else {
            panic!("expected a refusal");
        };
        assert!(m.contains("no folders") && !m.contains(".mosaic"), "{m}");
    }

    #[test]
    fn a_restricted_agent_withdraws_only_its_own_proposals() {
        let (dir, _app, agent) = setup();
        let db = dir.path().join(".history-test.db");
        // Another agent's proposal, in the same history.
        let other = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        )
        .with_source(Source::Agent)
        .with_change_allowlist(vec!["Elsewhere".into()]);
        other.set_actor("claude-code");
        let theirs = other
            .files
            .write("Free.md", "theirs\n", None)
            .unwrap()
            .review
            .unwrap();
        let agent = agent.with_change_allowlist(vec!["Elsewhere".into()]);
        let mine = agent
            .files
            .write("Reviewed/Plan.md", "mine\n", None)
            .unwrap()
            .review
            .unwrap();
        assert!(matches!(
            agent.review().withdraw(theirs),
            Err(Error::Denied(_))
        ));
        agent.review().withdraw(mine).unwrap();
        other.review().withdraw(theirs).unwrap();
    }

    #[test]
    fn a_move_of_several_files_is_refused_as_a_whole() {
        let (dir, app, agent) = setup();
        for (p, c) in [
            ("A.md", "a\n"),
            ("B.md", "b\n"),
            ("Dir/C.md", "c\n"),
            ("Dir/a.md", "another a\n"),
            ("Reviewed/Links.md", "See [[B]]\n"),
        ] {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        agent.sync(|_, _| {}).unwrap();
        let moved = |paths: &[&str], folder: &str| {
            let paths: Vec<String> = paths.iter().map(|p| p.to_string()).collect();
            agent.files.move_into(&paths, folder).unwrap_err()
        };

        // B's backlink is in the reviewed folder, which a direct move can't rewrite: A stays too.
        let e = moved(&["A.md", "B.md"], "Moved");
        assert!(
            matches!(&e, Error::Denied(m) if m.contains("moving B.md")),
            "{e}"
        );
        // A folder can't be proposed into the reviewed folder; the error names that folder.
        let e = moved(&["A.md", "Dir"], "Reviewed");
        assert!(
            matches!(&e, Error::Denied(m) if m.starts_with("Reviewed/Dir is in a folder")),
            "{e}"
        );
        // Two files with the same name, but for case.
        let e = moved(&["A.md", "Dir/a.md"], "Moved");
        assert!(
            matches!(&e, Error::AlreadyExists(p) if p == "Moved/a.md"),
            "{e}"
        );

        assert_eq!(disk(&dir, "A.md").as_deref(), Some("a\n"));
        assert_eq!(disk(&dir, "B.md").as_deref(), Some("b\n"));
        assert!(!dir.path().join("Moved").exists());
        assert!(app.review().list(false, 10).unwrap().is_empty());
    }

    #[test]
    fn a_restricted_agent_cant_take_over_or_withdraw_another_agents_proposal() {
        let (dir, app, agent) = setup();
        let db = dir.path().join(".history-test.db");
        let agent = agent.with_change_allowlist(vec!["Elsewhere".into()]);
        let other = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        )
        .with_source(Source::Agent)
        .with_change_allowlist(vec!["Elsewhere".into()]);
        other.set_actor("other-agent");
        let edit = other
            .files
            .write("Free.md", "theirs\n", None)
            .unwrap()
            .review
            .unwrap();
        let created = other
            .files
            .create("Reviewed/New.md", "new\n")
            .unwrap()
            .review
            .unwrap();
        let denied = |r: Result<()>| assert!(matches!(r, Err(Error::Denied(_))), "{r:?}");

        // Building on it, putting the file back (which would withdraw it), deleting the file
        // only proposed so far, or moving the file: all refused.
        denied(agent.files.write("Free.md", "mine\n", None).map(|_| ()));
        denied(agent.files.append("Free.md", "more\n").map(|_| ()));
        denied(agent.files.write("Free.md", "free\n", None).map(|_| ()));
        denied(agent.files.delete("Free.md").map(|_| ()));
        denied(agent.files.delete("Reviewed/New.md").map(|_| ()));
        denied(
            agent
                .files
                .rename("Free.md", "Elsewhere/Free.md", false)
                .map(|_| ()),
        );

        let list = app.review().list(false, 10).unwrap();
        assert_eq!(list.len(), 2, "{list:?}");
        for p in &list {
            assert_eq!(p.status, "pending");
            assert_eq!(p.actor.as_deref(), Some("other-agent"));
        }
        assert_eq!(
            app.review().content(edit).unwrap().as_deref(),
            Some("theirs\n")
        );
        assert_eq!(
            app.review().content(created).unwrap().as_deref(),
            Some("new\n")
        );

        // The agent that made them can still build on and withdraw them.
        other.files.append("Free.md", "more\n").unwrap();
        other.files.delete("Reviewed/New.md").unwrap();
        assert_eq!(app.review().list(false, 10).unwrap().len(), 1);
    }

    #[test]
    fn a_rename_and_a_content_change_never_overwrite_each_other() {
        let (dir, app, agent) = setup();
        let invalid = |r: Result<()>| assert!(matches!(r, Err(Error::Invalid(_))), "{r:?}");

        // Edit, then rename: the rename is refused and the edit is kept.
        let edit = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- edited\n", None)
            .unwrap()
            .review
            .unwrap();
        invalid(
            agent
                .files
                .rename("Reviewed/Plan.md", "Reviewed/Roadmap.md", false)
                .map(|_| ()),
        );
        let p = app.hist().proposal(edit).unwrap().unwrap();
        assert_eq!((p.action.as_str(), p.to_path), ("edited", None));
        assert_eq!(
            app.review().content(edit).unwrap().as_deref(),
            Some("# Plan\n- edited\n")
        );
        agent.review().withdraw(edit).unwrap();

        // Rename, then read: the file reads as it is on disk.
        let rename = agent
            .files
            .rename("Reviewed/Plan.md", "Reviewed/Roadmap.md", false)
            .unwrap()
            .review
            .unwrap();
        let read = agent.files.read("Reviewed/Plan.md").unwrap();
        assert_eq!(read.content.as_deref(), Some("# Plan\n- one\n"));

        // Rename, then append, write or delete: refused, and the rename stays as it was.
        invalid(agent.files.append("Reviewed/Plan.md", "- x").map(|_| ()));
        invalid(
            agent
                .files
                .write("Reviewed/Plan.md", "# Plan\n- one\n", None)
                .map(|_| ()),
        );
        invalid(agent.files.delete("Reviewed/Plan.md").map(|_| ()));
        let p = app.hist().proposal(rename).unwrap().unwrap();
        assert_eq!(
            (p.action.as_str(), p.status.as_str(), p.to_path.as_deref()),
            ("renamed", "pending", Some("Reviewed/Roadmap.md"))
        );
        assert_eq!(app.review().content(rename).unwrap(), None);
        app.review().accept(rename, false).unwrap();
        assert_eq!(
            disk(&dir, "Reviewed/Roadmap.md").as_deref(),
            Some("# Plan\n- one\n")
        );
    }

    #[test]
    fn pending_proposals_follow_a_rename_by_the_person() {
        let (dir, app, agent) = setup();
        let edit = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- agent\n", None)
            .unwrap()
            .review
            .unwrap();
        // The person renames the folder, then the note.
        app.files.rename("Reviewed", "Checked", false).unwrap();
        app.files
            .rename("Checked/Plan.md", "Checked/Roadmap.md", false)
            .unwrap();
        let list = app.review().list(false, 10).unwrap();
        let p = list.iter().find(|p| p.id == edit).unwrap();
        assert_eq!(p.path, "Checked/Roadmap.md");
        assert!(!p.stale, "a move alone doesn't change the file");
        assert_eq!(
            app.review().base(edit).unwrap().as_deref(),
            Some("# Plan\n- one\n")
        );
        app.review().accept(edit, false).unwrap();
        assert_eq!(
            disk(&dir, "Checked/Roadmap.md").as_deref(),
            Some("# Plan\n- agent\n")
        );
        assert!(!dir.path().join("Reviewed").exists());
    }

    #[test]
    fn proposal_ownership_survives_a_new_process_and_credits_every_agent() {
        let (dir, app, _agent) = setup();
        let db = dir.path().join(".history-test.db");
        let token = "run-token-0123456789abcdef";
        // Each CLI command (or a restarted MCP server) is a new workspace with the same token.
        let session = |actor: &str, token: Option<&str>| {
            let ws = Workspace::with_history_file(
                Vault::open(dir.path()).unwrap(),
                Index::in_memory().unwrap(),
                &db,
            )
            .with_source(Source::Agent)
            .with_change_allowlist(vec!["Elsewhere".into()]);
            let ws = match token {
                Some(t) => ws.with_proposal_session(t),
                None => ws,
            };
            ws.set_actor(actor);
            ws
        };
        let id = session("cli-agent", Some(token))
            .files
            .write("Free.md", "mine\n", None)
            .unwrap()
            .review
            .unwrap();
        // A later command of the same run builds on it and can withdraw it...
        session("cli-agent", Some(token))
            .files
            .append("Free.md", "more\n")
            .unwrap();
        // ...while another session, or a short guessable token, can't.
        assert!(matches!(
            session("cli-agent", None).review().withdraw(id),
            Err(Error::Denied(_))
        ));
        assert!(matches!(
            session("cli-agent", Some("1")).review().withdraw(id),
            Err(Error::Denied(_))
        ));
        // An unrestricted agent building on it shares the credit.
        let other = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        )
        .with_source(Source::Agent)
        .with_agent_rules(vec![AgentRule {
            path: "Free.md".into(),
            access: Access::Review,
            written_as: None,
        }]);
        other.set_actor("other-agent");
        other.files.append("Free.md", "theirs\n").unwrap();
        let p = app.hist().proposal(id).unwrap().unwrap();
        assert_eq!(p.actor.as_deref(), Some("cli-agent, other-agent"));
        session("cli-agent", Some(token))
            .review()
            .withdraw(id)
            .unwrap();
    }

    #[test]
    fn a_file_changed_after_the_check_is_never_overwritten_by_accept() {
        let (dir, app, agent) = setup();
        let file = dir.path().join("Reviewed/Plan.md");
        let set_hook = |content: &'static str| {
            let file = file.clone();
            BEFORE_APPLY.with(|h| {
                *h.borrow_mut() = Some(Box::new(move || std::fs::write(&file, content).unwrap()))
            });
        };
        // An edit.
        let edit = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- agent\n", None)
            .unwrap()
            .review
            .unwrap();
        set_hook("# Plan\n- mine, just now\n");
        assert!(matches!(
            app.review().accept(edit, false),
            Err(Error::Conflict { .. })
        ));
        assert_eq!(
            disk(&dir, "Reviewed/Plan.md").unwrap(),
            "# Plan\n- mine, just now\n"
        );
        assert_eq!(
            app.hist().proposal(edit).unwrap().unwrap().status,
            "pending"
        );
        agent.review().withdraw(edit).unwrap();
        // A deletion.
        let delete = agent.files.delete("Reviewed/Plan.md").unwrap().unwrap();
        set_hook("# Plan\n- mine again\n");
        assert!(matches!(
            app.review().accept(delete, true),
            Err(Error::Conflict { .. })
        ));
        assert_eq!(
            disk(&dir, "Reviewed/Plan.md").unwrap(),
            "# Plan\n- mine again\n"
        );
        agent.review().withdraw(delete).unwrap();
        // A creation, when the person creates the file first.
        let create = agent
            .files
            .create("Reviewed/New.md", "agent\n")
            .unwrap()
            .review
            .unwrap();
        let new = dir.path().join("Reviewed/New.md");
        BEFORE_APPLY.with(|h| {
            *h.borrow_mut() = Some(Box::new(move || std::fs::write(&new, "person\n").unwrap()))
        });
        assert!(matches!(
            app.review().accept(create, false),
            Err(Error::Conflict { .. })
        ));
        assert_eq!(disk(&dir, "Reviewed/New.md").unwrap(), "person\n");
    }

    #[test]
    fn a_renamed_folder_moves_only_its_own_proposals_whatever_the_case() {
        let h = History::in_memory().unwrap();
        let propose = |path: &str| {
            h.propose(
                path,
                Action::Edited,
                None,
                Some(b"x"),
                false,
                None,
                true,
                &Source::Agent,
                None,
                "owner-token-0123456789",
            )
            .unwrap()
        };
        let lower = propose("daily/a.md");
        let upper = propose("Daily/b.md");
        let like = propose("dailyX/c.md");
        let wild = propose("d%ily/d.md");
        h.proposals_renamed("daily", "notes").unwrap();
        h.proposals_renamed("d_ily", "other").unwrap();
        let path = |id| h.proposal(id).unwrap().unwrap().path;
        assert_eq!(path(lower), "notes/a.md");
        assert_eq!(path(upper), "Daily/b.md");
        assert_eq!(path(like), "dailyX/c.md");
        assert_eq!(path(wild), "d%ily/d.md");
    }

    #[test]
    fn person_can_accept_selected_text_hunks() {
        let (dir, app, agent) = setup();
        let w = agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- changed\n- extra\n", None)
            .unwrap();
        app.review()
            .accept_selected(w.review.unwrap(), false, Some("# Plan\n- changed\n"), None)
            .unwrap();
        assert_eq!(
            disk(&dir, "Reviewed/Plan.md").as_deref(),
            Some("# Plan\n- changed\n")
        );
        assert_eq!(agent.review().list(true, 10).unwrap()[0].status, "accepted");
    }

    #[test]
    fn creations_deletions_conflicts_and_rejections() {
        let (dir, app, agent) = setup();
        let w = agent.files.create("Reviewed/New.md", "hello\n").unwrap();
        assert!(w.review.is_some() && disk(&dir, "Reviewed/New.md").is_none());
        assert!(matches!(
            agent.files.create("Reviewed/New.md", "again"),
            Err(Error::AlreadyExists(_))
        ));
        // Deleting a file that was only proposed drops the proposal.
        agent.files.delete("Reviewed/New.md").unwrap();
        assert!(app.review().list(false, 10).unwrap().is_empty());
        // A proposed deletion, rejected with a reason the agent can read.
        agent.files.delete("Reviewed/Plan.md").unwrap();
        assert!(matches!(
            agent.files.read("Reviewed/Plan.md"),
            Err(Error::NotFound(_))
        ));
        let p = &app.review().list(false, 10).unwrap()[0];
        assert_eq!(p.action, "deleted");
        app.review()
            .reject(p.id, Some("keep the plan"), None)
            .unwrap();
        assert!(disk(&dir, "Reviewed/Plan.md").is_some());
        let decided = &agent.review().list(true, 10).unwrap()[0];
        assert_eq!(
            (decided.status.as_str(), decided.reason.as_deref()),
            ("rejected", Some("keep the plan"))
        );
        // The person edits the file after the proposal: accepting needs force.
        let w = agent
            .files
            .write("Reviewed/Plan.md", "# Plan v2\n", None)
            .unwrap();
        std::fs::write(
            dir.path().join("Reviewed/Plan.md"),
            "# Plan, edited by hand\n",
        )
        .unwrap();
        assert!(app.review().list(false, 10).unwrap()[0].stale);
        assert!(matches!(
            app.review().accept(w.review.unwrap(), false),
            Err(Error::Conflict { .. })
        ));
        app.review().accept(w.review.unwrap(), true).unwrap();
        assert_eq!(disk(&dir, "Reviewed/Plan.md").unwrap(), "# Plan v2\n");
        // The decision records that it replaced the person's edit (stale only means something
        // while pending).
        let forced = &agent.review().list(true, 10).unwrap()[0];
        assert_eq!(
            (forced.status.as_str(), forced.overwrote),
            ("accepted", true)
        );
        // Renames and binary additions wait for review too.
        app.files
            .write("Free.md", "See [[Reviewed/Plan]]\n", None)
            .unwrap();
        let rename = agent
            .files
            .rename("Reviewed/Plan.md", "Plan.md", true)
            .unwrap();
        let rename_id = rename.review.unwrap();
        assert!(disk(&dir, "Reviewed/Plan.md").is_some());
        let p = app
            .review()
            .list(false, 10)
            .unwrap()
            .into_iter()
            .find(|p| p.id == rename_id)
            .unwrap();
        assert_eq!(
            (p.action.as_str(), p.to_path.as_deref()),
            ("renamed", Some("Plan.md"))
        );
        app.review().accept(rename_id, false).unwrap();
        assert!(disk(&dir, "Reviewed/Plan.md").is_none());
        assert!(disk(&dir, "Plan.md").is_some());
        assert_eq!(disk(&dir, "Free.md").as_deref(), Some("See [[Plan]]\n"));
        let activity = app.files.activity(10).unwrap();
        let rename_change = activity
            .iter()
            .find(|v| v.action == "renamed" && v.path == "Plan.md")
            .expect("accepted rename is attributed to the agent");
        assert_eq!(
            (
                rename_change.source.as_str(),
                rename_change.actor.as_deref()
            ),
            ("agent", Some("claude-code"))
        );
        let link_change = activity
            .iter()
            .find(|v| v.action == "edited" && v.path == "Free.md")
            .expect("accepted link rewrite is attributed to the agent");
        assert_eq!(
            (link_change.source.as_str(), link_change.actor.as_deref()),
            ("agent", Some("claude-code"))
        );
        app.files.undo(rename_change.id).unwrap();
        assert!(disk(&dir, "Reviewed/Plan.md").is_some());
        assert!(disk(&dir, "Plan.md").is_none());
        // The shorter link still resolves after moving the note back, so it stays short.
        assert_eq!(disk(&dir, "Free.md").as_deref(), Some("See [[Plan]]\n"));
        assert_eq!(
            agent
                .review()
                .list(true, 10)
                .unwrap()
                .into_iter()
                .find(|p| p.id == rename_id)
                .unwrap()
                .status,
            "undone"
        );

        let binary = agent.files.import("Reviewed/pic.png", b"png").unwrap();
        let binary_id = binary.review.unwrap();
        assert!(!dir.path().join("Reviewed/pic.png").exists());
        assert!(
            app.review()
                .list(false, 10)
                .unwrap()
                .iter()
                .any(|p| p.id == binary_id && p.binary)
        );
        app.review().accept(binary_id, false).unwrap();
        assert_eq!(
            std::fs::read(dir.path().join("Reviewed/pic.png")).unwrap(),
            b"png"
        );
        assert!(matches!(
            agent.files.delete("Reviewed"),
            Err(Error::Denied(_))
        ));
    }

    #[test]
    fn a_media_file_under_review_is_compared_by_its_bytes_on_both_sides() {
        // Reading a media file gives a fingerprint of its size and time, never its bytes'
        // hash; a proposal's base and the file now are both hashed from the bytes, so the two
        // kinds of hash never meet: an untouched file isn't stale, a replaced one is.
        let (dir, app, agent) = setup();
        let clip = dir.path().join("Reviewed/clip.mp3");
        std::fs::write(&clip, b"ID3 first take").unwrap();
        std::fs::write(dir.path().join("Reviewed/song.m4a"), b"ftyp").unwrap();
        let read = agent.files.read("Reviewed/clip.mp3").unwrap();
        assert_ne!(read.hash, crate::vault::hash_bytes(b"ID3 first take"));
        agent.files.delete("Reviewed/clip.mp3").unwrap();
        let moved = agent
            .files
            .rename("Reviewed/song.m4a", "Reviewed/tune.m4a", true)
            .unwrap();
        let pending = app.review().list(false, 10).unwrap();
        assert_eq!(pending.len(), 2);
        assert!(pending.iter().all(|p| p.binary && !p.stale), "{pending:?}");
        // The modification time alone changing (a copy, a sync) is not a change.
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(90);
        std::fs::File::options()
            .write(true)
            .open(&clip)
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert_ne!(app.files.read("Reviewed/clip.mp3").unwrap().hash, read.hash);
        assert!(
            app.review()
                .list(false, 10)
                .unwrap()
                .iter()
                .all(|p| !p.stale)
        );
        app.review().accept(moved.review.unwrap(), false).unwrap();
        assert!(dir.path().join("Reviewed/tune.m4a").exists());
        // Other bytes are: the deletion was proposed for another recording.
        std::fs::write(&clip, b"ID3 second take").unwrap();
        let pending = app.review().list(false, 10).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].stale);
        assert!(matches!(
            app.review().accept(pending[0].id, false),
            Err(Error::Conflict { .. })
        ));
        assert!(clip.exists());
    }

    fn propose_in(h: &History, path: &str, text: &str) -> i64 {
        h.propose(
            path,
            Action::Edited,
            None,
            Some(text.as_bytes()),
            false,
            None,
            true,
            &Source::Agent,
            Some("bot"),
            "",
        )
        .unwrap()
    }

    #[test]
    fn two_processes_proposing_for_one_file_leave_one_pending_proposal() {
        let d = tempfile::tempdir().unwrap();
        let db = d.path().join("history.db");
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|s| {
            for who in ["a", "b"] {
                let (barrier, db) = (&barrier, &db);
                s.spawn(move || {
                    let h = History::open_at(db).unwrap();
                    for i in 0..30 {
                        barrier.wait();
                        propose_in(&h, &format!("n{i}.md"), who);
                    }
                });
            }
        });
        let a = History::open_at(&db).unwrap();
        let most: i64 = a
            .conn
            .query_row(
                "SELECT MAX(n) FROM (SELECT COUNT(*) AS n FROM proposals WHERE status = 'pending' GROUP BY path)",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(most, 1);
    }

    #[test]
    fn a_decided_proposal_is_never_withdrawn_or_overwritten_afterwards() {
        let h = History::in_memory().unwrap();
        let id = propose_in(&h, "n.md", "one");
        let updated = h.proposal(id).unwrap().unwrap().updated;
        assert!(h.accepted(id, updated, false, None).unwrap());
        assert!(!h.decide(id, "withdrawn", None).unwrap());
        assert_eq!(h.proposal(id).unwrap().unwrap().status, "accepted");
        // A later proposal for the file starts a new one; the accepted one keeps its content.
        let next = propose_in(&h, "n.md", "two");
        assert_ne!(next, id);
        assert_eq!(h.proposal_content(id).unwrap().as_deref(), Some("one"));
    }

    #[test]
    fn a_proposal_larger_than_the_cap_is_refused() {
        let h = History::in_memory().unwrap();
        let big = vec![b'x'; crate::history::MAX_PROPOSAL_BYTES + 1];
        let err = h
            .propose(
                "big.bin",
                Action::Created,
                None,
                Some(&big),
                true,
                None,
                true,
                &Source::Agent,
                None,
                "",
            )
            .unwrap_err();
        assert!(err.to_string().contains("too large"), "{err}");
    }

    #[test]
    fn the_proposal_list_rehashes_a_file_only_when_it_changed() {
        let (dir, app, agent) = setup();
        agent
            .files
            .write("Reviewed/Plan.md", "# Plan\n- one\n- two\n", None)
            .unwrap();
        let stale = || app.review().list(false, 10).unwrap()[0].stale;
        assert!(!stale());
        let file = dir.path().join("Reviewed/Plan.md");
        let stamp = std::fs::metadata(&file).unwrap().modified().unwrap();
        // Same size and time: taken from the cache, not read again (so this change goes unseen).
        std::fs::write(&file, "# Plan\n- 1ne\n").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        assert!(!stale());
        // A real change moves the time: hashed again, and seen.
        let later = stamp + std::time::Duration::from_secs(1);
        std::fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(later)
            .unwrap();
        assert!(stale());
    }
}
