//! The folders a backup or restore works in before anything gets its name.
//!
//! They hold the vault's content unencrypted. Each is removed when its operation ends; the ones
//! that hold what an encrypted bundle protects, or sit in the shared temporary folder, are made
//! for their owner alone. A process that is told to stop before an operation ended (Ctrl-C in
//! `mosaic backup`) removes them first with [`remove_staging`]. What a crash, a power loss or
//! `kill -9` left in the temporary folder is removed by a later backup once it is old enough that
//! no running backup can own it ([`sweep_stale`]).
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, SystemTime},
};

/// How every staging folder of a backup is named; in the temporary folder, nothing else is.
pub(super) const BACKUP_PREFIX: &str = ".mosaic-backup-";
/// The copies of a bundle's databases that validation reads: named so a leftover is swept too.
pub(super) const BACKUP_CHECK_PREFIX: &str = ".mosaic-backup-check-";
/// The staging of a restore, beside the vault it becomes.
pub(super) const RESTORE_PREFIX: &str = ".mosaic-restore-";
/// How long a staging folder in the temporary folder is left alone: far longer than a backup
/// takes, so one that is still being written is never taken for a leftover.
pub(super) const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// A folder being filled by another thread can gain a file while it is removed: tried again.
const REMOVE_ATTEMPTS: usize = 20;

/// What is staged right now, by path.
#[derive(Default)]
pub(super) struct Live(Mutex<Vec<PathBuf>>);

/// Everything staged by the backups and restores running in this process.
static LIVE: Live = Live(Mutex::new(Vec::new()));

impl Live {
    fn paths(&self) -> std::sync::MutexGuard<'_, Vec<PathBuf>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn forget(&self, path: &Path) {
        let mut paths = self.paths();
        if let Some(at) = paths.iter().position(|p| p == path) {
            paths.swap_remove(at);
        }
    }

    /// Removes everything staged, while the operations that staged it may still be running.
    pub(super) fn remove_all(&self) {
        let paths = self.paths().clone();
        for path in &paths {
            for _ in 0..REMOVE_ATTEMPTS {
                let removed = match fs::symlink_metadata(path) {
                    Err(_) => break,
                    Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
                    Ok(_) => fs::remove_file(path),
                };
                if removed.is_ok() && fs::symlink_metadata(path).is_err() {
                    break;
                }
            }
        }
    }
}

/// Keeps a path among what [`remove_staging`] removes, until dropped.
pub(super) struct Watched<'a> {
    live: &'a Live,
    path: PathBuf,
}

impl Drop for Watched<'_> {
    fn drop(&mut self) {
        self.live.forget(&self.path);
    }
}

/// Has [`remove_staging`] remove `path` (an unfinished file) for as long as the result lives.
pub(super) fn watch(path: &Path) -> Watched<'static> {
    watch_in(&LIVE, path)
}

fn watch_in<'a>(live: &'a Live, path: &Path) -> Watched<'a> {
    live.paths().push(path.to_owned());
    Watched {
        live,
        path: path.to_owned(),
    }
}

/// A staging folder: removed when dropped, and by [`remove_staging`] before that.
pub(super) struct Staging<'a> {
    // In this order: the folder is removed, then it is forgotten. The other way round, a process
    // stopped between the two would leave a folder nobody knows about.
    dir: tempfile::TempDir,
    _watched: Watched<'a>,
}

impl Staging<'static> {
    /// A new folder whose name starts with `prefix`, in `parent` or, without one, in the
    /// temporary folder. `private`: for its owner alone, whatever the umask and wherever it is.
    /// Folders that become what the operation publishes (a bundle, a vault) are not: they keep
    /// the permissions a new folder gets.
    pub(super) fn new(prefix: &str, parent: Option<&Path>, private: bool) -> io::Result<Self> {
        Self::new_in(&LIVE, prefix, parent, private)
    }
}

impl<'a> Staging<'a> {
    fn new_in(
        live: &'a Live,
        prefix: &str,
        parent: Option<&Path>,
        private: bool,
    ) -> io::Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(prefix);
        #[cfg(unix)]
        if private {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let dir = match parent {
            Some(parent) => builder.tempdir_in(parent),
            None => builder.tempdir(),
        }?;
        let watched = watch_in(live, dir.path());
        Ok(Self {
            dir,
            _watched: watched,
        })
    }

    pub(super) fn path(&self) -> &Path {
        self.dir.path()
    }
}

/// Removes the unencrypted staging folders and unfinished files of every backup and restore
/// running in this process. For a process about to end without letting them finish: `mosaic
/// backup` calls it when it is interrupted or asked to terminate, then exits. The operations
/// themselves are not stopped, so the caller must end the process right after.
pub fn remove_staging() {
    LIVE.remove_all();
}

/// Removes the staging folders earlier backups left in the temporary folder (a crash, a power
/// loss, `kill -9`): folders named like one, owned by the owner of `ours` (a folder this run just
/// made), that nothing has added to for [`STALE_AFTER`]. Best effort: what can't be read or
/// removed is left for the next run.
pub(super) fn sweep_stale(ours: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let Ok(meta) = fs::symlink_metadata(ours) {
            let live = LIVE.paths().clone();
            sweep_in(&std::env::temp_dir(), meta.uid(), SystemTime::now(), &live);
        }
    }
    #[cfg(not(unix))]
    let _ = ours;
}

/// [`sweep_stale`] of `dir` for the user `uid` at the time `now`, leaving `live` alone. Returns
/// what it removed.
#[cfg(unix)]
fn sweep_in(dir: &Path, uid: u32, now: SystemTime, live: &[PathBuf]) -> Vec<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    let mut removed = Vec::new();
    let Ok(entries) = fs::read_dir(dir) else {
        return removed;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let named = entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(BACKUP_PREFIX));
        // Not through a link: only a real folder of this user is a leftover of theirs.
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let old = meta
            .modified()
            .ok()
            .and_then(|changed| now.duration_since(changed).ok())
            .is_some_and(|age| age > STALE_AFTER);
        if named
            && meta.is_dir()
            && meta.uid() == uid
            && old
            && !live.contains(&path)
            && fs::remove_dir_all(&path).is_ok()
        {
            removed.push(path);
        }
    }
    removed
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn a_private_staging_folder_is_its_owners_alone_and_goes_with_its_operation() {
        let live = Live::default();
        let temp = tempfile::tempdir().unwrap();
        // A parent anyone may read, as the shared temporary folder of a Linux machine is.
        fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o755)).unwrap();
        let private = Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), true).unwrap();
        assert_eq!(mode(private.path()), 0o700);
        let name = private.path().file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with(BACKUP_PREFIX), "{name}");
        // What becomes a published bundle or vault keeps what a new folder gets.
        let published =
            Staging::new_in(&live, ".mosaic-restore-", Some(temp.path()), false).unwrap();
        let ordinary = temp.path().join("ordinary");
        fs::create_dir(&ordinary).unwrap();
        assert_eq!(mode(published.path()), mode(&ordinary));

        let (first, second) = (private.path().to_owned(), published.path().to_owned());
        assert_eq!(*live.paths(), [first.clone(), second.clone()]);
        fs::write(first.join("Note.md"), "plaintext").unwrap();
        drop(private);
        assert!(!first.exists(), "removed when its operation ends");
        assert_eq!(*live.paths(), std::slice::from_ref(&second));
        drop(published);
        assert!(!second.exists() && live.paths().is_empty());
    }

    #[test]
    fn a_process_told_to_stop_removes_what_is_staged_while_it_is_still_in_use() {
        let live = Live::default();
        let temp = tempfile::tempdir().unwrap();
        let stage = Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), true).unwrap();
        fs::create_dir_all(stage.path().join("bundle/content/Folder")).unwrap();
        fs::write(
            stage.path().join("bundle/content/Folder/Note.md"),
            "plaintext",
        )
        .unwrap();
        let partial = temp.path().join(".mosaic-backup-x.partial");
        fs::write(&partial, "sealed so far").unwrap();
        let watched = watch_in(&live, &partial);
        // Finished and forgotten: no longer this process's to remove.
        let finished = temp.path().join("finished.mosaic-backup.age");
        fs::write(&finished, "sealed").unwrap();
        drop(watch_in(&live, &finished));
        let bystander = temp.path().join("Other.md");
        fs::write(&bystander, "not staging").unwrap();

        live.remove_all();
        assert!(!stage.path().exists(), "the unencrypted staging is gone");
        assert!(!partial.exists(), "so is the unfinished file");
        assert!(finished.exists() && bystander.exists());
        // The operations end afterwards (or never, when the process exits): neither minds.
        live.remove_all();
        drop(watched);
        drop(stage);
        assert!(live.paths().is_empty());
    }

    /// Makes `path` look last changed `age` ago.
    fn aged(path: &Path, now: SystemTime, age: Duration) {
        fs::File::open(path)
            .unwrap()
            .set_modified(now - age)
            .unwrap();
    }

    #[test]
    fn a_later_backup_removes_only_this_users_old_staging_folders() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let uid = fs::metadata(dir).unwrap().uid();
        let now = SystemTime::now();
        let (hour, day) = (Duration::from_secs(3600), STALE_AFTER);
        let folder = |name: &str, age: Duration| {
            let path = dir.join(name);
            fs::create_dir_all(path.join("bundle/content")).unwrap();
            fs::write(path.join("bundle/content/Note.md"), "plaintext").unwrap();
            aged(&path, now, age);
            path
        };
        let left_behind = folder(".mosaic-backup-crashed", day + hour);
        let checked = folder(".mosaic-backup-check-crashed", day * 30);
        let running = folder(".mosaic-backup-running", hour);
        let just_under = folder(".mosaic-backup-almost", day - hour);
        let still_live = folder(".mosaic-backup-thisrun", day * 2);
        let other_name = folder(".mosaic-restore-old", day * 2);
        let no_prefix = folder("mosaic-backup-old", day * 2);
        // A file and a link named like one are not staging folders; the link's target stays.
        let file = dir.join(".mosaic-backup-file");
        fs::write(&file, "a file").unwrap();
        aged(&file, now, day * 2);
        let target = folder("elsewhere", day * 2);
        let link = dir.join(".mosaic-backup-link");
        std::os::unix::fs::symlink(&target, &link).unwrap();

        // Another user's leftovers are theirs to remove.
        assert!(sweep_in(dir, uid + 1, now, &[]).is_empty());
        assert!(left_behind.exists() && checked.exists());

        let mut removed = sweep_in(dir, uid, now, std::slice::from_ref(&still_live));
        removed.sort();
        assert_eq!(removed, [checked.clone(), left_behind.clone()]);
        assert!(!left_behind.exists() && !checked.exists());
        for kept in [
            &running,
            &just_under,
            &still_live,
            &other_name,
            &no_prefix,
            &file,
            &target,
        ] {
            assert!(kept.exists(), "{}", kept.display());
        }
        assert!(fs::symlink_metadata(&link).is_ok());
        assert_eq!(
            fs::read(target.join("bundle/content/Note.md")).unwrap(),
            b"plaintext"
        );
        // A folder that is not there is nothing to sweep.
        assert!(sweep_in(&dir.join("missing"), uid, now, &[]).is_empty());
    }
}
