// Release signing key tool (docs/PUBLISHING.md › Rotating the release key). Never prints the private
// key or embeds it in the app. It changes nothing unless asked:
//   node scripts/create-release-key.mjs <new-key-path>      write a new key there; uploads nothing
//   node scripts/create-release-key.mjs --upload <key-path>  make that key the GitHub signing secret
// A new key is written only to a durable path you choose (not a temporary directory, which macOS
// purges, and not this repository), never over an existing file, readable only by you. Upload only
// accepts a key the app already trusts (listed in src-tauri/release-public-key.hex): the secret can't
// be read back, so replacing it with an untrusted key would lose the signing key in use.
import { generateKeyPairSync, createPrivateKey, createPublicKey } from "node:crypto";
import { chmodSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
export const USAGE = `Usage:
  node scripts/create-release-key.mjs <new-key-path>      Create a key at a durable path; uploads nothing.
  node scripts/create-release-key.mjs --upload <key-path>  Upload a key listed in src-tauri/release-public-key.hex
                                                           as the release environment's signing secret.`;

const defaults = {
  root,
  generateKey: () => generateKeyPairSync("ed25519").privateKey,
  gh: (args, input) => execFileSync("gh", args, { input, stdio: ["pipe", "pipe", "pipe"] }),
  temporaryDirs: [tmpdir(), "/tmp", "/var/tmp", "/var/folders", "/private/tmp", "/private/var/tmp", "/private/var/folders"],
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

const publicHex = (privateKey) => createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
export const trustedKeys = (dir) =>
  readFileSync(join(dir, "src-tauri/release-public-key.hex"), "utf8").split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
const real = (path) => { try { return realpathSync(path); } catch { return resolve(path); } };
const inside = (path, dir) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

/** Runs the tool; returns the exit code. Every side effect goes through `deps`, for tests. */
export function main(argv, overrides = {}) {
  const deps = { ...defaults, ...overrides };
  const fail = (message, usage = false) => { deps.error(message); if (usage) deps.error(USAGE); return 1; };
  if (argv.length === 1 && !argv[0].startsWith("-")) return create(argv[0], deps, fail);
  if (argv.length === 2 && argv[0] === "--upload" && !argv[1].startsWith("-")) return upload(argv[1], deps, fail);
  return fail(argv.length ? `Unexpected arguments: ${argv.join(" ")}` : "Nothing done.", true);
}

function create(path, deps, fail) {
  const target = resolve(path);
  if (!existsSync(dirname(target))) return fail(`Folder ${dirname(target)} doesn't exist; create it first.`);
  // The folder's real path, so a symlink can't lead into a refused place.
  const where = join(real(dirname(target)), basename(target));
  if (deps.temporaryDirs.some((dir) => inside(where, real(dir)) || inside(where, resolve(dir))))
    return fail(`Refusing ${where}: temporary folders are purged. Choose durable offline storage.`);
  if (inside(where, real(deps.root))) return fail(`Refusing ${where}: never keep a private key in the repository.`);
  if (existsSync(where)) return fail(`Refusing to overwrite ${where}.`);
  const privateKey = deps.generateKey();
  try {
    writeFileSync(where, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  } catch (e) {
    return fail(`Couldn't write ${where}: ${e.message}`);
  }
  chmodSync(where, 0o600);
  deps.log(JSON.stringify({ publicKey: publicHex(privateKey), privateKey: where }));
  deps.log("Key created; nothing was uploaded. Keep the private key in offline storage and add the public key to src-tauri/release-public-key.hex.");
  return 0;
}

function upload(path, deps, fail) {
  let privateKey;
  try {
    privateKey = createPrivateKey(readFileSync(path));
  } catch (e) {
    return fail(`Couldn't read a private key from ${path}: ${e.message}`);
  }
  const key = publicHex(privateKey);
  if (!trustedKeys(deps.root).includes(key))
    return fail(`Not uploaded: public key ${key} isn't in src-tauri/release-public-key.hex, so no installed app would trust releases it signs, and the current secret can't be recovered once replaced.`);
  try {
    deps.gh(["secret", "set", "MOSAIC_RELEASE_PRIVATE_KEY", "--env", "release", "--repo", "jacquat-jonathan/mosaic"], privateKey.export({ type: "pkcs8", format: "pem" }));
  } catch (e) {
    return fail(`GitHub secret setup failed; nothing changed locally. Add MOSAIC_RELEASE_PRIVATE_KEY as a secret of the 'release' environment in repository Settings > Environments.\n${e.stderr?.toString() ?? e.message}`);
  }
  deps.log(`GitHub release secret set to the key ${key}.`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
