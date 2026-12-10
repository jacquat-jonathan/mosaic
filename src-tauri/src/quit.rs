//! Quitting and closing the main window give the UI a turn to save open notes first.
//!
//! ⌘Q (our own menu item, not AppKit's `terminate:`), the red button and File › Close Window all
//! end the app. Each is held back while the main window saves what it can and, for notes it
//! couldn't save, asks whether to discard them. The window answers with `hold_quit` as soon as it
//! hears the request and `finish_quit` once it is done; a window that doesn't answer within
//! [`ANSWER_WITHIN`] (still loading, or hung) doesn't keep the app open.

use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

pub(crate) const QUIT_REQUESTED_EVENT: &str = "quit-requested";
const ANSWER_WITHIN: Duration = Duration::from_secs(3);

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

/// The request being answered, and the one the window agreed to (each let through once).
#[derive(Default, Debug)]
pub(crate) struct Gate {
    pending: Option<Kind>,
    held: bool,
    ticket: u64,
    allowed: Option<Kind>,
}

impl Gate {
    pub(crate) fn request(&mut self, kind: Kind) -> Decision {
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
        self.pending = Some(kind);
        self.held = false;
        self.ticket += 1;
        Decision::Ask(self.ticket)
    }

    /// The window heard the request and is saving (or asking); no deadline from now on.
    pub(crate) fn hold(&mut self) {
        if self.pending.is_some() {
            self.held = true;
        }
    }

    /// The window's answer: the request to carry out, if it may go ahead.
    pub(crate) fn finish(&mut self, proceed: bool) -> Option<Kind> {
        let kind = self.pending.take()?;
        self.held = false;
        proceed.then(|| self.allow(kind))
    }

    /// The deadline for request `ticket` passed: go ahead unless the window answered meanwhile.
    pub(crate) fn expire(&mut self, ticket: u64) -> Option<Kind> {
        if self.ticket != ticket || self.held {
            return None;
        }
        let kind = self.pending.take()?;
        Some(self.allow(kind))
    }

    fn allow(&mut self, kind: Kind) -> Kind {
        self.allowed = Some(kind);
        kind
    }
}

#[derive(Default)]
pub(crate) struct QuitState(Mutex<Gate>);

impl QuitState {
    fn gate(&self) -> std::sync::MutexGuard<'_, Gate> {
        self.0.lock().expect("quit lock poisoned")
    }
}

/// Whether `kind` may happen now; otherwise the main window is asked first, and the request is
/// carried out later by [`finish_quit`] or the deadline.
pub(crate) fn allow<R: Runtime>(app: &AppHandle<R>, kind: Kind) -> bool {
    if app.get_webview_window("main").is_none() {
        return true;
    }
    let state = app.state::<QuitState>();
    let decision = state.gate().request(kind);
    match decision {
        Decision::Proceed => true,
        Decision::Wait => false,
        Decision::Ask(ticket) => {
            if app.emit_to("main", QUIT_REQUESTED_EVENT, ()).is_err() {
                if let Some(kind) = state.gate().expire(ticket) {
                    carry_out(app, kind);
                }
                return false;
            }
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(ANSWER_WITHIN);
                let expired = app.state::<QuitState>().gate().expire(ticket);
                if let Some(kind) = expired {
                    carry_out(&app, kind);
                }
            });
            false
        }
    }
}

fn carry_out<R: Runtime>(app: &AppHandle<R>, kind: Kind) {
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

/// The main window heard a quit or close request and is saving its notes.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn hold_quit(state: State<'_, QuitState>) {
    state.gate().hold();
}

/// The main window's answer to a quit or close request: go ahead, or stay open.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn finish_quit(app: AppHandle, state: State<'_, QuitState>, proceed: bool) {
    let kind = state.gate().finish(proceed);
    if let Some(kind) = kind {
        carry_out(&app, kind);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_waits_for_the_window_and_is_let_through_once() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close), Decision::Ask(1));
        assert_eq!(gate.request(Kind::Close), Decision::Wait);
        gate.hold();
        assert_eq!(gate.finish(true), Some(Kind::Close));
        // The close it agreed to goes through, once.
        assert_eq!(gate.request(Kind::Close), Decision::Proceed);
        assert_eq!(gate.request(Kind::Close), Decision::Ask(2));
    }

    #[test]
    fn an_agreed_quit_does_not_let_a_later_close_through() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit), Decision::Ask(1));
        assert_eq!(gate.finish(true), Some(Kind::Quit));
        assert_eq!(gate.request(Kind::Close), Decision::Ask(2));
    }

    #[test]
    fn a_refusal_keeps_the_app_open_and_asks_again_next_time() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit), Decision::Ask(1));
        gate.hold();
        assert_eq!(gate.finish(false), None);
        assert_eq!(gate.finish(true), None, "nothing is pending any more");
        assert_eq!(gate.request(Kind::Quit), Decision::Ask(2));
    }

    #[test]
    fn a_silent_window_does_not_keep_the_app_open() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Quit), Decision::Ask(1));
        assert_eq!(gate.expire(1), Some(Kind::Quit));
        assert_eq!(gate.request(Kind::Quit), Decision::Proceed);
    }

    #[test]
    fn a_window_that_answered_has_no_deadline_and_old_deadlines_are_ignored() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close), Decision::Ask(1));
        gate.hold();
        assert_eq!(gate.expire(1), None);
        assert_eq!(gate.finish(false), None);
        assert_eq!(gate.request(Kind::Close), Decision::Ask(2));
        assert_eq!(gate.expire(1), None, "a deadline from an earlier request");
        assert_eq!(gate.expire(2), Some(Kind::Close));
    }

    #[test]
    fn quitting_while_a_close_is_answered_quits() {
        let mut gate = Gate::default();
        assert_eq!(gate.request(Kind::Close), Decision::Ask(1));
        assert_eq!(gate.request(Kind::Quit), Decision::Wait);
        assert_eq!(gate.finish(true), Some(Kind::Quit));
    }

    #[test]
    fn a_hold_without_a_request_does_nothing() {
        let mut gate = Gate::default();
        gate.hold();
        assert_eq!(gate.request(Kind::Quit), Decision::Ask(1));
        assert_eq!(gate.expire(1), Some(Kind::Quit));
    }
}
