import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const read = (page: Page, path: string) =>
  page.evaluate(
    async (p) => (await window.__mosaic.mockInvoke<{ content: string }>("read_file", { path: p })).content,
    path,
  );
const write = (page: Page, path: string, content: string) =>
  page.evaluate(
    ([p, c]) => window.__mosaic.mockInvoke("write_file", { path: p, content: c, expectedHash: null }),
    [path, content],
  );

const A = "---\ntitle: Quokka plan\n---\nThe quokka list, and `quokka` in code.\n";
const B = "See [[Quokka notes]] for more.\n";

/** Two notes and a text file that say "quokka", one note that doesn't, and a canvas that is never searched. */
async function notes(page: Page) {
  await write(page, "Replace/A.md", A);
  await write(page, "Replace/B.md", B);
  await write(page, "Replace/Log.txt", "quokka seen 2026-12-20\n");
  await write(page, "Replace/C.md", "Nothing to see.\n");
  await write(page, "Replace/Board.canvas", '{"nodes":[{"id":"1","type":"text","text":"quokka"}],"edges":[]}');
}

test("text is replaced across the vault from the keyboard: one change opted out, then undone as one step", async ({
  vault: page,
}) => {
  await notes(page);
  // The shortcut opens the search panel with its replace part, focus in the search field.
  await page.keyboard.press("Meta+Shift+h");
  const panel = page.getByRole("group", { name: "Note search", exact: true });
  const search = panel.getByRole("textbox", { name: "Search notes", exact: true });
  await expect(search).toBeFocused();
  await expect(panel.getByRole("button", { name: "Replace", exact: true })).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.type("quokka");
  const replace = panel.getByRole("textbox", { name: "Replace with", exact: true });
  await replace.focus();
  await page.keyboard.type("wombat");

  const summary = panel.locator(".replace-summary").getByRole("status");
  await expect(summary).toHaveText("5 replacements in 3 notes");
  const rows = panel.getByRole("list", { name: "Replacements", exact: true }).getByRole("listitem");
  await expect(rows).toHaveText([
    "Replace/A.md3",
    "2title: Quokkawombat plan",
    "4The quokkawombat list, and `quokka` in code.",
    "4The quokka list, and `quokkawombat` in code.",
    "Replace/B.md1",
    "1See [[Quokkawombat notes]] for more.",
    "Replace/Log.txt1",
    "1quokkawombat seen 2026-12-20",
  ]);
  // Nothing is written by looking.
  expect(await read(page, "Replace/A.md")).toBe(A);

  // The link in B stays: its box is reached with Tab and cleared with Space.
  const link = panel.getByRole("checkbox", { name: "Line 1: “Quokka” becomes “wombat”", exact: true });
  await link.focus();
  await page.keyboard.press("Space");
  await expect(link).not.toBeChecked();
  await expect(summary).toHaveText("5 replacements in 3 notes · 4 selected");
  await expect(panel.getByRole("checkbox", { name: "Replace/B.md: 1 replacement", exact: true })).not.toBeChecked();

  // Enter in the replace field asks once; the dialog says what will happen.
  await replace.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Replace in 2 notes?", exact: true });
  await expect(dialog).toContainText("Replaces “quokka” with “wombat” 4 times in 2 notes.");
  expect(await dialog.evaluate((element) => element.closest(".mosaic-ds") !== null)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await read(page, "Replace/A.md")).toBe(A);
  await panel.getByRole("button", { name: "Replace 4 in 2 notes…", exact: true }).click();
  await dialog.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const message = page.getByRole("status").filter({ hasText: "Replaced" });
  await expect(message).toHaveText("Replaced 4 in 2 notes.");
  expect(await read(page, "Replace/A.md")).toBe(
    "---\ntitle: wombat plan\n---\nThe wombat list, and `wombat` in code.\n",
  );
  expect(await read(page, "Replace/Log.txt")).toBe("wombat seen 2026-12-20\n");
  expect(await read(page, "Replace/B.md")).toBe(B);
  expect(await read(page, "Replace/Board.canvas")).toContain("quokka");
  // The list is made again: the change that was opted out is what is left.
  await expect(summary).toHaveText("1 replacement in 1 note");
  await expect(rows).toHaveCount(2);

  // One Undo puts every file back.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Undid" })).toHaveText(
    "Undid: Replaced “quokka” with “wombat” (2 notes).",
  );
  expect(await read(page, "Replace/A.md")).toBe(A);
  expect(await read(page, "Replace/Log.txt")).toBe("quokka seen 2026-12-20\n");
  await expect(summary).toHaveText("5 replacements in 3 notes");
});

test("a pattern puts groups back, a bad one says why, and a note that changed since is reported", async ({
  vault: page,
}) => {
  await notes(page);
  // The command palette's way in.
  await page.keyboard.press("Meta+p");
  await page.keyboard.type("Replace in vault");
  await page.getByRole("option", { name: /Replace in vault…/ }).click();
  const panel = page.getByRole("group", { name: "Note search", exact: true });
  const search = panel.getByRole("textbox", { name: "Search notes", exact: true });
  await expect(search).toBeFocused();
  const pattern = panel.getByRole("button", { name: "Regular expression", exact: true });
  await pattern.click();
  await expect(pattern).toHaveAttribute("aria-pressed", "true");

  await search.fill("(\\d{4})-(\\d{2})-(\\d{2}");
  await expect(panel.getByRole("alert")).toContainText("Not a regular expression Mosaic can run");
  await expect(panel.getByRole("button", { name: /^Replace \d/ })).toHaveCount(0);
  await search.fill("path:Replace (\\d{4})-(\\d{2})-(\\d{2})");
  await panel.getByRole("textbox", { name: "Replace with", exact: true }).fill("$3.$2.$1");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const rows = panel.getByRole("list", { name: "Replacements", exact: true }).getByRole("listitem");
  await expect(rows).toHaveText(["Replace/Log.txt1", "1quokka seen 2026-12-2020.12.2026"]);

  // Plain text again, in one folder; a note edited after the list was made is left as it is.
  await pattern.click();
  await search.fill("quokka path:Replace");
  await panel.getByRole("textbox", { name: "Replace with", exact: true }).fill("");
  await panel.getByRole("button", { name: "Match case", exact: true }).click();
  const summary = panel.locator(".replace-summary").getByRole("status");
  await expect(summary).toHaveText("3 replacements in 2 notes");
  await panel.getByRole("button", { name: "Remove 3 in 2 notes…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Remove in 2 notes?", exact: true });
  await expect(dialog).toContainText("Removes “quokka” 3 times in 2 notes. Nothing is put in its place.");
  // The note changes while the question is open and the answer follows at once, in one step: the
  // list is made again about 100 ms after a change, and no engine's speed may decide which is first.
  await page.evaluate(
    async ([p, c]) => {
      await window.__mosaic.mockInvoke("write_file", { path: p, content: c, expectedHash: null });
      const buttons = [...document.querySelectorAll<HTMLButtonElement>('dialog button, [role="dialog"] button')];
      buttons.find((button) => button.textContent?.trim() === "Remove")!.click();
    },
    ["Replace/Log.txt", "quokka seen again\n"],
  );
  await expect(page.getByRole("status").filter({ hasText: "Removed" })).toHaveText(
    "Removed 2 in 1 note. 1 note was left as it is: Replace/Log.txt (it changed since the preview).",
  );
  expect(await read(page, "Replace/A.md")).toBe("---\ntitle: Quokka plan\n---\nThe  list, and `` in code.\n");
  expect(await read(page, "Replace/Log.txt")).toBe("quokka seen again\n");

  // Closing the replace part brings the search's own results back.
  await panel.getByRole("button", { name: "Replace", exact: true }).click();
  await expect(panel.getByRole("textbox", { name: "Replace with", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("list", { name: "Search results", exact: true })).toBeVisible();
});
