// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { useWorkspace } from "../state/workspace";
import type { Buffer } from "../state/buffers";

vi.mock("./canvas/CanvasEditor", () => ({
  CanvasEditor: ({ buffer }: { buffer: Buffer }) => {
    if (buffer.content?.includes("broken")) throw new Error("text.replace is not a function");
    return <div>canvas shown</div>;
  },
}));
vi.mock("./MediaViewer", () => ({
  MediaViewer: ({ path, kind }: { path: string; kind: string }) => <div>{`${kind} player for ${path}`}</div>,
}));
vi.mock("./CodeEditor", () => ({ CodeEditor: ({ buffer }: { buffer: Buffer }) => <pre>{buffer.content}</pre> }));
vi.mock("../views/ConflictBar", () => ({ ConflictBar: () => null }));
import { FileView } from "./FileView";

const buffer = (content: string, version = 1): Buffer => ({
  path: "Board.canvas",
  kind: "canvas",
  content,
  baseHash: "h",
  dirty: false,
  conflict: null,
  deleted: false,
  error: null,
  version,
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  useWorkspace.setState({
    panes: [
      { id: "left", tabs: ["Board.canvas"], active: null, size: 1 },
      { id: "right", tabs: ["Board.canvas"], active: "Board.canvas", size: 1 },
    ],
    buffers: { "Board.canvas": buffer('{"broken":1}') },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("a viewer that throws shows the error in its tab instead of unmounting the window", async () => {
  render(<FileView path="Board.canvas" paneId="right" />);
  // The canvas editor is fetched on first use: the pane is announced busy until it arrives.
  expect(screen.getByRole("status", { name: "Loading…" }).getAttribute("aria-busy")).toBe("true");
  expect((await screen.findByRole("alert")).textContent).toContain("This file couldn't be shown");
  expect(screen.getByRole("alert").textContent).toContain("text.replace is not a function");
  expect(console.error).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open as text" }));
  expect(screen.getByText('{"broken":1}')).toBeTruthy();
});

test("Close tab closes the file in its own pane", () => {
  const close = vi.spyOn(useWorkspace.getState(), "closeTab").mockImplementation(() => {});
  render(<FileView path="Board.canvas" paneId="right" />);
  fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
  expect(close).toHaveBeenCalledWith("right", "Board.canvas");
});

test("a new version of the file tries the viewer again", () => {
  render(<FileView path="Board.canvas" paneId="right" />);
  expect(screen.getByRole("alert")).toBeTruthy();
  act(() => useWorkspace.setState({ buffers: { "Board.canvas": buffer('{"nodes":[]}', 2) } }));
  expect(screen.getByText("canvas shown")).toBeTruthy();
});

test("a tab whose file is gone says so and offers to close it", () => {
  useWorkspace.setState({
    panes: [{ id: "p", tabs: ["Gone.md"], active: "Gone.md" }],
    focused: "p",
    buffers: {
      "Gone.md": {
        ...buffer(""),
        path: "Gone.md",
        kind: "other",
        content: null,
        deleted: true,
        error: "not found: Gone.md",
      },
    },
  });
  render(<FileView path="Gone.md" paneId="p" />);
  expect(screen.getByText("This file no longer exists.")).toBeTruthy();
  expect(screen.queryByText(/no viewer/i)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
  expect(useWorkspace.getState().panes[0].tabs).toEqual([]);
});

test("audio and video open in the media viewer, fetched when first needed", async () => {
  useWorkspace.setState({
    panes: [{ id: "p", tabs: ["memo.m4a"], active: "memo.m4a", size: 1 }],
    buffers: { "memo.m4a": { ...buffer(""), path: "memo.m4a", kind: "audio", content: null } },
  });
  render(<FileView path="memo.m4a" paneId="p" />);
  expect(await screen.findByText("audio player for memo.m4a")).toBeTruthy();
  cleanup();
  useWorkspace.setState({ buffers: { "clip.mov": { ...buffer(""), path: "clip.mov", kind: "video", content: null } } });
  render(<FileView path="clip.mov" paneId="p" />);
  expect(await screen.findByText("video player for clip.mov")).toBeTruthy();
});
