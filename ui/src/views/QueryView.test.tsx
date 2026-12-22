// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import type { QueryResult } from "../ipc/types";
import { useVault } from "../state/vault";
import { QueryView } from "./QueryView";

const result: QueryResult = {
  columns: ["tags", "priority"],
  total: 1,
  rows: [{ path: "Plan.md", title: "Plan", modified: 1, tags: ["project"], props: { priority: "high" } }],
};
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
test("retry keeps errors distinct from empty results and moves focus to the result", async () => {
  vi.spyOn(api, "query").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(result);
  render(<QueryView query="tag:project" />);
  expect(await screen.findByText("offline")).toBeTruthy();
  expect(screen.queryByText(/No notes match/)).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: "Plan" })).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Query" })));
});
test("late responses from a replaced vault cannot replace the current list", async () => {
  let finish!: (value: QueryResult) => void;
  vi.spyOn(api, "query")
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValue({ columns: [], rows: [], total: 0 });
  const view = render(<QueryView query="tag:project" />);
  useVault.setState({ vault: { root: "/another" } as NonNullable<ReturnType<typeof useVault.getState>["vault"]> });
  view.rerender(<QueryView query="tag:project" />);
  expect(await screen.findByText(/No notes match/)).toBeTruthy();
  finish(result);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Plan" })).toBeNull());
});
test("rows show the note's metadata and nothing to tick", async () => {
  vi.spyOn(api, "query").mockResolvedValue(result);
  render(<QueryView query="tag:project" />);
  expect(await screen.findByText("priority: high")).toBeTruthy();
  expect(screen.getByText("tags: #project")).toBeTruthy();
  expect(screen.queryByRole("checkbox")).toBeNull();
});
