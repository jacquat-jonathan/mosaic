// @vitest-environment jsdom
// Which window may call which command, in the mock as in the host (src-tauri/src/surface.rs, whose
// tables the mock reads from the bindings): calls from the wrong window are refused here too, so a
// page that makes one fails in the UI's tests.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./api";
import { calendarSync } from "./calendarSync";
import { MAIN_WINDOW_COMMANDS, OWN_NOTE_COMMANDS } from "./bindings";
import { forgetRequests, mockInvoke, refusedRequests, requestedCommands, resetMock } from "./mock";
import { setWindowKindForTests, type WindowKind } from "../noteWindow";

/** Plays the page at `address`, as the window of that kind. */
function page(kind: WindowKind, address: string) {
  window.history.replaceState(null, "", address);
  setWindowKindForTests(kind);
}
const create = (path: string, content = "text") => mockInvoke("create_file", { path, content, root: null });
const denied = (reason: string) => ({ code: "denied", message: `not allowed: ${reason}`, current_hash: null });
const notItsNote = (command: string) => denied(`${command}: a note window changes only the note it shows`);

beforeEach(async () => {
  resetMock();
  page("main", "/");
  await api.openVault("/mock/vault");
  for (const path of ["Notes/Plan.md", "Other.md"]) await create(path);
});
afterEach(() => {
  page("main", "/");
  vi.restoreAllMocks();
});

describe("the main window", () => {
  test("calls what belongs to it, and changes any file", async () => {
    await expect(api.closeNoteWindows(true)).resolves.toEqual({ open: 0, kept: false });
    await expect(api.reportOpenNotes(null, [])).resolves.toBeNull();
    const read = await api.read("Other.md");
    await expect(api.write("Other.md", "changed", read.hash)).resolves.toMatchObject({ path: "Other.md" });
    await expect(api.remove("Notes/Plan.md")).resolves.toMatchObject({ deleted: ["Notes/Plan.md"] });
  });
});

describe("a note window", () => {
  beforeEach(() => page("note", "/?window=note&path=Notes%2FPlan.md"));

  test("calls nothing that belongs to the main window", async () => {
    expect(MAIN_WINDOW_COMMANDS.length).toBeGreaterThan(40);
    for (const command of MAIN_WINDOW_COMMANDS)
      await expect(mockInvoke(command, {}), command).rejects.toEqual(denied(`${command} belongs to the main window`));
    // Through the UI's own wrappers too.
    await expect(api.openVault("/elsewhere")).rejects.toMatchObject({ code: "denied" });
    await expect(api.closeNoteWindows(true)).rejects.toMatchObject({ code: "denied" });
    await expect(api.reportOpenNotes(null, [])).rejects.toMatchObject({ code: "denied" });
    await expect(api.removeAll(["Other.md"])).rejects.toMatchObject({ code: "denied" });
    await expect(api.undoOperation(1)).rejects.toMatchObject({ code: "denied" });
    await expect(api.openNoteWindow("Other.md")).rejects.toMatchObject({ code: "denied" });
  });

  test("reaches no calendar account, not even to read one", async () => {
    const sync = MAIN_WINDOW_COMMANDS.filter((command) => command.startsWith("calendar_sync_"));
    expect(sync).toHaveLength(26);
    const calls: [string, () => Promise<unknown>][] = [
      ["calendar_sync_overview", () => calendarSync.overview()],
      ["calendar_sync_event_infos", () => calendarSync.eventInfos()],
      ["calendar_sync_now", () => calendarSync.now()],
      ["calendar_sync_confirm_deletions", () => calendarSync.confirmDeletions("c", "x", 1)],
      ["calendar_sync_remove_account", () => calendarSync.removeAccount("a", false)],
      ["calendar_sync_move_event", () => calendarSync.moveEvent("e", "c")],
      ["calendar_sync_adopt_vault", () => calendarSync.adoptVault()],
      ["calendar_sync_save_microsoft_client", () => calendarSync.saveMicrosoftClient({ clientId: "c", tenant: "t" })],
      ["calendar_sync_forget_microsoft_client", () => calendarSync.forgetMicrosoftClient()],
      ["calendar_sync_sign_in_microsoft", () => calendarSync.signInMicrosoft({ name: "", timezone: "UTC" })],
    ];
    for (const [command, call] of calls)
      await expect(call(), command).rejects.toEqual(denied(`${command} belongs to the main window`));
    // The planner's own reads stay open to it.
    await expect(api.plannerSummary()).resolves.toBeDefined();
  });

  test("reads the whole vault, and makes new notes", async () => {
    await expect(api.read("Other.md")).resolves.toMatchObject({ content: "text" });
    await expect(api.search("text")).resolves.toBeDefined();
    await expect(mockInvoke("create_file", { path: "New.md", content: "", root: null })).resolves.toBeDefined();
    await expect(mockInvoke("append_file", { path: "Other.md", content: "\nmore" })).resolves.toBeDefined();
  });

  test("writes, restores, moves and deletes only the note it shows", async () => {
    const own = await api.read("Notes/Plan.md");
    const other = await api.read("Other.md");
    await expect(api.write("Other.md", "theirs", other.hash)).rejects.toEqual(notItsNote("write_file"));
    await expect(api.remove("Other.md")).rejects.toEqual(notItsNote("delete_path"));
    await expect(api.rename("Other.md", "Mine.md")).rejects.toEqual(notItsNote("rename_path"));
    await expect(api.restoreVersion("Other.md", 1, null)).rejects.toEqual(notItsNote("restore_version"));
    // A request that names no file, or not as text, is refused, not guessed.
    await expect(mockInvoke("write_file", { content: "x" })).rejects.toEqual(notItsNote("write_file"));
    await expect(mockInvoke("delete_path", { path: ["Notes/Plan.md"] })).rejects.toEqual(notItsNote("delete_path"));
    expect((await api.read("Other.md")).content).toBe("text");

    const written = await api.write("Notes/Plan.md", "mine", own.hash);
    expect(written.path).toBe("Notes/Plan.md");
    // Moved by its own window: the note it shows is the moved one from then on.
    const moved = await api.rename("Notes/Plan.md", "Archive/Plan.md");
    expect(moved.path).toBe("Archive/Plan.md");
    await expect(api.write("Notes/Plan.md", "again", null)).rejects.toEqual(notItsNote("write_file"));
    await expect(api.write("Archive/Plan.md", "again", written.hash)).resolves.toMatchObject({
      path: "Archive/Plan.md",
    });
    await expect(api.remove("Archive/Plan.md")).resolves.toMatchObject({ deleted: ["Archive/Plan.md"] });
  });

  test("approves the workflow it saved, and no other", async () => {
    expect(OWN_NOTE_COMMANDS.tessera_approve).toBe("items[].path");
    const approve = (paths: string[]) => api.tesseraApprove(paths.map((path) => ({ path, hash: "h" })));
    await expect(approve(["Notes/Plan.md", "Other.md"])).rejects.toEqual(notItsNote("tessera_approve"));
    await expect(approve(["Other.md"])).rejects.toEqual(notItsNote("tessera_approve"));
    await expect(mockInvoke("tessera_approve", { items: "Notes/Plan.md" })).rejects.toEqual(
      notItsNote("tessera_approve"),
    );
    await expect(approve(["Notes/Plan.md"])).resolves.toBeNull();
  });

  test("hands the main window only the commands placed there", async () => {
    const toMain: unknown[] = [];
    const heard = (e: Event) => toMain.push((e as CustomEvent).detail);
    window.addEventListener("mock-to-main", heard);
    await expect(api.runInMainWindow("search")).resolves.toBeNull();
    await expect(api.runInMainWindow("open-board")).resolves.toBeNull();
    for (const id of ["delete", "open-in-new-window", "quit", "open-<b>", ""])
      await expect(api.runInMainWindow(id), id).rejects.toMatchObject({ code: "denied" });
    window.removeEventListener("mock-to-main", heard);
    expect(toMain).toEqual([
      { name: "menu-command", detail: "search" },
      { name: "menu-command", detail: "open-board" },
    ]);
  });

  test("keeps what it was refused, and which commands it asked for, for the tests of its features", async () => {
    forgetRequests();
    const announced: unknown[] = [];
    const heard = (e: Event) => announced.push((e as CustomEvent).detail);
    window.addEventListener("mock-refused", heard);
    await api.read("Other.md");
    const read = await api.read("Notes/Plan.md");
    await api.write("Notes/Plan.md", "mine", read.hash);
    expect(refusedRequests()).toEqual([]);
    expect([...requestedCommands()].sort()).toEqual(["read_file", "write_file"]);
    // Refused through the UI's wrappers and by name alike, each kept with what it asked.
    await expect(api.write("Other.md", "not mine", null)).rejects.toMatchObject({ code: "denied" });
    await expect(mockInvoke("undo_operation", { id: 7 })).rejects.toMatchObject({ code: "denied" });
    expect(refusedRequests()).toEqual([
      { command: "write_file", arguments: expect.objectContaining({ path: "Other.md" }) },
      { command: "undo_operation", arguments: { id: 7 } },
    ]);
    expect(requestedCommands().has("undo_operation")).toBe(true);
    forgetRequests();
    expect(refusedRequests()).toEqual([]);
    expect(requestedCommands().size).toBe(0);
    // Each refusal was also announced as it happened, for whoever must hear of it after
    // `forgetRequests` or after the page is gone (the note window's E2E tests).
    window.removeEventListener("mock-refused", heard);
    expect(announced).toEqual([
      { command: "write_file", arguments: expect.objectContaining({ path: "Other.md" }) },
      { command: "undo_operation", arguments: { id: 7 } },
    ]);
  });

  test("a note window that shows no note changes none", async () => {
    page("note", "/?window=note");
    await expect(api.write("Notes/Plan.md", "x", null)).rejects.toEqual(notItsNote("write_file"));
    await expect(api.remove("Notes/Plan.md")).rejects.toEqual(notItsNote("delete_path"));
  });
});

describe("quick capture", () => {
  beforeEach(() => page("capture", "/?window=capture"));

  test("adds to notes and to the Board, and changes no file by name", async () => {
    await expect(mockInvoke("append_file", { path: "Inbox.md", content: "- a thought\n" })).resolves.toBeDefined();
    await expect(api.currentVault()).resolves.not.toBeNull();
    await expect(api.write("Other.md", "x", null)).rejects.toEqual(notItsNote("write_file"));
    await expect(api.remove("Other.md")).rejects.toEqual(notItsNote("delete_path"));
    await expect(api.openVault("/elsewhere")).rejects.toMatchObject({ code: "denied" });
    await expect(api.runInMainWindow("search")).rejects.toMatchObject({ code: "denied" });
  });
});
