use mosaic_core::settings::{Access, AgentRule};
use mosaic_core::vault_state::VaultState;
use mosaic_core::{Error, Workspace, history::Source};

/// An isolated process keeps these tests away from the person's real settings and other tests.
#[test]
fn agents_get_the_vaults_rules_once_per_request_and_are_refused_when_they_cant_be_read() {
    if std::env::var_os("MOSAIC_AGENT_RULES_TEST_CHILD").is_none() {
        let settings = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "agents_get_the_vaults_rules_once_per_request_and_are_refused_when_they_cant_be_read",
                "--nocapture",
            ])
            .env("MOSAIC_AGENT_RULES_TEST_CHILD", "1")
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
    let hide = |path: &str| AgentRule {
        path: path.into(),
        access: Access::Hidden,
        written_as: None,
    };
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    app.files.create("Private/Salary.md", "s").unwrap();
    app.files.create("Public/Plan.md", "p").unwrap();
    let state = VaultState::open(app.vault.root()).unwrap();
    state.set_rules(vec![hide("Private")]).unwrap();

    let agent = Workspace::open(dir.path())
        .unwrap()
        .with_source(Source::Agent);
    assert!(matches!(
        agent.files.read("Private/Salary.md"),
        Err(Error::NotFound(_))
    ));
    assert!(agent.files.read("Public/Plan.md").is_ok());

    // During one request the rules it started with apply, even if the person edits them.
    {
        let request = agent.freeze_rules();
        assert!(request.files.read("Public/Plan.md").is_ok());
        state
            .set_rules(vec![hide("Private"), hide("Public")])
            .unwrap();
        assert!(request.files.read("Public/Plan.md").is_ok());
    }
    assert!(matches!(
        agent.files.read("Public/Plan.md"),
        Err(Error::NotFound(_))
    ));

    // Rules that can't be read pause agents instead of letting them see everything.
    let rules = std::path::Path::new(&std::env::var_os("MOSAIC_SETTINGS_DIR").unwrap())
        .join("vaults")
        .join(
            mosaic_core::vault_id::peek(app.vault.root())
                .unwrap()
                .unwrap()
                .id,
        )
        .join(mosaic_core::vault_state::RULES_FILE);
    std::fs::write(rules, "[{ half written").unwrap();
    assert!(matches!(
        agent.files.read("Private/Salary.md"),
        Err(Error::Denied(_))
    ));
    assert!(matches!(
        agent.files.read("Public/Plan.md"),
        Err(Error::Denied(_))
    ));
    assert!(app.files.read("Private/Salary.md").is_ok());
}

/// Runs `name` again in a child process with its own settings folder.
fn in_child(name: &str) -> bool {
    if std::env::var_os("MOSAIC_AGENT_RULES_TEST_CHILD").is_some() {
        return false;
    }
    let settings = tempfile::tempdir().unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", name, "--nocapture"])
        .env("MOSAIC_AGENT_RULES_TEST_CHILD", "1")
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
    true
}

#[test]
fn folder_rules_follow_a_rename_or_move_in_the_app() {
    if in_child("folder_rules_follow_a_rename_or_move_in_the_app") {
        return;
    }
    let rule = |path: &str, access: Access| AgentRule {
        path: path.into(),
        access,
        written_as: None,
    };
    let paths = |state: &VaultState| -> Vec<String> {
        state.rules().unwrap().into_iter().map(|r| r.path).collect()
    };
    for access in [Access::Hidden, Access::ReadOnly, Access::Review] {
        let dir = tempfile::tempdir().unwrap();
        let app = Workspace::open(dir.path()).unwrap();
        app.files.create("Private/Salary.md", "s").unwrap();
        app.files.create("Work/Team/Plan.md", "p").unwrap();
        app.files.create("Notes/Diary.md", "d").unwrap();
        app.files.create("Archive/Old.md", "o").unwrap();
        let state = VaultState::open(app.vault.root()).unwrap();
        state
            .set_rules(vec![
                rule("Private", access),
                rule("Work/Team", access),
                rule("Notes/Diary.md", access),
            ])
            .unwrap();
        let agent = Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent);
        let protected = |path: &str| match access {
            Access::Hidden => matches!(agent.files.read(path), Err(Error::NotFound(_))),
            _ => {
                agent.files.write(path, "agent", None).is_err() || {
                    // A review rule turns the write into a proposal: the file itself is unchanged.
                    app.files.read(path).unwrap().content.as_deref() != Some("agent")
                }
            }
        };
        assert!(protected("Private/Salary.md"));

        // A rename of the ruled folder.
        app.files.rename("Private", "Personal", true).unwrap();
        assert_eq!(
            paths(&state),
            ["Personal", "Work/Team", "Notes/Diary.md"],
            "{access:?}"
        );
        assert!(protected("Personal/Salary.md"), "{access:?}");
        // A move under another folder.
        app.files
            .rename("Personal", "Archive/Personal", true)
            .unwrap();
        assert!(protected("Archive/Personal/Salary.md"), "{access:?}");
        // A rename of a parent of a rule path.
        app.files.rename("Work", "Job", true).unwrap();
        assert!(protected("Job/Team/Plan.md"), "{access:?}");
        // A rename of a single ruled note.
        app.files
            .rename("Notes/Diary.md", "Notes/Journal.md", true)
            .unwrap();
        assert!(protected("Notes/Journal.md"), "{access:?}");
        assert_eq!(
            paths(&state),
            ["Archive/Personal", "Job/Team", "Notes/Journal.md"],
            "{access:?}"
        );
        // A folder that later takes the old name doesn't inherit the rule.
        app.files.create("Private/New.md", "n").unwrap();
        assert!(agent.files.read("Private/New.md").is_ok());
    }

    // A rename that fails leaves the rules as they were, including one already on the target.
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    app.files.create("Private/Salary.md", "s").unwrap();
    app.files.create("Taken/Other.md", "t").unwrap();
    let state = VaultState::open(app.vault.root()).unwrap();
    let rules = vec![
        rule("Private", Access::Hidden),
        rule("Taken", Access::Hidden),
    ];
    state.set_rules(rules.clone()).unwrap();
    assert!(matches!(
        app.files.rename("Private", "Taken", true),
        Err(Error::AlreadyExists(_))
    ));
    assert_eq!(state.rules().unwrap(), rules);

    // Rules that can't be updated stop the rename, so the folder is never left unprotected.
    let rules_file = std::path::Path::new(&std::env::var_os("MOSAIC_SETTINGS_DIR").unwrap())
        .join("vaults")
        .join(
            mosaic_core::vault_id::peek(app.vault.root())
                .unwrap()
                .unwrap()
                .id,
        )
        .join(mosaic_core::vault_state::RULES_FILE);
    std::fs::write(&rules_file, "[{ half written").unwrap();
    assert!(app.files.rename("Private", "Personal", true).is_err());
    assert!(app.files.read("Private/Salary.md").is_ok());
}

#[test]
fn agents_are_kept_out_while_a_ruled_folder_is_missing() {
    if in_child("agents_are_kept_out_while_a_ruled_folder_is_missing") {
        return;
    }
    let rule = |path: &str| AgentRule {
        path: path.into(),
        access: Access::Hidden,
        written_as: None,
    };
    // Renamed in Finder, moved to another parent, deleted.
    let outside: [(&str, Option<&str>); 3] = [
        ("Private", Some("Secret")),
        ("Private", Some("Archive/Private")),
        ("Private", None),
    ];
    for (from, to) in outside {
        let dir = tempfile::tempdir().unwrap();
        let app = Workspace::open(dir.path()).unwrap();
        app.files.create("Private/Salary.md", "s").unwrap();
        app.files.create("Archive/Old.md", "o").unwrap();
        app.files.create("Open.md", "o").unwrap();
        let state = VaultState::open(app.vault.root()).unwrap();
        // Rules match whatever the letter case.
        state.set_rules(vec![rule("private")]).unwrap();
        let agent = || {
            Workspace::open(dir.path())
                .unwrap()
                .with_source(Source::Agent)
        };
        assert!(agent().files.read("Open.md").is_ok());
        match to {
            Some(to) => std::fs::rename(dir.path().join(from), dir.path().join(to)).unwrap(),
            None => std::fs::remove_dir_all(dir.path().join(from)).unwrap(),
        }
        // Agents get nothing, and the message names no folder; the person keeps everything.
        for denied in [
            agent().files.read("Open.md").unwrap_err(),
            agent().files.list("", true).unwrap_err(),
            agent().search("s", 10).unwrap_err(),
        ] {
            assert!(
                matches!(&denied, Error::Denied(m) if !m.contains("Private")),
                "{denied}"
            );
        }
        assert!(app.files.list("", true).is_ok());
        if let Some(to) = to {
            assert!(app.files.read(&format!("{to}/Salary.md")).is_ok());
            // Pointing the rule at where the folder went lets agents back in, still kept out of it.
            state.set_rules(vec![rule(to)]).unwrap();
            assert!(agent().files.read("Open.md").is_ok());
            assert!(matches!(
                agent().files.read(&format!("{to}/Salary.md")),
                Err(Error::NotFound(_))
            ));
        } else {
            // Removing the rule of a deleted folder does too.
            state.set_rules(vec![]).unwrap();
            assert!(agent().files.read("Open.md").is_ok());
        }
    }
}

#[test]
fn a_ruled_folder_renamed_before_any_agent_asked_still_keeps_agents_out() {
    if in_child("a_ruled_folder_renamed_before_any_agent_asked_still_keeps_agents_out") {
        return;
    }
    let rule = |path: &str| AgentRule {
        path: path.into(),
        access: Access::Hidden,
        written_as: None,
    };
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    app.files.create("Private/Salary.md", "s").unwrap();
    app.files.create("Open.md", "o").unwrap();
    let state = VaultState::open(app.vault.root()).unwrap();
    let agent = || {
        Workspace::open(dir.path())
            .unwrap()
            .with_source(Source::Agent)
    };
    // Set in Settings › AI (the app remembers the folders then), and a rule for a folder that
    // doesn't exist yet: agents may create it, so it never pauses them.
    state
        .set_rules(vec![rule("Private"), rule("Later")])
        .unwrap();
    app.remember_rule_folders();
    // Moved in Mosaic: the rule follows, and its new name is remembered too.
    app.files.rename("Private", "Personal", true).unwrap();
    std::fs::rename(dir.path().join("Personal"), dir.path().join("Secret")).unwrap();
    // No agent request ever saw the folder, yet agents are kept out.
    assert!(matches!(
        agent().files.read("Open.md"),
        Err(Error::Denied(_))
    ));
    state
        .set_rules(vec![rule("Secret"), rule("Later")])
        .unwrap();
    app.remember_rule_folders();
    assert!(agent().files.read("Open.md").is_ok());
    // Removed in Finder before Mosaic opened it: opening the app remembers it first.
    let dir2 = tempfile::tempdir().unwrap();
    let app2 = Workspace::open(dir2.path()).unwrap();
    app2.files.create("Private/Salary.md", "s").unwrap();
    app2.files.create("Open.md", "o").unwrap();
    VaultState::open(app2.vault.root())
        .unwrap()
        .set_rules(vec![rule("Private")])
        .unwrap();
    Workspace::open(dir2.path())
        .unwrap()
        .remember_rule_folders();
    std::fs::remove_dir_all(dir2.path().join("Private")).unwrap();
    assert!(matches!(
        Workspace::open(dir2.path())
            .unwrap()
            .with_source(Source::Agent)
            .files
            .read("Open.md"),
        Err(Error::Denied(_))
    ));
}

#[test]
fn saved_searches_that_name_a_hidden_folder_are_left_out_for_agents() {
    if in_child("saved_searches_that_name_a_hidden_folder_are_left_out_for_agents") {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let app = Workspace::open(dir.path()).unwrap();
    app.files.create("Private/Salary.md", "s").unwrap();
    app.files.create("Open.md", "o").unwrap();
    let state = VaultState::open(app.vault.root()).unwrap();
    state
        .set_rules(vec![AgentRule {
            path: "Private".into(),
            access: Access::Hidden,
            written_as: None,
        }])
        .unwrap();
    for b in [
        "Open.md",
        "search:path:private salary",
        "query:linked-from:Private/Salary",
        "search:plan",
    ] {
        app.files.add_bookmark(b).unwrap();
    }
    let shown = |ws: &Workspace| -> Vec<String> {
        ws.files.bookmarks().into_iter().map(|b| b.path).collect()
    };
    assert_eq!(shown(&app).len(), 4);
    let agent = Workspace::open(dir.path())
        .unwrap()
        .with_source(Source::Agent);
    assert_eq!(shown(&agent), ["Open.md", "search:plan"]);
}
