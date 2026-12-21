// Chats are stored per vault in app storage. Events target their originating chat even when tabs change.
import { vaultOperation } from "./vaultSession";
import { create } from "zustand";
import { prefs } from "./settings";
import { api, onChatEvent } from "../ipc/api";
import { appendTranscriptEvent } from "./transcript";
import { errorMessage, type ChatEvent } from "../ipc/types";
import { vaultScope } from "./vaultStorage";
import type { ChatItem } from "./chatTypes";
import { t } from "../i18n";

export interface Conversation {
  id: string;
  title: string;
  created: number;
  updated: number;
  items: ChatItem[];
  session: string | null;
  run: number | null;
  cost: number;
  noMosaic: boolean;
  draft: string;
  attached: string[];
  selection: { path: string; text: string } | null;
  agent: string | null;
  model: string;
}
interface ChatState {
  root: string | null;
  chats: Record<string, Conversation>;
  storageError: string | null;
  restore(root: string): void;
  create(context?: string[]): string;
  update(id: string, patch: Partial<Conversation>): void;
  remove(id: string): void;
  send(
    id: string,
    message: string,
    context: string[],
    active: string | null,
    agent: string | null,
    selection: Conversation["selection"],
    model: string | null,
  ): Promise<void>;
  stop(id: string): void;
  apply(run: number, e: ChatEvent): void;
}
export const chatTitle = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 72) || t("New chat");
/** The history list's groups, newest first: an id each, never the label shown. */
export const CHAT_GROUPS = ["today", "week", "older"] as const;
export type ChatGroup = (typeof CHAT_GROUPS)[number];
export function chatGroup(updated: number, now = new Date()): ChatGroup {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const week = new Date(start);
  week.setDate(week.getDate() - 7);
  return updated >= +start ? "today" : updated >= +week ? "week" : "older";
}
const early = new Map<number, ChatEvent[]>();
const pending = new Set<string>();
export const useChat = create<ChatState>((set, get) => ({
  root: null,
  chats: {},
  storageError: null,
  restore(root) {
    // What the vault being left still had to save is saved now, under its own keys.
    flushChats();
    for (const c of Object.values(get().chats)) if (c.run !== null && c.run > 0) void api.chatStop(c.run);
    early.clear();
    pending.clear();
    const chats: Record<string, Conversation> = {};
    let storageError: string | null = null;
    try {
      const saved = loadChats(root);
      for (const [id, value] of Object.entries(saved)) {
        const c = value as Conversation;
        if (!c || c.id !== id || !Array.isArray(c.items) || typeof c.title !== "string") continue;
        chats[id] = {
          ...c,
          run: null,
          draft: c.draft ?? "",
          attached: c.attached ?? [],
          selection: c.selection ?? null,
          agent: c.agent ?? null,
          model: c.model ?? "",
          items:
            c.run !== null
              ? [
                  ...c.items,
                  { kind: "error", text: t("The previous answer was interrupted. Send a message to continue.") },
                ]
              : c.items,
        };
      }
    } catch {
      storageError = t("Saved chats could not be loaded from app storage.");
      // Saving now would write an empty list over chats that are still stored.
      blocked = root;
    }
    if (!storageError) blocked = null;
    written.clear();
    writtenDrafts = "";
    // Only chats already in keys of their own count as saved; the others are written next time.
    let stored = false;
    try {
      stored = localStorage.getItem(indexKey(root)) !== null;
    } catch {
      // Unknown: everything is written again.
    }
    if (stored) {
      for (const c of Object.values(chats)) written.set(c.id, savedForm(c));
      writtenDrafts = draftsOf(chats);
    }
    set({ root, chats, storageError });
  },
  create(context = []) {
    const id = crypto.randomUUID();
    const now = Date.now();
    set((s) => ({
      chats: {
        ...s.chats,
        [id]: {
          id,
          title: t("New chat"),
          created: now,
          updated: now,
          items: [],
          session: null,
          run: null,
          cost: 0,
          noMosaic: false,
          draft: "",
          attached: context,
          selection: null,
          agent: null,
          model: prefs().chatModel,
        },
      },
    }));
    return id;
  },
  update(id, patch) {
    set((s) => (s.chats[id] ? { chats: { ...s.chats, [id]: { ...s.chats[id], ...patch } } } : s));
  },
  remove(id) {
    get().stop(id);
    set((s) => ({ chats: Object.fromEntries(Object.entries(s.chats).filter(([key]) => key !== id)) }));
  },
  async send(id, message, context, active, agent, selection, model) {
    const c = get().chats[id];
    if (!c || c.run !== null) return;
    const root = get().root;
    const current = vaultOperation();
    pending.add(id);
    get().update(id, {
      items: [...c.items, { kind: "user", text: message, context, agent, selection, model }],
      run: -1,
      updated: Date.now(),
      ...(c.items.length ? {} : { title: chatTitle(message) }),
    });
    try {
      const run = await api.chatSend(message, c.session, context, active, agent, selection, model);
      if (!current() || get().root !== root || !get().chats[id] || get().chats[id].run !== -1) {
        void api.chatStop(run);
        return;
      }
      get().update(id, { run });
      for (const e of early.get(run) ?? []) get().apply(run, e);
      early.delete(run);
    } catch (e) {
      if (current() && get().root === root && get().chats[id])
        get().update(id, { run: null, items: [...get().chats[id].items, { kind: "error", text: errorMessage(e) }] });
    } finally {
      if (current()) {
        pending.delete(id);
        if (!pending.size) early.clear();
      }
    }
  },
  stop(id) {
    const c = get().chats[id];
    if (c?.run && c.run > 0) void api.chatStop(c.run);
    if (c?.run === -1) get().update(id, { run: null });
  },
  apply(run, e) {
    const c = Object.values(get().chats).find((c) => c.run === run);
    if (!c) {
      if (pending.size) early.set(run, [...(early.get(run) ?? []), e]);
      return;
    }
    const items = [...c.items];
    switch (e.kind) {
      case "started":
        get().update(c.id, { session: e.session_id || c.session, noMosaic: !e.mosaic });
        break;
      case "text":
      case "tool":
      case "tool_done":
        get().update(c.id, { items: appendTranscriptEvent(items, e) });
        break;
      case "done":
        if (e.error) items.push({ kind: "error", text: e.error });
        get().update(c.id, {
          items,
          run: null,
          session: e.session_id ?? c.session,
          cost: c.cost + (e.cost_usd ?? 0),
          updated: Date.now(),
        });
        break;
    }
  },
}));
// Chats are saved one key per chat (`mosaic:chat:<vault>:<id>`) with a list of ids
// (`mosaic:chats:<vault>:index`), and drafts apart (`mosaic:chat-drafts:<vault>`), a moment after the
// last change: typing or a streaming answer rewrites only the chat that changed, and not on every
// keystroke or event. Mosaic 1.0 and earlier kept every chat of a vault in `mosaic:chats:<root>`.
// `<vault>` is the vault's id scope from `vaultScope` (`vault:<id>`), else its folder, so chats
// follow a vault that moves. The old single key may sit under the id or the folder: it is split
// from the id's if there is one, else the folder's, and then both go.
const SAVE_DELAY_MS = 500;
const vaultOf = vaultScope;
const indexKey = (root: string) => `mosaic:chats:${vaultOf(root)}:index`;
const chatKey = (root: string, id: string) => `mosaic:chat:${vaultOf(root)}:${id}`;
const draftsKey = (root: string) => `mosaic:chat-drafts:${vaultOf(root)}`;
const legacyKeys = (root: string) => [...new Set([`mosaic:chats:${vaultOf(root)}`, `mosaic:chats:${root}`])];
const removeLegacy = (root: string) => {
  for (const key of legacyKeys(root)) if (localStorage.getItem(key) !== null) localStorage.removeItem(key);
};
/** What is in storage now, per chat id (without its draft), and the drafts. */
const written = new Map<string, string>();
let writtenDrafts = "{}";
let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** A vault whose saved chats couldn't be read: nothing is saved for it until they can be. */
let blocked: string | null = null;

/**
 * Puts this module's state back for the next test. Tests only.
 * By kind of value: a counter that guards against stale work (an epoch or generation) is bumped,
 * never rewound, so work still in flight from an earlier test finds itself stale; a held promise goes
 * back to its initial value; a timer is cleared; a subscription is unlistened through its stored
 * function, then its flag or handle is reset; anything else goes back to its declared initial value.
 * The chat event listener has no stored unlisten function, so it stays, and `listening` with it:
 * clearing the flag alone would add a second listener the next time chats are listened to.
 */
export function resetChatForTests() {
  // Timer: cleared.
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  // The rest: their initial values.
  written.clear();
  writtenDrafts = "{}";
  blocked = null;
}

const savedForm = ({ draft: _draft, ...chat }: Conversation) => JSON.stringify(chat);
const draftsOf = (chats: Record<string, Conversation>) =>
  JSON.stringify(Object.fromEntries(Object.values(chats).flatMap((c) => (c.draft ? [[c.id, c.draft]] : []))));

/** The vault's saved chats, by id, with their drafts. Moves chats saved the old way to their own keys. */
function loadChats(root: string): Record<string, unknown> {
  let index = localStorage.getItem(indexKey(root));
  if (index === null && vaultOf(root) !== root) {
    const unmoved = moveFolderChats(root);
    if (unmoved) return unmoved;
    index = localStorage.getItem(indexKey(root));
  }
  if (index === null) {
    const legacy = legacyKeys(root)
      .map((key) => localStorage.getItem(key))
      .find((value) => value !== null);
    if (legacy === undefined) return {};
    const saved = JSON.parse(legacy) as Record<string, Conversation>;
    // Written in full, the index last, before the old key goes. If storage fills up on the way, what
    // was written goes again and the old key stays, to be read (and moved) next time.
    const drafts: Record<string, string> = {};
    const moved: string[] = [];
    try {
      for (const [id, chat] of Object.entries(saved)) {
        if (!chat || typeof chat !== "object") continue;
        moved.push(id);
        localStorage.setItem(chatKey(root, id), savedForm(chat));
        if (chat.draft) drafts[id] = chat.draft;
      }
      localStorage.setItem(draftsKey(root), JSON.stringify(drafts));
      localStorage.setItem(indexKey(root), JSON.stringify(Object.keys(saved)));
    } catch {
      for (const id of moved) localStorage.removeItem(chatKey(root, id));
      localStorage.removeItem(draftsKey(root));
      return saved;
    }
    removeLegacy(root);
    return saved;
  }
  return readChats(index, (id) => chatKey(root, id), draftsKey(root));
}

/**
 * Chats saved under the vault's folder before its id was known move to the id's keys: each chat
 * and the drafts first, the index last, then the folder's keys go. If storage fills up on the way,
 * what was written goes again and the folder's keys stay; their chats are returned, read from there.
 * Returns null when there was nothing to move or the move succeeded.
 */
function moveFolderChats(root: string): Record<string, unknown> | null {
  const oldIndexKey = `mosaic:chats:${root}:index`,
    oldChatKey = (id: string) => `mosaic:chat:${root}:${id}`,
    oldDraftsKey = `mosaic:chat-drafts:${root}`;
  const index = localStorage.getItem(oldIndexKey);
  if (index === null) return null;
  const parsed: unknown = JSON.parse(index);
  const ids = Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  const copied: string[] = [];
  try {
    for (const id of ids) {
      const raw = localStorage.getItem(oldChatKey(id));
      if (raw === null) continue;
      copied.push(id);
      localStorage.setItem(chatKey(root, id), raw);
    }
    const drafts = localStorage.getItem(oldDraftsKey);
    if (drafts !== null) localStorage.setItem(draftsKey(root), drafts);
    localStorage.setItem(indexKey(root), index);
  } catch {
    for (const id of copied) localStorage.removeItem(chatKey(root, id));
    localStorage.removeItem(draftsKey(root));
    return readChats(index, oldChatKey, oldDraftsKey);
  }
  for (const id of ids) localStorage.removeItem(oldChatKey(id));
  localStorage.removeItem(oldDraftsKey);
  localStorage.removeItem(oldIndexKey);
  return null;
}

/** The chats an index lists, read from their keys, with their drafts. */
function readChats(index: string, keyOf: (id: string) => string, draftsAt: string): Record<string, unknown> {
  const ids: unknown = JSON.parse(index);
  let drafts: Record<string, string> = {};
  try {
    drafts = JSON.parse(localStorage.getItem(draftsAt) ?? "{}");
  } catch {
    // Drafts are lost, never the chats.
  }
  const chats: Record<string, unknown> = {};
  for (const id of Array.isArray(ids) ? ids : []) {
    if (typeof id !== "string") continue;
    const raw = localStorage.getItem(keyOf(id));
    if (raw === null) continue;
    try {
      const chat = JSON.parse(raw) as Conversation;
      chats[id] = { ...chat, draft: typeof drafts[id] === "string" ? drafts[id] : "" };
    } catch {
      // One chat that can't be read hides only itself.
    }
  }
  return chats;
}

/** Saves now what changed since the last save. */
export function flushChats() {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  const { root, chats, storageError } = useChat.getState();
  if (!root || root === blocked) return;
  try {
    const gone = [...written.keys()].filter((id) => !chats[id]);
    for (const id of gone) {
      localStorage.removeItem(chatKey(root, id));
      written.delete(id);
    }
    let added = gone.length > 0;
    for (const chat of Object.values(chats)) {
      const form = savedForm(chat);
      if (written.get(chat.id) === form) continue;
      added ||= !written.has(chat.id);
      localStorage.setItem(chatKey(root, chat.id), form);
      written.set(chat.id, form);
    }
    if (added || localStorage.getItem(indexKey(root)) === null) {
      localStorage.setItem(indexKey(root), JSON.stringify(Object.keys(chats)));
      // Every chat has its own key now: chats saved the old way, whose move didn't fit, can go.
      removeLegacy(root);
    }
    const drafts = draftsOf(chats);
    if (drafts !== writtenDrafts) {
      localStorage.setItem(draftsKey(root), drafts);
      writtenDrafts = drafts;
    }
    if (storageError) useChat.setState({ storageError: null });
  } catch {
    // What failed is written again with the next change.
    written.clear();
    writtenDrafts = "";
    if (!storageError) useChat.setState({ storageError: t("Chats could not be saved. App storage may be full.") });
  }
}

useChat.subscribe((s, prev) => {
  if (!s.root || s.chats === prev.chats || s.root !== prev.root) return;
  if (saveTimer === null) saveTimer = setTimeout(flushChats, SAVE_DELAY_MS);
});
if (typeof window !== "undefined") window.addEventListener("pagehide", flushChats);
let listening = false;
export function listenToChat() {
  if (listening) return;
  listening = true;
  void onChatEvent((run, e) => useChat.getState().apply(run, e)).catch(() => {
    listening = false;
  });
}

/** The conversation as Markdown, for "Save as note". */
export function chatAsMarkdown(items: ChatItem[]): string {
  return items
    .map((it) => {
      switch (it.kind) {
        case "user":
          return `**You${it.agent ? ` (agent ${it.agent})` : ""}${it.model ? ` · ${it.model}` : ""}:** ${it.text}${it.selection ? `\n\n> Selected from [[${it.selection.path.replace(/\.md$/i, "")}]]: ${it.selection.text.replace(/\n/g, "\n> ")}` : ""}`;
        case "text":
          return it.text;
        case "tool":
          return `- _${it.summary}${it.review ? " (proposed for review)" : ""}${it.error ? ` — failed: ${it.error}` : ""}_`;
        case "error":
          return `> ${it.text}`;
      }
    })
    .join("\n\n");
}
