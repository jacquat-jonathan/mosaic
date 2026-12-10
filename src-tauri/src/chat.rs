//! The chat panel's runner: starts Claude Code headless in the vault folder (`claude -p`, stream-json
//! output) with only Mosaic's MCP server, and streams what happens to the UI as `chat-event`s. What
//! the output means, and which tools the chat may use, is in `mosaic_core::chat`.

use crate::{AppState, bundled_cli};
use mosaic_core::Error;
use mosaic_core::chat::{ChatEvent, Launch, claude_args, parse_line, system_prompt};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, State};

type CmdResult<T> = Result<T, Error>;

#[derive(Default, specta::Type)]
pub struct ChatState {
    next: AtomicU64,
    /// Running answers: run id → process group id.
    runs: Mutex<HashMap<u64, u32>>,
}

#[derive(Serialize, Clone)]
struct ChatPayload {
    run: u64,
    event: ChatEvent,
}

#[derive(Serialize, specta::Type)]
pub struct ClaudeInfo {
    /// Where `claude` was found, if it was.
    path: Option<String>,
    version: Option<String>,
}

fn home() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
}

/// The folder Claude Code runs in: Mosaic's own and empty, never the vault, so nothing the vault
/// ships (`CLAUDE.md`, `.claude/`) configures it. Mosaic's MCP server is given the vault itself.
pub(crate) fn claude_dir() -> Result<PathBuf, Error> {
    let dir = mosaic_core::settings::app_support_dir()
        .ok_or_else(|| Error::Invalid("HOME is not set".into()))?
        .join("claude");
    std::fs::create_dir_all(&dir).map_err(|e| Error::Io {
        path: dir.display().to_string(),
        source: e,
    })?;
    Ok(dir)
}

/// The PATH Claude Code and its tools should see: the app starts with a minimal one.
pub(crate) fn path_env() -> String {
    let h = home();
    format!(
        "{}/.local/bin:{}/.claude/local:/opt/homebrew/bin:/usr/local/bin:{}",
        h.display(),
        h.display(),
        std::env::var("PATH").unwrap_or_default()
    )
}

/// Finds the `claude` command: the usual install places, then the login shell's PATH.
pub(crate) fn find_claude() -> Option<PathBuf> {
    // The login-shell lookup reads the person's whole profile (often 0.3–2 s), so a found path is
    // kept for the app run; it's looked up again if it disappears, and while none is found.
    static FOUND: Mutex<Option<PathBuf>> = Mutex::new(None);
    let mut found = FOUND.lock().unwrap_or_else(|p| p.into_inner());
    if found.as_ref().is_none_or(|p| !p.is_file()) {
        *found = detect_claude();
    }
    found.clone()
}

fn detect_claude() -> Option<PathBuf> {
    let h = home();
    for p in [
        h.join(".local/bin/claude"),
        h.join(".claude/local/claude"),
        PathBuf::from("/opt/homebrew/bin/claude"),
        PathBuf::from("/usr/local/bin/claude"),
    ] {
        if p.is_file() {
            return Some(p);
        }
    }
    let out = Command::new("/bin/zsh")
        .args(["-lc", "command -v claude"])
        .output()
        .ok()?;
    let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!p.is_empty() && out.status.success()).then(|| PathBuf::from(p))
}

/// The `mosaic` command for Claude Code's MCP config: the one bundled with the app, else the
/// installed one.
pub(crate) fn mosaic_cli() -> Option<PathBuf> {
    bundled_cli().or_else(|| {
        let p = home().join(".local/bin/mosaic");
        p.is_file().then_some(p)
    })
}

#[tauri::command(async)]
#[specta::specta]
pub fn chat_check() -> ClaudeInfo {
    let path = find_claude();
    let version = path.as_ref().and_then(|p| {
        let out = Command::new(p)
            .arg("--version")
            .env("PATH", path_env())
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    });
    ClaudeInfo {
        path: path.map(|p| p.display().to_string()),
        version,
    }
}

/// Sends a message: starts Claude Code (resuming `session` if given) and returns the run's id;
/// its events arrive as `chat-event`. With `agent`, the message runs that agent from `Agents/`.
#[tauri::command(async)]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub fn chat_send(
    app: AppHandle,
    state: State<AppState>,
    message: String,
    session: Option<String>,
    context: Vec<String>,
    active: Option<String>,
    agent: Option<String>,
    selection_path: Option<String>,
    selection_text: Option<String>,
    model: Option<String>,
) -> CmdResult<u64> {
    let ws = state.get()?;
    let claude = find_claude().ok_or_else(|| {
        Error::Invalid("Claude Code isn't installed: install it from claude.com/claude-code, run `claude` once in a terminal to log in, then try again.".into())
    })?;
    let mosaic = mosaic_cli().ok_or_else(|| {
        Error::Invalid("The mosaic command wasn't found: install it in Settings › AI first.".into())
    })?;
    // Kept fresh for Claude Code sessions people start in the vault; this one doesn't load them.
    let _ = ws.mirror_agents();
    let agent = match agent.as_deref().filter(|a| !a.is_empty()) {
        Some(name) => Some(ws.agent(name)?),
        None => None,
    };
    let prompt = match &agent {
        Some(a) => mosaic_core::agents::agent_prompt(a, Some(&message)),
        None => message,
    };
    // Where the person is (their note, attachments, selection) goes first, as one line of data.
    let prompt = match mosaic_core::chat::message_context(
        active.as_deref(),
        &context,
        selection_path.as_deref().zip(selection_text.as_deref()),
    ) {
        Some(line) => format!("{line}\n\n{prompt}"),
        None => prompt,
    };
    let root = ws.vault.root().to_path_buf();
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mcp = serde_json::json!({
        "mcpServers": { "mosaic": {
            "command": mosaic.display().to_string(),
            "args": mcp_args(&root, agent.as_ref()),
        }}
    });
    let args = claude_args(&Launch {
        mcp_config: &mcp.to_string(),
        system_prompt: &system_prompt(&name),
        // A chat is attended, so it keeps the web, unless it runs a workflow that doesn't have it.
        // It reads the vault only through Mosaic.
        web: agent.as_ref().is_none_or(|a| a.web),
        model: model.as_deref().filter(|m| !m.trim().is_empty()),
        resume: session.as_deref().filter(|s| !s.is_empty()),
    })
    .map_err(Error::Invalid)?;
    let mut cmd = Command::new(claude);
    cmd.args(args);
    let mut child = cmd
        .current_dir(claude_dir()?)
        .env("PATH", path_env())
        .env(
            mosaic_core::api::PROPOSAL_SESSION_ENV,
            uuid::Uuid::new_v4().to_string(),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .spawn()
        .map_err(|e| Error::Invalid(format!("couldn't start Claude Code: {e}")))?;
    // The message goes in on stdin, so one starting with "-" isn't taken for an option.
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(prompt.as_bytes());
    }
    let chats = tauri::Manager::state::<ChatState>(&app);
    let run = chats.next.fetch_add(1, Ordering::SeqCst) + 1;
    chats
        .runs
        .lock()
        .expect("chat lock")
        .insert(run, child.id());
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    std::thread::spawn(move || {
        let emit = |event: ChatEvent| {
            let _ = app.emit("chat-event", ChatPayload { run, event });
        };
        let err_tail = std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut e) = stderr {
                let _ = e.read_to_string(&mut s);
            }
            s
        });
        let mut done = false;
        if let Some(out) = stdout {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                for event in parse_line(&line) {
                    done |= matches!(event, ChatEvent::Done { .. });
                    emit(event);
                }
            }
        }
        let status = child.wait();
        let stderr = err_tail.join().unwrap_or_default();
        let stopped = {
            let chats = tauri::Manager::state::<ChatState>(&app);
            let mut runs = chats.runs.lock().expect("chat lock");
            runs.remove(&run).is_none()
        };
        if !done {
            let error = if stopped {
                "Stopped.".to_string()
            } else {
                let tail: String = stderr
                    .trim()
                    .lines()
                    .rev()
                    .take(4)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                match status {
                    Ok(s) if s.success() => "Claude Code ended without an answer.".into(),
                    _ if tail.is_empty() => "Claude Code stopped with an error.".into(),
                    _ => tail,
                }
            };
            emit(ChatEvent::Done {
                session_id: None,
                cost_usd: None,
                error: Some(error),
            });
        }
    });
    Ok(run)
}

/// The Mosaic MCP server's arguments for a chat. A workflow run from the chat gets the same
/// limits as in Workflows: only its `may-change` folders and app data are changed directly, and
/// every other change is proposed for review.
fn mcp_args(root: &std::path::Path, agent: Option<&mosaic_core::agents::Agent>) -> Vec<String> {
    let mut args = vec!["--vault".to_string(), root.display().to_string()];
    if let Some(agent) = agent {
        for entry in mosaic_core::tessera::workflow_may_change(agent) {
            args.push("--may-change".into());
            args.push(entry);
        }
    }
    args.push("mcp".into());
    args
}

/// Stops an answer: kills Claude Code's whole process group.
#[tauri::command(async)]
#[specta::specta]
pub fn chat_stop(chats: State<ChatState>, run: u64) -> CmdResult<()> {
    if let Some(pgid) = chats.runs.lock().expect("chat lock").remove(&run) {
        let _ = Command::new("kill")
            .args(["-TERM", "--", &format!("-{pgid}")])
            .status();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_workflow_in_the_chat_keeps_its_may_change_limits() {
        let root = std::path::Path::new("/v");
        assert_eq!(mcp_args(root, None), ["--vault", "/v", "mcp"]);
        let agent = mosaic_core::agents::parse_agent(
            "Agents/Weekly.md",
            "Weekly",
            false,
            "---\nmay-change:\n  - Reviews\n  - \"planner:\"\n---\nDo it.\n",
        );
        assert_eq!(
            mcp_args(root, Some(&agent)),
            [
                "--vault",
                "/v",
                "--may-change",
                "Reviews",
                "--may-change",
                "planner:",
                "mcp"
            ]
        );
        assert!(!agent.web);
        // Adding a calendar feed downloads from the web: only with `web: true`.
        let feeds = |web: &str| {
            let text =
                format!("---\nweb: {web}\nmay-change:\n  - \"subscriptions:\"\n---\nDo it.\n");
            mcp_args(
                root,
                Some(&mosaic_core::agents::parse_agent(
                    "Agents/F.md",
                    "F",
                    false,
                    &text,
                )),
            )
        };
        assert!(!feeds("false").contains(&"subscriptions:".to_string()));
        assert!(feeds("true").contains(&"subscriptions:".to_string()));
        // No `may-change`: nothing is changed directly.
        let agent = mosaic_core::agents::parse_agent("Agents/Sum.md", "Sum", false, "Sum up.\n");
        assert_eq!(
            mcp_args(root, Some(&agent)),
            [
                "--vault",
                "/v",
                "--may-change",
                mosaic_core::tessera::NO_DIRECT_WRITES,
                "mcp"
            ]
        );
    }
}
