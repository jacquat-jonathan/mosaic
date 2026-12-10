//! A vault's identity, kept in the vault as `.mosaic/vault.json`, so data Mosaic keeps outside the
//! vault (its undo history and pending proposals) follows the folder when it's moved or renamed.
//!
//! The file also records where the vault was when the id was last confirmed. If the vault is
//! somewhere else now, it was either moved (the old place is gone, or holds another vault): it
//! keeps its id; or copied (the old place still holds a vault with this id): the copy gets a new
//! id, so the two never share a history.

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
}

#[derive(Debug, Clone, PartialEq)]
pub struct VaultIdentity {
    pub id: String,
    /// Where the vault was before, when it was moved since it was last opened.
    pub moved_from: Option<PathBuf>,
}

fn read(root: &Path) -> Result<Option<Stored>> {
    let path = root.join(FILE);
    match crate::settings::read_or_backup(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| {
            Error::Invalid(format!(
                "{FILE} can't be read ({e}); fix or remove it to start a new undo history"
            ))
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::io(path.display().to_string(), e)),
    }
}

/// Writes the file. With `first`, only if there's none yet: when two processes open a new vault
/// at once, one id wins and both use it.
fn write(root: &Path, id: &str, first: bool, migration_roots: &[PathBuf]) -> Result<()> {
    let path = root.join(FILE);
    let dir = path.parent().expect("a folder");
    std::fs::create_dir_all(dir).map_err(|e| Error::io(dir.display().to_string(), e))?;
    let json = serde_json::to_vec_pretty(&Stored {
        id: id.to_string(),
        root: root.to_path_buf(),
        migration_roots: migration_roots.to_vec(),
    })
    .map_err(|e| Error::Invalid(e.to_string()))?;
    // Written whole, then renamed: a half-written file would orphan the history.
    let tmp = dir.join(format!(".vault.json.{}.tmp", uuid::Uuid::new_v4()));
    std::fs::File::create(&tmp)
        .and_then(|mut f| {
            std::io::Write::write_all(&mut f, &json)?;
            f.sync_all()
        })
        .map_err(|e| Error::io(tmp.display().to_string(), e))?;
    let done = if first {
        // A hard link fails if the file exists, unlike a rename.
        match std::fs::hard_link(&tmp, &path) {
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            other => other,
        }
    } else {
        crate::settings::keep_backup(&path);
        std::fs::rename(&tmp, &path)
    };
    let _ = std::fs::remove_file(&tmp);
    crate::settings::sync_parent(&path);
    done.map_err(|e| Error::io(path.display().to_string(), e))
}

/// The id of the vault at `root` (canonical), creating it on first use. Never overwrites a file it
/// can't parse: that is reported, so the history isn't silently replaced.
pub fn identify(root: &Path) -> Result<VaultIdentity> {
    let Some(stored) = read(root)? else {
        write(root, &uuid::Uuid::new_v4().to_string(), true, &[])?;
        let id = read(root)?
            .ok_or_else(|| Error::Invalid(format!("{FILE} disappeared")))?
            .id;
        return Ok(VaultIdentity {
            id,
            moved_from: None,
        });
    };
    if stored.root == root {
        return Ok(VaultIdentity {
            id: stored.id,
            moved_from: None,
        });
    }
    let original_still_there = std::fs::canonicalize(&stored.root)
        .ok()
        .filter(|old| old != root)
        .and_then(|old| read(&old).ok().flatten())
        .is_some_and(|other| other.id == stored.id);
    if original_still_there {
        let id = uuid::Uuid::new_v4().to_string();
        write(root, &id, false, &[])?;
        Ok(VaultIdentity {
            id,
            moved_from: None,
        })
    } else {
        let mut migration_roots = stored.migration_roots;
        if !migration_roots.contains(&stored.root) {
            migration_roots.push(stored.root.clone());
        }
        write(root, &stored.id, false, &migration_roots)?;
        Ok(VaultIdentity {
            id: stored.id,
            moved_from: Some(stored.root),
        })
    }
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
        }));
    }
    let original_still_there = std::fs::canonicalize(&stored.root)
        .ok()
        .filter(|old| old != root)
        .and_then(|old| read(&old).ok().flatten())
        .is_some_and(|other| other.id == stored.id);
    Ok((!original_still_there).then_some(VaultIdentity {
        id: stored.id,
        moved_from: Some(stored.root),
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
        assert_eq!(identify(&a).unwrap(), first);

        // Copied (Finder duplicate): the original is still there with the same id.
        let copy = folder(d.path(), "A copy");
        std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
        std::fs::copy(a.join(FILE), copy.join(FILE)).unwrap();
        let copied = identify(&copy).unwrap();
        assert_ne!(copied.id, first.id);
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

    #[test]
    fn an_identity_emptied_by_a_power_cut_comes_back_from_its_backup() {
        let d = tempfile::tempdir().unwrap();
        let a = folder(d.path(), "A");
        let id = identify(&a).unwrap().id;
        // Moved: the file is rewritten, and the version it replaced is kept.
        std::fs::rename(&a, d.path().join("B")).unwrap();
        let b = folder(d.path(), "B");
        assert_eq!(identify(&b).unwrap().id, id);
        std::fs::write(b.join(FILE), "").unwrap();
        assert_eq!(peek(&b).unwrap().unwrap().id, id);
    }
}
