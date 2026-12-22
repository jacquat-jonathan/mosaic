//! Which window may call which command.
//!
//! The same page runs in every window of the app, so every window's web view can send any
//! command. What a window is for decides what it may ask of the host:
//!
//! - The **main window** may call everything.
//! - A **note window** (`note_windows.rs`) shows one file. It may read what the main window
//!   reads (links, embeds and queries in its note reach the whole vault), and it may write,
//!   move, delete or restore one file only: the note it shows, as the registry knows it
//!   ([`OWN_NOTE`]). It never switches vaults, changes the app's or the vault's settings,
//!   decides proposals, backs the vault up, or starts what belongs to the main window
//!   ([`MAIN_ONLY`]).
//! - **Quick capture** and any other window own no note: the same rules, with no file of their
//!   own.
//!
//! [`check`] is applied to every request before its command runs (the invoke handler in
//! `lib.rs`). Every command is in exactly one of the three tables, and a test fails for one
//! that isn't, so a new command can't be reachable from a note window by default without
//! someone having decided that it should be. A command no table names is refused outside the
//! main window.
//!
//! The mock backend follows the same tables (they are exported to `ui/src/ipc/bindings.ts`),
//! so a page of the UI that calls a command its window may not call fails in the UI's tests
//! too.

use crate::note_windows::{self, NoteWindows};
use crate::{AppState, CmdResult};
use mosaic_core::Error;
use serde_json::Value;
use tauri::ipc::{InvokeBody, InvokeMessage};
use tauri::{Manager, Runtime};

const MAIN: &str = "main";

/// Only the main window calls these: they change which vault is open, the app's or the vault's
/// settings, what agents may do, or they act on the whole vault from a panel only the main
/// window has (the tree, search, tags, the planner's own views, Workflows, the review of
/// proposals, Settings, calendar accounts).
pub(crate) const MAIN_ONLY: &[&str] = &[
    // Vaults: opening, creating, forgetting; the note windows of the vault being left.
    "open_vault",
    "create_vault",
    "forget_vault",
    "open_note_window",
    "close_note_windows",
    "report_open_notes",
    // The whole vault at once.
    "rebuild_index",
    "backup_choose_destination",
    "backup_create",
    "delete_paths",
    "fix_links",
    "link_mention",
    "rename_tag",
    "replace_in_files",
    "undo_change",
    "undo_operation",
    // What agents may do, and their proposals.
    "set_agent_rules",
    "accept_proposal",
    "reject_proposal",
    // Chat and workflows are started, stopped and configured in the main window.
    "chat_send",
    "chat_stop",
    "tessera_run",
    "tessera_run_on",
    "tessera_cancel_waiting",
    "tessera_stop",
    "tessera_set_max_run_minutes",
    "tessera_dismiss_notice",
    "tessera_test_event",
    "tessera_pause_all",
    "tessera_pause_agent",
    "tessera_set_max_chain_depth",
    // Settings of the vault and of the app.
    "set_vault_preferences",
    "set_template_config",
    "set_capture_shortcut",
    "set_spellcheck_language",
    // Every window reloads into the new language; only Settings (the main window) changes it.
    "set_interface_language",
    // The menu bar's texts are the app's, in its one interface language: the main window sends
    // them when it starts (a note window reloads into the same language and sends none).
    "set_menu_texts",
    "install_cli",
    "write_claude_desktop_config",
    "remove_claude_desktop_entry",
    "test_mcp_connection",
    "install_skill",
    "remove_skill",
    "check_updates",
    "start_update",
    "cancel_update",
    "finish_update",
    "dismiss_install_error",
    // The planner's own views: its backup, files written outside the vault, calendar sources,
    // the Board's limits.
    "planner_restore_backup",
    "planner_ical_import",
    "planner_ical_export_file",
    "planner_export_file",
    "planner_set_column_limit",
    "add_calendar_subscription",
    "update_calendar_subscription",
    "remove_calendar_subscription",
    "refresh_calendar_subscriptions",
    // Calendar accounts (two-way sync): every command, the reads too. Accounts, sign-ins,
    // passwords, passes, held deletions, conflicts and the log are Settings › Calendar
    // accounts' and the Calendar view's, which only the main window shows; putting an event
    // into a synced calendar uploads it to the account (`calendar_sync.rs`).
    "calendar_sync_overview",
    "calendar_sync_connect_caldav",
    "calendar_sync_update_password",
    "calendar_sync_save_google_client",
    "calendar_sync_forget_google_client",
    "calendar_sync_sign_in_google",
    "calendar_sync_save_microsoft_client",
    "calendar_sync_forget_microsoft_client",
    "calendar_sync_sign_in_microsoft",
    "calendar_sync_cancel_sign_in",
    "calendar_sync_reauthorize",
    "calendar_sync_preview",
    "calendar_sync_set_calendar",
    "calendar_sync_now",
    "calendar_sync_confirm_deletions",
    "calendar_sync_relist_calendar",
    "calendar_sync_set_account_enabled",
    "calendar_sync_remove_account",
    "calendar_sync_adopt_vault",
    "calendar_sync_conflicts",
    "calendar_sync_restore_conflict",
    "calendar_sync_dismiss_conflict",
    "calendar_sync_log",
    "calendar_sync_event_infos",
    "calendar_sync_create_event",
    "calendar_sync_move_event",
];

/// Commands that write, move, delete or restore the file an argument names: from a note window,
/// only for the note that window shows. Each with where the request names the file: a key of
/// the arguments, or `key[].field` for a list of items.
pub(crate) const OWN_NOTE: &[(&str, &str)] = &[
    ("write_file", "path"),
    ("delete_path", "path"),
    ("rename_path", "from"),
    ("restore_version", "path"),
    // Saving a workflow's own file approves what was saved (`ui/src/state/workspace.ts`).
    ("tessera_approve", "items[].path"),
];

/// Commands any window may call: reads, and the writes a note, a canvas or quick capture makes
/// beyond its own file (a new note from a selection or a template, a pasted image, a task
/// ticked in a query, a planner task on a canvas, a line appended to the inbox, a bookmark),
/// and each window's own plumbing (its menu, its close, its place among the windows).
pub(crate) const ANY: &[&str] = &[
    // Reads.
    "index_health",
    "query_notes",
    "daily_note",
    "days",
    "planner_summary",
    "planner_board_columns",
    "planner_activity",
    "planner_epics",
    "planner_tasks",
    "planner_todos",
    "planner_todo_sections",
    "planner_work_sessions",
    "planner_task_spans",
    "planner_calendar_range",
    "planner_events",
    "planner_ical_preview",
    "planner_ical_export",
    "planner_export",
    "calendar_subscriptions",
    "calendar_overlay_range",
    "agents",
    "chat_check",
    "tessera_status",
    "tessera_transcript",
    "tessera_pending_approvals",
    "proposals",
    "proposal_content",
    "proposal_base",
    "recent_vaults",
    "get_bookmarks",
    "current_vault",
    "last_vault",
    "list_dir",
    "read_file",
    "read_hidden_file",
    "template_config",
    "vault_preferences",
    "list_templates",
    "render_template",
    "template_starters",
    "file_history",
    "unlinked_mentions",
    "similar_notes",
    "get_agent_rules",
    "version_content",
    "ai_activity",
    "absolute_path",
    "asset_path",
    "unfinished_renames",
    "html_preview_document",
    "search",
    "backlinks",
    "link_graph",
    "tags",
    "preview_tag_rename",
    "preview_replace",
    "aliases",
    "outline",
    "cli_info",
    "ai_setup_status",
    "skill_status",
    "update_status",
    "spellcheck_languages",
    // New files and folders, and lines added to notes: a note made from a selection or a
    // template, a pasted or dropped file, PDF highlights, quick capture, the daily note.
    "create_file",
    "create_note",
    "make_dir",
    "import_file",
    "append_file",
    "carry_over",
    // A task ticked where it is listed (a query in a note, the calendar).
    "set_task",
    "set_task_workflow",
    // Planner items: a canvas shows and edits task cards, quick capture adds a task.
    "planner_create_epic",
    "planner_update_epic",
    "planner_archive_epic",
    "planner_restore_epic",
    "planner_trash_epic",
    "planner_create_task",
    "planner_update_task",
    "planner_move_task",
    "planner_complete_task",
    "planner_add_task_dependency",
    "planner_remove_task_dependency",
    "planner_reopen_task",
    "planner_archive_task",
    "planner_restore_task",
    "planner_trash_task",
    "planner_set_task_reminder",
    "planner_create_todo",
    "planner_update_todo",
    "planner_set_todo_reminder",
    "planner_move_todo",
    "planner_delete_todo",
    "planner_clear_completed_todos",
    "planner_create_todo_section",
    "planner_update_todo_section",
    "planner_move_todo_section",
    "planner_delete_todo_section",
    "planner_create_work_session",
    "planner_update_work_session",
    "planner_cancel_work_session",
    "planner_create_event",
    "planner_update_event",
    "planner_archive_event",
    "planner_restore_event",
    "planner_trash_event",
    "planner_cancel_event_occurrence",
    "planner_replace_event_occurrence",
    // Bookmarks follow a note that is bookmarked or moved from its own window.
    "set_bookmarks",
    "toggle_bookmarks",
    // Takes no argument: the host mirrors the open vault's workflows after one was saved.
    "mirror_agents",
    // The file the window shows, handed to the system: copied, printed, opened, revealed,
    // dragged out.
    "copy_path",
    "print_window",
    "open_in_default_app",
    "reveal_in_finder",
    "drag_out_attach",
    "drag_out_detach",
    "drag_out_end",
    // The window's own plumbing. `run_in_main_window` and `close_note_window` are a note
    // window's alone, and check that themselves.
    "sync_menu",
    "hold_quit",
    "finish_quit",
    "show_capture",
    "hide_capture",
    "note_window_path",
    "show_note",
    "run_in_main_window",
    "close_note_window",
    "raise_window",
];

/// [`OWN_NOTE`] as the bindings export it: each command with where it names its file.
pub(crate) fn own_note_commands() -> std::collections::BTreeMap<&'static str, &'static str> {
    OWN_NOTE.iter().copied().collect()
}

/// The files a request names at `place` (see [`OWN_NOTE`]). None: it names none there, or not
/// as text.
fn named<'a>(arguments: &'a Value, place: &str) -> Option<Vec<&'a str>> {
    match place.split_once("[].") {
        None => Some(vec![arguments.get(place)?.as_str()?]),
        Some((list, field)) => arguments
            .get(list)?
            .as_array()?
            .iter()
            .map(|item| item.get(field)?.as_str())
            .collect(),
    }
}

/// Whether the window `label` may call `command` with these arguments. `owned` gives the note
/// the window shows, and `spelled` a path as the vault lists it (both asked only for a note
/// window's [`OWN_NOTE`] request).
fn decide(
    label: &str,
    command: &str,
    arguments: Option<&Value>,
    owned: impl FnOnce() -> Option<String>,
    spelled: impl Fn(&str) -> Option<String>,
) -> CmdResult<()> {
    if label == MAIN {
        return Ok(());
    }
    if ANY.contains(&command) {
        return Ok(());
    }
    if MAIN_ONLY.contains(&command) {
        return Err(Error::Denied(format!(
            "{command} belongs to the main window"
        )));
    }
    let Some((_, place)) = OWN_NOTE.iter().find(|(name, _)| *name == command) else {
        // Nobody decided that this window may call it.
        return Err(Error::Denied(format!(
            "{command} is not a command this window may call"
        )));
    };
    let refused = || {
        Error::Denied(format!(
            "{command}: a note window changes only the note it shows"
        ))
    };
    if !note_windows::is_label(label) {
        return Err(refused());
    }
    let own = owned().ok_or_else(refused)?;
    let files = arguments
        .and_then(|arguments| named(arguments, place))
        .ok_or_else(refused)?;
    if files
        .iter()
        .all(|file| spelled(file).as_deref() == Some(own.as_str()))
    {
        Ok(())
    } else {
        Err(refused())
    }
}

/// Whether the window that sent `message` may call its command (see the module's rules).
pub(crate) fn check<R: Runtime>(message: &InvokeMessage<R>) -> CmdResult<()> {
    let webview = message.webview_ref();
    let label = webview.label();
    // The main window's every request passes without a lookup.
    if label == MAIN {
        return Ok(());
    }
    let arguments = match message.payload() {
        InvokeBody::Json(arguments) => Some(arguments),
        InvokeBody::Raw(_) => None,
    };
    decide(
        label,
        message.command(),
        arguments,
        || webview.try_state::<NoteWindows>()?.owned_by(label),
        |path| {
            let ws = webview.try_state::<AppState>()?.get().ok()?;
            ws.vault.spelled(path).ok()
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosaic_core::{Vault, Workspace, index::Index};
    use serde_json::json;
    use std::collections::BTreeSet;
    use std::sync::Arc;
    use tauri::ipc::CallbackFn;
    use tauri::test::{
        INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets,
    };
    use tauri::webview::InvokeRequest;

    /// Every command the web view can send: the typed ones, read from the generated bindings,
    /// and `import_file`, which is routed by hand.
    fn every_command() -> BTreeSet<String> {
        let bindings = std::fs::read_to_string(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../ui/src/ipc/bindings.ts"),
        )
        .unwrap();
        let mut commands = BTreeSet::from(["import_file".to_string()]);
        // Each binding is `name: (…) => __TAURI_INVOKE<…>("command", { … })`, on one line or
        // several: the command is the first string after the call opens.
        for call in bindings.split("__TAURI_INVOKE").skip(1) {
            let Some(open) = call.find("(\"") else {
                continue;
            };
            // Only the call itself: `<Type>("name"`. The import of the function has no call.
            if !call[..open].trim_start().starts_with('<') && open != 0 {
                continue;
            }
            let name = &call[open + 2..];
            let name = &name[..name.find('"').unwrap()];
            assert!(
                name.chars()
                    .all(|c| c.is_ascii_lowercase() || c == '_' || c.is_ascii_digit()),
                "not a command name: {name}"
            );
            commands.insert(name.to_string());
        }
        commands
    }

    #[test]
    fn every_command_is_classified_exactly_once() {
        let commands = every_command();
        assert!(commands.len() > 180, "the bindings list every command");
        let own: Vec<&str> = OWN_NOTE.iter().map(|(name, _)| *name).collect();
        let mut classified: Vec<&str> = Vec::new();
        classified.extend(MAIN_ONLY);
        classified.extend(ANY);
        classified.extend(&own);
        let unique: BTreeSet<&str> = classified.iter().copied().collect();
        let twice: Vec<&&str> = classified
            .iter()
            .filter(|name| classified.iter().filter(|other| other == name).count() > 1)
            .collect();
        assert!(twice.is_empty(), "classified more than once: {twice:?}");
        let unclassified: Vec<&String> = commands
            .iter()
            .filter(|name| !unique.contains(name.as_str()))
            .collect();
        assert!(
            unclassified.is_empty(),
            "decide which window may call these, in src-tauri/src/surface.rs: {unclassified:?}"
        );
        let stale: Vec<&&str> = unique
            .iter()
            .filter(|name| !commands.contains(**name))
            .collect();
        assert!(stale.is_empty(), "no such command any more: {stale:?}");
    }

    #[test]
    fn the_commands_the_decision_named_belong_to_the_main_window() {
        for command in [
            "backup_choose_destination",
            "backup_create",
            "report_open_notes",
            "close_note_windows",
            "open_note_window",
            "open_vault",
            "create_vault",
            "forget_vault",
            "set_agent_rules",
            "set_vault_preferences",
            "set_template_config",
            "set_capture_shortcut",
            "set_spellcheck_language",
            "set_interface_language",
            "set_menu_texts",
            "accept_proposal",
            "reject_proposal",
            "undo_operation",
            "delete_paths",
            "replace_in_files",
            "rename_tag",
            "rebuild_index",
        ] {
            assert!(MAIN_ONLY.contains(&command), "{command}");
        }
        // Every command of calendar sync, as the host registers them: none is a note window's.
        let sync: Vec<String> = every_command()
            .into_iter()
            .filter(|name| name.starts_with("calendar_sync_"))
            .collect();
        assert_eq!(sync.len(), 26, "{sync:?}");
        for command in &sync {
            assert!(MAIN_ONLY.contains(&command.as_str()), "{command}");
        }
        // And everything that writes or deletes a file an argument names is the note's own.
        for command in [
            "write_file",
            "delete_path",
            "rename_path",
            "restore_version",
        ] {
            assert!(
                OWN_NOTE.iter().any(|(name, _)| *name == command),
                "{command}"
            );
        }
    }

    fn decided(label: &str, command: &str, arguments: Value) -> Result<(), String> {
        decide(
            label,
            command,
            Some(&arguments),
            || (label == "note-1").then(|| "Notes/Plan.md".to_string()),
            // A volume that ignores case, and a path with a detour.
            |path| match path {
                "notes/plan.md" | "Notes//Plan.md" | "Notes/Plan.md" => {
                    Some("Notes/Plan.md".into())
                }
                "../outside.md" => None,
                other => Some(other.to_string()),
            },
        )
        .map_err(|e| {
            assert_eq!(e.code(), "denied");
            e.to_string()
        })
    }

    #[test]
    fn the_main_window_may_call_everything() {
        for command in every_command() {
            assert_eq!(decided(MAIN, &command, json!({})), Ok(()), "{command}");
        }
        // Even what no table names: the command list itself refuses what doesn't exist.
        assert_eq!(decided(MAIN, "no_such_command", json!({})), Ok(()));
    }

    #[test]
    fn no_other_window_calls_what_belongs_to_the_main_window() {
        for label in ["note-1", "note-2", "capture", "some-window"] {
            for command in MAIN_ONLY {
                let refused =
                    decided(label, command, json!({ "path": "Notes/Plan.md" })).unwrap_err();
                assert_eq!(
                    refused,
                    format!("not allowed: {command} belongs to the main window"),
                    "{label}"
                );
            }
            for command in ANY {
                assert_eq!(
                    decided(label, command, json!({})),
                    Ok(()),
                    "{label} {command}"
                );
            }
            // A command nobody classified is not this window's.
            assert!(
                decided(label, "brand_new_command", json!({}))
                    .unwrap_err()
                    .contains("not a command this window may call")
            );
        }
    }

    #[test]
    fn a_note_window_changes_only_the_note_it_shows() {
        let own = json!({ "path": "Notes/Plan.md", "content": "x", "generation": "1" });
        let other = json!({ "path": "Home.md", "content": "x", "generation": "1" });
        for command in ["write_file", "delete_path", "restore_version"] {
            assert_eq!(decided("note-1", command, own.clone()), Ok(()), "{command}");
            // However the path is spelled, it is the file that counts.
            for spelling in ["notes/plan.md", "Notes//Plan.md"] {
                assert_eq!(
                    decided("note-1", command, json!({ "path": spelling })),
                    Ok(()),
                    "{command}"
                );
            }
            let refused = decided("note-1", command, other.clone()).unwrap_err();
            assert_eq!(
                refused,
                format!("not allowed: {command}: a note window changes only the note it shows")
            );
            // No path, a path that isn't text, a path outside the vault: refused, not guessed.
            for arguments in [
                json!({}),
                json!({ "path": 7 }),
                json!({ "path": ["Notes/Plan.md"] }),
                json!({ "path": "../outside.md" }),
                json!({ "from": "Notes/Plan.md" }),
            ] {
                assert!(decided("note-1", command, arguments).is_err(), "{command}");
            }
            // A note window that shows another note, a window the registry doesn't know, and
            // quick capture, which shows none.
            for label in ["note-2", "note-9", "capture"] {
                assert!(
                    decided(label, command, own.clone()).is_err(),
                    "{label} {command}"
                );
            }
        }
        // A move is the note's own when it moves that note, wherever to.
        assert_eq!(
            decided(
                "note-1",
                "rename_path",
                json!({ "from": "Notes/Plan.md", "to": "Archive/Plan.md" })
            ),
            Ok(())
        );
        assert!(
            decided(
                "note-1",
                "rename_path",
                json!({ "from": "Home.md", "to": "Notes/Plan.md" })
            )
            .is_err()
        );
        assert!(
            decided(
                "note-1",
                "rename_path",
                json!({ "from": "Notes", "to": "Archive" })
            )
            .is_err()
        );
        // Saving a workflow's own file approves that file, and no other with it.
        let approve = |paths: &[&str]| {
            let items: Vec<Value> = paths
                .iter()
                .map(|path| json!({ "path": path, "hash": "h" }))
                .collect();
            decided(
                "note-1",
                "tessera_approve",
                json!({ "items": items, "generation": "1" }),
            )
        };
        assert_eq!(approve(&["Notes/Plan.md"]), Ok(()));
        assert!(approve(&["Notes/Plan.md", "Home.md"]).is_err());
        assert!(approve(&["Home.md"]).is_err());
        assert!(
            decided(
                "note-1",
                "tessera_approve",
                json!({ "items": "Notes/Plan.md" })
            )
            .is_err()
        );
        assert!(
            decided(
                "note-1",
                "tessera_approve",
                json!({ "items": [{ "hash": "h" }] })
            )
            .is_err()
        );
        assert!(decided("capture", "tessera_approve", json!({ "items": [] })).is_err());
    }

    /// The gate where it stands in the app: in front of the commands, on real requests from
    /// real (mock) windows, with the registry and the vault it asks.
    struct Host {
        _vault: tempfile::TempDir,
        app: tauri::App<MockRuntime>,
    }

    impl Host {
        fn new() -> Self {
            let vault = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(vault.path().join("Notes")).unwrap();
            std::fs::write(vault.path().join("Notes/Plan.md"), "plan").unwrap();
            std::fs::write(vault.path().join("Home.md"), "home").unwrap();
            let ws = Workspace::new(
                Vault::open(vault.path()).unwrap(),
                Index::in_memory().unwrap(),
            );
            let root = ws.vault.root().display().to_string();
            let state = AppState::default();
            state.install(Arc::new(ws));
            let windows = NoteWindows::default();
            windows.open_for_test(&root, "Notes/Plan.md");
            let app = mock_builder()
                .manage(state)
                .manage(windows)
                .invoke_handler(|invoke| {
                    match check(&invoke.message) {
                        // The command itself would run here.
                        Ok(()) => invoke.resolver.resolve("ran"),
                        Err(refused) => invoke.resolver.reject(refused),
                    }
                    true
                })
                .build(mock_context(noop_assets()))
                .unwrap();
            for label in [MAIN, "note-1", "note-2", "capture"] {
                tauri::WebviewWindowBuilder::new(&app, label, Default::default())
                    .build()
                    .unwrap();
            }
            Self { _vault: vault, app }
        }

        /// What the window `label` gets when it sends `command`: "ran", or the refusal's code.
        fn send(&self, label: &str, command: &str, body: InvokeBody) -> Result<String, String> {
            let window = self.app.get_webview_window(label).unwrap();
            let request = InvokeRequest {
                cmd: command.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body,
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            };
            get_ipc_response(&window, request)
                .map(|ran| ran.deserialize::<String>().unwrap())
                .map_err(|refused| match refused["code"].as_str() {
                    Some(code) => code.to_string(),
                    None => refused.to_string(),
                })
        }

        fn json(&self, label: &str, command: &str, arguments: Value) -> Result<String, String> {
            self.send(label, command, InvokeBody::Json(arguments))
        }
    }

    #[test]
    fn requests_are_checked_against_the_window_that_sent_them() {
        let host = Host::new();
        let ran = Ok("ran".to_string());
        let denied = Err("denied".to_string());
        let backup = json!({ "token": "t", "includePrivateState": true, "passphrase": null });
        assert_eq!(host.json(MAIN, "backup_create", backup.clone()), ran);
        for label in ["note-1", "note-2", "capture"] {
            assert_eq!(
                host.json(label, "backup_create", backup.clone()),
                denied,
                "{label}"
            );
            assert_eq!(
                host.json(label, "open_vault", json!({ "path": "/elsewhere" })),
                denied
            );
            assert_eq!(
                host.json(label, "close_note_windows", json!({ "start": true })),
                denied
            );
            assert_eq!(
                host.json(label, "report_open_notes", json!({ "open": [] })),
                denied
            );
            assert_eq!(
                host.json(label, "accept_proposal", json!({ "id": 1 })),
                denied
            );
            assert_eq!(
                host.json(label, "read_file", json!({ "path": "Home.md" })),
                ran
            );
        }
        // The note window that shows Notes/Plan.md writes, moves, restores and deletes that
        // file, found on this disk under whatever spelling the vault lists it.
        let own = json!({ "path": "Notes//Plan.md", "content": "mine", "expectedHash": null, "generation": "1" });
        let other = json!({ "path": "Home.md", "content": "mine", "expectedHash": null, "generation": "1" });
        assert_eq!(host.json("note-1", "write_file", own.clone()), ran);
        assert_eq!(host.json("note-1", "write_file", other.clone()), denied);
        assert_eq!(host.json("note-1", "delete_path", other.clone()), denied);
        assert_eq!(host.json("note-1", "delete_path", own.clone()), ran);
        assert_eq!(
            host.json(
                "note-1",
                "rename_path",
                json!({ "from": "Home.md", "to": "Mine.md" })
            ),
            denied
        );
        assert_eq!(
            host.json(
                "note-1",
                "rename_path",
                json!({ "from": "Notes/Plan.md", "to": "Mine.md" })
            ),
            ran
        );
        assert_eq!(
            host.json("note-1", "write_file", json!({ "path": "../outside.md" })),
            denied
        );
        // A window that shows no note (its file left the registry, or it never had one) and
        // quick capture change no file by name; the main window changes any.
        assert_eq!(host.json("note-2", "write_file", own.clone()), denied);
        assert_eq!(host.json("capture", "write_file", own.clone()), denied);
        assert_eq!(host.json(MAIN, "write_file", other), ran);
        assert_eq!(host.json(MAIN, "delete_path", own), ran);
        // A file dropped on a note is imported under a new name: any window, raw bytes.
        assert_eq!(
            host.send("note-1", "import_file", InvokeBody::Raw(vec![1, 2, 3])),
            ran
        );
        // What takes its file from raw bytes can't name the window's own note: refused.
        assert_eq!(
            host.send("note-1", "write_file", InvokeBody::Raw(vec![1])),
            denied
        );
        assert_eq!(host.json("note-1", "no_such_command", json!({})), denied);
    }

    #[test]
    fn only_the_main_window_reaches_calendar_accounts() {
        let host = Host::new();
        let ran = Ok("ran".to_string());
        let denied = Err("denied".to_string());
        // Setting an account up, signing in, a pass, held deletions, moving an event into a
        // synced calendar, and the reads that only the accounts' settings and the Calendar show.
        let requests = [
            (
                "calendar_sync_connect_caldav",
                json!({ "input": { "server_url": "https://example.invalid", "username": "u", "password": "p", "name": "n" }, "generation": "1" }),
            ),
            (
                "calendar_sync_update_password",
                json!({ "accountId": "a", "password": "p", "generation": "1" }),
            ),
            ("calendar_sync_sign_in_google", json!({ "generation": "1" })),
            (
                "calendar_sync_save_microsoft_client",
                json!({ "clientId": "c", "tenant": "common" }),
            ),
            ("calendar_sync_forget_microsoft_client", json!({})),
            (
                "calendar_sync_sign_in_microsoft",
                json!({ "name": "n", "timezone": "UTC", "generation": "1" }),
            ),
            (
                "calendar_sync_reauthorize",
                json!({ "accountId": "a", "generation": "1" }),
            ),
            (
                "calendar_sync_remove_account",
                json!({ "accountId": "a", "deleteEvents": false, "generation": "1" }),
            ),
            (
                "calendar_sync_confirm_deletions",
                json!({ "accountId": "a", "calendarId": "c", "at": "x", "generation": "1" }),
            ),
            (
                "calendar_sync_relist_calendar",
                json!({ "accountId": "a", "calendarId": "c", "generation": "1" }),
            ),
            (
                "calendar_sync_now",
                json!({ "accountId": null, "generation": "1" }),
            ),
            (
                "calendar_sync_move_event",
                json!({ "eventId": "e", "calendarId": "c", "generation": "1" }),
            ),
            (
                "calendar_sync_create_event",
                json!({ "input": {}, "calendarId": "c", "generation": "1" }),
            ),
            ("calendar_sync_adopt_vault", json!({ "generation": "1" })),
            ("calendar_sync_overview", json!({ "generation": "1" })),
            ("calendar_sync_event_infos", json!({ "generation": "1" })),
            (
                "calendar_sync_log",
                json!({ "beforeId": null, "limit": 50, "generation": "1" }),
            ),
            (
                "calendar_sync_conflicts",
                json!({ "includeResolved": false, "generation": "1" }),
            ),
        ];
        for (command, arguments) in requests {
            assert_eq!(
                host.json(MAIN, command, arguments.clone()),
                ran,
                "{command}"
            );
            for label in ["note-1", "note-2", "capture"] {
                assert_eq!(
                    host.json(label, command, arguments.clone()),
                    denied,
                    "{label} {command}"
                );
            }
        }
        // A note window still reads the planner's events: the Calendar's sync state is all
        // it is refused.
        assert_eq!(
            host.json("note-1", "planner_events", json!({ "generation": "1" })),
            ran
        );
        // And it changes events through the planner's own commands, the ones the main window
        // uses: a change there is queued for sync by the same write and refused for a
        // read-only event by the same check, wherever it was made.
        let event = json!({ "id": "e", "revision": 1, "input": {}, "generation": "1" });
        for command in [
            "planner_create_event",
            "planner_update_event",
            "planner_trash_event",
            "planner_cancel_event_occurrence",
            "planner_replace_event_occurrence",
        ] {
            for label in [MAIN, "note-1", "capture"] {
                assert_eq!(
                    host.json(label, command, event.clone()),
                    ran,
                    "{label} {command}"
                );
            }
        }
    }
}
