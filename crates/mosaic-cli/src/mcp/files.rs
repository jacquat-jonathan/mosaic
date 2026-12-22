//! File and note tools: the vault guide, listing, reading, searching and querying, creating,
//! editing, moving, importing, copying and deleting files, rendering, tasks, templates, vault
//! preferences, agent rules and days. In a tool router merged into the server's (like `planner.rs`).

use super::*;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    /// Folder to list, vault-relative. Empty for the vault root.
    #[serde(default)]
    dir: String,
    /// Include everything below the folder.
    #[serde(default)]
    recursive: bool,
    /// Most entries to return (default 2000).
    #[serde(default)]
    limit: Option<usize>,
    /// Entries to skip, to continue a listing that came back truncated (its `next_offset`).
    #[serde(default)]
    offset: Option<usize>,
}

/// `list_files`' default page size.
const LIST_LIMIT: usize = 2000;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SearchArgs {
    /// Words to find (all must match, prefix match). Supports "exact phrase", tag:name, path:folder.
    pub(super) query: String,
    /// Maximum results (default 20, at most 100).
    pub(super) limit: Option<usize>,
    /// Results to skip, for the next page.
    pub(super) offset: Option<usize>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ReplaceArgs {
    /// Text to find (any case unless match_case). With regex: a Rust regex; ^ and $ are line ends.
    find: String,
    /// What each match becomes; empty deletes it. With regex: $1, ${name}, \n, \t.
    replace: String,
    regex: Option<bool>,
    match_case: Option<bool>,
    /// Matches must not touch a letter, digit or underscore.
    whole_word: Option<bool>,
    /// Only files in this folder (or this file).
    path: Option<String>,
    /// Only notes with this tag.
    tag: Option<String>,
    /// List the changes, change nothing.
    dry_run: Option<bool>,
}

/// The most files a replace's dry run lists, and the most changes it shows in each.
const REPLACE_FILES_LISTED: usize = 50;
const REPLACE_LINES_LISTED: usize = 5;

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct QueryArgs {
    /// The query, e.g. `tag:project status=active due<today+7 sort:due limit:20`. See the tool description.
    query: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DailyNoteArgs {
    /// The day, `2026-10-04`. Default: today.
    day: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct DaysArgs {
    /// First day, `2026-10-01`. Default: today.
    from: Option<String>,
    /// Last day (at most 62 days after `from`). Default: `from` plus 6 days.
    to: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CarryOverArgs {
    /// The day to carry tasks into, `2026-10-04`. Default: today.
    day: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CreateArgs {
    /// Vault-relative path of the new file, including its extension (`.md`, `.canvas`, …).
    path: String,
    /// Full content of the new file.
    #[serde(default)]
    content: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetPreferencesArgs {
    /// Only the preferences to change, e.g. `{"link_style": "markdown"}`. `folder_colors` changes
    /// only the folders it names: `{"Projects": "blue", "Old": null}` (null removes a color).
    patch: serde_json::Map<String, serde_json::Value>,
    /// The `revision` from the get_vault_preferences you read before this change.
    expected_revision: String,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TemplateRuleArg {
    /// Vault-relative folder the rule applies to (and its subfolders); "" for the whole vault.
    folder: String,
    /// The template (a .md file inside the templates folder), or null for a Blank note that stops
    /// inheriting a parent folder's template.
    template: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTemplateConfigArgs {
    /// Vault-relative folder holding the templates (not the vault root).
    folder: String,
    /// Every per-folder default, replacing the current list (one rule per folder).
    rules: Vec<TemplateRuleArg>,
    /// The `revision` from the get_template_config you read before this change.
    expected_revision: String,
}
#[derive(Serialize)]
struct Starter {
    name: &'static str,
    content: &'static str,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct TemplatesArgs {
    path: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct NoteArgs {
    /// Destination note path, including .md. Defaults resolve using its parent folder.
    path: String,
    /// Explicit template path inside the configured Templates folder. Omit to use folder defaults.
    template: Option<String>,
    /// Explicitly choose an empty note instead of the folder default.
    #[serde(default)]
    blank: bool,
    /// RFC3339 with timezone offset. Reuse the preview context timestamp at creation.
    timestamp: Option<String>,
    /// Source hash from render_template; a changed template is refused.
    expected_template_hash: Option<String>,
}
impl From<NoteArgs> for mosaic_core::templates::TemplateRequest {
    fn from(a: NoteArgs) -> Self {
        Self {
            path: a.path,
            template: a.template,
            blank: a.blank,
            timestamp: a.timestamp,
            expected_template_hash: a.expected_template_hash,
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct EditArgs {
    path: String,
    /// The complete new content of the file.
    content: String,
    /// Hash from `read_file`; the write is refused if the file changed since (recommended).
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct PatchArgs {
    path: String,
    /// Exact text to replace; must occur exactly once in the file.
    find: String,
    /// Replacement text.
    replace: String,
    /// Hash from `read_file`; the edit is refused if the file changed since.
    expected_hash: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct AppendArgs {
    path: String,
    /// Text to add at the end (a newline is inserted first if needed). Creates the file if missing.
    content: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenameArgs {
    /// Current vault-relative path of the file or folder.
    from: String,
    /// New vault-relative path.
    to: String,
    /// Rewrite links in other notes to follow the move (default true).
    update_links: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct MoveArgs {
    /// Vault-relative paths of the files and folders to move.
    paths: Vec<String>,
    /// Destination folder (created if missing; "" for the vault root).
    folder: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct ImportArgs {
    /// Vault-relative path for the new file, e.g. `Attachments/chart.png`.
    path: String,
    /// The file's bytes, base64-encoded (at most 20 MB).
    data: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct RenderArgs {
    /// Vault-relative path of a .canvas (or .svg) file.
    path: String,
    /// Dark theme (default false).
    dark: Option<bool>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct CopyArgs {
    /// Vault-relative path of the file to copy.
    from: String,
    /// Vault-relative path of the new copy. Must not exist yet.
    to: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTaskArgs {
    /// Vault-relative path of the note, from the `query` row.
    path: String,
    /// 1-based line of the task (`task.line` in a `query task:…` row).
    line: usize,
    /// The task's text as `query` returned it (`task.text`); refused with `conflict` if the line
    /// no longer holds it.
    text: String,
    /// true ticks it (`- [x]`), false unticks it (`- [ ]`).
    done: bool,
}

#[derive(Clone, Copy, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
enum TaskWorkflowArg {
    New,
    Blocked,
    InProgress,
    InQa,
    Done,
}

impl TaskWorkflowArg {
    fn as_str(self) -> &'static str {
        match self {
            Self::New => "new",
            Self::Blocked => "blocked",
            Self::InProgress => "in-progress",
            Self::InQa => "in-qa",
            Self::Done => "done",
        }
    }
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
struct SetTaskWorkflowArgs {
    /// Vault-relative path of the note, from the `query` row.
    path: String,
    /// 1-based line of the task (`task.line`).
    line: usize,
    /// The task's text as `query` returned it (`task.text`, with or without its
    /// `<!-- mosaic:state=… -->` annotation).
    text: String,
    /// The state you read (`task.workflow`); refused with `conflict` if it changed since.
    expected_state: TaskWorkflowArg,
    /// The new state. `done` ticks the checkbox; the others untick it.
    state: TaskWorkflowArg,
}

/// The most hits one `search` call returns; `offset` reaches the rest.
const SEARCH_LIMIT_MAX: usize = 100;

/// The most files one `read_files` call reads.
const READ_FILES_MAX: usize = 20;

#[derive(Deserialize, JsonSchema, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadArgs {
    /// Vault-relative path, e.g. `Projects/Plan.md`.
    pub(super) path: String,
    /// Read only the section under this heading (its text, as `outline` lists it).
    pub(super) heading: Option<String>,
    /// Read only these lines: `40-80`, `40-` or `40` (from 1, both ends included).
    pub(super) lines: Option<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ReadManyArgs {
    /// Vault-relative paths.
    paths: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct GuideArgs {
    /// Omit for the start of the guide; or `notes`, `canvas`, `workflows`, `planner`, `all`.
    /// (`rules` is the start without its list of topics.)
    topic: Option<String>,
}

#[tool_router(router = files_router, vis = "pub(super)")]
impl MosaicMcp {
    #[tool(
        description = "Explain the vault's conventions. Call it once before editing: without `topic` it returns the rules every session needs and lists the topics. Call it again with a topic before that kind of work: `notes` (Markdown, links, queries), `canvas` (canvases, charts), `workflows`, `planner` (Board, to-dos, calendar), or `all` for the whole guide.",
        annotations(
            title = "Vault guide",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn vault_guide(&self, Parameters(a): Parameters<GuideArgs>) -> ToolResult {
        use mosaic_core::agent_guide;
        let text = match a.topic.as_deref() {
            None | Some("") | Some("start") => agent_guide::start(
                "call `vault_guide` again with `topic` set to one of these names",
            ),
            Some(name) => agent_guide::topic(name).ok_or_else(|| {
                err(Error::Invalid(format!(
                    "no guide topic `{name}`: choose {}",
                    agent_guide::topic_names()
                )))
            })?,
        };
        Ok(format!(
            "{}{text}",
            self.mismatch_note().unwrap_or_default()
        ))
    }

    #[tool(
        description = "List files and folders (vault-relative paths, kind, size, modified time). Returns an array. When there are more than `limit` entries (default 2000), it returns {entries, truncated: true, total, next_offset} instead: call again with that offset for the rest.",
        annotations(
            title = "List files",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_files(&self, Parameters(a): Parameters<ListArgs>) -> ToolResult {
        let entries = self.ws().files.list(&a.dir, a.recursive).map_err(err)?;
        let offset = a.offset.unwrap_or(0);
        let limit = a.limit.unwrap_or(LIST_LIMIT).max(1);
        if offset == 0 && entries.len() <= limit {
            return ok(entries);
        }
        let total = entries.len();
        let page: Vec<_> = entries.into_iter().skip(offset).take(limit).collect();
        let next = offset + page.len();
        ok(serde_json::json!({
            "entries": page,
            "truncated": next < total,
            "total": total,
            "next_offset": (next < total).then_some(next),
        }))
    }

    #[tool(
        description = "Read a file. Returns its content (null for binary files) and a hash to pass as expected_hash when editing. For a long note, pass `heading` (one section) or `lines` to read only that part: `part` then says which lines you got, and the hash is still the whole file's.",
        annotations(
            title = "Read file",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub(super) async fn read_file(&self, Parameters(a): Parameters<ReadArgs>) -> ToolResult {
        self.ws()
            .files
            .read_part(&a.path, a.heading.as_deref(), a.lines.as_deref())
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read several files in one call (up to 20). Returns an array in the same order: each entry is what read_file returns, or {path, error} for a file that could not be read.",
        annotations(
            title = "Read files",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn read_files(&self, Parameters(a): Parameters<ReadManyArgs>) -> ToolResult {
        if a.paths.is_empty() || a.paths.len() > READ_FILES_MAX {
            return Err(err(Error::Invalid(format!(
                "pass 1 to {READ_FILES_MAX} paths (got {})",
                a.paths.len()
            ))));
        }
        let ws = self.ws();
        let files: Vec<serde_json::Value> = a
            .paths
            .iter()
            .map(|path| match ws.files.read(path) {
                Ok(file) => serde_json::to_value(file).unwrap_or_default(),
                Err(e) => serde_json::json!({ "path": path, "error": e }),
            })
            .collect();
        ok(files)
    }

    #[tool(
        description = "Cheap overview of a file: title, frontmatter, tags, headings, outgoing links (resolved) and backlinks. Use before reading large notes.",
        annotations(
            title = "Outline file",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn outline(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.fresh();
        self.ws().links.outline(&a.path).map_err(err).and_then(ok)
    }

    #[tool(
        description = "Full-text search over file names, titles and contents. Returns paths, titles and snippets with matches in **bold**. For more results, call again with `offset`.",
        annotations(
            title = "Search vault",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub(super) async fn search(&self, Parameters(a): Parameters<SearchArgs>) -> ToolResult {
        self.fresh();
        let mut hits = self
            .ws()
            .search_page(
                &a.query,
                a.offset.unwrap_or(0),
                a.limit.unwrap_or(20).clamp(1, SEARCH_LIMIT_MAX),
            )
            .map_err(err)?;
        for h in &mut hits {
            h.snippet = h.snippet_marked("**", "**");
        }
        ok(hits)
    }

    #[tool(
        description = "Find and replace text in every Markdown and plain-text file (not canvases, drawings or binary files), or only under path or with tag. Frontmatter, code and links are text and change too. Call it with dry_run first: it lists each change as `line: before[-old-]{+new+}after` and writes nothing. At most 5000 replacements a call (capped: call again). Folder permissions and review apply per file: skipped lists files left alone and why, proposed those waiting for review. Returns operation, the id undo_operation takes.",
        annotations(
            title = "Replace in files",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn replace_in_files(&self, Parameters(a): Parameters<ReplaceArgs>) -> ToolResult {
        self.fresh();
        let ws = self.ws();
        let query = mosaic_core::replace::ReplaceQuery {
            find: a.find,
            replace: a.replace,
            match_case: a.match_case.unwrap_or(false),
            whole_word: a.whole_word.unwrap_or(false),
            regex: a.regex.unwrap_or(false),
            path: a.path,
            tag: a.tag,
        };
        let mut v = if a.dry_run.unwrap_or(false) {
            let preview = ws.files.preview_replace_everywhere(&query).map_err(err)?;
            // Counts for everything, lines for the first files: a vault-wide preview is long.
            let changes: Vec<_> = preview
                .files
                .iter()
                .take(REPLACE_FILES_LISTED)
                .map(|f| {
                    serde_json::json!({
                        "path": f.path,
                        "count": f.matches.len(),
                        "lines": f
                            .matches
                            .iter()
                            .take(REPLACE_LINES_LISTED)
                            .map(|m| m.diff_line())
                            .collect::<Vec<_>>(),
                    })
                })
                .collect();
            serde_json::json!({
                "dry_run": true,
                "replacements": preview.files.iter().map(|f| f.matches.len()).sum::<usize>(),
                "files": preview.files.len(),
                "changes": changes,
                "changes_more": preview.files.len().saturating_sub(REPLACE_FILES_LISTED),
                "skipped": preview.skipped,
                "unsearched": preview.unsearched,
                "capped": preview.capped,
            })
        } else {
            let replaced = ws.files.replace_everywhere(&query).map_err(err)?;
            let mut v = serde_json::to_value(&replaced).map_err(|e| e.to_string())?;
            v["files"] = replaced.changed.len().into();
            links::cut_list(&mut v, "changed");
            links::cut_list(&mut v, "proposed");
            if !replaced.proposed.is_empty() {
                v["note"] = REVIEW_NOTE.into();
            }
            v
        };
        links::cut_list(&mut v, "skipped");
        ok(v)
    }

    #[tool(
        description = "Structured query over the vault's notes: by tag, folder, frontmatter field, date and links. More precise than search. Filters (prefix - to negate): tag:project (nested tags match; tag:a|b for either), folder:Projects, kind:markdown|canvas, links-to:Note (notes linking to it), linked-from:Note (notes it links to), has:field. Comparisons on frontmatter fields and on title, name, folder, tags, modified: status=active, status!=done, priority>2, due<=today+7, title~draft (contains); a|b matches either; list fields match if any item does; dates as 2026-10-02, today, today-7. Uppercase OR separates alternative AND groups, e.g. `tag:work status=active OR tag:idea priority>2`. Also sort:due or sort:-modified (descending), limit:N (default 100), show:a,b (columns), and plain words for full-text search. Quote values with spaces: status=\"in progress\". Returns matching notes with title, modified time, tags and frontmatter, the columns worth showing, and the total before limit. Tasks: task:open (or done, moved, cancelled, all; task:open|moved) returns Markdown checkbox tasks (`- [ ] text`) instead of notes, not the app-only planner's tasks. Each row has a `task` (line, status, mark, text, workflow, depth, parent line, due). Filters then apply per task: its own text, status, due (from 📅 2026-10-05 on its line, else the note's due) and line, then its note's fields; tag: matches #tags in the task or the note's frontmatter tags; plain words must appear in the task text. E.g. task:open folder:Daily, task:open due<=today sort:due. Tick one with set_task; move it between workflow states (task.workflow) with set_task_workflow.",
        annotations(
            title = "Query notes",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn query(&self, Parameters(a): Parameters<QueryArgs>) -> ToolResult {
        self.fresh();
        self.ws().query(&a.query).map_err(err).and_then(ok)
    }

    #[tool(
        description = "The path of a day's daily note (default today), or null when it has none yet; then name it from get_vault_preferences (daily_folder, daily_format).",
        annotations(
            title = "Get daily note",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_daily_note(&self, Parameters(a): Parameters<DailyNoteArgs>) -> ToolResult {
        self.fresh();
        let day = a.day.unwrap_or_else(mosaic_core::days::today);
        let path = self.ws().daily_note(&day).map_err(err)?;
        ok(serde_json::json!({ "date": day, "path": path }))
    }

    #[tool(
        description = "Markdown checkbox tasks by day, separate from the app-only planner: for each day from `from` to `to` (default: today and the 6 days after), its daily note and its tasks — the note's checkboxes (daily: true) plus tasks in other notes due that day with `📅 2026-10-04` (daily: false). Also `overdue` dated tasks.",
        annotations(
            title = "Tasks by day",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn tasks_by_day(&self, Parameters(a): Parameters<DaysArgs>) -> ToolResult {
        self.fresh();
        let today = mosaic_core::days::today();
        let from = a.from.unwrap_or_else(|| today.clone());
        let to = match a.to {
            Some(t) => t,
            None => mosaic_core::days::plus_days(&from, 6).map_err(err)?,
        };
        self.ws().days(&from, &to, &today).map_err(err).and_then(ok)
    }

    #[tool(
        description = "Carry unfinished Markdown checkbox tasks over to a day (default today), without changing app-only planner tasks: the open tasks of the most recent daily note before that day move into the day's note (created beside it if missing), each with its open subtasks; the old note keeps them as `- [>] task`. Returns from, to, moved (count) and created. Running it again moves nothing more.",
        annotations(
            title = "Carry over tasks",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn carry_over(&self, Parameters(a): Parameters<CarryOverArgs>) -> ToolResult {
        self.fresh();
        let day = a.day.unwrap_or_else(mosaic_core::days::today);
        self.ws()
            .carry_over(&day, None, None)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Create a new file (fails if it exists). Use .md for notes, .canvas for boards, .vl.json for charts, .dot for graphs.",
        annotations(
            title = "Create file",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn create_file(&self, Parameters(a): Parameters<CreateArgs>) -> ToolResult {
        self.ws()
            .files
            .create(&a.path, &a.content)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Discover readable Markdown templates. Provide the destination note path to see its folder default and inherited rule. For a new report, render the chosen/default template, fill its sections using your investigation instructions, then create_file with the completed report.",
        annotations(
            title = "List templates",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_templates(&self, Parameters(a): Parameters<TemplatesArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .list_templates(a.path.as_deref())
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read vault-scoped preferences from Settings: agents and daily folders, daily filename format, where new notes and attachments go, generated link syntax, startup note and folder colors, plus the `revision` set_vault_preferences needs. Settings changes never move existing files. Settings naming a path hidden from you come back blank and are listed in `hidden`.",
        annotations(
            title = "Get vault preferences",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_vault_preferences(&self) -> ToolResult {
        self.ws()
            .revised_vault_preferences()
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Change vault preferences, as the person would in Settings. Pass only the keys to change and the `revision` from get_vault_preferences; a stale revision returns conflict (read again). Settable: daily_notes_enabled, daily_folder, daily_template, daily_format (YYYY-MM-DD, DD-MM-YYYY, YYYYMMDD), new_note_location (current, root, folder), new_note_folder, attachment_location (next-to-note, folder), attachment_folder, show_attachments_in_tree, link_style (wiki, markdown), startup_note, and folder_colors: per folder a preset (red, orange, green, blue, purple) or null to remove it; other folders keep theirs. Paths are vault-relative. The agents folder and HTML preview permissions are the person's alone and are refused. Changes never move files. Returns the new preferences and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `settings:`.",
        annotations(
            title = "Set vault preferences",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn set_vault_preferences(
        &self,
        Parameters(a): Parameters<SetPreferencesArgs>,
    ) -> ToolResult {
        self.ws()
            .change_vault_preferences(serde_json::Value::Object(a.patch), &a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Read the template defaults from Settings › Templates: the templates `folder` and per-folder `rules` (a folder's default template, or null for Blank; subfolders inherit, the longest match wins), plus the `revision` set_template_config needs. Rules for folders hidden from you are left out (`hidden` then lists `rules`).",
        annotations(
            title = "Get template config",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_template_config(&self) -> ToolResult {
        self.ws()
            .revised_template_config()
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Replace the template defaults, as the person would in Settings › Templates: the templates folder and the full list of per-folder rules (send every rule you want to keep). Each template must be a .md file inside the templates folder, and each folder may have one rule. Pass the `revision` from get_template_config; a stale revision returns conflict (read again). Rules you can't see are kept. Template files themselves are ordinary notes: write them with create_file. Returns the new config and revision. Applied directly, never reviewed; refused (code denied) when you are restricted to certain folders without `settings:`.",
        annotations(
            title = "Set template config",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn set_template_config(
        &self,
        Parameters(a): Parameters<SetTemplateConfigArgs>,
    ) -> ToolResult {
        let config = mosaic_core::templates::TemplateConfig {
            version: 1,
            folder: a.folder,
            rules: a
                .rules
                .into_iter()
                .map(|r| mosaic_core::templates::TemplateRule {
                    folder: r.folder,
                    template: r.template,
                })
                .collect(),
        };
        self.ws()
            .change_template_config(config, &a.expected_revision)
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "The starter templates Settings › Templates offers (meeting, retro, …): file name and Markdown with placeholders such as {{title}} and {{date}}. Writes nothing; to add one, create_file it in the templates folder from get_template_config.",
        annotations(
            title = "List template starters",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn list_template_starters(&self) -> ToolResult {
        ok(mosaic_core::templates::STARTERS
            .iter()
            .map(|&(name, content)| Starter { name, content })
            .collect::<Vec<_>>())
    }

    #[tool(
        description = "Read the vault's folder rules for agents (Settings › AI): which folders are read-only to you, and where your changes become proposals for review. Rules on or inside folders hidden from you are only counted (`hidden_rules`). Read only: the person sets these rules and no tool changes them.",
        annotations(
            title = "Get agent rules",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn get_agent_rules(&self) -> ToolResult {
        self.ws().agent_rules_view().map_err(err).and_then(ok)
    }

    #[tool(
        description = "Preview a new note using its folder default, an explicit template or Blank. Returns rendered Markdown, source hash, default provenance and title/date/time context; writes nothing. Use the same timestamp and expected_template_hash when creating a scaffold.",
        annotations(
            title = "Render template",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn render_template(&self, Parameters(a): Parameters<NoteArgs>) -> ToolResult {
        self.fresh();
        self.ws()
            .render_template(&a.into())
            .map_err(err)
            .and_then(ok)
    }

    #[tool(
        description = "Create a new Markdown note scaffold using its folder default, explicit template or Blank. Never overwrites. Normal history, folder permissions and review apply. To save an AI report whose template sections you have filled, use create_file with the completed content instead.",
        annotations(
            title = "Create note",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn create_note(&self, Parameters(a): Parameters<NoteArgs>) -> ToolResult {
        self.fresh();
        self.ws().create_note(&a.into()).map_err(err).and_then(|n| {
            let mut v = serde_json::to_value(&n).map_err(|e| e.to_string())?;
            if n.written.review.is_some() {
                v["note"] = REVIEW_NOTE.into();
            }
            ok(v)
        })
    }

    #[tool(
        description = "Replace the whole content of a file (creates it if missing). Prefer patch_file for small changes.",
        annotations(
            title = "Replace file content",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn edit_file(&self, Parameters(a): Parameters<EditArgs>) -> ToolResult {
        self.ws()
            .files
            .write(&a.path, &a.content, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Replace one exact, unique snippet of a text file. The safest way to make a targeted edit.",
        annotations(
            title = "Patch file",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn patch_file(&self, Parameters(a): Parameters<PatchArgs>) -> ToolResult {
        self.ws()
            .files
            .patch(&a.path, &a.find, &a.replace, a.expected_hash.as_deref())
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Append text to the end of a file (created if missing). Good for logs and journals.",
        annotations(
            title = "Append to file",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn append_to_file(&self, Parameters(a): Parameters<AppendArgs>) -> ToolResult {
        self.ws()
            .files
            .append(&a.path, &a.content)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Move or rename a file or folder. Links in other notes are updated to follow it: updated_links_in were changed; proposed_links_in wait for the person's review (notes outside the folders you may change), and the move then stays unfinished until they are accepted and fix_links runs.",
        annotations(
            title = "Rename or move",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn rename(&self, Parameters(a): Parameters<RenameArgs>) -> ToolResult {
        self.fresh();
        let renamed = self
            .ws()
            .files
            .rename(&a.from, &a.to, a.update_links.unwrap_or(true))
            .map_err(err)?;
        ok(renamed_value(&renamed)?)
    }

    #[tool(
        description = "Move several files and folders into one folder in one call (created if missing). Links in other notes follow, as with rename (proposed_links_in wait for review). Nothing moves if a destination is taken.",
        annotations(
            title = "Move files",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn move_files(&self, Parameters(a): Parameters<MoveArgs>) -> ToolResult {
        self.fresh();
        let moved = self
            .ws()
            .files
            .move_into(&a.paths, &a.folder)
            .map_err(err)?;
        ok(moved
            .iter()
            .map(renamed_value)
            .collect::<Result<Vec<_>, _>>()?)
    }

    #[tool(
        description = "Add a binary file (image, PDF…) from base64 data. Never overwrites: a taken name gets \" 1\", \" 2\"… Returns the path used. Embed images in notes with ![[name.png]].",
        annotations(
            title = "Import file",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn import_file(&self, Parameters(a): Parameters<ImportArgs>) -> ToolResult {
        let bytes = decode_import(&a.data).map_err(err)?;
        self.ws()
            .files
            .import(&a.path, &bytes)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Duplicate a file (any kind, including binary). Never overwrites: fails if `to` exists.",
        annotations(
            title = "Copy file",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn copy_file(&self, Parameters(a): Parameters<CopyArgs>) -> ToolResult {
        self.ws()
            .files
            .copy(&a.from, &a.to)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Move a file or folder to the macOS Trash (recoverable).",
        annotations(
            title = "Move to Trash",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn delete_file(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        let t = self
            .ws()
            .files
            .trash(std::slice::from_ref(&a.path))
            .map_err(err)?;
        match t.proposed.first() {
            Some(p) => {
                ok(serde_json::json!({ "path": a.path, "review": p.review, "note": REVIEW_NOTE }))
            }
            // The operation puts it back (`undo_operation`); none when it was too large to keep.
            None => ok(serde_json::json!({ "deleted": a.path, "operation": t.operation })),
        }
    }

    #[tool(
        description = "Create a folder (and any missing parents).",
        annotations(
            title = "Create folder",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn create_folder(&self, Parameters(a): Parameters<PathArg>) -> ToolResult {
        self.ws()
            .files
            .mkdir(&a.path)
            .map_err(err)
            .and_then(|_| ok(serde_json::json!({ "created": a.path })))
    }

    #[tool(
        description = "Draw a canvas (.canvas, including diagrams) or an SVG file as a PNG image, to check what you wrote: layout, overlaps, labels, arrows. Fix the canvas and render again until it looks right.",
        annotations(
            title = "Render as image",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    async fn render(
        &self,
        Parameters(a): Parameters<RenderArgs>,
    ) -> Result<CallToolResult, ErrorData> {
        let ws = self.ws();
        let png = crate::render_file(&ws, &a.path, a.dark.unwrap_or(false))
            .and_then(|svg| crate::png::svg_to_png(&svg, 1.5));
        Ok(match png {
            Ok(bytes) => CallToolResult::success(vec![ContentBlock::image(
                base64::engine::general_purpose::STANDARD.encode(bytes),
                "image/png",
            )]),
            // Same error shape as the other tools: {"code", "message"} for core errors.
            Err(e) => {
                CallToolResult::error(vec![ContentBlock::text(match e.downcast::<Error>() {
                    Ok(core) => err(core),
                    Err(other) => {
                        // `{:#}` keeps the cause ("…: a non-XML character found at 1:20").
                        serde_json::json!({ "code": "invalid", "message": format!("{other:#}") })
                            .to_string()
                    }
                })])
            }
        })
    }

    #[tool(
        description = "Tick or untick one Markdown checkbox task (`- [ ] …` in a note, not an app-only planner task). Pass path, task.line and task.text from a `query task:…` row; refused with conflict when that line no longer holds the task. Normal history, folder permissions and review apply.",
        annotations(
            title = "Tick or untick task",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn set_task(&self, Parameters(a): Parameters<SetTaskArgs>) -> ToolResult {
        self.ws()
            .files
            .set_task(&a.path, a.line, &a.text, a.done)
            .map_err(err)
            .and_then(written)
    }

    #[tool(
        description = "Move one Markdown checkbox task between workflow states: new, blocked, in-progress, in-qa, done (`query` rows show it as task.workflow). The state is kept on the task's line as `<!-- mosaic:state=… -->`, which Mosaic shows as a board; done ticks the checkbox, any other state unticks it. Pass path, task.line, task.text and task.workflow (as expected_state) from a `query task:…` row; refused with conflict when the task or its state changed since. Normal history, folder permissions and review apply.",
        annotations(
            title = "Set task workflow state",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    async fn set_task_workflow(
        &self,
        Parameters(a): Parameters<SetTaskWorkflowArgs>,
    ) -> ToolResult {
        self.ws()
            .files
            .set_task_workflow(
                &a.path,
                a.line,
                &mosaic_core::task_board::label(&a.text),
                a.expected_state.as_str(),
                a.state.as_str(),
            )
            .map_err(err)
            .and_then(written)
    }
}
