// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { fireEvent, waitFor } from "@testing-library/react";
const mocks = vi.hoisted(() => ({ query: vi.fn(), off: vi.fn() }));
vi.mock("../ipc/api", async (original) => ({
  ...(await original<typeof import("../ipc/api")>()),
  api: { ...(await original<typeof import("../ipc/api")>()).api, query: mocks.query },
  onVaultChanged: vi.fn(async () => mocks.off),
}));
import { renderQuery } from "./queryBlock";
import { useVault } from "../state/vault";
import type { QueryResult } from "../ipc/types";
const result: QueryResult = {
  columns: [],
  total: 1,
  rows: [{ path: "Plan.md", title: "Plan", modified: 1, tags: [], props: {} }],
};
const root = () => useVault.setState({ vault: { ...useVault.getState().vault!, root: "/vault" } });
afterEach(async () => {
  document.body.replaceChildren();
  await Promise.resolve();
  vi.resetAllMocks();
});
test("query errors retain a working reload action and clean up the watcher", async () => {
  root();
  mocks.query.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(result);
  const el = document.body.appendChild(document.createElement("div"));
  await renderQuery("tag:project", el);
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("offline");
  fireEvent.click(el.querySelector("button")!);
  await waitFor(() => expect(el.querySelector(".query-note-link")).not.toBeNull());
  expect(el.getAttribute("aria-busy")).toBe("false");
  el.remove();
  await waitFor(() => expect(mocks.off).toHaveBeenCalledOnce());
});
test("a task: query shows why it no longer works, and draws no checkboxes", async () => {
  root();
  const real = await vi.importActual<typeof import("../ipc/api")>("../ipc/api");
  mocks.query.mockImplementation(real.api.query);
  const el = document.body.appendChild(document.createElement("div"));
  await renderQuery("task:open", el);
  expect(el.querySelector('[role="alert"]')?.textContent).toContain("checkboxes in notes are not tasks");
  expect(el.querySelector("input")).toBeNull();
});
test("a late query response cannot paint results from a previous vault", async () => {
  root();
  let resolve!: (value: QueryResult) => void;
  mocks.query.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const el = document.body.appendChild(document.createElement("div"));
  const pending = renderQuery("tag:project", el);
  useVault.setState({ vault: { ...useVault.getState().vault!, root: "/another" } });
  resolve(result);
  await pending;
  expect(el.querySelector(".query-table")).toBeNull();
});
