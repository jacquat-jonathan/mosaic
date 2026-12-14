// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentRun, Proposal, TesseraStatus } from "../ipc/types";
import { api } from "../ipc/api";
import { parse as parseYaml } from "yaml";
import { useAttention } from "../state/attention";
import * as boardTask from "../state/boardTask";
import { useReview } from "../state/review";
import { watchRunOn } from "../state/runOnWatch";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";

vi.mock("./FolderChoices", () => ({
  FolderChoices: ({ label, onChange }: { label: string; onChange(value: string[]): void }) => (
    <button type="button" onClick={() => onChange(label.startsWith("Event") ? [""] : ["Projects"])}>
      Choose {label}
    </button>
  ),
}));

import {
  RunDetail,
  WorkflowContext,
  WorkflowForm,
  Workflows,
  runState,
  runDuration,
  workflowContent,
  workflowTrigger,
} from "./Workflows";

const agent = (name: string, overrides: Partial<Agent> = {}): Agent => ({
  name,
  title: `Agent ${name}`,
  description: `Description ${name}`,
  path: `Agents/${name}.md`,
  skill_folder: false,
  schedule: null,
  on: [],
  model: null,
  may_change: [],
  web: false,
  run_on: [],
  run_on_unknown: [],
  ask: null,
  instructions: `Do the ${name} work`,
  ...overrides,
});

const run = (id: number, owner: string, status: string, overrides: Partial<AgentRun> = {}): AgentRun => ({
  id,
  agent: owner,
  title: `Run ${id}`,
  started: 1_798_000_000 + id,
  finished: status === "running" ? null : 1_798_000_100 + id,
  late: false,
  status,
  answer: status === "running" ? "" : "Finished",
  error: status === "failed" ? "Something failed" : null,
  proposals: 0,
  ...overrides,
});

const agents = [
  agent("running", {
    schedule: "daily 08:00",
    on: ["created in Daily/"],
    model: "sonnet",
    may_change: ["Daily"],
    web: true,
  }),
  agent("queued", { schedule: "every 2h" }),
  agent("paused", { on: ["created in /"], skill_folder: true, path: "Agents/paused/SKILL.md" }),
  agent("broken", { schedule: "fri 17:00" }),
  agent("review"),
  agent("successful"),
  agent("ready"),
];

const runs = [
  run(1, "running", "running", {
    trigger: "Manual",
    model: "opus",
    attempts: 2,
    chain_id: "chain",
    chain_depth: 1,
    late: true,
    changed_paths: ["Notes/Changed.md"],
    changes: ["Edited a note"],
  }),
  run(2, "review", "successful", { proposals: 1, proposal_ids: [9] }),
  run(3, "successful", "successful"),
  run(4, "broken", "failed"),
  run(5, "paused", "skipped"),
];

const status: TesseraStatus = {
  paused: false,
  max_chain_depth: 5,
  agents: [
    {
      name: "running",
      title: "Running",
      schedule: "daily 08:00",
      on: [],
      model: null,
      paused: false,
      running: true,
      queued: 0,
      error: null,
    },
    {
      name: "queued",
      title: "Queued",
      schedule: "every 2h",
      on: [],
      model: null,
      paused: false,
      running: false,
      queued: 2,
      error: null,
    },
    {
      name: "paused",
      title: "Paused",
      schedule: null,
      on: ["created in /"],
      model: null,
      paused: true,
      running: false,
      queued: 0,
      error: null,
    },
    {
      name: "broken",
      title: "Broken",
      schedule: "fri 17:00",
      on: [],
      model: null,
      paused: false,
      running: false,
      queued: 0,
      error: "Scheduler error",
    },
    {
      name: "review",
      title: "Review",
      schedule: null,
      on: [],
      model: null,
      paused: false,
      running: false,
      queued: 0,
      error: null,
    },
    {
      name: "successful",
      title: "Completed",
      schedule: null,
      on: [],
      model: null,
      paused: false,
      running: false,
      queued: 0,
      error: null,
    },
    {
      name: "ready",
      title: "Ready",
      schedule: null,
      on: [],
      model: null,
      paused: false,
      running: false,
      queued: 0,
      error: null,
    },
  ],
  runs,
};

beforeEach(() => {
  localStorage.clear();
  useAttention.setState({ status, agents, error: null, refresh: vi.fn().mockResolvedValue(undefined) });
  useReview.setState({ pending: [{ id: 9, updated: 1, stale: false } as Proposal], initialized: true });
  useVault.setState({
    vault: { root: "/vault", name: "Vault" },
    entries: [
      { path: "Daily/Today.md", name: "Today.md", is_dir: false, kind: "markdown", size: 10, mtime: 1 },
      { path: "Daily/image.png", name: "image.png", is_dir: false, kind: "image", size: 10, mtime: 1 },
      { path: "Other.md", name: "Other.md", is_dir: false, kind: "markdown", size: 10, mtime: 1 },
    ],
    remove: vi.fn().mockResolvedValue(true),
    refresh: vi.fn().mockResolvedValue(undefined),
  });
  useUi.setState({
    menu: null,
    picker: null,
    confirm: null,
    prompt: null,
    message: null,
    openView: vi.fn(),
    ask: vi.fn().mockResolvedValue(true),
  });
  vi.spyOn(useWorkspace.getState(), "open").mockResolvedValue(undefined);
  vi.spyOn(api, "tesseraPauseAll").mockResolvedValue(null);
  vi.spyOn(api, "tesseraPauseAgent").mockResolvedValue(null);
  vi.spyOn(api, "tesseraRun").mockResolvedValue(42);
  vi.spyOn(api, "tesseraTestEvent").mockResolvedValue(43);
  vi.spyOn(api, "mirrorAgents").mockResolvedValue({ written: [], removed: [], skipped: [] });
  vi.spyOn(api, "tesseraApprove").mockResolvedValue(null);
  vi.spyOn(api, "tesseraPendingApprovals").mockResolvedValue([]);
  // The status carries no transcripts in the app; these tests keep a run's transcript with it.
  vi.spyOn(api, "tesseraTranscript").mockImplementation(
    async (id) =>
      useAttention.getState().status?.runs.find((r) => r.id === id)?.transcript ?? { events: [], truncated: false },
  );
});
/** The backend saying a run's transcript grew. */
const transcriptGrew = (run: number) =>
  act(async () => {
    window.dispatchEvent(new CustomEvent("mock-tessera-transcript", { detail: { run } }));
  });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("workflow helpers and detail views", () => {
  it("returns focus between detail, edit, and cancelled draft confirmation", async () => {
    const user = userEvent.setup();
    const selected = agents.find((entry) => entry.name === "successful")!;
    vi.spyOn(api, "read").mockResolvedValue({
      path: selected.path,
      kind: "markdown",
      size: 10,
      mtime: 1,
      hash: "hash",
      content: "---\nname: successful\n---\nBody",
      review: null,
    });
    vi.mocked(useUi.getState().ask).mockResolvedValueOnce(false);
    render(<Workflows name="successful" />);
    await user.click(screen.getByRole("button", { name: "Edit workflow" }));
    const instructions = screen.getByLabelText("Instructions");
    expect(document.activeElement).toBe(instructions);
    await user.type(instructions, " changed");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByLabelText("Instructions")).toHaveProperty("value", `${selected.instructions} changed`);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit workflow" })));
  });

  it("shows an unavailable workflow with a route back to the list", () => {
    render(<Workflows name="missing" />);
    expect(screen.getByRole("heading", { name: "Workflow unavailable" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit workflow" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Back to workflows" }));
    expect(useUi.getState().openView).toHaveBeenCalledWith("workflows");
  });

  it("announces source-opening failures in the workflow context", async () => {
    vi.mocked(useWorkspace.getState().open).mockRejectedValueOnce(new Error("Source unavailable"));
    render(<WorkflowContext name="ready" />);
    fireEvent.click(screen.getByRole("button", { name: "Edit source" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Source unavailable");
  });

  it("describes all run states and frontmatter shapes", () => {
    expect(runState(run(1, "a", "running"))).toBe("Running");
    expect(runState(run(1, "a", "failed"))).toBe("Failed");
    expect(runState(run(1, "a", "skipped"))).toBe("Skipped");
    expect(runState(run(1, "a", "queued"))).toBe("Waiting");
    expect(runState(run(1, "a", "cancelled"))).toBe("Cancelled");
    expect(runState(run(1, "a", "successful"), true)).toBe("Needs review");
    expect(runState(run(1, "a", "successful"))).toBe("Completed");
    expect(runDuration(run(1, "a", "running"))).toBe("In progress");
    expect(runDuration(run(1, "a", "queued", { finished: null }))).toBe("Waiting");
    // It never ran: the time it waited isn't a duration.
    expect(runDuration(run(1, "a", "cancelled", { started: 10, finished: 52 }))).toBe("—");
    expect(runDuration(run(1, "a", "skipped", { finished: null }))).toBe("—");
    expect(runDuration(run(1, "a", "successful", { started: 10, finished: 52 }))).toBe("42s");
    expect(runDuration(run(1, "a", "successful", { started: 10, finished: 82 }))).toBe("1m 12s");
    expect(runDuration(run(1, "a", "successful", { started: 10, finished: 3730 }))).toBe("1h 2m");
    expect(workflowTrigger(agent("manual"))).toBe("Manual");
    expect(workflowTrigger(agent("event", { on: ["created in /", "tagged #ready"] }))).toContain("tagged #ready");

    const oneEvent = workflowContent(
      "---\nname: new\n---\nBody",
      null,
      ["created in /"],
      null,
      [],
      " New instructions ",
      true,
    );
    expect(oneEvent).toContain("on: created in /");
    expect(oneEvent).toContain("New instructions");
    const many = workflowContent(oneEvent, "every 3h", ["one", "two"], "haiku", ["Projects"], undefined, false);
    expect(many).toContain("on:");
    expect(many).not.toContain("web:");
  });

  it("renders rich run details and workflow context states", async () => {
    useAttention.setState({
      status,
      agents,
    });
    useReview.setState({ pending: [{ id: 9 } as Proposal] });
    const { rerender } = render(<RunDetail id="1" />);
    expect(screen.getByText("Started late", { exact: false })).toBeTruthy();
    expect(screen.getByText("Depth 1 · chain")).toBeTruthy();
    rerender(<RunDetail id="2" />);
    expect(screen.getByText("Needs review")).toBeTruthy();
    rerender(<RunDetail id="missing" />);
    expect(screen.getByText("This run is unavailable.")).toBeTruthy();

    rerender(<WorkflowContext name="running" />);
    expect(screen.getByText("Running")).toBeTruthy();
    rerender(<WorkflowContext name="queued" />);
    expect(screen.getByText("Waiting")).toBeTruthy();
    rerender(<WorkflowContext name="paused" />);
    expect(screen.getByText("Paused")).toBeTruthy();
    rerender(<WorkflowContext name="broken" />);
    expect(screen.getByText("Failed")).toBeTruthy();
    rerender(<WorkflowContext name="review" />);
    expect(screen.getByText("Needs review")).toBeTruthy();
    rerender(<WorkflowContext name="ready" />);
    expect(screen.getByText("Ready")).toBeTruthy();
    rerender(<WorkflowContext name="missing" />);
    expect(screen.getByText("Workflow unavailable.")).toBeTruthy();
  });

  it("says whether a workflow can run shell commands", () => {
    useAttention.setState({
      status,
      agents: [...agents, agent("serve", { schedule: "daily 08:00", shell: true })],
    });
    const { rerender } = render(<WorkflowContext name="serve" />);
    expect(screen.getByText("Can run shell commands")).toBeTruthy();
    rerender(<WorkflowContext name="queued" />);
    expect(screen.getByText("No shell commands")).toBeTruthy();
    expect(screen.queryByText("Can run shell commands")).toBeNull();
  });
});

const meeting = { kind: "note", path: "Work/Meeting 12 Dec.md", task_id: null, title: "Meeting 12 Dec" } as const;
const waiting = run(20, "ready", "queued", {
  title: "Extract tasks",
  trigger: "On Meeting 12 Dec",
  finished: null,
  answer: "",
  subject: meeting,
});
const show = (...shown: AgentRun[]) => useAttention.setState({ status: { ...status, runs: shown } });

describe("runs a person started on something", () => {
  const cancelName = "Cancel Extract tasks: On Meeting 12 Dec";

  it.each([
    ["the list", () => <Workflows runsOnly />],
    ["its details", () => <RunDetail id="20" />],
  ])("cancels a waiting run from %s with the keyboard, without opening it", async (_, view) => {
    const user = userEvent.setup();
    const cancel = vi.spyOn(api, "tesseraCancelWaiting").mockResolvedValue(null);
    const cancelled = { ...waiting, status: "cancelled", finished: waiting.started + 5 };
    useAttention.setState({ refresh: vi.fn(async () => show(cancelled)) });
    show(waiting);
    render(view());
    screen.getByRole("button", { name: cancelName }).focus();
    await user.keyboard("{Enter}");
    expect(cancel).toHaveBeenCalledExactlyOnceWith(20);
    expect(useUi.getState().openView).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("button", { name: cancelName })).toBeNull());
    expect(screen.getByText("Cancelled")).toBeTruthy();
    // The button is gone, so focus moves to what is left of the run instead of the page.
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it.each(["running", "done", "failed", "skipped", "cancelled"])("offers no Cancel for a %s run", (state) => {
    show({ ...waiting, status: state });
    const { rerender } = render(<Workflows runsOnly />);
    expect(screen.queryByRole("button", { name: /^Cancel/ })).toBeNull();
    rerender(<RunDetail id="20" />);
    expect(screen.queryByRole("button", { name: /^Cancel/ })).toBeNull();
  });

  it.each([
    ["the list", () => <Workflows runsOnly />],
    ["its details", () => <RunDetail id="20" />],
  ])("stops a run in progress from %s and shows that it was stopped", async (_, view) => {
    const user = userEvent.setup();
    const stop = vi.spyOn(api, "tesseraStop").mockResolvedValue(null);
    const running = { ...waiting, status: "running" };
    const stopped = { ...running, status: "stopped", finished: waiting.started + 5, error: "Stopped." };
    useAttention.setState({ refresh: vi.fn(async () => show(stopped)) });
    show(running);
    render(view());
    await user.click(screen.getByRole("button", { name: "Stop Extract tasks: On Meeting 12 Dec" }));
    expect(stop).toHaveBeenCalledExactlyOnceWith(20);
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull());
    expect(screen.getAllByText("Stopped").length).toBeGreaterThan(0);
  });

  it.each(["queued", "done", "failed", "stopped", "interrupted"])("offers no Stop for a %s run", (state) => {
    show({ ...waiting, status: state });
    const { rerender } = render(<Workflows runsOnly />);
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
    rerender(<RunDetail id="20" />);
    expect(screen.queryByRole("button", { name: /^Stop / })).toBeNull();
  });

  it("names a run Mosaic ended when it quit as interrupted, not completed", () => {
    show({ ...waiting, status: "interrupted", finished: waiting.started + 60, error: "Mosaic quit during this run." });
    render(<RunDetail id="20" />);
    expect(screen.getByText("Interrupted")).toBeTruthy();
    expect(screen.queryByText("Completed")).toBeNull();
  });

  it("shows why a run can't be stopped", async () => {
    vi.spyOn(api, "tesseraStop").mockRejectedValue(new Error("This run isn't in progress any more."));
    useAttention.setState({ refresh: vi.fn(async () => show({ ...waiting, status: "done" })) });
    show({ ...waiting, status: "running" });
    render(<RunDetail id="20" />);
    fireEvent.click(screen.getByRole("button", { name: /^Stop / }));
    await waitFor(() =>
      expect(useUi.getState().message).toEqual({ text: "This run isn't in progress any more.", tone: "error" }),
    );
  });

  it("shows why a run can't be cancelled and what became of it", async () => {
    vi.spyOn(api, "tesseraCancelWaiting").mockRejectedValue(new Error("This run has already started."));
    useAttention.setState({ refresh: vi.fn(async () => show({ ...waiting, status: "running" })) });
    show(waiting);
    render(<Workflows runsOnly />);
    fireEvent.click(screen.getByRole("button", { name: cancelName }));
    await waitFor(() =>
      expect(useUi.getState().message).toEqual({ text: "This run has already started.", tone: "error" }),
    );
    expect(await screen.findByText("Running")).toBeTruthy();
  });

  const started = { text: "This run has already started.", tone: "error" };
  const cancelTooLate = async () => {
    vi.spyOn(api, "tesseraCancelWaiting").mockRejectedValue(new Error(started.text));
    render(<Workflows runsOnly />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: cancelName })));
  };

  it("leaves the error on screen when the refresh shows that a watched run has started", async () => {
    show(waiting);
    watchRunOn(20, '"Meeting 12 Dec"', true);
    expect(useUi.getState().message?.text).toContain("is waiting");
    const refresh = vi.fn(async () => show({ ...waiting, status: "running" }));
    useAttention.setState({ refresh });
    await cancelTooLate();
    expect(refresh).toHaveBeenCalled();
    expect(useUi.getState().message).toEqual(started);
  });

  it("leaves the error on screen when the result of the run before it was still up", async () => {
    const before = { ...waiting, id: 19, started: waiting.started - 1, status: "running" };
    show(waiting, before);
    watchRunOn(19, '"Ideas"', false);
    watchRunOn(20, '"Meeting 12 Dec"', true);
    const now = () => show({ ...waiting, status: "running" }, { ...before, status: "done" });
    useAttention.setState({ refresh: vi.fn(async () => now()) });
    await cancelTooLate();
    expect(useUi.getState().message).toEqual(started);
    // The refresh for the start itself can arrive last.
    act(now);
    expect(useUi.getState().message).toEqual(started);
    act(() => useUi.getState().hideMessage());
    expect(useUi.getState().message?.text).toContain("is running on");
  });

  it("shows the cancel error even if the runs can't be refreshed", async () => {
    vi.spyOn(api, "tesseraStatus").mockRejectedValue(new Error("Runs unavailable"));
    useAttention.setState({ refresh: useAttention.getInitialState().refresh });
    show(waiting);
    await cancelTooLate();
    await waitFor(() => expect(useUi.getState().message).toEqual(started));
    expect(useAttention.getState().error).toBe("Runs unavailable");
  });

  it("drops the cancel error when the vault changes during the refresh", async () => {
    let finish!: () => void;
    const refresh = () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      });
    useAttention.setState({ refresh });
    show(waiting);
    await cancelTooLate();
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } }));
    await act(async () => finish());
    expect(useUi.getState().message).toBeNull();
  });

  it("drops a late cancel error after the vault changes", async () => {
    let fail!: (cause: Error) => void;
    vi.spyOn(api, "tesseraCancelWaiting").mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    show(waiting);
    render(<Workflows runsOnly />);
    fireEvent.click(screen.getByRole("button", { name: cancelName }));
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } }));
    await act(async () => fail(new Error("This run has already started.")));
    expect(useUi.getState().message).toBeNull();
    expect(useAttention.getState().refresh).not.toHaveBeenCalled();
  });

  it("says that a run is waiting or was cancelled where its output would be", () => {
    show(waiting);
    const { rerender } = render(<RunDetail id="20" />);
    expect(screen.getByText("Waiting to start…")).toBeTruthy();
    rerender(<Workflows agentsOnly />);
    expect(within(screen.getByRole("article", { name: "Agent ready" })).getByText("Waiting to start…")).toBeTruthy();
    act(() => show({ ...waiting, status: "cancelled" }));
    const card = within(screen.getByRole("article", { name: "Agent ready" }));
    expect(card.getByText("Not run yet")).toBeTruthy();
    expect(card.getByText("Ready")).toBeTruthy();
    expect(card.queryByText(/Cancelled/)).toBeNull();
    rerender(<RunDetail id="20" />);
    expect(screen.getByText("Cancelled before it started.")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps showing a workflow's failure after a later waiting run was cancelled", () => {
    const failed = run(19, "ready", "failed", { started: waiting.started - 60, error: "Source unavailable" });
    show({ ...waiting, status: "cancelled" }, failed);
    const { rerender } = render(<Workflows agentsOnly />);
    const card = within(screen.getByRole("article", { name: "Agent ready" }));
    expect(card.getAllByText("Failed")).toHaveLength(2);
    expect(card.getByText("Source unavailable")).toBeTruthy();
    fireEvent.click(card.getByRole("button", { name: "Open run log" }));
    expect(useUi.getState().openView).toHaveBeenCalledWith("run", "19");
    rerender(<WorkflowContext name="ready" />);
    expect(screen.getByText("Failed")).toBeTruthy();
  });

  it.each([
    ["queued", "Added"],
    ["cancelled", "Added"],
    ["running", "Started"],
    ["done", "Started"],
    ["skipped", "Started"],
  ])("labels the time of a %s run %s", (state, label) => {
    show({ ...waiting, status: state });
    render(<RunDetail id="20" />);
    const time = new Date(waiting.started * 1000).toLocaleString();
    expect(screen.getByText(time).previousElementSibling?.textContent).toBe(label);
  });

  it.each(["note", "selection"] as const)("opens the note of a %s from the run's details", async (kind) => {
    show({ ...waiting, subject: { ...meeting, kind } });
    render(<RunDetail id="20" />);
    const row = screen.getByText("Subject").parentElement!;
    fireEvent.click(within(row).getByText("Meeting 12 Dec", { selector: "button" }));
    expect(useWorkspace.getState().open).toHaveBeenCalledWith("Work/Meeting 12 Dec.md", { newTab: true });
  });

  it("opens the Board task from the run's details", () => {
    const open = vi.spyOn(boardTask, "openBoardTask").mockImplementation(() => {});
    show({ ...waiting, subject: { kind: "task", path: null, task_id: "t1", title: "Fix login" } });
    render(<RunDetail id="20" />);
    fireEvent.click(screen.getByText("Fix login", { selector: "button" }));
    expect(open).toHaveBeenCalledExactlyOnceWith("t1");
    expect(useWorkspace.getState().open).not.toHaveBeenCalled();
  });

  it.each([
    ["French", "French"],
    ["", "Left blank"],
    [null, null],
  ])("shows the person's answer %j as %j", (reply, shown) => {
    show({ ...waiting, reply });
    render(<RunDetail id="20" />);
    if (shown) expect(screen.getByText("Answer").nextElementSibling?.textContent).toBe(shown);
    else expect(screen.queryByText("Answer")).toBeNull();
  });

  it("has no subject or answer for other runs", () => {
    render(<RunDetail id="3" />);
    expect(screen.queryByText("Subject")).toBeNull();
    expect(screen.queryByText("Answer")).toBeNull();
  });
});

describe("Run now on a workflow with a question", () => {
  const runNow = () => {
    render(<Workflows />);
    const button = within(screen.getByRole("article", { name: "Agent ready" })).getByRole("button", {
      name: "Run now",
    });
    button.focus();
    fireEvent.click(button);
    return button;
  };
  beforeEach(() => useAttention.setState({ agents: [agent("ready", { ask: "Which language?" })] }));

  it.each(["French", ""])("asks first and passes on the reply %j", async (reply) => {
    runNow();
    expect(useUi.getState().prompt?.title).toBe("Which language?");
    expect(api.tesseraRun).not.toHaveBeenCalled();
    await act(async () => useUi.getState().answerText(reply));
    expect(api.tesseraRun).toHaveBeenCalledExactlyOnceWith("ready", reply);
    expect(useUi.getState().openView).toHaveBeenCalledWith("run", "42");
  });

  it("starts nothing when the person cancels, and returns to the button", async () => {
    const button = runNow();
    await act(async () => useUi.getState().answerText(null));
    expect(api.tesseraRun).not.toHaveBeenCalled();
    expect(useUi.getState().openView).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it.each(["/other", "/vault"])("starts nothing once %s was opened during the question", async (root) => {
    runNow();
    act(() => useVault.setState({ vault: { root, name: "Opened since" } }));
    await act(async () => useUi.getState().answerText("French"));
    expect(api.tesseraRun).not.toHaveBeenCalled();
  });
});

describe("workflow list actions", () => {
  it("shows a notice about the workflow state until it is dismissed", async () => {
    const notice = "Mosaic couldn't read the workflow run history and set it aside as tessera-runs.json.broken-1.";
    const dismiss = vi.spyOn(api, "tesseraDismissNotice").mockResolvedValue(null);
    useAttention.setState({
      status: { ...status, notice },
      refresh: vi.fn(async () => useAttention.setState({ status: { ...status, notice: null } })),
    });
    render(<Workflows />);
    expect(screen.getByText(notice, { exact: false })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByText(notice, { exact: false })).toBeNull());
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("warns about unknown run-on values without disabling Run now", () => {
    useAttention.setState({
      agents: [agent("ready", { run_on_unknown: ["folder", "page"] })],
    });
    render(<Workflows />);
    const card = screen.getByRole("article", { name: "Agent ready" });
    expect(
      within(card).getByText('Unknown "run-on" values: folder, page. The rest of this workflow still works.'),
    ).toBeTruthy();
    expect(within(card).getByRole("button", { name: "Run now" })).toHaveProperty("disabled", false);
  });

  it("serializes mutations and ignores a run result after the vault changes", async () => {
    let finish!: (id: number) => void;
    vi.mocked(api.tesseraRun).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<Workflows />);
    const card = screen.getByRole("article", { name: "Agent ready" });
    fireEvent.click(within(card).getByRole("button", { name: "Run now" }));
    expect(screen.getByRole("button", { name: "Pause automations" })).toHaveProperty("disabled", true);
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } }));
    await act(async () => finish(99));
    expect(useUi.getState().openView).not.toHaveBeenCalledWith("run", "99");
  });

  it("ignores stale test-trigger selections and deletion confirmations", async () => {
    render(<Workflows />);
    const card = screen.getByRole("article", { name: "Agent paused" });
    fireEvent.click(within(card).getByRole("button", { name: "Test trigger…" }));
    const picker = useUi.getState().picker!;
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } }));
    await act(async () => picker.onPick(picker.items[0]));
    expect(api.tesseraTestEvent).not.toHaveBeenCalled();
    act(() => {
      useUi.setState({ picker: null });
      useVault.setState({ vault: { root: "/vault", name: "Vault" } });
    });
    let confirm!: (accepted: boolean) => void;
    vi.mocked(useUi.getState().ask).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    fireEvent.click(screen.getByRole("button", { name: "More actions for Agent ready" }));
    const menu = useUi.getState().menu!;
    act(() => {
      void menu.items.find((item) => item.label === "Delete workflow…")?.action?.();
    });
    act(() => useVault.setState({ vault: { root: "/other", name: "Other" } }));
    await act(async () => confirm(true));
    expect(useVault.getState().remove).not.toHaveBeenCalled();
  });

  it("selects the newest result even when history arrives out of order", () => {
    useAttention.setState({
      status: {
        ...status,
        runs: [
          run(1, "ready", "successful", { started: 10, answer: "Old result" }),
          run(2, "ready", "failed", { started: 20, error: "Newest result" }),
        ],
      },
    });
    render(<Workflows agentsOnly />);
    const card = screen.getByRole("article", { name: "Agent ready" });
    expect(within(card).getByText("Newest result")).toBeTruthy();
    expect(within(card).queryByText("Old result")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: "Open run log" }));
    expect(useUi.getState().openView).toHaveBeenCalledWith("run", "2");
  });

  it("rechecks running state before deleting after confirmation", async () => {
    let confirm!: (accepted: boolean) => void;
    vi.mocked(useUi.getState().ask).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          confirm = resolve;
        }),
    );
    render(<Workflows />);
    fireEvent.click(screen.getByRole("button", { name: "More actions for Agent ready" }));
    act(() => {
      void useUi
        .getState()
        .menu!.items.find((item) => item.label === "Delete workflow…")
        ?.action?.();
    });
    act(() => useAttention.setState({ status: { ...status, runs: [...runs, run(10, "ready", "running")] } }));
    await act(async () => confirm(true));
    expect(useVault.getState().remove).not.toHaveBeenCalled();
    expect(
      screen.getAllByRole("alert").some((alert) => alert.textContent?.includes("Wait for the current run to finish")),
    ).toBe(true);
  });

  it("streams run answers and tool outcomes, retaining readable older results", async () => {
    const events: NonNullable<AgentRun["transcript"]>["events"] = [
      { kind: "text", text: "Reading **the note**." },
      { kind: "tool", id: "read", summary: "Read Other", path: "Other.md", writes: false },
    ];
    useAttention.setState({
      status: { ...status, runs: [run(77, "ready", "running", { transcript: { events, truncated: false } })] },
    });
    const { rerender } = render(<RunDetail id="77" />);
    expect((await screen.findByText("the note")).tagName).toBe("STRONG");
    fireEvent.click(screen.getByText("Read Other"));
    fireEvent.click(screen.getByRole("button", { name: "Open Other.md" }));
    expect(useWorkspace.getState().open).toHaveBeenCalledWith("Other.md", { newTab: true });
    act(() =>
      useAttention.setState({
        status: {
          ...status,
          runs: [
            run(77, "ready", "failed", {
              transcript: {
                truncated: true,
                events: [
                  ...events,
                  { kind: "tool_done", id: "read", error: "Permission denied", review: null },
                  { kind: "tool", id: "write", summary: "Proposed Other", path: "Other.md", writes: true },
                  { kind: "tool_done", id: "write", error: null, review: 9 },
                  { kind: "done", session_id: null, cost_usd: null, error: "Workflow stopped" },
                ],
              },
            }),
          ],
        },
      }),
    );
    expect(await screen.findByText("Permission denied")).toBeTruthy();
    fireEvent.click(screen.getByText("Proposed Other"));
    expect(screen.getByText("Workflow stopped")).toBeTruthy();
    expect(screen.getByText(/log was shortened/)).toBeTruthy();
    expect(screen.queryByText("Working…")).toBeNull();
    expect(screen.getByRole("button", { name: "proposed — review" })).toBeTruthy();
    act(() => useAttention.setState({ status }));
    rerender(<RunDetail id="3" />);
    expect(screen.getByText("Finished", { selector: "p" })).toBeTruthy();
  });

  it("asks for a run's transcript only when that run's output grew", async () => {
    const current = run(77, "ready", "running", {
      transcript: { events: [{ kind: "text", text: "First" }], truncated: false },
    });
    useAttention.setState({ status: { ...status, runs: [current] } });
    render(<RunDetail id="77" />);
    await screen.findByText("First");
    const fetch = vi.mocked(api.tesseraTranscript);
    const before = fetch.mock.calls.length;
    await transcriptGrew(5);
    expect(fetch.mock.calls.length).toBe(before);
    await transcriptGrew(77);
    expect(fetch.mock.calls.length).toBe(before + 1);
    expect(fetch).toHaveBeenLastCalledWith(77, "");
  });

  it("follows new run output only while the reader remains near the bottom", async () => {
    const current = run(77, "ready", "running", {
      transcript: { events: [{ kind: "text", text: "First" }], truncated: false },
    });
    useAttention.setState({ status: { ...status, runs: [current] } });
    render(<RunDetail id="77" />);
    await screen.findByText("First");
    const log = screen.getByRole("region", { name: "Run log" });
    let height = 300;
    Object.defineProperties(log, { scrollHeight: { get: () => height }, clientHeight: { value: 100 } });
    log.scrollTop = 200;
    fireEvent.scroll(log);
    // Only the transcript grows: the run's status is the same, and only the event says so.
    const append = async (text: string) => {
      useAttention.setState({
        status: {
          ...status,
          runs: [{ ...current, transcript: { events: [{ kind: "text", text }], truncated: false } }],
        },
      });
      await transcriptGrew(77);
      await screen.findByText(text);
    };
    height = 500;
    await append("Second");
    expect(log.scrollTop).toBe(500);
    log.scrollTop = 0;
    fireEvent.scroll(log);
    height = 700;
    await append("Third");
    expect(log.scrollTop).toBe(0);
    log.scrollTop = 600;
    fireEvent.scroll(log);
    height = 900;
    await append("Fourth");
    expect(log.scrollTop).toBe(900);
  });

  it("keeps changed-file failures visible and preserves review navigation", async () => {
    vi.mocked(useWorkspace.getState().open).mockRejectedValueOnce(new Error("File unavailable"));
    render(<RunDetail id="1" compact />);
    fireEvent.click(screen.getByText("Changed files"));
    fireEvent.click(screen.getByRole("button", { name: "Notes/Changed.md" }));
    expect((await screen.findByRole("alert")).textContent).toBe("File unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Open activity and reviews" }));
    expect(useUi.getState().openView).toHaveBeenCalledWith("activity");
  });

  it("renders every state and runs, pauses, tests and opens menu actions", async () => {
    render(<Workflows />);
    expect(screen.getByText("Waiting")).toBeTruthy();
    expect(screen.getByText("Waiting runs")).toBeTruthy();
    expect(screen.queryByText(/^Queued/)).toBeNull();
    expect(screen.getAllByText("Needs review").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Scheduler error").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Pause automations" }));
    await waitFor(() => expect(api.tesseraPauseAll).toHaveBeenCalledWith(true));
    const readyCard = screen.getByText("Agent ready").closest("article")!;
    fireEvent.click(within(readyCard).getByRole("button", { name: "Run now" }));
    await waitFor(() => expect(api.tesseraRun).toHaveBeenCalledWith("ready", null));

    const pausedCard = screen.getByText("Agent paused").closest("article")!;
    fireEvent.click(pausedCard.querySelector<HTMLButtonElement>("footer button:nth-child(2)")!);
    expect(useUi.getState().picker?.items.map((item) => item.id)).toEqual(["Daily/Today.md", "Other.md"]);
    await act(async () => useUi.getState().picker?.onPick(useUi.getState().picker!.items[0]));
    expect(api.tesseraTestEvent).toHaveBeenCalledWith("paused", "Daily/Today.md");

    const queuedCard = screen.getByText("Agent queued").closest("article")!;
    fireEvent.click(queuedCard.querySelector<HTMLButtonElement>("footer button:nth-child(2)")!);
    await waitFor(() => expect(api.tesseraPauseAgent).toHaveBeenCalled());

    const more = screen.getByRole("button", { name: "More actions for Agent ready" });
    await waitFor(() => expect((more as HTMLButtonElement).disabled).toBe(false));
    vi.spyOn(more, "getBoundingClientRect").mockReturnValue({ left: 10, bottom: 20 } as DOMRect);
    fireEvent.click(more);
    const menu = useUi.getState().menu!;
    expect(menu.x).toBe(10);
    menu.items.find((item) => item.label === "Edit workflow")?.action?.();
    await menu.items.find((item) => item.label === "Edit agent source")?.action?.();
    await menu.items.find((item) => item.label === "Delete workflow…")?.action?.();
    await waitFor(() => expect(useVault.getState().remove).toHaveBeenCalledWith("Agents/ready.md"));
  });

  it("preserves all nine ledger states, tool warnings, errors, and named filtering", () => {
    const states = [
      "ready",
      "queued",
      "running",
      "paused",
      "successful",
      "needs-review",
      "failed",
      "skipped",
      "cancelled",
    ];
    useAttention.setState({
      status: {
        ...status,
        runs: states.map((state, index) =>
          run(index + 1, index === 6 ? "broken" : "ready", state, {
            started: 100,
            warnings: index === 6 ? 1 : 0,
            transcript:
              index === 6
                ? {
                    truncated: false,
                    events: [
                      { kind: "tool", id: "read", summary: "Read", path: "Other.md", writes: false },
                      { kind: "tool_done", id: "read", error: "Denied", review: null },
                    ],
                  }
                : undefined,
          }),
        ),
      },
    });
    const { rerender } = render(<Workflows runsOnly />);
    const rows = screen.getByRole("table", { name: "Workflow runs" }).querySelectorAll("tbody tr");
    expect(Array.from(rows).map((row) => row.querySelector(".mds-status")?.textContent)).toEqual([
      "Cancelled",
      "Skipped",
      "Failed",
      "Needs review",
      "Completed",
      "Paused",
      "Running",
      "Waiting",
      "Ready",
    ]);
    const failed = screen.getByRole("button", { name: "Run 7" }).closest("tr")!;
    expect(failed.textContent).toContain("1 tool warning · Something failed");
    expect(screen.getByRole("button", { name: "Run 7" }).hasAttribute("aria-expanded")).toBe(false);
    rerender(<Workflows runsOnly name="broken" />);
    expect(screen.getAllByRole("row")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Run 7" })).toBeTruthy();
  });

  it("distinguishes loading, failed, empty and retained run history", () => {
    useAttention.setState({ status: null, error: null });
    render(<Workflows runsOnly />);
    expect(screen.getByRole("region", { name: "Run history" }).getAttribute("aria-busy")).toBe("true");
    expect(screen.getByText("Loading runs…")).toBeTruthy();
    act(() => useAttention.setState({ error: "History unavailable" }));
    expect(screen.getByRole("alert").textContent).toBe("History unavailable");
    expect(screen.getByText("Run history could not be loaded.")).toBeTruthy();
    act(() => useAttention.setState({ status: { ...status, runs: [] }, error: null }));
    expect(screen.getByText("No runs yet. Run a workflow to see its history here.")).toBeTruthy();
    act(() => useAttention.setState({ status, error: "Refresh failed" }));
    expect(screen.getByRole("alert").textContent).toBe("Refresh failed");
    expect(screen.getByRole("button", { name: "Run 5" })).toBeTruthy();
  });

  it("orders the Ledger by newest run and updates review status after a decision", () => {
    render(<Workflows runsOnly />);
    const rows = screen.getByRole("table", { name: "Workflow runs" }).querySelectorAll("tbody tr");
    expect(rows[0].textContent).toContain("Run 5");
    const reviewRow = screen.getByRole("button", { name: "Run 2" }).closest("tr")!;
    expect(reviewRow.textContent).toContain("Needs review");
    expect(reviewRow.textContent).toContain("1 pending change");
    fireEvent.click(screen.getByRole("button", { name: "Run 2" }));
    expect(useUi.getState().openView).toHaveBeenCalledWith("run", "2");
    act(() => useReview.setState({ pending: [] }));
    expect(reviewRow.textContent).toContain("Completed");
    expect(reviewRow.textContent).not.toContain("pending change");
  });

  it("covers named, runs-only, agents-only, paused and empty layouts", () => {
    const { rerender } = render(<Workflows name="successful" />);
    expect(screen.getByRole("heading", { name: "Agent successful" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Edit workflow" }));
    expect(screen.getByRole("heading", { name: "Edit workflow" })).toBeTruthy();
    rerender(<Workflows runsOnly />);
    expect(screen.queryByText("Create workflow")).toBeNull();
    rerender(<Workflows agentsOnly />);
    expect(screen.queryByText("Recent runs")).toBeNull();
    useAttention.setState({ status: { ...status, paused: true }, agents: [] });
    rerender(<Workflows />);
    expect(screen.getByText("All automatic workflows are paused.", { exact: false })).toBeTruthy();
    expect(screen.getByText("No workflows yet.", { exact: false })).toBeTruthy();
  });
});

describe("workflow form", () => {
  it("validates a new workflow and saves all trigger and safety options", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "create").mockResolvedValue({ path: "Agents/New workflow.md", hash: "hash", review: null });
    useAttention.setState({
      agents: [],
      refresh: vi.fn().mockImplementation(async () => {
        useAttention.setState({
          agents: [agent("new-workflow", { title: "New workflow", path: "Agents/New workflow.md" })],
        });
      }),
    });
    render(<WorkflowForm />);
    const form = document.querySelector("form")!;
    fireEvent.submit(form);
    expect((await screen.findByRole("alert")).textContent).toContain("Describe what the agent should do.");
    await user.type(screen.getByLabelText("Name"), "New workflow");
    await user.type(screen.getByLabelText("Instructions"), "Summarize the project");
    fireEvent.change(screen.getByLabelText("Review behavior"), { target: { value: "folders" } });
    fireEvent.submit(form);
    expect((await screen.findByRole("alert")).textContent).toContain("Choose at least one folder");
    fireEvent.click(screen.getByRole("button", { name: "Choose May change without review" }));
    fireEvent.click(screen.getByLabelText("Run on a schedule"));
    fireEvent.change(screen.getByLabelText("Schedule"), { target: { value: "every" } });
    fireEvent.change(screen.getByLabelText("Hours"), { target: { value: "4" } });
    fireEvent.click(screen.getByLabelText("Run when a Markdown note is created"));
    fireEvent.click(screen.getByRole("button", { name: "Choose Event folders" }));
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "sonnet" } });
    fireEvent.click(screen.getByLabelText("Can use the web (search and fetch pages)"));
    fireEvent.submit(form);
    await waitFor(() => expect(api.create).toHaveBeenCalled());
    const content = vi.mocked(api.create).mock.calls[0][1];
    expect(content).toContain("schedule: every 4h");
    expect(content).toContain("created in /");
    expect(content).toContain("may-change:");
    expect(content).toContain("web: true");
    // Made by the person in the form: it may run on its own as written.
    expect(api.tesseraApprove).toHaveBeenCalledWith([{ path: "Agents/New workflow.md", hash: "hash" }]);
  });

  it("loads and updates an existing workflow with custom source settings", async () => {
    const custom = agent("custom", {
      schedule: "0 9 * * 1",
      on: ["tagged #ready", "created in Projects/"],
      model: "future-model",
      may_change: ["Projects"],
      web: true,
    });
    useAttention.setState({ agents: [custom], refresh: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "read").mockResolvedValue({
      path: custom.path,
      kind: "markdown",
      size: 10,
      mtime: 1,
      hash: "old",
      content: "---\nname: custom\n---\nBody",
      review: null,
    });
    vi.spyOn(api, "write").mockResolvedValue({ path: custom.path, hash: "new", review: null });
    const done = vi.fn();
    render(<WorkflowForm agent={custom} onDone={done} />);
    await waitFor(() => expect(api.read).toHaveBeenCalled());
    expect(screen.getByText("Custom events preserved:", { exact: false })).toBeTruthy();
    expect(screen.getByText("Custom schedule preserved:", { exact: false })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Instructions"), { target: { value: "Updated instructions" } });
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(api.write).toHaveBeenCalled());
    expect(done).toHaveBeenCalled();
    expect(api.tesseraApprove).toHaveBeenCalledWith([{ path: custom.path, hash: "new" }]);
  });

  it("refuses a title whose name another workflow has, or that has no letter or digit", async () => {
    const user = userEvent.setup();
    const create = vi.spyOn(api, "create");
    useAttention.setState({
      agents: [agent("weekly-review", { title: "weekly-review", path: "Agents/weekly-review/SKILL.md" })],
    });
    render(<WorkflowForm />);
    await user.type(screen.getByLabelText("Instructions"), "Sum up");
    for (const [title, message] of [
      ["Weekly-Review", "“weekly-review” already has the name weekly-review."],
      ["🎉🎉", "Use at least one letter or number in the title."],
    ]) {
      await user.clear(screen.getByLabelText("Name"));
      await user.type(screen.getByLabelText("Name"), title);
      fireEvent.submit(document.querySelector("form")!);
      await waitFor(() => expect(screen.getByRole("alert").textContent).toContain(message));
    }
    expect(create).not.toHaveBeenCalled();
  });

  it("says why when the saved workflow isn't listed, and closes so it isn't saved twice", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "create").mockResolvedValue({ path: "Agents/Digest.md", hash: "hash", review: null });
    vi.spyOn(api, "mirrorAgents").mockResolvedValue({ written: [], removed: [], skipped: [] });
    useAttention.setState({ agents: [], refresh: vi.fn().mockResolvedValue(undefined) });
    const done = vi.fn();
    render(<WorkflowForm onDone={done} />);
    await user.type(screen.getByLabelText("Name"), "Digest");
    await user.type(screen.getByLabelText("Instructions"), "Sum up");
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(useUi.getState().message?.text).toContain("doesn't list it as a workflow");
    expect(useUi.getState().openView).not.toHaveBeenCalled();
  });

  it("reloads a source that changed underneath and saves the form's changes onto it", async () => {
    const custom = agent("custom", { schedule: "daily 08:00" });
    useAttention.setState({ agents: [custom], refresh: vi.fn().mockResolvedValue(undefined) });
    const file = (hash: string, content: string) => ({
      path: custom.path,
      kind: "markdown" as const,
      size: 10,
      mtime: 1,
      hash,
      content,
      review: null,
    });
    const read = vi
      .spyOn(api, "read")
      .mockResolvedValueOnce(file("old", "---\nname: custom\nschedule: daily 08:00\n---\nBody"))
      .mockResolvedValueOnce(
        file("newer", "---\nname: custom\nschedule: daily 08:00\nnote: added elsewhere\n---\nBody"),
      );
    const write = vi
      .spyOn(api, "write")
      .mockRejectedValueOnce({ code: "conflict", message: "Agents/custom.md changed", current_hash: "newer" })
      .mockResolvedValue({ path: custom.path, hash: "saved", review: null });
    const done = vi.fn();
    render(<WorkflowForm agent={custom} onDone={done} />);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    fireEvent.change(screen.getByLabelText("Model"), { target: { value: "sonnet" } });
    fireEvent.submit(document.querySelector("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "Reload source and keep my changes" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByLabelText("Model")).toHaveProperty("value", "sonnet");
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(done).toHaveBeenCalled());
    const [, content, hash] = write.mock.calls[1];
    expect(hash).toBe("newer");
    expect(content).toContain("note: added elsewhere");
    expect(content).toContain("model: sonnet");
  });

  it("keeps a hand-written settings scope when the Board switch is turned on", async () => {
    const custom = agent("custom", { may_change: ["Projects", "settings:"] });
    useAttention.setState({ agents: [custom], refresh: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "read").mockResolvedValue({
      path: custom.path,
      kind: "markdown",
      size: 10,
      mtime: 1,
      hash: "old",
      content: '---\nname: custom\nmay-change:\n  - Projects\n  - "settings:"\n---\nBody',
      review: null,
    });
    vi.spyOn(api, "write").mockResolvedValue({ path: custom.path, hash: "new", review: null });
    render(<WorkflowForm agent={custom} onDone={vi.fn()} />);
    await waitFor(() => expect(api.read).toHaveBeenCalled());
    const toggle = screen.getByRole("switch", { name: "Can change Board and calendar" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    fireEvent.submit(document.querySelector("form")!);
    await waitFor(() => expect(api.write).toHaveBeenCalled());
    const content = vi.mocked(api.write).mock.calls[0][1] as string;
    const props = parseYaml(/^---\n([\s\S]*?)\n---/.exec(content)![1]);
    expect(props["may-change"]).toEqual(["Projects", "settings:", "planner:"]);
  });
});
