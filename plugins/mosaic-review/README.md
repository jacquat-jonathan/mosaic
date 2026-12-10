# mosaic-review

A Claude Code plugin for reviewing AI-made changes visually. Its `change-story` skill makes the agent
that just changed the code write a **change story** into your [Mosaic](../../README.md) vault: the ask,
the outcome, each decision with the alternatives it rejected, the steps it took (dead ends included), an
architecture canvas whose cards light up along each flow, Mermaid diagrams, risks, test evidence and the
files changed. You review the design in Mosaic while you review the code in the pull request or your
local review tool, and you write questions into the story for the agent to answer.

Stories go in the folder of the feature they belong to, e.g.
`Features/Board/Change stories/2026-12-10 Saved board views/` with `Story.md`, `Architecture.canvas` and
`Steps.canvas`. The skill finds the feature folder (or proposes one) and never posts anywhere unless you
ask.

## Install

Prerequisite: Mosaic's MCP server connected to Claude Code. Mosaic sets it up from **Settings › AI ›
Connections** (see [Connect AI](../../README.md#connect-ai)).

In Claude Code:

```
/plugin marketplace add jacquat-jonathan/mosaic
/plugin install mosaic-review@mosaic
```

Or by hand, without the plugin system: copy `skills/change-story` into `~/.claude/skills/` (all projects)
or into a project's `.claude/skills/`.

## Use

Ask in plain words ("write a change story for this", "a visual review of this change in Mosaic") or call
the skill: `/mosaic-review:change-story` when installed as a plugin, `/change-story` when copied by hand.

- `/change-story` after a change: writes a new story.
- `/change-story --folder "Projects/App/Features/Search"`: puts it in that feature folder.
- `/change-story --pr`: also posts one comment to the pull request: summary, decisions, risks, tests and
  Mermaid diagrams (the canvases redrawn in Mermaid), text only. Re-running updates the same comment.
- `/change-story answer`: answers the `- [ ] Q: …` questions you wrote in the story, and ticks them.
- `/change-story update`: refreshes the story after more commits.

Settings (features root, stories subfolder name, create folders without asking, PR posting) live in
`.mosaic/change-story.json` in a repository or `~/.config/mosaic/change-story.json`:
see [skills/change-story/reference/settings.md](skills/change-story/reference/settings.md).

An example story is in [skills/change-story/examples](skills/change-story/examples).
