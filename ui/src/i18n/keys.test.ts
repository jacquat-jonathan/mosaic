import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import * as extractor from "../../scripts/i18n-extract.mjs";
import { CONTEXT, PLURAL } from "./index";

const { extract, extractFile, render, sharedPlurals, KEYS_FILE, LOCATIONS_FILE, fragmentProblem } = extractor;

// It parses the whole tree with Babel (about 2.5 s alone, more beside other files): 30 s allows for a
// loaded machine, as in hardcoded.test.ts.
test("keys.ts and i18n-locations.json are up to date, and every call is a whole, checkable sentence", () => {
  const { keys, problems } = extract();
  expect(problems).toEqual([]);
  const { keysTs, locationsJson } = render(keys);
  const hint = "out of date: run `pnpm --dir ui i18n:extract`";
  expect(readFileSync(KEYS_FILE, "utf8"), hint).toBe(keysTs);
  expect(readFileSync(LOCATIONS_FILE, "utf8"), hint).toBe(locationsJson);
}, 30_000);

const read = (code: string) =>
  extractFile(`import { t, tn, tc, tnc, tx, msg, msgc } from "./i18n";\n${code}`, "src/sample.tsx") as {
    found: { key: string; plural?: unknown; place: { line: number; component?: string; comment?: string } }[];
    problems: string[];
  };

test("the extractor reads literals, contexts, plurals and conditionals, with where each is used", () => {
  const { found, problems } = read(`
    // The tab's close button.
    function Tab() { return t("Close tab"); }
    const a = tc("menu", "New Note");
    const b = msgc("menu", "Open…");
    const c = tn(n, "{count} note", "{count} notes");
    const d = t(busy ? "Saving…" : "Saved");
    const e = t(label);
    const f = msg(\`Plain template\`);
    const g = tnc("in a replace message", n, "{count} note", "{count} notes", { count: amount(n) });
  `);
  expect(problems).toEqual([]);
  expect(found.map((f) => f.key)).toEqual([
    "Close tab",
    `menu${CONTEXT}New Note`,
    `menu${CONTEXT}Open…`,
    `{count} note${PLURAL}{count} notes`,
    "Saving…",
    "Saved",
    "Plain template",
    `in a replace message${CONTEXT}{count} note${PLURAL}{count} notes`,
  ]);
  expect(found.at(-1)?.plural).toEqual({ one: "{count} note", other: "{count} notes" });
  expect(found[0].place).toMatchObject({ line: 4, component: "Tab", comment: "The tab's close button." });
});

test("the extractor refuses what can't be translated whole", () => {
  const { problems } = read(`
    t("Couldn't copy {name}");
    t("Saved", { name });
    t("Copied {name}", { other });
    tn(n, "{count} file in {folder}", "{count} files in {folder}");
    tx("Read the <link>guide</link>", { b: (s) => s });
    t(\`Hello \${name}\`);
    msg(label);
    tc(ctx, "Open");
    tnc(ctx, n, "{count} note", "{count} notes");
    tnc("in a list", n, "{count} note in {folder}", "{count} notes in {folder}");
    t(" leading space");
    t("lower case start");
    t("Moved to");
  `);
  expect(problems.map((p: string) => p.replace(/^src\/sample\.tsx:\d+: /, ""))).toEqual([
    "t(): “Couldn't copy {name}” has {name} but no values",
    "t(): “Saved” has no placeholder but values were given",
    "t(): “Copied {name}”: placeholders {name} but values {other}",
    "tn(): “{count} file in {folder}” has {folder} but no values",
    "tn(): “{count} files in {folder}” has {folder} but no values",
    "tx(): “Read the <link>guide</link>”: tags <link> but renderers b",
    "t(): the text must be a string literal (whole sentences, extracted as written)",
    "msg(): the text must be a string literal (whole sentences, extracted as written)",
    "tc(): the context must be a string literal",
    "tnc(): the context must be a string literal",
    "tnc(): “{count} note in {folder}” has {folder} but no values",
    "tnc(): “{count} notes in {folder}” has {folder} but no values",
    "t(): “ leading space” starts or ends with a space (a piece of a sentence)",
    "t(): “lower case start” starts lower-case without a context (a piece of a sentence? use tc() if it is whole)",
    "t(): “Moved to” ends with “to” (a sentence cut in two)",
  ]);
  expect(fragmentProblem("min", false)).toBeNull();
  expect(fragmentProblem("Log in", false)).toBeNull();
  expect(fragmentProblem("macOS can't play this.", false)).toBeNull();
  expect(fragmentProblem("Move {what} to…", false)).toBeNull();
  expect(fragmentProblem("Move {what} to...", false)).toBe("ends with “to” (a sentence cut in two)");
  expect(fragmentProblem("just now", true)).toBeNull();
  expect(fragmentProblem("{count} notes", false)).toBeNull();
});

test("a file that doesn't import the i18n functions, or shadows them, contributes nothing", () => {
  expect(extractFile(`const t = (s) => s; t("x");`, "src/other.ts").found).toEqual([]);
  expect(read(`function f(t) { return t("not a key"); }`).found).toEqual([]);
});

test("a plural with a translator note must be used at one place only", () => {
  /** The keys of these calls, as extract() gathers them from every file. */
  const keysOf = (code: string) => {
    const keys = new Map<string, { plural: unknown; places: unknown[] }>();
    for (const { key, plural, place } of read(code).found) {
      const entry = keys.get(key) ?? { plural: plural ?? null, places: [] };
      entry.places.push(place);
      keys.set(key, entry);
    }
    return keys;
  };
  const shared = sharedPlurals(
    keysOf(`
      // Translator: after “All runs”; agrees with “runs”.
      const a = tn(n, "{count} new", "{count} new");
      const b = tn(n, "{count} new", "{count} new");
      // Translator: in “Removed {count} in {notes}.”
      const c = tnc("in a replace message", n, "{count} note", "{count} notes");
      const d = tnc("in a replace message", n, "{count} note", "{count} notes");
    `),
  ) as string[];
  expect(shared).toEqual([
    "src/sample.tsx:4, src/sample.tsx:5: “{count} new” / “{count} new” has a translator note but is used at 2 places, which share one translation: give each its own context with tnc()",
    "src/sample.tsx:7, src/sample.tsx:8: “{count} note” / “{count} notes” in “in a replace message” has a translator note but is used at 2 places, which share one translation: give each its own context with tnc()",
  ]);
  // Each place with its own key, or a shared key with no note, is fine.
  expect(
    sharedPlurals(
      keysOf(`
        // Translator: in “Removed {count} in {notes}.”
        const c = tnc("in a replace message", n, "{count} note", "{count} notes");
        const d = tn(n, "{count} note", "{count} notes");
        const e = tn(n, "{count} note", "{count} notes");
        // Translator: a note for a plain text.
        const f = t("Close tab");
        const g = t("Close tab");
      `),
    ),
  ).toEqual([]);
});

test("the translator's brief flags single-word keys used in more than one area, without linter comments", async () => {
  // @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
  const { brief, areaOf, noteOf } = await import("../../scripts/i18n-brief.mjs");
  expect(areaOf("src/views/planner/BoardView.tsx")).toBe("board");
  expect(areaOf("src/views/calendarAccounts/words.ts")).toBe("calendar-sync");
  expect(areaOf("src/views/Workspace.tsx")).toBe("app-shell");
  expect(noteOf("biome-ignore lint/style/noNonNullAssertion: checked above")).toBeUndefined();
  expect(noteOf("biome-ignore lint/x: a11y baseline biome-ignore lint/y: a11y baseline")).toBeUndefined();
  expect(noteOf("The tab's close button.")).toBe("The tab's close button.");
  const text: string = brief({
    Open: [
      { file: "src/views/planner/BoardView.tsx", line: 3, component: "Board", comment: "biome-ignore lint/x: y" },
      { file: "src/views/FileTree.tsx", line: 9, comment: "The tree's menu." },
    ],
    Close: [{ file: "src/views/Workspace.tsx", line: 1 }],
    [`menu${CONTEXT}Open`]: [{ file: "src/menuTexts.ts", line: 4 }],
    [`{count} note${PLURAL}{count} notes`]: [{ file: "src/views/FileTree.tsx", line: 2 }],
  });
  expect(text).toContain("## Single-word keys used in more than one area (1)");
  expect(text).toContain("### Open\n\n2 places in board, notes-files; the same English also has the contexts: menu.");
  expect(text).toContain("- notes-files: `src/views/FileTree.tsx:9` — The tree's menu.");
  expect(text).not.toContain("biome-ignore");
  expect(text).not.toContain("### Close\n");
  expect(text).toContain('- "{count} note / {count} notes"');
});
