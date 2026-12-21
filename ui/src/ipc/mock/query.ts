// A small subset of the core's query language, for `queryNotes`, and a note's properties and tags.

import type { QueryResult, QueryRow } from "../types";
import { parse as parseYaml } from "yaml";
import { taskLabel } from "../../views/taskBoardModel";
import { taskStatus } from "../../taskMarks";
import { files } from "./files";
import { TAG_RE } from "../../links";
import { mockDay, mockTasks, mockWorkflow } from "./days";

/** `tags` without repeats, ignoring case; the first spelling stays. */
export function uniqueTags(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.filter((t) => !seen.has(t.toLowerCase()) && !!seen.add(t.toLowerCase()));
}

/**
 * The strings of a frontmatter list property, like the core's `yaml_strings`: a YAML list (items
 * whole, numbers as text) or one comma-separated string. With `stripHash`, a leading `#` goes
 * (tags may be written `#tag`); aliases keep theirs.
 */
export function frontmatterStrings(value: unknown, stripHash: boolean): string[] {
  const clean = (s: string) => (stripHash ? s.trim().replace(/^#+/, "") : s.trim());
  const items =
    typeof value === "string"
      ? value.split(",").map(clean)
      : Array.isArray(value)
        ? value.flatMap((i) => (typeof i === "string" ? [clean(i)] : typeof i === "number" ? [String(i)] : []))
        : [];
  return items.filter((s) => s !== "");
}

const FRONTMATTER = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;

/** A note's frontmatter properties, without parsing anything else. */
export function mockFrontmatter(content: string): { props: Record<string, unknown>; body: string } {
  const fm = FRONTMATTER.exec(content);
  let props: Record<string, unknown> = {};
  try {
    const parsed = fm && parseYaml(fm[1] ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) props = parsed as Record<string, unknown>;
  } catch {
    /* keep empty */
  }
  return { props, body: fm ? content.slice(fm[0].length) : content };
}

/**
 * Where the inline #tags of a note's body are (each without its `#`), close to the core's parser:
 * not in fenced code or inline code. Simpler than core's: it still reads tags inside links
 * (`[x](#y)`) and on `<!-- ai: … -->` lines, keeps a byte order mark, and doesn't treat fences
 * nested in list items as code.
 */
function inlineTagRanges(body: string): [number, number][] {
  const ranges: [number, number][] = [];
  let fence: string | null = null;
  let offset = 0;
  for (const line of body.split("\n")) {
    const at = offset;
    offset += line.length + 1;
    const f = /^([ \t]*)(`{3,}|~{3,})/.exec(line);
    if (f && f[1].length <= 3) {
      if (fence === null) {
        fence = f[2];
        continue;
      }
      if (f[2][0] === fence[0] && f[2].length >= fence.length) {
        fence = null;
        continue;
      }
    }
    if (fence !== null) continue;
    const scan = line.replace(/(`+)[^`]*?\1/g, (code) => " ".repeat(code.length));
    for (const m of scan.matchAll(TAG_RE)) {
      const start = at + m.index + m[1].length + 1;
      ranges.push([start, start + m[2].length]);
    }
  }
  return ranges;
}

/**
 * Where a note's tags are written, like the ranges the core's parser reports: its frontmatter (the
 * YAML between the fences) and each inline #tag, without the `#`.
 */
export function mockTagRanges(content: string): { frontmatter: [number, number] | null; tags: [number, number][] } {
  const fm = FRONTMATTER.exec(content);
  const body = fm ? fm[0].length : 0;
  const yaml = fm ? content.indexOf("\n") + 1 : 0;
  return {
    frontmatter: fm ? [yaml, yaml + (fm[1]?.length ?? 0)] : null,
    tags: inlineTagRanges(content.slice(body)).map(([start, end]) => [start + body, end + body]),
  };
}

/**
 * A note's frontmatter properties and its tags, like the core's parser: frontmatter `tags`/`tag`
 * first, then the body's inline `#tags`, each once whatever its case, as first written.
 */
export function mockPropsAndTags(content: string): { props: Record<string, unknown>; tags: string[] } {
  const { props, body } = mockFrontmatter(content);
  const tags = uniqueTags([
    ...Object.entries(props).flatMap(([k, v]) => (k === "tags" || k === "tag" ? frontmatterStrings(v, true) : [])),
    ...inlineTagRanges(body).map(([start, end]) => body.slice(start, end)),
  ]);
  return { props, tags };
}

/** A small subset of the core's query language (tag:, folder:, field=value and friends, sort:, limit:, show:). */
export function mockQuery(q: string): QueryResult {
  const tokens = q.match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  let rows: QueryRow[] = [...files].map(([path, f]) => {
    const { props, tags } = mockPropsAndTags(f.content);
    return { path, title: path.split("/").pop()!.replace(/\.md$/, ""), modified: f.mtime, tags, props };
  });
  const columns: string[] = [];
  const sort: [string, boolean][] = [];
  let limit = 100;
  const taskToken = tokens.find((t) => t.startsWith("task:"));
  if (taskToken) {
    const wanted = taskToken.slice(5).split("|");
    rows = rows.flatMap((r) =>
      mockTasks(r.path, files.get(r.path)!.content)
        .filter((t) => wanted.includes("all") || wanted.includes(taskStatus(t.mark)))
        .map((t) => ({
          ...r,
          task: { ...t, status: taskStatus(t.mark), text: taskLabel(t.text), workflow: mockWorkflow(t.text, t.mark) },
        })),
    );
  }
  const value = (r: QueryRow, f: string) =>
    f === "title"
      ? r.title
      : f === "path"
        ? r.path
        : r.task && f in r.task
          ? r.task[f as keyof typeof r.task]
          : (r.props as Record<string, unknown>)[f];
  for (const tok of tokens) {
    const t = tok.replace(/"/g, "");
    let m: RegExpExecArray | null;
    if (t.startsWith("task:")) continue;
    if ((m = /^(-?)tag:(.+)$/.exec(t))) {
      const want = m[2].split("|");
      rows = rows.filter(
        (r) => r.tags.some((x) => want.some((w) => x === w || x.startsWith(`${w}/`))) !== (m![1] === "-"),
      );
    } else if ((m = /^folder:(.+)$/.exec(t))) rows = rows.filter((r) => r.path.startsWith(`${m![1]}/`));
    else if ((m = /^sort:(-?)(.+)$/.exec(t))) sort.push([m[2], m[1] === "-"]);
    else if ((m = /^limit:(\d+)$/.exec(t))) limit = Number(m[1]);
    else if ((m = /^show:(.+)$/.exec(t))) columns.push(...m[1].split(","));
    else if ((m = /^([\w.-]+)(!=|=|>|<|~)(.+)$/.exec(t))) {
      const [, f, op, v] = m;
      if (!columns.includes(f)) columns.push(f);
      rows = rows.filter((r) => {
        const x = String(value(r, f) ?? "").toLowerCase();
        const relative = /^today([+-]\d+)?$/i.exec(v);
        const date = new Date();
        if (relative) date.setDate(date.getDate() + Number(relative[1] ?? 0));
        const y = relative ? mockDay(date) : v.toLowerCase();
        return op === "="
          ? x === y
          : op === "!="
            ? x !== y
            : op === ">"
              ? x > y
              : op === "<"
                ? x < y && x !== ""
                : x.includes(y);
      });
    } else
      rows = rows.filter((r) => (r.task?.text ?? files.get(r.path)!.content).toLowerCase().includes(t.toLowerCase()));
  }
  for (const [f, desc] of sort.reverse())
    rows.sort((a, b) => String(value(a, f) ?? "").localeCompare(String(value(b, f) ?? "")) * (desc ? -1 : 1));
  return { columns, rows: rows.slice(0, limit), total: rows.length };
}
