// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BoardOrder } from "./boardKeys";
import { PLANNER_ANNOUNCER_ID } from "./plannerAnnouncer";
import { useBoardKeyboard, type BoardMove } from "./useBoardKeyboard";

type Status = "new" | "doing";
type Columns = Record<string, string[]>;

const LANES = ["launch", "docs"],
  STATUSES: Status[] = ["new", "doing"],
  start = (): Columns => ({ "launch:new": ["a", "b", "c"], "launch:doing": ["d"], "docs:new": [], "docs:doing": [] });

/**
 * A board of buttons run by the hook alone. `drawn` limits which cards have an element, as a
 * column that draws only the cards in view does.
 */
function Board({
  refusal = null,
  fails = false,
  drawn,
  moved,
}: {
  refusal?: string | null;
  fails?: boolean;
  drawn?: string[];
  moved?: (intent: BoardMove<Status>) => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    [columns, setColumns] = useState(start),
    [busy, setBusy] = useState(false);
  const order: BoardOrder<Status> = {
    lanes: LANES,
    statuses: STATUSES,
    columns: Object.entries(columns).map(([key, ids]) => {
      const [lane, status] = key.split(":");
      return { lane, status: status as Status, ids };
    }),
  };
  const keyboard = useBoardKeyboard<Status>({
    root,
    order,
    refusal,
    cardElement: (id) => root.current?.querySelector<HTMLElement>(`[data-id="${id}"]`) ?? null,
    cardTitle: (id) => `Card ${id}`,
    statusTitle: (status) => (status === "new" ? "New" : "In progress"),
    laneTitle: (lane) => (lane === "launch" ? "Launch" : "Docs"),
    move: async (intent) => {
      moved?.(intent);
      setBusy(true);
      await Promise.resolve();
      setBusy(false);
      if (fails) return false;
      setColumns((current) => {
        const from = Object.keys(current).find((key) => current[key].includes(intent.id))!,
          [lane, status] = from.split(":"),
          to =
            intent.kind === "status"
              ? `${lane}:${intent.status}`
              : intent.kind === "lane"
                ? `${intent.lane}:${status}`
                : from,
          next = { ...current, [from]: current[from].filter((id) => id !== intent.id) },
          at = intent.kind === "reorder" && intent.before ? next[to].indexOf(intent.before) : next[to].length;
        next[to] = [...next[to].slice(0, at), intent.id, ...next[to].slice(at)];
        return next;
      });
      return true;
    },
  });
  return (
    <div ref={root}>
      {Object.entries(columns).map(([key, ids]) => (
        // Keyed by its cards: a move redraws the column, so the moved card is a new element.
        <ul key={`${key}:${ids.join()}`} aria-label={key}>
          {ids
            .filter((id) => !drawn || drawn.includes(id))
            .map((id) => (
              <li key={id}>
                <button
                  type="button"
                  data-id={id}
                  tabIndex={keyboard.isTabStop(id) ? 0 : -1}
                  onFocus={() => keyboard.onCardFocus(id)}
                  onKeyDown={(event) => keyboard.onCardKeyDown(event, id, busy)}
                >
                  {id}
                </button>
              </li>
            ))}
        </ul>
      ))}
    </div>
  );
}

const card = (id: string) => screen.getByRole("button", { name: id });
const said = () => document.getElementById(PLANNER_ANNOUNCER_ID)?.textContent?.trim() ?? "";
const cards = (column: string) =>
  [...screen.getByRole("list", { name: column }).querySelectorAll("button")].map((button) => button.textContent);
const stops = () =>
  [...document.querySelectorAll<HTMLElement>("button[data-id]")]
    .filter((button) => button.tabIndex === 0)
    .map((button) => button.textContent);
/** Presses a key on the focused card. False when the card used it. */
const press = (key: string, mods: { altKey?: boolean; shiftKey?: boolean } = {}) =>
  fireEvent.keyDown(document.activeElement!, { key, ...mods });
const settled = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));

afterEach(() => {
  cleanup();
  document.getElementById(PLANNER_ANNOUNCER_ID)?.remove();
});

describe("one Tab stop per column", () => {
  it("is the column's first card until another one takes the focus", () => {
    render(<Board />);
    expect(stops()).toEqual(["a", "d"]);
    act(() => card("c").focus());
    expect(stops()).toEqual(["c", "d"]);
  });

  it("follows the arrow keys between cards and columns, without moving anything", () => {
    const moved = vi.fn();
    render(<Board moved={moved} />);
    act(() => card("a").focus());
    expect(press("ArrowDown")).toBe(false);
    expect(document.activeElement).toBe(card("b"));
    press("End");
    expect(document.activeElement).toBe(card("c"));
    press("ArrowRight");
    expect(document.activeElement).toBe(card("d"));
    press("ArrowLeft");
    expect(document.activeElement).toBe(card("a"));
    press("Home");
    expect(stops()).toEqual(["a", "d"]);
    // Nothing above the first card of the first lane: the key is left to the page.
    expect(press("ArrowUp")).toBe(true);
    expect(press("x")).toBe(true);
    expect(moved).not.toHaveBeenCalled();
    expect(said()).toBe("");
  });

  it("falls back to the first card when the remembered one left the column", async () => {
    render(<Board />);
    act(() => card("b").focus());
    expect(stops()).toEqual(["b", "d"]);
    press("ArrowRight", { altKey: true });
    await settled();
    expect(cards("launch:doing")).toEqual(["d", "b"]);
    expect(stops()).toEqual(["a", "b"]);
  });
});

describe("Alt and the arrows move the card and say so", () => {
  it("reorders within the column and keeps the focus on the card", async () => {
    render(<Board />);
    act(() => card("a").focus());
    press("ArrowDown", { altKey: true });
    await settled();
    expect(cards("launch:new")).toEqual(["b", "a", "c"]);
    expect(document.activeElement).toBe(card("a"));
    expect(said()).toBe("Card a moved to position 2 of 3 in New.");
    press("ArrowDown", { altKey: true });
    await settled();
    expect(cards("launch:new")).toEqual(["b", "c", "a"]);
    expect(document.activeElement).toBe(card("a"));
    expect(said()).toBe("Card a moved to position 3 of 3 in New.");
    press("ArrowUp", { altKey: true });
    await settled();
    expect(cards("launch:new")).toEqual(["b", "a", "c"]);
    expect(said()).toBe("Card a moved to position 2 of 3 in New.");
  });

  it("changes the status, landing last in the new column", async () => {
    render(<Board />);
    act(() => card("b").focus());
    press("ArrowRight", { altKey: true });
    await settled();
    expect(cards("launch:doing")).toEqual(["d", "b"]);
    expect(document.activeElement).toBe(card("b"));
    expect(said()).toBe("Card b moved to In progress, position 2 of 2.");
  });

  it("moves to the lane below with Shift, into the same column", async () => {
    render(<Board />);
    act(() => card("d").focus());
    press("ArrowDown", { altKey: true, shiftKey: true });
    await settled();
    expect(cards("docs:doing")).toEqual(["d"]);
    expect(document.activeElement).toBe(card("d"));
    expect(said()).toBe("Card d moved to Docs, In progress, position 1 of 1.");
  });

  it("says why at an edge instead of moving", async () => {
    const moved = vi.fn();
    render(<Board moved={moved} />);
    act(() => card("a").focus());
    const edge = async (key: string, mods: { altKey?: boolean; shiftKey?: boolean }) => {
      expect(press(key, mods)).toBe(false);
      await settled();
      return said();
    };
    expect(await edge("ArrowUp", { altKey: true })).toBe("Card a is already first in New.");
    expect(await edge("ArrowLeft", { altKey: true })).toBe("Card a is already in the first column.");
    expect(await edge("ArrowUp", { altKey: true, shiftKey: true })).toBe("Card a is already in the first lane.");
    act(() => card("c").focus());
    expect(await edge("ArrowDown", { altKey: true })).toBe("Card c is already last in New.");
    act(() => card("d").focus());
    expect(await edge("ArrowRight", { altKey: true })).toBe("Card d is already in the last column.");
    expect(moved).not.toHaveBeenCalled();
  });

  it("refuses every move while the Board is read-only, and still lets the focus move", async () => {
    const moved = vi.fn();
    render(<Board refusal="archived and deleted tasks can't be moved." moved={moved} />);
    act(() => card("a").focus());
    for (const [key, mods] of [
      ["ArrowDown", { altKey: true }],
      ["ArrowRight", { altKey: true }],
      ["ArrowDown", { altKey: true, shiftKey: true }],
    ] as const) {
      expect(press(key, mods)).toBe(false);
      expect(said()).toBe("Can't move Card a: archived and deleted tasks can't be moved.");
    }
    expect(moved).not.toHaveBeenCalled();
    expect(cards("launch:new")).toEqual(["a", "b", "c"]);
    press("ArrowDown");
    expect(document.activeElement).toBe(card("b"));
  });

  it("says nothing when the move failed, and leaves the focus on the card", async () => {
    render(<Board fails />);
    act(() => card("a").focus());
    press("ArrowDown", { altKey: true });
    await settled();
    expect(cards("launch:new")).toEqual(["a", "b", "c"]);
    expect(said()).toBe("");
    expect(document.activeElement).toBe(card("a"));
  });

  it("drops a second press while the first move is being written", async () => {
    const moved = vi.fn();
    render(<Board moved={moved} />);
    act(() => card("a").focus());
    press("ArrowDown", { altKey: true });
    // The card is busy until its write returns.
    expect(press("ArrowDown", { altKey: true })).toBe(false);
    await settled();
    expect(moved).toHaveBeenCalledTimes(1);
    expect(cards("launch:new")).toEqual(["b", "a", "c"]);
  });
});

describe("a column that draws only some of its cards", () => {
  it("still moves a card past one that has no element", async () => {
    const moved = vi.fn();
    render(<Board drawn={["a", "c", "d"]} moved={moved} />);
    act(() => card("a").focus());
    press("ArrowDown", { altKey: true });
    await settled();
    // b isn't drawn, yet a goes after it, before c.
    expect(moved).toHaveBeenCalledWith({ kind: "reorder", id: "a", before: "c", position: 2, of: 3 });
    expect(said()).toBe("Card a moved to position 2 of 3 in New.");
    expect(document.activeElement).toBe(card("a"));
  });

  it("uses the arrow key even when the next card isn't drawn yet", () => {
    render(<Board drawn={["a", "c", "d"]} />);
    act(() => card("a").focus());
    // The next card is b: there is no element to focus, and the page doesn't scroll instead.
    expect(press("ArrowDown")).toBe(false);
    expect(document.activeElement).toBe(card("a"));
  });
});
