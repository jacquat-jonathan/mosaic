import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Board tasks as live cards: added from the Task picker, following renames and archiving, and the
// stored title brought up to date only with the person's next change.
type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};
type Task = { id: string; revision: number };
type Node = { id: string; task?: string; text?: string; locked?: boolean };

const saved = (page: Page) =>
  page.evaluate(async () => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path: "Tasks.canvas" })) as { content: string };
    return (JSON.parse(content) as { nodes: Node[] }).nodes;
  });
const invoke = (page: Page, command: string, args: object) =>
  page.evaluate(
    ([command, args]) => (window as unknown as Mosaic).__mosaic.mockInvoke(command as string, args as object),
    [command, args] as const,
  );

test("a Board task added to the canvas follows the task", async ({ page }) => {
  await page.goto("/");
  await openMockVault(page);
  await page.waitForFunction(() => "__mosaic" in window);
  const task = (await invoke(page, "planner_create_task", {
    input: {
      epic_id: null,
      parent_id: null,
      title: "Write docs",
      description: "",
      status: "new",
      due_date: null,
      estimate_minutes: null,
    },
  })) as Task;
  const content = JSON.stringify({
    nodes: [
      // Top left, away from the middle of the view where the new card goes.
      { id: "gone", type: "text", text: "Lost task", task: "no-such-task", x: 0, y: 0, width: 260, height: 110 },
      { id: "far", type: "text", text: "Far", x: 1200, y: 800, width: 160, height: 60 },
    ],
    edges: [],
  });
  await page.evaluate(async (content) => {
    const m = (window as unknown as Mosaic).__mosaic;
    await m.mockInvoke("write_file", { path: "Tasks.canvas", content });
    await m.useWorkspace.getState().open("Tasks.canvas", { newTab: true });
  }, content);

  // A card for a task that isn't on the Board says so, with the title it stored.
  const lost = page.locator('.react-flow__node[data-id="gone"]');
  await expect(lost).toContainText("Lost task");
  await expect(lost).toContainText("Task not found");

  // Add the task from the picker.
  await page.getByRole("button", { name: "Task", exact: true }).click();
  await page.getByRole("option", { name: /Write docs/ }).click();
  const cardEl = page.locator(".canvas-task-card", { hasText: "Write docs" });
  await expect(cardEl).toBeVisible();
  await expect(cardEl.locator(".task-card-status")).toHaveText("New");
  await expect.poll(async () => (await saved(page)).find((n) => n.task === task.id)?.text).toBe("Write docs");
  const id = (await saved(page)).find((n) => n.task === task.id)!.id;
  const card = page.locator(`.react-flow__node[data-id="${id}"]`);

  // Renamed on the Board: the card shows the new title at once; the file keeps the old one until the
  // person changes the canvas.
  await invoke(page, "planner_update_task", {
    id: task.id,
    input: { expected_revision: task.revision, title: "Docs written", clear_due_date: false, clear_estimate: false },
  });
  await expect(card).toContainText("Docs written");
  await page.waitForTimeout(500);
  expect((await saved(page)).find((n) => n.id === id)?.text).toBe("Write docs");
  // Copying and undoing don't write it either.
  await card.click();
  await page.keyboard.press("ControlOrMeta+c");
  await page.waitForTimeout(300);
  expect((await saved(page)).find((n) => n.id === id)?.text).toBe("Write docs");

  // The next change (locking the lost card) brings the stored title up to date.
  await lost.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Lock", exact: true }).click();
  await expect.poll(async () => (await saved(page)).find((n) => n.id === id)?.text).toBe("Docs written");
  // One ⌘Z takes back the lock (and the title with it), not the title alone.
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await saved(page)).find((n) => n.id === "gone")?.locked).toBeUndefined();

  // Archived on the Board: the card says so.
  const current = (await invoke(page, "planner_tasks", { includeArchived: true, includeTrashed: true })) as Task[];
  const revision = current.find((t) => t.id === task.id)!.revision;
  await invoke(page, "planner_archive_task", { id: task.id, expectedRevision: revision });
  await expect(card).toContainText("Archived");

  // Its menu opens it on the Board.
  await card.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open on Board", exact: true }).click();
  await expect(page.getByRole("main", { name: "Task board", exact: true })).toBeVisible();
});
