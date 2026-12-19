# mosaic

A Claude Code plugin with one skill, `mosaic`: how to work in a [Mosaic](../../README.md) vault. It
tells Claude to go through Mosaic (its MCP tools, or the `mosaic` command line when the server is not
connected), gives the few rules that prevent damage, and points at Mosaic's guide for agents, split by
topic so Claude reads only the part the work needs.

Until the skill is used it costs a session one line of context (its description). The guide's topics
are files in `skills/mosaic/reference/`; they are the same text the MCP tool `vault_guide` returns,
generated from [docs/AGENTS.md](../../docs/AGENTS.md).

## Install

From the app: **Settings › AI › Connections › Skill for Claude Code › Install**. It writes the skill
to `~/.claude/skills/mosaic` and offers an update when a newer Mosaic ships a newer guide. From a
terminal, `mosaic skill install` does the same.

Or as a plugin, in Claude Code:

```
/plugin marketplace add jacquat-jonathan/mosaic
/plugin install mosaic@mosaic
```

Use one or the other. Installed both ways, Claude Code lists two `mosaic` skills with the same
content.

The app's install and update replace the skill's own files (`SKILL.md` and `reference/*.md`), so
changes you made to them are lost; other files you put in the folder are left alone. To customise
the skill, copy it under another name. A skill of your own that is already named `mosaic` is never
touched: Mosaic recognises its own `SKILL.md` by a comment in it and refuses to install over, or
remove, any other.
