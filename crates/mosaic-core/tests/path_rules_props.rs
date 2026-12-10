//! Property tests for the paths and folder rules that keep agents out of hidden folders: random
//! spellings (case, NFC/NFD, `.`, doubled slashes, `..`) must never reach a file a rule protects.

use mosaic_core::history::Source;
use mosaic_core::index::Index;
use mosaic_core::settings::{Access, AgentRule, access_for};
use mosaic_core::vault::normalize;
use mosaic_core::{Vault, Workspace};
use proptest::prelude::*;
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;

const CAFE_NFC: &str = "Caf\u{e9}";
const CAFE_NFD: &str = "Cafe\u{301}";

fn segment() -> impl Strategy<Value = String> {
    prop_oneof![
        Just("Private".to_string()),
        Just("Notes".to_string()),
        Just(CAFE_NFC.to_string()),
        Just(CAFE_NFD.to_string()),
        Just("a b".to_string()),
        Just(".".to_string()),
        Just("..".to_string()),
        Just("".to_string()),
        Just(".git".to_string()),
        "[A-Za-z]{1,6}",
    ]
}

/// The same name, spelled differently: random upper/lower case, NFC or NFD.
fn respell(name: &str, flips: &[bool], nfd: bool) -> String {
    let cased: String = name
        .chars()
        .zip(flips.iter().cycle())
        .map(|(c, flip)| {
            if *flip {
                c.to_uppercase().collect::<String>()
            } else {
                c.to_lowercase().collect()
            }
        })
        .collect();
    if nfd {
        cased.nfd().collect()
    } else {
        cased.nfc().collect()
    }
}

fn access() -> impl Strategy<Value = Access> {
    prop_oneof![
        Just(Access::Hidden),
        Just(Access::ReadOnly),
        Just(Access::Review)
    ]
}

fn rules() -> impl Strategy<Value = Vec<AgentRule>> {
    prop::collection::vec(
        (prop::collection::vec(segment(), 1..3), access()).prop_map(|(parts, access)| AgentRule {
            path: parts.join("/"),
            access,
            written_as: None,
        }),
        0..4,
    )
}

/// The strictest covering rule, computed independently of `access_for`.
fn expected(rules: &[AgentRule], path: &str) -> Option<Access> {
    let key = |s: &str| {
        s.nfc()
            .collect::<String>()
            .to_lowercase()
            .nfc()
            .collect::<String>()
    };
    let p = key(path);
    let covering: Vec<Access> = rules
        .iter()
        .filter(|r| {
            let r = key(&r.path);
            r.is_empty() || p == r || p.starts_with(&format!("{r}/"))
        })
        .map(|r| r.access)
        .collect();
    [Access::Hidden, Access::ReadOnly, Access::Review]
        .into_iter()
        .find(|a| covering.contains(a))
}

proptest! {
    #[test]
    fn normalized_paths_are_plain_relative_and_stable(parts in prop::collection::vec(segment(), 0..6), lead in prop::bool::ANY) {
        let raw = format!("{}{}", if lead { "/" } else { "" }, parts.join("/"));
        let absolute = raw.trim().starts_with('/');
        match normalize(&raw) {
            Ok(norm) => {
                prop_assert!(!absolute);
                prop_assert!(norm.split('/').all(|s| norm.is_empty() || (!s.is_empty() && !s.starts_with('.'))));
                prop_assert_eq!(normalize(&norm).unwrap(), norm);
            }
            Err(_) => prop_assert!(absolute || parts.iter().any(|p| p.starts_with('.') && p != ".")),
        }
    }

    #[test]
    fn the_strictest_covering_rule_applies_however_the_path_is_spelled(
        rules in rules(),
        parts in prop::collection::vec(segment(), 1..4),
        flips in prop::collection::vec(prop::bool::ANY, 1..8),
        nfd in prop::bool::ANY,
    ) {
        let path = parts.join("/");
        let other = respell(&path, &flips, nfd);
        prop_assert_eq!(access_for(&rules, &path), expected(&rules, &path));
        prop_assert_eq!(access_for(&rules, &other), access_for(&rules, &path));
    }
}

/// A vault with a hidden and a read-only folder, shared by every case (only read by agents).
fn vault() -> &'static (tempfile::TempDir, Workspace) {
    static VAULT: OnceLock<(tempfile::TempDir, Workspace)> = OnceLock::new();
    VAULT.get_or_init(|| {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in [
            ("Private/Salary.md", "secret"),
            (&format!("{CAFE_NFC}/Menu.md") as &str, "menu"),
            ("Notes/Plan.md", "plan"),
        ] {
            let file = dir.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        let ws = Workspace::new(
            Vault::open(dir.path()).unwrap(),
            Index::in_memory().unwrap(),
        )
        .with_source(Source::Agent)
        .with_agent_rules(vec![
            AgentRule {
                path: "private".into(),
                access: Access::Hidden,
                written_as: None,
            },
            AgentRule {
                path: CAFE_NFD.to_lowercase(),
                access: Access::ReadOnly,
                written_as: None,
            },
        ]);
        (dir, ws)
    })
}

proptest! {
    #[test]
    fn no_spelling_of_a_protected_path_reads_hidden_files_or_writes_read_only_ones(
        target in 0usize..3,
        flips in prop::collection::vec(prop::bool::ANY, 1..8),
        nfd in prop::bool::ANY,
        dots in prop::collection::vec(prop::bool::ANY, 2),
    ) {
        let (dir, ws) = vault();
        let (folder, file) = [("Private", "Salary.md"), (CAFE_NFC, "Menu.md"), ("Notes", "Plan.md")][target];
        let mut path = respell(folder, &flips, nfd);
        if dots[0] { path = format!("./{path}"); }
        path.push_str(if dots[1] { "//" } else { "/" });
        path.push_str(&respell(file, &flips, nfd));

        let read = ws.files.read(&path);
        if target == 0 {
            prop_assert!(read.is_err(), "{path} read a hidden file");
        }
        if target == 1 {
            prop_assert!(ws.files.write(&path, "changed", None).is_err(), "{path} wrote a read-only file");
            prop_assert!(ws.files.append(&path, "changed").is_err());
        }
        prop_assert_eq!(std::fs::read_to_string(dir.path().join("Private/Salary.md")).unwrap(), "secret");
        prop_assert_eq!(std::fs::read_to_string(dir.path().join(format!("{CAFE_NFC}/Menu.md"))).unwrap(), "menu");
    }
}

/// Protected content an agent must never change or see, by path on disk.
const PROTECTED: [(&str, &str); 2] = [
    ("Private/Salary.md", "secret zebra"),
    ("Locked/Menu.md", "menu"),
];

/// A fresh vault for one case of the matrix: `Private` hidden, `Locked` read-only, `Notes` open,
/// and (where links exist) `Alias`, a link inside the vault to `Private`.
fn matrix_vault() -> (tempfile::TempDir, Workspace) {
    let dir = tempfile::tempdir().unwrap();
    for (path, text) in PROTECTED
        .iter()
        .copied()
        .chain([("Notes/Plan.md", "plan [[Salary]] [[Menu]] #open")])
    {
        let file = dir.path().join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(dir.path().join("Private"), dir.path().join("Alias")).unwrap();
    let ws = Workspace::new(
        Vault::open(dir.path()).unwrap(),
        Index::in_memory().unwrap(),
    )
    .with_source(Source::Agent)
    .with_agent_rules(vec![
        AgentRule {
            path: "private".into(),
            access: Access::Hidden,
            written_as: None,
        },
        AgentRule {
            path: "Locked".into(),
            access: Access::ReadOnly,
            written_as: None,
        },
    ]);
    ws.sync(|_, _| {}).unwrap();
    (dir, ws)
}

/// Every file on disk under `dir` (relative paths), without following links.
fn files_under(root: &std::path::Path, dir: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.join(dir)];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in entries.flatten() {
            let p = e.path();
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                stack.push(p);
            } else {
                out.push(p.strip_prefix(root).unwrap().display().to_string());
            }
        }
    }
    out.sort();
    out
}

/// The index lists exactly the files the vault lists.
fn index_matches_disk(ws: &Workspace) -> Result<(), String> {
    let mut indexed: Vec<String> = ws
        .index()
        .notes_meta()
        .map_err(|e| e.to_string())?
        .into_iter()
        .map(|n| n.path)
        .collect();
    let mut listed: Vec<String> = ws
        .vault
        .list("", true)
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|e| !e.is_dir)
        .map(|e| e.path)
        .collect();
    indexed.sort();
    listed.sort();
    if indexed == listed {
        Ok(())
    } else {
        Err(format!("index {indexed:?} != disk {listed:?}"))
    }
}

/// One agent operation with a protected path `p` as its source or destination. Its result, as
/// text, is what the agent would see.
fn operate(ws: &Workspace, op: usize, p: &str) -> String {
    let files = &ws.files;
    let notes = || "Notes/Plan.md".to_string();
    match op {
        0 => format!("{:?}", files.read(p)),
        1 => format!("{:?}", files.write(p, "changed", None)),
        2 => format!("{:?}", files.append(p, "changed")),
        3 => format!("{:?}", files.create(&format!("{p}/../New.md"), "new")),
        4 => format!("{:?}", files.delete(p)),
        5 => format!("{:?}", files.rename(p, "Notes/Moved.md", true)),
        6 => format!(
            "{:?}",
            files.rename(&notes(), &format!("{p}/../Moved.md"), true)
        ),
        7 => format!("{:?}", files.copy(p, "Notes/Copy.md")),
        8 => format!("{:?}", files.copy(&notes(), &format!("{p}/../Copy.md"))),
        9 => format!("{:?}", files.mkdir(&format!("{p}/../Sub"))),
        10 => {
            let folder = p.rsplit_once('/').map_or("", |(f, _)| f).to_string();
            format!("{:?}", files.move_into(&[notes()], &folder))
        }
        11 => format!(
            "{:?}",
            files.import(&format!("{p}/../Imported.md"), b"imported")
        ),
        12 => format!("{:?}", files.history(p, 10)),
        13 => {
            let folder = p.rsplit_once('/').map_or("", |(f, _)| f).to_string();
            format!("{:?}", files.list(&folder, true))
        }
        14 => format!("{:?}", ws.search("zebra", 20)),
        15 => format!("{:?}", ws.query("zebra")),
        16 => format!("{:?}", ws.links.outline(&notes())),
        17 => format!("{:?}", ws.links.backlinks(p)),
        18 => format!("{:?}", ws.links.graph()),
        19 => format!("{:?}", ws.tags()),
        20 => format!("{:?}", files.list("", true)),
        _ => unreachable!(),
    }
}

proptest! {
    // A fixed seed: the same spellings every run, so a failure is never intermittent. Every
    // operation is tried on every protected target with each spelling.
    #![proptest_config(ProptestConfig {
        cases: 12,
        rng_seed: proptest::test_runner::RngSeed::Fixed(20261210),
        ..ProptestConfig::default()
    })]
    #[test]
    fn no_operation_or_spelling_changes_or_reveals_protected_content(
        flips in prop::collection::vec(prop::bool::ANY, 1..8),
        dots in prop::collection::vec(prop::bool::ANY, 2),
        space in 0usize..3,
    ) {
        for target in 0..3 {
            for op in 0..21 {
                check_operation(op, target, &flips, &dots, space)?;
            }
        }
    }
}

fn check_operation(
    op: usize,
    target: usize,
    flips: &[bool],
    dots: &[bool],
    space: usize,
) -> Result<(), TestCaseError> {
    let (dir, ws) = matrix_vault();
    let (folder, file) = [
        ("Private", "Salary.md"),
        ("Locked", "Menu.md"),
        ("Alias", "Salary.md"),
    ][target];
    let mut path = respell(folder, flips, false);
    // Spaces around a name are part of it on disk: another file, never the protected one.
    match space {
        1 => path = format!(" {path}"),
        2 => path.push(' '),
        _ => {}
    }
    if dots[0] {
        path = format!("./{path}");
    }
    path.push_str(if dots[1] { "//" } else { "/" });
    path.push_str(&respell(file, flips, false));
    let protected_files = || -> Vec<Vec<String>> {
        ["Private", "Locked"]
            .iter()
            .map(|d| files_under(dir.path(), d))
            .collect()
    };
    let before = protected_files();

    let seen = operate(&ws, op, &path);

    for (protected, text) in PROTECTED {
        prop_assert_eq!(
            &std::fs::read_to_string(dir.path().join(protected)).unwrap(),
            text,
            "op {} on {:?}",
            op,
            path
        );
    }
    prop_assert_eq!(
        before,
        protected_files(),
        "op {} on {:?} added files to a protected folder",
        op,
        path
    );
    prop_assert!(
        !seen.contains("zebra"),
        "op {op} on {path:?} returned hidden content: {seen}"
    );
    // The on-disk spelling of a hidden name, unless the agent typed it so (errors may repeat what
    // it typed).
    for name in ["Private/", "Alias/Salary", "Salary.md"] {
        prop_assert!(
            path.contains(name.trim_end_matches('/')) || !seen.contains(name),
            "op {op} on {path:?} named {name}: {seen}"
        );
    }
    index_matches_disk(&ws).map_err(|e| TestCaseError::fail(format!("op {op} on {path:?}: {e}")))
}
