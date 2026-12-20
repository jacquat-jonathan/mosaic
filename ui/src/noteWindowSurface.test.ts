// @vitest-environment jsdom
// What a note in a window of its own asks the host for, checked against what the host lets a note
// window call (src-tauri/src/surface.rs, mirrored by ipc/mock/surface.ts).
//
// The host refuses a note window every command of the main window, and every write, move, delete
// or restore of a file other than the note it shows. A feature of the note window that needs such
// a command would fail there, in the app only. So this test reads the code a note window runs
// (everything its view imports, see `noteWindowCode`) and fails when:
//
// - it calls a command nobody has listed in `CALLS` with what it is for, or one of `CALLS` is
//   refused to a note window on its own note;
// - it shares a module with the main window in which a main-window command is called, and that
//   call isn't listed in `MAIN_WINDOW_ONLY` with what keeps a note window from reaching it (each
//   of those guards is tested below);
// - it imports from a module that mostly holds main-window code (`HUBS`) a name nobody has looked at;
// - a command of the registry that runs in the note window (noteWindowCommands.ts) isn't listed in
//   `HERE` with the host commands it needs, or one of those is refused.
//
// e2e/note-window.spec.ts walks the same features in a browser and reads what the mock refused.

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { commands, resetCommandsForTests } from "./commands";
import { aiNotesMenu } from "./editor/aiNotes";
import { api } from "./ipc/api";
import { MAIN_WINDOW_COMMANDS, OWN_NOTE_COMMANDS } from "./ipc/bindings";
import { mockCommandTable } from "./ipc/mock";
import { refusal } from "./ipc/mock/surface";
import type { Agent } from "./ipc/types";
import { setWindowKindForTests } from "./noteWindow";
import { placeOf } from "./noteWindowCommands";
import { useAttention } from "./state/attention";
import { runWorkflowItem, workflowsFor } from "./state/runOn";
import { closeNoteWindows } from "./state/unsaved";
import { useVault } from "./state/vault";
import { loadVaultPreferences } from "./state/vaultPreferences";

const SRC = import.meta.dirname;
const OWN = "Notes/Plan.md";

/**
 * Modules that mostly hold the main window's code, from which the note window's code takes a few
 * names. The scan stops at them; what the note window may take from each is listed, with the
 * commands those names can reach (all in `CALLS`).
 */
const HUBS: Record<string, { names: string[]; why: string }> = {
  "commands.ts": {
    names: ["commands", "keysFor", "matches", "TURN_OFF_CUSTOM_CSS"],
    why: "The registry, which a note window runs through noteWindowCommands.ts: each command is placed there (here, main or off), and `HERE` below lists what the ones that run here need.",
  },
  "actions.ts": {
    names: [
      // No command: the clipboard, and what a drag holds.
      "copyText",
      "droppedItems",
      "embedsFor",
      "isFinderDrag",
      // import_file, make_dir: files dropped into the note are copied into the vault.
      "importDropped",
      // create_file, then the new file opens in the main window (show_note).
      "newFileOfKind",
      // Opens the New note dialog (views/NewNoteDialog.tsx, mounted by the note window).
      "newNote",
    ],
    why: "Actions of the file tree, the tabs and the vault next to the few an editor uses.",
  },
  "views/SpecialView.tsx": {
    names: ["SpecialView"],
    why: "The Board, the Calendar, Settings and the other views: FileView draws one for a `mosaic:` tab, and a note window shows a file (`canOpenInNewWindow`, and the host's `open_note_window`, refuse a view).",
  },
  "views/FileTree.tsx": {
    names: ["displayName"],
    why: "The file tree, which a note window doesn't have; it takes the function that names a file.",
  },
  "views/QuickSwitcher.tsx": {
    names: ["fuzzyScore"],
    why: "The switcher opens in the main window; the palette uses its matching.",
  },
};

/** Where the code of a note window starts: its view, and what the registry's commands that run in
 *  the note window load on demand (commands.ts is one of the `HUBS`, so the scan doesn't follow it). */
const ENTRIES = ["views/NoteWindow.tsx", "export/note.ts", "export/confluenceNote.ts"];

/** Loaded only in a build made for the native smoke test (VITE_NATIVE_SMOKE), never in the app. */
const NOT_SHIPPED = ["nativeSmoke.ts", "nativeSmokeDiagnostics.ts"];

/** Every command the note window's code calls itself, with what for. All must be allowed there. */
const CALLS: Record<string, string> = {
  // The window itself.
  note_window_path: "which file this window shows, and whether the app is moving it",
  current_vault: "the vault the main window opened",
  close_note_window: "closes this window, saying whether its file is gone",
  show_note: "anything else that is opened (a link, an embed, a view) opens in the main window",
  sync_menu: "which menu items apply while this window is in front",
  hold_quit: "it is saving before the window closes or the app quits",
  finish_quit: "its answer to that request",
  raise_window: "comes to the front to ask about unsaved changes",
  // Its note.
  read_file: "the note, what it embeds and links to, the disk's version for the Conflict bar",
  read_hidden_file: "a hidden file shown as text",
  write_file: "saves the note (its own file only)",
  tessera_approve: "a workflow's own file, saved by the person, may run as saved (its own file only)",
  mirror_agents: "after a workflow file was saved",
  rename_path: "Move current file… (its own file only); the window follows",
  delete_path: "Move current file to the Trash (its own file only); the window closes",
  file_history: "Show file history",
  version_content: "a version in the history",
  restore_version: "restores a version of the note (its own file only)",
  toggle_bookmarks: "Bookmark current file",
  set_bookmarks: "a bookmark follows the note when it is moved",
  get_bookmarks: "bookmarks, kept in step with the main window",
  // The vault around it, read.
  list_dir: "the tree that links, embeds and completion resolve against",
  aliases: "names a link may use for a note",
  unfinished_renames: "listed with the tree",
  vault_preferences: "link style, attachment folder, the daily note's folder",
  query_notes: "a query block",
  asset_path: "images, PDFs, audio and video the note shows",
  html_preview_document: "an HTML file's preview",
  agents: "read with the tree (workflow files are marked as such)",
  chat_check: "read with the workflows' state",
  tessera_status: "read with the workflows' state",
  get_agent_rules: "whether a note is hidden from AI",
  days: "the daily note a date link opens",
  planner_epics: "task cards on a canvas",
  planner_tasks: "task cards on a canvas",
  // New files and lines beyond its own note, which any window may add.
  create_file: "Move selection to new note; a diagram made from a Mermaid block; a daily note",
  create_note: "the New note dialog, for a link to a note that doesn't exist yet",
  list_templates: "the New note dialog",
  render_template: "the New note dialog",
  make_dir: "a folder dropped into the note",
  import_file: "a pasted image, a dropped file, an exported HTML or Confluence file",
  append_file: "a PDF highlight added to its notes file",
  carry_over: "open tasks carried into a new daily note",
  set_task: "a task ticked in a query block",
  planner_create_task: "a canvas card made a Board task",
  planner_archive_task: "a task card's menu on a canvas",
  planner_trash_task: "a task card's menu on a canvas",
  planner_add_task_dependency: "task cards connected on a canvas",
  planner_remove_task_dependency: "task cards disconnected on a canvas",
  // Handed to the system.
  print_window: "Export as PDF",
  open_in_default_app: "a file Mosaic has no viewer for",
  reveal_in_finder: "a media file shown in Finder",
  drag_out_attach: "an image dragged out to another app",
  drag_out_detach: "the same drag",
  drag_out_end: "the same drag",
};

/**
 * Main-window commands called in modules the note window's code shares with the main window, and
 * what keeps a note window from reaching each call.
 */
const MAIN_WINDOW_ONLY: Record<string, { module: string; guard: string }> = {
  open_vault: { module: "state/vault.ts", guard: "`openVault` returns at once in a note window" },
  delete_paths: {
    module: "state/vault.ts",
    guard: "`removeAll` is called for several items selected in the file tree (actions.ts `deletePaths`)",
  },
  fix_links: { module: "state/vault.ts", guard: "`fixLinks` is called by the main window's notice bar" },
  set_vault_preferences: {
    module: "state/vaultPreferences.ts",
    guard:
      "`loadVaultPreferences` moves old settings over in the main window only; `saveVaultPreferences` is Settings'",
  },
  close_note_windows: { module: "state/unsaved.ts", guard: "`closeNoteWindows` returns at once in a note window" },
  tessera_run_on: {
    module: "state/runOn.ts",
    guard: "`startRunOn` takes a workflow from `workflowsFor`, which lists none in a note window",
  },
  chat_send: { module: "state/chat.ts", guard: "`send` is the chat view's, which the main window shows" },
  chat_stop: { module: "state/chat.ts", guard: "`stop` is the chat view's" },
};

/** The registry's commands that run in the note window, with the host commands each may need. */
const HERE: Record<string, string[]> = {
  palette: [],
  save: ["write_file", "tessera_approve", "mirror_agents"],
  // Saves, then closes the window.
  "close-tab": ["write_file", "close_note_window"],
  "file-history": ["file_history", "version_content", "restore_version"],
  bookmark: ["toggle_bookmarks"],
  // The window follows its file, and so does its bookmark.
  "move-file": ["rename_path", "set_bookmarks", "list_dir"],
  // The window closes with its file; the main window offers the Undo.
  delete: ["delete_path", "close_note_window"],
  // The new note is a file beside this one; the link to it is an edit of this note.
  "move-to-new-note": ["create_file", "list_dir", "write_file"],
  // An edit of this note.
  "add-ai-note": ["write_file"],
  // The graph is a view: it opens in the main window.
  "local-graph": ["show_note"],
  "quick-capture": ["show_capture"],
  // The exported file is written into the vault and opens in the main window.
  "export-html": ["read_file", "asset_path", "import_file", "show_note"],
  "export-confluence": ["read_file", "import_file", "show_note"],
  "export-pdf": ["read_file", "asset_path", "print_window"],
  "copy-confluence": ["read_file"],
  // App preferences, kept in the app's own storage: no command.
  "zoom-in": [],
  "zoom-out": [],
  "zoom-reset": [],
  "turn-off-custom-css": [],
};

// --- reading the code -------------------------------------------------------------------------

const rel = (file: string) => relative(SRC, file).split(sep).join("/");

function resolveImport(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  // `?raw`, `?url`: the same file, taken as text or as an address.
  const base = resolve(dirname(from), specifier.replace(/\?[a-z]+$/, ""));
  for (const ending of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const file = base + ending;
    if (existsSync(file) && statSync(file).isFile()) return file;
  }
  throw new Error(`${rel(from)} imports ${specifier}, which isn't a file`);
}

interface Import {
  from: string;
  to: string;
  names: string[];
}

/** A module's imports that load code: `import type` and `export type` load none. */
function importsOf(file: string, text: string): Import[] {
  const found: Import[] = [];
  const add = (specifier: string, names: string[]) => {
    const to = resolveImport(file, specifier);
    if (to) found.push({ from: rel(file), to: rel(to), names });
  };
  for (const m of text.matchAll(/^(?:import|export)\s+(type\s+)?([^;"']*?)\s*from\s*"([^"]+)"/gms)) {
    if (m[1]) continue;
    const braces = m[2].match(/\{([^}]*)\}/s);
    const names = (braces ? braces[1].split(",") : [])
      .map((name) => name.trim())
      .filter((name) => name && !name.startsWith("type "))
      .map((name) => name.split(/\s+as\s+/)[0]);
    const whole = m[2]
      .replace(/\{[^}]*\}/s, "")
      .replace(/,/g, "")
      .trim();
    add(m[3], whole ? [...names, whole.startsWith("*") ? "*" : "default"] : names);
  }
  for (const m of text.matchAll(/^import\s*"([^"]+)"/gm)) add(m[1], []);
  // Fetched on demand: whatever is read from the module afterwards, so all of it.
  for (const m of text.matchAll(/\bimport\(\s*"([^"]+)"\s*\)/g)) add(m[1], ["*"]);
  return found;
}

/** The code a note window runs: what views/NoteWindow.tsx imports, and what that imports, up to
 *  the `HUBS` (and never the mock, which stands in for the host). */
function noteWindowCode(): { files: Map<string, string>; imports: Import[] } {
  const files = new Map<string, string>();
  const imports: Import[] = [];
  const queue = [...ENTRIES];
  while (queue.length) {
    const file = queue.pop() as string;
    if (files.has(file) || !/\.tsx?$/.test(file)) continue;
    const text = readFileSync(resolve(SRC, file), "utf8");
    files.set(file, text);
    for (const found of importsOf(resolve(SRC, file), text)) {
      if (found.to.startsWith("ipc/mock") || NOT_SHIPPED.includes(found.to)) continue;
      imports.push(found);
      if (!(found.to in HUBS)) queue.push(found.to);
    }
  }
  return { files, imports };
}

const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/**
 * The host commands behind each thing ipc/api.ts exports: `api.<method>` (as "api.method") and its
 * functions (by name). The file is read as written: a top-level declaration starts in column 0,
 * and a member of `api` two spaces in.
 */
function commandsOfApi(): Map<string, Set<string>> {
  const text = readFileSync(resolve(SRC, "ipc/api.ts"), "utf8");
  const behind = new Map<string, Set<string>>();
  let top = "";
  let member = "";
  let inApi = false;
  const note = (key: string, command: string) => behind.set(key, (behind.get(key) ?? new Set()).add(command));
  for (const line of text.split("\n")) {
    const declared = line.match(/^(?:export )?(?:async function|function|const|let) ([A-Za-z0-9_]+)/);
    if (declared) {
      top = declared[1];
      inApi = top === "api";
    } else if (inApi && /^\};/.test(line)) inApi = false;
    if (inApi) {
      const key = line.match(/^ {2}(?:async )?([A-Za-z0-9_]+)\s*[:(,]/);
      if (key) member = key[1];
      // `importFile,`: the function of that name, declared above.
      const shorthand = line.match(/^ {2}([A-Za-z0-9_]+),$/);
      if (shorthand) for (const command of behind.get(shorthand[1]) ?? []) note(`api.${shorthand[1]}`, command);
    }
    const key = inApi ? `api.${member}` : top;
    for (const m of line.matchAll(/\bcmd\.([A-Za-z0-9_]+)/g)) note(key, snake(m[1]));
    for (const m of line.matchAll(/\b(?:invoke|mockInvoke)(?:<[^>]*>)?\(\s*"([a-z_]+)"/g)) note(key, m[1]);
  }
  return behind;
}

/** Each host command the note window's code calls, with the files that call it. */
function calledCommands(code: { files: Map<string, string>; imports: Import[] }): Map<string, string[]> {
  const behind = commandsOfApi();
  const called = new Map<string, Set<string>>();
  const note = (file: string, key: string) => {
    for (const command of behind.get(key) ?? []) called.set(command, (called.get(command) ?? new Set()).add(file));
  };
  for (const [file, text] of code.files) {
    if (file === "ipc/api.ts" || file === "ipc/bindings.ts") continue;
    for (const m of text.matchAll(/\bapi\s*\??\.\s*([A-Za-z0-9_]+)/g)) {
      if (!behind.has(`api.${m[1]}`)) throw new Error(`${file} uses api.${m[1]}, which this test can't trace`);
      note(file, `api.${m[1]}`);
    }
    // Only ipc/api.ts speaks to the host: no other file holds the bindings or `invoke`.
    if (/\b__TAURI_INVOKE\b|@tauri-apps\/api\/core/.test(text)) throw new Error(`${file} calls the host itself`);
  }
  for (const { from, to, names } of code.imports) {
    if (to === "ipc/bindings.ts" && names.includes("commands") && from !== "ipc/api.ts")
      throw new Error(`${from} calls the host itself`);
    if (to !== "ipc/api.ts") continue;
    for (const name of names) {
      if (name === "*") throw new Error(`${from} imports all of ipc/api.ts, which this test can't trace`);
      if (name !== "api") note(from, name);
    }
  }
  return new Map([...called].map(([command, files]) => [command, [...files].sort()]));
}

const mainOnly: ReadonlySet<string> = new Set(MAIN_WINDOW_COMMANDS);
const ownNote: Readonly<Record<string, string>> = OWN_NOTE_COMMANDS;

/** A request for `command` that names `path` where the host reads the file from. */
function request(command: string, path: string): Record<string, unknown> {
  const place = ownNote[command];
  if (place === undefined) return {};
  const [list, field] = place.split("[].");
  return field === undefined ? { [place]: path } : { [list]: [{ [field]: path }] };
}

const realCommand = (command: string) => command === "import_file" || mockCommandTable().has(command);

beforeEach(() => {
  setWindowKindForTests("note");
  window.history.replaceState(null, "", `?window=note&path=${encodeURIComponent(OWN)}`);
});
afterEach(() => {
  setWindowKindForTests("main");
  window.history.replaceState(null, "", window.location.pathname);
  resetCommandsForTests();
  vi.restoreAllMocks();
});

describe("what the code of a note window asks the host for", () => {
  const code = noteWindowCode();
  const called = calledCommands(code);

  test("is read from the whole of it", () => {
    // The view, the editor and the viewers it shows, the overlays it mounts, the stores behind
    // them, and what its own commands load.
    for (const file of [
      "views/NoteWindow.tsx",
      "noteWindowSession.ts",
      "viewers/FileView.tsx",
      "viewers/MarkdownEditor.tsx",
      "viewers/paste.ts",
      "viewers/canvas/CanvasEditor.tsx",
      "viewers/PdfViewer.tsx",
      "editor/queryBlock.ts",
      "editor/selectionToolbar.ts",
      "views/HistoryModal.tsx",
      "views/NewNoteDialog.tsx",
      "views/ConflictBar.tsx",
      "export/note.ts",
      "export/confluenceNote.ts",
      "diagrams/export.ts",
      "state/workspace.ts",
      "state/vault.ts",
      "sync.ts",
    ])
      expect([...code.files.keys()], file).toContain(file);
    // And none of what only the main window shows.
    for (const file of ["App.tsx", "views/Workspace.tsx", "views/NoteDetails.tsx", "views/ActivityPanel.tsx"])
      expect([...code.files.keys()], file).not.toContain(file);
  });

  test("names every command it calls, and no command that it no longer calls", () => {
    const listed = [...Object.keys(CALLS), ...Object.keys(MAIN_WINDOW_ONLY)].sort();
    expect(Object.fromEntries([...called].filter(([command]) => !listed.includes(command)))).toEqual({});
    expect(listed.filter((command) => !called.has(command))).toEqual([]);
    for (const command of listed) expect(realCommand(command), command).toBe(true);
  });

  test("is allowed every command it calls, on the note the window shows", () => {
    for (const command of Object.keys(CALLS)) {
      expect(mainOnly.has(command), `${command} belongs to the main window`).toBe(false);
      expect(refusal(command, request(command, OWN)), command).toBeNull();
      // A command that changes the file it names does so for the window's own note only.
      if (command in ownNote) expect(refusal(command, request(command, "Notes/Other.md")), command).not.toBeNull();
    }
  });

  test("lists each call of a main-window command with the module it is in", () => {
    for (const [command, { module }] of Object.entries(MAIN_WINDOW_ONLY)) {
      expect(mainOnly.has(command), command).toBe(true);
      expect(refusal(command, {}), command).toMatchObject({ code: "denied" });
      expect(called.get(command), command).toEqual([module]);
    }
  });

  test("takes from the main window's modules only the names listed", () => {
    const taken: Record<string, string[]> = {};
    for (const { to, names } of code.imports)
      if (to in HUBS) taken[to] = [...new Set([...(taken[to] ?? []), ...names])].sort();
    expect(taken).toEqual(Object.fromEntries(Object.entries(HUBS).map(([hub, { names }]) => [hub, [...names].sort()])));
  });

  test("lists what each command that runs in the note window needs, all of it allowed", () => {
    setWindowKindForTests("main");
    resetCommandsForTests();
    const here = commands()
      .map((command) => command.id)
      .filter((id) => placeOf(id) === "here")
      .sort();
    expect(Object.keys(HERE).sort()).toEqual(here);
    setWindowKindForTests("note");
    for (const [id, needed] of Object.entries(HERE))
      for (const command of needed) {
        expect(realCommand(command), `${id}: ${command}`).toBe(true);
        expect(refusal(command, request(command, OWN)), `${id}: ${command}`).toBeNull();
      }
  });

  /** The files of the note window's code, other than `module`, in which `pattern` occurs. */
  const usedOutside = (module: string, pattern: RegExp) =>
    [...code.files]
      .filter(([file, text]) => file !== module && !file.startsWith("ipc/") && pattern.test(text))
      .map(([file]) => file);

  describe("never reaches a main-window command in a module it shares", () => {
    test("several items are deleted, and links fixed after a move, from the main window's panels only", () => {
      // `removeAll` (delete_paths) is the file tree's; `fixLinks` (fix_links) the notice bar's.
      expect(usedOutside("state/vault.ts", /\bremoveAll\b/)).toEqual([]);
      expect(usedOutside("state/vault.ts", /\bfixLinks\b/)).toEqual([]);
    });

    test("a chat is neither sent nor stopped", () => {
      // The editor and the canvas make a chat and its draft (in the main window only, see below);
      // sending is the chat view's.
      const uses = [...code.files].flatMap(([file, text]) =>
        file === "state/chat.ts" ? [] : [...text.matchAll(/\buseChat\.getState\(\)\.(\w+)/g)].map((m) => m[1]),
      );
      // `restore` loads the vault's chats from the app's storage, with the tree.
      expect([...new Set(uses)].sort()).toEqual(["create", "restore", "update"]);
      expect(usedOutside("state/chat.ts", /\buseChat\(/)).toEqual([]);
    });

    test("the AI is asked to apply a note's notes from the main window only", () => {
      const view = new EditorView({ state: EditorState.create({ doc: "<!-- ai: shorter -->\nA paragraph.\n" }) });
      const labels = () => aiNotesMenu(view, OWN).map((item) => item.label);
      expect(labels()).toEqual(["shorter", "", "Remove all notes for AI"]);
      setWindowKindForTests("main");
      expect(labels()).toEqual(["shorter", "", "Ask AI to apply them…", "Remove all notes for AI"]);
      view.destroy();
    });

    test("no workflow is offered, so none is started", async () => {
      const translate = { name: "translate", title: "Translate", run_on: ["selection", "note"], ask: null } as Agent;
      useAttention.setState({ agents: [translate] });
      vi.spyOn(api, "agentRules").mockResolvedValue([]);
      expect(workflowsFor("selection")).toEqual([]);
      expect(workflowsFor("note")).toEqual([]);
      const item = await runWorkflowItem({ kind: "selection", path: OWN, text: "some text" });
      expect(item.children?.filter((child) => !child.separator).map((child) => child.label)).toEqual([
        "Set up workflows…",
      ]);
      setWindowKindForTests("main");
      expect(workflowsFor("selection")).toEqual([translate]);
      useAttention.setState({ agents: [] });
    });

    test("no vault is opened", async () => {
      const open = vi.spyOn(api, "openVault");
      useVault.setState({ vault: { root: "/a", name: "A" } } as never);
      await useVault.getState().openVault("/b");
      expect(open).not.toHaveBeenCalled();
      useVault.setState({ vault: null });
    });

    test("the other note windows are not closed", async () => {
      const close = vi.spyOn(api, "closeNoteWindows");
      expect(await closeNoteWindows()).toBe(true);
      expect(close).not.toHaveBeenCalled();
    });

    test("the vault's old settings are not moved over", async () => {
      vi.spyOn(api, "vaultPreferences").mockResolvedValue({ legacy_migrated: false } as never);
      const set = vi.spyOn(api, "setVaultPreferences").mockResolvedValue(null);
      useVault.setState({ vault: { root: "/a", name: "A" } } as never);
      await loadVaultPreferences("/a");
      expect(set).not.toHaveBeenCalled();
      // The main window moves them when it opens the vault.
      setWindowKindForTests("main");
      await loadVaultPreferences("/a");
      expect(set).toHaveBeenCalledTimes(1);
      useVault.setState({ vault: null });
    });
  });
});
