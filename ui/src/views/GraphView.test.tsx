// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { LinkGraph } from "../ipc/types";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { GraphView } from "./GraphView";

const note = (id: string, ...tags: string[]) => ({
  id,
  path: id,
  title: id.replace(/\.md$/, "").split("/").pop()!,
  missing: false,
  tags,
});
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

beforeEach(() => {
  localStorage.clear();
  useVault.setState({ revision: 0, vault: { root: "/vault", name: "Vault" } });
});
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

test("saves elsewhere neither re-lay out the graph nor reset the zoom", async () => {
  const fetch = vi.spyOn(api, "linkGraph").mockResolvedValue(graph);
  const { container } = render(<GraphView note={null} />);
  expect(await screen.findByText("4 notes · 2 links")).toBeTruthy();
  const view = () => container.querySelector(".graph-canvas > g")!.getAttribute("transform");
  const place = (name: string) => node(name)!.getAttribute("transform");
  await userEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  const zoomed = view();
  const spot = place("Lonely");
  fetch.mockResolvedValue(structuredClone(graph));
  act(() => useVault.setState({ revision: 1 }));
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(view()).toBe(zoomed);
  expect(place("Lonely")).toBe(spot);
  // A real change lays the graph out again but keeps the person's zoom.
  fetch.mockResolvedValue({ ...graph, edges: [...graph.edges, { source: "Lonely.md", target: "A.md" }] });
  act(() => useVault.setState({ revision: 2 }));
  expect(await screen.findByText("4 notes · 3 links")).toBeTruthy();
  expect(view()).toBe(zoomed);
});

test("folder and tag filters narrow the graph, keep the centre note, and are remembered per vault", async () => {
  const tagged: LinkGraph = {
    nodes: [
      note("Work/Plan.md", "project"),
      note("Work/Deep/Spec.md", "project", "draft"),
      note("Home/List.md", "draft"),
      note("Top.md"),
    ],
    edges: [
      { source: "Work/Plan.md", target: "Work/Deep/Spec.md" },
      { source: "Work/Plan.md", target: "Home/List.md" },
      { source: "Top.md", target: "Work/Plan.md" },
    ],
  };
  vi.spyOn(api, "linkGraph").mockResolvedValue(tagged);
  const first = render(<GraphView note={null} />);
  expect(await screen.findByText("4 notes · 3 links")).toBeTruthy();
  const folder = screen.getByRole("combobox", { name: "Show notes in folder" });
  const tag = screen.getByRole("combobox", { name: "Show notes with tag" });
  expect([...(folder as HTMLSelectElement).options].map((o) => o.text)).toEqual([
    "All folders",
    "Home",
    "Work",
    "Work/Deep",
  ]);
  expect([...(tag as HTMLSelectElement).options].map((o) => o.text)).toEqual([
    "All tags",
    "#draft (2)",
    "#project (2)",
  ]);
  await userEvent.selectOptions(folder, "Work");
  expect(await screen.findByText("2 notes · 1 link")).toBeTruthy();
  expect(node("Top")).toBeNull();
  await userEvent.selectOptions(tag, "draft");
  expect(await screen.findByText("1 note · 0 links")).toBeTruthy();
  expect(node("Spec")).toBeTruthy();
  first.unmount();

  // The local graph keeps its centre note whatever the filters; the choices came back.
  render(<GraphView note="Top.md" />);
  await userEvent.click(await screen.findByRole("radio", { name: "2" }));
  expect(await screen.findByText("2 notes · 0 links")).toBeTruthy();
  expect(node("Top")).toBeTruthy();
  expect(node("Spec")).toBeTruthy();
  expect((screen.getByRole("combobox", { name: "Show notes in folder" }) as HTMLSelectElement).value).toBe("Work");
  await userEvent.selectOptions(screen.getByRole("combobox", { name: "Show notes with tag" }), "");
  expect(await screen.findByText("3 notes · 2 links")).toBeTruthy();
});

test("a burst of saves fetches the whole graph once, after the vault goes quiet", async () => {
  const fetch = vi.spyOn(api, "linkGraph").mockResolvedValue(graph);
  render(<GraphView note={null} />);
  expect(await screen.findByText("4 notes · 2 links")).toBeTruthy();
  expect(fetch).toHaveBeenCalledTimes(1);
  for (let save = 0; save < 4; save++) act(() => useVault.getState().touched());
  expect(fetch).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await act(async () => {});
  expect(fetch).toHaveBeenCalledTimes(2);
});
