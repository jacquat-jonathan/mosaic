#!/usr/bin/env node
// Compares the CSS of two production UI builds rule by rule, to prove a stylesheet change moved text
// without changing what the app loads. The comparison is not run in CI (it needs a "before" build),
// but `scripts/tests/ui-styles.test.mjs` imports its parser (`parseRules`, `declarations`) and runs
// in CI, so a change here must keep that test passing.
//
// Usage (from the repository root, after `pnpm --dir ui build` of each commit):
//   node scripts/dev/css-rules.mjs --same   <before-dist> <after-dist>
//   node scripts/dev/css-rules.mjs --values <before-dist> <after-dist> [--delete <selector>]... [--add <selector>]...
//   node scripts/dev/css-rules.mjs --list   <dist>
//
// It reads each build's entry stylesheets in `index.html` order, then every other CSS chunk (the
// lazily loaded ones), names chunks without their content hash, and splits the minified CSS into
// rules: [enclosing at-rules, selector, declarations].
// --same   passes only when both builds hold the same rules, in the same order, in the same chunks,
//          with the same byte size per chunk (a pure move of source text).
// --values passes when the only differences are declaration values (in any order, unless a
//          property repeats), custom properties (`--x`) added or removed, and whole rules removed or
//          added whose selector is given with --delete or --add. Every difference is printed.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Splits CSS text into rules `{ context, selector, body }`; `context` lists the enclosing at-rule preludes. */
export function parseRules(css) {
  const rules = [];
  let i = 0;
  const n = css.length;
  // Reads up to (not including) the next unquoted `{`, `}` or `;` at this level, skipping strings,
  // comments and parentheses (a `;` inside `url(...)` or a data URI must not end the statement).
  function readPrelude() {
    let out = '';
    let paren = 0;
    while (i < n) {
      const c = css[i];
      if (c === '/' && css[i + 1] === '*') {
        const end = css.indexOf('*/', i + 2);
        i = end < 0 ? n : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const start = i++;
        while (i < n && css[i] !== c) i += css[i] === '\\' ? 2 : 1;
        i++;
        out += css.slice(start, i);
        continue;
      }
      if (c === '(') paren++;
      else if (c === ')') paren--;
      else if (paren === 0 && (c === '{' || c === '}' || c === ';')) return out;
      out += c;
      i++;
    }
    return out;
  }
  // Parses a block's contents until its closing `}`; declarations at this level form one rule.
  function block(context, selector) {
    const decls = [];
    const flush = () => {
      if (!decls.length) return;
      if (selector !== null) rules.push({ context, selector, body: decls.join(';') });
      // Declarations straight inside an at-rule (`@font-face`, `@page`) belong to the at-rule.
      else if (context.length) rules.push({ context: context.slice(0, -1), selector: context.at(-1), body: decls.join(';') });
      // Statements outside any rule, such as `@charset` or `@import`.
      else for (const d of decls) rules.push({ context, selector: d, body: '' });
      decls.length = 0;
    };
    while (i < n) {
      const text = readPrelude().trim();
      const c = css[i];
      if (c === '{') {
        i++;
        flush();
        if (text.startsWith('@')) block([...context, text], selector);
        else block(selector === null ? context : [...context, selector], text);
      } else if (c === ';') {
        i++;
        if (text) decls.push(text);
      } else {
        // `}` or end of input.
        if (text) decls.push(text);
        i++;
        break;
      }
    }
    flush();
  }
  block([], null);
  return rules;
}

/** The build's stylesheets: entry ones in `index.html` order, then the other chunks by name. */
export function readBuild(dist) {
  const html = readFileSync(join(dist, 'index.html'), 'utf8');
  const entry = [...html.matchAll(/<link[^>]*rel="stylesheet"[^>]*href="\/?([^"]+)"/g)].map((m) => m[1]);
  const all = readdirSync(join(dist, 'assets'))
    .filter((f) => f.endsWith('.css'))
    .map((f) => `assets/${f}`);
  const lazy = all.filter((f) => !entry.includes(f)).sort((a, b) => chunkName(a).localeCompare(chunkName(b)));
  return [...entry.map((f) => ({ file: f, entry: true })), ...lazy.map((f) => ({ file: f, entry: false }))].map(
    (sheet) => {
      const css = readFileSync(join(dist, sheet.file), 'utf8');
      return { ...sheet, name: (sheet.entry ? 'entry:' : 'lazy:') + chunkName(sheet.file), bytes: Buffer.byteLength(css), rules: parseRules(css) };
    },
  );
}

/** `assets/CalendarView-ChWjm_0U.css` → `CalendarView` (Vite's hash is the last 8 characters). */
export function chunkName(file) {
  return file.replace(/^.*\//, '').replace(/-[A-Za-z0-9_-]{8}\.css$/, '');
}

const key = (r) => `${r.context.join(' ¦ ')} ¦ ${r.selector}`;
const show = (r) => `${r.context.length ? `${r.context.join(' ')} ` : ''}${r.selector} {${r.body}}`;

/** Declarations as `[property, value]` pairs, in order. */
export function declarations(body) {
  return body
    .split(/;(?![^(]*\))/)
    .filter(Boolean)
    .map((d) => {
      const at = d.indexOf(':');
      return [d.slice(0, at).trim(), d.slice(at + 1).trim()];
    });
}

/** Problems that stop two builds from being the same; empty when they are. */
export function compareSame(before, after) {
  const problems = [];
  const names = (b) => b.map((s) => s.name).join(', ');
  if (names(before) !== names(after)) problems.push(`chunks differ:\n  before: ${names(before)}\n  after:  ${names(after)}`);
  for (const a of after) {
    const b = before.find((s) => s.name === a.name);
    if (!b) continue;
    if (a.bytes !== b.bytes) problems.push(`${a.name}: ${b.bytes} bytes before, ${a.bytes} after`);
    const len = Math.max(a.rules.length, b.rules.length);
    for (let k = 0; k < len; k++) {
      const x = b.rules[k];
      const y = a.rules[k];
      if (!x || !y || show(x) !== show(y)) {
        problems.push(`${a.name}: rule ${k} differs\n  before: ${x ? show(x) : '(none)'}\n  after:  ${y ? show(y) : '(none)'}`);
        break;
      }
    }
  }
  return problems;
}

/** Aligns two rule lists by their keys (longest common subsequence). */
function align(xs, ys) {
  const n = xs.length;
  const m = ys.length;
  const kx = xs.map(key);
  const ky = ys.map(key);
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      table[i * width + j] =
        kx[i] === ky[j] ? table[(i + 1) * width + j + 1] + 1 : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (kx[i] === ky[j]) pairs.push([xs[i++], ys[j++]]);
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) pairs.push([xs[i++], null]);
    else pairs.push([null, ys[j++]]);
  }
  while (i < n) pairs.push([xs[i++], null]);
  while (j < m) pairs.push([null, ys[j++]]);
  return pairs;
}

/** `{ problems, changes }` for a change that may only touch values, custom properties and listed rules. */
export function compareValues(before, after, deletable = [], addable = []) {
  const problems = [];
  const changes = [];
  const names = (b) => b.map((s) => s.name).join(', ');
  if (names(before) !== names(after)) problems.push(`chunks differ:\n  before: ${names(before)}\n  after:  ${names(after)}`);
  for (const a of after) {
    const b = before.find((s) => s.name === a.name);
    if (!b) continue;
    changes.push(`${a.name}: ${b.bytes} → ${a.bytes} bytes (${a.bytes - b.bytes >= 0 ? '+' : ''}${a.bytes - b.bytes})`);
    for (const [x, y] of align(b.rules, a.rules)) {
      if (x && y) {
        if (x.body === y.body) continue;
        const dx = declarations(x.body);
        const dy = declarations(y.body);
        // The minifier may reorder declarations whose values change (it keeps `var()` ones in source
        // order), which is harmless unless a property is declared twice in the rule.
        const names = (d) => d.filter(([p]) => !p.startsWith('--')).map(([p]) => p);
        const repeated = (list) => new Set(list).size !== list.length;
        const props = (d) => (repeated(names(dx)) || repeated(names(dy)) ? names(d) : names(d).sort()).join(',');
        if (props(dx) !== props(dy)) problems.push(`${a.name}: properties changed in ${key(y)}\n  before: ${x.body}\n  after:  ${y.body}`);
        const mx = new Map(dx);
        const my = new Map(dy);
        for (const [p, v] of dy) {
          if (!mx.has(p)) changes.push(`${a.name}: ${key(y)}: + ${p}: ${v}`);
          else if (mx.get(p) !== v) changes.push(`${a.name}: ${key(y)}: ${p}: ${mx.get(p)} → ${v}`);
        }
        for (const [p, v] of dx) if (!my.has(p)) changes.push(`${a.name}: ${key(y)}: - ${p}: ${v}`);
      } else if (x) {
        if (deletable.includes(x.selector)) changes.push(`${a.name}: deleted ${show(x)}`);
        else problems.push(`${a.name}: rule removed: ${show(x)}`);
      } else if (y) {
        if (addable.includes(y.selector)) changes.push(`${a.name}: added ${show(y)}`);
        else problems.push(`${a.name}: rule added: ${show(y)}`);
      }
    }
  }
  return { problems, changes };
}

function main(argv) {
  const mode = argv[0];
  if (mode === '--list') {
    for (const sheet of readBuild(argv[1])) {
      console.log(`# ${sheet.name} (${sheet.bytes} bytes, ${sheet.rules.length} rules)`);
      for (const r of sheet.rules) console.log(show(r));
    }
    return 0;
  }
  if (mode !== '--same' && mode !== '--values') {
    console.error('Usage: css-rules.mjs --same|--values <before-dist> <after-dist> [--delete|--add <selector>]... | --list <dist>');
    return 2;
  }
  const before = readBuild(argv[1]);
  const after = readBuild(argv[2]);
  const deletable = [];
  const addable = [];
  for (let k = 3; k < argv.length; k++) {
    if (argv[k] === '--delete') deletable.push(argv[++k]);
    else if (argv[k] === '--add') addable.push(argv[++k]);
  }
  const count = (b) => b.reduce((sum, s) => sum + s.rules.length, 0);
  console.log(`before: ${before.length} stylesheets, ${count(before)} rules; after: ${after.length} stylesheets, ${count(after)} rules`);
  for (const s of after) console.log(`  ${s.name}: ${s.bytes} bytes, ${s.rules.length} rules`);
  if (mode === '--same') {
    const problems = compareSame(before, after);
    for (const p of problems) console.log(p);
    console.log(problems.length ? 'css-rules --same: DIFFERENT' : 'css-rules --same: identical rules, order, chunks and bytes');
    return problems.length ? 1 : 0;
  }
  const { problems, changes } = compareValues(before, after, deletable, addable);
  for (const c of changes) console.log(c);
  for (const p of problems) console.log(`PROBLEM ${p}`);
  console.log(problems.length ? `css-rules --values: ${problems.length} problem(s)` : 'css-rules --values: only values, custom properties and listed deletions changed');
  return problems.length ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
