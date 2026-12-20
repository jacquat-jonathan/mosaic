# Working with a Mosaic vault (guide for AI agents)

A Mosaic vault is a plain folder of files, compatible with Obsidian. Humans read and edit it in the
Mosaic app; you read and edit it through the `mosaic` MCP tools or the `mosaic` CLI. Everything you
write shows up in the app within a second.

## Ground rules

- **Paths are vault-relative** and use `/` (`Projects/Plan.md`). Never absolute, never `..`.
  Hidden folders (`.obsidian/`, `.git/`) are not part of the vault.
- **Read before you change.** `outline` gives a cheap overview (title, headings, links, backlinks);
  `read` returns the full content and its `hash`. For a long note, read one part: `read_file` with
  `heading` (one section, as `outline` names it) or `lines` (`40-80`); the `hash` is still the whole
  file's. `read_files` reads several files in one call.
- **Edit surgically.** Prefer `patch` (replace one exact, unique snippet) or `append` over rewriting
  a whole file. Pass the `hash` you read as `expected_hash` so you never overwrite a human's newer
  edits — on a `conflict` error, read again and redo your change.
- **Structured files are checked on write.** A `.canvas`, `.excalidraw`, `.vl.json` or `.json` that
  doesn't parse (or a canvas card missing `id`, `type`, `x`/`y`/`width`/`height` or its `text`/`file`/
  `url`, or an edge pointing to a missing node) is refused with an `invalid` error saying what's wrong;
  nothing is written. Fix the content and try again.
- **Every change is kept.** Mosaic stores a version of each file you change (and shows the human what
  you did, under your client's name, with an Undo). If you overwrite something by mistake, find the
  earlier version with `file_history` and put it back with `restore_version`.
- **Some folders may be off limits.** The person can make folders read-only for you (changes fail with
  `denied`) or hide them (they don't appear anywhere and read as `not_found`). Don't try to work around it;
  tell them if you need access.
- **Some folders are reviewed.** There, your create, edit, patch, append, restore, delete, task, link and undo calls succeed
  but don't change the file: the result has a `review` id (a proposal) and a note saying so. The person
  sees the change as a diff in the app and accepts or rejects it. Until then, your reads of that file show
  your proposal and your next edits build on it, so a multi-step change is reviewed as one. File renames
  and binary additions become proposals too; folder moves are still refused. `list_proposals` shows what's pending and the person's
  decisions (a rejection may carry a reason: read it and adapt; `undone` means they accepted it, then
  undid it, so the file no longer has your change); `withdraw_proposal` takes one back. Tell
  the person what you proposed and why, since they decide.
- **Files in the configured agents folder (default `Agents/`) are agents, not documents.** A note `Agents/Name.md` or a skill folder
  `Agents/Name/SKILL.md` defines an agent the person made: its frontmatter has `name`, `description`
  and, for Mosaic, `schedule`, `on` (for example `created in Daily/`), `model`, `may-change`
  (folders it may write without review, plus `planner:` if its scheduled runs may change Board
  tasks and calendar items, and `subscriptions:` for calendar subscriptions, which needs `web: true` too; `agents:` is never given to scheduled runs), and `web: true` (its workflow runs may search and fetch
  the web; off by default), `shell: on` (its workflow runs may run shell commands; off by default,
  and a mistake together with `on` events; see Workflows below), `run-on` (what a person can start it on: `note`, `selection`, `task`, one or a list; it then
  appears in that kind's menu and nowhere else; unknown values are ignored) and `ask` (a question put to the person only when they start it by hand,
  never in scheduled or event runs; their reply reaches the run); the body is its instructions. `on` can be one event or a
  list and may coexist with `schedule` (its folder matches whatever its case); a frontmatter Mosaic can't read, or a
  list where text belongs, stops the workflow with an error in Workflows instead of silently dropping its settings; automatic workflows run only while Mosaic is open, and only
  once the person has allowed that definition, exactly as it is, on this Mac (a changed definition
  waits for them again; their own edits in Mosaic count as allowed). Your changes to anything in
  the agents folder, and to the vault's root `CLAUDE.md`, are always proposed for the person's
  review, whatever `may-change` says. When the
  person points you at one, or names an agent, **act
  as that agent**: follow its instructions for this task. `list_agents` lists them; each is also an MCP
  prompt (in Claude Code: `/mosaic:<name>`), and Mosaic mirrors them into the vault's
  `.claude/skills/`, so Claude Code started in the vault has them as skills. Edit an agent in `Agents/`,
  never its mirror.
- **Vault preferences are shared with CLI/MCP.** Read `get_vault_preferences` (CLI: `mosaic preferences`).
  When the person asks, change them with `set_vault_preferences` (pass only the keys to change and
  the `revision` you read; folder colors use the presets red, orange, green, blue, purple). Template
  defaults work the same way with `get_template_config` and `set_template_config`;
  `list_template_starters` shows the starter templates. The agents folder, HTML preview permissions
  and the folder rules (`get_agent_rules`, read only) stay the person's. While a folder with a rule
  is missing (renamed or moved outside Mosaic), every request is refused until the person fixes the
  rule in Settings › AI. The daily, new-note and
  attachment folders can only point where you could change files directly (not the agents folder,
  a read-only folder, one under review or outside your `may-change`). A workflow limited to
  certain folders may change these settings only with `settings:` in its `may-change`. Settings may change the agents folder, daily-note
  folder and file-name format without moving files. Discover agents with `list_agents`, not a
  hard-coded `Agents/` listing. Daily formats are `YYYY-MM-DD`, `DD-MM-YYYY` or `YYYYMMDD`; legacy
  ISO daily names remain recognized, while due dates and date placeholders always use ISO. Two
  notes representing the same date are an error to repair, never a reason to overwrite either.
- **Find notes by their properties with `query`** rather than reading many files: see "Queries" below.
- **Planner data is app-owned.** Board tasks, epics, work sessions and local events are separate from
  Markdown checkboxes and live under `.mosaic/`. CLI/MCP `task:` queries, `tasks_by_day` and
  `carry_over` operate only on Markdown tasks. Use the `*_planner_task` tools for Board tasks and
  the `*_planner_epic` tools for their epics; never inspect or edit `.mosaic/planner.sqlite3` directly,
  and do not imply that changing a checkbox changes an independent planner item.
- **Several files at once:** `move_files` moves a list into one folder in a single call; `import_file`
  adds an image or other binary file from base64 (never overwrites).
- **Deleting is safe but visible:** files go to the macOS Trash.
- **Renaming updates links** in every other note automatically (use `rename`, not delete + create).
- **Duplicate with `copy`** (any file, including images); it never overwrites an existing file.
- **Bookmarks** are the human's shortlist in the app's sidebar (`list_bookmarks`, `add_bookmark`,
  `remove_bookmark`). Bookmark something only when asked or when it is clearly the place to look
  next (e.g. a report you just wrote). They follow renames.
- **What the person is looking at.** `get_open_notes` lists the notes open in Mosaic's tabs and
  windows (`in_own_window`: those in a window of their own) and the one in front: use it when they
  say "this note". `open_in_app` shows a note in a tab, or brings the window it has to the front;
  use it when they ask to see or open something, not after every edit. Both need Mosaic open on the vault and
  change no file; notes in folders hidden from you are never listed. (CLI: `mosaic open`.)
- Keep files human-readable: short paragraphs, headings, lists. Don't reformat content you didn't change.

## File types

| Kind | Extension | Notes |
|---|---|---|
| Note | `.md` | Markdown + Obsidian syntax (below). The default for text. |
| Canvas | `.canvas` | JSON Canvas board of cards and arrows (below). |
| Drawing | `.excalidraw` | Excalidraw JSON; prefer a canvas or a Mermaid/Graphviz diagram when you generate visuals. |
| Chart | `.vl.json` | A Vega-Lite spec. |
| Graph | `.dot` | Graphviz DOT source. |
| Data | `.csv`, `.json`, `.yaml` | Shown as tables / highlighted source. |
| Web page | `.html` | Sandboxed preview. Scripts and internet are off by default; the person can set vault defaults or override a page for the current session. |
| Other | images, `.pdf`, code | Images/PDFs can be embedded in notes. |
