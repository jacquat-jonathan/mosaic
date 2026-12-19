---
name: mosaic
description: Work in the person's Mosaic vault (their local notes app, an Obsidian-compatible folder) - read, search, write and reorganise notes, canvases and charts, Board tasks, to-dos and calendar items, through the mosaic MCP tools or the mosaic command line. Use when the person mentions Mosaic, "my vault" or "my notes", asks to capture, find or update a note, task or event there, or when the folder you are working in is a Mosaic vault.
---

<!-- mosaic-skill: written by Mosaic, replaced when Mosaic updates it. -->

# Working in a Mosaic vault

A Mosaic vault is a plain folder of files (Markdown notes, canvases, charts, data) that the person
reads and edits in the Mosaic app. What you write shows up there within a second, under your name,
with an Undo.

## Reach the vault through Mosaic

1. **MCP tools, when connected.** If tools named `mcp__mosaic__…` are available, use them.
2. **Otherwise the `mosaic` command line.** `mosaic --help` lists the commands; add `--json` for
   structured output. It works on the vault open in the app, or on `--vault <folder>`.
   If the command is missing, the person installs it from Mosaic › AI › Connections.
3. **Not your own file tools.** Reading with them is harmless, but write through Mosaic: that is
   what keeps each change in the file's history, rewrites links when a note is renamed, checks
   canvases before they are saved, and respects the folders the person made read-only, hidden or
   reviewed. Never open or edit anything under `.mosaic/`.

## Rules that prevent damage

- Paths are vault-relative with `/` (`Projects/Plan.md`): never absolute, never `..`.
- Read before you change. An outline is cheap; one section or a few lines of a long note is
  cheaper than the whole (`read_file` with `heading` or `lines`; `mosaic read --heading`).
- Change the smallest part: patch one exact snippet or append, and pass the `hash` you read as
  `expected_hash`. On a `conflict`, read again and redo the change; never overwrite.
- A write in a reviewed folder succeeds as a proposal (`review` in the result) that the person
  accepts or rejects. Tell them what you proposed and why.
- `denied` and `not_found` on a folder the person protected or hid are final: say so, don't work
  around it.
- Rename with `rename` (links follow), never delete and recreate. Deleted files go to the Trash.
- Board tasks, to-dos and calendar items are not Markdown checkboxes: they have their own tools
  and commands.

## Read the part of the guide your work needs

The files in `reference/` are Mosaic's guide for agents. Read `rules.md` once, then the one for
the kind of work in front of you.

| Before you… | Read |
|---|---|
| do anything in the vault | [reference/rules.md](reference/rules.md) |
| write or reorganise notes; use templates, search or query syntax, links, history | [reference/notes.md](reference/notes.md) |
| create or edit a `.canvas` board or a `.vl.json` chart | [reference/canvas.md](reference/canvas.md) |
| create, change or run agents and workflows | [reference/workflows.md](reference/workflows.md) |
| work with Board tasks, to-dos, epics, the calendar or calendar subscriptions | [reference/planner.md](reference/planner.md) |

With the MCP server connected, `vault_guide` returns the same text: its `topic` names are the
file names (`rules`, `notes`, `canvas`, `workflows`, `planner`), so there is no need to read both.
From a terminal, `mosaic guide <topic>` prints them too.
