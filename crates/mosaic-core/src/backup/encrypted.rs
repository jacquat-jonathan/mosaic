//! Optional passphrase encryption of a backup bundle.
//!
//! An encrypted bundle is the ordinary directory bundle, written as a tar stream under one
//! `mosaic-backup/` folder and wrapped whole in a single [age](https://age-encryption.org/v1) file
//! with a passphrase (scrypt) recipient. Nothing about the vault (file names, sizes, the manifest)
//! is readable without the passphrase, and the stock tools recover it without Mosaic:
//! `age -d backup.mosaic-backup.age | tar -x`. The cryptography is the `age` crate's; nothing here
//! implements any. Both directions are streams: no bundle is ever held in memory.
//!
//! The passphrase lives in a zeroizing [`Passphrase`], is never logged, stored or put in an error,
//! and no AI tool takes or returns one.
use super::staging::{self, Staging};
use super::{
    BackupOptions, MTIMES, Manifest, RestorePreview, Restored, allowed, bundle_mtimes, canonical,
    create_bundle, invalid, io, open_bundle_file, preview_of, restore_staged, target, validate,
};
use crate::{Error, Result};
use age::secrecy::{ExposeSecret, SecretString, zeroize::Zeroize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{BufReader, BufWriter, Read, Write},
    path::{Component, Path},
};

/// The extension of an encrypted bundle. Detection goes by the file's age header, never by name.
pub const ENCRYPTED_EXTENSION: &str = "mosaic-backup.age";
/// The shortest passphrase a new encrypted bundle accepts, in characters. Length is the only rule.
pub const MIN_PASSPHRASE_CHARS: usize = 12;
/// The first line of every (binary) age file.
const AGE_HEADER: &[u8] = b"age-encryption.org/v1\n";
/// The folder every entry of the tar stream sits under, so unpacking by hand makes one folder.
const TOP: &str = "mosaic-backup";
/// scrypt cost for new bundles, 2^18: what the stock `age` tool uses, about a second of work.
const WORK_FACTOR: u8 = 18;
/// The largest scrypt cost accepted when opening, as in the stock `age` tool: a crafted file can't
/// demand hours of work or gigabytes of memory.
const MAX_WORK_FACTOR: u8 = 22;

pub(super) const WRONG_PASSPHRASE: &str =
    "Wrong passphrase: this encrypted backup can't be opened with it.";
pub(super) const DAMAGED: &str = "This encrypted backup is damaged or incomplete (it failed its integrity check). Nothing was restored.";
pub(super) const NEEDS_PASSPHRASE: &str =
    "This backup is encrypted: it can only be opened with its passphrase.";

/// A backup passphrase: wiped from memory when dropped, and printed by nothing.
pub struct Passphrase(SecretString);

impl Passphrase {
    /// Takes the text over: the given `String`'s own memory is wiped here.
    pub fn new(mut text: String) -> Self {
        let secret = SecretString::from(text.as_str());
        text.zeroize();
        Self(secret)
    }
    /// Reads a passphrase a script supplies (a file, standard input): all of `input`, less one
    /// trailing line break. It is read into a fixed buffer that is wiped afterwards.
    pub fn read_from(mut input: impl Read) -> Result<Self> {
        const LONGEST: usize = 4096;
        // Room for the longest passphrase, its line break (`\r\n` at most) and one byte more,
        // which is how input that goes on is told from input that ends there.
        let mut buf = age::secrecy::zeroize::Zeroizing::new([0u8; LONGEST + 3]);
        let mut len = 0;
        while len < buf.len() {
            match input.read(&mut buf[len..]) {
                Ok(0) => break,
                Ok(n) => len += n,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(io(Path::new("passphrase"), e)),
            }
        }
        let mut text = &buf[..len];
        if let Some(rest) = text.strip_suffix(b"\n") {
            text = rest.strip_suffix(b"\r").unwrap_or(rest);
        }
        // Measured without the line break, which is not part of the passphrase.
        if text.len() > LONGEST {
            return Err(invalid(format!(
                "the passphrase is longer than {LONGEST} bytes"
            )));
        }
        match std::str::from_utf8(text) {
            Ok("") => Err(invalid("the passphrase is empty")),
            Ok(text) => Ok(Self(SecretString::from(text))),
            Err(_) => Err(invalid("the passphrase is not valid UTF-8 text")),
        }
    }
    /// Whether both are the same text (the passphrase typed twice for a new bundle).
    pub fn matches(&self, other: &Passphrase) -> bool {
        self.0.expose_secret() == other.0.expose_secret()
    }
    /// For a new bundle: long enough. A bundle is opened with whatever passphrase sealed it.
    pub fn check_new(&self) -> Result<()> {
        if self.0.expose_secret().chars().count() < MIN_PASSPHRASE_CHARS {
            return Err(invalid(format!(
                "The passphrase is too short: use at least {MIN_PASSPHRASE_CHARS} characters."
            )));
        }
        Ok(())
    }
}

impl std::fmt::Debug for Passphrase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Passphrase(…)")
    }
}

fn damaged() -> Error {
    invalid(DAMAGED)
}

/// Whether `bundle` is an encrypted bundle (one age file) rather than a bundle directory. A file
/// that is not an age file is no bundle at all.
pub fn is_encrypted(bundle: &Path) -> Result<bool> {
    let meta = fs::metadata(bundle).map_err(|e| io(bundle, e))?;
    if meta.is_dir() {
        return Ok(false);
    }
    let mut start = Vec::new();
    if meta.is_file() {
        fs::File::open(bundle)
            .and_then(|file| file.take(AGE_HEADER.len() as u64).read_to_end(&mut start))
            .map_err(|e| io(bundle, e))?;
    }
    if start != AGE_HEADER {
        return Err(invalid(format!(
            "not a Mosaic backup: expected a bundle folder or an encrypted .{ENCRYPTED_EXTENSION} file"
        )));
    }
    Ok(true)
}

/// The passphrase-less entry points refuse an encrypted bundle by saying what it needs.
pub(super) fn refuse_without_passphrase(bundle: &Path) -> Result<()> {
    if fs::metadata(bundle).is_ok_and(|meta| meta.is_file()) && is_encrypted(bundle)? {
        return Err(invalid(NEEDS_PASSPHRASE));
    }
    Ok(())
}

/// Copies `input` to `output`, returning the size and SHA-256 of what passed. A failed read is the
/// encrypted stream failing authentication (or ending early); a failed write is the disk.
fn pump(input: &mut dyn Read, output: &mut dyn Write, to: &Path) -> Result<(u64, String)> {
    let mut digest = Sha256::new();
    let mut count = 0;
    let mut buf = [0u8; 65536];
    loop {
        let n = input.read(&mut buf).map_err(|_| damaged())?;
        if n == 0 {
            break;
        }
        output.write_all(&buf[..n]).map_err(|e| io(to, e))?;
        count += n as u64;
        digest.update(&buf[..n]);
    }
    let sha256 = digest
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    Ok((count, sha256))
}

/// Writes the bundle directory to `output` as a tar stream inside one age file.
fn seal(
    bundle: &Path,
    manifest: &Manifest,
    output: &mut fs::File,
    passphrase: &Passphrase,
    work_factor: u8,
) -> Result<()> {
    let at = Path::new("encrypted backup");
    let mut recipient = age::scrypt::Recipient::new(passphrase.0.clone());
    recipient.set_work_factor(work_factor);
    let encryptor =
        age::Encryptor::with_recipients(std::iter::once(&recipient as &dyn age::Recipient))
            .map_err(|_| invalid("the backup could not be encrypted"))?;
    let writer = encryptor
        .wrap_output(BufWriter::new(output))
        .map_err(|e| io(at, e))?;
    let mut tar = tar::Builder::new(writer);
    let mtimes = bundle_mtimes(bundle);
    let created = chrono::Utc::now().timestamp().max(0) as u64;
    let mut paths = vec!["manifest.json"];
    if bundle.join(MTIMES).is_file() {
        paths.push(MTIMES);
    }
    paths.extend(manifest.files.iter().map(|entry| entry.path.as_str()));
    for path in paths {
        let mut file = open_bundle_file(bundle, path)?;
        let size = file.metadata().map_err(|e| io(bundle, e))?.len();
        let modified = mtimes
            .get(path)
            .and_then(|ms| u64::try_from(*ms / 1000).ok())
            .unwrap_or(created);
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Regular);
        header.set_mode(0o600);
        header.set_size(size);
        header.set_mtime(modified);
        tar.append_data(&mut header, format!("{TOP}/{path}"), &mut file)
            .map_err(|e| io(at, e))?;
    }
    let writer = tar.into_inner().map_err(|e| io(at, e))?;
    let mut buffered = writer.finish().map_err(|e| io(at, e))?;
    buffered.flush().map_err(|e| io(at, e))?;
    Ok(())
}

/// The most the archive reader may take in between two files of a bundle: the 512-byte header,
/// the padding of the file before, and a long name or extended header in front (a path is a few
/// kilobytes at most; a megabyte also covers the extended attributes a hand-made archive can
/// carry). The `tar` crate reads those into memory whole, whatever size they claim.
const MAX_BETWEEN_FILES: u64 = 1024 * 1024;

/// The decrypted stream as the archive reader sees it. While `left` holds an allowance, reads
/// are counted against it, and a read past it fails: the reader is then between two files.
struct Metered<'a, R> {
    input: R,
    left: &'a std::cell::Cell<Option<u64>>,
}

impl<R: Read> Read for Metered<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let Some(left) = self.left.get() else {
            return self.input.read(buf);
        };
        if left == 0 {
            return Err(std::io::Error::other(
                "more than a bundle has between two files",
            ));
        }
        let most = buf.len().min(usize::try_from(left).unwrap_or(usize::MAX));
        let n = self.input.read(&mut buf[..most])?;
        self.left.set(Some(left - n as u64));
        Ok(n)
    }
}

/// Decrypts `file` and hands each of its files to `each` (the path inside the bundle, and the
/// content as a stream), then reads the stream to its authenticated end. A wrong passphrase, a
/// truncated file and a tampered one each fail here, with a message of their own.
fn unseal(
    file: &Path,
    passphrase: &Passphrase,
    mut each: impl FnMut(&str, &mut dyn Read) -> Result<()>,
) -> Result<()> {
    use age::DecryptError;
    let unreadable = |e: std::io::Error| match e.kind() {
        std::io::ErrorKind::UnexpectedEof | std::io::ErrorKind::InvalidData => damaged(),
        _ => io(file, e),
    };
    let input = fs::File::open(file).map_err(|e| io(file, e))?;
    let decryptor = age::Decryptor::new_buffered(BufReader::new(input)).map_err(|e| match e {
        DecryptError::Io(e) => unreadable(e),
        _ => damaged(),
    })?;
    if !decryptor.is_scrypt() {
        return Err(invalid(
            "not a Mosaic backup: this age file isn't encrypted with a passphrase",
        ));
    }
    let mut identity = age::scrypt::Identity::new(passphrase.0.clone());
    identity.set_max_work_factor(MAX_WORK_FACTOR);
    let mut reader = decryptor
        .decrypt(std::iter::once(&identity as &dyn age::Identity))
        .map_err(|e| match e {
            DecryptError::DecryptionFailed
            | DecryptError::KeyDecryptionFailed
            | DecryptError::NoMatchingKeys => invalid(WRONG_PASSPHRASE),
            DecryptError::ExcessiveWork { .. } => invalid(
                "this encrypted backup asks for more key-derivation work than Mosaic accepts",
            ),
            DecryptError::Io(e) => unreadable(e),
            _ => damaged(),
        })?;
    {
        // What the archive reader takes in between one file and the next is what it keeps in
        // memory: a header, and the long name or extended header in front of it.
        let between = std::cell::Cell::new(None);
        let mut archive = tar::Archive::new(Metered {
            input: &mut reader,
            left: &between,
        });
        let mut entries = archive.entries().map_err(|_| damaged())?;
        loop {
            between.set(Some(MAX_BETWEEN_FILES));
            let next = entries.next();
            let over = between.replace(None) == Some(0);
            let mut entry = match next {
                None => break,
                Some(Ok(entry)) => entry,
                Some(Err(_)) if over => {
                    return Err(invalid(
                        "not a Mosaic backup: the encrypted file holds a name or header larger than a bundle ever has",
                    ));
                }
                Some(Err(_)) => return Err(damaged()),
            };
            let kind = entry.header().entry_type();
            if kind.is_dir() {
                continue;
            }
            let path = entry.path().map_err(|_| damaged())?.into_owned();
            let inside = path
                .strip_prefix(TOP)
                .ok()
                .filter(|rest| rest.components().all(|c| matches!(c, Component::Normal(_))))
                .and_then(Path::to_str)
                .filter(|rest| *rest == "manifest.json" || *rest == MTIMES || allowed(rest, true));
            let Some(inside) = inside.filter(|_| kind.is_file()) else {
                return Err(invalid(
                    "not a Mosaic backup: the encrypted file holds something a bundle never does",
                ));
            };
            each(inside, &mut entry)?;
        }
    }
    // The stream's last chunk is what proves nothing was cut off after the archive.
    pump(&mut reader, &mut std::io::sink(), file)?;
    Ok(())
}

/// Reads the encrypted file back and checks every file of the manifest against it, as `create`
/// validates a directory bundle before publishing it.
fn verify(file: &Path, manifest: &Manifest, passphrase: &Passphrase) -> Result<()> {
    let mut expected: BTreeMap<&str, (u64, &str)> = manifest
        .files
        .iter()
        .map(|entry| (entry.path.as_str(), (entry.bytes, entry.sha256.as_str())))
        .collect();
    let mut manifest_seen = false;
    unseal(file, passphrase, |path, content| {
        let (bytes, sha256) = pump(content, &mut std::io::sink(), file)?;
        if path == "manifest.json" {
            manifest_seen = true;
        } else if path != MTIMES && expected.remove(path) != Some((bytes, sha256.as_str())) {
            return Err(invalid(format!("backup checksum mismatch: {path}")));
        }
        Ok(())
    })?;
    if !manifest_seen || !expected.is_empty() {
        return Err(invalid("the encrypted backup is missing files"));
    }
    Ok(())
}

/// Unpacks the encrypted `file` into the new directory `into`, which is then an ordinary bundle.
fn extract(file: &Path, into: &Path, passphrase: &Passphrase) -> Result<()> {
    fs::create_dir(into).map_err(|e| io(into, e))?;
    unseal(file, passphrase, |path, content| {
        let target = into.join(path);
        if let Some(parent) = target.parent() {
            // Never `into` itself: staging that a stopped process removed is not made again.
            staging::create_dirs(into, parent).map_err(|e| io(parent, e))?;
        }
        let mut output = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| match e.kind() {
                std::io::ErrorKind::AlreadyExists => invalid("invalid or duplicate backup path"),
                _ => io(&target, e),
            })?;
        pump(content, &mut output, &target)?;
        Ok(())
    })
}

/// Creates an encrypted bundle: one new file at `destination`, which must end in `.age` (use
/// [`ENCRYPTED_EXTENSION`]). The ordinary bundle is built and validated in a private temporary
/// folder, sealed next to the destination, read back and checked, and only then given its name.
pub fn create_encrypted(
    root: &Path,
    destination: &Path,
    support: &Path,
    options: BackupOptions,
    passphrase: &Passphrase,
) -> Result<Manifest> {
    create_sealed(root, destination, support, options, passphrase, WORK_FACTOR)
}

fn create_sealed(
    root: &Path,
    destination: &Path,
    support: &Path,
    options: BackupOptions,
    passphrase: &Passphrase,
    work_factor: u8,
) -> Result<Manifest> {
    passphrase.check_new()?;
    let source = canonical(root)?;
    let destination = target(destination)?;
    let named = destination
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.len() > ".age".len() && name.ends_with(".age"));
    if !named {
        return Err(invalid(format!(
            "an encrypted backup is one file: name it with the .{ENCRYPTED_EXTENSION} extension"
        )));
    }
    if destination.starts_with(&source) {
        return Err(invalid(
            "backup destination must be outside the source vault",
        ));
    }
    if fs::symlink_metadata(&destination).is_ok() {
        return Err(invalid("backup destination already exists"));
    }
    // The plaintext staging stays on this machine, in the temporary folder: the destination may
    // be a removable or synced disk, where only the sealed file belongs. It is made for its
    // owner alone, since the temporary folder is one everybody shares on some systems.
    let stage = Staging::new(staging::BACKUP_PREFIX, None, true)
        .map_err(|e| io(&std::env::temp_dir(), e))?;
    let bundle = stage.path().join("bundle");
    let mut manifest = create_bundle(root, &bundle, support, options, true)?;
    let parent = destination.parent().unwrap();
    let mut sealed = tempfile::Builder::new()
        .prefix(staging::BACKUP_PREFIX)
        .suffix(".partial")
        .tempfile_in(parent)
        .map_err(|e| io(parent, e))?;
    // An interrupted run takes its unfinished file with it.
    let _unfinished = staging::watch(sealed.path()).map_err(|e| io(parent, e))?;
    seal(
        &bundle,
        &manifest,
        sealed.as_file_mut(),
        passphrase,
        work_factor,
    )?;
    sealed
        .as_file()
        .sync_all()
        .map_err(|e| io(&destination, e))?;
    drop(stage);
    verify(sealed.path(), &manifest, passphrase)?;
    // Never replaces a file created at the destination meanwhile. This completes the backup: a
    // process told to stop has removed the unfinished file before, or leaves the bundle alone.
    let unfinished = sealed.path().to_owned();
    staging::publish(&[&unfinished], true, || {
        sealed
            .persist_noclobber(&destination)
            .map(drop)
            .map_err(|e| io(&destination, e.error))
    })?;
    manifest.encrypted = true;
    Ok(manifest)
}

/// Decrypts `bundle` into a private staging folder beside `destination` (where the restored vault
/// goes anyway) and runs `then` on the ordinary bundle it holds. The staging is removed afterwards,
/// whatever happened.
fn with_decrypted<T>(
    bundle: &Path,
    destination: &Path,
    passphrase: &Passphrase,
    then: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let bundle = canonical(bundle)?;
    if !is_encrypted(&bundle)? {
        return Err(invalid(
            "this backup is not encrypted: it needs no passphrase",
        ));
    }
    let destination = target(destination)?;
    let parent = destination.parent().unwrap();
    // Private: what the passphrase protects lies here unencrypted until the restore ends.
    let stage =
        Staging::new(staging::RESTORE_PREFIX, Some(parent), true).map_err(|e| io(parent, e))?;
    let plain = stage.path().join(TOP);
    extract(&bundle, &plain, passphrase)?;
    then(&plain)
}

/// `preview` for an encrypted bundle: decrypts and validates all of it, and creates nothing that
/// outlasts the call.
pub fn preview_encrypted(
    bundle: &Path,
    destination: &Path,
    passphrase: &Passphrase,
) -> Result<RestorePreview> {
    with_decrypted(bundle, destination, passphrase, |plain| {
        let manifest = validate(plain)?;
        let mut preview = preview_of(plain, manifest, destination)?;
        preview.encrypted = true;
        Ok(preview)
    })
}

/// `restore` for an encrypted bundle. All of it is decrypted, authenticated and validated before
/// the new vault is published; on any failure nothing is left at the destination.
pub fn restore_encrypted(
    bundle: &Path,
    destination: &Path,
    support: &Path,
    include_private_state: bool,
    passphrase: &Passphrase,
) -> Result<Restored> {
    if fs::symlink_metadata(target(destination)?).is_ok() {
        return Err(invalid(
            "Destination already exists; restore never merges or overwrites.",
        ));
    }
    with_decrypted(bundle, destination, passphrase, |plain| {
        restore_staged(
            plain,
            destination,
            support,
            include_private_state,
            || Ok(()),
        )
    })
}

/// [`create_encrypted`] at a low scrypt cost, for tests elsewhere in the crate that need a
/// sealed bundle quickly. `create_encrypted` itself always uses `WORK_FACTOR`.
#[cfg(test)]
pub(crate) fn create_encrypted_quickly(
    root: &Path,
    destination: &Path,
    support: &Path,
    options: BackupOptions,
    passphrase: &Passphrase,
) -> Result<Manifest> {
    create_sealed(root, destination, support, options, passphrase, 10)
}

#[cfg(test)]
mod tests;
