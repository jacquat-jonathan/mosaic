//! One diagnostics log shared by the app, the CLI and the MCP server, so a failure that happens out
//! of sight (a background thread, an agent's request) leaves evidence: one JSON line per event in
//! `~/Library/Logs/Mosaic/mosaic.log`, with time, process, component, a stable code and a message.
//! The file is rotated at [`MAX_BYTES`], keeping one older file. Messages are redacted: the home
//! folder becomes `~`, and they are cut to [`MAX_MESSAGE`] characters.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// The log is renamed to `mosaic.log.1` (replacing an older one) once it reaches this size.
pub const MAX_BYTES: u64 = 1024 * 1024;
/// Longer messages are cut, so one runaway error can't fill the log.
pub const MAX_MESSAGE: usize = 2000;
const FILE: &str = "mosaic.log";

/// Where the log lives. `MOSAIC_LOG_DIR` overrides it (used by tests).
pub fn log_dir() -> Option<PathBuf> {
    if cfg!(test) {
        return Some(std::env::temp_dir().join("mosaic-diag-tests"));
    }
    if let Some(dir) = std::env::var_os("MOSAIC_LOG_DIR") {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Logs/Mosaic"))
}

/// The log file itself, for "Reveal logs".
pub fn log_file() -> Option<PathBuf> {
    log_dir().map(|dir| dir.join(FILE))
}

static PROCESS: OnceLock<&'static str> = OnceLock::new();

/// Names this process in every line it writes (`app`, `mcp`, `cli`). Set once, at start.
pub fn set_process(name: &'static str) {
    let _ = PROCESS.set(name);
}

/// Appends one event. Never fails: a log that can't be written must not break what it describes.
pub fn record(component: &str, code: &str, message: &str) {
    if let Some(dir) = log_dir() {
        let process = PROCESS.get().copied().unwrap_or("mosaic");
        let home = std::env::var_os("HOME").map(PathBuf::from);
        let line = entry(
            &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            process,
            component,
            code,
            &redact(message, home.as_deref()),
        );
        let _ = append(&dir, &line);
    }
}

fn entry(time: &str, process: &str, component: &str, code: &str, message: &str) -> String {
    serde_json::json!({
        "time": time,
        "process": process,
        "pid": std::process::id(),
        "component": component,
        "code": code,
        "message": message,
    })
    .to_string()
}

fn redact(message: &str, home: Option<&Path>) -> String {
    let mut text = match home.map(|h| h.to_string_lossy()) {
        Some(home) if home.len() > 1 => message.replace(home.trim_end_matches('/'), "~"),
        _ => message.to_string(),
    };
    if let Some((cut, _)) = text.char_indices().nth(MAX_MESSAGE) {
        text.truncate(cut);
        text.push('…');
    }
    text
}

fn append(dir: &Path, line: &str) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(FILE);
    if std::fs::metadata(&path).is_ok_and(|m| m.len() >= MAX_BYTES) {
        std::fs::rename(&path, dir.join(format!("{FILE}.1")))?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    // One write per line, so lines from several processes don't interleave.
    file.write_all(format!("{line}\n").as_bytes())
}

/// Told about each panic: the component (thread name) and the message.
pub type PanicListener = Box<dyn Fn(&str, &str) + Send + Sync>;

/// Records every panic (with its thread's name as the component) before the default report runs.
/// `also` runs after the record, for example to tell the UI.
pub fn install_panic_hook(also: Option<PanicListener>) {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if CONTAINED.with(std::cell::Cell::get) {
            return;
        }
        let thread = std::thread::current();
        let component = thread.name().unwrap_or("unnamed thread").to_string();
        let message = panic_message(info);
        record(&component, "panic", &message);
        if let Some(also) = &also {
            also(&component, &message);
        }
        previous(info);
    }));
}

thread_local! {
    /// Set while [`contain_panics`] runs: a panic there is expected and handled, not a crash.
    static CONTAINED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `work`, turning a panic into `None` without recording or reporting it. For third-party
/// parsers that panic on malformed input (a damaged PDF) where the caller has a fallback.
pub fn contain_panics<T>(work: impl FnOnce() -> T) -> Option<T> {
    let before = CONTAINED.with(|c| c.replace(true));
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).ok();
    CONTAINED.with(|c| c.set(before));
    result
}

fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    let payload = info.payload();
    let what = payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".into());
    match info.location() {
        Some(at) => format!("{what} (at {}:{})", at.file(), at.line()),
        None => what,
    }
}

/// Starts a long-lived background thread named `component`, so a panic in it is recorded under
/// that name by [`install_panic_hook`].
pub fn spawn<T: Send + 'static>(
    component: &str,
    work: impl FnOnce() -> T + Send + 'static,
) -> std::thread::JoinHandle<T> {
    std::thread::Builder::new()
        .name(component.into())
        .spawn(work)
        .expect("couldn't start a background thread")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(dir: &Path, name: &str) -> Vec<serde_json::Value> {
        std::fs::read_to_string(dir.join(name))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn events_are_json_lines_with_a_stable_code() {
        let dir = tempfile::tempdir().unwrap();
        let line = entry(
            "2026-12-10T10:00:00.000Z",
            "app",
            "indexing",
            "panic",
            "boom",
        );
        append(dir.path(), &line).unwrap();
        append(
            dir.path(),
            &entry("t", "mcp", "tool", "internal", "two\nlines"),
        )
        .unwrap();
        let logged = lines(dir.path(), FILE);
        assert_eq!(logged.len(), 2);
        assert_eq!(logged[0]["component"], "indexing");
        assert_eq!(logged[0]["code"], "panic");
        assert_eq!(logged[0]["process"], "app");
        assert_eq!(logged[1]["message"], "two\nlines");
    }

    #[test]
    fn the_log_rotates_and_keeps_one_older_file() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE), vec![b'x'; MAX_BYTES as usize]).unwrap();
        append(dir.path(), &entry("t", "app", "c", "first", "m")).unwrap();
        assert_eq!(lines(dir.path(), FILE).len(), 1);
        let old = std::fs::metadata(dir.path().join(format!("{FILE}.1"))).unwrap();
        assert_eq!(old.len(), MAX_BYTES);
        // The next rotation replaces the older file; there is never more than one.
        std::fs::write(dir.path().join(FILE), vec![b'y'; MAX_BYTES as usize]).unwrap();
        append(dir.path(), &entry("t", "app", "c", "second", "m")).unwrap();
        let entries = std::fs::read_dir(dir.path()).unwrap().count();
        assert_eq!(entries, 2);
        assert_eq!(lines(dir.path(), FILE)[0]["code"], "second");
    }

    #[test]
    fn messages_hide_the_home_folder_and_are_capped() {
        let home = Path::new("/Users/someone");
        assert_eq!(
            redact("can't read /Users/someone/Notes/a.md", Some(home)),
            "can't read ~/Notes/a.md"
        );
        let long = "é".repeat(MAX_MESSAGE + 10);
        let cut = redact(&long, None);
        assert_eq!(cut.chars().count(), MAX_MESSAGE + 1);
        assert!(cut.ends_with('…'));
    }

    #[test]
    fn a_panic_in_a_named_thread_is_reported_under_its_name() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        install_panic_hook(Some(Box::new(move |component, message| {
            sink.lock()
                .unwrap()
                .push((component.to_string(), message.to_string()));
        })));
        let result = spawn("diag-test-worker", || panic!("worker failed")).join();
        let _ = std::panic::take_hook();
        assert!(result.is_err());
        let seen = seen.lock().unwrap();
        let (component, message) = seen
            .iter()
            .find(|(c, _)| c == "diag-test-worker")
            .expect("the panic was reported");
        assert_eq!(component, "diag-test-worker");
        assert!(message.starts_with("worker failed (at "), "{message}");
    }
}
