// The mock's find and replace in one file's text, like the core's
// (crates/mosaic-core/src/replace.rs). Both run the cases in fixtures/replace.json.
//
// The core runs Rust's regex crate and the mock JavaScript's RegExp. They read the patterns people
// usually write the same way; where they differ the core is right: `\w` and `\d` are ASCII-only
// here, and the mock refuses look-around and back-references by their spelling, not by parsing.

import type { ReplaceMatch, ReplaceQuery } from "../bindings";

export const MAX_FIND_CHARS = 1_000;
export const MAX_REPLACE_CHARS = 10_000;
/** The most replacements one run previews and makes. */
export const MATCH_CAP = 5_000;
const CONTEXT_CHARS = 60;
const SHOWN_CHARS = 120;

const EMPTY_MATCH =
  "This pattern can match nothing at all (as a* or ^ do), so it would put the replacement between every character. Make it match at least one character.";

/** A piece of a replacement: text as it is, or what a group matched (by number or by name). */
type Part = string | { group: number } | { name: string };

interface Found {
  start: number;
  end: number;
  replacement: string;
}

/** What a query changes in one file's text. */
export interface Scan {
  /** The changes, in order. A match whose replacement is the text it matched isn't one. */
  found: Found[];
  /** There are more than the limit asked for. */
  more: boolean;
  /** The changes as a preview lists them. */
  shown(): ReplaceMatch[];
  /** The text with the changes `keep` says yes to (by index). */
  rewritten(keep: (index: number) => boolean): string;
}

export interface Matcher {
  /** What the query changes in `text`, up to `limit` changes. Throws when a match is empty. */
  scan(text: string, limit: number): Scan;
}

const chars = (s: string) => Array.from(s);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** The pattern that finds `text` as typed; a line break in it finds either kind of line ending. */
const literalPattern = (text: string) => text.replace(/\r\n/g, "\n").split("\n").map(escapeRegExp).join("\\r?\\n");

/** What the core's word boundary calls a word character. */
const WORD = "[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]";

/** What Rust's regex crate has no syntax for, and so refuses. */
const UNSUPPORTED = /\(\?<?[=!]|\\[1-9]|\\k</;

/** A regular expression's replacement, read once: its text and the groups it names. */
function template(text: string, groups: number, names: Set<string>): Part[] {
  const group = (name: string): Part => {
    const known = /^\d+$/.test(name) ? Number(name) <= groups : names.has(name);
    if (known) return /^\d+$/.test(name) ? { group: Number(name) } : { name };
    const digits = /^\d+/.exec(name)?.[0] ?? "";
    throw digits && digits.length < name.length
      ? `The pattern has no group “${name}”. To put text right after group ${digits}, write \${${digits}}${name.slice(digits.length)}.`
      : `The pattern has no group “${name}”.`;
  };
  const parts: Part[] = [];
  let plain = "";
  const source = text.replace(/\r\n/g, "\n");
  for (let i = 0; i < source.length; ) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "\\") {
      const escaped = next === "n" ? "\n" : next === "t" ? "\t" : next === "\\" ? "\\" : null;
      plain += escaped ?? "\\";
      i += escaped === null ? 1 : 2;
    } else if (c === "$") {
      if (next === "$") {
        plain += "$";
        i += 2;
        continue;
      }
      const rest = source.slice(i + 1);
      const braced = /^\{([^}]*)\}/.exec(rest);
      const bare = /^[0-9A-Za-z_]+/.exec(rest);
      const name = next === "{" ? (braced?.[1] ?? "") : (bare?.[0] ?? "");
      if (!name) {
        // A dollar sign that names nothing is a dollar sign.
        plain += "$";
        i += 1;
        continue;
      }
      if (plain) parts.push(plain);
      plain = "";
      parts.push(group(name));
      i += 1 + (next === "{" ? braced![0].length : name.length);
    } else {
      plain += c;
      i += 1;
    }
  }
  if (plain) parts.push(plain);
  return parts;
}

const tail = (s: string, n: number) => {
  const all = chars(s);
  return all.length <= n ? s : `…${all.slice(all.length - n).join("")}`;
};
const head = (s: string, n: number) => {
  const all = chars(s);
  return all.length <= n ? s : `${all.slice(0, n).join("")}…`;
};

/** Reads a query. Throws, as a message for the person who typed it, why it can't run. */
export function matcher(q: ReplaceQuery): Matcher {
  if (!q.find) throw "Type the text to find.";
  if (chars(q.find).length > MAX_FIND_CHARS) throw `The text to find is limited to ${MAX_FIND_CHARS} characters.`;
  if (chars(q.replace).length > MAX_REPLACE_CHARS)
    throw `The replacement is limited to ${MAX_REPLACE_CHARS} characters.`;
  // Rust names a group `(?P<name>…)` or `(?<name>…)`; JavaScript only the second way.
  const pattern = q.regex ? q.find.replace(/\(\?P</g, "(?<") : literalPattern(q.find);
  const flags = `gmu${q.match_case ? "" : "i"}`;
  const build = (source: string) => {
    if (q.regex && UNSUPPORTED.test(q.find))
      throw "Not a regular expression Mosaic can run: look-around and back-references are not supported.";
    try {
      return new RegExp(source, flags);
    } catch (cause) {
      throw `Not a regular expression Mosaic can run: ${String((cause as Error).message).replace(/^Invalid regular expression: (\/.*\/[a-z]*: )?/, "")}.`;
    }
  };
  // The pattern as typed first, so a mistake in it is reported about what was typed.
  let re = build(pattern);
  if (q.whole_word) re = build(`(?<!${WORD})(?:${pattern})(?!${WORD})`);
  if (new RegExp(re.source, flags.replace("g", "")).test("")) throw EMPTY_MATCH;
  const groups = new RegExp(`${pattern}|`, flags).exec("")!.length - 1;
  const names = new Set([...pattern.matchAll(/\(\?<([A-Za-z_][A-Za-z0-9_]*)>/g)].map((m) => m[1]));
  const parts: Part[] = q.regex ? template(q.replace, groups, names) : [q.replace.replace(/\r\n/g, "\n")];
  const expand = (m: RegExpExecArray) =>
    parts
      .map((part) =>
        typeof part === "string" ? part : "group" in part ? (m[part.group] ?? "") : (m.groups?.[part.name] ?? ""),
      )
      .join("");

  return {
    scan(text, limit) {
      // A byte-order mark is never matched and always kept.
      const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
      const body = text.slice(bom.length);
      // A file writes its line breaks one way: the way of its first.
      const firstBreak = body.indexOf("\n");
      const crlf = firstBreak > 0 && body[firstBreak - 1] === "\r";
      const found: Found[] = [];
      let more = false;
      re.lastIndex = 0;
      for (let m = re.exec(body); m; m = re.exec(body)) {
        if (m[0] === "") throw EMPTY_MATCH;
        const expanded = expand(m);
        const replacement = crlf ? expanded.replace(/\n/g, "\r\n") : expanded;
        if (replacement === m[0]) continue;
        if (found.length >= limit) {
          more = true;
          break;
        }
        found.push({ start: m.index, end: m.index + m[0].length, replacement });
      }
      return {
        found,
        more,
        shown() {
          let line = 1;
          let counted = 0;
          return found.map((f, index) => {
            line += body.slice(counted, f.start).split("\n").length - 1;
            counted = f.start;
            const lineStart = f.start === 0 ? 0 : body.lastIndexOf("\n", f.start - 1) + 1;
            const nextBreak = body.indexOf("\n", f.end);
            const after = body.slice(f.end, nextBreak < 0 ? body.length : nextBreak).replace(/\r$/, "");
            return {
              index,
              line,
              before: tail(body.slice(lineStart, f.start).replace(/^[ \t]+/, ""), CONTEXT_CHARS),
              matched: head(body.slice(f.start, f.end), SHOWN_CHARS),
              replacement: head(f.replacement, SHOWN_CHARS),
              after: head(after.replace(/[ \t]+$/, ""), CONTEXT_CHARS),
            };
          });
        },
        rewritten(keep) {
          let out = bom;
          let at = 0;
          found.forEach((f, index) => {
            if (!keep(index)) return;
            out += body.slice(at, f.start) + f.replacement;
            at = f.end;
          });
          out += body.slice(at);
          // A file that ended with a line break still ends with one.
          if (body.endsWith("\n") && !out.endsWith("\n")) out += crlf ? "\r\n" : "\n";
          return out;
        },
      };
    },
  };
}

/** "old" as an operation's summary names it: on one line, cut when long. */
const named = (text: string) => head(text.replace(/[\r\n]/g, " "), 40);

/** What a run did, for the history: `Replaced “old” with “new”`, `Removed “old”`. */
export function replaceSummary(q: ReplaceQuery): string {
  const find = q.regex ? `/${named(q.find)}/` : `“${named(q.find)}”`;
  return q.replace ? `Replaced ${find} with “${named(q.replace)}”` : `Removed ${find}`;
}
