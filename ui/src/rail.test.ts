import { expect, test } from "vitest";
import { DEFAULT_RAIL, isDefaultRail, moveBy, moveTo, sanitizeRail, setHidden } from "./rail";

test("a saved bar keeps its order, drops unknown items and adds new ones at their default place", () => {
  expect(sanitizeRail(null)).toEqual(DEFAULT_RAIL);
  expect(
    sanitizeRail({
      sidebar: ["ai", "plan", "notes", "ai"],
      views: ["calendar", "board", "notifications"],
      hidden: ["graph", "nope", "graph", 3],
    }),
  ).toEqual({
    // "find" was missing: it comes back after "notes", which precedes it by default.
    sidebar: ["ai", "notes", "find"],
    // Each missing view goes right after the one before it by default: To-do after Board, Graph after Calendar.
    views: ["calendar", "graph", "board", "todo", "notifications"],
    hidden: ["graph"],
  });
});

test("items move within their group, skipping hidden ones, and hide and show", () => {
  const hidden = setHidden(DEFAULT_RAIL, "todo", true);
  // Board → down passes the hidden To-do list in one step.
  expect(moveBy(hidden, "board", 1).views).toEqual(["todo", "calendar", "board", "graph", "notifications"]);
  expect(moveBy(DEFAULT_RAIL, "board", -1)).toBe(DEFAULT_RAIL);
  expect(moveBy(DEFAULT_RAIL, "feedback", 1)).toBe(DEFAULT_RAIL);
  expect(moveTo(DEFAULT_RAIL, "ai", 0).sidebar).toEqual(["ai", "notes", "find"]);
  expect(moveTo(DEFAULT_RAIL, "notifications", -5).views[0]).toBe("notifications");
  expect(setHidden(hidden, "todo", false).hidden).toEqual([]);
  expect(isDefaultRail(DEFAULT_RAIL)).toBe(true);
  expect(isDefaultRail(hidden)).toBe(false);
});
