//! Quitting and closing a window give the UI a turn to save open notes first.
//!
//! ⌘Q (our own menu item, not AppKit's `terminate:`), the main window's red button and File ›
//! Close Window all end the app. Each is held back while every window that holds notes (the main
//! window, and each note in a window of its own: `note_windows.rs`) saves what it can and, for
//! notes it couldn't save, asks whether to discard them. A window answers with `hold_quit` as soon
//! as it hears the request and `finish_quit` once it is done; a window that doesn't answer within
//! [`ANSWER_WITHIN`] (still loading, or hung) doesn't keep the app open. One window that says no
//! keeps the app open.
//!
//! Closing one note window asks only that window, through a [`Gate`] of its own.

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State, WebviewWindow};

/// Asks a window to save its notes. The payload says what is ending: [`SCOPE_APP`] or
/// [`SCOPE_WINDOW`] (the question about notes that can't be saved is worded for it).
pub(crate) const QUIT_REQUESTED_EVENT: &str = "quit-requested";
/// The app is quitting (⌘Q, or the main window is closing).
pub(crate) const SCOPE_APP: &str = "quit";
/// Only the window that is asked is closing.
pub(crate) const SCOPE_WINDOW: &str = "window";
pub(crate) const ANSWER_WITHIN: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    /// ⌘Q: exit the app.
    Quit,
    /// The main window's close button or Close Window: close it (which ends the app).
    Close,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    /// Let it happen now.
    Proceed,
    /// Ask the window, then wait for its answer or for `expire(ticket)`.
    Ask(u64),
    /// A request is already being answered.
    Wait,
}

/// The request being answered, the windows it still waits for, and the request they agreed to
/// (let through once).
#[derive(Default, Debug)]
pub(crate) struct Gate {
    pending: Option<Kind>,
    /// The windows still to answer; true once a window said it is saving (no deadline for it).
    waiting: BTreeMap<String, bool>,
    ticket: u64,
    allowed: Option<Kind>,
}

impl Gate {
    /// Asks `windows` about `kind`. With no window to ask, it may happen now.
    pub(crate) fn request(&mut self, kind: Kind, windows: &[String]) -> Decision {
        if self.allowed == Some(kind) {
            self.allowed = None;
            return Decision::Proceed;
        }
        if let Some(pending) = self.pending {
            // ⌘Q while closing the window asks for more: quitting.
            if kind == Kind::Quit && pending == Kind::Close {
                self.pending = Some(Kind::Quit);
            }
            return Decision::Wait;
        }
        if windows.is_empty() {
            return Decision::Proceed;
        }
        self.pending = Some(kind);
        self.waiting = windows.iter().map(|w| (w.clone(), false)).collect();
        self.ticket += 1;
        Decision::Ask(self.ticket)
    }

    /// Whether a request is being answered.
    pub(crate) fn asking(&self) -> bool {
        self.pending.is_some()
    }

    /// `window` heard the request and is saving (or asking); no deadline for it from now on.
    pub(crate) fn hold(&mut self, window: &str) {
        if let Some(held) = self.waiting.get_mut(window) {
            *held = true;
        }
    }

    /// `window`'s answer: the request to carry out, once every window asked has agreed. One
    /// window that says no ends the request: the others' answers no longer count.
    pub(crate) fn finish(&mut self, window: &str, proceed: bool) -> Option<Kind> {
        if !self.waiting.contains_key(window) {
            return None;
        }
        if !proceed {
            self.pending = None;
            self.waiting.clear();
            return None;
        }
        self.waiting.remove(window);
        self.settle()
    }

    /// `window` is gone (closed while it was being asked): there is no answer to wait for.
    pub(crate) fn gone(&mut self, window: &str) -> Option<Kind> {
        self.waiting.remove(window)?;
        self.settle()
    }

    /// The deadline for request `ticket` passed: windows that never answered are no longer
    /// waited for. Windows that are saving (or asking) still are.
    pub(crate) fn expire(&mut self, ticket: u64) -> Option<Kind> {
        if self.ticket != ticket {
            return None;
        }
        self.waiting.retain(|_, held| *held);
        self.settle()
    }

    fn settle(&mut self) -> Option<Kind> {
        if !self.waiting.is_empty() {
            return None;
        }
        let kind = self.pending.take()?;
        self.allowed = Some(kind);
        Some(kind)
    }
}

#[derive(Default)]
pub(crate) struct QuitState(Mutex<Gate>);

impl QuitState {
    fn gate(&self) -> std::sync::MutexGuard<'_, Gate> {
        self.0.lock().expect("quit lock poisoned")
    }
}

/// The windows that hold notes: the main window and every note window.
fn windows_with_notes<R: Runtime>(app: &AppHandle<R>) -> Vec<String> {
    let mut labels: Vec<String> = app
        .webview_windows()
        .into_keys()
        .filter(|label| label == "main" || crate::note_windows::is_label(label))
        .collect();
    labels.sort();
    labels
}

/// Whether `kind` may happen now; otherwise every window that holds notes is asked first, and the
/// request is carried out later by [`finish_quit`] or the deadline.
pub(crate) fn allow<R: Runtime>(app: &AppHandle<R>, kind: Kind) -> bool {
    allow_within(app, kind, ANSWER_WITHIN)
}

/// Asks `window` to save its notes. False: it can't be asked, so it has no answer to wait for.
fn ask<R: Runtime>(app: &AppHandle<R>, window: &str) -> bool {
    // Tauri's test runtime delivers to every window; a test names the ones that can't be reached.
    #[cfg(test)]
    if app
        .try_state::<tests::Unreachable>()
        .is_some_and(|windows| windows.0.contains(&window))
    {
        return false;
    }
    app.emit_to(window, QUIT_REQUESTED_EVENT, SCOPE_APP).is_ok()
}

/// [`allow`], with how long a window that says nothing is waited for.
fn allow_within<R: Runtime>(app: &AppHandle<R>, kind: Kind, within: Duration) -> bool {
    if app.get_webview_window("main").is_none() {
        return true;
    }
    let windows = windows_with_notes(app);
    let state = app.state::<QuitState>();
    let decision = state.gate().request(kind, &windows);
    match decision {
        Decision::Proceed => true,
        Decision::Wait => false,
        Decision::Ask(ticket) => {
            for window in &windows {
                if !ask(app, window) {
                    let ready = state.gate().gone(window);
                    if let Some(kind) = ready {
                        carry_out(app, kind);
                        return false;
                    }
                }
            }
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(within);
                let expired = app.state::<QuitState>().gate().expire(ticket);
                if let Some(kind) = expired {
                    carry_out(&app, kind);
                }
            });
            false
        }
    }
}

/// A window that may have been asked was destroyed: a quit waiting only for it goes ahead.
pub(crate) fn window_gone<R: Runtime>(app: &AppHandle<R>, label: &str) {
    let ready = app.state::<QuitState>().gate().gone(label);
    if let Some(kind) = ready {
        carry_out(app, kind);
    }
}

fn carry_out<R: Runtime>(app: &AppHandle<R>, kind: Kind) {
    // Tauri's test runtime can't exit or close: a test's app keeps what would have happened.
    #[cfg(test)]
    if let Some(done) = app.try_state::<tests::CarriedOut>() {
        done.0.lock().unwrap().push(kind);
        return;
    }
    match kind {
        Kind::Quit => app.exit(0),
        Kind::Close => match app.get_webview_window("main") {
            // close(), not destroy(): CloseRequested comes back, is let through and saves the
            // window's place.
            Some(window) => {
                let _ = window.close();
            }
            None => app.exit(0),
        },
    }
}

/// The calling window heard a quit or close request and is saving its notes.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn hold_quit<R: Runtime>(window: WebviewWindow<R>, state: State<'_, QuitState>) {
    state.gate().hold(window.label());
    crate::note_windows::hold_close(window.app_handle(), window.label());
}

/// The calling window's answer to a quit or close request: go ahead, or stay open.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn finish_quit<R: Runtime>(
    window: WebviewWindow<R>,
    state: State<'_, QuitState>,
    proceed: bool,
) {
    let app = window.app_handle();
    // The window's own close (its red button) was being answered too: it closes, or stays.
    crate::note_windows::finish_close(app, window.label(), proceed);
    let kind = state.gate().finish(window.label(), proceed);
    if let Some(kind) = kind {
        carry_out(app, kind);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::note_windows::{self, NoteWindows};
    use std::sync::Arc;
    use tauri::Listener;
    use tauri::test::{MockRuntime, mock_builder, mock_context, noop_assets};

    /// The requests the host carried out, in order (the test runtime can't exit or close).
    #[derive(Default)]
    pub(super) struct CarriedOut(pub(super) Mutex<Vec<Kind>>);

    /// Windows that can't be asked: sending them the request fails.
    pub(super) struct Unreachable(pub(super) Vec<&'static str>);

    /// The app as far as quitting goes, on Tauri's test runtime: the main window, quick
    /// capture and the note windows `notes` names.
    struct Host {
        app: tauri::App<MockRuntime>,
        asked: Arc<Mutex<Vec<String>>>,
    }

    impl Host {
        fn new(notes: &[&str], unreachable: Vec<&'static str>) -> Self {
            let app = mock_builder()
                .manage(QuitState::default())
                .manage(NoteWindows::default())
                .manage(crate::AppState::default())
                .manage(CarriedOut::default())
                .manage(Unreachable(unreachable))
                .build(mock_context(noop_assets()))
                .unwrap();
            for label in ["main", "capture"].iter().chain(notes) {
                tauri::WebviewWindowBuilder::new(&app, *label, Default::default())
                    .build()
                    .unwrap();
            }
            let asked = Arc::new(Mutex::new(Vec::new()));
            let heard = asked.clone();
            app.listen_any(QUIT_REQUESTED_EVENT, move |event| {
                heard.lock().unwrap().push(event.payload().to_owned());
            });
            Self { app, asked }
        }

        fn handle(&self) -> &AppHandle<MockRuntime> {
            self.app.handle()
        }

        /// How many windows were asked since the last call, and that each was asked about
        /// the app ending.
        fn asked(&self) -> usize {
            let asked = std::mem::take(&mut *self.asked.lock().unwrap());
            assert!(asked.iter().all(|scope| scope == "\"quit\""), "{asked:?}");
            asked.len()
        }

        fn hold(&self, label: &str) {
            hold_quit(
                self.app.get_webview_window(label).unwrap(),
                self.app.state(),
            );
        }

        fn finish(&self, label: &str, proceed: bool) {
            finish_quit(
                self.app.get_webview_window(label).unwrap(),
                self.app.state(),
                proceed,
            );
        }

        fn carried_out(&self) -> Vec<Kind> {
            self.app.state::<CarriedOut>().0.lock().unwrap().clone()
        }
    }

    #[test]
    fn the_app_asks_every_window_that_holds_notes_and_ends_when_all_agreed() {
        let host = Host::new(&["note-1", "note-2"], vec![]);
        assert!(!allow(host.handle(), Kind::Quit));
        // The main window and both note windows; quick capture holds no note.
        assert_eq!(host.asked(), 3);
        // ⌘Q again while they save asks nobody twice.
        assert!(!allow(host.handle(), Kind::Quit));
        assert_eq!(host.asked(), 0);
        for label in ["main", "note-1", "note-2"] {
            host.hold(label);
        }
        host.finish("note-2", true);
        host.finish("main", true);
        assert!(host.carried_out().is_empty(), "note-1 is still saving");
        host.finish("note-1", true);
        assert_eq!(host.carried_out(), [Kind::Quit]);
        // The quit they agreed to goes through, once.
        assert!(allow(host.handle(), Kind::Quit));
        assert!(!allow(host.handle(), Kind::Quit));
    }

    #[test]
    fn one_window_that_keeps_its_changes_keeps_the_app_open() {
        let host = Host::new(&["note-1"], vec![]);
        assert!(!allow(host.handle(), Kind::Close));
        assert_eq!(host.asked(), 2);
        host.hold("note-1");
        host.finish("note-1", false);
        host.finish("main", true);
        assert!(host.carried_out().is_empty());
        // Nothing was agreed: the next request asks again.
        assert!(!allow(host.handle(), Kind::Close));
        assert_eq!(host.asked(), 2);
    }

    #[test]
    fn a_window_that_cannot_be_asked_is_not_waited_for() {
        let host = Host::new(&["note-1", "note-2"], vec!["note-1"]);
        assert!(!allow(host.handle(), Kind::Close));
        assert_eq!(host.asked(), 2, "note-1 couldn't be asked");
        host.finish("note-2", true);
        assert!(host.carried_out().is_empty());
        host.finish("main", true);
        assert_eq!(host.carried_out(), [Kind::Close]);
    }

    #[test]
    fn when_the_last_window_cannot_be_asked_the_request_goes_ahead_at_once() {
        // Sorted, the note window is asked after the main window: by then the main window
        // (also unreachable) is gone from the list, and nothing is left to wait for.
        let host = Host::new(&["note-1"], vec!["main", "note-1"]);
        assert!(
            !allow(host.handle(), Kind::Quit),
            "carried out, not let through twice"
        );
        assert_eq!(host.asked(), 0);
        assert_eq!(host.carried_out(), [Kind::Quit]);
    }

    #[test]
    fn a_window_destroyed_while_it_was_asked_is_not_waited_for() {
        let host = Host::new(&["note-1", "note-2"], vec![]);
        assert!(!allow(host.handle(), Kind::Quit));
        host.finish("main", true);
        host.finish("note-2", true);
        assert!(host.carried_out().is_empty());
        // The person closes note-1 with its red button meanwhile, and it goes: what the
        // runtime reports reaches the quit that was waiting for it.
        note_windows::window_destroyed(host.handle(), "note-1");
        assert_eq!(host.carried_out(), [Kind::Quit]);
        // A window nobody was waiting for changes nothing.
        note_windows::window_destroyed(host.handle(), "note-2");
        assert_eq!(host.carried_out(), [Kind::Quit]);
    }

    #[test]
    fn the_deadline_drops_the_silent_windows_and_waits_for_the_one_that_is_saving() {
        let host = Host::new(&["note-1"], vec![]);
        let within = Duration::from_millis(40);
        assert!(!allow_within(host.handle(), Kind::Quit, within));
        // The main window is saving; the note window says nothing (still loading, or hung).
        host.hold("main");
        // Wait until the deadline has passed, not for a fixed time: on a busy machine the
        // thread that keeps it can run long after `within`.
        let started = std::time::Instant::now();
        while host
            .app
            .state::<QuitState>()
            .gate()
            .waiting
            .contains_key("note-1")
        {
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "the deadline never passed"
            );
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(
            host.carried_out().is_empty(),
            "a window that is saving is waited for"
        );
        host.finish("main", true);
        assert_eq!(host.carried_out(), [Kind::Quit]);
    }

    #[test]
    fn silent_windows_do_not_keep_the_app_open() {
        let host = Host::new(&["note-1"], vec![]);
        assert!(!allow_within(
            host.handle(),
            Kind::Close,
            Duration::from_millis(40)
        ));
        let started = std::time::Instant::now();
        while host.carried_out().is_empty() && started.elapsed() < Duration::from_secs(20) {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(host.carried_out(), [Kind::Close]);
    }

    #[test]
    fn with_no_main_window_there_is_nobody_to_ask() {
        let app = mock_builder()
            .manage(QuitState::default())
            .build(mock_context(noop_assets()))
            .unwrap();
        assert!(allow(app.handle(), Kind::Quit));
    }

    fn main() -> Vec<String> {
        vec!["main".to_string()]
    }

    fn windows(labels: &[&str]) -> Vec<String> {
        labels.iter().map(|l| l.to_string()).collect()
    }

    #[test]
    fn a_request_waits_for_the_window_and_is_let_through_once() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(1));
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Wait);
        gate.hold("main");
        assert_eq!(gate.finish("main", true), Some(Kind::Close));
        // The close it agreed to goes through, once.
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Proceed);
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(2));
    }

    #[test]
    fn an_agreed_quit_does_not_let_a_later_close_through() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Ask(1));
        assert_eq!(gate.finish("main", true), Some(Kind::Quit));
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(2));
    }

    #[test]
    fn a_refusal_keeps_the_app_open_and_asks_again_next_time() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Ask(1));
        gate.hold("main");
        assert_eq!(gate.finish("main", false), None);
        assert_eq!(
            gate.finish("main", true),
            None,
            "nothing is pending any more"
        );
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Ask(2));
    }

    #[test]
    fn a_silent_window_does_not_keep_the_app_open() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Ask(1));
        assert_eq!(gate.expire(1), Some(Kind::Quit));
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Proceed);
    }

    #[test]
    fn a_window_that_answered_has_no_deadline_and_old_deadlines_are_ignored() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(1));
        gate.hold("main");
        assert_eq!(gate.expire(1), None);
        assert_eq!(gate.finish("main", false), None);
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(2));
        assert_eq!(gate.expire(1), None, "a deadline from an earlier request");
        assert_eq!(gate.expire(2), Some(Kind::Close));
    }

    #[test]
    fn quitting_while_a_close_is_answered_quits() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close, &main()), Decision::Ask(1));
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Wait);
        assert_eq!(gate.finish("main", true), Some(Kind::Quit));
    }

    #[test]
    fn a_hold_without_a_request_does_nothing() {
        let mut gate = Gate::default();
        gate.hold("main");
        assert_eq!(gate.request(Kind::Quit, &main()), Decision::Ask(1));
        assert_eq!(gate.expire(1), Some(Kind::Quit));
    }

    #[test]
    fn quitting_waits_for_every_window_that_holds_notes() {
        let mut gate = Gate::default();
        let all = windows(&["main", "note-1", "note-2"]);
        assert_eq!(gate.request(Kind::Quit, &all), Decision::Ask(1));
        for window in &all {
            gate.hold(window);
        }
        assert_eq!(gate.finish("note-1", true), None);
        assert_eq!(gate.finish("main", true), None);
        // An answer given twice, or by a window that wasn't asked, lets nothing through.
        assert_eq!(gate.finish("main", true), None);
        assert_eq!(gate.finish("note-9", true), None);
        assert!(gate.asking());
        assert_eq!(gate.finish("note-2", true), Some(Kind::Quit));
        assert!(!gate.asking());
    }

    #[test]
    fn one_window_that_says_no_keeps_the_app_open() {
        let mut gate = Gate::default();
        let all = windows(&["main", "note-1"]);
        assert_eq!(gate.request(Kind::Quit, &all), Decision::Ask(1));
        gate.hold("main");
        gate.hold("note-1");
        assert_eq!(gate.finish("main", true), None);
        assert_eq!(gate.finish("note-1", false), None);
        assert!(!gate.asking());
        // The window that had agreed is asked again by the next request.
        assert_eq!(gate.request(Kind::Quit, &all), Decision::Ask(2));
        assert_eq!(gate.finish("note-1", true), None);
        assert_eq!(gate.finish("main", true), Some(Kind::Quit));
    }

    #[test]
    fn the_deadline_drops_only_the_windows_that_never_answered() {
        let mut gate = Gate::default();
        let all = windows(&["main", "note-1", "note-2"]);
        assert_eq!(gate.request(Kind::Quit, &all), Decision::Ask(1));
        // note-1 is saving; main agreed already; note-2 is hung.
        gate.hold("note-1");
        assert_eq!(gate.finish("main", true), None);
        assert_eq!(gate.expire(1), None, "note-1 is still saving");
        assert_eq!(gate.finish("note-2", true), None, "no longer waited for");
        assert_eq!(gate.finish("note-1", true), Some(Kind::Quit));
    }

    #[test]
    fn a_window_closed_while_it_was_asked_is_not_waited_for() {
        let mut gate = Gate::default();
        let all = windows(&["main", "note-1"]);
        assert_eq!(gate.request(Kind::Close, &all), Decision::Ask(1));
        gate.hold("main");
        gate.hold("note-1");
        assert_eq!(gate.finish("main", true), None);
        assert_eq!(gate.gone("note-1"), Some(Kind::Close));
        assert_eq!(gate.gone("note-1"), None);
    }

    #[test]
    fn nothing_to_ask_means_nothing_to_wait_for() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close, &[]), Decision::Proceed);
        assert!(!gate.asking());
    }
}
