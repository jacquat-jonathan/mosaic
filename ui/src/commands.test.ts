import { describe, expect, it, vi } from "vitest";
import { commands, formatKeys, matches } from "./commands";
import { copyNoteForConfluence, exportNoteForConfluence } from "./export/confluenceNote";
import { filterItems } from "./views/Picker";

vi.mock("./export/confluenceNote", () => ({
  copyNoteForConfluence: vi.fn(async () => {}),
  exportNoteForConfluence: vi.fn(async () => null),
}));

const key = (code: string, mods: { meta?: boolean; shift?: boolean; alt?: boolean; ctrl?: boolean } = {}) => ({
  code,
  metaKey: !!mods.meta,
  shiftKey: !!mods.shift,
  altKey: !!mods.alt,
  ctrlKey: !!mods.ctrl,
});

describe("command registry", () => {
  it("formats shortcuts like macOS menus", () => {
    expect(formatKeys({ code: "KeyP", meta: true })).toBe("⌘P");
    expect(formatKeys({ code: "KeyB", meta: true, alt: true })).toBe("⌥⌘B");
    expect(formatKeys({ code: "Backslash", meta: true, shift: true })).toBe("⇧⌘\\");
  });

  it("matches on physical keys and exact modifiers", () => {
    const k = { code: "KeyB", meta: true, alt: true };
    expect(matches(k, key("KeyB", { meta: true, alt: true }))).toBe(true);
    expect(matches(k, key("KeyB", { meta: true }))).toBe(false);
    expect(matches(k, key("KeyB", { meta: true, alt: true, shift: true }))).toBe(false);
    expect(matches(k, key("KeyB", { meta: true, alt: true, ctrl: true }))).toBe(false);
  });

  it("has unique ids and no two commands on the same shortcut", () => {
    const list = commands();
    expect(new Set(list.map((c) => c.id)).size).toBe(list.length);
    const keys = list.filter((c) => c.keys).map((c) => formatKeys(c.keys!));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("finds commands by fuzzy text", () => {
    const items = commands().map((c) => ({ id: c.id, label: c.label }));
    expect(filterItems(items, "tgl rght")[0].id).toBe("toggle-right");
    expect(filterItems(items, "new fold")[0].id).toBe("new-folder");
  });
});

describe("custom shortcuts", () => {
  it("a taken shortcut moves to the new command, and the old one says so", async () => {
    const { rebind, keysFor, commands, sameKeys } = await import("./commands");
    const { useSettings } = await import("./state/settings");
    const settingsCmd = commands().find((c) => c.id === "settings")!;
    const daily = commands().find((c) => c.id === "daily-note")!;
    const { shortcuts, tookFrom } = rebind("daily-note", settingsCmd.keys!);
    useSettings.getState().set("shortcuts", shortcuts);
    expect(tookFrom).toBe(settingsCmd.label);
    expect(sameKeys(keysFor(daily)!, settingsCmd.keys!)).toBe(true);
    expect(keysFor(settingsCmd)).toBeUndefined();
    // Back to its default: the override goes away.
    useSettings.getState().set("shortcuts", rebind("daily-note", daily.keys!).shortcuts);
    expect(useSettings.getState().shortcuts["daily-note"]).toBeUndefined();
    useSettings.getState().set("shortcuts", {});
  });
});

describe("run-workflow-note", () => {
  it("is offered only for a Markdown note and opens the workflow picker", async () => {
    const { useWorkspace } = await import("./state/workspace");
    const { useUi } = await import("./state/ui");
    const { useVault } = await import("./state/vault");
    const { api } = await import("./ipc/api");
    const { vi } = await import("vitest");
    vi.spyOn(api, "agentRules").mockResolvedValue([]);
    useVault.setState({ vault: { root: "/a", name: "a" } });
    const command = () => commands().find((c) => c.id === "run-workflow-note")!;
    expect(command().label).toBe("Run workflow on current note…");
    const at = (active: string | null) =>
      useWorkspace.setState({ panes: [{ id: "p", tabs: active ? [active] : [], active }], focused: "p" });
    at("Notes/Idea.md");
    expect(command().when!()).toBe(true);
    for (const other of ["Board.canvas", "photo.png", "mosaic:workflows", null]) {
      at(other);
      expect(command().when!()).toBe(false);
    }
    at("Notes/Idea.md");
    command().run();
    await vi.waitFor(() => expect(useUi.getState().picker?.placeholder).toBe('Run workflow on "Idea"'));
    vi.restoreAllMocks();
  });
});

describe("Confluence commands", () => {
  it("copy or export the current Markdown note, and only a Markdown note", async () => {
    const { useWorkspace } = await import("./state/workspace");
    const command = (id: string) => commands().find((c) => c.id === id)!;
    expect(command("copy-confluence").label).toBe("Copy current note for Confluence");
    expect(command("export-confluence").label).toBe("Export current note for Confluence…");
    const at = (active: string | null) =>
      useWorkspace.setState({ panes: [{ id: "p", tabs: active ? [active] : [], active }], focused: "p" });
    for (const other of ["Board.canvas", "photo.png", null]) {
      at(other);
      expect(command("copy-confluence").when!()).toBe(false);
      expect(command("export-confluence").when!()).toBe(false);
    }
    at("Notes/Idea.md");
    expect(command("copy-confluence").when!()).toBe(true);
    command("copy-confluence").run();
    expect(copyNoteForConfluence).toHaveBeenCalledWith("Notes/Idea.md");
    command("export-confluence").run();
    expect(exportNoteForConfluence).toHaveBeenCalledWith("Notes/Idea.md");
    expect(
      filterItems(
        commands().map((c) => ({ id: c.id, label: c.label })),
        "copy confl",
      )[0].id,
    ).toBe("copy-confluence");
  });
});

describe("run-workflow-selection", () => {
  it("needs a non-blank selection in the active note and runs on the text selected when chosen", async () => {
    const { EditorState } = await import("@codemirror/state");
    const { setNoteView } = await import("./editor/noteViews");
    const { useAttention } = await import("./state/attention");
    const { useWorkspace } = await import("./state/workspace");
    const { useUi } = await import("./state/ui");
    const { useVault } = await import("./state/vault");
    const { api } = await import("./ipc/api");
    const runOn = await import("./state/runOnWatch");
    const { vi } = await import("vitest");
    type View = NonNullable<Parameters<typeof setNoteView>[1]>;
    type Agent = ReturnType<typeof useAttention.getState>["agents"][number];
    vi.spyOn(api, "agentRules").mockResolvedValue([]);
    vi.spyOn(runOn, "watchRunOn").mockImplementation(() => {});
    const start = vi.spyOn(api, "tesseraRunOn").mockResolvedValue({ id: 1, waiting: false });
    useVault.setState({ vault: { root: "/a", name: "a" } });
    useAttention.setState({
      agents: [{ name: "explain", title: "Explain", run_on: ["selection"], ask: null } as unknown as Agent],
    });
    const command = () => commands().find((c) => c.id === "run-workflow-selection")!;
    expect(command().label).toBe("Run workflow on selected text…");
    const at = (active: string | null) =>
      useWorkspace.setState({ panes: [{ id: "p", tabs: active ? [active] : [], active }], focused: "p" });
    const select = (anchor: number, head: number) =>
      setNoteView("Idea.md", {
        state: EditorState.create({ doc: "One   two", selection: { anchor, head } }),
      } as View);

    at("Idea.md");
    expect(command().when!()).toBe(false);
    select(2, 2);
    expect(command().when!()).toBe(false);
    select(3, 6);
    expect(command().when!()).toBe(false);
    select(0, 3);
    expect(command().when!()).toBe(true);
    for (const other of ["Other.md", "mosaic:workflows", null]) {
      at(other);
      expect(command().when!()).toBe(false);
    }

    at("Idea.md");
    command().run();
    select(6, 9);
    await vi.waitFor(() =>
      expect(useUi.getState().picker?.placeholder).toBe('Run workflow on selected text in "Idea"'),
    );
    const picker = useUi.getState().picker!;
    picker.onPick(picker.items[0]);
    await vi.waitFor(() =>
      expect(start).toHaveBeenCalledExactlyOnceWith(
        "explain",
        { kind: "selection", path: "Idea.md", text: "One" },
        null,
        "/a",
      ),
    );
    setNoteView("Idea.md", null);
    useAttention.setState({ agents: [] });
    vi.restoreAllMocks();
  });
});
