// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import { useUi } from "../state/ui";
import { api } from "../ipc/api";
import { copyNoteForConfluence, exportNoteForConfluence } from "../export/confluenceNote";
import { Workspace } from "./Workspace";

vi.mock("../viewers/FileView", () => ({ FileView: ({ path }: { path: string }) => <div>{path}</div> }));
vi.mock("../export/confluenceNote", () => ({
  copyNoteForConfluence: vi.fn(async () => {}),
  exportNoteForConfluence: vi.fn(async () => null),
}));
beforeEach(() => {
  useWorkspace.setState({
    panes: [
      { id: "first", tabs: ["Ideas.md", "Welcome.md"], active: "Ideas.md", size: 1 },
      { id: "second", tabs: [], active: null, size: 1 },
    ],
    focused: "first",
    buffers: {},
    direction: "row",
  });
  useUi.setState({ leftSidebar: true, rightPanel: false });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("workspace tabs retain roving focus and close without activating the parent", async () => {
  const activate = vi.spyOn(useWorkspace.getState(), "activate");
  const close = vi.spyOn(useWorkspace.getState(), "closeTab");
  render(<Workspace />);
  const tab = screen.getByRole("tab", { name: /^Ideas/ });
  fireEvent.keyDown(tab, { key: "End" });
  const welcome = screen.getByRole("tab", { name: /^Welcome/ });
  await waitFor(() => expect(document.activeElement).toBe(welcome));
  expect(welcome.getAttribute("aria-selected")).toBe("true");
  activate.mockClear();
  within(welcome).getByRole("button", { name: "Close tab" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(close).toHaveBeenCalledWith("first", "Welcome.md");
  expect(activate).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("tab", { name: /^Ideas/ })));
});

test("workspace split handles expose keyboard limits and balance adjacent panes", () => {
  render(<Workspace />);
  const handle = screen.getByRole("separator", { name: "Resize workspace panes" });
  expect(handle.getAttribute("aria-orientation")).toBe("vertical");
  fireEvent.keyDown(handle, { key: "ArrowRight" });
  expect(handle.getAttribute("aria-valuenow")).toBe("52");
  fireEvent.keyDown(handle, { key: "Home" });
  expect(handle.getAttribute("aria-valuenow")).toBe("10");
  fireEvent.keyDown(handle, { key: "End" });
  expect(handle.getAttribute("aria-valuenow")).toBe("90");
  fireEvent.keyDown(handle, { key: "Enter" });
  expect(handle.getAttribute("aria-valuenow")).toBe("50");
});

test("unmounting a dragging split handle removes its listeners", () => {
  const resize = vi.spyOn(useWorkspace.getState(), "resize");
  const { unmount } = render(<Workspace />);
  const handle = screen.getByRole("separator", { name: "Resize workspace panes" });
  vi.spyOn(handle.parentElement!, "getBoundingClientRect").mockReturnValue({ width: 1000, height: 500 } as DOMRect);
  fireEvent.mouseDown(handle, { clientX: 500, button: 0 });
  fireEvent.mouseMove(window, { clientX: 600 });
  expect(resize).toHaveBeenCalledWith(0, 0.1);
  unmount();
  expect(document.body.classList.contains("resizing")).toBe(false);
  resize.mockClear();
  fireEvent.mouseMove(window, { clientX: 650 });
  expect(resize).not.toHaveBeenCalled();
});

test("a Markdown tab's menu offers Run workflow after a separator; other tabs don't", async () => {
  vi.spyOn(api, "agentRules").mockResolvedValue([]);
  useWorkspace.setState({
    panes: [{ id: "first", tabs: ["Ideas.md", "Board.canvas", "mosaic:workflows"], active: "Ideas.md", size: 1 }],
  });
  render(<Workspace />);
  const labelsFor = async (name: RegExp) => {
    useUi.setState({ menu: null });
    fireEvent.contextMenu(screen.getByRole("tab", { name }), { clientX: 7, clientY: 8 });
    await waitFor(() => expect(useUi.getState().menu).not.toBeNull());
    expect(useUi.getState().menu).toMatchObject({ x: 7, y: 8 });
    return useUi.getState().menu!.items;
  };
  const items = await labelsFor(/^Ideas/);
  expect(items.map((item) => item.label).slice(-3)).toEqual(["Split down", "", "Run workflow"]);
  expect(items.at(-2)?.separator).toBe(true);
  expect((await labelsFor(/^Board/)).map((item) => item.label)).not.toContain("Run workflow");
  expect((await labelsFor(/^Workflows/)).map((item) => item.label)).not.toContain("Run workflow");
});

test("a note's ⋯ menu offers Copy and Export for Confluence after the other exports", () => {
  render(<Workspace />);
  fireEvent.click(screen.getAllByRole("button", { name: "More workspace actions" })[0]);
  const items = useUi.getState().menu!.items;
  const labels = items.map((item) => item.label);
  expect(
    labels.slice(labels.indexOf("Export current note as HTML"), labels.indexOf("Export current note as HTML") + 4),
  ).toEqual([
    "Export current note as HTML",
    "Export current note as PDF (print)…",
    "Copy current note for Confluence",
    "Export current note for Confluence…",
  ]);
  items.find((item) => item.label === "Copy current note for Confluence")!.action!();
  expect(copyNoteForConfluence).toHaveBeenCalledWith("Ideas.md");
  items.find((item) => item.label === "Export current note for Confluence…")!.action!();
  expect(exportNoteForConfluence).toHaveBeenCalledWith("Ideas.md");

  useUi.setState({ menu: null });
  act(() =>
    useWorkspace.setState({ panes: [{ id: "first", tabs: ["Board.canvas"], active: "Board.canvas", size: 1 }] }),
  );
  fireEvent.click(screen.getByRole("button", { name: "More workspace actions" }));
  expect(useUi.getState().menu!.items.map((item) => item.label)).not.toContain("Copy current note for Confluence");
});

test("tabs are pinned and unpinned from their menu and Close others keeps pins", async () => {
  render(<Workspace />);
  const choose = async (tab: RegExp, label: string) => {
    fireEvent.contextMenu(screen.getByRole("tab", { name: tab }));
    await waitFor(() => expect(useUi.getState().menu).not.toBeNull());
    useUi.getState().menu!.items.find((item) => item.label === label)!.action!();
  };
  await choose(/^Welcome/, "Pin tab");
  await waitFor(() => expect(useWorkspace.getState().panes[0].tabs).toEqual(["Welcome.md", "Ideas.md"]));
  const welcome = screen.getByRole("tab", { name: /^Welcome/ });
  expect(welcome.dataset.pinned).toBe("true");
  // Middle-click doesn't close a pinned tab.
  fireEvent(welcome, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
  expect(useWorkspace.getState().panes[0].tabs).toContain("Welcome.md");
  await choose(/^Ideas/, "Close others");
  expect(useWorkspace.getState().panes[0].tabs).toEqual(["Welcome.md", "Ideas.md"]);
  fireEvent.click(
    within(screen.getByRole("tab", { name: /^Welcome/ })).getByRole("button", { name: /^Unpin Welcome/ }),
  );
  await waitFor(() => expect(screen.getByRole("tab", { name: /^Welcome/ }).dataset.pinned).toBeUndefined());
});
