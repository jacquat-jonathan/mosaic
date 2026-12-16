import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// "Open as canvas" on an epic: a canvas with a live card per task and an arrow per dependency; run again
// (from the command palette, with the canvas open), it adds only what is missing, as one undo step.
type Mosaic = {
  mockInvoke(command: string, args: object): Promise<unknown>;
  useWorkspace: { getState(): { open(path: string, options: object): Promise<void> } };
};
type Doc = {
  nodes: { id: string; task?: string; x: number; y: number }[];
  edges: { fromNode: string; toNode: string }[];
};

const invoke = (page: Page, command: string, args: object) =>
  page.evaluate(
    ([command, args]) =>
      (window as unknown as { __mosaic: Mosaic }).__mosaic.mockInvoke(command as string, args as object),
    [command, args] as const,
  );
const saved = async (page: Page) =>
  JSON.parse(((await invoke(page, "read_file", { path: "Launch plan.canvas" })) as { content: string }).content) as Doc;
const task = async (page: Page, epicId: string, title: string) =>
  (
    (await invoke(page, "planner_create_task", {
      input: {
        epic_id: epicId,
        parent_id: null,
        title,
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: null,
      },
    })) as { id: string }
  ).id;

test("an epic opens as a canvas of its tasks, and opening it again adds only what is missing", async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto("/");
  await openMockVault(page);
  const epic = (await invoke(page, "planner_create_epic", {
    input: { title: "Launch plan", description: "", color: "#6477d4" },
  })) as { id: string };
  const design = await task(page, epic.id, "Design");
  const build = await task(page, epic.id, "Build");
  await invoke(page, "planner_add_task_dependency", { taskId: build, blockedBy: design });
  await page.evaluate(() =>
    (window as unknown as { __mosaic: Mosaic }).__mosaic.useWorkspace.getState().open("mosaic:board", { newTab: true }),
  );

  await page.getByRole("button", { name: "Open as canvas", exact: true }).click();
  await expect(page.getByRole("tab", { name: /^Launch plan\.canvas/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator(".canvas-task-card")).toHaveCount(2);
  await expect(page.locator(".canvas-task-card", { hasText: "Design" })).toBeVisible();
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);
  await expect.poll(async () => (await saved(page)).nodes.length).toBe(2);
  const first = await saved(page);
  const cardOf = (doc: Doc, id: string) => doc.nodes.find((n) => n.task === id)!;
  expect(first.edges).toEqual([
    expect.objectContaining({ fromNode: cardOf(first, design).id, toNode: cardOf(first, build).id }),
  ]);
  expect(cardOf(first, design).x).toBeLessThan(cardOf(first, build).x);

  // A new task that waits on Build; the canvas is still open when the epic is opened again.
  const ship = await task(page, epic.id, "Ship");
  await invoke(page, "planner_add_task_dependency", { taskId: ship, blockedBy: build });
  await page.keyboard.press("Meta+p");
  await page.getByPlaceholder("Type a command…").fill("Open epic as canvas");
  await page.getByRole("option", { name: "Open epic as canvas…", exact: true }).click();
  await page.getByRole("option", { name: "Launch plan", exact: true }).click();
  await expect(page.locator(".canvas-task-card")).toHaveCount(3);
  await expect.poll(async () => (await saved(page)).nodes.length).toBe(3);
  const second = await saved(page);
  // The cards already there didn't move; the new one and its arrow were added.
  expect(second.nodes.slice(0, 2)).toEqual(first.nodes);
  expect(second.edges).toHaveLength(2);
  expect(cardOf(second, ship).y).toBeGreaterThan(cardOf(first, design).y);
  // The same file, not a second one.
  await expect(invoke(page, "read_file", { path: "Launch plan 1.canvas" })).rejects.toThrow();

  // One undo takes the addition back.
  await page.locator(".react-flow__pane").click({ position: { x: 20, y: 20 } });
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.locator(".canvas-task-card")).toHaveCount(2);
  await expect.poll(async () => (await saved(page)).nodes.length).toBe(2);
});
