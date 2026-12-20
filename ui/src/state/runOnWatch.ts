// Reports on the runs a person started with "Run on this" until they end. What to say always comes from
// the run records, because a run can end before the first refresh.

import type { AgentRun } from "../ipc/types";
import { useAttention } from "./attention";
import { type StatusMessage, useUi } from "./ui";
import { vaultOperation } from "./vaultSession";
import { msg, t, tn, type MessageKey } from "../i18n";

/** How far a run has come. A refresh that arrives late never takes it back. */
const STAGE = { unknown: 0, waiting: 1, running: 2, ended: 3 };

interface Watched {
  label: string;
  /** Whether it was waiting when the start command returned. */
  waiting: boolean;
  stage: number;
  /** False once the vault was switched or reopened. */
  current(): boolean;
}

const watched = new Map<number, Watched>();
/** The latest message about how a run ended. */
let outcome: StatusMessage | null = null;
let listening = false;

const stageOf = ({ status }: AgentRun) =>
  status === "queued" ? STAGE.waiting : status === "running" ? STAGE.running : STAGE.ended;

/** The message for a run on `label`, or null when there is nothing to say (it was cancelled). */
function messageFor(run: AgentRun, label: string): StatusMessage | null {
  const title = run.title || run.agent;
  const open = (name: MessageKey, view: string, id?: string) => ({
    label: t(name),
    run: () => useUi.getState().openView(view, id),
  });
  const viewRun = open(msg("View run"), "run", String(run.id));
  switch (run.status) {
    case "queued":
      return {
        text: t("{title} is waiting: it is already running", { title }),
        tone: "info",
        action: open(msg("View runs"), "runs"),
      };
    case "running":
      return { text: t("{title} is running on {label}", { title, label }), tone: "info", action: viewRun };
    case "done": {
      const changes = run.proposal_ids?.length ?? 0;
      if (!changes) return { text: t("{title} finished on {label}", { title, label }), tone: "info", action: viewRun };
      return {
        text: tn(
          changes,
          "{title} finished · {count} change to review",
          "{title} finished · {count} changes to review",
          {
            title,
          },
        ),
        tone: "info",
        action: open(msg("Review"), "activity"),
      };
    }
    case "failed":
      return { text: t("{title} failed on {label}", { title, label }), tone: "error", action: viewRun };
    case "skipped":
      return {
        text: run.error
          ? t("{title} didn't run on {label}: {error}", { title, label, error: run.error })
          : t("{title} didn't run on {label}", { title, label }),
        tone: "error",
        action: viewRun,
      };
    default:
      return null;
  }
}

/** Shows what is new in the records about the watched runs. */
function check() {
  const runs = useAttention.getState().status?.runs;
  for (const [id, entry] of watched) {
    if (!entry.current()) {
      watched.delete(id);
      continue;
    }
    const run = runs?.find((r) => r.id === id);
    if (!run) continue;
    const stage = stageOf(run);
    if (stage <= entry.stage) continue;
    // Every run is recorded as queued before it starts: this record is older than the command's answer.
    if (stage === STAGE.waiting && !entry.waiting) continue;
    // A run that ends lets the next one start at once: leave its result, or an error, up until it closes.
    const next = entry.stage === STAGE.waiting && stage === STAGE.running;
    const { message: shown } = useUi.getState();
    if (next && shown && (shown === outcome || shown.tone === "error")) continue;
    entry.stage = stage;
    if (stage === STAGE.ended) watched.delete(id);
    const message = messageFor(run, entry.label);
    if (!message) continue;
    if (stage === STAGE.ended) outcome = message;
    useUi.getState().showMessage(message);
  }
}

/**
 * Shows messages about run `id`, started on the item called `label`, until it ends or the vault changes.
 * `waiting` is what the start command answered: false means the run has left the queue, not that it runs.
 */
export function watchRunOn(id: number, label: string, waiting: boolean): void {
  if (!listening) {
    listening = true;
    useAttention.subscribe(check);
    useUi.subscribe((state, previous) => {
      if (previous.message && !state.message) check();
    });
  }
  const entry: Watched = { label, waiting, stage: STAGE.unknown, current: vaultOperation() };
  watched.set(id, entry);
  check();
  void useAttention
    .getState()
    .refresh()
    .then(() => {
      const { error } = useAttention.getState();
      if (!error || entry.stage !== STAGE.unknown || !entry.current()) return;
      useUi
        .getState()
        .showMessage({ text: t("Mosaic can't show the state of this run: {error}", { error }), tone: "error" });
    });
}
