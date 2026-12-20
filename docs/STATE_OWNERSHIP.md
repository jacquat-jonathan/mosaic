# State ownership

Where Mosaic keeps each piece of state, what it is keyed by, who writes it, and what happens to it
when a vault is moved, copied, synced to another Mac or backed up. Read this before adding a store,
changing a key, or answering "will this survive …?". [RECOVERY.md](RECOVERY.md) covers the backup
bundle in detail; this page is the map.

Abbreviations: **AppSup** is `~/Library/Application Support/dev.jona.mosaic` (`MOSAIC_SETTINGS_DIR`
overrides it, `settings::app_support_dir`); **Cache** is `~/Library/Caches/mosaic`
(`MOSAIC_CACHE_DIR`, `settings::cache_dir`); **vault id** is the UUID in `<vault>/.mosaic/vault.json`.

## Matrix

| Store | Location | Keyed by | Writers and multi-process safety | Move the vault | Copy (duplicate) the vault | Sync the vault folder to another Mac | Backup bundle |
|---|---|---|---|---|---|---|---|
| Notes and attachments | the vault folder | vault-relative path | App, CLI, MCP through `Vault`. Atomic: temp file in the same folder, `fsync`, rename (`vault.rs` `atomic_write`). No lock: an `expected_hash` write checks, then renames. | Travel with the folder. | Copied. | Synced by the sync tool. | `content/` |
| Vault identity | `<vault>/.mosaic/vault.json` | — (holds the id) | Created once with a hard link so concurrent first opens agree (`vault_id.rs`). Later rewrites: temp + rename, no lock. Unreadable JSON is an error, never overwritten. | Same id; the old root is recorded in `migration_roots` and `root` is rewritten. | If the original is still at its stored root, the copy gets a new id (fresh history and app state); if the original is gone, the copy keeps the id. | The file travels. Each Mac's path differs from the stored `root` and the other Mac's path is absent, so each open keeps the id and rewrites `root`: the synced file changes on every open on alternating Macs. | Excluded; a restore gets a new id. |
| Planner database | `<vault>/.mosaic/planner.sqlite3` | vault folder (rows are not keyed by id) | App, CLI, MCP. SQLite with `journal_mode=DELETE` (rollback journal `planner.sqlite3-journal`), `synchronous=FULL`, 5 s busy timeout; `quick_check` on every open; a newer schema is refused. | Travels with the folder. | Copied: both vaults start with the same planner data. | The database and a live `-journal` are synced like any file; nothing detects a conflicted copy. | Consistent snapshot `planner.sqlite3` |
| Calendar sync data | tables `sync_*` in the planner database, created when the first account is connected ([CALENDAR_SYNC.md](CALENDAR_SYNC.md#storage-and-compatibility)) | vault folder; `sync_meta` records the vault **id** sync was set up in | Core (`planner/sync_store.rs`, `calendar_sync/`), through the planner's write lock. The outbound queue is filled by triggers in the transaction of the change, also for writes by an older Mosaic. | Travels; same id, keeps syncing. | Copied, but the copy's id differs: it syncs nothing until the person chooses to sync from that copy. | Travels with the database. The password does not (Keychain), so the other Mac lists the accounts and can't sync until the password is entered there. | In the planner snapshot, without passwords. A restored vault has a new id and syncs nothing until the person chooses to. |
| Calendar account passwords and sign-ins | macOS Keychain, service `com.mosaic.calendar-subscription`: account `calsync-<sync account id>` (a password, or a Google or Outlook account's refresh token) and `calsync-oauth-google-<hash of the client id>` (the owner's OAuth client secret). The client's **id**, which is not a secret, is in two places: `settings.json` (`calendar_sync_google_client_id`, the client new sign-ins use, written by the app only), and the settings of each Google account in the planner database (`GoogleConfig.client_id`, the client that account signed in with), which travel with the vault and are in its backups. An Outlook account's Microsoft app registration has no secret and nothing in the Keychain: its **client id and tenant** are in `settings.json` (`calendar_sync_microsoft_client_id`, `calendar_sync_microsoft_tenant`, the registration new sign-ins use, written by the app only) and in each Outlook account's settings (`MicrosoftConfig.client_id`, `tenant`). | sync account; the OAuth client is per Mac | Core through the subscriptions' `SecretStore` (`/usr/bin/security`). | — | — | Per Mac. The account's row arrives without them: it shows as needing the password or the sign-in again, and asks the server nothing until then. | Never included. |
| Calendar sync state that is never stored | memory of the running process only: a Google or Outlook account's **access token** (`calendar_sync/oauth/bearer.rs`; renewed from the refresh token when needed), a **replaced refresh token the Keychain refused to store** (kept in the same slot until a later write succeeds; lost at quit, after which the account asks to be signed in again), a **sign-in in progress** (its PKCE verifier, `state`, authorization address and the loopback listener's port), and the app's **scheduler** (which account's pass is running or asked for, when each last started, the debounce after a planner change; `src-tauri/src/calendar_sync/scheduler.rs`). When to try a failing account again is not here: it is in the account's row (`backoff_until`). | process | The app: no other program signs in or runs a pass. | — | — | — | Never included; gone at quit. A sign-in that was waiting for the browser is abandoned. |
| Planner migration backup | `<vault>/.mosaic/planner-backup.sqlite3` | vault folder | Taken only before a schema migration of an existing database; one generation, replaced on the next upgrade. **Restore last backup** keeps the replaced database as `planner-corrupt-<ms>.sqlite3`. | Travels. | Copied. | Synced. | Excluded. |
| Agent skill mirror | `<vault>/.claude/skills/` and `.mosaic-agents.json` there | vault folder | App (`agents.rs`). | Travels. | Copied. | Synced. | `content/` |
| Write temps | `.mosaic-*.tmp` beside the file, `.vault.json.<uuid>.tmp` | — | Short-lived; hidden from listings. | — | — | Can be synced mid-write. | Excluded. |
| Settings | `AppSup/settings.json` (+ `settings.lock`) | vault **path** for recent vaults, templates and vault preferences (and the legacy bookmarks, rules and scheduler maps); vault **id** for calendar subscriptions | App, CLI, MCP. Read-modify-write under an `flock` on `settings.lock`; temp + rename. | Templates and preferences stay keyed by path, but `Workspace::open` copies them once from the vault's previous folder (`Settings::adopt_moved_vault`); entries at the new folder win. | The copy has none of them under its path. | Per Mac. | Templates and preferences only with private state. |
| Per-vault state | `AppSup/vaults/<id>/`: `rules.json`, `bookmarks.json`, `tessera-state.json`, `tessera-requests.json`, `workflow-approvals.json` (+ `state.lock`) | vault id | App, CLI, MCP. Read-modify-write under an `flock` on `state.lock`; temp + rename. Copied from `settings.json` once on first open (`vault_state.rs`). | Follows the id. | New id: empty. | Per Mac. | Rules, bookmarks and scheduler state only with private state. |
| History and proposals | `AppSup/vaults/<id>/history.db` (WAL) | vault id | App, CLI, MCP, workflow runs. SQLite WAL, 5 s busy timeout plus retries. 50 versions per file, 60 days. Migrated once from the legacy `Cache/<hash>/history.db`. | Follows the id. | New id: empty history. | Per Mac: the other Mac has its own. | Snapshot only with private state. |
| Search index | `Cache/<sha256(vault path)[:16]>/index.db` (WAL) + `.dirty`, `.watched` | vault **path** | App, CLI, MCP. WAL, retries on busy; schema version change rebuilds. Derived: always rebuildable. | New path: rebuilt; the old index stays orphaned (no cleanup). | Rebuilt. | Per Mac, rebuilt. | Excluded. |
| Calendar feed cache | `AppSup/calendar-cache/<subscription>.ics` | subscription id | App. Temp file then keep. | — | — | Per Mac. | Excluded (subscriptions are a count and a reconnect notice). |
| Calendar feed URLs | macOS Keychain, service `com.mosaic.calendar-subscription`, account = subscription secret id | subscription | App, through `/usr/bin/security`. | — | — | Per Mac. | Never included. |
| Window frame | `AppSup/window.json` | — | App, temp + rename. | — | — | Per Mac. | Excluded. |
| Update state | `AppSup/update-error.txt`, `~/Library/Logs/Mosaic/update.log`, downloads in the system temp folder | — | Updater and its install helper. | — | — | Per Mac. | Excluded. |
| Claude setup | `~/Library/Application Support/Claude/claude_desktop_config.json` (+ `.bak`), `~/.local/bin/mosaic` link | — | App on request: read, merge, backup, temp + rename; no lock. | — | — | Per Mac. | Excluded. |
| UI per vault | webview localStorage `mosaic:layout:<root>`, `mosaic:chats:<root>`, `mosaic:planning:<root>`, `mosaic:notifications:<root>`, `mosaic:native-notified:<root>`, `mosaic:reminders-fired:<root>`, `mosaic:seen-failed-runs:<root>`, `mosaic:board-views:<root>`, `mosaic:board-collapsed:<root>`, `mosaic:todo-done-open:<root>`, where `<root>` is `vault:<id>` once the vault has an id (`ui/src/state/vaultStorage.ts`) | vault **id** (the folder until the vault has one) | The app's window(s); last write wins. Copied once from the folder key the first time the id key is used. | Follows the id. A vault moved before it was first opened with id keys starts from empty UI state. | New id: starts empty. | Per Mac. | Excluded. |
| UI global | localStorage `mosaic:settings`, `mosaic:ui`, `mosaic:tour`, `mosaic:planner-calendar-mode`, `mosaic.capture.target` | — | The app's window(s). Every window applies `mosaic:settings` when another one changes it (`syncPrefsFromStorage`); only the main window writes `mosaic:ui`. | — | — | Per Mac. | Excluded. |
| Unsaved-edit journal | localStorage `mosaic:unsaved-journal` (the main window's tabs) and one `mosaic:unsaved-journal:window:<id>` per note window (`<id>` is made by that window's page and lasts as long as it does); entries name the vault id | vault **id** and path | Each window writes its own key only, with the entries of its own dirty buffers (`ui/src/state/journal.ts`): no key is read, changed and written by two pages, so no window can drop another's entry. The main window moves what note windows left behind into its own journal when a vault opens, then offers it back; the key of a note whose window is still open is left to that window. | Follows the id. | New id: nothing offered. | Per Mac. | Excluded. |
| Open buffers | memory of each window's page (`ui/src/state/workspace.ts`) | vault-relative path, per window | One buffer per file **per window**: the main window's tabs share one, and each note window has its own. Nothing is shared between windows or held by the host. Every save is `write_file` with the hash the buffer was read at, so two buffers of one file can't overwrite each other: the second gets a conflict. | — | — | — | — |
| Note windows | memory of the host (`src-tauri/src/note_windows.rs`): which window shows which file | vault-relative path as the vault spells it (`Vault::spelled`), for one vault activation | The host only. Follows renames and moves made through Mosaic; an entry goes when its window closes. Never written to disk: note windows are not reopened at the next launch. | — | — | — | — |

## What follows from it

- **Two identity schemes.** History, rules, bookmarks, scheduler state, calendar subscriptions and
  the UI's per-vault localStorage follow the vault id, so they survive a move. The search index,
  templates and vault preferences follow the path: a move rebuilds the index, and templates and
  preferences are copied once from the previous folder when the vault opens at the new one (see
  [CALENDAR_IDENTITY.md](CALENDAR_IDENTITY.md#remaining-path-keyed-state)). New per-vault state
  should be keyed by the vault id.
- **In-vault files are shared with sync tools.** `.mosaic/vault.json` and the planner database live
  in the vault on purpose, so the planner travels with the notes. A sync tool sees them like notes:
  - `vault.json` stores the absolute `root`; on two Macs with different paths each open rewrites it.
  - The planner database uses a rollback journal; a sync taken mid-transaction can carry a
    database without its journal, and two Macs writing between syncs can produce a conflicted copy
    (for example `planner 2.sqlite3`). No code detects such copies yet.
  - Open the planner on one Mac at a time, and let the sync finish before opening it elsewhere.
- **Several windows, one vault.** A note moved to its own window (File › Open in New Window) is a
  second web view on the same vault activation. It shares no memory with the main window: its
  buffer is its own, and the vault folder is the only thing the windows have in common. A window
  whose buffer has no unsaved changes reloads on `vault-changed`; one with unsaved changes shows
  the Conflict bar. The host keeps one window per file, so two buffers of one file should not
  arise; if they do (a tab opened while its note was moving to a window), the hash check is what
  protects the file. A rename or move is never taken for a deletion: the host marks a file as
  moving from before `rename_path` touches the disk until its window was told
  (`note-window-moved`), and a note window that finds its file missing (the watcher's report, or
  a save) asks the host (`note_window_path`) before it closes or flags anything, so the order in
  which the two reach it doesn't matter. A note window that deletes its own note closes with
  it, so the Undo is the main window's to offer: the host keeps what `delete_path` did for that
  window and hands it to the main window with `note-window-closed` (the operation id comes from
  the host's own record, never from the closing page), and `undo_operation` stays a main-window
  command. A note window never outlives its activation: the main window has every note
  window save and close before it switches vaults, and the host refuses to activate another
  vault while one is still open, rather than close a note that was never asked to save
  ([VAULT_SESSIONS.md](VAULT_SESSIONS.md)).
- **Which window may call what.** Every window runs the same page, so the host decides by the
  window a request comes from, before any command runs (`src-tauri/src/surface.rs`, applied in
  the invoke handler). The main window may call everything. A note window reads what the main
  window reads, makes new notes, appends, ticks tasks and edits planner items (a query, a canvas
  or a PDF in it does), but it writes, moves, deletes and restores one file only, the note the
  host's registry says it shows (`write_file`, `delete_path`, `rename_path`, `restore_version`,
  and `tessera_approve` for the workflow file it saved), and it never calls what belongs to the
  main window: opening, creating or forgetting a vault, opening or closing note windows,
  `report_open_notes`, backups, the settings of the app and of the vault, agent rules, accepting
  or rejecting proposals, undo, vault-wide replace and tag rename, deleting several files,
  starting or stopping chat and workflows, planner backup, import and export files, calendar
  sources, and every command of calendar accounts (two-way sync), its reads included. Quick capture is held to the same rules and shows no note. Every command is in
  exactly one of the three tables (main only, own note, any window), and a test fails for one
  that is in none, so a new command is not reachable from a note window until someone has
  decided that it should be; an unlisted command is refused outside the main window. What a
  note window hands to the main window (`run_in_main_window`) is limited to the commands
  `ui/src/noteWindowCommands.ts` places there; a test holds the host's list and the UI's to
  each other. The mock backend reads the same tables from the bindings and refuses the same
  calls, so a page that makes one fails in the UI's tests. So that no feature of a note window
  needs a command it is refused, `ui/src/noteWindowSurface.test.ts` reads the code a note
  window runs and lists every command it calls, with what for: a call nobody listed, a listed
  one the tables refuse, or a main-window command in a module the note window shares without
  the guard that keeps it out of reach, fails that test; `ui/e2e/note-window.spec.ts` walks the
  features in a browser and fails on anything the mock refused. What needs the main window is
  handed to it or left out of a note window: workflows are not offered there (the selection's
  Run, the palette's Run workflow), nor is "Ask AI to apply them…" for the notes left for the
  AI (chats are the main window's); a link to a note that doesn't exist yet asks for its name
  in the note window, and the new note opens in the main window. This is a second line behind the
  Content Security Policy and the capabilities (`src-tauri/capabilities/note.toml`), not a
  sandbox between notes: a note window can still read the vault.
- **Backups.** The only automatic copy is the planner backup taken before a schema migration. A
  whole-vault backup is a user action ([RECOVERY.md](RECOVERY.md)); restoring it always creates a
  new vault with a new id. Such a bundle can be encrypted with a passphrase, which Mosaic stores
  nowhere (no settings file, no Keychain item). The automatic planner copies are never encrypted:
  they live inside the vault they copy.

## Known gaps

- Keep the last-confirmed root outside the vault (for example `AppSup/vaults/<id>/location.json`)
  so `vault.json` stops changing on every open on a second Mac.
- Report sibling `planner*.sqlite3` files left by a sync tool, the way `PlannerUnavailable` reports
  an unreadable planner.
- Key templates and vault preferences by the vault id instead of copying them on a move.
- The search index of a moved vault is never deleted.
