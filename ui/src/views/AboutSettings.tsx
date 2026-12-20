import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CheckCircle2, Download, RefreshCw, X } from "lucide-react";
import { Badge, Button, Notice, SettingRow } from "../design-system/components";
import { api } from "../ipc/api";
import { errorMessage, type Release, type UpdateStatus } from "../ipc/types";
import { handleRenderedLinkClick, renderInlineMarkdown } from "../markdown";
import { useUpdateFlow, checkForUpdates, downloadUpdate, restartToUpdate } from "../state/updates";
import { useSettings } from "../state/settings";
import { showTour } from "../state/tour";
import { showReleaseHistory } from "../state/releaseHistory";
import { AppPreference } from "./PreferenceControls";
import { DesignSystemScope } from "./DesignSystemScope";
import "./aboutSettings.css";
import { t } from "../i18n";

export function AboutSettings() {
  const autoCheck = useSettings((s) => s.autoCheckUpdates);
  return (
    <DesignSystemScope className="about-settings" role="group" aria-label={t("About and update preferences")}>
      <Updates />
      <AppPreference
        name="autoCheckUpdates"
        label={t("Automatically check for updates")}
        hint={t("App-wide · Check on launch and once a day while Mosaic is open.")}
      />
      {autoCheck && (
        <AppPreference
          name="autoDownloadUpdates"
          label={t("Automatically download updates")}
          hint={t(
            "App-wide · Download and verify signed updates in the background. You choose when to install and restart.",
          )}
        />
      )}
      <SettingRow label={t("Feature tour")} hint={t("A short look at what Mosaic can do.")}>
        <Button variant="secondary" onClick={showTour}>
          {t("Show tour")}
        </Button>
      </SettingRow>
      <SettingRow label={t("Release notes")} hint={t("Look back at what changed in each version.")}>
        <Button variant="secondary" onClick={showReleaseHistory}>
          {t("View release notes")}
        </Button>
      </SettingRow>
    </DesignSystemScope>
  );
}
function Updates() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const check = useUpdateFlow((s) => s.check);
  const checking = useUpdateFlow((s) => s.checking);
  const checkError = useUpdateFlow((s) => s.checkError);
  const [reload, setReload] = useState(0);
  const [action, setAction] = useState<"cancel" | "restart" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const flow = useUpdateFlow();
  const logRef = useRef<HTMLPreElement>(null);
  const checkRef = useRef<HTMLButtonElement>(null);
  const acting = useRef(false);
  const returnFocus = useRef(false);
  const errorId = useId();
  useEffect(() => {
    let active = true;
    void api.updateStatus().then(
      (next) => {
        if (!active) return;
        setStatus(next);
        if (next.ready_to_install && useUpdateFlow.getState().phase === "idle")
          useUpdateFlow.setState({ phase: "built" });
        if (next.running) useUpdateFlow.setState({ phase: "running" });
      },
      (cause) => {
        if (active) setError(errorMessage(cause));
      },
    );
    return () => {
      active = false;
    };
  }, [reload]);
  useEffect(() => {
    const element = logRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [flow.log.length]);
  useEffect(() => {
    if (!action && flow.phase !== "running" && returnFocus.current) {
      checkRef.current?.focus({ preventScroll: true });
      returnFocus.current = false;
    }
  }, [action, flow.phase]);
  const runCheck = async () => {
    if (useUpdateFlow.getState().phase === "running") return;
    setError(null);
    await checkForUpdates();
  };
  const update = async () => {
    if (!status?.app_path || status.location_problem || !check?.update_available) return;
    setError(null);
    await downloadUpdate();
  };
  const cancel = async () => {
    if (acting.current || useUpdateFlow.getState().phase !== "running") return;
    acting.current = true;
    setAction("cancel");
    setError(null);
    returnFocus.current = true;
    try {
      await api.cancelUpdate();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      acting.current = false;
      setAction(null);
    }
  };
  const restart = async () => {
    if (acting.current || useUpdateFlow.getState().phase !== "built") return;
    acting.current = true;
    setAction("restart");
    setError(null);
    try {
      const failure = await restartToUpdate();
      if (failure) setError(failure);
    } finally {
      acting.current = false;
      setAction(null);
    }
  };
  if (!status)
    return error ? (
      <Notice tone="error">
        {error}{" "}
        <Button
          variant="secondary"
          onClick={() => {
            setError(null);
            setReload((value) => value + 1);
          }}
        >
          {t("Retry update status")}
        </Button>
      </Notice>
    ) : (
      <Notice>{t("Loading update status…")}</Notice>
    );
  const dev = status.app_path === null;
  const hasNews = !!check?.update_available;
  const latest = check?.releases[0]?.version ?? check?.latest_version ?? "";
  const phase = flow.phase;
  const headline =
    phase === "built"
      ? latest
        ? t("Mosaic {latest} is ready to install", { latest })
        : t("The update is ready to install")
      : phase === "running"
        ? latest
          ? t("Downloading Mosaic {latest}…", { latest })
          : t("Downloading the update…")
        : hasNews
          ? t("Mosaic {latest} is available", { latest })
          : check
            ? check.latest_version
              ? t("Mosaic is up to date")
              : t("No update to download")
            : t("Updates");
  const summary =
    phase === "built"
      ? t("Restart to switch to it; unsaved notes are saved first. The previous app is retained for recovery.")
      : phase === "running"
        ? t("Downloading and verifying… You can keep working meanwhile.")
        : hasNews
          ? t(
              "You have {version}. The package is verified before installation. Your vault and settings are preserved.",
              { version: status.version },
            )
          : check
            ? check.latest_version
              ? t("You're up to date with downloadable releases.")
              : t("No complete signed downloadable release is available yet.")
            : t("You have {version}. Check to see whether a newer version is available.", { version: status.version });
  return (
    <>
      <SettingRow
        label={
          status.commit
            ? t("Mosaic {version} ({commit})", { version: status.version, commit: status.commit })
            : t("Mosaic {version}", { version: status.version })
        }
        hint={status.commit ? undefined : t("Build commit unknown")}
      >
        <Badge data-untranslated={!dev || undefined}>{dev ? t("Development build") : status.app_path}</Badge>
        {hasNews && <Badge className="about-update-badge">{t("Update available")}</Badge>}
      </SettingRow>
      {status.last_install_error && (
        <Notice tone="warning">
          {t("The last update was downloaded but not installed: {last_install_error}", {
            last_install_error: status.last_install_error,
          })}{" "}
          <Button
            variant="secondary"
            onClick={() =>
              void api.dismissInstallError().then(
                () => setStatus({ ...status, last_install_error: null }),
                (cause) => setError(errorMessage(cause)),
              )
            }
          >
            {t("Dismiss")}
          </Button>
        </Notice>
      )}
      <div className="about-update-box">
        <section
          className="about-update-card"
          data-state={phase === "built" ? "ready" : phase === "running" ? "running" : hasNews ? "available" : "idle"}
          aria-label={t("Download and install")}
        >
          <div className="about-update-headline">
            <span className="about-update-icon" aria-hidden="true">
              {phase === "built" ? <CheckCircle2 /> : <Download />}
            </span>
            <div className="about-update-text">
              <p className="about-update-title">{headline}</p>
              <p className="mds-hint">{summary}</p>
            </div>
          </div>
          {phase === "running" && (
            <div className="about-update-progress" role="progressbar" aria-label={t("Downloading the update")}>
              <span />
            </div>
          )}
          {dev && (
            <Notice tone="warning">
              {t("This is a development build (pnpm dev); it can't replace itself. Use scripts/install.sh.")}
            </Notice>
          )}
          {status.location_problem && phase !== "running" && <Notice tone="warning">{status.location_problem}</Notice>}
          <div className="about-update-actions">
            {phase !== "built" && phase !== "running" && (
              <Button
                variant={hasNews && !dev ? "primary" : "secondary"}
                disabled={dev || !!status.location_problem || !hasNews || checking || !!action}
                aria-describedby={error ? errorId : undefined}
                onClick={() => void update()}
              >
                <Download aria-hidden="true" />{" "}
                {phase === "failed" && hasNews ? t("Try download again") : t("Download update")}
              </Button>
            )}
            {phase === "built" && (
              <Button
                variant="primary"
                disabled={!!action}
                aria-describedby={error ? errorId : undefined}
                onClick={() => void restart()}
              >
                {action === "restart" ? t("Preparing restart…") : t("Restart to finish")}
              </Button>
            )}
            {phase === "running" && (
              <Button
                variant="secondary"
                disabled={!!action}
                title={t("Stop the download; the installed app stays as it is")}
                aria-describedby={error ? errorId : undefined}
                onClick={() => void cancel()}
              >
                <X aria-hidden="true" /> {action === "cancel" ? t("Cancelling…") : t("Cancel")}
              </Button>
            )}
            <Button
              ref={checkRef}
              variant="secondary"
              disabled={checking || phase === "running" || !!action}
              aria-describedby={error ? errorId : undefined}
              onClick={() => void runCheck()}
            >
              <RefreshCw aria-hidden="true" className={checking ? "spin" : undefined} />{" "}
              {checking ? t("Checking…") : t("Check for updates")}
            </Button>
          </div>
          {(error || checkError) && (
            <div id={errorId}>
              <Notice tone="error">{error || checkError}</Notice>
            </div>
          )}
          {phase === "failed" && flow.error && <Notice tone="error">{flow.error}</Notice>}
          {phase === "cancelled" && <Notice>{t("Update cancelled. The installed app wasn't changed.")}</Notice>}
          {flow.log.length > 0 && (
            <details className="about-update-log" open={phase !== "built"}>
              <summary>{t("Update log")}</summary>
              {/** biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline */}
              <pre ref={logRef} role="log" aria-label={t("Update log")} aria-live="off" tabIndex={0}>
                {flow.log.join("\n")}
              </pre>
            </details>
          )}
        </section>
        {check && check.releases.length > 0 && (
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
          <section className="about-update-result" aria-label={t("Available releases")} tabIndex={0}>
            <p className="about-update-result-title">
              {check.releases.length > 1
                ? t("What's new since {version}", { version: status.version })
                : t("What's new in {version}", { version: check.releases[0].version })}
            </p>
            <ReleaseNotes releases={check.releases} />
          </section>
        )}
        <p className="mds-hint">
          {t(
            "Mosaic downloads signed universal packages from GitHub Releases. Checks follow your automatic-check preference; downloads are manual unless enabled above. Installation and restart happen when you choose. There is no telemetry.",
          )}
        </p>
        <p className="mds-hint">
          {t(
            "Mosaic is ad-hoc signed, not Apple-notarized. macOS may ask you to approve it in Privacy & Security. Mosaic never disables Gatekeeper or removes quarantine. Restart connected MCP clients after updating.",
          )}
        </p>
      </div>
    </>
  );
}

/** Each release's signed notes, newest first. Links open in the browser. */
export function ReleaseNotes({ releases, tag }: { releases: Release[]; tag?: (release: Release) => ReactNode }) {
  return (
    <>
      {releases.map((release) => (
        <div key={release.version} className="about-release">
          <h3>
            {release.version} {release.date && <span className="mds-hint">{release.date}</span>}
            {tag?.(release)}
          </h3>
          {/* Release notes stay in English, as written in the changelog; the tag beside the version doesn't. */}
          <ul data-untranslated>
            {release.notes.map((note, index) => (
              // biome-ignore lint/a11y/noNoninteractiveElementInteractions: a11y baseline
              // biome-ignore lint/a11y/useKeyWithClickEvents: a11y baseline
              <li
                key={index}
                // biome-ignore lint/security/noDangerouslySetInnerHtml: renderInlineMarkdown output is sanitized by DOMPurify
                dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(note) }}
                // Release notes link only to the web: nothing in them is a note in this vault.
                onClick={(event) => handleRenderedLinkClick(event, { resolve: () => null, openNote: () => {} })}
              />
            ))}
          </ul>
        </div>
      ))}
    </>
  );
}
