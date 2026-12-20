// The static gate (plan 6, §5): no interface text outside t, tn, tc, tx, msg and msgc, except where an
// `i18n-ignore: <reason>` marker says why. The scan is ui/scripts/i18n-hardcoded.mjs; run it by hand to
// list what it finds: `node ui/scripts/i18n-hardcoded.mjs [file …]`.
import { expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import * as gate from "../../scripts/i18n-hardcoded.mjs";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import { FUNCTIONS } from "../../scripts/i18n-extract.mjs";
import * as i18n from "./index";

type Finding = { file: string; line: number; what: string; text: string };
const { scan, scanAll } = gate as {
  scan: (code: string, file: string) => { findings: Finding[]; markers: number; unusedMarkers: number[] };
  scanAll: () => { findings: Finding[]; markers: number; unused: string[] };
};

/**
 * Every `i18n-ignore` marker in ui/src. Change it in the same diff as a marker added or removed, so a
 * reviewer sees each one.
 */
const MARKERS = 14;

/**
 * Files still waiting for their extraction: the calendar views and calendar accounts, which the
 * calendar sync branches below this one change. Emptied by the commit that extracts them.
 */
const PENDING = [
  "src/views/calendarAccounts/",
  "src/views/planner/CalendarView.tsx",
  "src/views/planner/EventEditor.tsx",
  "src/views/planner/MonthView.tsx",
  "src/views/planner/WeekView.tsx",
  "src/views/planner/eventMarks.tsx",
  "src/views/planner/useCalendarSync.ts",
  "src/design-system/components.tsx",
];

test("the gate knows exactly the functions that mark interface text", () => {
  for (const name of FUNCTIONS as string[])
    expect(typeof (i18n as Record<string, unknown>)[name], name).toBe("function");
  expect([...(FUNCTIONS as string[])].sort()).toEqual(["msg", "msgc", "t", "tc", "tn", "tx"]);
});

test("no interface text is left outside t, tn, tc, tx, msg and msgc, and every marker allows something", () => {
  const { findings, markers, unused } = scanAll();
  const open = findings.filter((f) => !PENDING.some((pending) => f.file.startsWith(pending)));
  const hint = "wrap it in t()/msg() (src/i18n), or mark it `// i18n-ignore: <reason>` and update MARKERS";
  expect(
    open.map((f) => `${f.file}:${f.line}: ${f.what} ${f.text}`),
    hint,
  ).toEqual([]);
  expect(unused, "a marker with nothing to allow").toEqual([]);
  expect(markers, "the number of i18n-ignore markers changed: update MARKERS in the same diff").toBe(MARKERS);
});

const found = (code: string) => scan(`import { t, msg } from "./i18n";\n${code}`, "src/sample.tsx");
const whats = (code: string) => found(code).findings.map((f) => f.what);

test("the gate finds each kind of text the plan names", () => {
  // 1. JSX text.
  expect(whats(`const A = () => <p>Hello there</p>;`)).toHaveLength(1);
  // 2. Text props.
  expect(whats(`const A = () => <input placeholder="Search…" aria-label="Search" />;`)).toHaveLength(2);
  // 3. Literal branches and templates as JSX children.
  expect(whats(`const A = ({ busy }) => <p>{busy ? "Saving…" : "Saved"}{busy && "Wait"}</p>;`)).toHaveLength(3);
  // 4. Messages for the user.
  expect(whats(`function f() { setError("Couldn't load"); }`)).toHaveLength(1);
  // 5. Text properties of an object.
  expect(whats(`const OPTIONS = [{ id: "a", label: "First" }];`)).toHaveLength(1);
  // 6. A sentence put together from pieces.
  expect(whats(`function f(n) { return t("{count} {things}", { count: n, things: "notes" }); }`)).toHaveLength(1);
  // 7. DOM built by hand.
  expect(whats(`function f(el) { el.textContent = "Done"; el.setAttribute("aria-label", "Close"); }`)).toHaveLength(2);
});

test("wrapped text, ids, CSS and numbers pass", () => {
  expect(
    whats(`
      const OPTIONS = [{ id: "a", label: msg("First"), color: "#18394e" }];
      const A = ({ n }) => <p className="note-row" aria-label={t("Search")}>{t("Hello there")} {n} · 42</p>;
    `),
  ).toEqual([]);
});

test("a marker needs a reason, and allows its own line or the next one", () => {
  const marked = found(`
    // i18n-ignore: a sample of code
    const A = () => <code>let x</code>;
    const B = () => <code>let y</code>; // i18n-ignore: a sample of code
  `);
  expect(marked.findings).toEqual([]);
  expect(marked.markers).toBe(2);
  const bare = found(`
    // i18n-ignore:
    const A = () => <p>Hello</p>;
  `);
  expect(bare.findings).toHaveLength(1);
  expect(found(`// i18n-ignore: nothing here\nconst a = 1;`).unusedMarkers).toEqual([2]);
});
