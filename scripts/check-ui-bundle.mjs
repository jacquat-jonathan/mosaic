// Fails the production UI build when its JavaScript uses regex lookbehind, `(?<=` or `(?<!`, that may
// run unguarded. Mosaic declares macOS 12.0; WKWebView there (and up to macOS 13.2) has no lookbehind,
// and a regex the engine rejects throws where it is evaluated: at module level that blanks the window.
// Source maps attribute each occurrence: Mosaic's own code never passes; third-party code passes only
// for the exact patterns listed in ALLOWANCES below. Anything that can't be attributed fails.
// It also fails when what the window loads before it can show anything (the entry script, the chunks
// it imports statically, and the stylesheets) outgrows ENTRY_BUDGET.
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Third-party lookbehind the bundle may keep, by npm package. Each pattern is the generated text that
 * starts at the `(?<`; minified output is fixed by the lockfile, so a dependency update that changes
 * these fails the build until the new code is reviewed and the list updated.
 */
export const ALLOWANCES = [
  {
    // Feature-detects lookbehind in a try/catch and picks lookbehind-free rules when unsupported.
    // 18.4.1 added the autolink protocol guard `(?<![a-zA-Z])`, chosen behind the same check.
    package: 'marked',
    patterns: ['(?<=1)(?<!1)', '(?<!1)`', '(?<!`)()', '(?<![^\\\\s*_~(])www', '(?<![a-zA-Z])'],
  },
  {
    // Built inside try/catch blocks with lookbehind-free fallbacks (flow scalars, block scalar ends).
    package: 'yaml',
    patterns: ['(?<![ \t])[ \t]+$', '(?<!\n))\n+(?!\n|$)'],
  },
  {
    // NOT feature-detected. Excalidraw's text-wrapping regex builder compiles these on first text wrap
    // in a drawing (lazily loaded chunk), not at startup. Before macOS 13.3 wrapping text in a drawing
    // can throw; startup and notes are unaffected. Allowed because it can't be fixed here; reported.
    package: '@excalidraw/excalidraw',
    patterns: ['(?<=[${t}])', '(?<![${t}])'],
  },
  {
    // Not executed as regexes here: an error message and elk's translation of Java regex syntax for
    // user-supplied patterns, which Mosaic's layouts never pass. Lazily loaded with ELK layouts.
    package: 'elkjs',
    patterns: ["(?<!' is expected", '(?<=`+', '(?<!`+'],
  },
];

const LOOKBEHIND = /\(\?<[=!]/g;
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes source map `mappings` to, per generated line, [column, source index or -1] segments. */
export function decodeMappings(mappings) {
  const lines = [];
  let source = 0;
  const state = [0, 0, 0, 0];
  for (const line of mappings.split(';')) {
    const segments = [];
    let column = 0;
    for (const segment of line.split(',')) {
      if (!segment) continue;
      const values = [];
      let value = 0, shift = 0;
      for (const char of segment) {
        const digit = BASE64.indexOf(char);
        if (digit < 0) throw new Error(`Malformed source map segment: ${segment}`);
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else { values.push(value & 1 ? -(value >>> 1) : value >>> 1); value = 0; shift = 0; }
      }
      column += values[0];
      if (values.length >= 4) {
        for (let i = 1; i < 4; i++) state[i] += values[i];
        source = state[1];
        segments.push([column, source]);
      } else segments.push([column, -1]);
    }
    lines.push(segments);
  }
  return lines;
}

/** The npm package a source path comes from, or undefined for Mosaic's own (or unknown) code. */
export function packageOf(source) {
  const at = source.lastIndexOf('node_modules/');
  if (at < 0) return undefined;
  const parts = source.slice(at + 'node_modules/'.length).split('/');
  return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
}

function scripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return scripts(path);
    return /\.(?:m?js|html)$/.test(entry.name) ? [path] : [];
  });
}

/** Returns every lookbehind occurrence in `dist` that the allowances do not cover. */
export function findLookbehind(dist, allowances = ALLOWANCES) {
  const problems = [];
  for (const file of scripts(dist).sort()) {
    const code = readFileSync(file, 'utf8');
    const offsets = [...code.matchAll(LOOKBEHIND)].map(m => m.index);
    if (!offsets.length) continue;
    let map;
    try { map = JSON.parse(readFileSync(`${file}.map`, 'utf8')); } catch { map = undefined; }
    const lines = map ? decodeMappings(map.mappings) : [];
    const starts = [0];
    for (let i = code.indexOf('\n'); i >= 0; i = code.indexOf('\n', i + 1)) starts.push(i + 1);
    for (const offset of offsets) {
      let line = starts.length - 1;
      while (starts[line] > offset) line--;
      const column = offset - starts[line];
      const segment = (lines[line] ?? []).filter(([col]) => col <= column).at(-1);
      const source = segment && segment[1] >= 0 ? map.sources[segment[1]] : undefined;
      const pkg = source === undefined ? undefined : packageOf(source);
      const text = code.slice(offset, offset + 60);
      const allowed = pkg && allowances.some(a => a.package === pkg && a.patterns.some(p => text.startsWith(p)));
      if (!allowed) {
        const from = source === undefined ? 'unattributed (no source map entry)' : pkg ? `package ${pkg}` : `Mosaic source ${source}`;
        problems.push({ file: relative(dist, file), line: line + 1, column: column + 1, from, text });
      }
    }
  }
  return problems;
}

/** Source files only development and test builds may contain: the in-memory mock backend and the
 *  pseudo-locale (ui/src/i18n/loader.ts loads it only when `import.meta.env.DEV`). */
export const DEV_ONLY_SOURCE = /(^|\/)src\/(ipc\/mock(\.ts|\/)|i18n\/pseudo\.ts$)/;
/** The mock vault's path: production code has no reason to hold it. */
export const DEV_ONLY_TEXT = '/mock/vault';

/**
 * Returns every chunk in `dist` built from the in-memory mock (by its source map) or holding the mock
 * vault's path. ui/src/ipc/api.ts loads the mock only when `import.meta.env.DEV`, so a production
 * build must contain none of it: shipped, it could stand in for a person's files.
 */
export function findDevOnlyCode(dist) {
  const problems = [];
  for (const file of scripts(dist).sort()) {
    const name = relative(dist, file);
    if (readFileSync(file, 'utf8').includes(DEV_ONLY_TEXT)) problems.push({ file: name, why: `contains "${DEV_ONLY_TEXT}"` });
    let map;
    try { map = JSON.parse(readFileSync(`${file}.map`, 'utf8')); } catch { continue; }
    for (const source of map.sources ?? []) if (DEV_ONLY_SOURCE.test(source)) problems.push({ file: name, why: `built from ${source}` });
  }
  return problems;
}

/**
 * The most bytes `index.html` may load up front: its module script with the chunks that script
 * imports statically (Vite lists them as modulepreload links), and its stylesheets. The webview
 * parses and runs all of it at every launch before the window shows anything, so this is a
 * ratchet: lower it when code moves into lazily loaded chunks, and raise it only on purpose, in
 * the change that needs it, saying why. Measured at 2,186,896 (JS) and 201,763 (CSS) bytes.
 */
export const ENTRY_BUDGET = { js: 2_260_000, css: 210_000 };

/**
 * What `dist/index.html` loads before the app can render: `{ files: [{ path, kind, bytes }], js, css }`.
 * Lazily imported chunks are not referenced from the page, so they are not counted.
 */
export function entryAssets(dist) {
  let html;
  try { html = readFileSync(join(dist, 'index.html'), 'utf8'); } catch { throw new Error(`${dist} has no index.html: not a UI bundle`); }
  const attribute = (tag, name) => tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find(v => v !== undefined);
  const files = [];
  const add = (reference, kind) => {
    const path = resolve(dist, `.${reference.startsWith('/') ? '' : '/'}${reference.split(/[?#]/)[0]}`);
    const inside = relative(dist, path);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`index.html loads ${reference}, which is outside the bundle`);
    let bytes;
    try { bytes = statSync(path).size; } catch { throw new Error(`index.html loads ${reference}, which the bundle does not contain`); }
    if (!files.some(f => f.path === inside)) files.push({ path: inside, kind, bytes });
  };
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = attribute(tag, 'src');
    if (src) add(src, 'js');
  }
  for (const [tag] of html.matchAll(/<link\b[^>]*>/gi)) {
    const rel = (attribute(tag, 'rel') ?? '').toLowerCase().split(/\s+/), href = attribute(tag, 'href');
    if (!href) continue;
    if (rel.includes('modulepreload')) add(href, 'js');
    else if (rel.includes('stylesheet')) add(href, 'css');
  }
  const total = kind => files.filter(f => f.kind === kind).reduce((sum, f) => sum + f.bytes, 0);
  return { files, js: total('js'), css: total('css') };
}

/** Returns what of the entry (see `entryAssets`) is over `budget`, largest files first. */
export function checkEntryBudget(dist, budget = ENTRY_BUDGET) {
  const entry = entryAssets(dist);
  if (!entry.js) throw new Error('index.html loads no script: the entry size cannot be checked');
  const problems = [];
  for (const kind of ['js', 'css']) {
    if (entry[kind] <= budget[kind]) continue;
    const files = entry.files.filter(f => f.kind === kind).sort((a, b) => b.bytes - a.bytes);
    problems.push({ kind, bytes: entry[kind], budget: budget[kind], files });
  }
  return { entry, problems };
}

/**
 * Source files the entry must never contain, by what a source map calls them: views fetched on
 * first use whose small shared modules always-loaded code may import. Settings › Calendar accounts
 * is one: the Calendar view imports its wording and its commands (`calendarAccounts/words.ts`,
 * `ipc/calendarSync.ts`), and one more static import from there would bring the whole section,
 * with its stylesheet, into every launch while still fitting the byte budget above.
 */
export const LAZY_ONLY_SOURCE = /(^|\/)src\/views\/calendarAccounts\/[^/]+\.tsx$/;

/** Returns the entry scripts (see `entryAssets`) built from a source that must load lazily. */
export function findEagerCode(dist, pattern = LAZY_ONLY_SOURCE) {
  const problems = [];
  for (const file of entryAssets(dist).files.filter(f => f.kind === 'js')) {
    let map;
    try { map = JSON.parse(readFileSync(join(dist, `${file.path}.map`), 'utf8')); } catch { continue; }
    for (const source of map.sources ?? []) if (pattern.test(source)) problems.push({ file: file.path, why: `built from ${source}` });
  }
  return problems;
}

/**
 * Moves every source map out of `dist` into `target` (emptied first), keeping relative paths. The
 * app embeds all of `dist`, and its maps were about a fifth of each download yet unusable without
 * devtools; the build emits them only for the check above and for debugging from `target`.
 */
export function moveMaps(dist, target) {
  const rel = relative(dist, target);
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) throw new Error('Source maps must move outside the bundle');
  rmSync(target, { recursive: true, force: true });
  let moved = 0;
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.map')) {
        const destination = join(target, relative(dist, path));
        mkdirSync(dirname(destination), { recursive: true });
        renameSync(path, destination);
        moved++;
      }
    }
  };
  walk(dist);
  return moved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), at = args.indexOf('--move-maps');
  const maps = at >= 0 ? args.splice(at, 2)[1] : undefined;
  const dist = args[0];
  if (!dist || args.length > 1 || (at >= 0 && !maps)) throw new Error('Usage: node scripts/check-ui-bundle.mjs <ui-dist-directory> [--move-maps <directory>]');
  const problems = findLookbehind(resolve(dist));
  if (problems.length) {
    console.error('Regex lookbehind in the UI bundle. macOS 12.0 to 13.2 WebKit rejects it; rewrite it without lookbehind,');
    console.error(`or, for third-party code that only uses it behind a feature check, add it to ALLOWANCES in ${relative(process.cwd(), join(dirname(new URL(import.meta.url).pathname), 'check-ui-bundle.mjs'))}:`);
    for (const p of problems) console.error(`  ${p.file}:${p.line}:${p.column} (${p.from}): ${JSON.stringify(p.text)}`);
    process.exit(1);
  }
  console.log('UI bundle: no unguarded regex lookbehind.');
  const devOnly = findDevOnlyCode(resolve(dist));
  if (devOnly.length) {
    console.error('Development-only code in the production UI bundle. Load it only when import.meta.env.DEV:');
    for (const p of devOnly) console.error(`  ${p.file}: ${p.why}`);
    process.exit(1);
  }
  console.log('UI bundle: no in-memory mock.');
  const { entry, problems: tooBig } = checkEntryBudget(resolve(dist));
  if (tooBig.length) {
    console.error('The UI entry is over its size budget: the window loads all of this before it shows anything.');
    console.error('Load the new code lazily (a dynamic import), or raise ENTRY_BUDGET in scripts/check-ui-bundle.mjs on purpose:');
    for (const p of tooBig) {
      console.error(`  ${p.kind.toUpperCase()}: ${p.bytes} bytes, budget ${p.budget}`);
      for (const f of p.files) console.error(`    ${f.path}: ${f.bytes}`);
    }
    process.exit(1);
  }
  const eager = findEagerCode(resolve(dist));
  if (eager.length) {
    console.error('The UI entry contains a view that must be fetched on first use. Import it with a dynamic import:');
    for (const p of eager) console.error(`  ${p.file}: ${p.why}`);
    process.exit(1);
  }
  console.log(`UI bundle: entry is ${entry.js} bytes of JS (budget ${ENTRY_BUDGET.js}) and ${entry.css} of CSS (budget ${ENTRY_BUDGET.css}).`);
  if (maps) console.log(`Moved ${moveMaps(resolve(dist), resolve(maps))} source maps out of the bundle to ${maps}.`);
}
