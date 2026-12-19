// A small cache of rendered drawings (Mermaid, Graphviz, embedded canvases): scrolling a note makes
// the editor rebuild its widgets, and a drawing whose source didn't change shouldn't be drawn again.

/** How many rendered drawings a cache keeps; the oldest unused one goes first. */
export const RENDER_CACHE_SIZE = 50;

/** Stores `value` in an insertion-ordered map used as a small LRU cache. */
export function cacheSet<V>(cache: Map<string, V>, key: string, value: V, max = RENDER_CACHE_SIZE) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > max) cache.delete(cache.keys().next().value!);
}

/** Reads an LRU entry, marking it as recently used. */
export function cacheGet<V>(cache: Map<string, V>, key: string, max = RENDER_CACHE_SIZE): V | undefined {
  const hit = cache.get(key);
  if (hit !== undefined) cacheSet(cache, key, hit, max);
  return hit;
}
