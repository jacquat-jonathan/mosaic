//! The folders a backup or restore works in before anything gets its name.
//!
//! They hold the vault's content unencrypted. Each is removed when its operation ends; the ones
//! that hold what an encrypted bundle protects, or sit in the shared temporary folder, are made
//! for their owner alone. A process that is told to stop before an operation ended (Ctrl-C in
//! `mosaic backup`) removes them first with [`remove_staging`]. What a crash, a power loss or
//! `kill -9` left in the temporary folder is removed by a later backup once it is old and no
//! running process holds it ([`sweep_stale`]).
//!
//! Stopping and finishing exclude each other. One lock covers the whole removal and every step
//! that gives staged work its final name ([`publish`]): a folder is removed whole or published
//! whole, never half of each, and once the removal began nothing is staged or published any more.
//! Inside a staging folder directories are made one level at a time ([`create_dirs`], never
//! `create_dir_all` from above it), so a folder that was removed cannot come back under the thread
//! that was still filling it.
use crate::{Error, Result};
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
/// How long a staging folder in the temporary folder is left alone whoever holds it: a second
/// guard beside the lock a running backup keeps on its folders.
pub(super) const STALE_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// A folder being filled by another thread can gain a file while it is removed: tried again,
/// with a short pause between attempts so that thread can get to its next (failing) step. At
/// most about a fifth of a second per folder.
const REMOVE_ATTEMPTS: usize = 20;
const REMOVE_PAUSE: Duration = Duration::from_millis(10);

/// What a process that was told to stop found ([`remove_staging`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stopped {
    /// An operation had not finished. Its staging is gone and it can publish nothing any more:
    /// the process must end now, and report that it was stopped.
    Unfinished,
    /// The operation had already given its result its final name: the bundle or the vault is
    /// complete, and the process may end by itself as if nobody had asked.
    Finished,
}

#[derive(Default)]
struct State {
    /// What is staged right now, by path.
    paths: Vec<PathBuf>,
    /// The process was told to stop: nothing is staged or published from here on.
    stopping: bool,
    /// The operation's result has its final name. Staging something new starts another operation.
    finished: bool,
}

impl State {
    fn forget(&mut self, path: &Path) {
        if let Some(at) = self.paths.iter().position(|p| p == path) {
            self.paths.swap_remove(at);
        }
    }
}

/// The staging of the backups and restores running in a process.
pub(super) struct Live {
    state: Mutex<State>,
    /// How many stops found the lock held and waited for it: what a test sees of a stop that
    /// arrived in the middle of a step.
    #[cfg(test)]
    waited: std::sync::atomic::AtomicUsize,
}

impl Default for Live {
    fn default() -> Self {
        Live {
            state: Mutex::new(State::default()),
            #[cfg(test)]
            waited: Default::default(),
        }
    }
}

/// Everything staged by the backups and restores running in this process.
static LIVE: Live = Live {
    state: Mutex::new(State {
        paths: Vec::new(),
        stopping: false,
        finished: false,
    }),
    #[cfg(test)]
    waited: std::sync::atomic::AtomicUsize::new(0),
};

fn stopped() -> io::Error {
    io::Error::other("stopped before it finished")
}

impl Live {
    fn state(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// [`Live::state`] for a stop, counting in tests whether it had to wait for the lock.
    fn state_for_stop(&self) -> std::sync::MutexGuard<'_, State> {
        #[cfg(test)]
        if let Err(std::sync::TryLockError::WouldBlock) = self.state.try_lock() {
            self.waited
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        self.state()
    }

    #[cfg(test)]
    fn paths(&self) -> Vec<PathBuf> {
        self.state().paths.clone()
    }

    /// Notes `path` as staged. Refused once the process is stopping: the caller removes what it
    /// just made, as it does for any other failure.
    fn stage(&self, path: &Path, begins: bool) -> io::Result<()> {
        let mut state = self.state();
        if state.stopping {
            return Err(stopped());
        }
        if begins {
            state.finished = false;
        }
        state.paths.push(path.to_owned());
        Ok(())
    }

    /// Removes everything staged, while the operations that staged it may still be running. The
    /// lock is held from the first removal to the last, so no operation publishes or forgets a
    /// folder that is being removed, and none stages or publishes afterwards.
    pub(super) fn remove_all(&self) -> Stopped {
        let mut state = self.state_for_stop();
        state.stopping = true;
        for path in &state.paths {
            for attempt in 0..REMOVE_ATTEMPTS {
                if attempt > 0 {
                    std::thread::sleep(REMOVE_PAUSE);
                }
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
        if state.finished {
            Stopped::Finished
        } else {
            Stopped::Unfinished
        }
    }

    /// What [`Live::remove_all`] found, once it has been called: see [`stop_requested`].
    fn stop_requested(&self) -> Option<Stopped> {
        let state = self.state();
        state.stopping.then_some(if state.finished {
            Stopped::Finished
        } else {
            Stopped::Unfinished
        })
    }

    /// Runs `publish`, which gives the staged `paths` their final names, unless the process is
    /// stopping. Under the lock: a stop that arrives meanwhile waits and then finds them
    /// published (they are no longer staging, and stay), and one that came first has removed
    /// them and `publish` never runs. `last`: this completes the operation.
    fn publish<T>(
        &self,
        paths: &[&Path],
        last: bool,
        publish: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let mut state = self.state();
        if state.stopping {
            return Err(Error::Invalid(stopped().to_string()));
        }
        let done = publish()?;
        for path in paths {
            state.forget(path);
        }
        state.finished |= last;
        Ok(done)
    }
}

/// Keeps a path among what [`remove_staging`] removes, until dropped.
pub(super) struct Watched<'a> {
    live: &'a Live,
    path: PathBuf,
}

impl Drop for Watched<'_> {
    fn drop(&mut self) {
        self.live.state().forget(&self.path);
    }
}

/// Has [`remove_staging`] remove `path` (an unfinished file) for as long as the result lives.
/// Refused when the process is already stopping.
pub(super) fn watch(path: &Path) -> io::Result<Watched<'static>> {
    watch_in(&LIVE, path, false)
}

fn watch_in<'a>(live: &'a Live, path: &Path, begins: bool) -> io::Result<Watched<'a>> {
    live.stage(path, begins)?;
    Ok(Watched {
        live,
        path: path.to_owned(),
    })
}

/// [`Live::publish`] for this process: see there.
pub(super) fn publish<T>(
    paths: &[&Path],
    last: bool,
    publish: impl FnOnce() -> Result<T>,
) -> Result<T> {
    LIVE.publish(paths, last, publish)
}

/// A staging folder: removed when dropped, and by [`remove_staging`] before that.
pub(super) struct Staging<'a> {
    // In this order: the folder is removed, then it is forgotten. The other way round, a process
    // stopped between the two would leave a folder nobody knows about.
    dir: tempfile::TempDir,
    _watched: Watched<'a>,
    /// Open and locked for as long as the operation runs: how another process's sweep knows the
    /// folder is in use, however long the backup takes and whether or not the Mac slept
    /// meanwhile. The system drops the lock when the process ends, however it ends.
    _held: Option<fs::File>,
}

impl Staging<'static> {
    /// A new folder whose name starts with `prefix`, in `parent` or, without one, in the
    /// temporary folder. `private`: for its owner alone, whatever the umask and wherever it is.
    /// A private folder that becomes what the operation publishes (a restored vault) is given a
    /// new folder's permissions at that moment ([`Staging::make_ordinary`]).
    pub(super) fn new(prefix: &str, parent: Option<&Path>, private: bool) -> io::Result<Self> {
        Self::new_in(&LIVE, prefix, parent, private)
    }
}

impl<'a> Staging<'a> {
    pub(super) fn new_in(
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
        // Refused when the process is stopping: `dir` is removed again as it goes out of scope.
        let watched = watch_in(live, dir.path(), true)?;
        Ok(Self {
            _held: held(dir.path()),
            dir,
            _watched: watched,
        })
    }

    pub(super) fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Gives a private folder the permissions a new folder gets where it is, for the moment it
    /// becomes what the operation publishes: a restored vault is as readable as one made by hand.
    pub(super) fn make_ordinary(&self) -> io::Result<()> {
        let parent = self.path().parent().unwrap_or(Path::new("."));
        let probe = tempfile::Builder::new()
            .prefix(".mosaic-new-")
            .tempdir_in(parent)?;
        let ordinary = fs::metadata(probe.path())?.permissions();
        fs::set_permissions(self.path(), ordinary)
    }
}

/// `dir` opened and locked, or nothing where folders can't be locked (then nothing is swept there
/// either: see [`sweep_in`]).
fn held(dir: &Path) -> Option<fs::File> {
    #[cfg(unix)]
    {
        let file = fs::File::open(dir).ok()?;
        file.try_lock().ok()?;
        Some(file)
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

/// `fs::create_dir_all(dir)` for a folder inside the staging folder `root`, without ever making
/// `root`: when a stopped process has removed the staging, this fails instead of bringing it back
/// (with a new folder's permissions) for one more unencrypted file.
pub(super) fn create_dirs(root: &Path, dir: &Path) -> io::Result<()> {
    let inside = dir
        .strip_prefix(root)
        .map_err(|_| io::Error::other("not inside the staging folder"))?;
    let mut at = root.to_owned();
    for part in inside.components() {
        at.push(part);
        match fs::create_dir(&at) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists && at.is_dir() => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// Removes the unencrypted staging folders and unfinished files of every backup and restore
/// running in this process, and keeps them from staging or publishing anything more. For a
/// process about to end without letting them finish: `mosaic backup` calls it when it is
/// interrupted or asked to terminate. [`Stopped::Unfinished`]: the operations themselves are not
/// stopped, so the caller must end the process right after. [`Stopped::Finished`]: the result was
/// already complete under its final name and is left alone.
pub fn remove_staging() -> Stopped {
    LIVE.remove_all()
}

/// Whether this process was told to stop ([`remove_staging`]) and what that found, or `None`
/// before. Waits for a removal in progress to end. An operation that fails once the answer is
/// [`Stopped::Unfinished`] may have failed only because its staging was removed: the process is
/// ending for the stop, and the error is not the news.
pub fn stop_requested() -> Option<Stopped> {
    LIVE.stop_requested()
}

/// Removes the staging folders earlier backups left in the temporary folder (a crash, a power
/// loss, `kill -9`): folders named like one, owned by the user this process runs as, last changed
/// more than [`STALE_AFTER`] ago, that no running process holds locked. Best effort: what can't
/// be read, locked or removed is left for the next run.
pub(super) fn sweep_stale() {
    #[cfg(unix)]
    {
        let live = LIVE.state().paths.clone();
        // The user this process acts as, not the owner of a folder it made: a disk that ignores
        // ownership reports every file as somebody else's.
        let uid = unsafe { libc::geteuid() };
        sweep_in(&std::env::temp_dir(), uid, SystemTime::now(), &live);
    }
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
        if !(named && meta.is_dir() && meta.uid() == uid && old && !live.contains(&path)) {
            continue;
        }
        // A backup keeps its folders locked while it runs, in any process. The folder's own date
        // says little: it is set when the first entries are made, and a backup of a large vault,
        // or one that slept with the Mac, can be older than a day and still at work.
        let free = fs::File::open(&path).is_ok_and(|folder| folder.try_lock().is_ok());
        if free && fs::remove_dir_all(&path).is_ok() {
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
        assert_eq!(live.paths(), [first.clone(), second.clone()]);
        fs::write(first.join("Note.md"), "plaintext").unwrap();
        drop(private);
        assert!(!first.exists(), "removed when its operation ends");
        assert_eq!(live.paths(), std::slice::from_ref(&second));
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
        let watched = watch_in(&live, &partial, false).unwrap();
        // Finished and forgotten: no longer this process's to remove.
        let finished = temp.path().join("finished.mosaic-backup.age");
        fs::write(&finished, "sealed").unwrap();
        drop(watch_in(&live, &finished, false).unwrap());
        let bystander = temp.path().join("Other.md");
        fs::write(&bystander, "not staging").unwrap();

        assert_eq!(live.remove_all(), Stopped::Unfinished);
        assert!(!stage.path().exists(), "the unencrypted staging is gone");
        assert!(!partial.exists(), "so is the unfinished file");
        assert!(finished.exists() && bystander.exists());

        // The thread that was filling the staging is still running. Nothing it does brings the
        // folder back: not a folder inside it, not a file, not a new staging folder.
        let inside = stage.path().join("bundle/content/Later");
        assert!(create_dirs(stage.path(), &inside).is_err());
        assert!(fs::write(stage.path().join("Late.md"), "plaintext").is_err());
        assert!(!stage.path().exists(), "and the folder did not come back");
        assert!(Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), true).is_err());
        assert!(watch_in(&live, &partial, false).is_err());
        let left: Vec<_> = fs::read_dir(temp.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left.len(), 2, "only the two bystanders: {left:?}");

        // The operations end afterwards (or never, when the process exits): neither minds.
        assert_eq!(live.remove_all(), Stopped::Unfinished);
        drop(watched);
        drop(stage);
        assert!(live.paths().is_empty());
    }

    #[test]
    fn folders_inside_staging_are_made_without_ever_making_the_staging_folder() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("stage");
        fs::create_dir(&root).unwrap();
        create_dirs(&root, &root.join("a/b/c")).unwrap();
        // Again, and beside what is there.
        create_dirs(&root, &root.join("a/b/c")).unwrap();
        create_dirs(&root, &root.join("a/d")).unwrap();
        create_dirs(&root, &root).unwrap();
        assert!(root.join("a/b/c").is_dir() && root.join("a/d").is_dir());
        // A file in the way is not a folder, and a path elsewhere is not this staging's.
        fs::write(root.join("file"), "x").unwrap();
        assert!(create_dirs(&root, &root.join("file/under")).is_err());
        assert!(create_dirs(&root, &temp.path().join("elsewhere/x")).is_err());
        assert!(!temp.path().join("elsewhere").exists());

        fs::remove_dir_all(&root).unwrap();
        assert!(create_dirs(&root, &root.join("a/b")).is_err());
        assert!(!root.exists(), "a removed staging folder stays removed");
    }

    #[test]
    fn a_stop_that_comes_first_removes_the_staging_and_nothing_is_published() {
        let live = Live::default();
        let temp = tempfile::tempdir().unwrap();
        let stage = Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), false).unwrap();
        fs::write(stage.path().join("manifest.json"), "{}").unwrap();
        let destination = temp.path().join("Backup");

        assert_eq!(live.remove_all(), Stopped::Unfinished);
        let mut ran = false;
        let refused = live.publish(&[stage.path()], true, || {
            ran = true;
            fs::rename(stage.path(), &destination).map_err(|e| Error::Invalid(e.to_string()))
        });
        assert!(refused.is_err());
        assert!(
            !ran,
            "the publishing step never runs once the process is stopping"
        );
        assert!(!destination.exists() && !stage.path().exists());
        // Still unfinished however often it is asked.
        assert_eq!(live.remove_all(), Stopped::Unfinished);
    }

    /// The other order, with the stop arriving in the middle of the publishing step: it waits,
    /// then leaves the published folder whole and says the operation had finished.
    #[test]
    fn a_stop_that_arrives_while_the_result_is_published_waits_and_leaves_it_whole() {
        use std::sync::{Arc, atomic::AtomicBool, atomic::Ordering, mpsc};
        let live = Arc::new(Live::default());
        let temp = tempfile::tempdir().unwrap();
        let stage = Staging::new_in(&live, RESTORE_PREFIX, Some(temp.path()), true).unwrap();
        fs::create_dir(stage.path().join("Folder")).unwrap();
        fs::write(stage.path().join("Folder/Note.md"), "restored").unwrap();
        // What the operation staged beside it and no longer needs (a decrypted bundle).
        let spent = Staging::new_in(&live, RESTORE_PREFIX, Some(temp.path()), true).unwrap();
        fs::write(spent.path().join("plain.md"), "plaintext").unwrap();
        let destination = temp.path().join("Vault");

        let (publishing, is_publishing) = mpsc::channel();
        let stop_returned = Arc::new(AtomicBool::new(false));
        std::thread::scope(|scope| {
            let stopper = {
                let (live, returned) = (live.clone(), stop_returned.clone());
                scope.spawn(move || {
                    is_publishing.recv().unwrap();
                    let stopped = live.remove_all();
                    returned.store(true, Ordering::SeqCst);
                    stopped
                })
            };
            live.publish(&[stage.path()], true, || {
                publishing.send(()).unwrap();
                // The stop has reached the lock and waits for it: it must not get in while this
                // runs.
                let asked = std::time::Instant::now();
                while live.waited.load(Ordering::SeqCst) == 0 {
                    assert!(
                        asked.elapsed() < Duration::from_secs(60),
                        "the stop never reached the lock"
                    );
                    std::thread::yield_now();
                }
                assert!(!stop_returned.load(Ordering::SeqCst));
                assert!(stage.path().join("Folder/Note.md").is_file());
                assert!(
                    spent.path().exists(),
                    "nothing was removed meanwhile either"
                );
                stage.make_ordinary().unwrap();
                fs::rename(stage.path(), &destination).map_err(|e| Error::Invalid(e.to_string()))
            })
            .unwrap();
            assert_eq!(stopper.join().unwrap(), Stopped::Finished);
        });
        assert_eq!(live.waited.load(Ordering::SeqCst), 1);
        assert_eq!(
            fs::read(destination.join("Folder/Note.md")).unwrap(),
            b"restored",
            "the published folder is whole"
        );
        assert!(!spent.path().exists(), "what was still staged is removed");
        let ordinary = temp.path().join("ordinary");
        fs::create_dir(&ordinary).unwrap();
        assert_eq!(mode(&destination), mode(&ordinary));
    }

    #[test]
    fn only_the_step_that_completes_an_operation_makes_a_stop_find_it_finished() {
        let live = Live::default();
        let temp = tempfile::tempdir().unwrap();
        assert_eq!(live.stop_requested(), None, "nobody asked yet");
        // The bundle inside an encrypted backup's staging gets its name, but the backup isn't made.
        let inner = Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), false).unwrap();
        live.publish(&[inner.path()], false, || Ok(())).unwrap();
        assert!(live.paths().is_empty(), "published: no longer staging");
        assert!(!live.state().finished);

        // A finished operation followed by a new one: the new one is unfinished.
        live.publish(&[], true, || Ok(())).unwrap();
        assert!(live.state().finished);
        let next = Staging::new_in(&live, BACKUP_PREFIX, Some(temp.path()), false).unwrap();
        assert!(!live.state().finished);
        // A publishing step that fails publishes nothing and finishes nothing.
        let failed: Result<()> = live.publish(&[next.path()], true, || {
            Err(Error::Invalid("destination already exists".into()))
        });
        assert!(failed.is_err());
        assert_eq!(live.paths(), [next.path().to_owned()]);
        assert_eq!(live.stop_requested(), None);
        assert_eq!(live.remove_all(), Stopped::Unfinished);
        assert!(!next.path().exists());
        // Asked afterwards (by a command whose operation then failed), it says the same.
        assert_eq!(live.stop_requested(), Some(Stopped::Unfinished));

        let finished = Live::default();
        finished.publish(&[], true, || Ok(())).unwrap();
        assert_eq!(finished.remove_all(), Stopped::Finished);
        assert_eq!(finished.stop_requested(), Some(Stopped::Finished));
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

        // A backup in another process holds its folder locked for as long as it runs: however old
        // the folder looks (a large vault, a Mac that slept), it is left alone until that ends.
        let held_elsewhere = folder(".mosaic-backup-elsewhere", day * 3);
        let lock = held(&held_elsewhere).expect("folders can be locked here");
        let live = std::slice::from_ref(&still_live);
        assert!(sweep_in(dir, uid, now, live).contains(&left_behind));
        assert!(held_elsewhere.exists(), "locked: in use");
        let left_behind = folder(".mosaic-backup-crashed", day + hour);
        let checked = folder(".mosaic-backup-check-crashed", day * 30);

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
        // The process that held it is gone (a crash releases the lock too): now it is a leftover.
        drop(lock);
        assert_eq!(
            sweep_in(dir, uid, now, live),
            std::slice::from_ref(&held_elsewhere)
        );
        assert!(!held_elsewhere.exists() && still_live.exists());
        // A folder that is not there is nothing to sweep.
        assert!(sweep_in(&dir.join("missing"), uid, now, &[]).is_empty());
    }
}
