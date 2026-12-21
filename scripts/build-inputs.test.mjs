import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { collectInputs } from './build-inputs.mjs';
import { ENTRY_BUDGET, checkEntryBudget, decodeMappings, entryAssets, findDevOnlyCode, findEagerCode, findLookbehind, moveMaps, packageOf } from './check-ui-bundle.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function fixture(t) { const dir = mkdtempSync(join(tmpdir(), 'mosaic-inputs-')); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; }

test('stale Cargo lock is rejected without being rewritten', t => {
  const dir = fixture(t);
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/lib.rs'), 'pub fn value() -> u8 { 1 }');
  const manifest = version => `[package]\nname="lock-fixture"\nversion="${version}"\nedition="2021"\n`;
  writeFileSync(join(dir, 'Cargo.toml'), manifest('0.1.0'));
  execFileSync('cargo', ['generate-lockfile', '--offline'], { cwd: dir });
  const before = readFileSync(join(dir, 'Cargo.lock'));
  writeFileSync(join(dir, 'Cargo.toml'), manifest('0.2.0'));
  const result = spawnSync('cargo', ['check', '--locked', '--offline'], { cwd: dir, encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--locked/);
  assert.deepEqual(readFileSync(join(dir, 'Cargo.lock')), before);
});

test('lock guard fails on silent mutation and preserves command failures', t => {
  const dir = fixture(t);
  for (const name of ['Cargo.lock', 'pnpm-lock.yaml']) writeFileSync(join(dir, name), 'original');
  const run = command => spawnSync('bash', ['-c', 'source "$1"; eval "$2"', 'fixture', join(root, 'scripts/lockfiles.sh'), command], { cwd: dir });
  assert.equal(run('true').status, 0);
  assert.equal(run('exit 7').status, 7);
  assert.equal(run('printf mutated > Cargo.lock').status, 1);
  assert.equal(run('rm pnpm-lock.yaml').status, 1);
});

test('metadata records actual source/tools and artifacts; refuses symlinks', async t => {
  const dir = fixture(t), artifacts = join(dir, 'assets');
  mkdirSync(artifacts);
  for (const name of ['Cargo.lock', 'pnpm-lock.yaml', 'rust-toolchain.toml', '.nvmrc', 'package.json']) writeFileSync(join(dir, name), readFileSync(join(root, name)));
  writeFileSync(join(artifacts, 'fixture.tar.gz'), 'archive bytes');
  const run = (cmd, args) => cmd === 'git' ? (args[0] === 'rev-parse' ? 'a'.repeat(40) : '') : `${cmd} fixture-version`;
  const record = await collectInputs(dir, artifacts, run);
  assert.equal(record.source.commit, 'a'.repeat(40));
  assert.equal(record.source.dirty, false);
  assert.equal(record.tools.pnpm, 'pnpm fixture-version');
  assert.equal(record.artifacts[0].bytes, 13);
  const oldHash = record.artifacts[0].sha256;
  writeFileSync(join(artifacts, 'fixture.tar.gz'), 'changed bytes');
  assert.notEqual((await collectInputs(dir, artifacts, run)).artifacts[0].sha256, oldHash);
  symlinkSync(join(dir, 'Cargo.lock'), join(artifacts, 'escape'));
  await assert.rejects(() => collectInputs(dir, artifacts, run), /symlink refused/);
});

// A bundle chunk whose lines each map to one source: [[source index, code], ...].
function chunk(dir, name, lines, sources, { map = true } = {}) {
  const vlq = n => { let v = n < 0 ? (-n << 1) | 1 : n << 1, out = ''; do { let d = v & 31; v >>>= 5; if (v) d |= 32; out += 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'[d]; } while (v); return out; };
  let previous = 0;
  const mappings = lines.map(([source]) => { const segment = vlq(0) + vlq(source - previous) + vlq(0) + vlq(0); previous = source; return segment; }).join(';');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  // The first chunk of a fixture bundle is its entry: the page loads it, as Vite's index.html does.
  if (!existsSync(join(dir, 'index.html'))) writeFileSync(join(dir, 'index.html'), `<script type="module" crossorigin src="/assets/${name}"></script>`);
  writeFileSync(join(dir, 'assets', name), lines.map(([, code]) => code).join('\n'));
  if (map) writeFileSync(join(dir, 'assets', `${name}.map`), JSON.stringify({ version: 3, sources, mappings }));
}
const sources = ['../../src/markdown.ts', '../../../node_modules/.pnpm/marked@18.4.0/node_modules/marked/lib/marked.esm.js', '../../../node_modules/@excalidraw/excalidraw/dist/prod/index.js'];

test('UI bundle check rejects lookbehind from Mosaic source, as for macOS 12 WebKit', t => {
  const dist = fixture(t);
  chunk(dist, 'index-a.js', [[0, 'var ok=1;'], [0, 'var E=RegExp(`(?<![\\\\$])\\$x`,`g`);']], sources);
  const problems = findLookbehind(dist);
  assert.equal(problems.length, 1);
  assert.deepEqual({ ...problems[0], text: undefined }, { file: 'assets/index-a.js', line: 2, column: 15, from: 'Mosaic source ../../src/markdown.ts', text: undefined });
  const cli = spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /index-a\.js:2:15 \(Mosaic source/);
});

test('UI bundle check allows only listed third-party patterns, and nothing unattributed', t => {
  const dist = fixture(t);
  chunk(dist, 'index-a.js', [
    [1, 'var s=(()=>{try{return!!RegExp(`(?<=1)(?<!1)`)}catch{return!1}})();'],
    // marked 18.4.1's autolink protocol guard, picked only when the check above passes.
    [1, 'var a=x.replace(`protocolStart`,s?`(?<![a-zA-Z])`:``);'],
    [2, 'b=()=>build(`(?<![${t}])`)'],
  ], sources);
  assert.deepEqual(findLookbehind(dist), []);
  const ok = spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  // The same package with an unlisted pattern, a listed pattern from another package, and a chunk
  // without a source map all fail.
  chunk(dist, 'index-b.js', [[1, 'var r=/(?<=a)b/;'], [2, 'var q=RegExp(`(?<=1)(?<!1)`);']], sources);
  chunk(dist, 'plain.js', [[0, 'var r=/(?<!a)b/;']], sources, { map: false });
  assert.deepEqual(findLookbehind(dist).map(p => [p.file, p.from]), [
    ['assets/index-b.js', 'package marked'],
    ['assets/index-b.js', 'package @excalidraw/excalidraw'],
    ['assets/index-b.js', 'package @excalidraw/excalidraw'],
    ['assets/plain.js', 'unattributed (no source map entry)'],
  ]);
  assert.equal(spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs')]).status, 1);
});

test('UI bundle check rejects the in-memory mock in a production bundle', t => {
  const dist = fixture(t);
  chunk(dist, 'index-a.js', [[0, 'var ok=1;']], sources);
  assert.deepEqual(findDevOnlyCode(dist), []);
  assert.equal(spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' }).status, 0);
  // Built from the mock (its source map says so), or holding the mock vault's path without a map.
  chunk(dist, 'index-b.js', [[0, 'var m=1;']], ['../../src/ipc/mock.ts']);
  chunk(dist, 'plain.js', [[0, 'var p="/mock/vault";']], sources, { map: false });
  // The pseudo-locale is a development build's too; the real loader next to it is not.
  chunk(dist, 'pseudo-c.js', [[0, 'var q=1;']], ['../../src/i18n/pseudo.ts']);
  chunk(dist, 'loader-d.js', [[0, 'var l=1;']], ['../../src/i18n/loader.ts']);
  assert.deepEqual(findDevOnlyCode(dist), [
    { file: 'assets/index-b.js', why: 'built from ../../src/ipc/mock.ts' },
    { file: 'assets/plain.js', why: 'contains "/mock/vault"' },
    { file: 'assets/pseudo-c.js', why: 'built from ../../src/i18n/pseudo.ts' },
  ]);
  const cli = spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /index-b\.js: built from \.\.\/\.\.\/src\/ipc\/mock\.ts/);
});

test('UI bundle check keeps Settings › Calendar accounts out of what every launch loads', t => {
  const dist = fixture(t);
  const page = (...scripts) => writeFileSync(join(dist, 'index.html'), scripts.map(name => `<script type="module" src="/assets/${name}"></script>`).join(''));
  // Its wording and its commands may be anywhere: the Calendar view imports them.
  chunk(dist, 'index-a.js', [[0, 'var ok=1;']], ['../../src/views/calendarAccounts/words.ts', '../../src/ipc/calendarSync.ts']);
  // The section itself is a chunk the page does not load.
  chunk(dist, 'CalendarAccounts-b.js', [[0, 'var s=1;']], ['../../src/views/calendarAccounts/CalendarAccounts.tsx', '../../src/views/calendarAccounts/AddAccountDialog.tsx']);
  page('index-a.js');
  assert.deepEqual(findEagerCode(dist), []);
  const cli = () => spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' });
  assert.equal(cli().status, 0, cli().stderr);
  // A static import of the section from always-loaded code puts it in the entry: the build fails.
  page('index-a.js', 'CalendarAccounts-b.js');
  assert.deepEqual(findEagerCode(dist), [
    { file: 'assets/CalendarAccounts-b.js', why: 'built from ../../src/views/calendarAccounts/CalendarAccounts.tsx' },
    { file: 'assets/CalendarAccounts-b.js', why: 'built from ../../src/views/calendarAccounts/AddAccountDialog.tsx' },
  ]);
  const eager = cli();
  assert.equal(eager.status, 1);
  assert.match(eager.stderr, /must be fetched on first use[\s\S]*CalendarAccounts-b\.js: built from .*CalendarAccounts\.tsx/);
});

test('UI bundle check limits what the window loads before it can show anything', t => {
  const dist = fixture(t), assets = join(dist, 'assets');
  mkdirSync(assets);
  const file = (name, bytes) => writeFileSync(join(assets, name), 'x'.repeat(bytes));
  file('index-a.js', 700); file('runtime-b.js', 200); file('index-c.css', 300); file('lazy-d.js', 5000); file('lazy-e.css', 5000);
  writeFileSync(join(dist, 'index.html'), `<!doctype html><html><head>
    <script>var inline = 1;</script>
    <script type="module" crossorigin src="/assets/index-a.js"></script>
    <link rel="modulepreload" crossorigin href="/assets/runtime-b.js">
    <link rel='stylesheet' crossorigin href='assets/index-c.css?v=1'>
    <link rel="icon" href="/icon.png">
  </head><body><div id="root"></div></body></html>`);
  // The script, the chunks it imports statically and the stylesheet count; lazily loaded chunks don't.
  assert.deepEqual(entryAssets(dist), {
    files: [
      { path: 'assets/index-a.js', kind: 'js', bytes: 700 },
      { path: 'assets/runtime-b.js', kind: 'js', bytes: 200 },
      { path: 'assets/index-c.css', kind: 'css', bytes: 300 },
    ],
    js: 900,
    css: 300,
  });
  assert.deepEqual(checkEntryBudget(dist, { js: 900, css: 300 }).problems, []);
  // Splitting the entry into statically imported chunks can't dodge the budget: they are summed.
  assert.deepEqual(checkEntryBudget(dist, { js: 899, css: 299 }).problems, [
    { kind: 'js', bytes: 900, budget: 899, files: [{ path: 'assets/index-a.js', kind: 'js', bytes: 700 }, { path: 'assets/runtime-b.js', kind: 'js', bytes: 200 }] },
    { kind: 'css', bytes: 300, budget: 299, files: [{ path: 'assets/index-c.css', kind: 'css', bytes: 300 }] },
  ]);
  const cli = () => spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist], { encoding: 'utf8' });
  const within = cli();
  assert.equal(within.status, 0, within.stderr);
  assert.match(within.stdout, /entry is 900 bytes of JS \(budget \d+\) and 300 of CSS/);
  // Over the real budget, the build fails and names the files.
  file('index-a.js', ENTRY_BUDGET.js);
  const over = cli();
  assert.equal(over.status, 1);
  assert.match(over.stderr, /over its size budget/);
  assert.match(over.stderr, new RegExp(`JS: ${ENTRY_BUDGET.js + 200} bytes, budget ${ENTRY_BUDGET.js}\\n\\s+assets/index-a\\.js: ${ENTRY_BUDGET.js}`));
  file('index-a.js', 700); file('index-c.css', ENTRY_BUDGET.css + 1);
  assert.match(cli().stderr, new RegExp(`CSS: ${ENTRY_BUDGET.css + 1} bytes, budget ${ENTRY_BUDGET.css}`));
  // A page the check can't measure fails instead of passing unmeasured.
  writeFileSync(join(dist, 'index.html'), '<script type="module" src="/assets/missing.js"></script>');
  assert.throws(() => entryAssets(dist), /does not contain/);
  writeFileSync(join(dist, 'index.html'), '<script type="module" src="/../outside.js"></script>');
  assert.throws(() => entryAssets(dist), /outside the bundle/);
  writeFileSync(join(dist, 'index.html'), '<div id="root"></div>');
  assert.throws(() => checkEntryBudget(dist), /loads no script/);
  assert.equal(cli().status, 1);
  rmSync(join(dist, 'index.html'));
  assert.throws(() => entryAssets(dist), /no index\.html/);
  assert.equal(cli().status, 1);
  // The budget is a ratchet just above the measured entry, not a number nothing could reach.
  assert.ok(ENTRY_BUDGET.js > 0 && ENTRY_BUDGET.js <= 4_000_000 && ENTRY_BUDGET.css > 0 && ENTRY_BUDGET.css <= 400_000);
});

test('UI bundle check decodes source maps and package names', () => {
  assert.deepEqual(decodeMappings('AAAA,CAAC;;ECAA,G'), [[[0, 0], [1, 0]], [], [[2, 1], [5, -1]]]);
  assert.throws(() => decodeMappings('A!'), /Malformed/);
  assert.equal(packageOf('../node_modules/.pnpm/a@1/node_modules/@scope/pkg/x.js'), '@scope/pkg');
  assert.equal(packageOf('../node_modules/marked/lib/marked.js'), 'marked');
  assert.equal(packageOf('../../src/markdown.ts'), undefined);
});

test('the UI build keeps source maps out of the bundle the app embeds', t => {
  const dir = fixture(t), dist = join(dir, 'dist'), maps = join(dir, 'dist-maps');
  chunk(dist, 'index-a.js', [[1, 'var s=(()=>{try{return!!RegExp(`(?<=1)(?<!1)`)}catch{return!1}})();']], sources);
  writeFileSync(join(dist, 'index.css.map'), '{}');
  mkdirSync(maps); writeFileSync(join(maps, 'stale.js.map'), '{}');
  const cli = spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist, '--move-maps', maps], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /Moved 2 source maps/);
  assert.deepEqual(readdirSync(join(dist, 'assets')), ['index-a.js']);
  assert.ok(!existsSync(join(dist, 'index.css.map')) && !existsSync(join(maps, 'stale.js.map')));
  assert.ok(existsSync(join(maps, 'assets/index-a.js.map')) && existsSync(join(maps, 'index.css.map')));
  // A failing check keeps the maps where the error report points, and maps never move into the bundle.
  chunk(dist, 'index-b.js', [[0, 'var r=/(?<=a)b/;']], ['../../src/markdown.ts']);
  assert.equal(spawnSync(process.execPath, [join(root, 'scripts/check-ui-bundle.mjs'), dist, '--move-maps', maps]).status, 1);
  assert.ok(existsSync(join(dist, 'assets/index-b.js.map')));
  assert.throws(() => moveMaps(dist, join(dist, 'maps')), /outside the bundle/);
  assert.throws(() => moveMaps(dist, dist), /outside the bundle/);
  // The real build wires it up: hidden maps (no sourceMappingURL) that the build script moves out.
  // Only production builds: Vitest and the dev server need full maps for coverage instrumentation.
  assert.match(readFileSync(join(root, 'ui/vite.config.ts'), 'utf8'), /sourcemap: command === "build" \? "hidden" : true/);
  assert.match(JSON.parse(readFileSync(join(root, 'ui/package.json'), 'utf8')).scripts.build, /check-ui-bundle\.mjs dist --move-maps dist-maps$/);
});
