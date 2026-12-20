/**
 * Long lists of rows (search results, the replace preview). Rows are added as the list is scrolled
 * toward its end, a page at a time, and never taken away, which is what keeps the list small. So a
 * focused row stays mounted, and the row a key moves to can always take focus: the arrow keys go
 * one row, Home and End to the first and last row on hand, and past the last row the next page is
 * added. The rows are not given the file tree's `content-visibility: auto`: their heights vary,
 * and in WebKit rows above then took their real height late and the list jumped while scrolling up.
 */

/** Whether `box` is scrolled to within a screen of its end, where the next rows are added. */
export function nearEnd(box: HTMLElement) {
  return box.scrollTop + 2 * box.clientHeight >= box.scrollHeight;
}

/** The rows of `list`, and the index of the one holding `target` (-1 when none does). */
export function rowsOf(list: HTMLElement, target: EventTarget | null) {
  const rows = [...list.children].filter((child): child is HTMLElement => child.getAttribute("role") === "listitem");
  const row = target instanceof Element ? target.closest('[role="listitem"]') : null;
  return { rows, at: row ? rows.indexOf(row as HTMLElement) : -1 };
}

/** Where `key` moves from row `at` of `count`: -1 is above the first, `count` past the last. Null
 * for any other key. */
export function rowFor(key: string, at: number, count: number): number | null {
  if (key === "ArrowDown") return at + 1;
  if (key === "ArrowUp") return at - 1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/** Focuses the first control in `row` that `control` names, scrolling it into view at once. */
export function focusRow(row: Element | undefined, control: string) {
  row?.querySelector<HTMLElement>(control)?.focus();
}
