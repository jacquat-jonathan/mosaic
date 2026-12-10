// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { useVault } from "../state/vault";
import { WorkspaceNotices } from "./WorkspaceNotices";
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
test("workspace reconnection serializes and keeps the preserving-workspace option explicit", async () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" }, offline: true, unfinishedRenames: [] });
  let finish!: () => void;
  const open = vi.spyOn(useVault.getState(), "openVault").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(<WorkspaceNotices />);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  fireEvent.click(screen.getByRole("button", { name: "Reconnecting…" }));
  expect(open).toHaveBeenCalledExactlyOnceWith("/vault", { preserveWorkspace: true });
  expect(screen.getByRole("button", { name: "Reconnecting…" })).toHaveProperty("disabled", true);
  await act(async () => {
    useVault.setState({ offline: false });
    finish();
  });
  expect(screen.queryByRole("region")).toBeNull();
});

test("asks for this Mac's folder rules for AI until they are kept or set", async () => {
  const { api } = await import("../ipc/api");
  const { useUi } = await import("../state/ui");
  useVault.setState({
    vault: { root: "/vault", name: "Vault", rules_unconfirmed: true },
    offline: false,
    unfinishedRenames: [],
  });
  const rules = [{ path: "Private", access: "hidden" as const }];
  vi.spyOn(api, "agentRules").mockResolvedValue(rules);
  const set = vi.spyOn(api, "setAgentRules").mockResolvedValue(null);
  const settings = vi.spyOn(useUi.getState(), "openSettings").mockImplementation(() => {});
  render(<WorkspaceNotices />);
  expect(screen.getByRole("alert").textContent).toContain("no folder rules for AI on this Mac");
  fireEvent.click(screen.getByRole("button", { name: "Review folder rules…" }));
  expect(settings).toHaveBeenCalledWith("ai");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Keep current rules" }));
  });
  expect(set).toHaveBeenCalledWith(rules);
  expect(useVault.getState().vault?.rules_unconfirmed).toBeNull();
  expect(screen.queryByRole("region")).toBeNull();
});

test("says AI apps are paused while a ruled folder is missing", async () => {
  const { api } = await import("../ipc/api");
  const { useUi } = await import("../state/ui");
  const entry = (path: string) => ({ path, name: path, is_dir: true, kind: null, size: 0, mtime: 1 });
  useVault.setState({
    vault: { root: "/vault", name: "Vault" },
    offline: false,
    unfinishedRenames: [],
    entries: [entry("Notes"), entry("Secret")],
    hiddenEntries: [],
  });
  const rules = vi.spyOn(api, "agentRules").mockResolvedValue([
    { path: "private", access: "hidden" },
    { path: "notes", access: "read-only" },
  ]);
  const settings = vi.spyOn(useUi.getState(), "openSettings").mockImplementation(() => {});
  render(<WorkspaceNotices />);
  expect((await screen.findByRole("alert")).textContent).toContain("A folder with a rule for AI is missing: private");
  fireEvent.click(screen.getByRole("button", { name: "Fix folder rules…" }));
  expect(settings).toHaveBeenCalledWith("ai");
  // Pointed at where it went: the notice goes away.
  rules.mockResolvedValue([{ path: "Secret", access: "hidden" }]);
  await act(async () => {
    window.dispatchEvent(new Event("mosaic-agent-rules-changed"));
  });
  expect(screen.queryByRole("region")).toBeNull();
});
