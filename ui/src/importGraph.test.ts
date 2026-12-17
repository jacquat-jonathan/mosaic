// Keeps the modules split out of the stores free of them: the path helpers, the save pipeline, the
// pane layout and the chat item types import no store, directly or not (type-only imports don't count;
// see scripts/import-graph.mjs), and the transcript doesn't import chat at all, not even its types.
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { cycles, importGraph, isTypeOnly, reachable, runtimeImports } from "../../scripts/import-graph.mjs";
import { parentOf } from "./paths";

const root = import.meta.dirname;
const graph = importGraph(root);
const plain = ["paths.ts", "state/buffers.ts", "state/layout.ts", "state/chatTypes.ts"];
/** A store module: any state/*.ts file other than the plain ones above and files of types only. */
const isStore = (file: string) =>
  parentOf(file) === "state" &&
  file.endsWith(".ts") &&
  !file.endsWith(".test.ts") &&
  !plain.includes(file) &&
  !isTypeOnly(readFileSync(path.join(root, file), "utf8"));

test.each(plain)("%s imports no store module, directly or not", (file) => {
  expect(graph.has(file)).toBe(true);
  expect([...reachable(graph, file)].filter(isStore)).toEqual([]);
});

test("the transcript imports nothing from chat, types included", () => {
  // The chat item types live in chatTypes.ts so that this edge, type-only before, is gone too.
  const text = readFileSync(path.join(root, "state/transcript.ts"), "utf8");
  // Any specifier that names state/chat: "./chat", "./chat.ts", "../state/chat"…
  expect(text).not.toMatch(/["'](?:\.\/|(?:\.\.\/)+(?:src\/)?state\/)chat(?:\.tsx?)?["']/);
});

test("chat and its transcript are not in an import cycle together", () => {
  const together = cycles(graph).filter(
    (group) => group.includes("state/chat.ts") && group.includes("state/transcript.ts"),
  );
  expect(together).toEqual([]);
});

test("the scanner counts run-time imports only", () => {
  const text = [
    'import { a } from "./a";',
    'import type { B } from "./b";',
    'import { type C, type D } from "./c";',
    'import e, { type E } from "./e";',
    'export type { F } from "./f";',
    'export { g } from "./g";',
    'import "./h";',
    'const i = await import("./i");',
    'type J = typeof import("./j");',
    'let k: import("./k").K;',
    'void import("./l").then(() => {});',
    '// import { m } from "./m";',
    'import { n } from "react";',
  ].join("\n");
  expect(runtimeImports(text).sort()).toEqual(["./a", "./e", "./g", "./h", "./i", "./l"]);
  expect(isStore("state/chatTypes.ts")).toBe(false);
  expect(isStore("state/chat.ts")).toBe(true);
});
