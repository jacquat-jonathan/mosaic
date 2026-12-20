// Numbers, dates and lists in the interface's language. In English every function passes exactly the
// locale argument its call site passed before languages existed (`undefined`, `[]` or "en-US"), so
// English output is byte-identical on any Mac; other languages use `<language>-<region>`.

import { activeLocale, activeMark } from "./index";

type Locales = string | string[] | undefined;

const locale = (english: Locales): Locales => activeLocale() ?? english;
const marked = (text: string) => activeMark()?.(text) ?? text;

export function number(value: number, options?: Intl.NumberFormatOptions, english?: Locales): string {
  return marked(value.toLocaleString(locale(english), options));
}

export function date(value: Date, options?: Intl.DateTimeFormatOptions, english?: Locales): string {
  return marked(value.toLocaleDateString(locale(english), options));
}

export function time(value: Date, options?: Intl.DateTimeFormatOptions, english?: Locales): string {
  return marked(value.toLocaleTimeString(locale(english), options));
}

export function dateTime(value: Date, options?: Intl.DateTimeFormatOptions, english?: Locales): string {
  return marked(value.toLocaleString(locale(english), options));
}

/** "in 3 days", "2 hours ago". */
export function relative(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: Intl.RelativeTimeFormatOptions,
  english?: Locales,
): string {
  return marked(new Intl.RelativeTimeFormat(locale(english), options).format(value, unit));
}

/** "a, b and c" (or "or"). */
export function list(items: readonly string[], options?: Intl.ListFormatOptions, english?: Locales): string {
  return marked(new Intl.ListFormat(locale(english), options).format(items));
}

/** A month's name, 0 = January. */
export function monthName(month: number, style: "long" | "short" | "narrow" = "long", english?: Locales): string {
  return marked(new Date(2024, month, 1).toLocaleDateString(locale(english), { month: style }));
}

/** A weekday's name, 0 = Sunday. */
export function weekdayName(day: number, style: "long" | "short" | "narrow" = "long", english?: Locales): string {
  // 7 January 2024 was a Sunday.
  return marked(new Date(2024, 0, 7 + day).toLocaleDateString(locale(english), { weekday: style }));
}
