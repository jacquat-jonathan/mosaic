//! Calendar sync against the in-process CalDAV server: the real engine, the real CalDAV client
//! and real HTTP, with only the server faked.
//!
//! A [`Bench`] connects a password account, or, inside [`as_google`], a Google account: the
//! same server made to look like Google's, signed in to through the fake sign-in service. The
//! scenario and safety suites run both ways (`google.rs`).

mod caldav;
mod codec;
mod compatibility;
mod fixtures;
mod google;
mod microsoft;
mod microsoft_codec;
mod oauth;
mod property;
mod safety;
mod scenarios;
mod seams;
mod storage;

use super::caldav::{self as dav, CalDavProvider, ConnectRequest};
use super::engine::{Clock, SyncEngine, SyncMode, SyncReport, SyncStep};
use super::google::{Google, Service};
use super::oauth::{OAuthBearer, OAuthClient, Secret, TokenCache};
use super::testing::{
    CLIENT_ID, CLIENT_SECRET, FakeCalDav, GOOGLE_CALDAV_HOST, GOOGLE_TOKEN_HOST, HOST,
    MemorySecrets, Recorded, browse,
};
use super::{
    ChangeSet, DecodeContext, EncodeRequest, ProviderError, RemoteCalendar, RemoteItem,
    RemoteSeries, SyncProvider,
};
use crate::planner::{
    CreateEvent, PlannerEvent, PlannerService, SyncAccount, SyncAction, SyncCalendar, UpdateEvent,
};
use chrono::{DateTime, Duration, TimeZone, Utc};
use std::future::Future;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// The password of the test account. No log, error, report or database may ever contain it.
pub(super) const PASSWORD: &str = "Zx9-app-specific-pw-Q7!";
pub(super) const USER: &str = "user@example.test";

pub(super) fn block_on<T>(future: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap()
        .block_on(future)
}

thread_local! {
    /// Whether the benches of this test connect Google accounts.
    static GOOGLE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs a test with every [`Bench`] it makes connected as a Google account: OAuth bearer
/// tokens instead of the password, Google's addresses, Google's dialect, exact origins.
pub(super) fn as_google<T>(test: impl FnOnce() -> T) -> T {
    /// Puts the setting back however the test ends, so that one that panics leaves nothing
    /// behind for whatever runs on its thread next.
    struct Reset(bool);
    impl Drop for Reset {
        fn drop(&mut self) {
            GOOGLE.set(self.0);
        }
    }
    let _reset = Reset(GOOGLE.replace(true));
    test()
}

pub(super) fn is_google() -> bool {
    GOOGLE.get()
}

/// The provider of a bench's account, whichever kind it is.
#[derive(Debug)]
pub(super) enum TestProvider<'a> {
    Password(CalDavProvider),
    Google(CalDavProvider<OAuthBearer<'a, MemorySecrets>>),
}

impl TestProvider<'_> {
    pub(super) fn with_download_budget(self, bytes: usize) -> Self {
        match self {
            Self::Password(provider) => Self::Password(provider.with_download_budget(bytes)),
            Self::Google(provider) => Self::Google(provider.with_download_budget(bytes)),
        }
    }
}

macro_rules! either {
    ($self:ident, $provider:ident => $call:expr) => {
        match $self {
            TestProvider::Password($provider) => $call,
            TestProvider::Google($provider) => $call,
        }
    };
}

impl SyncProvider for TestProvider<'_> {
    async fn calendars(&self) -> Result<Vec<RemoteCalendar>, ProviderError> {
        either!(self, provider => provider.calendars().await)
    }

    async fn changes(
        &self,
        calendar: &str,
        cursor: Option<&str>,
        known: &[(String, String)],
    ) -> Result<ChangeSet, ProviderError> {
        either!(self, provider => provider.changes(calendar, cursor, known).await)
    }

    async fn fetch(
        &self,
        calendar: &str,
        remote_id: &str,
    ) -> Result<Option<RemoteItem>, ProviderError> {
        either!(self, provider => provider.fetch(calendar, remote_id).await)
    }

    async fn create(
        &self,
        calendar: &str,
        uid: &str,
        payload: &str,
    ) -> Result<String, ProviderError> {
        either!(self, provider => provider.create(calendar, uid, payload).await)
    }

    async fn update(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
        payload: &str,
    ) -> Result<(), ProviderError> {
        either!(self, provider => provider.update(calendar, remote_id, version, payload).await)
    }

    async fn delete(
        &self,
        calendar: &str,
        remote_id: &str,
        version: &str,
    ) -> Result<(), ProviderError> {
        either!(self, provider => provider.delete(calendar, remote_id, version).await)
    }

    fn decode(&self, payload: &str, context: &DecodeContext) -> Vec<RemoteSeries> {
        either!(self, provider => provider.decode(payload, context))
    }

    fn encode(&self, request: &EncodeRequest<'_>) -> Result<String, ProviderError> {
        either!(self, provider => provider.encode(request))
    }

    fn calendar_addresses(&self, calendar: &str) -> Vec<String> {
        either!(self, provider => provider.calendar_addresses(calendar))
    }
}

/// The Google accounts of a test: `server` as Google's service, with its sign-in service.
pub(super) fn google_of<'a>(
    server: &FakeCalDav,
    secrets: &'a MemorySecrets,
    tokens: &Arc<TokenCache>,
) -> Google<'a, MemorySecrets> {
    let oauth = server.google();
    Google::with(
        Service::at(
            &server.url(GOOGLE_CALDAV_HOST),
            &format!("{}/authorize", oauth.url(GOOGLE_TOKEN_HOST)),
            &oauth.url(GOOGLE_TOKEN_HOST),
        ),
        server.network(),
        secrets,
        tokens.clone(),
    )
}

/// The OAuth client the fake sign-in service knows.
pub(super) fn test_client() -> OAuthClient {
    OAuthClient {
        id: CLIENT_ID.into(),
        secret: Some(Secret::new(CLIENT_SECRET)),
    }
}

/// Connects a Google account as a person would: starts the sign-in, agrees in the "browser",
/// which comes back to the loopback listener, and lets Mosaic finish.
pub(super) fn connect_google(
    server: &FakeCalDav,
    planner: &PlannerService,
    secrets: &MemorySecrets,
    tokens: &Arc<TokenCache>,
) -> crate::Result<(SyncAccount, Vec<SyncCalendar>)> {
    let oauth = server.google();
    let google = google_of(server, secrets, tokens);
    google.save_client(&test_client())?;
    let sign_in = google.begin_sign_in(CLIENT_ID)?;
    let back = oauth.consent(sign_in.url());
    assert_eq!(browse(&back, None).map(|(status, _)| status), Some(200));
    block_on(google.connect(
        planner,
        sign_in,
        super::google::ConnectRequest {
            name: "Test account".into(),
            address: USER.into(),
            default_timezone: "Europe/Zurich".into(),
        },
    ))
}

/// A clock tests move by hand.
pub(super) struct TestClock(Mutex<DateTime<Utc>>);

impl TestClock {
    pub(super) fn new() -> Self {
        Self(Mutex::new(
            Utc.with_ymd_and_hms(2026, 3, 1, 9, 0, 0).unwrap(),
        ))
    }

    pub(super) fn advance(&self, by: Duration) {
        *self.0.lock().unwrap() += by;
    }
}

impl Clock for &TestClock {
    fn now(&self) -> DateTime<Utc> {
        let mut now = self.0.lock().unwrap();
        // Every reading is a little later, as on a real clock.
        *now += Duration::milliseconds(1);
        *now
    }
}

/// One Mosaic vault's planner connected to one account on a fake CalDAV server that has a
/// calendar `work` ("Work"), switched on for syncing.
pub(super) struct Bench {
    pub server: Arc<FakeCalDav>,
    pub planner: PlannerService,
    pub secrets: MemorySecrets,
    pub account: SyncAccount,
    pub clock: TestClock,
    /// Keeps a file-backed vault alive.
    pub vault: Option<tempfile::TempDir>,
    /// The access tokens of this Mosaic "process" (a Google account's).
    pub tokens: Arc<TokenCache>,
}

impl Bench {
    pub(super) fn new() -> Self {
        Self::build(Arc::new(FakeCalDav::start(USER, PASSWORD)), None, true)
    }

    /// With the planner in a real vault folder, for tests that open the database themselves.
    pub(super) fn on_disk() -> Self {
        Self::build(
            Arc::new(FakeCalDav::start(USER, PASSWORD)),
            Some(tempfile::tempdir().unwrap()),
            true,
        )
    }

    /// Like [`Bench::new`], with `prepare` run on the server before the account is connected.
    pub(super) fn with(prepare: impl FnOnce(&FakeCalDav)) -> Self {
        let server = FakeCalDav::start(USER, PASSWORD);
        server.add_calendar("work", "Work");
        prepare(&server);
        Self::build(Arc::new(server), None, false)
    }

    /// Connects a new Mosaic to `server` (which other benches may share) and switches its
    /// `work` calendar on.
    pub(super) fn build(
        server: Arc<FakeCalDav>,
        vault: Option<tempfile::TempDir>,
        add_calendar: bool,
    ) -> Self {
        if add_calendar {
            server.add_calendar("work", "Work");
        }
        let planner = PlannerService::new(vault.as_ref().map(|dir| dir.path().to_path_buf()));
        let secrets = MemorySecrets::default();
        // A Google account keeps the access token of its sign-in, as the app does.
        let tokens = TokenCache::new();
        let (account, _) = if is_google() {
            connect_google(&server, &planner, &secrets, &tokens)
        } else {
            connect(&server, &planner, &secrets, &server.url(HOST))
        }
        .unwrap();
        let mut bench = Self::around(server, planner, secrets, account);
        bench.tokens = tokens;
        bench.vault = vault;
        bench.enable("work");
        bench
    }

    /// A bench around an account that is connected already.
    pub(super) fn around(
        server: Arc<FakeCalDav>,
        planner: PlannerService,
        secrets: MemorySecrets,
        account: SyncAccount,
    ) -> Self {
        Self {
            server,
            planner,
            secrets,
            account,
            clock: TestClock::new(),
            vault: None,
            tokens: TokenCache::new(),
        }
    }

    pub(super) fn google(&self) -> Google<'_, MemorySecrets> {
        google_of(&self.server, &self.secrets, &self.tokens)
    }

    pub(super) fn calendar(&self, slug: &str) -> SyncCalendar {
        self.planner
            .sync_calendars(Some(&self.account.id))
            .unwrap()
            .into_iter()
            .find(|calendar| {
                calendar.remote_id.ends_with(&format!("/{slug}/"))
                    || calendar.remote_id.ends_with(&format!("/{slug}/events/"))
            })
            .unwrap_or_else(|| panic!("no calendar {slug}"))
    }

    pub(super) fn enable(&self, slug: &str) -> SyncCalendar {
        let id = self.calendar(slug).id;
        self.planner
            .sync_set_calendar(&id, Some(true), None)
            .unwrap()
    }

    pub(super) fn provider(&self) -> TestProvider<'_> {
        let account = self
            .planner
            .store()
            .unwrap()
            .sync_account(&self.account.id)
            .unwrap();
        if account.provider == super::google::PROVIDER {
            TestProvider::Google(self.google().provider(&account).unwrap())
        } else {
            TestProvider::Password(
                dav::provider(&account, &self.secrets, self.server.network()).unwrap(),
            )
        }
    }

    pub(super) fn run(&self, mode: SyncMode) -> SyncReport {
        let provider = self.provider();
        let engine = SyncEngine::new(&self.planner, &provider).with_clock(&self.clock);
        block_on(engine.sync_account(&self.account.id, mode)).unwrap()
    }

    fn run_with<P: SyncProvider>(
        &self,
        provider: &P,
        secret_read: bool,
        mode: SyncMode,
        asked: super::AskedBy,
    ) -> SyncReport {
        let engine = SyncEngine::new(&self.planner, provider).with_clock(&self.clock);
        let engine = if secret_read {
            engine.with_secret_read()
        } else {
            engine
        };
        block_on(engine.sync_account_for(&self.account.id, mode, asked)).unwrap()
    }

    /// A pass started the way the app starts one: with the provider the account's `open` makes
    /// from what the Keychain holds now, or what stands in for it when that is not to be had.
    pub(super) fn pass_as_the_app(&self, mode: SyncMode, asked: super::AskedBy) -> SyncReport {
        let account = self
            .planner
            .store()
            .unwrap()
            .sync_account(&self.account.id)
            .unwrap();
        if account.provider == super::google::PROVIDER {
            match self.google().open(&account).unwrap() {
                Ok(provider) => self.run_with(&provider, true, mode, asked),
                Err(without) => self.run_with(&without, false, mode, asked),
            }
        } else {
            match dav::open(&account, &self.secrets, self.server.network()).unwrap() {
                Ok(provider) => self.run_with(&provider, true, mode, asked),
                Err(without) => self.run_with(&without, false, mode, asked),
            }
        }
    }

    /// The pass a person asks for with "Sync now".
    pub(super) fn sync_now(&self) -> SyncReport {
        let provider = self.provider();
        let engine = SyncEngine::new(&self.planner, &provider).with_clock(&self.clock);
        let asked = super::AskedBy::Person;
        block_on(engine.sync_account_for(&self.account.id, SyncMode::Apply, asked)).unwrap()
    }

    /// One pass that must end normally.
    pub(super) fn sync(&self) -> SyncReport {
        let report = self.run(SyncMode::Apply);
        assert_eq!(
            report.outcome,
            super::SyncOutcome::Completed,
            "the pass didn't complete: {report:?}"
        );
        for calendar in &report.calendars {
            assert_eq!(calendar.error, None, "{report:?}");
        }
        report
    }

    pub(super) fn plan(&self) -> SyncReport {
        self.run(SyncMode::Plan)
    }

    /// One pass that stops, as a crash would, at its `stop_at`-th step boundary. `Ok` when the
    /// pass had fewer boundaries than that and finished.
    pub(super) fn sync_interrupted(&self, stop_at: usize) -> crate::Result<SyncReport> {
        let provider = self.provider();
        let seen = AtomicUsize::new(0);
        let interrupt = |_: SyncStep| seen.fetch_add(1, Ordering::SeqCst) == stop_at;
        let engine = SyncEngine::new(&self.planner, &provider)
            .with_clock(&self.clock)
            .with_interrupt(&interrupt);
        block_on(engine.sync_account(&self.account.id, SyncMode::Apply))
    }

    /// Every occurrence between two dates: title, start, end, all-day; sorted.
    pub(super) fn occurrences(&self, from: &str, to: &str) -> Vec<(String, String, String, bool)> {
        let mut seen: Vec<_> = self
            .planner
            .calendar_range(from, to)
            .unwrap()
            .events
            .into_iter()
            .map(|occurrence| {
                (
                    occurrence.title,
                    occurrence.start_value,
                    occurrence.end_value,
                    occurrence.all_day,
                )
            })
            .collect();
        seen.sort_by(|a, b| a.1.cmp(&b.1).then(a.0.cmp(&b.0)));
        seen
    }

    /// The occurrence key of the occurrence of `series_id` that starts at `start`.
    pub(super) fn occurrence_key(&self, series_id: &str, start: &str) -> String {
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

    /// The events shown in the calendar (not in Trash), without edited occurrences, by title.
    pub(super) fn events(&self) -> Vec<PlannerEvent> {
        let mut events: Vec<_> = self
            .planner
            .events(true, false)
            .unwrap()
            .into_iter()
            .filter(|event| event.series_id.is_none())
            .collect();
        events.sort_by(|a, b| a.title.cmp(&b.title).then(a.id.cmp(&b.id)));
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

    pub(super) fn by_id(&self, id: &str) -> PlannerEvent {
        self.planner
            .events(true, true)
            .unwrap()
            .into_iter()
            .find(|event| event.id == id)
            .unwrap_or_else(|| panic!("no event {id}"))
    }

    /// Edits an event in Mosaic as the app does.
    pub(super) fn edit(&self, id: &str, change: impl FnOnce(&mut UpdateEvent)) -> PlannerEvent {
        let event = self.by_id(id);
        let mut update = update_of(&event);
        change(&mut update);
        self.planner.update_event(id, update).unwrap()
    }

    pub(super) fn retitle(&self, id: &str, title: &str) -> PlannerEvent {
        self.edit(id, |update| update.title = title.to_string())
    }

    /// Deletes an event in Mosaic as the app does: archive, then Trash.
    pub(super) fn trash(&self, id: &str) -> PlannerEvent {
        let mut event = self.by_id(id);
        if event.archived_at.is_none() {
            event = self.planner.archive_event(id, event.revision).unwrap();
        }
        self.planner.trash_event(id, event.revision).unwrap()
    }

    /// Creates an event in the synced calendar `slug`.
    pub(super) fn create_in(&self, slug: &str, input: CreateEvent) -> PlannerEvent {
        self.planner
            .sync_create_event_in_calendar(input, &self.calendar(slug).id)
            .unwrap()
    }

    /// The SUMMARY values of a calendar's events on the server, sorted.
    pub(super) fn remote_titles(&self, slug: &str) -> Vec<String> {
        let mut titles: Vec<String> = self
            .server
            .data(|data| data.events(slug))
            .into_iter()
            .flat_map(|(_, body)| fixtures::values(&body, "SUMMARY"))
            .collect();
        titles.sort();
        titles
    }

    /// The requests that change something on the server, since the last call to
    /// [`FakeCalDav::take_requests`].
    pub(super) fn writes(&self) -> Vec<Recorded> {
        self.server
            .requests()
            .into_iter()
            .filter(|request| matches!(request.method.as_str(), "PUT" | "DELETE"))
            .collect()
    }
}

pub(super) fn connect(
    server: &FakeCalDav,
    planner: &PlannerService,
    secrets: &MemorySecrets,
    address: &str,
) -> crate::Result<(SyncAccount, Vec<SyncCalendar>)> {
    if is_google() {
        return connect_google(server, planner, secrets, &TokenCache::new());
    }
    block_on(dav::connect(
        planner,
        secrets,
        server.network(),
        ConnectRequest {
            name: "Test account".into(),
            server: address.into(),
            username: USER.into(),
            password: PASSWORD.into(),
            default_timezone: "Europe/Zurich".into(),
        },
    ))
}

pub(super) fn update_of(event: &PlannerEvent) -> UpdateEvent {
    UpdateEvent {
        expected_revision: event.revision,
        title: event.title.clone(),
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

pub(super) fn timed(title: &str, start: &str, end: &str, timezone: &str) -> CreateEvent {
    CreateEvent {
        title: title.into(),
        description: String::new(),
        location: String::new(),
        meeting_url: None,
        participants: Vec::new(),
        epic_id: None,
        color: None,
        all_day: false,
        start_value: start.into(),
        end_value: end.into(),
        timezone: timezone.into(),
        recurrence_rule: None,
    }
}

/// What a report says happened, as `(action, title)` pairs in order.
pub(super) fn actions(report: &SyncReport) -> Vec<(SyncAction, String)> {
    report
        .calendars
        .iter()
        .flat_map(|calendar| &calendar.changes)
        .map(|change| (change.action, change.title.clone()))
        .collect()
}

/// Every write a test saw must have been conditional: this is what keeps a stale Mosaic from
/// overwriting or deleting something it hasn't seen.
pub(super) fn assert_writes_conditional(requests: &[Recorded]) {
    for request in requests {
        match request.method.as_str() {
            "PUT" => assert!(
                request.header("if-match").is_some()
                    || request.header("if-none-match") == Some("*"),
                "unconditional PUT to {}",
                request.path
            ),
            "DELETE" => assert!(
                request.header("if-match").is_some(),
                "unconditional DELETE of {}",
                request.path
            ),
            _ => {}
        }
    }
}
