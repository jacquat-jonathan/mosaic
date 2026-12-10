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

/// How long a failed lookup is trusted: one lookup reads the person's shell profiles.
const MISS_TTL: std::time::Duration = std::time::Duration::from_secs(30);

/// Finds the `claude` command: the usual install places, then the login shell's PATH.
pub(crate) fn find_claude() -> Option<PathBuf> {
    // The shell lookup reads the person's whole profile (often 0.3–2 s), so a found path is kept
    // for the app run (looked up again if it disappears), and a miss for `MISS_TTL`: a vault whose
    // new notes start workflows doesn't run the shell for each one.
    static FOUND: Mutex<Option<(Option<PathBuf>, std::time::Instant)>> = Mutex::new(None);
    let mut found = FOUND.lock().unwrap_or_else(|p| p.into_inner());
    let fresh = match &*found {
        Some((Some(path), _)) => path.is_file(),
        Some((None, at)) => at.elapsed() < MISS_TTL,
        None => false,
    };
    if !fresh {
        *found = Some((detect_claude(), std::time::Instant::now()));
    }
    found.as_ref().and_then(|(path, _)| path.clone())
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
    // A login shell first; then an interactive one too, for installs (nvm, …) set up in `.zshrc`.
    ["-lc", "-lic"]
        .into_iter()
        .find_map(|flags| shell_answer(&shell_lookup(flags)?))
}

/// What `command -v claude` prints in zsh with `flags`, or nothing after a few seconds.
fn shell_lookup(flags: &str) -> Option<String> {
    let mut child = Command::new("/bin/zsh")
        .args([flags, "command -v claude"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) | Err(_) => return None,
            Ok(None) if std::time::Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(std::time::Duration::from_millis(20)),
        }
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    Some(out)
}

/// The path in a shell's answer: its last line, if that is an absolute path to a file. An alias or
/// a function (`claude: aliased to …`), or a profile's own output, is no path.
fn shell_answer(out: &str) -> Option<PathBuf> {
    let line = out.lines().map(str::trim).rfind(|l| !l.is_empty())?;
    let path = PathBuf::from(line);
    (path.is_absolute() && path.is_file()).then_some(path)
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
    let version = path.as_ref().and_then(|p| claude_version(p));
    ClaudeInfo {
        path: path.map(|p| p.display().to_string()),
        version,
    }
}

/// `claude --version`, kept while the same file is there: the UI checks often, and each check would
/// otherwise start a process. An update of Claude Code changes the file, so it is asked again.
fn claude_version(path: &std::path::Path) -> Option<String> {
    type Seen = (PathBuf, Option<std::time::SystemTime>, Option<String>);
    static SEEN: Mutex<Option<Seen>> = Mutex::new(None);
    let modified = std::fs::metadata(path).and_then(|m| m.modified()).ok();
    let mut seen = SEEN.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((p, m, version)) = &*seen
        && p == path
        && *m == modified
    {
        return version.clone();
    }
    let version = Command::new(path)
        .arg("--version")
        .env("PATH", path_env())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string());
    *seen = Some((path.to_path_buf(), modified, version.clone()));
    version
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
    let prompt = match agent.as_deref().filter(|a| !a.is_empty()) {
        Some(name) => mosaic_core::agents::agent_prompt(&ws.agent(name)?, Some(&message)),
        None => message,
    };
    let root = ws.vault.root().to_path_buf();
    let name = root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let mcp = serde_json::json!({
        "mcpServers": { "mosaic": {
            "command": mosaic.display().to_string(),
            "args": ["--vault", root.display().to_string(), "mcp"],
        }}
    });
    let args = claude_args(&Launch {
        mcp_config: &mcp.to_string(),
        system_prompt: &system_prompt(
            &name,
            active.as_deref(),
            &context,
            selection_path.as_deref().zip(selection_text.as_deref()),
        ),
        // A chat is attended, so it keeps the web; it reads the vault only through Mosaic.
        web: true,
        model: model.as_deref().filter(|m| !m.trim().is_empty()),
        resume: session.as_deref().filter(|s| !s.is_empty()),
    })
    .map_err(Error::Invalid)?;
    let mut cmd = Command::new(claude);
    cmd.args(args);
    let mut child = cmd
        .current_dir(claude_dir()?)
        .env("PATH", path_env())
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
    fn only_an_absolute_path_to_a_file_is_taken_from_the_shell() {
        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join("claude");
        std::fs::write(&claude, "").unwrap();
        let path = claude.display().to_string();
        // A profile that prints something first.
        assert_eq!(
            shell_answer(&format!("Welcome!\n{path}\n")),
            Some(claude.clone())
        );
        assert_eq!(shell_answer("claude: aliased to npx claude"), None);
        assert_eq!(shell_answer("claude () {\n  npx claude\n}"), None);
        assert_eq!(shell_answer("bin/claude"), None);
        assert_eq!(
            shell_answer(&dir.path().join("missing").display().to_string()),
            None
        );
        assert_eq!(shell_answer(""), None);
    }

    #[test]
    fn the_version_is_asked_once_per_file() {
        let dir = tempfile::tempdir().unwrap();
        let claude = dir.path().join("claude");
        let count = dir.path().join("count");
        std::fs::write(
            &claude,
            format!("#!/bin/sh\necho x >> '{}'\necho 2.1.0\n", count.display()),
        )
        .unwrap();
        std::fs::set_permissions(&claude, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        assert_eq!(claude_version(&claude).as_deref(), Some("2.1.0"));
        assert_eq!(claude_version(&claude).as_deref(), Some("2.1.0"));
        assert_eq!(std::fs::read_to_string(&count).unwrap().lines().count(), 1);
    }
}
