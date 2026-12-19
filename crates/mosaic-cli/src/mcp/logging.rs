//! Logging: the answer to a tool call that panicked, and rmcp's warnings on stderr.

use super::*;

/// The answer to a tool call that panicked: `{"code":"internal"}`. The panic hook has already
/// written the panic and where it happened to the diagnostics log.
pub(super) fn internal_failure(tool: &str) -> CallToolResult {
    CallToolResult::error(vec![ContentBlock::text(
        serde_json::json!({
            "code": "internal",
            "message": format!("{tool} failed unexpectedly; details are in ~/Library/Logs/Mosaic/mosaic.log"),
        })
        .to_string(),
    )])
}

/// A tool call this slow is written to the diagnostics log, so a slow vault can be told from a slow
/// client.
const SLOW_CALL: Duration = Duration::from_secs(1);
/// Set to record every tool call, not only the slow ones.
const LOG_CALLS_ENV: &str = "MOSAIC_LOG_TOOL_CALLS";

/// What to write to the log for a call that took `took`: nothing for an ordinary one. Only the
/// tool's name, the time and whether it failed, never what was asked or answered.
pub(super) fn call_entry(
    tool: &str,
    took: Duration,
    failed: bool,
    every: bool,
) -> Option<(&'static str, String)> {
    let code = if took >= SLOW_CALL {
        "slow_tool"
    } else if every {
        "tool_call"
    } else {
        return None;
    };
    let outcome = if failed { "error" } else { "ok" };
    Some((
        code,
        format!("{tool} took {} ms ({outcome})", took.as_millis()),
    ))
}

pub(super) fn record_call(tool: &str, took: Duration, failed: bool) {
    let every = std::env::var_os(LOG_CALLS_ENV).is_some_and(|v| !v.is_empty() && v != "0");
    if let Some((code, message)) = call_entry(tool, took, failed, every) {
        mosaic_core::diag::record("mcp", code, &message);
    }
}

/// rmcp reports dropped or unreadable messages and transport errors only through `tracing`. This
/// prints warnings and errors to stderr, which MCP clients keep in their server logs (stdout
/// carries the protocol).
pub fn log_warnings_to_stderr() {
    let _ = tracing::subscriber::set_global_default(StderrWarnings);
}

pub(super) struct StderrWarnings;

struct Message(String);

impl tracing::field::Visit for Message {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        use std::fmt::Write;
        let sep = if self.0.is_empty() { "" } else { " " };
        if field.name() == "message" {
            let _ = write!(self.0, "{sep}{value:?}");
        } else {
            let _ = write!(self.0, "{sep}{}={value:?}", field.name());
        }
    }
}

impl StderrWarnings {
    pub(super) fn line(event: &tracing::Event<'_>) -> String {
        let mut message = Message(String::new());
        event.record(&mut message);
        let meta = event.metadata();
        format!(
            "mosaic mcp: {} {}: {}",
            meta.level(),
            meta.target(),
            message.0
        )
    }
}

impl tracing::Subscriber for StderrWarnings {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        *metadata.level() <= tracing::Level::WARN
    }
    fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
        Some(tracing::level_filters::LevelFilter::WARN)
    }
    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        eprintln!("{}", Self::line(event));
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}
