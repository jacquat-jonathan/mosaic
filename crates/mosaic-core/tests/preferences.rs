use mosaic_core::{Workspace, history::Source, settings::Settings};
use serde_json::json;

/// An isolated process keeps preferences tests away from the person's real settings and other tests.
#[test]
fn vault_preferences_are_scoped_preserved_and_used_by_the_core() {
    if std::env::var_os("MOSAIC_PREFERENCES_TEST_CHILD").is_none() {
        let settings = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "vault_preferences_are_scoped_preserved_and_used_by_the_core",
                "--nocapture",
            ])
            .env("MOSAIC_PREFERENCES_TEST_CHILD", "1")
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
    let a = tempfile::tempdir().unwrap();
    let b = tempfile::tempdir().unwrap();
    let wa = Workspace::open(a.path()).unwrap();
    let wb = Workspace::open(b.path()).unwrap();
    wa.files.create("Agents/Old.md", "Old agent").unwrap();
    wa.files
        .create(
            "People/Review/SKILL.md",
            "---\nname: review\ncustom: preserved\n---\nReview notes\n",
        )
        .unwrap();
    assert!(!wa.vault_preferences().unwrap().daily_notes_enabled);
    assert!(!wa.vault_preferences().unwrap().allow_html_scripts);
    assert!(!wa.vault_preferences().unwrap().allow_html_internet);
    wa.set_vault_preferences(json!({"daily_notes_enabled":true,"agents_folder":"People","daily_folder":"Journal","daily_format":"DD-MM-YYYY","allow_html_scripts":true,"allow_html_internet":true,"future":{"keep":true},"folder_colors":{"People":"purple"}})).unwrap();
    assert!(wa.vault_preferences().unwrap().daily_notes_enabled);
    assert!(!wb.vault_preferences().unwrap().daily_notes_enabled);
    assert!(wa.vault_preferences().unwrap().allow_html_scripts);
    assert!(wa.vault_preferences().unwrap().allow_html_internet);
    assert!(!wb.vault_preferences().unwrap().allow_html_internet);
    assert_eq!(wa.agents().unwrap().len(), 1);
    assert_eq!(wa.agents().unwrap()[0].name, "review");
    assert!(wa.files.read("Agents/Old.md").is_ok());
    assert_eq!(wb.vault_preferences().unwrap().agents_folder, "Agents");
    wa.mirror_agents().unwrap();
    assert!(a.path().join(".claude/skills/review/SKILL.md").exists());
    wa.files
        .create("Journal/07-10-2026.md", "# 2026-10-07\n- [ ] Carry me\n")
        .unwrap();
    assert_eq!(
        wa.days("2026-10-07", "2026-10-08", "2026-10-08")
            .unwrap()
            .days[0]
            .note
            .as_deref(),
        Some("Journal/07-10-2026.md")
    );
    let carried = wa.carry_over("2026-10-08", None, None).unwrap();
    assert_eq!(carried.to, "Journal/08-10-2026.md");
    assert_eq!(carried.moved, 1);
    wa.files
        .create("Legacy/2026-10-08.md", "Legacy daily\n")
        .unwrap();
    // A second note for the date: the daily folder's note stays the day's note, but carrying
    // tasks into the ambiguous day is refused.
    assert_eq!(
        wa.days("2026-10-08", "2026-10-08", "2026-10-08")
            .unwrap()
            .days[0]
            .note
            .as_deref(),
        Some("Journal/08-10-2026.md")
    );
    assert!(wa.carry_over("2026-10-08", None, None).is_err());
    wa.files.rename("People", "Staff", true).unwrap();
    assert_eq!(wa.vault_preferences().unwrap().agents_folder, "Staff");
    assert_eq!(
        wa.vault_preferences().unwrap().folder_colors["Staff"],
        "purple"
    );
    wa.set_vault_preferences(json!({"link_style":"markdown"}))
        .unwrap();
    assert_eq!(
        Workspace::open(a.path())
            .unwrap()
            .vault_preferences()
            .unwrap()
            .agents_folder,
        "Staff"
    );
    assert_eq!(
        wa.vault_preferences().unwrap().other["future"],
        json!({"keep":true})
    );
    assert!(
        wa.set_vault_preferences(json!({"agents_folder":"../escape"}))
            .is_err()
    );
    assert!(
        Workspace::open(a.path())
            .unwrap()
            .with_source(Source::Cli)
            .set_vault_preferences(json!({"daily_folder":"X"}))
            .is_err()
    );
    let mut settings = Settings::try_load().unwrap();
    settings.vault_preferences.get_mut(wa.vault.root()).unwrap()["version"] = json!(99);
    settings.save().unwrap();
    assert!(wa.vault_preferences().is_err());
    assert!(wa.set_vault_preferences(json!({"version":1})).is_err());
    assert_eq!(
        Settings::try_load().unwrap().vault_preferences[wa.vault.root()]["version"],
        99
    );
}

/// Runs `test` in a child process with its own settings folder (see above).
fn isolated(name: &str) -> bool {
    if std::env::var_os("MOSAIC_PREFERENCES_TEST_CHILD").is_some() {
        return true;
    }
    let settings = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env("MOSAIC_PREFERENCES_TEST_CHILD", "1")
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
    false
}

fn hidden(path: &str) -> mosaic_core::settings::AgentRule {
    mosaic_core::settings::AgentRule {
        path: path.into(),
        access: mosaic_core::settings::Access::Hidden,
        written_as: None,
    }
}

#[test]
fn agents_change_vault_preferences_with_scope_revision_and_app_rules() {
    if !isolated("agents_change_vault_preferences_with_scope_revision_and_app_rules") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    app.set_vault_preferences(json!({
        "folder_colors":{"Private":"red","Projects":"green"},
        "startup_note":"Private/Diary.md",
        "new_note_folder":"Inbox"
    }))
    .unwrap();
    let agent = || {
        Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent)
            .with_agent_rules(vec![hidden("Private")])
    };
    let a = agent();
    let read = a.revised_vault_preferences().unwrap();
    // A hidden folder's color isn't shown, so its name doesn't leak.
    assert_eq!(read.value.folder_colors.len(), 1);
    assert_eq!(read.value.folder_colors["Projects"], "green");
    // Nor a hidden path preference: blank, and named in `hidden`.
    assert_eq!(read.value.startup_note, "");
    assert_eq!(read.value.new_note_folder, "Inbox");
    assert_eq!(read.hidden, ["startup_note", "folder_colors"]);
    assert!(!serde_json::to_string(&read).unwrap().contains("Private"));

    // Under an allowlist without `settings:`, refused before anything changes.
    let restricted = agent().with_change_allowlist(vec!["Daily".into(), "planner:".into()]);
    let e = restricted
        .change_vault_preferences(json!({"link_style":"markdown"}), &read.revision)
        .unwrap_err();
    assert_eq!(e.code(), "denied");
    assert!(e.to_string().contains("`settings:`"));
    assert_eq!(app.vault_preferences().unwrap().link_style, "wiki");

    // With it (or with no allowlist), applied; folder colors merge per folder.
    let allowed = agent().with_change_allowlist(vec!["Daily".into(), "Settings:".into()]);
    let changed = allowed
        .change_vault_preferences(
            json!({"link_style":"markdown","folder_colors":{"Projects":null,"Areas":"blue"}}),
            &read.revision,
        )
        .unwrap();
    assert_ne!(changed.revision, read.revision);
    let stored = app.vault_preferences().unwrap();
    assert_eq!(stored.link_style, "markdown");
    assert_eq!(
        stored.folder_colors,
        [("Areas", "blue"), ("Private", "red")]
            .into_iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    );
    assert_eq!(changed.value.folder_colors.len(), 1);

    // A revision read before the change is stale.
    let e = a
        .change_vault_preferences(json!({"link_style":"wiki"}), &read.revision)
        .unwrap_err();
    assert_eq!(e.code(), "conflict");
    assert_eq!(app.vault_preferences().unwrap().link_style, "markdown");
    let now = a.revised_vault_preferences().unwrap().revision;
    assert_eq!(now, changed.revision);

    // The app's validation, and the preferences agents can't set.
    for (patch, code) in [
        (json!({"folder_colors":{"Areas":"pink"}}), "invalid"),
        (json!({"daily_format":"MM/DD"}), "invalid"),
        (json!({"daily_folder":"../outside"}), "invalid_path"),
        (json!({"agents_folder":"Daily"}), "invalid"),
        (json!({"allow_html_scripts":true}), "invalid"),
        (json!({"allow_html_internet":true}), "invalid"),
        (json!({"future":1}), "invalid"),
        (json!({}), "invalid"),
        (json!({"folder_colors":{"Private":null}}), "not_found"),
        (json!({"daily_folder":"Private/Days"}), "not_found"),
    ] {
        let e = a.change_vault_preferences(patch.clone(), &now).unwrap_err();
        assert_eq!(e.code(), code, "{patch}: {e}");
    }
    let stored = app.vault_preferences().unwrap();
    assert_eq!(stored.agents_folder, "Agents");
    assert!(!stored.allow_html_scripts);
    assert_eq!(stored.folder_colors["Private"], "red");
    assert_eq!(stored.startup_note, "Private/Diary.md");
    assert_eq!(a.revised_vault_preferences().unwrap().revision, now);
}

#[test]
fn agents_change_template_defaults_and_read_but_never_write_folder_rules() {
    if !isolated("agents_change_template_defaults_and_read_but_never_write_folder_rules") {
        return;
    }
    use mosaic_core::templates::{TemplateConfig, TemplateRule};
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    let rule = |folder: &str, template: Option<&str>| TemplateRule {
        folder: folder.into(),
        template: template.map(str::to_string),
    };
    app.set_template_config(TemplateConfig {
        rules: vec![
            rule("Meetings", Some("Templates/Meeting.md")),
            rule("Private", Some("Templates/Secret.md")),
        ],
        ..Default::default()
    })
    .unwrap();
    let agent = || {
        Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent)
            .with_agent_rules(vec![
                hidden("Private"),
                hidden("Templates/Secret.md"),
                mosaic_core::settings::AgentRule {
                    path: "Archive".into(),
                    access: mosaic_core::settings::Access::ReadOnly,
                    written_as: None,
                },
                mosaic_core::settings::AgentRule {
                    path: "Private/Notes".into(),
                    access: mosaic_core::settings::Access::ReadOnly,
                    written_as: None,
                },
            ])
    };
    let a = agent();
    let read = a.revised_template_config().unwrap();
    assert_eq!(
        read.value.rules,
        vec![rule("Meetings", Some("Templates/Meeting.md"))]
    );

    let wanted = TemplateConfig {
        rules: vec![
            rule("Projects", Some("Templates/Project.md")),
            rule("Inbox", None),
        ],
        ..Default::default()
    };
    let e = agent()
        .with_change_allowlist(vec!["Daily".into()])
        .change_template_config(wanted.clone(), &read.revision)
        .unwrap_err();
    assert_eq!(e.code(), "denied");
    assert!(e.to_string().contains("`settings:`"));

    let changed = agent()
        .with_change_allowlist(vec!["settings:".into()])
        .change_template_config(wanted.clone(), &read.revision)
        .unwrap();
    assert_eq!(changed.value.rules, wanted.rules);
    // The rule the agent can't see is kept.
    let stored = app.template_config().unwrap();
    assert_eq!(stored.rules.len(), 3);
    assert!(
        stored
            .rules
            .contains(&rule("Private", Some("Templates/Secret.md")))
    );

    assert_eq!(
        a.change_template_config(wanted.clone(), &read.revision)
            .unwrap_err()
            .code(),
        "conflict"
    );
    let now = changed.revision;
    for (config, code) in [
        (
            TemplateConfig {
                rules: vec![rule("Projects", Some("Elsewhere/Project.md"))],
                ..Default::default()
            },
            "invalid",
        ),
        (
            TemplateConfig {
                rules: vec![rule("A", None), rule("a", None)],
                ..Default::default()
            },
            "invalid",
        ),
        (
            TemplateConfig {
                folder: String::new(),
                ..Default::default()
            },
            "invalid_path",
        ),
        (
            TemplateConfig {
                rules: vec![rule("Private/Sub", None)],
                ..Default::default()
            },
            "not_found",
        ),
    ] {
        let e = a.change_template_config(config, &now).unwrap_err();
        assert_eq!(e.code(), code, "{e}");
    }
    assert_eq!(a.revised_template_config().unwrap().revision, now);

    // Hidden rules' templates live in the templates folder, so the agent can't move it.
    let moved = TemplateConfig {
        folder: "Blueprints".into(),
        ..Default::default()
    };
    let e = a.change_template_config(moved, &now).unwrap_err();
    assert_eq!(e.code(), "denied");
    assert!(!e.to_string().contains("Secret"), "{e}");
    assert!(!e.to_string().contains("Private"), "{e}");
    assert_eq!(a.revised_template_config().unwrap().revision, now);

    // A templates folder hidden from the agent hides its defaults: neither read nor changed.
    let blind = Workspace::open(dir.path())
        .unwrap()
        .with_source(Source::Agent)
        .with_agent_rules(vec![hidden("Templates")]);
    assert_eq!(
        blind.revised_template_config().unwrap_err().code(),
        "denied"
    );
    let e = blind
        .change_template_config(
            TemplateConfig {
                folder: "Blueprints".into(),
                ..Default::default()
            },
            &now,
        )
        .unwrap_err();
    assert_eq!(e.code(), "denied", "{e}");
    assert_eq!(a.revised_template_config().unwrap().revision, now);
    assert_eq!(app.template_config().unwrap().folder, "Templates");

    // Folder rules: readable, minus the ones that would name a hidden folder.
    let view = a.agent_rules_view().unwrap();
    let paths: Vec<&str> = view.rules.iter().map(|r| r.path.as_str()).collect();
    assert_eq!(paths, ["Archive"]);
    assert_eq!(view.hidden_rules, 3);

    // A default for a folder the agent sees, naming a template it doesn't: listing templates or
    // previewing a note there is refused without naming the template, and a rule of the agent's
    // for that folder is refused as the person's, not as a duplicate.
    app.set_template_config(TemplateConfig {
        rules: vec![rule("Plans", Some("Templates/Secret.md"))],
        ..Default::default()
    })
    .unwrap();
    let a = agent();
    let read = a.revised_template_config().unwrap();
    assert!(read.value.rules.is_empty());
    let e = a.list_templates(Some("Plans/Q1.md")).unwrap_err();
    assert_eq!(e.code(), "denied", "{e}");
    assert!(!e.to_string().contains("Secret"), "{e}");
    let request = mosaic_core::templates::TemplateRequest {
        path: "Plans/Q1.md".into(),
        ..Default::default()
    };
    let e = a.render_template(&request).unwrap_err();
    assert_eq!(e.code(), "denied", "{e}");
    assert!(!e.to_string().contains("Secret"), "{e}");
    assert!(a.list_templates(Some("Notes/Q1.md")).is_ok());
    let e = a
        .change_template_config(
            TemplateConfig {
                rules: vec![rule("plans", None)],
                ..Default::default()
            },
            &read.revision,
        )
        .unwrap_err();
    assert_eq!(e.code(), "denied", "{e}");
    assert!(!e.to_string().contains("Secret"), "{e}");
    assert!(!e.to_string().contains("one valid template rule"), "{e}");
    assert_eq!(
        app.template_config().unwrap().rules,
        vec![rule("Plans", Some("Templates/Secret.md"))]
    );
}

#[test]
fn unreadable_settings_stop_templates_instead_of_dropping_their_defaults() {
    if !isolated("unreadable_settings_stop_templates_instead_of_dropping_their_defaults") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    let support = std::env::var_os("MOSAIC_SETTINGS_DIR").unwrap();
    std::fs::write(
        std::path::Path::new(&support).join("settings.json"),
        "{ half",
    )
    .unwrap();
    assert!(app.template_config().is_err());
    assert!(app.list_templates(None).is_err());
}

#[test]
fn agents_cant_point_the_persons_new_files_where_they_cant_write() {
    if !isolated("agents_cant_point_the_persons_new_files_where_they_cant_write") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    let rule = |path: &str, access| mosaic_core::settings::AgentRule {
        path: path.into(),
        access,
        written_as: None,
    };
    let agent = || {
        Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent)
            .with_agent_rules(vec![
                rule("Locked", mosaic_core::settings::Access::ReadOnly),
                rule("Projects", mosaic_core::settings::Access::Review),
            ])
    };
    let revision = || agent().revised_vault_preferences().unwrap().revision;
    // The agents folder (or inside it), a read-only folder, one under review, or outside the
    // folders a scheduled workflow may change: the app would write there for the agent.
    for (key, path) in [
        ("daily_folder", "Agents"),
        ("daily_folder", "agents/Days"),
        ("new_note_folder", "Locked"),
        ("attachment_folder", "Projects/Files"),
    ] {
        let e = agent()
            .change_vault_preferences(json!({ key: path }), &revision())
            .unwrap_err();
        assert_eq!(e.code(), "denied", "{key} {path}: {e}");
    }
    let restricted = || agent().with_change_allowlist(vec!["Daily".into(), "settings:".into()]);
    for folder in ["Elsewhere", ""] {
        let e = restricted()
            .change_vault_preferences(json!({ "daily_folder": folder }), &revision())
            .unwrap_err();
        assert_eq!(e.code(), "denied", "{folder:?}");
    }
    let stored = app.vault_preferences().unwrap();
    assert_eq!(
        stored.daily_folder,
        mosaic_core::preferences::VaultPreferences::default().daily_folder
    );
    // Where it may write directly, the change is made; the template may sit anywhere it can see.
    restricted()
        .change_vault_preferences(
            json!({"daily_folder":"Daily/Days","daily_template":"Projects/tpl.md"}),
            &revision(),
        )
        .unwrap();
    assert_eq!(app.vault_preferences().unwrap().daily_folder, "Daily/Days");
}

/// The `legacy_migrated` values in `json`: Tauri sends the app a command's result as
/// `serde_json::to_string` of it, and the UI's JSON parser keeps the last of two equal keys.
fn legacy_migrated(json: &str) -> Vec<bool> {
    json.match_indices("\"legacy_migrated\":")
        .map(|(at, key)| json[at + key.len()..].starts_with("true"))
        .collect()
}

/// `legacy_migrated` as the app and an agent read it, each sent once.
fn migrated(ws: &Workspace) -> bool {
    let app = ws.vault_preferences().unwrap();
    assert!(!app.other.contains_key("legacy_migrated"));
    let sent = legacy_migrated(&serde_json::to_string(&app).unwrap());
    assert_eq!(sent, [app.legacy_migrated]);
    let agent = ws.revised_vault_preferences().unwrap().value;
    assert_eq!(
        legacy_migrated(&serde_json::to_string(&agent).unwrap()),
        sent
    );
    app.legacy_migrated
}

#[test]
fn legacy_migrated_reads_back_as_stored_once() {
    if !isolated("legacy_migrated_reads_back_as_stored_once") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(dir.path()).unwrap();
    let root = ws.vault.root().to_path_buf();
    let stored = || Settings::try_load().unwrap().vault_preferences[&root].clone();
    let store = |value: serde_json::Value| {
        Settings::update(|s| {
            s.vault_preferences.insert(root.clone(), value);
            true
        })
        .unwrap()
    };
    // No preferences yet: the app copies the per-app settings of Mosaic 0.17 in.
    assert!(!migrated(&ws));
    for (value, expected) in [
        (json!({"legacy_migrated": false}), false),
        (json!({"legacy_migrated": true}), true),
        // Stored before the app recorded it: counts as migrated.
        (json!({"link_style": "markdown"}), true),
    ] {
        store(value.clone());
        assert_eq!(migrated(&ws), expected, "{value}");
        // Other changes, by the app or an agent, keep it.
        ws.set_vault_preferences(json!({"daily_folder": "Journal"}))
            .unwrap();
        assert_eq!(migrated(&ws), expected, "{value}");
        let agent = Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent);
        let revision = agent.revised_vault_preferences().unwrap().revision;
        let changed = agent
            .change_vault_preferences(json!({"daily_folder": "Days"}), &revision)
            .unwrap();
        assert_eq!(changed.value.legacy_migrated, expected, "{value}");
        assert_eq!(migrated(&ws), expected, "{value}");
        assert_eq!(
            stored().get("legacy_migrated"),
            value.get("legacy_migrated")
        );
        // An agent can't set it.
        let e = agent
            .change_vault_preferences(json!({"legacy_migrated": !expected}), &changed.revision)
            .unwrap_err();
        assert_eq!(e.code(), "invalid", "{value}");
        assert_eq!(migrated(&ws), expected, "{value}");
    }

    // The app records it with its copy of the 0.17 settings.
    store(json!({"legacy_migrated": false}));
    ws.set_vault_preferences(json!({"daily_folder": "Daily", "legacy_migrated": true}))
        .unwrap();
    assert!(migrated(&ws));

    // An agent's (or the CLI's) change to a vault with no preferences yet doesn't record `false`:
    // they count as migrated, as before, and the app won't copy the 0.17 settings over it.
    Settings::update(|s| s.vault_preferences.remove(&root).is_some()).unwrap();
    let agent = Workspace::open(dir.path())
        .unwrap()
        .with_source(Source::Agent);
    let revision = agent.revised_vault_preferences().unwrap().revision;
    agent
        .change_vault_preferences(json!({"daily_folder": "Journal"}), &revision)
        .unwrap();
    assert_eq!(stored().get("legacy_migrated"), None);
    assert!(migrated(&ws));
    // Nor does a rename that moves a folder the preferences name.
    ws.files.create("Journal/Note.md", "n").unwrap();
    ws.files.rename("Journal", "Days", true).unwrap();
    assert_eq!(stored()["daily_folder"], "Days");
    assert_eq!(stored().get("legacy_migrated"), None);
    assert!(migrated(&ws));
}

/// Mosaic 0.22 to 1.1.1 stored `false` when an agent, the CLI or a rename created or rewrote the
/// preferences, and sent the app `true` all the same: those become `true` once.
#[test]
fn a_legacy_migrated_false_stored_by_an_earlier_mosaic_reads_as_migrated() {
    if !isolated("a_legacy_migrated_false_stored_by_an_earlier_mosaic_reads_as_migrated") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let ws = Workspace::open(dir.path()).unwrap();
    let root = ws.vault.root().to_path_buf();
    let file = std::path::PathBuf::from(std::env::var_os("MOSAIC_SETTINGS_DIR").unwrap())
        .join(mosaic_core::settings::SETTINGS_FILE);
    std::fs::write(
        &file,
        serde_json::to_vec(&json!({"vault_preferences": {
            root.to_str().unwrap(): {"version": 1, "daily_folder": "Journal", "legacy_migrated": false},
            other.path().to_str().unwrap(): {"legacy_migrated": true}
        }}))
        .unwrap(),
    )
    .unwrap();
    assert!(migrated(&ws));
    // Saved with the next change; a `false` stored after that is read as it is.
    ws.set_vault_preferences(json!({"link_style": "markdown"}))
        .unwrap();
    let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    assert_eq!(saved["legacy_migrated_checked"], true);
    assert_eq!(
        saved["vault_preferences"][root.to_str().unwrap()]["legacy_migrated"],
        true
    );
    assert_eq!(
        saved["vault_preferences"][root.to_str().unwrap()]["daily_folder"],
        "Journal"
    );
    Settings::update(|s| {
        s.vault_preferences
            .insert(root.clone(), json!({"legacy_migrated": false}));
        true
    })
    .unwrap();
    assert!(!migrated(&ws));
}
