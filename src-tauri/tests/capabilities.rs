//! The webview's plugin permissions. Paths it may reveal or open go through Mosaic's own commands
//! (`reveal_in_finder`, `open_in_default_app`), which stay inside the open vault.

#[test]
fn the_webview_cannot_reveal_or_open_arbitrary_paths() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/capabilities/default.json"
    ))
    .unwrap();
    let capability: serde_json::Value = serde_json::from_str(&text).unwrap();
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
    for forbidden in [
        "opener:default",
        "opener:allow-reveal-item-in-dir",
        "opener:allow-open-path",
        "opener:allow-default-urls",
    ] {
        assert!(!identifiers.iter().any(|id| id == forbidden), "{forbidden}");
    }
}
