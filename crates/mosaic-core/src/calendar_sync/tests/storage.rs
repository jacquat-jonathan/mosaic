//! What the sync data in the planner database has to survive: event rows deleted outright
//! (which no released Mosaic does, but nothing in the database prevents), triggers that went
//! missing, old conflict records, and a vault that has no id yet.

use super::fixtures::{self, on_day};
use super::{Bench, actions, assert_writes_conditional};
use crate::calendar_sync::testing::MemorySecrets;
use crate::calendar_sync::{ReadOnlyReason, SyncOutcome};
use crate::planner::{
    PlannerService, SYNC_RESOLVED_CONFLICT_LIMIT, SyncAction, SyncConflictKind, SyncDirection,
};
use rusqlite::Connection;
use std::path::PathBuf;

fn vault(bench: &Bench) -> PathBuf {
    bench.vault.as_ref().unwrap().path().to_path_buf()
}

/// The database as another program has it open: the planner's own tables, foreign keys on (as
/// every Mosaic sets them), and no idea about calendar sync.
fn other_program(bench: &Bench) -> Connection {
    let conn = Connection::open(vault(bench).join(".mosaic/planner.sqlite3")).unwrap();
    conn.pragma_update(None, "foreign_keys", "ON").unwrap();
    conn
}

fn delete_for_good(bench: &Bench, id: &str) {
    assert_eq!(
        other_program(bench)
            .execute("DELETE FROM events WHERE id = ?1", [id])
            .unwrap(),
        1
    );
}

fn with_events(count: u32) -> Bench {
    let bench = Bench::on_disk();
    bench.server.data(|data| {
        for index in 0..count {
            data.put(
                "work",
                &format!("e{index:02}.ics"),
                &on_day(
                    &format!("e{index:02}"),
                    &format!("Event {index:02}"),
                    1 + index % 28,
                ),
            );
        }
    });
    bench.sync();
    bench
}

/// The same vault opened again, as after restarting Mosaic.
fn reopened(bench: &Bench) -> Bench {
    let secrets = MemorySecrets::default();
    for (id, secret) in bench.secrets.all() {
        crate::calendar_subscriptions::SecretStore::set(&secrets, &id, &secret).unwrap();
    }
    Bench {
        planner: PlannerService::new(Some(vault(bench))),
        server: bench.server.clone(),
        secrets,
        account: bench.account.clone(),
        clock: super::TestClock::new(),
        vault: None,
        tokens: crate::calendar_sync::oauth::TokenCache::new(),
    }
}

#[test]
fn an_event_deleted_for_good_is_deleted_on_the_server_and_does_not_come_back() {
    let bench = with_events(4);
    // One was in Trash with its deletion still waiting, one was never trashed at all.
    let (trashed, direct) = (bench.event("Event 00").id, bench.event("Event 01").id);
    bench.trash(&trashed);
    delete_for_good(&bench, &trashed);
    delete_for_good(&bench, &direct);
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    let plan = bench.plan();
    assert_eq!(
        actions(&plan),
        [
            (SyncAction::PushDelete, "Event 00".to_string()),
            (SyncAction::PushDelete, "Event 01".to_string())
        ]
    );

    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
    let writes = bench.writes();
    assert_eq!(writes.len(), 2);
    assert!(writes.iter().all(|request| request.method == "DELETE"));
    assert_writes_conditional(&writes);
    assert_eq!(bench.remote_titles("work"), ["Event 02", "Event 03"]);
    let log = bench.planner.sync_log(None, 10).unwrap();
    assert_eq!(
        log.iter()
            .filter(|entry| entry.action == "push_delete" && entry.result == "ok")
            .count(),
        2
    );
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert_eq!(bench.planner.sync_event_infos().unwrap().len(), 2);

    // Later passes, also one that compares everything again, leave it at that.
    bench.server.invalidate_sync_tokens("work");
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(bench.titles(), ["Event 02", "Event 03"]);
    assert_eq!(bench.server.names("work").len(), 2);
}

#[test]
fn seeing_the_same_item_again_does_not_bring_back_an_event_deleted_for_good() {
    let bench = with_events(3);
    let id = bench.event("Event 00").id;
    bench
        .server
        .put("work", "e00.ics", &on_day("e00", "Event 00 (v2)", 5));
    // The pass takes the new version in and stops before it has noted how far it got.
    assert!(bench.sync_interrupted(2).is_err());
    assert_eq!(bench.by_id(&id).title, "Event 00 (v2)");
    delete_for_good(&bench, &id);

    // The next pass is told about the same version again.
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushDelete, "Event 00 (v2)".to_string())],
        "{report:?}"
    );
    assert_eq!(bench.titles(), ["Event 01", "Event 02"]);
    assert_eq!(bench.remote_titles("work"), ["Event 01", "Event 02"]);
    assert!(actions(&bench.sync()).is_empty());
}

#[test]
fn an_event_deleted_for_good_here_and_changed_there_comes_back() {
    let bench = with_events(3);
    let id = bench.event("Event 00").id;
    delete_for_good(&bench, &id);
    bench
        .server
        .put("work", "e00.ics", &on_day("e00", "Event 00 (theirs)", 5));
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullRestore, "Event 00 (theirs)".to_string())],
        "{report:?}"
    );
    assert!(bench.writes().is_empty(), "a changed event is not deleted");
    assert_eq!(
        bench.titles(),
        ["Event 00 (theirs)", "Event 01", "Event 02"]
    );
    assert_eq!(bench.server.names("work").len(), 3);
    let log = bench.planner.sync_log(None, 5).unwrap();
    assert!(log.iter().any(|entry| entry.action == "pull_restore"));
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert!(actions(&bench.sync()).is_empty());

    // The same when the change arrives while the deletion is on its way.
    let id = bench.event("Event 01").id;
    delete_for_good(&bench, &id);
    let mut done = false;
    bench.server.before(move |request, data| {
        if request.method == "DELETE" && !done {
            done = true;
            data.put("work", "e01.ics", &on_day("e01", "Event 01 (theirs)", 6));
        }
    });
    bench.sync();
    bench.server.clear_before();
    assert_eq!(
        bench.titles(),
        ["Event 00 (theirs)", "Event 01 (theirs)", "Event 02"]
    );
    assert_eq!(bench.server.names("work").len(), 3);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
fn a_read_only_event_deleted_for_good_comes_back_and_nothing_is_sent() {
    let bench = Bench::on_disk();
    bench.server.put("work", "g.ics", &fixtures::google());
    bench.sync();
    let event = bench.events().remove(0);
    assert!(
        bench
            .planner
            .sync_event_info(&event.id)
            .unwrap()
            .unwrap()
            .read_only
            .is_some()
    );
    let untouched = bench.server.get("work", "g.ics").unwrap();
    delete_for_good(&bench, &event.id);
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullRestore, event.title.clone())],
        "{report:?}"
    );
    assert!(bench.writes().is_empty());
    assert_eq!(bench.server.get("work", "g.ics").unwrap(), untouched);
    assert_eq!(bench.titles(), [event.title]);
    let info = bench.planner.sync_event_infos().unwrap();
    assert_eq!(info.len(), 1);
    assert!(
        info[0]
            .read_only
            .is_some_and(|reason| reason != ReadOnlyReason::Unreadable)
    );
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
fn many_events_deleted_for_good_wait_for_confirmation_like_trashed_ones() {
    let bench = with_events(30);
    for index in 0..12 {
        let id = bench.event(&format!("Event {index:02}")).id;
        delete_for_good(&bench, &id);
    }
    bench.server.take_requests();
    let report = bench.sync();
    let trip = report.calendars[0]
        .needs_confirmation
        .clone()
        .expect("held back");
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Push, 12, 30)
    );
    assert!(bench.writes().is_empty());
    assert_eq!(bench.server.names("work").len(), 30);
    // The hold stays for as long as the deletions wait.
    assert!(bench.sync().calendars[0].needs_confirmation.is_some());
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    bench.sync();
    assert_eq!(bench.server.names("work").len(), 18);
}

#[test]
fn an_edited_occurrence_deleted_for_good_is_sent_as_a_change_to_its_series() {
    let bench = Bench::on_disk();
    bench.server.put("work", "s.ics", &fixtures::series());
    bench.sync();
    assert_eq!(
        bench
            .server
            .get("work", "s.ics")
            .unwrap()
            .matches("BEGIN:VEVENT")
            .count(),
        2
    );
    let moved: String = other_program(&bench)
        .query_row(
            "SELECT id FROM events WHERE series_id IS NOT NULL AND title = 'Standup (moved)'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    delete_for_good(&bench, &moved);
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.writes().len(), 1);
    let stored = bench.server.get("work", "s.ics").unwrap();
    assert_eq!(stored.matches("BEGIN:VEVENT").count(), 1, "{stored}");
    assert!(!stored.contains("Standup (moved)"));
    assert!(stored.contains("X-CUSTOM-FLAG:keep-me\r\n"));
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert!(actions(&bench.sync()).is_empty());
}

fn triggers(bench: &Bench) -> Vec<String> {
    let conn = other_program(bench);
    let mut statement = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

#[test]
fn queue_triggers_that_went_missing_are_put_back_when_the_planner_opens() {
    let bench = with_events(2);
    let all = triggers(&bench);
    assert_eq!(all.len(), 6, "{all:?}");
    // What a migration that rebuilds the events table would leave behind.
    other_program(&bench)
        .execute_batch(
            "DROP TRIGGER sync_queue_event_update; DROP TRIGGER sync_queue_event_delete;",
        )
        .unwrap();
    let again = reopened(&bench);
    assert_eq!(again.titles().len(), 2);
    assert_eq!(triggers(&bench), all);
    let id = again.event("Event 00").id;
    again.retitle(&id, "Event 00 (edited after the repair)");
    assert!(again.planner.sync_has_outbound_work().unwrap());
    again.sync();
    assert!(
        again
            .remote_titles("work")
            .contains(&"Event 00 (edited after the repair)".to_string())
    );
}

#[test]
fn removing_an_account_leaves_none_of_its_rows_behind() {
    let bench = with_events(3);
    let id = bench.event("Event 00").id;
    bench.retitle(&id, "Event 00 (waiting)");
    crate::calendar_sync::remove_account(&bench.planner, &bench.secrets, &bench.account.id, false)
        .unwrap();
    let conn = other_program(&bench);
    for table in [
        "sync_accounts",
        "sync_calendars",
        "sync_links",
        "sync_outbox",
        "sync_conflicts",
    ] {
        let rows: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(rows, 0, "{table}");
    }
    assert_eq!(bench.titles().len(), 3);
}

#[test]
fn resolved_conflicts_are_kept_up_to_a_limit_and_open_ones_always() {
    let bench = with_events(1);
    let id = bench.event("Event 00").id;
    bench.retitle(&id, "Event 00 (mine)");
    bench
        .server
        .put("work", "e00.ics", &on_day("e00", "Event 00 (theirs)", 7));
    bench.sync();
    let open = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(open.len(), 1);
    assert_eq!(open[0].kind, SyncConflictKind::BothChanged);
    // Years of conflicts, most of them long dealt with.
    let conn = other_program(&bench);
    for index in 0..(SYNC_RESOLVED_CONFLICT_LIMIT + 50) {
        conn.execute(
            "INSERT INTO sync_conflicts(occurred_at, account_id, calendar_id, event_id, title,
               kind, local_json, resolved_at, resolution)
             SELECT occurred_at, account_id, calendar_id, event_id, title, kind, local_json,
               CASE WHEN ?1 % 10 = 0 THEN NULL ELSE occurred_at END,
               CASE WHEN ?1 % 10 = 0 THEN NULL ELSE 'dismissed' END
             FROM sync_conflicts WHERE id = ?2",
            rusqlite::params![index, open[0].id],
        )
        .unwrap();
    }
    drop(conn);
    let still_open = bench.planner.sync_conflicts(false).unwrap().len();
    assert_eq!(still_open, 1 + 25);
    bench.planner.sync_dismiss_conflict(open[0].id).unwrap();
    let all = bench.planner.sync_conflicts(true).unwrap();
    let resolved = all
        .iter()
        .filter(|conflict| conflict.resolved_at.is_some())
        .count();
    assert_eq!(resolved as i64, SYNC_RESOLVED_CONFLICT_LIMIT);
    assert_eq!(all.len() - resolved, 25, "open conflicts are never dropped");
    // The newest are the ones kept.
    assert!(all.iter().any(|conflict| conflict.id == open[0].id));
}

#[test]
fn a_vault_without_an_id_gets_one_when_an_account_is_connected() {
    let folder = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(folder.path()).unwrap();
    assert!(crate::vault_id::peek(&root).unwrap().is_none());
    let bench = Bench::build(
        std::sync::Arc::new(crate::calendar_sync::testing::FakeCalDav::start(
            super::USER,
            super::PASSWORD,
        )),
        Some(folder),
        true,
    );
    let id = crate::vault_id::peek(&root).unwrap().expect("an id").id;
    let bound: Option<String> = other_program(&bench)
        .query_row("SELECT vault_id FROM sync_meta", [], |row| row.get(0))
        .unwrap();
    assert_eq!(bound, Some(id));
    assert!(bench.planner.sync_in_home_vault().unwrap());

    // So a copy of the folder, made before any Mosaic app opened it, does not sync.
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    other_program(&bench)
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let copy_root = std::fs::canonicalize(elsewhere.path())
        .unwrap()
        .join("Copy");
    std::fs::create_dir_all(copy_root.join(".mosaic")).unwrap();
    for name in ["planner.sqlite3", "vault.json"] {
        std::fs::copy(
            root.join(".mosaic").join(name),
            copy_root.join(".mosaic").join(name),
        )
        .unwrap();
    }
    let copy = PlannerService::new(Some(copy_root));
    assert!(copy.sync_vault_is_copy().unwrap());
    assert!(!copy.sync_in_home_vault().unwrap());
}

/// Every row of every table, as text.
fn dump(bench: &Bench) -> Vec<String> {
    let conn = other_program(bench);
    let tables: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    let mut rows = Vec::new();
    for table in tables {
        let mut statement = conn
            .prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid"))
            .unwrap();
        let columns = statement.column_count();
        let mut found = statement.query([]).unwrap();
        while let Some(row) = found.next().unwrap() {
            let values: Vec<String> = (0..columns)
                .map(|index| format!("{:?}", row.get_ref(index).unwrap()))
                .collect();
            rows.push(format!("{table}: {}", values.join(" | ")));
        }
    }
    rows
}

#[test]
fn a_dry_run_leaves_the_planner_database_exactly_as_it_was() {
    let bench = with_events(30);
    // Work waiting in both directions, a conflict in the making, and enough deletions on each
    // side for the check that asks first.
    bench.server.data(|data| {
        data.put("work", "e00.ics", &on_day("e00", "Changed there", 3));
        data.put(
            "work",
            "e01.ics",
            &on_day("e01", "Changed on both sides", 4),
        );
        data.put("work", "new.ics", &on_day("new", "New there", 5));
        for index in 10..22 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    bench.retitle(&bench.event("Event 01").id, "Changed here too");
    bench.retitle(&bench.event("Event 02").id, "Changed here");
    bench.trash(&bench.event("Event 03").id);
    bench.create_in(
        "work",
        super::timed(
            "New here",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    bench.server.add_calendar("home", "Home");
    bench
        .server
        .put("home", "h.ics", &on_day("h", "At home", 6));
    bench.sync();
    let home = bench.calendar("home").id;
    bench.server.data(|data| {
        for index in 22..30 {
            data.remove("work", &format!("e{index:02}.ics"));
        }
    });
    let before = dump(&bench);
    bench.server.take_requests();
    let plan = bench.plan();
    assert!(plan.dry_run);
    assert!(plan.calendars[0].needs_confirmation.is_some(), "{plan:?}");
    let provider = bench.provider();
    let engine =
        crate::calendar_sync::SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    let preview = super::block_on(engine.preview(&bench.account.id, &[home])).unwrap();
    assert!(
        actions(&preview).contains(&(SyncAction::PullCreate, "At home".to_string())),
        "{preview:?}"
    );
    assert_eq!(dump(&bench), before);
    assert!(bench.writes().is_empty());

    // A dry run that fails, also in the way that makes a real pass wait before the next one
    // (a calendar whose changes never come to an end), stores no failure and no wait.
    bench.server.quirks(|quirks| {
        quirks.no_sync_collection = true;
        quirks.restless_etags = true;
    });
    bench.server.data(|data| {
        for index in 100..220 {
            let name = format!("e{index}");
            data.put("work", &format!("{name}.ics"), &on_day(&name, &name, 7));
        }
    });
    let provider = bench.provider().with_download_budget(1_000);
    let engine =
        crate::calendar_sync::SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    let failed = super::block_on(engine.plan(&bench.account.id)).unwrap();
    assert!(
        matches!(
            &failed.outcome,
            crate::calendar_sync::SyncOutcome::Failed { retry_at: None, .. }
        ),
        "{failed:?}"
    );
    assert!(
        failed.calendars[0]
            .error
            .as_deref()
            .is_some_and(|error| error.contains("didn't come to an end")),
        "{failed:?}"
    );
    assert_eq!(dump(&bench), before);
    bench.server.fail_next(
        Some("PROPFIND"),
        crate::calendar_sync::testing::Fault::Status(503, Some("120".into())),
    );
    let busy = super::block_on(engine.plan(&bench.account.id)).unwrap();
    assert!(
        matches!(
            &busy.outcome,
            crate::calendar_sync::SyncOutcome::Failed { retry_at: None, .. }
        ),
        "{busy:?}"
    );
    assert_eq!(dump(&bench), before);
    assert!(bench.writes().is_empty());
}

#[test]
fn an_account_in_a_state_this_mosaic_does_not_know_is_treated_as_paused() {
    // The accounts table as a newer Mosaic might make it: with a state this one has no name
    // for. `CREATE TABLE IF NOT EXISTS` leaves the table as it finds it.
    let vault = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(vault.path().join(".mosaic")).unwrap();
    Connection::open(vault.path().join(".mosaic/planner.sqlite3"))
        .unwrap()
        .execute_batch(
            "CREATE TABLE sync_accounts (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                name TEXT NOT NULL,
                config_json TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN
                    ('active', 'needs_credentials', 'needs_setup', 'disabled', 'held_by_policy')),
                status_detail TEXT,
                failures INTEGER NOT NULL DEFAULT 0,
                backoff_until TEXT,
                last_sync_at TEXT,
                last_error TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .unwrap();
    let bench = Bench::build(
        std::sync::Arc::new(crate::calendar_sync::testing::FakeCalDav::start(
            super::USER,
            super::PASSWORD,
        )),
        Some(vault),
        true,
    );
    bench.sync();
    // Something waits to be sent, and would be.
    bench.create_in(
        "work",
        super::timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    assert!(bench.planner.sync_has_outbound_work().unwrap());

    assert_eq!(
        other_program(&bench)
            .execute("UPDATE sync_accounts SET status = 'held_by_policy'", [])
            .unwrap(),
        1
    );
    // Read as paused, by the list and by whatever decides that a pass is worth making.
    let accounts = bench.planner.sync_accounts().unwrap();
    assert_eq!(
        accounts[0].status,
        crate::planner::SyncAccountStatus::Disabled
    );
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    // A pass sends nothing, in a dry run or for real, and changes nothing about the account.
    bench.server.take_requests();
    assert_eq!(bench.plan().outcome, SyncOutcome::Disabled);
    assert_eq!(
        bench.run(crate::calendar_sync::SyncMode::Apply).outcome,
        SyncOutcome::Disabled
    );
    assert!(bench.server.take_requests().is_empty());
    assert_eq!(bench.remote_titles("work"), Vec::<String>::new());
    let status: String = other_program(&bench)
        .query_row("SELECT status FROM sync_accounts", [], |row| row.get(0))
        .unwrap();
    assert_eq!(status, "held_by_policy");
    // The same vault opened again reads it the same way.
    let again = reopened(&bench);
    assert_eq!(
        again.planner.sync_accounts().unwrap()[0].status,
        crate::planner::SyncAccountStatus::Disabled
    );
    assert_eq!(
        again.run(crate::calendar_sync::SyncMode::Apply).outcome,
        SyncOutcome::Disabled
    );
    assert!(again.server.take_requests().is_empty());
}
