//! The macOS menu bar: Mosaic, File, Edit, View, Window and Help.
//!
//! Most items run a command from the UI's registry (`ui/src/commands.ts`): the item's id is the
//! command id, and choosing it emits [`MENU_COMMAND_EVENT`] to the window, which runs the command the
//! same way the palette does. Their shortcuts come from the UI too (`sync_menu`), so a shortcut
//! changed in Settings › Shortcuts shows, and works, in the menu. The web view sees a key first: a
//! shortcut the UI handles never reaches the menu, so nothing runs twice.
//!
//! The menu bar belongs to the app, not to a window. Each window that holds notes (the main one, and
//! a note in a window of its own: `note_windows.rs`) says what its commands can do; the menu shows
//! what the window in front said, and a chosen item runs there.
//!
//! Other platforms keep Tauri's default (no menu bar on Windows and Linux); `sync_menu` does nothing
//! there.

use serde::Deserialize;
use specta::Type;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;

/// The event a chosen command item sends to the window; the payload is the command id.
pub(crate) const MENU_COMMAND_EVENT: &str = "menu-command";
const GITHUB_URL: &str = "https://github.com/jacquat-jonathan/mosaic";

/// Items AppKit (through muda) implements itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Native {
    About,
    Services,
    Hide,
    HideOthers,
    ShowAll,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Fullscreen,
    Minimize,
    Zoom,
    BringAllToFront,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Entry {
    /// A UI command: (command id, menu title).
    Command(&'static str, &'static str),
    /// Handled here: (id, title, accelerator).
    App(&'static str, &'static str, Option<&'static str>),
    Native(Native),
    Separator,
}

use Entry::{App, Command, Separator};

const CLOSE_WINDOW: &str = "close-window";
const OPEN_GITHUB: &str = "open-github";
/// Ours, not AppKit's `terminate:`, which exits without giving the window a turn to save.
const QUIT: &str = "quit";

/// The whole menu bar, as data. macOS titles the first menu with the app's name whatever it's called here.
pub(crate) const LAYOUT: &[(&str, &[Entry])] = &[
    (
        "Mosaic",
        &[
            Entry::Native(Native::About),
            Separator,
            Command("settings", "Settings…"),
            Command("check-updates", "Check for Updates…"),
            Separator,
            Entry::Native(Native::Services),
            Separator,
            Entry::Native(Native::Hide),
            Entry::Native(Native::HideOthers),
            Entry::Native(Native::ShowAll),
            Separator,
            App(QUIT, "Quit Mosaic", Some("Cmd+KeyQ")),
        ],
    ),
    (
        "File",
        &[
            Command("new-note", "New Note"),
            Command("new-folder", "New Folder"),
            Command("daily-note", "Open Today’s Daily Note"),
            Command("quick-capture", "Quick Capture…"),
            Separator,
            Command("switcher", "Quick Open…"),
            Command("open-vault", "Open Vault…"),
            Command("create-vault", "Create Vault…"),
            Separator,
            Command("save", "Save"),
            Command("export-html", "Export as HTML…"),
            Command("export-pdf", "Export as PDF…"),
            // Only the export: "Copy for Confluence" writes the clipboard, which the web view allows
            // during a click or key press in the page, not from the native menu.
            Command("export-confluence", "Export for Confluence…"),
            Separator,
            Command("open-in-new-window", "Open in New Window"),
            Command("close-tab", "Close Tab"),
            // Not the native Close Window: that one takes ⌘W, which is Close Tab here.
            App(CLOSE_WINDOW, "Close Window", Some("Cmd+Shift+KeyW")),
        ],
    ),
    (
        "Edit",
        &[
            Entry::Native(Native::Undo),
            Entry::Native(Native::Redo),
            Separator,
            Entry::Native(Native::Cut),
            Entry::Native(Native::Copy),
            Entry::Native(Native::Paste),
            Entry::Native(Native::SelectAll),
            Separator,
            // ⌘F stays with the editor's find-in-note.
            Command("search", "Search in All Files…"),
        ],
    ),
    (
        "View",
        &[
            Command("destination-notes", "Files"),
            Command("destination-find", "Find"),
            Command("destination-ai", "AI"),
            Separator,
            Command("open-board", "Board"),
            Command("open-todo", "To-do List"),
            Command("calendar", "Calendar"),
            Command("graph", "Graph View"),
            Command("chat", "Chat with Claude"),
            Command("palette", "Command Palette…"),
            Separator,
            Command("toggle-left", "Toggle Sidebar"),
            Command("toggle-right", "Toggle Context Panel"),
            Command("split-right", "Split Right"),
            Command("split-down", "Split Down"),
            Separator,
            Command("zoom-in", "Zoom In"),
            Command("zoom-out", "Zoom Out"),
            Command("zoom-reset", "Actual Size"),
            Separator,
            // The way out when a custom stylesheet has made the window unusable.
            Command("turn-off-custom-css", "Turn Off Custom CSS"),
            Separator,
            Entry::Native(Native::Fullscreen),
        ],
    ),
    (
        "Window",
        &[
            Entry::Native(Native::Minimize),
            Entry::Native(Native::Zoom),
            Separator,
            Entry::Native(Native::BringAllToFront),
        ],
    ),
    (
        "Help",
        &[
            Command("feedback", "Send Feedback…"),
            Command("shortcuts", "Keyboard Shortcuts"),
            Separator,
            App(OPEN_GITHUB, "Mosaic on GitHub", None),
        ],
    ),
];

/// The UI commands the menu runs, in menu order; exported to the UI as `MENU_COMMANDS`.
pub(crate) fn command_ids() -> Vec<&'static str> {
    LAYOUT
        .iter()
        .flat_map(|(_, entries)| entries.iter())
        .filter_map(|entry| match entry {
            Command(id, _) => Some(*id),
            _ => None,
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
enum Action<'a> {
    RunCommand(&'a str),
    CloseWindow,
    Quit,
    OpenUrl(&'static str),
    /// Close the quick capture window (⌘W while it is in front).
    DismissCapture,
    Ignore,
}

fn action(id: &str) -> Action<'_> {
    match id {
        CLOSE_WINDOW => Action::CloseWindow,
        QUIT => Action::Quit,
        OPEN_GITHUB => Action::OpenUrl(GITHUB_URL),
        _ if command_ids().contains(&id) => Action::RunCommand(id),
        // Native items never get here; anything else isn't ours.
        _ => Action::Ignore,
    }
}

/// The command that ⌘W runs in the main window.
const CLOSE_TAB: &str = "close-tab";
const MAIN: &str = "main";

/// The window a chosen menu item is meant for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Front {
    Main,
    /// Quick capture is the window in front.
    Capture,
    /// A note in a window of its own is in front: its label.
    Note(String),
}

impl Front {
    /// The window whose commands the menu runs and shows: a note window in front, else the main one.
    fn window(&self) -> &str {
        match self {
            Front::Note(label) => label,
            Front::Main | Front::Capture => MAIN,
        }
    }
}

/// Menu shortcuts are app-wide, but the vault commands act on a window that holds notes. While
/// quick capture is in front they would run there unseen, so they are dropped; closing closes
/// capture instead. With a note window in front, the commands run there (see [`Front::window`]).
fn route<'a>(action: Action<'a>, front: &Front) -> Action<'a> {
    if *front != Front::Capture {
        return action;
    }
    match action {
        Action::CloseWindow | Action::RunCommand(CLOSE_TAB) => Action::DismissCapture,
        Action::RunCommand(_) => Action::Ignore,
        other => other,
    }
}

/// Runs a chosen menu item (registered on every platform; only macOS has the items).
pub(crate) fn on_event(app: &AppHandle, id: &str) {
    let in_front = |label: &str| {
        app.get_webview_window(label)
            .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
    };
    let front = if in_front(crate::capture::LABEL) {
        Front::Capture
    } else {
        crate::note_windows::in_front(app).map_or(Front::Main, Front::Note)
    };
    match route(action(id), &front) {
        Action::RunCommand(command) => {
            let _ = app.emit_to(front.window(), MENU_COMMAND_EVENT, command);
        }
        // close(), not destroy(): CloseRequested still saves the window's place (the main
        // window) and gives a note window its turn to save.
        Action::CloseWindow => {
            if let Some(window) = app.get_webview_window(front.window()) {
                let _ = window.close();
            }
        }
        Action::Quit => {
            if crate::quit::allow(app, crate::quit::Kind::Quit) {
                app.exit(0);
            }
        }
        Action::OpenUrl(url) => {
            let _ = app.opener().open_url(url, None::<&str>);
        }
        Action::DismissCapture => crate::capture::dismiss(app),
        Action::Ignore => {}
    }
}

/// A command item of the menu bar, as far as [`sync_menu`] changes it.
pub(crate) trait CommandItem: Clone {
    /// Shows `accelerator` beside the item and dims it unless `enabled`.
    fn show(&self, accelerator: Option<&str>, enabled: bool);
}

impl CommandItem for tauri::menu::MenuItem<tauri::Wry> {
    fn show(&self, accelerator: Option<&str>, enabled: bool) {
        let _ = self.set_accelerator(accelerator);
        let _ = self.set_enabled(enabled);
    }
}

/// The menu bar's command items and what each window said about them.
///
/// THE RULE: no item is changed ([`CommandItem::show`]) while `items` or `synced` is locked.
/// Tauri's `MenuItem` setters run on the main thread and, called from any other thread, block
/// until it has run them (`run_on_main_thread_blocking`). The main thread takes these locks
/// itself, in window events ([`window_focused`], [`window_gone`]): a worker that held one while
/// it waited for the main thread, and a main thread that waited for that lock, would stop the
/// app for good, with every unsaved note in it. So [`Menus::plan`] decides under the locks what
/// to change and returns it as data, and [`carry_out`] changes the items once the locks are
/// released (`the_menu_is_changed_with_no_lock_held` and
/// `a_window_coming_to_the_front_never_waits_for_a_menu_sync` hold this). [`refresh`]
/// additionally does both on the main thread, so that changes reach the menu bar in the order
/// they were decided.
pub(crate) struct Menus<I> {
    /// The command items, by id, so `sync_menu` can change them. Empty off macOS.
    items: Mutex<HashMap<String, I>>,
    synced: Mutex<Synced>,
}

pub(crate) type MenuState = Menus<tauri::menu::MenuItem<tauri::Wry>>;

impl<I> Default for Menus<I> {
    fn default() -> Self {
        Self {
            items: Mutex::default(),
            synced: Mutex::default(),
        }
    }
}

/// One item to change: decided by [`Menus::plan`], done by [`carry_out`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Change<I> {
    item: I,
    accelerator: Option<String>,
    enabled: bool,
}

impl<I: Clone> Menus<I> {
    /// Records what happened (`change`: a window said something, came to the front or went)
    /// and returns what the menu bar must show for it. Both locks are released before this
    /// returns, one after the other: the result is data, to hand to [`carry_out`].
    fn plan(
        &self,
        change: impl FnOnce(&mut Synced) -> Option<Vec<MenuItemSync>>,
    ) -> Vec<Change<I>> {
        let now = {
            let mut synced = self.synced.lock().expect("menu lock poisoned");
            change(&mut synced)
        };
        let Some(now) = now else {
            return Vec::new();
        };
        let items = self.items.lock().expect("menu lock poisoned");
        // Ids that aren't menu items are skipped; off macOS there are none.
        now.into_iter()
            .filter_map(|sync| {
                Some(Change {
                    item: items.get(&sync.id)?.clone(),
                    accelerator: usable_accelerator(sync.accelerator.as_deref()).map(str::to_owned),
                    enabled: sync.enabled,
                })
            })
            .collect()
    }
}

/// Puts planned changes in the menu bar. Never called with a lock of [`Menus`] held (THE RULE).
fn carry_out<I: CommandItem>(changes: Vec<Change<I>>) {
    for change in changes {
        change
            .item
            .show(change.accelerator.as_deref(), change.enabled);
    }
}

/// What each window last said about the command items, and the window whose word applies: the
/// one in front.
#[derive(Default, Debug)]
pub(crate) struct Synced {
    /// A note window's label; none: the main window.
    front: Option<String>,
    by_window: HashMap<String, Vec<MenuItemSync>>,
}

impl Synced {
    fn front(&self) -> &str {
        self.front.as_deref().unwrap_or(MAIN)
    }

    /// `window` said `items`: they are returned when that window is the one in front.
    fn store(&mut self, window: &str, items: Vec<MenuItemSync>) -> Option<Vec<MenuItemSync>> {
        self.by_window.insert(window.to_owned(), items);
        (self.front() == window).then(|| self.by_window[window].clone())
    }

    /// `window` came to the front: what it last said, if it said anything yet.
    fn focus(&mut self, window: &str) -> Option<Vec<MenuItemSync>> {
        self.front = (window != MAIN).then(|| window.to_owned());
        self.by_window.get(window).cloned()
    }

    /// `window` is gone. If it was in front, the main window's word applies until another window
    /// comes to the front.
    fn forget(&mut self, window: &str) -> Option<Vec<MenuItemSync>> {
        self.by_window.remove(window);
        if self.front.as_deref() != Some(window) {
            return None;
        }
        self.front = None;
        self.by_window.get(MAIN).cloned()
    }
}

/// What the UI says about one command item.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Type)]
pub(crate) struct MenuItemSync {
    id: String,
    /// Like "Cmd+Shift+KeyN" (key part is a `KeyboardEvent.code`); none removes the shortcut.
    accelerator: Option<String>,
    /// Whether the command can run now (e.g. most need a vault).
    enabled: bool,
}

/// A menu shortcut must hold ⌘: one without it would take that key from text the user types.
fn usable_accelerator(accelerator: Option<&str>) -> Option<&str> {
    let accelerator = accelerator?;
    let mut parts: Vec<&str> = accelerator.split('+').map(str::trim).collect();
    parts.pop().filter(|key| !key.is_empty())?;
    parts
        .iter()
        .any(|m| {
            matches!(
                m.to_ascii_uppercase().as_str(),
                "CMD" | "COMMAND" | "SUPER" | "META" | "CMDORCTRL" | "COMMANDORCONTROL"
            )
        })
        .then_some(accelerator)
}

/// Records `change` and shows its result in the menu bar, on the main thread: at once when
/// called there (a window event), queued when called from a command's thread, which doesn't
/// wait. Every change is thus decided and shown in one step, in order, and no thread ever waits
/// for the main thread with a menu lock in hand (THE RULE on [`Menus`]).
fn refresh<R: tauri::Runtime>(
    app: &AppHandle<R>,
    change: impl FnOnce(&mut Synced) -> Option<Vec<MenuItemSync>> + Send + 'static,
) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        // No menu bar (a test's app): nothing to show.
        if let Some(menus) = handle.try_state::<MenuState>() {
            carry_out(menus.plan(change));
        }
    });
}

/// The calling window's command items: their shortcuts (from Settings › Shortcuts) and whether
/// they can run there. The menu bar shows them while that window is the one in front.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn sync_menu(window: tauri::WebviewWindow, items: Vec<MenuItemSync>) {
    let label = window.label().to_owned();
    refresh(window.app_handle(), move |synced| {
        synced.store(&label, items)
    });
}

/// `window` (the main window or a note window) came to the front: the menu shows its commands.
pub(crate) fn window_focused<R: tauri::Runtime>(app: &AppHandle<R>, window: &str) {
    let window = window.to_owned();
    refresh(app, move |synced| synced.focus(&window));
}

/// A note window is gone: the menu no longer shows its commands.
pub(crate) fn window_gone<R: tauri::Runtime>(app: &AppHandle<R>, window: &str) {
    let window = window.to_owned();
    refresh(app, move |synced| synced.forget(&window));
}

/// Builds the menu bar and makes it the app's menu.
#[cfg(target_os = "macos")]
pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, Submenu};

    let menu = Menu::new(app)?;
    let mut commands = HashMap::new();
    let mut submenus = Vec::new();
    for (title, entries) in LAYOUT {
        let submenu = Submenu::new(app, *title, true)?;
        for entry in *entries {
            match entry {
                Command(id, label) => {
                    // No shortcut until the UI says which one applies.
                    let item = MenuItem::with_id(app, *id, *label, true, None::<&str>)?;
                    submenu.append(&item)?;
                    commands.insert((*id).to_owned(), item);
                }
                App(id, label, accelerator) => {
                    submenu.append(&MenuItem::with_id(app, *id, *label, true, *accelerator)?)?
                }
                Entry::Native(native) => submenu.append(&native_item(app, *native)?)?,
                Separator => submenu.append(&tauri::menu::PredefinedMenuItem::separator(app)?)?,
            }
        }
        menu.append(&submenu)?;
        submenus.push((*title, submenu));
    }
    app.set_menu(menu)?;
    for (title, submenu) in submenus {
        match title {
            // The window list goes here, and the Help menu gets the system's search field.
            "Window" => submenu.set_as_windows_menu_for_nsapp()?,
            "Help" => submenu.set_as_help_menu_for_nsapp()?,
            _ => {}
        }
    }
    *app.state::<MenuState>()
        .items
        .lock()
        .expect("menu lock poisoned") = commands;
    Ok(())
}

#[cfg(target_os = "macos")]
fn native_item(
    app: &AppHandle,
    native: Native,
) -> tauri::Result<tauri::menu::PredefinedMenuItem<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, PredefinedMenuItem as P};

    let name = app.package_info().name.clone();
    Ok(match native {
        Native::About => P::about(
            app,
            Some(&format!("About {name}")),
            Some(AboutMetadata {
                name: Some(name.clone()),
                version: Some(app.package_info().version.to_string()),
                copyright: app.config().bundle.copyright.clone(),
                ..Default::default()
            }),
        )?,
        Native::Services => P::services(app, None)?,
        Native::Hide => P::hide(app, Some(&format!("Hide {name}")))?,
        Native::HideOthers => P::hide_others(app, None)?,
        Native::ShowAll => P::show_all(app, None)?,
        Native::Undo => P::undo(app, None)?,
        Native::Redo => P::redo(app, None)?,
        Native::Cut => P::cut(app, None)?,
        Native::Copy => P::copy(app, None)?,
        Native::Paste => P::paste(app, None)?,
        Native::SelectAll => P::select_all(app, None)?,
        Native::Fullscreen => P::fullscreen(app, Some("Enter Full Screen"))?,
        Native::Minimize => P::minimize(app, None)?,
        Native::Zoom => P::maximize(app, Some("Zoom"))?,
        Native::BringAllToFront => P::bring_all_to_front(app, None)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;
    use std::str::FromStr;

    fn ids() -> Vec<&'static str> {
        LAYOUT
            .iter()
            .flat_map(|(_, entries)| entries.iter())
            .filter_map(|entry| match entry {
                Command(id, _) | App(id, _, _) => Some(*id),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn the_menu_bar_has_the_standard_mac_menus() {
        let titles: Vec<_> = LAYOUT.iter().map(|(title, _)| *title).collect();
        assert_eq!(titles, ["Mosaic", "File", "Edit", "View", "Window", "Help"]);
    }

    #[test]
    fn every_item_has_its_own_id() {
        let ids = ids();
        let unique: HashSet<_> = ids.iter().collect();
        assert_eq!(unique.len(), ids.len(), "duplicate menu ids in {ids:?}");
    }

    #[test]
    fn menus_never_start_or_end_with_a_separator_or_double_one() {
        for (title, entries) in LAYOUT {
            assert_ne!(entries.first(), Some(&Separator), "{title}");
            assert_ne!(entries.last(), Some(&Separator), "{title}");
            assert!(
                entries
                    .windows(2)
                    .all(|w| !(w[0] == Separator && w[1] == Separator)),
                "{title} has two separators in a row"
            );
        }
    }

    #[test]
    fn standard_text_editing_stays_native() {
        let edit = LAYOUT.iter().find(|(t, _)| *t == "Edit").unwrap().1;
        for native in [
            Native::Undo,
            Native::Redo,
            Native::Cut,
            Native::Copy,
            Native::Paste,
            Native::SelectAll,
        ] {
            assert!(edit.contains(&Entry::Native(native)), "{native:?}");
        }
    }

    #[test]
    fn shortcuts_pressed_in_quick_capture_never_reach_the_main_window() {
        assert!(command_ids().contains(&CLOSE_TAB));
        let capture = Front::Capture;
        // ⌘W closes the capture window, not a tab behind it.
        assert_eq!(route(action(CLOSE_TAB), &capture), Action::DismissCapture);
        assert_eq!(
            route(action(CLOSE_WINDOW), &capture),
            Action::DismissCapture
        );
        // ⌘N, ⌘, and the rest would act on the vault unseen.
        for id in command_ids() {
            if id != CLOSE_TAB {
                assert_eq!(route(action(id), &capture), Action::Ignore, "{id}");
            }
        }
        assert_eq!(route(action(QUIT), &capture), Action::Quit);
        assert_eq!(
            route(action(OPEN_GITHUB), &capture),
            Action::OpenUrl(GITHUB_URL)
        );
        // With the main window in front nothing changes.
        assert_eq!(
            route(action("new-note"), &Front::Main),
            Action::RunCommand("new-note")
        );
        assert_eq!(
            route(action(CLOSE_TAB), &Front::Main),
            Action::RunCommand(CLOSE_TAB)
        );
        assert_eq!(
            route(action(CLOSE_WINDOW), &Front::Main),
            Action::CloseWindow
        );
    }

    #[test]
    fn a_chosen_item_runs_in_the_note_window_in_front() {
        let note = Front::Note("note-3".into());
        // Every command, ⌘W and Close Window included, goes to the window in front: it decides
        // what the command means there (ui/src/noteWindowCommands.ts).
        for id in command_ids() {
            assert_eq!(route(action(id), &note), Action::RunCommand(id), "{id}");
        }
        assert_eq!(route(action(CLOSE_WINDOW), &note), Action::CloseWindow);
        assert_eq!(route(action(QUIT), &note), Action::Quit);
        assert_eq!(note.window(), "note-3");
        assert_eq!(Front::Main.window(), "main");
        // Quick capture's dropped commands aside, its closing acts on capture, never on main.
        assert_eq!(Front::Capture.window(), "main");
    }

    fn item(id: &str, enabled: bool) -> MenuItemSync {
        MenuItemSync {
            id: id.into(),
            accelerator: None,
            enabled,
        }
    }

    #[test]
    fn the_menu_shows_what_the_window_in_front_said() {
        let mut synced = Synced::default();
        let main = vec![item("split-right", true)];
        let note = vec![item("split-right", false)];
        // The main window is in front until another window says otherwise.
        assert_eq!(synced.store("main", main.clone()), Some(main.clone()));
        // A note window in the background changes nothing in the menu bar.
        assert_eq!(synced.store("note-1", note.clone()), None);
        assert_eq!(synced.focus("note-1"), Some(note.clone()));
        assert_eq!(synced.store("main", main.clone()), None);
        let later = vec![item("split-right", false), item("save", true)];
        assert_eq!(synced.store("note-1", later.clone()), Some(later));
        assert_eq!(synced.focus("main"), Some(main.clone()));
        // A window that hasn't said anything yet leaves the menu as it is.
        assert_eq!(synced.focus("note-2"), None);
        assert_eq!(synced.front(), "note-2");
    }

    #[test]
    fn a_closed_note_window_gives_the_menu_back_to_the_main_window() {
        let mut synced = Synced::default();
        let main = vec![item("save", true)];
        synced.store("main", main.clone());
        synced.store("note-1", vec![item("save", false)]);
        synced.store("note-2", vec![item("save", false)]);
        synced.focus("note-1");
        // A window in the background going changes nothing.
        assert_eq!(synced.forget("note-2"), None);
        assert_eq!(synced.front(), "note-1");
        assert_eq!(synced.forget("note-1"), Some(main));
        assert_eq!(synced.front(), "main");
        assert_eq!(synced.focus("note-1"), None, "its word went with it");
    }

    /// What was put in the menu bar: (item, shortcut, enabled), in order.
    type Shown = std::sync::Arc<Mutex<Vec<(&'static str, Option<String>, bool)>>>;

    /// A menu item as the tests see it. `show` checks THE RULE itself: both locks of its
    /// [`Menus`] are free whenever an item is changed.
    #[derive(Clone)]
    struct FakeItem {
        id: &'static str,
        menus: std::sync::Weak<Menus<FakeItem>>,
        shown: Shown,
        /// How a setter reaches the menu bar: Tauri's run on the main thread and block the
        /// caller until they have (`run_on_main_thread_blocking`).
        dispatch: Option<Dispatch>,
    }

    type Task = Box<dyn FnOnce() + Send>;
    #[derive(Clone)]
    struct Dispatch {
        main: std::thread::ThreadId,
        to_main: std::sync::mpsc::Sender<Task>,
    }

    impl CommandItem for FakeItem {
        fn show(&self, accelerator: Option<&str>, enabled: bool) {
            let menus = self.menus.upgrade().unwrap();
            assert!(
                menus.items.try_lock().is_ok() && menus.synced.try_lock().is_ok(),
                "{} is changed while a menu lock is held",
                self.id
            );
            let (shown, id) = (self.shown.clone(), self.id);
            let accelerator = accelerator.map(str::to_owned);
            let set = move || shown.lock().unwrap().push((id, accelerator, enabled));
            match &self.dispatch {
                Some(dispatch) if std::thread::current().id() != dispatch.main => {
                    let (done, wait) = std::sync::mpsc::sync_channel(1);
                    dispatch
                        .to_main
                        .send(Box::new(move || {
                            set();
                            let _ = done.send(());
                        }))
                        .unwrap();
                    wait.recv().unwrap();
                }
                _ => set(),
            }
        }
    }

    fn fake_menus(
        ids: &[&'static str],
        dispatch: Option<Dispatch>,
    ) -> (std::sync::Arc<Menus<FakeItem>>, Shown) {
        let shown = Shown::default();
        let menus = std::sync::Arc::new_cyclic(|menus| {
            let state = Menus::<FakeItem>::default();
            *state.items.lock().unwrap() = ids
                .iter()
                .map(|id| {
                    let item = FakeItem {
                        id,
                        menus: menus.clone(),
                        shown: shown.clone(),
                        dispatch: dispatch.clone(),
                    };
                    ((*id).to_owned(), item)
                })
                .collect();
            state
        });
        (menus, shown)
    }

    fn keyed(id: &str, accelerator: &str, enabled: bool) -> MenuItemSync {
        MenuItemSync {
            id: id.into(),
            accelerator: Some(accelerator.into()),
            enabled,
        }
    }

    #[test]
    fn the_menu_is_changed_with_no_lock_held() {
        let (menus, shown) = fake_menus(&["save", "split-right"], None);
        // What the plan holds is data: the items to change, with the shortcut the menu may show.
        let said = vec![
            keyed("save", "Cmd+KeyS", true),
            keyed("split-right", "KeyL", false),
            keyed("not-a-menu-item", "Cmd+KeyX", true),
        ];
        let plan = menus.plan(|synced| synced.store("main", said));
        let planned: Vec<_> = plan
            .iter()
            .map(|c| (c.item.id, c.accelerator.as_deref(), c.enabled))
            .collect();
        assert_eq!(
            planned,
            [
                ("save", Some("Cmd+KeyS"), true),
                ("split-right", None, false)
            ]
        );
        // Planning changed nothing and left both locks free; `FakeItem::show` checks that they
        // still are when each item is changed.
        assert!(shown.lock().unwrap().is_empty());
        assert!(menus.items.try_lock().is_ok() && menus.synced.try_lock().is_ok());
        carry_out(plan);
        assert_eq!(
            *shown.lock().unwrap(),
            [
                ("save", Some("Cmd+KeyS".to_owned()), true),
                ("split-right", None, false)
            ]
        );
        // A window in the background, and a window that said nothing yet, change no item.
        assert!(
            menus
                .plan(|synced| synced.store("note-1", vec![item("save", false)]))
                .is_empty()
        );
        assert!(menus.plan(|synced| synced.focus("note-2")).is_empty());
        for change in [
            |synced: &mut Synced| synced.focus("note-1"),
            |synced: &mut Synced| synced.forget("note-1"),
        ] {
            carry_out(menus.plan(change));
        }
        // The note window's one item, then the main window's two again.
        assert_eq!(shown.lock().unwrap().len(), 5);
    }

    /// The freeze this guards against: a command's thread changes the menu, which waits for the
    /// main thread, while the main thread handles a window coming to the front, which takes the
    /// menu's locks. Played here with real threads and setters that behave like Tauri's: had the
    /// worker kept a lock while it waited, the "main thread" below would never get past its own
    /// `plan`, and the worker never past its setter.
    #[test]
    fn a_window_coming_to_the_front_never_waits_for_a_menu_sync() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (finished, outcome) = mpsc::channel();
        // The "main thread": it runs what is sent to it, as the event loop does.
        std::thread::spawn(move || {
            let (to_main, tasks) = mpsc::channel::<Task>();
            let dispatch = Dispatch {
                main: std::thread::current().id(),
                to_main,
            };
            let (menus, shown) = fake_menus(&["save", "split-right"], Some(dispatch));
            carry_out(menus.plan(|synced| synced.store("note-1", vec![item("save", false)])));
            // The worst a command's thread could do: change the items itself, each change
            // waiting for the main thread.
            let worker = {
                let menus = menus.clone();
                std::thread::spawn(move || {
                    let said = vec![item("save", true), item("split-right", true)];
                    carry_out(menus.plan(|synced| synced.store("main", said)));
                })
            };
            // The first setter has arrived: the worker is waiting for this thread. Before it is
            // answered, a note window comes to the front.
            let first = tasks.recv().unwrap();
            carry_out(menus.plan(|synced| synced.focus("note-1")));
            first();
            while !worker.is_finished() {
                if let Ok(task) = tasks.recv_timeout(Duration::from_millis(10)) {
                    task();
                }
            }
            worker.join().unwrap();
            let shown = shown.lock().unwrap().clone();
            let _ = finished.send(shown);
        });
        let shown = outcome
            .recv_timeout(Duration::from_secs(20))
            .expect("the menu sync and the window event wait for each other");
        // The note window's word, then the main window's two items.
        assert_eq!(shown.len(), 3, "{shown:?}");
        assert_eq!(shown[0], ("save", None, false));
    }

    #[test]
    fn a_note_can_be_moved_to_its_own_window_from_the_file_menu() {
        let file = LAYOUT.iter().find(|(t, _)| *t == "File").unwrap().1;
        assert!(file.contains(&Command("open-in-new-window", "Open in New Window")));
    }

    #[test]
    fn custom_css_can_be_turned_off_from_the_view_menu() {
        let view = LAYOUT.iter().find(|(t, _)| *t == "View").unwrap().1;
        assert!(view.contains(&Command("turn-off-custom-css", "Turn Off Custom CSS")));
        assert_eq!(
            action("turn-off-custom-css"),
            Action::RunCommand("turn-off-custom-css")
        );
    }

    #[test]
    fn chosen_items_map_to_their_action() {
        assert_eq!(action("new-note"), Action::RunCommand("new-note"));
        assert_eq!(action("feedback"), Action::RunCommand("feedback"));
        assert_eq!(action(CLOSE_WINDOW), Action::CloseWindow);
        assert_eq!(action(QUIT), Action::Quit);
        assert_eq!(action(OPEN_GITHUB), Action::OpenUrl(GITHUB_URL));
        assert_eq!(action("not-a-menu-item"), Action::Ignore);
        assert!(!command_ids().contains(&CLOSE_WINDOW));
    }

    #[test]
    fn only_command_shortcuts_reach_the_menu() {
        assert_eq!(
            usable_accelerator(Some("Cmd+Shift+KeyN")),
            Some("Cmd+Shift+KeyN")
        );
        assert_eq!(
            usable_accelerator(Some("Alt+Cmd+KeyL")),
            Some("Alt+Cmd+KeyL")
        );
        assert_eq!(usable_accelerator(Some("Shift+KeyN")), None);
        assert_eq!(usable_accelerator(Some("KeyN")), None);
        assert_eq!(usable_accelerator(Some("Cmd+")), None);
        assert_eq!(usable_accelerator(None), None);
    }

    /// The UI sends `KeyboardEvent.code` names; these are the codes its default shortcuts use.
    #[test]
    fn the_shortcuts_the_ui_sends_parse() {
        for accelerator in [
            "Cmd+KeyP",
            "Cmd+Shift+KeyF",
            "Cmd+Comma",
            "Cmd+Semicolon",
            "Cmd+Backslash",
            "Cmd+Shift+Backslash",
            "Alt+Cmd+KeyL",
            "Cmd+Digit1",
            "Cmd+Digit0",
            "Cmd+Equal",
            "Cmd+Minus",
            "Cmd+BracketLeft",
            "Cmd+Enter",
            "Cmd+Backspace",
            "Cmd+Shift+KeyW",
            "Cmd+KeyQ",
            "Shift+Cmd+Space",
        ] {
            assert!(
                muda::accelerator::Accelerator::from_str(accelerator).is_ok(),
                "{accelerator}"
            );
        }
    }
}
