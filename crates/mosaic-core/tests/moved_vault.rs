use mosaic_core::{Workspace, settings::Settings};
use serde_json::json;

/// Renaming a vault's folder (in Finder) keeps its preferences and template defaults. Runs in an
/// isolated child process, away from the person's real settings and other tests.
#[test]
fn a_renamed_vault_folder_keeps_its_preferences_and_template_defaults() {
    if std::env::var_os("MOSAIC_MOVED_VAULT_TEST_CHILD").is_none() {
        let settings = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "a_renamed_vault_folder_keeps_its_preferences_and_template_defaults",
                "--nocapture",
            ])
            .env("MOSAIC_MOVED_VAULT_TEST_CHILD", "1")
            .env("MOSAIC_SETTINGS_DIR", settings.path())
            .env("MOSAIC_CACHE_DIR", settings.path().join("cache"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        return;
    }
    let parent = tempfile::tempdir().unwrap();
    let old = parent.path().join("Notes");
    std::fs::create_dir(&old).unwrap();
    let ws = Workspace::open(&old).unwrap();
    let old = ws.vault.root().to_path_buf();
    ws.set_vault_preferences(json!({ "agents_folder": "Bots" }))
        .unwrap();
    let mut config = ws.template_config().unwrap();
    config.folder = "Patterns".into();
    ws.set_template_config(config).unwrap();
    // Opening the history gives the vault its id, as the app does when it opens a vault.
    let _ = ws.history_warning();
    drop(ws);

    let renamed = parent.path().join("Vault");
    std::fs::rename(&old, &renamed).unwrap();
    let ws = Workspace::open(&renamed).unwrap();
    let _ = ws.history_warning();
    assert_eq!(ws.vault_preferences().unwrap().agents_folder, "Bots");
    assert_eq!(ws.template_config().unwrap().folder, "Patterns");
    let settings = Settings::try_load().unwrap();
    // The old folder's entries stay, so moving the folder back still finds them.
    assert!(settings.vault_preferences.contains_key(&old));
    assert!(settings.templates.contains_key(&old));

    // A change made at the new folder stays there after reopening.
    ws.set_vault_preferences(json!({ "agents_folder": "Helpers" }))
        .unwrap();
    drop(ws);
    let ws = Workspace::open(&renamed).unwrap();
    assert_eq!(ws.vault_preferences().unwrap().agents_folder, "Helpers");

    // A copy of the vault elsewhere is a new vault: it starts from the defaults.
    let copy = parent.path().join("Copy");
    std::fs::create_dir_all(copy.join(".mosaic")).unwrap();
    std::fs::copy(
        ws.vault.root().join(".mosaic/vault.json"),
        copy.join(".mosaic/vault.json"),
    )
    .unwrap();
    let copied = Workspace::open(&copy).unwrap();
    assert_eq!(copied.vault_preferences().unwrap().agents_folder, "Agents");
}
