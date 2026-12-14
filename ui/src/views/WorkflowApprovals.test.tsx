// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { api } from "../ipc/api";
import type { PendingWorkflow } from "../ipc/bindings";
import { useVault } from "../state/vault";
import { WorkflowApprovals, approvalGrants, approvalTriggers } from "./WorkflowApprovals";

const pending = (name: string, overrides: Partial<PendingWorkflow> = {}): PendingWorkflow => ({
  name,
  title: name,
  path: `Agents/${name}.md`,
  hash: `hash-${name}`,
  schedule: null,
  on: [],
  web: false,
  may_change: [],
  ...overrides,
});

beforeEach(() => {
  useVault.setState({ vault: { root: "/v", name: "v" } as never });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("describes what each workflow would do on its own", () => {
  const every = pending("every", {
    schedule: "every 1m",
    on: ["created in /"],
    web: true,
    may_change: ["", "planner:", "Daily"],
  });
  expect(approvalTriggers(every)).toBe("Runs on a schedule (every 1m) and when a note is created in /");
  expect(approvalGrants(every)).toBe("can use the web · changes directly: the whole vault, planner (app data), Daily");
  expect(approvalTriggers(pending("manual"))).toBe("Runs only when you or another AI app starts it");
  expect(approvalGrants(pending("manual"))).toBe("no web access · every change goes to review");
  expect(approvalGrants(pending("serve", { schedule: "daily 08:00", shell: true }))).toBe(
    "can run shell commands as you, outside folder rules and review · no web access · every change goes to review",
  );
});

it("lists the workflows waiting and allows exactly what was shown", async () => {
  const list = [pending("a", { schedule: "daily 08:00", web: true }), pending("b")];
  const get = vi.spyOn(api, "tesseraPendingApprovals").mockResolvedValueOnce(list).mockResolvedValue([]);
  const approve = vi.spyOn(api, "tesseraApprove").mockResolvedValue(null);
  render(<WorkflowApprovals />);
  expect(await screen.findByText("2 workflows can't run on their own on this Mac yet.")).toBeTruthy();
  expect(screen.getByText(/daily 08:00.*can use the web/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Allow them on this Mac" }));
  await waitFor(() =>
    expect(approve).toHaveBeenCalledWith([
      { path: "Agents/a.md", hash: "hash-a" },
      { path: "Agents/b.md", hash: "hash-b" },
    ]),
  );
  await waitFor(() => expect(screen.queryByTestId("workflow-approvals")).toBeNull());
  expect(get).toHaveBeenCalledTimes(2);
});

it("shows only the named workflow and reports a refusal", async () => {
  vi.spyOn(api, "tesseraPendingApprovals").mockResolvedValue([pending("a"), pending("b")]);
  vi.spyOn(api, "tesseraApprove").mockRejectedValue(new Error("a changed since it was shown."));
  render(<WorkflowApprovals name="b" />);
  expect(await screen.findByText("This workflow can't run on its own on this Mac yet.")).toBeTruthy();
  expect(screen.queryByText(/Agents\/a\.md/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Allow it on this Mac" }));
  expect((await screen.findByRole("alert")).textContent).toContain("changed since it was shown");
});

it("shows nothing when every workflow is allowed", async () => {
  const get = vi.spyOn(api, "tesseraPendingApprovals").mockResolvedValue([]);
  render(<WorkflowApprovals />);
  await waitFor(() => expect(get).toHaveBeenCalled());
  expect(screen.queryByTestId("workflow-approvals")).toBeNull();
});
