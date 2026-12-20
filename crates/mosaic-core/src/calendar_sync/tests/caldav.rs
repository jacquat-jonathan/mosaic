//! The CalDAV client against servers that behave like the real ones differ: discovery, listing,
//! the ways of asking what changed, and what happens when the server or the network fails.

use super::fixtures::{on_day, values};
use super::{Bench, PASSWORD, USER, actions, assert_writes_conditional, block_on, connect, timed};
use crate::calendar_subscriptions::SecretStore;
use crate::calendar_sync::caldav::{self as dav, CalDavConfig, candidates};
use crate::calendar_sync::engine::SyncEngine;
use crate::calendar_sync::testing::{
    FakeCalDav, Fault, HOST, MemorySecrets, OTHER_SITE_HOST, PARTITION_HOST, PutEtag, Recorded,
};
use crate::calendar_sync::{
    AskedBy, NoSecret, PERSON_AFTER_BUSY, ProviderError, SyncMode, SyncOutcome, secret_id,
};
use crate::planner::{PlannerService, SyncAccountStatus, SyncAction};
use chrono::Duration;

/// What a request asks for, in a word.
fn kind(request: &Recorded) -> &'static str {
    match request.method.as_str() {
        "REPORT" if request.body.contains("sync-collection") => "sync",
        "REPORT" if request.body.contains("calendar-multiget") => "multiget",
        "REPORT" if request.body.contains("calendar-query") => "query",
        "PROPFIND" if request.body.contains("getetag") => "listing",
        "PROPFIND" if request.body.contains("getctag") => "ctag",
        "PROPFIND" if request.body.contains("resourcetype") => "calendars",
        "PROPFIND" => "discovery",
        "PUT" => "put",
        "DELETE" => "delete",
        "GET" => "get",
        _ => "other",
    }
}

fn kinds(requests: &[Recorded]) -> Vec<&'static str> {
    requests.iter().map(kind).collect()
}

/// How many events a request asks to download.
fn asked(request: &Recorded) -> usize {
    request.body.matches("<d:href>").count()
}

fn fill(server: &FakeCalDav, count: u32) {
    for index in 0..count {
        server.put(
            "work",
            &format!("e{index:03}.ics"),
            &on_day(
                &format!("e{index:03}"),
                &format!("Event {index:03}"),
                1 + index % 28,
            ),
        );
    }
}

#[test]
fn what_a_person_types_becomes_the_addresses_to_try() {
    let tried = |entered: &str| -> Vec<String> {
        candidates(entered, false)
            .unwrap()
            .0
            .iter()
            .map(ToString::to_string)
            .collect()
    };
    // A bare host: the well-known address first.
    assert_eq!(
        tried("caldav.icloud.com"),
        [
            "https://caldav.icloud.com/.well-known/caldav",
            "https://caldav.icloud.com/"
        ]
    );
    assert_eq!(
        tried(" https://caldav.fastmail.com/ "),
        tried("caldav.fastmail.com")
    );
    // An e-mail address: its domain.
    assert_eq!(
        tried("someone@fastmail.com"),
        [
            "https://fastmail.com/.well-known/caldav",
            "https://fastmail.com/"
        ]
    );
    // A full address (Nextcloud's): that address first.
    assert_eq!(
        tried("https://cloud.example.org/remote.php/dav"),
        [
            "https://cloud.example.org/remote.php/dav",
            "https://cloud.example.org/.well-known/caldav"
        ]
    );
    for refused in [
        "",
        "   ",
        "http://caldav.example.org/",
        "https://user:secret@caldav.example.org/",
        "https://user@caldav.example.org/",
        "ftp://caldav.example.org/",
        "https://",
    ] {
        assert!(candidates(refused, false).is_err(), "{refused:?}");
    }
    // Plain HTTP only exists for the test server.
    assert!(candidates("http://caldav.example.test:8080/", true).is_ok());
    let error = candidates("https://user:secret@caldav.example.org/", false).unwrap_err();
    assert!(!error.to_string().contains("secret"), "{error}");
}

#[test]
fn connecting_finds_the_calendars_and_sends_the_password_only_where_it_was_asked_for() {
    let server = FakeCalDav::start(USER, PASSWORD);
    server.add_calendar("work", "Work");
    let planner = PlannerService::new(None);
    let secrets = MemorySecrets::default();
    let (account, calendars) = connect(&server, &planner, &secrets, &server.url(HOST)).unwrap();
    let requests = server.requests();
    // The address is tried without credentials first; the password follows a 401.
    assert_eq!(requests[0].path, "/.well-known/caldav");
    assert_eq!(requests[0].header("authorization"), None);
    assert_eq!(requests[1].path, "/dav/");
    assert_eq!(requests[1].header("authorization"), None);
    assert!(
        requests[2..]
            .iter()
            .all(|request| request.header("authorization").is_some())
    );
    assert!(
        requests
            .iter()
            .all(|request| request.path != "/.well-known/caldav"
                || request.header("authorization").is_none())
    );

    let config = CalDavConfig::of(&account).unwrap();
    assert_eq!(
        config.home,
        format!("{}/dav/calendars/user%40example.test/", server.url(HOST))
    );
    assert_eq!(config.username, USER);
    assert_eq!(config.default_timezone, "Europe/Zurich");
    // Every address the server says is this person's: an organizer can be named by any of them.
    assert_eq!(config.own_addresses, ["/dav/principals/user/", USER]);
    assert_eq!(account.status, SyncAccountStatus::Active);
    // The password is in the secret store and nowhere in the account.
    assert_eq!(secrets.all().values().collect::<Vec<_>>(), [PASSWORD]);
    assert!(!format!("{account:?}").contains(PASSWORD));
    // Nothing is imported by connecting: every calendar starts switched off.
    assert_eq!(calendars.len(), 1);
    assert_eq!(calendars[0].name, "Work");
    assert!(!calendars[0].enabled);
    assert_eq!(
        calendars[0].remote_id,
        "/dav/calendars/user%40example.test/work/"
    );
    assert!(planner.events(true, true).unwrap().is_empty());
}

#[test]
fn a_calendar_home_on_another_host_of_the_same_site_is_used() {
    // iCloud answers on caldav.icloud.com and keeps the calendars on pNN-caldav.icloud.com.
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.home_host = Some(PARTITION_HOST.into()));
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    });
    let config = CalDavConfig::of(&bench.account).unwrap();
    assert!(
        config.home.starts_with(&bench.server.url(PARTITION_HOST)),
        "{}",
        config.home
    );
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha"]);
    let requests = bench.server.requests();
    assert!(!requests.is_empty());
    assert!(
        requests
            .iter()
            .all(|request| request.host.starts_with(PARTITION_HOST)),
        "{:?}",
        requests
            .iter()
            .map(|request| &request.host)
            .collect::<Vec<_>>()
    );
    let id = bench.event("Alpha").id;
    bench.retitle(&id, "Alpha 2");
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha 2"]);
}

#[test]
fn a_well_known_address_that_redirects_to_another_host_of_the_site_is_followed() {
    let server = FakeCalDav::start(USER, PASSWORD);
    server.add_calendar("work", "Work");
    let partition = server.url(PARTITION_HOST);
    server.quirks(|quirks| quirks.well_known = Some(format!("{partition}/dav/")));
    let planner = PlannerService::new(None);
    let secrets = MemorySecrets::default();
    let (account, calendars) = connect(&server, &planner, &secrets, &server.url(HOST)).unwrap();
    assert_eq!(calendars.len(), 1);
    assert!(
        CalDavConfig::of(&account)
            .unwrap()
            .home
            .starts_with(&partition)
    );
    // The redirect itself carried no password: it was followed before any was sent.
    let requests = server.requests();
    assert!(requests[0].host.starts_with(HOST));
    assert_eq!(requests[0].header("authorization"), None);
    assert!(requests[1].host.starts_with(PARTITION_HOST));
    assert_eq!(requests[1].header("authorization"), None);
}

#[test]
fn a_server_that_points_to_another_site_gets_neither_the_password_nor_an_account() {
    for elsewhere in ["home", "well-known"] {
        let server = FakeCalDav::start(USER, PASSWORD);
        server.add_calendar("work", "Work");
        let other = server.url(OTHER_SITE_HOST);
        server.quirks(|quirks| match elsewhere {
            "home" => quirks.home_host = Some(OTHER_SITE_HOST.into()),
            _ => quirks.well_known = Some(format!("{other}/dav/")),
        });
        let planner = PlannerService::new(None);
        let secrets = MemorySecrets::default();
        let error = connect(&server, &planner, &secrets, &server.url(HOST))
            .unwrap_err()
            .to_string();
        if elsewhere == "home" {
            assert!(error.contains("different site"), "{error}");
        }
        assert!(!error.contains(PASSWORD), "{error}");
        for request in server.requests() {
            assert!(
                !request.host.starts_with(OTHER_SITE_HOST),
                "{elsewhere}: a request went to the other site: {} {}",
                request.method,
                request.path
            );
        }
        assert!(planner.sync_accounts().unwrap().is_empty(), "{elsewhere}");
        assert!(secrets.all().is_empty(), "{elsewhere}");
    }
}

#[test]
fn an_address_with_a_password_in_it_or_a_wrong_password_connects_nothing() {
    let server = FakeCalDav::start(USER, PASSWORD);
    server.add_calendar("work", "Work");
    let planner = PlannerService::new(None);
    let secrets = MemorySecrets::default();
    let with_userinfo = format!("http://someone:hunter2@{HOST}:{}/", server.port());
    let error = connect(&server, &planner, &secrets, &with_userinfo)
        .unwrap_err()
        .to_string();
    assert!(
        error.contains("must not contain a user name or password"),
        "{error}"
    );
    assert!(!error.contains("hunter2"), "{error}");
    assert!(
        server.requests().is_empty(),
        "nothing is sent to such an address"
    );

    server.set_password("another password");
    let error = connect(&server, &planner, &secrets, &server.url(HOST))
        .unwrap_err()
        .to_string();
    assert!(!error.contains(PASSWORD), "{error}");
    assert!(planner.sync_accounts().unwrap().is_empty());
    assert!(secrets.all().is_empty());
}

#[test]
fn only_calendars_for_events_are_offered_with_their_name_colour_and_rights() {
    let bench = Bench::with(|server| {
        server.add_calendar("home", "Home & family");
        server.calendar("home", |calendar| calendar.color = Some("#FF2968FF".into()));
        server.add_calendar("tasks", "Reminders");
        server.calendar("tasks", |calendar| {
            calendar.components = vec!["VTODO".into()]
        });
        server.add_calendar("both", "Mixed");
        server.calendar("both", |calendar| {
            calendar.components = vec!["VTODO".into(), "VEVENT".into()];
        });
        server.add_calendar("team", "Team (shared)");
        server.calendar("team", |calendar| calendar.read_only = true);
    });
    let calendars = bench
        .planner
        .sync_calendars(Some(&bench.account.id))
        .unwrap();
    let names: Vec<&str> = calendars
        .iter()
        .map(|calendar| calendar.name.as_str())
        .collect();
    assert_eq!(names, ["Home & family", "Mixed", "Team (shared)", "Work"]);
    assert_eq!(bench.calendar("home").color.as_deref(), Some("#FF2968"));
    assert_eq!(bench.calendar("work").color, None);
    assert!(bench.calendar("team").server_read_only);
    assert!(!bench.calendar("home").server_read_only);

    // Later: one calendar is renamed, one is gone, one is new.
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    bench
        .server
        .calendar("home", |calendar| calendar.name = "Home".into());
    bench.server.remove_calendar("work");
    bench.server.add_calendar("travel", "Travel");
    let report = bench.run(SyncMode::Apply);
    assert_eq!(report.outcome, SyncOutcome::Completed);
    assert_eq!(bench.calendar("home").name, "Home");
    assert!(
        !bench.calendar("travel").enabled,
        "a new calendar starts switched off"
    );
    let work = bench.calendar("work");
    assert!(work.missing);
    // Its events stay in Mosaic: a calendar the account stops listing deletes nothing.
    assert_eq!(bench.titles(), ["Alpha"]);
    assert!(bench.event("Alpha").trashed_at.is_none());
}

#[test]
fn a_large_calendar_arrives_in_batches_and_later_passes_fetch_only_what_changed() {
    let bench = Bench::with(|server| fill(server, 130));
    bench.server.take_requests();
    let report = bench.sync();
    assert_eq!(bench.events().len(), 130);
    assert_eq!(
        actions(&report)
            .iter()
            .filter(|(action, _)| *action == SyncAction::PullCreate)
            .count(),
        130
    );
    let requests = bench.server.take_requests();
    assert_eq!(
        kinds(&requests),
        ["calendars", "sync", "multiget", "multiget", "multiget"]
    );
    assert_eq!(
        requests[2..].iter().map(asked).collect::<Vec<_>>(),
        [50, 50, 30]
    );

    // Nothing changed: one question, no downloads.
    let report = bench.sync();
    assert!(actions(&report).is_empty());
    assert_eq!(kinds(&bench.server.take_requests()), ["calendars", "sync"]);

    // One changed, one added, one removed.
    bench
        .server
        .put("work", "e007.ics", &on_day("e007", "Event 007 moved", 9));
    bench
        .server
        .put("work", "new.ics", &on_day("new", "Brand new", 3));
    bench.server.remove("work", "e100.ics");
    let report = bench.sync();
    let mut seen = actions(&report);
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PullCreate, "Brand new".to_string()),
            (SyncAction::PullUpdate, "Event 007 moved".to_string()),
            (SyncAction::PullDelete, "Event 100".to_string()),
        ]
    );
    let requests = bench.server.take_requests();
    assert_eq!(kinds(&requests), ["calendars", "sync", "multiget"]);
    assert_eq!(asked(&requests[2]), 2);
    assert_eq!(bench.events().len(), 130);
    assert!(bench.event("Event 100").trashed_at.is_some());
}

#[test]
fn when_the_server_forgets_the_sync_position_everything_is_compared_and_nothing_is_lost() {
    let bench = Bench::with(|server| fill(server, 40));
    bench.sync();
    let mine = bench.event("Event 005").id;
    bench.retitle(&mine, "Event 005 (mine)");
    bench
        .server
        .put("work", "e007.ics", &on_day("e007", "Event 007 moved", 9));
    bench
        .server
        .put("work", "new.ics", &on_day("new", "Brand new", 3));
    bench.server.remove("work", "e030.ics");
    bench.server.invalidate_sync_tokens("work");
    bench.server.take_requests();
    let report = bench.sync();
    let requests = bench.server.take_requests();
    // The old position is refused, a fresh listing follows, and only what differs is downloaded.
    assert_eq!(
        kinds(&requests)[..4],
        ["calendars", "sync", "sync", "multiget"]
    );
    assert_eq!(asked(&requests[3]), 2);
    let mut seen = actions(&report);
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PullCreate, "Brand new".to_string()),
            (SyncAction::PushUpdate, "Event 005 (mine)".to_string()),
            (SyncAction::PullUpdate, "Event 007 moved".to_string()),
            (SyncAction::PullDelete, "Event 030".to_string()),
        ]
    );
    assert_eq!(bench.events().len(), 40);
    assert!(bench.event("Event 030").trashed_at.is_some());
    assert!(
        bench
            .remote_titles("work")
            .contains(&"Event 005 (mine)".to_string())
    );
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    // And the next pass is an ordinary small one again.
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(kinds(&bench.server.take_requests()), ["calendars", "sync"]);
}

#[test]
fn a_server_without_sync_reports_is_followed_by_its_ctag_and_etags() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.no_sync_collection = true);
        fill(server, 12);
    });
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.events().len(), 12);
    assert_eq!(
        kinds(&bench.server.take_requests()),
        ["calendars", "sync", "listing", "multiget"]
    );
    // Unchanged: the ctag says so, nothing is listed.
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(kinds(&bench.server.take_requests()), ["calendars", "ctag"]);

    bench
        .server
        .put("work", "e003.ics", &on_day("e003", "Event 003 moved", 9));
    bench.server.remove("work", "e004.ics");
    let report = bench.sync();
    let mut seen = actions(&report);
    seen.sort_by(|a, b| a.1.cmp(&b.1));
    assert_eq!(
        seen,
        [
            (SyncAction::PullUpdate, "Event 003 moved".to_string()),
            (SyncAction::PullDelete, "Event 004".to_string()),
        ]
    );
    let requests = bench.server.take_requests();
    assert_eq!(
        kinds(&requests),
        ["calendars", "ctag", "listing", "multiget"]
    );
    assert_eq!(asked(&requests[3]), 1);

    // Writing works the same, and Mosaic's own write isn't mistaken for someone else's.
    let created = bench.create_in(
        "work",
        timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    bench.sync();
    assert!(bench.remote_titles("work").contains(&"Mine".to_string()));
    let report = bench.sync();
    assert!(actions(&report).is_empty(), "{report:?}");
    assert_eq!(bench.by_id(&created.id).title, "Mine");
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
    assert_writes_conditional(&bench.server.requests());
}

#[test]
fn an_answer_that_comes_in_parts_is_read_to_the_end() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.sync_page = Some(7));
        fill(server, 20);
    });
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.events().len(), 20);
    let requests = bench.server.take_requests();
    assert_eq!(
        kinds(&requests),
        ["calendars", "sync", "sync", "sync", "multiget"]
    );
    // Later, in parts too.
    for index in 0..9 {
        bench.server.remove("work", &format!("e{index:03}.ics"));
        bench.server.put(
            "work",
            &format!("n{index}.ics"),
            &on_day(&format!("n{index}"), "New", 5),
        );
    }
    bench.server.remove("work", "n0.ics");
    bench.sync();
    assert_eq!(bench.events().len(), 19);
    assert_eq!(bench.server.names("work").len(), 19);
}

#[test]
fn full_addresses_and_differently_encoded_paths_name_the_same_events() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| {
            quirks.absolute_hrefs = true;
            quirks.mixed_encoding = true;
        });
        server.put("work", "a b@c.ics", &on_day("a", "Alpha", 2));
        server.put("work", "plain.ics", &on_day("p", "Plain", 3));
    });
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha", "Plain"]);
    // The same events again, never a second copy; the server changes its mind about encoding.
    bench.server.quirks(|quirks| quirks.mixed_encoding = false);
    bench.server.invalidate_sync_tokens("work");
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(bench.titles(), ["Alpha", "Plain"]);

    let id = bench.event("Alpha").id;
    bench.retitle(&id, "Alpha 2");
    bench.server.take_requests();
    bench.sync();
    let writes = bench.writes();
    assert_eq!(writes.len(), 1);
    assert_eq!(
        writes[0].path,
        "/dav/calendars/user%40example.test/work/a%20b%40c.ics"
    );
    assert_eq!(bench.server.names("work"), ["a b@c.ics", "plain.ics"]);
    assert_eq!(bench.remote_titles("work"), ["Alpha 2", "Plain"]);
    bench.server.remove("work", "a b@c.ics");
    bench.sync();
    assert_eq!(bench.titles(), ["Plain"]);
}

#[test]
fn an_event_that_vanishes_between_the_listing_and_the_download_is_simply_not_there() {
    for omits in [false, true] {
        let bench = Bench::with(|server| {
            server.quirks(|quirks| quirks.multiget_omits_missing = omits);
            fill(server, 5);
        });
        bench.server.before(|request, data| {
            if kind(request) == "multiget" {
                data.remove("work", "e002.ics");
            }
        });
        bench.sync();
        bench.server.clear_before();
        assert_eq!(bench.events().len(), 4, "omits: {omits}");
        assert!(!bench.titles().contains(&"Event 002".to_string()));
        assert!(actions(&bench.sync()).is_empty());
        assert_eq!(bench.events().len(), 4);
    }
}

#[test]
fn a_server_that_gives_no_usable_version_after_a_write_is_asked_for_it() {
    for put_etag in [PutEtag::Strong, PutEtag::Weak, PutEtag::Absent] {
        let bench = Bench::with(|server| server.quirks(|quirks| quirks.put_etag = put_etag));
        let event = bench.create_in(
            "work",
            timed(
                "Mine",
                "2026-05-04T08:00:00Z",
                "2026-05-04T09:00:00Z",
                "Europe/Zurich",
            ),
        );
        bench.sync();
        bench.retitle(&event.id, "Mine 2");
        bench.sync();
        bench.retitle(&event.id, "Mine 3");
        bench.server.take_requests();
        bench.sync();
        let writes = bench.writes();
        assert_eq!(writes.len(), 1, "{put_etag:?}");
        // The version sent is the one the server lists, never a weak one.
        let name = bench.server.names("work").remove(0);
        let current = writes[0].header("if-match").unwrap().to_string();
        assert!(current.starts_with('"'), "{put_etag:?}: {current}");
        assert_eq!(bench.remote_titles("work"), ["Mine 3"], "{put_etag:?}");
        assert_ne!(
            bench.server.data(|data| data.etag("work", &name)).unwrap(),
            current
        );
        assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
        assert!(!bench.planner.sync_has_outbound_work().unwrap());
        assert!(actions(&bench.sync()).is_empty());
    }
}

#[test]
fn a_server_that_stores_a_new_event_under_its_own_name_is_followed_there() {
    for announce in [true, false] {
        let bench = Bench::with(|server| {
            server.quirks(|quirks| {
                quirks.rename_on_create = true;
                quirks.announce_rename = announce;
            });
        });
        bench.sync();
        let event = bench.create_in(
            "work",
            timed(
                "Mine",
                "2026-05-04T08:00:00Z",
                "2026-05-04T09:00:00Z",
                "Europe/Zurich",
            ),
        );
        bench.sync();
        let names = bench.server.names("work");
        assert_eq!(names.len(), 1, "announce: {announce}");
        assert!(names[0].starts_with("server-"), "{names:?}");
        // Later passes don't create it again and don't take the renamed event for a new one.
        assert!(actions(&bench.sync()).is_empty(), "announce: {announce}");
        assert_eq!(bench.titles(), ["Mine"]);
        bench.retitle(&event.id, "Mine 2");
        bench.server.take_requests();
        bench.sync();
        let writes = bench.writes();
        assert_eq!(writes.len(), 1);
        assert!(writes[0].path.ends_with(&names[0]), "{}", writes[0].path);
        assert!(writes[0].header("if-match").is_some());
        assert_eq!(bench.server.names("work"), names);
        assert_eq!(bench.remote_titles("work"), ["Mine 2"]);
        assert_eq!(bench.titles(), ["Mine 2"]);
    }
}

#[test]
fn an_event_the_server_moves_to_another_address_stays_the_same_event() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.server.put("work", "b.ics", &on_day("b", "Beta", 3));
    bench.sync();
    let id = bench.event("Alpha").id;
    bench.server.data(|data| {
        let body = data.get("work", "a.ics").unwrap();
        data.remove("work", "a.ics");
        data.put("work", "renamed.ics", &body);
    });
    // The plan says nothing is deleted or added.
    let plan = bench.plan();
    assert!(
        !actions(&plan)
            .iter()
            .any(|(action, _)| matches!(action, SyncAction::PullDelete | SyncAction::PullCreate)),
        "{plan:?}"
    );
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha", "Beta"]);
    assert_eq!(bench.event("Alpha").id, id);
    assert!(bench.event("Alpha").trashed_at.is_none());
    bench.retitle(&id, "Alpha 2");
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.writes().len(), 1);
    assert_eq!(bench.remote_titles("work"), ["Alpha 2", "Beta"]);
    assert_eq!(bench.server.names("work").len(), 2);
}

#[test]
fn a_person_who_asks_skips_mosaics_own_wait_and_never_the_servers() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();

    // A failure with no word from the server about when: the wait is Mosaic's own.
    bench.server.fail_next(None, Fault::Status(503, None));
    let report = bench.run(SyncMode::Apply);
    assert!(matches!(report.outcome, SyncOutcome::Failed { .. }));
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(
        account.last_error.as_deref(),
        Some("the calendar server is busy")
    );
    assert!(!crate::calendar_sync::server_asked_to_wait(&account));
    // The timer's pass waits, and asks the server nothing.
    bench.server.take_requests();
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert!(bench.server.requests().is_empty());
    // The server said it is busy: a person's pass within a minute of that asks it nothing,
    // however often they click.
    for _ in 0..3 {
        assert!(matches!(
            bench.sync_now().outcome,
            SyncOutcome::Waiting { .. }
        ));
    }
    assert!(bench.server.requests().is_empty());
    // After that minute, a person's pass goes out. When it fails too, the failures are still
    // counted, and Mosaic's own wait grows.
    bench.clock.advance(PERSON_AFTER_BUSY);
    bench.server.fail_next(None, Fault::Status(503, None));
    assert!(matches!(
        bench.sync_now().outcome,
        SyncOutcome::Failed { .. }
    ));
    assert!(!bench.server.take_requests().is_empty());
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(account.failures, 2);
    // Its wait is Mosaic's own two minutes; a person's pass waits one of them.
    let until = chrono::DateTime::parse_from_rfc3339(account.backoff_until.as_deref().unwrap())
        .unwrap()
        .with_timezone(&chrono::Utc);
    assert_eq!(
        crate::calendar_sync::person_may_pass_at(&account),
        Some(until - Duration::minutes(2) + PERSON_AFTER_BUSY)
    );
    assert!(matches!(
        bench.sync_now().outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert!(bench.server.requests().is_empty());
    // A minute later the person's pass goes out, before Mosaic's own two minutes are over.
    bench.clock.advance(PERSON_AFTER_BUSY);
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert_eq!(bench.sync_now().outcome, SyncOutcome::Completed);
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!((account.failures, account.backoff_until), (0, None));
    // Any other failure does not hold a person's pass back at all.
    bench.server.fail_next(None, Fault::Status(500, None));
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Failed { .. }
    ));
    assert_eq!(
        crate::calendar_sync::person_may_pass_at(&bench.planner.sync_accounts().unwrap()[0]),
        None
    );
    assert_eq!(bench.sync_now().outcome, SyncOutcome::Completed);

    // The server says how long to stay away: nobody's pass is sent before that.
    bench
        .server
        .fail_next(None, Fault::Status(429, Some("7200".into())));
    let report = bench.run(SyncMode::Apply);
    let SyncOutcome::Failed { message, retry_at } = &report.outcome else {
        panic!("{report:?}");
    };
    assert_eq!(message, crate::calendar_sync::SERVER_ASKED_TO_WAIT);
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert!(crate::calendar_sync::server_asked_to_wait(&account));
    bench.server.take_requests();
    for minutes in [0, 60, 59] {
        bench.clock.advance(Duration::minutes(minutes));
        assert_eq!(
            bench.sync_now().outcome,
            SyncOutcome::Waiting {
                until: retry_at.clone().unwrap()
            }
        );
        assert!(matches!(
            bench.run(SyncMode::Apply).outcome,
            SyncOutcome::Waiting { .. }
        ));
    }
    assert!(bench.server.requests().is_empty());
    bench.clock.advance(Duration::minutes(2));
    assert_eq!(bench.sync_now().outcome, SyncOutcome::Completed);
    // A dry run is nobody's "Sync now": it waits like the timer's pass.
    bench.server.fail_next(None, Fault::Status(503, None));
    bench.run(SyncMode::Apply);
    assert!(matches!(
        bench.run(SyncMode::Plan).outcome,
        SyncOutcome::Waiting { .. }
    ));
}

#[test]
fn a_busy_server_is_left_alone_for_as_long_as_it_asks() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let id = bench.event("Alpha").id;
    bench.retitle(&id, "Alpha (mine)");

    bench
        .server
        .fail_next(Some("REPORT"), Fault::Status(429, Some("120".into())));
    let report = bench.run(SyncMode::Apply);
    let SyncOutcome::Failed { message, retry_at } = &report.outcome else {
        panic!("{report:?}");
    };
    assert!(
        message.contains("busy") || message.contains("later"),
        "{message}"
    );
    // Asked for two minutes: longer than the first wait Mosaic would choose itself.
    assert_eq!(
        retry_at.as_deref().map(|at| &at[..16]),
        Some("2026-03-01T09:02")
    );
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(account.status, SyncAccountStatus::Active);
    assert_eq!(account.failures, 1);

    // Until then nothing at all is sent.
    bench.server.take_requests();
    bench.clock.advance(Duration::seconds(100));
    assert!(matches!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::Waiting { .. }
    ));
    assert!(bench.server.requests().is_empty());
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);

    // A second failure in a row waits longer; an hour-long Retry-After is honoured as a date too.
    bench.clock.advance(Duration::seconds(30));
    bench.server.fail_next(None, Fault::Status(503, None));
    let report = bench.run(SyncMode::Apply);
    let SyncOutcome::Failed { retry_at, .. } = &report.outcome else {
        panic!("{report:?}");
    };
    assert_eq!(bench.planner.sync_accounts().unwrap()[0].failures, 2);
    assert_eq!(
        retry_at.as_deref().map(|at| &at[..16]),
        Some("2026-03-01T09:04")
    );
    bench.clock.advance(Duration::minutes(3));

    // Then the pass runs, the queued edit is sent once, and the count starts over.
    bench.server.take_requests();
    bench.sync();
    assert_eq!(bench.writes().len(), 1);
    assert_eq!(bench.remote_titles("work"), ["Alpha (mine)"]);
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(
        (account.failures, account.backoff_until, account.last_error),
        (0, None, None)
    );
}

/// A calendar of six events that was synced, after which one event changed on the server.
fn six_with_a_change(no_sync_collection: bool) -> Bench {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.no_sync_collection = no_sync_collection);
        fill(server, 6);
    });
    bench.sync();
    bench
        .server
        .put("work", "e001.ics", &on_day("e001", "Event 001 moved", 9));
    bench.server.take_requests();
    bench
}

#[test]
fn a_broken_or_cut_off_answer_never_reads_as_events_being_gone() {
    for no_sync_collection in [false, true] {
        // The requests of an undisturbed pass: each of them gets each kind of broken answer.
        let clean = six_with_a_change(no_sync_collection);
        clean.sync();
        let sequence = kinds(&clean.server.requests());
        for (position, what) in sequence.iter().enumerate() {
            for fault in [
                Fault::CutXml,
                Fault::EmptyMultistatus,
                Fault::Drop,
                Fault::Status(500, None),
                Fault::Status(404, None),
                Fault::Status(403, None),
            ] {
                let label = format!("{what} (request {position}) answered with {fault:?}");
                let bench = six_with_a_change(no_sync_collection);
                bench.server.fail_request(position, fault);
                let report = bench.run(SyncMode::Apply);
                assert_eq!(bench.events().len(), 6, "{label}: {report:?}");
                assert!(
                    bench
                        .events()
                        .iter()
                        .all(|event| event.trashed_at.is_none()),
                    "{label}: {report:?}"
                );
                assert_eq!(bench.server.names("work").len(), 6, "{label}");
                assert!(bench.writes().is_empty(), "{label}");
                // What went wrong is said, unless the pass could do its work anyway.
                let said = report.outcome != SyncOutcome::Completed
                    || report
                        .calendars
                        .iter()
                        .any(|calendar| calendar.error.is_some());
                let done = bench.titles().contains(&"Event 001 moved".to_string());
                assert!(said || done, "{label}: {report:?}");
                // Running again later finishes the job.
                bench.clock.advance(Duration::hours(7));
                let report = bench.run(SyncMode::Apply);
                assert!(
                    bench.titles().contains(&"Event 001 moved".to_string()),
                    "{label}: {report:?}"
                );
                assert_eq!(bench.events().len(), 6, "{label}");
                assert!(
                    bench
                        .events()
                        .iter()
                        .all(|event| event.trashed_at.is_none()),
                    "{label}"
                );
            }
        }
    }
}

#[test]
fn a_refused_password_pauses_the_account_and_keeps_what_was_waiting_to_be_sent() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let id = bench.event("Alpha").id;
    bench.retitle(&id, "Alpha (mine)");
    let new = bench.create_in(
        "work",
        timed(
            "New here",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );

    // The app-specific password was revoked.
    bench.server.set_password("a new app password");
    let report = bench.run(SyncMode::Apply);
    assert_eq!(report.outcome, SyncOutcome::NeedsCredentials);
    let account = bench.planner.sync_accounts().unwrap().remove(0);
    assert_eq!(account.status, SyncAccountStatus::NeedsCredentials);
    // Paused: later passes send nothing, so a wrong password isn't tried over and over.
    bench.server.take_requests();
    assert_eq!(
        bench.run(SyncMode::Apply).outcome,
        SyncOutcome::NeedsCredentials
    );
    assert!(bench.server.requests().is_empty());
    // The edits are still in Mosaic and still waiting.
    assert_eq!(bench.by_id(&id).title, "Alpha (mine)");
    assert!(bench.planner.sync_event_info(&id).unwrap().unwrap().pending);
    assert!(
        bench
            .planner
            .sync_event_info(&new.id)
            .unwrap()
            .unwrap()
            .pending
    );
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);
    // The pause is in the log, without the password.
    let log = format!("{:?}", bench.planner.sync_log(None, 50).unwrap());
    assert!(log.contains("password") || log.contains("sign"), "{log}");
    assert!(!log.contains(PASSWORD));

    // A wrong new password is not stored; the right one resumes the account.
    let update = |password: &str| {
        block_on(dav::update_password(
            &bench.planner,
            &bench.secrets,
            bench.server.network(),
            &bench.account.id,
            password,
        ))
    };
    let error = update("not it either").unwrap_err().to_string();
    assert!(!error.contains("not it either"), "{error}");
    assert_eq!(bench.secrets.all().values().collect::<Vec<_>>(), [PASSWORD]);
    assert_eq!(
        update("a new app password").unwrap().status,
        SyncAccountStatus::Active
    );
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha (mine)", "New here"]);
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
}

#[test]
fn a_password_that_is_not_in_the_keychain_is_asked_for_again_with_no_request_and_no_wait() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let stored = || bench.planner.sync_accounts().unwrap().remove(0);
    let open = || {
        dav::open(&stored(), &bench.secrets, bench.server.network())
            .unwrap()
            .err()
    };
    let pass = || bench.pass_as_the_app(SyncMode::Apply, AskedBy::Schedule);
    assert_eq!(open(), None);

    // The vault was opened on another Mac, or the Keychain entry was removed.
    bench.secrets.delete(&secret_id(&bench.account.id));
    bench.server.take_requests();
    assert_eq!(open(), Some(NoSecret::Missing(dav::PASSWORD_MISSING)));
    // Looking is not recording: only a pass changes the account.
    assert_eq!(stored().status, SyncAccountStatus::Active);
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    let account = stored();
    assert_eq!(account.status, SyncAccountStatus::NeedsCredentials);
    assert_eq!(
        account.status_detail.as_deref(),
        Some(dav::PASSWORD_MISSING)
    );
    // Nothing was sent, so nothing failed: no failure is counted and no wait is set.
    assert!(bench.server.requests().is_empty());
    assert_eq!((account.failures, account.backoff_until), (0, None));
    let lines = || {
        bench
            .planner
            .sync_log(None, 50)
            .unwrap()
            .iter()
            .filter(|entry| entry.detail.as_deref() == Some(dav::PASSWORD_MISSING))
            .count()
    };
    assert_eq!(lines(), 1);
    // Later passes say the same once more to nobody: the account already waits.
    assert_eq!(pass().outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(lines(), 1);
    assert!(bench.server.requests().is_empty());

    // The password entered again: the account is the same one, and nothing is imported twice.
    block_on(dav::update_password(
        &bench.planner,
        &bench.secrets,
        bench.server.network(),
        &bench.account.id,
        PASSWORD,
    ))
    .unwrap();
    assert_eq!(stored().status, SyncAccountStatus::Active);
    bench.sync();
    assert_eq!(bench.titles(), ["Alpha"]);
    assert_eq!(bench.remote_titles("work"), ["Alpha"]);

    // An account that is switched off stays switched off, whatever the Keychain holds.
    bench
        .planner
        .sync_set_account_status(&bench.account.id, SyncAccountStatus::Disabled, None)
        .unwrap();
    bench.secrets.delete(&secret_id(&bench.account.id));
    assert_eq!(pass().outcome, SyncOutcome::Disabled);
    assert_eq!(stored().status, SyncAccountStatus::Disabled);
}

#[test]
fn a_keychain_that_cant_be_read_fails_the_pass_and_leaves_the_account_as_it_is() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let stored = || bench.planner.sync_accounts().unwrap().remove(0);
    // Locked after the Mac woke, the unlock prompt cancelled, `security` not started: the
    // password is still there, the read fails.
    bench.secrets.fail_reads(true);
    bench.server.take_requests();
    assert_eq!(
        dav::open(&stored(), &bench.secrets, bench.server.network())
            .unwrap()
            .err(),
        Some(NoSecret::Unreadable)
    );
    let report = bench.pass_as_the_app(SyncMode::Apply, AskedBy::Schedule);
    let keychain = ProviderError::Keychain.to_string();
    assert!(
        matches!(&report.outcome, SyncOutcome::Failed { message, retry_at: Some(_) } if *message == keychain),
        "{report:?}"
    );
    let account = stored();
    // Not a sign-in to ask for again: the account still syncs, after the usual wait.
    assert_eq!(account.status, SyncAccountStatus::Active);
    assert_eq!(account.status_detail, None);
    assert_eq!(account.failures, 1);
    assert!(account.backoff_until.is_some());
    assert_eq!(account.last_error.as_deref(), Some(keychain.as_str()));
    assert!(bench.server.requests().is_empty());
    // Within the wait, the timer's pass waits; the next one after it works.
    assert!(matches!(
        bench
            .pass_as_the_app(SyncMode::Apply, AskedBy::Schedule)
            .outcome,
        SyncOutcome::Waiting { .. }
    ));
    bench.secrets.fail_reads(false);
    bench.clock.advance(Duration::minutes(2));
    assert_eq!(
        bench
            .pass_as_the_app(SyncMode::Apply, AskedBy::Schedule)
            .outcome,
        SyncOutcome::Completed
    );
    let account = stored();
    assert_eq!(
        (account.status, account.failures, account.last_error),
        (SyncAccountStatus::Active, 0, None)
    );
}

#[test]
fn an_account_that_waited_for_a_missing_password_syncs_again_once_it_is_back() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let stored = || bench.planner.sync_accounts().unwrap().remove(0);
    let saved = bench.secrets.get(&secret_id(&bench.account.id)).unwrap();
    bench.secrets.delete(&secret_id(&bench.account.id));
    let pass = |mode| bench.pass_as_the_app(mode, AskedBy::Schedule);
    assert_eq!(pass(SyncMode::Apply).outcome, SyncOutcome::NeedsCredentials);
    assert!(super::super::waits_for_missing_secret(&stored()));
    // A sign-in the server refused is not this: it needs the person.
    let refused = {
        let mut account = stored();
        account.status_detail = Some("the calendar server refused the sign-in".into());
        account
    };
    assert!(!super::super::waits_for_missing_secret(&refused));

    // The entry is back (the Keychain restored from a backup, say).
    bench
        .secrets
        .set(&secret_id(&bench.account.id), &saved)
        .unwrap();
    // A dry run records nothing, and so doesn't bring the account back either.
    assert_eq!(pass(SyncMode::Plan).outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(stored().status, SyncAccountStatus::NeedsCredentials);
    bench.server.put("work", "b.ics", &on_day("b", "Beta", 3));
    assert_eq!(pass(SyncMode::Apply).outcome, SyncOutcome::Completed);
    let account = stored();
    assert_eq!(
        (account.status, account.status_detail),
        (SyncAccountStatus::Active, None)
    );
    assert_eq!(bench.titles(), ["Alpha", "Beta"]);
    assert!(
        bench
            .planner
            .sync_log(None, 50)
            .unwrap()
            .iter()
            .any(|entry| entry.detail.as_deref()
                == Some("the account's sign-in is in this Mac's Keychain again"))
    );

    // An account whose server refused the sign-in stays waiting, whatever the Keychain holds.
    bench
        .planner
        .sync_set_account_status(
            &bench.account.id,
            SyncAccountStatus::NeedsCredentials,
            Some("the calendar server refused the sign-in"),
        )
        .unwrap();
    assert_eq!(pass(SyncMode::Apply).outcome, SyncOutcome::NeedsCredentials);
    assert_eq!(stored().status, SyncAccountStatus::NeedsCredentials);
}

#[test]
fn a_dry_run_records_nothing_about_a_password_that_is_missing_or_cant_be_read() {
    let bench = Bench::new();
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    let stored = || bench.planner.sync_accounts().unwrap().remove(0);
    let log = || bench.planner.sync_log(None, 100).unwrap().len();
    let id = secret_id(&bench.account.id);
    let saved = bench.secrets.get(&id).unwrap();
    let before = (stored(), log());
    bench.server.take_requests();
    // Missing: a dry run says the password is needed and writes nothing.
    bench.secrets.delete(&id);
    let dry = bench.pass_as_the_app(SyncMode::Plan, AskedBy::Schedule);
    assert_eq!(
        (dry.dry_run, dry.outcome),
        (true, SyncOutcome::NeedsCredentials)
    );
    assert_eq!((stored(), log()), before);
    // Unreadable: it says so, and counts no failure and sets no wait.
    bench.secrets.set(&id, &saved).unwrap();
    bench.secrets.fail_reads(true);
    let dry = bench.pass_as_the_app(SyncMode::Plan, AskedBy::Schedule);
    assert!(
        matches!(&dry.outcome, SyncOutcome::Failed { retry_at: None, .. }),
        "{dry:?}"
    );
    assert_eq!((stored(), log()), before);
    assert!(bench.server.requests().is_empty());
}

#[test]
fn a_sign_in_refused_while_listing_calendars_also_pauses_the_account() {
    let bench = Bench::new();
    bench.server.set_password("changed");
    let provider = bench.provider();
    let engine = SyncEngine::new(&bench.planner, &provider);
    let error = block_on(engine.refresh_calendars(&bench.account.id))
        .unwrap_err()
        .to_string();
    assert!(!error.contains(PASSWORD), "{error}");
    assert_eq!(
        bench.planner.sync_accounts().unwrap()[0].status,
        SyncAccountStatus::NeedsCredentials
    );
}

#[test]
fn one_enormous_event_does_not_stop_the_rest_of_the_calendar() {
    let bench = Bench::with(|server| {
        fill(server, 3);
        let huge = on_day("huge", "Huge", 4).replace(
            "END:VEVENT",
            &format!("DESCRIPTION:{}\r\nEND:VEVENT", "x".repeat(11 * 1024 * 1024)),
        );
        server.put("work", "huge.ics", &huge);
    });
    let report = bench.sync();
    assert_eq!(
        bench.titles(),
        ["Event 000", "Event 001", "Event 002"],
        "{report:?}"
    );
    // It stays on the server untouched, and isn't asked for again while it doesn't change.
    bench.server.take_requests();
    bench.sync();
    assert_eq!(kinds(&bench.server.take_requests()), ["calendars", "sync"]);
    assert_eq!(bench.server.names("work").len(), 4);
    assert!(values(&bench.server.get("work", "e000.ics").unwrap(), "SUMMARY") == ["Event 000"]);
}

/// The same bytes as the `Authorization` header carries.
fn base64(input: &str) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::new();
    for chunk in input.as_bytes().chunks(3) {
        let bytes = [
            chunk[0],
            chunk.get(1).copied().unwrap_or(0),
            chunk.get(2).copied().unwrap_or(0),
        ];
        let value = u32::from(bytes[0]) << 16 | u32::from(bytes[1]) << 8 | u32::from(bytes[2]);
        for index in 0..4 {
            if index <= chunk.len() {
                output.push(TABLE[(value >> (18 - 6 * index) & 63) as usize] as char);
            } else {
                output.push('=');
            }
        }
    }
    output
}

#[test]
fn the_password_is_in_the_secret_store_and_nowhere_else() {
    let bench = Bench::on_disk();
    let mut said = String::new();
    let mut note = |text: String| said.push_str(&text);
    fill(&bench.server, 4);
    note(format!("{:?}", bench.sync()));
    let id = bench.event("Event 001").id;
    bench.retitle(&id, "Event 001 (mine)");
    bench
        .server
        .put("work", "e001.ics", &on_day("e001", "Event 001 (theirs)", 9));
    note(format!("{:?}", bench.plan()));
    note(format!("{:?}", bench.sync()));
    let other = bench.event("Event 002").id;
    bench.retitle(&other, "Event 002 (mine)");
    // Every kind of failure, each of which is reported somewhere.
    for fault in [
        Fault::Status(429, Some("1".into())),
        Fault::Status(500, None),
        Fault::Status(403, None),
        Fault::CutXml,
        Fault::Drop,
    ] {
        bench.server.fail_next(None, fault);
        note(format!("{:?}", bench.run(SyncMode::Apply)));
        bench.clock.advance(Duration::hours(7));
    }
    bench
        .server
        .fail_next(Some("PUT"), Fault::Status(403, None));
    note(format!("{:?}", bench.run(SyncMode::Apply)));
    bench.server.set_password("revoked");
    bench.clock.advance(Duration::hours(7));
    note(format!("{:?}", bench.run(SyncMode::Apply)));
    let provider = bench.provider();
    note(format!("{provider:?}"));
    let engine = SyncEngine::new(&bench.planner, &provider);
    note(format!(
        "{:?}",
        block_on(engine.refresh_calendars(&bench.account.id))
    ));
    note(format!(
        "{:?}",
        connect(
            &bench.server,
            &PlannerService::new(None),
            &MemorySecrets::default(),
            &bench.server.url(HOST)
        )
    ));
    note(format!(
        "{:?}",
        dav::ConnectRequest {
            name: "n".into(),
            server: "s".into(),
            username: USER.into(),
            password: PASSWORD.into(),
            default_timezone: "UTC".into(),
        }
    ));
    note(format!("{:?}", dav::BasicAuth::new(USER, PASSWORD)));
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
    assert!(said.len() > 2_000);
    assert!(said.contains("Event 001"), "the scan looks at real output");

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

    let secrets = [
        PASSWORD.to_string(),
        base64(PASSWORD),
        base64(&format!("{USER}:{PASSWORD}")),
        "revoked".to_string(),
    ];
    for secret in &secrets[..3] {
        assert!(
            !said.contains(secret.as_str()),
            "a secret was said: {secret}"
        );
        assert!(
            !stored.contains(secret.as_str()),
            "a secret was stored: {secret}"
        );
    }
    // The secret store is where it is, under the account's id.
    assert_eq!(
        bench.secrets.all(),
        [(
            crate::calendar_sync::secret_id(&bench.account.id),
            PASSWORD.to_string()
        )]
        .into()
    );
}

#[test]
fn a_listing_the_server_cut_short_never_reads_as_events_being_gone() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.no_sync_collection = true);
        fill(server, 100);
    });
    bench.sync();
    assert_eq!(bench.events().len(), 100);
    // From now on the server lists 92 events at most and says so on the calendar's own entry.
    // Eight missing events would be few enough to simply be deleted.
    bench
        .server
        .quirks(|quirks| quirks.listing_limit = Some(92));
    bench
        .server
        .put("work", "e000.ics", &on_day("e000", "Event 000 moved", 9));
    bench.server.take_requests();
    for _ in 0..2 {
        let report = bench.run(SyncMode::Apply);
        assert!(
            report.outcome != SyncOutcome::Completed
                || report
                    .calendars
                    .iter()
                    .any(|calendar| calendar.error.is_some()),
            "{report:?}"
        );
        assert_eq!(bench.events().len(), 100, "{report:?}");
        assert!(actions(&report).is_empty(), "{report:?}");
        bench.clock.advance(Duration::hours(7));
    }
    assert!(kinds(&bench.server.requests()).contains(&"listing"));
    assert!(bench.writes().is_empty());
    assert!(
        bench
            .planner
            .events(true, true)
            .unwrap()
            .iter()
            .all(|event| event.trashed_at.is_none())
    );
    // Once the server lists everything again, the pass does its work.
    bench.server.quirks(|quirks| quirks.listing_limit = None);
    bench.sync();
    assert_eq!(bench.events().len(), 100);
    assert!(bench.titles().contains(&"Event 000 moved".to_string()));

    // A calendar's very first listing is no different: nothing is taken from a part of it.
    let bench = Bench::with(|server| {
        server.quirks(|quirks| {
            quirks.no_sync_collection = true;
            quirks.listing_limit = Some(5);
        });
        fill(server, 9);
    });
    let report = bench.run(SyncMode::Apply);
    assert!(
        report
            .calendars
            .iter()
            .all(|calendar| calendar.error.is_some())
            || report.outcome != SyncOutcome::Completed
    );
    bench.server.quirks(|quirks| quirks.listing_limit = None);
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(bench.events().len(), 9);
}

/// A pass in which the client holds only `budget` bytes of event text per answer.
fn pass_within(bench: &Bench, budget: usize, mode: SyncMode) -> crate::calendar_sync::SyncReport {
    let provider = bench.provider().with_download_budget(budget);
    let engine = SyncEngine::new(&bench.planner, &provider).with_clock(&bench.clock);
    block_on(engine.sync_account(&bench.account.id, mode)).unwrap()
}

#[test]
fn a_calendar_too_large_to_hold_at_once_arrives_in_parts() {
    for no_sync_collection in [false, true] {
        let label = format!("without sync reports: {no_sync_collection}");
        let bench = Bench::with(|server| {
            server.quirks(|quirks| quirks.no_sync_collection = no_sync_collection);
            fill(server, 130);
        });
        // Room for a fraction of the calendar. A dry run goes through every part, shows all
        // of it and keeps nothing.
        let shown = actions(&pass_within(&bench, 4_000, SyncMode::Plan)).len();
        assert_eq!(shown, 130, "{label}");
        assert!(bench.events().is_empty(), "{label}");
        assert_eq!(
            bench
                .server
                .take_requests()
                .iter()
                .map(asked)
                .sum::<usize>(),
            130,
            "{label}: the dry run downloaded each event once"
        );
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert_eq!(
            report.outcome,
            SyncOutcome::Completed,
            "{label}: {report:?}"
        );
        assert_eq!(report.calendars[0].error, None, "{label}");
        assert_eq!(bench.events().len(), 130, "{label}");
        let requests = bench.server.take_requests();
        let downloads = requests
            .iter()
            .filter(|request| kind(request) == "multiget")
            .count();
        assert_eq!(downloads, 3, "{label}: {:?}", kinds(&requests));
        // Every event was downloaded once.
        assert_eq!(requests.iter().map(asked).sum::<usize>(), 130, "{label}");
        // Then there is nothing left to do.
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert!(actions(&report).is_empty(), "{label}: {report:?}");
        assert!(
            !kinds(&bench.server.take_requests()).contains(&"multiget"),
            "{label}"
        );

        // Many changes and a few deletions at once: the deletions are taken when the last part
        // is in, never from a part.
        for index in 0..120 {
            bench.server.put(
                "work",
                &format!("e{index:03}.ics"),
                &on_day(
                    &format!("e{index:03}"),
                    &format!("Changed {index:03}"),
                    1 + index % 28,
                ),
            );
        }
        for index in 125..128 {
            bench.server.remove("work", &format!("e{index:03}.ics"));
        }
        // A dry run shows all of it too, the deletions included, and changes nothing.
        let planned = actions(&pass_within(&bench, 4_000, SyncMode::Plan));
        let count = |action| planned.iter().filter(|(done, _)| *done == action).count();
        assert_eq!(
            (count(SyncAction::PullUpdate), count(SyncAction::PullDelete)),
            (120, 3),
            "{label}: {planned:?}"
        );
        assert_eq!(bench.events().len(), 130, "{label}");
        assert!(
            !bench
                .titles()
                .iter()
                .any(|title| title.starts_with("Changed"))
        );
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert_eq!(
            report.outcome,
            SyncOutcome::Completed,
            "{label}: {report:?}"
        );
        assert_eq!(bench.events().len(), 127, "{label}");
        assert_eq!(
            bench
                .titles()
                .iter()
                .filter(|title| title.starts_with("Changed"))
                .count(),
            120,
            "{label}"
        );
        assert!(
            actions(&pass_within(&bench, 4_000, SyncMode::Apply)).is_empty(),
            "{label}"
        );
        assert!(bench.writes().is_empty(), "{label}");
    }
}

#[test]
fn a_pass_stopped_between_two_parts_of_a_large_calendar_is_finished_by_the_next() {
    for stop_at in [1, 2, 40, 52, 53, 110, 132] {
        let bench = Bench::with(|server| fill(server, 130));
        let provider = bench.provider().with_download_budget(4_000);
        let seen = std::sync::atomic::AtomicUsize::new(0);
        let interrupt = |_: crate::calendar_sync::engine::SyncStep| {
            seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == stop_at
        };
        let engine = SyncEngine::new(&bench.planner, &provider)
            .with_clock(&bench.clock)
            .with_interrupt(&interrupt);
        assert!(
            block_on(engine.sync_account(&bench.account.id, SyncMode::Apply)).is_err(),
            "stopped at {stop_at}"
        );
        let stored = bench.events().len();
        assert!(stored < 130, "stopped at {stop_at}");
        bench.server.take_requests();
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
        let mut titles = bench.titles();
        assert_eq!(titles.len(), 130, "stopped at {stop_at}");
        titles.dedup();
        assert_eq!(
            titles.len(),
            130,
            "stopped at {stop_at}: an event came twice"
        );
        // What the stopped pass had stored was not downloaded again.
        let again: usize = bench.server.take_requests().iter().map(asked).sum();
        assert_eq!(again, 130 - stored, "stopped at {stop_at}");
        assert!(actions(&pass_within(&bench, 4_000, SyncMode::Apply)).is_empty());
    }
}

#[test]
fn an_event_whose_name_has_an_encoded_slash_is_found_under_that_name() {
    for no_sync_collection in [false, true] {
        let label = format!("without sync reports: {no_sync_collection}");
        let bench = Bench::with(|server| {
            server.quirks(|quirks| quirks.no_sync_collection = no_sync_collection);
            server.put("work", "team/a.ics", &on_day("a", "Alpha", 2));
            server.put("work", "b.ics", &on_day("b", "Beta", 3));
        });
        bench.sync();
        assert_eq!(bench.titles(), ["Alpha", "Beta"], "{label}");
        // Seen again, also when everything is compared: it is there, not gone.
        assert!(actions(&bench.sync()).is_empty(), "{label}");
        bench.server.invalidate_sync_tokens("work");
        bench
            .server
            .put("work", "b.ics", &on_day("b", "Beta moved", 4));
        bench.sync();
        assert_eq!(bench.titles(), ["Alpha", "Beta moved"], "{label}");
        // Changes go both ways under that name.
        bench
            .server
            .put("work", "team/a.ics", &on_day("a", "Alpha moved", 5));
        bench.sync();
        let id = bench.event("Alpha moved").id;
        bench.retitle(&id, "Alpha (mine)");
        bench.server.take_requests();
        bench.sync();
        let writes = bench.writes();
        assert_eq!(writes.len(), 1, "{label}");
        assert!(
            writes[0].path.ends_with("/work/team%2Fa.ics"),
            "{label}: {}",
            writes[0].path
        );
        assert_eq!(
            values(&bench.server.get("work", "team/a.ics").unwrap(), "SUMMARY"),
            ["Alpha (mine)"],
            "{label}"
        );
        bench.trash(&id);
        bench.sync();
        assert_eq!(bench.server.names("work"), ["b.ics"], "{label}");
        assert_writes_conditional(&bench.writes());
    }
}

#[test]
fn another_event_whose_identity_contains_ours_is_not_taken_for_ours() {
    let bench = Bench::with(|server| {
        // The server stores new events under its own names and doesn't say which.
        server.quirks(|quirks| quirks.rename_on_create = true);
    });
    bench.sync();
    let mine = bench.create_in(
        "work",
        timed(
            "Mine",
            "2026-05-04T08:00:00Z",
            "2026-05-04T09:00:00Z",
            "Europe/Zurich",
        ),
    );
    // Someone else's event whose identity has ours inside it: a search for ours finds both,
    // this one first.
    let decoy = on_day(&format!("copy-of-mosaic-{}@local-2", mine.id), "Decoy", 6);
    bench.server.put("work", "aaa.ics", &decoy);
    bench.sync();
    assert_eq!(bench.titles(), ["Decoy", "Mine"]);
    let mut names = bench.server.names("work");
    names.retain(|name| name != "aaa.ics");
    assert_eq!(names.len(), 1);
    assert!(names[0].starts_with("server-"), "{names:?}");
    assert!(actions(&bench.sync()).is_empty());
    assert_eq!(bench.titles(), ["Decoy", "Mine"]);
    // A later change goes to our event; the other one is left exactly as it was.
    bench.retitle(&mine.id, "Mine 2");
    bench.server.take_requests();
    bench.sync();
    let writes = bench.writes();
    assert_eq!(writes.len(), 1);
    assert!(writes[0].path.ends_with(&names[0]), "{}", writes[0].path);
    assert_eq!(bench.server.get("work", "aaa.ics").unwrap(), decoy);
    assert_eq!(bench.remote_titles("work"), ["Decoy", "Mine 2"]);
    assert!(bench.planner.sync_conflicts(false).unwrap().is_empty());
}

#[test]
fn a_server_whose_versions_never_match_makes_its_events_read_only_instead_of_trying_forever() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.weak_etags = true);
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
        server.put("work", "b.ics", &on_day("b", "Beta", 3));
    });
    bench.sync();
    assert!(actions(&bench.sync()).is_empty());
    let (alpha, beta) = (bench.event("Alpha").id, bench.event("Beta").id);
    bench.retitle(&alpha, "Alpha (mine)");
    bench.trash(&beta);
    bench.server.take_requests();
    bench.sync();
    // One try each, refused although nothing changed on the server. The events are as the
    // server has them again, and what was done here is kept to look at.
    let writes = bench.writes();
    assert_eq!(writes.len(), 2, "{:?}", kinds(&writes));
    assert_writes_conditional(&writes);
    assert_eq!(bench.titles(), ["Alpha", "Beta"]);
    assert_eq!(bench.remote_titles("work"), ["Alpha", "Beta"]);
    for id in [&alpha, &beta] {
        let info = bench.planner.sync_event_info(id).unwrap().unwrap();
        assert_eq!(
            info.read_only,
            Some(crate::calendar_sync::ReadOnlyReason::ConditionalWritesRefused)
        );
        assert!(!info.pending);
    }
    let conflicts = bench.planner.sync_conflicts(false).unwrap();
    assert_eq!(conflicts.len(), 2, "{conflicts:#?}");
    assert!(
        conflicts
            .iter()
            .all(|conflict| conflict.kind == crate::planner::SyncConflictKind::ReadOnlyLocalChange)
    );
    assert!(
        conflicts
            .iter()
            .any(|conflict| conflict.local.master.title == "Alpha (mine)")
    );
    let log = bench.planner.sync_log(None, 20).unwrap();
    assert!(
        log.iter().any(|entry| entry.result == "failed"
            && entry
                .detail
                .as_deref()
                .is_some_and(|detail| detail.contains("read-only"))),
        "{log:#?}"
    );
    // Nothing is tried again, pass after pass, and a new edit is refused with the reason.
    assert!(!bench.planner.sync_has_outbound_work().unwrap());
    bench.server.take_requests();
    assert!(actions(&bench.sync()).is_empty());
    assert!(actions(&bench.sync()).is_empty());
    assert!(bench.writes().is_empty());
    let refused = bench
        .planner
        .update_event(&alpha, {
            let mut update = super::update_of(&bench.by_id(&alpha));
            update.title = "Again".into();
            update
        })
        .unwrap_err();
    assert!(
        refused.to_string().contains("safe kind of change"),
        "{refused}"
    );
    // Once the event has a new version that the server accepts, it can be changed again.
    bench.server.quirks(|quirks| quirks.weak_etags = false);
    bench.sync();
    assert!(
        bench
            .planner
            .sync_event_info(&alpha)
            .unwrap()
            .unwrap()
            .read_only
            .is_some()
    );
    bench.server.put("work", "a.ics", &on_day("a", "Alpha", 2));
    bench.sync();
    assert_eq!(
        bench
            .planner
            .sync_event_info(&alpha)
            .unwrap()
            .unwrap()
            .read_only,
        None
    );
    bench.retitle(&alpha, "Alpha 2");
    bench.sync();
    assert_eq!(bench.remote_titles("work"), ["Alpha 2", "Beta"]);
}

#[test]
fn an_event_the_calendar_already_holds_as_another_entry_is_not_created_at_every_pass() {
    // A local event was exported to a file and that file imported into the calendar with
    // another program: under the name Mosaic would use, or under another one on a server that
    // allows an identity once per calendar.
    for unique_uids in [false, true] {
        let label = format!("one identity per calendar: {unique_uids}");
        let bench = Bench::with(|server| {
            server.quirks(|quirks| quirks.unique_uids = unique_uids);
        });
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
        let name = if unique_uids {
            "imported.ics".to_string()
        } else {
            format!("{uid}.ics")
        };
        bench.server.put("work", &name, &on_day(&uid, "Dentist", 4));
        bench.sync();
        assert_eq!(bench.titles(), ["Dentist", "Dentist"], "{label}");
        bench
            .planner
            .sync_move_event_to_calendar(&local.id, &bench.calendar("work").id, None)
            .unwrap();
        bench.server.take_requests();
        bench.sync();
        // Asked once, refused, and settled: the event stays in Mosaic only.
        assert_eq!(bench.writes().len(), 1, "{label}");
        assert_eq!(bench.planner.sync_event_info(&local.id).unwrap(), None);
        assert!(!bench.planner.sync_has_outbound_work().unwrap(), "{label}");
        let log = bench.planner.sync_log(None, 10).unwrap();
        assert!(
            log.iter().any(|entry| entry.action == "push_create"
                && entry.result == "failed"
                && entry.event_id.as_deref() == Some(local.id.as_str())),
            "{label}: {log:#?}"
        );
        assert_eq!(bench.titles(), ["Dentist", "Dentist"], "{label}");
        assert_eq!(
            bench.server.names("work"),
            std::slice::from_ref(&name),
            "{label}"
        );
        bench.server.take_requests();
        assert!(actions(&bench.sync()).is_empty(), "{label}");
        assert!(bench.writes().is_empty(), "{label}");
        // Later edits of the local event are nobody else's business.
        bench.retitle(&local.id, "Dentist (moved)");
        bench.sync();
        assert!(bench.writes().is_empty(), "{label}");
    }
}

#[test]
fn a_server_that_refuses_every_sync_position_is_compared_in_full_and_loses_nothing() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| quirks.refuse_tokens = true);
        fill(server, 12);
    });
    bench.sync();
    for round in 0..3 {
        bench.server.put(
            "work",
            "e001.ics",
            &on_day("e001", &format!("Round {round}"), 9),
        );
        bench
            .server
            .remove("work", &format!("e{:03}.ics", 5 + round));
        bench.server.put(
            "work",
            &format!("n{round}.ics"),
            &on_day(&format!("n{round}"), "New", 7),
        );
        bench.server.take_requests();
        bench.sync();
        // The refusal is answered by comparing everything, once.
        let requests = bench.server.take_requests();
        assert_eq!(
            requests
                .iter()
                .filter(|request| kind(request) == "sync")
                .count(),
            2,
            "{:?}",
            kinds(&requests)
        );
        assert_eq!(bench.events().len(), 12);
        assert!(bench.titles().contains(&format!("Round {round}")));
        assert_eq!(requests.iter().map(asked).sum::<usize>(), 2);
    }
    assert!(bench.writes().is_empty());
}

#[test]
fn a_server_that_repeats_the_same_part_of_an_answer_is_given_up_on() {
    let bench = Bench::with(|server| fill(server, 12));
    bench.sync();
    bench.server.quirks(|quirks| {
        quirks.sync_page = Some(3);
        quirks.stuck_page = true;
    });
    for index in 0..8 {
        bench.server.put(
            "work",
            &format!("e{index:03}.ics"),
            &on_day(&format!("e{index:03}"), "Changed", 9),
        );
    }
    bench.server.remove("work", "e010.ics");
    bench.server.take_requests();
    let report = bench.run(SyncMode::Apply);
    assert!(
        report.outcome != SyncOutcome::Completed
            || report
                .calendars
                .iter()
                .any(|calendar| calendar.error.is_some()),
        "{report:?}"
    );
    // The answer shows the server is stuck: it isn't asked again, and nothing is taken from it.
    let requests = bench.server.take_requests();
    assert_eq!(
        requests
            .iter()
            .filter(|request| kind(request) == "sync")
            .count(),
        1
    );
    assert!(actions(&report).is_empty(), "{report:?}");
    assert_eq!(bench.events().len(), 12);
    assert!(!bench.titles().contains(&"Changed".to_string()));
    // When the server answers properly again, the pass does its work.
    bench.server.quirks(|quirks| quirks.stuck_page = false);
    bench.clock.advance(Duration::hours(7));
    bench.sync();
    assert_eq!(bench.events().len(), 11);
    assert_eq!(
        bench
            .titles()
            .iter()
            .filter(|title| *title == "Changed")
            .count(),
        8
    );
}

#[test]
fn a_server_that_redirects_in_circles_is_followed_a_few_times_and_no_further() {
    let server = FakeCalDav::start(USER, PASSWORD);
    server.add_calendar("work", "Work");
    server.quirks(|quirks| quirks.well_known = Some("/.well-known/caldav".into()));
    let planner = PlannerService::new(None);
    let secrets = MemorySecrets::default();
    let error = connect(&server, &planner, &secrets, &server.url(HOST)).unwrap_err();
    assert!(!error.to_string().contains(PASSWORD));
    let circled = server
        .requests()
        .iter()
        .filter(|request| request.path == "/.well-known/caldav")
        .count();
    // The first request and five redirects.
    assert_eq!(circled, 6);
    assert!(planner.sync_accounts().unwrap().is_empty());
    assert!(secrets.all().is_empty());
}

#[test]
fn a_dry_run_of_a_large_calendar_counts_every_deletion_before_it_asks() {
    // The deletion guard is what a dry run is shown for: it has to see the whole calendar.
    let bench = Bench::with(|server| fill(server, 130));
    assert_eq!(
        pass_within(&bench, 4_000, SyncMode::Apply).outcome,
        SyncOutcome::Completed
    );
    for index in 0..60 {
        bench.server.put(
            "work",
            &format!("e{index:03}.ics"),
            &on_day(&format!("e{index:03}"), &format!("Changed {index:03}"), 3),
        );
    }
    for index in 60..100 {
        bench.server.remove("work", &format!("e{index:03}.ics"));
    }
    // Forgotten sync positions: the calendar is compared in full, in parts.
    bench.server.invalidate_sync_tokens("work");
    let report = pass_within(&bench, 4_000, SyncMode::Plan);
    let trip = report.calendars[0]
        .needs_confirmation
        .as_ref()
        .unwrap_or_else(|| panic!("the dry run asks: {report:?}"));
    assert_eq!((trip.deletions, trip.total), (40, 130));
    assert_eq!(bench.events().len(), 130);
    assert!(bench.calendar("work").needs_confirmation.is_none());
}

#[test]
fn versions_written_weak_in_listings_and_plain_in_downloads_are_the_same_version() {
    for no_sync_collection in [false, true] {
        let label = format!("without sync reports: {no_sync_collection}");
        let bench = Bench::with(|server| {
            server.quirks(|quirks| {
                quirks.no_sync_collection = no_sync_collection;
                quirks.weak_listing_etags = true;
            });
            fill(server, 130);
        });
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert_eq!(
            report.outcome,
            SyncOutcome::Completed,
            "{label}: {report:?}"
        );
        assert_eq!(report.calendars[0].error, None, "{label}");
        assert_eq!(bench.events().len(), 130, "{label}");
        // Each event was downloaded once, and a second look downloads nothing.
        let downloaded: usize = bench.server.take_requests().iter().map(asked).sum();
        assert_eq!(downloaded, 130, "{label}");
        bench.server.invalidate_sync_tokens("work");
        bench
            .server
            .put("work", "e000.ics", &on_day("e000", "Changed", 5));
        let report = pass_within(&bench, 4_000, SyncMode::Apply);
        assert_eq!(
            actions(&report),
            vec![(SyncAction::PullUpdate, "Changed".to_string())]
        );
        let downloaded: usize = bench.server.take_requests().iter().map(asked).sum();
        assert_eq!(downloaded, 1, "{label}");
        // And an edit goes out under the version the download gave.
        let event = bench.event("Event 001");
        bench.retitle(&event.id, "Renamed");
        bench.sync();
        assert!(
            bench.remote_titles("work").contains(&"Renamed".to_string()),
            "{label}"
        );
    }
}

#[test]
fn a_server_whose_versions_change_with_every_answer_is_given_up_on_and_left_alone_for_a_while() {
    let bench = Bench::with(|server| {
        server.quirks(|quirks| {
            quirks.no_sync_collection = true;
            quirks.restless_etags = true;
        });
        fill(server, 130);
    });
    let report = pass_within(&bench, 4_000, SyncMode::Apply);
    let SyncOutcome::Failed { retry_at, .. } = &report.outcome else {
        panic!("the pass gives up: {report:?}");
    };
    assert!(retry_at.is_some());
    assert!(
        report.calendars[0]
            .error
            .as_deref()
            .is_some_and(|error| error.contains("didn't come to an end")),
        "{report:?}"
    );
    // Each event once, and one more part that showed nothing new: not part after part.
    let requests = bench.server.take_requests();
    let downloads = requests
        .iter()
        .filter(|request| kind(request) == "multiget")
        .count();
    assert_eq!(downloads, 4, "{:?}", kinds(&requests));
    // What came is kept, nothing is taken for deleted, and the next pass waits.
    assert_eq!(bench.events().len(), 130);
    let report = pass_within(&bench, 4_000, SyncMode::Apply);
    assert!(
        matches!(report.outcome, SyncOutcome::Waiting { .. }),
        "{report:?}"
    );
    assert!(bench.server.take_requests().is_empty());
    // A server that behaves again is synced again.
    bench.server.quirks(|quirks| quirks.restless_etags = false);
    bench.clock.advance(Duration::hours(7));
    let report = pass_within(&bench, 4_000, SyncMode::Apply);
    assert_eq!(report.outcome, SyncOutcome::Completed, "{report:?}");
    assert_eq!(bench.events().len(), 130);
}

/// "The server changed" is decided by what an item says, not by its version: the engine
/// applies the item, and when that gives back the base of an event whose edit is queued, it
/// keeps the edit and sends it on top of the new version (`reconcile_series`).
#[test]
fn a_new_etag_with_the_same_content_is_no_change_and_a_queued_edit_is_sent_over_it() {
    let bench = Bench::with(|server| {
        server.put("work", "a.ics", &on_day("a", "Alpha", 2));
        server.put("work", "b.ics", &on_day("b", "Beta", 3));
    });
    // The first pass only brings events in; the second has nothing to do.
    bench.sync();
    bench.sync();
    let alpha = bench.event("Alpha").id;
    let beta = bench.event("Beta").id;
    bench.retitle(&alpha, "Alpha renamed");
    // Another client stores both items again as they were: new ETags, the same text.
    let (a_tag, b_tag) = bench.server.data(|data| {
        let (a, b) = (
            data.get("work", "a.ics").unwrap(),
            data.get("work", "b.ics").unwrap(),
        );
        (data.put("work", "a.ics", &a), data.put("work", "b.ics", &b))
    });
    bench.server.take_requests();
    let report = bench.sync();

    // The edit went out once, conditional on the new ETag; the sibling was not written.
    let writes = bench.writes();
    assert_eq!(writes.len(), 1, "{writes:?}");
    assert_eq!(writes[0].method, "PUT");
    assert!(writes[0].path.ends_with("/a.ics"), "{}", writes[0].path);
    assert_eq!(writes[0].header("if-match"), Some(a_tag.as_str()));
    assert_writes_conditional(&writes);
    assert_eq!(bench.remote_titles("work"), ["Alpha renamed", "Beta"]);
    assert_eq!(
        actions(&report),
        [(SyncAction::PushUpdate, "Alpha renamed".to_string())]
    );
    // No conflict, and both events are settled at the server's versions.
    assert!(bench.planner.sync_conflicts(true).unwrap().is_empty());
    for id in [&alpha, &beta] {
        let info = bench.planner.sync_event_info(id).unwrap().unwrap();
        assert!(!info.pending, "{id} is still queued");
    }
    let calendar = bench.calendar("work").id;
    let known = bench
        .planner
        .store()
        .unwrap()
        .sync_known_items(&calendar)
        .unwrap();
    let version_of = |name: &str| {
        known
            .iter()
            .find(|(remote_id, _)| remote_id.ends_with(name))
            .map(|(_, version)| version.clone())
            .unwrap()
    };
    assert_eq!(version_of("/b.ics"), b_tag);
    assert_eq!(
        Some(version_of("/a.ics")),
        bench.server.data(|data| data.etag("work", "a.ics"))
    );
    // The next pass has nothing to send and nothing to apply.
    bench.server.take_requests();
    assert!(actions(&bench.sync()).is_empty());
    assert!(bench.writes().is_empty());
}
