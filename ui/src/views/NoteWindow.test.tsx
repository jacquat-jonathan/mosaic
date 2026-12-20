// @vitest-environment jsdom
// The page of a note in a window of its own, over the mock vault: what `?window=note&path=…` shows.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resetCommandsForTests } from "../commands";
import { api } from "../ipc/api";
import { mockInvoke, resetMock } from "../ipc/mock";
import { emit } from "../ipc/mock/events";
import { setWindowKindForTests } from "../noteWindow";
import { type Buffer, resetBuffersForTests } from "../state/buffers";
import { resetLayoutForTests } from "../state/layout";
import { useSettings } from "../state/settings";
import { resetUiForTests } from "../state/ui";
import { resetVaultForTests, useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";

// The editor itself is CodeMirror, which other tests cover: here a text box over the same buffer.
vi.mock("../viewers/MarkdownEditor", () => ({
  MarkdownEditor: ({ buffer }: { buffer: Buffer }) => (
    <textarea
      aria-label="Note text"
      value={buffer.content ?? ""}
      onChange={(e) => useWorkspace.getState().edit(buffer.path, e.target.value)}
    />
  ),
}));
import { NoteWindow } from "./NoteWindow";

const ws = () => useWorkspace.getState();
const text = () => screen.findByRole("textbox", { name: "Note text" }) as Promise<HTMLTextAreaElement>;
const onDisk = async (path: string) => (await api.read(path)).content;
const at = (address: string) => window.history.replaceState(null, "", address);
/** What the main window does meanwhile: another page, which may change any file. */
async function inMainWindow<T>(act: () => Promise<T>): Promise<T> {
  setWindowKindForTests("main");
  try {
    return await act();
  } finally {
    setWindowKindForTests("note");
  }
}

beforeEach(async () => {
  resetMock();
  resetVaultForTests();
  resetUiForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
  ws().detach();
  // The main window opened the vault before this window existed.
  setWindowKindForTests("main");
  await api.openVault("/mock/vault");
  await mockInvoke("create_file", { path: "Notes/Plan.md", content: "the plan", root: null });
  await mockInvoke("create_file", { path: "Other.md", content: "another note", root: null });
  setWindowKindForTests("note");
  resetCommandsForTests();
  at("/?window=note&path=Notes%2FPlan.md");
});
afterEach(() => {
  cleanup();
  setWindowKindForTests("main");
  resetCommandsForTests();
  at("/");
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("shows its one file under its name: no tabs, no sidebars", async () => {
  render(<NoteWindow />);
  expect((await text()).value).toBe("the plan");
  const title = screen.getByRole("banner", { name: "Window title" });
  expect(title.textContent).toBe("Plan");
  // The strip drags the window, like the main window's.
  expect(title.hasAttribute("data-tauri-drag-region")).toBe(true);
  expect(document.title).toBe("Plan");
  expect(screen.queryByRole("tablist")).toBeNull();
  expect(screen.queryByRole("tab")).toBeNull();
  expect(screen.queryByRole("tree")).toBeNull();
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(screen.getByRole("region", { name: "Plan" })).toBeTruthy();
});

test("marks unsaved changes in the title bar until they are saved", async () => {
  render(<NoteWindow />);
  fireEvent.change(await text(), { target: { value: "the plan, changed" } });
  expect(screen.getByRole("img", { name: "Unsaved changes" })).toBeTruthy();
  await act(() => ws().save("Notes/Plan.md"));
  expect(screen.queryByRole("img", { name: "Unsaved changes" })).toBeNull();
  expect(await onDisk("Notes/Plan.md")).toBe("the plan, changed");
});

test("reloads when its file changes on disk, and shows the Conflict bar over unsaved changes", async () => {
  render(<NoteWindow />);
  await text();
  // Another window, an agent or another program saved the file.
  await mockInvoke("write_file", { path: "Notes/Plan.md", content: "saved elsewhere", expectedHash: null });
  act(() => emit("vault-changed", { paths: ["Notes/Plan.md"], root_missing: false }));
  await waitFor(async () => expect((await text()).value).toBe("saved elsewhere"));

  fireEvent.change(await text(), { target: { value: "mine" } });
  await mockInvoke("write_file", { path: "Notes/Plan.md", content: "saved elsewhere again", expectedHash: null });
  act(() => emit("vault-changed", { paths: ["Notes/Plan.md"], root_missing: false }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "This file changed on disk while you were editing it.",
  );
  expect((await text()).value).toBe("mine");
  expect(screen.getByRole("button", { name: "Keep mine" })).toBeTruthy();
  expect(await onDisk("Notes/Plan.md")).toBe("saved elsewhere again");
});

test("⌘W saves the note and closes the window; ⌘\\ splits nothing", async () => {
  const close = vi.spyOn(api, "closeNoteWindow").mockResolvedValue(undefined);
  render(<NoteWindow />);
  fireEvent.change(await text(), { target: { value: "the last words" } });
  fireEvent.keyDown(window, { code: "Backslash", metaKey: true });
  expect(ws().panes).toHaveLength(1);
  fireEvent.keyDown(window, { code: "KeyW", metaKey: true });
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(await onDisk("Notes/Plan.md")).toBe("the last words");
  // The note is still shown until the host closes the window.
  expect(ws().panes[0].tabs).toEqual(["Notes/Plan.md"]);
});

test("a command that needs the workspace goes to the main window", async () => {
  const inMain = vi.spyOn(api, "runInMainWindow").mockResolvedValue(null);
  render(<NoteWindow />);
  await text();
  fireEvent.keyDown(window, { code: "KeyO", metaKey: true });
  fireEvent.keyDown(window, { code: "Comma", metaKey: true });
  // Chosen in the menu bar while this window is in front.
  act(() => emit("menu-command", "search"));
  expect(inMain.mock.calls.map(([id]) => id)).toEqual(["switcher", "settings", "search"]);
});

test("answers the request to save before the window closes", async () => {
  const hold = vi.spyOn(api, "holdQuit").mockResolvedValue();
  const finish = vi.spyOn(api, "finishQuit").mockResolvedValue();
  render(<NoteWindow />);
  fireEvent.change(await text(), { target: { value: "typed, then the red button" } });
  act(() => emit("quit-requested", "window"));
  await waitFor(() => expect(finish).toHaveBeenCalledWith(true));
  expect(hold).toHaveBeenCalled();
  expect(await onDisk("Notes/Plan.md")).toBe("typed, then the red button");
});

test("follows its file when it is renamed, and closes with it when it is deleted", async () => {
  const close = vi.spyOn(api, "closeNoteWindow").mockResolvedValue(undefined);
  render(<NoteWindow />);
  await text();
  // The main window renames it, then deletes it: its page is another one.
  await inMainWindow(() => mockInvoke("rename_path", { from: "Notes/Plan.md", to: "Notes/Roadmap.md" }));
  act(() => emit("note-window-moved", ["Notes/Plan.md", "Notes/Roadmap.md"]));
  await waitFor(() => expect(screen.getByRole("banner").textContent).toBe("Roadmap"));
  expect((await text()).value).toBe("the plan");

  await inMainWindow(() => mockInvoke("delete_path", { path: "Notes/Roadmap.md" }));
  act(() => emit("vault-changed", { paths: ["Notes/Roadmap.md"], root_missing: false }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(true));
});

test("says so when the vault folder is away, and when there is no note to show", async () => {
  const close = vi.spyOn(api, "closeNoteWindow").mockResolvedValue(undefined);
  at("/?window=note");
  render(<NoteWindow />);
  expect(await screen.findByText("There is no note to show in this window.")).toBeTruthy();
  expect(screen.getByRole("banner").textContent).toBe("Mosaic");
  fireEvent.click(screen.getByRole("button", { name: "Close window" }));
  expect(close).toHaveBeenCalledWith(false);
  act(() => useVault.setState({ offline: true }));
  expect(screen.getByRole("alert").textContent).toContain("The vault folder is unavailable");
});

test("a file that is gone when the window opens offers to close the window", async () => {
  at("/?window=note&path=Notes%2FGone.md");
  render(<NoteWindow />);
  expect(await screen.findByText("This file no longer exists.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Close window" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close tab" })).toBeNull();
});

test("follows the theme chosen in the main window", async () => {
  render(<NoteWindow />);
  await text();
  const stored = JSON.parse(localStorage.getItem("mosaic:settings") ?? "{}");
  localStorage.setItem("mosaic:settings", JSON.stringify({ ...stored, theme: "dark", noteSize: 19 }));
  act(() => void window.dispatchEvent(new StorageEvent("storage", { key: "mosaic:settings" })));
  expect(useSettings.getState().theme).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.style.getPropertyValue("--note-size")).toBe("19px");
  act(() => useSettings.getState().reset());
});
