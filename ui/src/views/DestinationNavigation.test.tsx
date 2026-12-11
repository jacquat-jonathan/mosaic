// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { DEFAULT_RAIL, sanitizeRail } from "../rail";
import { DestinationNavigation } from "./DestinationNavigation";
import { RailSettings } from "./RailSettings";

beforeEach(() => {
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
});
afterEach(() => {
  cleanup();
  useSettings.getState().set("rail", DEFAULT_RAIL);
  vi.restoreAllMocks();
});

test("the Board and Calendar open from their own rail buttons and show when they're current", async () => {
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<DestinationNavigation />);
  fireEvent.click(screen.getByRole("button", { name: "Board" }));
  expect(open).toHaveBeenCalledWith("mosaic:board", { newTab: true });
  fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
  expect(open).toHaveBeenCalledWith("mosaic:calendar", { newTab: true });

  useWorkspace.setState({ panes: [{ id: "p", tabs: ["mosaic:week"], active: "mosaic:week" }] });
  expect((await screen.findByRole("button", { name: "Calendar" })).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "Board" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual(["Files", "Find", "AI"]);
});

test("the To-do list and the graph view open from their own buttons", () => {
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<DestinationNavigation />);
  fireEvent.click(screen.getByRole("button", { name: "To-do list" }));
  expect(open).toHaveBeenCalledWith("mosaic:todo", { newTab: true });
  fireEvent.click(screen.getByRole("button", { name: "Graph view" }));
  expect(open).toHaveBeenCalledWith("mosaic:graph", { newTab: true });
});

test("the bar follows the saved order (including legacy format) and right-click moves, crosses sections and hides items", () => {
  useSettings.getState().set(
    "rail",
    sanitizeRail({
      sidebar: ["ai", "notes", "find"],
      views: ["graph", "board", "todo", "calendar", "notifications"],
      hidden: ["find", "feedback"],
    }),
  );
  render(<DestinationNavigation />);
  expect(screen.getAllByRole("tab").map((tab) => tab.getAttribute("aria-label"))).toEqual(["AI", "Files"]);
  const views = [...document.querySelectorAll(".destination-view")].map((node) => node.getAttribute("data-rail-item"));
  expect(views).toEqual(["graph", "board", "todo", "calendar", "notifications"]);
  expect(screen.queryByRole("button", { name: "Send feedback" })).toBeNull();

  fireEvent.contextMenu(screen.getByRole("button", { name: "Board" }));
  const menu = useUi.getState().menu!;
  expect(menu.items.map((item) => item.label)).toEqual([
    "Move up",
    "Move down",
    "Move to Sidebars",
    "Hide Board",
    "",
    "Show Find",
    "Show Send feedback",
    "",
    "Customize left bar…",
  ]);
  act(() => menu.items[0].action!());
  expect(useSettings.getState().rail.sections[1].items.slice(0, 2)).toEqual(["board", "graph"]);
  act(() => menu.items[2].action!());
  expect(useSettings.getState().rail.sections[0].items).toContain("board");
  act(() => menu.items[3].action!());
  expect(useSettings.getState().rail.hidden).toContain("board");
  expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
  act(() => useUi.getState().hideMenu());
});

test("dragging on the live rail moves buttons across sections", () => {
  render(<DestinationNavigation />);
  const data = new Map<string, string>();
  const dataTransfer = {
    types: ["application/x-mosaic-rail"],
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    effectAllowed: "",
    dropEffect: "",
  };
  const board = screen.getByRole("button", { name: "Board" });
  const files = screen.getByRole("tab", { name: "Files" });
  fireEvent.dragStart(board, { dataTransfer });
  fireEvent.dragOver(files, { dataTransfer, clientY: 0 });
  fireEvent.drop(files, { dataTransfer, clientY: 0 });
  expect(useSettings.getState().rail.sections[0].items).toEqual(["board", "notes", "find", "ai"]);
  expect(useSettings.getState().rail.sections[1].items).toEqual(["todo", "calendar", "graph", "notifications"]);
});

test("RailSettings creates custom sections, drags items between sections, renames and deletes sections", async () => {
  useUi.setState({ askText: vi.fn().mockResolvedValue("Daily tools") } as never);
  render(<RailSettings />);

  // Create a new custom section.
  fireEvent.click(screen.getByRole("button", { name: "New section" }));
  fireEvent.change(screen.getByLabelText("New left bar section name"), { target: { value: "Tools" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  const toolsSection = screen.getByRole("region", { name: "Tools" });
  expect(within(toolsSection).getByText(/Drop buttons here/)).toBeTruthy();

  // Drag Board from Views into the new empty Tools section.
  const data = new Map<string, string>();
  const dataTransfer = {
    types: ["application/x-mosaic-rail-settings-item"],
    setData: (type: string, value: string) => data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    effectAllowed: "",
    dropEffect: "",
  };
  const boardRow = document.querySelector('[data-rail-settings-item="board"]') as HTMLElement;
  fireEvent.dragStart(boardRow, { dataTransfer });
  fireEvent.dragOver(toolsSection, { dataTransfer });
  fireEvent.drop(toolsSection, { dataTransfer });
  expect(useSettings.getState().rail.sections[2].items).toEqual(["board"]);

  // Move AI into Tools via the section selector dropdown.
  const aiSelect = screen.getByLabelText("Move AI to section");
  fireEvent.change(aiSelect, { target: { value: useSettings.getState().rail.sections[2].id } });
  expect(useSettings.getState().rail.sections[2].items).toEqual(["board", "ai"]);

  // Rename Tools → Daily tools, reorder it up, then delete it (items move safely to a neighbor).
  fireEvent.click(screen.getByRole("button", { name: "Rename section Tools" }));
  await screen.findByRole("region", { name: "Daily tools" });
  fireEvent.keyDown(screen.getByLabelText("Reorder section Daily tools"), { key: "ArrowUp" });
  expect(useSettings.getState().rail.sections.map((s) => s.title)).toEqual(["Sidebars", "Daily tools", "Views"]);

  fireEvent.click(screen.getByRole("button", { name: "Delete section Daily tools" }));
  expect(useSettings.getState().rail.sections.map((s) => s.title)).toEqual(["Sidebars", "Views"]);
  expect(useSettings.getState().rail.sections[0].items).toContain("board");
  expect(useSettings.getState().rail.sections[0].items).toContain("ai");
});
