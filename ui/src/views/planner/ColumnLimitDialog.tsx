import { useEffect, useRef, useState, type RefObject } from "react";
import { Button, Dialog, Notice, TextField } from "../../design-system/components";
import { api } from "../../ipc/api";
import { errorMessage, type PlannerTaskStatus } from "../../ipc/types";
import { useVault } from "../../state/vault";
import { sessionGeneration } from "../../state/vaultSession";
import { DesignSystemScope } from "../DesignSystemScope";
import { MAX_COLUMN_LIMIT, parseColumnLimit } from "./boardLimits";
import "./boardColumnLimit.css";
import { t } from "../../i18n";

/**
 * "Set limit…" on a Board column: the most cards the column is meant to hold, for everyone who opens
 * the vault. Never a block: a move into a full column still works and the column shows it is over.
 */
export function ColumnLimitDialog({
  status,
  title,
  limit,
  count,
  returnFocusRef,
  onClose,
  onSaved,
}: {
  status: PlannerTaskStatus;
  /** The column's name, e.g. "In progress". */
  title: string;
  /** Its current limit, if it has one. */
  limit: number | undefined;
  /** Its cards on the Board now. */
  count: number;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose(): void;
  /** Saved: `limit` is the new limit, or null once removed. The dialog is still open. */
  onSaved(limit: number | null): void;
}) {
  /** The vault activation this dialog opened in: its change is refused once another one is active. */
  const [generation] = useState(sessionGeneration);
  const root = useVault((state) => state.vault?.root),
    live = useRef(true),
    field = useRef<HTMLInputElement>(null);
  const current = () => live.current && root === useVault.getState().vault?.root;
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const [text, setText] = useState(limit === undefined ? "" : String(limit)),
    [touched, setTouched] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string | null>(null);
  const parsed = parseColumnLimit(text);
  /** Save: the typed limit, or the reason it isn't one, said at the field. */
  const submit = () => {
    if ("limit" in parsed) return void save(parsed.limit);
    setTouched(true);
    field.current?.focus();
  };
  const save = async (next: number | null) => {
    if (busy || !current()) return;
    setBusy(true);
    setError(null);
    try {
      await api.plannerSetColumnLimit(status, next, generation);
      if (current()) onSaved(next);
    } catch (reason) {
      if (current()) setError(errorMessage(reason));
    } finally {
      if (current()) setBusy(false);
    }
  };
  return (
    <DesignSystemScope className="column-limit-scope">
      <Dialog
        open
        title={t("Limit for {title}", { title })}
        description={t(
          "The most cards {title} is meant to hold, in all epics, for everyone who opens this vault. It holds {count} now. Moving a card into a full column still works; the column shows it is over its limit.",
          { title, count },
        )}
        onClose={onClose}
        dismissible={!busy}
        returnFocusRef={returnFocusRef}
        initialFocusRef={field}
        actions={
          <>
            {limit !== undefined && (
              <Button
                variant="secondary"
                className="column-limit-remove"
                disabled={busy}
                onClick={() => void save(null)}
              >
                {t("Remove limit")}
              </Button>
            )}
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              {t("Cancel")}
            </Button>
            <Button variant="primary" disabled={busy} onClick={submit}>
              {busy ? t("Saving…") : t("Save")}
            </Button>
          </>
        }
      >
        <form
          className="column-limit-form"
          // The field's own reasons replace the browser's bubble.
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {error && <Notice tone="error">{error}</Notice>}
          <TextField
            ref={field}
            label={t("Limit")}
            type="number"
            inputMode="numeric"
            min={1}
            max={MAX_COLUMN_LIMIT}
            step={1}
            value={text}
            disabled={busy}
            hint={t("A whole number from 1 to {MAX_COLUMN_LIMIT}.", { MAX_COLUMN_LIMIT })}
            error={touched && "error" in parsed ? parsed.error : undefined}
            onChange={(event) => {
              setText(event.target.value);
              setTouched(true);
            }}
          />
          {/* Enter in the field saves, as the button does. */}
          <button type="submit" hidden disabled={busy} />
        </form>
      </Dialog>
    </DesignSystemScope>
  );
}
