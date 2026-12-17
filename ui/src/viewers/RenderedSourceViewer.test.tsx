// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
const mocks = vi.hoisted(() => ({ openExternal: vi.fn(async () => {}) }));
vi.mock("../ipc/api", async (original) => ({
  ...(await original<typeof import("../ipc/api")>()),
  openExternal: mocks.openExternal,
}));
vi.mock("./CodeEditor", () => ({ CodeEditor: () => null }));
import { sanitizeSvg } from "../sanitizeSvg";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";
import { RenderedSourceViewer } from "./RenderedSourceViewer";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// What viz.js draws for `a [URL="https://example.com"]; b [URL="Other.md"]`.
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><g>' +
  '<a xlink:href="https://example.com" xlink:title="a"><text>web</text></a>' +
  '<a xlink:href="Other.md" xlink:title="b"><text>note</text></a></g></svg>';

test("links in a rendered graph open in the browser or the vault, never in the window", async () => {
  useVault.setState({ entries: [{ path: "Graphs/Other.md", is_dir: false }] as never });
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  const buffer = { path: "Graphs/graph.dot", kind: "graphviz", content: "digraph {}", version: 1 } as Buffer;
  render(
    <RenderedSourceViewer
      buffer={buffer}
      label="Graph"
      render={async (_src, el) => {
        el.innerHTML = sanitizeSvg(svg);
      }}
    />,
  );
  const click = (el: Element) => {
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const web = await screen.findByText("web");
  expect(click(web)).toBe(true);
  expect(mocks.openExternal).toHaveBeenCalledWith("https://example.com");
  expect(click(screen.getByText("note"))).toBe(true);
  await waitFor(() => expect(open).toHaveBeenCalledWith("Graphs/Other.md", { newTab: false }));
});
