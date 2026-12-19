use super::*;

#[test]
fn a_tool_that_panics_is_answered_with_an_internal_error() {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .build()
        .unwrap();
    let answer = runtime
        .block_on(contained("broken_tool", || panic!("tool bug")))
        .expect("an answer, not a protocol error");
    let text = format!("{answer:?}");
    assert!(text.contains("is_error: Some(true)"), "{text}");
    assert!(text.contains(r#"\"code\":\"internal\""#), "{text}");
    assert!(text.contains("broken_tool"), "{text}");
    let fine = runtime
        .block_on(contained("fine", || {
            Ok(CallToolResult::success(vec![ContentBlock::text("ok")]).into())
        }))
        .unwrap();
    assert!(!format!("{fine:?}").contains("internal"));
}

#[test]
fn rmcp_warnings_reach_stderr_but_chatter_does_not() {
    use tracing::Subscriber;
    let warn = tracing::Metadata::new(
        "w",
        "rmcp::transport",
        tracing::Level::WARN,
        None,
        None,
        None,
        tracing::field::FieldSet::new(&[], tracing::callsite::Identifier(&CALLSITE)),
        tracing::metadata::Kind::EVENT,
    );
    assert!(StderrWarnings.enabled(&warn));
    assert_eq!(
        StderrWarnings.max_level_hint(),
        Some(tracing::level_filters::LevelFilter::WARN)
    );
    tracing::subscriber::with_default(Capture, || {
        tracing::warn!(target: "rmcp::service", size = 3, "line too long; dropped");
        tracing::info!("not shown");
    });
    let lines = CAPTURED.lock().unwrap().clone();
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(
        lines[0],
        "mosaic mcp: WARN rmcp::service: line too long; dropped size=3"
    );
}

struct Callsite;
static CALLSITE: Callsite = Callsite;
impl tracing::callsite::Callsite for Callsite {
    fn set_interest(&self, _: tracing::subscriber::Interest) {}
    fn metadata(&self) -> &tracing::Metadata<'_> {
        unreachable!()
    }
}

static CAPTURED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// `StderrWarnings`, with its lines kept for the test instead of printed.
struct Capture;
impl tracing::Subscriber for Capture {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        StderrWarnings.enabled(metadata)
    }
    fn new_span(&self, a: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        StderrWarnings.new_span(a)
    }
    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
    fn event(&self, event: &tracing::Event<'_>) {
        CAPTURED.lock().unwrap().push(StderrWarnings::line(event));
    }
    fn enter(&self, _: &tracing::span::Id) {}
    fn exit(&self, _: &tracing::span::Id) {}
}

#[test]
fn resource_uris_round_trip() {
    for p in ["Home.md", "Folder/My note #1?.md", "Ünïcode/100% done.md"] {
        assert_eq!(resource_path(&resource_uri(p)).as_deref(), Some(p));
    }
    assert_eq!(
        resource_path("mosaic:///a%2"),
        Some("a%2".into()),
        "a broken escape stays as text"
    );
    assert_eq!(resource_path("file:///x"), None);
}

/// Every `ws()` in a call uses the vault `call_tool` resolved for it, even if the app switches
/// vaults meanwhile.
#[tokio::test]
async fn a_call_keeps_the_vault_it_started_with_when_the_app_switches() {
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    std::fs::write(a.path().join("Only in A.md"), "a\n").unwrap();
    let mcp = MosaicMcp::new(
        Some(open_for_agent(a.path(), None).unwrap()),
        VaultMode::Pinned,
        Some(a.path().to_path_buf()),
        None,
    );
    let started = mcp.workspace().unwrap();
    let read = |mcp: MosaicMcp| async move {
        mcp.read_file(Parameters(files::ReadArgs {
            path: "Only in A.md".into(),
            ..Default::default()
        }))
        .await
    };
    let switched = mcp.clone();
    let during = CALL_WS
        .scope(started, async move {
            // The person opens another vault while the call runs.
            *switched.ws.write().unwrap() = Some(Arc::new(open_for_agent(b.path(), None).unwrap()));
            read(switched).await
        })
        .await;
    assert!(during.is_ok(), "{during:?}");
    // The next call starts in the vault that is open now.
    assert!(read(mcp).await.is_err());
}

/// The server answers the handshake before walking the vault: opening it doesn't index, and
/// the first index-backed call does.
#[tokio::test]
async fn opening_doesnt_index_and_the_first_search_does() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("Note.md"), "findme\n").unwrap();
    let ws = open_for_agent(dir.path(), None).unwrap();
    assert_eq!(ws.index().hash_of("Note.md").unwrap(), None);
    let mcp = MosaicMcp::new(
        Some(ws),
        VaultMode::Pinned,
        Some(dir.path().to_path_buf()),
        None,
    );
    let found = mcp
        .search(Parameters(SearchArgs {
            query: "findme".into(),
            limit: None,
            offset: None,
        }))
        .await
        .unwrap();
    assert!(found.contains("Note.md"), "{found}");
}

/// Ordinary calls leave no trace; slow ones are named with their time and outcome, and nothing of
/// what was asked or answered.
#[test]
fn only_slow_tool_calls_are_logged_unless_every_call_is_asked_for() {
    use logging::call_entry;
    assert_eq!(
        call_entry("search", Duration::from_millis(40), false, false),
        None
    );
    assert_eq!(
        call_entry("search", Duration::from_millis(1500), false, false),
        Some(("slow_tool", "search took 1500 ms (ok)".to_string()))
    );
    assert_eq!(
        call_entry("search", Duration::from_millis(40), true, true),
        Some(("tool_call", "search took 40 ms (error)".to_string()))
    );
    // Slow stays "slow" when every call is logged, so counting slow ones still works.
    assert_eq!(
        call_entry("rebuild_index", Duration::from_secs(3), false, true)
            .unwrap()
            .0,
        "slow_tool"
    );
}

/// The command line's in-process server answers a call, refuses what a client would be refused,
/// and never names a client in the history.
#[test]
fn the_in_process_server_runs_a_tool_like_a_client_would() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("Note.md"), "# Note\n\nfindme\n").unwrap();
    let ws = Workspace::open(dir.path())
        .unwrap()
        .with_source(mosaic_core::history::Source::Cli);
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        // A handshake that waited on the other side would hang here, not fail.
        let start = Local::start(ws, dir.path().to_path_buf(), None);
        let mut server = tokio::time::timeout(Duration::from_secs(20), start)
            .await
            .expect("the handshake finishes")
            .unwrap();

        let read = server
            .call("read_file", serde_json::json!({ "path": "Note.md" }))
            .await
            .unwrap();
        assert!(
            read["content"].as_str().unwrap().contains("findme"),
            "{read}"
        );

        let missing = server
            .call("read_file", serde_json::json!({ "path": "Nope.md" }))
            .await
            .unwrap_err();
        let failure = missing
            .downcast_ref::<ToolFailure>()
            .expect("a tool failure");
        assert_eq!(
            (failure.code.as_str(), failure.exit_code()),
            ("not_found", 2)
        );

        let misfit = server
            .call("read_file", serde_json::json!({ "pth": "Note.md" }))
            .await
            .unwrap_err();
        let failure = misfit.downcast_ref::<ToolFailure>().unwrap();
        assert_eq!(failure.code, "invalid", "{failure}");
        assert!(failure.message.contains("pth"), "{failure}");

        server
            .call(
                "append_to_file",
                serde_json::json!({ "path": "Note.md", "content": "more\n" }),
            )
            .await
            .unwrap();
        let history = server
            .call("file_history", serde_json::json!({ "path": "Note.md" }))
            .await
            .unwrap();
        let newest = &history[0];
        assert_eq!(newest["source"], "cli", "{history}");
        assert!(newest["actor"].is_null(), "no client is named: {history}");
    });
}
