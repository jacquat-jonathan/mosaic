# Mosaic

A local-first knowledge base for macOS: very readable for humans, very accessible for AI.

Mosaic opens any folder of plain files (including an existing **Obsidian vault**) and lets you
write, link and visualise your notes: Markdown with live preview, canvases, drawings, charts,
diagrams, HTML pages, PDFs, audio, video and data files. AI agents (Claude Code, Claude Desktop, any shell agent)
get the same abilities through an **MCP server** and a **`mosaic` command-line tool**, and whatever
they change appears in the app within a second.

Everything stays on your disk. Notes and attachments remain ordinary files; independent planning data
uses a per-vault SQLite database under `.mosaic/`. There is no telemetry and no vault upload. Mosaic
goes online only in these cases:

- **Updates:** it reads GitHub Releases at launch and once a day (turn this off in **Settings › About & updates**),
  and when you click **Check for updates**. Nothing is downloaded until you choose to
  install, unless you turn on automatic downloads.
- **Subscribed calendars:** while the Calendar is open, it checks every 5 minutes and when you return
  to the window, and downloads each calendar you subscribed to once that calendar's refresh interval
  (30 minutes unless you change it) has passed.
- **Calendar accounts:** only if you connect one. Mosaic then talks to that account's calendar
  server (and, for Google or Outlook, to Google's or Microsoft's sign-in service) shortly after it starts, every 15 minutes,
  and a few seconds after you change a synced event. A server that asks Mosaic to wait is left alone
  until then.
- **Claude:** chats and workflows run Claude Code, which uses its own connection to Anthropic.
  Scheduled and event-triggered workflows do this in the background when they run. A workflow can use
  the web only when you tick **Can use the web**.

- **HTML previews:** a page you preview loads resources from internet origins only after you allow
  them for that page (or turn on internet access for HTML previews in the vault's settings).

Links you click open in your browser.

## Getting started

1. [Download the latest release](https://github.com/jacquat-jonathan/mosaic/releases/latest), open its universal `.dmg`, and drag **Mosaic.app** into **Applications**. No build tools are needed.
2. Open Mosaic and pick a folder: an existing Obsidian vault works as it is, or create a new one.
3. Optional: **AI › Connections** connects Claude Code or Claude Desktop. Notes work without AI.
4. To get new versions: **Settings › About & updates › Check for updates** (see [Update](#update)).

## Features

- **Markdown live preview:** formatting renders as you type; wikilinks `[[…]]`, embeds `![[…]]`,
  frontmatter properties, tags, tasks, tables, KaTeX math, and Mermaid, Graphviz and Vega-Lite
  blocks. Type `/` on an empty line to insert headings, lists, tables, code or diagrams.
  Tables fill the page width; drag a column boundary to trade width with the neighboring column.
  Widths are saved in the note as a hidden comment above the table. Hover any block for a `+`
  (add a block below) and a handle to drag it, a heading with its section and a list item with its
  nested items.
- **Visuals:** JSON Canvas boards (`.canvas`, Obsidian's format), Excalidraw drawings
  (`.excalidraw`), charts (`.vl.json`) and graphs (`.dot`).
- **Other files:** sandboxed HTML preview and source editing, with separate per-vault script/internet
  defaults and per-page session overrides; a PDF viewer, an audio and video player (MP3, M4A,
  AAC, WAV, AIFF, FLAC, Ogg, Opus, MP4, M4V, MOV, WebM; streamed, so large videos open at once,
  and embeddable in notes like images), an editable CSV/TSV table, and a syntax-highlighted
  editor for JSON, YAML, code and text.
- **Navigation:** a left bar you can reorder and trim, with Files, Find and AI sidebars and Board,
  To-do list, Calendar, Graph view and Notifications buttons; full-text search (`tag:`, `path:`,
  `"phrases"`) that also finds the text of PDFs and opens them at the matching page (results load 100 at a time as you scroll, up to 10,000), bookmarks, tags, the ⌘O quick switcher and the ⌘P command palette. Notes and feature
  views share tabs and split panes; resizable context panels follow the active item.
- **A note in its own window:** **File › Open in New Window** (⇧⌘O, or right-click a tab or a file)
  moves a note, or any file Mosaic can show, out of the tabs into a window of its own: put it on
  another screen or beside another app. The window shows that one file, saves like a tab, and
  follows the file when it is renamed or moved. Opening the note again brings its window to the
  front; links and searches you start there open in the main window, and chats and workflows are
  started from the main window. ⌘W closes it. Note windows aren't reopened the next time Mosaic
  starts.
- **Plan:** an independent epic-swimlane Board and month/week/day Calendar. Drag planner cards between
  New, Blocked, In progress, In QA and Done, or see them as bars on a timeline with their dependencies;
  open an epic as a canvas of live task cards; schedule multiple work sessions, create recurring local
  events (change or delete one occurrence, that one and the following ones, or the entire series),
  import/export `.ics`, and add read-only iCalendar overlays. Existing Markdown checkboxes stay
  separate from planner tasks. Each Board column can have a work-in-progress limit, shared by
  everyone who opens the vault: its header shows `3 / 5`, and says **Full** or **Over limit**
  (moving a card in is never blocked). Both work without a mouse: see
  [Calendar and Board from the keyboard](#calendar-and-board-from-the-keyboard).
- **Calendar accounts (two-way sync):** connect iCloud, Fastmail, Nextcloud or another CalDAV
  server with an app password, or Google Calendar or Outlook / Microsoft 365 with a sign-in in your
  browser, in **Settings › Calendar accounts**. Outlook calendars start read-only in Mosaic until
  the first-run checks have passed. You see what a first sync would bring in before anything is
  imported, and choose which calendars sync. Changes go both ways; events with guests or organized
  by someone else stay read-only, and a sync that would delete a large part of a calendar stops and
  asks first. Passwords and sign-ins stay in this Mac's Keychain, so a vault opened on another Mac
  asks you to reconnect each account once (its calendars and events are kept, nothing is imported
  twice). Not yet tried against a real account: see [Connect a calendar](docs/CONNECT_A_CALENDAR.md).
- **AI workspace:** automatically saved chats per vault, model choices and attachments; manual,
  scheduled or note-created-event workflows with a guided setup, per-workflow models, allowed
  folders, pause controls, safe event chains and run details. Run a workflow on a note, selected text
  or a Board task from its menu. **All runs** lists the latest results (replies, notes written,
  changes waiting for review) with an unread badge; start from a ready-made workflow or one you saved
  yourself.
- **File tree:** drag and drop to move (links follow), ⌘/⇧-click multi-selection, and a right-click
  menu to duplicate, move, copy links or paths and reveal in Finder. Click the vault name to switch
  between recent vaults or create a new one.
- **Import from Finder:** drop files or folders onto the tree to copy them in; drop images into a
  note or onto a canvas to copy them next to it and embed them. Nothing is ever overwritten.
- **Everyday notes:** daily notes from a template (⌘⇧D), paste images straight into a note, unlinked
  mentions with a one-click link, similar notes (by links, tags, folder and shared words) in a note's details, saved searches and structured queries in Bookmarks, a canvas from selected notes.
- **Rename or merge tags:** in Tags, rename a tag in every note at once (its `tags` property and its
  text, nested tags included), or merge it into another by giving it that tag's name. A preview says
  what will change first, notes that changed meanwhile are skipped and named, and one Undo puts
  everything back.
- **Find and replace across the vault:** **Replace** under the search field (⌘⇧H, or **Replace in
  vault…** in the ⌘P command palette) replaces text in every note at once. It lists each change
  first, on its line, with what goes struck out and what comes in its place, and a checkbox for each
  change and each file; nothing is written until you press **Replace … in … notes…** and confirm.
  - *What it searches:* Markdown notes and the other plain-text files Mosaic edits (`.txt`, `.log`,
    CSV/TSV, JSON and the charts stored as JSON, YAML, HTML, Graphviz and code files). Never
    canvases, drawings, PDFs, images or other binary files, never Mosaic's own data, and never
    hidden files or folders. Files over 2 MB are left out and counted. `tag:x` and `path:folder` in the search field narrow it, as
    they do a search.
  - *What it matches:* the exact text of the search field, in any case; **Match case** and **Whole
    word** narrow it. Frontmatter, code blocks and links are text like the rest and are replaced
    too, which is why every change is shown: clear the box of one you want to keep. Replacing text
    inside a `[[link]]` changes that link like any other text; links are not otherwise rewritten
    (renaming the note is what makes links follow), and backlinks and search catch up as after any
    edit.
  - *Regular expressions:* with **Regular expression** on, the search field is a pattern in the
    [Rust `regex` syntax](https://docs.rs/regex/latest/regex/#syntax), which always runs in time
    proportional to the text, so no pattern can hang Mosaic; in exchange it has no look-around and
    no back-references. `^` and `$` are the ends of a line. In the replacement, `$1` or `${1}` is
    what the first group matched, `${name}` a named group (`(?P<name>…)`), `\n` a new line, `\t` a
    tab and `$$` a dollar sign. Without the option the replacement is taken as typed: `$1`, `\n` and
    `&` mean nothing special. A pattern that can't run, or that could match nothing at all (`a*`),
    says so under the fields.
  - *Safety:* a note that changed after the list was made is skipped and named, never overwritten.
    Line endings, a final newline and a byte-order mark stay as they were; a JSON file the replace
    would break is skipped. An empty replacement removes each match, and the confirmation says so.
    One replace makes at most 5,000 changes: with more, the first 5,000 are listed, and the rest
    after you replace those or narrow the search. A long search or replace shows how far it is and
    can be stopped; what was already replaced then stays, as one step. **Undo** in the message that
    follows puts every note back at once.
- **Note templates:** Settings › Templates manages a per-vault Templates folder and inherited folder
  defaults. Every New note action offers Name, Folder and Template with a preview; choose a different
  template or Blank for that note. Markdown starters for meetings, retros, projects, analysis and
  brainstorming are opt-in. `{{title}}`, `{{date}}`, `{{time}}` and `{{weekday}}` are filled at creation.
- **History and undo:** every change keeps a version (right-click › File history…), and the AI activity
  tab lists what agents changed, with Undo.
- **Safe editing:** deletes go to the macOS Trash, and the message that says so has **Undo** (⌘Z in
  the file tree too), which puts the files back where they were, with their history. A deletion too
  large to keep (over 500 files or 50 MB, a file over 2 MB, or a folder with hidden files) is only in
  the Trash, and the message says so. Renames update links everywhere. When a file
  changes on disk while you're editing it, Mosaic asks you what to do instead of overwriting.

### Calendar and Board from the keyboard

Tab stops once on the Calendar's grid and once per Board column; the arrow keys move inside. Every
keyboard move is announced to screen readers. The same tables are in **Settings › Shortcuts**
(**Help › Keyboard Shortcuts**), where the ⌘ shortcuts of commands can also be changed.

In the Calendar, with the focus in the grid:

| Key | What it does |
| --- | --- |
| ← → ↑ ↓ | Move between days and hours; ↑ from the first hour reaches the all-day row |
| Home / End | First or last hour of the day; Monday or Friday in Month view |
| Page Up / Page Down | Four hours earlier or later; the previous or next month in Month view |
| T | Go to today |
| ↵ or N | New event at the focused hour. In Month view ↵ opens the day and N starts an event on it |
| ⇧↑ / ⇧↓ | Stretch the selection before ↵, to set how long the event lasts |
| Tab | Go from the focused day to its events and work sessions |

On a focused event or work session:

| Key | What it does |
| --- | --- |
| ⌥← / ⌥→ | Move it a day earlier or later |
| ⌥↑ / ⌥↓ | Move it 15 minutes earlier or later; a week in Month view |
| ⇧⌥↑ / ⇧⌥↓ | End it 15 minutes earlier or later (Week and Day view) |
| ↵ | Open it |
| ⌫ or Delete | Delete it, after asking |
| Esc | Go back to its day or hour |

One day of a repeating event moves alone, as when it is dragged. Subscribed calendars are read-only:
their events can be focused and opened, and Mosaic says why they don't move.

On the Board, with the focus on a card:

| Key | What it does |
| --- | --- |
| ↑ ↓ | Previous or next card of the column, then of the epic above or below |
| ← → | Nearest card of the column to the left or right |
| Home / End | First or last card of the column |
| ↵ or Space | Open the card |
| ⌥↑ / ⌥↓ | Move the card up or down in its column |
| ⌥← / ⌥→ | Move the card to the previous or next status |
| ⇧⌥↑ / ⇧⌥↓ | Move the card to the epic above or below |
| S | **Schedule…**: pick a day and time for a work session, as dragging the card into the Calendar does. Also in the card's menu, and on a task in the Calendar's **Open tasks** |
| ⇧F10 | Open the card's menu |

## Install on a Mac

Mosaic supports **macOS 12+ on Intel and Apple Silicon**, with one universal download.

1. Open the [latest release](https://github.com/jacquat-jonathan/mosaic/releases/latest) and download `Mosaic-<version>-universal.dmg` under Assets.
2. Double-click the DMG. Drag **Mosaic.app** onto its **Applications** shortcut.
3. Eject the disk image, then launch Mosaic from Applications. Choose a notes folder or create a vault.

**First-launch warning.** Mosaic is ad-hoc signed, without a paid Apple Developer ID or Apple
notarization. macOS may say it cannot verify the developer or check the app for malicious software.
If you downloaded it from this repository and trust it, try opening it once, then use **System Settings
› Privacy & Security › Open Anyway** for Mosaic and confirm the app-specific prompt. Wording differs
by macOS version. This approval leaves Gatekeeper enabled for other apps.

A warning that the app **contains malware**, **will damage your computer**, or **is damaged** is not
the routine developer-verification warning: stop, delete that download, and report it. Don't disable
Gatekeeper or run quarantine-removal commands. Mosaic does neither automatically.

For command-line use, **AI › Connections › Install** optionally links the bundled CLI into
`~/.local/bin/mosaic`. Add `~/.local/bin` to your shell's PATH if necessary. The app and AI setup work
without that shortcut; MCP instructions use the absolute bundled executable. Keep a linked or
separately installed `mosaic` at the app's version: workflow run history is stored in a format a
`mosaic` older than the app doesn't read, so an older one shows no runs.

### Build it yourself (developers)

Prerequisites:

- macOS 12 or later.
- Xcode command line tools: `xcode-select --install`.
- Rust: <https://rustup.rs>, or Homebrew `rustup`; the checkout selects `rust-toolchain.toml`.
- Node: the exact version in `.nvmrc` (`nvm install && nvm use`).
- pnpm: `corepack enable pnpm`; `package.json` pins its exact version. See [build inputs](docs/BUILD_INPUTS.md) and [dependency triage](docs/DEPENDENCIES.md).

```sh
git clone https://github.com/jacquat-jonathan/mosaic.git
cd mosaic
scripts/install.sh            # this Mac's architecture
scripts/install.sh --universal  # Apple Silicon + Intel in one app
```

This installs `/Applications/Mosaic.app` and links the `mosaic` command into `~/.local/bin`.

If tools aren't found, ensure your Node/pnpm and Rust installations are on PATH before building.
Downloaded or transferred builds may need the first-launch approval described above.

## Connect AI

Mosaic gives AI tools the same abilities you have in your vault through the `mosaic` MCP server.
It is not a network server: each client starts its own local copy over stdio, with
`/Applications/Mosaic.app/Contents/MacOS/mosaic mcp`.

The easiest setup is in the app: open **AI › Connections**. It shows the commands with the
correct path for your install, adds Mosaic to Claude Desktop for you, lists older registrations
that get in the way, and **Test connection** starts the server the way Claude does and checks
that it answers. To set it up by hand, follow the steps below. If Mosaic.app isn't in
/Applications, use your path instead. **Always use the absolute path**: apps started from the
Dock, including Claude Desktop, don't have your terminal's `PATH`, so a bare `mosaic` isn't found.

The server works on the vault open in Mosaic and follows when you switch vaults, even in sessions
already running. When the app is closed, it uses the last vault you had open. If no vault has
been opened yet, the server still connects, and its tools ask you to open one. It picks the vault
up without a restart.

### Claude Code

Run once, in any terminal:

```sh
claude mcp remove --scope user mosaic >/dev/null 2>&1; claude mcp add --scope user mosaic -- /Applications/Mosaic.app/Contents/MacOS/mosaic mcp
```

`--scope user` makes Mosaic available in **all your projects**, private to you. The first part removes
an older Mosaic registration for all projects, because `claude mcp add` refuses to replace an
existing one and keeps the old entry. Check it with `claude mcp get mosaic` (it should say
`Connected`), or with `/mcp` in a new Claude session.

A registration named `mosaic` in a single project (`--scope local`, or `--scope project` in that
project's `.mcp.json`) takes priority over the one for all projects. In that project, Claude Code
uses the older entry. Connections lists these registrations. To remove one, run this in that project:
`claude mcp remove --scope local mosaic` (or `--scope project`).

**The `mosaic` skill.** Claude Code can also learn how to work in a vault from a skill: the rules
that prevent damage, plus the guide by topic as files it reads only when the work needs them. Until
Claude uses it, the skill costs a session one line. It works with the MCP connection, or with the
`mosaic` command alone. Install it from **AI › Connections › Skill for Claude Code**, or with
`mosaic skill install` (it goes to `~/.claude/skills/mosaic`; **Update** appears when a newer Mosaic
ships a newer guide). It is also the `mosaic` plugin of this repository's marketplace
(`/plugin marketplace add jacquat-jonathan/mosaic`, then `/plugin install mosaic@mosaic`); use one
way or the other, not both. See [plugins/mosaic](plugins/mosaic/README.md).

### Claude Desktop

In **AI › Connections**, quit Claude Desktop, choose **Add Mosaic to Claude Desktop**, then open
Claude Desktop again. Mosaic changes only its own entry, keeping your other servers and settings
as written (a linked file stays a link). The previous file is saved as
`claude_desktop_config.json.bak`, and the file from before Mosaic first changed it as
`claude_desktop_config.json.before-mosaic.bak`. **Remove Mosaic from Claude Desktop** takes only Mosaic's entry
out again, for example after you uninstall or move the app.

To set it up by hand, open Claude Desktop's settings › Developer › **Edit Config**, or edit
`~/Library/Application Support/Claude/claude_desktop_config.json`. Add `mosaic` inside
`mcpServers`, next to any servers already there:

```json
{
  "mcpServers": {
    "mosaic": {
      "command": "/Applications/Mosaic.app/Contents/MacOS/mosaic",
      "args": ["mcp"]
    }
  }
}
```

Then quit Claude Desktop completely (Claude › Quit, not just closing the window) and open it again.
Mosaic shows up under the connectors in the chat box.

### One vault only

To tie a client to one vault, add `--vault "/path/to/vault"` before `mcp` (for example
`… mosaic --vault "/Users/me/Notes" mcp`). The agent is warned when Mosaic shows another vault.
If that folder is moved or renamed, the server still connects, but its tools say the vault can't
be opened until you update the registration.

### Troubleshooting

- **Claude says it can't find Mosaic, or `claude mcp get mosaic` shows `Failed to connect`.** Run
  **Test connection** in AI › Connections, or run the command yourself:
  `/Applications/Mosaic.app/Contents/MacOS/mosaic mcp` should wait silently for input (press
  Ctrl-C to stop it). An error there names the problem.
- **`command not found` / `ENOENT`.** The registration uses a bare `mosaic` or an old path.
  Re-run the setup above with the absolute path.
- **Claude Code still uses an old setup.** Run `claude mcp get mosaic` in the project you work in.
  If it shows `Local config` or `Project config`, remove that registration (see above). If it shows
  `--vault` with a folder that no longer exists, re-run the setup command.
- **Claude Desktop doesn't show Mosaic.** The config file must be valid JSON with a single
  `mcpServers` object. If the file is invalid, Claude Desktop ignores every server in it, and
  Connections says so. Quit and reopen Claude Desktop after each change. Its logs are in
  `~/Library/Logs/Claude/mcp*.log` (`tail -n 50 -f ~/Library/Logs/Claude/mcp*.log`).
- **Tools answer "No Mosaic vault is open yet".** Open or create a vault in Mosaic. The next tool
  call uses it. If notes don't appear as attachable resources, restart the client.
- **Slow first start on a large vault.** The server updates the search index before it answers.
  For a large vault that has never been opened in Mosaic, open it in the app once first. If needed,
  allow Claude Code more time with `MCP_TIMEOUT=60000 claude`.
- **After updating Mosaic**, restart Claude Desktop and start new Claude Code sessions, so they run
  the new server.

### Tools

The server's tools (a test checks this list against the server):

<!-- mcp-tools:start -->
- Guide and settings: `vault_guide`, `get_vault_preferences`, `set_vault_preferences` (folder
  colors included), `get_agent_rules` (read only), `list_agents`.
- Read: `list_files`, `get_daily_note`, `read_file` (whole, one section or a range of lines),
  `read_files` (several at once), `outline`, `search`, `query` (notes by tag, frontmatter field, date or links), `get_backlinks`, `list_tags`, `render` (a PNG of a canvas, so the agent can check
  what it drew).
- Write: `create_file`, `edit_file`, `patch_file`, `append_to_file`, `rename`, `move_files`,
  `copy_file`, `delete_file`, `create_folder`, `import_file`, `rename_tag` (a tag renamed in every
  note, or merged into another; a dry run first says what would change), `replace_in_files` (find
  and replace across the vault's text files, as plain text or a pattern; a dry run first lists
  every change).
- Templates: `list_templates`, `render_template`, `create_note`, `get_template_config`,
  `set_template_config`, `list_template_starters`.
- Links: `list_aliases`, `list_unlinked_mentions`, `link_mention`, `list_unfinished_renames`,
  `fix_links` (finish a move whose links weren't all rewritten), `similar_notes` (notes related by
  links, tags, folder and shared words).
- Search index: `get_index_health`, `rebuild_index`.
- History and review: `file_history`, `read_version`, `restore_version`, `list_ai_activity` (optionally since
  a date or time), `undo_change` (reviewed like any change), `undo_operation` (a whole tag rename, replace or move to the Trash at once),
  `list_proposals`, `withdraw_proposal`.
- Bookmarks: `list_bookmarks`, `add_bookmark`, `remove_bookmark`.
- The app's windows: `get_open_notes` (the notes open in Mosaic's tabs and in windows of their own,
  and the one in front, so "this note" means something), `open_in_app` (show a note in a tab, or
  bring the window it has to the front).
- Markdown tasks: `tasks_by_day`, `carry_over`, `set_task` (tick a checkbox), `set_task_workflow`
  (new, blocked, in progress, in QA, done).
- Planner (revision-safe Board tasks and epics): `get_planner_summary`, `list_planner_activity`
  (the activity feed), `list_planner_epics`, `create_planner_epic`, `update_planner_epic`,
  `archive_planner_epic`, `restore_planner_epic`, `trash_planner_epic`, `list_planner_tasks`,
  `get_planner_task`, `planner_task_history`, `create_planner_task`, `update_planner_task`,
  `move_planner_task`, `complete_planner_task`, `reopen_planner_task`, `archive_planner_task`,
  `restore_planner_task`, `trash_planner_task`, `set_planner_task_reminder`,
  `clear_planner_task_reminder`, `add_planner_task_dependency`, `remove_planner_task_dependency`
  (one task waits on another), `set_planner_column_limit` (a Board column's work-in-progress limit;
  `get_planner_summary` lists each column's cards and limit), `export_planner` (the backup as JSON or CSV, returned in pages).
- To-do list (the person's list of what to do next, revision-safe): `list_planner_todos`,
  `add_planner_todo` (text or a Board task, optionally with a reminder), `update_planner_todo`,
  `complete_planner_todo`, `reopen_planner_todo`, `remove_planner_todo`, `move_planner_todo`,
  `set_planner_todo_reminder`, `clear_planner_todo_reminder`.
- Calendar (revision-safe planner events and work sessions): `get_planner_calendar` (a range of days
  with recurrences expanded, work sessions and due Board tasks), `list_planner_events`,
  `create_planner_event`, `update_planner_event`, `archive_planner_event`, `restore_planner_event`,
  `trash_planner_event`, `cancel_planner_event_occurrence`, `replace_planner_event_occurrence`
  (one occurrence of a recurring event, or that one and every later one),
  `list_planner_work_sessions`, `create_planner_work_session`, `update_planner_work_session`,
  `cancel_planner_work_session`, `preview_ical_import`, `import_ical`, `export_ical` (returns the
  iCalendar text).
- Calendar subscriptions (read-only ICS feeds; never return a feed URL): `list_calendar_subscriptions`,
  `add_calendar_subscription`, `update_calendar_subscription`, `remove_calendar_subscription`,
  `refresh_calendar_subscriptions`, `get_calendar_overlay`.
- Workflows (Tessera): `get_tessera_status`, `pause_agents`, `resume_agents`, `pause_agent`,
  `resume_agent`, `run_agent` (queued for the app, under the workflow-chain limit).
<!-- mcp-tools:end -->

Every tool has a title and the standard MCP hints, so a client can say what a call does before it
runs: `readOnlyHint` for tools that only read, `destructiveHint` for tools that remove or overwrite
something (deleting, trashing, replacing content or fields), `idempotentHint` where repeating a call
changes nothing more, and `openWorldHint` for the few that reach the internet or start a workflow.
A test keeps them in step with the app's own list of tools that only read.

**Spending less of the AI's context.** Three things keep Mosaic cheap for an agent to use:

- *The guide comes in parts.* `vault_guide` returns the rules every session needs (about 9 KB
  instead of the whole 45 KB guide) and lists the topics; the agent asks for `notes`, `canvas`,
  `workflows` or `planner` when it gets to that kind of work, or `all`.
- *Reads can be partial.* `read_file` takes a `heading` (one section) or `lines` (`40-80`),
  `read_files` reads several files in one call, and `search` pages with `offset`.
- *A connection can offer fewer tools.* A client loads the description of every tool it is offered
  into each session. `mosaic mcp --tools notes,planner` offers only those groups: `notes` (files,
  links, history: 57 tools, about 38 KB of descriptions), `planner` (Board and to-dos: 35 tools,
  31 KB), `calendar` (events, iCal, subscriptions: 23 tools, 25 KB) and `workflows` (8 tools, 5 KB),
  against 120 tools and 98 KB for everything. The switches under **AI › Connections** add the flag
  to the Claude Code command and to Claude Desktop's entry for you. `vault_guide` is always offered.

Each agent in `Agents/` is also an MCP prompt (`/mosaic:<name>` in Claude Code), and notes are MCP
resources (`mosaic:///Folder/Note.md`). [MCP coverage](docs/MCP_COVERAGE.md) maps every app feature
to its tool, the slice that will add it, or why it stays out of MCP. In AI › Connections you can make
folders read-only for agents or hide them. You can also have agents' changes in a folder
**reviewed**: edits, new files and deletions wait under AI activity until you accept or reject them.
Edits accept an `expected_hash`, so an agent never overwrites a newer edit of yours.

**Command line**

```sh
mosaic search "release plan" tag:project
mosaic read Projects/Plan.md
echo "- follow up with design" | mosaic append Inbox.md
mosaic patch Projects/Plan.md --find "Q3" --replace "Q4"
mosaic rename Ideas.md Archive/Ideas.md   # links follow
mosaic copy Template.md Projects/New.md   # never overwrites
mosaic bookmarks add Projects/Plan.md     # shows up in the app's Bookmarks panel
mosaic --json backlinks Projects/Plan.md
mosaic similar Projects/Plan.md           # related notes, with why
mosaic render Architecture.canvas -o map.png   # a canvas as a picture (or .svg)
mosaic history Projects/Plan.md           # versions Mosaic kept; `mosaic restore <path> <id>` puts one back
mosaic activity                           # what agents changed; `mosaic undo <id>` reverts one
mosaic tags rename draft idea --dry-run   # what renaming #draft would change; without --dry-run it does (a merge if #idea exists)
mosaic replace "Q3" "Q4" --path Projects --dry-run   # each change, line by line; without --dry-run it replaces (also --regex, --case, --word, --tag)
mosaic undo --operation 12                # take a whole replace or tag rename back
mosaic guide                              # conventions for AI agents (docs/AGENTS.md); `mosaic guide canvas` for one topic
mosaic read Projects/Plan.md --heading Risks   # one section; or --lines 40-80
mosaic search "release plan" --offset 20  # the next page of results
mosaic skill install                      # the `mosaic` skill for Claude Code (also: status, remove)
mosaic templates --for Meetings/Retro.md   # templates and the inherited folder default
mosaic template render Meetings/Retro.md  # preview without creating a file
mosaic note create Meetings/Retro.md      # create using its default; --template <path> or --blank to override
mosaic board                              # the Board's open tasks by column; `board add "Write report" --due 2026-12-24`
mosaic board done 1a2b3c4d                # ids can be shortened to their start; also: show, move, reopen, epics
mosaic board limit in-progress 5          # a column's work-in-progress limit (`none` removes it); `mosaic board` shows `2/5`
mosaic todo add Call the bank             # the to-do list; also: done, reopen, remove
mosaic calendar                           # this week's events, scheduled work and due dates
mosaic calendar add Dentist --start "2026-12-21 09:00"   # a date alone is an all-day event; `calendar export -o events.ics`
mosaic index                              # the search index's health; `mosaic index rebuild` starts it over
mosaic links unfinished                   # moves whose links weren't all rewritten; `mosaic links fix <id>`
mosaic open                               # the notes open in the app's tabs and windows; `mosaic open Projects/Plan.md` shows one there
mosaic tools                              # every MCP tool; `mosaic tools set_task` describes one
mosaic call set_task '{"path":"Inbox.md","line":4,"text":"follow up","done":true}'   # run any tool
mosaic doctor                             # check versions, the vault, the index and AI connections
mosaic completions zsh > ~/.zfunc/_mosaic # shell completion (bash, zsh, fish, …)
```

The vault is chosen by `--vault`, then `$MOSAIC_VAULT`, then the vault last opened in the app.
CLI and MCP task queries, `days`, and `carry-over` continue to operate on Markdown checkboxes only.
The planner tools, and the `board`, `todo` and `calendar` commands built on them, operate on the
separate Board tasks and calendar events and push external changes into an open Board or Calendar. Every change to an existing task, event or work session requires the
revision returned by the latest read, so concurrent changes fail with a conflict instead of being
overwritten.

## Planner data and recovery

Board and Calendar data live in `<vault>/.mosaic/planner.sqlite3`, so they travel with a closed vault
copy without rewriting notes. Mosaic keeps a pre-migration backup and refuses to silently replace a
database that fails its integrity check. When a valid backup exists, vault opening offers an explicit
planner-only restore; the damaged database is retained for manual recovery and Markdown is untouched.

Board history records planner changes per epic and task. Archive and Trash views retain restorable
items, read-only until restored, together with the subtasks that went with them. Calendar has the same lifecycle for local events. Export the full planner, including lifecycle
state and activity, as JSON or a flat CSV from Board; Calendar exports local events as iCalendar.
Subscription URLs are stored in the macOS Keychain, while disposable feed caches stay outside the vault.
Calendar accounts are listed in the planner database with what they synced; their passwords and
sign-ins are only in the macOS Keychain, so another Mac, or a restored copy of the vault, has to be
connected again ([Connect a calendar](docs/CONNECT_A_CALENDAR.md)).

## Update

When Mosaic opens it checks for a new release (turn this off in **Settings › About & updates**).
If one is found, a dialog shows what's new with **Install now**, **Later** and **Skip this version**,
and an **Update available** badge sits next to the version number in the title bar until you update.

You can also open **Settings › About & updates** (⌘,).

1. **Check for updates** reads public GitHub Releases metadata over HTTPS. Only complete, stable
   universal releases with a valid signed manifest are offered; drafts and prereleases are ignored.
2. **Download update** stages the package in `~/Library/Caches/mosaic/updates` with progress and
   Cancel; a slow connection can take as long as it needs. An embedded Ed25519 public key
   verifies the release manifest, and the download must match its signed size and checksum: that
   signature is what proves the update is genuine. Mosaic then checks the bundle ID, version,
   universal app/CLI architectures and code signature for consistency; the app is ad-hoc signed,
   not with an Apple Developer ID, so these checks alone prove nothing about who built it. At
   restart, the copy being installed must match the verified download file for file. If the newest
   release can't be verified, the newest one that can is offered instead.
3. **Restart to finish** saves your notes, replaces only the installed app, and reopens it. Failed
   swaps roll back; the previous app is retained under a unique hidden `.mosaic-install-*` directory
   beside the installed bundle for recovery. Only the newest such directory is kept; older ones
   are removed at the next launch or install. Your vault, settings, history and CLI/MCP path are preserved.

Install into `/Applications` or your own `~/Applications` first; Mosaic says so before downloading
when it runs from elsewhere. A read-only DMG cannot update itself, and an unwritable Applications folder requires a manual install or your own Applications folder.
macOS may still request app-specific approval; the updater doesn't remove quarantine. Restart
connected MCP clients afterward to load the new executable.

Versions **0.17 and earlier** use the source updater. Download the first binary-update release
manually (or rebuild once); those older apps don't acquire the new updater just by checking.

**Built from source?** Mosaic 0.21 removed the in-app source updater. Update a checkout yourself with
`git pull` and `scripts/install.sh`.

**If an update fails:** inspect the update log in Settings and `~/Library/Logs/Mosaic/update.log`.
Other unexpected failures (Mosaic, the CLI and the MCP server) are logged to
`~/Library/Logs/Mosaic/mosaic.log`, one JSON line each; attach it when you report a problem.
Corrupt packages or signature failures never replace the app. An interrupted download is safe to retry.
For manual recovery, copy the retained `Previous.app` back to `Mosaic.app` after quitting Mosaic.

## Personalize Mosaic

Settings contains Appearance (local note/code fonts, size, width, spacing, heading scale, accent, custom CSS,
interface scale/density and preview), Editor (spellcheck and its language, source line numbers, Trash
confirmation), Vault folders (with **Backup**, see [recovery](#planner-data-and-recovery)), Templates, Calendar & links, Calendar accounts, Workspace, Shortcuts, and About. Search by a
setting's name. Each field can return to its default; section resets ask first and explain their scope.

Spelling is checked in the language macOS detects in each text (**Automatic**). If it guesses wrong, for
example because you write in several languages, Settings › Editor & files › **Spelling language** picks one
of the languages your Mac's spell checker offers; it applies in every window, quick capture included.

Settings › Workspace › **Language** shows Mosaic's windows and menus in English (the default), Deutsch,
Français or Italiano. The three translations are previews, labelled so in the list, until a native speaker
has read them. Changing it saves your notes and reloads every window. Parts macOS draws (open and save
panels) follow the Mac's language, and your notes, error details from Mosaic's core, the command line, the
AI tools and these docs stay in English. Translating: [docs/TRANSLATION.md](docs/TRANSLATION.md).

App-wide preferences include appearance, week start, link opening, startup and sidebar defaults.
Vault-specific preferences include agents/daily/template folders, new-note and attachment destinations,
daily filenames, generated link syntax, folder colors and startup note. Folder changes affect future
creation/discovery only; they never migrate files. Missing paths can be selected again or explicitly created.
Daily names support `YYYY-MM-DD`, `DD-MM-YYYY` and `YYYYMMDD`, while legacy ISO notes remain recognized.
Date placeholders and task due dates stay ISO. Duplicate daily dates are reported, never overwritten.
Shared vault preferences are readable with `mosaic preferences` and MCP `get_vault_preferences`; agents
can change them (except the agents folder and HTML preview permissions) and the template defaults over
MCP, and can read but never change the folder rules for agents.

Workflow creation/editing is one page. Schedules and note-created events can coexist; manual Run now
is always available. **Run on this** chooses whether the workflow appears in the **Run workflow** menu of
notes, selected text and Board tasks (none by default), and can set a question to ask when a person
starts it. Notes in folders hidden from AI can't be used. If the workflow is already running, the new
run waits in Runs, where it can be cancelled. Changes require review by default. Existing agents retain
their identity and custom source fields; saving configures the workflow without running or unpausing it.
**Save as ready-made workflow…** (a workflow's **⋯** menu) keeps a copy in `Agents/Workflow templates/`,
listed under **Yours** in **Start from a ready-made workflow…**; notes there are never run, scheduled or
published as MCP prompts or skills, and shell commands are always saved off. Settings › Vault folders ›
Daily notes › **Use the planning template** creates a daily template with the **Today** and **End of
day** sections the ready-made Morning plan and End of day workflows fill.

### Custom CSS

Settings › Appearance › **Custom CSS** applies a stylesheet of your own on top of the theme, in every
Mosaic window, as you type. It is stored with the other app-wide preferences on this Mac (never in a
vault), up to 200 KB. Nothing in it is loaded from the internet: `@import` and any `url()` that is not
a `data:` URL are left out (Settings shows how many declarations were removed), and Mosaic's
Content-Security-Policy blocks remote files anyway. If the stylesheet has an error that keeps it from
applying, Settings says so and the app looks as it did without it.

**If a stylesheet makes Mosaic hard to use**, choose **View › Turn Off Custom CSS** in the menu bar (or
run "Turn off custom CSS" from the command palette, ⌘P). It turns the stylesheet off without deleting it;
the **Use custom CSS** switch turns it back on.

What you can rely on are the CSS custom properties below and the attributes on the root `<html>`
element: `data-theme` (`light`/`dark`, absent when following the system), `data-color-theme`,
`data-accent` and `data-density` (`comfortable`/`compact`). Class names and the page's structure are
not a supported surface and may change between versions. Mosaic sets the palette and typography
properties on `<html>` itself, so overriding one needs `!important`. The colour tokens in
`ui/src/styles/theme.css` are plain `:root` rules and need no `!important`, except the `--syntax-*`
colours in dark mode: their dark values sit in that file's more specific dark blocks, so add
`!important` to change them there.

| Property | What |
|---|---|
| `--bg`, `--bg-side`, `--fg`, `--muted`, `--faint`, `--border`, `--accent` | Palette: page, sidebar, text, secondary and faint text, lines, accent |
| `--danger`, `--success`, `--warn-bg`, `--err-bg`, `--selection` | Status colours and the text selection |
| `--font-text`, `--font-mono` | Note font and code font |
| `--note-size`, `--note-leading`, `--note-width`, `--heading-scale` | Note text size, line spacing, text column width and heading scale |
| `--mds-*` (in `ui/src/design-system/tokens.css`) | Controls in Settings, dialogs and menus: spacing, radii, text sizes, colours |
| `--syntax-*`, `--callout-*`, `--mark-bg`, `--highlight-bg`, `--tag-bg`, `--folder-*`, `--status-*`, `--paper` and the others in `ui/src/styles/theme.css` | Code colours, callouts, highlights, tags, folder and task-status colours, the white page behind HTML, PDF and print previews |

```css
/* A warmer page and a serif for notes, whatever the theme. */
:root {
  --bg: #fbf7ef !important;
  --font-text: "Iowan Old Style", Georgia, serif !important;
}

/* Only in dark mode: a softer accent. */
:root[data-theme="dark"] { /* set when Theme is Dark rather than System */
  --accent: #9ab8ff !important;
}

/* Rounder controls in Settings and dialogs. */
.mosaic-ds {
  --mds-radius-control: 10px;
  --mds-radius-dialog: 18px;
}
```

## Develop

```sh
pnpm install --frozen-lockfile
pnpm dev               # run the app with hot reload
scripts/check.sh       # formatting, lint, Rust/Vitest tests, and Chrome + WebKit user workflows
pnpm coverage          # all-source Rust/UI reports; CI enforces the current coverage floors
scripts/bench.sh       # search/index performance budgets (5,000 notes)
pnpm --dir ui format   # format the UI with Biome
pnpm --dir ui dev      # UI only, in a browser, against an in-memory mock vault
```

The browser workflows use the in-memory mock vault; they cover user-visible UI behavior but not the
packaged Tauri process or real disk. Rust integration tests cover the core, CLI/MCP and filesystem
watchers. Install the optional local test browser once with `pnpm --dir ui exec playwright install webkit`.
Install coverage support with `cargo install cargo-llvm-cov --locked --version 0.9.1`; reports are
written to `coverage/rust.lcov` and `ui/coverage/`. The [coverage policy](docs/COVERAGE.md)
defines unit-only versus merged floors, domain/changed-line reports and CI timing evidence.

PR/main CI runs **UI checks** (TypeScript, Biome and unit/component tests) alongside four
**E2E** jobs: two Chrome shards on Linux and two WebKit shards on macOS. **UI coverage** waits for all of them,
merges their Istanbul coverage maps and enforces the combined coverage floors. Each shard has
its own status, duration and failure diagnostics in GitHub Actions. Local `pnpm --dir ui coverage`
still runs the complete unit/browser suite and coverage gate in one command.

Layout:

| Path | What |
|---|---|
| `crates/mosaic-core` | All vault logic: file access, parser, link resolution, SQLite FTS5 index, watcher, API |
| `crates/mosaic-cli` | The `mosaic` binary: CLI plus `mosaic mcp` |
| `src-tauri` | The desktop app shell (thin commands over the core) |
| `ui` | React + TypeScript UI (CodeMirror 6, React Flow, Excalidraw, Mermaid, Vega-Lite, Graphviz, pdf.js) |
| `docs/AGENTS.md` | Guide for AI agents, also served by the MCP server |
| `docs/MCP_COVERAGE.md` | Which app features MCP covers, plans or excludes (checked by a test) |
| `docs/STATE_OWNERSHIP.md` | Where each kind of state lives, its key, and what survives a move, copy, sync or backup |
| `docs/PLAN.md` | Implementation plan and milestones |
| `docs/REFACTORING.md` | Ranked refactoring steps, with evidence and order, and their status |

**Releasing.** Follow the [release runbook](docs/RELEASING.md) for normal releases and failed-release
recovery. `scripts/release.sh <new-version>` creates the version bump, dated notes, `Release <version>`
commit, and local annotated tag. Push the release branch without tags, merge its PR after checks pass,
then publish the tag on that exact release commit. The protected `release` environment signs and
publishes the complete assets after approval. A tag alone is not a downloadable release.

For a portable recovery bundle, use **Settings › Vault folders › Backup** in the app, or
`mosaic --vault /path/to/vault backup create /backup/new-bundle`.
`mosaic backup restore /backup/new-bundle /new/vault` validates and previews without writing;
add `--apply` to restore. Private history/settings require `--include-private-state` on both commands.
Calendars require reconnection.

Encryption is optional. A bundle is an unencrypted folder unless you ask for encryption: the
**Encrypt with a passphrase** switch in the app, or `--encrypt` with a file name ending in
`.mosaic-backup.age`. An encrypted bundle is one file in the open [age](https://age-encryption.org/v1)
format, so the standard `age` tool can open it even without Mosaic. Everything in it is encrypted:
notes, attachments, their names and sizes, the planner and the manifest. The passphrase (at least 12
characters) is typed in the app's dialog or on the terminal, never passed as an argument, never
stored and never given to an AI tool; **if you lose it the backup cannot be recovered**. The vault
itself is not encrypted, nor are the safety copies Mosaic keeps beside its own planner database
inside the vault. See the [recovery guide](docs/RECOVERY.md) for the persistence matrix, privacy
choices, encryption details, recovery without Mosaic and a restore drill, and
[state ownership](docs/STATE_OWNERSHIP.md) for where every store lives and what a move, copy or
synced folder does to it.

The search index lives in `~/Library/Caches/mosaic/` and is rebuilt automatically. Undo history and
pending AI proposals live in `~/Library/Application Support/dev.jona.mosaic/vaults/<vault-id>/`, keyed
by the id in the vault's `.mosaic/vault.json`, so they follow a moved or renamed vault (a copied vault
gets a new id). Mosaic writes your ordinary content plus app-owned per-vault metadata under `.mosaic/`; agents should use documented
file tools and never edit that internal directory directly.
