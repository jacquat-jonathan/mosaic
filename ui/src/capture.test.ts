// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INBOX_PATH, capture, captureItem, lastTarget, rememberTarget, taskOf } from "./capture";
import { dailyPath } from "./daily";
import { api } from "./ipc/api";
import { mockInvoke, resetMock } from "./ipc/mock";
import { startVaultSync } from "./sync";
import { useVault } from "./state/vault";
import { useWorkspace } from "./state/workspace";

// Today at 09:05: the daily note is today's, so carry-over runs as it does for real.
const today = new Date();
const at = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 9, 5);
const read = async (path: string) => (await api.read(path)).content;

beforeEach(async () => {
  resetMock();
  localStorage.clear();
  const vault = await api.openVault("/mock/vault");
  useVault.setState({ vault: { ...vault, session: vault.session ?? null } as never });
  await api.setVaultPreferences("/mock/vault", { daily_notes_enabled: true, daily_folder: "Daily" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("capture items", () => {
  it("is a list item, with the time for the daily note and later lines under it", () => {
    expect(captureItem("call the dentist", at)).toBe("- 09:05 call the dentist\n");
    expect(captureItem("  idea\nmore detail\n\nlast  ")).toBe("- idea\n  more detail\n\n  last\n");
  });

  it("makes a task's first line its title and the rest its description", () => {
    expect(taskOf("Fix the sink\nwasher is worn\nbuy one")).toEqual({
      title: "Fix the sink",
      description: "washer is worn\nbuy one",
    });
    expect(taskOf("  Just a title  ")).toEqual({ title: "Just a title", description: "" });
  });

  it("remembers the last target, and falls back to the daily note", () => {
    expect(lastTarget()).toBe("daily");
    rememberTarget("task");
    expect(lastTarget()).toBe("task");
    localStorage.setItem("mosaic.capture.target", "nonsense");
    expect(lastTarget()).toBe("daily");
  });
});

describe("capture", () => {
  it("creates today's daily note when it's missing, then adds the thought", async () => {
    const path = dailyPath("Daily", at);
    expect(await capture("daily", "first thought", at)).toBe(`Added to ${path}.`);
    expect(await read(path)).toMatch(/^# \d{4}-\d\d-\d\d\n\n- 09:05 first thought\n$/);
    await capture("daily", "second", at);
    expect(await read(path)).toMatch(/- 09:05 first thought\n- 09:05 second\n$/);
  });

  it("keeps what's already in the daily note", async () => {
    const path = dailyPath("Daily", at);
    await api.create(path, "# Today\nno newline at the end");
    await capture("daily", "added", at);
    expect(await read(path)).toBe("# Today\nno newline at the end\n- 09:05 added\n");
  });

  it("refuses the daily note when daily notes are off", async () => {
    await api.setVaultPreferences("/mock/vault", { daily_notes_enabled: false });
    await expect(capture("daily", "x", at)).rejects.toThrow("Daily notes are turned off");
  });

  it("adds to the inbox note, creating it the first time", async () => {
    expect(await capture("inbox", "read later", at)).toBe(`Added to ${INBOX_PATH}.`);
    await capture("inbox", "and this", at);
    expect(await read(INBOX_PATH)).toBe("- read later\n- and this\n");
  });

  it("adds a new task to the Board", async () => {
    expect(await capture("task", "Fix the sink\nwasher", at)).toBe("Added “Fix the sink” to the Board.");
    const [task] = await api.plannerTasks();
    expect(task).toMatchObject({ title: "Fix the sink", description: "washer", status: "new" });
  });

  it("says what's wrong with nothing to save or no vault", async () => {
    await expect(capture("inbox", "   ", at)).rejects.toThrow("Type something");
    resetMock();
    await expect(capture("inbox", "x", at)).rejects.toThrow("Open a vault in Mosaic first.");
  });

  it("reports the write to the main window, which reloads an open note", async () => {
    const path = dailyPath("Daily", at);
    await api.create(path, "# Today\n");
    const externalChange = vi.fn().mockResolvedValue(undefined);
    useWorkspace.setState({ buffers: { [path]: {} } as never, externalChange });
    const stop = await startVaultSync();
    try {
      await capture("daily", "seen in the editor", at);
      // The watcher reports the write a moment later, like the app's own file watcher.
      await vi.waitFor(() => expect(externalChange).toHaveBeenCalledWith(path));
    } finally {
      stop();
    }
  });
});

it("mock append goes through the same command name as the app", async () => {
  await mockInvoke("append_file", { path: "A.md", content: "x\n", root: null });
  expect(await read("A.md")).toBe("x\n");
});
