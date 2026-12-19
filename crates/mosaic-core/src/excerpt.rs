//! Part of a text file: one section of a note, or a range of lines.
//!
//! An agent that needs one section of a long note should not pay for the whole note. Lines are
//! numbered from 1, as headings are in an outline, and a range includes both ends.

use crate::error::{Error, Result};
use serde::Serialize;

/// The lines a partial read returned, and how many the file has.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Part {
    /// First and last line returned (1-based, inclusive).
    pub lines: (usize, usize),
    pub total_lines: usize,
}

/// A heading as a person would name it: no `#` marks, no surrounding space, any case.
fn named(heading: &str) -> String {
    heading
        .trim()
        .trim_start_matches('#')
        .trim_end_matches('#')
        .trim()
        .to_lowercase()
}

fn count_lines(text: &str) -> usize {
    text.split_inclusive('\n').count()
}

/// Lines `start..=end` of `text`, with their line endings as written.
fn cut(text: &str, start: usize, end: usize) -> String {
    text.split_inclusive('\n')
        .skip(start - 1)
        .take(end + 1 - start)
        .collect()
}

/// The section under `heading`: from its heading line to the line before the next heading of the
/// same or a higher level. The first heading with that text wins. `Err` holds the note's headings
/// when none matches, so the caller can say what there is.
pub fn section(text: &str, heading: &str) -> std::result::Result<(String, Part), Vec<String>> {
    let headings = crate::parse::parse(text).headings;
    let wanted = named(heading);
    let Some(at) = headings.iter().position(|h| named(&h.text) == wanted) else {
        return Err(headings.into_iter().map(|h| h.text).collect());
    };
    let total = count_lines(text);
    let start = headings[at].line;
    let end = headings[at + 1..]
        .iter()
        .find(|h| h.level <= headings[at].level)
        .map_or(total, |h| h.line - 1);
    Ok((
        cut(text, start, end),
        Part {
            lines: (start, end),
            total_lines: total,
        },
    ))
}

/// A range written `40-80`, `40-` (to the end) or `40` (one line).
fn range(spec: &str) -> Option<(usize, Option<usize>)> {
    let spec = spec.trim();
    let number = |s: &str| s.trim().parse::<usize>().ok().filter(|n| *n >= 1);
    match spec.split_once('-') {
        None => number(spec).map(|n| (n, Some(n))),
        Some((from, "")) => number(from).map(|n| (n, None)),
        Some((from, to)) => {
            let (from, to) = (number(from)?, number(to)?);
            (to >= from).then_some((from, Some(to)))
        }
    }
}

/// The lines `spec` names. A range that ends past the file stops at its last line; one that
/// starts past it is an error that says how long the file is.
pub fn lines(text: &str, spec: &str) -> Result<(String, Part)> {
    let Some((start, end)) = range(spec) else {
        return Err(Error::Invalid(format!(
            "lines `{spec}` is not a range: write `40-80`, `40-` or `40` (lines count from 1)"
        )));
    };
    let total = count_lines(text);
    if start > total {
        return Err(Error::Invalid(format!(
            "lines `{spec}` start past the end: the file has {total} lines"
        )));
    }
    let end = end.map_or(total, |e| e.min(total));
    Ok((
        cut(text, start, end),
        Part {
            lines: (start, end),
            total_lines: total,
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOTE: &str = "---\ntitle: Plan\n---\n# Plan\nintro\n## Goals\none\n### Detail\ntwo\n## Risks\nthree\n# Appendix\nfour\n";

    #[test]
    fn a_section_runs_to_the_next_heading_of_its_level_or_above() {
        let (text, part) = section(NOTE, "Goals").unwrap();
        assert_eq!(text, "## Goals\none\n### Detail\ntwo\n");
        assert_eq!(
            part,
            Part {
                lines: (6, 9),
                total_lines: 13
            }
        );
        let (text, part) = section(NOTE, "Detail").unwrap();
        assert_eq!(text, "### Detail\ntwo\n");
        assert_eq!(part.lines, (8, 9));
        // A top-level section holds its subsections and stops at the next top-level heading.
        assert_eq!(section(NOTE, "plan").unwrap().1.lines, (4, 11));
        // The last section runs to the end of the file.
        assert_eq!(section(NOTE, "Appendix").unwrap().1.lines, (12, 13));
    }

    #[test]
    fn a_heading_is_named_loosely_and_a_missing_one_lists_what_there_is() {
        assert_eq!(section(NOTE, "  ## RISKS ").unwrap().0, "## Risks\nthree\n");
        assert_eq!(
            section(NOTE, "Budget").unwrap_err(),
            ["Plan", "Goals", "Detail", "Risks", "Appendix"]
        );
    }

    #[test]
    fn a_heading_in_a_code_block_is_not_a_section() {
        let text = "# A\n```\n# not a heading\n```\nbody\n# B\n";
        assert_eq!(
            section(text, "A").unwrap().0,
            "# A\n```\n# not a heading\n```\nbody\n"
        );
        assert!(section(text, "not a heading").is_err());
    }

    #[test]
    fn line_ranges_include_both_ends_and_stop_at_the_file() {
        let text = "a\nb\nc\nd";
        assert_eq!(
            lines(text, "2-3").unwrap(),
            (
                "b\nc\n".to_string(),
                Part {
                    lines: (2, 3),
                    total_lines: 4
                }
            )
        );
        assert_eq!(lines(text, "3-").unwrap().0, "c\nd");
        assert_eq!(lines(text, " 4 ").unwrap().0, "d");
        assert_eq!(lines(text, "3-99").unwrap().1.lines, (3, 4));
    }

    #[test]
    fn a_bad_range_says_what_is_wrong() {
        for spec in ["", "0", "0-3", "3-2", "a-b", "-4", "1-2-3"] {
            let e = lines("a\nb\n", spec).unwrap_err();
            assert_eq!(e.code(), "invalid", "{spec}");
            assert!(e.to_string().contains("not a range"), "{spec}: {e}");
        }
        let e = lines("a\nb\n", "5-9").unwrap_err();
        assert!(e.to_string().contains("the file has 2 lines"), "{e}");
    }
}
