//! An encrypted backup is written and read as a stream: memory does not grow with the bundle.
//!
//! A test binary of its own, because it counts every allocation of the process. Deriving the key
//! from the passphrase takes one fixed 256 MiB buffer (scrypt, at the age format's work factor)
//! whatever the bundle holds; that single allocation is left out of the count, so that it can't
//! hide a bundle held in memory.
use mosaic_core::backup::{self, BackupOptions, Passphrase};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    fs,
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
};

struct Counting;
static LIVE: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);

/// Larger than anything streaming allocates, smaller than the key derivation's buffer.
const KEY_DERIVATION: usize = 128 << 20;

// SAFETY: every call is forwarded unchanged to the system allocator; the counters only observe.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        if layout.size() < KEY_DERIVATION {
            let live = LIVE.fetch_add(layout.size(), Ordering::Relaxed) + layout.size();
            PEAK.fetch_max(live, Ordering::Relaxed);
        }
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if layout.size() < KEY_DERIVATION {
            LIVE.fetch_sub(layout.size(), Ordering::Relaxed);
        }
        unsafe { System.dealloc(ptr, layout) }
    }
}
#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// The most memory `work` held at once, beyond what was live when it started.
fn peak_of(work: impl FnOnce()) -> usize {
    let before = LIVE.load(Ordering::Relaxed);
    PEAK.store(before, Ordering::Relaxed);
    work();
    PEAK.load(Ordering::Relaxed).saturating_sub(before)
}

const LARGE: usize = 48 << 20;
const BOUND: usize = 8 << 20;

/// Backs up, previews and restores a vault holding one attachment of `bytes`, returning the peak
/// memory of each step.
fn round_trip(root: &Path, bytes: usize) -> [usize; 3] {
    let vault = root.join("vault");
    let support = root.join("support");
    fs::create_dir_all(&vault).unwrap();
    fs::create_dir_all(&support).unwrap();
    fs::write(vault.join("Note.md"), "# Note\n").unwrap();
    {
        use std::io::Write;
        let mut file = fs::File::create(vault.join("Attachment.bin")).unwrap();
        let block: Vec<u8> = (0..65536u32).map(|i| (i * 31 % 251) as u8).collect();
        for _ in 0..bytes / block.len() {
            file.write_all(&block).unwrap();
        }
    }
    let passphrase = Passphrase::new("correct horse battery staple".into());
    let bundle = root.join("vault.mosaic-backup.age");
    let dest = root.join("restored");
    let create = peak_of(|| {
        backup::create_encrypted(
            &vault,
            &bundle,
            &support,
            BackupOptions::default(),
            &passphrase,
        )
        .unwrap();
    });
    assert!(fs::metadata(&bundle).unwrap().len() >= bytes as u64);
    let preview = peak_of(|| {
        assert!(
            backup::preview_encrypted(&bundle, &dest, &passphrase)
                .unwrap()
                .can_restore
        );
    });
    let restore = peak_of(|| {
        backup::restore_encrypted(&bundle, &dest, &support, false, &passphrase).unwrap();
    });
    assert_eq!(
        fs::metadata(dest.join("Attachment.bin")).unwrap().len(),
        bytes as u64
    );
    [create, preview, restore]
}

#[test]
fn encrypting_and_restoring_a_large_bundle_holds_only_a_fraction_of_it_in_memory() {
    let temp = tempfile::tempdir().unwrap();
    let peaks = round_trip(temp.path(), LARGE);
    for (step, peak) in ["create", "preview", "restore"].into_iter().zip(peaks) {
        assert!(
            peak < BOUND,
            "{step}: {peak} bytes at peak for a {LARGE}-byte bundle"
        );
    }
}
