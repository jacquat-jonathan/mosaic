import { X } from "lucide-react";
import { contextKind, parseView } from "./specialTabs";
import { useVault } from "../state/vault";
import { useWorkspace } from "../state/workspace";
import { useUi } from "../state/ui";
import { ChatContext } from "./ChatContext";
import { useFollowToday, usePlanning } from "../state/planning";
import { WorkflowContext } from "./Workflows";

import { CalendarContext } from "./CalendarContext";
import { NoteDetails } from "./NoteDetails";
import { IconButton } from "../design-system/components";
import { DesignSystemScope } from "./DesignSystemScope";
import "./noteDetails.css";
import { msg, t, type MessageKey } from "../i18n";

const DETAILS_TITLES: Record<NonNullable<ReturnType<typeof contextKind>>, MessageKey> = {
  note: msg("Note details"),
  calendar: msg("Calendar details"),
  chat: msg("Chat details"),
  workflow: msg("Workflow details"),
};

/** Context follows the focused workspace, independently of the selected destination. */
export function RightPanel() {
  const active = useWorkspace((s) => s.panes.find((p) => p.id === s.focused)?.active ?? null);
  const kind = contextKind(active);
  const root = useVault((s) => s.vault?.root);
  const day = usePlanning((s) => s.selectedDay);
  useFollowToday();
  if (!active || !kind) return null;
  const id = parseView(active).id;
  return (
    <aside className="right-panel" aria-label={t("Workspace context")} data-focus-region tabIndex={-1}>
      <DesignSystemScope as="header" className="context-head note-details-header">
        <strong>{t(DETAILS_TITLES[kind])}</strong>
        <IconButton
          label={t("Close context panel")}
          onClick={() => {
            useUi.getState().toggleRightPanel();
            requestAnimationFrame(() => {
              const pane =
                document.querySelector<HTMLElement>(".pane.focused") ?? document.querySelector<HTMLElement>(".pane");
              const control = pane?.querySelector<HTMLButtonElement>('[data-focus-target="right-panel-toggle"]');
              (control?.getClientRects().length
                ? control
                : pane?.querySelector<HTMLButtonElement>('[data-focus-target="workspace-actions"]')
              )?.focus();
            });
          }}
        >
          <X aria-hidden="true" />
        </IconButton>
      </DesignSystemScope>
      {kind === "note" ? (
        <NoteDetails key={`${root}/${active}`} path={active} />
      ) : kind === "chat" ? (
        <ChatContext id={id} />
      ) : kind === "workflow" ? (
        <WorkflowContext name={id} />
      ) : (
        <CalendarContext key={`${root}/${day}`} />
      )}
    </aside>
  );
}
