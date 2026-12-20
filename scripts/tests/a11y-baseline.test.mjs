// Holds the accessibility lint baseline to what is recorded. Biome reports five rules with violations
// the app had before the rules were turned on; each is suppressed inline with the reason
// `a11y baseline`, and `ui/a11y-baseline.json` records how many, per file and rule. The count must
// match exactly: a new violation fails, and so does a fixed one until its record is lowered, so a fix
// in one file can never pay for a new violation in another. Renaming a file with suppressions means
// renaming its key in the record in the same change.
//
// The count only means something if nothing else can hide a finding, so this test also fails on
// every other way Biome 2.6 lets a finding go unreported: a suppression of the whole `lint` or
// `lint/a11y` group, `biome-ignore-all`/`-start`/`-end` for a11y, a suppression that no longer
// suppresses anything (Biome only warns about those), and any `ui/biome.json` setting that turns
// a rule, a language, a path or the linter off (presets, overrides, `files`, `linter.includes`,
// nested or extended configs, a `check:biome` script that skips rules).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const ui = resolve(import.meta.dirname, '../../ui');
const rel = (file) => relative(ui, file).split('\\').join('/');

/** Rules that stay off, with their reasons in docs/COVERAGE.md › Accessibility checks. */
export const OFF = ['noAutofocus', 'useSemanticElements'];
/** Rules whose existing violations are recorded in ui/a11y-baseline.json. */
export const BASELINE_RULES = [
  'noNoninteractiveElementInteractions',
  'noNoninteractiveTabindex',
  'noStaticElementInteractions',
  'useFocusableInteractive',
  'useKeyWithClickEvents',
];
/** Rules the app meets: no suppression except the permanent ones below. */
export const CLEAN_RULES = [
  'noAccessKey',
  'noAmbiguousAnchorText',
  'noAriaHiddenOnFocusable',
  'noAriaUnsupportedElements',
  'noDistractingElements',
  'noHeaderScope',
  'noInteractiveElementToNoninteractiveRole',
  'noLabelWithoutControl',
  'noNoninteractiveElementToInteractiveRole',
  'noPositiveTabindex',
  'noRedundantAlt',
  'noRedundantRoles',
  'noSvgWithoutTitle',
  'useAltText',
  'useAnchorContent',
  'useAriaActivedescendantWithTabindex',
  'useAriaPropsForRole',
  'useAriaPropsSupportedByRole',
  'useButtonType',
  'useGenericFontNames',
  'useHeadingContent',
  'useHtmlLang',
  'useIframeTitle',
  'useKeyWithMouseEvents',
  'useMediaCaption',
  'useValidAnchor',
  'useValidAriaProps',
  'useValidAriaRole',
  'useValidAriaValues',
  'useValidAutocomplete',
  'useValidLang',
];
/** Suppressions that are right for the app, by file and rule, with their reason in the comment. */
const PERMANENT = [
  ['src/views/AppearanceSettings.tsx', 'useValidAnchor'],
  ['src/views/HistoryModal.tsx', 'noNoninteractiveElementToInteractiveRole'],
  ['src/viewers/MediaViewer.tsx', 'useMediaCaption'],
  ['src/viewers/MediaViewer.tsx', 'useMediaCaption'],
];
/** What `files.includes` in ui/biome.json may drop from linting: files with no markup. */
const EXCLUDED = ['!src/**/*.wasm', '!src/ipc/bindings.ts'];
/** Folders Biome lints that hold sources, scanned for suppressions (with the root `*.ts`). */
const LINTED = ['src', 'e2e', 'perf'];

/**
 * Every Biome suppression comment in `text` that names a lint category: `{ line, kind, category,
 * rule, reason }`. Biome accepts the comment in `//`, `/* *\/` and JSX `{/* *\/}` form, on its own
 * line or after code, with any whitespace, several categories before the colon and a `(value)`
 * after a rule, so the parse accepts all of that rather than one spelling. A block comment is read
 * whole, so a suppression spread over several lines (`/* biome-ignore` on one, the rule on the
 * next, a leading `*` on each) is seen too; `line` is the line of `biome-ignore`.
 */
export function parseSuppressions(text) {
  const found = [];
  for (const at of text.matchAll(/biome-ignore/g)) {
    const start = at.index;
    const open = text.lastIndexOf('/*', start);
    // A `//` before it on its own line makes it a line comment, whatever `/*` came earlier.
    const before = text.slice(text.lastIndexOf('\n', start) + 1, start);
    const inBlock =
      before.lastIndexOf('//') <= before.lastIndexOf('/*') && open >= 0 && open > text.lastIndexOf('*/', start);
    let end = text.indexOf(inBlock ? '*/' : '\n', start);
    if (end < 0) end = text.length;
    // The comment from `biome-ignore` to its end, on one line: line breaks and a block comment's
    // leading `*` are whitespace to Biome's parse.
    const comment = text.slice(start, end).replace(/\r?\n[ \t]*(\*(?!\/))?/g, ' ');
    const m = comment.match(/^biome-ignore(-all|-start|-end)?\b([^:]*?)(?::|\*\/|$)(.*)$/s);
    if (!m) continue;
    const reason = m[3].replace(/\*\/\s*\}?\s*$/, '').trim();
    const categories = m[2].replace(/\([^)]*\)/g, ' ').split(/\s+/).filter(Boolean);
    const line = text.slice(0, start).split('\n').length;
    for (const category of categories) {
      if (category !== 'lint' && !category.startsWith('lint/')) continue;
      const rule = category.match(/^lint\/a11y\/(\w+)$/)?.[1] ?? null;
      found.push({ line, kind: m[1] ?? '', category, rule, reason });
    }
  }
  return found;
}

/** Whether a parsed suppression can hide an a11y finding: the a11y group, one of its rules, or all of lint. */
export const touchesA11y = (s) => s.category === 'lint' || s.category === 'lint/a11y' || s.category.startsWith('lint/a11y/');

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'dist-maps', 'test-results', 'playwright-report', 'coverage']);

function files(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRS.has(entry.name) ? [] : files(path);
    return /\.(wasm|png|jpe?g|gif|webp|ico|pdf|woff2?|ttf|otf|mp[34]|webm|zip)$/i.test(entry.name) ? [] : [path];
  });
}

/** Every a11y-relevant suppression under the linted folders: `{ file, line, kind, category, rule, reason }`. */
function suppressions() {
  const roots = readdirSync(ui)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(ui, name));
  const found = [];
  for (const file of [...LINTED.flatMap((dir) => files(join(ui, dir))), ...roots]) {
    const text = readFileSync(file, 'utf8');
    if (!text.includes('biome-ignore')) continue;
    for (const s of parseSuppressions(text)) if (touchesA11y(s)) found.push({ file: rel(file), ...s });
  }
  return found;
}

/** Problems with a suppression list: anything but a single named a11y rule with an allowed reason. */
export function suppressionProblems(list, permanent = PERMANENT) {
  const problems = [];
  for (const s of list) {
    const where = `${s.file}:${s.line}`;
    if (!s.rule) problems.push(`${where}: "${s.category}" suppresses a whole group; name the one a11y rule instead`);
    else if (s.kind) problems.push(`${where}: biome-ignore${s.kind} is not allowed for a11y rules; suppress one line at a time`);
    else if (![...BASELINE_RULES, ...CLEAN_RULES].includes(s.rule)) problems.push(`${where}: ${s.rule} is not an a11y rule that is on`);
    else if (s.reason === 'a11y baseline') {
      if (!BASELINE_RULES.includes(s.rule)) problems.push(`${where}: ${s.rule} has no baseline: fix the violation`);
    } else if (s.reason.startsWith('a11y permanent: ')) {
      if (!permanent.some(([file, rule]) => file === s.file && rule === s.rule))
        problems.push(`${where}: a permanent a11y suppression must be listed in PERMANENT in this test`);
    } else problems.push(`${where}: an a11y suppression needs the reason "a11y baseline" or "a11y permanent: <why>"`);
  }
  const permanentFound = list.filter((s) => s.rule && s.reason.startsWith('a11y permanent: '));
  for (const [file, rule] of permanent) {
    const listed = permanent.filter(([f, r]) => f === file && r === rule).length;
    const present = permanentFound.filter((s) => s.file === file && s.rule === rule).length;
    if (present !== listed) problems.push(`${file}: PERMANENT lists ${listed} ${rule} suppression(s), found ${present}`);
  }
  return [...new Set(problems)];
}

/** `{ file: { rule: count } }` of the `a11y baseline` suppressions, sorted for comparison. */
export function baselineCounts(list) {
  const counts = {};
  for (const s of list.filter((s) => s.rule && s.reason === 'a11y baseline')) {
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

/**
 * The options a11y rules carry in ui/biome.json, exactly. An option can narrow a rule (a component
 * counted as a labelled control, an attribute counted as a name), so a new or changed one is
 * reviewed here first. `noLabelWithoutControl` learns that `CalendarDateInput` renders an `<input>`.
 */
export const RULE_OPTIONS = { noLabelWithoutControl: { inputComponents: ['CalendarDateInput'] } };

const ruleLevel = (value) => (typeof value === 'string' ? value : value?.level);
const sameSet = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

/**
 * Problems with a Biome configuration that could switch an a11y finding off without a counted
 * suppression. `schemaRules` is every a11y rule the installed Biome has.
 */
export function configProblems(config, schemaRules) {
  const problems = [];
  const keys = (object) => Object.keys(object ?? {});
  const allowedTop = ['$schema', 'files', 'formatter', 'javascript', 'assist', 'linter'];
  for (const key of keys(config))
    if (!allowedTop.includes(key))
      problems.push(`ui/biome.json: "${key}" can change what is linted (overrides, extends, root, vcs ignore files, plugins, other languages); review it in this test`);
  for (const key of keys(config.files)) if (key !== 'includes') problems.push(`ui/biome.json: files.${key} can drop files from linting`);
  const includes = config.files?.includes ?? [];
  for (const pattern of includes)
    if (pattern.startsWith('!') && !EXCLUDED.includes(pattern)) problems.push(`ui/biome.json: files.includes drops "${pattern}" from linting`);
  for (const dir of LINTED) if (!includes.includes(`${dir}/**`)) problems.push(`ui/biome.json: files.includes must keep "${dir}/**"`);
  for (const key of keys(config.javascript))
    if (!['formatter', 'parser'].includes(key)) problems.push(`ui/biome.json: javascript.${key} can switch JavaScript linting off`);
  if (config.linter?.enabled !== true) problems.push('ui/biome.json: linter.enabled must be true');
  for (const key of keys(config.linter))
    if (!['enabled', 'rules'].includes(key)) problems.push(`ui/biome.json: linter.${key} can drop files or rules from linting`);
  const rules = config.linter?.rules ?? {};
  if ('recommended' in rules || (rules.preset !== undefined && rules.preset !== 'recommended'))
    problems.push('ui/biome.json: linter.rules keeps "preset": "recommended" and no "recommended"');
  const a11y = rules.a11y ?? {};
  if (a11y.recommended !== false) problems.push('ui/biome.json: a11y.recommended must be false: rules are named one by one');
  if ('preset' in a11y) problems.push('ui/biome.json: a11y.preset must not be set: rules are named one by one');
  const on = [...BASELINE_RULES, ...CLEAN_RULES];
  for (const rule of on) {
    const value = a11y[rule];
    if (ruleLevel(value) !== 'error') problems.push(`ui/biome.json: a11y.${rule} must be "error" (now ${JSON.stringify(value)})`);
    const object = typeof value === 'object' && value !== null ? value : {};
    for (const key of keys(object))
      if (key !== 'level' && key !== 'options') problems.push(`ui/biome.json: a11y.${rule}.${key} must not be set`);
    const options = JSON.stringify(object.options ?? null);
    const expected = JSON.stringify(RULE_OPTIONS[rule] ?? null);
    if (options !== expected)
      problems.push(`ui/biome.json: a11y.${rule} options must be ${expected} (now ${options}): an option can narrow the rule; review it in this test`);
  }
  for (const rule of keys(a11y))
    if (rule !== 'recommended' && rule !== 'preset' && !on.includes(rule))
      problems.push(`ui/biome.json: a11y.${rule} must not be set: ${OFF.includes(rule) ? 'it stays off (docs/COVERAGE.md)' : 'list it in this test first'}`);
  if (!sameSet(schemaRules, [...on, ...OFF])) {
    const added = schemaRules.filter((r) => !on.includes(r) && !OFF.includes(r));
    const gone = [...on, ...OFF].filter((r) => !schemaRules.includes(r));
    problems.push(`Biome's a11y rules changed (new: ${added.join(', ') || 'none'}; gone: ${gone.join(', ') || 'none'}): review each and list it in this test`);
  }
  return problems;
}

function schemaA11yRules() {
  const schema = JSON.parse(readFileSync(join(ui, 'node_modules/@biomejs/biome/configuration_schema.json'), 'utf8'));
  return Object.keys(schema.$defs.A11y.properties).filter((key) => key !== 'recommended' && key !== 'preset');
}

test('the suppression parse sees every form Biome honours, and group suppressions are refused', () => {
  const forms = [
    '// biome-ignore lint: x',
    '// biome-ignore lint/a11y: x',
    '//biome-ignore\tlint/a11y : x',
    '/** biome-ignore lint/a11y: x */',
    '{/* biome-ignore lint/a11y: x */}',
    'const z = 1; // biome-ignore lint: x',
    '// biome-ignore-all lint: x',
    '// biome-ignore-all lint/a11y: x',
    '// biome-ignore-start lint/a11y: x',
    '// biome-ignore-all lint/a11y/useKeyWithClickEvents: a11y baseline',
    '// biome-ignore lint/style/noNonNullAssertion lint/a11y: x',
    '// biome-ignore lint/a11y/useKeyWithClickEvents: because',
    '// biome-ignore lint/a11y/noAutofocus: a11y baseline',
    '{/* biome-ignore\n    lint/a11y: x */}',
    '{/*\n  biome-ignore lint/a11y: x\n*/}',
    '/**\n * biome-ignore lint: x\n */',
    '/* biome-ignore\n   lint/a11y/useKeyWithClickEvents: because */',
    '/* biome-ignore-all\n   lint/a11y/useKeyWithClickEvents: a11y baseline */',
  ];
  for (const form of forms) {
    const found = parseSuppressions(form).filter(touchesA11y);
    assert.equal(found.length, 1, form);
    assert.notDeepEqual(suppressionProblems(found.map((s) => ({ file: 'f', ...s })), []), [], `${form} must be refused`);
  }
  assert.deepEqual(parseSuppressions('// biome-ignore lint/correctness/useExhaustiveDependencies: runs once').filter(touchesA11y), []);
  const named = parseSuppressions('{/* biome-ignore lint/a11y/useKeyWithClickEvents(x): a11y baseline */}');
  assert.deepEqual(
    named.map(({ rule, reason, kind }) => ({ rule, reason, kind })),
    [{ rule: 'useKeyWithClickEvents', reason: 'a11y baseline', kind: '' }],
  );
  assert.deepEqual(suppressionProblems(named.map((s) => ({ file: 'f', ...s })), []), []);
  assert.deepEqual(
    parseSuppressions('// biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: a11y baseline').map((s) => s.rule),
    ['useKeyWithClickEvents', 'noStaticElementInteractions'],
  );
  // Spread over lines: every category, the reason, and the line of `biome-ignore`.
  const spread = parseSuppressions(
    'const a = 1;\n{/* biome-ignore lint/a11y/useKeyWithClickEvents\n     lint/a11y/noStaticElementInteractions:\n     a11y baseline */}\n<span />',
  );
  assert.deepEqual(
    spread.map(({ line, rule, reason }) => ({ line, rule, reason })),
    [
      { line: 2, rule: 'useKeyWithClickEvents', reason: 'a11y baseline' },
      { line: 2, rule: 'noStaticElementInteractions', reason: 'a11y baseline' },
    ],
  );
  // A `//` comment ends at its line: the next line is code, not part of the suppression.
  assert.deepEqual(
    parseSuppressions('const g = "src/**/*.ts";\n// biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline\nconst b = 2; // lint/a11y: x */').map((s) => s.category),
    ['lint/a11y/useKeyWithClickEvents'],
  );
});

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

test('a11y suppressions name one rule each and are only the baseline and the listed permanent ones', () => {
  assert.deepEqual(suppressionProblems(suppressions()), []);
});

/**
 * The a11y suppressions Biome's JSON report calls unused, as `path:line`. Each such diagnostic
 * spans the whole comment, from its first line (`{/*` of a comment spread over lines) to its last,
 * while `parseSuppressions` gives the line of `biome-ignore`: so both ends of the span are needed.
 * Biome 2.6.11 gives them (`location.start.line`, `location.end.line`); a report without them
 * throws rather than let a suppression spread over lines pass unseen.
 */
export function unusedA11ySuppressions(report, read) {
  if (!report || typeof report.summary !== 'object' || !Array.isArray(report.diagnostics))
    throw new Error('Biome printed no JSON report with "summary" and "diagnostics"');
  return report.diagnostics
    .filter((d) => d.category === 'suppressions/unused')
    .filter((d) => {
      const { path, start, end } = d.location ?? {};
      if (typeof path !== 'string' || !Number.isInteger(start?.line) || !Number.isInteger(end?.line))
        throw new Error(`Biome's unused-suppression diagnostic has no path or no start and end line: ${JSON.stringify(d.location)}`);
      return parseSuppressions(read(path)).some((s) => touchesA11y(s) && s.line >= start.line && s.line <= end.line);
    })
    .map((d) => `${d.location.path}:${d.location.start.line}`);
}

test('an unused a11y suppression is found also when its comment spans several lines, and an unexpected report fails', () => {
  // As Biome 2.6.11 reports it: the span starts at `{/*` (line 2), `biome-ignore` is on line 3.
  const text = 'const a = (\n  {/*\n    biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline\n  */}\n);\n// biome-ignore lint/style/noNonNullAssertion: not a11y\n';
  const read = (path) => (path === 'src/x.tsx' ? text : '');
  const unused = (location) => ({ category: 'suppressions/unused', location });
  const report = (...diagnostics) => ({ summary: {}, diagnostics });
  const span = { path: 'src/x.tsx', start: { line: 2, column: 3 }, end: { line: 4, column: 4 } };
  assert.deepEqual(unusedA11ySuppressions(report(unused(span)), read), ['src/x.tsx:2']);
  // An unused suppression of another group is Biome's to warn about, not this test's.
  const other = { path: 'src/x.tsx', start: { line: 6, column: 1 }, end: { line: 6, column: 60 } };
  assert.deepEqual(unusedA11ySuppressions(report(unused(other)), read), []);
  // A shape this test doesn't know fails loudly instead of reading as "nothing unused".
  const { end, ...noEnd } = span;
  assert.throws(() => unusedA11ySuppressions(report(unused(noEnd)), read), /no start and end line/);
  assert.throws(() => unusedA11ySuppressions(report(unused({ ...span, start: {} })), read), /no start and end line/);
  assert.throws(() => unusedA11ySuppressions({ diagnostics: [] }, read), /no JSON report/);
  assert.throws(() => unusedA11ySuppressions({ summary: {} }, read), /no JSON report/);
});

test('no a11y suppression is left over after its finding was fixed', () => {
  // Biome reports an unused suppression only as a warning and `biome ci` still passes, so a fixed
  // finding would keep its comment and its count. Run Biome itself and refuse those.
  const run = spawnSync(join(ui, 'node_modules/.bin/biome'), ['lint', '--reporter=json', '--max-diagnostics=none', '--colors=off', '.'], {
    cwd: ui,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(run.error, undefined, String(run.error));
  const leftOver = unusedA11ySuppressions(JSON.parse(run.stdout), (path) => readFileSync(join(ui, path), 'utf8'));
  assert.deepEqual(leftOver, [], 'remove these a11y suppressions (and lower ui/a11y-baseline.json): they no longer hide anything');
});

test('ui/biome.json names all 36 a11y rules at error, with only the listed options, and leaves only the two listed rules off', () => {
  const config = JSON.parse(readFileSync(join(ui, 'biome.json'), 'utf8'));
  const rules = schemaA11yRules();
  assert.equal(BASELINE_RULES.length + CLEAN_RULES.length, 36);
  assert.deepEqual(configProblems(config, rules), []);
  const changed = (edit) => {
    const copy = structuredClone(config);
    edit(copy);
    return configProblems(copy, rules);
  };
  const bypasses = {
    'a rule deleted': (c) => delete c.linter.rules.a11y.useAltText,
    'a rule at warn': (c) => (c.linter.rules.a11y.useAltText = 'warn'),
    'a baseline rule off': (c) => (c.linter.rules.a11y.useKeyWithClickEvents = { level: 'off' }),
    'an off rule named': (c) => (c.linter.rules.a11y.noAutofocus = 'off'),
    'a11y preset': (c) => (c.linter.rules.a11y.preset = 'none'),
    'a11y recommended': (c) => (c.linter.rules.a11y.recommended = true),
    'rules preset none': (c) => (c.linter.rules.preset = 'none'),
    'linter off': (c) => (c.linter.enabled = false),
    'linter includes': (c) => (c.linter.includes = ['src/**', '!src/views/**']),
    'linter domains': (c) => (c.linter.domains = { react: 'none' }),
    'javascript linter off': (c) => (c.javascript.linter = { enabled: false }),
    'files dropped': (c) => c.files.includes.push('!src/views/**'),
    'folder removed': (c) => (c.files.includes = c.files.includes.filter((p) => p !== 'e2e/**')),
    'files maxSize': (c) => (c.files.maxSize = 10),
    overrides: (c) => (c.overrides = [{ includes: ['src/x.tsx'], linter: { enabled: false } }]),
    extends: (c) => (c.extends = ['./other.json']),
    'not root': (c) => (c.root = false),
    'vcs ignore file': (c) => (c.vcs = { enabled: true, useIgnoreFile: true }),
    'options on a rule that has none': (c) =>
      (c.linter.rules.a11y.useValidAutocomplete = { level: 'error', options: { inputComponents: ['TextField'] } }),
    'a listed rule option widened': (c) =>
      c.linter.rules.a11y.noLabelWithoutControl.options.inputComponents.push('TextField'),
    'another option on a listed rule': (c) =>
      (c.linter.rules.a11y.noLabelWithoutControl.options.labelAttributes = ['data-label']),
    'a listed rule option removed': (c) => (c.linter.rules.a11y.noLabelWithoutControl = 'error'),
    'a fix setting': (c) => (c.linter.rules.a11y.useAltText = { level: 'error', fix: 'none' }),
  };
  for (const [name, edit] of Object.entries(bypasses)) assert.notDeepEqual(changed(edit), [], name);
  assert.notDeepEqual(configProblems(config, [...rules, 'useSomethingNew']), [], 'a rule a newer Biome adds');
});

test('the only Biome config is ui/biome.json and check:biome runs every rule', () => {
  const configs = [...files(ui).map(rel), ...readdirSync(resolve(ui, '..')).map((name) => `../${name}`)].filter((p) =>
    /(^|\/)biome\.jsonc?$/.test(p),
  );
  assert.deepEqual(configs, ['biome.json'], 'a nested or parent Biome config can turn rules off for its folder');
  const scripts = JSON.parse(readFileSync(join(ui, 'package.json'), 'utf8')).scripts;
  assert.equal(scripts['check:biome'], 'biome ci .', 'check:biome must lint everything: no --skip or --only');
  assert.match(readFileSync(resolve(ui, '../scripts/check-ui.sh'), 'utf8'), /^pnpm --dir ui check:biome$/m);
});
