// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { useSettings } from "../state/settings";
import { useUi } from "../state/ui";
import { DEFAULT_RAIL } from "../rail";
import { DestinationNavigation } from "./DestinationNavigation";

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
  // The sidebar destinations stay a tab list; Plan is gone (its views have their own buttons).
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

test("the bar follows the saved order and hides hidden items; right-click moves and hides them", () => {
  useSettings
    .getState()
    .set("rail", {
      sidebar: ["ai", "notes", "find"],
      views: ["graph", "board", "todo", "calendar", "notifications"],
      hidden: ["find", "feedback"],
    });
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
    "Hide Board",
    "",
    "Show Find",
    "Show Send feedback",
    "",
    "Customize left bar…",
  ]);
  act(() => menu.items[0].action!());
  expect(useSettings.getState().rail.views.slice(0, 2)).toEqual(["board", "graph"]);
  act(() => menu.items[2].action!());
  expect(useSettings.getState().rail.hidden).toContain("board");
  expect(screen.queryByRole("button", { name: "Board" })).toBeNull();
  act(() => useUi.getState().hideMenu());
});
