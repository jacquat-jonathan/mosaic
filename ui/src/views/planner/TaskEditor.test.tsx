// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { api } from "../../ipc/api";
import type { Agent, PlannerEpic, PlannerTask, PlannerWorkSession } from "../../ipc/types";
import { useAttention } from "../../state/attention";
import * as watch from "../../state/runOnWatch";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { ContextMenu, PromptDialog } from "../Overlays";
import { TaskEditor, type TaskDraft } from "./TaskEditor";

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
  remind_at: null,
  blocked_by: [],
  recurrence_rule: null,
  repeated_as: null,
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
  const update = vi.spyOn(api, "updatePlannerTask").mockResolvedValue(
    task({
      revision: 4,
      title: "Release Mosaic",
      description: "Verify signing",
      due_date: "2026-11-02",
      estimate_minutes: 45,
    }),
  );
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue(task({ revision: 5, status: "blocked" }));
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
  expect(update).toHaveBeenCalledWith(
    "task-1",
    {
      expected_revision: 3,
      title: "Release Mosaic",
      description: "Verify signing",
      due_date: "2026-11-02",
      clear_due_date: false,
      estimate_minutes: 45,
      clear_estimate: false,
    },
    "",
  );
  await user.selectOptions(screen.getByLabelText("Status"), "blocked");
  await waitFor(() => expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ status: "blocked" }), ""));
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
  await waitFor(() => expect(complete).toHaveBeenCalledWith("task-1", 3, true, "keep", ""));
  expect(ask.mock.calls.map(([request]) => request.title)).toEqual([
    "Complete task with unfinished subtasks?",
    "Cancel future work sessions?",
    "Keep future work sessions?",
  ]);
});

test("asks before completing a task whose only unfinished subtask is a grandchild", async () => {
  const user = userEvent.setup();
  vi.spyOn(api, "plannerWorkSessions").mockResolvedValue([]);
  const complete = vi.spyOn(api, "completePlannerTask").mockResolvedValue(task({ status: "done", revision: 4 }));
  const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  render(
    <TaskEditor
      task={task()}
      epics={[epic()]}
      tasks={[
        task(),
        task({ id: "child", parent_id: "task-1", status: "done" }),
        task({ id: "grandchild", parent_id: "child", status: "new" }),
      ]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );

  await user.selectOptions(screen.getByLabelText("Status"), "done");
  await waitFor(() => expect(complete).toHaveBeenCalledWith("task-1", 3, true, "cancel", ""));
  expect(ask.mock.calls.map(([request]) => request.title)).toEqual(["Complete task with unfinished subtasks?"]);
});

test("moves a subtask past a sibling of another status in one step", async () => {
  const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue(task({ id: "c", parent_id: "task-1" }));
  const subtasks = [
    task({ id: "a", title: "A", parent_id: "task-1", status: "new", position: 1024 }),
    task({ id: "b", title: "B", parent_id: "task-1", status: "done", position: 1025 }),
    task({ id: "c", title: "C", parent_id: "task-1", status: "new", position: 1026 }),
  ];
  render(
    <TaskEditor
      task={task()}
      epics={[epic()]}
      tasks={[task(), ...subtasks]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Move C earlier" }));
  await waitFor(() =>
    expect(move).toHaveBeenCalledExactlyOnceWith("c", expect.objectContaining({ status: "new", before_id: "b" }), ""),
  );
});

test("changes keep the vault activation the editor opened in, so a switch refuses them", async () => {
  const session = (generation: string) => ({ root: "/vault", generation, vault_id: "v" });
  const previous = useVault.getState().vault;
  onTestFinished(() => useVault.setState({ vault: previous }));
  useVault.setState({ vault: { root: "/vault", name: "Vault", session: session("1") } });
  const archive = vi.spyOn(api, "archivePlannerTask").mockResolvedValue(task({ archived_at: "2026-10-27" }));
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  render(
    <TaskEditor task={task()} epics={[epic()]} tasks={[]} onChanged={vi.fn()} onClose={vi.fn()} onReload={vi.fn()} />,
  );
  // The same root opened again is another activation.
  useVault.setState({ vault: { root: "/vault", name: "Vault", session: session("2") } });
  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith("task-1", 3, "1"));
});

test("creates and promotes subtasks, reorders them, and archives the task", async () => {
  const user = userEvent.setup();
  const child = task({ parent_id: "parent", position: 2048 });
  vi.spyOn(useUi.getState(), "askText").mockResolvedValue("  Verify updater  ");
  vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
  const create = vi.spyOn(api, "createPlannerTask").mockResolvedValue(task({ id: "new-child", parent_id: child.id }));
  let revision = 3;
  // The core places a task before another one itself; here "before a" lands first in the column.
  const move = vi
    .spyOn(api, "movePlannerTask")
    .mockImplementation(async (_id, input) =>
      task({ ...input, position: input.before_id === "a" ? 512 : input.position, revision: ++revision }),
    );
  const archive = vi.spyOn(api, "archivePlannerTask").mockResolvedValue(task({ archived_at: "2026-10-27" }));
  const changed = vi.fn();
  // The promoted task's column, with a drag-made midpoint: fixed offsets would skip over neighbours.
  const column = [task({ id: "a", position: 1024 }), task({ id: "b", position: 3584 })];
  render(
    <TaskEditor
      task={child}
      epics={[epic()]}
      tasks={column}
      onChanged={changed}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );

  expect(screen.getByText(/Revision 3 · Subtask/)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Add subtask" }));
  await waitFor(() =>
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ parent_id: "task-1", title: "Verify updater" }), ""),
  );
  await user.click(screen.getByRole("button", { name: "Promote" }));
  await waitFor(() => expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ parent_id: null }), ""));
  await user.click(screen.getByRole("button", { name: "Move task earlier" }));
  await user.click(screen.getByRole("button", { name: "Move task later" }));
  await waitFor(() => expect(move).toHaveBeenCalledTimes(3));
  // Each move starts from the revision the one before it wrote, and goes past exactly one neighbour.
  expect(move.mock.calls.map(([, input]) => [input.expected_revision, input.before_id])).toEqual([
    [3, undefined],
    [4, "a"],
    [5, "b"],
  ]);
  await user.click(screen.getByRole("button", { name: "Archive" }));
  await waitFor(() => expect(archive).toHaveBeenCalledWith("task-1", 3, ""));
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
  await waitFor(() => expect(restore).toHaveBeenCalledWith("task-1", 3, ""));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(trash).toHaveBeenCalledWith("task-1", 3, ""));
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
  await waitFor(() => expect(reopen).toHaveBeenCalledWith("task-1", 3, ""));
  expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 4, status: "in-qa" }), "");
});

test("a subtask of an archived task is read-only, and Restore parent task restores the parent", async () => {
  const user = userEvent.setup();
  const restore = vi.spyOn(api, "restorePlannerTask").mockResolvedValue(task({ id: "parent" }));
  const changed = vi.fn();
  const parent = task({ id: "parent", title: "Launch", revision: 7, archived_at: "2026-10-27" });
  const child = task({ id: "child", title: "Write notes", parent_id: "parent" });
  const grandchild = task({ id: "grandchild", title: "Draft", parent_id: "child" });
  const view = render(
    <TaskEditor
      task={child}
      epics={[epic()]}
      tasks={[parent, child, grandchild]}
      onChanged={changed}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  expect(
    screen.getByText(/Its parent task “Launch” is archived\. Restore the parent task to edit this subtask\./),
  ).toBeTruthy();
  expect(screen.getByLabelText("Title")).toHaveProperty("disabled", true);
  expect(screen.getByRole("button", { name: "Save changes" })).toHaveProperty("disabled", true);
  expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add subtask" })).toBeNull();
  await user.click(screen.getByRole("button", { name: "Restore parent task" }));
  await waitFor(() => expect(restore).toHaveBeenCalledWith("parent", 7, ""));
  // The subtask leaves the Archive view with its parent: the editor closes, as after Restore.
  expect(changed).toHaveBeenCalledWith(null);
  view.unmount();

  // Further down, the outermost archived task is the one to restore.
  render(
    <TaskEditor
      task={grandchild}
      epics={[epic()]}
      tasks={[parent, child, grandchild]}
      onChanged={vi.fn()}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />,
  );
  expect(screen.getByText(/“Launch”, a task it sits under, is archived/)).toBeTruthy();
  expect(screen.getByLabelText("Title")).toHaveProperty("disabled", true);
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
      "",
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

describe("unsaved edits and a new revision", () => {
  const props = { epics: [epic()], tasks: [], onChanged: vi.fn(), onClose: vi.fn(), onReload: vi.fn() };
  const typeDescription = (user: ReturnType<typeof userEvent.setup>) =>
    user.type(screen.getByLabelText("Description"), " and write the long release notes");
  const typed = "Check every platform and write the long release notes";

  test("a revision written elsewhere that leaves the fields alone keeps the edits and saves them on it", async () => {
    const user = userEvent.setup();
    const update = vi.spyOn(api, "updatePlannerTask").mockResolvedValue(task({ revision: 5, description: typed }));
    const view = render(<TaskEditor task={task()} {...props} />);
    await typeDescription(user);
    view.rerender(<TaskEditor task={task({ revision: 4, status: "in-qa" })} {...props} />);
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
    expect(screen.queryByText("This task changed elsewhere.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        "task-1",
        expect.objectContaining({ expected_revision: 4, description: typed }),
        "",
      ),
    );
  });

  test("a revision that changed the edited fields keeps the edits, shows the conflict and asks before reloading", async () => {
    const user = userEvent.setup();
    const update = vi
      .spyOn(api, "updatePlannerTask")
      .mockRejectedValue({ code: "conflict", message: "revision changed", current_hash: null });
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const onReload = vi.fn();
    const view = render(<TaskEditor task={task()} {...props} onReload={onReload} />);
    await typeDescription(user);
    const theirs = task({ revision: 4, description: "Changed by an agent" });
    view.rerender(<TaskEditor task={theirs} {...props} onReload={onReload} />);
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
    expect(screen.getByText("This task changed elsewhere.")).toBeTruthy();
    // Saving goes through the conflict: it expects the revision the edits were made on.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 3 }), ""),
    );
    expect(await screen.findByText("revision changed")).toBeTruthy();
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);

    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    expect(onReload).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(onReload).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Description")).toHaveProperty("value", "Changed by an agent");
    expect(screen.queryByText("This task changed elsewhere.")).toBeNull();
  });

  test.each([
    [
      "Status",
      (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(screen.getByLabelText("Status"), "in-qa"),
    ],
    ["Epic", (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(screen.getByLabelText("Epic"), "")],
    [
      "Promote",
      (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "Promote" })),
    ],
    [
      "Move later",
      (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByRole("button", { name: "Move task later" })),
    ],
  ])("%s saves the unsaved edits first and moves the saved revision", async (_name, act) => {
    const user = userEvent.setup();
    const child = task({ parent_id: "parent" });
    const saved = { ...child, revision: 4, description: typed };
    const update = vi.spyOn(api, "updatePlannerTask").mockResolvedValue(saved);
    const move = vi.spyOn(api, "movePlannerTask").mockResolvedValue({ ...saved, revision: 5 });
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValue(true);
    const view = render(
      <TaskEditor task={child} {...props} tasks={[task({ id: "sibling", parent_id: "parent", position: 2048 })]} />,
    );
    await typeDescription(user);
    await act(user);
    await waitFor(() =>
      expect(move).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 4 }), ""),
    );
    expect(update).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ expected_revision: 3, description: typed }),
      "",
    );
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(move.mock.invocationCallOrder[0]);
    expect(ask.mock.calls.every(([request]) => request.title !== "Discard task changes?")).toBe(true);
    // The Board reloads the moved revision: the saved text stays.
    view.rerender(<TaskEditor task={{ ...saved, revision: 5 }} {...props} />);
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
  });
});

describe("Run workflow", () => {
  const workflow = (title: string, ask: string | null = null): Agent => ({
    name: title.toLowerCase(),
    title,
    description: "",
    path: `Agents/${title}.md`,
    skill_folder: false,
    schedule: null,
    on: [],
    model: null,
    may_change: [],
    web: false,
    run_on: ["task"],
    run_on_unknown: [],
    ask,
    instructions: "",
  });
  const handlers = { onChanged: vi.fn(), onClose: vi.fn(), onReload: vi.fn() };
  const ui = (item: PlannerTask, epics = [epic()]) => (
    <>
      <TaskEditor task={item} epics={epics} tasks={[item]} {...handlers} />
      <ContextMenu />
      <PromptDialog />
    </>
  );
  const button = () => screen.getByRole("button", { name: "Run workflow" });
  const choose = async (name: string) => {
    await userEvent.click(button());
    await userEvent.click(await screen.findByRole("menuitem", { name }));
  };
  beforeEach(() => {
    for (const handler of Object.values(handlers)) handler.mockReset();
    useVault.setState({ vault: { root: "/vault", name: "Vault" } });
    useUi.setState(useUi.getInitialState());
    useAttention.setState({ agents: [workflow("Plan"), workflow("Split", "Into how many?")] });
    vi.spyOn(api, "tesseraRunOn").mockResolvedValue({ id: 7, waiting: false });
    vi.spyOn(api, "updatePlannerTask").mockImplementation(async (_id, input) =>
      task({ revision: 4, title: input.title!.trim() }),
    );
    vi.spyOn(watch, "watchRunOn").mockImplementation(() => {});
  });
  afterEach(() => {
    useUi.setState({ menu: null, prompt: null });
    useAttention.setState({ agents: [] });
    useVault.setState({ vault: null });
  });

  test("opens a menu under the button, and dismissing it changes nothing", async () => {
    render(ui(task()));
    expect(button().previousElementSibling?.textContent).toBe("Add subtask");
    button().getBoundingClientRect = () => new DOMRect(10, 20, 90, 30);
    await userEvent.type(screen.getByLabelText("Title"), " soon");
    await userEvent.click(button());
    await screen.findByRole("menu");
    expect(useUi.getState().menu).toMatchObject({ x: 10, y: 54 });
    expect(useUi.getState().menu!.trigger === button()).toBe(true);
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Plan",
      "Split…",
      "Set up workflows…",
    ]);
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(button());

    await userEvent.click(button());
    await screen.findByRole("menu");
    await userEvent.click(button());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Ship release soon");
    expect(api.updatePlannerTask).not.toHaveBeenCalled();
    expect(api.tesseraRunOn).not.toHaveBeenCalled();
  });

  test("starts without saving when nothing was edited", async () => {
    render(ui(task({ due_date: "2026-11-02", estimate_minutes: 45 })));
    await choose("Plan");
    await waitFor(() =>
      expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith(
        "plan",
        { kind: "task", id: "task-1", title: "Ship release" },
        null,
        "",
      ),
    );
    expect(api.updatePlannerTask).not.toHaveBeenCalled();
    expect(handlers.onChanged).not.toHaveBeenCalled();
  });

  test.each([
    ["Title", " now", { title: "Ship release now" }],
    ["Description", " twice", { description: "Check every platform twice" }],
    ["Due date", "2026-11-02", { due_date: "2026-11-02" }],
    ["Estimate (minutes)", "45", { estimate_minutes: 45 }],
  ])("saves an edited %s first", async (label, text, saved) => {
    render(ui(task()));
    await userEvent.type(screen.getByLabelText(label), text);
    await choose("Plan");
    await waitFor(() => expect(api.tesseraRunOn).toHaveBeenCalledOnce());
    expect(api.updatePlannerTask).toHaveBeenCalledExactlyOnceWith(
      "task-1",
      expect.objectContaining({ expected_revision: 3, ...saved }),
      "",
    );
  });

  test("saves before the question, then runs on the saved title with the editor still open", async () => {
    let finish!: (saved: PlannerTask) => void;
    vi.mocked(api.updatePlannerTask).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(ui(task()));
    await userEvent.type(screen.getByLabelText("Title"), " now ");
    await choose("Split…");
    expect(button()).toHaveProperty("disabled", true);
    expect(screen.queryByRole("dialog")).toBeNull();
    const saved = task({ revision: 4, title: "Ship release now" });
    await act(async () => finish(saved));
    expect(handlers.onChanged).toHaveBeenCalledExactlyOnceWith(saved);
    expect(handlers.onClose).not.toHaveBeenCalled();
    await userEvent.type(await screen.findByRole("textbox", { name: "Into how many?" }), "Three{Enter}");
    await waitFor(() =>
      expect(api.tesseraRunOn).toHaveBeenCalledExactlyOnceWith(
        "split",
        { kind: "task", id: "task-1", title: "Ship release now" },
        "Three",
        "",
      ),
    );
    expect(document.activeElement).toBe(button());
  });

  test.each([
    ["an error", new Error("save failed"), "save failed", false],
    ["a task changed elsewhere", { code: "conflict", message: "revision changed" }, "revision changed", true],
  ])("shows %s and starts nothing when it can't save", async (_name, reason, text, conflict) => {
    vi.mocked(api.updatePlannerTask).mockRejectedValue(reason);
    render(ui(task()));
    await userEvent.type(screen.getByLabelText("Title"), " now");
    await choose("Split…");
    expect(await screen.findByText(text)).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Reload" })).toBe(conflict);
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Ship release now");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.tesseraRunOn).not.toHaveBeenCalled();
  });

  describe("Set up workflows…", () => {
    const openView = vi.fn();
    beforeEach(() => {
      openView.mockReset();
      useUi.setState({ openView });
      // Nothing set up yet: the menu has no other entry.
      useAttention.setState({ agents: [] });
    });

    test("saves the edits before leaving the Board", async () => {
      let finish!: (saved: PlannerTask) => void;
      vi.mocked(api.updatePlannerTask).mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      render(ui(task()));
      await userEvent.type(screen.getByLabelText("Title"), " now");
      await choose("Set up workflows…");
      expect(api.updatePlannerTask).toHaveBeenCalledExactlyOnceWith(
        "task-1",
        expect.objectContaining({ expected_revision: 3, title: "Ship release now" }),
        "",
      );
      expect(openView).not.toHaveBeenCalled();
      const saved = task({ revision: 4, title: "Ship release now" });
      await act(async () => finish(saved));
      expect(handlers.onChanged).toHaveBeenCalledExactlyOnceWith(saved);
      expect(openView).toHaveBeenCalledExactlyOnceWith("workflows");
      expect(api.tesseraRunOn).not.toHaveBeenCalled();
    });

    test.each([
      ["an error", new Error("save failed"), "save failed", false],
      ["a task changed elsewhere", { code: "conflict", message: "revision changed" }, "revision changed", true],
    ])("stays with the edits and shows %s when it can't save", async (_name, reason, text, conflict) => {
      vi.mocked(api.updatePlannerTask).mockRejectedValue(reason);
      render(ui(task()));
      await userEvent.type(screen.getByLabelText("Title"), " now");
      await choose("Set up workflows…");
      expect(await screen.findByText(text)).toBeTruthy();
      expect(!!screen.queryByRole("button", { name: "Reload" })).toBe(conflict);
      expect(screen.getByLabelText("Title")).toHaveProperty("value", "Ship release now");
      expect(openView).not.toHaveBeenCalled();
    });

    test("leaves at once when nothing was edited", async () => {
      render(ui(task()));
      await choose("Set up workflows…");
      await waitFor(() => expect(openView).toHaveBeenCalledExactlyOnceWith("workflows"));
      expect(api.updatePlannerTask).not.toHaveBeenCalled();
    });
  });

  test("still starts when the saved task reaches the Board before the save returns", async () => {
    let finish!: (saved: PlannerTask) => void;
    vi.mocked(api.updatePlannerTask).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const view = render(ui(task()));
    await userEvent.type(screen.getByLabelText("Title"), " now");
    await choose("Plan");
    const saved = task({ revision: 4, title: "Ship release now" });
    view.rerender(ui(saved));
    await act(async () => finish(saved));
    expect(api.tesseraRunOn).toHaveBeenCalledOnce();
  });

  test("uses the task as it is when the workflow is chosen, not when the menu opened", async () => {
    const view = render(ui(task()));
    await userEvent.click(button());
    const plan = await screen.findByRole("menuitem", { name: "Plan" });
    view.rerender(ui(task({ revision: 4, title: "Renamed elsewhere" })));
    await userEvent.click(plan);
    await waitFor(() =>
      expect(api.tesseraRunOn).toHaveBeenCalledWith(
        "plan",
        { kind: "task", id: "task-1", title: "Renamed elsewhere" },
        null,
        "",
      ),
    );
    expect(api.updatePlannerTask).not.toHaveBeenCalled();
  });

  test.each([
    ["an archived task", task({ archived_at: "2026-10-27" }), [epic()]],
    ["a deleted task", task({ archived_at: "2026-10-27", trashed_at: "2026-10-27" }), [epic()]],
    ["a task in an archived epic", task(), [epic({ archived_at: "2026-10-27" })]],
  ])("isn't offered for %s", (_name, item, epics) => {
    render(ui(item, epics));
    expect(screen.queryByRole("button", { name: "Run workflow" })).toBeNull();
  });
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
    remind_at: null,
    section_id: null,
  });
  render(
    <TaskEditor task={task()} epics={[epic()]} tasks={[]} onChanged={vi.fn()} onClose={vi.fn()} onReload={vi.fn()} />,
  );
  await user.click(await screen.findByRole("button", { name: "Add to to-do list" }));
  expect(create).toHaveBeenCalledWith({ title: "", task_id: "task-1" }, "");
  expect(await screen.findByRole("button", { name: "In to-do list" })).toHaveProperty("disabled", true);
});

describe("unsaved edits", () => {
  const setup = () => {
    const onDraft = vi.fn<(draft: TaskDraft | null) => void>();
    const onClose = vi.fn();
    render(
      <TaskEditor
        task={task()}
        epics={[epic()]}
        tasks={[]}
        onChanged={vi.fn()}
        onClose={onClose}
        onReload={vi.fn()}
        onDraft={onDraft}
      />,
    );
    return { onDraft, onClose, draft: () => onDraft.mock.lastCall?.[0] };
  };

  test("close without a question when there are none", async () => {
    const user = userEvent.setup();
    const ask = vi.spyOn(useUi.getState(), "ask");
    const { onDraft, onClose } = setup();
    await user.click(screen.getByRole("button", { name: "Close task editor" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
    expect(onDraft).not.toHaveBeenCalled();
  });

  test("are asked about before Close: Cancel keeps them, Discard puts the task back", async () => {
    const user = userEvent.setup();
    const ask = vi.spyOn(useUi.getState(), "ask").mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const { onClose, draft } = setup();
    await user.type(screen.getByLabelText("Title"), " now");
    expect(draft()?.dirty()).toBe(true);

    const close = screen.getByRole("button", { name: "Close task editor" });
    await user.click(close);
    await waitFor(() => expect(ask).toHaveBeenCalledOnce());
    expect(ask).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Discard task changes?", confirmLabel: "Discard changes", danger: true }),
    );
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Ship release now");
    expect(close).toBe(document.activeElement);

    await user.click(close);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(screen.getByLabelText("Title")).toHaveProperty("value", "Ship release");
    expect(draft()).toBeNull();
  });

  test("are asked about once while the question is open", async () => {
    const user = userEvent.setup();
    let answer!: (ok: boolean) => void;
    const ask = vi.spyOn(useUi.getState(), "ask").mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    const { draft } = setup();
    await user.type(screen.getByLabelText("Description"), "!");
    const current = draft()!;
    const first = current.leave(),
      second = current.leave();
    expect(ask).toHaveBeenCalledOnce();
    await act(async () => answer(false));
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(current.dirty()).toBe(true);
  });

  test("are no longer unsaved once saved, before the Board reloads the task", async () => {
    const user = userEvent.setup();
    const ask = vi.spyOn(useUi.getState(), "ask");
    vi.spyOn(api, "updatePlannerTask").mockResolvedValue(task({ revision: 4, title: "Ship it" }));
    const { onClose, draft } = setup();
    const title = screen.getByLabelText("Title");
    await user.clear(title);
    await user.type(title, "Ship it");
    const current = draft()!;
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(draft()).toBeNull());
    expect(current.dirty()).toBe(false);
    expect(await current.leave()).toBe(true);
    await user.click(screen.getByRole("button", { name: "Close task editor" }));
    expect(onClose).toHaveBeenCalledOnce();
    expect(ask).not.toHaveBeenCalled();
  });
});

/** Stands in for the Board: whatever the editor writes comes back as the task it shows, as after a reload. */
function Board({ initial, changed }: { initial: PlannerTask; changed(task: PlannerTask | null): void }) {
  const [shown, setShown] = useState(initial);
  return (
    <TaskEditor
      key={shown.id}
      task={shown}
      epics={[epic()]}
      tasks={[shown]}
      onChanged={(value) => {
        changed(value);
        if (value) setShown(value);
      }}
      onClose={vi.fn()}
      onReload={vi.fn()}
    />
  );
}

describe("the reminder", () => {
  const later = "2099-01-05T08:00:00Z";
  const pick = async (user: ReturnType<typeof userEvent.setup>, trigger: RegExp, option: RegExp) => {
    await user.click(screen.getByRole("button", { name: trigger }));
    const picker = screen.getByRole("dialog", { name: "Reminder for Ship release" });
    await user.click(within(picker).getByRole("button", { name: option }));
  };
  test("is set from a quick choice on the task's revision and shown at once", async () => {
    const user = userEvent.setup();
    const remind = vi.spyOn(api, "setPlannerTaskReminder").mockResolvedValue(task({ revision: 4, remind_at: later }));
    const changed = vi.fn();
    render(
      <TaskEditor task={task()} epics={[epic()]} tasks={[]} onChanged={changed} onClose={vi.fn()} onReload={vi.fn()} />,
    );
    await pick(user, /^Set a reminder for Ship release$/, /^Tomorrow morning/);
    await waitFor(() => expect(remind).toHaveBeenCalledOnce());
    const [id, revision, at] = remind.mock.calls[0];
    expect([id, revision]).toEqual(["task-1", 3]);
    expect(at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00Z$/);
    expect(new Date(at as string).getHours()).toBe(9);
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ revision: 4, remind_at: later }));
    // Before the Board reloads the task, the editor already shows the new reminder.
    expect(await screen.findByRole("button", { name: /^Reminder: .*Change it$/ })).toBeTruthy();
  });

  test("is removed", async () => {
    const user = userEvent.setup();
    const remind = vi.spyOn(api, "setPlannerTaskReminder").mockResolvedValue(task({ revision: 4 }));
    render(
      <TaskEditor
        task={task({ remind_at: later })}
        epics={[epic()]}
        tasks={[]}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    await pick(user, /^Reminder: .*Change it$/, /^Remove reminder$/);
    await waitFor(() => expect(remind).toHaveBeenCalledWith("task-1", 3, null, ""));
    expect(await screen.findByRole("button", { name: "Set a reminder for Ship release" })).toBeTruthy();
  });

  test("saves unsaved edits first and lands on the saved revision, while the Board reloads", async () => {
    const user = userEvent.setup();
    const update = vi
      .spyOn(api, "updatePlannerTask")
      .mockResolvedValue(task({ revision: 4, description: "Check every platform twice" }));
    const remind = vi
      .spyOn(api, "setPlannerTaskReminder")
      .mockResolvedValue(task({ revision: 5, description: "Check every platform twice", remind_at: later }));
    const changed = vi.fn();
    render(<Board initial={task()} changed={changed} />);
    await user.type(screen.getByLabelText("Description"), " twice");
    await pick(user, /^Set a reminder for Ship release$/, /^In 1 hour/);
    await waitFor(() => expect(remind).toHaveBeenCalledOnce());
    expect(update).toHaveBeenCalledWith(
      "task-1",
      expect.objectContaining({ expected_revision: 3, description: "Check every platform twice" }),
      "",
    );
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(remind.mock.invocationCallOrder[0]);
    expect(remind.mock.calls[0][1]).toBe(4);
    await waitFor(() => expect(changed).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 5 })));
    expect(screen.getByLabelText("Description")).toHaveProperty("value", "Check every platform twice");
    expect(screen.getByRole("button", { name: /^Reminder: .*Change it$/ })).toBeTruthy();
  });

  test.each([
    ["a conflict", { code: "conflict", message: "revision changed" }, "revision changed", true],
    ["a failure", new Error("Planner is busy"), "Planner is busy", false],
  ])("shows %s after the saved edits were reloaded", async (_name, reason, text, conflict) => {
    const user = userEvent.setup();
    vi.spyOn(api, "updatePlannerTask").mockResolvedValue(
      task({ revision: 4, description: "Check every platform twice" }),
    );
    let fail: (reason: unknown) => void = () => {};
    const remind = vi.spyOn(api, "setPlannerTaskReminder").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const changed = vi.fn();
    render(<Board initial={task()} changed={changed} />);
    await user.type(screen.getByLabelText("Description"), " twice");
    await pick(user, /^Set a reminder for Ship release$/, /^In 1 hour/);
    await waitFor(() => expect(remind).toHaveBeenCalledOnce());
    // The Board has shown the saved revision by the time the reminder fails.
    await waitFor(() => expect(changed).toHaveBeenCalledWith(expect.objectContaining({ revision: 4 })));
    await act(async () => fail(reason));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Reload" })).toBe(conflict);
    expect(changed).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Set a reminder for Ship release" })).toBeTruthy();
  });
});

test("Reload after a conflict with the same text as the other change saves on the new revision", async () => {
  const user = userEvent.setup();
  const update = vi.spyOn(api, "updatePlannerTask").mockResolvedValue(task({ revision: 5, description: "Theirs" }));
  const props = { epics: [epic()], tasks: [], onChanged: vi.fn(), onClose: vi.fn(), onReload: vi.fn() };
  const view = render(<TaskEditor task={task()} {...props} />);
  await user.clear(screen.getByLabelText("Description"));
  await user.type(screen.getByLabelText("Description"), "Theirs");
  view.rerender(<TaskEditor task={task({ revision: 4, description: "Theirs" })} {...props} />);
  expect(screen.getByText("This task changed elsewhere.")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(props.onReload).toHaveBeenCalledOnce());
  expect(screen.queryByText("This task changed elsewhere.")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  await waitFor(() =>
    expect(update).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 4 }), ""),
  );
});

describe("dependencies and repeating", () => {
  const spec = task({ id: "spec", title: "Write spec", status: "in-progress", epic_id: null });
  const done = task({ id: "done", title: "Old work", status: "done" });
  const parent = task({ id: "parent", title: "Launch" });
  const child = task({ id: "child", title: "Draft notes", parent_id: "parent" });

  test("lists blockers and the tasks it blocks, opens one and stops waiting on another", async () => {
    const user = userEvent.setup();
    const remove = vi.spyOn(api, "plannerRemoveTaskDependency").mockResolvedValue(task({ blocked_by: ["done"] }));
    const changed = vi.fn(),
      select = vi.fn();
    const waiter = task({ id: "waiter", title: "Publish", blocked_by: ["task-1"] });
    render(
      <TaskEditor
        task={task({ blocked_by: ["child", "done", "gone"] })}
        epics={[epic()]}
        tasks={[parent, child, done, waiter]}
        onChanged={changed}
        onClose={vi.fn()}
        onReload={vi.fn()}
        onSelect={select}
      />,
    );
    const blockedBy = screen.getByRole("region", { name: "Blocked by" });
    await user.click(within(blockedBy).getByRole("button", { name: "Draft notes, In progress" }));
    expect(select).toHaveBeenCalledWith("child");
    expect(within(blockedBy).getByText("Launch › Draft notes")).toBeTruthy();
    expect(
      within(blockedBy).getByRole("button", { name: "Archived or deleted task, Archived or deleted" }),
    ).toHaveProperty("disabled", true);
    await user.click(within(blockedBy).getByRole("button", { name: "Stop waiting on Draft notes" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("task-1", "child", ""));
    expect(changed).toHaveBeenCalledWith(expect.objectContaining({ blocked_by: ["done"] }));
    const blocks = screen.getByRole("region", { name: "Blocks" });
    expect(within(blocks).getByRole("button", { name: "Publish" })).toBeTruthy();
  });

  test("picks a blocker among the other tasks, leaving out itself, its family and its blockers", async () => {
    const user = userEvent.setup();
    const add = vi.spyOn(api, "plannerAddTaskDependency").mockResolvedValue(task({ blocked_by: ["done", "spec"] }));
    const sub = task({ id: "sub", title: "Own subtask", parent_id: "task-1" });
    const changed = vi.fn();
    render(
      <TaskEditor
        task={task({ blocked_by: ["done"] })}
        epics={[epic()]}
        tasks={[task(), sub, spec, done, parent, child]}
        onChanged={changed}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    await user.click(within(screen.getByRole("region", { name: "Blocked by" })).getByRole("button", { name: "Add…" }));
    const picker = useUi.getState().picker!;
    expect(picker.title).toBe("Ship release waits on");
    expect(picker.items.map((item) => [item.id, item.label, item.detail])).toEqual([
      ["spec", "Write spec", "In progress"],
      ["parent", "Launch", "In progress"],
      ["child", "Launch › Draft notes", "In progress"],
    ]);
    act(() => picker.onPick(picker.items[0]));
    await waitFor(() => expect(add).toHaveBeenCalledWith("task-1", "spec", ""));
    await waitFor(() =>
      expect(changed).toHaveBeenCalledWith(expect.objectContaining({ blocked_by: ["done", "spec"] })),
    );
  });

  test("a refused dependency shows why", async () => {
    const user = userEvent.setup();
    vi.spyOn(api, "plannerAddTaskDependency").mockRejectedValue(
      Object.assign(
        new Error('"Ship release" can\'t wait on "Write spec", because "Write spec" already waits on "Ship release"'),
        {
          code: "invalid",
        },
      ),
    );
    render(
      <TaskEditor
        task={task()}
        epics={[epic()]}
        tasks={[task(), spec]}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Add…" }));
    const picker = useUi.getState().picker!;
    act(() => picker.onPick(picker.items[0]));
    expect(await screen.findByText(/already waits on "Ship release"/)).toBeTruthy();
  });

  test("Repeat offers choices for the due date and writes the rule on the task's revision", async () => {
    const user = userEvent.setup();
    const update = vi
      .spyOn(api, "updatePlannerTask")
      .mockResolvedValue(
        task({ revision: 4, due_date: "2026-12-16", recurrence_rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }),
      );
    render(
      <TaskEditor
        task={task({ due_date: "2026-12-16" })}
        epics={[epic()]}
        tasks={[]}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    const repeat = screen.getByLabelText("Repeat");
    expect(
      within(repeat)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Never", "Daily", "Weekdays", "Weekly on Wednesday", "Every 2 weeks", "Monthly on day 16"]);
    await user.selectOptions(repeat, "Weekdays");
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        "task-1",
        {
          expected_revision: 3,
          clear_due_date: false,
          clear_estimate: false,
          recurrence_rule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
        },
        "",
      ),
    );
    expect(await screen.findByText("Completing it creates the next task.")).toBeTruthy();
    await user.selectOptions(screen.getByLabelText("Repeat"), "Never");
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith(
        "task-1",
        { expected_revision: 4, clear_due_date: false, clear_estimate: false, clear_recurrence: true },
        "",
      ),
    );
  });

  test("a rule set elsewhere shows as Custom, and sub-tasks don't repeat", () => {
    const { unmount } = render(
      <TaskEditor
        task={task({ recurrence_rule: "FREQ=DAILY;INTERVAL=3" })}
        epics={[epic()]}
        tasks={[]}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    const repeat = screen.getByLabelText("Repeat") as HTMLSelectElement;
    expect(repeat.selectedOptions[0].textContent).toBe("Custom: Repeats every 3 days");
    unmount();
    render(
      <TaskEditor
        task={child}
        epics={[epic()]}
        tasks={[parent]}
        onChanged={vi.fn()}
        onClose={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    expect(screen.queryByLabelText("Repeat")).toBeNull();
  });
});

describe("a Blocked task unblocked elsewhere while it is open", () => {
  // Core's auto-unblock (a blocker done, archived or trashed) moves the task to New in a new
  // revision; the Board reloads on `planner-changed` and hands the editor that revision.
  const props = { epics: [epic()], onChanged: vi.fn(), onClose: vi.fn(), onReload: vi.fn() };
  const blocker = task({ id: "blocker", title: "Blocker", status: "in-progress" });
  const blocked = task({ status: "blocked", blocked_by: ["blocker"] });
  const unblocked = task({ status: "new", blocked_by: ["blocker"], revision: 4 });
  const typed = "Check every platform and the notes";

  test("with no unsaved edits it takes the change, without a conflict", () => {
    const view = render(<TaskEditor task={blocked} tasks={[blocker, blocked]} {...props} />);
    expect(screen.getByLabelText("Status")).toHaveProperty("value", "blocked");
    const done = { ...blocker, status: "done" as const, revision: 2 };
    view.rerender(<TaskEditor task={unblocked} tasks={[done, unblocked]} {...props} />);
    expect(screen.getByLabelText("Status")).toHaveProperty("value", "new");
    expect(screen.getByLabelText("Description")).toHaveProperty("value", "Check every platform");
    expect(screen.queryByText("This task changed elsewhere.")).toBeNull();
    expect(screen.getByText(/Revision 4/)).toBeTruthy();
  });

  test("with unsaved edits a save that lost the race shows the conflict, and the reload keeps the edits", async () => {
    const user = userEvent.setup();
    const update = vi
      .spyOn(api, "updatePlannerTask")
      .mockRejectedValueOnce({ code: "conflict", message: "revision changed", current_hash: null })
      .mockResolvedValueOnce({ ...unblocked, revision: 5, description: typed });
    const view = render(<TaskEditor task={blocked} tasks={[blocker, blocked]} {...props} />);
    await user.type(screen.getByLabelText("Description"), " and the notes");
    // The save expects revision 3, which auto-unblock has just replaced.
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith("task-1", expect.objectContaining({ expected_revision: 3 }), ""),
    );
    expect(await screen.findByText("revision changed")).toBeTruthy();
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);

    // The reload brings the unblocked revision: it changed only the status, so the edits stay and
    // apply to it unchanged.
    view.rerender(<TaskEditor task={unblocked} tasks={[blocker, unblocked]} {...props} />);
    expect(screen.getByLabelText("Status")).toHaveProperty("value", "new");
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
    expect(screen.queryByText("This task changed elsewhere.")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith(
        "task-1",
        expect.objectContaining({ expected_revision: 4, description: typed }),
        "",
      ),
    );
  });

  test("with unsaved edits to a field the other change also touched it shows the conflict", async () => {
    const user = userEvent.setup();
    const view = render(<TaskEditor task={blocked} tasks={[blocker, blocked]} {...props} />);
    await user.type(screen.getByLabelText("Description"), " and the notes");
    const theirs = { ...unblocked, description: "Unblocked by an agent" };
    view.rerender(<TaskEditor task={theirs} tasks={[blocker, theirs]} {...props} />);
    expect(screen.getByLabelText("Status")).toHaveProperty("value", "new");
    expect(screen.getByLabelText("Description")).toHaveProperty("value", typed);
    expect(screen.getByText("This task changed elsewhere.")).toBeTruthy();
  });
});
