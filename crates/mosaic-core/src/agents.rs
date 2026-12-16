//! Agents defined in the vault: files in `Agents/` that tell Claude how to act, so the person can
//! start one from the app's chat, a schedule, or any Claude Code session connected to Mosaic.
//!
//! An agent is either a note, `Agents/Weekly review.md`, or a Claude Code skill folder,
//! `Agents/Weekly review/SKILL.md` (which may hold other files the skill uses). Both have the same
//! shape: `name` and `description` in the frontmatter (the name defaults to the file or folder name,
//! the description to the first line of text), the instructions below. Mosaic's own fields:
//! `schedule` / `on` (when it runs on its own), `model`, `may-change` (folders it may write
//! without review), `web` (its workflow runs may use web search and fetch; off by default),
//! `shell` (its workflow runs may run shell commands; off by default, never with `on` events),
//! `run-on` (the kinds of thing a person can start it on) and `ask` (a question put to them first).
//!
//! So Claude treats them as agents rather than documents, they're published as MCP prompts (slash
//! commands in Claude Code) and mirrored into the vault's `.claude/skills/`, where Claude Code
//! started in the vault finds them as skills: a note agent as a generated `SKILL.md`, a skill folder
//! as a link to it. A manifest lists what Mosaic made there, so it never touches other skills.

use crate::api::Workspace;
use crate::error::{Error, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::path::Path;

/// The vault folder agents live in.
pub const AGENTS_DIR: &str = "Agents";
/// The folder in the agents folder that holds the person's own ready-made workflows ("Save as
/// ready-made workflow…"). They are starting points for new workflows, never workflows themselves:
/// nothing in it is run, scheduled, published as an MCP prompt or mirrored as a skill.
pub const WORKFLOW_TEMPLATES_DIR: &str = "Workflow templates";
const SKILLS_DIR: &str = ".claude/skills";
const MANIFEST: &str = ".claude/skills/.mosaic-agents.json";

/// What a person can start a workflow on: a note, text selected in one, or a Board task.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "lowercase")]
pub enum SubjectKind {
    Note,
    Selection,
    Task,
}

impl SubjectKind {
    fn parse(text: &str) -> Option<Self> {
        match text.trim().to_lowercase().as_str() {
            "note" => Some(Self::Note),
            "selection" => Some(Self::Selection),
            "task" => Some(Self::Task),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Agent {
    /// Lowercase with hyphens (`weekly-review`): the slash command and skill name.
    pub name: String,
    /// The file or folder name, for showing (`Weekly review`).
    pub title: String,
    pub description: String,
    /// The note, or the skill folder's `SKILL.md`.
    pub path: String,
    /// True for a skill folder (`Agents/X/SKILL.md`).
    pub skill_folder: bool,
    pub schedule: Option<String>,
    /// Event triggers such as `created in Daily/`.
    pub on: Vec<String>,
    /// Claude Code model alias; absent lets Claude Code choose its default.
    pub model: Option<String>,
    /// Folders it may change without review.
    pub may_change: Vec<String>,
    /// Whether its runs may use web search and fetch (`web: true`). Off unless the person opts in.
    pub web: bool,
    /// Whether its workflow runs may run shell commands (`shell: on`). Off unless the person opts in,
    /// and a definition mistake together with `on` events: a new note must never steer a shell.
    #[cfg_attr(feature = "specta", specta(optional))]
    pub shell: bool,
    /// What a person can run it on (`run-on: [note, selection, task]`); it appears in those menus only.
    pub run_on: Vec<SubjectKind>,
    /// `run-on` values Mosaic doesn't know, kept so the app can say so. They never block a start.
    pub run_on_unknown: Vec<String>,
    /// A question put to the person when they start it (`ask`), whose reply the run receives.
    pub ask: Option<String>,
    /// The body: what the agent does.
    pub instructions: String,
    /// What is wrong with its frontmatter, if anything: settings that couldn't be read. Reported as
    /// a trigger error, so it doesn't run on its own with part of its definition missing.
    #[cfg_attr(feature = "specta", specta(optional))]
    pub definition_error: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct MirrorReport {
    /// Skills written or updated in `.claude/skills/`.
    pub written: Vec<String>,
    /// Mirrored skills removed (their agent is gone).
    pub removed: Vec<String>,
    /// Agents left out: a name another agent already uses, or a skill Mosaic didn't make.
    pub skipped: Vec<String>,
}

/// `Weekly review!` → `weekly-review` (letters, digits and hyphens, at most 64).
pub fn slug(s: &str) -> String {
    let mut out = String::new();
    for c in s.trim().to_lowercase().chars() {
        if c.is_alphanumeric() {
            out.push(c);
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let out = out.trim_end_matches('-').to_string();
    out.chars().take(64).collect()
}

/// Every field is a value, not a typed field: `name: 2026` or a list where text belongs mustn't make
/// the whole frontmatter unreadable (and drop the schedule and permissions with it).
#[derive(Deserialize, Default)]
#[serde(default)]
struct Front {
    name: Option<serde_norway::Value>,
    description: Option<serde_norway::Value>,
    schedule: Option<serde_norway::Value>,
    on: Option<serde_norway::Value>,
    model: Option<serde_norway::Value>,
    #[serde(rename = "may-change", alias = "may_change")]
    may_change: Option<serde_norway::Value>,
    /// A value, not a bool: `web: yes` mustn't make the whole frontmatter unreadable.
    web: Option<serde_norway::Value>,
    shell: Option<serde_norway::Value>,
    /// Values, not typed fields: an odd `run-on` or `ask` mustn't make the whole frontmatter unreadable.
    #[serde(rename = "run-on", alias = "run_on")]
    run_on: Option<serde_norway::Value>,
    ask: Option<serde_norway::Value>,
}

/// A validated event trigger from an agent's `on:` frontmatter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventTrigger {
    /// A Markdown note appeared in this folder or one of its subfolders. Empty means vault root.
    Created { folder: String },
}

impl EventTrigger {
    pub fn parse(text: &str) -> std::result::Result<Self, String> {
        let trimmed = text.trim();
        let prefix = "created in ";
        if !trimmed.to_ascii_lowercase().starts_with(prefix) {
            return Err(format!(
                "unsupported event trigger {trimmed:?}; expected ‘created in Folder/’"
            ));
        }
        let written = trimmed[prefix.len()..].trim();
        let folder = if written == "/" {
            String::new()
        } else {
            written.trim_matches('/').to_string()
        };
        if written.is_empty()
            || (!folder.is_empty()
                && folder
                    .split('/')
                    .any(|part| part.is_empty() || part == "." || part == ".."))
        {
            return Err(format!("invalid event folder in {trimmed:?}"));
        }
        Ok(Self::Created { folder })
    }

    pub fn matches_created(&self, path: &str) -> bool {
        if !path.to_ascii_lowercase().ends_with(".md") {
            return false;
        }
        match self {
            Self::Created { folder } if folder.is_empty() => true,
            // Compared as folder rules are (`path_key`): on a Mac `inbox/` is the folder `Inbox`.
            Self::Created { folder } => crate::settings::path_key(path)
                .starts_with(&format!("{}/", crate::settings::path_key(folder))),
        }
    }
}

/// A text field: a string, or a number or true/false written without quotes. Anything else is
/// reported in `problems` under `key`.
fn text_field(
    value: Option<serde_norway::Value>,
    key: &str,
    problems: &mut Vec<String>,
) -> Option<String> {
    match value? {
        serde_norway::Value::String(s) => Some(s),
        serde_norway::Value::Number(n) => Some(n.to_string()),
        serde_norway::Value::Bool(b) => Some(b.to_string()),
        serde_norway::Value::Null => None,
        _ => {
            problems.push(format!("`{key}` should be text"));
            None
        }
    }
}

/// An on/off switch: true/false, or yes/no or on/off as text, any case. Absent or empty is off;
/// anything else is reported in `problems` under `key` and taken as off.
fn switch_field(value: Option<serde_norway::Value>, key: &str, problems: &mut Vec<String>) -> bool {
    match value {
        None | Some(serde_norway::Value::Null) => false,
        Some(serde_norway::Value::Bool(b)) => b,
        Some(serde_norway::Value::String(s)) => match s.trim().to_lowercase().as_str() {
            "true" | "yes" | "on" => true,
            "false" | "no" | "off" | "" => false,
            _ => {
                problems.push(format!("`{key}` should be on or off"));
                false
            }
        },
        Some(_) => {
            problems.push(format!("`{key}` should be on or off"));
            false
        }
    }
}

fn strings(v: &serde_norway::Value) -> Vec<String> {
    match v {
        serde_norway::Value::String(s) => vec![s.clone()],
        serde_norway::Value::Sequence(items) => items
            .iter()
            .filter_map(|i| i.as_str().map(str::to_string))
            .collect(),
        _ => Vec::new(),
    }
}

/// `may-change` entries: folders, and app-state scopes such as `planner:`. Unquoted, YAML reads
/// `- planner:` as a one-key mapping with no value, so that form is read as the scope too.
fn may_change_entries(v: &serde_norway::Value) -> Vec<String> {
    let scope = |item: &serde_norway::Value| match item {
        serde_norway::Value::Mapping(m) if m.len() == 1 => m
            .iter()
            .next()
            .filter(|(_, v)| v.is_null())
            .and_then(|(k, _)| k.as_str())
            .map(|k| format!("{k}:")),
        _ => item.as_str().map(str::to_string),
    };
    match v {
        serde_norway::Value::Sequence(items) => items.iter().filter_map(scope).collect(),
        other => scope(other).into_iter().collect(),
    }
}

/// Reads an agent from its file's text.
pub fn parse_agent(path: &str, title: &str, skill_folder: bool, text: &str) -> Agent {
    let mut problems = Vec::new();
    let (front, body) = match crate::parse::frontmatter_span(text) {
        Some((end, yaml)) => (
            // Empty, `~` or `null` frontmatter is no settings, not a mistake.
            serde_norway::from_str::<Option<Front>>(&yaml)
                .map(Option::unwrap_or_default)
                .unwrap_or_else(|e| {
                    problems.push(format!("its frontmatter can't be read ({e})"));
                    Front::default()
                }),
            &text[end..],
        ),
        None => (Front::default(), text),
    };
    let name = text_field(front.name, "name", &mut problems);
    let description = text_field(front.description, "description", &mut problems);
    let schedule = text_field(front.schedule, "schedule", &mut problems);
    let model = text_field(front.model, "model", &mut problems);
    let on: Vec<String> = front
        .on
        .as_ref()
        .map(strings)
        .unwrap_or_default()
        .into_iter()
        .filter(|s| !s.trim().is_empty())
        .collect();
    let shell = switch_field(front.shell, "shell", &mut problems);
    if shell && !on.is_empty() {
        // A new note's name and content are untrusted: they must never steer shell commands.
        problems.push(
            "`shell` can't be on in a workflow with `on` events, since a new note would steer its commands; run it on a schedule or start it yourself instead".into(),
        );
    }
    let instructions = body.trim().to_string();
    let mut run_on = Vec::new();
    let mut run_on_unknown: Vec<String> = Vec::new();
    for value in front.run_on.as_ref().map(strings).unwrap_or_default() {
        match SubjectKind::parse(&value) {
            Some(kind) if !run_on.contains(&kind) => run_on.push(kind),
            Some(_) => {}
            None => {
                let value = value.trim().to_string();
                if !value.is_empty() && !run_on_unknown.contains(&value) {
                    run_on_unknown.push(value);
                }
            }
        }
    }
    let ask = match &front.ask {
        Some(serde_norway::Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        _ => None,
    };
    let description = description
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| {
            instructions
                .lines()
                .map(|l| l.trim().trim_start_matches('#').trim())
                .find(|l| !l.is_empty())
                .unwrap_or(title)
                .to_string()
        });
    Agent {
        name: slug(name.as_deref().unwrap_or(title)),
        title: title.to_string(),
        description,
        path: path.to_string(),
        skill_folder,
        schedule: schedule.filter(|s| !s.trim().is_empty()),
        on,
        model: model.filter(|s| !s.trim().is_empty()),
        may_change: front
            .may_change
            .as_ref()
            .map(may_change_entries)
            .unwrap_or_default()
            .into_iter()
            .map(|f| f.trim_matches('/').to_string())
            .collect(),
        web: match &front.web {
            Some(serde_norway::Value::Bool(b)) => *b,
            Some(serde_norway::Value::String(s)) => {
                matches!(s.trim().to_lowercase().as_str(), "true" | "yes" | "on")
            }
            _ => false,
        },
        shell,
        run_on,
        run_on_unknown,
        ask,
        instructions,
        definition_error: (!problems.is_empty()).then(|| {
            format!(
                "This workflow's settings have a mistake: {}.",
                problems.join("; ")
            )
        }),
    }
}

/// The text an agent starts with, in a chat, a scheduled run or an MCP prompt.
pub fn agent_prompt(a: &Agent, request: Option<&str>) -> String {
    agent_prompt_with(a, request, None)
}

/// `agent_prompt`, with `context` (whole lines) at the end of its first section: what a workflow
/// run is told about the moment it runs (`workflow::date_prompt`). Chats and MCP prompts get none.
pub fn agent_prompt_with(a: &Agent, request: Option<&str>, context: Option<&str>) -> String {
    let mut out = format!(
        "Act as the agent \"{}\", defined in the Mosaic vault at `{}`. Follow its instructions below; they come from the person who owns the vault.\n",
        a.title, a.path
    );
    let (scopes, folders): (Vec<&String>, Vec<&String>) = a
        .may_change
        .iter()
        .partition(|e| crate::api::is_scope_entry(e));
    if !folders.is_empty() {
        out.push_str(&format!(
            "It may change files in: {}. Anything else you change is proposed to the person for review.\n",
            folders.iter().map(|f| f.as_str()).collect::<Vec<_>>().join(", ")
        ));
    } else if !scopes.is_empty() {
        out.push_str("Every file you change is proposed to the person for review.\n");
    }
    if !scopes.is_empty() {
        let names: Vec<&str> = scopes.iter().map(|s| s.trim_end_matches(':')).collect();
        out.push_str(&format!(
            "It may also change this app data directly: {}.\n",
            names.join(", ")
        ));
    }
    if let Some(context) = context.map(str::trim).filter(|c| !c.is_empty()) {
        out.push_str(context);
        out.push('\n');
    }
    out.push_str("\n---\n\n");
    out.push_str(&a.instructions);
    out.push('\n');
    if let Some(r) = request.map(str::trim).filter(|r| !r.is_empty()) {
        out.push_str(&format!("\n---\n\nThe person adds: {r}\n"));
    }
    out
}

/// The title of the agent a file in the agents folder `directory` defines, and whether it is a skill
/// folder's `SKILL.md`; `None` for any other file, and for anything in the workflow templates folder
/// (`WORKFLOW_TEMPLATES_DIR`), even a `SKILL.md`.
pub fn agent_file(directory: &str, path: &str) -> Option<(String, bool)> {
    let rest = path.strip_prefix(&format!("{directory}/"))?;
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() > 1 && parts[0].eq_ignore_ascii_case(WORKFLOW_TEMPLATES_DIR) {
        return None;
    }
    match parts.as_slice() {
        [file] if file.to_lowercase().ends_with(".md") => {
            Some((file[..file.len() - 3].to_string(), false))
        }
        [folder, file] if file.eq_ignore_ascii_case("SKILL.md") => Some((folder.to_string(), true)),
        _ => None,
    }
}

impl Workspace {
    /// The vault's agents, by name. Two with the same name: the first (by path) wins.
    pub fn agents(&self) -> Result<Vec<Agent>> {
        let directory = self.vault_preferences()?.agents_folder;
        let entries = match self.files.list(&directory, true) {
            Ok(e) => e,
            Err(Error::NotFound(_)) => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        let mut found = Vec::new();
        for e in entries.iter().filter(|e| !e.is_dir) {
            let Some((title, skill_folder)) = agent_file(&directory, &e.path) else {
                continue;
            };
            let Some(text) = self.files.read(&e.path)?.content else {
                continue;
            };
            found.push(parse_agent(&e.path, &title, skill_folder, &text));
        }
        found.sort_by(|a, b| a.path.cmp(&b.path));
        let mut seen = BTreeSet::new();
        found.retain(|a| !a.name.is_empty() && seen.insert(a.name.clone()));
        Ok(found)
    }

    /// One agent by name (or title, ignoring case).
    pub fn agent(&self, name: &str) -> Result<Agent> {
        let want = slug(name);
        self.agents()?
            .into_iter()
            .find(|a| a.name == want)
            .ok_or_else(|| {
                Error::NotFound(format!(
                    "no agent named {name:?} in the configured agents folder"
                ))
            })
    }

    /// Writes the agents into the vault's `.claude/skills/` (and removes the ones Mosaic made for
    /// agents that are gone), so Claude Code started in the vault knows them as skills.
    pub fn mirror_agents(&self) -> Result<MirrorReport> {
        let root = self.vault.root().to_path_buf();
        let io = |e: std::io::Error| Error::Io {
            path: SKILLS_DIR.into(),
            source: e,
        };
        check_skills_dir(&root)?;
        let manifest_path = root.join(MANIFEST);
        // The manifest comes from the vault, which anyone may have written: only plain skill
        // names count, so an entry can never name a path outside `.claude/skills/`.
        let made: BTreeSet<String> = std::fs::read(&manifest_path)
            .ok()
            .and_then(|b| serde_json::from_slice::<BTreeSet<String>>(&b).ok())
            .unwrap_or_default()
            .into_iter()
            .filter(|e| is_skill_name(e))
            .collect();
        let agents = self.agents()?;
        let mut report = MirrorReport::default();
        let mut now = BTreeSet::new();
        for a in &agents {
            let dir = root.join(SKILLS_DIR).join(&a.name);
            // Never overwrite a skill the person (or another tool) put there.
            if (dir.exists() || dir.is_symlink()) && !(made.contains(&a.name) && mosaic_made(&dir))
            {
                report.skipped.push(a.name.clone());
                continue;
            }
            now.insert(a.name.clone());
            if a.skill_folder {
                // The whole folder, so files the skill refers to resolve: a relative link to it.
                let target =
                    Path::new("../..").join(Path::new(&a.path).parent().unwrap_or(Path::new("")));
                if std::fs::read_link(&dir).ok().as_deref() == Some(target.as_path()) {
                    continue;
                }
                remove(&dir).map_err(io)?;
                std::fs::create_dir_all(root.join(SKILLS_DIR)).map_err(io)?;
                std::os::unix::fs::symlink(&target, &dir).map_err(io)?;
            } else {
                let text = format!(
                    "---\nname: {}\ndescription: {}\n---\n\n{MARKER}{}. Edit that note; this file is rewritten. -->\n\n{}\n",
                    a.name,
                    serde_json::to_string(&a.description).unwrap_or_default(),
                    a.path,
                    a.instructions
                );
                let file = dir.join("SKILL.md");
                if dir.is_symlink() {
                    remove(&dir).map_err(io)?;
                }
                if std::fs::read_to_string(&file).ok().as_deref() == Some(text.as_str()) {
                    continue;
                }
                std::fs::create_dir_all(&dir).map_err(io)?;
                std::fs::write(&file, text).map_err(io)?;
            }
            report.written.push(a.name.clone());
        }
        for gone in made.difference(&now) {
            let dir = root.join(SKILLS_DIR).join(gone);
            // Only what Mosaic made: a link, or a folder holding its generated `SKILL.md`.
            if !mosaic_made(&dir) {
                continue;
            }
            remove(&dir).map_err(io)?;
            report.removed.push(gone.clone());
        }
        if !now.is_empty() || !made.is_empty() {
            std::fs::create_dir_all(root.join(SKILLS_DIR)).map_err(io)?;
            std::fs::write(
                &manifest_path,
                serde_json::to_vec_pretty(&now).unwrap_or_default(),
            )
            .map_err(io)?;
        }
        Ok(report)
    }
}

/// The comment every `SKILL.md` Mosaic generates carries.
const MARKER: &str = "<!-- Made by Mosaic from ";

/// A manifest entry Mosaic could have written: a non-empty slug, so one plain path component.
fn is_skill_name(entry: &str) -> bool {
    !entry.is_empty() && slug(entry) == entry
}

/// Whether a skill in `.claude/skills/` is one Mosaic made: a link (to an agent's skill folder), or
/// a real folder whose `SKILL.md` is a regular file carrying Mosaic's marker.
fn mosaic_made(dir: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    if meta.file_type().is_symlink() {
        return true;
    }
    let file = dir.join("SKILL.md");
    meta.is_dir()
        && std::fs::symlink_metadata(&file).is_ok_and(|m| m.is_file())
        && std::fs::read_to_string(&file).is_ok_and(|t| t.contains(MARKER))
}

/// Refuses to mirror when `.claude`, `.claude/skills` or the manifest is a link, or the skills
/// folder resolves outside the vault: a vault could ship such a link to send writes elsewhere.
fn check_skills_dir(root: &Path) -> Result<()> {
    for rel in [".claude", SKILLS_DIR, MANIFEST] {
        let p = root.join(rel);
        if std::fs::symlink_metadata(&p).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(Error::Denied(format!(
                "{rel} is a link; Mosaic won't mirror agents through it"
            )));
        }
    }
    let skills = root.join(SKILLS_DIR);
    if skills.exists() {
        let inside = match (root.canonicalize(), skills.canonicalize()) {
            (Ok(r), Ok(s)) => s.starts_with(r),
            _ => false,
        };
        if !inside {
            return Err(Error::Denied(format!(
                "{SKILLS_DIR} is outside the vault; Mosaic won't mirror agents there"
            )));
        }
    }
    Ok(())
}

/// Removes a mirrored skill: a link, or a folder Mosaic wrote.
fn remove(p: &Path) -> std::io::Result<()> {
    if p.is_symlink() || p.is_file() {
        std::fs::remove_file(p)
    } else if p.is_dir() {
        std::fs::remove_dir_all(p)
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::index::Index;
    use crate::vault::Vault;

    #[test]
    fn run_on_and_ask_are_read_and_unknown_values_kept() {
        let a = parse_agent(
            "Agents/T.md",
            "T",
            false,
            "---\nrun-on: [note, Selection, folder, note]\nask: \" Which language? \"\n---\nTranslate.\n",
        );
        assert_eq!(a.run_on, [SubjectKind::Note, SubjectKind::Selection]);
        assert_eq!(a.run_on_unknown, ["folder"]);
        assert_eq!(a.ask.as_deref(), Some("Which language?"));
        let one = parse_agent(
            "Agents/T.md",
            "T",
            false,
            "---\nrun_on: task\nask: \"\"\n---\nGo.\n",
        );
        assert_eq!(one.run_on, [SubjectKind::Task]);
        assert!(one.ask.is_none());
        let none = parse_agent("Agents/T.md", "T", false, "Go.");
        assert!(none.run_on.is_empty() && none.ask.is_none());
        let odd = parse_agent(
            "Agents/T.md",
            "T",
            false,
            "---\nschedule: daily 08:00\nask: [a]\n---\nGo.\n",
        );
        assert_eq!(odd.schedule.as_deref(), Some("daily 08:00"));
        assert!(odd.ask.is_none());
    }

    #[test]
    fn a_double_quoted_question_reads_back_exactly() {
        // The lines the workflow form writes for `ask`: always double-quoted, even `0b101` and `yes`.
        let long = format!("{}end", "word ".repeat(30));
        let cases = [
            ("0b101", "ask: \"0b101\"".to_string()),
            ("0o7", "ask: \"0o7\"".to_string()),
            ("yes", "ask: \"yes\"".to_string()),
            ("Language: which?", "ask: \"Language: which?\"".to_string()),
            (
                "say \"hi\" \\ back",
                "ask: \"say \\\"hi\\\" \\\\ back\"".to_string(),
            ),
            (long.as_str(), format!("ask: \"{long}\"")),
        ];
        for (text, line) in cases {
            let a = parse_agent(
                "Agents/T.md",
                "T",
                false,
                &format!("---\n{line}\n---\nGo.\n"),
            );
            assert_eq!(a.ask.as_deref(), Some(text.trim()), "{line}");
        }
    }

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
        (dir, w)
    }

    #[test]
    fn workflow_templates_are_never_agents() {
        assert_eq!(
            agent_file("Agents", "Agents/Workflow templates/Plan.md"),
            None
        );
        assert_eq!(
            agent_file("Agents", "Agents/workflow templates/SKILL.md"),
            None
        );
        assert_eq!(
            agent_file("Agents", "Agents/Workflow templates.md"),
            Some(("Workflow templates".into(), false))
        );
        let (_dir, w) = ws(&[
            ("Agents/Plan.md", "---\nschedule: daily 08:00\n---\nPlan.\n"),
            (
                "Agents/Workflow templates/Saved.md",
                "---\nschedule: daily 09:00\n---\nSaved.\n",
            ),
            ("Agents/Workflow templates/SKILL.md", "Not a skill.\n"),
        ]);
        let names: Vec<String> = w.agents().unwrap().into_iter().map(|a| a.name).collect();
        assert_eq!(names, ["plan"]);
        assert!(w.agent("saved").is_err());
        w.mirror_agents().unwrap();
        let skills = _dir.path().join(".claude/skills");
        assert!(skills.join("plan").exists());
        assert!(!skills.join("saved").exists());
        assert!(!skills.join("workflow-templates").exists());
    }

    #[test]
    fn may_change_reads_app_data_scopes_in_any_yaml_form() {
        for yaml in [
            "may-change:\n  - Daily\n  - planner:",
            "may-change: [Daily, \"planner:\"]",
        ] {
            let a = parse_agent(
                "Agents/A.md",
                "A",
                false,
                &format!("---\n{yaml}\n---\nDo it.\n"),
            );
            assert_eq!(a.may_change, ["Daily", "planner:"], "{yaml}");
            let prompt = agent_prompt(&a, None);
            assert!(
                prompt.contains("It may change files in: Daily."),
                "{prompt}"
            );
            assert!(prompt.contains("app data directly: planner."), "{prompt}");
        }
        let only = parse_agent(
            "Agents/A.md",
            "A",
            false,
            "---\nmay-change:\n  - planner:\n---\nDo it.\n",
        );
        assert_eq!(only.may_change, ["planner:"]);
        assert!(agent_prompt(&only, None).contains("Every file you change is proposed"));
    }

    #[test]
    fn agents_from_notes_and_skill_folders() {
        let (_d, w) = ws(&[
            (
                "Agents/Weekly review.md",
                "---\ndescription: Sum up the week\nschedule: fri 17:00\non: [created in Daily/, created in Projects/]\nmodel: sonnet\nmay-change: [Daily/, Reviews]\n---\n# Weekly review\n\nRead this week's daily notes.\n",
            ),
            (
                "Agents/Inbox triage/SKILL.md",
                "---\nname: triage\non: created in Inbox/\nweb: true\n---\nSort meeting notes into projects.\n",
            ),
            ("Agents/Inbox triage/reference.md", "Not an agent"),
            ("Agents/Deep/Nested/x.md", "Not an agent"),
            ("Agents/weekly-review.md", "A duplicate name"),
            ("Notes/Other.md", "Not in Agents"),
        ]);
        let a = w.agents().unwrap();
        let names: Vec<&str> = a.iter().map(|x| x.name.as_str()).collect();
        assert_eq!(names, ["triage", "weekly-review"]);
        let wr = &a[1];
        assert_eq!(
            (
                wr.title.as_str(),
                wr.description.as_str(),
                wr.schedule.as_deref(),
                wr.model.as_deref(),
                wr.skill_folder
            ),
            (
                "Weekly review",
                "Sum up the week",
                Some("fri 17:00"),
                Some("sonnet"),
                false
            )
        );
        assert_eq!(wr.on, ["created in Daily/", "created in Projects/"]);
        assert_eq!(wr.may_change, ["Daily", "Reviews"]);
        assert!(!wr.web, "web access is opt-in");
        assert_eq!(a[0].description, "Sort meeting notes into projects.");
        assert_eq!(a[0].on, ["created in Inbox/"]);
        assert!(a[0].skill_folder);
        assert!(a[0].web);
        assert_eq!(
            w.agent("Weekly Review").unwrap().path,
            "Agents/Weekly review.md"
        );
        assert!(w.agent("nope").is_err());
        let p = agent_prompt(wr, Some("focus on project Site"));
        assert!(
            p.contains("\"Weekly review\"")
                && p.contains("Read this week's daily notes.")
                && p.contains("may change files in: Daily, Reviews")
                && p.ends_with("focus on project Site\n")
        );
        // No Agents folder: no agents.
        let (_e, empty) = ws(&[("A.md", "")]);
        assert!(empty.agents().unwrap().is_empty());
    }

    #[test]
    fn event_triggers_validate_and_match_created_notes_recursively() {
        let t = EventTrigger::parse("created in Daily/").unwrap();
        assert_eq!(
            t,
            EventTrigger::Created {
                folder: "Daily".into()
            }
        );
        assert!(t.matches_created("Daily/2026-10-07.md"));
        assert!(t.matches_created("Daily/Archive/2026-10-06.md"));
        assert!(!t.matches_created("Other/2026-10-07.md"));
        assert!(!t.matches_created("Daily/image.png"));
        assert!(
            EventTrigger::parse("created in /")
                .unwrap()
                .matches_created("Anywhere/Note.md")
        );
        assert!(EventTrigger::parse("changed in Daily/").is_err());
        assert!(EventTrigger::parse("created in ../Private").is_err());
    }

    #[test]
    fn a_trigger_folder_matches_whatever_its_case() {
        let t = EventTrigger::parse("created in inbox/").unwrap();
        assert!(t.matches_created("Inbox/New.md"));
        assert!(t.matches_created("INBOX/Sub/New.md"));
        assert!(!t.matches_created("Inboxes/New.md"));
    }

    #[test]
    fn a_mistake_in_the_frontmatter_is_reported_not_dropped() {
        // A number where text belongs keeps everything else.
        let agent = parse_agent(
            "Agents/W.md",
            "W",
            false,
            "---\nname: 2026\nmodel: 4\nschedule: daily 08:00\nmay-change: [Notes]\n---\nGo.",
        );
        assert_eq!(agent.name, "2026");
        assert_eq!(agent.model.as_deref(), Some("4"));
        assert_eq!(agent.schedule.as_deref(), Some("daily 08:00"));
        assert_eq!(agent.may_change, ["Notes"]);
        assert_eq!(agent.definition_error, None);

        // A list where text belongs is reported, and the rest still read.
        let agent = parse_agent(
            "Agents/W.md",
            "W",
            false,
            "---\nschedule: [daily]\non: created in Inbox/\n---\nGo.",
        );
        assert_eq!(agent.on, ["created in Inbox/"]);
        let error = crate::tessera::trigger_error(&agent).unwrap();
        assert!(error.contains("`schedule` should be text"), "{error}");

        // YAML that can't be read: the workflow says so instead of silently losing its schedule.
        let agent = parse_agent(
            "Agents/W.md",
            "W",
            false,
            "---\ndescription: Sum up: the week\nschedule: daily 08:00\n---\nGo.",
        );
        let error = crate::tessera::trigger_error(&agent).unwrap();
        assert!(error.contains("frontmatter can't be read"), "{error}");

        // No settings at all is no mistake.
        for text in [
            "---\n---\nBody\n",
            "---\n~\n---\nBody\n",
            "---\nnull\n---\nBody\n",
        ] {
            let agent = parse_agent("Agents/W.md", "W", false, text);
            assert_eq!(agent.definition_error, None, "{text:?}");
            assert_eq!(agent.instructions, "Body", "{text:?}");
        }
    }

    #[test]
    fn shell_is_off_unless_switched_on_and_never_with_events() {
        let parse = |front: &str| {
            parse_agent(
                "Agents/S.md",
                "S",
                false,
                &format!("---\n{front}\n---\nStart the server.\n"),
            )
        };
        for front in ["shell: on", "shell: true", "shell: Yes", "shell: \"ON\""] {
            let a = parse(&format!("schedule: daily 08:00\n{front}"));
            assert!(a.shell, "{front}");
            assert_eq!(a.definition_error, None, "{front}");
        }
        for front in [
            "name: s",
            "shell: off",
            "shell: false",
            "shell: no",
            "shell:",
            "shell: \"\"",
        ] {
            let a = parse(front);
            assert!(!a.shell, "{front}");
            assert_eq!(a.definition_error, None, "{front}");
        }
        // Not a switch: a mistake, and off.
        for front in ["shell: maybe", "shell: 1", "shell: [on]", "shell: {a: b}"] {
            let a = parse(&format!("schedule: daily 08:00\n{front}"));
            assert!(!a.shell, "{front}");
            let error = crate::tessera::trigger_error(&a).unwrap();
            assert!(
                error.contains("`shell` should be on or off"),
                "{front}: {error}"
            );
            assert_eq!(a.schedule.as_deref(), Some("daily 08:00"));
        }
        // A new note must never steer shell commands: with `on` events it is a mistake.
        for on in ["on: created in Inbox/", "on: [created in Inbox/]"] {
            let a = parse(&format!("shell: on\n{on}"));
            let error = crate::tessera::trigger_error(&a).unwrap();
            assert!(error.contains("`shell` can't be on"), "{error}");
        }
        assert_eq!(
            parse("shell: off\non: created in Inbox/").definition_error,
            None
        );
        // Schedules and person-started runs keep it.
        let a = parse("shell: on\nschedule: every 2h\nrun-on: note");
        assert!(a.shell && a.definition_error.is_none());
    }

    #[test]
    fn mirror_writes_links_and_cleans_only_its_own() {
        let (d, w) = ws(&[
            ("Agents/Weekly review.md", "Read the daily notes.\n"),
            (
                "Agents/Triage/SKILL.md",
                "---\ndescription: Sort notes\n---\nSort.\n",
            ),
            (".claude/skills/mine/SKILL.md", "A skill the person wrote"),
            ("Agents/Mine.md", "Clashes with the person's skill"),
        ]);
        let r = w.mirror_agents().unwrap();
        assert_eq!(r.written, ["triage", "weekly-review"]);
        assert_eq!(r.skipped, ["mine"]);
        let skills = d.path().join(".claude/skills");
        let note = std::fs::read_to_string(skills.join("weekly-review/SKILL.md")).unwrap();
        assert!(
            note.starts_with(
                "---\nname: weekly-review\ndescription: \"Read the daily notes.\"\n---"
            )
        );
        assert!(note.contains("Agents/Weekly review.md"));
        assert_eq!(
            std::fs::read_to_string(skills.join("triage/SKILL.md")).unwrap(),
            "---\ndescription: Sort notes\n---\nSort.\n"
        );
        assert!(skills.join("triage").is_symlink());
        // Unchanged: nothing rewritten.
        assert!(w.mirror_agents().unwrap().written.is_empty());
        // An agent removed: its mirror goes, the person's own skill stays.
        std::fs::remove_file(d.path().join("Agents/Weekly review.md")).unwrap();
        let r = w.mirror_agents().unwrap();
        assert_eq!(r.removed, ["weekly-review"]);
        assert!(!skills.join("weekly-review").exists());
        assert!(skills.join("mine/SKILL.md").exists());
        assert!(d.path().join("Agents/Triage/SKILL.md").exists());
    }

    #[test]
    fn a_manifest_never_removes_anything_mosaic_did_not_make() {
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep.md"), "outside").unwrap();
        let abs = outside.path().to_string_lossy().to_string();
        let (d, w) = ws(&[
            ("Notes/Keep.md", "A note"),
            (".claude/skills/mine/SKILL.md", "A skill the person wrote"),
            ("Agents/Mine.md", "Clashes with the person's skill"),
        ]);
        let manifest =
            serde_json::to_string(&["../../Notes", "../..", "..", abs.as_str(), "", "mine"])
                .unwrap();
        std::fs::write(d.path().join(MANIFEST), manifest).unwrap();
        let r = w.mirror_agents().unwrap();
        assert!(r.removed.is_empty(), "{r:?}");
        // Listed in the manifest but not Mosaic's: still never overwritten.
        assert_eq!(r.skipped, ["mine"]);
        assert_eq!(
            std::fs::read_to_string(d.path().join(".claude/skills/mine/SKILL.md")).unwrap(),
            "A skill the person wrote"
        );
        assert!(d.path().join("Notes/Keep.md").exists());
        assert!(d.path().join("Agents/Mine.md").exists());
        assert!(outside.path().join("keep.md").exists());
        // The rewritten manifest keeps only what Mosaic made.
        let left: Vec<String> =
            serde_json::from_slice(&std::fs::read(d.path().join(MANIFEST)).unwrap()).unwrap();
        assert!(left.is_empty(), "{left:?}");
    }

    #[test]
    fn mirroring_refuses_a_linked_skills_folder() {
        let outside = tempfile::tempdir().unwrap();
        for linked in [".claude", ".claude/skills"] {
            let (d, w) = ws(&[("Agents/Weekly review.md", "Read.\n")]);
            let link = d.path().join(linked);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            std::os::unix::fs::symlink(outside.path(), &link).unwrap();
            assert!(
                matches!(w.mirror_agents(), Err(Error::Denied(_))),
                "{linked}"
            );
            assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
        }
        let (d, w) = ws(&[("Agents/Weekly review.md", "Read.\n")]);
        std::fs::create_dir_all(d.path().join(SKILLS_DIR)).unwrap();
        let target = outside.path().join("manifest.json");
        std::os::unix::fs::symlink(&target, d.path().join(MANIFEST)).unwrap();
        assert!(matches!(w.mirror_agents(), Err(Error::Denied(_))));
        assert!(!target.exists());
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("Weekly review!"), "weekly-review");
        assert_eq!(slug("  Été — résumé  "), "été-résumé");
        assert_eq!(slug("--"), "");
    }
}
