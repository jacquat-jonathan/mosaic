// Guards for the UI's stylesheets. `ui/src/styles.css` is a barrel of `@import` lines, inlined by Vite
// in order, so its order is the cascade order of the global rules. A rule placed in the barrel would
// silently drop every import after it, and a file imported both from the barrel and from a module would
// be bundled twice and move in the cascade.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';

const ui = resolve(import.meta.dirname, '../../ui');
const src = join(ui, 'src');
const rel = (file) => relative(ui, file).split('\\').join('/');

function files(dir, keep) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(path, keep);
    return keep(entry.name) ? [path] : [];
  });
}

/** Strips CSS comments, keeping line breaks so positions stay readable. */
const uncomment = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));

const barrelPath = join(src, 'styles.css');
const barrelImports = () =>
  [...uncomment(readFileSync(barrelPath, 'utf8')).matchAll(/@import\s+"([^"]+)";/g)].map((m) => resolve(src, m[1]));

test('styles.css holds only @import lines and comments', () => {
  const lines = uncomment(readFileSync(barrelPath, 'utf8')).split('\n');
  const other = lines.map((line, k) => [k + 1, line.trim()]).filter(([, line]) => line && !/^@import\s+"\.\/[^"]+\.css";$/.test(line));
  assert.deepEqual(other, [], 'ui/src/styles.css may hold only @import "./….css"; lines and comments: put rules in the imported files');
});

test('styles.css imports each file once, and each exists', () => {
  const imports = barrelImports();
  const seen = new Set();
  for (const file of imports) {
    assert.ok(!seen.has(file), `ui/src/styles.css imports ${rel(file)} twice`);
    seen.add(file);
    assert.ok(existsSync(file), `ui/src/styles.css imports ${rel(file)}, which does not exist`);
  }
  assert.ok(imports.length > 0);
});

test('files in the barrel hold no @import and no relative url()', () => {
  for (const file of barrelImports()) {
    const css = uncomment(readFileSync(file, 'utf8'));
    assert.ok(!/@import\b/.test(css), `${rel(file)} is imported by styles.css and must not @import (it would load out of order)`);
    const urls = [...css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)].map((m) => m[2]).filter((u) => !/^(data:|https?:|#|\/)/.test(u));
    assert.deepEqual(urls, [], `${rel(file)} is inlined into styles.css, where a relative url() would point elsewhere`);
  }
});

/**
 * Every place a stylesheet can be loaded from: static imports (with or without a `?suffix`), dynamic
 * `import()`, CSS `@import` and `<link href>`, in the UI's sources, its E2E tests, its HTML pages and
 * its Vite configs. Returns `Map<css file, importing files>`.
 */
function stylesheetImporters() {
  const importers = new Map();
  const scanned = [
    ...files(src, (n) => /\.(tsx?|css)$/.test(n)),
    ...files(join(ui, 'e2e'), (n) => /\.tsx?$/.test(n)),
    ...readdirSync(ui).filter((n) => /\.(ts|html)$/.test(n)).map((n) => join(ui, n)),
  ];
  const patterns = [
    /\bimport\s+(?:[\w*{}\s,]+\s+from\s+)?["']([^"']+\.css)(?:\?[\w&=]*)?["']/g,
    /\bimport\(\s*["']([^"']+\.css)(?:\?[\w&=]*)?["']\s*\)/g,
    /@import\s+(?:url\()?["']([^"']+\.css)["']/g,
    /<link[^>]+href=["']([^"']+\.css)["']/g,
  ];
  for (const file of scanned) {
    const text = readFileSync(file, 'utf8');
    for (const pattern of patterns)
      for (const m of text.matchAll(pattern)) {
        const target = m[1].startsWith('/') ? join(ui, m[1]) : resolve(dirname(file), m[1]);
        if (!importers.has(target)) importers.set(target, []);
        importers.get(target).push(file);
      }
  }
  return importers;
}

test('a file in the barrel is not imported from anywhere else', () => {
  const importers = stylesheetImporters();
  for (const file of barrelImports()) {
    const others = (importers.get(file) ?? []).filter((f) => f !== barrelPath).map(rel);
    assert.deepEqual(others, [], `${rel(file)} is in ui/src/styles.css and also imported by ${others.join(', ')}: it would load twice`);
  }
});

test('every stylesheet under ui/src is imported by something', () => {
  const importers = stylesheetImporters();
  const orphans = files(src, (n) => n.endsWith('.css'))
    .filter((file) => !importers.has(file))
    .map(rel);
  assert.deepEqual(orphans, [], 'stylesheets nothing imports (import each from its component, or from ui/src/styles.css)');
});
