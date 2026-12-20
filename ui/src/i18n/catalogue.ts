// The shape of a language's catalogue: every key of `keys.ts`, plurals with their forms. A catalogue
// is written `export default { … } satisfies Catalogue`, so a missing or stale key fails `tsc`.

import type { Entry, PluralEntry, Translate } from "./index";
import type { PluralKey, TextKey } from "./keys";

export type Catalogue = { readonly [K in TextKey]: string } & { readonly [K in PluralKey]: PluralEntry };

/** A language module's `translate`: the catalogue's entry for a key, or undefined (English shows). */
export const translator =
  (catalogue: Readonly<Record<string, Entry>>): Translate =>
  (key) =>
    Object.hasOwn(catalogue, key) ? catalogue[key] : undefined;
