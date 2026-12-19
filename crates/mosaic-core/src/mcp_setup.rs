//! Registering `mosaic mcp` with Claude Desktop and Claude Code, and checking that it works.
//!
//! Formats, as documented by the clients:
//! - Claude Desktop reads `claude_desktop_config.json` (`{"mcpServers": {name: {command, args}}}`)
//!   from its config folder when it starts. Commands must be absolute paths: it is launched from
//!   the Dock and doesn't have the terminal's PATH.
//! - Claude Code keeps user and local registrations in `~/.claude.json` (or
//!   `$CLAUDE_CONFIG_DIR/.claude.json`): user ones in `mcpServers`, local ones in
//!   `projects[<folder>].mcpServers`. Project ones are in `<folder>/.mcp.json`. When one name is
//!   registered in several scopes, local wins over project, which wins over user (whole entries).

use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

/// The name Mosaic registers itself under in both clients.
pub const SERVER_NAME: &str = "mosaic";

/// A group of MCP tools a registration can limit the server to (`mosaic mcp --tools notes,planner`).
/// Fewer tools listed means less of the client's context spent before the first question.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum Toolset {
    /// Files and notes: reading, searching, editing, links, history.
    Notes,
    /// Board tasks, to-dos and epics.
    Planner,
    /// Calendar events, work sessions, iCal and calendar subscriptions.
    Calendar,
    /// Agents and workflow runs.
    Workflows,
}

impl Toolset {
    pub const ALL: [Toolset; 4] = [
        Toolset::Notes,
        Toolset::Planner,
        Toolset::Calendar,
        Toolset::Workflows,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Toolset::Notes => "notes",
            Toolset::Planner => "planner",
            Toolset::Calendar => "calendar",
            Toolset::Workflows => "workflows",
        }
    }

    /// The sets a `--tools` value names, in `ALL`'s order and without repeats. `all` is every set.
    /// An unknown or empty name is an error that lists the valid ones: a misspelt set must not
    /// quietly take tools away.
    pub fn parse_list(value: &str) -> std::result::Result<Vec<Toolset>, String> {
        let mut sets = vec![];
        for name in value.split(',').map(str::trim) {
            if name == "all" {
                return Ok(Self::ALL.to_vec());
            }
            match Self::ALL.into_iter().find(|s| s.name() == name) {
                Some(set) if !sets.contains(&set) => sets.push(set),
                Some(_) => {}
                None => {
                    return Err(format!(
                        "no tool set `{name}`: choose from {}, or all",
                        Self::ALL.map(Self::name).join(", ")
                    ));
                }
            }
        }
        sets.sort();
        Ok(sets)
    }

    /// The `--tools` value for these sets; `None` when they are all there (no flag needed).
    pub fn flag_value(sets: &[Toolset]) -> Option<String> {
        let chosen: Vec<&str> = Self::ALL
            .into_iter()
            .filter(|s| sets.contains(s))
            .map(Self::name)
            .collect();
        (chosen.len() < Self::ALL.len()).then(|| chosen.join(","))
    }
}

/// A stdio server registration: what the client runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ServerEntry {
    pub command: String,
    pub args: Vec<String>,
}

impl ServerEntry {
    /// The recommended registration: the CLI's absolute path, following the app's vault.
    pub fn for_cli(cli: &Path) -> Self {
        Self {
            command: cli.display().to_string(),
            args: vec!["mcp".into()],
        }
    }

    /// `for_cli`, limited to some groups of tools (`--tools`). Every set means no flag.
    pub fn for_cli_tools(cli: &Path, sets: &[Toolset]) -> Self {
        let mut entry = Self::for_cli(cli);
        if let Some(value) = Toolset::flag_value(sets) {
            entry.args.extend(["--tools".to_string(), value]);
        }
        entry
    }

    /// The tool sets this entry offers, when its arguments are ones Mosaic writes: `mcp` alone
    /// (every set) or `mcp --tools <sets>`. `None` for anything else (a pinned vault, extra flags).
    pub fn toolsets(&self) -> Option<Vec<Toolset>> {
        let args: Vec<&str> = self.args.iter().map(String::as_str).collect();
        match args.as_slice() {
            ["mcp"] => Some(Toolset::ALL.to_vec()),
            ["mcp", "--tools", value] => Toolset::parse_list(value).ok(),
            ["mcp", flag] => Toolset::parse_list(flag.strip_prefix("--tools=")?).ok(),
            _ => None,
        }
        .filter(|sets| !sets.is_empty())
    }

    fn from_json(v: &Value) -> Self {
        let args = v["args"]
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|s| s.as_str().unwrap_or_default().to_string())
                    .collect()
            })
            .unwrap_or_default();
        Self {
            command: v["command"].as_str().unwrap_or_default().to_string(),
            args,
        }
    }
}

/// Where Claude Desktop reads its configuration on this platform.
pub fn claude_desktop_config_path() -> Option<PathBuf> {
    let dir = if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME")?).join("Library/Application Support")
    } else if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?)
    } else if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        PathBuf::from(xdg)
    } else {
        PathBuf::from(std::env::var_os("HOME")?).join(".config")
    };
    Some(dir.join("Claude").join("claude_desktop_config.json"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum DesktopState {
    /// No config file yet (Claude Desktop not installed, or never configured).
    Missing,
    /// The file exists without a `mosaic` server.
    NotConfigured,
    /// `mosaic` runs the expected command, for every tool set or the ones `--tools` names.
    Configured,
    /// `mosaic` runs something else (an old path, a pinned vault, a bare `mosaic`).
    Different { entry: ServerEntry },
    /// The file isn't valid JSON (Claude Desktop then ignores every server in it).
    Invalid { error: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct DesktopStatus {
    pub path: String,
    pub state: DesktopState,
    /// The groups of tools the configured entry offers (every one unless it has `--tools`);
    /// empty unless `state` is `Configured`.
    pub tools: Vec<Toolset>,
}

fn parse_config(text: &str) -> std::result::Result<Map<String, Value>, String> {
    // An empty file is what some editors leave behind; treat it as `{}`.
    if text.trim().is_empty() {
        return Ok(Map::new());
    }
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => match map.get("mcpServers") {
            None | Some(Value::Object(_)) => Ok(map),
            Some(_) => Err("\"mcpServers\" isn't an object".into()),
        },
        Ok(_) => Err("the file isn't a JSON object".into()),
        Err(e) => Err(e.to_string()),
    }
}

/// How Mosaic is (or isn't) registered in the Claude Desktop config at `path`.
pub fn desktop_status(path: &Path, expected: &ServerEntry) -> DesktopStatus {
    let mut tools = vec![];
    let state = match std::fs::read_to_string(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => DesktopState::Missing,
        Err(e) => DesktopState::Invalid {
            error: e.to_string(),
        },
        Ok(text) => match parse_config(&text) {
            Err(error) => DesktopState::Invalid { error },
            Ok(map) => match map.get("mcpServers").and_then(|s| s.get(SERVER_NAME)) {
                None => DesktopState::NotConfigured,
                Some(v) => {
                    let entry = ServerEntry::from_json(v);
                    // `env` could pin a vault (MOSAIC_VAULT) behind an otherwise correct entry.
                    let env_set = v["env"].as_object().is_some_and(|e| !e.is_empty());
                    match entry.toolsets() {
                        Some(sets) if entry.command == expected.command && !env_set => {
                            tools = sets;
                            DesktopState::Configured
                        }
                        _ => DesktopState::Different { entry },
                    }
                }
            },
        },
    };
    DesktopStatus {
        path: path.display().to_string(),
        state,
        tools,
    }
}

/// The config text with Mosaic's server set to `entry`. Every other server and setting is kept,
/// as written: only Mosaic's entry is spliced into the text, so the person's key order, spacing
/// and other servers don't change. An existing `mosaic` entry is replaced. Refuses a file it can't
/// read as a JSON object rather than overwrite the human's other servers.
pub fn merge_desktop_config(existing: Option<&str>, entry: &ServerEntry) -> Result<String> {
    let value = json!({ "command": entry.command, "args": entry.args });
    let map = match existing {
        None => Map::new(),
        Some(text) => parse_config(text).map_err(|e| {
            Error::Invalid(format!(
                "Claude Desktop's config file isn't valid JSON ({e}); fix or remove it first"
            ))
        })?,
    };
    if let Some(text) = existing.filter(|t| !t.trim().is_empty())
        && let Some(spliced) = splice_server(text, Some(&value))
        && parse_config(&spliced)
            .is_ok_and(|m| m.get("mcpServers").and_then(|s| s.get(SERVER_NAME)) == Some(&value))
    {
        return Ok(spliced);
    }
    // No text to keep (or a layout the splice doesn't handle): written out whole.
    let mut map = map;
    let servers = map
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(Map::new()));
    servers
        .as_object_mut()
        .expect("checked by parse_config")
        .insert(SERVER_NAME.into(), value);
    Ok(serde_json::to_string_pretty(&Value::Object(map)).expect("JSON values serialize") + "\n")
}

/// A member of a JSON object in the config's text.
struct Member {
    key: String,
    /// Where its key starts.
    start: usize,
    /// Where its value starts and ends.
    value: (usize, usize),
}

fn skip_ws(b: &[u8], mut i: usize) -> usize {
    while i < b.len() && matches!(b[i], b' ' | b'\t' | b'\n' | b'\r') {
        i += 1;
    }
    i
}

/// The end of the JSON value starting at `i`, in text already checked to be valid JSON.
fn skip_value(b: &[u8], mut i: usize) -> usize {
    match b[i] {
        b'"' => {
            i += 1;
            while i < b.len() && b[i] != b'"' {
                if b[i] == b'\\' {
                    i += 1;
                }
                i += 1;
            }
            (i + 1).min(b.len())
        }
        b'{' | b'[' => {
            let mut depth = 0;
            while i < b.len() {
                match b[i] {
                    b'"' => {
                        i = skip_value(b, i);
                        continue;
                    }
                    b'{' | b'[' => depth += 1,
                    b'}' | b']' => {
                        depth -= 1;
                        if depth == 0 {
                            return i + 1;
                        }
                    }
                    _ => {}
                }
                i += 1;
            }
            b.len()
        }
        _ => {
            while i < b.len() && !matches!(b[i], b',' | b'}' | b']' | b' ' | b'\t' | b'\n' | b'\r')
            {
                i += 1;
            }
            i
        }
    }
}

/// The members of the object whose `{` is at `open`, and where its `}` is.
fn object_members(text: &str, open: usize) -> (Vec<Member>, usize) {
    let b = text.as_bytes();
    let mut members = Vec::new();
    let mut i = open + 1;
    loop {
        i = skip_ws(b, i);
        match b.get(i) {
            None => return (members, b.len()),
            Some(b'}') => return (members, i),
            Some(b',') => i += 1,
            Some(_) => {
                let start = i;
                let key_end = skip_value(b, i);
                let key = serde_json::from_str(&text[start..key_end]).unwrap_or_default();
                let value_start = skip_ws(b, skip_ws(b, key_end) + 1);
                let value_end = skip_value(b, value_start);
                members.push(Member {
                    key,
                    start,
                    value: (value_start, value_end),
                });
                i = value_end;
            }
        }
    }
}

/// The whitespace before `pos` on its line ("" when something else comes first).
fn indent_at(text: &str, pos: usize) -> &str {
    let line = text[..pos].rfind('\n').map_or(0, |n| n + 1);
    let before = &text[line..pos];
    if before.chars().all(|c| c == ' ' || c == '\t') {
        before
    } else {
        ""
    }
}

/// Sets (`Some`) or removes (`None`) `mcpServers.mosaic` in the config's text, changing nothing
/// else. `None` when there's nothing to change or the text isn't a JSON object.
fn splice_server(text: &str, value: Option<&Value>) -> Option<String> {
    let open = skip_ws(text.as_bytes(), 0);
    if text.as_bytes().get(open) != Some(&b'{') {
        return None;
    }
    let pretty = text.contains('\n');
    let nl = if pretty { "\n" } else { "" };
    let render = |v: &Value, indent: &str| {
        if pretty {
            serde_json::to_string_pretty(v)
                .expect("JSON values serialize")
                .replace('\n', &format!("\n{indent}"))
        } else {
            v.to_string()
        }
    };
    let (top, top_close) = object_members(text, open);
    let unit = top
        .first()
        .map_or("  ", |m| indent_at(text, m.start))
        .to_string();
    let unit = if pretty && unit.is_empty() {
        "  ".to_string()
    } else {
        unit
    };
    // Inserts `"key": value` as the last member of the object at `open`..`close`.
    let insert =
        |members: &[Member], open: usize, close: usize, outer: &str, key: &str, v: &Value| {
            let indent = match members.first() {
                Some(m) => indent_at(text, m.start).to_string(),
                None if pretty => format!("{outer}{unit}"),
                None => String::new(),
            };
            let member = format!(
                "{}: {}",
                serde_json::to_string(key).expect("a string serializes"),
                render(v, &indent)
            );
            match members.last() {
                Some(last) => format!(
                    "{},{nl}{indent}{member}{}",
                    &text[..last.value.1],
                    &text[last.value.1..]
                ),
                None => format!(
                    "{}{nl}{indent}{member}{nl}{outer}{}",
                    &text[..=open],
                    &text[close..]
                ),
            }
        };
    // A key given twice: the reader keeps the last one, the splice would edit the first. Such a
    // file is written out whole instead.
    let once = |members: &[Member], key: &str| members.iter().filter(|m| m.key == key).count() <= 1;
    if !once(&top, "mcpServers") {
        return None;
    }
    let Some(servers) = top.iter().find(|m| m.key == "mcpServers") else {
        let v = value?;
        return Some(insert(
            &top,
            open,
            top_close,
            "",
            "mcpServers",
            &json!({ SERVER_NAME: v }),
        ));
    };
    if text.as_bytes().get(servers.value.0) != Some(&b'{') {
        return None;
    }
    let outer = indent_at(text, servers.start).to_string();
    let (list, close) = object_members(text, servers.value.0);
    if !once(&list, SERVER_NAME) {
        return None;
    }
    let found = list.iter().position(|m| m.key == SERVER_NAME);
    match (found, value) {
        (Some(at), Some(v)) => {
            let m = &list[at];
            let indent = indent_at(text, m.start);
            Some(format!(
                "{}{}{}",
                &text[..m.value.0],
                render(v, indent),
                &text[m.value.1..]
            ))
        }
        (None, Some(v)) => Some(insert(
            &list,
            servers.value.0,
            close,
            &outer,
            SERVER_NAME,
            v,
        )),
        (Some(at), None) => {
            // With the comma before it, or after it when it comes first.
            let m = &list[at];
            let (from, to) = match (at, list.get(at + 1)) {
                (0, Some(next)) => (m.start, next.start),
                (0, None) => (servers.value.0 + 1, close),
                _ => (list[at - 1].value.1, m.value.1),
            };
            Some(format!("{}{}", &text[..from], &text[to..]))
        }
        (None, None) => None,
    }
}

/// Writes Claude Desktop's config: through a link to wherever it points (a dotfiles folder),
/// keeping the file's permissions, flushed to disk before it replaces the old one. The previous
/// file is kept as `<name>.bak`, and the one from before Mosaic first changed it as
/// `<name>.before-mosaic.bak`, never overwritten.
fn write_config_text(path: &Path, existing: Option<&str>, text: &str) -> Result<()> {
    let io = |source| Error::Io {
        path: path.display().to_string(),
        source,
    };
    let target = match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => match std::fs::canonicalize(path) {
            Ok(real) => real,
            Err(_) => {
                let link = std::fs::read_link(path).map_err(io)?;
                path.parent().map_or(link.clone(), |dir| dir.join(link))
            }
        },
        _ => path.to_path_buf(),
    };
    let dir = target
        .parent()
        .ok_or_else(|| Error::Invalid(format!("no folder for {}", path.display())))?;
    std::fs::create_dir_all(dir).map_err(io)?;
    if let Some(old) = existing
        && old != text
    {
        let backup = |suffix: &str| {
            let mut name = path.as_os_str().to_owned();
            name.push(suffix);
            PathBuf::from(name)
        };
        let original = backup(".before-mosaic.bak");
        if !original.exists() {
            std::fs::write(&original, old).map_err(io)?;
        }
        std::fs::write(backup(".bak"), old).map_err(io)?;
    }
    let mut tmp = tempfile::NamedTempFile::new_in(dir).map_err(io)?;
    tmp.write_all(text.as_bytes()).map_err(io)?;
    if let Ok(meta) = std::fs::metadata(&target) {
        tmp.as_file()
            .set_permissions(meta.permissions())
            .map_err(io)?;
    }
    tmp.as_file().sync_all().map_err(io)?;
    tmp.persist(&target).map_err(|e| io(e.error))?;
    Ok(())
}

fn read_config(path: &Path) -> Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(Error::Io {
            path: path.display().to_string(),
            source: e,
        }),
    }
}

/// Registers Mosaic in Claude Desktop's config at `path`, keeping its other servers (see
/// `merge_desktop_config` and `write_config_text`).
pub fn write_desktop_config(path: &Path, entry: &ServerEntry) -> Result<DesktopStatus> {
    let existing = read_config(path)?;
    let text = merge_desktop_config(existing.as_deref(), entry)?;
    write_config_text(path, existing.as_deref(), &text)?;
    Ok(desktop_status(path, entry))
}

/// Takes Mosaic out of Claude Desktop's config at `path`, changing nothing else (after an uninstall
/// or a move, Claude Desktop would otherwise report a failed server on every start). Refuses a
/// file it can't read as a JSON object, like `write_desktop_config`; nothing to remove is fine.
pub fn remove_desktop_entry(path: &Path, expected: &ServerEntry) -> Result<DesktopStatus> {
    let Some(existing) = read_config(path)? else {
        return Ok(desktop_status(path, expected));
    };
    let mut map = parse_config(&existing).map_err(|e| {
        Error::Invalid(format!(
            "Claude Desktop's config file isn't valid JSON ({e}); fix or remove it first"
        ))
    })?;
    let Some(servers) = map.get_mut("mcpServers").and_then(Value::as_object_mut) else {
        return Ok(desktop_status(path, expected));
    };
    if servers.remove(SERVER_NAME).is_none() {
        return Ok(desktop_status(path, expected));
    }
    let text = splice_server(&existing, None)
        .filter(|t| {
            parse_config(t).is_ok_and(|m| {
                m.get("mcpServers")
                    .is_some_and(|s| s.get(SERVER_NAME).is_none())
            })
        })
        .unwrap_or_else(|| {
            serde_json::to_string_pretty(&Value::Object(map)).expect("JSON values serialize") + "\n"
        });
    write_config_text(path, Some(&existing), &text)?;
    Ok(desktop_status(path, expected))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum RegistrationScope {
    User,
    Local,
    Project,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum RegistrationProblem {
    /// A local or project registration: in that folder it hides the user registration.
    ShadowsUser,
    /// Tied to one vault with `--vault` or `MOSAIC_VAULT`.
    PinsVault,
    /// A bare or relative command: apps started from the Dock don't have the terminal's PATH.
    NotAbsolute,
    /// The command doesn't exist (an old install location).
    CommandMissing,
    /// Runs another program than this app's `mosaic` command.
    OtherCommand,
}

/// A Claude Code registration named `mosaic`, with what's wrong with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Registration {
    pub scope: RegistrationScope,
    /// The project folder, for local and project registrations.
    pub project: Option<String>,
    pub entry: ServerEntry,
    pub problems: Vec<RegistrationProblem>,
}

/// Claude Code's own config file: `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json`.
pub fn claude_code_config_path() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir).join(".claude.json"));
    }
    Some(PathBuf::from(std::env::var_os("HOME")?).join(".claude.json"))
}

fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

fn problems(v: &Value, scope: RegistrationScope, cli: Option<&Path>) -> Vec<RegistrationProblem> {
    use RegistrationProblem::*;
    let entry = ServerEntry::from_json(v);
    let mut found = vec![];
    if scope != RegistrationScope::User {
        found.push(ShadowsUser);
    }
    let pinned_env = v["env"]
        .as_object()
        .is_some_and(|e| e.contains_key("MOSAIC_VAULT"));
    if pinned_env
        || entry
            .args
            .iter()
            .any(|a| a == "--vault" || a.starts_with("--vault="))
    {
        found.push(PinsVault);
    }
    let command = Path::new(&entry.command);
    if !command.is_absolute() {
        found.push(NotAbsolute);
    } else if !command.exists() {
        found.push(CommandMissing);
    } else if let Some(cli) = cli
        && !same_file(command, cli)
    {
        found.push(OtherCommand);
    }
    found
}

/// Every Claude Code registration named `mosaic` that Claude Code's config file mentions: the user
/// one, local ones, and project ones (`.mcp.json`) in the folders Claude Code has been used in.
/// `cli` is this app's `mosaic` command, when known. Read-only; a missing or unreadable file
/// yields nothing.
pub fn claude_code_registrations(config: &Path, cli: Option<&Path>) -> Vec<Registration> {
    let Some(root) = std::fs::read_to_string(config)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
    else {
        return vec![];
    };
    let mut found = vec![];
    let mut add = |v: &Value, scope, project: Option<&str>| {
        if v.is_object() {
            found.push(Registration {
                scope,
                project: project.map(str::to_string),
                entry: ServerEntry::from_json(v),
                problems: problems(v, scope, cli),
            });
        }
    };
    add(
        &root["mcpServers"][SERVER_NAME],
        RegistrationScope::User,
        None,
    );
    if let Some(projects) = root["projects"].as_object() {
        for (folder, p) in projects {
            add(
                &p["mcpServers"][SERVER_NAME],
                RegistrationScope::Local,
                Some(folder),
            );
            let shared = std::fs::read_to_string(Path::new(folder).join(".mcp.json"))
                .ok()
                .and_then(|t| serde_json::from_str::<Value>(&t).ok());
            if let Some(shared) = shared {
                add(
                    &shared["mcpServers"][SERVER_NAME],
                    RegistrationScope::Project,
                    Some(folder),
                );
            }
        }
    }
    found
}

/// What a test connection found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ProbeResult {
    /// The server started and answered the MCP handshake and the tool list.
    pub ok: bool,
    pub server_version: Option<String>,
    pub tools: u32,
    /// Connected, but no vault can be opened yet: why, as the agent would be told.
    pub no_vault: Option<String>,
    /// Why it failed, when it did.
    pub error: Option<String>,
    /// The end of what the server wrote to stderr.
    pub stderr: String,
}

/// Starts `command args` the way Claude Desktop does (no terminal: only HOME, a system PATH and
/// `env`), speaks MCP to it over stdio and reports whether a client could use it.
pub fn probe(
    command: &Path,
    args: &[String],
    env: &[(String, String)],
    timeout: Duration,
) -> ProbeResult {
    let mut result = ProbeResult {
        ok: false,
        server_version: None,
        tools: 0,
        no_vault: None,
        error: None,
        stderr: String::new(),
    };
    let mut cmd = Command::new(command);
    cmd.args(args)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for key in [
        "HOME",
        "USER",
        "TMPDIR",
        "APPDATA",
        "LOCALAPPDATA",
        "SYSTEMROOT",
    ] {
        if let Some(v) = std::env::var_os(key) {
            cmd.env(key, v);
        }
    }
    cmd.envs(env.iter().map(|(k, v)| (k, v)));
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            result.error = Some(format!("couldn't start {}: {e}", command.display()));
            return result;
        }
    };
    let mut stdin = child.stdin.take().expect("piped");
    let stdout = child.stdout.take().expect("piped");
    let mut stderr = child.stderr.take().expect("piped");
    let (tx, lines) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    // Read on a thread and waited for with a limit: a process the server started can keep the pipe
    // open after the server is gone.
    let (err_tx, err_text) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        let _ = err_tx.send(text);
    });
    let deadline = Instant::now() + timeout;
    let outcome = (|| -> std::result::Result<(), String> {
        let mut send = |msg: Value| {
            writeln!(stdin, "{msg}")
                .and_then(|_| stdin.flush())
                .map_err(|_| "the server exited before answering".to_string())
        };
        let answer = |id: u64| -> std::result::Result<Value, String> {
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                let line = match lines.recv_timeout(left) {
                    Ok(line) => line,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err(format!("no answer within {} s", timeout.as_secs()));
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        return Err("the server exited before answering".into());
                    }
                };
                let msg: Value = serde_json::from_str(&line)
                    .ok()
                    .filter(|m: &Value| m["jsonrpc"] == "2.0")
                    .ok_or_else(|| {
                        format!("the server printed something other than MCP messages: {line}")
                    })?;
                if msg["id"] == json!(id) {
                    if let Some(e) = msg.get("error") {
                        return Err(format!("the server refused the request: {e}"));
                    }
                    return Ok(msg["result"].clone());
                }
            }
        };
        send(json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "mosaic-connection-test", "version": env!("CARGO_PKG_VERSION") }
            }
        }))?;
        let init = answer(1)?;
        result.server_version = init["serverInfo"]["version"].as_str().map(str::to_string);
        send(json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))?;
        send(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))?;
        let tools = answer(2)?;
        result.tools = tools["tools"].as_array().map_or(0, |t| t.len() as u32);
        // A cheap read-only call shows whether a vault opens.
        send(json!({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": { "name": "list_files", "arguments": {} }
        }))?;
        let listed = answer(3)?;
        if listed["isError"] == json!(true) {
            let text = listed["content"][0]["text"].as_str().unwrap_or_default();
            let parsed = serde_json::from_str::<Value>(text).unwrap_or_default();
            if parsed["code"] == "no_vault" {
                result.no_vault = parsed["message"].as_str().map(str::to_string);
            } else {
                return Err(format!("listing the vault failed: {text}"));
            }
        }
        Ok(())
    })();
    // End of input first: the server (and anything it started that reads stdin) exits on its own.
    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let stderr = err_text
        .recv_timeout(Duration::from_secs(2))
        .unwrap_or_default();
    let tail_from = stderr.char_indices().rev().nth(1999).map_or(0, |(i, _)| i);
    result.stderr = stderr[tail_from..].trim().to_string();
    match outcome {
        Ok(()) => result.ok = true,
        Err(e) => result.error = Some(e),
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry() -> ServerEntry {
        ServerEntry::for_cli(Path::new("/Applications/Mosaic.app/Contents/MacOS/mosaic"))
    }

    #[test]
    fn tool_sets_are_named_in_one_order_and_a_wrong_name_is_refused() {
        use Toolset::*;
        assert_eq!(
            Toolset::parse_list("planner, notes,notes").unwrap(),
            [Notes, Planner]
        );
        assert_eq!(Toolset::parse_list("all").unwrap(), Toolset::ALL);
        assert_eq!(Toolset::parse_list("calendar,all").unwrap(), Toolset::ALL);
        for wrong in ["", "notes,", "plannr", "Notes"] {
            let e = Toolset::parse_list(wrong).unwrap_err();
            assert!(
                e.contains("notes, planner, calendar, workflows"),
                "{wrong}: {e}"
            );
        }
        assert_eq!(
            Toolset::flag_value(&[Workflows, Notes]).as_deref(),
            Some("notes,workflows")
        );
        assert_eq!(Toolset::flag_value(&Toolset::ALL), None);
    }

    #[test]
    fn an_entry_limited_to_some_tool_sets_is_still_mosaics_own() {
        use Toolset::*;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude_desktop_config.json");
        let cli = Path::new("/Applications/Mosaic.app/Contents/MacOS/mosaic");
        let plain = ServerEntry::for_cli(cli);
        assert_eq!(ServerEntry::for_cli_tools(cli, &Toolset::ALL), plain);

        let limited = ServerEntry::for_cli_tools(cli, &[Planner, Notes]);
        assert_eq!(limited.args, ["mcp", "--tools", "notes,planner"]);
        let status = write_desktop_config(&path, &limited).unwrap();
        assert_eq!(status.state, DesktopState::Configured);
        assert_eq!(status.tools, [Notes, Planner]);
        // Asked with the plain entry (as the status command does), it reads the same.
        assert_eq!(desktop_status(&path, &plain), status);

        // An entry an older Mosaic wrote offers everything.
        let status = write_desktop_config(&path, &plain).unwrap();
        assert_eq!(
            (status.state, status.tools),
            (DesktopState::Configured, Toolset::ALL.to_vec())
        );

        // `--tools=` in one argument is the same registration; a misspelt set is not Mosaic's.
        let joined = ServerEntry {
            args: vec!["mcp".into(), "--tools=calendar".into()],
            ..plain.clone()
        };
        assert_eq!(joined.toolsets().unwrap(), [Calendar]);
        for args in [
            vec!["mcp", "--tools", "plannr"],
            vec!["mcp", "--tools"],
            vec!["--vault", "/v", "mcp"],
        ] {
            let odd = ServerEntry {
                args: args.iter().map(|a| a.to_string()).collect(),
                ..plain.clone()
            };
            assert_eq!(odd.toolsets(), None, "{args:?}");
            let status = write_desktop_config(&path, &odd).unwrap();
            assert!(
                matches!(status.state, DesktopState::Different { .. }),
                "{args:?}"
            );
            assert!(status.tools.is_empty());
        }
    }

    #[test]
    fn merging_keeps_other_servers_and_settings() {
        let existing = r#"{"globalShortcut":"Cmd+K","mcpServers":{"other":{"command":"/bin/other","args":["x"],"env":{"K":"V"}},"mosaic":{"command":"mosaic","args":["--vault","/old","mcp"]}}}"#;
        let merged: Value =
            serde_json::from_str(&merge_desktop_config(Some(existing), &entry()).unwrap()).unwrap();
        assert_eq!(merged["globalShortcut"], "Cmd+K");
        assert_eq!(
            merged["mcpServers"]["other"],
            json!({"command":"/bin/other","args":["x"],"env":{"K":"V"}})
        );
        assert_eq!(
            merged["mcpServers"]["mosaic"],
            json!({"command":"/Applications/Mosaic.app/Contents/MacOS/mosaic","args":["mcp"]})
        );
    }

    #[test]
    fn merging_creates_a_config_from_nothing_or_an_empty_file() {
        for existing in [None, Some(""), Some("{}"), Some("{\"mcpServers\":{}}")] {
            let merged: Value =
                serde_json::from_str(&merge_desktop_config(existing, &entry()).unwrap()).unwrap();
            assert_eq!(merged["mcpServers"]["mosaic"]["args"], json!(["mcp"]));
        }
    }

    #[test]
    fn merging_refuses_a_broken_file_instead_of_overwriting_it() {
        for broken in [
            "{\"mcpServers\": {",
            "[]",
            "{\"mcpServers\": []}",
            "{} {\"mcpServers\":{}}",
        ] {
            let e = merge_desktop_config(Some(broken), &entry()).unwrap_err();
            assert!(e.to_string().contains("isn't valid JSON"), "{e}");
        }
    }

    #[test]
    fn writing_reports_status_and_keeps_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Claude/claude_desktop_config.json");
        assert_eq!(desktop_status(&path, &entry()).state, DesktopState::Missing);
        assert_eq!(
            write_desktop_config(&path, &entry()).unwrap().state,
            DesktopState::Configured
        );
        assert!(
            !dir.path()
                .join("Claude/claude_desktop_config.json.bak")
                .exists()
        );

        let old =
            r#"{"mcpServers":{"mosaic":{"command":"mosaic","args":["mcp"]},"x":{"command":"/x"}}}"#;
        std::fs::write(&path, old).unwrap();
        assert_eq!(
            desktop_status(&path, &entry()).state,
            DesktopState::Different {
                entry: ServerEntry {
                    command: "mosaic".into(),
                    args: vec!["mcp".into()]
                }
            }
        );
        write_desktop_config(&path, &entry()).unwrap();
        let backup = dir.path().join("Claude/claude_desktop_config.json.bak");
        assert_eq!(std::fs::read_to_string(backup).unwrap(), old);
        let now: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(now["mcpServers"]["x"]["command"], "/x");

        std::fs::write(&path, "{oops").unwrap();
        assert!(matches!(
            desktop_status(&path, &entry()).state,
            DesktopState::Invalid { .. }
        ));
        assert!(write_desktop_config(&path, &entry()).is_err());
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{oops",
            "left alone"
        );
    }

    #[test]
    fn merging_changes_only_mosaics_entry() {
        // Unsorted keys, tabs, other servers: all kept as written.
        let existing = "{\n\t\"zeta\": 1,\n\t\"mcpServers\": {\n\t\t\"z\": {\"command\": \"/z\"},\n\t\t\"a\": {\"command\": \"/a\"}\n\t},\n\t\"alpha\": [1, 2]\n}\n";
        let merged = merge_desktop_config(Some(existing), &entry()).unwrap();
        assert!(
            merged.starts_with(
                "{\n\t\"zeta\": 1,\n\t\"mcpServers\": {\n\t\t\"z\": {\"command\": \"/z\"},\n\t\t\"a\": {\"command\": \"/a\"},\n\t\t\"mosaic\": {"
            ),
            "{merged}"
        );
        assert!(
            merged.ends_with("\n\t},\n\t\"alpha\": [1, 2]\n}\n"),
            "{merged}"
        );
        let v: Value = serde_json::from_str(&merged).unwrap();
        assert_eq!(v["mcpServers"]["mosaic"]["args"], json!(["mcp"]));
        // Replacing it again changes only its value.
        let again = merge_desktop_config(
            Some(&merged),
            &ServerEntry::for_cli(Path::new("/new/mosaic")),
        )
        .unwrap();
        assert_eq!(again.replace("/new/mosaic", &entry().command), merged);
        // A one-line file stays on one line; one without servers gets them.
        let compact = merge_desktop_config(Some(r#"{"b":1,"a":2}"#), &entry()).unwrap();
        assert!(
            compact.starts_with(r#"{"b":1,"a":2,"mcpServers": {"mosaic":"#),
            "{compact}"
        );
        assert!(!compact.contains('\n'));
        let empty = merge_desktop_config(Some("{\n  \"mcpServers\": {}\n}\n"), &entry()).unwrap();
        assert!(
            empty.starts_with("{\n  \"mcpServers\": {\n    \"mosaic\": {\n      \"args\""),
            "{empty}"
        );
    }

    #[test]
    fn removing_takes_out_only_mosaics_entry() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude_desktop_config.json");
        // Missing, or nothing to remove: nothing written.
        assert_eq!(
            remove_desktop_entry(&path, &entry()).unwrap().state,
            DesktopState::Missing
        );
        for (before, after) in [
            (
                "{\n  \"mcpServers\": {\n    \"a\": {\"command\": \"/a\"},\n    \"mosaic\": {\"command\": \"/old\", \"args\": [\"mcp\"]},\n    \"z\": {\"command\": \"/z\"}\n  },\n  \"k\": 1\n}\n",
                "{\n  \"mcpServers\": {\n    \"a\": {\"command\": \"/a\"},\n    \"z\": {\"command\": \"/z\"}\n  },\n  \"k\": 1\n}\n",
            ),
            (
                "{\"mcpServers\":{\"mosaic\":{\"command\":\"/old\"},\"z\":{}}}",
                "{\"mcpServers\":{\"z\":{}}}",
            ),
            (
                "{\"mcpServers\":{\"z\":{},\"mosaic\":{\"command\":\"/old\"}}}",
                "{\"mcpServers\":{\"z\":{}}}",
            ),
            (
                "{\n  \"mcpServers\": {\n    \"mosaic\": {\"command\": \"/old\"}\n  }\n}\n",
                "{\n  \"mcpServers\": {}\n}\n",
            ),
        ] {
            std::fs::write(&path, before).unwrap();
            assert_eq!(
                remove_desktop_entry(&path, &entry()).unwrap().state,
                DesktopState::NotConfigured
            );
            assert_eq!(std::fs::read_to_string(&path).unwrap(), after);
        }
        let unchanged = "{\"mcpServers\":{\"z\":{}}}";
        std::fs::write(&path, unchanged).unwrap();
        remove_desktop_entry(&path, &entry()).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), unchanged);
        // A broken file is refused and left alone.
        std::fs::write(&path, "{oops").unwrap();
        assert!(remove_desktop_entry(&path, &entry()).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{oops");
    }

    #[test]
    fn a_key_given_twice_is_written_out_whole() {
        for text in [
            r#"{"mcpServers": "x", "mcpServers": {}}"#,
            r#"{"mcpServers": {"mosaic": {"command": "/a"}, "mosaic": {"command": "/b"}}}"#,
            r#"{"mcpServers": {"mosaic": {"command": "/a"}}, "mcpServers": {"z": {}}}"#,
        ] {
            let merged: Value =
                serde_json::from_str(&merge_desktop_config(Some(text), &entry()).unwrap()).unwrap();
            assert_eq!(
                merged["mcpServers"]["mosaic"]["args"],
                json!(["mcp"]),
                "{text}"
            );
            assert!(splice_server(text, None).is_none(), "{text}");
        }
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        std::fs::write(
            &path,
            r#"{"mcpServers": {"mosaic": {}, "mosaic": {"command": "/b"}, "z": {}}}"#,
        )
        .unwrap();
        remove_desktop_entry(&path, &entry()).unwrap();
        let left: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(left, json!({"mcpServers": {"z": {}}}));
    }

    #[cfg(unix)]
    #[test]
    fn writing_follows_a_link_and_keeps_the_first_backup() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("dotfiles")).unwrap();
        let real = dir.path().join("dotfiles/claude.json");
        std::fs::write(&real, "{\"mcpServers\": {\"x\": {\"command\": \"/x\"}}}\n").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o644)).unwrap();
        let path = dir.path().join("claude_desktop_config.json");
        std::os::unix::fs::symlink(&real, &path).unwrap();

        write_desktop_config(&path, &entry()).unwrap();
        assert!(
            std::fs::symlink_metadata(&path)
                .unwrap()
                .file_type()
                .is_symlink()
        );
        let written = std::fs::read_to_string(&real).unwrap();
        assert!(written.contains("\"mosaic\""), "{written}");
        assert_eq!(
            std::fs::metadata(&real).unwrap().permissions().mode() & 0o777,
            0o644
        );
        // A second change keeps the original under its own name.
        write_desktop_config(&path, &ServerEntry::for_cli(Path::new("/moved/mosaic"))).unwrap();
        let original = dir
            .path()
            .join("claude_desktop_config.json.before-mosaic.bak");
        assert_eq!(
            std::fs::read_to_string(original).unwrap(),
            "{\"mcpServers\": {\"x\": {\"command\": \"/x\"}}}\n"
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("claude_desktop_config.json.bak")).unwrap(),
            written
        );
    }

    #[test]
    fn an_env_pinned_vault_is_not_configured() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("c.json");
        let e = entry();
        std::fs::write(
            &path,
            json!({"mcpServers":{"mosaic":{"command":e.command,"args":["mcp"],"env":{"MOSAIC_VAULT":"/v"}}}}).to_string(),
        )
        .unwrap();
        assert!(matches!(
            desktop_status(&path, &e).state,
            DesktopState::Different { .. }
        ));
    }

    #[test]
    fn finds_every_mosaic_registration_and_its_problems() {
        use RegistrationProblem::*;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("Mosaic.app/mosaic");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(&cli, "").unwrap();
        let link = dir.path().join("bin/mosaic");
        std::fs::create_dir_all(link.parent().unwrap()).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&cli, &link).unwrap();
        let (a, b) = (dir.path().join("a"), dir.path().join("b"));
        std::fs::create_dir_all(&a).unwrap();
        std::fs::create_dir_all(&b).unwrap();
        std::fs::write(
            b.join(".mcp.json"),
            json!({"mcpServers":{"mosaic":{"command":"/gone/mosaic","args":["mcp"]}}}).to_string(),
        )
        .unwrap();
        let config = dir.path().join(".claude.json");
        std::fs::write(
            &config,
            json!({
                "mcpServers": { "mosaic": { "type": "stdio", "command": link, "args": ["mcp"] } },
                "projects": {
                    a.to_str().unwrap(): { "mcpServers": { "mosaic": { "command": "mosaic", "args": ["--vault", "/v", "mcp"] } } },
                    b.to_str().unwrap(): { "mcpServers": {} },
                    "/no/such/project": {}
                }
            })
            .to_string(),
        )
        .unwrap();
        let found = claude_code_registrations(&config, Some(&cli));
        assert_eq!(found.len(), 3, "{found:?}");
        assert_eq!(found[0].scope, RegistrationScope::User);
        #[cfg(unix)]
        assert_eq!(
            found[0].problems,
            vec![],
            "a link to the app's command is fine"
        );
        assert_eq!(found[1].scope, RegistrationScope::Local);
        assert_eq!(found[1].project.as_deref(), a.to_str());
        assert_eq!(found[1].problems, vec![ShadowsUser, PinsVault, NotAbsolute]);
        assert_eq!(found[2].scope, RegistrationScope::Project);
        assert_eq!(found[2].problems, vec![ShadowsUser, CommandMissing]);

        assert!(claude_code_registrations(&dir.path().join("none.json"), None).is_empty());
    }

    #[test]
    fn probing_reports_a_command_that_cant_start() {
        let r = probe(
            Path::new("/no/such/mosaic"),
            &["mcp".into()],
            &[],
            Duration::from_secs(5),
        );
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("couldn't start"));
    }

    #[cfg(unix)]
    #[test]
    fn probing_rejects_output_that_isnt_mcp() {
        let r = probe(
            Path::new("/bin/sh"),
            &["-c".into(), "echo hello; cat >/dev/null".into()],
            &[],
            Duration::from_secs(5),
        );
        assert!(!r.ok);
        assert!(
            r.error
                .as_deref()
                .unwrap()
                .contains("other than MCP messages"),
            "{r:?}"
        );

        let r = probe(
            Path::new("/bin/sh"),
            &["-c".into(), "echo boom >&2; exit 1".into()],
            &[],
            Duration::from_secs(5),
        );
        assert_eq!(
            r.error.as_deref(),
            Some("the server exited before answering")
        );
        assert_eq!(r.stderr, "boom");
    }
}
