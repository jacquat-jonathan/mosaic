import { msg, t, type MessageKey } from "./i18n";
import type { CliInfo, Registration, RegistrationProblem, Toolset } from "./ipc/types";

/** The groups of tools a connection can offer, in the order `mosaic mcp --tools` names them. */
export const TOOLSETS: readonly { id: Toolset; label: MessageKey; hint: MessageKey }[] = [
  {
    id: "notes",
    label: msg("Notes and files"),
    hint: msg("Read, search, write and reorganise files; links, history and undo."),
  },
  { id: "planner", label: msg("Board and to-dos"), hint: msg("Board tasks, epics and the to-do list.") },
  {
    id: "calendar",
    label: msg("Calendar"),
    hint: msg("Events, work sessions, iCal import and export, calendar subscriptions."),
  },
  { id: "workflows", label: msg("Agents and workflows"), hint: msg("List, pause and run your agents.") },
];

export const ALL_TOOLSETS: readonly Toolset[] = TOOLSETS.map((set) => set.id);

/** The `--tools` value for these sets, in the fixed order; `null` when every set is on (no flag). */
export function toolsFlag(sets: readonly Toolset[]) {
  const chosen = ALL_TOOLSETS.filter((id) => sets.includes(id));
  return chosen.length === ALL_TOOLSETS.length ? null : chosen.join(",");
}

/** POSIX shell quoting (zsh/bash: the app is macOS-only). */
export function shellQuote(text: string) {
  return /^[a-zA-Z0-9_./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

/** Setup for both Claude clients, from the bundled command's absolute path. Never a bare `mosaic`:
 * Claude Desktop (and Claude Code started outside a terminal) don't have the terminal's PATH. Never
 * pinned to the current vault: the server follows the vault open in the app. `null` without a path. */
export function aiSetup(info: CliInfo | null, sets: readonly Toolset[] = ALL_TOOLSETS) {
  const bin = info?.path ?? null;
  if (!bin) return { claudeCode: null, desktop: null };
  const flag = toolsFlag(sets);
  return {
    // `claude mcp add` refuses (and keeps the old entry) when `mosaic` already exists, so an older
    // registration (a pinned vault, an old path) is removed first.
    // Everything after `--` is Mosaic's own command line, so `--tools` reaches `mosaic mcp`, not `claude`.
    claudeCode: `claude mcp remove --scope user mosaic >/dev/null 2>&1; claude mcp add --scope user mosaic -- ${shellQuote(bin)} mcp${flag ? ` --tools ${flag}` : ""}`,
    desktop: JSON.stringify(
      { mcpServers: { mosaic: { command: bin, args: flag ? ["mcp", "--tools", flag] : ["mcp"] } } },
      null,
      2,
    ),
  };
}

const PROBLEMS: Record<RegistrationProblem, MessageKey> = {
  "shadows-user": msg("In this folder it replaces the recommended registration for all projects."),
  "pins-vault": msg("It is tied to one vault (--vault), so it doesn't follow the vault open in Mosaic."),
  "not-absolute": msg(
    "It runs a bare or relative command, which isn't found when Claude isn't started from a terminal.",
  ),
  "command-missing": msg("Its command no longer exists (an older install location)."),
  "other-command": msg("It runs another program than this Mosaic app's command."),
};

export function problemText(problem: RegistrationProblem) {
  return t(PROBLEMS[problem]);
}

/** The command that removes a local or project registration. A user registration is replaced by
 * the main setup command instead. */
export function removeCommand(reg: Registration) {
  if (reg.scope === "user" || !reg.project) return null;
  return `cd ${shellQuote(reg.project)} && claude mcp remove --scope ${reg.scope} mosaic`;
}
