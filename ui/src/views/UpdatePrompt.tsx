import { useRef, useState } from "react";
import { Button, Dialog, Notice } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage } from "../ipc/types";
import { dismissUpdatePrompt, downloadUpdate, restartToUpdate, skipUpdate, useUpdateFlow } from "../state/updates";
import { useTour } from "../state/tour";
import { showReleaseHistory } from "../state/releaseHistory";
import { ReleaseNotes } from "./AboutSettings";
import { DesignSystemScope } from "./DesignSystemScope";
import "./updatePrompt.css";
import { t } from "../i18n";

/** Opens at launch when an automatic check finds a newer signed release. Mounted once by the app. */
export function UpdatePrompt() {
  const open = useUpdateFlow((s) => s.prompt);
  // The feature tour goes first on a new install; the prompt follows once it closes.
  const touring = useTour((s) => s.open);
  if (!open || touring) return null;
  return <UpdatePromptDialog />;
}

function UpdatePromptDialog() {
  const check = useUpdateFlow((s) => s.check);
  const phase = useUpdateFlow((s) => s.phase);
  const flowError = useUpdateFlow((s) => s.error);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const latest = check?.latest_version ?? "";
  const running = phase === "running";
  const built = phase === "built";
  const restart = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const failure = await restartToUpdate();
    setBusy(false);
    if (failure) setError(failure);
  };
  const cancel = async () => {
    try {
      await api.cancelUpdate();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };
  const actions = built ? (
    <>
      <Button variant="secondary" disabled={busy} onClick={dismissUpdatePrompt}>
        {t("Later")}
      </Button>
      <Button ref={primary} variant="primary" disabled={busy} onClick={() => void restart()}>
        {busy ? t("Preparing restart…") : t("Restart to install")}
      </Button>
    </>
  ) : running ? (
    <>
      <Button variant="secondary" onClick={() => void cancel()}>
        {t("Cancel download")}
      </Button>
      <Button ref={primary} variant="primary" onClick={dismissUpdatePrompt}>
        {t("Continue in background")}
      </Button>
    </>
  ) : (
    <>
      <Button variant="quiet" onClick={skipUpdate}>
        {t("Skip this version")}
      </Button>
      <Button variant="secondary" onClick={dismissUpdatePrompt}>
        {t("Later")}
      </Button>
      <Button ref={primary} variant="primary" onClick={() => void downloadUpdate()}>
        {phase === "failed" ? t("Try again") : t("Install now")}
      </Button>
    </>
  );
  return (
    <DesignSystemScope>
      <Dialog
        open
        size="wide"
        title={
          built ? t("Mosaic {latest} is ready to install", { latest }) : t("Mosaic {latest} is available", { latest })
        }
        description={
          built
            ? t(
                "Restart to switch to the new version. Open notes are saved first, and your vault and settings are kept.",
              )
            : t(
                "A new version of Mosaic is available. It's verified before it's installed, and your vault and settings are kept.",
              )
        }
        actions={actions}
        onClose={dismissUpdatePrompt}
        initialFocusRef={primary}
        dismissible={!busy}
      >
        <div className="update-prompt">
          {running && (
            <>
              <div className="about-update-progress" role="progressbar" aria-label={t("Downloading the update")}>
                <span />
              </div>
              <Notice role="status">{t("Downloading and verifying… You can keep working while this runs.")}</Notice>
            </>
          )}
          {phase === "failed" && flowError && <Notice tone="error">{flowError}</Notice>}
          {phase === "cancelled" && <Notice>{t("Download cancelled. The installed app wasn't changed.")}</Notice>}
          {error && <Notice tone="error">{error}</Notice>}
          {check && check.releases.length > 0 && (
            <div className="update-prompt-whats-new">
              <div className="update-prompt-notes-header">
                <span>{t("What's new")}</span>
                <Button variant="quiet" onClick={showReleaseHistory}>
                  {t("All release notes")}
                </Button>
              </div>
              {/** biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline */}
              <section className="update-prompt-notes" aria-label={t("What's new")} tabIndex={0}>
                <ReleaseNotes releases={check.releases} />
              </section>
            </div>
          )}
        </div>
      </Dialog>
    </DesignSystemScope>
  );
}
