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
import { t, tc } from "../../i18n";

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
        return there ? there.ids.length + 1 : null;
      },
      said = (() => {
        if (intent.kind === "reorder")
          return t("{title} moved to position {position} of {of} in {status}.", {
            title,
            position: intent.position,
            of: intent.of,
            status: statusTitle(from.status),
          });
        if (intent.kind === "status") {
          const last = landing(from.lane, intent.status),
            status = statusTitle(intent.status);
          return last === null
            ? t("{title} moved to {status}.", { title, status })
            : t("{title} moved to {status}, position {position} of {of}.", { title, status, position: last, of: last });
        }
        const last = landing(intent.lane, from.status),
          values = { title, lane: laneTitle(intent.lane), status: statusTitle(from.status) };
        return last === null
          ? t("{title} moved to {lane}, {status}.", values)
          : t("{title} moved to {lane}, {status}, position {position} of {of}.", {
              ...values,
              position: last,
              of: last,
            });
      })();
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
        announce(t("Can't move {cardTitle}: {refusal}", { cardTitle: cardTitle(id), refusal }));
        return true;
      }
      if (intent.kind === "edge") {
        const column = columnOf(order, id),
          where = column ? statusTitle(column.status) : tc("board column", "its column");
        announce(
          {
            first: t("{title} is already first in {where}.", { title: cardTitle(id), where }),
            last: t("{title} is already last in {where}.", { title: cardTitle(id), where }),
            "first-status": t("{title} is already in the first column.", { title: cardTitle(id) }),
            "last-status": t("{title} is already in the last column.", { title: cardTitle(id) }),
            "first-lane": t("{title} is already in the first lane.", { title: cardTitle(id) }),
            "last-lane": t("{title} is already in the last lane.", { title: cardTitle(id) }),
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
