//! Runs the `mosaic` command line against a copy of the fixture vault, like a script or a shell
//! agent would: subcommands, exit codes and JSON output.

#[path = "support/activity.rs"]
mod activity;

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
fn a_tag_is_renamed_from_the_terminal_and_the_rename_undone() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    let a = "---\ntags: [project, keep]\n---\n#project/alpha and `#project`\n";
    std::fs::write(v.join("A.md"), a).unwrap();
    std::fs::write(v.join("B.md"), "#project b\n").unwrap();

    // --dry-run says what would change and changes nothing.
    let out = mosaic(
        v,
        &["tags", "rename", "#project", "work", "--dry-run"],
        None,
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout.starts_with(
            "would rename #project to #work, with 1 nested tag (#project/alpha): 3 in 2 notes"
        ),
        "{}",
        out.stdout
    );
    assert!(out.stdout.contains("     2  A.md"), "{}", out.stdout);
    assert_eq!(std::fs::read_to_string(v.join("A.md")).unwrap(), a);

    let renamed = json(v, &["tags", "rename", "project", "work"]);
    assert_eq!(renamed["changed"], serde_json::json!(["A.md", "B.md"]));
    assert_eq!(renamed["occurrences"], 3);
    assert_eq!(
        std::fs::read_to_string(v.join("A.md")).unwrap(),
        "---\ntags: [work, keep]\n---\n#work/alpha and `#project`\n"
    );
    let tags = mosaic(v, &["tags"], None).stdout;
    assert!(
        tags.contains("#work  2") && !tags.contains("#project"),
        "{tags}"
    );
    // The activity names the operation each change belongs to.
    let operation = renamed["operation"].as_i64().unwrap().to_string();
    let activity = mosaic(v, &["activity"], None).stdout;
    assert!(
        activity.contains(&format!(
            "[operation {operation}: Renamed #project to #work, 2 notes]"
        )),
        "{activity}"
    );

    let out = mosaic(v, &["tags", "undo", &operation], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .starts_with("undone: Renamed #project to #work (2 notes)"),
        "{}",
        out.stdout
    );
    assert_eq!(std::fs::read_to_string(v.join("A.md")).unwrap(), a);

    // A name that can't be a tag is refused; a tag nobody uses is not found (exit code 2).
    let out = mosaic(v, &["tags", "rename", "project", "two words"], None);
    assert_eq!(out.code, 1, "{}", out.stderr);
    assert!(out.stderr.contains("can't be a tag"), "{}", out.stderr);
    assert_eq!(mosaic(v, &["tags", "rename", "nowhere", "x"], None).code, 2);
    // The same name: nothing to do, and it says so.
    let out = mosaic(v, &["tags", "rename", "project", "#project"], None);
    assert!(out.stdout.starts_with("nothing to do"), "{}", out.stdout);
}

#[test]
fn text_is_replaced_from_the_terminal_and_the_replace_undone() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    let a = "---\ntitle: old plan\n---\n# Old\n\n[[old note]], due 2026-12-20.\n";
    std::fs::write(v.join("A.md"), a).unwrap();
    std::fs::create_dir(v.join("Sub")).unwrap();
    std::fs::write(v.join("Sub/B.txt"), "plain old text\r\nolder\r\n").unwrap();

    // --dry-run prints each change on its line and changes nothing.
    let out = mosaic(v, &["replace", "old", "new", "--dry-run"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        out.stdout,
        "A.md\n  2: title: [-old-]{+new+} plan\n  4: # [-Old-]{+new+}\n  \
         6: [[[-old-]{+new+} note]], due 2026-12-20.\nSub/B.txt\n  1: plain [-old-]{+new+} text\n  \
         2: [-old-]{+new+}er\nwould make 5 replacements in 2 files (nothing was changed)\n"
    );
    assert_eq!(std::fs::read_to_string(v.join("A.md")).unwrap(), a);

    // Whole words in one folder; the file keeps its Windows line endings.
    let replaced = json(v, &["replace", "old", "new", "--word", "--path", "Sub"]);
    assert_eq!(replaced["changed"], serde_json::json!(["Sub/B.txt"]));
    assert_eq!(replaced["replacements"], 1);
    assert_eq!(
        std::fs::read_to_string(v.join("Sub/B.txt")).unwrap(),
        "plain new text\r\nolder\r\n"
    );
    let operation = replaced["operation"].as_i64().unwrap().to_string();
    let activity = mosaic(v, &["activity"], None).stdout;
    assert!(
        activity.contains(&format!(
            "[operation {operation}: Replaced “old” with “new”, 1 note]"
        )),
        "{activity}"
    );

    // A pattern with groups, matching case; the answer says how to take it back.
    let out = mosaic(
        v,
        &[
            "replace",
            r"(\d{4})-(\d{2})-(\d{2})",
            "$3.$2.$1",
            "--regex",
            "--case",
        ],
        None,
    );
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .starts_with("replaced: 1 replacement in 1 file\n"),
        "{}",
        out.stdout
    );
    assert!(
        out.stdout
            .contains("Undo it with `mosaic undo --operation "),
        "{}",
        out.stdout
    );
    assert!(
        std::fs::read_to_string(v.join("A.md"))
            .unwrap()
            .contains("due 20.12.2026.")
    );

    let out = mosaic(v, &["undo", "--operation", &operation], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .starts_with("undone: Replaced “old” with “new” (1 note)"),
        "{}",
        out.stdout
    );
    assert_eq!(
        std::fs::read_to_string(v.join("Sub/B.txt")).unwrap(),
        "plain old text\r\nolder\r\n"
    );

    // An empty replacement deletes; nothing found says so; a bad pattern is refused with why.
    let out = mosaic(v, &["replace", "plain ", "", "--dry-run"], None);
    assert!(
        out.stdout.contains("1: [-plain -]old text"),
        "{}",
        out.stdout
    );
    let out = mosaic(v, &["replace", "nowhere", "x"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(out.stdout.starts_with("nothing replaced"), "{}", out.stdout);
    let out = mosaic(v, &["replace", "(", "x", "--regex"], None);
    assert_eq!(out.code, 1, "{}", out.stderr);
    assert!(
        out.stderr
            .contains("Not a regular expression Mosaic can run"),
        "{}",
        out.stderr
    );
}

/// A replace, a tag rename and an operation's undo that left files as they were print what they
/// did and what they left, then exit with the conflict code, so a script doesn't take a partial
/// run for a whole one.
#[test]
fn a_run_that_left_files_as_they_were_says_which_and_exits_with_3() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    std::fs::write(v.join("A.md"), "old a\n").unwrap();
    // One byte under the largest file Mosaic keeps a version of: any growth is too much.
    let big = format!("old{}\n", "x".repeat(2 * 1024 * 1024 - 5));
    std::fs::write(v.join("Big.md"), &big).unwrap();

    let out = mosaic(v, &["replace", "old", "newer"], None);
    assert_eq!(out.code, 3, "{}", out.stdout);
    assert!(
        out.stdout.starts_with(
            "replaced: 1 replacement in 1 file\nskipped Big.md: the result would be over 2 MB"
        ),
        "{}",
        out.stdout
    );
    assert!(
        out.stdout
            .contains("Undo it with `mosaic undo --operation "),
        "{}",
        out.stdout
    );
    assert_eq!(
        out.stderr.trim(),
        "mosaic: 1 file left as it was (listed above)"
    );
    assert_eq!(
        std::fs::read_to_string(v.join("A.md")).unwrap(),
        "newer a\n"
    );
    assert_eq!(std::fs::read_to_string(v.join("Big.md")).unwrap(), big);
    // A dry run only reports, so it is no partial run.
    let out = mosaic(v, &["replace", "newer", "newest", "--dry-run"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    std::fs::remove_file(v.join("Big.md")).unwrap();

    // With --json the result is on stdout as ever, and the reason on stderr.
    std::fs::write(v.join("A.md"), "old a\n").unwrap();
    std::fs::write(v.join("B.md"), "old b\n").unwrap();
    let out = mosaic(v, &["--json", "replace", "old", "new"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let replaced: Value = serde_json::from_str(&out.stdout).unwrap();
    let operation = replaced["operation"].as_i64().unwrap().to_string();
    // B.md is edited after the replace: the undo takes A.md back and leaves B.md.
    std::fs::write(v.join("B.md"), "new b, and more\n").unwrap();
    let out = mosaic(v, &["--json", "undo", "--operation", &operation], None);
    assert_eq!(out.code, 3, "{}", out.stdout);
    let undone: Value = serde_json::from_str(&out.stdout).unwrap();
    assert_eq!(undone["restored"], serde_json::json!(["A.md"]));
    assert_eq!(undone["skipped"][0]["path"], "B.md");
    assert_eq!(
        serde_json::from_str::<Value>(&out.stderr).unwrap(),
        serde_json::json!({ "code": "conflict", "message": "1 file left as it was (listed above)" })
    );
    assert_eq!(std::fs::read_to_string(v.join("A.md")).unwrap(), "old a\n");
    assert_eq!(
        std::fs::read_to_string(v.join("B.md")).unwrap(),
        "new b, and more\n"
    );

    // A tag written in a way that can't be rewritten safely is left, and the rename says so.
    let odd = "---\ntags: |\n  project\n---\nBody\n";
    std::fs::write(v.join("Odd.md"), odd).unwrap();
    std::fs::write(v.join("N.md"), "#project\n").unwrap();
    let out = mosaic(v, &["tags", "rename", "project", "work", "--dry-run"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let out = mosaic(v, &["tags", "rename", "project", "work"], None);
    assert_eq!(out.code, 3, "{}", out.stdout);
    assert!(out.stdout.contains("skipped Odd.md: "), "{}", out.stdout);
    assert_eq!(std::fs::read_to_string(v.join("N.md")).unwrap(), "#work\n");
    assert_eq!(std::fs::read_to_string(v.join("Odd.md")).unwrap(), odd);
    let operation = out
        .stdout
        .split("mosaic tags undo ")
        .nth(1)
        .and_then(|rest| rest.split('`').next())
        .unwrap_or_else(|| panic!("{}", out.stdout))
        .to_string();
    // Its undo with every note changed since brings nothing back, and doesn't say "undone".
    std::fs::write(v.join("N.md"), "#work, edited\n").unwrap();
    let out = mosaic(v, &["tags", "undo", &operation], None);
    assert_eq!(out.code, 3, "{}", out.stdout);
    assert!(
        out.stdout
            .starts_with("nothing undone: Renamed #project to #work\nskipped N.md: "),
        "{}",
        out.stdout
    );
}

/// One run stops at 5000 replacements and says more remain; `--tag` keeps it to tagged notes.
#[test]
fn a_replace_says_when_it_stopped_at_its_limit_and_keeps_to_a_tag() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    std::fs::write(v.join("Many.md"), "old\n".repeat(5_001)).unwrap();
    std::fs::write(v.join("Tagged.md"), "---\ntags: [work/q3]\n---\nold\n").unwrap();
    std::fs::write(v.join("Other.md"), "old, #home\n").unwrap();

    let out = mosaic(v, &["replace", "old", "new", "--tag", "#work"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .starts_with("replaced: 1 replacement in 1 file\n"),
        "{}",
        out.stdout
    );
    assert_eq!(
        std::fs::read_to_string(v.join("Other.md")).unwrap(),
        "old, #home\n"
    );
    let preview = json(v, &["replace", "old", "new", "--tag", "home", "--dry-run"]);
    assert_eq!(preview["files"].as_array().unwrap().len(), 1, "{preview}");
    assert_eq!(preview["files"][0]["path"], "Other.md");

    // The dry run and the run both stop at the limit and say so; the next run does the rest.
    let out = mosaic(v, &["replace", "old", "new", "--dry-run"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let limit =
        "more matches remain: one run stops at 5000 replacements; run it again for the next ones";
    assert!(
        out.stdout
            .contains("would make 5000 replacements in 1 file (nothing was changed)")
            && out.stdout.contains(limit),
        "{}",
        &out.stdout[out.stdout.len().saturating_sub(300)..]
    );
    let out = mosaic(v, &["replace", "old", "new"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert!(
        out.stdout
            .starts_with("replaced: 5000 replacements in 1 file\n")
            && out.stdout.contains(limit),
        "{}",
        out.stdout
    );
    let rest = json(v, &["replace", "old", "new"]);
    assert_eq!(rest["replacements"], 2, "{rest}");
    assert_eq!(rest["capped"], false);
    assert_eq!(rest["changed"], serde_json::json!(["Many.md", "Other.md"]));
}

/// A file too large to keep a version of still goes to the Trash, with no undo offered.
#[test]
fn a_move_to_the_trash_that_cant_be_undone_offers_no_undo() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    std::fs::write(v.join("Huge.md"), "x".repeat(2 * 1024 * 1024 + 1)).unwrap();
    let out = mosaic(v, &["delete", "Huge.md"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(out.stdout, "moved Huge.md to the Trash\n");
    assert!(!v.join("Huge.md").exists());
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

/// The first 8 characters of an id, as the commands print it and take it back.
fn short(id: &Value) -> String {
    id.as_str().unwrap()[..8].to_string()
}

#[test]
fn any_tool_runs_from_the_terminal_and_its_errors_are_exit_codes() {
    let dir = fixture();
    let v = dir.path();
    assert_eq!(
        mosaic(v, &["create", "Callme.md", "-c", "zebrafinch\n"], None).code,
        0
    );

    let listed = mosaic(v, &["tools"], None);
    assert_eq!(listed.code, 0, "{}", listed.stderr);
    assert!(listed.stdout.contains("read_file") && listed.stdout.contains("create_planner_task"));
    let one = mosaic(v, &["tools", "read_file"], None);
    assert!(
        one.stdout.contains("path (string, required)"),
        "{}",
        one.stdout
    );
    assert_eq!(json(v, &["tools", "read_file"])["name"], "read_file");
    assert_eq!(mosaic(v, &["tools", "nope"], None).code, 2);

    // No arguments, inline arguments, and arguments on stdin.
    assert_eq!(
        json(v, &["call", "list_planner_epics"]),
        serde_json::json!([])
    );
    let read = json(v, &["call", "read_file", r#"{"path":"Callme.md"}"#]);
    assert!(read["content"].as_str().unwrap().contains("zebrafinch"));
    let found = mosaic(
        v,
        &["call", "search", "-"],
        Some(r#"{"query":"zebrafinch"}"#),
    );
    assert_eq!(found.code, 0, "{}", found.stderr);
    assert!(found.stdout.contains("Callme.md"), "{}", found.stdout);

    // A tool's own error keeps its code: not found is 2, like `mosaic read`.
    let missing = mosaic(v, &["call", "read_file", r#"{"path":"Nope.md"}"#], None);
    assert_eq!(missing.code, 2, "{}", missing.stderr);
    assert!(missing.stderr.starts_with("mosaic: "), "{}", missing.stderr);
    let stale = mosaic(
        v,
        &[
            "call",
            "edit_file",
            r#"{"path":"Callme.md","content":"x","expected_hash":"0000"}"#,
        ],
        None,
    );
    assert_eq!(stale.code, 3, "{}", stale.stderr);

    // What the server refuses: an unknown tool, arguments that don't fit, arguments that aren't an object.
    let unknown = mosaic(v, &["call", "nope"], None);
    assert_eq!(unknown.code, 2);
    assert!(
        unknown.stderr.contains("mosaic tools"),
        "{}",
        unknown.stderr
    );
    let misfit = mosaic(v, &["--json", "call", "read_file", r#"{"pth":"x"}"#], None);
    assert_eq!(misfit.code, 1);
    let body: Value = serde_json::from_str(&misfit.stderr).unwrap();
    assert_eq!(body["code"], "invalid", "{body}");
    assert!(body["message"].as_str().unwrap().contains("pth"), "{body}");
    assert_eq!(mosaic(v, &["call", "read_file", "not json"], None).code, 1);
    assert_eq!(mosaic(v, &["call", "read_file", "[1]"], None).code, 1);
}

#[test]
fn a_board_column_limit_is_set_shown_and_removed_from_the_terminal() {
    let dir = fixture();
    let v = dir.path();
    for title in ["One", "Two"] {
        let added = mosaic(v, &["board", "add", title, "--status", "in-progress"], None);
        assert_eq!(added.code, 0, "{}", added.stderr);
    }
    let set = mosaic(v, &["board", "limit", "in-progress", "1"], None);
    assert_eq!(set.code, 0, "{}", set.stderr);
    assert_eq!(set.stdout.trim(), "In progress: 2/1  over limit");
    let board = mosaic(v, &["board"], None).stdout;
    assert!(
        board.starts_with("In progress  2/1  over limit\n"),
        "{board}"
    );
    assert_eq!(
        mosaic(v, &["board", "limit", "in-progress", "0"], None).code,
        1
    );
    assert_eq!(
        mosaic(v, &["board", "limit", "in-progress", "many"], None).code,
        1
    );
    let cleared = mosaic(v, &["board", "limit", "in-progress", "none"], None);
    assert_eq!(cleared.stdout.trim(), "In progress: no limit");
    let board = mosaic(v, &["board"], None).stdout;
    assert!(board.starts_with("In progress\n"), "{board}");
}

#[test]
fn the_board_is_worked_from_the_terminal_by_the_start_of_an_id() {
    let dir = fixture();
    let v = dir.path();
    assert!(
        mosaic(v, &["board"], None)
            .stdout
            .starts_with("No open tasks")
    );
    assert_eq!(
        mosaic(v, &["board", "epics"], None).stdout.trim(),
        "No epics."
    );

    let added = mosaic(
        v,
        &[
            "board",
            "add",
            "Write",
            "the",
            "report",
            "--due",
            "2026-12-24",
        ],
        None,
    );
    assert_eq!(added.code, 0, "{}", added.stderr);
    assert!(added.stdout.starts_with("added "), "{}", added.stdout);
    let plan = json(v, &["board", "add", "Plan", "--status", "blocked"]);
    assert_eq!(plan["status"], "blocked");
    let id = short(&plan["id"]);

    let board = mosaic(v, &["board"], None).stdout;
    assert!(
        board.contains("Blocked\n") && board.contains(&format!("{id}  Plan")),
        "{board}"
    );
    assert!(
        board.contains("Write the report  · due 2026-12-24"),
        "{board}"
    );

    let moved = mosaic(v, &["board", "move", &id, "in-progress"], None);
    assert_eq!(moved.code, 0, "{}", moved.stderr);
    assert!(moved.stdout.contains("to In progress"), "{}", moved.stdout);
    assert_eq!(mosaic(v, &["board", "done", &id], None).code, 0);
    assert!(
        !mosaic(v, &["board"], None).stdout.contains("Plan"),
        "done tasks leave the open board"
    );
    let all = mosaic(v, &["board", "--all"], None).stdout;
    assert!(all.contains(&format!("Done\n  {id}  Plan")), "{all}");
    let shown = mosaic(v, &["board", "show", &id], None).stdout;
    assert!(
        shown.starts_with("Plan\n") && shown.contains("status    Done"),
        "{shown}"
    );
    assert_eq!(mosaic(v, &["board", "reopen", &id], None).code, 0);
    assert_eq!(json(v, &["board", "show", &id])["status"], "new");

    // An id nothing starts with is not found; the changes above were the command line's.
    let nothing = mosaic(v, &["board", "show", "zzzzzzzz"], None);
    assert_eq!(nothing.code, 2, "{}", nothing.stderr);
    let activity = mosaic(v, &["call", "list_planner_activity"], None);
    assert_eq!(activity.code, 0, "{}", activity.stderr);
    assert!(activity.stdout.contains("\"cli\""), "{}", activity.stdout);
    assert!(
        !activity.stdout.contains("\"agent\""),
        "{}",
        activity.stdout
    );
}

#[test]
fn to_dos_are_added_ticked_and_removed_from_the_terminal() {
    let dir = fixture();
    let v = dir.path();
    assert_eq!(mosaic(v, &["todo"], None).stdout.trim(), "Nothing to do.");
    assert_eq!(mosaic(v, &["todo", "add"], None).code, 1, "nothing to add");

    let call = json(v, &["todo", "add", "Call", "the", "bank"]);
    assert_eq!(call["text"], "Call the bank");
    let id = short(&call["id"]);
    let task = json(v, &["board", "add", "Ship"]);
    let listed = mosaic(v, &["todo", "add", "--task", &short(&task["id"])], None);
    assert_eq!(listed.code, 0, "{}", listed.stderr);
    let list = mosaic(v, &["todo"], None).stdout;
    assert!(list.contains(&format!("[ ] {id}  Call the bank")), "{list}");
    assert!(list.contains("Ship  · Board: New"), "{list}");

    assert_eq!(mosaic(v, &["todo", "done", &id], None).code, 0);
    assert!(!mosaic(v, &["todo"], None).stdout.contains("Call the bank"));
    assert!(
        mosaic(v, &["todo", "--all"], None)
            .stdout
            .contains(&format!("[x] {id}"))
    );
    assert_eq!(mosaic(v, &["todo", "reopen", &id], None).code, 0);
    assert!(
        mosaic(v, &["todo"], None)
            .stdout
            .contains(&format!("[ ] {id}"))
    );
    let removed = mosaic(v, &["todo", "remove", &id], None);
    assert!(removed.stdout.starts_with("removed "), "{}", removed.stdout);
    assert!(
        !mosaic(v, &["todo", "--all"], None)
            .stdout
            .contains("Call the bank")
    );
    assert_eq!(
        mosaic(v, &["todo", "done", &id], None).code,
        2,
        "it is gone"
    );
}

#[test]
fn the_calendar_lists_adds_and_exports_events() {
    let dir = fixture();
    let v = dir.path();
    let empty = mosaic(v, &["calendar", "2026-12-20", "2026-12-26"], None);
    assert_eq!(
        empty.stdout.trim(),
        "Nothing from 2026-12-20 to 2026-12-26."
    );

    // Midday UTC is the same day in every timezone a test machine is likely to be in.
    let timed = json(
        v,
        &[
            "calendar",
            "add",
            "Dentist",
            "--start",
            "2026-12-21T12:00:00+00:00",
            "--location",
            "Clinic",
        ],
    );
    assert_eq!(timed["all_day"], false);
    let end = timed["end_value"].as_str().unwrap();
    assert!(
        end.starts_with("2026-12-21T13:00:00"),
        "an hour unless --end says otherwise: {end}"
    );
    let day = json(v, &["calendar", "add", "Holiday", "--start", "2026-12-22"]);
    assert_eq!(
        (&day["start_value"], &day["end_value"]),
        (&"2026-12-22".into(), &"2026-12-23".into())
    );
    assert_eq!(
        mosaic(v, &["calendar", "add", "Odd", "--start", "someday"], None).code,
        1
    );

    let week = mosaic(v, &["calendar", "2026-12-20", "2026-12-26"], None).stdout;
    assert!(week.contains("Mon 2026-12-21\n"), "{week}");
    assert!(week.contains("  Dentist  (Clinic)"), "{week}");
    assert!(
        week.contains("Tue 2026-12-22\n  all day      Holiday"),
        "{week}"
    );

    let ics = mosaic(v, &["calendar", "export"], None).stdout;
    assert!(
        ics.starts_with("BEGIN:VCALENDAR") && ics.contains("Dentist"),
        "{ics}"
    );
    assert_eq!(json(v, &["calendar", "export"]), Value::String(ics.clone()));
    let file = v.join("events.ics");
    let wrote = mosaic(
        v,
        &["calendar", "export", "-o", file.to_str().unwrap()],
        None,
    );
    assert_eq!(wrote.code, 0, "{}", wrote.stderr);
    assert_eq!(std::fs::read_to_string(&file).unwrap(), ics);
}

#[test]
fn the_index_and_unfinished_moves_are_checked_from_the_terminal() {
    let dir = fixture();
    let v = dir.path();
    let health = mosaic(v, &["index"], None);
    assert_eq!(health.code, 0, "{}", health.stderr);
    assert!(
        health.stdout.starts_with("Search index: healthy"),
        "{}",
        health.stdout
    );
    assert_eq!(json(v, &["index"])["app_watching"], false);
    let rebuilt = json(v, &["index", "rebuild"]);
    assert!(rebuilt["indexed"].as_u64().unwrap() > 0, "{rebuilt}");
    assert!(
        mosaic(v, &["index", "rebuild"], None)
            .stdout
            .starts_with("Indexed ")
    );

    assert!(
        mosaic(v, &["links", "unfinished"], None)
            .stdout
            .starts_with("No unfinished moves")
    );
    assert_eq!(json(v, &["links", "unfinished"]), serde_json::json!([]));
    assert_ne!(
        mosaic(v, &["links", "fix", "999"], None).code,
        0,
        "no such move"
    );
}

#[test]
fn completions_are_printed_for_a_shell() {
    let dir = fixture();
    let zsh = mosaic(dir.path(), &["completions", "zsh"], None);
    assert_eq!(zsh.code, 0, "{}", zsh.stderr);
    assert!(
        zsh.stdout.starts_with("#compdef mosaic"),
        "{}",
        &zsh.stdout[..80.min(zsh.stdout.len())]
    );
    let bash = mosaic(dir.path(), &["completions", "bash"], None).stdout;
    assert!(bash.contains("board") && bash.contains("doctor"));
    assert_eq!(
        mosaic(dir.path(), &["completions", "nosuchshell"], None).code,
        2,
        "clap's usage error"
    );
}

/// `mosaic doctor` in a home of its own, so nothing on the test machine leaks in.
fn doctor(home: &Path, args: &[&str]) -> Out {
    let out = Command::new(env!("CARGO_BIN_EXE_mosaic"))
        .args(args)
        .env_remove("MOSAIC_VAULT")
        .env_remove("CLAUDE_CONFIG_DIR")
        .env_remove("XDG_CONFIG_HOME")
        .env("HOME", home)
        .env("MOSAIC_CACHE_DIR", home.join("cache"))
        .env("MOSAIC_SETTINGS_DIR", home.join("settings"))
        .env("MOSAIC_LOG_DIR", home.join("log"))
        .output()
        .expect("run mosaic");
    Out {
        code: out.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    }
}

#[test]
fn doctor_checks_the_setup_and_fails_only_when_mosaic_cant_work() {
    let dir = fixture();
    let home = tempfile::tempdir().unwrap();
    let vault = dir.path().to_str().unwrap();

    let well = doctor(home.path(), &["--vault", vault, "doctor"]);
    assert_eq!(well.code, 0, "{}{}", well.stdout, well.stderr);
    for name in ["version", "vault", "index", "claude-desktop", "skill"] {
        assert!(
            well.stdout
                .lines()
                .any(|l| l.starts_with("ok") && l.contains(name)),
            "{name}: {}",
            well.stdout
        );
    }
    let report: Value =
        serde_json::from_str(&doctor(home.path(), &["--vault", vault, "--json", "doctor"]).stdout)
            .unwrap();
    assert_eq!(report["ok"], true, "{report}");
    assert!(
        report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["level"] == "ok"),
        "{report}"
    );

    // No vault anywhere is worth a look, not a failure: the app may simply not have run yet.
    let none = doctor(home.path(), &["doctor"]);
    assert_eq!(none.code, 0, "{}", none.stdout);
    assert!(
        none.stdout
            .lines()
            .any(|l| l.starts_with("warn") && l.contains("vault")),
        "{}",
        none.stdout
    );

    // A vault that can't be opened is one: exit 1, and the line says what to do.
    let gone = doctor(home.path(), &["--vault", "/nowhere/at/all", "doctor"]);
    assert_eq!(gone.code, 1, "{}", gone.stdout);
    assert!(gone.stdout.contains("FAIL  vault"), "{}", gone.stdout);
    assert!(gone.stdout.contains("→"), "{}", gone.stdout);

    // An outdated skill and a registration whose command is gone are warnings.
    let skill = home.path().join(".claude/skills/mosaic");
    assert_eq!(doctor(home.path(), &["skill", "install"]).code, 0);
    let text = std::fs::read_to_string(skill.join("SKILL.md")).unwrap();
    std::fs::write(skill.join("SKILL.md"), format!("{text}\nedited\n")).unwrap();
    // Where `mcp_setup::claude_desktop_config_path` looks, under this home.
    let config = home
        .path()
        .join(if cfg!(target_os = "macos") {
            "Library/Application Support"
        } else {
            ".config"
        })
        .join("Claude/claude_desktop_config.json");
    std::fs::create_dir_all(config.parent().unwrap()).unwrap();
    std::fs::write(
        &config,
        r#"{"mcpServers":{"mosaic":{"command":"/gone/mosaic","args":["mcp"]}}}"#,
    )
    .unwrap();
    let worn = doctor(home.path(), &["--vault", vault, "doctor"]);
    assert_eq!(worn.code, 0, "warnings don't fail: {}", worn.stdout);
    assert!(
        worn.stdout
            .lines()
            .any(|l| l.starts_with("warn") && l.contains("skill")),
        "{}",
        worn.stdout
    );
    assert!(
        worn.stdout
            .lines()
            .any(|l| l.starts_with("warn") && l.contains("claude-desktop")),
        "{}",
        worn.stdout
    );
}

#[test]
fn a_command_line_older_than_the_app_says_so_once_and_not_in_json() {
    let dir = fixture();
    let v = dir.path();
    let settings = v.join(".newer-app");
    std::fs::create_dir_all(&settings).unwrap();
    std::fs::write(
        settings.join("settings.json"),
        r#"{"app_version":"99.0.0"}"#,
    )
    .unwrap();
    let cache = v.join(".test-cache");

    let plain = mosaic_in(v, &settings, &cache, &["list"], None);
    assert_eq!(plain.code, 0, "{}", plain.stderr);
    assert_eq!(
        plain
            .stderr
            .matches("older than the Mosaic app (99.0.0)")
            .count(),
        1,
        "{}",
        plain.stderr
    );
    let scripted = mosaic_in(v, &settings, &cache, &["--json", "list"], None);
    assert_eq!(scripted.stderr, "", "scripts read stderr with --json");
    let checked = mosaic_in(v, &settings, &cache, &["doctor"], None);
    assert!(
        checked
            .stdout
            .lines()
            .any(|l| l.starts_with("warn") && l.contains("99.0.0")),
        "{}",
        checked.stdout
    );

    // The same version, an older app, or an app that never recorded one: nothing to say.
    for recorded in [
        format!(r#"{{"app_version":"{}"}}"#, env!("CARGO_PKG_VERSION")),
        r#"{"app_version":"0.0.1"}"#.to_string(),
        "{}".to_string(),
    ] {
        std::fs::write(settings.join("settings.json"), &recorded).unwrap();
        assert_eq!(
            mosaic_in(v, &settings, &cache, &["list"], None).stderr,
            "",
            "{recorded}"
        );
    }
}

#[test]
fn the_notes_open_in_the_app_are_listed_and_one_is_shown_from_the_terminal() {
    use mosaic_core::{Vault, Workspace, index::Index, open_notes, vault_state::VaultState};
    let dir = fixture();
    let vault = std::fs::canonicalize(dir.path()).unwrap();

    // Mosaic isn't open on the vault: said plainly, and nothing can be shown in it.
    let closed = mosaic(&vault, &["open"], None);
    assert_eq!(closed.code, 0, "{}", closed.stderr);
    assert_eq!(closed.stdout.trim(), "Mosaic isn't open on this vault.");
    let refused = mosaic(&vault, &["open", "Home.md"], None);
    assert_eq!(refused.code, 1, "{}", refused.stderr);
    assert!(refused.stderr.contains("isn't open"), "{}", refused.stderr);
    assert_eq!(mosaic(&vault, &["open", "Nowhere.md"], None).code, 2);

    // The app, as far as other processes can tell: the same index with a heartbeat, and its
    // report of the tabs.
    let dbs: Vec<_> = std::fs::read_dir(vault.join(".test-cache"))
        .unwrap()
        .map(|entry| entry.unwrap().path().join("index.db"))
        .filter(|db| db.exists())
        .collect();
    assert_eq!(dbs.len(), 1, "{dbs:?}");
    let app = Workspace::new(
        Vault::open(&vault).unwrap(),
        Index::open_at(&dbs[0]).unwrap(),
    );
    app.sync(|_, _| {}).unwrap();
    let store = VaultState::open_in(&vault, &vault.join(".test-settings")).unwrap();
    open_notes::report_with_windows(
        &store,
        Some("Home.md".into()),
        vec!["Ideas.md".into(), "Home.md".into()],
        vec!["Ideas.md".into()],
    )
    .unwrap();

    app.heartbeat();
    let listed = mosaic(&vault, &["open"], None);
    assert_eq!(listed.code, 0, "{}", listed.stderr);
    // The note in front is marked, and so is the one in a window of its own.
    assert_eq!(listed.stdout, "  Ideas.md  (own window)\n* Home.md\n");
    app.heartbeat();
    assert_eq!(
        json(&vault, &["open"]),
        serde_json::json!({
            "app_running": true,
            "active": "Home.md",
            "open": ["Ideas.md", "Home.md"],
            "in_own_window": ["Ideas.md"]
        })
    );

    app.heartbeat();
    let shown = mosaic(&vault, &["open", "Ideas.md"], None);
    assert_eq!(shown.code, 0, "{}", shown.stderr);
    assert_eq!(shown.stdout, "Showing Ideas.md in Mosaic.\n");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64;
    assert_eq!(
        open_notes::take_open_requests(&store, now).unwrap(),
        vec!["Ideas.md".to_string()]
    );

    // No tab is open.
    open_notes::report(&store, None, vec![]).unwrap();
    app.heartbeat();
    assert_eq!(
        mosaic(&vault, &["open"], None).stdout.trim(),
        "No note is open in Mosaic."
    );
}

#[test]
fn a_move_to_the_trash_says_how_to_undo_it() {
    let dir = tempfile::tempdir().unwrap();
    let v = dir.path();
    std::fs::write(v.join("Gone.md"), "keep me\n").unwrap();
    let out = mosaic(v, &["delete", "Gone.md"], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    let id = out
        .stdout
        .split("mosaic undo --operation ")
        .nth(1)
        .and_then(|rest| rest.split('`').next())
        .unwrap_or_else(|| panic!("{}", out.stdout))
        .to_string();
    assert!(!v.join("Gone.md").exists());
    let out = mosaic(v, &["undo", "--operation", &id], None);
    assert_eq!(out.code, 0, "{}", out.stderr);
    assert_eq!(
        std::fs::read_to_string(v.join("Gone.md")).unwrap(),
        "keep me\n"
    );
}

#[test]
fn activity_golden_planner_history_prints_byte_for_byte_as_it_did() {
    let dir = fixture();
    let v = dir.path();
    let task = activity::script(&mut |tool, args| json(v, &["call", tool, &args.to_string()]));
    let feed_args = r#"{"limit":100,"include_snapshots":true}"#;
    let history_args = format!(r#"{{"id":"{task}"}}"#);
    let mut printed = String::new();
    let mut entries = Vec::new();
    for (tool, args) in [
        ("list_planner_activity", feed_args),
        ("planner_task_history", history_args.as_str()),
    ] {
        let human = mosaic(v, &["call", tool, args], None);
        let as_json = mosaic(v, &["--json", "call", tool, args], None);
        assert_eq!(human.code, 0, "{}", human.stderr);
        assert_eq!(
            human.stdout, as_json.stdout,
            "{tool}: the same JSON either way"
        );
        let value: Value = serde_json::from_str(&human.stdout).unwrap();
        entries.extend(
            value
                .get("entries")
                .unwrap_or(&value)
                .as_array()
                .unwrap()
                .iter()
                .cloned(),
        );
        printed.push_str(&format!("$ mosaic call {tool}\n{}", human.stdout));
    }
    activity::assert_golden(
        "planner-activity-cli.txt",
        &activity::normalized(&printed, &entries),
    );
}
