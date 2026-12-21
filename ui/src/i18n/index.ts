// The interface's words. English text is the key: English needs no catalogue, and a key reads as
// what the person sees. Another language is a lazily loaded module (`loader.ts`) that the window
// installs before its first render; changing the language reloads every window (`apply.ts`).
//
//   t("Close tab")                                   plain text
//   t("Couldn't copy {name}", { name })              values: interpolated only when given
//   tn(count, "{count} note", "{count} notes")       plurals, by Intl.PluralRules
//   tc("menu", "New Note")                           the same English in another context
//   tnc("count in a replace message", n, "{count} note", "{count} notes")   a plural in a context
//   tx("Press <key/> to <b>search</b>", { key: () => <kbd/>, b: (text) => <b>{text}</b> })
//   msg("New note") / msgc("menu", "New Note")       module-level labels, shown later with t()
//
// `ui/scripts/i18n-extract.mjs` collects the literal arguments of these seven functions into
// `keys.ts` (types only) and `ui/i18n-locations.json`; `hardcoded.test.ts` keeps text out of the
// interface that bypasses them. Whole sentences only: never join translated pieces.

import { createElement, Fragment, type ReactNode } from "react";
import type { PluralKey, TextKey } from "./keys";

/** A label defined at module level with `msg`/`msgc`: extracted where it was written, shown with `t`. */
export type MessageKey = string & { readonly __msg: true };

/**
 * A branded `MessageKey`, or a literal that `keys.ts` holds. Anything else is a type error: a plain
 * `string`, and a literal the extractor did not collect (`const label = "Save"; t(label)` when no
 * call writes "Save" itself), which no catalogue could translate. Run `pnpm --dir ui i18n:extract`
 * after adding text.
 */
export type Key<K extends string> = K extends MessageKey ? K : K extends TextKey ? K : NotExtracted<K>;
/** In context: `context\u0004text` must be a key. */
export type ContextKey<C extends string, K extends string> = `${C}${typeof CONTEXT}${K}` extends TextKey
  ? K
  : NotExtracted<K>;
/** A plural: `one\u0005other` must be a key. */
export type PluralOther<O extends string, P extends string> = `${O}${typeof PLURAL}${P}` extends PluralKey
  ? P
  : NotExtracted<P>;
/** A plural in context: `context\u0004one\u0005other` must be a key. */
export type ContextPluralOther<
  C extends string,
  O extends string,
  P extends string,
> = `${C}${typeof CONTEXT}${O}${typeof PLURAL}${P}` extends PluralKey ? P : NotExtracted<P>;
/** What tsc names for text that keys.ts lacks. */
type NotExtracted<K extends string> = { readonly "not in keys.ts: run i18n:extract": K };

/** Placeholder values; each is written as a template literal would write it (`String(value)`). */
export type Values = Readonly<Record<string, string | number | null | undefined>>;

/** A plural entry; a category the language has but the entry lacks falls back to `other`. */
export interface PluralEntry {
  zero?: string;
  one?: string;
  two?: string;
  few?: string;
  many?: string;
  other: string;
}
export type Entry = string | PluralEntry;

/** What a loaded language does to the English of one key: its translation, or undefined for English. */
export type Translate = (key: string, english: Entry) => Entry | undefined;

/** Separates a context from its text in a key (`tc`, `msgc`), as gettext does. */
export const CONTEXT = "\u0004";
/** Separates the singular from the plural in a plural key. */
export const PLURAL = "\u0005";

interface Active {
  /** The language whose text is shown (`en` until another loads). */
  language: string;
  /** The locale for numbers and dates; undefined keeps each call's own English arguments. */
  locale: string | undefined;
  translate: Translate | null;
  /** Wraps formatted output (pseudo-locale only), so unbracketed English stands out. */
  mark: ((text: string) => string) | null;
}

const active: Active = { language: "en", locale: undefined, translate: null, mark: null };

/** Installs a language before the first render. Only `loader.ts` and tests call this. */
export function install(next: Partial<Active> & { language: string }) {
  active.language = next.language;
  active.locale = next.locale;
  active.translate = next.translate ?? null;
  active.mark = next.mark ?? null;
}

export const activeLanguage = () => active.language;
export const activeLocale = () => active.locale;
export const activeMark = () => active.mark;

/** A key's English text, without its context: what a search also matches besides the translation. */
export const englishOf = (key: string) => key.slice(key.indexOf(CONTEXT) + 1);

/** A key's entry in the active language, or English when the language lacks it or left it empty. */
function lookup(key: string, english: Entry): { entry: Entry; fromEnglish: boolean } {
  const found = active.translate?.(key, english);
  if (found === undefined || found === "" || (typeof found === "object" && !found.other))
    return { entry: english, fromEnglish: true };
  return { entry: found, fromEnglish: false };
}

/** The template of a plain or context key, its placeholders and tags not yet filled. */
function template(key: string): string {
  const { entry } = lookup(key, englishOf(key));
  return typeof entry === "string" ? entry : entry.other;
}

/**
 * Fills `{name}` with `values.name`. Only called when values are given, so text such as "Use {{date}}"
 * shown without values is never touched; `{{` and `}}` are never placeholders, and `'{'` / `'}'`
 * write a literal brace (ICU's quoting). Other apostrophes are ordinary text.
 */
export function interpolate(text: string, values: Values): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'" && (text[i + 1] === "{" || text[i + 1] === "}") && text[i + 2] === "'") {
      out += text[i + 1];
      i += 2;
    } else if (c === "{" && text[i + 1] === "{") {
      const end = text.indexOf("}}", i + 2);
      const stop = end < 0 ? text.length : end + 2;
      out += text.slice(i, stop);
      i = stop - 1;
    } else if (c === "{") {
      const end = text.indexOf("}", i + 1);
      const name = end < 0 ? "" : text.slice(i + 1, end);
      if (/^\w+$/.test(name) && Object.hasOwn(values, name)) {
        const value = values[name];
        // A missing value writes "undefined" or "null" into the sentence; English keeps doing so.
        if (import.meta.env.DEV && value == null) console.warn(`i18n: {${name}} is ${value} in “${text}”`);
        out += String(value);
        i = end;
      } else out += c;
    } else out += c;
  }
  return out;
}

const finish = (text: string, values?: Values) => (values ? interpolate(text, values) : text);

/** The text of a key, in the interface's language. */
export function t<K extends string>(key: Key<K>, values?: Values): string {
  return finish(template(key as string), values);
}

/** The text of `text` in `context` (a menu, a verb against a noun): `tc("menu", "New Note")`. */
export function tc<C extends string, K extends string>(context: C, text: ContextKey<C, K>, values?: Values): string {
  return finish(template(`${context}${CONTEXT}${text as string}`), values);
}

const rules = new Map<string, Intl.PluralRules>();
function category(count: number, language: string): Intl.LDMLPluralRule {
  let rule = rules.get(language);
  if (!rule) rules.set(language, (rule = new Intl.PluralRules(language)));
  return rule.select(count);
}

/** A count's text: `tn(n, "{count} note", "{count} notes")`. `{count}` is the number as given. */
export function tn<O extends string, P extends string>(
  count: number,
  one: O,
  other: PluralOther<O, P>,
  values?: Values,
): string {
  return plural(`${one}${PLURAL}${other as string}`, count, one, other as string, values);
}

/**
 * A count's text in a context, for the same English used in another sentence or next to another
 * noun: `tnc("count in a replace message", n, "{count} note", "{count} notes")`. Without one, every place
 * that uses the same plural shares one translation, and a translator note can describe only one.
 */
export function tnc<C extends string, O extends string, P extends string>(
  context: C,
  count: number,
  one: O,
  other: ContextPluralOther<C, O, P>,
  values?: Values,
): string {
  return plural(`${context}${CONTEXT}${one}${PLURAL}${other as string}`, count, one, other as string, values);
}

function plural(key: string, count: number, one: string, other: string, values?: Values): string {
  const { entry, fromEnglish } = lookup(key, { one, other });
  const forms: PluralEntry = typeof entry === "string" ? { other: entry } : entry;
  // English text follows English plural rules, whatever the language (French would make "0 note").
  const language = fromEnglish || active.language === "pseudo" ? "en" : active.language;
  const text = forms[category(count, language)] || forms.other;
  return interpolate(text, { count, ...values });
}

/** A module-level label, extracted here and shown later with `t(label)`. */
export function msg<K extends string>(text: Key<K>): MessageKey {
  return text as unknown as MessageKey;
}

/** A module-level label in a context, shown later with `t(label)`. */
export function msgc<C extends string, K extends string>(context: C, text: ContextKey<C, K>): MessageKey {
  return `${context}${CONTEXT}${text as string}` as MessageKey;
}

/** Renders a tag: `<name>text</name>` gets its text, `<name/>` gets an empty string. */
export type Renderers = Readonly<Record<string, (text: string) => ReactNode>>;

const TAG = /<(\w+)\/>|<(\w+)>([^<]*)<\/\2>/g;

/** The tags of a text, in order (self-closing ones as `name/`). Used by the catalogue checks too. */
export function tagsOf(text: string): string[] {
  return [...text.matchAll(TAG)].map((m) => (m[1] ? `${m[1]}/` : (m[2] as string)));
}

/**
 * Rich text: `tx("Read the <link>vault guide</link> first", { link: (text) => <a…>{text}</a> })`.
 * Tags wrap translatable text, don't nest, and each must have its renderer (and each renderer its
 * tag): a mismatch throws in development and in tests.
 */
export function tx<K extends string>(key: Key<K>, renderers: Renderers, values?: Values): ReactNode {
  const source = template(key as string);
  if (import.meta.env.DEV) {
    const used = new Set(tagsOf(englishOf(key as string)).map((name) => name.replace(/\/$/, "")));
    const given = Object.keys(renderers);
    if (given.length !== used.size || given.some((name) => !used.has(name)))
      throw new Error(
        `tx("${key as string}"): tags ${[...used].join(", ") || "none"} but renderers ${given.join(", ") || "none"}`,
      );
  }
  // The tags are read from the template before any value is filled in: a value is never markup, so
  // "Inbox <-> Board" or "<b>x</b>" in a title shows as written.
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of source.matchAll(TAG)) {
    if (m.index > at) out.push(finish(source.slice(at, m.index), values));
    const name = (m[1] ?? m[2]) as string;
    const render = renderers[name];
    out.push(
      createElement(Fragment, { key: out.length }, render ? render(finish(m[3] ?? "", values)) : finish(m[0], values)),
    );
    at = m.index + m[0].length;
  }
  if (at < source.length) out.push(finish(source.slice(at), values));
  return out.length === 1 && typeof out[0] === "string" ? out[0] : out;
}
