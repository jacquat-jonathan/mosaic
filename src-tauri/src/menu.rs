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
//!
//! The texts are the UI's too (`set_menu_texts`, in the interface language): the menu changes them at
//! once and keeps the last set in the app data folder, so the next launch builds the menu in that
//! language from the start. An item the stored set doesn't name (an older version wrote it) shows
//! its English text, from [`english_texts`].

use serde::Deserialize;
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime};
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

impl Native {
    /// Its id among the menu texts.
    fn id(self) -> &'static str {
        match self {
            Native::About => "native-about",
            Native::Services => "native-services",
            Native::Hide => "native-hide",
            Native::HideOthers => "native-hide-others",
            Native::ShowAll => "native-show-all",
            Native::Undo => "native-undo",
            Native::Redo => "native-redo",
            Native::Cut => "native-cut",
            Native::Copy => "native-copy",
            Native::Paste => "native-paste",
            Native::SelectAll => "native-select-all",
            Native::Fullscreen => "native-fullscreen",
            Native::Minimize => "native-minimize",
            Native::Zoom => "native-zoom",
            Native::BringAllToFront => "native-bring-all-to-front",
        }
    }

    /// Its English text: muda's own (without its Windows `&` mnemonics) where Mosaic used to
    /// leave the text to muda, so the English menu reads as before. `{name}` is the app's name.
    fn english(self) -> &'static str {
        match self {
            Native::About => "About {name}",
            Native::Services => "Services",
            Native::Hide => "Hide {name}",
            Native::HideOthers => "Hide Others",
            Native::ShowAll => "Show All",
            Native::Undo => "Undo",
            Native::Redo => "Redo",
            Native::Cut => "Cut",
            Native::Copy => "Copy",
            Native::Paste => "Paste",
            Native::SelectAll => "Select All",
            Native::Fullscreen => "Enter Full Screen",
            Native::Minimize => "Minimize",
            Native::Zoom => "Zoom",
            Native::BringAllToFront => "Bring All to Front",
        }
    }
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

/// A menu's id among the menu texts; none for the app menu, which macOS names after the app.
fn title_id(title: &str) -> Option<&'static str> {
    match title {
        "File" => Some("menu-file"),
        "Edit" => Some("menu-edit"),
        "View" => Some("menu-view"),
        "Window" => Some("menu-window"),
        "Help" => Some("menu-help"),
        _ => None,
    }
}

/// Every text of the menu bar, by id, in English and in menu order: the menus' titles, then each
/// item's. Exported to the UI as `MENU_TEXTS`; the UI sends them back translated
/// (`set_menu_texts`). `{name}` stands for the app's name.
pub(crate) fn english_texts() -> Vec<(&'static str, &'static str)> {
    let mut texts = Vec::new();
    for (title, entries) in LAYOUT {
        if let Some(id) = title_id(title) {
            texts.push((id, *title));
        }
        for entry in *entries {
            match entry {
                Command(id, text) | App(id, text, _) => texts.push((*id, *text)),
                Entry::Native(native) => texts.push((native.id(), native.english())),
                Separator => {}
            }
        }
    }
    texts
}

/// The file in the app data folder that keeps the last texts the UI sent, for the next launch.
const TEXTS_FILE: &str = "menu-texts.json";
/// Longer than any menu item should be; a longer text is refused (and English shows).
const MAX_TEXT_CHARS: usize = 120;

fn usable(text: &str) -> bool {
    !text.is_empty()
        && text.chars().count() <= MAX_TEXT_CHARS
        && !text.chars().any(char::is_control)
}

/// What is kept of the texts the UI sent: those of known ids that a menu can show, trimmed.
fn kept(texts: HashMap<String, String>) -> BTreeMap<String, String> {
    let known = english_texts();
    texts
        .into_iter()
        .filter(|(id, _)| known.iter().any(|(known, _)| known == id))
        .map(|(id, text)| (id, text.trim().to_owned()))
        .filter(|(_, text)| usable(text))
        .collect()
}

/// The text each item shows, in menu order: the one given for its id, else its English text (an
/// id the stored set lacks, or a text that isn't usable). `{name}` becomes `app_name`.
fn resolved(given: &BTreeMap<String, String>, app_name: &str) -> Vec<(&'static str, String)> {
    english_texts()
        .into_iter()
        .map(|(id, english)| {
            let text = given
                .get(id)
                .map(|text| text.trim())
                .filter(|text| usable(text))
                .unwrap_or(english);
            (id, text.replace("{name}", app_name))
        })
        .collect()
}

/// The texts kept in `dir`; none when there are none yet or the file can't be read (English
/// shows). Read when the menu bar is built, on macOS.
#[cfg(any(target_os = "macos", test))]
fn stored_texts(dir: &Path) -> BTreeMap<String, String> {
    std::fs::read(dir.join(TEXTS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, String>>(&bytes).ok())
        .map(kept)
        .unwrap_or_default()
}

/// Keeps `texts` in `dir`, replacing the file whole (a crash never leaves half of one).
fn store_texts(dir: &Path, texts: &BTreeMap<String, String>) -> std::io::Result<()> {
    use std::io::Write;
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(&serde_json::to_vec_pretty(texts).map_err(std::io::Error::other)?)?;
    file.persist(dir.join(TEXTS_FILE)).map_err(|e| e.error)?;
    Ok(())
}

/// The menu bar's texts in the interface language, by id (the ids of `MENU_TEXTS`): the menu shows
/// them at once and the next launch starts with them. Ids it doesn't know, and texts a menu can't
/// show, are left out; those items keep their English text.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn set_menu_texts<R: Runtime>(
    app: AppHandle<R>,
    texts: HashMap<String, String>,
) -> crate::CmdResult<()> {
    let texts = kept(texts);
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| mosaic_core::Error::Invalid(format!("app data folder unavailable: {e}")))?;
    store_texts(&dir, &texts)
        .map_err(|e| mosaic_core::Error::Invalid(format!("couldn't keep the menu's texts: {e}")))?;
    relabel(&app, resolved(&texts, &app.package_info().name));
    Ok(())
}

/// Shows `texts` in the menu bar, on the main thread (see THE RULE on [`Menus`]: no item is
/// changed with a lock held). Off macOS there is no menu bar.
fn relabel<R: Runtime>(app: &AppHandle<R>, texts: Vec<(&'static str, String)>) {
    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(state) = handle.try_state::<TextItems>() else {
                return;
            };
            let items = state.0.lock().expect("menu lock poisoned").clone();
            for (id, text) in texts {
                if let Some(item) = items.get(id) {
                    item.set_text(&text);
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, texts);
}

/// Every item of the menu bar that has a text, by id, for [`relabel`].
#[cfg(target_os = "macos")]
#[derive(Default)]
struct TextItems(Mutex<HashMap<&'static str, TextItem>>);

#[cfg(target_os = "macos")]
#[derive(Clone)]
enum TextItem {
    Menu(tauri::menu::Submenu<tauri::Wry>),
    Item(tauri::menu::MenuItem<tauri::Wry>),
    Native(tauri::menu::PredefinedMenuItem<tauri::Wry>),
}

#[cfg(target_os = "macos")]
impl TextItem {
    fn set_text(&self, text: &str) {
        let _ = match self {
            TextItem::Menu(menu) => menu.set_text(text),
            TextItem::Item(item) => item.set_text(text),
            TextItem::Native(item) => item.set_text(text),
        };
    }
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

    // The texts the UI sent last time, English for the rest.
    let stored = app
        .path()
        .app_data_dir()
        .map(|dir| stored_texts(&dir))
        .unwrap_or_default();
    let texts: HashMap<&str, String> = resolved(&stored, &app.package_info().name)
        .into_iter()
        .collect();
    let text =
        |id: &str, english: &str| texts.get(id).cloned().unwrap_or_else(|| english.to_owned());
    let menu = Menu::new(app)?;
    let mut commands = HashMap::new();
    let mut labelled = HashMap::new();
    let mut submenus = Vec::new();
    for (title, entries) in LAYOUT {
        let submenu = match title_id(title) {
            Some(id) => {
                let submenu = Submenu::new(app, text(id, *title), true)?;
                labelled.insert(id, TextItem::Menu(submenu.clone()));
                submenu
            }
            None => Submenu::new(app, *title, true)?,
        };
        for entry in *entries {
            match entry {
                Command(id, label) => {
                    // No shortcut until the UI says which one applies.
                    let item = MenuItem::with_id(app, *id, text(id, label), true, None::<&str>)?;
                    submenu.append(&item)?;
                    labelled.insert(*id, TextItem::Item(item.clone()));
                    commands.insert((*id).to_owned(), item);
                }
                App(id, label, accelerator) => {
                    let item = MenuItem::with_id(app, *id, text(id, label), true, *accelerator)?;
                    submenu.append(&item)?;
                    labelled.insert(*id, TextItem::Item(item));
                }
                Entry::Native(native) => {
                    let item = native_item(app, *native, &text(native.id(), native.english()))?;
                    submenu.append(&item)?;
                    labelled.insert(native.id(), TextItem::Native(item));
                }
                Separator => submenu.append(&tauri::menu::PredefinedMenuItem::separator(app)?)?,
            }
        }
        menu.append(&submenu)?;
        submenus.push((*title, submenu));
    }
    app.manage(TextItems(Mutex::new(labelled)));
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
    text: &str,
) -> tauri::Result<tauri::menu::PredefinedMenuItem<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, PredefinedMenuItem as P};

    let name = app.package_info().name.clone();
    let text = Some(text);
    Ok(match native {
        Native::About => P::about(
            app,
            text,
            Some(AboutMetadata {
                name: Some(name),
                version: Some(app.package_info().version.to_string()),
                copyright: app.config().bundle.copyright.clone(),
                ..Default::default()
            }),
        )?,
        Native::Services => P::services(app, text)?,
        Native::Hide => P::hide(app, text)?,
        Native::HideOthers => P::hide_others(app, text)?,
        Native::ShowAll => P::show_all(app, text)?,
        Native::Undo => P::undo(app, text)?,
        Native::Redo => P::redo(app, text)?,
        Native::Cut => P::cut(app, text)?,
        Native::Copy => P::copy(app, text)?,
        Native::Paste => P::paste(app, text)?,
        Native::SelectAll => P::select_all(app, text)?,
        Native::Fullscreen => P::fullscreen(app, text)?,
        Native::Minimize => P::minimize(app, text)?,
        Native::Zoom => P::maximize(app, text)?,
        Native::BringAllToFront => P::bring_all_to_front(app, text)?,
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

    fn texts(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(id, text)| ((*id).to_owned(), (*text).to_owned()))
            .collect()
    }

    #[test]
    fn every_menu_and_item_has_one_english_text() {
        let english = english_texts();
        let ids: HashSet<_> = english.iter().map(|(id, _)| *id).collect();
        assert_eq!(ids.len(), english.len(), "an id is there twice");
        for (title, entries) in LAYOUT {
            match title_id(title) {
                Some(id) => assert!(english.contains(&(id, *title)), "{title}"),
                // Only the app menu goes without: macOS names it after the app.
                None => assert_eq!(*title, "Mosaic"),
            }
            for entry in *entries {
                match entry {
                    Command(id, text) | App(id, text, _) => {
                        assert!(english.contains(&(*id, *text)), "{id}")
                    }
                    Entry::Native(native) => {
                        assert!(english.contains(&(native.id(), native.english())))
                    }
                    Separator => {}
                }
            }
        }
        // What Mosaic named itself before the texts came from the UI.
        let shown: HashMap<_, _> = resolved(&BTreeMap::new(), "Mosaic").into_iter().collect();
        assert_eq!(shown["native-about"], "About Mosaic");
        assert_eq!(shown["native-hide"], "Hide Mosaic");
        assert_eq!(shown["native-fullscreen"], "Enter Full Screen");
        assert_eq!(shown["native-zoom"], "Zoom");
        assert_eq!(shown["menu-file"], "File");
        assert_eq!(shown["quit"], "Quit Mosaic");
    }

    #[test]
    fn an_item_the_stored_texts_lack_shows_its_english_text() {
        // Written by an older version: an id that is gone, a known one, one that is empty.
        let stored = kept(texts(&[
            ("gone-command", "Weg"),
            ("new-note", "Neue Notiz"),
            ("menu-file", "Ablage"),
            ("save", "   "),
        ]));
        let shown: HashMap<_, _> = resolved(&stored, "Mosaic").into_iter().collect();
        assert_eq!(shown["new-note"], "Neue Notiz");
        assert_eq!(shown["menu-file"], "Ablage");
        assert_eq!(shown["save"], "Save");
        assert_eq!(shown["new-folder"], "New Folder");
        assert!(!shown.contains_key("gone-command"));
        assert_eq!(shown.len(), english_texts().len());
    }

    #[test]
    fn only_texts_a_menu_can_show_are_kept() {
        let long = "x".repeat(MAX_TEXT_CHARS + 1);
        let kept = kept(texts(&[
            ("new-note", "  Nouvelle note  "),
            ("save", "Enregistrer\nmaintenant"),
            ("close-tab", &long),
            ("unknown", "Inconnu"),
            ("native-about", "À propos de {name}"),
        ]));
        assert_eq!(
            kept.into_iter().collect::<Vec<_>>(),
            [
                ("native-about".to_owned(), "À propos de {name}".to_owned()),
                ("new-note".to_owned(), "Nouvelle note".to_owned()),
            ]
        );
        let shown: HashMap<_, _> = resolved(
            &BTreeMap::from([("native-about".to_owned(), "À propos de {name}".to_owned())]),
            "Mosaic",
        )
        .into_iter()
        .collect();
        assert_eq!(shown["native-about"], "À propos de Mosaic");
    }

    #[test]
    fn the_texts_are_kept_for_the_next_launch() {
        let dir = tempfile::tempdir().unwrap();
        // Nothing stored yet, or a file that can't be read: English.
        assert!(stored_texts(dir.path()).is_empty());
        std::fs::write(dir.path().join(TEXTS_FILE), "{not json").unwrap();
        assert!(stored_texts(dir.path()).is_empty());
        let folder = dir.path().join("not-there-yet");
        let first = kept(texts(&[
            ("new-note", "Nouvelle note"),
            ("menu-edit", "Édition"),
        ]));
        store_texts(&folder, &first).unwrap();
        assert_eq!(stored_texts(&folder), first);
        // Replaced whole by the next set.
        let next = kept(texts(&[("menu-edit", "Bearbeiten")]));
        store_texts(&folder, &next).unwrap();
        assert_eq!(stored_texts(&folder), next);
        // Only the file itself is left in the folder (no temporary file).
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 1);
    }
}
