import { describe, expect, it } from "vitest";
import { commands, formatKeys, matches } from "./commands";
import { filterItems } from "./views/Picker";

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
