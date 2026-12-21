//! "Back up this vault" (Settings › Vault folders): a recovery bundle of the open vault, written
//! where the person chose in a save dialog. Optionally sealed with a passphrase, which arrives once
//! as this command's argument, is moved straight into a type that wipes itself, and is kept, logged
//! and returned nowhere. Restoring a bundle makes a new vault and stays with `mosaic backup restore`.
//!
//! The web view never names the place. The host shows the save dialog itself
//! ([`backup_choose_destination`]) and hands back a token for what the person picked;
//! [`backup_create`] takes that token, once. So a page that was made to run someone else's script
//! can ask for a backup, and the person sees a save dialog, but it cannot have the vault written to
//! a path of its own choosing.

use crate::{AppState, CmdResult};
use mosaic_core::Error;
use mosaic_core::backup::{self, BackupOptions, Passphrase};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Manager, State};
use tauri_plugin_dialog::DialogExt;

/// The last part of an encrypted bundle's name; the core refuses one that doesn't end in `.age`.
const ENCRYPTED_EXTENSION: &str = ".mosaic-backup.age";
/// The longest name the dialog is opened with, in characters: under every file system's limit,
/// with room for the person to add to it.
const LONGEST_NAME: usize = 120;
const REFUSED: &str = "choose where to save the backup with the save dialog";

/// The place the person last chose in the save dialog, under the token the web view got for it.
/// One at a time: choosing again forgets the choice before, and making the backup uses it up.
/// The choice was made for the vault that was open when the dialog was shown: it is good for
/// that activation alone and is forgotten when another vault is opened.
#[derive(Default)]
pub(crate) struct BackupDestinations(Mutex<Option<Chosen>>);

struct Chosen {
    token: String,
    path: PathBuf,
    /// The activation (`VaultSession::generation`) the save dialog was shown for.
    generation: String,
}

impl BackupDestinations {
    fn offer(&self, path: PathBuf, generation: &str) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(Chosen {
            token: token.clone(),
            path,
            generation: generation.to_owned(),
        });
        token
    }

    /// What was chosen under `token`, which is spent by asking: a second backup needs the dialog
    /// again. A token that isn't the current one gets nothing and leaves the current one alone.
    fn take(&self, token: &str) -> Option<Chosen> {
        let mut chosen = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if chosen.as_ref().is_some_and(|chosen| chosen.token == token) {
            return chosen.take();
        }
        None
    }

    /// Another vault is being opened: a place chosen for the one before is not a place for it.
    pub(crate) fn forget(&self) {
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

/// What the save dialog returned: the token [`backup_create`] takes, and the path to show.
#[derive(Debug, serde::Serialize, specta::Type)]
pub(crate) struct BackupDestination {
    token: String,
    path: String,
}

/// The name the save dialog opens with: one file name whatever the web view sent, so a suggestion
/// can't place the dialog in another folder or hide the bundle behind a leading dot.
fn suggested(name: &str, encrypted: bool) -> String {
    let stem = name.strip_suffix(ENCRYPTED_EXTENSION).unwrap_or(name);
    let mut stem: String = stem
        .chars()
        .map(|c| match c {
            '/' | '\\' | ':' => '-',
            c if c.is_control() => ' ',
            c => c,
        })
        .take(LONGEST_NAME)
        .collect();
    stem = stem.trim().trim_start_matches('.').trim().to_string();
    if stem.is_empty() {
        stem = "Mosaic backup".into();
    }
    if encrypted {
        stem.push_str(ENCRYPTED_EXTENSION);
    }
    stem
}

/// Shows the save dialog for a new backup on the window that asked, and remembers what the person
/// chose. `None` when they cancelled. Nothing is written here.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn backup_choose_destination(
    window: tauri::WebviewWindow,
    state: State<AppState>,
    destinations: State<BackupDestinations>,
    name: String,
    encrypted: bool,
) -> CmdResult<Option<BackupDestination>> {
    // The vault the person is looking at as the dialog opens. If another is open by the time
    // they answer, the answer is for this one and backs up nothing.
    let generation = state.generation()?;
    let mut dialog = window
        .app_handle()
        .dialog()
        .file()
        .set_parent(&window)
        .set_title(if encrypted {
            "Save encrypted backup"
        } else {
            "Save backup"
        })
        .set_file_name(suggested(&name, encrypted));
    if encrypted {
        // The last part only: macOS knows a file type by one extension, and the suggested name
        // already ends in `.mosaic-backup.age`.
        dialog = dialog.add_filter("Encrypted Mosaic backup", &["age"]);
    }
    let Some(chosen) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let path = chosen
        .into_path()
        .map_err(|_| Error::Invalid("Choose a folder on this Mac for the backup.".into()))?;
    Ok(Some(BackupDestination {
        path: path.display().to_string(),
        token: destinations.offer(path, &generation),
    }))
}

/// What the backup made, for the confirmation the person reads.
#[derive(Debug, serde::Serialize, specta::Type)]
pub(crate) struct BackupCreated {
    /// Where the bundle is: a folder, or one `.mosaic-backup.age` file when encrypted.
    path: String,
    encrypted: bool,
    files: u32,
    private_state: bool,
    warnings: Vec<String>,
}

/// Backs up the open vault to the place chosen under `token` in [`backup_choose_destination`],
/// which must not exist yet. With a `passphrase` the bundle is one encrypted file; without, an
/// unencrypted folder. The token is spent whether or not the backup is made.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn backup_create(
    state: State<AppState>,
    destinations: State<BackupDestinations>,
    token: String,
    include_private_state: bool,
    passphrase: Option<String>,
    generation: String,
) -> CmdResult<BackupCreated> {
    // First of all, so that no early return below leaves the text behind in an ordinary String.
    let passphrase = passphrase.map(Passphrase::new);
    let chosen = chosen(&destinations, &token)?;
    let workspace = state.get_for(&generation)?;
    let destination = chosen.for_vault(&generation)?;
    let support = mosaic_core::settings::app_support_dir()
        .ok_or_else(|| Error::Unavailable("Mosaic's settings folder can't be found.".into()))?;
    create(
        workspace.vault.root(),
        &destination,
        &support,
        include_private_state,
        passphrase,
    )
}

/// What the person chose under `token`, or the refusal for a token the dialog never issued, one
/// already used, one a later dialog replaced, or one dropped when another vault was opened.
fn chosen(destinations: &BackupDestinations, token: &str) -> CmdResult<Chosen> {
    destinations
        .take(token)
        .ok_or_else(|| Error::Invalid(REFUSED.into()))
}

impl Chosen {
    /// The place, if it was chosen for the vault open as `generation`. Otherwise the dialog was
    /// answered for another vault (it was still open as the vault changed): refused, and the
    /// token is spent already.
    fn for_vault(self, generation: &str) -> CmdResult<PathBuf> {
        if self.generation != generation {
            return Err(Error::Invalid(REFUSED.into()));
        }
        Ok(self.path)
    }
}

fn create(
    root: &Path,
    destination: &Path,
    support: &Path,
    include_private_state: bool,
    passphrase: Option<Passphrase>,
) -> CmdResult<BackupCreated> {
    if !destination.is_absolute() {
        return Err(Error::Invalid(REFUSED.into()));
    }
    let options = BackupOptions {
        include_private_state,
    };
    let manifest = match &passphrase {
        Some(passphrase) => {
            backup::create_encrypted(root, destination, support, options, passphrase)
        }
        None => backup::create(root, destination, support, options),
    }?;
    drop(passphrase);
    Ok(BackupCreated {
        path: destination.display().to_string(),
        encrypted: manifest.encrypted,
        files: u32::try_from(manifest.files.len()).unwrap_or(u32::MAX),
        private_state: manifest.private_state,
        warnings: manifest.warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const PASSPHRASE: &str = "correct horse battery staple";

    fn vault(root: &Path) -> (std::path::PathBuf, std::path::PathBuf) {
        let (vault, support) = (root.join("vault"), root.join("support"));
        fs::create_dir_all(&vault).unwrap();
        fs::create_dir_all(&support).unwrap();
        fs::write(vault.join("Note.md"), "persisted").unwrap();
        (vault, support)
    }

    #[test]
    fn the_app_backs_up_plain_or_encrypted_and_reports_what_it_made() {
        let temp = tempfile::tempdir().unwrap();
        let (vault, support) = vault(temp.path());

        let folder = temp.path().join("Backup");
        let made = create(&vault, &folder, &support, false, None).unwrap();
        assert!(!made.encrypted && made.files == 1);
        assert!(made.warnings[0].starts_with("Unencrypted"));
        assert_eq!(
            fs::read(folder.join("content/Note.md")).unwrap(),
            b"persisted"
        );

        let file = temp.path().join("Backup.mosaic-backup.age");
        let secret = Some(Passphrase::new(PASSPHRASE.into()));
        let made = create(&vault, &file, &support, false, secret).unwrap();
        assert!(made.encrypted && made.files == 1);
        assert_eq!(made.path, file.display().to_string());
        // Nothing the command returns carries the passphrase.
        assert!(!format!("{made:?}").contains(PASSPHRASE));
        let sealed = fs::read(&file).unwrap();
        assert!(sealed.starts_with(b"age-encryption.org/v1\n"));
        assert!(!sealed.windows(9).any(|w| w == b"persisted"));
        let restored = temp.path().join("restored");
        let secret = Passphrase::new(PASSPHRASE.into());
        backup::restore_encrypted(&file, &restored, &support, false, &secret).unwrap();
        assert_eq!(fs::read(restored.join("Note.md")).unwrap(), b"persisted");
    }

    /// What `backup_create` does with a token, for a page that speaks for the open vault.
    fn place(
        destinations: &BackupDestinations,
        token: &str,
        generation: &str,
    ) -> CmdResult<PathBuf> {
        chosen(destinations, token)?.for_vault(generation)
    }

    #[test]
    fn a_backup_goes_only_where_the_save_dialog_was_answered_and_once() {
        let destinations = BackupDestinations::default();
        let refused = |token: &str| {
            let error = place(&destinations, token, "1").unwrap_err();
            assert!(matches!(&error, Error::Invalid(why) if why.contains("save dialog")));
        };
        // Nothing was chosen: a path is no token, and neither is a guess.
        refused("/Users/someone/Library/LaunchAgents/evil");
        refused("");
        refused(&uuid::Uuid::new_v4().to_string());

        let first = destinations.offer(PathBuf::from("/Backups/First"), "1");
        // A wrong token doesn't spend the right one.
        refused("/Backups/First");
        assert_eq!(
            place(&destinations, &first, "1").unwrap(),
            Path::new("/Backups/First")
        );
        // Used once: the same token names nothing afterwards.
        refused(&first);

        // Choosing again forgets the choice before it.
        let old = destinations.offer(PathBuf::from("/Backups/Old"), "1");
        let new = destinations.offer(PathBuf::from("/Backups/New"), "1");
        assert_ne!(old, new);
        refused(&old);
        assert_eq!(
            place(&destinations, &new, "1").unwrap(),
            Path::new("/Backups/New")
        );
    }

    /// The save dialog was answered while one vault was open. Whatever is open when the backup
    /// is asked for, that answer never becomes the place another vault is written to.
    #[test]
    fn a_place_chosen_for_one_vault_is_never_used_for_another() {
        let destinations = BackupDestinations::default();
        let refused = |token: &str, generation: &str| {
            let error = place(&destinations, token, generation).unwrap_err();
            assert!(matches!(&error, Error::Invalid(why) if why.contains("save dialog")));
        };
        // Chosen for activation 1; the page that asks is in activation 2 by now.
        let token = destinations.offer(PathBuf::from("/Backups/Work"), "1");
        refused(&token, "2");
        // And it is spent: going back to the first vault (a new activation anyway) or claiming
        // its number does not revive it.
        refused(&token, "1");

        // Opening a vault drops what was chosen before, also for a page that still says "1".
        let token = destinations.offer(PathBuf::from("/Backups/Work"), "1");
        destinations.forget();
        refused(&token, "1");

        // The same vault throughout: the choice holds.
        let token = destinations.offer(PathBuf::from("/Backups/Home"), "2");
        assert_eq!(
            place(&destinations, &token, "2").unwrap(),
            Path::new("/Backups/Home")
        );
    }

    #[test]
    fn the_save_dialog_opens_with_one_file_name_whatever_was_suggested() {
        assert_eq!(
            suggested("Vault backup 2026-01-02 0304", false),
            "Vault backup 2026-01-02 0304"
        );
        assert_eq!(
            suggested("Vault backup.mosaic-backup.age", true),
            "Vault backup.mosaic-backup.age"
        );
        // An encrypted bundle always gets the extension the core asks for, once.
        assert_eq!(suggested("Vault", true), "Vault.mosaic-backup.age");
        assert_eq!(suggested("Vault.mosaic-backup.age", false), "Vault");
        // No folder, no parent, no hidden file, no control characters.
        assert_eq!(
            suggested("../../Library/LaunchAgents/x", false),
            "-..-Library-LaunchAgents-x"
        );
        assert_eq!(
            suggested("/etc/passwd", true),
            "-etc-passwd.mosaic-backup.age"
        );
        assert_eq!(suggested("C:\\Users\\x", false), "C--Users-x");
        assert_eq!(suggested(".hidden", false), "hidden");
        assert_eq!(suggested("a\nb\u{0}c", false), "a b c");
        for empty in ["", "   ", "...", ".mosaic-backup.age"] {
            assert_eq!(suggested(empty, false), "Mosaic backup");
            assert_eq!(suggested(empty, true), "Mosaic backup.mosaic-backup.age");
        }
        let long = suggested(&"é".repeat(500), true);
        assert_eq!(
            long.chars().count(),
            LONGEST_NAME + ENCRYPTED_EXTENSION.len()
        );
        for name in ["../x", "a/b", ".x", "x", ""] {
            let name = suggested(name, true);
            assert_eq!(Path::new(&name).file_name().unwrap().to_str(), Some(&*name));
            assert!(!name.starts_with('.'));
        }
    }

    #[test]
    fn refusals_name_the_problem_and_never_the_passphrase() {
        let temp = tempfile::tempdir().unwrap();
        let (vault, support) = vault(temp.path());
        let secret = |text: &str| Some(Passphrase::new(text.into()));
        let refused = |destination: &Path, passphrase: Option<Passphrase>| {
            let error = create(&vault, destination, &support, false, passphrase).unwrap_err();
            let shown = format!("{error} {error:?} {}", serde_json::json!(error));
            assert!(!shown.contains(PASSPHRASE) && !shown.contains("elevenchars"));
            shown
        };
        let file = temp.path().join("Backup.mosaic-backup.age");
        assert!(refused(&file, secret("elevenchars")).contains("at least 12 characters"));
        assert!(refused(&temp.path().join("Backup"), secret(PASSPHRASE)).contains(".age"));
        assert!(refused(&vault.join("in.age"), secret(PASSPHRASE)).contains("outside"));
        assert!(refused(Path::new("relative.age"), secret(PASSPHRASE)).contains("save dialog"));
        fs::write(&file, "already here").unwrap();
        assert!(refused(&file, secret(PASSPHRASE)).contains("already exists"));
        assert_eq!(fs::read(&file).unwrap(), b"already here");
    }
}
