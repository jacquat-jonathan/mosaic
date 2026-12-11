// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { UpdateStatus } from "../ipc/types";
import { registerDraft } from "../state/drafts";
import { useUpdateFlow } from "../state/updates";
import { useWorkspace } from "../state/workspace";
import { AboutSettings } from "./AboutSettings";

const status: UpdateStatus = {
  version: "0.1.0",
  commit: "commit",
  app_path: "/Applications/Mosaic.app",
  running: false,
  ready_to_install: false,
  last_install_error: null,
  location_problem: null,
};
beforeEach(() => {
  useUpdateFlow.setState({ log: [], phase: "idle", error: null, check: null, checking: false, checkError: null });
  useWorkspace.setState({ buffers: {} });
  vi.spyOn(api, "updateStatus").mockResolvedValue(status);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("status and check failures are announced and can be retried", async () => {
  const user = userEvent.setup();
  vi.mocked(api.updateStatus).mockRejectedValueOnce(new Error("Status unavailable"));
  vi.spyOn(api, "checkUpdates")
    .mockRejectedValueOnce(new Error("Check unavailable"))
    .mockResolvedValue({ latest_version: null, releases: [], update_available: false });
  render(<AboutSettings />);
  await user.click(await screen.findByRole("button", { name: "Retry update status" }));
  const check = await screen.findByRole("button", { name: "Check for updates" });
  await user.click(check);
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Check unavailable");
  expect(screen.getByRole("button", { name: "Download update" })).toHaveProperty("disabled", true);
  await user.click(check);
  await screen.findByText("No complete signed downloadable release is available yet.");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("an update across several versions lists every skipped version, newest first", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "checkUpdates").mockResolvedValue({
    latest_version: "0.4.0",
    update_available: true,
    releases: [
      { version: "0.4.0", date: "2026-10-04", notes: ["Four note"] },
      { version: "0.3.0", date: "2026-10-03", notes: ["Three note"] },
      { version: "0.2.0", date: "2026-10-02", notes: ["Two note"] },
    ],
  });
  render(<AboutSettings />);
  await user.click(await screen.findByRole("button", { name: "Check for updates" }));
  await screen.findByText("Four note");
  expect(screen.getByText("Three note")).toBeTruthy();
  expect(screen.getByText("Two note")).toBeTruthy();
  const headings = screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent?.split(" ")[0]);
  expect(headings).toEqual(["0.4.0", "0.3.0", "0.2.0"]);
});

test("restart waits for draft decisions and cannot be started twice", async () => {
  const user = userEvent.setup();
  vi.mocked(api.updateStatus).mockResolvedValue({ ...status, ready_to_install: true });
  const finish = vi.spyOn(api, "finishUpdate").mockResolvedValue(null);
  let decide!: (accepted: boolean) => void;
  const guard = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        decide = resolve;
      }),
  );
  const unregister = registerDraft("mosaic:test-update-draft", guard);
  try {
    render(<AboutSettings />);
    await user.click(await screen.findByRole("button", { name: "Restart to finish" }));
    const preparing = screen.getByRole("button", { name: "Preparing restart…" });
    expect(preparing).toHaveProperty("disabled", true);
    await user.click(preparing);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
    await act(async () => decide(false));
    expect(await screen.findByRole("button", { name: "Restart to finish" })).toHaveProperty("disabled", false);
    expect(finish).not.toHaveBeenCalled();
  } finally {
    unregister();
  }
});

test("failed installation keeps the ready state and offers a retry", async () => {
  const user = userEvent.setup();
  vi.mocked(api.updateStatus).mockResolvedValue({ ...status, ready_to_install: true });
  const finish = vi
    .spyOn(api, "finishUpdate")
    .mockRejectedValueOnce(new Error("Install refused"))
    .mockResolvedValue(null);
  render(<AboutSettings />);
  await user.click(await screen.findByRole("button", { name: "Restart to finish" }));
  expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Install refused");
  expect(useUpdateFlow.getState().phase).toBe("built");
  await user.click(screen.getByRole("button", { name: "Restart to finish" }));
  expect(finish).toHaveBeenCalledTimes(2);
});

test("a stale install failure can be dismissed", async () => {
  const user = userEvent.setup();
  vi.mocked(api.updateStatus).mockResolvedValue({ ...status, last_install_error: "Couldn't install (x)." });
  const dismiss = vi.spyOn(api, "dismissInstallError").mockResolvedValue(null);
  render(<AboutSettings />);
  await screen.findByText(/Couldn't install \(x\)\./);
  await user.click(screen.getByRole("button", { name: "Dismiss" }));
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/Couldn't install \(x\)\./)).toBeNull();
});

test("an app that can't update where it is says so before downloading", async () => {
  const user = userEvent.setup();
  vi.mocked(api.updateStatus).mockResolvedValue({
    ...status,
    app_path: "/Volumes/Mosaic/Mosaic.app",
    location_problem: "Mosaic is running from the disk image.",
  });
  vi.spyOn(api, "checkUpdates").mockResolvedValue({ latest_version: "0.2.0", releases: [], update_available: true });
  const start = vi.spyOn(api, "startUpdate").mockResolvedValue(null);
  render(<AboutSettings />);
  await screen.findByText("Mosaic is running from the disk image.");
  await user.click(screen.getByRole("button", { name: "Check for updates" }));
  await screen.findByText("Mosaic 0.2.0 is available");
  expect(screen.getByRole("button", { name: "Download update" })).toHaveProperty("disabled", true);
  expect(start).not.toHaveBeenCalled();
});
