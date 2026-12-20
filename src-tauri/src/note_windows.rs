//! A note in a window of its own: File › Open in New Window moves a tab out of the main window.
//!
//! Each note window is a separate web view showing one file for its whole life (the UI renders
//! `ui/src/views/NoteWindow.tsx` instead of the app when it sees `__MOSAIC_NOTE__`). It has its own
//! buffer and saves through `write_file` with the hash it read, like a tab: nothing is shared
//! between windows and nothing is held here. What is kept here is the [`Registry`]: which file
//! each window shows. One window per file: asked for again, the window comes to the front. A
//! window follows its file when it is renamed or moved, never outlives the vault activation it
//! was opened in, and is asked to save before it closes (see `quit.rs`).
//!
//! The registry is plain data, tested below. The functions that touch windows are thin, because
//! only a packaged app on a Mac can run them (docs/NATIVE_SMOKE.md).

use crate::quit::{self, Decision, Gate, Kind};
use crate::{AppState, CmdResult, VaultSession};
use mosaic_core::open_notes::{self, OpenNotes};
use mosaic_core::vault_state::VaultState;
use mosaic_core::{Error, Workspace};
use serde::Serialize;
use std::sync::{Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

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
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Opened {
    /// The file already has this window: bring it to the front.
    Existing(String),
    /// A window to make, under this label.
    New(String),
}

/// What became of the note windows when a vault was activated.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Activated {
    /// Windows of the vault that was open before: they go.
    pub(crate) stale: Vec<String>,
    /// Windows of this vault, opened again (a reconnect): they stay and take the new activation.
    pub(crate) kept: Vec<String>,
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

    /// The window for `path`: the one it has, or a new label for the caller to build.
    pub(crate) fn open(&mut self, path: &str) -> Opened {
        if let Some(label) = self.label_of(path) {
            return Opened::Existing(label.to_owned());
        }
        self.made += 1;
        let label = format!("{LABEL_PREFIX}{}", self.made);
        self.windows.push(Entry {
            label: label.clone(),
            path: path.to_owned(),
            closing: Gate::default(),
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

    /// The vault at `root` was activated. Windows of another vault are stale: their paths mean
    /// nothing in this one. Windows of the same vault (it was reconnected) stay.
    pub(crate) fn activated(&mut self, root: &str) -> Activated {
        self.tabs = OpenNotes::default();
        self.closing_all = false;
        self.kept = false;
        if self.root.as_deref() == Some(root) {
            return Activated {
                stale: Vec::new(),
                kept: self.labels(),
            };
        }
        self.root = Some(root.to_owned());
        self.front = None;
        self.moving.clear();
        Activated {
            stale: std::mem::take(&mut self.windows)
                .into_iter()
                .map(|w| w.label)
                .collect(),
            kept: Vec::new(),
        }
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
}

fn registry(app: &AppHandle) -> MutexGuard<'_, Registry> {
    app.state::<NoteWindows>().inner().registry()
}

/// A note or view to show in the main window, or a note window's file, for the vault activation
/// it belongs to.
#[derive(Serialize, Clone)]
struct NotePath {
    session: VaultSession,
    path: String,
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

fn session(app: &AppHandle) -> Option<VaultSession> {
    let state = app.state::<AppState>();
    let ws = state.get().ok()?;
    state.session_for(&ws)
}

/// Brings a window to the front.
fn show(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn build(app: &AppHandle, label: &str, path: &str, index: u64) -> tauri::Result<WebviewWindow> {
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
fn changed(app: &AppHandle) {
    if let Some(session) = session(app) {
        let paths = registry(app).paths();
        let _ = app.emit_to(MAIN, WINDOWS_CHANGED_EVENT, OpenWindows { session, paths });
    }
    write_report(app);
}

/// Stores what the app has open for `get_open_notes` (`mosaic_core::open_notes`).
fn write_report(app: &AppHandle) {
    let Ok(ws) = app.state::<AppState>().get() else {
        return;
    };
    let report = registry(app).report();
    if let Ok(state) = VaultState::open(ws.vault.root()) {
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
pub(crate) fn in_front(app: &AppHandle) -> Option<String> {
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
pub(crate) fn window_focused(app: &AppHandle, label: &str) {
    crate::menu::window_focused(app, label);
    let changed = registry(app).focused(label);
    if changed {
        write_report(app);
    }
}

/// A vault was activated: note windows of the vault that was open before go (the main window
/// saved and closed them before it switched; this is the net under that), and those of the same
/// vault, reconnected, take the new activation.
pub(crate) fn vault_activated(app: &AppHandle, root: &str) {
    let Activated { stale, kept } = registry(app).activated(root);
    for label in &stale {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.destroy();
        }
    }
    for label in &kept {
        let _ = app.emit_to(label.as_str(), VAULT_REACTIVATED_EVENT, ());
    }
}

/// A rename or move the app is carrying out, from before the file moves until the note windows
/// were told (or it failed). While it lasts, a note window that finds its file missing learns
/// from `note_window_path` that it is moving, whichever of the watcher's event and the move's
/// own reaches it first.
pub(crate) struct Moving<'a> {
    app: &'a AppHandle,
    from: String,
}

/// The app is about to rename or move `from`, spelled as the vault lists it.
pub(crate) fn moving<'a>(app: &'a AppHandle, from: &str) -> Moving<'a> {
    registry(app).begin_move(from);
    Moving {
        app,
        from: from.to_owned(),
    }
}

impl Moving<'_> {
    /// The file is at `to` now: its windows follow, then stop waiting.
    pub(crate) fn done(self, to: &str) {
        moved(self.app, &self.from, to);
    }
}

impl Drop for Moving<'_> {
    fn drop(&mut self) {
        registry(self.app).end_move(&self.from);
    }
}

/// A file or folder was renamed or moved through Mosaic: note windows follow their files.
pub(crate) fn moved(app: &AppHandle, from: &str, to: &str) {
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
pub(crate) fn show_if_open(app: &AppHandle, ws: &Workspace, path: &str) -> bool {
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
pub(crate) fn request_close(app: &AppHandle, label: &str) {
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
                std::thread::sleep(quit::ANSWER_WITHIN);
                let expired = registry(&app).expire_close(&label, ticket);
                if expired {
                    destroy(&app, &label);
                }
            });
        }
    }
}

fn destroy(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_webview_window(label) {
        let _ = window.destroy();
    }
}

/// The window `label` heard a close or quit request and is saving (`hold_quit`).
pub(crate) fn hold_close(app: &AppHandle, label: &str) {
    if is_label(label) {
        registry(app).hold_close(label);
    }
}

/// The window `label` answered a close or quit request (`finish_quit`): if its own close was
/// being answered, it closes now, or stays.
pub(crate) fn finish_close(app: &AppHandle, label: &str, proceed: bool) {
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
pub(crate) fn window_destroyed(app: &AppHandle, label: &str) {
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
pub(crate) fn open_note_window(
    app: AppHandle,
    state: State<AppState>,
    path: String,
    generation: String,
) -> CmdResult<Vec<String>> {
    let ws = state.get_for(&generation)?;
    let path = file_in(&ws, &path)?;
    let (opened, index) = {
        let mut registry = registry(&app);
        let index = registry.made();
        (registry.open(&path), index)
    };
    match opened {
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
pub(crate) fn note_window_path(
    window: WebviewWindow,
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
pub(crate) fn show_note(
    window: WebviewWindow,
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

/// Runs a command of the UI's registry in the main window and brings it to the front: what a note
/// window does with the commands that need the whole workspace (`ui/src/noteWindowCommands.ts`).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn run_in_main_window(app: AppHandle, command: String) {
    let _ = app.emit_to(MAIN, crate::menu::MENU_COMMAND_EVENT, command);
    show(&app, MAIN);
}

/// Closes the calling note window, which has saved its note (⌘W, or its file was deleted: the
/// main window then says so, since the window that could have is gone).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn close_note_window(window: WebviewWindow, deleted: bool) {
    if !is_label(window.label()) {
        return;
    }
    let app = window.app_handle();
    if deleted {
        let path = registry(app).path_of(window.label()).map(str::to_owned);
        if let (Some(path), Some(session)) = (path, session(app)) {
            let _ = app.emit_to(MAIN, WINDOW_CLOSED_EVENT, NotePath { session, path });
        }
    }
    let _ = window.destroy();
}

/// Asks every note window to save and close, before the main window switches vaults. Called with
/// `start`, then again without until no window is open or one is kept (see
/// [`Registry::close_all`]).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn close_note_windows(app: AppHandle, start: bool) -> NoteWindowsClosing {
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
pub(crate) fn raise_window(window: WebviewWindow) {
    let _ = window.unminimize();
    let _ = window.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;
    use mosaic_core::{Vault, index::Index};

    fn label(opened: Opened) -> String {
        match opened {
            Opened::New(label) | Opened::Existing(label) => label,
        }
    }

    fn paths(list: &[&str]) -> Vec<String> {
        list.iter().map(|p| p.to_string()).collect()
    }

    #[test]
    fn a_file_has_one_window_and_asking_again_finds_it() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        assert_eq!(registry.open("Notes/Plan.md"), Opened::New("note-1".into()));
        assert_eq!(registry.open("Home.md"), Opened::New("note-2".into()));
        // The same file again: its window, not a second one.
        assert_eq!(
            registry.open("Notes/Plan.md"),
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
        registry.open("Home.md");
        registry.open("Ideas.md");
        assert_eq!(registry.closed("note-1"), Some("Home.md".into()));
        assert_eq!(registry.closed("note-1"), None);
        assert_eq!(registry.label_of("Home.md"), None);
        // Opened again (after a deletion and a new file there, say): another window, another label,
        // so nothing meant for the old window can reach the new one.
        assert_eq!(registry.open("Home.md"), Opened::New("note-3".into()));
        assert_eq!(registry.paths(), paths(&["Ideas.md", "Home.md"]));
    }

    #[test]
    fn windows_follow_their_files_when_they_are_renamed_or_moved() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("Notes/Plan.md");
        registry.open("Notes/Sub/Deep.md");
        registry.open("Notes2/Other.md");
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
        registry.open("Notes/Plan.md");
        registry.open("Notes2/Other.md");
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
        registry.activated("/other");
        registry.open("Notes/Plan.md");
        assert!(!registry.shown_in("note-3").unwrap().1);
    }

    #[test]
    fn note_windows_never_outlive_their_vault() {
        let mut registry = Registry::default();
        assert_eq!(registry.activated("/a"), Activated::default());
        registry.open("Home.md");
        registry.open("Ideas.md");
        registry.set_tabs(Some("Tab.md".into()), paths(&["Tab.md"]));
        registry.focused("note-2");
        // The same vault opened again (reconnected): the windows stay, for the new activation.
        assert_eq!(
            registry.activated("/a"),
            Activated {
                stale: vec![],
                kept: paths(&["note-1", "note-2"])
            }
        );
        // The tabs are the new activation's to report.
        assert_eq!(registry.report().open, paths(&["Home.md", "Ideas.md"]));
        // Another vault: every window goes, and the same path there is another file.
        assert_eq!(
            registry.activated("/b"),
            Activated {
                stale: paths(&["note-1", "note-2"]),
                kept: vec![]
            }
        );
        assert!(registry.paths().is_empty());
        assert_eq!(registry.report(), OpenNotes::default());
        assert_eq!(registry.open("Home.md"), Opened::New("note-3".into()));
        // And back: A → B → A is not a reconnect.
        assert_eq!(registry.activated("/a").stale, paths(&["note-3"]));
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
        registry.open("Notes/Plan.md");
        // A tab and a window on one file (the race the hash check is the net for): listed once.
        registry.open("Ideas.md");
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
        registry.open("Home.md");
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
        registry.open("Home.md");
        assert_eq!(registry.request_close("note-1"), Decision::Ask(1));
        registry.hold_close("note-1");
        assert!(!registry.finish_close("note-1", false));
        assert_eq!(registry.label_of("Home.md"), Some("note-1"));
        assert_eq!(registry.request_close("note-1"), Decision::Ask(2));
        // An answer nobody asked for closes nothing.
        let mut other = Registry::default();
        other.activated("/vault");
        other.open("Home.md");
        assert!(!other.finish_close("note-1", true));
    }

    #[test]
    fn a_window_that_never_answers_closes_at_the_deadline() {
        let mut registry = Registry::default();
        registry.activated("/vault");
        registry.open("Home.md");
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
        registry.open("Home.md");
        registry.open("Ideas.md");
        registry.open("Plan.md");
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
        registry.open("Home.md");
        registry.open("Ideas.md");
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
        let window = label(registry.open(&plan));
        if ignores_case(dir.path()) {
            // One file under any case: it has one window.
            let other = file_in(&ws, "notes/plan.md").unwrap();
            assert_eq!(other, "Notes/Plan.md");
            assert_eq!(registry.open(&other), Opened::Existing(window));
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
            assert_ne!(label(registry.open(&other)), window);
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
        windows.registry().open("Notes/Plan.md");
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
