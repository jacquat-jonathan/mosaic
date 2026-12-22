//! Days: which note is a day's daily note.
//!
//! A *daily note* is any Markdown note named after its date (`2026-10-04.md`, in any folder, or the
//! vault's own format in its daily folder). When several notes are named after the same date, the
//! one in the daily folder (else the shortest path) is the day's note.

use crate::api::Workspace;
use crate::error::{Error, Result};
use chrono::NaiveDate;
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::LazyLock;

static DAY_NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{4}-\d{2}-\d{2})\.md$").expect("valid"));

/// The date a note is the daily note of, from its file name.
pub fn daily_date(path: &str) -> Option<NaiveDate> {
    let name = crate::links::file_name(path);
    let c = DAY_NAME.captures(name)?;
    NaiveDate::parse_from_str(&c[1], "%Y-%m-%d").ok()
}

/// Today's local date, `2026-10-04`.
pub fn today() -> String {
    chrono::Local::now().date_naive().to_string()
}

/// `day` plus `n` days.
pub fn plus_days(day: &str, n: i64) -> Result<String> {
    Ok((date(day)? + chrono::Duration::days(n)).to_string())
}

fn date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s.trim(), "%Y-%m-%d")
        .map_err(|_| Error::Invalid(format!("{s:?} isn't a date like 2026-10-04")))
}

impl Workspace {
    /// Daily notes the caller may see, by date. A date with several notes lists them all, the
    /// preferred one first: the one in the daily folder, else the shortest path.
    fn daily_notes(&self) -> Result<BTreeMap<NaiveDate, Vec<String>>> {
        let visibility = self.visibility()?;
        let mut out: BTreeMap<NaiveDate, Vec<String>> = BTreeMap::new();
        let preferences = self.vault_preferences()?;
        for path in self.reading().note_paths()? {
            if visibility.sees(&path)
                && let Some(d) = preferences.daily_date(&path)
            {
                out.entry(d).or_default().push(path);
            }
        }
        let folder = preferences.daily_dir();
        for paths in out.values_mut() {
            paths.sort_by_cached_key(|p| {
                let parent = p.rsplit_once('/').map_or("", |(f, _)| f);
                (parent != folder, p.len(), p.clone())
            });
        }
        Ok(out)
    }

    /// The notes named after `day`, the preferred daily note first.
    pub fn daily_notes_of(&self, day: NaiveDate) -> Result<Vec<String>> {
        Ok(self.daily_notes()?.remove(&day).unwrap_or_default())
    }

    /// The daily note of `day` (`2026-10-04`) that the caller may see, if there is one.
    pub fn daily_note(&self, day: &str) -> Result<Option<String>> {
        Ok(self.daily_notes_of(date(day)?)?.into_iter().next())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Index;
    use crate::vault::Vault;

    fn ws(files: &[(&str, &str)]) -> (tempfile::TempDir, Workspace) {
        let dir = tempfile::tempdir().unwrap();
        for (p, c) in files {
            let full = dir.path().join(p);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, c).unwrap();
        }
        let w = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
            &dir.path().join(".history-test.db"),
        );
        w.sync(|_, _| {}).unwrap();
        (dir, w)
    }

    #[test]
    fn a_days_note_is_found_and_the_daily_folder_wins() {
        let (_d, w) = ws(&[
            ("A/2026-10-03.md", "Shorter path.\n"),
            ("Daily/2026-10-03.md", "- [ ] Report\n"),
            ("Archive/Old/2026-10-02.md", "Longer path.\n"),
            ("Notes/2026-10-02.md", "Shorter path.\n"),
            ("Notes/2026-10-04 meeting.md", "Not a daily note.\n"),
        ]);
        let note = |day| w.daily_note(day).unwrap();
        assert_eq!(note("2026-10-03").as_deref(), Some("Daily/2026-10-03.md"));
        assert_eq!(note("2026-10-02").as_deref(), Some("Notes/2026-10-02.md"));
        assert_eq!(note("2026-10-04"), None);
        assert!(w.daily_note("tomorrow").is_err());
    }
}
