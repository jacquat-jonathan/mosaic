# Workflow ownership

`mosaic-core::workflow` owns run-cause labels and requests, how a run's subject and the workflow's
question are described to it, schedule eligibility, the run queue and chain suppression, retry
decisions, transcript aggregation, and the completed-run transition. It has no dependency on Tauri,
a process executable, filesystem storage, or network access.

`src-tauri/src/tessera.rs` owns the desktop lifecycle, the watcher's created-note snapshot, running-agent
reservation mutex, Claude discovery/launch and stream collection, and Tauri notifications. It
implements the small `RunHost` effect boundary: persist an attempt, run a process, publish a
transcript, and wait. Core orchestration invokes those effects in that order; tests supply a fake
host. Wall/monotonic time is passed to schedule/queue/completion decisions explicitly. No generic
service container or framework is required.

`VaultState::update_tessera` remains the persistence boundary introduced by atomic-state work.
The state lives in two files under the vault's state folder: `tessera-state.json` (pauses, limits,
the heartbeat `last_checked` and a `notice`) and `tessera-runs.json` (the run history, compact).
`update_tessera` writes only the file whose part changed, the runs first, each synced before it is
renamed into place; `update_tessera_control` (the 30 s heartbeat, pauses) never reads or writes the
runs. Runs written by an older version in `tessera-state.json` are read from there until the runs
file exists. A file that can't be parsed is renamed `<name>.broken-<unix time>` and replaced by the
defaults (broken pauses come back as "all paused"), and `notice` says so in Workflows and in
`get_tessera_status` until the person dismisses it.
The adapter applies `CompletedRun` only to the matching run inside that transaction. It never
replaces a previously read ledger. A failed process can retry at most twice, with one- and
two-second delays, only for transient errors, and never once the run may have changed something: a
write, a review proposal, or a call to any Mosaic tool not on `chat::READ_ONLY_TOOLS` (planner,
bookmarks, preferences, link repair, undo…) that didn't report a failure, even one cut off before its
result, or any shell command (`ChatEvent::Tool { shell: true }`), even one that failed. An attempt whose `mosaic mcp` server never connected (`Started { mosaic: false }`) and in
which no tool call worked fails with that reason and isn't retried. Each `--may-change` entry is
passed as `--may-change=<entry>`, so one starting with `-` stays a value.

## Stopping runs

Each run's Claude Code process leads a process group of its own (`process_group(0)`); the app keeps
the group id while an attempt runs (`TesseraState::procs`, a leaf lock never held across a write,
an emit or a signal). A run ends early, with SIGTERM to the group and SIGKILL 5 s later, when:

- the person chooses **Stop** (`tessera_stop`): the record ends `stopped`;
- it reaches the workflow time limit (`max_run_minutes`, 30 by default, Settings › AI), measured
  from the run's start across its attempts: it ends `failed` and says so;
- Mosaic quits (`RunEvent::Exit`, which writes the records itself) or switches to another vault:
  it ends `interrupted`.

A stopped run is never retried, and a stop during the wait before a retry ends the run at once.
Processes a run with `shell: on` starts are untracked: while the run is going they are in its
process group (unless they leave it), so Stop, the time limit, quitting and a vault switch signal
them too; once the run has ended normally, whatever it left running (a server started with
`nohup … &`) keeps running, and Mosaic never stops it.
Running records carry the app's process id. Opening a vault ends as `interrupted` the records left
`running` by a run that can't still be going (not live in this process, and either from a process
that is gone or older than the time limit allows), and `trim_runs` never drops a `running` record,
so a run in progress always finds its record.

A definition's frontmatter fields are read as values: a number where text belongs is taken as
text, a list or mapping there is a mistake, and YAML that can't be read is one too. A mistake is
kept on the agent (`definition_error`) and reported by `trigger_error`, so the workflow shows an
error and doesn't run (not even by hand) rather than run with its schedule, events or permissions
silently gone. `shell` takes on/off (`true`/`false`, `yes`/`no`, `on`/`off`); any other value is a
mistake, and so is `shell: on` together with `on` events, since a new note's name and content are
untrusted and must never steer shell commands (schedules, Run now, `run-on` and requests keep it).
`workflow::shell_allowed` checks it again, with the cause, at launch. `created in` folders compare by `path_key`, like folder rules. A pause is stored
under the workflow's name; when Mosaic moves an agent file and its name follows the file name,
`follow_agent_move` moves the pause too. The workflow form refuses a title whose name another
agent has (or that has no letter or digit), writes only the keys that changed, without folding
lines, and with the file's own line endings, and offers to reload the source when it changed
underneath.

A timed schedule (`daily 02:30`) runs once a day even at a clock change: at the first of two
equal times in autumn, and at the first existing minute after a skipped time in spring
(`schedule::occurrence`). The heartbeat's `last_checked` never stays more than a minute ahead of
now (`schedule::next_check`), so a clock set ahead and corrected doesn't hold every schedule.

Unattended runs (schedule, events with `test: false`, requests) start only for a definition the
person approved on this Mac (`mosaic_core::workflow_approval`): its path and content hash are kept in
`vaults/<id>/workflow-approvals.json`, outside the vault. `spawn` checks it for every start, queued or
not; `tick` and `dispatch_created` leave unapproved workflows out, so they make no records. A vault
whose state folder is new starts with nothing approved; one whose state already showed scheduler use
when the file was first made approves the definitions it has then (the upgrade). The app approves a
definition when the person saves it in the editor or the workflow form, or allows it in Workflows;
only the app can approve. Run now, run on an item and test events need no approval. Changes by
agents and the CLI under the agents folder (or to the root `CLAUDE.md`) are always proposals
(`Context::steers_agents`), whatever `may-change` allows, and accepting one doesn't approve it.
Ready-made workflows (`ui/src/workflows/gallery.ts`, **Start from a ready-made workflow…**) are not a
second path: picking one only fills the workflow form, and what the person saves there is an ordinary
definition, approved by that save like any other. No template turns on `shell`; the dev-server one
says in the form that it needs **Shell commands**, which the person switches on before saving.
The person's own ready-made workflows (**Save as ready-made workflow…**, `ui/src/workflows/userTemplates.ts`)
are notes in `<agents folder>/Workflow templates/`. `agents::agent_file` ignores that folder (a
`SKILL.md` in it too), so they are never listed as agents: never run, scheduled, approved, published
as MCP prompts or mirrored into `.claude/skills`. Saving drops `shell` (and `name`) and writes
`needs-shell: true` when the workflow had shell on; the form then starts with **Shell commands** off
and says so. Like the built-in ones, picking one only fills the form.

A workflow run's prompt (`run_prompt`) starts like a chat's (`agents::agent_prompt`), with the
date block of `workflow::date_prompt` at the end of its first section: the local day, time, UTC
offset and ISO week the run started at, whether daily notes are on, their folder, name format and
template, and today's daily note: the preferred one of the day's notes AI may see, else where the
app would create it. When that place is hidden from AI, or the rules can't be read, the daily-note
sentence is left out. Chats and MCP prompts don't get it.

Claude Code is started with `mosaic_core::chat::claude_args` from a folder of Mosaic's own
(`<Application Support>/claude`), never the vault: only the person's own settings load
(`--setting-sources user`), the permission mode is `default`, and `--tools` lists the only built-in
tools that exist in the run. The vault's `.claude/` settings, hooks and skills and its `CLAUDE.md`
don't apply; Mosaic's MCP server gets the vault with `--vault`.

Claude Code's own file tools (Read, Write, Edit, MultiEdit, NotebookEdit, Glob, Grep) are always in
`--disallowedTools`, the web tools unless `web: true`, and Bash unless the run has the shell. Only a
workflow run with `shell: on` (as `workflow::shell_allowed` decides; never the chat panel, even for
a shell workflow) gets Bash in `--tools` and `--allowedTools`, and `chat::shell_prompt` in its system
prompt: the vault still only through Mosaic's tools, long-running processes detached with their
output in a file, no secrets in the output. Such a run doesn't start in the shared folder, where
what a command leaves (a `CLAUDE.md`, a `.claude/`) would steer every later run: it gets a new
private folder of its own, `<temp>/mosaic-run-<run id>-<random>` (created with mode 0700, never
reused), removed with its contents when the run ends, best effort. So that Claude Code keeps
nothing about a folder that is gone, such a run is started with `--no-session-persistence` (no
session transcript under `~/.claude/projects/<the folder>`) and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`
(no auto memory folder there either): with Claude Code 2.1, a shell run leaves no
`~/.claude/projects` entry and no `projects` entry in `~/.claude.json`. Mosaic never edits those
files itself, since another Claude Code process may be writing them. What still stays is Claude
Code's own, not the run's folder's: caches, feature flags and the like in `~/.claude.json` and
`~/.claude`, as after any `claude -p`, and whatever the run's shell commands change. A Claude Code
too old to know `--no-session-persistence` refuses to start the run. Runs without the shell share
Mosaic's own folder and keep their sessions there, as before. The shell runs as the person:
it can read and change any file, reach the network and secrets whatever `web` says, and change
their Claude Code settings, past folder rules, history, review and Undo; the form says so.

For automatic runs (events and requests), paused or busy jobs stay queued, the oldest eligible job
runs, chain depth and a 20-run ceiling suppress loops, and repeated agent/event/path entries are
suppressed for 30 minutes after chain activity.
The 100-job cap also consumes the rejected event's deduplication key, matching existing behavior.
At most `MAX_WAITING_EVENTS` (10) `created in` runs of one workflow wait at once, so a burst of new
notes (an unzip, a sync) queues a few runs, not 100. Runs that won't happen leave a `skipped` record:
refused by the queue, a new note while workflows are paused (such events are dropped, not kept for
the resume), a scheduled occurrence that couldn't start, or automatic runs still waiting when the
vault is opened again or left. Each batch writes one record per workflow and reason, naming how
many and the first notes, in one state write.
A note created by a workflow run continues that run's chain one step deeper, whichever tool made it
(`create_file`, `append_to_file`, `edit_file`…): the run's `mosaic mcp` stamps its run id
(`MOSAIC_TESSERA_RUN`) on every history version it records, and `workflow::creation_chain` reads
it. Notes other agents create start a chain at depth 1, anyone else's at depth 0.
Run now and test invocations continue to bypass automatic pause/queue policy.

A run a person starts on a note, selected text or Board task (`RunCause::On`) uses the same queue:

- It ignores pauses, both global and per workflow, but still waits for its own busy workflow. Runs
  for the same workflow start in the order they were added.
- It starts a new chain at depth 0 and counts as that chain's first run. Notes it creates can
  trigger other workflows under the depth, repeat and 20-run limits above.
- It is refused while the same workflow, subject and reply already wait, or when 100 runs wait.
  Tasks are compared by ID, so a renamed task is the same subject.
- While it waits it can be cancelled, and its path follows a moved note or folder.

The desktop app keeps a stored record for each of these runs while it waits, with status `queued`:

- Taking a job from the queue and reserving its workflow is one step (`take_next`), under the
  `running` and then the `events` lock. The `Reservation` frees the workflow when dropped, and
  whoever drops it then drains the queue with no lock held.
- `tessera::leave_queue`, inside one `update_tessera`, decides between a start, a cancel and a skip.
  The process starts only if the start won.
- The workflow's `run-on`, the subject and the stored folder rules are checked when the person starts
  the run and again when it leaves the queue. If it can't start then, it is recorded as `skipped`
  with the reason. `run-on` never limits Run now or automatic runs.
- Leaving a vault records its waiting runs as `skipped`. Opening one does the same for any left over
  from when Mosaic was closed.
- The app's own rename reports its move at once. Undo, accepted proposals and agents' moves are
  found in the watcher's batch through the history.

## `created in` events

`workflow::detect_creations` decides which notes in a watcher batch are new, against `known`: every
file the watcher has seen since the vault opened (files there at that moment never count, so there
is no offline catch-up).

- A moved or deleted folder is reported without its contents. A folder that disappears takes its
  files out of `known`, so a note made later at one of those paths is new. A folder that appears
  is listed: a Mosaic move (from the history) brings its files in under their new paths; otherwise
  its files become known without counting as new when a known folder disappeared in the same batch
  (a rename in the Finder), and so do the ones the batch doesn't name (a folder moved in from
  outside the vault). Only notes the watcher reports one by one can be new.
- A note is moved, not new, when the history says Mosaic moved it, or a folder above it, from a
  path that was known. No clock is involved, and an old move never hides a new note.
- A new note waits (`PendingCreations`) until it has stayed unchanged for `CREATED_QUIET`
  (3 seconds) and still exists, then its workflows are queued; the scheduler loop checks every 2
  seconds. A note moved while it waits waits at its new path. Its chain comes from its history then
  (see above).

The subject reaches the workflow as one line of JSON, described as untrusted data. Only the reply to
the workflow's `ask` question is passed on as the person's own words.

Run `cargo test -p mosaic-core workflow` for deterministic policy fixtures: no AppHandle, Claude,
network, or real waits; creation detection is tested there on the batch shapes the watcher delivers.
Desktop tests retain adapter-specific rename behavior and generated
IPC freshness.

`tessera-changed` means the list of runs or workflows changed (a run started or ended, a pause, a
skip); it isn't sent for run output. A run's output sends `tessera-transcript` with its run id, at
most four times a second. `tessera_status` lists runs without their transcripts, each with its count
of failed tool calls (`warnings`); the run log fetches its own run's transcript with
`tessera_transcript` when it opens, when the run's state changes and on each `tessera-transcript`
for that run, one request at a time. The UI coalesces status refreshes (one in progress, one more
after it) and asks for `chat_check` only when it starts and when Mosaic comes to the front;
`chat_check` keeps `claude --version` while the same file is installed. `find_claude` keeps a found
path for the app run and a miss for 30 s, asks zsh as a login shell and then as an interactive one
(for installs set up in `.zshrc`), gives up after 5 s, and takes only an absolute path to a file.
Calendar Keychain/network adapters and workflow stream transport remain desktop-owned; further
extraction should follow a concrete test need instead of moving platform effects into core.
