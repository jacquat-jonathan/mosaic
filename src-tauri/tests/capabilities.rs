//! The webviews' plugin permissions. Paths they may reveal or open go through Mosaic's own commands
//! (`reveal_in_finder`, `open_in_default_app`), which stay inside the open vault.

fn capability(file: &str) -> String {
    std::fs::read_to_string(format!(
        "{}/capabilities/{file}",
        env!("CARGO_MANIFEST_DIR")
    ))
    .unwrap()
}

const FORBIDDEN: [&str; 4] = [
    "opener:default",
    "opener:allow-reveal-item-in-dir",
    "opener:allow-open-path",
    "opener:allow-default-urls",
];

#[test]
fn the_webview_cannot_reveal_or_open_arbitrary_paths() {
    let capability: serde_json::Value = serde_json::from_str(&capability("default.json")).unwrap();
    let identifiers: Vec<String> = capability["permissions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|permission| {
            permission
                .as_str()
                .or_else(|| permission["identifier"].as_str())
                .unwrap()
                .to_owned()
        })
        .collect();
    for forbidden in FORBIDDEN {
        assert!(!identifiers.iter().any(|id| id == forbidden), "{forbidden}");
    }
    // Note windows have a capability of their own: the main one doesn't cover them by accident.
    assert_eq!(
        capability["windows"],
        serde_json::json!(["main", "capture"])
    );
}

/// The quoted strings of the note capability's lines that aren't comments, in order.
fn note_strings() -> Vec<String> {
    capability("note.toml")
        .lines()
        .filter(|line| !line.trim_start().starts_with('#'))
        .flat_map(|line| {
            line.split('"')
                .skip(1)
                .step_by(2)
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .collect()
}

#[test]
fn a_note_window_gets_only_what_its_page_calls() {
    let strings = note_strings();
    // What it applies to: note windows, by label, and nothing else.
    assert!(capability("note.toml").contains("\nwindows = [\"note-*\"]\n"));
    // Plugin permissions are `plugin:…` identifiers; this is the whole list. Adding one means
    // adding its reason in the file and here.
    let identifiers: Vec<&str> = strings
        .iter()
        .map(String::as_str)
        .filter(|s| s.starts_with("core:") || s.contains(":allow-") || s.contains(":default"))
        .collect();
    assert_eq!(
        identifiers,
        [
            "core:event:allow-listen",
            "core:event:allow-unlisten",
            "core:window:allow-set-theme",
            "core:window:allow-start-dragging",
            "core:window:allow-internal-toggle-maximize",
            "opener:allow-open-url",
        ]
    );
    for forbidden in FORBIDDEN {
        assert!(!identifiers.contains(&forbidden), "{forbidden}");
    }
    // Links: the same three schemes as the main window, no `file:` and no bare paths.
    let urls: Vec<&str> = strings
        .iter()
        .map(String::as_str)
        .filter(|s| s.ends_with('*') && *s != "note-*")
        .collect();
    assert_eq!(urls, ["http://*", "https://*", "mailto:*"]);
}

/// Tauri resolves every capability file when the app is built (`tauri_build`): the note
/// capability is in what it resolved, for note windows only, with the list above.
#[test]
fn the_built_app_has_the_note_capability() {
    let resolved: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/gen/schemas/capabilities.json"
        ))
        .unwrap(),
    )
    .unwrap();
    let note = &resolved["note-window"];
    assert_eq!(note["windows"], serde_json::json!(["note-*"]));
    assert_eq!(note["permissions"].as_array().unwrap().len(), 6);
    assert_eq!(
        note["permissions"][5],
        serde_json::json!({
            "identifier": "opener:allow-open-url",
            "allow": [{ "url": "http://*" }, { "url": "https://*" }, { "url": "mailto:*" }]
        })
    );
}
