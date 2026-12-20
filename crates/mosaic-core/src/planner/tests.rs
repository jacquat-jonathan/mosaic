use super::*;
use crate::Workspace;
use std::fs;
use std::time::{Duration, Instant};

fn in_memory() -> PlannerStore {
    PlannerStore::in_memory().unwrap()
}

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
    epic_id: Option<String>,
    parent_id: Option<String>,
    title: &str,
) -> PlannerTask {
    store
        .create_task(CreateTask {
            epic_id,
            parent_id,
            title: title.into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap()
}

#[test]
fn domain_revisions_hierarchy_completion_and_history_are_atomic() {
    let mut store = in_memory();
    let first_epic = epic(&mut store, "Launch");
    let second_epic = epic(&mut store, "Later");
    let parent = task(&mut store, Some(first_epic.id.clone()), None, "Ship");
    let child = task(
        &mut store,
        Some(first_epic.id.clone()),
        Some(parent.id.clone()),
        "Review",
    );

    let revision_before_cycle = store.summary().unwrap().revision;
    let cycle = store.move_task(
        &parent.id,
        MoveTask {
            expected_revision: parent.revision,
            epic_id: Some(first_epic.id.clone()),
            parent_id: Some(child.id.clone()),
            status: TaskStatus::New,
            position: 1024,
            before_id: None,
        },
    );
    assert!(cycle.unwrap_err().to_string().contains("cycle"));
    assert_eq!(store.summary().unwrap().revision, revision_before_cycle);
    assert_eq!(
        store.activity("task", &parent.id).unwrap().len(),
        1,
        "a failed mutation must not append activity"
    );

    let moved = store
        .move_task(
            &parent.id,
            MoveTask {
                expected_revision: parent.revision,
                epic_id: Some(second_epic.id.clone()),
                parent_id: None,
                status: TaskStatus::InProgress,
                position: 2048,
                before_id: None,
            },
        )
        .unwrap();
    let tasks = store.list_tasks(false, false).unwrap();
    let moved_child = tasks.iter().find(|item| item.id == child.id).unwrap();
    assert_eq!(moved.epic_id, Some(second_epic.id.clone()));
    assert_eq!(moved_child.epic_id, Some(second_epic.id));
    assert!(moved_child.revision > child.revision);
    assert_eq!(
        store
            .activity("task", &parent.id)
            .unwrap()
            .last()
            .unwrap()
            .summary,
        "Moved task \"Ship\" from New to In progress"
    );

    let stale = store.update_task(
        &parent.id,
        UpdateTask {
            expected_revision: parent.revision,
            title: Some("Overwrite".into()),
            description: None,
            due_date: None,
            clear_due_date: false,
            estimate_minutes: None,
            clear_estimate: false,
            recurrence_rule: None,
            clear_recurrence: false,
        },
    );
    assert!(matches!(stale, Err(Error::Conflict { .. })));

    let session = store
        .create_work_session(CreateWorkSession {
            task_id: parent.id.clone(),
            all_day: false,
            start_value: "2099-10-13T09:00:00+02:00".into(),
            end_value: "2099-10-13T10:00:00+02:00".into(),
            timezone: "Europe/Zurich".into(),
        })
        .unwrap();
    let incomplete = store.complete_task(
        &parent.id,
        moved.revision,
        false,
        FutureSessionPolicy::Cancel,
    );
    assert!(
        incomplete
            .unwrap_err()
            .to_string()
            .contains("incomplete subtasks")
    );
    let child = store
        .list_tasks(false, false)
        .unwrap()
        .into_iter()
        .find(|item| item.id == child.id)
        .unwrap();
    store
        .complete_task(&child.id, child.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    let parent = store
        .list_tasks(false, false)
        .unwrap()
        .into_iter()
        .find(|item| item.id == parent.id)
        .unwrap();
    let completed = store
        .complete_task(
            &parent.id,
            parent.revision,
            false,
            FutureSessionPolicy::Cancel,
        )
        .unwrap();
    assert_eq!(completed.status, TaskStatus::Done);
    assert_eq!(
        store.list_work_sessions(Some(&parent.id), true).unwrap()[0].state,
        "cancelled"
    );
    let reopened = store.reopen_task(&parent.id, completed.revision).unwrap();
    assert_eq!(reopened.status, TaskStatus::New);
    assert_eq!(
        store.list_work_sessions(Some(&parent.id), true).unwrap()[0].id,
        session.id
    );
    assert_eq!(
        store.list_work_sessions(Some(&parent.id), true).unwrap()[0].state,
        "cancelled",
        "reopening must not recreate or reactivate sessions"
    );
}

fn fresh_task(store: &PlannerStore, id: &str) -> PlannerTask {
    store
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|item| item.id == id)
        .unwrap()
}

#[test]
fn completing_counts_open_grandchildren_but_not_those_under_an_archived_subtask() {
    let mut store = in_memory();
    let a = task(&mut store, None, None, "A");
    let b = task(&mut store, None, Some(a.id.clone()), "B");
    let c = task(&mut store, None, Some(b.id.clone()), "C");
    // B is done but its own subtask C is not: completing A still needs a confirmation.
    store
        .complete_task(&b.id, b.revision, true, FutureSessionPolicy::Keep)
        .unwrap();
    let a = fresh_task(&store, &a.id);
    let refused = store
        .complete_task(&a.id, a.revision, false, FutureSessionPolicy::Keep)
        .unwrap_err()
        .to_string();
    assert!(refused.contains("1 incomplete subtasks"), "{refused}");

    // Archiving B hides C from the Board, so C no longer blocks completing A.
    let b = fresh_task(&store, &b.id);
    store.archive_task(&b.id, b.revision).unwrap();
    assert!(fresh_task(&store, &c.id).archived_at.is_none());
    let done = store
        .complete_task(&a.id, a.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    assert_eq!(done.status, TaskStatus::Done);
}

#[test]
fn trash_is_listed_without_asking_for_archived_items() {
    let mut store = in_memory();
    let active = epic(&mut store, "Active");
    let archived = epic(&mut store, "Archived");
    let archived = store.archive_epic(&archived.id, archived.revision).unwrap();
    let trashed = epic(&mut store, "Trashed");
    let trashed = store.archive_epic(&trashed.id, trashed.revision).unwrap();
    store.trash_epic(&trashed.id, trashed.revision).unwrap();
    let ids = |epics: Vec<Epic>| epics.into_iter().map(|e| e.id).collect::<Vec<_>>();
    assert_eq!(
        ids(store.list_epics(false, true).unwrap()),
        vec![active.id.clone(), trashed.id.clone()]
    );
    assert_eq!(
        ids(store.list_epics(true, false).unwrap()),
        vec![active.id.clone(), archived.id.clone()]
    );

    let kept = task(&mut store, None, None, "Kept");
    let binned = task(&mut store, None, None, "Binned");
    let binned = store.archive_task(&binned.id, binned.revision).unwrap();
    store.trash_task(&binned.id, binned.revision).unwrap();
    let listed: Vec<String> = store
        .list_tasks(false, true)
        .unwrap()
        .into_iter()
        .map(|t| t.title)
        .collect();
    assert_eq!(listed, vec!["Kept", "Binned"]);
    assert_eq!(store.list_tasks(false, false).unwrap()[0].id, kept.id);

    let event = store
        .create_event(CreateEvent {
            title: "Binned event".into(),
            description: String::new(),
            location: String::new(),
            meeting_url: None,
            participants: Vec::new(),
            epic_id: None,
            color: None,
            all_day: true,
            start_value: "2026-03-27".into(),
            end_value: "2026-03-28".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: None,
        })
        .unwrap();
    let event = store.archive_event(&event.id, event.revision).unwrap();
    store.trash_event(&event.id, event.revision).unwrap();
    assert_eq!(store.list_events(false, true).unwrap()[0].id, event.id);
    assert!(store.list_events(true, false).unwrap().is_empty());
}

#[test]
fn complete_and_reopen_check_the_current_status() {
    let mut store = in_memory();
    let item = task(&mut store, None, None, "Review");
    let refused = store.reopen_task(&item.id, item.revision).unwrap_err();
    assert!(matches!(refused, Error::Invalid(_)), "{refused}");
    let session = store.create_work_session(session_on(&item.id)).unwrap();
    // The person keeps the future session when completing.
    let done = store
        .complete_task(&item.id, item.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    let history = store.activity("task", &item.id).unwrap().len();
    let again = store
        .complete_task(&item.id, done.revision, false, FutureSessionPolicy::Cancel)
        .unwrap_err();
    assert!(matches!(again, Error::Invalid(_)), "{again}");
    assert_eq!(store.activity("task", &item.id).unwrap().len(), history);
    assert_eq!(fresh_task(&store, &item.id).revision, done.revision);
    let sessions = store.list_work_sessions(Some(&item.id), true).unwrap();
    assert_eq!(sessions[0].id, session.id);
    assert_eq!(sessions[0].state, "planned");
}

#[test]
fn moving_a_parent_within_its_epic_leaves_subtasks_alone() {
    let mut store = in_memory();
    let first = epic(&mut store, "First");
    let second = epic(&mut store, "Second");
    let parent = task(&mut store, Some(first.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(first.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );
    let moved = store
        .move_task(
            &parent.id,
            MoveTask {
                expected_revision: parent.revision,
                epic_id: Some(first.id.clone()),
                parent_id: None,
                status: TaskStatus::InProgress,
                position: 4096,
                before_id: None,
            },
        )
        .unwrap();
    assert_eq!(fresh_task(&store, &child.id).revision, child.revision);
    assert_eq!(store.activity("task", &child.id).unwrap().len(), 1);

    store
        .move_task(
            &parent.id,
            MoveTask {
                expected_revision: moved.revision,
                epic_id: Some(second.id.clone()),
                parent_id: None,
                status: TaskStatus::InProgress,
                position: 4096,
                before_id: None,
            },
        )
        .unwrap();
    let child = fresh_task(&store, &child.id);
    assert_eq!(child.epic_id.as_deref(), Some(second.id.as_str()));
    assert_eq!(store.activity("task", &child.id).unwrap().len(), 2);
}

#[test]
fn extreme_positions_are_refused_so_later_creates_keep_working() {
    let mut store = in_memory();
    let item = task(&mut store, None, None, "Last");
    let refused = store
        .move_task(
            &item.id,
            MoveTask {
                expected_revision: item.revision,
                epic_id: None,
                parent_id: None,
                status: TaskStatus::New,
                position: 9_223_372_036_854_775_000,
                before_id: None,
            },
        )
        .unwrap_err();
    assert!(matches!(refused, Error::Invalid(_)), "{refused}");
    store
        .move_task(
            &item.id,
            MoveTask {
                expected_revision: item.revision,
                epic_id: None,
                parent_id: None,
                status: TaskStatus::New,
                position: tasks::MAX_POSITION,
                before_id: None,
            },
        )
        .unwrap();
    task(&mut store, None, None, "Still possible");

    let lane = epic(&mut store, "Lane");
    let refused = store
        .update_epic(
            &lane.id,
            UpdateEpic {
                expected_revision: lane.revision,
                title: None,
                description: None,
                color: None,
                position: Some(i64::MIN),
                before_id: None,
            },
        )
        .unwrap_err();
    assert!(matches!(refused, Error::Invalid(_)), "{refused}");
    epic(&mut store, "Another lane");
}

fn column(store: &PlannerStore) -> Vec<String> {
    store
        .list_tasks(false, false)
        .unwrap()
        .into_iter()
        .map(|task| task.title)
        .collect()
}

fn before(task: &PlannerTask, before_id: &str) -> MoveTask {
    MoveTask {
        expected_revision: task.revision,
        epic_id: task.epic_id.clone(),
        parent_id: task.parent_id.clone(),
        status: task.status,
        position: 0,
        before_id: Some(before_id.into()),
    }
}

#[test]
fn moving_before_a_task_renumbers_the_column_in_one_step() {
    let mut store = in_memory();
    let a = task(&mut store, None, None, "A");
    let b = task(&mut store, None, None, "B");
    let c = task(&mut store, None, None, "C");
    // A gap is left between A and B: only C changes.
    let c = store.move_task(&c.id, before(&c, &b.id)).unwrap();
    assert_eq!(column(&store), ["A", "C", "B"]);
    assert_eq!(fresh_task(&store, &a.id).revision, a.revision);
    // No gap left between A and C: moving B before C renumbers the column in the same
    // transaction, and B gets one history entry.
    let c = store
        .move_task(
            &c.id,
            MoveTask {
                position: fresh_task(&store, &a.id).position + 1,
                before_id: None,
                ..before(&c, &b.id)
            },
        )
        .unwrap();
    let b = fresh_task(&store, &b.id);
    let history = store.activity("task", &b.id).unwrap().len();
    store.move_task(&b.id, before(&b, &c.id)).unwrap();
    assert_eq!(column(&store), ["A", "B", "C"]);
    assert_eq!(store.activity("task", &b.id).unwrap().len(), history + 1);
    let positions: Vec<i64> = store
        .list_tasks(false, false)
        .unwrap()
        .iter()
        .map(|task| task.position)
        .collect();
    assert_eq!(positions, [1024, 2048, 3072]);

    // Placing before a task in another column is refused, and nothing changes.
    let other = store
        .create_task(CreateTask {
            status: TaskStatus::Blocked,
            ..new_task_in(None, None)
        })
        .unwrap();
    let a = fresh_task(&store, &a.id);
    assert!(matches!(
        store.move_task(&a.id, before(&a, &other.id)),
        Err(Error::Invalid(_))
    ));
    assert_eq!(fresh_task(&store, &a.id).revision, a.revision);
}

#[test]
fn a_subtask_moves_before_a_sibling_of_another_status() {
    let mut store = in_memory();
    let parent = task(&mut store, None, None, "Parent");
    let a = task(&mut store, None, Some(parent.id.clone()), "A");
    let b = task(&mut store, None, Some(parent.id.clone()), "B");
    let c = task(&mut store, None, Some(parent.id.clone()), "C");
    let b = store
        .complete_task(&b.id, b.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    // The parent's subtask list shows every status: C goes before B, which is done.
    let c = store.move_task(&c.id, before(&c, &b.id)).unwrap();
    assert!(fresh_task(&store, &a.id).position < c.position && c.position < b.position);
    assert_eq!(c.status, TaskStatus::New);
}

#[test]
fn a_new_subtask_goes_after_its_siblings_of_every_status() {
    let mut store = in_memory();
    let parent = task(&mut store, None, None, "Parent");
    let a = task(&mut store, None, Some(parent.id.clone()), "A");
    let b = task(&mut store, None, Some(parent.id.clone()), "B");
    store
        .complete_task(&b.id, b.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    let c = task(&mut store, None, Some(parent.id.clone()), "C");
    assert!(a.position < b.position && b.position < c.position);
}

#[test]
fn a_move_reports_every_row_it_changed() {
    let mut store = in_memory();
    let first = epic(&mut store, "First");
    let second = epic(&mut store, "Second");
    let parent = task(&mut store, Some(first.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(first.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );
    let (parent, changed) = store
        .move_task_changing(&parent.id, move_to(&parent, Some(&second.id), None))
        .unwrap();
    assert_eq!(changed, [parent.id.clone(), child.id.clone()]);

    let a = task(&mut store, Some(second.id.clone()), None, "A");
    let b = task(&mut store, Some(second.id.clone()), None, "B");
    // No gap before B: A and B are renumbered and reported with the moved task.
    let b = store
        .move_task(
            &b.id,
            MoveTask {
                position: a.position + 1,
                ..move_to(&b, Some(&second.id), None)
            },
        )
        .unwrap();
    let parent = fresh_task(&store, &parent.id);
    let (_, changed) = store
        .move_task_changing(&parent.id, before(&parent, &b.id))
        .unwrap();
    assert_eq!(changed[0], parent.id);
    assert!(changed.contains(&b.id), "{changed:?}");
    assert!(!changed.contains(&child.id), "{changed:?}");

    let second = store
        .update_epic(
            &second.id,
            UpdateEpic {
                expected_revision: second.revision,
                title: None,
                description: None,
                color: None,
                position: Some(first.position + 1),
                before_id: None,
            },
        )
        .unwrap();
    let third = epic(&mut store, "Third");
    let (_, changed) = store
        .update_epic_changing(
            &third.id,
            UpdateEpic {
                expected_revision: third.revision,
                title: None,
                description: None,
                color: None,
                position: None,
                before_id: Some(second.id.clone()),
            },
        )
        .unwrap();
    assert_eq!(changed[0], third.id);
    assert!(changed.contains(&second.id), "{changed:?}");
}

#[test]
fn moving_an_epic_before_another_renumbers_epics_in_one_step() {
    let mut store = in_memory();
    let first = epic(&mut store, "First");
    let second = epic(&mut store, "Second");
    let third = epic(&mut store, "Third");
    let update = |epic: &Epic, before_id: &str| UpdateEpic {
        expected_revision: epic.revision,
        title: None,
        description: None,
        color: None,
        position: None,
        before_id: Some(before_id.into()),
    };
    store
        .update_epic(&third.id, update(&third, &first.id))
        .unwrap();
    let titles = |store: &PlannerStore| {
        store
            .list_epics(false, false)
            .unwrap()
            .into_iter()
            .map(|epic| epic.title)
            .collect::<Vec<_>>()
    };
    assert_eq!(titles(&store), ["Third", "First", "Second"]);
    // Leave no gap between First and Second, so placing Third before Second renumbers.
    let second = store
        .update_epic(
            &second.id,
            UpdateEpic {
                position: Some(1025),
                before_id: None,
                ..update(&second, &first.id)
            },
        )
        .unwrap();
    let third = store
        .list_epics(false, false)
        .unwrap()
        .into_iter()
        .find(|epic| epic.id == third.id)
        .unwrap();
    store
        .update_epic(&third.id, update(&third, &second.id))
        .unwrap();
    assert_eq!(titles(&store), ["First", "Third", "Second"]);
}

#[test]
fn calendar_expands_recurrence_sessions_due_dates_and_exceptions() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Calendar");
    let mut task = task(&mut store, Some(epic.id.clone()), None, "Prepare launch");
    task = store
        .update_task(
            &task.id,
            UpdateTask {
                expected_revision: task.revision,
                title: None,
                description: None,
                due_date: Some("2026-03-30".into()),
                clear_due_date: false,
                estimate_minutes: Some(90),
                clear_estimate: false,
                recurrence_rule: None,
                clear_recurrence: false,
            },
        )
        .unwrap();
    let first = store
        .create_work_session(CreateWorkSession {
            task_id: task.id.clone(),
            all_day: false,
            start_value: "2026-03-30T07:00:00Z".into(),
            end_value: "2026-03-30T08:00:00Z".into(),
            timezone: "Europe/Zurich".into(),
        })
        .unwrap();
    let second = store
        .create_work_session(CreateWorkSession {
            task_id: task.id.clone(),
            all_day: false,
            start_value: "2026-03-30T07:30:00Z".into(),
            end_value: "2026-03-30T08:30:00Z".into(),
            timezone: "Europe/Zurich".into(),
        })
        .unwrap();
    let moved = store
        .update_work_session(
            &first.id,
            UpdateWorkSession {
                expected_revision: first.revision,
                all_day: false,
                start_value: "2026-03-30T09:00:00Z".into(),
                end_value: "2026-03-30T10:00:00Z".into(),
                timezone: "Europe/Zurich".into(),
            },
        )
        .unwrap();
    assert_eq!(moved.start_value, "2026-03-30T09:00:00.000Z");
    assert_eq!(
        store
            .list_work_sessions(Some(&task.id), false)
            .unwrap()
            .into_iter()
            .find(|session| session.id == second.id)
            .unwrap()
            .start_value,
        "2026-03-30T07:30:00.000Z",
        "moving one session must not move another"
    );

    let recurring = store
        .create_event(CreateEvent {
            title: "Daily sync".into(),
            description: String::new(),
            location: "Room 1".into(),
            meeting_url: None,
            participants: vec!["anna@example.com".into()],
            epic_id: Some(epic.id.clone()),
            color: None,
            all_day: false,
            start_value: "2026-03-27T08:00:00Z".into(),
            end_value: "2026-03-27T09:00:00Z".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: Some("FREQ=DAILY;UNTIL=20260331".into()),
        })
        .unwrap();
    let all_day = store
        .create_event(CreateEvent {
            title: "Launch day".into(),
            description: String::new(),
            location: String::new(),
            meeting_url: None,
            participants: vec![],
            epic_id: None,
            color: Some("#d15f68".into()),
            all_day: true,
            start_value: "2026-03-30".into(),
            end_value: "2026-03-31".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: None,
        })
        .unwrap();
    assert_eq!(all_day.start_value, "2026-03-30");

    let range = store.calendar_range("2026-03-27", "2026-03-31").unwrap();
    assert_eq!(range.work_sessions.len(), 2);
    assert_eq!(range.due_markers.len(), 1);
    assert_eq!(range.unscheduled_tasks.len(), 1);
    assert_eq!(range.unscheduled_tasks[0].id, task.id);
    let recurring_occurrences: Vec<_> = range
        .events
        .iter()
        .filter(|event| event.series_id == recurring.id)
        .collect();
    assert_eq!(recurring_occurrences.len(), 5);
    assert_eq!(
        recurring_occurrences[0].start_value,
        "2026-03-27T08:00:00.000Z"
    );
    assert_eq!(
        recurring_occurrences[2].start_value,
        "2026-03-29T07:00:00.000Z"
    );

    let recurring = store
        .cancel_event_occurrence(&recurring.id, recurring.revision, "2026-03-29")
        .unwrap();
    store
        .replace_event_occurrence(
            &recurring.id,
            recurring.revision,
            "2026-03-30",
            CreateEvent {
                title: "Late sync".into(),
                description: String::new(),
                location: String::new(),
                meeting_url: None,
                participants: vec![],
                epic_id: Some(epic.id),
                color: None,
                all_day: false,
                start_value: "2026-03-30T13:00:00Z".into(),
                end_value: "2026-03-30T14:00:00Z".into(),
                timezone: "Europe/Zurich".into(),
                recurrence_rule: None,
            },
        )
        .unwrap();
    let range = store.calendar_range("2026-03-27", "2026-03-31").unwrap();
    assert!(
        !range.events.iter().any(|event| {
            event.series_id == recurring.id && event.occurrence_key == "2026-03-29"
        })
    );
    assert!(range.events.iter().any(|event| event.title == "Late sync"));
    assert_eq!(
        range
            .workload
            .iter()
            .find(|day| day.date == "2026-03-30")
            .unwrap()
            .minutes,
        120
    );
}

#[test]
fn ical_preview_import_export_and_overlay_deduplicate() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:focus@example.test\r\nDTSTART;TZID=Europe/Zurich:20261013T090000\r\nDTEND;TZID=Europe/Zurich:20261013T100000\r\nRRULE:FREQ=DAILY;UNTIL=20261015\r\nSUMMARY:Focus time\r\nDESCRIPTION:Deep work\\nNo notifications\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:holiday@example.test\r\nDTSTART;VALUE=DATE:20261014\r\nDTEND;VALUE=DATE:20261015\r\nSUMMARY:Holiday\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("file:test.ics", content, "Europe/Zurich")
        .unwrap();
    assert_eq!(preview.candidates.len(), 2);
    assert_eq!(
        preview.candidates[0].start_value,
        "2026-10-13T07:00:00.000Z"
    );
    assert!(preview.candidates[1].all_day);
    let selected = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect::<Vec<_>>();
    let imported = store.import_ical(&preview, &selected, false).unwrap();
    assert_eq!(imported.imported_event_ids.len(), 2);
    let repeated_preview = store
        .preview_ical_import("file:test.ics", content, "Europe/Zurich")
        .unwrap();
    assert_eq!(repeated_preview.duplicates, 2);
    let repeated = store
        .import_ical(&repeated_preview, &selected, false)
        .unwrap();
    assert!(repeated.imported_event_ids.is_empty());
    assert_eq!(repeated.skipped_duplicates.len(), 2);

    let exported = store.export_ical().unwrap();
    assert!(exported.contains("PRODID:-//Mosaic//Planner//EN"));
    assert!(exported.contains("RRULE:FREQ=DAILY;UNTIL=20261015"));
    assert!(exported.contains("DTSTART;VALUE=DATE:20261014"));
    let roundtrip = PlannerStore::in_memory()
        .unwrap()
        .preview_ical_import("roundtrip", &exported, "UTC")
        .unwrap();
    assert_eq!(roundtrip.candidates.len(), 2);

    let overlay = overlay_occurrences(
        content,
        "subscription",
        "Team",
        Some("#5b8def".into()),
        "2026-10-13",
        "2026-10-15",
        "Europe/Zurich",
    )
    .unwrap();
    assert_eq!(
        overlay
            .iter()
            .filter(|item| item.uid == "focus@example.test")
            .count(),
        3
    );
    assert!(overlay.iter().all(|item| item.read_only));
}

#[test]
fn ical_text_unescape_handles_backslash_before_n_and_round_trips() {
    // `\\new\\table` is the escaped form of `\new\table`: the `\\` must collapse to a single
    // backslash instead of the second backslash combining with `n` into a newline.
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:path@example.test\r\nDTSTART;VALUE=DATE:20261014\r\nDTEND;VALUE=DATE:20261015\r\nSUMMARY:Path C:\\\\new\\\\table\\, a\\; b\r\nDESCRIPTION:Line\\none\\NTwo\\\\n\\\\\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("file:path.ics", content, "UTC")
        .unwrap();
    let candidate = &preview.candidates[0];
    assert_eq!(candidate.title, "Path C:\\new\\table, a; b");
    assert_eq!(candidate.event.description, "Line\none\nTwo\\n\\");

    let selected = vec![candidate.key.clone()];
    store.import_ical(&preview, &selected, false).unwrap();
    let exported = store.export_ical().unwrap();
    let roundtrip = PlannerStore::in_memory()
        .unwrap()
        .preview_ical_import("roundtrip", &exported, "UTC")
        .unwrap();
    assert_eq!(roundtrip.candidates[0].title, candidate.title);
    assert_eq!(
        roundtrip.candidates[0].event.description,
        candidate.event.description
    );
}

#[test]
fn ical_overlay_accepts_week_start_rules() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:weekly@example.test\r\nDTSTART;TZID=Europe/Zurich:20260325T090000\r\nDTEND;TZID=Europe/Zurich:20260325T100000\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU;WKST=SU\r\nSUMMARY:Fortnightly sync\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    let overlay = overlay_occurrences(
        content,
        "subscription",
        "Team",
        None,
        "2026-03-25",
        "2026-04-12",
        "Europe/Zurich",
    )
    .unwrap();

    assert_eq!(overlay.len(), 1);
    assert_eq!(overlay[0].occurrence_key, "2026-04-05");
}

#[test]
fn ical_month_days_import_export_and_overlay_keep_wall_clock_and_exclusions() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:monthly@example.test\r\nDTSTART;TZID=Europe/Zurich:20260131T090000\r\nDTEND;TZID=Europe/Zurich:20260131T100000\r\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1\r\nEXDATE;TZID=Europe/Zurich:20260228T090000\r\nSUMMARY:Month end\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let overlay = overlay_occurrences(
        content,
        "subscription",
        "Team",
        None,
        "2026-01-01",
        "2026-04-30",
        "Europe/Zurich",
    )
    .unwrap();
    assert_eq!(
        overlay
            .iter()
            .map(|item| item.occurrence_key.as_str())
            .collect::<Vec<_>>(),
        vec!["2026-01-31", "2026-03-31", "2026-04-30"]
    );
    assert_eq!(overlay[0].start_value, "2026-01-31T08:00:00.000Z");
    assert_eq!(overlay[1].start_value, "2026-03-31T07:00:00.000Z");
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("monthly", content, "Europe/Zurich")
        .unwrap();
    store
        .import_ical(&preview, &[preview.candidates[0].key.clone()], false)
        .unwrap();
    let range = store.calendar_range("2026-03-01", "2026-04-30").unwrap();
    assert_eq!(range.events.len(), 2);
    let exported = store.export_ical().unwrap();
    assert!(exported.contains("RRULE:FREQ=MONTHLY;BYMONTHDAY=-1"));
    assert_eq!(
        overlay_occurrences(
            &exported,
            "roundtrip",
            "Team",
            None,
            "2026-03-01",
            "2026-04-30",
            "Europe/Zurich"
        )
        .unwrap()
        .len(),
        2
    );
}

#[test]
fn ical_overlay_replaces_recurring_exceptions_and_hides_cancellations() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:series@example.test\r\nSEQUENCE:1\r\nDTSTART;TZID=Europe/Zurich:20260325T090000\r\nDTEND;TZID=Europe/Zurich:20260325T100000\r\nRRULE:FREQ=DAILY;UNTIL=20260328\r\nEXDATE;TZID=Europe/Zurich:20260328T090000\r\nSUMMARY:Daily sync\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:series@example.test\r\nSEQUENCE:1\r\nRECURRENCE-ID;TZID=Europe/Zurich:20260326T090000\r\nDTSTART;TZID=Europe/Zurich:20260326T100000\r\nDTEND;TZID=Europe/Zurich:20260326T110000\r\nSUMMARY:Old sync time\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:series@example.test\r\nSEQUENCE:2\r\nRECURRENCE-ID;TZID=Europe/Zurich:20260326T090000\r\nDTSTART;TZID=Europe/Zurich:20260326T110000\r\nDTEND;TZID=Europe/Zurich:20260326T120000\r\nSUMMARY:Updated sync time\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:series@example.test\r\nSEQUENCE:2\r\nRECURRENCE-ID;TZID=Europe/Zurich:20260327T090000\r\nDTSTART;TZID=Europe/Zurich:20260327T090000\r\nDTEND;TZID=Europe/Zurich:20260327T100000\r\nSTATUS:CONFIRMED\r\nSUMMARY:Canceled: Daily sync\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    let overlay = overlay_occurrences(
        content,
        "subscription",
        "Team",
        None,
        "2026-03-25",
        "2026-03-28",
        "Europe/Zurich",
    )
    .unwrap();

    assert_eq!(overlay.len(), 2);
    assert_eq!(overlay[0].occurrence_key, "2026-03-25");
    assert_eq!(overlay[1].occurrence_key, "2026-03-26");
    assert_eq!(overlay[1].title, "Updated sync time");
    assert_eq!(overlay[1].start_value, "2026-03-26T10:00:00.000Z");
}

#[test]
fn ical_preview_keeps_latest_revision_and_omits_cancelled_events() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:updated@example.test\r\nSEQUENCE:1\r\nDTSTAMP:20260320T080000Z\r\nDTSTART;TZID=Europe/Zurich:20260325T090000\r\nDTEND;TZID=Europe/Zurich:20260325T100000\r\nSUMMARY:Initial meeting\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:updated@example.test\r\nSEQUENCE:2\r\nDTSTAMP:20260321T080000Z\r\nDTSTART;TZID=Europe/Zurich:20260325T110000\r\nDTEND;TZID=Europe/Zurich:20260325T120000\r\nSUMMARY:Updated meeting\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:cancelled@example.test\r\nSEQUENCE:3\r\nDTSTART;TZID=Europe/Zurich:20260325T130000\r\nDTEND;TZID=Europe/Zurich:20260325T140000\r\nSTATUS:CANCELLED\r\nSUMMARY:Cancelled meeting\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

    let preview = in_memory()
        .preview_ical_import("revision-test", content, "Europe/Zurich")
        .unwrap();

    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].title, "Updated meeting");
    assert_eq!(
        preview.candidates[0].start_value,
        "2026-03-25T10:00:00.000Z"
    );
}

#[test]
fn outlook_windows_timezones_are_normalized_to_iana() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:outlook@example.test\r\nDTSTART;TZID=W. Europe Standard Time:20261019T090000\r\nDTEND;TZID=\"W. Europe Standard Time\":20261019T100000\r\nSUMMARY:Outlook event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("outlook", content, "UTC")
        .unwrap();

    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].timezone, "Europe/Berlin");
    assert_eq!(
        preview.candidates[0].start_value,
        "2026-10-19T07:00:00.000Z"
    );
    assert_eq!(preview.candidates[0].end_value, "2026-10-19T08:00:00.000Z");

    let selected = vec![preview.candidates[0].key.clone()];
    store.import_ical(&preview, &selected, false).unwrap();
    let exported = store.export_ical().unwrap();
    assert!(exported.contains("DTSTART;TZID=Europe/Berlin:20261019T090000"));
}

#[test]
fn ical_failures_are_atomic_and_recurring_exceptions_export_inside_events() {
    let mut store = in_memory();
    assert!(validate_ical("not a calendar", "UTC").is_err());
    let oversized = format!("BEGIN:VCALENDAR\n{}", "x".repeat(10 * 1024 * 1024));
    assert!(validate_ical(&oversized, "UTC").is_err());

    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:atomic@example.test\r\nDTSTART;VALUE=DATE:20261014\r\nDTEND;VALUE=DATE:20261015\r\nSUMMARY:Atomic import\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let preview = store.preview_ical_import("atomic", content, "UTC").unwrap();
    let revision = store.summary().unwrap().revision;
    assert!(
        store
            .import_ical(&preview, &["unknown-event".into()], false)
            .is_err()
    );
    assert_eq!(store.summary().unwrap().revision, revision);
    assert!(store.list_events(false, false).unwrap().is_empty());

    let recurring = store
        .create_event(CreateEvent {
            title: "Morning sync".into(),
            description: String::new(),
            location: String::new(),
            meeting_url: None,
            participants: vec![],
            epic_id: None,
            color: None,
            all_day: false,
            start_value: "2026-10-13T07:00:00Z".into(),
            end_value: "2026-10-13T08:00:00Z".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: Some("FREQ=DAILY;UNTIL=20261015".into()),
        })
        .unwrap();
    let recurring = store
        .cancel_event_occurrence(&recurring.id, recurring.revision, "2026-10-14")
        .unwrap();
    store
        .replace_event_occurrence(
            &recurring.id,
            recurring.revision,
            "2026-10-15",
            CreateEvent {
                title: "Later sync".into(),
                description: String::new(),
                location: String::new(),
                meeting_url: None,
                participants: vec![],
                epic_id: None,
                color: None,
                all_day: false,
                start_value: "2026-10-15T11:00:00Z".into(),
                end_value: "2026-10-15T12:00:00Z".into(),
                timezone: "Europe/Zurich".into(),
                recurrence_rule: None,
            },
        )
        .unwrap();
    let exported = store.export_ical().unwrap();
    assert!(exported.contains("EXDATE;TZID=Europe/Zurich:20261014T090000"));
    assert!(exported.contains("RECURRENCE-ID;TZID=Europe/Zurich:20261015T090000"));
    let base_end = exported.find("EXDATE;TZID=Europe/Zurich").unwrap();
    assert!(exported[base_end..].find("END:VEVENT").is_some());
    assert_eq!(validate_ical(&exported, "UTC").unwrap(), 2);
}

#[test]
fn planner_json_and_csv_exports_include_history_and_lifecycle_state() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Export, launch");
    let task = task(&mut store, Some(epic.id.clone()), None, "Review \"copy\"");
    let task = store.archive_task(&task.id, task.revision).unwrap();
    store.trash_task(&task.id, task.revision).unwrap();
    let todo = free_todo(&mut store, "Call the bank");
    let series = store
        .create_event(CreateEvent {
            title: "Daily sync".into(),
            description: String::new(),
            location: String::new(),
            meeting_url: None,
            participants: Vec::new(),
            epic_id: None,
            color: None,
            all_day: false,
            start_value: "2026-03-27T08:00:00Z".into(),
            end_value: "2026-03-27T09:00:00Z".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: Some("FREQ=DAILY;UNTIL=20260331".into()),
        })
        .unwrap();
    let series = store
        .cancel_event_occurrence(&series.id, series.revision, "2026-03-29")
        .unwrap();
    let moved = store
        .replace_event_occurrence(
            &series.id,
            series.revision,
            "2026-03-30",
            CreateEvent {
                title: "Late sync".into(),
                description: String::new(),
                location: String::new(),
                meeting_url: None,
                participants: Vec::new(),
                epic_id: None,
                color: None,
                all_day: false,
                start_value: "2026-03-30T13:00:00Z".into(),
                end_value: "2026-03-30T14:00:00Z".into(),
                timezone: "Europe/Zurich".into(),
                recurrence_rule: None,
            },
        )
        .unwrap();

    let json = store.export_json().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["format_version"], 2);
    assert_eq!(parsed["todos"][0]["id"], todo.id);
    assert_eq!(parsed["todos"][0]["title"], "Call the bank");
    assert_eq!(parsed["event_exceptions"][0]["series_id"], series.id);
    assert_eq!(
        parsed["event_exceptions"][0]["occurrence_key"],
        "2026-03-29"
    );
    assert_eq!(parsed["event_exceptions"][0]["action"], "cancelled");
    // The moved occurrence's own event is exported, so its exception doesn't point at nothing.
    let replacement = parsed["event_exceptions"][1]["replacement_event_id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(parsed["event_exceptions"][1]["action"], "replaced");
    let replaced = parsed["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["id"] == replacement.as_str())
        .expect("the replacement event is exported");
    assert_eq!(replacement, moved.id);
    assert_eq!(replaced["title"], "Late sync");
    assert_eq!(replaced["series_id"], series.id);
    assert_eq!(parsed["tasks"][0]["title"], "Review \"copy\"");
    assert!(parsed["tasks"][0]["trashed_at"].is_string());
    assert!(parsed["activity"].as_array().unwrap().len() >= 4);
    assert!(!json.contains("calendar_subscriptions"));

    let csv = store.export_csv().unwrap();
    assert!(csv.starts_with("entity_type,id,parent_id"));
    assert!(csv.contains("\"Export, launch\""));
    assert!(csv.contains("\"Review \"\"copy\"\"\""));
    assert!(csv.contains("\"task\""));
    assert!(csv.contains(&format!(
        "\"todo\",\"{}\",\"\",\"\",\"open\",\"Call the bank\"",
        todo.id
    )));
    assert!(csv.contains(&format!(
        "\"event_exception\",\"\",\"{}\",\"\",\"cancelled\",\"\",\"2026-03-29\"",
        series.id
    )));
    assert!(csv.contains(&format!(
        "\"event\",\"{replacement}\",\"{}\",\"\",\"\",\"Late sync\"",
        series.id
    )));
}

#[test]
fn a_paged_export_is_read_in_one_transaction() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(dir.path()).unwrap();
    ws.planner
        .create_epic(CreateEpic {
            title: "Kept".into(),
            description: String::new(),
            color: "blue".into(),
        })
        .unwrap();
    let snapshot = ws.planner.export_snapshot("json", None).unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&snapshot.content).unwrap();
    assert_eq!(parsed["summary"]["revision"], snapshot.revision);
    // The read ended with the export: another connection can write right away.
    let other = PlannerStore::open(dir.path()).unwrap();
    other
        .conn
        .execute("UPDATE planner_meta SET updated_at = updated_at", [])
        .unwrap();
}

#[test]
fn to_do_changes_are_in_planner_activity_and_removed_ones_can_be_read_back() {
    let mut store = in_memory();
    let first = free_todo(&mut store, "Call the bank");
    let second = free_todo(&mut store, "Buy milk");
    let first = store
        .update_todo(
            &first.id,
            UpdateTodo {
                expected_revision: first.revision,
                title: Some("Call the bank at 5".into()),
                done: None,
            },
        )
        .unwrap();
    let first = store
        .update_todo(
            &first.id,
            UpdateTodo {
                expected_revision: first.revision,
                title: None,
                done: Some(true),
            },
        )
        .unwrap();
    store
        .move_todo(&second.id, second.revision, Some(&first.id))
        .unwrap();
    store.clear_completed_todos().unwrap();
    let second = store.list_todos().unwrap().remove(0);
    store.delete_todo(&second.id, second.revision).unwrap();

    let summaries = |id: &str| {
        store
            .activity("todo", id)
            .unwrap()
            .into_iter()
            .map(|entry| entry.summary)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        summaries(&first.id),
        [
            "Added to-do \"Call the bank\"",
            "Renamed to-do \"Call the bank at 5\"",
            "Ticked to-do \"Call the bank at 5\"",
            "Cleared completed to-do \"Call the bank at 5\"",
        ]
    );
    assert_eq!(
        summaries(&second.id),
        [
            "Added to-do \"Buy milk\"",
            "Reordered to-do \"Buy milk\"",
            "Removed to-do \"Buy milk\"",
        ]
    );
    let removed = store.activity("todo", &second.id).unwrap().pop().unwrap();
    assert_eq!(removed.before.unwrap()["title"], "Buy milk");
}

#[test]
fn one_items_activity_is_read_through_its_index() {
    let mut store = in_memory();
    let item = task(&mut store, None, None, "Indexed");
    for kind_and_id in [(true, true), (true, false)] {
        let plan: Vec<String> = store
            .conn
            .prepare(&format!(
                "EXPLAIN QUERY PLAN {ACTIVITY_SELECT} WHERE {} ORDER BY id DESC LIMIT ?4",
                activity_filter(kind_and_id.0, kind_and_id.1)
            ))
            .unwrap()
            .query_map(params!["task", item.id, i64::MAX, 10], |row| {
                row.get::<_, String>(3)
            })
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert!(
            plan.iter().any(|step| step.contains("activity_entity")),
            "{plan:?}"
        );
    }
    let page = store
        .activity_page(Some("task"), Some(&item.id), None, 10)
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(store.activity_page(None, None, None, 10).unwrap().len(), 1);
}

#[test]
fn csv_export_shows_formula_like_titles_as_text() {
    let mut store = in_memory();
    task(
        &mut store,
        None,
        None,
        "=HYPERLINK(\"http://x/\"&B2,\"open\")",
    );
    task(&mut store, None, None, "-1 day");
    task(&mut store, None, None, "Plain - title");
    let csv = store.export_csv().unwrap();
    assert!(
        csv.contains("\"'=HYPERLINK(\"\"http://x/\"\"&B2,\"\"open\"\")\""),
        "{csv}"
    );
    assert!(csv.contains("\"'-1 day\""), "{csv}");
    assert!(csv.contains("\"Plain - title\""), "{csv}");
    // The JSON export keeps the title exactly.
    assert!(store.export_json().unwrap().contains("\"=HYPERLINK("));
}

#[test]
fn archived_parents_and_epics_hide_their_active_descendants_from_active_planning() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Archived plan");
    let parent = task(&mut store, Some(epic.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(epic.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );

    let parent = store.archive_task(&parent.id, parent.revision).unwrap();
    assert!(
        store
            .list_tasks(false, false)
            .unwrap()
            .iter()
            .all(|task| task.id != child.id)
    );
    assert!(
        store
            .calendar_range("2026-10-13", "2026-10-14")
            .unwrap()
            .unscheduled_tasks
            .is_empty()
    );

    store.restore_task(&parent.id, parent.revision).unwrap();
    store.archive_epic(&epic.id, epic.revision).unwrap();
    assert!(store.list_tasks(false, false).unwrap().is_empty());
    assert_eq!(store.list_tasks(true, false).unwrap().len(), 2);
}

fn session_on(task_id: &str) -> CreateWorkSession {
    CreateWorkSession {
        task_id: task_id.into(),
        all_day: false,
        start_value: "2099-10-13T09:00:00+02:00".into(),
        end_value: "2099-10-13T10:00:00+02:00".into(),
        timezone: "Europe/Zurich".into(),
    }
}

fn assert_hidden_task_refused(store: &mut PlannerStore, task_id: &str) {
    let revision_before = store.summary().unwrap().revision;
    let activity_before = store.activity("task", task_id).unwrap().len();
    let refused = store.create_work_session(session_on(task_id));
    match refused {
        Err(Error::Invalid(message)) => assert!(
            message.contains("archived or trashed"),
            "unexpected message: {message}"
        ),
        other => panic!("expected Error::Invalid, got {other:?}"),
    }
    assert!(
        store
            .list_work_sessions(Some(task_id), true)
            .unwrap()
            .is_empty()
    );
    assert_eq!(store.summary().unwrap().revision, revision_before);
    assert_eq!(
        store.activity("task", task_id).unwrap().len(),
        activity_before
    );
}

#[test]
fn work_sessions_cannot_be_added_to_tasks_hidden_by_an_archived_or_trashed_parent_or_epic() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Hidden plan");
    let parent = task(&mut store, Some(epic.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(epic.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );

    let parent = store.archive_task(&parent.id, parent.revision).unwrap();
    assert_hidden_task_refused(&mut store, &child.id);
    let parent = store.trash_task(&parent.id, parent.revision).unwrap();
    assert_hidden_task_refused(&mut store, &child.id);
    store.restore_task(&parent.id, parent.revision).unwrap();

    let epic = store.archive_epic(&epic.id, epic.revision).unwrap();
    assert_hidden_task_refused(&mut store, &child.id);
    assert_hidden_task_refused(&mut store, &parent.id);
    let epic = store.trash_epic(&epic.id, epic.revision).unwrap();
    assert_hidden_task_refused(&mut store, &child.id);
    store.restore_epic(&epic.id, epic.revision).unwrap();

    let session = store.create_work_session(session_on(&child.id)).unwrap();
    let range = store.calendar_range("2099-10-13", "2099-10-13").unwrap();
    assert_eq!(range.work_sessions.len(), 1);
    assert_eq!(range.work_sessions[0].session.id, session.id);
}

#[test]
fn a_session_of_a_hidden_task_cannot_be_moved_but_can_still_be_cancelled() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Hidden plan");
    let parent = task(&mut store, Some(epic.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(epic.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );
    let session = store.create_work_session(session_on(&child.id)).unwrap();
    let reschedule = |revision| UpdateWorkSession {
        expected_revision: revision,
        all_day: false,
        start_value: "2099-10-14T09:00:00+02:00".into(),
        end_value: "2099-10-14T10:00:00+02:00".into(),
        timezone: "Europe/Zurich".into(),
    };

    let parent = store.archive_task(&parent.id, parent.revision).unwrap();
    let refused = store.update_work_session(&session.id, reschedule(session.revision));
    match refused {
        Err(Error::Invalid(message)) => assert!(
            message.contains("archived or trashed"),
            "unexpected message: {message}"
        ),
        other => panic!("expected Error::Invalid, got {other:?}"),
    }
    let unchanged = &store.list_work_sessions(Some(&child.id), true).unwrap()[0];
    assert_eq!(unchanged.revision, session.revision);
    assert_eq!(unchanged.start_value, session.start_value);

    store.restore_task(&parent.id, parent.revision).unwrap();

    let child = store.archive_task(&child.id, child.revision).unwrap();
    assert!(matches!(
        store.update_work_session(&session.id, reschedule(session.revision)),
        Err(Error::Invalid(_))
    ));
    let child = store.trash_task(&child.id, child.revision).unwrap();
    assert!(matches!(
        store.update_work_session(&session.id, reschedule(session.revision)),
        Err(Error::Invalid(_))
    ));
    store.restore_task(&child.id, child.revision).unwrap();

    let moved = store
        .update_work_session(&session.id, reschedule(session.revision))
        .unwrap();
    assert_eq!(moved.start_value, "2099-10-14T07:00:00.000Z");

    let epic = store.archive_epic(&epic.id, epic.revision).unwrap();
    assert!(matches!(
        store.update_work_session(&session.id, reschedule(moved.revision)),
        Err(Error::Invalid(_))
    ));
    store.trash_epic(&epic.id, epic.revision).unwrap();
    assert!(matches!(
        store.update_work_session(&session.id, reschedule(moved.revision)),
        Err(Error::Invalid(_))
    ));
    let cancelled = store
        .cancel_work_session(&session.id, moved.revision)
        .unwrap();
    assert_eq!(cancelled.state, "cancelled");
}

fn new_task_in(epic_id: Option<&str>, parent_id: Option<&str>) -> CreateTask {
    CreateTask {
        epic_id: epic_id.map(Into::into),
        parent_id: parent_id.map(Into::into),
        title: "Placed".into(),
        description: String::new(),
        status: TaskStatus::New,
        due_date: None,
        estimate_minutes: None,
        recurrence_rule: None,
    }
}

fn move_to(task: &PlannerTask, epic_id: Option<&str>, parent_id: Option<&str>) -> MoveTask {
    MoveTask {
        expected_revision: task.revision,
        epic_id: epic_id.map(Into::into),
        parent_id: parent_id.map(Into::into),
        status: task.status,
        position: 4096,
        before_id: None,
    }
}

fn assert_refused_placement<T: std::fmt::Debug>(
    store: &mut PlannerStore,
    expected: &str,
    place: impl FnOnce(&mut PlannerStore) -> Result<T>,
) {
    let revision_before = store.summary().unwrap().revision;
    match place(store) {
        Err(Error::Invalid(message)) => {
            assert!(message.contains(expected), "unexpected message: {message}")
        }
        other => panic!("expected Error::Invalid, got {other:?}"),
    }
    assert_eq!(store.summary().unwrap().revision, revision_before);
}

#[test]
fn tasks_cannot_be_created_in_an_archived_epic_or_under_a_hidden_parent() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Plan");
    let grandparent = task(&mut store, Some(epic.id.clone()), None, "Grandparent");
    let parent = task(
        &mut store,
        Some(epic.id.clone()),
        Some(grandparent.id.clone()),
        "Parent",
    );
    let tasks_before = store.list_tasks(true, true).unwrap().len();

    let grandparent = store
        .archive_task(&grandparent.id, grandparent.revision)
        .unwrap();
    for parent_id in [&grandparent.id, &parent.id] {
        assert_refused_placement(&mut store, "archived or trashed", |store| {
            store.create_task(new_task_in(Some(&epic.id), Some(parent_id)))
        });
    }
    let grandparent = store
        .trash_task(&grandparent.id, grandparent.revision)
        .unwrap();
    assert_refused_placement(&mut store, "archived or trashed", |store| {
        store.create_task(new_task_in(Some(&epic.id), Some(&parent.id)))
    });
    store
        .restore_task(&grandparent.id, grandparent.revision)
        .unwrap();

    let archived = store.archive_epic(&epic.id, epic.revision).unwrap();
    assert_refused_placement(&mut store, "archived epic", |store| {
        store.create_task(new_task_in(Some(&epic.id), None))
    });
    assert_refused_placement(&mut store, "archived epic", |store| {
        store.create_task(new_task_in(Some(&epic.id), Some(&parent.id)))
    });
    let trashed = store.trash_epic(&epic.id, archived.revision).unwrap();
    assert!(matches!(
        store.create_task(new_task_in(Some(&epic.id), None)),
        Err(Error::NotFound(_))
    ));
    assert_eq!(store.list_tasks(true, true).unwrap().len(), tasks_before);

    store.restore_epic(&epic.id, trashed.revision).unwrap();
    let child = store
        .create_task(new_task_in(Some(&epic.id), Some(&parent.id)))
        .unwrap();
    assert!(
        store
            .list_tasks(false, false)
            .unwrap()
            .iter()
            .any(|task| task.id == child.id)
    );
}

#[test]
fn tasks_cannot_be_moved_into_an_archived_epic_or_under_a_hidden_parent() {
    let mut store = in_memory();
    let active = epic(&mut store, "Active");
    let shelved = epic(&mut store, "Shelved");
    let mover = task(&mut store, Some(active.id.clone()), None, "Mover");
    let grandparent = task(&mut store, Some(active.id.clone()), None, "Grandparent");
    let parent = task(
        &mut store,
        Some(active.id.clone()),
        Some(grandparent.id.clone()),
        "Parent",
    );
    store.archive_epic(&shelved.id, shelved.revision).unwrap();

    assert_refused_placement(&mut store, "archived epic", |store| {
        store.move_task(&mover.id, move_to(&mover, Some(&shelved.id), None))
    });

    let grandparent = store
        .archive_task(&grandparent.id, grandparent.revision)
        .unwrap();
    for parent_id in [&grandparent.id, &parent.id] {
        assert_refused_placement(&mut store, "archived or trashed", |store| {
            store.move_task(
                &mover.id,
                move_to(&mover, Some(&active.id), Some(parent_id)),
            )
        });
    }
    let grandparent = store
        .trash_task(&grandparent.id, grandparent.revision)
        .unwrap();
    assert_refused_placement(&mut store, "archived or trashed", |store| {
        store.move_task(
            &mover.id,
            move_to(&mover, Some(&active.id), Some(&grandparent.id)),
        )
    });
    store
        .restore_task(&grandparent.id, grandparent.revision)
        .unwrap();

    let unchanged = store
        .list_tasks(false, false)
        .unwrap()
        .into_iter()
        .find(|task| task.id == mover.id)
        .unwrap();
    assert_eq!(unchanged.revision, mover.revision);
    assert_eq!(unchanged.epic_id.as_deref(), Some(active.id.as_str()));
    assert_eq!(unchanged.parent_id, None);

    let moved = store
        .move_task(
            &mover.id,
            move_to(&mover, Some(&active.id), Some(&parent.id)),
        )
        .unwrap();
    assert_eq!(moved.parent_id.as_deref(), Some(parent.id.as_str()));
}

#[test]
fn a_task_already_in_an_archived_epic_can_still_be_reordered_there() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Shelved");
    let parent = task(&mut store, Some(epic.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(epic.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );
    store.archive_epic(&epic.id, epic.revision).unwrap();

    let reordered = store
        .move_task(
            &child.id,
            MoveTask {
                status: TaskStatus::InProgress,
                ..move_to(&child, Some(&epic.id), Some(&parent.id))
            },
        )
        .unwrap();
    assert_eq!(reordered.status, TaskStatus::InProgress);
    assert_eq!(reordered.position, 4096);

    assert_refused_placement(&mut store, "archived epic", |store| {
        store.move_task(&reordered.id, move_to(&reordered, Some(&epic.id), None))
    });

    let unassigned = store
        .move_task(&reordered.id, move_to(&reordered, None, None))
        .unwrap();
    assert!(
        store
            .list_tasks(false, false)
            .unwrap()
            .iter()
            .any(|task| task.id == unassigned.id)
    );
}

#[test]
fn sessions_of_archived_or_trashed_tasks_do_not_break_their_calendar_week() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Plan");
    let hidden = task(&mut store, Some(epic.id.clone()), None, "Hidden");
    let visible = task(&mut store, None, None, "Visible");
    for (task, start, end) in [
        (
            &hidden,
            "2026-12-01T10:00:00+01:00",
            "2026-12-01T11:00:00+01:00",
        ),
        (
            &visible,
            "2026-12-02T10:00:00+01:00",
            "2026-12-02T11:00:00+01:00",
        ),
    ] {
        store
            .create_work_session(CreateWorkSession {
                task_id: task.id.clone(),
                all_day: false,
                start_value: start.into(),
                end_value: end.into(),
                timezone: "Europe/Zurich".into(),
            })
            .unwrap();
    }
    let week = |store: &PlannerStore| store.calendar_range("2026-11-30", "2026-12-06").unwrap();
    let titles = |range: &CalendarRange| -> Vec<String> {
        range
            .work_sessions
            .iter()
            .map(|session| session.task_title.clone())
            .collect()
    };
    let minutes = |range: &CalendarRange, date: &str| -> i64 {
        range
            .workload
            .iter()
            .find(|day| day.date == date)
            .unwrap()
            .minutes
    };
    assert_eq!(titles(&week(&store)), ["Hidden", "Visible"]);

    let hidden = store.archive_task(&hidden.id, hidden.revision).unwrap();
    assert_eq!(titles(&week(&store)), ["Visible"]);
    let hidden = store.trash_task(&hidden.id, hidden.revision).unwrap();
    let range = week(&store);
    assert_eq!(titles(&range), ["Visible"]);
    assert_eq!(minutes(&range, "2026-12-01"), 0);
    assert_eq!(minutes(&range, "2026-12-02"), 60);

    // Restoring the task brings its planned session back.
    store.restore_task(&hidden.id, hidden.revision).unwrap();
    assert_eq!(titles(&week(&store)), ["Hidden", "Visible"]);

    // An archived epic hides its tasks, and with them their sessions.
    store.archive_epic(&epic.id, epic.revision).unwrap();
    assert_eq!(titles(&week(&store)), ["Visible"]);
}

#[test]
fn a_closed_vault_copy_keeps_planner_content_and_history() {
    let source = tempfile::tempdir().unwrap();
    let source_workspace = Workspace::open(source.path()).unwrap();
    let epic = source_workspace
        .planner
        .create_epic(CreateEpic {
            title: "Portable".into(),
            description: "Travels with the vault".into(),
            color: "cyan".into(),
        })
        .unwrap();
    source_workspace
        .planner
        .create_task(CreateTask {
            epic_id: Some(epic.id.clone()),
            parent_id: None,
            title: "Copy me".into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: None,
            estimate_minutes: Some(30),
            recurrence_rule: None,
        })
        .unwrap();
    drop(source_workspace);

    let destination = tempfile::tempdir().unwrap();
    fs::create_dir(destination.path().join(".mosaic")).unwrap();
    fs::copy(
        source.path().join(".mosaic/planner.sqlite3"),
        destination.path().join(".mosaic/planner.sqlite3"),
    )
    .unwrap();
    let copied = Workspace::open(destination.path()).unwrap();
    assert_eq!(copied.planner.summary().unwrap().tasks, 1);
    assert_eq!(copied.planner.epics(false, false).unwrap()[0].id, epic.id);
    let task = copied.planner.tasks(false, false).unwrap().pop().unwrap();
    assert_eq!(copied.planner.activity("task", &task.id).unwrap().len(), 1);
}

#[test]
fn a_failure_that_passes_does_not_keep_the_planner_closed() {
    let dir = tempfile::tempdir().unwrap();
    // A file where the `.mosaic` folder should be: opening fails, but not for good.
    fs::write(dir.path().join(".mosaic"), b"in the way").unwrap();
    let ws = Workspace::open(dir.path()).unwrap();
    assert_eq!(
        ws.planner.unavailable().unwrap().code,
        "planner_unavailable"
    );
    assert!(ws.planner.summary().is_err());
    fs::remove_file(dir.path().join(".mosaic")).unwrap();
    assert!(ws.planner.unavailable().is_none());
    assert_eq!(ws.planner.summary().unwrap().tasks, 0);

    // A damaged database stays refused until the workspace is reopened, even once it's fixed.
    let damaged = tempfile::tempdir().unwrap();
    drop(PlannerStore::open(damaged.path()).unwrap());
    let database = damaged.path().join(".mosaic/planner.sqlite3");
    let good = fs::read(&database).unwrap();
    fs::write(&database, b"not a sqlite database").unwrap();
    let ws = Workspace::open(damaged.path()).unwrap();
    assert_eq!(ws.planner.unavailable().unwrap().code, "planner_corrupt");
    fs::write(&database, good).unwrap();
    assert_eq!(ws.planner.unavailable().unwrap().code, "planner_corrupt");
}

#[test]
fn recovery_from_the_last_valid_backup_is_explicit() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PlannerStore::open(dir.path()).unwrap();
    epic(&mut store, "Recover me");
    drop(store);
    let hidden = dir.path().join(".mosaic");
    let database = hidden.join("planner.sqlite3");
    fs::copy(&database, hidden.join("planner-backup.sqlite3")).unwrap();
    fs::write(&database, b"not a sqlite database").unwrap();

    assert!(PlannerStore::open(dir.path()).is_err());
    // Notes still open; the planner reports the damage when it's first needed (the app asks at
    // once, to offer the restore).
    let notes = Workspace::open(dir.path()).unwrap();
    assert!(notes.files.list("", true).is_ok());
    let damaged = notes.planner.open().unwrap_err().to_string();
    // The store's own message comes through, so the app can tell when to offer the restore.
    let cause = PlannerStore::open(dir.path()).err().unwrap().to_string();
    assert!(damaged.contains(&cause), "{damaged}");
    assert!(notes.planner.summary().is_err());
    drop(notes);
    let corrupt = PlannerStore::restore_last_backup(dir.path()).unwrap();
    assert!(corrupt.is_file());
    let restored = PlannerStore::open(dir.path()).unwrap();
    assert_eq!(restored.summary().unwrap().epics, 1);
}

#[test]
fn daily_backups_make_restore_return_to_the_latest_day_not_the_last_migration() {
    let dir = tempfile::tempdir().unwrap();
    let hidden = dir.path().join(".mosaic");
    let daily = hidden.join("planner-backups");
    let today = daily.join(format!(
        "planner-{}.sqlite3",
        chrono::Local::now().date_naive()
    ));
    // A planner created on the current schema gets a backup on its first open.
    drop(PlannerStore::open(dir.path()).unwrap());
    assert!(today.is_file());
    // An old migration backup of the empty planner, from long ago.
    let database = hidden.join("planner.sqlite3");
    fs::copy(&database, hidden.join("planner-backup.sqlite3")).unwrap();
    fs::File::options()
        .write(true)
        .open(hidden.join("planner-backup.sqlite3"))
        .unwrap()
        .set_modified(std::time::SystemTime::now() - Duration::from_secs(60 * 86_400))
        .unwrap();

    let mut store = PlannerStore::open(dir.path()).unwrap();
    epic(&mut store, "Weeks of work");
    drop(store);
    // The next day: older daily copies beyond the newest seven are dropped.
    fs::remove_file(&today).unwrap();
    for day in 1..=8 {
        fs::write(
            daily.join(format!("planner-2020-01-0{day}.sqlite3")),
            b"old",
        )
        .unwrap();
    }
    drop(PlannerStore::open(dir.path()).unwrap());
    assert!(today.is_file());
    assert_eq!(fs::read_dir(&daily).unwrap().count(), 7);
    assert!(!daily.join("planner-2020-01-02.sqlite3").exists());
    assert!(daily.join("planner-2020-01-03.sqlite3").exists());

    fs::write(&database, b"not a sqlite database").unwrap();
    let failure = Workspace::open(dir.path())
        .unwrap()
        .planner
        .unavailable()
        .unwrap();
    assert!(failure.can_restore);
    let backup_at =
        chrono::DateTime::parse_from_rfc3339(failure.backup_at.as_deref().unwrap()).unwrap();
    assert!(chrono::Utc::now().signed_duration_since(backup_at) < chrono::Duration::hours(1));
    PlannerStore::restore_last_backup(dir.path()).unwrap();
    let restored = PlannerStore::open(dir.path()).unwrap();
    assert_eq!(restored.summary().unwrap().epics, 1);
}

#[test]
fn opening_a_pre_planner_vault_and_board_never_changes_markdown() {
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir(dir.path().join("Projects")).unwrap();
    let note = dir.path().join("Projects/Release.md");
    let daily = dir.path().join("2026-10-13.md");
    fs::write(
        &note,
        b"# Release\n\n- [ ] Ship Mosaic \xf0\x9f\x93\x85 2026-10-20\n",
    )
    .unwrap();
    fs::write(&daily, b"# Today\n\n- [x] Keep this exactly\n").unwrap();
    let before_note = fs::read(&note).unwrap();
    let before_daily = fs::read(&daily).unwrap();

    let workspace = Workspace::open(dir.path()).unwrap();
    workspace.sync(|_, _| {}).unwrap();
    assert!(workspace.planner.summary().unwrap().is_empty);
    drop(workspace);

    assert_eq!(fs::read(&note).unwrap(), before_note);
    assert_eq!(fs::read(&daily).unwrap(), before_daily);
    assert!(dir.path().join(".mosaic/planner.sqlite3").is_file());
}

#[test]
fn ten_thousand_tasks_and_a_busy_month_load_within_the_acceptance_budget() {
    let mut store = in_memory();
    let tx = store.conn.transaction().unwrap();
    for index in 0..10_000 {
        tx.execute(
            "INSERT INTO tasks(id, epic_id, parent_id, title, description, status, due_date,
                 estimate_minutes, position, revision, created_at, updated_at, completed_at,
                 archived_at, trashed_at)
             VALUES (?1, NULL, NULL, ?2, '', 'new', ?3, 30, ?4, 1, ?5, ?5, NULL, NULL, NULL)",
            rusqlite::params![
                format!("task-{index}"),
                format!("Task {index}"),
                format!("2026-10-{:02}", index % 31 + 1),
                index as i64,
                "2026-10-01T00:00:00Z"
            ],
        )
        .unwrap();
    }
    for index in 0..1_000 {
        let day = index % 31 + 1;
        let next_day = day % 31 + 1;
        tx.execute(
            "INSERT INTO events(id, series_id, title, description, location, meeting_url,
                 participants_json, epic_id, color, all_day, start_value, end_value, timezone,
                 recurrence_rule, revision, created_at, updated_at, archived_at, trashed_at)
             VALUES (?1, NULL, ?2, '', '', NULL, '[]', NULL, NULL, 1, ?3, ?4, 'UTC',
                 NULL, 1, ?5, ?5, NULL, NULL)",
            rusqlite::params![
                format!("event-{index}"),
                format!("Event {index}"),
                format!("2026-10-{day:02}"),
                if day == 31 {
                    "2026-11-01".to_string()
                } else {
                    format!("2026-10-{next_day:02}")
                },
                "2026-10-01T00:00:00Z"
            ],
        )
        .unwrap();
    }
    tx.commit().unwrap();

    let started = Instant::now();
    let range = store.calendar_range("2026-10-01", "2026-10-31").unwrap();
    let elapsed = started.elapsed();
    assert_eq!(range.unscheduled_tasks.len(), 10_000);
    assert_eq!(range.due_markers.len(), 10_000);
    assert_eq!(range.events.len(), 1_000);
    assert!(
        elapsed < Duration::from_secs(5),
        "large planner month loaded in {elapsed:?}, over the five-second acceptance budget"
    );
}

#[test]
fn ical_import_keeps_exdates_and_links_recurrence_id_overrides_to_the_series() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:s1\r\nDTSTART:20260401T090000Z\r\nDTEND:20260401T100000Z\r\n\
        SUMMARY:Daily\r\nRRULE:FREQ=DAILY\r\nEXDATE:20260402T090000Z\r\nEND:VEVENT\r\n\
        BEGIN:VEVENT\r\nUID:s1\r\nRECURRENCE-ID:20260403T090000Z\r\nDTSTART:20260403T110000Z\r\n\
        DTEND:20260403T120000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\n\
        BEGIN:VEVENT\r\nUID:s1\r\nRECURRENCE-ID:20260404T090000Z\r\nDTSTART:20260404T090000Z\r\n\
        DTEND:20260404T100000Z\r\nSUMMARY:Dropped\r\nSTATUS:CANCELLED\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store.preview_ical_import("file", content, "UTC").unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();

    let range = store.calendar_range("2026-04-01", "2026-04-05").unwrap();
    let mut seen = range
        .events
        .iter()
        .map(|item| {
            (
                item.start_value[..10].to_string(),
                item.title.clone(),
                item.start_value[11..16].to_string(),
            )
        })
        .collect::<Vec<_>>();
    seen.sort();
    let expected = [
        ("2026-04-01", "Daily", "09:00"),
        ("2026-04-03", "Moved", "11:00"),
        ("2026-04-05", "Daily", "09:00"),
    ]
    .map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string()));
    assert_eq!(seen, expected);
}

#[test]
fn ical_import_keeps_an_override_standalone_when_its_series_does_not_recur_there() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:s2\r\nDTSTART:20260401T090000Z\r\nDTEND:20260401T100000Z\r\n\
        SUMMARY:Short\r\nRRULE:FREQ=DAILY;COUNT=2\r\nEND:VEVENT\r\n\
        BEGIN:VEVENT\r\nUID:s2\r\nRECURRENCE-ID:20260410T090000Z\r\nDTSTART:20260410T110000Z\r\n\
        DTEND:20260410T120000Z\r\nSUMMARY:Stale\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store.preview_ical_import("file", content, "UTC").unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();

    let range = store.calendar_range("2026-04-10", "2026-04-10").unwrap();
    let titles = range
        .events
        .iter()
        .map(|item| item.title.as_str())
        .collect::<Vec<_>>();
    assert_eq!(titles, ["Stale"]);
}

fn import_all(store: &mut PlannerStore, content: &str) {
    let preview = store.preview_ical_import("file", content, "UTC").unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|candidate| candidate.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();
}

#[test]
fn ical_import_resolves_utc_exdate_and_recurrence_id_in_the_series_timezone() {
    // 17:00 Los Angeles on 2026-04-03 is 2026-04-04T00:00Z: the UTC date is a day later.
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:tz\r\nDTSTART;TZID=America/Los_Angeles:20260401T170000\r\n\
        DTEND;TZID=America/Los_Angeles:20260401T180000\r\nSUMMARY:Daily\r\nRRULE:FREQ=DAILY\r\n\
        EXDATE:20260402T000000Z\r\nEND:VEVENT\r\n\
        BEGIN:VEVENT\r\nUID:tz\r\nRECURRENCE-ID:20260404T000000Z\r\nDTSTART:20260404T020000Z\r\n\
        DTEND:20260404T030000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    import_all(&mut store, content);
    let range = store.calendar_range("2026-04-01", "2026-04-05").unwrap();
    let mut titles = range
        .events
        .iter()
        .map(|item| (item.occurrence_key.clone(), item.title.clone()))
        .collect::<Vec<_>>();
    titles.sort();
    // The UTC EXDATE removes 04-01 (Los Angeles), the UTC override replaces 04-03; neither
    // may land on the next UTC day.
    let daily = titles
        .iter()
        .filter(|(_, title)| title == "Daily")
        .map(|(key, _)| key.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        daily,
        ["2026-04-02", "2026-04-04", "2026-04-05"],
        "{titles:?}"
    );
    assert_eq!(
        titles.iter().filter(|(_, title)| title == "Moved").count(),
        1,
        "{titles:?}"
    );
}

#[test]
fn ical_import_keeps_an_override_standalone_when_a_multi_day_series_only_touches_its_date() {
    // Weekly Mon-Wed all-day series: Tuesday is inside an occurrence but is not a key.
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:md\r\nDTSTART;VALUE=DATE:20260406\r\nDTEND;VALUE=DATE:20260409\r\n\
        SUMMARY:Retreat\r\nRRULE:FREQ=WEEKLY\r\nEND:VEVENT\r\n\
        BEGIN:VEVENT\r\nUID:md\r\nRECURRENCE-ID;VALUE=DATE:20260407\r\nDTSTART;VALUE=DATE:20260407\r\n\
        DTEND;VALUE=DATE:20260408\r\nSUMMARY:Stray\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    import_all(&mut store, content);
    let range = store.calendar_range("2026-04-07", "2026-04-07").unwrap();
    assert!(range.events.iter().any(|item| item.title == "Stray"));
}

#[test]
fn ical_import_links_an_override_to_a_stored_series_in_the_series_timezone() {
    let master = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:db\r\nDTSTART;TZID=America/Los_Angeles:20260401T170000\r\n\
        DTEND;TZID=America/Los_Angeles:20260401T180000\r\nSUMMARY:Daily\r\nRRULE:FREQ=DAILY\r\n\
        END:VEVENT\r\nEND:VCALENDAR\r\n";
    // Only the changed occurrence: 20260404T000000Z is 17:00 on 04-03 in Los Angeles.
    let update = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
        BEGIN:VEVENT\r\nUID:db\r\nRECURRENCE-ID:20260404T000000Z\r\nDTSTART:20260404T020000Z\r\n\
        DTEND:20260404T030000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    import_all(&mut store, master);
    import_all(&mut store, update);
    let range = store.calendar_range("2026-04-02", "2026-04-05").unwrap();
    let daily = range
        .events
        .iter()
        .filter(|item| item.title == "Daily")
        .map(|item| item.occurrence_key.as_str())
        .collect::<Vec<_>>();
    assert!(!daily.contains(&"2026-04-03"), "{daily:?}");
    assert!(daily.contains(&"2026-04-04"), "{daily:?}");
    assert_eq!(
        range
            .events
            .iter()
            .filter(|item| item.title == "Moved")
            .count(),
        1
    );
}

#[test]
fn ical_reimport_links_a_tzid_override_in_the_series_timezone_when_its_dtstart_differs() {
    let master = "BEGIN:VEVENT\r\nUID:re\r\nDTSTART;TZID=America/Los_Angeles:20260401T170000\r\n\
        DTEND;TZID=America/Los_Angeles:20260401T180000\r\nSUMMARY:Daily\r\nRRULE:FREQ=DAILY\r\n\
        END:VEVENT\r\n";
    let first = format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{master}END:VCALENDAR\r\n");
    // Same feed again, now with an override whose RECURRENCE-ID is in the series zone but
    // whose DTSTART is UTC.
    let second = format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{master}\
         BEGIN:VEVENT\r\nUID:re\r\nRECURRENCE-ID;TZID=America/Los_Angeles:20260403T170000\r\n\
         DTSTART:20260404T020000Z\r\nDTEND:20260404T030000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\n\
         END:VCALENDAR\r\n"
    );
    let mut store = in_memory();
    import_all(&mut store, &first);
    import_all(&mut store, &second);
    let range = store.calendar_range("2026-04-02", "2026-04-05").unwrap();
    let daily = range
        .events
        .iter()
        .filter(|item| item.title == "Daily")
        .map(|item| item.occurrence_key.as_str())
        .collect::<Vec<_>>();
    assert!(!daily.contains(&"2026-04-03"), "{daily:?}");
    assert_eq!(
        range
            .events
            .iter()
            .filter(|item| item.title == "Moved")
            .count(),
        1
    );
}

fn export_with_event(
    title: &str,
    description: &str,
    url: Option<&str>,
    participants: &[&str],
) -> String {
    let mut store = in_memory();
    store
        .create_event(CreateEvent {
            title: title.into(),
            description: description.into(),
            location: String::new(),
            meeting_url: url.map(str::to_string),
            participants: participants.iter().map(|p| p.to_string()).collect(),
            epic_id: None,
            color: None,
            all_day: false,
            start_value: "2026-10-13T07:00:00.000Z".into(),
            end_value: "2026-10-13T08:00:00.000Z".into(),
            timezone: "Europe/Zurich".into(),
            recurrence_rule: None,
        })
        .unwrap();
    store.export_ical().unwrap()
}

/// RFC 5545 unfolding: remove each CRLF that is followed by exactly one space or tab.
fn rfc_unfold(content: &str) -> String {
    content.replace("\r\n ", "").replace("\r\n\t", "")
}

fn assert_folded(exported: &str) {
    assert!(exported.ends_with("\r\n"));
    for line in exported.split("\r\n") {
        assert!(line.len() <= 75, "line over 75 octets: {line:?}");
        assert!(
            !line.contains('\r') && !line.contains('\n'),
            "bare CR/LF: {line:?}"
        );
    }
}

#[test]
fn ical_export_folds_long_ascii_lines_and_unfolds_losslessly() {
    let title = "word ".repeat(40).trim().to_string();
    let exported = export_with_event(&title, "", None, &[]);
    assert_folded(&exported);
    assert!(exported.contains("\r\n "));
    assert!(rfc_unfold(&exported).contains(&format!("SUMMARY:{title}\r\n")));
}

#[test]
fn ical_export_never_splits_multibyte_characters_when_folding() {
    for ch in ['é', '日', '😀'] {
        for pad in 0..4 {
            let title = format!("{}{}", "a".repeat(pad), ch.to_string().repeat(60));
            let exported = export_with_event(&title, "", None, &[]);
            assert_folded(&exported);
            assert!(rfc_unfold(&exported).contains(&format!("SUMMARY:{title}\r\n")));
        }
    }
}

#[test]
fn ical_export_normalises_carriage_returns_in_text() {
    let exported = export_with_event("Title", "one\r\ntwo\rthree\nfour", None, &[]);
    assert_folded(&exported);
    assert!(exported.contains("DESCRIPTION:one\\ntwo\\nthree\\nfour\r\n"));
}

#[test]
fn ical_export_cannot_inject_lines_through_url_or_attendee() {
    let exported = export_with_event(
        "Title",
        "",
        Some("https://example.test/\r\nATTENDEE:mailto:evil@example.test"),
        &[
            "a@example.test\r\nDESCRIPTION:injected",
            "b@example.test\nX-EVIL:1",
        ],
    );
    assert_folded(&exported);
    let unfolded = rfc_unfold(&exported);
    for line in unfolded.split("\r\n") {
        assert!(
            !line.starts_with("DESCRIPTION:") && !line.starts_with("X-EVIL"),
            "injected line: {line:?}"
        );
    }
    assert!(
        unfolded.contains("\r\nURL:https://example.test/ATTENDEE:mailto:evil@example.test\r\n")
    );
    assert_eq!(unfolded.matches("\r\nATTENDEE:").count(), 2);
}

#[test]
fn ical_export_roundtrips_folded_text_through_import() {
    let title = "Quarterly planning,review;alignment "
        .repeat(4)
        .trim()
        .to_string()
        + "é日😀end";
    let description = "x".repeat(200) + "\nsecond line";
    let exported = export_with_event(&title, &description, None, &[]);
    assert_folded(&exported);
    let preview = in_memory()
        .preview_ical_import("roundtrip", &exported, "UTC")
        .unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].title, title);
    assert_eq!(preview.candidates[0].event.description, description);
}

#[test]
fn ical_export_never_folds_before_whitespace_and_roundtrips_through_import() {
    // "SUMMARY:" is 8 octets, so 67 chars fill the first line exactly before the space.
    for gap in ["  ", " ", "\t"] {
        let title = format!("{}{gap}b{gap}{}", "a".repeat(67), "c".repeat(70));
        let exported = export_with_event(&title, "", None, &[]);
        assert_folded(&exported);
        assert!(!exported.contains("\r\n  ") && !exported.contains("\r\n \t"));
        assert!(rfc_unfold(&exported).contains(&format!("SUMMARY:{title}\r\n")));
        let preview = in_memory()
            .preview_ical_import("roundtrip", &exported, "UTC")
            .unwrap();
        assert_eq!(preview.candidates[0].title, title.trim());
    }
}

#[test]
fn ical_unfolding_removes_exactly_one_fold_character() {
    let cases = [
        ("\r\n", "\r\n  world and more", "Hello world and more"),
        ("\n", "\n  world and more", "Hello world and more"),
        ("\r\n", "\r\n\t world and more", "Hello world and more"),
        ("\n", "\n\t world and more", "Hello world and more"),
        ("\r\n", "\r\n world and more", "Helloworld and more"),
        ("\n", "\n\tworld and more", "Helloworld and more"),
    ];
    for (eol, fold, expected) in cases {
        let content = format!(
            "BEGIN:VCALENDAR{eol}VERSION:2.0{eol}BEGIN:VEVENT{eol}UID:fold@example.test{eol}DTSTART;VALUE=DATE:20261014{eol}DTEND;VALUE=DATE:20261015{eol}SUMMARY:Fold{eol}DESCRIPTION:Hello{fold}{eol}END:VEVENT{eol}END:VCALENDAR{eol}"
        );
        let preview = in_memory()
            .preview_ical_import("file:fold.ics", &content, "Europe/Zurich")
            .unwrap();
        assert_eq!(
            preview.candidates[0].event.description, expected,
            "fold {fold:?} with eol {eol:?}"
        );
    }
}

#[test]
fn nested_valarm_properties_do_not_override_event_properties() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:alarm@example.com\r\nDTSTART:20261013T090000Z\r\nSUMMARY:S\r\nDESCRIPTION:Real description\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nSUMMARY:Alarm summary\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let store = in_memory();
    let preview = store
        .preview_ical_import("file:alarm.ics", content, "UTC")
        .unwrap();
    assert_eq!(preview.candidates[0].event.title, "S");
    assert_eq!(preview.candidates[0].event.description, "Real description");
}

#[test]
fn validate_ical_accepts_feeds_with_and_without_a_utf8_bom() {
    let ics = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:bom\r\nDTSTART:20261103T090000Z\r\nDTEND:20261103T100000Z\r\nSUMMARY:Working event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    assert_eq!(validate_ical(ics, "UTC").unwrap(), 1);
    assert_eq!(validate_ical(&format!("\u{feff}{ics}"), "UTC").unwrap(), 1);
}

#[test]
fn one_unsupported_recurrence_never_rejects_the_whole_feed() {
    let event = |uid: &str, rule: &str| {
        format!(
            "BEGIN:VEVENT\r\nUID:{uid}\r\nDTSTART:20261103T090000Z\r\nDTEND:20261103T100000Z\r\nSUMMARY:{uid}\r\n{rule}END:VEVENT\r\n"
        )
    };
    let wrap =
        |events: String| format!("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n{events}END:VCALENDAR\r\n");
    // YEARLY and COUNT are supported now.
    for rule in ["RRULE:FREQ=YEARLY\r\n", "RRULE:FREQ=WEEKLY;COUNT=3\r\n"] {
        assert_eq!(
            validate_ical(&wrap(event("a", rule)), "UTC").unwrap(),
            1,
            "{rule}"
        );
    }
    // An invalid rule keeps its first event and does not hide other events.
    let feed = wrap(
        event("good", "")
            + &event("bad", "RRULE:FREQ=DAILY;BYSETPOS=0\r\n")
            + &event("yearly", "RRULE:FREQ=YEARLY\r\n"),
    );
    assert_eq!(validate_ical(&feed, "UTC").unwrap(), 3);
    let store = in_memory();
    let preview = store.preview_ical_import("feed", &feed, "UTC").unwrap();
    let mut uids = preview
        .candidates
        .iter()
        .map(|c| c.source_uid.as_str())
        .collect::<Vec<_>>();
    uids.sort();
    assert_eq!(uids, vec!["bad", "good", "yearly"]);
    assert!(
        preview
            .warnings
            .iter()
            .any(|warning| warning.contains("recurrence"))
    );
    let occurrences =
        overlay_occurrences(&feed, "s", "S", None, "2026-11-03", "2026-11-03", "UTC").unwrap();
    assert_eq!(occurrences.len(), 3);
}

#[test]
fn dst_gap_recurring_event_does_not_fail_the_calendar_range() {
    let mut store = PlannerStore::in_memory().unwrap();
    let make = |title: &str, start: &str, end: &str, rule: Option<&str>| CreateEvent {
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
        recurrence_rule: rule.map(Into::into),
    };
    store
        .create_event(make(
            "Gap",
            "2026-03-27T01:30:00.000Z",
            "2026-03-27T02:00:00.000Z",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    store
        .create_event(make(
            "Other",
            "2026-03-27T08:00:00.000Z",
            "2026-03-27T09:00:00.000Z",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    let range = store.calendar_range("2026-03-23", "2026-04-02").unwrap();
    let count = |title: &str| {
        range
            .events
            .iter()
            .filter(|event| event.title == title)
            .count()
    };
    assert_eq!(count("Gap"), 7);
    assert_eq!(count("Other"), 7);
    let gap_day = range
        .events
        .iter()
        .find(|event| event.title == "Gap" && event.start_value.starts_with("2026-03-29"))
        .unwrap();
    assert_eq!(gap_day.start_value, "2026-03-29T01:30:00.000Z");
    assert_eq!(gap_day.end_value, "2026-03-29T02:00:00.000Z");

    // A corrupt stored event is skipped; the other events are still returned.
    store
        .conn
        .execute(
            "UPDATE events SET timezone = 'Not/AZone' WHERE title = 'Gap'",
            [],
        )
        .unwrap();
    let range = store.calendar_range("2026-03-23", "2026-04-02").unwrap();
    assert_eq!(range.events.iter().filter(|e| e.title == "Gap").count(), 0);
    assert_eq!(
        range.events.iter().filter(|e| e.title == "Other").count(),
        7
    );
}

#[test]
fn activity_records_actor_field_changes_and_readable_text() {
    let mut store = in_memory();
    store
        .set_activity_context("agent", Some("claude-code"))
        .unwrap();
    let created = task(&mut store, None, None, "Write docs");
    let updated = store
        .update_task(
            &created.id,
            UpdateTask {
                expected_revision: created.revision,
                title: Some("Write the docs".into()),
                description: None,
                due_date: Some("2026-12-01".into()),
                clear_due_date: false,
                estimate_minutes: None,
                clear_estimate: false,
                recurrence_rule: None,
                clear_recurrence: false,
            },
        )
        .unwrap();
    store.set_activity_context("app", None).unwrap();
    let moved = store
        .move_task(
            &updated.id,
            MoveTask {
                expected_revision: updated.revision,
                epic_id: None,
                parent_id: None,
                status: TaskStatus::Blocked,
                position: 1024,
                before_id: None,
            },
        )
        .unwrap();

    let log = store.activity("task", &created.id).unwrap();
    assert_eq!(log.len(), 3);
    assert_eq!(log[0].source.as_deref(), Some("agent"));
    assert_eq!(log[0].actor.as_deref(), Some("claude-code"));
    assert!(
        log[0].changes.is_empty(),
        "creation carries the full snapshot instead"
    );

    let edit = &log[1];
    assert_eq!(
        edit.summary,
        "Updated task \"Write the docs\": due_date, title"
    );
    let fields: Vec<_> = edit.changes.iter().map(|c| c.field.as_str()).collect();
    assert_eq!(fields, ["due_date", "title"]);
    assert_eq!(edit.changes[1].from, Some(serde_json::json!("Write docs")));
    assert_eq!(
        edit.changes[1].to,
        Some(serde_json::json!("Write the docs"))
    );
    assert_eq!(edit.changes[0].from, None);
    assert_eq!(edit.changes[0].to, Some(serde_json::json!("2026-12-01")));

    let transition = &log[2];
    assert_eq!(transition.source.as_deref(), Some("app"));
    assert_eq!(transition.actor, None);
    let status = transition
        .changes
        .iter()
        .find(|c| c.field == "status")
        .unwrap();
    assert_eq!(status.from, Some(serde_json::json!("new")));
    assert_eq!(status.to, Some(serde_json::json!("blocked")));
    assert_eq!(moved.status, TaskStatus::Blocked);
    assert!(transition.text.contains("| app |"));
    assert!(transition.text.contains("status: \"new\" -> \"blocked\""));
    assert!(log[0].text.contains("| agent:claude-code |"));
    assert!(
        !transition
            .changes
            .iter()
            .any(|c| c.field == "revision" || c.field == "updated_at")
    );
}

#[test]
fn cascaded_session_cancellation_explains_why() {
    let mut store = in_memory();
    let parent = task(&mut store, None, None, "Plan trip");
    let session = store
        .create_work_session(CreateWorkSession {
            task_id: parent.id.clone(),
            all_day: true,
            start_value: "2999-01-01".into(),
            end_value: "2999-01-02".into(),
            timezone: "UTC".into(),
        })
        .unwrap();
    store
        .complete_task(
            &parent.id,
            parent.revision,
            false,
            FutureSessionPolicy::Cancel,
        )
        .unwrap();
    let log = store.activity("work_session", &session.id).unwrap();
    let cancelled = log.iter().find(|e| e.action == "cancelled").unwrap();
    assert!(cancelled.reason.as_deref().unwrap().contains(&parent.id));
    assert_eq!(cancelled.changes[0].field, "state");
    assert!(cancelled.text.contains("reason: task"));
    let done = store.activity("task", &parent.id).unwrap();
    assert!(done.last().unwrap().summary.contains("status New -> done"));
}

#[test]
fn legacy_activity_rows_stay_readable_with_derived_changes() {
    let mut store = in_memory();
    let t = task(&mut store, None, None, "Old");
    // A row as written by schema v2: no source, actor, reason or stored changes.
    store
        .conn
        .execute(
            "INSERT INTO activity(entity_kind, entity_id, occurred_at, action, summary, before_json, after_json)
             VALUES ('task', ?1, '2026-01-01T00:00:00.000Z', 'updated', 'Updated task',
                     '{\"title\":\"A\",\"revision\":1}', '{\"title\":\"B\",\"revision\":2}')",
            [&t.id],
        )
        .unwrap();
    let legacy = store.activity("task", &t.id).unwrap().pop().unwrap();
    assert_eq!(legacy.source, None);
    assert_eq!(legacy.changes.len(), 1);
    assert_eq!(legacy.changes[0].field, "title");
    assert!(legacy.text.contains("| unknown |"));
}

#[test]
fn workspace_source_and_actor_reach_planner_activity() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(dir.path())
        .unwrap()
        .with_source(crate::history::Source::Agent);
    ws.set_actor("claude-code");
    let created = ws
        .planner
        .create_task(CreateTask {
            epic_id: None,
            parent_id: None,
            title: "From agent".into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap();
    let entry = ws.planner.activity("task", &created.id).unwrap().remove(0);
    assert_eq!(entry.source.as_deref(), Some("agent"));
    assert_eq!(entry.actor.as_deref(), Some("claude-code"));
}

#[test]
fn newer_schema_has_typed_unavailability_and_never_offers_rollback() {
    let dir = tempfile::tempdir().unwrap();
    drop(PlannerStore::open(dir.path()).unwrap());
    let database = dir.path().join(".mosaic/planner.sqlite3");
    fs::copy(&database, dir.path().join(".mosaic/planner-backup.sqlite3")).unwrap();
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.pragma_update(None, "user_version", SCHEMA_VERSION + 1)
        .unwrap();
    drop(conn);
    let ws = Workspace::open(dir.path()).unwrap();
    let failure = ws.planner.unavailable().unwrap();
    assert_eq!(failure.code, "planner_newer_schema");
    assert!(!failure.can_restore);
    ws.files.create("note.md", "saved").unwrap();
    ws.files.write("note.md", "updated", None).unwrap();
    assert_eq!(
        ws.files.read("note.md").unwrap().content.as_deref(),
        Some("updated")
    );
    assert!(ws.planner.summary().is_err());
}

fn agent_task() -> CreateTask {
    CreateTask {
        epic_id: None,
        parent_id: None,
        title: "From agent".into(),
        description: String::new(),
        status: TaskStatus::New,
        due_date: None,
        estimate_minutes: None,
        recurrence_rule: None,
    }
}

#[test]
fn an_allowlist_without_the_planner_scope_refuses_planner_writes() {
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    let existing = app.planner.create_task(agent_task()).unwrap();
    // The allowlist before the source, to check the order doesn't matter.
    let agent = Workspace::open(dir.path())
        .unwrap()
        .with_change_allowlist(vec!["Daily".into()])
        .with_source(crate::history::Source::Agent);
    let denied = |r: Result<PlannerTask>| match r {
        Err(Error::Denied(m)) => assert!(m.contains("planner:"), "{m}"),
        other => panic!("expected a refusal, got {other:?}"),
    };
    denied(agent.planner.create_task(agent_task()));
    denied(agent.planner.archive_task(&existing.id, existing.revision));
    denied(agent.planner.complete_task(
        &existing.id,
        existing.revision,
        true,
        FutureSessionPolicy::Keep,
    ));
    assert!(matches!(
        agent.planner.create_epic(CreateEpic {
            title: "E".into(),
            description: String::new(),
            color: "#5b8def".into(),
        }),
        Err(Error::Denied(_))
    ));
    assert!(matches!(
        agent.planner.cancel_work_session("missing", 1),
        Err(Error::Denied(_))
    ));
    assert!(matches!(
        agent.planner.trash_event("missing", 1),
        Err(Error::Denied(_))
    ));
    // Reads still work, and nothing changed.
    let tasks = agent.planner.tasks(true, true).unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].revision, existing.revision);

    // `planner:` lets the agent write; the app is never restricted.
    let allowed = Workspace::open(dir.path())
        .unwrap()
        .with_source(crate::history::Source::Agent)
        .with_change_allowlist(vec!["Daily".into(), "Planner:".into()]);
    allowed.planner.create_task(agent_task()).unwrap();
    let app = Workspace::open(dir.path())
        .unwrap()
        .with_change_allowlist(vec!["Daily".into()]);
    app.planner.create_task(agent_task()).unwrap();
}

/// Every planner method that isn't a known read must go through `write_store`, so a new write
/// (a later MCP slice) is covered by the `--may-change` check without anyone remembering it.
#[test]
fn every_planner_write_goes_through_write_store() {
    const READS: &[&str] = &[
        "open",
        "unavailable",
        "tasks",
        "epics",
        "todos",
        "todo_sections",
        "work_sessions",
        "task_spans",
        "events",
        "calendar_range",
        "preview_ical_import",
        "export_ical",
        "export_json",
        "export_csv",
        "summary",
        "activity",
        "activity_page",
        "export_snapshot",
        "sync_accounts",
        "sync_calendars",
        "sync_has_outbound_work",
        "sync_outbound_accounts",
        "sync_event_info",
        "sync_event_infos",
        "sync_log",
        "sync_conflicts",
        "board_columns",
    ];
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/planner");
    let mut checked = 0;
    for file in fs::read_dir(&dir).unwrap() {
        let path = file.unwrap().path();
        let text = fs::read_to_string(&path).unwrap();
        let mut rest = text.as_str();
        while let Some(start) = rest.find("\nimpl PlannerService {") {
            let after = &rest[start + 1..];
            let end = after.find("\n}\n").unwrap();
            let block = &after[..end];
            for method in block.split("\n    pub fn ").skip(1) {
                let name = method.split(['(', '<']).next().unwrap();
                let body = method.split("\n    }").next().unwrap();
                if READS.contains(&name) {
                    assert!(
                        !body.contains("write_store"),
                        "{name} in {path:?} is listed as a read"
                    );
                } else if body.contains("self.store()") || body.contains("self.write_store()") {
                    assert!(
                        body.contains("self.write_store()"),
                        "{name} in {path:?} writes the planner without write_store; add it to READS only if it never changes anything"
                    );
                    checked += 1;
                }
            }
            rest = &after[end..];
        }
    }
    assert!(checked >= 24, "found only {checked} planner writes");
}

#[test]
fn activity_pages_newest_first_and_exports_repeat_at_a_fixed_time() {
    let mut store = in_memory();
    let first = epic(&mut store, "One");
    let second = epic(&mut store, "Two");
    let item = task(&mut store, Some(first.id.clone()), None, "T");
    store.archive_epic(&second.id, second.revision).unwrap();

    let all = store.activity_page(None, None, None, 10).unwrap();
    let kinds: Vec<_> = all.iter().map(|e| e.entity_kind.as_str()).collect();
    assert_eq!(kinds, ["epic", "task", "epic", "epic"]);
    assert!(all.windows(2).all(|w| w[0].id > w[1].id), "newest first");
    let page = store.activity_page(None, None, Some(all[1].id), 2).unwrap();
    assert_eq!(page, all[2..4]);
    let epics = store.activity_page(Some("epic"), None, None, 10).unwrap();
    assert_eq!(epics.len(), 3);
    let one = store
        .activity_page(Some("task"), Some(&item.id), None, 10)
        .unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].action, "created");
    assert!(matches!(
        store.activity_page(None, Some(&item.id), None, 10),
        Err(Error::Invalid(_))
    ));

    let at = "2026-11-19T10:00:00.000Z";
    let json = store.export_json_at(at).unwrap();
    assert_eq!(json, store.export_json_at(at).unwrap());
    let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(parsed["exported_at"], at);
    assert_eq!(parsed["epics"].as_array().unwrap().len(), 2);
}

fn zurich_event(start: &str, end: &str, rule: Option<&str>) -> CreateEvent {
    CreateEvent {
        title: "Standup".into(),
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
        recurrence_rule: rule.map(Into::into),
    }
}

#[test]
fn an_occurrence_moved_to_another_day_shows_there_under_its_original_key() {
    let mut store = in_memory();
    let series = store
        .create_event(zurich_event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T07:30:00Z",
            Some("FREQ=DAILY;UNTIL=20260412"),
        ))
        .unwrap();
    // Move Tuesday's occurrence to Friday afternoon.
    let mut moved = zurich_event("2026-04-10T12:00:00Z", "2026-04-10T12:30:00Z", None);
    moved.title = "Moved standup".into();
    store
        .replace_event_occurrence(&series.id, series.revision, "2026-04-07", moved)
        .unwrap();

    let friday = store.calendar_range("2026-04-10", "2026-04-10").unwrap();
    let shown = friday
        .events
        .iter()
        .find(|item| item.title == "Moved standup")
        .expect("the moved occurrence shows on its new day");
    assert_eq!(shown.series_id, series.id);
    assert_eq!(shown.occurrence_key, "2026-04-07");
    assert!(shown.recurring);
    assert_eq!(
        friday
            .events
            .iter()
            .filter(|item| item.title == "Standup")
            .count(),
        1,
        "Friday's own occurrence stays"
    );
    let tuesday = store.calendar_range("2026-04-07", "2026-04-07").unwrap();
    assert!(tuesday.events.is_empty(), "{:?}", tuesday.events);

    // The key the calendar shows edits and cancels that same occurrence.
    let series = store.list_events(false, false).unwrap().remove(0);
    let mut again = zurich_event("2026-04-11T12:00:00Z", "2026-04-11T12:30:00Z", None);
    again.title = "Moved again".into();
    store
        .replace_event_occurrence(&series.id, series.revision, &shown.occurrence_key, again)
        .unwrap();
    let week = store.calendar_range("2026-04-06", "2026-04-12").unwrap();
    assert!(!week.events.iter().any(|item| item.title == "Moved standup"));
    let again = week
        .events
        .iter()
        .find(|item| item.title == "Moved again")
        .unwrap();
    assert_eq!(again.occurrence_key, "2026-04-07");
    assert_eq!(week.events.len(), 7);

    let series = store.list_events(false, false).unwrap().remove(0);
    store
        .cancel_event_occurrence(&series.id, series.revision, &again.occurrence_key)
        .unwrap();
    let week = store.calendar_range("2026-04-06", "2026-04-12").unwrap();
    assert_eq!(week.events.len(), 6);
    assert!(week.events.iter().all(|item| item.title == "Standup"));
}

#[test]
fn a_replacement_disappears_with_the_occurrence_it_replaced() {
    let mut store = in_memory();
    let series = store
        .create_event(zurich_event(
            "2026-04-06T07:00:00Z",
            "2026-04-06T07:30:00Z",
            Some("FREQ=DAILY;UNTIL=20260412"),
        ))
        .unwrap();
    let mut moved = zurich_event("2026-04-10T12:00:00Z", "2026-04-10T12:30:00Z", None);
    moved.title = "Moved standup".into();
    store
        .replace_event_occurrence(&series.id, series.revision, "2026-04-07", moved)
        .unwrap();
    // The series no longer has a Tuesday occurrence, so nothing is replaced any more.
    let series = store.list_events(false, false).unwrap().remove(0);
    store
        .update_event(
            &series.id,
            UpdateEvent {
                expected_revision: series.revision,
                title: series.title.clone(),
                description: String::new(),
                location: String::new(),
                meeting_url: None,
                participants: vec![],
                epic_id: None,
                color: None,
                all_day: false,
                start_value: series.start_value.clone(),
                end_value: series.end_value.clone(),
                timezone: series.timezone.clone(),
                recurrence_rule: Some("FREQ=WEEKLY;BYDAY=MO,WE,TH,FR,SA,SU;UNTIL=20260412".into()),
            },
        )
        .unwrap();
    let friday = store.calendar_range("2026-04-10", "2026-04-10").unwrap();
    assert!(
        !friday
            .events
            .iter()
            .any(|item| item.title == "Moved standup")
    );
}

#[test]
fn a_task_cannot_be_restored_while_its_epic_or_parent_is_hidden() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Plan");
    let task_in_epic = task(&mut store, Some(epic.id.clone()), None, "In epic");
    let task_in_epic = store
        .archive_task(&task_in_epic.id, task_in_epic.revision)
        .unwrap();
    let archived_epic = store.archive_epic(&epic.id, epic.revision).unwrap();
    assert_refused_placement(&mut store, "restore the epic first", |store| {
        store.restore_task(&task_in_epic.id, task_in_epic.revision)
    });
    let trashed_epic = store.trash_epic(&epic.id, archived_epic.revision).unwrap();
    assert_refused_placement(&mut store, "restore the epic first", |store| {
        store.restore_task(&task_in_epic.id, task_in_epic.revision)
    });
    store.restore_epic(&epic.id, trashed_epic.revision).unwrap();
    let restored = store
        .restore_task(&task_in_epic.id, task_in_epic.revision)
        .unwrap();
    assert!(restored.archived_at.is_none());
    assert!(
        store
            .list_tasks(false, false)
            .unwrap()
            .iter()
            .any(|task| task.id == restored.id)
    );

    let grandparent = task(&mut store, None, None, "Grandparent");
    let parent = task(&mut store, None, Some(grandparent.id.clone()), "Parent");
    let child = task(&mut store, None, Some(parent.id.clone()), "Child");
    let child = store.archive_task(&child.id, child.revision).unwrap();
    let child = store.trash_task(&child.id, child.revision).unwrap();
    let grandparent = store
        .archive_task(&grandparent.id, grandparent.revision)
        .unwrap();
    // The direct parent is active but sits under an archived task.
    assert_refused_placement(&mut store, "restore that task first", |store| {
        store.restore_task(&child.id, child.revision)
    });
    let unchanged = store
        .list_tasks(true, true)
        .unwrap()
        .into_iter()
        .find(|task| task.id == child.id)
        .unwrap();
    assert_eq!(unchanged.revision, child.revision);
    assert!(unchanged.trashed_at.is_some());
    store
        .restore_task(&grandparent.id, grandparent.revision)
        .unwrap();
    let child = store.restore_task(&child.id, child.revision).unwrap();
    assert!(child.archived_at.is_none() && child.trashed_at.is_none());
}

#[test]
fn work_sessions_need_a_known_timezone_and_end_before_midnight_on_their_day() {
    let mut store = in_memory();
    let task = task(&mut store, None, None, "Write");
    for timezone in ["GMT+2", "Mars/Olympus"] {
        let mut input = session_on(&task.id);
        input.timezone = timezone.into();
        assert!(
            matches!(store.create_work_session(input), Err(Error::Invalid(message)) if message.contains("timezone")),
            "{timezone}"
        );
    }
    let session = store
        .create_work_session(CreateWorkSession {
            task_id: task.id.clone(),
            all_day: false,
            start_value: "2026-04-06T22:00:00+02:00".into(),
            end_value: "2026-04-07T00:00:00+02:00".into(),
            timezone: "Europe/Zurich".into(),
        })
        .unwrap();
    assert!(matches!(
        store.update_work_session(
            &session.id,
            UpdateWorkSession {
                expected_revision: session.revision,
                all_day: false,
                start_value: session.start_value.clone(),
                end_value: session.end_value.clone(),
                timezone: "GMT+2".into(),
            },
        ),
        Err(Error::Invalid(_))
    ));
    let monday = store.calendar_range("2026-04-06", "2026-04-06").unwrap();
    assert_eq!(monday.work_sessions.len(), 1);
    let tuesday = store.calendar_range("2026-04-07", "2026-04-07").unwrap();
    assert!(
        tuesday.work_sessions.is_empty(),
        "a session ending at local midnight belongs to the day before"
    );
}

#[test]
fn ical_export_writes_a_utc_until_for_timed_series_and_a_date_for_all_day_ones() {
    let mut store = in_memory();
    store
        .create_event(zurich_event(
            "2026-03-27T08:00:00Z",
            "2026-03-27T09:00:00Z",
            Some("FREQ=DAILY;UNTIL=20260331"),
        ))
        .unwrap();
    let mut all_day = zurich_event(
        "2026-03-27",
        "2026-03-28",
        Some("FREQ=DAILY;UNTIL=20260331"),
    );
    all_day.all_day = true;
    all_day.title = "Holiday".into();
    store.create_event(all_day).unwrap();
    let exported = rfc_unfold(&store.export_ical().unwrap());
    let rules = exported
        .split("\r\n")
        .filter(|line| line.starts_with("RRULE:"))
        .collect::<Vec<_>>();
    // 23:59:59 on 2026-03-31 in Zurich (CEST) is 21:59:59 UTC.
    assert!(
        rules.contains(&"RRULE:FREQ=DAILY;UNTIL=20260331T215959Z"),
        "{rules:?}"
    );
    assert!(
        rules.contains(&"RRULE:FREQ=DAILY;UNTIL=20260331"),
        "{rules:?}"
    );

    // The exported series ends on the same day after a round trip.
    let mut copy = in_memory();
    import_all(&mut copy, &exported);
    let last = copy.calendar_range("2026-03-31", "2026-03-31").unwrap();
    assert_eq!(last.events.len(), 2, "{:?}", last.events);
    let after = copy.calendar_range("2026-04-01", "2026-04-01").unwrap();
    assert!(after.events.is_empty(), "{:?}", after.events);
}

const REIMPORT_MASTER: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
    BEGIN:VEVENT\r\nUID:ov\r\nDTSTART:20260401T090000Z\r\nDTEND:20260401T100000Z\r\n\
    SUMMARY:Daily\r\nRRULE:FREQ=DAILY\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
const REIMPORT_OVERRIDE: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n\
    BEGIN:VEVENT\r\nUID:ov\r\nRECURRENCE-ID:20260403T090000Z\r\nDTSTART:20260403T110000Z\r\n\
    DTEND:20260403T120000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

fn exception_of(store: &PlannerStore, series_id: &str) -> Vec<(String, String, Option<String>)> {
    let mut stmt = store
        .conn
        .prepare(
            "SELECT occurrence_key, action, replacement_event_id FROM event_exceptions
             WHERE series_id = ?1 ORDER BY occurrence_key",
        )
        .unwrap();
    stmt.query_map([series_id], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    })
    .unwrap()
    .collect::<std::result::Result<_, _>>()
    .unwrap()
}

#[test]
fn an_imported_override_bumps_its_series_and_never_overwrites_a_users_exception() {
    let mut store = in_memory();
    import_all(&mut store, REIMPORT_MASTER);
    let series = store.list_events(false, false).unwrap().remove(0);
    import_all(&mut store, REIMPORT_OVERRIDE);
    let linked = store.list_events(false, false).unwrap().remove(0);
    assert_eq!(linked.id, series.id);
    assert_eq!(linked.revision, series.revision + 1);
    let history = store.activity("event", &series.id).unwrap();
    assert!(
        history
            .iter()
            .any(|entry| entry.action == "occurrence-replaced"),
        "{history:?}"
    );
    assert_eq!(exception_of(&store, &series.id).len(), 1);

    // The user cancelled the occurrence before the feed's override arrives.
    let mut store = in_memory();
    import_all(&mut store, REIMPORT_MASTER);
    let series = store.list_events(false, false).unwrap().remove(0);
    let series = store
        .cancel_event_occurrence(&series.id, series.revision, "2026-04-03")
        .unwrap();
    let before = exception_of(&store, &series.id);
    import_all(&mut store, REIMPORT_OVERRIDE);
    assert_eq!(exception_of(&store, &series.id), before);
    let events = store.list_events(false, false).unwrap();
    let kept = events.iter().find(|event| event.id == series.id).unwrap();
    assert_eq!(kept.revision, series.revision);
    // The override isn't lost: it stays a standalone event, as when it can't be linked.
    let day = store.calendar_range("2026-04-03", "2026-04-03").unwrap();
    let titles = day
        .events
        .iter()
        .map(|item| item.title.as_str())
        .collect::<Vec<_>>();
    assert_eq!(titles, ["Moved"]);
    assert_ne!(day.events[0].series_id, series.id);
}

#[test]
fn planner_writes_take_the_write_lock_when_they_begin() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = PlannerStore::open(dir.path()).unwrap();
    let other = rusqlite::Connection::open(dir.path().join(".mosaic/planner.sqlite3")).unwrap();
    other.busy_timeout(Duration::ZERO).unwrap();
    let tx = write_transaction(&mut store.conn).unwrap();
    let error = other.execute_batch("BEGIN IMMEDIATE").unwrap_err();
    assert_eq!(
        error.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy)
    );
    drop(tx);
    other.execute_batch("BEGIN IMMEDIATE; ROLLBACK").unwrap();

    // Every planner write goes through `write_transaction`, never a deferred transaction.
    let source = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/planner");
    for file in ["tasks.rs", "epics.rs", "calendar.rs", "ical.rs", "todos.rs"] {
        let text = fs::read_to_string(source.join(file)).unwrap();
        assert!(
            !text.contains(".transaction()"),
            "{file} opens a deferred transaction"
        );
    }
}

fn free_todo(store: &mut PlannerStore, title: &str) -> Todo {
    store
        .create_todo(CreateTodo {
            title: title.into(),
            task_id: None,
            section_id: None,
        })
        .unwrap()
}

#[test]
fn todos_hold_free_text_and_board_tasks_in_order() {
    let mut store = in_memory();
    let board_task = task(&mut store, None, None, "Board task");
    let first = free_todo(&mut store, "  Call the bank ");
    assert_eq!(first.title, "Call the bank");
    let linked = store
        .create_todo(CreateTodo {
            title: String::new(),
            task_id: Some(board_task.id.clone()),
            section_id: None,
        })
        .unwrap();
    assert_eq!(linked.title, "");
    assert!(linked.position > first.position);
    let duplicate = store.create_todo(CreateTodo {
        title: String::new(),
        task_id: Some(board_task.id.clone()),
        section_id: None,
    });
    assert!(duplicate.unwrap_err().to_string().contains("already"));
    assert!(
        store
            .create_todo(CreateTodo {
                title: "  ".into(),
                task_id: None,
                section_id: None,
            })
            .is_err()
    );
    assert!(
        store
            .create_todo(CreateTodo {
                title: "Both".into(),
                task_id: Some(board_task.id.clone()),
                section_id: None,
            })
            .is_err()
    );
    assert!(
        store
            .create_todo(CreateTodo {
                title: String::new(),
                task_id: Some("missing".into()),
                section_id: None,
            })
            .is_err()
    );

    let done = store
        .update_todo(
            &first.id,
            UpdateTodo {
                expected_revision: first.revision,
                title: Some("Call the bank today".into()),
                done: Some(true),
            },
        )
        .unwrap();
    assert_eq!(done.title, "Call the bank today");
    assert!(done.completed_at.is_some());
    assert_eq!(done.revision, first.revision + 1);
    // Stale revisions and renaming a task's to-do are refused.
    assert!(
        store
            .update_todo(
                &first.id,
                UpdateTodo {
                    expected_revision: first.revision,
                    title: None,
                    done: Some(false),
                },
            )
            .is_err()
    );
    assert!(
        store
            .update_todo(
                &linked.id,
                UpdateTodo {
                    expected_revision: linked.revision,
                    title: Some("Renamed".into()),
                    done: None,
                },
            )
            .is_err()
    );
    // Ticking a task's to-do leaves the task as it was.
    store
        .update_todo(
            &linked.id,
            UpdateTodo {
                expected_revision: linked.revision,
                title: None,
                done: Some(true),
            },
        )
        .unwrap();
    assert_eq!(
        store.list_tasks(false, false).unwrap()[0].status,
        TaskStatus::New
    );

    let third = free_todo(&mut store, "Third");
    let reordered = store
        .move_todo(&third.id, third.revision, Some(&first.id))
        .unwrap();
    let ids: Vec<_> = reordered.iter().map(|todo| todo.id.as_str()).collect();
    assert_eq!(
        ids,
        [third.id.as_str(), first.id.as_str(), linked.id.as_str()]
    );
    let positions: Vec<_> = reordered.iter().map(|todo| todo.position).collect();
    assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
    let moved = reordered[0].clone();
    let to_end = store.move_todo(&moved.id, moved.revision, None).unwrap();
    assert_eq!(to_end.last().unwrap().id, third.id);

    assert_eq!(store.clear_completed_todos().unwrap(), 2);
    let left = store.list_todos().unwrap();
    assert_eq!(left.len(), 1);
    store.delete_todo(&left[0].id, left[0].revision).unwrap();
    assert!(store.list_todos().unwrap().is_empty());
    assert_eq!(store.list_tasks(false, false).unwrap().len(), 1);
}

#[test]
fn hidden_tasks_cannot_be_added_and_removed_tasks_take_their_todo_along() {
    let mut store = in_memory();
    let archived = task(&mut store, None, None, "Archived");
    let archived = store.archive_task(&archived.id, archived.revision).unwrap();
    let refused = store.create_todo(CreateTodo {
        title: String::new(),
        task_id: Some(archived.id.clone()),
        section_id: None,
    });
    assert!(refused.unwrap_err().to_string().contains("restore"));

    let kept = task(&mut store, None, None, "Kept");
    store
        .create_todo(CreateTodo {
            title: String::new(),
            task_id: Some(kept.id.clone()),
            section_id: None,
        })
        .unwrap();
    // Foreign keys are on, so a task row that is removed (as the v2 migration does) takes its
    // to-do with it instead of leaving it pointing nowhere.
    store
        .conn
        .execute("DELETE FROM tasks WHERE id = ?1", [&kept.id])
        .unwrap();
    assert!(store.list_todos().unwrap().is_empty());
}

#[test]
fn a_version_3_planner_gains_an_empty_todo_list() {
    let dir = tempfile::tempdir().unwrap();
    drop(PlannerStore::open(dir.path()).unwrap());
    let database = dir.path().join(".mosaic/planner.sqlite3");
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.execute_batch(
        "DROP TABLE task_dependencies; ALTER TABLE tasks DROP COLUMN recurrence_rule;
         ALTER TABLE tasks DROP COLUMN repeated_as;
         DROP TABLE todos; DROP TABLE todo_sections; PRAGMA user_version = 3;
         DROP INDEX tasks_remind_at; ALTER TABLE tasks DROP COLUMN remind_at;
         UPDATE planner_meta SET schema_version = 3;",
    )
    .unwrap();
    drop(conn);
    let mut store = PlannerStore::open(dir.path()).unwrap();
    assert_eq!(store.summary().unwrap().schema_version, SCHEMA_VERSION);
    assert!(store.list_todos().unwrap().is_empty());
    free_todo(&mut store, "Works after migration");
    assert!(dir.path().join(".mosaic/planner-backup.sqlite3").exists());
}

#[test]
fn a_version_4_planner_keeps_its_tasks_and_todos_without_reminders() {
    let dir = tempfile::tempdir().unwrap();
    {
        let mut store = PlannerStore::open(dir.path()).unwrap();
        let kept = task(&mut store, None, None, "Kept task");
        store
            .create_todo(CreateTodo {
                title: String::new(),
                task_id: Some(kept.id),
                section_id: None,
            })
            .unwrap();
        free_todo(&mut store, "Kept to-do");
    }
    // Turn the database back into schema 4: no reminder columns or todo sections.
    let database = dir.path().join(".mosaic/planner.sqlite3");
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.execute_batch(
        "DROP TABLE task_dependencies; ALTER TABLE tasks DROP COLUMN recurrence_rule;
         ALTER TABLE tasks DROP COLUMN repeated_as;
         DROP INDEX todos_section; ALTER TABLE todos DROP COLUMN section_id;
         DROP TABLE todo_sections;
         DROP INDEX tasks_remind_at; DROP INDEX todos_remind_at;
         ALTER TABLE tasks DROP COLUMN remind_at; ALTER TABLE todos DROP COLUMN remind_at;
         PRAGMA user_version = 4; UPDATE planner_meta SET schema_version = 4;",
    )
    .unwrap();
    drop(conn);

    let mut store = PlannerStore::open(dir.path()).unwrap();
    assert_eq!(store.summary().unwrap().schema_version, SCHEMA_VERSION);
    let tasks = store.list_tasks(false, false).unwrap();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].title, "Kept task");
    assert_eq!(tasks[0].remind_at, None);
    let todos = store.list_todos().unwrap();
    assert_eq!(todos.len(), 2);
    assert!(todos.iter().all(|todo| todo.remind_at.is_none()));
    // The migrated database takes reminders, and the schema 4 copy is kept as the backup.
    let set = store
        .set_task_reminder(
            &tasks[0].id,
            tasks[0].revision,
            Some("2026-12-10T08:00:00Z"),
        )
        .unwrap();
    assert_eq!(set.remind_at.as_deref(), Some("2026-12-10T08:00:00Z"));
    let backup =
        rusqlite::Connection::open(dir.path().join(".mosaic/planner-backup.sqlite3")).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        4
    );
}

#[test]
fn task_reminders_are_set_in_utc_cleared_and_recorded() {
    let mut store = in_memory();
    let created = task(&mut store, None, None, "Call the bank");
    assert_eq!(created.remind_at, None);
    let revision_before = store.summary().unwrap().revision;

    let set = store
        .set_task_reminder(
            &created.id,
            created.revision,
            Some("2026-12-10T09:30:00+01:00"),
        )
        .unwrap();
    assert_eq!(set.remind_at.as_deref(), Some("2026-12-10T08:30:00Z"));
    assert_eq!(set.revision, created.revision + 1);
    assert!(store.summary().unwrap().revision > revision_before);

    // A stale revision is a conflict; a time that isn't RFC 3339 is refused before anything changes.
    assert!(matches!(
        store.set_task_reminder(&created.id, created.revision, Some("2026-12-11T08:00:00Z")),
        Err(Error::Conflict { .. })
    ));
    for bad in ["tomorrow", "2026-12-10", "2026-12-10T08:00:00"] {
        assert!(
            matches!(
                store.set_task_reminder(&created.id, set.revision, Some(bad)),
                Err(Error::Invalid(_))
            ),
            "{bad}"
        );
    }
    assert!(matches!(
        store.set_task_reminder("missing", 1, None),
        Err(Error::NotFound(_))
    ));

    let cleared = store
        .set_task_reminder(&set.id, set.revision, None)
        .unwrap();
    assert_eq!(cleared.remind_at, None);

    let history = store.activity("task", &created.id).unwrap();
    let last_two: Vec<_> = history[history.len() - 2..]
        .iter()
        .map(|entry| (entry.action.as_str(), entry.summary.as_str()))
        .collect();
    assert_eq!(
        last_two,
        [
            (
                "updated",
                "Set a reminder on task \"Call the bank\" for 2026-12-10T08:30:00Z"
            ),
            (
                "updated",
                "Removed the reminder from task \"Call the bank\""
            ),
        ]
    );
    let change = &history[history.len() - 2].changes;
    assert_eq!(change.len(), 1);
    assert_eq!(change[0].field, "remind_at");
    assert_eq!(
        change[0].to,
        Some(serde_json::json!("2026-12-10T08:30:00Z"))
    );

    // Exports carry the reminder.
    let set = store
        .set_task_reminder(&cleared.id, cleared.revision, Some("2026-12-12T07:00:00Z"))
        .unwrap();
    let json: serde_json::Value = serde_json::from_str(&store.export_json().unwrap()).unwrap();
    assert_eq!(json["tasks"][0]["remind_at"], "2026-12-12T07:00:00Z");
    let csv = store.export_csv().unwrap();
    assert!(csv.lines().next().unwrap().ends_with(",remind_at"));
    assert!(csv.contains(&format!("\"{}\"", set.remind_at.unwrap())));
}

#[test]
fn todo_reminders_are_set_and_cleared_with_revision_checks() {
    let mut store = in_memory();
    let todo = free_todo(&mut store, "Buy milk");
    assert_eq!(todo.remind_at, None);
    let set = store
        .set_todo_reminder(&todo.id, todo.revision, Some("2026-12-10T18:00:00+02:00"))
        .unwrap();
    assert_eq!(set.remind_at.as_deref(), Some("2026-12-10T16:00:00Z"));
    assert_eq!(set.revision, todo.revision + 1);
    assert!(matches!(
        store.set_todo_reminder(&todo.id, todo.revision, None),
        Err(Error::Conflict { .. })
    ));
    assert!(matches!(
        store.set_todo_reminder(&todo.id, set.revision, Some("soon")),
        Err(Error::Invalid(_))
    ));
    // Ticking and renaming keep the reminder; clearing removes it.
    let ticked = store
        .update_todo(
            &todo.id,
            UpdateTodo {
                expected_revision: set.revision,
                title: Some("Buy oat milk".into()),
                done: Some(true),
            },
        )
        .unwrap();
    assert_eq!(ticked.remind_at, set.remind_at);
    let cleared = store
        .set_todo_reminder(&todo.id, ticked.revision, None)
        .unwrap();
    assert_eq!(cleared.remind_at, None);
    assert_eq!(store.list_todos().unwrap()[0].remind_at, None);
}

#[test]
fn a_todo_can_be_added_with_its_reminder_in_one_write() {
    let mut store = in_memory();
    let todo = store
        .create_todo_with_reminder(
            CreateTodo {
                title: "Call the bank".into(),
                task_id: None,
                section_id: None,
            },
            Some("2026-12-10T17:00:00+01:00"),
        )
        .unwrap();
    assert_eq!(todo.remind_at.as_deref(), Some("2026-12-10T16:00:00Z"));
    assert_eq!(todo.revision, 1);
    // A time that isn't one adds nothing.
    assert!(matches!(
        store.create_todo_with_reminder(
            CreateTodo {
                title: "Buy milk".into(),
                task_id: None,
                section_id: None,
            },
            Some("at five"),
        ),
        Err(Error::Invalid(_))
    ));
    assert_eq!(store.list_todos().unwrap().len(), 1);
}

#[test]
fn todo_sections_organize_reorder_and_preserve_todos_on_delete() {
    let mut store = in_memory();
    let today = store.create_todo_section("  Today ").unwrap();
    assert_eq!(today.title, "Today");
    let later = store.create_todo_section("Later").unwrap();
    assert!(later.position > today.position);
    assert!(store.create_todo_section("   ").is_err());

    let renamed = store
        .update_todo_section(&today.id, today.revision, "Today · Smoke")
        .unwrap();
    assert_eq!(renamed.title, "Today · Smoke");
    assert!(matches!(
        store.update_todo_section(&today.id, today.revision, "Stale"),
        Err(Error::Conflict { .. })
    ));

    let reordered = store
        .move_todo_section(&later.id, later.revision, Some(&renamed.id))
        .unwrap();
    assert_eq!(
        reordered.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        vec![later.id.as_str(), renamed.id.as_str()]
    );

    let in_section = store
        .create_todo(CreateTodo {
            title: "In Today".into(),
            task_id: None,
            section_id: Some(renamed.id.clone()),
        })
        .unwrap();
    assert_eq!(in_section.section_id.as_deref(), Some(renamed.id.as_str()));
    assert!(matches!(
        store.create_todo(CreateTodo {
            title: "Bad section".into(),
            task_id: None,
            section_id: Some("missing".into()),
        }),
        Err(Error::NotFound(_))
    ));

    let inbox = free_todo(&mut store, "Inbox item");
    assert_eq!(inbox.section_id, None);
    let moved = store
        .move_todo_to(
            &inbox.id,
            inbox.revision,
            Some(&renamed.id),
            Some(&in_section.id),
        )
        .unwrap();
    let moved_inbox = moved.iter().find(|t| t.id == inbox.id).unwrap();
    assert_eq!(moved_inbox.section_id.as_deref(), Some(renamed.id.as_str()));
    assert!(
        moved_inbox.position
            < moved
                .iter()
                .find(|t| t.id == in_section.id)
                .unwrap()
                .position
    );

    // Deleting a section keeps its to-dos unsectioned instead of losing them.
    let latest_renamed = store
        .list_todo_sections()
        .unwrap()
        .into_iter()
        .find(|s| s.id == renamed.id)
        .unwrap();
    store
        .delete_todo_section(&latest_renamed.id, latest_renamed.revision)
        .unwrap();
    assert_eq!(store.list_todo_sections().unwrap().len(), 1);
    let remaining = store.list_todos().unwrap();
    assert_eq!(remaining.len(), 2);
    assert!(remaining.iter().all(|t| t.section_id.is_none()));
}

#[test]
fn an_event_whose_repeat_rule_ends_before_it_starts_is_refused() {
    let mut store = in_memory();
    let input = |rule: &str| CreateEvent {
        title: "Review".into(),
        description: String::new(),
        location: String::new(),
        meeting_url: None,
        participants: vec![],
        epic_id: None,
        color: None,
        all_day: false,
        start_value: "2026-03-02T09:00:00Z".into(),
        end_value: "2026-03-02T10:00:00Z".into(),
        timezone: "UTC".into(),
        recurrence_rule: Some(rule.into()),
    };
    for rule in [
        "FREQ=DAILY;UNTIL=20260101",
        "FREQ=MONTHLY;BYDAY=1MO;UNTIL=20200101T000000Z",
    ] {
        assert!(store.create_event(input(rule)).is_err(), "{rule}");
    }
    let event = store.create_event(input("FREQ=DAILY")).unwrap();
    let ended = input("FREQ=DAILY;UNTIL=20260101");
    assert!(
        store
            .update_event(
                &event.id,
                UpdateEvent {
                    expected_revision: event.revision,
                    title: ended.title,
                    description: ended.description,
                    location: ended.location,
                    meeting_url: ended.meeting_url,
                    participants: ended.participants,
                    epic_id: ended.epic_id,
                    color: ended.color,
                    all_day: ended.all_day,
                    start_value: ended.start_value,
                    end_value: ended.end_value,
                    timezone: ended.timezone,
                    recurrence_rule: ended.recurrence_rule,
                },
            )
            .is_err()
    );
    assert_eq!(
        store
            .calendar_range("2026-03-02", "2026-03-02")
            .unwrap()
            .events
            .len(),
        1
    );
    let mut backwards = input("FREQ=DAILY");
    backwards.end_value = "2026-03-02T08:00:00Z".into();
    let error = store.create_event(backwards).unwrap_err();
    assert!(
        matches!(&error, Error::Invalid(m) if m == "event end must be after its start"),
        "{error:?}"
    );
}

fn update_from(event: &PlannerEvent, input: CreateEvent) -> UpdateEvent {
    UpdateEvent {
        expected_revision: event.revision,
        title: input.title,
        description: input.description,
        location: input.location,
        meeting_url: input.meeting_url,
        participants: input.participants,
        epic_id: input.epic_id,
        color: input.color,
        all_day: input.all_day,
        start_value: input.start_value,
        end_value: input.end_value,
        timezone: input.timezone,
        recurrence_rule: input.recurrence_rule,
    }
}

fn titles_by_day(store: &PlannerStore, from: &str, to: &str) -> Vec<(String, String)> {
    store
        .calendar_range(from, to)
        .unwrap()
        .events
        .into_iter()
        .map(|item| (item.start_value[..10].to_string(), item.title))
        .collect()
}

#[test]
fn imported_exceptions_survive_a_change_of_the_series_time() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:weekly@example.test\r\nDTSTART;TZID=Europe/Zurich:20261005T090000\r\nDTEND;TZID=Europe/Zurich:20261005T100000\r\nRRULE:FREQ=WEEKLY\r\nEXDATE;TZID=Europe/Zurich:20261012T090000\r\nSUMMARY:Weekly\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:weekly@example.test\r\nRECURRENCE-ID;TZID=Europe/Zurich:20261019T090000\r\nDTSTART;TZID=Europe/Zurich:20261020T140000\r\nDTEND;TZID=Europe/Zurich:20261020T150000\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("file:test.ics", content, "Europe/Zurich")
        .unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();
    let expected = vec![
        ("2026-10-05".to_string(), "Weekly".to_string()),
        ("2026-10-20".to_string(), "Moved".to_string()),
        ("2026-10-26".to_string(), "Weekly".to_string()),
    ];
    assert_eq!(titles_by_day(&store, "2026-10-05", "2026-10-30"), expected);
    // Move the series from 09:00 to 10:00.
    let series = store
        .list_events(false, false)
        .unwrap()
        .into_iter()
        .find(|event| event.title == "Weekly")
        .unwrap();
    let mut moved = zurich_event(
        "2026-10-05T08:00:00Z",
        "2026-10-05T09:00:00Z",
        Some("FREQ=WEEKLY"),
    );
    moved.title = "Weekly".into();
    store
        .update_event(&series.id, update_from(&series, moved))
        .unwrap();
    assert_eq!(titles_by_day(&store, "2026-10-05", "2026-10-30"), expected);
}

#[test]
fn a_series_that_stops_repeating_drops_its_exceptions() {
    let mut store = in_memory();
    let daily = zurich_event(
        "2026-03-02T08:00:00Z",
        "2026-03-02T09:00:00Z",
        Some("FREQ=DAILY"),
    );
    let series = store.create_event(daily.clone()).unwrap();
    let series = store
        .cancel_event_occurrence(&series.id, series.revision, "2026-03-02")
        .unwrap();
    let once = CreateEvent {
        recurrence_rule: None,
        ..daily
    };
    store
        .update_event(&series.id, update_from(&series, once))
        .unwrap();
    assert_eq!(
        titles_by_day(&store, "2026-03-01", "2026-03-05"),
        vec![("2026-03-02".to_string(), "Standup".to_string())]
    );
    assert!(!store.export_ical().unwrap().contains("EXDATE"));
}

#[test]
fn replacements_are_reused_and_refuse_lifecycle_calls() {
    let mut store = in_memory();
    let series = store
        .create_event(zurich_event(
            "2026-03-02T08:00:00Z",
            "2026-03-02T09:00:00Z",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    let edit = |start: &str, end: &str| zurich_event(start, end, None);
    let first = store
        .replace_event_occurrence(
            &series.id,
            series.revision,
            "2026-03-03",
            edit("2026-03-03T10:00:00Z", "2026-03-03T11:00:00Z"),
        )
        .unwrap();
    let revision = store.list_events(false, false).unwrap()[0].revision;
    let second = store
        .replace_event_occurrence(
            &series.id,
            revision,
            "2026-03-03",
            edit("2026-03-03T12:00:00Z", "2026-03-03T13:00:00Z"),
        )
        .unwrap();
    assert_eq!(
        first.id, second.id,
        "editing an occurrence again reuses its replacement"
    );
    let error = store
        .archive_event(&second.id, second.revision)
        .unwrap_err();
    assert!(matches!(error, Error::Invalid(_)), "{error:?}");
    let shown = store
        .calendar_range("2026-03-03", "2026-03-03")
        .unwrap()
        .events;
    assert_eq!(shown.len(), 1);
    assert_eq!(shown[0].start_value, "2026-03-03T12:00:00.000Z");
}

#[test]
fn a_cancelled_occurrence_can_be_restored_and_broken_events_are_reported() {
    let mut store = in_memory();
    let series = store
        .create_event(zurich_event(
            "2026-03-02T08:00:00Z",
            "2026-03-02T09:00:00Z",
            Some("FREQ=DAILY"),
        ))
        .unwrap();
    let series = store
        .cancel_event_occurrence(&series.id, series.revision, "2026-03-03")
        .unwrap();
    assert!(
        store
            .calendar_range("2026-03-03", "2026-03-03")
            .unwrap()
            .events
            .is_empty()
    );
    let series = store
        .restore_event_occurrence(&series.id, series.revision, "2026-03-03")
        .unwrap();
    assert_eq!(
        store
            .calendar_range("2026-03-03", "2026-03-03")
            .unwrap()
            .events
            .len(),
        1
    );
    assert!(
        store
            .restore_event_occurrence(&series.id, series.revision, "2026-03-03")
            .is_err()
    );

    // Far too many steps to reach the range: shown nowhere, but reported.
    let mut busy = zurich_event(
        "1970-01-01T00:00:00Z",
        "1970-01-01T00:00:01Z",
        Some("FREQ=SECONDLY;COUNT=2000000000"),
    );
    busy.title = "Busy".into();
    let busy = store.create_event(busy).unwrap();
    let range = store.calendar_range("2026-03-03", "2026-03-03").unwrap();
    assert_eq!(range.skipped.len(), 1);
    assert_eq!(range.skipped[0].event_id, busy.id);
}

#[test]
fn reimporting_an_export_finds_every_event_already_here() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:orig-1@example.test\r\nDTSTART:20261013T090000Z\r\nDTEND:20261013T100000Z\r\nSUMMARY:Imported\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("ics-file", content, "UTC")
        .unwrap();
    let keys = preview
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();
    store
        .create_event(zurich_event(
            "2026-10-14T07:00:00Z",
            "2026-10-14T08:00:00Z",
            None,
        ))
        .unwrap();
    let exported = store.export_ical().unwrap();
    assert!(exported.contains("UID:orig-1@example.test"), "{exported}");
    let again = store
        .preview_ical_import("ics-file", &exported, "UTC")
        .unwrap();
    assert_eq!(again.candidates.len(), 2);
    assert_eq!(again.duplicates, 2);
    let keys = again
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&again, &keys, false).unwrap();
    assert_eq!(store.list_events(false, false).unwrap().len(), 2);
}

#[test]
fn an_all_day_event_ending_on_its_start_day_is_read_as_one_day() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:holiday\r\nDTSTART;VALUE=DATE:20260310\r\nDTEND;VALUE=DATE:20260310\r\nSUMMARY:Holiday\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let store = in_memory();
    let preview = store
        .preview_ical_import("ics-file", content, "UTC")
        .unwrap();
    assert_eq!(preview.candidates.len(), 1);
    assert_eq!(preview.candidates[0].start_value, "2026-03-10");
    assert_eq!(preview.candidates[0].end_value, "2026-03-11");
    assert!(
        preview
            .warnings
            .iter()
            .any(|w| w.contains("read as one day"))
    );
}

#[test]
fn calendar_ranges_with_unpadded_dates_still_show_due_dates() {
    let mut store = in_memory();
    store
        .create_task(CreateTask {
            epic_id: None,
            parent_id: None,
            title: "Report".into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: Some("2026-03-15".into()),
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap();
    let range = store.calendar_range("2026-3-1", "2026-3-31").unwrap();
    assert_eq!(range.due_markers.len(), 1);
    assert_eq!(
        (range.from.as_str(), range.to.as_str()),
        ("2026-03-01", "2026-03-31")
    );
}

#[test]
fn reimporting_an_export_of_an_edited_imported_series_adds_nothing() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:orig@x\r\nDTSTART:20261005T090000Z\r\nDTEND:20261005T100000Z\r\nRRULE:FREQ=WEEKLY\r\nSUMMARY:Weekly\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:orig@x\r\nRECURRENCE-ID:20261012T090000Z\r\nDTSTART:20261012T140000Z\r\nDTEND:20261012T150000Z\r\nSUMMARY:Moved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    let preview = store
        .preview_ical_import("ics-file", content, "UTC")
        .unwrap();
    assert_eq!(preview.duplicates, 0, "a fresh import has no duplicates");
    let keys = preview
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&preview, &keys, false).unwrap();
    // Edit another occurrence in Mosaic.
    let series = store
        .list_events(false, false)
        .unwrap()
        .into_iter()
        .find(|event| event.title == "Weekly")
        .unwrap();
    let mut edited = zurich_event("2026-10-19T11:00:00Z", "2026-10-19T12:00:00Z", None);
    edited.title = "Edited here".into();
    store
        .replace_event_occurrence(&series.id, series.revision, "2026-10-19", edited)
        .unwrap();
    let before = titles_by_day(&store, "2026-10-05", "2026-10-30");
    let exported = store.export_ical().unwrap();
    let again = store
        .preview_ical_import("ics-file", &exported, "UTC")
        .unwrap();
    assert_eq!(
        again.duplicates,
        again.candidates.len(),
        "{:?}",
        again.candidates
    );
    let keys = again
        .candidates
        .iter()
        .map(|c| c.key.clone())
        .collect::<Vec<_>>();
    store.import_ical(&again, &keys, false).unwrap();
    assert_eq!(titles_by_day(&store, "2026-10-05", "2026-10-30"), before);
}

#[test]
fn an_export_never_gives_two_events_the_same_uid() {
    let content = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:twice@x\r\nDTSTART:20261013T090000Z\r\nDTEND:20261013T100000Z\r\nSUMMARY:Twice\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let mut store = in_memory();
    for _ in 0..2 {
        let preview = store
            .preview_ical_import("ics-file", content, "UTC")
            .unwrap();
        let keys = preview
            .candidates
            .iter()
            .map(|c| c.key.clone())
            .collect::<Vec<_>>();
        store.import_ical(&preview, &keys, true).unwrap();
    }
    let exported = store.export_ical().unwrap();
    assert_eq!(exported.matches("UID:twice@x").count(), 0, "{exported}");
    assert_eq!(exported.matches("@local").count(), 2);
}

fn blocked_task(store: &mut PlannerStore, title: &str) -> PlannerTask {
    store
        .create_task(CreateTask {
            epic_id: None,
            parent_id: None,
            title: title.into(),
            description: String::new(),
            status: TaskStatus::Blocked,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap()
}

#[test]
fn dependencies_refuse_self_family_trash_and_loops_without_touching_task_revisions() {
    let mut store = in_memory();
    let a = task(&mut store, None, None, "A");
    let b = task(&mut store, None, None, "B");
    let c = task(&mut store, None, None, "C");
    let child = task(&mut store, None, Some(a.id.clone()), "A child");
    let grandchild = task(&mut store, None, Some(child.id.clone()), "A grandchild");

    let revision = store.summary().unwrap().revision;
    let b_waits = store.add_task_dependency(&b.id, &a.id).unwrap();
    assert_eq!(b_waits.blocked_by, vec![a.id.clone()]);
    assert_eq!(
        b_waits.revision, b.revision,
        "an open editor must not conflict"
    );
    assert_eq!(store.summary().unwrap().revision, revision + 1);
    let history = store.activity("task", &b.id).unwrap();
    let added = history.last().unwrap();
    assert_eq!(added.action, "dependency-added");
    assert_eq!(added.summary, "Task \"B\" now waits on task \"A\"");
    assert_eq!(added.changes[0].field, "blocked_by");

    // Adding it again changes nothing.
    store.add_task_dependency(&b.id, &a.id).unwrap();
    assert_eq!(store.summary().unwrap().revision, revision + 1);
    assert_eq!(store.activity("task", &b.id).unwrap().len(), history.len());

    store.add_task_dependency(&c.id, &b.id).unwrap();
    let both = store.add_task_dependency(&c.id, &a.id).unwrap();
    let mut sorted = vec![a.id.clone(), b.id.clone()];
    sorted.sort();
    assert_eq!(both.blocked_by, sorted);

    let refused = |store: &mut PlannerStore, task: &str, on: &str| {
        store.add_task_dependency(task, on).unwrap_err().to_string()
    };
    let looped = refused(&mut store, &a.id, &c.id);
    assert_eq!(
        looped,
        "\"A\" can't wait on \"C\", because \"C\" already waits on \"A\""
    );
    assert!(refused(&mut store, &a.id, &a.id).contains("itself"));
    assert!(refused(&mut store, &a.id, &grandchild.id).contains("sub-task"));
    assert!(refused(&mut store, &grandchild.id, &a.id).contains("sub-task"));
    assert!(matches!(
        store.add_task_dependency(&a.id, "missing"),
        Err(Error::NotFound(_))
    ));

    let archived = store
        .archive_task(&c.id, fresh_task(&store, &c.id).revision)
        .unwrap();
    store.trash_task(&c.id, archived.revision).unwrap();
    assert!(refused(&mut store, &c.id, &child.id).contains("Trash"));
    assert!(refused(&mut store, &child.id, &c.id).contains("Trash"));

    let removed = store.remove_task_dependency(&b.id, &a.id).unwrap();
    assert!(removed.blocked_by.is_empty());
    assert_eq!(
        store
            .activity("task", &b.id)
            .unwrap()
            .last()
            .unwrap()
            .summary,
        "Task \"B\" no longer waits on task \"A\""
    );
    // Removing a pair that isn't there changes nothing.
    let revision = store.summary().unwrap().revision;
    store.remove_task_dependency(&b.id, &a.id).unwrap();
    assert_eq!(store.summary().unwrap().revision, revision);
}

#[test]
fn a_blocked_task_moves_to_new_once_every_blocker_is_done_archived_or_trashed() {
    let mut store = in_memory();
    let first = task(&mut store, None, None, "Write spec");
    let second = task(&mut store, None, None, "Get approval");
    let waiting = blocked_task(&mut store, "Build it");
    let busy = task(&mut store, None, None, "Already started");
    store.add_task_dependency(&waiting.id, &first.id).unwrap();
    store.add_task_dependency(&waiting.id, &second.id).unwrap();
    store.add_task_dependency(&busy.id, &first.id).unwrap();

    let (_, changed) = store
        .complete_task_changing(&first.id, first.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    assert_eq!(changed, vec![first.id.clone()], "one blocker is still open");
    assert_eq!(fresh_task(&store, &waiting.id).status, TaskStatus::Blocked);

    let (_, changed) = store
        .archive_task_changing(&second.id, second.revision)
        .unwrap();
    assert_eq!(changed, vec![second.id.clone(), waiting.id.clone()]);
    let unblocked = fresh_task(&store, &waiting.id);
    assert_eq!(unblocked.status, TaskStatus::New);
    assert!(unblocked.revision > waiting.revision);
    assert_eq!(
        unblocked.position,
        busy.position + 1024,
        "at the end of New"
    );
    let entry = store.activity("task", &waiting.id).unwrap().pop().unwrap();
    assert_eq!(entry.action, "unblocked");
    assert_eq!(
        entry.summary,
        "Moved task \"Build it\" from Blocked to New: \"Get approval\" was archived"
    );
    assert_eq!(
        entry.reason.as_deref(),
        Some(&*format!("task {} was archived", second.id))
    );
    // Nothing moves a task that isn't Blocked, or into Blocked.
    assert_eq!(fresh_task(&store, &busy.id).status, TaskStatus::New);

    // Trash counts too, and a blocker's sub-task going with its archived parent clears it.
    let parent = task(&mut store, None, None, "Parent");
    let sub = task(&mut store, None, Some(parent.id.clone()), "Sub");
    let after_sub = blocked_task(&mut store, "After sub");
    store.add_task_dependency(&after_sub.id, &sub.id).unwrap();
    let (_, changed) = store
        .archive_task_changing(&parent.id, parent.revision)
        .unwrap();
    assert!(changed.contains(&after_sub.id));
    let late = blocked_task(&mut store, "Late");
    let gone = task(&mut store, None, None, "Gone");
    let gone = store.archive_task(&gone.id, gone.revision).unwrap();
    store.add_task_dependency(&late.id, &gone.id).unwrap();
    let (_, changed) = store.trash_task_changing(&gone.id, gone.revision).unwrap();
    assert_eq!(changed, vec![gone.id.clone(), late.id.clone()]);
    assert!(
        store
            .activity("task", &late.id)
            .unwrap()
            .last()
            .unwrap()
            .summary
            .ends_with("\"Gone\" was moved to Trash")
    );
}

#[test]
fn archiving_an_epic_unblocks_tasks_that_wait_on_its_tasks() {
    let mut store = in_memory();
    let research = epic(&mut store, "Research");
    let build = epic(&mut store, "Build");
    let survey = task(&mut store, Some(research.id.clone()), None, "Survey");
    let notes = task(
        &mut store,
        Some(research.id.clone()),
        Some(survey.id.clone()),
        "Notes",
    );
    let open = task(&mut store, Some(build.id.clone()), None, "Still open");
    let blocked_in = |store: &mut PlannerStore, epic_id: &str, title: &str| {
        store
            .create_task(CreateTask {
                epic_id: Some(epic_id.into()),
                parent_id: None,
                title: title.into(),
                description: String::new(),
                status: TaskStatus::Blocked,
                due_date: None,
                estimate_minutes: None,
                recurrence_rule: None,
            })
            .unwrap()
    };
    let design = blocked_in(&mut store, &build.id, "Design");
    let write_up = blocked_in(&mut store, &build.id, "Write up");
    let still = blocked_in(&mut store, &build.id, "Still waiting");
    let inside = blocked_in(&mut store, &research.id, "Inside");
    store.add_task_dependency(&design.id, &survey.id).unwrap();
    store.add_task_dependency(&write_up.id, &notes.id).unwrap();
    store.add_task_dependency(&still.id, &survey.id).unwrap();
    store.add_task_dependency(&still.id, &open.id).unwrap();
    store.add_task_dependency(&inside.id, &survey.id).unwrap();
    let revision = store.summary().unwrap().revision;

    let (archived, changed) = store
        .archive_epic_changing(&research.id, research.revision)
        .unwrap();
    assert!(archived.archived_at.is_some());
    assert_eq!(store.summary().unwrap().revision, revision + 1, "one write");
    assert_eq!(changed[0], research.id);
    let mut unblocked = changed[1..].to_vec();
    unblocked.sort();
    let mut expected = vec![design.id.clone(), write_up.id.clone()];
    expected.sort();
    assert_eq!(unblocked, expected, "a sub-task in the epic clears too");
    assert_eq!(fresh_task(&store, &design.id).status, TaskStatus::New);
    assert_eq!(fresh_task(&store, &write_up.id).status, TaskStatus::New);
    assert_eq!(
        fresh_task(&store, &still.id).status,
        TaskStatus::Blocked,
        "another blocker is still open"
    );
    assert_eq!(
        fresh_task(&store, &inside.id).status,
        TaskStatus::Blocked,
        "a task archived with the epic stays as it was"
    );
    let entry = store.activity("task", &design.id).unwrap().pop().unwrap();
    assert_eq!(entry.action, "unblocked");
    assert_eq!(
        entry.summary,
        "Moved task \"Design\" from Blocked to New: epic \"Research\" was archived"
    );
    assert_eq!(
        entry.reason.as_deref(),
        Some(&*format!("epic {} was archived", research.id))
    );
}

fn repeating(
    store: &mut PlannerStore,
    epic_id: Option<String>,
    rule: &str,
    due: &str,
) -> PlannerTask {
    store
        .create_task(CreateTask {
            epic_id,
            parent_id: None,
            title: "Water plants".into(),
            description: "Both rooms".into(),
            status: TaskStatus::InProgress,
            due_date: Some(due.into()),
            estimate_minutes: Some(15),
            recurrence_rule: Some(rule.into()),
        })
        .unwrap()
}

#[test]
fn completing_a_repeating_task_creates_the_next_one_with_its_subtasks_once() {
    let mut store = in_memory();
    let home = epic(&mut store, "Home");
    let task_ = repeating(
        &mut store,
        Some(home.id.clone()),
        "freq=weekly",
        "2099-01-05",
    );
    assert_eq!(task_.recurrence_rule.as_deref(), Some("FREQ=WEEKLY"));
    let kitchen = task(
        &mut store,
        Some(home.id.clone()),
        Some(task_.id.clone()),
        "Kitchen",
    );
    let old = task(
        &mut store,
        Some(home.id.clone()),
        Some(task_.id.clone()),
        "Old room",
    );
    store.archive_task(&old.id, old.revision).unwrap();
    let other = task(&mut store, None, None, "Other");
    store.add_task_dependency(&task_.id, &other.id).unwrap();

    let task_ = fresh_task(&store, &task_.id);
    let (done, changed) = store
        .complete_task_changing(&task_.id, task_.revision, true, FutureSessionPolicy::Keep)
        .unwrap();
    assert_eq!(
        changed.len(),
        3,
        "the task, the next one and one copied sub-task"
    );
    let next = fresh_task(&store, &changed[1]);
    assert_eq!(done.repeated_as.as_deref(), Some(&*next.id));
    assert_eq!(next.status, TaskStatus::New);
    assert_eq!(next.epic_id, Some(home.id.clone()));
    assert_eq!(next.parent_id, None);
    assert_eq!(next.title, "Water plants");
    assert_eq!(next.description, "Both rooms");
    assert_eq!(next.estimate_minutes, Some(15));
    assert_eq!(next.due_date.as_deref(), Some("2099-01-12"));
    assert_eq!(next.recurrence_rule.as_deref(), Some("FREQ=WEEKLY"));
    assert!(next.blocked_by.is_empty(), "dependencies are not copied");
    let copy = fresh_task(&store, &changed[2]);
    assert_eq!(copy.parent_id.as_deref(), Some(&*next.id));
    assert_eq!(copy.title, kitchen.title);
    assert_eq!(
        (copy.status, copy.due_date.clone()),
        (TaskStatus::New, None)
    );
    let created = store.activity("task", &next.id).unwrap();
    assert_eq!(
        created[0].summary,
        format!(
            "Created task \"Water plants\" due 2099-01-12, the next repeat of task {}",
            task_.id
        )
    );

    // Reopening and completing again doesn't make a second copy.
    let count = store.list_tasks(true, true).unwrap().len();
    let reopened = store.reopen_task(&task_.id, done.revision).unwrap();
    let (_, changed) = store
        .complete_task_changing(
            &task_.id,
            reopened.revision,
            true,
            FutureSessionPolicy::Keep,
        )
        .unwrap();
    assert_eq!(changed, vec![task_.id.clone()]);
    assert_eq!(store.list_tasks(true, true).unwrap().len(), count);
}

#[test]
fn a_repeat_in_an_archived_epic_is_skipped_but_the_task_still_completes() {
    let mut store = in_memory();
    let old = epic(&mut store, "Old");
    let task_ = repeating(&mut store, Some(old.id.clone()), "FREQ=DAILY", "2099-01-05");
    store.archive_epic(&old.id, old.revision).unwrap();
    let count = store.list_tasks(true, true).unwrap().len();
    let (done, changed) = store
        .complete_task_changing(&task_.id, task_.revision, false, FutureSessionPolicy::Keep)
        .unwrap();
    assert_eq!(done.status, TaskStatus::Done);
    assert_eq!(done.repeated_as, None);
    assert_eq!(changed, vec![task_.id.clone()]);
    assert_eq!(store.list_tasks(true, true).unwrap().len(), count);
    let skipped = store
        .activity("task", &task_.id)
        .unwrap()
        .into_iter()
        .find(|entry| entry.action == "repeat-skipped")
        .unwrap();
    assert!(
        skipped
            .summary
            .starts_with("Didn't create the next repeat of task \"Water plants\"")
    );
}

#[test]
fn only_top_level_tasks_repeat_and_rules_are_validated() {
    let mut store = in_memory();
    let parent = task(&mut store, None, None, "Parent");
    let sub = task(&mut store, None, Some(parent.id.clone()), "Sub");
    let refused = store
        .create_task(CreateTask {
            epic_id: None,
            parent_id: Some(parent.id.clone()),
            title: "Repeating sub".into(),
            description: String::new(),
            status: TaskStatus::New,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: Some("FREQ=DAILY".into()),
        })
        .unwrap_err();
    assert!(
        refused
            .to_string()
            .contains("only a top-level task can repeat")
    );
    let update = |rule: Option<&str>, clear: bool, revision: i64| UpdateTask {
        expected_revision: revision,
        title: None,
        description: None,
        due_date: None,
        clear_due_date: false,
        estimate_minutes: None,
        clear_estimate: false,
        recurrence_rule: rule.map(str::to_string),
        clear_recurrence: clear,
    };
    assert!(
        store
            .update_task(&sub.id, update(Some("FREQ=DAILY"), false, sub.revision))
            .is_err()
    );
    let counted = store
        .update_task(
            &parent.id,
            update(Some("FREQ=DAILY;COUNT=2"), false, parent.revision),
        )
        .unwrap_err();
    assert!(counted.to_string().contains("COUNT isn't supported"));
    let set = store
        .update_task(
            &parent.id,
            update(Some("FREQ=MONTHLY;BYMONTHDAY=31"), false, parent.revision),
        )
        .unwrap();
    assert_eq!(
        set.recurrence_rule.as_deref(),
        Some("FREQ=MONTHLY;BYMONTHDAY=31")
    );
    let other = task(&mut store, None, None, "Other");
    let moved = store.move_task(
        &parent.id,
        MoveTask {
            expected_revision: set.revision,
            epic_id: None,
            parent_id: Some(other.id.clone()),
            status: TaskStatus::New,
            position: 1024,
            before_id: None,
        },
    );
    assert!(
        moved
            .unwrap_err()
            .to_string()
            .contains("can't become a sub-task")
    );
    let cleared = store
        .update_task(&parent.id, update(None, true, set.revision))
        .unwrap();
    assert_eq!(cleared.recurrence_rule, None);
    // Leaving the fields out keeps the rule as it is.
    let set = store
        .update_task(
            &parent.id,
            update(Some("FREQ=DAILY"), false, cleared.revision),
        )
        .unwrap();
    let kept = store
        .update_task(&parent.id, update(None, false, set.revision))
        .unwrap();
    assert_eq!(kept.recurrence_rule.as_deref(), Some("FREQ=DAILY"));
}

#[test]
fn a_task_written_before_dependencies_and_repeats_still_reads() {
    // Snapshots and activity entries from older versions have no blocked_by, recurrence_rule or
    // repeated_as.
    let task: PlannerTask = serde_json::from_value(serde_json::json!({
        "id": "t1", "epic_id": null, "parent_id": null, "title": "Old", "description": "",
        "status": "new", "due_date": null, "estimate_minutes": null, "position": 1024,
        "revision": 1, "created_at": "2026-01-01T00:00:00Z", "updated_at": "2026-01-01T00:00:00Z",
        "completed_at": null, "archived_at": null, "trashed_at": null, "remind_at": null
    }))
    .unwrap();
    assert!(task.blocked_by.is_empty());
    assert_eq!(task.recurrence_rule, None);
    assert_eq!(task.repeated_as, None);
}

#[test]
fn task_spans_cover_planned_session_days_in_each_sessions_timezone() {
    let mut store = in_memory();
    let a = task(&mut store, None, None, "A");
    let b = task(&mut store, None, None, "B");
    let gone = task(&mut store, None, None, "Gone");
    let quiet = task(&mut store, None, None, "No sessions");
    let session =
        |task_id: &str, all_day: bool, start: &str, end: &str, tz: &str| CreateWorkSession {
            task_id: task_id.into(),
            all_day,
            start_value: start.into(),
            end_value: end.into(),
            timezone: tz.into(),
        };
    // 23:30 UTC on the 9th is already the 10th in Zurich, and the session ends at local midnight
    // (exclusive), so it covers the 10th alone.
    store
        .create_work_session(session(
            &a.id,
            false,
            "2026-03-09T23:30:00Z",
            "2026-03-10T23:00:00Z",
            "Europe/Zurich",
        ))
        .unwrap();
    // An all-day session's end date is exclusive: the 12th to the 13th.
    store
        .create_work_session(session(
            &a.id,
            true,
            "2026-03-12",
            "2026-03-14",
            "Europe/Zurich",
        ))
        .unwrap();
    // A cancelled session that would have widened the span.
    let cancelled = store
        .create_work_session(session(&a.id, true, "2026-04-01", "2026-04-02", "UTC"))
        .unwrap();
    store
        .cancel_work_session(&cancelled.id, cancelled.revision)
        .unwrap();
    store
        .create_work_session(session(
            &b.id,
            false,
            "2026-05-01T22:00:00-07:00",
            "2026-05-01T23:00:00-07:00",
            "America/Los_Angeles",
        ))
        .unwrap();
    store
        .create_work_session(session(&gone.id, true, "2026-06-01", "2026-06-02", "UTC"))
        .unwrap();
    let gone = store.archive_task(&gone.id, gone.revision).unwrap();
    store.trash_task(&gone.id, gone.revision).unwrap();

    let spans = store.task_spans().unwrap();
    let by_task: std::collections::HashMap<_, _> =
        spans.iter().map(|s| (s.task_id.as_str(), s)).collect();
    assert_eq!(spans.len(), 2, "{spans:?}");
    let a_span = by_task[a.id.as_str()];
    assert_eq!(
        (a_span.first_day.as_str(), a_span.last_day.as_str()),
        ("2026-03-10", "2026-03-13")
    );
    assert_eq!(a_span.sessions, 2);
    let b_span = by_task[b.id.as_str()];
    assert_eq!(
        (b_span.first_day.as_str(), b_span.last_day.as_str()),
        ("2026-05-01", "2026-05-01")
    );
    assert!(!by_task.contains_key(quiet.id.as_str()));
}

#[test]
fn an_archived_or_trashed_task_and_the_tasks_under_it_cannot_be_changed_until_restored() {
    let mut store = in_memory();
    let epic = epic(&mut store, "Plan");
    let parent = task(&mut store, Some(epic.id.clone()), None, "Parent");
    let child = task(
        &mut store,
        Some(epic.id.clone()),
        Some(parent.id.clone()),
        "Child",
    );
    let grandchild = task(
        &mut store,
        Some(epic.id.clone()),
        Some(child.id.clone()),
        "Grandchild",
    );
    let done = store
        .complete_task(
            &grandchild.id,
            grandchild.revision,
            false,
            FutureSessionPolicy::Keep,
        )
        .unwrap();
    let parent = store.archive_task(&parent.id, parent.revision).unwrap();
    let update = |revision| UpdateTask {
        expected_revision: revision,
        title: Some("Changed".into()),
        description: None,
        due_date: None,
        clear_due_date: false,
        estimate_minutes: None,
        clear_estimate: false,
        recurrence_rule: None,
        clear_recurrence: false,
    };
    let refused = "restore that task first";
    // The archived task itself, its subtask, and a subtask further down.
    for (id, revision) in [(&parent.id, parent.revision), (&child.id, child.revision)] {
        assert_refused_placement(&mut store, refused, |s| s.update_task(id, update(revision)));
        assert_refused_placement(&mut store, refused, |s| {
            s.set_task_reminder(id, revision, Some("2030-01-01T09:00:00Z"))
        });
        assert_refused_placement(&mut store, refused, |s| {
            s.complete_task(id, revision, true, FutureSessionPolicy::Keep)
        });
        assert_refused_placement(&mut store, refused, |s| {
            s.move_task(
                id,
                MoveTask {
                    expected_revision: revision,
                    epic_id: Some(epic.id.clone()),
                    parent_id: None,
                    status: TaskStatus::InProgress,
                    position: 0,
                    before_id: None,
                },
            )
        });
    }
    assert_refused_placement(&mut store, refused, |s| {
        s.reopen_task(&grandchild.id, done.revision)
    });
    // In Trash, the same.
    let parent = store.trash_task(&parent.id, parent.revision).unwrap();
    assert_refused_placement(&mut store, refused, |s| {
        s.update_task(&child.id, update(child.revision))
    });

    // Restored, the tree can be changed again.
    store.restore_task(&parent.id, parent.revision).unwrap();
    let child = store
        .update_task(&child.id, update(child.revision))
        .unwrap();
    assert_eq!(child.title, "Changed");
    store.reopen_task(&grandchild.id, done.revision).unwrap();

    // Archiving an epic leaves its tasks untouched, and editable.
    let epic = store.archive_epic(&epic.id, epic.revision).unwrap();
    assert!(epic.archived_at.is_some());
    let child = store
        .update_task(&child.id, update(child.revision))
        .unwrap();
    store
        .set_task_reminder(&child.id, child.revision, None)
        .unwrap();
}

#[test]
fn removing_a_calendar_account_removes_its_rows_without_help_from_foreign_keys() {
    let mut store = in_memory();
    let at = "2026-03-01T09:00:00.000Z";
    let account = store
        .sync_add_account(
            NewSyncAccount {
                provider: "caldav".into(),
                name: "Work".into(),
                config: serde_json::json!({}),
            },
            at,
        )
        .unwrap();
    store
        .sync_store_calendars(
            &account.id,
            &[crate::calendar_sync::RemoteCalendar {
                remote_id: "/dav/work/".into(),
                name: "Work".into(),
                color: None,
                read_only: false,
            }],
        )
        .unwrap();
    let calendar = store.sync_calendars(Some(&account.id)).unwrap().remove(0);
    store
        .sync_set_calendar(&calendar.id, Some(true), None)
        .unwrap();
    let event = store
        .sync_create_event_in_calendar(
            CreateEvent {
                title: "Planning".into(),
                description: String::new(),
                location: String::new(),
                meeting_url: None,
                participants: Vec::new(),
                epic_id: None,
                color: None,
                all_day: true,
                start_value: "2026-03-27".into(),
                end_value: "2026-03-28".into(),
                timezone: "Europe/Zurich".into(),
                recurrence_rule: None,
            },
            &calendar.id,
            at,
        )
        .unwrap();
    let rows = |store: &PlannerStore, table: &str| -> i64 {
        store
            .conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap()
    };
    for table in [
        "sync_accounts",
        "sync_calendars",
        "sync_links",
        "sync_outbox",
    ] {
        assert_eq!(rows(&store, table), 1, "{table}");
    }
    // Every planner connection has foreign keys on; the removal must not depend on it.
    store
        .conn
        .pragma_update(None, "foreign_keys", "OFF")
        .unwrap();
    store.sync_remove_account(&account.id, false, at).unwrap();
    for table in [
        "sync_accounts",
        "sync_calendars",
        "sync_links",
        "sync_outbox",
    ] {
        assert_eq!(rows(&store, table), 0, "{table}");
    }
    assert_eq!(store.list_events(false, false).unwrap()[0].id, event.id);
}
