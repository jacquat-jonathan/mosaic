use super::super::{create, preview, restore};
use super::*;
use std::path::PathBuf;

const PASSPHRASE: &str = "correct horse battery staple";
/// A low scrypt cost keeps the tests quick; `create_encrypted` itself always uses `WORK_FACTOR`.
const QUICK: u8 = 10;

fn passphrase() -> Passphrase {
    Passphrase::new(PASSPHRASE.into())
}
fn folder(root: &Path, name: &str) -> PathBuf {
    let p = root.join(name);
    fs::create_dir_all(&p).unwrap();
    canonical(&p).unwrap()
}
/// A vault with a note in a folder, and an empty support directory.
fn fixture(root: &Path) -> (PathBuf, PathBuf) {
    let vault = folder(root, "vault");
    let support = folder(root, "support");
    fs::create_dir(vault.join("Projects")).unwrap();
    fs::write(vault.join("Note.md"), "# Recovered needle\n").unwrap();
    fs::write(vault.join("Projects/Secret plan.md"), "the plan\n").unwrap();
    (vault, support)
}
fn seal_quick(vault: &Path, support: &Path, file: &Path) -> Manifest {
    create_sealed(
        vault,
        file,
        support,
        BackupOptions::default(),
        &passphrase(),
        QUICK,
    )
    .unwrap()
}
/// Staging folders and partial files Mosaic left in `dir`.
fn leftovers(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".mosaic-"))
        .collect()
}
fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}
fn message(result: Result<impl Sized>) -> String {
    match result {
        Ok(_) => panic!("expected a refusal"),
        Err(e) => e.to_string(),
    }
}

#[test]
fn an_encrypted_bundle_round_trips_and_reveals_nothing_about_the_vault() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    let mut planner = crate::planner::PlannerStore::open(&vault).unwrap();
    planner
        .create_task(crate::planner::CreateTask {
            title: "Recover me".into(),
            description: String::new(),
            epic_id: None,
            parent_id: None,
            status: crate::planner::TaskStatus::New,
            due_date: None,
            estimate_minutes: None,
            recurrence_rule: None,
        })
        .unwrap();
    drop(planner);
    let file = temp.path().join(format!("Vault.{ENCRYPTED_EXTENSION}"));
    let manifest = seal_quick(&vault, &support, &file);
    assert!(manifest.encrypted);
    assert!(
        !manifest.warnings.iter().any(|w| w.contains("Unencrypted")),
        "{:?}",
        manifest.warnings
    );
    assert!(leftovers(temp.path()).is_empty());

    // One file with the age header; no name, text, manifest field or SQLite header in the clear.
    assert!(is_encrypted(&file).unwrap());
    let sealed = fs::read(&file).unwrap();
    assert!(sealed.starts_with(AGE_HEADER));
    for clear in [
        "Note.md",
        "Secret plan",
        "needle",
        "manifest",
        "sha256",
        "content/",
        "SQLite format",
        "Recover me",
    ] {
        assert!(!contains(&sealed, clear.as_bytes()), "{clear} is readable");
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = fs::metadata(&file).unwrap().permissions().mode();
    assert_eq!(mode & 0o077, 0, "the bundle is private to its owner");

    let dest = temp.path().join("restored");
    let plan = preview_encrypted(&file, &dest, &passphrase()).unwrap();
    assert!(plan.encrypted && plan.can_restore);
    assert_eq!(plan.files, manifest.files.len());
    assert!(!dest.exists() && leftovers(temp.path()).is_empty());

    let restored = restore_encrypted(&file, &dest, &support, false, &passphrase()).unwrap();
    assert_eq!(
        fs::read(restored.destination.join("Projects/Secret plan.md")).unwrap(),
        b"the plan\n"
    );
    let tasks = crate::planner::PlannerStore::open(&dest)
        .unwrap()
        .list_tasks(false, false)
        .unwrap();
    assert_eq!(tasks[0].title, "Recover me");
    assert!(leftovers(temp.path()).is_empty());
    // The source and the bundle are untouched, and a second restore never overwrites.
    assert_eq!(fs::read(&file).unwrap(), sealed);
    let again = message(restore_encrypted(
        &file,
        &dest,
        &support,
        false,
        &passphrase(),
    ));
    assert!(again.contains("already exists"), "{again}");
}

#[test]
fn a_multi_megabyte_bundle_round_trips_with_private_state() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    // Not a multiple of the 64 KiB age chunk or the 512-byte tar block.
    let mut big = vec![0u8; (5 << 20) + 12_345];
    let mut state = 0x9E37_79B9_u32;
    for byte in &mut big {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        *byte = (state >> 24) as u8;
    }
    let long = "a-rather-long-folder-name-for-a-tar-header/".repeat(3);
    fs::create_dir_all(vault.join(&long)).unwrap();
    fs::write(vault.join(&long).join("Attachment.bin"), &big).unwrap();
    crate::vault_state::VaultState::open_in(&vault, &support)
        .unwrap()
        .update_bookmarks(|b| {
            b.push("Note.md".into());
            true
        })
        .unwrap();
    let file = temp.path().join("full.mosaic-backup.age");
    create_sealed(
        &vault,
        &file,
        &support,
        BackupOptions {
            include_private_state: true,
        },
        &passphrase(),
        QUICK,
    )
    .unwrap();
    let dest = temp.path().join("restored");
    let restored = restore_encrypted(&file, &dest, &support, true, &passphrase()).unwrap();
    assert_eq!(
        fs::read(dest.join(&long).join("Attachment.bin")).unwrap(),
        big
    );
    let state = crate::vault_state::VaultState::open_in(&restored.destination, &support).unwrap();
    assert_eq!(state.bookmarks().unwrap(), vec!["Note.md"]);
}

#[test]
fn a_wrong_passphrase_is_told_apart_and_restores_nothing() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    let file = temp.path().join("b.mosaic-backup.age");
    seal_quick(&vault, &support, &file);
    let dest = temp.path().join("restored");
    for attempt in [
        "correct horse battery stapl",
        "",
        "CORRECT HORSE BATTERY STAPLE",
    ] {
        let wrong = Passphrase::new(attempt.into());
        let refused = message(restore_encrypted(&file, &dest, &support, false, &wrong));
        assert_eq!(refused, WRONG_PASSPHRASE);
        assert_eq!(
            message(preview_encrypted(&file, &dest, &wrong)),
            WRONG_PASSPHRASE
        );
    }
    assert!(!dest.exists());
    assert!(leftovers(temp.path()).is_empty());
    assert!(!support.join("vaults").exists());
}

#[test]
fn a_truncated_or_tampered_bundle_fails_whole_and_leaves_no_trace() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    // Several 64 KiB chunks of payload, so a cut can fall on a chunk boundary.
    fs::write(vault.join("Attachment.bin"), vec![7u8; 200_000]).unwrap();
    let file = temp.path().join("b.mosaic-backup.age");
    seal_quick(&vault, &support, &file);
    let sealed = fs::read(&file).unwrap();
    // The header ends with its MAC line; the payload starts with a 16-byte nonce.
    let mac = sealed.windows(5).position(|w| w == b"\n--- ").unwrap() + 1;
    let header = mac + sealed[mac..].iter().position(|b| *b == b'\n').unwrap() + 1;
    let payload = header + 16;
    let broken = temp.path().join("broken.mosaic-backup.age");
    let dest = temp.path().join("restored");
    let attempt = |bytes: &[u8]| {
        fs::write(&broken, bytes).unwrap();
        let refused = message(restore_encrypted(
            &broken,
            &dest,
            &support,
            false,
            &passphrase(),
        ));
        assert!(!dest.exists(), "{refused}");
        assert!(leftovers(temp.path()).is_empty(), "{refused}");
        assert!(!support.join("vaults").exists(), "{refused}");
        assert!(!refused.contains(PASSPHRASE));
        refused
    };

    // Cut inside the header, at its end, inside the nonce, at the first payload byte, on chunk
    // boundaries, mid-chunk, and one byte short of the end.
    let chunk = 65536 + 16;
    for cut in [
        10,
        AGE_HEADER.len(),
        mac,
        header,
        header + 7,
        payload,
        payload + chunk,
        payload + 2 * chunk,
        sealed.len() / 2,
        sealed.len() - 17,
        sealed.len() - 1,
    ] {
        let refused = attempt(&sealed[..cut]);
        if cut >= AGE_HEADER.len() {
            assert_eq!(refused, DAMAGED, "cut at {cut}");
        }
    }
    assert!(attempt(b"").contains("not a Mosaic backup"));

    // One flipped bit: in the header it is the header's own check or the key that fails, in the
    // payload the integrity check of the chunk it falls in.
    for at in [
        AGE_HEADER.len() + 12,
        mac + 10,
        header + 3,
        payload + 1,
        sealed.len() / 2,
        sealed.len() - 1,
    ] {
        let mut flipped = sealed.clone();
        flipped[at] ^= 0x01;
        let refused = attempt(&flipped);
        if at >= header {
            assert_eq!(refused, DAMAGED, "flip at {at}");
        }
    }
    // Bytes added after the end are no part of the bundle either.
    let mut longer = sealed.clone();
    longer.extend_from_slice(&[0u8; 40]);
    assert_eq!(attempt(&longer), DAMAGED);

    // The untouched bundle still restores.
    assert!(restore_encrypted(&file, &dest, &support, false, &passphrase()).is_ok());
}

#[test]
fn unencrypted_bundles_keep_working_and_each_kind_names_what_it_needs() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    let plain = temp.path().join("plain");
    let manifest = create(&vault, &plain, &support, BackupOptions::default()).unwrap();
    assert!(!manifest.encrypted);
    assert!(manifest.warnings[0].starts_with("Unencrypted"));
    assert!(!is_encrypted(&plain).unwrap());
    let plan = preview(&plain, &temp.path().join("a")).unwrap();
    assert!(!plan.encrypted && plan.can_restore);
    restore(&plain, &temp.path().join("a"), &support, false).unwrap();
    assert_eq!(
        fs::read(temp.path().join("a/Note.md")).unwrap(),
        b"# Recovered needle\n"
    );
    // A passphrase offered for a plain bundle is refused rather than ignored.
    let dest = temp.path().join("b");
    let refused = message(restore_encrypted(
        &plain,
        &dest,
        &support,
        false,
        &passphrase(),
    ));
    assert!(refused.contains("not encrypted"), "{refused}");

    let file = temp.path().join("sealed.mosaic-backup.age");
    seal_quick(&vault, &support, &file);
    assert_eq!(message(preview(&file, &dest)), NEEDS_PASSPHRASE);
    assert_eq!(
        message(restore(&file, &dest, &support, false)),
        NEEDS_PASSPHRASE
    );
    assert!(!dest.exists());

    // Any other file is no bundle, whatever its name.
    let other = temp.path().join("notes.mosaic-backup.age");
    fs::write(&other, "just text").unwrap();
    assert!(message(is_encrypted(&other)).contains("not a Mosaic backup"));
    assert!(message(preview(&other, &dest)).contains("not a Mosaic backup"));
}

/// A bundle as Mosaic 1.2 wrote it (no `mtimes.json`, the manifest spelled out here), so a change
/// to the manifest can't quietly orphan the bundles people already have.
#[test]
fn a_bundle_written_by_an_earlier_mosaic_still_restores() {
    let temp = tempfile::tempdir().unwrap();
    let support = folder(temp.path(), "support");
    let bundle = folder(temp.path(), "bundle");
    fs::create_dir(bundle.join("content")).unwrap();
    fs::write(bundle.join("content/Note.md"), "hello\n").unwrap();
    fs::write(
        bundle.join("manifest.json"),
        r#"{
  "format": 1,
  "mosaic_version": "1.2.0",
  "created": "2026-11-09T10:00:00+00:00",
  "encrypted": false,
  "private_state": false,
  "planner_schema": null,
  "calendar_reconnect_count": 0,
  "warnings": [
    "Unencrypted: protect this bundle like the original notes. Pause writers for a common recovery point across notes and databases."
  ],
  "files": [
    {
      "path": "content/Note.md",
      "bytes": 6,
      "sha256": "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03"
    }
  ]
}"#,
    )
    .unwrap();
    let dest = temp.path().join("restored");
    let restored = restore(&bundle, &dest, &support, false).unwrap();
    assert_eq!(fs::read(dest.join("Note.md")).unwrap(), b"hello\n");
    assert!(restored.warnings[0].starts_with("Unencrypted"));
}

/// What `docs/RECOVERY.md` promises: without Mosaic, the age format's own tools open the bundle.
/// This is the `age` crate's plain API and a plain tar reader, with the real work factor.
#[test]
fn the_plain_age_api_and_tar_recover_a_bundle_without_mosaic() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    let file = temp.path().join("b.mosaic-backup.age");
    create_encrypted(
        &vault,
        &file,
        &support,
        BackupOptions::default(),
        &passphrase(),
    )
    .unwrap();

    let decryptor = age::Decryptor::new(fs::File::open(&file).unwrap()).unwrap();
    let identity = age::scrypt::Identity::new(SecretString::from(PASSPHRASE));
    let mut plain = decryptor
        .decrypt(std::iter::once(&identity as &dyn age::Identity))
        .unwrap();
    let out = folder(temp.path(), "by-hand");
    tar::Archive::new(&mut plain).unpack(&out).unwrap();
    assert_eq!(
        fs::read(out.join("mosaic-backup/content/Projects/Secret plan.md")).unwrap(),
        b"the plan\n"
    );
    // What comes out is an ordinary bundle, which Mosaic restores like any other.
    let dest = temp.path().join("restored");
    restore(&out.join("mosaic-backup"), &dest, &support, false).unwrap();
    assert_eq!(
        fs::read(dest.join("Note.md")).unwrap(),
        b"# Recovered needle\n"
    );
}

/// The command `docs/RECOVERY.md` gives, run with the stock `age` and `tar` where they happen to
/// be installed. `age` reads the passphrase from the terminal only, so `script` lends it one.
#[cfg(target_os = "linux")]
#[test]
fn the_stock_age_tool_recovers_a_bundle_where_it_is_installed() {
    use std::process::{Command, Stdio};
    let installed = |tool: &str| {
        Command::new(tool)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    };
    if !["age", "script", "tar"].into_iter().all(installed) {
        eprintln!("skipped: needs the stock age, script and tar commands");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    create_encrypted(
        &vault,
        &temp.path().join("b.mosaic-backup.age"),
        &support,
        BackupOptions::default(),
        &passphrase(),
    )
    .unwrap();
    let mut age = Command::new("script")
        .args([
            "-qec",
            "age --decrypt --output backup.tar b.mosaic-backup.age",
            "/dev/null",
        ])
        .current_dir(temp.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    age.stdin
        .take()
        .unwrap()
        .write_all(format!("{PASSPHRASE}\n").as_bytes())
        .unwrap();
    assert!(age.wait().unwrap().success());
    let tar = Command::new("tar")
        .args(["-xf", "backup.tar"])
        .current_dir(temp.path())
        .status()
        .unwrap();
    assert!(tar.success());
    assert_eq!(
        fs::read(temp.path().join("mosaic-backup/content/Note.md")).unwrap(),
        b"# Recovered needle\n"
    );
}

#[test]
fn a_new_bundle_needs_a_long_enough_passphrase_a_new_age_file_and_keeps_the_secret_out() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    let file = temp.path().join("b.mosaic-backup.age");
    let seal = |file: &Path, text: &str| {
        create_sealed(
            &vault,
            file,
            &support,
            BackupOptions::default(),
            &Passphrase::new(text.into()),
            QUICK,
        )
    };
    // Eleven characters, however exotic, are too few; twelve plain ones will do.
    let short = message(seal(&file, "Tr0ub4dor&3"));
    assert!(short.contains("at least 12 characters"), "{short}");
    assert!(!short.contains("Tr0ub4dor"));
    assert!(!file.exists());
    // Counted in characters, not bytes.
    assert!(seal(&temp.path().join("u.age"), "ééééééééééé").is_err());
    assert!(seal(&temp.path().join("twelve.age"), "aaaaaaaaaaaa").is_ok());

    for name in ["bundle", "bundle.zip", ".age"] {
        let refused = message(seal(&temp.path().join(name), PASSPHRASE));
        assert!(refused.contains(ENCRYPTED_EXTENSION), "{refused}");
    }
    assert!(message(seal(&vault.join("in.age"), PASSPHRASE)).contains("outside"));
    seal(&file, PASSPHRASE).unwrap();
    let before = fs::read(&file).unwrap();
    assert!(message(seal(&file, PASSPHRASE)).contains("already exists"));
    assert_eq!(fs::read(&file).unwrap(), before);
    assert!(leftovers(temp.path()).is_empty());

    let secret = passphrase();
    assert_eq!(format!("{secret:?}"), "Passphrase(…)");
}

#[test]
fn a_supplied_passphrase_loses_one_line_break_and_nothing_else() {
    let read = |bytes: &[u8]| Passphrase::read_from(bytes);
    for supplied in [
        PASSPHRASE.to_string(),
        format!("{PASSPHRASE}\n"),
        format!("{PASSPHRASE}\r\n"),
    ] {
        assert!(read(supplied.as_bytes()).unwrap().matches(&passphrase()));
    }
    // Only one line break goes, and inner or leading white space is part of the passphrase.
    for supplied in [
        format!("{PASSPHRASE}\n\n"),
        format!("{PASSPHRASE} \n"),
        format!(" {PASSPHRASE}"),
    ] {
        assert!(!read(supplied.as_bytes()).unwrap().matches(&passphrase()));
    }
    assert!(message(read(b"")).contains("empty"));
    assert!(message(read(b"\n")).contains("empty"));
    assert!(message(read(&[0xff, 0xfe, b'\n'])).contains("UTF-8"));
    assert!(read(&[b'a'; 4096]).is_ok());
    let long = message(read(&[b'a'; 4098]));
    assert!(long.contains("longer than 4096"), "{long}");
}

#[test]
fn the_longest_passphrase_is_taken_with_its_line_break_and_one_byte_more_is_not() {
    let longest = "a".repeat(4096);
    let bare = Passphrase::read_from(longest.as_bytes()).unwrap();
    // The line break a file or `echo` ends with is not part of the passphrase, so it doesn't
    // count against its length either.
    for ending in ["\n", "\r\n"] {
        let supplied = format!("{longest}{ending}");
        let read = Passphrase::read_from(supplied.as_bytes())
            .unwrap_or_else(|e| panic!("{ending:?}: {e}"));
        assert!(read.matches(&bare), "{ending:?}");
    }
    // Delivered a few bytes at a time, as a pipe may.
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = self.0.len().min(buf.len()).min(7);
            buf[..n].copy_from_slice(&self.0[..n]);
            self.0 = &self.0[n..];
            Ok(n)
        }
    }
    let supplied = format!("{longest}\n");
    assert!(
        Passphrase::read_from(Trickle(supplied.as_bytes()))
            .unwrap()
            .matches(&bare)
    );
    // One byte more is too long, however it ends and however much follows.
    let over = "a".repeat(4097);
    for supplied in [
        over.clone(),
        format!("{over}\n"),
        format!("{over}\r\n"),
        format!("{longest}\n\n"),
        format!("{longest}\r\n\n"),
        format!("{longest}\n{longest}"),
        "a".repeat(100_000),
    ] {
        let refused = message(Passphrase::read_from(supplied.as_bytes()));
        assert!(refused.contains("longer than 4096"), "{}", supplied.len());
        assert!(!refused.contains("aaaa"));
        let refused = message(Passphrase::read_from(Trickle(supplied.as_bytes())));
        assert!(refused.contains("longer than 4096"), "{}", supplied.len());
    }
}

#[test]
fn an_age_file_that_is_not_a_bundle_is_refused_without_writing_outside_the_staging() {
    let temp = tempfile::tempdir().unwrap();
    let support = folder(temp.path(), "support");
    let seal_tar = |name: &str, entries: &[(&str, tar::EntryType)]| {
        let file = temp.path().join(name);
        let mut recipient = age::scrypt::Recipient::new(SecretString::from(PASSPHRASE));
        recipient.set_work_factor(QUICK);
        let writer =
            age::Encryptor::with_recipients(std::iter::once(&recipient as &dyn age::Recipient))
                .unwrap()
                .wrap_output(fs::File::create(&file).unwrap())
                .unwrap();
        let mut tar = tar::Builder::new(writer);
        for (path, kind) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_entry_type(*kind);
            header.set_mode(0o600);
            header.set_size(if kind.is_file() { 4 } else { 0 });
            // Written raw: the tar crate's own path setter refuses `..`.
            let name = &mut header.as_old_mut().name;
            name[..path.len()].copy_from_slice(path.as_bytes());
            if kind.is_symlink() {
                header.set_link_name("/etc/passwd").unwrap();
            }
            header.set_cksum();
            let data: &[u8] = if kind.is_file() { b"evil" } else { b"" };
            tar.append(&header, data).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
        file
    };
    let regular = tar::EntryType::Regular;
    let dest = temp.path().join("restored");
    for (name, entries) in [
        ("escape.age", vec![("mosaic-backup/../../escaped", regular)]),
        ("absolute.age", vec![("/tmp/escaped", regular)]),
        ("outside.age", vec![("elsewhere/manifest.json", regular)]),
        ("unknown.age", vec![("mosaic-backup/run.sh", regular)]),
        (
            "hidden.age",
            vec![("mosaic-backup/content/.mosaic/planner.sqlite3", regular)],
        ),
        (
            "link.age",
            vec![("mosaic-backup/content/link", tar::EntryType::Symlink)],
        ),
        (
            "twice.age",
            vec![
                ("mosaic-backup/content/a.md", regular),
                ("mosaic-backup/content/a.md", regular),
            ],
        ),
    ] {
        let file = seal_tar(name, &entries);
        let refused = message(restore_encrypted(
            &file,
            &dest,
            &support,
            false,
            &passphrase(),
        ));
        assert!(
            refused.contains("not a Mosaic backup") || refused.contains("duplicate"),
            "{name}: {refused}"
        );
        assert!(
            !dest.exists() && leftovers(temp.path()).is_empty(),
            "{name}"
        );
    }
    assert!(!temp.path().join("escaped").exists());
    // A bundle without its manifest is no bundle either.
    let file = seal_tar("bare.age", &[("mosaic-backup/content/a.md", regular)]);
    assert!(restore_encrypted(&file, &dest, &support, false, &passphrase()).is_err());
    assert!(!dest.exists() && leftovers(temp.path()).is_empty());
}

/// Seals a hand-made tar stream as an encrypted bundle would be.
fn seal_archive(file: &Path, fill: impl FnOnce(&mut tar::Builder<&mut dyn Write>)) {
    let mut recipient = age::scrypt::Recipient::new(SecretString::from(PASSPHRASE));
    recipient.set_work_factor(QUICK);
    let mut writer =
        age::Encryptor::with_recipients(std::iter::once(&recipient as &dyn age::Recipient))
            .unwrap()
            .wrap_output(fs::File::create(file).unwrap())
            .unwrap();
    {
        let mut tar = tar::Builder::new(&mut writer as &mut dyn Write);
        fill(&mut tar);
        tar.finish().unwrap();
    }
    writer.finish().unwrap();
}

#[test]
fn a_name_or_header_larger_than_any_bundles_is_refused_before_it_is_read_into_memory() {
    let temp = tempfile::tempdir().unwrap();
    let support = folder(temp.path(), "support");
    let dest = temp.path().join("restored");
    let note = |tar: &mut tar::Builder<&mut dyn Write>, path: &str| {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_mode(0o600);
        header.set_size(4);
        tar.append_data(&mut header, path, &b"note"[..]).unwrap();
    };
    // A GNU long name of 3 MiB in front of a file: the archive reader would read all of it.
    let long_name = temp.path().join("long-name.age");
    seal_archive(&long_name, |tar| {
        let name = format!("mosaic-backup/content/{}.md", "a".repeat(3 * 1024 * 1024));
        note(tar, &name);
    });
    // A PAX extended header of 3 MiB, as a hand-made archive might carry attributes.
    let pax = temp.path().join("pax.age");
    seal_archive(&pax, |tar| {
        let record = format!("3145745 comment={}\n", "b".repeat(3 * 1024 * 1024));
        let mut header = tar::Header::new_ustar();
        header.set_entry_type(tar::EntryType::XHeader);
        header.set_path("PaxHeaders/a.md").unwrap();
        header.set_size(record.len() as u64);
        header.set_cksum();
        tar.append(&header, record.as_bytes()).unwrap();
        note(tar, "mosaic-backup/content/a.md");
    });
    // A folder entry that claims megabytes of content, which the reader would skip over.
    let folder_with_content = temp.path().join("folder.age");
    seal_archive(&folder_with_content, |tar| {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Directory);
        header.set_path("mosaic-backup/content/").unwrap();
        header.set_size(3 * 1024 * 1024);
        header.set_cksum();
        tar.append(&header, &vec![0u8; 3 * 1024 * 1024][..])
            .unwrap();
        note(tar, "mosaic-backup/content/a.md");
    });
    for file in [&long_name, &pax, &folder_with_content] {
        for refused in [
            message(restore_encrypted(
                file,
                &dest,
                &support,
                false,
                &passphrase(),
            )),
            message(preview_encrypted(file, &dest, &passphrase())),
        ] {
            assert!(
                refused.contains("a name or header larger than a bundle ever has"),
                "{}: {refused}",
                file.display()
            );
        }
        assert!(!dest.exists() && leftovers(temp.path()).is_empty());
    }
}

#[test]
fn the_longest_paths_a_vault_can_hold_survive_an_encrypted_round_trip() {
    let temp = tempfile::tempdir().unwrap();
    let (vault, support) = fixture(temp.path());
    // Far past the 100 bytes a tar header holds, so each of these gets a long name in the
    // archive: a deep path of long folder names, and names in a script that takes three bytes
    // a character. As deep as this system lets a path be (PATH_MAX: 4096 bytes on Linux, 1024
    // on macOS), less room for the vault's own folder and for the staging folders a backup and
    // a restore put the files under.
    let wide = format!("{}.md", "名".repeat(80));
    let room = libc::PATH_MAX as usize - vault.as_os_str().len() - 256;
    let mut deep = PathBuf::new();
    for level in 0.. {
        let next = deep.join(format!("{level}-{}", "d".repeat(200)));
        if next.join(&wide).as_os_str().len() > room {
            break;
        }
        deep = next;
    }
    fs::create_dir_all(vault.join(&deep)).unwrap();
    fs::write(vault.join(&deep).join(&wide), "deep and wide\n").unwrap();
    // Within one folder of the most this system allows, and past the 255 bytes even a ustar
    // header's prefix and name fields hold together.
    let length = deep.join(&wide).as_os_str().len();
    assert!(length > 512 && length + 205 > room, "{length} of {room}");
    // And a file of a few megabytes, so content well past the limit between files still flows.
    let large = vec![7u8; 5 * 1024 * 1024];
    fs::write(vault.join("large.bin"), &large).unwrap();

    let file = temp.path().join("vault.mosaic-backup.age");
    seal_quick(&vault, &support, &file);
    let dest = temp.path().join("restored");
    restore_encrypted(&file, &dest, &support, false, &passphrase()).unwrap();
    assert_eq!(
        fs::read(dest.join(&deep).join(&wide)).unwrap(),
        b"deep and wide\n"
    );
    assert_eq!(fs::read(dest.join("large.bin")).unwrap(), large);
    assert!(leftovers(temp.path()).is_empty());
}
