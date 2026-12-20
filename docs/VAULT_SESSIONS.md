# Vault activation boundaries

Every desktop activation has a `VaultSession`: the persistent `.mosaic/vault.json`
identity (when available), canonical root, and a process-local generation encoded
as a string. Reopening the same root allocates a new generation. A vault with an
unreadable identity still opens notes; its root and generation isolate that session.
The desktop stores the workspace and token together under one lock.

`index-progress`, `index-health`, `vault-changed`, `history-changed`, and `planner-changed` carry
the producing activation's token. The UI filters them before invoking subscribers.
Watcher callbacks retain their original token, and callbacks that schedule workflow
work check that their workspace is still active. Obsolete index scans stop between
batches without marking the index synchronized; another activation can reconcile it.

Settings and update notifications are app-wide. Workflow notifications are app-wide
invalidations (background runs can finish after switching vaults), not workspace
payloads; their consumers refetch the active vault and guard the result. Chat stream
messages are routed by run ID. These events must not directly apply vault data.

UI activation requests are serialized through native activation and complete UI
restoration, so a later failed open leaves both sides on the last successful vault. Async store work captures the activation object through
`vaultOperation`, then checks it after awaits before applying results or launching
follow-up work. Root equality alone is insufficient: A → B → A and same-root
reconnects must discard old results.

Switching vaults first saves every dirty buffer (asking before dropping one that can't
be saved), then detaches the workspace before native activation starts and again in
the same tick as `set({ vault })`, so no buffer or autosave outlives its activation; a
failed open restores the last vault's layout. Reconnects preserve dirty buffers while
invalidating old acknowledgements, then save them again. Quitting and closing the main
window go through the same flush (`src-tauri/src/quit.rs`).

A note in a window of its own (`src-tauri/src/note_windows.rs`) belongs to the activation it
was opened in and never outlives it. Before the main window switches vaults it asks the host
to close every note window (`close_note_windows`): each saves its note as it does when its own
close button is pressed, and one that keeps unsaved changes (a conflict the person won't
discard) cancels the switch. The main window asks the host every time, whatever its own list
of note windows shows. Under that, the host refuses to activate another vault while a note
window is still open (`note_windows::leave_for`): `open_vault` fails with a message that says
to close it, the open vault and its tabs stay, and no window is ever destroyed without having
been asked to save. So `stale_session` is not reachable from a note window by normal use, and
a window can't be opened between the two activations. A reconnect of the
same vault keeps the note windows: the host tells them (`vault-reactivated`), and each takes the
new activation, compares its note with the disk and saves again, as the main window does for
its tabs. Quitting asks the main window and every note window to save, and waits for all of
them; closing the main window ends the app, note windows included, after the same flush.

Commands that change a vault (or read state the UI keeps per vault) take the activation's
`generation` and are refused with `stale_session` in any other activation
(`AppState::get_for`): `write_file`, `create_file`, `append_file`, `make_dir`, `rename_path`,
`delete_path`, `delete_paths`, `copy_path`, `import_file` (`x-generation` header), `set_bookmarks`,
`set_agent_rules`, `set_vault_preferences`, `set_template_config`, `create_note`,
`link_mention`, `set_task`, `set_task_workflow`, `carry_over`, `mirror_agents`, `fix_links`,
`restore_version`, `undo_change`, `undo_operation`, `rename_tag`, `replace_in_files`, `accept_proposal`, `reject_proposal`, `index_health`,
`rebuild_index`, `open_note_window`, `show_note`, every `planner_*` command (reads included) and every workflow command:
`tessera_status`, `tessera_transcript`, `tessera_pending_approvals`, `tessera_approve`,
`tessera_run`, `tessera_run_on` (the activation the item was chosen in), `tessera_test_event`,
`tessera_cancel_waiting`, `tessera_stop`, `tessera_pause_all`, `tessera_pause_agent`,
`tessera_set_max_chain_depth`, `tessera_set_max_run_minutes` and `tessera_dismiss_notice`. A
run log captures its activation when it opens. None of them takes a root string any more: a
root check can't tell A → B → A apart.
`ui/src/ipc/api.ts` fills it from `sessionGeneration()` unless the caller captured it
when the person acted: forms capture it when they open, vault preferences when they load, and
the planner's task, epic, event and work-session editors and its import and archive dialogs when
they open.

The browser mock emits the same session fields as the native host. Legacy test
fixtures without a token are accepted only while their active fixture has no token.
New event fixtures should always include one.

Regression tests cover stale file/history/planner events, refresh and proposal reads,
same-root reconnect and saves, generation changes, and cancellation/resumption of
background indexing. Index cancellation is cooperative between batches; the initial
filesystem walk and an in-progress batch are allowed to finish.

Session identity is not a secret or an authorization capability. Asset access must
validate a separate revocable capability and canonical paths; these event tokens
alone must never grant filesystem access.
