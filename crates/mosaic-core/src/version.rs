//! Which Mosaic is which: the app records its version in settings.json when it starts, so a
//! separately installed `mosaic` command line can tell when it has fallen behind.

use crate::settings::Settings;

/// Whether version `a` is older than `b`, as `major.minor.patch`. A pre-release (`1.3.0-beta.1`)
/// is older than its release and not ordered among pre-releases. A version that can't be read is
/// never older: no warning beats a wrong one.
pub fn older_than(a: &str, b: &str) -> bool {
    let (Some((a, a_pre)), Some((b, b_pre))) = (parts(a), parts(b)) else {
        return false;
    };
    a < b || (a == b && a_pre && !b_pre)
}

/// `major.minor.patch` and whether a pre-release tag follows. Build metadata (`+…`) is ignored.
fn parts(version: &str) -> Option<([u64; 3], bool)> {
    let version = version.trim().split('+').next()?;
    let (core, pre) = match version.split_once('-') {
        Some((core, _)) => (core, true),
        None => (version, false),
    };
    let mut numbers = core.split('.').map(|n| n.parse::<u64>().ok());
    let parsed = [numbers.next()??, numbers.next()??, numbers.next()??];
    numbers.next().is_none().then_some((parsed, pre))
}

/// Called by the app when it starts: writes its version to settings.json, only when it changed.
pub fn record_app_version() {
    let _ = Settings::update(|settings| {
        let changed = settings.app_version.as_deref() != Some(crate::VERSION);
        if changed {
            settings.app_version = Some(crate::VERSION.to_string());
        }
        changed
    });
}

/// The app's version when this build (the command line or MCP server) is older than it. `None`
/// when they match, when this one is newer (the app may just not have been restarted since an
/// update), or when the app never recorded a version.
pub fn app_ahead() -> Option<String> {
    Settings::load()
        .app_version
        .filter(|app| older_than(crate::VERSION, app))
}

/// What to tell a person whose `mosaic` is older than their app.
pub fn behind_note(app: &str) -> String {
    format!(
        "this `mosaic` is version {}, older than the Mosaic app ({app}): it may not know what the app writes. Use the app's own copy (Mosaic › AI › Connections installs it), or update the one on your PATH",
        crate::VERSION
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_by_number_not_by_text() {
        assert!(older_than("1.2.0", "1.3.0"));
        assert!(older_than("1.9.0", "1.10.0"), "ten is more than nine");
        assert!(older_than("1.2.9", "2.0.0"));
        assert!(!older_than("1.3.0", "1.3.0"));
        assert!(!older_than("1.3.1", "1.3.0"));
        assert!(older_than(" 1.2.0 ", "1.2.1+build.5"));
    }

    #[test]
    fn a_pre_release_is_older_than_its_release_and_no_older_than_another_pre_release() {
        assert!(older_than("1.3.0-beta.1", "1.3.0"));
        assert!(!older_than("1.3.0", "1.3.0-beta.1"));
        assert!(!older_than("1.3.0-beta.1", "1.3.0-beta.2"));
        assert!(older_than("1.2.0", "1.3.0-beta.1"));
    }

    #[test]
    fn the_recorded_app_version_survives_other_changes_to_the_settings() {
        let dir = tempfile::tempdir().unwrap();
        Settings::try_update_in(dir.path(), |settings| {
            settings.app_version = Some("1.3.0".into());
            Ok(((), true))
        })
        .unwrap();
        // Any later change (here: remembering a vault) rewrites the whole file.
        Settings::try_update_in(dir.path(), |settings| {
            settings.remember_vault(dir.path().to_path_buf());
            Ok(((), true))
        })
        .unwrap();
        let saved = Settings::try_load_in(dir.path()).unwrap();
        assert_eq!(saved.app_version.as_deref(), Some("1.3.0"));
        // A settings file from before the app recorded it reads as "unknown".
        let older = tempfile::tempdir().unwrap();
        std::fs::write(older.path().join("settings.json"), "{}").unwrap();
        assert_eq!(
            Settings::try_load_in(older.path()).unwrap().app_version,
            None
        );
    }

    #[test]
    fn a_version_that_cant_be_read_is_never_older() {
        for odd in ["", "1.2", "1.2.3.4", "v1.2.3", "one.two.three", "1.-2.3"] {
            assert!(!older_than(odd, "9.9.9"), "{odd:?}");
            assert!(!older_than("0.0.1", odd), "{odd:?}");
        }
    }
}
