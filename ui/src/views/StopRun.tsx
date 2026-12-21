import { useRef } from "react";
import { Button } from "../design-system/components";
import { api } from "../ipc/api";
import { type AgentRun, errorMessage } from "../ipc/types";
import { useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { vaultOperation } from "../state/vaultSession";
import { t, tc } from "../i18n";

/** Stops a run in progress: its process ends and its record says it was stopped. */
export function StopRun({ run }: { run: AgentRun }) {
  const busy = useRef(false);
  const stop = async () => {
    if (busy.current) return;
    busy.current = true;
    const current = vaultOperation();
    let problem: string | null = null;
    try {
      await api.tesseraStop(run.id);
    } catch (cause) {
      problem = errorMessage(cause);
    }
    if (current()) await useAttention.getState().refresh();
    if (problem && current()) useUi.getState().showMessage({ text: problem, tone: "error" });
    busy.current = false;
  };
  return (
    <Button
      variant="secondary"
      aria-label={t("Stop {title}: {trigger}", {
        title: run.title,
        trigger: run.trigger || tc("run trigger", "Manual"),
      })}
      onClick={() => void stop()}
    >
      {t("Stop")}
    </Button>
  );
}
