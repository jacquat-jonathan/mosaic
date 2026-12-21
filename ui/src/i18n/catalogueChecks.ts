// The mechanical checks of a language's catalogue against the English keys and the glossary
// (`glossary.json`, explained in docs/TRANSLATION.md). `catalogues.test.ts` runs them on every
// catalogue present and proves each rule on small samples. Nothing here ships: only tests import it.

import glossaryData from "./glossary.json";
import { CONTEXT, PLURAL, tagsOf, type Entry, type PluralEntry } from "./index";

/** A pattern of the glossary: a regular expression, case-insensitive unless `case` is set. */
export type Pattern = string | { match: string; case?: boolean; evenAtStart?: boolean };
type Patterns = Pattern | readonly Pattern[];

export interface TermRule {
  /** The chosen word, as messages name it. */
  word: string;
  /** Required in the translation when the English has the term: any one of these. */
  use?: Patterns;
  /** Never in the translation when the English has the term. */
  forbid?: Patterns;
}

export interface Term {
  term: string;
  /** Where the English has the term. */
  en: Pattern;
  fr?: TermRule;
  de?: TermRule;
  it?: TermRule;
  /** Keys this term is not checked on, per language. */
  exempt?: Readonly<Record<string, readonly string[]>>;
  /** Apple's wording, still to be checked on a Mac set to that language. */
  verify?: boolean;
}

export interface Glossary {
  languages: Readonly<Record<string, { name: string; address: string }>>;
  /** Words that stay as they are in every language (product names, formats, key names). */
  unchanged: readonly string[];
  /** Keys whose translation is the English text, by decision, per language. */
  identical: Readonly<Record<string, readonly string[]>>;
  /** Keys whose translation the glossary fixes word for word, per language. */
  fixed: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Address forms the language does not use. `midSentence`: a match that starts a sentence is allowed. */
  address: Readonly<Record<string, { form: string; midSentence?: boolean; forbid: readonly Pattern[] }>>;
  /** Keys the address, spacing and ellipsis checks skip, per language. */
  exempt: Readonly<Record<"address" | "spacing" | "ellipsis", Readonly<Record<string, readonly string[]>>>>;
  terms: readonly Term[];
}

export const GLOSSARY: Glossary = glossaryData;

/** A catalogue as the checks read it: any keys, plain or plural entries. */
export type LooseCatalogue = Readonly<Record<string, Entry>>;

/** The English of a key: its text, or for a plural key its two forms. */
export function englishEntry(key: string): Entry {
  const text = key.slice(key.indexOf(CONTEXT) + 1);
  if (!text.includes(PLURAL)) return text;
  const [one, other] = text.split(PLURAL) as [string, string];
  return { one, other };
}

const formsOf = (entry: Entry): [string, string][] =>
  typeof entry === "string" ? [["", entry]] : (Object.entries(entry as PluralEntry) as [string, string][]);
const textsOf = (entry: Entry) => formsOf(entry).map(([, text]) => text);

/** `{name}` placeholders (not `{{…}}`, not quoted braces), as the extractor reads them. */
export function placeholdersOf(text: string): Set<string> {
  const clean = text.replace(/'[{}]'/g, "").replace(/\{\{.*?\}\}/g, "");
  return new Set([...clean.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string));
}
const literalBraces = (text: string) => [...text.matchAll(/\{\{.*?\}\}/g)].map((m) => m[0]).sort();
const same = (a: Iterable<string>, b: Iterable<string>) => [...a].sort().join("\n") === [...b].sort().join("\n");

/** The words of a text: placeholders, `{{…}}` and tags replaced by `filler`, tag contents kept. */
const wordsOf = (text: string, filler = " ") =>
  text
    .replace(/'[{}]'/g, " ")
    .replace(/\{\{.*?\}\}|\{\w+\}/g, filler)
    .replace(/<\/?\w+\/?>/g, " ");

const LETTER = "[\\p{L}\\p{N}]";
const compiled = new Map<string, RegExp>();
/**
 * A glossary pattern as a regular expression: whole words unless a leading `*` lets it start inside
 * a word, or a trailing `*` lets it end inside one. Word edges are Unicode letters and digits, so
 * "événement" has edges (JavaScript's `\b` sees only ASCII).
 */
export function compile(pattern: Pattern, global = false): RegExp {
  const { match, case: exact = false } = typeof pattern === "string" ? { match: pattern } : pattern;
  const id = `${exact}${global}${match}`;
  let found = compiled.get(id);
  if (!found) {
    let body = match;
    let start = `(?<!${LETTER})`;
    let end = `(?!${LETTER})`;
    if (body.startsWith("*")) {
      body = body.slice(1);
      start = "";
    }
    if (body.endsWith("*")) {
      body = body.slice(0, -1);
      end = "";
    }
    found = new RegExp(`${start}(?:${body})${end}`, `${exact ? "" : "i"}u${global ? "g" : ""}`);
    compiled.set(id, found);
  }
  found.lastIndex = 0;
  return found;
}
const list = (patterns: Patterns | undefined): readonly Pattern[] =>
  patterns === undefined ? [] : Array.isArray(patterns) ? patterns : [patterns as Pattern];

/**
 * Whether a translation may be the English text: listed for the language, fixed as this text by the
 * glossary, or with no word to translate. An `unchanged` entry of several words ("Time Machine") is a
 * phrase: it counts only whole, so its words alone ("Time") are still translated.
 */
function mayStayEnglish(key: string, text: string, language: string, glossary: Glossary): boolean {
  if (glossary.identical[language]?.includes(key)) return true;
  if (glossary.fixed[key]?.[language] === text) return true;
  let rest = wordsOf(text);
  const phrases = glossary.unchanged.filter((entry) => entry.includes(" ")).sort((a, b) => b.length - a.length);
  for (const phrase of phrases)
    rest = rest.replace(compile({ match: phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), case: true }, true), " ");
  const unchanged = new Set(glossary.unchanged.filter((entry) => !entry.includes(" ")));
  const words = rest.match(/\p{L}[\p{L}\p{M}]*/gu) ?? [];
  return words.every((word) => word.length === 1 || unchanged.has(word));
}

/**
 * French typography: U+202F (narrow no-break space) before ; : ! ? and inside « ». Skipped: the
 * punctuation in a web address, a colon between digits (14:30) or directly before a placeholder
 * (`{a}:{b}`), and the second of two marks ("?!").
 */
export function frenchSpacing(text: string): string[] {
  const problems: string[] = [];
  const urls = [...text.matchAll(/[a-z][a-z+.-]*:\/\/\S*/gi)].map((m) => [m.index, m.index + m[0].length]);
  for (const m of text.matchAll(/[;:!?]/g)) {
    const at = m.index;
    const before = text[at - 1];
    if (at === 0 || urls.some(([from, to]) => at >= (from as number) && at < (to as number))) continue;
    if (m[0] === ":" && /\d/.test(before ?? "") && /\d/.test(text[at + 1] ?? "")) continue;
    if (m[0] === ":" && text[at + 1] === "{") continue;
    if (/[;:!?]/.test(before ?? "")) continue;
    if (before !== "\u202f")
      problems.push(
        `needs U+202F before “${m[0]}”${before === " " ? ", not a space" : before === "\u00a0" ? ", not U+00A0" : ""}`,
      );
  }
  for (const m of text.matchAll(/«/g)) if (text[m.index + 1] !== "\u202f") problems.push("needs U+202F after “«”");
  for (const m of text.matchAll(/»/g)) if (text[m.index - 1] !== "\u202f") problems.push("needs U+202F before “»”");
  return problems;
}

/** Whether a match at `at` starts a sentence: nothing before it but opening quotes, or after . ! ? : … */
function startsSentence(text: string, at: number) {
  const before = text.slice(0, at).replace(/[\s„“”"«»‚‘’'([]+$/u, "");
  return before === "" || /[.!?:…]$/u.test(before);
}

/** Uses of an address form the language does not use. */
export function addressProblems(text: string, language: string, glossary: Glossary = GLOSSARY): string[] {
  const rules = glossary.address[language];
  if (!rules) return [];
  // A placeholder stands for a word here, so "{name} Sie" is not the start of a sentence.
  const words = wordsOf(text, "x");
  const problems: string[] = [];
  for (const pattern of rules.forbid) {
    const evenAtStart = typeof pattern !== "string" && pattern.evenAtStart;
    for (const m of words.matchAll(compile(pattern, true)))
      if (!rules.midSentence || evenAtStart || !startsSentence(words, m.index))
        problems.push(`address form “${m[0]}”: ${language} says “${rules.form}”`);
  }
  return problems;
}

/** Where a translation breaks a glossary term: the chosen word missing, or a forbidden one used. */
export function glossaryProblems(key: string, text: string, language: string, glossary: Glossary = GLOSSARY): string[] {
  const english = wordsOf(textsOf(englishEntry(key)).join(" / "));
  const words = wordsOf(text);
  const problems: string[] = [];
  for (const term of glossary.terms) {
    const rule = term[language as "fr" | "de" | "it"];
    if (!rule || term.exempt?.[language]?.includes(key) || !compile(term.en).test(english)) continue;
    const use = list(rule.use);
    if (use.length && !use.some((pattern) => compile(pattern).test(words)))
      problems.push(`glossary: the English says “${term.term}”, so the ${language} text uses “${rule.word}”`);
    for (const pattern of list(rule.forbid)) {
      const found = compile(pattern).exec(words);
      if (found)
        problems.push(`glossary: “${found[0]}” is not the ${language} word for “${term.term}” (“${rule.word}”)`);
    }
  }
  return problems;
}

/**
 * Every problem of one catalogue against the English keys and the glossary. A problem is
 * `"<key as JSON>": <what is wrong>`; an empty list means the catalogue passes.
 */
export function catalogueProblems(
  language: string,
  catalogue: LooseCatalogue,
  keys: readonly string[],
  glossary: Glossary = GLOSSARY,
): string[] {
  const problems: string[] = [];
  const rules = new Intl.PluralRules(language);
  const categories = new Set<string>(rules.resolvedOptions().pluralCategories);
  // French "one" is also 0: there "une note" would say "0 notes" wrong, so {count} stays.
  const oneIsOnlyOne = rules.select(0) !== "one";
  const known = new Set(keys);
  const exempt = (check: "address" | "spacing" | "ellipsis", key: string) =>
    glossary.exempt[check][language]?.includes(key) ?? false;

  for (const key of keys) {
    const flag = (problem: string) => problems.push(`${JSON.stringify(key)}: ${problem}`);
    const english = englishEntry(key);
    const entry = Object.hasOwn(catalogue, key) ? catalogue[key] : undefined;
    if (entry === undefined) {
      flag("missing");
      continue;
    }
    const englishTexts = textsOf(english);
    const englishMain = typeof english === "string" ? english : english.other;
    const wanted = new Set(englishTexts.flatMap((text) => [...placeholdersOf(text)]));

    if (typeof english === "string" && typeof entry !== "string") flag("a plural entry for a plain key");
    if (typeof english !== "string") {
      if (typeof entry === "string") flag("plural forms missing");
      else {
        if (!entry.other) flag('no "other" form');
        for (const form of categories)
          if (form !== "other" && form !== "many" && !(form in entry)) flag(`no "${form}" form`);
        for (const form of Object.keys(entry))
          if (!categories.has(form)) flag(`"${form}" is not a ${language} plural form`);
      }
    }

    for (const [form, text] of formsOf(entry)) {
      const where = form ? ` (${form})` : "";
      if (!text.trim()) {
        flag(`empty${where}`);
        continue;
      }
      const found = placeholdersOf(text);
      if (form) {
        // {count} may be left out of "one" where "one" means exactly 1 ("Une note").
        const mayDropCount = form === "one" && oneIsOnlyOne;
        const needed = new Set([...wanted].filter((name) => name !== "count" || !mayDropCount));
        if (![...needed].every((name) => found.has(name)) || ![...found].every((name) => wanted.has(name)))
          flag(`placeholders differ${where}: {${[...found].join("}, {")}} for {${[...needed].join("}, {")}}`);
      } else if (!same(found, wanted))
        flag(`placeholders differ: {${[...found].join("}, {")}} for {${[...wanted].join("}, {")}}`);
      if (tagsOf(text).join() !== tagsOf(englishMain).join())
        flag(`tags differ${where}: ${tagsOf(text).join(" ") || "none"} for ${tagsOf(englishMain).join(" ") || "none"}`);
      if (!same(literalBraces(text), literalBraces(englishMain))) flag(`“{{…}}” text differs${where}`);
      if (text.includes("...") && !exempt("ellipsis", key)) flag(`"..." instead of "…"${where}`);
      if (language === "fr" && !exempt("spacing", key)) for (const p of frenchSpacing(text)) flag(`${p}${where}`);
      if (!exempt("address", key)) for (const p of addressProblems(text, language, glossary)) flag(`${p}${where}`);
      if (key.startsWith(`menu${CONTEXT}`) && text.replace(/&&/g, "").includes("&"))
        flag("a menu text writes “&&” for “&”, or leaves it out (the menu strips a single “&”)");
      for (const p of glossaryProblems(key, text, language, glossary)) flag(`${p}${where}`);
      const counterpart =
        typeof english === "string" ? english : form === "one" ? (english.one ?? english.other) : english.other;
      if (text === counterpart && !mayStayEnglish(key, text, language, glossary))
        flag(`same as English${where} (translate it, or list the key in identical.${language} of glossary.json)`);
    }
    const fixed = glossary.fixed[key]?.[language];
    if (fixed !== undefined && entry !== fixed) flag(`the glossary fixes this as “${fixed}”`);
  }
  for (const key of Object.keys(catalogue))
    if (!known.has(key)) problems.push(`${JSON.stringify(key)}: no such key (renamed or removed)`);
  return problems;
}

/** A short text that grows a lot: a layout to look at, never a failure. */
export interface LongerText {
  key: string;
  english: string;
  text: string;
  ratio: number;
}

/** Texts of 25 characters or fewer in English that are more than 1.6 times as long translated, longest first. */
export function lengthReport(catalogue: LooseCatalogue, keys: readonly string[]): LongerText[] {
  const length = (text: string) => [...text].length;
  const found: LongerText[] = [];
  for (const key of keys) {
    const english = englishEntry(key);
    const entry = Object.hasOwn(catalogue, key) ? catalogue[key] : undefined;
    if (typeof english !== "string" || typeof entry !== "string" || length(english) > 25) continue;
    const ratio = length(entry) / length(english);
    if (ratio > 1.6) found.push({ key, english, text: entry, ratio: Math.round(ratio * 100) / 100 });
  }
  return found.sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key));
}

/** Problems of the glossary itself: patterns that don't compile, and exemptions or fixed texts for keys that don't exist. */
export function glossaryDataProblems(keys: readonly string[], glossary: Glossary = GLOSSARY): string[] {
  const problems: string[] = [];
  const known = new Set(keys);
  const languages = Object.keys(glossary.languages);
  const tryCompile = (where: string, pattern: Pattern) => {
    try {
      compile(pattern);
    } catch (error) {
      problems.push(`${where}: ${(error as Error).message}`);
    }
    // Only a leading or trailing * means "inside a word"; elsewhere it repeats the letter before it.
    const body = (typeof pattern === "string" ? pattern : pattern.match).replace(/^\*|\*$/g, "");
    if (/(?<!\\)\p{L}\*/u.test(body))
      problems.push(`${where}: a “*” inside “${body}” repeats the letter before it; write \\p{L}* for any letters`);
  };
  const keysExist = (where: string, names: readonly string[] | undefined) => {
    for (const key of names ?? []) if (!known.has(key)) problems.push(`${where}: no such key ${JSON.stringify(key)}`);
  };
  for (const term of glossary.terms) {
    tryCompile(`terms[${term.term}].en`, term.en);
    for (const language of languages) {
      const rule = term[language as "fr" | "de" | "it"];
      if (!rule) problems.push(`terms[${term.term}]: no ${language} rule`);
      for (const pattern of [...list(rule?.use), ...list(rule?.forbid)])
        tryCompile(`terms[${term.term}].${language}`, pattern);
      keysExist(`terms[${term.term}].exempt.${language}`, term.exempt?.[language]);
    }
  }
  for (const [language, rules] of Object.entries(glossary.address))
    for (const pattern of rules.forbid) tryCompile(`address.${language}`, pattern);
  for (const language of languages) {
    keysExist(`identical.${language}`, glossary.identical[language]);
    for (const check of ["address", "spacing", "ellipsis"] as const)
      keysExist(`exempt.${check}.${language}`, glossary.exempt[check][language]);
  }
  keysExist("fixed", Object.keys(glossary.fixed));
  return problems;
}
