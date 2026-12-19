//! Runs the `mosaic` command line against a copy of the fixture vault, like a script or a shell
//! agent would: subcommands, exit codes and JSON output.

use serde_json::Value;
use std::io::Write;
use std::path::Path;
use std::process::{Command, Stdio};

struct Out {
    code: i32,
    stdout: String,
    stderr: String,
}

fn mosaic(vault: &Path, args: &[&str], stdin: Option<&str>) -> Out {
    mosaic_in(
        vault,
        &vault.join(".test-settings"),
        &vault.join(".test-cache"),
        args,
        stdin,
    )
}

/// `mosaic` with its settings (Application Support) and cache folders given.
fn mosaic_in(
    vault: &Path,
    settings: &Path,
    cache: &Path,
    args: &[&str],
    stdin: Option<&str>,
) -> Out {
    let mut child = Command::new(env!("CARGO_BIN_EXE_mosaic"))
        .arg("--vault")
        .arg(vault)
        .args(args)
        .env("MOSAIC_CACHE_DIR", cache)
        .env("MOSAIC_SETTINGS_DIR", settings)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("run mosaic");
    {
        let mut pipe = child.stdin.take().unwrap();
        if let Some(text) = stdin {
            pipe.write_all(text.as_bytes()).unwrap();
        }
    }
    let out = child.wait_with_output().unwrap();
    Out {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

fn json(vault: &Path, args: &[&str]) -> Value {
    let mut all = vec!["--json"];
    all.extend_from_slice(args);
    let out = mosaic(vault, &all, None);
    assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
    serde_json::from_str(&out.stdout)
        .unwrap_or_else(|e| panic!("{args:?} printed no JSON ({e}): {}", out.stdout))
}

fn fixture() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let src = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/vault");
    assert!(
        Command::new("cp")
            .arg("-R")
            .arg(format!("{}/.", src.display()))
            .arg(dir.path())
            .status()
            .unwrap()
            .success()
    );
    dir
}

#[test]
fn templates_create_complete_notes_and_follow_renames_without_changing_raw_create() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    let v = root.as_path();
    json(
        v,
        &[
            "create",
            "Templates/Retro.md",
            "--content",
            "# {{title}}\nDate: {{date}}\n\n## Actions\n",
        ],
    );
    let settings = v.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let config = serde_json::json!({"templates":{v.to_str().unwrap():{"version":1,"folder":"Templates","rules":[{"folder":"Notes","template":"Templates/Retro.md"}]}},"other_setting":true});
    std::fs::write(settings.join("settings.json"), config.to_string()).unwrap();
    let list = json(v, &["templates", "--for", "Notes/Retro.md"]);
    assert_eq!(list["default"]["template"], "Templates/Retro.md");
    let p = json(
        v,
        &[
            "template",
            "render",
            "Notes/Retro.md",
            "--timestamp",
            "2026-10-08T23:59:00+02:00",
        ],
    );
    assert_eq!(p["content"], "# Retro\nDate: 2026-10-08\n\n## Actions\n");
    let n = json(
        v,
        &[
            "note",
            "create",
            "Notes/Retro.md",
            "--timestamp",
            p["context"]["timestamp"].as_str().unwrap(),
            "--expected-template-hash",
            p["template_hash"].as_str().unwrap(),
        ],
    );
    assert_eq!(n["template"], "Templates/Retro.md");
    assert_eq!(
        std::fs::read_to_string(v.join("Notes/Retro.md")).unwrap(),
        p["content"]
    );
    assert_eq!(
        json(v, &["history", "Notes/Retro.md"])
            .as_array()
            .unwrap()
            .len(),
        1
    );
    json(v, &["note", "create", "Notes/Blank.md", "--blank"]);
    assert_eq!(
        std::fs::read_to_string(v.join("Notes/Blank.md")).unwrap(),
        ""
    );
    json(
        v,
        &["create", "Notes/Report.md", "--content", "Finished report"],
    );
    assert_eq!(
        std::fs::read_to_string(v.join("Notes/Report.md")).unwrap(),
        "Finished report"
    );
    json(v, &["rename", "Templates", "Formats"]);
    assert_eq!(
        json(v, &["templates", "--for", "Notes/Next.md"])["default"]["template"],
        "Formats/Retro.md"
    );
    let saved: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(settings.join("settings.json")).unwrap())
            .unwrap();
    assert_eq!(saved["other_setting"], true);
    let collision = mosaic(v, &["note", "create", "Notes/Retro.md"], None);
    assert_eq!(collision.code, 1);
}

#[test]
fn index_backed_commands_read_the_index_as_it_is_while_the_app_keeps_it_current() {
    use mosaic_core::{Vault, Workspace, index::Index};
    let dir = fixture();
    let vault = std::fs::canonicalize(dir.path()).unwrap();
    let found = |word: &str| json(&vault, &["search", word]).as_array().unwrap().len();
    // No app: the command walks the vault (and creates the index this test then shares).
    assert_eq!(found("zebrafinch"), 0);
    let caches: Vec<_> = std::fs::read_dir(vault.join(".test-cache"))
        .unwrap()
        .map(|entry| entry.unwrap().path().join("index.db"))
        .filter(|db| db.exists())
        .collect();
    assert_eq!(caches.len(), 1, "{caches:?}");
    let db = &caches[0];

    // The app, as far as other processes can tell: the same index, reconciled, and a heartbeat.
    let app = Workspace::new(Vault::open(&vault).unwrap(), Index::open_at(db).unwrap());
    app.sync(|_, _| {}).unwrap();
    std::fs::write(vault.join("Unseen.md"), "A zebrafinch sings.\n").unwrap();
    // Marked right before the command, which must start within the heartbeat's 5 seconds.
    app.heartbeat();
    assert_eq!(
        found("zebrafinch"),
        0,
        "the command walked the vault although the app keeps the index current"
    );

    // The app quit: nothing vouches for the index any more, so the command looks for changes.
    std::fs::remove_file(db.with_extension("db.watched")).unwrap();
    assert_eq!(found("zebrafinch"), 1);
}

#[test]
fn notes_never_wait_on_the_planner() {
    let dir = fixture();
    let v = dir.path();
    // Reading notes doesn't create the planner's folder in a vault that never used it.
    let out = mosaic(v, &["read", "Ideas.md"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(!v.join(".mosaic").exists());
    // A damaged planner database doesn't stop notes from being read or changed.
    std::fs::create_dir_all(v.join(".mosaic")).unwrap();
    std::fs::write(v.join(".mosaic/planner.sqlite3"), "not a database").unwrap();
    let out = mosaic(v, &["read", "Ideas.md"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let out = mosaic(v, &["append", "Ideas.md"], Some("- more\n"));
    assert_eq!(out.code, 0, "{}", out.stderr);
}

#[test]
fn history_outlasts_caches_follows_a_moved_vault_and_isnt_shared_with_a_copy() {
    let dir = tempfile::tempdir().unwrap();
    let (settings, cache) = (dir.path().join("support"), dir.path().join("cache"));
    let src = fixture();
    let v = dir.path().join("Vault");
    std::fs::rename(src.path(), &v).unwrap();
    let run = |v: &Path, args: &[&str]| {
        let out = mosaic_in(v, &settings, &cache, args, None);
        assert_eq!(out.code, 0, "{args:?}: {}", out.stderr);
        out.stdout
    };
    let versions = |v: &Path| {
        let out = run(v, &["--json", "history", "Ideas.md"]);
        serde_json::from_str::<Value>(&out)
            .unwrap()
            .as_array()
            .unwrap()
            .len()
    };
    run(&v, &["write", "Ideas.md", "--content", "one"]);
    let before = versions(&v);
    assert!(before > 0);
    // Clearing Caches (the search index) keeps the undo history.
    std::fs::remove_dir_all(&cache).unwrap();
    assert_eq!(versions(&v), before);
    // A copy of the folder starts its own history…
    let copy = dir.path().join("Vault copy");
    assert!(
        Command::new("cp")
            .arg("-R")
            .arg(&v)
            .arg(&copy)
            .status()
            .unwrap()
            .success()
    );
    run(&copy, &["write", "Ideas.md", "--content", "copy"]);
    run(&copy, &["write", "Ideas.md", "--content", "copy 2"]);
    assert_eq!(
        versions(&v),
        before,
        "the copy wrote into the original's history"
    );
    // …and a moved vault keeps its own.
    let moved = dir.path().join("Renamed");
    std::fs::rename(&v, &moved).unwrap();
    assert_eq!(versions(&moved), before);
}

#[test]
fn create_read_append_and_patch() {
    let dir = fixture();
    let v = dir.path();
    assert_eq!(
        mosaic(v, &["create", "Notes/New.md"], Some("# New\nhello hello")).code,
        0
    );
    assert_eq!(
        mosaic(v, &["read", "Notes/New.md"], None).stdout.trim(),
        "# New\nhello hello"
    );
    assert_eq!(
        mosaic(v, &["append", "Notes/New.md", "--content", "more"], None).code,
        0
    );
    assert!(
        std::fs::read_to_string(v.join("Notes/New.md"))
            .unwrap()
            .ends_with("hello hello\nmore")
    );

    // The text occurs twice: refused, with a message saying so, and the file is untouched.
    let twice = mosaic(
        v,
        &[
            "patch",
            "Notes/New.md",
            "--find",
            "hello",
            "--replace",
            "bye",
        ],
        None,
    );
    assert_eq!(twice.code, 1);
    assert!(twice.stderr.contains("occurs 2 times"), "{}", twice.stderr);
    assert_eq!(
        mosaic(
            v,
            &[
                "patch",
                "Notes/New.md",
                "--find",
                "hello hello",
                "--replace",
                "bye"
            ],
            None
        )
        .code,
        0
    );

    // A file that already exists isn't overwritten by create.
    let again = mosaic(
        v,
        &["--json", "create", "Notes/New.md", "--content", "x"],
        None,
    );
    assert_eq!(again.code, 1);
    assert_eq!(
        serde_json::from_str::<Value>(&again.stderr).unwrap()["code"],
        "already_exists"
    );
}

#[test]
fn an_undo_that_is_only_proposed_says_so() {
    let dir = fixture();
    let v = dir.path();
    assert_eq!(
        mosaic(v, &["create", "Notes/Undo.md"], Some("one\n")).code,
        0
    );
    assert_eq!(
        mosaic(v, &["append", "Notes/Undo.md", "--content", "two"], None).code,
        0
    );
    let edited = json(v, &["activity"])
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["path"] == "Notes/Undo.md" && a["action"] == "edited")
        .expect("the append")["id"]
        .as_i64()
        .unwrap()
        .to_string();
    // Restricted to another folder, the undo becomes a proposal and nothing changes on disk.
    let out = mosaic(v, &["--may-change", "Elsewhere", "undo", &edited], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(out.stdout.starts_with("proposed:"), "{}", out.stdout);
    assert!(out.stdout.contains("proposal "), "{}", out.stdout);
    assert!(!out.stdout.contains("undone"), "{}", out.stdout);
    assert_eq!(
        std::fs::read_to_string(v.join("Notes/Undo.md")).unwrap(),
        "one\ntwo"
    );
}

#[test]
fn a_stale_hash_is_a_conflict_with_exit_code_3() {
    let dir = fixture();
    let v = dir.path();
    let read = json(v, &["read", "Ideas.md"]);
    let hash = read["hash"].as_str().unwrap().to_string();
    std::fs::write(v.join("Ideas.md"), "changed by someone else").unwrap();
    let out = mosaic(
        v,
        &[
            "--json",
            "write",
            "Ideas.md",
            "--content",
            "mine",
            "--expected-hash",
            &hash,
        ],
        None,
    );
    assert_eq!(out.code, 3);
    assert_eq!(
        serde_json::from_str::<Value>(&out.stderr).unwrap()["code"],
        "conflict"
    );
    assert_eq!(
        std::fs::read_to_string(v.join("Ideas.md")).unwrap(),
        "changed by someone else"
    );
    assert_eq!(
        mosaic(v, &["read", "Nope.md"], None).code,
        2,
        "not found exits with 2"
    );
}

#[test]
fn renaming_a_folder_keeps_links_between_and_into_its_notes() {
    let dir = fixture();
    let v = dir.path();
    std::fs::create_dir_all(v.join("Team")).unwrap();
    std::fs::write(
        v.join("Team/Alice.md"),
        "Works with [[Team/Bob]] and [Bob](Bob.md)",
    )
    .unwrap();
    std::fs::write(v.join("Team/Bob.md"), "Works with [[Team/Alice]]").unwrap();
    std::fs::write(v.join("Roster.md"), "See [[Team/Alice]]").unwrap();
    let out = json(v, &["rename", "Team", "People"]);
    assert_eq!(out["path"], "People");
    let alice = std::fs::read_to_string(v.join("People/Alice.md")).unwrap();
    assert!(
        alice.contains("[[People/Bob]]") || alice.contains("[[Bob]]"),
        "{alice}"
    );
    assert!(
        alice.contains("(Bob.md)"),
        "a relative link between moved notes still works: {alice}"
    );
    let roster = std::fs::read_to_string(v.join("Roster.md")).unwrap();
    assert!(
        roster.contains("People/Alice") || roster.contains("[[Alice]]"),
        "{roster}"
    );
}

#[test]
fn undoing_a_rename_rewrites_links_added_since() {
    let dir = fixture();
    let v = dir.path();
    assert_eq!(
        mosaic(v, &["rename", "Ideas.md", "Thoughts.md"], None).code,
        0
    );
    // Another editor (or a git pull) links the new name while Mosaic isn't running.
    std::fs::write(v.join("Later.md"), "See [[Thoughts]].\n").unwrap();
    let activity = json(v, &["activity"]);
    let id = activity
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["action"] == "renamed")
        .expect("the rename")["id"]
        .as_i64()
        .unwrap()
        .to_string();
    let out = mosaic(v, &["undo", &id], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(v.join("Ideas.md").exists());
    assert_eq!(
        std::fs::read_to_string(v.join("Later.md")).unwrap(),
        "See [[Ideas]].\n"
    );
}

#[test]
fn move_history_restore_and_render() {
    let dir = fixture();
    let v = dir.path();
    let moved = json(v, &["move", "Ideas.md", "Home.md", "--to", "Archive"]);
    assert_eq!(moved.as_array().unwrap().len(), 2);
    assert!(v.join("Archive/Ideas.md").exists());

    let original = std::fs::read_to_string(v.join("Archive/Ideas.md")).unwrap();
    mosaic(
        v,
        &["write", "Archive/Ideas.md", "--content", "overwritten"],
        None,
    );
    let history = json(v, &["history", "Archive/Ideas.md"]);
    let before = history
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["action"] == "before")
        .expect("the version before the write");
    let id = before["id"].as_i64().unwrap().to_string();
    assert_eq!(
        mosaic(v, &["restore", "Archive/Ideas.md", &id], None).code,
        0
    );
    assert_eq!(
        std::fs::read_to_string(v.join("Archive/Ideas.md")).unwrap(),
        original
    );
    // CLI changes show up in the activity log, and can be undone.
    let activity = json(v, &["activity"]);
    assert!(
        activity
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["source"] == "cli" && a["action"] == "restored")
    );

    let svg = v.join("board.svg");
    assert_eq!(
        mosaic(
            v,
            &["render", "Board.canvas", "-o", svg.to_str().unwrap()],
            None
        )
        .code,
        0
    );
    assert!(std::fs::read_to_string(&svg).unwrap().starts_with("<svg"));
    assert_eq!(
        mosaic(v, &["render", "Home.md"], None).code,
        2,
        "Home.md moved: not found"
    );
}

#[test]
fn preferences_leave_out_paths_hidden_from_agents() {
    let dir = fixture();
    let root = std::fs::canonicalize(dir.path()).unwrap();
    std::fs::create_dir_all(root.join("Private")).unwrap();
    std::fs::write(root.join("Private/Diary.md"), "d").unwrap();
    let settings = root.join(".test-settings");
    std::fs::create_dir_all(&settings).unwrap();
    let key = root.to_str().unwrap();
    let config = serde_json::json!({
        "vault_preferences": { key: { "startup_note": "Private/Diary.md", "new_note_folder": "Inbox" } },
        "agent_rules": { key: [{ "path": "Private", "access": "hidden" }] },
    });
    std::fs::write(settings.join("settings.json"), config.to_string()).unwrap();
    let prefs = json(&root, &["preferences"]);
    assert_eq!(prefs["startup_note"], "");
    assert_eq!(prefs["new_note_folder"], "Inbox");
    let text = mosaic(&root, &["preferences"], None);
    assert!(!text.stdout.contains("Private"), "{}", text.stdout);
}

#[test]
fn the_guide_prints_whole_or_by_topic_and_a_wrong_topic_names_the_right_ones() {
    let dir = fixture();
    let whole = mosaic(dir.path(), &["guide"], None);
    assert_eq!(whole.code, 0);
    assert!(whole.stdout.contains("## Ground rules") && whole.stdout.contains("## Planner tasks"));
    let canvas = mosaic(dir.path(), &["guide", "canvas"], None);
    assert_eq!(canvas.code, 0);
    assert!(canvas.stdout.contains("## Canvases (JSON Canvas 1.0)"));
    assert!(!canvas.stdout.contains("## Ground rules"));
    let rules = mosaic(dir.path(), &["guide", "rules"], None);
    assert_eq!(rules.code, 0);
    assert!(rules.stdout.contains("## Ground rules") && !rules.stdout.contains("## More, when"));
    let start = mosaic(dir.path(), &["guide", "start"], None);
    assert!(
        start.stdout.contains("run `mosaic guide <topic>`"),
        "{}",
        start.stdout
    );
    assert!(start.stdout.len() * 4 < whole.stdout.len());
    let wrong = mosaic(dir.path(), &["guide", "recipes"], None);
    assert_ne!(wrong.code, 0);
    assert!(
        wrong
            .stderr
            .contains("start, rules, notes, canvas, workflows, planner, all"),
        "{}",
        wrong.stderr
    );
}

#[test]
fn part_of_a_note_is_read_by_heading_or_lines_and_search_pages() {
    let dir = fixture();
    std::fs::write(
        dir.path().join("Long.md"),
        "# Plan\nintro\n## Goals\nship it\n## Risks\nnone\n",
    )
    .unwrap();
    let goals = mosaic(dir.path(), &["read", "Long.md", "--heading", "Goals"], None);
    assert_eq!(goals.code, 0, "{}", goals.stderr);
    assert_eq!(goals.stdout.trim_end(), "## Goals\nship it");
    let part = json(dir.path(), &["read", "Long.md", "--lines", "5-"]);
    assert_eq!(part["content"], "## Risks\nnone\n");
    assert_eq!(part["part"]["lines"], serde_json::json!([5, 6]));
    let whole = json(dir.path(), &["read", "Long.md"]);
    assert!(whole.get("part").is_none());
    assert_eq!(whole["hash"], part["hash"]);
    let both = mosaic(
        dir.path(),
        &["read", "Long.md", "--heading", "Goals", "--lines", "1"],
        None,
    );
    assert_ne!(both.code, 0);
    let missing = mosaic(
        dir.path(),
        &["read", "Long.md", "--heading", "Budget"],
        None,
    );
    assert_eq!(
        missing.code, 2,
        "a missing heading is `not found`: {}",
        missing.stderr
    );
    assert!(
        missing.stderr.contains("Plan · Goals · Risks"),
        "{}",
        missing.stderr
    );

    for i in 0..3 {
        std::fs::write(dir.path().join(format!("P{i}.md")), "pagedword here\n").unwrap();
    }
    let all = json(dir.path(), &["search", "pagedword"]);
    let rest = json(dir.path(), &["search", "pagedword", "--offset", "2"]);
    assert_eq!(all.as_array().unwrap().len(), 3);
    assert_eq!(rest.as_array().unwrap().len(), 1);
    assert_eq!(rest[0]["path"], all[2]["path"]);
}

#[test]
fn the_skill_is_installed_checked_and_removed_without_a_vault() {
    let home = tempfile::tempdir().unwrap();
    let skill = home.path().join("skills/mosaic");
    let run = |args: &[&str]| {
        let out = Command::new(env!("CARGO_BIN_EXE_mosaic"))
            .args(args)
            .arg("--dir")
            .arg(&skill)
            .env_remove("MOSAIC_VAULT")
            .env("MOSAIC_SETTINGS_DIR", home.path().join("settings"))
            .env("MOSAIC_CACHE_DIR", home.path().join("cache"))
            .output()
            .unwrap();
        (
            out.status.code(),
            String::from_utf8_lossy(&out.stdout).into_owned(),
        )
    };
    let (code, text) = run(&["skill", "status"]);
    assert_eq!(code, Some(0));
    assert!(text.contains("not installed"), "{text}");
    let (code, text) = run(&["--json", "skill", "install"]);
    assert_eq!(code, Some(0));
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap()["state"],
        "current"
    );
    assert!(skill.join("SKILL.md").is_file() && skill.join("reference/canvas.md").is_file());
    std::fs::write(skill.join("reference/canvas.md"), "old").unwrap();
    assert!(run(&["skill", "status"]).1.contains("not this version's"));
    let (_, text) = run(&["--json", "skill", "remove"]);
    assert_eq!(
        serde_json::from_str::<Value>(&text).unwrap()["state"],
        "missing"
    );
    assert!(!skill.exists());
}
