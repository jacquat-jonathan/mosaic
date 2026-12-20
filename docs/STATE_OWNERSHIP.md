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
| Calendar account passwords and sign-ins | macOS Keychain, service `com.mosaic.calendar-subscription`: account `calsync-<sync account id>` (a password, or a Google account's refresh token) and `calsync-oauth-google-<hash of the client id>` (the owner's OAuth client secret). The client's **id**, which is not a secret, is in two places: `settings.json` (`calendar_sync_google_client_id`, the client new sign-ins use, written by the app only), and the settings of each Google account in the planner database (`GoogleConfig.client_id`, the client that account signed in with), which travel with the vault and are in its backups. | sync account; the OAuth client is per Mac | Core through the subscriptions' `SecretStore` (`/usr/bin/security`). | — | — | Per Mac. The account's row arrives without them: it shows as needing the password or the sign-in again, and asks the server nothing until then. | Never included. |
| Calendar sync state that is never stored | memory of the running process only: a Google account's **access token** (`calendar_sync/oauth/bearer.rs`; renewed from the refresh token when needed), a **sign-in in progress** (its PKCE verifier, `state`, authorization address and the loopback listener's port), and the app's **scheduler** (which account's pass is running or asked for, when each last started, the debounce after a planner change; `src-tauri/src/calendar_sync/scheduler.rs`). When to try a failing account again is not here: it is in the account's row (`backoff_until`). | process | The app: no other program signs in or runs a pass. | — | — | — | Never included; gone at quit. A sign-in that was waiting for the browser is abandoned. |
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
| UI global | localStorage `mosaic:settings`, `mosaic:ui`, `mosaic:tour`, `mosaic:planner-calendar-mode`, `mosaic.capture.target` | — | The app's window(s). | — | — | Per Mac. | Excluded. |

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
- **Backups.** The only automatic copy is the planner backup taken before a schema migration. A
  whole-vault backup is a user action ([RECOVERY.md](RECOVERY.md)); restoring it always creates a
  new vault with a new id.

## Known gaps

- Keep the last-confirmed root outside the vault (for example `AppSup/vaults/<id>/location.json`)
  so `vault.json` stops changing on every open on a second Mac.
- Report sibling `planner*.sqlite3` files left by a sync tool, the way `PlannerUnavailable` reports
  an unreadable planner.
- Key templates and vault preferences by the vault id instead of copying them on a move.
- The search index of a moved vault is never deleted.
