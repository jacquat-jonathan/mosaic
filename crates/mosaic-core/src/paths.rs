//! What moving or renaming a file or folder does to other vault paths ("Notes/a.md"). Every store
//! that keeps paths (bookmarks, open tabs, template and folder settings, agent rules) follows a
//! move through these, so they agree. The cases are shared with the UI's `ui/src/paths.ts` in
//! `fixtures/path-moves.json`.

/// Where moving `from` to `to` puts `path`: `to` for `from` itself, the same place under `to` for
/// what is inside it, and `None` for anything else.
pub fn moved(path: &str, from: &str, to: &str) -> Option<String> {
    if path == from {
        return Some(to.to_string());
    }
    let rest = path.strip_prefix(from)?.strip_prefix('/')?;
    Some(format!("{to}/{rest}"))
}

/// Whether `path` is inside the folder `dir` (not `dir` itself).
pub fn is_inside(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

/// Whether `path` is the folder `dir` or inside it.
pub fn is_same_or_inside(path: &str, dir: &str) -> bool {
    path == dir || is_inside(path, dir)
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
