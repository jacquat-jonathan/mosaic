//! A note in a window of its own: File › Open in New Window moves a tab out of the main window.
//!
//! Each note window is a separate web view showing one file for its whole life (the UI renders
//! `ui/src/views/NoteWindow.tsx` instead of the app when it sees `__MOSAIC_NOTE__`). It has its own
//! buffer and saves through `write_file` with the hash it read, like a tab: nothing is shared
//! between windows and nothing is held here. What is kept here is the [`Registry`]: which file
//! each window shows. One window per file: asked for again, the window comes to the front. A
//! window follows its file when it is renamed or moved, never outlives the vault activation it
//! was opened in, and is asked to save before it closes (see `quit.rs`). No window is ever
//! closed for a vault switch without having been asked: another vault is not activated while
//! one is open ([`leave_for`]).
//!
//! The registry is plain data, tested below. The functions that touch windows are generic over
//! Tauri's runtime, so the tests run them on its test runtime with real (mock) windows; what a
//! window then does on screen only a packaged app on a Mac shows (docs/NATIVE_SMOKE.md).

use crate::quit::{self, Decision, Gate, Kind};
use crate::{AppState, CmdResult, VaultSession};
use mosaic_core::api::Trashed;
use mosaic_core::open_notes::{self, OpenNotes};
use mosaic_core::vault_state::VaultState;
use mosaic_core::{Error, Workspace};
use serde::Serialize;
use std::sync::{Mutex, MutexGuard};
use tauri::{
    AppHandle, Emitter, Manager, Runtime, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

/// Every note window's label starts with this (`capabilities/note.toml` grants by it).
pub(crate) const LABEL_PREFIX: &str = "note-";
const MAIN: &str = "main";

/// To the main window: the files that have a window of their own changed.
const WINDOWS_CHANGED_EVENT: &str = "note-windows-changed";
/// To the main window: a note window asks it to show a note or a view.
const OPEN_IN_MAIN_EVENT: &str = "open-in-main";
/// To the main window: a note window closed because its file was deleted.
const WINDOW_CLOSED_EVENT: &str = "note-window-closed";
/// To a note window: its file was renamed or moved; the payload is the move, `[from, to]`.
const WINDOW_MOVED_EVENT: &str = "note-window-moved";
/// To a note window: its vault was opened again (reconnected); it takes the new activation.
const VAULT_REACTIVATED_EVENT: &str = "vault-reactivated";

const WIDTH: f64 = 820.0;
const HEIGHT: f64 = 720.0;
const MIN_WIDTH: f64 = 420.0;
const MIN_HEIGHT: f64 = 320.0;
/// Each new window opens this far down and right of the one before, starting over after
/// [`CASCADE_STEPS`].
const CASCADE_STEP: f64 = 28.0;
const CASCADE_STEPS: u64 = 8;

pub(crate) fn is_label(label: &str) -> bool {
    label.starts_with(LABEL_PREFIX)
}

struct Entry {
    label: String,
    /// The file, as the vault lists it (`Vault::spelled`).
    path: String,
    /// The window's own close being answered (its red button, Close Window, a vault switch).
    closing: Gate,
    /// What moving this window's note to the Trash did, when the window did it itself: the
    /// window closes, so the main window says it and offers the Undo (`close_note_window`).
    trashed: Option<Trashed>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Opened {
    /// The file already has this window: bring it to the front.
    Existing(String),
    /// A window to make, under this label.
    New(String),
    /// The vault the file was asked for in is not the open one any more: no window.
    OtherVault,
}

/// Where closing every note window stands (see [`Registry::close_all`]).
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct CloseAll {
    /// Windows to ask now.
    pub(crate) ask: Vec<String>,
    /// Note windows still open.
    pub(crate) open: usize,
    /// A window was kept open (unsaved changes the person didn't want to lose): stop.
    pub(crate) kept: bool,
}

/// Which file each note window shows, for one vault activation at a time.
///
/// Paths are compared as the vault spells them: the caller passes what `Vault::spelled` gave, so
/// `notes/plan.md` finds the window of `Notes/Plan.md` on a volume that ignores case, and is
/// another file on one that doesn't.
#[derive(Default)]
pub(crate) struct Registry {
    /// The open vault's root.
    root: Option<String>,
    /// How many windows were made: the next label's number.
    made: u64,
    windows: Vec<Entry>,
    /// The note window in front; none: the main window.
    front: Option<String>,
    /// What the main window last said its tabs hold, in this activation.
    tabs: OpenNotes,
    /// Every window is being closed for a vault switch, and one of them refused.
    closing_all: bool,
    kept: bool,
    /// What the app is renaming or moving right now (`rename_path`): each file or folder under
    /// the name it had before. See [`Registry::shown_in`].
    moving: Vec<String>,
}

impl Registry {
    fn entry(&mut self, label: &str) -> Option<&mut Entry> {
        self.windows.iter_mut().find(|w| w.label == label)
    }

    /// The window for `path` in the vault at `root`: the one it has, or a new label for the
    /// caller to build. None while another vault is open or being opened: a path means nothing
    /// outside its vault.
    pub(crate) fn open(&mut self, root: &str, path: &str) -> Opened {
        if self.root.as_deref() != Some(root) {
            return Opened::OtherVault;
        }
        if let Some(label) = self.label_of(path) {
            return Opened::Existing(label.to_owned());
        }
        self.made += 1;
        let label = format!("{LABEL_PREFIX}{}", self.made);
        self.windows.push(Entry {
            label: label.clone(),
            path: path.to_owned(),
            closing: Gate::default(),
            trashed: None,
        });
        Opened::New(label)
    }

    pub(crate) fn label_of(&self, path: &str) -> Option<&str> {
        self.windows
            .iter()
            .find(|w| w.path == path)
            .map(|w| w.label.as_str())
    }

    pub(crate) fn path_of(&self, label: &str) -> Option<&str> {
        self.windows
            .iter()
            .find(|w| w.label == label)
            .map(|w| w.path.as_str())
    }

    /// The window `label` moved something to the Trash. Kept when that was the note it shows,
    /// for the main window to offer the Undo; anything else is not this window's to report.
    pub(crate) fn trashed(&mut self, label: &str, trashed: &Trashed) {
        if let Some(window) = self.entry(label)
            && trashed.deleted.contains(&window.path)
        {
            window.trashed = Some(trashed.clone());
        }
    }

    /// The deletion `operation` was undone: the note is back, and a window that made it has no
    /// deletion of its own to report if its file goes missing later for another reason.
    fn undone(&mut self, operation: i64) {
        for window in &mut self.windows {
            if window.trashed.as_ref().and_then(|t| t.operation) == Some(operation) {
                window.trashed = None;
            }
        }
    }

    /// Files changed. A window whose note `exists` again (restored from the Trash by hand, made
    /// anew by someone) did not close on its deletion: what that deletion did is forgotten, so
    /// its operation is never handed to the main window for a later, unrelated disappearance.
    fn back(&mut self, exists: impl Fn(&str) -> bool) {
        for window in &mut self.windows {
            if window.trashed.is_some() && exists(&window.path) {
                window.trashed = None;
            }
        }
    }

    /// What the window `label` shows, and what its own deletion of it did, if it deleted it.
    /// Asked once, as the window closes.
    fn closing_deleted(&mut self, label: &str) -> Option<(String, Option<Trashed>)> {
        let window = self.entry(label)?;
        Some((window.path.clone(), window.trashed.take()))
    }

    /// The app starts renaming or moving `from` (a file, or a folder with everything in it).
    pub(crate) fn begin_move(&mut self, from: &str) {
        self.moving.push(from.to_owned());
    }

    /// That rename ended: carried out and followed ([`Registry::renamed`]), or failed.
    pub(crate) fn end_move(&mut self, from: &str) {
        if let Some(at) = self.moving.iter().position(|m| m == from) {
            self.moving.remove(at);
        }
    }

    /// The file the window `label` shows, and whether the app is renaming or moving it right
    /// now. While it is, the file is missing under the name the window knows and nothing has
    /// told the window yet: the window waits for the move instead of taking its file for
    /// deleted. Once the move is followed the path is the new one, whether or not the window
    /// has heard.
    pub(crate) fn shown_in(&self, label: &str) -> Option<(String, bool)> {
        let path = self.path_of(label)?;
        let moving = self.moving.iter().any(|from| {
            path == from
                || path
                    .strip_prefix(from.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        });
        Some((path.to_owned(), moving))
    }

    /// The files that have a window, in the order their windows were opened.
    pub(crate) fn paths(&self) -> Vec<String> {
        self.windows.iter().map(|w| w.path.clone()).collect()
    }

    pub(crate) fn labels(&self) -> Vec<String> {
        self.windows.iter().map(|w| w.label.clone()).collect()
    }

    /// How many windows were made so far (the next one's place in the cascade).
    pub(crate) fn made(&self) -> u64 {
        self.made
    }

    /// `from` (a file, or a folder with everything in it) is now `to`: the windows follow their
    /// files. Returns the windows that moved, each with its file's new path. A window never moves
    /// onto a file that has a window already.
    pub(crate) fn renamed(&mut self, from: &str, to: &str) -> Vec<(String, String)> {
        let mut moved = Vec::new();
        if from == to || from.is_empty() {
            return moved;
        }
        for at in 0..self.windows.len() {
            let path = &self.windows[at].path;
            let next = if path == from {
                to.to_owned()
            } else if let Some(rest) = path.strip_prefix(from).filter(|rest| rest.starts_with('/'))
            {
                format!("{to}{rest}")
            } else {
                continue;
            };
            if self.windows.iter().any(|w| w.path == next) {
                continue;
            }
            self.windows[at].path = next.clone();
            moved.push((self.windows[at].label.clone(), next));
        }
        moved
    }

    /// The window `label` is gone (closed, or its file was deleted): its file can have a new
    /// window. Returns the file it showed.
    pub(crate) fn closed(&mut self, label: &str) -> Option<String> {
        let at = self.windows.iter().position(|w| w.label == label)?;
        if self.front.as_deref() == Some(label) {
            self.front = None;
        }
        Some(self.windows.remove(at).path)
    }

    /// The vault at `root` is about to be activated. Refused, with how many, while note windows
    /// of another vault are open: they hold notes of the vault being left, perhaps unsaved, and
    /// only the windows themselves can save them ([`Registry::close_all`] asks each). Allowed,
    /// the registry belongs to no vault until [`Registry::activated`], so no window can be
    /// opened for the old vault in between.
    pub(crate) fn leave_for(&mut self, root: &str) -> Result<(), usize> {
        if self.root.as_deref() == Some(root) {
            return Ok(());
        }
        if !self.windows.is_empty() {
            return Err(self.windows.len());
        }
        self.root = None;
        self.front = None;
        self.moving.clear();
        Ok(())
    }

    /// The vault at `root` was activated, after [`Registry::leave_for`] allowed it. Returns the
    /// windows that stay and take the new activation: those of the same vault, opened again (a
    /// reconnect). There are none after a switch.
    pub(crate) fn activated(&mut self, root: &str) -> Vec<String> {
        self.tabs = OpenNotes::default();
        self.closing_all = false;
        self.kept = false;
        self.root = Some(root.to_owned());
        self.labels()
    }

    /// `label` (the main window or a note window) came to the front. Whether that changed which
    /// note is in front.
    pub(crate) fn focused(&mut self, label: &str) -> bool {
        let front = self
            .windows
            .iter()
            .any(|w| w.label == label)
            .then(|| label.to_owned());
        let changed = front != self.front;
        self.front = front;
        changed
    }

    /// What the main window's tabs hold now.
    pub(crate) fn set_tabs(&mut self, active: Option<String>, open: Vec<String>) {
        self.tabs = OpenNotes {
            active,
            open,
            windows: Vec::new(),
        };
    }

    /// What the app has open, for `get_open_notes`: the main window's tabs, then the notes in
    /// windows of their own; the note in front is the one in the window in front.
    pub(crate) fn report(&self) -> OpenNotes {
        let windows = self.paths();
        let mut open = self.tabs.open.clone();
        for path in &windows {
            if !open.contains(path) {
                open.push(path.clone());
            }
        }
        let front = self
            .front
            .as_deref()
            .and_then(|label| self.path_of(label))
            .map(str::to_owned);
        OpenNotes {
            active: front.or_else(|| self.tabs.active.clone()),
            open,
            windows,
        }
    }

    /// The window `label` was asked to close: ask it to save first (`Ask`), wait for the answer
    /// it is already giving (`Wait`), or close it (`Proceed`: it agreed, or it isn't a window).
    pub(crate) fn request_close(&mut self, label: &str) -> Decision {
        match self.entry(label) {
            Some(entry) => entry.closing.request(Kind::Close, &[label.to_owned()]),
            None => Decision::Proceed,
        }
    }

    /// The window heard that it is closing and is saving (or asking): no deadline for it.
    pub(crate) fn hold_close(&mut self, label: &str) {
        if let Some(entry) = self.entry(label) {
            entry.closing.hold(label);
        }
    }

    /// The window's answer to its own close. True: close it.
    pub(crate) fn finish_close(&mut self, label: &str, proceed: bool) -> bool {
        let Some(entry) = self.entry(label) else {
            return false;
        };
        let asked = entry.closing.asking();
        let close = entry.closing.finish(label, proceed).is_some();
        if asked && !proceed && self.closing_all {
            self.kept = true;
        }
        close
    }

    /// The deadline of close request `ticket` passed. True: the window never answered; close it.
    pub(crate) fn expire_close(&mut self, label: &str, ticket: u64) -> bool {
        self.entry(label)
            .is_some_and(|entry| entry.closing.expire(ticket).is_some())
    }

    /// Closing every note window, before the main window switches vaults. Called with `start`
    /// once, then again until `open` is 0 (every window saved and closed: switch) or `kept` is
    /// true (one stays open with changes the person kept: don't switch).
    pub(crate) fn close_all(&mut self, start: bool) -> CloseAll {
        if start {
            self.closing_all = true;
            self.kept = false;
        }
        if self.kept {
            self.kept = false;
            self.closing_all = false;
            return CloseAll {
                ask: Vec::new(),
                open: self.windows.len(),
                kept: true,
            };
        }
        if self.windows.is_empty() {
            self.closing_all = false;
        }
        CloseAll {
            // A window already answering its own close is waited for, not asked twice.
            ask: if start {
                self.windows
                    .iter()
                    .filter(|w| !w.closing.asking())
                    .map(|w| w.label.clone())
                    .collect()
            } else {
                Vec::new()
            },
            open: self.windows.len(),
            kept: false,
        }
    }
}

/// Where the `index`-th note window opens, relative to the main window's top-left corner.
fn cascade(index: u64) -> (f64, f64) {
    let step = (index % CASCADE_STEPS + 1) as f64 * CASCADE_STEP;
    (step, step)
}

/// The window's title: the file's name, as the main window's tab shows it.
fn title_of(path: &str) -> &str {
    let name = path.rsplit('/').next().unwrap_or(path);
    name.strip_suffix(".md").unwrap_or(name)
}

/// `path` as the vault lists it, when it is a file a window can show. Hidden files, folders and
/// paths that leave the vault have no window.
fn file_in(ws: &Workspace, path: &str) -> CmdResult<String> {
    let spelled = ws.vault.spelled(path)?;
    if !ws.vault.resolve(&spelled)?.is_file() {
        return Err(Error::NotFound(spelled));
    }
    Ok(spelled)
}

#[derive(Default)]
pub(crate) struct NoteWindows(Mutex<Registry>);

impl NoteWindows {
    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.0.lock().expect("note windows lock poisoned")
    }

    /// The note the window `label` shows, as the vault lists it: the one file that window may
    /// write, move, delete or restore (`surface.rs`).
    pub(crate) fn owned_by(&self, label: &str) -> Option<String> {
        self.registry().path_of(label).map(str::to_owned)
    }

    /// A registry in which `path` of the vault at `root` has a window (`note-1`).
    #[cfg(test)]
    pub(crate) fn open_for_test(&self, root: &str, path: &str) {
        let mut registry = self.registry();
        registry.leave_for(root).unwrap();
        registry.activated(root);
        registry.open(root, path);
    }
}

fn registry<R: Runtime>(app: &AppHandle<R>) -> MutexGuard<'_, Registry> {
    app.state::<NoteWindows>().inner().registry()
}

/// A note or view to show in the main window, for the vault activation it belongs to.
#[derive(Serialize, Clone)]
struct NotePath {
    session: VaultSession,
    path: String,
}

/// A note window closed because its file was deleted. `trashed`: the window deleted it itself,
/// and this is what the deletion did, with the operation that undoes it; the host kept it when
/// the deletion ran, so nothing here is the closing page's word.
#[derive(Serialize, Clone)]
struct WindowClosed {
    session: VaultSession,
    path: String,
    trashed: Option<Trashed>,
}

#[derive(Serialize, Clone)]
struct OpenWindows {
    session: VaultSession,
    paths: Vec<String>,
}

/// How far closing every note window got (`close_note_windows`).
#[derive(Serialize, specta::Type)]
pub(crate) struct NoteWindowsClosing {
    /// Note windows still open.
    open: u32,
    /// One of them stays open: the person kept its unsaved changes.
    kept: bool,
}

fn session<R: Runtime>(app: &AppHandle<R>) -> Option<VaultSession> {
    let state = app.state::<AppState>();
    let ws = state.get().ok()?;
    state.session_for(&ws)
}

/// Brings a window to the front.
fn show<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn build<R: Runtime>(
    app: &AppHandle<R>,
    label: &str,
    path: &str,
    index: u64,
) -> tauri::Result<WebviewWindow<R>> {
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        // The UI renders one note instead of the app when it sees this.
        .initialization_script("window.__MOSAIC_NOTE__ = true;")
        .title(title_of(path))
        .inner_size(WIDTH, HEIGHT)
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        // As in the main window (`dragDropEnabled: false` in tauri.conf.json): the page takes
        // drops itself, so a file dropped on the note is imported, not opened by the web view.
        .disable_drag_drop_handler();
    let main = app.get_webview_window(MAIN).and_then(|main| {
        let scale = main.scale_factor().ok()?;
        Some(main.outer_position().ok()?.to_logical::<f64>(scale))
    });
    let builder = match main {
        Some(at) => {
            let (dx, dy) = cascade(index);
            builder.position(at.x + dx, at.y + dy)
        }
        None => builder.center(),
    };
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    builder.build()
}

/// The registry changed: the main window learns which files have a window, and so do agents.
fn changed<R: Runtime>(app: &AppHandle<R>) {
    if let Some(session) = session(app) {
        let paths = registry(app).paths();
        let _ = app.emit_to(MAIN, WINDOWS_CHANGED_EVENT, OpenWindows { session, paths });
    }
    write_report(app);
}

/// Stores what the app has open for `get_open_notes` (`mosaic_core::open_notes`).
fn write_report<R: Runtime>(app: &AppHandle<R>) {
    let Ok(ws) = app.state::<AppState>().get() else {
        return;
    };
    let report = registry(app).report();
    // A test's app keeps the report in a folder of its own, not in Application Support.
    #[cfg(test)]
    let state = match app.try_state::<tests::Support>() {
        Some(support) => VaultState::open_in(ws.vault.root(), &support.0),
        None => VaultState::open(ws.vault.root()),
    };
    #[cfg(not(test))]
    let state = VaultState::open(ws.vault.root());
    if let Ok(state) = state {
        let _ = open_notes::report_with_windows(&state, report.active, report.open, report.windows);
    }
}

/// The main window's tabs changed (`report_open_notes`): stored with the notes in windows of
/// their own.
pub(crate) fn report_tabs(
    windows: &NoteWindows,
    state: &VaultState,
    active: Option<String>,
    open: Vec<String>,
) -> CmdResult<()> {
    let report = {
        let mut registry = windows.registry();
        registry.set_tabs(active, open);
        registry.report()
    };
    open_notes::report_with_windows(state, report.active, report.open, report.windows)
}

/// The note window in front, if one is.
pub(crate) fn in_front<R: Runtime>(app: &AppHandle<R>) -> Option<String> {
    // The lock is released before any window is asked: a window call can wait for the main
    // thread, which may be waiting for the registry.
    let labels = registry(app).labels();
    labels.into_iter().find(|label| {
        app.get_webview_window(label)
            .is_some_and(|w| w.is_focused().unwrap_or(false))
    })
}

/// The main window or a note window came to the front: the menu bar shows its commands, and its
/// note is the one in front for agents.
pub(crate) fn window_focused<R: Runtime>(app: &AppHandle<R>, label: &str) {
    crate::menu::window_focused(app, label);
    let changed = registry(app).focused(label);
    if changed {
        write_report(app);
    }
}

/// Another vault may be activated only when no note window of the open one is left. The main
/// window has every note window save and close before it switches (`close_note_windows`); this
/// is the net under that. A window that is still open here was never asked (the main window's
/// list of them was behind, or something else asked for the switch), so the switch is refused
/// and the window keeps its note: destroying it would drop edits nobody was asked about.
pub(crate) fn leave_for<R: Runtime>(app: &AppHandle<R>, root: &str) -> CmdResult<()> {
    registry(app).leave_for(root).map_err(|open| {
        Error::Invalid(if open == 1 {
            "A note is still open in a window of its own. Close it, then switch vaults.".into()
        } else {
            format!("{open} notes are still open in windows of their own. Close them, then switch vaults.")
        })
    })
}

/// A vault was activated: note windows of the same vault, reconnected, take the new activation.
/// After a switch there are none ([`leave_for`]).
pub(crate) fn vault_activated<R: Runtime>(app: &AppHandle<R>, root: &str) {
    let kept = registry(app).activated(root);
    for label in &kept {
        let _ = app.emit_to(label.as_str(), VAULT_REACTIVATED_EVENT, ());
    }
}

/// A rename or move the app is carrying out, from before the file moves until the note windows
/// were told (or it failed). While it lasts, a note window that finds its file missing learns
/// from `note_window_path` that it is moving, whichever of the watcher's event and the move's
/// own reaches it first.
pub(crate) struct Moving<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    from: String,
}

/// The app is about to rename or move `from`, spelled as the vault lists it.
pub(crate) fn moving<'a, R: Runtime>(app: &'a AppHandle<R>, from: &str) -> Moving<'a, R> {
    registry(app).begin_move(from);
    Moving {
        app,
        from: from.to_owned(),
    }
}

impl<R: Runtime> Moving<'_, R> {
    /// The file is at `to` now: its windows follow, then stop waiting.
    pub(crate) fn done(self, to: &str) {
        moved(self.app, &self.from, to);
    }
}

impl<R: Runtime> Drop for Moving<'_, R> {
    fn drop(&mut self) {
        registry(self.app).end_move(&self.from);
    }
}

/// A file or folder was renamed or moved through Mosaic: note windows follow their files.
pub(crate) fn moved<R: Runtime>(app: &AppHandle<R>, from: &str, to: &str) {
    let moved = registry(app).renamed(from, to);
    if moved.is_empty() {
        return;
    }
    for (label, path) in &moved {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_title(title_of(path));
        }
        let _ = app.emit_to(label.as_str(), WINDOW_MOVED_EVENT, (from, to));
    }
    changed(app);
}

/// Shows `path` in its own window if it has one (an agent's `open_in_app`, `mosaic open`).
pub(crate) fn show_if_open<R: Runtime>(app: &AppHandle<R>, ws: &Workspace, path: &str) -> bool {
    let Ok(spelled) = ws.vault.spelled(path) else {
        return false;
    };
    let label = registry(app).label_of(&spelled).map(str::to_owned);
    match label {
        Some(label) => {
            show(app, &label);
            true
        }
        None => false,
    }
}

/// A note window was asked to close (its red button, File › Close Window): it saves first.
pub(crate) fn request_close<R: Runtime>(app: &AppHandle<R>, label: &str) {
    request_close_within(app, label, quit::ANSWER_WITHIN);
}

/// [`request_close`], with how long a window that says nothing is waited for.
fn request_close_within<R: Runtime>(app: &AppHandle<R>, label: &str, within: std::time::Duration) {
    let decision = registry(app).request_close(label);
    match decision {
        Decision::Wait => {}
        Decision::Proceed => destroy(app, label),
        Decision::Ask(ticket) => {
            if app
                .emit_to(label, quit::QUIT_REQUESTED_EVENT, quit::SCOPE_WINDOW)
                .is_err()
            {
                destroy(app, label);
                return;
            }
            // A window that doesn't answer (still loading, or hung) closes all the same.
            let (app, label) = (app.clone(), label.to_owned());
            std::thread::spawn(move || {
                std::thread::sleep(within);
                let expired = registry(&app).expire_close(&label, ticket);
                if expired {
                    destroy(&app, &label);
                }
            });
        }
    }
}

fn destroy<R: Runtime>(app: &AppHandle<R>, label: &str) {
    // Tauri's test runtime has no window to take away, so a test's app keeps the list.
    #[cfg(test)]
    if let Some(destroyed) = app.try_state::<tests::Destroyed>() {
        destroyed.0.lock().unwrap().push(label.to_owned());
    }
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.destroy();
    }
}

/// The window `label` heard a close or quit request and is saving (`hold_quit`).
pub(crate) fn hold_close<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if is_label(label) {
        registry(app).hold_close(label);
    }
}

/// The window `label` answered a close or quit request (`finish_quit`): if its own close was
/// being answered, it closes now, or stays.
pub(crate) fn finish_close<R: Runtime>(app: &AppHandle<R>, label: &str, proceed: bool) {
    if !is_label(label) {
        return;
    }
    let close = registry(app).finish_close(label, proceed);
    if close {
        destroy(app, label);
    }
}

/// A window was destroyed. A note window leaves the registry; the main window takes the note
/// windows with it, as it takes quick capture (closing it ends the app).
pub(crate) fn window_destroyed<R: Runtime>(app: &AppHandle<R>, label: &str) {
    if label == MAIN {
        let labels = registry(app).labels();
        for label in labels {
            destroy(app, &label);
        }
        return;
    }
    if !is_label(label) {
        return;
    }
    let was_open = registry(app).closed(label).is_some();
    crate::menu::window_gone(app, label);
    quit::window_gone(app, label);
    if was_open {
        changed(app);
    }
}

/// Opens `path` in a window of its own, or brings the window it has to the front. Returns the
/// files that have a window now.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn open_note_window<R: Runtime>(
    app: AppHandle<R>,
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<Vec<String>> {
    let ws = state.get_for(&generation)?;
    let path = file_in(&ws, &path)?;
    let root = ws.vault.root().display().to_string();
    let (opened, index) = {
        let mut registry = registry(&app);
        let index = registry.made();
        (registry.open(&root, &path), index)
    };
    match opened {
        // Another vault was activated since the request was checked.
        Opened::OtherVault => return Err(Error::StaleSession),
        Opened::Existing(label) => show(&app, &label),
        Opened::New(label) => {
            if let Err(e) = build(&app, &label, &path, index) {
                registry(&app).closed(&label);
                return Err(Error::Invalid(format!(
                    "The window couldn't be opened: {e}"
                )));
            }
            changed(&app);
        }
    }
    let paths = registry(&app).paths();
    Ok(paths)
}

/// The file the calling note window shows (`note_window_path`).
#[derive(Serialize, specta::Type, Debug, PartialEq, Eq)]
pub(crate) struct NoteWindowFile {
    /// None when the caller isn't a note window, or its file left the registry while it loaded.
    path: Option<String>,
    /// The app is renaming or moving the file right now: it is missing under `path` and the
    /// window will be told where it went. A window never takes a moving file for deleted.
    moving: bool,
}

/// The file the calling note window shows, and whether the app is moving it right now. A note
/// window asks when it opens, and again when its file is missing on disk, to tell a rename from
/// a deletion.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn note_window_path<R: Runtime>(
    window: WebviewWindow<R>,
    windows: State<'_, NoteWindows>,
) -> NoteWindowFile {
    match windows.registry().shown_in(window.label()) {
        Some((path, moving)) => NoteWindowFile {
            path: Some(path),
            moving,
        },
        None => NoteWindowFile {
            path: None,
            moving: false,
        },
    }
}

/// Shows `path` where it belongs when that isn't the calling window: in the window of its own if
/// it has one, or, asked by a note window, in the main window (a note window shows one file).
/// False: the caller shows it itself.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn show_note<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<bool> {
    let ws = state.get_for(&generation)?;
    let app = window.app_handle();
    let own = ws
        .vault
        .spelled(&path)
        .ok()
        .and_then(|spelled| registry(app).label_of(&spelled).map(str::to_owned));
    if let Some(label) = own {
        if label == window.label() {
            return Ok(false);
        }
        show(app, &label);
        return Ok(true);
    }
    if !is_label(window.label()) {
        return Ok(false);
    }
    let session = state.session_for(&ws).ok_or(Error::StaleSession)?;
    let _ = app.emit_to(MAIN, OPEN_IN_MAIN_EVENT, NotePath { session, path });
    show(app, MAIN);
    Ok(true)
}

/// The commands of the UI's registry that a note window hands to the main window, because they
/// need the whole workspace: its tabs, its sidebars, its dialogs. The same list as the `main`
/// places of `ui/src/noteWindowCommands.ts`, which a test there holds to this one.
pub(crate) const RUN_IN_MAIN: &[&str] = &[
    "switcher",
    "search",
    "replace-in-vault",
    "new-note",
    "new-folder",
    "calendar",
    "graph",
    "chat",
    "daily-note",
    "epic-canvas",
    "create-workflow",
    "workflow-gallery",
    "show-files",
    "show-bookmarks",
    "show-tags",
    "rename-tag",
    "open-vault",
    "create-vault",
    "settings",
    "feature-tour",
    "feedback",
    "check-updates",
    "release-notes",
    "shortcuts",
    "connect-ai",
];
/// Commands made from a list (a kind of file to make, a destination, a view to open): every id
/// that starts with one of these and goes on with a plain name.
pub(crate) const RUN_IN_MAIN_FAMILIES: &[&str] = &["new-", "destination-", "open-"];

/// Ids that start like one of [`RUN_IN_MAIN_FAMILIES`] and are placed elsewhere all the same
/// (off, in a note window): never handed to the main window.
pub(crate) const RUN_IN_MAIN_EXCEPT: &[&str] = &["open-in-new-window"];

/// Whether a note window may ask the main window to run `command`.
fn runs_in_main(command: &str) -> bool {
    if RUN_IN_MAIN_EXCEPT.contains(&command) {
        return false;
    }
    let plain = |rest: &str| {
        !rest.is_empty()
            && rest.len() <= 64
            && rest
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-._".contains(c))
    };
    RUN_IN_MAIN.contains(&command)
        || RUN_IN_MAIN_FAMILIES
            .iter()
            .any(|family| command.strip_prefix(family).is_some_and(plain))
}

/// Runs a command of the UI's registry in the main window and brings it to the front: what a note
/// window does with the commands that need the whole workspace (`ui/src/noteWindowCommands.ts`).
/// Only a note window asks, and only for those commands ([`RUN_IN_MAIN`]): the main window runs
/// whatever id reaches it as a chosen menu item, so nothing else is passed on.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn run_in_main_window<R: Runtime>(
    window: WebviewWindow<R>,
    command: String,
) -> CmdResult<()> {
    if !is_label(window.label()) {
        return Err(Error::Denied(
            "only a note window hands a command to the main window".into(),
        ));
    }
    if !runs_in_main(&command) {
        return Err(Error::Denied(format!(
            "{command} is not a command a note window runs in the main window"
        )));
    }
    let app = window.app_handle();
    let _ = app.emit_to(MAIN, crate::menu::MENU_COMMAND_EVENT, command);
    show(app, MAIN);
    Ok(())
}

/// The window `label` moved something to the Trash (`delete_path`): when a note window deleted
/// its own note, the host remembers what that did until the window closes.
pub(crate) fn trashed<R: Runtime>(app: &AppHandle<R>, label: &str, trashed: &Trashed) {
    if is_label(label) {
        registry(app).trashed(label, trashed);
    }
}

/// The deletion `operation` was undone (`undo_operation`): no note window reports it any more.
pub(crate) fn deletion_undone<R: Runtime>(app: &AppHandle<R>, operation: i64) {
    // Where there are no note windows at all (a command run without the app around it), there
    // is nothing to forget.
    if let Some(windows) = app.try_state::<NoteWindows>() {
        windows.inner().registry().undone(operation);
    }
}

/// The watcher reported `changes` in the open vault, at `root` (what `activate` hands on for
/// each of them): note windows follow the moves an agent or the CLI made, and one whose deleted
/// note is there again forgets what its deletion did.
pub(crate) fn vault_changed<R: Runtime>(
    app: &AppHandle<R>,
    root: &std::path::Path,
    changes: &mosaic_core::watch::Changes,
) {
    for (from, to) in &changes.renames {
        moved(app, from, to);
    }
    files_changed(app, |path| root.join(path).is_file());
}

/// The vault's files changed: a note window whose deleted note `exists` again forgets what its
/// deletion did.
fn files_changed<R: Runtime>(app: &AppHandle<R>, exists: impl Fn(&str) -> bool) {
    registry(app).back(exists);
}

/// Closes the calling note window, which has saved its note (⌘W, or its file was deleted: the
/// main window then says so, since the window that could have is gone, and offers the Undo of a
/// deletion the window made itself).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn close_note_window<R: Runtime>(window: WebviewWindow<R>, deleted: bool) {
    if !is_label(window.label()) {
        return;
    }
    let app = window.app_handle();
    if deleted {
        let shown = registry(app).closing_deleted(window.label());
        if let (Some((path, trashed)), Some(session)) = (shown, session(app)) {
            let closed = WindowClosed {
                session,
                path,
                trashed,
            };
            let _ = app.emit_to(MAIN, WINDOW_CLOSED_EVENT, closed);
        }
    }
    destroy(app, window.label());
}

/// Asks every note window to save and close, before the main window switches vaults. Called with
/// `start`, then again without until no window is open or one is kept (see
/// [`Registry::close_all`]).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn close_note_windows<R: Runtime>(app: AppHandle<R>, start: bool) -> NoteWindowsClosing {
    let CloseAll { ask, open, kept } = registry(&app).close_all(start);
    for label in &ask {
        request_close(&app, label);
    }
    NoteWindowsClosing {
        open: open as u32,
        kept,
    }
}

/// Brings the calling window to the front: it has a question about unsaved changes that the
/// person must see before the app quits or the vault changes.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn raise_window<R: Runtime>(window: WebviewWindow<R>) {
    let _ = window.unminimize();
    let _ = window.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosaic_core::{Vault, index::Index};
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::Listener;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    /// The windows `destroy` was asked to take away, in order: Tauri's test runtime keeps its
    /// windows, and sends no `Destroyed` event either (a test plays it with `window_destroyed`).
    #[derive(Default)]
    pub(super) struct Destroyed(pub(super) Mutex<Vec<String>>);

    /// Where a test's app keeps what `get_open_notes` reads, in place of Application Support.
    pub(super) struct Support(pub(super) std::path::PathBuf);

    /// The app as far as note windows go, on Tauri's test runtime: a vault with two notes, the
    /// main window, and everything the host sent to a window.
    struct Host {
        vault: tempfile::TempDir,
        _support: tempfile::TempDir,
        app: tauri::App<MockRuntime>,
        sent: Arc<Mutex<Vec<(&'static str, serde_json::Value)>>>,
    }

    const EVENTS: [&str; 7] = [
        WINDOWS_CHANGED_EVENT,
        OPEN_IN_MAIN_EVENT,
        WINDOW_CLOSED_EVENT,
        WINDOW_MOVED_EVENT,
        VAULT_REACTIVATED_EVENT,
        quit::QUIT_REQUESTED_EVENT,
        crate::menu::MENU_COMMAND_EVENT,
    ];

    impl Host {
        fn new() -> Self {
            let vault = tempfile::tempdir().unwrap();
            let support = tempfile::tempdir().unwrap();
            std::fs::create_dir_all(vault.path().join("Notes")).unwrap();
            std::fs::write(vault.path().join("Notes/Plan.md"), "plan").unwrap();
            std::fs::write(vault.path().join("Home.md"), "home").unwrap();
            let ws = Workspace::new(
                Vault::open(vault.path()).unwrap(),
                Index::in_memory().unwrap(),
            );
            let root = ws.vault.root().display().to_string();
            let state = AppState::default();
            state.install(Arc::new(ws));
            let app = mock_builder()
                .manage(state)
                .manage(NoteWindows::default())
                .manage(quit::QuitState::default())
                .manage(Destroyed::default())
                .manage(Support(support.path().to_path_buf()))
                .build(mock_context(noop_assets()))
                .unwrap();
            WebviewWindowBuilder::new(&app, MAIN, Default::default())
                .build()
                .unwrap();
            // As `activate` does.
            leave_for(app.handle(), &root).unwrap();
            vault_activated(app.handle(), &root);
            let sent = Arc::new(Mutex::new(Vec::new()));
            for name in EVENTS {
                let sent = sent.clone();
                app.listen_any(name, move |event| {
                    let payload = serde_json::from_str(event.payload()).unwrap();
                    sent.lock().unwrap().push((name, payload));
                });
            }
            Self {
                vault,
                _support: support,
                app,
                sent,
            }
        }

        fn handle(&self) -> AppHandle<MockRuntime> {
            self.app.handle().clone()
        }

        fn window(&self, label: &str) -> WebviewWindow<MockRuntime> {
            self.app.get_webview_window(label).unwrap()
        }

        fn root(&self) -> String {
            self.app
                .state::<AppState>()
                .get()
                .unwrap()
                .vault
                .root()
                .display()
                .to_string()
        }

        /// Opens `path` in a window of its own, in the activation that is current.
        fn open(&self, path: &str) -> CmdResult<Vec<String>> {
            open_note_window(self.handle(), self.app.state(), path.into(), "1".into())
        }

        /// What the host sent since the last call: each event's name and payload.
        fn sent(&self) -> Vec<(&'static str, serde_json::Value)> {
            std::mem::take(&mut *self.sent.lock().unwrap())
        }

        /// The names of what the host sent since the last call.
        fn sent_names(&self) -> Vec<&'static str> {
            self.sent().into_iter().map(|(name, _)| name).collect()
        }

        fn destroyed(&self) -> Vec<String> {
            std::mem::take(&mut *self.app.state::<Destroyed>().0.lock().unwrap())
        }

        /// What the runtime does after a window was destroyed.
        fn runtime_destroys(&self, label: &str) {
            window_destroyed(self.app.handle(), label);
        }

        fn stored_report(&self) -> OpenNotes {
            VaultState::open_in(self.vault.path(), &self.app.state::<Support>().0)
                .unwrap()
                .open_notes()
                .unwrap()
                .unwrap()
        }
    }

    #[test]
    fn a_note_gets_one_window_and_the_main_window_and_agents_learn_of_it() {
        let host = Host::new();
        assert_eq!(
            host.open("Notes/Plan.md").unwrap(),
            paths(&["Notes/Plan.md"])
        );
        assert!(host.app.get_webview_window("note-1").is_some());
        let sent = host.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, WINDOWS_CHANGED_EVENT);
        assert_eq!(sent[0].1["paths"], serde_json::json!(["Notes/Plan.md"]));
        assert_eq!(sent[0].1["session"]["generation"], "1");
        assert_eq!(host.stored_report().windows, paths(&["Notes/Plan.md"]));
        // Asked for again, however it is spelled: the same window, and nothing new to report.
        assert_eq!(
            host.open("Notes//Plan.md").unwrap(),
            paths(&["Notes/Plan.md"])
        );
        assert!(host.app.get_webview_window("note-2").is_none());
        assert!(host.sent().is_empty());
        // The calling window learns its file; any other window has none.
        assert_eq!(
            note_window_path(host.window("note-1"), host.app.state()),
            NoteWindowFile {
                path: Some("Notes/Plan.md".into()),
                moving: false
            }
        );
        assert_eq!(
            note_window_path(host.window(MAIN), host.app.state()),
            NoteWindowFile {
                path: None,
                moving: false
            }
        );
    }

    #[test]
    fn no_window_opens_for_what_is_not_a_file_of_the_open_activation() {
        let host = Host::new();
        assert_eq!(host.open("Gone.md").unwrap_err().code(), "not_found");
        assert_eq!(host.open("Notes").unwrap_err().code(), "not_found");
        assert_eq!(
            host.open("../outside.md").unwrap_err().code(),
            "invalid_path"
        );
        let stale = open_note_window(
            host.handle(),
            host.app.state(),
            "Home.md".into(),
            "0".into(),
        );
        assert_eq!(stale.unwrap_err().code(), "stale_session");
        // The vault is being left (the registry belongs to none): a request that was checked
        // against the old activation a moment ago opens nothing.
        registry(host.app.handle()).leave_for("/another").unwrap();
        assert_eq!(host.open("Home.md").unwrap_err().code(), "stale_session");
        assert!(registry(host.app.handle()).paths().is_empty());
        assert!(host.app.get_webview_window("note-1").is_none());
        assert!(host.sent().is_empty());
    }

    #[test]
    fn a_note_is_shown_where_it_belongs() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.sent();
        let show = |label: &str, path: &str, generation: &str| {
            show_note(
                host.window(label),
                host.app.state(),
                path.into(),
                generation.into(),
            )
        };
        // The main window: a note with a window of its own is shown there, any other in a tab.
        assert!(show(MAIN, "Notes/Plan.md", "1").unwrap());
        assert!(!show(MAIN, "Home.md", "1").unwrap());
        assert!(!show(MAIN, "Gone.md", "1").unwrap());
        assert!(host.sent().is_empty());
        // A note window: its own file it shows itself; anything else goes to the main window,
        // spelled as it was asked for (a view's name is not a file).
        assert!(!show("note-1", "Notes/Plan.md", "1").unwrap());
        assert!(host.sent().is_empty());
        assert!(show("note-1", "Home.md", "1").unwrap());
        assert!(show("note-1", "mosaic:graph", "1").unwrap());
        let sent = host.sent();
        assert_eq!(
            sent.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
            [OPEN_IN_MAIN_EVENT, OPEN_IN_MAIN_EVENT]
        );
        assert_eq!(sent[0].1["path"], "Home.md");
        assert_eq!(sent[0].1["session"]["generation"], "1");
        assert_eq!(sent[1].1["path"], "mosaic:graph");
        // Another activation's request shows nothing anywhere.
        assert_eq!(
            show("note-1", "Home.md", "0").unwrap_err().code(),
            "stale_session"
        );
        assert_eq!(
            show(MAIN, "Notes/Plan.md", "0").unwrap_err().code(),
            "stale_session"
        );
        assert!(host.sent().is_empty());
    }

    #[test]
    fn a_note_window_hands_the_main_window_only_the_commands_placed_there() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.sent();
        let run =
            |label: &str, command: &str| run_in_main_window(host.window(label), command.into());
        for command in [
            "search",
            "settings",
            "new-canvas",
            "new-vl.json",
            "destination-planner",
            "open-graph",
        ] {
            assert!(run("note-1", command).is_ok(), "{command}");
        }
        let sent = host.sent();
        assert_eq!(sent.len(), 6);
        assert!(
            sent.iter()
                .all(|(name, _)| *name == crate::menu::MENU_COMMAND_EVENT)
        );
        assert_eq!(sent[0].1, "search");
        assert_eq!(sent[3].1, "new-vl.json");
        // What runs in the note window itself, what is off there, and what is no command at
        // all never reach the main window as a chosen menu item.
        for command in [
            "delete",
            "save",
            "close-tab",
            "quit",
            "run-workflow-note",
            "open-in-new-window",
            "new-",
            "open-<script>",
            "open-Graph",
            "destination-a b",
            "",
            "anything",
        ] {
            let refused = run("note-1", command).unwrap_err();
            assert_eq!(refused.code(), "denied", "{command}");
        }
        assert!(host.sent().is_empty());
        // Only a note window asks: the main window runs its commands itself.
        assert_eq!(run(MAIN, "search").unwrap_err().code(), "denied");
        assert!(host.sent().is_empty());
        // Every id on the list is plain, and none repeats.
        let mut seen = std::collections::BTreeSet::new();
        for command in RUN_IN_MAIN {
            assert!(runs_in_main(command) && seen.insert(command), "{command}");
        }
    }

    #[test]
    fn only_a_note_window_closes_itself_and_says_so_when_its_file_was_deleted() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.sent();
        // The main window (or quick capture) asking closes nothing: it is not a note window.
        close_note_window(host.window(MAIN), true);
        close_note_window(host.window(MAIN), false);
        assert!(host.destroyed().is_empty());
        assert!(host.sent().is_empty());
        // ⌘W in a note window: it goes, and there is nothing to say.
        close_note_window(host.window("note-1"), false);
        assert_eq!(host.destroyed(), ["note-1"]);
        assert!(host.sent().is_empty());
        host.runtime_destroys("note-1");
        assert_eq!(host.sent_names(), [WINDOWS_CHANGED_EVENT]);
        assert_eq!(host.stored_report().windows, paths(&["Home.md"]));
        // Its file was deleted: the main window is told which, before the window goes.
        close_note_window(host.window("note-2"), true);
        let sent = host.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, WINDOW_CLOSED_EVENT);
        assert_eq!(sent[0].1["path"], "Home.md");
        assert_eq!(host.destroyed(), ["note-2"]);
        host.runtime_destroys("note-2");
        assert_eq!(host.sent_names(), [WINDOWS_CHANGED_EVENT]);
        assert!(registry(host.app.handle()).paths().is_empty());
        assert_eq!(sent[0].1["trashed"], serde_json::Value::Null);
        // A window the registry no longer knows (closed twice) has nothing to report.
        close_note_window(host.window("note-2"), true);
        assert!(host.sent().is_empty());
    }

    #[test]
    fn the_undo_of_a_deletion_made_in_a_note_window_goes_to_the_main_window() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.sent();
        let delete = |label: &str, path: &str| {
            crate::delete_path(
                host.window(label),
                host.app.state(),
                path.into(),
                "1".into(),
            )
        };
        // The window deletes its note. The host keeps what that did; the page is told as before.
        let trashed = delete("note-2", "Home.md").unwrap();
        assert_eq!(trashed.deleted, ["Home.md"]);
        assert!(trashed.operation.is_some(), "it can be undone");
        assert!(!host.vault.path().join("Home.md").exists());
        assert!(host.sent().is_empty());
        // Closing because the file is gone hands the main window the deletion, with the
        // operation that undoes it: the Undo is offered where a window is left to show it.
        close_note_window(host.window("note-2"), true);
        let sent = host.sent();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, WINDOW_CLOSED_EVENT);
        assert_eq!(sent[0].1["path"], "Home.md");
        assert_eq!(sent[0].1["session"]["generation"], "1");
        assert_eq!(
            sent[0].1["trashed"],
            serde_json::to_value(&trashed).unwrap()
        );
        assert_eq!(host.destroyed(), ["note-2"]);

        // A deletion somebody else made is not this window's to hand over: the main window
        // deleting the note (it announces that itself), or an agent.
        let elsewhere = delete(MAIN, "Notes/Plan.md").unwrap();
        assert_eq!(elsewhere.deleted, ["Notes/Plan.md"]);
        close_note_window(host.window("note-1"), true);
        let sent = host.sent();
        assert_eq!(sent[0].1["path"], "Notes/Plan.md");
        assert_eq!(sent[0].1["trashed"], serde_json::Value::Null);
    }

    /// The window deleted its note and is still open when the deletion is undone (the main
    /// window's Undo command). If the note goes missing again later, by someone else's hand,
    /// the main window gets no operation to undo: the one the window knew is spent.
    #[test]
    fn a_deletion_that_was_undone_is_not_handed_to_the_main_window_later() {
        let host = Host::new();
        host.open("Home.md").unwrap();
        host.sent();
        let delete = |label: &str| {
            crate::delete_path(
                host.window(label),
                host.app.state(),
                "Home.md".into(),
                "1".into(),
            )
        };
        let undo = |id: i64| {
            crate::undo_operation(host.app.handle().clone(), host.app.state(), id, "1".into())
        };
        let own = delete("note-1").unwrap();
        undo(own.operation.unwrap()).unwrap();
        assert!(host.vault.path().join("Home.md").is_file());
        // Deleted again, from the main window this time.
        delete(MAIN).unwrap();
        close_note_window(host.window("note-1"), true);
        let sent = host.sent();
        assert_eq!(sent[0].1["path"], "Home.md");
        assert_eq!(sent[0].1["trashed"], serde_json::Value::Null);

        // The same when the file simply is there again (put back by hand) as the watcher reports.
        host.open("Notes/Plan.md").unwrap();
        host.sent();
        crate::delete_path(
            host.window("note-2"),
            host.app.state(),
            "Notes/Plan.md".into(),
            "1".into(),
        )
        .unwrap();
        let root = host.vault.path().to_path_buf();
        std::fs::write(root.join("Notes/Plan.md"), "back").unwrap();
        // What `activate` hands on for the watcher's report of that.
        let changes = mosaic_core::watch::Changes {
            paths: vec!["Notes/Plan.md".into()],
            hidden_paths: vec![],
            root_missing: false,
            renames: vec![],
            rescan: false,
        };
        vault_changed(host.app.handle(), &root, &changes);
        std::fs::remove_file(root.join("Notes/Plan.md")).unwrap();
        close_note_window(host.window("note-2"), true);
        let sent = host.sent();
        assert_eq!(sent[0].1["path"], "Notes/Plan.md");
        assert_eq!(sent[0].1["trashed"], serde_json::Value::Null);
    }

    #[test]
    fn a_window_reports_only_the_deletion_of_the_note_it_shows_and_once() {
        let mut windows = Registry::default();
        windows.activated("/v");
        windows.open("/v", "a.md");
        windows.open("/v", "b.md");
        let trashed = |paths: &[&str], operation| Trashed {
            deleted: paths.iter().map(|p| p.to_string()).collect(),
            operation,
            ..Trashed::default()
        };
        // Something else went to the Trash under this window's name: not its note, not kept.
        windows.trashed("note-1", &trashed(&["b.md"], Some(3)));
        assert_eq!(
            windows.closing_deleted("note-1"),
            Some(("a.md".into(), None))
        );
        // Its own note, with and without an operation to undo it (too large to keep).
        windows.trashed("note-1", &trashed(&["a.md"], Some(7)));
        windows.trashed("note-2", &trashed(&["b.md"], None));
        assert_eq!(
            windows.closing_deleted("note-1"),
            Some(("a.md".into(), Some(trashed(&["a.md"], Some(7)))))
        );
        assert_eq!(
            windows.closing_deleted("note-2"),
            Some(("b.md".into(), Some(trashed(&["b.md"], None))))
        );
        // Handed over once.
        assert_eq!(
            windows.closing_deleted("note-1"),
            Some(("a.md".into(), None))
        );
        // A window that isn't open has nothing to say.
        windows.trashed("note-9", &trashed(&["a.md"], Some(8)));
        assert_eq!(windows.closing_deleted("note-9"), None);
    }

    /// A window that deleted its note normally closes at once. When it didn't (the deletion was
    /// undone first, or the file is there again), a later disappearance of the file is not that
    /// deletion: its operation must not reach the main window as something to undo.
    #[test]
    fn a_deletion_that_was_undone_or_whose_file_came_back_is_not_reported_later() {
        let mut windows = Registry::default();
        windows.activated("/v");
        windows.open("/v", "a.md");
        windows.open("/v", "b.md");
        windows.open("/v", "c.md");
        let trashed = |path: &str, operation| Trashed {
            deleted: vec![path.to_string()],
            operation,
            ..Trashed::default()
        };
        windows.trashed("note-1", &trashed("a.md", Some(7)));
        windows.trashed("note-2", &trashed("b.md", Some(8)));
        windows.trashed("note-3", &trashed("c.md", None));

        // Another operation was undone: nothing changes. Then this window's own.
        windows.undone(8_000);
        windows.undone(7);
        assert_eq!(
            windows.closing_deleted("note-1"),
            Some(("a.md".into(), None))
        );
        // b.md is still gone, c.md is back (it had no operation: put back by hand).
        windows.back(|path| path == "c.md" || path == "a.md");
        assert_eq!(
            windows.closing_deleted("note-3"),
            Some(("c.md".into(), None))
        );
        assert_eq!(
            windows.closing_deleted("note-2"),
            Some(("b.md".into(), Some(trashed("b.md", Some(8)))))
        );
    }

    #[test]
    fn every_note_window_is_asked_to_save_before_the_vault_is_left() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.sent();
        let closing = |start: bool| {
            let now = close_note_windows(host.handle(), start);
            (now.open, now.kept)
        };
        assert_eq!(closing(true), (2, false));
        let asked = host.sent();
        assert_eq!(
            asked,
            vec![
                (
                    quit::QUIT_REQUESTED_EVENT,
                    serde_json::json!(quit::SCOPE_WINDOW)
                ),
                (
                    quit::QUIT_REQUESTED_EVENT,
                    serde_json::json!(quit::SCOPE_WINDOW)
                ),
            ]
        );
        assert!(
            host.destroyed().is_empty(),
            "nothing closes before it answered"
        );
        // Each is saving (`hold_quit`), then agrees (`finish_quit`).
        for label in ["note-1", "note-2"] {
            hold_close(host.app.handle(), label);
        }
        assert_eq!(closing(false), (2, false));
        finish_close(host.app.handle(), "note-1", true);
        assert_eq!(host.destroyed(), ["note-1"]);
        host.runtime_destroys("note-1");
        assert_eq!(closing(false), (1, false));
        // While one is left the vault stays: activating another is refused, and the window
        // that hasn't answered keeps its note.
        let refused = leave_for(host.app.handle(), "/another").unwrap_err();
        assert_eq!(refused.code(), "invalid");
        assert!(refused.to_string().contains("A note is still open"));
        assert!(host.destroyed().is_empty());
        assert_eq!(registry(host.app.handle()).paths(), paths(&["Home.md"]));
        finish_close(host.app.handle(), "note-2", true);
        host.runtime_destroys("note-2");
        assert_eq!(closing(false), (0, false));
        assert!(leave_for(host.app.handle(), "/another").is_ok());
    }

    #[test]
    fn a_note_window_that_keeps_unsaved_changes_keeps_the_vault() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        close_note_windows(host.handle(), true);
        finish_close(host.app.handle(), "note-1", true);
        host.runtime_destroys("note-1");
        // The person keeps what note-2 couldn't save: it stays, and the switch is told once.
        hold_close(host.app.handle(), "note-2");
        finish_close(host.app.handle(), "note-2", false);
        assert_eq!(host.destroyed(), ["note-1"]);
        let now = close_note_windows(host.handle(), false);
        assert_eq!((now.open, now.kept), (1, true));
        // And should the main window switch all the same, the host does not: the note that
        // was kept is not destroyed under the person.
        host.sent();
        let refused = leave_for(host.app.handle(), "/another").unwrap_err();
        assert!(refused.to_string().contains("Close it, then switch vaults"));
        assert!(host.destroyed().is_empty());
        assert!(host.sent().is_empty());
        assert_eq!(
            note_window_path(host.window("note-2"), host.app.state())
                .path
                .as_deref(),
            Some("Home.md")
        );
        // A reconnect of the same vault is not a switch: the window stays and is told.
        let root = host.root();
        leave_for(host.app.handle(), &root).unwrap();
        vault_activated(host.app.handle(), &root);
        assert_eq!(
            host.sent(),
            vec![(VAULT_REACTIVATED_EVENT, serde_json::Value::Null)]
        );
        assert!(host.destroyed().is_empty());
    }

    #[test]
    fn a_window_that_never_answers_its_close_goes_at_the_deadline_and_one_that_saves_does_not() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.sent();
        let within = Duration::from_millis(40);
        // note-1 hears nothing (still loading, or hung); note-2 says it is saving.
        request_close_within(host.app.handle(), "note-1", within);
        request_close_within(host.app.handle(), "note-2", within);
        hold_close(host.app.handle(), "note-2");
        assert_eq!(host.sent().len(), 2);
        // The red button again while the first request is open asks nothing more.
        request_close_within(host.app.handle(), "note-1", within);
        assert!(host.sent().is_empty());
        let gone = || host.app.state::<Destroyed>().0.lock().unwrap().clone();
        let started = std::time::Instant::now();
        while gone().is_empty() && started.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(5));
        }
        // Long enough for note-2's deadline to have passed too.
        std::thread::sleep(within * 3);
        assert_eq!(
            gone(),
            ["note-1"],
            "only the silent window is closed for it"
        );
        // The one that was saving closes when it says so.
        finish_close(host.app.handle(), "note-2", true);
        assert_eq!(gone(), ["note-1", "note-2"]);
        // A window the registry doesn't know has nothing to save: it just closes.
        request_close_within(host.app.handle(), "note-9", within);
        assert_eq!(gone().last().map(String::as_str), Some("note-9"));
    }

    #[test]
    fn the_main_window_takes_the_note_windows_with_it() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.runtime_destroys(MAIN);
        assert_eq!(host.destroyed(), ["note-1", "note-2"]);
        // A window that is not ours (quick capture) changes nothing here.
        host.sent();
        host.runtime_destroys("capture");
        assert!(host.sent().is_empty());
        assert_eq!(registry(host.app.handle()).paths().len(), 2);
    }

    #[test]
    fn windows_follow_a_move_the_app_makes_and_wait_while_it_is_made() {
        let host = Host::new();
        host.open("Notes/Plan.md").unwrap();
        host.open("Home.md").unwrap();
        host.sent();
        let file = |label: &str| note_window_path(host.window(label), host.app.state());
        let app = host.handle();
        {
            let moving = moving(&app, "Notes");
            // The folder is on its way: its window waits, the other is not concerned.
            assert!(file("note-1").moving);
            assert!(!file("note-2").moving);
            moving.done("Archive/Notes");
        }
        assert_eq!(
            file("note-1"),
            NoteWindowFile {
                path: Some("Archive/Notes/Plan.md".into()),
                moving: false
            }
        );
        // The window is told the move, and the main window the new list.
        let sent = host.sent();
        assert_eq!(sent[0].0, WINDOW_MOVED_EVENT);
        assert_eq!(sent[0].1, serde_json::json!(["Notes", "Archive/Notes"]));
        assert_eq!(sent[1].0, WINDOWS_CHANGED_EVENT);
        assert_eq!(
            sent[1].1["paths"],
            serde_json::json!(["Archive/Notes/Plan.md", "Home.md"])
        );
        // A move that failed (the guard is dropped without `done`): nobody waits any longer.
        drop(moving(&app, "Home.md"));
        assert!(!file("note-2").moving);
        assert!(host.sent().is_empty());
    }

    fn label(opened: Opened) -> String {
        match opened {
            Opened::New(label) | Opened::Existing(label) => label,
            Opened::OtherVault => panic!("no window: another vault is open"),
        }
    }

    fn paths(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[test]
    fn a_file_has_one_window_and_asking_again_finds_it() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        assert_eq!(
            registry.open("/vault", "Notes/Plan.md"),
            Opened::New("note-1".into())
        );
        assert_eq!(
            registry.open("/vault", "Home.md"),
            Opened::New("note-2".into())
        );
        // The same file again: its window, not a second one.
        assert_eq!(
            registry.open("/vault", "Notes/Plan.md"),
            Opened::Existing("note-1".into())
        );
        assert_eq!(registry.label_of("Home.md"), Some("note-2"));
        assert_eq!(registry.label_of("Other.md"), None);
        assert_eq!(registry.path_of("note-1"), Some("Notes/Plan.md"));
        assert_eq!(registry.path_of("main"), None);
        assert_eq!(registry.paths(), paths(&["Notes/Plan.md", "Home.md"]));
        assert!(is_label("note-1") && !is_label("main") && !is_label("capture"));
    }

    #[test]
    fn a_closed_window_frees_its_file_and_labels_are_never_reused() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Home.md");
        registry.open("/vault", "Ideas.md");
        assert_eq!(registry.closed("note-1"), Some("Home.md".into()));
        assert_eq!(registry.closed("note-1"), None);
        assert_eq!(registry.label_of("Home.md"), None);
        // Opened again (after a deletion and a new file there, say): another window, another label,
        // so nothing meant for the old window can reach the new one.
        assert_eq!(
            registry.open("/vault", "Home.md"),
            Opened::New("note-3".into())
        );
        assert_eq!(registry.paths(), paths(&["Ideas.md", "Home.md"]));
    }

    #[test]
    fn windows_follow_their_files_when_they_are_renamed_or_moved() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Notes/Plan.md");
        registry.open("/vault", "Notes/Sub/Deep.md");
        registry.open("/vault", "Notes2/Other.md");
        // A file.
        assert_eq!(
            registry.renamed("Notes/Plan.md", "Notes/Roadmap.md"),
            vec![("note-1".to_string(), "Notes/Roadmap.md".to_string())]
        );
        assert_eq!(registry.label_of("Notes/Roadmap.md"), Some("note-1"));
        assert_eq!(registry.label_of("Notes/Plan.md"), None);
        // A folder: every window inside it, and no folder that only starts with its name.
        assert_eq!(
            registry.renamed("Notes", "Archive/Notes"),
            vec![
                ("note-1".to_string(), "Archive/Notes/Roadmap.md".to_string()),
                (
                    "note-2".to_string(),
                    "Archive/Notes/Sub/Deep.md".to_string()
                ),
            ]
        );
        assert_eq!(registry.path_of("note-3"), Some("Notes2/Other.md"));
        // Nothing open there, or no move at all: nothing changes.
        assert!(registry.renamed("Elsewhere", "There").is_empty());
        assert!(
            registry
                .renamed("Notes2/Other.md", "Notes2/Other.md")
                .is_empty()
        );
        assert!(registry.renamed("", "Everything").is_empty());
        // Never onto a file that has its own window: that is another file.
        assert!(
            registry
                .renamed("Notes2/Other.md", "Archive/Notes/Roadmap.md")
                .is_empty()
        );
        assert_eq!(registry.path_of("note-3"), Some("Notes2/Other.md"));
    }

    #[test]
    fn a_window_knows_its_file_is_moving_from_before_the_move_until_it_was_followed() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Notes/Plan.md");
        registry.open("/vault", "Notes2/Other.md");
        let shown = |registry: &Registry, label: &str| registry.shown_in(label).unwrap();
        assert_eq!(shown(&registry, "note-1"), ("Notes/Plan.md".into(), false));
        assert_eq!(registry.shown_in("main"), None);
        // The app starts renaming the file: missing on disk from now on, and not deleted.
        registry.begin_move("Notes/Plan.md");
        assert_eq!(shown(&registry, "note-1"), ("Notes/Plan.md".into(), true));
        assert_eq!(
            shown(&registry, "note-2"),
            ("Notes2/Other.md".into(), false)
        );
        // Followed: the window's file is the new one, even before the window hears of it.
        registry.renamed("Notes/Plan.md", "Notes/Roadmap.md");
        assert_eq!(registry.shown_in("note-1").unwrap().0, "Notes/Roadmap.md");
        registry.end_move("Notes/Plan.md");
        assert_eq!(
            shown(&registry, "note-1"),
            ("Notes/Roadmap.md".into(), false)
        );
        // A folder: every window inside it waits, and no folder that only starts with its name.
        registry.begin_move("Notes");
        assert!(shown(&registry, "note-1").1);
        assert!(!shown(&registry, "note-2").1);
        // The move failed: nothing was renamed, and nothing is moving any more.
        registry.end_move("Notes");
        assert_eq!(
            shown(&registry, "note-1"),
            ("Notes/Roadmap.md".into(), false)
        );
        // Two moves of one path at once (a retry while the first still rewrites links) end one
        // by one; ending one nobody began changes nothing.
        registry.begin_move("Notes");
        registry.begin_move("Notes");
        registry.end_move("Notes");
        assert!(shown(&registry, "note-1").1);
        registry.end_move("Notes");
        registry.end_move("Notes");
        assert!(!shown(&registry, "note-1").1);
        // Another vault: nothing of the old one is moving there.
        registry.begin_move("Notes");
        registry.closed("note-1");
        registry.closed("note-2");
        registry.leave_for("/other").unwrap();
        registry.activated("/other");
        registry.open("/other", "Notes/Plan.md");
        assert!(!registry.shown_in("note-3").unwrap().1);
    }

    #[test]
    fn note_windows_never_outlive_their_vault_and_none_is_dropped_for_a_switch() {
        let mut registry = Registry::default();
        assert_eq!(registry.leave_for("/a"), Ok(()));
        assert!(registry.activated("/a").is_empty());
        registry.open("/a", "Home.md");
        registry.open("/a", "Ideas.md");
        registry.set_tabs(Some("Tab.md".into()), paths(&["Tab.md"]));
        registry.focused("note-2");
        // The same vault opened again (reconnected): the windows stay, for the new activation.
        assert_eq!(registry.leave_for("/a"), Ok(()));
        assert_eq!(registry.activated("/a"), paths(&["note-1", "note-2"]));
        // The tabs are the new activation's to report.
        assert_eq!(registry.report().open, paths(&["Home.md", "Ideas.md"]));
        // Another vault while they are open: refused, and every window keeps its note. Nobody
        // asked them to save.
        assert_eq!(registry.leave_for("/b"), Err(2));
        assert_eq!(registry.paths(), paths(&["Home.md", "Ideas.md"]));
        assert_eq!(registry.report().active.as_deref(), Some("Ideas.md"));
        assert_eq!(
            registry.open("/a", "Home.md"),
            Opened::Existing("note-1".into())
        );
        // They saved and closed (`close_all`): now the vault can be left.
        registry.closed("note-1");
        assert_eq!(registry.leave_for("/b"), Err(1));
        registry.closed("note-2");
        assert_eq!(registry.leave_for("/b"), Ok(()));
        // Between the two vaults no window can be opened: a request checked against the old
        // activation a moment ago names a file of the vault that is going.
        assert_eq!(registry.open("/a", "Home.md"), Opened::OtherVault);
        assert_eq!(registry.open("/b", "Home.md"), Opened::OtherVault);
        assert!(registry.activated("/b").is_empty());
        assert_eq!(registry.report(), OpenNotes::default());
        // The same path there is another file, and a late request for the old vault is refused.
        assert_eq!(registry.open("/a", "Home.md"), Opened::OtherVault);
        assert_eq!(registry.open("/b", "Home.md"), Opened::New("note-3".into()));
        // And back: A → B → A is not a reconnect.
        assert_eq!(registry.leave_for("/a"), Err(1));
    }

    #[test]
    fn agents_see_tabs_and_note_windows_and_the_note_in_the_window_in_front() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.set_tabs(Some("Home.md".into()), paths(&["Home.md", "Ideas.md"]));
        assert_eq!(
            registry.report(),
            OpenNotes {
                active: Some("Home.md".into()),
                open: paths(&["Home.md", "Ideas.md"]),
                windows: vec![]
            }
        );
        registry.open("/vault", "Notes/Plan.md");
        // A tab and a window on one file (the race the hash check is the net for): listed once.
        registry.open("/vault", "Ideas.md");
        assert!(!registry.focused("main"), "the main window was in front");
        assert_eq!(
            registry.report(),
            OpenNotes {
                active: Some("Home.md".into()),
                open: paths(&["Home.md", "Ideas.md", "Notes/Plan.md"]),
                windows: paths(&["Notes/Plan.md", "Ideas.md"])
            }
        );
        // The note window comes to the front: its note is the one the person is looking at.
        assert!(registry.focused("note-1"));
        assert!(!registry.focused("note-1"));
        assert_eq!(registry.report().active.as_deref(), Some("Notes/Plan.md"));
        // It follows a rename.
        registry.renamed("Notes", "Projects");
        assert_eq!(
            registry.report().active.as_deref(),
            Some("Projects/Plan.md")
        );
        // Quick capture or a window that isn't ours in front says nothing about notes; the main
        // window does.
        assert!(registry.focused("main"));
        assert_eq!(registry.report().active.as_deref(), Some("Home.md"));
        // The window in front closes: the main window's tab is the note in front again.
        registry.focused("note-1");
        registry.closed("note-1");
        assert_eq!(registry.report().active.as_deref(), Some("Home.md"));
        assert_eq!(registry.report().windows, paths(&["Ideas.md"]));
        // No tab holds a note and no note window is in front: no active note.
        registry.set_tabs(None, vec![]);
        assert_eq!(registry.report().active, None);
        assert_eq!(registry.report().open, paths(&["Ideas.md"]));
    }

    #[test]
    fn a_closing_window_is_asked_to_save_once_and_closes_when_it_agrees() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Home.md");
        assert_eq!(registry.request_close("note-1"), Decision::Ask(1));
        // The red button again while it saves: nothing more to do.
        assert_eq!(registry.request_close("note-1"), Decision::Wait);
        registry.hold_close("note-1");
        assert!(!registry.expire_close("note-1", 1), "it is saving");
        assert!(registry.finish_close("note-1", true));
        // A window the registry doesn't know has nothing to save.
        assert_eq!(registry.request_close("note-9"), Decision::Proceed);
        assert!(!registry.finish_close("note-9", true));
    }

    #[test]
    fn a_window_that_keeps_its_changes_stays_and_can_be_closed_later() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Home.md");
        assert_eq!(registry.request_close("note-1"), Decision::Ask(1));
        registry.hold_close("note-1");
        assert!(!registry.finish_close("note-1", false));
        assert_eq!(registry.label_of("Home.md"), Some("note-1"));
        assert_eq!(registry.request_close("note-1"), Decision::Ask(2));
        // An answer nobody asked for closes nothing.
        let mut other = Registry::default();
        other.activated("/vault");
        other.open("/vault", "Home.md");
        assert!(!other.finish_close("note-1", true));
    }

    #[test]
    fn a_window_that_never_answers_closes_at_the_deadline() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Home.md");
        assert_eq!(registry.request_close("note-1"), Decision::Ask(1));
        assert!(
            !registry.expire_close("note-1", 7),
            "another request's deadline"
        );
        assert!(registry.expire_close("note-1", 1));
        assert!(!registry.expire_close("note-9", 1));
    }

    #[test]
    fn switching_vaults_waits_until_every_note_window_has_saved_and_closed() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        // No note window: nothing to wait for.
        assert_eq!(registry.close_all(true), CloseAll::default());
        registry.open("/vault", "Home.md");
        registry.open("/vault", "Ideas.md");
        registry.open("/vault", "Plan.md");
        // One is already closing by its own red button: it isn't asked twice.
        assert_eq!(registry.request_close("note-2"), Decision::Ask(1));
        assert_eq!(
            registry.close_all(true),
            CloseAll {
                ask: paths(&["note-1", "note-3"]),
                open: 3,
                kept: false
            }
        );
        for label in ["note-1", "note-3"] {
            assert_eq!(registry.request_close(label), Decision::Ask(1));
        }
        // Asked again while they save: only how many are left.
        assert_eq!(
            registry.close_all(false),
            CloseAll {
                ask: vec![],
                open: 3,
                kept: false
            }
        );
        for label in ["note-1", "note-2", "note-3"] {
            assert!(registry.finish_close(label, true));
            registry.closed(label);
        }
        assert_eq!(registry.close_all(false), CloseAll::default());
    }

    #[test]
    fn one_window_kept_open_stops_the_vault_switch_once() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("/vault", "Home.md");
        registry.open("/vault", "Ideas.md");
        // A window kept open before any switch was asked for doesn't count against a later one.
        assert_eq!(registry.request_close("note-1"), Decision::Ask(1));
        assert!(!registry.finish_close("note-1", false));
        let all = registry.close_all(true);
        assert_eq!(all.ask, paths(&["note-1", "note-2"]));
        assert!(!all.kept);
        for label in ["note-1", "note-2"] {
            registry.request_close(label);
        }
        assert!(registry.finish_close("note-2", true));
        registry.closed("note-2");
        // The person keeps note-1's unsaved changes: the switch stops, and is told so once.
        assert!(!registry.finish_close("note-1", false));
        assert_eq!(
            registry.close_all(false),
            CloseAll {
                ask: vec![],
                open: 1,
                kept: true
            }
        );
        // The next switch starts afresh.
        let again = registry.close_all(true);
        assert_eq!((again.ask, again.kept), (paths(&["note-1"]), false));
    }

    #[test]
    fn new_windows_cascade_from_the_main_window_and_start_over() {
        assert_eq!(cascade(0), (28.0, 28.0));
        assert_eq!(cascade(1), (56.0, 56.0));
        assert_eq!(cascade(7), (224.0, 224.0));
        assert_eq!(cascade(8), cascade(0));
    }

    #[test]
    fn a_window_is_titled_with_its_file_name() {
        assert_eq!(title_of("Notes/Plan.md"), "Plan");
        assert_eq!(title_of("Home.md"), "Home");
        assert_eq!(title_of("Assets/diagram.canvas"), "diagram.canvas");
        assert_eq!(title_of("Notes/archive.md/photo.png"), "photo.png");
    }

    /// Whether `dir` is on a volume that ignores case (macOS's default), where `plan.md` opens
    /// `Plan.md`.
    fn ignores_case(dir: &std::path::Path) -> bool {
        std::fs::write(dir.join("Case-Probe"), "").unwrap();
        let yes = dir.join("case-probe").exists();
        std::fs::remove_file(dir.join("Case-Probe")).unwrap();
        yes
    }

    #[test]
    fn a_file_is_found_by_the_spelling_the_vault_lists_it_under() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("Notes")).unwrap();
        std::fs::write(dir.path().join("Notes/Plan.md"), "plan").unwrap();
        std::fs::create_dir_all(dir.path().join(".hidden")).unwrap();
        std::fs::write(dir.path().join(".hidden/secret.md"), "x").unwrap();
        let ws = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        );
        let mut registry = Registry::default();
        registry.activated("/vault");
        let plan = file_in(&ws, "Notes/Plan.md").unwrap();
        assert_eq!(plan, "Notes/Plan.md");
        assert_eq!(file_in(&ws, "Notes//./Plan.md").unwrap(), "Notes/Plan.md");
        let window = label(registry.open("/vault", &plan));
        if ignores_case(dir.path()) {
            // One file under any case: it has one window.
            let other = file_in(&ws, "notes/plan.md").unwrap();
            assert_eq!(other, "Notes/Plan.md");
            assert_eq!(registry.open("/vault", &other), Opened::Existing(window));
        } else {
            // Another name is another file here, and there is none.
            assert_eq!(
                file_in(&ws, "notes/plan.md").unwrap_err().code(),
                "not_found"
            );
            std::fs::create_dir_all(dir.path().join("notes")).unwrap();
            std::fs::write(dir.path().join("notes/plan.md"), "other").unwrap();
            let other = file_in(&ws, "notes/plan.md").unwrap();
            assert_eq!(other, "notes/plan.md");
            assert_ne!(label(registry.open("/vault", &other)), window);
        }
        // What isn't a file the vault shows has no window.
        assert_eq!(file_in(&ws, "Notes").unwrap_err().code(), "not_found");
        assert_eq!(file_in(&ws, "Gone.md").unwrap_err().code(), "not_found");
        assert_eq!(
            file_in(&ws, "../outside.md").unwrap_err().code(),
            "invalid_path"
        );
        assert_eq!(
            file_in(&ws, ".hidden/secret.md").unwrap_err().code(),
            "invalid_path"
        );
    }

    #[test]
    fn the_main_windows_report_is_stored_with_the_note_windows() {
        let dir = tempfile::tempdir().unwrap();
        let state = VaultState::in_dir(dir.path().join("state")).unwrap();
        let windows = NoteWindows::default();
        windows.registry().activated("/vault");
        windows.registry().open("/vault", "Notes/Plan.md");
        windows.registry().focused("note-1");
        report_tabs(
            &windows,
            &state,
            Some("Home.md".into()),
            paths(&["Home.md"]),
        )
        .unwrap();
        assert_eq!(
            state.open_notes().unwrap().unwrap(),
            OpenNotes {
                active: Some("Notes/Plan.md".into()),
                open: paths(&["Home.md", "Notes/Plan.md"]),
                windows: paths(&["Notes/Plan.md"])
            }
        );
    }
}
