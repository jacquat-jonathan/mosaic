// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands, openPalette, resetCommandsForTests } from "./commands";
import { api } from "./ipc/api";
import { NOTE_WINDOW_MAIN_COMMANDS, NOTE_WINDOW_MAIN_EXCEPT, NOTE_WINDOW_MAIN_FAMILIES } from "./ipc/bindings";
import { menuItems, runMenuCommand } from "./menu";
import { isNoteWindow, setWindowKindForTests, windowKind } from "./noteWindow";
import { forNoteWindow, placedCommands, placeOf, type Place } from "./noteWindowCommands";
import { useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { useVaultPreferences } from "./state/vaultPreferences";
import { useWorkspace } from "./state/workspace";
import { msg } from "./i18n";

vi.mock("./export/confluenceNote", () => ({
  copyNoteForConfluence: vi.fn(async () => {}),
  exportNoteForConfluence: vi.fn(async () => null),
}));

const mainCommands = () => {
  setWindowKindForTests("main");
  resetCommandsForTests();
  return commands();
};
const noteCommands = () => {
  setWindowKindForTests("note");
  resetCommandsForTests();
  return commands();
};
const command = (id: string) => commands().find((c) => c.id === id)!;
const available = (id: string) => command(id).when?.() ?? true;

/** A note window showing `path`: one pane, one tab. */
function showing(path: string) {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } } as never);
  useWorkspace.setState({ panes: [{ id: "p", tabs: [path], active: path }], focused: "p", buffers: {} });
}

beforeEach(() => {
  useVaultPreferences.setState((s) => ({ value: { ...s.value, daily_notes_enabled: true } }));
});

afterEach(() => {
  setWindowKindForTests("main");
  resetCommandsForTests();
  useVault.setState({ vault: null });
  useUi.setState({ picker: null });
  vi.restoreAllMocks();
});

describe("which window a page is", () => {
  it("is the main window unless the host or the address says otherwise", () => {
    expect(windowKind()).toBe("main");
    expect(isNoteWindow()).toBe(false);
    setWindowKindForTests("note");
    expect(isNoteWindow()).toBe(true);
  });
});

describe("the commands of a note in a window of its own", () => {
  it("places every command of the registry, and names no command that is gone", () => {
    const ids = mainCommands().map((c) => c.id);
    expect(ids.filter((id) => placeOf(id) === undefined)).toEqual([]);
    expect(placedCommands().filter((id) => !ids.includes(id))).toEqual([]);
  });

  it("decides each command as listed", () => {
    const places = Object.fromEntries(mainCommands().map((c) => [c.id, placeOf(c.id)]));
    const of = (place: Place) =>
      Object.keys(places)
        .filter((id) => places[id] === place)
        .sort();
    expect(of("here")).toEqual([
      "add-ai-note",
      "bookmark",
      "close-tab",
      "copy-confluence",
      "delete",
      "export-confluence",
      "export-html",
      "export-pdf",
      "file-history",
      "local-graph",
      "move-file",
      "move-to-new-note",
      "palette",
      "quick-capture",
      "save",
      "turn-off-custom-css",
      "zoom-in",
      "zoom-out",
      "zoom-reset",
    ]);
    expect(of("off")).toEqual([
      "add-property",
      "open-in-new-window",
      "pin-tab",
      "rename",
      "reveal",
      "run-workflow-note",
      "run-workflow-selection",
      "similar-notes",
      "split-down",
      "split-right",
      "toggle-left",
      "toggle-right",
    ]);
    // Everything else needs the main window's tabs, sidebars or views.
    expect(of("main")).toContain("switcher");
    expect(of("main")).toContain("search");
    expect(of("main")).toContain("replace-in-vault");
    expect(of("main")).toContain("rename-tag");
    expect(of("main")).toContain("new-note");
    expect(of("main")).toContain("new-canvas");
    expect(of("main")).toContain("destination-notes");
    expect(of("main")).toContain("open-board");
    expect(of("main")).toContain("open-vault");
    expect(of("main")).toContain("settings");
    expect(of("here").length + of("off").length + of("main").length).toBe(Object.keys(places).length);
  });

  it("hands the main window exactly the commands the host lets through", () => {
    // The host passes on only what its own list names (src-tauri/src/note_windows.rs `RUN_IN_MAIN`),
    // since the main window runs whatever id reaches it: the two lists are one.
    const ids = mainCommands().map((c) => c.id);
    const plain = (rest: string) => /^[a-z0-9._-]{1,64}$/.test(rest);
    const hostAllows = (id: string) =>
      !(NOTE_WINDOW_MAIN_EXCEPT as readonly string[]).includes(id) &&
      ((NOTE_WINDOW_MAIN_COMMANDS as readonly string[]).includes(id) ||
        NOTE_WINDOW_MAIN_FAMILIES.some((family) => id.startsWith(family) && plain(id.slice(family.length))));
    expect(ids.filter((id) => (placeOf(id) === "main") !== hostAllows(id))).toEqual([]);
    // Named one by one on both sides, and no name on the host's list that is gone here.
    expect([...NOTE_WINDOW_MAIN_COMMANDS].sort()).toEqual(
      placedCommands()
        .filter((id) => placeOf(id) === "main")
        .sort(),
    );
    expect([...NOTE_WINDOW_MAIN_EXCEPT].sort()).toEqual(
      placedCommands()
        .filter((id) => placeOf(id) !== "main" && NOTE_WINDOW_MAIN_FAMILIES.some((family) => id.startsWith(family)))
        .sort(),
    );
    // What runs here or is off is refused by the host if a page asks all the same.
    for (const id of ["delete", "save", "close-tab", "open-in-new-window", "run-workflow-note", "quit", ""])
      expect(hostAllows(id), id).toBe(false);
  });

  it("runs a command of the note in the note window", () => {
    noteCommands();
    showing("Notes/Plan.md");
    const save = vi.spyOn(useWorkspace.getState(), "save").mockResolvedValue();
    expect(available("save")).toBe(true);
    command("save").run();
    expect(save).toHaveBeenCalledWith("Notes/Plan.md");
  });

  it("hands a command that needs the workspace to the main window", () => {
    noteCommands();
    showing("Notes/Plan.md");
    const inMain = vi.spyOn(api, "runInMainWindow").mockResolvedValue(null);
    const switcher = vi.spyOn(useUi.getState(), "setSwitcher");
    expect(available("switcher")).toBe(true);
    command("switcher").run();
    command("open-board").run();
    command("new-canvas").run();
    expect(inMain.mock.calls.map(([id]) => id)).toEqual(["switcher", "open-board", "new-canvas"]);
    expect(switcher).not.toHaveBeenCalled();
    // Still subject to what the vault allows: no daily note command where daily notes are off.
    useVaultPreferences.setState((s) => ({ value: { ...s.value, daily_notes_enabled: false } }));
    expect(available("daily-note")).toBe(false);
  });

  it("leaves out what has nothing to act on, from the palette, the shortcuts and the menu", () => {
    noteCommands();
    showing("Notes/Plan.md");
    for (const id of ["split-right", "pin-tab", "toggle-left", "add-property", "rename", "open-in-new-window"])
      expect(available(id), id).toBe(false);
    openPalette();
    const listed = useUi.getState().picker!.items.map((i) => i.id);
    expect(listed).toContain("save");
    expect(listed).toContain("switcher");
    expect(listed).not.toContain("split-right");
    expect(listed).not.toContain("open-in-new-window");
    const item = (id: string) => menuItems().find((i) => i.id === id)!;
    expect(item("open-in-new-window").enabled).toBe(false);
    expect(item("split-right").enabled).toBe(false);
    expect(item("close-tab").enabled).toBe(true);
    expect(item("save").enabled).toBe(true);
    expect(item("switcher").enabled).toBe(true);
    // A dimmed item that is chosen anyway (a stale menu) does nothing.
    const split = vi.spyOn(useWorkspace.getState(), "split");
    runMenuCommand("split-right");
    expect(split).not.toHaveBeenCalled();
  });

  it("turns a command nobody placed off instead of guessing", () => {
    const run = vi.fn();
    const [unknown] = forNoteWindow([{ id: "brand-new-command", label: msg("New"), run }]);
    expect(unknown.when?.()).toBe(false);
  });

  it("moves the current file to a window from the main window only", () => {
    mainCommands();
    showing("Notes/Plan.md");
    expect(available("open-in-new-window")).toBe(true);
    // A view (the Board) and a hidden file have no window of their own.
    showing("mosaic:board");
    expect(available("open-in-new-window")).toBe(false);
    showing(".claude/settings.json");
    expect(available("open-in-new-window")).toBe(false);
  });
});
