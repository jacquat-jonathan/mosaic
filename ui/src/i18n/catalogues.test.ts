// Mechanical checks of every language's catalogue (`catalogueChecks.ts`, glossary in `glossary.json`,
// both explained in docs/TRANSLATION.md). English is the key and has no catalogue. A language is a
// file next to this one (`fr.ts`, `de.ts`, `it.ts`) found by name, so adding one needs no change
// here. Each rule is proved on small samples below, so the checks are known to work before the
// first catalogue arrives; the pseudo-locale is checked over every key.
//
// Run while translating:
//   pnpm --dir ui exec vitest run src/i18n/catalogues.test.ts
// MOSAIC_I18N_REPORT=<file.json> also writes the length report (short texts that grow by more than
// 1.6 times) per language, which is never a failure.

import { writeFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
// @ts-expect-error: a plain JavaScript module of the dev scripts, without types.
import { extract } from "../../scripts/i18n-extract.mjs";
import { translator } from "./catalogue";
import {
  addressProblems,
  catalogueProblems,
  compile,
  englishEntry,
  frenchSpacing,
  GLOSSARY,
  type Glossary,
  glossaryDataProblems,
  glossaryProblems,
  type LooseCatalogue,
  lengthReport,
  placeholdersOf,
} from "./catalogueChecks";
import type { Entry } from "./index";
import { CONTEXT, PLURAL, tagsOf } from "./index";
import { LANGUAGES } from "./languages";
import { LOADERS } from "./loader";
import { translate as pseudo } from "./pseudo";

interface LanguageFile {
  default: LooseCatalogue;
  translate?: unknown;
}
/** The shipped catalogues, by file name. */
const FILES = import.meta.glob<LanguageFile>(["./fr.ts", "./de.ts", "./it.ts"], { eager: true });
const CATALOGUES = Object.entries(FILES).map(([path, module]) => ({ language: path.slice(2, -3), module }));

const keys: string[] = [...(extract() as { keys: Map<string, unknown> }).keys.keys()];

test("the glossary's patterns compile, and its exemptions and fixed texts name keys that exist", () => {
  expect(glossaryDataProblems(keys)).toEqual([]);
  expect(Object.keys(GLOSSARY.languages)).toEqual(["fr", "de", "it"]);
});

describe.each(CATALOGUES)("the $language catalogue", ({ language, module }) => {
  test("covers every key and passes every check", () => {
    expect(catalogueProblems(language, module.default, keys)).toEqual([]);
  });

  test("is offered as a preview and loads lazily", () => {
    expect(LANGUAGES.find((item) => item.id === language)?.name).toBe(GLOSSARY.languages[language]?.name);
    expect(Object.keys(LOADERS)).toContain(language);
    expect(typeof module.translate).toBe("function");
  });

  test("length report (never a failure)", () => {
    const longer = lengthReport(module.default, keys);
    const file = process.env.MOSAIC_I18N_REPORT;
    if (file) writeFileSync(file.replace(/(\.json)?$/, `.${language}.json`), JSON.stringify(longer, null, 2));
    if (longer.length)
      console.info(
        `${language}: ${longer.length} short texts more than 1.6 times as long as the English\n${longer
          .slice(0, 20)
          .map((item) => `  ${item.ratio}  ${JSON.stringify(item.english)} → ${JSON.stringify(item.text)}`)
          .join("\n")}`,
      );
    expect(Array.isArray(longer)).toBe(true);
  });
});

describe("the checks, on samples", () => {
  const changes = `1 change was made.${PLURAL}{count} changes were made.`;
  const notes = `{count} note${PLURAL}{count} notes`;
  const tasks = `{count} task${PLURAL}{count} tasks`;
  const sample = ["Open {name}", "Read the <link>guide</link>", tasks, changes, "Use {{date}} for today", "Done…"];
  const good: LooseCatalogue = {
    "Open {name}": "Ouvrir {name}",
    "Read the <link>guide</link>": "Lire le <link>guide</link>",
    [tasks]: { one: "{count} tâche", many: "{count} de tâches", other: "{count} tâches" },
    [changes]: { one: "{count} modification a été faite.", other: "{count} modifications ont été faites." },
    "Use {{date}} for today": "Utiliser {{date}} pour aujourd’hui",
    "Done…": "Fait…",
  };
  const show = JSON.stringify;

  test("a catalogue that keeps placeholders, tags, plural forms and “{{…}}” passes", () => {
    expect(catalogueProblems("fr", good, sample)).toEqual([]);
  });

  test("missing, stale, empty, plain-for-plural and broken entries are caught", () => {
    const bad: LooseCatalogue = {
      "Open {name}": "Ouvrir {nom}",
      "Read the <link>guide</link>": "Lire le guide",
      [tasks]: "{count} tâches",
      "Use {{date}} for today": "Utiliser {{jour}} pour aujourd’hui",
      "Done…": " ",
      Stale: "Vieux",
    };
    expect(catalogueProblems("fr", bad, sample)).toEqual([
      '"Open {name}": placeholders differ: {nom} for {name}',
      '"Read the <link>guide</link>": tags differ: none for link',
      `${show(tasks)}: plural forms missing`,
      `${show(changes)}: missing`,
      '"Use {{date}} for today": “{{…}}” text differs',
      '"Done…": empty',
      '"Stale": no such key (renamed or removed)',
    ]);
  });

  test("plural forms follow the language's rules", () => {
    // German "one" is exactly 1, so the number may become a word; French "one" is 0 and 1.
    const de = { one: "Eine Änderung wurde gemacht.", other: "{count} Änderungen wurden gemacht." };
    expect(catalogueProblems("de", { [changes]: de }, [changes])).toEqual([]);
    const fr = { one: "Une modification a été faite.", other: "{count} modifications ont été faites." };
    expect(catalogueProblems("fr", { [changes]: fr }, [changes])).toEqual([
      `${show(changes)}: placeholders differ (one): {} for {count}`,
    ]);
    const few = { few: "{count} Änderungen", other: "{count} Änderungen wurden gemacht." };
    expect(catalogueProblems("de", { [changes]: few }, [changes])).toEqual([
      `${show(changes)}: no "one" form`,
      `${show(changes)}: "few" is not a de plural form`,
    ]);
    expect(catalogueProblems("it", { Open: { one: "Apri", other: "Apri" } }, ["Open"])).toEqual([
      '"Open": a plural entry for a plain key',
    ]);
  });

  test("an entry the same as the English is refused unless decided or there is nothing to translate", () => {
    const glossary: Glossary = { ...GLOSSARY, identical: { fr: ["Webhook"], de: [], it: [] } };
    const keys = ["Webhook", "Board", "Claude Code", "{count} / {limit}", "OK", "Esc"];
    const same = Object.fromEntries(keys.map((key) => [key, key]));
    expect(catalogueProblems("fr", same, keys, glossary)).toEqual([
      '"Board": glossary: the English says “Board”, so the fr text uses “Tableau”',
      '"Board": glossary: “Board” is not the fr word for “Board” (“Tableau”)',
      '"Board": same as English (translate it, or list the key in identical.fr of glossary.json)',
    ]);
  });

  test("a key the glossary fixes must be that text", () => {
    const key = `menu${CONTEXT}File`;
    expect(catalogueProblems("de", { [key]: "Ablage" }, [key])).toEqual([]);
    expect(catalogueProblems("de", { [key]: "Datei" }, [key])).toEqual([
      `${show(key)}: the glossary fixes this as “Ablage”`,
    ]);
  });

  test("…, never ...", () => {
    expect(catalogueProblems("de", { "Done…": "Fertig..." }, ["Done…"])).toEqual(['"Done…": "..." instead of "…"']);
    const glossary: Glossary = { ...GLOSSARY, exempt: { ...GLOSSARY.exempt, ellipsis: { de: ["Done…"] } } };
    expect(catalogueProblems("de", { "Done…": "Fertig..." }, ["Done…"], glossary)).toEqual([]);
  });

  test("a menu text doubles “&” or leaves it out", () => {
    const key = `menu${CONTEXT}Find & Replace`;
    expect(catalogueProblems("it", { [key]: "Trova && sostituisci" }, [key])).toEqual([]);
    expect(catalogueProblems("it", { [key]: "Trova e sostituisci" }, [key])).toEqual([]);
    expect(catalogueProblems("it", { [key]: "Trova & sostituisci" }, [key])).toEqual([
      `${show(key)}: a menu text writes “&&” for “&”, or leaves it out (the menu strips a single “&”)`,
    ]);
  });

  test("French spacing: U+202F before ; : ! ? and inside « », with its exceptions", () => {
    for (const text of [
      "Supprimer «\u202f{name}\u202f»\u202f?",
      "Erreur\u202f: {error}",
      "Rendez-vous à 14:30",
      "Ouvrez https://example.com/a?b=c",
      "{key}:{value}",
      "Vraiment\u202f?!",
    ])
      expect(frenchSpacing(text), text).toEqual([]);
    expect(frenchSpacing("Supprimer ?")).toEqual(["needs U+202F before “?”, not a space"]);
    expect(frenchSpacing("Supprimer\u00a0?")).toEqual(["needs U+202F before “?”, not U+00A0"]);
    expect(frenchSpacing("Erreur: {error}; voilà!")).toEqual([
      "needs U+202F before “:”",
      "needs U+202F before “;”",
      "needs U+202F before “!”",
    ]);
    expect(frenchSpacing("« x »")).toEqual(["needs U+202F after “«”", "needs U+202F before “»”"]);
    // Only French: German and Italian put no space before ? or !.
    expect(catalogueProblems("de", { "Delete: sure?": "Löschen: sicher?" }, ["Delete: sure?"])).toEqual([]);
    expect(catalogueProblems("fr", { "Delete: sure?": "Supprimer: sûr?" }, ["Delete: sure?"])).toEqual([
      '"Delete: sure?": needs U+202F before “:”',
      '"Delete: sure?": needs U+202F before “?”',
    ]);
    const glossary: Glossary = { ...GLOSSARY, exempt: { ...GLOSSARY.exempt, spacing: { fr: ["Delete: sure?"] } } };
    expect(catalogueProblems("fr", { "Delete: sure?": "Supprimer: sûr?" }, ["Delete: sure?"], glossary)).toEqual([]);
  });

  test("the address form: de du, fr vous, it tu", () => {
    expect(addressProblems("Wähle deinen Ordner. Du kannst ihn ändern.", "de")).toEqual([]);
    // At the start of a sentence, Sie and Ihre mean "they" and "their".
    expect(addressProblems("Sie sind gesichert. Ihre Notizen bleiben „{name}“: Sie bleiben.", "de")).toEqual([]);
    expect(addressProblems("Wählen Sie einen Ordner", "de")).toEqual(["address form “Sie”: de says “du”"]);
    expect(addressProblems("Öffne Ihre Notiz und danke Ihnen", "de")).toEqual([
      "address form “Ihre”: de says “du”",
      "address form “Ihnen”: de says “du”",
    ]);
    expect(addressProblems("{name} Sie", "de")).toEqual(["address form “Sie”: de says “du”"]);
    expect(addressProblems("Choisissez votre dossier", "fr")).toEqual([]);
    expect(addressProblems("Choisis ton dossier. Ce dossier t’appartient.", "fr")).toEqual([
      "address form “ton”: fr says “vous”",
      "address form “t’”: fr says “vous”",
    ]);
    expect(addressProblems("Scegli una cartella. Sua sorella è qui.", "it")).toEqual([]);
    expect(addressProblems("La preghiamo di scegliere la Sua cartella", "it")).toEqual([
      "address form “Sua”: it says “tu”",
      "address form “La preghiamo”: it says “tu”",
    ]);
    const glossary: Glossary = { ...GLOSSARY, exempt: { ...GLOSSARY.exempt, address: { de: ["Choose a folder"] } } };
    const choose = { "Choose a folder": "Wählen Sie einen Ordner" };
    expect(catalogueProblems("de", choose, ["Choose a folder"], glossary)).toEqual([]);
  });

  test("glossary terms both ways, with Unicode word edges, compounds, case and per-key exemptions", () => {
    expect(glossaryProblems("Open the vault", "Ouvrir le coffre", "fr")).toEqual([]);
    expect(glossaryProblems("Open the vault", "Ouvrir le coffre-fort", "fr")).toEqual([
      "glossary: “coffre-fort” is not the fr word for “vault” (“coffre”)",
    ]);
    expect(glossaryProblems("Open the vault", "Ouvrir l’archive", "fr")).toEqual([
      "glossary: the English says “vault”, so the fr text uses “coffre”",
      "glossary: “archive” is not the fr word for “vault” (“coffre”)",
    ]);
    expect(glossaryProblems("Delete the vault folder", "Vault-Ordner löschen", "de")).toEqual([]);
    expect(glossaryProblems("Open the daily note", "Tagesnotiz öffnen", "de")).toEqual([]);
    // "é" is a letter: "évènement" is not "événement".
    expect(glossaryProblems("Edit event", "Modifier l’événement", "fr")).toEqual([]);
    expect(glossaryProblems("Edit event", "Modifier l’évènement", "fr")).toEqual([
      "glossary: the English says “event”, so the fr text uses “événement”",
    ]);
    expect(glossaryProblems("Tags", "Tags", "de")).toEqual([
      "glossary: the English says “tag”, so the de text uses “Schlagwort”",
      "glossary: “Tags” is not the de word for “tag” (“Schlagwort”)",
    ]);
    // "Board" is the planner's Board only with a capital; boards on a canvas are not.
    expect(glossaryProblems("Show the Board", "Afficher le tableau", "fr")).toEqual([
      "glossary: the English says “Board”, so the fr text uses “Tableau”",
    ]);
    expect(glossaryProblems("Canvas boards", "Planches de canvas", "fr")).toEqual([]);
    // Placeholders are not words: {vault} is a value, not the term.
    expect(glossaryProblems("Open {vault}", "Ouvrir {vault}", "fr")).toEqual([]);
    const glossary: Glossary = {
      ...GLOSSARY,
      terms: GLOSSARY.terms.map((term) =>
        term.term === "vault" ? { ...term, exempt: { fr: ["Open the vault"] } } : term,
      ),
    };
    expect(glossaryProblems("Open the vault", "Ouvrir l’archive", "fr", glossary)).toEqual([]);
  });

  test("patterns: whole words unless * says otherwise", () => {
    expect(compile("*notiz*").test("Tagesnotiz")).toBe(true);
    expect(compile("notiz").test("Tagesnotiz")).toBe(false);
    expect(compile("restaur*").test("Restauré")).toBe(true);
    expect(compile("restaur*").test("prérestaurer")).toBe(false);
    expect(compile({ match: "IA", case: true }).test("ia")).toBe(false);
    expect(compile("événements?").test("Événements")).toBe(true);
  });

  test("the length report lists short texts that grow more than 1.6 times", () => {
    const long = "A sentence long enough to be skipped";
    const report = lengthReport({ Save: "Enregistrer", Open: "Ouvrir", [long]: "x".repeat(200) }, [
      "Save",
      "Open",
      long,
    ]);
    expect(report).toEqual([{ key: "Save", english: "Save", text: "Enregistrer", ratio: 2.75 }]);
  });

  test("the glossary's own data is checked", () => {
    const broken: Glossary = {
      ...GLOSSARY,
      fixed: { Nowhere: { fr: "Nulle part" } },
      terms: [{ term: "bad", en: "(", fr: { word: "x" }, exempt: { fr: ["Nowhere"] } }],
    };
    const problems = glossaryDataProblems(["Open"], broken);
    expect(problems.some((problem) => problem.startsWith("terms[bad].en: "))).toBe(true);
    expect(problems).toContain("terms[bad]: no de rule");
    expect(problems).toContain('terms[bad].exempt.fr: no such key "Nowhere"');
    expect(problems).toContain('fixed: no such key "Nowhere"');
  });

  test("a catalogue's translate gives its entries and leaves the rest to English", () => {
    const translate = translator({ Open: "Ouvrir", [notes]: { one: "{count} note", other: "{count} notes" } });
    expect(translate("Open", "Open")).toBe("Ouvrir");
    expect(translate(notes, { one: "", other: "" })).toEqual({ one: "{count} note", other: "{count} notes" });
    expect(translate("Close", "Close")).toBeUndefined();
    expect(translate("constructor", "constructor")).toBeUndefined();
  });
});

test("the pseudo-locale keeps every key's placeholders and tags", () => {
  const texts = (entry: Entry) => (typeof entry === "string" ? [entry] : Object.values(entry));
  const sorted = (set: Iterable<string>) => [...set].sort().join(",");
  const broken = keys.filter((key) => {
    const english = texts(englishEntry(key)) as string[];
    const shown = texts(pseudo(key, englishEntry(key)) as Entry);
    return shown.some(
      (text, i) =>
        sorted(placeholdersOf(text)) !== sorted(placeholdersOf(english[Math.min(i, english.length - 1)] as string)) ||
        tagsOf(text).join() !== tagsOf(english[0] as string).join(),
    );
  });
  expect(broken).toEqual([]);
});
