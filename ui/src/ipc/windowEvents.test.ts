// @vitest-environment jsdom
// Which window hears what the host sends. Tauri delivers an event sent to one window
// (`emit_to(label, …)`) to that window's own listeners and to every global `listen()` in every
// window (a JS listener's default target is "Any", which matches any addressed event). So what the
// host addresses to one window (a chosen menu item, a request to save and close, a note window's
// move) must be subscribed with the current window's own `listen`: this test plays two windows
// under that delivery rule and sends each addressed event to one of them.
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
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

/** Every event the host addresses to one window (`emit_to` anywhere under src-tauri/src), with a payload. */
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
    const sources = hostSources();
    // The whole host: its folders too (an event addressed from one of them is no less addressed).
    expect([...sources.keys()]).toEqual(expect.arrayContaining(["note_windows.rs", "tessera/commands.rs"]));
    expect([...addressedEvents(sources)].sort()).toEqual(ADDRESSED.map(([name]) => name).sort());
  });
});

/** Every Rust source of the host, in every folder under src-tauri/src, by its path from there. */
function hostSources(): Map<string, string> {
  const root = resolve(import.meta.dirname, "../../../src-tauri/src");
  const files = new Map<string, string>();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true }))
    if (entry.isFile() && entry.name.endsWith(".rs")) {
      const file = resolve(entry.parentPath, entry.name);
      files.set(relative(root, file).split(sep).join("/"), readFileSync(file, "utf8"));
    }
  return files;
}

/** The arguments of the call whose opening parenthesis is at `open`, split at its own commas. */
function callArguments(source: string, open: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let start = open + 1;
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) {
      if (--depth === 0) {
        parts.push(source.slice(start, i).trim());
        return parts;
      }
    } else if (c === "," && depth === 1) {
      parts.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  throw new Error("a call that never closes");
}

/**
 * The names of the events the host sends to chosen windows: every `emit_to`, `emit_str_to`,
 * `emit_filter` and `emit_str_filter` in `files`, with its event resolved to the text of the string
 * constant it names. Throws on a call whose event is anything else (a name written in place, a
 * variable, an expression, a constant that isn't found): it could not be checked, so it may not exist.
 */
function addressedEvents(files: Map<string, string>): Set<string> {
  // Comments describe calls without making them.
  const code = new Map([...files].map(([file, text]) => [file, text.replace(/^\s*\/\/.*$/gm, "")]));
  const constants: { file: string; name: string; value: string }[] = [];
  for (const [file, text] of code)
    for (const m of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*): &(?:'static )?str = "([^"]*)";/g))
      constants.push({ file, name: m[1], value: m[2] });
  const resolveConstant = (file: string, path: string): string | null => {
    const segments = path.split("::");
    const name = segments.pop() as string;
    const module = segments.filter((s) => !["crate", "self", "super"].includes(s)).pop();
    const named = constants.filter((c) => c.name === name);
    // The module the call names, else the call's own file, else wherever the one constant of that name is.
    const from = module
      ? named.filter((c) => c.file.endsWith(`${module}.rs`) || c.file.endsWith(`${module}/mod.rs`))
      : named.filter((c) => c.file === file);
    const values = new Set((from.length ? from : named).map((c) => c.value));
    return values.size === 1 ? [...values][0] : null;
  };
  const names = new Set<string>();
  for (const [file, text] of code)
    for (const call of text.matchAll(/\bemit(?:_str)?_(to|filter)\s*\(/g)) {
      const args = callArguments(text, call.index + call[0].length - 1);
      // `emit_to(target, event, payload)`, `emit_filter(event, payload, filter)`.
      const event = args[call[1] === "to" ? 1 : 0] ?? "";
      const name = /^(?:[a-z_][a-z0-9_]*::)*[A-Z][A-Z0-9_]*$/.test(event) ? resolveConstant(file, event) : null;
      if (name === null)
        throw new Error(`${file}: the event of ${call[0]}${args.join(", ")}) is not a string constant of the host`);
      names.add(name);
    }
  return names;
}

describe("the scan for the events the host addresses", () => {
  const scan = (files: Record<string, string>) => [...addressedEvents(new Map(Object.entries(files)))].sort();

  test("finds them in every folder, through a module path, over several lines and under any name", () => {
    expect(
      scan({
        "quit.rs": 'pub(crate) const QUIT_REQUESTED_EVENT: &str = "quit-requested";',
        "windows/mod.rs":
          'const MOVED: &str = "moved";\nfn f() { let _ = app.emit_to(label.as_str(), MOVED, (a, b)); }',
        "windows/deep/close.rs":
          "fn f() {\n  app\n    .emit_to(\n      target(a, b),\n      crate::quit::QUIT_REQUESTED_EVENT,\n      SCOPE,\n    )\n}",
        "filter.rs": 'const ONLY: &str = "only";\nfn f() { app.emit_filter(ONLY, (), |t| keep(t, 1)); }',
      }),
    ).toEqual(["moved", "only", "quit-requested"]);
  });

  test("tells two constants of one name apart by where the call is", () => {
    expect(
      scan({
        "a.rs": 'const CHANGED: &str = "a-changed";\nfn f() { app.emit_to(MAIN, CHANGED, ()); }',
        "b.rs": 'const CHANGED: &str = "b-changed";\nfn f() { app.emit_to(MAIN, a::CHANGED, ()); }',
      }),
    ).toEqual(["a-changed"]);
  });

  test("ignores a call that a comment describes", () => {
    expect(
      scan({ "a.rs": "// `emit_to(label, name, …)` reaches every global listener.\n/// emit_to(a, b, c)" }),
    ).toEqual([]);
  });

  test.each([
    ["a name written in place", 'fn f() { app.emit_to(MAIN, "made-up", ()); }'],
    ["a variable", "fn f(event: &str) { app.emit_to(MAIN, event, ()); }"],
    ["an expression", 'fn f() { app.emit_to(MAIN, &format!("note-{id}"), ()); }'],
    ["a constant that is not defined", "fn f() { app.emit_to(MAIN, other::MISSING_EVENT, ()); }"],
    ["a constant that is not text", "const N: u8 = 1;\nfn f() { app.emit_str_to(MAIN, N, payload); }"],
    ["a filtered event named in place", 'fn f() { app.emit_filter("made-up", (), |_| true); }'],
    [
      "a name two modules give different text",
      'mod a { const E: &str = "one"; }\nfn f() { app.emit_to(MAIN, x::E, ()); }\n',
      { "y.rs": 'const E: &str = "two";' },
    ],
  ] as [string, string, Record<string, string>?][])("refuses %s", (_, source, others) => {
    expect(() => scan({ "nested/dir/calls.rs": source, ...others })).toThrow(
      /nested\/dir\/calls\.rs: the event of emit/,
    );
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
