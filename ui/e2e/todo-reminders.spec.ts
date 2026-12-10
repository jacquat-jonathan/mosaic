import { expect, test } from "@playwright/test";
import { openMockVault } from "./mock-vault";

test("a reminder set on a to-do shows in Notifications once its time passes", async ({ page }) => {
  // A fake clock that still runs: the app's minute timer fires when the test jumps ahead.
  await page.clock.install({ time: new Date("2026-11-04T10:00:00") });
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(async () => {
    const mock = (
      window as unknown as {
        __mosaic: { useWorkspace: { getState(): { open(path: string, options: object): Promise<void> } } };
      }
    ).__mosaic;
    await mock.useWorkspace.getState().open("mosaic:todo", { newTab: true });
  });

  const list = page.getByRole("main", { name: "To-do list" });
  await expect(list.getByRole("heading", { name: "Nothing to do yet" })).toBeVisible();
  await list.getByRole("textbox", { name: "New to-do" }).fill("Call the bank");
  await list.getByRole("textbox", { name: "New to-do" }).press("Enter");
  const row = list.getByRole("listitem").filter({ hasText: "Call the bank" });
  await expect(row).toBeVisible();

  await row.hover();
  await row.getByRole("button", { name: "Set a reminder for Call the bank" }).click();
  const picker = page.getByRole("dialog", { name: "Reminder for Call the bank" });
  await picker.getByRole("button", { name: /^In 1 hour/ }).click();
  await expect(picker).toBeHidden();
  await expect(row.getByText(/Today 11:00/)).toBeVisible();

  const bell = page.getByRole("button", { name: /^Notifications/ });
  await expect(bell).toHaveAccessibleName("Notifications");
  await page.clock.fastForward("01:01:00");
  await expect(page.getByRole("button", { name: /Notifications \(\d+ unread\)/ })).toBeVisible();

  await page.getByRole("button", { name: /^Notifications/ }).click();
  const notifications = page.getByRole("region", { name: "Notifications" });
  const item = notifications.getByRole("listitem").filter({ hasText: "Call the bank" });
  await expect(item).toBeVisible();
  await expect(item.getByText(/To-do/)).toBeVisible();

  // Snoozing moves the reminder ahead and clears the item until then.
  await item.getByRole("button", { name: "Snooze 1 hour" }).click();
  await expect(notifications.getByText("Call the bank")).toBeHidden();
});
