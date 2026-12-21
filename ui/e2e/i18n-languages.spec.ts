import { expect, test } from "@playwright/test";
import type { Page, TestInfo } from "@playwright/test";
import { pseudoText } from "../src/i18n/pseudo";
import { freezeCalendarTime } from "./calendar-clock";

// Each interface language, opened in the dev server's mock vault: `<html lang>`, the navigation, a
// month title (formatted by Intl, with a frozen clock), one plural (by Intl.PluralRules) and a
// translated sentence around an English core message. No times: they depend on the zone.
// It also writes an overflow report, which never fails: fixed-width controls whose text no longer
// fits, as a JSON attachment and test annotations.
//
// A language is added to LANGUAGES below with the texts its catalogue gives (docs/TRANSLATION.md).
// The pseudo-locale (development builds only) proves the spec; its texts come from pseudoText.

interface Language {
  /** The stored choice, as `ui/src/i18n/languages.ts` lists it. */
  id: string;
  /** `<html lang>` once it loaded. */
  lang: string;
  /** The rail's "Settings" button. */
  settings: string;
  /** Settings › "Calendar accounts". */
  calendarAccounts: string;
  /** The calendar's month title for November 2026. */
  month: string;
  /** The Find sidebar's count of tags: "{count} tag" / "{count} tags". */
  tags: (count: number) => string;
  /** An account whose password was refused: "The calendar server refused the sign-in. Nothing is sent until you reconnect." */
  refused: string;
}

const pseudoPlural = (one: string, other: string) => (count: number) =>
  (count === 1 ? pseudoText(one) : pseudoText(other)).replace("{count}", String(count));

const LANGUAGES: Language[] = [
  {
    id: "pseudo",
    lang: "en-XA",
    settings: pseudoText("Settings"),
    calendarAccounts: pseudoText("Calendar accounts"),
    month: "⟦November 2026⟧",
    tags: pseudoPlural("{count} tag", "{count} tags"),
    refused: pseudoText("The calendar server refused the sign-in. Nothing is sent until you reconnect."),
  },
  {
    id: "de",
    lang: "de",
    settings: "Einstellungen",
    calendarAccounts: "Kalenderkonten",
    month: "November 2026",
    tags: (count) => (count === 1 ? "1 Schlagwort" : `${count} Schlagwörter`),
    refused: "Der Kalenderserver hat die Anmeldung abgelehnt. Bis du dich erneut verbindest, wird nichts gesendet.",
  },
  {
    id: "fr",
    lang: "fr",
    settings: "Réglages",
    calendarAccounts: "Comptes de calendrier",
    month: "novembre 2026",
    // French uses "one" for 0 and 1.
    tags: (count) => `${count} ${count < 2 ? "tag" : "tags"}`,
    refused: "Le serveur de calendrier a refusé la connexion. Rien n’est envoyé tant que vous ne vous reconnectez pas.",
  },
  {
    id: "it",
    lang: "it",
    settings: "Impostazioni",
    calendarAccounts: "Account di calendario",
    month: "novembre 2026",
    tags: (count) => (count === 1 ? "1 tag" : `${count} tag`),
    refused: "Il server del calendario ha rifiutato l’accesso. Non viene inviato nulla finché non ti riconnetti.",
  },
];

/** Fixed-width controls: their text must fit without the layout growing to hold it. */
const FIXED = [
  ".mds-segmented label",
  "[role=tab]",
  "[role=toolbar] button",
  ".mds-toolbar button",
  ".board-toolbar button",
  ".document-toolbar button",
  ".settings-nav button",
  ".settings-content .mds-button",
  // The design system's Board columns (`Board` in design-system/planning.tsx).
  ".mds-board-column > header",
  // The design system's dialogs are native <dialog> elements, which have no role attribute.
  "dialog .mds-button",
  "[role=dialog] .mds-button",
].join(", ");

interface Overflow {
  view: string;
  text: string;
  needs: number;
  has: number;
}

/**
 * Fixed-width controls in sight (inside `within`) whose text is wider than they are, by more than 2 px.
 * `required` names controls the view must have measured at least one of, so the report can't pass on
 * other controls alone (the tab bar's tabs are in sight in every view).
 */
async function overflowing(
  page: Page,
  view: string,
  measured: Map<string, number>,
  { within = ":root", required }: { within?: string; required?: string } = {},
): Promise<Overflow[]> {
  const { checked, matched, found } = await page.evaluate(
    ([selector, view, within, required]) => {
      const scope = document.querySelector(within);
      const shown = [...(scope?.querySelectorAll<HTMLElement>(selector) ?? [])].filter((element) =>
        element.checkVisibility(),
      );
      return {
        checked: shown.length,
        matched: required ? shown.filter((element) => element.matches(required)).length : 0,
        found: shown
          .filter((element) => element.scrollWidth > element.clientWidth + 2)
          .map((element) => ({
            view,
            text: (element.textContent || element.getAttribute("aria-label") || "").trim().slice(0, 80),
            needs: element.scrollWidth,
            has: element.clientWidth,
          })),
      };
    },
    [FIXED, view, within, required ?? ""] as const,
  );
  measured.set(view, checked);
  if (required) expect(matched, `${view}: no ${required} measured`).toBeGreaterThan(0);
  return found;
}

async function report(testInfo: TestInfo, language: string, measured: Map<string, number>, found: Overflow[]) {
  // The controls measured per view say the report looked; what overflows is for a person to judge.
  expect([...measured.values()].reduce((sum, count) => sum + count, 0)).toBeGreaterThan(20);
  await testInfo.attach(`overflow-${language}.json`, {
    body: JSON.stringify({ measured: Object.fromEntries(measured), overflowing: found }, null, 2),
    contentType: "application/json",
  });
  for (const item of found)
    testInfo.annotations.push({
      type: "overflow",
      description: `${language} · ${item.view}: “${item.text}” needs ${item.needs} px, has ${item.has} px`,
    });
}

const open = (page: Page, path: string) =>
  page.evaluate((p) => window.__mosaic.useWorkspace.getState().open(p, { newTab: true }), path);

for (const language of LANGUAGES) {
  test(`the interface in ${language.id}: navigation, a month, a plural and a core message`, async ({
    page,
  }, testInfo) => {
    test.setTimeout(90_000);
    await freezeCalendarTime(page);
    await page.addInitScript((id) => {
      const key = "mosaic:settings";
      const stored = JSON.parse(localStorage.getItem(key) ?? "{}");
      localStorage.setItem(key, JSON.stringify({ ...stored, interfaceLanguage: id }));
    }, language.id);
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", language.lang);
    await page.waitForFunction(() => "__mosaic" in window);
    await page.evaluate(() => window.__mosaic.useVault.getState().openVault("/mock/vault"));
    await expect(page.locator('.tree-row[data-path="Welcome.md"]')).toBeVisible();
    const found: Overflow[] = [];
    const measured = new Map<string, number>();

    // A plural: the Find sidebar's Tags view counts the vault's tags.
    await page.evaluate(() =>
      window.__mosaic.mockInvoke("write_file", {
        path: "Tagged.md",
        content: "#idea and #draft\n",
        expectedHash: null,
        root: null,
      }),
    );
    await page.locator(".destination-navigation [role=tab]").nth(1).click();
    await page.locator(".area-link").nth(2).click();
    const tags = page.locator(".tags-list [role=listitem]");
    await expect(tags.first()).toBeVisible();
    await expect(page.getByText(language.tags(await tags.count()), { exact: true })).toBeVisible();

    // A note, for the editor's toolbar.
    await open(page, "Welcome.md");
    await expect(page.locator(".note-toolbar")).toBeVisible();
    found.push(...(await overflowing(page, "note editor", measured, { required: ".note-toolbar button" })));

    // The month, formatted in the language's locale.
    await open(page, "mosaic:calendar");
    const calendar = page.locator(".planner-calendar");
    await expect(calendar).toBeVisible();
    found.push(...(await overflowing(page, "calendar week", measured)));
    await calendar.locator('.mds-segmented input[value="month"]').check();
    await expect(calendar.locator(".calendar-title")).toHaveText(language.month);
    found.push(...(await overflowing(page, "calendar month", measured)));

    await open(page, "mosaic:board");
    await expect(page.locator(".planner-board, .board-design").first()).toBeVisible();
    found.push(...(await overflowing(page, "board", measured, { required: ".mds-board-column > header" })));

    // Navigation, every Settings section, and a core message with the sentence for its kind.
    await page.evaluate(async () => {
      const m = window.__mosaic;
      await m.mockInvoke("calendar_sync_connect_caldav", {
        name: "iCloud",
        server: "https://caldav.icloud.com",
        username: "ada@example.com",
        password: "app-password-1",
        timezone: "UTC",
      });
      await m.mockInvoke("mock_calendar_sync", {
        op: "account",
        set: { status: "needs_credentials", status_detail: "the sign-in has ended" },
      });
    });
    await page.getByRole("button", { name: language.settings, exact: true }).click();
    const sections = page.locator(".settings-nav button");
    await expect(sections.first()).toBeVisible();
    for (let index = 0; index < (await sections.count()); index++) {
      await sections.nth(index).click();
      await expect(sections.nth(index)).toHaveAttribute("aria-current", "page");
      found.push(...(await overflowing(page, `settings section ${index + 1}`, measured)));
    }
    await sections.filter({ hasText: language.calendarAccounts }).click();
    const card = page.locator(".calendar-account");
    await expect(card.locator(".calendar-account-status:not([lang])")).toHaveText([language.refused]);
    await expect(card.locator('[data-untranslated][lang="en"]')).toHaveText(["The sign-in has ended."]);

    // A dialog: the account's first action, Reconnect, asks for the password again.
    await card.locator(".calendar-account-actions .mds-button").first().click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog.locator(".mds-button").first()).toBeVisible();
    found.push(...(await overflowing(page, "reconnect dialog", measured, { within: "dialog[open]" })));
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    // Each kind of control was in sight at least once: the editor's toolbar buttons and the Board's
    // column headers are required where they are measured, above.
    expect(measured.get("reconnect dialog")).toBeGreaterThan(0);

    await report(testInfo, language.id, measured, found);
  });
}
