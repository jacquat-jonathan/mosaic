import { useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import {
  boardKeyIntent,
  columnOf,
  columnTabStop,
  type BoardColumnOrder,
  type BoardIntent,
  type BoardOrder,
} from "./boardKeys";
import { announce } from "./plannerAnnouncer";
import { useKeptFocus } from "./plannerFocus";

/** A move the Board carries out, with the code a pointer drop runs. */
export type BoardMove<Status extends string> = Extract<BoardIntent<Status>, { kind: "reorder" | "status" | "lane" }>;

/**
 * The Board's keyboard: one Tab stop per column with the arrow keys moving between cards, and the
 * Alt+arrow moves. It knows cards by id and order only; the Board says how to find a card's
 * element, how to carry out a move and what things are called, so a column that draws only the
 * cards in view can plug in the same way.
 */
export function useBoardKeyboard<Status extends string>(options: {
  /** The Board's element: a key or a press in it ends the wait for a moved card. */
  root: RefObject<HTMLElement | null>;
  order: BoardOrder<Status>;
  /** Why cards can't be moved now (the archive is read-only), or null when they can. */
  refusal: string | null;
  /** The element of a card, or null while it isn't drawn. */
  cardElement(id: string): HTMLElement | null;
  /** Carries out a move. False when nothing was moved. */
  move(intent: BoardMove<Status>): Promise<boolean>;
  cardTitle(id: string): string;
  statusTitle(status: Status): string;
  laneTitle(lane: string): string;
  /** What else a move does, said after it (a column now over its limit), or "". Asked before the move. */
  note?(intent: BoardMove<Status>): string;
}) {
  const latest = useRef(options);
  latest.current = options;
  /** The card Tab stops on in each column, by `lane:status`. */
  const [stops, setStops] = useState<Record<string, string>>({});
  const focus = useKeptFocus(options.root, (id) => latest.current.cardElement(id));
  /** Each card's column, made once per order: every drawn card asks whether it is its column's Tab stop. */
  const columns = useMemo(() => {
    const byId = new Map<string, BoardColumnOrder<Status>>();
    for (const column of options.order.columns) for (const id of column.ids) byId.set(id, column);
    return byId;
  }, [options.order]);
  const tabStops = useMemo(
    () =>
      new Set(
        options.order.columns.map((column) => columnTabStop(column.ids, stops[`${column.lane}:${column.status}`])),
      ),
    [options.order, stops],
  );

  const run = async (intent: BoardMove<Status>) => {
    const { order, cardTitle, statusTitle, laneTitle, move } = latest.current,
      from = columnOf(order, intent.id);
    if (!from) return;
    const title = cardTitle(intent.id),
      // A card moved to another column goes to its end.
      landing = (lane: string, status: Status) => {
        const there = order.columns.find((column) => column.lane === lane && column.status === status);
        return there ? `, position ${there.ids.length + 1} of ${there.ids.length + 1}` : "";
      },
      said =
        intent.kind === "reorder"
          ? `${title} moved to position ${intent.position} of ${intent.of} in ${statusTitle(from.status)}.`
          : intent.kind === "status"
            ? `${title} moved to ${statusTitle(intent.status)}${landing(from.lane, intent.status)}.`
            : `${title} moved to ${laneTitle(intent.lane)}, ${statusTitle(from.status)}${landing(intent.lane, from.status)}.`;
    const note = latest.current.note?.(intent) ?? "";
    focus.keep(intent.id);
    try {
      // A failed move shows its reason in the Board's own alert.
      if (await move(intent)) announce(note ? `${said} ${note}` : said);
    } finally {
      focus.settle();
    }
  };

  return {
    /** Whether Tab stops on this card: one card per column does. */
    isTabStop(id: string): boolean {
      return !columns.has(id) || tabStops.has(id);
    },
    /** The card, or something in it, took the focus: Tab comes back to it. */
    onCardFocus(id: string) {
      const column = columns.get(id);
      if (!column) return;
      const key = `${column.lane}:${column.status}`;
      setStops((current) => (current[key] === id ? current : { ...current, [key]: id }));
    },
    /** Handles a key pressed on a card. `busy` while the card is being written. True when the key was used. */
    onCardKeyDown(event: KeyboardEvent<HTMLElement>, id: string, busy: boolean): boolean {
      const { order, refusal, cardElement, cardTitle, statusTitle } = latest.current,
        intent = boardKeyIntent(order, id, event);
      if (!intent) return false;
      event.preventDefault();
      event.stopPropagation();
      if (intent.kind === "focus") {
        const target = cardElement(intent.id);
        target?.focus();
        target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        return true;
      }
      if (refusal) {
        announce(`Can't move ${cardTitle(id)}: ${refusal}`);
        return true;
      }
      if (intent.kind === "edge") {
        const column = columnOf(order, id),
          where = column ? statusTitle(column.status) : "its column";
        announce(
          {
            first: `${cardTitle(id)} is already first in ${where}.`,
            last: `${cardTitle(id)} is already last in ${where}.`,
            "first-status": `${cardTitle(id)} is already in the first column.`,
            "last-status": `${cardTitle(id)} is already in the last column.`,
            "first-lane": `${cardTitle(id)} is already in the first lane.`,
            "last-lane": `${cardTitle(id)} is already in the last lane.`,
          }[intent.edge],
        );
        return true;
      }
      // A second press while the first is being written would move a card that is about to change.
      if (!busy) void run(intent);
      return true;
    },
  };
}
