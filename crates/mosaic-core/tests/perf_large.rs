//! Whole-vault operations on large vaults (the `large` profile in scripts/performance/fixture.json):
//! what a tree refresh, a save followed by a link lookup, the graph, a query, a tag rename and a
//! find and replace cost at 20,000 and 50,000 notes. Generating and indexing the vault is setup and isn't timed.
//! Run with `scripts/bench.sh`; `scripts/performance/report.mjs core` collects the MOSAIC_PERF lines.

// PERFORMANCE WORKLOAD BEGIN large
use mosaic_core::api::ReplaceSelection;
use mosaic_core::index::Index;
use mosaic_core::replace::ReplaceQuery;
use mosaic_core::{Vault, Workspace};
use serde_json::Value;
use std::time::{Duration, Instant};

fn perf_metric(name: &str, elapsed: Duration) {
    eprintln!(
        "MOSAIC_PERF {}",
        serde_json::json!({"name": name, "unit": "ms", "value": elapsed.as_secs_f64() * 1000.0})
    );
}

fn timed<T>(name: &str, work: impl FnOnce() -> T) -> T {
    let start = Instant::now();
    let out = work();
    perf_metric(name, start.elapsed());
    out
}

/// The `large` profile: note counts and vault shape.
fn profile() -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../scripts/performance/fixture.json")).unwrap();
    fixture["large"].clone()
}

/// `notes` notes in `folders` folders; each links to two others, carries a tag and a tag nested
/// under it, and every `alias_every`th note has a frontmatter alias, so aliases, backlinks, the graph
/// and tag counts have real work to do.
fn write_vault(dir: &std::path::Path, notes: usize, folders: usize, alias_every: usize) {
    for i in 0..notes {
        let folder = dir.join(format!("f{}", i % folders));
        std::fs::create_dir_all(&folder).unwrap();
        let front = if i % alias_every == 0 {
            format!("---\naliases: [Alias {i}]\n---\n")
        } else {
            String::new()
        };
        let body = format!(
            "{front}# Note {i}\n\nSee [[Note {}]] and [[Alias {}]]. #tag{} #tag{}/sub{}\n\n- [ ] task {i}\n",
            (i * 7 + 1) % notes,
            (i / alias_every * alias_every + alias_every) % notes,
            i % 20,
            i % 20,
            i % 7
        );
        std::fs::write(folder.join(format!("Note {i}.md")), body).unwrap();
    }
}

#[test]
#[ignore]
fn bench_large_vault_whole_vault_operations() {
    let profile = profile();
    let folders = profile["folders"].as_u64().unwrap() as usize;
    let alias_every = profile["aliasEvery"].as_u64().unwrap() as usize;
    for notes in profile["notes"].as_array().unwrap() {
        let notes = notes.as_u64().unwrap() as usize;
        let dir = tempfile::tempdir().unwrap();
        write_vault(dir.path(), notes, folders, alias_every);
        let support = tempfile::tempdir().unwrap();
        let ws = Workspace::with_history_file(
            Vault::open(dir.path()).unwrap(),
            Index::open_at(&support.path().join("index.db")).unwrap(),
            &support.path().join("history.db"),
        );
        ws.sync(|_, _| {}).unwrap();

        // A tree refresh: what ui/src/state/vault.ts asks for after every change it can't patch in.
        let entries = timed(&format!("core.list_recursive_{notes}"), || {
            ws.files.list("", true).unwrap()
        });
        assert_eq!(entries.iter().filter(|e| !e.is_dir).count(), notes);
        let aliases = timed(&format!("core.aliases_{notes}"), || ws.aliases().unwrap());
        assert_eq!(aliases.len(), notes.div_ceil(alias_every));
        timed(&format!("core.unfinished_renames_{notes}"), || {
            ws.files.unfinished_renames().unwrap()
        });
        // The Tags pane reloads on every vault revision; a tag counts its nested tags' notes.
        let tags = timed(&format!("core.tags_{notes}"), || ws.tags().unwrap());
        assert_eq!(tags.len(), 20 + 20 * 7);
        assert_eq!(tags[0].count, notes / 20);

        // A save commits a write, so the next link lookup rebuilds the cached link-resolution set.
        let target = "f1/Note 1.md";
        let before = ws.files.read(target).unwrap();
        ws.files
            .write(
                target,
                &format!("{}\nEdited.\n", before.content.unwrap()),
                Some(&before.hash),
            )
            .unwrap();
        let first = timed(&format!("core.backlinks_after_write_{notes}"), || {
            ws.links.backlinks("f0/Note 0.md").unwrap()
        });
        let warm = timed(&format!("core.backlinks_{notes}"), || {
            ws.links.backlinks("f0/Note 0.md").unwrap()
        });
        assert_eq!(first.len(), warm.len());
        assert!(!warm.is_empty());

        let graph = timed(&format!("core.link_graph_{notes}"), || {
            ws.links.graph().unwrap()
        });
        assert!(graph.nodes.len() >= notes);
        let rows = timed(&format!("core.query_{notes}"), || {
            ws.query("tag:tag3 sort:path limit:50").unwrap()
        });
        assert_eq!(rows.rows.len(), 50);

        // Renaming a tag: one pass over the index for the notes that carry it (a twentieth of
        // the vault, with seven nested tags), then only those are read, and then written.
        let preview = timed(&format!("core.tag_rename_preview_{notes}"), || {
            ws.files.preview_tag_rename("tag3", "renamed").unwrap()
        });
        assert_eq!(preview.files.len(), notes / 20);
        assert_eq!(preview.nested.len(), 7);
        let renamed = timed(&format!("core.tag_rename_{notes}"), || {
            ws.files
                .rename_tag("tag3", "renamed", Some(&preview.files))
                .unwrap()
        });
        assert_eq!(renamed.changed.len(), notes / 20);
        assert_eq!(renamed.occurrences, notes / 10);
        assert!(renamed.skipped.is_empty());

        // Find and replace: the preview reads every note for the text (a twentieth carry it),
        // a page at a time as the app asks for it; the replace then writes those notes in the
        // app's batches, as one operation.
        let query = ReplaceQuery {
            find: "#tag5 ".into(),
            replace: "#five ".into(),
            ..Default::default()
        };
        let preview = timed(&format!("core.replace_preview_{notes}"), || {
            ws.files.preview_replace_everywhere(&query).unwrap()
        });
        assert_eq!(preview.files.len(), notes / 20);
        assert_eq!((preview.searched, preview.capped), (notes, false));
        let selections: Vec<ReplaceSelection> = preview
            .files
            .iter()
            .map(|f| ReplaceSelection {
                path: f.path.clone(),
                hash: f.hash.clone(),
                matches: f.matches.iter().map(|m| m.index).collect(),
            })
            .collect();
        let replaced = timed(&format!("core.replace_{notes}"), || {
            let mut operation = None;
            let mut changed = 0;
            for batch in selections.chunks(25) {
                let done = ws.files.replace_in_files(&query, batch, operation).unwrap();
                assert!(done.skipped.is_empty());
                operation = done.operation.or(operation);
                changed += done.changed.len();
            }
            changed
        });
        assert_eq!(replaced, notes / 20);
    }
}
// PERFORMANCE WORKLOAD END large
