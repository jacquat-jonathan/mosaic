// @vitest-environment jsdom
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { Agent, PlannerEpic, PlannerSummary, PlannerTask } from "../../ipc/types";
import { api } from "../../ipc/api";
import { useAttention } from "../../state/attention";
import { NO_FILTERS, useBoardViews } from "../../state/boardViews";
import { openBoardTask } from "../../state/boardTask";
import * as watch from "../../state/runOnWatch";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { useWorkspace } from "../../state/workspace";
import type { TaskDraft } from "./TaskEditor";

/** Whether the mocked editor has unsaved edits. Its `leave` asks like the real one. */
const editorDraft = vi.hoisted(() => ({ dirty: false }));
vi.mock("./TaskEditor", () => ({
  TaskEditor: ({
    task,
    onClose,
    onChanged,
    onSelect,
    onDraft,
  }: {
    task: PlannerTask;
    onClose(): void;
    onChanged(task: PlannerTask | null): void;
    onSelect?(id: string): void;
    onDraft?(draft: TaskDraft | null): void;
  }) => {
    // Like the real editor, the draft is reported from an effect once the fields are edited, and withdrawn
    // by its cleanup. Reporting it from the click instead raced the previous editor's unmount cleanup,
    // which React may run after a query has already seen the new editor.
    const [edited, setEdited] = useState(false);
    const draft: TaskDraft = {
      dirty: () => editorDraft.dirty,
      leave: async () => {
        if (!editorDraft.dirty) return true;
        const ok = await useUi.getState().ask({
          title: "Discard task changes?",
          body: "",
          confirmLabel: "Discard changes",
          danger: true,
        });
        if (ok) {
          editorDraft.dirty = false;
          setEdited(false);
        }
        return ok;
      },
    };
    // biome-ignore lint/correctness/useExhaustiveDependencies: one draft per edit, as the real editor keeps one
    useEffect(() => {
      if (!edited) return;
      onDraft?.(draft);
      return () => onDraft?.(null);
    }, [edited, onDraft]);
    return (
      <aside data-testid="task-editor">
        Editing {task.title}
        <button type="button" onClick={onClose}>
          Close task editor
        </button>
        <button type="button" onClick={() => onChanged(null)}>
          Changed task
        </button>
        <button
          type="button"
          onClick={() => {
            editorDraft.dirty = true;
            setEdited(true);
          }}
        >
          Edit task
        </button>
        <button type="button" onClick={() => onSelect?.("t4")}>
          Open subtask
        </button>
      </aside>
    );
  },
}));
vi.mock("./EpicEditor", () => ({
  EpicHistoryDialog: ({ epic, onClose }: { epic: PlannerEpic; onClose(): void }) => (
    <section role="dialog">
      <div data-testid="activity">History {epic.id}</div>
      <button type="button" aria-label="Close epic history" onClick={onClose}>
        Close
      </button>
    </section>
  ),
  EpicEditor: ({ epic, onClose, onDone }: { epic: PlannerEpic | null; onClose(): void; onDone(): void }) => (
    <aside data-testid="epic-editor">
      {epic ? `Editing ${epic.title}` : "New epic editor"}
      <button type="button" onClick={onClose}>
        Close epic editor
      </button>
      <button type="button" onClick={onDone}>
        Save epic editor
      </button>
    </aside>
  ),
}));
vi.mock("./ActivityTimeline", () => ({
  ActivityTimeline: ({ id }: { id: string }) => <div data-testid="activity">History {id}</div>,
}));

import { ContextMenu } from "../ContextMenu";
import { BoardView } from "./BoardView";
import { PLANNER_ANNOUNCER_ID } from "./plannerAnnouncer";

const epic = (id: string, position: number, overrides: Partial<PlannerEpic> = {}): PlannerEpic => ({
  id,
  title: `Epic ${id}`,
  description: "",
  color: id === "e1" ? "#f00" : "#0a0",
  position,
  revision: 1,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
  archived_at: null,
  trashed_at: null,
  ...overrides,
});

const task = (id: string, status: PlannerTask["status"], overrides: Partial<PlannerTask> = {}): PlannerTask => ({
  id,
  epic_id: "e1",
  parent_id: null,
  title: `Task ${id}`,
  description: `Description ${id}`,
  status,
  due_date: "2026-11-01",
  estimate_minutes: 30,
  position: Number(id.replace(/\D/g, "") || 1) * 1024,
  revision: 1,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
  completed_at: status === "done" ? "2026-10-02T00:00:00Z" : null,
  archived_at: null,
  trashed_at: null,
  remind_at: null,
  blocked_by: [],
  recurrence_rule: null,
  repeated_as: null,
  ...overrides,
});

const activeEpics = [epic("e1", 1024), epic("e2", 2048)];
const activeTasks = [
  task("t1", "new"),
  task("t2", "in-progress", { epic_id: "e2" }),
  task("t3", "done", { epic_id: null }),
  task("t4", "new", { parent_id: "t1", title: "Child open" }),
  task("t5", "done", { parent_id: "t1", title: "Child done" }),
];
const summary: PlannerSummary = {
  schema_version: 1,
  revision: 1,
  epics: 2,
  tasks: 5,
  work_sessions: 0,
  events: 0,
  is_empty: false,
};
/** The Board's columns as core returns them, with these limits. */
const columns = (limits: Partial<Record<PlannerTask["status"], number>> = {}) =>
  (["new", "blocked", "in-progress", "in-qa", "done"] as const).map((status) => ({
    status,
    tasks: 0,
    limit: limits[status] ?? null,
  }));
const stubLoads = () => {
  vi.spyOn(api, "plannerSummary").mockResolvedValue(summary);
  vi.spyOn(api, "plannerBoardColumns").mockResolvedValue(columns());
  vi.spyOn(api, "plannerEpics").mockImplementation(async (historical, trashed) => {
    if (!historical) return activeEpics;
    return trashed
      ? [epic("deleted", 1, { archived_at: "2026-10-02", trashed_at: "2026-10-03" })]
      : [epic("archived", 1, { archived_at: "2026-10-02" })];
  });
  vi.spyOn(api, "plannerTasks").mockImplementation(async (historical, trashed) => {
    if (!historical) return activeTasks;
    return trashed
      ? [task("deleted-task", "new", { epic_id: "deleted", archived_at: "2026-10-02", trashed_at: "2026-10-03" })]
      : [task("archived-task", "new", { epic_id: "archived", archived_at: "2026-10-02" })];
  });
};

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  vi.stubGlobal("URL", {
    createObjectURL: vi.fn(() => "blob:test"),
    revokeObjectURL: vi.fn(),
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  useVault.setState({ vault: { root: "/vault", name: "Vault" } });
  useBoardViews.setState({ root: "", views: [], filters: NO_FILTERS, epicNames: {} });
  useUi.setState({ confirm: null, prompt: null });
  editorDraft.dirty = false;
  stubLoads();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a reminder on a card", () => {
  const at = "2099-01-05T08:00:00Z";
  const chip = (name: string) => screen.getByRole("article", { name }).querySelector(".reminder-chip");

  it("shows a bell with the time on open tasks, not on done or archived ones", async () => {
    vi.mocked(api.plannerTasks).mockImplementation(async (historical) =>
      historical
        ? [task("archived-task", "new", { epic_id: "archived", archived_at: "2026-10-02", remind_at: at })]
        : [
            task("t1", "new", { remind_at: at }),
            task("t2", "in-progress", { epic_id: "e2" }),
            task("t3", "done", { remind_at: at }),
          ],
    );
    render(<BoardView />);
    await screen.findByText("Task t1");
    expect(chip("Task t1")?.textContent).toMatch(/^Reminder /);
    expect(chip("Task t1")?.getAttribute("title")).toMatch(/^Reminder /);
    expect(chip("Task t2")).toBeNull();
    expect(chip("Task t3")).toBeNull();

    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    expect(chip("Task archived-task")).toBeNull();
  });
});

describe("a task opened from elsewhere", () => {
  const request = (id: string) => act(async () => openBoardTask(id));
  const editor = () => screen.queryByTestId("task-editor")?.textContent ?? null;
  beforeEach(() =>
    useWorkspace.setState({
      panes: [{ id: "p", tabs: ["mosaic:run/1"], active: "mosaic:run/1" }],
      focused: "p",
      buffers: {},
    }),
  );

  it("is selected once the Board has loaded", async () => {
    await request("t2");
    render(<BoardView />);
    await waitFor(() => expect(editor()).toContain("Task t2"));
    expect(api.plannerTasks).toHaveBeenCalledTimes(1);
  });

  it("is selected on a Board that is already open, even if filters, a closed lane or the archive hide it", async () => {
    render(<BoardView />);
    await screen.findByText("Task t1");
    fireEvent.click(screen.getByRole("button", { name: "Collapse Epic e2" }));
    fireEvent.change(screen.getByLabelText("Search planner tasks"), { target: { value: "nothing" } });
    await request("t2");
    await waitFor(() => expect(editor()).toContain("Task t2"));
    expect(screen.getByRole("article", { name: "Task t2" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    expect(editor()).toBeNull();
    await request("t1");
    await waitFor(() => expect(editor()).toContain("Task t1"));
    expect(screen.getByLabelText("Planner lifecycle view")).toHaveProperty("value", "active");
  });

  it("just opens the Board when the task is no longer on it, and isn't selected if it comes back", async () => {
    await request("gone");
    render(<BoardView />);
    await screen.findByText("Task t1");
    expect(editor()).toBeNull();
    vi.mocked(api.plannerTasks).mockResolvedValue([...activeTasks, task("gone", "new")]);
    cleanup();
    render(<BoardView />);
    await screen.findByText("Task gone");
    expect(editor()).toBeNull();
  });

  it("is selected by Retry after the Board failed to load, but by nothing else", async () => {
    vi.mocked(api.plannerTasks).mockRejectedValueOnce(new Error("Planner is busy"));
    await request("t2");
    const first = render(<BoardView />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await waitFor(() => expect(editor()).toContain("Task t2"));
    // Retry otherwise moves the focus to the heading, away from the task's editor.
    expect(document.activeElement).not.toBe(screen.getByRole("heading", { name: "Board" }));
    first.unmount();

    vi.mocked(api.plannerTasks).mockRejectedValueOnce(new Error("Planner is busy"));
    await request("t1");
    const second = render(<BoardView />);
    await screen.findByRole("button", { name: "Retry" });
    second.unmount();
    render(<BoardView />);
    await screen.findByText("Task t1");
    expect(editor()).toBeNull();
  });

  it("is forgotten when the person leaves the Board, or chooses the archive, before it has loaded", async () => {
    let finish!: (tasks: PlannerTask[]) => void;
    const slow = () =>
      vi.mocked(api.plannerTasks).mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
    slow();
    await request("t2");
    const first = render(<BoardView />);
    await act(async () => useWorkspace.getState().activate("p", "mosaic:run/1"));
    first.unmount();
    await act(async () => finish(activeTasks));
    await act(async () => useWorkspace.getState().activate("p", "mosaic:board"));
    const second = render(<BoardView />);
    await screen.findByText("Task t1");
    expect(editor()).toBeNull();
    second.unmount();

    slow();
    await request("t2");
    render(<BoardView />);
    const lifecycle = screen.getByLabelText("Planner lifecycle view");
    fireEvent.change(lifecycle, { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    fireEvent.change(lifecycle, { target: { value: "active" } });
    await screen.findByText("Task t1");
    expect(editor()).toBeNull();
  });

  it("is never selected in another vault", async () => {
    await request("t2");
    useVault.setState({ vault: { root: "/other", name: "Other" } });
    render(<BoardView />);
    await screen.findByText("Task t2");
    expect(editor()).toBeNull();
  });
});

describe("the menu of a task", () => {
  const plan: Agent = {
    name: "plan",
    title: "Plan",
    description: "",
    path: "Agents/plan.md",
    skill_folder: false,
    schedule: null,
    on: [],
    model: null,
    may_change: [],
    web: false,
    run_on: ["task"],
    run_on_unknown: [],
    ask: null,
    instructions: "",
  };
  const card = (title: string) => screen.findByRole("article", { name: title });
  const editor = () => screen.queryByTestId("task-editor")?.textContent ?? null;
  const labels = async () => {
    await screen.findByRole("menu");
    // The label alone: the card's own Schedule… also shows its key.
    return screen.getAllByRole("menuitem").map((item) => item.querySelector(".mds-context-label")?.textContent);
  };
  const choose = (name: string) => fireEvent.click(screen.getByRole("menuitem", { name }));
  beforeEach(() => {
    useUi.setState({ menu: null, message: null });
    useAttention.setState({ agents: [plan] });
    vi.spyOn(api, "tesseraRunOn").mockResolvedValue({ id: 7, waiting: false });
    vi.spyOn(watch, "watchRunOn").mockImplementation(() => {});
    render(
      <>
        <BoardView />
        <ContextMenu />
      </>,
    );
  });
  afterEach(() => {
    useUi.setState({ menu: null });
    useAttention.setState({ agents: [] });
  });

  it("opens at the pointer on a card, and opens the task or runs a workflow on it", async () => {
    fireEvent.click(await card("Task t2"));
    // False: the system's own menu stays closed.
    expect(fireEvent.contextMenu(await card("Task t1"), { clientX: 40, clientY: 50 })).toBe(false);
    expect(await labels()).toEqual(["Open", "Schedule…", "Run workflow"]);
    expect(useUi.getState().menu).toMatchObject({ x: 40, y: 50 });
    expect(editor()).toContain("Task t2");

    choose("Run workflow");
    choose("Plan");
    await waitFor(() =>
      expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith(
        "plan",
        { kind: "task", id: "t1", title: "Task t1" },
        null,
        "",
      ),
    );
    expect(screen.queryByRole("menu")).toBeNull();
    expect(editor()).toContain("Task t2");

    fireEvent.contextMenu(screen.getByText("Description t1"));
    await labels();
    choose("Open");
    expect(editor()).toContain("Task t1");
  });

  it("acts on the subtask under the pointer, not on its card", async () => {
    await card("Task t1");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Child open" }));
    expect(await labels()).toEqual(["Open", "Schedule…", "Run workflow"]);
    choose("Run workflow");
    choose("Plan");
    await waitFor(() =>
      expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith(
        "plan",
        { kind: "task", id: "t4", title: "Child open" },
        null,
        "",
      ),
    );
    expect(editor()).toBeNull();
    fireEvent.contextMenu(screen.getByRole("checkbox", { name: "Mark Child done not done" }));
    await labels();
    choose("Open");
    expect(editor()).toContain("Child done");
  });

  it.each([
    ["Shift+F10", { key: "F10", shiftKey: true }],
    ["the ContextMenu key", { key: "ContextMenu" }],
  ])("opens with %s under the focused card or subtask", async (_name, key) => {
    const move = vi.spyOn(api, "movePlannerTask");
    const parent = await card("Task t1");
    const child = screen.getByRole("button", { name: "Child open" });
    parent.getBoundingClientRect = () => new DOMRect(10, 20, 200, 100);
    child.getBoundingClientRect = () => new DOMRect(30, 60, 100, 20);
    parent.focus();
    expect(fireEvent.keyDown(parent, key)).toBe(false);
    await labels();
    expect(useUi.getState().menu).toMatchObject({ x: 10, y: 120 });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(parent);
    expect(editor()).toBeNull();

    child.focus();
    expect(fireEvent.keyDown(child, key)).toBe(false);
    await labels();
    expect(useUi.getState().menu).toMatchObject({ x: 30, y: 80 });
    choose("Open");
    expect(editor()).toContain("Child open");
    expect(move).not.toHaveBeenCalled();
  });

  it("doesn't open, complete or drag the task when Control-click opened the menu, as on WebKit", async () => {
    const complete = vi.spyOn(api, "completePlannerTask");
    const parent = await card("Task t1");
    const dataTransfer = { setData: vi.fn(), effectAllowed: "" };
    const press = { button: 0, ctrlKey: true, detail: 1 };
    for (const target of [
      screen.getByText("Description t1"),
      screen.getByRole("button", { name: "Task t1" }),
      screen.getByRole("button", { name: "Child open" }),
      screen.getByRole("checkbox", { name: "Mark Child open done" }),
    ]) {
      fireEvent.mouseDown(target, press);
      fireEvent.contextMenu(target, press);
      fireEvent.dragStart(parent, { dataTransfer });
      fireEvent.click(target, press);
      expect(await labels()).toEqual(["Open", "Schedule…", "Run workflow"]);
      expect(editor()).toBeNull();
      act(() => useUi.getState().hideMenu());
    }
    expect(complete).not.toHaveBeenCalled();
    expect(dataTransfer.setData).not.toHaveBeenCalled();

    // The keyboard and the next press work as before.
    fireEvent.click(screen.getByRole("button", { name: "Child open" }), { detail: 0 });
    expect(editor()).toContain("Child open");
    fireEvent.mouseDown(parent);
    fireEvent.dragStart(parent, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledOnce();
    fireEvent.click(parent, { detail: 1 });
    expect(editor()).toContain("Task t1");
  });

  it("leaves F10 alone without Shift", async () => {
    expect(fireEvent.keyDown(await card("Task t1"), { key: "F10" })).toBe(true);
    expect(useUi.getState().menu).toBeNull();
  });

  it("only opens archived and deleted tasks, also when just their epic or parent is archived", async () => {
    await card("Task t1");
    vi.mocked(api.plannerTasks).mockImplementation(async (_historical, trashed) =>
      trashed
        ? [task("deleted-task", "new", { epic_id: "deleted", archived_at: "2026-10-02", trashed_at: "2026-10-03" })]
        : [
            task("archived-task", "new", { epic_id: null, archived_at: "2026-10-02" }),
            task("in-archived-epic", "new", { epic_id: "archived" }),
            task("child", "new", { epic_id: null, parent_id: "archived-task" }),
          ],
    );
    const lifecycle = screen.getByLabelText("Planner lifecycle view");
    const onlyOpens = async (element: HTMLElement) => {
      fireEvent.contextMenu(element);
      expect(await labels()).toEqual(["Open"]);
      act(() => useUi.getState().hideMenu());
    };
    fireEvent.change(lifecycle, { target: { value: "archived" } });
    await onlyOpens(await card("Task archived-task"));
    await onlyOpens(await card("Task in-archived-epic"));
    await onlyOpens(screen.getByRole("button", { name: "Task child" }));
    fireEvent.change(lifecycle, { target: { value: "trash" } });
    await onlyOpens(await card("Task deleted-task"));
  });
});

describe("planner board", () => {
  it("loads lanes, filters, collapses, selects and edits parent and child task cards", async () => {
    render(<BoardView />);
    await screen.findByText("Task t1");
    expect(screen.getByText("1/2 subtasks")).toBeTruthy();
    expect(screen.getAllByText("Due 2026-11-01").length).toBeGreaterThan(0);
    const card = screen.getByText("Task t1").closest("article")!;
    fireEvent.click(card);
    expect(screen.getByTestId("task-editor").textContent).toContain("Task t1");
    fireEvent.click(screen.getByRole("button", { name: "Close task editor" }));
    fireEvent.keyDown(card, { key: "Enter" });
    fireEvent.keyDown(card, { key: " " });
    fireEvent.keyDown(card, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Child open" }));
    expect(screen.getByTestId("task-editor").textContent).toContain("Child open");
    fireEvent.click(screen.getByRole("button", { name: "Changed task" }));

    const search = screen.getByLabelText("Search planner tasks");
    await userEvent.type(search, "Description t2");
    expect(screen.queryByText("Task t1")).toBeNull();
    await userEvent.clear(search);
    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "done" } });
    fireEvent.change(screen.getByLabelText("Filter by epic"), { target: { value: "__unassigned" } });
    expect(screen.getByText("Task t3")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Filter by epic"), { target: { value: "e1" } });
    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "" } });

    const collapse = screen.getAllByRole("button", { expanded: true })[0];
    fireEvent.click(collapse);
    expect(collapse.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(collapse);
  });

  it("remembers collapsed epics per vault across remounts", async () => {
    const first = render(<BoardView />);
    await screen.findByText("Task t1");
    expect(screen.getByRole("region", { name: "Epic e1 tasks" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Epic e1" }));
    expect(screen.queryByRole("region", { name: "Epic e1 tasks" })).toBeNull();
    first.unmount();

    const second = render(<BoardView />);
    await screen.findByRole("button", { name: "Expand Epic e1" });
    expect(screen.getByRole("button", { name: "Collapse Epic e2" })).toBeTruthy();
    second.unmount();

    useVault.setState({ vault: { root: "/other", name: "Other" } });
    const other = render(<BoardView />);
    await screen.findByRole("button", { name: "Collapse Epic e1" });
    other.unmount();

    useVault.setState({ vault: { root: "/vault", name: "Vault" } });
    render(<BoardView />);
    fireEvent.click(await screen.findByRole("button", { name: "Expand Epic e1" }));
    expect(screen.getByRole("button", { name: "Collapse Epic e1" })).toBeTruthy();
    expect(localStorage.getItem("mosaic:board-collapsed:/vault")).toBeNull();
  });

  it("creates tasks and epics and opens history", async () => {
    const askText = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(" ").mockResolvedValueOnce(" New item ");
    useUi.setState({ askText });
    const createTask = vi
      .spyOn(api, "createPlannerTask")
      .mockResolvedValue(task("new-task", "new", { title: "New item" }));
    render(<BoardView />);
    await screen.findByText("Task t1");
    const newTask = screen.getByRole("button", { name: "New task" });
    fireEvent.click(newTask);
    fireEvent.click(newTask);
    fireEvent.click(newTask);
    await waitFor(() =>
      expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ title: "New item", epic_id: null })),
    );
    fireEvent.click(screen.getByRole("button", { name: "New epic" }));
    expect(screen.getByTestId("epic-editor")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close epic editor" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save epic editor" }));
    fireEvent.click(screen.getAllByRole("button", { name: "History" })[0]);
    expect(screen.getByTestId("activity")).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("dialog"));
    fireEvent.click(screen.getByRole("button", { name: "Close epic history" }));
  });

  it("moves and completes tasks through drag, subtask toggles and future-session decisions", async () => {
    const move = vi.spyOn(api, "movePlannerTask").mockImplementation(async (_id, input) => {
      const current = activeTasks.find((item) => item.id === _id)!;
      return {
        ...current,
        epic_id: input.epic_id === undefined ? current.epic_id : input.epic_id,
        status: input.status,
        position: input.position,
        revision: 2,
      };
    });
    const reopen = vi.spyOn(api, "reopenPlannerTask").mockImplementation(async (id) => ({
      ...activeTasks.find((item) => item.id === id)!,
      status: "new",
      revision: 2,
    }));
    const complete = vi.spyOn(api, "completePlannerTask").mockImplementation(async (id) => ({
      ...activeTasks.find((item) => item.id === id)!,
      status: "done",
      revision: 2,
    }));
    vi.spyOn(api, "plannerWorkSessions").mockResolvedValue([
      {
        id: "future",
        task_id: "t1",
        all_day: true,
        start_value: "2099-01-01",
        end_value: "2099-01-02",
        timezone: "UTC",
        state: "planned",
        revision: 1,
        created_at: "",
        updated_at: "",
      },
    ]);
    const ask = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    useUi.setState({ ask });
    render(<BoardView />);
    await screen.findByText("Task t1");

    fireEvent.click(screen.getByLabelText("Mark Child open done"));
    await waitFor(() => expect(complete).toHaveBeenCalled());
    fireEvent.click(screen.getByLabelText("Mark Child done not done"));
    await waitFor(() => expect(reopen).toHaveBeenCalled());

    const source = screen.getByText("Task t2").closest("article")!;
    const data = new Map<string, string>();
    const dt = {
      types: ["application/x-mosaic-planner-task"],
      effectAllowed: "",
      dropEffect: "",
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
    };
    fireEvent.dragStart(source, { dataTransfer: dt });
    const targetColumn = screen.getByLabelText("Epic e1: Blocked");
    fireEvent.dragOver(targetColumn, { dataTransfer: dt });
    fireEvent.drop(targetColumn, { dataTransfer: dt });
    await waitFor(() => expect(move).toHaveBeenCalled());
    fireEvent.dragLeave(targetColumn, { dataTransfer: dt, relatedTarget: document.body });

    data.set("application/x-mosaic-planner-task", "t2");
    fireEvent.dragOver(screen.getByText("Task t1").closest("article")!, { dataTransfer: dt });
    fireEvent.drop(screen.getByText("Task t1").closest("article")!, { dataTransfer: dt });
    await waitFor(() => expect(move.mock.calls.length).toBeGreaterThan(1));
  });

  it("persists card ordering within the same status column", async () => {
    const moved = task("t6", "new", { position: 4096 });
    vi.spyOn(api, "plannerTasks").mockResolvedValue([...activeTasks, moved]);
    const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue({ ...moved, position: 0, revision: 2 });
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task t6" });
    fireEvent.drop(screen.getByRole("article", { name: "Task t1" }), {
      dataTransfer: {
        types: ["application/x-mosaic-planner-task"],
        getData: () => "t6",
      },
    });
    await waitFor(() =>
      expect(move).toHaveBeenCalledWith(
        "t6",
        expect.objectContaining({
          expected_revision: 1,
          epic_id: "e1",
          parent_id: null,
          status: "new",
          before_id: "t1",
        }),
      ),
    );
  });

  it("leaves renumbering to the core when a card is dropped between cards with no gap left", async () => {
    const tight = task("t7", "new", { position: 1025 }),
      moved = task("t6", "new", { position: 4096 });
    vi.spyOn(api, "plannerTasks").mockResolvedValue([...activeTasks, tight, moved]);
    const move = vi
      .spyOn(api, "movePlannerTask")
      .mockImplementation(async (id, input) => ({ ...(id === "t6" ? moved : tight), ...input, revision: 2 }));
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task t7" });
    fireEvent.drop(screen.getByRole("article", { name: "Task t7" }), {
      dataTransfer: { types: ["application/x-mosaic-planner-task"], getData: () => "t6" },
    });
    // One atomic move: a conflict halfway can't leave the column half-renumbered.
    await waitFor(() => expect(move).toHaveBeenCalledOnce());
    expect(move.mock.calls.map(([id, input]) => [id, input.before_id])).toEqual([["t6", "t7"]]);
  });

  it("archives the tasks picked in one column and leaves the epic active", async () => {
    const done = [task("d1", "done"), task("d2", "done", { revision: 4 }), task("d3", "done")];
    vi.spyOn(api, "plannerTasks").mockImplementation(async (historical) =>
      historical ? [] : [...activeTasks, ...done],
    );
    const archiveTask = vi
      .spyOn(api, "archivePlannerTask")
      .mockImplementation(async (id) => ({ ...done.find((item) => item.id === id)!, archived_at: "x" }));
    const archiveEpic = vi.spyOn(api, "archivePlannerEpic");
    render(<BoardView />);
    await screen.findByText("Task d1");
    expect(screen.queryByLabelText("Select tasks in Epic e1: Blocked")).toBeNull();
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: Done"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Archiving takes subtasks along");
    expect(screen.getByRole("status").textContent).toBe("3 of 3 tasks selected");
    fireEvent.click(screen.getByRole("button", { name: "Select none" }));
    expect(screen.getByRole("button", { name: "Archive 0 tasks" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Task d2" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Task d3" }));
    fireEvent.click(screen.getByRole("button", { name: "Archive 2 tasks" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(archiveTask.mock.calls).toEqual([
      ["d2", 4],
      ["d3", 1],
    ]);
    expect(archiveEpic).not.toHaveBeenCalled();
  });

  it("adds the picked tasks to the to-do list, skipping ones already there", async () => {
    const done = [task("d1", "done"), task("d2", "done")];
    vi.spyOn(api, "plannerTasks").mockImplementation(async (historical) =>
      historical ? [] : [...activeTasks, ...done],
    );
    vi.spyOn(api, "plannerTodos").mockResolvedValue([
      {
        id: "todo-1",
        title: "",
        task_id: "d1",
        position: 1024,
        revision: 1,
        created_at: "x",
        updated_at: "x",
        completed_at: null,
        remind_at: null,
        section_id: null,
      },
    ]);
    const create = vi.spyOn(api, "createPlannerTodo").mockImplementation(async (input) => ({
      id: "todo-2",
      title: "",
      task_id: input.task_id ?? null,
      position: 2048,
      revision: 1,
      created_at: "x",
      updated_at: "x",
      completed_at: null,
      remind_at: null,
      section_id: input.section_id ?? null,
    }));
    const archiveTask = vi.spyOn(api, "archivePlannerTask");
    const openView = vi.fn();
    useUi.setState({ openView } as never);
    render(<BoardView />);
    await screen.findByText("Task d1");
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: Done"));
    fireEvent.click(await screen.findByRole("button", { name: "Add 2 tasks to to-do list" }));
    expect(await screen.findByText(/Added 1 task to your to-do list\. 1 was already there\./)).toBeTruthy();
    expect(create.mock.calls).toEqual([[{ title: "", task_id: "d2" }]]);
    expect(archiveTask).not.toHaveBeenCalled();
    // The notice shows as the dialog closes, but the Board stays hidden from assistive technology until
    // the dialog's effect cleanup runs after that render: wait for the button to be reachable.
    fireEvent.click(await screen.findByRole("button", { name: "Open to-do list" }));
    expect(openView).toHaveBeenCalledWith("todo");
  });

  it("archives every task it can and reports the ones that failed", async () => {
    const done = [task("d1", "done"), task("d2", "done")];
    vi.spyOn(api, "plannerTasks").mockImplementation(async (historical) =>
      historical ? [] : [...activeTasks, ...done],
    );
    const archiveTask = vi.spyOn(api, "archivePlannerTask").mockImplementation(async (id) => {
      if (id === "d1") throw new Error("stale revision");
      return { ...done[1], archived_at: "x" };
    });
    render(<BoardView />);
    await screen.findByText("Task d1");
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: Done"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive 2 tasks" }));
    expect(await screen.findByText(/1 of 2 tasks could not be archived\. Task d1: stale revision/)).toBeTruthy();
    expect(archiveTask).toHaveBeenCalledTimes(2);
  });

  it("reorders, archives, restores and deletes epics across lifecycle views", async () => {
    const update = vi.spyOn(api, "updatePlannerEpic").mockImplementation(async (id, input) => ({
      ...activeEpics.find((item) => item.id === id)!,
      position: input.position ?? 0,
      revision: 2,
    }));
    const archive = vi.spyOn(api, "archivePlannerEpic").mockResolvedValue(epic("e1", 1, { archived_at: "x" }));
    const trash = vi
      .spyOn(api, "trashPlannerEpic")
      .mockResolvedValue(epic("archived", 1, { archived_at: "x", trashed_at: "y" }));
    const restore = vi.spyOn(api, "restorePlannerEpic").mockResolvedValue(epic("restored", 1));
    useUi.setState({ ask: vi.fn().mockResolvedValue(true) });
    render(<BoardView />);
    await screen.findByText("Task t1");
    fireEvent.click(screen.getByLabelText("Move Epic e2 up"));
    await waitFor(() =>
      expect(update).toHaveBeenCalledExactlyOnceWith("e2", expect.objectContaining({ before_id: "e1" })),
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Archive" })[0]);
    await waitFor(() => expect(archive).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await waitFor(() => expect(restore).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(trash).toHaveBeenCalled());

    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "trash" } });
    await screen.findByText("Task deleted-task");
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
  });

  it("exports both formats and opens an empty board directly", async () => {
    vi.spyOn(api, "exportPlanner").mockImplementation(async (format) => (format === "json" ? "{}" : "a,b"));
    render(<BoardView />);
    await screen.findByText("Task t1");
    fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "JSON export" }));
    fireEvent.click(screen.getByRole("button", { name: /^Export$/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "CSV table" }));
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledTimes(2));
    cleanup();

    vi.spyOn(api, "plannerSummary").mockResolvedValue({ ...summary, epics: 0, tasks: 0, is_empty: true });
    vi.spyOn(api, "plannerEpics").mockResolvedValue([]);
    vi.spyOn(api, "plannerTasks").mockResolvedValue([]);
    localStorage.clear();
    render(<BoardView />);
    expect(await screen.findByRole("heading", { name: "Board" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "New task" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /import|preview/i })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
  it("ignores older lifecycle loads and offers retry after failure", async () => {
    let finish!: (value: PlannerTask[]) => void;
    vi.spyOn(api, "plannerTasks")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue([task("archived-task", "new", { epic_id: "archived", archived_at: "x" })]);
    render(<BoardView />);
    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    finish(activeTasks);
    await waitFor(() => expect(screen.queryByText("Task t1")).toBeNull());
    cleanup();
    vi.spyOn(api, "plannerSummary").mockRejectedValueOnce(new Error("offline")).mockResolvedValue(summary);
    render(<BoardView />);
    expect(await screen.findByText("offline")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByText("offline")).toBeNull());
  });
  it("cancelled or late task-name prompts cannot create a task in another vault", async () => {
    let finish!: (value: string | null) => void;
    useUi.setState({
      askText: vi.fn(
        () =>
          new Promise<string | null>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const create = vi.spyOn(api, "createPlannerTask");
    render(<BoardView />);
    await screen.findByText("Task t1");
    await userEvent.click(screen.getByRole("button", { name: "New task" }));
    useVault.setState({ vault: { root: "/other", name: "Other" } });
    finish("Late task");
    await waitFor(() => expect(create).not.toHaveBeenCalled());
  });
});

describe("saved views", () => {
  it("saves the search and filters under a name and then shows that name instead of Save view…", async () => {
    const askText = vi.fn(async () => "Unassigned done");
    useUi.setState({ askText, destination: "notes", leftSidebar: false, message: null });
    render(<BoardView />);
    await screen.findByText("Task t1");
    const save = screen.getByRole("button", { name: "Save view…" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "done" } });
    fireEvent.change(screen.getByLabelText("Filter by epic"), { target: { value: "__unassigned" } });
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    await waitFor(() => expect(useBoardViews.getState().views).toHaveLength(1));
    expect(useBoardViews.getState().views[0]).toMatchObject({
      name: "Unassigned done",
      status: "done",
      epic: "__unassigned",
    });
    expect(screen.queryByRole("button", { name: "Save view…" })).toBeNull();
    expect(screen.getByText("Unassigned done", { selector: ".board-current-view span" })).toBeTruthy();
    expect(useUi.getState()).toMatchObject({ destination: "board", leftSidebar: true });
    expect(useUi.getState().message?.text).toContain("Unassigned done");
    expect(JSON.parse(localStorage.getItem("mosaic:board-views:/vault")!)).toHaveLength(1);

    fireEvent.change(screen.getByLabelText("Filter by status"), { target: { value: "" } });
    expect(screen.getByRole("button", { name: "Save view…" })).toBeTruthy();
    act(() => useBoardViews.getState().apply(useBoardViews.getState().views[0].id));
    expect((screen.getByLabelText("Filter by status") as HTMLSelectElement).value).toBe("done");
    expect(screen.getByText("Task t3")).toBeTruthy();
    expect(screen.queryByText("Task t1")).toBeNull();
  });

  it("names the epic a view filters, and says so when that epic is gone", async () => {
    useUi.setState({ askText: vi.fn(async () => "Epic one") });
    const first = render(<BoardView />);
    await screen.findByText("Task t1");
    fireEvent.change(screen.getByLabelText("Filter by epic"), { target: { value: "e1" } });
    await userEvent.click(screen.getByRole("button", { name: "Save view…" }));
    await waitFor(() => expect(useBoardViews.getState().views[0]?.epicTitle).toBe("Epic e1"));
    first.unmount();
    act(() => useBoardViews.getState().apply(useBoardViews.getState().views[0].id));
    vi.mocked(api.plannerEpics).mockImplementation(async (historical) => (historical ? [] : [activeEpics[1]]));
    render(<BoardView />);
    await waitFor(() =>
      expect((screen.getByLabelText("Filter by epic") as HTMLSelectElement).selectedOptions[0]?.textContent).toBe(
        "An epic that's no longer here",
      ),
    );
    expect(screen.queryByText("Task t2")).toBeNull();
  });
});

describe("unsaved edits in the task editor", () => {
  const { openView } = useUi.getState();
  const editor = () => screen.queryByTestId("task-editor")?.textContent ?? null;
  const card = (title: string) => screen.findByRole("article", { name: title });
  /** The answers to "Discard task changes?", in order. */
  let answers: boolean[];
  let ask: ReturnType<typeof vi.fn<(opts: { title: string }) => Promise<boolean>>>;
  const edit = () => fireEvent.click(screen.getByRole("button", { name: "Edit task" }));
  const asked = () => ask.mock.calls.filter(([opts]) => opts.title === "Discard task changes?").length;
  beforeEach(() => {
    answers = [];
    ask = vi.fn(async (_opts: { title: string }) => answers.shift() ?? false);
    // An earlier test replaces openView.
    useUi.setState({ ask, menu: null, openView });
    useWorkspace.setState({
      panes: [{ id: "p", tabs: ["mosaic:board", "note.md"], active: "mosaic:board" }],
      focused: "p",
      buffers: {},
    });
  });
  afterEach(() => useUi.setState({ menu: null }));

  it("asks before another card, the menu's Open or a subtask replaces the editor, and only with edits", async () => {
    render(
      <>
        <BoardView />
        <ContextMenu />
      </>,
    );
    fireEvent.click(await card("Task t1"));
    fireEvent.click(await card("Task t2"));
    expect(editor()).toContain("Task t2");
    expect(asked()).toBe(0);

    edit();
    answers.push(false);
    fireEvent.click(await card("Task t1"));
    await waitFor(() => expect(asked()).toBe(1));
    expect(editor()).toContain("Task t2");
    answers.push(true);
    fireEvent.click(await card("Task t1"));
    await waitFor(() => expect(editor()).toContain("Task t1"));

    edit();
    answers.push(false, true);
    for (let i = 0; i < 2; i++) {
      fireEvent.contextMenu(await card("Task t2"));
      await screen.findByRole("menu");
      fireEvent.click(screen.getByRole("menuitem", { name: "Open" }));
    }
    await waitFor(() => expect(editor()).toContain("Task t2"));
    // Discard was a question too.
    expect(asked()).toBe(4);

    edit();
    answers.push(true);
    fireEvent.click(screen.getByRole("button", { name: "Open subtask" }));
    await waitFor(() => expect(editor()).toContain("Child open"));
    expect(asked()).toBe(5);
    // The same task again isn't a question.
    edit();
    fireEvent.click(screen.getByRole("button", { name: "Open subtask" }));
    expect(asked()).toBe(5);
  });

  it("asks before the Board's tab is left, also for Set up workflows…", async () => {
    useAttention.setState({ agents: [] });
    render(
      <>
        <BoardView />
        <ContextMenu />
      </>,
    );
    fireEvent.click(await card("Task t1"));
    await act(async () => useWorkspace.getState().activate("p", "note.md"));
    expect(useWorkspace.getState().panes[0].active).toBe("note.md");
    expect(asked()).toBe(0);
    await act(async () => useWorkspace.getState().activate("p", "mosaic:board"));

    fireEvent.click(await card("Task t1"));
    edit();
    answers.push(false);
    await act(async () => useWorkspace.getState().activate("p", "note.md"));
    await waitFor(() => expect(asked()).toBe(1));
    expect(useWorkspace.getState().panes[0].active).toBe("mosaic:board");

    answers.push(false, true);
    for (let i = 0; i < 2; i++) {
      fireEvent.contextMenu(await card("Task t2"));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Run workflow" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Set up workflows…" }));
      await waitFor(() => expect(asked()).toBe(2 + i));
    }
    await waitFor(() => expect(useWorkspace.getState().panes[0].active).toBe("mosaic:workflows"));
  });

  it("asks before a task opened from a run replaces the editor, also from the archive", async () => {
    render(<BoardView />);
    fireEvent.click(await card("Task t1"));
    edit();
    answers.push(false);
    await act(async () => openBoardTask("t2"));
    await waitFor(() => expect(asked()).toBe(1));
    expect(editor()).toContain("Task t1");
    answers.push(true);
    await act(async () => openBoardTask("t2"));
    await waitFor(() => expect(editor()).toContain("Task t2"));

    // A task archived only with its epic stays editable in the archive.
    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    fireEvent.click(await card("Task archived-task"));
    edit();
    answers.push(false);
    await act(async () => openBoardTask("t1"));
    await waitFor(() => expect(asked()).toBe(3));
    expect(editor()).toContain("Task archived-task");
    expect((screen.getByLabelText("Planner lifecycle view") as HTMLSelectElement).value).toBe("archived");
    answers.push(true);
    await act(async () => openBoardTask("t1"));
    await waitFor(() => expect(editor()).toContain("Task t1"));
    expect((screen.getByLabelText("Planner lifecycle view") as HTMLSelectElement).value).toBe("active");
  });

  it("asks before New task, the archive and moving the edited task, and keeps the editor on it otherwise", async () => {
    const askText = vi.fn(async () => null);
    useUi.setState({ askText });
    const move = vi.spyOn(api, "movePlannerTask").mockImplementation(async (id, input) => ({
      ...activeTasks.find((item) => item.id === id)!,
      status: input.status,
      position: input.position,
      revision: 2,
    }));
    vi.spyOn(api, "completePlannerTask").mockImplementation(async (id) => ({
      ...activeTasks.find((item) => item.id === id)!,
      status: "done",
      revision: 2,
    }));
    vi.spyOn(api, "plannerWorkSessions").mockResolvedValue([]);
    render(<BoardView />);
    fireEvent.click(await card("Task t1"));
    edit();

    fireEvent.click(screen.getByRole("button", { name: "New task" }));
    await waitFor(() => expect(asked()).toBe(1));
    expect(askText).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await waitFor(() => expect(asked()).toBe(2));
    expect((screen.getByLabelText("Planner lifecycle view") as HTMLSelectElement).value).toBe("active");
    expect(editor()).toContain("Task t1");

    // Completing another task doesn't open it in place of the edited one.
    fireEvent.click(screen.getByLabelText("Mark Child open done"));
    await waitFor(() => expect(api.completePlannerTask).toHaveBeenCalled());
    expect(asked()).toBe(2);
    expect(editor()).toContain("Task t1");

    const data = new Map<string, string>([["application/x-mosaic-planner-task", "t1"]]);
    const dt = {
      types: ["application/x-mosaic-planner-task"],
      effectAllowed: "",
      dropEffect: "",
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
    };
    const column = screen.getByLabelText("Epic e1: Blocked");
    fireEvent.dragOver(column, { dataTransfer: dt });
    fireEvent.drop(column, { dataTransfer: dt });
    await waitFor(() => expect(asked()).toBe(3));
    expect(move).not.toHaveBeenCalled();

    // Dropped on another card: asked before the column is renumbered.
    const other = await card("Task t2");
    fireEvent.dragOver(other, { dataTransfer: dt });
    fireEvent.drop(other, { dataTransfer: dt });
    await waitFor(() => expect(asked()).toBe(4));
    expect(move).not.toHaveBeenCalled();

    answers.push(true);
    fireEvent.drop(column, { dataTransfer: dt });
    await waitFor(() => expect(move).toHaveBeenCalledOnce());
    expect(asked()).toBe(5);

    // Discard on the lifecycle switch shows the archive.
    edit();
    answers.push(true);
    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await waitFor(() =>
      expect((screen.getByLabelText("Planner lifecycle view") as HTMLSelectElement).value).toBe("archived"),
    );
    expect(asked()).toBe(6);
  });

  it("asks before archiving a column that holds the edited task or its parent", async () => {
    const archive = vi
      .spyOn(api, "archivePlannerTask")
      .mockImplementation(async (id) => ({ ...activeTasks.find((item) => item.id === id)!, archived_at: "x" }));
    render(<BoardView />);
    fireEvent.click(await card("Task t1"));
    // The subtask's editor: archiving its parent takes it along.
    fireEvent.click(screen.getByRole("button", { name: "Open subtask" }));
    await waitFor(() => expect(editor()).toContain("Child open"));
    edit();
    answers.push(false);
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: New"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive 1 task" }));
    await waitFor(() => expect(asked()).toBe(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(archive).not.toHaveBeenCalled();
    expect(editor()).toContain("Child open");

    answers.push(true);
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: New"));
    fireEvent.click(await screen.findByRole("button", { name: "Archive 1 task" }));
    await waitFor(() => expect(archive).toHaveBeenCalledWith("t1", 1));
    expect(asked()).toBe(2);
  });
});

it("disables planning controls when activation reports an unavailable planner", () => {
  useVault.setState({
    vault: {
      root: "/vault",
      name: "Vault",
      planner_unavailable: {
        code: "planner_corrupt",
        message: "Database damaged",
        can_restore: false,
      },
    },
  });
  render(<BoardView />);
  expect(screen.getByText(/Your notes remain available/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /New task|New event|New epic/ })).toBeNull();
});

describe("dependencies, repeats and dragging into the calendar", () => {
  it("shows what a card waits on and that it repeats", async () => {
    vi.spyOn(api, "plannerTasks").mockResolvedValue([
      task("t1", "new"),
      task("t2", "in-progress", { title: "Write spec" }),
      task("t3", "done"),
      task("t6", "blocked", { title: "Build it", blocked_by: ["t2", "t3", "gone"] }),
      task("t7", "new", { title: "Water plants", recurrence_rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }),
      task("t8", "new", { title: "All clear", blocked_by: ["t3"] }),
    ]);
    render(<BoardView />);
    const card = await screen.findByRole("article", { name: "Build it" });
    const waiting = card.querySelector(".board-task-waiting")!;
    expect(waiting.textContent).toBe("Waiting on 1");
    expect(waiting.getAttribute("title")).toBe("Waiting on Write spec");
    expect(screen.getByRole("article", { name: "All clear" }).querySelector(".board-task-waiting")).toBeNull();
    const repeat = screen.getByRole("article", { name: "Water plants" }).querySelector(".board-task-repeat")!;
    expect(repeat.getAttribute("title")).toBe("Repeats on weekdays");
  });

  it("lets a card be copied into the calendar, with its length for the ghost", async () => {
    const { boardTaskDrag } = await import("./taskDrag");
    render(<BoardView />);
    const source = (await screen.findByText("Task t1")).closest("article")!;
    const data = new Map<string, string>();
    const dt = {
      types: ["application/x-mosaic-planner-task"],
      effectAllowed: "",
      dropEffect: "",
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
    };
    fireEvent.dragStart(source, { dataTransfer: dt });
    expect(data.get("application/x-mosaic-planner-task")).toBe("t1");
    expect(dt.effectAllowed).toBe("copyMove");
    expect(boardTaskDrag(dt.types)).toMatchObject({ label: "Task t1", color: "#f00", durationHours: 0.5 });
    fireEvent.dragEnd(source, { dataTransfer: dt });
    expect(boardTaskDrag(dt.types)).toBeNull();
  });
});

describe("the Board from the keyboard", () => {
  // Epic e1: New [k1, k2, k3], In progress [k4]. Epic e2: New [k5]. Unassigned: New [k6].
  let board: PlannerTask[];
  let move: MockInstance<typeof api.movePlannerTask>;
  const card = (id: string) => screen.getByRole("article", { name: `Task ${id}` });
  const shown = () =>
    [...document.querySelectorAll<HTMLElement>("article[data-task-id]")].map((element) => element.dataset.taskId);
  const stops = () =>
    [...document.querySelectorAll<HTMLElement>("article[data-task-id]")]
      .filter((element) => element.tabIndex === 0)
      .map((element) => element.dataset.taskId);
  const said = () => document.getElementById(PLANNER_ANNOUNCER_ID)?.textContent?.trim() ?? "";
  const editor = () => screen.queryByTestId("task-editor");
  /** Presses a key on the focused element. False when it was used. */
  const press = (key: string, mods: { altKey?: boolean; shiftKey?: boolean; metaKey?: boolean } = {}) =>
    fireEvent.keyDown(document.activeElement!, { key, ...mods });
  const alt = { altKey: true },
    altShift = { altKey: true, shiftKey: true };
  /** Lets a move write, reload and redraw. */
  const moved = (calls: number) =>
    waitFor(() => expect(move).toHaveBeenCalledTimes(calls)).then(() => act(async () => {}));
  const open = async () => {
    render(<BoardView />);
    await screen.findByText("Task k1");
  };

  beforeEach(() => {
    board = [
      task("k1", "new"),
      task("k2", "new"),
      task("k3", "new"),
      task("k4", "in-progress"),
      task("k5", "new", { epic_id: "e2" }),
      task("k6", "new", { epic_id: null }),
      task("k7", "new", { parent_id: "k1", title: "Child of k1" }),
    ];
    vi.mocked(api.plannerTasks).mockImplementation(async (historical) =>
      historical ? [task("archived-task", "new", { epic_id: "archived", archived_at: "2026-10-02" })] : board,
    );
    // The core's move: before a card of the column, or at the position asked for.
    move = vi.spyOn(api, "movePlannerTask").mockImplementation(async (id, input) => {
      const rest = board.filter((item) => item.id !== id),
        before = rest.find((item) => item.id === input.before_id),
        written: PlannerTask = {
          ...board.find((item) => item.id === id)!,
          epic_id: input.epic_id ?? null,
          status: input.status,
          position: before ? before.position - 1 : (input.position ?? 0),
          revision: 2,
        };
      board = [...rest, written];
      return written;
    });
  });
  afterEach(() => document.getElementById(PLANNER_ANNOUNCER_ID)?.remove());

  it("stops Tab once per column, and moves between cards with the arrow keys", async () => {
    await open();
    expect(shown()).toEqual(["k1", "k2", "k3", "k4", "k5", "k6"]);
    expect(stops()).toEqual(["k1", "k4", "k5", "k6"]);
    // The card is the stop: its title and the subtasks of the others are reached from it.
    expect(within(card("k1")).getByRole("button", { name: "Task k1" }).tabIndex).toBe(-1);
    expect(screen.getByLabelText("Mark Child of k1 done").tabIndex).toBe(0);
    act(() => card("k1").focus());
    expect(press("ArrowDown")).toBe(false);
    expect(document.activeElement).toBe(card("k2"));
    expect(stops()).toEqual(["k2", "k4", "k5", "k6"]);
    expect(screen.getByLabelText("Mark Child of k1 done").tabIndex).toBe(-1);
    press("End");
    expect(document.activeElement).toBe(card("k3"));
    press("ArrowRight");
    expect(document.activeElement).toBe(card("k4"));
    press("ArrowLeft");
    expect(document.activeElement).toBe(card("k1"));
    press("ArrowRight");
    // Below the last card of a lane: the lane under it.
    press("ArrowDown");
    expect(document.activeElement).toBe(card("k5"));
    press("ArrowDown");
    expect(document.activeElement).toBe(card("k6"));
    press("ArrowUp");
    press("ArrowUp");
    expect(document.activeElement).toBe(card("k3"));
    press("Home");
    expect(document.activeElement).toBe(card("k1"));
    // Moving the focus opens nothing and moves nothing.
    expect(editor()).toBeNull();
    expect(move).not.toHaveBeenCalled();
    expect(said()).toBe("");
    // The arrow keys work from the card's title too, but a subtask's own controls keep theirs.
    act(() => within(card("k1")).getByRole("button", { name: "Task k1" }).focus());
    press("ArrowDown");
    expect(document.activeElement).toBe(card("k2"));
    act(() => screen.getByLabelText("Mark Child of k1 done").focus());
    expect(press("ArrowDown")).toBe(true);
    expect(press("ArrowDown", alt)).toBe(true);
  });

  it("reorders a card within its column with Alt and the up or down arrow, as a drop does", async () => {
    await open();
    act(() => card("k1").focus());
    expect(press("ArrowDown", alt)).toBe(false);
    await moved(1);
    expect(move).toHaveBeenLastCalledWith(
      "k1",
      expect.objectContaining({ expected_revision: 1, epic_id: "e1", status: "new", before_id: "k3" }),
    );
    expect(shown().slice(0, 3)).toEqual(["k2", "k1", "k3"]);
    expect(said()).toBe("Task k1 moved to position 2 of 3 in New.");
    expect(document.activeElement).toBe(card("k1"));
    // A move made from the keyboard doesn't open the task.
    expect(editor()).toBeNull();

    // Last in the column: no card to go before, so it gets the position after the last one.
    press("ArrowDown", alt);
    await moved(2);
    const last = move.mock.lastCall![1];
    expect(last.before_id).toBeUndefined();
    expect(last.position).toBeGreaterThan(board.find((item) => item.id === "k3")!.position);
    expect(shown().slice(0, 3)).toEqual(["k2", "k3", "k1"]);
    expect(said()).toBe("Task k1 moved to position 3 of 3 in New.");
    expect(document.activeElement).toBe(card("k1"));

    press("ArrowDown", alt);
    expect(said()).toBe("Task k1 is already last in New.");
    press("ArrowUp", alt);
    await moved(3);
    expect(move).toHaveBeenLastCalledWith("k1", expect.objectContaining({ before_id: "k3" }));
    expect(shown().slice(0, 3)).toEqual(["k2", "k1", "k3"]);
    expect(document.activeElement).toBe(card("k1"));
  });

  it("changes the status with Alt and the left or right arrow, and stays on the card", async () => {
    await open();
    act(() => card("k3").focus());
    press("ArrowLeft", alt);
    expect(said()).toBe("Task k3 is already in the first column.");
    press("ArrowRight", alt);
    await moved(1);
    expect(move).toHaveBeenLastCalledWith("k3", expect.objectContaining({ epic_id: "e1", status: "blocked" }));
    expect(said()).toBe("Task k3 moved to Blocked, position 1 of 1.");
    expect(document.activeElement).toBe(card("k3"));
    press("ArrowRight", alt);
    await moved(2);
    expect(move).toHaveBeenLastCalledWith("k3", expect.objectContaining({ status: "in-progress" }));
    expect(said()).toBe("Task k3 moved to In progress, position 2 of 2.");
    expect(document.activeElement).toBe(card("k3"));
    expect(editor()).toBeNull();
  });

  it("says when a move takes a column over its limit", async () => {
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns({ "in-progress": 1, blocked: 1 }));
    await open();
    act(() => card("k5").focus());
    // Into an empty Blocked: at its limit, not over it.
    press("ArrowRight", alt);
    await moved(1);
    expect(said()).toBe("Task k5 moved to Blocked, position 1 of 1.");
    // In progress holds k4 already: k5 takes it over, and is moved all the same.
    press("ArrowRight", alt);
    await moved(2);
    expect(move).toHaveBeenLastCalledWith("k5", expect.objectContaining({ status: "in-progress" }));
    expect(said()).toBe("Task k5 moved to In progress, position 1 of 1. In progress is now over its limit of 1.");
    // A reorder within a column changes no count.
    act(() => card("k1").focus());
    press("ArrowDown", alt);
    await moved(3);
    expect(said()).toBe("Task k1 moved to position 2 of 3 in New.");
  });

  it("moves a card to the lane above or below with Alt, Shift and the arrows, opening a closed lane", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Collapse Epic e2" }));
    expect(screen.queryByRole("article", { name: "Task k5" })).toBeNull();
    act(() => card("k4").focus());
    press("ArrowUp", altShift);
    expect(said()).toBe("Task k4 is already in the first lane.");
    press("ArrowDown", altShift);
    await moved(1);
    expect(move).toHaveBeenLastCalledWith("k4", expect.objectContaining({ epic_id: "e2", status: "in-progress" }));
    expect(said()).toMatch(/^Task k4 moved to Epic e2, In progress/);
    // The lane opened for the card, and the focus went with it.
    expect(screen.getByRole("article", { name: "Task k5" })).toBeTruthy();
    expect(document.activeElement).toBe(card("k4"));

    press("ArrowDown", altShift);
    await moved(2);
    expect(move).toHaveBeenLastCalledWith("k4", expect.objectContaining({ epic_id: null, status: "in-progress" }));
    expect(said()).toBe("Task k4 moved to Unassigned, In progress, position 1 of 1.");
    expect(document.activeElement).toBe(card("k4"));
    press("ArrowDown", altShift);
    expect(said()).toBe("Task k4 is already in the last lane.");
    press("ArrowUp", altShift);
    await moved(3);
    expect(move).toHaveBeenLastCalledWith("k4", expect.objectContaining({ epic_id: "e2" }));
  });

  it("says why a failed move didn't happen in the Board's alert, and keeps the focus", async () => {
    await open();
    move.mockRejectedValueOnce({ code: "conflict", message: "The task changed" });
    act(() => card("k1").focus());
    press("ArrowDown", alt);
    expect(await screen.findByText("The task changed")).toBeTruthy();
    expect(said()).toBe("");
    expect(shown().slice(0, 3)).toEqual(["k1", "k2", "k3"]);
    expect(document.activeElement).toBe(card("k1"));
  });

  it("refuses to move archived tasks, and says so", async () => {
    await open();
    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    const archived = await screen.findByRole("article", { name: "Task archived-task" });
    act(() => archived.focus());
    for (const mods of [alt, altShift]) {
      expect(press("ArrowDown", mods)).toBe(false);
      expect(said()).toBe("Can't move Task archived-task: archived and deleted tasks can't be moved.");
    }
    press("ArrowRight", alt);
    expect(said()).toBe("Can't move Task archived-task: archived and deleted tasks can't be moved.");
    expect(move).not.toHaveBeenCalled();
    // Nor can they be scheduled.
    press("s");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("schedules a card with S, asking for the day and time a drop on the calendar would point at", async () => {
    const create = vi.spyOn(api, "createPlannerWorkSession").mockResolvedValue({ id: "session-1" } as never);
    const openView = vi.spyOn(useUi.getState(), "openView").mockImplementation(() => {});
    await open();
    act(() => card("k2").focus());
    expect(press("s", { metaKey: true })).toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(press("s")).toBe(false);
    const dialog = screen.getByRole("dialog", { name: "Schedule “Task k2”" });
    fireEvent.change(within(dialog).getByLabelText("Day"), { target: { value: "2026-11-05" } });
    fireEvent.change(within(dialog).getByLabelText("Start time"), { target: { value: "10:00" } });
    fireEvent.submit(dialog.querySelector("form")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const input = create.mock.lastCall![0];
    expect(input).toMatchObject({ task_id: "k2", all_day: false });
    expect(new Date(input.start_value).getHours()).toBe(10);
    // As long as the card's estimate of 30 minutes.
    expect(Date.parse(input.end_value) - Date.parse(input.start_value)).toBe(30 * 60000);
    const notice = screen.getByText(/^Scheduled “Task k2” for /, { ignore: `#${PLANNER_ANNOUNCER_ID}` });
    // The same words are said once the dialog has closed.
    await waitFor(() => expect(said()).toBe(notice.firstChild?.textContent));
    fireEvent.click(within(notice).getByRole("button", { name: "Open calendar" }));
    expect(openView).toHaveBeenCalledWith("calendar");
    fireEvent.click(within(notice).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/^Scheduled “Task k2” for /, { ignore: `#${PLANNER_ANNOUNCER_ID}` })).toBeNull();

    // Cancel schedules nothing; opening the dialog again clears an older notice.
    act(() => card("k2").focus());
    press("S", { shiftKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("offers Schedule… in a card's menu, but not for a task that is done", async () => {
    vi.spyOn(watch, "watchRunOn").mockImplementation(() => {});
    useUi.setState({ menu: null });
    board = [...board, task("k8", "done")];
    render(
      <>
        <BoardView />
        <ContextMenu />
      </>,
    );
    await screen.findByText("Task k1");
    fireEvent.contextMenu(card("k3"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /^Schedule…/ }));
    expect(screen.getByRole("dialog", { name: "Schedule “Task k3”" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.contextMenu(card("k8"));
    expect(await screen.findByRole("menuitem", { name: /^Schedule…/ })).toHaveProperty("disabled", true);
    act(() => useUi.getState().hideMenu());
    // A subtask is scheduled from its own row of the menu.
    fireEvent.contextMenu(screen.getByRole("button", { name: "Child of k1" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Schedule…" }));
    expect(screen.getByRole("dialog", { name: "Schedule “Child of k1”" })).toBeTruthy();
    useUi.setState({ menu: null });
  });
});

describe("work-in-progress limits on the Board's columns", () => {
  const region = (name: string) => screen.queryByRole("region", { name });
  const badge = (name: string) => region(name)?.querySelector(".board-column-limit") ?? null;
  // In progress: t2 (Epic e2) and t6 (Epic e1). New: t1, whose subtask t4 is part of its card. Done: t3.
  const tasks = [...activeTasks, task("t6", "in-progress")];
  beforeEach(() =>
    vi
      .mocked(api.plannerTasks)
      .mockImplementation(async (historical) =>
        historical ? [task("archived-task", "in-progress", { epic_id: "archived", archived_at: "2026-10-02" })] : tasks,
      ),
  );

  it("shows the count on the whole Board against the limit, full, and over the limit in words in every lane", async () => {
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns({ new: 1, "in-progress": 1, done: 3 }));
    render(<BoardView />);
    await screen.findByText("Task t6");
    for (const lane of ["Epic e1", "Epic e2", "Unassigned"]) {
      const over = badge(`${lane}: In progress, 2 tasks, limit 1, over limit`);
      expect(over?.getAttribute("data-state")).toBe("over");
      expect(over?.textContent).toBe("2 / 1Over limit");
      expect(over?.querySelector("svg")).toBeTruthy();
      // A subtask isn't a card: New holds one.
      expect(badge(`${lane}: New, 1 task, limit 1, full`)?.textContent).toBe("1 / 1Full");
      expect(badge(`${lane}: Done, 1 task, limit 3`)?.textContent).toBe("1 / 3");
      // No limit: the lane's own count, as before.
      expect(region(`${lane}: Blocked`)?.querySelector(".mds-badge")?.textContent).toBe("0");
    }
    expect(region("Epic e1: In progress, 2 tasks, limit 1, over limit")?.querySelector(".mds-badge")).toBeNull();
  });

  it("counts the work, not what the search, the filters or a saved view show", async () => {
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns({ "in-progress": 1 }));
    render(<BoardView />);
    await screen.findByText("Task t6");
    act(() => useBoardViews.getState().setFilters({ search: "Task t2" }));
    await waitFor(() => expect(screen.queryByText("Task t6")).toBeNull());
    expect(badge("Epic e2: In progress, 2 tasks, limit 1, over limit")?.textContent).toBe("2 / 1Over limit");
    act(() => useBoardViews.getState().setFilters({ search: "", epic: "e2", status: "in-progress" }));
    await waitFor(() => expect(region("Epic e1: In progress, 2 tasks, limit 1, over limit")).toBeNull());
    expect(badge("Epic e2: In progress, 2 tasks, limit 1, over limit")).toBeTruthy();
  });

  it("has no limits or column menus in the archive", async () => {
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns({ "in-progress": 1 }));
    render(<BoardView />);
    await screen.findByText("Task t6");
    fireEvent.change(screen.getByLabelText("Planner lifecycle view"), { target: { value: "archived" } });
    await screen.findByText("Task archived-task");
    expect(document.querySelector(".board-column-limit")).toBeNull();
    expect(screen.queryByRole("button", { name: /^More for / })).toBeNull();
    expect(region("Epic archived: In progress")).toBeTruthy();
  });

  it("sets a limit from the column's menu, refusing what isn't a whole number, and removes it", async () => {
    const set = vi.spyOn(api, "plannerSetColumnLimit").mockResolvedValue(columns());
    render(<BoardView />);
    await screen.findByText("Task t6");
    const user = userEvent.setup();
    const trigger = screen.getByRole("button", { name: "More for Epic e2: In progress" });
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Set limit…" }));
    const dialog = screen.getByRole("dialog", { name: "Limit for In progress" });
    expect(dialog.textContent).toContain("It holds 2 now.");
    const field = within(dialog).getByRole("spinbutton", { name: "Limit" });
    // No limit yet: nothing to remove.
    expect(within(dialog).queryByRole("button", { name: "Remove limit" })).toBeNull();
    for (const wrong of ["0", "2.5", "1000"]) {
      await user.clear(field);
      await user.type(field, `${wrong}{Enter}`);
      expect(within(dialog).getByText("Enter a whole number from 1 to 999.")).toBeTruthy();
      expect(field.getAttribute("aria-invalid")).toBe("true");
    }
    expect(set).not.toHaveBeenCalled();
    await user.clear(field);
    await user.type(field, "4");
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns({ "in-progress": 4 }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(set).toHaveBeenCalledWith("in-progress", 4, expect.any(String));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("region", { name: "Epic e2: In progress, 2 tasks, limit 4" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: "Set limit…" }));
    const again = screen.getByRole("dialog", { name: "Limit for In progress" });
    expect((within(again).getByRole("spinbutton", { name: "Limit" }) as HTMLInputElement).value).toBe("4");
    vi.mocked(api.plannerBoardColumns).mockResolvedValue(columns());
    await user.click(within(again).getByRole("button", { name: "Remove limit" }));
    expect(set).toHaveBeenLastCalledWith("in-progress", null, expect.any(String));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await screen.findByRole("region", { name: "Epic e2: In progress" })).toBeTruthy();
    expect(document.querySelector(".board-column-limit")).toBeNull();
  });
});

describe("a Board of thousands of tasks", () => {
  // Off-screen cards skip layout and painting in CSS (`content-visibility`), but every card stays in the
  // page: the keyboard, drops, selection and screen readers work from the data, wherever the card is.
  const statuses = ["new", "blocked", "in-progress", "in-qa", "done"] as const;
  const sixEpics = Array.from({ length: 6 }, (_, index) => epic(`e${index + 1}`, (index + 1) * 1024));
  let board: PlannerTask[];
  let move: MockInstance<typeof api.movePlannerTask>;
  const cards = () => [...document.querySelectorAll<HTMLElement>("article[data-task-id]")];
  const column = (name: string) => screen.getByRole("region", { name });
  const said = () => document.getElementById(PLANNER_ANNOUNCER_ID)?.textContent?.trim() ?? "";
  const press = (key: string, mods: { altKey?: boolean } = {}) =>
    fireEvent.keyDown(document.activeElement!, { key, ...mods });
  const load = (tasks: PlannerTask[]) => {
    board = tasks;
    vi.mocked(api.plannerEpics).mockImplementation(async (historical) => (historical ? [] : sixEpics));
    vi.mocked(api.plannerTasks).mockImplementation(async (historical) => (historical ? [] : board));
    move = vi.spyOn(api, "movePlannerTask").mockImplementation(async (id, input) => {
      const rest = board.filter((item) => item.id !== id),
        before = rest.find((item) => item.id === input.before_id),
        written: PlannerTask = {
          ...board.find((item) => item.id === id)!,
          epic_id: input.epic_id ?? null,
          status: input.status,
          position: before ? before.position - 1 : (input.position ?? 0),
          revision: 2,
        };
      board = [...rest, written];
      return written;
    });
  };
  /** 1,500 tasks in Epic e1's New column, b1 first. */
  const oneColumn = () =>
    load(Array.from({ length: 1500 }, (_, index) => task(`b${index + 1}`, "new", { description: "", due_date: null })));
  afterEach(() => document.getElementById(PLANNER_ANNOUNCER_ID)?.remove());

  it("draws 2,000 tasks over six epics with each card's place in its column and one Tab stop per column", async () => {
    load(
      Array.from({ length: 2000 }, (_, index) =>
        task(`b${index + 1}`, statuses[Math.floor(index / 6) % 5], { epic_id: `e${(index % 6) + 1}`, description: "" }),
      ),
    );
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task b2000" });
    expect(cards()).toHaveLength(2000);
    // Epic e1 holds b1, b7, b13…; its New column every fifth group of six.
    const first = within(column("Epic e1: New")).getAllByRole("article");
    expect(first).toHaveLength(67);
    expect(first.map((card) => card.getAttribute("aria-posinset"))).toEqual(first.map((_, index) => `${index + 1}`));
    expect(new Set(first.map((card) => card.getAttribute("aria-setsize")))).toEqual(new Set(["67"]));
    // 6 epics × 5 statuses, every column with cards.
    expect(cards().filter((card) => card.tabIndex === 0)).toHaveLength(30);
    // The limit counts come from the data: every New card on the Board.
    expect(board.filter((item) => item.status === "new")).toHaveLength(402);
  });

  it("reaches the far end of a long column with End, moves the card there and keeps the focus on it", async () => {
    oneColumn();
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task b1500" });
    const card = (id: string) => screen.getByRole("article", { name: `Task ${id}` });
    act(() => card("b1").focus());
    press("End");
    expect(document.activeElement).toBe(card("b1500"));
    expect(card("b1500").getAttribute("aria-posinset")).toBe("1500");
    expect(card("b1500").getAttribute("aria-setsize")).toBe("1500");
    // Tab now comes back to the far card, not to the first.
    expect(card("b1500").tabIndex).toBe(0);
    expect(card("b1").tabIndex).toBe(-1);
    press("ArrowUp", { altKey: true });
    await waitFor(() => expect(move).toHaveBeenCalledOnce());
    await act(async () => {});
    expect(move).toHaveBeenLastCalledWith("b1500", expect.objectContaining({ status: "new", before_id: "b1499" }));
    expect(said()).toBe("Task b1500 moved to position 1499 of 1500 in New.");
    expect(document.activeElement).toBe(card("b1500"));
    expect(card("b1500").getAttribute("aria-posinset")).toBe("1499");
    press("Home");
    expect(document.activeElement).toBe(card("b1"));
  });

  it("selects across the whole column, also the cards far off screen", async () => {
    oneColumn();
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task b1500" });
    fireEvent.click(screen.getByLabelText("Select tasks in Epic e1: New"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByRole("checkbox")).toHaveLength(1500);
    expect(within(dialog).getByRole("checkbox", { name: "Task b1400" })).toBeTruthy();
  });

  it("drops a far card before another by their data, and scrolls while a card is dragged to the edge", async () => {
    oneColumn();
    render(<BoardView />);
    await screen.findByRole("article", { name: "Task b1500" });
    const scroller = screen.getByRole("region", { name: "Board lanes" });
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({ top: 0, bottom: 600 } as DOMRect);
    // jsdom lays nothing out, so it keeps no scroll position of its own.
    let scrolled = 0;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => scrolled,
      set: (value: number) => {
        scrolled = value;
      },
    });
    const data = new Map<string, string>(),
      dt = {
        types: ["application/x-mosaic-planner-task"],
        effectAllowed: "",
        dropEffect: "",
        setData: (type: string, value: string) => data.set(type, value),
        getData: (type: string) => data.get(type) ?? "",
      };
    fireEvent.dragStart(screen.getByRole("article", { name: "Task b3" }), { dataTransfer: dt });
    // Near the bottom edge: the lanes scroll on, frame after frame, until the drag moves away.
    let frames = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      if (++frames < 4) callback(0);
      return frames;
    });
    const over = createEvent.dragOver(screen.getByRole("article", { name: "Task b2" }), { dataTransfer: dt });
    // jsdom's drag events take no pointer position.
    Object.defineProperty(over, "clientY", { value: 595 });
    fireEvent(screen.getByRole("article", { name: "Task b2" }), over);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    fireEvent.drop(screen.getByRole("article", { name: "Task b1200" }), { dataTransfer: dt });
    await waitFor(() => expect(move).toHaveBeenCalledOnce());
    expect(move).toHaveBeenLastCalledWith("b3", expect.objectContaining({ status: "new", before_id: "b1200" }));
  });
});
