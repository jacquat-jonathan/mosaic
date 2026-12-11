//! Quick capture: a small window, opened from any app with a global shortcut, that sends a thought to
//! today's daily note, the inbox note or the Board (the UI does the saving: `ui/src/capture.ts`).
//!
//! The shortcut is the `quick-capture` command's (Settings › Shortcuts); the main window tells us
//! which one applies through `set_capture_shortcut`. The window is made the first time it's needed
//! and only hidden afterwards, so a draft survives clicking away.

use mosaic_core::Error;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutEvent, ShortcutState};

pub(crate) const LABEL: &str = "capture";
const MAIN: &str = "main";

#[derive(Default)]
pub(crate) struct CaptureState {
    /// The registered global shortcut, if any.
    shortcut: Mutex<Option<Shortcut>>,
    /// Whether Mosaic was the active app when the window opened: if not, dismissing it hands the
    /// focus back to the app the user was in.
    app_was_active: AtomicBool,
}

/// The global shortcut plugin, calling [`toggle`] when the shortcut is pressed.
pub(crate) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, _shortcut, event: ShortcutEvent| {
            if event.state == ShortcutState::Pressed {
                toggle(app);
            }
        })
        .build()
}

fn main_focused(app: &AppHandle) -> bool {
    app.get_webview_window(MAIN)
        .and_then(|w| w.is_focused().ok())
        .unwrap_or(false)
}

fn window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(window) = app.get_webview_window(LABEL) {
        return Ok(window);
    }
    let builder = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App("index.html".into()))
        // The UI renders the capture form instead of the app when it sees this.
        .initialization_script("window.__MOSAIC_CAPTURE__ = true;")
        .title("Quick Capture")
        .inner_size(560.0, 232.0)
        .resizable(false)
        .minimizable(false)
        .maximizable(false)
        .always_on_top(true)
        .visible_on_all_workspaces(true)
        .skip_taskbar(true)
        .center()
        .visible(false);
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);
    builder.build()
}

/// Shows the capture window (making it the first time). Showing it again only focuses it.
pub(crate) fn show(app: &AppHandle) {
    let state = app.state::<CaptureState>();
    let Ok(window) = window(app) else {
        return;
    };
    if !window.is_visible().unwrap_or(false) {
        state
            .app_was_active
            .store(main_focused(app), Ordering::SeqCst);
    }
    let _ = window.center();
    let _ = window.show();
    let _ = window.set_focus();
}

#[derive(Debug, PartialEq)]
enum AfterDismiss {
    /// Mosaic was in front before, or its main window is now: it stays the active app.
    Stay,
    /// Give the focus back to the app the user was in. Mosaic's windows stay where they are:
    /// hiding the app would also hide a main window the user could see beside that app.
    ReturnToPreviousApp,
}

fn after_dismiss(was_active: bool, main_focused: bool) -> AfterDismiss {
    if was_active || main_focused {
        AfterDismiss::Stay
    } else {
        AfterDismiss::ReturnToPreviousApp
    }
}

/// Closes the form on purpose (Esc, after saving, the shortcut again). If Mosaic wasn't active
/// before, the app the user was in becomes active again.
pub(crate) fn dismiss(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(LABEL) {
        let _ = window.hide();
    }
    let was_active = app
        .state::<CaptureState>()
        .app_was_active
        .load(Ordering::SeqCst);
    if after_dismiss(was_active, main_focused(app)) == AfterDismiss::ReturnToPreviousApp {
        return_to_previous_app(app);
    }
}

/// `[NSApp deactivate]`: the previously active app comes to the front, and Mosaic's visible
/// windows stay visible (unlike `hide:`).
#[cfg(target_os = "macos")]
fn return_to_previous_app(app: &AppHandle) {
    let _ = app.run_on_main_thread(|| {
        if let Some(mtm) = objc2::MainThreadMarker::new() {
            objc2_app_kit::NSApplication::sharedApplication(mtm).deactivate();
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn return_to_previous_app(_app: &AppHandle) {}

/// The global shortcut: opens the form, or dismisses it when it's the window in front.
pub(crate) fn toggle(app: &AppHandle) {
    let open = app
        .get_webview_window(LABEL)
        .is_some_and(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false));
    if open { dismiss(app) } else { show(app) }
}

/// Window events that concern quick capture.
pub(crate) fn on_window_event(window: &Window, event: &tauri::WindowEvent) {
    match (window.label(), event) {
        // Clicking elsewhere, or closing it: hide only this window, keeping the draft.
        (LABEL, tauri::WindowEvent::CloseRequested { api, .. }) => {
            api.prevent_close();
            let _ = window.hide();
        }
        (LABEL, tauri::WindowEvent::Focused(false)) => {
            let _ = window.hide();
        }
        // The hidden capture window must not keep the app running once the main window is gone.
        (MAIN, tauri::WindowEvent::Destroyed) => {
            if let Some(capture) = window.app_handle().get_webview_window(LABEL) {
                let _ = capture.destroy();
            }
        }
        _ => {}
    }
}

/// Parses a shortcut such as "Shift+Cmd+Space" (the menu accelerator form).
pub(crate) fn parse(accelerator: &str) -> Result<Shortcut, Error> {
    accelerator.parse::<Shortcut>().map_err(|e| {
        Error::Invalid(format!(
            "“{accelerator}” can't be a quick capture shortcut: {e}"
        ))
    })
}

/// Makes `accelerator` the global quick capture shortcut (none: no global shortcut).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn set_capture_shortcut(
    app: AppHandle,
    state: State<'_, CaptureState>,
    accelerator: Option<String>,
) -> Result<(), Error> {
    let next = accelerator.as_deref().map(parse);
    let mut current = state.shortcut.lock().expect("capture lock poisoned");
    if let Some(Ok(next)) = next
        && *current == Some(next)
    {
        return Ok(());
    }
    // The old shortcut goes even when the new one can't be used: Settings no longer shows it.
    let shortcuts = app.global_shortcut();
    if let Some(old) = current.take() {
        let _ = shortcuts.unregister(old);
    }
    let next = next.transpose()?;
    if let Some(shortcut) = next {
        shortcuts.register(shortcut).map_err(|e| {
            Error::Invalid(format!(
                "The quick capture shortcut couldn't be set (another app may use it): {e}"
            ))
        })?;
        *current = Some(shortcut);
    }
    Ok(())
}

/// Opens the quick capture window (the menu item and the command palette).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn show_capture(app: AppHandle) {
    show(&app);
}

/// Dismisses the quick capture window (Esc, or after saving).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn hide_capture(app: AppHandle) {
    dismiss(&app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri_plugin_global_shortcut::{Code, Modifiers};

    #[test]
    fn menu_accelerators_are_global_shortcuts() {
        let s = parse("Shift+Cmd+Space").unwrap();
        assert_eq!(
            s,
            Shortcut::new(Some(Modifiers::SHIFT | Modifiers::SUPER), Code::Space)
        );
        let s = parse("Alt+Cmd+KeyN").unwrap();
        assert_eq!(
            s,
            Shortcut::new(Some(Modifiers::ALT | Modifiers::SUPER), Code::KeyN)
        );
    }

    #[test]
    fn dismissing_never_hides_mosaic_but_returns_to_the_app_the_user_was_in() {
        assert_eq!(after_dismiss(true, false), AfterDismiss::Stay);
        assert_eq!(after_dismiss(false, true), AfterDismiss::Stay);
        // Mosaic's main window may still be visible beside the other app; it must stay visible.
        assert_eq!(
            after_dismiss(false, false),
            AfterDismiss::ReturnToPreviousApp
        );
    }

    #[test]
    fn a_bad_shortcut_is_refused_with_a_reason() {
        let err = parse("Cmd+Nope").unwrap_err();
        assert!(matches!(err, Error::Invalid(m) if m.contains("Cmd+Nope")));
    }
}
