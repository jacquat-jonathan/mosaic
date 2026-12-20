import { readFileSync, writeFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, type TestInfo } from "@playwright/test";

/** WCAG rules only (no best-practice rules), so the gate follows the standard, not axe's taste. */
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
/** Rules whose result depends on fonts, layout and colour: reported against a local record, never failed. */
export const LAYOUT_RULES = ["color-contrast", "target-size", "scrollable-region-focusable"];

type Allowed = Record<string, Record<string, { match: string; count: number }>>;
type Layout = Record<string, Record<string, Record<string, string[]>>>;
const baselineFile = new URL("../a11y-baseline.json", import.meta.url);
const layoutFile = new URL("./a11y-layout.recorded.json", import.meta.url);
const allowed = (JSON.parse(readFileSync(baselineFile, "utf8")) as { axe: { allowed: Allowed } }).axe.allowed;

/** Waits until the screen is at rest: fonts loaded, no lazy view still loading, two frames drawn. */
async function settle(page: Page) {
  await expect(page.locator(".view-loading")).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let k = 0; k < 2; k++) await new Promise((done) => requestAnimationFrame(done));
  });
}

/**
 * Scans the page as it stands for `state`. Every WCAG rule except the layout ones must pass; the only
 * exceptions are the entries recorded for this state in ui/a11y-baseline.json
 * (`axe.allowed`), which must match on the element and in number. The layout rules run in light and
 * dark and are compared with ui/e2e/a11y-layout.recorded.json; differences are attached, not failed.
 */
export async function checkA11y(page: Page, info: TestInfo, state: string, scope?: string) {
  await settle(page);
  // A scope that selects nothing would scan nothing and pass.
  if (scope) await expect(page.locator(scope)).not.toHaveCount(0);
  const gate = await builder(page, scope).withTags(TAGS).disableRules(LAYOUT_RULES).analyze();
  const expected = allowed[state] ?? {};
  const problems: string[] = [];
  for (const violation of gate.violations) {
    const entry = expected[violation.id];
    if (!entry) {
      for (const node of violation.nodes)
        problems.push(`${violation.id}: ${node.target.join(" ")}\n  ${node.failureSummary?.replace(/\n/g, "\n  ")}`);
      continue;
    }
    for (const node of violation.nodes) {
      const matches = await page.evaluate(
        ({ target, match }) => {
          const el = document.querySelector(target);
          return el ? el.matches(match) : false;
        },
        { target: String(node.target.at(-1)), match: entry.match },
      );
      if (!matches) problems.push(`${violation.id} on an element that isn't ${entry.match}: ${node.target.join(" ")}`);
    }
    if (violation.nodes.length !== entry.count)
      problems.push(
        `${violation.id}: ${violation.nodes.length} elements, ${entry.count} recorded for ${state} in ui/a11y-baseline.json`,
      );
  }
  for (const id of Object.keys(expected))
    if (!gate.violations.some((v) => v.id === id))
      problems.push(`${id} no longer fails in ${state}: remove it from ui/a11y-baseline.json`);
  // Recording (A11Y_RECORD=1) lists the problems instead of failing, so every state gets measured.
  if (process.env.A11Y_RECORD) console.log(`[a11y] ${state}: ${problems.length ? problems.join("\n") : "clean"}`);
  else expect(problems, `accessibility problems in ${state}`).toEqual([]);
  await reportLayout(page, info, state, scope);
}

/**
 * axe on the whole page, or on the part `scope` selects. A state that only adds a part to a screen
 * another state scans whole (a notice in the event editor, a line on an account card) scans that
 * part: the rest of the screen is that other state's, with its allowed entries, and is not counted
 * twice under a new name.
 */
function builder(page: Page, scope?: string) {
  const axe = new AxeBuilder({ page });
  return scope ? axe.include(scope) : axe;
}

/**
 * axe's selector without what changes from run to run: React `useId` ids (`#_r_6_-0`) and
 * timestamps in `datetime` attributes. Keeps the report-only layout diff quiet when nothing changed.
 */
export function stableTarget(target: string) {
  return target.replace(/#_r_[\w-]*/g, "#useId").replace(/\[datetime="[^"]*"\]/g, "[datetime]");
}

async function reportLayout(page: Page, info: TestInfo, state: string, scope?: string) {
  const recorded = JSON.parse(readFileSync(layoutFile, "utf8")) as Layout;
  const current: Record<string, Record<string, string[]>> = {};
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
    await settle(page);
    const result = await builder(page, scope).withRules(LAYOUT_RULES).analyze();
    current[scheme] = Object.fromEntries(
      LAYOUT_RULES.map((rule) => [
        rule,
        (result.violations.find((v) => v.id === rule)?.nodes ?? []).map((n) => stableTarget(n.target.join(" "))).sort(),
      ]),
    );
  }
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  // Recording (A11Y_RECORD=1, one worker) rewrites the local record instead of comparing with it.
  if (process.env.A11Y_RECORD) {
    const all = JSON.parse(readFileSync(layoutFile, "utf8")) as Layout;
    all[state] = current;
    const ordered = Object.fromEntries(
      Object.keys(all)
        .sort()
        .map((key) => [key, all[key]]),
    );
    writeFileSync(layoutFile, `${JSON.stringify(ordered, null, 2)}\n`);
    return;
  }
  let added = 0;
  let gone = 0;
  const diff: Record<string, Record<string, { added: string[]; gone: string[] }>> = {};
  for (const [scheme, rules] of Object.entries(current))
    for (const [rule, targets] of Object.entries(rules)) {
      const before = recorded[state]?.[scheme]?.[rule] ?? [];
      const plus = targets.filter((t) => !before.includes(t));
      const minus = before.filter((t) => !targets.includes(t));
      added += plus.length;
      gone += minus.length;
      if (plus.length || minus.length) (diff[scheme] ??= {})[rule] = { added: plus, gone: minus };
    }
  info.annotations.push({ type: "layout a11y", description: `${state}: +${added}/-${gone} vs recorded` });
  await info.attach(`layout-a11y-${state}.json`, {
    body: JSON.stringify({ state, current, diff }, null, 2),
    contentType: "application/json",
  });
}
