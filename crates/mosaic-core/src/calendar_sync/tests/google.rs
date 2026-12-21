//! The Google account type: the CalDAV provider with an OAuth bearer, Google's dialect and
//! exact origins, against the fake server made to look like Google's.
//!
//! The scenario and safety suites run again here with a Google account in place of the
//! password account ([`again_with_a_google_account`]), so every rule they hold is held for both.

use super::fixtures::on_day;
use super::{Bench, USER, as_google, block_on, connect_google, google_of, test_client, timed};
use crate::calendar_subscriptions::SecretStore;
use crate::calendar_sync::google::{
    CLIENT_MISSING, ConnectRequest, DIFFERENT_ACCOUNT, GoogleConfig, PrincipalSource,
    SIGN_IN_MISSING, client_secret_id,
};
use crate::calendar_sync::oauth::{PendingSignIn, TokenCache};
use crate::calendar_sync::testing::{
    CLIENT_ID, CLIENT_SECRET, FakeCalDav, Fault, GOOGLE_CALDAV_HOST, GOOGLE_TOKEN_HOST,
    MemorySecrets, OTHER_SITE_HOST, Recorded, browse,
};
use crate::calendar_sync::{
    AskedBy, NoSecret, ProviderError, ReadOnlyReason, SetupProblem, SyncEngine, SyncMode,
    SyncOutcome, secret_id,
};
use crate::planner::{
    EventSyncInfo, PlannerService, SyncAccount, SyncAccountStatus, SyncCalendar, SyncLinkState,
};
use crate::planner::{LogEntry, PlannerEvent};
use chrono::Duration;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// Runs tests of another file again with a Google account. `NAMES` lists them, for the check
/// that none was left out.
macro_rules! again_with_a_google_account {
    ($module:ident: $($name:ident,)*) => {
        mod $module {
            pub(super) const NAMES: &[&str] = &[$(stringify!($name),)*];
            $(
                #[test]
                fn $name() {
                    super::super::as_google(super::super::$module::$name);
                }
            )*
        }
    };
}

again_with_a_google_account!(scenarios:
    connecting_imports_nothing_until_a_calendar_is_switched_on_and_a_dry_run_changes_nothing,
    remote_changes_and_deletions_arrive_with_the_next_pass,
    an_event_made_in_a_synced_calendar_is_created_on_the_server_then_updated_then_deleted,
    archiving_an_event_hides_it_in_mosaic_only,
    events_that_were_in_mosaic_before_connecting_are_never_uploaded_unless_moved,
    an_edit_made_with_a_move_into_a_calendar_is_saved_with_the_move_or_not_at_all,
    a_repeating_event_with_skipped_and_edited_occurrences_goes_both_ways,
    this_and_following_becomes_an_update_of_the_series_and_a_new_item,
    this_and_following_takes_the_later_skipped_and_edited_occurrences_to_the_new_item,
    all_day_zoned_and_clock_change_events_survive_the_trip_to_another_mosaic,
    the_same_identity_in_two_calendars_is_two_events,
    two_events_in_one_item_are_both_shown_read_only_and_the_item_is_never_rewritten,
    an_event_imported_from_a_file_before_is_flagged_when_the_account_brings_it_too,
    the_first_pass_of_a_calendar_only_brings_its_events_in,
    a_first_pass_that_failed_is_still_a_first_pass_the_next_time,
    a_calendar_can_be_looked_at_before_it_is_switched_on,
    an_event_with_an_epic_a_colour_and_participants_leaves_the_queue_after_one_pass,
    all_day_and_zoned_events_leave_the_queue_after_one_pass_when_created_and_updated,
);

again_with_a_google_account!(safety:
    changed_on_both_sides_the_servers_version_wins_and_mosaics_is_kept_to_restore,
    a_conflict_can_be_dismissed_and_the_servers_version_stays,
    changed_here_and_deleted_there_the_event_is_kept_and_created_again,
    deleted_here_and_changed_there_the_event_comes_back,
    deleted_on_both_sides_is_simply_gone,
    a_change_that_lands_on_the_server_during_the_pass_is_not_overwritten,
    an_event_changed_on_the_server_just_before_its_deletion_is_not_deleted,
    an_event_deleted_on_the_server_just_before_its_update_is_created_again,
    a_server_side_change_mosaic_does_not_show_never_costs_an_edit_or_the_change,
    what_the_server_stores_differently_from_what_was_sent_is_shown_and_the_sent_version_kept,
    invitations_and_meetings_with_guests_cannot_be_changed_and_say_why,
    a_read_only_event_changed_by_an_older_mosaic_is_put_back_and_the_change_kept,
    a_calendar_can_be_read_only_by_the_servers_word_or_by_the_persons_choice,
    the_deletion_guard_has_documented_limits,
    many_deletions_from_the_server_wait_for_confirmation_and_nothing_is_deleted_meanwhile,
    a_confirmation_does_not_cover_more_deletions_than_were_shown,
    a_confirmation_covers_the_deletions_that_were_shown_and_no_others,
    a_confirmation_to_send_deletions_covers_the_events_that_were_shown_and_no_others,
    a_confirmation_is_for_the_report_the_person_saw_and_no_later_one,
    many_events_cancelled_on_the_server_wait_for_confirmation_like_deleted_ones,
    an_event_whose_item_can_no_longer_be_read_stays_and_is_read_only_until_it_reads_again,
    an_edit_waiting_when_the_item_becomes_unreadable_is_kept_aside_and_never_sent_over_it,
    a_few_deletions_from_the_server_just_happen,
    a_calendar_that_suddenly_reports_no_events_is_not_emptied,
    many_deletions_made_in_mosaic_wait_for_confirmation_before_any_is_sent,
    a_pass_stopped_between_any_two_steps_is_finished_by_running_it_again,
    a_pass_cut_off_by_the_network_at_any_request_is_finished_by_running_it_again,
    the_sync_log_names_every_write_and_decision_without_addresses_or_secrets,
    the_sync_log_keeps_the_newest_entries_and_drops_the_oldest,
    an_event_put_in_the_trash_while_its_change_is_being_sent_stays_there,
    what_is_changed_in_mosaic_while_a_pass_runs_is_sent_by_the_next_and_is_no_conflict,
    a_provider_whose_parts_never_end_is_stopped_and_nothing_is_concluded,
    a_pass_that_fails_for_a_calendar_leaves_when_it_last_worked_alone,
);

again_with_a_google_account!(property:
    the_interleavings_that_matter_most_converge,
);

/// The names of the `#[test]` functions of a test file, wherever on a line the attribute is
/// and whatever stands between it and the function (other attributes, a visibility).
fn tests_of(source: &str) -> Vec<String> {
    let mut names = Vec::new();
    let mut rest = source;
    while let Some(at) = rest.find("#[test]") {
        rest = &rest[at + "#[test]".len()..];
        let mut declaration = rest.trim_start();
        while declaration.starts_with("#[") {
            let end = declaration.find(']').unwrap_or(declaration.len() - 1);
            declaration = declaration[end + 1..].trim_start();
        }
        let line = declaration.lines().next().unwrap_or_default();
        let name = line
            .trim_start_matches("pub(super) ")
            .trim_start_matches("pub(crate) ")
            .trim_start_matches("pub ")
            .trim_start_matches("async ")
            .strip_prefix("fn ")
            .and_then(|rest| rest.split(['(', '<']).next())
            .unwrap_or_else(|| panic!("a test that isn't a plain function: {line}"));
        names.push(name.trim().to_string());
    }
    names
}

/// What makes tests without a `#[test]` of their own in the file, which [`tests_of`] would
/// not see.
const TEST_MAKERS: [&str; 6] = [
    "proptest!",
    "macro_rules!",
    "again_with_a_google_account!",
    "#[test_case",
    "#[rstest",
    "#[tokio::test",
];

#[test]
fn the_list_of_tests_finds_them_however_they_are_written() {
    let source = "
        #[test]
        fn plain() {}
        #[test] fn on_one_line() {}
            #[test]
            #[should_panic(expected = \"x\")]
            pub(super) fn with_more(
                argument: u8,
            ) {}
        mod inner { #[test] pub(crate) fn nested() {} }
        proptest! {
            #[test]
            fn generated(ops in any::<u8>()) {}
        }
    ";
    assert_eq!(
        tests_of(source),
        ["plain", "on_one_line", "with_more", "nested", "generated"]
    );
    assert!(TEST_MAKERS.iter().any(|maker| source.contains(maker)));
}

#[test]
fn every_scenario_and_safety_test_runs_with_a_google_account_too() {
    for (file, source, again) in [
        (
            "scenarios.rs",
            include_str!("scenarios.rs"),
            scenarios::NAMES,
        ),
        ("safety.rs", include_str!("safety.rs"), safety::NAMES),
    ] {
        let tests = tests_of(source);
        assert!(tests.len() >= 14, "{file}: {tests:?}");
        for test in &tests {
            assert!(
                again.contains(&test.as_str()),
                "{file}: {test} doesn't run with a Google account; add it to the list in google.rs"
            );
        }
        assert_eq!(tests.len(), again.len(), "{file}");
        // Nothing in these files makes tests another way, which the list above would miss.
        for maker in TEST_MAKERS {
            assert!(
                !source.contains(maker),
                "{file} makes tests with {maker}: run them with a Google account too, by name"
            );
        }
    }
    // The property test's two: the fixed interleavings by name, the generated ones by
    // `interleavings` below, which is the one `proptest!` of the file.
    let property = include_str!("property.rs");
    assert_eq!(
        tests_of(property),
        [
            "any_interleaving_of_edits_on_both_sides_converges_without_losing_an_edit",
            property::NAMES[0],
        ]
    );
    assert_eq!(property.matches("proptest!").count(), 1);
    for maker in TEST_MAKERS.iter().filter(|maker| **maker != "proptest!") {
        assert!(!property.contains(maker), "property.rs: {maker}");
    }

    // Every other file of the suite, and why its tests are not run a second time. A new file
    // fails here until it is run with a Google account or given its reason.
    let elsewhere = [
        (
            "caldav.rs",
            "the dialect and the quirks of password CalDAV servers (iCloud, Fastmail, Nextcloud), \
             set on the fake server per test; Google's own are in google.rs",
        ),
        (
            "codec.rs",
            "reading and writing iCalendar, with no account in it",
        ),
        (
            "compatibility.rs",
            "older Mosaics and copies of a vault on the planner database: decided before any \
             request, the same for every provider",
        ),
        (
            "fixtures.rs",
            "payloads of real servers for the codec, with no account in it",
        ),
        ("google.rs", "this file"),
        (
            "microsoft.rs",
            "Outlook through Microsoft Graph against its own fake, a provider of its own; the \
             model of property.rs runs there with Graph's side",
        ),
        (
            "microsoft_codec.rs",
            "reading and writing Graph's JSON, with no account in it",
        ),
        ("mod.rs", "the bench; no tests"),
        (
            "oauth.rs",
            "the sign-in itself, against the fake sign-in service; no calendar in it",
        ),
        (
            "seams.rs",
            "what the engine does with a stub provider's answers that no shipped provider gives yet",
        ),
        (
            "storage.rs",
            "what the sync tables survive (rows deleted outright, missing triggers, old records), \
             done to the database behind the engine's back: nothing of it reaches a provider",
        ),
    ];
    let folder = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/calendar_sync/tests");
    let mut files: Vec<String> = std::fs::read_dir(&folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    files.sort();
    let mut known: Vec<&str> = elsewhere
        .iter()
        .map(|(file, _)| *file)
        .chain(["property.rs", "safety.rs", "scenarios.rs"])
        .collect();
    known.sort_unstable();
    assert_eq!(files, known);
    assert!(elsewhere.iter().all(|(_, reason)| reason.len() > 8));
}

#[test]
fn a_test_that_panics_with_a_google_account_leaves_the_next_one_a_password_account() {
    assert!(!super::is_google());
    let panicked = std::panic::catch_unwind(|| {
        as_google(|| {
            assert!(super::is_google());
            panic!("on purpose");
        })
    });
    assert!(panicked.is_err());
    assert!(!super::is_google());
    // And one inside another puts back what it found.
    as_google(|| {
        as_google(|| assert!(super::is_google()));
        assert!(super::is_google());
    });
    assert!(!super::is_google());
}

mod interleavings {
    use super::super::property::{check, op};
    use proptest::prelude::*;

    proptest! {
        #![proptest_config(ProptestConfig {
            cases: 24,
            failure_persistence: None,
            ..ProptestConfig::default()
        })]

        #[test]
        fn any_interleaving_converges_with_a_google_account_too(
            ops in proptest::collection::vec(op(), 1..24)
        ) {
            super::super::as_google(|| check(&ops))?;
        }
    }
}

fn events(count: u32) -> Bench {
    as_google(|| {
        Bench::with(|server| {
            for index in 0..count {
                server.put(
                    "work",
                    &format!("e{index:02}.ics"),
                    &on_day(
                        &format!("e{index:02}"),
                        &format!("Event {index:02}"),
                        1 + index % 27,
                    ),
                );
            }
        })
    })
}

fn account(bench: &Bench) -> SyncAccount {
    bench
        .planner
        .sync_accounts()
        .unwrap()
        .into_iter()
        .find(|account| account.id == bench.account.id)
        .unwrap()
}

fn named(bench: &Bench, name: &str) -> SyncCalendar {
    bench
        .planner
        .sync_calendars(Some(&bench.account.id))
        .unwrap()
        .into_iter()
        .find(|calendar| calendar.name == name)
        .unwrap_or_else(|| panic!("no calendar named {name}"))
}

fn cursor(bench: &Bench) -> Option<String> {
    // The calendar first: the store is locked while it is held.
    let calendar = bench.calendar("work").id;
    bench
        .planner
        .store()
        .unwrap()
        .sync_calendar_cursor(&calendar)
        .unwrap()
}

/// Everything a request said: where it went, its headers and its body.
fn text(request: &Recorded) -> String {
    format!(
        "{} {}?{} {} {:?} {}",
        request.method, request.path, request.query, request.host, request.headers, request.body
    )
}

/// A sign-in the person agreed to in the "browser", ready to be finished.
fn agreed(bench: &Bench) -> PendingSignIn {
    let sign_in = bench.google().begin_sign_in(CLIENT_ID).unwrap();
    let back = bench.server.google().consent(sign_in.url());
    assert_eq!(browse(&back, None).map(|(status, _)| status), Some(200));
    sign_in
}

fn refresh_token(bench: &Bench) -> String {
    bench.secrets.all()[&secret_id(&bench.account.id)].clone()
}

#[test]
fn connecting_a_google_account_stores_who_it_is_and_every_secret_in_the_keychain_only() {
    let bench = events(3);
    let oauth = bench.server.google();
    assert_eq!(bench.account.provider, "google");
    let config = GoogleConfig::of(&bench.account).unwrap();
    assert_eq!(config.address, USER);
    assert_eq!(config.principal, "/caldav/v2/user%40example.test/user");
    assert_eq!(config.principal_source, PrincipalSource::Reported);
    assert!(
        config.home.ends_with("/caldav/v2/user%40example.test/"),
        "{}",
        config.home
    );
    assert_eq!(config.client_id, CLIENT_ID);
    assert!(config.own_addresses.contains(&USER.to_string()));
    assert_eq!(config.default_timezone, "Europe/Zurich");

    // The Keychain holds the refresh token under the account and the client's secret under
    // the client; the planner holds neither.
    let live = oauth.live_refresh_tokens();
    assert_eq!(live.len(), 1);
    assert_eq!(
        bench.secrets.all(),
        [
            (secret_id(&bench.account.id), live[0].clone()),
            (client_secret_id(CLIENT_ID), CLIENT_SECRET.to_string()),
        ]
        .into()
    );
    let stored = format!("{:?}", bench.account);
    assert!(!stored.contains(&live[0]) && !stored.contains(CLIENT_SECRET));

    bench.sync();
    assert_eq!(bench.events().len(), 3);
    // The token from the sign-in served the first pass: nothing was asked of the token endpoint
    // since.
    assert_eq!(oauth.token_calls("authorization_code"), 1);
    assert_eq!(oauth.token_calls("refresh_token"), 0);

    // Every CalDAV request went to the one CalDAV origin with a bearer token and nothing else
    // of the sign-in; everything else went to the token endpoint.
    let requests = bench.server.requests();
    assert!(requests.len() > 5);
    for request in &requests {
        assert_eq!(
            request.host,
            format!("{GOOGLE_CALDAV_HOST}:{}", bench.server.port())
        );
        let bearer = request.header("authorization").unwrap_or_default();
        assert!(
            bearer
                .strip_prefix("Bearer ")
                .is_some_and(|token| oauth.accepts(token)),
            "{} {} without a token",
            request.method,
            request.path
        );
        let said = text(request);
        assert!(!said.contains(CLIENT_SECRET));
        assert!(!said.contains(&live[0]));
        assert!(!said.contains("code_verifier") && !said.contains("refresh_token"));
    }
    for request in oauth.requests() {
        assert_eq!(
            request.host,
            format!("{GOOGLE_TOKEN_HOST}:{}", oauth.port())
        );
    }

    // Another Mosaic "process" (its own token cache) starts from the Keychain.
    let other = TokenCache::new();
    let google = google_of(&bench.server, &bench.secrets, &other);
    let provider = google.provider(&account(&bench)).unwrap();
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    let report = block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).unwrap();
    assert_eq!(report.outcome, SyncOutcome::Completed);
    assert_eq!(oauth.token_calls("refresh_token"), 1);
}

#[test]
fn a_sign_in_needs_the_owners_client_and_an_address() {
    let server = FakeCalDav::start(USER, "unused");
    server.add_calendar("work", "Work");
    let secrets = MemorySecrets::default();
    let tokens = TokenCache::new();
    let google = google_of(&server, &secrets, &tokens);
    let missing = "enter the OAuth client id and secret in Settings first";
    assert_eq!(
        google.begin_sign_in(CLIENT_ID).unwrap_err().to_string(),
        missing
    );
    assert!(!google.has_client(CLIENT_ID));
    google.save_client(&test_client()).unwrap();
    assert!(google.has_client(CLIENT_ID));
    assert_eq!(google.begin_sign_in(" ").unwrap_err().to_string(), missing);
    // What was typed as the address has to be one.
    let planner = PlannerService::new(None);
    for address in ["", "not an address", "a@b.c/d", "a b@c.d"] {
        let sign_in = google.begin_sign_in(CLIENT_ID).unwrap();
        let error = block_on(google.connect(
            &planner,
            sign_in,
            ConnectRequest {
                name: "n".into(),
                address: address.into(),
                default_timezone: "UTC".into(),
            },
        ))
        .unwrap_err();
        assert_eq!(error.to_string(), "enter the account's Google address");
    }
    assert!(server.requests().is_empty());
    assert!(server.google().requests().is_empty());
    // A forgotten client stops new sign-ins.
    google.forget_client(CLIENT_ID);
    assert!(google.begin_sign_in(CLIENT_ID).is_err());
}

/// What the server saw after `method` was answered with a fault: nothing, if the pass stopped
/// there.
fn after_the_first(requests: &[Recorded], method: &str) -> Vec<String> {
    let at = requests
        .iter()
        .position(|request| request.method == method)
        .unwrap_or_else(|| panic!("no {method} was sent"));
    requests[at + 1..]
        .iter()
        .map(|request| format!("{} {}", request.method, request.path))
        .collect()
}

#[test]
fn a_rate_limited_google_pass_waits_and_lists_nothing_again() {
    let bench = events(12);
    bench.sync();
    let before = cursor(&bench);
    assert!(before.is_some());
    for fault in [
        Fault::google_json(403, "rateLimitExceeded"),
        Fault::google_json(403, "userRateLimitExceeded"),
        Fault::google_json(403, "quotaExceeded"),
        Fault::google_json(403, "dailyLimitExceeded"),
        Fault::google_json(403, "RATELIMITEXCEEDED"),
        Fault::google_xml(403, "rateLimitExceeded"),
        Fault::Body(
            403,
            "application/json".into(),
            r#"{"error":{"code":403,"status":"RESOURCE_EXHAUSTED","details":[{"reason":"RATE_LIMIT_EXCEEDED"}]}}"#.into(),
            Vec::new(),
        ),
        Fault::Status(429, Some("120".into())),
    ] {
        bench.server.take_requests();
        bench.server.fail_next(Some("REPORT"), fault.clone());
        let report = bench.run(SyncMode::Apply);
        let SyncOutcome::Failed { message, retry_at } = &report.outcome else {
            panic!("{fault:?}: {report:?}");
        };
        let said = match &fault {
            Fault::Status(_, Some(_)) => crate::calendar_sync::SERVER_ASKED_TO_WAIT,
            _ => "the calendar server is busy",
        };
        assert_eq!(message, said);
        assert!(retry_at.is_some());
        // The pass stopped at the refusal: no listing, no download, no second try.
        assert_eq!(
            after_the_first(&bench.server.take_requests(), "REPORT"),
            Vec::<String>::new(),
            "{fault:?}"
        );
        assert_eq!(bench.events().len(), 12);
        assert_eq!(cursor(&bench), before);
        assert_eq!(account(&bench).status, SyncAccountStatus::Active);
        // Until then nothing is sent at all, and "Sync now" sends nothing within a minute.
        assert!(matches!(
            bench.run(SyncMode::Apply).outcome,
            SyncOutcome::Waiting { .. }
        ));
        assert!(matches!(
            bench.sync_now().outcome,
            SyncOutcome::Waiting { .. }
        ));
        assert!(bench.server.take_requests().is_empty());
        bench.clock.advance(Duration::hours(7));
    }
    // A wait the server asks for with the refusal is kept, where it is longer than Mosaic's own.
    bench.sync();
    bench.server.fail_next(
        Some("REPORT"),
        Fault::Body(
            403,
            "application/json".into(),
            r#"{"error":{"errors":[{"reason":"rateLimitExceeded"}]}}"#.into(),
            vec![("Retry-After".into(), "7200".into())],
        ),
    );
    bench.run(SyncMode::Apply);
    bench.clock.advance(Duration::minutes(110));
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Waiting { .. }
    ));
    bench.clock.advance(Duration::minutes(15));
    bench.sync();
    assert_eq!(bench.events().len(), 12);
    assert_eq!(cursor(&bench), before);
}

#[test]
fn a_google_account_that_needs_setting_up_says_what_and_recovers_by_itself() {
    let bench = events(4);
    bench.sync();
    let api_off = "Enable the CalDAV API and the Google Calendar API in your Google Cloud project";
    let no_access = "Calendar access was not granted";
    for (fault, problem, message) in [
        (
            Fault::google_json(403, "accessNotConfigured"),
            SetupProblem::ApiNotEnabled,
            api_off,
        ),
        (
            Fault::Body(
                403,
                "application/json".into(),
                r#"{"error":{"code":403,"message":"m","status":"PERMISSION_DENIED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"SERVICE_DISABLED"}]}}"#.into(),
                Vec::new(),
            ),
            SetupProblem::ApiNotEnabled,
            api_off,
        ),
        (
            Fault::google_xml(403, "accessNotConfigured"),
            SetupProblem::ApiNotEnabled,
            api_off,
        ),
        (
            Fault::google_json(403, "insufficientPermissions"),
            SetupProblem::AccessNotGranted,
            no_access,
        ),
        (
            Fault::Body(
                403,
                "text/html".into(),
                "<html>Forbidden".into(),
                vec![(
                    "WWW-Authenticate".into(),
                    "Bearer realm=\"example\", error=\"insufficient_scope\", scope=\"x\"".into(),
                )],
            ),
            SetupProblem::AccessNotGranted,
            no_access,
        ),
    ] {
        // A dry run says the same and records nothing.
        bench.server.fail_next(Some("PROPFIND"), fault.clone());
        assert_eq!(
            bench.plan().outcome,
            SyncOutcome::NeedsSetup {
                problem,
                message: message.to_string(),
                retry_at: None
            }
        );
        assert_eq!(account(&bench).status, SyncAccountStatus::Active);

        bench.server.take_requests();
        bench.server.fail_next(Some("PROPFIND"), fault.clone());
        let report = bench.run(SyncMode::Apply);
        let SyncOutcome::NeedsSetup {
            problem: found,
            message: said,
            retry_at,
        } = &report.outcome
        else {
            panic!("{fault:?}: {report:?}");
        };
        assert_eq!((*found, said.as_str()), (problem, message));
        assert!(retry_at.is_some());
        assert_eq!(
            after_the_first(&bench.server.take_requests(), "PROPFIND"),
            Vec::<String>::new()
        );
        let stored = account(&bench);
        assert_eq!(stored.status, SyncAccountStatus::NeedsSetup);
        assert_eq!(stored.status_detail.as_deref(), Some(message));
        assert_eq!(bench.events().len(), 4, "nothing is concluded about events");
        // It waits like any failed pass, and is then simply tried again: no new sign-in.
        assert!(matches!(
            bench.run(SyncMode::Apply).outcome,
            SyncOutcome::Waiting { .. }
        ));
        bench.clock.advance(Duration::hours(7));
        bench.sync();
        let stored = account(&bench);
        assert_eq!(stored.status, SyncAccountStatus::Active);
        assert_eq!(stored.status_detail, None);
    }
    // "Try now", after the person enabled the API: asked at once, not after Mosaic's own wait.
    bench.server.fail_next(
        Some("PROPFIND"),
        Fault::google_json(403, "accessNotConfigured"),
    );
    bench.run(SyncMode::Apply);
    assert_eq!(account(&bench).status, SyncAccountStatus::NeedsSetup);
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert_eq!(bench.sync_now().outcome, SyncOutcome::Completed);
    let stored = account(&bench);
    assert_eq!(stored.status, SyncAccountStatus::Active);
    assert_eq!((stored.failures, stored.backoff_until), (0, None));
    // It stays "needs setup" through passes that fail for another reason.
    bench.server.fail_next(
        Some("PROPFIND"),
        Fault::google_json(403, "accessNotConfigured"),
    );
    bench.run(SyncMode::Apply);
    bench.clock.advance(Duration::hours(7));
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(503, None));
    bench.run(SyncMode::Apply);
    assert_eq!(account(&bench).status, SyncAccountStatus::NeedsSetup);
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(account(&bench).status, SyncAccountStatus::Active);
}

#[test]
fn listing_calendars_says_what_needs_setting_up_only_for_an_account_that_is_running() {
    let api_off = "Enable the CalDAV API and the Google Calendar API in your Google Cloud project";
    let refresh = |bench: &Bench| {
        bench.server.fail_next(
            Some("PROPFIND"),
            Fault::google_json(403, "accessNotConfigured"),
        );
        let provider = bench.provider();
        let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
        block_on(engine.refresh_calendars(&bench.account.id))
            .unwrap_err()
            .to_string()
    };
    // A running account says what to set up. How often a pass failed and when the next one
    // is due are a pass's to change, not a listing's.
    let bench = events(2);
    bench.sync();
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(503, None));
    bench.run(SyncMode::Apply);
    let before = account(&bench);
    assert_eq!(before.failures, 1);
    assert!(before.backoff_until.is_some());
    assert!(refresh(&bench).contains(api_off));
    let after = account(&bench);
    assert_eq!(after.status, SyncAccountStatus::NeedsSetup);
    assert!(after.status_detail.as_deref().unwrap().contains(api_off));
    assert_eq!(
        (after.failures, &after.backoff_until, &after.last_error),
        (1, &before.backoff_until, &before.last_error)
    );

    // An account that is paused, or waits for a new sign-in, keeps saying that.
    for (status, detail) in [
        (SyncAccountStatus::NeedsCredentials, Some("sign in again")),
        (SyncAccountStatus::Disabled, None),
    ] {
        let bench = events(2);
        bench.sync();
        bench
            .planner
            .sync_set_account_status(&bench.account.id, status, detail)
            .unwrap();
        let before = account(&bench);
        assert!(refresh(&bench).contains(api_off));
        let after = account(&bench);
        assert_eq!(after.status, status);
        assert_eq!(after.status_detail.as_deref(), detail);
        assert_eq!(
            (after.failures, after.backoff_until, after.last_error),
            (before.failures, before.backoff_until, before.last_error)
        );
    }
}

/// A vault whose planner database has the accounts table as development builds made it
/// before "needs setup" existed. `CREATE TABLE IF NOT EXISTS` leaves such a table as it is.
fn vault_with_the_first_accounts_table() -> tempfile::TempDir {
    let vault = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(vault.path().join(".mosaic")).unwrap();
    rusqlite::Connection::open(vault.path().join(".mosaic/planner.sqlite3"))
        .unwrap()
        .execute_batch(
            "CREATE TABLE sync_accounts (
                id TEXT PRIMARY KEY,
                provider TEXT NOT NULL,
                name TEXT NOT NULL,
                config_json TEXT NOT NULL,
                status TEXT NOT NULL CHECK(status IN ('active', 'needs_credentials', 'disabled')),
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
    vault
}

#[test]
fn a_database_that_cannot_hold_needs_setup_reports_it_and_still_waits_before_the_next_pass() {
    let bench = as_google(|| {
        Bench::build(
            Arc::new(FakeCalDav::start(USER, super::PASSWORD)),
            Some(vault_with_the_first_accounts_table()),
            true,
        )
    });
    bench.sync();
    let old = "made by an earlier development build of calendar sync";
    let pass = |bench: &Bench| {
        let provider = bench.provider();
        let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
        block_on(engine.sync_account(&bench.account.id, SyncMode::Apply))
    };
    bench.server.fail_next(
        Some("PROPFIND"),
        Fault::google_json(403, "accessNotConfigured"),
    );
    let error = pass(&bench).unwrap_err().to_string();
    assert!(error.contains(old), "{error}");
    // The failure and the wait were recorded all the same: the next pass sends nothing.
    let stored = account(&bench);
    assert_eq!(stored.status, SyncAccountStatus::Active);
    assert_eq!(stored.failures, 1);
    assert!(stored.backoff_until.is_some());
    assert!(
        stored
            .last_error
            .as_deref()
            .unwrap()
            .contains("Enable the CalDAV API")
    );
    bench.server.take_requests();
    assert!(matches!(
        pass(&bench).unwrap().outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert!(bench.server.take_requests().is_empty());
    // Listing the calendars says the same, and changes nothing.
    bench.server.fail_next(
        Some("PROPFIND"),
        Fault::google_json(403, "accessNotConfigured"),
    );
    let provider = bench.provider();
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    let error = block_on(engine.refresh_calendars(&bench.account.id))
        .unwrap_err()
        .to_string();
    assert!(error.contains(old), "{error}");
    assert_eq!(account(&bench).failures, 1);
    // Once the setup is done, sync simply works again.
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(account(&bench).failures, 0);
}

#[test]
fn a_refusal_google_gives_no_known_reason_for_stops_the_pass_and_concludes_nothing() {
    let bench = events(12);
    bench.sync();
    let before = cursor(&bench);
    for fault in [
        Fault::Status(403, None),
        Fault::Body(
            403,
            "text/html".into(),
            "<html><body>Forbidden".into(),
            Vec::new(),
        ),
        Fault::google_json(403, "aReasonNobodyHasSeenYet"),
        Fault::google_xml(403, "aReasonNobodyHasSeenYet"),
        Fault::Body(
            403,
            "application/json".into(),
            "{\"error\":".into(),
            Vec::new(),
        ),
    ] {
        bench.server.take_requests();
        bench.server.fail_next(Some("REPORT"), fault.clone());
        let report = bench.run(SyncMode::Apply);
        let SyncOutcome::Failed { message, retry_at } = &report.outcome else {
            panic!("{fault:?}: {report:?}");
        };
        assert_eq!(message, "the calendar server refused the request");
        assert!(retry_at.is_some());
        // Not a forgotten sync position (nothing was listed again), not a deletion.
        assert_eq!(
            after_the_first(&bench.server.take_requests(), "REPORT"),
            Vec::<String>::new(),
            "{fault:?}"
        );
        assert_eq!(bench.events().len(), 12);
        assert_eq!(cursor(&bench), before);
        bench.clock.advance(Duration::hours(7));
    }
    bench.sync();
    assert_eq!(bench.events().len(), 12);
}

#[test]
fn a_write_google_refuses_without_a_reason_stops_the_pass_but_not_the_events_behind_it() {
    let bench = events(2);
    bench.sync();
    let first = bench.create_in(
        "work",
        timed(
            "Refused once",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ),
    );
    let second = bench.create_in(
        "work",
        timed(
            "Behind it",
            "2026-05-05T08:00:00Z",
            "2026-05-05T09:00:00Z",
            "UTC",
        ),
    );
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(403, None));
    bench.server.take_requests();
    let report = bench.run(SyncMode::Apply);
    assert!(
        matches!(&report.outcome, SyncOutcome::Failed { message, .. }
            if message == "the calendar server refused the request"),
        "{report:?}"
    );
    // It was not read as "the server already has this event": nothing was searched for, and
    // nothing was asked or sent after the refusal.
    let requests = bench.server.take_requests();
    assert_eq!(uid_queries(&requests), 0);
    assert_eq!(after_the_first(&requests, "PUT"), Vec::<String>::new());
    assert!(bench.remote_titles("work").len() == 2);
    let linked = |id: &str| bench.planner.sync_event_info(id).unwrap().is_some();
    assert!(linked(&first.id) && linked(&second.id));
    // The refused event waits a while; the pass after the account's own wait reaches the other.
    bench.clock.advance(Duration::minutes(3));
    bench.sync();
    let mut sent = bench.remote_titles("work");
    sent.retain(|title| !title.starts_with("Event"));
    assert_eq!(sent.len(), 1, "{sent:?}");
    bench.clock.advance(Duration::minutes(20));
    bench.sync();
    let mut sent = bench.remote_titles("work");
    sent.retain(|title| !title.starts_with("Event"));
    assert_eq!(sent, ["Behind it", "Refused once"]);
}

#[test]
fn an_access_token_that_runs_out_mid_pass_is_renewed_once_and_the_request_sent_again() {
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    let calls = oauth.token_calls("refresh_token");
    bench
        .server
        .put("work", "new.ics", &on_day("new", "New there", 9));
    let (service, fired) = (oauth.clone(), Arc::new(AtomicBool::new(false)));
    bench.server.before(move |request, _| {
        if request.method == "REPORT" && !fired.swap(true, Ordering::SeqCst) {
            service.expire_access_tokens();
        }
    });
    bench.server.take_requests();
    bench.sync();
    bench.server.clear_before();
    assert_eq!(bench.events().len(), 4);
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
    // The refused request, then the same one again with the new token; nothing else twice.
    let reports: Vec<Recorded> = bench
        .server
        .take_requests()
        .into_iter()
        .filter(|request| request.method == "REPORT" && request.body.contains("sync-collection"))
        .collect();
    assert_eq!(reports.len(), 2);
    assert_eq!(reports[0].body, reports[1].body);
    assert_ne!(
        reports[0].header("authorization"),
        reports[1].header("authorization")
    );
}

#[test]
fn a_token_the_server_refuses_again_after_renewing_pauses_the_account() {
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    let calls = oauth.token_calls("refresh_token");
    oauth.quirks(|quirks| quirks.dead_on_arrival = true);
    oauth.expire_access_tokens();
    bench.server.take_requests();
    let report = bench.run(SyncMode::Apply);
    assert_eq!(report.outcome, SyncOutcome::NeedsCredentials);
    // One renewal, one more try, and that is it.
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
    assert_eq!(bench.server.take_requests().len(), 2);
    assert_eq!(account(&bench).status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(bench.events().len(), 3);
    // Paused: nothing is sent to either server until the account is signed in again.
    bench.clock.advance(Duration::hours(30));
    assert_eq!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::NeedsCredentials
    );
    assert!(bench.server.take_requests().is_empty());
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
}

/// A Google account whose access was withdrawn, after the pass that found out.
fn withdrawn() -> Bench {
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    let calls = oauth.token_calls("refresh_token");
    oauth.withdraw_refresh_tokens();
    oauth.expire_access_tokens();
    assert_eq!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::NeedsCredentials
    );
    // `invalid_grant` is final: asked once, not again.
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
    assert_eq!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::NeedsCredentials
    );
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
    bench
}

#[test]
fn signing_in_again_keeps_the_account_and_refuses_another_google_account() {
    let bench = withdrawn();
    let oauth = bench.server.google();
    let event = bench.create_in(
        "work",
        timed(
            "Made while signed out",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ),
    );
    let calendars = bench.planner.sync_calendars(None).unwrap();
    let dead = refresh_token(&bench);

    // Another Google account in the browser: refused, the new tokens revoked, nothing changed.
    bench
        .server
        .quirks(|quirks| quirks.principal_user = Some("someone.else@example.test".into()));
    let error = block_on(bench.google().reauthorize(
        &bench.planner,
        agreed(&bench),
        &bench.account.id,
    ))
    .unwrap_err();
    assert_eq!(error.to_string(), DIFFERENT_ACCOUNT);
    assert_eq!(error.to_string(), "That is a different Google account");
    assert!(
        oauth.live_refresh_tokens().is_empty(),
        "the new token lives"
    );
    assert_eq!(refresh_token(&bench), dead);
    assert_eq!(account(&bench).status, SyncAccountStatus::NeedsCredentials);
    let revoke = oauth
        .requests()
        .into_iter()
        .rfind(|request| request.path == "/revoke")
        .unwrap();
    assert_eq!(revoke.query, "");
    assert!(revoke.body.starts_with("token="));

    // The same account: the account, its calendars and its events stay; only the Keychain
    // entry is new.
    bench.server.quirks(|quirks| quirks.principal_user = None);
    let again = block_on(bench.google().reauthorize(
        &bench.planner,
        agreed(&bench),
        &bench.account.id,
    ))
    .unwrap();
    assert_eq!(again.id, bench.account.id);
    assert_eq!(again.status, SyncAccountStatus::Active);
    assert_eq!(again.status_detail, None);
    assert_eq!(bench.planner.sync_accounts().unwrap().len(), 1);
    assert_eq!(bench.planner.sync_calendars(None).unwrap(), calendars);
    assert_eq!(oauth.live_refresh_tokens(), [refresh_token(&bench)]);
    assert_ne!(refresh_token(&bench), dead);
    assert_eq!(bench.secrets.all().len(), 2);
    bench.sync();
    assert_eq!(bench.events().len(), 4);
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Made while signed out".to_string())
    );
    assert!(bench.planner.sync_event_info(&event.id).unwrap().is_some());

    // An account of another kind is not signed in to this way.
    let password = Bench::new();
    let error = block_on(
        password.google().reauthorize(
            &password.planner,
            password
                .google()
                .begin_sign_in(CLIENT_ID)
                .map_err(|error| error.to_string())
                .or_else(|_| {
                    password.google().save_client(&test_client()).unwrap();
                    password.google().begin_sign_in(CLIENT_ID)
                })
                .unwrap(),
            &password.account.id,
        ),
    )
    .unwrap_err();
    assert_eq!(error.to_string(), "this is not a Google account");
}

#[test]
fn signing_in_again_that_fails_half_way_leaves_the_stored_sign_in_alone() {
    // At a service where revoking one token ends them all, revoking the new tokens of a
    // sign-in that merely couldn't be checked would end the account's working one.
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    oauth.quirks(|quirks| quirks.revoke_ends_grant = true);
    let stored = refresh_token(&bench);
    let before = account(&bench);
    for (fault, said) in [
        (Fault::Status(503, None), "the calendar server is busy"),
        (Fault::Status(500, None), "the calendar server"),
        (Fault::Drop, ""),
    ] {
        let sign_in = agreed(&bench);
        bench.server.fail_next(Some("PROPFIND"), fault);
        let error = block_on(bench.google().reauthorize(
            &bench.planner,
            sign_in,
            &bench.account.id,
        ))
        .unwrap_err();
        assert!(error.to_string().contains(said), "{error}");
        assert_eq!(refresh_token(&bench), stored);
        assert_eq!(account(&bench), before);
        assert!(
            oauth.live_refresh_tokens().contains(&stored),
            "the stored sign-in was ended"
        );
    }
    assert!(
        oauth
            .requests()
            .iter()
            .all(|request| request.path != "/revoke"),
        "tokens were revoked although nobody knew whose they were"
    );
    // The account still syncs with what it had.
    oauth.expire_access_tokens();
    bench.sync();

    // Another account's tokens are revoked: that ends nothing of this account's.
    bench
        .server
        .quirks(|quirks| quirks.principal_user = Some("someone.else@example.test".into()));
    oauth.quirks(|quirks| quirks.revoke_ends_grant = false);
    let error = block_on(bench.google().reauthorize(
        &bench.planner,
        agreed(&bench),
        &bench.account.id,
    ))
    .unwrap_err();
    assert_eq!(error.to_string(), DIFFERENT_ACCOUNT);
    assert_eq!(
        oauth
            .requests()
            .iter()
            .filter(|request| request.path == "/revoke")
            .count(),
        1
    );
    assert_eq!(refresh_token(&bench), stored);
    assert!(oauth.live_refresh_tokens().contains(&stored));
}

#[test]
fn connecting_an_account_a_second_time_that_fails_does_not_end_the_first_ones_sign_in() {
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    oauth.quirks(|quirks| quirks.revoke_ends_grant = true);
    let stored = refresh_token(&bench);
    let sign_in = agreed(&bench);
    bench
        .server
        .fail_next(Some("PROPFIND"), Fault::Status(503, None));
    let error = block_on(bench.google().connect(
        &bench.planner,
        sign_in,
        ConnectRequest {
            name: "Again".into(),
            address: USER.into(),
            default_timezone: "UTC".into(),
        },
    ))
    .unwrap_err();
    assert!(error.to_string().contains("busy"), "{error}");
    assert_eq!(bench.planner.sync_accounts().unwrap().len(), 1);
    assert!(
        oauth
            .requests()
            .iter()
            .all(|request| request.path != "/revoke")
    );
    assert!(oauth.live_refresh_tokens().contains(&stored));
    oauth.expire_access_tokens();
    bench.sync();
}

#[test]
fn a_sign_in_that_is_not_in_the_keychain_is_asked_for_again_with_no_request_and_no_wait() {
    let bench = as_google(Bench::new);
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let oauth = bench.server.google();
    let open = || bench.google().open(&account(&bench)).unwrap().err();
    let pass = || bench.pass_as_the_app(SyncMode::Apply, AskedBy::Schedule);
    assert_eq!(open(), None);
    assert_eq!(bench.google().missing(&account(&bench)).unwrap(), None);

    // The vault was opened on another Mac: neither the sign-in nor the client is in its Keychain.
    bench.secrets.delete(&secret_id(&bench.account.id));
    bench.secrets.delete(&client_secret_id(CLIENT_ID));
    bench.server.take_requests();
    let asked = oauth.requests().len();
    assert_eq!(open(), Some(NoSecret::Missing(CLIENT_MISSING)));
    assert_eq!(account(&bench).status, SyncAccountStatus::Active);
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    let waiting = account(&bench);
    assert_eq!(waiting.status, SyncAccountStatus::NeedsCredentials);
    // The client comes first: signing in again needs it.
    assert_eq!(waiting.status_detail.as_deref(), Some(CLIENT_MISSING));
    assert_eq!((waiting.failures, waiting.backoff_until), (0, None));
    assert!(bench.server.requests().is_empty());
    assert_eq!(oauth.requests().len(), asked);
    // A sign-in can't start without the client, and says so.
    assert_eq!(
        bench
            .google()
            .begin_sign_in(CLIENT_ID)
            .map(|_| ())
            .unwrap_err()
            .to_string(),
        crate::calendar_sync::oauth::SignInError::MissingClient.to_string()
    );

    // The client set up again: now it is the sign-in that is missing, and the account's next
    // pass says so, once, with no log line and no request.
    bench.google().save_client(&test_client()).unwrap();
    assert_eq!(
        bench.google().missing(&account(&bench)).unwrap(),
        Some(SIGN_IN_MISSING)
    );
    let log_lines = || bench.planner.sync_log(None, 1000).unwrap().len();
    let lines = log_lines();
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    let waiting = account(&bench);
    assert_eq!(waiting.status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(waiting.status_detail.as_deref(), Some(SIGN_IN_MISSING));
    assert_eq!(log_lines(), lines);
    // Every later pass on the timer changes nothing at all.
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(account(&bench), waiting);
    assert_eq!(log_lines(), lines);
    assert!(bench.server.requests().is_empty());
    assert_eq!(oauth.requests().len(), asked);
    // Signed in again: the same account with the same events, none of them twice.
    block_on(
        bench
            .google()
            .reauthorize(&bench.planner, agreed(&bench), &bench.account.id),
    )
    .unwrap();
    assert_eq!(account(&bench).status, SyncAccountStatus::Active);
    assert_eq!(open(), None);
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha"]);
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);

    // Only the sign-in gone, on an account that was syncing: it says which.
    bench.secrets.delete(&secret_id(&bench.account.id));
    assert_eq!(open(), Some(NoSecret::Missing(SIGN_IN_MISSING)));
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(
        account(&bench).status_detail.as_deref(),
        Some(SIGN_IN_MISSING)
    );
}

#[test]
fn a_google_keychain_that_cant_be_read_fails_the_pass_without_asking_for_a_new_sign_in() {
    let bench = as_google(Bench::new);
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let oauth = bench.server.google();
    bench.server.take_requests();
    let asked = oauth.requests().len();
    // Neither the client's secret nor the sign-in can be read; both are still there.
    bench.secrets.fail_reads(true);
    assert_eq!(
        bench.google().open(&account(&bench)).unwrap().err(),
        Some(NoSecret::Unreadable)
    );
    assert_eq!(bench.google().missing(&account(&bench)).unwrap(), None);
    let report = bench.pass_as_the_app(SyncMode::Apply, AskedBy::Schedule);
    let keychain = ProviderError::Keychain.to_string();
    assert!(
        matches!(&report.outcome, SyncOutcome::Failed { message, retry_at: Some(_) } if *message == keychain),
        "{report:?}"
    );
    let failed = account(&bench);
    assert_eq!(
        (failed.status, failed.status_detail, failed.failures),
        (SyncAccountStatus::Active, None, 1)
    );
    assert!(bench.server.requests().is_empty());
    assert_eq!(oauth.requests().len(), asked);
    // Readable again: the next pass after the wait works, nobody signed in again.
    bench.secrets.fail_reads(false);
    bench.clock.advance(Duration::minutes(2));
    assert_eq!(
        bench
            .pass_as_the_app(SyncMode::Apply, AskedBy::Schedule)
            .outcome,
        SyncOutcome::Completed
    );
    assert_eq!(account(&bench).failures, 0);
}

#[test]
fn a_google_account_that_waited_for_its_missing_sign_in_syncs_again_once_it_is_back() {
    let bench = as_google(Bench::new);
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let id = secret_id(&bench.account.id);
    let saved = bench.secrets.get(&id).unwrap();
    bench.secrets.delete(&id);
    let pass = || bench.pass_as_the_app(SyncMode::Apply, AskedBy::Schedule);
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(
        account(&bench).status_detail.as_deref(),
        Some(SIGN_IN_MISSING)
    );
    bench.secrets.set(&id, &saved).unwrap();
    assert_eq!(pass().outcome, SyncOutcome::Completed);
    assert_eq!(account(&bench).status, SyncAccountStatus::Active);
    assert_eq!(bench.titles(), ["Alpha"]);
}

#[test]
fn an_account_google_never_named_is_checked_by_what_the_new_sign_in_may_read() {
    // The server doesn't say who is signed in: the principal is made from what was typed.
    let bench =
        as_google(|| Bench::with(|server| server.quirks(|quirks| quirks.no_root_principal = true)));
    let config = GoogleConfig::of(&bench.account).unwrap();
    assert_eq!(config.principal_source, PrincipalSource::Typed);
    assert_eq!(config.principal, "/caldav/v2/user%40example.test/user");
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha"]);
    // Signing in again is accepted when the new sign-in may read that principal. (This is the
    // weaker check: it can't tell two accounts apart that may both read it.)
    let reauthorize = || {
        block_on(
            bench
                .google()
                .reauthorize(&bench.planner, agreed(&bench), &bench.account.id),
        )
    };
    reauthorize().unwrap();
    assert_eq!(
        GoogleConfig::of(&account(&bench)).unwrap().principal_source,
        PrincipalSource::Typed
    );
    // Once the server does say who is signed in, that decides.
    bench.server.quirks(|quirks| {
        quirks.no_root_principal = false;
        quirks.principal_user = Some("someone.else@example.test".into());
    });
    assert_eq!(reauthorize().unwrap_err().to_string(), DIFFERENT_ACCOUNT);
    bench.server.quirks(|quirks| quirks.principal_user = None);
    reauthorize().unwrap();
    assert_eq!(
        GoogleConfig::of(&account(&bench)).unwrap().principal_source,
        PrincipalSource::Reported
    );
    bench.sync();
}

#[test]
fn the_account_is_who_google_says_is_signed_in_not_what_was_typed() {
    let server = FakeCalDav::start("real.owner@example.test", "unused");
    server.add_calendar("work", "Work");
    let planner = PlannerService::new(None);
    let secrets = MemorySecrets::default();
    // The helper types `user@example.test`; the browser signed in as someone else.
    let (account, _) = connect_google(&server, &planner, &secrets, &TokenCache::new()).unwrap();
    let config = GoogleConfig::of(&account).unwrap();
    assert_eq!(config.address, "real.owner@example.test");
    assert_eq!(
        config.principal,
        "/caldav/v2/real.owner%40example.test/user"
    );
    assert!(
        config
            .own_addresses
            .contains(&"real.owner@example.test".to_string())
    );
    assert!(!config.own_addresses.contains(&USER.to_string()));
}

#[test]
fn a_calendars_own_address_counts_as_the_accounts_in_that_calendar() {
    let team = "team123@group.calendar.google.com";
    let organised = |uid: &str, title: &str, organizer: &str| {
        on_day(uid, title, 4).replace(
            "SEQUENCE:0\r\n",
            &format!("SEQUENCE:0\r\nORGANIZER:mailto:{organizer}\r\n"),
        )
    };
    let bench = as_google(|| {
        Bench::with(|server| {
            server.add_calendar(team, "Team");
            // Google writes a secondary calendar's own address as the organizer of its events.
            server.put(team, "a.ics", &organised("a", "Team lunch", team));
            server.put(
                team,
                "b.ics",
                &organised("b", "Their meeting", "stranger@example.org"),
            );
            server.put("work", "c.ics", &organised("c", "Elsewhere", team));
        })
    });
    let calendar = named(&bench, "Team");
    assert_eq!(
        calendar.remote_id,
        "/caldav/v2/team123%40group.calendar.google.com/events/"
    );
    bench
        .planner
        .sync_set_calendar(&calendar.id, Some(true), None)
        .unwrap();
    bench.sync();
    let reason = |title: &str| {
        bench
            .planner
            .sync_event_info(&bench.event(title).id)
            .unwrap()
            .unwrap()
            .read_only
    };
    assert_eq!(reason("Team lunch"), None);
    assert_eq!(
        reason("Their meeting"),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    // Only in its own calendar: the same organizer on an event of another calendar is someone
    // else.
    assert_eq!(
        reason("Elsewhere"),
        Some(ReadOnlyReason::OrganizerIsSomeoneElse)
    );
    // So the event can be changed from Mosaic, and the change arrives.
    bench.retitle(&bench.event("Team lunch").id, "Team lunch (moved)");
    bench.sync();
    assert!(
        bench
            .server
            .get(team, "a.ics")
            .unwrap()
            .contains("SUMMARY:Team lunch (moved)")
    );
}

#[test]
fn calendar_names_with_a_hash_or_an_at_sign_stay_escaped_in_every_address() {
    let slug = "addressbook#contacts@group.v.calendar.google.com";
    let escaped = "addressbook%23contacts%40group.v.calendar.google.com";
    for raw in [false, true] {
        let bench = as_google(|| {
            Bench::with(|server| {
                server.add_calendar(slug, "Birthdays");
                server.put(slug, "a.ics", &on_day("a", "Ada", 2));
                server.put(slug, "b.ics", &on_day("b", "Grace", 3));
                // Some answers spell the name out instead of escaping it.
                server.quirks(|quirks| {
                    quirks.raw_hash = raw;
                    quirks.mixed_encoding = raw;
                });
            })
        });
        let calendar = named(&bench, "Birthdays");
        assert_eq!(
            calendar.remote_id,
            format!("/caldav/v2/{escaped}/events/"),
            "raw: {raw}"
        );
        bench
            .planner
            .sync_set_calendar(&calendar.id, Some(true), None)
            .unwrap();
        bench.server.take_requests();
        bench.sync();
        assert_eq!(bench.titles(), ["Ada", "Grace"]);
        bench.retitle(&bench.event("Ada").id, "Ada L.");
        bench.server.put(slug, "c.ics", &on_day("c", "Alan", 5));
        bench.server.remove(slug, "b.ics");
        bench.sync();
        assert_eq!(bench.titles(), ["Ada L.", "Alan"]);
        assert!(
            bench
                .server
                .get(slug, "a.ics")
                .unwrap()
                .contains("SUMMARY:Ada L.")
        );
        let requests: Vec<Recorded> = bench
            .server
            .take_requests()
            .into_iter()
            .filter(|request| request.path.contains("addressbook"))
            .collect();
        assert!(requests.iter().any(|request| request.method == "PUT"));
        assert!(requests.len() >= 5);
        for request in &requests {
            assert!(
                request
                    .path
                    .starts_with(&format!("/caldav/v2/{escaped}/events/")),
                "{} {}",
                request.method,
                request.path
            );
            assert!(!request.path.contains('#') && !request.path.contains('@'));
            assert_eq!(request.query, "");
        }
    }
}

/// The sync log's `push_create` entries for one event, oldest first: result and detail.
fn create_log(bench: &Bench, event_id: &str) -> Vec<(String, String)> {
    let mut entries: Vec<(String, String)> = bench
        .planner
        .sync_log(None, 200)
        .unwrap()
        .into_iter()
        .filter(|entry| {
            entry.action == "push_create" && entry.event_id.as_deref() == Some(event_id)
        })
        .map(|entry| (entry.result, entry.detail.unwrap_or_default()))
        .collect();
    entries.reverse();
    entries
}

fn uid_queries(requests: &[Recorded]) -> usize {
    requests
        .iter()
        .filter(|request| request.method == "REPORT" && request.body.contains("calendar-query"))
        .count()
}

#[test]
fn an_event_google_refuses_three_passes_running_is_left_alone_until_it_is_changed() {
    let bench = events(2);
    bench.sync();
    let event = bench.create_in(
        "work",
        timed(
            "Deleted at Google before",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ),
    );
    let pending = EventSyncInfo {
        event_id: event.id.clone(),
        calendar_id: bench.calendar("work").id,
        account_id: bench.account.id.clone(),
        state: SyncLinkState::PendingCreate,
        read_only: None,
        pending: true,
        unsendable: None,
    };
    // Refused without the "this identity is taken" precondition, and a search by identity
    // finds nothing (Google remembers the identity of an event in its own trash). Once is
    // not final, and neither is twice: the event waits its quarter of an hour and is offered
    // again.
    for pass in 1..=2 {
        bench
            .server
            .fail_next(Some("PUT"), Fault::Status(409, None));
        bench.server.take_requests();
        bench.sync();
        assert_eq!(uid_queries(&bench.server.take_requests()), 1, "pass {pass}");
        assert_eq!(
            bench.planner.sync_event_info(&event.id).unwrap(),
            Some(pending.clone()),
            "pass {pass}"
        );
        // Not before its wait is over.
        bench.sync();
        assert!(bench.writes().is_empty(), "pass {pass}");
        bench.clock.advance(Duration::minutes(16));
        assert!(bench.planner.sync_has_outbound_work().unwrap());
    }
    // The third pass that ends this way: the event is no longer sent. It is still an event
    // of that calendar in Mosaic, waiting for nothing.
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(409, None));
    bench.sync();
    assert_eq!(
        bench.planner.sync_event_info(&event.id).unwrap(),
        Some(EventSyncInfo {
            pending: false,
            ..pending.clone()
        })
    );
    assert_eq!(bench.by_id(&event.id).title, "Deleted at Google before");
    let refused = (
        "failed".to_string(),
        crate::planner::CREATE_REFUSED.to_string(),
    );
    let given_up = (
        "failed".to_string(),
        crate::planner::CREATE_GIVEN_UP.to_string(),
    );
    assert_eq!(
        create_log(&bench, &event.id),
        [refused.clone(), refused.clone(), given_up.clone()]
    );
    assert!(given_up.1.contains("stays in Mosaic only"));
    // Nothing is tried again by itself, now or later.
    bench.server.take_requests();
    bench.clock.advance(Duration::hours(2));
    bench.sync();
    bench.clock.advance(Duration::hours(26));
    bench.sync();
    assert!(bench.writes().is_empty());
    assert_eq!(bench.server.names("work").len(), 2);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // Changing the event offers it again, with three passes of its own before it is given up
    // on a second time...
    bench.retitle(&event.id, "Offered again");
    assert!(bench.planner.sync_has_outbound_work().unwrap());
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(409, None));
    bench.sync();
    assert_eq!(
        bench.planner.sync_event_info(&event.id).unwrap(),
        Some(pending.clone())
    );
    assert_eq!(create_log(&bench, &event.id).len(), 4);
    // ...and this time the server takes it.
    bench.clock.advance(Duration::minutes(16));
    bench.sync();
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Offered again".to_string())
    );
    assert_eq!(
        bench
            .planner
            .sync_event_info(&event.id)
            .unwrap()
            .unwrap()
            .state,
        SyncLinkState::Synced
    );
    assert_eq!(create_log(&bench, &event.id).last().unwrap().0, "ok");
    assert_eq!(
        bench
            .planner
            .store()
            .unwrap()
            .sync_create_refusals(&event.id)
            .unwrap(),
        0
    );

    // When the server does say the identity is taken, or has the event, it is a collision as
    // for any server: the server's event is read instead.
    let other = bench.create_in("work", on_local("dup", "Mine"));
    bench.server.before(move |request, data| {
        if request.method == "PUT" && data.names("work").len() == 3 {
            data.put(
                "work",
                "theirs.ics",
                &request.body.replace("Mine", "Theirs"),
            );
        }
    });
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(409, None));
    bench.sync();
    bench.server.clear_before();
    assert_eq!(bench.by_id(&other.id).title, "Theirs");
    assert!(bench.planner.sync_event_info(&other.id).unwrap().is_some());
}

/// A new event of the `work` calendar that the server is about to refuse, and its sync state
/// while it waits to be offered again.
fn refused_event(bench: &Bench, title: &str) -> (PlannerEvent, EventSyncInfo) {
    let event = bench.create_in(
        "work",
        timed(title, "2026-05-04T08:00:00Z", "2026-05-04T09:00:00Z", "UTC"),
    );
    let pending = EventSyncInfo {
        event_id: event.id.clone(),
        calendar_id: bench.calendar("work").id,
        account_id: bench.account.id.clone(),
        state: SyncLinkState::PendingCreate,
        read_only: None,
        pending: true,
        unsendable: None,
    };
    (event, pending)
}

/// One pass in which the server refuses the new event and has none like it.
fn refuse_once(bench: &Bench) {
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(409, None));
    bench.sync();
}

fn refusals(bench: &Bench, event_id: &str) -> u32 {
    let store = bench.planner.store().unwrap();
    store.sync_create_refusals(event_id).unwrap()
}

/// Writes more lines to the sync log than it keeps: every line that was in it is cut.
fn fill_the_log(bench: &Bench) {
    let mut store = bench.planner.write_store().unwrap();
    for _ in 0..=crate::planner::SYNC_LOG_LIMIT {
        let line = LogEntry {
            title: "Something else",
            action: "pull_update",
            result: "ok",
            ..LogEntry::default()
        };
        store.sync_write_log("2026-03-01T09:00:00Z", &line).unwrap();
    }
}

#[test]
fn the_count_of_refusals_and_the_give_up_hold_when_the_sync_log_is_cut() {
    let bench = events(2);
    bench.sync();
    let (event, pending) = refused_event(&bench, "Refused on a busy account");
    let info = || bench.planner.sync_event_info(&event.id).unwrap();
    // Two refusals, and after each the log is filled past what it keeps: no line of the
    // refusal is left in it.
    for pass in 1..=2 {
        refuse_once(&bench);
        assert_eq!(create_log(&bench, &event.id).len(), 1, "pass {pass}");
        fill_the_log(&bench);
        assert!(create_log(&bench, &event.id).is_empty(), "pass {pass}");
        assert_eq!(refusals(&bench, &event.id), pass);
        assert_eq!(info(), Some(pending.clone()), "pass {pass}");
        bench.clock.advance(Duration::minutes(16));
    }
    // The third is still the third: the event is given up on.
    refuse_once(&bench);
    let given_up = Some(EventSyncInfo {
        pending: false,
        ..pending.clone()
    });
    assert_eq!(info(), given_up);
    assert_eq!(
        create_log(&bench, &event.id),
        [(
            "failed".to_string(),
            crate::planner::CREATE_GIVEN_UP.to_string()
        )]
    );
    // With that line cut as well, it stays given up: nothing is offered again by itself.
    fill_the_log(&bench);
    bench.server.take_requests();
    for _ in 0..3 {
        bench.clock.advance(Duration::hours(7));
        bench.sync();
    }
    assert!(bench.writes().is_empty());
    assert_eq!(info(), given_up);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());

    // Changing it offers it again, with a count of its own: one refusal is one.
    bench.retitle(&event.id, "Offered again");
    assert_eq!(info(), Some(pending.clone()));
    refuse_once(&bench);
    assert_eq!(refusals(&bench, &event.id), 1);
    assert_eq!(info(), Some(pending));
    fill_the_log(&bench);
    bench.clock.advance(Duration::minutes(16));
    bench.sync();
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Offered again".to_string())
    );
    assert_eq!(info().unwrap().state, SyncLinkState::Synced);
    assert_eq!(refusals(&bench, &event.id), 0);
}

#[test]
fn giving_an_event_up_and_saying_so_in_the_log_happen_together_or_not_at_all() {
    let bench = as_google(Bench::on_disk);
    bench.sync();
    let (event, pending) = refused_event(&bench, "Refused while the log can't be written");
    for _ in 0..2 {
        refuse_once(&bench);
        bench.clock.advance(Duration::minutes(16));
    }
    // The log refuses the line that says an event was given up on.
    let database = bench
        .vault
        .as_ref()
        .unwrap()
        .path()
        .join(".mosaic/planner.sqlite3");
    let raw = rusqlite::Connection::open(database).unwrap();
    raw.execute_batch(
        "CREATE TRIGGER test_log_refuses BEFORE INSERT ON sync_log
         WHEN NEW.detail LIKE '%stays in Mosaic only%'
         BEGIN SELECT RAISE(ABORT, 'the log is not writable'); END;",
    )
    .unwrap();
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(409, None));
    assert!(bench.sync_interrupted(usize::MAX).is_err());
    // Nothing of the give-up was recorded: the event still waits, two refusals counted.
    assert_eq!(
        bench.planner.sync_event_info(&event.id).unwrap(),
        Some(pending.clone())
    );
    assert_eq!(refusals(&bench, &event.id), 2);
    assert_eq!(create_log(&bench, &event.id).len(), 2);

    // Once the log can be written, the next refusal gives the event up, with its line.
    raw.execute_batch("DROP TRIGGER test_log_refuses").unwrap();
    bench.clock.advance(Duration::minutes(16));
    refuse_once(&bench);
    assert_eq!(
        bench.planner.sync_event_info(&event.id).unwrap(),
        Some(EventSyncInfo {
            pending: false,
            ..pending
        })
    );
    assert_eq!(
        create_log(&bench, &event.id).last().unwrap().1,
        crate::planner::CREATE_GIVEN_UP
    );
}

#[test]
fn refusals_in_one_calendar_are_not_counted_against_the_event_in_another() {
    let mut bench = events(2);
    bench.sync();
    let (event, _) = refused_event(&bench, "Refused there and new here");
    for _ in 0..2 {
        refuse_once(&bench);
        bench.clock.advance(Duration::minutes(16));
    }
    assert_eq!(refusals(&bench, &event.id), 2);
    // The account is removed and its events are kept. The event then goes into a calendar of
    // an account that is connected afterwards.
    bench
        .planner
        .sync_remove_account(&bench.account.id, false)
        .unwrap();
    assert_eq!(bench.planner.sync_event_info(&event.id).unwrap(), None);
    assert_eq!(refusals(&bench, &event.id), 0);
    let (account, _) =
        as_google(|| connect_google(&bench.server, &bench.planner, &bench.secrets, &bench.tokens))
            .unwrap();
    bench.account = account;
    bench.enable("work");
    bench.sync();
    let moved = bench
        .planner
        .sync_move_event_to_calendar(&event.id, &bench.calendar("work").id, None)
        .unwrap();
    assert!(moved.pending);
    // Its first refusal there is a first refusal: the event waits and is offered again.
    refuse_once(&bench);
    assert_eq!(refusals(&bench, &event.id), 1);
    let info = bench.planner.sync_event_info(&event.id).unwrap().unwrap();
    assert!(info.pending, "{info:?}");
    assert_eq!(
        create_log(&bench, &event.id).last().unwrap().1,
        crate::planner::CREATE_REFUSED
    );
    bench.clock.advance(Duration::minutes(16));
    bench.sync();
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Refused there and new here".to_string())
    );
}

#[test]
fn an_event_that_was_given_up_on_and_then_appears_on_the_server_is_one_event() {
    let bench = events(2);
    bench.sync();
    let (event, pending) = refused_event(&bench, "Given up, then there after all");
    for _ in 0..3 {
        refuse_once(&bench);
        bench.clock.advance(Duration::minutes(16));
    }
    assert_eq!(
        bench.planner.sync_event_info(&event.id).unwrap(),
        Some(EventSyncInfo {
            pending: false,
            ..pending
        })
    );
    // The server now has an item with the event's own identity (the earlier create did get
    // through after all, or the person restored it from the server's trash).
    let uid = format!("mosaic-{}@local", event.id);
    bench.server.put(
        "work",
        "restored.ics",
        &on_day(&uid, "As the server has it", 9),
    );
    bench.server.take_requests();
    bench.sync();
    bench.sync();
    // The item is taken for the event that was waiting, not for a new one: there is one event
    // with that identity, the same one as before, now as the server has it.
    assert_eq!(
        bench.titles(),
        ["As the server has it", "Event 00", "Event 01"]
    );
    assert_eq!(bench.by_id(&event.id).title, "As the server has it");
    let info = bench.planner.sync_event_info(&event.id).unwrap().unwrap();
    assert_eq!((info.state, info.pending), (SyncLinkState::Synced, false));
    // Nothing was sent or deleted for it, and nothing is left to decide.
    assert!(bench.writes().is_empty());
    assert_eq!(
        bench.remote_titles("work"),
        ["As the server has it", "Event 00", "Event 01"]
    );
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    // From here on it is an ordinary synced event: a change made in Mosaic is sent.
    bench.retitle(&event.id, "Changed in Mosaic");
    bench.sync();
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Changed in Mosaic".to_string())
    );
    assert_eq!(bench.events().len(), 3);
}

#[test]
fn a_search_for_a_refused_event_that_fails_is_not_read_as_the_server_having_none() {
    let bench = events(2);
    bench.sync();
    let event = bench.create_in(
        "work",
        timed(
            "Refused and then not found out",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ),
    );
    let calendar = bench.calendar("work");
    let queued = EventSyncInfo {
        event_id: event.id.clone(),
        calendar_id: calendar.id.clone(),
        account_id: bench.account.id.clone(),
        state: SyncLinkState::PendingCreate,
        read_only: None,
        pending: true,
        unsendable: None,
    };
    // A listing that says on the calendar's own entry that it is not all of it.
    let cut_short = format!(
        "<?xml version=\"1.0\" encoding=\"utf-8\"?><d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>{}</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response></d:multistatus>",
        calendar.remote_id
    );
    let xml = |status: u16, body: &str| {
        Fault::Body(
            status,
            "application/xml; charset=utf-8".into(),
            body.to_string(),
            Vec::new(),
        )
    };
    let searches = [
        // The server is in trouble, or the gateway in front of it.
        Fault::Status(500, None),
        Fault::Status(502, None),
        Fault::Status(504, None),
        // It doesn't understand the question, or doesn't find the calendar.
        Fault::Status(400, None),
        Fault::Status(404, None),
        // A refusal Google gives no known reason for.
        Fault::Status(403, None),
        // An answer that stops half way, one with nothing a listing must have, one that is
        // cut short and says so.
        Fault::CutXml,
        xml(207, &cut_short),
        Fault::Drop,
    ];
    // More failed searches than passes it would take to give the event up.
    assert!(searches.len() > crate::planner::SYNC_CREATE_REFUSED_PASSES as usize);
    for search in searches {
        let said = format!("{search:?}");
        bench
            .server
            .fail_next(Some("PUT"), Fault::Status(409, None));
        bench.server.fail_asking("REPORT", "calendar-query", search);
        bench.server.take_requests();
        bench.run(SyncMode::Apply);
        assert_eq!(uid_queries(&bench.server.take_requests()), 1, "{said}");
        // Queued, in its calendar, and never counted as "the server has none like it".
        assert_eq!(
            bench.planner.sync_event_info(&event.id).unwrap(),
            Some(queued.clone()),
            "{said}"
        );
        assert_eq!(
            bench
                .planner
                .store()
                .unwrap()
                .sync_create_refusals(&event.id)
                .unwrap(),
            0,
            "{said}"
        );
        // Past the event's own wait and whatever the account waits after a failed pass.
        bench.clock.advance(Duration::hours(7));
    }
    assert!(
        create_log(&bench, &event.id)
            .iter()
            .all(|(result, detail)| result == "failed"
                && detail != crate::planner::CREATE_REFUSED
                && detail != crate::planner::CREATE_GIVEN_UP),
        "{:#?}",
        create_log(&bench, &event.id)
    );
    // The next pass that gets through creates it.
    bench.sync();
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Refused and then not found out".to_string())
    );
    assert_eq!(
        bench
            .planner
            .sync_event_info(&event.id)
            .unwrap()
            .unwrap()
            .state,
        SyncLinkState::Synced
    );
}

fn on_local(_uid: &str, title: &str) -> crate::planner::CreateEvent {
    timed(title, "2026-05-06T08:00:00Z", "2026-05-06T09:00:00Z", "UTC")
}

#[test]
fn changes_google_refuses_to_tell_are_asked_for_again_and_never_replaced_by_a_listing() {
    let bench = events(12);
    bench.sync();
    let before = cursor(&bench);
    let refused = "the calendar server refused to say what changed";
    // Every report that names a sync position is refused with 400, without the precondition
    // that says the position is gone. Meanwhile most events go away on the server.
    bench.server.quirks(|quirks| quirks.refuse_tokens = true);
    for index in 0..11 {
        bench.server.remove("work", &format!("e{index:02}.ics"));
    }
    for pass in 1..=4u32 {
        bench.server.take_requests();
        let report = bench.run(SyncMode::Apply);
        // The other calendars of the account go on; this one says why it didn't.
        assert_eq!(report.outcome, SyncOutcome::Completed);
        assert_eq!(report.calendars[0].error.as_deref(), Some(refused));
        let requests = bench.server.take_requests();
        assert_eq!(
            requests
                .iter()
                .filter(|request| request.method == "REPORT")
                .count(),
            1,
            "pass {pass}: asked again, or listed instead"
        );
        assert!(
            !requests.iter().any(|request| request.method == "PROPFIND"
                && request.path.contains("/work/")
                && request.header("depth") == Some("1")),
            "pass {pass}: the calendar was listed"
        );
        assert_eq!(bench.events().len(), 12);
        assert_eq!(cursor(&bench), before);
        let calendar = bench.calendar("work");
        assert_eq!(calendar.last_error.as_deref(), Some(refused));
        assert_eq!(
            calendar.cannot_read_changes,
            pass >= crate::planner::SYNC_CHANGES_REFUSED_PASSES,
            "pass {pass}"
        );
        bench.clock.advance(Duration::minutes(30));
    }
    // The person asks for everything to be listed again. What the listing finds missing is
    // held back like any other large deletion.
    let calendar = bench
        .planner
        .sync_relist_calendar(&bench.calendar("work").id)
        .unwrap();
    assert!(!calendar.cannot_read_changes);
    assert_eq!(calendar.last_error, None);
    assert_eq!(cursor(&bench), None);
    let report = bench.run(SyncMode::Apply);
    let trip = report.calendars[0].needs_confirmation.as_ref().unwrap();
    assert_eq!((trip.deletions, trip.total), (11, 12));
    assert_eq!(bench.events().len(), 12);
    crate::calendar_sync::testing::confirm_deletions(&bench.planner, &bench.calendar("work").id)
        .unwrap();
    bench.sync();
    assert_eq!(bench.events().len(), 1);
    assert!(!bench.calendar("work").cannot_read_changes);

    // A position the server says it forgot (the precondition, or 410) is another matter: then
    // everything is listed again without asking, as for any server.
    bench.server.quirks(|quirks| quirks.refuse_tokens = false);
    bench.sync();
    bench
        .server
        .put("work", "late.ics", &on_day("late", "Late", 9));
    bench.server.invalidate_sync_tokens("work");
    bench.sync();
    assert_eq!(bench.events().len(), 2);
    bench
        .server
        .put("work", "later.ics", &on_day("later", "Later", 10));
    bench
        .server
        .fail_next(Some("REPORT"), Fault::Status(410, None));
    bench.sync();
    assert_eq!(bench.events().len(), 3);
}

#[test]
fn removing_a_google_account_revokes_its_token_and_forgets_it_whatever_google_answers() {
    for refuse in [false, true] {
        let bench = events(2);
        bench.sync();
        let oauth = bench.server.google();
        let token = refresh_token(&bench);
        assert!(bench.tokens.holds(&secret_id(&bench.account.id)));
        if refuse {
            oauth.quirks(|quirks| quirks.revoke_status = Some(503));
        }
        let confirmed = block_on(bench.google().remove_account(
            &bench.planner,
            &bench.account.id,
            false,
        ))
        .unwrap();
        assert_eq!(confirmed, !refuse);
        // The account and its Keychain entry are gone either way; the client's secret stays
        // for the next account.
        assert!(bench.planner.sync_accounts().unwrap().is_empty());
        assert_eq!(
            bench.secrets.all(),
            [(client_secret_id(CLIENT_ID), CLIENT_SECRET.to_string())].into()
        );
        assert_eq!(bench.events().len(), 2, "the events stay in Mosaic");
        // The token went in the body of one POST to the revoke endpoint, never in an address.
        let revokes: Vec<Recorded> = oauth
            .requests()
            .into_iter()
            .filter(|request| request.path == "/revoke")
            .collect();
        assert_eq!(revokes.len(), 1);
        assert_eq!(revokes[0].method, "POST");
        assert_eq!(revokes[0].query, "");
        let form = crate::calendar_sync::testing::FakeOAuth::parameters(&format!(
            "http://form.test/?{}",
            revokes[0].body
        ));
        assert_eq!(form["token"], token);
        assert_eq!(oauth.live_refresh_tokens().is_empty(), !refuse);
        // The access token this process held is dropped too.
        assert!(!bench.tokens.holds(&secret_id(&bench.account.id)));
    }
}

/// The requests that reached the CalDAV server under another name than Google's.
fn astray(server: &FakeCalDav) -> Vec<String> {
    let expected = format!("{GOOGLE_CALDAV_HOST}:{}", server.port());
    server
        .requests()
        .iter()
        .filter(|request| request.host != expected)
        .map(text)
        .collect()
}

#[test]
fn a_google_account_talks_to_googles_two_origins_and_to_nothing_they_point_at() {
    // A calendar home announced on another host, and on a sibling of the right one (which the
    // rule for password accounts would take for the same site): connecting fails, nothing is
    // sent there, and the tokens that were just granted are revoked.
    for other in [OTHER_SITE_HOST, GOOGLE_TOKEN_HOST] {
        let server = FakeCalDav::start(USER, "unused");
        server.add_calendar("work", "Work");
        server.quirks(|quirks| quirks.home_host = Some(other.to_string()));
        let planner = PlannerService::new(None);
        let secrets = MemorySecrets::default();
        let error = connect_google(&server, &planner, &secrets, &TokenCache::new()).unwrap_err();
        assert!(
            error.to_string().contains("points to a different site"),
            "{error}"
        );
        assert_eq!(astray(&server), Vec::<String>::new());
        let oauth = server.google();
        assert!(oauth.live_refresh_tokens().is_empty());
        assert!(
            oauth
                .requests()
                .iter()
                .all(|request| matches!(request.path.as_str(), "/token" | "/revoke")),
            "a calendar request reached the sign-in service"
        );
        assert!(planner.sync_accounts().unwrap().is_empty());
        assert_eq!(secrets.all().len(), 1, "only the client's secret is kept");
    }

    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    let port = bench.server.port();
    for target in [
        format!("http://{OTHER_SITE_HOST}:{port}/caldav/v2/{USER}/"),
        format!("http://{GOOGLE_TOKEN_HOST}:{port}/caldav/v2/{USER}/"),
        format!("http://{GOOGLE_CALDAV_HOST}:{}/caldav/v2/{USER}/", port + 1),
        format!("https://{GOOGLE_CALDAV_HOST}:{port}/caldav/v2/{USER}/"),
    ] {
        // A redirect, on the first try...
        bench
            .server
            .fail_next(Some("PROPFIND"), Fault::Redirect(target.clone()));
        let report = bench.run(SyncMode::Apply);
        assert!(
            matches!(&report.outcome, SyncOutcome::Failed { message, .. }
                if message.contains("points to a different site")),
            "{target}: {report:?}"
        );
        bench.clock.advance(Duration::hours(7));
        // ...and on the try after a refused token was renewed: the new token is not sent to
        // where the server points either.
        let calls = oauth.token_calls("refresh_token");
        oauth.expire_access_tokens();
        bench
            .server
            .fail_request(1, Fault::Redirect(target.clone()));
        let report = bench.run(SyncMode::Apply);
        assert!(
            matches!(&report.outcome, SyncOutcome::Failed { message, .. }
                if message.contains("points to a different site")),
            "{target}: {report:?}"
        );
        assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
        bench.clock.advance(Duration::hours(7));
    }
    assert_eq!(astray(&bench.server), Vec::<String>::new());
    assert!(
        oauth
            .requests()
            .iter()
            .all(|request| request.path == "/token")
    );
    assert_eq!(bench.events().len(), 3);
    bench.sync();
}

#[test]
fn a_renewed_token_goes_nowhere_an_answer_points_to_either() {
    let bench = events(3);
    bench.sync();
    let oauth = bench.server.google();
    let port = bench.server.port();
    let elsewhere = format!("http://{OTHER_SITE_HOST}:{port}/caldav/v2/{USER}");
    let multistatus = |entries: &str| {
        Fault::Body(
            207,
            "application/xml; charset=utf-8".into(),
            format!(
                "<?xml version=\"1.0\"?><d:multistatus xmlns:d=\"DAV:\" xmlns:c=\"urn:ietf:params:xml:ns:caldav\">{entries}</d:multistatus>"
            ),
            Vec::new(),
        )
    };
    // The token is refused, renewed, and the request sent again. The answer to that second
    // try lists the account's calendars at another site, by their full addresses.
    let calls = oauth.token_calls("refresh_token");
    oauth.expire_access_tokens();
    bench.server.fail_request(
        1,
        multistatus(&format!(
            "<d:response><d:href>{elsewhere}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>\
             <d:response><d:href>{elsewhere}/work/events/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"
        )),
    );
    bench.server.take_requests();
    let first = bench.run(SyncMode::Apply);
    assert_eq!(oauth.token_calls("refresh_token"), calls + 1);
    let sent = bench.server.take_requests();
    assert_eq!(sent[0].method, "PROPFIND");
    assert_eq!(
        (sent[0].path.as_str(), sent[0].body.as_str()),
        (sent[1].path.as_str(), sent[1].body.as_str())
    );
    assert_ne!(
        sent[0].header("authorization"),
        sent[1].header("authorization")
    );
    assert_eq!(astray(&bench.server), Vec::<String>::new(), "{first:?}");
    assert_eq!(bench.events().len(), 3, "{first:?}");
    assert!(bench.calendar("work").missing);

    // The same for what a calendar's changes are said to be: an event at another site is
    // not fetched from there, with the new token or without.
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert!(!bench.calendar("work").missing);
    bench
        .server
        .put("work", "new.ics", &on_day("new", "New there", 9));
    oauth.expire_access_tokens();
    bench.server.fail_asking(
        "REPORT",
        "sync-collection",
        multistatus(&format!(
            "<d:response><d:href>{elsewhere}/work/events/far.ics</d:href><d:propstat><d:prop><d:getetag>\"far-1\"</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:sync-token>http://example.test/sync/far</d:sync-token>"
        )),
    );
    bench.server.take_requests();
    let second = bench.run(SyncMode::Apply);
    assert_eq!(oauth.token_calls("refresh_token"), calls + 2);
    assert_eq!(astray(&bench.server), Vec::<String>::new(), "{second:?}");
    assert!(
        bench
            .server
            .take_requests()
            .iter()
            .all(|request| !request.path.contains("far.ics")),
        "{second:?}"
    );
    assert_eq!(bench.events().len(), 3, "{second:?}");
    assert!(
        oauth
            .requests()
            .iter()
            .all(|request| request.path == "/token")
    );
    // What the answers pointed at was left alone rather than followed: a calendar that is
    // listed elsewhere is not among the account's (and nothing is concluded about its events),
    // and changes said to be elsewhere stop the calendar's pass.
    assert_eq!(first.outcome, SyncOutcome::Completed);
    assert!(first.calendars.is_empty(), "{first:?}");
    assert_eq!(
        second.calendars[0].error.as_deref(),
        Some("the calendar server's answer was incomplete: an entry points to another server")
    );
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(bench.events().len(), 4);
}

#[test]
fn a_refused_create_that_names_the_identity_conflict_is_settled_by_the_event_google_has() {
    // The local event was imported into the Google calendar by another program. Google
    // refuses a second one with 403 and the CalDAV precondition, without saying where the
    // first is. For Google a 403 otherwise stops the pass; not this one.
    let bench = events(1);
    let local = bench
        .planner
        .create_event(timed(
            "Dentist",
            "2026-04-04T10:00:00Z",
            "2026-04-04T11:00:00Z",
            "UTC",
        ))
        .unwrap();
    let uid = format!("mosaic-{}@local", local.id);
    bench
        .server
        .put("work", "imported.ics", &on_day(&uid, "Dentist", 4));
    bench.sync();
    assert_eq!(bench.titles(), ["Dentist", "Dentist", "Event 00"]);
    bench
        .planner
        .sync_move_event_to_calendar(&local.id, &bench.calendar("work").id, None)
        .unwrap();
    bench.server.fail_next(
        Some("PUT"),
        Fault::Body(
            403,
            "application/xml; charset=utf-8".into(),
            "<d:error xmlns:d=\"DAV:\" xmlns:cal=\"urn:ietf:params:xml:ns:caldav\"><cal:no-uid-conflict/></d:error>".into(),
            Vec::new(),
        ),
    );
    bench.server.take_requests();
    let report = bench.run(SyncMode::Apply);
    assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
    let requests = bench.server.take_requests();
    assert_eq!(uid_queries(&requests), 1);
    // Asked once, refused, and settled by the event that is there: the local one stays in
    // Mosaic only, as with any server that already has the event.
    assert_eq!(bench.writes().len(), 0);
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.method == "PUT")
            .count(),
        1
    );
    assert_eq!(bench.planner.sync_event_info(&local.id).unwrap(), None);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    assert_eq!(bench.server.names("work").len(), 2);
    assert_eq!(bench.titles(), ["Dentist", "Dentist", "Event 00"]);
    bench.server.take_requests();
    assert!(super::actions(&bench.sync()).is_empty());
    assert!(bench.writes().is_empty());
}

/// A secret as a URL writes it in a path, and as a form (or a query) writes it.
fn spellings(secret: &str) -> Vec<String> {
    let mut path = reqwest::Url::parse("http://spelling.test/").unwrap();
    path.path_segments_mut().unwrap().push(secret);
    let mut form = reqwest::Url::parse("http://spelling.test/").unwrap();
    form.query_pairs_mut().append_pair("s", secret);
    let every: String = secret
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect();
    let mut all = vec![
        secret.to_string(),
        path.path().trim_start_matches('/').to_string(),
        form.query().unwrap().trim_start_matches("s=").to_string(),
        every.clone(),
        every.to_lowercase(),
    ];
    all.sort();
    all.dedup();
    all
}

#[test]
fn no_token_code_verifier_or_client_secret_is_ever_said_or_stored() {
    let bench = as_google(|| {
        let bench = Bench::on_disk();
        for index in 0..5u32 {
            bench.server.put(
                "work",
                &format!("e{index}.ics"),
                &on_day(&format!("e{index}"), &format!("Event 00{index}"), 2 + index),
            );
        }
        bench
    });
    let oauth = bench.server.google();
    oauth.quirks(|quirks| quirks.rotate = true);
    let mut said = String::new();
    let mut note = |text: String| {
        said.push_str(&text);
        said.push('\n');
    };
    let mut states = Vec::new();

    // Passes of every kind: clean, with work both ways, renewed and rotated tokens, and each
    // way a pass can be refused.
    note(format!("{:?}", bench.sync()));
    let created = bench.create_in(
        "work",
        timed(
            "Made here",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "UTC",
        ),
    );
    bench.retitle(&bench.event("Event 001").id, "Event 001 (here)");
    bench.trash(&bench.event("Event 002").id);
    bench
        .server
        .put("work", "e3.ics", &on_day("e3", "Event 003 (there)", 9));
    oauth.expire_access_tokens();
    note(format!("{:?}", bench.plan()));
    note(format!("{:?}", bench.sync()));
    note(serde_json::to_string(&bench.sync()).unwrap());
    for fault in [
        Fault::google_json(403, "rateLimitExceeded"),
        Fault::google_json(403, "accessNotConfigured"),
        Fault::google_json(403, "insufficientPermissions"),
        Fault::Status(403, None),
        Fault::Status(500, None),
        Fault::Redirect(format!("http://{OTHER_SITE_HOST}:{}/", bench.server.port())),
    ] {
        oauth.expire_access_tokens();
        bench.server.fail_request(1, fault);
        let report = bench.run(SyncMode::Apply);
        note(format!("{report:?}"));
        note(serde_json::to_string(&report).unwrap());
        note(format!("{:?}", account(&bench)));
        bench.clock.advance(Duration::hours(7));
    }
    bench.retitle(&created.id, "Made here, refused");
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(403, None));
    note(format!("{:?}", bench.run(SyncMode::Apply)));
    bench.clock.advance(Duration::hours(7));
    note(format!("{:?}", bench.sync()));

    // The sign-in refused, then signing in again: as another account, then as the right one.
    oauth.withdraw_refresh_tokens();
    oauth.expire_access_tokens();
    note(format!("{:?}", bench.run(SyncMode::Apply)));
    for other in [Some("someone.else@example.test".to_string()), None] {
        bench
            .server
            .quirks(|quirks| quirks.principal_user = other.clone());
        let sign_in = bench.google().begin_sign_in(CLIENT_ID).unwrap();
        states.push(
            crate::calendar_sync::testing::FakeOAuth::parameters(sign_in.url())["state"].clone(),
        );
        note(format!("{sign_in:?}"));
        assert_eq!(
            browse(&oauth.consent(sign_in.url()), None).map(|(status, _)| status),
            Some(200)
        );
        let outcome = block_on(bench.google().reauthorize(
            &bench.planner,
            sign_in,
            &bench.account.id,
        ));
        note(format!("{outcome:?}"));
        if let Err(error) = &outcome {
            note(error.to_string());
        }
    }
    note(format!("{:?}", bench.sync()));

    // Sign-ins that fail at the token endpoint, and one that fails after it.
    for prepare in [
        (|oauth: &crate::calendar_sync::testing::FakeOAuth| {
            oauth.fail_next(400, "{\"error\":\"invalid_grant\"}")
        }) as fn(&crate::calendar_sync::testing::FakeOAuth),
        |oauth| oauth.fail_next(401, "{\"error\":\"invalid_client\"}"),
        |oauth| oauth.quirks(|quirks| quirks.granted_scopes = Some("openid".into())),
        |oauth| {
            oauth.quirks(|quirks| {
                quirks.granted_scopes = None;
                quirks.no_refresh_token = true;
            });
        },
    ] {
        prepare(&oauth);
        let outcome = connect_google(
            &bench.server,
            &PlannerService::new(None),
            &MemorySecrets::default(),
            &TokenCache::new(),
        );
        note(format!("{outcome:?}"));
        note(outcome.unwrap_err().to_string());
    }
    oauth.quirks(|quirks| quirks.no_refresh_token = false);
    bench.server.fail_next(
        Some("PROPFIND"),
        Fault::google_json(403, "accessNotConfigured"),
    );
    let outcome = connect_google(
        &bench.server,
        &PlannerService::new(None),
        &MemorySecrets::default(),
        &TokenCache::new(),
    );
    note(format!("{outcome:?}"));

    // Everything the app or an agent can read back, and how the pieces print.
    let provider = bench.provider();
    note(format!("{provider:?}"));
    note(format!("{:?}", bench.google()));
    note(format!("{:?}", bench.tokens));
    note(format!("{:?}", test_client()));
    note(format!("{:?}", bench.planner.sync_accounts().unwrap()));
    note(format!("{:?}", bench.planner.sync_calendars(None).unwrap()));
    note(format!("{:?}", bench.planner.sync_log(None, 500).unwrap()));
    note(format!("{:?}", bench.planner.sync_conflicts(true).unwrap()));
    note(format!("{:?}", bench.planner.sync_event_infos().unwrap()));
    note(serde_json::to_string(&bench.planner.sync_accounts().unwrap()).unwrap());
    note(serde_json::to_string(&bench.planner.sync_log(None, 500).unwrap()).unwrap());
    for event in bench.planner.events(true, true).unwrap() {
        note(format!(
            "{:?}",
            bench.planner.activity("event", &event.id).unwrap()
        ));
    }
    assert!(said.len() > 4_000);
    for expected in [
        "Event 001",
        "the calendar server is busy",
        "Enable the CalDAV API and the Google Calendar API in your Google Cloud project",
        "Calendar access was not granted",
        "That is a different Google account",
        "the sign-in service refused the sign-in",
        "the OAuth client id or secret was refused",
        "needs_setup",
    ] {
        assert!(said.contains(expected), "the scan misses: {expected}");
    }

    // Everything the vault holds on disk.
    let mut stored = Vec::new();
    let folder = bench.vault.as_ref().unwrap().path().join(".mosaic");
    for entry in std::fs::read_dir(&folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_file() {
            stored.extend(std::fs::read(&path).unwrap());
        }
    }
    assert!(stored.len() > 10_000);
    let stored = String::from_utf8_lossy(&stored).into_owned();
    assert!(
        stored.contains("Event 001"),
        "the scan looks at the real database"
    );

    // What the calendar server was sent: bearer tokens in headers are its due, nothing else.
    let calendar_requests: String = bench
        .server
        .requests()
        .iter()
        .map(|request| {
            let mut request = request.clone();
            request.headers.retain(|(name, _)| name != "authorization");
            text(&request)
        })
        .collect();
    assert!(calendar_requests.len() > 10_000);

    let mut secrets = oauth.secrets();
    secrets.push(CLIENT_SECRET.to_string());
    secrets.extend(states.iter().cloned());
    // Codes, verifiers, access tokens, refresh tokens (rotated ones too), the secret, states.
    assert!(secrets.len() > 30, "{}", secrets.len());
    for kind in ["4/0A", "ya29.", "1//0"] {
        assert!(secrets.iter().any(|secret| secret.starts_with(kind)));
    }
    // The verifier of every exchange is in the list, of those that were refused too.
    let exchanges = oauth.token_calls("authorization_code");
    assert!(exchanges > oauth.live_refresh_tokens().len() + 2);
    assert_eq!(
        secrets
            .iter()
            .filter(|secret| secret.len() == 43
                && !states.contains(secret)
                && !["4/0A", "ya29.", "1//0"]
                    .iter()
                    .any(|kind| secret.starts_with(kind)))
            .count(),
        exchanges
    );
    for secret in &secrets {
        for spelling in spellings(secret) {
            assert!(!said.contains(&spelling), "said: {spelling}");
            assert!(!stored.contains(&spelling), "stored: {spelling}");
            assert!(
                !calendar_requests.contains(&spelling),
                "sent to the calendar server: {spelling}"
            );
        }
    }
    // The Keychain is where they are: the account's live refresh token and the client's secret.
    assert_eq!(
        bench.secrets.all(),
        [
            (
                secret_id(&bench.account.id),
                oauth.live_refresh_tokens()[0].clone()
            ),
            (client_secret_id(CLIENT_ID), CLIENT_SECRET.to_string()),
        ]
        .into()
    );
}
