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
The adapter applies `CompletedRun` only to the matching run inside that transaction. It never
replaces a previously read ledger. A failed process can retry at most twice, with one- and
two-second delays, only for transient errors before any successful write or review proposal.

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

Claude Code is started with `mosaic_core::chat::claude_args` from a folder of Mosaic's own
(`<Application Support>/claude`), never the vault: only the person's own settings load
(`--setting-sources user`), the permission mode is `default`, and `--tools` lists the only built-in
tools that exist in the run. The vault's `.claude/` settings, hooks and skills and its `CLAUDE.md`
don't apply; Mosaic's MCP server gets the vault with `--vault`.

For automatic runs (events and requests), paused or busy jobs stay queued, the oldest eligible job
runs, chain depth and a 20-run ceiling suppress loops, and repeated agent/event/path entries are
suppressed for 30 minutes after chain activity.
The 100-job cap also consumes the rejected event's deduplication key, matching existing behavior.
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
IPC freshness. Command names, serialized status fields, and `tessera-changed` events are unchanged.
Calendar Keychain/network adapters and workflow stream transport remain desktop-owned; further
extraction should follow a concrete test need instead of moving platform effects into core.
