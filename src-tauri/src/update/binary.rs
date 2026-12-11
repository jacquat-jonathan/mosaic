//! Explicit-click downloads. HTTPS is transport; an embedded Ed25519 key is the trust root.
use super::*;
use base64::Engine;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::Path;
use std::time::Duration;

const REPO: &str = "jacquat-jonathan/mosaic";
/// The release keys this build trusts: one hex Ed25519 public key per line, `#` starts a comment.
/// Normally the current key and the next one, so a key can be retired without stranding installs
/// (see docs/RELEASING.md).
const PUBLIC_KEY: &str = include_str!("../../release-public-key.hex");
const MAX_ARCHIVE: u64 = 1024 * 1024 * 1024;
/// Release metadata (the GitHub API answer, the manifest and its signature) is small.
const MAX_METADATA: u64 = 1024 * 1024;
#[derive(Debug, Clone, Deserialize)]
pub(super) struct Manifest {
    pub version: String,
    pub bundle_id: String,
    pub minimum_macos: String,
    pub architectures: Vec<String>,
    pub archive: String,
    pub sha256: String,
    pub size: u64,
    pub date: String,
    pub notes: Vec<String>,
}
#[derive(Deserialize)]
struct Asset {
    name: String,
    browser_download_url: String,
}
#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}

fn decode_hex<const N: usize>(text: &str) -> Result<[u8; N], String> {
    let text = text.trim();
    if text.len() != N * 2 {
        return Err("Invalid release key or checksum".into());
    }
    let mut out = [0; N];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(i * 2..i * 2 + 2).ok_or("Invalid hex")?, 16)
            .map_err(|_| "Invalid hex")?;
    }
    Ok(out)
}
fn trusted_keys(list: &str) -> Result<Vec<VerifyingKey>, String> {
    list.lines()
        .map(|line| line.split('#').next().unwrap_or_default().trim())
        .filter(|line| !line.is_empty())
        .map(|hex| {
            VerifyingKey::from_bytes(&decode_hex(hex)?)
                .map_err(|_| "Invalid release verification key".to_string())
        })
        .collect()
}
fn verified_manifest(bytes: &[u8], signature: &[u8], keys: &str) -> Result<Manifest, String> {
    let keys = trusted_keys(keys)?;
    let raw = base64::engine::general_purpose::STANDARD
        .decode(signature)
        .map_err(|_| "Invalid release signature")?;
    let signature = Signature::from_slice(&raw).map_err(|_| "Invalid release signature")?;
    if !keys
        .iter()
        .any(|key| key.verify_strict(bytes, &signature).is_ok())
    {
        return Err("Release signature verification failed. Nothing was installed.".into());
    }
    let manifest: Manifest =
        serde_json::from_slice(bytes).map_err(|e| format!("Invalid signed manifest: {e}"))?;
    if parse_version(&manifest.version).is_none()
        || manifest.version.contains(['-', '+'])
        || manifest.bundle_id != mosaic_core::settings::APP_ID
        || manifest.archive != format!("Mosaic-{}-universal.tar.gz", manifest.version)
        || manifest.size == 0
        || manifest.size > MAX_ARCHIVE
        || !manifest.architectures.iter().any(|a| a == "arm64")
        || !manifest.architectures.iter().any(|a| a == "x86_64")
    {
        return Err("Incompatible release manifest. Nothing was installed.".into());
    }
    decode_hex::<32>(&manifest.sha256)?;
    Ok(manifest)
}
fn asset_url(release: &GithubRelease, name: &str) -> Result<String, String> {
    let expected = format!(
        "https://github.com/{REPO}/releases/download/{}/{name}",
        release.tag_name
    );
    release
        .assets
        .iter()
        .find(|a| a.name == name && a.browser_download_url == expected)
        .map(|a| a.browser_download_url.clone())
        .ok_or_else(|| format!("Missing release asset: {name}"))
}
async fn latest() -> Result<Option<(Manifest, String)>, String> {
    Ok(signed_releases(None).await?.into_iter().next())
}
/// Complete signed releases, newest first. The newest that verifies is always returned (and must fit
/// this macOS); with `floor`, older ones are added while they are newer than `floor`, so an app that
/// skipped versions can show every change. A release that is incomplete or fails verification is
/// left out rather than blocking the update; unsigned notes are never shown.
async fn signed_releases(
    floor: Option<(u64, u64, u64)>,
) -> Result<Vec<(Manifest, String)>, String> {
    let client = crate::http::client(Duration::from_secs(30))?;
    let https = |url: String| {
        let client = client.clone();
        async move { crate::http::get_bytes(&client, &url, MAX_METADATA).await }
    };
    let releases: Vec<GithubRelease> = serde_json::from_slice(
        &https(format!(
            "https://api.github.com/repos/{REPO}/releases?per_page=30"
        ))
        .await?,
    )
    .map_err(|e| e.to_string())?;
    let macos = || {
        let output = Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            .output()
            .map_err(|e| e.to_string())?;
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    };
    select_signed(releases, floor, PUBLIC_KEY, https, macos).await
}
/// The selection behind `signed_releases`, with the network, trusted keys and macOS version
/// passed in. A newer release that doesn't verify (say, a tag published unsigned) is skipped for
/// the newest one that does; its error is returned only when no release verifies.
async fn select_signed<F, Fut>(
    releases: Vec<GithubRelease>,
    floor: Option<(u64, u64, u64)>,
    keys: &str,
    https: F,
    macos: impl Fn() -> Result<String, String>,
) -> Result<Vec<(Manifest, String)>, String>
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<u8>, String>>,
{
    let mut found: Vec<(Manifest, String)> = Vec::new();
    let mut skipped: Option<String> = None;
    let mut releases: Vec<_> = releases
        .into_iter()
        .filter(|r| {
            !r.draft
                && !r.prerelease
                && r.tag_name.starts_with('v')
                && !r.tag_name.contains(['-', '+'])
                && parse_version(&r.tag_name).is_some()
        })
        .collect();
    releases.sort_by_key(|r| std::cmp::Reverse(parse_version(&r.tag_name)));
    for release in releases {
        if !found.is_empty() && floor.is_none_or(|f| parse_version(&release.tag_name) <= Some(f)) {
            break;
        }
        let newest = found.is_empty();
        let version = &release.tag_name[1..];
        let archive = format!("Mosaic-{version}-universal.tar.gz");
        if [
            archive.clone(),
            format!("Mosaic-{version}-universal.dmg"),
            "manifest.json".into(),
            "manifest.sig".into(),
            "SHA256SUMS".into(),
        ]
        .iter()
        .any(|name| asset_url(&release, name).is_err())
        {
            continue;
        }
        let fetched = async {
            let bytes = https(asset_url(&release, "manifest.json")?).await?;
            let signature = https(asset_url(&release, "manifest.sig")?).await?;
            let manifest = verified_manifest(&bytes, &signature, keys)?;
            if manifest.version != version {
                return Err("Release tag doesn't match its signed manifest".to_string());
            }
            Ok(manifest)
        }
        .await;
        let manifest = match fetched {
            Ok(manifest) => manifest,
            Err(e) => {
                skipped.get_or_insert(e);
                continue;
            }
        };
        if !newest {
            found.push((manifest, asset_url(&release, &archive)?));
            continue;
        }
        let current = macos()?;
        let mac_version = |v: &str| -> Option<(u32, u32)> {
            let mut parts = v.trim().split('.');
            Some((
                parts.next()?.parse().ok()?,
                parts.next().unwrap_or("0").parse().ok()?,
            ))
        };
        if mac_version(&current)
            .zip(mac_version(&manifest.minimum_macos))
            .is_none_or(|(current, required)| current < required)
        {
            return Err(format!(
                "Mosaic {version} requires macOS {} or later",
                manifest.minimum_macos
            ));
        }
        found.push((manifest, asset_url(&release, &archive)?));
    }
    match skipped {
        Some(error) if found.is_empty() => Err(error),
        _ => Ok(found),
    }
}
/// The releases newer than `current`, newest first, for the "what's new" list.
fn releases_since(manifests: Vec<Manifest>, current: Option<(u64, u64, u64)>) -> Vec<Release> {
    let mut newer: Vec<_> = manifests
        .into_iter()
        .filter(|m| parse_version(&m.version) > current)
        .collect();
    newer.sort_by_key(|m| std::cmp::Reverse(parse_version(&m.version)));
    newer.dedup_by(|a, b| a.version == b.version);
    newer
        .into_iter()
        .map(|m| Release {
            version: m.version,
            date: m.date,
            notes: m.notes,
        })
        .collect()
}
pub(super) async fn check() -> CmdResult<UpdateCheck> {
    let current = parse_version(env!("CARGO_PKG_VERSION"));
    let manifests: Vec<Manifest> = signed_releases(current)
        .await
        .map_err(invalid)?
        .into_iter()
        .map(|(manifest, _)| manifest)
        .collect();
    let latest_version = manifests.first().map(|m| m.version.clone());
    let releases = releases_since(manifests, current);
    Ok(UpdateCheck {
        latest_version,
        update_available: !releases.is_empty(),
        releases,
    })
}
fn checksum(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0; 65536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    Ok(hash.finalize().iter().map(|v| format!("{v:02x}")).collect())
}
/// A digest of every path, file type, executable bit, symlink target and file content under
/// `root`. The bundle copied into Applications at restart must match the one verified after the
/// download: the app is only ad-hoc signed, so `codesign --verify` can't tell them apart.
pub(super) fn tree_digest(root: &Path) -> Result<String, String> {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::PermissionsExt;
    fn field(hash: &mut Sha256, bytes: &[u8]) {
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    fn walk(root: &Path, rel: &Path, hash: &mut Sha256) -> Result<(), String> {
        let path = root.join(rel);
        let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
        field(hash, rel.as_os_str().as_bytes());
        if meta.file_type().is_symlink() {
            let target = std::fs::read_link(&path).map_err(|e| e.to_string())?;
            field(hash, b"link");
            field(hash, target.as_os_str().as_bytes());
        } else if meta.is_dir() {
            let mut names = std::fs::read_dir(&path)
                .map_err(|e| e.to_string())?
                .map(|entry| entry.map(|e| e.file_name()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            names.sort();
            field(hash, b"dir");
            hash.update((names.len() as u64).to_le_bytes());
            for name in names {
                walk(root, &rel.join(name), hash)?;
            }
        } else if meta.is_file() {
            let executable = meta.permissions().mode() & 0o111 != 0;
            field(hash, if executable { b"exec" } else { b"file" });
            field(hash, checksum(&path)?.as_bytes());
        } else {
            return Err("Unexpected file type in the update bundle".into());
        }
        Ok(())
    }
    let mut hash = Sha256::new();
    walk(root, Path::new(""), &mut hash)?;
    Ok(hash.finalize().iter().map(|v| format!("{v:02x}")).collect())
}
/// Runs `command` to completion and returns its output; a set `cancel` stops it promptly.
pub(super) fn run(command: &mut Command, cancel: Option<&AtomicBool>) -> Result<Vec<u8>, String> {
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            bytes
        })
    };
    let stdout = drain(child.stdout.take().map(|p| Box::new(p) as _));
    let stderr = drain(child.stderr.take().map(|p| Box::new(p) as _));
    let status = loop {
        if cancel.is_some_and(|c| c.load(Ordering::SeqCst)) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(CANCELLED.into());
        }
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(status) => break status,
            None => std::thread::sleep(Duration::from_millis(50)),
        }
    };
    let stdout = stdout.join().unwrap_or_default();
    if status.success() {
        Ok(stdout)
    } else {
        Err(String::from_utf8_lossy(&stderr.join().unwrap_or_default())
            .trim()
            .to_string())
    }
}
fn plist(bundle: &Path, field: &str) -> Result<String, String> {
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", field, "raw", "-o", "-"])
        .arg(bundle.join("Contents/Info.plist"))
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(format!("Missing bundle field: {field}"));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}
/// Whether a downloaded bundle still has the files an install needs. Downloads that wait for
/// "Restart to finish" can be emptied by cleaners; this is cheap, the full check follows.
pub(super) fn still_complete(bundle: &Path) -> bool {
    [
        "Contents/Info.plist",
        "Contents/MacOS/mosaic-app",
        "Contents/MacOS/mosaic",
    ]
    .iter()
    .all(|file| bundle.join(file).is_file())
}
pub(super) fn validate_bundle(
    bundle: &Path,
    version: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<(), String> {
    if plist(bundle, "CFBundleIdentifier")? != mosaic_core::settings::APP_ID
        || version
            .is_some_and(|v| plist(bundle, "CFBundleShortVersionString").ok().as_deref() != Some(v))
    {
        return Err("Wrong update bundle identity or version".into());
    }
    run(
        Command::new("/usr/bin/codesign")
            .args(["--verify", "--deep", "--strict"])
            .arg(bundle),
        cancel,
    )?;
    for name in ["mosaic-app", "mosaic"] {
        let executable = bundle.join("Contents/MacOS").join(name);
        let mut bytes = [0; 4096];
        let len = std::fs::File::open(&executable)
            .and_then(|mut f| f.read(&mut bytes))
            .map_err(|e| e.to_string())?;
        if !universal_macho(&bytes[..len]) {
            return Err(format!(
                "{name} is not a universal Intel/Apple Silicon executable"
            ));
        }
    }
    Ok(())
}
fn universal_macho(bytes: &[u8]) -> bool {
    if bytes.len() < 8 || bytes[..4] != [0xca, 0xfe, 0xba, 0xbe] {
        return false;
    }
    let count = u32::from_be_bytes(bytes[4..8].try_into().expect("four bytes")) as usize;
    if !(2..=10).contains(&count) || bytes.len() < 8 + count * 20 {
        return false;
    }
    let types: Vec<_> = (0..count)
        .map(|i| {
            u32::from_be_bytes(
                bytes[8 + i * 20..12 + i * 20]
                    .try_into()
                    .expect("four bytes"),
            )
        })
        .collect();
    types.contains(&0x01000007) && types.contains(&0x0100000c)
}
fn safe_archive(list: &str) -> bool {
    !list.is_empty()
        && list.lines().all(|line| {
            let path = Path::new(line);
            path.components().all(|c| {
                matches!(
                    c,
                    std::path::Component::Normal(_) | std::path::Component::CurDir
                )
            }) && (line == "Mosaic.app" || line.starts_with("Mosaic.app/"))
        })
}
/// Where downloads wait for "Restart to finish": a cache folder, not `$TMPDIR`, which macOS
/// empties after a few days.
pub(super) fn downloads_dir() -> Option<PathBuf> {
    mosaic_core::settings::cache_dir().map(|dir| dir.join("updates"))
}
fn new_stage() -> Result<tempfile::TempDir, String> {
    let root = downloads_dir().ok_or("HOME isn't set")?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    tempfile::Builder::new()
        .prefix("mosaic-update-")
        .tempdir_in(root)
        .map_err(|e| e.to_string())
}
/// How long the download may wait for the next bytes. The whole download has no time limit, so a
/// slow connection can finish.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);
pub(super) async fn download(app: &AppHandle) -> Result<PathBuf, String> {
    let state = app.state::<UpdateState>();
    let cancel = Some(&state.cancelled);
    let (manifest, url) = state
        .until_cancelled(latest())
        .await?
        .ok_or("No complete signed download release is available yet")?;
    if parse_version(&manifest.version) <= parse_version(env!("CARGO_PKG_VERSION")) {
        return Err("You're already up to date".into());
    }
    let stage = new_stage()?;
    let archive = stage.path().join("update.tar.gz");
    let _ = app.emit(
        "update-log",
        format!("Downloading Mosaic {}…", manifest.version),
    );
    let client = crate::http::streaming_client(IDLE_TIMEOUT)?;
    let response = state
        .until_cancelled(async {
            client
                .get(&url)
                .send()
                .await
                .and_then(|r| r.error_for_status())
                .map_err(|_| "Download failed; check your connection and try again".to_string())
        })
        .await?;
    let mut file = std::fs::File::create(&archive).map_err(|e| e.to_string())?;
    let mut last = 101;
    // At most the signed size is accepted; cancelling stops the wait for the next chunk.
    let result = state
        .until_cancelled(crate::http::read_capped(
            response,
            manifest.size,
            |chunk, size| {
                file.write_all(chunk).map_err(|e| e.to_string())?;
                let percent = size * 100 / manifest.size;
                if percent != last {
                    last = percent;
                    let _ = app.emit(
                        "update-log",
                        format!("Download {percent}% · {size} / {} bytes", manifest.size),
                    );
                }
                Ok(())
            },
        ))
        .await
        .map_err(|e| {
            if e.contains("larger") {
                "Download exceeds signed size".to_string()
            } else {
                e
            }
        });
    drop(file);
    result?;
    if archive.metadata().map_err(|e| e.to_string())?.len() != manifest.size
        || checksum(&archive)? != manifest.sha256
    {
        return Err("Download checksum verification failed. Nothing was installed.".into());
    }
    state.check_cancelled()?;
    let _ = app.emit("update-log", "Verifying signed package and universal app…");
    let listing = run(
        Command::new("/usr/bin/tar").arg("-tzf").arg(&archive),
        cancel,
    );
    state.check_cancelled()?;
    if !listing.is_ok_and(|list| safe_archive(&String::from_utf8_lossy(&list))) {
        return Err("Unsafe update archive".into());
    }
    run(
        Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&archive)
            .arg("-C")
            .arg(stage.path()),
        cancel,
    )?;
    state.check_cancelled()?;
    let bundle = stage.path().join("Mosaic.app");
    validate_bundle(&bundle, Some(&manifest.version), cancel)?;
    let digest = tree_digest(&bundle)?;
    state.check_cancelled()?;
    *state.download_digest.lock().expect("update lock") = Some(digest);
    *state.download_manifest.lock().expect("update lock") = Some(manifest);
    *state.staging.lock().expect("update lock") = Some(stage);
    Ok(bundle)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    #[test]
    fn rejects_unsigned_modified_and_wrong_key_manifests() {
        let signer = SigningKey::from_bytes(&[7; 32]);
        let key = signer
            .verifying_key()
            .to_bytes()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect::<String>();
        let bytes = br#"{"version":"0.18.0","bundle_id":"dev.jona.mosaic","minimum_macos":"12.0","architectures":["arm64","x86_64"],"archive":"Mosaic-0.18.0-universal.tar.gz","sha256":"0000000000000000000000000000000000000000000000000000000000000000","size":100,"date":"2026-10-08","notes":[]}"#;
        let signature =
            base64::engine::general_purpose::STANDARD.encode(signer.sign(bytes).to_bytes());
        assert!(verified_manifest(bytes, signature.as_bytes(), &key).is_ok());
        assert!(verified_manifest(b"{}", signature.as_bytes(), &key).is_err());
        assert!(verified_manifest(bytes, signature.as_bytes(), PUBLIC_KEY).is_err());
        assert!(verified_manifest(bytes, b"", &key).is_err());
    }
    #[test]
    fn any_trusted_key_verifies_so_a_key_can_be_rotated() {
        let hex = |k: &SigningKey| {
            k.verifying_key()
                .to_bytes()
                .iter()
                .map(|v| format!("{v:02x}"))
                .collect::<String>()
        };
        let (current, next) = (
            SigningKey::from_bytes(&[7; 32]),
            SigningKey::from_bytes(&[9; 32]),
        );
        let keys = format!("# current\n{}\n\n{}  # next\n", hex(&current), hex(&next));
        let bytes = br#"{"version":"0.18.0","bundle_id":"dev.jona.mosaic","minimum_macos":"12.0","architectures":["arm64","x86_64"],"archive":"Mosaic-0.18.0-universal.tar.gz","sha256":"0000000000000000000000000000000000000000000000000000000000000000","size":100,"date":"2026-10-08","notes":[]}"#;
        let by = |k: &SigningKey| {
            base64::engine::general_purpose::STANDARD.encode(k.sign(bytes).to_bytes())
        };
        assert!(verified_manifest(bytes, by(&current).as_bytes(), &keys).is_ok());
        assert!(verified_manifest(bytes, by(&next).as_bytes(), &keys).is_ok());
        let stranger = SigningKey::from_bytes(&[3; 32]);
        assert!(verified_manifest(bytes, by(&stranger).as_bytes(), &keys).is_err());
        // No key at all trusts nothing.
        assert!(verified_manifest(bytes, by(&current).as_bytes(), "# none\n").is_err());
        // The shipped list parses.
        assert!(!trusted_keys(PUBLIC_KEY).unwrap().is_empty());
    }

    /// Talks to GitHub: run by hand (`cargo test -p mosaic-app -- --ignored`) after changing the
    /// download code, to see the published release found and its signed manifest verified.
    #[test]
    #[ignore]
    fn finds_and_verifies_the_published_release() {
        let (manifest, url) = tauri::async_runtime::block_on(latest())
            .unwrap()
            .expect("a published release");
        assert!(parse_version(&manifest.version) >= parse_version("0.20.0"));
        assert!(url.ends_with(&manifest.archive), "{url}");
    }

    fn manifest(version: &str, notes: &[&str]) -> Manifest {
        Manifest {
            version: version.into(),
            bundle_id: String::new(),
            minimum_macos: "12.0".into(),
            architectures: vec![],
            archive: String::new(),
            sha256: String::new(),
            size: 1,
            date: format!("date-{version}"),
            notes: notes.iter().map(|n| n.to_string()).collect(),
        }
    }

    #[test]
    fn update_lists_every_skipped_version_newest_first() {
        // Installed 0.26.0; 0.27.0, 0.28.0 and 0.29.0 were all skipped. 0.10.0 sorts after 0.9.0.
        let found = vec![
            manifest("0.27.0", &["a"]),
            manifest("0.29.0", &["c"]),
            manifest("0.28.0", &["b"]),
            manifest("0.26.0", &["installed"]),
            manifest("0.9.0", &["old"]),
        ];
        let releases = releases_since(found, parse_version("0.26.0"));
        let versions: Vec<_> = releases.iter().map(|r| r.version.as_str()).collect();
        assert_eq!(versions, ["0.29.0", "0.28.0", "0.27.0"]);
        assert_eq!(releases[1].notes, ["b"]);
        assert_eq!(releases[1].date, "date-0.28.0");
        assert!(releases_since(vec![manifest("0.26.0", &[])], parse_version("0.26.0")).is_empty());
    }

    fn signed_release(
        signer: &SigningKey,
        version: &str,
        files: &mut std::collections::HashMap<String, Vec<u8>>,
    ) -> GithubRelease {
        let tag = format!("v{version}");
        let names = [
            format!("Mosaic-{version}-universal.tar.gz"),
            format!("Mosaic-{version}-universal.dmg"),
            "manifest.json".to_string(),
            "manifest.sig".to_string(),
            "SHA256SUMS".to_string(),
        ];
        let url = |name: &str| format!("https://github.com/{REPO}/releases/download/{tag}/{name}");
        let manifest = format!(
            r#"{{"version":"{version}","bundle_id":"{}","minimum_macos":"12.0","architectures":["arm64","x86_64"],"archive":"Mosaic-{version}-universal.tar.gz","sha256":"{}","size":100,"date":"2026-12-01","notes":[]}}"#,
            mosaic_core::settings::APP_ID,
            "0".repeat(64)
        );
        let signature = base64::engine::general_purpose::STANDARD
            .encode(signer.sign(manifest.as_bytes()).to_bytes());
        files.insert(url("manifest.json"), manifest.into_bytes());
        files.insert(url("manifest.sig"), signature.into_bytes());
        GithubRelease {
            tag_name: tag.clone(),
            draft: false,
            prerelease: false,
            assets: names
                .iter()
                .map(|name| Asset {
                    name: name.clone(),
                    browser_download_url: url(name),
                })
                .collect(),
        }
    }

    #[test]
    fn a_newer_release_that_does_not_verify_falls_back_to_the_newest_that_does() {
        let (trusted, stranger) = (
            SigningKey::from_bytes(&[7; 32]),
            SigningKey::from_bytes(&[3; 32]),
        );
        let keys: String = trusted
            .verifying_key()
            .to_bytes()
            .iter()
            .map(|v| format!("{v:02x}"))
            .collect();
        let mut files = std::collections::HashMap::new();
        let releases = vec![
            signed_release(&trusted, "1.0.0", &mut files),
            signed_release(&stranger, "1.1.0", &mut files),
        ];
        let only_bad = vec![signed_release(&stranger, "1.1.0", &mut files)];
        let select = |releases: Vec<GithubRelease>| {
            let files = files.clone();
            tauri::async_runtime::block_on(select_signed(
                releases,
                None,
                &keys,
                move |url: String| {
                    let found = files.get(&url).cloned().ok_or(format!("404 {url}"));
                    async move { found }
                },
                || Ok("15.1".to_string()),
            ))
        };
        let found = select(releases).unwrap();
        let versions: Vec<_> = found.iter().map(|(m, _)| m.version.as_str()).collect();
        assert_eq!(versions, ["1.0.0"]);
        assert!(
            found[0]
                .1
                .ends_with("/v1.0.0/Mosaic-1.0.0-universal.tar.gz")
        );
        // With nothing that verifies, the newest release's error is reported.
        assert!(
            select(only_bad)
                .unwrap_err()
                .contains("signature verification failed")
        );
    }

    #[test]
    fn the_installed_copy_must_match_the_verified_download() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let app = dir.path().join("Mosaic.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).unwrap();
        std::fs::write(app.join("Contents/Info.plist"), "plist").unwrap();
        let exe = app.join("Contents/MacOS/mosaic-app");
        std::fs::write(&exe, "binary").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink("MacOS/mosaic-app", app.join("Contents/link")).unwrap();
        let verified = tree_digest(&app).unwrap();
        // A faithful copy (what ditto makes at restart) matches.
        let copy = dir.path().join("Copy.app");
        assert!(
            Command::new("cp")
                .arg("-a")
                .arg(&app)
                .arg(&copy)
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(tree_digest(&copy).unwrap(), verified);
        // Any change made while the download waited in the temporary folder does not.
        std::fs::write(&exe, "replaced").unwrap();
        assert_ne!(tree_digest(&app).unwrap(), verified);
        std::fs::write(&exe, "binary").unwrap();
        assert_eq!(tree_digest(&app).unwrap(), verified);
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_ne!(tree_digest(&app).unwrap(), verified);
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(app.join("Contents/MacOS/extra"), "").unwrap();
        assert_ne!(tree_digest(&app).unwrap(), verified);
        std::fs::remove_file(app.join("Contents/MacOS/extra")).unwrap();
        std::fs::remove_file(app.join("Contents/link")).unwrap();
        std::os::unix::fs::symlink("/tmp/elsewhere", app.join("Contents/link")).unwrap();
        assert_ne!(tree_digest(&app).unwrap(), verified);
    }

    #[test]
    fn refuses_archive_escape_and_non_universal_executables() {
        assert!(safe_archive(
            "Mosaic.app/\nMosaic.app/Contents/Info.plist\n"
        ));
        assert!(!safe_archive("Mosaic.app/../../vault\n"));
        assert!(!safe_archive("/Applications/Mosaic.app"));
        assert!(!universal_macho(&[0; 40]));
        assert!(!safe_archive(""));
    }
}
