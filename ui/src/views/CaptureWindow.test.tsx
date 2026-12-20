// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { resetMock } from "../ipc/mock";
import { CONFIRM_MS, CaptureWindow } from "./CaptureWindow";

beforeEach(async () => {
  resetMock();
  localStorage.clear();
  await api.openVault("/mock/vault");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const box = () => screen.getByRole("textbox", { name: "Thought to capture" }) as HTMLTextAreaElement;

test("↵ saves to the chosen target, then the window goes away", async () => {
  const hide = vi.spyOn(api, "hideCapture").mockResolvedValue(undefined);
  render(<CaptureWindow />);
  expect(document.activeElement).toBe(box());
  fireEvent.keyDown(box(), { key: "2", code: "Digit2", metaKey: true });
  expect((screen.getByRole("radio", { name: "Inbox" }) as HTMLInputElement).checked).toBe(true);
  expect(localStorage.getItem("mosaic.capture.target")).toBe("inbox");
  fireEvent.change(box(), { target: { value: "read later" } });
  fireEvent.keyDown(box(), { key: "Enter", shiftKey: true });
  expect(hide).not.toHaveBeenCalled();
  fireEvent.keyDown(box(), { key: "Enter" });
  await screen.findByText("Added to Inbox.md.");
  expect((await api.read("Inbox.md")).content).toBe("- read later\n");
  expect(box().value).toBe("");
  await waitFor(() => expect(hide).toHaveBeenCalled(), { timeout: CONFIRM_MS + 500 });
});

test("a failure stays on screen with the text kept; esc closes", async () => {
  const hide = vi.spyOn(api, "hideCapture").mockResolvedValue(undefined);
  await api.setVaultPreferences({ daily_notes_enabled: false });
  render(<CaptureWindow />);
  fireEvent.change(box(), { target: { value: "a thought" } });
  fireEvent.keyDown(box(), { key: "Enter" });
  expect((await screen.findByRole("alert")).textContent).toContain("Daily notes are turned off");
  expect(box().value).toBe("a thought");
  expect(document.activeElement).toBe(box());
  expect(hide).not.toHaveBeenCalled();
  fireEvent.keyDown(box(), { key: "Escape" });
  expect(hide).toHaveBeenCalledTimes(1);
});

test("Board task picks the task placeholder and adds a task", async () => {
  vi.spyOn(api, "hideCapture").mockResolvedValue(undefined);
  render(<CaptureWindow />);
  fireEvent.click(screen.getByRole("radio", { name: "Board task" }));
  expect(box().placeholder).toContain("New task");
  fireEvent.change(box(), { target: { value: "Call Sam" } });
  await act(async () => {
    fireEvent.keyDown(box(), { key: "Enter" });
  });
  await screen.findByText("Added “Call Sam” to the Board.");
});

test("text not captured yet survives the reload a language change makes, and goes once captured", async () => {
  sessionStorage.clear();
  vi.spyOn(api, "hideCapture").mockResolvedValue(undefined);
  render(<CaptureWindow />);
  fireEvent.change(box(), { target: { value: "half a thought" } });
  fireEvent.keyDown(box(), { key: "Escape" });
  // The reload: the page and its state are gone, sessionStorage stays.
  cleanup();
  render(<CaptureWindow />);
  expect(box().value).toBe("half a thought");
  fireEvent.keyDown(box(), { key: "2", code: "Digit2", metaKey: true });
  fireEvent.keyDown(box(), { key: "Enter" });
  await screen.findByText("Added to Inbox.md.");
  await waitFor(() => expect(box().value).toBe(""));
  cleanup();
  render(<CaptureWindow />);
  expect(box().value).toBe("");
});
