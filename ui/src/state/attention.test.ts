// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { TesseraStatus } from "../ipc/types";
import { startAttention, useAttention } from "./attention";
import { useVault } from "./vault";

const status: TesseraStatus = { paused: false, max_chain_depth: 3, agents: [], runs: [] };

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
