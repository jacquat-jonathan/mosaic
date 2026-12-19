# Working with a Mosaic vault (guide for AI agents)

A Mosaic vault is a plain folder of files, compatible with Obsidian. Humans read and edit it in the
Mosaic app; you read and edit it through the `mosaic` MCP tools or the `mosaic` CLI. Everything you
write shows up in the app within a second.

## Workflows (Tessera)

Tessera runs the person's workflows (agents with a `schedule` or `on` events) inside the Mosaic app.
A workflow runs on its own (schedule, event or `run_agent` request) only after the person allowed its
definition in the app on this Mac; until then, and after any change made outside their own edits in
Mosaic, those runs are skipped, while the person can still start it by hand.
A workflow run's prompt starts with the date and time it started (with the offset from UTC and the
ISO week, e.g. 2026-W51) and today's daily note: whether daily notes are on, their folder, how they
are named, and the path of today's (it may not exist yet). Use them for "today", "this week" and
dated file names instead of guessing.
Notes in the agents folder's `Workflow templates/` folder are the person's saved ready-made
workflows: starting points for new workflows in the app, never workflows themselves (they don't run
and aren't listed as agents or prompts).
`get_tessera_status` needs the `mosaic` command at the app's version to see the run history (an
older one shows no runs). It shows whether everything is paused, the workflow-chain depth limit, each
workflow (paused, running, queued, a broken trigger) and the most recent runs. `queued` counts run
requests and the waiting runs a person started on a note, selected text or a Board task. The person's
replies to a workflow's question are never included. A run is listed without its details (trigger,
subject, changes, answer and error) when a note it was started on, triggered by, read or changed is
hidden from you now, was moved or deleted, or was replaced by another note at its path, and when its
text names a folder hidden from you. Check `scheduler_active`: when it is false
the app isn't checking in (closed, on another vault, or it crashed), so a run shown as running may
already have ended, and changes wait until Mosaic is open.

`pause_agents` and `resume_agents` pause or resume every workflow; `pause_agent` and `resume_agent`
one, by name (a workflow paused alone stays paused when everything is resumed). `run_agent` asks the
app to run a workflow: the request is queued, started within a few seconds while Mosaic is open on
this vault, waits while paused, and is skipped if not picked up within 10 minutes. A requested run
counts as a chained run: it starts a chain at depth 1, or, from inside a workflow run, continues that
run's chain one step deeper. Past the limit the person set it is refused; don't retry. You can't
change the limit, and the chain comes from Mosaic, not from your arguments.

These are app changes, applied directly and never reviewed. Restricted by `may-change`, you need the
scope `agents:`; scheduled workflows never get it (Mosaic drops it from their `may-change`), so a
workflow can't pause, resume or start workflows. To chain workflows, create the note another
workflow's `on` event watches for. If you are refused, tell the person what you wanted to pause,
resume or run.

### Shell commands (`shell: on`)

A workflow with `shell: on` in its frontmatter may run shell commands (Claude Code's Bash tool) in
its runs, for example to start a development server or run a build. It is off by default, and only
the workflow's own runs get it: on a schedule, Run now, a run on a note, selection or task, or a
request. The chat panel never has it, and a workflow with `on` events can't have it at all (that
is a mistake in its settings): a new note's content must never steer shell commands.

Commands run as the person, on their Mac. They can read and change any file, outside the vault and
in hidden folders too, reach the network and secrets even without `web: true`, and change the
person's Claude Code settings; they bypass folder rules, history, review and Undo. Never add
`shell: on` to a workflow unless the person asks for it (your change is proposed to them anyway,
and a changed definition waits for their approval before it runs on its own). In a run with the
shell:

- Read, search and change vault files only with the mosaic tools, never with commands.
- The run starts in an empty temporary folder that is deleted when the run ends: use absolute paths
  for anything that must last.
- Start anything that must keep running detached, with its output in a file, because the run's own
  processes end with it: `nohup npm run dev > /tmp/dev-server.log 2>&1 &`, then read the log to
  check it started. What a run leaves running keeps running after it ends; Mosaic doesn't track or
  stop it (Stop and the time limit only end what is still part of a run in progress).
- Never print, write out or send secrets.
- A run that ran a command is never retried, even if the command failed.

```markdown
---
description: Start the site's development server
shell: on
---
Start the development server for ~/Projects/site in the background with
`cd ~/Projects/site && nohup npm run dev > /tmp/site-dev.log 2>&1 &`, wait a few seconds,
then read /tmp/site-dev.log and tell me the address it serves on.
```
