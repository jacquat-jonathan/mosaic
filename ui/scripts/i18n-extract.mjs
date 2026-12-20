#!/usr/bin/env node
// Collects the interface's text: the literal arguments of t, tn, tc, tnc, tx, msg and msgc (ui/src/i18n)
// in every source file, checks each call, and writes
//   ui/src/i18n/keys.ts        the keys, as types only (nothing reaches the bundle);
//   ui/i18n-locations.json     every place each key is used, for translators (never shipped).
// `ui/src/i18n/keys.test.ts` fails when either is out of date.
//
// Usage: node ui/scripts/i18n-extract.mjs [--check]   (pnpm --dir ui i18n:extract)
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseSync, traverse } from '@babel/core';

export const UI = resolve(import.meta.dirname, '..');
const SRC = join(UI, 'src');
export const KEYS_FILE = join(SRC, 'i18n/keys.ts');
export const LOCATIONS_FILE = join(UI, 'i18n-locations.json');
const CONTEXT = '\u0004';
const PLURAL = '\u0005';
export const FUNCTIONS = ['t', 'tn', 'tc', 'tnc', 'tx', 'msg', 'msgc'];

/** Lower-case keys allowed without a context: units and the like. */
export const LOWERCASE_ALLOWED = new Set(['min', 'h', 'px', 'pt', 'ms', 'x', 'or', 'and', 'vs.', 'and {count} more']);
/** Names that are written lower-case at the start of a sentence too. */
const LOWERCASE_NAMES = /^(macOS|iCloud|iCalendar|iOS|iPadOS|iPhone|iPad|npm|npx|pnpm)\b/u;
/** Words a key may not end with (a sentence cut in two), except the phrases listed after. */
const TRAILING = new Set(['in', 'of', 'to', 'the', 'a', 'an', 'for', 'with', 'from', 'at', 'by', 'into', 'onto']);
export const TRAILING_ALLOWED = new Set(['Log in', 'Sign in', 'Zoom in', 'Zoom In', 'Zoom to', 'Check in', 'Opt in', 'Plug in', 'Zoom in or out of', 'Capture to', 'Replace with', 'New notes go in', 'New attachments go in', 'Blocked by', 'Group timeline by', 'Add to', 'Add a group (a frame to put cards in)', 'Synced. An event stays in the calendar it is in', '{name} is connected. Nothing has been imported yet: this is what a first sync would bring in']);

/** Source files whose text is interface text: tests, the mock vault, the design-system gallery and the i18n module itself are not. */
export function sourceFiles(dir = SRC) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path);
  }
  return out.sort();
}

export function parse(code, filename) {
  return parseSync(code, {
    filename,
    babelrc: false,
    configFile: false,
    sourceType: 'module',
    parserOpts: { plugins: filename.endsWith('x') ? ['typescript', 'jsx'] : ['typescript'] },
  });
}

/** `{name}` placeholders of a text (not `{{…}}`, not quoted braces). */
export function placeholders(text) {
  const names = new Set();
  const clean = text.replace(/'[{}]'/g, '').replace(/\{\{.*?\}\}/g, '');
  for (const m of clean.matchAll(/\{(\w+)\}/g)) names.add(m[1]);
  return names;
}

/** `<name>…</name>` and `<name/>` tags of a text. */
export function tags(text) {
  return [...text.matchAll(/<(\w+)\/>|<(\w+)>[^<]*<\/\2>/g)].map((m) => m[1] ?? m[2]);
}

/** Why a key is a fragment rather than a whole sentence; null when it is fine. */
export function fragmentProblem(text, hasContext) {
  if (!text.trim()) return 'is empty';
  if (/^\s|\s$/.test(text)) return 'starts or ends with a space (a piece of a sentence)';
  if (/^[.,;]\s/.test(text) || /\s·$/.test(text)) return 'starts or ends with punctuation that joins it to other text (a piece of a sentence)';
  const first = text.replace(/^[^\p{L}{<]+/u, '');
  // A sentence may start with a number ("1 note was…").
  if (!hasContext && !/^\d/.test(text) && /^\p{Ll}/u.test(first) && !LOWERCASE_ALLOWED.has(text) && !LOWERCASE_NAMES.test(first))
    return 'starts lower-case without a context (a piece of a sentence? use tc() if it is whole)';
  const last = text.replace(/[\s.…:!?,;)]+$/u, '').split(/\s+/).at(-1)?.toLowerCase();
  // "Move {name} to…" asks for the rest in the control that follows, and "Show it in the menu of:"
  // introduces the choices after it: whole, as a menu item, a title or a legend.
  const continues = /\p{L}[…:]$/u.test(text);
  if (last && TRAILING.has(last) && !continues && text.includes(' ') && !TRAILING_ALLOWED.has(text.replace(/[.…:]+$/u, '')))
    return `ends with “${last}” (a sentence cut in two)`;
  return null;
}

const literal = (node) =>
  node?.type === 'StringLiteral'
    ? node.value
    : node?.type === 'TemplateLiteral' && node.expressions.length === 0
      ? node.quasis[0].value.cooked
      : null;

/** The literal texts an argument can be: one literal, or the branches of a conditional of literals. */
function literals(node) {
  const one = literal(node);
  if (one !== null) return [one];
  if (node?.type === 'ConditionalExpression') {
    const a = literals(node.consequent);
    const b = literals(node.alternate);
    return a && b ? [...a, ...b] : null;
  }
  return null;
}

/** The property names of an object literal, or null when they can't all be read (a spread, a computed key). */
function objectKeys(node) {
  if (node?.type !== 'ObjectExpression') return null;
  const keys = [];
  for (const p of node.properties) {
    if (p.type === 'SpreadElement' || p.computed) return null;
    keys.push(p.key.type === 'Identifier' ? p.key.name : String(p.key.value));
  }
  return keys;
}

function enclosing(path) {
  for (let p = path.parentPath; p; p = p.parentPath) {
    const n = p.node;
    if (n.type === 'FunctionDeclaration' && n.id) return n.id.name;
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier') return n.id.name;
    if (n.type === 'ClassMethod' || n.type === 'ObjectMethod') return n.key.name ?? null;
  }
  return null;
}

function nearbyComment(path) {
  for (let p = path; p; p = p.parentPath) {
    const comments = p.node.leadingComments;
    if (comments?.length) return comments.map((c) => c.value.replace(/^\*+|\*+$/g, '').replace(/^\s*\*\s?/gm, '').trim()).join(' ').replace(/\s+/g, ' ').slice(0, 300);
    if (p.parentPath?.isProgram()) break;
  }
  return undefined;
}

/** Names of the i18n functions a file imports, local name → function. */
function i18nImports(ast) {
  const names = new Map();
  for (const node of ast.program.body) {
    if (node.type !== 'ImportDeclaration' || !/(^|\/)i18n(\/index)?$/.test(node.source.value)) continue;
    for (const s of node.specifiers)
      if (s.type === 'ImportSpecifier' && FUNCTIONS.includes(s.imported.name)) names.set(s.local.name, s.imported.name);
  }
  return names;
}

/**
 * Reads one file: every key with its places, and every problem (a call the extractor can't read, a
 * placeholder without its value, a tag without its renderer, a fragment).
 */
export function extractFile(code, file) {
  const ast = parse(code, file);
  const imported = i18nImports(ast);
  const found = [];
  const problems = [];
  if (!imported.size) return { found, problems };
  traverse(ast, {
    CallExpression(path) {
      const { callee, arguments: args } = path.node;
      if (callee.type !== 'Identifier' || !imported.has(callee.name) || path.scope.getBinding(callee.name)?.kind !== 'module') return;
      const fn = imported.get(callee.name);
      const line = path.node.loc.start.line;
      const where = `${file}:${line}`;
      const problem = (why) => {
        problems.push(`${where}: ${fn}(): ${why}`);
      };
      const place = { file, line, component: enclosing(path) ?? undefined, comment: nearbyComment(path) };
      const withContext = fn === 'tc' || fn === 'msgc' || fn === 'tnc';
      const isPlural = fn === 'tn' || fn === 'tnc';
      const context = withContext ? literal(args[0]) : null;
      if (withContext && context === null) return problem('the context must be a string literal');
      // tn(count, one, other, values), tnc(context, count, one, other, values).
      const textArgs = fn === 'tn' ? [args[1], args[2]] : fn === 'tnc' ? [args[2], args[3]] : [withContext ? args[1] : args[0]];
      const valuesArg = fn === 'tn' ? args[3] : fn === 'tnc' ? args[4] : fn === 'tx' ? args[2] : withContext ? args[2] : args[1];
      const texts = textArgs.map(literals);
      if (texts.some((t) => t === null)) {
        // A branded MessageKey from msg()/msgc(): extracted where it was written. A literal held in a
        // variable (`const label = "Save"; t(label)`) is not read here; tsc refuses it unless keys.ts
        // holds it (`Key` in ui/src/i18n/index.ts), so no text reaches the screen unextracted.
        const arg = textArgs[0];
        if ((fn === 't' || fn === 'tc') && texts[0] === null && arg && arg.type !== 'TemplateLiteral' && arg.type !== 'StringLiteral') return;
        return problem('the text must be a string literal (whole sentences, extracted as written)');
      }
      for (const text of texts.flat()) {
        const bad = fragmentProblem(text, withContext);
        if (bad) problem(`“${text}” ${bad}`);
        const names = placeholders(text);
        if (isPlural) names.delete('count');
        const given = objectKeys(valuesArg);
        if (names.size && !valuesArg && fn !== 'msg' && fn !== 'msgc') problem(`“${text}” has {${[...names].join('}, {')}} but no values`);
        if (!names.size && valuesArg && !isPlural) problem(`“${text}” has no placeholder but values were given`);
        if (given && names.size && !isPlural && texts.flat().length === 1) {
          const missing = [...names].filter((n) => !given.includes(n));
          const extra = given.filter((n) => !names.has(n));
          if (missing.length || extra.length) problem(`“${text}”: placeholders {${[...names].join(', ')}} but values {${given.join(', ')}}`);
        }
        if (fn === 'tx') {
          const renderers = objectKeys(args[1]);
          const used = [...new Set(tags(text))].sort();
          if (renderers && JSON.stringify([...renderers].sort()) !== JSON.stringify(used))
            problem(`“${text}”: tags <${used.join('>, <')}> but renderers ${renderers.join(', ') || 'none'}`);
        }
      }
      if (isPlural) {
        const [[one], [other]] = texts;
        found.push({ key: `${context === null ? '' : `${context}${CONTEXT}`}${one}${PLURAL}${other}`, plural: { one, other }, place });
      } else for (const text of texts[0]) found.push({ key: withContext ? `${context}${CONTEXT}${text}` : text, place });
    },
  });
  return { found, problems };
}

/**
 * The i18n module's machinery, which holds no interface text: neither the extractor nor the gate
 * (i18n-hardcoded.mjs) reads these. Any other file in src/i18n/ is read like the rest of the app
 * (apply.ts and listen.ts show the language change's questions and notices); a new file there is
 * read unless it is added here, and hardcoded.test.ts pins this list.
 */
export const I18N_MACHINERY = Object.freeze([
  'src/i18n/catalogue.ts',
  'src/i18n/format.ts',
  'src/i18n/index.ts',
  'src/i18n/keys.ts',
  'src/i18n/languages.ts',
  'src/i18n/loader.ts',
  'src/i18n/pseudo.ts',
]);
/** The path of a source file as the lists above write it: `src/…`, with forward slashes. */
export const uiPath = (path) => relative(UI, path).split('\\').join('/');

/** Reads every source file: the sorted keys, their places, and the problems. */

export function extract(files = sourceFiles()) {
  const keys = new Map();
  const problems = [];
  for (const path of files) {
    const file = uiPath(path);
    if (I18N_MACHINERY.includes(file)) continue;
    const result = extractFile(readFileSync(path, 'utf8'), file);
    problems.push(...result.problems);
    for (const { key, plural, place } of result.found) {
      const entry = keys.get(key) ?? { plural: plural ?? null, places: [] };
      entry.places.push(place);
      keys.set(key, entry);
    }
  }
  problems.push(...sharedPlurals(keys));
  return { keys: new Map([...keys].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))), problems };
}

/**
 * A plural with a `Translator:` note used at more than one place: the places share one translation,
 * and the note speaks for one of them. A plural slotted into a sentence must agree with it, so
 * each place needs its own key: tnc() with a context that names the sentence.
 */
export function sharedPlurals(keys) {
  const problems = [];
  for (const [key, { plural, places }] of keys) {
    if (!plural || places.length < 2 || !places.some((p) => /\bTranslator:/.test(p.comment ?? ''))) continue;
    const context = key.includes(CONTEXT) ? ` in “${key.slice(0, key.indexOf(CONTEXT))}”` : '';
    problems.push(
      `${places.map((p) => `${p.file}:${p.line}`).join(', ')}: “${plural.one}” / “${plural.other}”${context} has a translator note but is used at ${places.length} places, which share one translation: give each its own context with tnc()`,
    );
  }
  return problems;
}

const quote = (s) => JSON.stringify(s).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
/** A TypeScript string literal as Biome writes it: double quotes, or single ones when that needs fewer escapes. */
function tsQuote(s) {
  const double = quote(s);
  if ((s.match(/"/g) ?? []).length <= (s.match(/'/g) ?? []).length) return double;
  let inner = '';
  const body = double.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\') {
      const next = body[++i];
      inner += next === '"' ? '"' : `\\${next}`;
    } else inner += c === "'" ? "\\'" : c;
  }
  return `'${inner}'`;
}

export function render(keys) {
  const text = [...keys].filter(([, v]) => !v.plural).map(([k]) => k);
  const plural = [...keys].filter(([, v]) => v.plural).map(([k]) => k);
  const union = (list) => (list.length ? list.map((k) => `\n  | ${tsQuote(k)}`).join('') : ' never');
  const keysTs = `// Generated by \`pnpm --dir ui i18n:extract\` (ui/scripts/i18n-extract.mjs) from the text passed to
// t, tc, tx, msg and msgc (TextKey) and tn and tnc (PluralKey). Do not edit: run the script.
// ${keys.size} keys. Types only: nothing here reaches the bundle.

export type TextKey =${union(text)};

export type PluralKey =${union(plural)};
`;
  // One key per line, so a change shows as the lines of the keys it touched.
  const line = ([k, v]) => `${quote(k)}: ${JSON.stringify(v.places.map((p) => Object.fromEntries(Object.entries(p).filter(([, x]) => x !== undefined))))}`;
  const locationsJson = keys.size ? `{\n${[...keys].map(line).join(',\n')}\n}\n` : '{}\n';
  return { keysTs, locationsJson };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { keys, problems } = extract();
  if (problems.length) {
    console.error(`i18n-extract: ${problems.length} problem(s):\n${problems.join('\n')}`);
    process.exit(1);
  }
  const { keysTs, locationsJson } = render(keys);
  if (process.argv.includes('--check')) {
    const stale = [[KEYS_FILE, keysTs], [LOCATIONS_FILE, locationsJson]].filter(([file, text]) => {
      try {
        return readFileSync(file, 'utf8') !== text;
      } catch {
        return true;
      }
    });
    if (stale.length) {
      console.error(`i18n-extract: out of date: ${stale.map(([f]) => relative(UI, f)).join(', ')}. Run \`pnpm --dir ui i18n:extract\`.`);
      process.exit(1);
    }
    console.log(`i18n-extract: ${keys.size} keys, up to date.`);
  } else {
    writeFileSync(KEYS_FILE, keysTs);
    writeFileSync(LOCATIONS_FILE, locationsJson);
    console.log(`i18n-extract: ${keys.size} keys written.`);
  }
}
