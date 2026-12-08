import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";
import { loadReleaseHistory, parseChangelog } from "./releaseHistory";

test("releases are read newest first, with continuations and without unreleased work", () => {
  const text = [
    "# Changelog",
    "",
    "Intro prose is ignored.",
    "",
    "## Unreleased",
    "",
    "- Not shipped yet",
    "",
    "## 1.2.0 — 2026-12-01",
    "",
    "- **First:** one",
    "  continued",
    "- Second",
    "",
    "## 1.1.0 — 2026-11-01",
    "",
    "## 1.0.0 — 2026-10-01",
    "- Only",
  ].join("\n");
  expect(parseChangelog(text)).toEqual([
    { version: "1.2.0", date: "2026-12-01", notes: ["**First:** one\n  continued", "Second"] },
    { version: "1.0.0", date: "2026-10-01", notes: ["Only"] },
  ]);
});

test("every released version of the real changelog is in the history", async () => {
  const text = readFileSync(resolve(import.meta.dirname, "../../../CHANGELOG.md"), "utf8");
  const headings = text.split("\n").filter((line) => /^## \d/.test(line));
  const releases = await loadReleaseHistory();
  expect(releases.map((release) => release.version)).toEqual(headings.map((line) => line.split(" ")[1]));
  expect(releases.every((release) => release.notes.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(release.date))).toBe(true);
});
