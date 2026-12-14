//! Link resolution. Mirrors `ui/src/links.ts`; keep the two in sync (both are tested against
//! `fixtures/links.json`).
//!
//! It matches Obsidian, except that among several notes with the same name the nearest wins:
//! case-insensitive; `.md` optional for notes; an exact vault path wins, then, among the files whose
//! path ends with the target, the one whose folder is fewest steps from the source note's folder in
//! the folder tree (up to the common ancestor, then down; the root when there is no source), then
//! the shortest path (fewest Unicode scalars), then code point order. A file in the source's own
//! folder is distance 0. Markdown links try the path relative to the source first. Aliases from
//! frontmatter resolve as a last resort.

use std::collections::HashMap;

#[derive(Debug, Default, Clone)]
pub struct FileSet {
    by_lower_path: HashMap<String, String>,
    /// Lower-case file name → paths with that name.
    by_name: HashMap<String, Vec<String>>,
    aliases: HashMap<String, String>,
}

pub fn parent(path: &str) -> &str {
    path.rfind('/').map(|i| &path[..i]).unwrap_or("")
}

pub fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// How names are compared: lower case in NFC, because macOS treats `Plan` and `plan`, and the
/// NFC and NFD spellings of `Café`, as one name (Finder stores NFD, typed links are NFC).
fn fold(s: &str) -> String {
    crate::settings::path_key(s)
}

/// Lookup key for a link target or a path: lower-case (NFC) last segment without `.md`.
pub fn link_key(target: &str) -> String {
    let name = fold(file_name(target));
    name.strip_suffix(".md").map(str::to_string).unwrap_or(name)
}

/// Joins `rel` (which may contain `..` and `.`) onto `dir`; `None` if it climbs above the root.
pub fn join_relative(dir: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = dir.split('/').filter(|s| !s.is_empty()).collect();
    for seg in rel.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            s => parts.push(s),
        }
    }
    Some(parts.join("/"))
}

impl FileSet {
    pub fn new<'a>(
        paths: impl IntoIterator<Item = &'a str>,
        aliases: impl IntoIterator<Item = (&'a str, &'a str)>,
    ) -> Self {
        let mut fs = FileSet::default();
        for p in paths {
            fs.by_lower_path.insert(fold(p), p.to_string());
            fs.by_name
                .entry(fold(file_name(p)))
                .or_default()
                .push(p.to_string());
        }
        for list in fs.by_name.values_mut() {
            // Shortest = fewest Unicode scalars (same count as `[...s].length` in links.ts), ties in
            // code point order (== UTF-8 byte order). Never bytes: that disagrees with the UI.
            list.sort_by(|a, b| {
                a.chars()
                    .count()
                    .cmp(&b.chars().count())
                    .then_with(|| a.cmp(b))
            });
        }
        for (alias, path) in aliases {
            fs.aliases
                .entry(fold(alias))
                .or_insert_with(|| path.to_string());
        }
        fs
    }

    /// The same files and aliases with every path passed through `map`: the vault after a move.
    pub fn mapped(&self, map: impl Fn(&str) -> String) -> FileSet {
        let paths: Vec<String> = self.by_lower_path.values().map(|p| map(p)).collect();
        let aliases: Vec<(&str, String)> = self
            .aliases
            .iter()
            .map(|(a, p)| (a.as_str(), map(p)))
            .collect();
        FileSet::new(
            paths.iter().map(String::as_str),
            aliases.iter().map(|(a, p)| (*a, p.as_str())),
        )
    }

    pub fn contains(&self, path: &str) -> bool {
        self.by_lower_path.contains_key(&fold(path))
    }

    /// An exact vault path, else the files whose path ends with `/name`, nearest to `from_dir`
    /// first (see the module comment). With `legacy`, the old order instead: a file in `from_dir`
    /// first, then the shortest path; links Mosaic writes must read the same under both.
    fn lookup(&self, name: &str, from_dir: &str, legacy: bool) -> Vec<String> {
        if let Some(p) = self.by_lower_path.get(name) {
            return vec![p.clone()];
        }
        let Some(candidates) = self.by_name.get(file_name(name)) else {
            return Vec::new();
        };
        let suffix = format!("/{name}");
        let from_dir = fold(from_dir);
        // `candidates` is already in shortest-path, then code point, order; a stable sort keeps it.
        let mut matches: Vec<(usize, &String)> = candidates
            .iter()
            .filter(|p| fold(p).ends_with(&suffix))
            .map(|p| {
                let dir = fold(parent(p));
                let rank = if legacy {
                    usize::from(dir != from_dir)
                } else {
                    folder_distance(&from_dir, &dir)
                };
                (rank, p)
            })
            .collect();
        matches.sort_by_key(|(rank, _)| *rank);
        matches.into_iter().map(|(_, p)| p.clone()).collect()
    }

    /// Every file `target` could mean, the one it resolves to first; empty when it resolves to
    /// nothing but (perhaps) an alias. More than one only for a name or path suffix that several
    /// files share.
    pub fn matches(&self, target: &str, from: Option<&str>, markdown: bool) -> Vec<String> {
        self.matches_with(target, from, markdown, false).0
    }

    /// The matches, and the key to look up as an alias when there are none.
    fn matches_with(
        &self,
        target: &str,
        from: Option<&str>,
        markdown: bool,
        legacy: bool,
    ) -> (Vec<String>, Option<String>) {
        let from_dir = from.map(parent).unwrap_or("");
        let mut t = target.trim().replace('\\', "/");
        if t.is_empty() {
            return (from.map(str::to_string).into_iter().collect(), None);
        }
        if let Some(stripped) = t.strip_prefix("./") {
            t = stripped.to_string();
        }
        if t.starts_with('/') {
            t = t.trim_start_matches('/').to_string();
        } else if markdown || t.starts_with("../") {
            if let Some(rel) = join_relative(from_dir, &t) {
                let lower = fold(&rel);
                for name in candidates(&lower) {
                    if let Some(p) = self.by_lower_path.get(&name) {
                        return (vec![p.clone()], None);
                    }
                }
            }
            if t.starts_with("../") {
                return (Vec::new(), None);
            }
        }
        let lower = fold(&t);
        for name in candidates(&lower) {
            let found = self.lookup(&name, from_dir, legacy);
            if !found.is_empty() {
                return (found, None);
            }
        }
        (Vec::new(), (!lower.contains('/')).then_some(lower))
    }

    fn resolve_with(
        &self,
        target: &str,
        from: Option<&str>,
        markdown: bool,
        legacy: bool,
    ) -> Option<String> {
        let (found, alias) = self.matches_with(target, from, markdown, legacy);
        match found.into_iter().next() {
            Some(p) => Some(p),
            None => alias.and_then(|a| self.aliases.get(&a).cloned()),
        }
    }

    /// Resolves a link target written in `from` (a vault path), or `None` if unresolved.
    pub fn resolve(&self, target: &str, from: Option<&str>, markdown: bool) -> Option<String> {
        self.resolve_with(target, from, markdown, false)
    }
}

/// Steps between two folders (folded, `/`-separated, "" for the root) in the folder tree: up from
/// `a` to their deepest common ancestor, then down to `b`.
fn folder_distance(a: &str, b: &str) -> usize {
    let a: Vec<&str> = a.split('/').filter(|s| !s.is_empty()).collect();
    let b: Vec<&str> = b.split('/').filter(|s| !s.is_empty()).collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    a.len() - common + b.len() - common
}

fn candidates(lower: &str) -> Vec<String> {
    if lower.ends_with(".md") {
        vec![lower.to_string()]
    } else {
        vec![format!("{lower}.md"), lower.to_string()]
    }
}

/// Link text to write for `path` from `from`: the bare name when it resolves back to `path` both
/// under the nearest-note rule and under the older one (same folder, else shortest path), which
/// Obsidian and earlier Mosaic use; otherwise the vault path.
pub fn wiki_text_for(files: &FileSet, path: &str, from: Option<&str>) -> String {
    let is_note = path.to_lowercase().ends_with(".md");
    let strip = |s: &str| {
        if is_note {
            s[..s.len() - 3].to_string()
        } else {
            s.to_string()
        }
    };
    let short = strip(file_name(path));
    if files.resolve(&short, from, false).as_deref() == Some(path)
        && files.resolve_with(&short, from, false, true).as_deref() == Some(path)
    {
        short
    } else {
        strip(path)
    }
}

/// Whether `text` can be written inside `[[...]]` and read back as the same target: `#`, `^` and `|`
/// there start a heading, block or alias, and brackets end the link.
pub fn wiki_safe(text: &str) -> bool {
    !text.contains(['#', '^', '|', '[', ']'])
}

/// Percent-encodes what would end or change a Markdown link URL (`%`, whitespace, `#`, parentheses,
/// brackets, …). The parser decodes it again; see `parse::percent_decode`.
pub fn encode_url_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if c.is_ascii_control() || c.is_whitespace() || "%#()[]<>\"?^|`\\".contains(c) {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Relative Markdown link URL from `from`'s folder to `path`, with special characters encoded.
pub fn markdown_url_for(path: &str, from: &str) -> String {
    let from_parts: Vec<&str> = parent(from).split('/').filter(|s| !s.is_empty()).collect();
    let to_parts: Vec<&str> = path.split('/').collect();
    let common = from_parts
        .iter()
        .zip(&to_parts)
        .take_while(|(a, b)| a == b)
        .count();
    let mut segs: Vec<String> = vec!["..".to_string(); from_parts.len() - common];
    segs.extend(to_parts[common..].iter().map(|s| s.to_string()));
    segs.iter()
        .map(|s| encode_url_text(s))
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// Cases shared with `ui/src/links.test.ts`.
    fn shared() -> (FileSet, Value) {
        let cases: Value =
            serde_json::from_str(include_str!("../../../fixtures/links.json")).unwrap();
        let files: Vec<&str> = cases["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f.as_str().unwrap())
            .collect();
        let aliases: Vec<(&str, &str)> = cases["aliases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| (a[0].as_str().unwrap(), a[1].as_str().unwrap()))
            .collect();
        (FileSet::new(files, aliases), cases)
    }

    #[test]
    fn resolves_the_shared_cases() {
        let (f, cases) = shared();
        for c in cases["resolve"].as_array().unwrap() {
            let got = f.resolve(
                c["target"].as_str().unwrap(),
                c["from"].as_str(),
                c["markdown"].as_bool().unwrap_or(false),
            );
            assert_eq!(got.as_deref(), c["expected"].as_str(), "{}: {c}", c["why"]);
        }
    }

    #[test]
    fn writes_the_shared_link_texts() {
        let (f, cases) = shared();
        for c in cases["linkText"].as_array().unwrap() {
            let got = wiki_text_for(&f, c["path"].as_str().unwrap(), c["from"].as_str());
            assert_eq!(got, c["expected"].as_str().unwrap(), "{}: {c}", c["why"]);
        }
    }

    #[test]
    fn writes_the_shared_markdown_urls() {
        let (_, cases) = shared();
        for c in cases["markdownUrl"].as_array().unwrap() {
            let got = markdown_url_for(c["path"].as_str().unwrap(), c["from"].as_str().unwrap());
            assert_eq!(got, c["expected"].as_str().unwrap(), "{}: {c}", c["why"]);
            // And the parser reads back what the writer wrote.
            let note = format!("[x]({got})");
            let l = &crate::parse::parse(&note).links;
            assert_eq!(l.len(), 1, "{}: {c}", c["why"]);
            let leaf = c["path"]
                .as_str()
                .unwrap()
                .rsplit_once('/')
                .map_or(c["path"].as_str().unwrap(), |x| x.1);
            assert!(l[0].target.ends_with(leaf), "{}: {c}", c["why"]);
        }
    }

    #[test]
    fn knows_which_names_fit_in_a_wiki_link() {
        let (_, cases) = shared();
        for c in cases["wikiSafe"].as_array().unwrap() {
            assert_eq!(
                wiki_safe(c["text"].as_str().unwrap()),
                c["expected"].as_bool().unwrap(),
                "{}: {c}",
                c["why"]
            );
        }
    }

    #[test]
    fn writes_relative_markdown_urls() {
        assert_eq!(
            markdown_url_for("Ideas.md", "Projects/Mosaic/Plan.md"),
            "../../Ideas.md"
        );
        assert_eq!(
            markdown_url_for("Projects/My Note.md", "Projects/a.md"),
            "My%20Note.md"
        );
    }
}
