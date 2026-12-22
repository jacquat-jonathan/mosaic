//! Runs fixtures/contract.json against the real core. ui/src/ipc/contract.test.ts runs the same
//! scenarios against the browser mock, so the two can't quietly drift apart.

use mosaic_core::history::Source;
use mosaic_core::index::Index;
use mosaic_core::settings::{Access, AgentRule};
use mosaic_core::vault_state::VaultState;
use mosaic_core::{Error, Vault, Workspace};
use serde_json::{Value, json};

/// Calls a command the way the app's Tauri command of that name does.
/// Whether an occurrence command covers that occurrence and every later one.
fn following(args: &Value) -> bool {
    args["scope"] == "following"
}

fn call(ws: &Workspace, cmd: &str, a: &Value) -> Result<Value, Error> {
    let s = |k: &str| a[k].as_str().map(str::to_string);
    let path = || s("path").unwrap_or_default();
    let out = match cmd {
        "planner_create_task" => json!(
            ws.planner
                .create_task(serde_json::from_value(a["input"].clone()).unwrap())?
        ),
        "planner_update_task" => json!(ws.planner.update_task(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_tasks" => json!(ws.planner.tasks(
            a["includeArchived"].as_bool().unwrap_or(false),
            a["includeTrashed"].as_bool().unwrap_or(false)
        )?),
        "planner_complete_task" => json!(ws.planner.complete_task(
            &s("id").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            a["allowIncompleteSubtasks"].as_bool().unwrap_or(false),
            serde_json::from_value(a["futureSessions"].clone()).unwrap()
        )?),
        "planner_add_task_dependency" => json!(
            ws.planner
                .add_task_dependency(&s("taskId").unwrap(), &s("blockedBy").unwrap())?
        ),
        "planner_remove_task_dependency" => json!(
            ws.planner
                .remove_task_dependency(&s("taskId").unwrap(), &s("blockedBy").unwrap())?
        ),
        "planner_reopen_task" => json!(
            ws.planner
                .reopen_task(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_archive_task" => json!(
            ws.planner
                .archive_task(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_trash_task" => json!(
            ws.planner
                .trash_task(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_restore_task" => json!(
            ws.planner
                .restore_task(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_board_columns" => json!(ws.planner.board_columns()?),
        "planner_set_column_limit" => json!(ws.planner.set_column_limit(
            serde_json::from_value(a["status"].clone()).unwrap(),
            serde_json::from_value(a["limit"].clone()).unwrap()
        )?),
        "planner_epics" => json!(ws.planner.epics(
            a["includeArchived"].as_bool().unwrap_or(false),
            a["includeTrashed"].as_bool().unwrap_or(false)
        )?),
        "planner_create_epic" => json!(
            ws.planner
                .create_epic(serde_json::from_value(a["input"].clone()).unwrap())?
        ),
        "planner_update_epic" => json!(ws.planner.update_epic(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_archive_epic" => json!(
            ws.planner
                .archive_epic(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_restore_epic" => json!(
            ws.planner
                .restore_epic(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_trash_epic" => json!(
            ws.planner
                .trash_epic(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_todos" => json!(ws.planner.todos()?),
        "planner_create_todo" => json!(
            ws.planner
                .create_todo(serde_json::from_value(a["input"].clone()).unwrap())?
        ),
        "planner_update_todo" => json!(ws.planner.update_todo(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_move_todo" => json!(ws.planner.move_todo_to(
            &s("id").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            s("sectionId").as_deref(),
            s("beforeId").as_deref()
        )?),
        "planner_delete_todo" => {
            ws.planner
                .delete_todo(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?;
            Value::Null
        }
        "planner_clear_completed_todos" => json!(ws.planner.clear_completed_todos()? as u32),
        "planner_todo_sections" => json!(ws.planner.todo_sections()?),
        "planner_create_todo_section" => {
            json!(ws.planner.create_todo_section(&s("title").unwrap())?)
        }
        "planner_update_todo_section" => json!(ws.planner.update_todo_section(
            &s("id").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            &s("title").unwrap()
        )?),
        "planner_move_todo_section" => json!(ws.planner.move_todo_section(
            &s("id").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            s("beforeId").as_deref()
        )?),
        "planner_delete_todo_section" => {
            ws.planner
                .delete_todo_section(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?;
            Value::Null
        }
        "planner_move_task" => json!(ws.planner.move_task(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_work_sessions" => json!(ws.planner.work_sessions(
            s("taskId").as_deref(),
            a["includeCancelled"].as_bool().unwrap_or(false)
        )?),
        "planner_cancel_work_session" => json!(
            ws.planner
                .cancel_work_session(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_events" => json!(ws.planner.events(
            a["includeArchived"].as_bool().unwrap_or(false),
            a["includeTrashed"].as_bool().unwrap_or(false)
        )?),
        "planner_archive_event" => json!(
            ws.planner
                .archive_event(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_restore_event" => json!(
            ws.planner
                .restore_event(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        "planner_trash_event" => json!(
            ws.planner
                .trash_event(&s("id").unwrap(), a["expectedRevision"].as_i64().unwrap())?
        ),
        // As the app's commands: `scope` is "following" for that occurrence and every later one.
        "planner_cancel_event_occurrence" if following(a) => {
            json!(ws.planner.cancel_event_following(
                &s("seriesId").unwrap(),
                a["expectedRevision"].as_i64().unwrap(),
                &s("occurrenceKey").unwrap()
            )?)
        }
        "planner_cancel_event_occurrence" => json!(ws.planner.cancel_event_occurrence(
            &s("seriesId").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            &s("occurrenceKey").unwrap()
        )?),
        "planner_replace_event_occurrence" if following(a) => {
            json!(ws.planner.replace_event_following(
                &s("seriesId").unwrap(),
                a["expectedRevision"].as_i64().unwrap(),
                &s("occurrenceKey").unwrap(),
                serde_json::from_value(a["input"].clone()).unwrap()
            )?)
        }
        "planner_replace_event_occurrence" => json!(ws.planner.replace_event_occurrence(
            &s("seriesId").unwrap(),
            a["expectedRevision"].as_i64().unwrap(),
            &s("occurrenceKey").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "append_file" => json!(ws.files.append(&path(), &s("content").unwrap())?),
        "make_dir" => {
            ws.files.mkdir(&path())?;
            Value::Null
        }
        "copy_path" => json!(ws.files.copy(&s("from").unwrap(), &s("to").unwrap())?),
        "delete_path" => json!(ws.files.trash(&[path()])?),
        "delete_paths" => json!(
            ws.files
                .trash(&serde_json::from_value::<Vec<String>>(a["paths"].clone()).unwrap())?
        ),
        // As the app's commands: hidden entries only while "Show hidden files" is on.
        "list_dir" => {
            let (dir, recursive) = (s("dir").unwrap(), a["recursive"].as_bool().unwrap());
            if a["includeHidden"].as_bool().unwrap() && ws.vault_preferences()?.show_hidden_files {
                json!(ws.files.list_with_hidden(&dir, recursive)?)
            } else {
                json!(ws.files.list(&dir, recursive)?)
            }
        }
        "read_hidden_file" => {
            if !ws.vault_preferences()?.show_hidden_files {
                return Err(Error::Denied("show hidden files is off".into()));
            }
            json!(ws.files.read_hidden(&path())?)
        }
        // Kept in the settings folder the test gives the child process (see the test below).
        "vault_preferences" => json!(ws.vault_preferences()?),
        "set_vault_preferences" => {
            ws.set_vault_preferences(a["patch"].clone())?;
            Value::Null
        }
        "template_config" => json!(ws.template_config()?),
        "set_template_config" => {
            ws.set_template_config(serde_json::from_value(a["config"].clone()).unwrap())?;
            Value::Null
        }
        "list_templates" => json!(ws.list_templates(s("path").as_deref())?),
        "template_starters" => json!(mosaic_core::templates::STARTERS.to_vec()),
        "get_agent_rules" => json!(VaultState::open(ws.vault.root())?.rules()?),
        "set_agent_rules" => {
            VaultState::open(ws.vault.root())?
                .set_rules(serde_json::from_value(a["rules"].clone()).unwrap())?;
            ws.remember_rule_folders();
            Value::Null
        }
        "get_bookmarks" => json!(VaultState::open(ws.vault.root())?.bookmarks()?),
        "set_bookmarks" => {
            let paths: Vec<String> = serde_json::from_value(a["paths"].clone()).unwrap();
            VaultState::open(ws.vault.root())?.update_bookmarks(|list| {
                *list = paths;
                true
            })?;
            Value::Null
        }
        "toggle_bookmarks" => json!(ws.files.toggle_bookmarks(
            &serde_json::from_value::<Vec<String>>(a["paths"].clone()).unwrap()
        )?),
        "set_task" => json!(ws.files.set_task(
            &path(),
            a["line"].as_u64().unwrap() as usize,
            &s("text").unwrap(),
            a["done"].as_bool().unwrap()
        )?),
        "set_task_workflow" => json!(ws.files.set_task_workflow(
            &path(),
            a["line"].as_u64().unwrap() as usize,
            &s("text").unwrap(),
            &s("expectedState").unwrap(),
            &s("next").unwrap()
        )?),
        "version_content" => json!(ws.files.version_content(a["id"].as_i64().unwrap())?),
        "restore_version" => json!(ws.files.restore(
            &path(),
            a["id"].as_i64().unwrap(),
            s("expectedHash").as_deref()
        )?),
        "proposals" => json!(
            ws.review()
                .list(a["includeDecided"].as_bool().unwrap_or(false), 200)?
        ),
        "proposal_content" => json!(ws.review().content(a["id"].as_i64().unwrap())?),
        "proposal_base" => json!(ws.review().base(a["id"].as_i64().unwrap())?),
        // The index the runner built with `app.sync`, kept current by each write.
        "backlinks" => json!(ws.links.backlinks(&path())?),
        "link_graph" => json!(ws.links.graph()?),
        "tags" => json!(ws.tags()?),
        "aliases" => json!(ws.aliases()?),
        "search" => json!(ws.search_page(
            &s("query").unwrap(),
            a["offset"].as_u64().map_or(0, |n| n as usize),
            a["limit"].as_u64().map_or(50, |n| n as usize)
        )?),
        "render_template" => {
            json!(ws.render_template(&serde_json::from_value(a["request"].clone()).unwrap())?)
        }
        "create_note" => {
            json!(ws.create_note(&serde_json::from_value(a["request"].clone()).unwrap())?)
        }
        "planner_create_event" => json!(
            ws.planner
                .create_event(serde_json::from_value(a["input"].clone()).unwrap())?
        ),
        "planner_update_event" => json!(ws.planner.update_event(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_create_work_session" => json!(
            ws.planner
                .create_work_session(serde_json::from_value(a["input"].clone()).unwrap())?
        ),
        "planner_update_work_session" => json!(ws.planner.update_work_session(
            &s("id").unwrap(),
            serde_json::from_value(a["input"].clone()).unwrap()
        )?),
        "planner_task_spans" => json!(ws.planner.task_spans()?),
        "planner_calendar_range" => json!(
            ws.planner
                .calendar_range(&s("from").unwrap(), &s("to").unwrap())?
        ),
        "daily_note" => json!(ws.daily_note(&s("day").unwrap())?),
        "days" => json!(ws.days(&s("from").unwrap(), &s("to").unwrap(), &s("today").unwrap())?),
        "carry_over" => json!(ws.carry_over(
            &s("day").unwrap(),
            s("path").as_deref(),
            s("newNote").as_deref()
        )?),
        "file_history" => json!(ws.files.history(&path(), 50)?),
        "undo_change" => json!(ws.files.undo(a["id"].as_i64().unwrap())?),
        "undo_operation" => json!(ws.files.undo_operation(a["id"].as_i64().unwrap())?),
        "preview_tag_rename" => json!(
            ws.files
                .preview_tag_rename(&s("from").unwrap(), &s("to").unwrap())?
        ),
        "rename_tag" => json!(
            ws.files.rename_tag(
                &s("from").unwrap(),
                &s("to").unwrap(),
                Some(
                    &serde_json::from_value::<Vec<mosaic_core::api::TagFile>>(a["files"].clone())
                        .unwrap()
                )
            )?
        ),
        "preview_replace" => json!(ws.files.preview_replace(
            &serde_json::from_value(a["query"].clone()).unwrap(),
            a["after"].as_str(),
            a["found"].as_u64().unwrap_or(0) as usize,
        )?),
        "replace_in_files" => json!(
            ws.files.replace_in_files(
                &serde_json::from_value(a["query"].clone()).unwrap(),
                &serde_json::from_value::<Vec<mosaic_core::api::ReplaceSelection>>(
                    a["files"].clone()
                )
                .unwrap(),
                a["operation"].as_i64(),
            )?
        ),
        "query_notes" => json!(ws.query(&s("query").unwrap())?),
        "import_file" => json!(
            ws.files.import(
                &path(),
                &a["bytes"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| v.as_u64().unwrap() as u8)
                    .collect::<Vec<_>>()
            )?
        ),
        "read_file" => json!(ws.files.read(&path())?),
        "write_file" => json!(ws.files.write(
            &path(),
            &s("content").unwrap(),
            s("expectedHash").as_deref()
        )?),
        "create_file" => json!(ws.files.create(&path(), &s("content").unwrap())?),
        "rename_path" => json!(
            ws.files
                .rename(&s("from").unwrap(), &s("to").unwrap(), true)?
        ),
        "accept_proposal" => json!(ws.review().accept_selected(
            a["id"].as_i64().unwrap(),
            a["force"].as_bool().unwrap_or(false),
            s("content").as_deref(),
            a["seen"].as_i64(),
        )?),
        "reject_proposal" => {
            ws.review().reject(
                a["id"].as_i64().unwrap(),
                s("reason").as_deref(),
                a["seen"].as_i64(),
            )?;
            Value::Null
        }
        // Calendar accounts: what src-tauri/src/calendar_sync/service.rs asks the planner for.
        "calendar_sync_event_infos" => json!(ws.planner.sync_event_infos()?),
        "calendar_sync_conflicts" => json!(
            ws.planner
                .sync_conflicts(a["includeResolved"].as_bool().unwrap_or(false))?
        ),
        "calendar_sync_log" => json!(ws.planner.sync_log(
            a["beforeId"].as_i64(),
            a["limit"].as_u64().unwrap_or(50).clamp(1, 200) as usize
        )?),
        "calendar_sync_set_calendar" => json!(ws.planner.sync_set_calendar(
            &s("calendarId").unwrap(),
            a["enabled"].as_bool(),
            a["readOnly"].as_bool()
        )?),
        "calendar_sync_confirm_deletions" => json!(ws.planner.sync_confirm_deletions(
            &s("calendarId").unwrap(),
            &s("at").unwrap(),
            u32::try_from(a["deletions"].as_u64().unwrap()).unwrap()
        )?),
        "calendar_sync_relist_calendar" => {
            json!(ws.planner.sync_relist_calendar(&s("calendarId").unwrap())?)
        }
        "calendar_sync_restore_conflict" => {
            json!(
                ws.planner
                    .sync_restore_conflict(a["id"].as_i64().unwrap())?
            )
        }
        "calendar_sync_dismiss_conflict" => {
            ws.planner
                .sync_dismiss_conflict(a["id"].as_i64().unwrap())?;
            Value::Null
        }
        "calendar_sync_create_event" => json!(ws.planner.sync_create_event_in_calendar(
            serde_json::from_value(a["input"].clone()).unwrap(),
            &s("calendarId").unwrap()
        )?),
        "calendar_sync_move_event" => json!(ws.planner.sync_move_event_to_calendar(
            &s("eventId").unwrap(),
            &s("calendarId").unwrap(),
            (!a["input"].is_null()).then(|| serde_json::from_value(a["input"].clone()).unwrap())
        )?),
        other => panic!(
            "contract.rs doesn't know the command {other}; add it here and in contract.test.ts"
        ),
    };
    Ok(out)
}

/// `$last.<field>` and `$proposal` in step arguments.
fn resolve(args: &Value, last: &Value, proposal: Option<i64>, saved: &Value) -> Value {
    match args {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| (k.clone(), resolve(v, last, proposal, saved)))
                .collect(),
        ),
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|v| resolve(v, last, proposal, saved))
                .collect(),
        ),
        Value::String(v) if v == "$proposal" => json!(proposal.expect("no proposal yet")),
        Value::String(v) if v.starts_with("$last.") => lookup(last, &v["$last.".len()..]).clone(),
        Value::String(v) if v.starts_with("$saved.") => lookup(saved, &v[7..]).clone(),
        other => other.clone(),
    }
}

fn lookup<'a>(value: &'a Value, path: &str) -> &'a Value {
    path.split('.').fold(value, |v, key| {
        v.get(key)
            .or_else(|| key.parse::<usize>().ok().and_then(|i| v.get(i)))
            .unwrap_or_else(|| panic!("unknown fixture reference: {path}"))
    })
}

fn assert_subset(actual: &Value, expected: &Value, at: &str) {
    match expected {
        Value::Object(map) => {
            for (key, value) in map {
                assert_subset(
                    actual
                        .get(key)
                        .unwrap_or_else(|| panic!("{at}: missing field {key}")),
                    value,
                    at,
                );
            }
        }
        Value::Array(items) => {
            assert_eq!(
                actual.as_array().map(Vec::len),
                Some(items.len()),
                "{at}: {actual}"
            );
            for (i, value) in items.iter().enumerate() {
                assert_subset(&actual[i], value, at);
            }
        }
        _ => assert_eq!(actual, expected, "{at}"),
    }
}

/// Settings, vault preferences, template defaults, folder rules and bookmarks live in Application
/// Support, outside the vault. The scenarios run in a child process with their own settings folder,
/// so they never read or change the person's real settings, and those commands can be checked.
#[test]
fn the_core_follows_the_shared_command_scenarios() {
    if std::env::var_os("MOSAIC_CONTRACT_TEST_CHILD").is_none() {
        let settings = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "the_core_follows_the_shared_command_scenarios",
                "--nocapture",
            ])
            .env("MOSAIC_CONTRACT_TEST_CHILD", "1")
            .env("MOSAIC_SETTINGS_DIR", settings.path())
            .env("MOSAIC_CACHE_DIR", settings.path().join("cache"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let fixture: Value =
        serde_json::from_str(include_str!("../../../fixtures/contract.json")).unwrap();
    for scenario in fixture["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let dir = tempfile::tempdir().unwrap();
        for (path, content) in scenario["files"].as_object().unwrap() {
            let file = dir.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, content.as_str().unwrap()).unwrap();
        }
        // Files too large to spell out: this many bytes of "x".
        for (path, size) in scenario
            .get("large_files")
            .and_then(Value::as_object)
            .into_iter()
            .flatten()
        {
            let file = dir.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "x".repeat(size.as_u64().unwrap() as usize)).unwrap();
        }
        let support = tempfile::tempdir().unwrap();
        let db = support.path().join("history.db");
        let open = || {
            Workspace::with_history_file(
                Vault::open(dir.path()).unwrap(),
                Index::in_memory().unwrap(),
                &db,
            )
        };
        let app = open();
        app.sync(|_, _| {}).unwrap();
        let agent = open()
            .with_source(Source::Agent)
            .with_agent_rules(vec![AgentRule {
                path: "Contract".into(),
                access: Access::Review,
                written_as: None,
            }]);

        let mut saved = json!({});
        let (mut last, mut proposal) = (Value::Null, None);
        for (i, step) in scenario["steps"].as_array().unwrap().iter().enumerate() {
            let at = format!("{name}, step {}", i + 1);
            if let Some(p) = step.get("agent_proposes") {
                let written = agent
                    .files
                    .write(
                        p["path"].as_str().unwrap(),
                        p["content"].as_str().unwrap(),
                        None,
                    )
                    .unwrap();
                proposal = Some(
                    written
                        .review
                        .unwrap_or_else(|| panic!("{at}: no proposal")),
                );
                continue;
            }
            // Another program deletes the file; the watcher tells the app.
            if let Some(path) = step.get("external_delete") {
                let path = path.as_str().unwrap();
                std::fs::remove_file(dir.path().join(path)).unwrap();
                app.refresh(path).unwrap();
                continue;
            }
            if let Some(path) = step.get("external_directory") {
                let path = dir.path().join(path.as_str().unwrap());
                std::fs::remove_file(&path).unwrap();
                std::fs::create_dir(&path).unwrap();
                continue;
            }
            let restricted = open().with_source(Source::Agent).with_agent_rules(
                serde_json::from_value(scenario.get("rules").cloned().unwrap_or(json!([])))
                    .unwrap(),
            );
            let target = if step["actor"] == "agent" {
                &restricted
            } else {
                &app
            };
            let cmd = step["cmd"].as_str().unwrap();
            let result = call(
                target,
                cmd,
                &resolve(&step["args"], &last, proposal, &saved),
            );
            match (step.get("error"), result) {
                (Some(code), Err(e)) => assert_eq!(e.code(), code.as_str().unwrap(), "{at}: {e}"),
                (Some(code), Ok(v)) => panic!("{at}: expected error {code}, got {v}"),
                (None, Err(e)) => panic!("{at}: {e}"),
                (None, Ok(v)) => {
                    if let Some(expect) = step.get("expect") {
                        assert_subset(&v, &resolve(expect, &last, proposal, &saved), &at);
                    }
                    if let Some(want) = step.get("result") {
                        assert_eq!(v, resolve(want, &last, proposal, &saved), "{at}");
                    }
                    if let Some(key) = step["save"].as_str() {
                        saved[key] = v.clone();
                    }
                    last = v;
                }
            }
        }
    }
}
