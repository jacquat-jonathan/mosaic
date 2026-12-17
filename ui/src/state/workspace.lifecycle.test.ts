// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "./workspace";
import type { Buffer } from "./buffers";
import { useVault, resetVaultForTests } from "./vault";
import { api } from "../ipc/api";
import { resetLayoutForTests } from "./layout";
import { resetBuffersForTests } from "./buffers";
const ws = () => useWorkspace.getState();
const buffer: Buffer = {
  path: "Same.md",
  kind: "markdown",
  content: "current draft",
  baseHash: "current",
  dirty: true,
  conflict: null,
  deleted: false,
  error: null,
  version: 1,
};
function selectRoot(root: string) {
  useVault.setState({ vault: { ...useVault.getState().vault!, root } });
}
beforeEach(async () => {
  resetVaultForTests();
  resetLayoutForTests();
  resetBuffersForTests();
  localStorage.clear();
  selectRoot("/old");
  await ws().restoreLayout("/old");
});
afterEach(() => {
  vi.restoreAllMocks();
});
test("a read from a previous workspace cannot replace a new same-path draft", async () => {
  let resolve!: (value: Awaited<ReturnType<typeof api.read>>) => void;
  vi.spyOn(api, "read").mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = ws().ensure("Same.md");
  await ws().restoreLayout("/old");
  useWorkspace.setState({ buffers: { "Same.md": buffer } });
  resolve({ ...buffer, hash: "old", content: "stale disk", size: 10, mtime: 1 } as Awaited<
    ReturnType<typeof api.read>
  >);
  await pending;
  expect(ws().buffers["Same.md"]).toBe(buffer);
});
test("a late save acknowledgement cannot clean a new vault's draft", async () => {
  useWorkspace.setState({ buffers: { "Same.md": { ...buffer, content: "old draft" } } });
  let resolve!: (value: Awaited<ReturnType<typeof api.write>>) => void;
  const write = vi.spyOn(api, "write").mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = ws().save("Same.md");
  expect(write).toHaveBeenCalledWith("Same.md", "old draft", "current", "");
  selectRoot("/new");
  await ws().restoreLayout("/new");
  useWorkspace.setState({ buffers: { "Same.md": buffer } });
  resolve({ path: "Same.md", hash: "old saved hash" } as Awaited<ReturnType<typeof api.write>>);
  await pending;
  expect(ws().buffers["Same.md"]).toBe(buffer);
});
test("external-change reads cannot create a conflict in another vault", async () => {
  useWorkspace.setState({ buffers: { "Same.md": buffer } });
  let resolve!: (value: Awaited<ReturnType<typeof api.read>>) => void;
  vi.spyOn(api, "read").mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = ws().externalChange("Same.md");
  selectRoot("/new");
  await ws().restoreLayout("/new");
  useWorkspace.setState({ buffers: { "Same.md": buffer } });
  resolve({ ...buffer, hash: "stale", content: "old vault disk", size: 10, mtime: 1 } as Awaited<
    ReturnType<typeof api.read>
  >);
  await pending;
  expect(ws().buffers["Same.md"]).toBe(buffer);
});

test("same-root reactivation invalidates an in-flight save before layout restoration", async () => {
  useWorkspace.setState({ buffers: { "Same.md": { ...buffer, content: "old draft" } } });
  let resolve!: (value: Awaited<ReturnType<typeof api.write>>) => void;
  const write = vi.spyOn(api, "write").mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const pending = ws().save("Same.md");
  expect(write).toHaveBeenCalledWith("Same.md", "old draft", "current", "");
  selectRoot("/old");
  useWorkspace.setState({ buffers: { "Same.md": buffer } });
  resolve({ path: "Same.md", hash: "stale acknowledgement" } as Awaited<ReturnType<typeof api.write>>);
  await pending;
  expect(ws().buffers["Same.md"]).toBe(buffer);
});

test("only the person's saves of a changed workflow definition allow it to run on its own", async () => {
  const approve = vi.spyOn(api, "tesseraApprove").mockResolvedValue(null);
  const write = vi.spyOn(api, "write");
  const draft = { ...buffer, path: "Agents/W.md", content: "---\nschedule: daily 08:00\n---\nGo." };
  // Changed and saved: approved with the hash of what was written.
  write.mockResolvedValueOnce({ path: "Agents/W.md", hash: "written", review: null });
  useWorkspace.setState({ buffers: { "Agents/W.md": draft } });
  await ws().save("Agents/W.md");
  expect(approve).toHaveBeenCalledWith([{ path: "Agents/W.md", hash: "written" }], "");
  approve.mockClear();
  // Saved back unchanged (same hash as loaded): nothing approved.
  write.mockResolvedValueOnce({ path: "Agents/W.md", hash: "current", review: null });
  useWorkspace.setState({ buffers: { "Agents/W.md": draft } });
  await ws().save("Agents/W.md");
  expect(approve).not.toHaveBeenCalled();
  // Reloaded from disk after another change (not dirty): not saved, not approved.
  useWorkspace.setState({ buffers: { "Agents/W.md": { ...draft, dirty: false } } });
  await ws().save("Agents/W.md");
  expect(approve).not.toHaveBeenCalled();
  // Outside the agents folder: not a workflow.
  write.mockResolvedValueOnce({ path: "Notes/N.md", hash: "written", review: null });
  useWorkspace.setState({ buffers: { "Notes/N.md": { ...draft, path: "Notes/N.md" } } });
  await ws().save("Notes/N.md");
  expect(approve).not.toHaveBeenCalled();
});
