//! Days: the tasks of each day for the calendar, and carrying unfinished tasks over to a new day.
//!
//! A *daily note* is any Markdown note named after its date (`2026-10-04.md`, in any folder). A day's
//! tasks are its daily note's checkboxes, plus tasks in other notes with a `📅 2026-10-04` due date.
//! Dated tasks still open after their day are *overdue*. When several notes are named after the
//! same date, the one in the daily folder (else the shortest path) is the day's note and the day
//! lists the tasks of all of them; carry-over refuses only when the day it moves from or into is one
//! of those.
//!
//! *Carry-over* moves the open tasks of the most recent daily note before a day into that day's note
//! (created if needed): each open task moves with its open subtasks, the old note keeps it as
//! `- [>] task` (Obsidian's "moved"), and done subtasks stay behind under that trace. Tasks only ever
//! move from that one note, so a task left open for days travels along day by day instead of being
//! gathered from the whole history. Tasks arrive under the `##` section they were in, with the
//! notes written under them (copied), and tasks the day's note already holds open aren't added
//! again, so carrying over twice is safe.

use crate::api::Workspace;
use crate::error::{Error, Result};
use crate::index::TaskMeta;
use crate::query::task_status;
use chrono::NaiveDate;
use regex::Regex;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};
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

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DayTask {
    /// The note it's in.
    pub path: String,
    /// 1-based line in that note.
    pub line: usize,
    /// "open", "done", "moved" or "cancelled".
    pub status: &'static str,
    pub mark: char,
    pub text: String,
    pub depth: usize,
    /// Line of the task it's nested under.
    pub parent: Option<usize>,
    pub due: Option<String>,
    /// True when it's in the day's daily note; false for a dated task from another note.
    pub daily: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Day {
    /// `2026-10-04`.
    pub date: String,
    /// The day's daily note, if there is one.
    pub note: Option<String>,
    pub tasks: Vec<DayTask>,
}

#[derive(Debug, Clone, Serialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Days {
    pub days: Vec<Day>,
    /// Open dated tasks whose day is before `today`.
    pub overdue: Vec<DayTask>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct CarryOver {
    /// The daily note the tasks came from (`None`: there was none before this day).
    pub from: Option<String>,
    /// The day's note they went to.
    pub to: String,
    /// How many tasks moved (subtasks included).
    pub moved: usize,
    /// True when the day's note was created for them.
    pub created: bool,
}

/// Marks the moved tasks `[>]` in the old note's lines.
fn mark_moved(lines: &mut [String], tasks: &[crate::parse::Task], moving: &HashSet<usize>) {
    for t in tasks.iter().filter(|t| moving.contains(&t.line)) {
        let raw = &lines[t.line - 1];
        let body = raw.trim_end_matches(['\n', '\r']);
        if let Some(marked) = crate::parse::with_task_mark(body, &t.text, '>') {
            let ending = raw[body.len()..].to_string();
            lines[t.line - 1] = format!("{marked}{ending}");
        }
    }
}

fn day_task(t: TaskMeta, daily: bool) -> DayTask {
    DayTask {
        status: task_status(t.mark),
        path: t.path,
        line: t.line,
        mark: t.mark,
        text: crate::task_board::label(&t.text),
        depth: t.depth,
        parent: t.parent,
        due: t.due,
        daily,
    }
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

    /// The notes named after `day`, the preferred daily note first (as `days` picks it).
    pub fn daily_notes_of(&self, day: NaiveDate) -> Result<Vec<String>> {
        Ok(self.daily_notes()?.remove(&day).unwrap_or_default())
    }

    /// The daily note of `day` (`2026-10-04`) that the caller may see, if there is one.
    pub fn daily_note(&self, day: &str) -> Result<Option<String>> {
        Ok(self.daily_notes_of(date(day)?)?.into_iter().next())
    }

    /// Each day from `from` to `to` (inclusive, at most 62 days) with its tasks, and the dated tasks
    /// overdue on `today`.
    pub fn days(&self, from: &str, to: &str, today: &str) -> Result<Days> {
        let (from, to, today) = (date(from)?, date(to)?, date(today)?);
        if to < from || (to - from).num_days() > 62 {
            return Err(Error::Invalid(
                "the range must run forward and span at most 62 days".into(),
            ));
        }
        let visibility = self.visibility()?;
        let notes = self.daily_notes()?;
        let preferences = self.vault_preferences()?;
        let mut days: BTreeMap<NaiveDate, Day> = BTreeMap::new();
        let mut d = from;
        while d <= to {
            days.insert(
                d,
                Day {
                    date: d.to_string(),
                    note: notes.get(&d).and_then(|n| n.first()).cloned(),
                    tasks: Vec::new(),
                },
            );
            match d.succ_opt() {
                Some(next) => d = next,
                None => break,
            }
        }
        let mut overdue = Vec::new();
        // Only dated tasks and the tasks of the range's daily notes can land on a day.
        let in_range: Vec<String> = notes
            .range(from..=to)
            .flat_map(|(_, paths)| paths.iter().cloned())
            .collect();
        for t in self.reading().tasks_due_or_in(&in_range)? {
            if !visibility.sees(&t.path) {
                continue;
            }
            match preferences.daily_date(&t.path) {
                Some(day) => {
                    if let Some(entry) = days.get_mut(&day) {
                        entry.tasks.push(day_task(t, true));
                    }
                }
                None => {
                    let Some(due) = t.due.as_deref().and_then(|s| date(s).ok()) else {
                        continue;
                    };
                    let open = task_status(t.mark) == "open";
                    if open && due < today {
                        overdue.push(day_task(t.clone(), false));
                    }
                    if let Some(entry) = days.get_mut(&due) {
                        entry.tasks.push(day_task(t, false));
                    }
                }
            }
        }
        Ok(Days {
            days: days.into_values().collect(),
            overdue,
        })
    }

    /// Moves the open tasks of the last daily note before `day` into `day`'s note. `path` is where
    /// that note is or goes (default: the existing note named after the day, else beside the last
    /// daily note); `new_note` is its content if it has to be created (default: a `# date` title).
    pub fn carry_over(
        &self,
        day: &str,
        path: Option<&str>,
        new_note: Option<&str>,
    ) -> Result<CarryOver> {
        let day = date(day)?;
        let notes = self.daily_notes()?;
        // Tasks move out of one note and into another, so neither may be a guess.
        let one = |d: &NaiveDate, paths: &[String]| match paths {
            [only] => Ok(only.clone()),
            [first, second, ..] => Err(Error::Invalid(format!(
                "Two daily notes represent {d}: {first} and {second}. Rename one before continuing."
            ))),
            [] => unreachable!("dates are listed with their notes"),
        };
        let prev = match notes.range(..day).next_back() {
            Some((d, paths)) => Some(one(d, paths)?),
            None => None,
        };
        let existing = match (notes.get(&day), path) {
            (Some(paths), Some(requested)) if paths.iter().any(|p| p == requested) => {
                Some(requested.to_string())
            }
            (Some(paths), _) => Some(one(&day, paths)?),
            (None, _) => None,
        };
        if let (Some(requested), Some(existing)) = (path, &existing)
            && requested != existing
        {
            return Err(Error::Invalid(format!(
                "The daily note for {day} already exists at {existing}"
            )));
        }
        let preferences = self.vault_preferences()?;
        let to = match (path, existing, &prev) {
            (Some(p), ..) => crate::vault::normalize(p)?,
            (None, Some(existing), _) => existing,
            (None, None, _) => preferences.daily_path(day),
        };
        let nothing = |created| {
            Ok(CarryOver {
                from: prev.clone(),
                to: to.clone(),
                moved: 0,
                created,
            })
        };
        let Some(from) = prev.clone() else {
            return nothing(false);
        };
        if from == to {
            return nothing(false);
        }
        let old = self.files.read(&from)?;
        let old_text = old.content.unwrap_or_default();
        let parsed = crate::parse::parse(&old_text);
        let tasks = parsed.tasks;
        // Open tasks move; each keeps its place under the open tasks it was nested in.
        let moving: HashSet<usize> = tasks
            .iter()
            .filter(|t| task_status(t.mark) == "open")
            .map(|t| t.line)
            .collect();
        if moving.is_empty() {
            return nothing(false);
        }
        let parent_of: BTreeMap<usize, Option<usize>> =
            tasks.iter().map(|t| (t.line, t.parent)).collect();
        let lines: Vec<&str> = old_text.split_inclusive('\n').collect();
        let tabs = tasks
            .iter()
            .any(|t| lines.get(t.line - 1).is_some_and(|l| l.starts_with('\t')));
        let unit = if tabs { "\t" } else { "    " };
        let task_lines: HashSet<usize> = tasks.iter().map(|t| t.line).collect();
        // Open tasks the day's note already holds: a retry after a failed second write (the old
        // note changed meanwhile) must not add them again.
        let present: HashSet<String> = match self.files.read(&to) {
            Ok(f) => crate::parse::parse(&f.content.unwrap_or_default())
                .tasks
                .into_iter()
                .filter(|t| task_status(t.mark) == "open")
                .map(|t| t.text)
                .collect(),
            Err(_) => HashSet::new(),
        };
        let indent_of = |l: &str| l.len() - l.trim_start_matches([' ', '\t']).len();
        let mut moved_lines = Vec::new();
        let mut heading: Option<usize> = None;
        let mut skipped: HashSet<usize> = HashSet::new();
        for t in tasks.iter().filter(|t| moving.contains(&t.line)) {
            // Already there: not added again. Its subtasks still come unless they're there too,
            // nested only under the tasks that are written.
            if present.contains(&t.text) {
                skipped.insert(t.line);
                continue;
            }
            // The section it was under (`## Work`), once per run of tasks from that section.
            let section = parsed
                .headings
                .iter()
                .rfind(|h| h.level >= 2 && h.line < t.line)
                .map(|h| h.line);
            if let Some(line) = section
                && section != heading
            {
                if !moved_lines.is_empty() {
                    moved_lines.push(String::new());
                }
                moved_lines.push(lines[line - 1].trim_end().to_string());
            }
            heading = section;
            let mut depth = 0;
            let mut up = t.parent;
            while let Some(p) = up {
                if moving.contains(&p) && !skipped.contains(&p) {
                    depth += 1;
                }
                up = parent_of.get(&p).copied().flatten();
            }
            let text = if t.text.is_empty() {
                String::new()
            } else {
                format!(" {}", t.text)
            };
            moved_lines.push(format!("{}- [{}]{text}", unit.repeat(depth), t.mark));
            // Notes written under the task travel with it (a copy: the old note keeps them).
            let width = indent_of(lines[t.line - 1]);
            for (i, l) in lines.iter().enumerate().skip(t.line) {
                let l = l.trim_end_matches(['\n', '\r']);
                if l.trim().is_empty() {
                    continue;
                }
                if task_lines.contains(&(i + 1)) || indent_of(l) <= width {
                    break;
                }
                moved_lines.push(format!("{}{}", unit.repeat(depth), &l[width..]));
            }
        }
        if moved_lines.is_empty() {
            // Already there: only the old note's marks are missing.
            let mut old_lines: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
            mark_moved(&mut old_lines, &tasks, &moving);
            self.files
                .write(&from, &old_lines.concat(), Some(&old.hash))?;
            return Ok(CarryOver {
                from: Some(from),
                to,
                moved: moving.len(),
                created: false,
            });
        }

        // The new day first: if anything fails after, the tasks exist twice rather than nowhere.
        let block = moved_lines.join("\n");
        let created = match self.files.read(&to) {
            Ok(f) => {
                let mut text = f.content.unwrap_or_default();
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                if !text.is_empty() && !text.ends_with("\n\n") {
                    text.push('\n');
                }
                text.push_str(&block);
                text.push('\n');
                self.files.write(&to, &text, Some(&f.hash))?;
                false
            }
            Err(Error::NotFound(_)) => {
                let mut text = new_note.map_or_else(|| format!("# {day}\n\n"), str::to_string);
                if !text.is_empty() && !text.ends_with('\n') {
                    text.push('\n');
                }
                text.push_str(&block);
                text.push('\n');
                self.files.create(&to, &text)?;
                true
            }
            Err(e) => return Err(e),
        };
        let mut old_lines: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
        mark_moved(&mut old_lines, &tasks, &moving);
        self.files
            .write(&from, &old_lines.concat(), Some(&old.hash))?;
        Ok(CarryOver {
            from: Some(from),
            to,
            moved: moving.len(),
            created,
        })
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

    fn disk(d: &tempfile::TempDir, p: &str) -> String {
        std::fs::read_to_string(d.path().join(p)).unwrap()
    }

    #[test]
    fn days_hold_daily_tasks_dated_tasks_and_overdue_ones() {
        let (_d, w) = ws(&[
            (
                "Daily/2026-10-03.md",
                "# Sat\n- [x] Standup\n- [ ] Report\n",
            ),
            ("Daily/2026-10-04.md", "# Sun\n- [ ] Walk\n"),
            (
                "Projects/Site.md",
                "- [ ] Copy 📅 2026-10-04\n- [ ] Old 📅 2026-09-30\n- [x] Done 📅 2026-09-29\n- [ ] Undated\n",
            ),
            ("Notes/2026-10-04 meeting.md", "- [ ] Not a daily note\n"),
        ]);
        let r = w.days("2026-10-03", "2026-10-05", "2026-10-04").unwrap();
        let summary: Vec<(String, Option<String>, Vec<String>)> = r
            .days
            .iter()
            .map(|d| {
                (
                    d.date.clone(),
                    d.note.clone(),
                    d.tasks
                        .iter()
                        .map(|t| {
                            format!(
                                "{}{}",
                                if t.daily { "" } else { "📅" },
                                t.text.split(' ').next().unwrap()
                            )
                        })
                        .collect(),
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                (
                    "2026-10-03".to_string(),
                    Some("Daily/2026-10-03.md".to_string()),
                    vec!["Standup".to_string(), "Report".to_string()]
                ),
                (
                    "2026-10-04".to_string(),
                    Some("Daily/2026-10-04.md".to_string()),
                    vec!["Walk".to_string(), "📅Copy".to_string()]
                ),
                ("2026-10-05".to_string(), None, vec![]),
            ]
        );
        let overdue: Vec<&str> = r.overdue.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(overdue, ["Old 📅 2026-09-30"]);
        assert!(w.days("2026-10-05", "2026-10-01", "2026-10-04").is_err());
        assert!(w.days("2026-01-01", "2026-12-31", "2026-10-04").is_err());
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

    #[test]
    fn carry_over_moves_open_tasks_with_open_subtasks() {
        let (d, w) = ws(&[
            ("Daily/2026-10-01.md", "# Thu\n- [ ] Ancient\n"),
            (
                "Daily/2026-10-02.md",
                "# Fri\n- [x] Standup\n- [ ] Report\n    - [x] Outline\n    - [ ] Draft\n        - [ ] Intro\n- [x] Shipped\n    - [ ] Follow-up\n- [>] Already moved\n- [-] Gym\nSome text.\n",
            ),
        ]);
        let r = w.carry_over("2026-10-04", None, None).unwrap();
        assert_eq!(
            r,
            CarryOver {
                from: Some("Daily/2026-10-02.md".into()),
                to: "Daily/2026-10-04.md".into(),
                moved: 4,
                created: true,
            }
        );
        assert_eq!(
            disk(&d, "Daily/2026-10-04.md"),
            "# 2026-10-04\n\n- [ ] Report\n    - [ ] Draft\n        - [ ] Intro\n- [ ] Follow-up\n"
        );
        assert_eq!(
            disk(&d, "Daily/2026-10-02.md"),
            "# Fri\n- [x] Standup\n- [>] Report\n    - [x] Outline\n    - [>] Draft\n        - [>] Intro\n- [x] Shipped\n    - [>] Follow-up\n- [>] Already moved\n- [-] Gym\nSome text.\n"
        );
        // Only the last note before the day: older ones aren't gathered.
        assert!(disk(&d, "Daily/2026-10-01.md").contains("- [ ] Ancient"));
        // Running again moves nothing (and doesn't duplicate).
        assert_eq!(w.carry_over("2026-10-04", None, None).unwrap().moved, 0);
        assert_eq!(disk(&d, "Daily/2026-10-04.md").matches("Report").count(), 1);
    }

    #[test]
    fn carry_over_into_an_existing_note_and_a_given_path() {
        let (d, w) = ws(&[
            ("Daily/2026-10-02.md", "- [ ] Report\n"),
            ("Daily/2026-10-03.md", "# Sat\nPlan: rest."),
        ]);
        let r = w.carry_over("2026-10-03", None, None).unwrap();
        assert_eq!(
            (r.to.as_str(), r.moved, r.created),
            ("Daily/2026-10-03.md", 1, false)
        );
        assert_eq!(
            disk(&d, "Daily/2026-10-03.md"),
            "# Sat\nPlan: rest.\n\n- [ ] Report\n"
        );
        assert_eq!(disk(&d, "Daily/2026-10-02.md"), "- [>] Report\n");
        // A given path and starting content (the app's daily folder and template).
        let (d2, w2) = ws(&[("Journal/2026-10-02.md", "- [ ] Report\n")]);
        let r2 = w2
            .carry_over(
                "2026-10-03",
                Some("Days/2026-10-03.md"),
                Some("# {date} from template"),
            )
            .unwrap();
        assert_eq!(
            (r2.to.as_str(), r2.created, r2.moved),
            ("Days/2026-10-03.md", true, 1)
        );
        assert_eq!(
            disk(&d2, "Days/2026-10-03.md"),
            "# {date} from template\n- [ ] Report\n"
        );
    }

    #[test]
    fn carry_over_keeps_sections_and_notes_and_is_safe_to_retry() {
        let old = "# Mon\n## Work\n- [ ] Report\n    Numbers from Ana\n    - [x] Outline\n- [ ] Email\n## Home\n- [ ] Laundry\n- [x] Dishes\n";
        let (d, w) = ws(&[("Daily/2026-10-05.md", old)]);
        let r = w.carry_over("2026-10-06", None, None).unwrap();
        assert_eq!((r.moved, r.created), (3, true));
        let new = "# 2026-10-06\n\n## Work\n- [ ] Report\n    Numbers from Ana\n- [ ] Email\n\n## Home\n- [ ] Laundry\n";
        assert_eq!(disk(&d, "Daily/2026-10-06.md"), new);
        // The second write failed (say the old note changed meanwhile): a retry adds nothing twice.
        std::fs::write(d.path().join("Daily/2026-10-05.md"), old).unwrap();
        w.sync(|_, _| {}).unwrap();
        let r = w.carry_over("2026-10-06", None, None).unwrap();
        assert_eq!((r.moved, r.created), (3, false));
        assert_eq!(disk(&d, "Daily/2026-10-06.md"), new);
        assert!(disk(&d, "Daily/2026-10-05.md").contains("- [>] Laundry"));
    }

    #[test]
    fn carry_over_adds_only_the_tasks_the_day_lacks() {
        let (d, w) = ws(&[
            (
                "Daily/2026-10-05.md",
                "- [ ] Report\n    - [ ] Draft\n    - [ ] Charts\n- [ ] Call\n",
            ),
            ("Daily/2026-10-06.md", "# Tue\n- [ ] Report\n- [ ] Charts\n"),
        ]);
        // Report and Charts are there already; Draft and Call arrive, Draft not indented under
        // nothing (an indented line after a blank one would read as code).
        let r = w.carry_over("2026-10-06", None, None).unwrap();
        assert_eq!(r.moved, 4);
        assert_eq!(
            disk(&d, "Daily/2026-10-06.md"),
            "# Tue\n- [ ] Report\n- [ ] Charts\n\n- [ ] Draft\n- [ ] Call\n"
        );
    }

    #[test]
    fn a_second_note_for_a_date_does_not_block_other_days() {
        let (d, w) = ws(&[
            ("Daily/2024-03-01.md", "- [ ] Daily task\n"),
            ("Meetings/2024-03-01.md", "- [ ] Meeting task\n"),
            ("Archive/Old/2024-03-01.md", "Old copy.\n"),
            ("Daily/2024-03-02.md", "- [ ] Next\n"),
        ]);
        // The note in the daily folder is the day's note; the day lists tasks from both.
        let r = w.days("2024-03-01", "2024-03-03", "2024-03-03").unwrap();
        assert_eq!(r.days[0].note.as_deref(), Some("Daily/2024-03-01.md"));
        let texts: Vec<&str> = r.days[0].tasks.iter().map(|t| t.text.as_str()).collect();
        assert_eq!(texts, ["Daily task", "Meeting task"]);
        // Other days are unaffected, and so is carrying over from an unambiguous day.
        let c = w.carry_over("2024-03-03", None, None).unwrap();
        assert_eq!(
            (c.from.as_deref(), c.moved),
            (Some("Daily/2024-03-02.md"), 1)
        );
        assert!(disk(&d, "Daily/2024-03-03.md").contains("- [ ] Next"));
        // Moving tasks out of the ambiguous day is refused, naming both notes.
        let (_d2, w2) = ws(&[
            ("Daily/2024-03-01.md", "- [ ] A\n"),
            ("Meetings/2024-03-01.md", "- [ ] B\n"),
        ]);
        let err = w2
            .carry_over("2024-03-02", None, None)
            .unwrap_err()
            .to_string();
        assert!(
            err.contains("Daily/2024-03-01.md") && err.contains("Meetings/2024-03-01.md"),
            "{err}"
        );
        // Moving into it works when the caller names which note.
        let (_d3, w3) = ws(&[
            ("Daily/2024-02-29.md", "- [ ] A\n"),
            ("Daily/2024-03-01.md", "x\n"),
            ("Meetings/2024-03-01.md", "y\n"),
        ]);
        assert!(w3.carry_over("2024-03-01", None, None).is_err());
        let c = w3
            .carry_over("2024-03-01", Some("Daily/2024-03-01.md"), None)
            .unwrap();
        assert_eq!((c.to.as_str(), c.moved), ("Daily/2024-03-01.md", 1));
    }
}
