// The file tree patched after a change equals the tree listed again in full.
import { expect, test } from "vitest";
import type { Entry } from "../ipc/types";
import { parentOf } from "../paths";
import { MAX_PATCH_LISTINGS, foldersToWalk, patchTree, planTreePatch } from "./treePatch";

/** A vault on "disk": path → is a folder. Lists like the core: folders first, then by lowercase name. */
class Disk {
  nodes = new Map<string, boolean>();
  /** Folders the whole listing names without walking into (a symlinked folder). */
  linked = new Set<string>();
  listings = 0;

  add(path: string, isDir = false) {
    for (let p = parentOf(path); p; p = parentOf(p)) this.nodes.set(p, true);
    this.nodes.set(path, isDir);
  }
  remove(path: string) {
    for (const p of [...this.nodes.keys()]) if (p === path || p.startsWith(`${path}/`)) this.nodes.delete(p);
  }
  move(from: string, to: string) {
    const moved = [...this.nodes].filter(([p]) => p === from || p.startsWith(`${from}/`));
    this.remove(from);
    for (const [p, isDir] of moved) this.add(to + p.slice(from.length), isDir);
  }
  private entry = (path: string): Entry =>
    ({ path, name: path.slice(path.lastIndexOf("/") + 1), is_dir: this.nodes.get(path)!, kind: "markdown" }) as Entry;
  private children(dir: string): Entry[] {
    return [...this.nodes.keys()]
      .filter((p) => parentOf(p) === dir)
      .map(this.entry)
      .sort((a, b) => {
        const [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
        return Number(b.is_dir) - Number(a.is_dir) || (x < y ? -1 : x > y ? 1 : 0);
      });
  }
  private walk(dir: string): Entry[] {
    return this.children(dir).flatMap((e) => (e.is_dir && !this.linked.has(e.path) ? [e, ...this.walk(e.path)] : [e]));
  }
  whole(): Entry[] {
    return this.walk("");
  }
  /** Like the core's `list_tree`: a folder that isn't there is an error, a linked one gives nothing. */
  inTree(dir: string, recursive: boolean): Entry[] {
    this.listings++;
    if (dir && this.nodes.get(dir) !== true) throw new Error(`not found: ${dir}`);
    for (let d = dir; d; d = parentOf(d)) if (this.linked.has(d)) return [];
    return recursive ? this.walk(dir) : this.children(dir);
  }
}

/** One patch, as `refreshPaths` runs it. `null` when it asks for a whole listing. */
function patched(disk: Disk, entries: Entry[], paths: string[]): Entry[] | null {
  const plan = planTreePatch(entries, paths);
  if (!plan) return null;
  const listings = plan.map((dir) => [dir, disk.inTree(dir, false)] as [string, Entry[]]);
  const walked = foldersToWalk(entries, listings, paths);
  if (walked.length > MAX_PATCH_LISTINGS) return null;
  return patchTree(
    entries,
    listings,
    walked.map((dir) => [dir, disk.inTree(dir, true)] as [string, Entry[]]),
  );
}

const pathsOf = (entries: Entry[]) => entries.map((e) => (e.is_dir ? `${e.path}/` : e.path));

function vault(): Disk {
  const disk = new Disk();
  for (const file of ["Home.md", "Projects/Plan.md", "Projects/2026/Q1.md", "Projects/2026/Notes/a.md", "Inbox/x.md"])
    disk.add(file);
  disk.add("Empty", true);
  return disk;
}

test("a changed note lists its folder, not the vault", () => {
  const disk = vault();
  const before = disk.whole();
  disk.add("Projects/2026/Q2.md");
  disk.listings = 0;
  const after = patched(disk, before, ["Projects/2026/Q2.md"])!;
  expect(disk.listings).toBe(1);
  expect(pathsOf(after)).toEqual(pathsOf(disk.whole()));
  // What didn't change is the same object, so rows that didn't change aren't drawn again.
  const home = before.find((e) => e.path === "Home.md");
  expect(after.find((e) => e.path === "Home.md")).toBe(home);
});

test("a new folder comes with everything inside it, even when only the folder is reported", () => {
  const disk = vault();
  const before = disk.whole();
  for (const file of ["Clone/README.md", "Clone/src/deep/a.md", "Clone/src/b.md"]) disk.add(file);
  expect(pathsOf(patched(disk, before, ["Clone"])!)).toEqual(pathsOf(disk.whole()));
  // The same when the watcher names every path instead.
  const named = ["Clone", "Clone/README.md", "Clone/src", "Clone/src/deep", "Clone/src/deep/a.md", "Clone/src/b.md"];
  disk.listings = 0;
  expect(pathsOf(patched(disk, before, named)!)).toEqual(pathsOf(disk.whole()));
  expect(disk.listings).toBe(2);
});

test("a deleted folder takes what was inside it, with one listing however many paths are reported", () => {
  const disk = vault();
  const before = disk.whole();
  disk.remove("Projects");
  disk.listings = 0;
  const reported = before.filter((e) => e.path.startsWith("Projects")).map((e) => e.path);
  expect(reported.length).toBeGreaterThan(4);
  expect(pathsOf(patched(disk, before, reported)!)).toEqual(pathsOf(disk.whole()));
  expect(disk.listings).toBe(1);
});

test("a moved folder leaves its old place and appears in the new one", () => {
  const disk = vault();
  const before = disk.whole();
  disk.move("Projects/2026", "Inbox/Archive/2026");
  const after = patched(disk, before, ["Projects/2026", "Inbox/Archive/2026"])!;
  expect(pathsOf(after)).toEqual(pathsOf(disk.whole()));
  expect(pathsOf(after)).toContain("Inbox/Archive/2026/Notes/a.md");
});

test("a rename that only changes the case replaces the entry", () => {
  const disk = vault();
  const before = disk.whole();
  disk.move("Projects", "projects");
  const after = patched(disk, before, ["Projects", "projects"])!;
  expect(pathsOf(after)).toEqual(pathsOf(disk.whole()));
  expect(pathsOf(after)).toContain("projects/2026/Q1.md");
  expect(pathsOf(after).some((p) => p.startsWith("Projects"))).toBe(false);
});

test("a folder replaced under the same name is listed again with everything inside it", () => {
  const disk = vault();
  const before = disk.whole();
  disk.remove("Projects");
  for (const file of ["Projects/2026/Other.md", "Projects/New/n.md"]) disk.add(file);
  expect(pathsOf(patched(disk, before, ["Projects"])!)).toEqual(pathsOf(disk.whole()));
});

test("a folder that became a note, and a note that became a folder", () => {
  const disk = vault();
  const before = disk.whole();
  disk.remove("Inbox");
  disk.add("Inbox");
  disk.remove("Home.md");
  disk.add("Home.md/inner.md");
  expect(pathsOf(patched(disk, before, ["Inbox", "Home.md"])!)).toEqual(pathsOf(disk.whole()));
});

test("a linked folder is named but nothing inside it is listed, as in the whole listing", () => {
  const disk = vault();
  const before = disk.whole();
  for (const file of ["Linked/a.md", "Linked/sub/b.md"]) disk.add(file);
  disk.linked.add("Linked");
  const after = patched(disk, before, ["Linked"])!;
  expect(pathsOf(after)).toEqual(pathsOf(disk.whole()));
  expect(pathsOf(after).filter((p) => p.startsWith("Linked"))).toEqual(["Linked/"]);
  // Reported again once the tree has it: still nothing inside.
  expect(pathsOf(patched(disk, after, ["Linked", "Linked/a.md"])!)).toEqual(pathsOf(disk.whole()));
});

test("too many folders, or the vault's root, ask for a whole listing", () => {
  const disk = new Disk();
  for (let i = 0; i <= MAX_PATCH_LISTINGS; i++) disk.add(`F${i}/a.md`);
  const entries = disk.whole();
  const some = (n: number) => Array.from({ length: n }, (_, i) => `F${i}/new.md`);
  expect(planTreePatch(entries, some(MAX_PATCH_LISTINGS))).toHaveLength(MAX_PATCH_LISTINGS);
  expect(planTreePatch(entries, some(MAX_PATCH_LISTINGS + 1))).toBeNull();
  expect(planTreePatch(entries, [""])).toBeNull();
  expect(planTreePatch(entries, [])).toEqual([]);
});

test("after any run of changes, the patched tree is the tree listed in full", () => {
  // A fixed sequence of pseudo-random numbers: a failure repeats.
  let seed = 12345;
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const names = ["a", "B", "c", "Notes", "notes", "Z", "x.md", "Y.md", "note.md"];
  const pick = <T>(list: T[]) => list[random(list.length)];
  let fallbacks = 0;
  for (let round = 0; round < 40; round++) {
    const disk = vault();
    let entries = disk.whole();
    for (let step = 0; step < 30; step++) {
      const paths: string[] = [];
      // One to three changes land in the same batch, as when an agent works fast.
      for (let change = random(3); change >= 0; change--) {
        const all = [...disk.nodes.keys()];
        const folders = ["", ...all.filter((p) => disk.nodes.get(p))];
        const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
        const kind = random(6);
        if (kind === 0) {
          const path = join(pick(folders), pick(names));
          if (disk.nodes.get(path) !== true) disk.add(path);
          paths.push(path);
        } else if (kind === 1) {
          // A folder with content appears at once (moved in from outside): only its top is reported.
          const top = join(pick(folders), pick(names));
          if (!disk.nodes.has(top)) {
            disk.add(join(top, "in/deep.md"));
            disk.add(join(top, "top.md"));
            paths.push(top);
          }
        } else if (kind === 2 && all.length) {
          const path = pick(all);
          disk.remove(path);
          paths.push(path);
        } else if (kind === 3 && all.length) {
          const from = pick(all);
          const to = join(pick(folders), pick(names));
          if (!disk.nodes.has(to) && !to.startsWith(`${from}/`) && to !== from) {
            disk.move(from, to);
            paths.push(from, to);
          }
        } else if (kind === 4 && all.length) {
          // Only the case changes.
          const from = pick(all);
          const name = from.slice(from.lastIndexOf("/") + 1);
          const to = join(parentOf(from), name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase());
          if (!disk.nodes.has(to)) {
            disk.move(from, to);
            paths.push(from, to);
          }
        } else if (all.length) {
          // A folder replaced by another under the same name.
          const path = pick(all);
          disk.remove(path);
          disk.add(join(path, "fresh.md"));
          paths.push(path);
        }
      }
      const next = patched(disk, entries, paths);
      if (!next) fallbacks++;
      entries = next ?? disk.whole();
      expect(pathsOf(entries), `round ${round}, step ${step}: ${paths.join(", ")}`).toEqual(pathsOf(disk.whole()));
    }
  }
  // The patch did the work: a whole listing was the exception.
  expect(fallbacks).toBeLessThan(40);
});
