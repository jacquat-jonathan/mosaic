// Holds the accessibility lint baseline to what is recorded. Biome reports five rules with violations
// the app had before the rules were turned on; each is suppressed inline with the reason
// `a11y baseline`, and `ui/a11y-baseline.json` records how many, per file and rule. The count must
// match exactly: a new violation fails, and so does a fixed one until its record is lowered, so a fix
// in one file can never pay for a new violation in another. Renaming a file with suppressions means
// renaming its key in the record in the same change.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const ui = resolve(import.meta.dirname, '../../ui');
const rel = (file) => relative(ui, file).split('\\').join('/');

/** Rules that stay off, with their reasons in docs/COVERAGE.md › Accessibility checks. */
const OFF = ['noAutofocus', 'useSemanticElements'];
/** Rules whose existing violations are recorded in ui/a11y-baseline.json. */
const BASELINE_RULES = [
  'noNoninteractiveElementInteractions',
  'noNoninteractiveTabindex',
  'noStaticElementInteractions',
  'useFocusableInteractive',
  'useKeyWithClickEvents',
];
/** Suppressions that are right for the app, by file and rule, with their reason in the comment. */
const PERMANENT = [
  ['src/views/AppearanceSettings.tsx', 'useValidAnchor'],
  ['src/views/HistoryModal.tsx', 'noNoninteractiveElementToInteractiveRole'],
  ['src/viewers/MediaViewer.tsx', 'useMediaCaption'],
  ['src/viewers/MediaViewer.tsx', 'useMediaCaption'],
];
/** The one suppression written before these checks, for a rule that is off. */
const EARLIER = [['src/editor/NoteToolbar.tsx', 'useSemanticElements', 'a toolbar of buttons, as in the selection toolbar.']];

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(tsx?|jsx?)$/.test(entry.name) ? [path] : [];
  });
}

/** Every a11y suppression comment under ui/src and ui/e2e: `{ file, rule, reason, kind }`. */
function suppressions() {
  const found = [];
  for (const file of [...sources(join(ui, 'src')), ...sources(join(ui, 'e2e'))]) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(/biome-ignore(-all|-start|-end)?\s+lint\/a11y\/(\w+)(?:\s*\([^)]*\))?:?\s*([^\n]*?)\s*(?:\*\/\s*\}?)?$/gm))
      found.push({ file: rel(file), kind: m[1] ?? '', rule: m[2], reason: m[3] });
  }
  return found;
}

/** `{ file: { rule: count } }` of the `a11y baseline` suppressions, sorted for comparison. */
export function baselineCounts(list) {
  const counts = {};
  for (const s of list.filter((s) => s.reason === 'a11y baseline')) {
    counts[s.file] ??= {};
    counts[s.file][s.rule] = (counts[s.file][s.rule] ?? 0) + 1;
  }
  return sorted(counts);
}

const sorted = (counts) =>
  Object.fromEntries(
    Object.keys(counts)
      .sort()
      .map((file) => [file, Object.fromEntries(Object.keys(counts[file]).sort().map((rule) => [rule, counts[file][rule]]))]),
  );

test('a11y baseline suppressions match ui/a11y-baseline.json exactly', () => {
  const recorded = JSON.parse(readFileSync(join(ui, 'a11y-baseline.json'), 'utf8')).biome;
  const actual = baselineCounts(suppressions());
  for (const [file, rules] of Object.entries(actual))
    for (const [rule, count] of Object.entries(rules)) {
      const was = recorded[file]?.[rule] ?? 0;
      assert.ok(count <= was, `new a11y violation in ${file} (${rule}): fix it instead of suppressing it`);
    }
  for (const [file, rules] of Object.entries(recorded))
    for (const [rule, count] of Object.entries(rules)) {
      const now = actual[file]?.[rule] ?? 0;
      assert.ok(now >= count, `lower the baseline for ${file} ${rule} to ${now} in ui/a11y-baseline.json`);
    }
  assert.deepEqual(actual, sorted(recorded));
  for (const rules of Object.values(recorded))
    for (const rule of Object.keys(rules)) assert.ok(BASELINE_RULES.includes(rule), `${rule} has no baseline: fix its violations`);
});

test('a11y suppressions are only the baseline, the listed permanent ones and the earlier one', () => {
  const list = suppressions();
  const other = list.filter((s) => s.kind || (s.reason !== 'a11y baseline' && !s.reason.startsWith('a11y permanent: ')));
  const earlier = other.filter((s) => EARLIER.some(([file, rule, reason]) => s.file === file && s.rule === rule && s.reason === reason));
  assert.deepEqual(
    other.filter((s) => !earlier.includes(s)),
    [],
    'a11y suppressions need the reason "a11y baseline" (recorded) or "a11y permanent: <why>" (listed in this test); never -all, -start or -end',
  );
  assert.equal(earlier.length, EARLIER.length);
  const permanent = list.filter((s) => s.reason.startsWith('a11y permanent: ')).map((s) => [s.file, s.rule]);
  assert.deepEqual(permanent.sort(), [...PERMANENT].sort(), 'a permanent a11y suppression must be listed in PERMANENT in this test');
  for (const s of list.filter((s) => s.reason === 'a11y baseline'))
    assert.ok(BASELINE_RULES.includes(s.rule), `${s.file}: ${s.rule} has no baseline`);
});

test('ui/biome.json turns every a11y rule on by name, except the two that stay off', () => {
  const config = JSON.parse(readFileSync(join(ui, 'biome.json'), 'utf8'));
  const a11y = config.linter.rules.a11y;
  const level = (value) => (typeof value === 'string' ? value : value?.level);
  for (const [rule, value] of Object.entries(a11y)) {
    if (rule === 'recommended') {
      assert.equal(value, false, 'a11y rules are named one by one: a preset would turn on rules nobody reviewed');
      continue;
    }
    assert.ok(!OFF.includes(rule), `${rule} stays off (docs/COVERAGE.md › Accessibility checks)`);
    assert.equal(level(value), 'error', `${rule} must be "error"`);
  }
  for (const rule of BASELINE_RULES) assert.ok(rule in a11y, `${rule} must be on`);
  const overrides = JSON.stringify(config.overrides ?? []);
  assert.ok(!overrides.includes('a11y'), 'ui/biome.json overrides must not change a11y rules: suppress inline instead');
});
