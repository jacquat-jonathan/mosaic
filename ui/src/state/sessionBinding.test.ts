// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deletePath, duplicatePath, moveAllInto } from "../actions";
import { api } from "../ipc/api";
import { mockCommands } from "../ipc/mock";
import type { VaultInfo } from "../ipc/types";
import { useUi, resetUiForTests } from "./ui";
import { useVault, resetVaultForTests } from "./vault";
import { resetLayoutForTests } from "./layout";
import { resetBuffersForTests } from "./buffers";

const vaultA: VaultInfo = { root: "/a", name: "A", session: { root: "/a", generation: "1", vault_id: "a" } };
const vaultB: VaultInfo = { root: "/b", name: "B", session: { root: "/b", generation: "2", vault_id: "b" } };
type Renamed = Awaited<ReturnType<typeof api.rename>>;

beforeEach(() => {
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  useVault.setState({ vault: vaultA, entries: [] });
  vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();
});
afterEach(() => vi.restoreAllMocks());

test("commands carry the activation they were made in", async () => {
  const remove = vi
    .spyOn(mockCommands, "deletePath")
    .mockResolvedValue({ deleted: [], proposed: [], operation: null, failed: null });
  const accept = vi.spyOn(mockCommands, "acceptProposal").mockResolvedValue("Note.md");
  const undo = vi.spyOn(mockCommands, "undoChange").mockResolvedValue("Note.md");
  await api.remove("Note.md");
  await api.acceptProposal(12);
  await api.undoChange(7);
  expect(remove).toHaveBeenCalledWith("Note.md", "1");
  expect(accept).toHaveBeenCalledWith(12, false, null, null, "1");
  expect(undo).toHaveBeenCalledWith(7, "1");
});

test("the mock host refuses a change meant for another activation, like the app", async () => {
  const opened = await mockCommands.openVault("/mock/vault");
  const current = opened.session!.generation;
  const stale = String(Number(current) - 1);
  await mockCommands.createFile("Kept.md", "kept", "");
  await expect(mockCommands.deletePath("Kept.md", stale)).rejects.toMatchObject({ code: "stale_session" });
  await expect(mockCommands.writeFile("Kept.md", "lost", null, stale)).rejects.toMatchObject({
    code: "stale_session",
  });
  await expect(mockCommands.setBookmarks(["Kept.md"], stale)).rejects.toMatchObject({ code: "stale_session" });
  await expect(mockCommands.tesseraApprove([{ path: "Kept.md", hash: "h" }], stale)).rejects.toMatchObject({
    code: "stale_session",
  });
  expect((await mockCommands.readFile("Kept.md")).content).toBe("kept");
  await mockCommands.deletePath("Kept.md", current);
});

test("every vault-changing command carries the current activation, and the mock refuses an old one", async () => {
  const create = vi.spyOn(mockCommands, "createFile");
  const prefs = vi.spyOn(mockCommands, "setVaultPreferences");
  const task = vi.spyOn(mockCommands, "setTask").mockResolvedValue(null as never);
  const health = vi.spyOn(mockCommands, "indexHealth");
  await api.create("Via.md", "x").catch(() => {});
  await api.setVaultPreferences({ daily_folder: "Daily" }).catch(() => {});
  await api.setTask("Via.md", 1, "x", true);
  await api.indexHealth().catch(() => {});
  expect(create).toHaveBeenCalledWith("Via.md", "x", "1");
  expect(prefs).toHaveBeenCalledWith({ daily_folder: "Daily" }, "1");
  expect(task).toHaveBeenCalledWith("Via.md", 1, "x", true, "1");
  expect(health).toHaveBeenCalledWith("1");
  task.mockRestore();

  // A → B → A: the same folder, opened again, is a new activation.
  const first = (await mockCommands.openVault("/mock/vault")).session!.generation;
  await mockCommands.openVault("/mock/vault");
  const current = (await mockCommands.openVault("/mock/vault")).session!.generation;
  expect(current).not.toBe(first);
  await mockCommands.createFile("Tasks.md", "- [ ] one\n", current);
  const refused = [
    () => mockCommands.createFile("New.md", "x", first),
    () => mockCommands.appendFile("Tasks.md", "x", first),
    () => mockCommands.setVaultPreferences({ daily_folder: "Elsewhere" }, first),
    () => mockCommands.setTemplateConfig({ version: 1, folder: "Elsewhere", rules: [] }, first),
    () => mockCommands.createNote({ path: "Made.md", template: null, timestamp: "2026-11-05T12:00:00Z" }, first),
    () => mockCommands.setTask("Tasks.md", 1, "one", true, first),
    () => mockCommands.setTaskWorkflow("Tasks.md", 1, "one", "todo", "done", first),
    () => mockCommands.linkMention("Tasks.md", 1, "one", "Other", first),
    () => mockCommands.carryOver("2026-11-05", null, null, first),
    () => mockCommands.mirrorAgents(first),
    () => mockCommands.rebuildIndex(first),
    () => mockCommands.indexHealth(first),
  ];
  for (const call of refused) await expect(call()).rejects.toMatchObject({ code: "stale_session" });
  expect((await mockCommands.readFile("Tasks.md")).content).toBe("- [ ] one\n");
  await expect(mockCommands.readFile("New.md")).rejects.toBeTruthy();
  await mockCommands.createFile("New.md", "x", current);
});

test("moving several items stops when another vault is opened meanwhile", async () => {
  const rename = vi.spyOn(api, "rename").mockImplementation(async (_from, to) => {
    // The first move finishes after the person switched vaults.
    useVault.setState({ vault: vaultB });
    return { path: to, updated_links_in: [] } as unknown as Renamed;
  });
  await moveAllInto(["One.md", "Two.md", "Three.md"], "Folder");
  expect(rename).toHaveBeenCalledTimes(1);
  expect(rename).toHaveBeenCalledWith("One.md", "Folder/One.md", "1");
});

test("a deletion confirmed after switching vaults deletes nothing", async () => {
  const remove = vi.spyOn(api, "remove");
  vi.spyOn(useUi.getState(), "ask").mockImplementation(async () => {
    useVault.setState({ vault: vaultB });
    return true;
  });
  useVault.setState({ vault: vaultA });
  const { useWorkspace } = await import("./workspace");
  useWorkspace.setState({ buffers: { "Doomed.md": { dirty: true, path: "Doomed.md" } as never } });
  await deletePath("Doomed.md", false);
  expect(remove).not.toHaveBeenCalled();
});

test("a duplicate finished after a switch doesn't select anything in the new vault", async () => {
  useVault.setState({ entries: [{ path: "Note.md", name: "Note.md", is_dir: false } as never] });
  vi.spyOn(api, "copy").mockImplementation(async (_from, to) => {
    useVault.setState({ vault: vaultB });
    return { path: to, hash: "h" } as Awaited<ReturnType<typeof api.copy>>;
  });
  const select = vi.spyOn(useVault.getState(), "setSelection");
  await duplicatePath("Note.md");
  expect(api.copy).toHaveBeenCalledWith("Note.md", "Note 1.md");
  expect(select).not.toHaveBeenCalled();
});

test("files dropped on one vault are imported there or not at all", async () => {
  const { importDropped } = await import("../actions");
  const imported = vi.spyOn(api, "importFile").mockImplementation(async (path) => {
    useVault.setState({ vault: vaultB });
    return { path, hash: "h" } as Awaited<ReturnType<typeof api.importFile>>;
  });
  const file = (name: string) => new File(["x"], name);
  await importDropped([file("one.txt"), file("two.txt")], "");
  expect(imported.mock.calls.map((call) => call[2])).toEqual(["1", "1"]);
});

test("a move to the Trash that fails lists the tree again before it shows the error", async () => {
  const refresh = vi.mocked(useVault.getState().refresh);
  vi.spyOn(api, "removeAll").mockRejectedValue({ code: "io", message: "the Trash refused it" });
  expect(await useVault.getState().removeAll(["A.md", "B.md"])).toBeNull();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(useVault.getState().error).toBe("the Trash refused it");
  // A tree that can't be listed doesn't hide the failure.
  refresh.mockRejectedValueOnce(new Error("offline"));
  useVault.setState({ error: null });
  expect(await useVault.getState().removeAll(["A.md", "B.md"])).toBeNull();
  expect(useVault.getState().error).toBe("the Trash refused it");
  // A partial move comes back as it is, for the caller to show.
  const partial = { deleted: ["A.md"], proposed: [], operation: 3, failed: { path: "B.md", error: "in use" } };
  vi.mocked(api.removeAll).mockResolvedValueOnce(partial);
  expect(await useVault.getState().removeAll(["A.md", "B.md"])).toEqual(partial);
});

test("a deletion, move, bookmark or link fix keeps the vault it was started in", async () => {
  const remove = vi.spyOn(api, "remove").mockImplementation(async () => {
    useVault.setState({ vault: vaultB });
    return { deleted: ["Note.md"], proposed: [], operation: 1, failed: null };
  });
  expect(await useVault.getState().remove("Note.md")).toBeNull();
  expect(remove).toHaveBeenCalledWith("Note.md", "1");
  useVault.setState({ vault: vaultA });
  const rename = vi.spyOn(api, "rename").mockResolvedValue({ path: "B.md", updated_links_in: [] } as never);
  const fix = vi.spyOn(api, "fixLinks").mockResolvedValue({ path: "B.md", updated_links_in: [] } as never);
  const bookmarks = vi.spyOn(api, "setBookmarks").mockResolvedValue(null);
  await useVault.getState().rename("A.md", "B.md");
  await useVault.getState().fixLinks(4);
  await useVault.getState().setBookmarks(["B.md"]);
  expect(rename).toHaveBeenCalledWith("A.md", "B.md", "1");
  expect(fix).toHaveBeenCalledWith(4, "1");
  expect(bookmarks).toHaveBeenCalledWith(["B.md"], "1");
});

test("workflow commands from an earlier activation, or with none, are refused after A → B → A", async () => {
  const a = (await mockCommands.openVault("/mock/vault")).session!.generation;
  const b = (await mockCommands.openVault("/mock/other")).session!.generation;
  const current = (await mockCommands.openVault("/mock/vault")).session!.generation;
  const note = { kind: "note", path: "Note.md" } as const;
  const calls = (generation: string) => [
    mockCommands.tesseraStatus(generation),
    mockCommands.tesseraRun("digest", null, generation),
    mockCommands.tesseraRunOn("digest", note, null, generation),
    mockCommands.tesseraCancelWaiting(1, generation),
    mockCommands.tesseraStop(1, generation),
    mockCommands.tesseraTranscript(1, generation),
    mockCommands.tesseraDismissNotice(generation),
    mockCommands.tesseraTestEvent("digest", "Note.md", generation),
    mockCommands.tesseraPauseAll(true, generation),
    mockCommands.tesseraPauseAgent("digest", true, generation),
    mockCommands.tesseraSetMaxChainDepth(2, generation),
    mockCommands.tesseraSetMaxRunMinutes(10, generation),
    mockCommands.tesseraPendingApprovals(generation),
  ];
  for (const stale of [a, b, ""])
    for (const call of calls(stale)) await expect(call).rejects.toMatchObject({ code: "stale_session" });
  expect((await mockCommands.tesseraStatus(current)).paused).toBe(false);
});

test("workflow commands carry the activation, and a run on an item the one it was chosen in", async () => {
  const status = vi.spyOn(mockCommands, "tesseraStatus").mockResolvedValue({} as never);
  const stop = vi.spyOn(mockCommands, "tesseraStop").mockResolvedValue(null);
  await api.tesseraStatus();
  await api.tesseraStop(4);
  expect(status).toHaveBeenCalledWith("1");
  expect(stop).toHaveBeenCalledWith(4, "1");
});
