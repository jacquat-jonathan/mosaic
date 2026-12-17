// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { TesseraStatus } from "../ipc/types";
import { resetAttentionForTests, startAttention, useAttention } from "./attention";
import { useVault } from "./vault";

const status: TesseraStatus = { paused: false, max_chain_depth: 3, agents: [], runs: [] };

beforeEach(() => resetAttentionForTests());
afterEach(() => vi.restoreAllMocks());

test("a burst of changes costs one refresh more, and Claude Code is checked only on start and focus", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  let release!: () => void;
  const tessera = vi
    .spyOn(api, "tesseraStatus")
    .mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve(status))))
    .mockResolvedValue(status);
  vi.spyOn(api, "agents").mockResolvedValue([]);
  const claude = vi.spyOn(api, "chatCheck").mockResolvedValue({ path: "/bin/claude", version: "1" });
  const stop = startAttention("/vault");
  // Twenty run changes while the first refresh is still loading.
  const burst = Array.from({ length: 20 }, () => useAttention.getState().refresh());
  release();
  await Promise.all(burst);
  expect(tessera).toHaveBeenCalledTimes(2);
  expect(claude).toHaveBeenCalledTimes(1);
  expect(useAttention.getState().disconnected).toBe(false);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(claude).toHaveBeenCalledTimes(2));
  stop();
});

const run = (id: number, extra: Partial<TesseraStatus["runs"][number]> = {}): TesseraStatus["runs"][number] => ({
  id,
  agent: "plan",
  title: "Plan",
  started: id,
  finished: id + 1,
  late: false,
  status: "done",
  answer: `Answer ${id}`,
  error: null,
  proposals: 0,
  ...extra,
});

test("results are unread until read; the first load marks earlier ones read, and reading is remembered", async () => {
  localStorage.clear();
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  const tessera = vi.spyOn(api, "tesseraStatus").mockResolvedValue({ ...status, runs: [run(1), run(2)] });
  vi.spyOn(api, "agents").mockResolvedValue([]);
  vi.spyOn(api, "chatCheck").mockResolvedValue({ path: "/bin/claude", version: "1" });
  let stop = startAttention("/vault");
  await vi.waitFor(() => expect(useAttention.getState().status).not.toBeNull());
  expect(useAttention.getState().unreadResultIds).toEqual([]);
  // New runs: one with a reply, one that wrote a note, one waiting for review, one with nothing, one running.
  tessera.mockResolvedValue({
    ...status,
    runs: [
      run(1),
      run(2),
      run(3),
      run(4, { answer: "", changed_paths: ["Daily/2026-12-15.md"] }),
      run(5, { answer: "", proposal_ids: [9] }),
      run(6, { answer: "  " }),
      run(7, { status: "running", finished: null }),
      run(8, { status: "failed", answer: "", error: "Boom" }),
    ],
  });
  await useAttention.getState().refresh();
  expect(useAttention.getState().unreadResultIds).toEqual([3, 4, 5, 8]);
  useAttention.getState().markResultsRead([3, 6, 99]);
  expect(useAttention.getState().unreadResultIds).toEqual([4, 5, 8]);
  stop();
  // Another session of the same vault remembers what was read.
  stop = startAttention("/vault");
  await vi.waitFor(() => expect(useAttention.getState().status).not.toBeNull());
  expect(useAttention.getState().unreadResultIds).toEqual([4, 5, 8]);
  stop();
});
