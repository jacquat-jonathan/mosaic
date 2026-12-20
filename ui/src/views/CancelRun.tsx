import { useRef } from "react";
import { Button } from "../design-system/components";
import { api } from "../ipc/api";
import { type AgentRun, errorMessage } from "../ipc/types";
import { useAttention } from "../state/attention";
import { useUi } from "../state/ui";
import { vaultOperation } from "../state/vaultSession";
import { t, tc } from "../i18n";

/** Cancels a waiting run. The button goes with the wait, so `focusAfter` finds where its focus moves to. */
export function CancelRun({
  run,
  focusAfter,
}: {
  run: AgentRun;
  focusAfter(button: HTMLElement): HTMLElement | null | undefined;
}) {
  const busy = useRef(false);
  const cancel = async (button: HTMLElement) => {
    if (busy.current) return;
    busy.current = true;
    const current = vaultOperation();
    const next = document.activeElement === button ? focusAfter(button) : null;
    let problem: string | null = null;
    try {
      await api.tesseraCancelWaiting(run.id);
    } catch (cause) {
      problem = errorMessage(cause);
    }
    if (current()) await useAttention.getState().refresh();
    // After the refresh, which may itself announce that the run has started.
    if (problem && current()) useUi.getState().showMessage({ text: problem, tone: "error" });
    busy.current = false;
    if (!button.isConnected && document.activeElement === document.body) next?.focus({ preventScroll: true });
  };
  return (
    <Button
      variant="secondary"
      aria-label={t("Cancel {title}: {trigger}", {
        title: run.title,
        trigger: run.trigger || tc("run trigger", "Manual"),
      })}
      onClick={(event) => void cancel(event.currentTarget)}
    >
      {t("Cancel")}
    </Button>
  );
}
