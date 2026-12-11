// @vitest-environment jsdom
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { navigatesHistory, useShortcuts } from "./shortcuts";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const press = (target: EventTarget, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(event);
  return event;
};

test("Backspace outside text never takes the window back in its history", () => {
  renderHook(() => useShortcuts());
  // Nothing focused (the body), or a button: WebKit would go back (Shift: forward).
  expect(press(document.body).defaultPrevented).toBe(true);
  expect(press(document.body, { shiftKey: true }).defaultPrevented).toBe(true);
  const button = document.createElement("button");
  document.body.append(button);
  expect(press(button).defaultPrevented).toBe(true);
  // Where text is edited, Backspace deletes as usual.
  for (const html of [
    "<input>",
    "<textarea></textarea>",
    "<select></select>",
    '<div contenteditable="true"><p>x</p></div>',
  ]) {
    const host = document.createElement("div");
    host.innerHTML = html;
    document.body.append(host);
    const target = host.querySelector("p") ?? host.firstElementChild!;
    expect(press(target).defaultPrevented).toBe(false);
  }
  // ⌘⌫ and other shortcuts are left to their handlers.
  expect(navigatesHistory(new KeyboardEvent("keydown", { key: "Backspace", metaKey: true }))).toBe(false);
  expect(navigatesHistory(new KeyboardEvent("keydown", { key: "Delete" }))).toBe(false);
});
