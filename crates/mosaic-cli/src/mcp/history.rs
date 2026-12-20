//! History tools: proposals, file versions, AI activity and undo. In a tool router merged into the
//! server's (like `planner.rs`).

use super::*;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ProposalsArgs {
    /// Maximum proposals (default 30): pending ones first, then recent decisions.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct IdArg {
    /// A proposal id from list_proposals.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct HistoryArgs {
    path: String,
    /// Maximum versions (default 20), newest first.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RestoreArgs {
    path: String,
    /// Version id from `file_history`.
    id: i64,
    /// Hash from `read_file`; the restore is refused if the file changed since.
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ChangeIdArg {
    /// Change id: `id` from list_ai_activity or file_history.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct OperationIdArg {
    /// `operation` from rename_tag, replace_in_files or delete_file, or `operation.id` of a
    /// change in list_ai_activity.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct VersionIdArg {
    /// Version id from file_history or list_ai_activity.
    id: i64,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ActivityArgs {
    /// Maximum changes (default 50), newest first.
    limit: Option<usize>,
    /// Only changes made at or after this: a local date like `2026-10-04` (from its start), or an
    /// RFC 3339 time like `2026-10-04T09:00:00+02:00`.
    since: Option<String>,
}

#[tool_router(router = history_router, vis = "pub(super)")]
impl MosaicMcp {
    #[tool(
        description = "Your changes waiting for the person's review (in folders where they review agents' changes), and their decisions on recent ones: status pending, accepted, rejected (with their reason), withdrawn, or undone (accepted, then undone by the person: the file no longer has your change). stale means the file changed since you proposed; overwrote means they accepted it anyway, replacing their own changes made since.",
        annotations(
            title = "List proposals",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_proposals(&self, Parameters(a): Parameters<ProposalsArgs>) -> ToolResult {
        self.ws()
            .review()
            .list(true, a.limit.unwrap_or(30))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Take back one of your pending proposals (the file stays as it is).",
        annotations(
            title = "Withdraw proposal",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn withdraw_proposal(&self, Parameters(a): Parameters<IdArg>) -> ToolResult {
        self.ws()
            .review()
            .withdraw(a.id)
            .map_err(err)
            .and_then(|_| ok(serde_json::json!({ "withdrawn": a.id })))
    }

    #[tool(
        description = "Versions of a file that Mosaic kept (newest first): who changed it (app, cli, agent, external), when and how. Use restore_version to go back to one.",
        annotations(
            title = "File history",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn file_history(&self, Parameters(a): Parameters<HistoryArgs>) -> ToolResult {
        self.ws()
            .files
            .history(&a.path, a.limit.unwrap_or(20))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Put a file back to one of its versions from file_history (also brings back a deleted file). Use it to undo your own mistake.",
        annotations(
            title = "Restore version",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn restore_version(&self, Parameters(a): Parameters<RestoreArgs>) -> ToolResult {
        self.ws()
            .files
            .restore(&a.path, a.id, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Read one kept version of a file (an id from file_history or list_ai_activity), without restoring it. Returns id and content.",
        annotations(
            title = "Read version",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn read_version(&self, Parameters(a): Parameters<VersionIdArg>) -> ToolResult {
        let content = self.ws().files.version_content(a.id).map_err(err)?;
        ok(serde_json::json!({ "id": a.id, "content": content }))
    }

    #[tool(
        description = "Changes made by AI agents and the command line, newest first, as the person sees them under AI activity: id, path, time (milliseconds since 1970), source (agent or cli), actor (the agent's name), action (created, edited, deleted, renamed, restored), from_path for renames, and operation (id, summary, changes) on the newest of several changes made together, as by rename_tag (the app's own included): undo_operation undoes them all. With since (a local date like 2026-10-04, or an RFC 3339 time), only changes made at or after it. Undo one with undo_change.",
        annotations(
            title = "List AI activity",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_ai_activity(&self, Parameters(a): Parameters<ActivityArgs>) -> ToolResult {
        let since = a
            .since
            .as_deref()
            .map(mosaic_core::history::parse_since)
            .transpose()
            .map_err(err)?;
        self.ws()
            .files
            .activity_since(a.limit.unwrap_or(50), since)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Undo one change from list_ai_activity: an edit goes back to the version before it, a created file goes to the Trash, a deleted file comes back, a rename is reversed. Refused with conflict when the file changed again since. It is a change like any other: folder permissions and review apply, so in a reviewed folder (or outside the folders you may change) it becomes a proposal. Returns path, and review when proposed.",
        annotations(
            title = "Undo change",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn undo_change(&self, Parameters(a): Parameters<ChangeIdArg>) -> ToolResult {
        self.fresh();
        let undone = self.ws().files.undo_detailed(a.id).map_err(err)?;
        let mut v = serde_json::to_value(&undone).map_err(|e| e.to_string())?;
        if undone.review.is_some() {
            v["note"] = REVIEW_NOTE.into();
        }
        ok(v)
    }

    #[tool(
        description = "Undo every change of one operation together (a tag rename, a replace, a move to the Trash): each file goes back to how it was, a rename's saved searches too. Files that changed again since are skipped and reported. Folder permissions and review apply, as for undo_change. Returns operation, the undo's own id, which redoes it.",
        annotations(
            title = "Undo operation",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn undo_operation(&self, Parameters(a): Parameters<OperationIdArg>) -> ToolResult {
        self.fresh();
        let undone = self.ws().files.undo_operation(a.id).map_err(err)?;
        let mut v = serde_json::to_value(&undone).map_err(|e| e.to_string())?;
        if !undone.proposed.is_empty() {
            v["note"] = REVIEW_NOTE.into();
        }
        ok(v)
    }
}
