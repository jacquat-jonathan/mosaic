// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { DEFAULT_PREFS, useSettings } from "./settings";
import {
  checkForUpdates,
  dismissUpdatePrompt,
  downloadUpdate,
  restartToUpdate,
  skipUpdate,
  startAutomaticUpdates,
  useUpdateFlow,
} from "./updates";

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.useFakeTimers();
  useSettings.setState({ ...DEFAULT_PREFS });
  useUpdateFlow.setState({
    phase: "idle",
    check: null,
    checking: false,
    checkError: null,
    error: null,
    log: [],
    prompt: false,
  });
  vi.spyOn(api, "updateStatus").mockResolvedValue({
    version: "0.27.0",
    commit: "",
    app_path: "/Applications/Mosaic.app",
    running: false,
    ready_to_install: false,
    last_install_error: null,
    location_problem: null,
  });
  vi.spyOn(api, "checkUpdates").mockResolvedValue({ update_available: true, latest_version: "0.28.0", releases: [] });
  vi.spyOn(api, "startUpdate").mockResolvedValue(null);
  vi.spyOn(api, "finishUpdate").mockResolvedValue(null);
});
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("checks at launch and daily, downloading only with explicit opt-in and never installing", async () => {
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.checkUpdates).toHaveBeenCalledTimes(1);
  expect(api.startUpdate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(23 * 60 * 60 * 1000);
  expect(api.checkUpdates).toHaveBeenCalledTimes(1);
  useSettings.setState({ autoDownloadUpdates: true });
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  expect(api.checkUpdates).toHaveBeenCalledTimes(2);
  expect(api.startUpdate).toHaveBeenCalledTimes(1);
  expect(api.finishUpdate).not.toHaveBeenCalled();
});

test("disabled checks and development builds make no update requests", async () => {
  useSettings.setState({ autoCheckUpdates: false });
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.updateStatus).not.toHaveBeenCalled();
  vi.mocked(api.updateStatus).mockResolvedValue({
    version: "dev",
    commit: "",
    app_path: null,
    running: false,
    ready_to_install: false,
    last_install_error: null,
    location_problem: null,
  });
  useSettings.setState({ autoCheckUpdates: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(api.checkUpdates).not.toHaveBeenCalled();
});

test("disabling or stopping during a check prevents background downloading", async () => {
  let finish!: (value: Awaited<ReturnType<typeof api.checkUpdates>>) => void;
  vi.mocked(api.checkUpdates).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  useSettings.setState({ autoDownloadUpdates: true });
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  const manual = checkForUpdates();
  expect(api.checkUpdates).toHaveBeenCalledTimes(1);
  useSettings.setState({ autoCheckUpdates: false });
  stop();
  finish({ update_available: true, latest_version: "0.28.0", releases: [] });
  await manual;
  await vi.advanceTimersByTimeAsync(0);
  expect(api.startUpdate).not.toHaveBeenCalled();
});

test("failed checks are visible and retryable without duplicate requests", async () => {
  vi.mocked(api.checkUpdates).mockRejectedValueOnce(new Error("Offline"));
  await checkForUpdates();
  expect(useUpdateFlow.getState().checkError).toBe("Offline");
  await checkForUpdates();
  expect(useUpdateFlow.getState().checkError).toBeNull();
  expect(useUpdateFlow.getState().check?.update_available).toBe(true);
});

const found = (version: string) => ({ update_available: true, latest_version: version, releases: [] });

test("an automatic check that finds a release opens the launch prompt once per version", async () => {
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.1.0"));
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(useUpdateFlow.getState().prompt).toBe(true);
  dismissUpdatePrompt();
  await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
  expect(api.checkUpdates).toHaveBeenCalledTimes(2);
  expect(useUpdateFlow.getState().prompt).toBe(false);
});

test("a skipped version stays quiet but a newer one prompts again", async () => {
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.2.0"));
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  skipUpdate();
  expect(useSettings.getState().skippedUpdateVersion).toBe("1.2.0");
  expect(useUpdateFlow.getState().prompt).toBe(false);
  stop();
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(useUpdateFlow.getState().prompt).toBe(false);
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.3.0"));
  stop();
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(useUpdateFlow.getState().prompt).toBe(true);
});

test("manual checks and up-to-date results never open the launch prompt", async () => {
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.4.0"));
  await checkForUpdates();
  expect(useUpdateFlow.getState().prompt).toBe(false);
  vi.mocked(api.checkUpdates).mockResolvedValue({ update_available: false, latest_version: "0.27.0", releases: [] });
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(useUpdateFlow.getState().prompt).toBe(false);
});

test("automatic download leaves a skipped version alone but fetches a newer one", async () => {
  useSettings.setState({ autoDownloadUpdates: true, skippedUpdateVersion: "1.2.0" });
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.2.0"));
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.checkUpdates).toHaveBeenCalledTimes(1);
  expect(api.startUpdate).not.toHaveBeenCalled();
  expect(useUpdateFlow.getState().phase).toBe("idle");
  stop();
  vi.mocked(api.checkUpdates).mockResolvedValue(found("1.3.0"));
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.startUpdate).toHaveBeenCalledTimes(1);
});

test("automatic download waits until the app is somewhere it can update", async () => {
  useSettings.setState({ autoDownloadUpdates: true });
  vi.mocked(api.updateStatus).mockResolvedValue({
    version: "0.27.0",
    commit: "",
    app_path: "/Volumes/Mosaic/Mosaic.app",
    running: false,
    ready_to_install: false,
    last_install_error: null,
    location_problem: "Mosaic is running from the disk image.",
  });
  stop = startAutomaticUpdates();
  await vi.advanceTimersByTimeAsync(0);
  expect(api.checkUpdates).toHaveBeenCalledTimes(1);
  expect(api.startUpdate).not.toHaveBeenCalled();
});

test("a download that can no longer be installed can be downloaded again", async () => {
  useUpdateFlow.setState({ phase: "built" });
  vi.mocked(api.finishUpdate).mockRejectedValue({
    code: "invalid",
    message: "The downloaded update is no longer complete. Download it again.",
  });
  expect(await restartToUpdate()).toMatch(/no longer complete/);
  expect(useUpdateFlow.getState().phase).toBe("failed");
  await downloadUpdate();
  expect(api.startUpdate).toHaveBeenCalledTimes(1);
});

test("a restart refused for another reason keeps the download ready", async () => {
  useUpdateFlow.setState({ phase: "built" });
  vi.mocked(api.updateStatus).mockResolvedValue({
    version: "0.27.0",
    commit: "",
    app_path: "/Applications/Mosaic.app",
    running: false,
    ready_to_install: true,
    last_install_error: null,
    location_problem: null,
  });
  vi.mocked(api.finishUpdate).mockRejectedValue({ code: "invalid", message: "Applications isn't writable." });
  expect(await restartToUpdate()).toMatch(/writable/);
  expect(useUpdateFlow.getState().phase).toBe("built");
});
