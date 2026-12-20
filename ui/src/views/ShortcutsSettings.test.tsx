// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { commands, keysFor, matches } from "../commands";
import { ShortcutsSettings } from "./ShortcutsSettings";

afterEach(cleanup);

const rows = (table: string) =>
  within(screen.getByRole("table", { name: table }))
    .getAllByRole("row")
    .map((row) => [within(row).getByRole("rowheader").textContent, within(row).getByRole("cell").textContent]);

it("lists the keys of the Calendar and the Board next to the file tree's", () => {
  render(<ShortcutsSettings />);
  expect(screen.getByRole("heading", { name: "In the Calendar" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "On the Board" })).toBeTruthy();
  expect(rows("File tree shortcuts")).toContainEqual(["Rename the selected file", "↵"]);
  expect(rows("File tree shortcuts")).toContainEqual(["Undo the last move to the Trash", "⌘Z"]);
  const calendar = rows("Calendar shortcuts"),
    board = rows("Board shortcuts");
  expect(calendar).toContainEqual(["Move the focused event or work session a day earlier or later", "⌥← / ⌥→"]);
  expect(calendar).toContainEqual(["End it 15 minutes earlier or later", "⇧⌥↑ / ⇧⌥↓"]);
  expect(calendar).toContainEqual(["Go to today", "T"]);
  expect(calendar).toContainEqual(["Delete it, after asking", "⌫ or delete"]);
  expect(board).toContainEqual(["Move the card up or down in its column", "⌥↑ / ⌥↓"]);
  expect(board).toContainEqual(["Move the card to the previous or next status", "⌥← / ⌥→"]);
  expect(board).toContainEqual(["Move the card to the epic above or below", "⇧⌥↑ / ⇧⌥↓"]);
  expect(board.find(([, keys]) => keys === "S")?.[0]).toMatch(/^Schedule the card/);
  // Every row of a table has its own keys.
  for (const table of [calendar, board]) expect(new Set(table.map(([, keys]) => keys)).size).toBe(table.length);
});

it("uses no key a command is bound to: commands need ⌘, the Calendar and the Board never do", () => {
  const press = (code: string, key: string, mods: { altKey?: boolean; shiftKey?: boolean } = {}) =>
    new KeyboardEvent("keydown", { code, key, ...mods });
  const planner = [
    ...["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].flatMap((arrow) => [
      press(arrow, arrow),
      press(arrow, arrow, { altKey: true }),
      press(arrow, arrow, { shiftKey: true }),
      press(arrow, arrow, { altKey: true, shiftKey: true }),
    ]),
    ...["Home", "End", "PageUp", "PageDown", "Enter", "Escape", "Delete", "Backspace"].map((key) => press(key, key)),
    press("KeyT", "t"),
    press("KeyN", "n"),
    press("KeyS", "s"),
    press("Space", " "),
  ];
  for (const command of commands()) {
    const keys = keysFor(command);
    if (!keys) continue;
    expect(keys.meta, command.label).toBe(true);
    for (const event of planner) expect(matches(keys, event), `${command.label} on ${event.code}`).toBe(false);
  }
});
