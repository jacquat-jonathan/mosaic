// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { formatKeys, reservedBy } from "./commands";
import { useFeedback } from "./feedback/store";
import { runMenuCommand } from "./menu";
import { useShortcuts } from "./shortcuts";
import { useSettings } from "./state/settings";
import { modalOpen, useUi } from "./state/ui";
import { useVault } from "./state/vault";
import { ShortcutsSettings } from "./views/ShortcutsSettings";

const keydown = (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => window.dispatchEvent(event));
  return event;
};

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  useVault.setState({ vault: null });
  useUi.setState({ switcher: false, confirm: null, prompt: null });
  useFeedback.setState({ open: false });
  useSettings.getState().set("shortcuts", {});
});

test("⌘ shortcuts and menu accelerators don't act on the window behind a dialog", () => {
  useVault.setState({ vault: { root: "/vault", name: "Vault" } } as never);
  renderHook(() => useShortcuts());
  void useUi.getState().ask({ title: "Discard?", body: "", confirmLabel: "Discard" });
  expect(modalOpen()).toBe(true);
  expect(keydown({ code: "KeyO", metaKey: true }).defaultPrevented).toBe(false);
  expect(useUi.getState().switcher).toBe(false);
  runMenuCommand("feedback");
  expect(useFeedback.getState().open).toBe(false);
  act(() => useUi.getState().answer(false));

  // Any modal dialog counts, not only confirmations.
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-modal", "true");
  document.body.append(dialog);
  expect(keydown({ code: "KeyO", metaKey: true }).defaultPrevented).toBe(false);
  dialog.remove();

  expect(modalOpen()).toBe(false);
  expect(keydown({ code: "KeyO", metaKey: true }).defaultPrevented).toBe(true);
  expect(useUi.getState().switcher).toBe(true);
  runMenuCommand("feedback");
  expect(useFeedback.getState().open).toBe(true);
});

test("a question asked over another answers the first, so nothing waits forever", async () => {
  const first = useUi.getState().ask({ title: "Discard draft?", body: "", confirmLabel: "Discard" });
  const second = useUi.getState().ask({ title: "Close tab?", body: "", confirmLabel: "Close" });
  expect(await first).toBe(false);
  useUi.getState().answer(true);
  expect(await second).toBe(true);

  const name = useUi.getState().askText({ title: "Name", value: "" });
  const other = useUi.getState().askText({ title: "Other name", value: "" });
  expect(await name).toBeNull();
  useUi.getState().answerText("x");
  expect(await other).toBe("x");
});

test("the shortcut recorder refuses the Mac's own editing and app shortcuts", () => {
  const refused = (keys: string, command: string) =>
    `${keys} is used for “${command}” everywhere on the Mac, so it can't be a shortcut here. Try another.`;
  expect(reservedBy({ code: "KeyV", meta: true })).toBe(refused("⌘V", "Paste"));
  expect(reservedBy({ code: "KeyZ", meta: true, shift: true })).toBe(refused("⇧⌘Z", "Redo"));
  expect(reservedBy({ code: "Backquote", meta: true, key: "`" })).toBe(
    "⌘` is used for switching windows everywhere on the Mac, so it can't be a shortcut here. Try another.",
  );
  // By the character typed: on an AZERTY layout ⌘A is the key in the US "Q" position.
  expect(reservedBy({ code: "KeyQ", meta: true, key: "A" })).toBe(refused("⌘A", "Select All"));
  expect(reservedBy({ code: "KeyQ", meta: true, key: "A", alt: true })).toBeNull();
  expect(reservedBy({ code: "KeyW", meta: true })).toBeNull();
  // A layout typing another script: the key's place decides.
  expect(reservedBy({ code: "KeyV", meta: true, key: "М" })).toBe(refused("⌘М", "Paste"));

  render(<ShortcutsSettings />);
  const button = screen.getByRole("button", { name: "Change shortcut for Open command palette" });
  fireEvent.click(button);
  keydown({ code: "KeyV", key: "v", metaKey: true });
  expect(screen.getByText(/⌘V is used for “Paste” everywhere on the Mac/)).toBeTruthy();
  expect(useSettings.getState().shortcuts).toEqual({});
  // Still recording: another key is taken, labelled as the layout types it.
  keydown({ code: "Semicolon", key: "ö", metaKey: true });
  expect(useSettings.getState().shortcuts.palette).toMatchObject({ code: "Semicolon", key: "Ö" });
  expect(formatKeys(useSettings.getState().shortcuts.palette!)).toBe("⌘Ö");
  // ⌘Space types a space: its label stays "Space".
  fireEvent.click(screen.getByRole("button", { name: "Change shortcut for Open command palette" }));
  keydown({ code: "Space", key: " ", metaKey: true });
  expect(useSettings.getState().shortcuts.palette).not.toHaveProperty("key");
});
