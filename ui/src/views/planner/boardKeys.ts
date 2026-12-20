/**
 * The Board from the keyboard: what a key pressed on a card means. It works on card ids alone, in
 * the order the Board shows them, and answers with an intent the Board carries out. No DOM in
 * here: a card that isn't drawn (a long column showing only what fits) still has its place.
 */

/** A column of one lane, with its cards from top to bottom. */
export interface BoardColumnOrder<Status extends string = string> {
  /** The lane's key: an epic id, or the key of the lane without one. */
  lane: string;
  status: Status;
  ids: readonly string[];
}

/** What the Board shows: every lane from top to bottom, and the columns of the lanes that are open. */
export interface BoardOrder<Status extends string = string> {
  lanes: readonly string[];
  statuses: readonly Status[];
  columns: readonly BoardColumnOrder<Status>[];
}

export type BoardKey = { key: string; altKey?: boolean; shiftKey?: boolean; metaKey?: boolean; ctrlKey?: boolean };

export type BoardIntent<Status extends string = string> =
  /** Move the focus to another card. */
  | { kind: "focus"; id: string }
  /** Put the card before `before`, or last in its column when `before` is null. */
  | { kind: "reorder"; id: string; before: string | null; position: number; of: number }
  /** Move the card to another column of its lane. */
  | { kind: "status"; id: string; status: Status }
  /** Move the card to the same column of another lane. */
  | { kind: "lane"; id: string; lane: string }
  /** The key asks for a move there is no room for. */
  | { kind: "edge"; id: string; edge: "first" | "last" | "first-status" | "last-status" | "first-lane" | "last-lane" };

/** The column a card is in, or undefined when the Board doesn't show it. */
export function columnOf<Status extends string>(order: BoardOrder<Status>, id: string) {
  return order.columns.find((column) => column.ids.includes(id));
}

/**
 * The card of a column that Tab stops on: the one last focused there while it is still in the
 * column, otherwise the first.
 */
export function columnTabStop(ids: readonly string[], remembered: string | undefined): string | undefined {
  return remembered !== undefined && ids.includes(remembered) ? remembered : ids[0];
}

/** The card nearest to row `index` in the nearest column with cards, looking from `from` in steps of `step`. */
function nearestInLane<Status extends string>(
  order: BoardOrder<Status>,
  lane: string,
  from: number,
  step: -1 | 1,
  index: number,
): string | undefined {
  for (let at = from; at >= 0 && at < order.statuses.length; at += step) {
    const ids = order.columns.find((column) => column.lane === lane && column.status === order.statuses[at])?.ids;
    if (ids?.length) return ids[Math.min(index, ids.length - 1)];
  }
  return undefined;
}

/** The first or last card of the column nearest to `statusIndex` in the next lane, in direction `step`, that has cards. */
function nearestInLanes<Status extends string>(
  order: BoardOrder<Status>,
  lane: string,
  statusIndex: number,
  step: -1 | 1,
): string | undefined {
  for (let at = order.lanes.indexOf(lane) + step; at >= 0 && at < order.lanes.length; at += step) {
    const columns = order.columns.filter((column) => column.lane === order.lanes[at] && column.ids.length);
    if (!columns.length) continue;
    const distance = (column: BoardColumnOrder<Status>) =>
        Math.abs(order.statuses.indexOf(column.status) - statusIndex),
      nearest = columns.reduce((best, column) => (distance(column) < distance(best) ? column : best));
    return step > 0 ? nearest.ids[0] : nearest.ids.at(-1);
  }
  return undefined;
}

/**
 * What a key pressed on card `id` asks for:
 * - arrows move the focus: up and down in the column (and on to the lane above or below), left
 *   and right to the nearest card of the neighbouring column; Home and End to the column's ends;
 * - Alt+Up / Alt+Down move the card within its column;
 * - Alt+Left / Alt+Right move it to the previous or next status;
 * - Alt+Shift+Up / Alt+Shift+Down move it to the lane above or below.
 *
 * `null` when the key means nothing here, or there is no card to go to.
 */
export function boardKeyIntent<Status extends string>(
  order: BoardOrder<Status>,
  id: string,
  { key, altKey = false, shiftKey = false, metaKey = false, ctrlKey = false }: BoardKey,
): BoardIntent<Status> | null {
  if (metaKey || ctrlKey) return null;
  const column = columnOf(order, id);
  if (!column) return null;
  const index = column.ids.indexOf(id),
    statusIndex = order.statuses.indexOf(column.status),
    focus = (target: string | undefined): BoardIntent<Status> | null => (target ? { kind: "focus", id: target } : null);
  if (altKey && shiftKey) {
    if (key !== "ArrowUp" && key !== "ArrowDown") return null;
    const lane = order.lanes[order.lanes.indexOf(column.lane) + (key === "ArrowUp" ? -1 : 1)];
    return lane === undefined
      ? { kind: "edge", id, edge: key === "ArrowUp" ? "first-lane" : "last-lane" }
      : { kind: "lane", id, lane };
  }
  if (altKey) {
    switch (key) {
      case "ArrowUp":
        return index === 0
          ? { kind: "edge", id, edge: "first" }
          : { kind: "reorder", id, before: column.ids[index - 1], position: index, of: column.ids.length };
      case "ArrowDown":
        return index === column.ids.length - 1
          ? { kind: "edge", id, edge: "last" }
          : { kind: "reorder", id, before: column.ids[index + 2] ?? null, position: index + 2, of: column.ids.length };
      case "ArrowLeft":
      case "ArrowRight": {
        const status = order.statuses[statusIndex + (key === "ArrowLeft" ? -1 : 1)];
        return status === undefined
          ? { kind: "edge", id, edge: key === "ArrowLeft" ? "first-status" : "last-status" }
          : { kind: "status", id, status };
      }
      default:
        return null;
    }
  }
  if (shiftKey) return null;
  switch (key) {
    case "ArrowUp":
      return focus(column.ids[index - 1] ?? nearestInLanes(order, column.lane, statusIndex, -1));
    case "ArrowDown":
      return focus(column.ids[index + 1] ?? nearestInLanes(order, column.lane, statusIndex, 1));
    case "ArrowLeft":
      return focus(nearestInLane(order, column.lane, statusIndex - 1, -1, index));
    case "ArrowRight":
      return focus(nearestInLane(order, column.lane, statusIndex + 1, 1, index));
    case "Home":
      return focus(column.ids[0]);
    case "End":
      return focus(column.ids.at(-1));
    default:
      return null;
  }
}
