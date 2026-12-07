// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { captureAccelerator, startCaptureShortcut } from "./captureShortcut";
import { DEFAULT_PREFS, useSettings } from "./state/settings";
import { useVault } from "./state/vault";

afterEach(() => {
  useSettings.setState({ shortcuts: DEFAULT_PREFS.shortcuts });
  useVault.setState({ error: null });
});

it("hands the system ⇧⌘Space by default, and what Settings › Shortcuts picks after", async () => {
  expect(captureAccelerator()).toBe("Shift+Cmd+Space");
  const send = vi.fn().mockResolvedValue(null);
  const stop = startCaptureShortcut(send);
  expect(send).toHaveBeenLastCalledWith("Shift+Cmd+Space");
  useSettings.setState({ shortcuts: { "quick-capture": { code: "KeyJ", meta: true, alt: true } } });
  expect(send).toHaveBeenLastCalledWith("Alt+Cmd+KeyJ");
  useSettings.setState({ shortcuts: { "quick-capture": null } });
  expect(send).toHaveBeenLastCalledWith(null);
  const calls = send.mock.calls.length;
  useSettings.setState({ theme: "dark" });
  expect(send).toHaveBeenCalledTimes(calls); // unchanged: not sent again
  stop();
});

it("says once when the system refuses the shortcut", async () => {
  const send = vi.fn().mockRejectedValue({ code: "invalid", message: "taken by another app" });
  const stop = startCaptureShortcut(send);
  await vi.waitFor(() => expect(useVault.getState().error).toBe("taken by another app"));
  stop();
});
