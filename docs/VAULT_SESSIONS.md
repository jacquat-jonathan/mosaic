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

Commands that change a vault by relative path or by per-vault id take the activation's
`generation` and are refused with `stale_session` in any other activation
(`AppState::get_for`): `write_file`, `make_dir`, `rename_path`, `delete_path`,
`copy_path`, `import_file` (`x-generation` header), `set_bookmarks`, `set_agent_rules`,
`fix_links`, `restore_version`, `undo_change`, `accept_proposal`, `reject_proposal`,
`tessera_approve` and every `planner_*` command, reads included.
`ui/src/ipc/api.ts` fills it from `sessionGeneration()` unless the caller captured it
when the person acted; the planner's task, epic, event and work-session editors and its import
and archive dialogs capture it when they open. Still unguarded: `create_file`, `append_file` and
`set_vault_preferences` (root string check only), `index_health` and `rebuild_index`
(root), `link_mention`, `set_task`, `set_task_workflow`,
`carry_over`, `create_note`, `set_template_config`, `mirror_agents` and `tessera_*`.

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
