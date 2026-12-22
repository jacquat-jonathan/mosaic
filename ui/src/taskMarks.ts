// Checklist items in notes: how the editor formats and toggles them. They are not tasks (those are on
// the Board), and core doesn't read them. Any one character between the brackets makes a checklist
// line. `[ ]` is open, `[x]` or `[X]` done, `[>]` moved to another day, `[-]` cancelled; any other
// mark (`[/]`, …) is open. Only `[ ]`, `[x]` and `[X]` are checkboxes you can click.
// fixtures/markdown.json `taskLines` holds the cases.

/** A task's box with any mark, for building patterns: `[ ]`, `[x]`, `[>]`, `[-]`, … */
export const TASK_BOX = String.raw`\[.\]`;

/** The boxes a click toggles between open and done. */
export const CHECKBOX_RE = /^\[[ xX]\]$/;

export type TaskStatus = "open" | "done" | "moved" | "cancelled";

export function taskStatus(mark: string): TaskStatus {
  return mark === "x" || mark === "X" ? "done" : mark === ">" ? "moved" : mark === "-" ? "cancelled" : "open";
}

const TASK_LINE_RE = /^([ \t]*)(?:[-*+]|\d+[.)])[ \t]+\[(.)\](?:[ \t]+(.*))?$/u;

/** A task line's indentation, mark and trimmed text, or null when `line` isn't one. */
export function parseTaskLine(line: string): { indent: string; mark: string; text: string } | null {
  const m = TASK_LINE_RE.exec(line);
  return m ? { indent: m[1], mark: m[2], text: (m[3] ?? "").trim() } : null;
}
