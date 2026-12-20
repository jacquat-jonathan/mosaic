// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("../ipc/api", async (original) => ({
  ...(await original<typeof import("../ipc/api")>()),
  openExternal: mocks.openExternal,
}));
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { TranscriptItem, openTranscriptLink } from "./Transcript";

const answer = "Read [docs](https://example.com), https://example.org, [Note](Folder/Note.md) and [[Ideas]].";
const start = location.href;
let open: { mock: unknown };

beforeEach(() => {
  useVault.setState({
    entries: [
      { path: "Folder/Note.md", is_dir: false },
      { path: "Ideas.md", is_dir: false },
    ] as never,
    aliases: [],
  });
  open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mocks.openExternal.mockClear();
});

function renderAnswer() {
  const onError = vi.fn();
  render(
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
    // biome-ignore lint/a11y/noStaticElementInteractions: a11y baseline
    // biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline
    <div onClick={(e) => openTranscriptLink(e, onError)}>
      <TranscriptItem item={{ kind: "text", text: answer } as never} />
    </div>,
  );
  return onError;
}

function click(el: Element) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  el.dispatchEvent(event);
  return event.defaultPrevented;
}

test("web links in an agent answer open in the browser, not in the app window", () => {
  renderAnswer();
  expect(click(screen.getByRole("link", { name: "docs" }))).toBe(true);
  expect(click(screen.getByRole("link", { name: "https://example.org" }))).toBe(true);
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com");
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.org");
  expect(location.href).toBe(start);
  expect(open).not.toHaveBeenCalled();
});

test("relative links and wikilinks in an answer open the note in a new tab", async () => {
  renderAnswer();
  expect(click(screen.getByRole("link", { name: "Note" }))).toBe(true);
  await waitFor(() => expect(open).toHaveBeenCalledWith("Folder/Note.md", { newTab: true }));
  fireEvent.click(screen.getByText("Ideas"));
  await waitFor(() => expect(open).toHaveBeenCalledWith("Ideas.md", { newTab: true }));
  expect(mocks.openExternal).not.toHaveBeenCalled();
});
