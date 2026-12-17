// Each mock command is defined in exactly one area of ./commands, and the areas together define
// every command in ../bindings.ts (`typeof commands` on `mockCommands` checks the signatures).
import { expect, test } from "vitest";
import { commands as bindingCommands } from "../bindings";
import { commandAreas } from "./commands/all";

test("no command is defined in two areas", () => {
  const seen = new Set<string>();
  const twice = commandAreas.flatMap((area) => Object.keys(area)).filter((key) => seen.has(key) || !seen.add(key));
  expect(twice).toEqual([]);
});

test("the areas define exactly the bindings' commands", () => {
  const keys = commandAreas.flatMap((area) => Object.keys(area));
  expect(keys.sort()).toEqual(Object.keys(bindingCommands).sort());
});
