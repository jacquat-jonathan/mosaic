// The user's own stylesheet (Settings › Appearance › Custom CSS). It is applied as a constructed
// stylesheet, adopted last so it wins over the theme, after a filter removes anything that could make
// the page load something.
//
// The filter is a second layer. What actually stops remote loads is the Content-Security-Policy in
// src-tauri/tauri.conf.json (`default-src`, `img-src`, `font-src`, `style-src`): those directives must
// NOT be widened for this feature (customCss.test.ts fails if they are).

import { create } from "zustand";
import { t } from "./i18n";

/** Largest stylesheet kept, in UTF-8 bytes (200 KB). Longer text is refused, never cut. */
export const CUSTOM_CSS_MAX_BYTES = 200 * 1024;

export const cssBytes = (text: string) => new TextEncoder().encode(text).length;

export const fitsCustomCssCap = (text: string) => cssBytes(text) <= CUSTOM_CSS_MAX_BYTES;

/** Undoes CSS escapes (`\75 rl(` is `url(`), so an escaped function name can't slip past the check. */
function unescapeCss(text: string): string {
  return text.replace(
    /\\(?:([0-9a-fA-F]{1,6})\s?|([^\n]))/g,
    (_, hex: string | undefined, char: string | undefined) => {
      if (hex === undefined) return char ?? "";
      const code = Number.parseInt(hex, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
    },
  );
}

/**
 * Whether CSS text names something a browser could fetch: a `url()` or `src()` that is not a data:
 * URL, or an `image-set()` with a non-data: string. Deliberately broad: a false positive only drops a
 * declaration.
 */
export function requestsResource(cssText: string): boolean {
  const text = unescapeCss(cssText).toLowerCase();
  for (const match of text.matchAll(/(?:url|src)\(\s*(['"]?)\s*([^'")\s]*)/g)) {
    if (!match[2].startsWith("data:")) return true;
  }
  if (text.includes("image-set(")) {
    for (const match of text.matchAll(/(['"])\s*(.*?)\1/g)) {
      if (!match[2].startsWith("data:")) return true;
    }
  }
  return false;
}

/** Shorthands whose value can hide a url() behind `var()`: then their longhands read as empty. */
const IMAGE_SHORTHANDS = [
  "background",
  "border-image",
  "list-style",
  "mask",
  "mask-border",
  "-webkit-mask",
  "-webkit-mask-box-image",
  "-webkit-border-image",
];

/** Removes declarations that request something; returns how many went. */
function cleanDeclarations(style: CSSStyleDeclaration): number {
  let removed = 0;
  const names = Array.from({ length: style.length }, (_, i) => style.item(i));
  for (const name of names) {
    if (requestsResource(style.getPropertyValue(name))) {
      style.removeProperty(name);
      removed++;
    }
  }
  for (const name of IMAGE_SHORTHANDS) {
    if (requestsResource(style.getPropertyValue(name))) {
      style.removeProperty(name);
      removed++;
    }
  }
  // Anything still left (a form this code doesn't know) empties the whole block: fail closed.
  if (requestsResource(style.cssText)) {
    removed += Math.max(style.length, 1);
    style.cssText = "";
  }
  return removed;
}

type AnyRule = CSSRule & {
  style?: CSSStyleDeclaration;
  cssRules?: CSSRuleList;
  deleteRule?(index: number): void;
};

const IMPORT_RULE = 3;
const KEYFRAMES_RULE = 7;

/**
 * Walks `rules` and the rules nested in them (@media, @supports, @layer, @container, @font-face,
 * @keyframes, CSS nesting…). `remove` deletes the rule at an index, where the parent allows it.
 */
function cleanRules(rules: CSSRuleList, remove: ((index: number) => void) | null): number {
  let removed = 0;
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i] as AnyRule;
    if (rule.type === IMPORT_RULE) {
      // replaceSync already drops @import; should one ever get through, it goes.
      remove?.(i);
      removed++;
      continue;
    }
    if (rule.style) removed += cleanDeclarations(rule.style);
    if (rule.cssRules) {
      // @keyframes' deleteRule takes a key, not an index: its children only ever lose declarations.
      const canRemove = typeof rule.deleteRule === "function" && rule.type !== KEYFRAMES_RULE;
      removed += cleanRules(rule.cssRules, canRemove ? (index) => rule.deleteRule?.(index) : null);
    }
    // A rule with neither (@property, @counter-style, @namespace…) goes whole if it names a URL.
    if (!rule.style && !rule.cssRules && requestsResource(rule.cssText) && remove) {
      remove(i);
      removed++;
    }
  }
  return removed;
}

/** Removes every declaration or rule in `sheet` that could make a request; returns how many. */
export function filterSheet(sheet: CSSStyleSheet): number {
  return cleanRules(sheet.cssRules, (index) => sheet.deleteRule(index));
}

const serialize = (sheet: CSSStyleSheet) => Array.from(sheet.cssRules, (rule) => rule.cssText).join("\n");

export interface CustomCssStatus {
  /** Rules or declarations the filter removed from the applied sheet. */
  removed: number;
  /** Why the sheet isn't applied; null when it is (or when custom CSS is off). */
  error: string | null;
}

/** What happened the last time the stylesheet was applied, for Settings to show. */
export const useCustomCssStatus = create<CustomCssStatus>(() => ({ removed: 0, error: null }));

let current: CSSStyleSheet | null = null;
let applied: string | null = null;

function adopt(doc: Document, sheet: CSSStyleSheet | null) {
  const others = doc.adoptedStyleSheets.filter((s) => s !== current);
  // Last, so it wins over the theme and every other sheet.
  doc.adoptedStyleSheets = sheet ? [...others, sheet] : others;
  current = sheet;
}

/**
 * Applies `text` as the custom stylesheet (an empty string removes it). Never throws: a sheet that
 * can't be applied is left off, and the reason goes to `useCustomCssStatus`.
 */
export function applyCustomCss(text: string, doc: Document = document): CustomCssStatus {
  if (text === applied) return useCustomCssStatus.getState();
  applied = text;
  let status: CustomCssStatus;
  try {
    if (!text.trim()) {
      adopt(doc, null);
      status = { removed: 0, error: null };
    } else if (!fitsCustomCssCap(text)) {
      adopt(doc, null);
      status = {
        removed: 0,
        error: t("Custom CSS is longer than {size} KB, so it isn't applied.", { size: CUSTOM_CSS_MAX_BYTES / 1024 }),
      };
    } else {
      const View = doc.defaultView;
      if (!View?.CSSStyleSheet || !("adoptedStyleSheets" in doc))
        throw new Error("this version of macOS can't apply it.");
      const sheet = new View.CSSStyleSheet();
      // replaceSync ignores @import: an imported sheet is never fetched.
      sheet.replaceSync(text);
      const removed = filterSheet(sheet);
      // Whatever the walk couldn't remove keeps the whole sheet off: fail closed.
      if (requestsResource(serialize(sheet))) throw new Error("part of it could load a remote file.");
      adopt(doc, sheet);
      status = { removed, error: null };
    }
  } catch (e) {
    try {
      adopt(doc, null);
    } catch {
      /* Nothing was adopted. */
    }
    status = {
      removed: 0,
      error: t("Custom CSS isn't applied: {error}", { error: e instanceof Error ? e.message : String(e) }),
    };
  }
  useCustomCssStatus.setState(status);
  return status;
}

/** Forgets what was applied (tests use a fresh document each time). */
export function resetCustomCss() {
  current = null;
  applied = null;
  useCustomCssStatus.setState({ removed: 0, error: null });
}
