//! The guide for AI agents (`docs/AGENTS.md`), whole or by topic.
//!
//! The whole guide costs an agent about 45 KB of context. Most sessions need the ground rules and
//! one area, so the guide is served in parts: `start` (what every session needs, plus a list of
//! the rest) and one topic per area. The file stays the single source; the parts are cut from it
//! at its `##` headings, and a test makes sure every heading belongs to exactly one part.

/// The whole guide, as written.
pub const GUIDE: &str = include_str!("../../../docs/AGENTS.md");

/// One area of the guide that is read on request.
pub struct Topic {
    pub name: &'static str,
    /// When to read it, as shown in the list `start` ends with.
    pub when: &'static str,
    /// The `##` headings it owns, as written in the guide.
    sections: &'static [&'static str],
}

/// The sections every session needs.
const START: &[&str] = &["Ground rules", "File types"];

/// The name that asks for everything at once.
pub const ALL: &str = "all";

/// The name of the start without its list of topics (the skill's `reference/rules.md`).
pub const RULES: &str = "rules";

pub const TOPICS: &[Topic] = &[
    Topic {
        name: "notes",
        when: "before writing or reorganising notes: Markdown and Obsidian syntax, templates, search and query syntax, links and renames, history and undo",
        sections: &[
            "Note templates",
            "Markdown notes",
            "Search syntax",
            "Queries",
            "Links, aliases and moves",
            "History and undo",
            "Search index",
        ],
    },
    Topic {
        name: "canvas",
        when: "before creating or editing a `.canvas` board or a `.vl.json` chart",
        sections: &["Canvases (JSON Canvas 1.0)", "Charts (`.vl.json`)"],
    },
    Topic {
        name: "workflows",
        when: "before creating, changing or running agents and workflows",
        sections: &["Workflows (Tessera)"],
    },
    Topic {
        name: "planner",
        when: "before working with Board tasks, to-dos, epics, the calendar or calendar subscriptions",
        sections: &["Planner tasks", "Calendar", "Calendar subscriptions"],
    },
];

/// The guide's parts: what comes before the first `##` heading, then each section with its heading.
fn parts() -> (&'static str, Vec<(&'static str, &'static str)>) {
    let mut starts = Vec::new();
    let mut at = 0;
    let mut fenced = false;
    for line in GUIDE.split_inclusive('\n') {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        } else if !fenced && let Some(title) = line.strip_prefix("## ") {
            starts.push((at, title.trim_end()));
        }
        at += line.len();
    }
    let intro = &GUIDE[..starts.first().map_or(GUIDE.len(), |s| s.0)];
    let sections = starts
        .iter()
        .enumerate()
        .map(|(i, &(from, title))| {
            let to = starts.get(i + 1).map_or(GUIDE.len(), |s| s.0);
            (title, &GUIDE[from..to])
        })
        .collect();
    (intro, sections)
}

/// The named sections in the guide's own order, under its introduction.
fn assemble(names: &[&str]) -> String {
    let (intro, sections) = parts();
    let mut out = String::from(intro);
    for (title, text) in sections {
        if names.contains(&title) {
            out.push_str(text);
        }
    }
    // A part ends like a file: one newline, whatever blank lines separated it from the next.
    out.truncate(out.trim_end().len());
    out.push('\n');
    out
}

/// What every session needs, without the list of topics: the ground rules and the file types.
pub fn rules() -> String {
    assemble(START)
}

/// What an agent reads first: the rules, then which topic to ask for before which kind of work.
/// `how` says how a topic is asked for, e.g. "call `vault_guide` again with `topic`".
pub fn start(how: &str) -> String {
    let mut out = rules();
    out.push('\n');
    out.push_str("## More, when you need it\n\n");
    out.push_str(&format!(
        "This is the start of the guide. The rest is by topic (sections mentioned above as \"below\" are in them): {how}.\n\n"
    ));
    for topic in TOPICS {
        out.push_str(&format!("- `{}`: {}.\n", topic.name, topic.when));
    }
    out.push_str(&format!(
        "- `{ALL}`: the whole guide at once (about five times this size).\n"
    ));
    out
}

/// One topic's sections, or the whole guide for `all`. `None` for a name that isn't a topic.
pub fn topic(name: &str) -> Option<String> {
    if name == ALL {
        return Some(GUIDE.to_string());
    }
    if name == RULES {
        return Some(rules());
    }
    TOPICS
        .iter()
        .find(|t| t.name == name)
        .map(|t| assemble(t.sections))
}

/// The names `topic` accepts, for an error that lists them.
pub fn topic_names() -> String {
    let mut names = vec![RULES];
    names.extend(TOPICS.iter().map(|t| t.name));
    names.push(ALL);
    names.join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_section_of_the_guide_belongs_to_exactly_one_part() {
        let (intro, sections) = parts();
        assert!(intro.starts_with("# "), "the guide opens with its title");
        let mut owned: Vec<&str> = START.to_vec();
        owned.extend(TOPICS.iter().flat_map(|t| t.sections.iter().copied()));
        for (title, _) in &sections {
            let owners = owned.iter().filter(|o| *o == title).count();
            assert_eq!(
                owners, 1,
                "`## {title}` belongs to {owners} parts of the agent guide; add it to one in agent_guide.rs"
            );
        }
        for name in &owned {
            assert!(
                sections.iter().any(|(title, _)| title == name),
                "agent_guide.rs names `## {name}`, which the guide no longer has"
            );
        }
    }

    #[test]
    fn the_parts_add_up_to_the_whole_guide() {
        let (intro, sections) = parts();
        let whole: String = std::iter::once(intro)
            .chain(sections.iter().map(|s| s.1))
            .collect();
        assert_eq!(whole, GUIDE);
        assert_eq!(topic(ALL).as_deref(), Some(GUIDE));
    }

    #[test]
    fn the_start_is_a_fraction_of_the_guide_and_points_at_every_topic() {
        let start = start("call `vault_guide` again with `topic`");
        assert!(
            start.len() * 4 < GUIDE.len(),
            "the start is {} bytes of {}",
            start.len(),
            GUIDE.len()
        );
        assert!(start.contains("## Ground rules") && start.contains("## File types"));
        assert!(!start.contains("## Canvases"));
        for t in TOPICS {
            assert!(start.contains(&format!("- `{}`: ", t.name)));
        }
    }

    #[test]
    fn a_topic_holds_its_sections_and_nothing_else() {
        let canvas = topic("canvas").unwrap();
        assert!(canvas.starts_with("# "));
        assert!(canvas.contains("## Canvases (JSON Canvas 1.0)") && canvas.contains("## Charts"));
        assert!(!canvas.contains("## Ground rules") && !canvas.contains("## Planner tasks"));
        assert!(topic("nonsense").is_none());
        assert_eq!(
            topic_names(),
            "rules, notes, canvas, workflows, planner, all"
        );
        // Every name the skill's reference files go by is a topic name too.
        assert_eq!(topic(RULES), Some(rules()));
    }

    #[test]
    fn a_heading_inside_a_code_block_does_not_start_a_section() {
        // The guide shows Markdown examples in fences; a `## ` there is content, not structure.
        let (_, sections) = parts();
        for (title, text) in sections {
            assert!(text.starts_with(&format!("## {title}")));
            let fences = text
                .lines()
                .filter(|line| line.trim_start().starts_with("```"))
                .count();
            assert_eq!(fences % 2, 0, "`## {title}` splits a code block");
        }
    }
}
