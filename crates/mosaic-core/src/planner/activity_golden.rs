//! The planner's activity entries, pinned: a fixed set of changes makes one entry of every kind the
//! history shows, and `fixtures/planner-activity.json` holds them as JSON (ids and the times of
//! the changes replaced by placeholders). The `summary`, the `text` line (`to_text()`) and every
//! other field must stay byte for byte as they are: the CLI, MCP and agents read them, and the
//! app's translated history lines are built from `action`, `changes` and the records
//! (`ui/src/views/planner/activityLines.ts`, tested against the same file). After a deliberate
//! change, write the file again with `MOSAIC_WRITE_GOLDEN=1 cargo test -p mosaic-core
//! activity_golden` and review its diff.

use super::*;
use regex::Regex;
use std::collections::HashMap;

const GOLDEN: &str = "fixtures/planner-activity.json";

fn epic(store: &mut PlannerStore, title: &str) -> Epic {
    store
        .create_epic(CreateEpic {
            title: title.into(),
            description: String::new(),
            color: "#5b8def".into(),
        })
        .unwrap()
}

fn task(
    store: &mut PlannerStore,
    epic_id: Option<&str>,
    parent_id: Option<&str>,
    title: &str,
) -> PlannerTask {
    store
        .create_task(CreateTask {
            epic_id: epic_id.map(str::to_string),
            parent_id: parent_id.map(str::to_string),
            title: title.into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap()
}

fn moved(
    task: &PlannerTask,
    epic_id: Option<&str>,
    parent_id: Option<&str>,
    status: TaskStatus,
) -> MoveTask {
    MoveTask {
        expected_revision: task.revision,
        epic_id: epic_id.map(str::to_string),
        parent_id: parent_id.map(str::to_string),
        status,
        position: 0,
        before_id: None,
    }
}

fn event(title: &str, start: &str, end: &str, rule: Option<&str>) -> CreateEvent {
    CreateEvent {
        title: title.into(),
        description: String::new(),
        location: String::new(),
        meeting_url: None,
        participants: vec![],
        epic_id: None,
        color: None,
        all_day: false,
        start_value: start.into(),
        end_value: end.into(),
        timezone: "Europe/Zurich".into(),
        recurrence_rule: rule.map(str::to_string),
    }
}

fn updated(event: &PlannerEvent, title: &str) -> UpdateEvent {
    UpdateEvent {
        expected_revision: event.revision,
        title: title.into(),
        description: event.description.clone(),
        location: event.location.clone(),
        meeting_url: event.meeting_url.clone(),
        participants: event.participants.clone(),
        epic_id: event.epic_id.clone(),
        color: event.color.clone(),
        all_day: event.all_day,
        start_value: event.start_value.clone(),
        end_value: event.end_value.clone(),
        timezone: event.timezone.clone(),
        recurrence_rule: event.recurrence_rule.clone(),
    }
}

const ICAL: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Mosaic//Golden//EN\r\nBEGIN:VEVENT\r\nUID:golden-1@mosaic.test\r\nDTSTAMP:20260301T000000Z\r\nDTSTART:20260305T090000Z\r\nDTEND:20260305T100000Z\r\nSUMMARY:Imported review\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

/// Makes one entry of every kind of change the history shows, oldest first. No entry depends on
/// the day the test runs: the only change that reads today is a repeat (the next due date is the
/// first one after the later of the due date and today), so the repeating task is due in 2099.
fn script() -> PlannerStore {
    let mut store = PlannerStore::in_memory().unwrap();
    let s = &mut store;

    // Epics: created, updated, archived, restored, trashed.
    let launch = epic(s, "Launch");
    let launch = s
        .update_epic(
            &launch.id,
            UpdateEpic {
                expected_revision: launch.revision,
                title: Some("Launch v2".into()),
                description: None,
                color: None,
                position: None,
                before_id: None,
            },
        )
        .unwrap();
    let later = epic(s, "Later");
    let later = s.archive_epic(&later.id, later.revision).unwrap();
    let later = s.restore_epic(&later.id, later.revision).unwrap();
    let later = s.archive_epic(&later.id, later.revision).unwrap();
    s.trash_epic(&later.id, later.revision).unwrap();

    // Tasks: created (a title with quotes), updated, a reminder set and removed, moved by status,
    // to an epic, to a parent and within a column.
    let report = task(s, Some(&launch.id), None, "Write the \"final\" report");
    let report = s
        .update_task(
            &report.id,
            UpdateTask {
                expected_revision: report.revision,
                title: None,
                description: Some("Two pages.".into()),
                due_date: Some("2026-12-24".into()),
                clear_due_date: false,
                estimate_minutes: None,
                clear_estimate: false,
                recurrence_rule: None,
                clear_recurrence: false,
            },
        )
        .unwrap();
    let report = s
        .set_task_reminder(&report.id, report.revision, Some("2026-12-23T08:00:00Z"))
        .unwrap();
    let report = s
        .set_task_reminder(&report.id, report.revision, None)
        .unwrap();
    let report = s
        .move_task(
            &report.id,
            moved(&report, Some(&launch.id), None, TaskStatus::InProgress),
        )
        .unwrap();
    let plan = task(s, None, None, "Plan");
    let plan = s
        .move_task(
            &plan.id,
            moved(&plan, Some(&launch.id), None, TaskStatus::New),
        )
        .unwrap();
    let notes = task(s, Some(&launch.id), None, "Notes");
    let notes = s
        .move_task(
            &notes.id,
            moved(&notes, Some(&launch.id), Some(&plan.id), TaskStatus::New),
        )
        .unwrap();
    task(s, Some(&launch.id), Some(&plan.id), "Extra");
    let notes = s
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|t| t.id == notes.id)
        .unwrap();
    s.move_task(
        &notes.id,
        MoveTask {
            position: 1,
            ..moved(&notes, Some(&launch.id), Some(&plan.id), TaskStatus::New)
        },
    )
    .unwrap();

    // Waiting: "Plan" waits on the report, is Blocked, and moves back to New when the report is
    // done; the report is reopened and "Plan" stops waiting on it.
    let plan = s
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|t| t.id == plan.id)
        .unwrap();
    let plan = s.add_task_dependency(&plan.id, &report.id).unwrap();
    s.move_task(
        &plan.id,
        moved(&plan, Some(&launch.id), None, TaskStatus::Blocked),
    )
    .unwrap();
    let report = s
        .complete_task(
            &report.id,
            report.revision,
            true,
            FutureSessionPolicy::Cancel,
        )
        .unwrap();
    let report = s.reopen_task(&report.id, report.revision).unwrap();
    s.remove_task_dependency(&plan.id, &report.id).unwrap();

    // Work sessions, written to the task's history too.
    let session = s
        .create_work_session(CreateWorkSession {
            task_id: plan.id.clone(),
            all_day: false,
            start_value: "2026-12-28T09:00:00Z".into(),
            end_value: "2026-12-28T10:00:00Z".into(),
            timezone: "Europe/Zurich".into(),
        })
        .unwrap();
    let session = s
        .update_work_session(
            &session.id,
            UpdateWorkSession {
                expected_revision: session.revision,
                all_day: false,
                start_value: "2026-12-28T10:00:00Z".into(),
                end_value: "2026-12-28T11:30:00Z".into(),
                timezone: "Europe/Zurich".into(),
            },
        )
        .unwrap();
    s.cancel_work_session(&session.id, session.revision)
        .unwrap();

    // Lifecycle: archived, restored, trashed.
    let report = s.archive_task(&report.id, report.revision).unwrap();
    let report = s.restore_task(&report.id, report.revision).unwrap();
    let report = s.archive_task(&report.id, report.revision).unwrap();
    s.trash_task(&report.id, report.revision).unwrap();

    // A repeating task with a sub-task: completing it creates the next repeat and its sub-task.
    let plants = s
        .create_task(CreateTask {
            epic_id: None,
            parent_id: None,
            title: "Water the plants".into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: Some("2099-01-06".into()),
            estimate_minutes: None,
            recurrence_rule: Some("FREQ=WEEKLY".into()),
        })
        .unwrap();
    task(s, None, Some(&plants.id), "Fill the can");
    let plants = s
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|t| t.id == plants.id)
        .unwrap();
    s.complete_task(
        &plants.id,
        plants.revision,
        true,
        FutureSessionPolicy::Cancel,
    )
    .unwrap();
    let next_due = s
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|t| t.title == "Water the plants" && t.id != plants.id)
        .and_then(|t| t.due_date)
        .expect("the next repeat");
    assert_eq!(
        next_due, "2099-01-13",
        "a week after the due date, whatever today is"
    );

    // Events: a series edited, an occurrence cancelled, restored and edited, the series cut;
    // a single event archived, restored and trashed; one imported from a file.
    let standup = s
        .create_event(event(
            "Standup",
            "2026-03-02T08:00:00Z",
            "2026-03-02T08:15:00Z",
            Some("FREQ=WEEKLY"),
        ))
        .unwrap();
    let standup = s
        .update_event(&standup.id, updated(&standup, "Team standup"))
        .unwrap();
    let standup = s
        .cancel_event_occurrence(&standup.id, standup.revision, "2026-03-09")
        .unwrap();
    let standup = s
        .restore_event_occurrence(&standup.id, standup.revision, "2026-03-09")
        .unwrap();
    s.replace_event_occurrence(
        &standup.id,
        standup.revision,
        "2026-03-16",
        event(
            "Late standup",
            "2026-03-16T13:00:00Z",
            "2026-03-16T13:15:00Z",
            None,
        ),
    )
    .unwrap();
    // The replacement is an event of its own; the series has a new revision.
    let standup = s
        .list_events(true, true)
        .unwrap()
        .into_iter()
        .find(|e| e.id == standup.id)
        .unwrap();
    let standup = s
        .cancel_event_following(&standup.id, standup.revision, "2026-04-06")
        .unwrap();
    s.replace_event_following(
        &standup.id,
        standup.revision,
        "2026-03-30",
        event(
            "Afternoon standup",
            "2026-03-30T14:00:00Z",
            "2026-03-30T14:15:00Z",
            Some("FREQ=WEEKLY"),
        ),
    )
    .unwrap();
    let dentist = s
        .create_event(event(
            "Dentist",
            "2026-03-04T15:00:00Z",
            "2026-03-04T16:00:00Z",
            None,
        ))
        .unwrap();
    let dentist = s.archive_event(&dentist.id, dentist.revision).unwrap();
    let dentist = s.restore_event(&dentist.id, dentist.revision).unwrap();
    let dentist = s.archive_event(&dentist.id, dentist.revision).unwrap();
    s.trash_event(&dentist.id, dentist.revision).unwrap();
    let preview = s.preview_ical_import("golden.ics", ICAL, "UTC").unwrap();
    let keys: Vec<String> = preview.candidates.iter().map(|c| c.key.clone()).collect();
    s.import_ical(&preview, &keys, false).unwrap();

    store
}

/// The entries as the fixture holds them: ids numbered in order of first appearance and the times of
/// the changes replaced, so the file is the same on every run.
fn normalized(entries: &[ActivityEntry]) -> String {
    let times: Vec<&str> = entries.iter().map(|e| e.occurred_at.as_str()).collect();
    let uuid = Regex::new(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").unwrap();
    let mut ids: HashMap<String, usize> = HashMap::new();
    let mut text = serde_json::to_string_pretty(entries).unwrap();
    for time in times {
        text = text.replace(time, "<time>");
    }
    let text = uuid.replace_all(&text, |found: &regex::Captures<'_>| {
        let next = ids.len() + 1;
        format!("<id-{}>", ids.entry(found[0].to_string()).or_insert(next))
    });
    format!("{text}\n")
}

#[test]
fn activity_entries_stay_byte_for_byte_as_the_cli_mcp_and_app_read_them() {
    let store = script();
    let mut entries = store.activity_page(None, None, None, 1000).unwrap();
    entries.reverse();
    for entry in &entries {
        assert_eq!(entry.text, entry.to_text(), "{entry:?}");
    }
    let actions: std::collections::BTreeSet<(&str, &str)> = entries
        .iter()
        .map(|e| (e.entity_kind.as_str(), e.action.as_str()))
        .collect();
    for kind in [
        ("epic", "created"),
        ("epic", "updated"),
        ("epic", "archived"),
        ("epic", "restored"),
        ("epic", "trashed"),
        ("task", "created"),
        ("task", "updated"),
        ("task", "moved"),
        ("task", "completed"),
        ("task", "reopened"),
        ("task", "unblocked"),
        ("task", "dependency-added"),
        ("task", "dependency-removed"),
        ("task", "session-created"),
        ("task", "session-rescheduled"),
        ("task", "session-cancelled"),
        ("task", "archived"),
        ("task", "restored"),
        ("task", "trashed"),
        ("event", "created"),
        ("event", "updated"),
        ("event", "occurrence-cancelled"),
        ("event", "occurrence-restored"),
        ("event", "occurrence-replaced"),
        ("event", "following-cancelled"),
        ("event", "following-replaced"),
        ("event", "archived"),
        ("event", "restored"),
        ("event", "trashed"),
        ("event", "imported"),
    ] {
        assert!(actions.contains(&kind), "no {kind:?} entry: {actions:?}");
    }
    let golden = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(GOLDEN);
    let now = normalized(&entries);
    if std::env::var_os("MOSAIC_WRITE_GOLDEN").is_some() {
        std::fs::write(&golden, &now).unwrap();
    }
    let pinned = std::fs::read_to_string(&golden).unwrap_or_default();
    assert!(
        pinned == now,
        "the planner's activity entries changed; if on purpose, run `MOSAIC_WRITE_GOLDEN=1 cargo \
         test -p mosaic-core activity_golden` and review {GOLDEN}.\n--- now ---\n{now}"
    );
}
