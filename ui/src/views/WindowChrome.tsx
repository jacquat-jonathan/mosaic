import { useUi } from "../state/ui";
import { useUpdateFlow } from "../state/updates";
import { DesignSystemScope } from "./DesignSystemScope";
import "./windowChrome.css";
import { t, tc } from "../i18n";

export function WindowChrome({ vaultName, version }: { vaultName: string; version: string }) {
  const available = useUpdateFlow((s) => !!s.check?.update_available);
  const ready = useUpdateFlow((s) => s.phase === "built");
  const latest = useUpdateFlow((s) => s.check?.latest_version);
  return (
    <DesignSystemScope as="header" className="window-chrome" aria-label={t("Window title")} data-tauri-drag-region>
      <span className="window-title" data-tauri-drag-region>
        {t("Mosaic — {vault}", { vault: vaultName })}
      </span>
      <div className="window-meta">
        <span className="window-version" data-tauri-drag-region>
          {tc("app version", "v{version}", { version: version || "—" })}
        </span>
        {(available || ready) && (
          <button
            type="button"
            className="window-update"
            title={
              ready
                ? t("The update is ready. Restart to install it.")
                : t("Mosaic {version} is available", { version: latest ?? "" })
            }
            onClick={() => useUi.getState().openSettings("about")}
          >
            <span className="window-update-dot" aria-hidden="true" />
            {ready ? t("Restart to update") : t("Update available")}
          </button>
        )}
      </div>
    </DesignSystemScope>
  );
}
