// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useUi } from "../state/ui";
import { filterItems, Picker } from "./Picker";

// jsdom has no layout.
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
  cleanup();
  useUi.setState({ picker: null });
});

const items = [
  { id: "yours:a", label: "Mine", group: "Yours", removable: true },
  { id: "b", label: "Built in", group: "Ready-made" },
];

test("lists groups under headings until something is typed, and removes only removable items", () => {
  const run = vi.fn();
  const onPick = vi.fn();
  useUi.getState().openPicker({
    placeholder: "Find",
    items,
    onPick,
    remove: { label: (item) => `Remove ${item.label}`, run },
  });
  render(<Picker />);
  const yours = screen.getByRole("group", { name: "Yours" });
  expect(within(yours).getByRole("option", { name: "Mine" })).toBeTruthy();
  expect(
    within(screen.getByRole("group", { name: "Ready-made" })).getByRole("option", { name: "Built in" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove Built in" })).toBeNull();
  const field = screen.getByRole("combobox");
  // ⌘⌫ on a built-in one does nothing.
  fireEvent.keyDown(field, { key: "ArrowDown" });
  fireEvent.keyDown(field, { key: "Backspace", metaKey: true });
  expect(run).not.toHaveBeenCalled();
  fireEvent.keyDown(field, { key: "ArrowUp" });
  fireEvent.keyDown(field, { key: "Backspace", metaKey: true });
  expect(run).toHaveBeenCalledWith(items[0]);
  expect(useUi.getState().picker).toBeNull();
});

test("a row's Remove button removes it; a search lists matches without headings", () => {
  const run = vi.fn();
  useUi.getState().openPicker({
    placeholder: "Find",
    items,
    onPick: vi.fn(),
    remove: { label: (item) => `Remove ${item.label}`, run },
  });
  render(<Picker />);
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "built" } });
  expect(screen.queryByRole("group")).toBeNull();
  expect(screen.getByRole("option", { name: "Built in" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Remove Mine" }));
  expect(run).toHaveBeenCalledWith(items[0]);
});

test("a label shown in another language is found by its English too, and English labels rank as before", () => {
  const translated = [
    { id: "new", label: "Nouvelle note", english: "New note" },
    { id: "open", label: "Ouvrir le calendrier", english: "Open calendar" },
  ];
  expect(filterItems(translated, "new note").map((it) => it.id)).toEqual(["new"]);
  expect(filterItems(translated, "nouvelle").map((it) => it.id)).toEqual(["new"]);
  const plain = [
    { id: "note", label: "New note" },
    { id: "folder", label: "New folder" },
    { id: "graph", label: "Open graph" },
  ];
  const ids = (list: { id: string }[]) => list.map((it) => it.id);
  expect(
    ids(
      filterItems(
        plain.map((it) => ({ ...it, english: it.label })),
        "ne",
      ),
    ),
  ).toEqual(ids(filterItems(plain, "ne")));
});
