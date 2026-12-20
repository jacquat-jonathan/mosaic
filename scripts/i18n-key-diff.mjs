#!/usr/bin/env node
// Information for reviewers, never a failure: which interface text keys a change added, removed or
// probably renamed (ui/src/i18n/keys.ts against the base commit). A renamed key loses its
// translations, so a reviewer should see each one. check-ui.sh runs this when COVERAGE_BASE_SHA is
// set and appends the result to the job summary.
//
// Usage: node scripts/i18n-key-diff.mjs <base-ref>
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const FILE = 'ui/src/i18n/keys.ts';

/** The keys a keys.ts lists. */
export function keysOf(source) {
  return [...source.matchAll(/^\s*\| ("(?:[^"\\]|\\.)*")$/gm)].map((m) => JSON.parse(m[1]));
}

function distance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const kept = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = kept;
    }
  }
  return row[b.length];
}

/** Added, removed and probably renamed keys (a removed key close to an added one). */
export function diffKeys(before, after) {
  const was = new Set(before);
  const now = new Set(after);
  let added = after.filter((k) => !was.has(k));
  const removed = [];
  const renamed = [];
  for (const key of before.filter((k) => !now.has(k))) {
    const close = added
      .map((other) => [other, distance(key, other)])
      .filter(([other, d]) => d <= Math.max(3, Math.floor(Math.max(key.length, other.length) * 0.3)))
      .sort((x, y) => x[1] - y[1])[0];
    if (close) {
      renamed.push([key, close[0]]);
      added = added.filter((k) => k !== close[0]);
    } else removed.push(key);
  }
  return { added, removed, renamed };
}

const show = (key) => `\`${key.replace(/\u0004/g, ' ⟨context⟩ ').replace(/\u0005/g, ' ⟨plural⟩ ').replace(/`/g, "'")}\``;

export function summary({ added, removed, renamed }) {
  if (!added.length && !removed.length && !renamed.length) return '### Interface text\n\nNo keys added, removed or renamed.\n';
  const list = (title, items) => (items.length ? `\n**${title} (${items.length})**\n\n${items.slice(0, 200).map((i) => `- ${i}`).join('\n')}\n` : '');
  return `### Interface text\n${list('Probably renamed: translations are lost', renamed.map(([a, b]) => `${show(a)} → ${show(b)}`))}${list('Added', added.map(show))}${list('Removed', removed.map(show))}`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const root = resolve(import.meta.dirname, '..');
    const base = process.argv[2];
    let before = [];
    try {
      before = keysOf(execFileSync('git', ['show', `${base}:${FILE}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
      // The base has no keys yet.
    }
    const text = summary(diffKeys(before, keysOf(readFileSync(resolve(root, FILE), 'utf8'))));
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
    else console.log(text);
  } catch (error) {
    console.log(`i18n-key-diff: no report (${error.message})`);
  }
}
