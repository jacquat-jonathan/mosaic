import { create } from "zustand";
import type { Release } from "../ipc/types";

/**
 * Every released version's notes, newest first, read from the CHANGELOG.md bundled with this build.
 * Mirrors scripts/release-notes.mjs: a `## <version> — <date>` heading, then top-level bullets
 * whose indented lines continue the bullet above. Unreleased work is left out.
 */
export function parseChangelog(text: string): Release[] {
  const releases: Release[] = [];
  let current: Release | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("## ")) {
      const match = /^## (\d+\.\d+\.\d+\S*) — (\d{4}-\d{2}-\d{2})\s*$/.exec(line);
      current = match ? { version: match[1], date: match[2], notes: [] } : null;
      if (current) releases.push(current);
      continue;
    }
    if (!current || !line.trim()) continue;
    if (line.startsWith("- ")) current.notes.push(line.slice(2));
    else if (/^\s+\S/.test(line) && current.notes.length) current.notes[current.notes.length - 1] += `\n${line}`;
  }
  return releases.filter((release) => release.notes.length > 0);
}

let history: Promise<Release[]> | null = null;
/** The bundled history, loaded on first use so the changelog stays out of the startup bundle. */
export function loadReleaseHistory(): Promise<Release[]> {
  history ??= import("../../../CHANGELOG.md?raw").then(
    (module) => parseChangelog(module.default),
    (cause) => {
      history = null;
      throw cause;
    },
  );
  return history;
}

export const useReleaseHistory = create<{ open: boolean }>(() => ({ open: false }));
export const showReleaseHistory = () => useReleaseHistory.setState({ open: true });
export const hideReleaseHistory = () => useReleaseHistory.setState({ open: false });
