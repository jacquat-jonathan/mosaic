import { useEffect, useMemo, useState } from "react";
import { Badge, Button, Dialog, Notice, Select, TextField } from "../design-system/components";
import { api, openExternal } from "../ipc/api";
import { errorMessage, type Release } from "../ipc/types";
import { hideReleaseHistory, loadReleaseHistory, useReleaseHistory } from "../state/releaseHistory";
import { useUpdateFlow } from "../state/updates";
import { ReleaseNotes } from "./AboutSettings";
import { DesignSystemScope } from "./DesignSystemScope";
import "./releaseHistory.css";
import { t, tc } from "../i18n";

const RELEASES_URL = "https://github.com/jacquat-jonathan/mosaic/releases";

/** Every version's release notes, so people can look back at what changed. Mounted once by the app. */
export function ReleaseHistory() {
  const open = useReleaseHistory((s) => s.open);
  return open ? <ReleaseHistoryDialog /> : null;
}

function ReleaseHistoryDialog() {
  const [bundled, setBundled] = useState<Release[] | null>(null);
  const [installed, setInstalled] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [version, setVersion] = useState("");
  const check = useUpdateFlow((s) => s.check);
  useEffect(() => {
    let active = true;
    loadReleaseHistory().then(
      (releases) => active && setBundled(releases),
      (cause) => active && setError(errorMessage(cause)),
    );
    api.updateStatus().then(
      (status) => active && setInstalled(status.version),
      () => {},
    );
    return () => {
      active = false;
    };
  }, []);
  // Releases newer than this build come from the last update check; the bundled changelog stops here.
  const available = useMemo(() => (check?.update_available ? check.releases : []), [check]);
  const releases = useMemo(() => {
    if (!bundled) return null;
    const known = new Set(bundled.map((release) => release.version));
    return [...available.filter((release) => !known.has(release.version)), ...bundled].sort((a, b) =>
      b.version.localeCompare(a.version, undefined, { numeric: true }),
    );
  }, [available, bundled]);
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const picked = version ? releases?.filter((release) => release.version === version) : releases;
    if (!picked || !words.length) return picked ?? null;
    return picked.flatMap((release) => {
      if (words.every((word) => release.version.includes(word))) return [release];
      const notes = release.notes.filter((note) => words.every((word) => note.toLowerCase().includes(word)));
      return notes.length ? [{ ...release, notes }] : [];
    });
  }, [query, releases, version]);
  const newer = new Set(available.map((release) => release.version));
  return (
    <DesignSystemScope>
      <Dialog
        open
        size="wide"
        title={t("Release notes")}
        description={t("What changed in each version of Mosaic, newest first.")}
        onClose={hideReleaseHistory}
        actions={
          <>
            <Button variant="quiet" onClick={() => void openExternal(RELEASES_URL)}>
              {t("Releases on GitHub")}
            </Button>
            <Button variant="primary" onClick={hideReleaseHistory}>
              {tc("button that closes the dialog", "Done")}
            </Button>
          </>
        }
      >
        <div className="release-history">
          <div className="release-history-filters">
            <TextField
              label={t("Search release notes")}
              type="search"
              placeholder={t("A feature, a fix or a version")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Select label={t("Version")} value={version} onChange={(event) => setVersion(event.target.value)}>
              <option value="">{t("All versions")}</option>
              {releases?.map((release) => (
                <option key={release.version} value={release.version}>
                  {release.version === installed
                    ? t("{version} (installed)", { version: release.version })
                    : newer.has(release.version)
                      ? t("{version} (available)", { version: release.version })
                      : release.version}
                </option>
              ))}
            </Select>
          </div>
          {error && <Notice tone="error">{t("Release notes couldn't be loaded: {error}", { error })}</Notice>}
          {!error && !shown && <Notice>{t("Loading release notes…")}</Notice>}
          {shown && (
            // biome-ignore lint/a11y/noNoninteractiveTabindex: a11y baseline
            <section className="release-history-list" aria-label={t("Release notes by version")} tabIndex={0}>
              {shown.length ? (
                <ReleaseNotes
                  releases={shown}
                  tag={(release) =>
                    release.version === installed ? (
                      <Badge className="release-installed">
                        {tc("badge on the release that is installed", "Installed")}
                      </Badge>
                    ) : newer.has(release.version) ? (
                      <Badge className="release-available">
                        {tc("badge on a release that can be installed", "Available")}
                      </Badge>
                    ) : null
                  }
                />
              ) : (
                <p className="mds-hint">
                  {version
                    ? t("No release notes match “{query}” in {version}.", { query: query.trim(), version })
                    : t("No release notes match “{query}”.", { query: query.trim() })}
                </p>
              )}
            </section>
          )}
        </div>
      </Dialog>
    </DesignSystemScope>
  );
}
