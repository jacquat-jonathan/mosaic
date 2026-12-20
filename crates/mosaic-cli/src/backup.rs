//! `mosaic backup`: recovery bundles, plain or sealed with a passphrase.
//!
//! The passphrase of an encrypted bundle comes from the terminal (typed, not shown), from a file
//! only its owner can read, or from standard input. It is never an argument or an environment
//! variable, where other processes and the shell's history would see it, and never printed.
use crate::{BackupCmd, print, vault_path};
use anyhow::{Context, Result, bail};
use mosaic_core::backup::{self, BackupOptions, MIN_PASSPHRASE_CHARS, Passphrase};
use std::io::IsTerminal;
use std::path::{Path, PathBuf};

pub(crate) fn run(
    action: &BackupCmd,
    vault: Option<PathBuf>,
    support: &Path,
    json: bool,
) -> Result<()> {
    match action {
        BackupCmd::Create {
            destination,
            include_private_state,
            encrypt,
            passphrase_file,
            passphrase_stdin,
        } => {
            let root = vault_path(vault)?;
            let options = BackupOptions {
                include_private_state: *include_private_state,
            };
            if !*encrypt {
                let result = backup::create(&root, destination, support, options)?;
                return print(json, &result, |m| {
                    format!(
                        "Created unencrypted backup: {} files.\n{}",
                        m.files.len(),
                        m.warnings.join("\n")
                    )
                });
            }
            let passphrase = passphrase(passphrase_file.as_deref(), *passphrase_stdin, true)?;
            let result =
                backup::create_encrypted(&root, destination, support, options, &passphrase)?;
            drop(passphrase);
            print(json, &result, |m| {
                format!(
                    "Created encrypted backup: {} files.\n{}\nKeep the passphrase: without it nobody can open this backup, and Mosaic keeps no copy.",
                    m.files.len(),
                    m.warnings.join("\n")
                )
            })
        }
        BackupCmd::Restore {
            bundle,
            destination,
            apply,
            include_private_state,
            passphrase_file,
            passphrase_stdin,
        } => {
            // By what the bundle is, not by its name. A plain bundle needs no passphrase, so the
            // options are left unread for one.
            let passphrase = if backup::is_encrypted(bundle)? {
                Some(passphrase(
                    passphrase_file.as_deref(),
                    *passphrase_stdin,
                    false,
                )?)
            } else {
                None
            };
            if *apply {
                let result = match &passphrase {
                    Some(passphrase) => backup::restore_encrypted(
                        bundle,
                        destination,
                        support,
                        *include_private_state,
                        passphrase,
                    ),
                    None => backup::restore(bundle, destination, support, *include_private_state),
                }?;
                drop(passphrase);
                print(json, &result, |r| {
                    format!(
                        "Restored new vault: {}\n{}",
                        r.destination.display(),
                        r.warnings.join("\n")
                    )
                })
            } else {
                let preview = match &passphrase {
                    Some(passphrase) => backup::preview_encrypted(bundle, destination, passphrase),
                    None => backup::preview(bundle, destination),
                }?;
                drop(passphrase);
                print(json, &preview, |p| {
                    format!(
                        "Dry run: {} files, {} bytes. Can restore: {}.\n{}\n{}\nUse --apply to create the new vault; private state requires --include-private-state.",
                        p.files,
                        p.bytes,
                        p.can_restore,
                        p.conflicts.join("\n"),
                        p.warnings.join("\n")
                    )
                })
            }
        }
    }
}

/// The passphrase, from the one place the options name; without one, typed on the terminal (twice
/// for a new bundle, where a typo would lock the backup for good).
fn passphrase(file: Option<&Path>, stdin: bool, new: bool) -> Result<Passphrase> {
    if let Some(path) = file {
        return from_file(path);
    }
    if stdin {
        return Ok(Passphrase::read_from(std::io::stdin().lock())?);
    }
    if !std::io::stdin().is_terminal() {
        bail!(
            "an encrypted backup needs its passphrase: run this in a terminal to type it, or give --passphrase-file <path> or --passphrase-stdin"
        );
    }
    if !new {
        return ask("Passphrase of the backup: ");
    }
    eprintln!(
        "There is no way to open an encrypted backup without its passphrase: Mosaic keeps no copy and cannot reset it."
    );
    let first = ask(&format!(
        "Passphrase for the new backup (at least {MIN_PASSPHRASE_CHARS} characters): "
    ))?;
    first.check_new()?;
    if !first.matches(&ask("The same passphrase again: ")?) {
        bail!("the two passphrases differ; nothing was created");
    }
    Ok(first)
}

/// One line typed on the terminal, not shown.
fn ask(prompt: &str) -> Result<Passphrase> {
    let typed = rpassword::prompt_password(prompt).context("reading the passphrase")?;
    Ok(Passphrase::new(typed))
}

fn from_file(path: &Path) -> Result<Passphrase> {
    let shown = path.display();
    let file = std::fs::File::open(path).with_context(|| format!("passphrase file {shown}"))?;
    let meta = file
        .metadata()
        .with_context(|| format!("passphrase file {shown}"))?;
    if !meta.is_file() {
        bail!("passphrase file {shown} is not a regular file");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            bail!(
                "passphrase file {shown} can be read by other users; make it yours alone first: chmod 600 {shown}"
            );
        }
    }
    Ok(Passphrase::read_from(file)?)
}
