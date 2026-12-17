// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { flushChats, useChat, resetChatForTests } from "./chat";
import { useVault } from "./vault";

const root = "/vault";
const chat = (id: string, text: string) => ({
  id,
  title: text,
  created: 1,
  updated: 1,
  items: [{ kind: "text", text }],
  session: null,
  run: null,
  cost: 0,
  noMosaic: false,
  draft: "",
  attached: [],
  selection: null,
  agent: null,
  model: "",
});

beforeEach(() => {
  resetChatForTests();
  localStorage.clear();
  useChat.setState({ root: null, chats: {}, storageError: null });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("chats saved the old way move to a key each, and the old key goes only after", () => {
  localStorage.setItem(
    `mosaic:chats:${root}`,
    JSON.stringify({ a: { ...chat("a", "First"), draft: "half a thought" }, b: chat("b", "Second") }),
  );
  useChat.getState().restore(root);
  expect(Object.keys(useChat.getState().chats)).toEqual(["a", "b"]);
  expect(useChat.getState().chats.a.draft).toBe("half a thought");
  expect(localStorage.getItem(`mosaic:chats:${root}`)).toBeNull();
  expect(JSON.parse(localStorage.getItem(`mosaic:chats:${root}:index`)!)).toEqual(["a", "b"]);
  expect(JSON.parse(localStorage.getItem(`mosaic:chat:${root}:b`)!).title).toBe("Second");
  // Read back from the new keys.
  useChat.setState({ root: null, chats: {} });
  useChat.getState().restore(root);
  expect(useChat.getState().chats.a.draft).toBe("half a thought");
  expect(useChat.getState().chats.b.items).toEqual([{ kind: "text", text: "Second" }]);
});

test("typing and streaming save a moment later, and only what changed", () => {
  localStorage.setItem(`mosaic:chats:${root}`, JSON.stringify({ a: chat("a", "First"), b: chat("b", "Second") }));
  useChat.getState().restore(root);
  const writes = vi.spyOn(Storage.prototype, "setItem");
  for (const draft of ["H", "He", "Hel", "Hell", "Hello"]) useChat.getState().update("a", { draft });
  expect(writes).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  // A draft is saved with the other drafts, without rewriting its chat.
  expect(writes.mock.calls.map(([key]) => key)).toEqual([`mosaic:chat-drafts:${root}`]);
  writes.mockClear();
  for (let i = 0; i < 50; i++)
    useChat.getState().update("b", { items: [...useChat.getState().chats.b.items, { kind: "text", text: `${i}` }] });
  vi.advanceTimersByTime(500);
  expect(writes.mock.calls.map(([key]) => key)).toEqual([`mosaic:chat:${root}:b`]);
  expect(JSON.parse(localStorage.getItem(`mosaic:chat:${root}:b`)!).items).toHaveLength(51);
});

test("a removed chat's key goes, and leaving the vault saves what was still waiting", () => {
  localStorage.setItem(`mosaic:chats:${root}`, JSON.stringify({ a: chat("a", "First"), b: chat("b", "Second") }));
  useChat.getState().restore(root);
  useChat.getState().remove("a");
  useChat.getState().update("b", { title: "Renamed" });
  // Switched vault before the save was due.
  useChat.getState().restore("/other");
  expect(localStorage.getItem(`mosaic:chat:${root}:a`)).toBeNull();
  expect(JSON.parse(localStorage.getItem(`mosaic:chats:${root}:index`)!)).toEqual(["b"]);
  expect(JSON.parse(localStorage.getItem(`mosaic:chat:${root}:b`)!).title).toBe("Renamed");
  expect(useChat.getState().chats).toEqual({});
});

test("a full storage says so, and the next change tries again", () => {
  useChat.getState().restore(root);
  const id = useChat.getState().create();
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  flushChats();
  expect(useChat.getState().storageError).toBe("Chats could not be saved. App storage may be full.");
  full.mockRestore();
  useChat.getState().update(id, { title: "Saved" });
  vi.advanceTimersByTime(500);
  expect(useChat.getState().storageError).toBeNull();
  expect(JSON.parse(localStorage.getItem(`mosaic:chat:${root}:${id}`)!).title).toBe("Saved");
});

test("a move that doesn't fit keeps the old chats, and saving later moves them", () => {
  localStorage.setItem(`mosaic:chats:${root}`, JSON.stringify({ a: chat("a", "First"), b: chat("b", "Second") }));
  const real = Storage.prototype.setItem;
  let left = 1;
  const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (left-- <= 0) throw new DOMException("full", "QuotaExceededError");
    real.call(this, key, value);
  });
  useChat.getState().restore(root);
  // Still shown, and still stored the old way: nothing half-written is left.
  expect(Object.keys(useChat.getState().chats)).toEqual(["a", "b"]);
  expect(localStorage.getItem(`mosaic:chats:${root}`)).not.toBeNull();
  expect(localStorage.getItem(`mosaic:chat:${root}:a`)).toBeNull();
  expect(localStorage.getItem(`mosaic:chats:${root}:index`)).toBeNull();
  full.mockRestore();
  useChat.getState().update("a", { title: "Later" });
  vi.advanceTimersByTime(500);
  expect(JSON.parse(localStorage.getItem(`mosaic:chats:${root}:index`)!)).toEqual(["a", "b"]);
  expect(JSON.parse(localStorage.getItem(`mosaic:chat:${root}:b`)!).title).toBe("Second");
  expect(localStorage.getItem(`mosaic:chats:${root}`)).toBeNull();
});

test("one chat that can't be read hides only itself, and unreadable chats are never saved over", () => {
  localStorage.setItem(`mosaic:chats:${root}:index`, JSON.stringify(["a", "b"]));
  localStorage.setItem(`mosaic:chat:${root}:a`, "{broken");
  localStorage.setItem(`mosaic:chat:${root}:b`, JSON.stringify(chat("b", "Second")));
  useChat.getState().restore(root);
  expect(Object.keys(useChat.getState().chats)).toEqual(["b"]);

  // The list itself can't be read: nothing is written for this vault.
  localStorage.setItem(`mosaic:chats:${root}:index`, "{broken");
  useChat.getState().restore(root);
  expect(useChat.getState().storageError).toBe("Saved chats could not be loaded from app storage.");
  useChat.getState().create();
  flushChats();
  expect(localStorage.getItem(`mosaic:chats:${root}:index`)).toBe("{broken");
});

test("chats saved before the vault's id was known move to the id's keys; a move that doesn't fit keeps them", () => {
  const folder = "/Moved";
  localStorage.setItem(`mosaic:chats:${folder}:index`, JSON.stringify(["a", "b"]));
  localStorage.setItem(`mosaic:chat:${folder}:a`, JSON.stringify(chat("a", "First")));
  localStorage.setItem(`mosaic:chat:${folder}:b`, JSON.stringify(chat("b", "Second")));
  localStorage.setItem(`mosaic:chat-drafts:${folder}`, JSON.stringify({ a: "half a thought" }));
  useVault.setState({
    vault: { root: folder, name: "v", session: { root: folder, generation: "1", vault_id: "id-m" } } as never,
  });
  // Storage is full: nothing half-written stays, the folder's keys stay, and the chats still show.
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  useChat.getState().restore(folder);
  expect(Object.keys(useChat.getState().chats)).toEqual(["a", "b"]);
  expect(useChat.getState().chats.a.draft).toBe("half a thought");
  expect(localStorage.getItem("mosaic:chat:vault:id-m:a")).toBeNull();
  expect(localStorage.getItem("mosaic:chats:vault:id-m:index")).toBeNull();
  expect(localStorage.getItem(`mosaic:chats:${folder}:index`)).not.toBeNull();
  set.mockRestore();
  // With room, they move: the id's keys hold them and the folder's keys go.
  useChat.setState({ root: null, chats: {} });
  useChat.getState().restore(folder);
  expect(Object.keys(useChat.getState().chats)).toEqual(["a", "b"]);
  expect(useChat.getState().chats.a.draft).toBe("half a thought");
  expect(JSON.parse(localStorage.getItem("mosaic:chats:vault:id-m:index")!)).toEqual(["a", "b"]);
  expect(JSON.parse(localStorage.getItem("mosaic:chat:vault:id-m:b")!).title).toBe("Second");
  expect(localStorage.getItem(`mosaic:chats:${folder}:index`)).toBeNull();
  expect(localStorage.getItem(`mosaic:chat:${folder}:a`)).toBeNull();
  expect(localStorage.getItem(`mosaic:chat-drafts:${folder}`)).toBeNull();
  useVault.setState({ vault: null });
});

test("a 1.0 chat list of a vault with an id is split once, and no copy of it stays", () => {
  const folder = "/Upgraded";
  localStorage.setItem(`mosaic:chats:${folder}`, JSON.stringify({ a: chat("a", "First"), b: chat("b", "Second") }));
  useVault.setState({
    vault: { root: folder, name: "v", session: { root: folder, generation: "1", vault_id: "id-u" } } as never,
  });
  useChat.getState().restore(folder);
  expect(Object.keys(useChat.getState().chats)).toEqual(["a", "b"]);
  useChat.getState().update("a", { title: "Renamed" });
  flushChats();
  expect(JSON.parse(localStorage.getItem("mosaic:chats:vault:id-u:index")!)).toEqual(["a", "b"]);
  expect(JSON.parse(localStorage.getItem("mosaic:chat:vault:id-u:a")!).title).toBe("Renamed");
  expect(localStorage.getItem(`mosaic:chats:${folder}`)).toBeNull();
  expect(localStorage.getItem("mosaic:chats:vault:id-u")).toBeNull();
  useVault.setState({ vault: null });
});
