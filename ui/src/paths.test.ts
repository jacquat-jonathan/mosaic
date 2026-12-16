import { expect, test } from "vitest";
import cases from "../../fixtures/path-moves.json";
import { isInside, isSameOrInside, movedPath, remapPath } from "./paths";

// The same cases crates/mosaic-core/src/paths.rs checks, so both sides follow moves the same way.
test.each(cases.moved as [string, string, string, string | null][])("%s after %s → %s", (path, from, to, result) => {
  expect(movedPath(path, from, to)).toBe(result);
  expect(remapPath(path, from, to)).toBe(result ?? path);
});

test.each(cases.inside as [string, string, boolean, boolean][])("%s in %s", (path, dir, inside, sameOrInside) => {
  expect(isInside(path, dir)).toBe(inside);
  expect(isSameOrInside(path, dir)).toBe(sameOrInside);
});
