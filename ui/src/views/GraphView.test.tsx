// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { LinkGraph } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { GraphView } from "./GraphView";

const note = (id: string) => ({ id, path: id, title: id.replace(/\.md$/, ""), missing: false });
const graph: LinkGraph = {
  nodes: [
    note("A.md"),
    note("B.md"),
    note("Far.md"),
    note("Lonely.md"),
    { id: "missing:ghost", path: null, title: "Ghost", missing: true },
  ],
  edges: [
    { source: "A.md", target: "B.md" },
    { source: "B.md", target: "Far.md" },
    { source: "A.md", target: "missing:ghost" },
  ],
};
const node = (name: string) => screen.queryByRole("button", { name: new RegExp(`^${name},`) });

beforeEach(() => useVault.setState({ revision: 0 }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("shows the whole vault and opens a note on click", async () => {
  vi.spyOn(api, "linkGraph").mockResolvedValue(graph);
  const open = vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue();
  render(<GraphView note={null} />);
  expect(await screen.findByText("4 notes · 2 links")).toBeTruthy();
  expect(node("Lonely")).toBeTruthy();
  expect(screen.queryByRole("img", { name: /Ghost/ })).toBeNull();
  await userEvent.click(screen.getByRole("switch", { name: "Show notes without links" }));
  expect(node("Lonely")).toBeNull();
  await userEvent.click(screen.getByRole("switch", { name: "Show notes that don't exist yet" }));
  expect(screen.getByRole("img", { name: /Ghost \(not created yet\)/ })).toBeTruthy();
  await userEvent.click(node("B")!);
  expect(open).toHaveBeenCalledWith("B.md", { newTab: false });
  fireEvent.keyDown(node("A")!, { key: "Enter", metaKey: true });
  expect(open).toHaveBeenCalledWith("A.md", { newTab: true });
});

test("the local graph shows the notes around the open note, to the chosen depth", async () => {
  vi.spyOn(api, "linkGraph").mockResolvedValue(graph);
  render(<GraphView note="A.md" />);
  expect(await screen.findByText("2 notes · 1 link")).toBeTruthy();
  expect(node("Far")).toBeNull();
  await userEvent.click(screen.getByRole("radio", { name: "2" }));
  expect(node("Far")).toBeTruthy();
  await userEvent.click(screen.getByRole("radio", { name: "Whole vault" }));
  expect(node("Lonely")).toBeTruthy();
});

test("a note that no longer exists offers the whole vault, and errors can be retried", async () => {
  const load = vi.spyOn(api, "linkGraph").mockRejectedValueOnce(new Error("index busy")).mockResolvedValue(graph);
  render(<GraphView note="Gone.md" />);
  expect(await screen.findByText("index busy")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText(/Gone.md is no longer in the vault/)).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show whole vault" }));
  expect(node("A")).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(2);
});
