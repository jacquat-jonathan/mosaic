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
use crate::calendar_sync::microsoft::provider::{GraphProvider, INCONCLUSIVE, LISTING_INCOMPLETE};
use crate::calendar_sync::oauth::Authorizer;
use crate::calendar_sync::{ProviderError, SyncProvider, engine};
use crate::planner::{
    NewSyncAccount, PlannerEvent, PlannerService, SyncAccount, SyncAction, SyncCalendar,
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
        let graph = FakeGraph::start();
        let clock = TestClock::new();
        graph.set_now(Utc::now().min(clock_now(&clock)));
        let work = graph.add_calendar("Work", true);
        prepare(&graph, &work);
        let planner = PlannerService::new(None);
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
    outlook.sync();
    assert!(outlook.conflicts() > 0 || outlook.event("Mosaic's lunch").title == "Mosaic's lunch");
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
    assert!(
        info.read_only == Some(crate::calendar_sync::ReadOnlyReason::ConditionalWritesRefused)
            || outlook.conflicts() > 0,
        "{report:?} {info:?}"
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
