//! The `mosaic` skill for Claude Code: a short `SKILL.md` and the agent guide by topic, installed
//! in the person's skills folder (`~/.claude/skills/mosaic`).
//!
//! The same files ship as the `mosaic` plugin (`plugins/mosaic`); a test keeps the checked-in copy
//! equal to what this module writes, so the guide has one source (`docs/AGENTS.md`).
//!
//! The skills folder is the person's: install and remove touch only the files listed by `files`,
//! never anything else that is in the folder.

use crate::agent_guide;
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// The skill's name, and its folder's.
pub const NAME: &str = "mosaic";

const SKILL: &str = include_str!("../../../plugins/mosaic/skills/mosaic/SKILL.md");

/// What marks a `SKILL.md` as Mosaic's, in every version: one without it is the person's own
/// skill that happens to be named `mosaic`, and is left alone.
const MARKER: &str = "<!-- mosaic-skill:";

/// The skill's files: path inside its folder, and content.
pub fn files() -> Vec<(String, String)> {
    let mut files = vec![
        ("SKILL.md".to_string(), SKILL.to_string()),
        ("reference/rules.md".to_string(), agent_guide::rules()),
    ];
    for topic in agent_guide::TOPICS {
        let text = agent_guide::topic(topic.name).expect("a listed topic exists");
        files.push((format!("reference/{}.md", topic.name), text));
    }
    files
}

/// Where Claude Code looks for the person's skills: `$CLAUDE_CONFIG_DIR/skills`, else
/// `~/.claude/skills`; the skill is the `mosaic` folder in it.
pub fn default_dir() -> Option<PathBuf> {
    let base = match std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        Some(dir) => PathBuf::from(dir),
        None => PathBuf::from(std::env::var_os("HOME")?).join(".claude"),
    };
    Some(base.join("skills").join(NAME))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum SkillState {
    /// None of the skill's files is there.
    Missing,
    /// Every file is there, as this version of Mosaic writes it.
    Current,
    /// Some file is missing or differs: an older Mosaic wrote it, or it was edited.
    Outdated,
    /// The folder holds a `SKILL.md` Mosaic didn't write: someone's own skill with this name.
    /// Install and remove refuse to touch it.
    Foreign,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SkillStatus {
    /// The skill's folder.
    pub path: String,
    pub state: SkillState,
}

pub fn status(dir: &Path) -> SkillStatus {
    let files = files();
    let on_disk: Vec<Option<String>> = files
        .iter()
        .map(|(rel, _)| std::fs::read_to_string(dir.join(rel)).ok())
        .collect();
    // Read by name, so the order of `files()` never decides whose skill this is.
    let theirs =
        std::fs::read_to_string(dir.join("SKILL.md")).is_ok_and(|skill| !skill.contains(MARKER));
    let state = if theirs {
        SkillState::Foreign
    } else if on_disk.iter().all(Option::is_none) {
        SkillState::Missing
    } else if files
        .iter()
        .zip(&on_disk)
        .all(|((_, text), found)| found.as_deref() == Some(text))
    {
        SkillState::Current
    } else {
        SkillState::Outdated
    };
    SkillStatus {
        path: dir.display().to_string(),
        state,
    }
}

fn io(path: &Path) -> impl Fn(std::io::Error) -> Error + '_ {
    move |source| Error::Io {
        path: path.display().to_string(),
        source,
    }
}

/// A skill named `mosaic` that Mosaic didn't write stays as it is.
fn refuse_foreign(dir: &Path) -> Result<()> {
    if status(dir).state == SkillState::Foreign {
        return Err(Error::Invalid(format!(
            "{} holds a skill named `{NAME}` that Mosaic didn't write; rename or move it first",
            dir.display()
        )));
    }
    Ok(())
}

/// Writes the skill's files into `dir`, replacing older copies of them and nothing else. Each
/// file appears whole or not at all.
pub fn install(dir: &Path) -> Result<SkillStatus> {
    refuse_foreign(dir)?;
    for (rel, text) in files() {
        let target = dir.join(&rel);
        let parent = target.parent().unwrap_or(dir);
        std::fs::create_dir_all(parent).map_err(io(parent))?;
        if std::fs::read_to_string(&target).is_ok_and(|found| found == text) {
            continue;
        }
        let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(io(parent))?;
        std::io::Write::write_all(&mut tmp, text.as_bytes()).map_err(io(&target))?;
        tmp.persist(&target).map_err(|e| io(&target)(e.error))?;
    }
    Ok(status(dir))
}

/// Removes the skill's files from `dir`, then its folders when nothing else is left in them.
pub fn remove(dir: &Path) -> Result<SkillStatus> {
    refuse_foreign(dir)?;
    for (rel, _) in files() {
        let target = dir.join(&rel);
        match std::fs::remove_file(&target) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(io(&target)(e)),
        }
    }
    // `remove_dir` refuses a folder that still holds something: the person's files stay.
    let _ = std::fs::remove_dir(dir.join("reference"));
    let _ = std::fs::remove_dir(dir);
    Ok(status(dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installing_writes_the_skill_and_reports_it_current() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("skills/mosaic");
        assert_eq!(status(&dir).state, SkillState::Missing);
        assert_eq!(install(&dir).unwrap().state, SkillState::Current);
        let skill = std::fs::read_to_string(dir.join("SKILL.md")).unwrap();
        assert!(skill.starts_with("---\nname: mosaic\n"), "{skill}");
        for name in ["rules", "notes", "canvas", "workflows", "planner"] {
            let text = std::fs::read_to_string(dir.join(format!("reference/{name}.md"))).unwrap();
            assert!(text.starts_with("# "), "{name}");
            assert!(
                skill.contains(&format!("reference/{name}.md")),
                "SKILL.md doesn't point at {name}"
            );
        }
        // No leftovers from writing each file through a temporary one.
        let count = |d: &Path| std::fs::read_dir(d).unwrap().count();
        assert_eq!((count(&dir), count(&dir.join("reference"))), (2, 5));
    }

    #[test]
    fn an_edited_or_older_copy_is_outdated_and_an_update_replaces_only_the_skills_files() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("mosaic");
        install(&dir).unwrap();
        std::fs::write(dir.join("reference/canvas.md"), "an older guide").unwrap();
        std::fs::write(dir.join("reference/mine.md"), "my notes").unwrap();
        std::fs::write(dir.join("NOTES.txt"), "kept").unwrap();
        assert_eq!(status(&dir).state, SkillState::Outdated);
        assert_eq!(install(&dir).unwrap().state, SkillState::Current);
        assert_eq!(
            std::fs::read_to_string(dir.join("reference/mine.md")).unwrap(),
            "my notes"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("NOTES.txt")).unwrap(),
            "kept"
        );
        // One missing file is outdated too, not missing.
        std::fs::remove_file(dir.join("SKILL.md")).unwrap();
        assert_eq!(status(&dir).state, SkillState::Outdated);
    }

    #[test]
    fn removing_takes_the_skills_files_and_leaves_what_the_person_added() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("mosaic");
        install(&dir).unwrap();
        assert_eq!(remove(&dir).unwrap().state, SkillState::Missing);
        assert!(!dir.exists(), "an empty skill folder is left behind");
        // Removing what isn't there is fine.
        assert_eq!(remove(&dir).unwrap().state, SkillState::Missing);

        install(&dir).unwrap();
        std::fs::write(dir.join("reference/mine.md"), "my notes").unwrap();
        assert_eq!(remove(&dir).unwrap().state, SkillState::Missing);
        assert_eq!(
            std::fs::read_to_string(dir.join("reference/mine.md")).unwrap(),
            "my notes"
        );
        assert!(!dir.join("SKILL.md").exists());
    }

    #[test]
    fn a_skill_of_the_same_name_that_mosaic_didnt_write_is_left_alone() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("mosaic");
        std::fs::create_dir_all(dir.join("reference")).unwrap();
        let own = "---\nname: mosaic\ndescription: my tile-laying skill\n---\nGrout last.\n";
        std::fs::write(dir.join("SKILL.md"), own).unwrap();
        std::fs::write(dir.join("reference/rules.md"), "my rules").unwrap();
        assert_eq!(status(&dir).state, SkillState::Foreign);
        for refused in [install(&dir), remove(&dir)] {
            let e = refused.unwrap_err();
            assert_eq!(e.code(), "invalid");
            assert!(e.to_string().contains("Mosaic didn't write"), "{e}");
        }
        assert_eq!(std::fs::read_to_string(dir.join("SKILL.md")).unwrap(), own);
        assert_eq!(
            std::fs::read_to_string(dir.join("reference/rules.md")).unwrap(),
            "my rules"
        );

        // Mosaic's own, edited or from another version, still carries the mark: it is outdated.
        std::fs::write(
            dir.join("SKILL.md"),
            format!("{MARKER} an older one -->\nold text"),
        )
        .unwrap();
        assert_eq!(status(&dir).state, SkillState::Outdated);
        assert!(
            SKILL.contains(MARKER),
            "this version's SKILL.md lost its mark"
        );
    }

    /// The plugin in `plugins/mosaic` ships the same files. Regenerate the checked-in copies with
    /// `MOSAIC_UPDATE_SKILL=1 cargo test -p mosaic-core skill` after changing `docs/AGENTS.md`.
    #[test]
    fn the_plugins_copy_of_the_skill_is_what_this_version_installs() {
        let plugin =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../plugins/mosaic/skills/mosaic");
        let update = std::env::var_os("MOSAIC_UPDATE_SKILL").is_some();
        let files = files();
        for (rel, text) in &files {
            let path = plugin.join(rel);
            if update {
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(&path, text).unwrap();
            }
            let found = std::fs::read_to_string(&path).unwrap_or_default();
            assert!(
                &found == text,
                "plugins/mosaic/skills/mosaic/{rel} is not what docs/AGENTS.md produces: run \
                 `MOSAIC_UPDATE_SKILL=1 cargo test -p mosaic-core skill` and commit the result"
            );
        }
        // Nothing the plugin ships is unknown to the installer (it could never be updated).
        let reference: Vec<String> = std::fs::read_dir(plugin.join("reference"))
            .unwrap()
            .map(|e| format!("reference/{}", e.unwrap().file_name().to_string_lossy()))
            .collect();
        for rel in reference {
            assert!(
                files.iter().any(|(known, _)| known == &rel),
                "{rel} is not installed by `mosaic skill install`"
            );
        }
    }
}
