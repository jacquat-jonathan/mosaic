//! Renaming a tag in a note's text. What counts as a tag is `crate::parse`'s decision: inline
//! `#tags` are rewritten at the ranges the parser reports, and frontmatter `tags`/`tag` values the
//! parser reads are rewritten in place, keeping the YAML's style. Every rewrite is parsed again and
//! refused unless the note's tags are exactly the renamed ones and nothing else moved.

use crate::kind::FileKind;
use crate::parse;
use std::collections::HashMap;

/// A tag as someone typed it, without the `#` it may be written with.
pub fn normalize(tag: &str) -> String {
    tag.trim().trim_start_matches('#').trim().to_string()
}

/// Whether `tag` can be written as an inline `#tag` (the parser reads it back whole) and every
/// part between its slashes has something in it.
pub fn is_valid(tag: &str) -> bool {
    !tag.split('/').any(str::is_empty) && parse::tags_in(&format!("#{tag}")) == [tag]
}

/// How tags are compared: ignoring case, as the index does.
pub fn key(tag: &str) -> String {
    tag.to_lowercase()
}

/// Whether the tag with key `key` is the tag with key `root` or nested under it.
pub fn is_under(key: &str, root: &str) -> bool {
    key.strip_prefix(root)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

/// One rename: the tag `from` (compared by key) and every tag nested under it take `to` in its
/// place. What follows the renamed part stays as written (`Project/Alpha` → `work/Alpha`).
#[derive(Debug, Clone)]
pub struct TagRename {
    from_key: String,
    to: String,
}

impl TagRename {
    pub fn new(from: &str, to: &str) -> Self {
        Self {
            from_key: key(from),
            to: to.to_string(),
        }
    }

    /// The new name of `tag`, if the rename covers it.
    pub fn apply(&self, tag: &str) -> Option<String> {
        if key(tag) == self.from_key {
            return Some(self.to.clone());
        }
        // Cut at a slash of the tag as written: folding case can change a prefix's length.
        tag.match_indices('/')
            .find(|(i, _)| key(&tag[..*i]) == self.from_key)
            .map(|(i, _)| format!("{}{}", self.to, &tag[i..]))
    }
}

/// A note's text after a rename, and how many tags were rewritten in it.
#[derive(Debug, Clone, PartialEq)]
pub struct Rewritten {
    pub text: String,
    pub occurrences: usize,
}

/// `tags` without repeats, ignoring case; the first spelling stays (as `parse::parse` keeps them).
fn unique(tags: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    tags.into_iter().filter(|t| seen.insert(key(t))).collect()
}

/// Why a note that carries the tag was left alone.
const UNSAFE: &str =
    "its tags are written in a way Mosaic can't rewrite safely; rename them by hand";

/// The text of a file of this kind after `rename`: `Ok(None)` when it has nothing to rename, `Err`
/// (with the reason) when it carries the tag but can't be rewritten safely.
pub fn rename_in(
    kind: FileKind,
    text: &str,
    rename: &TagRename,
) -> Result<Option<Rewritten>, String> {
    match kind {
        FileKind::Markdown => rename_in_markdown(text, rename),
        FileKind::Canvas => rename_in_canvas(text, rename),
        _ => Ok(None),
    }
}

/// A Markdown note's text after `rename` (see `rename_in`).
pub fn rename_in_markdown(text: &str, rename: &TagRename) -> Result<Option<Rewritten>, String> {
    let parsed = parse::parse(text);
    let expected = unique(
        parsed
            .tags
            .iter()
            .map(|t| rename.apply(t).unwrap_or_else(|| t.clone())),
    );
    let mut edits: Vec<Edit> = Vec::new();
    if let Some((start, end)) = parsed.frontmatter_range {
        edits.extend(
            frontmatter_edits(&text[start..end], rename)
                .into_iter()
                .map(|e| Edit {
                    range: (e.range.0 + start, e.range.1 + start),
                    ..e
                }),
        );
    }
    for &(start, end) in &parsed.tag_ranges {
        if let Some(to) = rename.apply(&text[start..end])
            && to != text[start..end]
        {
            edits.push(Edit {
                range: (start, end),
                text: to,
                counts: true,
            });
        }
    }
    if edits.is_empty() {
        // The tag is there (the parser lists it under another name than it would have) but no
        // place to rewrite it was found.
        return if expected == parsed.tags {
            Ok(None)
        } else {
            Err(UNSAFE.into())
        };
    }
    let occurrences = edits.iter().filter(|e| e.counts).count();
    edits.sort_by_key(|e| e.range.0);
    // Two repeats taken out side by side can share a line break: they go as one.
    let mut merged: Vec<Edit> = Vec::new();
    for e in edits {
        match merged.last_mut() {
            Some(last) if e.range.0 < last.range.1 => {
                if !last.text.is_empty() || !e.text.is_empty() {
                    return Err(UNSAFE.into());
                }
                last.range.1 = last.range.1.max(e.range.1);
            }
            _ => merged.push(e),
        }
    }
    let mut out = text.to_string();
    for e in merged.iter().rev() {
        out.replace_range(e.range.0..e.range.1, &e.text);
    }
    // The parser has the last word: the tags are the renamed ones, and nothing else changed.
    let after = parse::parse(&out);
    let same_rest = after.aliases == parsed.aliases
        && after.headings.len() == parsed.headings.len()
        && after.links.len() == parsed.links.len()
        && after.tasks.len() == parsed.tasks.len()
        && after.block_ids == parsed.block_ids
        && other_properties(&after) == other_properties(&parsed);
    if after.tags != expected || !same_rest {
        return Err(UNSAFE.into());
    }
    Ok(Some(Rewritten {
        text: out,
        occurrences,
    }))
}

/// The frontmatter without its tags, to check a rewrite left the rest as it was.
fn other_properties(parsed: &parse::Parsed) -> Option<serde_norway::Value> {
    let yaml = parsed.frontmatter.as_deref()?;
    let mut value = serde_norway::from_str::<serde_norway::Value>(yaml).ok()?;
    if let serde_norway::Value::Mapping(map) = &mut value {
        map.remove("tags");
        map.remove("tag");
    }
    Some(value)
}

/// A JSON Canvas after `rename`: each text card is rewritten as a note, in place in the file.
fn rename_in_canvas(text: &str, rename: &TagRename) -> Result<Option<Rewritten>, String> {
    let card_texts = |raw: &str| -> Option<Vec<String>> {
        let v = serde_json::from_str::<serde_json::Value>(raw).ok()?;
        Some(
            v.get("nodes")?
                .as_array()?
                .iter()
                .filter(|n| n.get("type").and_then(|t| t.as_str()) == Some("text"))
                .filter_map(|n| n.get("text").and_then(|t| t.as_str()).map(str::to_string))
                .collect(),
        )
    };
    let Some(cards) = card_texts(text) else {
        return Ok(None);
    };
    let mut out = text.to_string();
    let mut expected = Vec::new();
    let mut occurrences = 0;
    let mut replaced: HashMap<&str, ()> = HashMap::new();
    for card in &cards {
        let Some(new) = rename_in_markdown(card, rename)? else {
            expected.push(card.clone());
            continue;
        };
        occurrences += new.occurrences;
        expected.push(new.text.clone());
        // Cards with the same text are one string in the file's JSON, replaced together.
        if replaced.insert(card.as_str(), ()).is_none() {
            let old = serde_json::to_string(card).map_err(|e| e.to_string())?;
            let new = serde_json::to_string(&new.text).map_err(|e| e.to_string())?;
            let re = regex::Regex::new(&format!(r#"("text"\s*:\s*){}"#, regex::escape(&old)))
                .expect("valid regex");
            out = re
                .replace_all(&out, |c: &regex::Captures| format!("{}{}", &c[1], new))
                .into_owned();
        }
    }
    if occurrences == 0 {
        return Ok(None);
    }
    // Each card must read back as its renamed text (the file may spell a string another way).
    if card_texts(&out).as_ref() != Some(&expected) {
        return Err(UNSAFE.into());
    }
    Ok(Some(Rewritten {
        text: out,
        occurrences,
    }))
}

/// One replacement in a text. `counts` marks an occurrence of the renamed tag: given its new name,
/// or taken out as a repeat.
#[derive(Debug, Clone)]
struct Edit {
    range: (usize, usize),
    text: String,
    counts: bool,
}

/// One tag in a frontmatter `tags` value.
struct Item {
    /// The name, without quotes, spaces or the `#` it may be written with.
    name: (usize, usize),
    /// What to take out to remove the item when a kept item of its list comes before it…
    with_before: (usize, usize),
    /// …and when none does.
    with_after: (usize, usize),
}

/// The edits that rename the tags of a frontmatter block (`yaml`, the text between its fences):
/// each tag the rename covers gets its new name where it is written, and a tag that the rename
/// makes a repeat of another one in the block is taken out. Only values the parser reads as tags
/// are touched: a list (`[a, b]` or `- a` lines) or one string of tags separated by commas.
fn frontmatter_edits(yaml: &str, rename: &TagRename) -> Vec<Edit> {
    let Ok(serde_norway::Value::Mapping(map)) = serde_norway::from_str::<serde_norway::Value>(yaml)
    else {
        return Vec::new();
    };
    let values: Vec<(&str, &serde_norway::Value)> = ["tags", "tag"]
        .into_iter()
        .filter_map(|name| Some((name, map.get(name)?)))
        .collect();
    // Only a block that carries a tag to rename is looked into.
    let covered = |v: &serde_norway::Value| {
        parse::yaml_strings(v, true)
            .iter()
            .any(|t| rename.apply(t).is_some())
    };
    if !values.iter().any(|(_, v)| covered(v)) {
        return Vec::new();
    }
    // The lists in the order they are written, so the first of two equal tags is the one kept.
    let mut lists: Vec<Vec<Item>> = Vec::new();
    for (name, value) in values {
        let Some(region) = value_region(yaml, name) else {
            continue;
        };
        lists.push(match value {
            serde_norway::Value::Sequence(_) => list_items(yaml, region),
            serde_norway::Value::String(_) => string_items(yaml, region),
            _ => Vec::new(),
        });
    }
    lists.sort_by_key(|items| items.first().map(|i| i.name.0));
    let mut edits = Vec::new();
    // Per tag already met in the block: whether the rename gave it that name.
    let mut seen: HashMap<String, bool> = HashMap::new();
    for items in &lists {
        let mut kept_before = false;
        for item in items {
            let written = &yaml[item.name.0..item.name.1];
            if written.is_empty() {
                continue;
            }
            let renamed = rename.apply(written);
            let now = renamed.clone().unwrap_or_else(|| written.to_string());
            match seen.get(&key(&now)) {
                // A repeat the rename made: one of the two took the other's name.
                Some(earlier) if *earlier || renamed.is_some() => {
                    edits.push(Edit {
                        range: if kept_before {
                            item.with_before
                        } else {
                            item.with_after
                        },
                        text: String::new(),
                        counts: renamed.is_some(),
                    });
                    continue;
                }
                Some(_) => {}
                None => {
                    seen.insert(key(&now), renamed.is_some());
                }
            }
            kept_before = true;
            if let Some(to) = renamed
                && to != written
            {
                edits.push(Edit {
                    range: item.name,
                    text: to,
                    counts: true,
                });
            }
        }
    }
    edits
}

fn is_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\r' | b'\n')
}

/// The byte range of the value of the top-level key `name`: from after its colon to the next
/// top-level key (or the end).
fn value_region(yaml: &str, name: &str) -> Option<(usize, usize)> {
    let mut start = None;
    let mut offset = 0;
    for line in yaml.split_inclusive('\n') {
        let at = offset;
        offset += line.len();
        match start {
            None => {
                start = ["", "\"", "'"].iter().find_map(|quote| {
                    let rest = line.strip_prefix(&format!("{quote}{name}{quote}"))?;
                    let value = rest.trim_start_matches([' ', '\t']).strip_prefix(':')?;
                    (value.is_empty() || is_space(value.as_bytes()[0]))
                        .then_some(at + line.len() - value.len())
                });
            }
            // Indented lines, list items, a list's closing bracket, comments and blank lines
            // belong to the value.
            Some(from) => {
                if !line.starts_with([' ', '\t', '-', ']', '#', '\r', '\n']) {
                    return Some((from, at));
                }
            }
        }
    }
    start.map(|from| (from, yaml.len()))
}

/// Whether a comment starts at `at` (outside quotes): a `#` after a space, or first.
fn is_comment_start(yaml: &str, at: usize) -> bool {
    let bytes = yaml.as_bytes();
    bytes[at] == b'#' && (at == 0 || is_space(bytes[at - 1]))
}

/// `(start, end)` without the spaces around it.
fn trimmed(yaml: &str, (mut start, mut end): (usize, usize)) -> (usize, usize) {
    let bytes = yaml.as_bytes();
    while start < end && is_space(bytes[start]) {
        start += 1;
    }
    while end > start && is_space(bytes[end - 1]) {
        end -= 1;
    }
    (start, end)
}

/// The tag's name in `range`: without the spaces around it or the `#`s it may start with.
fn name_range(yaml: &str, range: (usize, usize)) -> (usize, usize) {
    let (mut start, end) = trimmed(yaml, range);
    while start < end && yaml.as_bytes()[start] == b'#' {
        start += 1;
    }
    (start, end)
}

/// The end of the quoted scalar that opens at `at`, past its closing quote, when it sits on one
/// line and has no escapes (so its text is the tag as written).
fn quoted_end(yaml: &str, at: usize, limit: usize) -> Option<usize> {
    let quote = yaml.as_bytes()[at] as char;
    let close = at + 1 + yaml[at + 1..limit].find(quote)?;
    let inner = &yaml[at + 1..close];
    let escaped = inner.contains('\\') || yaml[close + 1..limit].starts_with(quote);
    (!escaped && !inner.contains('\n')).then_some(close + 1)
}

/// The scalar between `start` and `end` of one line, as (whole, inside its quotes): a quoted
/// string, or plain text up to a comment. `None` for anything else.
fn scalar_in(yaml: &str, start: usize, end: usize) -> Option<((usize, usize), (usize, usize))> {
    let bytes = yaml.as_bytes();
    let (at, end) = trimmed(yaml, (start, end));
    if at >= end {
        return None;
    }
    match bytes[at] {
        b'"' | b'\'' => {
            let close = quoted_end(yaml, at, end)?;
            // Only spaces or a comment may follow the closing quote.
            let rest = yaml[close..end].trim_start_matches([' ', '\t']);
            (rest.is_empty() || rest.starts_with('#')).then_some(((at, close), (at + 1, close - 1)))
        }
        b'[' | b'{' | b'&' | b'*' | b'!' | b'|' | b'>' | b'#' => None,
        _ => {
            let stop = (at..end)
                .find(|&i| is_comment_start(yaml, i))
                .unwrap_or(end);
            let plain = trimmed(yaml, (at, stop));
            Some((plain, plain))
        }
    }
}

/// The tags of a list: a flow list (`[a, "b"]`) or one `- item` per line.
fn list_items(yaml: &str, (from, to): (usize, usize)) -> Vec<Item> {
    let bytes = yaml.as_bytes();
    let first = trimmed(yaml, (from, to)).0;
    if first < to && bytes[first] == b'[' {
        return flow_items(yaml, first + 1, to);
    }
    let mut items = Vec::new();
    let mut offset = from;
    for line in yaml[from..to].split_inclusive('\n') {
        let line_start = offset;
        offset += line.len();
        let body = line.trim_end_matches(['\n', '\r']);
        let indent = body.len() - body.trim_start_matches([' ', '\t']).len();
        let Some(rest) = body[indent..].strip_prefix('-') else {
            continue;
        };
        if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
            continue;
        }
        let Some((_, inner)) = scalar_in(yaml, line_start + indent + 1, line_start + body.len())
        else {
            continue;
        };
        // The item goes with its line; a last line without a line break takes the one before it.
        let mut whole = (line_start, offset);
        if !line.ends_with('\n') {
            if whole.0 > 0 && bytes[whole.0 - 1] == b'\n' {
                whole.0 -= 1;
            }
            if whole.0 > 0 && bytes[whole.0 - 1] == b'\r' {
                whole.0 -= 1;
            }
        }
        items.push(Item {
            name: name_range(yaml, inner),
            with_before: whole,
            with_after: whole,
        });
    }
    items
}

/// The tags of a flow list, from after its `[` (at `from`) to its `]`. Nothing for a list that
/// holds anything but plain and quoted strings (comments, nested lists, anchors).
fn flow_items(yaml: &str, from: usize, to: usize) -> Vec<Item> {
    let bytes = yaml.as_bytes();
    let mut items = Vec::new();
    // The comma before the item being read, and where the item's text starts and ends.
    let mut comma: Option<usize> = None;
    let mut quoted: Option<(usize, usize)> = None;
    let mut plain: Option<usize> = None;
    let mut at = from;
    while at < to {
        match bytes[at] {
            b'"' | b'\'' if plain.is_none() && quoted.is_none() => {
                let Some(close) = quoted_end(yaml, at, to) else {
                    return Vec::new();
                };
                quoted = Some((at, close));
                at = close;
                continue;
            }
            b',' | b']' => {
                let scalar = match (quoted, plain) {
                    (Some(q), _) => Some((q, (q.0 + 1, q.1 - 1))),
                    (None, Some(start)) => {
                        let text = trimmed(yaml, (start, at));
                        Some((text, text))
                    }
                    (None, None) => None,
                };
                if let Some((whole, inner)) = scalar {
                    // Removed first of its list, an item takes the comma and spaces after it.
                    let mut after = whole.1;
                    if bytes[at] == b',' {
                        after = at + 1;
                        while after < to && matches!(bytes[after], b' ' | b'\t') {
                            after += 1;
                        }
                    }
                    items.push(Item {
                        name: name_range(yaml, inner),
                        with_before: (comma.unwrap_or(whole.0), whole.1),
                        with_after: (whole.0, after),
                    });
                }
                if bytes[at] == b']' {
                    return items;
                }
                comma = Some(at);
                quoted = None;
                plain = None;
            }
            b'[' | b'{' | b'}' | b'&' | b'*' => return Vec::new(),
            b'#' if is_comment_start(yaml, at) => return Vec::new(),
            b if is_space(b) => {}
            _ => {
                // Text after a closing quote isn't a string this reads.
                if quoted.is_some() {
                    return Vec::new();
                }
                plain.get_or_insert(at);
            }
        }
        at += 1;
    }
    Vec::new()
}

/// The tags of one string, separated by commas (`tags: a, b` or `tags: "#a, b"`).
fn string_items(yaml: &str, (from, to): (usize, usize)) -> Vec<Item> {
    let line_end = yaml[from..to].find('\n').map_or(to, |i| from + i);
    let Some((_, (start, end))) = scalar_in(yaml, from, line_end) else {
        return Vec::new();
    };
    let bytes = yaml.as_bytes();
    let mut items = Vec::new();
    let mut part_start = start;
    let mut comma: Option<usize> = None;
    for at in start..=end {
        if at < end && bytes[at] != b',' {
            continue;
        }
        let whole = trimmed(yaml, (part_start, at));
        let mut after = at;
        if at < end {
            after += 1;
            while after < end && matches!(bytes[after], b' ' | b'\t') {
                after += 1;
            }
        }
        items.push(Item {
            name: name_range(yaml, whole),
            with_before: (comma.unwrap_or(whole.0), whole.1),
            with_after: (whole.0, after),
        });
        comma = Some(at);
        part_start = at + 1;
    }
    items
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    /// The cases in `fixtures/tag-rename.json`, which the browser mock's rename runs too.
    #[test]
    fn renames_the_shared_cases() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../fixtures/tag-rename.json")).unwrap();
        for c in cases["notes"].as_array().unwrap() {
            let why = &c["why"];
            let rename = TagRename::new(c["from"].as_str().unwrap(), c["to"].as_str().unwrap());
            let text = c["text"].as_str().unwrap();
            let got = rename_in_markdown(text, &rename);
            if c["refused"].as_bool() == Some(true) {
                assert!(got.is_err(), "{why}: {got:?}");
                continue;
            }
            let got = got.unwrap_or_else(|e| panic!("{why}: {e}"));
            match c.get("result").filter(|r| !r.is_null()) {
                None => assert_eq!(got, None, "{why}"),
                Some(result) => {
                    let got = got.unwrap_or_else(|| panic!("{why}: nothing renamed"));
                    assert_eq!(got.text, result.as_str().unwrap(), "{why}");
                    assert_eq!(
                        got.occurrences as u64,
                        c["occurrences"].as_u64().unwrap(),
                        "{why}"
                    );
                }
            }
        }
        for c in cases["names"].as_array().unwrap() {
            let name = normalize(c["name"].as_str().unwrap());
            assert_eq!(name, c["normal"].as_str().unwrap(), "{}", c["why"]);
            assert_eq!(
                is_valid(&name),
                c["valid"].as_bool().unwrap(),
                "{}",
                c["why"]
            );
        }
    }

    #[test]
    fn a_nested_tag_keeps_what_follows_the_renamed_part() {
        let r = TagRename::new("Project", "work");
        assert_eq!(r.apply("project").as_deref(), Some("work"));
        assert_eq!(r.apply("PROJECT/Alpha/x").as_deref(), Some("work/Alpha/x"));
        assert_eq!(r.apply("projects"), None);
        assert_eq!(r.apply("my/project"), None);
        // Folding case changes this prefix's length; the cut is made in the tag as written.
        let r = TagRename::new("İstanbul", "city");
        assert_eq!(r.apply("İSTANBUL/x").as_deref(), Some("city/x"));
        assert_eq!(r.apply("istanbul/x"), None);
        // A nested tag alone leaves its parent and siblings.
        let r = TagRename::new("project/alpha", "done");
        assert_eq!(r.apply("project"), None);
        assert_eq!(r.apply("project/beta"), None);
        assert_eq!(r.apply("project/alpha/x").as_deref(), Some("done/x"));
    }

    #[test]
    fn canvas_cards_are_renamed_in_place() {
        let canvas = "{\n  \"nodes\": [\n    {\"id\":\"a\",\"type\":\"text\",\"text\":\"Plan #old and `#old`\\n#old/sub\"},\n    {\"id\":\"b\",\"type\":\"file\",\"file\":\"#old.md\"},\n    {\"id\":\"c\",\"type\":\"text\",\"text\":\"no tags\"}\n  ]\n}\n";
        let got = rename_in(FileKind::Canvas, canvas, &TagRename::new("old", "new"))
            .unwrap()
            .unwrap();
        assert_eq!(got.occurrences, 2);
        assert_eq!(
            got.text,
            canvas.replace(
                "Plan #old and `#old`\\n#old/sub",
                "Plan #new and `#old`\\n#new/sub"
            )
        );
        assert_eq!(
            rename_in(FileKind::Canvas, canvas, &TagRename::new("other", "new")).unwrap(),
            None
        );
        // A string the file spells another way than Mosaic would is left alone, and said so.
        let escaped = "{\"nodes\":[{\"type\":\"text\",\"text\":\"caf\\u00e9 #old\"}]}";
        assert!(rename_in(FileKind::Canvas, escaped, &TagRename::new("old", "new")).is_err());
        assert_eq!(
            rename_in(
                FileKind::Json,
                "{\"a\":\"#old\"}",
                &TagRename::new("old", "new")
            )
            .unwrap(),
            None
        );
    }
}
