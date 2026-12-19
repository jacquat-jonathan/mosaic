//! `mosaic doctor`: one look at everything that makes the command line, the search index and the AI
//! connections work on this computer, each line with what to do when it doesn't.

use anyhow::Result;
use mosaic_core::mcp_setup::{self, DesktopState, ServerEntry};
use mosaic_core::settings::Settings;
use mosaic_core::skill::{self, SkillState};
use mosaic_core::{Workspace, diag, version};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Level {
    Ok,
    /// Works, but something deserves a look.
    Warn,
    /// Mosaic can't do its job until this is fixed: `doctor` exits 1.
    Fail,
}

#[derive(Serialize)]
struct Check {
    name: &'static str,
    level: Level,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    fix: Option<String>,
}

fn check(name: &'static str, level: Level, message: impl Into<String>) -> Check {
    Check {
        name,
        level,
        message: message.into(),
        fix: None,
    }
}

impl Check {
    fn fix(mut self, fix: impl Into<String>) -> Self {
        self.fix = Some(fix.into());
        self
    }
}

pub fn run(vault: Option<PathBuf>, json: bool) -> Result<()> {
    let exe = std::env::current_exe()
        .and_then(std::fs::canonicalize)
        .unwrap_or_else(|_| PathBuf::from("mosaic"));
    let mut checks = vec![version_check(&exe)];
    checks.extend(link_check());
    let (vault_line, ws) = vault_check(vault);
    checks.push(vault_line);
    if let Some(ws) = &ws {
        checks.push(index_check(ws));
        checks.extend(moves_check(ws));
    }
    checks.extend(desktop_check(&exe));
    checks.extend(skill_check());
    checks.extend(log_check());

    let failed = checks.iter().any(|c| c.level == Level::Fail);
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({ "ok": !failed, "checks": checks }))?
        );
    } else {
        let width = checks.iter().map(|c| c.name.len()).max().unwrap_or(0);
        for c in &checks {
            let level = match c.level {
                Level::Ok => "ok  ",
                Level::Warn => "warn",
                Level::Fail => "FAIL",
            };
            println!("{level}  {:width$}  {}", c.name, c.message);
            if let Some(fix) = &c.fix {
                println!("      {:width$}  → {fix}", "");
            }
        }
    }
    if failed {
        std::process::exit(1);
    }
    Ok(())
}

fn version_check(exe: &Path) -> Check {
    let here = format!("mosaic {} ({})", mosaic_core::VERSION, exe.display());
    match (version::app_ahead(), Settings::load().app_version) {
        (Some(app), _) => check("version", Level::Warn, format!("{here} is older than the Mosaic app ({app})"))
            .fix("use the app's own copy (Mosaic › AI › Connections installs it), or update the one on your PATH"),
        (None, Some(app)) => check("version", Level::Ok, format!("{here}; the app is {app}")),
        (None, None) => check(
            "version",
            Level::Ok,
            format!("{here}; the app hasn't recorded its version yet (it does when it starts)"),
        ),
    }
}

/// `~/.local/bin/mosaic`, the link the app installs. Not having one is fine.
fn link_check() -> Option<Check> {
    let link = PathBuf::from(std::env::var_os("HOME")?).join(".local/bin/mosaic");
    let shown = link.display();
    Some(match std::fs::read_link(&link) {
        Ok(target) if target.exists() => check(
            "command",
            Level::Ok,
            format!("{shown} links to {}", target.display()),
        ),
        Ok(target) => check(
            "command",
            Level::Warn,
            format!(
                "{shown} links to {}, which is gone (the app was moved or renamed)",
                target.display()
            ),
        )
        .fix("install the command again from Mosaic › AI › Connections"),
        Err(_) if link.exists() => check(
            "command",
            Level::Warn,
            format!(
                "{shown} is a copy, not a link into the app: it won't follow the app's updates"
            ),
        )
        .fix("install the command again from Mosaic › AI › Connections"),
        Err(_) => check(
            "command",
            Level::Ok,
            format!("{shown} isn't installed (optional: Mosaic › AI › Connections)"),
        ),
    })
}

fn vault_check(flag: Option<PathBuf>) -> (Check, Option<Workspace>) {
    let (root, why) = match flag {
        Some(root) => (root, "from --vault or $MOSAIC_VAULT"),
        None => match Settings::load().last_vault {
            Some(root) => (root, "the vault open in the Mosaic app"),
            None => {
                let line = check(
                    "vault",
                    Level::Warn,
                    "no vault: none was given and the app hasn't opened one",
                )
                .fix("open a vault in the Mosaic app once, or pass --vault <folder>");
                return (line, None);
            }
        },
    };
    match Workspace::open(&root) {
        Ok(ws) => (
            check("vault", Level::Ok, format!("{} ({why})", root.display())),
            Some(ws),
        ),
        Err(e) => (
            check(
                "vault",
                Level::Fail,
                format!("{} ({why}) can't be opened: {e}", root.display()),
            )
            .fix("check that the folder exists and is mounted, or pass --vault <folder>"),
            None,
        ),
    }
}

fn index_check(ws: &Workspace) -> Check {
    let watching = ws.index().watched_within(crate::mcp::APP_HEARTBEAT_AGE);
    // What any index-backed command does first when the app isn't keeping the index current.
    let synced = watching || ws.sync(|_, _| {}).is_ok();
    let health = ws.index_health();
    let kept = if watching {
        "the app is keeping it current"
    } else {
        "the app isn't running on this vault, so commands bring it up to date themselves"
    };
    if !synced {
        return check(
            "index",
            Level::Fail,
            "the search index couldn't be brought up to date",
        )
        .fix("mosaic index rebuild");
    }
    if let Some(problem) = &health.diagnostic {
        return check(
            "index",
            Level::Warn,
            format!(
                "the search index reported a problem ({}); {kept}",
                problem.error_code
            ),
        )
        .fix("mosaic index rebuild");
    }
    if health.unreadable > 0 {
        return check(
            "index",
            Level::Warn,
            format!(
                "{} files or folders couldn't be read and aren't searchable; {kept}",
                health.unreadable
            ),
        )
        .fix("check their permissions, or that iCloud has downloaded them");
    }
    check(
        "index",
        Level::Ok,
        format!("the search index is healthy; {kept}"),
    )
}

fn moves_check(ws: &Workspace) -> Option<Check> {
    let unfinished = ws.files.unfinished_renames().ok()?;
    (!unfinished.is_empty()).then(|| {
        check(
            "links",
            Level::Warn,
            format!(
                "{} moves left links that weren't rewritten",
                unfinished.len()
            ),
        )
        .fix("mosaic links unfinished, then mosaic links fix <id>")
    })
}

fn desktop_check(exe: &Path) -> Option<Check> {
    let path = mcp_setup::claude_desktop_config_path()?;
    let status = mcp_setup::desktop_status(&path, &ServerEntry::for_cli(exe));
    Some(match status.state {
        DesktopState::Missing | DesktopState::NotConfigured => check(
            "claude-desktop",
            Level::Ok,
            "Claude Desktop isn't connected to Mosaic (optional: Mosaic › AI › Connections)",
        ),
        DesktopState::Configured => check(
            "claude-desktop",
            Level::Ok,
            "Claude Desktop runs this mosaic",
        ),
        DesktopState::Different { entry } => {
            let runs = format!("{} {}", entry.command, entry.args.join(" "));
            if Path::new(&entry.command).exists() {
                check(
                    "claude-desktop",
                    Level::Ok,
                    format!("Claude Desktop runs its own registration: {runs}"),
                )
            } else {
                check(
                    "claude-desktop",
                    Level::Warn,
                    format!("Claude Desktop runs {runs}, which is gone"),
                )
                .fix("connect it again from Mosaic › AI › Connections")
            }
        }
        DesktopState::Invalid { error } => check(
            "claude-desktop",
            Level::Warn,
            format!("Claude Desktop's config file can't be read ({error})"),
        )
        .fix(format!("fix or remove {}", path.display())),
    })
}

fn skill_check() -> Option<Check> {
    let status = skill::status(&skill::default_dir()?);
    Some(match status.state {
        SkillState::Missing => check(
            "skill",
            Level::Ok,
            "the Claude Code skill isn't installed (optional: mosaic skill install)",
        ),
        SkillState::Current => check(
            "skill",
            Level::Ok,
            format!("the Claude Code skill is current ({})", status.path),
        ),
        SkillState::Outdated => check(
            "skill",
            Level::Warn,
            "the Claude Code skill is from another version",
        )
        .fix("mosaic skill install"),
        SkillState::Foreign => check(
            "skill",
            Level::Ok,
            format!(
                "{} holds a skill Mosaic didn't write; it is left alone",
                status.path
            ),
        ),
    })
}

/// What the diagnostics log holds: crashes and slow tool calls, counted, never their text.
fn log_check() -> Option<Check> {
    let path = diag::log_file()?;
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Some(check(
            "log",
            Level::Ok,
            format!("nothing logged yet ({})", path.display()),
        ));
    };
    let (panics, slow) = count_codes(&text);
    Some(check(
        "log",
        Level::Ok,
        format!(
            "{} (crashes recorded: {panics}, slow tool calls: {slow})",
            path.display()
        ),
    ))
}

/// How many log lines record a crash, and how many a slow tool call.
fn count_codes(log: &str) -> (usize, usize) {
    let mut counts = (0, 0);
    for line in log.lines() {
        let Ok(entry) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        match entry["code"].as_str() {
            Some("panic") => counts.0 += 1,
            Some("slow_tool") => counts.1 += 1,
            _ => {}
        }
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_log_is_counted_by_code_and_unreadable_lines_are_skipped() {
        let log = "{\"code\":\"panic\"}\nnot json\n{\"code\":\"slow_tool\"}\n{\"code\":\"slow_tool\"}\n{\"code\":\"tool_call\"}\n";
        assert_eq!(count_codes(log), (1, 2));
    }
}
