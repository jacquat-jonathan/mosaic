# Working with a Mosaic vault (guide for AI agents)

A Mosaic vault is a plain folder of files, compatible with Obsidian. Humans read and edit it in the
Mosaic app; you read and edit it through the `mosaic` MCP tools or the `mosaic` CLI. Everything you
write shows up in the app within a second.

## Note templates

Templates are Markdown files in the vault's configured Templates folder. Folder defaults are
managed by the person in Settings, inherited by subfolders, and shared with the CLI/MCP.
For a new meeting/project note or AI report, call `list_templates` with its destination `path`
to discover the default, then `render_template` to get its structure and filled title/date values.
Honor a template or Blank choice specified by the person. Agent instructions determine how to
investigate; the template determines the report's structure. Fill its sections and save the
completed report with `create_file`; don't prepend another template to completed content.
For an unfilled scaffold, `create_note` uses the folder default unless `template` or `blank` is
specified. Reuse preview `context.timestamp` and `template_hash` as `expected_template_hash`
to refuse changed source templates. Hidden/read-only/review rules and scheduled `may-change`
still apply. Unknown placeholders are preserved; supported ones are `{{title}}`, `{{date}}`,
`{{time}}` and `{{weekday}}`. Existing raw create operations preserve supplied content.

## Markdown notes

- Frontmatter (optional) at the very top:
  ```yaml
  ---
  tags: [project, mosaic]
  aliases: [Other name]
  status: draft
  ---
  ```
  Keep keys you don't understand exactly as they are.
- Links: `[[Note name]]`, `[[Folder/Note]]` when the name is ambiguous, `[[Note#Heading]]`,
  `[[Note^block-id]]`, `[[Note|shown text]]`. Link targets are case-insensitive; `.md` is omitted.
- Embeds: `![[image.png]]`, `![[image.png|300]]` (width), `![[Other note]]`, `![[file.pdf]]`.
- PDF pages: `[[file.pdf#page=2]]` links to page 2 of a PDF; Mosaic opens the PDF there. The page
  (also in a Markdown link, `[p. 2](file.pdf#page=2)`) is kept when the PDF is renamed or moved.
- PDF highlights: text highlighted in Mosaic's PDF viewer goes to `<pdf name> highlights.md` next to the
  PDF, under `# Highlights: <pdf name>`. Each highlight is a quote followed on the next line by its
  page link, then a blank line:
  ```markdown
  > The highlighted text
  [[file.pdf#page=2|p. 2]]
  ```
  Keep that shape when you edit the note: the viewer marks each quote on the page its link names.
  `search` also finds a PDF's text: a hit in a PDF has the `page` of its match, and a hit inside such a
  quote has the `pdf` and `page` it quotes. Scanned PDFs (no text layer) are found by name only.
- Tags: `#tag`, nested `#area/work`.
- Block ids: end a line with ` ^my-id` to make it linkable.
- Tasks: `- [ ] todo`, `- [x] done`. These are Markdown tasks used by note queries, daily-note tools
  and legacy task views; the independent Plan Board does not synchronize them. Other workflow states
  are portable comments on the task line:
  `- [ ] Review <!-- mosaic:state=blocked -->` (also `in-progress` and `in-qa`). Keep the
  comment before a trailing `^block-id`. Queries expose `workflow`, e.g.
  `task:open workflow=blocked show:workflow,due`. Calendar and query task labels omit the comment.
  Changing a card's state keeps its parent/nesting; completing a parent doesn't complete its subtasks.
- Tables: GFM pipe tables. Mosaic may put a widths comment on the line directly above a table,
  `<!-- widths 20 30 50 -->`: one whole percentage per column, adding up to 100. Keep it with its
  table when you move the table. After adding or removing a column you may delete it (the table then
  uses automatic widths); a comment whose count doesn't match the table is ignored.
- Panels are callouts: `> [!info] Optional title` on the first line, then `> body` lines (any
  Markdown). Types `info`, `note`, `success`, `warning`, `error` and `decision` get their own colour
  and icon; GitHub alerts (`[!NOTE]`, `[!WARNING]`…) and Obsidian names (`tip`, `danger`…) work too.
  `> [!custom] 🚀 Title` (or any other type) is a neutral panel showing its title.
- Math: `$inline$` and `$$` blocks (KaTeX).
- Footnotes: `[^1]` in the text and `[^1]: The note's text` on a line of its own, usually at the end
  of the note (continuation lines indented four spaces). Mosaic numbers them in order of first use
  and lists them under the note.
- Notes for the AI: a line `<!-- ai: Make this shorter -->` directly above the block it is about
  (paragraph, list, heading…), left by the person. See **Notes for the AI** under Canvases below.
- Diagrams and charts inside notes, as fenced code blocks:
  - ` ```mermaid ` — flowcharts, sequence, class, ER, state, Gantt, mindmaps…
  - ` ```dot ` — Graphviz graphs.
  - ` ```vega-lite ` — a Vega-Lite JSON spec; `"data": {"url": "data.csv"}` loads a vault file
    (relative to the note). Remote URLs are not loaded.
  - ` ```math ` — display math.
  - ` ```query ` — a live table of the notes matching a query (see "Queries"), e.g. a project dashboard:
    ` tag:project status!=done sort:due show:status,due `.

## Search syntax

Words must all match (prefix match); `"exact phrase"`; filters `tag:project` (includes nested tags)
and `path:Projects` (folder). `search` returns 20 results by default (`limit`, at most 100); pass
`offset` for the next page.

## Queries

`query` (CLI: `mosaic query …`) finds notes by structure instead of words. Terms are combined with AND;
uppercase `OR` separates alternative groups (`tag:work status=active OR tag:idea priority>2`):

| Term | Meaning |
|---|---|
| `tag:project`, `tag:a\|b` | Has the tag (nested tags count: `tag:area` matches `#area/work`) |
| `folder:Projects` | Anywhere under the folder |
| `kind:markdown`, `kind:canvas` | File kind |
| `links-to:Note` / `linked-from:Note` | Links to that note / is linked from it |
| `has:due` | The frontmatter field is set |
| `status=active`, `status!=done`, `priority>2`, `due<=today+7`, `title~draft` | Compare a field (`~` = contains). Fields: frontmatter keys plus `title`, `name`, `path`, `folder`, `tags`, `modified` |
| `-tag:done`, `-has:due`, `-folder:Archive` | Negate a filter |
| `sort:due`, `sort:-modified` | Order (`-` = descending; notes without the field go last) |
| `limit:20`, `show:status,owner` | How many (default 100) and which columns to show |
| other words | Full-text search, as in `search` |

Values: `a|b` matches either; list fields (`tags: [a, b]`, `owners: […]`) match if any item does; dates as
`2026-10-02`, `today`, `today-7`, compared by day; numbers as numbers; other text ignoring case. Quote
values with spaces: `status="in progress"`. The result lists each note's path, title, modified time, tags
and full frontmatter, plus `columns` (the fields worth showing) and `total` (matches before `limit`).
The person can save a query in Bookmarks; agents can do the same with `add_bookmark` and a
`query:<query>` value.

**Days.** `tasks_by_day` (CLI: `mosaic days [from] [to]`) gives the person's calendar: for each day, its
daily note (any note named after its date, like `Daily/2026-10-04.md`) with that note's tasks, plus tasks in
other notes due that day (`📅 2026-10-04`), and `overdue` dated tasks. `carry_over` (CLI: `mosaic carry-over
[day]`) moves the open tasks of the last daily note into the day's note with their open subtasks, and the
old note keeps them as `- [>] task`; the app itself never moves them. `get_daily_note` gives the path of a
day's daily note.

**Tasks.** `task:open` (or `done`, `moved` for `[>]`, `cancelled` for `[-]`, `all`; `task:open|moved` for
several) lists checkbox tasks (`- [ ] text`, subtasks indented under them) instead of notes. Each row then
has a `task`: `line`, `status`, `mark`, `text`, `depth` and `parent` (the line of the task it's nested
under), `due`. Every filter applies per task: first the task's own `text`, `status`, `due` (a
`📅 2026-10-05` on its line, else the note's `due`) and `line`, then its note's fields. `tag:` matches
#tags in the task or the note's frontmatter tags; plain words must appear in the task's text. Examples:
`task:open folder:Daily`, `task:open due<=today sort:due`, `task:open tag:project show:status`. To tick a
task, call `set_task` with the row's `path`, `task.line` and `task.text` and `done: true` (or false to
untick it); it is refused with `conflict` when the line changed since you queried.

**Workflow states.** Each task row also has `task.workflow`: `new`, `blocked`, `in-progress`, `in-qa` or
`done`. Mosaic keeps the state on the task's line as `<!-- mosaic:state=in-progress -->`; `done` is the
ticked checkbox. Move a task with `set_task_workflow`: pass `path`, `task.line`, `task.text` (as
returned, annotation included) and `task.workflow` as `expected_state`, plus the new `state`. Don't
write the annotation by hand.

## Links, aliases and moves

- `list_aliases` lists every frontmatter alias and the note it names, by note path; `[[Alias]]` opens
  that note, and where two notes share an alias, the one whose path sorts first.
- `similar_notes` ranks notes related to a note (links either way, notes linked from the same note,
  shared link targets, links of links, shared tags, the same folder, distinctive shared words), each with
  its first line and the reasons. Notes on the same topic in other words don't rank: compare titles too.
- `list_unlinked_mentions` finds notes that name a note (its title or an alias) in plain text without
  linking to it. `link_mention` turns one into `[[Note]]` (or `[[Note|words]]`) on that line.
- `rename` and `move_files` rewrite links to follow a move. If some notes couldn't be updated (or Mosaic
  stopped half-way), the move shows up in `list_unfinished_renames`; `fix_links` finishes it. Notes it
  can't change are in `failed_links_in`; notes in folders the person reviews are in
  `proposed_links_in`, and the move stays unfinished until the person accepts them and you run
  `fix_links` again. A workflow limited by `may-change` that renames or moves a note gets the same
  result: links in notes outside its folders are proposed, not changed, and listed in
  `proposed_links_in`; the move itself happens.
- `rename_tag` renames a tag in every note, frontmatter `tags` and inline `#tags` alike, with the tags
  nested under it (`project/alpha` follows `project`). When the new name is a tag already in use the two
  merge (`merge` is true) and a note keeps it once. Tags in code, URLs and link targets are not tags and
  stay. Call it with `dry_run` first: it lists the notes and how many tags change in each, without
  writing. Don't patch notes one by one for this. Notes you may not change are in `skipped` with the
  reason; notes in folders the person reviews are in `proposed`. `operation` in the result undoes the
  whole rename with `undo_operation`.
- `replace_in_files` finds and replaces text in every Markdown and plain-text file (`.txt`, `.log`,
  CSV, JSON, YAML, HTML, Graphviz and code files; never canvases, drawings or binary files), or only
  under `path` (a folder or one file) or in notes with `tag`. It is a text tool: frontmatter, code
  and link targets are text and change too, and links to a note are not rewritten when you replace
  its name in other notes' text. `find` is plain text in any case unless `match_case`; `whole_word`
  keeps it from matching inside a longer word. With `regex`, `find` is a Rust regex (no look-around,
  no back-references; `^` and `$` are line ends) and `replace` may use `$1`, `${name}`, `\n` and `\t`
  (`$$` for a dollar sign). Always call it with `dry_run` first and read the lines it lists (`line:
  before[-old-]{+new+}after`): narrow `find` or the scope until only what you mean changes, because
  the real call takes no list of exceptions. For one file, or when some matches must stay, use
  `patch_file`. An empty `replace` deletes each match. `skipped` lists files left alone with the
  reason (one the replace would make larger than 2 MB, or a JSON file it would break, is among them),
  `proposed` those waiting for review, `unsearched` counts files too large to search (over
  2 MB), and `capped` says a call stopped at 5,000 replacements: call it again. `operation` undoes the
  whole replace with `undo_operation`.

## History and undo

`file_history` lists the versions Mosaic kept of a file; `read_version` shows one without restoring it,
and `restore_version` puts it back. `list_ai_activity` is the person's AI activity log: changes made by
agents and the command line, newest first; with `since` (a date like `2026-10-04`, from its start in
local time, or an RFC 3339 time), only those made at or after it. `undo_change` reverses one of them (an edit, a new file, a
deletion or a move). Undoing is a change like any other: in a folder the person reviews, or outside the
folders you may change, it becomes a proposal. It is refused with `conflict` when the file changed
again since. A tag rename or a replace is one entry there, with `operation` (`id`, `summary`, how many `changes`):
`undo_operation` with that id puts every note it changed back in one call, skipping (and listing) those
that changed again since; its own `operation` redoes it. `delete_file` moves a file or folder to the Trash and returns
an `operation` too: `undo_operation` brings back everything it moved (text and attachments, empty
folders included), or nothing with `already_exists` when something has one of those names again.
Redoing that undo moves them to the Trash again, except files edited since they came back, which stay
and are listed in `skipped`.
`operation` is null when there was too much to keep (over 500 files or 50 MB, a file over 2 MB, or
hidden files in the folder): it is then only in the person's Trash.

## Search index

`search`, `query`, backlinks, tags and mentions use an index of the vault. `get_index_health` says
whether it is `healthy`, `rebuilding` or `degraded`. If results look out of date, `rebuild_index`
re-reads every file (slow in a large vault); it changes no notes.
