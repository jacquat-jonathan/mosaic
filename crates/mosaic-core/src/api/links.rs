//! The `LinkService`: backlinks, similar notes, the link graph, unlinked mentions and outlines.

use super::*;

/// A note that mentions another note's title or alias without linking to it.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct Mention {
    pub source: String,
    /// 1-based line number.
    pub line: usize,
    /// The line, for display.
    pub context: String,
    /// The words as written in the note (e.g. "the plan" for a note called "The Plan").
    pub text: String,
}

/// The mentions of `name` in `text` that aren't already links: (line number, byte offset in the
/// line, matched text). Frontmatter, code and existing links don't count; matches are whole words.
pub fn find_mentions(text: &str, name: &str) -> Vec<(usize, usize, String)> {
    let mask = Regex::new(r"\[\[[^\]]*\]\]|\[[^\]]*\]\([^)]*\)|`[^`]*`|https?://\S+")
        .expect("valid regex");
    let word = Regex::new(&format!(
        r"(?i)(^|[^\p{{L}}\p{{N}}_])({})($|[^\p{{L}}\p{{N}}_])",
        regex::escape(name)
    ))
    .expect("valid regex");
    let mut out = Vec::new();
    let mut in_front = text.starts_with("---\n") || text.starts_with("---\r\n");
    let mut in_code = false;
    for (i, line) in text.lines().enumerate() {
        let t = line.trim();
        if in_front {
            if i > 0 && t == "---" {
                in_front = false;
            }
            continue;
        }
        if t.starts_with("```") {
            in_code = !in_code;
            continue;
        }
        if in_code {
            continue;
        }
        // Blank out links and code, keeping positions, so matches inside them are ignored.
        let masked = mask.replace_all(line, |c: &regex::Captures| " ".repeat(c[0].len()));
        if let Some(m) = word.captures(&masked) {
            let g = m.get(2).expect("group 2");
            out.push((i + 1, g.start(), line[g.start()..g.end()].to_string()));
        }
    }
    out
}

impl LinkService {
    pub fn backlinks(&self, path: &str) -> Result<Vec<Backlink>> {
        self.check_read(path)?;
        let visibility = self.visibility()?;
        let mut list = self.reading().backlinks(&self.vault.spelled(path)?)?;
        list.retain(|b| visibility.sees(&b.source));
        Ok(list)
    }

    /// Notes related to `path` (shared tags, links, co-citation, links of links, folder and
    /// distinctive words), best first. Notes hidden from agents are neither ranked nor named.
    pub fn similar_notes(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<Vec<crate::index::SimilarNote>> {
        self.check_read(path)?;
        let visibility = self.visibility()?;
        let path = self.vault.spelled(path)?;
        // A note that doesn't exist is an error, not a note with nothing similar.
        if self.vault.stat(&path)?.is_dir {
            return Err(crate::Error::Invalid(format!(
                "{path} is a folder, not a note"
            )));
        }
        self.reading()
            .similar_notes(&path, limit, |p| visibility.sees(p))
    }

    /// Every note and the links between notes, for the graph view. Notes hidden from agents are left
    /// out, and so is a missing note only they link to.
    pub fn graph(&self) -> Result<LinkGraph> {
        let visibility = self.visibility()?;
        let mut graph = self.reading().link_graph()?;
        let missing: std::collections::HashSet<String> = graph
            .nodes
            .iter()
            .filter(|n| n.missing)
            .map(|n| n.id.clone())
            .collect();
        graph.edges.retain(|e| {
            visibility.sees(&e.source)
                && (missing.contains(&e.target) || visibility.sees(&e.target))
        });
        let linked: std::collections::HashSet<&str> =
            graph.edges.iter().map(|e| e.target.as_str()).collect();
        graph.nodes.retain(|n| match &n.path {
            Some(path) => visibility.sees(path),
            None => linked.contains(n.id.as_str()),
        });
        Ok(graph)
    }
}

impl LinkService {
    /// Notes that mention `path`'s title or aliases without linking to it (at most `limit` notes).
    pub fn unlinked_mentions(&self, path: &str, limit: usize) -> Result<Vec<Mention>> {
        // Checked as typed first: a refusal never names the on-disk spelling of a hidden note.
        self.check_read(path)?;
        let norm = self.vault.spelled(path)?;
        self.check_read(&norm)?;
        let name = crate::links::file_name(&norm);
        let mut names = vec![name.strip_suffix(".md").unwrap_or(name).to_string()];
        if let Some(text) = self.text_of(&norm).map(|(t, _)| t) {
            names.extend(parse::parse(&text).aliases);
        }
        names.retain(|n| n.chars().count() >= 3);
        let linking: BTreeSet<String> = self
            .backlinks(&norm)?
            .into_iter()
            .map(|b| b.source)
            .collect();
        let visibility = self.visibility()?;
        let mut out = Vec::new();
        let mut seen = BTreeSet::new();
        for n in &names {
            // The index narrows it down; each candidate is then checked line by line.
            let hits = self
                .reading()
                .search(&format!("\"{}\"", n.replace('"', " ")), 200)?;
            for h in hits {
                if out.len() >= limit {
                    break;
                }
                if h.path == norm
                    || linking.contains(&h.path)
                    || !h.path.to_lowercase().ends_with(".md")
                    || !visibility.sees(&h.path)
                    || !seen.insert(h.path.clone())
                {
                    continue;
                }
                let Some((text, _)) = self.text_of(&h.path) else {
                    continue;
                };
                let lines: Vec<&str> = text.lines().collect();
                for (line, _, matched) in find_mentions(&text, n).into_iter().take(3) {
                    out.push(Mention {
                        source: h.path.clone(),
                        line,
                        context: lines[line - 1].trim().to_string(),
                        text: matched,
                    });
                }
            }
        }
        Ok(out)
    }

    /// Turns one unlinked mention into a link to `target`: the first unlinked occurrence of `text`
    /// on `line` of `source` becomes `[[Target]]`, or `[[Target|text]]` when the words differ.
    pub fn link_mention(
        &self,
        source: &str,
        line: usize,
        text: &str,
        target: &str,
    ) -> Result<Written> {
        // A hidden target reads as missing, so linking can't confirm that it exists.
        self.check_read(target)?;
        let file = self.files.read(source)?;
        let content = file
            .content
            .ok_or_else(|| Error::NotText(source.to_string()))?;
        let found = find_mentions(&content, text)
            .into_iter()
            .find(|(l, _, _)| *l == line);
        let Some((_, at, matched)) = found else {
            return Err(Error::Invalid(format!(
                "“{text}” isn't on line {line} of {source} any more"
            )));
        };
        let files = self.reading().file_set()?;
        let target = normalize(target)?;
        let link_text = wiki_text_for(&files, &target, Some(&file.path));
        let link = if !wiki_safe(&link_text) {
            // `#`, `^`, `|` or brackets in the name can't be written in `[[...]]`.
            let label = matched.replace(['[', ']'], "");
            format!("[{label}]({})", markdown_url_for(&target, &file.path))
        } else if link_text == matched {
            format!("[[{matched}]]")
        } else {
            format!("[[{link_text}|{matched}]]")
        };
        // Replace exactly that occurrence: the line's start plus the match's offset in it.
        let start: usize = content
            .split_inclusive('\n')
            .take(line - 1)
            .map(str::len)
            .sum::<usize>()
            + at;
        let mut out = content.clone();
        out.replace_range(start..start + matched.len(), &link);
        self.files.write(&file.path, &out, Some(&file.hash))
    }

    /// Cheap structural overview of a file — what an AI should read before deciding to load it all.
    pub fn outline(&self, path: &str) -> Result<Outline> {
        self.check_read(path)?;
        let file = self.vault.read(path)?;
        let (title, fm, aliases, tags, headings) = match (&file.content, file.kind) {
            (Some(text), FileKind::Markdown) => {
                let p = parse::parse(text);
                (
                    parse::title(&p, &file.path),
                    p.frontmatter,
                    p.aliases,
                    p.tags,
                    p.headings,
                )
            }
            _ => (
                crate::links::file_name(&file.path).to_string(),
                None,
                vec![],
                vec![],
                vec![],
            ),
        };
        let visibility = self.visibility()?;
        let index = self.reading();
        let mut backlinks = index.backlinks(&file.path)?;
        backlinks.retain(|b| visibility.sees(&b.source));
        // A link into a hidden folder reads as one to a note that doesn't exist.
        let mut links = index.outlinks(&file.path)?;
        for l in &mut links {
            if l.resolved.as_deref().is_some_and(|p| !visibility.sees(p)) {
                l.resolved = None;
            }
        }
        Ok(Outline {
            links,
            backlinks,
            path: file.path,
            kind: file.kind,
            size: file.size,
            hash: file.hash,
            title,
            frontmatter: fm,
            aliases,
            tags,
            headings,
        })
    }
}
