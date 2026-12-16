// Structural invariants of the GitHub workflows that no workflow run would catch until a release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve, sep } from 'node:path';
const root = resolve(import.meta.dirname, '../..');
// `yaml` is a direct UI dependency, installed before these tests run.
const YAML = createRequire(join(root, 'ui/package.json'))('yaml');
const workflow = name => YAML.parse(readFileSync(join(root, '.github/workflows', name), 'utf8'));
const check = workflow('check.yml');

test('the required aggregate check needs every check job except the diagnostic feedback', () => {
  const required = Object.entries(check.jobs).find(([, job]) => job.name === 'Required checks');
  assert(required, 'check.yml must define the Required checks job');
  const [id, job] = required;
  const others = Object.keys(check.jobs).filter(name => name !== id && name !== 'feedback');
  assert.deepEqual([...job.needs].sort(), others.sort());
  assert(others.includes('native-smoke'), 'the macOS compile and lint job must gate merges');
  assert.equal(job.if, 'always()');
  assert.match(job.steps.at(-1).env.RESULTS, /needs\.\*\.result/);
});

test('a macOS job lints and runs the whole Rust test suite before merge', () => {
  const mac = Object.values(check.jobs).filter(job => job['runs-on'] === 'macos-15');
  const runs = mac.flatMap(job => job.steps.map(step => step.run ?? '')).join('\n');
  assert.match(runs, /cargo clippy --locked --workspace --all-targets -- -D warnings/);
  assert.match(runs, /cargo test --locked --workspace/);
});

test('UI jobs share one setup, and CI runs the same UI checks as scripts/check-ui.sh', () => {
  const uses = job => (job.steps ?? []).map(step => step.uses ?? '');
  for (const [id, job] of Object.entries(check.jobs)) {
    assert(!uses(job).some(u => /^(pnpm\/action-setup|actions\/setup-node)@/.test(u)), `${id}: use ./.github/actions/setup-ui`);
  }
  for (const id of ['ui', 'e2e', 'ui-coverage', 'native-smoke']) assert(uses(check.jobs[id]).includes('./.github/actions/setup-ui'), id);
  const action = YAML.parse(readFileSync(join(root, '.github/actions/setup-ui/action.yml'), 'utf8'));
  assert.match(action.runs.steps.at(-1).run, /pnpm install --frozen-lockfile\ngit diff --exit-code -- Cargo\.lock pnpm-lock\.yaml/);
  const ui = check.jobs.ui.steps.find(step => step.run?.includes('scripts/check-ui.sh'));
  assert.equal(ui?.run, 'bash scripts/check-ui.sh unit');
  assert.equal(ui.env.MOSAIC_COVERAGE, '1');
});

test('every workflow sets up pnpm through setup-ui, and the release cache matches the release build', () => {
  const setup = job => (job.steps ?? []).find(step => step.uses === './.github/actions/setup-ui');
  for (const file of ['check.yml', 'release.yml', 'release-cache.yml', 'performance.yml', 'dependency-audit.yml']) {
    for (const [id, job] of Object.entries(workflow(file).jobs)) {
      assert(!(job.steps ?? []).some(step => step.uses?.startsWith('pnpm/action-setup@')), `${file} ${id}: use ./.github/actions/setup-ui`);
    }
  }
  // release-cache.yml warms the cache the release build restores, so both set up the same way.
  assert.deepEqual(setup(workflow('release-cache.yml').jobs.build).with, setup(workflow('release.yml').jobs.build).with);
  assert.equal(setup(workflow('release.yml').jobs.build).with.cache, 'false');
  for (const job of [workflow('release.yml').jobs.audit, workflow('dependency-audit.yml').jobs.audit]) assert.equal(setup(job).with.install, 'false');
});

test('main Check runs are never cancelled by a later push', () => {
  // Each main run gets its own group (run_id survives re-runs), so neither an in-progress nor a
  // pending main run is cancelled; other refs still cancel superseded runs.
  assert.equal(check.concurrency.group, "check-${{ github.ref == 'refs/heads/main' && github.run_id || github.ref }}");
  assert.equal(check.concurrency['cancel-in-progress'], "${{ github.ref != 'refs/heads/main' }}");
});

/** Every matrix combination of a job: the cross product of its axes, then its `include` entries. */
export function matrixCombinations(matrix) {
  if (!matrix) return [{}];
  assert(!matrix.exclude, 'matrix.exclude is not supported here');
  const axes = Object.entries(matrix).filter(([key]) => key !== 'include');
  let combos = axes.length ? [{}] : [];
  for (const [key, values] of axes) combos = combos.flatMap(c => values.map(v => ({ ...c, [key]: v })));
  for (const extra of matrix.include ?? []) {
    const extended = combos.filter(c => Object.keys(extra).every(k => !(k in c) || c[k] === extra[k] || !axes.some(([a]) => a === k)));
    if (axes.length && extended.length) extended.forEach(c => Object.assign(c, extra));
    else combos.push({ ...extra });
  }
  return combos;
}
/** The job names GitHub shows for a workflow, with `${{ matrix.x }}` substituted. */
export function jobNames(jobs) {
  return Object.entries(jobs).flatMap(([id, job]) => matrixCombinations(job.strategy?.matrix).map(combo => {
    const name = (job.name ?? id).replace(/\$\{\{\s*matrix\.(\w+)\s*\}\}/g, (_, key) => {
      assert(key in combo, `${id}: matrix.${key} is not set`);
      return String(combo[key]);
    });
    assert(!name.includes('${{'), `${id}: job name must use only matrix substitutions: ${name}`);
    return name;
  }));
}

test('matrix expansion follows GitHub for axes and include', () => {
  assert.deepEqual(matrixCombinations({ a: [1, 2], b: ['x'] }), [{ a: 1, b: 'x' }, { a: 2, b: 'x' }]);
  assert.deepEqual(matrixCombinations({ include: [{ a: 1 }, { a: 2 }] }), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(matrixCombinations({ a: [1, 2], include: [{ a: 1, c: 'y' }, { a: 3 }] }), [{ a: 1, c: 'y' }, { a: 2 }, { a: 3 }]);
  assert.deepEqual(jobNames({ e: { name: 'E ${{ matrix.a }}', strategy: { matrix: { a: [1, 2] } } }, f: {} }), ['E 1', 'E 2', 'f']);
  assert.throws(() => jobNames({ e: { name: "E ${{ matrix.a == 1 && 'x' || 'y' }}", strategy: { matrix: { a: [1] } } } }), /only matrix/);
});

test('the release preflight requires exactly the jobs check.yml runs', async () => {
  const { requiredJobs } = await import('../release-preflight.mjs');
  const names = jobNames(check.jobs).filter(name => name !== 'CI feedback');
  assert.equal(new Set(names).size, names.length, 'job names must be unique');
  assert.deepEqual([...requiredJobs].sort(), names.sort());
});

test('E2E shards are complete and each job runs its own share', () => {
  const e2e = check.jobs.e2e, combos = matrixCombinations(e2e.strategy.matrix);
  for (const label of new Set(combos.map(c => c.label))) {
    const own = combos.filter(c => c.label === label), shards = own[0].shards;
    assert(own.every(c => c.shards === shards), `${label}: one shard count`);
    assert.deepEqual(own.map(c => c.shard).sort(), Array.from({ length: shards }, (_, i) => i + 1));
  }
  const step = e2e.steps.find(s => s.name === 'Run E2E shard');
  assert.equal(step.env.SHARDS, '${{ matrix.shards }}');
  const shardArgs = step.run.match(/--shard=\S+/g);
  assert(shardArgs.length >= 2 && shardArgs.every(arg => arg === '--shard="$SHARD/$SHARDS"'), shardArgs.join(' '));
});

test('the instrumented Chrome run is exactly the specs that write coverage', () => {
  // ui/e2e/flows/fixtures.ts saves each test's coverage; CI runs that folder instrumented and
  // excludes it from the plain run. A spec elsewhere importing it, or one there not importing it,
  // would collect coverage it never gets or lose coverage it should get.
  const dir = join(root, 'ui/e2e');
  const specs = readdirSync(dir, { recursive: true }).map(String).filter(file => file.endsWith('.spec.ts'));
  assert(specs.some(file => file.startsWith(`flows${sep}`)), 'ui/e2e/flows/ holds the coverage flows');
  for (const file of specs) {
    const text = readFileSync(join(dir, file), 'utf8');
    if (file.startsWith(`flows${sep}`)) assert.match(text, /from "\.\/fixtures"/, `${file}: use the coverage test in flows/fixtures.ts`);
    else assert.doesNotMatch(text, /flows\/fixtures"/, `${file}: the coverage test belongs in flows/`);
  }
  const run = check.jobs.e2e.steps.find(s => s.name === 'Run E2E shard').run;
  assert.match(run, /pnpm --dir ui coverage e2e [^\n]*\\\n\s+[^\n]* e2e\/flows\/ \|\| status=\$\?/);
  assert.match(run, /--grep-invert '\^chrome flows\/'/);
});

test('diagnostics never fail a run, and lockfile checks skip jobs that never checked out', () => {
  const feedback = check.jobs.feedback.steps.find(step => step.run?.includes('ci-feedback.py'));
  assert.equal(feedback['continue-on-error'], true);
  for (const file of ['check.yml', 'release.yml']) {
    const steps = Object.values(workflow(file).jobs).flatMap(job => job.steps ?? []).filter(step => step.name === 'Verify lockfiles unchanged');
    assert(steps.length > 0);
    for (const step of steps) assert.equal(step.if, "always() && hashFiles('Cargo.lock') != ''", file);
  }
});

test('unacquired runners are re-run, real failures are not', async () => {
  const { unacquiredJobs, gateJobsByWorkflow, maxAttempts } = await import('../rerun-unacquired.mjs');
  const rerun = workflow('rerun-unacquired.yml');
  // Each handled workflow's gates are the jobs that need others, and the re-run listens to exactly those workflows.
  for (const [file, gateJobs] of Object.entries(gateJobsByWorkflow)) {
    const gates = Object.values(workflow(file).jobs).filter(job => job.needs).map(job => job.name);
    assert.deepEqual([...gateJobs].sort(), gates.sort(), `gate jobs of ${file} must be its jobs that need others`);
  }
  assert.deepEqual([...rerun.on.workflow_run.workflows].sort(), Object.keys(gateJobsByWorkflow).map(file => workflow(file).name).sort());
  const ok = name => ({ name, status: 'completed', conclusion: 'success', steps: [{}] });
  const run = { path: '.github/workflows/check.yml', conclusion: 'failure', run_attempt: 1 };
  const noRunner = { name: 'E2E WebKit (1/2)', status: 'completed', conclusion: 'cancelled', steps: [] };
  const gate = { name: 'UI coverage', status: 'completed', conclusion: 'failure', steps: [{ conclusion: 'failure' }] };
  assert.deepEqual(unacquiredJobs(run, [ok('Rust'), noRunner, gate]), [noRunner]);
  // A real test failure alongside it, a third attempt, or a cancelled or green run: no re-run.
  assert.deepEqual(unacquiredJobs(run, [{ ...ok('Rust'), conclusion: 'failure' }, noRunner, gate]), []);
  assert.deepEqual(unacquiredJobs({ ...run, run_attempt: maxAttempts }, [noRunner, gate]), []);
  assert.deepEqual(unacquiredJobs({ ...run, conclusion: 'cancelled' }, [noRunner]), []);
  assert.deepEqual(unacquiredJobs({ ...run, conclusion: 'success' }, [ok('Rust')]), []);
  assert.deepEqual(unacquiredJobs(run, [gate]), []);
  // A workflow without a gate list is never re-run.
  assert.deepEqual(unacquiredJobs({ ...run, path: '.github/workflows/release.yml' }, [noRunner]), []);
  // Performance report: the measurement was not acquired; the freshness gate passed, failed (stale) or was skipped (manual run).
  const perf = { path: '.github/workflows/performance.yml', conclusion: 'failure', run_attempt: 1 };
  const measure = { name: 'Reference performance report', status: 'completed', conclusion: 'cancelled', steps: [] };
  const fresh = conclusion => ({ name: 'Recent successful report', status: 'completed', conclusion, steps: conclusion === 'skipped' ? [] : [{}] });
  for (const conclusion of ['success', 'failure', 'skipped']) assert.deepEqual(unacquiredJobs(perf, [measure, fresh(conclusion)]), [measure], conclusion);
  assert.deepEqual(unacquiredJobs({ ...perf, run_attempt: 2 }, [measure, fresh('failure')]), [measure]);
  assert.deepEqual(unacquiredJobs({ ...perf, run_attempt: maxAttempts }, [measure, fresh('failure')]), []);
  // A measurement that really ran and failed is not retried, and Check's gates are not gates here.
  assert.deepEqual(unacquiredJobs(perf, [{ ...measure, conclusion: 'failure', steps: [{}] }, fresh('failure')]), []);
  assert.deepEqual(unacquiredJobs(perf, [measure, gate]), []);
  assert.deepEqual(rerun.permissions, {});
  assert.deepEqual(rerun.jobs.rerun.permissions, { contents: 'read', actions: 'write' });
  assert.equal(rerun.jobs.rerun.if, "github.event.workflow_run.conclusion == 'failure'");
  assert(!rerun.jobs.rerun.steps.some(step => step.with?.ref), 'must not check out the run\'s own source');
});

test('a performance report that keeps failing raises an alert from a Linux job', async () => {
  const { daysSinceSuccess, maxAgeDays } = await import('../performance/freshness.mjs');
  const now = new Date('2026-12-07T06:00:00Z');
  assert.equal(daysSinceSuccess([], now), Infinity);
  assert.equal(daysSinceSuccess([{ conclusion: 'success', updated_at: '2026-11-30T06:00:00Z' }, { conclusion: 'failure', updated_at: '2026-12-06T06:00:00Z' }], now), 7);
  // Last success 16 Nov: the 23 Nov miss was tolerated, the 30 Nov miss alerts.
  const last = [{ conclusion: 'success', updated_at: '2026-11-16T06:10:00Z' }];
  assert(daysSinceSuccess(last, new Date('2026-11-23T05:40:00Z')) <= maxAgeDays);
  assert(daysSinceSuccess(last, new Date('2026-11-30T05:40:00Z')) > maxAgeDays);
  // Saturday 03:17 UTC schedule, started up to 12 h late, and up to three attempts of about
  // 15 min each before a runner is acquired or the run gives up. Worst cases either way:
  const hour = 3_600_000, scheduled = Date.parse('2027-01-02T03:17:00Z'), week = 7 * 24 * hour;
  // one missed week is tolerated, whether the last success landed late and the next run is on time...
  const lateSuccess = [{ conclusion: 'success', updated_at: new Date(scheduled + 12 * hour + 1.5 * hour).toISOString() }];
  assert(daysSinceSuccess(lateSuccess, new Date(scheduled + week + 0.25 * hour)) <= maxAgeDays);
  // ...or the last success was on time and the next run is late, at its last attempt...
  const earlySuccess = [{ conclusion: 'success', updated_at: new Date(scheduled + 0.25 * hour).toISOString() }];
  assert(daysSinceSuccess(earlySuccess, new Date(scheduled + week + 13 * hour)) <= maxAgeDays);
  // ...and two missed weeks alert at the first attempt, however late the last success landed.
  assert(daysSinceSuccess(lateSuccess, new Date(scheduled + 2 * week + 0.25 * hour)) > maxAgeDays);
  const perf = workflow('performance.yml'), job = perf.jobs.freshness;
  assert.equal(job['runs-on'], 'ubuntu-24.04');
  assert.deepEqual(job.needs, 'measure');
  assert.match(job.if, /always\(\)/);
  assert.match(job.if, /needs\.measure\.result != 'success'/);
  assert.deepEqual(perf.on.schedule, [{ cron: '17 3 * * 6' }]);
});

test('the release build launches its own universal app before upload, and checks both slices', async () => {
  const { checkMinimum, minimumVersions } = await import('../release-launch-check.mjs');
  const slice = (arch, minos) => `/b/mosaic (architecture ${arch}):\nLoad command 10\n      cmd LC_BUILD_VERSION\n  cmdsize 32\n platform MACOS\n    minos ${minos}\n      sdk 15.2\n`;
  assert.deepEqual([...minimumVersions(slice('x86_64', '12.0') + slice('arm64', '12.0'))], [['x86_64', '12.0'], ['arm64', '12.0']]);
  checkMinimum('mosaic', slice('x86_64', '12.0') + slice('arm64', '12.0'));
  assert.throws(() => checkMinimum('mosaic', slice('arm64', '12.0')), /x86_64: minos missing/);
  assert.throws(() => checkMinimum('mosaic', slice('arm64', '12.0') + slice('x86_64', '13.0')), /x86_64: minos 13.0/);
  const steps = workflow('release.yml').jobs.build.steps, index = run => steps.findIndex(step => step.run?.includes(run));
  const launch = index('release-launch-check.mjs');
  assert(launch > index('package-release.mjs') && index('package-release.mjs') > index('install.sh --universal'));
  assert(launch < steps.findIndex(step => step.with?.name === 'release-assets'), 'launch before the assets are handed to signing');
});

test('a release is signed only after the dependency audit passes on its exact source', () => {
  const release = workflow('release.yml');
  const [id, audit] = Object.entries(release.jobs).find(([, job]) => job.steps?.some(step => step.run?.includes('scripts/audit-dependencies.sh')));
  assert.equal(audit['runs-on'], 'ubuntu-24.04');
  assert(release.jobs.sign.needs.includes(id), 'sign must need the audit');
  assert.equal(audit.steps[0].with.ref, '${{ needs.preflight.outputs.source }}');
  assert(!JSON.stringify(audit).includes('secrets.'), 'the audit gets no secrets');
});

test('the menu shortcut test parses with the muda version the app ships', () => {
  const lock = readFileSync(join(root, 'Cargo.lock'), 'utf8');
  const versions = [...lock.matchAll(/^name = "muda"\nversion = "([^"]+)"/gm)].map(m => m[1]);
  assert.equal(versions.length, 1, `Cargo.lock holds muda ${versions.join(' and ')}; pin the dev-dependency to Tauri's`);
  const manifest = readFileSync(join(root, 'src-tauri/Cargo.toml'), 'utf8');
  assert.match(manifest, new RegExp(`^muda = \\{ version = "=${versions[0].replaceAll('.', '\\.')}"`, 'm'));
  const cargo = YAML.parse(readFileSync(join(root, '.github/dependabot.yml'), 'utf8')).updates.find(u => u['package-ecosystem'] === 'cargo');
  assert(cargo.ignore?.some(rule => rule['dependency-name'] === 'muda'));
});

test('plugins declare no fixed version, so updates follow the commit', () => {
  // Claude Code keeps an installed plugin while its computed version is unchanged; with no declared
  // version it uses the commit SHA, so every merged change to a skill reaches /plugin update.
  const marketplace = JSON.parse(readFileSync(join(root, '.claude-plugin/marketplace.json'), 'utf8'));
  for (const entry of marketplace.plugins) {
    assert.equal(entry.version, undefined, `${entry.name}: marketplace entry pins a version`);
    const manifest = JSON.parse(readFileSync(join(root, entry.source, '.claude-plugin/plugin.json'), 'utf8'));
    assert.equal(manifest.version, undefined, `${entry.name}: plugin.json pins a version`);
  }
});

test('a repository settings file cannot loosen the user\'s change-story safety settings', () => {
  const skill = join(root, 'plugins/mosaic-review/skills/change-story');
  const settings = readFileSync(join(skill, 'reference/settings.md'), 'utf8'), main = readFileSync(join(skill, 'SKILL.md'), 'utf8');
  assert.match(settings, /`prComment`: `"never"` from any source wins/);
  assert.match(settings, /`createMissing`: `false` from any source wins/);
  assert.match(settings, /`true` that comes only from the repository file counts\s+only after you asked the user/);
  assert.match(settings, /`folder` from the repository file: before the first write, ask once/);
  for (const text of [/`prComment: "never"` and `createMissing: false` win from any source/, /`folder` in the repository settings file, once the user agreed/]) assert.match(main, text);
});

test('the merged UI coverage gate refuses source files no test loaded', async t => {
  const { unloaded, measuredSources } = await import('../coverage-unloaded.mjs');
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const ui = mkdtempSync(join(tmpdir(), 'mosaic-unloaded-'));
  t.after(() => rmSync(ui, { recursive: true, force: true }));
  mkdirSync(join(ui, 'src/ipc'), { recursive: true });
  const files = {
    'src/loaded.ts': 'export const a = 1;\n',
    'src/lazy.tsx': 'export function Lazy() { return <div />; }\n',
    'src/types.ts': 'export interface T { a: number }\nexport type U = T;\n',
    'src/shim.ts': 'export { a } from "./loaded";\nexport * from "./types";\n',
    'src/loaded.test.ts': 'import { a } from "./loaded";\n',
    'src/ipc/bindings.ts': 'export const generated = 1;\n',
    'src/env.d.ts': 'declare const x: number;\n',
  };
  for (const [path, text] of Object.entries(files)) writeFileSync(join(ui, path), text);
  assert.deepEqual(measuredSources(ui), ['src/lazy.tsx', 'src/loaded.ts', 'src/shim.ts', 'src/types.ts']);
  const covered = [join(ui, 'src/loaded.ts')];
  assert.deepEqual(await unloaded(ui, covered), { missing: ['src/lazy.tsx'], stale: [] });
  assert.deepEqual(await unloaded(ui, covered, { 'src/lazy.tsx': 'reason' }), { missing: [], stale: [] });
  assert.deepEqual(await unloaded(ui, [...covered, join(ui, 'src/lazy.tsx')], { 'src/lazy.tsx': 'reason' }), { missing: [], stale: ['src/lazy.tsx'] });
  // The real gate runs it, and every allowed exception says why.
  assert.match(readFileSync(join(root, 'ui/scripts/coverage.sh'), 'utf8'), /node \.\.\/scripts\/coverage-unloaded\.mjs \. coverage\/coverage-final\.json/);
  const policy = JSON.parse(readFileSync(join(root, 'coverage-policy.json'), 'utf8'));
  for (const reason of Object.values(policy.ui_unloaded_allowed)) assert(reason.length > 10);
  for (const metric of ['lines', 'statements', 'branches', 'functions']) assert(policy.ui_merged[metric] > 70, `ui_merged.${metric} still at the old floor`);
  assert(policy.rust.lines > 70);
});
