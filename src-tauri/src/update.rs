//! Settings › About & updates: signed public release packages, downloaded on an explicit click.
//! Installations exchange complete bundles after the app quits and retain the old app for
//! recovery. (The source updater that pulled and rebuilt a checkout was removed in 0.21.)

use mosaic_core::Error;
use serde::Serialize;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::task::{Poll, Waker};
use tauri::{AppHandle, Emitter, Manager, State};

type CmdResult<T> = Result<T, Error>;
mod binary;

/// Short commit this app was built from (empty if git wasn't available at build time).
const COMMIT: &str = env!("MOSAIC_COMMIT");

#[derive(Default)]
pub struct UpdateState {
    running: AtomicBool,
    /// Set by "Cancel"; whatever step the download is in stops promptly.
    cancelled: AtomicBool,
    /// Wakes the download's current wait when "Cancel" is clicked.
    cancel_waker: Mutex<Option<Waker>>,
    /// A verified download waiting for "Restart to finish".
    built: Mutex<Option<PathBuf>>,
    staging: Mutex<Option<tempfile::TempDir>>,
    download_manifest: Mutex<Option<binary::Manifest>>,
    /// `binary::tree_digest` of the verified download, checked again on the copy installed.
    download_digest: Mutex<Option<String>>,
}

impl UpdateState {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
        if let Some(waker) = self.cancel_waker.lock().expect("update lock").take() {
            waker.wake();
        }
    }

    fn check_cancelled(&self) -> Result<(), String> {
        if self.cancelled.load(Ordering::SeqCst) {
            Err(CANCELLED.into())
        } else {
            Ok(())
        }
    }

    /// Runs `step` until it ends or "Cancel" is clicked, whichever comes first.
    async fn until_cancelled<T>(
        &self,
        step: impl std::future::Future<Output = Result<T, String>>,
    ) -> Result<T, String> {
        let mut step = std::pin::pin!(step);
        std::future::poll_fn(|cx| {
            // Registered before the flag is read, so a cancel in between still wakes this wait.
            *self.cancel_waker.lock().expect("update lock") = Some(cx.waker().clone());
            if let Err(cancelled) = self.check_cancelled() {
                return Poll::Ready(Err(cancelled));
            }
            step.as_mut().poll(cx)
        })
        .await
    }

    /// Forgets a downloaded build, so the next "Download" starts over.
    fn discard_download(&self) {
        *self.built.lock().expect("update lock") = None;
        *self.staging.lock().expect("update lock") = None;
        *self.download_manifest.lock().expect("update lock") = None;
        *self.download_digest.lock().expect("update lock") = None;
    }
}

fn invalid(msg: impl Into<String>) -> Error {
    Error::Invalid(msg.into())
}

#[derive(Serialize, specta::Type)]
pub struct UpdateStatus {
    version: &'static str,
    commit: &'static str,
    /// The installed `.app` this process runs from; `None` for a development build.
    app_path: Option<String>,
    running: bool,
    ready_to_install: bool,
    /// Why the last "Restart to finish" couldn't install the new build. Cleared by the next
    /// success, by running the version it was installing (or a newer one), or by dismissing it.
    last_install_error: Option<String>,
    /// Why this copy of the app can't update itself where it is (for example, run from the disk
    /// image); `None` when it can, or for a development build.
    location_problem: Option<String>,
}

#[derive(Serialize, Debug, PartialEq, specta::Type)]
pub struct Release {
    version: String,
    date: String,
    /// The release's top-level bullet points from CHANGELOG.md (from the signed manifest).
    notes: Vec<String>,
}

#[derive(Serialize, Debug, specta::Type)]
pub struct UpdateCheck {
    /// The newest signed release, if one could be found.
    latest_version: Option<String>,
    /// Every signed release newer than this app, newest first, so skipped versions are all listed.
    releases: Vec<Release>,
    update_available: bool,
}

#[derive(Serialize, Clone)]
struct UpdateDone {
    ok: bool,
    cancelled: bool,
    error: Option<String>,
}

const CANCELLED: &str = "Update cancelled.";

/// `major.minor.patch`, ignoring any pre-release or build suffix.
fn parse_version(s: &str) -> Option<(u64, u64, u64)> {
    let core = s.trim().trim_start_matches('v');
    let core = core.split(['-', '+']).next()?;
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    let v = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(v)
}

/// The `.app` bundle this process runs from, if it runs from one.
pub(crate) fn running_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bundle = exe.parent()?.parent()?.parent()?;
    (bundle.extension()? == "app").then(|| bundle.to_path_buf())
}

/// Why `bundle` is in a place that won't last (the disk image, or the temporary copy macOS runs
/// from a quarantined download), so links to it would break. With `for_update`, the app must also
/// sit directly in an Applications folder, where an update can replace it.
pub(crate) fn location_problem(bundle: &Path, for_update: bool) -> Option<&'static str> {
    if bundle.starts_with("/Volumes") {
        return Some(
            "Mosaic is running from the disk image. Drag it to Applications and open it from there first.",
        );
    }
    if bundle
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return Some(
            "macOS is running Mosaic from a temporary copy. Move it to your Applications folder and open it from there first.",
        );
    }
    if for_update
        && bundle
            .parent()
            .and_then(|p| p.file_name())
            .is_none_or(|n| n != "Applications")
    {
        return Some(
            "Move Mosaic into /Applications or your own Applications folder before updating.",
        );
    }
    None
}

#[tauri::command(async)]
#[specta::specta]
pub fn update_status(state: State<UpdateState>) -> UpdateStatus {
    let bundle = running_bundle();
    UpdateStatus {
        version: env!("CARGO_PKG_VERSION"),
        commit: COMMIT,
        app_path: bundle.as_ref().map(|p| p.display().to_string()),
        running: state.running.load(Ordering::SeqCst),
        ready_to_install: state.built.lock().expect("update lock").is_some(),
        last_install_error: install_error_file()
            .and_then(|f| current_install_error(&f, parse_version(env!("CARGO_PKG_VERSION")))),
        location_problem: bundle
            .and_then(|b| location_problem(&b, true))
            .map(String::from),
    }
}

/// The install helper writes the version it was installing, then the message. Once that version
/// (or a newer one) runs, however it got installed, the failure is history: the file is removed.
fn current_install_error(file: &Path, running: Option<(u64, u64, u64)>) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    let text = text.trim();
    let (first, rest) = text.split_once('\n').unwrap_or((text, ""));
    let message = match parse_version(first) {
        Some(target) if running >= Some(target) => {
            let _ = std::fs::remove_file(file);
            return None;
        }
        Some(_) => rest.trim(),
        // Written by a helper from before the version was recorded: shown until dismissed.
        None => text,
    };
    (!message.is_empty()).then(|| message.to_string())
}

/// Hides the last failed install's message ("Dismiss" in Settings › About).
#[tauri::command(async)]
#[specta::specta]
pub fn dismiss_install_error() -> CmdResult<()> {
    let Some(file) = install_error_file() else {
        return Ok(());
    };
    match std::fs::remove_file(&file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Error::Io {
            path: file.display().to_string(),
            source: e,
        }),
        _ => Ok(()),
    }
}

/// Written by the install helper when swapping in a new build fails; removed when one succeeds.
fn install_error_file() -> Option<PathBuf> {
    mosaic_core::settings::app_support_dir().map(|d| d.join("update-error.txt"))
}

/// Everything the install helper does is appended here, so a failed swap can be diagnosed.
fn install_log_file() -> PathBuf {
    let home = std::env::var("HOME").unwrap_or_default();
    PathBuf::from(home).join("Library/Logs/Mosaic/update.log")
}

/// Asks GitHub for the newest signed release, manually or according to the app update preference.
#[tauri::command]
#[specta::specta]
pub async fn check_updates() -> CmdResult<UpdateCheck> {
    binary::check().await
}

/// Downloads and verifies the newest release in the background, streaming progress as
/// `update-log` events and ending with `update-done`. It's installed by `finish_update`.
#[tauri::command(async)]
#[specta::specta]
pub fn start_update(app: AppHandle, state: State<UpdateState>) -> CmdResult<()> {
    let Some(bundle) = running_bundle() else {
        return Err(invalid(
            "This is a development build; it can't replace itself. Use pnpm dev or scripts/install.sh.",
        ));
    };
    // Said before downloading, not after: the downloaded build couldn't be installed from here.
    if let Some(problem) = location_problem(&bundle, true) {
        return Err(invalid(problem));
    }
    if state.running.swap(true, Ordering::SeqCst) {
        return Err(invalid("An update is already running."));
    }
    state.discard_download();
    state.cancelled.store(false, Ordering::SeqCst);
    std::thread::spawn(move || {
        let result = tauri::async_runtime::block_on(binary::download(&app));
        let st = app.state::<UpdateState>();
        let cancelled = st.cancelled.load(Ordering::SeqCst);
        let done = match result {
            Ok(built) if !cancelled => {
                *st.built.lock().expect("update lock") = Some(built);
                UpdateDone {
                    ok: true,
                    cancelled: false,
                    error: None,
                }
            }
            Ok(_) => UpdateDone {
                ok: false,
                cancelled: true,
                error: Some(CANCELLED.into()),
            },
            Err(e) => UpdateDone {
                ok: false,
                cancelled,
                error: Some(if cancelled { CANCELLED.into() } else { e }),
            },
        };
        st.running.store(false, Ordering::SeqCst);
        let _ = app.emit("update-done", done);
    });
    Ok(())
}

/// Stops a running download. The installed app is only replaced by "Restart to finish", so
/// stopping at any point is safe.
#[tauri::command(async)]
#[specta::specta]
pub fn cancel_update(app: AppHandle, state: State<UpdateState>) -> CmdResult<()> {
    if state.running.load(Ordering::SeqCst) {
        state.cancel();
        let _ = app.emit("update-log", "Cancelling…");
    }
    Ok(())
}

/// Quits, then a detached helper waits for this process to exit, swaps in the new build and reopens it.
#[tauri::command(async)]
#[specta::specta]
pub fn finish_update(app: AppHandle, state: State<UpdateState>) -> CmdResult<()> {
    let built = state
        .built
        .lock()
        .expect("update lock")
        .clone()
        .ok_or_else(|| invalid("There's no finished build to install."))?;
    // A download that waited long enough can lose files; start over rather than stay stuck.
    if !binary::still_complete(&built) {
        state.discard_download();
        return Err(invalid(
            "The downloaded update is no longer complete. Download it again.",
        ));
    }
    let dest = running_bundle().ok_or_else(|| invalid("This is a development build."))?;
    if let Some(problem) = location_problem(&dest, true) {
        return Err(invalid(problem));
    }
    let parent = dest
        .parent()
        .ok_or_else(|| invalid("Invalid app location"))?;
    prune_retained_apps(parent);
    let stage = tempfile::Builder::new().prefix(".mosaic-install-").tempdir_in(parent).map_err(|_| invalid("Applications isn't writable. Move Mosaic to your own Applications folder or install the download manually."))?;
    let staged = stage.path().join("Mosaic.app");
    let result = Command::new("/usr/bin/ditto")
        .arg(&built)
        .arg(&staged)
        .status()
        .map_err(|e| invalid(e.to_string()))?;
    if !result.success() {
        return Err(invalid(
            "Couldn't stage the app. The installed version is unchanged.",
        ));
    }
    if let Some(manifest) = state
        .download_manifest
        .lock()
        .expect("update lock")
        .as_ref()
    {
        binary::validate_bundle(&staged, Some(&manifest.version), None).map_err(invalid)?;
        let verified = state.download_digest.lock().expect("update lock").clone();
        if verified.is_none() || binary::tree_digest(&staged).ok() != verified {
            return Err(invalid(
                "The downloaded update changed after it was verified. Nothing was installed; download it again.",
            ));
        }
    }
    let backup = stage.path().join("Previous.app");
    let helper = stage.path().join("mosaic-update-helper");
    std::fs::copy(staged.join("Contents/MacOS/mosaic"), &helper).map_err(|source| Error::Io {
        path: helper.display().to_string(),
        source,
    })?;
    if !Command::new(&helper)
        .args(["swap-apps", "--help"])
        .output()
        .map_err(|e| invalid(e.to_string()))?
        .status
        .success()
    {
        return Err(invalid(
            "This package doesn't support safe application exchange; install it manually.",
        ));
    }
    let error_file = install_error_file().ok_or_else(|| invalid("HOME isn't set."))?;
    // An atomic exchange keeps the installed path present throughout. Retain the old bundle;
    // restore it if LaunchServices refuses to open the replacement. Every step is logged.
    let script = include_str!("update/install-helper.sh");
    Command::new("/bin/sh")
        .arg("-c")
        .arg(script)
        .arg("mosaic-update")
        .arg(std::process::id().to_string())
        .arg(&staged)
        .arg(&dest)
        .arg(install_log_file())
        .arg(&error_file)
        .arg(&backup)
        .arg(&helper)
        .arg(installing_version(&state))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| Error::Io {
            path: dest.display().to_string(),
            source: e,
        })?;
    // The helper owns this unique directory after the app exits; retain the old bundle for recovery.
    let _ = stage.keep();
    // The download was copied into place above; `exit` skips destructors, so remove it now.
    state.discard_download();
    app.exit(0);
    Ok(())
}

/// Each install keeps the app it replaced in a hidden `.mosaic-install-*` folder beside it. Only
/// the newest is worth keeping for recovery; the older ones are removed.
fn prune_retained_apps(applications: &Path) {
    let Ok(entries) = std::fs::read_dir(applications) else {
        return;
    };
    let mut retained: Vec<_> = entries
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".mosaic-install-")
        })
        .filter_map(|e| {
            // Never follows a link: only real folders are removed.
            let meta = std::fs::symlink_metadata(e.path()).ok()?;
            meta.is_dir().then(|| (meta.modified().ok(), e.path()))
        })
        .collect();
    retained.sort();
    retained.pop();
    for (_, old) in retained {
        let _ = std::fs::remove_dir_all(old);
    }
}

/// Removes `prefix*` folders in `dir` untouched for `max_age`: what a crash, a forced quit or an
/// older version left behind. Recent ones may belong to another running copy of Mosaic.
pub(crate) fn remove_stale_dirs(dir: &Path, prefix: &str, max_age: std::time::Duration) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(prefix) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let stale = meta
            .modified()
            .ok()
            .and_then(|m| now.duration_since(m).ok())
            .is_some_and(|age| age >= max_age);
        if meta.is_dir() && stale {
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
}

/// How long a leftover download or preview folder is kept in case another copy still uses it.
const STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// At launch: keeps one previous app beside the installed one and removes downloads and previews
/// that earlier runs left behind.
pub(crate) fn clean_up_after_earlier_runs() {
    if let Some(bundle) = running_bundle()
        && location_problem(&bundle, true).is_none()
        && let Some(parent) = bundle.parent()
    {
        prune_retained_apps(parent);
    }
    if let Some(downloads) = binary::downloads_dir() {
        remove_stale_dirs(&downloads, "mosaic-update-", STALE_AFTER);
    }
    // Downloads were staged in the temporary folder before 1.0.1.
    remove_stale_dirs(&std::env::temp_dir(), "mosaic-update-", STALE_AFTER);
    remove_stale_dirs(&std::env::temp_dir(), "mosaic-preview-", STALE_AFTER);
}

/// On a normal exit: Tauri ends the process without dropping managed state, so folders held
/// there are removed here.
pub(crate) fn clean_up_on_exit(state: &UpdateState) {
    state.discard_download();
}

/// The version being installed, recorded with a failed install so it can be retired later.
fn installing_version(state: &UpdateState) -> String {
    state
        .download_manifest
        .lock()
        .expect("update lock")
        .as_ref()
        .map(|m| m.version.clone())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_versions() {
        assert_eq!(parse_version("0.2.0"), Some((0, 2, 0)));
        assert_eq!(parse_version("v1.10.3"), Some((1, 10, 3)));
        assert_eq!(parse_version("1.0.0-beta.1"), Some((1, 0, 0)));
        assert_eq!(parse_version("1.0"), None);
        assert_eq!(parse_version("1.0.0.0"), None);
        assert_eq!(parse_version("Unreleased"), None);
    }

    #[test]
    fn a_copy_that_will_disappear_is_refused_up_front() {
        let dmg = Path::new("/Volumes/Mosaic 1.0.0/Mosaic.app");
        let translocated =
            Path::new("/private/var/folders/x/T/AppTranslocation/ABC-123/d/Mosaic.app");
        for bundle in [dmg, translocated] {
            assert!(location_problem(bundle, false).is_some(), "{bundle:?}");
            assert!(location_problem(bundle, true).is_some(), "{bundle:?}");
        }
        let elsewhere = Path::new("/Users/me/Apps/Mosaic.app");
        assert_eq!(location_problem(elsewhere, false), None);
        assert!(location_problem(elsewhere, true).is_some());
        for installed in [
            "/Applications/Mosaic.app",
            "/Users/me/Applications/Mosaic.app",
        ] {
            assert_eq!(location_problem(Path::new(installed), true), None);
        }
    }

    #[test]
    fn an_install_error_retires_once_its_version_runs() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("update-error.txt");
        std::fs::write(&file, "1.0.1\nCouldn't install the new build (x).\n").unwrap();
        assert_eq!(
            current_install_error(&file, parse_version("1.0.0")).as_deref(),
            Some("Couldn't install the new build (x).")
        );
        assert!(file.exists());
        // Installed some other way (the disk image): the old failure no longer applies.
        assert_eq!(current_install_error(&file, parse_version("1.0.1")), None);
        assert!(!file.exists());
        // Written by an older helper without a version: kept until dismissed.
        std::fs::write(&file, "Couldn't install the new build (y).\n").unwrap();
        assert_eq!(
            current_install_error(&file, parse_version("9.0.0")).as_deref(),
            Some("Couldn't install the new build (y).")
        );
    }

    #[test]
    fn the_install_helper_records_the_version_it_failed_to_install() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            let path = root.path().join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            path
        };
        let helper = script("helper", "exit 1");
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        std::fs::rename(script("open", "exit 0"), bin.join("open")).unwrap();
        let error = root.path().join("error.txt");
        let status = Command::new("/bin/sh")
            .args(["-c", include_str!("update/install-helper.sh"), "fixture"])
            .arg("99999999")
            .arg(root.path().join("Next.app"))
            .arg(root.path().join("Mosaic.app"))
            .arg(root.path().join("install.log"))
            .arg(&error)
            .arg(root.path().join("Previous.app"))
            .arg(&helper)
            .arg("2.3.4")
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .status()
            .unwrap();
        assert!(status.success());
        let text = std::fs::read_to_string(&error).unwrap();
        assert!(text.starts_with("2.3.4\n"), "{text}");
        assert!(current_install_error(&error, parse_version("2.3.3")).is_some());
        assert_eq!(current_install_error(&error, parse_version("2.3.4")), None);
    }

    #[test]
    fn cancel_ends_a_wait_that_would_never_finish() {
        let state = std::sync::Arc::new(UpdateState::default());
        let canceller = state.clone();
        let thread = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            canceller.cancel();
        });
        let result = tauri::async_runtime::block_on(
            state.until_cancelled(std::future::pending::<Result<(), String>>()),
        );
        thread.join().unwrap();
        assert_eq!(result, Err(CANCELLED.to_string()));
        // A step that is already done is not affected by an earlier, cleared cancel.
        state.cancelled.store(false, Ordering::SeqCst);
        let done = tauri::async_runtime::block_on(state.until_cancelled(async { Ok(7) }));
        assert_eq!(done, Ok(7));
    }

    #[test]
    fn cancel_stops_a_running_command() {
        let cancel = AtomicBool::new(true);
        let started = std::time::Instant::now();
        let result = binary::run(Command::new("sleep").arg("30"), Some(&cancel));
        assert_eq!(result, Err(CANCELLED.to_string()));
        assert!(started.elapsed() < std::time::Duration::from_secs(20));
        let output = binary::run(Command::new("sh").args(["-c", "echo hi"]), None);
        assert_eq!(output.as_deref(), Ok(&b"hi\n"[..]));
        let failed = binary::run(Command::new("sh").args(["-c", "echo no >&2; exit 3"]), None);
        assert_eq!(failed, Err("no".to_string()));
    }

    fn age(path: &Path, seconds: u64) {
        let when = std::time::SystemTime::now() - std::time::Duration::from_secs(seconds);
        std::fs::File::open(path)
            .unwrap()
            .set_modified(when)
            .unwrap();
    }

    #[test]
    fn only_the_newest_retained_app_is_kept() {
        let apps = tempfile::tempdir().unwrap();
        let path = |name: &str| apps.path().join(name);
        for (name, seconds) in [
            (".mosaic-install-old", 300),
            (".mosaic-install-older", 400),
            (".mosaic-install-new", 100),
        ] {
            std::fs::create_dir_all(path(name).join("Previous.app")).unwrap();
            age(&path(name), seconds);
        }
        std::fs::create_dir(path("Mosaic.app")).unwrap();
        std::fs::create_dir(path(".mosaic-installer")).unwrap();
        std::fs::write(path(".mosaic-install-file"), "").unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(elsewhere.path(), path(".mosaic-install-link")).unwrap();
        prune_retained_apps(apps.path());
        assert!(path(".mosaic-install-new/Previous.app").is_dir());
        assert!(!path(".mosaic-install-old").exists());
        assert!(!path(".mosaic-install-older").exists());
        for kept in ["Mosaic.app", ".mosaic-installer", ".mosaic-install-file"] {
            assert!(path(kept).exists(), "{kept}");
        }
        assert!(elsewhere.path().is_dir());
        assert!(std::fs::symlink_metadata(path(".mosaic-install-link")).is_ok());
    }

    #[test]
    fn leftover_folders_are_removed_once_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let path = |name: &str| tmp.path().join(name);
        for name in ["mosaic-preview-old", "mosaic-preview-new", "other-old"] {
            std::fs::create_dir(path(name)).unwrap();
            std::fs::write(path(name).join("page.html"), "x").unwrap();
        }
        age(&path("mosaic-preview-old"), 2 * 24 * 60 * 60);
        age(&path("other-old"), 2 * 24 * 60 * 60);
        remove_stale_dirs(tmp.path(), "mosaic-preview-", STALE_AFTER);
        assert!(!path("mosaic-preview-old").exists());
        assert!(path("mosaic-preview-new").exists());
        assert!(path("other-old").exists());
    }

    #[test]
    fn exit_removes_the_waiting_download() {
        let dir = tempfile::tempdir().unwrap();
        let kept = dir.path().to_path_buf();
        let state = UpdateState::default();
        *state.built.lock().unwrap() = Some(kept.join("Mosaic.app"));
        *state.staging.lock().unwrap() = Some(dir);
        clean_up_on_exit(&state);
        assert!(!kept.exists());
    }

    #[test]
    fn an_emptied_download_is_detected_and_can_be_discarded() {
        let dir = tempfile::tempdir().unwrap();
        let bundle = dir.path().join("Mosaic.app");
        // What a temp-folder cleaner leaves behind: the folder, without its files.
        std::fs::create_dir_all(&bundle).unwrap();
        assert!(!binary::still_complete(&bundle));
        for file in ["Info.plist", "MacOS/mosaic-app", "MacOS/mosaic"] {
            let path = bundle.join("Contents").join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        assert!(binary::still_complete(&bundle));
        let state = UpdateState::default();
        *state.built.lock().unwrap() = Some(bundle);
        *state.staging.lock().unwrap() = Some(dir);
        state.discard_download();
        assert!(state.built.lock().unwrap().is_none());
        assert!(state.staging.lock().unwrap().is_none());
    }
}

#[cfg(all(test, target_os = "macos"))]
mod native_smoke_tests {
    use super::*;
    #[test]
    fn failed_launch_rolls_back_fixture_install_and_preserves_vault() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let apps = root.path().join("Applications");
        let stage = apps.join(".mosaic-install-smoke");
        let next = stage.join("Next.app");
        let dest = apps.join("Mosaic.app");
        let backup = stage.join("Previous.app");
        for (path, version) in [(&next, "new"), (&dest, "old")] {
            std::fs::create_dir_all(path.join("Contents")).unwrap();
            std::fs::write(path.join("Contents/Info.plist"), "<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>CFBundleIdentifier</key><string>dev.jona.mosaic</string></dict></plist>").unwrap();
            std::fs::write(path.join("version"), version).unwrap();
        }
        let note = root.path().join("note.md");
        std::fs::write(&note, "keep me").unwrap();
        // Tiny helper uses this test binary's dedicated swap-only subprocess entry, not a mock swap.
        let helper = stage.join("helper");
        std::fs::write(&helper, format!("#!/bin/sh\nexport MOSAIC_SMOKE_SWAP_FROM=\"$2\" MOSAIC_SMOKE_SWAP_TO=\"$3\"\nexec '{}' --exact update::native_smoke_tests::fixture_swap_subprocess --nocapture\n",std::env::current_exe().unwrap().display())).unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let bin = root.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        let open = bin.join("open");
        std::fs::write(&open,"#!/bin/sh\n# Reject only the new fixture; allow reopening the restored fixture.\n[ \"$(cat \"$1/version\")\" = old ]\n").unwrap();
        std::fs::set_permissions(open, std::fs::Permissions::from_mode(0o700)).unwrap();
        let log = root.path().join("install.log");
        let error = root.path().join("error.txt");
        let status = Command::new("/bin/sh")
            .args([
                "-c",
                include_str!("update/install-helper.sh"),
                "fixture-update",
                "99999999",
            ])
            .arg(&next)
            .arg(&dest)
            .arg(&log)
            .arg(&error)
            .arg(&backup)
            .arg(&helper)
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .status()
            .unwrap();
        assert!(status.success());
        assert_eq!(
            std::fs::read_to_string(dest.join("version")).unwrap(),
            "old"
        );
        assert_eq!(std::fs::read_to_string(note).unwrap(), "keep me");
        let log_text = std::fs::read_to_string(log).unwrap();
        println!("{log_text}");
        assert!(log_text.contains("restoring the previous app"));
        assert!(error.exists());
    }
    #[test]
    fn fixture_swap_subprocess() {
        let Some(from) = std::env::var_os("MOSAIC_SMOKE_SWAP_FROM") else {
            return;
        };
        let to = std::env::var_os("MOSAIC_SMOKE_SWAP_TO").unwrap();
        mosaic_core::app_install::swap_apps(std::path::Path::new(&from), std::path::Path::new(&to))
            .unwrap();
    }
}
