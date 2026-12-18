// @vitest-environment jsdom
import { expect, test } from "vitest";
import type { Entry } from "../ipc/types";
import { linkEntries } from "./vault";

const entry = (path: string, extra: Partial<Entry> = {}): Entry => ({
  path,
  name: path.split("/").pop()!,
  is_dir: false,
  kind: null,
  size: 10,
  mtime: 1,
  ...extra,
});

test("a save (new size and time) keeps the files links see", () => {
  const before = [entry("Notes/A.md"), entry("Notes", { is_dir: true })];
  const seen = linkEntries(before);
  expect(linkEntries(before)).toBe(seen);
  const saved = [entry("Notes/A.md", { size: 99, mtime: 2 }), before[1]];
  expect(linkEntries(saved)).toBe(seen);
});

test("adding, removing or renaming a file, or a file becoming a folder, gives the new list", () => {
  const start = [entry("A.md"), entry("B.md")];
  linkEntries(start);
  const added = [...start, entry("C.md")];
  expect(linkEntries(added)).toBe(added);
  const removed = [entry("A.md")];
  expect(linkEntries(removed)).toBe(removed);
  const renamed = [entry("Z.md")];
  expect(linkEntries(renamed)).toBe(renamed);
  const folder = [entry("Z.md", { is_dir: true })];
  expect(linkEntries(folder)).toBe(folder);
  expect(linkEntries(start)).toBe(start);
});
