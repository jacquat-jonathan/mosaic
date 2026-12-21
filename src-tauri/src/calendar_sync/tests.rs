//! Calendar accounts in the app, against the core's fake calendar server and fake sign-in
//! service: when passes run, what every command does and refuses, and that nothing secret is
//! in anything the webview is given.

use super::scheduler::{Asked, INTERVAL, Scheduler, first_pass_done};
use super::service::{self, Backend, Browser, ClientIds, PassEnd, SyncShared};
use super::views::SyncAccountView;
use crate::CmdResult;
use chrono::{DateTime, Duration, Utc};
use mosaic_core::calendar_subscriptions::SecretStore;
use mosaic_core::calendar_sync::fake_graph::{
    FakeEntra, FakeGraph, GRAPH_HOST, GraphFault, LOGIN_HOST, ME_ID, ME_MAIL, MS_CLIENT_ID,
};
use mosaic_core::calendar_sync::oauth::TokenCache;
use mosaic_core::calendar_sync::testing::{
    CLIENT_ID, CLIENT_SECRET, FakeCalDav, FakeOAuth, Fault, GOOGLE_CALDAV_HOST, GOOGLE_TOKEN_HOST,
    HOST, MemorySecrets, browse, planner_in,
};
use mosaic_core::calendar_sync::{SyncOutcome, caldav, google, microsoft};
use mosaic_core::planner::{
    CreateEvent, GUARD_CHANGED, NewSyncAccount, PlannerService, SyncAccount, SyncAccountStatus,
    SyncCalendar, SyncDirection, UpdateEvent, VAULT_COPY,
};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

const USER: &str = "owner@example.test";
/// The password of the test account. Nothing the webview gets may contain it.
const PASSWORD: &str = "Zx9-app-specific-pw-Q7!";

#[derive(Default)]
struct Ids(Mutex<Option<String>>, Mutex<Option<(String, String)>>);

impl ClientIds for Ids {
    fn google(&self) -> Option<String> {
        self.0.lock().unwrap().clone()
    }

    fn set_google(&self, id: Option<&str>) -> CmdResult<()> {
        *self.0.lock().unwrap() = id.map(str::to_string);
        Ok(())
    }

    fn microsoft(&self) -> Option<(String, String)> {
        self.1.lock().unwrap().clone()
    }

    fn set_microsoft(&self, client: Option<(&str, &str)>) -> CmdResult<()> {
        *self.1.lock().unwrap() = client.map(|(id, tenant)| (id.to_string(), tenant.to_string()));
        Ok(())
    }
}

/// What the person does in the browser.
#[derive(Clone, Copy, PartialEq)]
enum Person {
    Agrees,
    Refuses,
    /// Leaves the page open.
    Waits,
}

/// A browser that is given the sign-in's address and does what `Person` would there; or one
/// that can't be opened.
struct TestBrowser {
    oauth: Arc<FakeOAuth>,
    person: Person,
    opens: bool,
    opened: Arc<Mutex<Vec<String>>>,
}

impl Browser for TestBrowser {
    fn open(&self, address: &str) -> bool {
        if !self.opens {
            return false;
        }
        self.opened.lock().unwrap().push(address.to_string());
        let (oauth, person, address) = (self.oauth.clone(), self.person, address.to_string());
        std::thread::spawn(move || {
            let back = match person {
                Person::Agrees => oauth.consent(&address),
                Person::Refuses => oauth.deny(&address),
                Person::Waits => return,
            };
            browse(&back, None);
        });
        true
    }
}

struct Bench {
    server: Arc<FakeCalDav>,
    planner: Arc<PlannerService>,
    backend: Arc<Backend<MemorySecrets>>,
    shared: Arc<SyncShared>,
    vault: tempfile::TempDir,
}

fn event(index: u32) -> String {
    let day = 1 + index % 27;
    format!(
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:e{index:02}\r\nDTSTAMP:20260101T000000Z\r\nDTSTART:202604{day:02}T100000Z\r\nDTEND:202604{day:02}T110000Z\r\nSUMMARY:Event {index:02}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
}

impl Bench {
    /// A server with a `work` calendar of `events` events that takes a password, and a Mosaic
    /// with no account yet.
    fn new(events: u32) -> Self {
        Self::build(events, false)
    }

    /// The same with a server that is laid out like Google's and takes its tokens.
    fn google(events: u32) -> Self {
        Self::build(events, true)
    }

    fn build(events: u32, google: bool) -> Self {
        let server = Arc::new(FakeCalDav::start(USER, PASSWORD));
        if google {
            server.google();
        }
        server.add_calendar("work", "Work");
        for index in 0..events {
            server.put("work", &format!("e{index:02}.ics"), &event(index));
        }
        Self::around(server, tempfile::tempdir().unwrap())
    }

    /// A Mosaic on the vault in `vault`, talking to `server`.
    fn around(server: Arc<FakeCalDav>, vault: tempfile::TempDir) -> Self {
        // Google's sign-in service: the fake one of a Google-like server, else nothing listens.
        let sign_in = if server.is_google() {
            server.google().url(GOOGLE_TOKEN_HOST)
        } else {
            format!("http://{GOOGLE_TOKEN_HOST}:9")
        };
        let backend = Backend {
            secrets: MemorySecrets::default(),
            network: server.network(),
            google: google::Service::at(
                &server.url(GOOGLE_CALDAV_HOST),
                &format!("{sign_in}/authorize"),
                &sign_in,
            ),
            microsoft: microsoft::Service::at(
                &format!("http://{GRAPH_HOST}:9"),
                &format!("http://{LOGIN_HOST}:9"),
            ),
            tokens: TokenCache::new(),
            client_ids: Box::new(Ids::default()),
        };
        Self {
            planner: Arc::new(planner_in(vault.path())),
            server,
            backend: Arc::new(backend),
            shared: Arc::new(SyncShared::default()),
            vault,
        }
    }

    fn planner(&self) -> &PlannerService {
        &self.planner
    }

    fn request(&self) -> caldav::ConnectRequest {
        caldav::ConnectRequest {
            name: "Work account".into(),
            server: self.server.url(HOST),
            username: USER.into(),
            password: PASSWORD.into(),
            default_timezone: "Europe/Zurich".into(),
        }
    }

    fn connect(&self) -> SyncAccountView {
        service::connect_caldav(self.planner(), &self.backend, &self.shared, self.request())
            .unwrap()
    }

    /// Connected with a password, the `work` calendar switched on and synced.
    fn synced(events: u32) -> (Self, SyncAccountView) {
        let bench = Self::new(events);
        let account = bench.connect();
        service::set_calendar(bench.planner(), &account.calendars[0].id, Some(true), None).unwrap();
        bench.sync(&account.id);
        let account = bench.account(&account.id);
        (bench, account)
    }

    /// What the timer or a change does, on this thread: every pass that is owed, as each ended.
    fn sync(&self, account: &str) -> Vec<PassEnd> {
        self.passes(account, self.shared.request(account))
    }

    /// What "Sync now" does, on this thread.
    fn sync_now(&self, account: &str) -> Vec<PassEnd> {
        self.passes(account, self.shared.request_by_person(account))
    }

    fn passes(&self, account: &str, asked: Asked) -> Vec<PassEnd> {
        let ends = Mutex::new(Vec::new());
        if asked == Asked::Start {
            service::run_started(
                self.planner(),
                &self.backend,
                &self.shared,
                account,
                &|end| ends.lock().unwrap().push(end.clone()),
            );
        }
        ends.into_inner().unwrap()
    }

    fn overview(&self) -> super::views::SyncOverview {
        service::overview(self.planner(), &self.backend, &self.shared).unwrap()
    }

    fn account(&self, id: &str) -> SyncAccountView {
        self.overview()
            .accounts
            .into_iter()
            .find(|account| account.id == id)
            .unwrap()
    }

    fn titles(&self) -> Vec<String> {
        let mut titles: Vec<String> = self
            .planner()
            .events(false, false)
            .unwrap()
            .into_iter()
            .map(|event| event.title)
            .collect();
        titles.sort();
        titles
    }

    fn browser(&self, person: Person) -> TestBrowser {
        TestBrowser {
            oauth: self.server.google(),
            person,
            opens: true,
            opened: Arc::default(),
        }
    }

    fn google_request(&self) -> google::ConnectRequest {
        google::ConnectRequest {
            name: "Google".into(),
            address: USER.into(),
            default_timezone: "Europe/Zurich".into(),
        }
    }

    fn sign_in_as(&self, browser: &TestBrowser) -> CmdResult<SyncAccountView> {
        service::sign_in_google(
            self.planner(),
            &self.backend,
            &self.shared,
            browser,
            self.google_request(),
        )
    }

    /// The owner's client saved, and a Google account signed in with it.
    fn sign_in(&self) -> SyncAccountView {
        service::save_google_client(&self.backend, Some(&client_file()), None, None).unwrap();
        self.sign_in_as(&self.browser(Person::Agrees)).unwrap()
    }

    /// Everything the webview can be given about the accounts, as it is sent.
    fn sent_to_the_webview(&self) -> String {
        let planner = self.planner();
        [
            serde_json::to_string(&self.overview()).unwrap(),
            serde_json::to_string(&service::conflicts(planner, true).unwrap()).unwrap(),
            serde_json::to_string(&service::log(planner, None, 200).unwrap()).unwrap(),
            serde_json::to_string(&service::event_infos(planner).unwrap()).unwrap(),
        ]
        .concat()
    }
}

/// The file Google lets the owner download for a "Desktop app" client.
fn client_file() -> String {
    format!(
        r#"{{"installed":{{"client_id":"{CLIENT_ID}","client_secret":"{CLIENT_SECRET}","redirect_uris":["http://localhost"]}}}}"#
    )
}

fn new_event(title: &str) -> CreateEvent {
    serde_json::from_value(serde_json::json!({
        "title": title,
        "description": "",
        "location": "",
        "participants": [],
        "all_day": false,
        "start_value": "2026-05-04T08:00:00Z",
        "end_value": "2026-05-04T09:00:00Z",
        "timezone": "Europe/Zurich",
    }))
    .unwrap()
}

fn message<T>(result: CmdResult<T>) -> String {
    match result {
        Ok(_) => panic!("this was not refused"),
        Err(error) => error.to_string(),
    }
}

fn outcome(end: &PassEnd) -> &SyncOutcome {
    &end.report.as_ref().unwrap().outcome
}

fn stored_account(status: SyncAccountStatus, backoff: Option<DateTime<Utc>>) -> SyncAccount {
    SyncAccount {
        id: "a".into(),
        provider: "caldav".into(),
        name: "A".into(),
        config: serde_json::json!({}),
        status,
        status_detail: None,
        failures: 0,
        backoff_until: backoff.map(|at| at.to_rfc3339()),
        last_sync_at: None,
        last_error: None,
        created_at: "2026-01-01T00:00:00Z".into(),
    }
}

// When passes run.

#[test]
fn requests_while_a_pass_runs_become_one_more_pass_not_one_each() {
    let now = Utc::now();
    let mut scheduler = Scheduler::default();
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert!(scheduler.running("a"));
    for _ in 0..3 {
        assert_eq!(scheduler.request("a", now), Asked::Queued);
    }
    // Another account is not held up by this one.
    assert_eq!(scheduler.request("b", now), Asked::Start);
    // The running pass ends: exactly one more runs, and the account stays taken for it.
    assert!(scheduler.finished("a", false, now));
    assert!(scheduler.running("a"));
    assert_eq!(scheduler.request("a", now), Asked::Queued);
    assert!(scheduler.finished("a", false, now));
    assert!(!scheduler.finished("a", false, now));
    assert!(!scheduler.running("a"));
    assert_eq!(scheduler.request("a", now), Asked::Start);
    // A pass nobody asked for again is followed by one more only when it says so itself.
    assert!(scheduler.finished("a", true, now));
    assert!(!scheduler.finished("a", false, now));
    // A pass that could not start frees the account; the pass asked for behind it is owed.
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert_eq!(scheduler.request("a", now), Asked::Queued);
    scheduler.free("a");
    assert!(!scheduler.running("a"));
    assert_eq!(scheduler.take_owed(), ["a"]);
    scheduler.free("a");
    scheduler.free("nobody");
    assert!(scheduler.take_owed().is_empty());
    assert!(!scheduler.finished("nobody", true, now));
    // A removed account is forgotten, but not while something of it still runs.
    assert_eq!(scheduler.request("b", now), Asked::Queued);
    scheduler.forget("b");
    assert!(scheduler.running("b"));
    scheduler.free("b");
    scheduler.forget("b");
    assert!(scheduler.take_owed().is_empty(), "nothing is owed to it");
    assert_eq!(scheduler.request("b", now), Asked::Start);
}

#[test]
fn a_hold_is_not_a_pass_and_what_was_asked_for_during_it_is_owed_however_it_ends() {
    let start = Utc::now();
    let account = stored_account(SyncAccountStatus::Active, None);
    let mut scheduler = Scheduler::default();
    assert_eq!(scheduler.request("a", start), Asked::Start);
    scheduler.finished("a", false, start);
    // A quarter of an hour later the account is due. A dry run or a sign-in holds it then.
    let now = start + INTERVAL;
    assert!(scheduler.due(&account, now));
    assert!(scheduler.hold("a"));
    assert!(!scheduler.hold("a"), "one thing at a time");
    assert!(scheduler.running("a") && !scheduler.due(&account, now));
    // Two requests meanwhile start nothing.
    assert_eq!(scheduler.request("a", now), Asked::Queued);
    assert_eq!(scheduler.request_by_person("a", now), Asked::Queued);
    scheduler.free("a");
    // The hold did not count as a pass start: the timer's pass is not pushed back by it.
    assert!(scheduler.due(&account, now));
    // And the request is owed, once, as the person's.
    assert_eq!(scheduler.take_owed(), ["a"]);
    assert!(scheduler.take_owed().is_empty());
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert!(scheduler.take_person("a"));
    // A pass holds the account against a hold too.
    assert!(!scheduler.hold("a"));
}

#[test]
fn an_account_is_due_after_its_interval_and_never_inside_the_engines_wait() {
    let now = Utc::now();
    let mut scheduler = Scheduler::default();
    let active = stored_account(SyncAccountStatus::Active, None);
    // Never started by this run of the app: due (the pass after launch).
    assert!(scheduler.due(&active, now));
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert!(!scheduler.due(&active, now + INTERVAL), "it is running");
    scheduler.finished("a", false, now);
    assert!(!scheduler.due(&active, now + Duration::minutes(14)));
    assert!(scheduler.due(&active, now + INTERVAL));

    // The wait the engine set after a failed pass is never cut short, however long ago the
    // last pass was; once it is over the account is due.
    let later = now + Duration::hours(3);
    let waiting = stored_account(
        SyncAccountStatus::Active,
        Some(later + Duration::minutes(40)),
    );
    assert!(!Scheduler::may_run(&waiting, later));
    assert!(!scheduler.due(&waiting, later));
    assert!(!scheduler.due(&waiting, later + Duration::minutes(39)));
    assert!(scheduler.due(&waiting, later + Duration::minutes(41)));

    // An account that waits for something to be set up is tried like one that failed; one
    // that is paused or needs a new sign-in is not tried at all.
    assert!(scheduler.due(&stored_account(SyncAccountStatus::NeedsSetup, None), later));
    let setup_waits = stored_account(
        SyncAccountStatus::NeedsSetup,
        Some(later + Duration::minutes(5)),
    );
    assert!(!scheduler.due(&setup_waits, later));
    for status in [
        SyncAccountStatus::Disabled,
        SyncAccountStatus::NeedsCredentials,
    ] {
        assert!(!scheduler.due(&stored_account(status, None), later));
    }
    // One that waits for credentials only because its secret was not in the Keychain is looked
    // at on the timer like a working one (that pass reads the Keychain and asks no server).
    let mut missing = stored_account(SyncAccountStatus::NeedsCredentials, None);
    missing.status_detail = Some(caldav::PASSWORD_MISSING.into());
    assert!(scheduler.due(&missing, later));
    missing.status_detail = Some("the calendar server refused the sign-in".into());
    assert!(!scheduler.due(&missing, later));
}

#[test]
fn a_pass_that_leaves_work_to_send_at_once_is_not_repeated_in_a_loop() {
    let now = Utc::now();
    let mut scheduler = Scheduler::default();
    assert!(scheduler.may_send("a", now));
    // Each pass that ends with something still to send doubles the wait, up to the interval.
    let mut waits = Vec::new();
    for _ in 0..8 {
        scheduler.sent("a", true, now);
        let wait = (1..=16 * 60)
            .map(Duration::seconds)
            .find(|wait| scheduler.may_send("a", now + *wait))
            .unwrap();
        waits.push(wait.num_seconds());
    }
    assert_eq!(waits, [30, 60, 120, 240, 480, 900, 900, 900]);
    assert!(!scheduler.may_send("a", now));
    // A pass that sent everything ends it.
    scheduler.sent("a", false, now);
    assert!(scheduler.may_send("a", now));
    // "Sync now" and the timer are not held back by it.
    scheduler.sent("a", true, now);
    assert_eq!(scheduler.request("a", now), Asked::Start);
    scheduler.finished("a", false, now);
    assert!(scheduler.due(
        &stored_account(SyncAccountStatus::Active, None),
        now + INTERVAL
    ));
}

#[test]
fn a_burst_of_changes_is_sent_soon_after_its_last_and_never_long_after_its_first() {
    use super::scheduler::{Burst, DEBOUNCE, DEBOUNCE_LIMIT};
    use std::time::{Duration as Wait, Instant};
    let start = Instant::now();
    let at = |seconds: u64| start + Wait::from_secs(seconds);
    let mut burst = Burst::default();
    assert_eq!(burst.wait(start), None, "nothing waits");

    // One change: sent five seconds later. Only the first change of a burst starts the wait.
    assert!(burst.changed(start));
    assert!(!burst.changed(at(1)));
    assert_eq!(burst.wait(at(1)), Some(DEBOUNCE));
    assert_eq!(burst.wait(at(4)), Some(Wait::from_secs(2)));
    assert_eq!(burst.wait(at(6)), None);
    // The burst is over: the next change starts a new one.
    assert!(burst.changed(at(7)));
    assert_eq!(burst.wait(at(12)), None);

    // Edits that never pause for five seconds (typing, an agent working through a list) are
    // still sent: half a minute after the first of them.
    let mut burst = Burst::default();
    let mut sent_at = None;
    for second in 0..120 {
        if second % 4 == 0 {
            burst.changed(at(second));
        }
        if burst.wait(at(second)).is_none() {
            sent_at = Some(second);
            break;
        }
    }
    assert_eq!(sent_at, Some(DEBOUNCE_LIMIT.as_secs()));
    // And the edits after that are a new burst, with a limit of its own.
    assert!(burst.changed(at(32)));
    assert_eq!(burst.wait(at(33)), Some(Wait::from_secs(4)));

    // A wait that could not be started holds nothing back.
    burst.forget();
    assert_eq!(burst.wait(at(33)), None);
    assert!(burst.changed(at(34)));
}

#[test]
fn one_more_pass_is_owed_after_the_first_pass_of_a_calendar_only() {
    let calendar = |id: &str, enabled: bool, synced: bool| SyncCalendar {
        id: id.into(),
        account_id: "a".into(),
        remote_id: format!("/{id}/"),
        name: id.into(),
        color: None,
        enabled,
        server_read_only: false,
        user_read_only: false,
        missing: false,
        last_sync_at: synced.then(|| "2026-01-01T00:00:00Z".to_string()),
        last_error: None,
        needs_confirmation: None,
        events: 0,
        cannot_read_changes: false,
    };
    let before = [calendar("one", true, false), calendar("two", true, true)];
    assert!(first_pass_done(
        &before,
        &[calendar("one", true, true), calendar("two", true, true)]
    ));
    // The first pass failed, the calendar was synced before, or it is switched off.
    assert!(!first_pass_done(&before, &before));
    assert!(!first_pass_done(
        &[calendar("two", true, true)],
        &[calendar("two", true, true)]
    ));
    assert!(!first_pass_done(
        &before,
        &[calendar("one", false, true), calendar("two", true, true)]
    ));
    assert!(!first_pass_done(&[], &[]));
}

#[test]
fn without_an_account_nothing_is_asked_of_any_server() {
    let bench = Bench::new(3);
    let none = Vec::<String>::new();
    assert_eq!(service::due_accounts(bench.planner(), &bench.shared), none);
    assert_eq!(
        service::outbound_accounts(bench.planner(), &bench.shared),
        none
    );
    assert_eq!(
        service::accounts_to_sync(bench.planner(), None).unwrap(),
        none
    );
    // A local event changes nothing about that.
    bench.planner().create_event(new_event("Local")).unwrap();
    assert_eq!(
        service::outbound_accounts(bench.planner(), &bench.shared),
        none
    );
    assert_eq!(service::due_accounts(bench.planner(), &bench.shared), none);
    let overview = bench.overview();
    assert!(overview.accounts.is_empty());
    assert!(!overview.vault_copy && !overview.signing_in);
    assert_eq!(overview.open_conflicts, 0);
    assert_eq!(overview.google_client.client_id, None);
    assert_eq!(
        overview
            .kinds
            .iter()
            .map(|kind| kind.id.as_str())
            .collect::<Vec<_>>(),
        ["caldav", "google", "microsoft"]
    );
    assert!(service::event_infos(bench.planner()).unwrap().is_empty());
    assert!(bench.server.requests().is_empty());
}

#[test]
fn a_pass_asked_for_while_one_runs_runs_once_after_it() {
    let (bench, account) = Bench::synced(3);
    // While the pass talks to the server, "Sync now" is pressed and changes made in Mosaic
    // ask too: four requests in all.
    let (shared, id, asked) = (
        bench.shared.clone(),
        account.id.clone(),
        Arc::new(AtomicUsize::new(0)),
    );
    let counted = asked.clone();
    bench.server.before(move |_, _| {
        if counted.fetch_add(1, Ordering::SeqCst) == 0 {
            for _ in 0..4 {
                assert_eq!(shared.request(&id), Asked::Queued);
            }
            assert!(shared.running(&id));
        }
    });
    let ends = bench.sync(&account.id);
    bench.server.clear_before();
    assert!(
        asked.load(Ordering::SeqCst) >= 2,
        "both passes asked the server"
    );
    // One pass, and one more for the four requests together.
    assert_eq!(ends.len(), 2);
    assert!(
        ends.iter()
            .all(|end| *outcome(end) == SyncOutcome::Completed)
    );
    assert!(!bench.shared.running(&account.id));
    assert!(!bench.account(&account.id).running);
}

#[test]
fn the_first_pass_of_a_calendar_is_followed_by_one_that_sends_what_waited() {
    let bench = Bench::new(2);
    let account = bench.connect();
    let calendar = &account.calendars[0];
    assert!(!calendar.enabled, "nothing syncs until the person says so");
    service::set_calendar(bench.planner(), &calendar.id, Some(true), None).unwrap();
    service::create_event(
        bench.planner(),
        new_event("Made before the first pass"),
        &calendar.id,
    )
    .unwrap();
    let ends = bench.sync(&account.id);
    // The first pass only brought the calendar's events in; the second sent the new one.
    assert_eq!(ends.len(), 2);
    assert!(ends[0].changed);
    assert_eq!(bench.server.names("work").len(), 3);
    assert_eq!(
        bench.titles(),
        ["Event 00", "Event 01", "Made before the first pass"]
    );
    // A later pass is one pass.
    assert_eq!(bench.sync(&account.id).len(), 1);
}

#[test]
fn a_failed_pass_sets_a_wait_that_only_a_person_cuts_short_and_never_the_servers() {
    let (bench, account) = Bench::synced(2);
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(500, None));
    let ends = bench.sync(&account.id);
    assert_eq!(ends.len(), 1);
    let SyncOutcome::Failed { retry_at, .. } = outcome(&ends[0]) else {
        panic!("{ends:?}");
    };
    assert!(retry_at.is_some());
    let shown = bench.account(&account.id);
    assert_eq!(shown.retry_at, *retry_at);
    assert!(shown.last_error.is_some());
    // The wait is Mosaic's own, and the view says so: "Sync now" asks at once.
    assert!(!shown.retry_asked_by_server);
    assert_eq!(shown.person_retry_at, None);

    // Something waits to be sent. Neither the timer nor the change starts a pass, and a pass
    // nobody asked for in person is answered "waiting" by the engine, with nothing sent.
    service::create_event(bench.planner(), new_event("Waits"), &shown.calendars[0].id).unwrap();
    assert!(service::due_accounts(bench.planner(), &bench.shared).is_empty());
    assert!(service::outbound_accounts(bench.planner(), &bench.shared).is_empty());
    bench.server.take_requests();
    let ends = bench.sync(&account.id);
    assert!(matches!(outcome(&ends[0]), SyncOutcome::Waiting { .. }));
    assert!(bench.server.take_requests().is_empty());
    assert_eq!(bench.server.names("work").len(), 2);

    // "Sync now" is the person asking: it goes out at once, and what waited is sent.
    let ends = bench.sync_now(&account.id);
    assert_eq!(outcome(&ends[0]), &SyncOutcome::Completed, "{ends:?}");
    assert_eq!(bench.server.names("work").len(), 3);
    assert_eq!(bench.account(&account.id).retry_at, None);
    // It was one pass: the next one the app starts by itself is an ordinary one again.
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(500, None));
    bench.sync(&account.id);
    bench.server.take_requests();
    assert!(matches!(
        outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Waiting { .. }
    ));
    assert!(bench.server.take_requests().is_empty());
    bench.sync_now(&account.id);

    // A wait the server asked for holds for the person too, and the view says whose it is.
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(429, Some("3600".into())));
    assert!(matches!(
        outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Failed { .. }
    ));
    let shown = bench.account(&account.id);
    assert!(shown.retry_at.is_some() && shown.retry_asked_by_server);
    assert_eq!(shown.person_retry_at, shown.retry_at);
    bench.server.take_requests();
    let ends = bench.sync_now(&account.id);
    assert!(matches!(outcome(&ends[0]), SyncOutcome::Waiting { .. }));
    assert!(bench.server.take_requests().is_empty());
}

#[test]
fn sync_now_does_not_ask_a_busy_server_again_within_a_minute() {
    let (bench, account) = Bench::synced(2);
    // Busy, without saying for how long.
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(503, None));
    assert!(matches!(
        outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Failed { .. }
    ));
    let shown = bench.account(&account.id);
    assert!(!shown.retry_asked_by_server);
    let from = shown
        .person_retry_at
        .clone()
        .expect("a person's pass waits");
    let from = DateTime::parse_from_rfc3339(&from).unwrap();
    let left = from.with_timezone(&Utc) - Utc::now();
    assert!(
        left > Duration::seconds(30) && left <= Duration::minutes(1),
        "{left}"
    );
    // Clicking again and again sends nothing.
    bench.server.take_requests();
    for _ in 0..3 {
        let ends = bench.sync_now(&account.id);
        assert!(matches!(outcome(&ends[0]), SyncOutcome::Waiting { .. }));
    }
    assert!(bench.server.take_requests().is_empty());
}

#[test]
fn sync_now_behind_a_running_pass_is_the_next_pass_and_still_one_at_a_time() {
    let now = Utc::now();
    let mut scheduler = Scheduler::default();
    // A pass the timer started runs; it is nobody's.
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert!(!scheduler.take_person("a"));
    // The person asks twice meanwhile: nothing starts, one more pass is owed, and it is theirs.
    assert_eq!(scheduler.request_by_person("a", now), Asked::Queued);
    assert_eq!(scheduler.request_by_person("a", now), Asked::Queued);
    assert!(scheduler.running("a"));
    assert!(scheduler.finished("a", false, now));
    assert!(scheduler.take_person("a"));
    // Once: the pass after that is the app's own again.
    assert!(!scheduler.finished("a", false, now));
    assert_eq!(scheduler.request("a", now), Asked::Start);
    assert!(!scheduler.take_person("a"));
    assert!(!scheduler.take_person("nobody"));
    // With nothing running, the person's request starts the pass itself.
    scheduler.finished("a", false, now);
    assert_eq!(scheduler.request_by_person("a", now), Asked::Start);
    assert!(scheduler.take_person("a"));
}

/// A Keychain that panics when it is read: what a bug anywhere inside a pass would do.
struct Breaks<'a>(&'a MemorySecrets);

impl SecretStore for Breaks<'_> {
    fn set(&self, id: &str, value: &str) -> mosaic_core::Result<()> {
        self.0.set(id, value)
    }

    fn find(&self, _: &str) -> mosaic_core::Result<Option<String>> {
        panic!("a bug inside a pass (this panic is the test's)")
    }

    fn delete(&self, id: &str) {
        self.0.delete(id);
    }
}

#[test]
fn a_sync_now_owed_in_a_vault_that_is_no_longer_open_is_dropped_with_its_pass() {
    let (bench, account) = Bench::synced(1);
    // "Sync now" for an account of another vault, asked while a command held it, owed when
    // the hold ended; that vault was closed meanwhile.
    let elsewhere = "account-of-another-vault";
    bench.shared.with_scheduler(|scheduler| {
        let now = Utc::now();
        assert!(scheduler.hold(elsewhere));
        assert_eq!(scheduler.request_by_person(elsewhere, now), Asked::Queued);
        scheduler.free(elsewhere);
        // The same for an account of this vault.
        assert!(scheduler.hold(&account.id));
        assert_eq!(scheduler.request_by_person(&account.id, now), Asked::Queued);
        scheduler.free(&account.id);
    });
    assert_eq!(
        service::owed_accounts(bench.planner(), &bench.shared),
        std::slice::from_ref(&account.id)
    );
    // The dropped pass took the person's request with it; the one that is owed keeps it.
    bench.shared.with_scheduler(|scheduler| {
        assert!(!scheduler.take_person(elsewhere));
        assert!(scheduler.take_person(&account.id));
    });
}

#[test]
fn a_pass_or_a_dry_run_that_panics_leaves_the_account_free() {
    let (bench, account) = Bench::synced(2);
    let breaks = Backend {
        secrets: Breaks(&bench.backend.secrets),
        network: bench.server.network(),
        google: bench.backend.google.clone(),
        microsoft: bench.backend.microsoft.clone(),
        tokens: TokenCache::new(),
        client_ids: Box::new(Ids::default()),
    };
    let id = account.id.as_str();
    let panics =
        |work: &(dyn Fn() + Sync)| std::thread::scope(|scope| scope.spawn(work).join()).is_err();

    // A pass panics, with one more asked for behind it.
    assert_eq!(bench.shared.request(id), Asked::Start);
    assert_eq!(bench.shared.request_by_person(id), Asked::Queued);
    assert!(panics(&|| {
        service::run_started(bench.planner(), &breaks, &bench.shared, id, &|_| {});
    }));
    // The account is free, and its card says what happened instead of "Syncing…".
    assert!(!bench.shared.running(id));
    let shown = bench.account(id);
    assert!(!shown.running);
    assert_eq!(shown.last_error.as_deref(), Some(service::STOPPED));

    // A dry run panics while it holds the account.
    assert!(panics(&|| {
        let _ = service::preview(bench.planner(), &breaks, &bench.shared, id, &[]);
    }));
    assert!(!bench.shared.running(id));

    // So the next pass starts instead of queueing behind nothing, and clears the sentence.
    bench.server.take_requests();
    let ends = bench.sync(id);
    assert_eq!(outcome(&ends[0]), &SyncOutcome::Completed, "{ends:?}");
    assert!(!bench.server.take_requests().is_empty());
    assert_eq!(bench.account(id).last_error, None);
    // And the account can be removed: it is not "syncing right now" for ever.
    service::remove_account(bench.planner(), &bench.backend, &bench.shared, id, false).unwrap();
}

#[test]
fn a_change_made_in_mosaic_names_its_account_for_a_pass() {
    let (bench, account) = Bench::synced(2);
    let planner = bench.planner();
    assert!(service::outbound_accounts(planner, &bench.shared).is_empty());
    let calendar = account.calendars[0].clone();
    let created = service::create_event(planner, new_event("New here"), &calendar.id).unwrap();
    let infos = service::event_infos(planner).unwrap();
    let info = infos
        .iter()
        .find(|info| info.event_id == created.id)
        .unwrap();
    assert!(info.pending && !info.create_refused && info.read_only.is_none());
    assert_eq!(
        service::outbound_accounts(planner, &bench.shared),
        std::slice::from_ref(&account.id)
    );
    bench.sync(&account.id);
    assert!(service::outbound_accounts(planner, &bench.shared).is_empty());
    assert_eq!(bench.server.names("work").len(), 3);

    // A paused account is not asked, whatever waits.
    service::create_event(planner, new_event("Later"), &calendar.id).unwrap();
    let paused =
        service::set_account_enabled(planner, &bench.backend, &bench.shared, &account.id, false)
            .unwrap();
    assert_eq!(paused.status, SyncAccountStatus::Disabled);
    assert!(service::outbound_accounts(planner, &bench.shared).is_empty());
    assert!(service::due_accounts(planner, &bench.shared).is_empty());
    assert!(service::accounts_to_sync(planner, None).unwrap().is_empty());
    bench.server.take_requests();
    assert_eq!(*outcome(&bench.sync(&account.id)[0]), SyncOutcome::Disabled);
    assert!(bench.server.take_requests().is_empty());
    let resumed =
        service::set_account_enabled(planner, &bench.backend, &bench.shared, &account.id, true)
            .unwrap();
    assert_eq!(resumed.status, SyncAccountStatus::Active);
    // Resuming one that is not paused changes nothing.
    let same =
        service::set_account_enabled(planner, &bench.backend, &bench.shared, &account.id, true)
            .unwrap();
    assert_eq!(same.status, SyncAccountStatus::Active);
    bench.sync(&account.id);
    assert_eq!(bench.server.names("work").len(), 4);
}

#[test]
fn only_an_account_that_has_something_to_send_is_asked_after_a_change() {
    let (bench, account) = Bench::synced(2);
    let planner = bench.planner();
    // A second account in the vault, switched on, with nothing to send.
    let other = planner
        .sync_add_account(NewSyncAccount {
            provider: "caldav".into(),
            name: "Other account".into(),
            config: serde_json::json!({ "username": "other@example.test" }),
        })
        .unwrap();
    assert_eq!(other.status, SyncAccountStatus::Active);
    let outbound = || service::outbound_accounts(planner, &bench.shared);
    assert!(outbound().is_empty());

    // A change for the first account names the first account, and only it.
    service::create_event(planner, new_event("Waits"), &account.calendars[0].id).unwrap();
    assert_eq!(outbound(), std::slice::from_ref(&account.id));
    assert_eq!(
        planner.sync_outbound_accounts().unwrap(),
        std::slice::from_ref(&account.id)
    );

    // While that account waits after a failed pass, its change starts no pass: not of itself,
    // and not of the other account, which has nothing to do with it.
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(500, None));
    assert!(matches!(
        outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Failed { .. }
    ));
    assert!(planner.sync_has_outbound_work().unwrap());
    assert!(outbound().is_empty(), "{:?}", outbound());

    // Once it is sent, nothing is named.
    bench.sync_now(&account.id);
    assert!(planner.sync_outbound_accounts().unwrap().is_empty());
    assert!(outbound().is_empty());
}

// Password accounts.

#[test]
fn connecting_a_password_account_imports_nothing_and_shows_what_a_first_pass_would_bring() {
    let bench = Bench::new(3);
    let account = bench.connect();
    assert_eq!(
        (
            account.kind.as_str(),
            account.name.as_str(),
            account.user.as_str()
        ),
        ("caldav", "Work account", USER)
    );
    assert_eq!(account.status, SyncAccountStatus::Active);
    assert_eq!(account.calendars.len(), 1);
    assert!(!account.calendars[0].enabled);
    assert!(bench.titles().is_empty());

    // The preview: what switching the calendar on would bring in. Nothing is written, here
    // or there, and the calendar is still off.
    bench.server.take_requests();
    let report = service::preview(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &account.id,
        std::slice::from_ref(&account.calendars[0].id),
    )
    .unwrap();
    assert!(report.dry_run);
    assert!(service::owed_accounts(bench.planner(), &bench.shared).is_empty());
    assert_eq!(report.outcome, SyncOutcome::Completed);
    assert_eq!(report.calendars[0].changes.len(), 3);
    assert!(bench.titles().is_empty());
    assert!(!bench.account(&account.id).calendars[0].enabled);
    assert!(
        bench
            .server
            .take_requests()
            .iter()
            .all(|request| !matches!(request.method.as_str(), "PUT" | "DELETE"))
    );
    assert!(!bench.shared.running(&account.id));

    // Then the person switches it on, and a pass brings the events in.
    service::set_calendar(bench.planner(), &account.calendars[0].id, Some(true), None).unwrap();
    bench.sync(&account.id);
    assert_eq!(bench.titles(), ["Event 00", "Event 01", "Event 02"]);
    let shown = bench.account(&account.id);
    assert_eq!(shown.calendars[0].events, 3);
    assert!(shown.last_sync_at.is_some() && shown.retry_at.is_none());

    // Nothing the webview is given holds the password, the account's stored settings or a
    // calendar's address on the server.
    let sent = bench.sent_to_the_webview();
    assert!(sent.contains("Work account"));
    assert!(!sent.contains(PASSWORD), "{sent}");
    assert!(!sent.contains("remote_id") && !sent.contains("\"config\""));
    assert!(!sent.contains("/dav/calendars"), "{sent}");
}

#[test]
fn connecting_a_password_account_is_refused_with_a_sentence_and_no_password_in_it() {
    let bench = Bench::new(1);
    let with = |change: &dyn Fn(&mut caldav::ConnectRequest)| {
        let mut request = bench.request();
        change(&mut request);
        message(service::connect_caldav(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            request,
        ))
    };
    assert_eq!(
        with(&|request| request.server = "  ".into()),
        "enter the calendar server's address"
    );
    for refusal in [
        with(&|request| request.username = " ".into()),
        with(&|request| request.password = String::new()),
    ] {
        assert_eq!(
            refusal,
            "a calendar account needs a user name and a password"
        );
    }
    assert!(
        bench.server.requests().is_empty(),
        "refused before anything was sent"
    );
    // The server refuses the password: said so, without the password.
    let wrong = "not-the-password-77";
    let refusal = with(&|request| request.password = wrong.into());
    assert!(
        !refusal.contains(wrong) && !refusal.contains(PASSWORD),
        "{refusal}"
    );
    assert!(bench.planner().sync_accounts().unwrap().is_empty());
    assert!(bench.backend.secrets.all().is_empty());
    // Without a name the account is called by its user.
    let unnamed = service::connect_caldav(bench.planner(), &bench.backend, &bench.shared, {
        let mut request = bench.request();
        request.name = " ".into();
        request
    })
    .unwrap();
    assert_eq!(unnamed.name, USER);
}

#[test]
fn a_refused_password_pauses_the_account_until_a_new_one_is_saved() {
    let (bench, account) = Bench::synced(2);
    let new_password = "changed-on-the-server-55";
    bench.server.set_password(new_password);
    let ends = bench.sync(&account.id);
    assert_eq!(*outcome(&ends[0]), SyncOutcome::NeedsCredentials);
    let shown = bench.account(&account.id);
    assert_eq!(shown.status, SyncAccountStatus::NeedsCredentials);
    assert!(service::due_accounts(bench.planner(), &bench.shared).is_empty());

    let update = |id: &str, password: &str| {
        service::update_password(bench.planner(), &bench.backend, &bench.shared, id, password)
    };
    assert_eq!(message(update(&account.id, "")), "enter the new password");
    assert!(message(update("nobody", "x")).starts_with("not found"));
    // A wrong one is refused and changes nothing; the sentence doesn't hold it.
    let wrong = message(update(&account.id, "still-wrong-123"));
    assert!(!wrong.contains("still-wrong-123"), "{wrong}");
    assert_eq!(
        bench.account(&account.id).status,
        SyncAccountStatus::NeedsCredentials
    );
    assert!(!bench.shared.running(&account.id));
    // While a pass of the account runs, the password is not swapped under it.
    assert_eq!(bench.shared.request(&account.id), Asked::Start);
    assert_eq!(message(update(&account.id, new_password)), service::BUSY);
    bench.shared.abandon(&account.id);
    let updated = update(&account.id, new_password).unwrap();
    assert_eq!(updated.status, SyncAccountStatus::Active);
    assert!(!bench.shared.running(&account.id));
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    assert!(!bench.sent_to_the_webview().contains(new_password));
}

#[test]
fn a_keychain_that_cant_be_read_fails_the_pass_and_does_not_ask_for_the_password() {
    let (bench, account) = Bench::synced(2);
    // Locked, say: the password is still there, reading it fails.
    bench.backend.secrets.fail_reads(true);
    bench.server.take_requests();
    let ends = bench.sync(&account.id);
    assert!(
        matches!(outcome(&ends[0]), SyncOutcome::Failed { .. }),
        "{:?}",
        ends[0]
    );
    assert!(bench.server.take_requests().is_empty());
    let shown = bench.account(&account.id);
    assert_eq!(shown.status, SyncAccountStatus::Active);
    assert_eq!(shown.status_detail, None);
    assert!(shown.retry_at.is_some());
    assert!(!shown.needs_client);
    bench.backend.secrets.fail_reads(false);
}

#[test]
fn a_vault_whose_keychain_is_empty_asks_for_the_password_again_and_imports_nothing_twice() {
    let (bench, account) = Bench::synced(3);
    let titles = bench.titles();
    assert_eq!(titles.len(), 3);
    // The vault on another Mac, or the Keychain entry removed: no secret at all.
    bench.backend.secrets.0.lock().unwrap().clear();
    bench.server.take_requests();
    let ends = bench.sync(&account.id);
    assert_eq!(ends.len(), 1);
    assert_eq!(*outcome(&ends[0]), SyncOutcome::NeedsCredentials);
    // Nothing was asked of the server, and nothing waits or counts as a failure.
    assert!(bench.server.take_requests().is_empty());
    let shown = bench.account(&account.id);
    assert_eq!(shown.status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(
        shown.status_detail.as_deref(),
        Some(caldav::PASSWORD_MISSING)
    );
    assert_eq!(
        (shown.retry_at, shown.last_error, shown.needs_client),
        (None, None, false)
    );
    let stored = bench.planner().sync_accounts().unwrap().remove(0);
    assert_eq!((stored.failures, stored.backoff_until), (0, None));
    assert!(service::due_accounts(bench.planner(), &bench.shared).is_empty());
    // Looking at what a pass would do asks nothing either.
    let dry = service::preview(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &account.id,
        &[],
    )
    .unwrap();
    assert_eq!(
        (dry.dry_run, dry.outcome),
        (true, SyncOutcome::NeedsCredentials)
    );
    assert!(bench.server.take_requests().is_empty());

    // Reconnect: the password entered again. The same account, calendars and events.
    let again = service::update_password(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &account.id,
        PASSWORD,
    )
    .unwrap();
    assert_eq!(
        (again.id.as_str(), again.status, again.status_detail),
        (account.id.as_str(), SyncAccountStatus::Active, None)
    );
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    assert_eq!(bench.titles(), titles);
    assert_eq!(bench.overview().accounts.len(), 1);
    assert_eq!(bench.account(&account.id).calendars[0].events, 3);
}

#[test]
fn a_dry_run_is_refused_for_what_it_cannot_look_at() {
    let (bench, account) = Bench::synced(1);
    let preview = |account: &str, calendars: &[String]| {
        service::preview(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            account,
            calendars,
        )
    };
    assert!(message(preview("nobody", &[])).starts_with("not found"));
    assert!(
        message(preview(&account.id, &["no-such-calendar".to_string()])).starts_with("not found")
    );
    // Not while a pass of the account runs.
    assert_eq!(bench.shared.request(&account.id), Asked::Start);
    assert_eq!(message(preview(&account.id, &[])), service::BUSY);
    bench.shared.abandon(&account.id);
    // A pass asked for during a dry run is owed after it.
    let asked = Arc::new(AtomicUsize::new(0));
    let (shared, id, once) = (bench.shared.clone(), account.id.clone(), asked.clone());
    bench.server.before(move |_, _| {
        if once.fetch_add(1, Ordering::SeqCst) == 0 {
            assert_eq!(shared.request(&id), Asked::Queued);
        }
    });
    let report = preview(&account.id, &[]).unwrap();
    assert!(report.dry_run);
    assert!(!bench.shared.running(&account.id));
    let owed = || service::owed_accounts(bench.planner(), &bench.shared);
    assert_eq!(owed(), std::slice::from_ref(&account.id));
    // The same when the dry run fails: the request is not dropped with it.
    asked.store(0, Ordering::SeqCst);
    bench.server.fail_next(None, Fault::Drop);
    let failed = preview(&account.id, &[]);
    assert!(
        failed.is_ok_and(|report| matches!(report.outcome, SyncOutcome::Failed { .. })),
        "the dry run fails"
    );
    bench.server.clear_before();
    assert!(!bench.shared.running(&account.id));
    assert_eq!(owed(), std::slice::from_ref(&account.id));
    assert!(owed().is_empty());
}

// The deletion guard, listing again, conflicts.

#[test]
fn many_deletions_wait_for_the_person_and_are_made_only_after_they_confirm() {
    let (bench, account) = Bench::synced(12);
    for index in 0..11 {
        bench.server.remove("work", &format!("e{index:02}.ics"));
    }
    let ends = bench.sync(&account.id);
    assert_eq!(ends.len(), 1);
    let calendar = bench.account(&account.id).calendars.remove(0);
    let trip = calendar.needs_confirmation.clone().unwrap();
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Pull, 11, 12)
    );
    assert_eq!(bench.titles().len(), 12, "nothing was deleted");
    // Asking again doesn't delete either.
    bench.sync(&account.id);
    assert_eq!(bench.titles().len(), 12);
    assert!(
        message(service::confirm_deletions(
            bench.planner(),
            "no-such-calendar",
            &trip.at,
            trip.deletions,
        ))
        .starts_with("not found")
    );
    assert_eq!(bench.titles().len(), 12);
    // The pass above held the same deletions back again: what the person saw first is no
    // longer the report that waits, and its confirmation is refused.
    let current = bench.account(&account.id).calendars[0]
        .needs_confirmation
        .clone()
        .unwrap();
    assert_ne!(current.at, trip.at);
    let stale = service::confirm_deletions(bench.planner(), &calendar.id, &trip.at, trip.deletions)
        .unwrap_err();
    assert_eq!(
        (stale.code(), stale.to_string().as_str()),
        ("conflict", GUARD_CHANGED)
    );
    bench.sync(&account.id);
    assert_eq!(
        bench.titles().len(),
        12,
        "a refused confirmation allows nothing"
    );
    let current = bench.account(&account.id).calendars[0]
        .needs_confirmation
        .clone()
        .unwrap();
    let confirmed = service::confirm_deletions(
        bench.planner(),
        &calendar.id,
        &current.at,
        current.deletions,
    )
    .unwrap();
    assert_eq!(confirmed.account_id, account.id);
    bench.sync(&account.id);
    assert_eq!(bench.titles(), ["Event 11"]);
    assert!(
        bench.account(&account.id).calendars[0]
            .needs_confirmation
            .is_none()
    );
}

/// What the guide tells the owner about AI apps and the `mosaic` command: they can't ask for a
/// pass, but what they change in a synced event is sent like the owner's own change, and only
/// many deletions at once wait for the owner.
#[test]
fn what_an_agent_changes_on_disk_is_sent_and_only_many_deletions_wait_for_the_person() {
    let (bench, account) = Bench::synced(30);
    // The CLI or an AI app: another process on the vault's planner database.
    let agent = planner_in(bench.vault.path());
    let found = |title: &str| {
        agent
            .events(false, false)
            .unwrap()
            .into_iter()
            .find(|event| event.title == title)
            .unwrap()
    };
    let trash = |title: &str| {
        let event = found(title);
        let archived = agent.archive_event(&event.id, event.revision).unwrap();
        agent.trash_event(&event.id, archived.revision).unwrap();
    };
    let rename = |title: &str, to: &str| {
        let event = found(title);
        let mut input = serde_json::to_value(&event).unwrap();
        input["title"] = to.into();
        input["expected_revision"] = event.revision.into();
        agent
            .update_event(&event.id, serde_json::from_value(input).unwrap())
            .unwrap();
    };
    let on_server = || {
        let texts: Vec<String> = bench
            .server
            .data(|data| data.events("work"))
            .into_iter()
            .map(|(_, text)| text)
            .collect();
        texts
    };
    let waiting = || {
        bench.account(&account.id).calendars[0]
            .needs_confirmation
            .clone()
    };

    // Ten deletions and an edit: a third of the calendar, but not more than ten events.
    for index in 0..10 {
        trash(&format!("Event {index:02}"));
    }
    rename("Event 29", "Renamed by an agent");
    // No command of the app was used: the change on disk is what a pass is started for.
    assert_eq!(
        service::outbound_accounts(bench.planner(), &bench.shared),
        std::slice::from_ref(&account.id)
    );
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    // Sent without a question.
    assert_eq!(waiting(), None);
    assert_eq!(on_server().len(), 20);
    assert!(
        on_server()
            .iter()
            .any(|text| text.contains("Renamed by an agent"))
    );

    // Eleven more of the twenty: more than ten and more than a fifth. None of them is sent
    // until the person confirms; an edit made with them still goes out.
    for index in 10..21 {
        trash(&format!("Event {index:02}"));
    }
    rename("Event 28", "Renamed again");
    bench.sync(&account.id);
    let trip = waiting().unwrap();
    assert_eq!(
        (trip.direction, trip.deletions, trip.total),
        (SyncDirection::Push, 11, 20)
    );
    assert_eq!(on_server().len(), 20, "no deletion was sent");
    assert!(
        on_server()
            .iter()
            .any(|text| text.contains("Renamed again"))
    );
}

#[test]
fn a_confirmation_of_three_deletions_does_not_delete_the_thirty_a_later_pass_found() {
    let (bench, account) = Bench::synced(30);
    let calendar = account.calendars[0].id.clone();
    let waiting = || {
        bench.account(&account.id).calendars[0]
            .needs_confirmation
            .clone()
    };
    for index in 0..12 {
        bench.server.remove("work", &format!("e{index:02}.ics"));
    }
    bench.sync(&account.id);
    let shown = waiting().unwrap();
    assert_eq!(shown.deletions, 12);
    // The dialog is open on "12 events". A timed pass finds that all 30 are gone.
    for index in 12..30 {
        bench.server.remove("work", &format!("e{index:02}.ics"));
    }
    bench.sync(&account.id);
    assert_eq!(waiting().unwrap().deletions, 30);
    // "Move 12 events to Trash" is clicked.
    let refused =
        service::confirm_deletions(bench.planner(), &calendar, &shown.at, shown.deletions)
            .unwrap_err();
    assert_eq!(refused.code(), "conflict");
    bench.sync(&account.id);
    assert_eq!(bench.titles().len(), 30, "nothing went to the Trash");
    assert_eq!(waiting().unwrap().deletions, 30);
}

#[test]
fn calendars_conflicts_and_events_that_are_not_there_are_refused() {
    let (bench, account) = Bench::synced(1);
    let planner = bench.planner();
    let calendar = &account.calendars[0];
    for refusal in [
        message(service::set_calendar(
            planner,
            "no-such-calendar",
            Some(true),
            None,
        )),
        message(service::relist_calendar(planner, "no-such-calendar")),
        message(service::restore_conflict(planner, 4711)),
        message(service::dismiss_conflict(planner, 4711)),
        message(service::create_event(
            planner,
            new_event("X"),
            "no-such-calendar",
        )),
        message(service::move_event(
            planner,
            "no-such-event",
            &calendar.id,
            None,
        )),
        message(service::set_account_enabled(
            planner,
            &bench.backend,
            &bench.shared,
            "nobody",
            true,
        )),
        message(service::accounts_to_sync(planner, Some("nobody"))),
    ] {
        assert!(refusal.starts_with("not found"), "{refusal}");
    }
    assert!(service::conflicts(planner, true).unwrap().is_empty());
    // Listing again is the person's to ask for, and is one more pass's work.
    let listed = service::relist_calendar(planner, &calendar.id).unwrap();
    assert!(!listed.cannot_read_changes);
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    assert_eq!(bench.titles(), ["Event 00"]);
    // A calendar set to read-only in Mosaic takes no new event and no local one.
    let read_only = service::set_calendar(planner, &calendar.id, None, Some(true)).unwrap();
    assert!(read_only.user_read_only && read_only.enabled);
    let local = planner.create_event(new_event("Local")).unwrap();
    assert!(service::create_event(planner, new_event("X"), &calendar.id).is_err());
    assert!(service::move_event(planner, &local.id, &calendar.id, None).is_err());
    // A move that comes with an edit and is refused saves nothing of the edit: the event
    // keeps its title and the revision the editor holds, so the next Save is not a conflict.
    let edit = |revision: i64| -> UpdateEvent {
        let mut input = serde_json::to_value(new_event("Local, edited")).unwrap();
        input["expected_revision"] = revision.into();
        serde_json::from_value(input).unwrap()
    };
    let stored = || {
        let event = planner
            .events(false, false)
            .unwrap()
            .into_iter()
            .find(|event| event.id == local.id)
            .unwrap();
        (event.title, event.revision)
    };
    let refused = service::move_event(planner, &local.id, &calendar.id, Some(edit(local.revision)));
    assert!(message(refused).starts_with("events can't be added to this calendar"));
    assert_eq!(stored(), ("Local".to_string(), local.revision));
    assert!(
        service::event_infos(planner)
            .unwrap()
            .iter()
            .all(|info| info.event_id != local.id)
    );
    service::set_calendar(planner, &calendar.id, None, Some(false)).unwrap();
    // An edit from a stale copy is refused whole as well.
    let stale = service::move_event(
        planner,
        &local.id,
        &calendar.id,
        Some(edit(local.revision + 7)),
    )
    .unwrap_err();
    assert_eq!(stale.code(), "conflict");
    assert_eq!(stored(), ("Local".to_string(), local.revision));
    let moved =
        service::move_event(planner, &local.id, &calendar.id, Some(edit(local.revision))).unwrap();
    assert!(moved.pending && moved.read_only.is_none() && !moved.create_refused);
    assert_eq!(moved.calendar_id, calendar.id);
    assert_eq!(stored(), ("Local, edited".to_string(), local.revision + 1));
    // The log is given in pages of at most 200, whatever is asked for.
    assert_eq!(service::log(planner, None, 0).unwrap().len(), 1);
    let log = service::log(planner, None, u32::MAX).unwrap();
    assert!(!log.is_empty() && log.len() <= 200);
}

#[test]
fn an_edit_the_server_also_made_is_kept_to_restore_or_dismiss() {
    let (bench, account) = Bench::synced(1);
    let planner = bench.planner();
    let local = planner.events(false, false).unwrap().remove(0);
    let update: UpdateEvent = serde_json::from_value(serde_json::json!({
        "expected_revision": local.revision,
        "title": "Mine",
        "description": local.description,
        "location": local.location,
        "participants": [],
        "all_day": local.all_day,
        "start_value": local.start_value,
        "end_value": local.end_value,
        "timezone": local.timezone,
    }))
    .unwrap();
    planner.update_event(&local.id, update).unwrap();
    bench
        .server
        .put("work", "e00.ics", &event(0).replace("Event 00", "Theirs"));
    bench.sync(&account.id);
    assert_eq!(bench.titles(), ["Theirs"]);
    let conflicts = service::conflicts(planner, false).unwrap();
    assert_eq!(conflicts.len(), 1);
    assert_eq!(conflicts[0].local_title, "Mine");
    assert_eq!(conflicts[0].account_id, account.id);
    assert_eq!(bench.overview().open_conflicts, 1);
    let restored = service::restore_conflict(planner, conflicts[0].id).unwrap();
    assert_eq!(restored.title, "Mine");
    assert!(service::conflicts(planner, false).unwrap().is_empty());
    assert_eq!(bench.overview().open_conflicts, 0);
    assert_eq!(service::conflicts(planner, true).unwrap().len(), 1);
}

// Removing.

#[test]
fn removing_an_account_keeps_its_events_or_trashes_them_and_forgets_its_password() {
    for trash in [false, true] {
        let (bench, account) = Bench::synced(2);
        assert_eq!(bench.backend.secrets.all().len(), 1);
        let remove = |id: &str| {
            service::remove_account(bench.planner(), &bench.backend, &bench.shared, id, trash)
        };
        assert!(message(remove("nobody")).starts_with("not found"));
        // Not while it syncs.
        assert_eq!(bench.shared.request(&account.id), Asked::Start);
        assert_eq!(message(remove(&account.id)), service::BUSY);
        bench.shared.abandon(&account.id);
        bench.server.take_requests();
        let removed = remove(&account.id).unwrap();
        assert_eq!(removed.notice, None);
        assert!(bench.planner().sync_accounts().unwrap().is_empty());
        assert!(bench.backend.secrets.all().is_empty());
        assert_eq!(bench.titles().len(), if trash { 0 } else { 2 });
        assert!(
            bench.server.take_requests().is_empty(),
            "nothing changes on the server"
        );
        assert_eq!(bench.server.names("work").len(), 2);
        assert!(service::due_accounts(bench.planner(), &bench.shared).is_empty());
        assert!(message(remove(&account.id)).starts_with("not found"));
    }
}

#[test]
fn an_account_of_a_kind_this_mosaic_does_not_know_is_shown_and_not_synced() {
    let bench = Bench::new(1);
    let account = bench
        .planner()
        .sync_add_account(NewSyncAccount {
            provider: "exchange-later".into(),
            name: "From a newer Mosaic".into(),
            config: serde_json::json!({ "address": "x@example.test" }),
        })
        .unwrap();
    let shown = bench.account(&account.id);
    assert_eq!(shown.kind, "exchange-later");
    let ends = bench.sync(&account.id);
    assert_eq!(
        ends[0].report.as_ref().unwrap_err(),
        "this version of Mosaic can't sync that kind of calendar account"
    );
    assert!(!ends[0].changed);
    // The reason is shown with the account, and it can still be removed.
    assert!(
        bench
            .account(&account.id)
            .last_error
            .unwrap()
            .contains("can't sync that kind")
    );
    assert_eq!(
        message(service::update_password(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &account.id,
            "x"
        )),
        "this account doesn't sign in with a password"
    );
    assert!(bench.server.requests().is_empty());
    service::remove_account(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &account.id,
        false,
    )
    .unwrap();
    assert!(bench.overview().accounts.is_empty());
}

// Google.

#[test]
fn the_owners_oauth_client_is_kept_in_the_keychain_and_only_its_id_is_shown() {
    let bench = Bench::google(1);
    let save = |file: Option<&str>, id: Option<&str>, secret: Option<&str>| {
        service::save_google_client(&bench.backend, file, id, secret)
    };
    let missing = "enter the OAuth client id and secret in Settings first";
    assert_eq!(message(save(None, None, None)), missing);
    assert_eq!(
        message(save(Some("  "), Some("test-client-id"), None)),
        missing
    );
    assert_eq!(
        message(save(None, Some(" "), Some("test-client-secret"))),
        missing
    );
    for not_a_client in [
        "{}",
        "not json",
        r#"{"web":{"client_id":"test-client-id"}}"#,
    ] {
        assert_eq!(
            message(save(Some(not_a_client), None, None)),
            "this is not the file of a \"Desktop app\" OAuth client"
        );
    }
    assert_eq!(bench.backend.google_client().client_id, None);
    assert!(bench.backend.secrets.all().is_empty());

    // Typed in, or as the downloaded file.
    let typed = save(None, Some(" test-client-id "), Some(" test-client-secret ")).unwrap();
    assert_eq!(typed.client_id.as_deref(), Some("test-client-id"));
    assert!(typed.ready);
    let saved = save(Some(&client_file()), None, None).unwrap();
    assert_eq!(saved.client_id.as_deref(), Some(CLIENT_ID));
    assert!(saved.ready);
    let sent = serde_json::to_string(&saved).unwrap() + &bench.sent_to_the_webview();
    assert!(!sent.contains(CLIENT_SECRET) && !sent.contains("test-client-secret"));
    let kept = |secret: &str| {
        bench
            .backend
            .secrets
            .all()
            .values()
            .any(|value| value.contains(secret))
    };
    assert!(kept(CLIENT_SECRET));

    // Forgetting it: the secret leaves the Keychain and a sign-in can't start.
    let forgotten = service::forget_google_client(Some(bench.planner()), &bench.backend).unwrap();
    assert_eq!((forgotten.client_id, forgotten.ready), (None, false));
    assert!(!kept(CLIENT_SECRET));
    let browser = bench.browser(Person::Agrees);
    assert_eq!(message(bench.sign_in_as(&browser)), missing);
    assert!(browser.opened.lock().unwrap().is_empty());
    // Forgetting when there is none is nothing.
    assert!(
        !service::forget_google_client(None, &bench.backend)
            .unwrap()
            .ready
    );
}

#[test]
fn a_google_account_is_connected_in_the_browser_and_nothing_of_the_sign_in_reaches_the_webview() {
    let bench = Bench::google(2);
    service::save_google_client(&bench.backend, Some(&client_file()), None, None).unwrap();
    let browser = bench.browser(Person::Agrees);
    let account = bench.sign_in_as(&browser).unwrap();
    assert_eq!(
        (
            account.kind.as_str(),
            account.name.as_str(),
            account.user.as_str()
        ),
        ("google", "Google", USER)
    );
    assert!(account.calendars.iter().all(|calendar| !calendar.enabled));
    assert!(!bench.shared.signing_in());
    // The browser was given one address.
    let opened = browser.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1);
    let asked = FakeOAuth::parameters(&opened[0]);
    let work = account
        .calendars
        .iter()
        .find(|calendar| calendar.name == "Work")
        .unwrap();
    service::set_calendar(bench.planner(), &work.id, Some(true), None).unwrap();
    // The calendar's first pass, and the one more that follows it.
    assert_eq!(bench.sync(&account.id).len(), 2);
    assert_eq!(bench.titles(), ["Event 00", "Event 01"]);

    // The webview is given nothing of the sign-in: no code, token or verifier, not the
    // client's secret, and nothing of the address the browser was sent to.
    let sent = serde_json::to_string(&account).unwrap() + &bench.sent_to_the_webview();
    let mut secrets = bench.server.google().secrets();
    assert!(secrets.len() >= 3, "{secrets:?}");
    secrets.extend([
        CLIENT_SECRET.to_string(),
        asked["state"].clone(),
        asked["code_challenge"].clone(),
        asked["redirect_uri"].clone(),
        opened[0].clone(),
    ]);
    for secret in &secrets {
        assert!(
            !sent.contains(secret.as_str()),
            "the webview was given {secret}"
        );
    }
    assert!(!sent.contains("code_challenge") && !sent.contains("/authorize"));

    // The client can't be forgotten while the account signs in with it.
    assert!(
        message(service::forget_google_client(
            Some(bench.planner()),
            &bench.backend
        ))
        .contains("signs in with this OAuth client")
    );
    assert!(bench.backend.google_client().ready);
}

#[test]
fn a_google_sign_in_is_refused_cancelled_or_fails_with_a_sentence_and_leaves_nothing_behind() {
    let bench = Bench::google(1);
    service::save_google_client(&bench.backend, Some(&client_file()), None, None).unwrap();
    let nothing_left = || {
        assert!(!bench.shared.signing_in());
        assert!(bench.planner().sync_accounts().unwrap().is_empty());
    };
    // No address: said before the browser opens.
    let browser = bench.browser(Person::Agrees);
    for address in ["", "not-an-address", "two words@example.test"] {
        let mut request = bench.google_request();
        request.address = address.into();
        assert_eq!(
            message(service::sign_in_google(
                bench.planner(),
                &bench.backend,
                &bench.shared,
                &browser,
                request,
            )),
            "enter the account's Google address"
        );
    }
    assert!(browser.opened.lock().unwrap().is_empty());
    nothing_left();

    // The browser can't be opened: no listener is left waiting.
    let mut closed = bench.browser(Person::Agrees);
    closed.opens = false;
    let no_browser = message(bench.sign_in_as(&closed));
    assert_eq!(no_browser, service::BROWSER_FAILED);
    nothing_left();

    // The person says no in the browser.
    assert_eq!(
        message(bench.sign_in_as(&bench.browser(Person::Refuses))),
        "access was refused in the browser"
    );
    nothing_left();

    // The person leaves the page open: a second sign-in is refused meanwhile, and Cancel
    // ends the wait.
    let waiting = bench.browser(Person::Waits);
    let opened = waiting.opened.clone();
    let (planner, backend, shared, request) = (
        bench.planner.clone(),
        bench.backend.clone(),
        bench.shared.clone(),
        bench.google_request(),
    );
    let first = std::thread::spawn(move || {
        service::sign_in_google(&planner, &backend, &shared, &waiting, request)
    });
    let started = std::time::Instant::now();
    while opened.lock().unwrap().is_empty() {
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(bench.shared.signing_in());
    assert!(bench.overview().signing_in);
    let second = bench.browser(Person::Agrees);
    assert_eq!(message(bench.sign_in_as(&second)), service::SIGN_IN_WAITING);
    assert!(second.opened.lock().unwrap().is_empty());
    assert!(bench.shared.signing_in(), "the first one still waits");
    bench.shared.cancel_sign_in();
    let cancelled = message(first.join().unwrap());
    assert_eq!(cancelled, "the sign-in was cancelled");
    assert!(started.elapsed() < std::time::Duration::from_secs(30));
    nothing_left();
    // Cancel with nothing waiting is nothing.
    bench.shared.cancel_sign_in();

    // No sentence held anything of the address that was opened.
    let address = opened.lock().unwrap()[0].clone();
    let asked = FakeOAuth::parameters(&address);
    for sentence in [&no_browser, &cancelled] {
        assert!(!sentence.contains("http") && !sentence.contains(asked["state"].as_str()));
    }
    // And after all that, a sign-in works.
    let account = bench.sign_in_as(&bench.browser(Person::Agrees)).unwrap();
    assert_eq!(account.kind, "google");
}

/// A browser that can't be opened; while the sign-in that asked for it holds the account, the
/// person chooses "Sync now".
struct AsksMeanwhile<'a>(&'a SyncShared, &'a str);

impl Browser for AsksMeanwhile<'_> {
    fn open(&self, _: &str) -> bool {
        assert_eq!(self.0.request_by_person(self.1), Asked::Queued);
        false
    }
}

#[test]
fn a_sign_in_again_that_fails_keeps_the_pass_that_was_asked_for_meanwhile() {
    let bench = Bench::google(2);
    let account = bench.sign_in();
    let browser = AsksMeanwhile(&bench.shared, &account.id);
    let failed = service::reauthorize(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &browser,
        &account.id,
    );
    assert!(failed.is_err());
    assert!(!bench.shared.running(&account.id) && !bench.shared.signing_in());
    // The pass that was asked for is not gone with the sign-in: it is owed, once, and the
    // command (or the timer) starts it.
    assert_eq!(
        service::owed_accounts(bench.planner(), &bench.shared),
        std::slice::from_ref(&account.id)
    );
    assert!(service::owed_accounts(bench.planner(), &bench.shared).is_empty());
    let ends = bench.passes(&account.id, bench.shared.request(&account.id));
    assert_eq!(outcome(&ends[0]), &SyncOutcome::Completed, "{ends:?}");

    // An account that was removed meanwhile is owed nothing.
    let browser = AsksMeanwhile(&bench.shared, &account.id);
    let _ = service::reauthorize(
        bench.planner(),
        &bench.backend,
        &bench.shared,
        &browser,
        &account.id,
    );
    bench
        .planner()
        .sync_remove_account(&account.id, false)
        .unwrap();
    assert!(service::owed_accounts(bench.planner(), &bench.shared).is_empty());
}

#[test]
fn signing_a_google_account_in_again_keeps_it_and_is_refused_for_other_accounts() {
    let bench = Bench::google(2);
    let account = bench.sign_in();
    let again = |bench: &Bench, id: &str, person: Person| {
        service::reauthorize(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &bench.browser(person),
            id,
        )
    };
    assert!(message(again(&bench, "nobody", Person::Agrees)).starts_with("not found"));
    // Not while a pass of the account runs.
    assert_eq!(bench.shared.request(&account.id), Asked::Start);
    assert_eq!(
        message(again(&bench, &account.id, Person::Agrees)),
        service::BUSY
    );
    bench.shared.abandon(&account.id);
    // Refused in the browser: the account is as it was, and free again.
    assert_eq!(
        message(again(&bench, &account.id, Person::Refuses)),
        "access was refused in the browser"
    );
    assert!(!bench.shared.running(&account.id) && !bench.shared.signing_in());
    assert_eq!(bench.account(&account.id).status, SyncAccountStatus::Active);

    // Google withdrew the sign-in: the account asks for a new one, and gets it.
    let work = account
        .calendars
        .iter()
        .find(|calendar| calendar.name == "Work")
        .unwrap();
    service::set_calendar(bench.planner(), &work.id, Some(true), None).unwrap();
    bench.sync(&account.id);
    let oauth = bench.server.google();
    oauth.withdraw_refresh_tokens();
    oauth.expire_access_tokens();
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::NeedsCredentials
    );
    assert_eq!(
        bench.account(&account.id).status,
        SyncAccountStatus::NeedsCredentials
    );
    let signed = again(&bench, &account.id, Person::Agrees).unwrap();
    assert_eq!(
        (signed.status, signed.id.as_str()),
        (SyncAccountStatus::Active, account.id.as_str())
    );
    assert!(!bench.shared.running(&account.id));
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    assert_eq!(bench.titles(), ["Event 00", "Event 01"]);
}

#[test]
fn a_google_account_whose_keychain_is_empty_is_led_to_the_client_and_then_to_the_sign_in() {
    let bench = Bench::google(2);
    let account = bench.sign_in();
    let work = account
        .calendars
        .iter()
        .find(|calendar| calendar.name == "Work")
        .unwrap();
    service::set_calendar(bench.planner(), &work.id, Some(true), None).unwrap();
    bench.sync(&account.id);
    let titles = bench.titles();
    assert_eq!(titles, ["Event 00", "Event 01"]);
    assert!(!bench.account(&account.id).needs_client);
    let again = |person: Person| {
        service::reauthorize(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &bench.browser(person),
            &account.id,
        )
    };

    // The vault on another Mac: neither the sign-in nor the client's secret is in its Keychain.
    bench.backend.secrets.0.lock().unwrap().clear();
    let oauth = bench.server.google();
    bench.server.take_requests();
    let asked = oauth.requests().len();
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::NeedsCredentials
    );
    assert!(bench.server.take_requests().is_empty());
    assert_eq!(oauth.requests().len(), asked);
    let shown = bench.account(&account.id);
    assert_eq!(shown.status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(shown.status_detail.as_deref(), Some(google::CLIENT_MISSING));
    assert_eq!((shown.retry_at, shown.needs_client), (None, true));
    assert!(!bench.overview().google_client.ready);
    // Signing in again can't start yet, and says what is needed; the browser is not opened.
    let browser = bench.browser(Person::Agrees);
    assert_eq!(
        message(service::reauthorize(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &browser,
            &account.id,
        )),
        "enter the OAuth client id and secret in Settings first"
    );
    assert!(browser.opened.lock().unwrap().is_empty());
    assert!(!bench.shared.running(&account.id));

    // The client set up again, then the sign-in: the same account with the same events.
    service::save_google_client(&bench.backend, Some(&client_file()), None, None).unwrap();
    assert!(!bench.account(&account.id).needs_client);
    let signed = again(Person::Agrees).unwrap();
    assert_eq!(
        (signed.id.as_str(), signed.status, signed.needs_client),
        (account.id.as_str(), SyncAccountStatus::Active, false)
    );
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::Completed
    );
    assert_eq!(bench.titles(), titles);
    assert_eq!(bench.overview().accounts.len(), 1);

    // Only the sign-in gone: the client is there, so Reconnect goes straight to the browser.
    bench
        .backend
        .secrets
        .0
        .lock()
        .unwrap()
        .remove(&mosaic_core::calendar_sync::secret_id(&account.id));
    bench
        .backend
        .tokens
        .forget(&mosaic_core::calendar_sync::secret_id(&account.id));
    assert_eq!(
        *outcome(&bench.sync(&account.id)[0]),
        SyncOutcome::NeedsCredentials
    );
    let shown = bench.account(&account.id);
    assert_eq!(
        (shown.status_detail.as_deref(), shown.needs_client),
        (Some(google::SIGN_IN_MISSING), false)
    );
    assert_eq!(
        again(Person::Agrees).unwrap().status,
        SyncAccountStatus::Active
    );
    assert_eq!(bench.titles(), titles);
}

#[test]
fn a_password_account_is_not_signed_in_again_in_the_browser() {
    let bench = Bench::new(1);
    let account = bench.connect();
    let browser = TestBrowser {
        oauth: Arc::new(FakeOAuth::start()),
        person: Person::Agrees,
        opens: true,
        opened: Arc::default(),
    };
    assert_eq!(
        message(service::reauthorize(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &browser,
            &account.id,
        )),
        service::NOT_IN_THE_BROWSER
    );
    assert!(browser.opened.lock().unwrap().is_empty());
    assert!(!bench.shared.running(&account.id));
}

#[test]
fn removing_a_google_account_says_when_google_did_not_confirm() {
    for refuse in [false, true] {
        let bench = Bench::google(1);
        let account = bench.sign_in();
        if refuse {
            bench
                .server
                .google()
                .quirks(|quirks| quirks.revoke_status = Some(503));
        }
        let removed = service::remove_account(
            bench.planner(),
            &bench.backend,
            &bench.shared,
            &account.id,
            false,
        )
        .unwrap();
        assert_eq!(
            removed.notice.as_deref(),
            refuse.then_some(service::ACCESS_NOT_CONFIRMED)
        );
        assert!(bench.planner().sync_accounts().unwrap().is_empty());
        // The client stays for the next account, and can be forgotten now.
        assert!(bench.backend.google_client().ready);
        let forgotten =
            service::forget_google_client(Some(bench.planner()), &bench.backend).unwrap();
        assert!(!forgotten.ready);
    }
}

// A copy of a vault.

#[test]
fn a_copy_of_a_vault_syncs_nothing_until_the_person_chooses_it() {
    let (bench, account) = Bench::synced(2);
    assert!(!bench.overview().vault_copy);
    let Bench {
        server,
        planner,
        backend,
        vault,
        ..
    } = bench;
    // The planner is closed, and the vault's `.mosaic` folder copied into another folder: a
    // restored backup, or a duplicate made in the Finder.
    drop(planner);
    let duplicate = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(duplicate.path().join(".mosaic")).unwrap();
    for entry in std::fs::read_dir(vault.path().join(".mosaic")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let to = duplicate
                .path()
                .join(".mosaic")
                .join(path.file_name().unwrap());
            std::fs::copy(&path, to).unwrap();
        }
    }
    let copy_root = std::fs::canonicalize(duplicate.path()).unwrap();
    let copy = Bench::around(server, duplicate);
    // The Keychain is the Mac's, not the vault's: the copy finds the account's password there.
    *copy.backend.secrets.0.lock().unwrap() = backend.secrets.all();
    let overview = copy.overview();
    assert!(overview.vault_copy);
    assert_eq!(overview.vault_copy_message, VAULT_COPY);
    assert_eq!(overview.accounts.len(), 1);
    copy.server.take_requests();
    assert!(service::due_accounts(copy.planner(), &copy.shared).is_empty());
    assert!(service::outbound_accounts(copy.planner(), &copy.shared).is_empty());
    for refusal in [
        message(service::accounts_to_sync(copy.planner(), None)),
        message(service::accounts_to_sync(copy.planner(), Some(&account.id))),
        message(service::connect_caldav(
            copy.planner(),
            &copy.backend,
            &copy.shared,
            copy.request(),
        )),
    ] {
        assert_eq!(refusal, VAULT_COPY);
    }
    // A pass that is started all the same is the engine's to refuse.
    let ends = copy.sync(&account.id);
    assert_eq!(*outcome(&ends[0]), SyncOutcome::VaultCopy);
    assert!(
        copy.server.take_requests().is_empty(),
        "a copy sent something"
    );
    // Choosing it needs the vault to have been opened in the app once, which gives the copy
    // an id of its own.
    assert_eq!(
        message(service::adopt_vault(copy.planner())),
        "open this vault in Mosaic once before syncing calendars in it"
    );
    mosaic_core::vault_id::identify_with(&copy_root, None).unwrap();
    assert!(copy.overview().vault_copy);
    service::adopt_vault(copy.planner()).unwrap();
    assert!(!copy.overview().vault_copy);
    assert_eq!(
        service::accounts_to_sync(copy.planner(), None).unwrap(),
        std::slice::from_ref(&account.id)
    );
    drop(vault);
}

#[test]
fn a_google_sign_in_is_refused_in_a_copy_of_a_vault_before_the_browser_opens() {
    let bench = Bench::google(1);
    let account = bench.sign_in();
    let Bench {
        server,
        planner,
        vault,
        ..
    } = bench;
    drop(planner);
    let duplicate = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(duplicate.path().join(".mosaic")).unwrap();
    for entry in std::fs::read_dir(vault.path().join(".mosaic")).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            let to = duplicate
                .path()
                .join(".mosaic")
                .join(path.file_name().unwrap());
            std::fs::copy(&path, to).unwrap();
        }
    }
    let copy = Bench::around(server, duplicate);
    service::save_google_client(&copy.backend, Some(&client_file()), None, None).unwrap();
    let browser = copy.browser(Person::Agrees);
    assert_eq!(message(copy.sign_in_as(&browser)), VAULT_COPY);
    assert_eq!(
        message(service::reauthorize(
            copy.planner(),
            &copy.backend,
            &copy.shared,
            &browser,
            &account.id,
        )),
        VAULT_COPY
    );
    assert!(browser.opened.lock().unwrap().is_empty());
    assert!(!copy.shared.signing_in() && !copy.shared.running(&account.id));
    drop(vault);
}

/// The event the webview hears is the one in the fixture the UI's mock is held to: a session,
/// and nothing about any account.
#[test]
fn the_change_event_matches_the_shared_wire_fixture() {
    use tauri::{Emitter, Listener};
    let fixture: serde_json::Value =
        serde_json::from_str(include_str!("../../../fixtures/events.json")).unwrap();
    let app = tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let received = Arc::new(Mutex::new(None));
    let observed = received.clone();
    app.listen("calendar-sync-changed", move |event| {
        *observed.lock().unwrap() =
            Some(serde_json::from_str::<serde_json::Value>(event.payload()).unwrap())
    });
    app.emit(
        "calendar-sync-changed",
        super::CalendarSyncChanged {
            session: crate::VaultSession::mock(),
        },
    )
    .unwrap();
    assert_eq!(
        *received.lock().unwrap(),
        Some(fixture["calendar-sync-changed"].clone())
    );
}

#[test]
fn a_change_the_service_cant_take_is_counted_on_its_account_and_starts_no_pass() {
    let (bench, account) = Bench::synced(1);
    let planner = bench.planner();
    let calendar = account.calendars[0].clone();
    let created = service::create_event(planner, new_event("Not sendable"), &calendar.id).unwrap();
    assert_eq!(
        service::outbound_accounts(planner, &bench.shared),
        std::slice::from_ref(&account.id)
    );
    // The core marks the queue entry when a service refuses a change for good (as no shipped
    // provider does yet).
    planner
        .sync_mark_unsendable(&created.id, "it can not take this")
        .unwrap();
    let info = service::event_infos(planner)
        .unwrap()
        .into_iter()
        .find(|info| info.event_id == created.id)
        .unwrap();
    // Not waiting to be sent, not a refused create: a change the service can't take.
    assert!(!info.pending && !info.create_refused);
    assert_eq!(info.unsendable.as_deref(), Some("it can not take this"));
    assert_eq!(bench.account(&account.id).unsendable, 1);
    // Nothing asks for a pass for it, and Sync now sends nothing.
    assert!(service::outbound_accounts(planner, &bench.shared).is_empty());
    bench.server.take_requests();
    bench.sync_now(&account.id);
    assert!(
        bench
            .server
            .take_requests()
            .iter()
            .all(|request| request.method != "PUT"),
        "a refused change was sent"
    );
    assert_eq!(bench.account(&account.id).unsendable, 1);
}

#[test]
fn changes_the_service_cant_take_are_counted_per_account_and_a_failed_read_counts_none() {
    use mosaic_core::planner::{EventSyncInfo, SyncLinkState};
    let info = |account: &str, unsendable: Option<&str>| EventSyncInfo {
        event_id: "event".into(),
        calendar_id: "calendar".into(),
        account_id: account.into(),
        state: SyncLinkState::Synced,
        read_only: None,
        pending: false,
        unsendable: unsendable.map(str::to_string),
    };
    let counts = service::counted(Ok(vec![
        info("a", Some("too many participants")),
        info("a", Some("too many participants")),
        info("a", None),
        info("b", Some("too many participants")),
        info("c", None),
    ]));
    assert_eq!(counts.get("a"), Some(&2));
    assert_eq!(counts.get("b"), Some(&1));
    assert_eq!(counts.get("c"), None);
    // The overview reads the events once for every account; when that read fails the accounts
    // are still shown, with no count.
    assert!(service::counted(Err(mosaic_core::Error::Invalid("planner busy".into()))).is_empty());
}

#[test]
fn an_event_whose_series_times_are_fixed_is_shown_as_locked_in_its_times_only() {
    use mosaic_core::calendar_sync::ReadOnlyReason;
    use mosaic_core::planner::{EventSyncInfo, SyncLinkState};
    let info = |read_only| EventSyncInfo {
        event_id: "event".into(),
        calendar_id: "calendar".into(),
        account_id: "account".into(),
        state: SyncLinkState::Synced,
        read_only,
        pending: false,
        unsendable: None,
    };
    let view = super::views::SyncEventView::from(info(Some(ReadOnlyReason::SeriesTimesFixed)));
    assert!(view.times_only);
    assert!(
        view.read_only_explanation
            .unwrap()
            .contains("changed or skipped occurrences")
    );
    for reason in [None, Some(ReadOnlyReason::OrganizerIsSomeoneElse)] {
        assert!(!super::views::SyncEventView::from(info(reason)).times_only);
    }
}

// ---------------------------------------------------------------------------------------------
// Outlook

/// A browser that signs in to the fake Microsoft service, or refuses there with an AADSTS code.
struct EntraBrowser {
    graph: Arc<FakeGraph>,
    refuse: Option<u32>,
    opened: Arc<Mutex<Vec<String>>>,
}

impl Browser for EntraBrowser {
    fn open(&self, address: &str) -> bool {
        self.opened.lock().unwrap().push(address.to_string());
        let (graph, refuse, address) = (self.graph.clone(), self.refuse, address.to_string());
        std::thread::spawn(move || {
            let back = match refuse {
                None => graph.entra().consent(&address),
                Some(code) => graph.entra().refuse(&address, "access_denied", code),
            };
            browse(&back, None);
        });
        true
    }
}

/// A browser that is given a sign-in's address, for either service, and leaves the page open.
#[derive(Default)]
struct LeavesItOpen(Arc<Mutex<Vec<String>>>);

impl Browser for LeavesItOpen {
    fn open(&self, address: &str) -> bool {
        self.0.lock().unwrap().push(address.to_string());
        true
    }
}

impl LeavesItOpen {
    /// Waits until the page was opened.
    fn opened(&self) {
        let started = std::time::Instant::now();
        while self.0.lock().unwrap().is_empty() {
            assert!(started.elapsed() < std::time::Duration::from_secs(20));
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

/// A browser that signs in to the fake Microsoft service with whichever registration it is
/// asked for: the token endpoint, not the page, refuses one it doesn't know.
struct AnyRegistration {
    graph: Arc<FakeGraph>,
    opened: Arc<Mutex<Vec<String>>>,
}

impl Browser for AnyRegistration {
    fn open(&self, address: &str) -> bool {
        self.opened.lock().unwrap().push(address.to_string());
        let (graph, address) = (self.graph.clone(), address.to_string());
        std::thread::spawn(move || browse(&graph.entra().consent_as(&address), None));
        true
    }
}

/// A Mosaic with no account yet, and the fake Microsoft service with a calendar "Work" of one
/// event.
struct Outlook {
    graph: Arc<FakeGraph>,
    /// The fake service's id of "Work".
    work: String,
    planner: Arc<PlannerService>,
    backend: Backend<MemorySecrets>,
    shared: SyncShared,
    _vault: tempfile::TempDir,
}

impl Outlook {
    fn new() -> Self {
        let graph = Arc::new(FakeGraph::start());
        let work = graph.add_calendar("Work", true);
        let day = (Utc::now() + Duration::days(10)).format("%Y-%m-%d");
        graph.put_event(
            &work,
            serde_json::json!({
                "subject": "Dentist",
                "isAllDay": false,
                "start": {"dateTime": format!("{day}T09:00:00"), "timeZone": "UTC"},
                "end": {"dateTime": format!("{day}T10:00:00"), "timeZone": "UTC"},
            }),
        );
        let vault = tempfile::tempdir().unwrap();
        let backend = Backend {
            secrets: MemorySecrets::default(),
            network: graph.network(),
            google: google::Service::at(
                &format!("http://{GOOGLE_CALDAV_HOST}:9"),
                &format!("http://{GOOGLE_TOKEN_HOST}:9/authorize"),
                &format!("http://{GOOGLE_TOKEN_HOST}:9"),
            ),
            microsoft: microsoft::Service::at(&graph.url(GRAPH_HOST), &graph.entra().url()),
            tokens: TokenCache::new(),
            client_ids: Box::new(Ids::default()),
        };
        Self {
            planner: Arc::new(planner_in(vault.path())),
            graph,
            work,
            backend,
            shared: SyncShared::default(),
            _vault: vault,
        }
    }

    fn browser(&self, refuse: Option<u32>) -> EntraBrowser {
        EntraBrowser {
            graph: self.graph.clone(),
            refuse,
            opened: Arc::default(),
        }
    }

    fn request(&self) -> microsoft::ConnectRequest {
        microsoft::ConnectRequest {
            name: String::new(),
            default_timezone: "Europe/Zurich".into(),
        }
    }

    fn sign_in_as(&self, browser: &EntraBrowser) -> CmdResult<SyncAccountView> {
        self.sign_in_as_with(browser)
    }

    fn sign_in_as_with(&self, browser: &dyn Browser) -> CmdResult<SyncAccountView> {
        service::sign_in_microsoft(
            &self.planner,
            &self.backend,
            &self.shared,
            browser,
            self.request(),
        )
    }

    fn overview(&self) -> super::views::SyncOverview {
        service::overview(&self.planner, &self.backend, &self.shared).unwrap()
    }

    fn sync(&self, account: &str) -> Vec<PassEnd> {
        let ends = Mutex::new(Vec::new());
        if self.shared.request(account) == Asked::Start {
            service::run_started(
                &self.planner,
                &self.backend,
                &self.shared,
                account,
                &|end| ends.lock().unwrap().push(end.clone()),
            );
        }
        ends.into_inner().unwrap()
    }
}

#[test]
fn the_microsoft_registration_is_a_client_id_and_a_tenant_and_neither_is_a_secret() {
    let outlook = Outlook::new();
    let kind = outlook
        .overview()
        .kinds
        .into_iter()
        .find(|kind| kind.id == "microsoft")
        .unwrap();
    assert_eq!(kind.name, "Outlook / Microsoft 365");
    assert_eq!(kind.sign_in, super::views::SyncSignIn::Browser);
    let client = outlook.overview().microsoft_client;
    assert_eq!(
        (client.client_id, client.tenant, client.ready),
        (None, None, false)
    );
    // Without one, a sign-in doesn't start.
    assert_eq!(
        message(outlook.sign_in_as(&outlook.browser(None))),
        microsoft::CLIENT_MISSING
    );
    for (id, tenant, said) in [
        ("", "common", microsoft::CLIENT_MISSING),
        ("my app", "common", microsoft::CLIENT_ID_INVALID),
        (MS_CLIENT_ID, "contoso", microsoft::TENANT_INVALID),
        (MS_CLIENT_ID, "evil.test/x", microsoft::TENANT_INVALID),
    ] {
        assert_eq!(
            message(service::save_microsoft_client(&outlook.backend, id, tenant)),
            said
        );
    }
    let saved = service::save_microsoft_client(
        &outlook.backend,
        &format!(" {} ", MS_CLIENT_ID.to_uppercase()),
        " Organizations ",
    )
    .unwrap();
    assert_eq!(saved.client_id.as_deref(), Some(MS_CLIENT_ID));
    assert_eq!(saved.tenant.as_deref(), Some("organizations"));
    assert!(saved.ready);
    // Nothing went to the Keychain, and nothing was sent anywhere.
    assert!(outlook.backend.secrets.all().is_empty());
    assert!(outlook.graph.requests().is_empty() && outlook.graph.entra().requests().is_empty());
    let forgotten =
        service::forget_microsoft_client(Some(&outlook.planner), &outlook.backend).unwrap();
    assert!(!forgotten.ready && forgotten.client_id.is_none());
}

#[test]
fn an_outlook_account_is_connected_in_the_browser_and_nothing_of_the_sign_in_reaches_the_webview() {
    let outlook = Outlook::new();
    service::save_microsoft_client(&outlook.backend, MS_CLIENT_ID, "common").unwrap();
    let browser = outlook.browser(None);
    let account = outlook.sign_in_as(&browser).unwrap();
    assert_eq!(
        (
            account.kind.as_str(),
            account.name.as_str(),
            account.user.as_str()
        ),
        ("microsoft", "Outlook", ME_MAIL)
    );
    assert!(account.calendars.iter().all(|calendar| !calendar.enabled));
    assert!(!outlook.shared.signing_in());
    service::set_calendar(&outlook.planner, &account.calendars[0].id, Some(true), None).unwrap();
    let ends = outlook.sync(&account.id);
    assert!(
        ends.iter()
            .all(|end| *outcome(end) == SyncOutcome::Completed)
    );
    assert_eq!(outlook.planner.events(false, false).unwrap().len(), 1);

    // The webview is given nothing of the sign-in.
    let opened = browser.opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1);
    let asked = FakeEntra::parameters(&opened[0]);
    let sent = serde_json::to_string(&account).unwrap()
        + &serde_json::to_string(&outlook.overview()).unwrap()
        + &serde_json::to_string(&service::log(&outlook.planner, None, 200).unwrap()).unwrap()
        + &serde_json::to_string(&service::event_infos(&outlook.planner).unwrap()).unwrap();
    let mut secrets = outlook.graph.entra().secrets();
    assert!(secrets.len() >= 3, "{secrets:?}");
    // Nor the account's stored settings or the service's ids.
    let stored = outlook
        .planner
        .sync_accounts()
        .unwrap()
        .into_iter()
        .find(|stored| stored.id == account.id)
        .unwrap();
    let config = microsoft::MicrosoftConfig::of(&stored).unwrap();
    assert_eq!(config.user_id, ME_ID);
    secrets.extend([
        config.user_id.clone(),
        outlook.work.clone(),
        asked["state"].clone(),
        asked["code_challenge"].clone(),
        asked["redirect_uri"].clone(),
        opened[0].clone(),
    ]);
    for secret in &secrets {
        assert!(
            !sent.contains(secret.as_str()),
            "the webview was given {secret}"
        );
    }
    assert!(!sent.contains("/authorize"));

    // The registration can't be forgotten while the account signs in with it.
    assert!(
        message(service::forget_microsoft_client(
            Some(&outlook.planner),
            &outlook.backend
        ))
        .contains("signs in with this app registration")
    );

    // Signing in again keeps it; another person is refused.
    let again = service::reauthorize(
        &outlook.planner,
        &outlook.backend,
        &outlook.shared,
        &outlook.browser(None),
        &account.id,
    )
    .unwrap();
    assert_eq!(again.id, account.id);
    outlook
        .graph
        .set_me("fake-user-0000-0002", "someone@fabrikam.test");
    assert_eq!(
        message(service::reauthorize(
            &outlook.planner,
            &outlook.backend,
            &outlook.shared,
            &outlook.browser(None),
            &account.id,
        )),
        microsoft::DIFFERENT_ACCOUNT
    );

    // Removing it says that Microsoft keeps the access until the owner removes it.
    let removed = service::remove_account(
        &outlook.planner,
        &outlook.backend,
        &outlook.shared,
        &account.id,
        false,
    )
    .unwrap();
    assert_eq!(removed.notice.as_deref(), Some(microsoft::REMOVED));
    assert!(outlook.backend.secrets.all().is_empty());
    assert!(outlook.overview().accounts.is_empty());
}

#[test]
fn an_outlook_sign_in_refused_by_microsoft_says_why_and_leaves_nothing_behind() {
    let outlook = Outlook::new();
    service::save_microsoft_client(&outlook.backend, MS_CLIENT_ID, "organizations").unwrap();
    assert_eq!(
        message(outlook.sign_in_as(&outlook.browser(Some(65001)))),
        "Your organisation's administrator has to approve this app before you can sign in (AADSTS65001). Ask them to grant admin consent for your app registration."
    );
    assert!(!outlook.shared.signing_in());
    assert!(outlook.planner.sync_accounts().unwrap().is_empty());
    assert!(outlook.backend.secrets.all().is_empty());
    // A failing `/me` too.
    outlook.graph.fail_next(
        Some("GET"),
        Some("/v1.0/me?"),
        GraphFault::Status(500, None),
    );
    assert!(outlook.sign_in_as(&outlook.browser(None)).is_err());
    assert!(outlook.planner.sync_accounts().unwrap().is_empty());
    assert!(outlook.backend.secrets.all().is_empty());
}

#[test]
fn an_account_of_a_kind_this_mosaic_does_not_know_cant_be_signed_in_again_and_goes_without_a_notice()
 {
    // A vault whose accounts were connected by a Mosaic with a provider this one doesn't have
    // (one with Outlook, opened after it was taken out again, say).
    let outlook = Outlook::new();
    let account = outlook
        .planner
        .sync_add_account(NewSyncAccount {
            provider: "exchange-later".into(),
            name: "Elsewhere".into(),
            config: serde_json::json!({ "address": "someone@example.test" }),
        })
        .unwrap();
    let ends = outlook.sync(&account.id);
    assert_eq!(ends.len(), 1);
    assert_eq!(
        ends[0].report.as_ref().unwrap_err(),
        "this version of Mosaic can't sync that kind of calendar account"
    );
    assert!(outlook.graph.requests().is_empty());
    assert_eq!(
        message(service::reauthorize(
            &outlook.planner,
            &outlook.backend,
            &outlook.shared,
            &outlook.browser(None),
            &account.id,
        )),
        service::NOT_IN_THE_BROWSER
    );
    // What the Keychain holds for it goes with it.
    let secret = mosaic_core::calendar_sync::secret_id(&account.id);
    outlook
        .backend
        .secrets
        .set(&secret, "a stored secret")
        .unwrap();
    let removed = service::remove_account(
        &outlook.planner,
        &outlook.backend,
        &outlook.shared,
        &account.id,
        false,
    )
    .unwrap();
    assert_eq!(removed.notice, None);
    assert!(outlook.planner.sync_accounts().unwrap().is_empty());
    assert_eq!(outlook.backend.secrets.find(&secret).unwrap(), None);
    assert!(outlook.backend.secrets.all().is_empty());
}

#[test]
fn one_sign_in_waits_at_a_time_whether_it_is_for_google_or_microsoft() {
    let outlook = Outlook::new();
    service::save_microsoft_client(&outlook.backend, MS_CLIENT_ID, "common").unwrap();
    service::save_google_client(&outlook.backend, Some(&client_file()), None, None).unwrap();
    let keychain = outlook.backend.secrets.all();
    let google = || google::ConnectRequest {
        name: "Google".into(),
        address: USER.into(),
        default_timezone: "Europe/Zurich".into(),
    };
    let nothing_left = || {
        assert!(!outlook.shared.signing_in());
        assert!(outlook.planner.sync_accounts().unwrap().is_empty());
    };
    // A Google sign-in waits: one for Microsoft is refused, and opens nothing.
    let waiting = LeavesItOpen::default();
    std::thread::scope(|scope| {
        let first = scope.spawn(|| {
            service::sign_in_google(
                &outlook.planner,
                &outlook.backend,
                &outlook.shared,
                &waiting,
                google(),
            )
        });
        waiting.opened();
        let second = outlook.browser(None);
        assert_eq!(
            message(outlook.sign_in_as(&second)),
            service::SIGN_IN_WAITING
        );
        assert!(second.opened.lock().unwrap().is_empty());
        assert!(outlook.shared.signing_in(), "the Google one still waits");
        outlook.shared.cancel_sign_in();
        assert_eq!(message(first.join().unwrap()), "the sign-in was cancelled");
    });
    nothing_left();
    // A Microsoft sign-in waits: one for Google is refused, and Cancel ends the wait.
    let waiting = LeavesItOpen::default();
    std::thread::scope(|scope| {
        let started = std::time::Instant::now();
        let first = scope.spawn(|| outlook.sign_in_as_with(&waiting));
        waiting.opened();
        assert!(outlook.overview().signing_in);
        let second = LeavesItOpen::default();
        assert_eq!(
            message(service::sign_in_google(
                &outlook.planner,
                &outlook.backend,
                &outlook.shared,
                &second,
                google(),
            )),
            service::SIGN_IN_WAITING
        );
        assert!(second.0.lock().unwrap().is_empty());
        assert!(outlook.shared.signing_in(), "the Microsoft one still waits");
        outlook.shared.cancel_sign_in();
        assert_eq!(message(first.join().unwrap()), "the sign-in was cancelled");
        assert!(started.elapsed() < std::time::Duration::from_secs(30));
    });
    nothing_left();
    // Neither left anything in the Keychain.
    assert_eq!(outlook.backend.secrets.all(), keychain);
    // And after both, a Microsoft sign-in works.
    assert_eq!(
        outlook.sign_in_as(&outlook.browser(None)).unwrap().kind,
        "microsoft"
    );
}

#[test]
fn signing_in_again_uses_the_accounts_own_registration_when_the_settings_hold_another() {
    let outlook = Outlook::new();
    service::save_microsoft_client(&outlook.backend, MS_CLIENT_ID, "common").unwrap();
    let account = outlook.sign_in_as(&outlook.browser(None)).unwrap();
    let again = |outlook: &Outlook| {
        let browser = AnyRegistration {
            graph: outlook.graph.clone(),
            opened: Arc::default(),
        };
        let signed = service::reauthorize(
            &outlook.planner,
            &outlook.backend,
            &outlook.shared,
            &browser,
            &account.id,
        );
        let opened = browser.opened.lock().unwrap().clone();
        assert_eq!(opened.len(), 1);
        let url = reqwest::Url::parse(&opened[0]).unwrap();
        let client = FakeEntra::parameters(&opened[0])["client_id"].clone();
        (signed, client, url.path().to_string())
    };
    // Another registration, for a work tenant, saved since: the account keeps its own.
    service::save_microsoft_client(
        &outlook.backend,
        "00000000-0000-4000-8000-0000000b0b0b",
        "organizations",
    )
    .unwrap();
    let (signed, client, path) = again(&outlook);
    assert_eq!(signed.unwrap().id, account.id);
    assert_eq!(client, MS_CLIENT_ID);
    assert_eq!(path, "/common/oauth2/v2.0/authorize");
    // Its own registration saved with another tenant: that tenant is used.
    service::save_microsoft_client(&outlook.backend, MS_CLIENT_ID, "consumers").unwrap();
    let (signed, client, path) = again(&outlook);
    assert_eq!(signed.unwrap().id, account.id);
    assert_eq!(client, MS_CLIENT_ID);
    assert_eq!(path, "/consumers/oauth2/v2.0/authorize");
}
