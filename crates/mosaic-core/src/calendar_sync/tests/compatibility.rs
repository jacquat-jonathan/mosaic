//! A vault that calendar sync has touched still opens in a Mosaic released before calendar sync
//! existed (1.2.0), and what that Mosaic does to synced events is picked up afterwards.
//!
//! 1.2.0 opens a planner database when its `user_version` is the one it knows (7, unchanged
//! here) and `PRAGMA quick_check` passes, and then reads and writes only its own tables. So the
//! proof is that sync adds tables, indexes and triggers of its own and alters nothing else.

use super::fixtures::{on_day, values};
use super::{Bench, actions, connect, timed};
use crate::calendar_sync::testing::{HOST, MemorySecrets};
use crate::calendar_sync::{AskedBy, SyncOutcome};
use crate::planner::{
    PlannerService, SCHEMA_VERSION, SYNC_SCHEMA_VERSION, SyncAccountStatus, SyncAction,
};
use rusqlite::Connection;
use std::collections::BTreeMap;
use std::path::Path;

fn open(vault: &Path) -> Connection {
    Connection::open(vault.join(".mosaic/planner.sqlite3")).unwrap()
}

/// Every table, index, trigger and view of a database, with the statement that made it.
fn objects(conn: &Connection) -> BTreeMap<(String, String), String> {
    let mut statement = conn
        .prepare("SELECT type, name, COALESCE(sql, '') FROM sqlite_master ORDER BY type, name")
        .unwrap();
    statement
        .query_map([], |row| {
            Ok((
                (row.get::<_, String>(0)?, row.get::<_, String>(1)?),
                row.get::<_, String>(2)?,
            ))
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn user_version(conn: &Connection) -> i64 {
    conn.pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap()
}

/// A synced vault with history: pulled events, a pushed one, a conflict, a trashed event.
fn used() -> Bench {
    let bench = Bench::on_disk();
    for (name, title, day) in [("a", "Alpha", 2), ("b", "Beta", 3), ("c", "Gamma", 4)] {
        bench
            .server
            .put("work", &format!("{name}.ics"), &on_day(name, title, day));
    }
    bench.sync();
    bench.create_in(
        "work",
        timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    let beta = bench.event("Beta").id;
    bench.retitle(&beta, "Beta (mine)");
    bench
        .server
        .put("work", "b.ics", &on_day("b", "Beta (theirs)", 9));
    bench.server.remove("work", "c.ics");
    bench.sync();
    assert_eq!(bench.planner.sync_conflicts(false).unwrap().len(), 1);
    bench
}

#[test]
fn a_vault_without_an_account_has_no_trace_of_calendar_sync() {
    let vault = tempfile::tempdir().unwrap();
    let planner = PlannerService::new(Some(vault.path().to_path_buf()));
    let event = planner
        .create_event(timed(
            "Local",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ))
        .unwrap();
    // Asking about sync creates nothing.
    assert!(planner.sync_accounts().unwrap().is_empty());
    assert!(planner.sync_calendars(None).unwrap().is_empty());
    assert!(planner.sync_log(None, 10).unwrap().is_empty());
    assert!(planner.sync_conflicts(true).unwrap().is_empty());
    assert!(planner.sync_event_infos().unwrap().is_empty());
    assert_eq!(planner.sync_event_info(&event.id).unwrap(), None);
    assert!(!planner.sync_has_outbound_work().unwrap());
    // Nor does a connection that fails.
    let server = crate::calendar_sync::testing::FakeCalDav::start("someone", "else");
    assert!(
        connect(
            &server,
            &planner,
            &MemorySecrets::default(),
            &server.url(HOST)
        )
        .is_err()
    );
    let names: Vec<String> = objects(&open(vault.path()))
        .into_keys()
        .map(|(_, name)| name)
        .filter(|name| name.contains("sync"))
        .collect();
    assert!(names.is_empty(), "{names:?}");
}

#[test]
fn calendar_sync_adds_its_own_tables_and_changes_nothing_an_older_mosaic_reads() {
    let plain_vault = tempfile::tempdir().unwrap();
    let plain = PlannerService::new(Some(plain_vault.path().to_path_buf()));
    plain
        .create_event(timed(
            "Local",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ))
        .unwrap();
    let before = objects(&open(plain_vault.path()));
    assert!(before.len() > 10);

    let bench = used();
    let conn = open(bench.vault.as_ref().unwrap().path());
    // What 1.2.0 checks before it opens a planner.
    assert_eq!(user_version(&conn), SCHEMA_VERSION);
    assert_eq!(
        SCHEMA_VERSION, 7,
        "1.2.0 opens version 7 and refuses anything newer"
    );
    assert_eq!(
        bench.planner.summary().unwrap().schema_version,
        SCHEMA_VERSION
    );
    let check: String = conn
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(check, "ok");
    let broken: Vec<String> = conn
        .prepare("PRAGMA foreign_key_check")
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(broken.is_empty(), "{broken:?}");

    let after = objects(&conn);
    // Everything that was there is there unchanged, statement for statement.
    for (key, sql) in &before {
        assert_eq!(after.get(key), Some(sql), "{key:?} changed");
    }
    // Everything else is sync's own and says so in its name.
    let added: Vec<&(String, String)> = after
        .keys()
        .filter(|key| !before.contains_key(key))
        .collect();
    assert!(added.len() >= 7, "{added:?}");
    for (kind, name) in added {
        assert!(
            name.starts_with("sync_") || name.starts_with("sqlite_autoindex_sync_"),
            "{kind} {name} was added outside calendar sync's own names"
        );
    }
    let sync_version: i64 = conn
        .query_row("SELECT version FROM sync_meta WHERE id = 1", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(sync_version, SYNC_SCHEMA_VERSION);
}

#[test]
fn a_synced_vault_reopens_where_it_left_off() {
    let bench = used();
    let before = bench.titles();
    let vault = bench.vault.as_ref().unwrap().path().to_path_buf();
    let reopened = Bench {
        planner: PlannerService::new(Some(vault)),
        server: bench.server.clone(),
        secrets: MemorySecrets::default(),
        account: bench.account.clone(),
        clock: super::TestClock::new(),
        vault: None,
        tokens: crate::calendar_sync::oauth::TokenCache::new(),
    };
    for (id, secret) in bench.secrets.all() {
        crate::calendar_subscriptions::SecretStore::set(&reopened.secrets, &id, &secret).unwrap();
    }
    assert_eq!(reopened.titles(), before);
    assert_eq!(reopened.planner.sync_accounts().unwrap().len(), 1);
    assert_eq!(reopened.planner.sync_conflicts(false).unwrap().len(), 1);
    // Nothing is downloaded or sent again.
    reopened.server.take_requests();
    assert!(actions(&reopened.sync()).is_empty());
    let requests = reopened.server.requests();
    assert!(
        requests
            .iter()
            .all(|request| !matches!(request.method.as_str(), "PUT" | "DELETE" | "GET"))
    );
    assert!(
        requests
            .iter()
            .all(|request| !request.body.contains("calendar-multiget"))
    );
}

#[test]
fn what_an_older_mosaic_does_to_synced_events_is_sent_by_the_next_pass() {
    let bench = Bench::on_disk();
    for (name, title, day) in [("a", "Alpha", 2), ("b", "Beta", 3), ("c", "Gamma", 4)] {
        bench
            .server
            .put("work", &format!("{name}.ics"), &on_day(name, title, day));
    }
    bench
        .server
        .put("work", "s.ics", &super::fixtures::series());
    bench.sync();
    let (alpha, beta) = (bench.event("Alpha").id, bench.event("Beta").id);
    let before = bench.server.names("work").len();

    // 1.2.0 has no idea about sync: it writes its own tables, as these statements do.
    let old_app = open(bench.vault.as_ref().unwrap().path());
    old_app
        .execute(
            "UPDATE events SET title = 'Alpha (old Mosaic)', revision = revision + 1 WHERE id = ?1",
            [&alpha],
        )
        .unwrap();
    old_app
        .execute(
            "UPDATE events SET archived_at = '2026-03-01T00:00:00.000Z',
               trashed_at = '2026-03-01T00:00:00.000Z', revision = revision + 1 WHERE id = ?1",
            [&beta],
        )
        .unwrap();
    old_app
        .execute(
            "INSERT INTO events(id, series_id, title, description, location, meeting_url,
               participants_json, epic_id, color, all_day, start_value, end_value, timezone,
               recurrence_rule, revision, created_at, updated_at)
             VALUES ('made-by-old', NULL, 'Made in old Mosaic', '', '', NULL, '[]', NULL, NULL, 0,
               '2026-04-10T10:00:00.000Z', '2026-04-10T11:00:00.000Z', 'UTC', NULL, 1,
               '2026-03-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z')",
            [],
        )
        .unwrap();
    drop(old_app);

    assert!(bench.planner.sync_has_outbound_work().unwrap());
    bench.server.take_requests();
    let report = bench.sync();
    let mut seen = actions(&report);
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PushUpdate, "Alpha (old Mosaic)".to_string()),
            (SyncAction::PushDelete, "Beta".to_string()),
        ]
    );
    assert_eq!(
        values(&bench.server.get("work", "a.ics").unwrap(), "SUMMARY"),
        ["Alpha (old Mosaic)"]
    );
    assert_eq!(bench.server.get("work", "b.ics"), None);
    // An event made in the old Mosaic is an ordinary local event: it isn't uploaded.
    assert_eq!(bench.server.names("work").len(), before - 1);
    assert_eq!(bench.planner.sync_event_info("made-by-old").unwrap(), None);
    assert_eq!(bench.by_id("made-by-old").title, "Made in old Mosaic");
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
}

#[test]
fn sync_data_written_by_a_newer_mosaic_is_left_alone() {
    let bench = used();
    let alpha = bench.event("Alpha").id;
    let provider = bench.provider();
    let conn = open(bench.vault.as_ref().unwrap().path());
    conn.execute(
        "UPDATE sync_meta SET version = ?1",
        [SYNC_SCHEMA_VERSION + 1],
    )
    .unwrap();
    drop(conn);
    // This Mosaic doesn't sync what it may not understand, and says why.
    let error = bench.planner.sync_accounts().unwrap_err().to_string();
    assert!(error.contains("newer Mosaic"), "{error}");
    bench.server.take_requests();
    let engine = crate::calendar_sync::SyncEngine::new(&bench.planner, &provider);
    assert!(
        super::block_on(
            engine.sync_account(&bench.account.id, crate::calendar_sync::SyncMode::Apply)
        )
        .is_err()
    );
    assert!(bench.server.requests().is_empty());
    // The planner itself keeps working.
    assert_eq!(
        user_version(&open(bench.vault.as_ref().unwrap().path())),
        SCHEMA_VERSION
    );
    assert_eq!(
        bench.retitle(&alpha, "Alpha, still editable").title,
        "Alpha, still editable"
    );
}

/// A second Mosaic on the same Mac (the same Keychain) looking at the vault folder `root`.
fn mosaic_at(bench: &Bench, root: &Path) -> Bench {
    let secrets = MemorySecrets::default();
    for (id, secret) in bench.secrets.all() {
        crate::calendar_subscriptions::SecretStore::set(&secrets, &id, &secret).unwrap();
    }
    Bench {
        planner: PlannerService::new(Some(root.to_path_buf())),
        server: bench.server.clone(),
        secrets,
        account: bench.account.clone(),
        clock: super::TestClock::new(),
        vault: None,
        tokens: crate::calendar_sync::oauth::TokenCache::new(),
    }
}

/// A synced vault the app has opened (it has an id), with one event and an edit waiting.
fn identified() -> (Bench, std::path::PathBuf, tempfile::TempDir, String) {
    let bench = Bench::on_disk();
    let vault = std::fs::canonicalize(bench.vault.as_ref().unwrap().path()).unwrap();
    let support = tempfile::tempdir().unwrap();
    crate::vault_id::identify_with(&vault, Some(support.path())).unwrap();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let alpha = bench.event("Alpha").id;
    bench.retitle(&alpha, "Alpha (edited before the copy)");
    (bench, vault, support, alpha)
}

fn assert_does_not_sync(copy: &Bench) {
    copy.server.take_requests();
    let report = copy.run(crate::calendar_sync::SyncMode::Apply);
    assert_eq!(report.outcome, crate::calendar_sync::SyncOutcome::VaultCopy);
    assert_eq!(
        copy.plan().outcome,
        crate::calendar_sync::SyncOutcome::VaultCopy
    );
    assert!(copy.planner.sync_vault_is_copy().unwrap());
    assert!(!copy.planner.sync_has_outbound_work().unwrap());
    // Nor can more accounts be connected there, or a password be tried.
    let error = connect(
        &copy.server,
        &copy.planner,
        &copy.secrets,
        &copy.server.url(HOST),
    )
    .unwrap_err()
    .to_string();
    assert!(error.contains("copy of the one"), "{error}");
    let provider = copy.provider();
    let engine = crate::calendar_sync::SyncEngine::new(&copy.planner, &provider);
    assert!(super::block_on(engine.refresh_calendars(&copy.account.id)).is_err());
    // Nor does it record anything when this Mac's Keychain has no secret for the account, or
    // can't be read: not a status, not a log line, in a pass or a dry run.
    let id = crate::calendar_sync::secret_id(&copy.account.id);
    let saved = crate::calendar_subscriptions::SecretStore::get(&copy.secrets, &id).unwrap();
    let state = || {
        (
            copy.planner.sync_accounts().unwrap(),
            copy.planner.sync_log(None, 1000).unwrap().len(),
        )
    };
    let before = state();
    let modes = [
        crate::calendar_sync::SyncMode::Plan,
        crate::calendar_sync::SyncMode::Apply,
    ];
    crate::calendar_subscriptions::SecretStore::delete(&copy.secrets, &id);
    for mode in modes {
        let report = copy.pass_as_the_app(mode, crate::calendar_sync::AskedBy::Person);
        assert_eq!(report.outcome, crate::calendar_sync::SyncOutcome::VaultCopy);
    }
    crate::calendar_subscriptions::SecretStore::set(&copy.secrets, &id, &saved).unwrap();
    copy.secrets.fail_reads(true);
    for mode in modes {
        let report = copy.pass_as_the_app(mode, crate::calendar_sync::AskedBy::Person);
        assert_eq!(report.outcome, crate::calendar_sync::SyncOutcome::VaultCopy);
    }
    copy.secrets.fail_reads(false);
    assert_eq!(state(), before);
    assert!(
        copy.server.requests().is_empty(),
        "a copy of a vault sent something on its own"
    );
}

#[test]
fn a_vault_restored_from_a_backup_keeps_its_calendars_but_syncs_only_when_told_to() {
    let (bench, vault, support, alpha) = identified();
    let out = tempfile::tempdir().unwrap();
    let out_dir = std::fs::canonicalize(out.path()).unwrap();
    let (bundle, restored_to) = (out_dir.join("bundle"), out_dir.join("restored"));
    crate::backup::create(
        &vault,
        &bundle,
        support.path(),
        crate::backup::BackupOptions::default(),
    )
    .unwrap();
    // Life goes on in the original: the edit is sent, and the event changes again elsewhere.
    bench.sync();
    assert_eq!(
        bench.remote_titles("work"),
        ["Alpha (edited before the copy)"]
    );
    bench
        .server
        .put("work", "a.ics", &on_day("a", "Alpha (newest)", 12));
    bench.sync();

    crate::backup::restore(&bundle, &restored_to, support.path(), false).unwrap();
    let restored = mosaic_at(&bench, &restored_to);
    // The restored vault has the account, the events and the edit that was waiting...
    assert_eq!(restored.planner.sync_accounts().unwrap().len(), 1);
    assert_eq!(
        restored.by_id(&alpha).title,
        "Alpha (edited before the copy)"
    );
    // ...and sends none of it on its own.
    assert_does_not_sync(&restored);
    assert_eq!(bench.remote_titles("work"), ["Alpha (newest)"]);

    // The person chooses to sync from the restored vault: it catches up like any device that
    // was away, and its old edit doesn't overwrite what happened since.
    restored.planner.sync_adopt_vault().unwrap();
    restored.server.take_requests();
    let report = restored.sync();
    assert!(restored.writes().is_empty(), "{report:?}");
    assert_eq!(restored.by_id(&alpha).title, "Alpha (newest)");
    let kept = restored.planner.sync_conflicts(false).unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].local.master.title, "Alpha (edited before the copy)");
    assert_eq!(bench.remote_titles("work"), ["Alpha (newest)"]);
    // The original is untouched by all this and keeps syncing.
    assert!(bench.planner.sync_in_home_vault().unwrap());
    assert!(actions(&bench.sync()).is_empty());
}

/// `mosaic backup restore` never writes over a folder, so restoring "over" a damaged vault means
/// moving it out of the way (or to the Trash) and restoring to the path it had. On the same Mac,
/// with the password still in the Keychain, that restored vault is still a copy.
#[test]
fn a_vault_restored_to_the_folder_it_was_backed_up_from_is_a_copy_too() {
    let (bench, vault, support, alpha) = identified();
    let original_id = crate::vault_id::identify_with(&vault, Some(support.path()))
        .unwrap()
        .id;
    let out = tempfile::tempdir().unwrap();
    let bundle = std::fs::canonicalize(out.path()).unwrap().join("bundle");
    crate::backup::create(
        &vault,
        &bundle,
        support.path(),
        crate::backup::BackupOptions::default(),
    )
    .unwrap();
    // After the backup: the waiting edit is sent, the event changes again on the phone and a
    // new one is added there.
    bench.sync();
    bench
        .server
        .put("work", "a.ics", &on_day("a", "Alpha (newest)", 12));
    bench.server.put("work", "b.ics", &on_day("b", "Beta", 13));
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha (newest)", "Beta"]);

    // The vault is moved out of the way and the backup restored where it was.
    let aside = vault.with_file_name(format!(
        "{}-damaged",
        vault.file_name().unwrap().to_string_lossy()
    ));
    std::fs::rename(&vault, &aside).unwrap();
    crate::backup::restore(&bundle, &vault, support.path(), false).unwrap();
    // The app opens it: it keeps the id the restore gave it, which is not the original's.
    let opened = crate::vault_id::identify_with(&vault, Some(support.path())).unwrap();
    assert_ne!(opened.id, original_id);
    assert_eq!(
        crate::vault_id::identify_with(&vault, Some(support.path()))
            .unwrap()
            .id,
        opened.id
    );
    let restored = mosaic_at(&bench, &vault);
    assert_eq!(restored.planner.sync_accounts().unwrap().len(), 1);
    assert_eq!(
        restored.by_id(&alpha).title,
        "Alpha (edited before the copy)"
    );
    // It sends nothing and deletes nothing on its own, at the same path on the same Mac.
    assert_does_not_sync(&restored);
    assert_eq!(bench.remote_titles("work"), ["Alpha (newest)", "Beta"]);

    // Chosen to sync from, it catches up: the newer server version wins, the old edit is kept
    // as a conflict record, the new event comes in, and nothing is written to the server.
    restored.planner.sync_adopt_vault().unwrap();
    restored.server.take_requests();
    let report = restored.sync();
    assert!(restored.writes().is_empty(), "{report:?}");
    assert_eq!(restored.by_id(&alpha).title, "Alpha (newest)");
    assert_eq!(restored.titles(), ["Alpha (newest)", "Beta"]);
    let kept = restored.planner.sync_conflicts(false).unwrap();
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].local.master.title, "Alpha (edited before the copy)");
    assert_eq!(bench.remote_titles("work"), ["Alpha (newest)", "Beta"]);
    drop(restored);
    std::fs::remove_dir_all(&aside).unwrap();
}

#[test]
fn a_vault_restored_from_an_encrypted_backup_on_another_mac_asks_for_the_password_and_imports_nothing_twice()
 {
    let (bench, vault, support, alpha) = identified();
    let out = tempfile::tempdir().unwrap();
    let out_dir = std::fs::canonicalize(out.path()).unwrap();
    let (bundle, restored_to) = (
        out_dir.join("vault.mosaic-backup.age"),
        out_dir.join("restored"),
    );
    let passphrase = || crate::backup::Passphrase::new("correct horse battery staple".into());
    let manifest = crate::backup::create_encrypted_quickly(
        &vault,
        &bundle,
        support.path(),
        crate::backup::BackupOptions::default(),
        &passphrase(),
    )
    .unwrap();
    assert!(manifest.encrypted);
    crate::backup::restore_encrypted(&bundle, &restored_to, support.path(), false, &passphrase())
        .unwrap();

    // On this Mac, whose Keychain still has the password, the restored vault is a copy: it has
    // the account and sends nothing on its own.
    let here = mosaic_at(&bench, &restored_to);
    assert_eq!(here.planner.sync_accounts().unwrap().len(), 1);
    assert_does_not_sync(&here);
    drop(here);

    // On another Mac: the Keychain is not in the backup.
    let there = Bench {
        planner: PlannerService::new(Some(restored_to.clone())),
        server: bench.server.clone(),
        secrets: MemorySecrets::default(),
        account: bench.account.clone(),
        clock: super::TestClock::new(),
        vault: None,
        tokens: crate::calendar_sync::oauth::TokenCache::new(),
    };
    there.server.take_requests();
    let pass = || there.pass_as_the_app(crate::calendar_sync::SyncMode::Apply, AskedBy::Schedule);
    assert_eq!(pass().outcome, SyncOutcome::VaultCopy);
    // Chosen to sync from there, it asks for the password (Reconnect) before it asks anything
    // of the server.
    there.planner.sync_adopt_vault().unwrap();
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    let stored = || there.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(stored().status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(
        stored().status_detail.as_deref(),
        Some(crate::calendar_sync::caldav::PASSWORD_MISSING)
    );
    assert!(there.server.requests().is_empty());
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);

    // The password entered there: the same account, and nothing comes in twice.
    super::block_on(crate::calendar_sync::caldav::update_password(
        &there.planner,
        &there.secrets,
        there.server.network(),
        &there.account.id,
        super::PASSWORD,
    ))
    .unwrap();
    assert_eq!(stored().status, SyncAccountStatus::Active);
    assert_eq!(stored().id, bench.account.id);
    there.sync();
    assert_eq!(there.events().len(), 1);
    assert_eq!(there.by_id(&alpha).title, "Alpha (edited before the copy)");
    assert_eq!(
        bench.remote_titles("work"),
        ["Alpha (edited before the copy)"]
    );
}

#[test]
fn a_duplicated_vault_does_not_sync_and_a_moved_one_does() {
    let (bench, vault, support, alpha) = identified();
    // Everything is in the database file before the folder is copied.
    open(&vault)
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))
        .unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let copy_root = std::fs::canonicalize(elsewhere.path())
        .unwrap()
        .join("Vault copy");
    std::fs::create_dir_all(copy_root.join(".mosaic")).unwrap();
    for name in ["planner.sqlite3", "vault.json"] {
        std::fs::copy(
            vault.join(".mosaic").join(name),
            copy_root.join(".mosaic").join(name),
        )
        .unwrap();
    }
    let copy = mosaic_at(&bench, &copy_root);
    assert_eq!(copy.by_id(&alpha).title, "Alpha (edited before the copy)");
    // Before the app has opened the copy, and after it gave the copy its own id.
    assert_does_not_sync(&copy);
    let copied = crate::vault_id::identify_with(&copy_root, Some(support.path())).unwrap();
    assert!(copied.copied_from.is_some());
    assert_does_not_sync(&copy);
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);

    // Removing the account there (its events stay) frees the copy to connect accounts itself.
    crate::calendar_sync::remove_account(&copy.planner, &copy.secrets, &copy.account.id, false)
        .unwrap();
    assert!(copy.planner.sync_in_home_vault().unwrap());
    assert_eq!(copy.by_id(&alpha).title, "Alpha (edited before the copy)");
    let (account, _) = connect(
        &copy.server,
        &copy.planner,
        &copy.secrets,
        &copy.server.url(HOST),
    )
    .unwrap();
    assert_ne!(account.id, bench.account.id);

    // The original, moved to another folder, is still the same vault.
    let moved = vault.with_file_name(format!(
        "{}-moved",
        vault.file_name().unwrap().to_string_lossy()
    ));
    std::fs::rename(&vault, &moved).unwrap();
    let after_move = mosaic_at(&bench, &moved);
    assert!(after_move.planner.sync_in_home_vault().unwrap());
    after_move.sync();
    assert_eq!(
        bench.remote_titles("work"),
        ["Alpha (edited before the copy)"]
    );
    drop(after_move);
    std::fs::rename(&moved, &vault).unwrap();
}
