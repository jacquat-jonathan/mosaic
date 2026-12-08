// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { mockCommands, resetMock } from "../../ipc/mock";
import type { PlannerTask } from "../../ipc/types";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { TodoView } from "./TodoView";

const newTask = (title: string, epicId: string | null, status: PlannerTask["status"] = "new") =>
  mockCommands.plannerCreateTask({
    epic_id: epicId,
    parent_id: null,
    title,
    description: "",
    status,
    due_date: null,
    estimate_minutes: null,
  });

const rowOf = (title: string) => screen.getByText(title).closest("li") as HTMLElement;
const titles = (list: HTMLElement) => [...list.querySelectorAll(".todo-title")].map((node) => node.textContent);

beforeEach(() => {
  resetMock();
  useVault.setState({ vault: { root: "/vault", name: "Vault" } } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("to-do list", () => {
  it("adds, renames, reorders, ticks, clears and removes free to-dos", async () => {
    useUi.setState({ askText: vi.fn().mockResolvedValue("Call the bank today") } as never);
    render(<TodoView />);
    await screen.findByText(/Nothing to do yet/);
    for (const title of ["Call the bank", "Buy milk", "Book flights"]) {
      fireEvent.change(screen.getByLabelText("New to-do"), { target: { value: title } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      await screen.findByText(title);
    }
    const list = screen.getByRole("list", { name: "To do" });
    expect(titles(list)).toEqual(["Call the bank", "Buy milk", "Book flights"]);

    fireEvent.click(screen.getByLabelText("Move Book flights up"));
    await waitFor(() => expect(titles(list)).toEqual(["Call the bank", "Book flights", "Buy milk"]));
    fireEvent.click(screen.getByLabelText("Move Call the bank down"));
    await waitFor(() => expect(titles(list)).toEqual(["Book flights", "Call the bank", "Buy milk"]));

    fireEvent.click(within(rowOf("Call the bank")).getByRole("button", { name: "Rename" }));
    await screen.findByText("Call the bank today");

    fireEvent.click(screen.getByLabelText("Mark Buy milk done"));
    const done = await screen.findByRole("region", { name: "Done" });
    expect(within(done).getByText("Buy milk")).toBeTruthy();
    expect(titles(list)).toEqual(["Book flights", "Call the bank today"]);

    fireEvent.click(within(done).getByRole("button", { name: "Clear completed" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Done" })).toBeNull());

    fireEvent.click(screen.getByLabelText("Remove Book flights from the to-do list"));
    await waitFor(() => expect(screen.queryByText("Book flights")).toBeNull());
    expect((await mockCommands.plannerTodos()).map((todo) => todo.title)).toEqual(["Call the bank today"]);
  });

  it("adds Board tasks and shows their live title, epic and state", async () => {
    const epic = await mockCommands.plannerCreateEpic({ title: "Epic A", description: "", color: "#f00" });
    const ship = await newTask("Ship beta", epic.id, "in-progress");
    await newTask("Fix login", null);
    await newTask("Already done", epic.id, "done");
    render(<TodoView />);
    await screen.findByText(/Nothing to do yet/);
    fireEvent.click(screen.getByRole("button", { name: "Add from Board…" }));
    const dialog = await screen.findByRole("dialog");
    // Done tasks aren't offered.
    expect(within(dialog).queryByText("Already done")).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Search tasks"), { target: { value: "ship" } });
    expect(within(dialog).queryByText("Fix login")).toBeNull();
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Ship beta/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Add 1 task" }));
    await screen.findByText("Board task · Epic A · In progress");

    // Ticking the to-do leaves the task as it is.
    fireEvent.click(screen.getByLabelText("Mark Ship beta done"));
    await screen.findByRole("region", { name: "Done" });
    expect((await mockCommands.plannerTasks(false, false)).find((task) => task.id === ship.id)?.status).toBe(
      "in-progress",
    );

    // Renaming or archiving the task shows on the to-do list.
    await mockCommands.plannerUpdateTask(ship.id, {
      expected_revision: ship.revision,
      title: "Ship beta 2",
      clear_due_date: false,
      clear_estimate: false,
    });
    const renamed = (await mockCommands.plannerTasks(false, false)).find((task) => task.id === ship.id)!;
    await mockCommands.plannerArchiveTask(ship.id, renamed.revision);
    // The mock vault's change events name another root, so open the list again.
    cleanup();
    render(<TodoView />);
    await screen.findByText("Board task · Epic A · Archived");
    expect(screen.getByText("Ship beta 2")).toBeTruthy();
    expect(within(rowOf("Ship beta 2")).queryByRole("button", { name: "Rename" })).toBeNull();
  });

  it("shows failures and keeps the list as stored", async () => {
    await mockCommands.plannerCreateTodo({ title: "Stale", task_id: null });
    vi.spyOn(api, "updatePlannerTodo").mockRejectedValue({ code: "conflict", message: "Planner object changed" });
    render(<TodoView />);
    fireEvent.click(await screen.findByLabelText("Mark Stale done"));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
  });
});

describe("mock to-do commands", () => {
  it("refuse duplicates, hidden tasks, empty text and mixed input like the core", async () => {
    const task = await newTask("Task", null);
    await mockCommands.plannerCreateTodo({ title: "", task_id: task.id });
    await expect(mockCommands.plannerCreateTodo({ title: "", task_id: task.id })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(mockCommands.plannerCreateTodo({ title: "  ", task_id: null })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(mockCommands.plannerCreateTodo({ title: "x", task_id: task.id })).rejects.toMatchObject({
      code: "invalid",
    });
    const hidden = await newTask("Hidden", null);
    await mockCommands.plannerArchiveTask(hidden.id, hidden.revision);
    await expect(mockCommands.plannerCreateTodo({ title: "", task_id: hidden.id })).rejects.toMatchObject({
      code: "invalid",
    });
    const [linked] = await mockCommands.plannerTodos();
    await expect(
      mockCommands.plannerUpdateTodo(linked.id, { expected_revision: linked.revision, title: "Rename", done: null }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(mockCommands.plannerDeleteTodo(linked.id, linked.revision + 1)).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(mockCommands.plannerMoveTodo(linked.id, linked.revision, "missing")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});
