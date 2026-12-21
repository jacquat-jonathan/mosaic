import { useEffect, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import type { PendingWorkflow } from "../ipc/bindings";
import { useAttention } from "../state/attention";
import { useVault } from "../state/vault";
import { t, tc } from "../i18n";

/** When a pending workflow would run on its own. */
export function approvalTriggers(w: PendingWorkflow): string {
  const parts = [
    ...(w.schedule
      ? [tc("a workflow trigger, in “Runs {triggers}”", "on a schedule ({schedule})", { schedule: w.schedule })]
      : []),
    ...w.on.map((on) => tc("a workflow trigger, in “Runs {triggers}”", "when a note is {event}", { event: on.trim() })),
  ];
  return parts.length
    ? t("Runs {triggers}", {
        triggers: parts.reduce((first, second) =>
          tc("two workflow triggers joined, in “Runs {triggers}”", "{first} and {second}", { first, second }),
        ),
      })
    : t("Runs only when you or another AI app starts it");
}

/** What a pending workflow could do without review. */
export function approvalGrants(w: PendingWorkflow): string {
  const direct = w.may_change.map((entry) =>
    entry === ""
      ? tc("workflow grant", "the whole vault")
      : entry.endsWith(":")
        ? tc("workflow grant", "{scope} (app data)", { scope: entry.slice(0, -1) })
        : entry,
  );
  return [
    ...(w.shell ? [tc("workflow grant", "can run shell commands as you, outside folder rules and review")] : []),
    w.web ? tc("workflow grant", "can use the web") : tc("workflow grant", "no web access"),
    direct.length
      ? tc("workflow grant", "changes directly: {folders}", { folders: direct.join(", ") })
      : tc("workflow grant", "every change goes to review"),
  ].join(" · ");
}

/**
 * Workflow definitions that can't run on their own on this Mac until the person allows them: those
 * of a vault never used here, and ones changed outside Mosaic or by an agent. `name` limits it to one.
 */
export function WorkflowApprovals({ name }: { name?: string }) {
  const root = useVault((state) => state.vault?.root);
  const agents = useAttention((state) => state.agents);
  const status = useAttention((state) => state.status);
  const [pending, setPending] = useState<PendingWorkflow[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!root) return;
    let live = true;
    // `agents` and `status` change when a definition or the scheduler's state does.
    void [agents, status];
    api
      .tesseraPendingApprovals()
      .then((list) => {
        if (live) setPending(list);
      })
      .catch((cause) => {
        if (live) setProblem(errorMessage(cause));
      });
    return () => {
      live = false;
    };
  }, [root, agents, status]);
  const shown = pending.filter((w) => !name || w.name === name);
  if (!root || !shown.length) return null;
  const allow = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await api.tesseraApprove(shown.map(({ path, hash }) => ({ path, hash })));
      if (useVault.getState().vault?.root !== root) return;
      setPending(await api.tesseraPendingApprovals());
    } catch (cause) {
      setProblem(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Notice tone="warning">
      <div className="workflow-approvals" data-testid="workflow-approvals">
        <strong>
          {shown.length === 1
            ? t("This workflow can't run on its own on this Mac yet.")
            : t("{count} workflows can't run on their own on this Mac yet.", { count: shown.length })}
        </strong>{" "}
        {t(
          "They come from this vault or were changed outside your edits in Mosaic. Check what each may do before you allow it; you can still run any of them yourself.",
        )}
        <ul>
          {shown.map((w) => (
            <li key={w.path}>
              <strong>{w.title}</strong> ({w.path}): {approvalTriggers(w)}; {approvalGrants(w)}.
            </li>
          ))}
        </ul>
        {problem && <p role="alert">{problem}</p>}
        <Button variant="secondary" disabled={busy} onClick={() => void allow()}>
          {shown.length === 1 ? t("Allow it on this Mac") : t("Allow them on this Mac")}
        </Button>
      </div>
    </Notice>
  );
}
