// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../ipc/api";
import { mockCommands, resetMock } from "../ipc/mock";
import { useAttention } from "./attention";
import { startNotifications, useNotifications } from "./notifications";
import { useReview } from "./review";
import { useVault } from "./vault";

const native = vi.hoisted(() => ({
  notifyNative: vi.fn(async (_title: string, _body?: string) => true),
  appInBackground: vi.fn(() => false),
}));
vi.mock("../notifications/native", () => native);
const boardTask = vi.hoisted(() => ({ openBoardTask: vi.fn() }));
vi.mock("./boardTask", () => boardTask);

const { NotificationsView } = await import("../views/NotificationsView");

let stop = () => {};
const past = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString().replace(/\.\d{3}Z$/, "Z");
const titles = () => native.notifyNative.mock.calls.map((call) => call[0]);
const reminders = () => useNotifications.getState().all.filter((n) => n.kind === "reminder");

beforeEach(() => {
  localStorage.clear();
  resetMock();
  native.notifyNative.mockClear();
  boardTask.openBoardTask.mockClear();
  useVault.setState({ vault: { root: "/mock/vault", name: "Vault" } } as never);
  useReview.setState({ pending: [] });
  useAttention.setState({ status: null });
});
afterEach(() => {
  stop();
  cleanup();
});

test("a passed reminder notifies natively once, even in front, and not again after a restart", async () => {
  const todo = await mockCommands.plannerCreateTodo({ title: "Call the bank", task_id: null }, "");
  await mockCommands.plannerSetTodoReminder(todo.id, todo.revision, past(5), "");
  stop = startNotifications("/mock/vault");
  await waitFor(() => expect(titles()).toEqual(["Call the bank"]));
  useNotifications.getState().recompute();
  stop();
  // The next launch: the reminder is still listed, but the banner isn't shown again.
  stop = startNotifications("/mock/vault");
  await waitFor(() => expect(reminders()).toHaveLength(1));
  expect(titles()).toEqual(["Call the bank"]);
});

test("a new time re-arms it, and a reminder not yet due stays quiet until the clock passes it", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const task = await mockCommands.plannerCreateTask(
      {
        epic_id: null,
        parent_id: null,
        title: "Ship beta",
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: null,
      },
      "",
    );
    const soon = new Date(Date.now() + 90_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    await mockCommands.plannerSetTaskReminder(task.id, task.revision, soon, "");
    stop = startNotifications("/mock/vault");
    await vi.waitFor(() => expect(useNotifications.getState().tasks).toHaveLength(1));
    expect(reminders()).toHaveLength(0);
    // The minute timer derives again: within two minutes the reminder is due.
    await vi.advanceTimersByTimeAsync(120_000);
    await vi.waitFor(() => expect(titles()).toEqual(["Ship beta"]));
    const current = (await mockCommands.plannerTasks(false, false, ""))[0];
    await mockCommands.plannerSetTaskReminder(current.id, current.revision, past(1), "");
    // This fixture's vault has no native session, so mock change events are ignored: a focus rereads instead.
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(titles()).toEqual(["Ship beta", "Ship beta"]));
  } finally {
    vi.useRealTimers();
  }
});

test("the Notifications view opens the Board task and snoozes a reminder", async () => {
  const task = await mockCommands.plannerCreateTask(
    {
      epic_id: null,
      parent_id: null,
      title: "Ship beta",
      description: "",
      status: "new",
      due_date: null,
      estimate_minutes: null,
    },
    "",
  );
  await mockCommands.plannerSetTaskReminder(task.id, task.revision, past(2), "");
  const todo = await mockCommands.plannerCreateTodo({ title: "Buy milk", task_id: null }, "");
  await mockCommands.plannerSetTodoReminder(todo.id, todo.revision, past(3), "");
  stop = startNotifications("/mock/vault");
  render(<NotificationsView />);
  const item = (await screen.findByText("Ship beta")).closest("li") as HTMLElement;
  fireEvent.click(within(item).getByRole("button", { name: /Ship beta/ }));
  expect(boardTask.openBoardTask).toHaveBeenCalledWith(task.id);

  const milk = screen.getByText("Buy milk").closest("li") as HTMLElement;
  fireEvent.click(within(milk).getByRole("button", { name: "Snooze 10 minutes" }));
  await waitFor(() => expect(screen.queryByText("Buy milk")).toBeNull());
  const snoozed = (await api.plannerTodos())[0].remind_at as string;
  expect(Date.parse(snoozed) - Date.now()).toBeGreaterThan(9 * 60_000);
  expect(Date.parse(snoozed) - Date.now()).toBeLessThanOrEqual(10 * 60_000);

  fireEvent.click(within(item).getByRole("button", { name: "Snooze 1 hour" }));
  await waitFor(() => expect(screen.queryByText("Ship beta")).toBeNull());
  expect(screen.getByText(/all caught up/)).toBeTruthy();
});
