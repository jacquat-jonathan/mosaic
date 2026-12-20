import { expect, test, type Page } from "@playwright/test";

const PASSPHRASE = "correct horse battery staple";

async function openBackup(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "Open folder…", exact: true }).click();
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Settings sections", exact: true })
    .getByRole("button", { name: "Vault folders", exact: true })
    .click();
  const open = page.getByRole("button", { name: "Back up…", exact: true });
  await open.focus();
  await open.press("Enter");
  return { open, dialog: page.getByRole("dialog", { name: "Back up this vault", exact: true }) };
}

test("an encrypted backup is made from the keyboard, and the passphrase leaves the page", async ({ page }) => {
  const { open, dialog } = await openBackup(page);
  await expect(dialog).toBeVisible();
  const encrypt = dialog.getByRole("switch", { name: "Encrypt with a passphrase", exact: true });
  await encrypt.focus();
  await encrypt.press("Space");
  await expect(dialog.getByText("There is no way to recover this backup if you lose the passphrase.")).toBeVisible();

  const passphrase = dialog.getByLabel("Passphrase", { exact: true });
  const repeat = dialog.getByLabel("Repeat passphrase", { exact: true });
  await expect(passphrase).toHaveAttribute("type", "password");
  // New secrets: no saved password is offered for either field.
  await expect(passphrase).toHaveAttribute("autocomplete", "new-password");
  await expect(repeat).toHaveAttribute("autocomplete", "new-password");
  // The region that says what the dialog is waiting for is there, silent, before anything starts.
  await expect(dialog.locator('p[role="status"]')).toHaveText("");
  await passphrase.fill("too short");
  await passphrase.press("Enter");
  await expect(dialog.getByText("Use at least 12 characters for the passphrase.")).toBeVisible();
  await expect(passphrase).toBeFocused();

  await passphrase.fill(PASSPHRASE);
  await repeat.fill("correct horse battery stable");
  await repeat.press("Enter");
  await expect(dialog.getByText("The two passphrases differ.")).toBeVisible();

  const show = dialog.getByRole("button", { name: "Show passphrase", exact: true });
  await show.focus();
  await show.press("Space");
  await expect(repeat).toHaveAttribute("type", "text");
  await repeat.fill(PASSPHRASE);
  await repeat.press("Enter");

  const backup = page.getByRole("region", { name: "Backup", exact: true });
  await expect(backup.getByText("Encrypted backup saved.")).toBeVisible();
  await expect(backup.getByText(/\.mosaic-backup\.age/)).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  expect(await page.content()).not.toContain(PASSPHRASE);
});

test("escape closes the backup dialog without saving, and a plain backup needs no passphrase", async ({ page }) => {
  const { open, dialog } = await openBackup(page);
  await dialog.getByRole("switch", { name: "Encrypt with a passphrase", exact: true }).click();
  await dialog.getByLabel("Passphrase", { exact: true }).fill(PASSPHRASE);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  const backup = page.getByRole("region", { name: "Backup", exact: true });
  await expect(backup.getByText(/backup saved/i)).toHaveCount(0);

  await open.press("Enter");
  await expect(dialog.getByLabel("Passphrase", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Choose where to save…", exact: true }).click();
  await expect(backup.getByText("Backup saved.")).toBeVisible();
  await expect(backup.getByText(/It is not encrypted/)).toBeVisible();
});
