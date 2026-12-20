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

/** Three notes: two carry #draft (one of them a nested tag and one in code), one already has #idea. */
async function tagged(page: Page) {
  await write(page, "Tagged/A.md", "---\ntags: [draft, keep]\n---\n#draft/alpha and `#draft` in code.\n");
  await write(page, "Tagged/B.md", "Inline #draft here.\n");
  await write(page, "Tagged/C.md", "#idea already.\n");
  await page.getByRole("tab", { name: "Find", exact: true }).click();
  await page
    .getByRole("navigation", { name: "Find views", exact: true })
    .getByRole("button", { name: "Tags", exact: true })
    .click();
  return page.getByRole("group", { name: "Tags", exact: true });
}

test("a tag is merged into another from its row with the keyboard, and undone as one step", async ({ vault: page }) => {
  const tags = await tagged(page);
  const draft = tags.getByRole("button", { name: "Search #draft · 2 notes", exact: true });
  await draft.focus();
  await page.keyboard.press("F2");
  const dialog = page.getByRole("dialog", { name: "Rename tag", exact: true });
  const name = dialog.getByLabel("New name", { exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("draft");
  await expect(dialog.getByLabel("Tag", { exact: true })).toHaveValue("draft");
  expect(await dialog.evaluate((element) => element.closest(".mosaic-ds") !== null)).toBe(true);

  // Typing over the selected name: the line under it says what would happen before anything does.
  await page.keyboard.type("idea");
  await expect(dialog.getByRole("status")).toHaveText(
    "Merges #draft into #idea: 2 notes have #draft; 1 already has #idea. 1 nested tag follows: #draft/alpha.",
  );
  expect(await read(page, "Tagged/B.md")).toBe("Inline #draft here.\n");
  await expect(dialog.getByRole("button", { name: "Merge", exact: true })).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);

  const message = page.getByRole("status").filter({ hasText: "Merged" });
  await expect(message).toHaveText("Merged #draft into #idea in 2 notes.");
  expect(await read(page, "Tagged/A.md")).toBe("---\ntags: [idea, keep]\n---\n#idea/alpha and `#draft` in code.\n");
  expect(await read(page, "Tagged/B.md")).toBe("Inline #idea here.\n");
  // The list follows, and focus is on the tag under its new name.
  const idea = tags.getByRole("button", { name: "Search #idea · 3 notes", exact: true });
  await expect(idea).toBeFocused();
  await expect(tags.getByRole("button", { name: /^Search #draft/ })).toHaveCount(0);

  // One Undo puts every note back.
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Undid" })).toHaveText(
    "Undid: Merged #draft into #idea (2 notes).",
  );
  expect(await read(page, "Tagged/A.md")).toBe("---\ntags: [draft, keep]\n---\n#draft/alpha and `#draft` in code.\n");
  expect(await read(page, "Tagged/B.md")).toBe("Inline #draft here.\n");
  await expect(draft).toBeVisible();
});

test("the command palette renames a tag, refuses a name that can't be one, and reports a note that changed", async ({
  vault: page,
}) => {
  const tags = await tagged(page);
  await page.keyboard.press("Meta+p");
  await page.keyboard.type("Rename tag");
  await page.getByRole("option", { name: /Rename tag…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Rename tag", exact: true });
  const tag = dialog.getByLabel("Tag", { exact: true });
  await expect(tag).toBeFocused();
  await expect(dialog.getByRole("status")).toHaveText("Choose the tag to rename.");
  await tag.selectOption("draft");
  const name = dialog.getByLabel("New name", { exact: true });
  await expect(name).toHaveValue("draft");

  await name.fill("two words");
  await expect(dialog.getByText(/“two words” can't be a tag/)).toBeVisible();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  const rename = dialog.getByRole("button", { name: "Rename", exact: true });
  await expect(rename).toBeDisabled();

  await name.fill("plan");
  await expect(dialog.getByRole("status")).toHaveText(
    "Renames #draft to #plan in 2 notes (3 tags). 1 nested tag follows: #draft/alpha.",
  );
  // One of the notes changes after the preview: it is left as it is and named, not overwritten.
  await write(page, "Tagged/B.md", "Inline #draft here, edited since.\n");
  await rename.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: "Renamed" })).toHaveText(
    "Renamed #draft to #plan in 1 note. 1 note was left as it is: Tagged/B.md (it changed since the preview).",
  );
  expect(await read(page, "Tagged/A.md")).toBe("---\ntags: [plan, keep]\n---\n#plan/alpha and `#draft` in code.\n");
  expect(await read(page, "Tagged/B.md")).toBe("Inline #draft here, edited since.\n");
  await expect(tags.getByRole("button", { name: "Search #plan · 1 note", exact: true })).toBeVisible();
  await expect(tags.getByRole("button", { name: "Search #draft · 1 note", exact: true })).toBeVisible();

  // The pointer's way in: the row's own action, and Escape leaves everything as it is.
  await tags.getByRole("button", { name: "Rename tag plan…", exact: true }).click();
  await expect(dialog.getByLabel("New name", { exact: true })).toHaveValue("plan");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(tags.getByRole("button", { name: "Rename tag plan…", exact: true })).toBeFocused();
});
