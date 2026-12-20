import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { Button, Dialog, Notice, TextField } from "../../design-system/components";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerEpic } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { DesignSystemScope } from "../DesignSystemScope";
import { ActivityTimeline } from "./ActivityTimeline";
import "./epicEditor.css";
import { sessionGeneration } from "../../state/vaultSession";
import { t } from "../../i18n";

export function EpicEditor({
  epic,
  defaultColor,
  onClose,
  onDone,
  returnFocusRef,
}: {
  epic: PlannerEpic | null;
  defaultColor: string;
  onClose(): void;
  onDone(): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  /** The vault activation this editor opened in: its changes are refused once another one is active. */
  const [generation] = useState(sessionGeneration);
  const root = useVault((state) => state.vault?.root);
  const live = useRef(true),
    lock = useRef(false),
    titleInput = useRef<HTMLInputElement>(null);
  const form = useId();
  const [title, setTitle] = useState(epic?.title ?? ""),
    [color, setColor] = useState(epic?.color ?? defaultColor),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const current = () => live.current && root === useVault.getState().vault?.root;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const save = async () => {
    if (!title.trim() || lock.current || !current()) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    try {
      if (epic)
        await api.updatePlannerEpic(
          epic.id,
          { expected_revision: epic.revision, title: title.trim(), color },
          generation,
        );
      else await api.createPlannerEpic({ title: title.trim(), description: "", color }, generation);
      if (current()) onDone();
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
    } finally {
      lock.current = false;
      if (current()) setBusy(false);
    }
  };
  return (
    <DesignSystemScope className="epic-editor-scope">
      <Dialog
        open
        title={epic ? t("Edit epic") : t("New epic")}
        onClose={onClose}
        dismissible={!busy}
        initialFocusRef={titleInput}
        returnFocusRef={returnFocusRef}
        actions={
          <>
            <Button disabled={busy} onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button variant="secondary" type="submit" form={form} disabled={busy || !title.trim()}>
              {busy ? t("Saving…") : t("Save epic")}
            </Button>
          </>
        }
      >
        <form
          id={form}
          className="epic-editor-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          aria-busy={busy}
        >
          <TextField
            ref={titleInput}
            label={t("Title")}
            value={title}
            disabled={busy}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t("Epic title")}
          />
          <TextField
            label={t("Color")}
            type="color"
            value={color}
            disabled={busy}
            onChange={(event) => setColor(event.target.value)}
          />
          {error && <Notice tone="error">{error}</Notice>}
        </form>
      </Dialog>
    </DesignSystemScope>
  );
}

export function EpicHistoryDialog({
  epic,
  onClose,
  returnFocusRef,
}: {
  epic: PlannerEpic;
  onClose(): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  return (
    <DesignSystemScope className="epic-editor-scope">
      <Dialog
        open
        title={t("{title} history", { title: epic.title })}
        onClose={onClose}
        returnFocusRef={returnFocusRef}
        actions={
          <Button variant="secondary" aria-label={t("Close epic history")} onClick={onClose}>
            {t("Close")}
          </Button>
        }
      >
        <ActivityTimeline kind="epic" id={epic.id} revision={epic.revision} defaultOpen designSystem />
      </Dialog>
    </DesignSystemScope>
  );
}
