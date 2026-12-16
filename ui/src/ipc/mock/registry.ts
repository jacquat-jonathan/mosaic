// The mock's command table, bound late: a command that calls another goes through `cmds()`, which
// ../mock.ts fills once it has built `mockCommands`. Also how each binding maps to its Tauri name.

import { commands as bindingCommands } from "../bindings";
import type { commands } from "../bindings";
import { M } from "./state";

/** How a binding in ./bindings.ts calls its command: the Tauri name and, for each argument the
 *  command takes, which parameter of the binding carries it. Read from the binding's own source,
 *  so it can't drift from the generated file (minified sources keep the payload keys). */
export function bindingCall(binding: (...args: never[]) => unknown): { cmd: string; params: string[] } {
  const source = binding.toString().replace(/\s+/g, " ");
  const arrow = source.indexOf("=>");
  const head = source.slice(0, arrow).trim();
  const names = (head.startsWith("(") ? head.slice(1, head.lastIndexOf(")")) : head)
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const body = source.slice(arrow + 2);
  // The whole body is one call: `invoke("name", { … })`, `(0, m.invoke)("name", { … })` or minified.
  const call =
    /^\s*(?:\(\s*0\s*,\s*[\w$.]+\s*\)|[\w$.]+)\s*\(\s*(["'])([a-z][a-z0-9_]*)\1\s*(?:,\s*\{([^}]*)\})?\s*\)\s*;?\s*$/.exec(
      body,
    );
  if (!call || names.some((n) => !/^[\w$]+$/.test(n)))
    throw new Error(`mock: can't read the command a binding calls: ${source.slice(0, 120)}`);
  const params = names.map(() => "");
  for (const field of (call[3] ?? "").split(",")) {
    const [rawKey, rawValue] = field.split(":").map((x) => x.trim());
    if (!rawKey) continue;
    const key = rawKey.replace(/^(["'])(.*)\1$/, "$2");
    const at = names.indexOf(rawValue ?? key);
    if (at < 0) throw new Error(`mock: ${call[2]} passes ${key} from no parameter`);
    params[at] = key;
  }
  if (params.some((p) => !p)) throw new Error(`mock: ${call[2]} has a parameter it doesn't pass`);
  return { cmd: call[2], params };
}
/** Each command's binding name and argument order, by its Tauri name, from ./bindings.ts. */
export function mockCommandTable(): Map<string, [keyof typeof commands, string[]]> {
  if (!M.commandTable) {
    const table = new Map<string, [keyof typeof commands, string[]]>();
    for (const [name, binding] of Object.entries(bindingCommands)) {
      const { cmd, params } = bindingCall(binding as (...args: never[]) => unknown);
      table.set(cmd, [name as keyof typeof commands, params]);
    }
    M.commandTable = table;
  }
  return M.commandTable;
}

let bound: typeof commands | undefined;
/** Sets the table `cmds()` returns: ../mock.ts calls it once, right after building `mockCommands`. */
export function setCommands(all: typeof commands) {
  bound = all;
}
/** The mock's commands, for a command or helper that calls another one. */
export function cmds(): typeof commands {
  if (!bound) throw new Error("mock: the command table isn't set yet");
  return bound;
}
