// Structural invariants of the GitHub workflows that no workflow run would catch until a release.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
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

test('main Check runs are never cancelled by a later push', () => {
  // Each main run gets its own group (run_id survives re-runs), so neither an in-progress nor a
  // pending main run is cancelled; other refs still cancel superseded runs.
  assert.equal(check.concurrency.group, "check-${{ github.ref == 'refs/heads/main' && github.run_id || github.ref }}");
  assert.equal(check.concurrency['cancel-in-progress'], "${{ github.ref != 'refs/heads/main' }}");
});
