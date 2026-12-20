//! `mosaic`: command-line access to a Mosaic vault for people, scripts and AI agents, and
//! `mosaic mcp` — the same operations as an MCP server over stdio.

mod doctor;
mod mcp;
mod png;
mod tool_cli;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};
use mosaic_core::history::Source;
use mosaic_core::settings::Settings;
use mosaic_core::{Error, Workspace};
use serde::Serialize;
use std::io::{IsTerminal, Read};
use std::path::PathBuf;

#[derive(Parser)]
#[command(
    name = "mosaic",
    version,
    about = "Read, search and edit a Mosaic (Obsidian-compatible) vault.",
    after_help = "Exit codes: 0 done; 1 an error; 2 not found; 3 a conflict (the file changed since it was read), or a replace, tag rename or operation undo that left some files as they were."
)]
struct Cli {
    /// Vault folder. Defaults to $MOSAIC_VAULT, then the vault open in the Mosaic app (which `mosaic mcp`
    /// keeps following when the app switches vaults).
    #[arg(long, global = true, env = "MOSAIC_VAULT")]
    vault: Option<PathBuf>,
    /// Print machine-readable JSON.
    #[arg(long, global = true)]
    json: bool,
    /// Restrict direct writes to these vault paths; writes elsewhere become review proposals.
    /// Used by Mosaic for scheduled agents.
    #[arg(long, global = true, hide = true)]
    may_change: Vec<String>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Create an unencrypted recovery bundle, preview, or restore into a NEW vault.
    Backup {
        #[command(subcommand)]
        action: BackupCmd,
    },
    /// Discover templates and the default for a destination note.
    Templates {
        #[arg(long = "for")]
        path: Option<String>,
    },
    /// Preview a note template without writing.
    Template {
        #[command(subcommand)]
        action: TemplateCmd,
    },
    /// Create a note using a folder default, chosen template or Blank.
    Note {
        #[command(subcommand)]
        action: NoteCmd,
    },
    /// List files and folders.
    List {
        #[arg(default_value = "")]
        dir: String,
        /// Include everything below `dir`.
        #[arg(short, long)]
        recursive: bool,
    },
    /// Print a file's content.
    Read {
        path: String,
        /// Only the section under this heading.
        #[arg(long, conflicts_with = "lines")]
        heading: Option<String>,
        /// Only these lines: `40-80`, `40-` or `40` (from 1, both ends included).
        #[arg(long)]
        lines: Option<String>,
    },
    /// Full-text search (supports "phrases", tag:name and path:folder).
    Search {
        query: Vec<String>,
        #[arg(short, long, default_value_t = 20)]
        limit: usize,
        /// Results to skip, for the next page.
        #[arg(long, default_value_t = 0)]
        offset: usize,
    },
    /// Find and replace text in every Markdown and plain-text file of the vault (not canvases,
    /// drawings or binary files). Frontmatter, code and links are text and change too. Run it
    /// with --dry-run first. One run makes at most 5000 replacements; run it again for more.
    /// A run that skipped any file says which and why, and exits with 3.
    /// Put `--` before a text that starts with a dash.
    Replace {
        /// The text to find, in any case (a pattern with --regex).
        find: String,
        /// What each match becomes; '' deletes it. With --regex: $1, ${name}, \n, \t.
        replace: String,
        /// `find` is a regular expression (Rust regex syntax; ^ and $ are the ends of a line).
        #[arg(long)]
        regex: bool,
        /// Upper and lower case must match as typed.
        #[arg(long)]
        case: bool,
        /// Whole words only: a match touching a letter, digit or underscore is left.
        #[arg(long)]
        word: bool,
        /// Only files in this folder (or this file).
        #[arg(long)]
        path: Option<String>,
        /// Only notes with this tag (or a tag nested under it).
        #[arg(long)]
        tag: Option<String>,
        /// List every change, change nothing.
        #[arg(long)]
        dry_run: bool,
    },
    /// Notes matching a structured query, e.g. `tag:project status=active due<today+7 sort:due`.
    /// Filters: tag:, folder:, kind:, links-to:, linked-from:, has: (prefix - to negate); field=value,
    /// != > >= < <= ~ (contains) on frontmatter fields, title, name, folder, tags, modified; a|b for
    /// either; today, today-7 as dates. Uppercase OR separates alternative groups. Also sort:field / sort:-field, limit:N, show:a,b, and words
    /// for full-text search. `task:open` (done, moved, cancelled, all) lists Markdown checkbox tasks
    /// (not app-only planner tasks),
    /// with their own fields text, status, due (📅 date) and line, e.g. `task:open folder:Daily`.
    Query { query: Vec<String> },
    /// Markdown checkbox tasks by day: each day's daily note tasks plus tasks due that day (📅 date),
    /// and overdue ones. Does not include app-only planner tasks. Dates as 2026-10-04; default today
    /// and the next 6 days.
    Days {
        from: Option<String>,
        to: Option<String>,
    },
    /// Move unfinished Markdown checkbox tasks from the last daily note before a day (default today)
    /// into that day's note; the old note keeps them as `- [>]`. Planner tasks are not changed.
    CarryOver { day: Option<String> },
    /// Create a new file; content from --content or stdin.
    Create {
        path: String,
        #[arg(short, long)]
        content: Option<String>,
    },
    /// Replace a file's content; content from --content or stdin.
    Write {
        path: String,
        #[arg(short, long)]
        content: Option<String>,
        /// Refuse if the file changed since you read this hash.
        #[arg(long)]
        expected_hash: Option<String>,
    },
    /// Append text to a file (created if missing).
    Append {
        path: String,
        #[arg(short, long)]
        content: Option<String>,
    },
    /// Replace one exact, unique occurrence of text.
    Patch {
        path: String,
        #[arg(long)]
        find: String,
        #[arg(long)]
        replace: String,
        #[arg(long)]
        expected_hash: Option<String>,
    },
    /// Move or rename a file or folder; links to it are updated.
    Rename {
        from: String,
        to: String,
        /// Don't rewrite links in other notes.
        #[arg(long)]
        no_update_links: bool,
    },
    /// List bookmarks, or add/remove one (bookmarks show in the app's Bookmarks panel).
    Bookmarks {
        #[command(subcommand)]
        action: Option<BookmarkCmd>,
    },
    /// Move files and folders into a folder (created if missing); links follow.
    Move {
        paths: Vec<String>,
        /// Destination folder ("" for the vault root).
        #[arg(long)]
        to: String,
    },
    /// Duplicate a file; never overwrites an existing one.
    Copy { from: String, to: String },
    /// Move a file or folder to the macOS Trash.
    Delete { path: String },
    /// Create a folder.
    Mkdir { path: String },
    /// Notes linking to a file.
    Backlinks { path: String },
    /// Notes related to a note (links, co-citation, tags, folder, distinctive words), best first.
    Similar {
        path: String,
        #[arg(short, long, default_value_t = 10)]
        limit: usize,
    },
    /// All tags with counts. `tags rename <old> <new>` renames one in every note.
    Tags {
        #[command(subcommand)]
        cmd: Option<TagsCmd>,
    },
    /// Title, headings, frontmatter, links and backlinks of a file.
    Outline { path: String },
    /// Versions of a file kept by Mosaic, newest first.
    History {
        path: String,
        #[arg(short, long, default_value_t = 20)]
        limit: usize,
    },
    /// Put a file back to one of its versions (an id from `history`).
    Restore {
        path: String,
        id: i64,
        #[arg(long)]
        expected_hash: Option<String>,
    },
    /// Draw a canvas as a picture: PNG (default) or SVG, chosen by the -o extension.
    Render {
        path: String,
        /// Output file (.png or .svg). Default: the canvas name with .png, in the current folder.
        #[arg(short, long)]
        output: Option<PathBuf>,
        /// Dark theme.
        #[arg(long)]
        dark: bool,
    },
    /// Changes waiting for the person's review (folders under review in Settings › AI), and the
    /// decisions on recent ones.
    Proposals {
        #[arg(short, long, default_value_t = 30)]
        limit: usize,
    },
    /// Take back one of your pending proposals (an id from `proposals`).
    Withdraw { id: i64 },
    /// Changes made by AI agents and the command line, newest first.
    Activity {
        #[arg(short, long, default_value_t = 30)]
        limit: usize,
    },
    /// Undo one change from `activity` (refused if the file changed again since). With
    /// --operation, the id is an operation's (a replace, a tag rename, a move to the Trash): all
    /// its changes go back; files that changed again since are skipped, and it then exits with 3.
    Undo {
        id: i64,
        #[arg(long)]
        operation: bool,
    },
    /// The vault's agents (files in `Agents/`). With --sync, also mirror them into the vault's
    /// `.claude/skills/` so Claude Code started in the vault knows them as skills.
    Agents {
        #[arg(long)]
        sync: bool,
    },
    /// Print the guide for AI agents working with this vault: all of it, or one topic.
    Guide {
        /// `start` (the rules every session needs, then the topics), `rules`, `notes`, `canvas`,
        /// `workflows` or `planner`.
        topic: Option<String>,
    },
    /// Read this vault's shared preferences (configured by the person in Settings).
    Preferences,
    /// The `mosaic` skill for Claude Code: how to work in a vault, read only when needed.
    Skill {
        #[command(subcommand)]
        action: SkillCmd,
        /// The skill's folder. Default: `~/.claude/skills/mosaic`.
        #[arg(long, global = true)]
        dir: Option<PathBuf>,
    },
    /// The Board: tasks by column. Without an action, lists the open tasks.
    #[command(args_conflicts_with_subcommands = true)]
    Board {
        #[command(subcommand)]
        action: Option<tool_cli::BoardCmd>,
        /// Also list done and archived tasks (with `epics`: archived epics).
        #[arg(long, global = true)]
        all: bool,
    },
    /// The to-do list. Without an action, lists what is left to do.
    #[command(args_conflicts_with_subcommands = true)]
    Todo {
        #[command(subcommand)]
        action: Option<tool_cli::TodoCmd>,
        /// Also list ticked-off to-dos.
        #[arg(long)]
        all: bool,
    },
    /// The calendar: events, scheduled work and due dates by day (default: today and the 6 days
    /// after).
    #[command(args_conflicts_with_subcommands = true)]
    Calendar {
        #[command(subcommand)]
        action: Option<tool_cli::CalendarCmd>,
        /// First day, YYYY-MM-DD.
        from: Option<String>,
        /// Last day, inclusive.
        to: Option<String>,
    },
    /// The search index's health. `mosaic index rebuild` starts it over from the files.
    Index {
        #[command(subcommand)]
        action: Option<tool_cli::IndexCmd>,
    },
    /// Moves whose links weren't all rewritten, and finishing them.
    Links {
        #[command(subcommand)]
        action: tool_cli::LinksCmd,
    },
    /// The notes open in the Mosaic app's tabs. `mosaic open Projects/Plan.md` shows that note
    /// in the app instead.
    Open {
        /// A note to show in a tab of the app.
        path: Option<String>,
    },
    /// Run any of the MCP server's tools: `mosaic call list_planner_epics`, or with arguments,
    /// `mosaic call set_task '{"path":"Notes/Plan.md","line":4,"done":true}'`.
    Call {
        /// A tool's name, from `mosaic tools`.
        tool: String,
        /// The tool's arguments as a JSON object, or `-` to read them from stdin.
        arguments: Option<String>,
    },
    /// List the tools `mosaic call` runs, or describe one and its arguments.
    Tools { name: Option<String> },
    /// Check this computer's Mosaic setup: versions, the vault, the search index, AI connections.
    Doctor,
    /// Print a shell completion script: `mosaic completions zsh > ~/.zfunc/_mosaic`.
    Completions {
        #[arg(value_enum)]
        shell: clap_complete::Shell,
    },
    #[command(hide = true)]
    SwapApps { staged: PathBuf, installed: PathBuf },
    /// Run as an MCP server over stdio (for Claude Code, Claude Desktop, …).
    Mcp {
        /// Offer only these groups of tools: notes, planner, calendar, workflows (comma-separated).
        /// Without it, every tool is offered.
        #[arg(long, value_name = "SETS")]
        tools: Option<String>,
    },
}

#[derive(Subcommand)]
enum SkillCmd {
    /// Write the skill, or update it to this version's. Replaces only the skill's own files.
    Install,
    /// Remove the skill's files; anything else in the folder stays.
    Remove,
    /// Whether the skill is installed and current.
    Status,
}

#[derive(Subcommand)]
enum BookmarkCmd {
    /// Bookmark a file or folder (added at the end).
    Add { path: String },
    /// Remove a bookmark; the file itself is untouched.
    Remove { path: String },
}

/// `--may-change` entries ending in `:` name app data (`planner:`); an unknown one allows nothing.
fn warn_unknown_scopes(may_change: &[String]) {
    for entry in may_change {
        if mosaic_core::api::is_scope_entry(entry)
            && mosaic_core::api::AppScope::parse(entry).is_none()
        {
            eprintln!(
                "warning: --may-change {entry} names no known app data (known: {}); it allows nothing",
                mosaic_core::api::AppScope::ALL
                    .map(|s| format!("{}:", s.name()))
                    .join(", ")
            );
        }
    }
}

/// `mosaic skill …`: needs no vault, like `guide`.
fn skill(action: &SkillCmd, dir: Option<PathBuf>, json: bool) -> Result<()> {
    use mosaic_core::skill::{self, SkillState};
    let dir = dir.or_else(skill::default_dir).ok_or_else(|| {
        Error::Invalid("can't tell where Claude Code keeps skills: pass --dir <folder>".into())
    })?;
    let status = match action {
        SkillCmd::Install => skill::install(&dir)?,
        SkillCmd::Remove => skill::remove(&dir)?,
        SkillCmd::Status => skill::status(&dir),
    };
    print(json, &status, |s| {
        let state = match s.state {
            SkillState::Missing => "not installed",
            SkillState::Current => "installed",
            SkillState::Outdated => "installed, but not this version's: run `mosaic skill install`",
            SkillState::Foreign => "holds another skill named `mosaic`, which Mosaic leaves alone",
        };
        format!("{}: {state}", s.path)
    })
}

/// The agent guide for `mosaic guide`: everything without a topic, as it always was.
fn guide(topic: Option<&str>) -> Result<String, Error> {
    use mosaic_core::agent_guide;
    match topic {
        None => Ok(agent_guide::GUIDE.to_string()),
        Some("start") => Ok(agent_guide::start("run `mosaic guide <topic>`")),
        Some(name) => agent_guide::topic(name).ok_or_else(|| {
            Error::Invalid(format!(
                "no guide topic `{name}`: choose start, {}",
                agent_guide::topic_names()
            ))
        }),
    }
}

/// `mosaic mcp` always completes the MCP handshake, even when no vault can be opened (none open
/// in the app yet, or a pinned `--vault` that moved): clients would otherwise only say "failed to
/// connect". Its tools then explain what to do, and the vault opens as soon as it can.
fn serve_mcp(
    vault: Option<PathBuf>,
    mode: mcp::VaultMode,
    may_change: Vec<String>,
    toolsets: Option<Vec<mosaic_core::mcp_setup::Toolset>>,
) -> Result<()> {
    let root = vault.clone().or_else(|| Settings::load().last_vault);
    let restricted = (!may_change.is_empty()).then_some(may_change.as_slice());
    // Not indexed before serving: the client gets its handshake answer at once (see
    // `mcp::open_for_agent`).
    let ws = match root.as_deref().map(|r| mcp::open_for_agent(r, restricted)) {
        Some(Ok(ws)) => Some(ws),
        Some(Err(e)) => {
            eprintln!(
                "mosaic: can't open vault {}: {e}",
                root.unwrap_or_default().display()
            );
            None
        }
        None => {
            eprintln!("mosaic: no vault open in the Mosaic app yet; waiting for one");
            None
        }
    };
    let may_change = (!may_change.is_empty()).then_some(may_change);
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    rt.block_on(mcp::serve(ws, mode, vault, may_change, toolsets))
}

fn vault_path(flag: Option<PathBuf>) -> Result<PathBuf> {
    if let Some(p) = flag {
        return Ok(p);
    }
    match Settings::load().last_vault {
        Some(p) if p.is_dir() => Ok(p),
        // `no_vault` in --json output, like the app and the MCP server.
        _ => Err(Error::NoVault(
            "no vault given: pass --vault <folder>, set MOSAIC_VAULT, or open a vault in the Mosaic app once".into(),
        )
        .into()),
    }
}

/// `12  2026-10-02 14:03  edited  agent (claude-code)  Notes/Plan.md`
#[derive(Subcommand)]
enum TagsCmd {
    /// Rename a tag in every note: frontmatter tags and inline #tags, with the tags nested under
    /// it. When the new name is a tag already in use, the two merge. A run that skipped any note
    /// says which and why, and exits with 3.
    Rename {
        /// The tag to rename, with or without `#` (quote it with: '#old').
        from: String,
        /// Its new name.
        to: String,
        /// Say what would change, change nothing.
        #[arg(long)]
        dry_run: bool,
    },
    /// Undo a tag rename: every note it changed goes back (the id `tags rename` printed, or the
    /// operation shown in `activity`). Notes that changed again since are skipped, and it then
    /// exits with 3.
    Undo { operation: i64 },
}

/// "1 note", "3 notes".
fn notes(n: usize) -> String {
    format!("{n} note{}", if n == 1 { "" } else { "s" })
}

/// The lines of a tag rename's result about what it left alone or changed besides notes.
fn left_alone(
    skipped: &[mosaic_core::api::FailedLink],
    proposed: usize,
    bookmarks: usize,
) -> Vec<String> {
    let mut lines = Vec::new();
    if bookmarks > 0 {
        lines.push(format!("saved searches updated: {bookmarks}"));
    }
    if proposed > 0 {
        lines.push(format!(
            "proposed: {} waiting for the person's review in the Mosaic app",
            notes(proposed)
        ));
    }
    for s in skipped {
        lines.push(format!("skipped {}: {}", s.path, s.error));
    }
    lines
}

/// "merge #a into #b" or "rename #a to #b" (`done`: "merged", "renamed"), with the nested tags
/// that follow.
fn tag_change(done: bool, merge: bool, from: &str, to: &str, nested: &[String]) -> String {
    let d = if done { "d" } else { "" };
    let mut line = if merge {
        format!("merge{d} #{from} into #{to}")
    } else {
        format!("rename{d} #{from} to #{to}")
    };
    if !nested.is_empty() {
        line.push_str(&format!(
            ", with {} nested tag{} ({})",
            nested.len(),
            if nested.len() == 1 { "" } else { "s" },
            nested
                .iter()
                .map(|t| format!("#{t}"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    line
}

fn tag_preview_text(p: &mosaic_core::api::TagRenamePreview) -> String {
    if p.unchanged {
        return format!("nothing to do: every note already spells it #{}", p.to);
    }
    let occurrences: usize = p.files.iter().map(|f| f.occurrences).sum();
    let mut lines = vec![format!(
        "would {}: {occurrences} in {}",
        tag_change(false, p.merge, &p.from, &p.to, &p.nested),
        notes(p.files.len())
    )];
    if p.merge {
        lines.push(format!(
            "{} already {} #{}",
            notes(p.notes_with_target),
            if p.notes_with_target == 1 {
                "has"
            } else {
                "have"
            },
            p.to
        ));
    }
    lines.extend(
        p.files
            .iter()
            .map(|f| format!("{:>6}  {}", f.occurrences, f.path)),
    );
    lines.extend(left_alone(&p.skipped, 0, p.bookmarks));
    lines.join("\n")
}

fn tag_renamed_text(r: &mosaic_core::api::TagRenamed) -> String {
    if r.unchanged {
        return format!("nothing to do: every note already spells it #{}", r.to);
    }
    let mut lines = vec![format!(
        "{}: {} in {}",
        tag_change(true, r.merge, &r.from, &r.to, &r.nested),
        r.occurrences,
        notes(r.changed.len())
    )];
    lines.extend(left_alone(&r.skipped, r.proposed.len(), r.bookmarks));
    if let Some(id) = r.operation {
        lines.push(format!("Undo it with `mosaic tags undo {id}`."));
    }
    lines.join("\n")
}

/// "1 file", "3 files".
fn files(n: usize) -> String {
    format!("{n} file{}", if n == 1 { "" } else { "s" })
}

/// "1 replacement", "3 replacements".
fn replacements(n: usize) -> String {
    format!("{n} replacement{}", if n == 1 { "" } else { "s" })
}

/// The lines of a replace's result about what it didn't look into or didn't reach.
fn replace_limits(unsearched: usize, capped: bool) -> Vec<String> {
    let mut lines = Vec::new();
    if unsearched > 0 {
        lines.push(format!(
            "not searched: {} over 2 MB or not readable as text",
            files(unsearched)
        ));
    }
    if capped {
        lines.push(format!(
            "more matches remain: one run stops at {} replacements; run it again for the next ones",
            mosaic_core::replace::MATCH_CAP
        ));
    }
    lines
}

/// A dry run: each file with its changes, one a line, then the totals.
fn replace_preview_text(p: &mosaic_core::api::ReplacePreview) -> String {
    let mut lines = Vec::new();
    for file in &p.files {
        lines.push(file.path.clone());
        lines.extend(file.matches.iter().map(|m| format!("  {}", m.diff_line())));
    }
    let count: usize = p.files.iter().map(|f| f.matches.len()).sum();
    lines.push(if count == 0 {
        "nothing to replace".to_string()
    } else {
        format!(
            "would make {} in {} (nothing was changed)",
            replacements(count),
            files(p.files.len())
        )
    });
    lines.extend(left_alone(&p.skipped, 0, 0));
    lines.extend(replace_limits(p.unsearched, p.capped));
    lines.join("\n")
}

fn replaced_text(r: &mosaic_core::api::Replaced) -> String {
    let mut lines = vec![if r.changed.is_empty() && r.proposed.is_empty() {
        "nothing replaced".to_string()
    } else {
        format!(
            "replaced: {} in {}",
            replacements(r.replacements),
            files(r.changed.len())
        )
    }];
    lines.extend(left_alone(&r.skipped, r.proposed.len(), 0));
    lines.extend(replace_limits(r.unsearched, r.capped));
    if let Some(id) = r.operation {
        lines.push(format!("Undo it with `mosaic undo --operation {id}`."));
    }
    lines.join("\n")
}

/// What undoing an operation did; `again` is the command that redoes it.
fn operation_undone_text(u: &mosaic_core::api::OperationUndone, again: &str) -> String {
    // An undo that brought nothing back doesn't say "undone".
    let nothing = u.restored.is_empty() && u.proposed.is_empty() && u.bookmarks == 0;
    let mut lines = vec![if nothing {
        format!("nothing undone: {}", u.summary)
    } else {
        format!("undone: {} ({})", u.summary, notes(u.restored.len()))
    }];
    lines.extend(left_alone(&u.skipped, u.proposed.len(), u.bookmarks));
    if let Some(id) = u.operation {
        lines.push(format!("Do it again with `mosaic {again} {id}`."));
    }
    lines.join("\n")
}

fn version_line(v: &mosaic_core::history::Version) -> String {
    let time = chrono_like(v.time);
    let who = match &v.actor {
        Some(a) => format!("{} ({a})", v.source),
        None => v.source.clone(),
    };
    let what = match &v.from_path {
        Some(from) => format!("{from} → {}", v.path),
        None => v.path.clone(),
    };
    let line = format!("{:>6}  {time}  {:<8}  {who:<22}  {what}", v.id, v.action);
    match &v.operation {
        // One of several changes made together: `mosaic tags undo <id>` undoes them all.
        Some(op) => format!(
            "{line}  [operation {}: {}, {}]",
            op.id,
            op.summary,
            notes(op.changes)
        ),
        None => line,
    }
}

/// "just now", "5 min ago", "3 h ago", then "2026-10-02 14:03 UTC" (no date crate needed).
fn chrono_like(ms: i64) -> String {
    let ago = (mosaic_core::history::now_ms() - ms) / 1000;
    match ago {
        i64::MIN..60 => "just now".into(),
        60..3600 => format!("{} min ago", ago / 60),
        3600..86400 => format!("{} h ago", ago / 3600),
        _ => {
            // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
            let secs = ms / 1000;
            let (days, rem) = (secs.div_euclid(86400), secs.rem_euclid(86400));
            let z = days + 719_468;
            let era = z.div_euclid(146_097);
            let doe = z - era * 146_097;
            let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let d = doy - (153 * mp + 2) / 5 + 1;
            let m = if mp < 10 { mp + 3 } else { mp - 9 };
            let y = yoe + era * 400 + i64::from(m <= 2);
            format!(
                "{y}-{m:02}-{d:02} {:02}:{:02} UTC",
                rem / 3600,
                rem % 3600 / 60
            )
        }
    }
}

/// A vault file drawn as SVG: canvases, or SVG images as they are.
pub fn render_file(ws: &Workspace, path: &str, dark: bool) -> Result<String> {
    let lower = path.to_lowercase();
    if lower.ends_with(".canvas") {
        let text = ws
            .files
            .read(path)?
            .content
            .ok_or_else(|| anyhow::anyhow!("{path} isn't a text file"))?;
        Ok(mosaic_core::render::canvas_to_svg(&text, dark)?)
    } else if lower.ends_with(".svg") {
        // Images aren't text files to `read`; their bytes go through the same access checks.
        String::from_utf8(ws.files.read_bytes(path)?)
            .map_err(|_| anyhow::anyhow!("{path} isn't a valid SVG file"))
    } else {
        // A missing (or hidden) file says "not found" first.
        ws.files.read(path)?;
        bail!("render draws canvases (.canvas) and SVG images for now; {path} is neither")
    }
}

#[derive(clap::Args)]
struct NoteArgs {
    path: String,
    #[arg(long, conflicts_with = "blank")]
    template: Option<String>,
    #[arg(long)]
    blank: bool,
    /// Reuse a preview's RFC3339 creation timestamp.
    #[arg(long)]
    timestamp: Option<String>,
    #[arg(long)]
    expected_template_hash: Option<String>,
}
impl From<NoteArgs> for mosaic_core::templates::TemplateRequest {
    fn from(a: NoteArgs) -> Self {
        Self {
            path: a.path,
            template: a.template,
            blank: a.blank,
            timestamp: a.timestamp,
            expected_template_hash: a.expected_template_hash,
        }
    }
}
#[derive(Subcommand)]
enum TemplateCmd {
    Render(NoteArgs),
}
#[derive(Subcommand)]
enum NoteCmd {
    Create(NoteArgs),
}

fn content_arg(content: Option<String>) -> Result<String> {
    if let Some(c) = content {
        return Ok(c);
    }
    let mut stdin = std::io::stdin();
    if stdin.is_terminal() {
        bail!("pass --content or pipe the content on stdin");
    }
    let mut s = String::new();
    stdin.read_to_string(&mut s)?;
    Ok(s)
}

/// "wrote Notes/Plan.md", or, in a folder under review, that the change waits for the person.
fn done(w: &mosaic_core::Written, verb: &str) -> String {
    match w.review {
        Some(id) => format!(
            "proposed: {verb} {} is waiting for the person's review in the Mosaic app (proposal {id})",
            w.path
        ),
        None => format!("{verb} {}", w.path),
    }
}

/// A replace, a tag rename or an operation's undo left files as they were. Its result is printed
/// like any other; the command then exits with the conflict code (3), so a script that only
/// reads the exit code doesn't take a partial run for a whole one.
#[derive(Debug)]
struct LeftAsTheyWere(usize);

impl std::fmt::Display for LeftAsTheyWere {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} left as {} (listed above)", files(self.0), {
            if self.0 == 1 { "it was" } else { "they were" }
        })
    }
}

impl std::error::Error for LeftAsTheyWere {}

/// `Ok` when nothing was skipped (see `LeftAsTheyWere`).
fn none_skipped(skipped: &[mosaic_core::api::FailedLink]) -> Result<()> {
    match skipped.len() {
        0 => Ok(()),
        n => Err(LeftAsTheyWere(n).into()),
    }
}

fn print<T: Serialize>(json: bool, value: &T, human: impl FnOnce(&T) -> String) -> Result<()> {
    if json {
        println!("{}", serde_json::to_string_pretty(value)?);
    } else {
        let s = human(value);
        if !s.is_empty() {
            println!("{s}");
        }
    }
    Ok(())
}

#[derive(Subcommand)]
enum BackupCmd {
    /// Snapshot notes/planner. Private history, rules, workflows and settings are opt-in.
    Create {
        destination: PathBuf,
        #[arg(long)]
        include_private_state: bool,
    },
    /// Validate checksums and preview conflicts. Add --apply to create the NEW vault.
    Restore {
        bundle: PathBuf,
        destination: PathBuf,
        #[arg(long)]
        apply: bool,
        /// Restore private state too; workflows remain paused until explicitly resumed.
        #[arg(long)]
        include_private_state: bool,
    },
}

fn main() {
    let cli = Cli::parse();
    let json = cli.json;
    mosaic_core::diag::set_process(if matches!(cli.cmd, Cmd::Mcp { .. }) {
        "mcp"
    } else {
        "cli"
    });
    mosaic_core::diag::install_panic_hook(None);
    if matches!(cli.cmd, Cmd::Mcp { .. }) {
        mcp::log_warnings_to_stderr();
    } else {
        quiet_on_closed_pipe();
    }
    if let Err(e) = run(cli) {
        // A tool's own error (`mosaic call` and the commands built on tools).
        let tool = e.downcast_ref::<mcp::ToolFailure>();
        let skipped = e.downcast_ref::<LeftAsTheyWere>().is_some();
        if json {
            let body = match (e.downcast_ref::<Error>(), tool) {
                (Some(core), _) => serde_json::to_value(core).unwrap_or_default(),
                (None, Some(tool)) => tool.body.clone(),
                (None, None) if skipped => {
                    serde_json::json!({ "code": "conflict", "message": e.to_string() })
                }
                (None, None) => serde_json::json!({ "code": "error", "message": e.to_string() }),
            };
            eprintln!("{body}");
        } else {
            eprintln!("mosaic: {e:#}");
        }
        std::process::exit(match (e.downcast_ref::<Error>(), tool) {
            (Some(Error::NotFound(_)), _) => 2,
            (Some(Error::Conflict { .. }), _) => 3,
            (None, Some(tool)) => tool.exit_code(),
            (None, None) if skipped => 3,
            _ => 1,
        });
    }
}

/// `mosaic tools | head`: the reader closing the pipe ends the command, as for any Unix tool.
/// Rust ignores SIGPIPE by default, which would turn it into a panic (and a line in the crash log).
/// The MCP server keeps Rust's default: its client going away is an error it reports.
fn quiet_on_closed_pipe() {
    #[cfg(unix)]
    // SAFETY: resets one signal to its default handler, before any thread starts.
    unsafe {
        libc::signal(libc::SIGPIPE, libc::SIG_DFL);
    }
}

fn run(cli: Cli) -> Result<()> {
    if let Cmd::Backup { action } = &cli.cmd {
        if !cli.may_change.is_empty() {
            bail!("backup operations are unavailable to restricted workflow invocations");
        }
        let support =
            mosaic_core::settings::app_support_dir().context("Application Support unavailable")?;
        return match action {
            BackupCmd::Create {
                destination,
                include_private_state,
            } => {
                let root = vault_path(cli.vault)?;
                let result = mosaic_core::backup::create(
                    &root,
                    destination,
                    &support,
                    mosaic_core::backup::BackupOptions {
                        include_private_state: *include_private_state,
                    },
                )?;
                print(cli.json, &result, |m| {
                    format!(
                        "Created unencrypted backup: {} files.\n{}",
                        m.files.len(),
                        m.warnings.join("\n")
                    )
                })
            }
            BackupCmd::Restore {
                bundle,
                destination,
                apply,
                include_private_state,
            } => {
                if *apply {
                    let result = mosaic_core::backup::restore(
                        bundle,
                        destination,
                        &support,
                        *include_private_state,
                    )?;
                    print(cli.json, &result, |r| {
                        format!(
                            "Restored new vault: {}\n{}",
                            r.destination.display(),
                            r.warnings.join("\n")
                        )
                    })
                } else {
                    let preview = mosaic_core::backup::preview(bundle, destination)?;
                    print(cli.json, &preview, |p| {
                        format!(
                            "Dry run: {} files, {} bytes. Can restore: {}.\n{}\n{}\nUse --apply to create the new vault; private state requires --include-private-state.",
                            p.files,
                            p.bytes,
                            p.can_restore,
                            p.conflicts.join("\n"),
                            p.warnings.join("\n")
                        )
                    })
                }
            }
        };
    }
    if let Cmd::SwapApps { staged, installed } = &cli.cmd {
        mosaic_core::app_install::swap_apps(staged, installed)?;
        return Ok(());
    }
    if let Cmd::Skill { action, dir } = &cli.cmd {
        return skill(action, dir.clone(), cli.json);
    }
    if let Cmd::Guide { topic } = &cli.cmd {
        print!("{}", guide(topic.as_deref())?);
        return Ok(());
    }
    if let Cmd::Tools { name } = &cli.cmd {
        return tool_cli::tools(name.as_deref(), cli.json);
    }
    if let Cmd::Completions { shell } = &cli.cmd {
        use clap::CommandFactory;
        clap_complete::generate(
            *shell,
            &mut Cli::command(),
            "mosaic",
            &mut std::io::stdout(),
        );
        return Ok(());
    }
    if matches!(cli.cmd, Cmd::Doctor) {
        return doctor::run(cli.vault, cli.json);
    }
    let mode = if cli.vault.is_some() {
        mcp::VaultMode::Pinned
    } else {
        mcp::VaultMode::FollowApp
    };
    warn_unknown_scopes(&cli.may_change);
    if let Cmd::Mcp { tools } = &cli.cmd {
        let toolsets = tools
            .as_deref()
            .map(mosaic_core::mcp_setup::Toolset::parse_list)
            .transpose()
            .map_err(Error::Invalid)?;
        return serve_mcp(cli.vault, mode, cli.may_change, toolsets);
    }
    // A `mosaic` older than the app (a separately installed copy): said once, where a person reads
    // it. Not with --json, whose stderr scripts read.
    if !cli.json
        && let Some(app) = mosaic_core::version::app_ahead()
    {
        eprintln!("mosaic: {}.", mosaic_core::version::behind_note(&app));
    }
    let root = vault_path(cli.vault)?;
    // `mcp` returned above, so everything below runs as the command line.
    let mut ws = Workspace::open(&root)
        .with_context(|| format!("opening vault {}", root.display()))?
        .validating()
        .with_source(Source::Cli);
    if !cli.may_change.is_empty() {
        ws = ws.with_change_allowlist(cli.may_change.clone());
    }
    // One agent session across `mosaic` commands: its proposals stay its own (see
    // `PROPOSAL_SESSION_ENV`).
    ws = ws.with_proposal_session(&mosaic_core::api::proposal_session_token());
    let json = cli.json;
    if tool_cli::handles(&cli.cmd) {
        // These run the MCP server's own tools, which keep the index fresh themselves.
        let restricted = (!cli.may_change.is_empty()).then_some(cli.may_change);
        return tool_cli::run(cli.cmd, ws, root, restricted, json);
    }
    // The index is shared with the app (WAL). While the app's watcher keeps it current the command
    // reads it as it is; otherwise an incremental sync picks up what changed (a walk of the vault).
    let needs_index = matches!(
        cli.cmd,
        Cmd::Search { .. }
            | Cmd::Replace { .. }
            | Cmd::Query { .. }
            | Cmd::Days { .. }
            | Cmd::CarryOver { .. }
            | Cmd::Backlinks { .. }
            | Cmd::Similar { .. }
            | Cmd::Tags { .. }
            | Cmd::Outline { .. }
            | Cmd::Rename { .. }
            | Cmd::Move { .. }
            // Undoing a rename renames back, rewriting links found through the index.
            | Cmd::Undo { .. }
    );
    if needs_index && !ws.index().watched_within(mcp::APP_HEARTBEAT_AGE) {
        ws.sync(|_, _| {})?;
    }
    // A command is one agent request: its folder rules are read once (see `freeze_rules`).
    let _rules = ws.freeze_rules();
    match cli.cmd {
        Cmd::Templates { path } => print(json, &ws.list_templates(path.as_deref())?, |v| {
            let mut lines: Vec<String> = v.templates.iter().map(|t| t.path.clone()).collect();
            if path.is_some() {
                lines.push(format!(
                    "Default: {}",
                    v.default.template.as_deref().unwrap_or("Blank")
                ));
            }
            lines.join("\n")
        }),
        Cmd::Template {
            action: TemplateCmd::Render(a),
        } => print(json, &ws.render_template(&a.into())?, |p| p.content.clone()),
        Cmd::Note {
            action: NoteCmd::Create(a),
        } => print(json, &ws.create_note(&a.into())?, |n| {
            done(&n.written, "created")
        }),
        Cmd::List { dir, recursive } => print(json, &ws.files.list(&dir, recursive)?, |entries| {
            entries
                .iter()
                .map(|e| {
                    if e.is_dir {
                        format!("{}/", e.path)
                    } else {
                        e.path.clone()
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }),
        Cmd::Read {
            path,
            heading,
            lines,
        } => {
            let f = ws
                .files
                .read_part(&path, heading.as_deref(), lines.as_deref())?;
            print(json, &f, |f| match &f.file.content {
                Some(c) => c.trim_end_matches('\n').to_string(),
                None => format!(
                    "({:?} file, {} bytes — binary content not shown)",
                    f.file.kind, f.file.size
                ),
            })
        }
        Cmd::Search {
            query,
            limit,
            offset,
        } => {
            let hits = ws.search_page(&query.join(" "), offset, limit)?;
            print(json, &marked(hits), |hits| {
                hits.iter()
                    .map(|h| {
                        // A PDF's page, or the PDF page a highlight quotes.
                        let at = match (&h.pdf, h.page) {
                            (Some(pdf), Some(page)) => format!("  ({pdf}, p. {page})"),
                            (None, Some(page)) => format!("  (p. {page})"),
                            _ => String::new(),
                        };
                        format!("{}{at}\n    {}", h.path, h.snippet.replace('\n', " "))
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        Cmd::Replace {
            find,
            replace,
            regex,
            case,
            word,
            path,
            tag,
            dry_run,
        } => {
            let query = mosaic_core::replace::ReplaceQuery {
                find,
                replace,
                match_case: case,
                whole_word: word,
                regex,
                path,
                tag,
            };
            if dry_run {
                let preview = ws.files.preview_replace_everywhere(&query)?;
                print(json, &preview, replace_preview_text)
            } else {
                let replaced = ws.files.replace_everywhere(&query)?;
                print(json, &replaced, replaced_text)?;
                none_skipped(&replaced.skipped)
            }
        }
        Cmd::Query { query } => print(json, &ws.query(&query.join(" "))?, |r| {
            let mut lines: Vec<String> = r
                .rows
                .iter()
                .map(|row| {
                    let cells: Vec<String> = r
                        .columns
                        .iter()
                        .map(|c| format!("{c}: {}", row.cell(c)))
                        .collect();
                    let head = match &row.task {
                        Some(t) => format!(
                            "{}- [{}] {}   ({}:{})",
                            "    ".repeat(t.depth),
                            t.mark,
                            t.text,
                            row.path,
                            t.line
                        ),
                        None => row.path.clone(),
                    };
                    if cells.is_empty() {
                        head
                    } else {
                        format!("{head}\n    {}", cells.join("   "))
                    }
                })
                .collect();
            if r.total > r.rows.len() {
                lines.push(format!(
                    "({} of {} shown; add limit:N for more)",
                    r.rows.len(),
                    r.total
                ));
            } else if r.rows.is_empty() {
                lines.push(
                    if r.rows.is_empty() && query.iter().any(|q| q.contains("task:")) {
                        "no matching tasks".into()
                    } else {
                        "no matching notes".into()
                    },
                );
            }
            lines.join("\n")
        }),
        Cmd::Agents { sync } => {
            let agents = ws.agents()?;
            if sync {
                let r = ws.mirror_agents()?;
                if !json {
                    for s in &r.skipped {
                        eprintln!(
                            "skipped {s}: .claude/skills/{s} exists and wasn't made by Mosaic"
                        );
                    }
                }
            }
            print(json, &agents, |list| {
                if list.is_empty() {
                    return format!(
                        "no agents (add notes to {}/)",
                        mosaic_core::agents::AGENTS_DIR
                    );
                }
                list.iter()
                    .map(|a| {
                        let when = a
                            .schedule
                            .as_deref()
                            .map_or(String::new(), |s| format!("   [{s}]"));
                        format!("{:<24} {}{when}\n    {}", a.name, a.description, a.path)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        Cmd::Days { from, to } => {
            let today = mosaic_core::days::today();
            let from = from.unwrap_or_else(|| today.clone());
            let to = match to {
                Some(t) => t,
                None => mosaic_core::days::plus_days(&from, 6)?,
            };
            print(json, &ws.days(&from, &to, &today)?, |r| {
                let task = |t: &mosaic_core::days::DayTask| {
                    let place = if t.daily {
                        String::new()
                    } else {
                        format!("   ({})", t.path)
                    };
                    format!(
                        "  {}- [{}] {}{place}",
                        "    ".repeat(t.depth),
                        t.mark,
                        t.text
                    )
                };
                let mut out = Vec::new();
                if !r.overdue.is_empty() {
                    out.push("Overdue".to_string());
                    out.extend(r.overdue.iter().map(task));
                }
                for d in &r.days {
                    let note = d
                        .note
                        .as_deref()
                        .map_or(String::new(), |n| format!("   {n}"));
                    out.push(format!("{}{note}", d.date));
                    out.extend(d.tasks.iter().map(task));
                }
                out.join("\n")
            })
        }
        Cmd::CarryOver { day } => {
            let day = day.unwrap_or_else(mosaic_core::days::today);
            print(json, &ws.carry_over(&day, None, None)?, |c| {
                match (&c.from, c.moved) {
                    (Some(from), n) if n > 0 => format!(
                        "moved {n} task{} from {from} to {}{}",
                        if n == 1 { "" } else { "s" },
                        c.to,
                        if c.created { " (created)" } else { "" }
                    ),
                    _ => "nothing to carry over".into(),
                }
            })
        }
        Cmd::Create { path, content } => {
            let w = ws.files.create(&path, &content_arg(content)?)?;
            print(json, &w, |w| done(w, "created"))
        }
        Cmd::Write {
            path,
            content,
            expected_hash,
        } => {
            let w = ws
                .files
                .write(&path, &content_arg(content)?, expected_hash.as_deref())?;
            print(json, &w, |w| done(w, "wrote"))
        }
        Cmd::Append { path, content } => {
            let w = ws.files.append(&path, &content_arg(content)?)?;
            print(json, &w, |w| done(w, "appended to"))
        }
        Cmd::Patch {
            path,
            find,
            replace,
            expected_hash,
        } => {
            let w = ws
                .files
                .patch(&path, &find, &replace, expected_hash.as_deref())?;
            print(json, &w, |w| done(w, "patched"))
        }
        Cmd::Rename {
            from,
            to,
            no_update_links,
        } => {
            let r = ws.files.rename(&from, &to, !no_update_links)?;
            print(json, &r, |r| {
                if let Some(id) = r.review {
                    return format!(
                        "proposed renaming {from} to {}: waiting for review (proposal {id})",
                        r.path
                    );
                }
                let mut s = format!("renamed to {}", r.path);
                if !r.updated_links_in.is_empty() {
                    s.push_str(&format!(
                        "\nupdated links in: {}",
                        r.updated_links_in.join(", ")
                    ));
                }
                s.push_str(&failed_links(r));
                s
            })
        }
        Cmd::Bookmarks { action } => {
            let list = match action {
                None => ws.files.bookmarks(),
                Some(BookmarkCmd::Add { path }) => ws.files.add_bookmark(&path)?,
                Some(BookmarkCmd::Remove { path }) => ws.files.remove_bookmark(&path)?,
            };
            print(json, &list, |list| {
                list.iter()
                    .map(|b| {
                        if b.exists {
                            b.path.clone()
                        } else {
                            format!("{}  (missing)", b.path)
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        Cmd::Copy { from, to } => {
            let w = ws.files.copy(&from, &to)?;
            print(json, &w, |w| done(w, "copied to"))
        }
        Cmd::Delete { path } => {
            let t = ws.files.trash(std::slice::from_ref(&path))?;
            match t.proposed.first() {
                Some(p) => {
                    let id = p.review;
                    print(
                        json,
                        &serde_json::json!({ "path": path, "review": id }),
                        |_| {
                            format!(
                                "proposed deleting {path}: waiting for the person's review (proposal {id})"
                            )
                        },
                    )
                }
                None => print(
                    json,
                    &serde_json::json!({ "deleted": path, "operation": t.operation }),
                    |_| match t.operation {
                        Some(id) => format!(
                            "moved {path} to the Trash\nUndo it with `mosaic undo --operation {id}`."
                        ),
                        None => format!("moved {path} to the Trash"),
                    },
                ),
            }
        }
        Cmd::Mkdir { path } => {
            ws.files.mkdir(&path)?;
            print(json, &serde_json::json!({ "created": path }), |_| {
                format!("created folder {path}")
            })
        }
        Cmd::Similar { path, limit } => {
            print(json, &ws.links.similar_notes(&path, limit)?, |notes| {
                notes
                    .iter()
                    .map(|n| format!("{}  ({})", n.path, n.reasons.join("; ")))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        Cmd::Backlinks { path } => print(json, &ws.links.backlinks(&path)?, |bs| {
            bs.iter()
                .map(|b| {
                    if b.line == 0 {
                        // Canvases and drawings have no line numbers.
                        format!("{}  {}", b.source, b.context)
                    } else {
                        format!("{}:{}  {}", b.source, b.line, b.context)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }),
        Cmd::Tags { cmd: None } => print(json, &ws.tags()?, |tags| {
            tags.iter()
                .map(|t| format!("#{}  {}", t.tag, t.count))
                .collect::<Vec<_>>()
                .join("\n")
        }),
        Cmd::Tags {
            cmd: Some(TagsCmd::Rename { from, to, dry_run }),
        } => {
            if dry_run {
                let preview = ws.files.preview_tag_rename(&from, &to)?;
                print(json, &preview, tag_preview_text)
            } else {
                let renamed = ws.files.rename_tag(&from, &to, None)?;
                print(json, &renamed, tag_renamed_text)?;
                none_skipped(&renamed.skipped)
            }
        }
        Cmd::Tags {
            cmd: Some(TagsCmd::Undo { operation }),
        } => {
            let undone = ws.files.undo_operation(operation)?;
            print(json, &undone, |u| operation_undone_text(u, "tags undo"))?;
            none_skipped(&undone.skipped)
        }
        Cmd::Outline { path } => print(json, &ws.links.outline(&path)?, |o| {
            serde_json::to_string_pretty(o).unwrap_or_default()
        }),
        Cmd::Move { paths, to } => print(json, &ws.files.move_into(&paths, &to)?, |moved| {
            moved
                .iter()
                .map(|r| format!("moved to {}{}", r.path, failed_links(r)))
                .collect::<Vec<_>>()
                .join("\n")
        }),
        Cmd::History { path, limit } => print(json, &ws.files.history(&path, limit)?, |vs| {
            vs.iter().map(version_line).collect::<Vec<_>>().join("\n")
        }),
        Cmd::Restore {
            path,
            id,
            expected_hash,
        } => {
            let w = ws.files.restore(&path, id, expected_hash.as_deref())?;
            print(json, &w, |w| match w.review {
                Some(_) => done(w, "restored"),
                None => format!("restored {} ({})", w.path, &w.hash[..12]),
            })
        }
        Cmd::Render { path, output, dark } => {
            let svg = render_file(&ws, &path, dark)?;
            let out = output.unwrap_or_else(|| {
                let stem = path.rsplit('/').next().unwrap_or(&path);
                PathBuf::from(format!(
                    "{}.png",
                    stem.strip_suffix(".canvas").unwrap_or(stem)
                ))
            });
            let svg_out = out
                .extension()
                .is_some_and(|e| e.eq_ignore_ascii_case("svg"));
            let bytes = if svg_out {
                svg.into_bytes()
            } else {
                png::svg_to_png(&svg, 2.0)?
            };
            std::fs::write(&out, bytes).with_context(|| format!("writing {}", out.display()))?;
            print(json, &out.display().to_string(), |p| format!("wrote {p}"))
        }
        Cmd::Activity { limit } => print(json, &ws.files.activity(limit)?, |vs| {
            vs.iter().map(version_line).collect::<Vec<_>>().join("\n")
        }),
        Cmd::Proposals { limit } => print(json, &ws.review().list(true, limit)?, |ps| {
            if ps.is_empty() {
                return "no proposals".into();
            }
            ps.iter()
                .map(|p| {
                    let who = p.actor.clone().unwrap_or_else(|| p.source.clone());
                    let mut line = format!(
                        "{:>6}  {:<9}  {:<8}  {who:<16}  {}",
                        p.id, p.status, p.action, p.path
                    );
                    if let Some(r) = &p.reason {
                        line.push_str(&format!("\n        reason: {r}"));
                    }
                    if p.overwrote {
                        line.push_str(
                            "\n        accepted over the person's own changes made since",
                        );
                    }
                    if p.stale {
                        line.push_str(
                            "\n        the file changed since; the person will see a conflict",
                        );
                    }
                    line
                })
                .collect::<Vec<_>>()
                .join("\n")
        }),
        Cmd::Withdraw { id } => {
            ws.review().withdraw(id)?;
            print(json, &serde_json::json!({ "withdrawn": id }), |_| {
                format!("withdrew proposal {id}")
            })
        }
        Cmd::Undo {
            id,
            operation: true,
        } => {
            let undone = ws.files.undo_operation(id)?;
            print(json, &undone, |u| {
                operation_undone_text(u, "undo --operation")
            })?;
            none_skipped(&undone.skipped)
        }
        Cmd::Undo { id, .. } => {
            // Under review (or `--may-change`) the undo is only proposed: say so.
            let undone = ws.files.undo_detailed(id)?;
            print(json, &undone, |u| match u.review {
                Some(proposal) => format!(
                    "proposed: undoing change {id} to {} is waiting for the person's review in the Mosaic app (proposal {proposal})",
                    u.path
                ),
                None => format!("undone: {}", u.path),
            })
        }
        // As agents see them: paths in folders hidden from agents are left out.
        Cmd::Preferences => print(json, &ws.revised_vault_preferences()?.value, |p| {
            serde_json::to_string_pretty(p).expect("preferences")
        }),
        Cmd::Guide { .. } => unreachable!(),
        Cmd::Tools { .. } | Cmd::Completions { .. } | Cmd::Doctor => unreachable!("handled above"),
        Cmd::Call { .. }
        | Cmd::Board { .. }
        | Cmd::Todo { .. }
        | Cmd::Calendar { .. }
        | Cmd::Index { .. }
        | Cmd::Links { .. }
        | Cmd::Open { .. } => unreachable!("run by tool_cli"),
        Cmd::Skill { .. } => unreachable!("handled above"),
        Cmd::Backup { .. } => unreachable!(),
        Cmd::SwapApps { .. } => unreachable!(),
        Cmd::Mcp { .. } => unreachable!("served above"),
    }
}

/// Links a move couldn't rewrite: the move happened, and the app offers Fix links for it.
fn failed_links(r: &mosaic_core::api::Renamed) -> String {
    r.failed_links_in
        .iter()
        .map(|f| format!("\ncouldn't update links in {}: {}", f.path, f.error))
        .collect()
}

/// Search hits with their matches in `**`, as a terminal or a script reads them.
fn marked(mut hits: Vec<mosaic_core::index::SearchHit>) -> Vec<mosaic_core::index::SearchHit> {
    for h in &mut hits {
        h.snippet = h.snippet_marked("**", "**");
    }
    hits
}

#[cfg(test)]
mod may_change_tests {
    use super::*;

    /// The app passes each workflow's `may-change` entry as `--may-change=<entry>`, so one that
    /// starts with "-" is a value, not an unknown option that stops the server.
    #[test]
    fn a_may_change_entry_starting_with_a_hyphen_is_a_value() {
        let cli = Cli::try_parse_from(["mosaic", "--may-change=-archive", "mcp"]).unwrap();
        assert_eq!(cli.may_change, ["-archive"]);
    }
}

#[cfg(test)]
mod parity_tests {
    use super::*;
    use clap::CommandFactory;
    use std::collections::BTreeMap;

    /// The table in docs/MCP_COVERAGE.md between the `cli` markers: tool name → the cell that says
    /// how a terminal reaches it.
    fn table() -> BTreeMap<String, String> {
        let doc = include_str!("../../../docs/MCP_COVERAGE.md");
        let start = doc.find("<!-- cli:start -->").expect("cli:start marker");
        let end = doc.find("<!-- cli:end -->").expect("cli:end marker");
        doc[start..end]
            .lines()
            .filter_map(|line| {
                let mut cells = line.trim().trim_matches('|').split('|').map(str::trim);
                let tool = cells.next()?.strip_prefix('`')?.strip_suffix('`')?;
                Some((tool.to_string(), cells.next()?.to_string()))
            })
            .collect()
    }

    /// Whether `mosaic <words…>` is a command in the clap tree.
    fn is_command(words: &str) -> bool {
        let mut at = Cli::command();
        for word in words.split_whitespace() {
            match at.find_subcommand(word) {
                Some(next) => at = next.clone(),
                None => return false,
            }
        }
        true
    }

    #[test]
    fn every_mcp_tool_has_a_command_or_a_reason() {
        let table = table();
        let tools: Vec<String> = mcp::tools().iter().map(|t| t.name.to_string()).collect();
        let missing: Vec<&String> = tools.iter().filter(|t| !table.contains_key(*t)).collect();
        assert!(
            missing.is_empty(),
            "MCP tools with no row in docs/MCP_COVERAGE.md's command-line table: {missing:?}. \
             Give each a `mosaic …` command, or `mosaic call` with the reason in parentheses."
        );
        let unknown: Vec<&String> = table.keys().filter(|t| !tools.contains(t)).collect();
        assert!(
            unknown.is_empty(),
            "rows for tools that don't exist: {unknown:?}"
        );

        for (tool, cell) in &table {
            let command = cell
                .strip_prefix("`mosaic ")
                .and_then(|rest| rest.split_once('`'))
                .unwrap_or_else(|| {
                    panic!("{tool}: the cell must start with `mosaic …`, got {cell:?}")
                });
            let (words, after) = command;
            assert!(
                is_command(words),
                "{tool}: `mosaic {words}` isn't a command"
            );
            if words == "call" {
                let reason = after.trim();
                assert!(
                    reason.starts_with('(') && reason.ends_with(')') && reason.len() > 12,
                    "{tool}: a `mosaic call` row says why it has no command of its own, in parentheses"
                );
            }
        }
    }

    #[test]
    fn the_guard_would_catch_a_command_that_doesnt_exist() {
        assert!(is_command("board add"));
        assert!(is_command("index"));
        assert!(!is_command("board nope"));
        assert!(!is_command("nope"));
    }
}
