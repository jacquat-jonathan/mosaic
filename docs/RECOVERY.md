# Portable backup and recovery

`mosaic backup` creates a recovery bundle, verifies it, and restores into a **new location only**.
A bundle is an **unencrypted directory** or, when asked, **one file encrypted with a passphrase**
(see [Encrypted bundles](#encrypted-bundles)). It does not merge into or overwrite an existing vault.
This is a manual, bounded recovery flow, not a scheduled backup/retention service. No release or
Keychain key is needed. In the app, **Settings › Vault folders › Backup** creates either kind where
you choose in a save dialog; restoring stays with `mosaic backup restore`. The app shows that
dialog itself and writes only to the place you answered it with, once: the page that draws
Settings never names a destination, so nothing running in it can have the vault copied somewhere
you didn't pick.
[STATE_OWNERSHIP.md](STATE_OWNERSHIP.md) maps every store Mosaic keeps, inside and outside the vault,
and what a move, copy or synced folder does to each.

```sh
mosaic --vault /path/to/vault backup create /backup/Mosaic-2026-11-09
mosaic backup restore /backup/Mosaic-2026-11-09 /path/to/recovered-vault
# Inspect the dry-run report first. Explicitly apply to create the new vault:
mosaic backup restore /backup/Mosaic-2026-11-09 /path/to/recovered-vault --apply
```

The bundle destination's parent must already exist, and the bundle must be outside the source vault.
The restore destination's parent must exist too. `--json` returns the manifest or preview as JSON.
A restore preview verifies every declared file's checksum and database integrity and reports existing
filesystem destinations as conflicts. Apply checks again. Never open the destination until apply
returns successfully. Keep an untouched backup until you have inspected the recovered vault.

## Choose private state explicitly

Add `--include-private-state` to **both** create and restore to preserve private history/settings:

```sh
mosaic --vault /path/to/vault backup create /backup/full --include-private-state
mosaic backup restore /backup/full /path/to/recovered --apply --include-private-state
```

This can include deleted note versions, proposals, private workflow answers/transcripts, bookmarks,
and agents' access rules. The flag is not encryption. Encrypt the bundle with `--encrypt` (below),
or store it on encrypted storage with appropriate access controls.
Mosaic does not export passwords, feed URLs, or Keychain references, with one exception: the
planner snapshot of a vault with calendar sync accounts names those accounts (see the table),
never their passwords. Notes/history themselves can
contain secrets written by their author; there is no content redaction. Bundles initially have a
private staging-directory mode; preserve that protection when copying them elsewhere.

| Persistence | Default bundle | With private state | Restore behavior |
| --- | --- | --- | --- |
| Notes, attachments, vault folders and hidden content such as `.obsidian` | Included | Included | New vault content |
| `.mosaic/planner.sqlite3` | Consistent SQLite backup snapshot | Same | Integrity checked; supported older schemas migrate in staging |
| Undo history and proposals (`history.db`) | Excluded | SQLite backup snapshot | New vault's independent history |
| Agent rules, bookmarks, scheduler state/transcripts | Excluded (workflows start paused) | Known per-vault JSON files | Restored under fresh identity; workflows paused, unfinished runs marked interrupted. Without restored rules, the vault shows a banner until the person sets or keeps its folder rules for AI |
| Vault preferences and template configuration | Excluded | Only this vault's entries | Installed for destination without changing source/global settings; HTML preview script and internet permissions are reset |
| Calendar subscriptions | Count/reconnection notice only | Same | Re-add subscriptions explicitly; credentials and feed URLs excluded |
| Calendar sync accounts (tables in the planner database, when the vault has any) | Included with the planner: server address, user name, synced events with their original iCalendar text, queue and log. No password | Same | Listed in the restored vault, but nothing is synced there until the person chooses to sync from that copy; see [CALENDAR_SYNC.md](CALENDAR_SYNC.md#copies-of-a-vault) |
| Search indexes, calendar caches, SQLite journal/SHM files | Excluded | Excluded | Derived index rebuilt in memory during validation and rebuilt normally on open |
| Source vault ID, old planner migration backup, unknown `.mosaic` files, Git metadata | Excluded | Excluded | Fresh identity, no accidental history sharing |
| Global app settings, recent-vault list, UI layout, installed agents/tools | Excluded | Excluded | Keep destination machine settings |

Absent Application Support state produces a warning, not invented history. Legacy external state
that has never been migrated into the per-vault identity location is not silently imported by backup;
open it with Mosaic first if that state is needed. Moving the original vault preserves its identity;
restoring always behaves as a **copy**, even when the original no longer exists and the bundle is
restored to the folder the original was in: every restore writes a new vault id. For calendar sync
accounts this means the restored vault sends and deletes nothing until the person chooses **Sync
from this copy** in Settings › Calendar accounts.

Folder rules for AI live in Application Support, so they don't travel inside the vault. A Finder
duplicate starts with its original's rules (recognised by the `.mosaic` folder's device and inode
where available, so a copy stays a copy even if the original was moved too), and so does a vault
whose `.mosaic` folder went missing (Application Support remembers which id each folder had). A
vault opened on another Mac, or restored without its private state, has no rules there: Mosaic
shows a banner until the person sets the rules or keeps them as they are.

## Encrypted bundles

Encryption is optional. Ask for it when the bundle leaves your Mac: a removable disk, a cloud
folder, another person's server.

```sh
mosaic --vault /path/to/vault backup create /backup/Vault.mosaic-backup.age --encrypt
mosaic backup restore /backup/Vault.mosaic-backup.age /path/to/recovered-vault          # dry run
mosaic backup restore /backup/Vault.mosaic-backup.age /path/to/recovered-vault --apply
```

`--encrypt` writes one file, which must be new and end in `.age` (`.mosaic-backup.age` by
convention). `restore` recognises an encrypted bundle by its content, not its name, and asks for the
passphrase; `--include-private-state` works as for a directory bundle.

**What is encrypted.** The whole bundle: every note and attachment, their names and sizes, the
planner snapshot, any private state, and the manifest with its checksums. Someone holding the file
without the passphrase learns that it is an age file encrypted with a passphrase, its total size
(about the size of the vault) and its date. Nothing else.

**What is not.** The vault itself, and the copies Mosaic keeps beside its own databases: the
planner backup taken before an upgrade (`.mosaic/planner-backup.sqlite3`) and a damaged planner kept
after a restore (`planner-corrupt-*.sqlite3`). They sit inside the unencrypted vault they came from,
so encrypting them would protect nothing and would put a passphrase between you and an automatic
recovery. A directory bundle (without `--encrypt`) is not encrypted either. For data at rest on
your Mac, use FileVault.

**The passphrase.**

- At least 12 characters. Length is the only rule; a few unrelated words work well.
- **There is no recovery.** Mosaic doesn't store the passphrase (not on disk, not in the Keychain)
  and can't reset it. Without it the bundle can't be opened by anyone. Keep it in a password
  manager, apart from the bundle.
- On a terminal Mosaic asks for it without showing it, twice for a new bundle. A script supplies it
  with `--passphrase-file <path>` (a file only you can read: `chmod 600`, anything more open is
  refused; one trailing line break is dropped; a link is judged by the file it leads to) or
  `--passphrase-stdin`, which reads a pipe or a redirected file and is refused on a terminal,
  where what you type would be shown. A passphrase can be up to 4096 bytes long. It is never
  taken from an argument or an environment variable, where other processes and the shell's
  history could see it, and it is never printed or logged.
- AI tools never see it. No MCP tool creates, opens or restores a bundle, and `mosaic call` has
  nothing that does ([MCP_COVERAGE.md](MCP_COVERAGE.md)).

**Failures are whole.** A wrong passphrase is reported as such. A file that was cut short, changed
or extended fails its integrity check (“damaged or incomplete”): the format authenticates its
header, every 64 KiB of the content and the end of the file. (Damage to the header line that holds
the wrapped key can't be told from a wrong passphrase, and reads as one.) Restore decrypts and validates
the entire bundle in private staging before the new vault appears, so either failure leaves no
destination and no partial vault.

### Opening an encrypted bundle without Mosaic

An encrypted bundle is a standard [age](https://age-encryption.org/v1) file (passphrase recipient,
scrypt work factor 18) holding a tar archive of an ordinary bundle. That format was chosen so your
backup does not depend on Mosaic: the stock `age` tool (`brew install age`) and `tar` open it.

```sh
age --decrypt --output backup.tar Vault.mosaic-backup.age    # asks for the passphrase
tar -xf backup.tar                                           # creates ./mosaic-backup/
```

`mosaic-backup/content/` holds the notes and attachments as they were in the vault, and
`mosaic-backup/planner.sqlite3` the planner. The folder is also an ordinary bundle: if Mosaic is
available again, `mosaic backup restore mosaic-backup /path/to/recovered-vault --apply` restores it
with its checks. `backup.tar` and `mosaic-backup/` are unencrypted: delete them when you are done.
Mosaic's tests decrypt a bundle this way, with the `age` library's plain interface and, where the
`age` command is installed, with the command itself (checked with age 1.1.1).

### Limits of encrypted bundles

- Passphrase only: no key files or public-key recipients, and no ASCII-armoured (`-a`) files.
- Encrypting and decrypting stream the bundle, so memory does not grow with the vault; deriving the
  key from the passphrase takes about a second and 256 MiB of memory, by design of the format.
- Creating one first builds and validates the ordinary bundle in a `.mosaic-backup-*` folder in
  your temporary folder (`$TMPDIR`, on your Mac, never beside the destination), then reads the
  encrypted file back and checks every file against the manifest before giving it its name. That
  needs free space for a temporary copy of the vault. A dry run or restore unpacks into a
  `.mosaic-restore-*` folder beside the destination, where the restored vault goes anyway, and a
  restore builds the new vault in a second `.mosaic-restore-*` folder there (its Mosaic state, when
  you asked for it, in a `.restore-*` folder under Mosaic's own `vaults` folder). All of these
  are unencrypted while they exist and can be opened by your user alone (mode 700), whatever
  the folder around them allows. The folder that becomes the restored vault gets an ordinary
  new folder's permissions at the moment it takes the vault's name.
- They are removed when the command ends, and also when it is stopped: Ctrl-C, `kill` (a
  termination request) and closing the terminal make `mosaic backup` remove them, and the
  unfinished encrypted file, before it exits with the signal's status; quitting Mosaic in the
  middle of a backup made from Settings does the same. Stopping and finishing exclude each
  other: a backup or restore that is stopped leaves nothing under the final name, and one that
  had already given the bundle or the vault its name is complete, is left alone, and ends
  normally. What can still leave a folder behind is a crash, a power loss or `kill -9`.
- Every later backup removes leftovers from the temporary folder: folders named
  `.mosaic-backup-*` that belong to the user running it, were last changed more than a day ago,
  and are not held by a running backup. A backup keeps its folders locked for as long as it
  runs (the system releases the lock when the process ends, however it ends), so one that takes
  longer than a day, or sleeps with the Mac, is never taken for a leftover. Delete a newer one,
  or a `.mosaic-restore-*` folder beside a destination, by hand.
- Only the databases need that temporary copy (SQLite gives a consistent snapshot only as a
  file). Notes and attachments are staged too, so that the manifest's sizes and checksums describe
  exactly the bytes that get encrypted even if a note changes while the backup runs.
- When opening an encrypted bundle, a file name or archive header larger than one megabyte is
  refused; no bundle has one.
- A new bundle never replaces an existing file.

## Consistency and recovery limits

Each SQLite database uses SQLite's backup API, including committed WAL data. Busy snapshots have a
30-second deadline. Notes, planner, history and settings are not one cross-store transaction: pause
editing, agents and external writers for a common recovery point. Symlink assets, non-UTF-8/backslash filenames, nonportable case-colliding paths and special files
are refused rather than followed outside the chosen vault; the error names the file. Empty content folders are currently not
represented in the manifest and are not recreated unless they contain a file.

A bundle has a versioned `manifest.json`, Mosaic version, privacy selection, planner schema, file
sizes and SHA-256 hashes. Note and attachment modification times are kept in `mtimes.json` beside
the manifest and restored with the files; a bundle without it restores with the restore time. Unknown formats, newer planner schemas, traversal paths, symlinks, duplicate
entries, missing files and checksum mismatches are rejected. Bundle reads pin no-follow file descriptors; database validation uses only checksummed main-file bytes in private staging, never undeclared WAL sidecars. Checksums detect corruption, not the
identity of a backup's author: restore only bundles you trust. There is no automatic execution of
restored workflows; resume them explicitly after reviewing their agents and access rules.

Restore first validates and copies into private sibling staging directories, migrates the staged
planner and rebuilds its derived index. Publication refuses even an empty destination created during
the operation. Failure before publication leaves no destination. Ordinary later failures roll back
newly created vault/state; originals and the bundle remain untouched. A process/machine crash can
leave `.mosaic-restore-*` or `.restore-*` staging directories, or a new vault/state after publication
but before the final settings write. Do not treat an interrupted command as a successful restore;
inspect that new destination and restore again into another new location. Mosaic never deletes an
existing destination to retry. App metadata and the vault are on potentially different filesystems,
so final publication is not a single filesystem transaction across both stores.

## Restore drill

After a successful restore, open the recovered vault, read several notes and attachments, verify
planner tasks, inspect selected undo history and bookmarks, and run a search. Reconnect calendars.
Compare original files before removing any old data. Tests exercise a live planner/history snapshot,
notes, opt-in settings, independent identity, index rebuild, dry-run, older/newer schemas, corruption,
missing support, refused existing destinations and failures without modifying originals; for
encrypted bundles, a wrong passphrase, truncation at several offsets, flipped bits, archives that
are not bundles, memory use on a large bundle and recovery with the stock tools. Retention and
in-place recovery are deliberately outside this first version.
