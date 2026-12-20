import { type RefObject, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, Dialog, Notice, SegmentedControl, Switch, TextArea, TextField } from "../design-system/components";
import { buildIssueUrl, describeOs, type FeedbackKind, MAX_TITLE_LENGTH } from "../feedback/issueUrl";
import { useFeedback } from "../feedback/store";
import { openExternal } from "../ipc/api";
import { DesignSystemScope } from "./DesignSystemScope";
import "./feedbackDialog.css";
import { msg, t, tc } from "../i18n";

const KINDS = [
  { value: "bug", label: msg("Bug") },
  { value: "idea", label: msg("Idea") },
] as const satisfies readonly { value: FeedbackKind; label: string }[];

/**
 * Mounted once by the app, outside the sidebar, so the dialog stays open when the sidebar hides and any
 * entry point can open it with `useFeedback.getState().show()`. Focus returns to the control that opened it,
 * or else to whatever was focused.
 */
export function FeedbackHost({ version }: { version: string }) {
  const open = useFeedback((state) => state.open);
  const returnFocus = useFeedback((state) => state.returnFocus);
  const returnFocusRef = useMemo(() => ({ current: returnFocus }), [returnFocus]);
  if (!open) return null;
  return createPortal(
    <FeedbackDialog version={version} returnFocusRef={returnFocusRef} onClose={() => useFeedback.getState().hide()} />,
    document.body,
  );
}

/** Feedback goes to a prefilled GitHub issue that the person reviews and submits in their browser. */
export function FeedbackDialog({
  version,
  onClose,
  returnFocusRef,
}: {
  version: string;
  onClose(): void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const [kind, setKind] = useState<FeedbackKind>("bug");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [includeEnvironment, setIncludeEnvironment] = useState(true);
  const titleInput = useRef<HTMLInputElement>(null);
  const switchId = useId();
  const os = useMemo(() => describeOs(), []);
  const environment = includeEnvironment ? { version: version ? `v${version}` : "", os } : null;
  const issue = buildIssueUrl({ kind, title, message, environment });
  const ready = title.trim().length > 0;
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const submit = async () => {
    if (!ready || sending) return;
    setSending(true);
    setError("");
    try {
      await openExternal(issue.url);
      onClose();
    } catch {
      // Keep what was typed so it can be retried.
      setError(t("Couldn't open your browser. Try again."));
      setSending(false);
    }
  };
  return (
    <DesignSystemScope>
      <Dialog
        open
        title={t("Send feedback")}
        description={t(
          "Opens a prefilled GitHub issue in your browser to review and submit. Issues are public, so leave out private notes.",
        )}
        size="wide"
        initialFocusRef={titleInput}
        returnFocusRef={returnFocusRef}
        onClose={onClose}
        actions={
          <>
            <Button onClick={onClose}>{t("Cancel")}</Button>
            <Button variant="primary" type="submit" form="mosaic-feedback-form" disabled={!ready || sending}>
              {t("Open in GitHub")}
            </Button>
          </>
        }
      >
        <form
          id="mosaic-feedback-form"
          className="feedback-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <SegmentedControl<FeedbackKind>
            label={t("Feedback type")}
            value={kind}
            options={KINDS.map((kind) => ({ ...kind, label: t(kind.label) }))}
            onChange={setKind}
          />
          <TextField
            ref={titleInput}
            label={t("Title")}
            value={title}
            maxLength={MAX_TITLE_LENGTH}
            placeholder={kind === "bug" ? t("What went wrong?") : t("What would you like Mosaic to do?")}
            onChange={(event) => setTitle(event.target.value)}
            required
          />
          <TextArea
            label={t("Message")}
            value={message}
            rows={10}
            placeholder={
              kind === "bug"
                ? t("What did you do, what did you expect, and what happened instead?")
                : t("Describe the idea and the problem it solves.")
            }
            onChange={(event) => setMessage(event.target.value)}
          />
          {error && <Notice tone="error">{error}</Notice>}
          {issue.truncated && (
            <Notice tone="warning">
              {t("This message is too long for a link. It will be shortened; paste the rest in a comment on GitHub.")}
            </Notice>
          )}
          <div className="feedback-footer">
            <Switch
              id={switchId}
              label={t("Include app version and OS")}
              checked={includeEnvironment}
              onCheckedChange={setIncludeEnvironment}
              aria-describedby={`${switchId}-hint`}
            />
            <label htmlFor={switchId}>
              {t("Include app version and OS")}{" "}
              <span className="mds-hint" id={`${switchId}-hint`}>
                {t("(Mosaic {version} · {os})", {
                  version: version
                    ? tc("app version", "v{version}", { version })
                    : tc("app version", "(unknown version)"),
                  os,
                })}
              </span>
            </label>
          </div>
        </form>
      </Dialog>
    </DesignSystemScope>
  );
}
