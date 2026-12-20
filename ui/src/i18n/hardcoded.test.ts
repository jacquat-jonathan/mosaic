// The static gate (plan 6, §5): interface text written as a literal outside t, tn, tc, tx, msg and
// msgc is refused, except where an `i18n-ignore: <reason>` marker says why. The scan is
// ui/scripts/i18n-hardcoded.mjs; run it by hand to list what it finds:
// `node ui/scripts/i18n-hardcoded.mjs [file …]`.
//
// What it cannot see: text a helper returns or throws and a caller shows; literals held in arrays,
// tuples or variables before they reach the screen; a msg()/msgc() value rendered without t() when
// its table is imported from another file (a table declared in the same file is checked, rule 9).
// tsc closes part of that gap: t(), tc() and tn() accept only extracted text (keys.ts) or a msg
// value, so a literal held in a variable that no call extracts is a type error.
import { expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import * as gate from "../../scripts/i18n-hardcoded.mjs";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import { FUNCTIONS, I18N_MACHINERY } from "../../scripts/i18n-extract.mjs";
import * as i18n from "./index";

type Finding = { file: string; line: number; what: string; text: string };
const { scan, scanAll, NOT_INTERFACE } = gate as {
  scan: (code: string, file: string) => { findings: Finding[]; markers: number; unusedMarkers: number[] };
  scanAll: () => { findings: Finding[]; markers: number; untranslated: number; unused: string[] };
  NOT_INTERFACE: RegExp;
};

/**
 * Every `i18n-ignore` marker in ui/src. Change it in the same diff as a marker added or removed, so a
 * reviewer sees each one.
 */
const MARKERS = 18;

/**
 * Every `data-untranslated` element in ui/src: English by decision, so the pseudo-locale run skips
 * it (the calendar account fields' examples, an event's participants example, the custom CSS sample,
 * the install path, the release notes). Change it in the same diff as one added or removed.
 */
const UNTRANSLATED = 6;

test("what the gate skips by path is exactly the listed files", () => {
  // Change these in the same diff as the lists in the scripts, so a reviewer sees each exclusion.
  expect(NOT_INTERFACE.source).toBe(
    String.raw`(^|\/)src\/(ipc\/mock(\.ts|\/)|ipc\/bindings\.ts$|design-system\/(gallery|IconCatalog|PlanningExamples|ProductExamples)\.tsx$|nativeSmoke(Diagnostics)?\.ts$)`,
  );
  expect(I18N_MACHINERY).toEqual([
    "src/i18n/catalogue.ts",
    "src/i18n/format.ts",
    "src/i18n/index.ts",
    "src/i18n/keys.ts",
    "src/i18n/languages.ts",
    "src/i18n/loader.ts",
    "src/i18n/pseudo.ts",
  ]);
  // A new file in src/i18n/ is read unless it is listed: apply.ts and listen.ts show text.
  expect(NOT_INTERFACE.test("src/i18n/apply.ts")).toBe(false);
  expect(I18N_MACHINERY).not.toContain("src/i18n/apply.ts");
});

test("the gate knows exactly the functions that mark interface text", () => {
  for (const name of FUNCTIONS as string[])
    expect(typeof (i18n as Record<string, unknown>)[name], name).toBe("function");
  expect([...(FUNCTIONS as string[])].sort()).toEqual(["msg", "msgc", "t", "tc", "tn", "tx"]);
});

test("the gate finds no interface literal outside t, tn, tc, tx, msg and msgc, and every marker allows something", () => {
  const { findings, markers, untranslated, unused } = scanAll();
  const hint = "wrap it in t()/msg() (src/i18n), or mark it `// i18n-ignore: <reason>` and update MARKERS";
  expect(
    findings.map((f) => `${f.file}:${f.line}: ${f.what} ${f.text}`),
    hint,
  ).toEqual([]);
  expect(unused, "a marker with nothing to allow").toEqual([]);
  expect(markers, "the number of i18n-ignore markers changed: update MARKERS in the same diff").toBe(MARKERS);
  expect(untranslated, "the number of data-untranslated elements changed: update UNTRANSLATED").toBe(UNTRANSLATED);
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
  expect(
    whats(
      `function f(el, ctx) { el.ariaValueText = "Half"; el.setAttribute("aria-placeholder", "Type here"); ctx.fillText("Today", 0, 0); }`,
    ),
  ).toHaveLength(3);
  expect(whats(`const A = () => <div role="textbox" aria-placeholder="Type here" />;`)).toHaveLength(1);
  // 9. A label table of this file shown without t().
  expect(
    whats(
      `const LABELS = { a: msg("First") }; const A = ({ k }) => <p title={LABELS[k]}>{LABELS[k]} {t(LABELS[k])} {\`\${LABELS.a}\`}</p>;`,
    ),
  ).toEqual([
    "label from LABELS without t() (title=)",
    "label from LABELS without t() (JSX child)",
    "label from LABELS without t() (template)",
  ]);
  // 8. Quotation marks put around a value, outside the sentence.
  expect(whats(`const names = paths.map((p) => \`“\${p}”\`); const s = \`«\${n}»\`;`)).toEqual([
    "quoted value",
    "quoted value",
  ]);
  expect(whats(`const crumb = \`\${a} › \${b}\`; const sel = \`[data-path="\${p}"]\`;`)).toEqual([]);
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
