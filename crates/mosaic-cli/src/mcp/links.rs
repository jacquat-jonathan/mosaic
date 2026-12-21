//! Link tools: backlinks, tags, bookmarks, the index's health and rebuild, aliases, unlinked
//! mentions, similar notes and unfinished renames. In a tool router merged into the server's (like
//! `planner.rs`).

use super::*;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SimilarArgs {
    /// Vault-relative path of the note to find related notes for.
    path: String,
    /// Maximum notes (default 10, at most 100).
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenameTagArgs {
    /// The tag to rename, with or without `#`.
    from: String,
    /// Its new name. A tag already in use: the two merge.
    to: String,
    /// Report what would change, change nothing.
    dry_run: Option<bool>,
}

/// The most notes a tag rename lists by name; the rest are counted (`…_more`).
const TAG_NOTES_LISTED: usize = 100;

/// Cuts the list `key` of a tag rename's (or a replace's) result to its first notes, and says
/// how many more.
pub(super) fn cut_list(v: &mut serde_json::Value, key: &str) {
    let Some(items) = v[key].as_array_mut() else {
        return;
    };
    if items.len() > TAG_NOTES_LISTED {
        let more = items.len() - TAG_NOTES_LISTED;
        items.truncate(TAG_NOTES_LISTED);
        v[format!("{key}_more")] = more.into();
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MentionsArgs {
    /// Vault-relative path of the note whose title and aliases to look for.
    path: String,
    /// Maximum notes to report (default 30); each contributes at most 3 mentions.
    limit: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct LinkMentionArgs {
    /// The note that mentions it (`source` from list_unlinked_mentions).
    source: String,
    /// 1-based line of the mention (`line`).
    line: usize,
    /// The words to turn into a link (`text`).
    text: String,
    /// Vault-relative path of the note to link to.
    target: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MoveIdArg {
    /// Unfinished move id from list_unfinished_renames.
    id: i64,
}

#[tool_router(router = links_router, vis = "pub(super)")]
impl MosaicMcp {
    #[tool(
        description = "Notes and canvases that link to or embed a file, with the linking line.",
        annotations(
            title = "Get backlinks",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_backlinks(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.fresh();
        self.ws().links.backlinks(&a.path).map_err(err).and_then(ok)
    }

    #[tool(
        description = "All tags used in the vault with how many files carry each tag or a tag nested under it (`area` counts `#area/work`).",
        annotations(
            title = "List tags",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_tags(&self) -> ToolResult {
        self.fresh();
        self.ws().tags().map_err(err).and_then(ok)
    }

    #[tool(
        description = "Rename a tag in every note: frontmatter tags and inline #tags, and the tags nested under it (from/x becomes to/x). If `to` is already in use the two merge (the result says merge). Code, URLs and link targets stay. Folder permissions and review apply per note: skipped lists notes left alone, with the reason; proposed those waiting for review. Saved searches naming the tag follow. Returns operation, the id undo_operation takes.",
        annotations(
            title = "Rename or merge tag",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn rename_tag(&self, Parameters(a): Parameters<RenameTagArgs>) -> ToolResult {
        self.fresh();
        let ws = self.ws();
        let mut v = if a.dry_run.unwrap_or(false) {
            let preview = ws.files.preview_tag_rename(&a.from, &a.to).map_err(err)?;
            let mut v = serde_json::to_value(&preview).map_err(|e| e.to_string())?;
            v["dry_run"] = true.into();
            v["notes"] = preview.files.len().into();
            v["occurrences"] = preview
                .files
                .iter()
                .map(|f| f.occurrences)
                .sum::<usize>()
                .into();
            // The hashes are for the app's two steps; an agent's rename reads each note afresh.
            for file in v["files"].as_array_mut().into_iter().flatten() {
                if let Some(file) = file.as_object_mut() {
                    file.remove("hash");
                }
            }
            cut_list(&mut v, "files");
            v
        } else {
            let renamed = ws.files.rename_tag(&a.from, &a.to, None).map_err(err)?;
            let mut v = serde_json::to_value(&renamed).map_err(|e| e.to_string())?;
            v["notes"] = renamed.changed.len().into();
            cut_list(&mut v, "changed");
            cut_list(&mut v, "proposed");
            if !renamed.proposed.is_empty() {
                v["note"] = REVIEW_NOTE.into();
            }
            v
        };
        cut_list(&mut v, "skipped");
        ok(v)
    }

    #[tool(
        description = "The human's bookmarked files, folders, searches (`search:…`) and structured queries (`query:…`), in their order. `exists` is false for a file bookmark whose file is gone.",
        annotations(
            title = "List bookmarks",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_bookmarks(&self) -> ToolResult {
        ok(self.ws().files.bookmarks())
    }

    #[tool(
        description = "Bookmark a file or folder, a full-text search as `search:<words>`, or a structured query as `query:<query>` so the human finds it in Bookmarks. Returns the new list. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `bookmarks:`.",
        annotations(
            title = "Add bookmark",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn add_bookmark(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .add_bookmark(&a.path)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Remove a bookmark (the file itself is untouched). Returns the new list. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `bookmarks:`.",
        annotations(
            title = "Remove bookmark",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn remove_bookmark(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .remove_bookmark(&a.path)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "What the person has open in the Mosaic app: `open` (the notes in its tabs and windows), `in_own_window` (those of `open` in a window of their own) and `active` (the one in front; null when that isn't a note). Use it to tell which note \"this note\" or \"what I'm looking at\" means. `app_running` false: Mosaic isn't open on this vault and nothing is listed. Notes in folders hidden from agents are never listed.",
        annotations(
            title = "Get open notes",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_open_notes(&self) -> ToolResult {
        use mosaic_core::vault_state::VaultState;
        let ws = self.ws();
        let running = ws.index().watched_within(APP_HEARTBEAT_AGE);
        // Read only: a vault without a state folder isn't given one.
        let state = VaultState::peek(ws.vault.root()).map_err(err)?;
        ok(mosaic_core::open_notes::open_notes(
            &ws,
            state.as_ref(),
            running,
        ))
    }

    #[tool(
        description = "Show a note to the person: opens `path` in a tab of the Mosaic app, or brings its tab or window to the front, within a few seconds. Use it when the person asks to see or open something, not after every edit. Changes no file. Refused (code unavailable) when Mosaic isn't open on this vault: give the path instead.",
        annotations(
            title = "Open in app",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn open_in_app(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        use mosaic_core::{open_notes, vault_state::VaultState};
        let ws = self.ws();
        let running = ws.index().watched_within(APP_HEARTBEAT_AGE);
        // Refused before the vault is given a state folder.
        open_notes::openable(&ws, &a.path, running).map_err(err)?;
        let state = VaultState::open(ws.vault.root()).map_err(err)?;
        let path = open_notes::request_open(&ws, &state, &a.path, running, now_ms() / 1_000)
            .map_err(err)?;
        ok(serde_json::json!({
            "path": path,
            "note": "Asked Mosaic to show it. It opens within a few seconds."
        }))
    }

    #[tool(
        description = "Whether the search index behind search, query, backlinks and tags is current: status (healthy, rebuilding or degraded), watching (this server has no file watcher, so always false here), diagnostic (what failed, if anything) and app_watching (the Mosaic app's watcher is keeping the index current). If search results look wrong or status is degraded, call rebuild_index.",
        annotations(
            title = "Get index health",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_index_health(&self) -> ToolResult {
        self.fresh();
        let ws = self.ws();
        let mut v = serde_json::to_value(ws.index_health()).map_err(|e| e.to_string())?;
        v["app_watching"] = ws.index().watched_within(APP_HEARTBEAT_AGE).into();
        ok(v)
    }

    #[tool(
        description = "Rebuild the search index from the vault's files, re-reading every file (a full rescan; it can take a while in a large vault). Changes no notes and no app data: the index is a cache derived from the files, so it is allowed whatever folders you may change. Returns indexed, removed and unchanged counts, and too_large: text files over 32 MB, which are listed but not read.",
        annotations(
            title = "Rebuild index",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn rebuild_index(&self) -> ToolResult {
        let ws = self.ws();
        let stats = ws.rebuild_index(|_, _| {}).map_err(err)?;
        *self.last_sync.lock().unwrap_or_else(|p| p.into_inner()) =
            Some((ws.vault.root().to_path_buf(), Instant::now()));
        ok(stats)
    }

    #[tool(
        description = "Every alias declared in notes' frontmatter (`aliases:`), with the note it names, by note path. A [[wiki link]] to an alias opens that note.",
        annotations(
            title = "List aliases",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_aliases(&self) -> ToolResult {
        self.fresh();
        let aliases = self.ws().aliases().map_err(err)?;
        ok(aliases
            .into_iter()
            .map(|(alias, path)| serde_json::json!({ "alias": alias, "path": path }))
            .collect::<Vec<_>>())
    }

    #[tool(
        description = "Notes that mention a note's title or one of its aliases in plain text without linking to it: source, line, context (the line) and text (the words). Turn one into a link with link_mention.",
        annotations(
            title = "List unlinked mentions",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_unlinked_mentions(&self, Parameters(a): Parameters<MentionsArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .links
            .unlinked_mentions(&a.path, a.limit.unwrap_or(30))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Notes related to a note, best first, without embeddings: ranked by links either way, co-citation (another note links to both), shared link targets, links of links, shared tags (rare ones count more), the same folder and distinctive shared words (TF-IDF over the search index). Each has path, title, score, excerpt (its first line of text), linked (already linked either way) and reasons. Notes on the same topic in other words won't rank: judge titles from list_files too.",
        annotations(
            title = "Similar notes",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn similar_notes(&self, Parameters(a): Parameters<SimilarArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .links
            .similar_notes(&a.path, a.limit.unwrap_or(10))
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Turn one unlinked mention from list_unlinked_mentions into a link: the words on that line of source become [[Target]] (or [[Target|words]]). Pass source, line and text from the mention. Normal history, folder permissions and review apply.",
        annotations(
            title = "Link mention",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn link_mention(&self, Parameters(a): Parameters<LinkMentionArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .links
            .link_mention(&a.source, a.line, &a.text, &a.target)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Moves and renames whose links in other notes weren't all rewritten (some notes couldn't be changed, or Mosaic stopped half-way): id, from, to and started (ms since the epoch). Finish one with fix_links.",
        annotations(
            title = "List unfinished renames",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_unfinished_renames(&self) -> ToolResult {
        self.ws()
            .files
            .unfinished_renames()
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Finish an interrupted move from list_unfinished_renames: rewrite the links that still point at the old names. Each note goes through the normal write path, so folder permissions and review apply: updated_links_in were changed, proposed_links_in wait for the person's review, failed_links_in couldn't be changed (and why). The move stays unfinished until every note is updated; run it again after the person accepts the proposals.",
        annotations(
            title = "Fix links",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn fix_links(&self, Parameters(a): Parameters<MoveIdArg>) -> ToolResult {
        self.fresh();
        let renamed = self.ws().files.fix_links(a.id).map_err(err)?;
        ok(renamed_value(&renamed)?)
    }
}
