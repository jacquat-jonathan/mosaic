//! Drives `mosaic mcp` like an MCP client (Claude Code / Claude Desktop) would: JSON-RPC over stdio.

#[path = "support/activity.rs"]
mod activity;

use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

struct Client {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    /// Methods of the notifications the server sent, in order.
    notifications: Vec<String>,
}

impl Client {
    fn start(vault: &std::path::Path) -> Self {
        Self::start_with(
            Some(vault),
            &vault.join(".test-settings"),
            &vault.join(".test-cache"),
        )
    }

    /// `vault: None` starts the server without `--vault`, so it follows the app's vault in `settings`.
    fn start_with(
        vault: Option<&std::path::Path>,
        settings: &std::path::Path,
        cache: &std::path::Path,
    ) -> Self {
        Self::start_restricted(vault, settings, cache, &[])
    }

    /// `start_with`, restricted like a scheduled agent: one `--may-change` per entry.
    fn start_restricted(
        vault: Option<&std::path::Path>,
        settings: &std::path::Path,
        cache: &std::path::Path,
        may_change: &[&str],
    ) -> Self {
        Self::start_env(vault, settings, cache, may_change, &[])
    }

    /// `start_restricted` with extra environment variables, as the app sets for a workflow run.
    fn start_env(
        vault: Option<&std::path::Path>,
        settings: &std::path::Path,
        cache: &std::path::Path,
        may_change: &[&str],
        env: &[(&str, &str)],
    ) -> Self {
        Self::start_args(vault, settings, cache, may_change, env, &[])
    }

    /// A server limited to some groups of tools: `mosaic mcp --tools <sets>`.
    fn start_tools(vault: &std::path::Path, sets: &str) -> Self {
        Self::start_args(
            Some(vault),
            &vault.join(".test-settings"),
            &vault.join(".test-cache"),
            &[],
            &[],
            &["--tools", sets],
        )
    }

    /// `start_env` with arguments for the `mcp` command itself.
    fn start_args(
        vault: Option<&std::path::Path>,
        settings: &std::path::Path,
        cache: &std::path::Path,
        may_change: &[&str],
        env: &[(&str, &str)],
        mcp_args: &[&str],
    ) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_mosaic"));
        cmd.env_remove("MOSAIC_TESSERA_RUN");
        for (key, value) in env {
            cmd.env(key, value);
        }
        if let Some(v) = vault {
            cmd.args(["--vault", v.to_str().unwrap()]);
        }
        for entry in may_change {
            cmd.args(["--may-change", entry]);
        }
        let mut child = cmd
            .arg("mcp")
            .args(mcp_args)
            .env_remove("MOSAIC_VAULT")
            // Keep the test's index out of ~/Library/Caches.
            .env("MOSAIC_CACHE_DIR", cache)
            // …and its bookmarks out of the real settings.json.
            .env("MOSAIC_SETTINGS_DIR", settings)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start mosaic mcp");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut c = Client {
            child,
            stdin,
            stdout,
            next_id: 1,
            notifications: vec![],
        };
        let init = c.request(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "0" }
            }),
        );
        assert_eq!(init["result"]["serverInfo"]["name"], "mosaic");
        assert!(
            init["result"]["instructions"]
                .as_str()
                .unwrap()
                .contains("vault_guide")
        );
        c.notify("notifications/initialized", json!({}));
        c
    }

    fn send(&mut self, msg: Value) {
        writeln!(self.stdin, "{msg}").unwrap();
        self.stdin.flush().unwrap();
    }

    fn notify(&mut self, method: &str, params: Value) {
        self.send(json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        loop {
            let mut line = String::new();
            assert!(
                self.stdout.read_line(&mut line).unwrap() > 0,
                "server closed stdout"
            );
            // Clients drop the connection on anything but JSON-RPC on stdout.
            let msg: Value = serde_json::from_str(&line).expect("json line");
            assert_eq!(msg["jsonrpc"], "2.0", "not JSON-RPC on stdout: {line}");
            if msg["id"] == json!(id) {
                return msg;
            }
            if let Some(method) = msg["method"].as_str() {
                self.notifications.push(method.to_string());
            }
        }
    }

    /// Calls a tool; returns (is_error, parsed text payload).
    fn call(&mut self, tool: &str, args: Value) -> (bool, Value) {
        let res = self.request("tools/call", json!({ "name": tool, "arguments": args }));
        let result = &res["result"];
        let text = result["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let payload = serde_json::from_str(&text).unwrap_or(Value::String(text));
        (result["isError"].as_bool().unwrap_or(false), payload)
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let src = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/vault");
    let status = Command::new("cp")
        .arg("-R")
        .arg(format!("{}/.", src.display()))
        .arg(dir.path())
        .status()
        .unwrap();
    assert!(status.success());
    dir
}

/// The most bytes the tool list may put in a model's context: every tool's name, description and
/// input schema as compact JSON. A client loads all of it into each session before the first
/// question, so this is a ratchet. Measured at 97,773 for 119 tools; the rest is headroom for
/// small wording changes. (Raised from 91,600 for `read_files`, `read_file`'s `heading` and `lines`,
/// `search`'s `offset` and `vault_guide`'s `topic`: each saves a session far more than its schema
/// costs, and `--tools` now lets a client list a third of this. Raised from 93,100 for
/// `get_open_notes` and `open_in_app`, 1,067 bytes together: they let an agent act on "this note"
/// and show its work, which no other tool does. Raised from 94,200 by 720 for
/// `set_planner_column_limit`, the Board columns in `get_planner_summary` and the occurrence tools'
/// `scope` ("this and following events"): the Board's WIP limits, which an agent can't read or set
/// otherwise. Raised by 1,600 for `rename_tag`, `undo_operation` and the `operation` of
/// `list_ai_activity`, 1,617 bytes together: without them renaming a tag is a patch per note, and
/// undoing it a call per note. Raised by 1,450 for `replace_in_files`, 1,452 bytes: without it a
/// replace across the vault is a read and a patch per file, with no preview and no single undo.)
/// To go over it, trim descriptions elsewhere or raise it on purpose in the
/// same change, and say why. Annotations and titles are not counted: clients read them, models don't.
const TOOL_LIST_BUDGET_BYTES: usize = 97_970;

#[test]
fn the_tool_list_stays_within_its_context_budget() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let list = c.request("tools/list", json!({}));
    let result = &list["result"];
    // One page holds every tool, so the sum below is the whole list.
    assert!(
        result.get("nextCursor").is_none_or(Value::is_null),
        "tools/list is paged: measure every page"
    );
    let mut sizes: Vec<(usize, &str)> = result["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| {
            let seen = json!({
                "name": tool["name"],
                "description": tool["description"],
                "inputSchema": tool["inputSchema"],
            });
            (seen.to_string().len(), tool["name"].as_str().unwrap())
        })
        .collect();
    let total: usize = sizes.iter().map(|(bytes, _)| bytes).sum();
    sizes.sort_unstable_by(|a, b| b.cmp(a));
    let largest: Vec<String> = sizes
        .iter()
        .take(5)
        .map(|(bytes, name)| format!("{name} {bytes}"))
        .collect();
    println!("MCP tool list: {} tools, {total} bytes", sizes.len());
    assert!(
        total <= TOOL_LIST_BUDGET_BYTES,
        "the MCP tool list is {total} bytes for {} tools, over its budget of \
         {TOOL_LIST_BUDGET_BYTES}. Trim tool descriptions, or raise TOOL_LIST_BUDGET_BYTES on \
         purpose in this change. Largest: {}",
        sizes.len(),
        largest.join(", ")
    );
    // A budget far above the list would no longer guard anything.
    assert!(
        total * 100 >= TOOL_LIST_BUDGET_BYTES * 90,
        "the MCP tool list shrank to {total} bytes: lower TOOL_LIST_BUDGET_BYTES \
         ({TOOL_LIST_BUDGET_BYTES}) to just above it"
    );
}

/// The guide is read in parts: the start costs a fraction of the whole, and names the topics.
#[test]
fn the_guide_starts_small_and_gives_the_rest_by_topic() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (_, all) = c.call("vault_guide", json!({ "topic": "all" }));
    let all = all.as_str().unwrap().to_string();
    assert!(all.contains("## Ground rules") && all.contains("## Calendar subscriptions"));

    let (err, start) = c.call("vault_guide", json!({}));
    let start = start.as_str().unwrap().to_string();
    assert!(!err);
    assert!(start.contains("## Ground rules") && start.contains("## File types"));
    assert!(!start.contains("## Canvases"), "the start holds a topic");
    assert!(
        start.len() * 4 < all.len(),
        "{} of {}",
        start.len(),
        all.len()
    );
    for topic in ["notes", "canvas", "workflows", "planner"] {
        assert!(
            start.contains(&format!("- `{topic}`: ")),
            "{topic} is not offered"
        );
        let (err, text) = c.call("vault_guide", json!({ "topic": topic }));
        let text = text.as_str().unwrap();
        assert!(!err, "{topic}: {text}");
        assert!(
            text.len() < all.len() / 2,
            "{topic} is {} bytes",
            text.len()
        );
        assert!(
            !text.contains("## Ground rules"),
            "{topic} repeats the start"
        );
    }
    let (_, canvas) = c.call("vault_guide", json!({ "topic": "canvas" }));
    assert!(
        canvas
            .as_str()
            .unwrap()
            .contains("## Canvases (JSON Canvas 1.0)")
    );

    let (err, refusal) = c.call("vault_guide", json!({ "topic": "recipes" }));
    assert!(err);
    assert_eq!(refusal["code"], "invalid");
    let message = refusal["message"].as_str().unwrap();
    assert!(
        message.contains("rules, notes, canvas, workflows, planner, all"),
        "{message}"
    );
    // The skill's reference files are named after topics, `rules.md` included.
    let (err, rules) = c.call("vault_guide", json!({ "topic": "rules" }));
    assert!(!err);
    let rules = rules.as_str().unwrap();
    assert!(rules.contains("## Ground rules") && !rules.contains("## More, when you need it"));
}

/// One section or a few lines of a long note, with the whole file's hash so an edit still works.
#[test]
fn a_note_can_be_read_in_part() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let text = "# Plan\nintro\n## Goals\nship it\n### Detail\nsoon\n## Risks\nnone\n";
    let (err, _) = c.call("create_file", json!({ "path": "Long.md", "content": text }));
    assert!(!err);
    let (_, whole) = c.call("read_file", json!({ "path": "Long.md" }));
    assert_eq!(whole["content"], text);
    assert!(whole.get("part").is_none(), "a whole read names no part");

    let (err, goals) = c.call(
        "read_file",
        json!({ "path": "Long.md", "heading": "goals" }),
    );
    assert!(!err, "{goals}");
    assert_eq!(goals["content"], "## Goals\nship it\n### Detail\nsoon\n");
    assert_eq!(goals["part"], json!({ "lines": [3, 6], "total_lines": 8 }));
    assert_eq!(goals["hash"], whole["hash"]);
    assert_eq!(goals["size"], whole["size"]);

    let (_, lines) = c.call("read_file", json!({ "path": "Long.md", "lines": "7-" }));
    assert_eq!(lines["content"], "## Risks\nnone\n");
    assert_eq!(lines["part"]["lines"], json!([7, 8]));

    // The hash from a partial read is the file's, so it guards an edit like any other.
    let (err, _) = c.call(
        "patch_file",
        json!({ "path": "Long.md", "find": "none", "replace": "few", "expected_hash": lines["hash"] }),
    );
    assert!(!err);

    let (err, missing) = c.call(
        "read_file",
        json!({ "path": "Long.md", "heading": "Budget" }),
    );
    assert!(err);
    assert_eq!(missing["code"], "not_found");
    let message = missing["message"].as_str().unwrap();
    assert!(
        message.contains("Plan · Goals · Detail · Risks"),
        "{message}"
    );

    for (args, code) in [
        (
            json!({ "path": "Long.md", "heading": "Goals", "lines": "1-2" }),
            "invalid",
        ),
        (json!({ "path": "Long.md", "lines": "40-50" }), "invalid"),
        (json!({ "path": "Long.md", "lines": "two" }), "invalid"),
        (
            json!({ "path": "Attachments/diagram.png", "lines": "1-2" }),
            "not_text",
        ),
    ] {
        let (err, refusal) = c.call("read_file", args.clone());
        assert!(err, "{args}");
        assert_eq!(refusal["code"], code, "{args}: {refusal}");
    }
}

#[test]
fn several_files_are_read_in_one_call_and_one_failure_does_not_lose_the_rest() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, files) = c.call(
        "read_files",
        json!({ "paths": ["Home.md", "Nowhere.md", "Ideas.md", "../outside.md"] }),
    );
    assert!(!err, "{files}");
    let files = files.as_array().unwrap();
    assert_eq!(files.len(), 4);
    let (_, home) = c.call("read_file", json!({ "path": "Home.md" }));
    assert_eq!(files[0], home);
    assert_eq!(files[1]["path"], "Nowhere.md");
    assert_eq!(files[1]["error"]["code"], "not_found");
    assert_eq!(files[2]["path"], "Ideas.md");
    assert!(files[2]["content"].is_string());
    assert_eq!(files[3]["error"]["code"], "invalid_path");

    let (err, refusal) = c.call("read_files", json!({ "paths": [] }));
    assert!(err);
    assert_eq!(refusal["code"], "invalid");
    let many: Vec<String> = (0..21).map(|i| format!("N{i}.md")).collect();
    let (err, refusal) = c.call("read_files", json!({ "paths": many }));
    assert!(err);
    assert!(
        refusal["message"].as_str().unwrap().contains("1 to 20"),
        "{refusal}"
    );
}

#[test]
fn search_results_can_be_paged() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    for i in 0..5 {
        let (err, _) = c.call(
            "create_file",
            json!({ "path": format!("Paged/N{i}.md"), "content": format!("pagedword number {i}\n") }),
        );
        assert!(!err);
    }
    let paths = |hits: &Value| -> Vec<String> {
        hits.as_array()
            .unwrap()
            .iter()
            .map(|h| h["path"].as_str().unwrap().to_string())
            .collect()
    };
    let (_, all) = c.call("search", json!({ "query": "pagedword" }));
    let all = paths(&all);
    assert_eq!(all.len(), 5);
    let (_, first) = c.call("search", json!({ "query": "pagedword", "limit": 2 }));
    let (_, second) = c.call(
        "search",
        json!({ "query": "pagedword", "limit": 2, "offset": 2 }),
    );
    let (_, last) = c.call(
        "search",
        json!({ "query": "pagedword", "limit": 2, "offset": 4 }),
    );
    let (_, past) = c.call(
        "search",
        json!({ "query": "pagedword", "limit": 2, "offset": 9 }),
    );
    assert_eq!([paths(&first), paths(&second), paths(&last)].concat(), all);
    assert!(paths(&past).is_empty());
    // A limit of 0 used to return nothing; it now means one.
    let (_, one) = c.call("search", json!({ "query": "pagedword", "limit": 0 }));
    assert_eq!(paths(&one).len(), 1);
    let (err, refusal) = c.call("search", json!({ "query": "pagedword", "offset": 10_001 }));
    assert!(err);
    assert_eq!(refusal["code"], "invalid");
}

fn listed_tools(c: &mut Client) -> Vec<(String, usize)> {
    let list = c.request("tools/list", json!({}));
    list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| {
            let seen = json!({
                "name": tool["name"],
                "description": tool["description"],
                "inputSchema": tool["inputSchema"],
            });
            (
                tool["name"].as_str().unwrap().to_string(),
                seen.to_string().len(),
            )
        })
        .collect()
}

/// A backup passphrase is the person's secret: it is typed in the app or the terminal and passes
/// through no AI tool. No tool makes, opens or restores a backup bundle, and none has an argument
/// a passphrase or password could travel in.
#[test]
fn no_tool_makes_or_opens_a_backup_or_takes_a_passphrase() {
    fn secret_arguments(schema: &Value, found: &mut Vec<String>) {
        match schema {
            Value::Object(map) => {
                if let Some(Value::Object(properties)) = map.get("properties") {
                    let secret = |name: &&String| {
                        let name = name.to_lowercase();
                        ["passphrase", "password", "secret"]
                            .iter()
                            .any(|word| name.contains(word))
                    };
                    found.extend(properties.keys().filter(secret).cloned());
                }
                map.values()
                    .for_each(|value| secret_arguments(value, found));
            }
            Value::Array(items) => items.iter().for_each(|item| secret_arguments(item, found)),
            _ => {}
        }
    }
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let list = c.request("tools/list", json!({}));
    let tools = list["result"]["tools"].as_array().unwrap();
    assert!(tools.len() > 50, "the full tool list");
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        assert!(
            !name.contains("backup") && !name.contains("encrypt") && !name.contains("decrypt"),
            "{name}: backups are made and restored by the person, in the app or a terminal"
        );
        let mut found = Vec::new();
        secret_arguments(&tool["inputSchema"], &mut found);
        assert!(found.is_empty(), "{name} takes {found:?}");
    }
    // Asking for one anyway is refused, and writes nothing.
    let out = dir.path().join("out.mosaic-backup.age");
    for tool in ["backup_create", "create_backup", "backup_restore"] {
        let res = c.request(
            "tools/call",
            json!({ "name": tool, "arguments": {
                "destination": out, "passphrase": "correct horse battery staple"
            }}),
        );
        assert!(
            res["error"].is_object() || res["result"]["isError"] == true,
            "{tool}: {res}"
        );
    }
    assert!(!out.exists());
}

/// `--tools` leaves out whole groups: they are neither listed nor callable, and the server says so.
#[test]
fn a_server_limited_to_some_tool_sets_offers_only_those() {
    let dir = fixture();
    let everything: Vec<String> = listed_tools(&mut Client::start(dir.path()))
        .into_iter()
        .map(|t| t.0)
        .collect();

    let mut sizes = vec![];
    let mut seen: Vec<String> = vec![];
    // Each group's size, the guide included. A tool lands in a group by its name (`toolset_of`):
    // when a new tool changes a number here, check it went where it belongs, then update the
    // number and the sizes in the README.
    for (set, count) in [
        ("notes", 57),
        ("planner", 35),
        ("calendar", 23),
        ("workflows", 8),
    ] {
        let mut c = Client::start_tools(dir.path(), set);
        let tools = listed_tools(&mut c);
        assert_eq!(tools.len(), count, "the `{set}` tool set changed size");
        assert!(
            tools.iter().any(|t| t.0 == "vault_guide"),
            "{set} lost the guide"
        );
        let bytes: usize = tools.iter().map(|t| t.1).sum();
        sizes.push(format!("{set} {} tools, {bytes} bytes", tools.len()));
        seen.extend(
            tools
                .into_iter()
                .map(|t| t.0)
                .filter(|name| name != "vault_guide" || set == "notes"),
        );
    }
    println!("MCP tool sets: {}", sizes.join("; "));
    // Every tool is in exactly one set: together the sets are the whole list, with no repeats.
    seen.sort();
    let mut whole = everything.clone();
    whole.sort();
    assert_eq!(seen, whole);

    let mut c = Client::start_tools(dir.path(), "notes,workflows");
    let names: Vec<String> = listed_tools(&mut c).into_iter().map(|t| t.0).collect();
    for expected in [
        "read_file",
        "search",
        "get_backlinks",
        "file_history",
        "list_agents",
    ] {
        assert!(
            names.iter().any(|n| n == expected),
            "{expected} is missing: {names:?}"
        );
    }
    for absent in [
        "list_planner_tasks",
        "create_planner_event",
        "list_calendar_subscriptions",
        "import_ical",
    ] {
        assert!(names.iter().all(|n| n != absent), "{absent} is offered");
    }
    let (err, _) = c.call("read_file", json!({ "path": "Home.md" }));
    assert!(!err);
    let refused = c.request(
        "tools/call",
        json!({ "name": "list_planner_tasks", "arguments": {} }),
    );
    assert!(
        refused.get("error").is_some() || refused["result"]["isError"] == true,
        "a tool outside the sets ran: {refused}"
    );
}

#[test]
fn a_limited_server_tells_the_agent_what_is_turned_off() {
    let dir = fixture();
    let vault = dir.path();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_mosaic"));
    let mut child = cmd
        .args([
            "--vault",
            vault.to_str().unwrap(),
            "mcp",
            "--tools",
            "planner,notes",
        ])
        .env("MOSAIC_CACHE_DIR", vault.join(".test-cache"))
        .env("MOSAIC_SETTINGS_DIR", vault.join(".test-settings"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut c = Client {
        stdin: child.stdin.take().unwrap(),
        stdout: BufReader::new(child.stdout.take().unwrap()),
        child,
        next_id: 1,
        notifications: vec![],
    };
    let init = c.request(
        "initialize",
        json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "test", "version": "0" } }),
    );
    let instructions = init["result"]["instructions"].as_str().unwrap();
    assert!(
        instructions.contains("only some of Mosaic's tools (notes, planner)"),
        "{instructions}"
    );
    assert!(
        instructions.contains("the others are calendar, workflows"),
        "{instructions}"
    );
}

#[test]
fn an_unknown_tool_set_stops_the_server_with_the_valid_names() {
    let dir = fixture();
    let out = Command::new(env!("CARGO_BIN_EXE_mosaic"))
        .args([
            "--vault",
            dir.path().to_str().unwrap(),
            "mcp",
            "--tools",
            "notes,plannr",
        ])
        .env("MOSAIC_CACHE_DIR", dir.path().join(".test-cache"))
        .env("MOSAIC_SETTINGS_DIR", dir.path().join(".test-settings"))
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(!out.status.success());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("no tool set `plannr`"), "{stderr}");
    assert!(
        stderr.contains("notes, planner, calendar, workflows"),
        "{stderr}"
    );
}

/// Clients show `annotations.title` and decide from the hints what to ask the person about, so no
/// tool may fall back to the protocol's defaults (not read-only, destructive, open-world) by
/// omission, and "read-only" must mean what the in-app chat means by it.
#[test]
fn every_tool_says_what_it_is_and_whether_it_changes_anything() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let list = c.request("tools/list", json!({}));
    let tools = list["result"]["tools"].as_array().unwrap();
    let mut titles = std::collections::BTreeSet::new();
    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        let hints = &tool["annotations"];
        let title = hints["title"].as_str().unwrap_or_default();
        assert!(!title.is_empty(), "{name} has no title");
        assert!(
            titles.insert(title),
            "{name}: another tool is titled {title:?}"
        );
        let hint = |key: &str| {
            hints[key]
                .as_bool()
                .unwrap_or_else(|| panic!("{name} does not set {key}"))
        };
        let read_only = hint("readOnlyHint");
        let destructive = hint("destructiveHint");
        hint("idempotentHint");
        hint("openWorldHint");
        assert_eq!(
            read_only,
            !mosaic_core::chat::tool_mutates(&format!("mcp__mosaic__{name}")),
            "{name}: readOnlyHint and the chat's list of tools that only read disagree \
             (READ_ONLY_TOOLS in crates/mosaic-core/src/chat.rs)"
        );
        assert!(
            !(read_only && destructive),
            "{name} only reads, so it destroys nothing"
        );
        if ["delete_", "trash_", "remove_"]
            .iter()
            .any(|p| name.starts_with(p))
        {
            assert!(
                destructive,
                "{name} removes something: destructiveHint must be true"
            );
        }
    }
}

#[test]
fn templates_are_shared_with_agents_and_keep_review_and_hidden_access() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Templates")).unwrap();
    std::fs::write(
        root.join("Templates/Analysis.md"),
        "# {{title}}\n\n## Evidence\n\n## Recommendation\n",
    )
    .unwrap();
    std::fs::write(root.join("Templates/Secret.md"), "secret").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let config = json!({"templates":{root.to_str().unwrap():{"version":1,"folder":"Templates","rules":[{"folder":"Reports","template":"Templates/Analysis.md"}]}},"agent_rules":{root.to_str().unwrap():[{"path":"Reports","access":"review"},{"path":"Templates/Secret.md","access":"hidden"}]}});
    std::fs::write(settings.join("settings.json"), config.to_string()).unwrap();
    let mut c = Client::start(&root);
    let (err, list) = c.call("list_templates", json!({"path":"Reports/Investigation.md"}));
    assert!(!err, "{list}");
    assert_eq!(list["templates"].as_array().unwrap().len(), 1);
    assert_eq!(list["default"]["template"], "Templates/Analysis.md");
    let (err, p) = c.call(
        "render_template",
        json!({"path":"Reports/Investigation.md","timestamp":"2026-10-08T10:00:00+02:00"}),
    );
    assert!(!err, "{p}");
    assert!(
        p["content"]
            .as_str()
            .unwrap()
            .starts_with("# Investigation\n")
    );
    let (err,n)=c.call("create_note",json!({"path":"Reports/Investigation.md","timestamp":p["context"]["timestamp"],"expected_template_hash":p["template_hash"]}));
    assert!(!err, "{n}");
    assert!(n["review"].as_i64().is_some());
    assert!(!root.join("Reports/Investigation.md").exists());
    let (err, note) = c.call("read_file", json!({"path":"Reports/Investigation.md"}));
    assert!(!err);
    assert_eq!(note["content"], p["content"]);
    let (err, _) = c.call(
        "render_template",
        json!({"path":"Reports/Other.md","template":"Templates/Secret.md"}),
    );
    assert!(err);
    std::fs::write(root.join("Templates/Analysis.md"), "changed source").unwrap();
    let (err, stale) = c.call(
        "create_note",
        json!({"path":"Reports/Stale.md","expected_template_hash":p["template_hash"]}),
    );
    assert!(err);
    assert_eq!(stale["code"], "conflict");
    let (err,report)=c.call("create_file",json!({"path":"Reports/Complete.md","content":"# Investigation\n\n## Evidence\nObserved behavior.\n\n## Recommendation\nProceed.\n"}));
    assert!(!err, "{report}");
    let (err, saved) = c.call("read_file", json!({"path":"Reports/Complete.md"}));
    assert!(!err);
    assert!(
        saved["content"]
            .as_str()
            .unwrap()
            .contains("Observed behavior.")
    );
}

#[test]
fn every_tool_works_end_to_end() {
    let dir = fixture();
    let mut c = Client::start(dir.path());

    let tools = c.request("tools/list", json!({}));
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for expected in [
        "vault_guide",
        "get_vault_preferences",
        "set_vault_preferences",
        "get_template_config",
        "set_template_config",
        "list_template_starters",
        "get_agent_rules",
        "list_files",
        "read_file",
        "outline",
        "search",
        "create_file",
        "edit_file",
        "patch_file",
        "append_to_file",
        "rename",
        "copy_file",
        "delete_file",
        "create_folder",
        "get_backlinks",
        "list_tags",
        "list_bookmarks",
        "add_bookmark",
        "remove_bookmark",
        "list_planner_epics",
        "list_planner_tasks",
        "get_planner_task",
        "planner_task_history",
        "create_planner_task",
        "update_planner_task",
        "move_planner_task",
        "complete_planner_task",
        "add_planner_task_dependency",
        "remove_planner_task_dependency",
        "reopen_planner_task",
        "archive_planner_task",
        "restore_planner_task",
        "trash_planner_task",
        "set_planner_task_reminder",
        "clear_planner_task_reminder",
        "list_planner_todos",
        "add_planner_todo",
        "update_planner_todo",
        "complete_planner_todo",
        "reopen_planner_todo",
        "remove_planner_todo",
        "move_planner_todo",
        "set_planner_todo_reminder",
        "clear_planner_todo_reminder",
    ] {
        assert!(
            names.contains(&expected),
            "missing tool {expected}: {names:?}"
        );
    }

    let (_, guide) = c.call("vault_guide", json!({}));
    assert!(guide.as_str().unwrap().contains("## Ground rules"));
    let (_, preferences) = c.call("get_vault_preferences", json!({}));
    assert_eq!(preferences["agents_folder"], "Agents");

    let (_, files) = c.call("list_files", json!({ "recursive": true }));
    assert!(
        files
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["path"] == "Home.md")
    );
    assert!(
        files
            .as_array()
            .unwrap()
            .iter()
            .all(|f| !f["path"].as_str().unwrap().starts_with(".obsidian"))
    );

    let (_, hits) = c.call("search", json!({ "query": "graph view" }));
    assert_eq!(hits[0]["path"], "Ideas.md");

    let (err, _) = c.call(
        "create_file",
        json!({ "path": "AI/Summary.md", "content": "# Summary\n\nBased on [[Ideas]]. #ai\n" }),
    );
    assert!(!err);
    let (_, file) = c.call("read_file", json!({ "path": "AI/Summary.md" }));
    let hash = file["hash"].as_str().unwrap().to_string();

    let (err, _) = c.call("patch_file", json!({ "path": "AI/Summary.md", "find": "Based on", "replace": "Built from", "expected_hash": hash }));
    assert!(!err);
    // The old hash is now stale: a second edit with it must be refused, not overwrite.
    let (err, payload) = c.call(
        "edit_file",
        json!({ "path": "AI/Summary.md", "content": "clobber", "expected_hash": hash }),
    );
    assert!(err);
    assert_eq!(payload["code"], "conflict");

    let (_, _) = c.call(
        "append_to_file",
        json!({ "path": "AI/Summary.md", "content": "- appended line" }),
    );
    let (_, file) = c.call("read_file", json!({ "path": "AI/Summary.md" }));
    assert_eq!(
        file["content"],
        "# Summary\n\nBuilt from [[Ideas]]. #ai\n- appended line"
    );

    let (_, backlinks) = c.call("get_backlinks", json!({ "path": "Ideas.md" }));
    assert!(
        backlinks
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["source"] == "AI/Summary.md")
    );

    let (_, outline) = c.call("outline", json!({ "path": "Home.md" }));
    assert_eq!(outline["title"], "Home");

    let (_, tags) = c.call("list_tags", json!({}));
    assert!(tags.as_array().unwrap().iter().any(|t| t["tag"] == "ai"));

    let canvas = json!({ "nodes": [{ "id": "a", "type": "file", "file": "AI/Summary.md", "x": 0, "y": 0, "width": 300, "height": 200 }], "edges": [] });
    let (err, _) = c.call(
        "create_file",
        json!({ "path": "AI/Board.canvas", "content": canvas.to_string() }),
    );
    assert!(!err);

    // Malformed structured files are refused with a reason, and nothing is written.
    let broken = json!({ "nodes": [{ "id": "b", "type": "text", "x": 0, "y": 0, "width": 1, "height": 1 }] });
    let (err, payload) = c.call(
        "create_file",
        json!({ "path": "AI/Broken.canvas", "content": broken.to_string() }),
    );
    assert!(err);
    assert_eq!(payload["code"], "invalid");
    assert!(
        payload["message"]
            .as_str()
            .unwrap()
            .contains("has no string \"text\""),
        "{payload}"
    );
    assert!(!dir.path().join("AI/Broken.canvas").exists());
    let (err, payload) = c.call(
        "patch_file",
        json!({ "path": "AI/Board.canvas", "find": "\"edges\":[]", "replace": "\"edges\":[" }),
    );
    assert!(err, "a patch that breaks the JSON is refused");
    assert!(
        payload["message"]
            .as_str()
            .unwrap()
            .contains("invalid JSON"),
        "{payload}"
    );

    let (err, marks) = c.call("add_bookmark", json!({ "path": "AI/Summary.md" }));
    assert!(!err);
    assert_eq!(marks, json!([{ "path": "AI/Summary.md", "exists": true }]));
    let (err, payload) = c.call("add_bookmark", json!({ "path": "Nope.md" }));
    assert!(err);
    assert_eq!(payload["code"], "not_found");

    let (_, renamed) = c.call(
        "rename",
        json!({ "from": "AI/Summary.md", "to": "AI/Overview.md" }),
    );
    assert_eq!(renamed["path"], "AI/Overview.md");
    let (_, marks) = c.call("list_bookmarks", json!({}));
    assert_eq!(
        marks,
        json!([{ "path": "AI/Overview.md", "exists": true }]),
        "bookmarks follow a rename"
    );
    let (err, marks) = c.call("remove_bookmark", json!({ "path": "AI/Overview.md" }));
    assert!(!err);
    assert_eq!(marks, json!([]));
    let (err, payload) = c.call("remove_bookmark", json!({ "path": "AI/Overview.md" }));
    assert!(err);
    assert_eq!(payload["code"], "invalid");
    let (_, board) = c.call("read_file", json!({ "path": "AI/Board.canvas" }));
    assert!(
        board["content"]
            .as_str()
            .unwrap()
            .contains("AI/Overview.md")
    );

    let (err, copied) = c.call(
        "copy_file",
        json!({ "from": "AI/Board.canvas", "to": "AI/Board copy.canvas" }),
    );
    assert!(!err);
    assert_eq!(copied["path"], "AI/Board copy.canvas");
    let (err, payload) = c.call(
        "copy_file",
        json!({ "from": "AI/Board.canvas", "to": "AI/Board copy.canvas" }),
    );
    assert!(err);
    assert_eq!(payload["code"], "already_exists");

    let (err, payload) = c.call("read_file", json!({ "path": "../outside.md" }));
    assert!(err);
    assert_eq!(payload["code"], "invalid_path");

    let (err, _) = c.call("create_folder", json!({ "path": "AI/Later" }));
    assert!(!err);
    assert!(dir.path().join("AI/Later").is_dir());
}

#[test]
fn agents_set_and_clear_a_planner_task_reminder() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, created) = c.call("create_planner_task", json!({ "title": "Call the bank" }));
    assert!(!err, "{created}");
    assert_eq!(created["remind_at"], Value::Null);
    let id = created["id"].as_str().unwrap().to_string();

    let (err, set) = c.call(
        "set_planner_task_reminder",
        json!({
            "id": id,
            "expected_revision": created["revision"],
            "remind_at": "2026-12-10T09:30:00+01:00"
        }),
    );
    assert!(!err, "{set}");
    assert_eq!(set["remind_at"], "2026-12-10T08:30:00Z");
    let (_, read) = c.call("get_planner_task", json!({ "id": id }));
    assert_eq!(read["remind_at"], "2026-12-10T08:30:00Z");

    let (err, stale) = c.call(
        "set_planner_task_reminder",
        json!({ "id": id, "expected_revision": created["revision"], "remind_at": "2026-12-11T08:00:00Z" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, invalid) = c.call(
        "set_planner_task_reminder",
        json!({ "id": id, "expected_revision": set["revision"], "remind_at": "tomorrow" }),
    );
    assert!(err && invalid["code"] == "invalid", "{invalid}");

    let (err, cleared) = c.call(
        "clear_planner_task_reminder",
        json!({ "id": id, "expected_revision": set["revision"] }),
    );
    assert!(!err, "{cleared}");
    assert_eq!(cleared["remind_at"], Value::Null);
    let (_, history) = c.call("planner_task_history", json!({ "id": id }));
    let summaries: Vec<&str> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["summary"].as_str().unwrap())
        .collect();
    assert_eq!(
        summaries[1..],
        [
            "Set a reminder on task \"Call the bank\" for 2026-12-10T08:30:00Z",
            "Removed the reminder from task \"Call the bank\"",
        ]
    );

    // An agent restricted to folders without `planner:` can't set one.
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Allowed")).unwrap();
    let mut restricted = Client::start_restricted(
        Some(&vault),
        &home.path().join("settings"),
        &home.path().join("cache"),
        &["Allowed"],
    );
    let (err, refused) = restricted.call(
        "set_planner_task_reminder",
        json!({ "id": id, "expected_revision": 1, "remind_at": "2026-12-10T08:00:00Z" }),
    );
    assert!(err && refused["code"] == "denied", "{refused}");
}

#[test]
fn agents_add_tick_and_remind_on_the_todo_list() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, empty) = c.call("list_planner_todos", json!({}));
    assert!(!err, "{empty}");
    assert_eq!(empty, json!([]));

    // "Add 'call the bank' to my to-do list and remind me at 5."
    let (err, bank) = c.call(
        "add_planner_todo",
        json!({ "title": "Call the bank", "remind_at": "2026-12-10T17:00:00+01:00" }),
    );
    assert!(!err, "{bank}");
    assert_eq!(bank["text"], "Call the bank");
    assert_eq!(bank["remind_at"], "2026-12-10T16:00:00Z");
    assert_eq!(bank["done"], false);
    assert_eq!(bank["task"], Value::Null);
    let bank_id = bank["id"].as_str().unwrap().to_string();

    // A Board task on the list shows the task's title and status.
    let (_, task) = c.call(
        "create_planner_task",
        json!({ "title": "Ship beta", "status": "in-progress", "due_date": "2026-12-12" }),
    );
    let (err, ship) = c.call("add_planner_todo", json!({ "task_id": task["id"] }));
    assert!(!err, "{ship}");
    assert_eq!(ship["text"], "Ship beta");
    assert_eq!(ship["task"]["status"], "in-progress");
    assert_eq!(ship["task"]["due_date"], "2026-12-12");
    let (err, twice) = c.call("add_planner_todo", json!({ "task_id": task["id"] }));
    assert!(err && twice["code"] == "invalid", "{twice}");
    let (err, both) = c.call(
        "add_planner_todo",
        json!({ "title": "Ship it", "task_id": task["id"] }),
    );
    assert!(err && both["code"] == "invalid", "{both}");
    let (err, bad_time) = c.call(
        "add_planner_todo",
        json!({ "title": "Buy milk", "remind_at": "at five" }),
    );
    assert!(err && bad_time["code"] == "invalid", "{bad_time}");
    let (err, milk) = c.call("add_planner_todo", json!({ "title": "Buy milk" }));
    assert!(!err, "{milk}");

    // "What's on my to-do list?"
    let (_, list) = c.call("list_planner_todos", json!({}));
    let texts: Vec<&str> = list
        .as_array()
        .unwrap()
        .iter()
        .map(|todo| todo["text"].as_str().unwrap())
        .collect();
    assert_eq!(texts, ["Call the bank", "Ship beta", "Buy milk"]);

    // Renaming: free text only, with revision checks.
    let (err, renamed) = c.call(
        "update_planner_todo",
        json!({ "id": bank_id, "expected_revision": bank["revision"], "title": "Call the bank about the card" }),
    );
    assert!(!err, "{renamed}");
    assert_eq!(renamed["text"], "Call the bank about the card");
    assert_eq!(renamed["remind_at"], "2026-12-10T16:00:00Z");
    let (err, stale) = c.call(
        "update_planner_todo",
        json!({ "id": bank_id, "expected_revision": bank["revision"], "title": "Call" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, task_title) = c.call(
        "update_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ship["revision"], "title": "Ship" }),
    );
    assert!(err && task_title["code"] == "invalid", "{task_title}");

    // Reminders: set in UTC, refused when stale or not a time, cleared.
    let (err, reminded) = c.call(
        "set_planner_todo_reminder",
        json!({ "id": milk["id"], "expected_revision": milk["revision"], "remind_at": "2026-12-11T09:00:00+01:00" }),
    );
    assert!(!err, "{reminded}");
    assert_eq!(reminded["remind_at"], "2026-12-11T08:00:00Z");
    let (err, stale) = c.call(
        "set_planner_todo_reminder",
        json!({ "id": milk["id"], "expected_revision": milk["revision"], "remind_at": "2026-12-11T10:00:00Z" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, invalid) = c.call(
        "set_planner_todo_reminder",
        json!({ "id": milk["id"], "expected_revision": reminded["revision"], "remind_at": "tomorrow" }),
    );
    assert!(err && invalid["code"] == "invalid", "{invalid}");
    let (err, cleared) = c.call(
        "clear_planner_todo_reminder",
        json!({ "id": milk["id"], "expected_revision": reminded["revision"] }),
    );
    assert!(!err, "{cleared}");
    assert_eq!(cleared["remind_at"], Value::Null);
    let (err, stale) = c.call(
        "clear_planner_todo_reminder",
        json!({ "id": milk["id"], "expected_revision": reminded["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");

    // "Tick off Ship beta": the to-do is ticked, the task keeps its status.
    let (err, ticked) = c.call(
        "complete_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ship["revision"] }),
    );
    assert!(!err, "{ticked}");
    assert_eq!(ticked["done"], true);
    assert!(ticked["completed_at"].is_string());
    let (_, board_task) = c.call("get_planner_task", json!({ "id": task["id"] }));
    assert_eq!(board_task["status"], "in-progress");
    let (err, stale) = c.call(
        "complete_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ship["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (_, open) = c.call("list_planner_todos", json!({}));
    assert_eq!(open.as_array().unwrap().len(), 2);
    let (_, all) = c.call("list_planner_todos", json!({ "include_done": true }));
    assert_eq!(all.as_array().unwrap().len(), 3);
    let (err, reopened) = c.call(
        "reopen_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ticked["revision"] }),
    );
    assert!(!err, "{reopened}");
    assert_eq!(reopened["done"], false);
    assert_eq!(reopened["completed_at"], Value::Null);
    let (err, stale) = c.call(
        "reopen_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ticked["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");

    // Moving: before another to-do, or to the end.
    let (err, moved) = c.call(
        "move_planner_todo",
        json!({ "id": milk["id"], "expected_revision": cleared["revision"], "before_id": bank_id }),
    );
    assert!(!err, "{moved}");
    let order: Vec<&str> = moved
        .as_array()
        .unwrap()
        .iter()
        .map(|todo| todo["text"].as_str().unwrap())
        .collect();
    assert_eq!(
        order,
        ["Buy milk", "Call the bank about the card", "Ship beta"]
    );
    let (err, stale) = c.call(
        "move_planner_todo",
        json!({ "id": milk["id"], "expected_revision": cleared["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let milk_now = moved[0]["revision"].clone();
    let (err, last) = c.call(
        "move_planner_todo",
        json!({ "id": milk["id"], "expected_revision": milk_now }),
    );
    assert!(!err, "{last}");
    assert_eq!(last[2]["text"], "Buy milk");

    // Removing: the Board task stays on the Board.
    let ship_now = last
        .as_array()
        .unwrap()
        .iter()
        .find(|todo| todo["id"] == ship["id"])
        .unwrap()["revision"]
        .clone();
    let (err, stale) = c.call(
        "remove_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ship["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, removed) = c.call(
        "remove_planner_todo",
        json!({ "id": ship["id"], "expected_revision": ship_now }),
    );
    assert!(!err, "{removed}");
    let (_, after) = c.call("list_planner_todos", json!({ "include_done": true }));
    assert_eq!(after.as_array().unwrap().len(), 2);
    let (err, still) = c.call("get_planner_task", json!({ "id": task["id"] }));
    assert!(!err, "{still}");

    // An agent restricted to folders without `planner:` reads the list but can't change it.
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Allowed")).unwrap();
    let mut restricted = Client::start_restricted(
        Some(&vault),
        &home.path().join("settings"),
        &home.path().join("cache"),
        &["Allowed"],
    );
    let (err, read) = restricted.call("list_planner_todos", json!({}));
    assert!(!err, "{read}");
    let revision = json!({ "id": bank_id, "expected_revision": 1 });
    for (tool, args) in [
        ("add_planner_todo", json!({ "title": "Sneaky" })),
        (
            "update_planner_todo",
            json!({ "id": bank_id, "expected_revision": 1, "title": "Sneaky" }),
        ),
        ("complete_planner_todo", revision.clone()),
        ("reopen_planner_todo", revision.clone()),
        ("remove_planner_todo", revision.clone()),
        ("move_planner_todo", revision.clone()),
        (
            "set_planner_todo_reminder",
            json!({ "id": bank_id, "expected_revision": 1, "remind_at": "2026-12-10T08:00:00Z" }),
        ),
        ("clear_planner_todo_reminder", revision.clone()),
    ] {
        let (err, refused) = restricted.call(tool, args);
        assert!(err && refused["code"] == "denied", "{tool}: {refused}");
    }
}

#[test]
fn agents_can_read_edit_and_inspect_planner_task_history() {
    let dir = fixture();
    let mut c = Client::start(dir.path());

    let (err, epics) = c.call(
        "list_planner_epics",
        json!({ "include_archived": false, "include_trashed": false }),
    );
    assert!(!err, "{epics}");
    assert_eq!(epics, json!([]));

    let (err, created) = c.call(
        "create_planner_task",
        json!({
            "title": "Agent-owned follow-up",
            "description": "Created through MCP",
            "status": "new",
            "due_date": "2026-10-30",
            "estimate_minutes": 25
        }),
    );
    assert!(!err, "{created}");
    let id = created["id"].as_str().unwrap().to_string();
    assert_eq!(created["revision"], 1);

    let (err, listed) = c.call(
        "list_planner_tasks",
        json!({ "include_archived": false, "include_trashed": false }),
    );
    assert!(!err, "{listed}");
    assert!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .any(|task| task["id"] == id)
    );

    let (err, updated) = c.call(
        "update_planner_task",
        json!({
            "id": id,
            "expected_revision": created["revision"],
            "title": "Reviewed follow-up",
            "clear_due_date": true,
            "estimate_minutes": 30
        }),
    );
    assert!(!err, "{updated}");
    assert_eq!(updated["due_date"], Value::Null);
    assert_eq!(updated["revision"], 2);

    let (err, stale) = c.call(
        "update_planner_task",
        json!({ "id": id, "expected_revision": 1, "description": "stale" }),
    );
    assert!(err, "{stale}");
    assert_eq!(stale["code"], "conflict");

    let (err, moved) = c.call(
        "move_planner_task",
        json!({
            "id": id,
            "expected_revision": updated["revision"],
            "epic_id": null,
            "parent_id": null,
            "status": "in-progress"
        }),
    );
    assert!(!err, "{moved}");
    assert_eq!(moved["status"], "in-progress");

    let (err, completed) = c.call(
        "complete_planner_task",
        json!({
            "id": id,
            "expected_revision": moved["revision"],
            "future_sessions": "keep"
        }),
    );
    assert!(!err, "{completed}");
    assert_eq!(completed["status"], "done");

    let (err, history) = c.call("planner_task_history", json!({ "id": id }));
    assert!(!err, "{history}");
    let actions: Vec<&str> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["action"].as_str().unwrap())
        .collect();
    assert_eq!(actions, ["created", "updated", "moved", "completed"]);
    assert!(history[1]["before"].is_object());
    assert!(history[1]["after"].is_object());

    let (err, reopened) = c.call(
        "reopen_planner_task",
        json!({ "id": id, "expected_revision": completed["revision"] }),
    );
    assert!(!err, "{reopened}");
    let (err, archived) = c.call(
        "archive_planner_task",
        json!({ "id": id, "expected_revision": reopened["revision"] }),
    );
    assert!(!err, "{archived}");
    let (err, trashed) = c.call(
        "trash_planner_task",
        json!({ "id": id, "expected_revision": archived["revision"] }),
    );
    assert!(!err, "{trashed}");
    let (err, restored) = c.call(
        "restore_planner_task",
        json!({ "id": id, "expected_revision": trashed["revision"] }),
    );
    assert!(!err, "{restored}");
    assert_eq!(restored["archived_at"], Value::Null);
    assert_eq!(restored["trashed_at"], Value::Null);

    let (err, read) = c.call("get_planner_task", json!({ "id": id }));
    assert!(!err, "{read}");
    assert_eq!(read["title"], "Reviewed follow-up");
    assert_eq!(read["revision"], restored["revision"]);
}

#[test]
fn agents_cannot_change_a_subtask_while_its_parent_is_archived() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, parent) = c.call("create_planner_task", json!({ "title": "Launch" }));
    assert!(!err, "{parent}");
    let (err, child) = c.call(
        "create_planner_task",
        json!({ "title": "Write notes", "parent_id": parent["id"] }),
    );
    assert!(!err, "{child}");
    let (err, archived) = c.call(
        "archive_planner_task",
        json!({ "id": parent["id"], "expected_revision": parent["revision"] }),
    );
    assert!(!err, "{archived}");
    for (tool, extra) in [
        ("update_planner_task", json!({ "title": "Changed" })),
        (
            "complete_planner_task",
            json!({ "future_sessions": "keep" }),
        ),
        (
            "set_planner_task_reminder",
            json!({ "remind_at": "2099-01-01T09:00:00Z" }),
        ),
    ] {
        let mut args = json!({ "id": child["id"], "expected_revision": child["revision"] });
        args.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let (err, refused) = c.call(tool, args);
        assert!(err, "{tool}: {refused}");
        assert_eq!(refused["code"], "invalid", "{tool}: {refused}");
        assert!(
            refused.to_string().contains("restore that task first"),
            "{tool}: {refused}"
        );
    }
    let (err, restored) = c.call(
        "restore_planner_task",
        json!({ "id": parent["id"], "expected_revision": archived["revision"] }),
    );
    assert!(!err, "{restored}");
    let (err, updated) = c.call(
        "update_planner_task",
        json!({ "id": child["id"], "expected_revision": child["revision"], "title": "Changed" }),
    );
    assert!(!err, "{updated}");
    assert_eq!(updated["title"], "Changed");
}

#[test]
fn agents_can_make_tasks_wait_on_each_other_and_repeat() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let create = |c: &mut Client, args: Value| {
        let (err, task) = c.call("create_planner_task", args);
        assert!(!err, "{task}");
        task
    };
    let spec = create(&mut c, json!({ "title": "Write spec" }));
    let build = create(&mut c, json!({ "title": "Build it", "status": "blocked" }));
    let (err, waiting) = c.call(
        "add_planner_task_dependency",
        json!({ "task_id": build["id"], "blocked_by": spec["id"] }),
    );
    assert!(!err, "{waiting}");
    assert_eq!(waiting["blocked_by"], json!([spec["id"]]));
    assert_eq!(waiting["revision"], build["revision"]);
    let (err, looped) = c.call(
        "add_planner_task_dependency",
        json!({ "task_id": spec["id"], "blocked_by": build["id"] }),
    );
    assert!(err, "{looped}");
    assert_eq!(looped["code"], "invalid");
    assert!(
        looped["message"]
            .as_str()
            .unwrap()
            .contains("already waits on"),
        "{looped}"
    );

    let (err, done) = c.call(
        "complete_planner_task",
        json!({ "id": spec["id"], "expected_revision": spec["revision"] }),
    );
    assert!(!err, "{done}");
    let (_, read) = c.call("get_planner_task", json!({ "id": build["id"] }));
    assert_eq!(read["status"], "new", "{read}");
    let (err, history) = c.call("planner_task_history", json!({ "id": build["id"] }));
    assert!(!err, "{history}");
    let actions: Vec<&str> = history
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["action"].as_str().unwrap())
        .collect();
    assert_eq!(actions, ["created", "dependency-added", "unblocked"]);
    let (err, removed) = c.call(
        "remove_planner_task_dependency",
        json!({ "task_id": build["id"], "blocked_by": spec["id"] }),
    );
    assert!(!err, "{removed}");
    assert_eq!(removed["blocked_by"], json!([]));

    let (err, refused) = c.call(
        "create_planner_task",
        json!({ "title": "Forever", "recurrence_rule": "FREQ=DAILY;UNTIL=20991231" }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let plants = create(
        &mut c,
        json!({
            "title": "Water plants",
            "due_date": "2099-01-05",
            "recurrence_rule": "FREQ=WEEKLY;BYDAY=MO,TH"
        }),
    );
    assert_eq!(plants["recurrence_rule"], "FREQ=WEEKLY;BYDAY=MO,TH");
    let (err, done) = c.call(
        "complete_planner_task",
        json!({ "id": plants["id"], "expected_revision": plants["revision"] }),
    );
    assert!(!err, "{done}");
    let (_, next) = c.call("get_planner_task", json!({ "id": done["repeated_as"] }));
    assert_eq!(next["status"], "new", "{next}");
    assert_eq!(next["due_date"], "2099-01-08");
    let (err, cleared) = c.call(
        "update_planner_task",
        json!({ "id": next["id"], "expected_revision": next["revision"], "clear_recurrence": true }),
    );
    assert!(!err, "{cleared}");
    assert_eq!(cleared["recurrence_rule"], Value::Null);

    // Writes like the other planner tools: refused without `planner:`.
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Allowed")).unwrap();
    let mut restricted = Client::start_restricted(
        Some(&vault),
        &home.path().join("settings"),
        &home.path().join("cache"),
        &["Allowed"],
    );
    for tool in [
        "add_planner_task_dependency",
        "remove_planner_task_dependency",
    ] {
        let (err, refused) = restricted.call(tool, json!({ "task_id": "a", "blocked_by": "b" }));
        assert!(err && refused["code"] == "denied", "{tool}: {refused}");
    }
}

/// Points the "app" (settings.json) at `vault`, as opening it in Mosaic does.
fn open_in_app(settings: &std::path::Path, vault: &std::path::Path) {
    std::fs::create_dir_all(settings).unwrap();
    std::fs::write(
        settings.join("settings.json"),
        json!({ "last_vault": vault }).to_string(),
    )
    .unwrap();
}

/// A vault the app names through a symlink (`/var` is `/private/var` on macOS) is the vault
/// already open, not a switch: no call is refused, and a real switch is still told once.
#[test]
fn a_vault_reached_through_a_symlink_is_not_a_switch() {
    let real = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let home = outside.path().join("home");
    std::os::unix::fs::symlink(real.path(), &home).unwrap();
    let (a, b) = (home.join("A"), home.join("B"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    std::fs::write(a.join("In A.md"), "# A").unwrap();
    let settings = real.path().join("settings");
    open_in_app(&settings, &a);
    let mut c = Client::start_with(None, &settings, &real.path().join("cache"));
    for _ in 0..3 {
        let (err, files) = c.call("list_files", json!({}));
        assert!(!err, "{files}");
        assert_eq!(files[0]["path"], "In A.md");
    }
    open_in_app(&settings, &b);
    let (err, changed) = c.call("list_files", json!({}));
    assert!(err, "{changed}");
    assert_eq!(changed["code"], "vault_changed");
    assert_eq!(
        changed["to"],
        std::fs::canonicalize(&b).unwrap().display().to_string()
    );
    for _ in 0..2 {
        let (err, files) = c.call("list_files", json!({}));
        assert!(!err, "{files}");
    }
}

#[test]
fn without_a_vault_it_follows_the_app() {
    let home = tempfile::tempdir().unwrap();
    let (a, b) = (home.path().join("A"), home.path().join("B"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    std::fs::write(a.join("In A.md"), "# A").unwrap();
    let settings = home.path().join("settings");
    open_in_app(&settings, &a);
    let mut c = Client::start_with(None, &settings, &home.path().join("cache"));

    let (_, files) = c.call("list_files", json!({}));
    assert_eq!(files[0]["path"], "In A.md");

    // The human switches vaults in the app: the next call is refused once, naming both vaults,
    // and clients are told to relist resources and prompts.
    open_in_app(&settings, &b);
    c.notifications.clear();
    let (err, changed) = c.call("create_file", json!({ "path": "New.md", "content": "hi" }));
    assert!(err, "{changed}");
    assert_eq!(changed["code"], "vault_changed");
    // Named as the vault's own (canonical) root, like `from`.
    assert_eq!(
        changed["to"],
        std::fs::canonicalize(&b).unwrap().display().to_string()
    );
    assert!(!b.join("New.md").exists() && !a.join("New.md").exists());
    assert!(
        c.notifications
            .iter()
            .any(|n| n == "notifications/resources/list_changed"),
        "{:?}",
        c.notifications
    );
    // Made again, it works on the new one.
    let (err, _) = c.call("create_file", json!({ "path": "New.md", "content": "hi" }));
    assert!(!err);
    assert!(b.join("New.md").exists());
    assert!(!a.join("New.md").exists());
    let (_, guide) = c.call("vault_guide", json!({}));
    assert!(
        !guide.as_str().unwrap().starts_with("Note:"),
        "no warning when following"
    );
}

/// Following the app must not lose `--may-change`: after the person switches vaults, a write
/// outside the allowlist is still a proposal, and app-state writes are still refused.
#[test]
fn following_the_app_keeps_the_may_change_restriction() {
    let home = tempfile::tempdir().unwrap();
    let (a, b) = (home.path().join("A"), home.path().join("B"));
    for vault in [&a, &b] {
        std::fs::create_dir_all(vault.join("Allowed")).unwrap();
        std::fs::write(vault.join("Outside.md"), "original\n").unwrap();
    }
    let settings = home.path().join("settings");
    open_in_app(&settings, &a);
    let mut c = Client::start_restricted(None, &settings, &home.path().join("cache"), &["Allowed"]);
    let (err, before) = c.call(
        "edit_file",
        json!({ "path": "Outside.md", "content": "agent\n" }),
    );
    assert!(!err, "{before}");
    assert!(before["review"].is_number(), "{before}");

    // The person switches vaults in the app; the first call after it is refused once.
    open_in_app(&settings, &b);
    let (err, changed) = c.call("list_files", json!({}));
    assert!(err && changed["code"] == "vault_changed", "{changed}");
    let (err, after) = c.call(
        "edit_file",
        json!({ "path": "Outside.md", "content": "agent\n" }),
    );
    assert!(!err, "{after}");
    assert!(
        after["review"].is_number(),
        "a write outside the allowlist must stay a proposal after the switch: {after}"
    );
    assert!(after["note"].as_str().unwrap().contains("Proposed"));
    assert_eq!(
        std::fs::read_to_string(b.join("Outside.md")).unwrap(),
        "original\n"
    );
    // Inside the allowlist, still direct, in the new vault.
    let (err, inside) = c.call(
        "create_file",
        json!({ "path": "Allowed/New.md", "content": "hi\n" }),
    );
    assert!(!err, "{inside}");
    assert!(inside["review"].is_null(), "{inside}");
    assert!(b.join("Allowed/New.md").exists());
    let (err, planner) = c.call("create_planner_task", json!({ "title": "Sneaky" }));
    assert!(err, "{planner}");
    assert_eq!(planner["code"], "denied");
    // Back in the first vault, the proposal made there is still this session's own.
    open_in_app(&settings, &a);
    let (err, changed) = c.call("list_files", json!({}));
    assert!(err && changed["code"] == "vault_changed", "{changed}");
    let (err, withdrawn) = c.call("withdraw_proposal", json!({ "id": before["review"] }));
    assert!(!err, "{withdrawn}");
}

/// A restricted server started before any vault is open applies `--may-change` to the vault it
/// opens lazily on the first call.
#[test]
fn the_lazy_first_open_keeps_the_may_change_restriction() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Allowed")).unwrap();
    std::fs::write(vault.join("Outside.md"), "original\n").unwrap();
    let settings = home.path().join("settings");
    let mut c = Client::start_restricted(None, &settings, &home.path().join("cache"), &["Allowed"]);
    let (err, msg) = c.call("list_files", json!({}));
    assert!(err && msg["code"] == "no_vault", "{msg}");
    open_in_app(&settings, &vault);
    let (err, w) = c.call(
        "edit_file",
        json!({ "path": "Outside.md", "content": "agent\n" }),
    );
    assert!(!err, "{w}");
    assert!(w["review"].is_number(), "must be a proposal: {w}");
    assert_eq!(
        std::fs::read_to_string(vault.join("Outside.md")).unwrap(),
        "original\n"
    );
    let (err, refused) = c.call("create_planner_task", json!({ "title": "T" }));
    assert!(err && refused["code"] == "denied", "{refused}");
}

/// Vault preferences (folder colors included) and template defaults: read with a revision, changed
/// with the app's validation, a stale revision is a conflict, and folders hidden from agents don't
/// leak. Folder rules are readable, and no tool changes them.
#[test]
fn settings_tools_change_preferences_and_templates_and_only_read_folder_rules() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Templates")).unwrap();
    std::fs::write(root.join("Templates/Meeting.md"), "# {{title}}\n").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let key = root.to_str().unwrap();
    let config = json!({
        "vault_preferences": { key: {
            "folder_colors": { "Private": "red" },
            "startup_note": "Private/Diary.md"
        } },
        "templates": { key: { "version": 1, "folder": "Templates", "rules": [
            { "folder": "Private", "template": null }
        ] } },
        "agent_rules": { key: [
            { "path": "Private", "access": "hidden" },
            { "path": "Private/Inner", "access": "read-only" },
            { "path": "Archive", "access": "read-only" },
            { "path": "Inbox", "access": "review" }
        ] }
    });
    std::fs::write(settings.join("settings.json"), config.to_string()).unwrap();
    let stored = || -> Value {
        serde_json::from_str(&std::fs::read_to_string(settings.join("settings.json")).unwrap())
            .unwrap()
    };
    let mut c = Client::start(&root);

    // Preferences.
    let (err, prefs) = c.call("get_vault_preferences", json!({}));
    assert!(!err, "{prefs}");
    assert_eq!(prefs["folder_colors"], json!({}));
    assert_eq!(prefs["startup_note"], "");
    assert_eq!(prefs["hidden"], json!(["startup_note", "folder_colors"]));
    assert!(!prefs.to_string().contains("Private"), "{prefs}");
    let revision = prefs["revision"].clone();
    let (err, changed) = c.call(
        "set_vault_preferences",
        json!({ "patch": { "folder_colors": { "Projects": "blue" }, "daily_notes_enabled": true },
                "expected_revision": revision }),
    );
    assert!(!err, "{changed}");
    assert_eq!(changed["folder_colors"], json!({ "Projects": "blue" }));
    assert_eq!(changed["daily_notes_enabled"], true);
    assert_eq!(
        stored()["vault_preferences"][key]["folder_colors"],
        json!({ "Private": "red", "Projects": "blue" })
    );
    let (err, stale) = c.call(
        "set_vault_preferences",
        json!({ "patch": { "link_style": "markdown" }, "expected_revision": revision }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    for (patch, code) in [
        (
            json!({ "folder_colors": { "Projects": "teal" } }),
            "invalid",
        ),
        (json!({ "link_style": "html" }), "invalid"),
        (json!({ "agents_folder": "Inbox" }), "invalid"),
        (json!({ "allow_html_internet": true }), "invalid"),
        (json!({ "folder_colors": { "Private": null } }), "not_found"),
    ] {
        let (err, refused) = c.call(
            "set_vault_preferences",
            json!({ "patch": patch, "expected_revision": changed["revision"] }),
        );
        assert!(err && refused["code"] == code, "{patch}: {refused}");
    }
    let (_, unchanged) = c.call("get_vault_preferences", json!({}));
    assert_eq!(unchanged["revision"], changed["revision"]);
    assert_eq!(unchanged["link_style"], "wiki");
    assert_eq!(unchanged["agents_folder"], "Agents");
    assert_eq!(
        stored()["vault_preferences"][key]["startup_note"],
        "Private/Diary.md"
    );

    // Template defaults and starters.
    let (err, starters) = c.call("list_template_starters", json!({}));
    assert!(!err, "{starters}");
    assert!(
        starters
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["name"] == "Meeting.md"
                && s["content"].as_str().unwrap().contains("{{title}}"))
    );
    let (err, templates) = c.call("get_template_config", json!({}));
    assert!(!err, "{templates}");
    assert_eq!(templates["rules"], json!([]));
    let (err, changed) = c.call(
        "set_template_config",
        json!({ "folder": "Templates",
                "rules": [{ "folder": "Meetings", "template": "Templates/Meeting.md" }],
                "expected_revision": templates["revision"] }),
    );
    assert!(!err, "{changed}");
    assert_eq!(
        stored()["templates"][key]["rules"],
        json!([
            { "folder": "Meetings", "template": "Templates/Meeting.md" },
            { "folder": "Private", "template": null }
        ])
    );
    let (err, list) = c.call("list_templates", json!({ "path": "Meetings/Weekly.md" }));
    assert!(!err, "{list}");
    assert_eq!(list["default"]["template"], "Templates/Meeting.md");
    let (err, stale) = c.call(
        "set_template_config",
        json!({ "folder": "Templates", "rules": [], "expected_revision": templates["revision"] }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, refused) = c.call(
        "set_template_config",
        json!({ "folder": "Templates",
                "rules": [{ "folder": "Meetings", "template": "Elsewhere/Meeting.md" }],
                "expected_revision": changed["revision"] }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");

    // Folder rules: readable without the hidden ones, and nothing can change them.
    let (err, rules) = c.call("get_agent_rules", json!({}));
    assert!(!err, "{rules}");
    assert_eq!(
        rules,
        json!({ "rules": [
            { "path": "Archive", "access": "read-only" },
            { "path": "Inbox", "access": "review" }
        ], "hidden_rules": 2 })
    );
    let tools = c.request("tools/list", json!({}));
    let rule_writers: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .filter(|n| n.contains("rule") && *n != "get_agent_rules")
        .collect();
    assert_eq!(rule_writers, Vec::<&str>::new());
    let res = c.request(
        "tools/call",
        json!({ "name": "set_agent_rules", "arguments": { "rules": [] } }),
    );
    assert!(
        !res["error"].is_null() || res["result"]["isError"] == true,
        "{res}"
    );
    assert_eq!(stored()["agent_rules"], config["agent_rules"]);
}

/// The subscription tools through the real binary: the app's settings and Keychain. Writes are
/// refused without `subscriptions:` before the Keychain or the network is touched (so this is safe
/// on a Mac); reads work; off macOS, adding says the Keychain is needed, as in the app. The tools
/// themselves are tested in process with a memory Keychain (`mcp/subscriptions/tests.rs`).
#[test]
fn calendar_subscription_tools_use_the_app_state() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Daily")).unwrap();
    let settings = home.path().join("settings");
    let cache = home.path().join("cache");
    let url = "webcal://calendar.example/team.ics?token=private-token";

    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily"]);
    for (tool, args) in [
        (
            "add_calendar_subscription",
            json!({ "name": "Team", "url": url }),
        ),
        (
            "update_calendar_subscription",
            json!({ "id": "x", "url": url }),
        ),
        ("remove_calendar_subscription", json!({ "id": "x" })),
        ("refresh_calendar_subscriptions", json!({ "force": true })),
    ] {
        let (err, refused) = c.call(tool, args);
        assert!(err, "{tool}: {refused}");
        assert_eq!(refused["code"], "denied", "{tool}");
        let message = refused["message"].as_str().unwrap();
        assert!(message.contains("`subscriptions:`"), "{message}");
        assert!(!message.contains("private-token"), "{message}");
    }
    let (err, listed) = c.call("list_calendar_subscriptions", json!({}));
    assert!(!err, "{listed}");
    assert_eq!(listed, json!([]));
    let (err, overlay) = c.call(
        "get_calendar_overlay",
        json!({ "from": "2026-11-01", "to": "2026-11-30", "timezone": "UTC" }),
    );
    assert!(!err, "{overlay}");
    assert_eq!(overlay["occurrences"], json!([]));
    drop(c);

    #[cfg(not(target_os = "macos"))]
    {
        let mut c = Client::start_restricted(
            Some(&vault),
            &settings,
            &cache,
            &["Daily", "subscriptions:"],
        );
        let (err, refused) = c.call(
            "add_calendar_subscription",
            json!({ "name": "Team", "url": url }),
        );
        assert!(err, "{refused}");
        assert_eq!(
            refused["message"],
            "calendar subscriptions currently require macOS Keychain"
        );
        let (err, refreshed) = c.call("refresh_calendar_subscriptions", json!({}));
        assert!(!err, "{refreshed}");
        assert_eq!(refreshed, json!([]));
    }
}

/// Under `--may-change`, app-state writes (planner, bookmarks, settings) are refused unless the allowlist
/// names their scope; reads and withdrawing the agent's own proposals still work.
#[test]
fn app_state_writes_need_their_scope_under_may_change() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Daily")).unwrap();
    std::fs::write(vault.join("Note.md"), "note\n").unwrap();
    let settings = home.path().join("settings");
    let cache = home.path().join("cache");

    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily"]);
    let (err, refused) = c.call("create_planner_task", json!({ "title": "T" }));
    assert!(err, "{refused}");
    assert_eq!(refused["code"], "denied");
    let message = refused["message"].as_str().unwrap();
    assert!(message.contains("`planner:`"), "{message}");
    assert!(message.contains("Don't retry"), "{message}");
    assert!(message.contains("Tell the person"), "{message}");
    let (err, refused) = c.call("add_bookmark", json!({ "path": "Note.md" }));
    assert!(err, "{refused}");
    assert!(
        refused["message"]
            .as_str()
            .unwrap()
            .contains("`bookmarks:`"),
        "{refused}"
    );
    let (err, refused) = c.call("remove_bookmark", json!({ "path": "Note.md" }));
    assert!(err && refused["code"] == "denied", "{refused}");
    let (_, prefs) = c.call("get_vault_preferences", json!({}));
    let (err, refused) = c.call(
        "set_vault_preferences",
        json!({ "patch": { "link_style": "markdown" }, "expected_revision": prefs["revision"] }),
    );
    assert!(err && refused["code"] == "denied", "{refused}");
    assert!(
        refused["message"].as_str().unwrap().contains("`settings:`"),
        "{refused}"
    );
    let (_, templates) = c.call("get_template_config", json!({}));
    let (err, refused) = c.call(
        "set_template_config",
        json!({ "folder": "Templates", "rules": [], "expected_revision": templates["revision"] }),
    );
    assert!(err && refused["code"] == "denied", "{refused}");
    let (err, tasks) = c.call("list_planner_tasks", json!({}));
    assert!(!err, "{tasks}");
    assert_eq!(tasks, json!([]));
    // The agent's own proposal can still be taken back.
    let (_, proposed) = c.call(
        "edit_file",
        json!({ "path": "Note.md", "content": "changed\n" }),
    );
    let id = proposed["review"].as_i64().expect("a proposal");
    let (err, withdrawn) = c.call("withdraw_proposal", json!({ "id": id }));
    assert!(!err, "{withdrawn}");
    drop(c);

    // Naming the scopes lets the same agent change them.
    let mut c = Client::start_restricted(
        Some(&vault),
        &settings,
        &cache,
        &["Daily", "planner:", "bookmarks:", "settings:"],
    );
    let (err, prefs) = c.call(
        "set_vault_preferences",
        json!({ "patch": { "link_style": "markdown" }, "expected_revision": prefs["revision"] }),
    );
    assert!(!err, "{prefs}");
    assert_eq!(prefs["link_style"], "markdown");
    let (err, templates) = c.call(
        "set_template_config",
        json!({ "folder": "Templates", "rules": [], "expected_revision": templates["revision"] }),
    );
    assert!(!err, "{templates}");
    let (err, task) = c.call("create_planner_task", json!({ "title": "T" }));
    assert!(!err, "{task}");
    let (err, task) = c.call(
        "complete_planner_task",
        json!({ "id": task["id"], "expected_revision": task["revision"] }),
    );
    assert!(!err, "{task}");
    let (err, bookmarks) = c.call("add_bookmark", json!({ "path": "Note.md" }));
    assert!(!err, "{bookmarks}");
    let (err, _) = c.call("remove_bookmark", json!({ "path": "Note.md" }));
    assert!(!err);
}

/// A vault with one workflow, `digest`, and the paths a test server uses.
fn tessera_vault() -> (
    tempfile::TempDir,
    std::path::PathBuf,
    std::path::PathBuf,
    std::path::PathBuf,
) {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Agents")).unwrap();
    std::fs::create_dir_all(vault.join("Daily")).unwrap();
    std::fs::write(
        vault.join("Agents/digest.md"),
        "---\ntitle: Digest\non: [created in Inbox/]\n---\nSummarize.\n",
    )
    .unwrap();
    // Canonical, as the server and the app open it: the vault's id records its root, so a
    // symlinked temp dir (macOS `/var` -> `/private/var`) would otherwise give the test's
    // `tessera_store` a new id and a different state folder than the server's.
    let vault = vault.canonicalize().unwrap();
    let settings = home.path().join("settings");
    let cache = home.path().join("cache");
    (home, vault, settings, cache)
}

/// The vault's Tessera state, as the app opens it.
fn tessera_store(
    vault: &std::path::Path,
    settings: &std::path::Path,
) -> mosaic_core::vault_state::VaultState {
    mosaic_core::vault_state::VaultState::open_in(vault, settings).unwrap()
}

#[test]
fn tessera_tools_report_pause_and_request_runs() {
    let (_home, vault, settings, cache) = tessera_vault();
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &[]);

    // Mosaic never ran here: nothing stored, and the scheduler isn't checking in.
    let (err, status) = c.call("get_tessera_status", json!({}));
    assert!(!err, "{status}");
    assert_eq!(status["scheduler_active"], false);
    assert!(status["note"].as_str().unwrap().contains("isn't running"));
    assert_eq!(status["paused"], false);
    assert_eq!(status["max_chain_depth"], 3);
    assert_eq!(status["agents"][0]["name"], "digest");

    let (err, paused) = c.call("pause_agents", json!({}));
    assert!(!err, "{paused}");
    assert_eq!(c.call("get_tessera_status", json!({})).1["paused"], true);
    let (err, _) = c.call("resume_agents", json!({}));
    assert!(!err);
    assert_eq!(c.call("get_tessera_status", json!({})).1["paused"], false);

    // Names resolve like the app's (case-insensitive), and unknown ones are refused.
    let (err, paused) = c.call("pause_agent", json!({ "name": "Digest" }));
    assert!(!err, "{paused}");
    assert_eq!(paused, json!({ "agent": "digest", "paused": true }));
    assert_eq!(
        c.call("get_tessera_status", json!({})).1["agents"][0]["paused"],
        true
    );
    let store = tessera_store(&vault, &settings);
    assert_eq!(store.tessera().unwrap().paused_agents, vec!["digest"]);
    let (err, _) = c.call("resume_agent", json!({ "name": "digest" }));
    assert!(!err);
    assert!(store.tessera().unwrap().paused_agents.is_empty());
    let (err, missing) = c.call("pause_agent", json!({ "name": "nobody" }));
    assert!(err, "{missing}");

    // A `parent_run` argument is ignored: without a run in the environment the request starts its
    // own chain at depth 1 (404 isn't a known run and would otherwise be refused).
    let (err, requested) = c.call("run_agent", json!({ "name": "digest", "parent_run": 404 }));
    assert!(!err, "{requested}");
    assert_eq!(requested["agent"], "digest");
    assert_eq!(requested["chain"]["depth"], 1);
    assert!(
        requested["chain"]["id"]
            .as_str()
            .unwrap()
            .starts_with("request-")
    );
    assert_eq!(requested["scheduler_active"], false);
    let pending = store.run_requests().unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, requested["request"].as_u64().unwrap());
    assert_eq!(pending[0].parent_run, None);
    assert_eq!(
        c.call("get_tessera_status", json!({})).1["agents"][0]["queued"],
        1
    );
    let (err, missing) = c.call("run_agent", json!({ "name": "nobody" }));
    assert!(err, "{missing}");
}

/// The person's reply to a workflow's question is theirs, and a run involving a note that is hidden
/// now (or moved, or replaced by another note at its path) says nothing about that note or the run's
/// output: the whole status names none of them.
#[test]
fn tessera_status_hides_replies_and_hidden_subjects() {
    let (_home, vault, settings, cache) = tessera_vault();
    // Made through Mosaic, so its file history knows them.
    let mut person = Client::start_restricted(Some(&vault), &settings, &cache, &[]);
    for path in [
        "Open/A.md",
        "Secret/Plan.md",
        "Secret/Idea.md",
        "Open/Moved.md",
    ] {
        let (err, msg) = person.call("create_file", json!({ "path": path, "content": "private" }));
        assert!(!err, "{msg}");
    }
    let store = tessera_store(&vault, &settings);
    // The runs end in a later second than the notes were made: run times are whole seconds.
    std::thread::sleep(std::time::Duration::from_millis(1100));
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let run = |id: u64, extra: Value| {
        let mut run = json!({
            "id": id, "agent": "digest", "title": "Digest", "started": now,
            "finished": now, "late": false, "status": "done", "answer": "Done.",
            "error": null, "proposals": 0, "trigger": "Manual", "reply": "my private reply",
        });
        for (key, value) in extra.as_object().unwrap() {
            run[key] = value.clone();
        }
        serde_json::from_value::<mosaic_core::settings::AgentRun>(run).unwrap()
    };
    let on = |path: &str, title: &str| {
        json!({
            "trigger": format!("On {title}"),
            "subject": { "kind": "note", "path": path, "task_id": null, "title": title },
            "answer": format!("Rewrote {title}."),
            "transcript": { "events": [{ "kind": "text", "text": title }], "truncated": false },
        })
    };
    let mut hidden_on_subject = on("Secret/Plan.md", "Plan");
    for (key, value) in [
        ("trigger_path", json!("Secret/Plan.md")),
        ("changes", json!(["Edited Secret/Plan"])),
        ("changed_paths", json!(["Secret/Plan.md"])),
    ] {
        hidden_on_subject[key] = value;
    }
    let mut skipped = on("Secret/Plan.md", "Plan");
    skipped["status"] = "skipped".into();
    skipped["error"] = "not found: Secret/Plan.md".into();
    let runs = vec![
        run(7, on("Open/A.md", "A")),
        run(6, hidden_on_subject),
        run(5, skipped),
        // An event on a note in the hidden folder.
        run(
            4,
            json!({
                "trigger": "created in Inbox/ \u{b7} Secret/Idea.md",
                "trigger_path": "Secret/Idea.md",
                "answer": "Filed Idea.",
            }),
        ),
        // A run that only read a hidden note, and wrote about it.
        run(
            3,
            json!({
                "answer": "Plan says: private",
                "transcript": { "events": [
                    { "kind": "tool", "id": "t", "summary": "Read Secret/Plan",
                      "path": "Secret/Plan.md", "writes": false },
                ], "truncated": false },
            }),
        ),
        // Changed a visible note, but names the hidden folder.
        run(
            2,
            json!({
                "changes": ["Copied Secret/Plan to Open/A"],
                "changed_paths": ["Open/A.md"],
                "error": "Secret/Plan.md changed meanwhile",
            }),
        ),
        // On a note moved into the hidden folder since, replaced by a new one at its path.
        run(1, on("Open/Moved.md", "Moved")),
    ];
    store.update_tessera(|cfg| cfg.runs = runs).unwrap();
    // Usually in the second the runs ended, which times in seconds can't order.
    for (tool, args) in [
        (
            "rename",
            json!({ "from": "Open/Moved.md", "to": "Secret/Moved.md" }),
        ),
        (
            "create_file",
            json!({ "path": "Open/Moved.md", "content": "new" }),
        ),
    ] {
        let (err, msg) = person.call(tool, args);
        assert!(!err, "{msg}");
    }
    store
        .set_rules(vec![
            serde_json::from_value(json!({ "path": "Secret", "access": "hidden" })).unwrap(),
        ])
        .unwrap();

    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &[]);
    let (err, status) = c.call("get_tessera_status", json!({}));
    assert!(!err, "{status}");
    let runs = status["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 7);
    assert!(runs.iter().all(|r| r["reply"].is_null()), "{status}");
    assert_eq!(runs[0]["subject"]["path"], "Open/A.md");
    assert_eq!(runs[0]["trigger"], "On A");
    assert_eq!(runs[0]["answer"], "Rewrote A.");
    let text = status.to_string();
    for name in ["Secret", "Plan", "Idea", "Moved", "private"] {
        assert!(!text.contains(name), "{name} in {status}");
    }
    let redacted = mosaic_core::tessera::REDACTED_ANSWER;
    for run in &runs[1..] {
        assert!(run["subject"].is_null());
        assert_eq!(run["answer"], redacted);
    }
    for (i, trigger) in [
        (1, "Run on this"),
        (3, "Event"),
        (4, "Manual"),
        (6, "Run on this"),
    ] {
        assert_eq!(runs[i]["trigger"], trigger, "{status}");
    }
    assert!(runs[1]["error"].is_null());
    assert_eq!(runs[2]["error"], "This run didn't complete.");
}

/// Under `--may-change`, pausing, resuming and requesting runs need `agents:`; the status stays
/// readable.
#[test]
fn tessera_writes_need_the_agents_scope_under_may_change() {
    let (_home, vault, settings, cache) = tessera_vault();
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily", "planner:"]);
    // Pauses last, so one that got through would still show below.
    for (tool, args) in [
        ("resume_agents", json!({})),
        ("resume_agent", json!({ "name": "digest" })),
        ("pause_agents", json!({})),
        ("pause_agent", json!({ "name": "digest" })),
        ("run_agent", json!({ "name": "digest" })),
    ] {
        let (err, refused) = c.call(tool, args);
        assert!(err, "{tool}: {refused}");
        assert_eq!(refused["code"], "denied", "{tool}");
        let message = refused["message"].as_str().unwrap();
        assert!(message.contains("`agents:`"), "{tool}: {message}");
        assert!(message.contains("Tell the person"), "{tool}: {message}");
    }
    let (err, status) = c.call("get_tessera_status", json!({}));
    assert!(!err, "{status}");
    // Nothing was written.
    let store = tessera_store(&vault, &settings);
    let cfg = store.tessera().unwrap();
    assert!(!cfg.paused && cfg.paused_agents.is_empty());
    assert!(store.run_requests().unwrap().is_empty());
    drop(c);

    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily", "agents:"]);
    for (tool, args) in [
        ("pause_agents", json!({})),
        ("resume_agents", json!({})),
        ("pause_agent", json!({ "name": "digest" })),
        ("resume_agent", json!({ "name": "digest" })),
        ("run_agent", json!({ "name": "digest" })),
    ] {
        let (err, result) = c.call(tool, args);
        assert!(!err, "{tool}: {result}");
    }
}

/// A workflow run's server stamps its run on the history of every note it changes, including notes
/// `append_to_file` and `edit_file` create, so the app continues the run's chain from them.
#[test]
fn a_workflow_runs_changes_carry_its_run_in_the_history() {
    let (_home, vault, settings, cache) = tessera_vault();
    let mut c = Client::start_env(
        Some(&vault),
        &settings,
        &cache,
        &["Daily"],
        &[("MOSAIC_TESSERA_RUN", "42")],
    );
    for (tool, path) in [
        ("append_to_file", "Daily/Tomorrow.md"),
        ("edit_file", "Daily/Next.md"),
    ] {
        let (err, result) = c.call(tool, json!({ "path": path, "content": "- open question" }));
        assert!(!err, "{tool}: {result}");
    }
    drop(c);
    let mut c = Client::start_env(Some(&vault), &settings, &cache, &["Daily"], &[]);
    let (err, result) = c.call(
        "append_to_file",
        json!({ "path": "Daily/Outside.md", "content": "x" }),
    );
    assert!(!err, "{result}");
    drop(c);
    let history = mosaic_core::history::History::open_in(&vault, &settings, Some(&cache)).unwrap();
    for (path, run) in [
        ("Daily/Tomorrow.md", Some(42)),
        ("Daily/Next.md", Some(42)),
        ("Daily/Outside.md", None),
    ] {
        let versions = history.list(path, 5).unwrap();
        assert_eq!(versions[0].action, "created", "{path}");
        assert_eq!(versions[0].run, run, "{path}");
    }
}

/// A server started for a workflow run (`MOSAIC_TESSERA_RUN`) requests runs one step deeper in that
/// run's chain, refuses them past the limit, and ignores any parent given as an argument.
#[test]
fn run_agent_continues_the_chain_of_the_run_in_the_environment() {
    let (_home, vault, settings, cache) = tessera_vault();
    let store = tessera_store(&vault, &settings);
    let run = |id: u64, depth: u8| -> mosaic_core::settings::AgentRun {
        serde_json::from_value(json!({
            "id": id, "agent": "digest", "title": "Digest", "started": 1,
            "finished": null, "late": false, "status": "running", "answer": "",
            "error": null, "proposals": 0, "chain_id": "event-1", "chain_depth": depth,
        }))
        .unwrap()
    };
    store
        .update_tessera(|cfg| {
            cfg.max_chain_depth = 3;
            cfg.runs = vec![run(1, 0), run(8, 1), run(9, 3)];
        })
        .unwrap();

    let mut c = Client::start_env(
        Some(&vault),
        &settings,
        &cache,
        &["agents:"],
        &[("MOSAIC_TESSERA_RUN", "8")],
    );
    // The argument (run 1, depth 0) is ignored: the chain is run 8's, one step deeper.
    let (err, requested) = c.call("run_agent", json!({ "name": "digest", "parent_run": 1 }));
    assert!(!err, "{requested}");
    assert_eq!(requested["chain"], json!({ "id": "event-1", "depth": 2 }));
    assert_eq!(store.run_requests().unwrap()[0].parent_run, Some(8));
    drop(c);

    // Run 9 is already at the limit: one deeper is refused, with the depth and the maximum.
    let mut c = Client::start_env(
        Some(&vault),
        &settings,
        &cache,
        &["agents:"],
        &[("MOSAIC_TESSERA_RUN", "9")],
    );
    let (err, refused) = c.call("run_agent", json!({ "name": "digest" }));
    assert!(err, "{refused}");
    let message = refused["message"].as_str().unwrap();
    assert!(message.contains("depth 4 (maximum 3)"), "{message}");
    drop(c);

    // A value that isn't a run id is refused, never treated as a fresh chain.
    let mut c = Client::start_env(
        Some(&vault),
        &settings,
        &cache,
        &["agents:"],
        &[("MOSAIC_TESSERA_RUN", "nine")],
    );
    let (err, refused) = c.call("run_agent", json!({ "name": "digest" }));
    assert!(err, "{refused}");
    assert_eq!(store.run_requests().unwrap().len(), 1);
}

#[test]
fn without_any_vault_it_connects_and_picks_up_the_first_one_opened() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    std::fs::write(vault.join("Zebra.md"), "# Zebra\n\nstripes").unwrap();
    let settings = home.path().join("settings");
    // Never opened a vault in the app (no settings.json): the handshake still succeeds.
    let mut c = Client::start_with(None, &settings, &home.path().join("cache"));
    let tools = c.request("tools/list", json!({}));
    assert_eq!(
        tools["result"]["tools"].as_array().unwrap().len(),
        readme_tools().len()
    );
    let resources = c.request("resources/list", json!({}));
    assert_eq!(resources["result"]["resources"], json!([]));
    let (err, msg) = c.call("list_files", json!({}));
    assert!(err);
    assert_eq!(msg["code"], "no_vault");
    assert!(
        msg["message"]
            .as_str()
            .unwrap()
            .contains("open (or create) a vault")
    );
    let (err, _) = c.call("vault_guide", json!({}));
    assert!(!err, "the guide needs no vault");
    assert!(c.notifications.is_empty());

    // The human opens a vault in the app: the next call works, indexed, without a restart,
    // and the client learns that resources and prompts appeared.
    open_in_app(&settings, &vault);
    let (err, hits) = c.call("search", json!({ "query": "zebra" }));
    assert!(!err, "{hits}");
    assert_eq!(hits[0]["path"], "Zebra.md", "{hits}");
    assert_eq!(
        c.notifications,
        [
            "notifications/resources/list_changed",
            "notifications/prompts/list_changed"
        ]
    );
    let resources = c.request("resources/list", json!({}));
    assert_eq!(resources["result"]["resources"][0]["name"], "Zebra.md");
    c.call("list_files", json!({}));
    assert_eq!(c.notifications.len(), 2, "told only once");
}

#[test]
fn a_pinned_vault_that_moved_still_connects_and_never_uses_the_apps_vault() {
    let home = tempfile::tempdir().unwrap();
    let (moved, app) = (home.path().join("Moved"), home.path().join("App"));
    std::fs::create_dir_all(&app).unwrap();
    let settings = home.path().join("settings");
    open_in_app(&settings, &app);
    let mut c = Client::start_with(Some(&moved), &settings, &home.path().join("cache"));
    let (err, msg) = c.call("create_file", json!({ "path": "New.md", "content": "hi" }));
    assert!(err);
    assert_eq!(msg["code"], "no_vault");
    assert!(msg["message"].as_str().unwrap().contains("Moved"), "{msg}");
    assert!(
        !app.join("New.md").exists(),
        "never falls back to the app's vault"
    );

    // The pinned folder comes back (a drive is mounted again): it's used from the next call.
    std::fs::create_dir_all(&moved).unwrap();
    let (err, _) = c.call("create_file", json!({ "path": "New.md", "content": "hi" }));
    assert!(!err);
    assert!(moved.join("New.md").exists());
    assert!(!app.join("New.md").exists());
}

#[test]
fn a_pinned_vault_warns_when_the_app_shows_another() {
    let home = tempfile::tempdir().unwrap();
    let (pinned, other) = (home.path().join("Pinned"), home.path().join("Other"));
    std::fs::create_dir_all(&pinned).unwrap();
    std::fs::create_dir_all(&other).unwrap();
    let settings = home.path().join("settings");
    open_in_app(&settings, &other);
    let mut c = Client::start_with(Some(&pinned), &settings, &home.path().join("cache"));
    let (_, guide) = c.call("vault_guide", json!({}));
    let guide = guide.as_str().unwrap();
    assert!(
        guide.starts_with("Note: this server is pinned"),
        "{}",
        &guide[..200]
    );
    assert!(guide.contains("Other"));
}

#[test]
fn agent_changes_are_kept_and_can_be_restored() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (_, read) = c.call("read_file", json!({ "path": "Ideas.md" }));
    let original = read["content"].as_str().unwrap().to_string();
    let (err, _) = c.call(
        "edit_file",
        json!({ "path": "Ideas.md", "content": "replaced by mistake" }),
    );
    assert!(!err);
    let (_, hist) = c.call("file_history", json!({ "path": "Ideas.md" }));
    let hist = hist.as_array().unwrap();
    assert_eq!(hist[0]["action"], "edited");
    assert_eq!(hist[0]["source"], "agent");
    assert_eq!(
        hist[0]["actor"], "test",
        "the MCP client's name is recorded"
    );
    assert_eq!(hist[1]["action"], "before");
    let (err, _) = c.call(
        "restore_version",
        json!({ "path": "Ideas.md", "id": hist[1]["id"] }),
    );
    assert!(!err);
    assert_eq!(
        std::fs::read_to_string(dir.path().join("Ideas.md")).unwrap(),
        original
    );
}

#[test]
fn render_returns_a_picture_of_a_canvas() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let canvas = json!({ "nodes": [
        { "id": "a", "type": "text", "text": "Start", "shape": "pill", "x": 0, "y": 0, "width": 160, "height": 60 },
        { "id": "b", "type": "text", "text": "DB", "shape": "cylinder", "icon": "database", "x": 300, "y": 0, "width": 150, "height": 130 }
    ], "edges": [{ "id": "e", "fromNode": "a", "toNode": "b", "label": "saves" }] });
    let (err, _) = c.call(
        "create_file",
        json!({ "path": "Flow.canvas", "content": canvas.to_string() }),
    );
    assert!(!err);
    let res = c.request(
        "tools/call",
        json!({ "name": "render", "arguments": { "path": "Flow.canvas" } }),
    );
    let block = &res["result"]["content"][0];
    assert_eq!(block["type"], "image");
    assert_eq!(block["mimeType"], "image/png");
    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD
        .decode(block["data"].as_str().unwrap())
        .unwrap();
    assert_eq!(&png[1..4], b"PNG");

    let (err, payload) = c.call("render", json!({ "path": "Home.md" }));
    assert!(err);
    assert!(
        payload["message"]
            .as_str()
            .unwrap()
            .contains("draws canvases"),
        "{payload}"
    );

    // An SVG image is drawn too; an <image> in it that names a file on disk is not loaded.
    std::fs::write(
        dir.path().join("Logo.svg"),
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#e5484d"/><image href="/etc/hosts" width="8" height="8"/></svg>"##,
    )
    .unwrap();
    let res = c.request(
        "tools/call",
        json!({ "name": "render", "arguments": { "path": "Logo.svg" } }),
    );
    assert_eq!(res["result"]["content"][0]["type"], "image", "{res}");

    // Pasted terminal output (a colour escape, a form feed) in a card still draws.
    let pasted = json!({ "nodes": [
        { "id": "a", "type": "text", "text": "\u{1b}[31mFAIL\u{1b}[0m\u{c}next", "x": 0, "y": 0, "width": 200, "height": 80 }
    ] });
    std::fs::write(dir.path().join("Log.canvas"), pasted.to_string()).unwrap();
    let res = c.request(
        "tools/call",
        json!({ "name": "render", "arguments": { "path": "Log.canvas" } }),
    );
    assert_eq!(res["result"]["content"][0]["type"], "image", "{res}");

    // A broken SVG says why, not only that it isn't valid.
    std::fs::write(
        dir.path().join("Broken.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect></svg>"#,
    )
    .unwrap();
    let (err, payload) = c.call("render", json!({ "path": "Broken.svg" }));
    assert!(err);
    let message = payload["message"].as_str().unwrap();
    assert!(
        message.starts_with("the drawing isn't valid SVG: "),
        "{payload}"
    );
}

#[test]
fn folder_permissions_hide_and_protect_folders_from_agents() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("Private/Secret.md"), "zebra password").unwrap();
    std::fs::create_dir_all(root.join("Archive")).unwrap();
    std::fs::write(root.join("Archive/Old.md"), "See [[Ideas]]").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let rules = json!({
        "agent_rules": { root.to_str().unwrap(): [
            { "path": "Private", "access": "hidden" },
            { "path": "Archive", "access": "read-only" }
        ] },
        "bookmarks": { root.to_str().unwrap(): ["Private/Secret.md", "Archive/Old.md"] }
    });
    std::fs::write(settings.join("settings.json"), rules.to_string()).unwrap();
    let mut c = Client::start(&root);

    // Bookmarks on hidden paths aren't listed, and adding or removing one says "not found".
    let (_, marks) = c.call("list_bookmarks", json!({}));
    assert_eq!(marks, json!([{ "path": "Archive/Old.md", "exists": true }]));
    for tool in ["add_bookmark", "remove_bookmark"] {
        for path in ["Private/Secret.md", "Private/Nope.md"] {
            let (err, payload) = c.call(tool, json!({ "path": path }));
            assert!(err, "{tool} {path}");
            assert_eq!(payload["code"], "not_found", "{tool} {path}: {payload}");
        }
    }

    // Hidden: invisible everywhere, and reading it says "not found".
    let (_, files) = c.call("list_files", json!({}));
    assert!(!files.to_string().contains("Private"), "{files}");
    let (_, hits) = c.call("search", json!({ "query": "zebra" }));
    assert_eq!(hits, json!([]));
    let (err, payload) = c.call("read_file", json!({ "path": "Private/Secret.md" }));
    assert!(err);
    assert_eq!(payload["code"], "not_found");
    std::fs::write(
        root.join("Private/Plan.svg"),
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>"#,
    )
    .unwrap();
    let (err, payload) = c.call("render", json!({ "path": "Private/Plan.svg" }));
    assert!(err);
    assert_eq!(payload["code"], "not_found");

    // Read-only: readable, but not changeable.
    let (err, _) = c.call("read_file", json!({ "path": "Archive/Old.md" }));
    assert!(!err);
    let (err, payload) = c.call(
        "append_to_file",
        json!({ "path": "Archive/Old.md", "content": "x" }),
    );
    assert!(err);
    assert_eq!(payload["code"], "denied");
    let (err, payload) = c.call("delete_file", json!({ "path": "Archive" }));
    assert!(err);
    assert_eq!(payload["code"], "denied");

    // Moving a file would rewrite the link in the read-only note: refused, nothing moves.
    let (err, payload) = c.call(
        "rename",
        json!({ "from": "Ideas.md", "to": "Notes/Ideas.md" }),
    );
    assert!(err);
    assert_eq!(payload["code"], "denied");
    assert!(
        payload["message"]
            .as_str()
            .unwrap()
            .contains("Archive/Old.md")
    );
    assert!(root.join("Ideas.md").exists());
}

#[test]
fn folder_rules_hold_under_another_spelling_of_the_path() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("Private/Secret.md"), "salary: 1").unwrap();
    std::fs::write(root.join("Note.md"), "hi").unwrap();
    std::fs::create_dir_all(root.join("Projects")).unwrap();
    std::fs::write(root.join("Projects/x.md"), "# X\n").unwrap();
    // "Café" in NFC (é = U+00E9).
    std::fs::create_dir_all(root.join("Caf\u{e9}")).unwrap();
    std::fs::write(root.join("Caf\u{e9}/Menu.md"), "soup").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let rules = json!({ "agent_rules": { root.to_str().unwrap(): [
        { "path": "Private", "access": "hidden" },
        { "path": "Note.md", "access": "read-only" },
        { "path": "Projects", "access": "review" },
        { "path": "Caf\u{e9}", "access": "hidden" }
    ] } });
    std::fs::write(settings.join("settings.json"), rules.to_string()).unwrap();
    let mut c = Client::start(&root);

    // Read: lower case and NFD ("e" + U+0301) still read as not found.
    for path in [
        "private/secret.md",
        "PRIVATE/Secret.md",
        "Cafe\u{301}/Menu.md",
    ] {
        let (err, payload) = c.call("read_file", json!({ "path": path }));
        assert!(err, "{path}: {payload}");
        assert_eq!(payload["code"], "not_found", "{path}");
    }
    // Write: a read-only file stays read-only under another case.
    let (err, payload) = c.call(
        "patch_file",
        json!({ "path": "note.md", "find": "hi", "replace": "bye" }),
    );
    assert!(err, "{payload}");
    assert_eq!(std::fs::read_to_string(root.join("Note.md")).unwrap(), "hi");
    let (err, _) = c.call(
        "create_file",
        json!({ "path": "private/New.md", "content": "x" }),
    );
    assert!(err);
    // Rename: can't move a hidden file out, or a file into a hidden folder.
    let (err, _) = c.call(
        "rename",
        json!({ "from": "private/secret.md", "to": "Leak.md" }),
    );
    assert!(err);
    assert!(root.join("Private/Secret.md").exists());
    let (err, _) = c.call(
        "rename",
        json!({ "from": "Ideas.md", "to": "PRIVATE/Ideas.md" }),
    );
    assert!(err);
    assert!(root.join("Ideas.md").exists());
    // Review: a change under another case becomes a proposal, not a direct write.
    let (err, w) = c.call(
        "append_to_file",
        json!({ "path": "projects/x.md", "content": "- y\n" }),
    );
    assert!(!err, "{w}");
    assert!(w["review"].is_i64(), "{w}");
    assert_eq!(
        std::fs::read_to_string(root.join("Projects/x.md")).unwrap(),
        "# X\n"
    );
}

#[test]
fn unreadable_settings_pause_agent_access_instead_of_dropping_the_rules() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("Private/Secret.md"), "zebra password").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    // Half-written: the rules can't be known, so nothing may be read or changed.
    let rules = json!({ "agent_rules": { root.to_str().unwrap(): [
        { "path": "Private", "access": "hidden" }
    ] } })
    .to_string();
    std::fs::write(settings.join("settings.json"), &rules[..rules.len() - 8]).unwrap();
    let mut c = Client::start(&root);

    for (tool, args) in [
        ("read_file", json!({ "path": "Private/Secret.md" })),
        ("search", json!({ "query": "zebra" })),
        ("list_files", json!({})),
        (
            "append_to_file",
            json!({ "path": "Ideas.md", "content": "x" }),
        ),
    ] {
        let (err, payload) = c.call(tool, args);
        assert!(err, "{tool}: {payload}");
        assert_eq!(payload["code"], "denied", "{tool}: {payload}");
    }
}

#[test]
fn agents_move_several_files_and_add_images() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, moved) = c.call(
        "move_files",
        json!({ "paths": ["Ideas.md", "Home.md"], "folder": "Notes" }),
    );
    assert!(!err, "{moved}");
    assert_eq!(moved.as_array().unwrap().len(), 2);
    assert!(
        dir.path().join("Notes/Ideas.md").exists() && dir.path().join("Notes/Home.md").exists()
    );
    // A taken destination: nothing moves.
    std::fs::write(dir.path().join("Taken.md"), "x").unwrap();
    std::fs::create_dir_all(dir.path().join("Box")).unwrap();
    std::fs::write(dir.path().join("Box/Taken.md"), "y").unwrap();
    let (err, payload) = c.call(
        "move_files",
        json!({ "paths": ["Notes/Ideas.md", "Taken.md"], "folder": "Box" }),
    );
    assert!(err);
    assert_eq!(payload["code"], "already_exists");
    assert!(dir.path().join("Notes/Ideas.md").exists());

    use base64::Engine;
    let png = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nfake");
    let (err, w) = c.call(
        "import_file",
        json!({ "path": "Attachments/pic.png", "data": png }),
    );
    assert!(!err, "{w}");
    let (_, w2) = c.call(
        "import_file",
        json!({ "path": "Attachments/pic.png", "data": png }),
    );
    assert_eq!(w2["path"], "Attachments/pic 1.png", "never overwrites");
    let (err, payload) = c.call(
        "import_file",
        json!({ "path": "x.png", "data": "not base64!!" }),
    );
    assert!(err);
    assert_eq!(payload["code"], "invalid");
}

#[test]
fn notes_are_resources() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let list = c.request("resources/list", json!({}));
    let resources = list["result"]["resources"].as_array().unwrap();
    let home = resources
        .iter()
        .find(|r| r["name"] == "Home.md")
        .expect("Home.md is listed");
    assert_eq!(home["uri"], "mosaic:///Home.md");
    assert_eq!(home["mimeType"], "text/markdown");
    let read = c.request("resources/read", json!({ "uri": "mosaic:///Home.md" }));
    assert!(
        read["result"]["contents"][0]["text"]
            .as_str()
            .unwrap()
            .contains("Home")
    );
}

#[test]
fn query_finds_notes_by_frontmatter_tags_and_links() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    for (path, status) in [
        ("Projects/Alpha.md", "active"),
        ("Projects/Beta.md", "paused"),
    ] {
        let content = format!("---\nstatus: {status}\npriority: 3\n---\nSee [[Ideas]].\n");
        let (err, _) = c.call("create_file", json!({ "path": path, "content": content }));
        assert!(!err);
    }
    let (err, r) = c.call("query", json!({ "query": "status=active links-to:Ideas" }));
    assert!(!err, "{r}");
    assert_eq!(r["total"], 1);
    assert_eq!(r["rows"][0]["path"], "Projects/Alpha.md");
    assert_eq!(r["rows"][0]["props"]["priority"], 3);
    assert_eq!(r["columns"], json!(["status"]));
    let (err, r) = c.call("query", json!({ "query": "folder:Projects sort:-status" }));
    assert!(!err);
    assert_eq!(r["rows"][0]["path"], "Projects/Beta.md");
    let (err, r) = c.call("query", json!({ "query": "limit:lots" }));
    assert!(err);
    assert_eq!(r["code"], "invalid");
}

#[test]
fn changes_in_a_reviewed_folder_become_proposals() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Drafts")).unwrap();
    std::fs::write(root.join("Drafts/Plan.md"), "# Plan\n").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let rules = json!({ "agent_rules": { root.to_str().unwrap(): [
        { "path": "Drafts", "access": "review" }
    ] } });
    std::fs::write(settings.join("settings.json"), rules.to_string()).unwrap();
    let mut c = Client::start(&root);

    let (err, w) = c.call(
        "append_to_file",
        json!({ "path": "Drafts/Plan.md", "content": "- step one\n" }),
    );
    assert!(!err, "{w}");
    let id = w["review"].as_i64().expect("a proposal id");
    assert!(
        w["note"]
            .as_str()
            .unwrap()
            .contains("Proposed, not applied")
    );
    // The file is untouched; the agent's reads see its proposal.
    assert_eq!(
        std::fs::read_to_string(root.join("Drafts/Plan.md")).unwrap(),
        "# Plan\n"
    );
    let (_, f) = c.call("read_file", json!({ "path": "Drafts/Plan.md" }));
    assert_eq!(f["content"], "# Plan\n- step one\n");
    assert_eq!(f["review"], id);
    let (_, list) = c.call("list_proposals", json!({}));
    assert_eq!(list[0]["status"], "pending");
    assert_eq!(list[0]["actor"], "test");
    // Agents can't accept their own changes; they can take them back.
    let (err, _) = c.call("withdraw_proposal", json!({ "id": id }));
    assert!(!err);
    let (_, list) = c.call("list_proposals", json!({}));
    assert_eq!(list[0]["status"], "withdrawn");
    // A deletion, rename and binary addition are proposed too.
    let (err, d) = c.call("delete_file", json!({ "path": "Drafts/Plan.md" }));
    assert!(!err && d["review"].is_i64(), "{d}");
    assert!(root.join("Drafts/Plan.md").exists());
    // A rename can't be stacked on the pending deletion (one would replace the other).
    let (err, m) = c.call(
        "rename",
        json!({ "from": "Drafts/Plan.md", "to": "Plan.md" }),
    );
    assert!(err, "{m}");
    let (err, _) = c.call("withdraw_proposal", json!({ "id": d["review"] }));
    assert!(!err);
    let (err, m) = c.call(
        "rename",
        json!({ "from": "Drafts/Plan.md", "to": "Plan.md" }),
    );
    assert!(!err, "{m}");
    assert!(m["review"].is_i64());
    assert!(root.join("Drafts/Plan.md").exists());
    let (err, image) = c.call(
        "import_file",
        json!({ "path": "Drafts/pic.png", "data": "cG5n" }),
    );
    assert!(!err, "{image}");
    assert!(image["review"].is_i64());
    assert!(
        image["note"].as_str().unwrap().contains("Proposed"),
        "{image}"
    );
    assert!(!root.join("Drafts/pic.png").exists());
}

#[test]
fn agents_are_prompts_and_days_carry_over() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let definition = "---\ndescription: Sum up the week\nschedule: fri 17:00\n---\nRead this week's daily notes.\n";
    // An agent's workflow definition is proposed for the person's review, never written.
    let (err, w) = c.call(
        "create_file",
        json!({ "path": "Agents/Weekly review.md", "content": definition }),
    );
    assert!(!err && w["review"].is_i64(), "{w}");
    assert!(!dir.path().join("Agents/Weekly review.md").exists());
    // The person's own.
    std::fs::create_dir_all(dir.path().join("Agents")).unwrap();
    std::fs::write(dir.path().join("Agents/Weekly review.md"), definition).unwrap();
    let (err, list) = c.call("list_agents", json!({}));
    assert!(!err, "{list}");
    assert_eq!(list[0]["name"], "weekly-review");
    assert_eq!(list[0]["schedule"], "fri 17:00");
    // The agent is a prompt (a slash command in Claude Code).
    let prompts = c.request("prompts/list", json!({}));
    let p = &prompts["result"]["prompts"][0];
    assert_eq!(
        (p["name"].as_str(), p["description"].as_str()),
        (Some("weekly-review"), Some("Sum up the week"))
    );
    let got = c.request(
        "prompts/get",
        json!({ "name": "weekly-review", "arguments": { "request": "only project Site" } }),
    );
    let text = got["result"]["messages"][0]["content"]["text"]
        .as_str()
        .unwrap();
    assert!(
        text.contains("Act as the agent \"Weekly review\"")
            && text.contains("Read this week's daily notes.")
            && text.contains("only project Site")
    );
    let missing = c.request("prompts/get", json!({ "name": "nope" }));
    assert!(missing["error"].is_object());

    // Days and carry-over.
    for (path, content) in [
        (
            "Daily/2026-10-02.md",
            "- [x] Done\n- [ ] Report\n    - [ ] Draft\n",
        ),
        ("Projects/Site.md", "- [ ] Copy 📅 2026-10-03\n"),
    ] {
        assert!(
            !c.call("create_file", json!({ "path": path, "content": content }))
                .0
        );
    }
    let (err, d) = c.call(
        "tasks_by_day",
        json!({ "from": "2026-10-02", "to": "2026-10-03" }),
    );
    assert!(!err, "{d}");
    assert_eq!(d["days"][0]["tasks"].as_array().unwrap().len(), 3);
    assert_eq!(d["days"][1]["tasks"][0]["daily"], false);
    let (err, r) = c.call("carry_over", json!({ "day": "2026-10-03" }));
    assert!(!err, "{r}");
    assert_eq!(
        (r["moved"].as_u64(), r["to"].as_str()),
        (Some(2), Some("Daily/2026-10-03.md"))
    );
}

/// The app's "Test connection" runs this probe against the bundled command, with a GUI-like
/// environment (no terminal PATH).
#[test]
fn the_connection_test_reports_a_working_server_with_and_without_a_vault() {
    use mosaic_core::mcp_setup::probe;
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("Vault");
    std::fs::create_dir_all(&vault).unwrap();
    let settings = home.path().join("settings");
    let env = [
        (
            "MOSAIC_SETTINGS_DIR".to_string(),
            settings.display().to_string(),
        ),
        (
            "MOSAIC_CACHE_DIR".to_string(),
            home.path().join("cache").display().to_string(),
        ),
    ];
    let bin = std::path::Path::new(env!("CARGO_BIN_EXE_mosaic"));
    let timeout = std::time::Duration::from_secs(30);

    let r = probe(bin, &["mcp".into()], &env, timeout);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.tools as usize, readme_tools().len());
    assert_eq!(r.server_version.as_deref(), Some(env!("CARGO_PKG_VERSION")));
    assert!(r.no_vault.unwrap().contains("No Mosaic vault is open"));

    open_in_app(&settings, &vault);
    let r = probe(bin, &["mcp".into()], &env, timeout);
    assert!(r.ok, "{r:?}");
    assert_eq!(r.no_vault, None);
    assert_eq!(r.error, None);
}

// MCP coverage: docs/MCP_COVERAGE.md maps every Tauri command to an MCP tool, a planned slice or
// an exclusion. These tests keep that file, the README's tool list and the server in step.

fn repo_file(rel: &str) -> String {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(rel);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

/// The text between `<!-- {name}:start -->` and `<!-- {name}:end -->`.
fn marked<'a>(text: &'a str, name: &str, file: &str) -> &'a str {
    let (start, end) = (
        format!("<!-- {name}:start -->"),
        format!("<!-- {name}:end -->"),
    );
    let from = text
        .find(&start)
        .unwrap_or_else(|| panic!("{file} has no {start}"))
        + start.len();
    let to = from
        + text[from..]
            .find(&end)
            .unwrap_or_else(|| panic!("{file} has no {end}"));
    &text[from..to]
}

/// The contents of every `code span` in Markdown text.
fn code_spans(text: &str) -> Vec<&str> {
    text.split('`').skip(1).step_by(2).collect()
}

fn tool_names() -> std::collections::BTreeSet<String> {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let tools = c.request("tools/list", json!({}));
    tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_string())
        .collect()
}

/// The commands `src-tauri/src/lib.rs` registers (every `collect_commands![…]` and
/// `generate_handler![…]`), by the name the UI invokes: the fn name without its module path.
fn tauri_commands() -> Vec<String> {
    let src = repo_file("src-tauri/src/lib.rs");
    let mut commands = Vec::new();
    for mac in ["collect_commands![", "generate_handler!["] {
        for (at, _) in src.match_indices(mac) {
            // The macro body, up to its matching `]`.
            let mut depth = 1;
            let body: String = src[at + mac.len()..]
                .chars()
                .take_while(|&ch| {
                    depth += match ch {
                        '[' => 1,
                        ']' => -1,
                        _ => 0,
                    };
                    depth > 0
                })
                .collect();
            // Drop `//` comments, then `#[…]` attributes.
            let body: String = body
                .lines()
                .map(|l| l.split("//").next().unwrap())
                .collect::<Vec<_>>()
                .join("\n");
            let mut plain = String::new();
            let mut rest = body.as_str();
            while let Some(i) = rest.find("#[") {
                plain.push_str(&rest[..i]);
                let mut depth = 0;
                let end = rest[i + 1..]
                    .char_indices()
                    .find(|&(_, ch)| {
                        depth += match ch {
                            '[' => 1,
                            ']' => -1,
                            _ => 0,
                        };
                        depth == 0
                    })
                    .map(|(j, _)| i + 1 + j + 1)
                    .expect("unclosed attribute");
                rest = &rest[end..];
            }
            plain.push_str(rest);
            for entry in plain.split(',').map(str::trim).filter(|e| !e.is_empty()) {
                // A command that is generic over the runtime (so its handler runs on Tauri's test
                // runtime too) is registered for the app's own: `module::name::<tauri::Wry>`.
                let path = entry.strip_suffix("::<tauri::Wry>").unwrap_or(entry);
                let name = path.rsplit("::").next().unwrap();
                assert!(
                    name.chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == '_'),
                    "unexpected entry {entry:?} in {mac}…] of src-tauri/src/lib.rs"
                );
                commands.push(name.to_string());
            }
        }
    }
    assert!(
        commands.len() > 100,
        "found only {} Tauri commands in src-tauri/src/lib.rs; has the registration moved?",
        commands.len()
    );
    commands
}

#[test]
fn tauri_commands_are_covered_by_mcp() {
    const DOC: &str = "docs/MCP_COVERAGE.md";
    const SLICES: [&str; 6] = ["M2", "M3", "M4", "M5", "M6", "M7"];
    /// Never MCP tools, whatever later slices do (see the doc's Exclusions).
    const HARD: [&str; 5] = [
        "accept_proposal",
        "reject_proposal",
        "set_agent_rules",
        "tessera_set_max_chain_depth",
        "backup_create",
    ];
    let doc = repo_file(DOC);
    let tools = tool_names();
    let commands = tauri_commands();
    let mut problems = Vec::new();

    let mut rows = std::collections::BTreeMap::new();
    let mut named_tools = std::collections::BTreeSet::new();
    for line in marked(&doc, "inventory", DOC).lines().map(str::trim) {
        if !line.starts_with('|') || line.starts_with("|---") || line.starts_with("| Tauri command")
        {
            continue;
        }
        let cells: Vec<&str> = line.trim_matches('|').split('|').map(str::trim).collect();
        let (command, status) = match (cells.first(), cells.get(1)) {
            (Some(c), Some(s)) if c.len() > 2 && c.starts_with('`') && c.ends_with('`') => {
                (&c[1..c.len() - 1], *s)
            }
            _ => {
                problems.push(format!("{DOC}: can't read inventory row {line:?}"));
                continue;
            }
        };
        if rows
            .insert(command.to_string(), status.to_string())
            .is_some()
        {
            problems.push(format!("{DOC}: `{command}` has two rows"));
        }
        if let Some(slice) = status.strip_prefix("planned (") {
            if !SLICES.contains(&slice.trim_end_matches(')')) || !slice.ends_with(')') {
                problems.push(format!(
                    "{DOC}: `{command}` is {status:?}; the slice must be one of {SLICES:?}"
                ));
            }
        } else if let Some(reason) = status.strip_prefix("excluded (") {
            if !reason.ends_with(')') || reason.trim_end_matches(')').trim().is_empty() {
                problems.push(format!("{DOC}: `{command}` is excluded without a reason"));
            }
        } else {
            let covered = code_spans(status);
            let rest: String = status.split('`').step_by(2).collect();
            if covered.is_empty() || rest.chars().any(|ch| ch != ',' && ch != ' ') {
                problems.push(format!(
                    "{DOC}: `{command}`'s MCP cell {status:?} must be `tool`[, `tool`], \
                     planned (M<n>) or excluded (reason)"
                ));
            }
            for tool in covered {
                if !tools.contains(tool) {
                    problems.push(format!(
                        "{DOC}: `{command}` is covered by `{tool}`, which the MCP server doesn't have"
                    ));
                }
                named_tools.insert(tool.to_string());
            }
        }
    }

    let mut seen = std::collections::BTreeSet::new();
    for command in &commands {
        if !seen.insert(command) {
            problems.push(format!("src-tauri/src/lib.rs registers `{command}` twice"));
        }
        if !rows.contains_key(command) {
            problems.push(format!(
                "Tauri command `{command}` has no row in {DOC}: map it to an MCP tool, \
                 planned (M<n>) or excluded (reason)"
            ));
        }
    }
    for command in rows.keys() {
        if !seen.contains(command) {
            problems.push(format!(
                "{DOC} lists `{command}`, which src-tauri/src/lib.rs doesn't register"
            ));
        }
    }
    for command in HARD {
        if !rows
            .get(command)
            .is_some_and(|s| s.starts_with("excluded (hard:"))
        {
            problems.push(format!(
                "`{command}` must stay a hard exclusion in {DOC}: `excluded (hard: …)`"
            ));
        }
    }

    for line in marked(&doc, "mcp-only", DOC).lines() {
        if let Some(tool) = code_spans(line).first() {
            if !tools.contains(*tool) {
                problems.push(format!(
                    "{DOC} lists MCP-only tool `{tool}`, which the server doesn't have"
                ));
            }
            named_tools.insert(tool.to_string());
        }
    }
    for tool in &tools {
        if !named_tools.contains(tool) {
            problems.push(format!(
                "MCP tool `{tool}` isn't in {DOC}: name it in the inventory or the MCP-only list"
            ));
        }
    }

    assert!(problems.is_empty(), "{}", problems.join("\n"));
}

/// The tools README.md lists. `readme_lists_every_mcp_tool` keeps it equal to the server's, so
/// tests that need the tool count read it here instead of repeating a number.
fn readme_tools() -> std::collections::BTreeSet<String> {
    let readme = repo_file("README.md");
    code_spans(marked(&readme, "mcp-tools", "README.md"))
        .into_iter()
        .map(String::from)
        .collect()
}

#[test]
fn readme_lists_every_mcp_tool() {
    let listed = readme_tools();
    let tools = tool_names();
    let missing: Vec<_> = tools.difference(&listed).collect();
    let stale: Vec<_> = listed.difference(&tools).collect();
    assert!(
        missing.is_empty() && stale.is_empty(),
        "README.md's MCP tool list is out of date: add {missing:?}, remove {stale:?}"
    );
}

/// A vault in a temp dir with these files, and its canonical root (folder rules match it).
fn vault_with(files: &[(&str, &str)]) -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    for (p, c) in files {
        let full = root.join(p);
        std::fs::create_dir_all(full.parent().unwrap()).unwrap();
        std::fs::write(full, c).unwrap();
    }
    (dir, root)
}

/// Writes the agent folder rules for `root` where `Client::start`'s server reads them: settings.json
/// for a vault not used yet, else the vault's own state (`vaults/<id>/rules.json`), which wins.
fn agent_rules(root: &std::path::Path, rules: Value) {
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let config = json!({ "agent_rules": { root.to_str().unwrap(): rules } });
    std::fs::write(settings.join("settings.json"), config.to_string()).unwrap();
    if let Ok(vaults) = std::fs::read_dir(settings.join("vaults")) {
        for state in vaults {
            std::fs::write(state.unwrap().path().join("rules.json"), rules.to_string()).unwrap();
        }
    }
}

/// The `query task:all` row of the task whose text contains `text`.
fn task_row(c: &mut Client, text: &str) -> Value {
    let (err, q) = c.call("query", json!({ "query": "task:all" }));
    assert!(!err, "{q}");
    q["rows"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["task"]["text"].as_str().unwrap().contains(text))
        .cloned()
        .unwrap_or_else(|| panic!("no task {text}: {q}"))
}

fn read(root: &std::path::Path, p: &str) -> String {
    std::fs::read_to_string(root.join(p)).unwrap()
}

#[test]
fn links_index_and_task_tools_work_end_to_end() {
    let (_dir, root) = vault_with(&[
        ("Home.md", "---\naliases: [Start]\n---\n# Home\n"),
        ("Ideas.md", "Mention Home here.\n"),
        ("Tasks.md", "- [ ] Write report\n- [ ] Ship it\n"),
    ]);
    let mut c = Client::start(&root);
    let tools = c.request("tools/list", json!({}));
    let names: Vec<&str> = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    for expected in [
        "get_index_health",
        "rebuild_index",
        "set_task",
        "set_task_workflow",
        "list_aliases",
        "list_unlinked_mentions",
        "link_mention",
        "similar_notes",
        "list_unfinished_renames",
        "fix_links",
        "read_version",
        "list_ai_activity",
        "undo_change",
        "rename_tag",
        "undo_operation",
        "replace_in_files",
    ] {
        assert!(names.contains(&expected), "missing tool {expected}");
    }

    // Index.
    let (err, health) = c.call("get_index_health", json!({}));
    assert!(!err, "{health}");
    assert_eq!(health["status"], "healthy");
    assert_eq!(health["app_watching"], false);
    let (err, stats) = c.call("rebuild_index", json!({}));
    assert!(!err, "{stats}");
    assert_eq!(stats["indexed"], 3, "{stats}");

    // Aliases, mentions and linking one.
    let (err, aliases) = c.call("list_aliases", json!({}));
    assert!(!err, "{aliases}");
    assert_eq!(aliases, json!([{ "alias": "Start", "path": "Home.md" }]));
    let (err, mentions) = c.call("list_unlinked_mentions", json!({ "path": "Home.md" }));
    assert!(!err, "{mentions}");
    assert_eq!(mentions[0]["source"], "Ideas.md");
    assert_eq!(mentions[0]["line"], 1);
    let (err, linked) = c.call(
        "link_mention",
        json!({ "source": "Ideas.md", "line": 1, "text": mentions[0]["text"], "target": "Home.md" }),
    );
    assert!(!err, "{linked}");
    assert_eq!(read(&root, "Ideas.md"), "Mention [[Home]] here.\n");
    let (_, mentions) = c.call("list_unlinked_mentions", json!({ "path": "Home.md" }));
    assert_eq!(mentions, json!([]));

    // Ticking a task, then its workflow state.
    let row = task_row(&mut c, "Write report");
    let (err, w) = c.call(
        "set_task",
        json!({ "path": row["path"], "line": row["task"]["line"], "text": row["task"]["text"], "done": true }),
    );
    assert!(!err, "{w}");
    assert!(read(&root, "Tasks.md").starts_with("- [x] Write report\n"));
    let (err, stale) = c.call(
        "set_task",
        json!({ "path": "Tasks.md", "line": 1, "text": "Something else", "done": false }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");

    let row = task_row(&mut c, "Ship it");
    assert_eq!(row["task"]["workflow"], "new");
    let (err, w) = c.call(
        "set_task_workflow",
        json!({ "path": row["path"], "line": row["task"]["line"], "text": row["task"]["text"],
                "expected_state": row["task"]["workflow"], "state": "in-progress" }),
    );
    assert!(!err, "{w}");
    assert!(
        read(&root, "Tasks.md").contains("- [ ] Ship it <!-- mosaic:state=in-progress -->\n"),
        "{}",
        read(&root, "Tasks.md")
    );
    // The row now carries the annotation in its text; passing it as-is works.
    let row = task_row(&mut c, "Ship it");
    assert_eq!(row["task"]["workflow"], "in-progress");
    let (err, w) = c.call(
        "set_task_workflow",
        json!({ "path": row["path"], "line": row["task"]["line"], "text": row["task"]["text"],
                "expected_state": "in-progress", "state": "done" }),
    );
    assert!(!err, "{w}");
    assert!(read(&root, "Tasks.md").contains("- [x] Ship it\n"));
    let (err, stale) = c.call(
        "set_task_workflow",
        json!({ "path": "Tasks.md", "line": 2, "text": "Ship it", "expected_state": "new", "state": "blocked" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");

    // History: activity, an old version, undo.
    let (err, activity) = c.call("list_ai_activity", json!({}));
    assert!(!err, "{activity}");
    let link = activity
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["path"] == "Ideas.md")
        .expect("the link_mention change");
    assert_eq!(
        (&link["action"], &link["source"], &link["actor"]),
        (&json!("edited"), &json!("agent"), &json!("test"))
    );
    // `since`: a local date or an RFC 3339 time; changes before it are left out.
    let (err, all) = c.call("list_ai_activity", json!({ "since": "2000-01-01" }));
    assert!(!err && all == activity, "{all}");
    let (err, none) = c.call(
        "list_ai_activity",
        json!({ "since": "2999-01-01T00:00:00Z" }),
    );
    assert!(!err && none == json!([]), "{none}");
    let (err, bad) = c.call("list_ai_activity", json!({ "since": "last week" }));
    assert!(err && bad["code"] == "invalid", "{bad}");
    let (_, versions) = c.call("file_history", json!({ "path": "Tasks.md" }));
    let oldest = versions.as_array().unwrap().last().unwrap()["id"].clone();
    let (err, old) = c.call("read_version", json!({ "id": oldest }));
    assert!(!err, "{old}");
    assert_eq!(old["content"], "- [ ] Write report\n- [ ] Ship it\n");
    let (err, missing) = c.call("read_version", json!({ "id": 99999 }));
    assert!(err && missing["code"] == "not_found", "{missing}");
    let (err, undone) = c.call("undo_change", json!({ "id": link["id"] }));
    assert!(!err, "{undone}");
    assert_eq!(undone, json!({ "path": "Ideas.md" }));
    assert_eq!(read(&root, "Ideas.md"), "Mention Home here.\n");

    // Nothing to repair.
    let (err, open) = c.call("list_unfinished_renames", json!({}));
    assert!(!err, "{open}");
    assert_eq!(open, json!([]));
    let (err, none) = c.call("fix_links", json!({ "id": 1 }));
    assert!(err && none["code"] == "invalid", "{none}");
}

#[test]
fn note_edits_and_undo_outside_may_change_become_proposals() {
    let (dir, root) = vault_with(&[
        ("Home.md", "# Home\n"),
        (
            "Note.md",
            "Mention Home here.\n- [ ] Task one\n- [ ] Task two\n",
        ),
        ("Daily/Today.md", "- [ ] Daily task\n"),
    ]);
    let settings = dir.path().join("settings");
    let cache = dir.path().join("cache");
    // An unrestricted agent's change, for the restricted one to undo.
    let mut free = Client::start_restricted(Some(&root), &settings, &cache, &[]);
    let (err, _) = free.call(
        "append_to_file",
        json!({ "path": "Note.md", "content": "- appended\n" }),
    );
    assert!(!err);
    let (_, activity) = free.call("list_ai_activity", json!({}));
    let change = activity[0]["id"].clone();
    drop(free);
    let before = read(&root, "Note.md");

    let mut c = Client::start_restricted(Some(&root), &settings, &cache, &["Daily"]);
    let proposed = |payload: &Value| {
        assert!(payload["review"].is_i64(), "{payload}");
        assert!(
            payload["note"]
                .as_str()
                .unwrap()
                .contains("Proposed, not applied")
        );
    };
    let (err, w) = c.call(
        "set_task",
        json!({ "path": "Note.md", "line": 2, "text": "Task one", "done": true }),
    );
    assert!(!err, "{w}");
    proposed(&w);
    let (err, w) = c.call(
        "set_task_workflow",
        json!({ "path": "Note.md", "line": 3, "text": "Task two", "expected_state": "new", "state": "blocked" }),
    );
    assert!(!err, "{w}");
    proposed(&w);
    let (err, w) = c.call(
        "link_mention",
        json!({ "source": "Note.md", "line": 1, "text": "Home", "target": "Home.md" }),
    );
    assert!(!err, "{w}");
    proposed(&w);
    let pending = w["review"].clone();
    assert_eq!(
        read(&root, "Note.md"),
        before,
        "nothing written outside Daily"
    );
    // The proposals build on each other: the agent reads all three changes.
    let (_, f) = c.call("read_file", json!({ "path": "Note.md" }));
    let content = f["content"].as_str().unwrap();
    assert!(content.contains("[[Home]]") && content.contains("- [x] Task one"));
    assert!(
        content.contains("Task two <!-- mosaic:state=blocked -->"),
        "{content}"
    );

    // Inside Daily, the same tool writes directly.
    let (err, w) = c.call(
        "set_task",
        json!({ "path": "Daily/Today.md", "line": 1, "text": "Daily task", "done": true }),
    );
    assert!(!err && w["review"].is_null(), "{w}");
    assert_eq!(read(&root, "Daily/Today.md"), "- [x] Daily task\n");
    let (err, _) = c.call("withdraw_proposal", json!({ "id": pending }));
    assert!(!err);

    // Undo by a restricted agent is reviewed like any other change.
    let (err, undone) = c.call("undo_change", json!({ "id": change }));
    assert!(!err, "{undone}");
    assert_eq!(undone["path"], "Note.md");
    proposed(&undone);
    assert_eq!(read(&root, "Note.md"), before, "the undo waits for review");
    let (_, list) = c.call("list_proposals", json!({}));
    assert_eq!(list[0]["status"], "pending");
    assert_eq!(list[0]["id"], undone["review"]);
}

#[test]
fn a_tag_is_renamed_in_every_note_and_the_rename_undone_as_one_step() {
    let a = "---\ntags: [project, keep]\n---\n#project/alpha and `#project`\n";
    let (_dir, root) = vault_with(&[
        ("A.md", a),
        ("B.md", "Inline #project.\n"),
        ("C.md", "#work already, and #keep\n"),
        ("Locked/D.md", "#project locked\n"),
        ("Private/E.md", "#project private\n"),
    ]);
    agent_rules(
        &root,
        json!([
            { "path": "Locked", "access": "read-only" },
            { "path": "Private", "access": "hidden" }
        ]),
    );
    let mut c = Client::start(&root);

    // A dry run says what would happen and writes nothing: a merge, since #work is in use.
    let (err, preview) = c.call(
        "rename_tag",
        json!({ "from": "#project", "to": "work", "dry_run": true }),
    );
    assert!(!err, "{preview}");
    assert_eq!(preview["dry_run"], true);
    assert_eq!(preview["merge"], true, "{preview}");
    assert_eq!(preview["notes_with_target"], 1);
    assert_eq!(preview["nested"], json!(["project/alpha"]));
    assert_eq!(
        preview["files"],
        json!([{ "path": "A.md", "occurrences": 2 }, { "path": "B.md", "occurrences": 1 }])
    );
    assert_eq!(
        (&preview["notes"], &preview["occurrences"]),
        (&json!(2), &json!(3))
    );
    // A note the agent may only read is reported; one hidden from it is not named.
    assert_eq!(preview["skipped"].as_array().unwrap().len(), 1, "{preview}");
    assert_eq!(preview["skipped"][0]["path"], "Locked/D.md");
    assert!(!preview.to_string().contains("Private"), "{preview}");
    assert_eq!(read(&root, "A.md"), a);

    let (err, renamed) = c.call("rename_tag", json!({ "from": "project", "to": "work" }));
    assert!(!err, "{renamed}");
    assert_eq!(renamed["changed"], json!(["A.md", "B.md"]));
    assert_eq!(renamed["occurrences"], 3);
    assert_eq!(renamed["skipped"][0]["path"], "Locked/D.md");
    assert_eq!(
        read(&root, "A.md"),
        "---\ntags: [work, keep]\n---\n#work/alpha and `#project`\n"
    );
    assert_eq!(read(&root, "B.md"), "Inline #work.\n");
    assert_eq!(read(&root, "Locked/D.md"), "#project locked\n");
    assert_eq!(read(&root, "Private/E.md"), "#project private\n");

    // The activity has the rename once, as one operation, and one call undoes all of it.
    let operation = renamed["operation"].as_i64().expect("an operation id");
    let (_, activity) = c.call("list_ai_activity", json!({}));
    assert_eq!(activity.as_array().unwrap().len(), 1, "{activity}");
    assert_eq!(
        activity[0]["operation"],
        json!({ "id": operation, "summary": "Merged #project into #work", "changes": 2 })
    );
    let (err, undone) = c.call("undo_operation", json!({ "id": operation }));
    assert!(!err, "{undone}");
    assert_eq!(undone["restored"], json!(["A.md", "B.md"]));
    assert_eq!(read(&root, "A.md"), a);
    assert_eq!(read(&root, "B.md"), "Inline #project.\n");

    // A name that can't be a tag, a tag nobody uses and an unknown operation are refused.
    let (err, refused) = c.call(
        "rename_tag",
        json!({ "from": "project", "to": "two words" }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let (err, refused) = c.call("rename_tag", json!({ "from": "nowhere", "to": "x" }));
    assert!(err && refused["code"] == "not_found", "{refused}");
    let (err, refused) = c.call("undo_operation", json!({ "id": 4242 }));
    assert!(err && refused["code"] == "not_found", "{refused}");
}

/// A vault-wide replace answers with counts for everything and names for the first files only,
/// says when it stopped at its limit, and keeps to a tag when given one.
#[test]
fn a_long_replace_result_is_cut_and_says_how_much_more_and_whether_it_stopped() {
    let names: Vec<String> = (0..101).map(|i| format!("N{i:03}.md")).collect();
    let body = "old\n".repeat(6);
    let mut files: Vec<(&str, &str)> = names.iter().map(|n| (n.as_str(), body.as_str())).collect();
    files.push(("Tagged.md", "---\ntags: [work/q3]\n---\nolder\n"));
    let many = "word\n".repeat(5_001);
    files.push(("Many.md", &many));
    let (_dir, root) = vault_with(&files);
    let mut c = Client::start(&root);

    // Only notes with the tag (or one nested under it).
    let (err, tagged) = c.call(
        "replace_in_files",
        json!({ "find": "older", "replace": "newer", "tag": "#work" }),
    );
    assert!(!err, "{tagged}");
    assert_eq!(tagged["changed"], json!(["Tagged.md"]));
    let (err, none) = c.call(
        "replace_in_files",
        json!({ "find": "old", "replace": "new", "tag": "work", "dry_run": true }),
    );
    assert!(!err, "{none}");
    assert_eq!(
        (&none["files"], &none["changes_more"]),
        (&json!(0), &json!(0))
    );

    // A dry run: 50 files by name with 5 lines each, the rest counted.
    let (err, preview) = c.call(
        "replace_in_files",
        json!({ "find": "old", "replace": "new", "dry_run": true }),
    );
    assert!(!err, "{preview}");
    assert_eq!(
        (&preview["replacements"], &preview["files"]),
        (&json!(606), &json!(101))
    );
    assert_eq!(preview["changes"].as_array().unwrap().len(), 50);
    assert_eq!(preview["changes_more"], 51);
    assert_eq!(preview["changes"][0]["count"], 6);
    assert_eq!(preview["changes"][0]["lines"].as_array().unwrap().len(), 5);
    assert_eq!(preview["capped"], false);

    // The run: every file changed, the first 100 by name.
    let (err, replaced) = c.call(
        "replace_in_files",
        json!({ "find": "old", "replace": "new" }),
    );
    assert!(!err, "{replaced}");
    assert_eq!(
        (&replaced["replacements"], &replaced["files"]),
        (&json!(606), &json!(101))
    );
    assert_eq!(replaced["changed"].as_array().unwrap().len(), 100);
    assert_eq!(replaced["changed_more"], 1);
    assert!(replaced["skipped_more"].is_null(), "{replaced}");
    assert_eq!(read(&root, "N100.md"), "new\n".repeat(6));

    // One call stops at 5000 replacements and says so, in the dry run and in the run.
    for dry_run in [true, false] {
        let (err, capped) = c.call(
            "replace_in_files",
            json!({ "find": "word", "replace": "w", "dry_run": dry_run }),
        );
        assert!(!err, "{capped}");
        assert_eq!(
            (&capped["replacements"], &capped["capped"]),
            (&json!(5000), &json!(true)),
            "dry_run {dry_run}"
        );
    }
    let (_, rest) = c.call(
        "replace_in_files",
        json!({ "find": "word", "replace": "w" }),
    );
    assert_eq!(
        (&rest["replacements"], &rest["capped"]),
        (&json!(1), &json!(false)),
        "{rest}"
    );
}

#[test]
fn text_is_replaced_across_the_vault_after_a_dry_run_and_undone_as_one_step() {
    let a = "---\ntitle: old plan\n---\n# Old\n\n`old` code and [[old note]].\n";
    let (_dir, root) = vault_with(&[
        ("A.md", a),
        ("Sub/B.txt", "plain old text\n"),
        ("Sub/Board.canvas", "{\"nodes\":[{\"text\":\"old\"}]}"),
        ("Locked/D.md", "old locked\n"),
        ("Private/E.md", "old private\n"),
        ("Drafts/F.md", "old draft\n"),
    ]);
    agent_rules(
        &root,
        json!([
            { "path": "Locked", "access": "read-only" },
            { "path": "Private", "access": "hidden" },
            { "path": "Drafts", "access": "review" }
        ]),
    );
    let mut c = Client::start(&root);

    // A dry run lists every change with its line and writes nothing.
    let (err, preview) = c.call(
        "replace_in_files",
        json!({ "find": "old", "replace": "new", "dry_run": true }),
    );
    assert!(!err, "{preview}");
    assert_eq!(preview["dry_run"], true);
    assert_eq!(
        (&preview["replacements"], &preview["files"]),
        (&json!(6), &json!(3)),
        "{preview}"
    );
    assert_eq!(
        preview["changes"][0],
        json!({ "path": "A.md", "count": 4, "lines": [
            "2: title: [-old-]{+new+} plan",
            "4: # [-Old-]{+new+}",
            "6: `[-old-]{+new+}` code and [[old note]].",
            "6: `old` code and [[[-old-]{+new+} note]].",
        ] })
    );
    // A file the agent may only read is reported; a hidden one is not named; a canvas is no text.
    assert_eq!(preview["skipped"].as_array().unwrap().len(), 1, "{preview}");
    assert_eq!(preview["skipped"][0]["path"], "Locked/D.md");
    assert!(!preview.to_string().contains("Private"), "{preview}");
    assert!(!preview.to_string().contains("canvas"), "{preview}");
    assert_eq!(read(&root, "A.md"), a);

    let (err, replaced) = c.call(
        "replace_in_files",
        json!({ "find": "old", "replace": "new" }),
    );
    assert!(!err, "{replaced}");
    assert_eq!(replaced["changed"], json!(["A.md", "Sub/B.txt"]));
    assert_eq!(replaced["replacements"], 5);
    assert_eq!(replaced["skipped"][0]["path"], "Locked/D.md");
    // A folder under review gets a proposal, and the answer says how to see it.
    assert_eq!(replaced["proposed"][0]["path"], "Drafts/F.md");
    assert!(replaced["proposed"][0]["review"].is_i64(), "{replaced}");
    assert!(replaced["note"].is_string(), "{replaced}");
    assert_eq!(
        read(&root, "A.md"),
        "---\ntitle: new plan\n---\n# new\n\n`new` code and [[new note]].\n"
    );
    assert_eq!(read(&root, "Sub/B.txt"), "plain new text\n");
    assert_eq!(read(&root, "Locked/D.md"), "old locked\n");
    assert_eq!(read(&root, "Private/E.md"), "old private\n");
    assert_eq!(read(&root, "Drafts/F.md"), "old draft\n");
    assert!(read(&root, "Sub/Board.canvas").contains("old"));

    // One operation in the activity, and one call takes all of it back.
    let operation = replaced["operation"].as_i64().expect("an operation id");
    let (_, activity) = c.call("list_ai_activity", json!({}));
    assert_eq!(
        activity[0]["operation"],
        json!({ "id": operation, "summary": "Replaced “old” with “new”", "changes": 2 })
    );
    let (err, undone) = c.call("undo_operation", json!({ "id": operation }));
    assert!(!err, "{undone}");
    assert_eq!(undone["restored"], json!(["A.md", "Sub/B.txt"]));
    assert_eq!(read(&root, "A.md"), a);

    // A pattern with groups, kept to one folder, with case and whole words.
    let (err, replaced) = c.call(
        "replace_in_files",
        json!({
            "find": "(plain) (OLD)", "replace": "$2 $1", "regex": true, "path": "Sub",
            "whole_word": true
        }),
    );
    assert!(!err, "{replaced}");
    assert_eq!(read(&root, "Sub/B.txt"), "old plain text\n");
    let (err, nothing) = c.call(
        "replace_in_files",
        json!({ "find": "OLD", "replace": "x", "match_case": true }),
    );
    assert!(!err && nothing["replacements"] == 0, "{nothing}");
    assert!(nothing["operation"].is_null(), "{nothing}");

    // A pattern that is no pattern, one that matches nothing at all, and no text are refused.
    for (find, regex) in [("(", true), ("x*", true), ("", false)] {
        let (err, refused) = c.call(
            "replace_in_files",
            json!({ "find": find, "replace": "y", "regex": regex, "dry_run": true }),
        );
        assert!(err && refused["code"] == "invalid", "{find}: {refused}");
    }
}

#[test]
fn hidden_notes_stay_hidden_from_link_task_and_history_tools() {
    let (_dir, root) = vault_with(&[
        ("Home.md", "---\naliases: [Start]\n---\n# Home\n"),
        ("Ideas.md", "Mention Home here.\n"),
        ("Private/Diary.md", "Home again.\n- [ ] Secret task\n"),
        ("Private/Secret.md", "---\naliases: [Hush]\n---\n"),
    ]);
    let mut c = Client::start(&root);
    let (err, _) = c.call(
        "append_to_file",
        json!({ "path": "Private/Diary.md", "content": "more\n" }),
    );
    assert!(!err);
    let (_, activity) = c.call("list_ai_activity", json!({}));
    let change = activity[0]["id"].clone();
    drop(c);
    agent_rules(&root, json!([{ "path": "Private", "access": "hidden" }]));
    let mut c = Client::start(&root);

    let (_, mentions) = c.call("list_unlinked_mentions", json!({ "path": "Home.md" }));
    assert_eq!(
        mentions
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["source"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["Ideas.md"],
        "mentions in hidden notes are left out"
    );
    let not_found = |(err, payload): (bool, Value)| {
        assert!(err && payload["code"] == "not_found", "{payload}");
        assert!(payload["current_hash"].is_null(), "{payload}");
    };
    not_found(c.call(
        "list_unlinked_mentions",
        json!({ "path": "Private/Secret.md" }),
    ));
    not_found(c.call(
        "link_mention",
        json!({ "source": "Ideas.md", "line": 1, "text": "Home", "target": "Private/Secret.md" }),
    ));
    not_found(c.call(
        "set_task",
        json!({ "path": "Private/Diary.md", "line": 9, "text": "x", "done": true }),
    ));
    not_found(c.call(
        "set_task_workflow",
        json!({ "path": "Private/Diary.md", "line": 9, "text": "x", "expected_state": "new", "state": "done" }),
    ));
    let (err, payload) = c.call("read_version", json!({ "id": change }));
    assert!(!payload.to_string().contains("Private"), "{payload}");
    not_found((err, payload));
    let (err, payload) = c.call("undo_change", json!({ "id": change }));
    assert!(!payload.to_string().contains("Private"), "{payload}");
    not_found((err, payload));
    let (_, aliases) = c.call("list_aliases", json!({}));
    assert_eq!(aliases, json!([{ "alias": "Start", "path": "Home.md" }]));
    let (_, activity) = c.call("list_ai_activity", json!({}));
    assert_eq!(activity, json!([]));
    assert_eq!(
        read(&root, "Private/Diary.md"),
        "Home again.\n- [ ] Secret task\nmore\n"
    );
}

/// One recurring timed event, Mondays at 09:30 in Paris from 2026-11-23.
fn standup() -> Value {
    json!({
        "title": "Standup",
        "start_value": "2026-11-23T09:30:00+01:00",
        "end_value": "2026-11-23T09:45:00+01:00",
        "timezone": "Europe/Paris",
        "recurrence_rule": "FREQ=WEEKLY;BYDAY=MO"
    })
}

fn find<'a>(list: &'a Value, key: &str, value: &Value) -> Option<&'a Value> {
    list.as_array()
        .unwrap()
        .iter()
        .find(|item| &item[key] == value)
}

#[test]
fn agents_manage_calendar_events_and_work_sessions() {
    let dir = fixture();
    let epic = mosaic_core::planner::PlannerStore::open(dir.path())
        .unwrap()
        .create_epic(mosaic_core::planner::CreateEpic {
            title: "Launch".into(),
            description: String::new(),
            color: "#22c55e".into(),
        })
        .unwrap();
    let mut c = Client::start(dir.path());

    // Events: create with every optional field, then clear them with "".
    let (err, event) = c.call(
        "create_planner_event",
        json!({
            "title": "Design review",
            "location": "Room 2",
            "meeting_url": "https://meet.example.com/x",
            "participants": ["ana@example.com"],
            "epic_id": epic.id,
            "color": "#ff0000",
            "start_value": "2026-11-20T09:00:00+01:00",
            "end_value": "2026-11-20T10:00:00+01:00",
            "timezone": "Europe/Paris",
            "recurrence_rule": "FREQ=DAILY;COUNT=2"
        }),
    );
    assert!(!err, "{event}");
    assert_eq!(event["start_value"], "2026-11-20T08:00:00.000Z");
    assert_eq!(event["revision"], 1);
    let id = event["id"].clone();
    let (err, updated) = c.call(
        "update_planner_event",
        json!({
            "id": id, "expected_revision": 1, "title": "Design review (final)",
            "meeting_url": "", "epic_id": "", "color": "", "recurrence_rule": ""
        }),
    );
    assert!(!err, "{updated}");
    assert_eq!(updated["revision"], 2);
    assert_eq!(updated["title"], "Design review (final)");
    assert_eq!(updated["location"], "Room 2", "fields left out are kept");
    assert_eq!(updated["participants"], json!(["ana@example.com"]));
    for cleared in ["meeting_url", "epic_id", "color", "recurrence_rule"] {
        assert_eq!(updated[cleared], Value::Null, "{cleared}");
    }
    let (err, stale) = c.call(
        "update_planner_event",
        json!({ "id": id, "expected_revision": 1, "title": "Lost update" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (_, events) = c.call("list_planner_events", json!({}));
    assert_eq!(
        find(&events, "id", &id).unwrap(),
        &updated,
        "a refused update changes nothing"
    );

    // Work sessions for a Board task due in the range.
    let (_, task) = c.call(
        "create_planner_task",
        json!({ "title": "Write brief", "due_date": "2026-11-21" }),
    );
    let (err, session) = c.call(
        "create_planner_work_session",
        json!({
            "task_id": task["id"],
            "start_value": "2026-11-21T14:00:00+01:00",
            "end_value": "2026-11-21T15:30:00+01:00",
            "timezone": "Europe/Paris"
        }),
    );
    assert!(!err, "{session}");
    let (err, sessions) = c.call(
        "list_planner_work_sessions",
        json!({ "task_id": task["id"] }),
    );
    assert!(!err, "{sessions}");
    assert_eq!(sessions, json!([session]));
    let (err, moved) = c.call(
        "update_planner_work_session",
        json!({ "id": session["id"], "expected_revision": 1, "end_value": "2026-11-21T16:00:00+01:00" }),
    );
    assert!(!err, "{moved}");
    assert_eq!(moved["start_value"], session["start_value"]);
    assert_eq!(moved["end_value"], "2026-11-21T15:00:00.000Z");
    let (err, stale) = c.call(
        "update_planner_work_session",
        json!({ "id": session["id"], "expected_revision": 1, "end_value": "2026-11-21T18:00:00+01:00" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (_, sessions) = c.call("list_planner_work_sessions", json!({}));
    assert_eq!(sessions, json!([moved]), "a refused update changes nothing");

    // The range shows events, work sessions and due Board tasks together, with revisions.
    let (err, range) = c.call(
        "get_planner_calendar",
        json!({ "from": "2026-11-20", "to": "2026-11-22" }),
    );
    assert!(!err, "{range}");
    let occurrence = find(&range["events"], "event_id", &id).unwrap();
    assert_eq!(occurrence["series_revision"], 2);
    assert_eq!(occurrence["occurrence_key"], "2026-11-20");
    let scheduled = &range["work_sessions"][0];
    assert_eq!(scheduled["session"]["id"], session["id"]);
    assert_eq!(scheduled["task_title"], "Write brief");
    assert_eq!(range["due_markers"][0]["task_id"], task["id"]);
    assert_eq!(
        find(&range["workload"], "date", &json!("2026-11-21")).unwrap()["minutes"],
        120
    );
    assert!(range.get("unscheduled_tasks").is_none(), "{range}");
    let (_, range) = c.call(
        "get_planner_calendar",
        json!({ "from": "2026-11-20", "to": "2026-11-20", "include_unscheduled_tasks": true }),
    );
    assert_eq!(range["unscheduled_tasks"][0]["id"], task["id"]);
    let (err, week) = c.call("get_planner_calendar", json!({}));
    assert!(!err, "{week}");
    assert_eq!(week["workload"].as_array().unwrap().len(), 7, "{week}");

    let (err, cancelled) = c.call(
        "cancel_planner_work_session",
        json!({ "id": session["id"], "expected_revision": moved["revision"] }),
    );
    assert!(!err, "{cancelled}");
    assert_eq!(cancelled["state"], "cancelled");
    let (_, sessions) = c.call("list_planner_work_sessions", json!({}));
    assert_eq!(sessions, json!([]));
    let (_, sessions) = c.call(
        "list_planner_work_sessions",
        json!({ "include_cancelled": true }),
    );
    assert_eq!(sessions, json!([cancelled]));

    // Export returns the iCalendar text itself.
    let (err, ics) = c.call("export_ical", json!({}));
    assert!(!err, "{ics}");
    let ics = ics.as_str().expect("plain text");
    assert!(ics.starts_with("BEGIN:VCALENDAR"), "{ics}");
    assert!(ics.contains("SUMMARY:Design review (final)"), "{ics}");

    // Lifecycle: trash needs archive first; restore brings it back.
    let (err, refused) = c.call(
        "trash_planner_event",
        json!({ "id": id, "expected_revision": 2 }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let (err, archived) = c.call(
        "archive_planner_event",
        json!({ "id": id, "expected_revision": 2 }),
    );
    assert!(!err && archived["archived_at"].is_string(), "{archived}");
    let (err, trashed) = c.call(
        "trash_planner_event",
        json!({ "id": id, "expected_revision": 3 }),
    );
    assert!(!err && trashed["trashed_at"].is_string(), "{trashed}");
    let (_, events) = c.call("list_planner_events", json!({}));
    assert_eq!(events, json!([]));
    let (_, events) = c.call(
        "list_planner_events",
        json!({ "include_archived": true, "include_trashed": true }),
    );
    assert_eq!(events, json!([trashed]));
    let (err, restored) = c.call(
        "restore_planner_event",
        json!({ "id": id, "expected_revision": 4 }),
    );
    assert!(!err, "{restored}");
    assert!(restored["archived_at"].is_null() && restored["trashed_at"].is_null());
    let (_, events) = c.call("list_planner_events", json!({}));
    assert_eq!(events, json!([restored]));
}

#[test]
fn recurring_occurrences_can_be_cancelled_and_replaced() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, series) = c.call("create_planner_event", standup());
    assert!(!err, "{series}");
    let id = series["id"].clone();
    let occurrences = |c: &mut Client| {
        let (err, range) = c.call(
            "get_planner_calendar",
            json!({ "from": "2026-11-23", "to": "2026-12-13" }),
        );
        assert!(!err, "{range}");
        range["events"].as_array().unwrap().clone()
    };
    let all = occurrences(&mut c);
    let keys: Vec<_> = all.iter().map(|o| o["occurrence_key"].clone()).collect();
    assert_eq!(
        keys,
        [
            json!("2026-11-23"),
            json!("2026-11-30"),
            json!("2026-12-07")
        ]
    );
    assert!(
        all.iter()
            .all(|o| o["series_id"] == id && o["series_revision"] == 1)
    );

    let (err, after) = c.call(
        "cancel_planner_event_occurrence",
        json!({ "series_id": id, "expected_revision": 1, "occurrence_key": "2026-11-30" }),
    );
    assert!(!err, "{after}");
    assert_eq!(after["revision"], 2);
    let (err, stale) = c.call(
        "cancel_planner_event_occurrence",
        json!({ "series_id": id, "expected_revision": 1, "occurrence_key": "2026-12-07" }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let keys: Vec<_> = occurrences(&mut c)
        .iter()
        .map(|o| o["occurrence_key"].clone())
        .collect();
    assert_eq!(keys, [json!("2026-11-23"), json!("2026-12-07")]);

    let (err, refused) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 2, "occurrence_key": "2026-11-24",
            "start_value": "2026-11-24T10:00:00+01:00", "end_value": "2026-11-24T10:15:00+01:00"
        }),
    );
    assert!(
        err && refused["code"] == "invalid",
        "not an occurrence: {refused}"
    );
    let (err, replacement) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 2, "occurrence_key": "2026-12-07",
            "title": "Standup (moved)",
            "start_value": "2026-12-08T10:00:00+01:00", "end_value": "2026-12-08T10:30:00+01:00"
        }),
    );
    assert!(!err, "{replacement}");
    assert_eq!(replacement["series_id"], id);
    assert_eq!(
        replacement["timezone"], "Europe/Paris",
        "taken from the series"
    );
    let all = occurrences(&mut c);
    assert_eq!(all.len(), 2, "{all:?}");
    let moved = &all[1];
    assert_eq!(moved["event_id"], replacement["id"]);
    assert_eq!(moved["series_id"], id);
    assert_eq!(moved["title"], "Standup (moved)");
    assert_eq!(moved["start_value"], "2026-12-08T09:00:00.000Z");
    assert_eq!(moved["series_revision"], 3);
}

#[test]
fn this_and_following_occurrences_are_changed_and_cancelled_as_a_new_series() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, series) = c.call("create_planner_event", standup());
    assert!(!err, "{series}");
    let id = series["id"].clone();
    let shown = |c: &mut Client| {
        let (err, range) = c.call(
            "get_planner_calendar",
            json!({ "from": "2026-11-23", "to": "2026-12-20" }),
        );
        assert!(!err, "{range}");
        range["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|o| {
                json!([
                    o["series_id"],
                    o["title"],
                    o["start_value"],
                    o["series_revision"]
                ])
            })
            .collect::<Vec<_>>()
    };

    // One occurrence can't be given a rule: that is what scope `following` is for.
    let (err, refused) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 1, "occurrence_key": "2026-11-30",
            "start_value": "2026-11-30T14:00:00+01:00", "end_value": "2026-11-30T14:15:00+01:00",
            "recurrence_rule": "FREQ=WEEKLY"
        }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let (err, refused) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 1, "occurrence_key": "2026-11-30",
            "start_value": "2026-11-30T14:00:00+01:00", "end_value": "2026-11-30T14:15:00+01:00",
            "scope": "everything"
        }),
    );
    assert!(err, "an unknown scope is refused: {refused}");

    // The rule left out: the series' own continues, at the new time, with its details.
    let (err, continued) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 1, "occurrence_key": "2026-11-30",
            "title": "Afternoon standup", "scope": "following",
            "start_value": "2026-11-30T14:00:00+01:00", "end_value": "2026-11-30T14:15:00+01:00"
        }),
    );
    assert!(!err, "{continued}");
    let new_id = continued["id"].clone();
    assert_ne!(new_id, id);
    assert!(continued["series_id"].is_null());
    assert_eq!(continued["recurrence_rule"], series["recurrence_rule"]);
    assert_eq!(continued["timezone"], "Europe/Paris");
    let (_, events) = c.call("list_planner_events", json!({}));
    assert_eq!(
        find(&events, "id", &id).unwrap()["recurrence_rule"],
        "FREQ=WEEKLY;BYDAY=MO;UNTIL=20261123"
    );
    assert_eq!(
        shown(&mut c),
        [
            json!([id, "Standup", "2026-11-23T08:30:00.000Z", 2]),
            json!([new_id, "Afternoon standup", "2026-11-30T13:00:00.000Z", 1]),
            json!([new_id, "Afternoon standup", "2026-12-07T13:00:00.000Z", 1]),
            json!([new_id, "Afternoon standup", "2026-12-14T13:00:00.000Z", 1]),
        ]
    );

    // "" for the rule makes the chosen occurrence the last event.
    let (err, last) = c.call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": new_id, "expected_revision": 1, "occurrence_key": "2026-12-14",
            "title": "Last standup", "scope": "following", "recurrence_rule": "",
            "start_value": "2026-12-14T14:00:00+01:00", "end_value": "2026-12-14T14:15:00+01:00"
        }),
    );
    assert!(!err, "{last}");
    assert!(last["recurrence_rule"].is_null(), "{last}");

    let (err, stale) = c.call(
        "cancel_planner_event_occurrence",
        json!({
            "series_id": new_id, "expected_revision": 1, "occurrence_key": "2026-12-07",
            "scope": "following"
        }),
    );
    assert!(err && stale["code"] == "conflict", "{stale}");
    let (err, ended) = c.call(
        "cancel_planner_event_occurrence",
        json!({
            "series_id": new_id, "expected_revision": 2, "occurrence_key": "2026-12-07",
            "scope": "following"
        }),
    );
    assert!(!err, "{ended}");
    assert_eq!(ended["id"], new_id);
    assert_eq!(
        ended["recurrence_rule"],
        "FREQ=WEEKLY;BYDAY=MO;UNTIL=20261130"
    );
    assert_eq!(
        shown(&mut c),
        [
            json!([id, "Standup", "2026-11-23T08:30:00.000Z", 2]),
            json!([new_id, "Afternoon standup", "2026-11-30T13:00:00.000Z", 3]),
            json!([last["id"], "Last standup", "2026-12-14T13:00:00.000Z", 1]),
        ]
    );

    // From a series' first occurrence, the whole series is archived.
    let (err, archived) = c.call(
        "cancel_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": 2, "occurrence_key": "2026-11-23",
            "scope": "following"
        }),
    );
    assert!(!err && archived["archived_at"].is_string(), "{archived}");
    assert_eq!(shown(&mut c).len(), 2);
}

const ICS: &str = "BEGIN:VCALENDAR\nVERSION:2.0\n\
BEGIN:VEVENT\nUID:one@example.com\nDTSTART:20261201T100000Z\nDTEND:20261201T110000Z\n\
SUMMARY:Imported meeting\nLOCATION:Room 4\nEND:VEVENT\n\
BEGIN:VEVENT\nUID:series@example.com\nDTSTART;TZID=Europe/Paris:20261202T090000\n\
DTEND;TZID=Europe/Paris:20261202T093000\nRRULE:FREQ=DAILY;COUNT=3\nSUMMARY:Daily sync\nEND:VEVENT\n\
BEGIN:VEVENT\nUID:series@example.com\nRECURRENCE-ID;TZID=Europe/Paris:20261203T090000\n\
DTSTART;TZID=Europe/Paris:20261203T110000\nDTEND;TZID=Europe/Paris:20261203T113000\n\
SUMMARY:Daily sync (late)\nEND:VEVENT\nEND:VCALENDAR\n";

#[test]
fn ical_text_is_previewed_and_imported() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, preview) = c.call("preview_ical_import", json!({ "content": ICS }));
    assert!(!err, "{preview}");
    assert_eq!(preview["duplicates"], 0);
    let candidates = preview["candidates"].as_array().unwrap();
    assert_eq!(candidates.len(), 3, "{preview}");
    assert!(
        candidates.iter().all(|c| c.get("event").is_none()),
        "compact"
    );
    let one = find(
        &preview["candidates"],
        "source_uid",
        &json!("one@example.com"),
    )
    .unwrap();
    assert_eq!(one["location"], "Room 4");
    assert_eq!(one["start_value"], "2026-12-01T10:00:00.000Z");

    let (err, refused) = c.call(
        "import_ical",
        json!({ "content": ICS, "select": ["series@example.com", "nope"] }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let (_, events) = c.call("list_planner_events", json!({}));
    assert_eq!(events, json!([]), "a refused import adds nothing");

    // A UID selects the series with its override.
    let (err, imported) = c.call(
        "import_ical",
        json!({ "content": ICS, "select": ["series@example.com"] }),
    );
    assert!(!err, "{imported}");
    assert_eq!(imported["imported_event_ids"].as_array().unwrap().len(), 2);
    let (_, range) = c.call(
        "get_planner_calendar",
        json!({ "from": "2026-12-02", "to": "2026-12-04" }),
    );
    let titles: Vec<_> = range["events"]
        .as_array()
        .unwrap()
        .iter()
        .map(|o| o["title"].as_str().unwrap())
        .collect();
    assert_eq!(titles, ["Daily sync", "Daily sync (late)", "Daily sync"]);

    let (_, preview) = c.call("preview_ical_import", json!({ "content": ICS }));
    assert_eq!(preview["duplicates"], 2);
    let (err, imported) = c.call("import_ical", json!({ "content": ICS }));
    assert!(!err, "{imported}");
    assert_eq!(imported["imported_event_ids"].as_array().unwrap().len(), 1);
    assert_eq!(imported["skipped_duplicates"].as_array().unwrap().len(), 2);
    let (_, events) = c.call("list_planner_events", json!({}));
    assert!(
        find(&events, "title", &json!("Imported meeting")).is_some(),
        "{events}"
    );
}

#[test]
fn calendar_writes_need_the_planner_scope_under_may_change() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Daily")).unwrap();
    let settings = home.path().join("settings");
    let cache = home.path().join("cache");

    let mut c = Client::start_with(Some(&vault), &settings, &cache);
    let (_, task) = c.call("create_planner_task", json!({ "title": "T" }));
    let (_, series) = c.call("create_planner_event", standup());
    let (_, session) = c.call(
        "create_planner_work_session",
        json!({
            "task_id": task["id"], "all_day": true,
            "start_value": "2026-11-23", "end_value": "2026-11-24", "timezone": "Europe/Paris"
        }),
    );
    assert!(session["id"].is_string(), "{session}");
    drop(c);

    let writes = |series: &Value, session: &Value| {
        let id = &series["id"];
        let rev = &series["revision"];
        vec![
            ("create_planner_event", standup()),
            (
                "update_planner_event",
                json!({ "id": id, "expected_revision": rev, "title": "X" }),
            ),
            (
                "cancel_planner_event_occurrence",
                json!({ "series_id": id, "expected_revision": rev, "occurrence_key": "2026-11-30" }),
            ),
            (
                "replace_planner_event_occurrence",
                json!({
                    "series_id": id, "expected_revision": rev, "occurrence_key": "2026-12-07",
                    "start_value": "2026-12-07T11:00:00+01:00", "end_value": "2026-12-07T11:15:00+01:00"
                }),
            ),
            (
                "create_planner_work_session",
                json!({
                    "task_id": session["task_id"], "start_value": "2026-11-24T09:00:00+01:00",
                    "end_value": "2026-11-24T10:00:00+01:00", "timezone": "Europe/Paris"
                }),
            ),
            (
                "update_planner_work_session",
                json!({ "id": session["id"], "expected_revision": session["revision"], "end_value": "2026-11-25" }),
            ),
            (
                "cancel_planner_work_session",
                json!({ "id": session["id"], "expected_revision": session["revision"] }),
            ),
            ("import_ical", json!({ "content": ICS })),
            (
                "archive_planner_event",
                json!({ "id": id, "expected_revision": rev }),
            ),
        ]
    };

    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily"]);
    let mut lifecycle = writes(&series, &session);
    lifecycle.extend([
        (
            "trash_planner_event",
            json!({ "id": series["id"], "expected_revision": 1 }),
        ),
        (
            "restore_planner_event",
            json!({ "id": series["id"], "expected_revision": 1 }),
        ),
    ]);
    for (tool, args) in lifecycle {
        let (err, refused) = c.call(tool, args);
        assert!(err && refused["code"] == "denied", "{tool}: {refused}");
        assert!(
            refused["message"].as_str().unwrap().contains("`planner:`"),
            "{tool}: {refused}"
        );
    }
    // Reads still work, and nothing changed.
    let (err, events) = c.call("list_planner_events", json!({}));
    assert!(!err, "{events}");
    assert_eq!(events, json!([series]));
    let (_, sessions) = c.call("list_planner_work_sessions", json!({}));
    assert_eq!(sessions, json!([session]));
    let (err, _) = c.call(
        "get_planner_calendar",
        json!({ "from": "2026-11-23", "to": "2026-11-29" }),
    );
    assert!(!err);
    let (err, _) = c.call("preview_ical_import", json!({ "content": ICS }));
    assert!(!err);
    let (err, _) = c.call("export_ical", json!({}));
    assert!(!err);
    drop(c);

    // With `planner:`, the same agent may change the calendar.
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily", "planner:"]);
    let id = &series["id"];
    let mut call = |tool: &str, args: Value| {
        let (err, result) = c.call(tool, args);
        assert!(!err, "{tool}: {result}");
        result
    };
    call("create_planner_event", standup());
    call("import_ical", json!({ "content": ICS }));
    let s = call(
        "update_planner_event",
        json!({ "id": id, "expected_revision": 1, "title": "X" }),
    );
    let s = call(
        "cancel_planner_event_occurrence",
        json!({ "series_id": id, "expected_revision": s["revision"], "occurrence_key": "2026-11-30" }),
    );
    call(
        "replace_planner_event_occurrence",
        json!({
            "series_id": id, "expected_revision": s["revision"], "occurrence_key": "2026-12-07",
            "start_value": "2026-12-07T11:00:00+01:00", "end_value": "2026-12-07T11:15:00+01:00"
        }),
    );
    let s = call(
        "archive_planner_event",
        json!({ "id": id, "expected_revision": 4 }),
    );
    let s = call(
        "trash_planner_event",
        json!({ "id": id, "expected_revision": s["revision"] }),
    );
    call(
        "restore_planner_event",
        json!({ "id": id, "expected_revision": s["revision"] }),
    );
    call(
        "create_planner_work_session",
        json!({
            "task_id": session["task_id"], "start_value": "2026-11-24T09:00:00+01:00",
            "end_value": "2026-11-24T10:00:00+01:00", "timezone": "Europe/Paris"
        }),
    );
    let w = call(
        "update_planner_work_session",
        json!({ "id": session["id"], "expected_revision": 1, "end_value": "2026-11-25" }),
    );
    call(
        "cancel_planner_work_session",
        json!({ "id": session["id"], "expected_revision": w["revision"] }),
    );
}

/// Every file under `dir`, so a test can show a tool wrote none.
fn files_under(dir: &std::path::Path) -> std::collections::BTreeSet<std::path::PathBuf> {
    let mut found = std::collections::BTreeSet::new();
    let mut todo = vec![dir.to_path_buf()];
    while let Some(next) = todo.pop() {
        for entry in std::fs::read_dir(&next).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                todo.push(path);
            } else {
                found.insert(path);
            }
        }
    }
    found
}

/// An agent reads each Board column's cards and limit in the summary and sets a limit; a limit
/// never stops a move, and an agent without `planner:` can't set one.
#[test]
fn agents_read_and_set_board_column_limits() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, columns) = c.call(
        "set_planner_column_limit",
        json!({ "status": "in-progress", "limit": 1 }),
    );
    assert!(!err, "{columns}");
    assert_eq!(
        columns[2],
        json!({ "status": "in-progress", "tasks": 0, "limit": 1 })
    );
    for title in ["One", "Two"] {
        let (err, task) = c.call(
            "create_planner_task",
            json!({ "title": title, "status": "in-progress" }),
        );
        assert!(!err, "{task}");
    }
    let (_, summary) = c.call("get_planner_summary", json!({}));
    assert_eq!(summary["tasks"], 2, "{summary}");
    assert_eq!(summary["columns"][2]["tasks"], 2, "{summary}");
    assert_eq!(summary["columns"][2]["limit"], 1, "{summary}");
    assert_eq!(summary["columns"][0]["limit"], Value::Null, "{summary}");
    let (err, refused) = c.call(
        "set_planner_column_limit",
        json!({ "status": "done", "limit": 1000 }),
    );
    assert!(err);
    assert_eq!(refused["code"], "invalid", "{refused}");
    let (err, cleared) = c.call(
        "set_planner_column_limit",
        json!({ "status": "in-progress", "limit": null }),
    );
    assert!(!err);
    assert_eq!(cleared[2]["limit"], Value::Null, "{cleared}");

    let mut restricted = Client::start_restricted(
        Some(dir.path()),
        &dir.path().join(".test-settings"),
        &dir.path().join(".test-cache"),
        &["Daily"],
    );
    let (err, denied) = restricted.call(
        "set_planner_column_limit",
        json!({ "status": "new", "limit": 2 }),
    );
    assert!(err);
    assert_eq!(denied["code"], "denied", "{denied}");
}

#[test]
fn agents_manage_epics_and_read_the_planner_summary_activity_and_export() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let call = |c: &mut Client, tool: &str, args: Value| {
        let (err, result) = c.call(tool, args);
        assert!(!err, "{tool}: {result}");
        result
    };

    let empty = call(&mut c, "get_planner_summary", json!({}));
    assert_eq!(empty["is_empty"], true, "{empty}");

    let epic = call(
        &mut c,
        "create_planner_epic",
        json!({ "title": "Launch", "description": "Q4" }),
    );
    assert_eq!(epic["color"], "#6477d4", "{epic}");
    assert_eq!(epic["revision"], 1);
    let other = call(
        &mut c,
        "create_planner_epic",
        json!({ "title": "Hiring", "color": "#10b981" }),
    );
    let task = call(
        &mut c,
        "create_planner_task",
        json!({ "title": "Ship", "epic_id": epic["id"] }),
    );
    let epic = call(
        &mut c,
        "update_planner_epic",
        json!({ "id": epic["id"], "expected_revision": 1, "title": "Launch v2", "position": 5 }),
    );
    assert_eq!(epic["title"], "Launch v2");
    assert_eq!(
        epic["description"], "Q4",
        "left-out fields keep their value"
    );
    assert_eq!(epic["position"], 5);

    // A stale revision is refused and changes nothing.
    for (tool, args) in [
        (
            "update_planner_epic",
            json!({ "id": epic["id"], "expected_revision": 1, "title": "Stale" }),
        ),
        (
            "archive_planner_epic",
            json!({ "id": epic["id"], "expected_revision": 1 }),
        ),
    ] {
        let (err, refused) = c.call(tool, args);
        assert!(err && refused["code"] == "conflict", "{tool}: {refused}");
    }
    let listed = call(&mut c, "list_planner_epics", json!({}));
    assert_eq!(find(&listed, "id", &epic["id"]), Some(&epic));

    // Trash needs archive first; restore brings it back.
    let (err, refused) = c.call(
        "trash_planner_epic",
        json!({ "id": other["id"], "expected_revision": other["revision"] }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    let other = call(
        &mut c,
        "archive_planner_epic",
        json!({ "id": other["id"], "expected_revision": other["revision"] }),
    );
    assert!(other["archived_at"].is_string());
    assert_eq!(call(&mut c, "list_planner_epics", json!({})), json!([epic]));
    let other = call(
        &mut c,
        "trash_planner_epic",
        json!({ "id": other["id"], "expected_revision": other["revision"] }),
    );
    assert!(other["trashed_at"].is_string());
    let other = call(
        &mut c,
        "restore_planner_epic",
        json!({ "id": other["id"], "expected_revision": other["revision"] }),
    );
    assert!(other["archived_at"].is_null() && other["trashed_at"].is_null());

    let summary = call(&mut c, "get_planner_summary", json!({}));
    assert_eq!(summary["epics"], 2);
    assert_eq!(summary["tasks"], 1);
    assert_eq!(summary["is_empty"], false);

    // The feed: newest first, paged, snapshots only on request.
    let feed = call(&mut c, "list_planner_activity", json!({}));
    let entries = feed["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 7, "{feed}");
    assert_eq!(entries[0]["action"], "restored");
    assert_eq!(entries[0]["source"], "agent");
    assert!(entries[0]["before"].is_null() && entries[0]["after"].is_null());
    assert!(entries[0]["changes"].is_array());
    assert!(feed["next_before_id"].is_null());
    let page = call(&mut c, "list_planner_activity", json!({ "limit": 3 }));
    assert_eq!(page["entries"], json!(entries[..3]));
    let rest = call(
        &mut c,
        "list_planner_activity",
        json!({ "limit": 10, "before_id": page["next_before_id"] }),
    );
    assert_eq!(rest["entries"], json!(entries[3..]));
    let one = call(
        &mut c,
        "list_planner_activity",
        json!({ "entity_kind": "epic", "entity_id": epic["id"], "include_snapshots": true }),
    );
    let one = one["entries"].as_array().unwrap();
    assert_eq!(one.len(), 2);
    assert_eq!(one[0]["after"]["title"], "Launch v2");
    let tasks = call(
        &mut c,
        "list_planner_activity",
        json!({ "entity_kind": "task" }),
    );
    assert_eq!(tasks["entries"][0]["entity_id"], task["id"]);
    let (err, refused) = c.call("list_planner_activity", json!({ "entity_id": epic["id"] }));
    assert!(err && refused["code"] == "invalid", "{refused}");

    // Export returns the content and writes no file.
    let before = files_under(dir.path());
    let json_export = call(&mut c, "export_planner", json!({ "format": "json" }));
    assert!(json_export["next_cursor"].is_null());
    assert_eq!(json_export["revision"], summary["revision"]);
    let content = json_export["content"].as_str().unwrap();
    assert_eq!(
        content.len(),
        json_export["total_bytes"].as_u64().unwrap() as usize
    );
    let parsed: Value = serde_json::from_str(content).unwrap();
    assert_eq!(parsed["epics"].as_array().unwrap().len(), 2);
    assert_eq!(parsed["tasks"][0]["id"], task["id"]);
    assert_eq!(parsed["exported_at"], json_export["exported_at"]);
    let csv = call(&mut c, "export_planner", json!({ "format": "csv" }));
    let csv = csv["content"].as_str().unwrap();
    assert!(csv.starts_with("entity_type,id,"), "{csv}");
    assert_eq!(csv.lines().count(), 4, "{csv}");

    // Small pages join into one export, identical to a single page at the same time.
    let mut joined = String::new();
    let mut cursor = Value::Null;
    let mut pages = 0;
    loop {
        let page = call(
            &mut c,
            "export_planner",
            json!({ "format": "json", "cursor": cursor, "max_bytes": 4096 }),
        );
        let text = page["content"].as_str().unwrap();
        assert!(text.len() <= 4096);
        assert_eq!(page["offset"].as_u64().unwrap() as usize, joined.len());
        joined.push_str(text);
        pages += 1;
        cursor = page["next_cursor"].clone();
        if cursor.is_null() {
            break;
        }
        assert!(text.ends_with('\n'), "pages end at a line break");
    }
    assert!(pages > 1, "{pages}");
    let joined: Value = serde_json::from_str(&joined).unwrap();
    assert_eq!(joined["epics"], parsed["epics"]);
    assert_eq!(joined["activity"], parsed["activity"]);
    assert_eq!(files_under(dir.path()), before, "export wrote a file");

    // A cursor from before a change, or a tampered one, is refused.
    let first = call(
        &mut c,
        "export_planner",
        json!({ "format": "json", "max_bytes": 4096 }),
    );
    let stale = first["next_cursor"].clone();
    let (err, refused) = c.call(
        "export_planner",
        json!({ "format": "csv", "cursor": stale }),
    );
    assert!(err && refused["code"] == "invalid", "{refused}");
    for bad in [
        "nonsense".to_string(),
        format!(
            "json:{}:99999999:{}",
            first["revision"],
            first["exported_at"].as_str().unwrap()
        ),
        "json:x:1:t".into(),
    ] {
        let (err, refused) = c.call(
            "export_planner",
            json!({ "format": "json", "cursor": bad.as_str() }),
        );
        assert!(err && refused["code"] == "invalid", "{bad}: {refused}");
    }
    call(
        &mut c,
        "update_planner_epic",
        json!({ "id": epic["id"], "expected_revision": epic["revision"], "color": "#000000" }),
    );
    let (err, refused) = c.call(
        "export_planner",
        json!({ "format": "json", "cursor": stale }),
    );
    assert!(err && refused["code"] == "conflict", "{refused}");
}

#[test]
fn epic_writes_need_the_planner_scope_under_may_change() {
    let home = tempfile::tempdir().unwrap();
    let vault = home.path().join("V");
    std::fs::create_dir_all(vault.join("Daily")).unwrap();
    let settings = home.path().join("settings");
    let cache = home.path().join("cache");

    let mut c = Client::start_with(Some(&vault), &settings, &cache);
    let (_, epic) = c.call("create_planner_epic", json!({ "title": "E" }));
    assert!(epic["id"].is_string(), "{epic}");
    drop(c);

    let id = &epic["id"];
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily"]);
    for (tool, args) in [
        ("create_planner_epic", json!({ "title": "X" })),
        (
            "update_planner_epic",
            json!({ "id": id, "expected_revision": 1, "title": "X" }),
        ),
        (
            "archive_planner_epic",
            json!({ "id": id, "expected_revision": 1 }),
        ),
        (
            "trash_planner_epic",
            json!({ "id": id, "expected_revision": 1 }),
        ),
        (
            "restore_planner_epic",
            json!({ "id": id, "expected_revision": 1 }),
        ),
    ] {
        let (err, refused) = c.call(tool, args);
        assert!(err && refused["code"] == "denied", "{tool}: {refused}");
        assert!(
            refused["message"].as_str().unwrap().contains("`planner:`"),
            "{tool}: {refused}"
        );
    }
    // Reads still work, and nothing changed.
    let (err, epics) = c.call("list_planner_epics", json!({}));
    assert!(!err, "{epics}");
    assert_eq!(epics, json!([epic]));
    let (err, summary) = c.call("get_planner_summary", json!({}));
    assert!(!err && summary["epics"] == 1, "{summary}");
    let (err, feed) = c.call("list_planner_activity", json!({}));
    assert!(
        !err && feed["entries"].as_array().unwrap().len() == 1,
        "{feed}"
    );
    let (err, export) = c.call("export_planner", json!({ "format": "csv" }));
    assert!(!err, "{export}");
    drop(c);

    // With `planner:`, the same agent may change epics.
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &["Daily", "planner:"]);
    let mut call = |tool: &str, args: Value| {
        let (err, result) = c.call(tool, args);
        assert!(!err, "{tool}: {result}");
        result
    };
    call("create_planner_epic", json!({ "title": "X" }));
    let e = call(
        "update_planner_epic",
        json!({ "id": id, "expected_revision": 1, "title": "Y" }),
    );
    let e = call(
        "archive_planner_epic",
        json!({ "id": id, "expected_revision": e["revision"] }),
    );
    let e = call(
        "trash_planner_epic",
        json!({ "id": id, "expected_revision": e["revision"] }),
    );
    call(
        "restore_planner_epic",
        json!({ "id": id, "expected_revision": e["revision"] }),
    );
}

#[test]
fn a_restricted_agents_moves_propose_link_changes_outside_may_change() {
    const B0: &str = "See [A](../Daily/A.md) and [E](../Daily/Sub/E.md).";
    let files = [
        ("Daily/A.md", "# A"),
        ("Daily/Sub/E.md", "# E"),
        ("Daily/Sub/D.md", "Up: [A](../A.md)"),
        ("Daily/C.md", "See [E](Sub/E.md)."),
        ("Projects/B.md", B0),
    ];
    // Each move: the tool, its arguments, the moved path, the note inside Daily whose links it
    // rewrites directly (and its new text), and B.md as the agent then reads it.
    let cases = [
        (
            "rename",
            json!({ "from": "Daily/A.md", "to": "Daily/A2.md" }),
            "Daily/A2.md",
            ("Daily/Sub/D.md", "Up: [A](../A2.md)"),
            "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md).",
        ),
        (
            "move_files",
            json!({ "paths": ["Daily/A.md"], "folder": "Daily/Archive" }),
            "Daily/Archive/A.md",
            ("Daily/Sub/D.md", "Up: [A](../Archive/A.md)"),
            "See [A](../Daily/Archive/A.md) and [E](../Daily/Sub/E.md).",
        ),
        (
            "rename",
            json!({ "from": "Daily/Sub", "to": "Daily/Sub2" }),
            "Daily/Sub2",
            ("Daily/C.md", "See [E](Sub2/E.md)."),
            "See [A](../Daily/A.md) and [E](../Daily/Sub2/E.md).",
        ),
    ];
    for (tool, args, moved, (inside, inside_text), proposed_b) in cases {
        let (dir, root) = vault_with(&files);
        let settings = dir.path().join("settings");
        let cache = dir.path().join("cache");
        let mut c = Client::start_restricted(Some(&root), &settings, &cache, &["Daily"]);
        let (err, r) = c.call(tool, args.clone());
        assert!(!err, "{tool} {args}: {r}");
        let r = if r.is_array() { r[0].clone() } else { r };
        assert_eq!(r["path"], moved, "{r}");
        // Inside Daily, links are rewritten directly.
        assert_eq!(r["updated_links_in"], json!([inside]), "{r}");
        assert_eq!(read(&root, inside), inside_text);
        // Outside it, B.md is proposed, not written, and the result lists it.
        assert_eq!(read(&root, "Projects/B.md"), B0, "{tool} {args}");
        let proposed = r["proposed_links_in"]
            .as_array()
            .expect("proposed_links_in");
        assert_eq!(proposed.len(), 1, "{r}");
        assert_eq!(proposed[0]["path"], "Projects/B.md");
        assert!(
            r["note"]
                .as_str()
                .unwrap()
                .contains("Proposed, not applied")
        );
        let (_, list) = c.call("list_proposals", json!({}));
        let list = list.as_array().unwrap();
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0]["id"], proposed[0]["review"]);
        assert_eq!(list[0]["path"], "Projects/B.md");
        let (_, f) = c.call("read_file", json!({ "path": "Projects/B.md" }));
        assert_eq!(f["content"], proposed_b);
        // The move stays unfinished until the proposal is accepted.
        let (_, open) = c.call("list_unfinished_renames", json!({}));
        assert_eq!(open.as_array().unwrap().len(), 1, "{open}");
    }

    // An unrestricted agent rewrites every note directly.
    let (dir, root) = vault_with(&files);
    let mut c = Client::start_restricted(
        Some(&root),
        &dir.path().join("settings"),
        &dir.path().join("cache"),
        &[],
    );
    let (err, r) = c.call(
        "rename",
        json!({ "from": "Daily/A.md", "to": "Daily/A2.md" }),
    );
    assert!(!err, "{r}");
    assert!(
        r.get("proposed_links_in").is_none() && r.get("note").is_none(),
        "{r}"
    );
    assert_eq!(
        read(&root, "Projects/B.md"),
        "See [A](../Daily/A2.md) and [E](../Daily/Sub/E.md)."
    );
    assert_eq!(read(&root, "Daily/Sub/D.md"), "Up: [A](../A2.md)");
}

/// A file near the 20 MB import limit fits in one message, so the call always gets an answer;
/// base64 with line breaks or without padding is accepted.
#[test]
fn large_imports_are_answered_and_base64_is_lenient() {
    use base64::Engine;
    let dir = fixture();
    let mut c = Client::start(dir.path());
    // Over the limit (its base64 is about 28 MB): refused with the real size, not dropped.
    let big = base64::engine::general_purpose::STANDARD.encode(vec![0u8; 21 * 1024 * 1024]);
    let (err, out) = c.call("import_file", json!({ "path": "big.bin", "data": big }));
    assert!(err, "{out}");
    assert!(
        out["message"].as_str().unwrap().contains("21.0 MB"),
        "{out}"
    );
    // Wrapped lines and no padding ("png" and "pn").
    let (err, out) = c.call("import_file", json!({ "path": "a.png", "data": "cG\n5n" }));
    assert!(!err, "{out}");
    let (err, out) = c.call("import_file", json!({ "path": "b.png", "data": "cG4" }));
    assert!(!err, "{out}");
    assert_eq!(std::fs::read(dir.path().join("b.png")).unwrap(), b"pn");
}

/// A misspelled argument (here the conflict check's hash) is refused, not silently ignored.
#[test]
fn unknown_arguments_are_refused() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (err, created) = c.call("create_file", json!({ "path": "T.md", "content": "one\n" }));
    assert!(!err, "{created}");
    for (tool, args) in [
        (
            "edit_file",
            json!({ "path": "T.md", "content": "two\n", "expectedHash": "stale" }),
        ),
        (
            "patch_file",
            json!({ "path": "T.md", "find": "one", "replace": "two", "hash": "stale" }),
        ),
    ] {
        let res = c.request("tools/call", json!({ "name": tool, "arguments": args }));
        let refused = res["error"]["message"]
            .as_str()
            .or_else(|| res["result"]["content"][0]["text"].as_str())
            .unwrap_or_default()
            .to_string();
        assert!(
            res["error"].is_object() || res["result"]["isError"] == true,
            "{tool}: {res}"
        );
        assert!(refused.contains("unknown field"), "{tool}: {res}");
    }
    assert_eq!(
        std::fs::read_to_string(dir.path().join("T.md")).unwrap(),
        "one\n"
    );
    // The schemas say so too.
    let tools = c.request("tools/list", json!({}));
    let edit = tools["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "edit_file")
        .unwrap();
    assert_eq!(edit["inputSchema"]["additionalProperties"], false);
}

/// A client on the stateless lifecycle sends no `initialize`: its name comes with each request,
/// and the history records it.
#[test]
fn a_client_without_initialize_is_still_named_in_the_history() {
    let dir = fixture();
    let cache = tempfile::tempdir().unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_mosaic"))
        .env_remove("MOSAIC_TESSERA_RUN")
        .env_remove("MOSAIC_VAULT")
        .env("MOSAIC_CACHE_DIR", cache.path())
        .env("MOSAIC_SETTINGS_DIR", cache.path())
        .args(["--vault", dir.path().to_str().unwrap(), "mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut c = Client {
        stdin: child.stdin.take().unwrap(),
        stdout: BufReader::new(child.stdout.take().unwrap()),
        child,
        next_id: 1,
        notifications: vec![],
    };
    let meta = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { "name": "stateless-client", "version": "1" }
    });
    let res = c.request(
        "tools/call",
        json!({ "name": "create_file", "arguments": { "path": "S.md", "content": "s\n" }, "_meta": meta }),
    );
    assert_ne!(res["result"]["isError"], true, "{res}");
    assert!(dir.path().join("S.md").exists(), "{res}");
    let res = c.request(
        "tools/call",
        json!({ "name": "file_history", "arguments": { "path": "S.md" }, "_meta": meta }),
    );
    let text = res["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or_default();
    assert!(text.contains("stateless-client"), "{res}");
}

/// Big listings come in pages, and results are compact JSON.
#[test]
fn large_listings_are_paged() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..5 {
        std::fs::write(dir.path().join(format!("N{i}.md")), "x").unwrap();
    }
    let mut c = Client::start(dir.path());
    let res = c.request(
        "tools/call",
        json!({ "name": "list_files", "arguments": {} }),
    );
    let text = res["result"]["content"][0]["text"].as_str().unwrap();
    assert!(!text.contains('\n'), "compact: {text}");
    let all: Value = serde_json::from_str(text).unwrap();
    assert_eq!(all.as_array().unwrap().len(), 5);
    let (err, first) = c.call("list_files", json!({ "limit": 2 }));
    assert!(!err, "{first}");
    assert_eq!(
        (
            first["truncated"].clone(),
            first["total"].clone(),
            first["next_offset"].clone()
        ),
        (json!(true), json!(5), json!(2))
    );
    let (_, last) = c.call("list_files", json!({ "limit": 2, "offset": 4 }));
    assert_eq!(last["entries"].as_array().unwrap().len(), 1);
    assert_eq!(last["truncated"], false);
    assert!(last["next_offset"].is_null());
    let mut paths: Vec<Value> = Vec::new();
    let mut offset = 0;
    loop {
        let (_, page) = c.call("list_files", json!({ "limit": 2, "offset": offset }));
        paths.extend(
            page["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|e| e["path"].clone()),
        );
        match page["next_offset"].as_u64() {
            Some(next) => offset = next,
            None => break,
        }
    }
    assert_eq!(
        paths,
        all.as_array()
            .unwrap()
            .iter()
            .map(|e| e["path"].clone())
            .collect::<Vec<_>>()
    );
}

/// More notes than one resources page holds: the list continues with `nextCursor`.
#[test]
fn resources_list_continues_with_a_cursor() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..5_003 {
        std::fs::write(dir.path().join(format!("N{i}.md")), "").unwrap();
    }
    let mut c = Client::start(dir.path());
    let first = c.request("resources/list", json!({}));
    assert_eq!(
        first["result"]["resources"].as_array().unwrap().len(),
        5_000
    );
    let cursor = first["result"]["nextCursor"]
        .as_str()
        .expect("a cursor")
        .to_string();
    let rest = c.request("resources/list", json!({ "cursor": cursor }));
    assert_eq!(rest["result"]["resources"].as_array().unwrap().len(), 3);
    assert!(rest["result"]["nextCursor"].is_null());
}

#[test]
fn a_todos_task_hidden_by_its_archived_epic_reads_as_archived() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let (_, epic) = c.call("create_planner_epic", json!({ "title": "Old plan" }));
    let (_, task) = c.call(
        "create_planner_task",
        json!({ "title": "Kept task", "epic_id": epic["id"] }),
    );
    let (err, todo) = c.call("add_planner_todo", json!({ "task_id": task["id"] }));
    assert!(!err, "{todo}");
    assert_eq!(todo["task"]["archived"], false);
    let (err, archived) = c.call(
        "archive_planner_epic",
        json!({ "id": epic["id"], "expected_revision": epic["revision"] }),
    );
    assert!(!err, "{archived}");
    // The task itself isn't archived, but the Board no longer shows it.
    let (err, list) = c.call("list_planner_todos", json!({}));
    assert!(!err, "{list}");
    assert_eq!(list[0]["task"]["archived"], true, "{list}");
    assert_eq!(list[0]["task"]["trashed"], false, "{list}");
}

#[test]
fn search_finds_pdf_text_with_its_page_and_similar_notes_ranks_related_notes() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("Papers")).unwrap();
    std::fs::write(
        dir.path().join("Papers/Cells.pdf"),
        mosaic_core::pdf_text::sample_pdf(&["Cell biology", "Mitochondria produce energy"]),
    )
    .unwrap();
    std::fs::write(
        dir.path().join("Papers/Cells highlights.md"),
        "> Mitochondria produce energy\n[[Cells.pdf#page=2|p. 2]]\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("Biology.md"),
        "#biology\nAbout [[Cells.pdf]].\n",
    )
    .unwrap();
    std::fs::write(
        dir.path().join("Organelles.md"),
        "#biology\nAlso [[Cells.pdf]].\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("Cooking.md"), "Pasta.\n").unwrap();
    // The server answers on stdout: anything the PDF parser printed there would break this exchange.
    let mut c = Client::start(dir.path());
    let (err, hits) = c.call("search", json!({ "query": "mitochondria" }));
    assert!(!err, "{hits}");
    let hits = hits.as_array().unwrap();
    let pdf = hits
        .iter()
        .find(|h| h["path"] == "Papers/Cells.pdf")
        .unwrap();
    assert_eq!(pdf["page"], 2);
    assert!(
        pdf["snippet"]
            .as_str()
            .unwrap()
            .contains("**Mitochondria**")
    );
    let quote = hits
        .iter()
        .find(|h| h["path"] == "Papers/Cells highlights.md")
        .unwrap();
    assert_eq!(quote["pdf"], "Papers/Cells.pdf");
    assert_eq!(quote["page"], 2);

    let (err, similar) = c.call("similar_notes", json!({ "path": "Biology.md", "limit": 5 }));
    assert!(!err, "{similar}");
    let similar = similar.as_array().unwrap();
    assert_eq!(similar[0]["path"], "Organelles.md");
    let reasons: Vec<&str> = similar[0]["reasons"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r.as_str().unwrap())
        .collect();
    assert!(reasons.contains(&"tags: #biology"), "{reasons:?}");
    assert!(reasons.contains(&"both link to Cells.pdf"), "{reasons:?}");
    assert_eq!(similar[0]["excerpt"], "Also [[Cells.pdf]].");
    assert!(similar.iter().all(|s| s["path"] != "Cooking.md"));
    let (err, _) = c.call("similar_notes", json!({ "path": "Nope.md" }));
    assert!(err);
}

/// Stands in for the running app: opens the index the server made, as the app would have, and
/// returns a function that marks it as kept current (the heartbeat) for the next few seconds.
fn app_on(vault: &std::path::Path, cache: &std::path::Path) -> impl Fn() {
    use mosaic_core::{Vault, Workspace, index::Index};
    let dbs: Vec<_> = std::fs::read_dir(cache)
        .unwrap()
        .map(|entry| entry.unwrap().path().join("index.db"))
        .filter(|db| db.exists())
        .collect();
    assert_eq!(dbs.len(), 1, "{dbs:?}");
    let app = Workspace::new(
        Vault::open(vault).unwrap(),
        Index::open_at(&dbs[0]).unwrap(),
    );
    app.sync(|_, _| {}).unwrap();
    move || app.heartbeat()
}

#[test]
fn an_agent_sees_what_is_open_in_the_app_and_can_show_a_note_there() {
    use mosaic_core::open_notes;
    let (_home, vault, settings, cache) = tessera_vault();
    for (path, text) in [
        ("Home.md", "# Home\n"),
        ("Projects/Plan.md", "# Plan\n"),
        ("Private/Diary.md", "secret\n"),
    ] {
        std::fs::create_dir_all(vault.join(path).parent().unwrap()).unwrap();
        std::fs::write(vault.join(path), text).unwrap();
    }
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &[]);

    // Mosaic isn't open on the vault: nothing is listed, nothing can be shown, and looking didn't
    // give the vault a state folder.
    let (err, view) = c.call("get_open_notes", json!({}));
    assert!(!err, "{view}");
    assert_eq!(
        view,
        json!({ "app_running": false, "active": null, "open": [], "in_own_window": [] })
    );
    let (err, refused) = c.call("open_in_app", json!({ "path": "Home.md" }));
    assert!(err, "{refused}");
    assert_eq!(refused["code"], "unavailable");
    assert!(
        refused["message"].as_str().unwrap().contains("isn't open"),
        "{refused}"
    );
    assert!(!settings.join("vaults").exists(), "a state folder was made");

    // The app is running, with three tabs: one of them in a folder hidden from agents.
    let store = tessera_store(&vault, &settings);
    store
        .set_rules(vec![
            serde_json::from_value(json!({ "path": "Private", "access": "hidden" })).unwrap(),
        ])
        .unwrap();
    open_notes::report(
        &store,
        Some("Private/Diary.md".into()),
        vec![
            "Home.md".into(),
            "Private/Diary.md".into(),
            "Projects/Plan.md".into(),
        ],
    )
    .unwrap();
    let mut c = Client::start_restricted(Some(&vault), &settings, &cache, &[]);
    let (err, health) = c.call("get_index_health", json!({}));
    assert!(!err, "{health}");
    let heartbeat = app_on(&vault, &cache);
    heartbeat();
    let (err, view) = c.call("get_open_notes", json!({}));
    assert!(!err, "{view}");
    assert_eq!(
        view,
        json!({ "app_running": true, "active": null, "open": ["Home.md", "Projects/Plan.md"], "in_own_window": [] })
    );
    assert!(!view.to_string().contains("Diary"));
    // A note in a window of its own, in front; and a hidden one in another window.
    open_notes::report_with_windows(
        &store,
        Some("Projects/Plan.md".into()),
        vec![
            "Home.md".into(),
            "Projects/Plan.md".into(),
            "Private/Diary.md".into(),
        ],
        vec!["Projects/Plan.md".into(), "Private/Diary.md".into()],
    )
    .unwrap();
    heartbeat();
    let (_, view) = c.call("get_open_notes", json!({}));
    assert_eq!(
        view,
        json!({
            "app_running": true,
            "active": "Projects/Plan.md",
            "open": ["Home.md", "Projects/Plan.md"],
            "in_own_window": ["Projects/Plan.md"]
        })
    );

    // A note the agent may read is queued for the app, which takes it at its next poll.
    heartbeat();
    let (err, asked) = c.call("open_in_app", json!({ "path": "Home.md" }));
    assert!(!err, "{asked}");
    assert_eq!(asked["path"], "Home.md");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    assert_eq!(
        open_notes::take_open_requests(&store, now).unwrap(),
        vec!["Home.md".to_string()]
    );

    // What can't be shown, each with its code; a hidden note answers like one that isn't there.
    for (path, code) in [
        ("Private/Diary.md", "not_found"),
        ("Nowhere.md", "not_found"),
        ("Projects", "not_found"),
        ("../outside.md", "invalid_path"),
        (".git/config", "invalid_path"),
    ] {
        heartbeat();
        let (err, refused) = c.call("open_in_app", json!({ "path": path }));
        assert!(err, "{path}: {refused}");
        assert_eq!(refused["code"], code, "{path}: {refused}");
        assert!(!refused.to_string().contains("Diary.md") || path.contains("Diary"));
    }
    assert!(
        open_notes::take_open_requests(&store, now)
            .unwrap()
            .is_empty()
    );
    let (err, _) = c.call("open_in_app", json!({ "path": "Home.md", "pane": 2 }));
    assert!(err, "unknown arguments are refused");

    // A connection limited to other tool sets has neither tool; the notes set has both.
    let names = |sets: &str| -> Vec<String> {
        let mut c = Client::start_args(
            Some(&vault),
            &settings,
            &cache,
            &[],
            &[],
            &["--tools", sets],
        );
        listed_tools(&mut c)
            .into_iter()
            .map(|tool| tool.0)
            .collect()
    };
    let planner = names("planner,calendar,workflows");
    assert!(
        !planner
            .iter()
            .any(|n| n == "get_open_notes" || n == "open_in_app")
    );
    let notes = names("notes");
    assert!(
        notes.iter().any(|n| n == "get_open_notes") && notes.iter().any(|n| n == "open_in_app")
    );
}

#[test]
fn an_agents_move_to_the_trash_is_undone_with_undo_operation() {
    let (_dir, root) = vault_with(&[("Notes/A.md", "a\n"), ("Notes/Sub/B.md", "b\n")]);
    let mut c = Client::start(&root);
    let (err, deleted) = c.call("delete_file", json!({ "path": "Notes" }));
    assert!(!err, "{deleted}");
    assert!(!root.join("Notes").exists());
    let operation = deleted["operation"].as_i64().expect("an operation id");
    let (_, activity) = c.call("list_ai_activity", json!({}));
    assert_eq!(
        activity[0]["operation"],
        json!({ "id": operation, "summary": "Moved “Notes” to the Trash", "changes": 2 })
    );
    let (err, undone) = c.call("undo_operation", json!({ "id": operation }));
    assert!(!err, "{undone}");
    assert_eq!(read(&root, "Notes/Sub/B.md"), "b\n");
    // Something at the name again: refused, nothing changes.
    let (err, deleted) = c.call("delete_file", json!({ "path": "Notes/A.md" }));
    assert!(!err, "{deleted}");
    std::fs::write(root.join("Notes/A.md"), "new\n").unwrap();
    let (err, refused) = c.call("undo_operation", json!({ "id": deleted["operation"] }));
    assert!(err && refused["code"] == "already_exists", "{refused}");
    assert_eq!(read(&root, "Notes/A.md"), "new\n");
}

#[test]
fn activity_golden_planner_history_reads_byte_for_byte_as_it_did() {
    let dir = fixture();
    let mut c = Client::start(dir.path());
    let task = activity::script(&mut |tool, args| {
        let (err, result) = c.call(tool, args);
        assert!(!err, "{tool}: {result}");
        result
    });
    let mut read = String::new();
    let mut entries = Vec::new();
    for (tool, args) in [
        (
            "list_planner_activity",
            json!({ "limit": 100, "include_snapshots": true }),
        ),
        ("planner_task_history", json!({ "id": task })),
    ] {
        let answer = c.request("tools/call", json!({ "name": tool, "arguments": args }));
        let text = answer["result"]["content"][0]["text"].as_str().unwrap();
        let value: Value = serde_json::from_str(text).unwrap();
        entries.extend(
            value
                .get("entries")
                .unwrap_or(&value)
                .as_array()
                .unwrap()
                .iter()
                .cloned(),
        );
        read.push_str(&format!("{tool}\n{text}\n"));
    }
    activity::assert_golden(
        "planner-activity-mcp.txt",
        &activity::normalized(&read, &entries),
    );
}
