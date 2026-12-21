// The static gate (plan 6, §5): interface text written as a literal outside t, tn, tc, tnc, tx, msg
// and msgc is refused, except where an `i18n-ignore: <reason>` marker says why. The scan is
// ui/scripts/i18n-hardcoded.mjs; run it by hand to list what it finds:
// `node ui/scripts/i18n-hardcoded.mjs [file …]`.
//
// What it cannot see: text a helper returns or throws and a caller shows; literals held in arrays,
// tuples or variables before they reach the screen; a msg()/msgc() value rendered without t() when
// its table is imported from another file (a table declared in the same file is checked, rule 9).
// tsc closes part of that gap: t(), tc(), tn() and tnc() accept only extracted text (keys.ts) or a msg
// value, so a literal held in a variable that no call extracts is a type error.
import { expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import * as gate from "../../scripts/i18n-hardcoded.mjs";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import { FUNCTIONS, I18N_MACHINERY } from "../../scripts/i18n-extract.mjs";
import * as i18n from "./index";

type Finding = { file: string; line: number; what: string; text: string };
const {
  scan,
  scanAll,
  NOT_INTERFACE,
  TEXT_PROPS,
  TEXT_CALLEES,
  TEXT_KEYS,
  DOM_TEXT,
  DOM_ATTRIBUTES,
  NON_TEXT_PROPERTIES,
} = gate as {
  scan: (
    code: string,
    file: string,
  ) => { findings: Finding[]; markers: number; untranslated: number; userLabel: number; unusedMarkers: number[] };
  scanAll: () => { findings: Finding[]; markers: number; untranslated: number; userLabel: number; unused: string[] };
  NOT_INTERFACE: RegExp;
  TEXT_PROPS: Set<string>;
  TEXT_CALLEES: Set<string>;
  TEXT_KEYS: Set<string>;
  DOM_TEXT: Set<string>;
  DOM_ATTRIBUTES: Set<string>;
  NON_TEXT_PROPERTIES: readonly string[];
};

/**
 * Every `i18n-ignore` marker in ui/src. Change it in the same diff as a marker added or removed, so a
 * reviewer sees each one.
 */
const MARKERS = 18;

/**
 * Every `data-untranslated` element in ui/src: English by decision, so the pseudo-locale run skips
 * it (the calendar account fields' examples, an event's participants example, the custom CSS sample,
 * the install path, the release notes, and the core's English sentences in other languages: a
 * planner history entry's summary, alone or under its translated line, and the sync sentence of a
 * calendar account and of a calendar).
 * Change it in the same diff as one added or removed.
 */
const UNTRANSLATED = 10;

/**
 * Every `data-user-label` element in ui/src: its tooltip is the person's (a path), so the
 * pseudo-locale run skips its `title`, and its `aria-label` when that repeats the element's own
 * `data-user-content` text. The five: a file tree row (FileTree's TreeRow), a file's or chat's tab
 * (Workspace's Tab), a search result's button (SearchPanel), a similar note's button (SimilarNotes),
 * and a subscribed calendar's event in the month (MonthView), whose tooltip is the feed's title and name.
 * Change it in the same diff as one added or removed.
 */
const USER_LABEL = 5;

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

test("what the gate reads as text is exactly the listed props, callees, keys and DOM names", () => {
  // Change these in the same diff as the sets in the script: dropping one silences a whole kind of text.
  expect([...TEXT_PROPS]).toEqual([
    "label",
    "title",
    "placeholder",
    "aria-label",
    "aria-description",
    "aria-roledescription",
    "aria-valuetext",
    "aria-placeholder",
    "description",
    "hint",
    "alt",
    "emptyText",
    "confirmLabel",
    "cancelLabel",
    "heading",
    "subtitle",
    "caption",
    "empty",
    "emptyLabel",
    "actionLabel",
    "message",
    "ariaLabel",
    "ariaDescription",
  ]);
  expect([...TEXT_CALLEES]).toEqual([
    "setError",
    "setStatus",
    "announce",
    "alert",
    "notify",
    "notifyNative",
    "setNotice",
    "setMessage",
    "showError",
    "toast",
    "setActionError",
    "setProblem",
    "say",
    "announcePlanner",
    "showMessage",
    "confirm",
    "ask",
    "askText",
  ]);
  expect([...TEXT_KEYS]).toEqual([
    "label",
    "title",
    "description",
    "hint",
    "confirmLabel",
    "cancelLabel",
    "placeholder",
    "text",
    "message",
    "body",
    "heading",
    "detail",
    "empty",
    "emptyText",
    "actionLabel",
    "tooltip",
  ]);
  expect([...DOM_TEXT]).toEqual([
    "textContent",
    "innerText",
    "title",
    "placeholder",
    "ariaLabel",
    "ariaDescription",
    "ariaRoleDescription",
    "ariaValueText",
    "ariaPlaceholder",
    "alt",
    "label",
  ]);
  expect([...DOM_ATTRIBUTES]).toEqual([
    "aria-label",
    "aria-description",
    "aria-roledescription",
    "aria-valuetext",
    "aria-placeholder",
    "title",
    "placeholder",
    "alt",
    "data-tooltip",
  ]);
  // Rule 9 takes a read that ends on one of these for a non-label, unless the table plainly holds one there.
  expect(NON_TEXT_PROPERTIES).toEqual(["length", "icon", "id"]);
});

test("the gate knows exactly the functions that mark interface text", () => {
  for (const name of FUNCTIONS as string[])
    expect(typeof (i18n as Record<string, unknown>)[name], name).toBe("function");
  expect([...(FUNCTIONS as string[])].sort()).toEqual(["msg", "msgc", "t", "tc", "tn", "tnc", "tx"]);
});

// It parses the whole tree: 30 s allows for a loaded machine.
test("the gate finds no interface literal outside t, tn, tc, tnc, tx, msg and msgc, and every marker allows something", () => {
  const { findings, markers, untranslated, userLabel, unused } = scanAll();
  const hint = "wrap it in t()/msg() (src/i18n), or mark it `// i18n-ignore: <reason>` and update MARKERS";
  expect(
    findings.map((f) => `${f.file}:${f.line}: ${f.what} ${f.text}`),
    hint,
  ).toEqual([]);
  expect(unused, "a marker with nothing to allow").toEqual([]);
  expect(markers, "the number of i18n-ignore markers changed: update MARKERS in the same diff").toBe(MARKERS);
  expect(untranslated, "the number of data-untranslated elements changed: update UNTRANSLATED").toBe(UNTRANSLATED);
  expect(userLabel, "the number of data-user-label elements changed: update USER_LABEL").toBe(USER_LABEL);
}, 30_000);

test("the gate counts the elements the pseudo-locale run skips, whatever their value", () => {
  const counted = found(
    `const A = ({ p }) => <><p data-untranslated>x</p><div data-user-label title={p} /><b data-user-label={!p || undefined} /></>;`,
  );
  expect(counted.untranslated).toBe(1);
  expect(counted.userLabel).toBe(2);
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
  // A plain msg() const counts as a table of one.
  expect(whats(`const WARNING = msg("Careful"); const A = () => <p>{WARNING} {t(WARNING)}</p>;`)).toEqual([
    "label from WARNING without t() (JSX child)",
  ]);
  // Only what reads a label: a field proven not to be one, or an array's length, is not one.
  expect(
    whats(`
      const STEPS = [{ label: msg("First"), icon: First, id: "first" }];
      const LABELS = { a: { label: msg("First"), icon: First } };
      const A = ({ k, i }) => (
        <p title={STEPS[i].id}>
          {\`\${STEPS.length}\`} {STEPS.length} {LABELS[k].icon} {STEPS[0].icon} {LABELS[k]?.icon}
          {STEPS[i].label} {LABELS.a.label}
        </p>
      );
    `),
  ).toEqual(["label from STEPS without t() (JSX child)", "label from LABELS without t() (JSX child)"]);
  // An array of labels shown whole, a field naming another label, and a getter or method are labels.
  expect(
    whats(`
      const HINTS = [msg("First"), msg("Second")];
      const WARNING = msg("Careful");
      const T = { hints: [msg("Third")], b: WARNING, n: 3, get label() { return msg("Fourth"); }, make() { return 1; } };
      const ONLY = { b: WARNING, id: "only" };
      const A = () => (
        <p>
          {HINTS} {\`\${HINTS}\`} {T.hints} {T.b} {T.label} {ONLY.b}
          {HINTS.length} {T.hints.length} {T.n} {ONLY.id} {t(T.b)}
        </p>
      );
    `),
  ).toEqual([
    "label from HINTS without t() (JSX child)",
    "label from HINTS without t() (template)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
    "label from ONLY without t() (JSX child)",
  ]);
  // A table whose shape can't be followed counts whatever is read from it, except its length.
  expect(
    whats(
      `const BUILT = Object.fromEntries(KINDS.map((k) => [k, msg("First")])); const A = ({ k }) => <p>{BUILT[k].x} {BUILT.length}</p>;`,
    ),
  ).toEqual(["label from BUILT without t() (JSX child)"]);
  // Fails closed: what the gate can't prove is not a label is reported, a conditional, a logical
  // value, a template and another table's field included; a number, a literal or an object without
  // labels is proven, and a non-text property holding a label is still reported.
  expect(
    whats(`
      const W = msg("First");
      const X = msg("Second");
      const L = { save: msg("Save") };
      const T = { a: flag ? W : X, o: W || X, s: \`\${W}!\`, l: L.save, icon: msg("Third"), n: 3, off: false, none: null, meta: { size: 2, tags: ["x"] }, word: "Plain" };
      const A = () => (
        <p>
          {T.a} {T.o} {T.s} {T.l} {T.icon}
          {T.n} {T.off} {T.none} {T.meta} {T.meta.size} {T.word} {t(T.a)}
        </p>
      );
    `),
  ).toEqual([
    // The template in the table is itself a label shown without t().
    "label from W without t() (template)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
    "label from T without t() (JSX child)",
  ]);
  // Where the shape can't be followed, a non-text property proves nothing: only .length passes.
  expect(
    whats(`
      const W = msg("First");
      const S1 = { ...BASE, icon: msg("x") };
      const S2 = { icon: msg("x"), ...BASE };
      const C = { [K]: 1, id: msg("x") };
      const G = { get icon() { return msg("x"); } };
      const A = { icon: msg("x") };
      const B = { icon: Icon };
      const F = flag ? A : B;
      const BUILT = Object.fromEntries(KINDS.map((k) => [k, { icon: msg("x") }]));
      const P = () => <p>{S1.icon} {S2.icon} {C.id} {G.icon} {F.icon} {BUILT[k].icon} {BUILT.length}</p>;
    `),
  ).toEqual([
    "label from S1 without t() (JSX child)",
    "label from S2 without t() (JSX child)",
    "label from C without t() (JSX child)",
    "label from G without t() (JSX child)",
    "label from F without t() (JSX child)",
    "label from BUILT without t() (JSX child)",
  ]);
  // Tables that name each other: the walk ends, and both reads are reported.
  expect(
    whats(
      `const A = { x: B, m: msg("First") }; const B = { y: A, n: msg("Second") }; const C = () => <p>{A.x.y.m} {A.x}</p>;`,
    ),
  ).toEqual(["label from A without t() (JSX child)", "label from A without t() (JSX child)"]);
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
