import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import * as extractor from "../../scripts/i18n-extract.mjs";
import { CONTEXT, PLURAL } from "./index";

const { extract, extractFile, render, KEYS_FILE, LOCATIONS_FILE, fragmentProblem } = extractor;

test("keys.ts and i18n-locations.json are up to date, and every call is a whole, checkable sentence", () => {
  const { keys, problems } = extract();
  expect(problems).toEqual([]);
  const { keysTs, locationsJson } = render(keys);
  const hint = "out of date: run `pnpm --dir ui i18n:extract`";
  expect(readFileSync(KEYS_FILE, "utf8"), hint).toBe(keysTs);
  expect(readFileSync(LOCATIONS_FILE, "utf8"), hint).toBe(locationsJson);
});

const read = (code: string) =>
  extractFile(`import { t, tn, tc, tx, msg, msgc } from "./i18n";\n${code}`, "src/sample.tsx") as {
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
  ]);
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
