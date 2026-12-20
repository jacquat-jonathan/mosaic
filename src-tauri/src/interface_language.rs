//! The interface's language (Settings › Workspace › Language). The UI stores the choice in the
//! app's own storage and shows its text; the host only tells every window that it changed, so each
//! saves what it can and reloads into the new language (`ui/src/i18n/apply.ts`). Nothing here
//! touches macOS's own language settings.

use crate::CmdResult;
use mosaic_core::Error;
use tauri::{AppHandle, Emitter, Runtime};

/// Sent to every window, with the new choice: `{ "language": "en" }`.
pub(crate) const INTERFACE_LANGUAGE_CHANGED: &str = "interface-language-changed";

/// A language choice as the UI stores it: a short lower-case tag ("en", "system", "pseudo").
fn valid(language: &str) -> bool {
    (2..=16).contains(&language.len()) && language.bytes().all(|b| b.is_ascii_lowercase())
}

/// Tells every window that the interface language is now `language` (already stored by the
/// window that changed it).
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn set_interface_language<R: Runtime>(
    app: AppHandle<R>,
    language: String,
) -> CmdResult<()> {
    if !valid(&language) {
        return Err(Error::Invalid(format!(
            "“{language}” is not an interface language"
        )));
    }
    app.emit(
        INTERFACE_LANGUAGE_CHANGED,
        serde_json::json!({ "language": language }),
    )
    .map_err(|e| Error::Invalid(format!("couldn't tell the windows: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    use tauri::Listener;
    use tauri::test::{mock_builder, mock_context, noop_assets};

    #[test]
    fn every_window_hears_the_new_language_and_nonsense_is_refused() {
        let app = mock_builder().build(mock_context(noop_assets())).unwrap();
        let heard = Arc::new(Mutex::new(Vec::new()));
        let sink = heard.clone();
        app.listen_any(INTERFACE_LANGUAGE_CHANGED, move |event| {
            sink.lock().unwrap().push(event.payload().to_owned());
        });
        set_interface_language(app.handle().clone(), "pseudo".into()).unwrap();
        for bad in ["", "x", "EN", "fr-CH", "../en", "abcdefghijklmnopq"] {
            assert!(
                set_interface_language(app.handle().clone(), bad.into()).is_err(),
                "{bad}"
            );
        }
        assert_eq!(*heard.lock().unwrap(), [r#"{"language":"pseudo"}"#]);
    }
}
