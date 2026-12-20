# Packaged desktop smoke verification

Run `pnpm install --frozen-lockfile` then `bash scripts/native-smoke.sh` on a Mac with a graphical login session. The script builds the production frontend, retains file-size measurements, and packages a debug app with the real WKWebView, production frontend assets, real command router and bundled CLI. It never installs into Applications. `--skip-build` reruns an existing smoke bundle.

The `native-smoke` Cargo feature and `VITE_NATIVE_SMOKE=1` build flag are test-only. The smoke bundle has a separate identifier (`dev.jona.mosaic.native-smoke`); it refuses startup without a marked temporary fixture and isolated settings/cache roots. Ordinary builds contain no smoke command routes or reachable smoke frontend code. Never distribute this bundle or enable the feature in the release workflow. Release signing/build separation remains unchanged.

In CI, the **Packaged desktop smoke** job also runs `cargo clippy --locked --workspace --all-targets -- -D warnings` and `cargo test --locked --workspace --no-fail-fast` after the journey. The **Rust** check runs on Linux, so this is where macOS-only `cfg(target_os = "macos")` code (menu, drag-out, Keychain, spellcheck, atomic exchange) is linted and tested, and where the vault tests meet APFS, on every pull request. The job sets `MACOSX_DEPLOYMENT_TARGET` to the bundle's minimum macOS version (12.0), as `tauri build` does anyway, and the script runs its updater tests with `--workspace`, so the bundle, sidecar, Clippy and test steps reuse each other's dependency builds instead of compiling them again. Its Rust cache key includes that target. The job builds the frontend twice on purpose: `native-smoke.sh` builds the ordinary production bundle, whose sizes it records and whose bundle check proves it has no smoke code, then `tauri build` rebuilds it with `VITE_NATIVE_SMOKE=1` for the smoke app (about 10 seconds each).

The journey opens a temporary vault through native IPC, uses the editor store to save a note, starts the bundled CLI as an MCP server, observes an MCP-only marker path through the filesystem watcher (so a delayed editor-save event cannot satisfy the check), rejects a stale-hash write, creates a planner task, moves a note from its tab to a window of its own (that second webview edits the note and closes itself, and the main window checks that closing saved the edit and that the window is gone), loads the actual image viewer and verifies a 206/eight-byte PDF range response in WKWebView, answers a two-byte range probe for a generated half-second WAV with `audio/wav` and opens it in the media viewer until WebKit's player has its duration (the media path: ranged asset requests from AVFoundation), then restarts the bundle and verifies persisted note/planner content. This is a native integration journey, not synthetic keyboard/mouse coverage. Browser tests remain responsible for interaction details.

After the restart check, the runner measures a launch. It adds generated notes to the fixture vault (`--notes`, 200 by default; each carries the tag `mosaicperf`), launches once without timing so the index is built, then launches `--launches` more times (one by default) in the `measure` phase. That phase does none of the journey's writes: it checks the vault was restored, waits for the product's `mosaic:tree-ready` mark, waits until the backend's tag count says every generated note is indexed (it fails rather than report a partial index), settles for two seconds and reports its timings. The runner samples the app's and the new WebKit helpers' resident memory at that point and writes `measurements.json`. Every launch gets a fresh nonce (`MOSAIC_SMOKE_LAUNCH`) that the app echoes in each report, and the phase's report file is deleted before the app starts, so a report left by an earlier launch can never be read as this one's. `scripts/native-smoke/measure.py` holds the pure parts (note generation, report acceptance, timing and `ps` parsing), tested on Linux by `scripts/tests/test_native_measure.py`.

`bash scripts/native-smoke.sh --performance <artifacts-dir> <notes> <launches>` is the weekly performance report's native stage ([PERFORMANCE.md](PERFORMANCE.md)): the same journey and measurement on a release-profile smoke bundle (`target/release/bundle/macos`), with artifacts in the given directory. It skips the updater fixtures. The bundle is still the test-only one and is never installed or published.

`target/native-smoke` retains phase reports, launch measurements, native stdout/stderr, runner/architecture information, build logs and frontend sizes. Window-only screenshots are attempted using the smoke process ID; missing Screen Recording permission or blank captures are recorded explicitly in environment.json. The harness never captures other windows or the desktop. Viewer checks use bounded waits and stage reports; no detached image decode promise can leave a phase waiting indefinitely. Failure reports are uploaded even when the process times out. The runner terminates only its own launched process and removes only its own temporary fixture.

Updater tests use fixture Ed25519 keys to reject unsigned/modified/wrong-key manifests, and execute the exact production install-helper script with a disposable Applications tree. A deliberately refused launch exercises the real atomic exchange and rollback, leaving the original fixture app and note untouched. No network release, production signing key, live application, or actual LaunchServices registration is involved in these updater fixtures.

## Platform and integration matrix

| Boundary | Automated lane | Remaining manual check |
| --- | --- | --- |
| Apple Silicon, macOS 15 | Packaged debug native IPC journey and update fixtures | Release-optimized universal bundle and normal first-launch approval |
| Intel | Not established by ARM runner | Run smoke script on Intel; test universal release launch |
| macOS 12 minimum | Not established by macOS 15 runner | Run on supported Intel/Apple Silicon macOS 12 devices |
| Screenshot capture | Window-only capture attempted | Grant recording permission if host refuses; inspect diagnostics |
| Planner corruption/recovery (02) | Adapter fixtures in PR 02 | Run native failure/recovery journey after 02 integration |
| Session asset revocation (03/06) | Protocol/security fixtures in PR 06 | Extend native journey to old-URL rejection and HTML relative assets after integration |
| Note windows and the menu (macOS only) | Host tests on Tauri's test runtime (registry, quit gate, which window may call what) and the lock discipline of `menu.rs` on Linux; the journey moves one note to a window and closes it | The checks under [Note windows, backups and the spell checker](#note-windows-backups-and-the-spell-checker-by-hand) |
| Encrypted backups | Core, CLI, host and mock tests; the save dialog itself is not driven natively | The same section |
| Spell checker language | The fallback decision is tested with a stand-in spell checker; `NSSpellChecker` itself only compiles in this job | The same section |
| Calendar accounts (Keychain, browser sign-in) | Core and host tests with an in-process server, an in-memory Keychain and the mock; `/usr/bin/security` and the browser are only reached on a Mac | [Calendar accounts, by hand](#calendar-accounts-by-hand), after the real-account checklist in [CALENDAR_SYNC.md](CALENDAR_SYNC.md#first-run-against-a-real-account) |

The asset journey calls the application `fileUrl` helper rather than hardcoding a protocol, so it exercises the session protocol when merged with 06. The integrated baseline offers partial planner availability, covered by adapter tests; the native corruption/recovery cases still require the scenarios in the matrix. Session/asset revocation is in the main baseline (`src-tauri/src/assets.rs`), but the native journey does not yet exercise old-URL rejection or HTML relative assets; add those scenarios to the smoke run. CLI/MCP and ordinary UI coverage continue independently.

## Note windows, backups and the spell checker, by hand

The journey above opens one note window and closes it. What only AppKit, a second WKWebView or
a real terminal can show is checked by a person on a Mac before a release that touches these
areas. Use a vault with a few notes and a second vault to switch to.

Note windows:

1. Open three notes in windows of their own (File › Open in New Window, ⇧⌘O). Click from
   window to window quickly for ten seconds while typing in each, then open the File, Edit and
   View menus in each. The app never hangs or shows the spinning cursor, and the menu follows
   the front window: Save and Close Tab act on a note window's note, and Open in New Window,
   Split Right and Toggle Sidebar are dimmed there and enabled again in the main window. (A
   menu item changed while a menu lock was held would hang here. The order of locks is tested
   on Linux; the AppKit calls only run on a Mac.)
2. With a note in its own window, rename it and then move it to another folder from the main
   window's file tree. The window keeps its text, takes the new title, and never says the note
   was deleted. Repeat with unsaved text in the window: it stays and is saved under the new
   name.
3. Rename the same note from Finder while its window is open. If the window says the note was
   deleted, note it: an outside rename reaches the app as two separate changes and may still be
   read as a deletion (known, older than note windows).
4. Type in two note windows without saving, then force-quit the app (⌥⌘⎋). On the next launch
   both notes' unsaved text is offered back, each once.
5. Make an unresolvable change in a note window (edit the file in another editor, then type in
   the window so the Conflict bar shows), and choose another vault in the main window. The
   window comes forward and asks what to do; **Cancel** there leaves it open, and the main
   window stays in its vault with its tabs. Nothing is lost. Resolve the conflict and switch
   again: the window closes and the other vault opens.
6. Delete a note from its own window (Command Palette › Move current file to the Trash). The
   window closes and the main
   window offers **Undo**; Undo brings the note back in a tab.
7. Use a note window for a minute: type, follow a wiki link (it opens in the main window),
   toggle a task, tick a task listed by a ```` ```query ```` block, paste a screenshot, drag an
   image in from Finder, click a link to a note that doesn't exist yet (the New note dialog
   opens in the note window; the note it makes opens in the main window), restore an older
   version from Show file history, move the file with Move current file…, search from the
   palette. Nothing fails with a message that starts "not allowed:". Such a message in ordinary
   use is a command missing from a note window's list in `src-tauri/src/surface.rs`
   (`ui/src/noteWindowSurface.test.ts` and `ui/e2e/note-window.spec.ts` check the same against
   the mock, which cannot show what only the app's own windows do: the Finder drag, the pasted
   screenshot's bytes, the two windows sharing one folder).
8. Quit with ⌘Q while a note window has unsaved text: it is saved, and the app quits. Quit
   again with a conflict showing in a window: the app waits for the answer and stays open on
   Cancel.

Backups:

9. Settings › Vault folders › Back up…, with **Encrypt with a passphrase** on. The save dialog
   is a sheet of the main window, opens with the vault's name and `.mosaic-backup.age`, and
   **Cancel** returns to the dialog with the passphrase still typed. VoiceOver announces
   "Choose where to save the backup." and then that the backup is being encrypted. Safari-style
   password autofill is not offered for either field.
10. Choose a file that already exists and confirm macOS's "Replace?" question: Mosaic then
    refuses with "already exists" and overwrites nothing (known rough edge: two questions).
11. In Terminal, run `mosaic backup create --encrypt <file>` on a large vault and press ⌃C
    while it works. It prints that it stopped and that its unencrypted working copy was removed,
    exits with status 130, and `ls -la "$TMPDIR" | grep mosaic-backup` shows nothing; no
    `.partial` file is left beside the destination. While it runs, the folder under `$TMPDIR`
    has mode `drwx------`.
12. `mosaic backup create --encrypt --passphrase-stdin <file>` typed straight into Terminal is
    refused before anything is read; with the passphrase piped in (`printf '%s\n' … |`) it
    works. Without the option the passphrase is asked for twice and is not shown.
13. Quit the app (⌘Q) while a backup of a large vault is running from Settings: nothing named
    `.mosaic-backup-*` is left in `$TMPDIR` or beside the destination.
14. Restore the encrypted backup with `mosaic backup restore` into an empty folder and open it.
    If the vault had a calendar account (see [Calendar accounts](#calendar-accounts-by-hand)), Settings › Calendar accounts in
    the restored vault lists it with **Sync from this copy**, and nothing is sent until you
    choose it.

Spell checker:

15. Settings › Editor & files › Language lists the Mac's spell-check languages, the preferred
    ones first. Choose one and misspell a word in that language and in English: only that
    language is checked, in the main window, a note window and quick capture alike. Choose
    **Automatic** and both are checked again.
16. Remove the chosen language's dictionary in System Settings › Keyboard › Text Input ›
    Spelling (or copy `settings.json` from a Mac that has a language this one lacks) and start
    the app: Settings › Editor & files says the Mac doesn't offer that language, the setting is
    back on Automatic, and spelling is checked in the language the Mac detects rather than in
    the last language set.

## Calendar accounts, by hand

What only a Mac's Keychain and browser can show. These need a calendar account that doesn't
matter: do steps 1 to 4 of [First run against a real account](CALENDAR_SYNC.md#first-run-against-a-real-account)
first (an iCloud or Fastmail test calendar with an app-specific password is enough; for Google
also the extra steps there; step 21 is for Outlook only).

17. **Keychain**: lock the login keychain (Keychain Access › File › Lock Keychain "login") and
    choose **Sync now**, then **Cancel** at the unlock prompt. The account must show **Last sync
    failed** with "The account's sign-in couldn't be read from or saved in the Keychain",
    **not** Needs your password; unlock and Sync now again after a minute: it syncs. Then
    delete the account's entry (`calsync-<id>` under `com.mosaic.calendar-subscription`) in
    Keychain Access and Sync now: it must show **Needs your password**. In Terminal,
    `security find-generic-password -s com.mosaic.calendar-subscription -a nothing-here -w;
    echo $?` must print 44 (the exit status Mosaic reads as "not there"; see
    [Secrets](CALENDAR_SYNC.md#secrets)).
18. **A note window beside the Calendar**: open a note in a window of its own, then in the main
    window open the Calendar, Sync now, and edit and delete a synced event. The note window
    keeps working (type, save, follow a link) and no message starting "not allowed:" appears in
    either window: calendar accounts are the main window's alone (`src-tauri/src/surface.rs`).
19. **Quitting during a sync**: choose Sync now on an account with many events and quit with ⌘Q
    at once, with a note window open that has unsaved text. The note is saved, the app quits
    without waiting for the sync, and at the next launch nothing is doubled on either side.
20. **A missing entry and a locked Keychain, left alone**: with the account showing **Needs
    your password** (its entry deleted, as in step 17), lock the login keychain and leave Mosaic
    open for 35 minutes. Such an account stays on the timer, so Mosaic runs `security` for it
    every 15 minutes. Note whether macOS asks to unlock the keychain each time (an unlock prompt
    every 15 minutes would need a change: it is not known whether a read of a missing entry in a
    locked keychain asks). Either way, **Recent sync activity** must show no new line for those
    passes and the account's text must not change.
21. **Outlook in the browser** (needs an Outlook test account and an app registration made as in
    [Connect a calendar › Outlook](CONNECT_A_CALENDAR.md#outlook-and-microsoft-365); do steps 1
    and 2 of [Outlook: first run additions](CALENDAR_SYNC.md#outlook-first-run-additions)
    first). Choose **Sign in with Microsoft**: the system browser opens Microsoft's page (not a
    window of Mosaic), and after you allow access the browser shows that you can return to
    Mosaic and the account is connected. Its calendars switched on show **Read-only in Mosaic**
    ticked, with the note. Start a sign-in again and press **Cancel sign-in** while the browser
    waits: Mosaic stops waiting and nothing is connected. In Keychain Access, the account's
    `calsync-<id>` entry exists, and there is **no** entry for the app registration. Remove the
    account: the notice about Microsoft's privacy page and My Apps is shown, and the
    `calsync-<id>` entry is gone.

## Local reference validation

On Apple Silicon macOS 26.5.2, the packaged first-launch and restart reports passed, including the real MCP/watcher conflict and PDF viewer. Signature fixtures and failed-launch rollback passed; the complete 551-test UI suite and strict Clippy with the smoke feature passed. Window captures were black on this host, so they are retained as diagnostics and are **not** claimed as visual verification. Run on an unlocked graphical host for useful screenshots.
