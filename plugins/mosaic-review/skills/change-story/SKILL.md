---
name: change-story
description: Write a visual "change story" of a code change into the user's Mosaic vault, so a human can review the architecture, decisions, thought process and steps of an AI-made change on canvases and Mermaid diagrams, next to the line-by-line code review. Use when the user asks to "write a change story", for a "visual review of this change", to "explain this diff visually in Mosaic", to document what was just built for review, or, after a large change is finished, when they ask for a story of it. Also answers reviewer questions left in a story (`answer`), refreshes a story after more commits (`update`), and, only when asked, posts the story to the pull request (`--pr`). Needs Mosaic's MCP server.
argument-hint: "[answer|update] [--pr] [--folder <vault folder>] [--title <short title>] [<story path>]"
---

# Change story

A change story explains one code change to a human reviewer, visually, in their Mosaic vault: what was
asked, what was built, which decisions were made and why, how the agent got there (dead ends included),
what the architecture looks like now, what was tested, and what is risky. The reviewer reads it in Mosaic
while reviewing the code in a pull request or a local review tool, and writes questions into it.

You (the agent that made the change, or one asked to explain it) write it through Mosaic's MCP server
(`mcp__mosaic__*` tools, called `list_files`, `search`, `create_file`… below). Nothing here depends on
another plugin or on a particular review tool.

**Never post anywhere** (pull request, chat, issue tracker) unless the user asked for it in this
conversation or passed `--pr`. Writing into the vault is the job; publishing is opt-in.

## Before you start

1. Check Mosaic is reachable: call `vault_guide` once (it also teaches the vault's conventions). If the
   Mosaic tools are missing, stop and tell the user to connect Mosaic's MCP server (Mosaic › Settings ›
   AI › Connections) and start a new session. If tools answer "No Mosaic vault is open yet", ask them to
   open their vault in Mosaic.
2. Read the settings (see [reference/settings.md](reference/settings.md)): skill arguments, then
   `.mosaic/change-story.json` at the root of the code repository, then
   `~/.config/mosaic/change-story.json`. The first one that sets a key wins, except the safety keys:
   `prComment: "never"` and `createMissing: false` win from any source, and `folder` or
   `createMissing: true` from the repository file count only once the user agreed (see
   [Safety keys](reference/settings.md#safety-keys-the-restrictive-value-wins)).
3. Pick the mode from the arguments: `answer`, `update`, or the default (write a new story). `--pr`
   combines with any of them.

## Default mode: write a story

### 1. Gather the facts

From the code repository (run in its root):

- `git remote get-url origin` (repo; fall back to the folder name), `git branch --show-current`.
- Base: the merge base with the default branch
  (`git merge-base HEAD origin/$(git symbolic-ref --short refs/remotes/origin/HEAD | cut -d/ -f2)`;
  fall back to `main`/`master`). Head: `git rev-parse --short HEAD`, plus ` (uncommitted changes)` when
  `git status --porcelain` is not empty.
- `git log --oneline <base>..HEAD`, `git diff --stat <base>`, and the diff itself (`git diff <base>`,
  which includes uncommitted work). Read the parts you need, not necessarily all of it.
- A pull request, if any: `gh pr view --json number,url,title,body` (ignore failures). Its URL goes in the
  story's `pr` field; no PR: `pr: ""`.
- Optional context the user points you to (a local review tool's notes, a ticket). Never required.

From this conversation: the user's ask, your plan, what you explored, every decision with the
alternatives you weighed, the dead ends and why you dropped them, the commands you ran (tests, builds,
linters) and their results. **If this session did not make the change** (fresh session, or the history is
gone), say so in the story ("Steps reconstructed from the commits and the diff only") and do not invent
reasoning: decisions without a recorded alternative say "No alternative recorded".

### 2. Find the feature folder

The story goes in `<feature folder>/<storiesFolder>/<YYYY-MM-DD> <Short title>/`. Resolve the feature
folder in this order and stop at the first hit:

1. `--folder <vault folder>` argument.
2. `folder` in the repository settings file, once the user agreed to it (rare; ignored in the user file;
   usually only `featuresRoot` is set).
3. Search the vault. Name the feature from the branch, the PR title, the ask and the main modules touched
   (e.g. "Board" for a change to the task board). Then:
   - `list_files` on `featuresRoot` (or the vault root when unset), non-recursive: folders whose name
     matches the feature (case-insensitive, singular/plural, the key term alone) are candidates.
   - `search` the feature's name and one or two key terms; the folders of the hits (and any folder that
     already has a `<storiesFolder>` subfolder) are candidates too. Ignore `Agents/`, daily notes,
     templates and attachments folders.
   - Exactly one clear candidate: use it and say which in your final message. Several: ask with
     `AskUserQuestion` (up to three candidates plus "Create a new folder"). Never guess between two.
4. Nothing found: propose `<featuresRoot or vault root>/<Feature name>/`. Create it after the user
   confirms, or straight away when `createMissing` is `true` under the safety rules.

When the user answered a location question, offer once to save it: `featuresRoot` in the repo or user
settings file, or `folder` in the repo file only (see [reference/settings.md](reference/settings.md)).

### 3. Write the files

Follow [reference/story-format.md](reference/story-format.md) for `Story.md` and
[reference/canvas-recipes.md](reference/canvas-recipes.md) for the canvases. The finished example in
[examples/](examples/) is the model to imitate (it uses paths of a sample vault; use your own).

1. `create_folder` the story folder. If it already exists for this branch, switch to `update` mode; if it
   holds another change, add ` 2` to the title.
2. `create_file` `Architecture.canvas`, then `render` it and look at the PNG: fix overlaps, labels that
   don't fit and arrows pointing the wrong way, and render again until it is clean.
3. Same for `Steps.canvas`.
4. `create_file` `Story.md`.
5. Link the story from the feature's note, if there is one: a note in the feature folder named like the
   folder (`Board/Board.md`), or its `index.md`/`README.md`. Read it with `outline`. If it has no
   `## Change stories` heading, `append_to_file`
   `\n## Change stories\n\n- [[<story folder>/Story|<YYYY-MM-DD> <Short title>]]\n`. If the heading
   exists and is the last one, append just the list item; otherwise `patch_file` the item in right after
   the heading's last list item. Don't create a feature note when there is none.

### 4. Handle what Mosaic answers

- **Proposal instead of a write** (the result has a `review` id and a note saying "Proposed, not
  applied"): the folder is reviewed. Carry on; later writes build on the proposal. At the end tell the
  user that the story is waiting in Mosaic's review queue (AI activity) and must be accepted to appear.
- **`denied`**: the folder is read-only for agents. Stop writing there, ask the user for another folder
  (`AskUserQuestion`), and offer to save it as `featuresRoot`. Never work around a restriction.
- **`not_found`** on a folder you listed a moment ago: it is hidden from agents; treat it like `denied`.
- **`invalid`** on a canvas: the message says what is wrong; fix the JSON and write again.
- **`conflict`**: someone edited the file meanwhile; read it again and redo your change.

### 5. Report

End with: the story's vault path, the feature folder and how it was chosen, any pending proposals, and
"Open it in Mosaic; add questions as `- [ ] Q: …` under Questions, then ask me to answer them".
If `--pr` was given or the user asked to post, continue with the PR section below.

## `answer` mode

Answer the reviewer's questions in a story.

1. Find the story: a path argument; otherwise `query` `tag:change-story branch="<current branch>"
   sort:-date`, and if that finds several, ask which. (`kind=` can't be used in `query`: `kind:` is the
   file kind.)
2. `read_file` `Story.md` (keep its `hash`). Open questions are lines `- [ ] Q: …` under `## Questions`.
3. For each, investigate in the code and the story, then `patch_file` (with `expected_hash`) the line into
   `- [x] Q: <question>` followed by `  - A: <answer>` (indented two spaces; several `  - A:` lines or a
   short indented list are fine). Answers are plain and specific: file paths, function names, the reason.
   If you can't answer, write `  - A: Not sure: <what's missing>` and leave the box open.
4. If an answer shows the story was wrong (a missing module, a wrong flow), fix the canvases and the
   story too, and say so in the answer.
5. When no `- [ ] Q:` is left, change `status: open` (or `updated`) to `status: answered`.
6. Answering never changes code. If a question uncovers a bug, say so and ask whether to fix it.

## `update` mode

Refresh a story after more commits on the same change.

1. Find the story as in `answer` mode. Read `Story.md`, both canvases, and the front matter's `head`.
2. Gather `git log --oneline <old head>..HEAD` and `git diff <old head>`, plus this session's history.
3. `Steps.canvas`: continue the snake of rows (4 cards a row, see the recipe) with the new steps, same
   spacing and colours; if it would pass 8 steps, start `Steps 2.canvas` and link it from the last card.
4. `Architecture.canvas`: add, recolour or remove cards so it describes the change as it is now.
5. `Story.md`: update Outcome, Decisions (add new ones; never silently rewrite an old one: mark it
   "Superseded by D4" instead), Risks, Test evidence and Files changed; set `head`, add a line under
   `## Change log` (`- <date>: updated to <head>: <one line>`), and set `status: updated` if it was
   `answered`. Keep the Questions section exactly as it is.
6. Render both canvases again and check them.

## `--pr`: post the story to the pull request

Only on request. If `prComment` is `"never"` in the settings, say so and stop. Details and the comment
template: [reference/pr-comment.md](reference/pr-comment.md). In short:

1. Find the PR (`gh pr view --json number,url`); no PR: ask for its number or stop.
2. The comment is text and Mermaid only, never images: the summary, decisions, risks, tests, the
   story's Mermaid blocks, and each canvas redrawn as a small Mermaid flowchart when practical
   (Architecture as `flowchart LR` coloured added/changed/removed, Steps in order with dead ends dashed),
   each followed by the canvas's vault path.
3. GitHub: create or update ONE comment marked `<!-- change-story -->` and posted by your own GitHub
   login (never edit a teammate's).
4. Other hosts, or no `gh`: write the comment to `PR-comment.md` in a local folder outside the vault (or
   into the story folder through MCP `create_file`) and tell the user to paste it.
5. In Story.md, set `pr` to the pull request URL if it was empty and `pr_comment` to the comment URL, and
   report the comment URL.

## Quality bar

- A reviewer should get the change in two minutes from the canvases alone, then dig into Story.md.
- Every decision names what was rejected and why. Every dead end has a one-line reason.
- Test evidence lists real commands and real results from this session or a re-run; never claim a test
  passed that you didn't see pass. "Not run" is a valid result.
- Short labels, no file contents on canvases, at most ~12 cards per canvas.
- No secrets, tokens or credentials in the story, even when they appear in the diff.
