// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { DestinationNavigation } from "./DestinationNavigation";

beforeEach(() => {
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {}, direction: "row" });
});
afterEach(() => {
  cleanup();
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
  // The destinations themselves stay a tab list.
  expect(screen.getByRole("tab", { name: "Plan" })).toBeTruthy();
});
