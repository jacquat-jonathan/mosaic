import { describe, expect, it } from "vitest";
import { boardKeyIntent, columnOf, columnTabStop, type BoardOrder } from "./boardKeys";

type Status = "new" | "doing" | "done";

// Two lanes. "launch": new [a, b, c], doing [d], done []. "docs": new [], doing [], done [e, f].
// A third lane, "closed", is collapsed: it is a lane, with no columns drawn.
const order: BoardOrder<Status> = {
  lanes: ["launch", "docs", "closed"],
  statuses: ["new", "doing", "done"],
  columns: [
    { lane: "launch", status: "new", ids: ["a", "b", "c"] },
    { lane: "launch", status: "doing", ids: ["d"] },
    { lane: "launch", status: "done", ids: [] },
    { lane: "docs", status: "new", ids: [] },
    { lane: "docs", status: "doing", ids: [] },
    { lane: "docs", status: "done", ids: ["e", "f"] },
  ],
};
const press = (id: string, key: string, mods: { altKey?: boolean; shiftKey?: boolean } = {}) =>
  boardKeyIntent(order, id, { key, ...mods });
const alt = { altKey: true },
  altShift = { altKey: true, shiftKey: true };

describe("the column a card is in and its Tab stop", () => {
  it("finds a card's column, and none for a card the Board doesn't show", () => {
    expect(columnOf(order, "d")).toMatchObject({ lane: "launch", status: "doing" });
    expect(columnOf(order, "gone")).toBeUndefined();
  });

  it("stops on the card last focused while it is still in the column, otherwise on the first", () => {
    expect(columnTabStop(["a", "b", "c"], undefined)).toBe("a");
    expect(columnTabStop(["a", "b", "c"], "b")).toBe("b");
    expect(columnTabStop(["a", "c"], "b")).toBe("a");
    expect(columnTabStop([], "b")).toBeUndefined();
  });
});

describe("arrow keys move the focus", () => {
  it("up and down within the column, Home and End to its ends", () => {
    expect(press("a", "ArrowDown")).toEqual({ kind: "focus", id: "b" });
    expect(press("c", "ArrowUp")).toEqual({ kind: "focus", id: "b" });
    expect(press("b", "Home")).toEqual({ kind: "focus", id: "a" });
    expect(press("b", "End")).toEqual({ kind: "focus", id: "c" });
  });

  it("past a column's end to the nearest column with cards in the next lane", () => {
    // From the last card of launch/new: docs has cards only under done.
    expect(press("c", "ArrowDown")).toEqual({ kind: "focus", id: "e" });
    // Back up from docs/done: launch/doing is the nearest column with cards, entered from its end.
    expect(press("e", "ArrowUp")).toEqual({ kind: "focus", id: "d" });
    expect(press("a", "ArrowUp")).toBeNull();
    // Below docs there is only a closed lane.
    expect(press("f", "ArrowDown")).toBeNull();
  });

  it("left and right to the card at the same height in the nearest column with cards", () => {
    expect(press("c", "ArrowRight")).toEqual({ kind: "focus", id: "d" });
    expect(press("d", "ArrowLeft")).toEqual({ kind: "focus", id: "a" });
    // Empty columns are stepped over; an edge has nowhere to go.
    expect(press("f", "ArrowLeft")).toBeNull();
    expect(press("d", "ArrowRight")).toBeNull();
    expect(press("a", "ArrowLeft")).toBeNull();
  });

  it("works on ids alone, so a card that isn't drawn is still the next one", () => {
    const long: BoardOrder<Status> = {
      lanes: ["l"],
      statuses: ["new"],
      columns: [{ lane: "l", status: "new", ids: Array.from({ length: 500 }, (_, index) => `t${index}`) }],
    };
    expect(boardKeyIntent(long, "t250", { key: "ArrowDown" })).toEqual({ kind: "focus", id: "t251" });
    expect(boardKeyIntent(long, "t250", { key: "End" })).toEqual({ kind: "focus", id: "t499" });
  });
});

describe("Alt and the arrows move the card", () => {
  it("up and down within its column, saying where it lands", () => {
    expect(press("b", "ArrowUp", alt)).toEqual({ kind: "reorder", id: "b", before: "a", position: 1, of: 3 });
    expect(press("a", "ArrowDown", alt)).toEqual({ kind: "reorder", id: "a", before: "c", position: 2, of: 3 });
    // Last in the column: there is no card to go before.
    expect(press("b", "ArrowDown", alt)).toEqual({ kind: "reorder", id: "b", before: null, position: 3, of: 3 });
    expect(press("a", "ArrowUp", alt)).toEqual({ kind: "edge", id: "a", edge: "first" });
    expect(press("c", "ArrowDown", alt)).toEqual({ kind: "edge", id: "c", edge: "last" });
  });

  it("left and right to the previous or next status, also into an empty column", () => {
    expect(press("d", "ArrowRight", alt)).toEqual({ kind: "status", id: "d", status: "done" });
    expect(press("d", "ArrowLeft", alt)).toEqual({ kind: "status", id: "d", status: "new" });
    expect(press("a", "ArrowLeft", alt)).toEqual({ kind: "edge", id: "a", edge: "first-status" });
    expect(press("e", "ArrowRight", alt)).toEqual({ kind: "edge", id: "e", edge: "last-status" });
  });

  it("with Shift, up and down to the lane above or below, also a closed one", () => {
    expect(press("a", "ArrowDown", altShift)).toEqual({ kind: "lane", id: "a", lane: "docs" });
    expect(press("e", "ArrowUp", altShift)).toEqual({ kind: "lane", id: "e", lane: "launch" });
    expect(press("e", "ArrowDown", altShift)).toEqual({ kind: "lane", id: "e", lane: "closed" });
    expect(press("a", "ArrowUp", altShift)).toEqual({ kind: "edge", id: "a", edge: "first-lane" });
    const last: BoardOrder<Status> = { ...order, lanes: ["launch", "docs"] };
    expect(boardKeyIntent(last, "e", { key: "ArrowDown", ...altShift })).toEqual({
      kind: "edge",
      id: "e",
      edge: "last-lane",
    });
  });
});

describe("keys that mean nothing on a card", () => {
  it("are left alone", () => {
    expect(press("a", "x")).toBeNull();
    expect(press("a", "Enter", alt)).toBeNull();
    expect(press("a", "ArrowLeft", altShift)).toBeNull();
    expect(press("a", "ArrowDown", { shiftKey: true })).toBeNull();
    expect(boardKeyIntent(order, "a", { key: "ArrowDown", metaKey: true })).toBeNull();
    expect(boardKeyIntent(order, "a", { key: "ArrowDown", ctrlKey: true })).toBeNull();
    expect(press("gone", "ArrowDown")).toBeNull();
  });
});
