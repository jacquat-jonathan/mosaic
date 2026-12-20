//! Find and replace in one file's text: what a query matches, what each match becomes, and the
//! text afterwards. This is a text tool: frontmatter, code and links are text like the rest.
//!
//! Patterns are the `regex` crate's (linear time in the text, whatever the pattern: no
//! look-around and no back-references in the pattern, so no pattern can stall a search). `^` and
//! `$` are the start and end of a line, with Windows line endings too. A replacement is literal
//! unless the query is a regular expression; then `$1`, `${1}`, `$name` and `${name}` stand for
//! groups, `$$` for a dollar sign, and `\n`, `\t` and `\\` for a line break, a tab and a
//! backslash.
//!
//! The browser mock runs the same cases (`fixtures/replace.json`).

use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};

/// The longest text or pattern to find, in characters.
pub const MAX_FIND_CHARS: usize = 1_000;
/// The longest replacement, in characters.
pub const MAX_REPLACE_CHARS: usize = 10_000;
/// The most replacements one run previews and makes. A run that reaches it says so; running it
/// again takes the next ones.
pub const MATCH_CAP: usize = 5_000;
/// The most text one file's replacements may add up to, in bytes: what a file may be for a
/// version of it to be kept (`history::MAX_BYTES`). A replacement names groups, and each `$0`
/// copies a whole match, so ten thousand characters of replacement can stand for gigabytes: the
/// text is counted as it is built, and building stops at this.
pub const MAX_RESULT_BYTES: usize = crate::history::MAX_BYTES;
/// How much of the line is shown on each side of a match, in characters.
const CONTEXT_CHARS: usize = 60;
/// How much of a match and of its replacement is shown, in characters.
const SHOWN_CHARS: usize = 120;

const EMPTY_MATCH: &str = "This pattern can match nothing at all (as a* or ^ do), so it would put the replacement between every character. Make it match at least one character.";

/// What to find, what to put in its place, and where.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ReplaceQuery {
    /// The text to find, or the pattern when `regex` is on.
    pub find: String,
    /// What each match becomes. Empty: matches are deleted.
    pub replace: String,
    /// Upper and lower case must match as typed.
    #[serde(default)]
    pub match_case: bool,
    /// A match must not touch a letter, digit or underscore on either side.
    #[serde(default)]
    pub whole_word: bool,
    /// `find` is a regular expression, and `replace` may name its groups.
    #[serde(default)]
    pub regex: bool,
    /// Only files in this folder (or this one file), as `path:` in a search.
    #[serde(default)]
    pub path: Option<String>,
    /// Only notes carrying this tag or one nested under it, as `tag:` in a search.
    #[serde(default)]
    pub tag: Option<String>,
}

/// One replacement, as a preview shows it: the line it is on and what changes there.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ReplaceMatch {
    /// Which of the file's replacements this is, from 0: what `ReplaceSelection::matches` names.
    pub index: usize,
    /// The line the match starts on, from 1.
    pub line: usize,
    /// The line's text before the match (cut with `…` when long).
    pub before: String,
    /// The text that goes.
    pub matched: String,
    /// The text that comes in its place.
    pub replacement: String,
    /// The line's text after the match.
    pub after: String,
}

impl ReplaceMatch {
    /// The change on one line, for a terminal or an agent: `12: an [-old-]{+new+} thing`, or
    /// `12: an [-old-] thing` when the match is removed.
    pub fn diff_line(&self) -> String {
        let one_line = |text: &str| text.replace('\r', "").replace('\n', "↵");
        let added = match self.replacement.as_str() {
            "" => String::new(),
            text => format!("{{+{}+}}", one_line(text)),
        };
        format!(
            "{}: {}[-{}-]{added}{}",
            self.line,
            self.before,
            one_line(&self.matched),
            self.after
        )
    }
}

/// A piece of a replacement: text as it is, or what a group matched.
#[derive(Debug)]
enum Part {
    Text(String),
    Group(usize),
}

/// A query ready to run on texts.
#[derive(Debug)]
pub struct Matcher {
    re: Regex,
    parts: Vec<Part>,
}

/// A change `Matcher::scan` found: the bytes that go and what comes instead.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub start: usize,
    pub end: usize,
    /// Empty, whatever the change is, for one `Matcher::scan_chosen` was told not to keep.
    pub replacement: String,
}

/// What a query changes in one file's text.
#[derive(Debug)]
pub struct Scan<'a> {
    /// The byte-order mark the file starts with, if any: never matched, always kept.
    bom: &'a str,
    body: &'a str,
    crlf: bool,
    /// The changes, in order. A match whose replacement is the text it matched isn't one.
    pub found: Vec<Found>,
    /// There are more than the limit asked for.
    pub more: bool,
    /// The replacements kept add up to more than `MAX_RESULT_BYTES`, so the text afterwards would
    /// too: the scan stopped there, and what it found must not be written.
    pub too_large: bool,
}

/// The reason a pattern was refused, from the `regex` crate's error (its last line says what is
/// wrong; the lines before draw the pattern).
fn regex_problem(e: regex::Error) -> String {
    match e {
        regex::Error::CompiledTooBig(_) => {
            "This pattern is too large. Make it simpler.".to_string()
        }
        e => {
            let text = e.to_string();
            let reason = text
                .lines()
                .rev()
                .find_map(|l| l.trim().strip_prefix("error: "))
                .unwrap_or(text.trim());
            format!("Not a regular expression Mosaic can run: {reason}.")
        }
    }
}

/// The pattern that finds `text` as typed; a line break in it finds either kind of line ending.
fn literal_pattern(text: &str) -> String {
    text.replace("\r\n", "\n")
        .split('\n')
        .map(regex::escape)
        .collect::<Vec<_>>()
        .join(r"\r?\n")
}

/// A regular expression's replacement, read once: its text and the groups it names.
fn template(text: &str, re: &Regex) -> Result<Vec<Part>, String> {
    let names: Vec<Option<&str>> = re.capture_names().collect();
    let group = |name: &str| -> Result<usize, String> {
        let found = match name.parse::<usize>() {
            Ok(n) => (n < names.len()).then_some(n),
            Err(_) => names.iter().position(|g| *g == Some(name)),
        };
        found.ok_or_else(|| {
            let digits = name.chars().take_while(char::is_ascii_digit).count();
            if digits > 0 && digits < name.len() {
                format!(
                    "The pattern has no group “{name}”. To put text right after group {n}, write ${{{n}}}{rest}.",
                    n = &name[..digits],
                    rest = &name[digits..]
                )
            } else {
                format!("The pattern has no group “{name}”.")
            }
        })
    };
    let text = text.replace("\r\n", "\n");
    let mut parts = Vec::new();
    let mut plain = String::new();
    let mut rest = text.as_str();
    while let Some(c) = rest.chars().next() {
        let after = &rest[c.len_utf8()..];
        match c {
            '\\' => {
                let escaped = match after.chars().next() {
                    Some('n') => Some('\n'),
                    Some('t') => Some('\t'),
                    Some('\\') => Some('\\'),
                    _ => None,
                };
                match escaped {
                    Some(e) => {
                        plain.push(e);
                        rest = &after[1..];
                    }
                    None => {
                        plain.push('\\');
                        rest = after;
                    }
                }
            }
            '$' => {
                if let Some(more) = after.strip_prefix('$') {
                    plain.push('$');
                    rest = more;
                    continue;
                }
                let (name, more) = match after.strip_prefix('{') {
                    Some(braced) => match braced.find('}') {
                        Some(end) => (&braced[..end], &braced[end + 1..]),
                        None => ("", after),
                    },
                    None => {
                        let end = after
                            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                            .unwrap_or(after.len());
                        (&after[..end], &after[end..])
                    }
                };
                if name.is_empty() {
                    // A dollar sign that names nothing is a dollar sign.
                    plain.push('$');
                    rest = after;
                    continue;
                }
                if !plain.is_empty() {
                    parts.push(Part::Text(std::mem::take(&mut plain)));
                }
                parts.push(Part::Group(group(name)?));
                rest = more;
            }
            c => {
                plain.push(c);
                rest = after;
            }
        }
    }
    if !plain.is_empty() {
        parts.push(Part::Text(plain));
    }
    Ok(parts)
}

/// `text` with line breaks written the way the file writes them.
fn with_line_endings(text: String, crlf: bool) -> String {
    if crlf && text.contains('\n') {
        text.replace('\n', "\r\n")
    } else {
        text
    }
}

/// The last `n` characters of `s`, after `…` when there were more.
fn tail(s: &str, n: usize) -> String {
    let count = s.chars().count();
    if count <= n {
        return s.to_string();
    }
    format!("…{}", s.chars().skip(count - n).collect::<String>())
}

/// The first `n` characters of `s`, before `…` when there are more.
fn head(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        Some((at, _)) => format!("{}…", &s[..at]),
        None => s.to_string(),
    }
}

impl Matcher {
    /// Reads a query. `Err` says, for the person who typed it, why it can't run.
    pub fn new(q: &ReplaceQuery) -> Result<Self, String> {
        if q.find.is_empty() {
            return Err("Type the text to find.".into());
        }
        if q.find.chars().count() > MAX_FIND_CHARS {
            return Err(format!(
                "The text to find is limited to {MAX_FIND_CHARS} characters."
            ));
        }
        if q.replace.chars().count() > MAX_REPLACE_CHARS {
            return Err(format!(
                "The replacement is limited to {MAX_REPLACE_CHARS} characters."
            ));
        }
        let pattern = if q.regex {
            q.find.clone()
        } else {
            literal_pattern(&q.find)
        };
        let build = |pattern: &str| {
            RegexBuilder::new(pattern)
                .case_insensitive(!q.match_case)
                .multi_line(true)
                .crlf(true)
                .build()
                .map_err(regex_problem)
        };
        // The pattern as typed first, so a mistake in it is reported about what was typed.
        let mut re = build(&pattern)?;
        if q.whole_word {
            re = build(&format!(r"\b{{start-half}}(?:{pattern})\b{{end-half}}"))?;
        }
        if re.is_match("") {
            return Err(EMPTY_MATCH.into());
        }
        let parts = if q.regex {
            template(&q.replace, &re)?
        } else {
            vec![Part::Text(q.replace.replace("\r\n", "\n"))]
        };
        Ok(Self { re, parts })
    }

    /// The replacement for one match, `group(n)` being what group `n` matched. `None` once it
    /// would be longer than `max` bytes: nothing longer is ever built.
    fn expand<'t>(&self, group: impl Fn(usize) -> &'t str, max: usize) -> Option<String> {
        let mut out = String::new();
        for part in &self.parts {
            let text = match part {
                Part::Text(text) => text.as_str(),
                Part::Group(n) => group(*n),
            };
            if text.len() > max - out.len() {
                return None;
            }
            out.push_str(text);
        }
        Some(out)
    }

    /// What the query changes in `text` (a whole file), up to `limit` changes. `Err` when the
    /// pattern matched nothing at all somewhere: no run replaces that.
    pub fn scan<'a>(&self, text: &'a str, limit: usize) -> Result<Scan<'a>, String> {
        self.scan_chosen(text, limit, |_| true)
    }

    /// `scan`, building the replacement only of the changes `keep` says yes to (by index): the
    /// others are found and counted, and `Scan::rewritten` must be asked for the same ones.
    pub fn scan_chosen<'a>(
        &self,
        text: &'a str,
        limit: usize,
        keep: impl Fn(usize) -> bool,
    ) -> Result<Scan<'a>, String> {
        let (bom, body) = match text.strip_prefix('\u{feff}') {
            Some(body) => (&text[..text.len() - body.len()], body),
            None => ("", text),
        };
        // A file writes its line breaks one way: the way of its first.
        let crlf = body.find('\n').is_some_and(|at| body[..at].ends_with('\r'));
        let mut scan = Scan {
            bom,
            body,
            crlf,
            found: Vec::new(),
            more: false,
            too_large: false,
        };
        // The bytes of the replacements kept so far.
        let mut kept = 0;
        // Whether to go on to the next match.
        let mut add = |start: usize, end: usize, expand: Expand<'_>| {
            if start == end {
                return Err(EMPTY_MATCH.to_string());
            }
            let matched = &body[start..end];
            let index = scan.found.len();
            let wanted = index < limit && keep(index);
            // A change that isn't kept is only told from no change at all, which takes no more
            // text than the match has (line endings only make a replacement longer).
            let room = if wanted {
                (MAX_RESULT_BYTES - kept).max(matched.len())
            } else {
                matched.len()
            };
            let replacement = expand(room).map(|text| with_line_endings(text, crlf));
            if replacement.as_deref() == Some(matched) {
                return Ok(true);
            }
            if index >= limit {
                scan.more = true;
                return Ok(false);
            }
            let replacement = match replacement {
                Some(text) if wanted => text,
                _ if wanted => {
                    scan.too_large = true;
                    return Ok(false);
                }
                _ => String::new(),
            };
            if replacement.len() > MAX_RESULT_BYTES - kept {
                scan.too_large = true;
                return Ok(false);
            }
            kept += replacement.len();
            scan.found.push(Found {
                start,
                end,
                replacement,
            });
            Ok(true)
        };
        self.each_match(body, &mut add)?;
        Ok(scan)
    }

    /// Calls `each` with every match in `body`, in order, until it says to stop: where the match
    /// starts and ends, and what gives its replacement of at most so many bytes (see `expand`).
    fn each_match(
        &self,
        body: &str,
        each: &mut dyn FnMut(usize, usize, Expand<'_>) -> Result<bool, String>,
    ) -> Result<(), String> {
        match self.parts.as_slice() {
            // No group to read: the match's place is enough.
            [] | [Part::Text(_)] => {
                for m in self.re.find_iter(body) {
                    if !each(m.start(), m.end(), &|max| self.expand(|_| "", max))? {
                        break;
                    }
                }
            }
            _ => {
                for caps in self.re.captures_iter(body) {
                    let m = caps.get(0).expect("the whole match");
                    let group = |n| caps.get(n).map_or("", |m| m.as_str());
                    if !each(m.start(), m.end(), &|max| self.expand(group, max))? {
                        break;
                    }
                }
            }
        }
        Ok(())
    }

    /// `text` (a whole file) with every match replaced, however many there are: what the file
    /// ends as once every run has been made. `None` when that is more than a file may hold;
    /// nothing longer is built, and no list of the matches is kept.
    pub fn replaced_whole(&self, text: &str) -> Result<Option<String>, String> {
        let (bom, body) = match text.strip_prefix('\u{feff}') {
            Some(body) => (&text[..text.len() - body.len()], body),
            None => ("", text),
        };
        let crlf = body.find('\n').is_some_and(|at| body[..at].ends_with('\r'));
        let mut out = String::from(bom);
        let mut copied = 0;
        let mut fits = true;
        self.each_match(body, &mut |start, end, expand| {
            if start == end {
                return Err(EMPTY_MATCH.to_string());
            }
            out.push_str(&body[copied..start]);
            copied = end;
            let room = MAX_RESULT_BYTES.saturating_sub(out.len());
            match expand(room).map(|text| with_line_endings(text, crlf)) {
                Some(replacement) if replacement.len() <= room => out.push_str(&replacement),
                _ => fits = false,
            }
            Ok(fits)
        })?;
        out.push_str(&body[copied..]);
        // As `Scan::rewritten`: a file that ended with a line break still does.
        if body.ends_with('\n') && !out.ends_with('\n') {
            out.push_str(if crlf { "\r\n" } else { "\n" });
        }
        Ok((fits && out.len() <= MAX_RESULT_BYTES).then_some(out))
    }
}

/// What gives one match's replacement, bounded: `None` once it would pass that many bytes.
type Expand<'a> = &'a dyn Fn(usize) -> Option<String>;

impl Scan<'_> {
    /// The changes as a preview lists them, each with its line.
    pub fn shown(&self) -> Vec<ReplaceMatch> {
        let (mut line, mut counted) = (1, 0);
        self.found
            .iter()
            .enumerate()
            .map(|(index, f)| {
                line += self.body[counted..f.start].matches('\n').count();
                counted = f.start;
                let line_start = self.body[..f.start].rfind('\n').map_or(0, |at| at + 1);
                let line_end = self.body[f.end..]
                    .find('\n')
                    .map_or(self.body.len(), |at| f.end + at);
                let after = &self.body[f.end..line_end];
                ReplaceMatch {
                    index,
                    line,
                    before: tail(
                        self.body[line_start..f.start].trim_start_matches([' ', '\t']),
                        CONTEXT_CHARS,
                    ),
                    matched: head(&self.body[f.start..f.end], SHOWN_CHARS),
                    replacement: head(&f.replacement, SHOWN_CHARS),
                    after: head(
                        after
                            .strip_suffix('\r')
                            .unwrap_or(after)
                            .trim_end_matches([' ', '\t']),
                        CONTEXT_CHARS,
                    ),
                }
            })
            .collect()
    }

    /// The file's text with the changes `keep` says yes to (by index). The byte-order mark stays,
    /// and a file that ended with a line break still ends with one. At most the file and
    /// `MAX_RESULT_BYTES` of replacements long; whether that may be written is the caller's to say.
    pub fn rewritten(&self, keep: impl Fn(usize) -> bool) -> String {
        let mut out = String::with_capacity(self.bom.len() + self.body.len());
        out.push_str(self.bom);
        let mut at = 0;
        for (index, f) in self.found.iter().enumerate() {
            if !keep(index) {
                continue;
            }
            out.push_str(&self.body[at..f.start]);
            out.push_str(&f.replacement);
            at = f.end;
        }
        out.push_str(&self.body[at..]);
        if self.body.ends_with('\n') && !out.ends_with('\n') {
            out.push_str(if self.crlf { "\r\n" } else { "\n" });
        }
        out
    }
}

/// "old" as an operation's summary names it: on one line, cut when long.
fn named(text: &str) -> String {
    head(&text.replace(['\r', '\n'], " "), 40)
}

/// What a run did, for the history: `Replaced “old” with “new”`, `Removed “old”`.
pub fn summary(q: &ReplaceQuery) -> String {
    let find = if q.regex {
        format!("/{}/", named(&q.find))
    } else {
        format!("“{}”", named(&q.find))
    };
    if q.replace.is_empty() {
        format!("Removed {find}")
    } else {
        format!("Replaced {find} with “{}”", named(&q.replace))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn query(find: &str, replace: &str) -> ReplaceQuery {
        ReplaceQuery {
            find: find.into(),
            replace: replace.into(),
            ..Default::default()
        }
    }

    fn regex(find: &str, replace: &str) -> ReplaceQuery {
        ReplaceQuery {
            regex: true,
            ..query(find, replace)
        }
    }

    fn replaced(q: &ReplaceQuery, text: &str) -> String {
        Matcher::new(q)
            .unwrap()
            .scan(text, usize::MAX)
            .unwrap()
            .rewritten(|_| true)
    }

    /// The cases in `fixtures/replace.json`, which the browser mock's replace runs too.
    #[test]
    fn replaces_the_shared_cases() {
        let cases: Value =
            serde_json::from_str(include_str!("../../../fixtures/replace.json")).unwrap();
        for c in cases["texts"].as_array().unwrap() {
            let why = &c["why"];
            let q: ReplaceQuery = serde_json::from_value(c["query"].clone()).unwrap();
            let matcher = Matcher::new(&q);
            if c["refused"].as_bool() == Some(true) {
                let refused = matcher
                    .and_then(|m| m.scan(c["text"].as_str().unwrap_or(""), usize::MAX))
                    .is_err();
                assert!(refused, "{why}: not refused");
                continue;
            }
            let matcher = matcher.unwrap_or_else(|e| panic!("{why}: {e}"));
            let text = c["text"].as_str().unwrap();
            let scan = matcher
                .scan(text, usize::MAX)
                .unwrap_or_else(|e| panic!("{why}: {e}"));
            let skip: Vec<usize> = serde_json::from_value(c["skip"].clone()).unwrap_or_default();
            assert_eq!(
                scan.rewritten(|i| !skip.contains(&i)),
                c["result"].as_str().unwrap(),
                "{why}"
            );
            if let Some(matches) = c.get("matches") {
                assert_eq!(
                    serde_json::to_value(scan.shown()).unwrap(),
                    *matches,
                    "{why}"
                );
            }
        }
    }

    #[test]
    fn options_change_what_matches() {
        let text = "Cat cat concat CAT cat_1 cat.\n";
        // (match_case, whole_word, regex, find) → the text afterwards.
        let table: &[(bool, bool, bool, &str, &str)] = &[
            (false, false, false, "cat", "X X conX X X_1 X.\n"),
            (true, false, false, "cat", "Cat X conX CAT X_1 X.\n"),
            (false, true, false, "cat", "X X concat X cat_1 X.\n"),
            (true, true, false, "cat", "Cat X concat CAT cat_1 X.\n"),
            (false, false, true, "c[a-z]t", "X X conX X X_1 X.\n"),
            (true, false, true, "c[a-z]t", "Cat X conX CAT X_1 X.\n"),
            (true, true, true, "c.t|CAT", "Cat X concat X cat_1 X.\n"),
            // Not a pattern unless regex is on: the dot is a dot.
            (false, false, false, "cat.", "Cat cat concat CAT cat_1 X\n"),
            (false, false, true, r"cat\.", "Cat cat concat CAT cat_1 X\n"),
        ];
        for (match_case, whole_word, regex, find, expected) in table {
            let q = ReplaceQuery {
                match_case: *match_case,
                whole_word: *whole_word,
                regex: *regex,
                ..query(find, "X")
            };
            assert_eq!(replaced(&q, text), *expected, "{q:?}");
        }
        // A whole word may start or end with punctuation: it must not touch a word character.
        let q = ReplaceQuery {
            whole_word: true,
            ..query("#old", "#new")
        };
        assert_eq!(
            replaced(&q, "#old a#old #older (#old)\n"),
            "#new a#old #older (#new)\n"
        );
        // Case is folded for every script, not only ASCII.
        assert_eq!(replaced(&query("été", "x"), "Été ÉTÉ ete\n"), "x x ete\n");
    }

    #[test]
    fn a_literal_replacement_is_written_as_typed() {
        for replacement in ["$1", "${name}", "$$", r"\n", r"a\tb", "&", r"\0 \\", "$&"] {
            assert_eq!(
                replaced(&query("old", replacement), "an old thing\n"),
                format!("an {replacement} thing\n"),
                "{replacement}"
            );
        }
        // And the text to find is not a pattern.
        assert_eq!(replaced(&query("a.c", "x"), "abc a.c\n"), "abc x\n");
        assert_eq!(replaced(&query("(a|b)*", "x"), "ab (a|b)*\n"), "ab x\n");
        assert_eq!(replaced(&query("$1", "x"), "cost $1\n"), "cost x\n");
    }

    #[test]
    fn a_regex_replacement_names_groups() {
        let date = r"(\d{4})-(\d{2})-(\d{2})";
        assert_eq!(
            replaced(&regex(date, "$3.$2.$1"), "on 2026-12-20\n"),
            "on 20.12.2026\n"
        );
        assert_eq!(
            replaced(
                &regex(r"(?P<first>\w+) (?<second>\w+)", "$second ${first}!"),
                "hello world\n"
            ),
            "world hello!\n"
        );
        // Text right after a group needs braces; without them it names a group that isn't there.
        assert_eq!(
            replaced(&regex(r"(\w+)@", "${1}_at_"), "me@x\n"),
            "me_at_x\n"
        );
        let err = Matcher::new(&regex(r"(\w+)@", "$1_at_")).unwrap_err();
        assert!(err.contains("${1}_at_"), "{err}");
        assert!(Matcher::new(&regex("a", "$2")).is_err());
        assert!(Matcher::new(&regex("a", "$nope")).is_err());
        // $0 is the whole match, $$ a dollar sign, a lone $ stays, and three escapes are read.
        assert_eq!(
            replaced(&regex("b+", r"[$0] $$5 $ \n\t\\ \d"), "abbc"),
            "a[bb] $5 $ \n\t\\ \\dc"
        );
        // A group that took no part is empty.
        assert_eq!(replaced(&regex("(a)|(b)", "<$1$2>"), "ab"), "<a><b>");
    }

    #[test]
    fn line_endings_the_final_newline_and_the_bom_stay() {
        // Windows line endings: a line break in the replacement is written the file's way, `$`
        // is the end of a line before `\r\n`, and a line break to find matches either kind.
        let crlf = "one\r\ntwo\r\nthree\r\n";
        assert_eq!(
            replaced(&regex("two", r"2\n2b"), crlf),
            "one\r\n2\r\n2b\r\nthree\r\n"
        );
        assert_eq!(replaced(&regex("o$", "0"), crlf), "one\r\ntw0\r\nthree\r\n");
        assert_eq!(
            replaced(&query("one\ntwo", "1\n2"), crlf),
            "1\r\n2\r\nthree\r\n"
        );
        assert_eq!(replaced(&query("one\r\ntwo", "x"), "one\ntwo\n"), "x\n");
        // The final line break survives a match that takes it; none is added to a file without.
        assert_eq!(replaced(&regex(r"three\r?\n", ""), crlf), "one\r\ntwo\r\n");
        assert_eq!(replaced(&regex(r"b\n", "c"), "a\nb\n"), "a\nc\n");
        assert_eq!(replaced(&query("b", "c"), "a\nb"), "a\nc");
        // A byte-order mark is not text: `^` is the start of the first line after it.
        assert_eq!(
            replaced(&regex("^title", "Title"), "\u{feff}title\n"),
            "\u{feff}Title\n"
        );
        assert_eq!(replaced(&regex(r"^\W", ""), "\u{feff}#x\n"), "\u{feff}x\n");
    }

    #[test]
    fn hostile_queries_are_refused_or_harmless() {
        // Nothing to find, and patterns that can match nothing at all.
        for (q, why) in [
            (query("", "x"), "empty"),
            (regex("", "x"), "empty pattern"),
            (regex("a*", "x"), "star"),
            (regex("^", "x"), "line start"),
            (regex("$", "x"), "line end"),
            (regex("(a|)", "x"), "empty branch"),
            (regex("(unclosed", "x"), "syntax"),
            (regex(r"(a)\1", "x"), "back-reference"),
            (regex("(?=a)b", "x"), "look-ahead"),
            (regex(&"a".repeat(MAX_FIND_CHARS + 1), "x"), "long pattern"),
            (
                query("a", &"x".repeat(MAX_REPLACE_CHARS + 1)),
                "long replacement",
            ),
            // Repetitions that would compile to a huge program.
            (regex(r"(\w{1000}){1000}", "x"), "too large"),
        ] {
            assert!(Matcher::new(&q).is_err(), "{why}");
        }
        // The reason is the engine's last line, not its drawing of the pattern.
        let err = Matcher::new(&regex("(unclosed", "x")).unwrap_err();
        assert_eq!(
            err,
            "Not a regular expression Mosaic can run: unclosed group."
        );
        // A pattern that matches nothing only in some places is refused where it does.
        let boundary = Matcher::new(&regex(r"\b", "x")).unwrap();
        assert!(boundary.scan("word", usize::MAX).is_err());
        assert!(boundary.scan("", usize::MAX).unwrap().found.is_empty());
        // What stalls a backtracking engine is linear here: (a+)+$ on a long run of a's and a b.
        let slow = Matcher::new(&regex("(a+)+$", "x")).unwrap();
        let text = format!("{}b", "a".repeat(200_000));
        let started = std::time::Instant::now();
        assert!(slow.scan(&text, usize::MAX).unwrap().found.is_empty());
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
    }

    #[test]
    fn a_replacement_that_names_groups_is_never_built_past_the_limit() {
        // Each `$0` copies the whole match: 2,500 of them on a 2 MB note would be 5 GB. The scan
        // stops as soon as the text would pass what a file may hold, having built next to nothing.
        let note = "x".repeat(MAX_RESULT_BYTES);
        let started = std::time::Instant::now();
        let whole = Matcher::new(&regex("(?s).+", &"$0".repeat(2_500))).unwrap();
        let scan = whole.scan(&note, usize::MAX).unwrap();
        assert!(scan.too_large && !scan.more);
        assert!(scan.found.is_empty());
        // Many small matches, each growing a hundredfold: stopped when their sum is too much.
        let each = Matcher::new(&regex("(x{1000})", &"$1".repeat(100))).unwrap();
        let scan = each.scan(&note, usize::MAX).unwrap();
        assert!(scan.too_large);
        let built: usize = scan.found.iter().map(|f| f.replacement.len()).sum();
        assert!(built <= MAX_RESULT_BYTES, "{built}");
        assert_eq!(scan.found.len(), MAX_RESULT_BYTES / 100_000);
        // Text without groups is bounded the same way.
        let plain = Matcher::new(&query("x", &"y".repeat(MAX_REPLACE_CHARS))).unwrap();
        let scan = plain.scan(&note, usize::MAX).unwrap();
        assert!(scan.too_large);
        assert_eq!(scan.found.len(), MAX_RESULT_BYTES / MAX_REPLACE_CHARS);
        assert!(
            started.elapsed() < std::time::Duration::from_secs(5),
            "{:?}",
            started.elapsed()
        );

        // Exactly what a file may hold is not too much, and one byte more is.
        let fits = Matcher::new(&regex("a", "$0$0")).unwrap();
        let half = "a".repeat(MAX_RESULT_BYTES / 2);
        let scan = fits.scan(&half, usize::MAX).unwrap();
        assert!(!scan.too_large);
        assert_eq!(scan.rewritten(|_| true).len(), MAX_RESULT_BYTES);
        let over = format!("{half}a");
        assert!(fits.scan(&over, usize::MAX).unwrap().too_large);
        // A change left out is found and counted without its text: only the chosen ones weigh.
        let scan = whole.scan_chosen(&note, usize::MAX, |_| false).unwrap();
        assert!(!scan.too_large);
        assert_eq!(scan.found.len(), 1);
        assert_eq!(scan.found[0].replacement, "");
        assert_eq!(scan.rewritten(|_| false), note);
        let scan = each
            .scan_chosen(&note, usize::MAX, |index| index == 2_000)
            .unwrap();
        assert!(!scan.too_large);
        assert_eq!(scan.found.len(), MAX_RESULT_BYTES / 1_000);
        assert_eq!(
            scan.rewritten(|index| index == 2_000).len(),
            MAX_RESULT_BYTES + 99_000
        );
        // A match that stays as it is is not a change, however little room is left.
        let same = Matcher::new(&regex("(a+)|(b+)", "$1$1$2")).unwrap();
        let text = format!("{}{}", "a".repeat(MAX_RESULT_BYTES / 2 - 2), "b".repeat(64));
        let scan = same.scan(&text, usize::MAX).unwrap();
        assert_eq!(
            (scan.found.len(), scan.more, scan.too_large),
            (1, false, false)
        );
    }

    #[test]
    fn a_change_that_changes_nothing_is_not_one_and_the_limit_is_kept() {
        // Same text, another case: only the ones spelled differently change.
        let scan_of = |q: &ReplaceQuery, text: &str, limit| {
            let m = Matcher::new(q).unwrap();
            let scan = m.scan(text, limit).unwrap();
            (scan.found.len(), scan.more, scan.rewritten(|_| true))
        };
        assert_eq!(
            scan_of(&query("mosaic", "Mosaic"), "mosaic Mosaic MOSAIC\n", 10),
            (2, false, "Mosaic Mosaic Mosaic\n".to_string())
        );
        assert_eq!(scan_of(&query("a", "a"), "a a a\n", 10).0, 0);
        // The limit counts changes; `more` says there are others.
        assert_eq!(
            scan_of(&query("a", "b"), "a a a\n", 2),
            (2, true, "b b a\n".to_string())
        );
        assert_eq!(
            scan_of(&query("a", "b"), "a a\n", 2),
            (2, false, "b b\n".to_string())
        );
    }

    #[test]
    fn a_preview_shows_each_change_on_its_line() {
        let text = "# Title\n\n  - an old thing, old\nlast old\n";
        let shown = Matcher::new(&query("old", "new"))
            .unwrap()
            .scan(text, usize::MAX)
            .unwrap()
            .shown();
        let lines: Vec<(usize, usize, &str, &str)> = shown
            .iter()
            .map(|m| (m.index, m.line, m.before.as_str(), m.after.as_str()))
            .collect();
        assert_eq!(
            lines,
            [
                (0, 3, "- an ", " thing, old"),
                (1, 3, "- an old thing, ", ""),
                (2, 4, "last ", ""),
            ]
        );
        assert_eq!(
            (shown[0].matched.as_str(), shown[0].replacement.as_str()),
            ("old", "new")
        );
        // Long lines and long matches are cut, on character boundaries.
        let long = format!("{}é old {}\n", "é".repeat(100), "ü".repeat(100));
        let shown = Matcher::new(&query("old", &"n".repeat(200)))
            .unwrap()
            .scan(&long, usize::MAX)
            .unwrap()
            .shown();
        assert_eq!(shown[0].before, format!("…{} ", "é".repeat(59)));
        assert_eq!(shown[0].after, format!(" {}…", "ü".repeat(59)));
        assert_eq!(shown[0].replacement, format!("{}…", "n".repeat(120)));
        // A match over several lines: the first line before it, the last after it.
        let shown = Matcher::new(&regex(r"b\r?\nc", "x"))
            .unwrap()
            .scan("a\r\nab\r\ncd\r\n", usize::MAX)
            .unwrap()
            .shown();
        assert_eq!(
            (
                shown[0].line,
                shown[0].before.as_str(),
                shown[0].matched.as_str(),
                shown[0].after.as_str()
            ),
            (2, "a", "b\r\nc", "d")
        );
    }

    #[test]
    fn a_change_is_written_on_one_line() {
        let shown = Matcher::new(&regex(r"b\r?\nc", r"x\ny"))
            .unwrap()
            .scan("a\r\nab\r\ncd\r\n", usize::MAX)
            .unwrap()
            .shown();
        assert_eq!(shown[0].diff_line(), "2: a[-b↵c-]{+x↵y+}d");
        let shown = Matcher::new(&query("old", ""))
            .unwrap()
            .scan("an old thing\n", usize::MAX)
            .unwrap()
            .shown();
        assert_eq!(shown[0].diff_line(), "1: an [-old-] thing");
    }

    #[test]
    fn only_the_chosen_changes_are_made() {
        let scan = Matcher::new(&query("a", "b")).unwrap();
        let scan = scan.scan("a1 a2 a3\n", usize::MAX).unwrap();
        assert_eq!(scan.rewritten(|i| i != 1), "b1 a2 b3\n");
        assert_eq!(scan.rewritten(|_| false), "a1 a2 a3\n");
    }

    #[test]
    fn the_summary_names_what_was_done() {
        assert_eq!(summary(&query("old", "new")), "Replaced “old” with “new”");
        assert_eq!(summary(&query("old", "")), "Removed “old”");
        assert_eq!(summary(&regex(r"\d+", "n")), r"Replaced /\d+/ with “n”");
        assert_eq!(
            summary(&query(&"x".repeat(50), "a\nb")),
            format!("Replaced “{}…” with “a b”", "x".repeat(40))
        );
    }
}
