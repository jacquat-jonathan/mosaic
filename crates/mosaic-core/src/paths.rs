//! What moving or renaming a file or folder does to other vault paths ("Notes/a.md"). Every store
//! that keeps paths (bookmarks, open tabs, template and folder settings, agent rules) follows a
//! move through these, so they agree. The cases are shared with the UI's `ui/src/paths.ts` in
//! `fixtures/path-moves.json`.
//!
//! Folder names compare as APFS's default does, ignoring letter case and Unicode composition
//! (`settings::path_key`): on a Mac "notes/a.md" is the file in "Notes", so it follows a move of
//! "Notes" too. What follows the folder keeps its own spelling. On a case-sensitive volume this
//! treats "Notes" and "notes" as one folder.

use crate::settings::path_key;

/// The rest of `path` below the folder `dir` when `path` is `dir` or inside it, comparing the folder
/// part by `path_key`: `Some("")` for `dir` itself, `Some("a/b")` for `dir/a/b`. The vault root
/// (`""`) holds no other path here: it can't be moved.
pub fn rest_below<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    if dir.is_empty() {
        return path.is_empty().then_some("");
    }
    let n = dir.split('/').count();
    let mut parts = path.splitn(n + 1, '/');
    let head: Vec<&str> = parts.by_ref().take(n).collect();
    if head.len() < n || path_key(&head.join("/")) != path_key(dir) {
        return None;
    }
    Some(parts.next().unwrap_or(""))
}

/// Where moving `from` to `to` puts `path`: `to` for `from` itself, the same place under `to` for
/// what is inside it, and `None` for anything else.
pub fn moved(path: &str, from: &str, to: &str) -> Option<String> {
    match rest_below(path, from)? {
        "" => Some(to.to_string()),
        rest => Some(format!("{to}/{rest}")),
    }
}

/// Whether `path` is inside the folder `dir` (not `dir` itself).
pub fn is_inside(path: &str, dir: &str) -> bool {
    rest_below(path, dir).is_some_and(|rest| !rest.is_empty())
}

/// Whether `path` is the folder `dir` or inside it.
pub fn is_same_or_inside(path: &str, dir: &str) -> bool {
    rest_below(path, dir).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Cases {
        moved: Vec<(String, String, String, Option<String>)>,
        inside: Vec<(String, String, bool, bool)>,
    }

    /// The cases `ui/src/paths.test.ts` checks too, so both sides follow moves the same way.
    #[test]
    fn shared_cases() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../../fixtures/path-moves.json")).unwrap();
        for (path, from, to, expected) in cases.moved {
            assert_eq!(
                moved(&path, &from, &to),
                expected,
                "{path} after {from} → {to}"
            );
        }
        for (path, dir, inside, same_or_inside) in cases.inside {
            assert_eq!(is_inside(&path, &dir), inside, "{path} inside {dir}");
            assert_eq!(
                is_same_or_inside(&path, &dir),
                same_or_inside,
                "{path} is or is inside {dir}"
            );
        }
    }
}
