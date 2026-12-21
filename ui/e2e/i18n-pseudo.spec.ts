import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

// The pseudo-locale (development builds only) accents and brackets every string that goes through
// t(): `⟦Ŏƥéń ƒőĺđéŕ…·····⟧`. Text that bypasses it stands out as plain English. This walks the main
// views in Pseudo and fails on any plain English word, except:
// - what the person wrote: elements marked `data-user-content`, the editor's text, rendered Markdown
//   and diagrams, and the tooltip of an element marked `data-user-label` (a tree row's or tab's
//   path; counted, `USER_LABEL` in ui/src/i18n/hardcoded.test.ts), with its accessible name only
//   when that is its own `data-user-content` text; its other text and its placeholder are read;
// - what stays English by decision: elements marked `data-untranslated` (release notes, install
//   paths), code samples and commands (`code`, `pre`, `kbd`), Excalidraw's own interface;
// - names, file formats and key names (ALLOWED).

/** Names, file formats and key names, the same in every language. */
const ALLOWED = new Set(
  (
    "Mosaic Claude Code GitHub Markdown PDF HTML CSS SVG PNG JSON CSV ICS AI MCP CLI iCloud CalDAV Google " +
    "Microsoft Outlook macOS Mac Finder Mermaid Graphviz Vega Lite Excalidraw LaTeX URL Confluence UML JPEG " +
    "Cmd Ctrl Alt Shift Option Esc Enter Tab Space Backspace Delete Home End PageUp PageDown Arrow px"
  ).split(" "),
);

const SKIPPED = [
  "[data-user-content]",
  "[data-untranslated]",
  ".cm-content",
  ".cm-gutters",
  ".md-render",
  ".katex",
  // Drawings: Mermaid diagrams and the graph, which show the person's own names.
  "svg",
  ".excalidraw",
  '[contenteditable="true"]',
  "code",
  "pre",
  "kbd",
  "script",
  "style",
  "template",
].join(", ");

/** The words of plain English the page shows: in its visible text and in its accessible names. */
async function plainEnglish(page: Page): Promise<string[]> {
  const text = await page.evaluate((skipped) => {
    const shown = (element: Element | null) =>
      !!element && !element.closest(skipped) && element.checkVisibility({ visibilityProperty: true });
    // In document order, so that a sentence that holds elements (tx) is read whole.
    const parts: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode())
      if (shown(node.parentElement)) parts.push(node.textContent ?? "");
    /** The person's own text that an element shows: its `data-user-content` text. */
    const ownText = (element: Element) =>
      (element.matches("[data-user-content]") ? [element] : [...element.querySelectorAll("[data-user-content]")])
        .map((part) => part.textContent ?? "")
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    for (const element of document.body.querySelectorAll("[aria-label], [title], [placeholder]")) {
      if (!shown(element)) continue;
      const userLabel = element.matches("[data-user-label]");
      for (const name of ["aria-label", "title", "placeholder"]) {
        const value = element.getAttribute(name) ?? "";
        // A path as the tooltip, or an accessible name that only repeats the person's own text.
        if (userLabel && (name === "title" || (name === "aria-label" && value.trim() === ownText(element)))) continue;
        parts.push(`\n${value}\n`);
      }
    }
    return parts.join("");
  }, SKIPPED);
  // Take out what t() returned, innermost first (a translated sentence can hold a formatted number).
  let rest = text;
  for (let before = ""; before !== rest; ) {
    before = rest;
    rest = rest.replace(/⟦[^⟦⟧]*⟧/g, " ");
  }
  return (rest.match(/[A-Za-z][A-Za-z'’]+/g) ?? []).filter((word) => !ALLOWED.has(word));
}

/** Opens the mock vault with the pseudo-locale chosen, as if it had been chosen in Settings before. */
async function openInPseudo(page: Page) {
  await page.addInitScript(() => {
    const key = "mosaic:settings";
    const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
    localStorage.setItem(key, JSON.stringify({ ...stored, interfaceLanguage: "pseudo" }));
  });
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
  await page.waitForFunction(() => "__mosaic" in window);
  await page.evaluate(() => window.__mosaic.useVault.getState().openVault("/mock/vault"));
  await expect(page.locator('.tree-row[data-path="Welcome.md"]')).toBeVisible();
}

const open = (page: Page, path: string) =>
  page.evaluate((p) => window.__mosaic.useWorkspace.getState().open(p, { newTab: true }), path);

/** Once `ready` shows and nothing is still loading, the page shows no plain English. */
async function expectNoPlainEnglish(page: Page, view: string, ready: Locator) {
  await expect(ready.first()).toBeVisible();
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
  expect(await plainEnglish(page), `plain English in ${view}`).toEqual([]);
}

test("in the pseudo-locale, the main views show no text that bypasses t()", async ({ page }) => {
  test.setTimeout(120_000);
  await openInPseudo(page);

  await open(page, "Welcome.md");
  await expectNoPlainEnglish(page, "the note editor and the Files sidebar", page.locator(".cm-content .cm-line"));

  await page.locator('.tree-row[data-path="Welcome.md"]').click({ button: "right" });
  await expectNoPlainEnglish(page, "the file tree's menu", page.getByRole("menu"));
  await page.keyboard.press("Escape");

  const destinations = page.locator(".destination-navigation [role=tab]");
  await destinations.nth(1).click();
  const search = page.locator(".search-panel");
  await expectNoPlainEnglish(page, "the Find sidebar", search);
  await search.locator(".search-controls input").first().fill("Welcome");
  await expectNoPlainEnglish(page, "search results", search.locator("[role=listitem]"));
  await destinations.nth(2).click();
  await expectNoPlainEnglish(page, "the AI sidebar", page.locator(".ai-section-content"));

  const views: [string, string][] = [
    ["mosaic:board", ".planner-board, .board-design"],
    ["mosaic:todo", ".todo-view"],
    ["mosaic:graph", ".graph-view .graph-node"],
    ["mosaic:workflows", ".workflow-list-page"],
    ["mosaic:notifications", ".notifications-view"],
    ["Board.canvas", ".canvas-card"],
  ];
  for (const [view, ready] of views) {
    await open(page, view);
    await expectNoPlainEnglish(page, view, page.locator(ready));
  }

  // The calendar with the mock vault's events: the week, a new event's editor and the month.
  await open(page, "mosaic:calendar");
  const calendar = page.locator(".planner-calendar");
  await expectNoPlainEnglish(page, "the calendar's week", calendar.locator(".planner-timed-item"));
  await calendar.locator(".planner-hour-cell").nth(9).press("Enter");
  await expectNoPlainEnglish(page, "the event editor", page.locator(".event-editor"));
  await page.locator(".event-editor header button").click();
  await calendar.locator('.mds-segmented input[value="month"]').check();
  await expectNoPlainEnglish(page, "the calendar's month", calendar.locator(".planner-month"));

  await open(page, "mosaic:settings");
  const sections = page.locator(".settings-nav button");
  await expect(sections.first()).toBeVisible();
  const count = await sections.count();
  expect(count).toBeGreaterThan(5);
  for (let index = 0; index < count; index++) {
    await sections.nth(index).click();
    await expect(sections.nth(index)).toHaveAttribute("aria-current", "page");
    await expectNoPlainEnglish(page, `settings section ${index + 1}`, page.locator(".settings-content"));
  }

  await page.keyboard.press("Meta+p");
  await expectNoPlainEnglish(page, "the command palette", page.getByRole("dialog"));
});

// Core sentences (planner history summaries, calendar sync's status and errors) stay English, but in
// another language each shows under a translated line of its own, marked `data-untranslated`.
test("in the pseudo-locale, planner history and calendar sync states are translated, the core's English apart", async ({
  page,
}) => {
  await openInPseudo(page);
  await page.evaluate(async () => {
    const m = window.__mosaic;
    await m.mockInvoke("planner_create_epic", {
      // A title with no plain English word: epic titles on the Board aren't all marked as the
      // person's own text yet.
      input: { title: "Été 2027", description: "", color: "#5b8def" },
    });
    const account = (await m.mockInvoke("calendar_sync_connect_caldav", {
      name: "iCloud",
      server: "https://caldav.icloud.com",
      username: "ada@example.com",
      password: "app-password-1",
      timezone: "UTC",
    })) as { calendars: { id: string; name: string }[] };
    const personal = account.calendars.find((calendar) => calendar.name === "Personal");
    await m.mockInvoke("calendar_sync_set_calendar", {
      calendarId: personal?.id,
      enabled: true,
      readOnly: null,
    });
    await m.mockInvoke("mock_calendar_sync", {
      op: "account",
      set: { status: "needs_credentials", status_detail: "the sign-in has ended" },
    });
    await m.mockInvoke("mock_calendar_sync", {
      op: "calendar",
      calendar: "Personal",
      set: { last_error: "the server refused the report" },
    });
  });

  await open(page, "mosaic:board");
  await page
    .locator(".mds-epic-lane", { hasText: "Été 2027" })
    .getByRole("button", { name: /^⟦Ĥíšţőŕý·+⟧$/ })
    .click();
  const history = page.getByRole("dialog").locator(".planner-activity li");
  await expect(history).toHaveCount(1);
  await expectNoPlainEnglish(page, "an epic's history", history);
  await expect(history).toContainText("⟦Ćŕéàţéđ éƥíć····⟧");
  await page.keyboard.press("Escape");

  await open(page, "mosaic:settings");
  await page
    .locator(".settings-nav button")
    .filter({ hasText: /^⟦Ćàĺéńđàŕ àććőűńţš·+⟧$/ })
    .click();
  // The account's and its calendars' names come from the person and the server, so only the
  // sentences are read: each is the pseudo-locale's, with no plain letter left.
  const card = page.locator(".calendar-account");
  const pseudo = /^⟦[^A-Za-z]+⟧$/;
  await expect(card.locator(".calendar-account-status:not([lang])")).toHaveText([pseudo]);
  await expect(card.locator(".calendar-account-calendar .mds-hint:not([lang])").first()).toHaveText(pseudo);
  await expect(card.locator('[data-untranslated][lang="en"]')).toHaveText([
    "The sign-in has ended.",
    "The server refused the report.",
  ]);
});
