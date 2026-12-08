// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { api } from "../../ipc/api";
import type { PlannerEpic, PlannerTask, PlannerWorkSession } from "../../ipc/types";
import { useUi } from "../../state/ui";
import { TaskEditor } from "./TaskEditor";

vi.mock("./ActivityTimeline", () => ({ ActivityTimeline: () => <div data-testid="activity-timeline" /> }));

const task = (overrides: Partial<PlannerTask> = {}): PlannerTask => ({
  id: "task-1",
  epic_id: "epic-1",
  parent_id: null,
  title: "Ship release",
  description: "Check every platform",
  status: "in-progress",
  due_date: null,
  estimate_minutes: null,
  position: 1024,
  revision: 3,
  created_at: "2026-10-20T10:00:00Z",
  updated_at: "2026-10-27T10:00:00Z",
  completed_at: null,
  archived_at: null,
  trashed_at: null,
  ...overrides,
});

const epic = (overrides: Partial<PlannerEpic> = {}): PlannerEpic => ({
  id: "epic-1",
  title: "Mosaic",
  description: "",
  color: "#123456",
  position: 1024,
  revision: 1,
  created_at: "2026-10-20T10:00:00Z",
  updated_at: "2026-10-27T10:00:00Z",
  archived_at: null,
  trashed_at: null,
  ...overrides,
});

const session = (overrides: Partial<PlannerWorkSession> = {}): PlannerWorkSession => ({
  id: "session-1",
  task_id: "task-1",
  all_day: false,
  start_value: "2099-10-28T10:00:00Z",
  end_value: "2099-10-28T11:00:00Z",
  timezone: "Europe/Zurich",
  state: "scheduled",
  revision: 1,
  created_at: "2026-10-20T10:00:00Z",
  updated_at: "2026-10-20T10:00:00Z",
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("edits optional fields, saves them, and moves an active task", async () => {
  const user = userEvent.setup();
  const update = vi.spyOn(api, "updatePlannerTask").mockResolvedValue(task({ revision: 4, title: "Release Mosaic" }));
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue(task({ revision: 4, status: "blocked" }));
  const changed = vi.fn();
  render(
    <TaskEditor
      task={task()}
      epics={[epic(), epic({ id: "hidden", title: "Archived", archived_at: "2026-10-01" })]}
      tasks={[]}
      onChanged={changed}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );

  const title = screen.getByLabelText("Title");
  await user.clear(title);
  await user.type(title, "Release Mosaic");
  await user.clear(screen.getByLabelText("Description"));
  await user.type(screen.getByLabelText("Description"), "Verify signing");
  await user.type(screen.getByLabelText("Due date"), "2026-11-02");
  await user.type(screen.getByLabelText("Estimate (minutes)"), "45");
  expect(screen.queryByRole("option", { name: "Archived" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Save changes" }));

  await waitFor(() => expect(update).toHaveBeenCalled());
  expect(update).toHaveBeenCalledWith("task-1", {
    expected_revision: 3,
    title: "Release Mosaic",
    description: "Verify signing",
    due_date: "2026-11-02",
    clear_due_date: false,
    estimate_minutes: 45,
    clear_estimate: false,
  });
  await user.selectOptions(screen.getByLabelText("Status"), "blocked");
  await waitFor(() => expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ status: "blocked" })));
  expect(changed).toHaveBeenCalledTimes(2);
});

test("confirms unfinished subtasks and keeps future work sessions when completing", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "plannerWorkSessions").mockResolvedValue([
    session(),
    session({ id: "all-day", all_day: true, start_value: "2099-10-29", end_value: "2099-10-30" }),
    session({ id: "past", start_value: "2020-01-01T10:00:00Z", end_value: "2020-01-01T11:00:00Z" }),
  ]);
  const complete = vi.spyOn(api, "completePlannerTask").mockResolvedValue(task({ status: "done", revision: 4 }));
  const ask = vi
    .spyOn(useUi.getState(), "ask")
    .mockResolvedValueOnce(true)
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true);
  render(
    <TaskEditor
      task={task()}
      epics={[epic()]}
      tasks={[task(), task({ id: "child", parent_id: "task-1", status: "new" })]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );

  await user.selectOptions(screen.getByLabelText("Status"), "done");
  await waitFor(() => expect(complete).toHaveBeenCalledWith("task-1", 3, true, "keep"));
  expect(ask.mock.calls.map(([request]) => request.title)).toEqual([
    "Complete task with unfinished subtasks?",
    "Cancel future work sessions?",
    "Keep future work sessions?",
  ]);
});

test("creates and promotes subtasks, reorders them, and archives the task", async () => {
  const user = userEvent.setup();
  const child = task({ parent_id: "parent", position: 2048 });
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue("  Verify updater  ");
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  const create = vi.spyOn(api, "createPlannerTask").mockResolvedValue(task({ id: "new-child", parent_id: child.id }));
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue(task({ parent_id: null, revision: 4 }));
  const archive = vi.spyOn(api, "archivePlannerTask").mockResolvedValue(task({ archived_at: "2026-10-27" }));
  const changed = vi.fn();
  render(
    <TaskEditor task={child} epics={[epic()]} tasks={[]} onChanged={changed} onClose={vi.fn()} onReload={vi.fn()} />,
  );

  expect(screen.getByText(/Revision 3 · Subtask/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add subtask" }));
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ parent_id: "task-1", title: "Verify updater" })),
  );
  await user.click(screen.getByRole("button", { name: "Promote" }));
  await waitFor(() => expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ parent_id: null })));
  await user.click(screen.getByRole("button", { name: "Move task earlier" }));
  await user.click(screen.getByRole("button", { name: "Move task later" }));
  await waitFor(() => expect(move).toHaveBeenCalledTimes(3));
  expect(move.mock.calls[1][1].position).toBe(512);
  expect(move.mock.calls[2][1].position).toBe(3584);
  await user.click(screen.getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith("task-1", 3));
  expect(changed).toHaveBeenCalledWith(null);
});

test("shows revision conflicts and handles archived, deleted, and reopened tasks", async () => {
  const user = userEvent.setup();
  const reload = vi.fn();
  vi.spyOn(api, "updatePlannerTask").mockRejectedValue({
    code: "conflict",
    message: "revision changed",
    current_hash: null,
  });
  const active = render(
    <TaskEditor task={task()} epics={[epic()]} tasks={[]} onChanged={vi.fn()} onClose={vi.fn()} onReload={reload} />,
  );
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(await screen.findByText("revision changed")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Reload" }));
  expect(reload).toHaveBeenCalled();
  active.unmount();
  vi.restoreAllMocks();

  const restore = vi.spyOn(api, "restorePlannerTask").mockResolvedValue(task());
  const trash = vi.spyOn(api, "trashPlannerTask").mockResolvedValue(task({ trashed_at: "2026-10-27" }));
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  const archived = render(
    <TaskEditor
      task={task({ archived_at: "2026-10-27" })}
      epics={[epic()]}
      tasks={[]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  expect(screen.getByLabelText("Title")).toHaveProperty("disabled", true);
  await user.click(screen.getByRole("button", { name: "Restore" }));
  await waitFor(() => expect(restore).toHaveBeenCalledWith("task-1", 3));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(trash).toHaveBeenCalledWith("task-1", 3));
  archived.unmount();
  vi.restoreAllMocks();

  const reopen = vi.spyOn(api, "reopenPlannerTask").mockResolvedValue(task({ status: "new", revision: 4 }));
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue(task({ status: "in-qa", revision: 5 }));
  render(
    <TaskEditor
      task={task({ status: "done", completed_at: "2026-10-27" })}
      epics={[epic()]}
      tasks={[]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  await user.selectOptions(screen.getByLabelText("Status"), "in-qa");
  await waitFor(() => expect(reopen).toHaveBeenCalledWith("task-1", 3));
  expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 4, status: "in-qa" }));
});

test("failed archive retains the task and failed saves preserve the draft while serializing controls", async () => {
  const changed = vi.fn();
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  vi.spyOn(api, "archivePlannerTask").mockRejectedValue(new Error("archive failed"));
  let reject!: (reason: Error) => void;
  const update = vi.spyOn(api, "updatePlannerTask").mockImplementation(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  render(<TaskEditor task={task()} epics={[]} tasks={[]} onChanged={changed} onClose={vi.fn()} onReload={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  expect(await screen.findByText("archive failed")).toBeTruthy();
  expect(changed).not.toHaveBeenCalled();
  await userEvent.clear(screen.getByLabelText("Title"));
  await userEvent.type(screen.getByLabelText("Title"), "Saved draft");
  await userEvent.click(screen.getByRole("button", { name: "Save changes" }));
  expect(screen.getByLabelText("Title")).toHaveProperty("disabled", true);
  await userEvent.click(screen.getByRole("button", { name: "Saving…" }));
  expect(update).toHaveBeenCalledTimes(1);
  reject(new Error("save failed"));
  expect(await screen.findByText("save failed")).toBeTruthy();
  expect(screen.getByLabelText("Title")).toHaveProperty("value", "Saved draft");
  expect(screen.getByLabelText("Title")).toHaveProperty("disabled", false);
});
test("a late subtask prompt cannot change a newly selected task", async () => {
  let finish!: (value: string | null) => void;
  vi.spyOn(useUi.getState(), "askText").mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const create = vi.spyOn(api, "createPlannerTask");
  const props = { epics: [], tasks: [], onChanged: vi.fn(), onClose: vi.fn(), onReload: vi.fn() };
  const view = render(<TaskEditor task={task()} {...props} />);
  await userEvent.click(screen.getByRole("button", { name: "Add subtask" }));
  view.rerender(<TaskEditor task={task({ id: "other", title: "Other task" })} {...props} />);
  finish("Late subtask");
  await waitFor(() => expect(create).not.toHaveBeenCalled());
});

test("adding repeated subtasks keeps the parent selected and restores the add button's focus", async () => {
  const user = userEvent.setup();
  vi.spyOn(useUi.getState(), "askText").mockResolvedValueOnce("First child").mockResolvedValueOnce("Second child");
  const create = vi.spyOn(api, "createPlannerTask").mockResolvedValue(task({ id: "new-child", parent_id: "task-1" }));
  const changed = vi.fn();
  render(
    <TaskEditor
      task={task()}
      epics={[epic()]}
      tasks={[task()]}
      onChanged={changed}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  const add = screen.getByRole("button", { name: "Add subtask" });
  await user.click(add);
  await waitFor(() => expect(changed).toHaveBeenLastCalledWith(task()));
  await waitFor(() => expect(document.activeElement).toBe(add));
  await user.click(add);
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  expect(create.mock.calls.every(([input]) => input.parent_id === "task-1")).toBe(true);
  expect(changed.mock.calls.every(([selected]) => selected.id === "task-1")).toBe(true);
});

test("task details render nested subtasks and reorder only siblings while retaining the parent's draft", async () => {
  const user = userEvent.setup(),
    parent = task();
  const first = task({ id: "first", title: "First", parent_id: parent.id, position: 1024, status: "done" });
  const second = task({ id: "second", title: "Second", parent_id: parent.id, position: 2048 });
  const nested = task({ id: "nested", title: "Nested", parent_id: first.id });
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue({ ...second, revision: 4 });
  const changed = vi.fn(),
    select = vi.fn();
  render(
    <TaskEditor
      task={parent}
      epics={[epic()]}
      tasks={[parent, second, first, nested]}
      onChanged={changed}
      onSelect={select}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  expect(
    within(screen.getByRole("list", { name: "Subtasks of First" })).getByRole("button", {
      name: "Nested",
    }),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Move First earlier" })).toHaveProperty("disabled", true);
  await user.type(screen.getByLabelText("Description"), " draft");
  await user.click(screen.getByRole("button", { name: "Move Second earlier" }));
  await waitFor(() =>
    expect(move).toHaveBeenCalledExactlyOnceWith(
      "second",
      expect.objectContaining({
        parent_id: parent.id,
        status: second.status,
        position: 0,
        expected_revision: second.revision,
      }),
    ),
  );
  expect(changed).toHaveBeenCalledWith(parent);
  expect(screen.getByLabelText("Description")).toHaveProperty("value", `${parent.description} draft`);
  await user.click(screen.getByRole("button", { name: "First" }));
  expect(select).toHaveBeenCalledWith("first");
});

test("subtask reorder conflicts keep the parent selected and offer reload", async () => {
  const user = userEvent.setup(),
    parent = task();
  const children = [
    task({ id: "a", title: "A", parent_id: parent.id, position: 1024 }),
    task({ id: "b", title: "B", parent_id: parent.id, position: 2048 }),
  ];
  vi.spyOn(api, "movePlannerTask").mockRejectedValue({ code: "conflict", message: "Subtask changed elsewhere" });
  const changed = vi.fn(),
    reload = vi.fn();
  render(
    <TaskEditor
      task={parent}
      epics={[]}
      tasks={[parent, ...children]}
      onChanged={changed}
      onClose={vi.fn()}
      onReload={reload}
    />,
  );
  await user.click(screen.getByRole("button", { name: "Move B earlier" }));
  expect(await screen.findByText("Subtask changed elsewhere")).toBeTruthy();
  expect(changed).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Reload" }));
  expect(reload).toHaveBeenCalled();
});

test("adds an active task to the to-do list once", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "plannerTodos").mockResolvedValue([]);
  const create = vi.spyOn(api, "createPlannerTodo").mockResolvedValue({
    id: "todo-1",
    title: "",
    task_id: "task-1",
    position: 1024,
    revision: 1,
    created_at: "x",
    updated_at: "x",
    completed_at: null,
  });
  render(
    <TaskEditor task={task()} epics={[epic()]} tasks={[]} onChanged={vi.fn()} onClose={vi.fn()} onReload={vi.fn()} />,
  );
  await user.click(await screen.findByRole("button", { name: "Add to to-do list" }));
  expect(create).toHaveBeenCalledWith({ title: "", task_id: "task-1" });
  expect(await screen.findByRole("button", { name: "In to-do list" })).toHaveProperty("disabled", true);
});
