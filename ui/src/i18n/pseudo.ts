// The pseudo-locale, for development builds only (`loader.ts` imports it behind `import.meta.env.DEV`,
// and the bundle check fails a production build that contains it). Every letter of the interface's
// text is accented and the text is bracketed and padded by a third, so text that bypasses `t()` stands
// out as plain English, and layouts get a taste of longer languages.

import type { Entry, Translate } from "./index";

const FROM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const TO = "àƀćđéƒĝĥíĵķĺɱńőƥɋŕšţűʋŵẋýžÀƁĆĐÉƑĜĤÍĴĶĹṀŃŐƤɊŔŠŢŰṼŴẊÝŽ";
const ACCENTED = new Map([...FROM].map((c, i) => [c, [...TO][i]]));

/** Placeholders, `{{…}}`, quoted braces and tags pass through unchanged. */
const UNTOUCHED = /(\{\{.*?\}\}|\{\w+\}|'[{}]'|<\/?\w+\/?>)/;

export function pseudoText(text: string): string {
  const body = text
    .split(UNTOUCHED)
    .map((part, i) => (i % 2 ? part : [...part].map((c) => ACCENTED.get(c) ?? c).join("")))
    .join("");
  const letters = text.replace(UNTOUCHED, "").replace(/[^A-Za-z]/g, "").length;
  return `⟦${body}${"·".repeat(Math.ceil(letters / 3))}⟧`;
}

const pseudoEntry = (entry: Entry): Entry =>
  typeof entry === "string"
    ? pseudoText(entry)
    : {
        ...Object.fromEntries(Object.entries(entry).map(([form, text]) => [form, pseudoText(text)])),
        other: pseudoText(entry.other),
      };

export const translate: Translate = (_key, english) => pseudoEntry(english);

/** Formatted numbers and dates are bracketed too: they come from Intl, in `en-US`. */
export const mark = (text: string) => `⟦${text}⟧`;
