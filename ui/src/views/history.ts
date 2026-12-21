import type { Version } from "../ipc/types";
import { msg, msgc, t, tc, type MessageKey } from "../i18n";

const BY: Record<string, MessageKey> = {
  app: msg("You"),
  cli: msg("Command line"),
  agent: msg("An agent"),
  external: msg("Another app"),
};

/** Who made a change, in words. */
export function who(v: Version): string {
  if (v.action === "before") return v.source === "external" ? t("Another app") : t("Earlier version");
  if (v.actor) return v.actor;
  return t(BY[v.source] ?? msg("Someone"));
}

const ACTIONS: Record<string, MessageKey> = {
  created: msgc("file history", "created"),
  edited: msgc("file history", "edited"),
  deleted: msgc("file history", "deleted"),
  restored: msgc("file history", "restored"),
};

/** What happened, in words (lower case: it follows who did it). */
export function what(v: Version): string {
  if (v.action === "before")
    return v.source === "external"
      ? tc("file history", "changed outside Mosaic")
      : tc("file history", "as it was before");
  if (v.action === "renamed") return tc("file history", "moved from {path}", { path: v.from_path });
  return ACTIONS[v.action] ? t(ACTIONS[v.action]) : v.action;
}
