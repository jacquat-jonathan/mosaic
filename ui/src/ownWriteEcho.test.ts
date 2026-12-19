// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./ipc/api";
import type { Entry } from "./ipc/types";
import { startMenu } from "./menu";
import { useSettings } from "./state/settings";
import { useVault, resetVaultForTests } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { AUTOSAVE_MS, isOwnWriteEcho, OWN_WRITE_ECHO_MS, resetBuffersForTests } from "./state/buffers";
import { startVaultSync } from "./sync";
import { resetLayoutForTests } from "./state/layout";

const ws = () => useWorkspace.getState();
type Read = Awaited<ReturnType<typeof api.read>>;
const entry = (path: string): Entry => ({ path, name: path, is_dir: false, kind: "markdown", size: 4, mtime: 1 });

beforeEach(async () => {
  resetVaultForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  useVault.setState({ vault: { root: "/v", name: "v" } as never, entries: [entry("Note.md"), entry("Other.md")] });
  await ws().restoreLayout("/v");
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("the watcher's echo of an autosave doesn't list the whole vault again", async () => {
  vi.useFakeTimers();
  vi.spyOn(api, "read").mockResolvedValue({
    path: "Note.md",
    kind: "markdown",
    content: "text",
    hash: "h0",
    size: 4,
    mtime: 1,
  } as unknown as Read);
  vi.spyOn(api, "write").mockResolvedValue({ path: "Note.md", hash: "h1" } as never);
  const refresh = vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();
  const refreshPaths = vi.spyOn(useVault.getState(), "refreshPaths").mockResolvedValue();
  await ws().open("Note.md");
  const before = useVault.getState().revision;
  ws().edit("Note.md", "text and more");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  // One revision bump for the save; the entry shows the new size.
  expect(useVault.getState().revision).toBe(before + 1);
  expect(useVault.getState().entries.find((e) => e.path === "Note.md")?.size).toBe(13);
  expect(isOwnWriteEcho("Note.md")).toBe(true);

  const stop = await startVaultSync();
  try {
    const emit = (paths: string[]) =>
      window.dispatchEvent(new CustomEvent("mock-vault-changed", { detail: { paths, root_missing: false } }));
    emit(["Note.md"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshPaths).not.toHaveBeenCalled();
    // A change from elsewhere still updates the tree, and so does the same path once the echo is past.
    emit(["Note.md", "Other.md"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshPaths.mock.calls).toEqual([[["Other.md"]]]);
    vi.advanceTimersByTime(OWN_WRITE_ECHO_MS);
    expect(isOwnWriteEcho("Note.md")).toBe(false);
    emit(["Note.md"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshPaths.mock.calls).toEqual([[["Other.md"]], [["Note.md"]]]);
    // Neither listed the whole vault.
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

test("typing doesn't recompute the native menu; opening a split does", async () => {
  useVault.setState({ vault: { root: "/v", name: "v" } as never });
  vi.spyOn(api, "read").mockResolvedValue({ path: "Note.md", kind: "markdown", content: "a", hash: "h0" } as never);
  vi.spyOn(api, "write").mockResolvedValue({ path: "Note.md", hash: "h1" } as never);
  await ws().open("Note.md");
  ws().edit("Note.md", "ab");
  const stop = await startMenu(vi.fn().mockResolvedValue(undefined));
  try {
    // Computing the menu reads the settings for every command's shortcut.
    const reads = vi.spyOn(useSettings, "getState");
    for (const text of ["abc", "abcd", "abcde"]) ws().edit("Note.md", text);
    expect(reads).not.toHaveBeenCalled();
    ws().split("row");
    expect(reads).toHaveBeenCalled();
  } finally {
    stop();
  }
});

test("a note saved again after it was deleted shows up in the tree again", async () => {
  vi.useFakeTimers();
  useVault.setState({ entries: [entry("Other.md")] }); // the tree no longer lists it
  vi.spyOn(api, "read").mockResolvedValue({ path: "Note.md", kind: "markdown", content: "a", hash: "h0" } as never);
  vi.spyOn(api, "write").mockResolvedValue({ path: "Note.md", hash: "h1" } as never);
  const refreshPaths = vi.spyOn(useVault.getState(), "refreshPaths").mockResolvedValue();
  await ws().open("Note.md");
  ws().edit("Note.md", "saved again");
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(isOwnWriteEcho("Note.md")).toBe(false);
  const stop = await startVaultSync();
  try {
    window.dispatchEvent(
      new CustomEvent("mock-vault-changed", { detail: { paths: ["Note.md"], root_missing: false } }),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(refreshPaths.mock.calls).toEqual([[["Note.md"]]]);
  } finally {
    stop();
  }
});
