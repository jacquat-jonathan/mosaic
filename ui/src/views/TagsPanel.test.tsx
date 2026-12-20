// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { useTagRename } from "../state/tagRename";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { TagsPanel } from "./TagsPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useTagRename.setState({ request: null, done: null });
  useUi.setState({ menu: null });
});

test("tag errors remain distinct from empty loads and can be retried", async () => {
  vi.spyOn(api, "tags")
    .mockRejectedValueOnce(new Error("Tag index unavailable"))
    .mockResolvedValueOnce([{ tag: "project/active", count: 3 }]);
  render(<TagsPanel />);
  expect(screen.getByRole("status").textContent).toContain("Loading");
  expect((await screen.findByRole("alert")).textContent).toContain("Tag index unavailable");
  fireEvent.click(screen.getByRole("button", { name: "Retry tags" }));
  const tag = await screen.findByRole("button", { name: "Search #project/active · 3 notes" });
  // Focus moves in an effect after the list renders, so wait for it rather than racing it.
  await waitFor(() => expect(document.activeElement).toBe(tag));
  fireEvent.click(tag);
  expect(useUi.getState().searchQuery).toBe("tag:project/active");
});

test("a retry click before the failure's effects flush still focuses the loaded tags", async () => {
  vi.spyOn(api, "tags")
    .mockRejectedValueOnce(new Error("Tag index unavailable"))
    .mockResolvedValueOnce([{ tag: "project/active", count: 3 }]);
  // A mutation observer runs right after React commits the failure, before its passive effects run.
  const clicked = new Promise<void>((done) => {
    const observer = new MutationObserver(() => {
      const retry = screen.queryByRole("button", { name: "Retry tags" });
      if (!retry) return;
      observer.disconnect();
      fireEvent.click(retry);
      done();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  render(<TagsPanel />);
  await clicked;
  const tag = await screen.findByRole("button", { name: "Search #project/active · 3 notes" });
  await waitFor(() => expect(document.activeElement).toBe(tag));
});

test("a late tag result cannot overwrite a newer revision", async () => {
  let resolve!: (value: { tag: string; count: number }[]) => void;
  vi.spyOn(api, "tags")
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockResolvedValueOnce([]);
  render(<TagsPanel />);
  act(() => useVault.setState({ revision: useVault.getState().revision + 1 }));
  await screen.findByText("No tags yet. Add #tags to your notes.");
  await act(async () => resolve([{ tag: "old", count: 1 }]));
  expect(screen.queryByRole("button", { name: /#old/ })).toBeNull();
});

test("the list stays on screen while it updates, and a burst of saves asks for the tags once", async () => {
  const tags = vi.spyOn(api, "tags").mockResolvedValueOnce([{ tag: "draft", count: 1 }]);
  render(<TagsPanel />);
  await screen.findByRole("button", { name: /#draft/ });
  let resolve!: (value: { tag: string; count: number }[]) => void;
  tags.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  for (let save = 0; save < 3; save++) act(() => useVault.getState().touched());
  expect(tags).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(tags).toHaveBeenCalledTimes(2));
  // Updating: the old list is still there to click, announced as busy, with no "Loading tags…".
  expect(screen.getByRole("button", { name: /#draft/ })).toBeTruthy();
  expect(screen.queryByText("Loading tags…")).toBeNull();
  expect(screen.getByRole("group", { name: "Tags" }).getAttribute("aria-busy")).toBe("true");
  await act(async () =>
    resolve([
      { tag: "draft", count: 2 },
      { tag: "idea", count: 1 },
    ]),
  );
  expect(screen.getByRole("button", { name: /#idea/ })).toBeTruthy();
  expect(screen.getByRole("group", { name: "Tags" }).getAttribute("aria-busy")).toBe("false");
  expect(tags).toHaveBeenCalledTimes(2);
});

test("an update that fails replaces the list with the problem instead of leaving stale tags", async () => {
  const tags = vi.spyOn(api, "tags").mockResolvedValueOnce([{ tag: "draft", count: 1 }]);
  render(<TagsPanel />);
  await screen.findByRole("button", { name: /#draft/ });
  tags.mockRejectedValueOnce(new Error("index offline"));
  act(() => useVault.getState().touched());
  expect(await screen.findByText(/index offline/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /#draft/ })).toBeNull();
});

test("another vault's tags leave at once instead of staying clickable while the new ones load", async () => {
  const before = useVault.getState().vault;
  const tags = vi.spyOn(api, "tags").mockResolvedValueOnce([{ tag: "draft", count: 1 }]);
  try {
    render(<TagsPanel />);
    await screen.findByRole("button", { name: /#draft/ });
    let arrive: (value: { tag: string; count: number }[]) => void = () => {};
    tags.mockImplementationOnce(() => new Promise((resolve) => (arrive = resolve)));
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } as never }));
    expect(screen.queryByRole("button", { name: /#draft/ })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Loading");
    await act(async () => arrive([{ tag: "theirs", count: 2 }]));
    expect(screen.getByRole("button", { name: /#theirs/ })).toBeTruthy();
  } finally {
    act(() => useVault.setState({ vault: before }));
  }
});

test("a tag is renamed from its row: the button, F2 or the context menu", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault", history_warning: null } });
  vi.spyOn(api, "tags").mockResolvedValue([
    { tag: "draft", count: 2 },
    { tag: "idea", count: 1 },
  ]);
  render(<TagsPanel />);
  const row = await screen.findByRole("button", { name: "Search #draft · 2 notes" });
  const action = screen.getByRole("button", { name: "Rename tag draft…" });
  fireEvent.click(action);
  expect(useTagRename.getState().request).toEqual({ root: "/vault", tag: "draft", opener: action });

  useTagRename.setState({ request: null });
  fireEvent.keyDown(row, { key: "F2" });
  expect(useTagRename.getState().request).toEqual({ root: "/vault", tag: "draft", opener: row });

  useTagRename.setState({ request: null });
  fireEvent.contextMenu(screen.getByRole("button", { name: "Search #idea · 1 note" }), { clientX: 10, clientY: 20 });
  const menu = useUi.getState().menu!;
  expect([menu.x, menu.y, menu.items.map((item) => item.label)]).toEqual([10, 20, ["Search #idea", "Rename…"]]);
  act(() => menu.items[1].action!());
  expect(useTagRename.getState().request?.tag).toBe("idea");
  act(() => menu.items[0].action!());
  expect(useUi.getState().searchQuery).toBe("tag:idea");
  // Another key on the row is not a rename.
  useTagRename.setState({ request: null });
  fireEvent.keyDown(row, { key: "Enter" });
  expect(useTagRename.getState().request).toBeNull();
});

test("after a rename the list is asked for once and focus lands on the tag's new row", async () => {
  const tags = vi.spyOn(api, "tags").mockResolvedValueOnce([{ tag: "draft", count: 2 }]);
  render(<TagsPanel />);
  await screen.findByRole("button", { name: /#draft/ });
  tags.mockResolvedValue([
    { tag: "other", count: 4 },
    { tag: "Idea", count: 2 },
  ]);
  // The rename is done (its dialog closed, focus left nowhere) and the vault refreshed.
  act(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    useTagRename.setState({ done: { to: "idea" } });
    useVault.getState().touched();
    useVault.getState().touched();
  });
  // The old list stays until the new one is there.
  expect(screen.getByRole("button", { name: /#draft/ })).toBeTruthy();
  const row = await screen.findByRole("button", { name: "Search #Idea · 2 notes" });
  await waitFor(() => expect(document.activeElement).toBe(row));
  expect(tags).toHaveBeenCalledTimes(2);
  // A later refresh leaves focus where the person put it.
  act(() => {
    (document.activeElement as HTMLElement).blur();
    useVault.getState().touched();
  });
  await waitFor(() => expect(tags).toHaveBeenCalledTimes(3));
  expect(document.activeElement).toBe(document.body);
});

test("a list that arrives while the rename's dialog is still open waits for it to close", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault", history_warning: null } });
  const tags = vi.spyOn(api, "tags").mockResolvedValueOnce([{ tag: "draft", count: 2 }]);
  render(
    <>
      <TagsPanel />
      <input aria-label="Elsewhere" />
    </>,
  );
  const old = await screen.findByRole("button", { name: /^Search #draft/ });
  tags.mockResolvedValue([{ tag: "idea", count: 2 }]);
  act(() => {
    useTagRename.setState({ request: { root: "/vault", tag: "draft", opener: old }, done: { to: "idea" } });
    useVault.getState().touched();
  });
  const row = await screen.findByRole("button", { name: "Search #idea · 2 notes" });
  expect(document.activeElement).not.toBe(row);
  act(() => useTagRename.setState({ request: null }));
  expect(document.activeElement).toBe(row);

  // Focus the person moved somewhere else stays there.
  tags.mockResolvedValue([{ tag: "plan", count: 2 }]);
  screen.getByLabelText("Elsewhere").focus();
  act(() => {
    useTagRename.setState({ done: { to: "plan" } });
    useVault.getState().touched();
  });
  await screen.findByRole("button", { name: "Search #plan · 2 notes" });
  expect(document.activeElement).toBe(screen.getByLabelText("Elsewhere"));
});
