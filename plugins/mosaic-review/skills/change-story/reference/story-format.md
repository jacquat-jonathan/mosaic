# Story.md format

One folder per change: `<feature folder>/<storiesFolder>/<YYYY-MM-DD> <Short title>/` with `Story.md`,
`Architecture.canvas` and `Steps.canvas`. The short title is 2 to 5 words in sentence case, no `/ \ : * ? " < > |`
or `#`, e.g. `2026-12-10 Saved board views`. See [../examples/Story.md](../examples/Story.md) for a complete one.

**Links.** Every story folder has a `Story.md`, so a bare `[[Story]]` is ambiguous. Always link with the full
vault path, without `.md`: `[[Features/Board/Change stories/2026-12-10 Saved board views/Story#D1 Views live in localStorage, per vault|D1]]`.
Heading links use the heading's exact text.

## Front matter

```yaml
---
kind: change-story
title: Saved Board views
date: 2026-12-10
repo: https://github.com/owner/repo      # `git remote get-url origin`, else the folder name
branch: feature/board-views
base: 8af7e89                            # short SHAs
head: e8a4467                            # add " (uncommitted changes)" when the tree is dirty
pr: https://github.com/owner/repo/pull/12  # the pull request URL, or "" when there is none
pr_comment: https://github.com/owner/repo/pull/12#issuecomment-1   # added by `--pr` only: the posted comment
status: open                             # open → answered, or updated after `update`
tags: [change-story]
---
```

Keep `tags: [change-story]`: the skill finds stories with `query` `tag:change-story` (`kind` can't be
queried, it is reserved for the file kind). Keep any key a human added.

## Sections, in this order

1. `# <Title>`, then **The ask:** in one line (the user's request, in their words where possible).
2. `## Outcome`: 3 to 6 bullets of what changed for a user of the software, not for the code.
3. `## Architecture`: one line on the colour legend and the flow names, then the canvas embedded:
   `![[<story folder>/Architecture.canvas]]` (Mosaic draws it inline; click opens it).
4. `## Decisions`: one `### D<n> <decision in a few words>` heading per decision (the heading is the link
   target from Steps.canvas), then a callout with what was chosen and why, then the rejected alternatives:

   ```markdown
   ### D1 Views live in localStorage, per vault

   > [!decision] Chosen: `localStorage`, one key per vault root
   > No schema change; matches where collapsed lanes are kept; a view is a personal preference.

   - **Rejected: a planner database table.** Needs a migration and MCP tools; can come later.
   ```

   Mosaic gives `> [!decision]` its own colour and icon; `info`, `note`, `success`, `warning` and `error`
   work too. With no alternative recorded, write "No alternative was recorded" rather than inventing one.
5. `## Flows` (optional, recommended): Mermaid diagrams where they help (see below).
6. `## Steps`: the Steps canvas embedded (`![[<story folder>/Steps.canvas]]`), then a short numbered list
   of the same steps, each decision step linking to its `D<n>` heading. In a fresh session add:
   "Steps reconstructed from the commits and the diff only."
7. `## Risks and not done`: a `> [!warning]` callout for the biggest risk, then bullets: other risks,
   follow-ups, what was deliberately left out.
8. `## Test evidence`: a table `| Command | Result |` with the commands actually run and what they showed
   (counts, pass/fail). Say when a result is from a re-run made while writing the story, and write
   "not run" honestly.
9. `## Files changed`: grouped by module or folder (bold group name), one line per file:
   `` - `path/to/file.ts`: what changed `` (mark new and deleted files).
10. `## Questions`: the reviewer's space. Write only this instruction line under the heading:
    ``Reviewer: add a question as `- [ ] Q: …`. The agent answers underneath as `  - A: …` and ticks the box.``
    Never add questions yourself. Answers (in `answer` mode) look like:

    ```markdown
    - [x] Q: Why not keep views in the planner database?
      - A: See D1: it needs a migration and MCP tools. Nothing prevents moving them later.
    ```

    These are Markdown tasks, so open questions also appear in Mosaic's task queries.
11. `## Change log`: `- <date>: story written for <base>..<head>.`, one line more per `update`.

## Mermaid: which diagram when

Mosaic renders ` ```mermaid ` blocks in notes, and GitHub renders them in comments. Use the one that fits;
skip the section when none does. Keep each diagram under ~15 nodes or messages.

| The change… | Diagram |
|---|---|
| adds or changes an interaction between components, a request path, an event | `sequenceDiagram` |
| adds or changes types, classes, interfaces | `classDiagram` |
| changes a database schema or stored data | `erDiagram` |
| adds states or transitions (status, lifecycle, UI modes) | `stateDiagram-v2` |
| changes a pipeline, a decision flow | `flowchart LR` |

Mermaid pitfalls: no `<` or `>` in labels (they are read as HTML; write `{vault root}`), quote labels
with parentheses or colons in flowcharts (`A["save(name)"]`), and avoid `end` as a node id.
