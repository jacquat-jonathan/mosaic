import { PlannerUnavailable } from "./planner/PlannerUnavailable";
import { useEffect, useId, useRef, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { api } from "../ipc/api";
import { type AgentRule, errorMessage } from "../ipc/types";
import { pathKey } from "../state/runOn";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { RULES_CHANGED, rulesConfirmed } from "./ConnectAi";
import { DesignSystemScope } from "./DesignSystemScope";
import "./workspaceNotices.css";
import { t, tn } from "../i18n";
export function WorkspaceNotices() {
  const vault = useVault((s) => s.vault),
    offline = useVault((s) => s.offline),
    renames = useVault((s) => s.unfinishedRenames);
  const [pending, setPending] = useState<string | null>(null),
    [error, setError] = useState<string | null>(null);
  const id = useId(),
    generation = useRef(0),
    lock = useRef(false),
    mounted = useRef(true);
  const root = vault?.root;
  const entries = useVault((s) => s.entries),
    hiddenEntries = useVault((s) => s.hiddenEntries);
  // Folder rules for AI whose folder is gone (renamed, moved or deleted outside Mosaic): the
  // backend keeps AI apps out until the person fixes them, so it's said here, not only in Settings.
  const [rules, setRules] = useState<AgentRule[]>([]);
  useEffect(() => {
    if (!root) return;
    let live = true;
    const load = () =>
      void api
        .agentRules()
        .then((list) => live && useVault.getState().vault?.root === root && setRules(list))
        .catch(() => live && setRules([]));
    load();
    window.addEventListener(RULES_CHANGED, load);
    return () => {
      live = false;
      window.removeEventListener(RULES_CHANGED, load);
    };
  }, [root, entries]);
  const existing = new Set([...entries, ...hiddenEntries].map((entry) => pathKey(entry.path)));
  const missingRules = entries.length
    ? rules.filter((rule) => rule.path !== "" && !existing.has(pathKey(rule.path))).map((rule) => rule.path)
    : [];
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    generation.current++;
    lock.current = false;
    setPending(null);
    setError(null);
  }, [root]);
  const run = async (key: string, action: () => Promise<unknown>) => {
    if (lock.current || !root || useVault.getState().vault?.root !== root) return;
    const ticket = ++generation.current,
      scope = document.getElementById(id),
      previous = document.activeElement,
      main = scope?.closest("main");
    const current = () => mounted.current && ticket === generation.current && useVault.getState().vault?.root === root;
    lock.current = true;
    setPending(key);
    setError(null);
    try {
      const result = await action();
      if (!current()) return;
      if (result === false) setError(useVault.getState().error ?? t("Some links could not be fixed. Try again."));
      requestAnimationFrame(() => {
        if (!current()) return;
        if (previous instanceof HTMLElement && previous !== document.body && previous.isConnected) previous.focus();
        else main?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], .pane')?.focus();
      });
    } catch (cause) {
      if (current()) setError(errorMessage(cause));
    } finally {
      if (ticket === generation.current) {
        lock.current = false;
        if (current()) setPending(null);
      }
    }
  };
  if (
    !vault ||
    (!offline &&
      !vault.history_warning &&
      !vault.planner_unavailable &&
      !vault.rules_unconfirmed &&
      !missingRules.length &&
      !renames.length &&
      !error)
  )
    return null;
  return (
    <DesignSystemScope
      id={id}
      className="workspace-notices"
      role="region"
      aria-label={t("Workspace notices")}
      aria-busy={!!pending}
    >
      {vault.planner_unavailable && <PlannerUnavailable key={vault.root} />}
      {offline && (
        <Notice tone="warning" role="alert">
          <span>
            {t("The vault folder is unavailable (disk ejected or folder moved). Unsaved changes are kept in memory.")}
          </span>
          <Button
            disabled={!!pending}
            onClick={() =>
              void run("reconnect", () => useVault.getState().openVault(vault.root, { preserveWorkspace: true }))
            }
          >
            {pending === "reconnect" ? t("Reconnecting…") : t("Retry")}
          </Button>
        </Notice>
      )}
      {vault.history_warning && (
        <Notice tone="warning" role="alert">
          <span>{vault.history_warning}</span>
        </Notice>
      )}
      {missingRules.length > 0 && (
        <Notice tone="warning" role="alert">
          <span>
            {tn(
              missingRules.length,
              "A folder with a rule for AI is missing: {list}. If it was renamed, moved or deleted outside Mosaic, AI apps are paused until you choose where it went or remove the rule.",
              "Folders with a rule for AI are missing: {list}. If they were renamed, moved or deleted outside Mosaic, AI apps are paused until you choose where they went or remove the rules.",
              { list: missingRules.join(", ") },
            )}
          </span>
          <Button disabled={!!pending} onClick={() => useUi.getState().openSettings("ai")}>
            {t("Fix folder rules…")}
          </Button>
        </Notice>
      )}
      {vault.rules_unconfirmed && (
        <Notice tone="warning" role="alert">
          <span>
            {t(
              "This vault has no folder rules for AI on this Mac yet. If you hid folders from AI on another Mac, in the vault this one was copied from or before a restore, AI apps can see them here until you set the rules again.",
            )}
          </span>
          <Button disabled={!!pending} onClick={() => useUi.getState().openSettings("ai")}>
            {t("Review folder rules…")}
          </Button>
          <Button
            disabled={!!pending}
            onClick={() =>
              void run("rules", async () => {
                await api.setAgentRules(await api.agentRules());
                rulesConfirmed(vault.root);
              })
            }
          >
            {pending === "rules" ? t("Saving…") : t("Keep current rules")}
          </Button>
        </Notice>
      )}
      {renames.map((op) => (
        <Notice key={op.id} tone="warning" role="alert">
          <span>
            {t("Moving {from} to {to} didn't finish: some links may still point to the old name.", {
              from: op.from,
              to: op.to,
            })}
          </span>
          <Button
            disabled={!!pending}
            onClick={() => void run(String(op.id), () => useVault.getState().fixLinks(op.id))}
          >
            {pending === String(op.id) ? t("Fixing links…") : t("Fix links")}
          </Button>
        </Notice>
      ))}
      {error && <Notice tone="error">{error}</Notice>}
    </DesignSystemScope>
  );
}
