//! The planner's activity as the command line and MCP show it, pinned byte for byte: the same
//! changes are made through the tools by both, and what `list_planner_activity` and
//! `planner_task_history` print is compared with a file in `tests/golden/`. The app builds its
//! translated history lines from these entries and never changes them (docs/TRANSLATION.md).
//! After a deliberate change, write the files again with `MOSAIC_WRITE_GOLDEN=1 cargo test -p
//! mosaic-cli activity_golden` and review their diff.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;

/// Makes one change of each common kind through the tools, `call(tool, arguments)` returning the
/// tool's answer. Returns the id of the task whose history is read.
pub fn script(call: &mut dyn FnMut(&str, Value) -> Value) -> String {
    let epic = call("create_planner_epic", json!({ "title": "Launch" }));
    let epic = call(
        "update_planner_epic",
        json!({ "id": epic["id"], "expected_revision": epic["revision"], "title": "Launch v2" }),
    );
    let report = call(
        "create_planner_task",
        json!({ "title": "Write the \"final\" report", "description": "", "epic_id": epic["id"] }),
    );
    let report = call(
        "update_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"], "due_date": "2026-12-24",
                "clear_due_date": false, "clear_estimate": false, "clear_recurrence": false }),
    );
    let report = call(
        "set_planner_task_reminder",
        json!({ "id": report["id"], "expected_revision": report["revision"],
                "remind_at": "2026-12-23T09:00:00+01:00" }),
    );
    let report = call(
        "clear_planner_task_reminder",
        json!({ "id": report["id"], "expected_revision": report["revision"] }),
    );
    let report = call(
        "move_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"], "epic_id": epic["id"],
                "status": "in-progress" }),
    );
    let plan = call(
        "create_planner_task",
        json!({ "title": "Plan", "description": "", "status": "blocked" }),
    );
    call(
        "add_planner_task_dependency",
        json!({ "task_id": plan["id"], "blocked_by": report["id"] }),
    );
    let report = call(
        "complete_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"],
                "allow_incomplete_subtasks": false }),
    );
    let report = call(
        "reopen_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"] }),
    );
    call(
        "remove_planner_task_dependency",
        json!({ "task_id": plan["id"], "blocked_by": report["id"] }),
    );
    let report = call(
        "archive_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"] }),
    );
    let report = call(
        "restore_planner_task",
        json!({ "id": report["id"], "expected_revision": report["revision"] }),
    );
    let event = call(
        "create_planner_event",
        json!({ "title": "Standup", "description": "", "location": "", "participants": [],
                "all_day": false, "start_value": "2026-03-02T08:00:00Z",
                "end_value": "2026-03-02T08:15:00Z", "timezone": "Europe/Zurich",
                "recurrence_rule": "FREQ=WEEKLY" }),
    );
    call(
        "cancel_planner_event_occurrence",
        json!({ "series_id": event["id"], "expected_revision": event["revision"],
                "occurrence_key": "2026-03-09" }),
    );
    report["id"].as_str().unwrap().to_string()
}

/// `text` as the golden file holds it: ids numbered in order of first appearance, and the times
/// of the changes (each entry's `occurred_at`, read from `entries`) replaced.
pub fn normalized(text: &str, entries: &[Value]) -> String {
    let mut text = text.to_string();
    for entry in entries {
        if let Some(at) = entry["occurred_at"].as_str() {
            text = text.replace(at, "<time>");
        }
    }
    let mut ids: HashMap<String, usize> = HashMap::new();
    let mut out = String::new();
    let mut rest = text.as_str();
    while let Some((start, id)) = next_uuid(rest) {
        out.push_str(&rest[..start]);
        let next = ids.len() + 1;
        out.push_str(&format!(
            "<id-{}>",
            ids.entry(id.to_string()).or_insert(next)
        ));
        rest = &rest[start + id.len()..];
    }
    out.push_str(rest);
    out
}

/// The first `8-4-4-4-12` lowercase hexadecimal id in `text`, and where it starts.
fn next_uuid(text: &str) -> Option<(usize, &str)> {
    let bytes = text.as_bytes();
    let shape = [8, 4, 4, 4, 12];
    (0..bytes.len().saturating_sub(35)).find_map(|start| {
        let mut at = start;
        for (part, len) in shape.iter().enumerate() {
            if part > 0 {
                if bytes[at] != b'-' {
                    return None;
                }
                at += 1;
            }
            if !bytes[at..at + len]
                .iter()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
            {
                return None;
            }
            at += len;
        }
        Some((start, &text[start..at]))
    })
}

/// Compares `now` with `tests/golden/<name>`; writes it there first with `MOSAIC_WRITE_GOLDEN`.
pub fn assert_golden(name: &str, now: &str) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(name);
    if std::env::var_os("MOSAIC_WRITE_GOLDEN").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, now).unwrap();
    }
    let pinned = std::fs::read_to_string(&path).unwrap_or_default();
    assert!(
        pinned == now,
        "the planner's activity as {name} holds it changed; if on purpose, run \
         `MOSAIC_WRITE_GOLDEN=1 cargo test -p mosaic-cli activity_golden` and review the file.\n\
         --- now ---\n{now}"
    );
}
