# Behavioral contracts

`fixtures/contract.json` is executable specification shared by the Rust core and browser mock.
Every scenario runs against a new temporary vault/history database in Rust and an empty, reset
mock in TypeScript. Sample browser notes, planner IDs, proposals, versions, preferences, and
previous scenarios cannot satisfy a later assertion.

## Fixture format

A scenario supplies `files`, optional agent `rules`, and ordered `steps`. Commands use Tauri wire
names and camelCase outer arguments. Domain input objects retain their generated snake_case fields.

- `expect` recursively matches selected fields; arrays must have exactly the expected length.
- `result` matches the entire returned value; `error` requires the stable error code.
- The top-level `error_codes` lists every code an error can carry (`mosaic_core::error::ErrorCode`,
  exported to TypeScript as the `ErrorCode` union). Both runners check it against their own list:
  `no_vault` (nothing open), `stale_session` (made for an earlier vault activation) and
  `unavailable` (something outside Mosaic is missing, such as Claude Code) replace `invalid` there.
- `save: name` captures an immutable successful result. `$saved.name.field` and `$last.field`
  resolve recursively in objects and arrays, with numeric array indices supported.
- `$proposal` identifies the last `agent_proposes` result. Missing references fail the runner.
- Failed operations preserve `$last`; fixtures then assert that data was not changed.
- `actor: agent` exercises source-specific read/write rules. The mock helper deliberately rejects
  other agent commands; it is not an alternate agent backend. UI commands retain person privileges.
- `external_directory` replaces an already-indexed file with a directory in Rust. The mock marks
  that indexed record unreadable. This deterministic fault represents partial rename/link failure;
  it does not pretend to exercise OS permissions or filesystem watching.
- `external_delete` removes a file as another program would and tells the workspace as the watcher
  does (`Workspace::refresh` in Rust); the mock drops the file without recording anything.
- A scenario's `large_files` maps paths to sizes: files of that many bytes of `x`, too large to
  spell out in `files`.

Every command in `ui/src/ipc/bindings.ts` is either used by a scenario or listed in
`fixtures/contract-uncovered.json` as `host_only` (no core behaviour to compare: windows, dialogs,
updater, chat, workflow runs) or `not_contracted` (core behaviour the mock re-implements without a
scenario yet). `contract.test.ts` fails when a command is in neither, in both, or no longer exists,
so a new command needs a scenario or a stated reason. The mock calls its commands by Tauri name
through a table it reads from `bindings.ts` itself, so argument names and order can't drift.

The mock also behaves like the app where the UI's races depend on it (`mock.vault.test.ts`): about
100 ms after any change to the vault it sends one `vault-changed` naming the changed paths, as the
watcher echoes the app's own writes; each vault root keeps its own files, history, proposals,
bookmarks, rules, planner and workflow runs (`/mock/vault` holds the sample notes, other roots start
empty); and paths ignore case like APFS while keeping the case they were created with. Tests that
need the echo use fake timers or wait for it; `resetMock` drops a pending one.

Add a scenario and corresponding command support to **both** runners in the same change. Never
skip an unknown command or infer success from a missing field. Use fixed timestamps where date
formatting matters and avoid comparing nondeterministic IDs/times across implementations.

## Coverage matrix

| Boundary | Shared/core/mock coverage | Tauri adapter coverage | Native boundary |
| --- | --- | --- | --- |
| File writes | Current hash, conflict preserves data, duplicate create | Generated handler dispatch, camelCase `expectedHash`, serialized error/current hash | Packaged editing/restart smoke |
| Rename | Link rewrite, old path absent, partial failure retains completed move | Error shape covered by common serialization | OS permissions and crash recovery remain core integration tests |
| Review | Accept/reject, conflict, explicit force, repeated decision | Ordinary command routing uses generated handler | Cross-process history notifications require native smoke |
| Planner | Nested stale revision, completion guard over every descendant, reopen/archive/trash/restore, an archived parent hiding its tree, event/session ranges (order, zero length, time zone, UTC storage) | Actual `PlannerChanged` through Tauri emitter | Real planner command/event journey belongs to packaged smoke |
| Templates | Preview hash conflict, no file created on conflict, refreshed create | Nested request dispatched through real generated handlers | UI selection remains browser coverage |
| Source rules | Hidden read, read-only write, person override | Not forced through a UI command that deliberately runs as person | CLI/MCP permission tests remain authoritative |
| Calendar | Weekly (BYDAY, UNTIL) and monthly all-day recurrence expanded in `planner_calendar_range` | `PlannerChanged` as above | Time-zone/DST expansion remains core tests |
| Days | `carry_over` moves open tasks with their nesting and marks them `[>]`; `days` and `daily_note` find the notes | Not dispatched through Tauri | — |
| Undo | `undo_change` restores the text kept before the first edit; a second undo conflicts | Generated handler dispatch | — |
| Trash | A note, a folder (empty subfolders too) and several items at once each come back with one `undo_operation`, exact text included, and undoing that deletes again, leaving what was edited since it came back; a taken name refuses the whole undo; a file too large to keep and a file another program deleted offer no undo; a move of several items that stops partway says what went and where it stopped | Generated handler dispatch; `delete_path` and `delete_paths` refuse a stale generation; `delete_paths` with several paths and one that can't go | The real Trash, binary bytes, the size and count caps and a deletion whose kept files were pruned are core tests (`api::trash`) |
| Tag rename | Frontmatter and inline tags with nested tags, a merge keeping the vault's spelling and one tag per note, a nested tag alone, onto a parent or descendant, a note changed since the preview skipped, unsafe YAML reported, invalid and unused names, the same name a no-op; one `undo_operation` restores every note and saved search, and redoes | Generated handler dispatch; `rename_tag` and `undo_operation` refuse a stale generation | Agents' folder rules and review are core and MCP tests |
| Replace | Plain text in any case, in frontmatter, code and links; a pattern with numbered and named groups, `\n` and `$$`; whole words, match case, a folder and a tag as scope; a match opted out; an empty replacement; canvases and oversized files left out; a file changed since the preview, a gone file and a JSON file left invalid skipped; an unknown operation and another query's; a match numbered past the limit; a path spelled another way; a result too large to keep refused without being built, its size counted in bytes; a file with more matches than the run has left judged on all of them; invalid patterns and limits; one `undo_operation` restores every file, and redoes | Generated handler dispatch; `replace_in_files` refuses a stale generation and a selection past the limit | Agents' folder rules and review are core and MCP tests; the matching rules are `fixtures/replace.json`, run by core and the mock |
| Query | Nested tags, negation, AND filtering, zero limit, empty result | `query_notes` registered in test dispatcher | Broader query parser properties remain core tests |
| Import | Binary/null text content, collision suffix, invalid traversal | Raw bytes, percent-encoded Unicode header, malformed/missing headers, JSON-body rejection, exact stored bytes | Finder drag/drop remains native/manual |
| Events | Shared `fixtures/events.json` verifies actual mock history/vault/planner emissions | Actual progress/changes/planner structs serialized through Tauri emitter | Transport ordering/lifecycle and WKWebView belong to native smoke/session regressions |

The corpus currently has 80 scenarios. It is risk-focused, not a claim of complete command coverage.
Index progress is not simulated by the in-memory mock; its fixture also typechecks against the UI
consumer. Session/health envelope changes must update `events.json` and both sides' assertions.

## Layers and commands

```sh
cargo test -p mosaic-core --test contract
cargo test -p mosaic-app contract_tests
pnpm --dir ui exec vitest run src/ipc/contract.test.ts src/ipc/events.contract.test.ts
cargo test -p mosaic-app bindings_are_current
```

`src-tauri/src/contract_tests.rs` uses Tauri's test runtime to dispatch the **production generated
command handlers** with `InvokeRequest`, and validates real serialized responses. It does not call
the core dispatcher used by `contract.rs`. Event tests use the real Tauri emitter and listeners.
The test runtime avoids starting a macOS webview; these tests prove argument routing and wire shape,
not the installed WKWebView, asset protocol, watcher timing, or bundle contents. The packaged desktop
smoke lane (architecture improvement 09) covers that distinct boundary.

The `tauri/test` feature is enabled only as a development dependency. These tests introduce no new
production command or alternate IPC endpoint. Existing generated-binding freshness remains required.
