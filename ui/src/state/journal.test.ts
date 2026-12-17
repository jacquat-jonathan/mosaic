// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import {
  JOURNAL_DELAY_MS,
  JOURNAL_MAX_ENTRY,
  JOURNAL_MAX_TOTAL,
  journalNow,
  readJournal,
  recoverUnsavedEdits,
  startUnsavedJournal,
  type JournalEntry,
} from "./journal";
import { useUi } from "./ui";
import { useVault } from "./vault";
import { useWorkspace } from "./workspace";
import { AUTOSAVE_MS } from "./buffers";

const ws = () => useWorkspace.getState();
type Read = Awaited<ReturnType<typeof api.read>>;
type Write = Awaited<ReturnType<typeof api.write>>;
const file = (path: string, content: string, hash: string) =>
  ({ path, kind: "markdown", content, hash, size: content.length, mtime: 1 }) as unknown as Read;
const notFound = { code: "not_found", message: "not found" };
let vaultSeq = 0;
let vaultId = "";

function openVault(id: string) {
  useVault.setState({
    vault: { root: "/v", name: "v", session: { root: "/v", generation: "1", vault_id: id } } as never,
  });
}
function seed(entries: Partial<JournalEntry>[]) {
  const all: Record<string, JournalEntry> = {};
  for (const e of entries) {
    const full = { vault: vaultId, root: "/v", kind: "markdown", baseHash: "h0", time: 1, content: "", path: "", ...e };
    all[`${full.vault}\u0000${full.path}`] = full as JournalEntry;
  }
  localStorage.setItem("mosaic:unsaved-journal", JSON.stringify(all));
}
const answers = (...replies: boolean[]) => {
  const ask = vi.fn(async () => replies.shift() ?? false);
  useUi.setState({ ask });
  return ask;
};

beforeEach(async () => {
  localStorage.clear();
  vaultId = `vault-${++vaultSeq}`; // a fresh vault per test: recovery is offered once per vault
  openVault(vaultId);
  await ws().restoreLayout("/v");
  useWorkspace.setState({ panes: [{ id: "p", tabs: [], active: null }], focused: "p", buffers: {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("an unsaved edit is journaled shortly after it, and forgotten once saved", async () => {
  vi.useFakeTimers();
  const stop = startUnsavedJournal();
  try {
    await recoverUnsavedEdits(); // nothing to offer: the vault's entries now follow its buffers
    vi.spyOn(api, "read").mockResolvedValueOnce(file("Note.md", "base", "h0"));
    await ws().open("Note.md");
    let release!: (w: Write) => void;
    vi.spyOn(api, "write").mockReturnValueOnce(
      new Promise((done) => {
        release = done;
      }),
    );
    ws().edit("Note.md", "typed");
    await vi.advanceTimersByTimeAsync(JOURNAL_DELAY_MS + 10); // the autosave is still on its way
    expect(Object.values(readJournal())).toEqual([
      expect.objectContaining({ vault: vaultId, path: "Note.md", baseHash: "h0", content: "typed" }),
    ]);
    release({ path: "Note.md", hash: "h1" } as Write);
    await vi.advanceTimersByTimeAsync(JOURNAL_DELAY_MS + 10);
    expect(ws().buffers["Note.md"].dirty).toBe(false);
    expect(readJournal()).toEqual({});
  } finally {
    stop();
  }
});

test("after a crash, edits made on the file as it still is are restored as unsaved and saved", async () => {
  vi.useFakeTimers();
  seed([{ path: "Note.md", content: "typed before the crash" }]);
  vi.spyOn(api, "read").mockResolvedValue(file("Note.md", "base", "h0"));
  const write = vi.spyOn(api, "write").mockImplementation(async (path) => ({ path, hash: "h1" }) as Write);
  const ask = answers(true);
  await recoverUnsavedEdits();
  expect(ask).toHaveBeenCalledTimes(1);
  expect(ws().panes[0].tabs).toEqual(["Note.md"]);
  expect(ws().buffers["Note.md"]).toMatchObject({ content: "typed before the crash", dirty: true, conflict: null });
  await vi.advanceTimersByTimeAsync(AUTOSAVE_MS + 10);
  expect(write.mock.calls[0].slice(0, 3)).toEqual(["Note.md", "typed before the crash", "h0"]);
  journalNow();
  expect(readJournal()).toEqual({});
});

test("edits to a file that changed since are offered as a conflict, never written over it", async () => {
  seed([{ path: "Note.md", content: "mine" }]);
  vi.spyOn(api, "read").mockResolvedValue(file("Note.md", "an agent's version", "h9"));
  const write = vi.spyOn(api, "write");
  answers(true);
  await recoverUnsavedEdits();
  expect(ws().buffers["Note.md"]).toMatchObject({
    content: "mine",
    baseHash: "h0",
    dirty: true,
    conflict: { diskHash: "h9" },
  });
  await ws().save("Note.md");
  expect(write).not.toHaveBeenCalled();
});

test("edits to a file deleted since come back as a deleted file's draft", async () => {
  seed([{ path: "Gone.md", content: "mine" }]);
  vi.spyOn(api, "read").mockRejectedValue(notFound);
  answers(true);
  await recoverUnsavedEdits();
  expect(ws().buffers["Gone.md"]).toMatchObject({ content: "mine", dirty: true, deleted: true, error: null });
});

test("declined edits are discarded on request, or offered again next time", async () => {
  seed([
    { path: "Discard.md", content: "a", time: 1 },
    { path: "Later.md", content: "b", time: 2 },
  ]);
  vi.spyOn(api, "read").mockImplementation(async (path) => file(path, "disk", "h0"));
  // Discard.md: not restored, then discarded. Later.md: not restored, not discarded.
  const ask = answers(false, true, false, false);
  await recoverUnsavedEdits();
  expect(ask).toHaveBeenCalledTimes(4);
  expect(ws().panes[0].tabs).toEqual([]);
  journalNow();
  expect(Object.values(readJournal()).map((e) => e.path)).toEqual(["Later.md"]);
});

test("edits that reached the disk after all, or belong to another vault, aren't offered", async () => {
  seed([
    { path: "Saved.md", content: "same" },
    { path: "Other.md", content: "x", vault: "another-vault" },
  ]);
  vi.spyOn(api, "read").mockResolvedValue(file("Saved.md", "same", "h1"));
  const ask = answers();
  await recoverUnsavedEdits();
  expect(ask).not.toHaveBeenCalled();
  expect(Object.values(readJournal()).map((e) => e.path)).toEqual(["Other.md"]);
});

test("the journal stays bounded: huge buffers aren't kept and the oldest entries go first", async () => {
  await recoverUnsavedEdits();
  const big = "x".repeat(JOURNAL_MAX_ENTRY + 1);
  const part = "y".repeat(Math.floor(JOURNAL_MAX_TOTAL / 3));
  seed([
    { path: "Old.md", content: part, time: 1 },
    { path: "Older.md", content: part, time: 0, vault: "another-vault" },
  ]);
  const buffer = {
    kind: "markdown" as const,
    baseHash: "h0",
    dirty: true,
    conflict: null,
    deleted: false,
    error: null,
    version: 1,
  };
  useWorkspace.setState({
    buffers: {
      "Old.md": { ...buffer, path: "Old.md", content: part },
      "Huge.md": { ...buffer, path: "Huge.md", content: big },
      "New.md": { ...buffer, path: "New.md", content: part },
      "Newest.md": { ...buffer, path: "Newest.md", content: part },
    },
  });
  journalNow();
  const kept = Object.values(readJournal());
  expect(kept.map((e) => e.path).sort()).toEqual(["New.md", "Newest.md", "Old.md"]);
  expect(kept.reduce((n, e) => n + e.content.length, 0)).toBeLessThanOrEqual(JOURNAL_MAX_TOTAL);
});

test("edits dropped with Quit anyway aren't offered back", async () => {
  const { leaveWorkspace } = await import("./unsaved");
  seed([{ path: "Stuck.md", content: "mine" }]);
  const buffer = { kind: "markdown" as const, baseHash: "h0", dirty: true, deleted: false, error: null, version: 1 };
  useWorkspace.setState({
    buffers: { "Stuck.md": { ...buffer, path: "Stuck.md", content: "mine", conflict: { diskHash: "h9" } } },
  });
  answers(false);
  expect(await leaveWorkspace("quit")).toBe(false);
  expect(Object.keys(readJournal())).toHaveLength(1);
  answers(true);
  expect(await leaveWorkspace("quit")).toBe(true);
  expect(readJournal()).toEqual({});
});

test("an entry goes as soon as its note saves, even before this vault's edits were offered back", async () => {
  const stop = startUnsavedJournal();
  try {
    seed([{ path: "Note.md", content: "typed" }]);
    const buffer = {
      kind: "markdown" as const,
      baseHash: "h0",
      conflict: null,
      deleted: false,
      error: null,
      version: 1,
    };
    useWorkspace.setState({ buffers: { "Note.md": { ...buffer, path: "Note.md", content: "typed", dirty: true } } });
    useWorkspace.setState({ buffers: { "Note.md": { ...buffer, path: "Note.md", content: "typed", dirty: false } } });
    expect(readJournal()).toEqual({});
  } finally {
    stop();
  }
});

test("edits whose note couldn't be opened to restore them are kept for next time", async () => {
  seed([{ path: "Note.md", content: "mine" }]);
  vi.spyOn(api, "read").mockResolvedValue(file("Note.md", "disk", "h0"));
  answers(true);
  // Opening is refused (the person stayed on an unsaved draft elsewhere).
  useWorkspace.setState({ open: vi.fn(async () => {}) });
  await recoverUnsavedEdits();
  journalNow();
  expect(Object.values(readJournal()).map((e) => e.content)).toEqual(["mine"]);
});
