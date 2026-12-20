//! Outlook against the in-process Graph fake: the real engine, the real Graph provider and real
//! HTTP, with only Microsoft's service faked. Tests are tagged with the rule they pin
//! (`// rule: Sn` for the safety rules of `docs/CALENDAR_SYNC.md`, `// rule: Bn` for the
//! Outlook blockings of the plan); a meta-test checks every rule has one.

use super::{TestClock, block_on};
use crate::calendar_sync::engine::{SyncEngine, SyncMode, SyncOutcome, SyncReport};
use crate::calendar_sync::fake_graph::{
    CalendarAnswer, FakeGraph, GRAPH_HOST, GraphFault, ME_ID, ME_MAIL, ME_UPN, MS_CLIENT_ID, token,
};
use crate::calendar_sync::microsoft::http::{CALENDAR_UNREADABLE, GraphTransport};
use crate::calendar_sync::microsoft::provider::{
    GraphProvider, INCONCLUSIVE, LISTING_INCOMPLETE, segment,
};
use crate::calendar_sync::oauth::Authorizer;
use crate::calendar_sync::{ProviderError, SyncProvider, engine};
use crate::planner::{
    NewSyncAccount, PlannerEvent, PlannerService, SyncAccount, SyncAction, SyncCalendar,
    SyncConflictKind,
};
use chrono::{Duration, Utc};
use reqwest::Url;
use serde_json::{Value, json};

/// A bearer with one access token from the fake sign-in service.
pub(super) struct Token(pub String);

impl Authorizer for Token {
    async fn authorize(
        &self,
        _url: &Url,
        request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::RequestBuilder, u64), ProviderError> {
        Ok((request.bearer_auth(&self.0), 0))
    }
}

/// One Mosaic with an Outlook account on the fake, its calendar "Work" switched on.
pub(super) struct Outlook {
    pub graph: FakeGraph,
    pub planner: PlannerService,
    pub account: SyncAccount,
    pub clock: TestClock,
    pub token: String,
    /// The Graph id of "Work".
    pub work: String,
    /// Keeps a file-backed vault alive.
    pub vault: Option<tempfile::TempDir>,
}

pub(super) fn single(subject: &str, start: &str, end: &str) -> Value {
    json!({
        "subject": subject,
        "isAllDay": false,
        "start": {"dateTime": start, "timeZone": "W. Europe Standard Time"},
        "end": {"dateTime": end, "timeZone": "W. Europe Standard Time"},
    })
}

pub(super) fn weekly(subject: &str, start: &str, end: &str, days: &[&str], interval: u32) -> Value {
    json!({
        "subject": subject,
        "isAllDay": false,
        "start": {"dateTime": start, "timeZone": "W. Europe Standard Time"},
        "end": {"dateTime": end, "timeZone": "W. Europe Standard Time"},
        "recurrence": {
            "pattern": {"type": "weekly", "interval": interval, "daysOfWeek": days, "firstDayOfWeek": "monday"},
            "range": {"type": "numbered", "numberOfOccurrences": 12, "startDate": &start[..10],
                      "recurrenceTimeZone": "W. Europe Standard Time"}
        }
    })
}

impl Outlook {
    pub(super) fn new() -> Self {
        Self::with(|_, _| {})
    }

    /// With `prepare` run on the fake (whose "Work" calendar exists) before the first pass.
    pub(super) fn with(prepare: impl FnOnce(&FakeGraph, &str)) -> Self {
        Self::build(prepare, None)
    }

    /// With the planner in a real vault folder.
    pub(super) fn on_disk(prepare: impl FnOnce(&FakeGraph, &str)) -> Self {
        Self::build(prepare, Some(tempfile::tempdir().unwrap()))
    }

    fn build(prepare: impl FnOnce(&FakeGraph, &str), vault: Option<tempfile::TempDir>) -> Self {
        let graph = FakeGraph::start();
        let clock = TestClock::new();
        graph.set_now(Utc::now().min(clock_now(&clock)));
        let work = graph.add_calendar("Work", true);
        prepare(&graph, &work);
        let planner = PlannerService::new(vault.as_ref().map(|dir| dir.path().to_path_buf()));
        let account = planner
            .sync_add_account(NewSyncAccount {
                provider: "microsoft".into(),
                name: "Outlook".into(),
                config: json!({
                    "user_id": ME_ID,
                    "address": ME_MAIL,
                    "tenant": "common",
                    "client_id": MS_CLIENT_ID,
                    "default_timezone": "Europe/Zurich",
                    "own_addresses": [ME_MAIL, ME_UPN],
                }),
            })
            .unwrap();
        let token = token(&graph);
        let bench = Self {
            graph,
            planner,
            account,
            clock,
            token,
            work,
            vault,
        };
        let provider = bench.provider();
        block_on(SyncEngine::new(&bench.planner, &provider).refresh_calendars(&bench.account.id))
            .unwrap();
        bench.enable(&bench.work.clone());
        bench
    }

    pub(super) fn provider(&self) -> GraphProvider<Token> {
        let account = self
            .planner
            .store()
            .unwrap()
            .sync_account(&self.account.id)
            .unwrap();
        GraphProvider::new(
            GraphTransport::new(
                self.graph.network(),
                Token(self.token.clone()),
                &self.graph.url(GRAPH_HOST),
            )
            .unwrap(),
            engine::decode_context(&account),
            clock_now(&self.clock).date_naive(),
        )
    }

    pub(super) fn calendar(&self, remote_id: &str) -> SyncCalendar {
        self.planner
            .sync_calendars(Some(&self.account.id))
            .unwrap()
            .into_iter()
            .find(|calendar| calendar.remote_id == remote_id)
            .unwrap_or_else(|| panic!("no calendar {remote_id}"))
    }

    pub(super) fn enable(&self, remote_id: &str) -> SyncCalendar {
        let id = self.calendar(remote_id).id;
        self.planner
            .sync_set_calendar(&id, Some(true), None)
            .unwrap()
    }

    /// Adds a calendar on the server and lists it in Mosaic, switched on.
    pub(super) fn add_calendar(&self, name: &str) -> String {
        let id = self.graph.add_calendar(name, true);
        let provider = self.provider();
        block_on(SyncEngine::new(&self.planner, &provider).refresh_calendars(&self.account.id))
            .unwrap();
        self.enable(&id);
        id
    }

    pub(super) fn run(&self, mode: SyncMode) -> SyncReport {
        self.graph.set_now(clock_now(&self.clock));
        let provider = self.provider();
        let engine = SyncEngine::new(&self.planner, &provider).with_clock(&self.clock);
        block_on(engine.sync_account(&self.account.id, mode)).unwrap()
    }

    /// One pass that must end normally with no calendar failing.
    pub(super) fn sync(&self) -> SyncReport {
        let report = self.run(SyncMode::Apply);
        assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
        for calendar in &report.calendars {
            assert_eq!(calendar.error, None, "{report:?}");
        }
        report
    }

    pub(super) fn events(&self) -> Vec<PlannerEvent> {
        let mut events: Vec<_> = self
            .planner
            .events(true, false)
            .unwrap()
            .into_iter()
            .filter(|event| event.series_id.is_none())
            .collect();
        events.sort_by(|a, b| a.title.cmp(&b.title));
        events
    }

    pub(super) fn titles(&self) -> Vec<String> {
        self.events().into_iter().map(|event| event.title).collect()
    }

    pub(super) fn event(&self, title: &str) -> PlannerEvent {
        self.planner
            .events(true, true)
            .unwrap()
            .into_iter()
            .find(|event| event.title == title)
            .unwrap_or_else(|| panic!("no event titled {title}"))
    }

    /// The starts of the occurrences titled `title` between two dates.
    pub(super) fn starts(&self, title: &str, from: &str, to: &str) -> Vec<String> {
        self.planner
            .calendar_range(from, to)
            .unwrap()
            .events
            .into_iter()
            .filter(|occurrence| occurrence.title == title)
            .map(|occurrence| occurrence.start_value)
            .collect()
    }

    pub(super) fn trashed(&self, title: &str) -> bool {
        self.event(title).trashed_at.is_some()
    }

    pub(super) fn retitle(&self, title: &str, new: &str) -> PlannerEvent {
        let event = self.event(title);
        let mut update = super::update_of(&event);
        update.title = new.to_string();
        self.planner.update_event(&event.id, update).unwrap()
    }
}

fn clock_now(clock: &TestClock) -> chrono::DateTime<Utc> {
    use crate::calendar_sync::Clock;
    clock.now()
}

pub(super) fn error_of(report: &SyncReport, name: &str) -> Option<String> {
    report
        .calendars
        .iter()
        .find(|calendar| calendar.name == name)
        .and_then(|calendar| calendar.error.clone())
}

pub(super) fn actions(report: &SyncReport) -> Vec<(SyncAction, String)> {
    super::actions(report)
}

// ---------------------------------------------------------------------------------------------
// Pulling

#[test]
fn outlook_events_arrive_and_a_quiet_pass_changes_nothing() {
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Dentist", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday", "wednesday", "friday"],
                1,
            ),
        );
    });
    outlook.sync();
    assert_eq!(outlook.titles(), ["Dentist", "Standup"]);
    let dentist = outlook.event("Dentist");
    assert_eq!(dentist.start_value, "2026-03-10T08:00:00.000Z");
    // Outlook's "W. Europe Standard Time" is Berlin in CLDR's table.
    assert_eq!(dentist.timezone, "Europe/Berlin");
    assert!(outlook.event("Standup").recurrence_rule.is_some());
    assert!(outlook.graph.writes().is_empty());
    let again = outlook.sync();
    assert!(actions(&again).is_empty(), "{again:?}");
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn the_same_series_has_the_same_version_on_another_day_so_an_edit_is_no_conflict() {
    // rule: B1
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    outlook.sync();
    outlook.clock.advance(Duration::days(1));
    let quiet = outlook.sync();
    assert!(actions(&quiet).is_empty(), "{quiet:?}");
    outlook.clock.advance(Duration::days(1));
    outlook.retitle("Standup", "Daily");
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushUpdate, "Daily".to_string())]
    );
    assert!(
        outlook
            .planner
            .store()
            .unwrap()
            .sync_conflicts(false)
            .unwrap()
            .is_empty()
    );
    let writes = outlook.graph.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].method, "PATCH");
    assert_eq!(writes[0].body, r#"{"subject":"Daily"}"#);
}

#[test]
fn a_weekly_series_across_both_dst_changes_derives_no_cancellations() {
    // rule: B3
    let outlook = Outlook::with(|graph, work| {
        let mut series = weekly(
            "Berlin",
            "2026-03-02T09:00:00",
            "2026-03-02T10:00:00",
            &["monday", "wednesday", "friday"],
            2,
        );
        series["recurrence"]["range"] = json!({"type": "endDate", "startDate": "2026-03-02", "endDate": "2026-11-30",
                                              "recurrenceTimeZone": "W. Europe Standard Time"});
        series["recurrence"]["pattern"]
            .as_object_mut()
            .unwrap()
            .remove("firstDayOfWeek");
        series["recurrence"]["pattern"]["firstDayOfWeek"] = json!("monday");
        graph.put_event(work, series);
    });
    outlook.sync();
    let event = outlook.event("Berlin");
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(info.read_only, None);
    let id = outlook.graph.events(&outlook.work)[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(
        outlook.starts("Berlin", "2026-03-01", "2026-12-31").len(),
        outlook.graph.occurrences(&id).len()
    );
}

#[test]
fn one_occurrence_an_hour_off_makes_the_series_read_only_and_nothing_is_written() {
    // rule: B3
    let outlook = Outlook::with(|graph, work| {
        let id = graph.put_event(
            work,
            weekly(
                "Shifted",
                "2026-03-02T09:00:00",
                "2026-03-02T10:00:00",
                &["monday"],
                1,
            ),
        );
        graph.shift_occurrence_start(&id, 3, Duration::hours(1));
    });
    outlook.sync();
    let event = outlook.event("Shifted");
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        info.read_only,
        Some(crate::calendar_sync::ReadOnlyReason::UnsupportedRecurrence)
    );
    assert_eq!(
        outlook.starts("Shifted", "2026-03-01", "2026-06-30").len(),
        12
    );
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn an_occurrence_deleted_in_outlook_arrives_as_a_skip_through_the_occurrence_map() {
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    outlook.sync();
    let id = outlook.graph.events(&outlook.work)[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let start = outlook.graph.occurrence_start(&id, 2);
    outlook.graph.delete_occurrence(&id, 2);
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullUpdate, "Standup".to_string())]
    );
    let event = outlook.event("Standup");
    let starts = outlook.starts("Standup", "2026-03-01", "2026-06-30");
    assert_eq!(starts.len(), 11);
    assert!(!starts.contains(&start.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
    // A skipped occurrence makes the series' times fixed: its title can still change.
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        info.read_only,
        Some(crate::calendar_sync::ReadOnlyReason::SeriesTimesFixed)
    );
}

#[test]
fn an_open_ended_daily_series_and_a_weekly_one_on_the_horizons_weekday_stay_writable() {
    // rule: B1
    // The horizon is 2031-03-01, a Saturday. Graph is asked for the instances up to the
    // horizon's first instant, where Mosaic's own expansion stops too, so an instance on the
    // horizon's day is neither listed nor missed.
    let outlook = Outlook::with(|graph, work| {
        let mut daily = weekly(
            "Daily",
            "2026-03-02T09:00:00",
            "2026-03-02T09:15:00",
            &["monday"],
            1,
        );
        daily["recurrence"] = json!({
            "pattern": {"type": "daily", "interval": 1, "firstDayOfWeek": "monday"},
            "range": {"type": "noEnd", "startDate": "2026-03-02",
                      "recurrenceTimeZone": "W. Europe Standard Time"}});
        graph.put_event(work, daily);
        let mut saturday = weekly(
            "Saturday",
            "2026-03-07T10:00:00",
            "2026-03-07T11:00:00",
            &["saturday"],
            1,
        );
        saturday["recurrence"]["range"] = json!({"type": "noEnd", "startDate": "2026-03-07",
                                                "recurrenceTimeZone": "W. Europe Standard Time"});
        graph.put_event(work, saturday);
    });
    for pass in 0..2 {
        let report = outlook.sync();
        if pass == 1 {
            assert!(actions(&report).is_empty(), "{report:?}");
        }
        for (title, in_march) in [("Daily", 30), ("Saturday", 4)] {
            let event = outlook.event(title);
            let info = outlook
                .planner
                .store()
                .unwrap()
                .sync_event_info(&event.id)
                .unwrap()
                .unwrap();
            assert_eq!(info.read_only, None, "{title} on pass {pass}");
            assert_eq!(
                outlook.starts(title, "2026-03-01", "2026-03-31").len(),
                in_march,
                "{title}"
            );
            assert_eq!(
                outlook.starts(title, "2031-02-22", "2031-02-28").len(),
                if title == "Daily" { 7 } else { 1 },
                "{title}"
            );
        }
        outlook.clock.advance(Duration::days(1));
    }
    // Still writable: an edit goes out.
    outlook.retitle("Saturday", "Saturdays");
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushUpdate, "Saturdays".to_string())]
    );
}

#[test]
fn a_series_with_more_occurrences_than_mosaic_reads_is_read_only_and_none_is_skipped() {
    // Graph lists more instances of the series than Mosaic reads: the listing stopped short, so
    // a date missing from it is not a skip, and the series can't be changed from Mosaic.
    let outlook = Outlook::with(|graph, work| {
        let mut daily = weekly(
            "Daily",
            "2026-03-02T09:00:00",
            "2026-03-02T09:15:00",
            &["monday"],
            1,
        );
        daily["recurrence"] = json!({
            "pattern": {"type": "daily", "interval": 1, "firstDayOfWeek": "monday"},
            "range": {"type": "noEnd", "startDate": "2026-03-02",
                      "recurrenceTimeZone": "W. Europe Standard Time"}});
        graph.put_event(work, daily);
        graph.quirks(|quirks| {
            quirks.extra_instances = crate::calendar_sync::microsoft::codec::MAX_INSTANCES
        });
    });
    outlook.sync();
    let event = outlook.event("Daily");
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        info.read_only,
        Some(crate::calendar_sync::ReadOnlyReason::UnsupportedRecurrence)
    );
    // Every day is there: none was taken for a skip.
    assert_eq!(
        outlook.starts("Daily", "2026-03-01", "2026-03-31").len(),
        30
    );
    assert_eq!(outlook.starts("Daily", "2031-02-22", "2031-02-28").len(), 7);
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn an_occurrence_skipped_in_outlook_and_restored_in_mosaic_ends_as_a_conflict_record() {
    // rule: S1
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Standup");
    let skipped = outlook
        .graph
        .occurrence_start(&remote, 2)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let key = outlook.key(&outlook.event("Standup").id, &skipped);
    outlook.graph.delete_occurrence(&remote, 2);
    outlook.sync();
    assert!(
        !outlook
            .starts("Standup", "2026-03-01", "2026-06-30")
            .contains(&skipped)
    );
    // Mosaic brings it back; Outlook can't (A25), so nothing is sent.
    let series = outlook.event("Standup");
    outlook
        .planner
        .restore_event_occurrence(&series.id, series.revision, &key)
        .unwrap();
    assert!(
        outlook
            .starts("Standup", "2026-03-01", "2026-06-30")
            .contains(&skipped)
    );
    outlook.take_requests();
    outlook.sync();
    assert!(
        outlook.graph.writes().is_empty(),
        "{:?}",
        outlook.graph.writes()
    );
    // Mosaic's version is kept as a record, and the occurrence shows skipped again.
    assert_eq!(
        outlook.conflict_records(),
        [(
            SyncConflictKind::ServerChangedPushedEvent,
            "Standup".to_string()
        )]
    );
    assert!(
        !outlook
            .starts("Standup", "2026-03-01", "2026-06-30")
            .contains(&skipped)
    );
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&series.id)
        .unwrap()
        .unwrap();
    assert!(!info.pending);
    assert_eq!(info.unsendable, None);
    let quiet = outlook.sync();
    assert!(actions(&quiet).is_empty(), "{quiet:?}");
    assert!(outlook.graph.writes().is_empty());
    assert_eq!(outlook.conflicts(), 1);
}

#[test]
fn a_change_outside_the_delta_window_is_found_by_server_time_even_with_a_skewed_clock() {
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Far away", "2029-06-01T09:00:00", "2029-06-01T10:00:00"),
        );
    });
    outlook.sync();
    let id = outlook.graph.events(&outlook.work)[0]["id"]
        .as_str()
        .unwrap()
        .to_string();
    // The server's clock is an hour behind this computer's.
    outlook.clock.advance(Duration::hours(2));
    let behind = clock_now(&outlook.clock) - Duration::hours(1);
    outlook.graph.set_now(behind);
    outlook
        .graph
        .edit_event(&id, json!({"subject": "Further away"}));
    let provider = outlook.provider();
    let engine = SyncEngine::new(&outlook.planner, &provider).with_clock(&outlook.clock);
    let report = block_on(engine.sync_account(&outlook.account.id, SyncMode::Apply)).unwrap();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullUpdate, "Further away".to_string())]
    );
}

// ---------------------------------------------------------------------------------------------
// Removals: the located check

#[test]
fn an_event_deleted_in_outlook_goes_to_deleted_items_and_to_mosaics_trash() {
    // rule: B2
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            single("Gone", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
        );
    });
    outlook.sync();
    let gone = outlook
        .graph
        .events(&outlook.work)
        .into_iter()
        .find(|event| event["subject"] == "Gone")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    outlook.graph.delete_event(&gone);
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullDelete, "Gone".to_string())]
    );
    assert!(outlook.trashed("Gone"));
    assert!(!outlook.trashed("Keep"));
}

#[test]
fn an_event_moved_to_another_calendar_is_in_one_calendar_only() {
    // rule: B2
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            single("Moving", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
        );
    });
    let home = outlook.add_calendar("Home");
    outlook.sync();
    let moving = outlook
        .graph
        .events(&outlook.work)
        .into_iter()
        .find(|event| event["subject"] == "Moving")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    outlook.graph.move_event(&moving, &home);
    outlook.sync();
    let live: Vec<PlannerEvent> = outlook
        .planner
        .events(true, false)
        .unwrap()
        .into_iter()
        .filter(|event| event.title == "Moving" && event.trashed_at.is_none())
        .collect();
    assert_eq!(live.len(), 1);
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&live[0].id)
        .unwrap()
        .unwrap();
    assert_eq!(info.calendar_id, outlook.calendar(&home).id);
}

/// A calendar with two singles and a series, synced once; then one single deleted in Outlook.
fn with_a_removal(quirk: impl FnOnce(&FakeGraph)) -> (Outlook, SyncReport) {
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            single("Gone", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
        );
        graph.put_event(
            work,
            weekly(
                "Series",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    let home = outlook.add_calendar("Home");
    outlook.graph.put_event(
        &home,
        single("Elsewhere", "2026-03-12T09:00:00", "2026-03-12T10:00:00"),
    );
    outlook.sync();
    let gone = outlook
        .graph
        .events(&outlook.work)
        .into_iter()
        .find(|event| event["subject"] == "Gone")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    outlook.graph.delete_event(&gone);
    outlook.graph.put_event(
        &home,
        single("New at home", "2026-03-13T09:00:00", "2026-03-13T10:00:00"),
    );
    // A Mosaic edit waits in the same calendar.
    outlook.retitle("Keep", "Kept");
    quirk(&outlook.graph);
    let report = outlook.run(SyncMode::Apply);
    (outlook, report)
}

fn assert_concluded_nothing(outlook: &Outlook, report: &SyncReport) {
    assert_eq!(
        error_of(report, "Work")
            .as_deref()
            .map(|error| error.contains(INCONCLUSIVE)),
        Some(true),
        "{report:?}"
    );
    assert!(!outlook.trashed("Gone"));
    assert!(
        outlook.graph.writes().is_empty(),
        "{:?}",
        outlook.graph.writes()
    );
    // The edit waits; the other calendar synced.
    let kept = outlook.event("Kept");
    assert!(
        outlook
            .planner
            .store()
            .unwrap()
            .sync_event_info(&kept.id)
            .unwrap()
            .unwrap()
            .pending
    );
    assert_eq!(error_of(report, "Home"), None);
    assert!(outlook.titles().contains(&"New at home".to_string()));
}

#[test]
fn when_calendar_answers_ids_in_another_form_nothing_is_concluded() {
    // rule: B2
    let (outlook, report) = with_a_removal(|graph| {
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::OtherIdForm);
    });
    assert_concluded_nothing(&outlook, &report);
}

#[test]
fn when_calendar_answers_404_everywhere_nothing_is_concluded() {
    // rule: B2
    let (outlook, report) = with_a_removal(|graph| {
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::NotFoundEverywhere);
    });
    assert_concluded_nothing(&outlook, &report);
}

#[test]
fn a_failing_calendar_answer_concludes_nothing() {
    // rule: S4
    let (outlook, report) = with_a_removal(|graph| {
        graph.quirks(|quirks| quirks.calendar_answer = CalendarAnswer::Failing);
    });
    assert_concluded_nothing(&outlook, &report);
}

#[test]
fn with_404_for_masters_only_singles_are_concluded_and_masters_are_not() {
    // rule: B2
    let (outlook, report) = with_a_removal(|graph| {
        graph.quirks(|quirks| quirks.masters_not_found = true);
    });
    assert_eq!(error_of(&report, "Work"), None, "{report:?}");
    assert!(outlook.trashed("Gone"));
    // Another series is known, so a series' 404 is only conclusive with an anchor of its
    // kind, and with this quirk no series passes as one.
    outlook.graph.put_event(
        &outlook.work,
        weekly(
            "Other series",
            "2026-03-03T09:00:00",
            "2026-03-03T09:15:00",
            &["tuesday"],
            1,
        ),
    );
    outlook.sync();
    // A removed series concludes nothing.
    let series = outlook
        .graph
        .events(&outlook.work)
        .into_iter()
        .find(|event| event["subject"] == "Series")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    outlook.graph.delete_event(&series);
    let report = outlook.run(SyncMode::Apply);
    assert!(error_of(&report, "Work").unwrap().contains(INCONCLUSIVE));
    assert!(!outlook.trashed("Series"));
}

#[test]
fn a_quiet_calendar_anchors_on_a_known_single_and_the_last_single_is_confirmed_by_listing() {
    // rule: B2
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Series",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
        graph.put_event(
            work,
            single("First", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            single("Second", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
        );
    });
    outlook.sync();
    let id_of = |subject: &str| {
        outlook
            .graph
            .events(&outlook.work)
            .into_iter()
            .find(|event| event["subject"] == subject)
            .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_string()
    };
    outlook.graph.delete_event(&id_of("First"));
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullDelete, "First".to_string())]
    );
    // The only single left goes: no anchor of its kind, so the complete listing decides.
    outlook.graph.delete_event(&id_of("Second"));
    outlook.take_requests();
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PullDelete, "Second".to_string())]
    );
    assert!(
        outlook
            .graph
            .requests()
            .iter()
            .any(|request| request.path.ends_with("/events")
                && request.query.contains("select=id%2Ctype")
                || request.path.ends_with("/events") && request.query.contains("select=id,type"))
    );
}

/// A single event moved years ahead in Outlook: the delta reports it removed, though it is
/// still in its calendar.
fn move_far_ahead(outlook: &Outlook, subject: &str) {
    let id = outlook.remote(&outlook.work, subject);
    outlook.graph.edit_event(
        &id,
        json!({"start": {"dateTime": "2029-06-01T09:00:00", "timeZone": "W. Europe Standard Time"},
               "end": {"dateTime": "2029-06-01T10:00:00", "timeZone": "W. Europe Standard Time"}}),
    );
}

#[test]
fn when_calendar_names_another_listed_calendar_for_every_event_nothing_is_concluded() {
    // rule: B2
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            single("Far", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
        );
    });
    outlook.add_calendar("Home");
    outlook.sync();
    move_far_ahead(&outlook, "Far");
    // Every event "is" in the other listed calendar: a move, if anything but the anchor
    // were believed.
    outlook
        .graph
        .quirks(|quirks| quirks.calendar_answer = CalendarAnswer::AnotherListedCalendar);
    let report = outlook.run(SyncMode::Apply);
    assert!(
        error_of(&report, "Work").is_some_and(|error| error.contains(INCONCLUSIVE)),
        "{report:?}"
    );
    assert!(!outlook.trashed("Far"));
    assert!(!outlook.trashed("Keep"));
    // Nothing was concluded: Mosaic still shows what it had.
    assert_eq!(outlook.event("Far").start_value, "2026-03-11T08:00:00.000Z");
    assert!(outlook.graph.writes().is_empty());
    assert_eq!(error_of(&report, "Home"), None);
}

#[test]
fn the_only_single_among_series_moved_years_ahead_is_kept_and_follows() {
    // rule: B2
    // Addendum 1: with no other single to anchor on, the complete listing decides; it holds
    // the event, so the event is not trashed, whatever `/calendar` answers.
    for answer in [
        CalendarAnswer::Normal,
        CalendarAnswer::AnotherListedCalendar,
    ] {
        let outlook = Outlook::with(|graph, work| {
            graph.put_event(
                work,
                weekly(
                    "Standup",
                    "2026-03-02T09:00:00",
                    "2026-03-02T09:15:00",
                    &["monday"],
                    1,
                ),
            );
            graph.put_event(
                work,
                single("Lone", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
            );
        });
        outlook.add_calendar("Home");
        outlook.sync();
        move_far_ahead(&outlook, "Lone");
        outlook
            .graph
            .quirks(|quirks| quirks.calendar_answer = answer);
        let report = outlook.sync();
        assert_eq!(
            actions(&report),
            [(SyncAction::PullUpdate, "Lone".to_string())],
            "{answer:?}"
        );
        assert!(!outlook.trashed("Lone"), "{answer:?}");
        assert_eq!(
            outlook.event("Lone").start_value,
            "2029-06-01T07:00:00.000Z"
        );
        assert!(outlook.graph.writes().is_empty());
    }
}

/// The remote calendar of each live, untrashed event titled `title`.
fn live_in(outlook: &Outlook, title: &str) -> Vec<String> {
    let calendars = outlook
        .planner
        .sync_calendars(Some(&outlook.account.id))
        .unwrap();
    let events = outlook.planner.events(true, false).unwrap();
    let store = outlook.planner.store().unwrap();
    events
        .into_iter()
        .filter(|event| event.title == title && event.trashed_at.is_none())
        .map(|event| {
            let info = store.sync_event_info(&event.id).unwrap().unwrap();
            calendars
                .iter()
                .find(|calendar| calendar.id == info.calendar_id)
                .unwrap()
                .remote_id
                .clone()
        })
        .collect()
}

#[test]
fn a_series_moved_to_another_calendar_is_in_one_only_even_when_a_scoped_read_answers_anyway() {
    // rule: B2
    // A calendar view reports a moved series by its occurrences; the series they name is read
    // and located before it counts, because the calendar-scoped read may answer for an event
    // in another calendar (A23).
    for anywhere in [false, true] {
        let outlook = Outlook::with(|graph, work| {
            graph.put_event(
                work,
                single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
            );
            graph.put_event(
                work,
                weekly(
                    "Series",
                    "2026-03-02T09:00:00",
                    "2026-03-02T09:15:00",
                    &["monday"],
                    1,
                ),
            );
        });
        let home = outlook.add_calendar("Home");
        outlook.sync();
        let series = outlook.remote(&outlook.work, "Series");
        outlook.graph.move_event(&series, &home);
        outlook
            .graph
            .quirks(|quirks| quirks.scoped_get_anywhere = anywhere);
        outlook.sync();
        assert_eq!(
            live_in(&outlook, "Series"),
            std::slice::from_ref(&home),
            "{anywhere}"
        );
        assert_eq!(
            live_in(&outlook, "Keep"),
            std::slice::from_ref(&outlook.work)
        );
        assert!(outlook.graph.writes().is_empty());
        let quiet = outlook.sync();
        assert!(actions(&quiet).is_empty(), "{quiet:?}");
    }
}

#[test]
fn a_removed_occurrence_the_map_doesnt_know_reads_every_series_again_and_locates_it() {
    // rule: B2
    let outlook = Outlook::on_disk(|graph, work| {
        for (subject, day, start) in [
            ("Standup", "monday", "2026-03-02T09:00:00"),
            ("Review", "tuesday", "2026-03-03T09:00:00"),
            ("Other", "wednesday", "2026-03-04T09:00:00"),
        ] {
            let end = format!("{}T09:15:00", &start[..10]);
            graph.put_event(work, weekly(subject, start, &end, &[day], 1));
        }
        graph.put_event(
            work,
            single("Bump", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
    });
    let home = outlook.add_calendar("Home");
    outlook.sync();
    // Later, one change moves the pass's "modified since" past the events made at the start.
    outlook.clock.advance(Duration::hours(1));
    outlook.graph.set_now(clock_now(&outlook.clock));
    let bump = outlook.remote(&outlook.work, "Bump");
    outlook
        .graph
        .edit_event(&bump, json!({"subject": "Bumped"}));
    outlook.sync();
    // The stored occurrence map is lost (as when the cursor grows past its limit).
    let work = outlook.calendar(&outlook.work);
    let database = outlook
        .vault
        .as_ref()
        .unwrap()
        .path()
        .join(".mosaic/planner.sqlite3");
    let conn = rusqlite::Connection::open(&database).unwrap();
    let cursor: String = conn
        .query_row(
            "SELECT cursor FROM sync_calendars WHERE id = ?1",
            [&work.id],
            |row| row.get(0),
        )
        .unwrap();
    let mut cursor: Value = serde_json::from_str(&cursor).unwrap();
    assert!(!cursor["occ"].as_str().unwrap().is_empty());
    cursor["occ"] = json!("");
    cursor["series"] = json!([]);
    conn.execute(
        "UPDATE sync_calendars SET cursor = ?1 WHERE id = ?2",
        [&cursor.to_string(), &work.id],
    )
    .unwrap();
    drop(conn);
    outlook.clock.advance(Duration::hours(1));
    outlook.graph.set_now(clock_now(&outlook.clock));
    let standup = outlook.remote(&outlook.work, "Standup");
    let review = outlook.remote(&outlook.work, "Review");
    let other = outlook.remote(&outlook.work, "Other");
    let skipped = outlook.graph.occurrence_start(&standup, 2);
    outlook.graph.delete_occurrence(&standup, 2);
    outlook.graph.move_event(&review, &home);
    outlook
        .graph
        .quirks(|quirks| quirks.scoped_get_anywhere = true);
    outlook.take_requests();
    outlook.sync();
    // The skip arrived, and the moved series is in one calendar only.
    let starts = outlook.starts("Standup", "2026-03-01", "2026-06-30");
    assert_eq!(starts.len(), 11);
    assert!(!starts.contains(&skipped.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)));
    assert_eq!(live_in(&outlook, "Review"), std::slice::from_ref(&home));
    assert_eq!(
        live_in(&outlook, "Other"),
        std::slice::from_ref(&outlook.work)
    );
    // Nothing named "Other" but the fallback: it was read again and located.
    let requests = outlook.graph.requests();
    let asked = |path: String| requests.iter().any(|request| request.path == path);
    let other = segment(&other);
    assert!(asked(format!("/v1.0/me/events/{other}/calendar")));
    assert!(asked(format!(
        "/v1.0/me/calendars/{}/events/{other}/instances",
        segment(&outlook.work)
    )));
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn a_failing_second_page_of_calendars_fails_the_pass_and_marks_nothing_missing() {
    // rule: B2
    let outlook = Outlook::new();
    let home = outlook.add_calendar("Home");
    outlook.graph.quirks(|quirks| {
        quirks.calendar_page_size = 1;
        quirks.failing_calendar_page = Some(1);
    });
    let report = outlook.run(SyncMode::Apply);
    assert_ne!(report.outcome, SyncOutcome::Completed, "{report:?}");
    assert!(!outlook.calendar(&home).missing);
    assert!(!outlook.calendar(&outlook.work).missing);
}

#[test]
fn a_calendar_gone_from_the_list_is_missing_and_its_events_stay() {
    // rule: B4
    let outlook = Outlook::new();
    let home = outlook.add_calendar("Home");
    outlook.graph.put_event(
        &home,
        single("At home", "2026-03-12T09:00:00", "2026-03-12T10:00:00"),
    );
    outlook.sync();
    outlook.graph.remove_calendar(&home);
    outlook.sync();
    assert!(outlook.calendar(&home).missing);
    assert!(!outlook.trashed("At home"));
}

#[test]
fn a_calendar_that_answers_404_or_403_fails_alone_and_concludes_nothing() {
    // rule: B4
    for status in [404, 403] {
        for what in ["delta", "listing", "instances"] {
            let outlook = Outlook::with(|graph, work| {
                graph.put_event(
                    work,
                    single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
                );
                graph.put_event(
                    work,
                    weekly(
                        "Series",
                        "2026-03-02T09:00:00",
                        "2026-03-02T09:15:00",
                        &["monday"],
                        1,
                    ),
                );
            });
            let home = outlook.add_calendar("Home");
            outlook.sync();
            let series = outlook
                .graph
                .events(&outlook.work)
                .into_iter()
                .find(|event| event["subject"] == "Series")
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_string();
            // Something to read in each place, and one new event at home.
            outlook
                .graph
                .edit_event(&series, json!({"subject": "Series 2"}));
            outlook.graph.put_event(
                &home,
                single("New at home", "2026-03-13T09:00:00", "2026-03-13T10:00:00"),
            );
            let work = &outlook.work;
            let fault = match what {
                "delta" => format!("{work}/calendarView/delta"),
                "listing" => format!("{work}/events?$filter=lastModifiedDateTime"),
                _ => format!("{series}/instances"),
            };
            outlook.graph.fail_next(
                Some("GET"),
                Some(&fault),
                GraphFault::Error(status, "ErrorItemNotFound".into()),
            );
            let report = outlook.run(SyncMode::Apply);
            assert_eq!(
                error_of(&report, "Work").as_deref(),
                Some(
                    format!("the calendar server's answer was incomplete: {CALENDAR_UNREADABLE}")
                        .as_str()
                ),
                "{what} {status}: {report:?}"
            );
            assert_eq!(error_of(&report, "Home"), None);
            assert!(!outlook.trashed("Keep"));
            assert!(outlook.calendar(&outlook.work).needs_confirmation.is_none());
            assert!(outlook.titles().contains(&"New at home".to_string()));
        }
    }
}

#[test]
fn a_full_listing_that_leaves_out_a_series_the_delta_named_concludes_nothing() {
    // rule: S4
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Keep", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        graph.put_event(
            work,
            weekly(
                "Series",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    outlook.sync();
    let series = outlook
        .graph
        .events(&outlook.work)
        .into_iter()
        .find(|event| event["subject"] == "Series")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    outlook.graph.expire_delta(&outlook.work);
    outlook
        .graph
        .quirks(|quirks| quirks.listing_omits = Some(series));
    let report = outlook.run(SyncMode::Apply);
    assert!(
        error_of(&report, "Work")
            .unwrap()
            .contains(LISTING_INCOMPLETE),
        "{report:?}"
    );
    assert!(!outlook.trashed("Series"));
}

#[test]
fn an_expired_delta_lists_everything_and_deletes_nothing_outside_the_window() {
    // rule: S4
    let outlook = Outlook::with(|graph, work| {
        for n in 0..20 {
            let year = if n % 2 == 0 { 2026 } else { 2030 };
            graph.put_event(
                work,
                single(
                    &format!("Event {n:02}"),
                    &format!("{year}-04-{:02}T09:00:00", n + 1),
                    &format!("{year}-04-{:02}T10:00:00", n + 1),
                ),
            );
        }
    });
    outlook.sync();
    assert_eq!(outlook.titles().len(), 20);
    outlook.graph.expire_delta(&outlook.work);
    let report = outlook.sync();
    assert!(actions(&report).is_empty(), "{report:?}");
    assert!(outlook.calendar(&outlook.work).needs_confirmation.is_none());
    assert_eq!(outlook.titles().len(), 20);
}

#[test]
fn many_true_deletions_trip_the_guard_and_confirming_applies_them() {
    // rule: S4
    let outlook = Outlook::with(|graph, work| {
        for n in 0..20 {
            graph.put_event(
                work,
                single(
                    &format!("Event {n:02}"),
                    &format!("2026-04-{:02}T09:00:00", n + 1),
                    &format!("2026-04-{:02}T10:00:00", n + 1),
                ),
            );
        }
    });
    outlook.sync();
    let ids: Vec<String> = outlook
        .graph
        .events(&outlook.work)
        .iter()
        .map(|event| event["id"].as_str().unwrap().to_string())
        .collect();
    for id in ids.iter().take(15) {
        outlook.graph.delete_event(id);
    }
    let report = outlook.run(SyncMode::Apply);
    assert!(
        outlook.calendar(&outlook.work).needs_confirmation.is_some(),
        "{report:?}"
    );
    assert_eq!(outlook.titles().len(), 20);
    let calendar = outlook.calendar(&outlook.work);
    crate::calendar_sync::testing::confirm_deletions(&outlook.planner, &calendar.id).unwrap();
    outlook.sync();
    assert_eq!(outlook.titles().len(), 5);
}

#[test]
fn a_busy_answer_stops_the_pass_with_nothing_listed_or_concluded_after_it() {
    // rule: S4
    for (fault, path) in [
        (
            GraphFault::Status(429, Some("10".into())),
            "calendarView/delta",
        ),
        (
            GraphFault::Status(503, Some("Sun, 01 Mar 2026 09:05:00 GMT".into())),
            "calendarView/delta",
        ),
        (
            GraphFault::Error(400, "ApplicationThrottled".into()),
            "me/calendars",
        ),
    ] {
        let outlook = Outlook::with(|graph, work| {
            graph.put_event(
                work,
                single("Gone", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
            );
        });
        outlook.sync();
        let gone = outlook.graph.events(&outlook.work)[0]["id"]
            .as_str()
            .unwrap()
            .to_string();
        outlook.graph.delete_event(&gone);
        outlook.graph.take_requests();
        outlook
            .graph
            .fail_next(Some("GET"), Some(path), fault.clone());
        let report = outlook.run(SyncMode::Apply);
        assert_ne!(
            report.outcome,
            SyncOutcome::Completed,
            "{fault:?}: {report:?}"
        );
        assert!(!outlook.trashed("Gone"));
        // Nothing was asked after the busy answer.
        let requests = outlook.graph.requests();
        let busy = requests
            .iter()
            .position(|request| format!("{}?{}", request.path, request.query).contains(path))
            .unwrap();
        assert_eq!(busy, requests.len() - 1, "{fault:?}");
    }
}

#[test]
fn the_yearly_rebuild_keeps_a_queued_edit_and_writes_nothing_else() {
    // rule: B1
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Edited",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
        let mut open_ended = weekly(
            "Open",
            "2026-03-03T09:00:00",
            "2026-03-03T09:15:00",
            &["tuesday"],
            1,
        );
        open_ended["recurrence"]["range"] = json!({"type": "noEnd", "startDate": "2026-03-03", "recurrenceTimeZone": "W. Europe Standard Time"});
        graph.put_event(work, open_ended);
    });
    outlook.sync();
    let before = outlook.event("Open");
    // A year and more later: the window's end is less than a year ahead.
    outlook.clock.advance(Duration::days(400));
    outlook.retitle("Edited", "Edited later");
    outlook.graph.take_requests();
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushUpdate, "Edited later".to_string())],
        "{report:?}"
    );
    assert!(
        outlook
            .planner
            .store()
            .unwrap()
            .sync_conflicts(false)
            .unwrap()
            .is_empty()
    );
    let writes = outlook.graph.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].body, r#"{"subject":"Edited later"}"#);
    let after = outlook.event("Open");
    assert_eq!(
        (after.start_value, after.recurrence_rule),
        (before.start_value, before.recurrence_rule)
    );
}

impl Outlook {
    pub(super) fn take_requests(&self) {
        self.graph.take_requests();
    }
}

// ---------------------------------------------------------------------------------------------
// Writing

impl Outlook {
    /// Creates an event in Mosaic in the synced calendar `remote_id`.
    pub(super) fn create_in(
        &self,
        remote_id: &str,
        input: crate::planner::CreateEvent,
    ) -> PlannerEvent {
        self.planner
            .sync_create_event_in_calendar(input, &self.calendar(remote_id).id)
            .unwrap()
    }

    /// The occurrence key of the occurrence of `series_id` that starts at `start`.
    pub(super) fn key(&self, series_id: &str, start: &str) -> String {
        let day = &start[..10];
        self.planner
            .calendar_range(day, day)
            .unwrap()
            .events
            .into_iter()
            .find(|occurrence| occurrence.series_id == series_id && occurrence.start_value == start)
            .unwrap_or_else(|| panic!("no occurrence at {start}"))
            .occurrence_key
    }

    pub(super) fn pending(&self, title: &str) -> bool {
        let event = self.event(title);
        self.planner
            .store()
            .unwrap()
            .sync_event_info(&event.id)
            .unwrap()
            .is_some_and(|info| info.pending)
    }

    /// The open conflict records: their kind and the title Mosaic's version holds.
    pub(super) fn conflict_records(&self) -> Vec<(SyncConflictKind, String)> {
        self.planner
            .store()
            .unwrap()
            .sync_conflicts(false)
            .unwrap()
            .into_iter()
            .map(|conflict| (conflict.kind, conflict.local.master.title))
            .collect()
    }

    pub(super) fn conflicts(&self) -> usize {
        self.planner
            .store()
            .unwrap()
            .sync_conflicts(false)
            .unwrap()
            .len()
    }

    /// The Graph id of the event titled `subject` in `calendar`.
    pub(super) fn remote(&self, calendar: &str, subject: &str) -> String {
        self.graph
            .events(calendar)
            .into_iter()
            .find(|event| event["subject"] == subject)
            .unwrap_or_else(|| panic!("no remote {subject}"))["id"]
            .as_str()
            .unwrap()
            .to_string()
    }
}

fn assert_all_writes_conditional(graph: &FakeGraph) {
    // rule: S6
    for request in graph.writes() {
        match request.method.as_str() {
            "PATCH" | "DELETE" => assert!(
                request.header("if-match").is_some(),
                "{} {}",
                request.method,
                request.path
            ),
            "POST" => assert!(
                request.body.contains("\"transactionId\""),
                "{}",
                request.body
            ),
            other => panic!("unexpected write {other}"),
        }
    }
}

fn timed(title: &str, start: &str, end: &str) -> crate::planner::CreateEvent {
    super::timed(title, start, end, "Europe/Zurich")
}

#[test]
fn an_event_created_in_mosaic_is_posted_once_with_its_identity_and_leaves_the_queue() {
    // rule: S5
    let outlook = Outlook::new();
    outlook.sync();
    let created = outlook.create_in(
        &outlook.work,
        timed(
            "Lunch",
            "2026-03-12T11:00:00.000Z",
            "2026-03-12T12:00:00.000Z",
        ),
    );
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushCreate, "Lunch".to_string())]
    );
    let posts: Vec<_> = outlook.graph.writes();
    assert_eq!(posts.len(), 1);
    let body: Value = serde_json::from_str(&posts[0].body).unwrap();
    assert_eq!(
        body["start"],
        json!({"dateTime": "2026-03-12T12:00:00", "timeZone": "W. Europe Standard Time"})
    );
    let properties = body["singleValueExtendedProperties"].to_string();
    assert!(properties.contains("Name MosaicUid") && properties.contains("Europe/Zurich"));
    assert!(!outlook.pending("Lunch"));
    let remote = outlook.remote(&outlook.work, "Lunch");
    assert_eq!(
        outlook.graph.calendar_of(&remote).as_deref(),
        Some(outlook.work.as_str())
    );
    outlook.graph.take_requests();
    let again = outlook.sync();
    assert!(actions(&again).is_empty(), "{again:?}");
    assert!(outlook.graph.writes().is_empty());
    assert_eq!(created.title, "Lunch");
}

#[test]
fn a_create_whose_answer_was_lost_is_found_by_its_uid_and_not_made_twice() {
    // rule: S1
    let outlook = Outlook::new();
    outlook.sync();
    outlook.create_in(
        &outlook.work,
        timed(
            "Lunch",
            "2026-03-12T11:00:00.000Z",
            "2026-03-12T12:00:00.000Z",
        ),
    );
    outlook.graph.fail_next(Some("POST"), None, GraphFault::Cut);
    let report = outlook.run(SyncMode::Apply);
    // The cut answer makes the account wait a minute.
    outlook.clock.advance(Duration::minutes(2));
    assert_ne!(
        actions(&report),
        [(SyncAction::PushCreate, "Lunch".to_string())]
    );
    assert_eq!(outlook.graph.events(&outlook.work).len(), 1);
    outlook.sync();
    assert_eq!(outlook.graph.events(&outlook.work).len(), 1);
    assert_eq!(outlook.titles(), ["Lunch"]);
    assert!(!outlook.pending("Lunch"));
    assert_eq!(
        crate::calendar_sync::microsoft::codec::transaction_id("mosaic-1@local"),
        crate::calendar_sync::microsoft::codec::transaction_id("mosaic-1@local")
    );
}

#[test]
fn a_uid_lookup_that_fails_or_is_cut_short_sends_no_create_and_keeps_the_event_queued() {
    // rule: S1
    for truncated in [false, true] {
        let outlook = Outlook::new();
        outlook.sync();
        outlook.create_in(
            &outlook.work,
            timed(
                "Lunch",
                "2026-03-12T11:00:00.000Z",
                "2026-03-12T12:00:00.000Z",
            ),
        );
        outlook.graph.quirks(|quirks| {
            quirks.lookup_fails = !truncated;
            quirks.lookup_truncated = truncated;
        });
        outlook.run(SyncMode::Apply);
        assert!(outlook.graph.writes().is_empty(), "{truncated}");
        assert!(outlook.pending("Lunch"));
        outlook.graph.quirks(|quirks| {
            quirks.lookup_fails = false;
            quirks.lookup_truncated = false;
        });
        outlook.clock.advance(Duration::minutes(20));
        outlook.sync();
        assert_eq!(outlook.graph.events(&outlook.work).len(), 1);
    }
}

#[test]
fn a_series_created_with_a_skip_and_an_edit_goes_out_over_two_passes() {
    // rule: S5
    let outlook = Outlook::new();
    outlook.sync();
    let mut input = timed(
        "Weekly",
        "2026-03-02T08:00:00.000Z",
        "2026-03-02T09:00:00.000Z",
    );
    input.recurrence_rule = Some("FREQ=WEEKLY;BYDAY=MO;COUNT=6".into());
    let series = outlook.create_in(&outlook.work, input);
    let skip = outlook.key(&series.id, "2026-03-09T08:00:00.000Z");
    let series = outlook
        .planner
        .cancel_event_occurrence(&series.id, series.revision, &skip)
        .unwrap();
    let edit = outlook.key(&series.id, "2026-03-16T08:00:00.000Z");
    let mut moved = timed(
        "Weekly, later",
        "2026-03-16T10:00:00.000Z",
        "2026-03-16T11:00:00.000Z",
    );
    moved.recurrence_rule = None;
    outlook
        .planner
        .replace_event_occurrence(&series.id, series.revision, &edit, moved)
        .unwrap();
    outlook.sync();
    let methods: Vec<String> = outlook
        .graph
        .writes()
        .iter()
        .map(|w| w.method.clone())
        .collect();
    assert_eq!(methods, ["POST"]);
    assert!(outlook.pending("Weekly"));
    outlook.sync();
    let methods: Vec<String> = outlook
        .graph
        .writes()
        .iter()
        .map(|w| w.method.clone())
        .collect();
    assert_eq!(methods, ["POST", "DELETE", "PATCH"]);
    assert_all_writes_conditional(&outlook.graph);
    assert_eq!(outlook.conflicts(), 0);
    assert!(!outlook.pending("Weekly"));
    let remote = outlook.remote(&outlook.work, "Weekly");
    let occurrences = outlook.graph.occurrences(&remote);
    assert_eq!(occurrences.len(), 5);
    assert!(
        occurrences
            .iter()
            .any(|o| o["subject"] == "Weekly, later" && o["type"] == "exception")
    );
    outlook.graph.take_requests();
    outlook.sync();
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn a_time_change_and_a_skip_go_out_over_two_passes_naming_only_new_occurrence_ids() {
    // rule: S1
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Standup");
    let old_ids: Vec<String> = outlook
        .graph
        .occurrences(&remote)
        .iter()
        .map(|o| o["id"].as_str().unwrap().to_string())
        .collect();
    let series = outlook.event("Standup");
    let mut update = super::update_of(&series);
    update.start_value = "2026-03-02T09:00:00.000Z".into();
    update.end_value = "2026-03-02T09:15:00.000Z".into();
    let series = outlook.planner.update_event(&series.id, update).unwrap();
    let skip = outlook.key(&series.id, "2026-03-09T09:00:00.000Z");
    outlook
        .planner
        .cancel_event_occurrence(&series.id, series.revision, &skip)
        .unwrap();
    outlook.sync();
    let writes = outlook.graph.writes();
    assert_eq!(
        writes.iter().map(|w| w.method.as_str()).collect::<Vec<_>>(),
        ["PATCH"]
    );
    outlook.sync();
    let writes = outlook.graph.writes();
    assert_eq!(
        writes.iter().map(|w| w.method.as_str()).collect::<Vec<_>>(),
        ["PATCH", "DELETE"]
    );
    assert_all_writes_conditional(&outlook.graph);
    for request in outlook.graph.requests() {
        for old in &old_ids {
            assert!(
                !request
                    .path
                    .contains(&super::super::microsoft::provider::segment(old)),
                "{} names {old}",
                request.path
            );
        }
    }
    assert_eq!(outlook.conflicts(), 0);
    assert_eq!(outlook.graph.occurrences(&remote).len(), 11);
    assert!(!outlook.pending("Standup"));
}

#[test]
fn an_edit_of_an_event_now_in_deleted_items_is_not_patched_there_but_created_again() {
    // rule: B2
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Lunch", "2026-03-12T12:00:00", "2026-03-12T13:00:00"),
        );
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Lunch");
    outlook.graph.delete_event(&remote);
    outlook.retitle("Lunch", "Lunch, kept");
    outlook.sync();
    for request in outlook.graph.writes() {
        assert!(
            !request
                .path
                .contains(&super::super::microsoft::provider::segment(&remote)),
            "{} {}",
            request.method,
            request.path
        );
    }
    outlook.sync();
    assert!(
        outlook
            .graph
            .events(&outlook.work)
            .iter()
            .any(|event| event["subject"] == "Lunch, kept")
    );
    assert_eq!(outlook.graph.calendar_of(&remote), None);
}

#[test]
fn the_check_before_writing_catches_a_server_change_even_when_if_match_is_ignored() {
    // rule: S6
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Lunch", "2026-03-12T12:00:00", "2026-03-12T13:00:00"),
        );
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Lunch");
    outlook.graph.quirks(|quirks| quirks.ignore_if_match = true);
    outlook.retitle("Lunch", "Mosaic's lunch");
    // Changed in Outlook after Mosaic read it, while If-Match is ignored: the version Mosaic
    // holds is compared before anything is written. One runtime for the whole exchange.
    let provider = outlook.provider();
    let refused = block_on(async {
        provider.calendars().await.unwrap();
        let version = provider
            .fetch(&outlook.work, &remote)
            .await
            .unwrap()
            .unwrap()
            .version;
        outlook
            .graph
            .edit_event(&remote, json!({"subject": "Outlook's lunch"}));
        let payload =
            r#"{"v":1,"intended":{"uid":"u","title":"t"},"master_patch":{"subject":"x"}}"#;
        provider
            .update(&outlook.work, &remote, &version, payload)
            .await
    });
    assert_eq!(refused, Err(ProviderError::Conflict { remote_id: None }));
    assert!(outlook.graph.writes().is_empty());
    // And the engine keeps both versions.
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::Conflict, "Outlook's lunch".to_string())]
    );
    assert_eq!(outlook.titles(), ["Outlook's lunch"]);
    assert_eq!(
        outlook.conflict_records(),
        [(SyncConflictKind::BothChanged, "Mosaic's lunch".to_string())]
    );
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn a_412_is_a_conflict_and_mosaics_version_is_kept_as_a_record() {
    // rule: S6
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Lunch", "2026-03-12T12:00:00", "2026-03-12T13:00:00"),
        );
    });
    outlook.sync();
    outlook.retitle("Lunch", "Mosaic's lunch");
    outlook.graph.fail_next(
        Some("PATCH"),
        None,
        GraphFault::Error(412, "ErrorIrresolvableConflict".into()),
    );
    let report = outlook.run(SyncMode::Apply);
    assert_all_writes_conditional(&outlook.graph);
    // A 412 on an item that hadn't changed: Outlook refuses conditional writes to it. The
    // event says so, and Mosaic's version is kept as a conflict record.
    let event = outlook
        .planner
        .events(true, true)
        .unwrap()
        .into_iter()
        .find(|event| event.title == "Lunch" || event.title == "Mosaic's lunch")
        .unwrap();
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        info.read_only,
        Some(crate::calendar_sync::ReadOnlyReason::ConditionalWritesRefused),
        "{report:?}"
    );
    assert_eq!(event.title, "Lunch");
    assert_eq!(
        outlook.conflict_records(),
        [(
            SyncConflictKind::ReadOnlyLocalChange,
            "Mosaic's lunch".to_string()
        )]
    );
}

#[test]
fn trashing_in_mosaic_deletes_conditionally_and_the_next_pass_is_quiet() {
    // rule: S6
    let outlook = Outlook::with(|graph, work| {
        graph.put_event(
            work,
            single("Lunch", "2026-03-12T12:00:00", "2026-03-12T13:00:00"),
        );
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Lunch");
    let event = outlook.event("Lunch");
    let event = outlook
        .planner
        .archive_event(&event.id, event.revision)
        .unwrap();
    outlook
        .planner
        .trash_event(&event.id, event.revision)
        .unwrap();
    let report = outlook.sync();
    assert_eq!(
        actions(&report),
        [(SyncAction::PushDelete, "Lunch".to_string())]
    );
    assert_all_writes_conditional(&outlook.graph);
    assert_eq!(outlook.graph.calendar_of(&remote), None);
    outlook.graph.take_requests();
    let again = outlook.sync();
    assert!(actions(&again).is_empty(), "{again:?}");
}

#[test]
fn a_title_edit_keeps_everything_else_outlook_holds() {
    // rule: S2
    let outlook = Outlook::with(|graph, work| {
        let mut event = single("Lunch", "2026-03-12T12:00:00", "2026-03-12T13:00:00");
        event["body"] = json!({"contentType": "html", "content": "<p>Bring <b>salad</b></p>"});
        event["categories"] = json!(["Red category"]);
        event["reminderMinutesBeforeStart"] = json!(15);
        event["sensitivity"] = json!("private");
        event["location"] = json!({"displayName": "Canteen", "address": {"street": "Main St 1"}});
        event["singleValueExtendedProperties"] = json!([{"id": "String {00000000-0000-0000-0000-000000000001} Name OtherApp", "value": "keep me"}]);
        graph.put_event(work, event);
    });
    outlook.sync();
    let remote = outlook.remote(&outlook.work, "Lunch");
    let before = outlook.graph.event(&remote).unwrap();
    outlook.retitle("Lunch", "Long lunch");
    outlook.sync();
    let writes = outlook.graph.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].body, r#"{"subject":"Long lunch"}"#);
    let mut after = outlook.graph.event(&remote).unwrap();
    for field in [
        "subject",
        "changeKey",
        "@odata.etag",
        "lastModifiedDateTime",
    ] {
        after.as_object_mut().unwrap().remove(field);
    }
    let mut before = before;
    for field in [
        "subject",
        "changeKey",
        "@odata.etag",
        "lastModifiedDateTime",
    ] {
        before.as_object_mut().unwrap().remove(field);
    }
    assert_eq!(after, before);
    assert_eq!(outlook.conflicts(), 0);
}

#[test]
fn read_only_events_are_never_written() {
    // rule: S3
    let outlook = Outlook::with(|graph, work| {
        let mut theirs = single("Theirs", "2026-03-12T12:00:00", "2026-03-12T13:00:00");
        theirs["organizer"] = json!({"emailAddress": {"address": "boss@contoso.test"}});
        theirs["isOrganizer"] = json!(false);
        graph.put_event(work, theirs);
        let mut meeting = single("Meeting", "2026-03-13T12:00:00", "2026-03-13T13:00:00");
        meeting["attendees"] =
            json!([{"emailAddress": {"address": "guest@contoso.test"}, "type": "required"}]);
        graph.put_event(work, meeting);
    });
    let holidays = outlook.graph.add_calendar("Holidays", false);
    outlook.graph.put_event(
        &holidays,
        single("Holiday", "2026-03-14T00:00:00", "2026-03-14T23:00:00"),
    );
    let provider = outlook.provider();
    block_on(SyncEngine::new(&outlook.planner, &provider).refresh_calendars(&outlook.account.id))
        .unwrap();
    outlook.enable(&holidays);
    outlook.sync();
    for title in ["Theirs", "Meeting", "Holiday"] {
        let event = outlook.event(title);
        let mut update = super::update_of(&event);
        update.title = format!("{title} changed");
        assert!(
            outlook.planner.update_event(&event.id, update).is_err(),
            "{title}"
        );
    }
    outlook.sync();
    assert!(outlook.graph.writes().is_empty());
}

#[test]
fn a_series_with_a_skipped_occurrence_takes_a_title_edit_and_refuses_a_time_edit() {
    // rule: B3
    let outlook = Outlook::with(|graph, work| {
        let id = graph.put_event(
            work,
            weekly(
                "Standup",
                "2026-03-02T09:00:00",
                "2026-03-02T09:15:00",
                &["monday"],
                1,
            ),
        );
        graph.delete_occurrence(&id, 1);
    });
    outlook.sync();
    let event = outlook.event("Standup");
    let mut later = super::update_of(&event);
    later.start_value = "2026-03-02T10:00:00.000Z".into();
    later.end_value = "2026-03-02T10:15:00.000Z".into();
    assert!(outlook.planner.update_event(&event.id, later).is_err());
    outlook.retitle("Standup", "Daily standup");
    outlook.sync();
    let writes = outlook.graph.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(writes[0].body, r#"{"subject":"Daily standup"}"#);
    assert_eq!(outlook.conflicts(), 0);
}

#[test]
fn a_rule_outlook_cant_hold_is_marked_unsendable_once_and_nothing_is_sent() {
    // rule: S1
    let outlook = Outlook::new();
    outlook.sync();
    let mut input = timed(
        "Twice a month",
        "2026-03-01T08:00:00.000Z",
        "2026-03-01T09:00:00.000Z",
    );
    input.recurrence_rule = Some("FREQ=MONTHLY;BYMONTHDAY=1,15".into());
    let event = outlook.create_in(&outlook.work, input);
    outlook.sync();
    outlook.sync();
    assert!(outlook.graph.writes().is_empty());
    let info = outlook
        .planner
        .store()
        .unwrap()
        .sync_event_info(&event.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        info.unsendable.as_deref(),
        Some(crate::calendar_sync::microsoft::codec::CANT_REPEAT)
    );
    assert!(!info.pending);
    let lines = outlook
        .planner
        .store()
        .unwrap()
        .sync_log(None, 100)
        .unwrap()
        .into_iter()
        .filter(|line| line.title == "Twice a month")
        .count();
    assert_eq!(lines, 1);
}

// ---------------------------------------------------------------------------------------------
// Signing in

use crate::calendar_subscriptions::SecretStore;
use crate::calendar_sync::engine::secret_id;
use crate::calendar_sync::fake_graph::{ELSEWHERE_HOST, LOGIN_HOST};
use crate::calendar_sync::microsoft::{
    self as ms, ConnectRequest, Microsoft, MicrosoftConfig, Service,
};
use crate::calendar_sync::oauth::{PendingSignIn, TokenCache};
use crate::calendar_sync::testing::{MemorySecrets, Recorded, browse};
use crate::planner::SyncAccountStatus;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

/// A Keychain whose writes can be made to fail.
#[derive(Default)]
pub(super) struct Flaky {
    pub inner: MemorySecrets,
    pub refuse_writes: AtomicBool,
}

impl SecretStore for Flaky {
    fn set(&self, id: &str, value: &str) -> crate::Result<()> {
        if self.refuse_writes.load(Ordering::SeqCst) {
            return Err(crate::Error::Invalid("the Keychain is locked".into()));
        }
        self.inner.set(id, value)
    }
    fn find(&self, id: &str) -> crate::Result<Option<String>> {
        self.inner.find(id)
    }
    fn delete(&self, id: &str) {
        self.inner.delete(id);
    }
}

fn microsoft_of<'a, S: SecretStore>(
    graph: &FakeGraph,
    secrets: &'a S,
    cache: &Arc<TokenCache>,
) -> Microsoft<'a, S> {
    Microsoft::with(
        Service::at(&graph.url(GRAPH_HOST), &graph.entra().url()),
        graph.network(),
        secrets,
        cache.clone(),
    )
}

/// A sign-in the person agreed to in the "browser", ready to be finished.
fn agreed<S: SecretStore>(graph: &FakeGraph, microsoft: &Microsoft<'_, S>) -> PendingSignIn {
    let sign_in = microsoft
        .begin_sign_in(MS_CLIENT_ID, "Organizations")
        .unwrap();
    let back = graph.entra().consent(sign_in.url());
    assert_eq!(browse(&back, None).map(|(status, _)| status), Some(200));
    sign_in
}

/// One Mosaic with an Outlook account connected as a person connects it, through the fake
/// sign-in service; its calendar "Work" holds one event and is switched on.
struct SignedIn {
    graph: FakeGraph,
    planner: PlannerService,
    secrets: Flaky,
    cache: Arc<TokenCache>,
    account: SyncAccount,
    clock: TestClock,
    work: String,
    _vault: tempfile::TempDir,
}

impl SignedIn {
    fn start() -> Self {
        let graph = FakeGraph::start();
        let clock = TestClock::new();
        graph.set_now(clock_now(&clock));
        let work = graph.add_calendar("Work", true);
        graph.put_event(
            &work,
            single("Dentist", "2026-03-10T09:00:00", "2026-03-10T10:00:00"),
        );
        let vault = tempfile::tempdir().unwrap();
        let planner = PlannerService::new(Some(vault.path().to_path_buf()));
        let secrets = Flaky::default();
        let cache = TokenCache::new();
        let (account, calendars) = {
            let microsoft = microsoft_of(&graph, &secrets, &cache);
            let sign_in = agreed(&graph, &microsoft);
            block_on(microsoft.connect(
                &planner,
                sign_in,
                ConnectRequest {
                    name: "Outlook".into(),
                    default_timezone: "Europe/Zurich".into(),
                },
            ))
            .unwrap()
        };
        // Listed, and switched off until the person switches them on.
        assert_eq!(calendars.len(), 1);
        assert!(!calendars[0].enabled);
        planner
            .sync_set_calendar(&calendars[0].id, Some(true), None)
            .unwrap();
        Self {
            graph,
            planner,
            secrets,
            cache,
            account,
            clock,
            work,
            _vault: vault,
        }
    }

    fn microsoft(&self) -> Microsoft<'_, Flaky> {
        microsoft_of(&self.graph, &self.secrets, &self.cache)
    }

    fn stored(&self) -> SyncAccount {
        self.planner
            .store()
            .unwrap()
            .sync_account(&self.account.id)
            .unwrap()
    }

    fn refresh_token(&self) -> Option<String> {
        self.secrets
            .inner
            .all()
            .get(&secret_id(&self.account.id))
            .cloned()
    }

    /// A pass started the way the app starts one: with the account's provider, or what stands
    /// in for it when the Keychain doesn't have the sign-in.
    fn run(&self) -> SyncReport {
        self.graph.set_now(clock_now(&self.clock));
        let account = self.stored();
        let microsoft = self.microsoft();
        match microsoft.open(&account).unwrap() {
            Ok(_) => {
                let provider = microsoft
                    .provider_on(&account, clock_now(&self.clock).date_naive())
                    .unwrap();
                let engine = SyncEngine::new(&self.planner, &provider)
                    .with_clock(&self.clock)
                    .with_secret_read();
                block_on(engine.sync_account(&self.account.id, SyncMode::Apply)).unwrap()
            }
            Err(without) => {
                let engine = SyncEngine::new(&self.planner, &without).with_clock(&self.clock);
                block_on(engine.sync_account(&self.account.id, SyncMode::Apply)).unwrap()
            }
        }
    }

    fn sync(&self) -> SyncReport {
        let report = self.run();
        assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
        report
    }
}

/// Everything a request said other than its `Authorization` header.
fn said(request: &Recorded) -> String {
    let headers: Vec<String> = request
        .headers
        .iter()
        .filter(|(name, _)| !name.eq_ignore_ascii_case("authorization"))
        .map(|(name, value)| format!("{name}: {value}"))
        .collect();
    format!(
        "{} {}?{} {} {:?} {}",
        request.method, request.path, request.query, request.host, headers, request.body
    )
}

/// A secret as written, URL-encoded and form-encoded.
fn spellings(secret: &str) -> Vec<String> {
    let encoded: String = secret
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect();
    let form = encoded.replace("%20", "+");
    vec![secret.to_string(), encoded, form]
}

#[test]
fn connecting_an_outlook_account_keeps_who_it_is_and_only_the_refresh_token_in_the_keychain() {
    // rule: S7
    let bench = SignedIn::start();
    let entra = bench.graph.entra();
    assert_eq!(bench.account.provider, "microsoft");
    let config = MicrosoftConfig::of(&bench.account).unwrap();
    assert_eq!(config.user_id, ME_ID);
    assert_eq!(config.address, ME_MAIL);
    assert_eq!(config.tenant, "organizations");
    assert_eq!(config.client_id, MS_CLIENT_ID);
    assert_eq!(config.default_timezone, "Europe/Zurich");
    assert_eq!(config.own_addresses, [ME_UPN, ME_MAIL]);

    // The Keychain holds the refresh token under the account and nothing else: there is no
    // client secret. The planner holds no secret.
    let live = entra.live_refresh_tokens();
    assert_eq!(live.len(), 1);
    assert_eq!(
        bench.secrets.inner.all(),
        [(secret_id(&bench.account.id), live[0].clone())].into()
    );
    assert!(!format!("{:?}", bench.account).contains(&live[0]));

    bench.sync();
    assert_eq!(
        bench
            .planner
            .events(true, false)
            .unwrap()
            .iter()
            .map(|event| event.title.clone())
            .collect::<Vec<_>>(),
        ["Dentist"]
    );
    // The access token of the sign-in served the first pass.
    assert_eq!(entra.token_calls("authorization_code"), 1);
    assert_eq!(entra.token_calls("refresh_token"), 0);

    // Codes, refresh tokens and verifiers went to the token endpoint of the tenant only; the
    // access token to Graph only.
    let secrets = entra.secrets();
    let graph_requests = bench.graph.requests();
    assert!(graph_requests.len() > 3);
    for request in &graph_requests {
        assert_eq!(request.host, format!("{GRAPH_HOST}:{}", bench.graph.port()));
        let bearer = request.header("authorization").unwrap_or_default();
        assert!(
            bearer
                .strip_prefix("Bearer ")
                .is_some_and(|token| entra.accepts(token)),
            "{} {} without a token",
            request.method,
            request.path
        );
        let text = said(request);
        for secret in &secrets {
            assert!(!text.contains(secret.as_str()), "{text}");
        }
    }
    for request in entra.requests() {
        assert_eq!(
            request.host,
            format!("{LOGIN_HOST}:{}", entra.address().port())
        );
        assert_eq!(request.path, "/organizations/oauth2/v2.0/token");
        assert!(request.header("authorization").is_none());
        assert!(!request.body.contains("client_secret"));
    }

    // Another Mosaic "process" (its own token cache) starts from the Keychain.
    let other = TokenCache::new();
    let microsoft = microsoft_of(&bench.graph, &bench.secrets, &other);
    let provider = microsoft
        .provider_on(&bench.stored(), clock_now(&bench.clock).date_naive())
        .unwrap();
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    let report = block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert_eq!(report.outcome, SyncOutcome::Completed);
    assert_eq!(entra.token_calls("refresh_token"), 1);
}

#[test]
fn a_sign_in_needs_a_client_id_and_a_tenant_mosaic_knows_and_sends_nothing_otherwise() {
    let graph = FakeGraph::start();
    let secrets = MemorySecrets::default();
    let cache = TokenCache::new();
    let microsoft = microsoft_of(&graph, &secrets, &cache);
    let error = |client: &str, tenant: &str| {
        microsoft
            .begin_sign_in(client, tenant)
            .unwrap_err()
            .to_string()
    };
    assert_eq!(error(" ", "common"), ms::CLIENT_MISSING);
    assert_eq!(error("my-app", "common"), ms::CLIENT_ID_INVALID);
    for tenant in ["", "contoso", "evil.test/x", "common?x=1", "user@evil.test"] {
        assert_eq!(error(MS_CLIENT_ID, tenant), ms::TENANT_INVALID, "{tenant}");
    }
    // A tenant ID and a domain are accepted as they are, in lower case, in the address.
    let sign_in = microsoft
        .begin_sign_in(MS_CLIENT_ID, "72F988BF-86F1-41AF-91AB-2D7CD011DB47")
        .unwrap();
    assert!(
        sign_in
            .url()
            .contains("/72f988bf-86f1-41af-91ab-2d7cd011db47/oauth2/v2.0/authorize?"),
        "{}",
        sign_in.url()
    );
    let parameters = crate::calendar_sync::fake_graph::FakeEntra::parameters(sign_in.url());
    assert_eq!(parameters["prompt"], "select_account");
    assert!(!parameters.contains_key("client_secret"));
    assert!(graph.entra().requests().is_empty());
    assert!(graph.requests().is_empty());
    assert!(secrets.all().is_empty());
}

#[test]
fn a_sign_in_microsoft_refuses_says_why_with_its_number_and_leaves_nothing_behind() {
    let graph = FakeGraph::start();
    let secrets = MemorySecrets::default();
    let cache = TokenCache::new();
    let microsoft = microsoft_of(&graph, &secrets, &cache);
    let planner = PlannerService::new(None);
    let connect = |sign_in: PendingSignIn| {
        block_on(microsoft.connect(
            &planner,
            sign_in,
            ConnectRequest {
                name: "Outlook".into(),
                default_timezone: "UTC".into(),
            },
        ))
        .unwrap_err()
        .to_string()
    };
    // Refused on Microsoft's page: the browser comes back with the code in the description.
    for (code, error, sentence) in [
        (
            65001,
            "consent_required",
            "Your organisation's administrator has to approve this app before you can sign in (AADSTS65001). Ask them to grant admin consent for your app registration.",
        ),
        (65004, "access_denied", "access was refused in the browser"),
        (
            50194,
            "invalid_request",
            "This app registration is for one organisation only: choose \"One organisation\" and enter its tenant ID (AADSTS50194)",
        ),
        (
            53003,
            "access_denied",
            "Your organisation's access policies block this sign-in (AADSTS53003)",
        ),
        // A code Mosaic has no sentence for ends as any refusal does.
        (90072, "access_denied", "access was refused in the browser"),
    ] {
        let sign_in = microsoft.begin_sign_in(MS_CLIENT_ID, "common").unwrap();
        let back = graph.entra().refuse(sign_in.url(), error, code);
        browse(&back, None);
        let said = connect(sign_in);
        assert_eq!(said, sentence, "{code}");
        assert!(!said.contains("hostile"));
    }
    // Refused by the token endpoint.
    graph.entra().quirks(|quirks| {
        quirks.refuse_with = Some((400, "invalid_client".into(), 7000218));
    });
    let said = connect(agreed(&graph, &microsoft));
    assert_eq!(
        said,
        "Add the platform \"Mobile and desktop applications\" to the app registration and allow public client flows (AADSTS7000218)"
    );
    graph.entra().quirks(|quirks| quirks.refuse_with = None);
    // An app registration the tenant doesn't know.
    let other = "11111111-2222-4333-8444-555555555555";
    let sign_in = microsoft.begin_sign_in(other, "Organizations").unwrap();
    browse(&graph.entra().consent_as(sign_in.url()), None);
    assert_eq!(
        connect(sign_in),
        "Microsoft doesn't know this client id in that tenant; check the client id and tenant in Settings (AADSTS700016)"
    );
    // A sign-in without calendar access.
    graph
        .entra()
        .quirks(|quirks| quirks.granted_scopes = Some("User.Read".into()));
    assert_eq!(
        connect(agreed(&graph, &microsoft)),
        "Calendar access was not granted"
    );
    assert!(planner.sync_accounts().unwrap().is_empty());
    assert!(secrets.all().is_empty());
    // Nothing reached Graph: who signed in is only asked once the sign-in is complete.
    assert!(graph.requests().is_empty());
}

#[test]
fn a_renewal_microsoft_refuses_with_a_known_number_says_what_to_do() {
    let bench = SignedIn::start();
    bench.sync();
    let entra = bench.graph.entra();
    // An administrator withdrew the consent.
    entra.expire_access_tokens();
    entra.quirks(|quirks| {
        quirks.refuse_with = Some((400, "invalid_grant".into(), 65001));
    });
    let report = bench.run();
    assert_ne!(report.outcome, SyncOutcome::Completed);
    let account = bench.stored();
    assert_eq!(account.status, SyncAccountStatus::NeedsSetup);
    assert_eq!(
        account.status_detail.as_deref(),
        Some(
            "Your organisation's administrator has to approve this app before Mosaic can read your calendars (AADSTS65001)"
        )
    );
    // A sign-in that needs to be done again (multi-factor, a password change).
    entra.quirks(|quirks| {
        quirks.refuse_with = Some((400, "invalid_grant".into(), 50076));
    });
    bench
        .planner
        .sync_set_account_status(&bench.account.id, SyncAccountStatus::Active, None)
        .unwrap();
    bench.clock.advance(Duration::hours(1));
    bench.run();
    assert_eq!(bench.stored().status, SyncAccountStatus::NeedsCredentials);
}

#[test]
fn every_renewal_replaces_the_refresh_token_and_one_the_keychain_refused_is_kept_and_stored_later()
{
    // rule: B5
    let bench = SignedIn::start();
    bench.sync();
    let entra = bench.graph.entra();
    let first = bench.refresh_token().unwrap();
    // The access token runs out: one renewal, and the new refresh token replaces the old one,
    // which stops working (the fake is strict: using it again would end the sign-in).
    entra.expire_access_tokens();
    bench.sync();
    let second = bench.refresh_token().unwrap();
    assert_ne!(first, second);
    assert_eq!(entra.live_refresh_tokens(), std::slice::from_ref(&second));
    assert_eq!(entra.token_calls("refresh_token"), 1);

    // The Keychain refuses the next one: the pass stops, the slot keeps it.
    entra.expire_access_tokens();
    bench.secrets.refuse_writes.store(true, Ordering::SeqCst);
    let report = bench.run();
    assert_ne!(report.outcome, SyncOutcome::Completed);
    assert_eq!(bench.refresh_token().unwrap(), second);
    assert!(bench.cache.holds_unsaved(&secret_id(&bench.account.id)));
    let [third] = entra.live_refresh_tokens().try_into().unwrap();
    assert_ne!(third, second);
    // Once the Keychain takes it, the next pass stores it first and goes on; the replaced token
    // is never sent again.
    bench.secrets.refuse_writes.store(false, Ordering::SeqCst);
    bench.clock.advance(Duration::hours(1));
    bench
        .planner
        .sync_set_account_status(&bench.account.id, SyncAccountStatus::Active, None)
        .unwrap();
    bench.sync();
    assert!(!bench.cache.holds_unsaved(&secret_id(&bench.account.id)));
    let stored = bench.refresh_token().unwrap();
    assert_eq!(entra.live_refresh_tokens(), [stored]);
    let sent: Vec<String> = entra
        .requests()
        .iter()
        .map(|request| {
            crate::calendar_sync::fake_graph::FakeEntra::parameters(&format!(
                "http://form.test/?{}",
                request.body
            ))
        })
        .filter(|form| form.get("grant_type").map(String::as_str) == Some("refresh_token"))
        .map(|form| form["refresh_token"].clone())
        .collect();
    let mut unique = sent.clone();
    unique.dedup();
    assert_eq!(sent, unique, "a replaced refresh token was sent again");

    // A restart that never stored a kept token: the Keychain's token is dead, and the account
    // asks to be signed in again.
    entra.expire_access_tokens();
    bench.secrets.refuse_writes.store(true, Ordering::SeqCst);
    bench.run();
    bench.secrets.refuse_writes.store(false, Ordering::SeqCst);
    let restarted = TokenCache::new();
    let microsoft = microsoft_of(&bench.graph, &bench.secrets, &restarted);
    bench
        .planner
        .sync_set_account_status(&bench.account.id, SyncAccountStatus::Active, None)
        .unwrap();
    let provider = microsoft
        .provider_on(&bench.stored(), clock_now(&bench.clock).date_naive())
        .unwrap();
    bench.clock.advance(Duration::hours(1));
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert_eq!(bench.stored().status, SyncAccountStatus::NeedsCredentials);
}

#[test]
fn many_requests_at_once_with_a_spent_access_token_renew_it_once() {
    // rule: B5
    let bench = SignedIn::start();
    bench.sync();
    bench.graph.entra().expire_access_tokens();
    let microsoft = bench.microsoft();
    let provider = microsoft
        .provider_on(&bench.stored(), clock_now(&bench.clock).date_naive())
        .unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    let results = runtime.block_on(async {
        tokio::join!(
            provider.calendars(),
            provider.calendars(),
            provider.calendars(),
            provider.calendars(),
            provider.calendars(),
            provider.calendars(),
        )
    });
    for result in [
        results.0, results.1, results.2, results.3, results.4, results.5,
    ] {
        assert!(result.is_ok());
    }
    assert_eq!(bench.graph.entra().token_calls("refresh_token"), 1);
}

#[test]
fn signing_in_again_keeps_the_account_and_refuses_another_microsoft_account() {
    let bench = SignedIn::start();
    bench.sync();
    let entra = bench.graph.entra();
    let before = bench.refresh_token().unwrap();

    // Another person signs in: refused, and nothing changes.
    bench
        .graph
        .set_me("fake-user-0000-0002", "someone@fabrikam.test");
    let microsoft = bench.microsoft();
    let error = block_on(microsoft.reauthorize(
        &bench.planner,
        agreed(&bench.graph, &microsoft),
        &bench.account.id,
    ))
    .unwrap_err();
    assert_eq!(error.to_string(), ms::DIFFERENT_ACCOUNT);
    assert_eq!(bench.refresh_token().unwrap(), before);
    assert_eq!(bench.stored().config, bench.account.config);

    // `/me` fails: nothing changes either.
    bench.graph.set_me(ME_ID, ME_MAIL);
    bench.graph.fail_next(
        Some("GET"),
        Some("/v1.0/me?"),
        GraphFault::Status(500, None),
    );
    assert!(
        block_on(microsoft.reauthorize(
            &bench.planner,
            agreed(&bench.graph, &microsoft),
            &bench.account.id,
        ))
        .is_err()
    );
    assert_eq!(bench.refresh_token().unwrap(), before);

    // The same person: the Keychain holds the new sign-in, the account syncs again, its
    // events stay.
    bench
        .planner
        .sync_set_account_status(
            &bench.account.id,
            SyncAccountStatus::NeedsCredentials,
            Some("sign in again"),
        )
        .unwrap();
    let account = block_on(microsoft.reauthorize(
        &bench.planner,
        agreed(&bench.graph, &microsoft),
        &bench.account.id,
    ))
    .unwrap();
    assert_eq!(account.status, SyncAccountStatus::Active);
    let after = bench.refresh_token().unwrap();
    assert_ne!(after, before);
    assert!(entra.live_refresh_tokens().contains(&after));
    bench.sync();
    assert_eq!(bench.planner.events(true, false).unwrap().len(), 1);
}

#[test]
fn a_sign_in_missing_from_the_keychain_is_asked_for_again_without_a_request() {
    let bench = SignedIn::start();
    bench.sync();
    bench.secrets.delete(&secret_id(&bench.account.id));
    bench.cache.forget(&secret_id(&bench.account.id));
    bench.graph.take_requests();
    let microsoft = bench.microsoft();
    assert_eq!(
        microsoft.missing(&bench.stored()).unwrap(),
        Some(ms::SIGN_IN_MISSING)
    );
    bench.run();
    let account = bench.stored();
    assert_eq!(account.status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(account.status_detail.as_deref(), Some(ms::SIGN_IN_MISSING));
    assert!(bench.graph.requests().is_empty());
    assert!(engine::waits_for_missing_secret(&account));
    // Signing in again brings it back with its events.
    block_on(microsoft.reauthorize(
        &bench.planner,
        agreed(&bench.graph, &microsoft),
        &bench.account.id,
    ))
    .unwrap();
    bench.sync();
    assert_eq!(bench.planner.events(true, false).unwrap().len(), 1);
}

#[test]
fn removing_an_outlook_account_forgets_its_sign_in_and_says_microsoft_keeps_the_access() {
    let bench = SignedIn::start();
    bench.sync();
    let id = secret_id(&bench.account.id);
    assert!(bench.cache.holds(&id));
    let (graph_before, entra_before) = (
        bench.graph.requests().len(),
        bench.graph.entra().requests().len(),
    );
    let notice = bench
        .microsoft()
        .remove_account(&bench.planner, &bench.account.id, false)
        .unwrap();
    assert_eq!(notice, ms::REMOVED);
    assert!(bench.secrets.inner.all().is_empty());
    assert!(!bench.cache.holds(&id));
    assert!(bench.planner.sync_accounts().unwrap().is_empty());
    // There is no revoke: nothing was sent to either service.
    assert_eq!(bench.graph.requests().len(), graph_before);
    assert_eq!(bench.graph.entra().requests().len(), entra_before);
    // Another account's removal is refused here.
    let caldav = bench
        .planner
        .sync_add_account(NewSyncAccount {
            provider: "caldav".into(),
            name: "Other".into(),
            config: json!({}),
        })
        .unwrap();
    assert!(
        bench
            .microsoft()
            .remove_account(&bench.planner, &caldav.id, false)
            .is_err()
    );
    // A new account starts from an empty slot.
    let microsoft = bench.microsoft();
    let (again, _) = block_on(microsoft.connect(
        &bench.planner,
        agreed(&bench.graph, &microsoft),
        ConnectRequest {
            name: "Outlook".into(),
            default_timezone: "UTC".into(),
        },
    ))
    .unwrap();
    assert_ne!(again.id, bench.account.id);
}

#[test]
fn a_tampered_cursor_or_a_paging_link_to_another_host_sends_nothing_there() {
    // rule: S8
    let bench = SignedIn::start();
    bench.sync();
    let calendar = bench
        .planner
        .sync_calendars(Some(&bench.account.id))
        .unwrap()
        .remove(0);
    let database = bench._vault.path().join(".mosaic/planner.sqlite3");
    let conn = rusqlite::Connection::open(&database).unwrap();
    let cursor: String = conn
        .query_row(
            "SELECT cursor FROM sync_calendars WHERE id = ?1",
            [&calendar.id],
            |row| row.get(0),
        )
        .unwrap();
    assert!(cursor.contains(GRAPH_HOST), "{cursor}");
    conn.execute(
        "UPDATE sync_calendars SET cursor = ?1 WHERE id = ?2",
        [&cursor.replace(GRAPH_HOST, ELSEWHERE_HOST), &calendar.id],
    )
    .unwrap();
    drop(conn);
    bench.graph.edit_event(
        bench.graph.events(&bench.work)[0]["id"].as_str().unwrap(),
        json!({"subject": "Moved"}),
    );
    let report = bench.run();
    assert!(
        report.outcome != SyncOutcome::Completed || error_of(&report, "Work").is_some(),
        "{report:?}"
    );
    // And a paging link that points elsewhere, on a pass that lists the calendar again.
    let conn = rusqlite::Connection::open(&database).unwrap();
    conn.execute(
        "UPDATE sync_calendars SET cursor = NULL WHERE id = ?1",
        [&calendar.id],
    )
    .unwrap();
    drop(conn);
    bench.graph.quirks(|quirks| {
        quirks.link_base = Some(format!("{}/v1.0", bench.graph.url(ELSEWHERE_HOST)));
        quirks.page_size = Some(1);
    });
    bench.graph.put_event(
        &bench.work,
        single("Second", "2026-03-11T09:00:00", "2026-03-11T10:00:00"),
    );
    bench.clock.advance(Duration::hours(1));
    bench.run();
    assert!(
        bench
            .graph
            .requests()
            .iter()
            .all(|request| !request.host.starts_with(ELSEWHERE_HOST)),
        "a request went to the other host"
    );
    assert_eq!(bench.planner.events(true, false).unwrap().len(), 1);
}

#[test]
fn outlook_is_only_reached_over_https_at_a_public_address() {
    // rule: S9
    let graph = FakeGraph::start();
    let network = crate::calendar_sync::net::Network::public().unwrap();
    for root in [
        graph.url(GRAPH_HOST),
        format!("http://127.0.0.1:{}", graph.port()),
        format!("https://127.0.0.1:{}", graph.port()),
        "https://192.168.1.20".to_string(),
        "https://10.0.0.8".to_string(),
        "https://[::1]".to_string(),
        "https://localhost".to_string(),
    ] {
        let transport = GraphTransport::new(network.clone(), Token(token(&graph)), &root).unwrap();
        let url = transport.url("me").unwrap();
        let error =
            block_on(transport.send(crate::calendar_sync::microsoft::http::Request::get(&url)))
                .unwrap_err();
        assert!(
            matches!(
                error,
                ProviderError::Rejected(_) | ProviderError::Unavailable(_)
            ),
            "{root}: {error:?}"
        );
    }
    assert!(graph.requests().is_empty());
    // The sign-in, too, is refused before anything is built over plain HTTP.
    let secrets = MemorySecrets::default();
    let microsoft = Microsoft::with(
        Service::at(&graph.url(GRAPH_HOST), &graph.entra().url()),
        network,
        &secrets,
        TokenCache::new(),
    );
    assert!(microsoft.begin_sign_in(MS_CLIENT_ID, "common").is_err());
    assert!(graph.entra().requests().is_empty());
}

#[test]
fn no_secret_of_an_outlook_sign_in_is_anywhere_but_the_keychain() {
    // rule: S7
    let bench = SignedIn::start();
    bench.sync();
    let entra = bench.graph.entra();
    let mut said_elsewhere: Vec<String> = Vec::new();
    // Passes of every kind: a renewal, a refused renewal, a failure, a write.
    entra.expire_access_tokens();
    said_elsewhere.push(format!("{:?}", bench.sync()));
    bench.retitle_first("Changed in Mosaic");
    said_elsewhere.push(format!("{:?}", bench.sync()));
    bench.graph.fail_next(
        None,
        Some("calendarView/delta"),
        GraphFault::Status(500, None),
    );
    bench.clock.advance(Duration::hours(1));
    said_elsewhere.push(format!("{:?}", bench.run()));
    entra.expire_access_tokens();
    entra.quirks(|quirks| quirks.refuse_with = Some((400, "invalid_grant".into(), 70000)));
    bench.clock.advance(Duration::hours(1));
    said_elsewhere.push(format!("{:?}", bench.run()));
    entra.quirks(|quirks| quirks.refuse_with = None);
    // A failed exchange and a refused sign-in again.
    let microsoft = bench.microsoft();
    entra.quirks(|quirks| quirks.refuse_with = Some((400, "invalid_grant".into(), 70000)));
    let error = block_on(microsoft.reauthorize(
        &bench.planner,
        agreed(&bench.graph, &microsoft),
        &bench.account.id,
    ))
    .unwrap_err();
    said_elsewhere.push(format!("{error} {error:?}"));
    entra.quirks(|quirks| quirks.refuse_with = None);
    let sign_in = agreed(&bench.graph, &microsoft);
    said_elsewhere.push(format!("{sign_in:?} {:?}", bench.cache));
    let account =
        block_on(microsoft.reauthorize(&bench.planner, sign_in, &bench.account.id)).unwrap();
    said_elsewhere.push(format!("{account:?} {microsoft:?}"));
    said_elsewhere.push(format!(
        "{:?} {:?} {:?}",
        bench.planner.sync_accounts().unwrap(),
        bench.planner.sync_log(None, 500).unwrap(),
        bench.planner.sync_conflicts(true).unwrap()
    ));
    for request in bench.graph.requests() {
        said_elsewhere.push(said(&request));
    }
    // The database, every file of the vault.
    for entry in walk(bench._vault.path()) {
        said_elsewhere.push(String::from_utf8_lossy(&std::fs::read(entry).unwrap()).into_owned());
    }
    let secrets = entra.secrets();
    assert!(secrets.len() > 6);
    for text in &said_elsewhere {
        for secret in &secrets {
            for spelling in spellings(secret) {
                assert!(!text.contains(&spelling), "a secret in: {text}");
            }
        }
    }
}

fn walk(folder: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            files.extend(walk(&path));
        } else {
            files.push(path);
        }
    }
    files
}

impl SignedIn {
    fn retitle_first(&self, title: &str) {
        let event = self.planner.events(true, false).unwrap().remove(0);
        let mut update = super::update_of(&event);
        update.title = title.to_string();
        self.planner.update_event(&event.id, update).unwrap();
    }
}

#[test]
fn reauthorize_needs_a_stored_outlook_account() {
    let bench = SignedIn::start();
    let microsoft = bench.microsoft();
    let caldav = bench
        .planner
        .sync_add_account(NewSyncAccount {
            provider: "caldav".into(),
            name: "Other".into(),
            config: json!({}),
        })
        .unwrap();
    assert!(
        block_on(microsoft.reauthorize(
            &bench.planner,
            agreed(&bench.graph, &microsoft),
            &caldav.id,
        ))
        .is_err()
    );
}

// ---------------------------------------------------------------------------------------------
// The model of the property test, with Outlook's side

/// The fake Graph's calendar "Work" as the model's [`RemoteSide`]. Events made on this side
/// are named by the model (`p0`, `r5`) and by Graph (`iCalUId`); `idents` maps one to the
/// other.
struct GraphSide<'a> {
    graph: &'a FakeGraph,
    work: &'a str,
    idents: &'a Mutex<HashMap<String, String>>,
}

/// The identity Mosaic reads from a Graph event: its `MosaicUid` property, else `iCalUId`.
fn identity_of(event: &Value) -> String {
    event
        .get("singleValueExtendedProperties")
        .and_then(Value::as_array)
        .and_then(|properties| {
            properties.iter().find(|property| {
                property
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.ends_with("Name MosaicUid"))
            })
        })
        .and_then(|property| property.get("value"))
        .and_then(Value::as_str)
        .or_else(|| event.get("iCalUId").and_then(Value::as_str))
        .unwrap_or_default()
        .to_string()
}

fn day_of(value: &Value) -> u32 {
    value["start"]["dateTime"].as_str().unwrap()[8..10]
        .parse()
        .unwrap()
}

impl GraphSide<'_> {
    fn ident(&self, uid: &str) -> String {
        self.idents
            .lock()
            .unwrap()
            .get(uid)
            .cloned()
            .unwrap_or_else(|| uid.to_string())
    }

    fn find(&self, uid: &str) -> Option<Value> {
        let ident = self.ident(uid);
        self.graph
            .events(self.work)
            .into_iter()
            .find(|event| identity_of(event) == ident)
    }

    fn id(event: &Value) -> String {
        event["id"].as_str().unwrap().to_string()
    }

    /// The `n`-th occurrence of a repeating event, if it is there.
    fn occurrence(&self, uid: &str, n: u32) -> Option<String> {
        let event = self.find(uid)?;
        if event["recurrence"].is_null() || n >= 3 {
            return None;
        }
        let id = Self::id(&event);
        let start = self
            .graph
            .occurrence_start(&id, n as usize)
            .format("%Y-%m-%dT%H:%M:%SZ")
            .to_string();
        self.graph
            .occurrences(&id)
            .iter()
            .any(|occurrence| occurrence["originalStart"].as_str() == Some(start.as_str()))
            .then_some(id)
    }
}

fn graph_single(title: &str, day: u32) -> Value {
    json!({
        "subject": title,
        "isAllDay": false,
        "start": {"dateTime": format!("2026-04-{day:02}T10:00:00"), "timeZone": "UTC"},
        "end": {"dateTime": format!("2026-04-{day:02}T11:00:00"), "timeZone": "UTC"},
    })
}

impl super::property::RemoteSide for GraphSide<'_> {
    fn put(&self, uid: &str, title: &str, day: u32) {
        match self.find(uid) {
            Some(event) => {
                let mut patch = graph_single(title, day);
                patch["recurrence"] = Value::Null;
                self.graph.edit_event(&Self::id(&event), patch);
            }
            None => {
                let id = self.graph.put_event(self.work, graph_single(title, day));
                let ident = identity_of(&self.graph.event(&id).unwrap());
                self.idents.lock().unwrap().insert(uid.to_string(), ident);
            }
        }
    }

    fn remove(&self, uid: &str) -> bool {
        self.find(uid)
            .map(|event| self.graph.delete_event(&Self::id(&event)))
            .is_some()
    }

    fn edit_occurrence(&self, uid: &str, n: u32, title: &str) -> bool {
        self.occurrence(uid, n)
            .map(|id| {
                self.graph
                    .edit_occurrence(&id, n as usize, json!({"subject": title}))
            })
            .is_some()
    }

    fn delete_occurrence(&self, uid: &str, n: u32) -> bool {
        self.occurrence(uid, n)
            .map(|id| self.graph.delete_occurrence(&id, n as usize))
            .is_some()
    }

    fn has(&self, uid: &str) -> bool {
        self.find(uid).is_some()
    }

    fn state(&self) -> std::collections::BTreeSet<(String, u32)> {
        let mut state = std::collections::BTreeSet::new();
        for event in self.graph.events(self.work) {
            if event["recurrence"].is_null() {
                state.insert((
                    event["subject"].as_str().unwrap().to_string(),
                    day_of(&event),
                ));
            } else {
                for occurrence in self.graph.occurrences(&Self::id(&event)) {
                    state.insert((
                        occurrence["subject"].as_str().unwrap().to_string(),
                        day_of(&occurrence),
                    ));
                }
            }
        }
        state
    }
}

/// An Outlook bench as the model's [`Harness`](super::property::Harness).
struct GraphHarness {
    outlook: Outlook,
    idents: Mutex<HashMap<String, String>>,
}

impl GraphHarness {
    fn new() -> Self {
        Self {
            outlook: Outlook::on_disk(|_, _| {}),
            idents: Mutex::default(),
        }
    }
}

impl super::property::Harness for GraphHarness {
    fn planner(&self) -> &PlannerService {
        &self.outlook.planner
    }

    fn database(&self) -> std::path::PathBuf {
        self.outlook
            .vault
            .as_ref()
            .unwrap()
            .path()
            .join(".mosaic/planner.sqlite3")
    }

    fn side(&self) -> Box<dyn super::property::RemoteSide + '_> {
        Box::new(GraphSide {
            graph: &self.outlook.graph,
            work: &self.outlook.work,
            idents: &self.idents,
        })
    }

    fn seed(&self) {
        let side = self.side();
        for index in 0..3 {
            side.put(&format!("p{index}"), &format!("P{index}"), 1 + index);
        }
        let id = self.outlook.graph.put_event(
            &self.outlook.work,
            json!({
                "subject": "P3",
                "isAllDay": false,
                "start": {"dateTime": "2026-04-04T10:00:00", "timeZone": "UTC"},
                "end": {"dateTime": "2026-04-04T11:00:00", "timeZone": "UTC"},
                "recurrence": {
                    "pattern": {"type": "daily", "interval": 1},
                    "range": {"type": "numbered", "numberOfOccurrences": 3,
                              "startDate": "2026-04-04", "recurrenceTimeZone": "UTC"}
                }
            }),
        );
        let ident = identity_of(&self.outlook.graph.event(&id).unwrap());
        self.idents.lock().unwrap().insert("p3".into(), ident);
    }

    fn sync(&self) -> SyncReport {
        self.outlook.sync()
    }

    fn run(&self) -> SyncReport {
        self.outlook.run(SyncMode::Apply)
    }

    fn create(&self, input: crate::planner::CreateEvent) -> PlannerEvent {
        self.outlook.create_in(&self.outlook.work, input)
    }

    fn forget_requests(&self) {
        self.outlook.graph.take_requests();
    }

    fn wrote(&self) -> bool {
        !self.outlook.graph.writes().is_empty()
    }

    fn assert_conditional(&self) {
        for request in self.outlook.graph.requests() {
            if matches!(request.method.as_str(), "PATCH" | "DELETE") {
                assert!(
                    request.header("if-match").is_some(),
                    "unconditional {} of {}",
                    request.method,
                    request.path
                );
            }
        }
    }

    fn identity(&self, uid: &str) -> String {
        self.idents
            .lock()
            .unwrap()
            .get(uid)
            .cloned()
            .unwrap_or_else(|| uid.to_string())
    }
}

mod outlook_interleavings {
    use super::super::property::{check_with, op};
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: 64,
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        #[test]
        fn any_interleaving_converges_with_an_outlook_account_too(
            ops in proptest::collection::vec(op(), 1..24)
        ) {
            check_with(super::GraphHarness::new(), &ops)?;
        }
    }
}

#[test]
fn the_interleavings_that_matter_most_converge_with_an_outlook_account_too() {
    use super::property::Op::*;
    for ops in [
        vec![LocalEdit(0, 5), RemoteEdit(0, 6)],
        vec![LocalEdit(0, 5), RemoteDelete(0)],
        vec![LocalTrash(0), RemoteEdit(0, 6)],
        vec![LocalTrash(0), RemoteDelete(0)],
        vec![LocalTrash(0), Sync, LocalRestore(0)],
        vec![
            LocalCreate(3),
            LocalEdit(4, 9),
            Sync,
            RemoteEdit(4, 2),
            LocalTrash(4),
        ],
        vec![RemoteCreate(3), RemoteDelete(4), RemoteCreate(7)],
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
            RemoteEditOccurrence(3, 0),
            Sync,
            RemoteDelete(3),
            LocalEdit(3, 4),
        ],
        vec![
            LocalEdit(0, 5),
            LocalTrash(0),
            RemoteDelete(0),
            Sync,
            LocalRestore(0),
            LocalEdit(0, 6),
        ],
    ] {
        super::property::check_with(GraphHarness::new(), &ops)
            .unwrap_or_else(|error| panic!("{ops:?}: {error}"));
    }
}

// ---------------------------------------------------------------------------------------------
// The rules

#[test]
fn every_safety_rule_and_outlook_blocking_has_a_test_here() {
    let source = include_str!("microsoft.rs");
    let rules = [
        "S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "B1", "B2", "B3", "B4", "B5",
    ];
    for rule in rules {
        assert!(
            source.contains(&format!("    // rule: {rule}\n")),
            "no test is tagged {rule}"
        );
    }
}
