import { useEffect, useId, useRef, useState } from "react";
import { RailSettings } from "./RailSettings";
import { RotateCcw } from "lucide-react";
import { Button, IconButton, Notice, SettingRow, SettingsGroup } from "../design-system/components";
import { errorMessage } from "../ipc/types";
import { useSettings } from "../state/settings";
import { api } from "../ipc/api";
import { LANGUAGES, isInterfaceLanguage } from "../i18n/languages";
import { useUi } from "../state/ui";
import { useVault } from "../state/vault";
import { loadVaultPreferences, saveVaultPreferences, useVaultPreferences } from "../state/vaultPreferences";
import { DesignSystemScope } from "./DesignSystemScope";
import { AppPreference, SectionReset } from "./PreferenceControls";
import "./preferenceSettings.css";
import { t, tc, tx } from "../i18n";

function StartupNote({ root }: { root: string | null }) {
  const { value, error: loadError } = useVaultPreferences();
  const entries = useVault((state) => state.entries);
  const picker = useUi((state) => state.picker);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusTarget, restoreFocus] = useState<HTMLElement | null>(null);
  const pickerOpener = useRef<HTMLElement | null>(null);
  const pending = useRef(false);
  const id = useId();
  const current = () =>
    !!root && useVault.getState().vault?.root === root && useVaultPreferences.getState().root === root;
  const disabled = busy || !current() || !!loadError;
  const problem = error ?? loadError;
  const path = value.startup_note;
  const missing = !!path && !entries.some((entry) => entry.path === path && !entry.is_dir);
  useEffect(() => {
    if (!picker && pickerOpener.current) {
      restoreFocus(pickerOpener.current);
      pickerOpener.current = null;
    }
  }, [picker]);
  useEffect(() => {
    if (!busy && !picker && focusTarget) {
      if (focusTarget.isConnected) focusTarget.focus({ preventScroll: true });
      restoreFocus(null);
    }
  }, [busy, picker, focusTarget]);
  const update = async (path: string) => {
    if (pending.current || !current() || useVaultPreferences.getState().error) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await saveVaultPreferences({ startup_note: path });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <SettingRow
        label={t("Startup note")}
        hint={t("Vault-specific. Missing notes fall back to your restored workspace.")}
        controlId={id}
        hintId={`${id}-hint`}
      >
        <Button
          id={id}
          className="preference-path"
          variant="secondary"
          aria-label={t("Startup note")}
          disabled={disabled}
          aria-describedby={`${id}-hint${missing ? ` ${id}-missing` : ""}${problem ? ` ${id}-error` : ""}`}
          onClick={(event) => {
            pickerOpener.current = event.currentTarget;
            useUi.getState().openPicker({
              placeholder: t("Choose startup note"),
              items: [
                { id: "", label: tc("no note chosen", "None") },
                ...entries
                  .filter((entry) => !entry.is_dir && entry.path.endsWith(".md"))
                  .map((entry) => ({ id: entry.path, label: entry.path })),
              ],
              onPick: (item) => void update(item.id),
            });
          }}
        >
          {path || tc("no note chosen", "None")}…
        </Button>
        <IconButton
          label={t("Reset Startup note")}
          disabled={disabled}
          onClick={(event) => {
            restoreFocus(event.currentTarget);
            void update("");
          }}
        >
          <RotateCcw aria-hidden="true" />
        </IconButton>
      </SettingRow>
      {missing && (
        <div id={`${id}-missing`}>
          <Notice tone="warning">
            {tx(
              "Missing: <code>{path}</code>. Choose a replacement. Your restored workspace will be used until this note is available.",
              { code: (text) => <code>{text}</code> },
              { path },
            )}
          </Notice>
        </div>
      )}
      {busy && (
        <p className="mds-hint preference-note" role="status">
          {t("Saving startup note…")}
        </p>
      )}
      {problem && (
        <div id={`${id}-error`}>
          <Notice tone="error">
            {problem}
            {loadError && root && (
              <>
                {" "}
                <Button variant="secondary" onClick={() => void loadVaultPreferences(root)}>
                  {t("Retry vault preferences")}
                </Button>
              </>
            )}
          </Notice>
        </div>
      )}
      {!root && <Notice>{t("Open a vault to choose its startup note.")}</Notice>}
    </>
  );
}

/** The interface's language. Choosing one stores it, then every window saves what it can and reloads. */
function LanguagePreference() {
  const language = useSettings((state) => state.interfaceLanguage);
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const choose = async (value: string) => {
    if (!isInterfaceLanguage(value) || value === language) return;
    setError(null);
    useSettings.getState().set("interfaceLanguage", value);
    try {
      await api.setInterfaceLanguage(value);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };
  return (
    <>
      <SettingRow
        label={t("Language")}
        hint={t(
          "The language of Mosaic's windows and menus. Open and save panels and other parts drawn by macOS follow macOS. Changing it saves your notes and reloads every window.",
        )}
        controlId={id}
        hintId={`${id}-hint`}
      >
        <select
          id={id}
          className="mds-input"
          aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
          value={language}
          onChange={(event) => void choose(event.target.value)}
        >
          {LANGUAGES.map((option) => (
            <option key={option.id} value={option.id}>
              {option.name}
            </option>
          ))}
        </select>
      </SettingRow>
      {error && (
        <div id={`${id}-error`}>
          <Notice tone="error">{error}</Notice>
        </div>
      )}
    </>
  );
}

export function WorkspaceSettings() {
  const startup = useSettings((state) => state.startup);
  const root = useVault((state) => state.vault?.root ?? null);
  return (
    <DesignSystemScope className="preference-settings" role="group" aria-label={t("Workspace preferences")}>
      <SettingsGroup title={t("Language")} description={t("App-wide")}>
        <LanguagePreference />
      </SettingsGroup>
      <SettingsGroup title={t("Startup")} description={t("What Mosaic opens when it starts.")}>
        <AppPreference
          name="startup"
          label={t("Startup destination")}
          options={[
            ["restore", t("Restore previous workspace")],
            ["today", t("Plan Today")],
            ["note", t("Specific note")],
          ]}
          hint={t("Restore previous workspace, Plan Today, or a note. Never creates a daily note or runs an agent.")}
        />
        {startup === "note" && <StartupNote key={root} root={root} />}
      </SettingsGroup>
      <SettingsGroup
        title={t("Panels")}
        description={t(
          "App-wide · Sidebar defaults apply to fresh layouts, not to an already restored or resized workspace.",
        )}
      >
        <AppPreference name="sidebarVisible" label={t("Show left sidebar by default")} />
        <AppPreference name="sidebarWidth" label={t("Default left sidebar width")} min={180} max={600} step={10} />
        <AppPreference name="contextVisible" label={t("Show context panel by default")} />
        <AppPreference name="contextWidth" label={t("Default context panel width")} min={180} max={600} step={10} />
      </SettingsGroup>
      <RailSettings />
      <SettingsGroup title={t("Notifications")} description={t("App-wide")}>
        <AppPreference
          name="nativeNotifications"
          label={t("Show Mac notifications")}
          hint={t(
            "Finished or failed workflows, notes to review, tasks due soon and downloaded updates appear in Notification Center while Mosaic is in the background. Reminders for events and work sessions starting soon appear even while you use Mosaic.",
          )}
        />
      </SettingsGroup>
      <SectionReset
        keys={[
          "startup",
          "sidebarVisible",
          "sidebarWidth",
          "contextVisible",
          "contextWidth",
          "rail",
          "nativeNotifications",
        ]}
        label={t("Workspace")}
      />
    </DesignSystemScope>
  );
}
