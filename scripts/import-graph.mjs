// The graph of a TypeScript source tree's run-time imports between its own files, for tests that keep
// modules apart (ui/src/importGraph.test.ts). Only relative imports count: static `import … from`,
// `import "…"`, `export … from` and dynamic `import("…")`. Type-only ones don't, since they are erased:
// `import type`, `export type`, an import whose names are all marked `type`, and `import("…")` used as
// a type (`typeof import("…")`, `import("…").Name`). Comments are ignored; strings are not parsed, so a
// string that reads like an import counts.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const SOURCE = /\.(ts|tsx|mts)$/;
const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '/index.ts', '/index.tsx'];

function files(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return SOURCE.test(name) && !name.endsWith('.d.ts') ? [path] : [];
  });
}

/** `text` without its comments (strings and template literals are kept as they are). */
function withoutComments(text) {
  return text.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (match, string) => string ?? ' ');
}

/** The relative specifiers `text` imports at run time. */
export function runtimeImports(text) {
  const code = withoutComments(text);
  const found = [];
  const fromClause = /(?:^|[;\n}])\s*(import|export)\s+(type\s+)?([^;'"`]*?)\s*from\s*(['"])([^'"]+)\4/g;
  for (const m of code.matchAll(fromClause)) {
    const [, , typeOnly, clause, , spec] = m;
    if (typeOnly) continue;
    const names = /^\{([\s\S]*)\}$/.exec(clause.trim());
    if (names) {
      const list = names[1].split(',').map(s => s.trim()).filter(Boolean);
      if (list.length && list.every(s => s.startsWith('type '))) continue;
    }
    found.push(spec);
  }
  for (const m of code.matchAll(/(?:^|[;\n])\s*import\s*(['"])([^'"]+)\1/g)) found.push(m[2]);
  for (const m of code.matchAll(/(typeof\s+)?\bimport\(\s*(['"])([^'"]+)\2\s*\)(\s*\.\s*([A-Za-z_$][\w$]*))?/g)) {
    const [, typeQuery, , spec, , member] = m;
    if (typeQuery || (member && !['then', 'catch', 'finally'].includes(member))) continue;
    found.push(spec);
  }
  return found.filter(spec => spec.startsWith('.'));
}

function resolveSpec(from, spec) {
  const base = resolve(dirname(from), spec);
  for (const ext of EXTENSIONS) {
    const path = base + ext;
    if (existsSync(path) && statSync(path).isFile()) return path;
  }
  return null;
}

/** Each source file under `root` (a path relative to `root`, with "/") and the files it imports at run time. */
export function importGraph(root) {
  const key = path => relative(root, path).split(sep).join('/');
  const graph = new Map();
  for (const file of files(root)) {
    const targets = new Set();
    for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
      const target = resolveSpec(file, spec);
      if (target && SOURCE.test(target) && !relative(root, target).startsWith('..')) targets.add(key(target));
    }
    graph.set(key(file), targets);
  }
  return graph;
}

/** Every file `start` imports, directly or not (not `start` itself unless it is in a cycle). */
export function reachable(graph, start) {
  const seen = new Set();
  const queue = [...(graph.get(start) ?? [])];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...(graph.get(file) ?? []));
  }
  return seen;
}

/** The import cycles: each group of files that all reach one another, largest first (Tarjan). */
export function cycles(graph) {
  let next = 0;
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const groups = [];
  const visit = file => {
    index.set(file, next);
    low.set(file, next++);
    stack.push(file);
    onStack.add(file);
    for (const to of graph.get(file) ?? []) {
      if (!index.has(to)) {
        visit(to);
        low.set(file, Math.min(low.get(file), low.get(to)));
      } else if (onStack.has(to)) low.set(file, Math.min(low.get(file), index.get(to)));
    }
    if (low.get(file) !== index.get(file)) return;
    const group = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      group.push(member);
    } while (member !== file);
    if (group.length > 1 || graph.get(file)?.has(file)) groups.push(group.sort());
  };
  for (const file of graph.keys()) if (!index.has(file)) visit(file);
  return groups.sort((a, b) => b.length - a.length);
}

/** Whether a file declares only types (nothing of it is left at run time). */
export function isTypeOnly(text) {
  const code = withoutComments(text);
  if (/^\s*(export\s+)?(default\b|const\b|let\b|var\b|function\b|async\b|class\b|abstract\b|enum\b|declare\s+(const|let|var|function|class|enum)\b)/m.test(code)) return false;
  if (/^\s*export\s*(\*|\{)/m.test(code)) return false;
  return runtimeImports(text).length === 0;
}

// `node scripts/import-graph.mjs [dir]` lists the cycles under `dir` (ui/src by default).
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  const root = resolve(process.argv[2] ?? join(dirname(new URL(import.meta.url).pathname), '../ui/src'));
  for (const group of cycles(importGraph(root))) console.log(`${group.length}: ${group.join(' ')}`);
}
