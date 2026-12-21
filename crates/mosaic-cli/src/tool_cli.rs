//! Commands that run the MCP server's tools from a terminal: `mosaic call` runs any of them, and
//! `board`, `todo`, `calendar`, `index` and `links` are friendlier fronts for the common ones. They
//! go through the server itself (`mcp::Local`), so there is one implementation of each operation.

use crate::Cmd;
use crate::mcp::{Local, ToolFailure};
use anyhow::{Context, Result};
use clap::{Subcommand, ValueEnum};
use serde_json::{Value, json};
use std::io::{IsTerminal, Read};
use std::path::PathBuf;

/// The Board's columns a task can be put in. `done` is reached with `board done`.
#[derive(Clone, Copy, ValueEnum)]
pub enum Column {
    New,
    Blocked,
    InProgress,
    InQa,
}

impl Column {
    fn name(self) -> &'static str {
        match self {
            Column::New => "new",
            Column::Blocked => "blocked",
            Column::InProgress => "in-progress",
            Column::InQa => "in-qa",
        }
    }
}

#[derive(Subcommand)]
pub enum BoardCmd {
    /// Show one task in full.
    Show {
        /// The task's id, or the start of it.
        id: String,
    },
    /// Add a task.
    Add {
        #[arg(required = true)]
        title: Vec<String>,
        /// Epic id (or the start of it) from `mosaic board epics`.
        #[arg(long)]
        epic: Option<String>,
        /// The column it starts in (default new).
        #[arg(long, value_enum)]
        status: Option<Column>,
        /// Due date, YYYY-MM-DD.
        #[arg(long)]
        due: Option<String>,
        #[arg(long)]
        description: Option<String>,
        /// Estimate in minutes.
        #[arg(long)]
        estimate: Option<i64>,
    },
    /// Move a task to another column.
    Move {
        id: String,
        #[arg(value_enum)]
        status: Column,
    },
    /// Complete a task.
    Done {
        id: String,
        /// Complete it even when some of its subtasks aren't done.
        #[arg(long)]
        with_open_subtasks: bool,
    },
    /// Reopen a completed task as new.
    Reopen { id: String },
    /// List the epics.
    Epics,
    /// Set a column's work-in-progress limit, or `none` to remove it. Never a block: tasks can
    /// still be moved into a full column, which `mosaic board` then marks over its limit.
    Limit {
        #[arg(value_enum)]
        column: LimitColumn,
        /// A whole number from 1 to 999, or `none`.
        limit: String,
    },
}

/// Every Board column, for `board limit`.
#[derive(Clone, Copy, ValueEnum)]
pub enum LimitColumn {
    New,
    Blocked,
    InProgress,
    InQa,
    Done,
}

impl LimitColumn {
    fn name(self) -> &'static str {
        match self {
            LimitColumn::New => "new",
            LimitColumn::Blocked => "blocked",
            LimitColumn::InProgress => "in-progress",
            LimitColumn::InQa => "in-qa",
            LimitColumn::Done => "done",
        }
    }
}

#[derive(Subcommand)]
pub enum TodoCmd {
    /// Add a to-do: some text, or a Board task with --task.
    Add {
        text: Vec<String>,
        /// Put this Board task (id or the start of it) on the list instead of text.
        #[arg(long)]
        task: Option<String>,
        /// Remind at this time: `2026-12-10 17:00` (this computer's time) or RFC 3339.
        #[arg(long)]
        remind: Option<String>,
    },
    /// Tick a to-do off.
    Done { id: String },
    /// Untick a to-do.
    Reopen { id: String },
    /// Take a to-do off the list.
    Remove { id: String },
}

#[derive(Subcommand)]
pub enum CalendarCmd {
    /// Add an event. A date makes it all-day; a date and time makes it timed.
    Add {
        #[arg(required = true)]
        title: Vec<String>,
        /// `2026-12-20` (all day), `2026-12-20 09:00` (this computer's time) or RFC 3339.
        #[arg(long)]
        start: String,
        /// Same forms as --start. Default: the same day (all-day), or an hour later (timed).
        #[arg(long)]
        end: Option<String>,
        /// IANA timezone the event lives in (default: this computer's).
        #[arg(long)]
        timezone: Option<String>,
        #[arg(long)]
        location: Option<String>,
        #[arg(long)]
        description: Option<String>,
    },
    /// Export every event as iCalendar (.ics).
    Export {
        /// Write to this file instead of printing.
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
}

#[derive(Subcommand)]
pub enum IndexCmd {
    /// Rebuild the search index from the files.
    Rebuild,
}

#[derive(Subcommand)]
pub enum LinksCmd {
    /// List moves whose links weren't all rewritten.
    Unfinished,
    /// Finish rewriting the links of one of those moves.
    Fix {
        /// The move's id from `mosaic links unfinished`.
        id: i64,
    },
}

/// Whether `cmd` is one of the commands this module runs.
pub fn handles(cmd: &Cmd) -> bool {
    matches!(
        cmd,
        Cmd::Call { .. }
            | Cmd::Board { .. }
            | Cmd::Todo { .. }
            | Cmd::Calendar { .. }
            | Cmd::Index { .. }
            | Cmd::Links { .. }
            | Cmd::Open { .. }
    )
}

pub fn run(
    cmd: Cmd,
    ws: mosaic_core::Workspace,
    root: PathBuf,
    may_change: Option<Vec<String>>,
    as_json: bool,
) -> Result<()> {
    // Tools run on the blocking pool (see `mcp::contained`), so this needs the full runtime.
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let mut server = Local::start(ws, root, may_change).await?;
        let out = Out { json: as_json };
        match cmd {
            Cmd::Call { tool, arguments } => call(&mut server, &tool, arguments, &out).await,
            Cmd::Board { action, all } => board(&mut server, action, all, &out).await,
            Cmd::Todo { action, all } => todo(&mut server, action, all, &out).await,
            Cmd::Calendar { action, from, to } => {
                calendar(&mut server, action, from, to, &out).await
            }
            Cmd::Index { action } => index(&mut server, action, &out).await,
            Cmd::Links { action } => links(&mut server, action, &out).await,
            Cmd::Open { path } => open(&mut server, path, &out).await,
            _ => unreachable!("checked by `handles`"),
        }
    })
}

/// Prints a tool's answer: as it is with `--json`, otherwise through `human`.
struct Out {
    json: bool,
}

impl Out {
    fn show(&self, value: &Value, human: impl FnOnce(&Value) -> String) -> Result<()> {
        if self.json {
            println!("{}", serde_json::to_string_pretty(value)?);
        } else {
            let text = human(value);
            if !text.is_empty() {
                println!("{text}");
            }
        }
        Ok(())
    }
}

/// `mosaic call <tool> [arguments]`: the arguments are a JSON object, given inline or on stdin (`-`).
async fn call(server: &mut Local, tool: &str, arguments: Option<String>, out: &Out) -> Result<()> {
    let text = match arguments.as_deref() {
        None => "{}".to_string(),
        Some("-") => {
            let mut stdin = std::io::stdin();
            if stdin.is_terminal() {
                anyhow::bail!("`-` reads the arguments from stdin: pipe a JSON object in");
            }
            let mut text = String::new();
            stdin.read_to_string(&mut text)?;
            text
        }
        Some(text) => text.to_string(),
    };
    let arguments: Value = serde_json::from_str(&text)
        .with_context(|| format!("the arguments aren't JSON; see `mosaic tools {tool}`"))?;
    if !arguments.is_object() {
        anyhow::bail!("the arguments must be a JSON object, e.g. '{{\"path\":\"Notes/Plan.md\"}}'");
    }
    if !crate::mcp::tools().iter().any(|t| t.name == tool) {
        return Err(no_such_tool(tool).into());
    }
    let answer = server.call(tool, arguments).await?;
    out.show(&answer, |value| match value {
        Value::String(text) => text.trim_end().to_string(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    })
}

/// `mosaic tools [name]`: what `mosaic call` can run. Needs no vault.
pub fn tools(name: Option<&str>, as_json: bool) -> Result<()> {
    let all = crate::mcp::tools();
    let Some(name) = name else {
        if as_json {
            println!("{}", serde_json::to_string_pretty(&all)?);
            return Ok(());
        }
        let width = all.iter().map(|t| t.name.len()).max().unwrap_or(0);
        for tool in &all {
            let about = tool.description.as_deref().unwrap_or_default();
            println!("{:width$}  {}", tool.name, first_sentence(about));
        }
        return Ok(());
    };
    let Some(tool) = all.iter().find(|t| t.name == name) else {
        return Err(no_such_tool(name).into());
    };
    if as_json {
        println!("{}", serde_json::to_string_pretty(tool)?);
        return Ok(());
    }
    println!("{}\n", tool.name);
    println!("{}", tool.description.as_deref().unwrap_or_default());
    let schema = Value::Object((*tool.input_schema).clone());
    let required: Vec<&str> = schema["required"]
        .as_array()
        .map(|names| names.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    match schema["properties"].as_object() {
        Some(fields) if !fields.is_empty() => {
            println!("\nArguments (a JSON object):");
            for (field, spec) in fields {
                let need = if required.contains(&field.as_str()) {
                    "required"
                } else {
                    "optional"
                };
                let about = one_line(spec["description"].as_str().unwrap_or_default());
                println!("  {field} ({}, {need})  {about}", kind(spec));
            }
        }
        _ => println!("\nNo arguments."),
    }
    Ok(())
}

fn no_such_tool(name: &str) -> ToolFailure {
    ToolFailure::new(
        "not_found",
        format!("no tool named {name:?}; `mosaic tools` lists them"),
    )
}

/// Doc comments wrap; a terminal line shouldn't.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A schema property's type in a word: `string`, `integer`, `string or null`, `one of new, done`.
fn kind(spec: &Value) -> String {
    if let Some(choices) = spec["enum"].as_array() {
        let names: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
        return format!("one of {}", names.join(", "));
    }
    match &spec["type"] {
        Value::String(name) => name.clone(),
        Value::Array(names) => names
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" or "),
        _ if spec.get("$ref").is_some() || spec.get("anyOf").is_some() => "see --json".into(),
        _ => "any".into(),
    }
}

fn first_sentence(text: &str) -> &str {
    match text.find(". ") {
        Some(end) => &text[..=end],
        None => text,
    }
}

/// The first 8 characters of an id: enough to tell tasks apart, and accepted back by every command.
fn short(id: &Value) -> &str {
    let id = id.as_str().unwrap_or_default();
    id.get(..8).unwrap_or(id)
}

/// The one item whose id is `given` or starts with it. None is `not_found`; several is `invalid`,
/// naming them so the person can type a little more.
fn pick<'a>(items: &'a [Value], given: &str, what: &str, label: &str) -> Result<&'a Value> {
    let wanted = given.trim().to_lowercase();
    let id_of = |item: &Value| item["id"].as_str().unwrap_or_default().to_lowercase();
    if let Some(exact) = items.iter().find(|item| id_of(item) == wanted) {
        return Ok(exact);
    }
    let found: Vec<&Value> = items
        .iter()
        .filter(|item| !wanted.is_empty() && id_of(item).starts_with(&wanted))
        .collect();
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(ToolFailure::new(
            "not_found",
            format!("no {what} whose id starts with {given:?}"),
        )
        .into()),
        many => Err(ToolFailure::new(
            "invalid",
            format!(
                "{given:?} is the start of {} {what}s' ids ({}); type more of it",
                many.len(),
                many.iter()
                    .map(|item| format!("{} {}", short(&item["id"]), text_of(&item[label])))
                    .collect::<Vec<_>>()
                    .join(", ")
            ),
        )
        .into()),
    }
}

fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn list(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

const COLUMNS: [(&str, &str); 5] = [
    ("in-progress", "In progress"),
    ("in-qa", "In QA"),
    ("blocked", "Blocked"),
    ("new", "New"),
    ("done", "Done"),
];

async fn tasks(server: &mut Local, archived: bool) -> Result<Vec<Value>> {
    Ok(list(
        server
            .call(
                "list_planner_tasks",
                json!({ "include_archived": archived }),
            )
            .await?,
    ))
}

async fn epics(server: &mut Local, archived: bool) -> Result<Vec<Value>> {
    Ok(list(
        server
            .call(
                "list_planner_epics",
                json!({ "include_archived": archived }),
            )
            .await?,
    ))
}

async fn board(server: &mut Local, action: Option<BoardCmd>, all: bool, out: &Out) -> Result<()> {
    match action {
        None => {
            let tasks = tasks(server, all).await?;
            let epics = epics(server, true).await?;
            let columns =
                list(server.call("get_planner_summary", json!({})).await?["columns"].clone());
            out.show(&Value::Array(tasks), |tasks| {
                board_view(tasks, &epics, &columns, all)
            })
        }
        Some(BoardCmd::Limit { column, limit }) => {
            let limit = match limit.trim() {
                "none" => Value::Null,
                given => json!(given.parse::<u32>().map_err(|_| anyhow::anyhow!(
                    "the limit is a whole number from 1 to 999, or `none` to remove it"
                ))?),
            };
            let columns = server
                .call(
                    "set_planner_column_limit",
                    json!({ "status": column.name(), "limit": limit }),
                )
                .await?;
            out.show(&columns, |columns| {
                let set = list(columns.clone())
                    .into_iter()
                    .find(|c| c["status"] == column.name())
                    .unwrap_or_default();
                let name = self::column(&set["status"]);
                match set["limit"].as_u64() {
                    Some(limit) => format!(
                        "{name}: {}{}",
                        limit_label(&set),
                        if set["tasks"].as_u64() > Some(limit) {
                            "  over limit"
                        } else {
                            ""
                        }
                    ),
                    None => format!("{name}: no limit"),
                }
            })
        }
        Some(BoardCmd::Show { id }) => {
            let all_tasks = tasks(server, true).await?;
            let task = pick(&all_tasks, &id, "task", "title")?;
            let epics = epics(server, true).await?;
            out.show(task, |task| task_view(task, &epics))
        }
        Some(BoardCmd::Add {
            title,
            epic,
            status,
            due,
            description,
            estimate,
        }) => {
            let epic_id = match epic {
                Some(given) => {
                    let epics = epics(server, false).await?;
                    Some(pick(&epics, &given, "epic", "title")?["id"].clone())
                }
                None => None,
            };
            let task = server
                .call(
                    "create_planner_task",
                    json!({
                        "title": title.join(" "),
                        "epic_id": epic_id,
                        "status": status.map(Column::name),
                        "due_date": due,
                        "description": description.unwrap_or_default(),
                        "estimate_minutes": estimate,
                    }),
                )
                .await?;
            out.show(&task, |t| {
                format!("added {}  {}", short(&t["id"]), text_of(&t["title"]))
            })
        }
        Some(BoardCmd::Move { id, status }) => {
            let all_tasks = tasks(server, true).await?;
            let task = pick(&all_tasks, &id, "task", "title")?;
            let moved = server
                .call(
                    "move_planner_task",
                    json!({
                        "id": task["id"],
                        "expected_revision": task["revision"],
                        "epic_id": task["epic_id"],
                        "parent_id": task["parent_id"],
                        "status": status.name(),
                    }),
                )
                .await?;
            out.show(&moved, |t| {
                format!(
                    "moved {}  {} to {}",
                    short(&t["id"]),
                    text_of(&t["title"]),
                    column(&t["status"])
                )
            })
        }
        Some(BoardCmd::Done {
            id,
            with_open_subtasks,
        }) => {
            let all_tasks = tasks(server, true).await?;
            let task = pick(&all_tasks, &id, "task", "title")?;
            let done = server
                .call(
                    "complete_planner_task",
                    json!({
                        "id": task["id"],
                        "expected_revision": task["revision"],
                        "allow_incomplete_subtasks": with_open_subtasks,
                    }),
                )
                .await?;
            let title = text_of(&task["title"]).to_string();
            let id = short(&task["id"]).to_string();
            out.show(&done, |_| format!("done {id}  {title}"))
        }
        Some(BoardCmd::Reopen { id }) => {
            let all_tasks = tasks(server, true).await?;
            let task = pick(&all_tasks, &id, "task", "title")?;
            let reopened = server
                .call(
                    "reopen_planner_task",
                    json!({ "id": task["id"], "expected_revision": task["revision"] }),
                )
                .await?;
            let title = text_of(&task["title"]).to_string();
            let id = short(&task["id"]).to_string();
            out.show(&reopened, |_| format!("reopened {id}  {title}"))
        }
        Some(BoardCmd::Epics) => {
            let epics = epics(server, all).await?;
            out.show(&Value::Array(epics), |epics| {
                let lines: Vec<String> = list(epics.clone())
                    .iter()
                    .map(|e| {
                        format!(
                            "{}  {}{}",
                            short(&e["id"]),
                            text_of(&e["title"]),
                            if e["archived_at"].is_null() {
                                ""
                            } else {
                                "  (archived)"
                            }
                        )
                    })
                    .collect();
                if lines.is_empty() {
                    "No epics.".into()
                } else {
                    lines.join("\n")
                }
            })
        }
    }
}

fn column(status: &Value) -> &'static str {
    let status = text_of(status);
    COLUMNS
        .iter()
        .find(|(key, _)| *key == status)
        .map(|(_, name)| *name)
        .unwrap_or("?")
}

fn epic_title<'a>(epics: &'a [Value], id: &Value) -> Option<&'a str> {
    let id = id.as_str()?;
    epics
        .iter()
        .find(|e| e["id"].as_str() == Some(id))
        .and_then(|e| e["title"].as_str())
}

/// `3/5`: a column's cards on the Board and its limit.
fn limit_label(column: &Value) -> String {
    format!(
        "{}/{}",
        column["tasks"].as_u64().unwrap_or(0),
        column["limit"].as_u64().unwrap_or(0)
    )
}

/// The Board as columns of one-line tasks. Done tasks are listed only with `--all`. A column with
/// a limit (`columns`, from `get_planner_summary`) shows its cards on the Board against it, and
/// says when it is over, also when nothing in it is listed.
fn board_view(tasks: &Value, epics: &[Value], columns: &[Value], all: bool) -> String {
    let tasks = list(tasks.clone());
    let mut out = Vec::new();
    for (key, name) in COLUMNS {
        if key == "done" && !all {
            continue;
        }
        let limited = columns
            .iter()
            .find(|c| c["status"] == key && c["limit"].is_u64());
        let mut rows: Vec<&Value> = tasks.iter().filter(|t| t["status"] == key).collect();
        if rows.is_empty() && limited.is_none() {
            continue;
        }
        rows.sort_by_key(|t| t["position"].as_i64().unwrap_or(0));
        out.push(match limited {
            Some(column) => format!(
                "{name}  {}{}",
                limit_label(column),
                if column["tasks"].as_u64() > column["limit"].as_u64() {
                    "  over limit"
                } else {
                    ""
                }
            ),
            None => name.to_string(),
        });
        for task in rows {
            let mut line = format!(
                "  {}  {}{}",
                short(&task["id"]),
                if task["parent_id"].is_null() {
                    ""
                } else {
                    "↳ "
                },
                text_of(&task["title"])
            );
            if let Some(due) = task["due_date"].as_str() {
                line.push_str(&format!("  · due {due}"));
            }
            if let Some(epic) = epic_title(epics, &task["epic_id"]) {
                line.push_str(&format!("  · {epic}"));
            }
            if !task["archived_at"].is_null() {
                line.push_str("  (archived)");
            }
            out.push(line);
        }
    }
    if out.is_empty() {
        return if all {
            "No tasks on the Board.".into()
        } else {
            "No open tasks on the Board (--all adds done and archived ones).".into()
        };
    }
    out.join("\n")
}

fn task_view(task: &Value, epics: &[Value]) -> String {
    let mut out = vec![
        text_of(&task["title"]).to_string(),
        format!("  status    {}", column(&task["status"])),
    ];
    if let Some(epic) = epic_title(epics, &task["epic_id"]) {
        out.push(format!("  epic      {epic}"));
    }
    if let Some(due) = task["due_date"].as_str() {
        out.push(format!("  due       {due}"));
    }
    if let Some(minutes) = task["estimate_minutes"].as_i64() {
        out.push(format!("  estimate  {minutes} min"));
    }
    if let Some(rule) = task["recurrence_rule"].as_str() {
        out.push(format!("  repeats   {rule}"));
    }
    let blockers: Vec<&str> = task["blocked_by"]
        .as_array()
        .map(|ids| ids.iter().map(short).collect())
        .unwrap_or_default();
    if !blockers.is_empty() {
        out.push(format!("  waits on  {}", blockers.join(", ")));
    }
    out.push(format!("  id        {}", text_of(&task["id"])));
    let description = text_of(&task["description"]).trim();
    if !description.is_empty() {
        out.push(String::new());
        out.push(description.to_string());
    }
    out.join("\n")
}

async fn todos(server: &mut Local, done: bool) -> Result<Vec<Value>> {
    Ok(list(
        server
            .call("list_planner_todos", json!({ "include_done": done }))
            .await?,
    ))
}

async fn todo(server: &mut Local, action: Option<TodoCmd>, all: bool, out: &Out) -> Result<()> {
    let line = |t: &Value| {
        format!(
            "[{}] {}  {}",
            if t["done"].as_bool().unwrap_or(false) {
                "x"
            } else {
                " "
            },
            short(&t["id"]),
            text_of(&t["text"])
        )
    };
    match action {
        None => {
            let todos = todos(server, all).await?;
            out.show(&Value::Array(todos), |todos| {
                let lines: Vec<String> = list(todos.clone())
                    .iter()
                    .map(|t| {
                        let mut row = line(t);
                        if !t["task"].is_null() {
                            row.push_str(&format!("  · Board: {}", column(&t["task"]["status"])));
                        }
                        if let Some(at) = t["remind_at"].as_str() {
                            row.push_str(&format!("  · reminder {}", local_time(at)));
                        }
                        row
                    })
                    .collect();
                if lines.is_empty() {
                    "Nothing to do.".into()
                } else {
                    lines.join("\n")
                }
            })
        }
        Some(TodoCmd::Add { text, task, remind }) => {
            let task_id = match task {
                Some(given) => {
                    let tasks = tasks(server, false).await?;
                    Some(pick(&tasks, &given, "task", "title")?["id"].clone())
                }
                None => None,
            };
            if task_id.is_none() && text.is_empty() {
                anyhow::bail!("give the to-do's text, or --task <id> to list a Board task");
            }
            let remind_at = remind.as_deref().map(instant).transpose()?;
            let added = server
                .call(
                    "add_planner_todo",
                    json!({
                        "title": (task_id.is_none()).then(|| text.join(" ")),
                        "task_id": task_id,
                        "remind_at": remind_at,
                    }),
                )
                .await?;
            out.show(&added, |t| {
                format!("added {}  {}", short(&t["id"]), text_of(&t["text"]))
            })
        }
        Some(TodoCmd::Done { id }) => tick(server, "complete_planner_todo", "done", &id, out).await,
        Some(TodoCmd::Reopen { id }) => {
            tick(server, "reopen_planner_todo", "reopened", &id, out).await
        }
        Some(TodoCmd::Remove { id }) => {
            tick(server, "remove_planner_todo", "removed", &id, out).await
        }
    }
}

async fn tick(server: &mut Local, tool: &str, verb: &str, id: &str, out: &Out) -> Result<()> {
    let todos = todos(server, true).await?;
    let todo = pick(&todos, id, "to-do", "text")?;
    let answer = server
        .call(
            tool,
            json!({ "id": todo["id"], "expected_revision": todo["revision"] }),
        )
        .await?;
    let label = format!("{verb} {}  {}", short(&todo["id"]), text_of(&todo["text"]));
    out.show(&answer, |_| label)
}

async fn calendar(
    server: &mut Local,
    action: Option<CalendarCmd>,
    from: Option<String>,
    to: Option<String>,
    out: &Out,
) -> Result<()> {
    match action {
        None => {
            let view = server
                .call("get_planner_calendar", json!({ "from": from, "to": to }))
                .await?;
            out.show(&view, calendar_view)
        }
        Some(CalendarCmd::Add {
            title,
            start,
            end,
            timezone,
            location,
            description,
        }) => {
            let span = Span::parse(&start, end.as_deref())?;
            let event = server
                .call(
                    "create_planner_event",
                    json!({
                        "title": title.join(" "),
                        "all_day": span.all_day,
                        "start_value": span.start,
                        "end_value": span.end,
                        "timezone": timezone
                            .unwrap_or_else(mosaic_core::calendar_subscriptions::local_timezone),
                        "location": location.unwrap_or_default(),
                        "description": description.unwrap_or_default(),
                    }),
                )
                .await?;
            out.show(&event, |e| {
                format!("added {}  {}", short(&e["id"]), text_of(&e["title"]))
            })
        }
        Some(CalendarCmd::Export { output }) => {
            let ics = server.call("export_ical", json!({})).await?;
            let text = text_of(&ics);
            match output {
                Some(path) => {
                    std::fs::write(&path, text)
                        .with_context(|| format!("writing {}", path.display()))?;
                    out.show(&json!({ "path": path }), |_| {
                        format!("wrote {}", path.display())
                    })
                }
                // With --json the tool's answer as it is (a JSON string); otherwise the file's
                // own bytes, so `> events.ics` is the export.
                None if out.json => out.show(&ics, |_| String::new()),
                None => {
                    print!("{text}");
                    Ok(())
                }
            }
        }
    }
}

/// An event's start and end as the tool takes them.
struct Span {
    all_day: bool,
    start: String,
    end: String,
}

impl Span {
    /// A date alone is an all-day event (its `--end` is the last day, inclusive); a date and time
    /// is a timed one, an hour long unless `--end` says otherwise.
    fn parse(start: &str, end: Option<&str>) -> Result<Self> {
        if is_date(start) {
            let last = end.unwrap_or(start);
            if !is_date(last) {
                anyhow::bail!("--start is a date (an all-day event), so --end must be a date too");
            }
            return Ok(Self {
                all_day: true,
                start: start.to_string(),
                // The tool's end is exclusive.
                end: mosaic_core::days::plus_days(last, 1)?,
            });
        }
        let from = moment(start)?;
        let to = match end {
            Some(end) => moment(end)?,
            None => from + chrono::Duration::hours(1),
        };
        Ok(Self {
            all_day: false,
            start: from.to_rfc3339(),
            end: to.to_rfc3339(),
        })
    }
}

fn is_date(text: &str) -> bool {
    chrono::NaiveDate::parse_from_str(text, "%Y-%m-%d").is_ok()
}

/// A time the person typed: RFC 3339, or `2026-12-20 09:00` / `2026-12-20T09:00` in this computer's
/// timezone.
fn moment(text: &str) -> Result<chrono::DateTime<chrono::FixedOffset>> {
    use chrono::TimeZone;
    if let Ok(exact) = chrono::DateTime::parse_from_rfc3339(text) {
        return Ok(exact);
    }
    for format in [
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(text, format) {
            // A time the clocks skip or repeat (a daylight-saving change): the earlier reading.
            return chrono::Local
                .from_local_datetime(&naive)
                .earliest()
                .map(|local| local.fixed_offset())
                .with_context(|| format!("{text} doesn't exist in this computer's timezone"));
        }
    }
    anyhow::bail!(
        "can't read the time {text:?}: use 2026-12-20 09:00, or RFC 3339 such as 2026-12-20T09:00:00+01:00"
    )
}

fn instant(text: &str) -> Result<String> {
    moment(text).map(|at| at.to_rfc3339())
}

/// A stored UTC instant in this computer's time, `2026-12-20 09:00`; anything else as it is.
fn local_time(stored: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(stored) {
        Ok(at) => at
            .with_timezone(&chrono::Local)
            .format("%Y-%m-%d %H:%M")
            .to_string(),
        Err(_) => stored.to_string(),
    }
}

/// As wide as a time span (`09:00–10:00`), so titles line up.
const ALL_DAY: &str = "all day    ";

/// One line of the agenda, filed under the local day it starts on.
struct Entry {
    day: String,
    /// All-day entries first, then timed ones by the clock, then due dates.
    order: (u8, String),
    text: String,
}

/// The day and time span a stored value pair shows as: all-day spans keep their dates.
fn when(all_day: bool, start: &str, end: &str) -> (String, String) {
    if all_day {
        return (start.to_string(), ALL_DAY.into());
    }
    let from = local_time(start);
    let to = local_time(end);
    let (day, clock) = from.split_once(' ').unwrap_or((from.as_str(), ""));
    let until = to.split_once(' ').map(|(_, clock)| clock).unwrap_or("");
    (day.to_string(), format!("{clock}–{until}"))
}

fn calendar_view(view: &Value) -> String {
    let mut entries = Vec::new();
    for event in list(view["events"].clone()) {
        let (day, time) = when(
            event["all_day"].as_bool().unwrap_or(false),
            text_of(&event["start_value"]),
            text_of(&event["end_value"]),
        );
        let place = text_of(&event["location"]);
        entries.push(Entry {
            day,
            text: format!(
                "{time}  {}{}",
                text_of(&event["title"]),
                if place.is_empty() {
                    String::new()
                } else {
                    format!("  ({place})")
                }
            ),
            order: (u8::from(time != ALL_DAY), time),
        });
    }
    for work in list(view["work_sessions"].clone()) {
        let session = &work["session"];
        let (day, time) = when(
            session["all_day"].as_bool().unwrap_or(false),
            text_of(&session["start_value"]),
            text_of(&session["end_value"]),
        );
        entries.push(Entry {
            day,
            text: format!("{time}  Work on: {}", text_of(&work["task_title"])),
            order: (u8::from(time != ALL_DAY), time),
        });
    }
    for due in list(view["due_markers"].clone()) {
        entries.push(Entry {
            day: text_of(&due["date"]).to_string(),
            order: (2, String::new()),
            text: format!("due          {}", text_of(&due["title"])),
        });
    }
    if entries.is_empty() {
        return format!(
            "Nothing from {} to {}.",
            text_of(&view["from"]),
            text_of(&view["to"])
        );
    }
    entries.sort_by(|a, b| (&a.day, &a.order).cmp(&(&b.day, &b.order)));
    let mut out: Vec<String> = Vec::new();
    let mut day = String::new();
    for entry in entries {
        if entry.day != day {
            day = entry.day.clone();
            let name = chrono::NaiveDate::parse_from_str(&day, "%Y-%m-%d")
                .map(|d| d.format("%a %Y-%m-%d").to_string())
                .unwrap_or_else(|_| day.clone());
            out.push(name);
        }
        out.push(format!("  {}", entry.text));
    }
    out.join("\n")
}

/// `mosaic open`: what the app has open, or a note to show in it.
async fn open(server: &mut Local, path: Option<String>, out: &Out) -> Result<()> {
    match path {
        None => {
            let view = server.call("get_open_notes", json!({})).await?;
            out.show(&view, |v| {
                if !v["app_running"].as_bool().unwrap_or(false) {
                    return "Mosaic isn't open on this vault.".into();
                }
                let active = v["active"].as_str();
                let open: Vec<&str> = v["open"]
                    .as_array()
                    .map(|list| list.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                if open.is_empty() {
                    return "No note is open in Mosaic.".into();
                }
                let own: Vec<&str> = v["in_own_window"]
                    .as_array()
                    .map(|list| list.iter().filter_map(Value::as_str).collect())
                    .unwrap_or_default();
                // The note in front is marked, and so is a note in a window of its own.
                open.iter()
                    .map(|path| {
                        format!(
                            "{} {path}{}",
                            if Some(*path) == active { "*" } else { " " },
                            if own.contains(path) {
                                "  (own window)"
                            } else {
                                ""
                            }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
        }
        Some(path) => {
            let asked = server.call("open_in_app", json!({ "path": path })).await?;
            out.show(&asked, |a| {
                format!("Showing {} in Mosaic.", text_of(&a["path"]))
            })
        }
    }
}

async fn index(server: &mut Local, action: Option<IndexCmd>, out: &Out) -> Result<()> {
    match action {
        None => {
            let health = server.call("get_index_health", json!({})).await?;
            out.show(&health, |h| {
                let mut lines = vec![format!(
                    "Search index: {}",
                    text_of(&h["status"]).replace('_', " ")
                )];
                lines.push(if h["app_watching"].as_bool().unwrap_or(false) {
                    "The Mosaic app is keeping it current.".into()
                } else {
                    "The app isn't running on this vault: commands bring the index up to date themselves.".into()
                });
                match h["unreadable"].as_u64() {
                    Some(0) | None => {}
                    Some(n) => lines.push(format!("{n} files or folders couldn't be read.")),
                }
                if !h["diagnostic"].is_null() {
                    lines.push(format!(
                        "Last problem: {} ({}). `mosaic index rebuild` starts over from the files.",
                        text_of(&h["diagnostic"]["problem"]).replace('_', " "),
                        text_of(&h["diagnostic"]["error_code"])
                    ));
                }
                lines.join("\n")
            })
        }
        Some(IndexCmd::Rebuild) => {
            let stats = server.call("rebuild_index", json!({})).await?;
            out.show(&stats, |s| {
                let mut line = format!("Indexed {} files.", s["indexed"].as_u64().unwrap_or(0));
                for (key, what) in [
                    ("unreadable", "couldn't be read"),
                    ("too_large", "were too large"),
                ] {
                    match s[key].as_u64() {
                        Some(0) | None => {}
                        Some(n) => line.push_str(&format!(" {n} {what}.")),
                    }
                }
                line
            })
        }
    }
}

async fn links(server: &mut Local, action: LinksCmd, out: &Out) -> Result<()> {
    match action {
        LinksCmd::Unfinished => {
            let moves = server.call("list_unfinished_renames", json!({})).await?;
            out.show(&moves, |moves| {
                let lines: Vec<String> = list(moves.clone())
                    .iter()
                    .map(|m| {
                        format!(
                            "{}  {} → {}",
                            m["id"],
                            text_of(&m["from"]),
                            text_of(&m["to"])
                        )
                    })
                    .collect();
                if lines.is_empty() {
                    "No unfinished moves: every link was rewritten.".into()
                } else {
                    format!(
                        "{}\nFinish one with `mosaic links fix <id>`.",
                        lines.join("\n")
                    )
                }
            })
        }
        LinksCmd::Fix { id } => {
            let fixed = server.call("fix_links", json!({ "id": id })).await?;
            out.show(&fixed, |r| {
                let count = |key: &str| r[key].as_array().map(Vec::len).unwrap_or(0);
                let mut line = format!("Rewrote links in {} files.", count("updated_links_in"));
                if count("failed_links_in") > 0 {
                    line.push_str(&format!(
                        " {} still couldn't be rewritten; run it again once they can be changed.",
                        count("failed_links_in")
                    ));
                }
                if count("proposed_links_in") > 0 {
                    line.push_str(&format!(
                        " {} wait for review in the Mosaic app.",
                        count("proposed_links_in")
                    ));
                }
                line
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, title: &str) -> Value {
        json!({ "id": id, "title": title })
    }

    #[test]
    fn an_id_is_found_by_its_start_and_an_unclear_start_names_the_candidates() {
        let items = vec![
            item("abc12345-1", "One"),
            item("abd99999-2", "Two"),
            item("ab", "Three"),
        ];
        assert_eq!(
            pick(&items, "abc", "task", "title").unwrap()["title"],
            "One"
        );
        assert_eq!(
            pick(&items, "ABD9", "task", "title").unwrap()["title"],
            "Two"
        );
        // A whole id wins over being the start of others.
        assert_eq!(
            pick(&items, "ab", "task", "title").unwrap()["title"],
            "Three"
        );

        let unclear = pick(&items, "a", "task", "title").unwrap_err();
        let failure = unclear.downcast_ref::<ToolFailure>().unwrap();
        assert_eq!(failure.code, "invalid");
        assert!(
            failure.message.contains("One") && failure.message.contains("Two"),
            "{failure}"
        );

        let none = pick(&items, "zzz", "task", "title").unwrap_err();
        assert_eq!(
            none.downcast_ref::<ToolFailure>().unwrap().code,
            "not_found"
        );
        let empty = pick(&items, "", "task", "title").unwrap_err();
        assert_eq!(
            empty.downcast_ref::<ToolFailure>().unwrap().code,
            "not_found"
        );
    }

    #[test]
    fn a_date_is_an_all_day_event_and_a_time_is_an_hour_unless_it_says_when_it_ends() {
        let day = Span::parse("2026-12-20", None).unwrap();
        assert!(day.all_day);
        assert_eq!(
            (day.start.as_str(), day.end.as_str()),
            ("2026-12-20", "2026-12-21")
        );
        let days = Span::parse("2026-12-20", Some("2026-12-22")).unwrap();
        assert_eq!(days.end, "2026-12-23", "the last day is included");
        assert!(Span::parse("2026-12-20", Some("2026-12-20 10:00")).is_err());

        let timed = Span::parse("2026-12-20T09:00:00+01:00", None).unwrap();
        assert!(!timed.all_day);
        assert_eq!(timed.start, "2026-12-20T09:00:00+01:00");
        assert_eq!(timed.end, "2026-12-20T10:00:00+01:00");
        let local = Span::parse("2026-12-20 09:00", Some("2026-12-20 09:30")).unwrap();
        let length = chrono::DateTime::parse_from_rfc3339(&local.end).unwrap()
            - chrono::DateTime::parse_from_rfc3339(&local.start).unwrap();
        assert_eq!(length.num_minutes(), 30);
        assert!(Span::parse("tomorrow", None).is_err());
    }

    #[test]
    fn the_board_lists_open_columns_and_done_only_when_asked() {
        let tasks = json!([
            { "id": "11111111-a", "title": "Write", "status": "in-progress", "position": 2, "epic_id": "e1", "due_date": "2026-12-24" },
            { "id": "22222222-b", "title": "Plan", "status": "new", "position": 1 },
            { "id": "33333333-c", "title": "Ship", "status": "done", "position": 1 },
        ]);
        let epics = vec![json!({ "id": "e1", "title": "Launch" })];
        let open = board_view(&tasks, &epics, &[], false);
        assert_eq!(
            open,
            "In progress\n  11111111  Write  · due 2026-12-24  · Launch\nNew\n  22222222  Plan"
        );
        assert!(board_view(&tasks, &epics, &[], true).ends_with("Done\n  33333333  Ship"));
        assert!(board_view(&json!([]), &epics, &[], false).starts_with("No open tasks"));
    }

    #[test]
    fn the_board_shows_column_limits_and_marks_a_column_over_its_limit() {
        let tasks = json!([
            { "id": "11111111-a", "title": "Write", "status": "in-progress", "position": 1 },
            { "id": "22222222-b", "title": "Plan", "status": "new", "position": 1 },
        ]);
        let columns = vec![
            json!({ "status": "new", "tasks": 1, "limit": 3 }),
            json!({ "status": "in-progress", "tasks": 2, "limit": 1 }),
            json!({ "status": "in-qa", "tasks": 0, "limit": 2 }),
            json!({ "status": "blocked", "tasks": 0, "limit": null }),
        ];
        assert_eq!(
            board_view(&tasks, &[], &columns, false),
            "In progress  2/1  over limit\n  11111111  Write\nIn QA  0/2\nNew  1/3\n  22222222  Plan"
        );
    }

    #[test]
    fn the_agenda_groups_by_day_with_all_day_entries_first_and_due_dates_last() {
        let view = json!({
            "from": "2026-12-20", "to": "2026-12-26",
            "events": [
                { "title": "Holiday", "all_day": true, "start_value": "2026-12-21", "end_value": "2026-12-22", "location": "" },
                { "title": "Trip", "all_day": true, "start_value": "2026-12-20", "end_value": "2026-12-21", "location": "Bern" },
            ],
            "work_sessions": [],
            "due_markers": [{ "title": "Report", "date": "2026-12-20" }],
        });
        assert_eq!(
            calendar_view(&view),
            "Sun 2026-12-20\n  all day      Trip  (Bern)\n  due          Report\nMon 2026-12-21\n  all day      Holiday"
        );
        let empty = json!({ "from": "2026-12-20", "to": "2026-12-26", "events": [], "work_sessions": [], "due_markers": [] });
        assert_eq!(
            calendar_view(&empty),
            "Nothing from 2026-12-20 to 2026-12-26."
        );
    }
}
