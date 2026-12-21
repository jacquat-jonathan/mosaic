// Which window may call which command, as the host decides it (src-tauri/src/surface.rs). The mock
// follows the host's own tables, exported to ../bindings.ts, so a page that calls a command its
// window may not call fails here as it would in the app:
//
// - the main window calls everything;
// - a note window writes, moves, deletes and restores only the note it shows, and never calls what
//   belongs to the main window;
// - quick capture shows no note: the same rules, with no file of its own.
//
// Commands the mock runs for itself (one command calling another through `cmds()`) are not checked:
// only what the page asks for is.

import { MAIN_WINDOW_COMMANDS, OWN_NOTE_COMMANDS, type commands } from "../bindings";
import type { CoreError } from "../types";
import { windowKind } from "../../noteWindow";
import { err, files } from "./files";
import { noteWindowMoved, ownedNote } from "./noteWindows";
import { mockCommandTable } from "./registry";

const mainOnly: ReadonlySet<string> = new Set(MAIN_WINDOW_COMMANDS);
const ownNote: Readonly<Record<string, string>> = OWN_NOTE_COMMANDS;

const spelled = (path: string) => files.storedKey(path) ?? path;

/** The files a request names at `place`: a key of the arguments, or `key[].field` for a list. */
function named(args: Record<string, unknown>, place: string): string[] | null {
  const [list, field] = place.split("[].");
  const value = args[list];
  if (field === undefined) return typeof value === "string" ? [value] : null;
  if (!Array.isArray(value)) return null;
  const paths = value.map((item) => (item as Record<string, unknown> | null)?.[field]);
  return paths.every((path): path is string => typeof path === "string") ? paths : null;
}

/** Why this page's window may not call `command` with `args`; null when it may. */
export function refusal(command: string, args: Record<string, unknown>): CoreError | null {
  const kind = windowKind();
  if (kind === "main") return null;
  if (mainOnly.has(command)) return err("denied", `not allowed: ${command} belongs to the main window`);
  const place = ownNote[command];
  if (place === undefined) return null;
  const refused = err("denied", `not allowed: ${command}: a note window changes only the note it shows`);
  const own = kind === "note" ? ownedNote() : null;
  const paths = named(args, place);
  if (own === null || paths === null) return refused;
  return paths.every((path) => spelled(path) === spelled(own)) ? null : refused;
}

/** What this page's window asked for and was refused, oldest first. Nothing a window offers may
 *  be refused, whether or not the page shows the failure: tests of a note window read this. */
const refused: { command: string; arguments: Record<string, unknown> }[] = [];
export const refusedRequests = (): readonly { command: string; arguments: Record<string, unknown> }[] => refused;
export function forgetRequests() {
  refused.length = 0;
  requested.clear();
}

/** The commands this page's window has asked for, refused or not: what a test of a window's
 *  features compares with the commands it expects them to need. */
const requested = new Set<string>();
export const requestedCommands = (): ReadonlySet<string> => requested;

/** `refusal`, for a request the page really makes: the request is noted, and a refusal recorded. */
export function refuse(command: string, args: Record<string, unknown>): CoreError | null {
  requested.add(command);
  const why = refusal(command, args);
  if (why) {
    refused.push({ command, arguments: args });
    // Also announced as it happens, for a test that must hear of it after this page closed or
    // reloaded, or after `forgetRequests`.
    window.dispatchEvent(new CustomEvent("mock-refused", { detail: { command, arguments: args } }));
  }
  return why;
}

/** The mock's commands as the page reaches them: each checked against the window that calls it. */
export function guarded(all: typeof commands): typeof commands {
  type Command = (...args: unknown[]) => Promise<unknown>;
  const checked: Record<string, Command> = {};
  for (const [command, [name, params]] of mockCommandTable()) {
    const run = all[name] as unknown as Command;
    checked[name] = async (...args) => {
      const why = refuse(command, Object.fromEntries(params.map((param, at) => [param, args[at]])));
      if (why) throw why;
      const result = await run(...args);
      // The registry follows a note its own window moved, as the host's does.
      if (command === "rename_path" && windowKind() === "note")
        noteWindowMoved(String(args[0]), (result as { path: string }).path);
      return result;
    };
  }
  return checked as unknown as typeof commands;
}
