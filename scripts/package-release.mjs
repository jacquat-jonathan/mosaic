// Packages an already-built universal app: the DMG, the update archive, its manifest and checksums.
// It needs no key: scripts/sign-release.mjs signs the manifest, in CI in a separate protected job.
// Locally, with MOSAIC_RELEASE_PRIVATE_KEY or MOSAIC_RELEASE_KEY_FILE set, it signs right after.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, symlinkSync, readdirSync, lstatSync, realpathSync, rmSync, statSync, createReadStream } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { releaseNotes, releaseDocument } from "./release-notes.mjs";

const BLOCK = 4096, MiB = 1024 * 1024;
// Walk the staged folder without following symlinks (such as the /Applications link).
export function stageBytes(dir) {
  let bytes = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name), stat = lstatSync(path);
    if (stat.isDirectory()) bytes += BLOCK + stageBytes(path);
    else bytes += Math.max(BLOCK, Math.ceil(stat.size / BLOCK) * BLOCK);
  }
  return bytes;
}
// Give hdiutil explicit volume headroom: its auto-sized temporary image can run out of space on
// macOS 15 before -format UDZO compresses unused blocks away.
export const dmgSizeMiB = dir => Math.max(64, Math.ceil((stageBytes(dir) * 1.25) / MiB) + 64);
export const dmgCreateArgs = ({ version, stage, output, sizeMiB = dmgSizeMiB(stage) }) =>
  ["create", "-volname", `Mosaic ${version}`, "-srcfolder", stage, "-size", `${sizeMiB}m`, "-format", "UDZO", output];

async function main() {
  const root = resolve(import.meta.dirname, "..");
  const config = JSON.parse(readFileSync(join(root, "src-tauri/tauri.conf.json")));
  const version = config.version;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  const bundle = resolve(process.argv[2] ?? join(root, "target/universal-apple-darwin/release/bundle/macos/Mosaic.app"));
  const run = (cmd, args) => execFileSync(cmd, args, {encoding:"utf8", stdio:["ignore","pipe","pipe"]}).trim();
  const plist = field => run("/usr/bin/plutil", ["-extract", field, "raw", "-o", "-", join(bundle,"Contents/Info.plist")]);
  assert.equal(plist("CFBundleIdentifier"), config.identifier);
  assert.equal(plist("CFBundleShortVersionString"), version);
  assert.equal(plist("LSMinimumSystemVersion"), "12.0");
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  for (const binary of ["mosaic-app", "mosaic"]) {
    const architectures = run("/usr/bin/lipo",["-archs",join(bundle,"Contents/MacOS",binary)]);
    assert(architectures.includes("arm64") && architectures.includes("x86_64"), "Both app and CLI must be universal");
  }
  assert.equal(run(join(bundle,"Contents/MacOS/mosaic"),["--version"]),`mosaic ${version}`,"Bundled CLI must match the app version");
  // Refuse package links that escape its app, even when codesign accepts them.
  function inspect(dir) { for(const name of readdirSync(dir)) { const path=join(dir,name), stat=lstatSync(path); if(stat.isSymbolicLink()) assert(realpathSync(path).startsWith(bundle+"/"), `Escaping package symlink: ${path}`); else if(stat.isDirectory()) inspect(path); } }
  inspect(bundle);
  const changelog = readFileSync(join(root,"CHANGELOG.md"),"utf8");
  const { date, notes } = releaseNotes(changelog, version);
  const releases = join(root,"target/releases"); mkdirSync(releases,{recursive:true});
  const out = join(releases,`v${version}`); mkdirSync(out); // Refuse to overwrite a previous package.
  const dmg = `Mosaic-${version}-universal.dmg`, archive = `Mosaic-${version}-universal.tar.gz`;
  const stage = mkdtempSync(join(tmpdir(),"mosaic-dmg-"));
  try {
    run("/usr/bin/ditto",[bundle,join(stage,"Mosaic.app")]);
    symlinkSync("/Applications",join(stage,"Applications"));
    writeFileSync(join(stage,"Read me.txt"),"Drag Mosaic.app to Applications, then open it there.\nMosaic is ad-hoc signed, not notarized by Apple. If macOS cannot verify the developer, use System Settings > Privacy & Security > Open Anyway for Mosaic. Never override a malware warning or disable Gatekeeper.\nNo build tools required. Choose your notes folder after launch. AI features are optional.\n");
    run("/usr/bin/hdiutil", dmgCreateArgs({ version, stage, output: join(out, dmg) }));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  execFileSync("/usr/bin/tar",["-czf",join(out,archive),"-C",dirname(bundle),"Mosaic.app"],{env:{...process.env,COPYFILE_DISABLE:"1"},stdio:["ignore","pipe","pipe"]});
  const sha = async path => { const hash=createHash("sha256"); for await(const chunk of createReadStream(path)) hash.update(chunk); return hash.digest("hex"); };
  const archiveHash = await sha(join(out,archive)), dmgHash = await sha(join(out,dmg));
  // The DMG is the first-install path: its name, hash and size are signed with the manifest too.
  const manifest = Buffer.from(JSON.stringify({version,bundle_id:config.identifier,minimum_macos:"12.0",architectures:["arm64","x86_64"],archive,sha256:archiveHash,size:statSync(join(out,archive)).size,dmg,dmg_sha256:dmgHash,dmg_size:statSync(join(out,dmg)).size,date,notes})+"\n");
  writeFileSync(join(out,"manifest.json"),manifest);
  writeFileSync(join(out,"SHA256SUMS"),`${dmgHash}  ${dmg}\n${archiveHash}  ${archive}\n`);
  writeFileSync(join(out,"release-notes.md"),releaseDocument(notes));
  console.log(`Packaged release assets: ${out}`);
  if (process.env.MOSAIC_RELEASE_PRIVATE_KEY || process.env.MOSAIC_RELEASE_KEY_FILE)
    execFileSync(process.execPath, [join(root, "scripts/sign-release.mjs"), out], { stdio: "inherit" });
  else console.log("Not signed yet: run scripts/sign-release.mjs before publishing.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
