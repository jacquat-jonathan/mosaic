// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentRun, Proposal } from "../ipc/types";
import { useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { RunResults } from "./RunResults";

const run = (id: number, extra: Partial<AgentRun> = {}): AgentRun => ({
  id,
  agent: "plan",
  title: `Run ${id}`,
  started: 1_765_000_000 + id * 60,
  finished: 1_765_000_000 + id * 60 + 30,
  late: false,
  status: "done",
  answer: `Reply ${id}`,
  error: null,
  proposals: 0,
  ...extra,
});
const proposal = { id: 9, path: "Inbox/Idea.md", status: "pending" } as Proposal;

let markResultsRead: ReturnType<typeof vi.fn<(ids: number[]) => void>>;
beforeEach(() => {
  markResultsRead = vi.fn<(ids: number[]) => void>();
  useAttention.setState({ unreadResultIds: [2, 3], markResultsRead });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("lists results newest first with replies, notes written and changes waiting for review", () => {
  const openView = vi.fn();
  useUi.setState({ openView });
  render(
    <RunResults
      runs={[
        run(1),
        run(2, { changed_paths: ["Daily/2026-12-15.md"] }),
        run(3, { answer: "", proposal_ids: [9] }),
        run(4, { status: "running", finished: null }),
      ]}
      pending={[proposal]}
    />,
  );
  const articles = screen.getAllByRole("article");
  expect(articles.map((a) => a.getAttribute("aria-label")?.split(",")[0])).toEqual(["Run 3", "Run 2", "Run 1"]);
  expect(articles[0].getAttribute("aria-label")).toMatch(/unread$/);
  expect(articles[2].getAttribute("aria-label")).not.toMatch(/unread/);
  expect(screen.getByText("2 unread")).toBeTruthy();
  expect(screen.getByText("Reply 2")).toBeTruthy();
  expect(screen.getByRole("button", { name: "2026-12-15" })).toBeTruthy();
  expect(screen.getByText("Waiting for your review: 1 change")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  expect(markResultsRead).toHaveBeenCalledWith([3]);
  expect(openView).toHaveBeenCalledWith("activity");
  fireEvent.click(screen.getAllByRole("button", { name: "Mark as read" })[0]);
  expect(markResultsRead).toHaveBeenLastCalledWith([3]);
  fireEvent.click(screen.getByRole("button", { name: "Mark all as read" }));
  expect(markResultsRead).toHaveBeenLastCalledWith([2, 3]);
  fireEvent.click(screen.getAllByRole("button", { name: "Open run log" })[2]);
  expect(openView).toHaveBeenLastCalledWith("run", "1");
});

test("says so when there are no results yet", () => {
  render(<RunResults runs={[run(1, { status: "queued", finished: null, answer: "" })]} pending={[]} />);
  expect(screen.getByText(/No results yet/)).toBeTruthy();
});
