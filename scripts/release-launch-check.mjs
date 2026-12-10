// Runs the release-built universal app once before it is signed: both slices of both binaries must
// declare macOS 12.0, the Intel slice of the CLI must run under Rosetta, and the app must open a
// window natively and as Intel. Settings and cache go to a temporary folder; nothing is installed.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = resolve(import.meta.dirname, '..');
export const architectures = ['arm64', 'x86_64'];
export const minimumMacos = '12.0';

/** Maps each architecture in `vtool -show-build` output to its LC_BUILD_VERSION minos. */
export function minimumVersions(output) {
  const found = new Map();
  let arch;
  for (const line of output.split('\n')) {
    const header = line.match(/\(architecture (\w+)\):\s*$/);
    if (header) { arch = header[1]; continue; }
    const minos = line.match(/^\s*minos\s+(\S+)/);
    if (minos && arch) {
      assert(!found.has(arch) || found.get(arch) === minos[1], `${arch}: conflicting minos`);
      found.set(arch, minos[1]);
    }
  }
  return found;
}
/** Asserts that every required architecture is present and declares exactly the minimum macOS. */
export function checkMinimum(name, output) {
  const found = minimumVersions(output);
  for (const arch of architectures) assert.equal(found.get(arch), minimumMacos, `${name} ${arch}: minos ${found.get(arch) ?? 'missing'}, expected ${minimumMacos}`);
}

const sleep = ms => new Promise(done => setTimeout(done, ms));
async function opensWindow(app, arch, environment) {
  const command = arch ? ['/usr/bin/arch', [`-${arch}`, app]] : [app, []];
  const child = spawn(command[0], command[1], { env: environment, stdio: 'inherit' });
  let exited = null;
  child.on('exit', (code, signal) => { exited = { code, signal }; });
  try {
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      assert.equal(exited, null, `mosaic-app (${arch ?? 'native'}) exited before opening a window: ${JSON.stringify(exited)}`);
      // arch(1) execs in place, so the app keeps the child's pid; its children are checked too.
      let pids = [child.pid];
      try { pids = pids.concat(execFileSync('/usr/bin/pgrep', ['-P', String(child.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean)); } catch {}
      for (const pid of pids) {
        try {
          execFileSync('swift', [join(root, 'scripts/native-smoke/window.swift'), String(pid)], { stdio: 'ignore', timeout: 60_000 });
          return;
        } catch {}
      }
      await sleep(2000);
    }
    throw new Error(`mosaic-app (${arch ?? 'native'}) opened no window within 120 seconds`);
  } finally {
    if (exited === null) { child.kill('SIGTERM'); for (let i = 0; i < 50 && exited === null; i++) await sleep(200); if (exited === null) child.kill('SIGKILL'); }
  }
}

export async function main(bundle) {
  assert.equal(process.platform, 'darwin', 'The release launch check runs on macOS only');
  const version = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8')).version;
  const binaries = join(bundle, 'Contents/MacOS');
  for (const name of ['mosaic-app', 'mosaic']) checkMinimum(name, execFileSync('/usr/bin/vtool', ['-show-build', join(binaries, name)], { encoding: 'utf8' }));
  let intel;
  try { intel = execFileSync('/usr/bin/arch', ['-x86_64', join(binaries, 'mosaic'), '--version'], { encoding: 'utf8' }).trim(); }
  catch (error) { throw new Error(`Cannot run the Intel slice (is Rosetta installed on this runner?): ${error.stderr ?? error.message}`); }
  assert.equal(intel, `mosaic ${version}`, 'Intel CLI slice must report the app version');
  const temp = mkdtempSync(join(tmpdir(), 'mosaic-release-launch-'));
  try {
    const environment = { ...process.env, MOSAIC_SETTINGS_DIR: join(temp, 'settings'), MOSAIC_CACHE_DIR: join(temp, 'cache') };
    delete environment.MOSAIC_VAULT;
    await opensWindow(join(binaries, 'mosaic-app'), undefined, environment);
    await opensWindow(join(binaries, 'mosaic-app'), 'x86_64', environment);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  console.log(`Release app ${version}: minos ${minimumMacos} on ${architectures.join(' and ')}, Intel CLI runs, a window opens natively and as Intel.`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main(resolve(process.argv[2] ?? join(root, 'target/universal-apple-darwin/release/bundle/macos/Mosaic.app')));
