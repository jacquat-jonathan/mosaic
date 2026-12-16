// A small subset of the core's query language, for `queryNotes`, and a note's properties and tags.

import type { QueryResult, QueryRow } from "../types";
import { parse as parseYaml } from "yaml";
import { taskLabel } from "../../views/taskBoardModel";
import { taskStatus } from "../../taskMarks";
import { files } from "./files";
import { mockDay, mockTasks, mockWorkflow } from "./days";

/** `tags` without repeats, ignoring case; the first spelling stays. */
export function uniqueTags(tags: string[]): string[] {
  const seen = new Set<string>();
  return tags.filter((t) => !seen.has(t.toLowerCase()) && !!seen.add(t.toLowerCase()));
}

/** A note's frontmatter properties and its tags (frontmatter `tags:` first, then inline `#tags`). */
export function mockPropsAndTags(content: string): { props: Record<string, unknown>; tags: string[] } {
  const fm = /^---\r?\n(?:([\s\S]*?)\r?\n)??---/.exec(content);
  let props: Record<string, unknown> = {};
  try {
    props = (fm && (parseYaml(fm[1] ?? "") as Record<string, unknown>)) || {};
  } catch {
    /* keep empty */
  }
  const tags = [
    ...(Array.isArray(props.tags) ? props.tags.map(String) : []),
    ...[...content.matchAll(/(?:^|\s)#([\w/-]+)/g)].map((m) => m[1]),
  ];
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
