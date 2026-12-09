import { expect, type Page } from "@playwright/test";

/** Finish vault restoration before fixture writes or workspace navigation. A button click only
 * waits for the click handler: openVault can still replace tabs or reset planning state later. */
export async function openMockVault(page: Page) {
  await expect(page.getByRole("button", { name: "Open folder…", exact: true })).toBeEnabled();
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(async () => {
    const mock = (
      window as unknown as {
        __mosaic: { useVault: { getState(): { openVault(path: string): Promise<void> } } };
      }
    ).__mosaic;
    await mock.useVault.getState().openVault("/mock/vault");
  });
  await expect(page.getByRole("treeitem", { name: /^Welcome/ })).toBeVisible();
}

/** Starts a workflow twice on a new Board task, so the second run waits for the first. Returns both run ids. */
export async function runTwiceOnTask(page: Page) {
  return page.evaluate(async () => {
    const { mockInvoke } = (
      window as unknown as { __mosaic: { mockInvoke(command: string, args: object): Promise<{ id: string }> } }
    ).__mosaic;
    await mockInvoke("write_file", {
      path: "Agents/plan-work.md",
      content:
        "---\nname: plan-work\ndescription: Plans a task.\nrun-on: task\nask: What matters most?\n---\nPlan the task.\n",
      expectedHash: null,
      root: null,
    });
    const task = await mockInvoke("planner_create_task", {
      input: {
        epic_id: null,
        parent_id: null,
        title: "Fix login",
        description: "",
        status: "new",
        due_date: null,
        estimate_minutes: null,
      },
    });
    const start = (reply: string) =>
      mockInvoke("tessera_run_on", {
        name: "plan-work",
        subject: { kind: "task", id: task.id, title: "Fix login" },
        reply,
        root: "/mock/vault",
      });
    return [(await start("Speed")).id, (await start("")).id];
  });
}
