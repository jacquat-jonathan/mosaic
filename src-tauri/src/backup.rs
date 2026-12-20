//! "Back up this vault" (Settings › Vault folders): a recovery bundle of the open vault, written
//! where the person chose in a save dialog. Optionally sealed with a passphrase, which arrives once
//! as this command's argument, is moved straight into a type that wipes itself, and is kept, logged
//! and returned nowhere. Restoring a bundle makes a new vault and stays with `mosaic backup restore`.

use crate::{AppState, CmdResult};
use mosaic_core::Error;
use mosaic_core::backup::{self, BackupOptions, Passphrase};
use std::path::Path;
use tauri::State;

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

/// Backs up the open vault to `destination`, which must not exist yet. With a `passphrase` the
/// bundle is one encrypted file; without, an unencrypted folder.
#[tauri::command(async)]
#[specta::specta]
pub(crate) fn backup_create(
    state: State<AppState>,
    destination: String,
    include_private_state: bool,
    passphrase: Option<String>,
    generation: String,
) -> CmdResult<BackupCreated> {
    // First of all, so that no early return below leaves the text behind in an ordinary String.
    let passphrase = passphrase.map(Passphrase::new);
    let workspace = state.get_for(&generation)?;
    let support = mosaic_core::settings::app_support_dir()
        .ok_or_else(|| Error::Unavailable("Mosaic's settings folder can't be found.".into()))?;
    create(
        workspace.vault.root(),
        Path::new(&destination),
        &support,
        include_private_state,
        passphrase,
    )
}

fn create(
    root: &Path,
    destination: &Path,
    support: &Path,
    include_private_state: bool,
    passphrase: Option<Passphrase>,
) -> CmdResult<BackupCreated> {
    if !destination.is_absolute() {
        return Err(Error::Invalid(
            "choose where to save the backup with the save dialog".into(),
        ));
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
