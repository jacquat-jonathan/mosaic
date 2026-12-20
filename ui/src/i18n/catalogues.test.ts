// Mechanical checks of every language's catalogue. English is the key and has no catalogue; the
// languages are added later as previews, each listed in CATALOGUES. The checks run on small samples
// here so they are known to work before the first catalogue arrives, and the pseudo-locale is
// checked over every key.

import { expect, test } from "vitest";
import type { Entry, PluralEntry } from "./index";
import { CONTEXT, PLURAL, tagsOf } from "./index";
import { translate as pseudo } from "./pseudo";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import { extract, placeholders } from "../../scripts/i18n-extract.mjs";

type Loose = Readonly<Record<string, Entry>>;

/** The shipped catalogues by language. */
const CATALOGUES: Readonly<Record<string, Loose>> = {};

const englishOf = (key: string): Entry => {
  const text = key.slice(key.indexOf(CONTEXT) + 1);
  if (!text.includes(PLURAL)) return text;
  const [one, other] = text.split(PLURAL);
  return { one, other };
};
const texts = (entry: Entry) => (typeof entry === "string" ? [entry] : Object.values(entry as PluralEntry));
const sorted = (set: Iterable<string>) => [...set].sort().join(",");

/** Every problem of one catalogue against the English keys. */
function catalogueProblems(language: string, catalogue: Loose, keys: readonly string[], identical = new Set<string>()) {
  const problems: string[] = [];
  const rules = new Intl.PluralRules(language).resolvedOptions().pluralCategories;
  for (const key of keys) {
    const english = englishOf(key);
    const entry = catalogue[key];
    if (entry === undefined) {
      problems.push(`${key}: missing`);
      continue;
    }
    for (const text of texts(entry)) {
      if (!text.trim()) problems.push(`${key}: empty`);
      if (text.includes("...")) problems.push(`${key}: "..." instead of "…"`);
      const want = texts(english)[0];
      if (sorted(placeholders(text)) !== sorted(placeholders(want))) problems.push(`${key}: placeholders differ`);
      if (tagsOf(text).join() !== tagsOf(want).join()) problems.push(`${key}: tags differ`);
      if (language === "fr" && /[^\u202f\s/:\d{](?=[;:!?](\s|$))/u.test(text))
        problems.push(`${key}: needs U+202F before ; : ! ?`);
    }
    if (typeof english !== "string") {
      if (typeof entry === "string") problems.push(`${key}: plural forms missing`);
      else
        for (const form of rules)
          if (form !== "other" && !(form in entry) && form !== "many") problems.push(`${key}: no "${form}" form`);
    } else if (entry === english && !identical.has(key)) problems.push(`${key}: same as English`);
  }
  for (const key of Object.keys(catalogue)) if (!keys.includes(key)) problems.push(`${key}: no such key`);
  return problems;
}

const keys: string[] = [...(extract() as { keys: Map<string, unknown> }).keys.keys()];

test("every catalogue covers every key with the same placeholders and tags", () => {
  for (const [language, catalogue] of Object.entries(CATALOGUES))
    expect(catalogueProblems(language, catalogue, keys)).toEqual([]);
});

test("the checks catch a missing, stale, empty or broken entry", () => {
  const sample = [
    "Open {name}",
    "Read the <link>guide</link>",
    `{count} note${PLURAL}{count} notes`,
    "Done…",
    "Delete: sure?",
  ];
  const good: Loose = {
    "Open {name}": "Ouvrir {name}",
    "Read the <link>guide</link>": "Lire le <link>guide</link>",
    [`{count} note${PLURAL}{count} notes`]: { one: "{count} note", many: "{count} de notes", other: "{count} notes" },
    "Done…": "Fait…",
    "Delete: sure?": "Supprimer\u202f: sûr\u202f?",
  };
  expect(catalogueProblems("fr", good, sample)).toEqual([]);
  const bad: Loose = {
    "Open {name}": "Ouvrir {nom}",
    "Read the <link>guide</link>": "Lire le guide",
    [`{count} note${PLURAL}{count} notes`]: "{count} notes",
    "Done…": "Fait...",
    "Delete: sure?": "Supprimer: sûr?",
    Stale: "Vieux",
  };
  expect(catalogueProblems("fr", bad, sample)).toEqual([
    "Open {name}: placeholders differ",
    "Read the <link>guide</link>: tags differ",
    `{count} note${PLURAL}{count} notes: plural forms missing`,
    `Done…: "..." instead of "…"`,
    "Delete: sure?: needs U+202F before ; : ! ?",
    "Stale: no such key",
  ]);
  expect(catalogueProblems("de", { "Open {name}": "Open {name}" }, ["Open {name}", "Gone"])).toEqual([
    "Open {name}: same as English",
    "Gone: missing",
  ]);
});

test("the pseudo-locale keeps every key's placeholders and tags", () => {
  const broken = keys.filter((key) => {
    const english = englishOf(key);
    const shown = pseudo(key, english) as Entry;
    return texts(shown).some(
      (text, i) =>
        sorted(placeholders(text)) !== sorted(placeholders(texts(english)[Math.min(i, texts(english).length - 1)])) ||
        tagsOf(text).join() !== tagsOf(texts(english)[0]).join(),
    );
  });
  expect(broken).toEqual([]);
});
