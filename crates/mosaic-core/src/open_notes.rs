//! What the app has open, for agents: which notes are in its tabs or in windows of their own, and
//! which one is in front (`get_open_notes`), and a way to show a note to the person (`open_in_app`).
//!
//! The app and the other processes (`mosaic mcp`, the CLI) meet in two files of the vault's state
//! folder, read and written under its lock like run requests: the app reports its tabs to
//! `open-notes.json`, and takes the notes it is asked to show from `open-requests.json` in the
//! poll it already runs (`tessera::POLL`).
//!
//! An agent learns nothing here that it couldn't read already: a note in a folder hidden from
//! agents is never named, and can't be asked for. Hiding a folder from agents is the control.

use crate::api::Workspace;
use crate::error::{Error, Result};
use crate::vault::normalize;
use crate::vault_state::VaultState;
use serde::{Deserialize, Serialize};

/// Notes waiting to be shown that the app hasn't picked up yet; more are refused.
pub const MAX_OPEN_REQUESTS: usize = 20;
/// A request the app didn't pick up within this long is dropped: a note that opens by itself
/// minutes after it was asked for (the app was started later) would only surprise.
pub const OPEN_REQUEST_TTL_SECS: i64 = 30;
/// The most tabs a report keeps.
pub const MAX_REPORTED_TABS: usize = 200;

/// The app's report of what it has open, as stored: every file open in a tab or in a window of
/// its own, hidden from agents or not.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenNotes {
    /// The file the person is looking at: the one in the window in front, when that window (or
    /// its front tab) holds a file.
    pub active: Option<String>,
    pub open: Vec<String>,
    /// The files of `open` that are in a window of their own rather than in a tab.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub windows: Vec<String>,
}

/// A note an agent asked the app to show.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenRequest {
    pub path: String,
    /// Unix seconds.
    pub requested: i64,
}

/// The report as an agent gets it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpenNotesView {
    /// Whether Mosaic is running on this vault. When it isn't, nothing is open.
    pub app_running: bool,
    pub active: Option<String>,
    pub open: Vec<String>,
    /// The notes of `open` that are in a window of their own.
    pub in_own_window: Vec<String>,
}

/// The app's side: stores which files its tabs hold. Not written when nothing changed.
pub fn report(state: &VaultState, active: Option<String>, open: Vec<String>) -> Result<()> {
    report_with_windows(state, active, open, Vec::new())
}

/// [`report`] for an app that also shows notes in windows of their own: `windows` are the files of
/// `open` shown that way (a path that isn't in `open` is left out).
pub fn report_with_windows(
    state: &VaultState,
    active: Option<String>,
    open: Vec<String>,
    windows: Vec<String>,
) -> Result<()> {
    let mut kept: Vec<String> = Vec::new();
    for path in open {
        if kept.len() == MAX_REPORTED_TABS {
            break;
        }
        if !kept.contains(&path) {
            kept.push(path);
        }
    }
    let mut own: Vec<String> = Vec::new();
    for path in windows {
        if kept.contains(&path) && !own.contains(&path) {
            own.push(path);
        }
    }
    let report = OpenNotes {
        active,
        open: kept,
        windows: own,
    };
    if state.open_notes().ok().flatten().as_ref() == Some(&report) {
        return Ok(());
    }
    state.set_open_notes(&report)
}

/// What is open in the app, as far as this workspace's caller may see: notes in folders hidden
/// from agents are left out. `app_running` is the index heartbeat's answer; a report left behind
/// by an app that quit says nothing about now, so it isn't used. `state` is absent for a vault
/// that has no state folder yet (`VaultState::peek`): reading must not create one.
pub fn open_notes(ws: &Workspace, state: Option<&VaultState>, app_running: bool) -> OpenNotesView {
    let Some(state) = state.filter(|_| app_running) else {
        return OpenNotesView {
            app_running,
            active: None,
            open: Vec::new(),
            in_own_window: Vec::new(),
        };
    };
    // A report that can't be read is no report: it is rewritten at the next change of tabs.
    let report = state.open_notes().ok().flatten().unwrap_or_default();
    let seen = |path: &String| ws.check_read(path).is_ok();
    OpenNotesView {
        app_running,
        active: report.active.filter(seen),
        open: report.open.into_iter().filter(seen).collect(),
        in_own_window: report.windows.into_iter().filter(seen).collect(),
    }
}

/// Whether `path` can be shown in the app, and the path as the vault spells it: the file must
/// exist and be one the caller may read, and the app must be running on the vault (`app_running`,
/// from the index heartbeat), since nothing else would pick the request up. Checked before the
/// vault is given a state folder (`request_open` checks again).
pub fn openable(ws: &Workspace, path: &str, app_running: bool) -> Result<String> {
    // Refuses `..`, absolute and dot-prefixed paths, and anything in a folder hidden from agents,
    // by where the file really is (a link into a hidden folder is refused too).
    ws.check_read(path)?;
    let norm = normalize(path)?;
    // A link leading out of the vault is refused here.
    if !ws.vault.resolve(&norm)?.is_file() {
        return Err(Error::NotFound(norm));
    }
    if !app_running {
        return Err(Error::Unavailable(
            "Mosaic isn't open on this vault, so there is nowhere to show the note.".into(),
        ));
    }
    Ok(norm)
}

/// Asks the app to show `path` in a tab (see `openable` for what is refused). Returns the path as
/// the vault spells it.
pub fn request_open(
    ws: &Workspace,
    state: &VaultState,
    path: &str,
    app_running: bool,
    now_secs: i64,
) -> Result<String> {
    let norm = openable(ws, path, app_running)?;
    state.update_open_requests(|pending| {
        pending.retain(|request| !expired(request, now_secs));
        if let Some(waiting) = pending.iter_mut().find(|request| request.path == norm) {
            waiting.requested = now_secs;
            return Ok(());
        }
        if pending.len() >= MAX_OPEN_REQUESTS {
            return Err(Error::Invalid(format!(
                "{MAX_OPEN_REQUESTS} notes are already waiting to be shown in Mosaic"
            )));
        }
        pending.push(OpenRequest {
            path: norm.clone(),
            requested: now_secs,
        });
        Ok(())
    })??;
    Ok(norm)
}

/// The app's side: takes the notes it was asked to show, oldest first, leaving none waiting.
/// Requests that waited too long are dropped.
pub fn take_open_requests(state: &VaultState, now_secs: i64) -> Result<Vec<String>> {
    state.update_open_requests(|pending| {
        std::mem::take(pending)
            .into_iter()
            .filter(|request| !expired(request, now_secs))
            .map(|request| request.path)
            .collect()
    })
}

fn expired(request: &OpenRequest, now_secs: i64) -> bool {
    now_secs.saturating_sub(request.requested) > OPEN_REQUEST_TTL_SECS
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::history::Source;
    use crate::index::Index;
    use crate::settings::{Access, AgentRule};
    use std::sync::Arc;

    const NOW: i64 = 1_800_000_000;

    /// The fixture vault as an agent kept out of `Private/` sees it, and a state folder.
    fn agent() -> (tempfile::TempDir, Workspace, VaultState) {
        let (dir, vault) = crate::index::tests::fixture();
        std::fs::create_dir_all(dir.path().join("Private")).unwrap();
        std::fs::write(dir.path().join("Private/Diary.md"), "secret").unwrap();
        let ws = Workspace::new(vault, Index::in_memory().unwrap())
            .with_source(Source::Agent)
            .with_agent_rules(vec![AgentRule {
                path: "Private".into(),
                access: Access::Hidden,
                written_as: None,
            }]);
        let state = VaultState::in_dir(dir.path().join(".state")).unwrap();
        (dir, ws, state)
    }

    fn paths(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[test]
    fn an_agent_sees_the_open_notes_it_may_read_and_no_others() {
        let (_dir, ws, state) = agent();
        // Nothing reported yet.
        assert_eq!(
            open_notes(&ws, Some(&state), true),
            OpenNotesView {
                app_running: true,
                active: None,
                open: vec![],
                in_own_window: vec![]
            }
        );
        report(
            &state,
            Some("Home.md".into()),
            paths(&["Home.md", "Private/Diary.md", "Ideas.md", "Home.md"]),
        )
        .unwrap();
        let view = open_notes(&ws, Some(&state), true);
        assert_eq!(view.active.as_deref(), Some("Home.md"));
        assert_eq!(view.open, paths(&["Home.md", "Ideas.md"]));
        // The note in front is hidden from agents: there is no active note to name.
        report(
            &state,
            Some("Private/Diary.md".into()),
            paths(&["Private/Diary.md", "Ideas.md"]),
        )
        .unwrap();
        let view = open_notes(&ws, Some(&state), true);
        assert_eq!(view.active, None);
        assert_eq!(view.open, paths(&["Ideas.md"]));
        assert!(!serde_json::to_string(&view).unwrap().contains("Diary"));
        // Paths that aren't vault paths at all (a report someone edited) are left out too.
        state
            .set_open_notes(&OpenNotes {
                active: Some("../outside.md".into()),
                open: paths(&["/etc/passwd", ".git/config", "Ideas.md"]),
                windows: paths(&["/etc/passwd"]),
            })
            .unwrap();
        let view = open_notes(&ws, Some(&state), true);
        assert!(view.in_own_window.is_empty());
        assert_eq!((view.active, view.open), (None, paths(&["Ideas.md"])));
        // The person's own tools (the app, the command line) see every open note.
        let (_d, vault) = crate::index::tests::fixture();
        let own = Workspace::new(vault, Index::in_memory().unwrap()).with_source(Source::Cli);
        report(&state, None, paths(&["Home.md", "Ideas.md"])).unwrap();
        assert_eq!(
            open_notes(&own, Some(&state), true).open,
            paths(&["Home.md", "Ideas.md"])
        );
    }

    #[test]
    fn notes_in_windows_of_their_own_are_listed_and_marked() {
        let (_dir, ws, state) = agent();
        // Two tabs and two note windows; the window in front holds a note hidden from agents.
        report_with_windows(
            &state,
            Some("Private/Diary.md".into()),
            paths(&["Home.md", "Ideas.md", "Private/Diary.md"]),
            paths(&["Ideas.md", "Private/Diary.md", "Ideas.md", "Nowhere.md"]),
        )
        .unwrap();
        // Stored: each window once, and only files that are open.
        assert_eq!(
            state.open_notes().unwrap().unwrap().windows,
            paths(&["Ideas.md", "Private/Diary.md"])
        );
        let view = open_notes(&ws, Some(&state), true);
        assert_eq!(view.active, None);
        assert_eq!(view.open, paths(&["Home.md", "Ideas.md"]));
        assert_eq!(view.in_own_window, paths(&["Ideas.md"]));
        assert!(!serde_json::to_string(&view).unwrap().contains("Diary"));
        // The note window comes to the front: it is the active note.
        report_with_windows(
            &state,
            Some("Ideas.md".into()),
            paths(&["Home.md", "Ideas.md"]),
            paths(&["Ideas.md"]),
        )
        .unwrap();
        let view = open_notes(&ws, Some(&state), true);
        assert_eq!(view.active.as_deref(), Some("Ideas.md"));
        // A report from before note windows existed reads as one without any.
        let old: OpenNotes =
            serde_json::from_str(r#"{"active":"Home.md","open":["Home.md"]}"#).unwrap();
        assert!(old.windows.is_empty());
        assert!(
            !serde_json::to_string(&old).unwrap().contains("windows"),
            "a report without note windows is stored as before"
        );
    }

    #[test]
    fn a_report_left_by_an_app_that_quit_names_nothing() {
        let (dir, ws, state) = agent();
        report(&state, Some("Home.md".into()), paths(&["Home.md"])).unwrap();
        assert_eq!(
            open_notes(&ws, Some(&state), false),
            OpenNotesView {
                app_running: false,
                active: None,
                open: vec![],
                in_own_window: vec![]
            }
        );
        // A vault that has no state folder yet has no report.
        assert_eq!(open_notes(&ws, None, true).open, Vec::<String>::new());
        assert!(open_notes(&ws, None, true).app_running);
        // A report that can't be read is no report, not an error.
        std::fs::write(
            dir.path()
                .join(".state")
                .join(crate::vault_state::OPEN_NOTES_FILE),
            "{",
        )
        .unwrap();
        assert_eq!(
            open_notes(&ws, Some(&state), true).open,
            Vec::<String>::new()
        );
    }

    #[test]
    fn the_report_keeps_a_bounded_list_and_is_not_rewritten_when_unchanged() {
        let (dir, _ws, state) = agent();
        let many: Vec<String> = (0..MAX_REPORTED_TABS + 50)
            .map(|i| format!("N{i}.md"))
            .collect();
        report(&state, None, many).unwrap();
        assert_eq!(
            state.open_notes().unwrap().unwrap().open.len(),
            MAX_REPORTED_TABS
        );
        report(&state, Some("Home.md".into()), paths(&["Home.md"])).unwrap();
        let file = dir
            .path()
            .join(".state")
            .join(crate::vault_state::OPEN_NOTES_FILE);
        let written = std::fs::metadata(&file).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        report(&state, Some("Home.md".into()), paths(&["Home.md"])).unwrap();
        assert_eq!(
            std::fs::metadata(&file).unwrap().modified().unwrap(),
            written
        );
    }

    #[test]
    fn only_a_note_the_agent_may_read_can_be_shown_and_only_in_a_running_app() {
        let (dir, ws, state) = agent();
        assert_eq!(
            request_open(&ws, &state, "Home.md", true, NOW).unwrap(),
            "Home.md"
        );
        assert_eq!(
            take_open_requests(&state, NOW).unwrap(),
            paths(&["Home.md"])
        );

        let code = |path: &str, running: bool| {
            request_open(&ws, &state, path, running, NOW)
                .unwrap_err()
                .code()
        };
        assert_eq!(code("Nowhere.md", true), "not_found");
        // A folder is not a note.
        assert_eq!(code("Projects", true), "not_found");
        // Hidden from agents: the same answer as a note that doesn't exist.
        assert_eq!(code("Private/Diary.md", true), "not_found");
        assert_eq!(code("../outside.md", true), "invalid_path");
        assert_eq!(code("/etc/passwd", true), "invalid_path");
        assert_eq!(code(".git/config", true), "invalid_path");
        // The app isn't running on the vault: said plainly, and only for a note that could be shown.
        assert_eq!(code("Home.md", false), "unavailable");
        assert_eq!(code("Private/Diary.md", false), "not_found");
        #[cfg(unix)]
        {
            let outside = tempfile::tempdir().unwrap();
            std::fs::write(outside.path().join("x.md"), "x").unwrap();
            std::os::unix::fs::symlink(outside.path().join("x.md"), dir.path().join("Out.md"))
                .unwrap();
            std::os::unix::fs::symlink("Private/Diary.md", dir.path().join("Alias.md")).unwrap();
            assert!(request_open(&ws, &state, "Out.md", true, NOW).is_err());
            assert_eq!(code("Alias.md", true), "not_found");
        }
        let _ = dir;
        // Nothing refused was left waiting.
        assert!(take_open_requests(&state, NOW).unwrap().is_empty());
    }

    #[test]
    fn waiting_requests_are_bounded_and_old_ones_are_dropped() {
        let (dir, ws, state) = agent();
        for i in 0..MAX_OPEN_REQUESTS {
            std::fs::write(dir.path().join(format!("N{i}.md")), "x").unwrap();
            request_open(&ws, &state, &format!("N{i}.md"), true, NOW).unwrap();
        }
        // The same note again waits once.
        request_open(&ws, &state, "N3.md", true, NOW + 1).unwrap();
        let full = request_open(&ws, &state, "Home.md", true, NOW + 1).unwrap_err();
        assert_eq!(full.code(), "invalid");
        assert!(full.to_string().contains("already waiting"));
        // Once the old ones have waited too long, there is room again, and only fresh ones are shown.
        let later = NOW + OPEN_REQUEST_TTL_SECS + 1;
        request_open(&ws, &state, "Home.md", true, later).unwrap();
        assert_eq!(
            take_open_requests(&state, later).unwrap(),
            paths(&["N3.md", "Home.md"])
        );
        assert!(take_open_requests(&state, later).unwrap().is_empty());
        // A request nobody took in time is dropped when the app does come by.
        request_open(&ws, &state, "Ideas.md", true, later).unwrap();
        assert!(
            take_open_requests(&state, later + OPEN_REQUEST_TTL_SECS + 1)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn asking_and_taking_at_once_loses_no_request() {
        let (dir, ws, state) = agent();
        const ROUNDS: usize = 150;
        for i in 0..ROUNDS {
            std::fs::write(dir.path().join(format!("R{i}.md")), "x").unwrap();
        }
        let (ws, state) = (Arc::new(ws), Arc::new(state));
        let asker = {
            let (ws, state) = (ws.clone(), state.clone());
            std::thread::spawn(move || {
                for i in 0..ROUNDS {
                    // The taker keeps the list short; a full list is retried, never dropped.
                    while request_open(&ws, &state, &format!("R{i}.md"), true, NOW).is_err() {
                        std::thread::yield_now();
                    }
                }
            })
        };
        let mut taken = Vec::new();
        while !asker.is_finished() {
            taken.extend(take_open_requests(&state, NOW).unwrap());
        }
        asker.join().unwrap();
        taken.extend(take_open_requests(&state, NOW).unwrap());
        let expected: Vec<String> = (0..ROUNDS).map(|i| format!("R{i}.md")).collect();
        assert_eq!(taken, expected);
    }
}
