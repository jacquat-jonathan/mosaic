// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { VaultInfo } from "../ipc/types";
import { useUi, resetUiForTests } from "./ui";
import { leaveWorkspace, startQuitGuard } from "./unsaved";
import { readJournal } from "./journal";
import { useVault, resetVaultForTests } from "./vault";
import { useVaultPreferences } from "./vaultPreferences";
import { useWorkspace } from "./workspace";
import { AUTOSAVE_MS, FLUSH_MS, RETRY_MS, type Buffer, resetBuffersForTests } from "./buffers";
import { resetLayoutForTests } from "./layout";

type Written = Awaited<ReturnType<typeof api.write>>;
const ws = () => useWorkspace.getState();
const vaultA: VaultInfo = { root: "/a", name: "A", session: { root: "/a", generation: "1", vault_id: "a" } };
const vaultB: VaultInfo = { root: "/b", name: "B", session: { root: "/b", generation: "2", vault_id: "b" } };
const note = (path: string, patch: Partial<Buffer> = {}): Buffer => ({
  path,
  kind: "markdown",
  content: "saved",
  baseHash: "base",
  dirty: false,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
  ...patch,
});
function show(...buffers: Buffer[]) {
  useWorkspace.setState({
    panes: [{ id: "p", tabs: buffers.map((b) => b.path), active: buffers[0]?.path ?? null }],
    focused: "p",
    buffers: Object.fromEntries(buffers.map((b) => [b.path, b])),
  });
}
/** Answers the next confirmation with `answer` and records it. */
function answer(ok: boolean) {
  const asked: string[] = [];
  const ask = vi.spyOn(useUi.getState(), "ask").mockImplementation(async (opts) => {
    asked.push(opts.title);
    return ok;
  });
  return { asked, ask };
}

beforeEach(async () => {
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
  useVault.setState({ vault: vaultA, offline: false });
  await ws().restoreLayout("/a");
  vi.spyOn(api, "vaultPreferences").mockResolvedValue(useVaultPreferences.getState().value);
  vi.spyOn(api, "list").mockResolvedValue([]);
  vi.spyOn(api, "aliases").mockResolvedValue([]);
  vi.spyOn(api, "unfinishedRenames").mockResolvedValue([]);
  vi.spyOn(api, "bookmarks").mockResolvedValue([]);
  vi.spyOn(api, "mirrorAgents").mockResolvedValue({} as Awaited<ReturnType<typeof api.mirrorAgents>>);
  vi.spyOn(api, "read").mockImplementation(async (path) => ({
    path,
    kind: "markdown",
    content: "on disk",
    hash: "disk",
    size: 7,
    mtime: 1,
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("quitting right after typing saves the last words before the app exits", async () => {
  const write = vi.spyOn(api, "write").mockResolvedValue({ path: "Idea.md", hash: "new" } as Written);
  const hold = vi.spyOn(api, "holdQuit").mockResolvedValue();
  const finish = vi.spyOn(api, "finishQuit").mockResolvedValue();
  show(note("Idea.md"));
  ws().edit("Idea.md", "the last words");
  const off = await startQuitGuard();
  // ⌘Q before the autosave timer fires.
  window.dispatchEvent(new CustomEvent("mock-quit-requested"));
  await vi.waitFor(() => expect(finish).toHaveBeenCalled());
  off();
  expect(hold).toHaveBeenCalled();
  expect(write).toHaveBeenCalledWith("Idea.md", "the last words", "base", "1");
  expect(finish).toHaveBeenCalledWith(true);
  expect(ws().buffers["Idea.md"].dirty).toBe(false);
});

test("a note that can't be saved is only dropped on quit after the person agrees", async () => {
  vi.spyOn(api, "holdQuit").mockResolvedValue();
  const finish = vi.spyOn(api, "finishQuit").mockResolvedValue();
  show(note("Clash.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
  const refuse = answer(false);
  const off = await startQuitGuard();
  window.dispatchEvent(new CustomEvent("mock-quit-requested"));
  await vi.waitFor(() => expect(finish).toHaveBeenCalledWith(false));
  expect(refuse.asked).toEqual(["A note couldn't be saved"]);
  expect(ws().buffers["Clash.md"].content).toBe("mine");
  refuse.ask.mockRestore();
  answer(true);
  window.dispatchEvent(new CustomEvent("mock-quit-requested"));
  await vi.waitFor(() => expect(finish).toHaveBeenLastCalledWith(true));
  off();
});

test("a save that never finishes doesn't hold quitting forever: it is asked about", async () => {
  vi.useFakeTimers();
  vi.spyOn(api, "write").mockImplementation(() => new Promise(() => {}));
  show(note("Stuck.md", { content: "typed", dirty: true }));
  const { asked } = answer(true);
  const leaving = leaveWorkspace("quit");
  await vi.advanceTimersByTimeAsync(FLUSH_MS);
  expect(await leaving).toBe(true);
  expect(asked).toEqual(["A note couldn't be saved"]);
});

test("switching vaults with a pending autosave saves it to the vault it was typed in", async () => {
  const write = vi.spyOn(api, "write").mockResolvedValue({ path: "Ideas.md", hash: "new" } as Written);
  vi.spyOn(api, "openVault").mockResolvedValue(vaultB);
  show(note("Ideas.md"));
  ws().edit("Ideas.md", "typed in vault A");
  await useVault.getState().openVault("/b");
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith("Ideas.md", "typed in vault A", "base", "1");
  expect(useVault.getState().vault).toBe(vaultB);
  await new Promise((done) => setTimeout(done, AUTOSAVE_MS + 50));
  expect(write).toHaveBeenCalledTimes(1);
});

test("a note opened and typed in while the next vault opens is never saved there", async () => {
  const write = vi.spyOn(api, "write");
  let finish!: () => void;
  vi.spyOn(api, "openVault").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(vaultB);
      }),
  );
  const switching = useVault.getState().openVault("/b");
  await vi.waitFor(() => expect(finish).toBeDefined());
  // The old tree is still on screen: open one of its notes and type.
  await ws().open("Old.md");
  ws().edit("Old.md", "typed during the switch");
  finish();
  await switching;
  expect(useVault.getState().vault).toBe(vaultB);
  expect(ws().buffers["Old.md"]?.content).not.toBe("typed during the switch");
  await new Promise((done) => setTimeout(done, AUTOSAVE_MS + 50));
  expect(write).not.toHaveBeenCalledWith(expect.anything(), "typed during the switch", expect.anything(), "2");
});

test("switching is cancelled when the person keeps a note that can't be saved", async () => {
  const open = vi.spyOn(api, "openVault").mockResolvedValue(vaultB);
  show(note("Clash.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
  const { asked } = answer(false);
  await useVault.getState().openVault("/b");
  expect(asked).toEqual(["A note couldn't be saved"]);
  expect(open).not.toHaveBeenCalled();
  expect(useVault.getState().vault).toBe(vaultA);
  expect(ws().buffers["Clash.md"].content).toBe("mine");
});

test("a failed open brings back the last vault's tabs", async () => {
  vi.spyOn(api, "openVault").mockRejectedValue({ code: "not_found", message: "not found: /b", current_hash: null });
  show(note("Kept.md"));
  await useVault.getState().openVault("/b");
  expect(useVault.getState().vault).toBe(vaultA);
  expect(useVault.getState().error).toBe("not found: /b");
  expect(ws().panes[0].tabs).toEqual(["Kept.md"]);
  expect(ws().buffers["Kept.md"].content).toBe("on disk");
});

test("a failed save is retried with backoff until it goes through", async () => {
  vi.useFakeTimers();
  const write = vi
    .spyOn(api, "write")
    .mockRejectedValueOnce({ code: "io", message: "disk full", current_hash: null })
    .mockRejectedValueOnce({ code: "io", message: "disk full", current_hash: null })
    .mockResolvedValue({ path: "Log.md", hash: "new" } as Written);
  show(note("Log.md", { content: "entry", dirty: true }));
  await ws().save("Log.md");
  expect(ws().buffers["Log.md"].error).toBe("disk full");
  await vi.advanceTimersByTimeAsync(RETRY_MS);
  expect(write).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(RETRY_MS);
  expect(write).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(RETRY_MS);
  expect(write).toHaveBeenCalledTimes(3);
  expect(ws().buffers["Log.md"]).toMatchObject({ dirty: false, error: null });
});

test("a save refused for another activation is not retried", async () => {
  vi.useFakeTimers();
  const write = vi
    .spyOn(api, "write")
    .mockRejectedValue({ code: "stale_session", message: "The vault changed. Try again.", current_hash: null });
  show(note("Gone.md", { content: "entry", dirty: true }));
  await ws().save("Gone.md");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(write).toHaveBeenCalledTimes(1);
});

test("closing a conflicted tab asks before its changes are discarded", async () => {
  show(note("Clash.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }), note("Other.md"));
  const keep = answer(false);
  ws().closeTab("p", "Clash.md");
  await vi.waitFor(() => expect(keep.asked).toEqual(["Discard unsaved changes to “Clash.md”?"]));
  expect(ws().panes[0].tabs).toContain("Clash.md");
  keep.ask.mockRestore();
  answer(true);
  ws().closeTab("p", "Clash.md");
  await vi.waitFor(() => expect(ws().panes[0].tabs).toEqual(["Other.md"]));
  expect(ws().buffers["Clash.md"]).toBeUndefined();
});

test("closing a tab with unsaved changes saves them at once", async () => {
  const write = vi.spyOn(api, "write").mockResolvedValue({ path: "Draft.md", hash: "new" } as Written);
  const ask = vi.spyOn(useUi.getState(), "ask");
  show(note("Draft.md"), note("Other.md"));
  ws().edit("Draft.md", "keep this");
  ws().closeTab("p", "Draft.md");
  expect(ws().panes[0].tabs).toEqual(["Other.md"]);
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("Draft.md", "keep this", "base", "1"));
  expect(ask).not.toHaveBeenCalled();
});

test("reconnecting saves the changes kept while the vault was away", async () => {
  useVault.setState({ offline: true });
  vi.spyOn(api, "openVault").mockResolvedValue({ ...vaultA, session: { ...vaultA.session!, generation: "3" } });
  vi.spyOn(ws(), "externalChange").mockResolvedValue();
  const write = vi.spyOn(api, "write").mockResolvedValue({ path: "Away.md", hash: "new" } as Written);
  show(note("Away.md", { content: "offline words", dirty: true, error: "io error" }));
  await useVault.getState().openVault("/a", { preserveWorkspace: true });
  expect(write).toHaveBeenCalledWith("Away.md", "offline words", "base", "3");
  expect(ws().buffers["Away.md"]).toMatchObject({ dirty: false, error: null });
});

test("a language change that gave up waiting asks nothing and keeps the crash-recovery journal", async () => {
  show(note("Clash.md", { content: "mine", dirty: true, conflict: { diskHash: "theirs" } }));
  const journaled = () => Object.keys(readJournal()).some((key) => key.endsWith("Clash.md"));
  const { asked } = answer(true);
  expect(await leaveWorkspace("language", () => false)).toBe(false);
  expect(asked).toEqual([]);
  expect(journaled()).toBe(true);
  expect(ws().buffers["Clash.md"].content).toBe("mine");
  // Answered in time, "Change anyway" drops it: the reload follows.
  expect(await leaveWorkspace("language", () => true)).toBe(true);
  expect(asked).toEqual(["A note couldn't be saved"]);
  expect(journaled()).toBe(false);
});
