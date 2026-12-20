//! The CalDAV client against servers that behave like the real ones differ: discovery, listing,
//! the ways of asking what changed, and what happens when the server or the network fails.

use super::fixtures::{on_day, values};
use super::{Bench, PASSWORD, USER, actions, assert_writes_conditional, block_on, connect, timed};
use crate::calendar_sync::caldav::{self as dav, CalDavConfig, candidates};
use crate::calendar_sync::engine::SyncEngine;
use crate::calendar_sync::testing::{
    FakeCalDav, Fault, HOST, MemorySecrets, OTHER_SITE_HOST, PARTITION_HOST, PutEtag, Recorded,
};
use crate::calendar_sync::{SyncMode, SyncOutcome};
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
