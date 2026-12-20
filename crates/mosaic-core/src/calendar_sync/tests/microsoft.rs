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
use crate::calendar_sync::{ProviderError, engine};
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
