//! Real generated command dispatch/serialization on Tauri's test runtime. This is not WKWebView
//! coverage; docs/BEHAVIORAL_CONTRACTS.md separates it from the packaged smoke lane.
use super::*;
use mosaic_core::{Vault, index::Index};
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{
    INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder, mock_context, noop_assets,
};
use tauri::webview::InvokeRequest;

struct Host {
    _vault: tempfile::TempDir,
    _support: tempfile::TempDir,
    _app: tauri::App<MockRuntime>,
    window: tauri::WebviewWindow<MockRuntime>,
}
impl Host {
    fn new() -> Self {
        let vault = tempfile::tempdir().unwrap();
        let support = tempfile::tempdir().unwrap();
        std::fs::write(vault.path().join("Note.md"), "before").unwrap();
        let ws = Workspace::with_history_file(
            Vault::open(vault.path()).unwrap(),
            Index::in_memory().unwrap(),
            &support.path().join("history.db"),
        );
        let state = AppState::default();
        state.install(Arc::new(ws));
        let app = mock_builder()
            .manage(state)
            .manage(tessera::TesseraState::default())
            .invoke_handler(tauri::generate_handler![
                tessera::tessera_status,
                tessera::tessera_transcript,
                tessera::tessera_pending_approvals,
                tessera::tessera_set_max_run_minutes,
                tessera::tessera_set_max_chain_depth,
                read_file,
                write_file,
                import_file,
                make_dir,
                delete_path,
                delete_paths,
                search,
                accept_proposal,
                undo_change,
                undo_operation,
                rename_tag,
                replace_in_files,
                render_template,
                create_note,
                query_notes,
                create_file,
                append_file,
                set_vault_preferences,
                rebuild_index,
                index_health,
                link_mention,
                set_task,
                set_task_workflow,
                carry_over,
                set_template_config,
                mirror_agents
            ])
            .build(mock_context(noop_assets()))
            .unwrap();
        let window = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        Self {
            _vault: vault,
            _support: support,
            _app: app,
            window,
        }
    }
    fn request(&self, cmd: &str, body: InvokeBody, header: Option<&str>) -> Result<Value, Value> {
        let mut headers = tauri::http::HeaderMap::new();
        if let Some(path) = header {
            headers.insert("x-path", path.parse().unwrap());
        }
        headers.insert("x-generation", "1".parse().unwrap());
        get_ipc_response(
            &self.window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: "tauri://localhost".parse().unwrap(),
                body,
                headers,
                invoke_key: INVOKE_KEY.into(),
            },
        )
        .map(|body| body.deserialize::<Value>().unwrap())
    }
    fn json(&self, cmd: &str, args: Value) -> Result<Value, Value> {
        self.request(cmd, InvokeBody::Json(args), None)
    }
}

#[test]
fn dispatch_honors_camel_case_hash_and_serializes_conflict() {
    let host = Host::new();
    let read = host.json("read_file", json!({"path":"Note.md"})).unwrap();
    let written = host
        .json(
            "write_file",
            json!({"path":"Note.md", "content":"after", "expectedHash":read["hash"], "generation":"1"}),
        )
        .unwrap();
    let rejected = host
        .json(
            "write_file",
            json!({"path":"Note.md", "content":"lost", "expectedHash":read["hash"], "generation":"1"}),
        )
        .unwrap_err();
    assert_eq!(rejected["code"], "conflict");
    assert_eq!(rejected["current_hash"], written["hash"]);
    assert!(rejected["message"].as_str().unwrap().contains("Note.md"));
    assert_eq!(
        host.json("read_file", json!({"path":"Note.md"})).unwrap()["content"],
        "after"
    );
    assert!(
        host.json("read_file", json!({"wrongKey":"Note.md"}))
            .is_err()
    );
    assert!(host.json("unknown_contract_command", json!({})).is_err());
}

#[test]
fn search_pages_by_offset_and_a_trash_move_says_where_it_stopped() {
    let host = Host::new();
    for name in ["A", "B", "C"] {
        host.json(
            "create_file",
            json!({"path":format!("Paging/{name}.md"), "content":"a kiwi\n", "generation":"1"}),
        )
        .unwrap();
    }
    let search = |limit: Value, offset: Value| {
        host.json(
            "search",
            json!({"query":"kiwi", "limit":limit, "offset":offset}),
        )
    };
    let all = search(json!(10), Value::Null).unwrap();
    assert_eq!(all.as_array().unwrap().len(), 3);
    // `offset` skips hits; left out, it is the first page, and `limit` left out is fifty.
    let page = search(json!(2), json!(2)).unwrap();
    assert_eq!(page.as_array().unwrap()[..], all.as_array().unwrap()[2..]);
    assert_eq!(search(json!(2), json!(3)).unwrap(), json!([]));
    assert_eq!(
        search(Value::Null, json!(1))
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(host.json("search", json!({"query":"kiwi"})).unwrap(), all);
    assert_eq!(
        search(json!(2), json!(10_001)).unwrap_err()["code"],
        "invalid"
    );
    // A limit as large as a refresh of every loaded page asks for is served whole.
    assert_eq!(search(json!(10_000), json!(0)).unwrap(), all);

    // Several paths are one move; one that can't go is named, with what went before it.
    let trashed = host
        .json(
            "delete_paths",
            json!({"paths":["Paging/A.md", "Paging/Nope.md", "Paging/B.md"], "generation":"1"}),
        )
        .unwrap();
    assert_eq!(trashed["deleted"], json!(["Paging/A.md"]));
    assert_eq!(trashed["failed"]["path"], "Paging/Nope.md");
    assert!(
        trashed["failed"]["error"]
            .as_str()
            .unwrap()
            .contains("Nope.md")
    );
    assert!(host._vault.path().join("Paging/B.md").exists());
    let both = host
        .json(
            "delete_paths",
            json!({"paths":["Paging/B.md", "Paging/C.md"], "generation":"1"}),
        )
        .unwrap();
    assert_eq!(both["deleted"], json!(["Paging/B.md", "Paging/C.md"]));
    assert_eq!(both["failed"], Value::Null);
    assert!(both["operation"].is_i64());
    let undone = host
        .json(
            "undo_operation",
            json!({"id":both["operation"], "generation":"1"}),
        )
        .unwrap();
    assert_eq!(undone["restored"], json!(["Paging/B.md", "Paging/C.md"]));
}

#[test]
fn a_replace_selection_with_a_number_no_file_has_is_refused_not_run() {
    let host = Host::new();
    let read = host.json("read_file", json!({"path":"Note.md"})).unwrap();
    let replace = |matches: Value| {
        host.json(
            "replace_in_files",
            json!({
                "query":{"find":"before", "replace":"after"},
                "files":[{"path":"Note.md", "hash":read["hash"], "matches":matches}],
                "operation":null,
                "generation":"1",
            }),
        )
    };
    // At the limit and at the largest number a selection can carry: `invalid`, from the core.
    for index in [json!(5_000), json!(u64::MAX)] {
        assert_eq!(replace(json!([0, index])).unwrap_err()["code"], "invalid");
    }
    // What isn't a count at all never reaches it.
    for index in [json!(-1), json!(1.5), json!("0")] {
        assert!(replace(json!([index])).is_err());
    }
    assert_eq!(
        host.json("read_file", json!({"path":"Note.md"})).unwrap()["content"],
        "before"
    );
    assert_eq!(replace(json!([0])).unwrap()["changed"], json!(["Note.md"]));
}

#[test]
fn requests_made_for_another_activation_change_nothing() {
    let host = Host::new();
    let state = host._app.state::<AppState>();
    let generation = state.session_for(&state.get().unwrap()).unwrap().generation;
    assert_eq!(generation, "1");
    let stale = |cmd: &str, args: Value| {
        assert_eq!(
            host.json(cmd, args).unwrap_err()["code"],
            "stale_session",
            "{cmd}"
        );
    };
    stale(
        "write_file",
        json!({"path":"Note.md", "content":"from another vault", "expectedHash":null, "generation":"0"}),
    );
    stale("make_dir", json!({"path":"Folder", "generation":"2"}));
    stale("delete_path", json!({"path":"Note.md", "generation":""}));
    stale(
        "delete_paths",
        json!({"paths":["Note.md"], "generation":"0"}),
    );
    stale("accept_proposal", json!({"id":1, "generation":"0"}));
    stale("undo_change", json!({"id":1, "generation":"0"}));
    stale("undo_operation", json!({"id":1, "generation":"0"}));
    stale(
        "rename_tag",
        json!({"from":"a", "to":"b", "files":[], "generation":"0"}),
    );
    stale(
        "replace_in_files",
        json!({"query":{"find":"a", "replace":"b"}, "files":[], "operation":null, "generation":"0"}),
    );
    let mut headers = tauri::http::HeaderMap::new();
    headers.insert("x-path", "Imported.png".parse().unwrap());
    headers.insert("x-generation", "0".parse().unwrap());
    let import = get_ipc_response(
        &host.window,
        InvokeRequest {
            cmd: "import_file".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Raw(vec![1]),
            headers,
            invoke_key: INVOKE_KEY.into(),
        },
    )
    .map(|body| body.deserialize::<Value>().unwrap())
    .unwrap_err();
    assert_eq!(import["code"], "stale_session");
    assert_eq!(
        std::fs::read_to_string(host._vault.path().join("Note.md")).unwrap(),
        "before"
    );
    assert!(!host._vault.path().join("Imported.png").exists());
    assert!(!host._vault.path().join("Folder").exists());
    // The current activation's requests still work.
    host.json("make_dir", json!({"path":"Folder", "generation":"1"}))
        .unwrap();
    assert!(host._vault.path().join("Folder").is_dir());
}

#[test]
fn vault_changes_made_before_switching_away_and_back_are_refused() {
    let host = Host::new();
    let state = host._app.state::<AppState>();
    let root = host._vault.path();
    // A → B → A: the same folder is open again, under a new activation.
    let other = tempfile::tempdir().unwrap();
    let open = |path: &std::path::Path| {
        Arc::new(Workspace::new(
            Vault::open(path).unwrap(),
            Index::in_memory().unwrap(),
        ))
    };
    state.install(open(other.path()));
    let back = state.install(open(root)).generation;
    assert_eq!(back, "3");
    std::fs::write(root.join("Tasks.md"), "- [ ] one\n").unwrap();
    let task = json!({"path":"Tasks.md", "line":1, "text":"- [ ] one"});
    let with = |args: &Value, generation: &str| {
        let mut args = args.clone();
        args["generation"] = json!(generation);
        args
    };
    let template = json!({"path":"Made.md", "template":null, "timestamp":"2026-11-05T12:00:00Z"});
    let commands = [
        ("create_file", json!({"path":"New.md", "content":"x"})),
        ("append_file", json!({"path":"Note.md", "content":"x"})),
        ("set_vault_preferences", json!({"patch":{}})),
        ("rebuild_index", json!({})),
        ("index_health", json!({})),
        (
            "link_mention",
            json!({"source":"Note.md", "line":1, "text":"before", "target":"Other"}),
        ),
        ("set_task", {
            let mut t = task.clone();
            t["done"] = json!(true);
            t
        }),
        ("set_task_workflow", {
            let mut t = task.clone();
            t["expectedState"] = json!("todo");
            t["next"] = json!("done");
            t
        }),
        (
            "carry_over",
            json!({"day":"2026-11-05", "path":null, "newNote":null}),
        ),
        ("create_note", json!({ "request": template })),
        (
            "set_template_config",
            json!({"config":{"version":1, "folder":"Elsewhere", "rules":[]}}),
        ),
        ("mirror_agents", json!({})),
    ];
    for (cmd, args) in &commands {
        for old in ["1", "2", ""] {
            assert_eq!(
                host.json(cmd, with(args, old)).unwrap_err()["code"],
                "stale_session",
                "{cmd} with generation {old:?}"
            );
        }
    }
    assert_eq!(
        std::fs::read_to_string(root.join("Note.md")).unwrap(),
        "before"
    );
    assert_eq!(
        std::fs::read_to_string(root.join("Tasks.md")).unwrap(),
        "- [ ] one\n"
    );
    assert!(!root.join("New.md").exists());
    assert!(!root.join("Made.md").exists());
    // The current activation's requests still work.
    host.json("create_file", with(&commands[0].1, &back))
        .unwrap();
    assert!(root.join("New.md").exists());
    assert!(
        host.json("index_health", json!({"generation": back}))
            .is_ok()
    );
}

#[test]
fn a_request_for_an_earlier_activation_of_the_same_root_is_stale() {
    let vault = tempfile::tempdir().unwrap();
    let open = || {
        Arc::new(Workspace::new(
            Vault::open(vault.path()).unwrap(),
            Index::in_memory().unwrap(),
        ))
    };
    let state = AppState::default();
    let first = state.install(open());
    assert!(state.get_for(&first.generation).is_ok());
    let second = state.install(open());
    assert!(matches!(
        state.get_for(&first.generation),
        Err(Error::StaleSession)
    ));
    assert!(state.get_for(&second.generation).is_ok());
    assert!(matches!(
        AppState::default().get_for("1"),
        Err(Error::NoVault(_))
    ));
}

#[test]
fn raw_import_routes_bytes_and_percent_decoded_header_without_json() {
    let host = Host::new();
    let bytes = vec![137, 80, 78, 71, 0, 255];
    let saved = host
        .request(
            "import_file",
            InvokeBody::Raw(bytes.clone()),
            Some("caf%C3%A9%20image.png"),
        )
        .unwrap();
    assert_eq!(saved["path"], "café image.png");
    assert_eq!(
        std::fs::read(host._vault.path().join("café image.png")).unwrap(),
        bytes
    );
    let duplicate = host
        .request(
            "import_file",
            InvokeBody::Raw(vec![1]),
            Some("caf%C3%A9%20image.png"),
        )
        .unwrap();
    assert_eq!(duplicate["path"], "café image 1.png");
    for (body, header, code) in [
        (
            InvokeBody::Json(json!([0, 255])),
            Some("file.png"),
            "invalid",
        ),
        (InvokeBody::Raw(vec![0]), None, "invalid"),
        (InvokeBody::Raw(vec![0]), Some("bad%GG.png"), "invalid"),
        (
            InvokeBody::Raw(vec![0]),
            Some("%2E%2E%2Fescape.png"),
            "invalid_path",
        ),
    ] {
        assert_eq!(
            host.request("import_file", body, header).unwrap_err()["code"],
            code
        );
    }
}

#[test]
fn nested_template_request_reaches_real_handler() {
    let host = Host::new();
    std::fs::create_dir(host._vault.path().join("Templates")).unwrap();
    std::fs::write(host._vault.path().join("Templates/Note.md"), "# {{title}}").unwrap();
    let request =
        json!({"path":"Made.md","template":"Templates/Note.md","timestamp":"2026-11-05T12:00:00Z"});
    let preview = host
        .json("render_template", json!({"request":request}))
        .unwrap();
    assert_eq!(preview["content"], "# Made");
    std::fs::write(host._vault.path().join("Templates/Note.md"), "changed").unwrap();
    let mut stale = request;
    stale["expected_template_hash"] = preview["template_hash"].clone();
    assert_eq!(
        host.json("create_note", json!({"request":stale, "generation":"1"}))
            .unwrap_err()["code"],
        "conflict"
    );
    assert!(!host._vault.path().join("Made.md").exists());
}

#[test]
fn event_payloads_serialize_through_tauri_emitter() {
    use tauri::Listener;
    let fixture: Value = serde_json::from_str(include_str!("../../fixtures/events.json")).unwrap();
    let app = mock_builder().build(mock_context(noop_assets())).unwrap();
    let received = Arc::new(Mutex::new(Vec::new()));
    for name in ["index-progress", "vault-changed", "history-changed"] {
        let received = received.clone();
        app.listen(name, move |event| {
            received.lock().unwrap().push((
                name,
                serde_json::from_str::<Value>(event.payload()).unwrap(),
            ))
        });
    }
    let session = crate::VaultSession::mock();
    app.emit(
        "index-progress",
        IndexProgress {
            session: session.clone(),
            done: 2,
            total: 3,
            finished: false,
            failed: false,
        },
    )
    .unwrap();
    app.emit(
        "vault-changed",
        crate::VaultChanges {
            session: session.clone(),
            changes: mosaic_core::watch::Changes {
                paths: vec!["Note.md".into()],
                hidden_paths: vec![],
                root_missing: false,
                renames: vec![],
                rescan: false,
            },
        },
    )
    .unwrap();
    app.emit("history-changed", &session).unwrap();
    for (name, payload) in received.lock().unwrap().iter() {
        assert_eq!(payload, &fixture[name]);
    }
    assert_eq!(received.lock().unwrap().len(), 3);
}

#[test]
fn workflow_commands_from_an_earlier_activation_are_refused() {
    let host = Host::new();
    let state = host._app.state::<AppState>();
    // A → B → A: the same vault again is another activation.
    let first = state.get().unwrap();
    let other = tempfile::tempdir().unwrap();
    state.install(Arc::new(Workspace::new(
        Vault::open(other.path()).unwrap(),
        Index::in_memory().unwrap(),
    )));
    state.install(first);
    let current = state.session_for(&state.get().unwrap()).unwrap().generation;
    assert_eq!(current, "3");
    // The commands that take no `AppHandle`, which the mock runtime can't provide; the others are
    // checked in `tessera::tests::every_workflow_command_is_bound_to_its_activation`.
    let commands: [(&str, Value); 5] = [
        ("tessera_status", json!({})),
        ("tessera_transcript", json!({"id": 1})),
        ("tessera_pending_approvals", json!({})),
        ("tessera_set_max_run_minutes", json!({"minutes": 10})),
        ("tessera_set_max_chain_depth", json!({"depth": 2})),
    ];
    for (cmd, args) in commands {
        for generation in ["1", "2", ""] {
            let mut args = args.clone();
            args["generation"] = json!(generation);
            assert_eq!(
                host.json(cmd, args).unwrap_err()["code"],
                "stale_session",
                "{cmd} with generation {generation:?}"
            );
        }
    }
}
