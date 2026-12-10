// Fails the merged UI coverage gate when a source file with runtime code is in no coverage map: no
// unit test or instrumented journey loaded it, so the percentage silently left it out. Files whose
// compiled JavaScript holds nothing to measure (type-only modules, pure re-exports) are skipped. Known exceptions are
// listed in coverage-policy.json under `ui_unloaded_allowed`, each with a reason.
// Usage: node scripts/coverage-unloaded.mjs <ui-root> <coverage-final.json>
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = resolve(import.meta.dirname, '..');

/** Source files the merged gate measures: the same include/exclude as Vitest's coverage config. */
export function measuredSources(ui) {
  const out = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path);
    }
  };
  walk(join(ui, 'src'));
  return out.map(path => relative(ui, path).split(sep).join('/')).filter(path => path !== 'src/ipc/bindings.ts').sort();
}
/**
 * True when the file compiles to nothing Istanbul could measure: types and interfaces only, or only
 * re-exports (`export { X } from "./x"`). Uses the UI's own Vite transform.
 */
export async function runtimeFree(source, fileName) {
  const { transformWithOxc } = await import(pathToFileURL(createRequire(join(root, 'ui/package.json')).resolve('vite')).href);
  const { code } = await transformWithOxc(source, fileName, { lang: fileName.endsWith('.tsx') ? 'tsx' : 'ts' });
  return code
    .replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, '')
    .replace(/export\s*(\*|\{[^}]*\})(\s*from\s*(["'])[^"']*\3)?\s*;?/g, '')
    .trim() === '';
}
/** Measured runtime files missing from the maps and not allowed, and allowed entries now stale. */
export async function unloaded(ui, coveredPaths, allowed = {}) {
  const covered = new Set(coveredPaths.map(path => relative(ui, path).split(sep).join('/')));
  const missing = [];
  for (const path of measuredSources(ui)) {
    if (!covered.has(path) && !(await runtimeFree(readFileSync(join(ui, path), 'utf8'), path))) missing.push(path);
  }
  return {
    missing: missing.filter(path => !(path in allowed)),
    stale: Object.keys(allowed).filter(path => !missing.includes(path)).sort(),
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [ui, summary] = process.argv.slice(2).map(arg => resolve(arg));
  if (!ui || !summary) throw new Error('Usage: node scripts/coverage-unloaded.mjs <ui-root> <coverage-final.json>');
  const allowed = JSON.parse(readFileSync(join(root, 'coverage-policy.json'), 'utf8')).ui_unloaded_allowed ?? {};
  const { missing, stale } = await unloaded(ui, Object.keys(JSON.parse(readFileSync(summary, 'utf8'))), allowed);
  for (const path of missing) console.error(`Not loaded by any test, so not measured: ${path}`);
  for (const path of stale) console.error(`Listed in coverage-policy.json ui_unloaded_allowed but now loaded or gone: ${path}`);
  if (missing.length || stale.length) {
    console.error('Load each file from a unit test or journey, or (rarely, with a reason) list it under ui_unloaded_allowed.');
    process.exit(1);
  }
  console.log('Every UI source file with runtime code is in the coverage maps.');
}
