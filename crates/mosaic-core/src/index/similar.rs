//! "Similar notes" without embeddings: notes related to a note, ranked from what the index already
//! holds — links either way, co-citation (both linked from the same note), shared link targets,
//! links of links, shared tags weighted by rarity, the same folder, and distinctive shared words
//! (TF-IDF over the full-text index).

use super::{Index, is_url, sql_err};
use crate::error::Result;
use crate::kind::FileKind;
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

/// A note related to another one, with the reasons it was ranked.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct SimilarNote {
    pub path: String,
    pub title: String,
    /// Higher is more related; only meaningful to compare results of one call.
    pub score: f64,
    /// The note's first line of text (headings and list marks trimmed), at most 160 characters.
    pub excerpt: String,
    /// Whether the two notes already link to each other, either way.
    pub linked: bool,
    /// Why it was ranked, strongest signal first, e.g. "tags: #biology", "both linked from Index".
    pub reasons: Vec<String>,
}

static LINKS_AND_TAGS: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"!?\[\[[^\]]*\]\]|\]\([^)]*\)|(^|\s)#[\w/-]+").expect("valid pattern")
});

/// Results a call may ask for.
pub const MAX_SIMILAR: usize = 100;
/// Distinctive words of the note compared with other notes.
const TERMS: usize = 12;
/// Notes named in one reason.
const NAMED: usize = 3;

#[derive(Default)]
struct Candidate {
    links_out: bool,
    links_in: bool,
    tags: Vec<String>,
    tag_score: f64,
    cited_by: Vec<String>,
    cocitation: f64,
    both_link_to: Vec<String>,
    coupling: f64,
    via: Vec<String>,
    same_folder: bool,
    words: Vec<(f64, String)>,
    word_score: f64,
}

impl Candidate {
    fn score(&self) -> f64 {
        let linked = if self.links_in || self.links_out {
            2.0
        } else {
            0.0
        };
        let via = (0.5 * self.via.len() as f64).min(1.5);
        let folder = if self.same_folder { 0.5 } else { 0.0 };
        linked + self.tag_score + self.cocitation + self.coupling + via + folder + self.word_score
    }

    fn reasons(&self, title: &dyn Fn(&str) -> String) -> Vec<String> {
        let names = |paths: &[String]| {
            let mut list: Vec<String> = paths.iter().take(NAMED).map(|p| title(p)).collect();
            if paths.len() > NAMED {
                list.push(format!("{} more", paths.len() - NAMED));
            }
            list.join(", ")
        };
        let mut out = Vec::new();
        match (self.links_out, self.links_in) {
            (true, true) => out.push("linked both ways".to_string()),
            (true, false) => out.push("linked from this note".to_string()),
            (false, true) => out.push("links to this note".to_string()),
            (false, false) => {}
        }
        if !self.tags.is_empty() {
            let tags: Vec<String> = self.tags.iter().map(|t| format!("#{t}")).collect();
            out.push(format!("tags: {}", tags.join(", ")));
        }
        if !self.cited_by.is_empty() {
            out.push(format!("both linked from {}", names(&self.cited_by)));
        }
        if !self.both_link_to.is_empty() {
            out.push(format!("both link to {}", names(&self.both_link_to)));
        }
        if !self.via.is_empty() {
            out.push(format!("linked through {}", names(&self.via)));
        }
        if !self.words.is_empty() {
            let mut words = self.words.clone();
            words.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            let words: Vec<String> = words.into_iter().take(5).map(|(_, w)| w).collect();
            out.push(format!("shared words: {}", words.join(", ")));
        }
        if self.same_folder {
            out.push("same folder".to_string());
        }
        out
    }
}

/// Words of a text as the full-text index folds them: lower case, without diacritics. Only words
/// of three letters or more that aren't numbers.
fn words(text: &str) -> HashMap<String, usize> {
    let mut out = HashMap::new();
    for raw in text.split(|c: char| !c.is_alphanumeric()) {
        if raw.chars().count() < 3 || raw.chars().all(|c| c.is_numeric()) {
            continue;
        }
        let word: String = raw
            .nfd()
            .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
            .flat_map(char::to_lowercase)
            .collect();
        *out.entry(word).or_insert(0) += 1;
    }
    out
}

fn folder(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(f, _)| f)
}

/// A note's first line of text, for a reader to judge what it is about.
fn excerpt(body: &str, title: &str) -> String {
    // A line of only tags (`#biology #cells`) says little; a heading (`# Title`) is text.
    let only_tags = |l: &str| {
        l.split_whitespace().all(|w| {
            w.strip_prefix('#')
                .is_some_and(|t| t.starts_with(|c: char| c.is_alphanumeric()))
        })
    };
    let line = body
        .lines()
        .filter(|l| !only_tags(l))
        .map(|l| {
            l.trim()
                .trim_start_matches(['#', '>', '-', '*', '+'])
                .trim()
        })
        .find(|l| !l.is_empty() && !l.eq_ignore_ascii_case(title) && *l != "---")
        .unwrap_or("");
    let mut out: String = line.chars().take(160).collect();
    if line.chars().count() > 160 {
        out.push('…');
    }
    out
}

impl Index {
    /// Notes related to `path`, best first (at most `limit`, up to [`MAX_SIMILAR`]). Only notes
    /// `sees` allows are ranked or named in reasons, and only what they link counts.
    pub fn similar_notes(
        &self,
        path: &str,
        limit: usize,
        sees: impl Fn(&str) -> bool,
    ) -> Result<Vec<SimilarNote>> {
        let limit = limit.clamp(1, MAX_SIMILAR);
        let mut titles: HashMap<String, String> = HashMap::new();
        let mut notes: HashSet<String> = HashSet::new();
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT path, title FROM files")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                .map_err(sql_err)?;
            for row in rows {
                let (p, title) = row.map_err(sql_err)?;
                if !sees(&p) {
                    continue;
                }
                if FileKind::of(Path::new(&p)) == FileKind::Markdown {
                    notes.insert(p.clone());
                }
                titles.insert(p, title);
            }
        }
        if !titles.contains_key(path) {
            return Ok(Vec::new());
        }
        let title_of = |p: &str| {
            titles
                .get(p)
                .cloned()
                .unwrap_or_else(|| crate::links::file_name(p).to_string())
        };
        let mut found: HashMap<String, Candidate> = HashMap::new();
        // The candidate entry for a note other than this one (a closure can't lend `found` out).
        macro_rules! cand {
            ($c:expr) => {
                if $c != path && notes.contains($c) {
                    Some(found.entry($c.to_string()).or_default())
                } else {
                    None
                }
            };
        }

        // Links, resolved, between files `sees` allows.
        let files = self.file_set()?;
        let mut out: HashMap<String, BTreeSet<String>> = HashMap::new();
        let mut inn: HashMap<String, BTreeSet<String>> = HashMap::new();
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT src, target, markdown FROM links")
                .map_err(sql_err)?;
            let rows = stmt
                .query_map([], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, bool>(2)?,
                    ))
                })
                .map_err(sql_err)?;
            for row in rows {
                let (src, target, markdown) = row.map_err(sql_err)?;
                let target = target.trim();
                if !titles.contains_key(&src) || target.is_empty() || (markdown && is_url(target)) {
                    continue;
                }
                let Some(to) = files.resolve(target, Some(&src), markdown) else {
                    continue;
                };
                if to == src || !titles.contains_key(&to) {
                    continue;
                }
                out.entry(src.clone()).or_default().insert(to.clone());
                inn.entry(to).or_default().insert(src);
            }
        }
        let none = BTreeSet::new();
        let out_of = |p: &str| out.get(p).unwrap_or(&none);
        let in_of = |p: &str| inn.get(p).unwrap_or(&none);
        for c in out_of(path) {
            if let Some(x) = cand!(c.as_str()) {
                x.links_out = true;
            }
        }
        for c in in_of(path) {
            if let Some(x) = cand!(c.as_str()) {
                x.links_in = true;
            }
        }
        // Co-citation: another note links to both.
        for s in in_of(path) {
            let weight = 1.5 / (2.0 + out_of(s).len() as f64).ln();
            for c in out_of(s) {
                if c == s {
                    continue;
                }
                if let Some(x) = cand!(c.as_str()) {
                    x.cocitation += weight;
                    x.cited_by.push(s.clone());
                }
            }
        }
        // Coupling: both link to the same file (a note, a PDF…).
        for t in out_of(path) {
            let weight = 1.5 / (2.0 + in_of(t).len() as f64).ln();
            for c in in_of(t) {
                if let Some(x) = cand!(c.as_str()) {
                    x.coupling += weight;
                    x.both_link_to.push(t.clone());
                }
            }
        }
        // Links of links: this note → X → candidate, or candidate → X → this note.
        for x_path in out_of(path) {
            for c in out_of(x_path) {
                if c != x_path
                    && let Some(x) = cand!(c.as_str())
                {
                    x.via.push(x_path.clone());
                }
            }
        }
        for x_path in in_of(path) {
            for c in in_of(x_path) {
                if c != x_path
                    && let Some(x) = cand!(c.as_str())
                    && !x.via.contains(x_path)
                {
                    x.via.push(x_path.clone());
                }
            }
        }

        // Tags, weighted by how rare they are.
        let total = notes.len().max(1) as f64;
        {
            let mut stmt = self
                .conn
                .prepare_cached("SELECT DISTINCT key FROM tags WHERE path = ?1")
                .map_err(sql_err)?;
            let keys: Vec<String> = stmt
                .query_map([path], |r| r.get(0))
                .map_err(sql_err)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_err)?;
            let mut with = self
                .conn
                .prepare_cached("SELECT path, MIN(tag) FROM tags WHERE key = ?1 GROUP BY path")
                .map_err(sql_err)?;
            for key in keys {
                let tagged: Vec<(String, String)> = with
                    .query_map([&key], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(sql_err)?
                    .collect::<std::result::Result<_, _>>()
                    .map_err(sql_err)?;
                let df = tagged
                    .iter()
                    .filter(|(p, _)| notes.contains(p))
                    .count()
                    .max(1);
                let weight = 2.5 * (1.0 + total / df as f64).ln() / (1.0 + total).ln();
                for (p, tag) in tagged {
                    if let Some(x) = cand!(p.as_str()) {
                        x.tag_score += weight;
                        x.tags.push(tag);
                    }
                }
            }
        }

        // Same folder (not the vault's root, where everything is).
        let here = folder(path);
        if !here.is_empty() {
            for n in &notes {
                if folder(n) == here
                    && let Some(x) = cand!(n.as_str())
                {
                    x.same_folder = true;
                }
            }
        }

        // Distinctive words: the note's words that few other files use (TF-IDF over the index).
        self.shared_words(path, &mut found, &notes, &sees)?;

        let mut ranked: Vec<(f64, String, Candidate)> = found
            .into_iter()
            .map(|(p, c)| (c.score(), p, c))
            .filter(|(s, _, _)| *s > 0.0)
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        ranked.truncate(limit);
        let mut body = self
            .conn
            .prepare_cached(
                "SELECT fts.body FROM fts JOIN fts_paths p ON p.rowid = fts.rowid WHERE p.path = ?1",
            )
            .map_err(sql_err)?;
        let mut result = Vec::with_capacity(ranked.len());
        for (score, p, c) in ranked {
            let text: String = body
                .query_row([&p], |r| r.get(0))
                .optional()
                .map_err(sql_err)?
                .unwrap_or_default();
            let title = title_of(&p);
            result.push(SimilarNote {
                excerpt: excerpt(&text, &title),
                linked: c.links_in || c.links_out,
                reasons: c.reasons(&|q: &str| title_of(q)),
                score: (score * 1000.0).round() / 1000.0,
                title,
                path: p,
            });
        }
        Ok(result)
    }

    fn shared_words(
        &self,
        path: &str,
        found: &mut HashMap<String, Candidate>,
        notes: &HashSet<String>,
        sees: &impl Fn(&str) -> bool,
    ) -> Result<()> {
        let text: Option<String> = self
            .conn
            .query_row(
                "SELECT fts.body FROM fts JOIN fts_paths p ON p.rowid = fts.rowid WHERE p.path = ?1",
                [path],
                |r| r.get(0),
            )
            .optional()
            .map_err(sql_err)?;
        let Some(text) = text else { return Ok(()) };
        // Links and tags already count as links and tags: their words aren't counted again.
        let text = LINKS_AND_TAGS.replace_all(&text, " ");
        let docs: i64 = self
            .conn
            .query_row("SELECT count(*) FROM fts_paths", [], |r| r.get(0))
            .map_err(sql_err)?;
        let docs = docs.max(1) as f64;
        let mut df_of = self
            .conn
            .prepare_cached("SELECT doc FROM fts_vocab WHERE term = ?1")
            .map_err(sql_err)?;
        let common = (docs * 0.5).max(2.0);
        let mut terms: Vec<(f64, f64, String)> = Vec::new();
        for (word, tf) in words(&text) {
            let df: i64 = df_of
                .query_row([&word], |r| r.get(0))
                .optional()
                .map_err(sql_err)?
                .unwrap_or(0);
            // Used by this note alone, or by most files: says nothing about a relation.
            if df < 2 || df as f64 > common {
                continue;
            }
            let idf = ((docs - df as f64 + 0.5) / (df as f64 + 0.5) + 1.0).ln();
            terms.push(((1.0 + (tf as f64).ln()) * idf, idf, word));
        }
        terms.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.2.cmp(&b.2)));
        terms.truncate(TERMS);
        let all: f64 = terms.iter().map(|t| t.1).sum();
        if all <= 0.0 {
            return Ok(());
        }
        let mut with = self
            .conn
            .prepare_cached(
                "SELECT p.path FROM fts JOIN fts_paths p ON p.rowid = fts.rowid WHERE fts MATCH ?1",
            )
            .map_err(sql_err)?;
        for (_, idf, word) in terms {
            let paths: Vec<String> = with
                .query_map(params![format!("\"{}\"", word.replace('"', ""))], |r| {
                    r.get(0)
                })
                .map_err(sql_err)?
                .collect::<std::result::Result<_, _>>()
                .map_err(sql_err)?;
            for p in paths {
                if p == path || !notes.contains(&p) || !sees(&p) {
                    continue;
                }
                let x = found.entry(p).or_default();
                x.word_score += 3.0 * idf / all;
                x.words.push((idf, word.clone()));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::vault_with;
    use super::*;

    fn similar(idx: &Index, path: &str) -> Vec<SimilarNote> {
        idx.similar_notes(path, 10, |_| true).unwrap()
    }

    fn rank(idx: &Index, path: &str) -> Vec<String> {
        similar(idx, path).into_iter().map(|s| s.path).collect()
    }

    #[test]
    fn rare_shared_tags_rank_above_common_ones() {
        let (_d, idx) = vault_with(&[
            ("A.md", "#common #rare\nAlpha"),
            ("B.md", "#rare\nBeta"),
            ("C.md", "#common\nGamma"),
            ("D.md", "#common\nDelta"),
            ("E.md", "#common\nEpsilon"),
            ("F.md", "nothing shared"),
        ]);
        let found = similar(&idx, "A.md");
        assert_eq!(found[0].path, "B.md");
        assert_eq!(found[0].reasons, vec!["tags: #rare"]);
        assert!(!found[0].linked);
        assert!(found.iter().all(|s| s.path != "F.md" && s.path != "A.md"));
    }

    #[test]
    fn co_citation_coupling_and_links_of_links() {
        let (_d, idx) = vault_with(&[
            ("Topic.md", "See [[Source]]."),
            ("Index.md", "[[Topic]] and [[Cocited]]"),
            ("Cocited.md", "Something else."),
            ("Coupled.md", "Also cites [[Source]]."),
            ("Source.md", "Leads to [[Further]]."),
            ("Further.md", "End."),
            ("Unrelated.md", "Nothing."),
        ]);
        let found = similar(&idx, "Topic.md");
        let get = |p: &str| found.iter().find(|s| s.path == p).unwrap();
        assert!(get("Source.md").linked);
        assert_eq!(get("Source.md").reasons[0], "linked from this note");
        assert!(get("Index.md").linked);
        assert_eq!(get("Index.md").reasons[0], "links to this note");
        assert!(
            get("Cocited.md")
                .reasons
                .contains(&"both linked from Index".to_string()),
            "{:?}",
            get("Cocited.md")
        );
        assert!(
            get("Coupled.md")
                .reasons
                .contains(&"both link to Source".to_string())
        );
        assert!(
            get("Further.md")
                .reasons
                .contains(&"linked through Source".to_string())
        );
        assert!(found.iter().all(|s| s.path != "Unrelated.md"));
    }

    #[test]
    fn distinctive_shared_words_count_common_ones_dont() {
        let mut files = vec![
            (
                "Photosynthesis.md".to_string(),
                "# Photosynthesis\nChlorophyll absorbs light; chloroplasts make glucose. The the the.".to_string(),
            ),
            (
                "Leaves.md".to_string(),
                "Leaves are green because of chlorophyll in chloroplasts. The end.".to_string(),
            ),
            (
                "Cars.md".to_string(),
                "Cars need fuel. The engine burns it.".to_string(),
            ),
        ];
        for i in 0..6 {
            files.push((format!("Filler {i}.md"), format!("The filler note {i}.")));
        }
        let refs: Vec<(&str, &str)> = files
            .iter()
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        let (_d, idx) = vault_with(&refs);
        let found = similar(&idx, "Photosynthesis.md");
        assert_eq!(found[0].path, "Leaves.md");
        let words = found[0]
            .reasons
            .iter()
            .find(|r| r.starts_with("shared words: "))
            .unwrap();
        assert!(
            words.contains("chlorophyll") && words.contains("chloroplasts"),
            "{words}"
        );
        assert!(!words.contains("the"), "{words}");
        // "the" is everywhere: it relates nothing.
        assert!(found.iter().all(|s| s.path != "Cars.md"), "{found:?}");
        // The first line of text, not the heading that repeats the title, nor a line of tags.
        assert_eq!(excerpt("#a #b\n\n## Notes on it\nText", "T"), "Notes on it");
        assert_eq!(
            similar(&idx, "Leaves.md")[0].excerpt,
            "Chlorophyll absorbs light; chloroplasts make glucose. The the the."
        );
    }

    #[test]
    fn same_folder_is_a_weak_signal() {
        let (_d, idx) = vault_with(&[
            ("Papers/A.md", "#x\nOne"),
            ("Papers/B.md", "Two"),
            ("Other/C.md", "#x\nThree"),
            ("Root.md", "Four"),
        ]);
        let order = rank(&idx, "Papers/A.md");
        assert_eq!(order, vec!["Other/C.md", "Papers/B.md"]);
        assert_eq!(similar(&idx, "Papers/A.md")[1].reasons, vec!["same folder"]);
        // At the root, the folder says nothing.
        assert!(rank(&idx, "Root.md").is_empty());
    }

    #[test]
    fn hidden_notes_are_neither_ranked_nor_named() {
        let (_d, idx) = vault_with(&[
            ("Topic.md", "#x text"),
            ("Private/Hub.md", "[[Topic]] [[Cocited]]"),
            ("Cocited.md", "y"),
            ("Private/Tagged.md", "#x"),
        ]);
        let sees = |p: &str| !p.starts_with("Private/");
        let found = idx.similar_notes("Topic.md", 10, sees).unwrap();
        assert!(found.is_empty(), "{found:?}");
        let all = similar(&idx, "Topic.md");
        assert!(all.iter().any(|s| s.path == "Cocited.md"));
        assert!(all.iter().any(|s| s.path == "Private/Tagged.md"));
    }

    #[test]
    fn unknown_notes_and_limits() {
        let (_d, idx) = vault_with(&[("A.md", "#t"), ("B.md", "#t"), ("C.md", "#t")]);
        assert!(similar(&idx, "Nope.md").is_empty());
        assert_eq!(idx.similar_notes("A.md", 1, |_| true).unwrap().len(), 1);
        assert_eq!(idx.similar_notes("A.md", 0, |_| true).unwrap().len(), 1);
    }

    #[test]
    fn words_fold_like_the_index() {
        let w = words("Été ÉTÉ été 2026 ab Café");
        assert_eq!(w.get("ete"), Some(&3));
        assert_eq!(w.get("cafe"), Some(&1));
        assert!(!w.contains_key("2026") && !w.contains_key("ab"));
    }
}
