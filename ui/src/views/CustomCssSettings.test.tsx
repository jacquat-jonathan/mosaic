// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CUSTOM_CSS_MAX_BYTES, resetCustomCss } from "../customCss";
import { useSettings } from "../state/settings";
import { CUSTOM_CSS_DEBOUNCE_MS, CustomCssSettings } from "./CustomCssSettings";

const editor = () => screen.getByRole("textbox", { name: "Stylesheet" });
const toggle = () => screen.getByRole("switch", { name: "Use custom CSS" });
const type = (text: string) => fireEvent.change(editor(), { target: { value: text } });

beforeEach(() => {
  vi.useFakeTimers();
  resetCustomCss();
  document.adoptedStyleSheets = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSettings.getState().set("customCss", "");
  useSettings.getState().set("customCssEnabled", true);
});

test("edits are saved and applied once typing pauses", () => {
  render(<CustomCssSettings />);
  type("a { color: red; }");
  expect(useSettings.getState().customCss).toBe("");
  act(() => vi.advanceTimersByTime(CUSTOM_CSS_DEBOUNCE_MS));
  expect(useSettings.getState().customCss).toBe("a { color: red; }");
  expect(document.adoptedStyleSheets).toHaveLength(1);
});

test("leaving Settings mid-pause still saves the edit", () => {
  const { unmount } = render(<CustomCssSettings />);
  type("b { color: blue; }");
  unmount();
  expect(useSettings.getState().customCss).toBe("b { color: blue; }");
});

test("the switch turns it off and on without touching the text", () => {
  useSettings.getState().set("customCss", "a { color: red; }");
  render(<CustomCssSettings />);
  expect(editor()).toHaveProperty("value", "a { color: red; }");
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  fireEvent.click(toggle());
  expect(useSettings.getState().customCssEnabled).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.adoptedStyleSheets).toHaveLength(0);
  expect(editor()).toHaveProperty("value", "a { color: red; }");
});

test("shows how many declarations the filter removed, and the error when not applied", () => {
  render(<CustomCssSettings />);
  type("a { color: red; background: url(https://example.com/x.png); }");
  act(() => vi.advanceTimersByTime(CUSTOM_CSS_DEBOUNCE_MS));
  expect(screen.getByRole("status").textContent).toContain("1 declaration that would load a file was removed");

  type('a[title="url(https://example.com)"] { color: red; }');
  act(() => vi.advanceTimersByTime(CUSTOM_CSS_DEBOUNCE_MS));
  expect(screen.getByRole("alert").textContent).toContain("isn't applied");
});

test("text over the cap is kept in the editor but not saved", () => {
  useSettings.getState().set("customCss", "a { color: red; }");
  render(<CustomCssSettings />);
  type("x".repeat(CUSTOM_CSS_MAX_BYTES + 1));
  act(() => vi.advanceTimersByTime(CUSTOM_CSS_DEBOUNCE_MS));
  expect(useSettings.getState().customCss).toBe("a { color: red; }");
  expect(editor().getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByText(/Longer than 200 KB/)).toBeTruthy();
});

test("the size hint counts bytes, then kilobytes with one decimal", () => {
  useSettings.getState().set("customCss", "a");
  const { unmount } = render(<CustomCssSettings />);
  expect(screen.getByText("1 byte of 200 KB")).toBeTruthy();
  unmount();
  useSettings.getState().set("customCss", "x".repeat(1536));
  render(<CustomCssSettings />);
  expect(screen.getByText("1.5 KB of 200 KB")).toBeTruthy();
});

test("a change made elsewhere shows in the editor", () => {
  render(<CustomCssSettings />);
  act(() => useSettings.getState().set("customCss", "c { color: green; }"));
  expect(editor()).toHaveProperty("value", "c { color: green; }");
});
