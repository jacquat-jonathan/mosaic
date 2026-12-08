import { useUi } from "../state/ui";
import { useUpdateFlow } from "../state/updates";
import { DesignSystemScope } from "./DesignSystemScope";
import "./windowChrome.css";

export function WindowChrome({ vaultName, version }: { vaultName: string; version: string }) {
  const available = useUpdateFlow((s) => !!s.check?.update_available);
  const ready = useUpdateFlow((s) => s.phase === "built");
  const latest = useUpdateFlow((s) => s.check?.latest_version);
  return (
    <DesignSystemScope as="header" className="window-chrome" aria-label="Window title" data-tauri-drag-region>
      <span className="window-title" data-tauri-drag-region>
        Mosaic — {vaultName}
      </span>
      <div className="window-meta">
        <span className="window-version" data-tauri-drag-region>
          v{version || "—"}
        </span>
        {(available || ready) && (
          <button
            type="button"
            className="window-update"
            title={ready ? "The update is ready. Restart to install it." : `Mosaic ${latest ?? ""} is available`}
            onClick={() => useUi.getState().openSettings("about")}
          >
            <span className="window-update-dot" aria-hidden="true" />
            {ready ? "Restart to update" : "Update available"}
          </button>
        )}
      </div>
    </DesignSystemScope>
  );
}
