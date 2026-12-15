import { expect, test, type Page } from "@playwright/test";
import { openMockVault } from "./mock-vault";

// Cards that fit their text, find, mind-map keys, notes for the AI, Board tasks from cards,
// templates and match size.
const LONG =
  "An AI wrote this card with a long sentence that does not fit in the height it was given, so the last lines used to be cut off.";

type Node = {
  id: string;
  type: string;
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  aiNote?: string;
  task?: string;
};
type Edge = { id: string; fromNode: string; toNode: string; toEnd?: string };
type Mosaic = {
  __mosaic: {
    mockInvoke(command: string, args: object): Promise<{ content: string } | unknown>;
    useWorkspace: { getState(): { open(path: string, options: { newTab: boolean }): Promise<void> } };
  };
};

const PATH = "Board.canvas";
const saved = (page: Page) =>
  page.evaluate(async (path) => {
    const m = (window as unknown as Mosaic).__mosaic;
    const { content } = (await m.mockInvoke("read_file", { path })) as { content: string };
    return JSON.parse(content) as { nodes: Node[]; edges: Edge[] };
  }, PATH);

async function open(page: Page, nodes: object[], edges: object[] = []) {
  await page.goto("/");
  await openMockVault(page);
  await page.evaluate(
    async ([path, content]) => {
      const m = (window as unknown as Mosaic).__mosaic;
      await m.mockInvoke("write_file", { path, content });
      await m.useWorkspace.getState().open(path, { newTab: true });
    },
    [PATH, JSON.stringify({ nodes, edges })],
  );
  await expect(page.locator(".react-flow__node")).toHaveCount(nodes.length);
  // React Flow adds to the selection with ⌘ when the browser says it runs on a Mac (WebKit does here).
  return (await page.evaluate(() => navigator.userAgent.includes("Mac"))) ? "Meta" : "Control";
}
const card = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);

test("a card too short for its text grows in view, and the file isn't written until a change", async ({ page }) => {
  await open(page, [
    { id: "long", type: "text", text: LONG, x: 0, y: 0, width: 220, height: 60 },
    { id: "other", type: "text", text: "Other", x: 400, y: 0, width: 120, height: 60 },
  ]);
  await expect.poll(async () => (await card(page, "long").boundingBox())?.height ?? 0).toBeGreaterThan(100);
  expect((await saved(page)).nodes.find((n) => n.id === "long")?.height).toBe(60);

  // Fit to text is a change: it saves the height the text needs.
  await card(page, "long").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Text", exact: true }).hover();
  await page.getByRole("menuitem", { name: "Fit to text", exact: true }).click();
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "long")?.height).toBeGreaterThan(100);
});

test("growth is saved with the typing it came from, and one ⌘Z takes both back", async ({ page }) => {
  await open(page, [
    { id: "short", type: "text", text: "Short", x: 0, y: 0, width: 220, height: 60 },
    { id: "other", type: "text", text: "Other", x: 400, y: 0, width: 120, height: 60 },
  ]);
  await card(page, "short").locator(".canvas-text").dblclick();
  const editor = page.locator("textarea.canvas-text-edit");
  await expect(editor).toBeFocused();
  // At the end of the text (End doesn't move there on macOS).
  await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await page.keyboard.type(` ${LONG}`);
  await page.keyboard.press("Escape");
  // The card grows to show the text, and the height is saved with it.
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "short"))
    .toMatchObject({ text: `Short ${LONG}`, height: expect.any(Number) });
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "short")!.height).toBeGreaterThan(100);

  // One ⌘Z takes back the text and the height; the card is short again, and nothing new is
  // written while it shows its (shorter) text.
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+z");
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "short"))
    .toMatchObject({ text: "Short", height: 60 });
  // Redo is still there: the undo wasn't followed by a new step.
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "short")!.text).toBe(`Short ${LONG}`);
  await expect.poll(async () => (await saved(page)).nodes.find((n) => n.id === "short")!.height).toBeGreaterThan(100);
});

test("⌘F finds cards and connection labels, Enter steps through them, Esc closes", async ({ page }) => {
  await open(
    page,
    [
      { id: "a", type: "text", text: "Release notes", x: 0, y: 0, width: 160, height: 60 },
      { id: "b", type: "text", text: "Design review", x: 300, y: 0, width: 160, height: 60 },
      { id: "c", type: "text", text: "Proofread the NOTES", x: 0, y: 200, width: 160, height: 60 },
    ],
    [{ id: "e", fromNode: "a", toNode: "b", label: "notes owner" }],
  );
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("searchbox", { name: "Find on canvas" });
  await expect(find).toBeFocused();
  await find.fill("notes");
  await expect(page.locator(".canvas-find-count")).toHaveText("1 of 3");
  await expect(card(page, "a")).toHaveClass(/canvas-find-current/);
  await expect(card(page, "c")).toHaveClass(/canvas-find-match/);
  await expect(card(page, "b")).not.toHaveClass(/canvas-find-match/);
  await find.press("Enter");
  await expect(page.locator(".canvas-find-count")).toHaveText("2 of 3");
  await expect(card(page, "c")).toHaveClass(/canvas-find-current/);
  await find.press("Shift+Enter");
  await expect(page.locator(".canvas-find-count")).toHaveText("1 of 3");
  await find.fill("nothing like it");
  await expect(page.locator(".canvas-find-count")).toHaveText("No matches");
  await find.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(page.locator(".canvas-find-match")).toHaveCount(0);
});

test("Tab adds a child and Enter a sibling, connected and ready to type, one ⌘Z each", async ({ page }) => {
  await open(
    page,
    [
      { id: "root", type: "text", text: "Topic", x: 0, y: 0, width: 160, height: 60 },
      { id: "idea", type: "text", text: "Idea", x: 260, y: 0, width: 160, height: 60 },
    ],
    [{ id: "e", fromNode: "root", toNode: "idea", fromSide: "right", toSide: "left", toEnd: "none" }],
  );
  await card(page, "idea").click();
  await page.keyboard.press("Tab");
  const editor = page.locator("textarea.canvas-text-edit");
  await expect(editor).toBeFocused();
  await page.keyboard.type("Child");
  await page.keyboard.press("Escape");
  await expect(editor).toHaveCount(0);
  // The keyboard is back on the new card (a frame later): Enter adds its sibling.
  await expect(page.locator(".react-flow__node.selected")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor).toBeFocused();
  await page.keyboard.type("Sibling");
  await page.keyboard.press("Escape");

  await expect
    .poll(async () => {
      const doc = await saved(page);
      return doc.nodes.map((n) => n.text).sort();
    })
    .toEqual(["Child", "Idea", "Sibling", "Topic"]);
  const doc = await saved(page);
  const child = doc.nodes.find((n) => n.text === "Child")!;
  const sibling = doc.nodes.find((n) => n.text === "Sibling")!;
  expect(child.x).toBeGreaterThan(260 + 160);
  expect(sibling.x).toBe(child.x);
  expect(sibling.y).toBeGreaterThan(child.y);
  // Both hang off "idea", without arrowheads like the map around them.
  const into = (id: string) => doc.edges.find((e) => e.toNode === id);
  expect(into(child.id)).toMatchObject({ fromNode: "idea", toEnd: "none" });
  expect(into(sibling.id)).toMatchObject({ fromNode: "idea", toEnd: "none" });
});

test("a note for the AI shows on its card, is listed in the toolbar and can be removed", async ({ page }) => {
  await open(page, [
    { id: "api", type: "text", text: "API", x: 0, y: 0, width: 160, height: 80 },
    { id: "db", type: "text", text: "Database", x: 300, y: 0, width: 160, height: 80, aiNote: "Add a replica" },
  ]);
  await expect(card(page, "db").locator(".canvas-ai-note")).toBeVisible();
  await expect(page.getByRole("button", { name: "Notes for the AI: 1" })).toBeVisible();

  await card(page, "api").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Note for AI…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Note for the AI" });
  await dialog.getByRole("textbox").fill("Split this service in two");
  await dialog.getByRole("button", { name: "OK", exact: true }).click();
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "api")?.aiNote)
    .toBe("Split this service in two");
  await expect(card(page, "api").locator(".canvas-ai-note")).toBeVisible();

  await page.getByRole("button", { name: "Notes for the AI: 2" }).click();
  await expect(page.getByRole("menuitem", { name: /^API/ })).toBeVisible();
  await page.getByRole("menuitem", { name: "Remove all notes for AI" }).click();
  await expect.poll(async () => (await saved(page)).nodes.filter((n) => n.aiNote).length).toBe(0);
  await expect(page.getByRole("button", { name: /Notes for the AI/ })).toHaveCount(0);
});

test("selected sticky notes become Board tasks and task cards, one ⌘Z back", async ({ page }) => {
  const multi = await open(page, [
    {
      id: "s1",
      type: "text",
      text: "Warm the cache\nBefore the morning peak",
      shape: "sticky",
      x: 0,
      y: 0,
      width: 220,
      height: 160,
    },
    { id: "s2", type: "text", text: "Write the review", shape: "sticky", x: 260, y: 0, width: 220, height: 160 },
    { id: "s3", type: "text", text: "🎉", shape: "sticker", x: 520, y: 0, width: 80, height: 80 },
  ]);
  await card(page, "s1").click();
  await card(page, "s2").click({ modifiers: [multi] });
  await card(page, "s3").click({ modifiers: [multi] });
  await card(page, "s2").click({ button: "right" });
  // The sticker has no text to make a task of.
  await page.getByRole("menuitem", { name: "Make 2 Board tasks…", exact: true }).click();
  // The mock Board has no epics, so no epic is asked for.

  await expect
    .poll(async () => (await saved(page)).nodes.filter((n) => n.task).map((n) => n.text))
    .toEqual(["Warm the cache", "Write the review"]);
  await expect(page.locator(".canvas-task-card")).toHaveCount(2);

  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await saved(page)).nodes.filter((n) => n.task).length).toBe(0);

  // Undo changes only the canvas: it says the tasks are still on the Board. Redo hides that again.
  const notice = page.getByRole("status").filter({ hasText: "still on the Board" });
  await expect(notice).toHaveText(/2 Board tasks made from these notes are still on the Board/);
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(page.locator(".canvas-task-card")).toHaveCount(2);
  await expect(notice).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+z");
  await expect(notice).toBeVisible();

  // Move to trash: both go to the Board's trash, where they can be restored, and redo can't bring
  // back cards of trashed tasks.
  await notice.getByRole("button", { name: "Move to trash" }).click();
  await expect(notice).toHaveCount(0);
  await expect
    .poll(async () =>
      (
        (await page.evaluate(() =>
          (window as unknown as Mosaic).__mosaic.mockInvoke("planner_tasks", {
            includeArchived: true,
            includeTrashed: true,
          }),
        )) as { title: string; trashed_at: string | null }[]
      )
        .filter((t) => t.trashed_at)
        .map((t) => t.title)
        .sort(),
    )
    .toEqual(["Warm the cache", "Write the review"]);
  await expect(page.getByRole("button", { name: "Redo", exact: true })).toBeDisabled();
  await page.keyboard.press("ControlOrMeta+Shift+z");
  await expect(page.locator(".canvas-task-card")).toHaveCount(0);
});

test("the notice after undoing Make Board tasks can be dismissed, leaving the task", async ({ page }) => {
  await open(page, [
    { id: "s1", type: "text", text: "Only one", shape: "sticky", x: 0, y: 0, width: 220, height: 160 },
  ]);
  await card(page, "s1").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make Board task…", exact: true }).click();
  await expect(page.locator(".canvas-task-card")).toHaveCount(1);
  await page.locator(".react-flow__pane").click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("ControlOrMeta+z");
  const notice = page.getByRole("status").filter({ hasText: "still on the Board" });
  await expect(notice).toHaveText(/1 Board task made from this note is still on the Board/);
  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(notice).toHaveCount(0);
  const tasks = (await page.evaluate(() =>
    (window as unknown as Mosaic).__mosaic.mockInvoke("planner_tasks", { includeArchived: true, includeTrashed: true }),
  )) as { title: string; archived_at: string | null }[];
  expect(tasks.filter((t) => t.title === "Only one" && !t.archived_at)).toHaveLength(1);
});

test("a template goes next to the cards, and Match size gives cards one card's size", async ({ page }) => {
  const multi = await open(page, [
    { id: "a", type: "text", text: "Small", x: 0, y: 0, width: 120, height: 60 },
    { id: "b", type: "text", text: "Reference", x: 200, y: 0, width: 240, height: 120 },
  ]);
  await card(page, "a").click();
  await card(page, "b").click({ modifiers: [multi] });
  await card(page, "b").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Match size", exact: true }).hover();
  await page.getByRole("menuitem", { name: "Size of this card", exact: true }).click();
  await expect
    .poll(async () => (await saved(page)).nodes.find((n) => n.id === "a"))
    .toMatchObject({ width: 240, height: 120 });

  await page.getByRole("button", { name: "More", exact: true }).click();
  await page.getByRole("menuitem", { name: "Insert template", exact: true }).hover();
  await page.getByRole("menuitem", { name: /^Kanban/ }).click();
  await expect.poll(async () => (await saved(page)).nodes.length).toBeGreaterThan(2);
  const doc = await saved(page);
  const added = doc.nodes.filter((n) => n.id !== "a" && n.id !== "b");
  // To the right of what was there, so nothing is covered.
  expect(Math.min(...added.map((n) => n.x))).toBeGreaterThan(440);
});
