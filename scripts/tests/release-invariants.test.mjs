import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { preflight, requiredJobs, verifyChecks } from '../release-preflight.mjs';
import { releaseNotes, notesMarkdown, releaseDocument } from '../release-notes.mjs';
import { digest, signedAssets } from '../release-assets.mjs';
import { recover, draftPlan } from '../recover-release-draft.mjs';
import { main as releaseKey, trustedKeys } from '../create-release-key.mjs';
import { stageBytes, dmgSizeMiB, dmgCreateArgs } from '../package-release.mjs';
const source = resolve(import.meta.dirname, '../..');
function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'mosaic-release-test-')), root = join(temp, 'source'), remote = join(temp, 'remote.git');
  t.after(() => rmSync(temp, { recursive: true, force: true })); mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'commit.gpgsign', 'false'); git('config', 'tag.gpgsign', 'false');
  mkdirSync(join(root, 'scripts'), { recursive: true }); mkdirSync(join(root, 'src-tauri'));
  for (const f of ['release.sh', 'release-notes.mjs', 'sign-release.mjs']) cpSync(join(source, 'scripts', f), join(root, 'scripts', f));
  for (const name of ['mosaic-app', 'mosaic-cli', 'mosaic-core']) {
    mkdirSync(join(root, name, 'src'), { recursive: true });
    writeFileSync(join(root, name, 'Cargo.toml'), `[package]\nname = "${name}"\nversion.workspace = true\nedition = "2021"\n`);
    writeFileSync(join(root, name, 'src/lib.rs'), 'pub fn fixture() {}\n');
  }
  const metadata = (version, released = false) => {
    writeFileSync(join(root, 'Cargo.toml'), `[workspace]\nmembers = ["mosaic-app", "mosaic-cli", "mosaic-core"]\nresolver = "2"\n[workspace.package]\nversion = "${version}"\n`);
    writeFileSync(join(root, 'Cargo.lock'), 'version = 4\n' + ['mosaic-app', 'mosaic-cli', 'mosaic-core'].map(n => `\n[[package]]\nname = "${n}"\nversion = "${version}"\n`).join(''));
    writeFileSync(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version, identifier: 'fixture.mosaic' }, null, 2) + '\n');
    writeFileSync(join(root, 'CHANGELOG.md'), `# Changes\n\n## Unreleased\n\n${released ? `## ${version} — 2026-11-09\n\n` : ''}- A complete bullet\n  with a wrapped continuation.\n`);
  };
  metadata('0.1.0'); git('add', '.'); git('commit', '-m', 'Base');
  execFileSync('git', ['init', '--bare', remote], { stdio: 'ignore' }); git('remote', 'add', 'origin', remote); git('push', '-u', 'origin', 'main');
  return { root, git, metadata, remote };
}
function released(t) {
  const f = fixture(t); f.git('checkout', '-b', 'release/0.2.0'); f.metadata('0.2.0', true); f.git('add', '.'); f.git('commit', '-m', 'Release 0.2.0');
  f.git('tag', '-a', 'v0.2.0', '-m', 'Mosaic 0.2.0'); return f;
}
function merge(f) {
  const commit = f.git('rev-parse', 'HEAD'); f.git('checkout', 'main'); f.git('merge', '--no-ff', 'release/0.2.0', '-m', 'Merge release PR');
  const sha = f.git('rev-parse', 'HEAD'); f.git('push', 'origin', 'main', 'refs/tags/v0.2.0'); f.git('checkout', 'release/0.2.0'); return { commit, sha };
}
const checks = sha => [{ id: 12, head_sha: sha, head_branch: 'main', event: 'push', path: '.github/workflows/check.yml', run_number: 4, run_attempt: 1, status: 'completed', conclusion: 'success' }];
const jobs = () => requiredJobs.map(name => ({ name, status: 'completed', conclusion: 'success' }));
const apiFor = sha => path => path.includes('/jobs?') ? { jobs: jobs(), total_count: requiredJobs.length } : { workflow_runs: checks(sha), total_count: 1 };
test('notes preserve wrapped/nested bullets and reject silently dropped prose', () => {
  const n = releaseNotes('## Unreleased\n- Hello\n  continued\n  - nested\n\n- Next\n## Old\n- Ignore', 'Unreleased');
  assert.equal(notesMarkdown(n.notes), '- Hello\n  continued\n  - nested\n- Next');
  assert.throws(() => releaseNotes('## Unreleased\n- One\nLost prose', 'Unreleased'), /Unsupported/);
  assert.throws(() => releaseNotes('## 0.1.0 — bad\n- One', '0.1.0'), /Malformed/);
  assert.throws(() => releaseNotes('## 0.1.0 — 2026-11-09\n- One\n## 0.1.0 — bad\n- Two', '0.1.0'), /Expected one/);
});
test('local metadata passes but is explicitly not publication proof', t => {
  const f = released(t); assert.equal(preflight({ cwd: f.root, tag: 'v0.2.0', local: true }).mode, 'local-metadata-only');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0' }));
});
test('rejects lightweight tag, wrong subject, version and changelog mismatch', t => {
  const f = released(t);
  f.git('tag', '-d', 'v0.2.0'); f.git('tag', 'v0.2.0');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', local: true }), /annotated/);
  f.git('commit', '--amend', '-m', 'Not a release'); f.git('tag', '-fa', 'v0.2.0', '-m', 'tag');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', local: true }), /title/);
  f.git('commit', '--amend', '-m', 'Release 0.2.0');
  writeFileSync(join(f.root, 'src-tauri/tauri.conf.json'), '{"version":"0.3.0"}'); f.git('add', '.'); f.git('commit', '--amend', '--no-edit'); f.git('tag', '-fa', 'v0.2.0', '-m', 'tag');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', local: true }), /version mismatch/);
  f.metadata('0.2.0', false); f.git('add', '.'); f.git('commit', '--amend', '--no-edit'); f.git('tag', '-fa', 'v0.2.0', '-m', 'tag');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', local: true }), /Unreleased/);
});
test('exact release commit survives merge; checks bind earliest containing main merge', t => {
  const f = released(t), { commit, sha } = merge(f);
  f.git('checkout', 'main'); f.git('commit', '--allow-empty', '-m', 'Later work'); f.git('push', 'origin', 'main'); f.git('checkout', 'release/0.2.0');
  const result = preflight({ cwd: f.root, tag: 'v0.2.0', api: apiFor(sha) });
  assert.equal(result.commit, commit); assert.equal(result.merge, sha); assert.notEqual(result.main, sha);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: () => { throw Error('API unavailable'); } }), /API unavailable/);
  f.git('tag', '-fa', 'v0.2.0', '-m', 'Changed annotation');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: apiFor(sha) }), /Remote tag object/);
});
test('checks only vouch for the release when its main merge has the same tree', t => {
  const f = released(t); f.git('checkout', 'main'); writeFileSync(join(f.root, 'other.txt'), 'merged first\n');
  f.git('add', 'other.txt'); f.git('commit', '-m', 'Other work'); f.git('checkout', 'release/0.2.0');
  const { sha } = merge(f);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: apiFor(sha) }), /tree differs/);
});
test('checks fail closed for pending/latest failures/missing shards/wrong source', () => {
  const sha = 'a'.repeat(40), r = checks(sha); verifyChecks(r, jobs(), sha);
  assert.throws(() => verifyChecks([...r, { ...r[0], run_number: 5, conclusion: 'failure' }], jobs(), sha));
  assert.throws(() => verifyChecks(r, jobs().slice(1), sha), /Required/);
  assert.throws(() => verifyChecks(r, jobs(), 'b'.repeat(40)), /No main/);
});
test('preparation makes local annotated tag only and preserves complete notes', t => {
  const f = fixture(t); f.git('checkout', '-b', 'release/0.2.0');
  execFileSync('bash', ['scripts/release.sh', '0.2.0'], { cwd: f.root, env: { ...process.env, PATH: `${resolve(process.execPath, '..')}:${process.env.PATH}` }, stdio: 'pipe' });
  assert.equal(f.git('show', '-s', '--format=%s'), 'Release 0.2.0');
  assert.equal(f.git('cat-file', '-t', 'v0.2.0'), 'tag');
  assert.match(f.git('for-each-ref', '--format=%(contents)', 'refs/tags/v0.2.0'), /wrapped continuation/);
  assert.equal(f.git('ls-remote', 'origin', 'refs/tags/v0.2.0'), '');
  preflight({ cwd: f.root, tag: 'v0.2.0', local: true });
});
test('preparation rejects unmerged source and leaves repository untouched', t => {
  const f = fixture(t); f.git('checkout', '-b', 'release/0.2.0'); writeFileSync(join(f.root, 'mosaic-core/src/lib.rs'), 'pub fn unmerged() {}'); f.git('add', '.'); f.git('commit', '-m', 'Unmerged code');
  const sha = f.git('rev-parse', 'HEAD'); assert.throws(() => execFileSync('bash', ['scripts/release.sh', '0.2.0'], { cwd: f.root, stdio: 'pipe' }));
  assert.equal(f.git('rev-parse', 'HEAD'), sha); assert.equal(f.git('status', '--porcelain'), '');
});
function assets(t) {
  const f = fixture(t), dir = join(f.root, 'assets'); mkdirSync(dir); f.metadata('0.1.0', true);
  const sourceNotes = releaseNotes(readFileSync(join(f.root, 'CHANGELOG.md'), 'utf8'), '0.1.0');
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(join(f.root, 'src-tauri/release-public-key.hex'), publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex'));
  const archive = 'Mosaic-0.1.0-universal.tar.gz', dmg = 'Mosaic-0.1.0-universal.dmg';
  writeFileSync(join(dir, archive), 'fixture archive'); writeFileSync(join(dir, dmg), 'fixture dmg');
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: '0.1.0', bundle_id: 'fixture.mosaic', archive, sha256: digest(Buffer.from('fixture archive')), size: 15, dmg, dmg_sha256: digest(Buffer.from('fixture dmg')), dmg_size: 11, minimum_macos: '12.0', architectures: ['arm64', 'x86_64'], ...sourceNotes }));
  writeFileSync(join(dir, 'SHA256SUMS'), `${digest(Buffer.from('fixture dmg'))}  ${dmg}\n${digest(Buffer.from('fixture archive'))}  ${archive}\n`);
  writeFileSync(join(dir, 'release-notes.md'), releaseDocument(sourceNotes.notes));
  execFileSync(process.execPath, [join(f.root, 'scripts/sign-release.mjs'), dir], { env: { ...process.env, MOSAIC_RELEASE_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }), MOSAIC_RELEASE_KEY_FILE: '' }, stdio: 'pipe' });
  return { ...f, dir, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
test('real signing validates fixture keys and rejects modified bytes', t => {
  const f = assets(t); assert.equal(signedAssets(f.root, f.dir, '0.1.0').size, 5);
  writeFileSync(join(f.dir, 'Mosaic-0.1.0-universal.dmg'), 'tampered'); assert.throws(() => signedAssets(f.root, f.dir, '0.1.0'), /DMG hash/);
});
test('the DMG is covered by the signature, not only by the unsigned SHA256SUMS', t => {
  const f = assets(t), dmg = join(f.dir, 'Mosaic-0.1.0-universal.dmg');
  const manifest = JSON.parse(readFileSync(join(f.dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.dmg, 'Mosaic-0.1.0-universal.dmg'); assert.equal(manifest.dmg_sha256, digest(readFileSync(dmg)));
  // Replacing the DMG and rewriting SHA256SUMS to match is still refused.
  writeFileSync(dmg, 'swapped dmg');
  writeFileSync(join(f.dir, 'SHA256SUMS'), `${digest(Buffer.from('swapped dmg'))}  Mosaic-0.1.0-universal.dmg\n${manifest.sha256}  Mosaic-0.1.0-universal.tar.gz\n`);
  assert.throws(() => signedAssets(f.root, f.dir, '0.1.0'), /DMG hash/);
  // And signing refuses a manifest that does not name the DMG.
  delete manifest.dmg_sha256; writeFileSync(join(f.dir, 'manifest.json'), JSON.stringify(manifest)); rmSync(join(f.dir, 'manifest.sig'));
  writeFileSync(dmg, 'fixture dmg');
  const sign = spawnSync(process.execPath, [join(f.root, 'scripts/sign-release.mjs'), f.dir], { env: { ...process.env, MOSAIC_RELEASE_PRIVATE_KEY: f.key, MOSAIC_RELEASE_KEY_FILE: '' }, encoding: 'utf8' });
  assert.notEqual(sign.status, 0); assert.match(sign.stderr, /the DMG doesn't match its manifest/);
});
test('draft inspection/resume is idempotent, never clobbers and refuses published assets', t => {
  const f = assets(t), expected = signedAssets(f.root, f.dir, '0.1.0'), uploads = [], remoteBytes = new Map();
  let failUpload = true;
  let release = { id: 1, tag_name: 'v0.1.0', draft: true, published_at: null, assets: [] };
  const gh = (args, binary) => {
    if (args[0] === 'api') {
      if (binary) return remoteBytes.get(Number(args[1].split('/').at(-1)));
      return JSON.stringify(args[1].includes('?') ? [release] : release);
    }
    assert(!args.includes('--clobber'));
    if (args[1] === 'upload') { if (uploads.length === 2 && failUpload) { failUpload = false; throw Error('Interrupted upload'); } const name = args[3].split('/').at(-1), id = release.assets.length + 1; uploads.push(name); release.assets.push({ name, id }); remoteBytes.set(id, expected.get(name)); }
    else if (args[1] === 'edit') { release.draft = false; release.published_at = 'now'; }
    else throw Error('Unexpected mutation');
    return '';
  };
  const opts = { root: f.root, dir: f.dir, tag: 'v0.1.0', gh, verifySource: () => ({}) };
  assert.equal(recover(opts).missing.length, 5); assert.equal(uploads.length, 0);
  assert.throws(() => recover({ ...opts, apply: true }), /Interrupted upload/);
  assert.equal(uploads.length, 2);
  recover({ ...opts, apply: true }); assert.equal(uploads.length, 5);
  recover({ ...opts, apply: true }); assert.equal(uploads.length, 5);
  recover({ ...opts, apply: true, publish: true });
  assert.throws(() => recover({ ...opts, apply: true }), /immutable/);
  assert.throws(() => draftPlan({ draft: true, assets: [{ id: 1, name: [...expected.keys()][0] }] }, expected, new Map([[1, Buffer.from('different')]])), /differs/);
});

test('release API failures never become permission to create or publish', t => {
  const f = assets(t);
  assert.throws(() => recover({ root: f.root, dir: f.dir, tag: 'v0.1.0', apply: true,
    verifySource: () => ({}), gh: args => { assert.equal(args[0], 'api'); throw Error('Denied'); } }), /Denied/);
});

test('publication refuses artifact notes not derived from tagged changelog', t => {
  const f = assets(t);
  writeFileSync(join(f.dir, 'release-notes.md'), '- Stale release notes\n');
  assert.throws(() => signedAssets(f.root, f.dir, '0.1.0'), /Publication notes/);
  const sourceNotes = releaseNotes(readFileSync(join(f.root, 'CHANGELOG.md'), 'utf8'), '0.1.0');
  writeFileSync(join(f.dir, 'release-notes.md'), releaseDocument(sourceNotes.notes));
  const manifest = JSON.parse(readFileSync(join(f.dir, 'manifest.json'), 'utf8'));
  manifest.notes = ['Stale manifest notes'];
  writeFileSync(join(f.dir, 'manifest.json'), JSON.stringify(manifest));
  assert.throws(() => signedAssets(f.root, f.dir, '0.1.0'), /Manifest notes/);
});
test('preparation accepts parser-supported whitespace on Unreleased heading', t => {
  const f = fixture(t); f.git('checkout', '-b', 'release/0.2.0');
  const path = join(f.root, 'CHANGELOG.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace('## Unreleased\n', '## Unreleased  \n'));
  f.git('add', '.'); f.git('commit', '-m', 'Release note preparation');
  execFileSync('bash', ['scripts/release.sh', '0.2.0'], { cwd: f.root, env: { ...process.env, PATH: `${resolve(process.execPath, '..')}:${process.env.PATH}` }, stdio: 'pipe' });
  preflight({ cwd: f.root, tag: 'v0.2.0', local: true });
});

test('preflight rejects inconsistent or incomplete API counts', t => {
  const f = released(t), { sha } = merge(f);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: () => ({ workflow_runs: checks(sha), total_count: 2 }) }), /truncated/);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: path => path.includes('/jobs?') ? { jobs: jobs(), total_count: requiredJobs.length - 1 } : { workflow_runs: checks(sha), total_count: 1 } }), /Inconsistent jobs/);
});

function keyTool(t) {
  const temp = mkdtempSync(join(tmpdir(), 'mosaic-key-test-')), repo = join(temp, 'repo'), vault = join(temp, 'vault'), purged = join(temp, 'purged');
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  for (const dir of [join(repo, 'src-tauri'), vault, purged]) mkdirSync(dir, { recursive: true });
  const key = generateKeyPairSync('ed25519').privateKey, other = generateKeyPairSync('ed25519').privateKey;
  const hex = k => Buffer.from(k.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  writeFileSync(join(repo, 'src-tauri/release-public-key.hex'), `# keys\n${hex(key)}  # current\n`);
  const gh = [], out = [], err = [];
  let generated = 0;
  const deps = { root: repo, temporaryDirs: [purged], generateKey: () => { generated++; return other; }, gh: (args, input) => gh.push({ args, input: String(input) }), log: l => out.push(l), error: l => err.push(l) };
  const run = (...argv) => releaseKey(argv, deps);
  const pem = k => k.export({ type: 'pkcs8', format: 'pem' });
  return { repo, vault, purged, key, other, hex, gh, out, err, deps, run, pem, generated: () => generated };
}
test('release key tool with no arguments changes nothing and prints usage', t => {
  const k = keyTool(t);
  assert.equal(k.run(), 1);
  assert.equal(k.generated(), 0); assert.deepEqual(k.gh, []);
  assert.match(k.err.join('\n'), /Usage:/);
  // The old standby flag no longer does anything on its own, nor do unknown flags.
  for (const argv of [['--next'], ['--upload'], ['--next', join(k.vault, 'a.pem')], ['a', 'b']]) assert.equal(k.run(...argv), 1);
  assert.equal(k.generated(), 0); assert.deepEqual(k.gh, []);
});
test('release key tool creates a key only at a new, durable, private path and never uploads it', t => {
  const k = keyTool(t), path = join(k.vault, 'standby.pem');
  assert.equal(k.run(path), 0);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, 'utf8'), k.pem(k.other));
  assert.equal(JSON.parse(k.out[0]).publicKey, k.hex(k.other));
  assert.ok(!k.out.join('').includes('PRIVATE KEY'));
  assert.deepEqual(k.gh, []);
  // Never over an existing file, in a purged temporary folder (also via a symlink), in the repository, or in a missing folder.
  symlinkSync(k.purged, join(k.vault, 'link'));
  for (const bad of [path, join(k.purged, 'k.pem'), join(k.vault, 'link', 'k.pem'), join(k.repo, 'k.pem'), join(k.vault, 'missing', 'k.pem')]) {
    k.err.length = 0;
    assert.equal(k.run(bad), 1, bad);
    assert.match(k.err[0], /Refusing|doesn't exist/);
  }
  assert.equal(readFileSync(path, 'utf8'), k.pem(k.other));
  assert.ok(!existsSync(join(k.purged, 'k.pem')) && !existsSync(join(k.repo, 'k.pem')));
  assert.equal(k.generated(), 1);
  // The real defaults refuse the OS temporary folder and this repository.
  const stubs = { generateKey: k.deps.generateKey, gh: k.deps.gh, log: k.deps.log, error: k.deps.error };
  for (const bad of [join(tmpdir(), `mosaic-key-${process.pid}.pem`), join(source, `mosaic-key-${process.pid}.pem`)]) {
    assert.equal(releaseKey([bad], stubs), 1);
    assert.ok(!existsSync(bad));
  }
});
test('release key tool uploads only an explicitly given key the app already trusts', t => {
  const k = keyTool(t), trusted = join(k.vault, 'current.pem'), untrusted = join(k.vault, 'new.pem');
  writeFileSync(trusted, k.pem(k.key)); writeFileSync(untrusted, k.pem(k.other));
  assert.deepEqual(trustedKeys(k.repo), [k.hex(k.key)]);
  assert.equal(k.run('--upload', untrusted), 1);
  assert.match(k.err.join('\n'), /isn't in src-tauri\/release-public-key\.hex/);
  assert.equal(k.run('--upload', join(k.vault, 'missing.pem')), 1);
  assert.deepEqual(k.gh, []);
  assert.equal(k.run('--upload', trusted), 0);
  assert.deepEqual(k.gh, [{ args: ['secret', 'set', 'MOSAIC_RELEASE_PRIVATE_KEY', '--env', 'release', '--repo', 'jacquat-jonathan/mosaic'], input: k.pem(k.key) }]);
  assert.ok(!k.out.join('').includes('PRIVATE KEY'));
  k.deps.gh = () => { throw Object.assign(new Error('boom'), { stderr: Buffer.from('HTTP 403') }); };
  assert.equal(k.run('--upload', trusted), 1);
  assert.match(k.err.at(-1), /HTTP 403/);
  assert.equal(k.generated(), 0);
});
test('the trusted key list the release key tool checks is the one the app ships', () => {
  assert.ok(trustedKeys(source).length >= 1);
  for (const key of trustedKeys(source)) assert.match(key, /^[0-9a-f]{64}$/);
});
test('a main that moved forward after the checkout fetched it still passes; a rewritten one fails', t => {
  const f = released(t), { sha } = merge(f);
  // Another PR merges into main on the remote; this checkout's origin/main stays at the merge.
  f.git('checkout', 'main'); f.git('commit', '--allow-empty', '-m', 'Merged meanwhile'); f.git('push', 'origin', 'main');
  const newer = f.git('rev-parse', 'HEAD'); f.git('update-ref', 'refs/remotes/origin/main', sha); f.git('checkout', 'release/0.2.0');
  const compared = [];
  const api = status => path => {
    if (path.includes('/compare/')) { compared.push(path); return { status, behind_by: status === 'ahead' ? 0 : 1 }; }
    return apiFor(sha)(path);
  };
  const result = preflight({ cwd: f.root, tag: 'v0.2.0', api: api('ahead') });
  assert.equal(result.merge, sha); assert.equal(result.main, sha);
  assert.deepEqual(compared, [`repos/jacquat-jonathan/mosaic/compare/${sha}...${newer}`]);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: api('diverged') }), /not a fast-forward/);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: api('behind') }), /not a fast-forward/);
});
test('pre-tag preflight checks the merged release before its tag is pushed', t => {
  const f = released(t), commit = f.git('rev-parse', 'HEAD');
  f.git('checkout', 'main'); f.git('merge', '--no-ff', 'release/0.2.0', '-m', 'Merge release PR');
  const sha = f.git('rev-parse', 'HEAD'); f.git('push', 'origin', 'main'); f.git('checkout', 'release/0.2.0');
  assert.equal(f.git('ls-remote', 'origin', 'refs/tags/v0.2.0'), '');
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', api: apiFor(sha) }), /Remote tag object/);
  const result = preflight({ cwd: f.root, tag: 'v0.2.0', preTag: true, api: apiFor(sha) });
  assert.equal(result.mode, 'pre-tag-publication-preflight'); assert.equal(result.merge, sha); assert.equal(result.commit, commit);
  // Everything else still runs: a red main Check fails.
  const red = path => path.includes('/jobs?') ? { jobs: jobs().map((j, i) => i ? j : { ...j, conclusion: 'cancelled' }), total_count: requiredJobs.length } : apiFor(sha)(path);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', preTag: true, api: red }), /Required job not successful/);
  assert.throws(() => preflight({ cwd: f.root, tag: 'v0.2.0', local: true, preTag: true }), /not both/);
  const cli = spawnSync(process.execPath, [resolve(source, 'scripts/release-preflight.mjs'), 'v0.2.0', '--bogus'], { cwd: f.root, encoding: 'utf8' });
  assert.match(cli.stderr, /--pre-tag/);
});
test('DMG packaging computes explicit volume headroom without following symlinks', t => {
  const temp = mkdtempSync(join(tmpdir(), 'mosaic-dmg-size-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const stage = join(temp, 'stage'), big = join(temp, 'outside');
  mkdirSync(join(stage, 'Mosaic.app/Contents/MacOS'), { recursive: true });
  mkdirSync(big, { recursive: true });
  writeFileSync(join(stage, 'Mosaic.app/Contents/MacOS/mosaic-app'), Buffer.alloc(3 * 1024 * 1024));
  writeFileSync(join(stage, 'Read me.txt'), 'hello\n');
  // A large external target behind a symlink (like /Applications) must not inflate stageBytes.
  writeFileSync(join(big, 'huge.bin'), Buffer.alloc(20 * 1024 * 1024));
  symlinkSync(big, join(stage, 'Applications'));
  const bytes = stageBytes(stage);
  assert.ok(bytes >= 3 * 1024 * 1024 && bytes < 4 * 1024 * 1024, `unexpected staged size ${bytes}`);
  const sizeMiB = dmgSizeMiB(stage);
  assert.equal(sizeMiB, 68);
  assert.deepEqual(dmgCreateArgs({ version: '1.1.1', stage, output: '/tmp/Mosaic-1.1.1-universal.dmg' }), [
    'create', '-volname', 'Mosaic 1.1.1', '-srcfolder', stage, '-size', '68m', '-format', 'UDZO', '/tmp/Mosaic-1.1.1-universal.dmg',
  ]);
});
