//! Whatever two people do to the same few events, in whatever order, and whenever the passes
//! happen to run: both sides end up the same, and no edit made in Mosaic disappears without
//! having been sent or kept as a conflict. One of the events repeats, and its occurrences are
//! skipped and edited elsewhere too.
//!
//! The server side is reached through [`RemoteSide`] and the Mosaic around it through
//! [`Harness`], so a service with a fake of its own can run the same model ([`check_with`]);
//! [`CalDavSide`] and the [`Bench`] are the CalDAV server's.

use super::fixtures::{crlf, lines, on_day, values};
use super::{Bench, actions, assert_writes_conditional, timed, update_of};
use crate::calendar_sync::engine::{SyncMode, SyncReport};
use crate::calendar_sync::testing::FakeCalDav;
use crate::planner::{CreateEvent, PlannerEvent, PlannerService, UpdateEvent};
use chrono::{Duration, NaiveDate};
use proptest::prelude::*;
use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

/// What someone does to the synced calendar elsewhere (a phone, the web), and what the server
/// holds, by event identity. Days are days of April 2026; the repeating event repeats daily.
pub(super) trait RemoteSide {
    /// Writes the event as a one-off on `day` with `title`, over what the server had for it.
    fn put(&self, uid: &str, title: &str, day: u32);
    /// Deletes the event. `false`: the server has no such event.
    fn remove(&self, uid: &str) -> bool;
    /// Gives the `n`-th occurrence (from 0) of a repeating event another title. `false`: no
    /// such event, or it doesn't repeat that often.
    fn edit_occurrence(&self, uid: &str, n: u32, title: &str) -> bool;
    /// Skips the `n`-th occurrence of a repeating event. `false` as for `edit_occurrence`.
    fn delete_occurrence(&self, uid: &str, n: u32) -> bool;
    fn has(&self, uid: &str) -> bool;
    /// Every occurrence the server's events show: title and day.
    fn state(&self) -> BTreeSet<(String, u32)>;
}

/// The CalDAV server's calendar `work` as a [`RemoteSide`].
pub(super) struct CalDavSide<'a>(pub &'a FakeCalDav);

impl CalDavSide<'_> {
    fn find(&self, uid: &str) -> Option<(String, String)> {
        self.0
            .data(|data| data.events("work"))
            .into_iter()
            .find(|(_, body)| values(body, "UID").first().map(String::as_str) == Some(uid))
    }

    /// Rewrites the occurrence `n` of a daily series: `title` gives it that title, `None` skips it.
    fn occurrence(&self, uid: &str, n: u32, title: Option<&str>) -> bool {
        let Some((name, body)) = self.find(uid) else {
            return false;
        };
        let mut item = Item::read(&body);
        let Some(master) = item.master() else {
            return false;
        };
        let Some(count) = daily_count(&item.events[master]) else {
            return false;
        };
        if n >= count {
            return false;
        }
        let (start_head, start) = item.property(master, "DTSTART").unwrap();
        let (end_head, end) = item.property(master, "DTEND").unwrap();
        let at = |value: &str| format!("{}{}", shifted(&value[..8], n), &value[8..]);
        let (recurrence, params) = (at(&start), &start_head["DTSTART".len()..]);
        item.events.retain(|event| {
            property(event, "RECURRENCE-ID").is_none_or(|(_, value)| value != recurrence)
        });
        let master = item.master().unwrap();
        // Skipped or edited: never both, as a server keeps it.
        item.events[master].retain(|line| {
            !(line.starts_with("EXDATE") && line.split_once(':').unwrap().1 == recurrence)
        });
        match title {
            Some(title) => item.events.push(vec![
                "BEGIN:VEVENT".into(),
                format!("UID:{uid}"),
                "DTSTAMP:20260101T000000Z".into(),
                format!("RECURRENCE-ID{params}:{recurrence}"),
                format!("DTSTART{params}:{recurrence}"),
                format!("DTEND{}:{}", &end_head["DTEND".len()..], at(&end)),
                format!("SUMMARY:{title}"),
                "END:VEVENT".into(),
            ]),
            None => {
                let event = &mut item.events[master];
                let rule = event
                    .iter()
                    .position(|line| line.starts_with("RRULE"))
                    .unwrap();
                event.insert(rule + 1, format!("EXDATE{params}:{recurrence}"));
            }
        }
        self.0.put("work", &name, &item.write());
        true
    }
}

impl RemoteSide for CalDavSide<'_> {
    fn put(&self, uid: &str, title: &str, day: u32) {
        let name = self
            .find(uid)
            .map_or_else(|| format!("{uid}.ics"), |(name, _)| name);
        self.0.put("work", &name, &on_day(uid, title, day));
    }

    fn remove(&self, uid: &str) -> bool {
        self.find(uid)
            .is_some_and(|(name, _)| self.0.remove("work", &name))
    }

    fn edit_occurrence(&self, uid: &str, n: u32, title: &str) -> bool {
        self.occurrence(uid, n, Some(title))
    }

    fn delete_occurrence(&self, uid: &str, n: u32) -> bool {
        self.occurrence(uid, n, None)
    }

    fn has(&self, uid: &str) -> bool {
        self.find(uid).is_some()
    }

    fn state(&self) -> BTreeSet<(String, u32)> {
        self.0
            .data(|data| data.events("work"))
            .into_iter()
            .flat_map(|(_, body)| Item::read(&body).occurrences())
            .collect()
    }
}

/// An item's events, each as its unfolded lines from `BEGIN:VEVENT` to `END:VEVENT`; the rest
/// of the item (zones included) is kept as it was.
struct Item {
    head: Vec<String>,
    events: Vec<Vec<String>>,
    tail: Vec<String>,
}

impl Item {
    fn read(body: &str) -> Self {
        let (mut head, mut events, mut tail) = (Vec::new(), Vec::<Vec<String>>::new(), Vec::new());
        let mut inside = false;
        for line in lines(body) {
            if line == "BEGIN:VEVENT" {
                inside = true;
                events.push(Vec::new());
            }
            if inside {
                events.last_mut().unwrap().push(line.clone());
            } else if events.is_empty() {
                head.push(line);
            } else {
                tail.push(line);
            }
            if inside && events.last().unwrap().last().map(String::as_str) == Some("END:VEVENT") {
                inside = false;
            }
        }
        Self { head, events, tail }
    }

    fn write(&self) -> String {
        let all: Vec<&str> = self
            .head
            .iter()
            .chain(self.events.iter().flatten())
            .chain(&self.tail)
            .map(String::as_str)
            .collect();
        crlf(&all.join("\n"))
    }

    fn master(&self) -> Option<usize> {
        self.events
            .iter()
            .position(|event| property(event, "RECURRENCE-ID").is_none())
    }

    fn property(&self, event: usize, name: &str) -> Option<(String, String)> {
        property(&self.events[event], name)
    }

    /// Title and day of every occurrence the item shows.
    fn occurrences(&self) -> Vec<(String, u32)> {
        let Some(master) = self.master() else {
            return Vec::new();
        };
        let event = &self.events[master];
        let title = property(event, "SUMMARY")
            .map(|(_, value)| value)
            .unwrap_or_default();
        let (_, start) = property(event, "DTSTART").unwrap();
        let Some(count) = daily_count(event) else {
            assert!(
                property(event, "RRULE").is_none(),
                "a rule the model doesn't know"
            );
            return vec![(title, day(&start))];
        };
        let skipped: BTreeSet<String> = event
            .iter()
            .filter(|line| line.starts_with("EXDATE"))
            .flat_map(|line| line.split_once(':').unwrap().1.split(','))
            .map(|value| value[..8].to_string())
            .collect();
        let edited: BTreeMap<String, &Vec<String>> = self
            .events
            .iter()
            .filter_map(|event| {
                property(event, "RECURRENCE-ID").map(|(_, value)| (value[..8].to_string(), event))
            })
            .collect();
        (0..count)
            .filter_map(|n| {
                let date = shifted(&start[..8], n);
                if skipped.contains(&date) {
                    return None;
                }
                Some(match edited.get(&date) {
                    Some(child)
                        if property(child, "STATUS").is_some_and(|(_, v)| v == "CANCELLED") =>
                    {
                        return None;
                    }
                    Some(child) => (
                        property(child, "SUMMARY")
                            .map(|(_, value)| value)
                            .unwrap_or_default(),
                        day(&property(child, "DTSTART").unwrap().1),
                    ),
                    None => (title.clone(), day(&date)),
                })
            })
            .collect()
    }
}

/// The head (name and parameters) and value of a property of one event.
fn property(event: &[String], name: &str) -> Option<(String, String)> {
    event.iter().find_map(|line| {
        let (head, value) = line.split_once(':')?;
        (head.split(';').next()? == name).then(|| (head.to_string(), value.to_string()))
    })
}

/// The `COUNT` of a daily rule; `None` without one, or for any other rule.
fn daily_count(event: &[String]) -> Option<u32> {
    let (_, rule) = property(event, "RRULE")?;
    let mut parts = rule.split(';');
    (parts.next()? == "FREQ=DAILY").then_some(())?;
    parts.find_map(|part| part.strip_prefix("COUNT=")?.parse().ok())
}

/// `date` (`YYYYMMDD`) `days` later.
fn shifted(date: &str, days: u32) -> String {
    let date = NaiveDate::parse_from_str(date, "%Y%m%d").unwrap();
    (date + Duration::days(i64::from(days)))
        .format("%Y%m%d")
        .to_string()
}

fn day(value: &str) -> u32 {
    value[6..8].parse().unwrap()
}

/// A daily event, three times from `day`.
fn daily(uid: &str, title: &str, day: u32) -> String {
    crlf(&format!(
        "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//Example//Test//EN\nBEGIN:VEVENT\nUID:{uid}\n\
         DTSTAMP:20260101T000000Z\nDTSTART:202604{day:02}T100000Z\nDTEND:202604{day:02}T110000Z\n\
         RRULE:FREQ=DAILY;COUNT=3\nSUMMARY:{title}\nEND:VEVENT\nEND:VCALENDAR"
    ))
}

/// One Mosaic synced with one calendar of a service, for the model: the service's side, the
/// planner, and the passes.
pub(super) trait Harness {
    fn planner(&self) -> &PlannerService;
    /// The planner database of the vault.
    fn database(&self) -> PathBuf;
    fn side(&self) -> Box<dyn RemoteSide + '_>;
    /// Puts the model's starting events on the server: one-offs `p0`..`p2` and the daily
    /// `p3`, titled `P0`..`P3`, from day 1, 2, 3 and 4.
    fn seed(&self);
    /// One pass that must end normally.
    fn sync(&self) -> SyncReport;
    /// One pass, however it ends.
    fn run(&self) -> SyncReport;
    /// Creates an event in the synced calendar.
    fn create(&self, input: CreateEvent) -> PlannerEvent;
    /// Forgets the requests the server saw so far.
    fn forget_requests(&self);
    /// Whether the server saw a write since [`Harness::forget_requests`].
    fn wrote(&self) -> bool;
    /// Fails the test if a write the server saw was not conditional.
    fn assert_conditional(&self);
    /// The identity Mosaic gives the event the model calls `uid` (the same, unless the server
    /// names the events it makes itself).
    fn identity(&self, uid: &str) -> String {
        uid.to_string()
    }
}

impl Harness for Bench {
    fn planner(&self) -> &PlannerService {
        &self.planner
    }

    fn database(&self) -> PathBuf {
        self.vault
            .as_ref()
            .unwrap()
            .path()
            .join(".mosaic/planner.sqlite3")
    }

    fn side(&self) -> Box<dyn RemoteSide + '_> {
        Box::new(CalDavSide(&self.server))
    }

    fn seed(&self) {
        for index in 0..4 {
            let uid = format!("p{index}");
            // The last one repeats.
            let body = if index == 3 { daily } else { on_day };
            self.server.put(
                "work",
                &format!("{uid}.ics"),
                &body(&uid, &format!("P{index}"), 1 + index),
            );
        }
    }

    fn sync(&self) -> SyncReport {
        Bench::sync(self)
    }

    fn run(&self) -> SyncReport {
        Bench::run(self, SyncMode::Apply)
    }

    fn create(&self, input: CreateEvent) -> PlannerEvent {
        self.create_in("work", input)
    }

    fn forget_requests(&self) {
        self.server.take_requests();
    }

    fn wrote(&self) -> bool {
        !self.writes().is_empty()
    }

    fn assert_conditional(&self) {
        assert_writes_conditional(&self.server.requests());
    }
}

fn by_id(planner: &PlannerService, id: &str) -> PlannerEvent {
    planner
        .events(true, true)
        .unwrap()
        .into_iter()
        .find(|event| event.id == id)
        .unwrap_or_else(|| panic!("no event {id}"))
}

fn edit(planner: &PlannerService, id: &str, change: impl FnOnce(&mut UpdateEvent)) {
    let mut update = update_of(&by_id(planner, id));
    change(&mut update);
    planner.update_event(id, update).unwrap();
}

fn trash(planner: &PlannerService, id: &str) {
    let mut event = by_id(planner, id);
    if event.archived_at.is_none() {
        event = planner.archive_event(id, event.revision).unwrap();
    }
    planner.trash_event(id, event.revision).unwrap();
}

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
    /// Someone elsewhere gives the `n`-th occurrence of a repeating event another title.
    RemoteEditOccurrence(usize, u32),
    /// Someone elsewhere skips the `n`-th occurrence of a repeating event.
    RemoteDeleteOccurrence(usize, u32),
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
        2 => (0..8usize, 0..3u32).prop_map(|(event, n)| Op::RemoteEditOccurrence(event, n)),
        1 => (0..8usize, 0..3u32).prop_map(|(event, n)| Op::RemoteDeleteOccurrence(event, n)),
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

struct World<H: Harness> {
    bench: H,
    uids: Vec<String>,
    counter: u32,
    local_edits: Vec<Edit>,
    remote_edits: Vec<Edit>,
    /// Every title Mosaic showed after a pass.
    shown: BTreeSet<String>,
}

impl<H: Harness> World<H> {
    fn new(bench: H) -> Self {
        bench.seed();
        let uids = (0..4).map(|index| format!("p{index}")).collect();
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
    fn local(&self, uid: &str) -> Option<PlannerEvent> {
        let conn = rusqlite::Connection::open(self.bench.database()).unwrap();
        let id: Option<String> = conn
            .query_row(
                "SELECT event_id FROM sync_links WHERE uid = ?1 AND event_id IS NOT NULL",
                [self.bench.identity(uid)],
                |row| row.get(0),
            )
            .ok();
        id.map(|id| by_id(self.bench.planner(), &id))
    }

    fn side(&self) -> Box<dyn RemoteSide + '_> {
        self.bench.side()
    }

    /// Marks the edits of `uid` that no pass has seen as replaced by their author; an edit of
    /// one occurrence is filed as `uid#n`, and is replaced with its event too.
    fn replace(edits: &mut [Edit], uid: &str) {
        let occurrence = format!("{uid}#");
        for edit in edits.iter_mut().filter(|edit| {
            (edit.uid == uid || (!uid.contains('#') && edit.uid.starts_with(&occurrence)))
                && !edit.passed
        }) {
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
                // A repeating event gets a new title only: its occurrences stay where they are.
                let repeats = local.recurrence_rule.is_some();
                edit(self.bench.planner(), &local.id, |update| {
                    update.title.clone_from(&title);
                    if !repeats {
                        update.start_value = format!("2026-04-{day:02}T10:00:00Z");
                        update.end_value = format!("2026-04-{day:02}T11:00:00Z");
                    }
                });
                Self::replace(&mut self.local_edits, &uid);
                self.local_edits.push(Edit::new(uid, title));
            }
            Op::LocalTrash(event) => {
                let uid = &self.uids[event % self.uids.len()];
                if let Some(local) = self.local(uid).filter(|local| local.trashed_at.is_none()) {
                    trash(self.bench.planner(), &local.id);
                }
            }
            Op::LocalRestore(event) => {
                let uid = &self.uids[event % self.uids.len()];
                if let Some(local) = self.local(uid).filter(|local| local.trashed_at.is_some()) {
                    self.bench
                        .planner()
                        .restore_event(&local.id, local.revision)
                        .unwrap();
                }
            }
            Op::LocalCreate(day) => {
                let title = format!("L{}", self.next());
                let created = self.bench.create(timed(
                    &title,
                    &format!("2026-04-{day:02}T10:00:00Z"),
                    &format!("2026-04-{day:02}T11:00:00Z"),
                    "Europe/Zurich",
                ));
                let uid = format!("mosaic-{}@local", created.id);
                self.uids.push(uid.clone());
                self.local_edits.push(Edit::new(uid, title));
            }
            Op::RemoteEdit(event, day) => {
                let uid = self.uids[event % self.uids.len()].clone();
                if !self.side().has(&uid) {
                    return;
                }
                let title = format!("R{}", self.next());
                self.side().put(&uid, &title, *day);
                Self::replace(&mut self.remote_edits, &uid);
                self.remote_edits.push(Edit::new(uid, title));
            }
            Op::RemoteDelete(event) => {
                let uid = self.uids[event % self.uids.len()].clone();
                if self.side().remove(&uid) {
                    Self::replace(&mut self.remote_edits, &uid);
                }
            }
            Op::RemoteCreate(day) => {
                let number = self.next();
                let (uid, title) = (format!("r{number}"), format!("R{number}"));
                self.side().put(&uid, &title, *day);
                self.uids.push(uid.clone());
                self.remote_edits.push(Edit::new(uid, title));
            }
            Op::RemoteEditOccurrence(event, n) => {
                let uid = self.uids[event % self.uids.len()].clone();
                let title = format!("R{}", self.counter + 1);
                if self.side().edit_occurrence(&uid, *n, &title) {
                    self.next();
                    let key = format!("{uid}#{n}");
                    Self::replace(&mut self.remote_edits, &key);
                    self.remote_edits.push(Edit::new(key, title));
                }
            }
            Op::RemoteDeleteOccurrence(event, n) => {
                let uid = self.uids[event % self.uids.len()].clone();
                if self.side().delete_occurrence(&uid, *n) {
                    Self::replace(&mut self.remote_edits, &format!("{uid}#{n}"));
                }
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
                crate::calendar_sync::testing::confirm_deletions(self.bench.planner(), &calendar)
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
                .planner()
                .events(true, true)
                .unwrap()
                .into_iter()
                .map(|event| event.title),
        );
        self.shown
            .extend(self.local_state().into_iter().map(|(title, _)| title));
    }

    /// What Mosaic shows of the synced calendar: title and day of every occurrence of every
    /// event not in Trash.
    fn local_state(&self) -> BTreeSet<(String, u32)> {
        self.bench
            .planner()
            .calendar_range("2026-03-25", "2026-05-10")
            .unwrap()
            .events
            .into_iter()
            .map(|occurrence| {
                (
                    occurrence.title,
                    occurrence.start_value[8..10].parse().unwrap(),
                )
            })
            .collect()
    }

    fn remote_state(&self) -> BTreeSet<(String, u32)> {
        self.side().state()
    }
}

pub(super) fn check(ops: &[Op]) -> Result<(), TestCaseError> {
    check_with(Bench::on_disk(), ops)
}

/// [`check`] with another service's Mosaic.
pub(super) fn check_with(bench: impl Harness, ops: &[Op]) -> Result<(), TestCaseError> {
    let mut world = World::new(bench);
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
    prop_assert!(!world.bench.planner().sync_has_outbound_work().unwrap());
    // And stay so: another pass has nothing to do and sends nothing.
    world.bench.forget_requests();
    let report = world.bench.run();
    prop_assert!(
        actions(&report).is_empty(),
        "a pass after settling did something: {:?}",
        report
    );
    prop_assert!(!world.bench.wrote());
    world.bench.assert_conditional();

    // No edit made in Mosaic is lost: it is what Mosaic shows, or it was sent, or it is kept
    // as a conflict, or its author replaced it before any pass.
    let current: BTreeSet<String> = world
        .bench
        .planner()
        .events(true, true)
        .unwrap()
        .into_iter()
        .map(|event| event.title)
        .collect();
    let kept: BTreeSet<String> = world
        .bench
        .planner()
        .sync_conflicts(true)
        .unwrap()
        .into_iter()
        .map(|conflict| conflict.local.master.title)
        .collect();
    let sent: BTreeSet<String> = world
        .bench
        .planner()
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
        // The repeating event: occurrences skipped and edited elsewhere, before and after an
        // edit in Mosaic, and the event deleted or rewritten as a one-off meanwhile.
        vec![
            RemoteEditOccurrence(3, 1),
            RemoteDeleteOccurrence(3, 2),
            Sync,
        ],
        vec![
            LocalEdit(3, 5),
            RemoteEditOccurrence(3, 0),
            Sync,
            RemoteDeleteOccurrence(3, 0),
        ],
        vec![
            RemoteDeleteOccurrence(3, 1),
            LocalTrash(3),
            Sync,
            LocalRestore(3),
        ],
        vec![
            RemoteEditOccurrence(3, 2),
            RemoteEdit(3, 9),
            RemoteEditOccurrence(3, 1),
        ],
        vec![
            RemoteEditOccurrence(3, 0),
            Sync,
            RemoteDelete(3),
            LocalEdit(3, 4),
        ],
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
