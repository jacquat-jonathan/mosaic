// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "./ipc/api";
import { useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";
import { announceTrash, resetTrashUndo, tabsUnder, undoLastTrash } from "./trashUndo";

const undone = (restored: string[], operation: number | null = 9) => ({
  summary: "Moved “Plan” to the Trash",
  restored,
  skipped: [],
  proposed: [],
  bookmarks: 0,
  operation,
});

let open: ReturnType<typeof vi.fn>;
let deleted: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetTrashUndo();
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  vi.spyOn(useVault.getState(), "refresh").mockResolvedValue();
  open = vi.fn().mockResolvedValue(undefined);
  deleted = vi.fn();
  useWorkspace.setState({
    panes: [{ id: "p", tabs: ["Notes/Plan.md", "Other.md"], active: "Other.md" }],
    buffers: {},
    open,
    deleted,
  } as never);
  useUi.setState({ message: null });
});
afterEach(() => vi.restoreAllMocks());

const message = () => useUi.getState().message;
/** Presses the message's button and waits for the next message. */
const press = async () => {
  const before = message();
  before!.action!.run();
  await vi.waitFor(() => expect(message()).not.toBe(before));
};

test("says what moved to the Trash, and Undo brings it back and reopens its tab", async () => {
  expect(tabsUnder(["Notes"])).toEqual(["Notes/Plan.md"]);
  const undo = vi.spyOn(api, "undoOperation").mockResolvedValue(undone(["Notes/Plan.md"]));
  announceTrash({ deleted: ["Notes/Plan.md"], proposed: [], operation: 4, failed: null }, ["Notes/Plan.md"]);
  expect(message()).toMatchObject({ text: "Moved “Plan” to the Trash.", tone: "info", action: { label: "Undo" } });
  await press();
  expect(undo).toHaveBeenCalledWith(4);
  expect(open).toHaveBeenCalledWith("Notes/Plan.md", { newTab: true });
  expect(message()).toMatchObject({ text: "Brought back “Plan”. The Trash keeps a copy.", action: { label: "Redo" } });
  // Redo moves it to the Trash again, closes its tab, and can be undone again.
  undo.mockResolvedValueOnce(undone(["Notes/Plan.md"], 11));
  message()!.action!.run();
  await vi.waitFor(() => expect(message()?.text).toBe("Moved “Plan” to the Trash again."));
  expect(undo).toHaveBeenLastCalledWith(9);
  expect(deleted).toHaveBeenCalledWith("Notes/Plan.md");
  // The copy in the Trash is mentioned once.
  undo.mockResolvedValueOnce(undone(["Notes/Plan.md"]));
  expect(undoLastTrash()).toBe(true);
  await vi.waitFor(() => expect(message()?.text).toBe("Brought back “Plan”."));
  expect(undo).toHaveBeenLastCalledWith(11);
  expect(undoLastTrash()).toBe(false);
});

test("several items are one Undo", async () => {
  announceTrash({ deleted: ["A.md", "B", "C.png"], proposed: [], operation: 5, failed: null }, []);
  expect(message()?.text).toBe("Moved 3 items to the Trash.");
  vi.spyOn(api, "undoOperation").mockResolvedValue(undone(["A.md", "B/x.md", "C.png"]));
  await press();
  expect(message()?.text).toBe("Brought back 3 items. The Trash keeps a copy.");
});

test("a move that stopped partway says what stayed and why, and Undo is for what went", async () => {
  announceTrash(
    {
      deleted: ["A.md", "B"],
      proposed: [],
      operation: 5,
      failed: { path: "Notes/C.md", error: "the Trash refused it" },
    },
    ["A.md"],
  );
  expect(message()).toMatchObject({
    text: "Moved 2 items to the Trash. “C” stayed: the Trash refused it.",
    tone: "error",
    action: { label: "Undo" },
  });
  const undo = vi.spyOn(api, "undoOperation").mockResolvedValue(undone(["A.md", "B/x.md"]));
  await press();
  expect(undo).toHaveBeenCalledWith(5);
  expect(open).toHaveBeenCalledWith("A.md", { newTab: true });
  // Too large to undo and stopped partway: both are said.
  announceTrash(
    { deleted: ["Videos"], proposed: [], operation: null, failed: { path: "C.md", error: "the Trash refused it" } },
    [],
  );
  expect(message()).toMatchObject({ text: expect.stringMatching(/it is in the Trash.*“C” stayed/), tone: "error" });
  expect(message()?.action).toBeUndefined();
});

test("Redo leaves what changed since it was brought back, and says so", async () => {
  const changed = { path: "Notes/Plan.md", error: "it changed since it was brought back" };
  const undo = vi.spyOn(api, "undoOperation").mockResolvedValue(undone(["Notes/Plan.md", "Other.md"]));
  announceTrash({ deleted: ["Notes/Plan.md", "Other.md"], proposed: [], operation: 4, failed: null }, []);
  await press();
  undo.mockResolvedValueOnce({ ...undone(["Other.md"], 11), skipped: [changed] });
  await press();
  expect(message()).toMatchObject({
    text: "Moved “Other” to the Trash again. “Plan” stayed: it changed since it was brought back.",
    tone: "error",
    action: { label: "Undo" },
  });
  expect(deleted).toHaveBeenCalledExactlyOnceWith("Other.md");
  // Nothing went: no "Moved", no Undo, and the tabs stay.
  deleted.mockClear();
  undo.mockResolvedValueOnce(undone(["Other.md"]));
  await press();
  undo.mockResolvedValueOnce({
    ...undone([], null),
    skipped: [{ path: "Other.md", error: changed.error }, changed],
  });
  await press();
  expect(message()).toMatchObject({
    text: "Nothing was moved to the Trash. 2 items stayed (the first, “Other”: it changed since it was brought back).",
    tone: "error",
  });
  expect(message()?.action).toBeUndefined();
  expect(deleted).not.toHaveBeenCalled();
});

test("a deletion too large to keep offers no Undo and says it is in the Trash", () => {
  announceTrash({ deleted: ["Videos"], proposed: [], operation: null, failed: null }, []);
  expect(message()).toMatchObject({ text: expect.stringContaining("it is in the Trash"), tone: "info" });
  expect(message()?.action).toBeUndefined();
  expect(undoLastTrash()).toBe(false);
});

test("Undo is refused, clearly, when something has the name again", async () => {
  vi.spyOn(api, "undoOperation").mockRejectedValue({
    code: "already_exists",
    message: "already exists: Notes/Plan.md",
  });
  announceTrash({ deleted: ["Notes/Plan.md"], proposed: [], operation: 4, failed: null }, ["Notes/Plan.md"]);
  await press();
  expect(message()).toMatchObject({
    text: "Couldn't undo: “Plan.md” exists again. Rename or move it, then try again.",
    tone: "error",
  });
  expect(open).not.toHaveBeenCalled();
});

test("another failure is shown as it is", async () => {
  vi.spyOn(api, "undoOperation").mockRejectedValue({ code: "invalid", message: "the history can't be opened" });
  announceTrash({ deleted: ["A.md"], proposed: [], operation: 4, failed: null }, []);
  await press();
  expect(message()).toMatchObject({ text: "Couldn't undo: the history can't be opened", tone: "error" });
});

test("⌘Z belongs to the vault activation the deletion was made in", () => {
  announceTrash({ deleted: ["A.md"], proposed: [], operation: 4, failed: null }, []);
  useVault.setState({
    vault: { root: "/vault", name: "Vault", session: { root: "/vault", vault_id: "v", generation: "2" } },
  });
  expect(undoLastTrash()).toBe(false);
});
