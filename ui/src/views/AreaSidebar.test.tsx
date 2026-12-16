// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, test, vi } from "vitest";
import { AiSidebar, BoardSidebar } from "./AreaSidebar";
import { NO_FILTERS, useBoardViews } from "../state/boardViews";
import { useVault } from "../state/vault";
import { useUi } from "../state/ui";
import { useChat } from "../state/chat";
import { useAttention } from "../state/attention";
import { useReview } from "../state/review";
import { useWorkspace } from "../state/workspace";

beforeEach(() => {
  useUi.setState({ aiSection: "chats" });
  useChat.setState({ chats: {}, root: null });
  useAttention.setState({ agents: [], disconnected: false, unseenFailureIds: [], unreadResultIds: [] });
  useReview.setState({ pending: [] });
  useWorkspace.setState({ panes: [{ id: "test", tabs: [], active: null }], focused: "test" });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("chat history cannot push automation navigation down the sidebar, and Manage is disclosed separately", () => {
  const id = useChat.getState().create();
  useChat.getState().update(id, { title: "Discuss the report" });
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<AiSidebar />);
  expect(screen.getByRole("button", { name: "Discuss the report" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "All runs" })).toBeNull();
  fireEvent.click(screen.getByRole("radio", { name: "Automations" }));
  expect(screen.queryByRole("button", { name: "Discuss the report" })).toBeNull();
  expect(screen.queryByRole("button", { name: "+ New chat" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "All runs" }));
  expect(open).toHaveBeenCalledWith("mosaic:runs", { newTab: true });
  expect(screen.getByText("Manage").closest("details")!.open).toBe(false);
  fireEvent.click(screen.getByText("Manage"));
  expect(screen.getByRole("button", { name: "Agent library" })).toBeTruthy();
});
test("activating an existing chat or run tab restores the matching sidebar section", () => {
  render(<AiSidebar />);
  act(() => useWorkspace.setState({ panes: [{ id: "test", tabs: ["mosaic:run/7"], active: "mosaic:run/7" }] }));
  expect(useUi.getState().aiSection).toBe("automations");
  expect(screen.getByRole("button", { name: "All runs" }).getAttribute("aria-current")).toBe("page");
  act(() => useWorkspace.setState({ panes: [{ id: "test", tabs: ["mosaic:chat/chat"], active: "mosaic:chat/chat" }] }));
  expect(useUi.getState().aiSection).toBe("chats");
});

test("All runs counts unread results once, naming new failures apart", () => {
  useUi.setState({ aiSection: "automations" });
  useAttention.setState({ unreadResultIds: [1, 2, 3], unseenFailureIds: [3] });
  render(<AiSidebar />);
  expect(screen.getByRole("button", { name: "All runs · 2 new · 1 new failed" })).toBeTruthy();
  act(() => useAttention.setState({ unreadResultIds: [], unseenFailureIds: [] }));
  expect(screen.getByRole("button", { name: "All runs" })).toBeTruthy();
});

describe("the Board's sidebar", () => {
  beforeEach(() => {
    localStorage.clear();
    useVault.setState({ vault: { root: "/vault", name: "Vault" } });
    useBoardViews.setState({ root: "", views: [], filters: NO_FILTERS, epicNames: {} });
    useUi.setState({ menu: null, destination: "board", leftSidebar: true });
  });
  const seed = () => {
    useBoardViews.getState().use("/vault");
    useBoardViews.getState().setFilters({ status: "blocked" });
    const blocked = useBoardViews.getState().save("Blocked")!;
    useBoardViews.getState().setFilters({ status: "", search: "invoice" });
    const invoices = useBoardViews.getState().save("Invoices")!;
    useBoardViews.getState().apply(null);
    return { blocked, invoices };
  };
  const onBoard = () =>
    useWorkspace.setState({ panes: [{ id: "test", tabs: ["mosaic:board"], active: "mosaic:board" }], focused: "test" });

  test("explains how to save a view while there are none", () => {
    render(<BoardSidebar />);
    expect(screen.getByRole("navigation", { name: "Board views" })).toBeTruthy();
    expect(screen.getByText(/then choose Save view…/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Saved views" })).toBeNull();
  });

  test("lists the saved views, applies one on click and marks it, and All tasks clears the filters", () => {
    const { blocked } = seed();
    onBoard();
    const openView = vi.fn();
    useUi.setState({ openView });
    render(<BoardSidebar />);
    const view = screen.getByRole("button", { name: /^Blocked/ });
    expect(view.textContent).toContain("Blocked");
    expect(screen.getByRole("button", { name: /^Invoices/ }).textContent).toContain("“invoice”");
    expect(screen.getByRole("button", { name: "All tasks" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(view);
    expect(useBoardViews.getState().filters.status).toBe("blocked");
    expect(openView).toHaveBeenCalledWith("board");
    expect(view.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("button", { name: "All tasks" }).getAttribute("aria-current")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save current filters…" })).toBeNull();
    act(() => useBoardViews.getState().setFilters({ search: "late" }));
    expect(view.getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("button", { name: "Save current filters…" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "All tasks" }));
    expect(useBoardViews.getState().filters).toEqual(NO_FILTERS);
    expect(blocked.id).toBeTruthy();
  });

  test("a view's menu renames, moves and deletes it", async () => {
    seed();
    useUi.setState({ askText: vi.fn(async () => "Stuck") });
    render(<BoardSidebar />);
    const menuOf = (name: RegExp) => {
      fireEvent.contextMenu(screen.getByRole("button", { name }));
      return useUi.getState().menu!.items;
    };
    let items = menuOf(/^Blocked/);
    expect(items.find((item) => item.label === "Move up")?.disabled).toBe(true);
    expect(items.find((item) => item.label === "Update with the current filters")?.disabled).toBe(true);
    await act(async () => items.find((item) => item.label === "Rename…")!.action!());
    expect(screen.getByRole("button", { name: /^Stuck/ })).toBeTruthy();
    useUi.setState({ askText: vi.fn(async () => "invoices"), message: null });
    items = menuOf(/^Stuck/);
    await act(async () => items.find((item) => item.label === "Rename…")!.action!());
    expect(useUi.getState().message).toMatchObject({ tone: "error", text: expect.stringContaining("already a view") });
    expect(screen.getByRole("button", { name: /^Stuck/ })).toBeTruthy();
    items = menuOf(/^Stuck/);
    act(() => items.find((item) => item.label === "Move down")!.action!());
    expect(useBoardViews.getState().views.map((view) => view.name)).toEqual(["Invoices", "Stuck"]);
    items = menuOf(/^Invoices/);
    act(() => items.find((item) => item.label === "Delete view")!.action!());
    expect(useBoardViews.getState().views.map((view) => view.name)).toEqual(["Stuck"]);
  });
});
