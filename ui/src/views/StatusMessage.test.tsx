// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { StatusMessage } from "./StatusMessage";

const show = (text: string, run?: () => void, tone: "info" | "error" = "info") =>
  act(() => useUi.getState().showMessage({ text, tone, action: run && { label: "View run", run } }));
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
const region = () => screen.getByRole("status");

beforeEach(() => {
  vi.useFakeTimers();
  useVault.setState({ vault: { root: "/a", name: "A" } });
  useUi.setState({ message: null });
  render(
    <>
      <button type="button">Source</button>
      <StatusMessage />
    </>,
  );
  screen.getByRole("button", { name: "Source" }).focus();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test("is announced by a live region that was already there, without moving focus", () => {
  const live = region();
  expect(live.textContent).toBe("");
  show("Extract tasks is running", vi.fn());
  expect(region()).toBe(live);
  expect(live.textContent).toBe("Extract tasks is running");
  // Only the text is announced, not the buttons.
  expect(live.querySelector("button")).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Source" }));
  show("It failed", vi.fn(), "error");
  expect(region().textContent).toBe("It failed");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Source" }));
});

test("the same text again is a new announcement", () => {
  show("Extract tasks is waiting");
  const first = region().firstChild;
  show("Extract tasks is waiting");
  expect(region().firstChild).not.toBe(first);
});

test("closes after 8 seconds, counted again for a new message", () => {
  show("First");
  wait(7999);
  expect(region().textContent).toBe("First");
  show("Second");
  wait(7999);
  expect(region().textContent).toBe("Second");
  wait(1);
  expect(region().textContent).toBe("");
  expect(useUi.getState().message).toBeNull();
});

test("stays while hovered or focused", () => {
  show("Running", vi.fn());
  const action = screen.getByRole("button", { name: "View run" });
  fireEvent.mouseEnter(region().parentElement!.parentElement!);
  wait(20_000);
  act(() => action.focus());
  fireEvent.mouseLeave(region().parentElement!.parentElement!);
  wait(20_000);
  expect(region().textContent).toBe("Running");
  act(() => screen.getByRole("button", { name: "Source" }).focus());
  wait(8000);
  expect(region().textContent).toBe("");
});

test("closes even if a focused button goes away with the message it belonged to", () => {
  show("Running", vi.fn());
  act(() => screen.getByRole("button", { name: "View run" }).focus());
  show("No action");
  wait(8000);
  expect(region().textContent).toBe("");
});

test("closes before its action runs, so the action can show another message", () => {
  const run = vi.fn(() => useUi.getState().showMessage({ text: "Next", tone: "info" }));
  show("Running", run);
  fireEvent.click(screen.getByRole("button", { name: "View run" }));
  expect(run).toHaveBeenCalledOnce();
  expect(region().textContent).toBe("Next");
  expect(screen.queryByRole("button", { name: "View run" })).toBeNull();
});

test("dismissing gives focus back to where it was", () => {
  show("Running");
  const dismiss = screen.getByRole("button", { name: "Dismiss message" });
  act(() => dismiss.focus());
  fireEvent.click(dismiss);
  expect(region().textContent).toBe("");
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Source" }));
});

test("a message doesn't follow the person into another vault", () => {
  show("Running", vi.fn());
  act(() => useVault.setState({ vault: { root: "/b", name: "B" } }));
  expect(useUi.getState().message).toBeNull();
});
