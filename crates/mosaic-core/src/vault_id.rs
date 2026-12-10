//! A vault's identity, kept in the vault as `.mosaic/vault.json`, so data Mosaic keeps outside the
//! vault (its undo history and pending proposals) follows the folder when it's moved or renamed.
//!
//! The file also records where the vault was when the id was last confirmed. If the vault is
//! somewhere else now, it was either moved (the old place is gone, or holds another vault): it
//! keeps its id; or copied (the old place still holds a vault with this id): the copy gets a new
//! id, so the two never share a history.
//!
//! Where the filesystem says so, the file also records the `.mosaic` folder's device and inode: a
//! move on one volume keeps them, a copy never does, so a copy is recognised even when the original
//! was moved or renamed too. A copy remembers the id it was copied from, so it starts with the
//! original's folder rules for agents (see `vault_state`). Application Support remembers which
//! folder each id was last seen in, so a vault whose `.mosaic` folder went missing (a sync or zip
//! that drops dot-folders, `git clean`) inherits the same way from the id it had there.

use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

pub const FILE: &str = ".mosaic/vault.json";

#[derive(Serialize, Deserialize)]
struct Stored {
    id: String,
    /// The vault folder when the id was last confirmed.
    root: PathBuf,
    /// Previous locations retained until app-specific path-keyed migrations have run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    migration_roots: Vec<PathBuf>,
    /// The id of the vault this one was copied from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    copied_from: Option<String>,
    /// Device and inode of the `.mosaic` folder when this was written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    folder: Option<(u64, u64)>,
}

/// Device and inode of the vault's `.mosaic` folder, where the platform has them.
fn folder_of(root: &Path) -> Option<(u64, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = std::fs::metadata(root.join(".mosaic")).ok()?;
        Some((meta.dev(), meta.ino()))
    }
    #[cfg(not(unix))]
    {
        let _ = root;
        None
    }
}

/// Whether the vault at `root` is a copy of the one `stored` describes, not that vault moved.
fn is_copy(root: &Path, stored: &Stored) -> bool {
    // The same volume: the folder moved with the vault, or it is a new folder (a copy).
    if let (Some((dev, ino)), Some((now_dev, now_ino))) = (stored.folder, folder_of(root))
        && dev == now_dev
    {
        return ino != now_ino;
    }
    // Another volume, or nothing recorded: a copy only while the original is still there.
    std::fs::canonicalize(&stored.root)
        .ok()
        .filter(|old| old != root)
        .and_then(|old| read(&old).ok().flatten())
        .is_some_and(|other| other.id == stored.id)
}

#[derive(Debug, Clone, PartialEq)]
pub struct VaultIdentity {
    pub id: String,
    /// Where the vault was before, when it was moved since it was last opened.
    pub moved_from: Option<PathBuf>,
    /// The id of the vault this one was copied from, if it is a copy.
    pub copied_from: Option<String>,
    /// Whether the id was made just now, for a vault never identified before.
    pub new: bool,
}

fn read(root: &Path) -> Result<Option<Stored>> {
    let path = root.join(FILE);
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| Error::Invalid(format!("{FILE} can't be read ({e}); fix or remove it"))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::io(path.display().to_string(), e)),
    }
}

/// Writes the file, recording `root` and the `.mosaic` folder. With `first`, only if there's none
/// yet: when two processes open a new vault at once, one id wins and both use it.
fn write(
    root: &Path,
    id: &str,
    first: bool,
    migration_roots: &[PathBuf],
    copied_from: Option<&str>,
) -> Result<()> {
    let path = root.join(FILE);
    let dir = path.parent().expect("a folder");
    std::fs::create_dir_all(dir).map_err(|e| Error::io(dir.display().to_string(), e))?;
    let json = serde_json::to_vec_pretty(&Stored {
        id: id.to_string(),
        root: root.to_path_buf(),
        migration_roots: migration_roots.to_vec(),
        copied_from: copied_from.map(str::to_string),
        folder: folder_of(root),
    })
    .map_err(|e| Error::Invalid(e.to_string()))?;
    // Written whole, then renamed: a half-written file would orphan the history.
    let tmp = dir.join(format!(".vault.json.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, json).map_err(|e| Error::io(tmp.display().to_string(), e))?;
    let done = if first {
        // A hard link fails if the file exists, unlike a rename.
        match std::fs::hard_link(&tmp, &path) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            other => other,
        }
    } else {
        std::fs::rename(&tmp, &path)
    };
    let _ = std::fs::remove_file(&tmp);
    done.map_err(|e| Error::io(path.display().to_string(), e))
}

/// The id of the vault at `root` (canonical), creating it on first use. Never overwrites a file it
/// can't parse: that is reported, so the history isn't silently replaced.
pub fn identify(root: &Path) -> Result<VaultIdentity> {
    identify_with(root, crate::settings::app_support_dir().as_deref())
}

/// `identify`, keeping the root → id record in `support` (Application Support): a vault without
/// its id file inherits from the id last seen at `root`.
pub fn identify_with(root: &Path, support: Option<&Path>) -> Result<VaultIdentity> {
    let identity = identify_only(root, support)?;
    if let Some(support) = support {
        remember(support, root, &identity.id);
    }
    Ok(identity)
}

fn identify_only(root: &Path, support: Option<&Path>) -> Result<VaultIdentity> {
    let Some(stored) = read(root)? else {
        // A vault whose id file went missing gets a new id (reusing the old one could let two
        // folders share a history) but inherits from the old one, like a copy.
        let known = support.and_then(|s| known_id(s, root));
        let id = uuid::Uuid::new_v4().to_string();
        write(root, &id, true, &[], known.as_deref())?;
        let stored = read(root)?.ok_or_else(|| Error::Invalid(format!("{FILE} disappeared")))?;
        return Ok(VaultIdentity {
            new: stored.id == id && stored.copied_from.is_none(),
            id: stored.id,
            moved_from: None,
            copied_from: stored.copied_from,
        });
    };
    if stored.root == root {
        // Recorded once for files from before it was kept, or after a restore in place.
        if stored.folder.is_some_and(|f| Some(f) != folder_of(root))
            || (stored.folder.is_none() && folder_of(root).is_some())
        {
            write(
                root,
                &stored.id,
                false,
                &stored.migration_roots,
                stored.copied_from.as_deref(),
            )?;
        }
        return Ok(VaultIdentity {
            id: stored.id,
            moved_from: None,
            copied_from: stored.copied_from,
            new: false,
        });
    }
    if is_copy(root, &stored) {
        let id = uuid::Uuid::new_v4().to_string();
        write(root, &id, false, &[], Some(&stored.id))?;
        Ok(VaultIdentity {
            id,
            moved_from: None,
            copied_from: Some(stored.id),
            new: false,
        })
    } else {
        let mut migration_roots = stored.migration_roots;
        if !migration_roots.contains(&stored.root) {
            migration_roots.push(stored.root.clone());
        }
        write(
            root,
            &stored.id,
            false,
            &migration_roots,
            stored.copied_from.as_deref(),
        )?;
        Ok(VaultIdentity {
            id: stored.id,
            moved_from: Some(stored.root),
            copied_from: stored.copied_from,
            new: false,
        })
    }
}

/// The file in each id's folder in Application Support naming where that vault was last seen.
const ROOT_FILE: &str = "root.json";

/// Records that the vault `id` is at `root`. Best effort: without it a vault that lost its id file
/// just gets a new one, as before.
fn remember(support: &Path, root: &Path, id: &str) {
    let dir = support.join("vaults").join(id);
    let path = dir.join(ROOT_FILE);
    let Ok(json) = serde_json::to_vec(&root) else {
        return;
    };
    if std::fs::read(&path).is_ok_and(|old| old == json) {
        return;
    }
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    let tmp = dir.join(format!(".root.{}.tmp", uuid::Uuid::new_v4()));
    if std::fs::write(&tmp, json).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
    let _ = std::fs::remove_file(&tmp);
}

/// The id last seen at `root`, if any (the most recently recorded one, if several were).
pub fn known_id(support: &Path, root: &Path) -> Option<String> {
    let entries = std::fs::read_dir(support.join("vaults")).ok()?;
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path().join(ROOT_FILE);
            let seen: PathBuf = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
            let when = std::fs::metadata(&path).and_then(|m| m.modified()).ok()?;
            (seen == root).then(|| (when, entry.file_name().to_string_lossy().to_string()))
        })
        .max()
        .map(|(_, id)| id)
}

/// The id whose state stands in for the vault at `root` while `peek` gives none: the original of
/// an unopened copy, or the id last seen at `root` when its id file is missing. Never writes.
pub fn fallback_id(root: &Path, support: &Path) -> Result<Option<String>> {
    Ok(match read(root)? {
        Some(stored) => Some(stored.id),
        None => known_id(support, root),
    })
}

/// Recorded previous locations for conservative migration of path-keyed application metadata.
/// Call after `identify`: copies start with an empty lineage, and moved vaults retain their lineage
/// across repeated opens (another subsystem may have already consumed `moved_from`).
pub fn migration_roots(root: &Path) -> Result<Vec<PathBuf>> {
    Ok(read(root)?
        .map(|stored| stored.migration_roots)
        .unwrap_or_default())
}

/// The vault's id as `identify` would return it, without writing anything into the vault: `None`
/// when it has none yet, or when it is a copy that `identify` would give a new one.
pub fn peek(root: &Path) -> Result<Option<VaultIdentity>> {
    let Some(stored) = read(root)? else {
        return Ok(None);
    };
    if stored.root == root {
        return Ok(Some(VaultIdentity {
            id: stored.id,
            moved_from: None,
            copied_from: stored.copied_from,
            new: false,
        }));
    }
    let copy = is_copy(root, &stored);
    Ok((!copy).then_some(VaultIdentity {
        id: stored.id,
        moved_from: Some(stored.root),
        copied_from: stored.copied_from,
        new: false,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(parent: &Path, name: &str) -> PathBuf {
        let p = parent.join(name);
        std::fs::create_dir_all(&p).unwrap();
        std::fs::canonicalize(p).unwrap()
    }

    #[test]
    fn peek_agrees_with_identify_and_never_writes() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        assert_eq!(peek(&a).unwrap(), None);
        assert!(!a.join(".mosaic").exists());
        let id = identify(&a).unwrap().id;
        assert_eq!(peek(&a).unwrap().unwrap().id, id);

        let copy = folder(d.path(), "A copy");
        std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
        std::fs::copy(a.join(FILE), copy.join(FILE)).unwrap();
        assert_eq!(peek(&copy).unwrap(), None);

        std::fs::remove_dir_all(&copy).unwrap();
        let moved = d.path().join("B");
        std::fs::rename(&a, &moved).unwrap();
        let moved = std::fs::canonicalize(moved).unwrap();
        let before = std::fs::read(moved.join(FILE)).unwrap();
        let peeked = peek(&moved).unwrap().unwrap();
        assert_eq!(peeked.id, id);
        assert_eq!(peeked.moved_from.as_deref(), Some(a.as_path()));
        assert_eq!(std::fs::read(moved.join(FILE)).unwrap(), before);
    }

    #[test]
    fn an_id_is_kept_across_opens_and_moves_and_a_copy_gets_its_own() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        let first = identify(&a).unwrap();
        assert!(first.new);
        assert_eq!(identify(&a).unwrap().id, first.id);
        assert!(!identify(&a).unwrap().new);

        // Copied (Finder duplicate): the original is still there with the same id.
        let copy = folder(d.path(), "A copy");
        std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
        std::fs::copy(a.join(FILE), copy.join(FILE)).unwrap();
        let copied = identify(&copy).unwrap();
        assert_ne!(copied.id, first.id);
        assert_eq!(copied.copied_from.as_deref(), Some(first.id.as_str()));
        assert_eq!(identify(&copy).unwrap().id, copied.id);
        assert_eq!(identify(&a).unwrap().id, first.id);

        // Moved: the original place is gone.
        let moved = d.path().join("B");
        std::fs::rename(&a, &moved).unwrap();
        let moved = std::fs::canonicalize(moved).unwrap();
        let after = identify(&moved).unwrap();
        assert_eq!(after.id, first.id);
        assert_eq!(after.moved_from.as_deref(), Some(a.as_path()));
        assert_eq!(identify(&moved).unwrap().moved_from, None);
    }

    #[test]
    fn migration_locations_survive_reopens_and_are_not_inherited_by_copies() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        identify(&a).unwrap();
        let b = d.path().join("B");
        std::fs::rename(&a, &b).unwrap();
        identify(&b).unwrap();
        identify(&b).unwrap();
        assert_eq!(migration_roots(&b).unwrap(), vec![a.clone()]);
        let c = d.path().join("C");
        std::fs::rename(&b, &c).unwrap();
        identify(&c).unwrap();
        assert_eq!(migration_roots(&c).unwrap(), vec![a, b]);
        let copy = folder(d.path(), "Copy");
        std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
        std::fs::copy(c.join(FILE), copy.join(FILE)).unwrap();
        identify(&copy).unwrap();
        assert!(migration_roots(&copy).unwrap().is_empty());
    }

    #[test]
    fn processes_opening_a_new_vault_at_once_agree_on_its_id() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        let ids: Vec<String> = (0..8)
            .map(|_| {
                let a = a.clone();
                std::thread::spawn(move || identify(&a).unwrap().id)
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|t| t.join().unwrap())
            .collect();
        assert!(ids.iter().all(|id| id == &ids[0]), "{ids:?}");
    }

    #[test]
    fn a_damaged_file_is_reported_not_replaced() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        std::fs::create_dir_all(a.join(".mosaic")).unwrap();
        std::fs::write(a.join(FILE), "{ half").unwrap();
        assert!(identify(&a).is_err());
        assert_eq!(std::fs::read_to_string(a.join(FILE)).unwrap(), "{ half");
    }
}
