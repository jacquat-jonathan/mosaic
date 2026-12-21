import { expect, test } from "vitest";
import {
  addSection,
  canMove,
  DEFAULT_RAIL,
  deleteSection,
  isDefaultRail,
  moveBy,
  moveRelativeTo,
  moveSection,
  moveToSection,
  renameSection,
  sanitizeRail,
  sectionTitle,
  setHidden,
  SIDEBAR_ITEMS,
  VIEW_ITEMS,
} from "./rail";

test("a saved legacy bar migrates into sections, drops unknown items and adds new ones at their default place", () => {
  expect(sanitizeRail(null)).toEqual(DEFAULT_RAIL);
  expect(
    sanitizeRail({
      sidebar: ["ai", "plan", "notes", "ai"],
      views: ["calendar", "board", "notifications"],
      hidden: ["graph", "nope", "graph", 3],
    }),
  ).toEqual({
    sections: [
      // "find" was missing: it comes back after "notes", which precedes it by default.
      { id: "sidebars", title: "Sidebars", items: ["ai", "notes", "find"] },
      // Each missing view goes right after the one before it by default: To-do after Board, Graph after Calendar.
      { id: "views", title: "Views", items: ["calendar", "graph", "board", "todo", "notifications"] },
    ],
    hidden: ["graph"],
  });
});

test("custom sections sanitize cleanly, deduplicate items and insert missing defaults", () => {
  const sanitized = sanitizeRail({
    sections: [
      { id: "writing", title: " Writing ", items: ["notes", "board", "notes", "bogus"] },
      { id: "writing", title: "Empty", items: [] },
    ],
    hidden: ["todo"],
  });
  expect(sanitized.sections[0]).toEqual({
    id: "writing",
    title: "Writing",
    items: ["notes", "find", "ai", "board", "todo", "calendar", "graph", "notifications"],
  });
  expect(sanitized.sections[1]).toEqual({ id: "writing-2", title: "Empty", items: [] });
  expect(sanitized.hidden).toEqual(["todo"]);
});

test("items move within and across sections, skip hidden ones, and hide and show", () => {
  const hidden = setHidden(DEFAULT_RAIL, "todo", true);
  // Board → down passes the hidden To-do list in one step.
  expect(moveBy(hidden, "board", 1).sections[1].items).toEqual(["todo", "calendar", "board", "graph", "notifications"]);
  // Board → up crosses from the top of Views to the end of Sidebars.
  const crossed = moveBy(DEFAULT_RAIL, "board", -1);
  expect(crossed.sections[0].items).toEqual(["notes", "find", "ai", "board"]);
  expect(crossed.sections[1].items).toEqual(["todo", "calendar", "graph", "notifications"]);
  expect(canMove(DEFAULT_RAIL, "notes", -1)).toBe(false);
  expect(canMove(DEFAULT_RAIL, "notifications", 1)).toBe(false);
  expect(moveBy(DEFAULT_RAIL, "feedback", 1)).toBe(DEFAULT_RAIL);

  const movedRel = moveRelativeTo(DEFAULT_RAIL, "calendar", "notes", true);
  expect(movedRel.sections[0].items).toEqual(["notes", "calendar", "find", "ai"]);
  expect(movedRel.sections[1].items).toEqual(["board", "todo", "graph", "notifications"]);

  expect(setHidden(hidden, "todo", false).hidden).toEqual([]);
  expect(isDefaultRail(DEFAULT_RAIL)).toBe(true);
  expect(isDefaultRail(hidden)).toBe(false);
});

test("sections can be created, renamed, reordered, populated and safely deleted", () => {
  let layout = addSection(DEFAULT_RAIL, "  Tools  ");
  expect(layout.sections.map((s) => s.title)).toEqual(["Sidebars", "Views", "Tools"]);
  const toolsId = layout.sections[2].id;
  layout = moveToSection(layout, "ai", toolsId);
  layout = moveToSection(layout, "graph", toolsId);
  expect(layout.sections[2].items).toEqual(["ai", "graph"]);

  layout = renameSection(layout, toolsId, "AI & Tools");
  expect(layout.sections[2].title).toBe("AI & Tools");

  layout = moveSection(layout, toolsId, 0);
  expect(layout.sections.map((s) => s.id)).toEqual([toolsId, "sidebars", "views"]);

  // Deleting a section moves its items into the neighboring section so nothing is lost.
  layout = deleteSection(layout, toolsId);
  expect(layout.sections.map((s) => s.id)).toEqual(["sidebars", "views"]);
  expect(layout.sections[0].items).toEqual(["notes", "find", "ai", "graph"]);

  // Cannot delete the final remaining section.
  const oneLeft = deleteSection(layout, "views");
  expect(oneLeft.sections).toHaveLength(1);
  expect(deleteSection(oneLeft, oneLeft.sections[0].id)).toBe(oneLeft);
});

test("default sections show their default title, a renamed one its own, and stored prefs stay byte-identical", () => {
  const stored = JSON.stringify({
    sections: [
      { id: "sidebars", title: "Sidebars", items: [...SIDEBAR_ITEMS] },
      { id: "views", title: "My views", items: [...VIEW_ITEMS] },
      { id: "mine", title: "Views", items: [] },
    ],
    hidden: [],
  });
  const layout = sanitizeRail(JSON.parse(stored));
  expect(layout.sections.map(sectionTitle)).toEqual(["Sidebars", "My views", "Views"]);
  expect(JSON.stringify(sanitizeRail(JSON.parse(JSON.stringify(layout))))).toBe(stored);
});
