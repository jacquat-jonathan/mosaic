import { useEffect, useState } from "react";
import { Button, Notice } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import type { PendingWorkflow } from "../ipc/bindings";
import { useAttention } from "../state/attention";
import { useVault } from "../state/vault";

/** When a pending workflow would run on its own. */
export function approvalTriggers(w: PendingWorkflow): string {
  const parts = [
    ...(w.schedule ? [`on a schedule (${w.schedule})`] : []),
    ...w.on.map((on) => `when a note is ${on.trim()}`),
  ];
  return parts.length ? `Runs ${parts.join(" and ")}` : "Runs only when you or another AI app starts it";
}

/** What a pending workflow could do without review. */
export function approvalGrants(w: PendingWorkflow): string {
  const direct = w.may_change.map((entry) =>
    entry === "" ? "the whole vault" : entry.endsWith(":") ? `${entry.slice(0, -1)} (app data)` : entry,
  );
  return [
    ...(w.shell ? ["can run shell commands as you, outside folder rules and review"] : []),
    w.web ? "can use the web" : "no web access",
    direct.length ? `changes directly: ${direct.join(", ")}` : "every change goes to review",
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
            ? "This workflow can't run on its own on this Mac yet."
            : `${shown.length} workflows can't run on their own on this Mac yet.`}
        </strong>{" "}
        They come from this vault or were changed outside your edits in Mosaic. Check what each may do before you allow
        it; you can still run any of them yourself.
        <ul>
          {shown.map((w) => (
            <li key={w.path}>
              <strong>{w.title}</strong> ({w.path}): {approvalTriggers(w)}; {approvalGrants(w)}.
            </li>
          ))}
        </ul>
        {problem && <p role="alert">{problem}</p>}
        <Button variant="secondary" disabled={busy} onClick={() => void allow()}>
          {shown.length === 1 ? "Allow it on this Mac" : "Allow them on this Mac"}
        </Button>
      </div>
    </Notice>
  );
}
