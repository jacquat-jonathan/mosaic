// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { flushChats, useChat } from "./chat";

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
