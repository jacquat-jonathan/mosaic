// @vitest-environment jsdom
// Which window hears what the host sends. Tauri delivers an event sent to one window
// (`emit_to(label, …)`) to that window's own listeners and to every global `listen()` in every
// window (a JS listener's default target is "Any", which matches any addressed event). So what the
// host addresses to one window (a chosen menu item, a request to save and close, a note window's
// move) must be subscribed with the current window's own `listen`: this test plays two windows
// under that delivery rule and sends each addressed event to one of them.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

type Target = { kind: "Any" } | { kind: "WebviewWindow"; label: string };
interface Listener {
  event: string;
  target: Target;
  handler: (e: { payload: unknown }) => void;
}

const host = vi.hoisted(() => ({ listeners: [] as Listener[], current: "main" }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: Listener["handler"], options?: { target?: Target }) => {
    const listener = { event, handler, target: options?.target ?? { kind: "Any" as const } };
    host.listeners.push(listener);
    return () => void host.listeners.splice(host.listeners.indexOf(listener), 1);
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => {
    const label = host.current;
    return {
      label,
      listen: async (event: string, handler: Listener["handler"]) => {
        const listener = { event, handler, target: { kind: "WebviewWindow" as const, label } };
        host.listeners.push(listener);
        return () => void host.listeners.splice(host.listeners.indexOf(listener), 1);
      },
    };
  },
}));

/** `AppHandle::emit_to(label, …)`: the window's own listeners, and every global one. */
function emitTo(label: string, event: string, payload: unknown) {
  for (const l of [...host.listeners])
    if (l.event === event && (l.target.kind === "Any" || l.target.label === label)) l.handler({ payload });
}
/** `AppHandle::emit(…)`: every listener, whatever its target. */
function emit(event: string, payload: unknown) {
  for (const l of [...host.listeners]) if (l.event === event) l.handler({ payload });
}

let api: typeof import("./api");

beforeAll(async () => {
  // The app, not the mock: `api.ts` subscribes through Tauri when it sees this.
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  api = await import("./api");
});
beforeEach(() => {
  host.listeners.length = 0;
});

/** Subscribes as the window `label`, as that window's page would. */
async function inWindow<T>(label: string, subscribe: () => Promise<T>): Promise<T> {
  host.current = label;
  return subscribe();
}

/** Every event the host addresses to one window (`emit_to` in src-tauri/src), with a payload. */
const ADDRESSED: [name: string, subscribe: (heard: () => void) => Promise<() => void>, payload: unknown][] = [
  ["menu-command", (heard) => api.onMenuCommand(heard), "save"],
  ["quit-requested", (heard) => api.onQuitRequested(heard), "window"],
  ["note-windows-changed", (heard) => api.onNoteWindowsChanged(heard), { paths: ["A.md"] }],
  ["open-in-main", (heard) => api.onOpenInMain(heard), { path: "A.md" }],
  ["note-window-closed", (heard) => api.onNoteWindowClosed(heard), { path: "A.md" }],
  ["note-window-moved", (heard) => api.onNoteWindowMoved(heard), ["A.md", "B.md"]],
  ["vault-reactivated", (heard) => api.onVaultReactivated(heard), null],
];

describe("an event the host sends to one window", () => {
  test.each(ADDRESSED)("%s is heard by that window only", async (name, subscribe, payload) => {
    const heard: string[] = [];
    for (const label of ["main", "note-1", "note-2"]) await inWindow(label, () => subscribe(() => heard.push(label)));
    emitTo("note-1", name, payload);
    expect(heard).toEqual(["note-1"]);
    emitTo("main", name, payload);
    expect(heard).toEqual(["note-1", "main"]);
  });

  test("the list above is every event the host addresses", async () => {
    // Each subscription above registered under its own window, none globally.
    for (const [, subscribe] of ADDRESSED) await inWindow("note-1", () => subscribe(() => {}));
    expect(host.listeners.map((l) => l.target)).toEqual(
      ADDRESSED.map(() => ({ kind: "WebviewWindow", label: "note-1" })),
    );
    const dir = resolve(import.meta.dirname, "../../../src-tauri/src");
    const source = readdirSync(dir)
      .filter((file) => file.endsWith(".rs"))
      .map((file) => readFileSync(resolve(dir, file), "utf8"))
      .join("\n");
    // The event constants the host passes to `emit_to`, resolved to their names.
    const constants = [...source.matchAll(/emit_to\(\s*[^,]+,\s*(?:[a-z_]+::)*([A-Z_]+_EVENT)\b/g)].map((m) => m[1]);
    expect(constants.length).toBeGreaterThan(0);
    const names = new Set(
      constants.map((constant) => {
        const named = source.match(new RegExp(`const ${constant}: &str = "([^"]+)"`));
        if (!named) throw new Error(`no name for ${constant}`);
        return named[1];
      }),
    );
    expect([...names].sort()).toEqual(ADDRESSED.map(([name]) => name).sort());
    // And nothing is addressed with a name written in place.
    expect(source).not.toMatch(/emit_to\(\s*[^,]+,\s*"/);
  });
});

describe("an event the host sends to every window", () => {
  test("is heard in each of them", async () => {
    const heard: string[] = [];
    for (const label of ["main", "note-1"]) await inWindow(label, () => api.onVaultChanged(() => heard.push(label)));
    emit("vault-changed", { paths: ["A.md"], root_missing: false });
    expect(heard).toEqual(["main", "note-1"]);
  });
});
