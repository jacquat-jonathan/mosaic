//! Whatever two people do to the same few events, in whatever order, and whenever the passes
//! happen to run: both sides end up the same, and no edit made in Mosaic disappears without
//! having been sent or kept as a conflict.

use super::fixtures::{on_day, values};
use super::{Bench, actions, assert_writes_conditional, timed};
use crate::calendar_sync::SyncMode;
use proptest::prelude::*;
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub(super) enum Op {
    /// The person edits the `n`-th event in Mosaic and moves it to a day.
    LocalEdit(usize, u32),
    LocalTrash(usize),
    LocalRestore(usize),
    LocalCreate(u32),
    /// Someone edits it elsewhere (a phone, the web).
    RemoteEdit(usize, u32),
    RemoteDelete(usize),
    RemoteCreate(u32),
    Sync,
}

pub(super) fn op() -> impl Strategy<Value = Op> {
    prop_oneof![
        4 => (0..8usize, 1..28u32).prop_map(|(event, day)| Op::LocalEdit(event, day)),
        2 => (0..8usize).prop_map(Op::LocalTrash),
        1 => (0..8usize).prop_map(Op::LocalRestore),
        1 => (1..28u32).prop_map(Op::LocalCreate),
        4 => (0..8usize, 1..28u32).prop_map(|(event, day)| Op::RemoteEdit(event, day)),
        2 => (0..8usize).prop_map(Op::RemoteDelete),
        1 => (1..28u32).prop_map(Op::RemoteCreate),
        3 => Just(Op::Sync),
    ]
}

/// One edit somebody made, and whether they replaced it themselves before any pass ran.
struct Edit {
    uid: String,
    title: String,
    replaced: bool,
    /// A pass has run since: whatever happens to the event now, this edit had its chance.
    passed: bool,
}

impl Edit {
    fn new(uid: String, title: String) -> Self {
        Self {
            uid,
            title,
            replaced: false,
            passed: false,
        }
    }
}

struct World {
    bench: Bench,
    uids: Vec<String>,
    counter: u32,
    local_edits: Vec<Edit>,
    remote_edits: Vec<Edit>,
    /// Every title Mosaic showed after a pass.
    shown: BTreeSet<String>,
}

impl World {
    fn new() -> Self {
        let bench = Bench::on_disk();
        let mut uids = Vec::new();
        for index in 0..4 {
            let uid = format!("p{index}");
            bench.server.put(
                "work",
                &format!("{uid}.ics"),
                &on_day(&uid, &format!("P{index}"), 1 + index),
            );
            uids.push(uid);
        }
        let mut world = Self {
            bench,
            uids,
            counter: 0,
            local_edits: Vec::new(),
            remote_edits: Vec::new(),
            shown: BTreeSet::new(),
        };
        world.pass();
        world
    }

    fn next(&mut self) -> u32 {
        self.counter += 1;
        self.counter
    }

    /// The Mosaic event of an identity, if Mosaic has it (in Trash or not).
    fn local(&self, uid: &str) -> Option<crate::planner::PlannerEvent> {
        let db = self
            .bench
            .vault
            .as_ref()
            .unwrap()
            .path()
            .join(".mosaic/planner.sqlite3");
        let conn = rusqlite::Connection::open(db).unwrap();
        let id: Option<String> = conn
            .query_row(
                "SELECT event_id FROM sync_links WHERE uid = ?1 AND event_id IS NOT NULL",
                [uid],
                |row| row.get(0),
            )
            .ok();
        id.map(|id| self.bench.by_id(&id))
    }

    /// Where the server keeps an identity, with its title and day.
    fn remote(&self, uid: &str) -> Option<(String, String, u32)> {
        self.bench
            .server
            .data(|data| data.events("work"))
            .into_iter()
            .find(|(_, body)| values(body, "UID") == [uid])
            .map(|(name, body)| {
                let (title, day) = remote_state(&body);
                (name, title, day)
            })
    }

    fn replace(edits: &mut [Edit], uid: &str) {
        for edit in edits
            .iter_mut()
            .filter(|edit| edit.uid == uid && !edit.passed)
        {
            edit.replaced = true;
        }
    }

    fn apply(&mut self, op: &Op) {
        match op {
            Op::LocalEdit(event, day) => {
                let uid = self.uids[event % self.uids.len()].clone();
                let Some(local) = self.local(&uid).filter(|local| local.trashed_at.is_none())
                else {
                    return;
                };
                let title = format!("L{}", self.next());
                self.bench.edit(&local.id, |update| {
                    update.title.clone_from(&title);
                    update.start_value = format!("2026-04-{day:02}T10:00:00Z");
                    update.end_value = format!("2026-04-{day:02}T11:00:00Z");
                });
                Self::replace(&mut self.local_edits, &uid);
                self.local_edits.push(Edit::new(uid, title));
            }
            Op::LocalTrash(event) => {
                let uid = &self.uids[event % self.uids.len()];
                if let Some(local) = self.local(uid).filter(|local| local.trashed_at.is_none()) {
                    self.bench.trash(&local.id);
                }
            }
            Op::LocalRestore(event) => {
                let uid = &self.uids[event % self.uids.len()];
                if let Some(local) = self.local(uid).filter(|local| local.trashed_at.is_some()) {
                    self.bench
                        .planner
                        .restore_event(&local.id, local.revision)
                        .unwrap();
                }
            }
            Op::LocalCreate(day) => {
                let title = format!("L{}", self.next());
                let created = self.bench.create_in(
                    "work",
                    timed(
                        &title,
                        &format!("2026-04-{day:02}T10:00:00Z"),
                        &format!("2026-04-{day:02}T11:00:00Z"),
                        "Europe/Zurich",
                    ),
                );
                let uid = format!("mosaic-{}@local", created.id);
                self.uids.push(uid.clone());
                self.local_edits.push(Edit::new(uid, title));
            }
            Op::RemoteEdit(event, day) => {
                let uid = self.uids[event % self.uids.len()].clone();
                let Some((name, _, _)) = self.remote(&uid) else {
                    return;
                };
                let title = format!("R{}", self.next());
                self.bench
                    .server
                    .put("work", &name, &on_day(&uid, &title, *day));
                Self::replace(&mut self.remote_edits, &uid);
                self.remote_edits.push(Edit::new(uid, title));
            }
            Op::RemoteDelete(event) => {
                let uid = self.uids[event % self.uids.len()].clone();
                if let Some((name, _, _)) = self.remote(&uid) {
                    self.bench.server.remove("work", &name);
                    Self::replace(&mut self.remote_edits, &uid);
                }
            }
            Op::RemoteCreate(day) => {
                let number = self.next();
                let (uid, title) = (format!("r{number}"), format!("R{number}"));
                self.bench
                    .server
                    .put("work", &format!("{uid}.ics"), &on_day(&uid, &title, *day));
                self.uids.push(uid.clone());
                self.remote_edits.push(Edit::new(uid, title));
            }
            Op::Sync => self.pass(),
        }
    }

    /// One pass; when it asks whether many deletions are meant, the person says yes.
    fn pass(&mut self) {
        let mut report = self.bench.sync();
        for _ in 0..2 {
            let asked: Vec<String> = report
                .calendars
                .iter()
                .filter(|calendar| calendar.needs_confirmation.is_some())
                .map(|calendar| calendar.calendar_id.clone())
                .collect();
            if asked.is_empty() {
                break;
            }
            for calendar in asked {
                self.bench
                    .planner
                    .sync_confirm_deletions(&calendar)
                    .unwrap();
            }
            report = self.bench.sync();
        }
        assert!(
            report
                .calendars
                .iter()
                .all(|calendar| calendar.needs_confirmation.is_none()),
            "{report:?}"
        );
        // An edit whose event sat in the Trash through the pass has not had its chance: there
        // was nothing to send (the event can be gone on both sides), and its author may still
        // take the event out and write over it. An edit of an event that was in view is held
        // to the rule from here on, so one that a pass left unsent and a later edit then
        // replaced is still found missing.
        let in_trash: BTreeSet<String> = self
            .local_edits
            .iter()
            .filter(|edit| !edit.passed)
            .map(|edit| edit.uid.clone())
            .filter(|uid| {
                self.local(uid)
                    .is_some_and(|local| local.trashed_at.is_some())
            })
            .collect();
        for edit in &mut self.local_edits {
            edit.passed |= !in_trash.contains(&edit.uid);
        }
        for edit in &mut self.remote_edits {
            edit.passed = true;
        }
        self.shown.extend(
            self.bench
                .planner
                .events(true, true)
                .unwrap()
                .into_iter()
                .map(|event| event.title),
        );
    }

    /// What Mosaic shows of the synced calendar: title and day of every event not in Trash.
    fn local_state(&self) -> BTreeSet<(String, u32)> {
        self.bench
            .events()
            .into_iter()
            .filter(|event| event.trashed_at.is_none())
            .map(|event| (event.title, event.start_value[8..10].parse().unwrap()))
            .collect()
    }

    fn remote_state(&self) -> BTreeSet<(String, u32)> {
        self.bench
            .server
            .data(|data| data.events("work"))
            .into_iter()
            .map(|(_, body)| remote_state(&body))
            .collect()
    }
}

/// The title and day of an event as the server has it, whoever wrote it last.
fn remote_state(body: &str) -> (String, u32) {
    let title = values(body, "SUMMARY").remove(0);
    let start = values(body, "DTSTART").remove(0);
    (title, start[6..8].parse().unwrap())
}

pub(super) fn check(ops: &[Op]) -> Result<(), TestCaseError> {
    let mut world = World::new();
    for op in ops {
        world.apply(op);
    }
    world.pass();
    world.pass();

    // Both sides are the same.
    prop_assert_eq!(
        world.local_state(),
        world.remote_state(),
        "the two sides differ"
    );
    prop_assert!(!world.bench.planner.sync_has_outbound_work().unwrap());
    // And stay so: another pass has nothing to do and sends nothing.
    world.bench.server.take_requests();
    let report = world.bench.run(SyncMode::Apply);
    prop_assert!(
        actions(&report).is_empty(),
        "a pass after settling did something: {:?}",
        report
    );
    prop_assert!(world.bench.writes().is_empty());
    assert_writes_conditional(&world.bench.server.requests());

    // No edit made in Mosaic is lost: it is what Mosaic shows, or it was sent, or it is kept
    // as a conflict, or its author replaced it before any pass.
    let current: BTreeSet<String> = world
        .bench
        .planner
        .events(true, true)
        .unwrap()
        .into_iter()
        .map(|event| event.title)
        .collect();
    let kept: BTreeSet<String> = world
        .bench
        .planner
        .sync_conflicts(true)
        .unwrap()
        .into_iter()
        .map(|conflict| conflict.local.master.title)
        .collect();
    let sent: BTreeSet<String> = world
        .bench
        .planner
        .sync_log(None, 500)
        .unwrap()
        .into_iter()
        .filter(|entry| entry.action.starts_with("push_") && entry.result == "ok")
        .map(|entry| entry.title)
        .collect();
    for edit in &world.local_edits {
        prop_assert!(
            current.contains(&edit.title)
                || sent.contains(&edit.title)
                || kept.contains(&edit.title)
                || edit.replaced,
            "the edit {} made in Mosaic is gone without a trace",
            edit.title
        );
    }
    // No edit made elsewhere is lost either: Mosaic showed it, or its author replaced it.
    for edit in &world.remote_edits {
        prop_assert!(
            world.shown.contains(&edit.title) || edit.replaced,
            "the edit {} made on the server never reached Mosaic",
            edit.title
        );
    }
    Ok(())
}

proptest! {
    #![proptest_config(ProptestConfig {
        cases: 96,
        failure_persistence: None,
        ..ProptestConfig::default()
    })]

    #[test]
    fn any_interleaving_of_edits_on_both_sides_converges_without_losing_an_edit(
        ops in proptest::collection::vec(op(), 1..24)
    ) {
        check(&ops)?;
    }
}

#[test]
pub(super) fn the_interleavings_that_matter_most_converge() {
    use Op::*;
    for ops in [
        vec![LocalEdit(0, 5), RemoteEdit(0, 6)],
        vec![LocalEdit(0, 5), RemoteDelete(0)],
        vec![LocalTrash(0), RemoteEdit(0, 6)],
        vec![LocalTrash(0), RemoteDelete(0)],
        vec![LocalTrash(0), Sync, LocalRestore(0)],
        vec![LocalTrash(0), LocalRestore(0)],
        vec![
            LocalCreate(3),
            LocalEdit(4, 9),
            Sync,
            RemoteEdit(4, 2),
            LocalTrash(4),
        ],
        vec![RemoteCreate(3), RemoteDelete(4), RemoteCreate(7)],
        vec![
            RemoteDelete(0),
            RemoteDelete(1),
            RemoteDelete(2),
            RemoteDelete(3),
        ],
        vec![LocalTrash(0), LocalTrash(1), LocalTrash(2), LocalTrash(3)],
        vec![
            LocalEdit(1, 4),
            LocalEdit(1, 5),
            Sync,
            RemoteEdit(1, 6),
            RemoteEdit(1, 7),
            Sync,
        ],
        vec![RemoteDelete(2), Sync, LocalRestore(2), LocalEdit(2, 9)],
        // An edit that went to the Trash with its event, on both sides, and that its author
        // wrote over after taking the event out again.
        vec![
            LocalEdit(0, 5),
            LocalTrash(0),
            RemoteDelete(0),
            Sync,
            LocalRestore(0),
            LocalEdit(0, 6),
        ],
    ] {
        check(&ops).unwrap_or_else(|error| panic!("{ops:?}: {error}"));
    }
}
