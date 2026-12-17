// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../ipc/api";
import { mockCommands, resetMock } from "../../ipc/mock";
import type { PlannerTask } from "../../ipc/types";
import { useUi } from "../../state/ui";
import { useVault } from "../../state/vault";
import { TodoView } from "./TodoView";

const newTask = (
  title: string,
  epicId: string | null,
  status: PlannerTask["status"] = "new",
  parentId: string | null = null,
) =>
  mockCommands.plannerCreateTask(
    {
      epic_id: epicId,
      parent_id: parentId,
      title,
      description: "",
      status,
      due_date: null,
      estimate_minutes: null,
    },
    "",
  );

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

    // The handle moves a to-do with the arrow keys; Alt+arrow works anywhere in the row.
    fireEvent.keyDown(screen.getByLabelText("Reorder Book flights"), { key: "ArrowUp" });
    await waitFor(() => expect(titles(list)).toEqual(["Call the bank", "Book flights", "Buy milk"]));
    fireEvent.keyDown(screen.getByLabelText("Mark Call the bank done"), { key: "ArrowDown", altKey: true });
    await waitFor(() => expect(titles(list)).toEqual(["Book flights", "Call the bank", "Buy milk"]));
    // Past either end nothing moves.
    fireEvent.keyDown(screen.getByLabelText("Reorder Book flights"), { key: "ArrowUp" });
    expect(titles(list)).toEqual(["Book flights", "Call the bank", "Buy milk"]);

    fireEvent.click(within(rowOf("Call the bank")).getByRole("button", { name: "Rename Call the bank" }));
    await screen.findByText("Call the bank today");

    fireEvent.click(screen.getByLabelText("Mark Buy milk done"));
    const done = await screen.findByRole("region", { name: "Done" });
    expect(within(done).getByText("Buy milk")).toBeTruthy();
    expect(titles(list)).toEqual(["Book flights", "Call the bank today"]);

    fireEvent.click(within(done).getByRole("button", { name: "Clear completed" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Done" })).toBeNull());

    fireEvent.click(screen.getByLabelText("Remove Book flights from the to-do list"));
    await waitFor(() => expect(screen.queryByText("Book flights")).toBeNull());
    expect((await mockCommands.plannerTodos("")).map((todo) => todo.title)).toEqual(["Call the bank today"]);
  });

  it("adds Board tasks and shows their live title, epic and state", async () => {
    const epic = await mockCommands.plannerCreateEpic({ title: "Epic A", description: "", color: "#f00" }, "");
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
    await screen.findByRole("button", { name: "Open Ship beta on the Board" });
    const row = rowOf("Ship beta");
    expect(within(row).getByText("Epic A")).toBeTruthy();
    expect(within(row).getByText("In progress")).toBeTruthy();
    expect(within(row).getByRole("button", { name: "Open Ship beta on the Board" })).toBeTruthy();

    // Ticking the to-do leaves the task as it is.
    fireEvent.click(screen.getByLabelText("Mark Ship beta done"));
    await screen.findByRole("region", { name: "Done" });
    expect((await mockCommands.plannerTasks(false, false, "")).find((task) => task.id === ship.id)?.status).toBe(
      "in-progress",
    );

    // Renaming or archiving the task shows on the to-do list.
    await mockCommands.plannerUpdateTask(
      ship.id,
      {
        expected_revision: ship.revision,
        title: "Ship beta 2",
        clear_due_date: false,
        clear_estimate: false,
      },
      "",
    );
    const renamed = (await mockCommands.plannerTasks(false, false, "")).find((task) => task.id === ship.id)!;
    await mockCommands.plannerArchiveTask(ship.id, renamed.revision, "");
    // The mock vault's change events name another root, so open the list again.
    cleanup();
    render(<TodoView />);
    await screen.findByText("Archived");
    expect(within(rowOf("Ship beta 2")).getByText("Epic A")).toBeTruthy();
    expect(within(rowOf("Ship beta 2")).queryByRole("button", { name: /^Rename/ })).toBeNull();
  });

  it("doesn't offer subtasks of an archived or deleted parent task, at any depth", async () => {
    const epic = await mockCommands.plannerCreateEpic({ title: "Epic A", description: "", color: "#f00" }, "");
    const parent = await newTask("Archived parent", epic.id);
    const child = await newTask("Child step", epic.id, "new", parent.id);
    await newTask("Grandchild step", epic.id, "in-progress", child.id);
    const binned = await newTask("Deleted parent", null);
    await newTask("Binned child", null, "new", binned.id);
    await newTask("Still open", epic.id);
    await mockCommands.plannerArchiveTask(parent.id, parent.revision, "");
    await mockCommands.plannerArchiveTask(binned.id, binned.revision, "");
    await mockCommands.plannerTrashTask(binned.id, binned.revision + 1, "");
    render(<TodoView />);
    await screen.findByText(/Nothing to do yet/);
    fireEvent.click(screen.getByRole("button", { name: "Add from Board…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Still open")).toBeTruthy();
    for (const title of ["Archived parent", "Child step", "Grandchild step", "Deleted parent", "Binned child"])
      expect(within(dialog).queryByText(title)).toBeNull();
  });

  it("shows a task under an archived or deleted parent task as Archived or Deleted", async () => {
    const parent = await newTask("Parent", null);
    const child = await newTask("Child step", null, "in-progress", parent.id);
    const grandchild = await newTask("Grandchild step", null, "blocked", child.id);
    const binned = await newTask("Binned parent", null);
    const binnedChild = await newTask("Binned child", null, "new", binned.id);
    for (const task of [child, grandchild, binnedChild])
      await mockCommands.plannerCreateTodo({ title: "", task_id: task.id }, "");
    await mockCommands.plannerArchiveTask(parent.id, parent.revision, "");
    await mockCommands.plannerArchiveTask(binned.id, binned.revision, "");
    await mockCommands.plannerTrashTask(binned.id, binned.revision + 1, "");
    render(<TodoView />);
    await screen.findByText("Grandchild step");
    expect(within(rowOf("Child step")).getByText("Archived")).toBeTruthy();
    expect(within(rowOf("Child step")).queryByText("In progress")).toBeNull();
    expect(within(rowOf("Grandchild step")).getByText("Archived")).toBeTruthy();
    expect(within(rowOf("Binned child")).getByText("Deleted")).toBeTruthy();
  });

  it("shows failures and keeps the list as stored", async () => {
    await mockCommands.plannerCreateTodo({ title: "Stale", task_id: null }, "");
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
    await mockCommands.plannerCreateTodo({ title: "", task_id: task.id }, "");
    await expect(mockCommands.plannerCreateTodo({ title: "", task_id: task.id }, "")).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(mockCommands.plannerCreateTodo({ title: "  ", task_id: null }, "")).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(mockCommands.plannerCreateTodo({ title: "x", task_id: task.id }, "")).rejects.toMatchObject({
      code: "invalid",
    });
    const hidden = await newTask("Hidden", null);
    await mockCommands.plannerArchiveTask(hidden.id, hidden.revision, "");
    await expect(mockCommands.plannerCreateTodo({ title: "", task_id: hidden.id }, "")).rejects.toMatchObject({
      code: "invalid",
    });
    const [linked] = await mockCommands.plannerTodos("");
    await expect(
      mockCommands.plannerUpdateTodo(
        linked.id,
        { expected_revision: linked.revision, title: "Rename", done: null },
        "",
      ),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(mockCommands.plannerDeleteTodo(linked.id, linked.revision + 1, "")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(mockCommands.plannerMoveTodo(linked.id, linked.revision, "missing", null, "")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("to-do reminders, dragging and the Done section", () => {
  afterEach(() => vi.useRealTimers());

  it("sets a reminder from a preset or a time of your own, shows it, and removes it", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 10, 10, 20) });
    await mockCommands.plannerCreateTodo({ title: "Buy milk", task_id: null }, "");
    render(<TodoView />);
    const row = await waitFor(() => rowOf("Buy milk"));
    fireEvent.click(within(row).getByRole("button", { name: "Set a reminder for Buy milk" }));
    const picker = within(row).getByRole("dialog", { name: "Reminder for Buy milk" });
    expect(within(picker).getByRole("button", { name: /This evening/ })).toBeTruthy();
    fireEvent.click(within(picker).getByRole("button", { name: /In 1 hour/ }));
    await waitFor(async () =>
      expect((await mockCommands.plannerTodos(""))[0].remind_at).toBe(
        new Date(2026, 11, 10, 11, 20).toISOString().replace(".000Z", "Z"),
      ),
    );
    expect(await within(rowOf("Buy milk")).findByText(/Today/)).toBeTruthy();
    expect(screen.getByText(/1 reminder/)).toBeTruthy();

    fireEvent.click(within(rowOf("Buy milk")).getByRole("button", { name: "Change reminder for Buy milk" }));
    const custom = within(rowOf("Buy milk")).getByLabelText("Pick a date and time");
    fireEvent.change(custom, { target: { value: "2026-12-24T08:30" } });
    fireEvent.click(within(rowOf("Buy milk")).getByRole("button", { name: "Set" }));
    await waitFor(async () =>
      expect((await mockCommands.plannerTodos(""))[0].remind_at).toBe(
        new Date(2026, 11, 24, 8, 30).toISOString().replace(".000Z", "Z"),
      ),
    );

    fireEvent.click(await within(rowOf("Buy milk")).findByRole("button", { name: "Change reminder for Buy milk" }));
    fireEvent.click(within(rowOf("Buy milk")).getByRole("button", { name: "Remove reminder" }));
    await waitFor(async () => expect((await mockCommands.plannerTodos(""))[0].remind_at).toBeNull());
  });

  it("closes the reminder picker with Escape and returns the focus", async () => {
    await mockCommands.plannerCreateTodo({ title: "Buy milk", task_id: null }, "");
    render(<TodoView />);
    const trigger = await screen.findByRole("button", { name: "Set a reminder for Buy milk" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Reminder for Buy milk" });
    expect(document.activeElement?.textContent).toMatch(/In 1 hour/);
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowDown" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reminder for Buy milk" })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("moves the last-but-one open to-do down past a ticked one that sits earlier", async () => {
    for (const title of ["Alpha", "Bravo", "Charlie", "Delta"])
      await mockCommands.plannerCreateTodo({ title, task_id: null }, "");
    const alpha = (await mockCommands.plannerTodos(""))[0];
    await mockCommands.plannerUpdateTodo(alpha.id, { expected_revision: alpha.revision, done: true }, "");
    render(<TodoView />);
    await screen.findByText("Delta");
    const list = screen.getByRole("list", { name: "To do" });
    expect(titles(list)).toEqual(["Bravo", "Charlie", "Delta"]);
    fireEvent.keyDown(screen.getByLabelText("Reorder Charlie"), { key: "ArrowDown" });
    await waitFor(() => expect(titles(list)).toEqual(["Bravo", "Delta", "Charlie"]));
  });

  it("reorders by dragging the handle onto another to-do", async () => {
    for (const title of ["First", "Second", "Third"])
      await mockCommands.plannerCreateTodo({ title, task_id: null }, "");
    render(<TodoView />);
    await screen.findByText("Third");
    const list = screen.getByRole("list", { name: "To do" });
    const data = new Map<string, string>();
    const dataTransfer = {
      types: ["application/x-mosaic-todo"],
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      setDragImage: () => {},
      effectAllowed: "",
      dropEffect: "",
    };
    fireEvent.dragStart(screen.getByLabelText("Reorder Third"), { dataTransfer });
    // jsdom has no layout or pointer position: the drop goes before "First".
    fireEvent.dragOver(rowOf("First"), { dataTransfer });
    expect(rowOf("First").dataset.drop).toBe("before");
    fireEvent.drop(rowOf("First"), { dataTransfer });
    await waitFor(() => expect(titles(list)).toEqual(["Third", "First", "Second"]));
    expect(rowOf("First").dataset.drop).toBeUndefined();
  });

  it("collapses the Done section and remembers it per vault", async () => {
    const todo = await mockCommands.plannerCreateTodo({ title: "Old", task_id: null }, "");
    await mockCommands.plannerUpdateTodo(todo.id, { expected_revision: todo.revision, done: true, title: null }, "");
    render(<TodoView />);
    const toggle = await screen.findByRole("button", { name: /^Done/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Old")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByText("Old")).toBeNull();
    expect(screen.getByText("Everything is done. Nice work.")).toBeTruthy();
    cleanup();
    render(<TodoView />);
    expect((await screen.findByRole("button", { name: /^Done/ })).getAttribute("aria-expanded")).toBe("false");
    localStorage.clear();
  });

  it("opens a Board task's to-do in the Board", async () => {
    const task = await newTask("Ship beta", null);
    await mockCommands.plannerCreateTodo({ title: "", task_id: task.id }, "");
    const open = vi.spyOn(await import("../../state/boardTask"), "openBoardTask").mockImplementation(() => {});
    render(<TodoView />);
    fireEvent.click(await screen.findByRole("button", { name: "Open Ship beta on the Board" }));
    expect(open).toHaveBeenCalledWith(task.id);
  });
});

describe("mock reminder commands", () => {
  it("store reminders in UTC, check revisions and refuse times that aren't RFC 3339", async () => {
    const todo = await mockCommands.plannerCreateTodo({ title: "Call", task_id: null }, "");
    const set = await mockCommands.plannerSetTodoReminder(todo.id, todo.revision, "2026-12-10T09:30:00+01:00", "");
    expect(set.remind_at).toBe("2026-12-10T08:30:00Z");
    await expect(mockCommands.plannerSetTodoReminder(todo.id, todo.revision, null, "")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(mockCommands.plannerSetTodoReminder(todo.id, set.revision, "tomorrow", "")).rejects.toMatchObject({
      code: "invalid",
    });
    const task = await newTask("Task", null);
    const reminded = await mockCommands.plannerSetTaskReminder(task.id, task.revision, "2026-12-10T08:00:00Z", "");
    expect(reminded.remind_at).toBe("2026-12-10T08:00:00Z");
    expect((await mockCommands.plannerSetTaskReminder(task.id, reminded.revision, null, "")).remind_at).toBeNull();
    await expect(mockCommands.plannerSetTaskReminder("missing", 1, null, "")).rejects.toMatchObject({
      code: "not_found",
    });
  });
});

describe("to-do sections and redesigned Board task picker", () => {
  it("groups open Board tasks by epic, filters by epic/status, selects by group, and adds into a chosen section", async () => {
    const epicA = await mockCommands.plannerCreateEpic({ title: "Data safety", description: "", color: "#e07a3d" }, "");
    const epicB = await mockCommands.plannerCreateEpic({ title: "Security", description: "", color: "#5b8def" }, "");
    await newTask("P0 · Keep CRLF intact", epicA.id, "new");
    await newTask("P1 · Prompt on quit", epicA.id, "in-progress");
    await newTask("P0 · Gate workflows", epicB.id, "blocked");
    const today = await mockCommands.plannerCreateTodoSection("Today", "");

    render(<TodoView />);
    await screen.findByRole("heading", { name: /^Today/ });
    fireEvent.click(screen.getByRole("button", { name: "Add from Board…" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.className).toContain("mds-dialog--wide");

    // Both epic groups appear with their own Select all button.
    const safetyGroup = within(dialog).getByRole("region", { name: "Data safety" });
    expect(within(safetyGroup).getByText("P0 · Keep CRLF intact")).toBeTruthy();
    expect(within(safetyGroup).getByText("P1 · Prompt on quit")).toBeTruthy();

    // Filter by status chip.
    fireEvent.click(within(dialog).getByRole("button", { name: /Blocked/ }));
    expect(within(dialog).queryByText("P0 · Keep CRLF intact")).toBeNull();
    expect(within(dialog).getByText("P0 · Gate workflows")).toBeTruthy();

    // Reset to All open, filter by epic dropdown, select all in Data safety, target Today section.
    fireEvent.click(within(dialog).getByRole("button", { name: /All open/ }));
    fireEvent.change(within(dialog).getByLabelText("Filter by epic"), { target: { value: epicA.id } });
    expect(within(dialog).queryByText("P0 · Gate workflows")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Select all" }));
    fireEvent.change(within(dialog).getByLabelText("Target section"), { target: { value: today.id } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add 2 tasks" }));

    const todayList = await screen.findByRole("list", { name: "Today" });
    expect(titles(todayList)).toEqual(["P0 · Keep CRLF intact", "P1 · Prompt on quit"]);
  });

  it("creates sections, moves items across sections by drag-and-drop and dropdown, reorders sections, and keeps items on delete", async () => {
    useUi.setState({ askText: vi.fn().mockResolvedValue("Smoke tests") } as never);
    await mockCommands.plannerCreateTodo({ title: "Inbox task", task_id: null }, "");

    render(<TodoView />);
    await screen.findByText("Inbox task");

    // Create two sections.
    fireEvent.click(screen.getByRole("button", { name: "New section" }));
    fireEvent.change(screen.getByLabelText("New section name"), { target: { value: "Today" } });
    fireEvent.click(screen.getByRole("button", { name: "Create section" }));
    await screen.findByRole("heading", { name: /^Today/ });

    fireEvent.click(screen.getByRole("button", { name: "New section" }));
    fireEvent.change(screen.getByLabelText("New section name"), { target: { value: "Waiting" } });
    fireEvent.click(screen.getByRole("button", { name: "Create section" }));
    await screen.findByRole("heading", { name: /^Waiting/ });

    // Drag the whole row from "To do" into the empty "Today" section.
    const data = new Map<string, string>();
    const dataTransfer = {
      types: ["application/x-mosaic-todo"],
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      setDragImage: () => {},
      effectAllowed: "",
      dropEffect: "",
    };
    const todaySection = document.querySelector(
      `[data-section-id="${(await mockCommands.plannerTodoSections(""))[0].id}"]`,
    ) as HTMLElement;
    fireEvent.dragStart(rowOf("Inbox task"), { dataTransfer });
    fireEvent.dragOver(todaySection, { dataTransfer });
    fireEvent.drop(todaySection, { dataTransfer });

    const todayList = await screen.findByRole("list", { name: "Today" });
    expect(titles(todayList)).toEqual(["Inbox task"]);

    // Rename "Today" → "Smoke tests".
    fireEvent.click(screen.getByRole("button", { name: "Rename section Today" }));
    await screen.findByRole("list", { name: "Smoke tests" });

    // Reorder sections with keyboard on the section handle.
    fireEvent.keyDown(screen.getByLabelText("Reorder section Waiting"), { key: "ArrowUp" });
    await waitFor(async () =>
      expect((await mockCommands.plannerTodoSections("")).map((s) => s.title)).toEqual(["Waiting", "Smoke tests"]),
    );

    // Delete "Smoke tests": its to-do returns safely to the default "To do" list.
    fireEvent.click(screen.getByRole("button", { name: "Delete section Smoke tests" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Rename section Smoke tests" })).toBeNull());
    const inboxList = await screen.findByRole("list", { name: "To do" });
    expect(titles(inboxList)).toEqual(["Inbox task"]);
  });
});

describe("to-do and section reordering edge cases", () => {
  const transfer = (type: string) => {
    const data = new Map<string, string>();
    return {
      types: [type],
      setData: (kind: string, value: string) => data.set(kind, value),
      getData: (kind: string) => data.get(kind) ?? "",
      setDragImage: () => {},
      effectAllowed: "",
      dropEffect: "",
    };
  };
  /** jsdom has no layout: give the target a 40px box and put the pointer at `clientY`. */
  const dragAt = (kind: "dragOver" | "drop", element: HTMLElement, dataTransfer: object, clientY: number) => {
    vi.spyOn(element, "getBoundingClientRect").mockReturnValue({ top: 0, height: 40 } as DOMRect);
    const event = createEvent[kind](element, { dataTransfer });
    Object.defineProperty(event, "clientY", { value: clientY });
    fireEvent(element, event);
  };
  const sectionOf = (title: string) =>
    screen.getByRole("heading", { name: new RegExp(`^${title}`) }).closest("section") as HTMLElement;

  it("drops a to-do after a row's lower half, and ignores drops that keep its place", async () => {
    for (const title of ["Alpha", "Bravo", "Charlie"])
      await mockCommands.plannerCreateTodo({ title, task_id: null }, "");
    render(<TodoView />);
    await screen.findByText("Charlie");
    const list = screen.getByRole("list", { name: "To do" });

    let dataTransfer = transfer("application/x-mosaic-todo");
    fireEvent.dragStart(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    dragAt("dragOver", rowOf("Bravo"), dataTransfer, 30);
    expect(rowOf("Bravo").dataset.drop).toBe("after");
    fireEvent.drop(rowOf("Bravo"), { dataTransfer });
    await waitFor(() => expect(titles(list)).toEqual(["Bravo", "Alpha", "Charlie"]));

    const moved = vi.spyOn(api, "movePlannerTodo");
    // Onto itself.
    dataTransfer = transfer("application/x-mosaic-todo");
    fireEvent.dragStart(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    fireEvent.dragOver(rowOf("Alpha"), { dataTransfer });
    fireEvent.drop(rowOf("Alpha"), { dataTransfer });
    // After the row right above it, or before the row right below it: the same place.
    dataTransfer = transfer("application/x-mosaic-todo");
    fireEvent.dragStart(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    dragAt("dragOver", rowOf("Bravo"), dataTransfer, 30);
    fireEvent.drop(rowOf("Bravo"), { dataTransfer });
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();
    expect(moved).not.toHaveBeenCalled();

    // Before the row right below it is sent (the core keeps it in place).
    dataTransfer = transfer("application/x-mosaic-todo");
    fireEvent.dragStart(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    dragAt("dragOver", rowOf("Charlie"), dataTransfer, 5);
    expect(rowOf("Charlie").dataset.drop).toBe("before");
    fireEvent.drop(rowOf("Charlie"), { dataTransfer });
    await waitFor(() => expect(moved).toHaveBeenCalledTimes(1));
    expect(moved.mock.calls[0].slice(2, 4)).toEqual([
      (await mockCommands.plannerTodos("")).find((todo) => todo.title === "Charlie")!.id,
      null,
    ]);
    await waitFor(() => expect(titles(list)).toEqual(["Bravo", "Alpha", "Charlie"]));
  });

  it("moves a to-do to the end of a section that has items, by section drop or dropdown", async () => {
    const today = await mockCommands.plannerCreateTodoSection("Today", "");
    for (const [title, section] of [
      ["Inbox one", null],
      ["Inbox two", null],
      ["Today one", today.id],
    ] as const)
      await mockCommands.plannerCreateTodo({ title, task_id: null, section_id: section }, "");
    render(<TodoView />);
    await screen.findByText("Today one");
    const dataTransfer = transfer("application/x-mosaic-todo");
    fireEvent.dragStart(rowOf("Inbox one"), { dataTransfer });
    fireEvent.dragOver(sectionOf("Today"), { dataTransfer });
    fireEvent.drop(sectionOf("Today"), { dataTransfer });
    await waitFor(() =>
      expect(titles(screen.getByRole("list", { name: "Today" }))).toEqual(["Today one", "Inbox one"]),
    );
    fireEvent.change(screen.getByLabelText("Move Inbox two to section"), { target: { value: today.id } });
    await waitFor(() =>
      expect(titles(screen.getByRole("list", { name: "Today" }))).toEqual(["Today one", "Inbox one", "Inbox two"]),
    );
    // Moving within a section with the arrow keys keeps it there.
    fireEvent.keyDown(screen.getByLabelText("Reorder Inbox two"), { key: "ArrowUp" });
    await waitFor(() =>
      expect(titles(screen.getByRole("list", { name: "Today" }))).toEqual(["Today one", "Inbox two", "Inbox one"]),
    );
  });

  it("reorders sections by dragging their handle before or after another, and ignores drops that keep the order", async () => {
    for (const title of ["One", "Two", "Three"]) await mockCommands.plannerCreateTodoSection(title, "");
    const order = async () => (await mockCommands.plannerTodoSections("")).map((section) => section.title);
    render(<TodoView />);
    await screen.findByRole("heading", { name: /^Three/ });

    let dataTransfer = transfer("application/x-mosaic-todo-section");
    fireEvent.dragStart(screen.getByLabelText("Reorder section Three"), { dataTransfer });
    expect(sectionOf("Three").dataset.sectionDragging).toBe("true");
    dragAt("dragOver", sectionOf("One"), dataTransfer, 5);
    expect(sectionOf("One").dataset.sectionDrop).toBe("before");
    fireEvent.drop(sectionOf("One"), { dataTransfer });
    await waitFor(async () => expect(await order()).toEqual(["Three", "One", "Two"]));
    expect(sectionOf("One").dataset.sectionDrop).toBeUndefined();
    expect(sectionOf("Three").dataset.sectionDragging).toBeUndefined();

    dataTransfer = transfer("application/x-mosaic-todo-section");
    fireEvent.dragStart(screen.getByLabelText("Reorder section Three"), { dataTransfer });
    dragAt("dragOver", sectionOf("Two"), dataTransfer, 30);
    expect(sectionOf("Two").dataset.sectionDrop).toBe("after");
    fireEvent.drop(sectionOf("Two"), { dataTransfer });
    await waitFor(async () => expect(await order()).toEqual(["One", "Two", "Three"]));

    const moved = vi.spyOn(api, "movePlannerTodoSection");
    // Onto itself: no drop indicator and no move.
    dataTransfer = transfer("application/x-mosaic-todo-section");
    fireEvent.dragStart(screen.getByLabelText("Reorder section Two"), { dataTransfer });
    dragAt("dragOver", sectionOf("Two"), dataTransfer, 5);
    expect(sectionOf("Two").dataset.sectionDrop).toBeUndefined();
    fireEvent.drop(sectionOf("Two"), { dataTransfer });
    // After the section right above it: the same place.
    dataTransfer = transfer("application/x-mosaic-todo-section");
    fireEvent.dragStart(screen.getByLabelText("Reorder section Two"), { dataTransfer });
    dragAt("dragOver", sectionOf("One"), dataTransfer, 30);
    fireEvent.drop(sectionOf("One"), { dataTransfer });
    // The first section can't move up, nor the last one down.
    fireEvent.keyDown(screen.getByLabelText("Reorder section One"), { key: "ArrowUp" });
    fireEvent.keyDown(screen.getByLabelText("Reorder section Three"), { key: "ArrowDown" });
    expect(moved).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByLabelText("Reorder section One"), { key: "ArrowDown" });
    await waitFor(async () => expect(await order()).toEqual(["Two", "One", "Three"]));
  });
});

describe("Board task picker grouping and filters", () => {
  it("orders groups by epic position with Unassigned last, and searches titles, epics and statuses", async () => {
    const zeta = await mockCommands.plannerCreateEpic({ title: "Zeta", description: "", color: "#f00" }, "");
    const alpha = await mockCommands.plannerCreateEpic({ title: "Alpha", description: "", color: "#0f0" }, "");
    await newTask("Loose end", null, "blocked");
    await newTask("Write docs", alpha.id, "new");
    await newTask("Fix crash", zeta.id, "in-progress");
    await newTask("Plan launch", zeta.id, "new");
    render(<TodoView />);
    await screen.findByText(/Nothing to do yet/);
    fireEvent.click(screen.getByRole("button", { name: "Add from Board…" }));
    const dialog = await screen.findByRole("dialog");
    const groups = () =>
      within(dialog)
        .queryAllByRole("region")
        .map((group) => group.getAttribute("aria-label"));
    const shown = () => [...dialog.querySelectorAll(".todo-picker-title")].map((node) => node.textContent);
    expect(groups()).toEqual(["Zeta", "Alpha", "Unassigned"]);
    expect(shown()).toEqual(["Fix crash", "Plan launch", "Write docs", "Loose end"]);
    const epicFilter = within(dialog).getByLabelText("Filter by epic") as HTMLSelectElement;
    expect([...epicFilter.options].map((option) => option.textContent)).toEqual([
      "All epics (4)",
      "Zeta (2)",
      "Alpha (1)",
      "Unassigned (1)",
    ]);
    const chips = () =>
      within(within(dialog).getByRole("group", { name: "Filter by status" }))
        .getAllByRole("button")
        .map((chip) => chip.textContent);
    expect(chips()).toEqual(["All open 4", "New 2", "Blocked 1", "In progress 1"]);

    const search = within(dialog).getByLabelText("Search tasks");
    fireEvent.change(search, { target: { value: "  ALPHA " } });
    expect(shown()).toEqual(["Write docs"]);
    fireEvent.change(search, { target: { value: "unassigned" } });
    expect(shown()).toEqual(["Loose end"]);
    fireEvent.change(search, { target: { value: "in progress" } });
    expect(shown()).toEqual(["Fix crash"]);
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(within(dialog).getByText("No task matches your search or filters.")).toBeTruthy();
    fireEvent.change(search, { target: { value: "" } });

    // The status chips count the chosen epic; a chip with none is hidden unless it is the one chosen.
    fireEvent.click(within(dialog).getByRole("button", { name: /Blocked/ }));
    expect(shown()).toEqual(["Loose end"]);
    fireEvent.change(epicFilter, { target: { value: zeta.id } });
    expect(chips()).toEqual(["All open 2", "New 1", "Blocked 0", "In progress 1"]);
    expect(within(dialog).getByText("No task matches your search or filters.")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /All open/ }));
    expect(chips()).toEqual(["All open 2", "New 1", "In progress 1"]);
    fireEvent.change(epicFilter, { target: { value: "__unassigned__" } });
    expect(shown()).toEqual(["Loose end"]);
  });

  it("hides the epic filter when every task is in one group", async () => {
    await newTask("Only task", null);
    render(<TodoView />);
    await screen.findByText(/Nothing to do yet/);
    fireEvent.click(screen.getByRole("button", { name: "Add from Board…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Only task")).toBeTruthy();
    expect(within(dialog).queryByLabelText("Filter by epic")).toBeNull();
  });
});

describe("to-do drag feedback", () => {
  const transfer = (type: string) => {
    const data = new Map<string, string>();
    return {
      types: [type],
      setData: (kind: string, value: string) => data.set(kind, value),
      getData: (kind: string) => data.get(kind) ?? "",
      setDragImage: () => {},
      effectAllowed: "",
      dropEffect: "",
    };
  };
  const sectionOf = (title: string) =>
    screen.getByRole("heading", { name: new RegExp(`^${title}`) }).closest("section") as HTMLElement;
  /** jsdom has no DragEvent, so set where the pointer went by hand. */
  const leave = (element: HTMLElement, relatedTarget: Element | null) => {
    const event = createEvent.dragLeave(element);
    Object.defineProperty(event, "relatedTarget", { value: relatedTarget });
    fireEvent(element, event);
  };

  it("marks the dragged row and the row or section under it, and clears the marks on leave and drag end", async () => {
    await mockCommands.plannerCreateTodoSection("Today", "");
    for (const title of ["Alpha", "Bravo"]) await mockCommands.plannerCreateTodo({ title, task_id: null }, "");
    render(<TodoView />);
    await screen.findByText("Bravo");
    const dataTransfer = transfer("application/x-mosaic-todo");

    // Nothing is marked for a drag that didn't start here.
    fireEvent.dragOver(rowOf("Bravo"), { dataTransfer });
    fireEvent.dragOver(sectionOf("Today"), { dataTransfer });
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();
    expect(within(sectionOf("Today")).queryByText("Drop to move into Today")).toBeNull();

    fireEvent.dragStart(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    expect(dataTransfer.getData("application/x-mosaic-todo")).toBeTruthy();
    expect(dataTransfer.effectAllowed).toBe("move");
    expect(rowOf("Alpha").dataset.dragging).toBe("true");

    fireEvent.dragOver(sectionOf("Today"), { dataTransfer });
    expect(dataTransfer.dropEffect).toBe("move");
    const empty = within(sectionOf("Today")).getByText("Drop to move into Today");
    expect(empty.dataset.dropTarget).toBe("true");
    expect((sectionOf("Today").querySelector(".todo-section-body") as HTMLElement).dataset.dropTarget).toBe("true");

    // Over a row, the section mark moves to the row.
    fireEvent.dragOver(rowOf("Bravo"), { dataTransfer });
    expect(rowOf("Bravo").dataset.drop).toBe("before");
    expect(within(sectionOf("Today")).queryByText("Drop to move into Today")).toBeNull();
    // Over a section, the row mark goes.
    fireEvent.dragOver(sectionOf("Today"), { dataTransfer });
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();
    leave(sectionOf("Today"), null);
    expect(within(sectionOf("Today")).queryByText("Drop to move into Today")).toBeNull();

    // Leaving a row for one of its own children keeps the mark; leaving it for elsewhere clears it.
    fireEvent.dragOver(rowOf("Bravo"), { dataTransfer });
    leave(rowOf("Bravo"), rowOf("Bravo").querySelector(".todo-main"));
    expect(rowOf("Bravo").dataset.drop).toBe("before");
    leave(rowOf("Bravo"), document.body);
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();

    fireEvent.dragOver(rowOf("Bravo"), { dataTransfer });
    fireEvent.dragEnd(screen.getByLabelText("Reorder Alpha"), { dataTransfer });
    expect(rowOf("Alpha").dataset.dragging).toBeUndefined();
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();
    // After the drag ends, dragging over marks nothing.
    fireEvent.dragOver(rowOf("Bravo"), { dataTransfer });
    expect(rowOf("Bravo").dataset.drop).toBeUndefined();
  });

  it("clears a section drag's marks on drag end, and ignores a section dragged over a to-do drop", async () => {
    for (const title of ["One", "Two"]) await mockCommands.plannerCreateTodoSection(title, "");
    render(<TodoView />);
    await screen.findByRole("heading", { name: /^Two/ });
    const dataTransfer = transfer("application/x-mosaic-todo-section");
    fireEvent.dragStart(screen.getByLabelText("Reorder section Two"), { dataTransfer });
    expect(dataTransfer.effectAllowed).toBe("move");
    expect(sectionOf("Two").dataset.sectionDragging).toBe("true");
    fireEvent.dragOver(sectionOf("One"), { dataTransfer });
    expect(sectionOf("One").dataset.sectionDrop).toBe("before");
    // The unsectioned group isn't a place for a section.
    fireEvent.dragOver(sectionOf("To do"), { dataTransfer });
    expect(sectionOf("To do").dataset.sectionDrop).toBeUndefined();
    leave(sectionOf("One"), null);
    expect(sectionOf("One").dataset.sectionDrop).toBeUndefined();
    fireEvent.dragOver(sectionOf("One"), { dataTransfer });
    fireEvent.dragEnd(screen.getByLabelText("Reorder section Two"), { dataTransfer });
    expect(sectionOf("Two").dataset.sectionDragging).toBeUndefined();
    expect(sectionOf("One").dataset.sectionDrop).toBeUndefined();
  });
});

describe("collapsed to-do sections", () => {
  afterEach(() => localStorage.clear());
  const toggleOf = (title: string) =>
    within(screen.getByRole("heading", { name: new RegExp(`^${title}`) })).getByRole("button");

  it("collapses sections, remembers them per vault, and opens one to add a to-do or show a drop", async () => {
    const today = await mockCommands.plannerCreateTodoSection("Today", "");
    await mockCommands.plannerCreateTodo({ title: "Inbox item", task_id: null }, "");
    await mockCommands.plannerCreateTodo({ title: "Today item", task_id: null, section_id: today.id }, "");
    render(<TodoView />);
    await screen.findByText("Today item");

    expect(toggleOf("Today").getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggleOf("Today"));
    expect(toggleOf("Today").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Today item")).toBeNull();
    fireEvent.click(toggleOf("To do"));
    expect(screen.queryByText("Inbox item")).toBeNull();
    expect(JSON.parse(localStorage.getItem("mosaic:todo-sections-collapsed:/vault") ?? "[]").sort()).toEqual(
      ["__none__", today.id].sort(),
    );
    fireEvent.click(toggleOf("To do"));
    expect(screen.getByText("Inbox item")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("mosaic:todo-sections-collapsed:/vault") ?? "[]")).toEqual([today.id]);

    cleanup();
    render(<TodoView />);
    await screen.findByText("Inbox item");
    expect(toggleOf("Today").getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Today item")).toBeNull();

    // Dragging over a collapsed section marks its header.
    const data = new Map<string, string>();
    const dataTransfer = {
      types: ["application/x-mosaic-todo"],
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
      setDragImage: () => {},
      effectAllowed: "",
      dropEffect: "",
    };
    const todaySection = toggleOf("Today").closest("section") as HTMLElement;
    fireEvent.dragStart(rowOf("Inbox item"), { dataTransfer });
    fireEvent.dragOver(todaySection, { dataTransfer });
    expect((todaySection.querySelector(".todo-section-header") as HTMLElement).dataset.dropTarget).toBe("true");
    fireEvent.dragEnd(rowOf("Inbox item"), { dataTransfer });
    expect((todaySection.querySelector(".todo-section-header") as HTMLElement).dataset.dropTarget).toBeUndefined();

    // Add in a collapsed section opens it, for good.
    fireEvent.click(within(todaySection).getByRole("button", { name: "Add" }));
    expect(screen.getByText("Today item")).toBeTruthy();
    expect(screen.getByLabelText("New to-do in Today")).toBeTruthy();
    expect(JSON.parse(localStorage.getItem("mosaic:todo-sections-collapsed:/vault") ?? "[]")).toEqual([]);

    // Another vault has its own.
    fireEvent.click(toggleOf("Today"));
    cleanup();
    useVault.setState({ vault: { root: "/other", name: "Other" } } as never);
    render(<TodoView />);
    await screen.findByText("Today item");
    expect(toggleOf("Today").getAttribute("aria-expanded")).toBe("true");
  });

  it("opens every section when the stored list can't be read", async () => {
    localStorage.setItem("mosaic:todo-sections-collapsed:/vault", "{not json");
    const today = await mockCommands.plannerCreateTodoSection("Today", "");
    await mockCommands.plannerCreateTodo({ title: "Today item", task_id: null, section_id: today.id }, "");
    render(<TodoView />);
    expect(await screen.findByText("Today item")).toBeTruthy();
    cleanup();
    localStorage.setItem("mosaic:todo-sections-collapsed:/vault", JSON.stringify({ id: today.id }));
    render(<TodoView />);
    expect(await screen.findByText("Today item")).toBeTruthy();
    cleanup();
    localStorage.setItem("mosaic:todo-sections-collapsed:/vault", JSON.stringify([today.id, 7]));
    render(<TodoView />);
    await screen.findByRole("heading", { name: /^Today/ });
    expect(screen.queryByText("Today item")).toBeNull();
  });
});
