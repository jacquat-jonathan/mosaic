use super::*;
use crate::index::tests::fixture;
use std::time::Duration;

fn ws() -> (tempfile::TempDir, Workspace) {
    let (d, v) = fixture();
    let w = Workspace::new(v, Index::in_memory().unwrap());
    w.sync(|_, _| {}).unwrap();
    (d, w)
}

fn text(w: &Workspace, p: &str) -> String {
    w.files.read(p).unwrap().content.unwrap()
}

#[test]
fn the_app_heartbeat_tells_other_processes_the_index_is_current() {
    let (d, v) = fixture();
    let db = d.path().join(".cache/index.db");
    std::fs::create_dir_all(db.parent().unwrap()).unwrap();
    let w = Workspace::new(v, Index::open_at(&db).unwrap());
    let other = Index::open_at(&db).unwrap();
    // Not before the first full sync: the index may still be incomplete.
    w.heartbeat();
    assert!(!other.watched_within(Duration::from_secs(5)));
    w.sync(|_, _| {}).unwrap();
    w.heartbeat();
    assert!(other.watched_within(Duration::from_secs(5)));
    assert!(!other.watched_within(Duration::ZERO));
    // An in-memory index has no heartbeat to share.
    assert!(
        !Index::in_memory()
            .unwrap()
            .watched_within(Duration::from_secs(5))
    );
}

#[test]
fn a_history_that_cant_open_is_reported_not_silently_lost() {
    let (d, _) = fixture();
    std::fs::create_dir_all(d.path().join(".mosaic")).unwrap();
    std::fs::write(d.path().join(".mosaic/vault.json"), "{ half").unwrap();
    let w = Workspace::open(d.path()).unwrap();
    let warning = w.history_warning().expect("a warning");
    assert!(warning.contains("vault.json"), "{warning}");
    // Notes still work, with history for this session only.
    w.files.write("Ideas.md", "changed", None).unwrap();
    assert!(!w.files.history("Ideas.md", 5).unwrap().is_empty());
    assert_eq!(
        std::fs::read_to_string(d.path().join(".mosaic/vault.json")).unwrap(),
        "{ half"
    );
}

#[test]
fn an_agent_cant_change_files_while_the_history_cant_open_and_retries_it() {
    let (d, _) = fixture();
    // A folder where the history database should be: it can't be opened, and isn't damage.
    let id = crate::vault_id::identify(&std::fs::canonicalize(d.path()).unwrap())
        .unwrap()
        .id;
    let db = crate::settings::app_support_dir()
        .unwrap()
        .join("vaults")
        .join(id)
        .join("history.db");
    std::fs::create_dir_all(&db).unwrap();
    let w = Workspace::open(d.path())
        .unwrap()
        .with_source(Source::Agent);
    let before = text(&w, "Ideas.md");
    let err = w.files.write("Ideas.md", "changed", None).unwrap_err();
    assert!(err.to_string().contains("undo history"), "{err}");
    assert!(w.files.append("Ideas.md", "more").is_err());
    assert!(w.files.create("New.md", "x").is_err());
    assert_eq!(text(&w, "Ideas.md"), before);
    // Once the history opens again, writes go through and are kept on disk.
    std::fs::remove_dir(&db).unwrap();
    w.history.lock().unwrap().retry_at = None;
    w.files.write("Ideas.md", "changed", None).unwrap();
    assert!(w.history_warning().is_none());
    assert_eq!(w.files.activity(5).unwrap()[0].path, "Ideas.md");
}

#[test]
fn cancelled_sync_stops_between_batches_and_can_resume() {
    let (d, v) = fixture();
    for i in 0..600 {
        std::fs::write(
            d.path().join(format!("cancel{i}.md")),
            format!("# Cancel{i}"),
        )
        .unwrap();
    }
    let w = Workspace::new(v, Index::in_memory().unwrap());
    let calls = std::cell::Cell::new(0);
    let result = w
        .sync_cancellable(|_, _| calls.set(calls.get() + 1), || calls.get() == 0)
        .unwrap();
    assert!(result.is_none());
    assert_eq!(calls.get(), 1);
    let synced = |w: &Workspace| w.health.lock().unwrap().synced_token.is_some();
    assert!(!synced(&w));
    assert_ne!(w.index_health().status, IndexStatus::Healthy);
    w.sync(|_, _| {}).unwrap();
    assert!(synced(&w));
    assert_eq!(w.index_health().status, IndexStatus::Healthy);
    assert_eq!(w.search("Cancel599", 5).unwrap()[0].path, "cancel599.md");
}

#[test]
fn sync_lets_writes_in_between_batches() {
    let (d, v) = fixture();
    for i in 0..600 {
        std::fs::write(d.path().join(format!("n{i}.md")), format!("# N{i}\n")).unwrap();
    }
    let w = Workspace::new(v, Index::in_memory().unwrap());
    let mut calls = 0;
    let stats = w
        .sync(|done, total| {
            calls += 1;
            assert!(done <= total);
            // Between batches the index is free, so an autosave doesn't wait for the whole walk.
            assert!(w.index.try_lock().is_ok(), "index locked during progress");
        })
        .unwrap();
    assert!(calls >= 3, "{calls} progress calls");
    assert!(stats.indexed >= 600);
    assert_eq!(w.search("N599", 5).unwrap()[0].path, "n599.md");
    // Files that disappear while it runs aren't indexed as ghosts.
    std::fs::write(d.path().join("gone.md"), "x").unwrap();
    let again = w
        .sync(|_, _| std::fs::remove_file(d.path().join("gone.md")).unwrap_or(()))
        .unwrap();
    assert_eq!(again.unchanged, stats.indexed);
    assert!(
        w.search("x", 5)
            .unwrap()
            .iter()
            .all(|h| h.path != "gone.md")
    );
}

#[test]
fn board_states_preserve_tasks_and_reject_stale_cards() {
    let (_d, w) = ws();
    w.files.create("Board.md", "# Board\r\n1. [ ] Ship [[Plan]] 📅 2026-10-10 ^ship\r\n\t- [ ] Review #urgent  \r\n- [>] Moved\r\n```\n- [ ] Fake\n```\n").unwrap();
    w.files
        .set_task_workflow(
            "Board.md",
            2,
            "Ship [[Plan]] 📅 2026-10-10 ^ship",
            "new",
            "in-progress",
        )
        .unwrap();
    assert!(text(&w, "Board.md").contains(
        "1. [ ] Ship [[Plan]] 📅 2026-10-10 <!-- mosaic:state=in-progress --> ^ship\r\n"
    ));
    assert!(matches!(
        w.files.set_task_workflow(
            "Board.md",
            2,
            "Ship [[Plan]] 📅 2026-10-10 ^ship",
            "new",
            "blocked"
        ),
        Err(Error::Conflict { .. })
    ));
    w.files
        .set_task_workflow("Board.md", 3, "Review #urgent", "new", "done")
        .unwrap();
    assert!(text(&w, "Board.md").contains("\t- [x] Review #urgent  \r\n"));
    let result = w.query("task:all workflow=done").unwrap();
    assert_eq!(result.rows.len(), 1);
    let task = result.rows[0].task.as_ref().unwrap();
    assert_eq!(task.text, "Review #urgent");
    assert_eq!(task.parent, Some(2));
    w.files
        .set_task("Board.md", 3, "Review #urgent", false)
        .unwrap();
    assert!(text(&w, "Board.md").contains("\t- [ ] Review #urgent  \r\n"));
    assert!(
        w.files
            .set_task_workflow("Board.md", 4, "Moved", "new", "blocked")
            .is_err()
    );
    assert!(
        w.files
            .set_task_workflow("Board.md", 6, "Fake", "new", "blocked")
            .is_err()
    );
    assert!(
        w.files
            .set_task_workflow("Board.md", 2, "Changed label", "in-progress", "done")
            .is_err()
    );
    assert!(
        w.files
            .set_task_workflow(
                "Board.md",
                2,
                "Ship [[Plan]] 📅 2026-10-10 ^ship",
                "in-progress",
                "unknown"
            )
            .is_err()
    );
    w.files
        .set_task_workflow(
            "Board.md",
            2,
            "Ship [[Plan]] 📅 2026-10-10 ^ship",
            "in-progress",
            "new",
        )
        .unwrap();
    assert!(!text(&w, "Board.md").contains("mosaic:state="));
}

#[test]
fn ticking_a_task_from_a_query() {
    let (d, w) = ws();
    w.files
        .create("Day.md", "# Day\r\n- [ ] Write\r\n    - [ ] Sub\r\n")
        .unwrap();
    w.files.set_task("Day.md", 3, "Sub", true).unwrap();
    assert_eq!(
        std::fs::read_to_string(d.path().join("Day.md")).unwrap(),
        "# Day\r\n- [ ] Write\r\n    - [x] Sub\r\n"
    );
    w.files.set_task("Day.md", 3, "Sub", false).unwrap();
    // The line moved or holds another task: refused, nothing written.
    assert!(matches!(
        w.files.set_task("Day.md", 2, "Sub", true),
        Err(Error::Conflict { .. })
    ));
    assert!(matches!(
        w.files.set_task("Day.md", 9, "Sub", true),
        Err(Error::Conflict { .. })
    ));
    assert!(
        std::fs::read_to_string(d.path().join("Day.md"))
            .unwrap()
            .contains("- [ ] Sub")
    );
}

#[test]
fn writes_are_indexed_immediately() {
    let (_d, w) = ws();
    w.files
        .create("New.md", "Links to [[Ideas]] about #zebra")
        .unwrap();
    assert_eq!(w.search("zebra", 5).unwrap()[0].path, "New.md");
    assert!(
        w.links
            .backlinks("Ideas.md")
            .unwrap()
            .iter()
            .any(|b| b.source == "New.md")
    );
    w.files.patch("New.md", "zebra", "okapi", None).unwrap();
    assert!(w.search("zebra", 5).unwrap().is_empty());
}

#[test]
fn import_never_overwrites_and_numbers_like_finder() {
    let (_d, w) = ws();
    let png = [0x89, b'P', b'N', b'G', 0];
    assert_eq!(w.files.import("img/a.png", &png).unwrap().path, "img/a.png");
    assert_eq!(
        w.files.import("img/a.png", &png).unwrap().path,
        "img/a 1.png"
    );
    assert_eq!(
        w.files.import("img/a.png", &png).unwrap().path,
        "img/a 2.png"
    );
    assert_eq!(w.files.import("Ideas.md", b"x").unwrap().path, "Ideas 1.md");
    assert_eq!(
        w.files.import("v1.0/README", b"x").unwrap().path,
        "v1.0/README"
    );
    assert_eq!(
        w.files.import("v1.0/README", b"x").unwrap().path,
        "v1.0/README 1"
    );
    assert_eq!(
        w.files.import(".env", b"x").unwrap_err().code(),
        "invalid_path"
    );
}

#[test]
fn importing_under_a_file_fails_instead_of_numbering_forever() {
    let (d, w) = empty_ws();
    w.files.write("Ideas.md", "x", None).unwrap();
    std::os::unix::fs::symlink("gone", d.path().join("Dangling")).unwrap();
    for path in [
        "Ideas.md/pic.png",
        "Ideas.md/sub/pic.png",
        "Dangling/pic.png",
    ] {
        assert!(
            matches!(w.files.import(path, b"png"), Err(Error::InvalidPath(_))),
            "{path}"
        );
    }
    assert!(!d.path().join("Ideas 1.md").exists());
}

#[test]
fn renaming_a_note_updates_links_everywhere() {
    let (_d, w) = ws();
    let r = w
        .files
        .rename("Ideas.md", "Thoughts/Brainstorm.md", true)
        .unwrap();
    assert_eq!(r.path, "Thoughts/Brainstorm.md");
    let home = text(&w, "Home.md");
    assert!(
        home.contains("[[Brainstorm]] and [[Brainstorm#Later]]"),
        "{home}"
    );
    let plan = text(&w, "Projects/Mosaic/Plan.md");
    assert!(plan.contains("[[Brainstorm^later-block]]"), "{plan}");
    assert!(
        plan.contains("[Ideas](../../Thoughts/Brainstorm.md)"),
        "{plan}"
    );
    let canvas = text(&w, "Board.canvas");
    assert!(
        canvas.contains("\"file\":\"Thoughts/Brainstorm.md\""),
        "{canvas}"
    );
    assert!(r.updated_links_in.contains(&"Home.md".to_string()));
    assert!(
        w.links
            .backlinks("Thoughts/Brainstorm.md")
            .unwrap()
            .iter()
            .any(|b| b.source == "Home.md")
    );
}

fn empty_ws() -> (tempfile::TempDir, Workspace) {
    let d = tempfile::tempdir().unwrap();
    let w = Workspace::new(Vault::open(d.path()).unwrap(), Index::in_memory().unwrap());
    (d, w)
}

fn hits(w: &Workspace, query: &str) -> Vec<String> {
    let mut paths: Vec<String> = w
        .search(query, 20)
        .unwrap()
        .into_iter()
        .map(|h| h.path)
        .collect();
    paths.sort();
    paths
}

#[test]
fn a_case_only_rename_leaves_each_note_indexed_once() {
    let (d, w) = empty_ws();
    if !crate::vault::tests::ignores_case(d.path()) {
        return;
    }
    w.files.write("plan.md", "zebra\n", None).unwrap();
    w.files
        .write("daily/2026-10-01.md", "zebra\n", None)
        .unwrap();
    w.files.rename("plan.md", "Plan.md", true).unwrap();
    w.files.rename("daily", "Daily", true).unwrap();
    let mut listed: Vec<String> = std::fs::read_dir(d.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|n| !n.starts_with('.'))
        .collect();
    listed.sort();
    assert_eq!(
        listed,
        ["Daily", "Plan.md"],
        "the case-only renames should change the names on disk"
    );
    let expected = ["Daily/2026-10-01.md", "Plan.md"];
    assert_eq!(
        hits(&w, "zebra"),
        expected,
        "after a case-only rename each note should be indexed once, under its new spelling"
    );
    // A watcher event for the old spelling doesn't bring it back either.
    w.refresh("plan.md").unwrap();
    w.refresh("daily").unwrap();
    assert_eq!(
        hits(&w, "zebra"),
        expected,
        "a refresh of the old spelling should not index it again"
    );
}

#[test]
fn another_spelling_of_a_path_acts_on_the_file_as_listed() {
    let (d, w) = empty_ws();
    if !crate::vault::tests::ignores_case(d.path()) {
        return;
    }
    w.files.write("Notes/Plan.md", "zebra\n", None).unwrap();
    w.files.write("Other.md", "See [[Plan]].\n", None).unwrap();
    // A write by another spelling is indexed and kept in history under the listed one.
    w.files.write("notes/plan.md", "zebra 2\n", None).unwrap();
    assert_eq!(
        hits(&w, "zebra"),
        ["Notes/Plan.md"],
        "a write by another spelling should be indexed under the listed one"
    );
    // The app's quick autosaves of one file merge into one version (`History::record`), so the
    // listed path's newest version holds the second write, and the typed spelling has none.
    let listed = w.files.history("Notes/Plan.md", 10).unwrap();
    assert_eq!(
        w.files.version_content(listed[0].id).unwrap(),
        "zebra 2\n",
        "a write by another spelling should be kept in the listed path's history"
    );
    assert!(
        w.files.hist().list("notes/plan.md", 10).unwrap().is_empty(),
        "no version should be kept under the typed spelling"
    );
    let r = w
        .files
        .rename("notes/plan.md", "notes/Roadmap.md", true)
        .unwrap();
    assert_eq!(
        r.path, "Notes/Roadmap.md",
        "the destination folder as listed"
    );
    assert_eq!(
        r.updated_links_in,
        ["Other.md"],
        "links to a note renamed by another spelling should be rewritten"
    );
    assert_eq!(text(&w, "Other.md"), "See [[Roadmap]].\n");
    assert_eq!(
        hits(&w, "zebra"),
        ["Notes/Roadmap.md"],
        "no row should stay under the old or the typed spelling"
    );
}

#[test]
fn a_name_with_spaces_at_its_ends_is_its_own_file() {
    let (d, w) = empty_ws();
    std::fs::create_dir(d.path().join(" Inbox")).unwrap();
    std::fs::write(d.path().join(" Inbox/x.md"), "spaced").unwrap();
    w.files.write("Inbox/x.md", "plain", None).unwrap();
    assert_eq!(text(&w, " Inbox/x.md"), "spaced");
    w.files.write(" Inbox/x.md", "edited", None).unwrap();
    assert_eq!(disk(&d, " Inbox/x.md"), "edited");
    assert_eq!(disk(&d, "Inbox/x.md"), "plain");
    // New names can't start or end with a space.
    for bad in [" new.md", "Inbox/new.md ", "new /x.md"] {
        assert!(matches!(
            w.files.create(bad, "x"),
            Err(Error::InvalidPath(_))
        ));
    }
    assert!(matches!(
        w.files.rename("Inbox/x.md", "Inbox/y.md ", false),
        Err(Error::InvalidPath(_))
    ));
    w.files.rename(" Inbox/x.md", " Inbox/z.md", false).unwrap();
    assert_eq!(disk(&d, " Inbox/z.md"), "edited");
}

#[test]
fn an_unreadable_folder_keeps_its_index_and_the_rest_is_synced() {
    let (d, w) = empty_ws();
    w.files.write("x/a.md", "zebra\n", None).unwrap();
    w.sync(|_, _| {}).unwrap();
    // `x` can't be read any more (a link to itself fails like a folder without permission).
    std::fs::rename(d.path().join("x"), d.path().join("y")).unwrap();
    std::os::unix::fs::symlink("x", d.path().join("x")).unwrap();
    std::fs::write(d.path().join("new.md"), "zebra\n").unwrap();
    let stats = w.sync(|_, _| {}).unwrap();
    assert_eq!(stats.unreadable, 1);
    assert_eq!(w.index_health().unreadable, 1);
    assert_eq!(hits(&w, "zebra"), ["new.md", "x/a.md", "y/a.md"]);
}

#[test]
fn an_unreadable_note_doesnt_stop_the_scan_and_is_tried_again() {
    use std::os::unix::fs::PermissionsExt;
    let (d, w) = empty_ws();
    let locked = d.path().join("a-locked.md");
    std::fs::write(&locked, "secret zebra\n").unwrap();
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::read(&locked).is_ok() {
        return; // root reads it anyway
    }
    std::fs::write(d.path().join("b.md"), "zebra\n").unwrap();
    let stats = w.sync(|_, _| {}).unwrap();
    assert_eq!(stats.unreadable, 1);
    assert_eq!(hits(&w, "zebra"), ["b.md"]);
    assert!(w.index().file_set().unwrap().contains("a-locked.md"));
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o644)).unwrap();
    let stats = w.sync(|_, _| {}).unwrap();
    assert_eq!((stats.indexed, stats.unreadable), (1, 0));
    assert_eq!(hits(&w, "zebra"), ["a-locked.md", "b.md"]);
}

#[test]
fn removing_a_folder_keeps_the_index_of_one_spelled_differently() {
    let (d, w) = empty_ws();
    if crate::vault::tests::ignores_case(d.path()) {
        return;
    }
    w.files.write("daily/a.md", "zebra\n", None).unwrap();
    w.files.write("Daily/b.md", "zebra\n", None).unwrap();
    std::fs::remove_dir_all(d.path().join("daily")).unwrap();
    w.refresh("daily").unwrap();
    assert_eq!(hits(&w, "zebra"), ["Daily/b.md"]);
}

#[test]
fn moving_a_note_keeps_its_wiki_links_on_the_notes_they_meant() {
    let (_d, w) = empty_ws();
    for (p, c) in [
        ("ProjA/notes.md", "See [[README]] and [[Shared]].\n"),
        ("ProjA/README.md", "A"),
        ("ProjB/README.md", "B"),
        ("Shared.md", "S"),
    ] {
        w.files.write(p, c, None).unwrap();
    }
    let r = w
        .files
        .rename("ProjA/notes.md", "ProjB/notes.md", true)
        .unwrap();
    // `[[README]]` would now find ProjB's README, the one in its new folder.
    assert_eq!(
        text(&w, "ProjB/notes.md"),
        "See [[ProjA/README]] and [[Shared]].\n"
    );
    assert_eq!(r.updated_links_in, ["ProjB/notes.md"]);
}

#[test]
fn renaming_an_unrelated_note_to_a_taken_name_doesnt_capture_its_links() {
    let (_d, w) = empty_ws();
    for (p, c) in [
        ("Work/Plan.md", "W"),
        ("Work/Sub/index.md", "See [[Plan]] and [x](Plan.md).\n"),
        ("Work/Sub/Draft.md", "D"),
        ("Home.md", "See [[Plan]].\n"),
        ("Other.md", "No links.\n"),
    ] {
        w.files.write(p, c, None).unwrap();
    }
    // Work/Sub/Plan.md is now nearer to index.md than Work/Plan.md; Home's link still finds
    // Work/Plan.md (1 step down beats 2), so it stays as written.
    let r = w
        .files
        .rename("Work/Sub/Draft.md", "Work/Sub/Plan.md", true)
        .unwrap();
    assert_eq!(
        text(&w, "Work/Sub/index.md"),
        "See [[Work/Plan]] and [x](../Plan.md).\n"
    );
    assert_eq!(text(&w, "Home.md"), "See [[Plan]].\n");
    assert_eq!(r.updated_links_in, ["Work/Sub/index.md"]);
    let sources = |p: &str| -> Vec<String> {
        let mut s: Vec<String> = w
            .links
            .backlinks(p)
            .unwrap()
            .into_iter()
            .map(|b| b.source)
            .collect();
        s.dedup();
        s
    };
    assert_eq!(sources("Work/Plan.md"), ["Home.md", "Work/Sub/index.md"]);
    assert!(sources("Work/Sub/Plan.md").is_empty());

    // A note at the root can't be captured: its bare name is its exact path, which always wins.
    w.files
        .write("Notes/Daily.md", "See [[Other]].\n", None)
        .unwrap();
    w.files.write("Notes/Spare.md", "S", None).unwrap();
    let r = w
        .files
        .rename("Notes/Spare.md", "Notes/Other.md", true)
        .unwrap();
    assert_eq!(text(&w, "Notes/Daily.md"), "See [[Other]].\n");
    assert!(r.updated_links_in.is_empty());
}

#[test]
fn moving_a_note_keeps_its_bare_links_on_their_notes_by_distance() {
    let (_d, w) = empty_ws();
    for (p, c) in [
        ("A/Topic.md", "near the source before the move"),
        ("B/C/Topic.md", "near the source after the move"),
        ("A/Note.md", "See [[Topic]].\n"),
    ] {
        w.files.write(p, c, None).unwrap();
    }
    w.files.rename("A/Note.md", "B/C/D/Note.md", true).unwrap();
    // From B/C/D, B/C/Topic is 1 step away and A/Topic 4: the link names its note's path now.
    assert_eq!(text(&w, "B/C/D/Note.md"), "See [[A/Topic]].\n");
    assert!(
        w.links
            .backlinks("A/Topic.md")
            .unwrap()
            .iter()
            .any(|b| b.source == "B/C/D/Note.md")
    );
}

#[test]
fn moving_a_folder_keeps_links_from_outside_on_the_same_notes() {
    let (_d, w) = empty_ws();
    for (p, c) in [
        ("Team/Shared/Plan.md", "team"),
        ("Archive/Old/Plan.md", "old"),
        ("Team/Shared/Hub.md", "See [[Plan]].\n"),
        ("Team/Deep/x.md", "See [[Plan]].\n"),
        ("Archive/Index.md", "See [[Plan]].\n"),
    ] {
        w.files.write(p, c, None).unwrap();
    }
    let target = |w: &Workspace, p: &str| w.links.outline(p).unwrap().links[0].resolved.clone();
    assert_eq!(
        target(&w, "Team/Deep/x.md").as_deref(),
        Some("Team/Shared/Plan.md")
    );
    assert_eq!(
        target(&w, "Archive/Index.md").as_deref(),
        Some("Archive/Old/Plan.md")
    );
    // The moved Plan lands 1 step from Team/Deep (Team/Shared/Plan is 2), so it would capture
    // x.md's link; Archive/Index's link would now find Team/Shared/Plan (3 steps, the moved one 4).
    let r = w
        .files
        .rename("Archive/Old", "Team/Deep/Old", true)
        .unwrap();
    assert_eq!(text(&w, "Team/Deep/x.md"), "See [[Team/Shared/Plan]].\n");
    assert_eq!(
        text(&w, "Archive/Index.md"),
        "See [[Team/Deep/Old/Plan]].\n"
    );
    assert_eq!(text(&w, "Team/Shared/Hub.md"), "See [[Plan]].\n");
    assert_eq!(
        target(&w, "Team/Deep/x.md").as_deref(),
        Some("Team/Shared/Plan.md")
    );
    assert_eq!(
        target(&w, "Archive/Index.md").as_deref(),
        Some("Team/Deep/Old/Plan.md")
    );
    let mut updated = r.updated_links_in.clone();
    updated.sort();
    assert_eq!(updated, ["Archive/Index.md", "Team/Deep/x.md"]);
}

#[test]
fn toggling_bookmarks_keeps_one_added_meanwhile() {
    let (_d, w) = empty_ws();
    for p in ["A.md", "B.md", "C.md"] {
        w.files.create(p, "").unwrap();
    }
    assert_eq!(
        w.files.toggle_bookmarks(&["A.md".into()]).unwrap(),
        ["A.md"]
    );
    // An agent bookmarks B while the app still shows only A; the app's next toggle keeps it.
    w.files.add_bookmark("B.md").unwrap();
    assert_eq!(
        w.files.toggle_bookmarks(&["C.md".into()]).unwrap(),
        ["A.md", "B.md", "C.md"]
    );
    assert_eq!(
        w.files.toggle_bookmarks(&["A.md".into()]).unwrap(),
        ["B.md", "C.md"]
    );
    // Several at once: added together unless every one is bookmarked, then removed together.
    assert_eq!(
        w.files
            .toggle_bookmarks(&["A.md".into(), "B.md".into()])
            .unwrap(),
        ["B.md", "C.md", "A.md"]
    );
    assert_eq!(
        w.files
            .toggle_bookmarks(&["A.md".into(), "B.md".into()])
            .unwrap(),
        ["C.md"]
    );
}

#[test]
fn toggling_bookmarks_checks_what_it_adds_but_not_what_it_removes() {
    let (_d, w) = empty_ws();
    w.files.create("Gone.md", "").unwrap();
    w.files.toggle_bookmarks(&["Gone.md".into()]).unwrap();
    std::fs::remove_file(w.vault.root().join("Gone.md")).unwrap();
    // A bookmark whose file was deleted can still be removed.
    assert!(
        w.files
            .toggle_bookmarks(&["Gone.md".into()])
            .unwrap()
            .is_empty()
    );
    let missing = w
        .files
        .toggle_bookmarks(&["Missing.md".into()])
        .unwrap_err();
    assert_eq!(missing.code(), "not_found");
    assert_eq!(
        w.files
            .toggle_bookmarks(&["query:limit:many".into()])
            .map_err(|e| e.code()),
        Err("invalid")
    );
    assert_eq!(
        w.files
            .toggle_bookmarks(&["search:  plans ".into()])
            .unwrap(),
        ["search:plans"]
    );
    assert!(w.files.toggle_bookmarks(&["".into()]).is_err());
}

#[test]
fn saved_searches_with_slashes_or_dots_can_be_removed() {
    let (_d, w) = empty_ws();
    let saved = [
        "search:https://example.com/x",
        "search:Projects/",
        "search:foo/.bar",
        "search:../x",
        "query:path:Daily/",
    ];
    for b in saved {
        w.files.add_bookmark(b).unwrap();
    }
    for b in saved {
        w.files
            .remove_bookmark(b)
            .unwrap_or_else(|e| panic!("{b}: {e}"));
    }
    assert!(w.files.bookmarks().is_empty());
}

#[test]
fn moving_a_note_fixes_its_own_relative_markdown_links() {
    let (_d, w) = ws();
    w.files
        .rename("Projects/Mosaic/Plan.md", "Plan.md", true)
        .unwrap();
    let plan = text(&w, "Plan.md");
    assert!(plan.contains("[Ideas](Ideas.md)"), "{plan}");
    // Home linked with the full path; it now resolves by name.
    assert!(text(&w, "Home.md").contains("[[Plan|the plan]]"));
}

#[test]
fn renaming_a_folder_updates_links_into_it() {
    let (_d, w) = ws();
    w.files.rename("Projects", "Work", true).unwrap();
    // Only one "Plan" exists, so the shortest form is used (Obsidian's default).
    assert!(text(&w, "Home.md").contains("[[Plan|the plan]]"));
    assert!(
        w.links
            .backlinks("Work/Mosaic/Plan.md")
            .unwrap()
            .iter()
            .any(|b| b.source == "Home.md")
    );
    assert!(
        w.links
            .backlinks("Ideas.md")
            .unwrap()
            .iter()
            .any(|b| b.source == "Work/Mosaic/Plan.md")
    );
}

#[test]
fn unrelated_files_and_frontmatter_are_untouched() {
    let (_d, w) = ws();
    let before = text(&w, "Daily/2026-09-30.md");
    w.files.rename("Ideas.md", "Ideas2.md", true).unwrap();
    assert_eq!(text(&w, "Daily/2026-09-30.md"), before);
    assert!(text(&w, "Home.md").starts_with(
        "---\naliases: [Start, Index]\ntags: [hub]\ncustom_key: keep me exactly\n---"
    ));
}

#[test]
fn outline_summarises_a_note() {
    let (_d, w) = ws();
    let o = w.links.outline("Home.md").unwrap();
    assert_eq!(o.title, "Home");
    assert_eq!(o.aliases, vec!["Start", "Index"]);
    assert!(
        o.links
            .iter()
            .any(|l| l.resolved.as_deref() == Some("Ideas.md"))
    );
    assert!(o.backlinks.iter().any(|b| b.source == "Ideas.md"));
}

#[test]
fn renaming_a_folder_updates_file_cards_of_a_canvas_inside_it() {
    let (_d, w) = ws();
    w.files.create("Test/Plan.md", "# Plan").unwrap();
    let canvas = r#"{"nodes":[{"id":"a","type":"file","file":"Test/Plan.md","x":0,"y":0,"width":10,"height":10}],"edges":[]}"#;
    w.files.create("Test/Map.canvas", canvas).unwrap();
    let r = w.files.rename("Test", "Documentation", true).unwrap();
    assert!(
        r.updated_links_in
            .contains(&"Documentation/Map.canvas".to_string()),
        "{r:?}"
    );
    assert!(text(&w, "Documentation/Map.canvas").contains(r#""file":"Documentation/Plan.md""#));
}

fn agent_ws() -> (tempfile::TempDir, Workspace) {
    let (d, v) = fixture();
    let w = Workspace::new(v, Index::in_memory().unwrap()).with_source(Source::Agent);
    w.set_actor("claude-code");
    w.sync(|_, _| {}).unwrap();
    (d, w)
}

#[test]
fn agent_edits_are_logged_and_undone() {
    let (_d, w) = agent_ws();
    let before = text(&w, "Ideas.md");
    w.files
        .patch("Ideas.md", "Ideas", "Thoughts", None)
        .unwrap();
    let act = w.files.activity(10).unwrap();
    assert_eq!(
        (
            act[0].path.as_str(),
            act[0].action.as_str(),
            act[0].actor.as_deref()
        ),
        ("Ideas.md", "edited", Some("claude-code"))
    );
    // The version before the agent's edit is kept.
    let hist = w.files.history("Ideas.md", 10).unwrap();
    assert_eq!(
        hist.iter().map(|v| v.action.as_str()).collect::<Vec<_>>(),
        ["edited", "before"]
    );
    w.files.undo(act[0].id).unwrap();
    assert_eq!(text(&w, "Ideas.md"), before);
}

#[test]
fn undo_after_replacing_a_note_by_moving_another_onto_its_name_restores_the_moved_notes_text() {
    let (_d, w) = agent_ws();
    w.files.create("PlanV2.md", "v2 original\n").unwrap();
    w.files.create("Plan.md", "old plan\n").unwrap();
    w.files.write("Plan.md", "old plan edited\n", None).unwrap();
    w.files.write("PlanV2.md", "v2 edited\n", None).unwrap();
    let edit = w.files.activity(1).unwrap()[0].id;
    w.files.delete("Plan.md").unwrap();
    w.files.rename("PlanV2.md", "Plan.md", true).unwrap();
    w.files.undo(edit).unwrap();
    assert_eq!(text(&w, "Plan.md"), "v2 original\n");
}

#[test]
#[cfg(unix)]
fn history_bookkeeping_never_reads_media_or_oversized_text() {
    let (d, w) = ws();
    // Named pipes stand in for a huge video and a huge note: reading either would block, so
    // the bookkeeping must decide from the name and size alone.
    for name in ["clip.mp4", "Folder/movie.mov"] {
        let p = d.path().join(name);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        let c = std::ffi::CString::new(p.to_str().unwrap()).unwrap();
        // SAFETY: a valid NUL-terminated path.
        assert_eq!(unsafe { libc::mkfifo(c.as_ptr(), 0o644) }, 0);
    }
    let big = "x".repeat(crate::history::MAX_BYTES + 1);
    std::fs::write(d.path().join("Big.md"), &big).unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    let w = std::sync::Arc::new(w);
    let w2 = w.clone();
    std::thread::spawn(move || {
        w2.refresh("clip.mp4").unwrap();
        w2.refresh("Big.md").unwrap();
        assert!(w2.keep_before("clip.mp4"));
        assert!(w2.history_text_of("Big.md").is_none());
        tx.send(()).unwrap();
    });
    rx.recv_timeout(std::time::Duration::from_secs(30))
        .expect("history bookkeeping read a media file");
    assert!(w.files.history("clip.mp4", 5).unwrap().is_empty());
    assert!(w.files.history("Big.md", 5).unwrap().is_empty());
    // The note itself still reads in full for editing.
    assert_eq!(w.text_of("Big.md").unwrap().0.len(), big.len());
}

#[test]
fn undo_refuses_when_the_file_changed_since() {
    let (_d, w) = agent_ws();
    w.files.append("Ideas.md", "agent line").unwrap();
    let id = w.files.activity(1).unwrap()[0].id;
    w.files.append("Ideas.md", "human line").unwrap();
    assert!(matches!(w.files.undo(id), Err(Error::Conflict { .. })));
}

#[test]
fn undo_reverses_create_delete_and_rename() {
    let (_d, w) = agent_ws();
    w.files.create("New.md", "hello").unwrap();
    let created = w.files.activity(1).unwrap()[0].id;
    w.files.undo(created).unwrap();
    assert!(w.files.read("New.md").is_err());

    let home = text(&w, "Home.md");
    w.files.delete("Home.md").unwrap();
    let deleted = w.files.activity(1).unwrap()[0].id;
    w.files.undo(deleted).unwrap();
    assert_eq!(text(&w, "Home.md"), home);

    w.files
        .rename("Ideas.md", "Archive/Ideas.md", true)
        .unwrap();
    let moved = w
        .files
        .activity(10)
        .unwrap()
        .into_iter()
        .find(|v| v.action == "renamed")
        .unwrap()
        .id;
    w.files.undo(moved).unwrap();
    assert!(w.files.read("Ideas.md").is_ok());
    assert!(w.files.read("Archive/Ideas.md").is_err());
}

#[test]
fn external_changes_are_kept_and_restorable() {
    let (d, w) = ws();
    std::fs::write(d.path().join("Ideas.md"), "changed in another editor").unwrap();
    w.refresh("Ideas.md").unwrap();
    let hist = w.files.history("Ideas.md", 10).unwrap();
    assert_eq!(
        (hist[0].source.as_str(), hist[0].action.as_str()),
        ("external", "before")
    );
    w.files.write("Ideas.md", "mine", None).unwrap();
    // Another file's version can't be restored over this one.
    w.files.create("Other.md", "other").unwrap();
    assert!(matches!(
        w.files.restore("Other.md", hist[0].id, None),
        Err(Error::NotFound(_))
    ));
    assert_eq!(text(&w, "Other.md"), "other");
    w.files.restore("Ideas.md", hist[0].id, None).unwrap();
    assert_eq!(text(&w, "Ideas.md"), "changed in another editor");
    assert_eq!(
        w.files.history("Ideas.md", 1).unwrap()[0].action,
        "restored"
    );
}

#[test]
fn search_does_not_wait_for_a_long_sync() {
    let (d, v) = fixture();
    let w = std::sync::Arc::new(Workspace::with_index_file(v, &d.path().join(".idx.db")).unwrap());
    w.sync(|_, _| {}).unwrap();
    // Hold the writer, as a long sync does, and search from another thread.
    let writer = w.index();
    let (tx, rx) = std::sync::mpsc::channel();
    let w2 = w.clone();
    std::thread::spawn(move || tx.send(w2.search("ideas", 5).map(|h| h.len())).unwrap());
    let found = rx
        .recv_timeout(std::time::Duration::from_secs(3))
        .expect("search waited for the writer");
    assert!(found.unwrap() > 0);
    drop(writer);
    // The reader sees the writer's later changes.
    w.files.create("Zebra.md", "zebra stripes").unwrap();
    assert_eq!(w.search("zebra", 5).unwrap()[0].path, "Zebra.md");
    assert!(
        w.links
            .backlinks("Ideas.md")
            .unwrap()
            .iter()
            .all(|b| !b.source.is_empty())
    );
}

#[test]
fn alias_links_stay_when_their_note_moves() {
    let (_d, w) = ws();
    w.files
        .create("Note.md", "---\naliases: [Start]\n---\n# Note")
        .unwrap();
    w.files
        .create("Other.md", "See [[Start]] and [[Note]]")
        .unwrap();
    w.files.rename("Note.md", "Archive/Note.md", true).unwrap();
    let other = text(&w, "Other.md");
    assert!(other.contains("[[Start]]"), "alias link kept: {other}");
}

#[test]
fn renaming_to_a_name_with_link_syntax_keeps_every_link_working() {
    let (_d, w) = ws();
    w.files.create("Old.md", "x").unwrap();
    w.files
        .create(
            "src.md",
            "see [[Old]] and ![[Old#Sec|shown]]\n[md](Old.md)\n",
        )
        .unwrap();
    w.files.rename("Old.md", "Notes (v2) #1.md", true).unwrap();
    let src = text(&w, "src.md");
    assert!(
        src.contains("[Notes (v2) #1](Notes%20%28v2%29%20%231.md)"),
        "{src}"
    );
    assert!(
        src.contains("![shown](Notes%20%28v2%29%20%231.md#Sec)"),
        "{src}"
    );
    assert!(src.contains("[md](Notes%20%28v2%29%20%231.md)"), "{src}");
    let back = w.index().backlinks("Notes (v2) #1.md").unwrap();
    assert!(back.iter().any(|b| b.source == "src.md"), "{back:?}");
    let links = crate::parse::parse(&src).links;
    assert_eq!(links.len(), 3);
    assert!(
        links
            .iter()
            .all(|l| l.target == "Notes (v2) #1.md" || l.target == "Notes (v2) #1"),
        "{links:?}"
    );
}

#[test]
fn finds_unlinked_mentions_and_links_them() {
    assert_eq!(
        find_mentions(
            "---\ntitle: Plan\n---\nThe plan is ready.\n[[Plan]] and `plan` and planning\nsee [x](Plan.md) then Plan",
            "Plan"
        ),
        vec![(4, 4, "plan".to_string()), (6, 22, "Plan".to_string())]
    );
    let (_d, w) = ws();
    w.files.create("Roadmap.md", "# Roadmap").unwrap();
    w.files
        .create(
            "Notes.md",
            "Talked about the roadmap today.\nAlready linked elsewhere: no.",
        )
        .unwrap();
    w.files
        .create("Linked.md", "See [[Roadmap]], the roadmap.")
        .unwrap();
    let m = w.links.unlinked_mentions("Roadmap.md", 10).unwrap();
    assert_eq!(m.len(), 1, "a note that already links isn't listed: {m:?}");
    assert_eq!(
        (m[0].source.as_str(), m[0].line, m[0].text.as_str()),
        ("Notes.md", 1, "roadmap")
    );
    w.links
        .link_mention("Notes.md", 1, "roadmap", "Roadmap.md")
        .unwrap();
    assert!(text(&w, "Notes.md").starts_with("Talked about the [[Roadmap|roadmap]] today."));

    // A name `[[...]]` can't hold becomes a Markdown link that resolves back to the note.
    w.files.create("C# Basics.md", "# C#").unwrap();
    w.files
        .create("Lessons/Intro.md", "Read C# Basics first.")
        .unwrap();
    w.links
        .link_mention("Lessons/Intro.md", 1, "C# Basics", "C# Basics.md")
        .unwrap();
    assert_eq!(
        text(&w, "Lessons/Intro.md"),
        "Read [C# Basics](../C%23%20Basics.md) first."
    );
    assert_eq!(
        w.links.backlinks("C# Basics.md").unwrap().len(),
        1,
        "the new link counts as a backlink"
    );
    assert!(
        w.links
            .unlinked_mentions("Roadmap.md", 10)
            .unwrap()
            .is_empty()
    );
}

/// A vault where three notes link to `A.md`, with its history in a file so a restart sees it.
fn linked_vault() -> (tempfile::TempDir, std::path::PathBuf, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        ("A.md", "# A"),
        ("Notes/One.md", "See [[A]]."),
        ("Locked/Two.md", "See [[A]]."),
        ("Notes/Three.md", "See [[A]]."),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let db = dir.path().join(".history-test.db");
    let w = Workspace::with_history_file(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
        &db,
    );
    w.sync(|_, _| {}).unwrap();
    (dir, db, w)
}

#[test]
fn the_link_graph_holds_notes_links_and_missing_notes() {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        (
            "A.md",
            "[[B]] twice [[B#Part]], [[a]] itself, ![[photo.png]], [[Ghost]] and [[ghost]]",
        ),
        (
            "Sub/B.md",
            "Back to [A](../A.md) and [site](https://example.com).",
        ),
        ("C.md", "No links."),
        ("photo.png", ""),
        (
            "Board.canvas",
            r#"{"nodes":[{"id":"1","type":"file","file":"C.md"}],"edges":[]}"#,
        ),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let w = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    );
    w.sync(|_, _| {}).unwrap();
    let g = w.links.graph().unwrap();
    let ids: Vec<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(
        ids,
        ["A.md", "Board.canvas", "C.md", "Sub/B.md", "missing:ghost"]
    );
    let ghost = g.nodes.last().unwrap();
    assert!(ghost.missing && ghost.path.is_none());
    let edges: Vec<(&str, &str)> = g
        .edges
        .iter()
        .map(|e| (e.source.as_str(), e.target.as_str()))
        .collect();
    assert_eq!(
        edges,
        [
            ("A.md", "Sub/B.md"),
            ("A.md", "missing:ghost"),
            ("Board.canvas", "C.md"),
            ("Sub/B.md", "A.md"),
        ]
    );
}

/// A vault from `(path, content)` pairs, synced, seen by an agent under `rules`.
fn agent_vault(files: &[(&str, &str)], rules: Vec<AgentRule>) -> (tempfile::TempDir, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in files {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let w = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    )
    .with_agent_rules(rules)
    .with_source(Source::Agent);
    w.sync(|_, _| {}).unwrap();
    (dir, w)
}

#[test]
fn outline_and_queries_treat_notes_hidden_from_agents_as_missing() {
    let (_d, w) = agent_vault(
        &[
            ("Open.md", "[[Salary]] and [[Plan]] and [[Nope]]"),
            ("Plan.md", "plan"),
            ("Private/Salary.md", "[[Plan]]"),
        ],
        vec![rule("Private", Access::Hidden)],
    );
    let links = w.links.outline("Open.md").unwrap().links;
    let resolved: Vec<(&str, Option<&str>)> = links
        .iter()
        .map(|l| (l.target.as_str(), l.resolved.as_deref()))
        .collect();
    assert_eq!(
        resolved,
        [("Salary", None), ("Plan", Some("Plan.md")), ("Nope", None)]
    );
    // A hidden note can't be named in a query: same answer as a note that doesn't exist.
    for q in [
        "linked-from:Salary",
        "links-to:Salary",
        "linked-from:Private/Salary",
    ] {
        let hidden = w.query(q).unwrap_err().to_string();
        let missing = w
            .query(&q.replace("Salary", "Nope"))
            .unwrap_err()
            .to_string();
        assert_eq!(hidden, missing.replace("Nope", "Salary"), "{q}");
    }
    assert_eq!(w.query("linked-from:Open").unwrap().rows.len(), 1);
}

#[test]
fn search_keeps_looking_past_many_hidden_hits() {
    let mut files: Vec<(String, String)> = (0..130)
        .map(|i| {
            (
                format!("Private/n{i}.md"),
                "zebra zebra zebra zebra".to_string(),
            )
        })
        .collect();
    for i in 0..3 {
        files.push((
            format!("Open{i}.md"),
            format!("zebra {}", "filler ".repeat(200)),
        ));
    }
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(p, c)| (p.as_str(), c.as_str()))
        .collect();
    let (_d, w) = agent_vault(&refs, vec![rule("Private", Access::Hidden)]);
    let hits = w.search("zebra", 3).unwrap();
    let paths: BTreeSet<&str> = hits.iter().map(|h| h.path.as_str()).collect();
    assert_eq!(paths, BTreeSet::from(["Open0.md", "Open1.md", "Open2.md"]));
}

#[cfg(unix)]
#[test]
fn a_link_into_a_hidden_folder_shows_agents_nothing_through_it() {
    let (d, _) = agent_vault(
        &[
            ("Private/Secret.md", "the salary is zebra42 #pay [[Open]]"),
            ("Open.md", "open"),
            ("Notes/Daily.md", "daily"),
        ],
        vec![],
    );
    std::os::unix::fs::symlink(d.path().join("Private"), d.path().join("Public")).unwrap();
    std::os::unix::fs::symlink(
        d.path().join("Private/Secret.md"),
        d.path().join("Notes/Link.md"),
    )
    .unwrap();
    let w = Workspace::new(Vault::open(d.path()).unwrap(), Index::in_memory().unwrap());
    w.sync(|_, _| {}).unwrap();
    // The app sees the alias like any folder.
    assert!(w.search("zebra42", 10).unwrap().len() >= 2);
    let w = w
        .with_agent_rules(vec![rule("Private", Access::Hidden)])
        .with_source(Source::Agent);
    let listed: Vec<String> = w
        .files
        .list("", true)
        .unwrap()
        .into_iter()
        .map(|e| e.path)
        .collect();
    assert_eq!(listed, ["Notes", "Notes/Daily.md", "Open.md"]);
    assert!(w.search("zebra42", 10).unwrap().is_empty());
    assert!(w.query("zebra42").unwrap().rows.is_empty());
    assert!(w.links.backlinks("Open.md").unwrap().is_empty());
    assert!(w.tags().unwrap().is_empty());
    assert!(w.paths_with_tag("pay").unwrap().is_empty());
    assert!(
        w.links
            .graph()
            .unwrap()
            .nodes
            .iter()
            .all(|n| n.id == "Open.md" || n.id == "Notes/Daily.md")
    );
    assert!(matches!(
        w.files.read("Public/Secret.md"),
        Err(Error::NotFound(_))
    ));
}

#[test]
fn a_move_linked_from_a_hidden_note_goes_ahead_and_stays_unfinished() {
    let (d, w) = agent_vault(
        &[
            ("A.md", "a"),
            ("Notes/One.md", "See [[A]]."),
            ("Private/Two.md", "See [[A]]."),
        ],
        vec![rule("Private", Access::Hidden)],
    );
    let moved = w.files.rename("A.md", "B.md", true).unwrap();
    assert_eq!(moved.updated_links_in, ["Notes/One.md"]);
    // The hidden note is left for the person, unnamed.
    assert_eq!(moved.failed_links_in.len(), 1);
    assert_eq!(moved.failed_links_in[0].path, HIDDEN_NOTE);
    assert_eq!(disk(&d, "Private/Two.md"), "See [[A]].");
    assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
}

#[test]
fn versions_dont_follow_a_note_moved_into_a_hidden_folder_outside_mosaic() {
    let (d, w) = agent_vault(&[("Notes/Plan.md", "v1")], vec![]);
    w.files.write("Notes/Plan.md", "v2", None).unwrap();
    w.files.create("Notes/Gone.md", "bye").unwrap();
    w.files.delete("Notes/Gone.md").unwrap();
    let ids: Vec<i64> = w
        .files
        .history("Notes/Plan.md", 10)
        .unwrap()
        .iter()
        .map(|v| v.id)
        .collect();
    assert!(!ids.is_empty());
    // Finder moves the note into the hidden folder.
    std::fs::create_dir_all(d.path().join("Private")).unwrap();
    std::fs::rename(
        d.path().join("Notes/Plan.md"),
        d.path().join("Private/Plan.md"),
    )
    .unwrap();
    let w = w.with_agent_rules(vec![rule("Private", Access::Hidden)]);
    for &id in &ids {
        assert!(
            matches!(w.files.version_content(id), Err(Error::NotFound(m)) if m == format!("version {id}"))
        );
    }
    assert!(matches!(
        w.files.history("Notes/Plan.md", 10),
        Err(Error::NotFound(_))
    ));
    // A new note at the old name doesn't bring them back.
    w.files.create("Notes/Plan.md", "new").unwrap();
    let shown: Vec<i64> = w
        .files
        .history("Notes/Plan.md", 10)
        .unwrap()
        .iter()
        .map(|v| v.id)
        .collect();
    for id in &ids {
        assert!(!shown.contains(id));
        assert!(w.files.version_content(*id).is_err());
    }
    // A note Mosaic deleted keeps its versions, so it can still be brought back.
    let gone = w.files.history("Notes/Gone.md", 10).unwrap();
    assert!(w.files.version_content(gone.last().unwrap().id).is_ok());
}

#[test]
fn a_move_out_of_a_hidden_folder_doesnt_name_it() {
    let (_d, w) = agent_vault(&[("Private/Plan.md", "plan")], vec![]);
    w.files.rename("Private/Plan.md", "Plan.md", true).unwrap();
    let w = w.with_agent_rules(vec![rule("Private", Access::Hidden)]);
    let versions = w.files.history("Plan.md", 10).unwrap();
    let moved = versions.iter().find(|v| v.action == "renamed").unwrap();
    assert_eq!(moved.from_path, None);
    assert!(
        w.files
            .activity(10)
            .unwrap()
            .iter()
            .all(|v| v.from_path.is_none())
    );
    let id = moved.id;
    assert!(
        matches!(w.files.undo_detailed(id), Err(Error::NotFound(m)) if m == format!("change {id}"))
    );
}

#[test]
fn the_link_graph_leaves_out_notes_hidden_from_agents() {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        ("Open.md", "[[Secret/Plan]] and [[Shared ghost]]"),
        (
            "Secret/Plan.md",
            "[[Open]], [[Shared ghost]] and [[Secret ghost]]",
        ),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let w = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    );
    w.sync(|_, _| {}).unwrap();
    assert_eq!(w.links.graph().unwrap().nodes.len(), 4);
    // The app sees everything; agents don't see the hidden folder.
    let w = w.with_agent_rules(vec![rule("Secret", Access::Hidden)]);
    assert_eq!(w.links.graph().unwrap().nodes.len(), 4);
    let w = w.with_source(Source::Agent);
    let g = w.links.graph().unwrap();
    let ids: Vec<&str> = g.nodes.iter().map(|n| n.id.as_str()).collect();
    assert_eq!(ids, ["Open.md", "missing:shared ghost"]);
    let edges: Vec<(&str, &str)> = g
        .edges
        .iter()
        .map(|e| (e.source.as_str(), e.target.as_str()))
        .collect();
    assert_eq!(edges, [("Open.md", "missing:shared ghost")]);
}

#[test]
fn tag_counts_leave_out_notes_hidden_from_agents() {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        ("Open/A.md", "#area/work #Solo"),
        ("Open/B.md", "#area #area/home"),
        ("Secret/C.md", "#area/work #secret"),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let w = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    );
    w.sync(|_, _| {}).unwrap();
    let w = w
        .with_agent_rules(vec![rule("Secret", Access::Hidden)])
        .with_source(Source::Agent);
    let counts: Vec<(String, usize)> = w
        .tags()
        .unwrap()
        .into_iter()
        .map(|t| (t.tag, t.count))
        .collect();
    // A tag counts its nested tags' notes too (`area` has A and B), as `paths_with_tag` does, and
    // the list is in the usual order: most notes first, then by byte order.
    assert_eq!(
        counts,
        [
            ("area".to_string(), 2),
            ("Solo".to_string(), 1),
            ("area/home".to_string(), 1),
            ("area/work".to_string(), 1),
        ]
    );
    for (tag, count) in &counts {
        assert_eq!(w.paths_with_tag(tag).unwrap().len(), *count, "{tag}");
    }
}

#[test]
fn tag_counts_match_what_a_click_finds_with_and_without_hidden_folders() {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        ("Open/A.md", "#a"),
        ("Open/B.md", "#a #b #area/work"),
        ("Open/E.md", "#area"),
        ("Open/F.md", "#plan"),
        ("Secret/C.md", "#b #PLAN #secret #a/hidden"),
        ("Secret/D.md", "#b #PLAN"),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let w = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    );
    w.sync(|_, _| {}).unwrap();
    let w = w.with_agent_rules(vec![rule("Secret", Access::Hidden)]);
    let counts = |w: &Workspace| -> Vec<(String, usize)> {
        let counts: Vec<(String, usize)> = w
            .tags()
            .unwrap()
            .into_iter()
            .map(|t| (t.tag, t.count))
            .collect();
        // The number shown is the number a click on the tag finds, under the same rules.
        for (tag, count) in &counts {
            assert_eq!(w.paths_with_tag(tag).unwrap().len(), *count, "{tag}");
        }
        counts
    };
    let owned = |v: &[(&str, usize)]| -> Vec<(String, usize)> {
        v.iter().map(|(t, n)| (t.to_string(), *n)).collect()
    };

    // The app sees everything: `a` counts `#a/hidden`, `area` counts `#area/work`, each note once,
    // and `PLAN` (two notes) beats `plan` (one). Ties go by byte order, capitals first.
    let w = w.with_source(Source::App);
    assert_eq!(
        counts(&w),
        owned(&[
            ("PLAN", 3),
            ("a", 3),
            ("b", 3),
            ("area", 2),
            ("a/hidden", 1),
            ("area/work", 1),
            ("secret", 1),
        ])
    );

    // An agent sees neither the hidden notes' tags nor their spelling, and the list is still sorted.
    let w = w.with_source(Source::Agent);
    assert_eq!(
        counts(&w),
        owned(&[
            ("a", 2),
            ("area", 2),
            ("area/work", 1),
            ("b", 1),
            ("plan", 1),
        ])
    );
}

fn lock(dir: &std::path::Path, locked: bool) {
    use std::os::unix::fs::PermissionsExt;
    let mode = if locked { 0o555 } else { 0o755 };
    std::fs::set_permissions(dir.join("Locked"), std::fs::Permissions::from_mode(mode)).unwrap();
}

#[test]
fn a_link_that_cant_be_rewritten_is_reported_and_can_be_fixed_later() {
    let (d, _db, w) = linked_vault();
    lock(d.path(), true);
    let renamed = w.files.rename("A.md", "B.md", true);
    lock(d.path(), false);

    // The move happened and the other notes followed; the failure is reported, not an error.
    let renamed = renamed.unwrap();
    assert_eq!(renamed.path, "B.md");
    assert_eq!(
        renamed.updated_links_in,
        vec!["Notes/One.md", "Notes/Three.md"]
    );
    assert_eq!(renamed.failed_links_in.len(), 1);
    assert_eq!(renamed.failed_links_in[0].path, "Locked/Two.md");
    assert_eq!(text(&w, "Locked/Two.md"), "See [[A]].");

    let open = w.files.unfinished_renames().unwrap();
    assert_eq!(
        (open.len(), open[0].from.as_str(), open[0].to.as_str()),
        (1, "A.md", "B.md")
    );
    let fixed = w.files.fix_links(open[0].id).unwrap();
    assert_eq!(fixed.updated_links_in, vec!["Locked/Two.md"]);
    assert!(fixed.failed_links_in.is_empty());
    assert_eq!(text(&w, "Locked/Two.md"), "See [[B]].");
    assert_eq!(text(&w, "Notes/One.md"), "See [[B]].");
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    assert!(w.files.fix_links(open[0].id).is_err());
}

#[test]
fn a_move_interrupted_before_its_links_is_finished_after_a_restart() {
    let (d, db, w) = linked_vault();
    // Mosaic stopped right after moving the file: journaled, moved, no link rewritten.
    let sources = ["Locked/Two.md", "Notes/One.md", "Notes/Three.md"].map(String::from);
    w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
    w.vault.rename("A.md", "B.md").unwrap();
    drop(w);

    let w = Workspace::with_history_file(
        Vault::open(d.path()).unwrap(),
        Index::in_memory().unwrap(),
        &db,
    );
    w.sync(|_, _| {}).unwrap();
    let open = w.files.unfinished_renames().unwrap();
    assert_eq!(open.len(), 1);
    let fixed = w.files.fix_links(open[0].id).unwrap();
    assert_eq!(fixed.updated_links_in.len(), 3);
    for p in sources {
        assert_eq!(text(&w, &p), "See [[B]].");
    }
    assert!(w.files.unfinished_renames().unwrap().is_empty());
}

#[test]
fn fixing_an_interrupted_move_also_moves_its_history_index_and_bookmarks() {
    let (d, db, w) = linked_vault();
    w.files.write("A.md", "# A\nzebra", None).unwrap();
    w.files.add_bookmark("A.md").unwrap();
    // Mosaic stopped right after moving the file, before anything followed it.
    w.hist().begin_rename("A.md", "B.md", &[]).unwrap();
    w.vault.rename("A.md", "B.md").unwrap();
    drop(w);

    let w = Workspace::with_history_file(
        Vault::open(d.path()).unwrap(),
        Index::in_memory().unwrap(),
        &db,
    );
    let open = w.files.unfinished_renames().unwrap();
    w.files.fix_links(open[0].id).unwrap();
    assert!(w.files.history("A.md", 10).unwrap().is_empty());
    assert!(w.files.history("B.md", 10).unwrap().len() >= 2);
    let marks: Vec<String> = w.files.bookmarks().into_iter().map(|b| b.path).collect();
    assert!(marks.contains(&"B.md".to_string()) && !marks.contains(&"A.md".to_string()));
    assert_eq!(hits(&w, "zebra"), ["B.md"]);
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    // Running it again changes nothing: there is nothing left to fix.
    assert!(w.files.fix_links(open[0].id).is_err());
}

#[test]
fn moving_a_folder_and_a_file_inside_it_moves_everything_once() {
    let (d, w) = empty_ws();
    for p in ["A/x.md", "C.md"] {
        w.files.write(p, "x", None).unwrap();
    }
    let paths = ["A", "A/x.md", "C.md", "C.md"].map(String::from);
    let moved = w.files.move_into(&paths, "B").unwrap();
    let moved: Vec<&str> = moved.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(moved, ["B/A", "B/C.md"]);
    assert!(d.path().join("B/A/x.md").exists() && d.path().join("B/C.md").exists());
}

#[test]
fn a_refused_rename_leaves_no_move_to_fix() {
    let (d, db, w) = linked_vault();
    std::fs::write(d.path().join("B.md"), "# B").unwrap();
    w.sync(|_, _| {}).unwrap();
    assert!(matches!(
        w.files.rename("A.md", "B.md", true),
        Err(Error::AlreadyExists(_))
    ));
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");

    // Refused by the disk after it was journaled (the check above can't see this one).
    std::fs::create_dir_all(d.path().join("Box")).unwrap();
    std::fs::write(d.path().join("Box/C.md"), "x").unwrap();
    w.sync(|_, _| {}).unwrap();
    assert!(w.files.rename("A.md", "Box/C.md/A.md", true).is_err());
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    assert!(d.path().join("A.md").exists());

    // A row an older version left open is closed without touching any note: on open, and
    // by fix_links if one is opened meanwhile.
    let sources = ["Notes/One.md".to_string()];
    History::open_at(&db)
        .unwrap()
        .begin_rename("A.md", "B.md", &sources)
        .unwrap();
    drop(w);
    let w = Workspace::with_history_file(
        Vault::open(d.path()).unwrap(),
        Index::in_memory().unwrap(),
        &db,
    );
    w.sync(|_, _| {}).unwrap();
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    let id = w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
    let fixed = w.files.fix_links(id).unwrap();
    assert!(fixed.updated_links_in.is_empty());
    assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    // Even a move that did happen isn't "fixed" once its old name is a note again.
    let id = w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
    w.hist().moved_to(id, "B.md").unwrap();
    assert!(w.files.fix_links(id).unwrap().updated_links_in.is_empty());
    assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
}

/// `linked_vault`'s files, opened by an agent with these folder rules.
fn linked_agent(d: &std::path::Path, db: &std::path::Path, rules: Vec<AgentRule>) -> Workspace {
    let w = Workspace::with_history_file(Vault::open(d).unwrap(), Index::in_memory().unwrap(), db)
        .with_source(Source::Agent)
        .with_agent_rules(rules);
    w.sync(|_, _| {}).unwrap();
    w
}

fn rule(path: &str, access: Access) -> AgentRule {
    AgentRule {
        path: path.into(),
        access,
        written_as: None,
    }
}

/// `linked_vault` after a move from A.md to B.md that stopped before rewriting any link.
fn interrupted_move() -> (tempfile::TempDir, std::path::PathBuf) {
    let (d, db, w) = linked_vault();
    let sources = ["Locked/Two.md", "Notes/One.md", "Notes/Three.md"].map(String::from);
    w.hist().begin_rename("A.md", "B.md", &sources).unwrap();
    w.vault.rename("A.md", "B.md").unwrap();
    (d, db)
}

fn disk(d: &tempfile::TempDir, p: &str) -> String {
    std::fs::read_to_string(d.path().join(p)).unwrap()
}

#[test]
fn an_agents_fix_links_goes_through_review_and_keeps_hidden_notes_hidden() {
    let (d, db) = interrupted_move();
    let w = linked_agent(
        d.path(),
        &db,
        vec![
            rule("Locked", Access::Hidden),
            rule("Notes/Three.md", Access::Review),
        ],
    );
    let open = w.files.unfinished_renames().unwrap();
    assert_eq!(open.len(), 1);
    let fixed = w.files.fix_links(open[0].id).unwrap();
    assert_eq!(fixed.updated_links_in, vec!["Notes/One.md"]);
    assert_eq!(disk(&d, "Notes/One.md"), "See [[B]].");
    // The hidden note is reported without its name, and left alone.
    assert_eq!(fixed.failed_links_in.len(), 1);
    assert_eq!(fixed.failed_links_in[0].path, HIDDEN_NOTE);
    assert!(!fixed.failed_links_in[0].error.contains("Locked"));
    assert_eq!(disk(&d, "Locked/Two.md"), "See [[A]].");
    // The reviewed note is proposed, not written.
    assert_eq!(fixed.proposed_links_in.len(), 1, "{fixed:?}");
    let review = fixed.proposed_links_in[0].review;
    assert_eq!(fixed.proposed_links_in[0].path, "Notes/Three.md");
    assert_eq!(disk(&d, "Notes/Three.md"), "See [[A]].");
    assert_eq!(text(&w, "Notes/Three.md"), "See [[B]].");

    // Running it again keeps the one proposal, and the move stays open until it's accepted.
    let again = w.files.fix_links(open[0].id).unwrap();
    assert!(again.updated_links_in.is_empty(), "{again:?}");
    assert_eq!(
        again.proposed_links_in,
        vec![ProposedLink {
            path: "Notes/Three.md".into(),
            review
        }]
    );
    assert_eq!(w.review().list(true, 10).unwrap().len(), 1);
    assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
}

#[test]
fn an_agents_fix_links_outside_its_allowlist_is_proposed() {
    let (d, db) = interrupted_move();
    let w = linked_agent(d.path(), &db, vec![]).with_change_allowlist(vec!["Notes".into()]);
    let open = w.files.unfinished_renames().unwrap();
    let fixed = w.files.fix_links(open[0].id).unwrap();
    assert_eq!(
        fixed.updated_links_in,
        vec!["Notes/One.md", "Notes/Three.md"]
    );
    assert_eq!(fixed.proposed_links_in.len(), 1, "{fixed:?}");
    assert_eq!(fixed.proposed_links_in[0].path, "Locked/Two.md");
    assert_eq!(disk(&d, "Locked/Two.md"), "See [[A]].");
    assert_eq!(w.files.unfinished_renames().unwrap().len(), 1);
}

const B0: &str = "See [A](../Daily/A.md) and [E](../Daily/Sub/E.md).";
const B_A2: &str = "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).";

#[test]
fn folders_are_made_only_where_the_agent_may_change_files_directly() {
    let (d, _person, agent) = daily_vault(Some(&["Daily"]));
    let agent = agent.with_agent_rules(vec![rule("Projects", Access::Review)]);
    agent.files.mkdir("Daily/New").unwrap();
    assert!(d.path().join("Daily/New").is_dir());
    for path in ["Projects/New", "Elsewhere/Deep"] {
        let e = agent.files.mkdir(path).unwrap_err();
        assert_eq!(e.code(), "denied", "{path}: {e}");
        assert!(!d.path().join(path).exists());
    }
    // A move that is only proposed leaves no folder behind.
    let moved = agent
        .files
        .move_into(&["Projects/B.md".to_string()], "Projects/Archive")
        .unwrap();
    assert!(moved[0].review.is_some());
    assert!(!d.path().join("Projects/Archive").exists());
    // A direct one makes it.
    agent.files.create("Daily/Z.md", "z").unwrap();
    agent
        .files
        .move_into(&["Daily/Z.md".to_string()], "Daily/Old")
        .unwrap();
    assert!(d.path().join("Daily/Old/Z.md").is_file());
}

/// `Projects/B.md` links into `Daily` from outside it; `Daily/C.md` and `Daily/Sub/D.md` link
/// from inside. Returns the person's workspace and an agent's, restricted to `may_change`.
fn daily_vault(may_change: Option<&[&str]>) -> (tempfile::TempDir, Workspace, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    for (p, c) in [
        ("Daily/A.md", "# A"),
        ("Daily/C.md", "See [[A]] and [E](Sub/E.md)."),
        ("Daily/Sub/E.md", "# E"),
        ("Daily/Sub/D.md", "Up: [A](../A.md)"),
        ("Projects/B.md", B0),
    ] {
        let full = dir.path().join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    let db = dir.path().join(".history-test.db");
    let open = || {
        Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &db,
        )
    };
    let person = open();
    person.sync(|_, _| {}).unwrap();
    let mut agent = open().with_source(Source::Agent);
    if let Some(paths) = may_change {
        agent = agent.with_change_allowlist(paths.iter().map(|p| p.to_string()).collect());
    }
    agent.sync(|_, _| {}).unwrap();
    (dir, person, agent)
}

/// The restricted agent's move changed links in `Projects/B.md` only as a proposal, which the
/// result lists, and left the move unfinished.
fn proposed_for_b(d: &tempfile::TempDir, agent: &Workspace, r: &Renamed, before: &str) {
    assert_eq!(disk(d, "Projects/B.md"), before, "{r:?}");
    assert_eq!(r.proposed_links_in.len(), 1, "{r:?}");
    assert_eq!(r.proposed_links_in[0].path, "Projects/B.md");
    assert!(r.failed_links_in.is_empty(), "{r:?}");
    let proposals = agent.review().list(false, 10).unwrap();
    assert_eq!(proposals.len(), 1, "{proposals:?}");
    assert_eq!(
        (proposals[0].id, proposals[0].path.as_str()),
        (r.proposed_links_in[0].review, "Projects/B.md")
    );
    assert_eq!(agent.files.unfinished_renames().unwrap().len(), 1);
}

#[test]
fn a_restricted_agents_rename_proposes_link_changes_outside_its_allowlist() {
    let (d, person, agent) = daily_vault(Some(&["Daily"]));
    let r = agent
        .files
        .rename("Daily/A.md", "Daily/A2.md", true)
        .unwrap();
    assert_eq!(r.path, "Daily/A2.md");
    assert_eq!(r.updated_links_in, vec!["Daily/C.md", "Daily/Sub/D.md"]);
    assert_eq!(disk(&d, "Daily/C.md"), "See [[A2]] and [E](Sub/E.md).");
    assert_eq!(disk(&d, "Daily/Sub/D.md"), "Up: [A](../A2.md)");
    proposed_for_b(&d, &agent, &r, B0);
    // The agent reads its proposal.
    assert_eq!(text(&agent, "Projects/B.md"), B_A2);

    // Once the person accepts, fix_links finishes the move.
    person
        .review()
        .accept(r.proposed_links_in[0].review, false)
        .unwrap();
    assert_eq!(disk(&d, "Projects/B.md"), B_A2);
    let id = agent.files.unfinished_renames().unwrap()[0].id;
    let fixed = agent.files.fix_links(id).unwrap();
    assert!(fixed.proposed_links_in.is_empty(), "{fixed:?}");
    assert!(agent.files.unfinished_renames().unwrap().is_empty());
}

#[test]
fn a_restricted_agents_move_and_folder_rename_propose_link_changes_outside_its_allowlist() {
    let (d, _person, agent) = daily_vault(Some(&["Daily"]));
    let moved = agent
        .files
        .move_into(&["Daily/A.md".to_string()], "Daily/Archive")
        .unwrap();
    assert_eq!(moved.len(), 1);
    assert_eq!(moved[0].path, "Daily/Archive/A.md");
    assert_eq!(moved[0].updated_links_in, vec!["Daily/Sub/D.md"]);
    assert_eq!(disk(&d, "Daily/Sub/D.md"), "Up: [A](../Archive/A.md)");
    proposed_for_b(&d, &agent, &moved[0], B0);
    assert_eq!(
        text(&agent, "Projects/B.md"),
        "See [A](../Daily/Archive/A.md) and [E](../Daily/Sub/E.md)."
    );

    let (d, _person, agent) = daily_vault(Some(&["Daily"]));
    let r = agent.files.rename("Daily/Sub", "Daily/Sub2", true).unwrap();
    assert_eq!(r.path, "Daily/Sub2");
    assert!(
        r.updated_links_in.contains(&"Daily/C.md".to_string()),
        "{r:?}"
    );
    assert!(disk(&d, "Daily/C.md").contains("[[A]]"));
    assert!(!disk(&d, "Daily/C.md").contains("Sub/E"));
    proposed_for_b(&d, &agent, &r, B0);
    assert_eq!(
        text(&agent, "Projects/B.md"),
        "See [A](../Daily/A.md) and [E](../Daily/Sub2/E.md)."
    );
}

#[test]
fn a_restricted_agents_rename_builds_on_its_pending_proposal() {
    let (d, person, agent) = daily_vault(Some(&["Daily"]));
    let first = agent
        .files
        .write(
            "Projects/B.md",
            "See [A](../Daily/A.md) and [E](../Daily/Sub/E.md).\nMore.",
            None,
        )
        .unwrap()
        .review
        .expect("a proposal");
    let r = agent
        .files
        .rename("Daily/A.md", "Daily/A2.md", true)
        .unwrap();
    // The same proposal now carries both changes; nothing is written outside Daily.
    assert_eq!(r.proposed_links_in[0].review, first);
    proposed_for_b(&d, &agent, &r, B0);
    assert_eq!(
        text(&agent, "Projects/B.md"),
        "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).\nMore."
    );
    person.review().accept(first, false).unwrap();
    let id = agent.files.unfinished_renames().unwrap()[0].id;
    agent.files.fix_links(id).unwrap();
    assert!(agent.files.unfinished_renames().unwrap().is_empty());
    assert_eq!(
        disk(&d, "Projects/B.md"),
        "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).\nMore."
    );
}

#[test]
fn an_unrestricted_agents_and_the_apps_renames_rewrite_links_directly() {
    for app in [false, true] {
        let (d, person, agent) = daily_vault(None);
        let w = if app { &person } else { &agent };
        let r = w.files.rename("Daily/A.md", "Daily/A2.md", true).unwrap();
        assert!(r.proposed_links_in.is_empty(), "{r:?}");
        assert_eq!(
            r.updated_links_in,
            vec!["Daily/C.md", "Daily/Sub/D.md", "Projects/B.md"]
        );
        assert_eq!(disk(&d, "Projects/B.md"), B_A2);
        assert!(w.files.unfinished_renames().unwrap().is_empty());
        assert!(w.review().list(false, 10).unwrap().is_empty());
    }
}

#[test]
fn moves_with_hidden_names_are_not_listed_for_agents() {
    let (d, db) = interrupted_move();
    let w = linked_agent(d.path(), &db, vec![rule("B.md", Access::Hidden)]);
    assert!(w.files.unfinished_renames().unwrap().is_empty());
    let w = linked_agent(d.path(), &db, vec![]);
    let id = w.files.unfinished_renames().unwrap()[0].id;
    let w = linked_agent(d.path(), &db, vec![rule("B.md", Access::Hidden)]);
    assert!(matches!(w.files.fix_links(id), Err(Error::Invalid(_))));
}

#[test]
fn an_agents_undo_outside_its_allowlist_is_proposed() {
    let (d, w) = agent_ws();
    w.files
        .patch("Ideas.md", "Ideas", "Thoughts", None)
        .unwrap();
    let id = w.files.activity(10).unwrap()[0].id;
    let edited = disk(&d, "Ideas.md");
    let w = w.with_change_allowlist(vec!["Daily".into()]);
    let undone = w.files.undo_detailed(id).unwrap();
    assert_eq!(undone.path, "Ideas.md");
    let review = undone.review.expect("a proposal");
    assert_eq!(disk(&d, "Ideas.md"), edited);
    let proposals = w.review().list(true, 10).unwrap();
    assert_eq!(
        (proposals[0].id, proposals[0].status.as_str()),
        (review, "pending")
    );
}

#[test]
fn hidden_files_read_as_missing_to_task_version_undo_and_alias_tools() {
    let (_d, w) = agent_ws();
    w.files
        .patch("Ideas.md", "Ideas", "Thoughts", None)
        .unwrap();
    let id = w.files.activity(10).unwrap()[0].id;
    assert!(w.aliases().unwrap().iter().any(|(_, p)| p == "Home.md"));
    let w = w.with_agent_rules(vec![
        rule("Ideas.md", Access::Hidden),
        rule("Home.md", Access::Hidden),
    ]);
    // A stale line would be a conflict carrying the file's hash; hidden, it is just missing.
    assert!(matches!(
        w.files.set_task("Ideas.md", 1, "no such task", true),
        Err(Error::NotFound(_))
    ));
    assert!(
        matches!(w.files.version_content(id), Err(Error::NotFound(m)) if m == format!("version {id}"))
    );
    assert!(
        matches!(w.files.undo_detailed(id), Err(Error::NotFound(m)) if m == format!("change {id}"))
    );
    assert!(w.aliases().unwrap().iter().all(|(_, p)| p != "Home.md"));
    assert!(matches!(
        w.links
            .link_mention("Projects/Plan.md", 1, "Home", "Home.md"),
        Err(Error::NotFound(_))
    ));
}

#[test]
fn shown_hidden_files_follow_folder_rules_and_stay_out_of_every_other_tool() {
    let (d, w) = agent_ws();
    for file in [".claude/settings.json", "Projects/.github/ci.yml"] {
        let path = d.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "{}").unwrap();
    }
    let listed = |w: &Workspace| -> Vec<String> {
        w.files
            .list_with_hidden("", true)
            .unwrap()
            .into_iter()
            .map(|e| e.path)
            .filter(|p| crate::vault::is_hidden_path(p))
            .collect()
    };
    assert_eq!(listed(&w), vec![".claude", ".obsidian", "Projects/.github"]);
    assert_eq!(
        w.files
            .read_hidden(".claude/settings.json")
            .unwrap()
            .content
            .as_deref(),
        Some("{}")
    );
    // Ordinary paths keep going through `read`.
    assert!(w.files.read_hidden("Ideas.md").is_err());
    // The ordinary tools agents and the CLI use still treat hidden paths as outside the vault.
    assert!(w.files.read(".claude/settings.json").is_err());
    assert!(w.files.list(".claude", false).is_err());
    assert!(
        w.files
            .list("", true)
            .unwrap()
            .iter()
            .all(|e| !crate::vault::is_hidden_path(&e.path))
    );
    assert!(
        w.files
            .create(".claude/new.md", "x")
            .is_err_and(|e| matches!(e, Error::InvalidPath(_)))
    );
    // A rule hiding a folder hides the hidden files inside it too.
    let w = w.with_agent_rules(vec![rule("Projects", Access::Hidden)]);
    assert_eq!(listed(&w), vec![".claude", ".obsidian"]);
    assert!(matches!(
        w.files.list_with_hidden("Projects/.github", false),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        w.files.read_hidden("Projects/.github/ci.yml"),
        Err(Error::NotFound(_))
    ));
}

/// What lets the app patch its file tree instead of listing the vault again: a folder listed on its
/// own is exactly that folder's part of the whole listing, in the same order.
#[test]
fn a_folder_listed_as_the_tree_is_its_part_of_the_whole_listing() {
    // As the app sees the vault, then as an agent kept out of a folder does.
    tree_listings_match_the_whole_listing(ws(), false);
    tree_listings_match_the_whole_listing(agent_ws(), true);
}

fn tree_listings_match_the_whole_listing((d, w): (tempfile::TempDir, Workspace), agent: bool) {
    for file in [
        ".claude/settings.json",
        ".git/HEAD",
        ".gitignore",
        "Projects/.github/ci.yml",
        "Projects/Deep/Deeper/note.md",
        "Projects/Deep/Zeta.md",
        "Projects/Deep/alpha.md",
        "Projects/Deep/Beta.md",
        "Projects/deep 2/x.md",
        "Secret/Inner/s.md",
        "apple/a.md",
        "Banana/b.md",
    ] {
        let path = d.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "x").unwrap();
    }
    std::fs::create_dir_all(d.path().join("Projects/Empty")).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("Projects/Deep", d.path().join("Linked")).unwrap();
        std::os::unix::fs::symlink("..", d.path().join("Projects/Deep/Up")).unwrap();
    }
    let w = if agent {
        w.with_agent_rules(vec![rule("Secret", Access::Hidden)])
    } else {
        w
    };
    let paths = |entries: Vec<Entry>| entries.into_iter().map(|e| e.path).collect::<Vec<_>>();
    let parent = |p: &str| {
        p.rsplit_once('/')
            .map_or(String::new(), |(dir, _)| dir.to_string())
    };
    for hidden in [false, true] {
        let whole = if hidden {
            w.files.list_with_hidden("", true).unwrap()
        } else {
            w.files.list("", true).unwrap()
        };
        let folders: Vec<String> = std::iter::once(String::new())
            .chain(whole.iter().filter(|e| e.is_dir).map(|e| e.path.clone()))
            .collect();
        let whole = paths(whole);
        assert!(whole.contains(&"Projects/Deep/Deeper/note.md".to_string()));
        assert_eq!(whole.iter().any(|p| p.starts_with("Secret")), !agent);
        assert_eq!(whole.contains(&"Projects/.github".to_string()), hidden);
        #[cfg(unix)]
        assert!(
            folders.contains(&"Linked".to_string())
                && folders.contains(&"Projects/Deep/Up".to_string())
        );
        for dir in &folders {
            let children: Vec<String> = whole
                .iter()
                .filter(|p| &parent(p) == dir)
                .cloned()
                .collect();
            let inside: Vec<String> = whole
                .iter()
                .filter(|p| dir.is_empty() || p.starts_with(&format!("{dir}/")))
                .cloned()
                .collect();
            assert_eq!(
                paths(w.files.list_tree(dir, false, hidden).unwrap()),
                children,
                "children of {dir:?}, hidden: {hidden}"
            );
            assert_eq!(
                paths(w.files.list_tree(dir, true, hidden).unwrap()),
                inside,
                "inside {dir:?}, hidden: {hidden}"
            );
        }
        // Named by the whole listing, never walked: a linked folder, a hidden one.
        #[cfg(unix)]
        for dir in ["Linked", "Projects/Deep/Up"] {
            assert!(w.files.list_tree(dir, true, hidden).unwrap().is_empty());
            assert!(!w.files.list(dir, false).unwrap().is_empty());
        }
    }
    // The app opens a hidden folder with its own listing; as part of the tree it has nothing.
    assert!(
        w.files
            .list_tree(".claude", false, true)
            .unwrap()
            .is_empty()
    );
    if agent {
        // A folder the rules hide is refused, as by `list`.
        assert!(w.files.list_tree("Secret", true, false).is_err());
    } else {
        assert!(
            !w.files
                .list_with_hidden(".claude", false)
                .unwrap()
                .is_empty()
        );
    }
}

#[test]
fn a_move_interrupted_before_the_move_is_just_closed() {
    let (_d, _db, w) = linked_vault();
    let id = w
        .hist()
        .begin_rename("A.md", "B.md", &["Notes/One.md".to_string()])
        .unwrap();
    let fixed = w.files.fix_links(id).unwrap();
    assert_eq!(fixed.path, "A.md");
    assert!(fixed.updated_links_in.is_empty());
    assert_eq!(text(&w, "Notes/One.md"), "See [[A]].");
    assert!(w.files.unfinished_renames().unwrap().is_empty());
}

#[test]
fn a_complete_move_leaves_nothing_to_fix() {
    let (_d, _db, w) = linked_vault();
    let renamed = w.files.rename("A.md", "B.md", true).unwrap();
    assert_eq!(renamed.updated_links_in.len(), 3);
    assert!(renamed.failed_links_in.is_empty());
    assert!(w.files.unfinished_renames().unwrap().is_empty());
}

#[test]
fn the_link_graph_carries_each_notes_tags() {
    let (_d, w) = empty_ws();
    w.files
        .write(
            "A.md",
            "---\ntags: [project]\n---\n# A\n\n#Idea and #idea again, #area/work, [[B]]",
            None,
        )
        .unwrap();
    w.files.write("B.md", "No tags. [[Ghost]]", None).unwrap();
    let g = w.links.graph().unwrap();
    let tags = |id: &str| {
        g.nodes
            .iter()
            .find(|n| n.id == id)
            .map(|n| n.tags.clone())
            .unwrap()
    };
    let mut a = tags("A.md");
    a.sort();
    assert_eq!(a, ["Idea", "area/work", "project"]);
    assert!(tags("B.md").is_empty());
    assert!(tags("missing:ghost").is_empty());
}

#[test]
fn pdf_page_links_resolve_and_keep_their_page_through_renames() {
    let (_d, w) = empty_ws();
    w.files.import("Docs/sample.pdf", b"%PDF-1.4").unwrap();
    w.files
        .write(
            "Docs/sample highlights.md",
            "# Highlights: sample\n\n> Second page\n[[sample.pdf#page=2|p. 2]]\n\nAlso [p. 2](sample.pdf#page=2).\n",
            None,
        )
        .unwrap();
    let back = w.links.backlinks("Docs/sample.pdf").unwrap();
    assert!(
        back.iter().any(|b| b.source == "Docs/sample highlights.md"),
        "{back:?}"
    );
    w.files
        .rename("Docs/sample.pdf", "Papers/Paper.pdf", true)
        .unwrap();
    let note = text(&w, "Docs/sample highlights.md");
    assert!(note.contains("[[Paper.pdf#page=2|p. 2]]"), "{note}");
    assert!(
        note.contains("[p. 2](../Papers/Paper.pdf#page=2)"),
        "{note}"
    );
    assert!(
        w.links
            .backlinks("Papers/Paper.pdf")
            .unwrap()
            .iter()
            .any(|b| b.source == "Docs/sample highlights.md")
    );
}
