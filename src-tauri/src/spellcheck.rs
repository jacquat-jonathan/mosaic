//! The spell checker's language (Settings › Editor & files › Language). On macOS WebKit checks
//! spelling in the app process through `NSSpellChecker.sharedSpellChecker`, one for every window, so
//! setting it once covers the main window and quick capture alike. Other platforms have no list and
//! accept every choice without doing anything.

use mosaic_core::Error;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime};

/// What the spell checker checks against: the language it guesses from the text (macOS's own
/// default), or one language the Mac's spell checker offers (`en`, `en_GB`, `de_CH`…).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum SpellcheckLanguage {
    Automatic,
    Language { code: String },
}

/// `available` with the person's preferred languages first, in their order, then the rest as the
/// spell checker lists them. Preferred languages the spell checker doesn't offer are left out.
fn ordered(available: Vec<String>, preferred: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(available.len());
    for code in preferred.into_iter().chain(available.iter().cloned()) {
        if available.contains(&code) && !out.contains(&code) {
            out.push(code);
        }
    }
    out
}

/// Runs `f` on the main thread (AppKit's spell checker belongs to it) and waits for its answer.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn on_main_thread<R: Runtime, T: Send + 'static>(
    app: &AppHandle<R>,
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, Error> {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    app.run_on_main_thread(move || {
        let _ = tx.send(f());
    })
    .map_err(|e| Error::Invalid(format!("The spell checker couldn't be reached: {e}")))?;
    rx.recv()
        .map_err(|_| Error::Invalid("The spell checker couldn't be reached.".into()))
}

/// The languages the spell checker offers, preferred ones first. Empty outside macOS.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn spellcheck_languages(app: AppHandle) -> Result<Vec<String>, Error> {
    let (available, preferred) = platform::languages(&app)?;
    Ok(ordered(available, preferred))
}

/// Makes the spell checker use `choice`. A language the Mac doesn't offer is refused and the spell
/// checker goes back to Automatic.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn set_spellcheck_language(
    app: AppHandle,
    choice: SpellcheckLanguage,
) -> Result<(), Error> {
    platform::apply(&app, choice)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{SpellcheckLanguage, on_main_thread};
    use mosaic_core::Error;
    use objc2_app_kit::NSSpellChecker;
    use objc2_foundation::{NSArray, NSString};
    use tauri::{AppHandle, Runtime};

    fn strings(list: &NSArray<NSString>) -> Vec<String> {
        list.to_vec().iter().map(|s| s.to_string()).collect()
    }

    /// (`availableLanguages`, `userPreferredLanguages`).
    pub(super) fn languages<R: Runtime>(
        app: &AppHandle<R>,
    ) -> Result<(Vec<String>, Vec<String>), Error> {
        on_main_thread(app, || {
            let checker = NSSpellChecker::sharedSpellChecker();
            (
                strings(&checker.availableLanguages()),
                strings(&checker.userPreferredLanguages()),
            )
        })
    }

    pub(super) fn apply<R: Runtime>(
        app: &AppHandle<R>,
        choice: SpellcheckLanguage,
    ) -> Result<(), Error> {
        let code = match choice {
            SpellcheckLanguage::Automatic => None,
            SpellcheckLanguage::Language { code } => Some(code),
        };
        let wanted = code.clone();
        let accepted = on_main_thread(app, move || {
            let checker = NSSpellChecker::sharedSpellChecker();
            let Some(code) = wanted else {
                checker.setAutomaticallyIdentifiesLanguages(true);
                return true;
            };
            checker.setAutomaticallyIdentifiesLanguages(false);
            let accepted = checker.setLanguage(&NSString::from_str(&code));
            if !accepted {
                checker.setAutomaticallyIdentifiesLanguages(true);
            }
            accepted
        })?;
        match code {
            Some(code) if !accepted => Err(Error::Invalid(format!(
                "This Mac's spell checker doesn't offer “{code}”, so spelling is checked in the \
                 language it detects."
            ))),
            _ => Ok(()),
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::SpellcheckLanguage;
    use mosaic_core::Error;
    use tauri::{AppHandle, Runtime};

    pub(super) fn languages<R: Runtime>(
        _app: &AppHandle<R>,
    ) -> Result<(Vec<String>, Vec<String>), Error> {
        Ok((Vec::new(), Vec::new()))
    }

    pub(super) fn apply<R: Runtime>(
        _app: &AppHandle<R>,
        _choice: SpellcheckLanguage,
    ) -> Result<(), Error> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn strings(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn the_choice_reads_and_writes_as_the_ui_sends_it() {
        let automatic = serde_json::json!({ "kind": "automatic" });
        let french = serde_json::json!({ "kind": "language", "code": "fr_CH" });
        assert_eq!(
            serde_json::to_value(SpellcheckLanguage::Automatic).unwrap(),
            automatic
        );
        assert_eq!(
            serde_json::from_value::<SpellcheckLanguage>(french.clone()).unwrap(),
            SpellcheckLanguage::Language {
                code: "fr_CH".into()
            }
        );
        assert_eq!(
            serde_json::to_value(SpellcheckLanguage::Language {
                code: "fr_CH".into()
            })
            .unwrap(),
            french
        );
        assert!(serde_json::from_value::<SpellcheckLanguage>(serde_json::json!("fr")).is_err());
    }

    #[test]
    fn preferred_languages_come_first_and_only_if_offered() {
        assert_eq!(
            ordered(
                strings(&["de", "en", "en_GB", "fr", "pt_BR"]),
                strings(&["fr", "xx", "en_GB", "fr"])
            ),
            strings(&["fr", "en_GB", "de", "en", "pt_BR"])
        );
        assert!(ordered(Vec::new(), strings(&["en"])).is_empty());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn other_platforms_offer_nothing_and_accept_every_choice() {
        let app = tauri::test::mock_app();
        assert_eq!(
            platform::languages(app.handle()).unwrap(),
            (Vec::new(), Vec::new())
        );
        platform::apply(app.handle(), SpellcheckLanguage::Automatic).unwrap();
        platform::apply(
            app.handle(),
            SpellcheckLanguage::Language { code: "fr".into() },
        )
        .unwrap();
    }
}
