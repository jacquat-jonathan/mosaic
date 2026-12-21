// @vitest-environment jsdom
// Two windows on one file. Each window of the app is a web view with its own stores, so each has its
// own buffer of a file both show; they share nothing but the vault. This loads the stores twice
// (two "windows") over one mock vault and checks the rule that keeps that safe: every save names
// the version it was made on, so the second buffer to save gets a conflict instead of overwriting
// the first, and a buffer without unsaved changes takes what is on disk.
import { afterEach, beforeEach, expect, test, vi } from "vitest";

type Api = typeof import("../ipc/api");
type Stores = {
  useWorkspace: typeof import("./workspace")["useWorkspace"];
  useVault: typeof import("./vault")["useVault"];
};

const PATH = "Shared.md";

let apiModule: Api;
let mock: typeof import("../ipc/mock");
let first: Stores;
let second: Stores;

/** A window's stores: loaded apart from every other window's, over the vault they all share. */
async function openWindow(): Promise<Stores> {
  vi.resetModules();
  vi.doMock("../ipc/api", () => apiModule);
  const [{ useWorkspace }, { useVault }] = await Promise.all([import("./workspace"), import("./vault")]);
  const vault = await apiModule.api.currentVault();
  useVault.setState({ vault });
  await useWorkspace.getState().open(PATH);
  return { useWorkspace, useVault };
}

const buffer = (window: Stores) => window.useWorkspace.getState().buffers[PATH];
const onDisk = async () => (await apiModule.api.read(PATH)).content;

beforeEach(async () => {
  vi.resetModules();
  apiModule = await import("../ipc/api");
  mock = await import("../ipc/mock");
  mock.resetMock();
  await apiModule.api.openVault("/mock/vault");
  await apiModule.api.create(PATH, "as both windows read it");
  first = await openWindow();
  second = await openWindow();
});
afterEach(() => {
  vi.doUnmock("../ipc/api");
  vi.resetModules();
});

test("each window has its own buffer of the file", async () => {
  expect(first.useWorkspace).not.toBe(second.useWorkspace);
  first.useWorkspace.getState().edit(PATH, "typed in the first window");
  expect(buffer(first)).toMatchObject({ content: "typed in the first window", dirty: true });
  expect(buffer(second)).toMatchObject({ content: "as both windows read it", dirty: false });
});

test("the second window to save gets a conflict instead of overwriting the first", async () => {
  first.useWorkspace.getState().edit(PATH, "typed in the first window");
  second.useWorkspace.getState().edit(PATH, "typed in the second window");
  await first.useWorkspace.getState().save(PATH);
  expect(buffer(first)).toMatchObject({ dirty: false, conflict: null });
  expect(await onDisk()).toBe("typed in the first window");

  await second.useWorkspace.getState().save(PATH);
  // Nothing was written: the disk has the first window's text, the second keeps its own and says so.
  expect(await onDisk()).toBe("typed in the first window");
  expect(buffer(second)).toMatchObject({
    content: "typed in the second window",
    dirty: true,
    conflict: { diskHash: buffer(first).baseHash },
  });
  // While the conflict stands, neither a save nor closing the window's saves writes over the file.
  await second.useWorkspace.getState().save(PATH);
  expect(await second.useWorkspace.getState().flushAll()).toEqual([PATH]);
  expect(await onDisk()).toBe("typed in the first window");
});

test("a window without unsaved changes takes what the other one saved", async () => {
  first.useWorkspace.getState().edit(PATH, "typed in the first window");
  await first.useWorkspace.getState().save(PATH);
  // What the vault-changed notification does in the second window (sync.ts).
  await second.useWorkspace.getState().externalChange(PATH);
  expect(buffer(second)).toMatchObject({ content: "typed in the first window", dirty: false, conflict: null });
  // Based on the new version, its own save goes through, and the first window follows in turn.
  second.useWorkspace.getState().edit(PATH, "then typed in the second window");
  await second.useWorkspace.getState().save(PATH);
  expect(await onDisk()).toBe("then typed in the second window");
  await first.useWorkspace.getState().externalChange(PATH);
  expect(buffer(first)).toMatchObject({ content: "then typed in the second window", dirty: false });
});

test("a window with unsaved changes shows the conflict when the other one saves", async () => {
  first.useWorkspace.getState().edit(PATH, "unsaved in the first window");
  second.useWorkspace.getState().edit(PATH, "saved by the second window");
  await second.useWorkspace.getState().save(PATH);
  await first.useWorkspace.getState().externalChange(PATH);
  expect(buffer(first)).toMatchObject({
    content: "unsaved in the first window",
    dirty: true,
    conflict: { diskHash: buffer(second).baseHash },
  });
  await first.useWorkspace.getState().save(PATH);
  expect(await onDisk()).toBe("saved by the second window");
  // The person chooses in the Conflict bar; keeping theirs is then a save on the version they saw.
  await first.useWorkspace.getState().keepMine(PATH);
  expect(await onDisk()).toBe("unsaved in the first window");
  expect(buffer(first)).toMatchObject({ dirty: false, conflict: null });
});
