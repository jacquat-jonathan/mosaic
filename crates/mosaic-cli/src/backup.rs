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
use std::time::Duration;

/// How long a command whose operation failed after a stop waits for the stop to end the process.
const STOP_WAIT: Duration = Duration::from_secs(10);

pub(crate) fn run(
    action: &BackupCmd,
    vault: Option<PathBuf>,
    support: &Path,
    json: bool,
) -> Result<()> {
    let result = run_action(action, vault, support, json);
    if result.is_err() && backup::stop_requested() == Some(backup::Stopped::Unfinished) {
        // The stop removed the staging, so the operation failed, and the watcher is reporting
        // the stop and ending the process with the signal's status: that is what the caller
        // must see, not this error and status 1. Never longer than this, should it not.
        std::thread::sleep(STOP_WAIT);
    }
    result
}

fn run_action(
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
                remove_staging_when_stopped();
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
            remove_staging_when_stopped();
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
            remove_staging_when_stopped();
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

/// From here on the command may have unencrypted staging on disk (a copy of the vault being
/// bundled, or of a bundle being unpacked). Ctrl-C, a request to terminate or the terminal
/// closing would end the process where it stands and leave that copy behind, so each is taken
/// here instead: the staging is removed, then the command ends with the status a shell expects
/// for that signal. Called once the passphrase has been read, so the prompt is interrupted as
/// before. Without it (the watcher could not be set up) the command works as it did.
fn remove_staging_when_stopped() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_io()
            .build()
        else {
            return;
        };
        // Registered before this returns, so no signal can arrive between the first staged file
        // and the watcher: from now on these three no longer end the process by themselves.
        let registered = {
            let _runtime = runtime.enter();
            (
                signal(SignalKind::interrupt()),
                signal(SignalKind::terminate()),
                signal(SignalKind::hangup()),
            )
        };
        let (Ok(mut interrupt), Ok(mut terminate), Ok(mut hangup)) = registered else {
            return;
        };
        std::thread::spawn(move || {
            // 128 + the signal's number, as a shell reports a command ended by it.
            let status = runtime.block_on(async {
                tokio::select! {
                    _ = interrupt.recv() => 130,
                    _ = terminate.recv() => 143,
                    _ = hangup.recv() => 129,
                }
            });
            if backup::remove_staging() == backup::Stopped::Finished {
                // Asked to stop when the bundle or the vault already had its name: it is
                // complete, nothing of it was removed, and the command ends by itself with its
                // report and its own status.
                return;
            }
            eprintln!(
                "mosaic: stopped before it finished; its unencrypted working copy was removed"
            );
            std::process::exit(status);
        });
    }
}

/// The passphrase, from the one place the options name; without one, typed on the terminal (twice
/// for a new bundle, where a typo would lock the backup for good).
fn passphrase(file: Option<&Path>, stdin: bool, new: bool) -> Result<Passphrase> {
    if let Some(path) = file {
        return from_file(path);
    }
    if stdin {
        // A terminal would show every character typed, and keep it in its scrollback.
        if std::io::stdin().is_terminal() {
            bail!(
                "--passphrase-stdin reads the passphrase from a pipe or a file, and this is a terminal, which would show it as you type. Leave the option out to be asked for the passphrase without it being shown."
            );
        }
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
