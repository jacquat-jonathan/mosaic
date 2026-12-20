//! Real CLI restore is a dry run unless explicitly applied and never needs an active vault.
use std::{fs, process::Command};
#[test]
fn backup_cli_roundtrip_and_dry_run_are_isolated() {
    let temp = tempfile::tempdir().unwrap();
    let vault = temp.path().join("vault");
    fs::create_dir(&vault).unwrap();
    fs::write(vault.join("Note.md"), "persisted").unwrap();
    let bundle = temp.path().join("bundle");
    let restored = temp.path().join("restored");
    let support = temp.path().join("settings");
    let cache = temp.path().join("cache");
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_mosaic"))
            .args(args)
            .env_remove("MOSAIC_VAULT")
            .env("MOSAIC_SETTINGS_DIR", &support)
            .env("MOSAIC_CACHE_DIR", &cache)
            .output()
            .unwrap()
    };
    let out = run(&[
        "--vault",
        vault.to_str().unwrap(),
        "--json",
        "backup",
        "create",
        bundle.to_str().unwrap(),
    ]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(!vault.join(".mosaic").exists());
    let out = run(&[
        "--json",
        "backup",
        "restore",
        bundle.to_str().unwrap(),
        restored.to_str().unwrap(),
    ]);
    assert!(out.status.success());
    let preview: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(preview["can_restore"], true);
    assert!(!restored.exists());
    let out = run(&[
        "--json",
        "backup",
        "restore",
        bundle.to_str().unwrap(),
        restored.to_str().unwrap(),
        "--apply",
    ]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(fs::read(restored.join("Note.md")).unwrap(), b"persisted");
    let out = run(&[
        "backup",
        "restore",
        bundle.to_str().unwrap(),
        restored.to_str().unwrap(),
        "--apply",
    ]);
    assert!(!out.status.success());
    assert_eq!(fs::read(vault.join("Note.md")).unwrap(), b"persisted");
    assert!(!cache.exists());
}

mod encrypted {
    // Only the terminal tests, which run on Linux alone, read a child's output.
    #[cfg(target_os = "linux")]
    use std::io::Read;
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output, Stdio};
    use std::{fs, str};

    const PASSPHRASE: &str = "correct horse battery staple";
    const AGE_HEADER: &[u8] = b"age-encryption.org/v1\n";

    /// A vault, a passphrase file only its owner can read, and a `mosaic` isolated from this Mac.
    struct Bench {
        temp: tempfile::TempDir,
        outputs: std::cell::RefCell<Vec<Output>>,
    }

    impl Bench {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            fs::create_dir(temp.path().join("vault")).unwrap();
            fs::write(temp.path().join("vault/Note.md"), "persisted").unwrap();
            let bench = Bench {
                temp,
                outputs: Default::default(),
            };
            bench.passphrase_file("passphrase", &format!("{PASSPHRASE}\n"), 0o600);
            bench
        }
        fn path(&self, name: &str) -> PathBuf {
            self.temp.path().join(name)
        }
        fn at(&self, name: &str) -> String {
            self.path(name).to_str().unwrap().to_string()
        }
        fn passphrase_file(&self, name: &str, content: &str, mode: u32) {
            let path = self.path(name);
            fs::write(&path, content).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(mode)).unwrap();
        }
        /// Keeps a command away from this Mac's vault, settings, cache and temporary folder.
        fn isolate(&self, command: &mut Command) {
            command
                .env_remove("MOSAIC_VAULT")
                .env("MOSAIC_SETTINGS_DIR", self.path("settings"))
                .env("MOSAIC_CACHE_DIR", self.path("cache"))
                .env("TMPDIR", self.path("tmp"));
            fs::create_dir_all(self.path("tmp")).unwrap();
        }
        fn command(&self) -> Command {
            let mut command = Command::new(env!("CARGO_BIN_EXE_mosaic"));
            self.isolate(&mut command);
            command
        }
        /// Runs `mosaic` with no terminal: standard input is `stdin`, or empty.
        fn run(&self, args: &[&str], stdin: Option<&str>) -> Output {
            let mut child = self
                .command()
                .args(args)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let mut input = child.stdin.take().unwrap();
            if let Some(text) = stdin {
                input.write_all(text.as_bytes()).unwrap();
            }
            drop(input);
            let output = child.wait_with_output().unwrap();
            self.outputs.borrow_mut().push(output.clone());
            output
        }
        fn create(&self, bundle: &str, more: &[&str], stdin: Option<&str>) -> Output {
            let (vault, bundle) = (self.at("vault"), self.at(bundle));
            let mut args = vec!["--vault", &vault, "--json", "backup", "create", &bundle];
            args.extend(more);
            self.run(&args, stdin)
        }
        fn restore(&self, bundle: &str, dest: &str, more: &[&str], stdin: Option<&str>) -> Output {
            let (bundle, dest) = (self.at(bundle), self.at(dest));
            let mut args = vec!["--json", "backup", "restore", &bundle, &dest];
            args.extend(more);
            self.run(&args, stdin)
        }
        /// The passphrase is in nothing `mosaic` printed and in no file it left, anywhere.
        fn assert_passphrase_was_never_written(&self) {
            for output in self.outputs.borrow().iter() {
                for stream in [&output.stdout, &output.stderr] {
                    assert!(
                        !String::from_utf8_lossy(stream).contains(PASSPHRASE),
                        "{}",
                        String::from_utf8_lossy(stream)
                    );
                }
            }
            fn walk(dir: &Path, found: &mut Vec<PathBuf>) {
                for entry in fs::read_dir(dir).unwrap() {
                    let path = entry.unwrap().path();
                    if path.is_dir() {
                        walk(&path, found);
                    } else if fs::read(&path)
                        .unwrap()
                        .windows(PASSPHRASE.len())
                        .any(|w| w == PASSPHRASE.as_bytes())
                    {
                        found.push(path);
                    }
                }
            }
            let mut found = Vec::new();
            walk(self.temp.path(), &mut found);
            found.retain(|path| !path.starts_with(self.path("passphrase")));
            assert!(found.is_empty(), "the passphrase was written to {found:?}");
        }
    }

    fn err(output: &Output) -> String {
        String::from_utf8_lossy(&output.stderr).into_owned()
    }

    #[test]
    fn a_script_encrypts_and_restores_from_a_passphrase_file_or_standard_input() {
        let bench = Bench::new();
        let file = bench.at("passphrase");
        let bundle = "vault.mosaic-backup.age";

        let out = bench.create(bundle, &["--encrypt", "--passphrase-file", &file], None);
        assert!(out.status.success(), "{}", err(&out));
        let manifest: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(manifest["encrypted"], true);
        let sealed = fs::read(bench.path(bundle)).unwrap();
        assert!(sealed.starts_with(AGE_HEADER));
        assert!(!sealed.windows(9).any(|w| w == b"persisted"));
        assert!(!sealed.windows(7).any(|w| w == b"Note.md"));

        // A dry run from standard input, with or without the line break `echo` adds.
        for typed in [PASSPHRASE.to_string(), format!("{PASSPHRASE}\n")] {
            let out = bench.restore(bundle, "restored", &["--passphrase-stdin"], Some(&typed));
            assert!(out.status.success(), "{}", err(&out));
            let preview: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(preview["encrypted"], true);
            assert_eq!(preview["can_restore"], true);
            assert!(!bench.path("restored").exists());
        }

        // The wrong passphrase says so, with an error exit, and creates nothing.
        let wrong = Some("not the passphrase at all\n");
        let out = bench.restore(
            bundle,
            "restored",
            &["--apply", "--passphrase-stdin"],
            wrong,
        );
        assert!(!out.status.success());
        assert!(err(&out).contains("Wrong passphrase"), "{}", err(&out));
        assert!(!err(&out).contains("not the passphrase at all"));
        assert!(!bench.path("restored").exists());

        // A bundle cut short fails its integrity check, with the right passphrase.
        fs::write(bench.path("cut.age"), &sealed[..sealed.len() - 20]).unwrap();
        let apply = ["--apply", "--passphrase-file", &file];
        let out = bench.restore("cut.age", "restored", &apply, None);
        assert!(!out.status.success());
        assert!(err(&out).contains("damaged or incomplete"), "{}", err(&out));
        assert!(!bench.path("restored").exists());

        let out = bench.restore(bundle, "restored", &apply, None);
        assert!(out.status.success(), "{}", err(&out));
        assert_eq!(
            fs::read(bench.path("restored/Note.md")).unwrap(),
            b"persisted"
        );
        // Nothing is left beside the bundle or in the temporary folder.
        let stray = |dir: &str| {
            fs::read_dir(bench.path(dir))
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|name| name.starts_with(".mosaic-"))
                .collect::<Vec<_>>()
        };
        assert!(stray("").is_empty() && stray("tmp").is_empty());
        bench.assert_passphrase_was_never_written();
    }

    #[test]
    fn without_a_terminal_a_passphrase_has_to_be_supplied_and_never_as_an_argument() {
        let bench = Bench::new();
        let file = bench.at("passphrase");
        let bundle = "vault.mosaic-backup.age";

        // No terminal and no source: refused, and standard input is not taken for a passphrase.
        let typed = Some(PASSPHRASE);
        let out = bench.create(bundle, &["--encrypt"], typed);
        assert!(!out.status.success());
        assert!(err(&out).contains("--passphrase-file"), "{}", err(&out));
        assert!(!bench.path(bundle).exists());

        // There is no option or environment variable that carries the passphrase itself.
        for option in ["--passphrase", "--password"] {
            let out = bench.create(bundle, &["--encrypt", option, PASSPHRASE], None);
            assert!(!out.status.success());
            assert!(err(&out).contains("unexpected argument"), "{}", err(&out));
        }
        let (vault, at) = (bench.at("vault"), bench.at(bundle));
        let out = bench
            .command()
            .args(["--vault", &vault, "backup", "create", &at, "--encrypt"])
            .env("MOSAIC_BACKUP_PASSPHRASE", PASSPHRASE)
            .env("MOSAIC_PASSPHRASE", PASSPHRASE)
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert!(!out.status.success());
        assert!(!bench.path(bundle).exists());

        // No tool stands in for the command (`mosaic call` runs the MCP server's tools), and a
        // restricted workflow can't run it at all.
        let arguments = format!(r#"{{"destination":"{at}","passphrase":"{PASSPHRASE}"}}"#);
        for tool in ["backup_create", "create_backup"] {
            let out = bench.run(&["--vault", &vault, "call", tool, &arguments], None);
            assert!(!out.status.success());
            assert!(err(&out).contains("mosaic tools"), "{}", err(&out));
        }
        let restricted = [
            "--vault",
            &vault,
            "--may-change",
            "Notes",
            "backup",
            "create",
            &at,
            "--encrypt",
            "--passphrase-stdin",
        ];
        let out = bench.run(&restricted, typed);
        assert!(!out.status.success());
        assert!(err(&out).contains("restricted workflow"), "{}", err(&out));
        assert!(!bench.path(bundle).exists());

        // The passphrase options belong to an encrypted bundle, one source at a time.
        let out = bench.create("plain", &["--passphrase-file", &file], None);
        assert!(!out.status.success() && !bench.path("plain").exists());
        let both = [
            "--encrypt",
            "--passphrase-file",
            &file,
            "--passphrase-stdin",
        ];
        let out = bench.create(bundle, &both, typed);
        assert!(!out.status.success() && !bench.path(bundle).exists());

        // Too short, an empty file, and a name that is not an age file's.
        bench.passphrase_file("short", "elevenchars\n", 0o600);
        let short = bench.at("short");
        let out = bench.create(bundle, &["--encrypt", "--passphrase-file", &short], None);
        assert!(
            err(&out).contains("at least 12 characters"),
            "{}",
            err(&out)
        );
        assert!(!err(&out).contains("elevenchars"));
        bench.passphrase_file("empty", "\n", 0o600);
        let empty = bench.at("empty");
        let out = bench.create(bundle, &["--encrypt", "--passphrase-file", &empty], None);
        assert!(err(&out).contains("empty"), "{}", err(&out));
        let out = bench.create("bundle", &["--encrypt", "--passphrase-stdin"], typed);
        assert!(err(&out).contains(".mosaic-backup.age"), "{}", err(&out));
        assert!(!bench.path(bundle).exists() && !bench.path("bundle").exists());

        // An encrypted bundle is recognised by its content, whatever it is called; restoring it
        // without a terminal needs a source too. A plain bundle never asks.
        let out = bench.create("renamed.age", &["--encrypt", "--passphrase-stdin"], typed);
        assert!(out.status.success(), "{}", err(&out));
        fs::rename(bench.path("renamed.age"), bench.path("renamed")).unwrap();
        let out = bench.restore("renamed", "restored", &[], None);
        assert!(!out.status.success());
        assert!(err(&out).contains("--passphrase-file"), "{}", err(&out));
        let out = bench.restore("renamed", "restored", &["--passphrase-stdin"], typed);
        assert!(out.status.success(), "{}", err(&out));
        let out = bench.create("plain", &[], None);
        assert!(out.status.success(), "{}", err(&out));
        let out = bench.restore("plain", "restored", &[], None);
        assert!(out.status.success(), "{}", err(&out));
        let preview: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(preview["encrypted"], false);
        bench.assert_passphrase_was_never_written();
    }

    #[test]
    fn a_passphrase_file_that_others_can_read_is_refused() {
        let bench = Bench::new();
        let bundle = "vault.mosaic-backup.age";
        for mode in [0o644, 0o640, 0o604, 0o660] {
            bench.passphrase_file("open", &format!("{PASSPHRASE}\n"), mode);
            let open = bench.at("open");
            let out = bench.create(bundle, &["--encrypt", "--passphrase-file", &open], None);
            assert!(!out.status.success(), "{mode:o}");
            assert!(err(&out).contains("chmod 600"), "{}", err(&out));
            assert!(!bench.path(bundle).exists());
        }
        fs::remove_file(bench.path("open")).unwrap();
        let out = bench.create(
            bundle,
            &["--encrypt", "--passphrase-file", &bench.at("missing")],
            None,
        );
        assert!(!out.status.success() && !bench.path(bundle).exists());
        // Readable by its owner alone, even read-only, it is taken.
        bench.passphrase_file("mine", PASSPHRASE, 0o400);
        let mine = bench.at("mine");
        let out = bench.create(bundle, &["--encrypt", "--passphrase-file", &mine], None);
        assert!(out.status.success(), "{}", err(&out));
        fs::remove_file(bench.path("mine")).unwrap();
        bench.assert_passphrase_was_never_written();
    }

    #[test]
    fn a_passphrase_file_may_be_a_link_and_is_judged_by_the_file_it_leads_to() {
        let bench = Bench::new();
        let bundle = "vault.mosaic-backup.age";
        let link = |name: &str, to: &str| {
            let _ = fs::remove_file(bench.path(name));
            std::os::unix::fs::symlink(bench.path(to), bench.path(name)).unwrap();
            bench.at(name)
        };
        let create =
            |file: &str| bench.create(bundle, &["--encrypt", "--passphrase-file", file], None);

        // A link to a file others can read is as readable as that file, whatever the link's own
        // permissions say (a link's are always open).
        bench.passphrase_file("open", &format!("{PASSPHRASE}\n"), 0o644);
        let out = create(&link("link", "open"));
        assert!(!out.status.success());
        assert!(err(&out).contains("chmod 600"), "{}", err(&out));
        assert!(!bench.path(bundle).exists());
        fs::remove_file(bench.path("open")).unwrap();
        // A link to nothing, and one to a folder, name the file and create nothing.
        let out = create(&link("link", "missing"));
        assert!(!out.status.success());
        assert!(err(&out).contains("passphrase file"), "{}", err(&out));
        let out = create(&link("link", "vault"));
        assert!(!out.status.success());
        assert!(err(&out).contains("not a regular file"), "{}", err(&out));
        assert!(!bench.path(bundle).exists());
        // A link to a file that is its owner's alone works like the file: dotfiles are often
        // kept as links. Through a chain of links too.
        let direct = link("link", "passphrase");
        let chained = link("chain", "link");
        let out = create(&chained);
        assert!(out.status.success(), "{}", err(&out));
        let out = bench.restore(
            bundle,
            "restored",
            &["--apply", "--passphrase-file", &direct],
            None,
        );
        assert!(out.status.success(), "{}", err(&out));
        assert_eq!(
            fs::read(bench.path("restored/Note.md")).unwrap(),
            b"persisted"
        );
        // The links lead to the passphrase file itself, the one place it is allowed to be.
        fs::remove_file(bench.path("link")).unwrap();
        fs::remove_file(bench.path("chain")).unwrap();
        bench.assert_passphrase_was_never_written();
    }

    /// The staging folders in this bench's temporary folder.
    fn staged(bench: &Bench) -> Vec<PathBuf> {
        fs::read_dir(bench.path("tmp"))
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().path())
                    .filter(|path| {
                        let name = path.file_name().unwrap().to_str().unwrap();
                        name.starts_with(".mosaic-backup-")
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Ctrl-C (or `kill`) while the unencrypted copy of the vault is staged: the copy must not
    /// outlive the command. The backup is stopped once its staging holds the note, which is
    /// before the passphrase's key is derived (about a second of work) and long before the end.
    #[test]
    fn a_backup_that_is_stopped_takes_its_unencrypted_copy_with_it() {
        for (signal, status) in [("INT", 130), ("TERM", 143), ("HUP", 129)] {
            let bench = Bench::new();
            let bundle = "vault.mosaic-backup.age";
            let mut child = bench
                .command()
                .args(["--vault", &bench.at("vault"), "backup", "create"])
                .args([&bench.at(bundle), "--encrypt", "--passphrase-file"])
                .arg(bench.at("passphrase"))
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let started = std::time::Instant::now();
            let stage = loop {
                let note = staged(&bench)
                    .into_iter()
                    // Whole: the file is there from its first byte on.
                    .find(|stage| {
                        fs::read(stage.join("bundle/content/Note.md"))
                            .is_ok_and(|b| b == b"persisted")
                    });
                if let Some(stage) = note {
                    break stage;
                }
                assert!(
                    child.try_wait().unwrap().is_none(),
                    "{signal}: it finished before its staging was seen"
                );
                assert!(started.elapsed().as_secs() < 60, "{signal}: no staging");
                std::thread::sleep(std::time::Duration::from_millis(1));
            };
            // The copy is there, unencrypted, and nobody else on this machine can open it.
            assert_eq!(
                fs::read(stage.join("bundle/content/Note.md")).unwrap(),
                b"persisted"
            );
            let mode = fs::metadata(&stage).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "{signal}");

            let sent = Command::new("kill")
                .args([format!("-{signal}"), child.id().to_string()])
                .status()
                .unwrap();
            assert!(sent.success());
            let out = child.wait_with_output().unwrap();
            assert_eq!(out.status.code(), Some(status), "{signal}: {}", err(&out));
            assert!(
                err(&out).contains("working copy was removed"),
                "{}",
                err(&out)
            );
            assert_eq!(staged(&bench), Vec::<PathBuf>::new(), "{signal}");
            // Nothing half-made where the backup was going either: no bundle, no partial file.
            let mut left: Vec<_> = fs::read_dir(bench.temp.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .filter(|name| !["cache", "settings"].contains(&name.as_str()))
                .collect();
            left.sort();
            assert_eq!(left, ["passphrase", "tmp", "vault"], "{signal}");
            bench.outputs.borrow_mut().push(out);
            bench.assert_passphrase_was_never_written();
        }
    }

    /// The same for a restore of an encrypted bundle, which unpacks the vault unencrypted beside
    /// the place it is restored to and builds the new vault in a second hidden folder there.
    /// The vault holds a large file after the note, so the restore is still unpacking, checking
    /// and copying it for seconds after the note is on disk: that is when it is stopped.
    #[test]
    fn a_restore_that_is_stopped_leaves_no_unencrypted_copy_and_no_vault() {
        let bench = Bench::new();
        let large = vec![0x5a_u8; 48 * 1024 * 1024];
        fs::write(bench.path("vault/zz-large.bin"), &large).unwrap();
        drop(large);
        let file = bench.at("passphrase");
        let bundle = "vault.mosaic-backup.age";
        let made = bench.create(bundle, &["--encrypt", "--passphrase-file", &file], None);
        assert!(made.status.success(), "{}", err(&made));
        fs::create_dir(bench.path("restores")).unwrap();
        let restoring = |name: &str| -> Vec<PathBuf> {
            fs::read_dir(bench.path("restores"))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .filter(|path| {
                    path.file_name()
                        .unwrap()
                        .to_str()
                        .unwrap()
                        .starts_with(name)
                })
                .collect()
        };

        // Stopped while the bundle is unpacked (INT), then while the new vault is filled from it
        // (TERM): each staging is its owner's alone while it holds the notes.
        for (signal, status) in [("INT", 130), ("TERM", 143)] {
            let mut child = bench
                .command()
                .args(["backup", "restore", &bench.at(bundle)])
                .args([&bench.at("restores/vault"), "--apply", "--passphrase-file"])
                .arg(&file)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let started = std::time::Instant::now();
            // The unpacked bundle holds the note under `mosaic-backup/content`, the new vault at
            // its root.
            let note = if signal == "INT" {
                "mosaic-backup/content/Note.md"
            } else {
                "Note.md"
            };
            let stage = loop {
                let found = restoring(".mosaic-restore-")
                    .into_iter()
                    // Whole: the file is there from its first byte on.
                    .find(|stage| fs::read(stage.join(note)).is_ok_and(|b| b == b"persisted"));
                if let Some(stage) = found {
                    break stage;
                }
                assert!(
                    child.try_wait().unwrap().is_none(),
                    "{signal}: it finished before its staging was seen"
                );
                assert!(started.elapsed().as_secs() < 60, "{signal}: no staging");
                std::thread::sleep(std::time::Duration::from_millis(1));
            };
            // What the passphrase protected is on disk again, and only its owner can open it.
            assert_eq!(fs::read(stage.join(note)).unwrap(), b"persisted");
            let mode = fs::metadata(&stage).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "{signal}");

            let sent = Command::new("kill")
                .args([format!("-{signal}"), child.id().to_string()])
                .status()
                .unwrap();
            assert!(sent.success());
            let out = child.wait_with_output().unwrap();
            assert_eq!(out.status.code(), Some(status), "{signal}: {}", err(&out));
            assert!(
                err(&out).contains("working copy was removed"),
                "{}",
                err(&out)
            );
            // Neither staging folder, no vault, and no state for a vault that isn't there.
            assert_eq!(restoring(""), Vec::<PathBuf>::new(), "{signal}");
            let state: Vec<_> = fs::read_dir(bench.path("settings/vaults"))
                .map(|entries| entries.map(|entry| entry.unwrap().path()).collect())
                .unwrap_or_default();
            assert_eq!(state, Vec::<PathBuf>::new(), "{signal}");
            bench.outputs.borrow_mut().push(out);
        }
        // The bundle is untouched: it still restores.
        let out = bench.restore(
            bundle,
            "restores/vault",
            &["--apply", "--passphrase-file", &file],
            None,
        );
        assert!(out.status.success(), "{}", err(&out));
        assert_eq!(
            fs::read(bench.path("restores/vault/Note.md")).unwrap(),
            b"persisted"
        );
        assert_eq!(restoring(".mosaic-restore-"), Vec::<PathBuf>::new());
        bench.assert_passphrase_was_never_written();
    }

    #[test]
    fn a_backup_clears_the_staging_an_earlier_one_left_behind_long_ago() {
        let bench = Bench::new();
        let tmp = bench.path("tmp");
        let left = |name: &str, hours: u64| {
            let stage = tmp.join(name);
            fs::create_dir_all(stage.join("bundle/content")).unwrap();
            fs::write(stage.join("bundle/content/Old.md"), "left unencrypted").unwrap();
            let then = std::time::SystemTime::now() - std::time::Duration::from_secs(hours * 3600);
            fs::File::open(&stage).unwrap().set_modified(then).unwrap();
            stage
        };
        let crashed = left(".mosaic-backup-crashed", 25);
        let running = left(".mosaic-backup-running", 1);
        let unrelated = left("someone-elses-folder", 25);

        // An unencrypted backup clears it as well as an encrypted one.
        let out = bench.create("plain", &[], None);
        assert!(out.status.success(), "{}", err(&out));
        assert!(!crashed.exists(), "a day-old leftover is removed");
        assert!(running.exists(), "one that may still be in use is not");
        assert!(unrelated.exists());

        let crashed = left(".mosaic-backup-crashed", 25);
        let file = bench.at("passphrase");
        let out = bench.create(
            "vault.mosaic-backup.age",
            &["--encrypt", "--passphrase-file", &file],
            None,
        );
        assert!(out.status.success(), "{}", err(&out));
        assert!(!crashed.exists() && running.exists() && unrelated.exists());
        // And its own staging went when it finished.
        assert_eq!(staged(&bench), [running]);
    }

    /// `script` lends a terminal (the util-linux one). None where it is missing.
    #[cfg(target_os = "linux")]
    fn on_a_terminal(bench: &Bench, command: &str) -> Option<Command> {
        let has_script = Command::new("script")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success());
        if !has_script {
            eprintln!("skipped: needs the util-linux script command");
            return None;
        }
        let mut script = Command::new("script");
        script.args([
            "-qec",
            &format!("'{}' {command}", env!("CARGO_BIN_EXE_mosaic")),
        ]);
        script.arg("/dev/null");
        bench.isolate(&mut script);
        Some(script)
    }

    /// `--passphrase-stdin` is for a pipe or a file. On a terminal it would read what is typed
    /// with the terminal showing every character, so it is refused before anything is read.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_passphrase_is_not_read_from_a_terminal_that_would_show_it() {
        let bench = Bench::new();
        let file = bench.at("passphrase");
        let out = bench.create(
            "vault.mosaic-backup.age",
            &["--encrypt", "--passphrase-file", &file],
            None,
        );
        assert!(out.status.success(), "{}", err(&out));
        let commands = [
            format!(
                "--vault '{}' backup create '{}' --encrypt --passphrase-stdin",
                bench.at("vault"),
                bench.at("typed.mosaic-backup.age")
            ),
            format!(
                "backup restore '{}' '{}' --apply --passphrase-stdin",
                bench.at("vault.mosaic-backup.age"),
                bench.at("restored")
            ),
        ];
        for command in commands {
            let Some(mut script) = on_a_terminal(&bench, &command) else {
                return;
            };
            let mut child = script
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            // Nothing is typed and the input ends, so a command that did read the terminal would
            // find it empty rather than wait. It has ended, with its reason, by the time the
            // terminal's output does.
            drop(child.stdin.take().unwrap());
            let mut shown = String::new();
            child
                .stdout
                .take()
                .unwrap()
                .read_to_string(&mut shown)
                .unwrap();
            assert!(!child.wait().unwrap().success(), "{shown}");
            assert!(shown.contains("this is a terminal"), "{shown}");
            assert!(shown.contains("Leave the option out"), "{shown}");
        }
        assert!(!bench.path("typed.mosaic-backup.age").exists());
        assert!(!bench.path("restored").exists());
        // Piped, the same option works as before.
        let out = bench.restore(
            "vault.mosaic-backup.age",
            "restored",
            &["--apply", "--passphrase-stdin"],
            Some(&format!("{PASSPHRASE}\n")),
        );
        assert!(out.status.success(), "{}", err(&out));
        bench.assert_passphrase_was_never_written();
    }

    /// On a terminal the passphrase is typed twice and never shown. `script` lends the terminal
    /// (the util-linux one; skipped where it is missing).
    #[cfg(target_os = "linux")]
    #[test]
    fn on_a_terminal_the_passphrase_is_typed_twice_and_not_shown() {
        let has_script = Command::new("script")
            .arg("--version")
            .output()
            .is_ok_and(|out| out.status.success());
        if !has_script {
            eprintln!("skipped: needs the util-linux script command");
            return;
        }
        let bench = Bench::new();
        // Types each answer once its prompt has appeared, as a person would, and returns
        // everything the terminal showed.
        let session = |command: String, answers: &[(&str, &str)]| {
            let mut script = Command::new("script");
            script.args([
                "-qec",
                &format!("'{}' {command}", env!("CARGO_BIN_EXE_mosaic")),
            ]);
            script.arg("/dev/null");
            bench.isolate(&mut script);
            let mut child = script
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let mut input = child.stdin.take().unwrap();
            let mut output = child.stdout.take().unwrap();
            let mut shown = String::new();
            let mut byte = [0u8; 1];
            for (prompt, answer) in answers {
                while !shown.ends_with(prompt) {
                    assert_eq!(output.read(&mut byte).unwrap(), 1, "no {prompt:?}: {shown}");
                    shown.push(byte[0] as char);
                }
                // A person starts typing a moment after reading the prompt. The prompt is
                // written before the terminal is told to stop showing what is typed (that is
                // the order `rpassword` works in), so an answer sent the instant the prompt
                // appears can arrive in between and be shown: that tests the typist's speed,
                // not what a terminal shows of a passphrase typed at a prompt.
                std::thread::sleep(std::time::Duration::from_millis(150));
                input.write_all(format!("{answer}\n").as_bytes()).unwrap();
            }
            let mut rest = Vec::new();
            output.read_to_end(&mut rest).unwrap();
            shown.push_str(&String::from_utf8_lossy(&rest));
            drop(input);
            (child.wait().unwrap().success(), shown)
        };
        let vault = bench.at("vault");
        let create = |bundle: &str| {
            format!(
                "--vault '{vault}' backup create '{}' --encrypt",
                bench.at(bundle)
            )
        };
        let (first, again) = ("characters): ", "again: ");

        let answers = [(first, PASSPHRASE), (again, "correct horse battery stable")];
        let (ok, shown) = session(create("typo.mosaic-backup.age"), &answers);
        assert!(!ok && shown.contains("differ"), "{shown}");
        assert!(!bench.path("typo.mosaic-backup.age").exists());

        let answers = [(first, PASSPHRASE), (again, PASSPHRASE)];
        let (ok, shown) = session(create("vault.mosaic-backup.age"), &answers);
        assert!(ok, "{shown}");
        assert!(shown.contains("no way to open"), "{shown}");
        assert!(shown.contains("Created encrypted backup"), "{shown}");
        assert!(!shown.contains(PASSPHRASE), "{shown}");

        let restore = format!(
            "backup restore '{}' '{}' --apply",
            bench.at("vault.mosaic-backup.age"),
            bench.at("restored")
        );
        let (ok, shown) = session(restore, &[("backup: ", PASSPHRASE)]);
        assert!(ok, "{shown}");
        assert!(!shown.contains(PASSPHRASE), "{shown}");
        assert_eq!(
            str::from_utf8(&fs::read(bench.path("restored/Note.md")).unwrap()).unwrap(),
            "persisted"
        );
        bench.assert_passphrase_was_never_written();
    }
}
