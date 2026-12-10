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
