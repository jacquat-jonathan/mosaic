// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AgentRun } from "../ipc/types";
import { useAttention } from "./attention";
import { watchRunOn } from "./runOnWatch";
import { useUi } from "./ui";
import { useVault } from "./vault";

const X = '"Meeting 12 Dec"';
const run = (id: number, status: string, patch: Partial<AgentRun> = {}): AgentRun => ({
  id,
  agent: "extract-tasks",
  title: "Extract tasks",
  started: 1,
  finished: null,
  late: false,
  status,
  answer: "",
  error: null,
  proposals: 0,
  proposal_ids: [],
  ...patch,
});
/** The records as a refresh would bring them. */
const refreshed = (...runs: AgentRun[]) =>
  useAttention.setState({ status: { paused: false, max_chain_depth: 3, agents: [], runs }, error: null });
const text = () => useUi.getState().message?.text ?? null;
const openView = vi.fn();
const act = () => {
  openView.mockClear();
  useUi.getState().message!.action!.run();
  return openView.mock.calls[0];
};
let refresh: ReturnType<typeof vi.fn<() => Promise<void>>>;
let generation = 0;

beforeEach(() => {
  refresh = vi.fn(async () => {});
  // A new vault object: what an earlier test watched is forgotten.
  useVault.setState({ vault: { root: `/vault-${generation++}`, name: "Vault" } });
  useUi.setState({ message: null, openView });
  useAttention.setState({ status: null, error: null, refresh });
});
afterEach(() => vi.restoreAllMocks());

test("a run shows that it is running, then how it ended", () => {
  watchRunOn(1, X, false);
  expect(refresh).toHaveBeenCalledOnce();
  expect(text()).toBeNull();
  refreshed(run(1, "running"));
  expect(useUi.getState().message).toMatchObject({ text: `Extract tasks is running on ${X}`, tone: "info" });
  expect(useUi.getState().message!.action!.label).toBe("View run");
  expect(act()).toEqual(["run", "1"]);
  refreshed(run(1, "done"));
  expect(useUi.getState().message).toMatchObject({ text: `Extract tasks finished on ${X}`, tone: "info" });
  expect(useUi.getState().message!.action!.label).toBe("View run");
  expect(act()).toEqual(["run", "1"]);
});

test("a waiting run shows waiting, running and its end", () => {
  watchRunOn(1, X, true);
  refreshed(run(1, "queued"));
  expect(text()).toBe("Extract tasks is waiting: it is already running");
  expect(useUi.getState().message!.action!.label).toBe("View runs");
  expect(act()).toEqual(["runs", undefined]);
  refreshed(run(1, "running"));
  expect(text()).toBe(`Extract tasks is running on ${X}`);
  refreshed(run(1, "done"));
  expect(text()).toBe(`Extract tasks finished on ${X}`);
});

test.each([
  [[4], "Extract tasks finished · 1 change to review"],
  [[4, 5], "Extract tasks finished · 2 changes to review"],
])("proposals %j are counted by their ids", (proposal_ids, expected) => {
  watchRunOn(1, X, false);
  refreshed(run(1, "done", { proposals: 9, proposal_ids }));
  expect(useUi.getState().message).toMatchObject({ text: expected, tone: "info" });
  expect(useUi.getState().message!.action!.label).toBe("Review");
  expect(act()).toEqual(["activity", undefined]);
});

test.each([
  ["failed", { error: "Stopped" }, `Extract tasks failed on ${X}`],
  [
    "skipped",
    { error: "This note no longer exists." },
    `Extract tasks didn't run on ${X}: This note no longer exists.`,
  ],
])("a %s run says so", (status, patch, expected) => {
  watchRunOn(1, X, false);
  refreshed(run(1, status, patch));
  expect(useUi.getState().message).toMatchObject({ text: expected, tone: "error" });
  expect(useUi.getState().message!.action!.label).toBe("View run");
  expect(act()).toEqual(["run", "1"]);
});

test("a run that ended before it was watched goes straight to its final message", () => {
  const shown = vi.spyOn(useUi.getState(), "showMessage");
  refreshed(run(1, "skipped", { error: "This note no longer exists." }));
  watchRunOn(1, X, false);
  expect(shown).toHaveBeenCalledOnce();
  expect(text()).toContain("didn't run on");
});

test("each message appears once, and late records never bring an earlier one back", () => {
  const shown = vi.spyOn(useUi.getState(), "showMessage");
  watchRunOn(1, X, true);
  refreshed(run(1, "queued"));
  refreshed(run(1, "queued"));
  refreshed(run(1, "running"));
  refreshed(run(1, "queued"));
  refreshed(run(1, "running"));
  refreshed(run(1, "done"));
  refreshed(run(1, "running"));
  refreshed(run(1, "done"));
  expect(shown).toHaveBeenCalledTimes(3);
  expect(text()).toBe(`Extract tasks finished on ${X}`);
});

test("cancelled runs and runs not started here show nothing", () => {
  watchRunOn(1, X, false);
  refreshed(run(1, "cancelled"), run(2, "failed", { error: "Stopped" }), run(3, "running"));
  expect(text()).toBeNull();
});

test("changing vault forgets watched runs", () => {
  watchRunOn(1, X, false);
  useVault.setState({ vault: { root: "/other", name: "Other" } });
  refreshed(run(1, "done"));
  expect(text()).toBeNull();
});

test("the next waiting run doesn't cover how the previous one ended", () => {
  watchRunOn(1, X, false);
  watchRunOn(2, '"Other"', true);
  refreshed(run(2, "queued"), run(1, "running"));
  refreshed(run(2, "queued"), run(1, "done", { proposal_ids: [4] }));
  refreshed(run(2, "running"), run(1, "done", { proposal_ids: [4] }));
  expect(text()).toBe("Extract tasks finished · 1 change to review");
  useUi.getState().hideMessage();
  expect(text()).toBe('Extract tasks is running on "Other"');
  refreshed(run(2, "done"));
  expect(text()).toBe('Extract tasks finished on "Other"');
});

test("a run just started by the person is confirmed at once, even over an earlier result", () => {
  watchRunOn(1, X, false);
  refreshed(run(1, "done"));
  watchRunOn(2, '"Other"', false);
  refreshed(run(2, "running"), run(1, "done"));
  expect(text()).toBe('Extract tasks is running on "Other"');
});

test("says so when the records can't be read, then follows them once they can", async () => {
  refresh.mockImplementation(async () => useAttention.setState({ error: "Disk unavailable" }));
  watchRunOn(1, X, false);
  await vi.waitFor(() =>
    expect(useUi.getState().message).toMatchObject({
      text: "Mosaic can't show the state of this run: Disk unavailable",
      tone: "error",
    }),
  );
  refreshed(run(1, "running"));
  expect(text()).toBe(`Extract tasks is running on ${X}`);
});

// The backend records every run as queued before it starts, so a refresh can still bring that record.
test("a run that started at once isn't announced as waiting by a record already read", () => {
  const shown = vi.spyOn(useUi.getState(), "showMessage");
  refreshed(run(1, "queued"));
  watchRunOn(1, X, false);
  expect(text()).toBeNull();
  refreshed(run(1, "running"));
  expect(text()).toBe(`Extract tasks is running on ${X}`);
  expect(shown).toHaveBeenCalledOnce();
});

test("a run that started at once isn't announced as waiting by a record that arrives late", () => {
  const shown = vi.spyOn(useUi.getState(), "showMessage");
  watchRunOn(1, X, false);
  refreshed(run(1, "queued"));
  expect(text()).toBeNull();
  refreshed(run(1, "running"));
  expect(text()).toBe(`Extract tasks is running on ${X}`);
  expect(shown).toHaveBeenCalledOnce();
});

test("a stale queued record doesn't hold back a run that started at once", () => {
  watchRunOn(1, X, false);
  watchRunOn(2, '"Other"', false);
  refreshed(run(2, "queued"), run(1, "running"));
  refreshed(run(2, "queued"), run(1, "done"));
  expect(text()).toBe(`Extract tasks finished on ${X}`);
  refreshed(run(2, "running"), run(1, "done"));
  expect(text()).toBe('Extract tasks is running on "Other"');
});
